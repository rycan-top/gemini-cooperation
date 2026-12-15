import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets, toolEvents } from "./audit.js";
import { resolvePath } from "./utils.js";

const pendingApprovals = new Map();

export function getPinStatePath(overridePath) {
  if (overridePath) return resolvePath(overridePath);
  const envVal = process.env.MAC_MCP_PIN_STATE_PATH?.trim();
  if (envVal) return resolvePath(envVal);
  return path.join(os.homedir(), ".gemini", "mac-mcp-run", "pin-gate.json");
}

function defaultEnabledFromEnv() {
  return ["1", "true", "yes", "on"].includes(
    String(process.env.MAC_MCP_PIN_GATE || "").trim().toLowerCase(),
  );
}

export function getPinGateConfig(overridePath) {
  const filePath = getPinStatePath(overridePath);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const ttl = Math.max(1, Math.min(480, Number(raw?.ttl_minutes) || 30));
    const unlockedUntil = typeof raw?.unlocked_until === "string" ? raw.unlocked_until : null;
    const isUnlocked = Boolean(unlockedUntil && Date.parse(unlockedUntil) > Date.now());
    return {
      enabled: Boolean(raw?.enabled),
      ttl_minutes: ttl,
      unlocked_until: isUnlocked ? unlockedUntil : null,
      unlocked: isUnlocked,
      updated_at: typeof raw?.updated_at === "string" ? raw.updated_at : null,
      state_path: filePath,
    };
  } catch {
    return {
      enabled: defaultEnabledFromEnv(),
      ttl_minutes: 30,
      unlocked_until: null,
      unlocked: false,
      updated_at: null,
      state_path: filePath,
    };
  }
}

function savePinGateConfig(next, overridePath) {
  const filePath = getPinStatePath(overridePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = {
    enabled: Boolean(next.enabled),
    ttl_minutes: Math.max(1, Math.min(480, Number(next.ttl_minutes) || 30)),
    unlocked_until: next.unlocked_until || null,
    updated_at: new Date().toISOString(),
  };
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  return getPinGateConfig(overridePath);
}

export function updatePinGateConfig({ enabled, ttl_minutes, lock_now = false, unlock_now = false } = {}, overridePath) {
  const current = getPinGateConfig(overridePath);
  const nextEnabled = enabled !== undefined ? Boolean(enabled) : current.enabled;
  const nextTtl = ttl_minutes !== undefined ? Math.max(1, Math.min(480, Number(ttl_minutes) || 30)) : current.ttl_minutes;
  let nextUnlockedUntil = current.unlocked_until;
  if (lock_now) {
    nextUnlockedUntil = null;
  } else if (unlock_now) {
    nextUnlockedUntil = new Date(Date.now() + nextTtl * 60_000).toISOString();
  }
  const saved = savePinGateConfig(
    { enabled: nextEnabled, ttl_minutes: nextTtl, unlocked_until: nextUnlockedUntil },
    overridePath,
  );
  toolEvents.emit("pin_state_changed", getPinGateStatus(overridePath));
  return saved;
}

export function listPendingPinApprovals() {
  const now = Date.now();
  const list = [];
  for (const [id, entry] of pendingApprovals.entries()) {
    if (entry.expires_at_ms <= now) continue;
    list.push({
      id,
      pin: entry.pin,
      tool: entry.tool,
      args_summary: entry.args_summary,
      created_at: entry.created_at,
      expires_at: entry.expires_at,
      remaining_sec: Math.max(0, Math.ceil((entry.expires_at_ms - now) / 1000)),
    });
  }
  return list;
}

export function getPinGateStatus(overridePath) {
  const cfg = getPinGateConfig(overridePath);
  return {
    ok: true,
    ...cfg,
    pending: listPendingPinApprovals(),
  };
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  try {
    const compact = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === "string") {
        compact[k] = v.length > 100 ? `${v.slice(0, 100)}…` : v;
      } else if (Array.isArray(v)) {
        compact[k] = `[${v.length} items]`;
      } else {
        compact[k] = v;
      }
    }
    const raw = JSON.stringify(compact);
    const safe = redactSecrets(raw);
    return safe.length > 220 ? `${safe.slice(0, 220)}…` : safe;
  } catch {
    return "";
  }
}

function timingSafePinEqual(a, b) {
  const sa = String(a ?? "").trim();
  const sb = String(b ?? "").trim();
  if (!sa || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sa, "utf8"), Buffer.from(sb, "utf8"));
}

function sendLocalPinNotification(tool, pin) {
  if (process.env.MAC_MCP_DISABLE_NOTIFY === "1" || process.platform !== "darwin") return;
  const esc = (s) => String(s || "").replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const script = `display notification "工具 ${esc(tool)} 请求写/执行权限 · 本地 PIN: ${esc(pin)}" with title "Mac MCP 本地 PIN 授权"`;
  execFile("/usr/bin/osascript", ["-e", script], { timeout: 2500 }, () => {});
}

/**
 * Enforce local 6-digit PIN approval before the first mutating MCP tool invocation
 * when pin_gate is enabled and the local unlock window is not currently active.
 */
export async function requestPinApproval({
  tool,
  args = {},
  timeoutMs = Number(process.env.MAC_MCP_PIN_TIMEOUT_MS || 45_000),
  overridePath,
} = {}) {
  const cfg = getPinGateConfig(overridePath);
  if (!cfg.enabled || cfg.unlocked) {
    return { allowed: true, reason: cfg.enabled ? "unlocked_window" : "disabled" };
  }

  const safeTimeout = Math.max(500, Math.min(120_000, Number(timeoutMs) || 45_000));
  const id = `pin_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const pin = String(crypto.randomInt(100000, 1000000));
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAtMs = now + safeTimeout;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const argsSummary = summarizeArgs(args);

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(id);
      toolEvents.emit("pin_state_changed", getPinGateStatus(overridePath));
      resolve({
        allowed: false,
        reason: "pin_approval_timeout",
        id,
        tool,
        message:
          "Local PIN approval timed out before confirmation. Approve the request in the local Cooperation panel (http://127.0.0.1:3848/cooperation) and retry.",
      });
    }, safeTimeout);

    pendingApprovals.set(id, {
      id,
      pin,
      tool,
      args_summary: argsSummary,
      created_at: createdAt,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      overridePath,
      resolve: (outcome) => {
        clearTimeout(timer);
        pendingApprovals.delete(id);
        resolve(outcome);
      },
    });

    toolEvents.emit("pin_approval_required", {
      id,
      pin,
      tool,
      args_summary: argsSummary,
      created_at: createdAt,
      expires_at: expiresAt,
    });
    toolEvents.emit("pin_state_changed", getPinGateStatus(overridePath));
    sendLocalPinNotification(tool, pin);
  });
}

/**
 * Locally approve or deny a pending PIN authorization request from 127.0.0.1 UI.
 */
export function resolvePinApproval({ id, pin = "", action = "allow_window" } = {}, overridePath) {
  const entry = pendingApprovals.get(String(id || "").trim());
  if (!entry) {
    return { ok: false, error: "待审批请求不存在或已过期" };
  }
  const cleanAction = String(action || "allow_window").trim().toLowerCase();
  if (cleanAction === "deny") {
    entry.resolve({
      allowed: false,
      reason: "pin_approval_denied",
      id: entry.id,
      tool: entry.tool,
      message: "Operation was denied locally via PIN authorization gate.",
    });
    toolEvents.emit("pin_state_changed", getPinGateStatus(overridePath || entry.overridePath));
    return { ok: true, action: "deny", status: getPinGateStatus(overridePath || entry.overridePath) };
  }

  if (!timingSafePinEqual(pin, entry.pin)) {
    return { ok: false, error: "6 位 PIN 码不匹配，请核对后重试" };
  }

  const statePath = overridePath || entry.overridePath;
  if (cleanAction === "allow_window") {
    const cfg = getPinGateConfig(statePath);
    savePinGateConfig(
      {
        enabled: cfg.enabled,
        ttl_minutes: cfg.ttl_minutes,
        unlocked_until: new Date(Date.now() + cfg.ttl_minutes * 60_000).toISOString(),
      },
      statePath,
    );
  }

  entry.resolve({ allowed: true, reason: cleanAction, id: entry.id, tool: entry.tool });
  const nextStatus = getPinGateStatus(statePath);
  toolEvents.emit("pin_state_changed", nextStatus);
  return { ok: true, action: cleanAction, status: nextStatus };
}
