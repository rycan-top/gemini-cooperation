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
  { id: "openai", name: "GPT / Codex", adapter: "balance_api", baseUrl: "https://api.openai.com" },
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

export const EXTRA_DETECTABLE_PROVIDERS = [
  { id: "cursor", name: "Cursor", adapter: "manual", baseUrl: "" },
  { id: "windsurf", name: "Windsurf", adapter: "manual", baseUrl: "" },
  { id: "trae", name: "Trae", adapter: "manual", baseUrl: "" },
  { id: "kiro", name: "Kiro", adapter: "manual", baseUrl: "" },
  { id: "opencode", name: "OpenCode", adapter: "manual", baseUrl: "" },
];

function pathExists(p) {
  try { return Boolean(p) && fs.existsSync(p); } catch { return false; }
}

function findCliBinaryInPath(binName, { platform = process.platform, env = process.env, home = homeDir() } = {}) {
  const delim = platform === "win32" ? ";" : ":";
  const pathDirs = String(env?.PATH || env?.Path || "").split(delim).filter(Boolean);
  const extraDirs = platform === "win32"
    ? [
        path.join(home, ".local", "bin"),
        env?.APPDATA ? path.join(env.APPDATA, "npm") : path.join(home, "AppData", "Roaming", "npm"),
        env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links"),
      ]
    : [
        path.join(home, ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ];
  if (platform !== "win32") {
    try {
      const nvmRoot = path.join(home, ".nvm", "versions", "node");
      if (fs.existsSync(nvmRoot)) {
        for (const ver of fs.readdirSync(nvmRoot)) {
          extraDirs.push(path.join(nvmRoot, ver, "bin"));
        }
      }
    } catch {}
  }
  const names = platform === "win32" ? [`${binName}.cmd`, `${binName}.exe`, binName] : [binName];
  for (const dir of [...pathDirs, ...extraDirs]) {
    for (const n of names) {
      const cand = path.join(dir, n);
      if (pathExists(cand)) return cand;
    }
  }
  return "";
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

export function scanInstalledProviders({ homeOverride = "", appsDirOverride = "", skipEnv = false, platformOverride = "", envOverride = null } = {}) {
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
  const cliHit = (bin) => Boolean(findCliBinaryInPath(bin, { platform, env, home }));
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
      adapter: "manual",
      baseUrl: "https://api.anthropic.com",
      quotaMode: "本地配置/对话检测 + 校准",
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
      id: "muse",
      name: "Muse",
      adapter: "muse_app",
      baseUrl: "",
      quotaMode: isWin ? "手动校准" : "Muse.app 无感同步",
      checks: isHermetic ? [] : (isWin
        ? [["Muse", pathExists(winAppPath("Muse", "Muse.exe")) || pathExists(path.join(appData, "Muse"))]]
        : [
            ["Muse.app", pathExists(appPath("Muse.app"))],
            ["Application Support/Muse", pathExists(path.join(home, "Library", "Application Support", "Muse"))],
          ]),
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
      quotaMode: "Key 连通性 + 校准",
      checks: isHermetic ? [] : [
        ["~/.zhipu", pathExists(path.join(home, ".zhipu")) || pathExists(path.join(home, ".glm"))],
        ["ZHIPU_API_KEY", Boolean(env.ZHIPU_API_KEY || env.BIGMODEL_API_KEY || env.GLM_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("zhipu"))],
      ],
    },
    {
      id: "xai",
      name: "Grok",
      adapter: "balance_api",
      baseUrl: "https://api.x.ai",
      quotaMode: "Key 连通性 + 校准",
      checks: isHermetic ? [] : [
        ["~/.xai", pathExists(path.join(home, ".xai")) || pathExists(path.join(home, ".grok"))],
        ["XAI_API_KEY", Boolean(env.XAI_API_KEY)],
        ["已配 Key", Boolean(keyMap.get("xai"))],
      ],
    },
    {
      id: "cursor",
      name: "Cursor",
      adapter: "manual",
      baseUrl: "",
      quotaMode: "本机检测 + 订阅校准",
      extra: true,
      checks: isHermetic ? [] : [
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
      adapter: "manual",
      baseUrl: "",
      quotaMode: "本机检测 + 订阅校准",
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
      adapter: "manual",
      baseUrl: "",
      quotaMode: "本机检测 + 订阅校准",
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
      adapter: "manual",
      baseUrl: "",
      quotaMode: "本机检测 + 订阅校准",
      extra: true,
      checks: isHermetic ? [] : [
        ...(isWin
          ? [["Kiro.exe", pathExists(winAppPath("Kiro", "Kiro.exe")) || pathExists(path.join(appData, "Kiro"))]]
          : [["Kiro.app", pathExists(appPath("Kiro.app"))]]),
        ["~/.kiro", pathExists(path.join(home, ".kiro"))],
      ],
    },
    {
      id: "opencode",
      name: "OpenCode",
      adapter: "manual",
      baseUrl: "",
      quotaMode: "本机检测 + 校准",
      extra: true,
      checks: isHermetic ? [] : [
        ["~/.opencode", pathExists(path.join(home, ".opencode")) || pathExists(path.join(home, ".config", "opencode"))],
        ["opencode CLI", cliHit("opencode")],
      ],
    },
  ];

  return specs.map((s) => {
    const sources = checkAny(s.checks);
    return {
      id: s.id,
      name: s.name,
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
    : `已检测到本机 ~/.codex 登录（${planLabel}${email ? ` · ${email}` : ""}），暂无最近会话限额记录；使用 Codex 对话一次后自动读取 5h / 周限额，或可在下方手动校准`;

  return {
    plan: planLabel,
    email,
    windows,
    syncedAt,
    note,
  };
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
    notes.push("已检测到本机 ~/.claude 配置（Claude Code 订阅百分比不落盘明文，可在下方手动校准）");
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
    if (provider.id === "anthropic" || provider.id === "claude") {
      const claudeLocal = probeClaudeLocalQuota();
      if (claudeLocal) {
        if (claudeLocal.windows.length && !calWins.length) {
          return {
            ...base,
            plan: base.plan || claudeLocal.plan,
            windows: claudeLocal.windows,
            source: "claude_local",
            note: claudeLocal.note,
          };
        }
        if (calWins.length) {
          return {
            ...base,
            plan: base.plan || claudeLocal.plan,
            windows: calWins,
            source: "manual_sync",
            note: `${calNote} · ${claudeLocal.note}`,
          };
        }
        return {
          ...base,
          plan: base.plan || claudeLocal.plan,
          source: "claude_local",
          note: claudeLocal.note,
        };
      }
    }
    if (!calWins.length) {
      const scanned = scanInstalledProviders().find((x) => x.id === provider.id);
      if (scanned?.detected) {
        return {
          ...base,
          source: "local_detected",
          note: `已检测到本机配置（${scanned.sources.slice(0, 2).join(" / ")}）；该工具未开放本地明文余量，可在下方校准一次订阅额度`,
        };
      }
      return { ...base, source: "manual", note: "无官方额度接口：在卡片底部校准一次（支持主窗口 + 可选第二周期双池）" };
    }
    return { ...base, source: "manual_sync", windows: calWins, note: calNote };
  }
  // balance_api (supports BOTH official API balance, local Codex CLI quota, AND subscription calibration windows)
  const codexLocal = (provider.id === "openai" || provider.id === "codex") ? probeCodexLocalQuota() : null;
  const calSyncedMs = account.calibration?.syncedAt ? Date.parse(account.calibration.syncedAt) : 0;
  const codexSyncedMs = codexLocal?.syncedAt ? Date.parse(codexLocal.syncedAt) : 0;
  const preferCodexWindows = Boolean(codexLocal?.windows?.length && (!calWins.length || codexSyncedMs > calSyncedMs));
  const effWindows = preferCodexWindows ? codexLocal.windows : calWins;
  const effPlan = base.plan || codexLocal?.plan || "";
  const key = getAccountSecret(account.authRef);
  if (!key) {
    if (preferCodexWindows) {
      return { ...base, plan: effPlan, source: "codex_local", windows: effWindows, note: codexLocal.note };
    }
    if (calWins.length) {
      const note = codexLocal?.note ? `${calNote} · ${codexLocal.note}` : `${calNote}（如需同步 API 余额，也可在下方填独立 Key）`;
      return { ...base, plan: effPlan, source: "manual_sync", windows: calWins, note };
    }
    if (codexLocal) {
      return { ...base, plan: effPlan, source: "codex_local", windows: [], note: codexLocal.note };
    }
    return { ...base, source: "balance_api", note: "可填独立 API Key 查余额，或在下方手动校准订阅额度（主周期/双池）" };
  }
  const url = balanceUrl(provider);
  try {
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ...base, plan: effPlan, windows: effWindows, source: preferCodexWindows ? "codex_local" : "balance_api", note: `查询失败 HTTP ${res.status}` };
    const data = await res.json();
    const bal = parseBalance(provider.id, data);
    const note = bal.raw
      ? (preferCodexWindows ? `${codexLocal.note} · Key 有效` : (calWins.length ? `${calNote} · Key 有效` : "Key 可用；该厂商无公开余额接口，可在下方校准订阅额度"))
      : (calWins.length ? `官方余额接口 · ${calNote}` : "官方余额接口");
    return { ...base, plan: effPlan, windows: effWindows, source: preferCodexWindows ? "codex_local" : "balance_api", balance: bal, note };
  } catch (e) {
    return { ...base, plan: effPlan, windows: effWindows, source: preferCodexWindows ? "codex_local" : "balance_api", note: `查询失败：${String(e?.message || e).slice(0, 80)}` };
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
