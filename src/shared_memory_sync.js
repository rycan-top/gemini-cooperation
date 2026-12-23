import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./platform.js";

const MAX_SYNC_ENTRIES = 25;
const MAX_DELTA_CHARS = 360;

export const SHARED_SYNC_MUTATING_TOOLS = new Set([
  "edit_file",
  "write_file",
  "apply_patch",
  "rollback_file",
  "write_handoff",
  "start_desktop_task",
  "start_antigravity_task",
  "manage_antigravity_worktree",
]);

function getSyncStatePath(overridePath) {
  if (overridePath) return overridePath;
  const envPath = process.env.MAC_MCP_SYNC_STATE_PATH?.trim();
  if (envPath) return envPath;
  return path.join(homeDir(), ".gemini-cooperation", "client-sync-state.json");
}

function readState(overridePath) {
  const file = getSyncStatePath(overridePath);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      seq: Number(raw?.seq || 0),
      entries: Array.isArray(raw?.entries) ? raw.entries.slice(-MAX_SYNC_ENTRIES) : [],
      watermarks: raw?.watermarks && typeof raw.watermarks === "object" ? raw.watermarks : {},
    };
  } catch {
    return { seq: 0, entries: [], watermarks: {} };
  }
}

function writeStateAtomic(state, overridePath) {
  const file = getSyncStatePath(overridePath);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 6)}`;
    fs.writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
}

export function normalizeCallerId(rawCaller) {
  const s = String(rawCaller || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (s.includes("antigravity") || s.includes("agy")) return "antigravity";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("muse")) return "muse";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("claude")) return "claude";
  return s.slice(0, 32);
}

/**
 * Record a mutating action from `caller` so peer clients (e.g. Gemini.app <-> Antigravity)
 * automatically receive a concise ~300-char delta on their next tool call.
 */
export function recordSharedMutation({ caller = "unknown", tool = "", paths = [], summary = "", overridePath } = {}) {
  const cleanCaller = normalizeCallerId(caller);
  const state = readState(overridePath);
  const nextSeq = state.seq + 1;
  const shortPaths = (Array.isArray(paths) ? paths : [])
    .slice(0, 3)
    .map((p) => path.basename(String(p || "")))
    .filter(Boolean);
  const note = String(summary || "").replace(/\s+/g, " ").trim().slice(0, 110);
  state.seq = nextSeq;
  state.entries.push({
    seq: nextSeq,
    ts: new Date().toISOString().slice(11, 19),
    caller: cleanCaller,
    tool: String(tool || ""),
    files: shortPaths,
    note,
  });
  if (state.entries.length > MAX_SYNC_ENTRIES) {
    state.entries = state.entries.slice(-MAX_SYNC_ENTRIES);
  }
  state.watermarks[cleanCaller] = nextSeq;
  writeStateAtomic(state, overridePath);
  return nextSeq;
}

/**
 * Read unseen peer mutations for `caller` and advance `caller`'s watermark.
 * Returns null when nothing new from other clients exists.
 */
export function peekPeerSyncDelta({ caller = "unknown", overridePath } = {}) {
  const cleanCaller = normalizeCallerId(caller);
  const state = readState(overridePath);
  if (state.entries.length === 0) return { text: null, seq: state.seq };
  const seenSeq = Number(state.watermarks[cleanCaller] || 0);
  const unseen = state.entries.filter((e) => e.seq > seenSeq && e.caller !== cleanCaller);
  if (unseen.length === 0) {
    if (state.seq > seenSeq) {
      state.watermarks[cleanCaller] = state.seq;
      writeStateAtomic(state, overridePath);
    }
    return { text: null, seq: state.seq };
  }

  const lines = [];
  let len = 0;
  for (let i = unseen.length - 1; i >= 0; i -= 1) {
    const e = unseen[i];
    const filePart = e.files?.length ? ` [${e.files.join(",")}]` : "";
    const line = `${e.ts} ${e.caller}:${e.tool}${filePart}${e.note ? ` — ${e.note}` : ""}`;
    if (len + line.length + 2 > MAX_DELTA_CHARS && lines.length > 0) break;
    lines.unshift(line);
    len += line.length + 2;
  }
  return { text: lines.join(" | "), seq: state.seq };
}

export function ackPeerSyncWatermark({ caller = "unknown", seq = 0, overridePath } = {}) {
  const cleanCaller = normalizeCallerId(caller);
  const state = readState(overridePath);
  const cur = Number(state.watermarks[cleanCaller] || 0);
  const next = Math.max(cur, Number(seq || 0));
  if (next > cur) {
    state.watermarks[cleanCaller] = next;
    writeStateAtomic(state, overridePath);
  }
}

export function consumePeerSyncDelta({ caller = "unknown", overridePath } = {}) {
  const peeked = peekPeerSyncDelta({ caller, overridePath });
  if (peeked.text) {
    ackPeerSyncWatermark({ caller, seq: peeked.seq, overridePath });
  }
  return peeked.text;
}

/**
 * Safely attach a compact peer-sync delta to an MCP tool result without breaking JSON payloads.
 */
export function attachPeerSyncDelta(result, deltaText) {
  if (!deltaText || !result || !Array.isArray(result.content) || result.content.length === 0) return result;
  const first = result.content[0];
  if (first?.type !== "text" || typeof first.text !== "string") return result;
  const raw = first.text;
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        obj._shared_sync = deltaText;
        const nextContent = [...result.content];
        nextContent[0] = { ...first, text: JSON.stringify(obj) };
        return { ...result, content: nextContent };
      }
    } catch {
      // fall through to plain text
    }
  }
  if (trimmed.startsWith("[")) {
    // Do not corrupt JSON arrays
    return result;
  }
  const nextContent = [...result.content];
  nextContent[0] = { ...first, text: `${raw}\n[Shared-Sync] ${deltaText}` };
  return { ...result, content: nextContent };
}
