import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { getSetting, setSetting } from "./db.js";
import {
  loadProvidersConfig,
  saveProvidersConfig,
  scanInstalledProviders,
  detectLocalProviderPlan,
  setAccountSecret,
  hasAccountSecret,
  fetchQuota,
  bindCliAuthSlot,
} from "./providers.js";

export const DISCOVERY_CONSENT_KEY = "providers_account_discovery_consent";
export const DISCOVERY_IGNORED_KEY = "providers_account_discovery_ignored";

export function computeAccountFingerprint(providerId, slotRef, identityLabel) {
  const norm = `${String(providerId || "").trim().toLowerCase()}|${String(slotRef || "").trim()}|${String(identityLabel || "").trim().toLowerCase()}`;
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

export function getDiscoverySettings({ getSettingFn = getSetting } = {}) {
  const rawConsent = String(getSettingFn(DISCOVERY_CONSENT_KEY, "") || "").trim().toLowerCase();
  // Default ON: auto-discover local signed-in accounts out of the box; user can turn off in Settings.
  const consent = rawConsent === "disabled" ? false : true;
  let ignoredFingerprints = [];
  try {
    const parsed = JSON.parse(String(getSettingFn(DISCOVERY_IGNORED_KEY, "[]") || "[]"));
    if (Array.isArray(parsed)) {
      ignoredFingerprints = [...new Set(parsed.map((x) => String(x || "").trim()).filter(Boolean))];
    }
  } catch {
    ignoredFingerprints = [];
  }
  return {
    consent,
    enabled: consent === true,
    needsConsent: false,
    ignoredFingerprints,
  };
}

export function updateDiscoverySettings(
  { enabled = undefined, ignoreFingerprint = "", ignoreFingerprints = null, resetIgnored = false } = {},
  { getSettingFn = getSetting, setSettingFn = setSetting } = {},
) {
  const cur = getDiscoverySettings({ getSettingFn });
  if (enabled === true) {
    setSettingFn(DISCOVERY_CONSENT_KEY, "enabled");
  } else if (enabled === false) {
    setSettingFn(DISCOVERY_CONSENT_KEY, "disabled");
  }
  let nextIgnored = cur.ignoredFingerprints.slice();
  if (resetIgnored) {
    nextIgnored = [];
  }
  if (ignoreFingerprint) {
    const fp = String(ignoreFingerprint).trim();
    if (fp && !nextIgnored.includes(fp)) nextIgnored.push(fp);
  }
  if (Array.isArray(ignoreFingerprints)) {
    for (const raw of ignoreFingerprints) {
      const fp = String(raw || "").trim();
      if (fp && !nextIgnored.includes(fp)) nextIgnored.push(fp);
    }
  }
  if (resetIgnored || ignoreFingerprint || Array.isArray(ignoreFingerprints)) {
    setSettingFn(DISCOVERY_IGNORED_KEY, JSON.stringify(nextIgnored.slice(0, 200)));
  }
  return getDiscoverySettings({ getSettingFn });
}

function decodeJwtPayloadUnsafe(jwtStr) {
  try {
    const parts = String(jwtStr || "").split(".");
    if (parts.length < 2) return null;
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function safeReadJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readClaudeKeychainMeta(allowKeychain) {
  if (!allowKeychain || process.platform !== "darwin") return null;
  try {
    const raw = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    const parsed = JSON.parse(raw);
    const oauth = parsed?.claudeAiOauth || parsed?.oauth || null;
    if (!oauth || typeof oauth !== "object") return null;
    // Whitelist metadata ONLY — never return accessToken / refreshToken!
    return {
      hasToken: Boolean(oauth.accessToken || oauth.refreshToken),
      hasRefresh: Boolean(oauth.refreshToken),
      subscriptionType: String(oauth.subscriptionType || "").trim(),
      rateLimitTier: String(oauth.rateLimitTier || "").trim(),
      expiresAt: Number(oauth.expiresAt || 0) || 0,
      email: String(oauth.email || parsed?.email || "").trim(),
    };
  } catch {
    return null;
  }
}

function formatClaudePlan(subType, rateTier) {
  const s = String(subType || "").trim().toLowerCase();
  const r = String(rateTier || "").trim().toLowerCase();
  if (s.includes("max") || r.includes("max")) {
    if (r.includes("20x")) return "Max 20x";
    if (r.includes("5x")) return "Max 5x";
    return "Max";
  }
  if (s.includes("pro") || r.includes("pro")) return "Pro";
  if (s.includes("team") || r.includes("team")) return "Team";
  if (s.includes("enterprise")) return "Enterprise";
  return "";
}

function inferProviderFromBaseUrl(baseUrl) {
  const u = String(baseUrl || "").trim().toLowerCase();
  if (!u) return null;
  if (u.includes("deepseek.com")) return { id: "deepseek", name: "DeepSeek", adapter: "balance_api", baseUrl: "https://api.deepseek.com" };
  if (u.includes("moonshot.cn") || u.includes("moonshot.ai") || u.includes("kimi.com")) {
    return { id: "moonshot", name: "Kimi / Moonshot", adapter: "balance_api", baseUrl: "https://api.moonshot.cn" };
  }
  if (u.includes("api.z.ai") || u.includes("//z.ai")) return { id: "zai", name: "Z.ai", adapter: "balance_api", baseUrl: "https://api.z.ai" };
  if (u.includes("bigmodel.cn") || u.includes("zhipu")) return { id: "zhipu", name: "智谱 GLM", adapter: "balance_api", baseUrl: "https://open.bigmodel.cn" };
  if (u.includes("minimax") || u.includes("minimaxi")) return { id: "minimax", name: "MiniMax", adapter: "balance_api", baseUrl: "https://api.minimax.cn" };
  if (u.includes("openrouter.ai")) return { id: "openrouter", name: "OpenRouter", adapter: "balance_api", baseUrl: "https://openrouter.ai/api" };
  if (u.includes("siliconflow")) return { id: "siliconflow", name: "硅基流动", adapter: "balance_api", baseUrl: "https://api.siliconflow.cn" };
  if (u.includes("coding.dashscope")) return { id: "bailian-plan", name: "Bailian Plan", adapter: "balance_api", baseUrl: "https://coding.dashscope.aliyuncs.com" };
  if (u.includes("dashscope")) return { id: "qwen", name: "通义千问", adapter: "balance_api", baseUrl: "https://dashscope.aliyuncs.com" };
  if (u.includes("x.ai")) return { id: "xai", name: "Grok", adapter: "balance_api", baseUrl: "https://api.x.ai" };
  if (u.includes("opencode.ai")) return { id: "opencode", name: "OpenCode Go", adapter: "opencode_go", baseUrl: "https://opencode.ai" };
  if (u.includes("anthropic.com")) return { id: "anthropic", name: "Claude", adapter: "local_auto", baseUrl: "https://api.anthropic.com" };
  if (u.includes("openai.com")) return { id: "openai", name: "GPT", adapter: "manual", baseUrl: "https://api.openai.com" };
  return null;
}

/**
 * Pure read-only local account discovery.
 * Strictly gated by user consent; never returns any token/secret string.
 */
export function discoverLocalAccounts({
  homeOverride = "",
  envOverride = null,
  config = null,
  installedItems = null,
  consentOverride = undefined,
  ignoredOverride = null,
  allowKeychain = undefined,
  nowMs = Date.now(),
  getSettingFn = getSetting,
} = {}) {
  const settings = getDiscoverySettings({ getSettingFn });
  const consent = consentOverride !== undefined ? consentOverride : settings.consent;
  const enabled = consent === true;
  const needsConsent = consent === null;
  const ignoredSet = new Set(Array.isArray(ignoredOverride) ? ignoredOverride : settings.ignoredFingerprints);

  if (!enabled) {
    return {
      ok: true,
      enabled: false,
      needsConsent,
      reason: needsConsent
        ? "尚未开启自动发现，请先确认允许读取本机工具登录信息"
        : "已在设置中关闭自动发现已登录账号",
      candidates: [],
      alreadyAddedCount: 0,
      ignoredCount: ignoredSet.size,
      notLoggedInTools: [],
      scannedAt: new Date(nowMs).toISOString(),
    };
  }

  const h = homeOverride || os.homedir();
  const env = envOverride || process.env;
  const useKeychain = allowKeychain !== undefined ? Boolean(allowKeychain) : (!homeOverride && !process.env.GC_PROVIDERS_DIR);
  const cfg = config || loadProvidersConfig();
  const installed = Array.isArray(installedItems)
    ? installedItems
    : scanInstalledProviders({ homeOverride: h, envOverride: env });
  const installedMap = new Map(installed.map((x) => [x.id, x]));

  const rawCandidates = [];

  // 1) Codex / ChatGPT CLI (~/.codex/auth.json)
  {
    const codexDir = env?.CODEX_HOME || path.join(h, ".codex");
    const authPath = path.join(codexDir, "auth.json");
    const raw = safeReadJson(authPath);
    const hasOAuth = Boolean(raw?.tokens?.access_token || raw?.tokens?.id_token || raw?.tokens?.refresh_token);
    if (hasOAuth) {
      const idPayload = decodeJwtPayloadUnsafe(raw?.tokens?.id_token) || decodeJwtPayloadUnsafe(raw?.tokens?.access_token) || {};
      const email = String(
        idPayload?.email ||
        idPayload?.["https://api.openai.com/profile"]?.email ||
        "",
      ).trim();
      const authClaim = idPayload?.["https://api.openai.com/auth"] || {};
      const planRaw = String(authClaim?.chatgpt_plan_type || "").trim();
      const planDet = detectLocalProviderPlan("openai", { codexDir, home: h, env });
      const plan = planDet?.plan || (planRaw ? `Codex ${planRaw}` : "Codex");
      const accPayload = decodeJwtPayloadUnsafe(raw?.tokens?.access_token) || {};
      const expMs = Number(accPayload?.exp || idPayload?.exp || 0) * 1000;
      const isExpired = expMs > 0 && expMs < nowMs && !raw?.tokens?.refresh_token;
      const slotRef = "~/.codex/auth.json";
      const identityLabel = email || "Codex 本机登录";
      rawCandidates.push({
        candidateId: computeAccountFingerprint("openai", slotRef, identityLabel),
        providerId: "openai",
        providerName: "GPT",
        sourceTool: "Codex CLI",
        identityLabel,
        plan,
        authKind: "cli_slot",
        slotRef,
        status: isExpired ? "expired" : "ok",
        statusNote: isExpired
          ? "登录已过期，请在终端运行 codex login 重新登录后点扫描"
          : "来自本机 ~/.codex/auth.json，确认后直接读取 5h / 周限额",
      });
    }
  }

  // 2) Claude Code (multi-config dirs ~/.claude*, ~/.config/claude, CLAUDE_CONFIG_DIR + Keychain + settings.json proxy)
  {
    const claudeDirs = [];
    const addClaudeDir = (d) => {
      const clean = String(d || "").trim();
      if (clean && !claudeDirs.includes(clean)) claudeDirs.push(clean);
    };
    if (env?.CLAUDE_CONFIG_DIR) addClaudeDir(env.CLAUDE_CONFIG_DIR);
    addClaudeDir(path.join(h, ".claude"));
    addClaudeDir(path.join(h, ".config", "claude"));
    try {
      for (const ent of fs.readdirSync(h, { withFileTypes: true })) {
        if (ent.isDirectory() && /^\.claude[-_.].+/.test(ent.name)) {
          addClaudeDir(path.join(h, ent.name));
        }
      }
    } catch {}
    const claudeJson = safeReadJson(path.join(h, ".claude.json"));
    let matchedAnyDirCred = false;
    for (const claudeDir of claudeDirs) {
      const credPath = path.join(claudeDir, ".credentials.json");
      const settingsPath = path.join(claudeDir, "settings.json");
      const credJson = safeReadJson(credPath);
      const settingsJson = safeReadJson(settingsPath);
      const oauth = credJson?.claudeAiOauth || credJson?.oauth || null;
      const baseUrl = String(settingsJson?.env?.ANTHROPIC_BASE_URL || "").trim();
      const isProxy = Boolean(baseUrl && !/anthropic\.com/i.test(baseUrl));
      if (oauth?.accessToken || oauth?.refreshToken) {
        matchedAnyDirCred = true;
        const email = String(claudeJson?.oauthAccount?.emailAddress || oauth?.email || "").trim();
        const plan = formatClaudePlan(oauth?.subscriptionType || "", oauth?.rateLimitTier || "") || "Claude OAuth";
        const expiresAt = Number(oauth?.expiresAt || 0);
        const isExpired = expiresAt > 0 && expiresAt < nowMs && !oauth?.refreshToken;
        const slotRef = credPath.replace(h, "~");
        const identityLabel = email || "Claude Code 本机登录";
        let proxyHost = "";
        if (isProxy) {
          try { proxyHost = new URL(baseUrl).host; } catch { proxyHost = baseUrl; }
        }
        rawCandidates.push({
          candidateId: computeAccountFingerprint("anthropic", slotRef, identityLabel),
          providerId: "anthropic",
          providerName: "Claude",
          sourceTool: "Claude Code",
          identityLabel,
          plan: isProxy ? `代理 (${proxyHost})` : plan,
          authKind: "cli_slot",
          slotRef,
          status: isExpired ? "expired" : (isProxy ? "proxy" : "ok"),
          statusNote: isExpired
            ? "登录已过期，去Claude Code重新登录后自动恢复。"
            : isProxy
              ? `当前 ${settingsPath.replace(h, "~")} 指向代理 ${proxyHost}（非 Anthropic 官方订阅），可从「导入配置」接入对应 Key 查余额`
              : "发现你已登录 Claude Code，显示它的额度？登录只在本机使用，不上传。",
        });
      } else if (isProxy) {
        let proxyHost = baseUrl;
        try { proxyHost = new URL(baseUrl).host; } catch {}
        const slotRef = settingsPath.replace(h, "~");
        const identityLabel = `代理 · ${proxyHost}`;
        rawCandidates.push({
          candidateId: computeAccountFingerprint("anthropic", slotRef, identityLabel),
          providerId: "anthropic",
          providerName: "Claude",
          sourceTool: "Claude Code",
          identityLabel,
          plan: `代理 (${proxyHost})`,
          authKind: "session_ref",
          slotRef,
          status: "proxy",
          statusNote: `检测到 ${slotRef} 指向 ${proxyHost}（非 Anthropic 官方订阅），可点击「导入配置」直接导入该 Key 查余额`,
        });
      }
    }
    if (!matchedAnyDirCred) {
      const kcMeta = readClaudeKeychainMeta(useKeychain);
      if (kcMeta?.hasToken) {
        const email = String(claudeJson?.oauthAccount?.emailAddress || kcMeta?.email || "").trim();
        const plan = formatClaudePlan(kcMeta?.subscriptionType || "", kcMeta?.rateLimitTier || "") || "Claude OAuth";
        const expiresAt = Number(kcMeta?.expiresAt || 0);
        const isExpired = expiresAt > 0 && expiresAt < nowMs && !kcMeta?.hasRefresh;
        const slotRef = "keychain:Claude Code-credentials";
        const identityLabel = email || "Claude Code 本机登录";
        rawCandidates.push({
          candidateId: computeAccountFingerprint("anthropic", slotRef, identityLabel),
          providerId: "anthropic",
          providerName: "Claude",
          sourceTool: "Claude Code",
          identityLabel,
          plan,
          authKind: "cli_slot",
          slotRef,
          status: isExpired ? "expired" : "ok",
          statusNote: isExpired
            ? "登录已过期，去Claude Code重新登录后自动恢复。"
            : "发现你已登录 Claude Code，显示它的额度？登录只在本机使用，不上传。",
        });
      }
    }
  }

  // 3) Gemini CLI (~/.gemini/google_accounts.json / ~/.gemini/oauth_creds.json)
  {
    const geminiDir = path.join(h, ".gemini");
    const gaJson = safeReadJson(path.join(geminiDir, "google_accounts.json"));
    const oauthJson = safeReadJson(path.join(geminiDir, "oauth_creds.json"));
    const idPayload = decodeJwtPayloadUnsafe(oauthJson?.id_token) || {};
    const email = String(gaJson?.active || idPayload?.email || "").trim();
    if (email || oauthJson?.access_token || oauthJson?.refresh_token) {
      const slotRef = "~/.gemini/google_accounts.json";
      const identityLabel = email || "Gemini CLI 本机账号";
      const isPersonalGmail = /@(gmail|googlemail)\.com$/i.test(email);
      const expMs = Number(oauthJson?.expiry_date || 0);
      const isExpired = expMs > 0 && expMs < nowMs && !oauthJson?.refresh_token;
      rawCandidates.push({
        candidateId: computeAccountFingerprint("gemini-cli", slotRef, identityLabel),
        providerId: "gemini",
        providerName: "Gemini CLI",
        sourceTool: "Gemini CLI",
        identityLabel,
        plan: isPersonalGmail ? "个人账号" : "Workspace",
        authKind: "cli_slot",
        slotRef,
        status: isPersonalGmail ? "discontinued" : (isExpired ? "expired" : "ok"),
        statusNote: isPersonalGmail
          ? "Google 已停用个人账号免费 Gemini CLI 额度；Gemini 主额度请直接看 Antigravity / Gemini App 卡片"
          : isExpired
            ? "Gemini CLI 登录已过期，请在终端重新登录"
            : "来自本机 ~/.gemini 登录态（与顶部 Gemini 主面板共用）",
      });
    }
  }

  // 4) OpenCode (~/.local/share/opencode/auth.json)
  {
    const xdgData = env?.XDG_DATA_HOME || path.join(h, ".local", "share");
    const ocCandidates = [
      path.join(xdgData, "opencode", "auth.json"),
      path.join(h, ".opencode", "auth.json"),
      path.join(h, ".config", "opencode", "auth.json"),
    ];
    for (const ocPath of ocCandidates) {
      const ocJson = safeReadJson(ocPath);
      if (!ocJson || typeof ocJson !== "object") continue;
      const entry = ocJson["opencode-go"] || ocJson.opencode || null;
      if (!entry || typeof entry !== "object") continue;
      const hasCred = Boolean(entry.key || entry.access || entry.token || entry.apiKey);
      if (!hasCred) continue;
      const email = String(entry.email || entry.account || entry.user || "").trim();
      const slotRef = ocPath.replace(h, "~");
      const identityLabel = email || "OpenCode Go 本机登录";
      const expMs = Number(entry.expires || entry.expiresAt || 0);
      const isExpired = expMs > 0 && expMs < nowMs && !entry.refresh;
      rawCandidates.push({
        candidateId: computeAccountFingerprint("opencode", slotRef, identityLabel),
        providerId: "opencode",
        providerName: "OpenCode Go",
        sourceTool: "OpenCode CLI",
        identityLabel,
        plan: "Go",
        authKind: "cli_slot",
        slotRef,
        status: isExpired ? "expired" : "ok",
        statusNote: isExpired
          ? "OpenCode 登录已过期，请在终端运行 opencode auth login 重新登录"
          : `来自本机 ${slotRef}，确认后自动查询 5h / 7天 / 本月窗口`,
      });
      break;
    }
  }

  // 5) GitHub Copilot (~/.config/github-copilot/hosts.json or apps.json — reads ONLY username, never oauth_token)
  {
    const copilotPaths = [
      path.join(h, ".config", "github-copilot", "hosts.json"),
      path.join(h, ".config", "github-copilot", "apps.json"),
    ];
    for (const cp of copilotPaths) {
      const cj = safeReadJson(cp);
      if (!cj || typeof cj !== "object") continue;
      const entry = Object.values(cj).find((v) => v && typeof v === "object" && (v.user || v.oauth_token));
      if (!entry) continue;
      const user = String(entry.user || "").trim();
      const slotRef = cp.replace(h, "~");
      const identityLabel = user || "GitHub Copilot 本机登录";
      rawCandidates.push({
        candidateId: computeAccountFingerprint("github-copilot", slotRef, identityLabel),
        providerId: "github-copilot",
        providerName: "GitHub Copilot",
        sourceTool: "GitHub Copilot",
        identityLabel,
        plan: "Copilot",
        authKind: "cli_slot",
        slotRef,
        status: "ok",
        statusNote: `来自本机 ${slotRef}（仅读用户名，不含令牌）；确认后通过非官方通道自动读取 Copilot 额度`,
      });
      break;
    }
  }

  // 6) Kimi Code CLI (~/.kimi/credentials.json or ~/.config/kimi/config.json)
  {
    const kimiPaths = [
      path.join(h, ".kimi", "credentials.json"),
      path.join(h, ".config", "kimi", "credentials.json"),
      path.join(h, ".config", "kimi", "config.json"),
    ];
    for (const kp of kimiPaths) {
      const kj = safeReadJson(kp);
      if (!kj || typeof kj !== "object") continue;
      const hasCred = Boolean(kj.access_token || kj.token || kj.api_key || kj.apiKey || kj.oauth?.access_token);
      if (!hasCred) continue;
      const email = String(kj.email || kj.user || kj.account || kj.oauth?.email || "").trim();
      const slotRef = kp.replace(h, "~");
      const identityLabel = email || "Kimi Code 本机登录";
      rawCandidates.push({
        candidateId: computeAccountFingerprint("kimi-code", slotRef, identityLabel),
        providerId: "kimi-code",
        providerName: "Kimi Code",
        sourceTool: "Kimi Code CLI",
        identityLabel,
        plan: "Kimi Code",
        authKind: "cli_slot",
        slotRef,
        status: "ok",
        statusNote: `来自本机 ${slotRef}，确认后自动读取 5h 窗口额度`,
      });
      break;
    }
  }

  // 7) Qwen Code CLI (~/.qwen/oauth_creds.json or ~/.qwen/settings.json)
  {
    const qwenCred = safeReadJson(path.join(h, ".qwen", "oauth_creds.json"));
    if (qwenCred && (qwenCred.access_token || qwenCred.refresh_token)) {
      const payload = decodeJwtPayloadUnsafe(qwenCred.id_token) || decodeJwtPayloadUnsafe(qwenCred.access_token) || {};
      const email = String(payload.email || qwenCred.email || "").trim();
      const expMs = Number(qwenCred.expiry_date || 0);
      const isExpired = expMs > 0 && expMs < nowMs && !qwenCred.refresh_token;
      const slotRef = "~/.qwen/oauth_creds.json";
      const identityLabel = email || "Qwen Code 本机登录";
      rawCandidates.push({
        candidateId: computeAccountFingerprint("qwen", slotRef, identityLabel),
        providerId: "qwen",
        providerName: "Qwen 通义",
        sourceTool: "Qwen CLI",
        identityLabel,
        plan: "Qwen OAuth",
        authKind: "cli_slot",
        slotRef,
        status: isExpired ? "expired" : "ok",
        statusNote: isExpired ? "Qwen CLI 登录已过期，请重新登录后扫描" : "来自本机 ~/.qwen/oauth_creds.json",
      });
    }
  }

  // 8) Cursor CLI plain JSON config (~/.cursor/cli-config.json or ~/.cursor/auth.json — never scrapes SQLite)
  {
    const curPaths = [
      path.join(h, ".cursor", "auth.json"),
      path.join(h, ".cursor", "cli-config.json"),
    ];
    for (const cp of curPaths) {
      const cj = safeReadJson(cp);
      if (!cj || typeof cj !== "object") continue;
      const email = String(cj.email || cj.user?.email || cj.auth?.email || "").trim();
      const hasToken = Boolean(cj.accessToken || cj.token || cj.auth?.token || cj.apiKey);
      if (!email && !hasToken) continue;
      const slotRef = cp.replace(h, "~");
      const identityLabel = email || "Cursor 本机登录";
      rawCandidates.push({
        candidateId: computeAccountFingerprint("cursor", slotRef, identityLabel),
        providerId: "cursor",
        providerName: "Cursor",
        sourceTool: "Cursor",
        identityLabel,
        plan: String(cj.plan || cj.membershipType || "").trim(),
        authKind: "cli_slot",
        slotRef,
        status: "ok",
        statusNote: `来自本机 ${slotRef}；确认后通过非官方通道自动读取 Cursor 额度`,
      });
      break;
    }
  }

  // 9) Command Code CLI (~/.commandcode/config.json or ~/.config/command-code/config.json)
  {
    const ccPaths = [
      path.join(h, ".commandcode", "config.json"),
      path.join(h, ".config", "command-code", "config.json"),
    ];
    for (const cp of ccPaths) {
      const cj = safeReadJson(cp);
      if (!cj || typeof cj !== "object") continue;
      const email = String(cj.email || cj.user?.email || cj.account || "").trim();
      const hasToken = Boolean(cj.token || cj.accessToken || cj.apiKey);
      if (!email && !hasToken) continue;
      const slotRef = cp.replace(h, "~");
      const identityLabel = email || "Command Code 本机登录";
      rawCandidates.push({
        candidateId: computeAccountFingerprint("command-code", slotRef, identityLabel),
        providerId: "command-code",
        providerName: "Command Code",
        sourceTool: "Command Code CLI",
        identityLabel,
        plan: "",
        authKind: "cli_slot",
        slotRef,
        status: "ok",
        statusNote: `来自本机 ${slotRef}`,
      });
      break;
    }
  }

  // Reconcile against existing providers config (deduplicate + detect account change + filter ignored)
  let alreadyAddedCount = 0;
  let ignoredCount = 0;
  const candidates = [];

  for (const cand of rawCandidates) {
    if (ignoredSet.has(cand.candidateId)) {
      ignoredCount += 1;
      continue;
    }
    const prov = cfg.providers.find((p) => p.id === cand.providerId);
    const accts = Array.isArray(prov?.accounts) ? prov.accounts : [];
    const normIdentity = cand.identityLabel.trim().toLowerCase();

    const exactMatch = accts.find((a) =>
      (a.fingerprint && a.fingerprint === cand.candidateId) ||
      (normIdentity && String(a.label || "").trim().toLowerCase() === normIdentity && prov?.enabled !== false),
    );
    if (exactMatch) {
      alreadyAddedCount += 1;
      continue;
    }

    // Slot matches an existing account, but the logged-in identity changed (e.g. user ran codex login with a new email)
    const slotMatch = accts.find((a) => a.slotRef && a.slotRef === cand.slotRef);
    if (slotMatch && String(slotMatch.label || "").trim().toLowerCase() !== normIdentity) {
      candidates.push({
        ...cand,
        alreadyAdded: false,
        changedFromAccountId: slotMatch.id,
        changedFromLabel: slotMatch.label,
        status: "changed",
        statusNote: `检测到本机登录账号已变更（原：${slotMatch.label} → 现：${cand.identityLabel}），确认后可更新原账号或新建账号`,
      });
      continue;
    }

    candidates.push({
      ...cand,
      alreadyAdded: false,
      changedFromAccountId: "",
      changedFromLabel: "",
    });
  }

  // Build concise installed-but-not-logged-in guidance (NEVER list uninstalled tools)
  const discoveredProvIds = new Set(rawCandidates.map((c) => c.providerId));
  const loginHintByPid = {
    openai: { name: "Codex CLI", cmd: "codex login" },
    anthropic: { name: "Claude Code", cmd: "claude login" },
    opencode: { name: "OpenCode CLI", cmd: "opencode auth login" },
    muse: { name: "Muse.app", cmd: "打开 Muse.app 登录并进入设置页" },
  };
  const notLoggedInTools = [];
  for (const [pid, meta] of Object.entries(loginHintByPid)) {
    const inst = installedMap.get(pid);
    if (!inst || !inst.detected) continue;
    if (discoveredProvIds.has(pid)) continue;
    const existingProv = cfg.providers.find((p) => p.id === pid);
    const hasConfigured = Boolean(
      existingProv && existingProv.enabled && existingProv.accounts.some((a) =>
        hasAccountSecret(a.authRef) || Boolean(a.calibration),
      ),
    );
    if (hasConfigured) continue;
    notLoggedInTools.push({
      providerId: pid,
      providerName: meta.name,
      hint: `已安装 ${meta.name}，未检测到登录 —— 请先执行 ${meta.cmd} 后点「扫描本机」，或手动添加`,
    });
  }

  return {
    ok: true,
    enabled: true,
    needsConsent: false,
    candidates,
    alreadyAddedCount,
    ignoredCount,
    notLoggedInTools,
    installedToolCount: installed.filter((x) => x.detected).length,
    scannedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Silent default-on sync: automatically attaches newly discovered healthy CLI accounts
 * into providers.json (deduplicated by fingerprint, zero duplicates, never overwrites user edits).
 */
export function autoSyncDiscoveredAccounts({
  homeOverride = "",
  envOverride = null,
  installedItems = null,
  allowKeychain = undefined,
  getSettingFn = getSetting,
} = {}) {
  const disc = discoverLocalAccounts({ homeOverride, envOverride, installedItems, allowKeychain, getSettingFn });
  if (!disc.enabled || !Array.isArray(disc.candidates) || !disc.candidates.length) {
    return { syncedCount: 0, discovery: disc };
  }
  const autoCandidates = disc.candidates.filter((c) => c && c.providerId !== "gemini" && c.status === "ok");
  if (!autoCandidates.length) return { syncedCount: 0, discovery: disc };

  const cfg = loadProvidersConfig();
  let syncedCount = 0;
  for (const cand of autoCandidates) {
    let prov = cfg.providers.find((p) => p.id === cand.providerId);
    if (!prov) {
      prov = {
        id: cand.providerId,
        name: cand.providerName || cand.providerId,
        adapter: cand.providerId === "opencode" ? "opencode_go" : "local_auto",
        baseUrl: "",
        enabled: true,
        order: cfg.providers.length + 1,
        activeAccountId: "",
        accounts: [],
      };
      cfg.providers.push(prov);
    }
    const alreadyExists = prov.accounts.some(
      (a) =>
        (a.fingerprint && a.fingerprint === cand.candidateId) ||
        String(a.label || "").trim().toLowerCase() === cand.identityLabel.trim().toLowerCase(),
    );
    if (alreadyExists) continue;
    let targetAcct = null;
    if (prov.accounts.length === 1 && prov.accounts[0].label === "主账号" && !hasAccountSecret(prov.accounts[0].authRef) && !prov.accounts[0].calibration) {
      targetAcct = prov.accounts[0];
      targetAcct.label = cand.identityLabel.slice(0, 40);
      if (cand.plan) targetAcct.plan = cand.plan.slice(0, 20);
      targetAcct.authType = cand.authKind === "cli_slot" ? "oauth_cli" : targetAcct.authType;
      targetAcct.fingerprint = cand.candidateId;
      targetAcct.slotRef = cand.slotRef;
      targetAcct.sourceTool = cand.sourceTool;
    } else {
      const aid = `${prov.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      targetAcct = {
        id: aid,
        label: cand.identityLabel.slice(0, 40),
        plan: String(cand.plan || "").slice(0, 20),
        authType: cand.authKind === "cli_slot" ? "oauth_cli" : "session_ref",
        authRef: `keychain:quota:${aid}`,
        fingerprint: cand.candidateId,
        slotRef: cand.slotRef,
        sourceTool: cand.sourceTool,
      };
      prov.accounts.push(targetAcct);
    }
    prov.activeAccountId = targetAcct.id;
    syncedCount += 1;
  }
  if (syncedCount > 0) {
    saveProvidersConfig(cfg);
    return {
      syncedCount,
      discovery: discoverLocalAccounts({ homeOverride, envOverride, installedItems, allowKeychain, getSettingFn }),
    };
  }
  return { syncedCount: 0, discovery: disc };
}

/**
 * Confirm selected discovered accounts: creates/updates accounts in providers.json,
 * enables the provider, binds CLI auth slot when applicable, and fetches fresh quota immediately.
 */
export async function confirmDiscoveredAccounts(
  { candidateIds = [], mode = "add" } = {},
  { homeOverride = "", envOverride = null, fetchImpl = fetch, getSettingFn = getSetting } = {},
) {
  const idSet = new Set((Array.isArray(candidateIds) ? candidateIds : []).map((x) => String(x || "").trim()).filter(Boolean));
  if (!idSet.size) return { ok: false, error: "请先勾选至少一个账号" };

  const disc = discoverLocalAccounts({ homeOverride, envOverride, getSettingFn });
  if (!disc.enabled) return { ok: false, error: disc.reason || "自动发现未开启" };

  const selected = disc.candidates.filter((c) => idSet.has(c.candidateId));
  if (!selected.length) return { ok: false, error: "所选候选账号已过期或已被处理，请重新扫描" };

  const cfg = loadProvidersConfig();
  const added = [];

  for (const cand of selected) {
    if (cand.providerId === "gemini") {
      // Gemini CLI / Antigravity lives in the built-in Gemini cards; no duplicate external provider card needed
      added.push({ providerId: "gemini", accountId: "builtin", label: cand.identityLabel, status: cand.status });
      continue;
    }
    let prov = cfg.providers.find((p) => p.id === cand.providerId);
    if (!prov) {
      prov = {
        id: cand.providerId,
        name: cand.providerName || cand.providerId,
        adapter: cand.providerId === "opencode" ? "opencode_go" : "local_auto",
        baseUrl: "",
        enabled: true,
        order: cfg.providers.length + 1,
        activeAccountId: "",
        accounts: [],
      };
      cfg.providers.push(prov);
    }
    prov.enabled = true;

    let targetAcct = null;
    if (mode === "update" && cand.changedFromAccountId) {
      targetAcct = prov.accounts.find((a) => a.id === cand.changedFromAccountId) || null;
    }
    // If provider only has a single untouched placeholder account ("主账号"), replace it cleanly
    if (!targetAcct && prov.accounts.length === 1 && prov.accounts[0].label === "主账号" && !hasAccountSecret(prov.accounts[0].authRef) && !prov.accounts[0].calibration) {
      targetAcct = prov.accounts[0];
    }

    if (targetAcct) {
      targetAcct.label = cand.identityLabel.slice(0, 40);
      if (cand.plan) targetAcct.plan = cand.plan.slice(0, 20);
      targetAcct.authType = cand.authKind === "cli_slot" ? "oauth_cli" : targetAcct.authType;
      targetAcct.fingerprint = cand.candidateId;
      targetAcct.slotRef = cand.slotRef;
      targetAcct.sourceTool = cand.sourceTool;
    } else {
      const aid = `${prov.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      targetAcct = {
        id: aid,
        label: cand.identityLabel.slice(0, 40),
        plan: String(cand.plan || "").slice(0, 20),
        authType: cand.authKind === "cli_slot" ? "oauth_cli" : "session_ref",
        authRef: `keychain:quota:${aid}`,
        fingerprint: cand.candidateId,
        slotRef: cand.slotRef,
        sourceTool: cand.sourceTool,
      };
      prov.accounts.push(targetAcct);
    }
    prov.activeAccountId = targetAcct.id;
    added.push({ provider: prov, account: targetAcct, candidate: cand });
  }

  saveProvidersConfig(cfg);

  const snapshots = {};
  for (const item of added) {
    if (!item.provider || !item.account) continue;
    if (item.candidate.authKind === "cli_slot") {
      try {
        bindCliAuthSlot(item.provider.id, item.account.id, { home: homeOverride || os.homedir(), env: envOverride || process.env });
      } catch {}
    }
    try {
      const snap = await fetchQuota(item.provider, item.account, fetchImpl);
      snapshots[`${item.provider.id}:${item.account.id}`] = snap;
    } catch {}
  }

  return {
    ok: true,
    addedCount: added.length,
    snapshots,
  };
}

/**
 * Internal helper returning raw importable entries (with rawKey kept strictly server-side).
 */
function scanImportableKeyConfigsInternal({ homeOverride = "", envOverride = null } = {}) {
  const h = homeOverride || os.homedir();
  const env = envOverride || process.env;
  const items = [];
  const seen = new Set();

  const pushEntry = ({ sourceTool, sourceFile, providerId, providerName, adapter, baseUrl, model, rawKey }) => {
    const key = String(rawKey || "").trim();
    if (!key || key.length < 8) return;
    const keyLast4 = key.slice(-4);
    const importId = crypto
      .createHash("sha256")
      .update(`${sourceTool}|${providerId}|${baseUrl}|${keyLast4}|${key.length}`)
      .digest("hex")
      .slice(0, 16);
    if (seen.has(importId)) return;
    seen.add(importId);
    items.push({
      importId,
      sourceTool,
      sourceFile,
      providerId,
      providerName,
      adapter: adapter || "balance_api",
      baseUrl: String(baseUrl || "").trim(),
      model: String(model || "").trim(),
      keyLast4,
      suggestedLabel: `${providerName} ···${keyLast4}`,
      rawKey: key,
    });
  };

  // 1) Claude Code ~/.claude/settings.json (e.g. DeepSeek / Kimi / GLM / OpenRouter proxy)
  {
    const claudeDir = env?.CLAUDE_CONFIG_DIR || path.join(h, ".claude");
    const settingsPath = path.join(claudeDir, "settings.json");
    const s = safeReadJson(settingsPath);
    const e = s?.env || {};
    const token = String(e.ANTHROPIC_AUTH_TOKEN || e.ANTHROPIC_API_KEY || "").trim();
    const baseUrl = String(e.ANTHROPIC_BASE_URL || "").trim();
    const model = String(e.ANTHROPIC_MODEL || e.ANTHROPIC_DEFAULT_SONNET_MODEL || "").trim();
    if (token) {
      const inferred = inferProviderFromBaseUrl(baseUrl) || { id: "anthropic", name: "Claude", adapter: "local_auto", baseUrl: "https://api.anthropic.com" };
      pushEntry({
        sourceTool: "Claude Code",
        sourceFile: "~/.claude/settings.json",
        providerId: inferred.id,
        providerName: inferred.name,
        adapter: inferred.adapter,
        baseUrl: baseUrl || inferred.baseUrl,
        model,
        rawKey: token,
      });
    }
  }

  // 2) Codex ~/.codex/auth.json (OPENAI_API_KEY)
  {
    const codexDir = env?.CODEX_HOME || path.join(h, ".codex");
    const authJson = safeReadJson(path.join(codexDir, "auth.json"));
    const apiKey = String(authJson?.OPENAI_API_KEY || "").trim();
    if (apiKey) {
      pushEntry({
        sourceTool: "Codex CLI",
        sourceFile: "~/.codex/auth.json",
        providerId: "openai",
        providerName: "GPT",
        adapter: "local_auto",
        baseUrl: "https://api.openai.com",
        model: "",
        rawKey: apiKey,
      });
    }
  }

  // 3) CC Switch (~/.cc-switch/config.json or ~/.config/cc-switch/providers.json)
  {
    const ccPaths = [
      path.join(h, ".cc-switch", "config.json"),
      path.join(h, ".cc-switch", "providers.json"),
      path.join(h, ".config", "cc-switch", "config.json"),
      path.join(h, ".config", "cc-switch", "providers.json"),
    ];
    for (const cp of ccPaths) {
      const cc = safeReadJson(cp);
      if (!cc || typeof cc !== "object") continue;
      const list = Array.isArray(cc) ? cc : (Array.isArray(cc.providers) ? cc.providers : Object.values(cc.providers || {}));
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const envObj = entry.settingsConfig?.env || entry.env || {};
        const key = String(entry.apiKey || entry.api_key || envObj.ANTHROPIC_AUTH_TOKEN || envObj.ANTHROPIC_API_KEY || envObj.OPENAI_API_KEY || "").trim();
        const baseUrl = String(entry.baseUrl || entry.base_url || envObj.ANTHROPIC_BASE_URL || envObj.OPENAI_BASE_URL || "").trim();
        const model = String(entry.model || envObj.ANTHROPIC_MODEL || "").trim();
        if (!key) continue;
        const inferred = inferProviderFromBaseUrl(baseUrl);
        if (!inferred) continue;
        pushEntry({
          sourceTool: "CC Switch",
          sourceFile: cp.replace(h, "~"),
          providerId: inferred.id,
          providerName: entry.name ? String(entry.name).slice(0, 24) : inferred.name,
          adapter: inferred.adapter,
          baseUrl: baseUrl || inferred.baseUrl,
          model,
          rawKey: key,
        });
      }
    }
  }

  // 4) Grok CLI (~/.grok/user-settings.json)
  {
    const grokJson = safeReadJson(path.join(h, ".grok", "user-settings.json"));
    const key = String(grokJson?.apiKey || grokJson?.api_key || "").trim();
    if (key) {
      pushEntry({
        sourceTool: "Grok CLI",
        sourceFile: "~/.grok/user-settings.json",
        providerId: "xai",
        providerName: "Grok",
        adapter: "balance_api",
        baseUrl: String(grokJson?.baseURL || "https://api.x.ai"),
        model: String(grokJson?.defaultModel || ""),
        rawKey: key,
      });
    }
  }

  // 5) Kimi CLI (~/.kimi/config.toml api_key)
  {
    const kimiTomlPath = path.join(h, ".kimi", "config.toml");
    try {
      if (fs.existsSync(kimiTomlPath)) {
        const txt = fs.readFileSync(kimiTomlPath, "utf8");
        const m = txt.match(/^\s*api_key\s*=\s*["']([^"'\n]{8,})["']/m);
        if (m && m[1]) {
          pushEntry({
            sourceTool: "Kimi Code CLI",
            sourceFile: "~/.kimi/config.toml",
            providerId: "kimi-code",
            providerName: "Kimi Code",
            adapter: "balance_api",
            baseUrl: "https://api.kimi.com/coding/v1",
            model: "",
            rawKey: m[1].trim(),
          });
        }
      }
    } catch {}
  }

  // 6) Shell environment API keys for all Key-based providers in Manage Models drawer
  const ENV_KEY_MAP = [
    { envKey: "DEEPSEEK_API_KEY", providerId: "deepseek", providerName: "DeepSeek", baseUrl: "https://api.deepseek.com" },
    { envKey: "MOONSHOT_API_KEY", providerId: "moonshot", providerName: "Kimi", baseUrl: "https://api.moonshot.cn" },
    { envKey: "KIMI_API_KEY", providerId: "kimi-code", providerName: "Kimi Code", baseUrl: "https://api.kimi.com/coding/v1" },
    { envKey: "ZHIPU_API_KEY", providerId: "zhipu", providerName: "GLM", baseUrl: "https://open.bigmodel.cn" },
    { envKey: "ZAI_API_KEY", providerId: "zai", providerName: "Z.ai", baseUrl: "https://api.z.ai" },
    { envKey: "BIGMODEL_API_KEY", providerId: "zhipu", providerName: "GLM", baseUrl: "https://open.bigmodel.cn" },
    { envKey: "MINIMAX_API_KEY", providerId: "minimax", providerName: "MiniMax", baseUrl: "https://api.minimax.cn" },
    { envKey: "DASHSCOPE_API_KEY", providerId: "qwen", providerName: "Qwen 通义", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode" },
    { envKey: "BAILIAN_PLAN_API_KEY", providerId: "bailian-plan", providerName: "Bailian Plan", baseUrl: "https://coding.dashscope.aliyuncs.com" },
    { envKey: "OPENROUTER_API_KEY", providerId: "openrouter", providerName: "OpenRouter", baseUrl: "https://openrouter.ai/api" },
    { envKey: "SILICONFLOW_API_KEY", providerId: "siliconflow", providerName: "SiliconFlow", baseUrl: "https://api.siliconflow.cn" },
    { envKey: "XAI_API_KEY", providerId: "xai", providerName: "Grok", baseUrl: "https://api.x.ai" },
  ];
  for (const spec of ENV_KEY_MAP) {
    const val = String(env?.[spec.envKey] || "").trim();
    if (!val) continue;
    pushEntry({
      sourceTool: "环境变量",
      sourceFile: `$${spec.envKey}`,
      providerId: spec.providerId,
      providerName: spec.providerName,
      adapter: "balance_api",
      baseUrl: spec.baseUrl,
      model: "",
      rawKey: val,
    });
  }

  return items;
}

/**
 * Public safe list of importable Key configs (NEVER includes rawKey!).
 */
export function discoverImportableKeyConfigs({ homeOverride = "", envOverride = null, config = null, getSettingFn = getSetting, ignoredOverride = null } = {}) {
  const cfg = config || loadProvidersConfig();
  const ignoredSet = new Set(Array.isArray(ignoredOverride) ? ignoredOverride : getDiscoverySettings({ getSettingFn }).ignoredFingerprints);
  const rawList = scanImportableKeyConfigsInternal({ homeOverride, envOverride });
  return rawList
    .filter((item) => !ignoredSet.has(item.importId))
    .map(({ rawKey: _drop, ...safe }) => {
      const prov = cfg.providers.find((p) => p.id === safe.providerId);
      const alreadyHasKey = Boolean(
        prov && prov.accounts.some((a) => hasAccountSecret(a.authRef) && String(a.label || "").includes(safe.keyLast4)),
      );
      return { ...safe, alreadyHasKey };
    });
}

/**
 * Import selected Key configs directly into Keychain / 0600 vault on the backend.
 */
export async function importDiscoveredKeyConfigs(
  { importIds = [] } = {},
  { homeOverride = "", envOverride = null, fetchImpl = fetch } = {},
) {
  const idSet = new Set((Array.isArray(importIds) ? importIds : []).map((x) => String(x || "").trim()).filter(Boolean));
  if (!idSet.size) return { ok: false, error: "请先勾选要导入的配置" };

  const all = scanImportableKeyConfigsInternal({ homeOverride, envOverride });
  const chosen = all.filter((x) => idSet.has(x.importId));
  if (!chosen.length) return { ok: false, error: "未找到所选本机配置项" };

  const cfg = loadProvidersConfig();
  const imported = [];

  for (const item of chosen) {
    let prov = cfg.providers.find((p) => p.id === item.providerId);
    if (!prov) {
      prov = {
        id: item.providerId,
        name: item.providerName,
        adapter: item.adapter || "balance_api",
        baseUrl: item.baseUrl || "",
        enabled: true,
        order: cfg.providers.length + 1,
        activeAccountId: "",
        accounts: [],
      };
      cfg.providers.push(prov);
    }
    prov.enabled = true;

    let acct = prov.accounts.find((a) => a.label === item.suggestedLabel);
    if (!acct && prov.accounts.length === 1 && prov.accounts[0].label === "主账号" && !hasAccountSecret(prov.accounts[0].authRef)) {
      acct = prov.accounts[0];
      acct.label = item.suggestedLabel.slice(0, 40);
    }
    if (!acct) {
      const aid = `${prov.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      acct = {
        id: aid,
        label: item.suggestedLabel.slice(0, 40),
        plan: prov.adapter === "balance_api" ? "按量" : "",
        authType: "api_key",
        authRef: `keychain:quota:${aid}`,
        sourceTool: item.sourceTool,
      };
      prov.accounts.push(acct);
    }
    setAccountSecret(acct.authRef, item.rawKey);
    prov.activeAccountId = acct.id;
    imported.push({ provider: prov, account: acct });
  }

  saveProvidersConfig(cfg);

  const snapshots = {};
  for (const { provider, account } of imported) {
    try {
      const snap = await fetchQuota(provider, account, fetchImpl);
      snapshots[`${provider.id}:${account.id}`] = snap;
    } catch {}
  }

  return {
    ok: true,
    importedCount: imported.length,
    snapshots,
  };
}

/**
 * Lightweight, read-only auth-status map keyed by providerId for the MCP multi-agent panel.
 * Reuses discoverLocalAccounts() and NEVER returns any secret or token value.
 */
export function getLocalAuthStatusByProvider({
  homeOverride = "",
  envOverride = null,
  installedItems = null,
  allowKeychain = undefined,
  getSettingFn = getSetting,
} = {}) {
  const disc = discoverLocalAccounts({
    homeOverride,
    envOverride,
    installedItems,
    allowKeychain,
    ignoredOverride: [], // MCP status reflects actual local auth state even if user hid it on Quota
    getSettingFn,
  });
  const map = {};
  if (!disc.enabled) return map;

  const cfg = loadProvidersConfig();
  // Map discovered candidates first
  for (const c of (Array.isArray(disc.candidates) ? disc.candidates : [])) {
    if (!c || !c.providerId || map[c.providerId]) continue;
    const badge = c.status === "ok"
      ? (c.plan ? `已登录 · ${c.plan}` : "已登录")
      : c.status === "proxy"
        ? (c.plan || "代理模式")
        : c.status === "expired"
          ? "登录已过期"
          : c.status === "discontinued"
            ? "个人号已停用"
            : c.status === "changed"
              ? "账号已变更"
              : "";
    map[c.providerId] = {
      status: c.status,
      badge,
      plan: c.plan || "",
      note: c.statusNote || "",
    };
  }

  // Also include providers whose discovered account was already added to providers.json
  for (const p of cfg.providers) {
    if (!p || !p.id || map[p.id]) continue;
    const acct = p.accounts?.find((a) => a.id === p.activeAccountId) || p.accounts?.[0];
    if (!acct) continue;
    if (acct.fingerprint || acct.slotRef || hasAccountSecret(acct.authRef)) {
      const plan = String(acct.plan || "").trim();
      const isProxy = /代理/.test(plan);
      map[p.id] = {
        status: isProxy ? "proxy" : "ok",
        badge: isProxy ? plan : (plan ? `已登录 · ${plan}` : "已登录"),
        plan,
        note: acct.sourceTool ? `已关联 ${acct.sourceTool}` : "本机已配置",
      };
    }
  }

  // Mark installed-but-not-logged-in tools cleanly
  for (const item of (Array.isArray(disc.notLoggedInTools) ? disc.notLoggedInTools : [])) {
    if (!item?.providerId || map[item.providerId]) continue;
    map[item.providerId] = {
      status: "not_logged_in",
      badge: "未登录",
      plan: "",
      note: item.hint || "本机未检测到登录态",
    };
  }
  return map;
}
