import { homeDir } from "./platform.js";
import { normalizeMcpCaller } from "./caller_context.js";
import { getControlState } from "./control.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePath } from "./utils.js";

export const toolEvents = new EventEmitter();
toolEvents.setMaxListeners(50);

const recentToolEvents = [];
const MAX_RECENT_TOOL_EVENTS = 1000;
export const RECENT_TOOL_EVENT_TTL_MS = 5 * 60 * 1000;

function pruneExpiredToolEvents(maxAgeMs = RECENT_TOOL_EVENT_TTL_MS) {
  const cutoff = Date.now() - Math.max(1000, Number(maxAgeMs) || RECENT_TOOL_EVENT_TTL_MS);
  for (let i = recentToolEvents.length - 1; i >= 0; i -= 1) {
    const item = recentToolEvents[i];
    if (item?.status === "running") continue;
    const tsMs = item?.ts ? Date.parse(item.ts) : 0;
    if (Number.isFinite(tsMs) && tsMs > 0 && tsMs < cutoff) {
      recentToolEvents.splice(i, 1);
    }
  }
}

export function formatToolArgHint(toolName, args) {
  if (!args || typeof args !== "object") return "";
  const pick =
    args.path ||
    args.command ||
    args.workspace_dir ||
    args.directory ||
    args.session_id ||
    args.query ||
    args.title ||
    args.id ||
    "";
  if (!pick) return "";
  const clean = redactSecrets(String(pick)).replace(/\s+/g, " ").trim();
  return clean.length > 90 ? `${clean.slice(0, 90)}…` : clean;
}

export function emitToolEvent(evt) {
  const record = {
    id: evt.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    tool: String(evt.tool || "unknown"),
    status: evt.status || "ok",
    hint: evt.hint !== undefined ? redactSecrets(String(evt.hint)) : formatToolArgHint(evt.tool, evt.args),
    elapsed_ms: typeof evt.elapsed_ms === "number" ? evt.elapsed_ms : null,
    response_chars: typeof evt.response_chars === "number" ? evt.response_chars : null,
    error: evt.error ? redactSecrets(String(evt.error)).slice(0, 300) : null,
    caller: normalizeMcpCaller(evt.caller),
    client_id: evt.client_id ? String(evt.client_id) : "",
    ts: evt.ts || new Date().toISOString(),
  };
  pruneExpiredToolEvents();
  const existingIdx = recentToolEvents.findIndex((item) => item.id === record.id);
  if (existingIdx >= 0) {
    recentToolEvents[existingIdx] = record;
  } else {
    recentToolEvents.unshift(record);
    if (recentToolEvents.length > MAX_RECENT_TOOL_EVENTS) {
      recentToolEvents.length = MAX_RECENT_TOOL_EVENTS;
    }
  }
  toolEvents.emit("tool_event", record);
  return record;
}

function readRecentDiskAuditEvents(maxAgeMs, limit) {
  try {
    const logPath = getAuditLogPath();
    if (!logPath || !fs.existsSync(logPath)) return [];
    const st = fs.statSync(logPath);
    if (!st.size) return [];
    // Tail at most 64 KiB so frequent HUD polls stay sub-millisecond even on large logs.
    const readBytes = Math.min(st.size, 65536);
    const fd = fs.openSync(logPath, "r");
    const buf = Buffer.allocUnsafe(readBytes);
    try {
      fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString("utf8");
    const lines = (st.size > readBytes ? text.slice(text.indexOf("\n") + 1) : text)
      .split("\n")
      .filter((l) => l.trim().startsWith("{"));
    const cutoff = Date.now() - Math.max(1000, Number(maxAgeMs) || RECENT_TOOL_EVENT_TTL_MS);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      let rec;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      const tsStr = String(rec.timestamp || rec.ts || "");
      const tsMs = tsStr ? Date.parse(tsStr) : 0;
      if (!Number.isFinite(tsMs) || tsMs < cutoff) break;
      // Exclude local test-runner and internal non-MCP entries from the live MCP execution feed.
      if (rec.client_id === "local-test" || String(rec.caller || "").includes("本地测试")) continue;
      const cleanCaller = normalizeMcpCaller(rec.caller);
      if (!cleanCaller) continue;
      out.push({
        id: `disk-${tsMs}-${rec.tool || "unknown"}-${i}`,
        tool: String(rec.tool || "unknown"),
        status: rec.ok === false ? "error" : "ok",
        hint: formatToolArgHint(rec.tool, rec.args),
        elapsed_ms: typeof rec.durationMs === "number" ? rec.durationMs : null,
        response_chars: typeof rec.response_chars === "number" ? rec.response_chars : null,
        error: rec.error ? redactSecrets(String(rec.error)).slice(0, 300) : null,
        caller: cleanCaller,
        client_id: rec.client_id || "",
        ts: tsStr,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function getRecentToolEvents(limit = MAX_RECENT_TOOL_EVENTS, maxAgeMs = RECENT_TOOL_EVENT_TTL_MS) {
  pruneExpiredToolEvents(maxAgeMs);
  const n = Math.max(1, Math.min(Number(limit) || MAX_RECENT_TOOL_EVENTS, MAX_RECENT_TOOL_EVENTS));
  const mem = recentToolEvents.slice(0, n);
  const disk = readRecentDiskAuditEvents(maxAgeMs, n);
  if (!disk.length) return mem;
  // Merge in-memory live events (including "running") with cross-process audit.jsonl entries (:3847 -> :3848).
  const seen = new Set(
    mem.map((e) => `${e.tool}|${Math.floor((Date.parse(e.ts || "") || 0) / 1000)}|${e.elapsed_ms ?? ""}`),
  );
  const merged = [...mem];
  for (const d of disk) {
    const key = `${d.tool}|${Math.floor((Date.parse(d.ts || "") || 0) / 1000)}|${d.elapsed_ms ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(d);
    }
  }
  merged.sort((a, b) => (Date.parse(b.ts || "") || 0) - (Date.parse(a.ts || "") || 0));
  return merged.slice(0, n);
}

export function emitWorkspaceChange(detail = {}) {
  toolEvents.emit("changes_updated", {
    ts: new Date().toISOString(),
    ...detail,
  });
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|xoxa|xoxr|AIza)[-_]?[A-Za-z0-9]{16,}\b/g,
  /\b(?:Bearer|Bot)\s+[A-Za-z0-9._\-~+/=]{16,}\b/gi,
  /((?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|auth[_-]?token)\s*[:=]\s*["']?)([^\s"',;)}\]]{8,})(["']?)/gi,
];

/**
 * Redact common secrets, tokens, private keys, and credential assignments from text.
 */
export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return input;
  let output = input;

  output = output.replace(SECRET_PATTERNS[0], "[REDACTED_PRIVATE_KEY]");
  output = output.replace(SECRET_PATTERNS[1], (match) => {
    const prefix = match.slice(0, 4);
    return `${prefix}***[REDACTED]***`;
  });
  output = output.replace(SECRET_PATTERNS[2], (match) => {
    const spaceIdx = match.indexOf(" ");
    const scheme = spaceIdx > 0 ? match.slice(0, spaceIdx) : "Bearer";
    return `${scheme} [REDACTED_TOKEN]`;
  });
  output = output.replace(SECRET_PATTERNS[3], (_match, prefix, _secret, suffix) => {
    return `${prefix}[REDACTED]${suffix || ""}`;
  });

  return output;
}

/**
 * Resolve the path for the JSONL audit log.
 * Disabled when MAC_MCP_AUDIT_LOG is explicitly set to "off" or "false" or "0".
 */
export function getAuditLogPath(overridePath) {
  if (overridePath) return resolvePath(overridePath);
  const envVal = process.env.MAC_MCP_AUDIT_LOG?.trim();
  if (envVal && ["off", "false", "0", "none"].includes(envVal.toLowerCase())) {
    return null;
  }
  if (envVal) {
    return resolvePath(envVal);
  }
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "audit.jsonl");
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return {};
  const summary = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "string") {
      const redacted = redactSecrets(v);
      summary[k] = redacted.length > 200 ? `${redacted.slice(0, 200)}...[len=${redacted.length}]` : redacted;
    } else if (Array.isArray(v)) {
      summary[k] = `[Array(${v.length})]`;
    } else if (v && typeof v === "object") {
      summary[k] = "[Object]";
    } else {
      summary[k] = v;
    }
  }
  return summary;
}

/**
 * Append a single redacted audit record as JSONL. Best-effort; never throws.
 */
export function appendAuditLog(entry, logPathOverride) {
  try {
    const targetPath = getAuditLogPath(logPathOverride);
    if (!targetPath) return;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const record = {
      timestamp: new Date().toISOString(),
      ...entry,
      args: entry.args !== undefined ? summarizeArgs(entry.args) : undefined,
      error: entry.error ? redactSecrets(String(entry.error)) : undefined,
    };
    fs.appendFileSync(targetPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Ignore audit write failures so tool execution is never disrupted
  }
}

const TRACE_MAX_BYTES = 1024 * 1024; // 1 MiB rotation threshold

/**
 * Whether opt-in /mcp HTTP transport diagnostic tracing is enabled.
 * Disabled by default; can be toggled at runtime via control-state.json (UI switch)
 * or enabled via MAC_MCP_TRACE_TRANSPORT=1 when unset in control state.
 */
export function isTransportTraceEnabled(controlStatePathOverride) {
  try {
    const ctrl = getControlState(controlStatePathOverride);
    if (typeof ctrl.transportTraceEnabled === "boolean") {
      return ctrl.transportTraceEnabled;
    }
  } catch {
    // fall through to env check
  }
  const raw = (process.env.MAC_MCP_TRACE_TRANSPORT || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function getTransportTracePath(overridePath) {
  if (overridePath) return resolvePath(overridePath);
  const envPath = process.env.MAC_MCP_TRACE_PATH?.trim();
  if (envPath) return resolvePath(envPath);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "transport-trace.jsonl");
}

/**
 * Append a compact metadata-only /mcp HTTP transport trace entry (no bodies or tokens).
 * Automatically rotates to .1 when file exceeds 1 MiB. Best-effort; never throws.
 */
export function appendTransportTrace(entry, tracePathOverride) {
  try {
    if (!tracePathOverride && !isTransportTraceEnabled()) return;
    const targetPath = getTransportTracePath(tracePathOverride);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    try {
      const st = fs.statSync(targetPath);
      if (st.size >= TRACE_MAX_BYTES) {
        fs.renameSync(targetPath, `${targetPath}.1`);
      }
    } catch {
      // file does not exist yet
    }

    const record = {
      timestamp: new Date().toISOString(),
      method: entry.method || "",
      path: entry.path || "",
      status: entry.status ?? null,
      durationMs: entry.durationMs ?? null,
      aborted: Boolean(entry.aborted),
      rpcMethod: entry.rpcMethod || null,
      toolName: entry.toolName || null,
      error: entry.error ? redactSecrets(String(entry.error)).slice(0, 300) : null,
    };
    fs.appendFileSync(targetPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Ignore trace failures
  }
}
