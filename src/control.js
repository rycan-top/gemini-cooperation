import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolvePath } from "./utils.js";

export function getControlStatePath(overridePath) {
  if (overridePath) return resolvePath(overridePath);
  const envVal = process.env.MAC_MCP_CONTROL_STATE_PATH?.trim();
  if (envVal) return resolvePath(envVal);
  return path.join(os.homedir(), ".gemini", "mac-mcp-run", "control-state.json");
}

/**
 * Read current local pause/emergency-stop control state.
 */
export function getControlState(overridePath) {
  const filePath = getControlStatePath(overridePath);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      paused: Boolean(raw?.paused),
      reason: typeof raw?.reason === "string" ? raw.reason : "",
      updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : null,
      statePath: filePath,
    };
  } catch {
    return {
      paused: false,
      reason: "",
      updatedAt: null,
      statePath: filePath,
    };
  }
}

/**
 * Update local pause/emergency-stop control state atomically.
 */
export function setControlPaused(paused, reason = "", overridePath) {
  const filePath = getControlStatePath(overridePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const next = {
    paused: Boolean(paused),
    reason: String(reason || "").trim(),
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
  return { ...next, statePath: filePath };
}
