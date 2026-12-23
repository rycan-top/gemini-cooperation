// Harness layer (Phase 1+2): tool-profile allowlist, deterministic guardrails,
// recency footer for write tools, three-tier edit matching, log distillation
// and verify-command execution. Pure helpers where possible so they are
// unit-testable without a running MCP server. Runtime state (if any) belongs
// under ~/.gemini-cooperation/ — never inside the user's project tree.
import { exec } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./platform.js";

/**
 * Tool-level allowlists for scenario-based groups. All tools are registered
 * once; the active group toggles each tool's `enabled` flag (the SDK
 * filters disabled tools out of tools/list and rejects calls to them), so
 * the model can switch groups mid-session via `switch_tool_profile`.
 * The switch tool and doctor tool are in every group.
 */
export const DEV_CODING_TOOLS = new Set([
  "project_bootstrap",
  "get_git_review_summary",
  "project_tree",
  "file_outline",
  "read_file",
  "batch_read_files",
  "search_files",
  "find_symbol_refs",
  "edit_file",
  "write_file",
  "run_shell",
  "do_all_process",
  "diagnose_changes",
  "find_tools",
  "invoke_tool",
  "switch_tool_profile",
]);

/** Remote OAuth frozen core facade (15 tools; excludes switch_tool_profile to preserve Prompt Cache & Gemini auth snapshot). */
export const FROZEN_CODING_TOOLS = new Set(
  [...DEV_CODING_TOOLS].filter((name) => name !== "switch_tool_profile"),
);

export const CODING_TOOLS = DEV_CODING_TOOLS;

/** desktop group: macOS GUI apps, clipboard, screenshot, browser check (no coding tools). */
export const DESKTOP_TOOLS = new Set([
  "get_clipboard",
  "set_clipboard",
  "open_app_or_path",
  "run_applescript",
  "take_screenshot",
  "send_notification",
  "list_running_apps",
  "get_system_info",
  "start_desktop_task",
  "get_desktop_task_status",
  "inspect_web_page",
  "find_tools",
  "invoke_tool",
  "switch_tool_profile",
]);

/** terminal group: interactive terminal sessions + foreground/background shell jobs. */
export const TERMINAL_TOOLS = new Set([
  "list_terminal_sessions",
  "open_terminal_session",
  "send_terminal_command",
  "send_terminal_key",
  "read_terminal_output",
  "close_terminal_session",
  "run_shell",
  "run_background_shell",
  "read_shell_job",
  "list_shell_jobs",
  "stop_shell_job",
  "find_tools",
  "invoke_tool",
  "switch_tool_profile",
]);

/** antigravity group: Antigravity Desktop/CLI delegation, worktrees, workspace & handoff. */
export const ANTIGRAVITY_TOOLS = new Set([
  "start_desktop_task",
  "get_desktop_task_status",
  "start_antigravity_task",
  "get_antigravity_task_status",
  "list_antigravity_tasks",
  "cancel_antigravity_task",
  "manage_antigravity_worktree",
  "get_active_workspace",
  "set_active_workspace",
  "read_handoff",
  "write_handoff",
  "get_git_review_summary",
  "find_tools",
  "invoke_tool",
  "switch_tool_profile",
]);

/** cooperation group: prompt library, conversation organization, shared queue & research bridge. */
export const COOPERATION_TOOLS = new Set([
  "prompt_upsert",
  "prompt_list",
  "prompt_delete",
  "folder_upsert",
  "folder_list",
  "folder_delete",
  "conv_organize",
  "conv_list",
  "conv_delete",
  "conv_export",
  "conv_open",
  "cooperation_sync",
  "queue_list",
  "queue_add",
  "queue_next",
  "queue_complete",
  "start_gemini_research",
  "get_gemini_research_status",
  "list_gemini_research_jobs",
  "find_tools",
  "invoke_tool",
  "switch_tool_profile",
]);

export const PROFILE_TOOL_SETS = {
  coding: CODING_TOOLS,
  desktop: DESKTOP_TOOLS,
  terminal: TERMINAL_TOOLS,
  antigravity: ANTIGRAVITY_TOOLS,
  cooperation: COOPERATION_TOOLS,
  all: null,
};

export const WRITE_FOOTER_TOOLS = new Set(["edit_file", "write_file", "apply_patch"]);

// ---------------------------------------------------------------- guardrails

const SENSITIVE_BASENAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_ecdsa_sk",
  "id_ed25519_sk",
]);

const ENV_ALLOWLIST = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

export function sensitivePathReason(inputPath) {
  if (!inputPath || typeof inputPath !== "string") return null;
  const normalized = inputPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  const base = (segments[segments.length - 1] || "").toLowerCase();
  if (segments.length >= 2 && segments[segments.length - 2] === ".git" && base === "config") {
    return "sensitive file (.git/config)";
  }
  if ((base === ".env" || base.startsWith(".env.")) && !ENV_ALLOWLIST.has(base)) {
    return `sensitive file (${base})`;
  }
  if (SENSITIVE_BASENAMES.has(base)) {
    return `private key file (${base})`;
  }
  if (/\.(p12|pfx|keystore)$/i.test(base)) {
    return `key container file (${base})`;
  }
  return null;
}

const DANGEROUS_COMMAND_RULES = [
  { re: /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(?:--\s+)?(?:\/\*?|\/\s|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/, label: "rm -rf on root/home" },
  { re: /\bgit\s+push\b(?![^\n]*--force-with-lease)[^\n]*(?:--force\b|\s-f\b)/, label: "git push --force" },
  { re: /\bgit\s+reset\s+--hard\s+(?:origin\/|HEAD~|HEAD\^)/, label: "git reset --hard to remote/ancestor" },
  { re: /\bmkfs(?:\.[a-z0-9]+)?\b/, label: "mkfs" },
  { re: /\bdd\b[^\n]*\bof=\/dev\//, label: "dd to a device" },
  { re: /\bchmod\s+-R\s+777\s+\//, label: "chmod -R 777 /" },
  { re: /:\(\)\s*\{\s*:\|:&\s*\}\s*;/, label: "fork bomb" },
];

export function dangerousCommandReason(command) {
  if (!command || typeof command !== "string") return null;
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.re.test(command)) return `dangerous command (${rule.label})`;
  }
  return null;
}

/** Collect candidate filesystem paths from common tool-arg shapes. */
export function extractArgPaths(args) {
  const out = [];
  if (!args || typeof args !== "object") return out;
  for (const key of ["path", "directory", "workspace_dir", "cwd", "worktree_path"]) {
    if (typeof args[key] === "string" && args[key]) out.push(args[key]);
  }
  for (const key of ["files", "edits"]) {
    if (Array.isArray(args[key])) {
      for (const item of args[key]) {
        if (typeof item === "string" && item) out.push(item);
        else if (item && typeof item.path === "string" && item.path) out.push(item.path);
      }
    }
  }
  return out;
}

/**
 * Deterministic pre-tool guardrail. Returns a rejection reason or null.
 * - Sensitive files (.env*, private keys, .git/config) are always rejected;
 *   .env.example and friends pass.
 * - Relative paths that traverse (`..`) out of the active workspace are
 *   rejected. Absolute paths stay governed by assertPathAllowed /
 *   MAC_MCP_ALLOWED_DIRS, so reading files elsewhere under home still works.
 * - A small set of destructive shell commands is rejected; a normal
 *   `git push` and `git push --force-with-lease` pass.
 */
export function checkGuardrails(toolName, args, { workspaceDir = null } = {}) {
  for (const p of extractArgPaths(args)) {
    const sensitive = sensitivePathReason(p);
    if (sensitive) return `Access denied: Guardrail blocked ${toolName}: ${sensitive} (sensitive path shield) — "${p}"`;
    if (workspaceDir && !path.isAbsolute(p) && !p.startsWith("~")) {
      const resolved = path.resolve(workspaceDir, p);
      const ws = path.resolve(workspaceDir);
      if (resolved !== ws && !resolved.startsWith(ws + path.sep)) {
        return `Guardrail blocked ${toolName}: path "${p}" escapes the active workspace "${ws}"`;
      }
    }
  }
  const command = typeof args?.command === "string" ? args.command : null;
  const dangerous = dangerousCommandReason(command);
  if (dangerous) return `Guardrail blocked ${toolName}: ${dangerous}`;
  return null;
}

// ------------------------------------------------------------- recency footer

const PATH_RULES = [
  {
    re: /\.(html|css|js|jsx|tsx|vue)$/i,
    rule: "前端:禁原生 select,用固定高可滚动下拉,查亮暗对比度",
  },
  { re: /\.swift$/i, rule: "Swift:改后需编译验证,勿阻塞主线程 UI" },
];

export function matchPathRules(paths) {
  const rules = [];
  for (const p of paths || []) {
    for (const { re, rule } of PATH_RULES) {
      if (re.test(p) && !rules.includes(rule)) rules.push(rule);
    }
  }
  return rules;
}

/** 2–3 line footer appended to successful write-tool responses (≤ ~140 chars). */
export function buildWriteFooter({ paths = [], verifyStatus = null } = {}) {
  const unique = [...new Set(paths)];
  const lines = [
    "---",
    `[状态] 本次改动 ${unique.length || 1} 个文件 | 验证: ${verifyStatus || "未运行"}`,
  ];
  const rules = matchPathRules(unique);
  if (rules.length) lines.push(`[路径约束] ${rules[0]}`);
  return lines.join("\n");
}

// ------------------------------------------------------- three-tier matching

function splitLines(text) {
  return String(text).replace(/\r\n/g, "\n").split("\n");
}

function lineOfIndex(content, index) {
  return content.slice(0, index).split("\n").length;
}

function diceSimilarity(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map();
  for (let i = 0; i < a.length - 1; i += 1) {
    const g = a.slice(i, i + 2);
    bigrams.set(g, (bigrams.get(g) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const g = b.slice(i, i + 2);
    const count = bigrams.get(g) || 0;
    if (count > 0) {
      hits += 1;
      bigrams.set(g, count - 1);
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

/**
 * Match `oldText` in `content` with three tiers and produce the replaced
 * content. Only a unique hit ever lands (except exact + replaceAll).
 * Returns { ok, content, mode, line, count } or { ok:false, reason }.
 * mode: "exact" | "whitespace_normalized" | "fuzzy"
 */
export function matchEdit(content, oldText, newText, { replaceAll = false, fuzzyThreshold = 0.92 } = {}) {
  const source = String(content);
  // Tier 1: exact
  const parts = source.split(oldText);
  const exactCount = parts.length - 1;
  if (exactCount > 1 && !replaceAll) {
    return { ok: false, reason: `found ${exactCount} occurrences; provide more surrounding context or set replace_all=true` };
  }
  if (exactCount >= 1) {
    const next = replaceAll ? parts.join(newText) : source.replace(oldText, () => newText);
    return {
      ok: true,
      content: next,
      mode: "exact",
      line: lineOfIndex(source, source.indexOf(oldText)),
      count: replaceAll ? exactCount : 1,
    };
  }
  if (replaceAll) {
    return { ok: false, reason: "target text not found (replace_all only applies to exact matches)" };
  }

  const sourceLines = splitLines(source);
  const oldLinesRaw = splitLines(oldText);
  // Drop a single trailing empty line caused by a final newline in old_text.
  const oldLines = oldLinesRaw.length > 1 && oldLinesRaw[oldLinesRaw.length - 1] === ""
    ? oldLinesRaw.slice(0, -1)
    : oldLinesRaw;
  const newLines = splitLines(newText);
  const trimmedOld = oldLines.map((l) => l.trim());
  const width = oldLines.length;
  if (width === 0 || width > sourceLines.length) {
    return { ok: false, reason: "target text not found" };
  }

  // Tier 2: whitespace-normalized line sequence, unique hit only.
  const normalizedHits = [];
  for (let i = 0; i + width <= sourceLines.length; i += 1) {
    let match = true;
    for (let j = 0; j < width; j += 1) {
      if (sourceLines[i + j].trim() !== trimmedOld[j]) { match = false; break; }
    }
    if (match) normalizedHits.push(i);
  }
  if (normalizedHits.length === 1) {
    const start = normalizedHits[0];
    const nextLines = [
      ...sourceLines.slice(0, start),
      ...newLines,
      ...sourceLines.slice(start + width),
    ];
    return {
      ok: true,
      content: nextLines.join("\n"),
      mode: "whitespace_normalized",
      line: start + 1,
      count: 1,
    };
  }
  if (normalizedHits.length > 1) {
    return { ok: false, reason: `found ${normalizedHits.length} whitespace-normalized occurrences; provide more surrounding context` };
  }

  // Tier 3: fuzzy sliding window (≥3 lines), high threshold + unique winner.
  if (width < 3) {
    return { ok: false, reason: `target text not found${findClosestLineHint(sourceLines, oldLines)}` };
  }
  const target = trimmedOld.join("\n");
  let best = { score: -1, index: -1 };
  let secondScore = -1;
  for (let i = 0; i + width <= sourceLines.length; i += 1) {
    const windowText = sourceLines.slice(i, i + width).map((l) => l.trim()).join("\n");
    const score = diceSimilarity(target, windowText);
    if (score > best.score) {
      secondScore = best.score;
      best = { score, index: i };
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  if (best.score >= fuzzyThreshold && best.score - secondScore >= 0.05) {
    const nextLines = [
      ...sourceLines.slice(0, best.index),
      ...newLines,
      ...sourceLines.slice(best.index + width),
    ];
    return {
      ok: true,
      content: nextLines.join("\n"),
      mode: "fuzzy",
      line: best.index + 1,
      count: 1,
      score: Number(best.score.toFixed(3)),
    };
  }
  return {
    ok: false,
    reason: best.index >= 0
      ? `target text not found (closest block near line ${best.index + 1}, similarity ${best.score.toFixed(2)} < ${fuzzyThreshold} or not unique)`
      : `target text not found${findClosestLineHint(sourceLines, oldLines)}`,
  };
}

function findClosestLineHint(sourceLines, oldLines) {
  const firstNonEmpty = oldLines.find((l) => l.trim().length >= 3) || oldLines[0] || "";
  const tokens = String(firstNonEmpty)
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return "";
  let bestScore = 0;
  let bestIdx = -1;
  for (let i = 0; i < sourceLines.length; i += 1) {
    const low = sourceLines[i].toLowerCase();
    let hits = 0;
    for (const tok of tokens) {
      if (low.includes(tok)) hits += 1;
    }
    const score = hits / tokens.length;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0 && bestScore >= 0.4) {
    const preview = sourceLines[bestIdx].trim().slice(0, 90);
    return ` (closest line ~${bestIdx + 1}: "${preview}")`;
  }
  return "";
}

// ------------------------------------------------------------ log distillation

/**
 * Phase 3 log distillation (replaces hard truncation for run_shell /
 * read_shell_job / verify_cmd output):
 * - At or under the threshold (80 lines AND 4000 chars) the output is
 *   returned verbatim.
 * - Over the threshold, keep the first 10 lines, error lines with +-2 lines
 *   of context (deduplicated, at most 40 lines), and the last 25 lines,
 *   with omission markers between non-contiguous segments. Displayed lines
 *   are capped so a single huge line cannot blow up the response either.
 * - The full original log is persisted under ~/.gemini-cooperation/logs/
 *   and its path is appended to the returned text.
 */
export const LOG_DISTILL_LINE_THRESHOLD = 80;
export const LOG_DISTILL_CHAR_THRESHOLD = 4000;
export const LOG_DISTILL_HEAD_LINES = 10;
export const LOG_DISTILL_TAIL_LINES = 25;
export const LOG_DISTILL_ERROR_CONTEXT = 2;
export const LOG_DISTILL_MAX_ERROR_LINES = 40;
const LOG_DISTILL_MAX_LINE_CHARS = 400;

const ERROR_LINE_RE =
  /[A-Za-z]*Error\b|Exception|AssertionError|\bFAIL(?:ED|URE)?\b|TS\d{4}|error:|fatal:|panic:|Traceback/;

export function isErrorLogLine(line) {
  return ERROR_LINE_RE.test(String(line || ""));
}

function capLogLine(line) {
  const text = String(line);
  return text.length > LOG_DISTILL_MAX_LINE_CHARS
    ? `${text.slice(0, LOG_DISTILL_MAX_LINE_CHARS - 1)}\u2026`
    : text;
}

/**
 * Pure distillation. Returns { distilled, text, totalLines, totalChars,
 * errorLineCount }. Under threshold: distilled=false and text is the
 * original, byte for byte.
 */
const ANSI_CSI_OSC_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsiAndProgress(text) {
  const cleaned = String(text ?? "").replace(ANSI_CSI_OSC_RE, "").replace(/\r\n/g, "\n");
  // Collapse carriage-return progress bar updates within each line (keep final frame)
  return cleaned
    .split("\n")
    .map((line) => (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line))
    .join("\n");
}

export function distillLogText(text, {
  lineThreshold = LOG_DISTILL_LINE_THRESHOLD,
  charThreshold = LOG_DISTILL_CHAR_THRESHOLD,
  headLines = LOG_DISTILL_HEAD_LINES,
  tailLines = LOG_DISTILL_TAIL_LINES,
  errorContext = LOG_DISTILL_ERROR_CONTEXT,
  maxErrorLines = LOG_DISTILL_MAX_ERROR_LINES,
  compactSuccess = false,
} = {}) {
  const raw = stripAnsiAndProgress(text);
  const lines = raw.split("\n");
  // A trailing newline does not create an extra logical line.
  const logicalLines = lines.length > 1 && lines[lines.length - 1] === ""
    ? lines.slice(0, -1)
    : lines;
  const totalLines = raw === "" ? 0 : logicalLines.length;
  const totalChars = raw.length;
  const errorIndices = [];
  logicalLines.forEach((line, i) => {
    if (isErrorLogLine(line)) errorIndices.push(i);
  });
  if (compactSuccess && errorIndices.length === 0 && (totalLines > 24 || totalChars > 1800)) {
    if (totalLines <= 14) {
      return {
        distilled: true,
        text: logicalLines.map(capLogLine).join("\n"),
        totalLines,
        totalChars,
        errorLineCount: 0,
      };
    }
    const head = logicalLines.slice(0, 4).map(capLogLine);
    const tail = logicalLines.slice(-10).map(capLogLine);
    const omitted = Math.max(0, totalLines - head.length - tail.length);
    return {
      distilled: true,
      text: [...head, `... [ok; omitted ${omitted} lines] ...`, ...tail].join("\n"),
      totalLines,
      totalChars,
      errorLineCount: 0,
    };
  }
  if (totalLines <= lineThreshold && totalChars <= charThreshold) {
    return { distilled: false, text: raw, totalLines, totalChars, errorLineCount: errorIndices.length };
  }

  const keep = new Set();
  for (let i = 0; i < Math.min(headLines, totalLines); i += 1) keep.add(i);
  for (let i = Math.max(0, totalLines - tailLines); i < totalLines; i += 1) keep.add(i);

  // Error lines with context, deduplicated against head/tail, capped.
  let errorKept = 0;
  for (const idx of errorIndices) {
    if (errorKept >= maxErrorLines) break;
    for (let j = Math.max(0, idx - errorContext); j <= Math.min(totalLines - 1, idx + errorContext); j += 1) {
      if (keep.has(j)) continue;
      if (errorKept >= maxErrorLines) break;
      keep.add(j);
      errorKept += 1;
    }
  }

  const sorted = [...keep].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev >= 0 && idx > prev + 1) {
      out.push(`... [omitted ${idx - prev - 1} lines] ...`);
    }
    out.push(capLogLine(logicalLines[idx]));
    prev = idx;
  }
  return {
    distilled: true,
    text: out.join("\n"),
    totalLines,
    totalChars,
    errorLineCount: errorIndices.length,
  };
}

/** Back-compat string form (verify_cmd and older callers). */
export function distillLog(text, opts = {}) {
  return distillLogText(text, opts).text;
}

export function getDistilledLogsDir() {
  const custom = (process.env.GEMINI_COOPERATION_LOG_DIR || process.env.MAC_MCP_LOG_DIR || "").trim();
  if (custom) return path.resolve(custom.replace(/^~(?=$|\/)/, homeDir()));
  return path.join(homeDir(), ".gemini-cooperation", "logs");
}

/** Persist the full original log; returns the path, or null on failure. */
export function persistFullLog(text, { label = "log", logDir = null } = {}) {
  try {
    const dir = logDir || getDistilledLogsDir();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const safeLabel = String(label).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "log";
    const file = path.join(
      dir,
      `${stamp}-${safeLabel}-${process.pid}-${crypto.randomBytes(3).toString("hex")}.log`,
    );
    fs.writeFileSync(file, String(text ?? ""), "utf8");
    return file;
  } catch {
    return null;
  }
}

/**
 * Distill if over threshold and persist the full log, appending its path.
 * Under threshold the text is returned verbatim and nothing is written.
 * Returns { distilled, text, logPath, totalLines, totalChars, errorLineCount }.
 */
export function distillAndPersistLog(text, { label = "log", logDir = null, ...opts } = {}) {
  const result = distillLogText(text, opts);
  if (!result.distilled) return { ...result, logPath: null };
  const logPath = persistFullLog(text, { label, logDir });
  const footer = logPath
    ? `[distilled log: ${result.totalLines} lines / ${result.totalChars} chars, showing head + error context + tail; full log: ${logPath}]`
    : `[distilled log: ${result.totalLines} lines / ${result.totalChars} chars, showing head + error context + tail; full log could not be saved]`;
  return { ...result, text: `${result.text}\n${footer}`, logPath };
}

// ------------------------------------------------------------ symbol references

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Heuristic definition-line detection for find_symbol_refs ranking.
 * Covers JS/TS, Python, Go, Rust, Swift, Java/C#-ish declarations.
 */
export function isSymbolDefinitionLine(line, symbol) {
  const text = String(line || "");
  const sym = escapeRegExp(symbol);
  const patterns = [
    // function NAME / async function NAME / func NAME / func (recv) NAME / fn NAME / def NAME
    new RegExp(`\\b(?:function|func|fn|def)\\s+(?:\\([^)]*\\)\\s*)?${sym}\\b`),
    // class/struct/interface/enum/protocol/trait/record NAME
    new RegExp(`\\b(?:class|struct|interface|enum|protocol|trait|record)\\s+${sym}\\b`),
    // type NAME = ... / type NAME struct|interface
    new RegExp(`\\btype\\s+${sym}\\b`),
    // const/let/var/val NAME (=|:|:=)
    new RegExp(`\\b(?:const|let|var|val)\\s+${sym}\\b\\s*(?::[^=]+)?(?:=|:=)`),
    // NAME := ... (Go short declaration)
    new RegExp(`^\\s*${sym}\\s*:=`),
    // NAME = function/arrow/class/async ...
    new RegExp(`^\\s*(?:export\\s+)?${sym}\\s*=\\s*(?:async\\s+)?(?:function|class|\\()`),
    // NAME: (...) => / NAME: function (object property definition)
    new RegExp(`^\\s*${sym}\\s*:\\s*(?:async\\s+)?(?:function|\\()`),
    // method definition: NAME(args) {  (call sites end with ; or ) and are excluded)
    new RegExp(`^\\s*(?:public|private|protected|static|async|override|final|open|internal|fileprivate|abstract|virtual|sealed|readonly|get|set|\\s)*${sym}\\s*\\([^)]*\\)\\s*(?::[^={]+)?\\{`),
  ];
  return patterns.some((re) => re.test(text));
}

/** Truncate a display line to at most `maxChars` characters (default 160). */
export function truncateSymbolLine(line, maxChars = 160) {
  const text = String(line ?? "");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}\u2026`;
}

/**
 * Rank symbol matches: definitions first, then file path, then line number.
 * Each match is { file, line, text }; returns new objects with
 * kind: "definition" | "reference" added. Input order is otherwise stable.
 */
export function rankSymbolMatches(matches, symbol) {
  return (matches || [])
    .map((m, i) => ({
      ...m,
      kind: isSymbolDefinitionLine(m.text, symbol) ? "definition" : "reference",
      _order: i,
    }))
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "definition" ? -1 : 1;
      const byFile = String(a.file).localeCompare(String(b.file));
      if (byFile !== 0) return byFile;
      if (a.line !== b.line) return a.line - b.line;
      return a._order - b._order;
    })
    .map(({ _order, ...rest }) => rest);
}

// ------------------------------------------------------------------- verify

/**
 * Run a verify command in `cwd`. Resolves (never rejects) with
 * { passed, exitCode, output } where output is distilled.
 */
export function runVerifyCommand(command, { cwd, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        shell: process.platform === "win32" ? undefined : "/bin/sh",
      },
      (err, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join("\n");
        const exitCode = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        const distilled = distillAndPersistLog(combined, { label: "verify-cmd" });
        resolve({
          passed: exitCode === 0,
          exitCode,
          timedOut: Boolean(err?.killed),
          output: distilled.text,
          distilled: distilled.distilled,
          logPath: distilled.logPath,
        });
      },
    );
  });
}
