/**
 * Unified MCP response guard:
 * - Enforces hard character caps on plain-text tool outputs (head or head-tail).
 * - Preserves JSON payloads untouched so structured callers never break.
 * - Logs a WARN to stderr on oversized single responses (>15k chars).
 * - Tracks a 30-minute rolling output window and appends a concise soft hint
 *   to non-JSON outputs when cumulative volume exceeds 80k chars.
 */

export const GLOBAL_GUARD_LIMITS = {
  warnThresholdChars: 15_000,
  windowMs: 30 * 60 * 1000,
  windowWarnChars: 80_000,
};

export const DEFAULT_TOOL_BUDGET = {
  maxChars: 16_000,
  mode: "head",
  hint: "Output truncated. Narrow the query or read smaller line ranges.",
};

export const TOOL_OUTPUT_BUDGETS = {
  read_file: {
    maxChars: 25_000,
    mode: "head",
    hint: "Use file_outline or search_files first, then pass start_line/end_line.",
  },
  batch_read_files: {
    maxChars: 33_000,
    mode: "head",
    hint: "Pass tighter start_line/end_line ranges or fewer files per batch.",
  },
  search_files: {
    maxChars: 10_000,
    mode: "head",
    hint: "Narrow directory, name_pattern, or content_query.",
  },
  list_directory: {
    maxChars: 8_000,
    mode: "head",
    hint: "Specify a narrower subdirectory or lower max_entries.",
  },
  project_tree: {
    maxChars: 10_000,
    mode: "head",
    hint: "Specify a narrower directory or lower max_depth.",
  },
  run_shell: {
    maxChars: 10_000,
    mode: "head-tail",
    hint: "Middle output omitted; full logs are saved under ~/.gemini-cooperation/logs/.",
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
    maxChars: 22_000,
    mode: "head",
    hint: "Diff truncated; inspect specific files individually.",
  },
};

const recentOutputs = [];

function recordAndCheckWindow(chars, now = Date.now()) {
  if (chars > 0) {
    recentOutputs.push({ ts: now, chars });
  }
  const cutoff = now - GLOBAL_GUARD_LIMITS.windowMs;
  while (recentOutputs.length > 0 && recentOutputs[0].ts < cutoff) {
    recentOutputs.shift();
  }
  let totalChars = 0;
  for (const item of recentOutputs) totalChars += item.chars;
  return {
    totalChars,
    shouldWarnSession: totalChars >= GLOBAL_GUARD_LIMITS.windowWarnChars,
  };
}

export function resetResponseGuardState() {
  recentOutputs.length = 0;
}

export function getResponseGuardStats(now = Date.now()) {
  const cutoff = now - GLOBAL_GUARD_LIMITS.windowMs;
  while (recentOutputs.length > 0 && recentOutputs[0].ts < cutoff) {
    recentOutputs.shift();
  }
  let totalChars = 0;
  for (const item of recentOutputs) totalChars += item.chars;
  return {
    window_ms: GLOBAL_GUARD_LIMITS.windowMs,
    entries: recentOutputs.length,
    total_chars: totalChars,
    warn_threshold_chars: GLOBAL_GUARD_LIMITS.windowWarnChars,
  };
}

function isLikelyJsonPayload(text) {
  const trimmed = text.trimStart();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

export function guardPlainText(rawText, toolName, { now = Date.now() } = {}) {
  const text = String(rawText ?? "");
  const budget = TOOL_OUTPUT_BUDGETS[toolName] || DEFAULT_TOOL_BUDGET;
  const originalLen = text.length;

  if (originalLen > GLOBAL_GUARD_LIMITS.warnThresholdChars && process.env.MAC_MCP_QUIET_GUARD !== "1") {
    console.error(`[MCP-Guard] WARN tool=${toolName} raw_chars=${originalLen} exceeded ${GLOBAL_GUARD_LIMITS.warnThresholdChars}`);
  }

  // Never alter JSON responses so structured consumers (JSON.parse) stay intact.
  if (isLikelyJsonPayload(text)) {
    recordAndCheckWindow(originalLen, now);
    return text;
  }

  let out = text;
  if (out.length > budget.maxChars) {
    const omitted = out.length - budget.maxChars;
    if (budget.mode === "head-tail") {
      const headLen = Math.floor(budget.maxChars * 0.25);
      const tailLen = budget.maxChars - headLen;
      out = `${out.slice(0, headLen)}\n\n... [omitted ${omitted} chars in middle] ...\n\n${out.slice(-tailLen)}`;
    } else {
      out = `${out.slice(0, budget.maxChars)}\n\n... [truncated ${omitted} chars]`;
    }
    out += `\n[MCP-Guard] ${budget.hint}`;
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
  const nextContent = result.content.map((item) => {
    if (item?.type === "text" && typeof item.text === "string") {
      const guarded = guardPlainText(item.text, toolName, opts);
      if (guarded !== item.text) {
        changed = true;
        return { ...item, text: guarded };
      }
    }
    return item;
  });
  return changed ? { ...result, content: nextContent } : result;
}
