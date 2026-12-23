import { homeDir } from "./platform.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePath } from "./utils.js";

export function getControlStatePath(overridePath) {
  if (overridePath) return resolvePath(overridePath);
  const envVal = process.env.MAC_MCP_CONTROL_STATE_PATH?.trim();
  if (envVal) return resolvePath(envVal);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "control-state.json");
}

function sanitizeServerName(name) {
  return String(name || "").trim().slice(0, 80);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Read current local pause/emergency-stop control state and custom MCP server name.
 */
export function getControlState(overridePath) {
  const filePath = getControlStatePath(overridePath);
  const envName = sanitizeServerName(process.env.MAC_MCP_SERVER_NAME);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const savedName = typeof raw?.serverName === "string" ? sanitizeServerName(raw.serverName) : "";
    return {
      paused: Boolean(raw?.paused),
      reason: typeof raw?.reason === "string" ? raw.reason : "",
      serverName: savedName,
      effectiveServerName: savedName || envName || "mac-mcp-server",
      replyNotifyEnabled: raw?.replyNotifyEnabled !== undefined ? Boolean(raw.replyNotifyEnabled) : true,
      replyNotifySkipFrontmost: raw?.replyNotifySkipFrontmost !== undefined ? Boolean(raw.replyNotifySkipFrontmost) : true,
      longSessionRemindEnabled: raw?.longSessionRemindEnabled !== undefined ? Boolean(raw.longSessionRemindEnabled) : true,
      longSessionTurnThreshold: clampInt(raw?.longSessionTurnThreshold, 5, 200, 20),
      longSessionCharThreshold: clampInt(raw?.longSessionCharThreshold, 20_000, 500_000, 70_000),
      transportTraceEnabled: typeof raw?.transportTraceEnabled === "boolean" ? raw.transportTraceEnabled : null,
      updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : null,
      statePath: filePath,
    };
  } catch {
    return {
      paused: false,
      reason: "",
      serverName: "",
      effectiveServerName: envName || "mac-mcp-server",
      replyNotifyEnabled: true,
      replyNotifySkipFrontmost: true,
      longSessionRemindEnabled: true,
      longSessionTurnThreshold: 20,
      longSessionCharThreshold: 70_000,
      transportTraceEnabled: null,
      updatedAt: null,
      statePath: filePath,
    };
  }
}

export function getEffectiveServerName(overridePath) {
  return getControlState(overridePath).effectiveServerName;
}

function writeControlStateAtomic(filePath, next) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Update local pause/emergency-stop control state atomically.
 */
export function setControlPaused(paused, reason = "", overridePath) {
  const prev = getControlState(overridePath);
  const filePath = prev.statePath;
  const next = {
    paused: Boolean(paused),
    reason: String(reason || "").trim(),
    serverName: prev.serverName || "",
    replyNotifyEnabled: prev.replyNotifyEnabled,
    replyNotifySkipFrontmost: prev.replyNotifySkipFrontmost,
    longSessionRemindEnabled: prev.longSessionRemindEnabled,
    longSessionTurnThreshold: prev.longSessionTurnThreshold,
    longSessionCharThreshold: prev.longSessionCharThreshold,
    ...(typeof prev.transportTraceEnabled === "boolean" ? { transportTraceEnabled: prev.transportTraceEnabled } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeControlStateAtomic(filePath, next);
  return getControlState(overridePath);
}

/**
 * Persist custom MCP server name atomically (empty string clears override and falls back to env/default).
 */
export function setControlServerName(serverName = "", overridePath) {
  const prev = getControlState(overridePath);
  const filePath = prev.statePath;
  const next = {
    paused: Boolean(prev.paused),
    reason: prev.reason || "",
    serverName: sanitizeServerName(serverName),
    replyNotifyEnabled: prev.replyNotifyEnabled,
    replyNotifySkipFrontmost: prev.replyNotifySkipFrontmost,
    longSessionRemindEnabled: prev.longSessionRemindEnabled,
    longSessionTurnThreshold: prev.longSessionTurnThreshold,
    longSessionCharThreshold: prev.longSessionCharThreshold,
    ...(typeof prev.transportTraceEnabled === "boolean" ? { transportTraceEnabled: prev.transportTraceEnabled } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeControlStateAtomic(filePath, next);
  return getControlState(overridePath);
}

/**
 * Persist opt-in HTTP / JSON-RPC transport trace switch atomically (takes effect immediately without restart).
 */
export function setControlTransportTrace(enabled, overridePath) {
  const prev = getControlState(overridePath);
  const filePath = prev.statePath;
  const next = {
    paused: Boolean(prev.paused),
    reason: prev.reason || "",
    serverName: prev.serverName || "",
    replyNotifyEnabled: prev.replyNotifyEnabled,
    replyNotifySkipFrontmost: prev.replyNotifySkipFrontmost,
    longSessionRemindEnabled: prev.longSessionRemindEnabled,
    longSessionTurnThreshold: prev.longSessionTurnThreshold,
    longSessionCharThreshold: prev.longSessionCharThreshold,
    transportTraceEnabled: Boolean(enabled),
    updatedAt: new Date().toISOString(),
  };
  writeControlStateAtomic(filePath, next);
  return getControlState(overridePath);
}

/**
 * Persist reply-completion desktop notification settings atomically.
 */
export function setControlReplyNotify({
  enabled,
  skipFrontmost,
  longSessionRemindEnabled,
  longSessionTurnThreshold,
  longSessionCharThreshold,
} = {}, overridePath) {
  const prev = getControlState(overridePath);
  const filePath = prev.statePath;
  const next = {
    paused: Boolean(prev.paused),
    reason: prev.reason || "",
    serverName: prev.serverName || "",
    replyNotifyEnabled: enabled !== undefined ? Boolean(enabled) : prev.replyNotifyEnabled,
    replyNotifySkipFrontmost: skipFrontmost !== undefined ? Boolean(skipFrontmost) : prev.replyNotifySkipFrontmost,
    longSessionRemindEnabled:
      longSessionRemindEnabled !== undefined ? Boolean(longSessionRemindEnabled) : prev.longSessionRemindEnabled,
    longSessionTurnThreshold:
      longSessionTurnThreshold !== undefined
        ? clampInt(longSessionTurnThreshold, 5, 200, prev.longSessionTurnThreshold)
        : prev.longSessionTurnThreshold,
    longSessionCharThreshold:
      longSessionCharThreshold !== undefined
        ? clampInt(longSessionCharThreshold, 20_000, 500_000, prev.longSessionCharThreshold)
        : prev.longSessionCharThreshold,
    ...(typeof prev.transportTraceEnabled === "boolean" ? { transportTraceEnabled: prev.transportTraceEnabled } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeControlStateAtomic(filePath, next);
  return getControlState(overridePath);
}
