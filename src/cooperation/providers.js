// Multi-provider quota/account panel: Provider Registry + Account Vault + Quota Adapter.
// Config (non-secret) lives in ~/.gemini-cooperation/providers.json (user data dir, not repo).
// Secrets live in macOS Keychain (service: com.gemini.cooperation.providers) on macOS,
// with automatic 0600 local file fallback (~/.gemini-cooperation/provider-secrets.json)
// on non-macOS or isolated test directories; never returned to UI, never logged.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { getAuditLogPath } from "../audit.js";
import { normalizeMcpCaller } from "../caller_context.js";
import { homeDir } from "../platform.js";
import { findCliBinary, pathExists } from "../local_tools_scanner.js";
import {
  PROVIDER_CHANNEL_META,
  applyErrorTransition,
  defaultQuotaEngine,
  isUnifiedQuotaEngineEnabled,
  legacySnapshotToUnifiedRecord,
  redactSensitiveText,
} from "./quota_model.js";

const execFileAsync = promisify(execFile);
const KEYCHAIN_SERVICE = "com.gemini.cooperation.providers";

export const PRESET_PROVIDERS = [
  { id: "gemini", name: "Gemini", adapter: "gemini_existing", baseUrl: "" },
  { id: "openai", name: "GPT / Codex", adapter: "balance_api", baseUrl: "https://api.openai.com" },
  { id: "anthropic", name: "Claude", adapter: "local_auto", baseUrl: "https://api.anthropic.com" },
  { id: "xai", name: "Grok", adapter: "balance_api", baseUrl: "https://api.x.ai" },
  { id: "moonshot", name: "Kimi", adapter: "balance_api", baseUrl: "https://api.moonshot.cn" },
  { id: "deepseek", name: "DeepSeek", adapter: "balance_api", baseUrl: "https://api.deepseek.com" },
  { id: "zhipu", name: "GLM", adapter: "balance_api", baseUrl: "https://open.bigmodel.cn" },
];

export const AUTH_TYPES = new Set(["api_key", "oauth_cli", "session_ref"]);
const VALID_ADAPTERS = new Set(["gemini_existing", "balance_api", "opencode_go", "local_auto", "unavailable"]);
export const UNAVAILABLE_PROVIDER_IDS = new Set([
  "muse", "trae", "siliconflow", "qwen",
]);
// No-quota local/BYOK/retired tools: strictly excluded from quota accounts & add-account lists (dispatch/scan only)
export const NO_QUOTA_TOOL_IDS = new Set([
  "cline", "aider", "goose", "klaus", "cherry-studio", "lm-studio", "ollama", "ollama-app", "hunyuan",
  "zed", "cherry-cloud", "lmstudio-cloud",
]);

function defaultAuthType(adapter) {
  if (adapter === "gemini_existing" || adapter === "local_auto") return "oauth_cli";
  if (adapter === "balance_api" || adapter === "opencode_go") return "api_key";
  return "session_ref";
}

function resolveAdapterForId(id, rawAdapter) {
  if (id === "gemini") return "gemini_existing";
  if (UNAVAILABLE_PROVIDER_IDS.has(id)) return "unavailable";
  if (id === "opencode" || id === "opencode-go") return "opencode_go";
  if (
    id === "bailian-plan" || id === "anthropic" || id === "claude" || id === "muse-code" ||
    id === "workbuddy" || id === "cursor" || id === "github-copilot" || id === "windsurf" ||
    id === "kiro" || id === "command-code" || id === "qoder" || id === "amp" ||
    id === "factory-droid" || id === "ollama-cloud" || id === "supergrok" || id === "opencode-zen"
  ) {
    return "local_auto";
  }
  if (VALID_ADAPTERS.has(rawAdapter)) return rawAdapter;
  if (rawAdapter === "muse_app") return "unavailable";
  if (rawAdapter === "manual") return "local_auto";
  return "balance_api";
}

function dataDir() {
  return process.env.GC_PROVIDERS_DIR || path.join(homeDir(), ".gemini-cooperation");
}
export function providersConfigPath() { return path.join(dataDir(), "providers.json"); }
function secretsPath() { return path.join(dataDir(), "provider-secrets.json"); }
function keychainIndexPath() { return path.join(dataDir(), "provider-keychain-index.json"); }
function quotaHistoryPath() { return path.join(dataDir(), "provider-quota-history.json"); }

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

function sanitizeCredits(cred) {
  if (!cred || typeof cred !== "object") return undefined;
  const rem = Number(cred.remaining);
  if (!Number.isFinite(rem) || rem < 0) return undefined;
  const totRaw = cred.total !== undefined && cred.total !== "" && cred.total !== null ? Number(cred.total) : null;
  const total = totRaw !== null && Number.isFinite(totRaw) && totRaw > 0 ? totRaw : null;
  const unit = String(cred.unit || "积分").trim().slice(0, 12) || "积分";
  const out = { remaining: rem, total, unit };
  if (cred.breakdown && typeof cred.breakdown === "object") {
    const b = {};
    for (const k of ["plan", "addon", "reward"]) {
      const v = Number(cred.breakdown[k]);
      if (Number.isFinite(v) && v >= 0) b[k] = v;
    }
    if (Object.keys(b).length) out.breakdown = b;
  }
  return out;
}

function sanitizeCalibration(cal) {
  if (!cal || typeof cal !== "object") return undefined;
  const resetLabel = String(cal.resetLabel || "").trim().slice(0, 60);
  const resetAt = String(cal.resetAt || "") || parseResetLabelToIso(resetLabel);
  const credits = sanitizeCredits(cal.credits);
  const hasPct = cal.usedPercent !== undefined && cal.usedPercent !== "" && cal.usedPercent !== null && Number.isFinite(Number(cal.usedPercent));
  const out = {
    label: String(cal.label || "周限额").trim().slice(0, 24) || "周限额",
    usedPercent: hasPct ? clampPct(cal.usedPercent) : (credits?.total ? clampPct(((credits.total - credits.remaining) / credits.total) * 100) : 0),
    resetAt,
    ...(resetLabel ? { resetLabel } : {}),
    ...(cal.source ? { source: String(cal.source).slice(0, 32) } : {}),
    ...(credits ? { credits } : {}),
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
    version: 2,
    activeProviderId: "gemini",
    providers: PRESET_PROVIDERS.map((p, i) => ({
      ...p,
      enabled: p.id === "gemini",
      order: i + 1,
      activeAccountId: `${p.id}-main`,
      accounts: [{
        id: `${p.id}-main`,
        label: "主账号",
        plan: "",
        authType: defaultAuthType(p.adapter),
        authRef: `keychain:quota:${p.id}-main`,
      }],
    })),
  };
}

/**
 * Pure one-time B3 migration (v1 -> v2):
 * - Removes all manual calibration values.
 * - Drops manual-only accounts that have NO pasted Key and NO auto-discovery fingerprint/slotRef.
 * - Preserves ALL pasted API Keys (authType -> "api_key") and confirmed discovered accounts.
 * - Retires legacy `manual` & `muse_app` adapters and `authType: "manual"`.
 */
export function migrateLegacyProvidersConfig(raw, { hasSecretFn = hasAccountSecret } = {}) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.providers)) {
    return { migrated: false, config: defaultConfig(), stats: { removedCalibrations: 0, removedManualAccounts: 0, preservedKeys: 0 } };
  }
  const stats = { removedCalibrations: 0, removedManualAccounts: 0, preservedKeys: 0 };
  const needsMigration = Number(raw.version || 1) < 2 || raw.providers.some((p) =>
    p?.adapter === "manual" || p?.adapter === "muse_app" || NO_QUOTA_TOOL_IDS.has(String(p?.id || "").toLowerCase()) ||
    (Array.isArray(p?.accounts) && p.accounts.some((a) => a?.calibration || a?.authType === "manual"))
  );
  if (!needsMigration) {
    return { migrated: false, config: sanitizeConfig(raw), stats };
  }

  const nextProviders = [];
  for (const p of raw.providers) {
    const id = String(p?.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!id || NO_QUOTA_TOOL_IDS.has(id)) continue;
    const adapter = resolveAdapterForId(id, p.adapter);
    const keptAccounts = [];
    for (const a of Array.isArray(p.accounts) ? p.accounts : []) {
      if (!a || !a.id) continue;
      if (a.calibration) stats.removedCalibrations += 1;
      const authRef = String(a.authRef || `keychain:quota:${a.id}`);
      const hasKey = Boolean(hasSecretFn(authRef));
      const hasDiscovered = Boolean(a.fingerprint || a.slotRef || a.sourceTool);
      if (hasKey) stats.preservedKeys += 1;
      const isPureManual = a.authType === "manual" && !hasKey && !hasDiscovered;
      if (isPureManual && id !== "gemini") {
        stats.removedManualAccounts += 1;
        continue;
      }
      const nextAuthType = hasKey
        ? "api_key"
        : (AUTH_TYPES.has(a.authType) ? a.authType : defaultAuthType(adapter));
      const cleaned = {
        id: String(a.id).trim(),
        label: String(a.label || "主账号").slice(0, 40),
        plan: String(a.plan || "").slice(0, 20),
        authType: nextAuthType,
        authRef,
        ...(a.fingerprint ? { fingerprint: String(a.fingerprint).slice(0, 32) } : {}),
        ...(a.slotRef ? { slotRef: String(a.slotRef).slice(0, 120) } : {}),
        ...(a.sourceTool ? { sourceTool: String(a.sourceTool).slice(0, 40) } : {}),
      };
      keptAccounts.push(cleaned);
    }

    // Legacy Muse personal card: disable by default and never keep numeric card
    const isLegacyMuse = id === "muse" && p.adapter === "muse_app";
    if (!keptAccounts.length && !PRESET_PROVIDERS.some((x) => x.id === id)) {
      continue;
    }
    const finalAccounts = keptAccounts.length
      ? keptAccounts
      : [{ id: `${id}-main`, label: "主账号", plan: "", authType: defaultAuthType(adapter), authRef: `keychain:quota:${id}-main` }];
    nextProviders.push({
      ...p,
      id,
      adapter,
      enabled: isLegacyMuse ? false : (keptAccounts.length > 0 ? p.enabled !== false : false),
      activeAccountId: finalAccounts.some((a) => a.id === p.activeAccountId) ? p.activeAccountId : finalAccounts[0].id,
      accounts: finalAccounts,
    });
  }

  return {
    migrated: true,
    config: sanitizeConfig({ ...raw, version: 2, providers: nextProviders }),
    stats,
  };
}

export function sanitizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.providers)) return base;
  const seen = new Set();
  const providers = [];
  for (const p of raw.providers) {
    const id = String(p?.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!id || seen.has(id) || NO_QUOTA_TOOL_IDS.has(id)) continue;
    seen.add(id);
    const adapter = resolveAdapterForId(id, p.adapter);
    const accounts = (Array.isArray(p.accounts) ? p.accounts : []).map((a) => {
      // B3: manual calibration, museSync, and authType "manual" are retired
      return {
        id: String(a?.id || `${id}-main`).trim(),
        label: String(a?.label || "主账号").slice(0, 40),
        plan: String(a?.plan || "").slice(0, 20),
        authType: AUTH_TYPES.has(a?.authType) ? a.authType : defaultAuthType(adapter),
        authRef: String(a?.authRef || `keychain:quota:${a?.id || id + "-main"}`),
        ...(a?.fingerprint ? { fingerprint: String(a.fingerprint).slice(0, 32) } : {}),
        ...(a?.slotRef ? { slotRef: String(a.slotRef).slice(0, 120) } : {}),
        ...(a?.sourceTool ? { sourceTool: String(a.sourceTool).slice(0, 40) } : {}),
      };
    }).filter((a) => a.id);
    if (!accounts.length) {
      accounts.push({ id: `${id}-main`, label: "主账号", plan: "", authType: defaultAuthType(adapter), authRef: `keychain:quota:${id}-main` });
    }
    providers.push({
      id,
      name: String(p.name || id).slice(0, 30),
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
  return { version: 2, activeProviderId: providers.some((p) => p.id === raw.activeProviderId) ? raw.activeProviderId : providers[0].id, providers };
}
function clampPct(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0; }

export function loadProvidersConfig() {
  const cfgPath = providersConfigPath();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    return defaultConfig();
  }
  const res = migrateLegacyProvidersConfig(raw);
  if (res.migrated) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const backupPath = path.join(dataDir(), `providers.pre-b3-backup-${stamp}.json`);
      fs.mkdirSync(dataDir(), { recursive: true });
      fs.writeFileSync(backupPath, JSON.stringify(raw, null, 2), { encoding: "utf8", mode: 0o600 });
      saveProvidersConfig(res.config);
    } catch {}
  }
  return res.config;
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

export const EXTRA_DETECTABLE_PROVIDERS = [
  { id: "kimi-code", name: "Kimi Code", adapter: "balance_api", baseUrl: "https://api.kimi.com/coding/v1" },
  { id: "zai", name: "Z.ai", adapter: "balance_api", baseUrl: "https://api.z.ai" },
  { id: "bailian-plan", name: "Bailian Plan", adapter: "local_auto", baseUrl: "https://coding.dashscope.aliyuncs.com" },
  { id: "minimax", name: "MiniMax", adapter: "balance_api", baseUrl: "https://api.minimax.cn" },
  { id: "openrouter", name: "OpenRouter", adapter: "balance_api", baseUrl: "https://openrouter.ai/api" },
  { id: "opencode", name: "OpenCode Go", adapter: "opencode_go", baseUrl: "https://opencode.ai/zen/go/v1" },
  { id: "muse-code", name: "Muse Code", adapter: "local_auto", baseUrl: "" },
  { id: "command-code", name: "Command Code", adapter: "local_auto", baseUrl: "" },
  { id: "github-copilot", name: "GitHub Copilot", adapter: "local_auto", baseUrl: "" },
  { id: "cursor", name: "Cursor", adapter: "local_auto", baseUrl: "" },
  { id: "windsurf", name: "Windsurf", adapter: "local_auto", baseUrl: "" },
  { id: "kiro", name: "Kiro", adapter: "local_auto", baseUrl: "" },
  { id: "workbuddy", name: "WorkBuddy AI", adapter: "local_auto", baseUrl: "" },
  { id: "qoder", name: "Qoder", adapter: "local_auto", baseUrl: "" },
  { id: "amp", name: "Amp", adapter: "local_auto", baseUrl: "" },
  { id: "factory-droid", name: "Factory Droid", adapter: "local_auto", baseUrl: "https://api.factory.ai" },
  { id: "ollama-cloud", name: "Ollama Cloud", adapter: "local_auto", baseUrl: "https://ollama.com" },
  { id: "supergrok", name: "SuperGrok", adapter: "local_auto", baseUrl: "" },
  { id: "opencode-zen", name: "OpenCode Zen", adapter: "local_auto", baseUrl: "https://opencode.ai" },
  // Unavailable-quota providers: 1-line explanation + official deep link only (no numeric card)
  { id: "muse", name: "Muse（个人版）", adapter: "unavailable", baseUrl: "" },
  { id: "trae", name: "Trae", adapter: "unavailable", baseUrl: "" },
  { id: "siliconflow", name: "SiliconFlow", adapter: "unavailable", baseUrl: "https://api.siliconflow.cn" },
  { id: "qwen", name: "Qwen 通义", adapter: "unavailable", baseUrl: "" },
];

function findCliBinaryInPath(binNameOrList, { platform = process.platform, env = process.env, home = homeDir(), systemDirs = null } = {}) {
  const names = Array.isArray(binNameOrList) ? binNameOrList : [binNameOrList];
  const hit = findCliBinary(names, { platform, env, home, systemDirs });
  return hit?.binary || "";
}

function detectDeepSeekViaClaudeSettings(home) {
  try {
    const p = path.join(home, ".claude", "settings.json");
    if (!fs.existsSync(p)) return false;
    const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
    return /deepseek\.com/i.test(String(cfg?.env?.ANTHROPIC_BASE_URL || ""));
  } catch {
    return false;
  }
}

export function scanInstalledProviders({ homeOverride = "", appsDirOverride = "", skipEnv = false, platformOverride = "", envOverride = null, systemDirsOverride = null } = {}) {
  const platform = platformOverride || process.platform;
  const isWin = platform === "win32";
  const isHermetic = !homeOverride && !appsDirOverride && !platformOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  const home = homeOverride || homeDir({ platform, env: envOverride || process.env });
  const env = envOverride || (skipEnv || isHermetic ? {} : process.env);
  const localAppData = String(env.LOCALAPPDATA || path.join(home, "AppData", "Local"));
  const appData = String(env.APPDATA || path.join(home, "AppData", "Roaming"));
  const appsDir = appsDirOverride || (isWin ? path.join(localAppData, "Programs") : "/Applications");
  const appPath = (name) => path.join(appsDir, name);
  const winAppPath = (...segs) => path.join(appsDir, ...segs);
  const cliHit = (bin) => Boolean(findCliBinaryInPath(bin, { platform, env, home, systemDirs: systemDirsOverride !== null ? systemDirsOverride : (skipEnv ? [] : null) }));
  const cfg = loadProvidersConfig();
  const keyMap = new Map();
  for (const p of cfg.providers) {
    const anyKey = p.accounts.some((a) => hasAccountSecret(a.authRef));
    keyMap.set(p.id, anyKey);
  }

  const checkAny = (checks) => {
    const hits = [];
    for (const [label, ok] of checks) {
      if (ok) hits.push(label);
    }
    return hits;
  };

  const specs = [
    {
      id: "openai",
      name: "GPT / Codex",
      agentId: "codex",
      adapter: "balance_api",
      baseUrl: "https://api.openai.com",
      quotaMode: "本地自动读 5h/周限额",
      checks: isHermetic ? [] : [
        ["~/.codex/auth.json", pathExists(path.join(home, ".codex", "auth.json"))],
        ["~/.codex", pathExists(path.join(home, ".codex"))],
        ...(isWin
          ? [["ChatGPT / Codex", pathExists(winAppPath("ChatGPT", "ChatGPT.exe")) || pathExists(path.join(appData, "ChatGPT"))]]
          : [["ChatGPT.app", pathExists(appPath("ChatGPT.app"))], ["Codex.app", pathExists(appPath("Codex.app"))]]),
        ["codex CLI", cliHit("codex")],
        ["OPENAI_API_KEY", Boolean(env.OPENAI_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("openai"))],
      ],
    },
    {
      id: "anthropic",
      name: "Claude",
      agentId: "claude",
      adapter: "local_auto",
      baseUrl: "https://api.anthropic.com",
      quotaMode: "本地登录自动查 5h/周限额",
      checks: isHermetic ? [] : [
        ["~/.claude/settings.json", pathExists(path.join(home, ".claude", "settings.json"))],
        ["~/.claude", pathExists(path.join(home, ".claude"))],
        ...(isWin
          ? [["Claude Desktop", pathExists(path.join(localAppData, "AnthropicClaude", "claude.exe")) || pathExists(path.join(appData, "Claude"))]]
          : [["Claude.app", pathExists(appPath("Claude.app"))]]),
        ["claude CLI", cliHit("claude")],
        ["ANTHROPIC_API_KEY", Boolean(env.ANTHROPIC_API_KEY)],
      ],
    },
    {
      id: "muse-code",
      name: "Muse Code",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "官方 CLI 额度",
      extra: true,
      checks: isHermetic ? [] : [
        ["muse CLI", cliHit("muse")],
      ],
    },
    {
      id: "deepseek",
      name: "DeepSeek",
      adapter: "balance_api",
      baseUrl: "https://api.deepseek.com",
      quotaMode: "官方余额 API",
      checks: isHermetic ? [] : [
        ...(isWin ? [] : [["DeepSeek Harness.app", pathExists(appPath("DeepSeek Harness.app"))]]),
        ["已配 Key", Boolean(keyMap.get("deepseek"))],
        ["~/.claude 代理指向 DeepSeek", detectDeepSeekViaClaudeSettings(home)],
        ["~/.deepseek", pathExists(path.join(home, ".deepseek"))],
        ["DEEPSEEK_API_KEY", Boolean(env.DEEPSEEK_API_KEY)],
      ],
    },
    {
      id: "moonshot",
      name: "Kimi",
      adapter: "balance_api",
      baseUrl: "https://api.moonshot.cn",
      quotaMode: "官方余额 API",
      checks: isHermetic ? [] : [
        ...(isWin ? [] : [["Kimi.app", pathExists(appPath("Kimi.app"))]]),
        ["~/.kimi", pathExists(path.join(home, ".kimi")) || pathExists(path.join(home, ".config", "kimi"))],
        ["kimi CLI", cliHit("kimi")],
        ["MOONSHOT_API_KEY", Boolean(env.MOONSHOT_API_KEY || env.KIMI_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("moonshot"))],
      ],
    },
    {
      id: "zhipu",
      name: "GLM",
      adapter: "balance_api",
      baseUrl: "https://open.bigmodel.cn",
      quotaMode: "Coding Plan 5h/7天窗口 + Key 连通性",
      checks: isHermetic ? [] : [
        ["~/.zhipu", pathExists(path.join(home, ".zhipu")) || pathExists(path.join(home, ".glm"))],
        ["ZHIPU_API_KEY", Boolean(env.ZHIPU_API_KEY || env.BIGMODEL_API_KEY || env.GLM_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("zhipu"))],
      ],
    },
    {
      id: "zai",
      name: "Z.ai",
      adapter: "balance_api",
      baseUrl: "https://api.z.ai",
      quotaMode: "Coding Plan 5h/7天窗口",
      extra: true,
      checks: isHermetic ? [] : [
        ["ZAI_API_KEY", Boolean(env.ZAI_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("zai"))],
      ],
    },
    {
      id: "kimi-code",
      name: "Kimi Code",
      adapter: "balance_api",
      baseUrl: "https://api.kimi.com/coding/v1",
      quotaMode: "官方 5h / 7天窗口 API",
      extra: true,
      checks: isHermetic ? [] : [
        ["~/.kimi", pathExists(path.join(home, ".kimi")) || pathExists(path.join(home, ".config", "kimi"))],
        ["KIMI_CODE_API_KEY", Boolean(env.KIMI_CODE_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("kimi-code"))],
      ],
    },
    {
      id: "minimax",
      name: "MiniMax",
      adapter: "balance_api",
      baseUrl: "https://api.minimax.cn",
      quotaMode: "Coding Plan 5h/7天窗口 或 余额 API",
      extra: true,
      checks: isHermetic ? [] : [
        ["MINIMAX_API_KEY", Boolean(env.MINIMAX_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("minimax"))],
      ],
    },
    {
      id: "qwen",
      name: "Qwen 通义",
      adapter: "unavailable",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode",
      quotaMode: "查不到",
      extra: true,
      checks: isHermetic ? [] : [
        ["~/.qwen", pathExists(path.join(home, ".qwen"))],
        ["DASHSCOPE_API_KEY", Boolean(env.DASHSCOPE_API_KEY || env.QWEN_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("qwen"))],
      ],
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      adapter: "balance_api",
      baseUrl: "https://openrouter.ai/api",
      quotaMode: "官方 Credits 余额 API",
      extra: true,
      checks: isHermetic ? [] : [
        ["OPENROUTER_API_KEY", Boolean(env.OPENROUTER_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("openrouter"))],
      ],
    },
    {
      id: "siliconflow",
      name: "SiliconFlow",
      adapter: "unavailable",
      baseUrl: "https://api.siliconflow.cn",
      quotaMode: "查不到",
      extra: true,
      checks: isHermetic ? [] : [
        ["SILICONFLOW_API_KEY", Boolean(env.SILICONFLOW_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("siliconflow"))],
      ],
    },
    {
      id: "xai",
      name: "Grok",
      adapter: "balance_api",
      baseUrl: "https://api.x.ai",
      quotaMode: "官方管理 Key / SuperGrok",
      checks: isHermetic ? [] : [
        ["grok CLI", cliHit("grok")],
        ["~/.xai", pathExists(path.join(home, ".xai")) || pathExists(path.join(home, ".grok"))],
        ["XAI_API_KEY", Boolean(env.XAI_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("xai"))],
      ],
    },
    {
      id: "cursor",
      name: "Cursor",
      agentId: "cursor",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "本机登录自动查",
      extra: true,
      checks: isHermetic ? [] : [
        ["cursor-agent CLI", cliHit(["cursor-agent", "cursor"])],
        ...(isWin
          ? [
              ["Cursor.exe", pathExists(winAppPath("cursor", "Cursor.exe")) || pathExists(winAppPath("Cursor", "Cursor.exe"))],
              ["AppData/Cursor", pathExists(path.join(appData, "Cursor"))],
            ]
          : [
              ["Cursor.app", pathExists(appPath("Cursor.app"))],
              ["Application Support/Cursor", pathExists(path.join(home, "Library", "Application Support", "Cursor"))],
            ]),
        ["~/.cursor", pathExists(path.join(home, ".cursor"))],
      ],
    },
    {
      id: "windsurf",
      name: "Windsurf",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "本机缓存只读",
      extra: true,
      checks: isHermetic ? [] : [
        ...(isWin
          ? [["Windsurf.exe", pathExists(winAppPath("Windsurf", "Windsurf.exe")) || pathExists(path.join(appData, "Windsurf"))]]
          : [["Windsurf.app", pathExists(appPath("Windsurf.app"))]]),
        ["~/.codeium/windsurf", pathExists(path.join(home, ".codeium", "windsurf"))],
      ],
    },
    {
      id: "trae",
      name: "Trae",
      adapter: "unavailable",
      baseUrl: "",
      quotaMode: "查不到",
      extra: true,
      checks: isHermetic ? [] : [
        ...(isWin
          ? [["Trae.exe", pathExists(winAppPath("Trae", "Trae.exe")) || pathExists(path.join(appData, "Trae"))]]
          : [["Trae.app", pathExists(appPath("Trae.app"))]]),
        ["~/.trae", pathExists(path.join(home, ".trae"))],
      ],
    },
    {
      id: "kiro",
      name: "Kiro",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "官方 CLI 额度",
      extra: true,
      checks: isHermetic ? [] : [
        ...(isWin
          ? [["Kiro.exe", pathExists(winAppPath("Kiro", "Kiro.exe")) || pathExists(path.join(appData, "Kiro"))]]
          : [["Kiro.app", pathExists(appPath("Kiro.app"))]]),
        ["~/.kiro", pathExists(path.join(home, ".kiro"))],
      ],
    },
    {
      id: "workbuddy",
      name: "WorkBuddy AI",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "积分接口（国内/国际）",
      extra: true,
      checks: isHermetic ? [] : [
        ...(isWin
          ? [
              ["WorkBuddy AI.exe", pathExists(winAppPath("WorkBuddy AI", "WorkBuddy AI.exe")) || pathExists(winAppPath("WorkBuddy", "WorkBuddy.exe"))],
              ["AppData/WorkBuddy", pathExists(path.join(appData, "WorkBuddy AI")) || pathExists(path.join(appData, "WorkBuddy"))],
            ]
          : [
              ["WorkBuddy AI.app", pathExists(appPath("WorkBuddy AI.app")) || pathExists(path.join(home, "Applications", "WorkBuddy AI.app"))],
              ["WorkBuddy.app", pathExists(appPath("WorkBuddy.app")) || pathExists(path.join(home, "Applications", "WorkBuddy.app"))],
              ["Application Support/WorkBuddy", pathExists(path.join(home, "Library", "Application Support", "WorkBuddy AI")) || pathExists(path.join(home, "Library", "Application Support", "WorkBuddy"))],
            ]),
        ["~/.workbuddy", pathExists(path.join(home, ".workbuddy"))],
      ],
    },
    {
      id: "opencode",
      name: "OpenCode Go",
      agentId: "opencode",
      adapter: "opencode_go",
      baseUrl: "https://opencode.ai/zen/go/v1",
      quotaMode: "5h / 7天 / 本月窗口",
      extra: true,
      checks: isHermetic ? [] : [
        ["opencode CLI", cliHit("opencode")],
        ["~/.opencode", pathExists(path.join(home, ".opencode"))],
        ["~/.local/share/opencode/auth.json", pathExists(path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode", "auth.json"))],
        ["~/.config/opencode/auth.json", pathExists(path.join(home, ".config", "opencode", "auth.json"))],
        ["~/.opencode/auth.json", pathExists(path.join(home, ".opencode", "auth.json"))],
        ["已配 Key", Boolean(keyMap.get("opencode"))],
      ],
    },
    {
      id: "command-code",
      name: "Command Code",
      agentId: "command-code",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "本机登录自动查",
      extra: true,
      checks: isHermetic ? [] : [
        ["command-code CLI", cliHit(["command-code", "commandCode", ...(isWin ? [] : ["cmd"])])],
        ["~/.command-code", pathExists(path.join(home, ".command-code")) || pathExists(path.join(home, ".commandcode")) || pathExists(path.join(home, ".config", "command-code"))],
        ["COMMAND_CODE_API_KEY", Boolean(env.COMMAND_CODE_API_KEY)],
      ],
    },
    {
      id: "github-copilot",
      name: "GitHub Copilot",
      agentId: "copilot",
      adapter: "local_auto",
      baseUrl: "",
      quotaMode: "本机登录自动查",
      extra: true,
      checks: isHermetic ? [] : [
        ["copilot CLI", cliHit("copilot")],
        ["~/.config/github-copilot", pathExists(path.join(home, ".config/github-copilot"))],
      ],
    },
  ];

  return specs.map((s) => {
    const sources = checkAny(s.checks);
    return {
      id: s.id,
      name: s.name,
      ...(s.agentId ? { agentId: s.agentId } : {}),
      adapter: s.adapter,
      baseUrl: s.baseUrl,
      quotaMode: s.quotaMode,
      extra: Boolean(s.extra),
      detected: sources.length > 0,
      sources,
    };
  });
}

// Public view: config + hasKey flags + preset templates + vaultBackend, no secrets.
export function publicProvidersView() {
  const cfg = loadProvidersConfig();
  return {
    ...cfg,
    vaultBackend: vaultBackend(),
    presets: PRESET_PROVIDERS,
    extraPresets: EXTRA_DETECTABLE_PROVIDERS,
    detected: scanInstalledProviders(),
    providers: cfg.providers.map((p) => ({
      ...p,
      accounts: p.accounts.map((a) => ({
        ...a,
        hasKey: hasAccountSecret(a.authRef),
        hasCliSlot: hasCliAuthSlot(p.id, a.id),
      })),
    })),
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

// --- Read-only Local CLI Quota Probes (Codex ~/.codex & Claude Code ~/.claude) ---
// Strictly reads non-secret local metadata & session JSONL telemetry; never exposes tokens/keys.
function collectNewestJsonlFiles(rootDir, { maxDepth = 4, limit = 6 } = {}) {
  const found = [];
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          if (st.size > 0) found.push({ file: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  }
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

function readTailLines(filePath, maxBytes = 131072) {
  try {
    const st = fs.statSync(filePath);
    if (!st.size) return [];
    const readBytes = Math.min(st.size, maxBytes);
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(readBytes);
    try { fs.readSync(fd, buf, 0, readBytes, st.size - readBytes); } finally { fs.closeSync(fd); }
    const text = buf.toString("utf8");
    return (st.size > readBytes ? text.slice(text.indexOf("\n") + 1) : text).split(/\r?\n/);
  } catch {
    return [];
  }
}

function formatWindowMinutesLabel(mins, fallback) {
  const m = Number(mins);
  if (!Number.isFinite(m) || m <= 0) return fallback;
  if (m >= 10000) return "周限额";
  if (m >= 1440) return `${Math.round(m / 1440)}天窗口`;
  if (m >= 60) return `${Math.round(m / 60)}h 窗口`;
  return `${Math.round(m)}m 窗口`;
}

function normalizeResetEpochToIso(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const ms = val > 1e12 ? val : val * 1000;
    return new Date(ms).toISOString();
  }
  const s = String(val).trim();
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function shouldRunDefaultLocalCliProbe(envOverrideKey) {
  if (process.env[envOverrideKey]) return true;
  // Keep isolated temp-dir tests hermetic unless explicitly configured via CODEX_HOME / CLAUDE_CONFIG_DIR.
  if (process.env.GC_PROVIDERS_DIR) return false;
  return true;
}

export function probeCodexLocalQuota({ codexDir = "", nowMs = Date.now() } = {}) {
  if (!codexDir && !shouldRunDefaultLocalCliProbe("CODEX_HOME")) return null;
  const dir = codexDir || process.env.CODEX_HOME || path.join(homeDir(), ".codex");
  if (!dir || !fs.existsSync(dir)) return null;

  let plan = "";
  let email = "";
  let authMode = "";
  let hasAuth = false;
  try {
    const authPath = path.join(dir, "auth.json");
    if (fs.existsSync(authPath)) {
      const raw = JSON.parse(fs.readFileSync(authPath, "utf8"));
      hasAuth = true;
      authMode = String(raw?.auth_mode || "").trim();
      const idTok = String(raw?.tokens?.id_token || "");
      const parts = idTok.split(".");
      if (parts.length >= 2) {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        email = String(payload?.email || "").trim();
        const openaiAuth = payload?.["https://api.openai.com/auth"];
        if (openaiAuth && typeof openaiAuth === "object") {
          plan = String(openaiAuth.chatgpt_plan_type || "").trim();
        }
      }
    }
  } catch {}

  let latestRateLimits = null;
  let latestTsMs = 0;
  const sessionRoot = path.join(dir, "sessions");
  const files = fs.existsSync(sessionRoot) ? collectNewestJsonlFiles(sessionRoot, { maxDepth: 4, limit: 6 }) : [];
  for (const f of files) {
    const lines = readTailLines(f.file, 131072);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes("rate_limits")) continue;
      try {
        const obj = JSON.parse(line);
        const rl = obj?.payload?.rate_limits || obj?.rate_limits || null;
        if (!rl || typeof rl !== "object") continue;
        if (!rl.primary && !rl.secondary) continue;
        const tsMs = Date.parse(obj?.timestamp || "") || f.mtimeMs;
        if (tsMs >= latestTsMs) {
          latestTsMs = tsMs;
          latestRateLimits = rl;
        }
        break;
      } catch {}
    }
  }

  if (!hasAuth && !latestRateLimits) return null;

  const windows = [];
  const pushWindow = (wObj, fallbackLabel) => {
    if (!wObj || typeof wObj !== "object") return;
    const rawPct = Number(wObj.used_percent ?? wObj.usedPercent);
    if (!Number.isFinite(rawPct)) return;
    const resetAt = normalizeResetEpochToIso(wObj.resets_at ?? wObj.reset_at ?? wObj.resetAt);
    const resetMs = resetAt ? Date.parse(resetAt) : NaN;
    const expired = Number.isFinite(resetMs) && resetMs > 0 && resetMs <= nowMs;
    windows.push({
      label: formatWindowMinutesLabel(wObj.window_minutes ?? wObj.windowMinutes, fallbackLabel),
      usedPercent: expired ? 0 : clampPct(rawPct),
      resetAt,
    });
  };
  if (latestRateLimits) {
    // Show weekly/secondary or primary first cleanly (matching UI: primary window at top, secondary below)
    pushWindow(latestRateLimits.primary, "5h 窗口");
    pushWindow(latestRateLimits.secondary, "周限额");
  }

  const planLabel = plan ? `Codex ${plan}` : (authMode ? `Codex (${authMode})` : "Codex");
  const syncedAt = latestTsMs ? new Date(latestTsMs).toISOString() : "";
  const note = windows.length
    ? `已从 ~/.codex 本地会话自动读取实时限额${email ? `（${email}）` : ""}${syncedAt ? ` · 最近记录 ${syncedAt.slice(0, 16).replace("T", " ")}` : ""}`
    : `已检测到本机 ~/.codex 登录（${planLabel}${email ? ` · ${email}` : ""}），暂无最近会话限额记录；使用 Codex 对话一次后自动读取 5h / 周限额`;

  return {
    plan: planLabel,
    email,
    windows,
    syncedAt,
    note,
  };
}

function formatClaudeSubscriptionPlan(rawSub, rawTier = "") {
  const s = String(rawSub || "").trim();
  if (s) {
    const lower = s.toLowerCase();
    if (lower === "max") return "Claude Max";
    if (lower === "pro") return "Claude Pro";
    if (lower === "team") return "Claude Team";
    if (lower === "enterprise") return "Claude Enterprise";
    if (lower === "free") return "Claude Free";
    return s.length <= 20 ? s : s.slice(0, 20);
  }
  const t = String(rawTier || "").trim().toLowerCase();
  if (t.includes("max")) return "Claude Max";
  if (t.includes("pro")) return "Claude Pro";
  if (t.includes("team")) return "Claude Team";
  if (t.includes("enterprise")) return "Claude Enterprise";
  return "";
}

/**
 * Read-only local-file plan/tier detector for a provider.
 * Strictly returns ONLY { plan, source, reason } — never reads, logs, or returns
 * tokens, API keys, or other credentials.
 */
export function detectLocalProviderPlan(providerId, { codexDir = "", claudeDir = "", home = "", env = process.env } = {}) {
  const pid = String(providerId || "").trim().toLowerCase();
  const h = home || homeDir();

  if (pid === "openai" || pid === "codex") {
    const dir = codexDir || env?.CODEX_HOME || path.join(h, ".codex");
    const authPath = path.join(dir, "auth.json");
    if (!fs.existsSync(authPath)) {
      return { plan: "", source: "", reason: "未找到 ~/.codex/auth.json" };
    }
    const probed = probeCodexLocalQuota({ codexDir: dir });
    if (probed?.plan) {
      return { plan: probed.plan.slice(0, 20), source: "~/.codex/auth.json", reason: "" };
    }
    return { plan: "", source: "", reason: "~/.codex/auth.json 未包含档位字段" };
  }

  if (pid === "anthropic" || pid === "claude") {
    const dir = claudeDir || env?.CLAUDE_CONFIG_DIR || path.join(h, ".claude");
    const credPath = path.join(dir, ".credentials.json");
    if (fs.existsSync(credPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(credPath, "utf8"));
        const oauth = raw?.claudeAiOauth || raw?.oauth || null;
        const plan = formatClaudeSubscriptionPlan(oauth?.subscriptionType || raw?.subscriptionType, oauth?.rateLimitTier || raw?.rateLimitTier);
        if (plan) {
          return { plan, source: "~/.claude/.credentials.json", reason: "" };
        }
      } catch {
        // fall through
      }
    }
    return { plan: "", source: "", reason: "未找到 ~/.claude 订阅档位字段" };
  }

  if (pid === "opencode") {
    const xdgData = env?.XDG_DATA_HOME || path.join(h, ".local", "share");
    const candidates = [
      path.join(xdgData, "opencode", "auth.json"),
      path.join(h, ".opencode", "auth.json"),
      path.join(h, ".config", "opencode", "auth.json"),
    ];
    for (const p of candidates) {
      if (!fs.existsSync(p)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(p, "utf8"));
        if (raw && typeof raw === "object" && (raw["opencode-go"] || raw.opencode)) {
          return { plan: "Go", source: p.replace(h, "~"), reason: "" };
        }
      } catch {
        // ignore parse errors
      }
    }
    return { plan: "", source: "", reason: "未找到 opencode/auth.json" };
  }

  if (pid === "deepseek" || pid === "moonshot" || pid === "openrouter" || pid === "siliconflow") {
    return { plan: "按量", source: "balance_api", reason: "" };
  }

  return { plan: "", source: "", reason: "该工具暂无公开本地档位文件" };
}

// --- Per-account CLI auth-file slot snapshots (0600, never exposed to UI/logs) ---
function resolveCliAuthFileForProvider(providerId, { home = "", env = process.env } = {}) {
  const pid = String(providerId || "").trim().toLowerCase();
  const h = home || homeDir();
  if (pid === "openai" || pid === "codex") {
    return path.join(env?.CODEX_HOME || path.join(h, ".codex"), "auth.json");
  }
  if (pid === "anthropic" || pid === "claude") {
    return path.join(env?.CLAUDE_CONFIG_DIR || path.join(h, ".claude"), ".credentials.json");
  }
  if (pid === "opencode") {
    const xdgData = env?.XDG_DATA_HOME || path.join(h, ".local", "share");
    const cands = [
      path.join(xdgData, "opencode", "auth.json"),
      path.join(h, ".opencode", "auth.json"),
      path.join(h, ".config", "opencode", "auth.json"),
    ];
    return cands.find((p) => fs.existsSync(p)) || cands[0];
  }
  return "";
}

function cliAuthSlotPath(providerId, accountId) {
  const safePid = String(providerId || "").replace(/[^a-z0-9_-]/gi, "");
  const safeAid = String(accountId || "").replace(/[^a-z0-9_-]/gi, "");
  if (!safePid || !safeAid) return "";
  return path.join(dataDir(), "cli-auth-slots", safePid, `${safeAid}.json`);
}

export function hasCliAuthSlot(providerId, accountId) {
  const p = cliAuthSlotPath(providerId, accountId);
  return Boolean(p && fs.existsSync(p));
}

export function bindCliAuthSlot(providerId, accountId, opts = {}) {
  const srcFile = resolveCliAuthFileForProvider(providerId, opts);
  if (!srcFile || !fs.existsSync(srcFile)) {
    return { ok: false, error: "未找到本机 CLI 登录凭证文件，请先在终端登录" };
  }
  const dst = cliAuthSlotPath(providerId, accountId);
  if (!dst) return { ok: false, error: "无效账号 ID" };
  fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
  const raw = fs.readFileSync(srcFile, "utf8");
  fs.writeFileSync(dst, raw, { encoding: "utf8", mode: 0o600 });
  return { ok: true, slotSaved: true };
}

export function activateCliAuthSlot(providerId, accountId, opts = {}) {
  const slot = cliAuthSlotPath(providerId, accountId);
  if (!slot || !fs.existsSync(slot)) return { ok: false, activated: false };
  const dstFile = resolveCliAuthFileForProvider(providerId, opts);
  if (!dstFile) return { ok: false, activated: false };
  fs.mkdirSync(path.dirname(dstFile), { recursive: true });
  const raw = fs.readFileSync(slot, "utf8");
  fs.writeFileSync(dstFile, raw, { encoding: "utf8", mode: 0o600 });
  return { ok: true, activated: true };
}

export function probeClaudeLocalQuota({ claudeDir = "", nowMs = Date.now() } = {}) {
  if (!claudeDir && !shouldRunDefaultLocalCliProbe("CLAUDE_CONFIG_DIR")) return null;
  const dir = claudeDir || process.env.CLAUDE_CONFIG_DIR || path.join(homeDir(), ".claude");
  if (!dir || !fs.existsSync(dir)) return null;

  let proxyHost = "";
  let proxyModel = "";
  let hasSettings = false;
  try {
    const settingsPath = path.join(dir, "settings.json");
    if (fs.existsSync(settingsPath)) {
      hasSettings = true;
      const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      const baseUrl = String(cfg?.env?.ANTHROPIC_BASE_URL || "").trim();
      proxyModel = String(cfg?.env?.ANTHROPIC_MODEL || "").trim();
      if (baseUrl && !/anthropic\.com/i.test(baseUrl)) {
        try { proxyHost = new URL(baseUrl).host; } catch { proxyHost = baseUrl; }
      }
    }
  } catch {}

  let turns5h = 0;
  let turns7d = 0;
  const windows = [];
  const cutoff5h = nowMs - 5 * 3600 * 1000;
  const cutoff7d = nowMs - 7 * 24 * 3600 * 1000;
  const projRoot = path.join(dir, "projects");
  const files = fs.existsSync(projRoot) ? collectNewestJsonlFiles(projRoot, { maxDepth: 3, limit: 8 }) : [];
  for (const f of files) {
    if (f.mtimeMs < cutoff7d && windows.length) continue;
    const lines = readTailLines(f.file, 131072);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        const tsMs = Date.parse(obj?.timestamp || "") || 0;
        if (obj?.type === "assistant" && tsMs >= cutoff7d) {
          turns7d += 1;
          if (tsMs >= cutoff5h) turns5h += 1;
        }
        // Parse structured rate-limit snapshot if written by Claude Code telemetry/logs
        const rl = obj?.rate_limits || obj?.rate_limit_info || obj?.quota || null;
        if (!windows.length && rl && typeof rl === "object") {
          const w5 = rl.five_hour || rl.primary;
          const w7 = rl.seven_day || rl.secondary;
          for (const [wObj, lbl] of [[w5, "5h 窗口"], [w7, "周限额"]]) {
            if (!wObj || typeof wObj !== "object") continue;
            const rawPct = Number(wObj.utilization ?? wObj.used_percent ?? wObj.usedPercent);
            if (!Number.isFinite(rawPct)) continue;
            const pct = rawPct <= 1 && rawPct > 0 ? Math.round(rawPct * 1000) / 10 : rawPct;
            const resetAt = normalizeResetEpochToIso(wObj.resets_at ?? wObj.reset_at ?? wObj.resetAt);
            const resetMs = resetAt ? Date.parse(resetAt) : NaN;
            const expired = Number.isFinite(resetMs) && resetMs > 0 && resetMs <= nowMs;
            windows.push({ label: lbl, usedPercent: expired ? 0 : clampPct(pct), resetAt });
          }
        }
      } catch {}
    }
  }

  if (!hasSettings && !files.length) return null;

  const notes = [];
  if (proxyHost) {
    notes.push(`检测到 ~/.claude/settings.json 当前指向 ${proxyHost}${proxyModel ? `（${proxyModel}）` : ""}，非 Anthropic 官方订阅`);
  } else if (windows.length) {
    notes.push("已从 ~/.claude 本地记录读取实时限额");
  } else {
    notes.push("已检测到本机 ~/.claude 配置，请执行 claude login 以自动读取订阅额度");
  }
  if (turns7d > 0) {
    notes.push(`本地记录：近 5h ${turns5h} 轮 · 近 7天 ${turns7d} 轮`);
  }

  return {
    plan: proxyHost ? `代理 (${proxyHost})` : "",
    windows,
    turns5h,
    turns7d,
    note: notes.join("；"),
  };
}

// --- Window Pace & Local Quota History (Magpie-inspired) ---
export function inferWindowSpanMs(label, explicitSpanMs = 0) {
  if (Number(explicitSpanMs) > 0) return Number(explicitSpanMs);
  const s = String(label || "").trim().toLowerCase();
  const mHr = s.match(/(\d+)\s*(?:h|hr|hour|小时)/i);
  if (mHr) return Number(mHr[1]) * 3600 * 1000;
  const mDay = s.match(/(\d+)\s*(?:d|day|天)/i);
  if (mDay) return Number(mDay[1]) * 86400 * 1000;
  if (/周|week/i.test(s)) return 7 * 86400 * 1000;
  if (/月|month/i.test(s)) return 30 * 86400 * 1000;
  return 0;
}

export function enrichWindowPace(win, nowMs = Date.now()) {
  if (!win || typeof win !== "object") return win;
  const spanMs = inferWindowSpanMs(win.label, win.spanMs);
  const used = clampPct(win.usedPercent);
  const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
  const resetMs = win.resetAt ? Date.parse(win.resetAt) : NaN;
  const out = { ...win, usedPercent: used, ...(spanMs > 0 ? { spanMs } : {}) };
  if (spanMs > 0 && Number.isFinite(resetMs) && resetMs > nowMs) {
    const leftMs = resetMs - nowMs;
    if (leftMs <= spanMs) {
      const elapsedPct = Math.round(((spanMs - leftMs) / spanMs) * 1000) / 10;
      const expectedRem = Math.max(0, 100 - elapsedPct);
      out.elapsedPct = elapsedPct;
      // Magpie pace convention: positive = surplus (ahead of reset), negative = burning too fast
      out.pacePct = Math.round(rem - expectedRem);
    }
  }
  return out;
}

function loadQuotaHistoryMap() {
  try {
    const raw = JSON.parse(fs.readFileSync(quotaHistoryPath(), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function saveQuotaHistoryMap(map) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const tmp = quotaHistoryPath() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(map));
    fs.renameSync(tmp, quotaHistoryPath());
  } catch {}
}

export function recordQuotaHistory(snapshot) {
  if (!snapshot || !snapshot.providerId || !snapshot.accountId) return;
  const hasWins = Array.isArray(snapshot.windows) && snapshot.windows.length > 0;
  const balNum = snapshot.balance && snapshot.balance.amount !== null && snapshot.balance.amount !== undefined
    ? Number(snapshot.balance.amount)
    : null;
  const hasBal = balNum !== null && Number.isFinite(balNum);
  if (!hasWins && !hasBal) return;

  const key = `${snapshot.providerId}:${snapshot.accountId}`;
  const now = Date.now();
  const point = {
    ts: now,
    ...(hasBal ? { balance: balNum, currency: String(snapshot.balance.currency || "") } : {}),
    ...(hasWins ? {
      windows: snapshot.windows.map((w) => ({
        label: String(w.label || ""),
        rem: Math.max(0, Math.round((100 - clampPct(w.usedPercent)) * 10) / 10),
        used: clampPct(w.usedPercent),
      })),
    } : {}),
  };

  const map = loadQuotaHistoryMap();
  const list = Array.isArray(map[key]) ? map[key] : [];
  const last = list[list.length - 1];
  const unchanged = last
    && (now - Number(last.ts || 0)) < 5 * 60 * 1000
    && last.balance === point.balance
    && JSON.stringify(last.windows || []) === JSON.stringify(point.windows || []);
  if (unchanged) return;

  const cutoff = now - 35 * 86400 * 1000;
  const next = list.filter((p) => Number(p?.ts || 0) >= cutoff);
  next.push(point);
  map[key] = next.slice(-300);
  saveQuotaHistoryMap(map);
}

export function getQuotaHistory(providerId, accountId, days = 30) {
  const key = `${providerId}:${accountId}`;
  const map = loadQuotaHistoryMap();
  const list = Array.isArray(map[key]) ? map[key] : [];
  if (!days || days <= 0) return list;
  const cutoff = Date.now() - Number(days) * 86400 * 1000;
  return list.filter((p) => Number(p?.ts || 0) >= cutoff);
}

export function readOpenCodeLocalKey({ accountId = "", homeOverride = "", envOverride = null } = {}) {
  const extractKey = (raw) => {
    if (!raw || typeof raw !== "object") return "";
    const go = raw["opencode-go"] && typeof raw["opencode-go"] === "object" ? raw["opencode-go"] : null;
    const oc = raw.opencode && typeof raw.opencode === "object" ? raw.opencode : null;
    const zen = raw.zen && typeof raw.zen === "object" ? raw.zen : null;
    return String(
      go?.key || go?.access || go?.token || go?.apiKey ||
      oc?.key || oc?.access || oc?.token || oc?.apiKey ||
      zen?.key || zen?.access || zen?.token ||
      raw?.apiKey || raw?.key || raw?.access || raw?.token || "",
    ).trim();
  };
  if (accountId) {
    const slot = cliAuthSlotPath("opencode", accountId);
    if (slot && fs.existsSync(slot)) {
      try {
        const k = extractKey(JSON.parse(fs.readFileSync(slot, "utf8")));
        if (k) return { key: k, path: slot };
      } catch {}
    }
  }
  const isHermetic = !homeOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return { key: "", path: "" };
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const xdgData = String(env.XDG_DATA_HOME || path.join(home, ".local", "share"));
  const candidates = [
    path.join(xdgData, "opencode", "auth.json"),
    path.join(home, ".opencode", "auth.json"),
    path.join(home, ".config", "opencode", "auth.json"),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const cand = extractKey(JSON.parse(fs.readFileSync(p, "utf8")));
      if (cand) return { key: cand, path: p };
    } catch {}
  }
  return { key: "", path: "" };
}

export async function fetchOpenCodeGoQuota(key, fetchImpl = fetch, baseUrl = "https://opencode.ai/zen/go/v1") {
  const cleanBase = String(baseUrl || "https://opencode.ai/zen/go/v1").replace(/\/+$/, "");
  const urls = /\/inference$/i.test(cleanBase)
    ? [`${cleanBase}/usage`, `${cleanBase.replace(/\/inference$/i, "")}/usage`]
    : [`${cleanBase}/inference/usage`, `${cleanBase}/usage`];
  let res = null;
  for (let i = 0; i < urls.length; i += 1) {
    res = await fetchImpl(urls[i], {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok || (res.status !== 404 && res.status !== 405)) break;
  }
  if (!res || !res.ok) {
    const txt = res ? await res.text().catch(() => "") : "";
    return { ok: false, error: `HTTP ${res?.status || 0}${txt ? `: ${txt.slice(0, 80)}` : ""}`, windows: [] };
  }
  const data = await res.json();
  const usage = data?.usage || data || {};
  const specs = [
    ["rolling", "5 小时", 5 * 3600 * 1000],
    ["weekly", "7 天", 7 * 86400 * 1000],
    ["monthly", "本月", 30 * 86400 * 1000],
  ];
  const windows = [];
  for (const [k, label, spanMs] of specs) {
    const w = usage[k];
    if (!w || typeof w !== "object" || w.percent === undefined || w.percent === null) continue;
    const pct = clampPct(w.percent);
    const resetAt = pct > 0 && w.resetsAt ? normalizeResetEpochToIso(w.resetsAt) : "";
    windows.push(enrichWindowPace({
      label,
      spanMs,
      usedPercent: pct,
      resetAt,
      status: String(w.status || ""),
    }));
  }
  if (!windows.length) {
    return { ok: false, error: "接口未返回 5h / 7天 / 本月窗口数据", windows: [] };
  }
  return { ok: true, windows };
}

// --- Mainstream Domestic & International Plan Quota Parsers (GLM / Kimi Code / MiniMax / Claude / Codex / OpenRouter / SiliconFlow) ---
export function parseZhipuPlanQuota(data) {
  if (!data || typeof data !== "object") return null;
  if (data.success === false || !data.data || !Array.isArray(data.data.limits)) return null;
  const windows = [];
  for (const l of data.data.limits) {
    if (!l || typeof l !== "object") continue;
    let pct = Number(l.percentage);
    let estimated = false;
    if (!Number.isFinite(pct)) {
      const cur = Number(l.currentValue ?? l.used ?? NaN);
      const tot = Number(l.usage ?? l.total ?? NaN);
      if (Number.isFinite(cur) && Number.isFinite(tot) && tot > 0) {
        pct = (cur / tot) * 100;
        estimated = true;
      } else {
        continue;
      }
    }
    const resetAt = l.nextResetTime > 0 ? normalizeResetEpochToIso(l.nextResetTime) : "";
    let label = "周期限额";
    let spanMs = 0;
    if (String(l.type || "").toUpperCase() === "TIME_LIMIT") {
      label = "本月 MCP";
      spanMs = 30 * 86400 * 1000;
    } else if (Number(l.unit) === 3) {
      const n = Number(l.number) > 0 ? Number(l.number) : 5;
      label = `${n} 小时`;
      spanMs = n * 3600 * 1000;
    } else if (Number(l.unit) === 6) {
      label = "7 天";
      spanMs = 7 * 86400 * 1000;
    }
    windows.push(enrichWindowPace({ label, spanMs, usedPercent: clampPct(pct), resetAt, ...(estimated ? { estimated: true } : {}) }));
  }
  if (!windows.length) return null;
  return { plan: String(data.data.level || "Coding Plan"), windows };
}

export function parseKimiCodeQuota(data) {
  if (!data || typeof data !== "object") return null;
  const toNum = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const resetOf = (d) => {
    if (!d || typeof d !== "object") return "";
    for (const k of ["resetTime", "resetAt", "reset_at", "reset_time"]) {
      if (d[k]) {
        const iso = normalizeResetEpochToIso(d[k]);
        if (iso) return iso;
      }
    }
    return "";
  };
  const makeWin = (d, label, spanMs) => {
    if (!d || typeof d !== "object") return null;
    const limit = toNum(d.limit);
    if (!limit || limit <= 0) return null;
    let used = toNum(d.used);
    if (used === null) {
      const rem = toNum(d.remaining);
      if (rem === null) return null;
      used = limit - rem;
    }
    const pct = clampPct((used / limit) * 100);
    return enrichWindowPace({ label, spanMs, usedPercent: pct, resetAt: resetOf(d) });
  };
  // B4: Kimi Code /coding/v1/usages outputs 5h window only; monthly pool is explicitly unavailable
  const windows = [];
  if (Array.isArray(data.limits)) {
    for (const l of data.limits) {
      const d = l?.detail || l?.window;
      const dur = toNum(l?.window?.duration) || 0;
      const unit = String(l?.window?.timeUnit || "").toUpperCase();
      const is5h = (unit.includes("HOUR") && dur > 0 && dur <= 12) || (unit.includes("MINUTE") && dur >= 60 && dur <= 720);
      if (!is5h) continue;
      const spanMs = unit.includes("MINUTE") ? dur * 60 * 1000 : dur * 3600 * 1000;
      const label = unit.includes("MINUTE") && dur === 300 ? "5 小时" : `${unit.includes("MINUTE") ? Math.round(dur / 60) : dur} 小时`;
      const w = makeWin(d, label, spanMs);
      if (w) {
        windows.push(w);
        break;
      }
    }
  }
  const usages = data.usages && typeof data.usages === "object" ? data.usages : {};
  if (!windows.length) {
    const w5h = makeWin(usages.limit_5h || usages.five_hour || data.limit_5h, "5 小时", 5 * 3600 * 1000);
    if (w5h) windows.push(w5h);
  }
  return windows.length ? { plan: "Kimi Code", windows, monthlyUnavailable: true } : null;
}

export function parseMiniMaxPlanQuota(data) {
  if (!data || typeof data !== "object") return null;
  if (data.base_resp && Number(data.base_resp.status_code) !== 0) return null;
  const list = Array.isArray(data.model_remains) ? data.model_remains : [];
  const windows = [];
  for (const b of list) {
    if (!b || typeof b !== "object") continue;
    if (b.current_interval_remaining_percent !== undefined && b.current_interval_remaining_percent !== null) {
      const rem = clampPct(b.current_interval_remaining_percent);
      const resetAt = b.end_time > 0 ? normalizeResetEpochToIso(b.end_time) : "";
      if (!windows.some((w) => w.label === "5 小时")) {
        windows.push(enrichWindowPace({ label: "5 小时", spanMs: 5 * 3600 * 1000, usedPercent: clampPct(100 - rem), resetAt }));
      }
    }
    if (b.current_weekly_remaining_percent !== undefined && b.current_weekly_remaining_percent !== null) {
      const rem = clampPct(b.current_weekly_remaining_percent);
      const resetAt = b.weekly_end_time > 0 ? normalizeResetEpochToIso(b.weekly_end_time) : "";
      if (!windows.some((w) => w.label === "7 天")) {
        windows.push(enrichWindowPace({ label: "7 天", spanMs: 7 * 86400 * 1000, usedPercent: clampPct(100 - rem), resetAt }));
      }
    }
  }
  return windows.length ? { plan: "Token Plan", windows } : null;
}

function readCodexAccessAuth({ codexDir = "", accountId = "" } = {}) {
  const parseAuthFile = (authPath) => {
    try {
      if (!authPath || !fs.existsSync(authPath)) return null;
      const raw = JSON.parse(fs.readFileSync(authPath, "utf8"));
      const token = String(raw?.tokens?.access_token || "").trim();
      if (!token) return null;
      const chatgptAccountId = String(raw?.tokens?.account_id || raw?.account_id || "").trim();
      return { token, chatgptAccountId };
    } catch {
      return null;
    }
  };
  if (accountId) {
    const slotAuth = parseAuthFile(cliAuthSlotPath("openai", accountId));
    if (slotAuth) return slotAuth;
  }
  if (!codexDir && !shouldRunDefaultLocalCliProbe("CODEX_HOME")) return null;
  const dir = codexDir || process.env.CODEX_HOME || path.join(homeDir(), ".codex");
  return parseAuthFile(path.join(dir, "auth.json"));
}

async function fetchCodexWhamQuota(fetchImpl = fetch, { codexDir = "", accountId = "" } = {}) {
  const auth = readCodexAccessAuth({ codexDir, accountId });
  if (!auth?.token) return null;
  try {
    const headers = {
      Authorization: `Bearer ${auth.token}`,
      Accept: "application/json",
      ...(auth.chatgptAccountId ? { "ChatGPT-Account-Id": auth.chatgptAccountId } : {}),
    };
    const res = await fetchImpl("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401 || res.status === 403) {
      return { authExpired: true, httpStatus: res.status };
    }
    if (!res.ok) return null;
    const data = await res.json();
    const rl = data?.rate_limit || data?.rate_limits || data;
    const windows = [];
    const pushW = (obj, label, fallbackSpan) => {
      if (!obj || typeof obj !== "object") return;
      const pct = Number(obj.used_percent ?? obj.usedPercent);
      if (!Number.isFinite(pct)) return;
      const resetAt = normalizeResetEpochToIso(obj.reset_at ?? obj.resets_at ?? obj.resetAt);
      const spanMs = Number(obj.limit_window_seconds) > 0 ? Number(obj.limit_window_seconds) * 1000 : fallbackSpan;
      windows.push(enrichWindowPace({ label, spanMs, usedPercent: clampPct(pct), resetAt }));
    };
    pushW(rl?.primary_window || rl?.primary, "5 小时", 5 * 3600 * 1000);
    pushW(rl?.secondary_window || rl?.secondary, "7 天", 7 * 86400 * 1000);
    if (!windows.length) return null;
    const plan = data?.plan_type ? `Codex ${data.plan_type}` : "Codex";
    return { plan, windows, note: "ChatGPT / Codex 官方实时接口" };
  } catch {
    return null;
  }
}

export function listClaudeConfigDirs({ homeOverride = "", envOverride = null } = {}) {
  const env = envOverride || process.env;
  const h = homeOverride || homeDir({ env });
  const dirs = [];
  const pushDir = (d) => {
    const clean = String(d || "").trim();
    if (clean && !dirs.includes(clean)) dirs.push(clean);
  };
  if (env.CLAUDE_CONFIG_DIR) pushDir(env.CLAUDE_CONFIG_DIR);
  pushDir(path.join(h, ".claude"));
  pushDir(path.join(h, ".config", "claude"));
  try {
    for (const ent of fs.readdirSync(h, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (/^\.claude[-_.].+/.test(ent.name)) pushDir(path.join(h, ent.name));
    }
  } catch {}
  return dirs;
}

export function readClaudeOAuthToken({ claudeDir = "", accountId = "", homeOverride = "", envOverride = null, keychainReader = null } = {}) {
  const parseCredFile = (credPath) => {
    try {
      if (!credPath || !fs.existsSync(credPath)) return "";
      const raw = JSON.parse(fs.readFileSync(credPath, "utf8"));
      return String(raw?.claudeAiOauth?.accessToken || raw?.oauth?.accessToken || "").trim();
    } catch {
      return "";
    }
  };
  if (accountId) {
    const slotTok = parseCredFile(cliAuthSlotPath("anthropic", accountId));
    if (slotTok) return slotTok;
  }
  if (!claudeDir && !homeOverride && !keychainReader && !shouldRunDefaultLocalCliProbe("CLAUDE_CONFIG_DIR")) return "";
  const dirs = claudeDir ? [claudeDir] : listClaudeConfigDirs({ homeOverride, envOverride });
  for (const dir of dirs) {
    const fileTok = parseCredFile(path.join(dir, ".credentials.json"));
    if (fileTok) return fileTok;
  }
  if (typeof keychainReader === "function") {
    try {
      const raw = String(keychainReader() || "").trim();
      if (!raw) return "";
      const parsed = JSON.parse(raw);
      return String(parsed?.claudeAiOauth?.accessToken || parsed?.oauth?.accessToken || "").trim();
    } catch {
      return "";
    }
  }
  if (process.platform === "darwin" && !process.env.GC_PROVIDERS_DIR) {
    try {
      const raw = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim();
      const parsed = JSON.parse(raw);
      return String(parsed?.claudeAiOauth?.accessToken || parsed?.oauth?.accessToken || "").trim();
    } catch {}
  }
  return "";
}

async function fetchClaudeOAuthQuota(fetchImpl = fetch, { claudeDir = "", accountId = "", tokenOverride = "" } = {}) {
  const token = String(tokenOverride || "").trim() || readClaudeOAuthToken({ claudeDir, accountId });
  if (!token) return null;
  try {
    const res = await fetchImpl("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401 || res.status === 403) {
      return { authExpired: true, httpStatus: res.status };
    }
    if (!res.ok) return null;
    const data = await res.json();
    const windows = [];
    for (const [k, label, spanMs] of [
      ["five_hour", "5 小时", 5 * 3600 * 1000],
      ["seven_day", "7 天", 7 * 86400 * 1000],
    ]) {
      const w = data?.[k];
      if (!w || typeof w !== "object") continue;
      const rawPct = Number(w.utilization ?? w.used_percent);
      if (!Number.isFinite(rawPct)) continue;
      const pct = rawPct <= 1 && rawPct > 0 ? Math.round(rawPct * 1000) / 10 : rawPct;
      const resetAt = normalizeResetEpochToIso(w.resets_at ?? w.reset_at);
      windows.push(enrichWindowPace({ label, spanMs, usedPercent: clampPct(pct), resetAt }));
    }
    return windows.length ? { windows, note: "Claude 官方 OAuth 实时接口" } : null;
  } catch {
    return null;
  }
}

export function readKimiCodeLocalToken({ homeOverride = "", envOverride = null } = {}) {
  const isHermetic = !homeOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return { token: "", path: "" };
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const jsonCandidates = [
    path.join(home, ".kimi", "credentials.json"),
    path.join(home, ".config", "kimi", "credentials.json"),
    path.join(home, ".config", "kimi", "config.json"),
  ];
  for (const p of jsonCandidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const tok = String(raw?.access_token || raw?.oauth?.access_token || raw?.token || raw?.api_key || raw?.apiKey || "").trim();
      if (tok) return { token: tok, path: p };
    } catch {}
  }
  const tomlPath = path.join(home, ".kimi", "config.toml");
  try {
    if (fs.existsSync(tomlPath)) {
      const txt = fs.readFileSync(tomlPath, "utf8");
      const m = txt.match(/^\s*api_key\s*=\s*["']([^"'\n]{8,})["']/m);
      if (m && m[1]) return { token: m[1].trim(), path: tomlPath };
    }
  } catch {}
  return { token: "", path: "" };
}

export function parseGitHubCopilotQuota(data) {
  if (!data || typeof data !== "object") return null;
  const plan = String(data.copilot_plan || data.access_type_sku || "Copilot").trim();
  const snaps = data.quota_snapshots && typeof data.quota_snapshots === "object" ? data.quota_snapshots : null;
  const resetAt = normalizeResetEpochToIso(data.quota_reset_date_utc || data.quota_reset_date || "");
  const windows = [];
  let credits = null;
  const prem = snaps?.premium_interactions || snaps?.chat || null;
  if (prem && typeof prem === "object") {
    const pctRem = Number(prem.percent_remaining);
    const rem = Number(prem.remaining);
    const ent = Number(prem.entitlement);
    let usedPct = null;
    if (Number.isFinite(pctRem)) {
      usedPct = clampPct(100 - pctRem);
    } else if (Number.isFinite(rem) && Number.isFinite(ent) && ent > 0) {
      usedPct = clampPct(((ent - rem) / ent) * 100);
    }
    if (usedPct !== null) {
      windows.push(enrichWindowPace({
        label: "本月高级请求",
        spanMs: 30 * 86400 * 1000,
        usedPercent: usedPct,
        resetAt,
        ...(Number.isFinite(rem) ? { remaining: rem } : {}),
        ...(Number.isFinite(ent) && ent > 0 ? { total: ent } : {}),
      }));
    }
    if (Number.isFinite(rem) && Number.isFinite(ent) && ent > 0) {
      credits = { remaining: rem, total: ent, unit: "次" };
    }
  }
  if (!windows.length && !credits) return null;
  return { plan, windows, ...(credits ? { credits } : {}) };
}

export function readGitHubCopilotLocalToken({ homeOverride = "", envOverride = null, ghExec = null } = {}) {
  const isHermetic = !homeOverride && !ghExec && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return "";
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const paths = [
    path.join(home, ".config", "github-copilot", "apps.json"),
    path.join(home, ".config", "github-copilot", "hosts.json"),
  ];
  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      if (!raw || typeof raw !== "object") continue;
      for (const v of Object.values(raw)) {
        const tok = String(v?.oauth_token || v?.token || "").trim();
        if (tok) return tok;
      }
    } catch {}
  }
  if (typeof ghExec === "function") {
    try {
      const tok = String(ghExec() || "").trim();
      if (tok) return tok;
    } catch {}
    return "";
  }
  if (!process.env.GC_PROVIDERS_DIR) {
    try {
      const ghBin = findCliBinaryInPath("gh", { env, home });
      if (ghBin) {
        const tok = execFileSync(ghBin, ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1500 }).trim();
        if (tok) return tok;
      }
    } catch {}
  }
  return "";
}

async function fetchGitHubCopilotQuota(account, fetchImpl = fetch) {
  const token = getAccountSecret(account?.authRef) || readGitHubCopilotLocalToken();
  if (!token) {
    return {
      ok: false,
      status: "not_logged_in",
      note: "未检测到 GitHub Copilot 本机登录态；请先在编辑器 / CLI 登录 GitHub Copilot，或在编辑弹窗填入 Token。",
    };
  }
  try {
    const res = await fetchImpl("https://api.github.com/copilot_internal/user", {
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/json",
        "Editor-Version": "vscode/1.99.0",
      },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: `HTTP ${res.status}`, note: "GitHub Copilot 登录态已过期，请重新登录后刷新。" };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, note: `GitHub Copilot 查询失败 HTTP ${res.status}` };
    const data = await res.json();
    const parsed = parseGitHubCopilotQuota(data);
    if (!parsed) return { ok: false, error: "接口未返回高级请求额度字段", note: "GitHub Copilot 接口未返回额度字段" };
    return { ok: true, ...parsed, note: "GitHub Copilot AI Credits 月池（1 credit=$0.01，非官方通道）" };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 80) };
  }
}

export function parseCursorUsageQuota(data) {
  if (!data || typeof data !== "object") return null;
  const windows = [];
  const resetAt = normalizeResetEpochToIso(data.billingCycleEnd || data.resetAt || data.resetsAt || data.startOfMonth || "");
  const weekly = data.weeklyUsage || data.weekly || null;
  if (weekly && typeof weekly === "object") {
    const pctRaw = Number(weekly.usedPercent ?? weekly.percentUsed ?? weekly.utilization);
    if (Number.isFinite(pctRaw)) {
      const pct = pctRaw <= 1 && pctRaw > 0 ? pctRaw * 100 : pctRaw;
      windows.push(enrichWindowPace({
        label: "周用量池",
        spanMs: 7 * 86400 * 1000,
        usedPercent: clampPct(pct),
        resetAt: normalizeResetEpochToIso(weekly.resetAt || weekly.resetsAt || resetAt),
      }));
    }
  }
  const indPlan = data.individualUsage?.plan || null;
  if (!windows.length && indPlan && typeof indPlan === "object") {
    const pctRaw = Number(indPlan.usedPercent ?? indPlan.percentUsed);
    if (Number.isFinite(pctRaw)) {
      windows.push(enrichWindowPace({
        label: "周用量池",
        spanMs: 7 * 86400 * 1000,
        usedPercent: clampPct(pctRaw),
        resetAt,
      }));
    } else if (Number.isFinite(Number(indPlan.limit)) && Number(indPlan.limit) > 0) {
      const used = Number(indPlan.used || 0);
      const limit = Number(indPlan.limit);
      windows.push(enrichWindowPace({
        label: "本月套餐",
        spanMs: 30 * 86400 * 1000,
        usedPercent: clampPct((used / limit) * 100),
        resetAt,
      }));
    }
  }
  const gpt4 = data["gpt-4"] || data.gpt4 || null;
  if (!windows.length && gpt4 && Number.isFinite(Number(gpt4.maxRequestUsage)) && Number(gpt4.maxRequestUsage) > 0) {
    const used = Number(gpt4.numRequests || 0);
    const max = Number(gpt4.maxRequestUsage);
    windows.push(enrichWindowPace({
      label: "本月快速请求",
      spanMs: 30 * 86400 * 1000,
      usedPercent: clampPct((used / max) * 100),
      resetAt,
    }));
  }
  if (!windows.length) return null;
  return { plan: String(data.membershipType || data.plan || "Cursor").trim(), windows };
}

function readSqliteItemTableValue(dbPath, keys) {
  if (!dbPath || !fs.existsSync(dbPath)) return "";
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const stmt = db.prepare("SELECT value FROM ItemTable WHERE key = ? LIMIT 1");
    for (const k of keys) {
      const row = stmt.get(k);
      if (row && row.value !== undefined && row.value !== null) {
        const s = String(row.value).trim();
        if (s) return s;
      }
    }
  } catch {
    return "";
  } finally {
    try { db?.close(); } catch {}
  }
  return "";
}

export function readCursorLocalToken({ homeOverride = "", envOverride = null, stateDbPath = "" } = {}) {
  const isHermetic = !homeOverride && !stateDbPath && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return "";
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const paths = [
    path.join(home, ".cursor", "auth.json"),
    path.join(home, ".cursor", "cli-config.json"),
  ];
  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const tok = String(raw?.accessToken || raw?.token || raw?.auth?.token || raw?.apiKey || "").trim();
      if (tok) return tok;
    } catch {}
  }
  const dbCandidates = stateDbPath
    ? [stateDbPath]
    : [
        path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
        path.join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
        path.join(String(env.APPDATA || path.join(home, "AppData", "Roaming")), "Cursor", "User", "globalStorage", "state.vscdb"),
      ];
  for (const dbp of dbCandidates) {
    const rawVal = readSqliteItemTableValue(dbp, ["cursorAuth/accessToken", "cursorAuth/cachedSignUpType"]);
    if (rawVal && rawVal.length >= 16) return rawVal;
  }
  return "";
}

async function fetchCursorQuota(account, fetchImpl = fetch) {
  const token = getAccountSecret(account?.authRef) || readCursorLocalToken();
  if (!token) {
    return {
      ok: false,
      status: "not_logged_in",
      note: "未检测到 Cursor 本机登录凭证；请在 Cursor 登录或在编辑弹窗粘贴 Token 后刷新。",
    };
  }
  try {
    let res = await fetchImpl("https://www.cursor.com/api/usage-summary", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!res || (!res.ok && res.status !== 401 && res.status !== 403)) {
      res = await fetchImpl("https://api2.cursor.sh/auth/usage", {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: `HTTP ${res.status}`, note: "Cursor 登录态已过期，请重新登录后刷新。" };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, note: `Cursor 查询失败 HTTP ${res.status}` };
    const data = await res.json();
    const parsed = parseCursorUsageQuota(data);
    if (!parsed) return { ok: false, error: "接口未返回可用额度字段", note: "Cursor 接口未返回额度字段" };
    return { ok: true, ...parsed, note: "Cursor 实时用量接口" };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 80) };
  }
}

export function readCommandCodeLocalToken({ homeOverride = "", envOverride = null } = {}) {
  const isHermetic = !homeOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return "";
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const paths = [
    path.join(home, ".commandcode", "auth.json"),
    path.join(home, ".commandcode", "config.json"),
    path.join(home, ".config", "command-code", "auth.json"),
  ];
  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const tok = String(raw?.access_token || raw?.accessToken || raw?.token || raw?.apiKey || "").trim();
      if (tok) return tok;
    } catch {}
  }
  return "";
}

export function parseCommandCodeQuota(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const windows = [];
  let credits = null;
  const rem = Number(root.credits_remaining ?? root.remaining_credits ?? root.remaining ?? root.credits?.remaining ?? NaN);
  const tot = Number(root.credits_total ?? root.total_credits ?? root.total ?? root.credits?.total ?? NaN);
  const resetAt = normalizeResetEpochToIso(root.reset_at ?? root.resetAt ?? root.billing_cycle_end ?? root.credits?.resetAt ?? "");
  if (Number.isFinite(rem)) {
    const totalVal = Number.isFinite(tot) && tot > 0 ? tot : null;
    credits = { remaining: rem, total: totalVal, unit: "积分" };
    if (totalVal) {
      windows.push(enrichWindowPace({
        label: "积分月池",
        spanMs: 30 * 86400 * 1000,
        usedPercent: clampPct(((totalVal - rem) / totalVal) * 100),
        remaining: rem,
        total: totalVal,
        resetAt,
      }));
    }
  }
  const winMap = root.windows && typeof root.windows === "object" ? root.windows : root;
  for (const [k, label, spanMs] of [
    ["five_hour", "5 小时", 5 * 3600 * 1000],
    ["window_5h", "5 小时", 5 * 3600 * 1000],
    ["weekly", "7 天", 7 * 86400 * 1000],
    ["seven_day", "7 天", 7 * 86400 * 1000],
  ]) {
    const w = winMap[k];
    if (!w || typeof w !== "object") continue;
    if (windows.some((x) => x.label === label)) continue;
    const pct = Number(w.usedPercent ?? w.used_percent ?? w.percent);
    if (!Number.isFinite(pct)) continue;
    windows.push(enrichWindowPace({
      label,
      spanMs,
      usedPercent: clampPct(pct <= 1 && pct > 0 ? pct * 100 : pct),
      resetAt: normalizeResetEpochToIso(w.resetAt ?? w.reset_at ?? ""),
    }));
  }
  if (!windows.length && !credits) return null;
  return { plan: String(root.plan || root.tier || "Command Code").trim(), windows, ...(credits ? { credits } : {}) };
}

async function fetchCommandCodeQuota(provider, account, fetchImpl = fetch) {
  const token = getAccountSecret(account?.authRef) || readCommandCodeLocalToken();
  if (!token) {
    return { ok: false, status: "not_logged_in", note: "未检测到 Command Code 本机登录态，请在终端登录后刷新。" };
  }
  const base = String(provider?.baseUrl || "https://api.commandcode.ai").replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/v1/billing/credits`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: `HTTP ${res.status}`, note: "Command Code 登录态已过期，请重新登录后刷新。" };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, note: `Command Code 查询失败 HTTP ${res.status}` };
    const data = await res.json();
    const parsed = parseCommandCodeQuota(data);
    if (!parsed) return { ok: false, error: "接口未返回积分或窗口字段" };
    return { ok: true, ...parsed, note: "Command Code 计费接口" };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 80) };
  }
}

export function readWindsurfCachedPlanInfo({ homeOverride = "", envOverride = null, stateDbPath = "" } = {}) {
  const isHermetic = !homeOverride && !stateDbPath && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return null;
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const parsePlanObj = (raw, updatedAtIso) => {
    if (!raw || typeof raw !== "object") return null;
    const info = raw.cachedPlanInfo || raw.planInfo || raw;
    const windows = [];
    const pushWin = (obj, label, spanMs) => {
      if (!obj || typeof obj !== "object") return;
      let pct = Number(obj.usedPercent ?? obj.used_percent ?? obj.percent ?? NaN);
      const used = Number(obj.used ?? obj.usedCredits ?? NaN);
      const total = Number(obj.total ?? obj.limit ?? obj.maxCredits ?? NaN);
      if (!Number.isFinite(pct) && Number.isFinite(used) && Number.isFinite(total) && total > 0) {
        pct = (used / total) * 100;
      }
      if (!Number.isFinite(pct)) return;
      windows.push(enrichWindowPace({
        label,
        spanMs,
        usedPercent: clampPct(pct),
        resetAt: normalizeResetEpochToIso(obj.resetAt ?? obj.reset_at ?? ""),
      }));
    };
    pushWin(info.daily || info.dailyUsage || info.dailyPromptCredits, "日限额", 86400 * 1000);
    pushWin(info.weekly || info.weeklyUsage || info.weeklyPromptCredits, "7 天", 7 * 86400 * 1000);
    if (!windows.length) return null;
    return {
      plan: String(info.planName || info.tier || "Windsurf").trim(),
      windows,
      updatedAt: updatedAtIso || new Date().toISOString(),
    };
  };
  const jsonPaths = [
    path.join(home, ".codeium", "windsurf", "cached_plan_info.json"),
    path.join(home, ".codeium", "windsurf", "plan_info.json"),
  ];
  for (const p of jsonPaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const stat = fs.statSync(p);
      const parsed = parsePlanObj(JSON.parse(fs.readFileSync(p, "utf8")), stat.mtime.toISOString());
      if (parsed) return parsed;
    } catch {}
  }
  const dbCandidates = stateDbPath
    ? [stateDbPath]
    : [
        path.join(home, "Library", "Application Support", "Windsurf", "User", "globalStorage", "state.vscdb"),
        path.join(home, ".config", "Windsurf", "User", "globalStorage", "state.vscdb"),
      ];
  for (const dbp of dbCandidates) {
    try {
      const val = readSqliteItemTableValue(dbp, ["windsurf.cachedPlanInfo", "cachedPlanInfo"]);
      if (!val) continue;
      const stat = fs.statSync(dbp);
      const parsed = parsePlanObj(JSON.parse(val), stat.mtime.toISOString());
      if (parsed) return parsed;
    } catch {}
  }
  return null;
}

export function parseAgyUsageOutput(stdout) {
  const txt = String(stdout || "").trim();
  if (!txt) return null;
  try {
    const j = JSON.parse(txt);
    const root = (j.data && typeof j.data === "object") ? j.data : j;
    const windows = [];
    const list = Array.isArray(root.windows) ? root.windows : [];
    for (const w of list) {
      if (!w || typeof w !== "object") continue;
      const pct = Number(w.usedPercent ?? w.used_percent ?? w.percent ?? NaN);
      if (!Number.isFinite(pct)) continue;
      windows.push(enrichWindowPace({
        label: String(w.label || w.name || "周期限额"),
        spanMs: Number(w.spanMs || 0),
        usedPercent: clampPct(pct),
        resetAt: normalizeResetEpochToIso(w.resetAt ?? w.reset_at ?? ""),
      }));
    }
    if (!windows.length) {
      for (const [k, label, spanMs] of [["five_hour", "5 小时", 5 * 3600 * 1000], ["weekly", "7 天", 7 * 86400 * 1000]]) {
        const w = root[k];
        if (!w || typeof w !== "object") continue;
        const pct = Number(w.usedPercent ?? w.used_percent ?? w.percent ?? NaN);
        if (!Number.isFinite(pct)) continue;
        windows.push(enrichWindowPace({ label, spanMs, usedPercent: clampPct(pct), resetAt: normalizeResetEpochToIso(w.resetAt ?? w.reset_at ?? "") }));
      }
    }
    return windows.length ? { plan: String(root.plan || "Antigravity").trim(), windows } : null;
  } catch {
    return null;
  }
}

export function parseMuseUsageOutput(stdout) {
  const txt = String(stdout || "").trim();
  if (!txt) return null;
  try {
    const j = JSON.parse(txt);
    const root = (j.data && typeof j.data === "object") ? j.data : j;
    const windows = [];
    if (Array.isArray(root.windows)) {
      for (const w of root.windows) {
        const pct = Number(w?.usedPercent ?? w?.used_percent ?? w?.percent ?? NaN);
        if (!Number.isFinite(pct)) continue;
        windows.push(enrichWindowPace({
          label: String(w.label || "周期限额"),
          spanMs: Number(w.spanMs || 0),
          usedPercent: clampPct(pct),
          resetAt: normalizeResetEpochToIso(w.resetAt ?? w.reset_at ?? ""),
        }));
      }
    }
    if (!windows.length && Number.isFinite(Number(root.usedPercent ?? root.used_percent))) {
      windows.push(enrichWindowPace({
        label: "周期限额",
        spanMs: 7 * 86400 * 1000,
        usedPercent: clampPct(Number(root.usedPercent ?? root.used_percent)),
        resetAt: normalizeResetEpochToIso(root.resetAt ?? root.reset_at ?? ""),
      }));
    }
    return windows.length ? { plan: String(root.plan || "Muse Code").trim(), windows } : null;
  } catch {}
  const m = txt.match(/(\d+(?:\.\d+)?)\s*%/);
  if (m) {
    return {
      plan: "Muse Code",
      windows: [enrichWindowPace({ label: "周期限额", spanMs: 7 * 86400 * 1000, usedPercent: clampPct(Number(m[1])) })],
    };
  }
  return null;
}

export function parseQoderUsageInfo(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const rem = Number(root.remainingCredits ?? root.remaining ?? root.credits?.remaining ?? NaN);
  const tot = Number(root.totalCredits ?? root.total ?? root.credits?.total ?? NaN);
  const resetAt = normalizeResetEpochToIso(root.resetAt ?? root.reset_at ?? root.cycleEnd ?? "");
  const packages = [];
  if (Array.isArray(root.packages)) {
    for (const pk of root.packages) {
      if (!pk || typeof pk !== "object") continue;
      const pkRem = Number(pk.remaining ?? pk.remain ?? NaN);
      if (!Number.isFinite(pkRem)) continue;
      packages.push({
        name: String(pk.name || pk.type || "积分包").trim(),
        remaining: pkRem,
        total: Number.isFinite(Number(pk.total)) ? Number(pk.total) : null,
        expiresAt: normalizeResetEpochToIso(pk.expiresAt ?? pk.expireTime ?? "") || null,
      });
    }
  }
  if (!Number.isFinite(rem) && !packages.length) return null;
  const effRem = Number.isFinite(rem) ? rem : packages.reduce((s, p) => s + p.remaining, 0);
  const effTot = Number.isFinite(tot) && tot > 0 ? tot : null;
  const windows = effTot
    ? [enrichWindowPace({ label: "积分月池", spanMs: 30 * 86400 * 1000, usedPercent: clampPct(((effTot - effRem) / effTot) * 100), remaining: effRem, total: effTot, resetAt })]
    : [];
  return {
    plan: String(root.plan || root.tier || "Qoder").trim(),
    region: String(root.region || "").toLowerCase().includes("intl") ? "intl" : "cn",
    credits: { remaining: effRem, total: effTot, unit: "积分" },
    packages: packages.length ? packages : null,
    windows,
  };
}

export function parseAmpUsageOutput(stdout) {
  const txt = String(stdout || "").trim();
  if (!txt) return null;
  try {
    const j = JSON.parse(txt);
    const root = (j.data && typeof j.data === "object") ? j.data : j;
    const rem = Number(root.remaining ?? root.creditsRemaining ?? root.credits?.remaining ?? NaN);
    const tot = Number(root.total ?? root.creditsTotal ?? root.credits?.total ?? NaN);
    if (Number.isFinite(rem)) {
      const effTot = Number.isFinite(tot) && tot > 0 ? tot : null;
      return {
        plan: String(root.plan || "Amp").trim(),
        credits: { remaining: rem, total: effTot, unit: "积分" },
        windows: effTot
          ? [enrichWindowPace({ label: "Credits", spanMs: 30 * 86400 * 1000, usedPercent: clampPct(((effTot - rem) / effTot) * 100), remaining: rem, total: effTot })]
          : [],
      };
    }
  } catch {}
  const m = txt.match(/(\d+(?:\.\d+)?)\s*(?:\/|of)\s*(\d+(?:\.\d+)?)\s*(?:credits|积分)?/i);
  if (m) {
    const rem = Number(m[1]);
    const tot = Number(m[2]);
    if (Number.isFinite(rem) && Number.isFinite(tot) && tot > 0) {
      return {
        plan: "Amp",
        credits: { remaining: rem, total: tot, unit: "积分" },
        windows: [enrichWindowPace({ label: "Credits", spanMs: 30 * 86400 * 1000, usedPercent: clampPct(((tot - rem) / tot) * 100), remaining: rem, total: tot })],
      };
    }
  }
  return null;
}

export function parseFactoryDroidQuota(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const list = Array.isArray(root.limits) ? root.limits : (Array.isArray(root.windows) ? root.windows : []);
  const windows = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    let pct = Number(item.usedPercent ?? item.used_percent ?? item.percent ?? NaN);
    if (!Number.isFinite(pct)) {
      const used = Number(item.used ?? NaN);
      const limit = Number(item.limit ?? item.total ?? NaN);
      if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) pct = (used / limit) * 100;
    }
    if (!Number.isFinite(pct)) continue;
    windows.push(enrichWindowPace({
      label: String(item.label || item.window || "滚动窗口"),
      spanMs: Number(item.windowSeconds ? Number(item.windowSeconds) * 1000 : 0),
      usedPercent: clampPct(pct),
      resetAt: normalizeResetEpochToIso(item.resetAt ?? item.reset_at ?? ""),
    }));
  }
  return windows.length ? { plan: String(root.plan || "Factory Droid").trim(), windows } : null;
}

export function parseOllamaCloudQuota(balanceData, usageData = null) {
  const bal = (balanceData && typeof balanceData === "object") ? (balanceData.data || balanceData) : null;
  const usg = (usageData && typeof usageData === "object") ? (usageData.data || usageData) : null;
  let balance = null;
  if (bal) {
    const amt = Number(bal.balance ?? bal.available_balance ?? bal.remaining ?? NaN);
    if (Number.isFinite(amt)) balance = { amount: amt.toFixed(2), currency: String(bal.currency || "USD") };
  }
  const windows = [];
  if (usg) {
    const list = Array.isArray(usg.windows) ? usg.windows : [];
    for (const w of list) {
      const pct = Number(w?.usedPercent ?? w?.used_percent ?? w?.percent ?? NaN);
      if (!Number.isFinite(pct)) continue;
      windows.push(enrichWindowPace({
        label: String(w.label || "周期用量"),
        spanMs: Number(w.spanMs || 0),
        usedPercent: clampPct(pct),
        resetAt: normalizeResetEpochToIso(w.resetAt ?? w.reset_at ?? ""),
      }));
    }
  }
  if (!balance && !windows.length) return null;
  return { plan: "Ollama Cloud", ...(balance ? { balance } : {}), windows };
}

async function runAllowlistedCliQuota({ bin, argsList, parser, execOverride = null, notInstalledNote, notLoggedInNote, formatChangedNote }) {
  if (!bin) {
    return { ok: false, status: "not_installed", errorCode: "not_installed", note: notInstalledNote };
  }
  const runner = typeof execOverride === "function"
    ? execOverride
    : async (args) => execFileAsync(bin, args, { timeout: 6000, maxBuffer: 512 * 1024 });
  let sawOutput = false;
  for (const args of argsList) {
    try {
      const { stdout } = await runner(args);
      const out = String(stdout || "").trim();
      if (out) sawOutput = true;
      const parsed = parser(out);
      if (parsed) return { ok: true, parsed };
    } catch (err) {
      const msg = String(err?.stderr || err?.message || "");
      if (err?.code === "ENOENT") {
        return { ok: false, status: "not_installed", errorCode: "not_installed", note: notInstalledNote };
      }
      if (/not logged in|unauthenticated|unauthorized|login|expired|401|403/i.test(msg)) {
        return { ok: false, status: "not_logged_in", errorCode: "auth_expired", error: "HTTP 401", note: notLoggedInNote };
      }
    }
  }
  if (sawOutput) {
    return { ok: false, status: "channel_invalid", errorCode: "channel_broken", error: "输出格式变化", note: formatChangedNote };
  }
  return { ok: false, status: "not_logged_in", errorCode: "not_logged_in", note: notLoggedInNote };
}

export function parseBailianUsageOutput(stdout, planHint = "") {
  const txt = String(stdout || "").trim();
  if (!txt) return { empty: true, windows: [] };
  let parsed = null;
  try {
    parsed = JSON.parse(txt);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (!Array.isArray(parsed) && Object.keys(parsed).length === 0) {
    return { empty: true, windows: [] };
  }
  const root = (parsed.data && typeof parsed.data === "object") ? parsed.data : parsed;
  if (!Array.isArray(root) && Object.keys(root).length === 0) {
    return { empty: true, windows: [] };
  }
  const windows = [];
  const pushWin = (obj, fallbackLabel = "周期限额", fallbackSpan = 0) => {
    if (!obj || typeof obj !== "object") return;
    let pct = Number(obj.usedPercent ?? obj.used_percent ?? obj.percent ?? obj.utilization ?? NaN);
    const used = Number(obj.used ?? obj.consumed ?? NaN);
    const total = Number(obj.total ?? obj.limit ?? obj.quota ?? NaN);
    const rem = Number(obj.remaining ?? obj.remain ?? NaN);
    if (!Number.isFinite(pct)) {
      if (Number.isFinite(used) && Number.isFinite(total) && total > 0) pct = (used / total) * 100;
      else if (Number.isFinite(rem) && Number.isFinite(total) && total > 0) pct = ((total - rem) / total) * 100;
    }
    if (!Number.isFinite(pct)) return;
    const label = String(obj.label || obj.window || obj.period || fallbackLabel).trim();
    const spanMs = Number(obj.spanMs || 0) || fallbackSpan;
    windows.push(enrichWindowPace({
      label,
      spanMs,
      usedPercent: clampPct(pct <= 1 && pct > 0 && !Number.isFinite(total) ? pct * 100 : pct),
      resetAt: normalizeResetEpochToIso(obj.resetAt ?? obj.reset_at ?? obj.nextResetTime ?? ""),
      ...(Number.isFinite(rem) ? { remaining: rem } : {}),
      ...(Number.isFinite(total) && total > 0 ? { total } : {}),
    }));
  };
  // Dynamically render whatever windows JSON actually returns (supports window drift: 5h+week OR monthly OR windows[])
  const list = Array.isArray(root.windows) ? root.windows : (Array.isArray(root.quotas) ? root.quotas : (Array.isArray(root) ? root : []));
  for (const item of list) pushWin(item);
  if (!windows.length) {
    for (const [k, lbl, span] of [
      ["five_hour", "5 小时", 5 * 3600 * 1000],
      ["window_5h", "5 小时", 5 * 3600 * 1000],
      ["weekly", "7 天", 7 * 86400 * 1000],
      ["seven_day", "7 天", 7 * 86400 * 1000],
      ["monthly", "本月", 30 * 86400 * 1000],
      ["month", "本月", 30 * 86400 * 1000],
    ]) {
      if (root[k] && typeof root[k] === "object") pushWin(root[k], lbl, span);
    }
  }
  const plan = String(root.plan || root.planName || root.tier || planHint || "百炼套餐").trim();
  return { empty: false, plan, windows };
}

export function readSuperGrokLocalToken({ homeOverride = "", envOverride = null } = {}) {
  const isHermetic = !homeOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return "";
  const env = envOverride || process.env;
  const home = homeOverride || homeDir({ env });
  const paths = [
    path.join(home, ".grok", "auth.json"),
    path.join(home, ".config", "grok", "auth.json"),
  ];
  for (const p of paths) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const tok = String(raw?.access_token || raw?.accessToken || raw?.token || raw?.sessionToken || "").trim();
      if (tok) return tok;
    } catch {}
  }
  return "";
}

export function parseSuperGrokQuota(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const wk = root.weekly || root.rateLimits?.weekly || root;
  let pct = Number(wk.usedPercent ?? wk.used_percent ?? wk.percent ?? NaN);
  const rem = Number(wk.remainingQueries ?? wk.remaining ?? NaN);
  const tot = Number(wk.totalQueries ?? wk.total ?? wk.limit ?? NaN);
  if (!Number.isFinite(pct) && Number.isFinite(rem) && Number.isFinite(tot) && tot > 0) {
    pct = ((tot - rem) / tot) * 100;
  }
  if (!Number.isFinite(pct)) return null;
  return {
    plan: String(root.plan || root.tier || "SuperGrok").trim(),
    windows: [enrichWindowPace({
      label: "周限额",
      spanMs: 7 * 86400 * 1000,
      usedPercent: clampPct(pct),
      resetAt: normalizeResetEpochToIso(wk.resetAt ?? wk.reset_at ?? root.resetAt ?? ""),
      ...(Number.isFinite(rem) ? { remaining: rem } : {}),
      ...(Number.isFinite(tot) && tot > 0 ? { total: tot } : {}),
    })],
  };
}

export function readOpenCodeZenLocalAuth({ dbPath = "", homeOverride = "", envOverride = null } = {}) {
  const isHermetic = !dbPath && !homeOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return { token: "", orgId: "", email: "", path: "" };
  const env = envOverride || process.env;
  const h = homeOverride || homeDir({ env });
  const xdgData = String(env.XDG_DATA_HOME || path.join(h, ".local", "share"));
  const candidate = dbPath || path.join(xdgData, "opencode", "opencode.db");
  if (!candidate || !fs.existsSync(candidate)) return { token: "", orgId: "", email: "", path: "" };
  let db = null;
  try {
    db = new DatabaseSync(candidate, { readOnly: true });
    let orgId = "";
    let token = "";
    let email = "";
    try {
      const st = db.prepare("SELECT active_account_id, active_org_id FROM account_state LIMIT 1").get();
      if (st?.active_org_id) orgId = String(st.active_org_id).trim();
      if (st?.active_account_id) {
        const acct = db.prepare("SELECT email, access_token FROM account WHERE id = ? LIMIT 1").get(st.active_account_id);
        if (acct?.access_token) token = String(acct.access_token).trim();
        if (acct?.email) email = String(acct.email).trim();
      }
    } catch {}
    if (!token) {
      try {
        const ca = db.prepare("SELECT email, access_token FROM control_account WHERE active = 1 ORDER BY time_updated DESC LIMIT 1").get();
        if (ca?.access_token) token = String(ca.access_token).trim();
        if (!email && ca?.email) email = String(ca.email).trim();
      } catch {}
    }
    if (!token) {
      try {
        const cred = db.prepare("SELECT value FROM credential WHERE (active = 1 OR active IS NULL) ORDER BY time_updated DESC LIMIT 5").all();
        for (const row of cred) {
          const val = String(row?.value || "").trim();
          if (!val) continue;
          if (val.startsWith("{")) {
            try {
              const j = JSON.parse(val);
              const t = String(j?.access_token || j?.accessToken || j?.token || "").trim();
              if (t) {
                token = t;
                if (!orgId && (j?.orgId || j?.org_id)) orgId = String(j.orgId || j.org_id).trim();
                break;
              }
            } catch {}
          } else if (val.length >= 16) {
            token = val;
            break;
          }
        }
      } catch {}
    }
    return { token, orgId, email, path: candidate };
  } catch {
    return { token: "", orgId: "", email: "", path: "" };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function parseOpenCodeZenBilling(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  // B8 spec: strictly balanceMicroCents / 1e8 = USD; NEVER substitute availableMicroCents
  if (root.balanceMicroCents === undefined || root.balanceMicroCents === null) return null;
  const micro = Number(root.balanceMicroCents);
  if (!Number.isFinite(micro)) return null;
  const usd = Math.max(0, micro / 1e8);
  return {
    plan: String(root.plan || "OpenCode Zen").trim(),
    balance: { amount: usd.toFixed(2), currency: "USD" },
  };
}

export function parseXaiManagementBalance(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const valRaw = root.total?.val ?? root.balance?.val ?? root.remainingBalance ?? root.balance ?? NaN;
  const val = Number(valRaw);
  if (!Number.isFinite(val)) return null;
  // xAI Management API prepaid balance is often returned in cents or negative-cents or USD
  const isCents = root.total?.val !== undefined || root.balance?.val !== undefined;
  const usd = isCents ? Math.abs(val) / 100 : Math.max(0, val);
  return { amount: usd.toFixed(2), currency: "USD" };
}

export function parseKiroUsageOutput(stdout) {
  const txt = String(stdout || "").trim();
  if (!txt) return null;
  try {
    const j = JSON.parse(txt);
    const root = (j.data && typeof j.data === "object") ? j.data : j;
    const rem = Number(root.remaining ?? root.creditsRemaining ?? root.credits?.remaining ?? NaN);
    const tot = Number(root.total ?? root.limit ?? root.creditsTotal ?? root.credits?.total ?? NaN);
    const resetAt = normalizeResetEpochToIso(root.resetAt ?? root.reset_at ?? root.credits?.resetAt ?? "");
    if (Number.isFinite(rem)) {
      const totalVal = Number.isFinite(tot) && tot > 0 ? tot : null;
      const windows = totalVal
        ? [enrichWindowPace({ label: "积分月池", spanMs: 30 * 86400 * 1000, usedPercent: clampPct(((totalVal - rem) / totalVal) * 100), remaining: rem, total: totalVal, resetAt })]
        : [];
      return {
        plan: String(root.plan || "Kiro").trim(),
        credits: { remaining: rem, total: totalVal, unit: "积分" },
        windows,
      };
    }
  } catch {}
  // Fallback: parse plain-text `/usage` output such as "Credits: 120 / 500" or "Remaining: 120 of 500 credits"
  const m = txt.match(/(\d+(?:\.\d+)?)\s*(?:\/|of)\s*(\d+(?:\.\d+)?)\s*(?:credits|积分)?/i);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && b > 0) {
      const isUsed = /used|已用/i.test(txt.slice(Math.max(0, m.index - 24), m.index));
      const rem = isUsed ? Math.max(0, b - a) : Math.min(a, b);
      return {
        plan: "Kiro",
        credits: { remaining: rem, total: b, unit: "积分" },
        windows: [enrichWindowPace({ label: "积分月池", spanMs: 30 * 86400 * 1000, usedPercent: clampPct(((b - rem) / b) * 100), remaining: rem, total: b })],
      };
    }
  }
  return null;
}

// --- Quota Adapters: fetchQuota(provider, account) -> QuotaSnapshot ---
// Snapshot: { providerId, accountId, plan, windows:[{label,usedPercent,resetAt}], balance, updatedAt, source, note }
// Muse adapter 3-tier fallback: cli_json -> local_estimate -> manual_sync (no risky traffic sniffing).
export const WORKBUDDY_ENDPOINTS = {
  cn: "https://www.codebuddy.cn",
  intl: "https://www.workbuddy.ai",
};

function wbNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function readWorkBuddyLocalAuth({ homeOverride = "", envOverride = null } = {}) {
  const isHermetic = !homeOverride && Boolean(process.env.GC_PROVIDERS_DIR);
  if (isHermetic) return { token: "", region: "", encrypted: false, path: "" };
  const env = envOverride || process.env;
  const h = homeOverride || homeDir({ env });
  const candidates = [
    path.join(h, ".workbuddy", "auth.json"),
    path.join(h, ".codebuddy", "auth.json"),
    path.join(h, "Library", "Application Support", "WorkBuddy", "auth.json"),
    path.join(h, "Library", "Application Support", "CodeBuddy", "auth.json"),
  ];
  let sawEncrypted = false;
  let encPath = "";
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const rawText = fs.readFileSync(p, "utf8").trim();
      if (!rawText) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        sawEncrypted = true;
        encPath = p;
        continue;
      }
      if (parsed?.encrypted || parsed?.ciphertext || parsed?.iv) {
        sawEncrypted = true;
        encPath = p;
        continue;
      }
      const tok = String(parsed?.accessToken || parsed?.access_token || parsed?.token || parsed?.auth?.accessToken || "").trim();
      if (tok) {
        const domainHint = String(parsed?.endpoint || parsed?.baseUrl || parsed?.region || "").toLowerCase();
        const region = /workbuddy\.ai|intl|global/.test(domainHint) ? "intl" : (/codebuddy\.cn|cn/.test(domainHint) ? "cn" : "");
        return { token: tok, region, encrypted: false, path: p };
      }
    } catch {}
  }
  return { token: "", region: "", encrypted: sawEncrypted, path: encPath };
}

export function parseWorkBuddySummary(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const plan = wbNum(root.packageRemain ?? root.planRemain ?? root.PackageRemain ?? root.CycleCapacityRemain ?? root.baseRemain ?? root.basicRemain);
  const addon = wbNum(root.addonRemain ?? root.addOnRemain ?? root.extraRemain ?? root.ExtraRemain ?? root.purchaseRemain);
  const reward = wbNum(root.rewardRemain ?? root.bonusRemain ?? root.BonusRemain ?? root.giftRemain);
  const directRem = wbNum(root.totalRemain ?? root.TotalRemain ?? root.remaining ?? root.availableCredits ?? root.available ?? root.remain);
  const sumParts = (plan ?? 0) + (addon ?? 0) + (reward ?? 0);
  const hasParts = plan !== null || addon !== null || reward !== null;
  const remaining = directRem !== null ? directRem : (hasParts ? sumParts : null);
  if (remaining === null) return null;
  const totalRaw = wbNum(root.totalCapacity ?? root.total ?? root.packageTotal ?? root.CycleCapacitySize);
  const total = totalRaw !== null && totalRaw > 0 ? totalRaw : null;
  const resetAt = root.nextResetTime || root.resetAt || root.expireTime
    ? normalizeResetEpochToIso(root.nextResetTime || root.resetAt || root.expireTime)
    : "";
  const packages = [];
  const rawPkgs = Array.isArray(root.packages) ? root.packages : (Array.isArray(root.Packages) ? root.Packages : []);
  for (const pk of rawPkgs) {
    if (!pk || typeof pk !== "object") continue;
    const pkRem = wbNum(pk.remain ?? pk.remaining ?? pk.CycleCapacityRemain ?? pk.CapacityRemain);
    if (pkRem === null) continue;
    packages.push({
      name: String(pk.name || pk.PackageName || pk.type || "积分包").trim(),
      remaining: pkRem,
      total: wbNum(pk.total ?? pk.CapacitySize ?? pk.CycleCapacitySize),
      expiresAt: pk.expiresAt || pk.expireTime || pk.ExpireTime ? normalizeResetEpochToIso(pk.expiresAt || pk.expireTime || pk.ExpireTime) : (resetAt || null),
    });
  }
  if (!packages.length && hasParts) {
    if (plan !== null && plan > 0) packages.push({ name: "基础套餐", remaining: plan, total: null, expiresAt: resetAt || null });
    if (addon !== null && addon > 0) packages.push({ name: "加购包", remaining: addon, total: null, expiresAt: root.addonExpireTime ? normalizeResetEpochToIso(root.addonExpireTime) : (resetAt || null) });
    if (reward !== null && reward > 0) packages.push({ name: "赠送/奖励", remaining: reward, total: null, expiresAt: root.rewardExpireTime || root.bonusExpireTime ? normalizeResetEpochToIso(root.rewardExpireTime || root.bonusExpireTime) : (resetAt || null) });
  }
  const credits = {
    remaining,
    total,
    unit: "积分",
    ...(hasParts ? {
      breakdown: {
        ...(plan !== null ? { plan } : {}),
        ...(addon !== null ? { addon } : {}),
        ...(reward !== null ? { reward } : {}),
      },
    } : {}),
  };
  return {
    plan: String(root.packageName || root.planName || root.level || "").trim(),
    credits,
    packages: packages.length ? packages : null,
    resetAt,
  };
}

export function parseWorkBuddyResources(data) {
  if (!data || typeof data !== "object") return null;
  const root = (data.data && typeof data.data === "object") ? data.data : data;
  const arr = Array.isArray(root.Accounts)
    ? root.Accounts
    : Array.isArray(root.accounts)
      ? root.accounts
      : Array.isArray(root.list)
        ? root.list
        : Array.isArray(root.resources)
          ? root.resources
          : Array.isArray(root.Resources)
            ? root.Resources
            : [];
  if (!arr.length) return null;
  let remaining = 0;
  let total = 0;
  let planRem = 0;
  let addonRem = 0;
  let rewardRem = 0;
  let resetAt = "";
  let matched = 0;
  const packages = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const isCycle = item.CycleCapacityRemain !== undefined && item.CycleCapacityRemain !== null && item.CycleCapacityRemain !== "";
    const rem = isCycle
      ? wbNum(item.CycleCapacityRemain)
      : wbNum(item.CapacityRemain ?? item.remain ?? item.remaining);
    if (rem === null) continue;
    matched += 1;
    remaining += rem;
    const cap = isCycle
      ? wbNum(item.CycleCapacitySize ?? item.CapacitySize)
      : wbNum(item.CapacitySize ?? item.total);
    if (cap !== null) total += cap;
    const typeHint = String(item.PackageName || item.ResourceType || item.type || item.name || "").toLowerCase();
    if (/reward|bonus|gift|奖励|赠送/.test(typeHint)) rewardRem += rem;
    else if (/addon|add-on|extra|purchase|加购|补充/.test(typeHint)) addonRem += rem;
    else planRem += rem;
    const itemReset = item.CycleEndTime || item.ExpireTime || item.nextResetTime || "";
    const itemExpIso = itemReset ? normalizeResetEpochToIso(itemReset) : "";
    if (!resetAt && itemExpIso) resetAt = itemExpIso;
    packages.push({
      name: String(item.PackageName || item.name || item.ResourceType || "积分包").trim(),
      remaining: rem,
      total: cap,
      expiresAt: itemExpIso || null,
    });
  }
  if (!matched) return null;
  return {
    plan: "WorkBuddy",
    credits: {
      remaining,
      total: total > 0 ? total : null,
      unit: "积分",
      breakdown: { plan: planRem, addon: addonRem, reward: rewardRem },
    },
    packages: packages.length ? packages : null,
    resetAt,
  };
}

export async function fetchWorkBuddyCredits(token, { region = "cn", baseUrl = "", fetchImpl = fetch } = {}) {
  const cleanTok = String(token || "").trim();
  if (!cleanTok) return { ok: false, error: "缺少 WorkBuddy 登录凭证" };
  const isIntl = region === "intl" || /workbuddy\.ai/i.test(String(baseUrl || ""));
  const endpoint = String(baseUrl || "").trim().replace(/\/+$/, "") || (isIntl ? WORKBUDDY_ENDPOINTS.intl : WORKBUDDY_ENDPOINTS.cn);
  const url = isIntl
    ? `${endpoint}/v2/billing/meter/get-user-resource`
    : `${endpoint}/billing/meter/get-user-resource-summary`;
  const reqBody = isIntl
    ? { PageNumber: 1, PageSize: 100, ProductCode: "p_tcaca", Status: [0, 3] }
    : {};
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cleanTok}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: "登录态已过期或无权限（HTTP " + res.status + "），请重新粘贴 WorkBuddy Access Token" };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    const parsed = isIntl ? parseWorkBuddyResources(data) : parseWorkBuddySummary(data);
    if (!parsed) return { ok: false, error: "接口已连通，但未解析出积分字段" };
    return { ok: true, region: isIntl ? "intl" : "cn", ...parsed };
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 80) };
  }
}

export async function fetchQuota(provider, account, fetchImpl = fetch, hooks = undefined) {
  const useUnified = isUnifiedQuotaEngineEnabled();
  const pid = String(provider?.id || "").trim().toLowerCase();
  const prevUnified = useUnified ? defaultQuotaEngine.getCachedRecord(pid, account?.id) : null;
  const meta = PROVIDER_CHANNEL_META[pid] || {};

  // Respect per-provider unofficial channel switch before making any request
  if (useUnified && meta.toggleable && !defaultQuotaEngine.isChannelEnabled(pid)) {
    const disabledRecord = applyErrorTransition(null, "channel_disabled", {
      providerId: pid,
      accountId: account?.id || `${pid}-main`,
      accountLabel: account?.label || "主账号",
      source: "unofficial",
      toolName: meta.toolName || provider?.name || pid,
    });
    defaultQuotaEngine.putRecord(disabledRecord);
    return {
      providerId: provider.id,
      accountId: account.id,
      plan: account.plan || "",
      windows: [],
      balance: null,
      updatedAt: null,
      source: "unofficial",
      status: "disabled",
      errorCode: "channel_disabled",
      note: disabledRecord.statusMessage,
      unifiedRecord: disabledRecord,
    };
  }

  const rawResult = await fetchQuotaCore(provider, account, fetchImpl, hooks);
  if (!useUnified) return rawResult;

  // Redact any accidental credential tokens in error/note strings before persisting or returning
  const safeResult = {
    ...rawResult,
    ...(rawResult.error ? { error: redactSensitiveText(rawResult.error) } : {}),
    ...(rawResult.note ? { note: redactSensitiveText(rawResult.note) } : {}),
  };
  const unifiedRecord = legacySnapshotToUnifiedRecord(provider, account, safeResult, {
    prevRecord: prevUnified,
    channelEnabled: defaultQuotaEngine.isChannelEnabled(pid),
  });
  defaultQuotaEngine.putRecord(unifiedRecord);
  return {
    ...safeResult,
    unifiedRecord,
  };
}

async function fetchQuotaCore(provider, account, fetchImpl = fetch, hooks = undefined) {
  const finalize = (snap) => {
    const enriched = {
      ...snap,
      windows: Array.isArray(snap.windows) ? snap.windows.map((w) => enrichWindowPace(w)) : [],
    };
    recordQuotaHistory(enriched);
    return enriched;
  };
  const base = { providerId: provider.id, accountId: account.id, plan: account.plan || "", windows: [], balance: null, updatedAt: new Date().toISOString() };
  const pid = String(provider.id || "").trim().toLowerCase();
  if (provider.adapter === "gemini_existing") {
    return { ...base, source: "gemini_existing", note: "Gemini 账号与双周期额度见上方主面板" };
  }
  // B3: Unavailable providers never call deprecated APIs and never show guessed numbers
  if (UNAVAILABLE_PROVIDER_IDS.has(pid) || provider.adapter === "unavailable" || provider.adapter === "muse_app") {
    return {
      ...base,
      source: "unavailable",
      status: "unavailable",
      note: "这家查不到额度，cooperation 不显示猜测数字。",
    };
  }
  // B7: Bailian Plan uses official `bl` CLI (never reads ~/.bailian/config.json; pasted Key cannot query quota)
  if (pid === "bailian-plan") {
    const blBin = hooks?.blBin || (process.env.GC_PROVIDERS_DIR ? "" : findCliBinaryInPath("bl"));
    if (!blBin) {
      return {
        ...base,
        source: "official",
        status: "not_installed",
        note: "未安装阿里云百炼 CLI：请执行 npm i -g bailian-cli 并运行 bl auth login --console 后自动读取额度（套餐 API Key 无法查询额度）。",
      };
    }
    const runBl = typeof hooks?.execBl === "function"
      ? hooks.execBl
      : async (args) => execFileAsync(blBin, args, { timeout: 8000, maxBuffer: 512 * 1024 });
    const allWindows = [];
    let detectedPlan = "";
    let sawEmpty = false;
    let sawAuthExpired = false;
    let sawBroken = false;
    for (const [subcmd, labelHint] of [["coding-plan", "Coding Plan"], ["token-plan", "Token Plan"]]) {
      try {
        const { stdout } = await runBl(["usage", subcmd, "--output", "json"]);
        const parsed = parseBailianUsageOutput(stdout, labelHint);
        if (!parsed) {
          sawBroken = true;
        } else if (parsed.empty) {
          sawEmpty = true;
        } else {
          if (!detectedPlan && parsed.plan) detectedPlan = parsed.plan;
          for (const w of parsed.windows) {
            if (!allWindows.some((x) => x.label === w.label)) allWindows.push(w);
          }
        }
      } catch (err) {
        const msg = String(err?.stderr || err?.message || "");
        if (/expired|unauthorized|not logged in|login|auth|401|403/i.test(msg)) {
          sawAuthExpired = true;
        } else {
          sawBroken = true;
        }
      }
    }
    if (allWindows.length) {
      return finalize({
        ...base,
        plan: base.plan || detectedPlan || "百炼套餐",
        windows: allWindows,
        source: "official",
        note: "阿里云百炼官方 CLI（bl usage）",
      });
    }
    if (sawAuthExpired) {
      return {
        ...base,
        source: "official",
        error: "HTTP 401",
        note: "百炼 CLI 会话已过期，请在终端重新运行 bl auth login --console 后自动恢复。",
      };
    }
    if (sawEmpty) {
      return {
        ...base,
        source: "official",
        status: "not_logged_in",
        note: "当前百炼账号未订阅 Coding Plan / Token Plan（官方未返回该窗口）。",
      };
    }
    return {
      ...base,
      source: "official",
      status: sawBroken ? "channel_invalid" : "not_logged_in",
      ...(sawBroken ? { error: "输出格式变化" } : {}),
      note: sawBroken ? "百炼 CLI 输出格式变化，官方未返回该窗口。" : "请运行 bl auth login --console 登录后自动读取额度。",
    };
  }
  if (pid === "opencode-zen") {
    const auth = hooks?.zenAuth || readOpenCodeZenLocalAuth();
    if (!auth?.token) {
      return {
        ...base,
        source: "unofficial",
        status: "not_logged_in",
        note: "未检测到本机 OpenCode Console 登录态；请先在 OpenCode 登录后刷新。",
      };
    }
    if (!auth.orgId) {
      return {
        ...base,
        source: "unofficial",
        status: "not_logged_in",
        note: "未确定 OpenCode 当前组织（x-org-id）；请在 OpenCode 切换当前组织后重试。",
      };
    }
    const baseUrl = String(provider.baseUrl || "https://opencode.ai").replace(/\/+$/, "");
    try {
      const res = await fetchImpl(`${baseUrl}/console/api/billing/status`, {
        headers: {
          Authorization: `Bearer ${auth.token}`,
          "x-org-id": auth.orgId,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) {
        return {
          ...base,
          source: "unofficial",
          error: `HTTP ${res.status}`,
          note: "登录已过期，去OpenCode重新登录后自动恢复。",
        };
      }
      if (!res.ok) {
        return { ...base, source: "unofficial", error: `HTTP ${res.status}`, note: `OpenCode Zen 余额查询失败 HTTP ${res.status}` };
      }
      const parsed = parseOpenCodeZenBilling(await res.json());
      if (!parsed) {
        return { ...base, source: "unofficial", error: "输出格式变化", note: "OpenCode Zen 接口未返回 balanceMicroCents 字段" };
      }
      return finalize({
        ...base,
        plan: base.plan || parsed.plan,
        balance: parsed.balance,
        source: "unofficial",
        note: "OpenCode Zen 余额（非官方通道，本机只读引用）",
      });
    } catch (e) {
      return { ...base, source: "unofficial", error: String(e?.message || e).slice(0, 80) };
    }
  }
  if (pid === "supergrok") {
    const token = getAccountSecret(account?.authRef) || readSuperGrokLocalToken();
    if (!token) {
      return { ...base, source: "unofficial", status: "not_logged_in", note: "未检测到 ~/.grok/auth.json 本机登录态，请先登录后刷新。" };
    }
    const baseUrl = String(provider.baseUrl || "https://grok.com").replace(/\/+$/, "");
    try {
      const res = await fetchImpl(`${baseUrl}/rest/rate-limits`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) {
        return { ...base, source: "unofficial", error: `HTTP ${res.status}`, note: "SuperGrok 登录已过期，请重新登录后自动恢复。" };
      }
      if (!res.ok) return { ...base, source: "unofficial", error: `HTTP ${res.status}`, note: `SuperGrok 查询失败 HTTP ${res.status}` };
      const parsed = parseSuperGrokQuota(await res.json());
      if (!parsed) return { ...base, source: "unofficial", error: "输出格式变化", note: "SuperGrok 接口未返回周限额字段" };
      return finalize({ ...base, plan: base.plan || parsed.plan, windows: parsed.windows, source: "unofficial", note: "SuperGrok 周池（非官方通道）" });
    } catch (e) {
      return { ...base, source: "unofficial", error: String(e?.message || e).slice(0, 80) };
    }
  }
  if (pid === "xai") {
    const rawKey = getAccountSecret(account?.authRef);
    const explicitTeamId = String(account?.teamId || provider?.teamId || "").trim();
    let teamId = explicitTeamId;
    let mgmtKey = rawKey;
    if (!teamId && rawKey && rawKey.includes(":")) {
      const idx = rawKey.indexOf(":");
      teamId = rawKey.slice(0, idx).trim();
      mgmtKey = rawKey.slice(idx + 1).trim();
    }
    if (!rawKey) {
      return { ...base, source: "official", status: "not_logged_in", note: "配置 xAI Management Key 与 Team ID 可查询团队余额（普通 API Key 钱包余额官方未提供查询）。" };
    }
    if (!teamId) {
      return { ...base, source: "unavailable", status: "unavailable", note: "普通 API Key 钱包余额官方未提供查询；如需查询团队余额，请提供 Team ID 与 Management Key（格式 teamId:managementKey）。" };
    }
    const mgmtBase = String(hooks?.xaiMgmtBase || "https://management-api.x.ai").replace(/\/+$/, "");
    try {
      const res = await fetchImpl(`${mgmtBase}/v1/billing/teams/${encodeURIComponent(teamId)}/prepaid/balance`, {
        headers: { Authorization: `Bearer ${mgmtKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) {
        return { ...base, source: "official", error: `HTTP ${res.status}`, note: "xAI Management Key 无效或无团队账单权限。" };
      }
      if (!res.ok) return { ...base, source: "official", error: `HTTP ${res.status}`, note: `xAI 团队余额查询失败 HTTP ${res.status}` };
      const bal = parseXaiManagementBalance(await res.json());
      if (!bal) return { ...base, source: "official", error: "输出格式变化", note: "xAI Management API 未返回余额字段" };
      return finalize({ ...base, plan: base.plan || "xAI Team", balance: bal, source: "official", note: "xAI 官方 Management API 团队余额" });
    } catch (e) {
      return { ...base, source: "official", error: String(e?.message || e).slice(0, 80) };
    }
  }

  if (provider.adapter === "opencode_go" || pid === "opencode") {
    const vaultKey = getAccountSecret(account.authRef);
    const localHit = vaultKey ? { key: "", path: "" } : readOpenCodeLocalKey({ accountId: account.id });
    const key = vaultKey || localHit.key;
    if (!key) {
      return { ...base, plan: base.plan || "Go", source: "opencode_go", note: "粘贴 OpenCode Go API Key，或在本地执行 opencode auth login 后自动读取 5h / 7天 / 本月窗口" };
    }
    try {
      const r = await fetchOpenCodeGoQuota(key, fetchImpl, provider.baseUrl);
      if (!r.ok) {
        return {
          ...base,
          plan: base.plan || "Go",
          source: "opencode_go",
          error: r.error,
          note: `暂时无法获取额度：${r.error}`,
        };
      }
      return finalize({
        ...base,
        plan: base.plan || "Go",
        source: vaultKey ? "opencode_go" : "opencode_local",
        windows: r.windows,
        note: vaultKey ? "OpenCode Go 官方接口" : `已从 ${localHit.path.replace(homeDir(), "~")} 自动读取`,
      });
    } catch (e) {
      return {
        ...base,
        plan: base.plan || "Go",
        source: "opencode_go",
        error: String(e?.message || e).slice(0, 80),
        note: `暂时无法获取额度：${String(e?.message || e).slice(0, 80)}`,
      };
    }
  }

  if (provider.adapter === "local_auto" || provider.adapter === "manual") {
    if (pid === "workbuddy") {
      const vaultTok = getAccountSecret(account.authRef);
      const localWb = vaultTok ? { token: "", region: "", encrypted: false } : readWorkBuddyLocalAuth();
      const wbToken = vaultTok || localWb.token;
      const explicitBase = String(provider.baseUrl || "").trim();
      const isIntl = /workbuddy\.ai/i.test(explicitBase) || /国际|intl/i.test(String(account.plan || "")) || localWb.region === "intl";
      if (wbToken) {
        const primaryRegion = isIntl ? "intl" : "cn";
        let wbRes = await fetchWorkBuddyCredits(wbToken, { region: primaryRegion, baseUrl: explicitBase, fetchImpl });
        // Auto-retry sibling region when user hasn't pinned an explicit baseUrl
        if (!wbRes.ok && !explicitBase) {
          const siblingRegion = primaryRegion === "intl" ? "cn" : "intl";
          const sibRes = await fetchWorkBuddyCredits(wbToken, { region: siblingRegion, fetchImpl });
          if (sibRes.ok) wbRes = sibRes;
        }
        if (wbRes.ok) {
          const wins = wbRes.credits?.total
            ? [{
                label: "套餐积分",
                usedPercent: clampPct(((wbRes.credits.total - wbRes.credits.remaining) / wbRes.credits.total) * 100),
                resetAt: wbRes.resetAt || "",
                remaining: wbRes.credits.remaining,
                total: wbRes.credits.total,
              }]
            : [];
          return finalize({
            ...base,
            plan: base.plan || wbRes.plan || (wbRes.region === "intl" ? "国际版" : "国内版"),
            windows: wins,
            credits: wbRes.credits,
            ...(Array.isArray(wbRes.packages) && wbRes.packages.length ? { packages: wbRes.packages } : {}),
            ...(Array.isArray(wbRes.freeModels) && wbRes.freeModels.length ? { freeModels: wbRes.freeModels } : {}),
            source: "workbuddy_api",
            note: wbRes.region === "intl" ? "WorkBuddy 国际版计费接口" : "WorkBuddy 国内版计费接口",
          });
        }
        return {
          ...base,
          source: "workbuddy_api",
          error: wbRes.error,
          note: `WorkBuddy 积分查询失败：${wbRes.error}`,
        };
      }
      return {
        ...base,
        source: "unofficial",
        status: "not_logged_in",
        note: localWb.encrypted
          ? "检测到新版 WorkBuddy 本机加密登录态（不解密），请点击账号或 ⋯ → 编辑粘贴 Access Token 兜底（仅存钥匙串）。"
          : "需 WorkBuddy 登录态凭证才能查积分：点击账号或 ⋯ → 编辑粘贴 Access Token（国内/国际版均支持，仅存钥匙串）。",
      };
    }
    if (pid === "anthropic" || pid === "claude") {
      const vaultTok = getAccountSecret(account.authRef);
      const claudeLive = await fetchClaudeOAuthQuota(fetchImpl, { accountId: account.id, tokenOverride: vaultTok });
      if (claudeLive?.windows?.length) {
        return finalize({
          ...base,
          plan: base.plan || "Claude",
          windows: claudeLive.windows,
          source: "claude_local",
          note: claudeLive.note,
        });
      }
      const claudeLocal = probeClaudeLocalQuota();
      if (claudeLocal?.windows?.length) {
        return finalize({
          ...base,
          plan: base.plan || claudeLocal.plan,
          windows: claudeLocal.windows,
          source: "claude_local",
          note: claudeLocal.note,
        });
      }
      if (claudeLive?.authExpired) {
        return {
          ...base,
          plan: base.plan || claudeLocal?.plan || "",
          source: "claude_local",
          error: `HTTP ${claudeLive.httpStatus || 401}`,
          note: "Claude Code 登录态已过期，请在终端执行 claude login 后自动恢复。",
        };
      }
      return {
        ...base,
        plan: base.plan || claudeLocal?.plan || "",
        source: "claude_local",
        status: "not_logged_in",
        note: claudeLocal?.note || "未检测到 Claude Code 有效登录态，请在终端执行 claude login 后自动恢复。",
      };
    }
    if (pid === "github-copilot") {
      const ghRes = await fetchGitHubCopilotQuota(account, fetchImpl);
      if (ghRes.ok) {
        return finalize({
          ...base,
          plan: base.plan || ghRes.plan,
          windows: ghRes.windows,
          ...(ghRes.credits ? { credits: ghRes.credits } : {}),
          source: "unofficial",
          note: ghRes.note,
        });
      }
      return {
        ...base,
        source: "unofficial",
        ...(ghRes.status ? { status: ghRes.status } : {}),
        ...(ghRes.error ? { error: ghRes.error } : {}),
        note: ghRes.note || ghRes.error || "未检测到 GitHub Copilot 登录态",
      };
    }
    if (pid === "cursor") {
      const curRes = await fetchCursorQuota(account, fetchImpl);
      if (curRes.ok) {
        return finalize({
          ...base,
          plan: base.plan || curRes.plan,
          windows: curRes.windows,
          source: "unofficial",
          note: curRes.note,
        });
      }
      return {
        ...base,
        source: "unofficial",
        ...(curRes.status ? { status: curRes.status } : {}),
        ...(curRes.error ? { error: curRes.error } : {}),
        note: curRes.note || curRes.error || "未检测到 Cursor 登录态",
      };
    }
    if (pid === "muse-code") {
      const museBin = hooks?.museBin || (process.env.GC_PROVIDERS_DIR ? "" : findCliBinaryInPath("muse"));
      const r = await runAllowlistedCliQuota({
        bin: museBin,
        argsList: [["usage", "--json"], ["usage"]],
        parser: parseMuseUsageOutput,
        execOverride: hooks?.execMuse,
        notInstalledNote: "未检测到 Muse Code CLI，安装并登录后自动读取额度。",
        notLoggedInNote: "已安装 Muse Code CLI，请先在终端完成登录后刷新。",
        formatChangedNote: "Muse Code CLI 输出格式变化，暂无法解析额度。",
      });
      if (r.ok) {
        return finalize({ ...base, plan: base.plan || r.parsed.plan, windows: r.parsed.windows, source: "official", note: "Muse Code 官方 CLI（muse usage）" });
      }
      return { ...base, source: "official", status: r.status, ...(r.error ? { error: r.error } : {}), note: r.note };
    }
    if (pid === "qoder") {
      const qoderBin = hooks?.qoderBin || (process.env.GC_PROVIDERS_DIR ? "" : findCliBinaryInPath("qoder"));
      const pat = getAccountSecret(account?.authRef);
      if (pat && !hooks?.execQoder) {
        const explicitBase = String(provider.baseUrl || "").trim().replace(/\/+$/, "");
        const bases = explicitBase ? [explicitBase] : ["https://api.qoder.com", "https://api.qoder.cn"];
        for (const b of bases) {
          try {
            const res = await fetchImpl(`${b}/v1/usage`, {
              headers: { Authorization: `Bearer ${pat}`, Accept: "application/json" },
              signal: AbortSignal.timeout(8000),
            });
            if (res.status === 401 || res.status === 403) continue;
            if (!res.ok) continue;
            const parsed = parseQoderUsageInfo(await res.json());
            if (parsed) {
              return finalize({
                ...base,
                plan: base.plan || parsed.plan,
                windows: parsed.windows,
                credits: parsed.credits,
                ...(parsed.packages ? { packages: parsed.packages } : {}),
                source: "official",
                note: "Qoder 官方接口",
              });
            }
          } catch {}
        }
        return { ...base, source: "official", error: "HTTP 401", note: "Qoder PAT 无效或已过期，请更新后重试。" };
      }
      const r = await runAllowlistedCliQuota({
        bin: qoderBin,
        argsList: [["usage", "--json"]],
        parser: (out) => { try { return parseQoderUsageInfo(JSON.parse(out)); } catch { return null; } },
        execOverride: hooks?.execQoder,
        notInstalledNote: "未检测到 Qoder CLI，安装登录或配置 PAT 后自动读取额度。",
        notLoggedInNote: "已安装 Qoder，请先登录或配置 PAT 后刷新。",
        formatChangedNote: "Qoder 输出格式变化，暂无法解析额度。",
      });
      if (r.ok) {
        return finalize({
          ...base,
          plan: base.plan || r.parsed.plan,
          windows: r.parsed.windows,
          credits: r.parsed.credits,
          ...(r.parsed.packages ? { packages: r.parsed.packages } : {}),
          source: "official",
          note: "Qoder 官方 CLI",
        });
      }
      return { ...base, source: "official", status: r.status, ...(r.error ? { error: r.error } : {}), note: r.note };
    }
    if (pid === "amp") {
      const ampBin = hooks?.ampBin || (process.env.GC_PROVIDERS_DIR ? "" : findCliBinaryInPath("amp"));
      const r = await runAllowlistedCliQuota({
        bin: ampBin,
        argsList: [["usage", "--json"], ["usage"]],
        parser: parseAmpUsageOutput,
        execOverride: hooks?.execAmp,
        notInstalledNote: "未检测到 Amp CLI，安装并登录后自动读取积分。",
        notLoggedInNote: "已安装 Amp，请先登录后刷新。",
        formatChangedNote: "Amp CLI 输出格式变化，暂无法解析积分。",
      });
      if (r.ok) {
        return finalize({
          ...base,
          plan: base.plan || r.parsed.plan,
          windows: r.parsed.windows,
          ...(r.parsed.credits ? { credits: r.parsed.credits } : {}),
          source: "official",
          note: "Amp 官方 CLI（amp usage）",
        });
      }
      return { ...base, source: "official", status: r.status, ...(r.error ? { error: r.error } : {}), note: r.note };
    }
    if (pid === "factory-droid") {
      const key = getAccountSecret(account?.authRef) || String(hooks?.factoryKey || "").trim();
      if (!key) {
        return { ...base, source: "official", status: "not_logged_in", note: "请配置 Factory Droid API Key 后自动查询滚动窗口额度。" };
      }
      const baseUrl = String(provider.baseUrl || "https://api.factory.ai").replace(/\/+$/, "");
      try {
        const res = await fetchImpl(`${baseUrl}/api/billing/limits`, {
          headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 401 || res.status === 403) {
          return { ...base, source: "official", error: `HTTP ${res.status}`, note: "Factory Droid 凭据无效或已过期，请重新配置。" };
        }
        if (!res.ok) return { ...base, source: "official", error: `HTTP ${res.status}`, note: `Factory Droid 查询失败 HTTP ${res.status}` };
        const parsed = parseFactoryDroidQuota(await res.json());
        if (!parsed) return { ...base, source: "official", error: "输出格式变化", note: "Factory Droid 接口未返回滚动窗口字段" };
        return finalize({ ...base, plan: base.plan || parsed.plan, windows: parsed.windows, source: "official", note: "Factory Droid 官方计费接口" });
      } catch (e) {
        return { ...base, source: "official", error: String(e?.message || e).slice(0, 80) };
      }
    }
    if (pid === "ollama-cloud") {
      const key = getAccountSecret(account?.authRef);
      if (!key) {
        return { ...base, source: "official", status: "not_logged_in", note: "请配置 Ollama Cloud API Key（本地 Ollama 无额度不建卡）。" };
      }
      const baseUrl = String(provider.baseUrl || "https://ollama.com").replace(/\/+$/, "");
      try {
        const [balRes, usgRes] = await Promise.all([
          fetchImpl(`${baseUrl}/api/balance`, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(8000) }).catch(() => null),
          fetchImpl(`${baseUrl}/api/usage`, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(8000) }).catch(() => null),
        ]);
        if (balRes?.status === 401 || balRes?.status === 403 || usgRes?.status === 401 || usgRes?.status === 403) {
          return { ...base, source: "official", error: "HTTP 401", note: "Ollama Cloud API Key 无效或已过期。" };
        }
        const balJson = balRes?.ok ? await balRes.json().catch(() => null) : null;
        const usgJson = usgRes?.ok ? await usgRes.json().catch(() => null) : null;
        const parsed = parseOllamaCloudQuota(balJson, usgJson);
        if (!parsed) return { ...base, source: "official", error: "输出格式变化", note: "Ollama Cloud 接口未返回余额或用量字段" };
        return finalize({
          ...base,
          plan: base.plan || parsed.plan,
          windows: parsed.windows,
          ...(parsed.balance ? { balance: parsed.balance } : {}),
          source: "official",
          note: "Ollama Cloud 官方接口",
        });
      } catch (e) {
        return { ...base, source: "official", error: String(e?.message || e).slice(0, 80) };
      }
    }
    if (pid === "kiro") {
      const kiroBin = hooks?.kiroBin || (process.env.GC_PROVIDERS_DIR ? "" : findCliBinaryInPath(["kiro-cli", "kiro"]));
      if (!kiroBin) {
        return { ...base, source: "official", status: "not_installed", note: "未检测到 Kiro CLI，安装并执行 kiro-cli login 后自动读取额度。" };
      }
      const runKiro = typeof hooks?.execKiro === "function"
        ? hooks.execKiro
        : async (args) => execFileAsync(kiroBin, args, { timeout: 6000 });
      for (const args of [["usage", "--json"], ["/usage"]]) {
        try {
          const { stdout } = await runKiro(args);
          const parsed = parseKiroUsageOutput(stdout);
          if (parsed) {
            return finalize({
              ...base,
              plan: base.plan || parsed.plan,
              windows: parsed.windows,
              ...(parsed.credits ? { credits: parsed.credits } : {}),
              source: "official",
              note: "Kiro 官方 CLI",
            });
          }
        } catch (err) {
          const msg = String(err?.stderr || err?.message || "");
          if (/not logged in|unauthenticated|login required|401/i.test(msg)) {
            return { ...base, source: "official", status: "not_logged_in", note: "已安装 Kiro，还没登录。去 Kiro 登录后，额度会自动显示。" };
          }
        }
      }
      return { ...base, source: "official", status: "not_logged_in", note: "已安装 Kiro，还没登录。去 Kiro 登录后，额度会自动显示。" };
    }
    if (pid === "windsurf") {
      const ws = hooks?.windsurfCache || readWindsurfCachedPlanInfo();
      if (ws?.windows?.length) {
        return finalize({
          ...base,
          plan: base.plan || ws.plan,
          windows: ws.windows,
          updatedAt: ws.updatedAt || base.updatedAt,
          source: "local_cache",
          note: "只读本机 Windsurf 缓存（无网络请求）",
        });
      }
      return { ...base, source: "local_cache", status: "not_logged_in", note: "未检测到 Windsurf 本机登录缓存，在 Windsurf 登录后自动同步。" };
    }
    if (pid === "command-code") {
      const ccRes = await fetchCommandCodeQuota(provider, account, fetchImpl);
      if (ccRes.ok) {
        return finalize({
          ...base,
          plan: base.plan || ccRes.plan,
          windows: ccRes.windows,
          ...(ccRes.credits ? { credits: ccRes.credits } : {}),
          source: "unofficial",
          note: ccRes.note,
        });
      }
      return {
        ...base,
        source: "unofficial",
        ...(ccRes.status ? { status: ccRes.status } : {}),
        ...(ccRes.error ? { error: ccRes.error } : {}),
        note: ccRes.note || ccRes.error || "未检测到 Command Code 本机登录态，请在终端登录后刷新。",
      };
    }
    return {
      ...base,
      source: "unavailable",
      status: "unavailable",
      note: "这家查不到额度，cooperation 不显示猜测数字。",
    };
  }
  // balance_api (supports official API balance, plan quota APIs, and local Codex CLI/wham quota)
  const codexLive = (pid === "openai" || pid === "codex") ? await fetchCodexWhamQuota(fetchImpl, { accountId: account.id }) : null;
  const codexLocal = (pid === "openai" || pid === "codex") ? probeCodexLocalQuota() : null;
  const effWindows = codexLive?.windows?.length ? codexLive.windows : (codexLocal?.windows?.length ? codexLocal.windows : []);
  const effPlan = base.plan || codexLive?.plan || codexLocal?.plan || "";
  const vaultKey = getAccountSecret(account.authRef);
  const kimiLocal = (!vaultKey && pid === "kimi-code") ? readKimiCodeLocalToken() : { token: "", path: "" };
  const key = vaultKey || kimiLocal.token;
  if (!key) {
    if (codexLive?.windows?.length) {
      return finalize({ ...base, plan: effPlan, source: "codex_local", windows: codexLive.windows, note: codexLive.note });
    }
    if (codexLocal?.windows?.length) {
      return finalize({ ...base, plan: effPlan, source: "codex_local", windows: codexLocal.windows, note: codexLocal.note });
    }
    if (codexLive?.authExpired) {
      return { ...base, plan: effPlan, source: "codex_local", error: `HTTP ${codexLive.httpStatus || 401}`, note: "Codex 登录态已过期，请在终端执行 codex login 后自动恢复。" };
    }
    if (codexLocal) {
      return { ...base, plan: effPlan, source: "codex_local", windows: [], note: codexLocal.note };
    }
    return { ...base, source: "balance_api", status: "not_logged_in", note: "请配置官方 API Key 以查询余额或套餐窗口。" };
  }
  const url = balanceUrl(provider, key);
  try {
    let res = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
    if (!res.ok && (pid === "zhipu" || pid === "zai") && (res.status === 401 || res.status === 403 || res.status === 404)) {
      const primaryBase = pid === "zhipu" ? "https://open.bigmodel.cn" : "https://api.z.ai";
      const siblingBase = pid === "zhipu" ? "https://api.z.ai" : "https://open.bigmodel.cn";
      const tries = [
        [`${primaryBase}/api/monitor/usage/quota/limit`, key],
        [`${siblingBase}/api/monitor/usage/quota/limit`, `Bearer ${key}`],
        [`${siblingBase}/api/monitor/usage/quota/limit`, key],
      ];
      for (const [tryUrl, authVal] of tries) {
        const tryRes = await fetchImpl(tryUrl, {
          headers: { Authorization: authVal, Accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        }).catch(() => null);
        if (tryRes && tryRes.ok) { res = tryRes; break; }
      }
    }
    if (!res.ok && pid === "moonshot" && (res.status === 401 || res.status === 403)) {
      const altBase = String(provider.baseUrl || "").includes("moonshot.ai") ? "https://api.moonshot.cn" : "https://api.moonshot.ai";
      const altRes = await fetchImpl(`${altBase}/v1/users/me/balance`, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      if (altRes && altRes.ok) res = altRes;
    }
    if (!res.ok && pid === "minimax" && (res.status === 401 || res.status === 403 || res.status === 404)) {
      const mmBases = [
        "https://api.minimaxi.com",
        "https://api.minimax.io",
        "https://api.minimax.cn",
      ].filter((b) => !url.startsWith(b));
      const mmPaths = key.startsWith("sk-cp-")
        ? ["/v1/api/openplatform/coding_plan/remains", "/v1/token_plan/remains"]
        : ["/v1/api/openplatform/coding_plan/remains", "/account/query_balance"];
      outer: for (const mb of [String(provider.baseUrl || "https://api.minimax.cn").replace(/\/+$/, ""), ...mmBases]) {
        for (const mp of mmPaths) {
          const candidateUrl = `${mb}${mp}`;
          if (candidateUrl === url) continue;
          const tryRes = await fetchImpl(candidateUrl, {
            headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          }).catch(() => null);
          if (tryRes && tryRes.ok) { res = tryRes; break outer; }
        }
      }
    }
    if (!res.ok && pid === "openrouter") {
      const orBase = String(provider.baseUrl || "https://openrouter.ai/api").replace(/\/+$/, "");
      const altOrUrl = url.endsWith("/v1/credits") ? `${orBase}/v1/key` : `${orBase}/v1/credits`;
      const altOrRes = await fetchImpl(altOrUrl, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      if (altOrRes && altOrRes.ok) res = altOrRes;
    }
    if (!res.ok) return { ...base, plan: effPlan, windows: effWindows.map((w) => enrichWindowPace(w)), source: effWindows.length ? "codex_local" : "balance_api", error: `HTTP ${res.status}`, note: `查询失败 HTTP ${res.status}` };
    let data = await res.json();
    if (pid === "openrouter" && parseBalance("openrouter", data).raw) {
      const orBase = String(provider.baseUrl || "https://openrouter.ai/api").replace(/\/+$/, "");
      const fallbackOrUrl = `${orBase}/v1/key`;
      const fbRes = await fetchImpl(fallbackOrUrl, {
        headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      if (fbRes && fbRes.ok) {
        const fbData = await fbRes.json().catch(() => null);
        if (fbData && !parseBalance("openrouter", fbData).raw) data = fbData;
      }
    }
    // Plan-window providers (GLM Coding Plan / Z.ai / Kimi Code / MiniMax Token Plan)
    if (pid === "zhipu" || pid === "zai") {
      const zPlan = parseZhipuPlanQuota(data);
      if (zPlan) return finalize({ ...base, plan: effPlan || zPlan.plan, windows: zPlan.windows, source: "balance_api", note: pid === "zai" ? "Z.ai 官方套餐接口" : "智谱 GLM 官方套餐接口" });
      const siblingBase = pid === "zhipu" ? "https://api.z.ai" : "https://open.bigmodel.cn";
      if (!String(provider.baseUrl || "").includes(siblingBase.replace("https://", ""))) {
        try {
          const sibRes = await fetchImpl(`${siblingBase}/api/monitor/usage/quota/limit`, {
            headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          });
          if (sibRes.ok) {
            const sibData = await sibRes.json();
            const sibPlan = parseZhipuPlanQuota(sibData);
            if (sibPlan) {
              return finalize({
                ...base,
                plan: effPlan || sibPlan.plan,
                windows: sibPlan.windows,
                source: "balance_api",
                note: siblingBase.includes("z.ai") ? "Z.ai 官方套餐接口" : "智谱 GLM 官方套餐接口",
              });
            }
          }
        } catch {}
      }
    }
    if (pid === "kimi-code") {
      const kPlan = parseKimiCodeQuota(data);
      if (kPlan) return finalize({ ...base, plan: effPlan || kPlan.plan, windows: kPlan.windows, source: "balance_api", note: (kimiLocal.token ? "Kimi Code 本机官方登录" : "Kimi Code 官方窗口接口") + "（仅 5h 窗口，月池官方未提供查询）" });
    }
    if (pid === "minimax") {
      const mPlan = parseMiniMaxPlanQuota(data);
      if (mPlan) return finalize({ ...base, plan: effPlan || mPlan.plan, windows: mPlan.windows, source: "balance_api", note: "MiniMax Token Plan 官方接口" });
    }
    const bal = parseBalance(pid, data);
    const note = bal.raw
      ? (effWindows.length
          ? `${codexLocal?.note || ""} · Key 有效`
          : (pid === "zhipu" || pid === "zai")
            ? "Key 可用（仅 Coding Plan 订阅可查窗口额度，按量余额无公开接口）"
            : "这家查不到额度，cooperation 不显示猜测数字。")
      : "官方余额接口";
    return finalize({ ...base, plan: effPlan, windows: effWindows, source: effWindows.length ? "codex_local" : "balance_api", balance: bal, note });
  } catch (e) {
    return { ...base, plan: effPlan, windows: effWindows.map((w) => enrichWindowPace(w)), source: effWindows.length ? "codex_local" : "balance_api", error: String(e?.message || e).slice(0, 80), note: `查询失败：${String(e?.message || e).slice(0, 80)}` };
  }
}
function balanceUrl(p, key = "") {
  const b = (p.baseUrl || "").replace(/\/+$/, "");
  if (p.id === "deepseek") return `${b}/user/balance`;
  if (p.id === "moonshot") return `${b}/v1/users/me/balance`;
  if (p.id === "kimi-code") return `${b}/usages`;
  if (p.id === "zhipu" || p.id === "zai") return `${b}/api/monitor/usage/quota/limit`;
  if (p.id === "minimax") return key.startsWith("sk-cp-") ? `${b}/v1/token_plan/remains` : `${b}/account/query_balance`;
  if (p.id === "openrouter") return `${b}/v1/credits`;
  return `${b}/v1/models`; // connectivity check for OpenAI / xAI / custom
}
function parseBalance(id, data) {
  if (id === "deepseek" && Array.isArray(data?.balance_infos)) {
    const i = data.balance_infos[0] || {};
    return { amount: i.total_balance ?? null, currency: i.currency || "CNY" };
  }
  if (id === "moonshot" && data?.data) return { amount: data.data.available_balance ?? null, currency: "CNY" };
  if (id === "minimax" && data) {
    const amt = data.total_balance ?? data.data?.total_balance ?? data.available_balance ?? null;
    if (amt !== null && amt !== undefined) return { amount: amt, currency: "CNY" };
  }
  if (id === "openrouter" && data?.data) {
    if (data.data.total_credits !== undefined && data.data.total_credits !== null) {
      const total = Number(data.data.total_credits ?? 0);
      const used = Number(data.data.total_usage ?? 0);
      if (Number.isFinite(total)) return { amount: (Math.max(0, total - used)).toFixed(2), currency: "USD" };
    }
    if (data.data.limit_remaining !== undefined && data.data.limit_remaining !== null) {
      const rem = Number(data.data.limit_remaining);
      if (Number.isFinite(rem)) return { amount: Math.max(0, rem).toFixed(2), currency: "USD" };
    }
    if (data.data.limit !== undefined && data.data.limit !== null) {
      const lim = Number(data.data.limit);
      const used = Number(data.data.usage ?? 0);
      if (Number.isFinite(lim)) return { amount: Math.max(0, lim - used).toFixed(2), currency: "USD" };
    }
  }
  return { amount: null, currency: "", raw: "接口可达，该厂商无公开余额字段" };
}
