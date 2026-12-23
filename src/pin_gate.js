import crypto from "node:crypto";
import { homeDir, sendNotification } from "./platform.js";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets, toolEvents } from "./audit.js";
import { resolvePath } from "./utils.js";

const pendingApprovals = new Map();
const approvedTickets = new Map(); // argsHash -> { expiresAtMs, tool, id }

function canonicalizeValue(val) {
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (val && typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) out[k] = canonicalizeValue(val[k]);
    }
    return out;
  }
  return val;
}

function computeArgsHash(tool, args) {
  try {
    return crypto
      .createHash("sha256")
      .update(JSON.stringify({ tool, args: canonicalizeValue(args ?? {}) }))
      .digest("hex")
      .slice(0, 16);
  } catch {
    return crypto.createHash("sha256").update(String(tool)).digest("hex").slice(0, 16);
  }
}

export function getPinStatePath(overridePath) {
  if (overridePath) return resolvePath(overridePath);
  const envVal = process.env.MAC_MCP_PIN_STATE_PATH?.trim();
  if (envVal) return resolvePath(envVal);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "pin-gate.json");
}

function getPinTicketsPath(overridePath) {
  return `${getPinStatePath(overridePath)}.tickets.json`;
}

function readDiskTickets(overridePath) {
  const file = getPinTicketsPath(overridePath);
  const now = Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const pending = {};
    for (const [id, rec] of Object.entries(raw?.pending || {})) {
      if (rec && Number(rec.expires_at_ms) > now) pending[id] = rec;
    }
    const approved = {};
    for (const [h, rec] of Object.entries(raw?.approved || {})) {
      if (rec && Number(rec.expiresAtMs) > now) approved[h] = rec;
    }
    const denied = {};
    for (const [id, ts] of Object.entries(raw?.denied || {})) {
      if (Number(ts) > now) denied[id] = Number(ts);
    }
    return { pending, approved, denied };
  } catch {
    return { pending: {}, approved: {}, denied: {} };
  }
}

function writeDiskTickets(state, overridePath) {
  const file = getPinTicketsPath(overridePath);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(2).toString("hex")}`;
    fs.writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, file);
  } catch {
    // non-fatal
  }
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
    approvedTickets.clear();
    for (const entry of [...pendingApprovals.values()]) {
      entry.resolve({
        allowed: false,
        reason: "pin_gate_locked",
        id: entry.id,
        tool: entry.tool,
        message: "PIN gate was manually locked; pending approvals were cleared.",
      });
    }
    writeDiskTickets({ pending: {}, approved: {}, denied: {} }, overridePath);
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

export function listPendingPinApprovals(overridePath) {
  const now = Date.now();
  const byId = new Map();
  for (const [id, entry] of pendingApprovals.entries()) {
    if (entry.expires_at_ms <= now) continue;
    byId.set(id, {
      id,
      pin: entry.pin,
      tool: entry.tool,
      args_summary: entry.args_summary,
      created_at: entry.created_at,
      expires_at: entry.expires_at,
      remaining_sec: Math.max(0, Math.ceil((entry.expires_at_ms - now) / 1000)),
    });
  }
  // Merge disk-persisted pending approvals so :3848 sees tickets created by :3847
  const disk = readDiskTickets(overridePath);
  for (const [id, entry] of Object.entries(disk.pending)) {
    if (byId.has(id) || Number(entry.expires_at_ms) <= now) continue;
    byId.set(id, {
      id,
      pin: entry.pin,
      tool: entry.tool,
      args_summary: entry.args_summary,
      created_at: entry.created_at,
      expires_at: entry.expires_at,
      remaining_sec: Math.max(0, Math.ceil((Number(entry.expires_at_ms) - now) / 1000)),
    });
  }
  return [...byId.values()];
}

export function getPinGateStatus(overridePath) {
  const cfg = getPinGateConfig(overridePath);
  return {
    ok: true,
    ...cfg,
    pending: listPendingPinApprovals(overridePath),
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
  if (process.env.MAC_MCP_DISABLE_NOTIFY === "1") return;
  sendNotification(
    "Mac MCP 本地 PIN 授权",
    `工具 ${tool} 请求写/执行权限 · 本地 PIN: ${pin}`,
  ).catch(() => {});
}

/**
 * Enforce local 6-digit PIN approval before the first mutating MCP tool invocation
 * when pin_gate is enabled and the local unlock window is not currently active.
 */
export async function requestPinApproval({
  tool,
  args = {},
  timeoutMs = Number(process.env.MAC_MCP_PIN_TIMEOUT_MS || 8_000),
  ticketTtlMs = 120_000,
  overridePath,
} = {}) {
  const cfg = getPinGateConfig(overridePath);
  if (!cfg.enabled || cfg.unlocked) {
    return { allowed: true, reason: cfg.enabled ? "unlocked_window" : "disabled" };
  }

  const now = Date.now();
  const argsHash = computeArgsHash(tool, args);
  // Real two-phase resume (in-memory + disk across :3847/:3848): consume single-use ticket immediately.
  for (const [h, rec] of approvedTickets.entries()) {
    if (rec.expiresAtMs <= now) approvedTickets.delete(h);
  }
  const existingApproved = approvedTickets.get(argsHash);
  if (existingApproved && existingApproved.expiresAtMs > now) {
    approvedTickets.delete(argsHash);
    const disk = readDiskTickets(overridePath);
    if (disk.approved[argsHash]) {
      delete disk.approved[argsHash];
      writeDiskTickets(disk, overridePath);
    }
    return { allowed: true, reason: "resumed_approved_ticket", id: existingApproved.id, tool };
  }
  const diskBefore = readDiskTickets(overridePath);
  if (diskBefore.approved[argsHash] && diskBefore.approved[argsHash].expiresAtMs > now) {
    const rec = diskBefore.approved[argsHash];
    delete diskBefore.approved[argsHash];
    writeDiskTickets(diskBefore, overridePath);
    return { allowed: true, reason: "resumed_approved_ticket", id: rec.id, tool };
  }

  // Deduplicate active pending approval for the exact same (tool, argsHash)
  for (const entry of pendingApprovals.values()) {
    if (entry.args_hash === argsHash && entry.expires_at_ms > now) {
      return {
        allowed: false,
        reason: "pin_approval_pending",
        status: "pending_approval",
        id: entry.id,
        tool,
        message:
          "Local PIN approval is already pending for this call. Approve in Cooperation panel (http://127.0.0.1:3848/cooperation) and retry to resume.",
      };
    }
  }

  // Short sync-wait (default 8s) prevents Gemini ~20s gateway timeouts;
  // ticket stays approvable in local Cooperation UI for `ticketTtlMs` (120s).
  const safeSyncWait = Math.max(500, Math.min(45_000, Number(timeoutMs) || 8_000));
  const safeTicketTtl = Math.max(safeSyncWait, Math.min(300_000, Number(ticketTtlMs) || 120_000));
  const id = `pin_${now}_${crypto.randomBytes(3).toString("hex")}`;
  const pin = String(crypto.randomInt(100000, 1000000));
  const createdAt = new Date(now).toISOString();
  const expiresAtMs = now + safeTicketTtl;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const argsSummary = summarizeArgs(args);

  diskBefore.pending[id] = {
    id,
    pin,
    tool,
    args_hash: argsHash,
    args_summary: argsSummary,
    created_at: createdAt,
    expires_at: expiresAt,
    expires_at_ms: expiresAtMs,
  };
  writeDiskTickets(diskBefore, overridePath);

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    const stopPoll = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const syncTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopPoll();
      resolve({
        allowed: false,
        reason: "pin_approval_pending",
        status: "pending_approval",
        id,
        tool,
        message:
          "Local PIN approval is pending (avoiding gateway timeout). Approve in Cooperation panel (http://127.0.0.1:3848/cooperation) and retry the same call to resume.",
      });
    }, safeSyncWait);

    const expireTimer = setTimeout(() => {
      stopPoll();
      pendingApprovals.delete(id);
      const d = readDiskTickets(overridePath);
      if (d.pending[id]) {
        delete d.pending[id];
        writeDiskTickets(d, overridePath);
      }
      toolEvents.emit("pin_state_changed", getPinGateStatus(overridePath));
    }, safeTicketTtl);
    expireTimer.unref?.();

    const finishEntry = (outcome) => {
      stopPoll();
      clearTimeout(syncTimer);
      clearTimeout(expireTimer);
      pendingApprovals.delete(id);
      const d = readDiskTickets(overridePath);
      delete d.pending[id];
      if (settled && outcome?.allowed) {
        const rec = { expiresAtMs: Date.now() + 120_000, tool, id };
        approvedTickets.set(argsHash, rec);
        d.approved[argsHash] = rec;
      }
      writeDiskTickets(d, overridePath);
      if (!settled) {
        settled = true;
        resolve(outcome);
      }
    };

    pendingApprovals.set(id, {
      id,
      pin,
      tool,
      args_hash: argsHash,
      args_summary: argsSummary,
      created_at: createdAt,
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
      overridePath,
      resolve: finishEntry,
    });

    // Cross-process poll during the short sync wait: if :3848 approved/denied this ticket on disk, wake immediately
    pollTimer = setInterval(() => {
      if (settled) {
        stopPoll();
        return;
      }
      const latestCfg = getPinGateConfig(overridePath);
      if (!latestCfg.enabled || latestCfg.unlocked) {
        finishEntry({ allowed: true, reason: "allow_window", id, tool });
        return;
      }
      const d = readDiskTickets(overridePath);
      if (d.denied[id]) {
        delete d.denied[id];
        writeDiskTickets(d, overridePath);
        finishEntry({
          allowed: false,
          reason: "pin_approval_denied",
          id,
          tool,
          message: "Operation was denied locally via PIN authorization gate.",
        });
        return;
      }
      if (d.approved[argsHash] && d.approved[argsHash].expiresAtMs > Date.now()) {
        delete d.approved[argsHash];
        writeDiskTickets(d, overridePath);
        finishEntry({ allowed: true, reason: "allow_once", id, tool });
      }
    }, 350);
    pollTimer.unref?.();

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
 * Locally approve or deny a pending PIN authorization request from 127.0.0.1 UI
 * (supports both single-process and two-process :3847/:3848 deployments).
 */
export function resolvePinApproval({ id, pin = "", action = "allow_window" } = {}, overridePath) {
  const cleanId = String(id || "").trim();
  const memEntry = pendingApprovals.get(cleanId);
  const disk = readDiskTickets(overridePath);
  const diskEntry = disk.pending[cleanId];
  const entry = memEntry || diskEntry;
  if (!entry) {
    return { ok: false, error: "待审批请求不存在或已过期" };
  }
  const cleanAction = String(action || "allow_window").trim().toLowerCase();
  const statePath = overridePath || memEntry?.overridePath;

  if (cleanAction === "deny") {
    if (memEntry) {
      memEntry.resolve({
        allowed: false,
        reason: "pin_approval_denied",
        id: memEntry.id,
        tool: memEntry.tool,
        message: "Operation was denied locally via PIN authorization gate.",
      });
    } else {
      delete disk.pending[cleanId];
      disk.denied[cleanId] = Date.now() + 60_000;
      writeDiskTickets(disk, statePath);
    }
    const nextStatus = getPinGateStatus(statePath);
    toolEvents.emit("pin_state_changed", nextStatus);
    return { ok: true, action: "deny", status: nextStatus };
  }

  if (!timingSafePinEqual(pin, entry.pin)) {
    return { ok: false, error: "6 位 PIN 码不匹配，请核对后重试" };
  }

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

  if (memEntry) {
    memEntry.resolve({ allowed: true, reason: cleanAction, id: memEntry.id, tool: memEntry.tool });
  } else {
    delete disk.pending[cleanId];
    if (entry.args_hash) {
      disk.approved[entry.args_hash] = {
        expiresAtMs: Date.now() + 120_000,
        tool: entry.tool,
        id: entry.id,
      };
    }
    writeDiskTickets(disk, statePath);
  }
  const nextStatus = getPinGateStatus(statePath);
  toolEvents.emit("pin_state_changed", nextStatus);
  return { ok: true, action: cleanAction, status: nextStatus };
}
