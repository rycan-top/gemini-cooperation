// Harness layer (Phase 1+2): tool-profile allowlist, deterministic guardrails,
// recency footer for write tools, three-tier edit matching, log distillation
// and verify-command execution. Pure helpers where possible so they are
// unit-testable without a running MCP server. Runtime state (if any) belongs
// under ~/.gemini-cooperation/ — never inside the user's project tree.
import { exec } from "node:child_process";
import path from "node:path";

/**
 * Tool-level allowlists for the three profiles. All tools are registered
 * once; the active profile toggles each tool's `enabled` flag (the SDK
 * filters disabled tools out of tools/list and rejects calls to them), so
 * the model can switch tiers mid-session via `switch_tool_profile`.
 * The switch tool itself is in every tier.
 */
export const DEV_CODING_TOOLS = new Set([
  "get_active_workspace",
  "set_active_workspace",
  "read_handoff",
  "write_handoff",
  "get_git_review_summary",
  "project_tree",
  "file_outline",
  "read_file",
  "batch_read_files",
  "search_files",
  "list_directory",
  "edit_file",
  "write_file",
  "apply_patch",
  "rollback_file",
  "run_shell",
  "run_background_shell",
  "read_shell_job",
  "list_shell_jobs",
  "stop_shell_job",
  "diagnose_changes",
  "inspect_web_page",
  "start_antigravity_task",
  "get_antigravity_task_status",
  "mac_mcp_doctor",
  "start_gemini_research",
  "get_gemini_research_status",
  "list_gemini_research_jobs",
  "switch_tool_profile",
]);

export const CODING_TOOLS = DEV_CODING_TOOLS;

/** desktop tier: operate computer software, no coding tools. */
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
  "list_terminal_sessions",
  "open_terminal_session",
  "send_terminal_command",
  "send_terminal_key",
  "read_terminal_output",
  "close_terminal_session",
  "inspect_web_page",
  "voyager_probe",
  "voyager_probe_report",
  "mac_mcp_doctor",
  "switch_tool_profile",
]);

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
  for (const key of ["path", "directory", "workspace_dir", "cwd"]) {
    if (typeof args[key] === "string" && args[key]) out.push(args[key]);
  }
  for (const key of ["files", "edits"]) {
    if (Array.isArray(args[key])) {
      for (const item of args[key]) {
        if (item && typeof item.path === "string" && item.path) out.push(item.path);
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
    return { ok: false, reason: "target text not found" };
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
    reason: `target text not found (best fuzzy score ${best.score.toFixed(3)} < ${fuzzyThreshold} or not unique)`,
  };
}

// ------------------------------------------------------------ log distillation

const ERROR_LINE_RE = /error|exception|fail|assertionerror|TS\d{4}|syntaxerror|typeerror|referenceerror/i;

/** Keep head + error lines with context + tail; cap total lines. */
export function distillLog(text, { maxLines = 40 } = {}) {
  const lines = String(text || "").split("\n");
  if (lines.length <= maxLines) return lines.join("\n").trim();
  const keep = new Set();
  for (let i = 0; i < Math.min(5, lines.length); i += 1) keep.add(i);
  for (let i = Math.max(0, lines.length - 10); i < lines.length; i += 1) keep.add(i);
  for (let i = 0; i < lines.length; i += 1) {
    if (ERROR_LINE_RE.test(lines[i])) {
      for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j += 1) keep.add(j);
    }
  }
  const sorted = [...keep].sort((a, b) => a - b).slice(0, maxLines);
  return sorted.map((i) => lines[i]).join("\n").trim();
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
        resolve({
          passed: exitCode === 0,
          exitCode,
          timedOut: Boolean(err?.killed),
          output: distillLog(combined),
        });
      },
    );
  });
}
