// Multi-provider quota/account panel: Provider Registry + Account Vault + Quota Adapter.
// Config (non-secret) lives in ~/.gemini-cooperation/providers.json (user data dir, not repo).
// Secrets live in macOS Keychain (service: com.gemini.cooperation.providers) on macOS,
// with automatic 0600 local file fallback (~/.gemini-cooperation/provider-secrets.json)
// on non-macOS or isolated test directories; never returned to UI, never logged.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getAuditLogPath } from "../audit.js";
import { normalizeMcpCaller } from "../caller_context.js";
import { homeDir } from "../platform.js";

const execFileAsync = promisify(execFile);
const KEYCHAIN_SERVICE = "com.gemini.cooperation.providers";

export const PRESET_PROVIDERS = [
  { id: "gemini", name: "Gemini", adapter: "gemini_existing", baseUrl: "" },
  { id: "openai", name: "GPT", adapter: "balance_api", baseUrl: "https://api.openai.com" },
  { id: "anthropic", name: "Claude", adapter: "manual", baseUrl: "https://api.anthropic.com" },
  { id: "xai", name: "Grok", adapter: "balance_api", baseUrl: "https://api.x.ai" },
  { id: "moonshot", name: "Kimi", adapter: "balance_api", baseUrl: "https://api.moonshot.cn" },
  { id: "deepseek", name: "DeepSeek", adapter: "balance_api", baseUrl: "https://api.deepseek.com" },
  { id: "zhipu", name: "GLM", adapter: "balance_api", baseUrl: "https://open.bigmodel.cn" },
  { id: "muse", name: "Muse", adapter: "muse_app", baseUrl: "" },
];

const AUTH_TYPES = new Set(["api_key", "oauth_cli", "session_ref", "manual"]);
function defaultAuthType(adapter) {
  if (adapter === "gemini_existing") return "oauth_cli";
  if (adapter === "balance_api") return "api_key";
  return "manual";
}

function dataDir() {
  return process.env.GC_PROVIDERS_DIR || path.join(homeDir(), ".gemini-cooperation");
}
export function providersConfigPath() { return path.join(dataDir(), "providers.json"); }
function secretsPath() { return path.join(dataDir(), "provider-secrets.json"); }
function keychainIndexPath() { return path.join(dataDir(), "provider-keychain-index.json"); }

function shouldUseKeychain() {
  if (process.platform !== "darwin") return false;
  if (process.env.GC_PROVIDERS_USE_FILE_VAULT === "1") return false;
  // Keep isolated temp-dir tests hermetically on 0600 file vault without touching the user's Keychain.
  if (process.env.GC_PROVIDERS_DIR) return false;
  return true;
}

export function vaultBackend() {
  return shouldUseKeychain() ? "keychain" : "file";
}

export function parseResetLabelToIso(label, nowMs = Date.now()) {
  const s = String(label || "").trim();
  if (!s) return "";
  const direct = Date.parse(s);
  if (Number.isFinite(direct) && /^\d{4}-\d{2}-\d{2}/.test(s)) return new Date(direct).toISOString();
  // Match Chinese "12月23日" / "12月23日 08:00"
  const mZh = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2}):(\d{2}))?/);
  if (mZh) {
    const now = new Date(nowMs);
    const month = Number(mZh[1]) - 1;
    const day = Number(mZh[2]);
    const hour = mZh[3] !== undefined ? Number(mZh[3]) : 0;
    const minute = mZh[4] !== undefined ? Number(mZh[4]) : 0;
    let year = now.getFullYear();
    let candidate = new Date(year, month, day, hour, minute, 0, 0);
    if (candidate.getTime() < nowMs - 24 * 3600 * 1000) {
      candidate = new Date(year + 1, month, day, hour, minute, 0, 0);
    }
    return candidate.toISOString();
  }
  return "";
}

function sanitizeCalibration(cal) {
  if (!cal || typeof cal !== "object") return undefined;
  const resetLabel = String(cal.resetLabel || "").trim().slice(0, 60);
  const resetAt = String(cal.resetAt || "") || parseResetLabelToIso(resetLabel);
  const out = {
    label: String(cal.label || "周限额").trim().slice(0, 24) || "周限额",
    usedPercent: clampPct(cal.usedPercent),
    resetAt,
    ...(resetLabel ? { resetLabel } : {}),
    ...(cal.source ? { source: String(cal.source).slice(0, 32) } : {}),
    syncedAt: String(cal.syncedAt || ""),
  };
  if (cal.secondaryWindow && typeof cal.secondaryWindow === "object" && cal.secondaryWindow.usedPercent !== undefined && cal.secondaryWindow.usedPercent !== "") {
    out.secondaryWindow = {
      label: String(cal.secondaryWindow.label || "5h 窗口").trim().slice(0, 24) || "5h 窗口",
      usedPercent: clampPct(cal.secondaryWindow.usedPercent),
      resetAt: String(cal.secondaryWindow.resetAt || ""),
    };
  }
  return out;
}

function defaultConfig() {
  return {
    version: 1,
    activeProviderId: "gemini",
    providers: PRESET_PROVIDERS.map((p, i) => ({
      ...p,
      enabled: p.id === "gemini" || p.id === "muse",
      order: i + 1,
      activeAccountId: `${p.id}-main`,
      accounts: [{
        id: `${p.id}-main`,
        label: p.id === "muse" ? "免费版" : "主账号",
        plan: p.id === "muse" ? "free" : "",
        authType: defaultAuthType(p.adapter),
        authRef: `keychain:quota:${p.id}-main`,
      }],
    })),
  };
}

export function sanitizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.providers)) return base;
  const seen = new Set();
  const providers = [];
  for (const p of raw.providers) {
    const id = String(p?.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const adapter = p.adapter === "oauth_quota" && id === "gemini"
      ? "gemini_existing"
      : (["gemini_existing", "balance_api", "manual", "muse_app"].includes(p.adapter) ? p.adapter : "manual");
    const accounts = (Array.isArray(p.accounts) ? p.accounts : []).map((a) => {
      const cal = sanitizeCalibration(a?.calibration);
      return {
        id: String(a?.id || `${id}-main`).trim(),
        label: String(a?.label || "主账号").slice(0, 40),
        plan: String(a?.plan || "").slice(0, 20),
        authType: AUTH_TYPES.has(a?.authType) ? a.authType : defaultAuthType(adapter),
        authRef: String(a?.authRef || `keychain:quota:${a?.id || id + "-main"}`),
        ...(cal ? { calibration: cal } : {}),
      };
    }).filter((a) => a.id);
    if (!accounts.length) {
      accounts.push({ id: `${id}-main`, label: "主账号", plan: "", authType: defaultAuthType(adapter), authRef: `keychain:quota:${id}-main` });
    }
    providers.push({
      id, name: String(p.name || id).slice(0, 30),
      adapter,
      baseUrl: String(p.baseUrl || "").slice(0, 200),
      enabled: p.enabled !== false,
      order: Number(p.order) || providers.length + 1,
      activeAccountId: accounts.some((a) => a.id === p.activeAccountId) ? p.activeAccountId : accounts[0].id,
      accounts,
    });
  }
  if (!providers.length) return base;
  providers.sort((a, b) => a.order - b.order);
  return { version: 1, activeProviderId: providers.some((p) => p.id === raw.activeProviderId) ? raw.activeProviderId : providers[0].id, providers };
}
function clampPct(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0; }

export function loadProvidersConfig() {
  try { return sanitizeConfig(JSON.parse(fs.readFileSync(providersConfigPath(), "utf8"))); }
  catch { return defaultConfig(); }
}
export function saveProvidersConfig(cfg) {
  const clean = sanitizeConfig(cfg);
  fs.mkdirSync(dataDir(), { recursive: true });
  const tmp = providersConfigPath() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, providersConfigPath());
  return clean;
}

// --- Account Vault (macOS Keychain with 0600 file fallback; secrets never exposed) ---
function loadFileSecrets() { try { return JSON.parse(fs.readFileSync(secretsPath(), "utf8")); } catch { return {}; } }
function saveFileSecrets(all) {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(secretsPath(), JSON.stringify(all), { mode: 0o600 });
  try { fs.chmodSync(secretsPath(), 0o600); } catch {}
}
function loadKeychainIndex() {
  try {
    const arr = JSON.parse(fs.readFileSync(keychainIndexPath(), "utf8"));
    return new Set(Array.isArray(arr) ? arr.map((x) => String(x || "")) : []);
  } catch {
    return new Set();
  }
}
function saveKeychainIndex(set) {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(keychainIndexPath(), JSON.stringify([...set].filter(Boolean)));
}

export function setAccountSecret(authRef, secret) {
  const ref = String(authRef || "").trim();
  if (!ref) return;
  const val = String(secret || "");
  if (shouldUseKeychain()) {
    try {
      const idx = loadKeychainIndex();
      if (val) {
        execFileSync("/usr/bin/security", ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", ref, "-w", val], {
          stdio: "ignore",
          timeout: 3000,
        });
        idx.add(ref);
      } else {
        try {
          execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", ref], {
            stdio: "ignore",
            timeout: 3000,
          });
        } catch {
          // already absent
        }
        idx.delete(ref);
      }
      saveKeychainIndex(idx);
      // Clean any legacy plaintext file entry for this ref so Keychain is the single source of truth.
      const legacy = loadFileSecrets();
      if (Object.prototype.hasOwnProperty.call(legacy, ref)) {
        delete legacy[ref];
        saveFileSecrets(legacy);
      }
      return;
    } catch {
      // Fall back to 0600 local file if Keychain is locked/unavailable
    }
  }
  const all = loadFileSecrets();
  if (val) all[ref] = val; else delete all[ref];
  saveFileSecrets(all);
}

export function hasAccountSecret(authRef) {
  const ref = String(authRef || "").trim();
  if (!ref) return false;
  if (shouldUseKeychain() && loadKeychainIndex().has(ref)) return true;
  return Boolean(loadFileSecrets()[ref]);
}

function getAccountSecret(authRef) {
  const ref = String(authRef || "").trim();
  if (!ref) return "";
  if (shouldUseKeychain() && loadKeychainIndex().has(ref)) {
    try {
      return execFileSync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", ref, "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      }).trim();
    } catch {
      // fall through to legacy file
    }
  }
  const legacyVal = loadFileSecrets()[ref] || "";
  // Lazily migrate legacy file secret into macOS Keychain on first read
  if (legacyVal && shouldUseKeychain()) {
    try { setAccountSecret(ref, legacyVal); } catch {}
  }
  return legacyVal;
}

// Public view: config + hasKey flags + preset templates + vaultBackend, no secrets.
export function publicProvidersView() {
  const cfg = loadProvidersConfig();
  return {
    ...cfg,
    vaultBackend: vaultBackend(),
    presets: PRESET_PROVIDERS,
    providers: cfg.providers.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a, hasKey: hasAccountSecret(a.authRef) })) })),
  };
}

function calibrationWindows(account) {
  const c = account?.calibration;
  if (!c) return [];
  const list = [{
    label: c.label || "周限额",
    usedPercent: clampPct(c.usedPercent),
    resetAt: c.resetAt || "",
    ...(c.resetLabel ? { resetLabel: c.resetLabel } : {}),
  }];
  if (c.secondaryWindow && c.secondaryWindow.usedPercent !== undefined) {
    list.push({
      label: c.secondaryWindow.label || "5h 窗口",
      usedPercent: clampPct(c.secondaryWindow.usedPercent),
      resetAt: c.secondaryWindow.resetAt || "",
    });
  }
  return list;
}

function countLocalMuseCallsSince(sinceIso) {
  try {
    const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
    if (!Number.isFinite(sinceMs) || sinceMs <= 0) return 0;
    const logPath = getAuditLogPath();
    if (!logPath || !fs.existsSync(logPath)) return 0;
    const st = fs.statSync(logPath);
    if (!st.size) return 0;
    const readBytes = Math.min(st.size, 131072);
    const fd = fs.openSync(logPath, "r");
    const buf = Buffer.allocUnsafe(readBytes);
    try { fs.readSync(fd, buf, 0, readBytes, st.size - readBytes); } finally { fs.closeSync(fd); }
    const text = buf.toString("utf8");
    const lines = (st.size > readBytes ? text.slice(text.indexOf("\n") + 1) : text).split("\n");
    let count = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const l = lines[i].trim();
      if (!l.startsWith("{")) continue;
      try {
        const rec = JSON.parse(l);
        const tsMs = Date.parse(rec.timestamp || rec.ts || "");
        if (!Number.isFinite(tsMs) || tsMs < sinceMs) break;
        if (normalizeMcpCaller(rec.caller) === "Muse") count += 1;
      } catch {}
    }
    return count;
  } catch {
    return 0;
  }
}

export function createDefaultMuseHooks() {
  return {
    async cliJson() {
      const cliBin = String(process.env.MAC_MCP_MUSE_QUOTA_CLI || "").trim();
      if (!cliBin) return null;
      try {
        const { stdout } = await execFileAsync(cliBin, ["quota", "--json"], { timeout: 2500 });
        const parsed = JSON.parse(String(stdout || "").trim());
        if (parsed && Array.isArray(parsed.windows) && parsed.windows.length) return parsed;
      } catch {}
      return null;
    },
    async localEstimate(_provider, account) {
      const c = account?.calibration;
      if (!c) return null;
      const now = Date.now();
      const resetMs = c.resetAt ? Date.parse(c.resetAt) : NaN;
      const windows = calibrationWindows(account);
      // If calibrated resetAt has already passed, transparently reflect the new reset cycle.
      if (Number.isFinite(resetMs) && resetMs > 0 && resetMs <= now) {
        const nextWindows = windows.map((w, idx) => {
          const wReset = w.resetAt ? Date.parse(w.resetAt) : NaN;
          if (idx === 0 || (Number.isFinite(wReset) && wReset > 0 && wReset <= now)) {
            return { ...w, usedPercent: 0 };
          }
          return w;
        });
        return {
          windows: nextWindows,
          note: "上次校准周期已过重置时间，按新周期估算为已用 0%（可在下方重新校准）",
        };
      }
      const museCalls = countLocalMuseCallsSince(c.syncedAt);
      if (museCalls > 0) {
        return {
          windows,
          note: `${c.syncedAt ? `校准于 ${c.syncedAt.slice(0, 16).replace("T", " ")}` : "已校准"} · 校准后本机记录 Muse 工具调用 ${museCalls} 次`,
        };
      }
      return null;
    },
  };
}

// --- Quota Adapters: fetchQuota(provider, account) -> QuotaSnapshot ---
// Snapshot: { providerId, accountId, plan, windows:[{label,usedPercent,resetAt}], balance, updatedAt, source, note }
// Muse adapter 3-tier fallback: cli_json -> local_estimate -> manual_sync (no risky traffic sniffing).
export async function fetchQuota(provider, account, fetchImpl = fetch, hooks = undefined) {
  const base = { providerId: provider.id, accountId: account.id, plan: account.plan || "", windows: [], balance: null, updatedAt: new Date().toISOString() };
  if (provider.adapter === "gemini_existing") {
    return { ...base, source: "gemini_existing", note: "Gemini 账号与双周期额度见上方主面板" };
  }
  const calWins = calibrationWindows(account);
  const calNote = account.calibration?.syncedAt
    ? `手动校准于 ${account.calibration.syncedAt.slice(0, 16).replace("T", " ")}`
    : "手动校准";

  if (provider.adapter === "muse_app") {
    const effHooks = hooks === undefined ? createDefaultMuseHooks() : hooks;
    // Tier 1: cli_json (if a compliant local CLI hook returns structured quota)
    if (typeof effHooks?.cliJson === "function") {
      try {
        const cliData = await effHooks.cliJson(provider, account);
        if (cliData && Array.isArray(cliData.windows) && cliData.windows.length) {
          return {
            ...base,
            plan: String(cliData.plan || base.plan),
            windows: cliData.windows.map((w) => ({
              label: String(w.label || "周限额"),
              usedPercent: clampPct(w.usedPercent),
              resetAt: String(w.resetAt || ""),
            })),
            source: "cli_json",
            note: "来自本地 CLI 额度输出",
          };
        }
      } catch {
        // Fall through to Tier 2
      }
    }
    // Tier 2: local_estimate (expired-window auto-reset & local MCP activity hint)
    if (typeof effHooks?.localEstimate === "function") {
      try {
        const est = await effHooks.localEstimate(provider, account);
        if (est && Array.isArray(est.windows) && est.windows.length) {
          return {
            ...base,
            windows: est.windows.map((w) => ({
              label: String(w.label || "周限额"),
              usedPercent: clampPct(w.usedPercent),
              resetAt: String(w.resetAt || ""),
            })),
            source: "local_estimate",
            note: String(est.note || "按本地日志估算"),
          };
        }
      } catch {
        // Fall through to Tier 3
      }
    }
    // Tier 3: native Muse.app AX sync or manual anchor calibration
    if (!calWins.length) return { ...base, source: "manual", note: "需先下载安装 Muse.app 并登录；打开 Muse 设置自动无感同步，或点「手动同步 Muse」/ 手动校准周限额" };
    if (account.calibration?.source === "muse_app_ax") {
      const syncedHm = account.calibration.syncedAt ? account.calibration.syncedAt.slice(0, 16).replace("T", " ") : "";
      return { ...base, source: "muse_app_ax", windows: calWins, note: syncedHm ? `已从 Muse.app 设置同步（${syncedHm}）` : "已从 Muse.app 设置同步" };
    }
    return { ...base, source: "manual_sync", windows: calWins, note: calNote };
  }
  if (provider.adapter === "manual") {
    if (!calWins.length) return { ...base, source: "manual", note: "无官方额度接口：在卡片底部校准一次（支持主窗口 + 可选第二周期双池）" };
    return { ...base, source: "manual_sync", windows: calWins, note: calNote };
  }
  // balance_api (supports BOTH official API balance AND subscription calibration windows)
  const key = getAccountSecret(account.authRef);
  if (!key) {
    if (calWins.length) {
      return { ...base, source: "manual_sync", windows: calWins, note: `${calNote}（如需同步 API 余额，也可在下方填独立 Key）` };
    }
    return { ...base, source: "balance_api", note: "可填独立 API Key 查余额，或在下方手动校准订阅额度（主周期/双池）" };
  }
  const url = balanceUrl(provider);
  try {
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ...base, windows: calWins, source: "balance_api", note: `查询失败 HTTP ${res.status}` };
    const data = await res.json();
    const bal = parseBalance(provider.id, data);
    const note = bal.raw
      ? (calWins.length ? `${calNote} · Key 有效` : "Key 可用；该厂商无公开余额接口，可在下方校准订阅额度")
      : (calWins.length ? `官方余额接口 · ${calNote}` : "官方余额接口");
    return { ...base, windows: calWins, source: "balance_api", balance: bal, note };
  } catch (e) {
    return { ...base, windows: calWins, source: "balance_api", note: `查询失败：${String(e?.message || e).slice(0, 80)}` };
  }
}
function balanceUrl(p) {
  const b = (p.baseUrl || "").replace(/\/+$/, "");
  if (p.id === "deepseek") return `${b}/user/balance`;
  if (p.id === "moonshot") return `${b}/v1/users/me/balance`;
  return `${b}/v1/models`; // connectivity check for others; balance may be unavailable
}
function parseBalance(id, data) {
  if (id === "deepseek" && Array.isArray(data?.balance_infos)) {
    const i = data.balance_infos[0] || {};
    return { amount: i.total_balance ?? null, currency: i.currency || "CNY" };
  }
  if (id === "moonshot" && data?.data) return { amount: data.data.available_balance ?? null, currency: "CNY" };
  return { amount: null, currency: "", raw: "接口可达，该厂商无公开余额字段" };
}
