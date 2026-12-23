/**
 * Unified MCP response guard:
 * - Enforces hard character caps on plain-text tool outputs (head or head-tail).
 * - Compacts pretty-printed JSON payloads (saving 20-35% tokens) and safely caps
 *   runaway JSON payloads (>jsonMaxChars) inside a valid JSON envelope so
 *   JSON.parse callers never break.
 * - Logs a WARN to stderr on oversized single responses (>15k chars).
 * - Tracks a 30-minute rolling output window (shared across :3847 and :3848 via
 *   session-budget.json) and respects the user's configured longSessionCharThreshold.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./audit.js";
import { getControlState } from "./control.js";
import { getDistilledLogsDir } from "./harness.js";
import { homeDir } from "./platform.js";

function spillOversizedOutput(toolName, fullText) {
  try {
    const dir = getDistilledLogsDir();
    fs.mkdirSync(dir, { recursive: true });
    const safeTool = String(toolName || "tool").replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 32);
    const suffix = `${Date.now()}_${process.pid}_${crypto.randomBytes(2).toString("hex")}`;
    const file = path.join(dir, `guard_${safeTool}_${suffix}.log`);
    fs.writeFileSync(file, fullText, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return file;
  } catch {
    return null;
  }
}

export const GLOBAL_GUARD_LIMITS = {
  warnThresholdChars: 15_000,
  jsonMaxChars: 36_000,
  windowMs: 30 * 60 * 1000,
  windowWarnChars: 80_000,
};

export const DEFAULT_TOOL_BUDGET = {
  maxChars: 12_000,
  mode: "head",
  hint: "Output truncated. Narrow the query or read smaller line ranges.",
};

export const TOOL_OUTPUT_BUDGETS = {
  read_file: {
    maxChars: 18_000,
    mode: "head",
    hint: "Use file_outline, search_files, or read_file(start_line/end_line/tail_lines/filter).",
  },
  batch_read_files: {
    maxChars: 22_000,
    mode: "head",
    hint: "Pass tighter start_line/end_line ranges or fewer files per batch.",
  },
  search_files: {
    maxChars: 10_000,
    mode: "head",
    hint: "Narrow directory, name_pattern, or content_query.",
  },
  project_tree: {
    maxChars: 10_000,
    mode: "head",
    hint: "Specify a narrower directory or lower max_depth.",
  },
  run_shell: {
    maxChars: 10_000,
    mode: "head-tail",
    hint: "Middle output omitted; inspect full log via read_file(path, tail_lines/filter).",
  },
  read_shell_job: {
    maxChars: 10_000,
    mode: "head-tail",
    hint: "Job output trimmed to head and tail.",
  },
  read_terminal_output: {
    maxChars: 10_000,
    mode: "head-tail",
    hint: "Terminal output trimmed to head and tail.",
  },
  get_git_review_summary: {
    maxChars: 16_000,
    mode: "head",
    hint: "Diff truncated; pass files=[...] to inspect specific files.",
  },
};

const recentOutputs = [];
const budgetWarnListeners = new Set();
let lastBudgetWarnChars = 0;
const BUDGET_WARN_STEP_CHARS = 25_000;
const REAL_WALLCLOCK_EPOCH = 1_600_000_000_000;

function getEffectiveWarnChars() {
  try {
    const raw = Number(getControlState()?.longSessionCharThreshold);
    if (Number.isFinite(raw) && raw >= 20_000 && raw <= 500_000) return Math.round(raw);
  } catch {}
  return GLOBAL_GUARD_LIMITS.windowWarnChars;
}

function getSessionBudgetPath() {
  return (
    process.env.MAC_MCP_BUDGET_STATE_PATH?.trim() ||
    path.join(homeDir(), ".gemini-cooperation", "session-budget.json")
  );
}

function readDiskBudgetEntries(now) {
  if (now < REAL_WALLCLOCK_EPOCH && !process.env.MAC_MCP_BUDGET_STATE_PATH) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(getSessionBudgetPath(), "utf8"));
    const cutoff = now - GLOBAL_GUARD_LIMITS.windowMs;
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.filter((e) => e && Number(e.ts) >= cutoff && Number(e.chars) > 0)
      : [];
    return { entries, resetAt: Number(raw?.reset_at || 0) };
  } catch {
    return null;
  }
}

function writeDiskBudgetEntries(entries, now, { resetAt = 0 } = {}) {
  if (now < REAL_WALLCLOCK_EPOCH && !process.env.MAC_MCP_BUDGET_STATE_PATH) return;
  try {
    const file = getSessionBudgetPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { entries: entries.slice(-200), reset_at: resetAt || 0, updated_at: now };
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
}

export function onSessionBudgetWarn(listener) {
  if (typeof listener !== "function") return () => {};
  budgetWarnListeners.add(listener);
  return () => budgetWarnListeners.delete(listener);
}

function notifyBudgetWarnIfNeeded(totalChars, warnThreshold, entryCount, now) {
  if (totalChars < warnThreshold) {
    lastBudgetWarnChars = 0;
    return;
  }
  if (lastBudgetWarnChars > 0 && totalChars - lastBudgetWarnChars < BUDGET_WARN_STEP_CHARS) return;
  lastBudgetWarnChars = totalChars;
  const payload = {
    window_ms: GLOBAL_GUARD_LIMITS.windowMs,
    entries: entryCount,
    total_chars: totalChars,
    warn_threshold_chars: warnThreshold,
    at: now,
  };
  for (const fn of budgetWarnListeners) {
    try {
      fn(payload);
    } catch {
      // never fail tool response because of a telemetry listener
    }
  }
}

function recordAndCheckWindow(chars, now = Date.now()) {
  const disk = readDiskBudgetEntries(now);
  if (disk) {
    recentOutputs.length = 0;
    for (const e of disk.entries) recentOutputs.push(e);
  }
  if (chars > 0) {
    recentOutputs.push({ ts: now, chars });
  }
  const cutoff = now - GLOBAL_GUARD_LIMITS.windowMs;
  while (recentOutputs.length > 0 && recentOutputs[0].ts < cutoff) {
    recentOutputs.shift();
  }
  if (chars > 0) {
    writeDiskBudgetEntries(recentOutputs, now, { resetAt: disk?.resetAt || 0 });
  }
  let totalChars = 0;
  for (const item of recentOutputs) totalChars += item.chars;
  const warnThreshold = getEffectiveWarnChars();
  const shouldWarnSession = totalChars >= warnThreshold;
  notifyBudgetWarnIfNeeded(totalChars, warnThreshold, recentOutputs.length, now);
  return {
    totalChars,
    shouldWarnSession,
  };
}

export function resetResponseGuardState(now = Date.now()) {
  recentOutputs.length = 0;
  lastBudgetWarnChars = 0;
  writeDiskBudgetEntries([], now, { resetAt: now });
}

export function getResponseGuardStats(now = Date.now()) {
  const disk = readDiskBudgetEntries(now);
  const list = disk ? disk.entries : recentOutputs;
  const cutoff = now - GLOBAL_GUARD_LIMITS.windowMs;
  if (!disk) {
    while (recentOutputs.length > 0 && recentOutputs[0].ts < cutoff) {
      recentOutputs.shift();
    }
  }
  let totalChars = 0;
  for (const item of list) totalChars += item.chars;
  const warnThreshold = getEffectiveWarnChars();
  return {
    window_ms: GLOBAL_GUARD_LIMITS.windowMs,
    entries: list.length,
    total_chars: totalChars,
    warn_threshold_chars: warnThreshold,
  };
}

function tryParseJsonPayload(text) {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function guardPlainText(rawText, toolName, { now = Date.now() } = {}) {
  const text = redactSecrets(String(rawText ?? ""));
  const budget = TOOL_OUTPUT_BUDGETS[toolName] || DEFAULT_TOOL_BUDGET;
  const originalLen = text.length;

  if (originalLen > GLOBAL_GUARD_LIMITS.warnThresholdChars && process.env.MAC_MCP_QUIET_GUARD !== "1") {
    console.error(`[MCP-Guard] WARN tool=${toolName} raw_chars=${originalLen} exceeded ${GLOBAL_GUARD_LIMITS.warnThresholdChars}`);
  }

  // Preserve valid JSON structure: auto-compact pretty-printed JSON to save
  // tokens, and wrap runaway payloads (>jsonMaxChars) in a valid JSON envelope.
  // Invalid JSON starting with '[' or '{' (e.g. "[INFO] ...") falls through to plain-text budgets.
  const parsedJson = tryParseJsonPayload(text);
  if (parsedJson !== null) {
    let jsonOut = text;
    if (text.includes("\n")) {
      const compact = JSON.stringify(parsedJson);
      if (compact.length < text.length) jsonOut = compact;
    }
    if (jsonOut.length > GLOBAL_GUARD_LIMITS.jsonMaxChars) {
      const headLen = Math.floor(GLOBAL_GUARD_LIMITS.jsonMaxChars * 0.3);
      const tailLen = Math.floor(GLOBAL_GUARD_LIMITS.jsonMaxChars * 0.2);
      const spillPath = spillOversizedOutput(toolName, jsonOut);
      jsonOut = JSON.stringify({
        _truncated: true,
        tool: toolName,
        original_chars: originalLen,
        ...(spillPath ? { full_output_path: spillPath } : {}),
        head: jsonOut.slice(0, headLen),
        tail: jsonOut.slice(-tailLen),
        hint: budget.hint,
      });
    }
    recordAndCheckWindow(jsonOut.length, now);
    return jsonOut;
  }

  let out = text;
  if (out.length > budget.maxChars) {
    const omitted = out.length - budget.maxChars;
    const spillPath = spillOversizedOutput(toolName, out);
    if (budget.mode === "head-tail") {
      const headLen = Math.floor(budget.maxChars * 0.25);
      const tailLen = budget.maxChars - headLen;
      out = `${out.slice(0, headLen)}\n\n... [omitted ${omitted} chars in middle] ...\n\n${out.slice(-tailLen)}`;
    } else {
      out = `${out.slice(0, budget.maxChars)}\n\n... [truncated ${omitted} chars]`;
    }
    const spillHint = spillPath ? ` Full output saved: ${spillPath} (inspect via read_file start_line/end_line/filter).` : "";
    out += `\n[MCP-Guard] ${budget.hint}${spillHint}`;
  }

  const { totalChars, shouldWarnSession } = recordAndCheckWindow(out.length, now);
  if (shouldWarnSession) {
    out += `\n[Token-Guard] Recent 30m tool output ~${Math.round(totalChars / 1000)}k chars; consider starting a new session after this step.`;
  }
  return out;
}

export function guardToolResult(toolName, result, opts) {
  if (!result || !Array.isArray(result.content)) return result;
  let changed = false;
  const guardedItems = result.content.map((item) => {
    if (item?.type === "text" && typeof item.text === "string") {
      const guarded = guardPlainText(item.text, toolName, opts);
      if (guarded !== item.text) {
        changed = true;
        return { ...item, text: guarded };
      }
    }
    return item;
  });
  // Collapse consecutive text blocks into a single text block so cloud MCP clients
  // that only surface the final text block never drop earlier text.
  const merged = [];
  for (const item of guardedItems) {
    const prev = merged[merged.length - 1];
    if (item?.type === "text" && prev?.type === "text") {
      prev.text = `${prev.text}\n\n${item.text}`;
      changed = true;
    } else {
      merged.push(item);
    }
  }
  if (!changed) return result;
  return { ...result, content: merged };
}
