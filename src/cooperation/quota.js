import { homeDir, resolvePython } from "../platform.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getSetting, setSetting } from "./db.js";
import { readGeminiAppUsageStats } from "./gemini_store.js";
import { locateAgyBinary, probeAntigravityNativeTelemetry } from "./agy_probe.js";
import { getWebBridgeStatus } from "../research_bridge.js";
import { normalizeQuotaAlertConfig } from "./quota_alerts.js";
import {
  clearAiStudioApiKey,
  getCachedAiStudioProbe,
  getCachedGcpBillingProbe,
  probeAiStudioLive,
  probeGcpBillingLive,
  resetEntitlementTelemetryCaches,
  resolveAiStudioApiKey,
  saveAiStudioApiKey,
} from "./entitlement_telemetry.js";

const execFileAsync = promisify(execFile);
const MANUAL_USAGE_SETTING_KEY = "pro_entitlement_usage_v1";
const TIER_OVERRIDE_SETTING_KEY = "quota_tier_override_v1";
const GEMINI_APP_OFFICIAL_QUOTA_KEY = "gemini_app_official_quota_v1";
const QUOTA_ACCOUNTS_SETTING_KEY = "quota_accounts_v1";
const QUOTA_NOTIFY_CONFIG_KEY = "quota_notify_config_v1";
const DEEPSEEK_BALANCE_CACHE_KEY = "deepseek_balance_snapshot_v1";

const CACHE_TTL_MS = 4_500;
const WAKEUP_COOLDOWN_MS = 20_000;
const WAKEUP_STATE_RETENTION_MS = 60_000;
let cachedLiveRaw = null; // { rawData, source, fetchedAt }
let cachedAtMs = 0;
let inflightPromise = null;
const wakeupStates = new Map(); // poolKey -> { status, pool, model, label, started_at, finished_at, elapsed_ms, message }
let pendingWebQuotaRefreshUntilMs = 0;
const webQuotaRefreshWaiters = new Set();

export function isChannelASource(source) {
  const s = String(source || "").toLowerCase();
  return s.includes("web") || s.includes("voyager");
}

export function isChannelBSource(source) {
  const s = String(source || "").toLowerCase();
  return s.includes("gemini_app_passive") || s.includes("gemini_app_ax") || s.includes("gemini_app_auto") || s.includes("gemini_app_manual");
}

export function consumeWebQuotaRefreshFlag() {
  if (pendingWebQuotaRefreshUntilMs > Date.now()) {
    pendingWebQuotaRefreshUntilMs = 0;
    return true;
  }
  return false;
}

export function requestWebQuotaRefresh(timeoutMs = 4500) {
  const bridge = getWebBridgeStatus();
  if (!bridge.online || !bridge.tab_url) {
    return Promise.resolve({ ok: false, reason: "channel_a_offline", web_bridge: bridge });
  }
  pendingWebQuotaRefreshUntilMs = Date.now() + Math.max(4000, timeoutMs + 2000);
  return new Promise((resolve) => {
    const waiter = {
      resolve: (payload) => {
        clearTimeout(timer);
        webQuotaRefreshWaiters.delete(waiter);
        resolve(payload);
      },
    };
    const timer = setTimeout(() => {
      webQuotaRefreshWaiters.delete(waiter);
      resolve({ ok: false, reason: "channel_a_timeout", web_bridge: getWebBridgeStatus() });
    }, timeoutMs);
    webQuotaRefreshWaiters.add(waiter);
  });
}

function notifyWebQuotaRefreshWaiters(result) {
  if (webQuotaRefreshWaiters.size === 0) return;
  for (const w of Array.from(webQuotaRefreshWaiters)) {
    w.resolve({ ok: true, channel: "A", ...result });
  }
}

function resolveFleetCliPath() {
  const explicit = String(process.env.MAC_MCP_FLEET_CLI || "").trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  return null;
}

function resolveFleetSecretsPath() {
  const envPath = String(process.env.FLEET_SECRETS_PATH || "").trim();
  if (envPath) return envPath;
  return path.join(homeDir(), ".gemini-cooperation", "secrets.env");
}

function readFleetSecretsRawMap() {
  const p = resolveFleetSecretsPath();
  const raw = {};
  try {
    if (fs.existsSync(p)) {
      const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const s = line.trim();
        if (!s || s.startsWith("#") || !s.includes("=")) continue;
        const idx = s.indexOf("=");
        const k = s.slice(0, idx).trim();
        const v = s.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
        raw[k] = v;
      }
    }
  } catch {
    // ignore read failure
  }
  return raw;
}

function readFleetSecretsSummary() {
  const raw = readFleetSecretsRawMap();
  const num = (k, def = 0) => {
    const v = Number(raw[k] ?? process.env[k] ?? def);
    return Number.isFinite(v) && v >= 0 ? v : def;
  };
  const aiKey = resolveAiStudioApiKey(raw);
  return {
    deepseek_key_configured: Boolean(String(raw.DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY || "").trim()),
    deepseek_base_url: String(raw.DEEPSEEK_BASE_URL || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").trim(),
    paid_api_monthly_usd: num("PAID_API_MONTHLY_USD", 0),
    paid_api_external_used_usd: num("PAID_API_EXTERNAL_USED_USD", 0),
    gemini_api_key_configured: Boolean(aiKey.apiKey),
    gemini_api_key_bound: aiKey.source === "cooperation_vault" || aiKey.source === "secrets_env",
    gemini_api_key_source: aiKey.source || "",
    gemini_api_key_source_label: aiKey.source_label || "",
    gemini_api_key_hint: aiKey.key_hint || "",
    gemini_api_key_type: aiKey.key_type || "",
    gcp_project_id: String(raw.GCP_PROJECT_ID || process.env.GCP_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || "").trim(),
    gcp_billing_account_id: String(raw.GCP_BILLING_ACCOUNT_ID || process.env.GCP_BILLING_ACCOUNT_ID || "").trim(),
    ai_studio_monthly_usd: num("AI_STUDIO_MONTHLY_USD", 0),
    ai_studio_used_usd: num("AI_STUDIO_USED_USD", 0),
  };
}

function readDeepSeekCredentials() {
  const raw = readFleetSecretsRawMap();
  return {
    apiKey: String(raw.DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY || "").trim(),
    baseUrl: String(raw.DEEPSEEK_BASE_URL || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com")
      .trim()
      .replace(/\/+$/, ""),
  };
}

function currencySymbol(code) {
  const c = String(code || "USD").trim().toUpperCase();
  if (c === "CNY" || c === "RMB") return "¥";
  if (c === "USD") return "$";
  if (c === "EUR") return "€";
  return `${c} `;
}

function formatMoneyAmount(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "--";
  const sym = currencySymbol(currency);
  return `${sym}${n.toFixed(2)}`;
}

function loadDeepSeekBalanceSnapshot() {
  try {
    const raw = getSetting(DEEPSEEK_BALANCE_CACHE_KEY, "");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function saveDeepSeekBalanceSnapshot(snap) {
  setSetting(DEEPSEEK_BALANCE_CACHE_KEY, snap ? JSON.stringify(snap) : "");
}

export async function refreshDeepSeekBalanceLive() {
  const { apiKey, baseUrl } = readDeepSeekCredentials();
  if (!apiKey) {
    saveDeepSeekBalanceSnapshot(null);
    return { ok: false, configured: false, error: "未配置 DEEPSEEK_API_KEY" };
  }
  const endpoint = `${baseUrl || "https://api.deepseek.com"}/user/balance`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const res = await fetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403
        ? `HTTP ${res.status}（API Key 无效或无权限）`
        : `HTTP ${res.status}`;
      const prev = loadDeepSeekBalanceSnapshot();
      const errSnap = {
        ...(prev || {}),
        live: false,
        error: hint,
        checked_at: new Date().toISOString(),
      };
      saveDeepSeekBalanceSnapshot(errSnap);
      return { ok: false, configured: true, error: hint, snapshot: errSnap };
    }
    const payload = await res.json();
    const rawInfos = Array.isArray(payload?.balance_infos) ? payload.balance_infos : [];
    const balances = rawInfos
      .filter((x) => x && typeof x === "object")
      .map((x) => {
        const currency = String(x.currency || "USD").trim().toUpperCase() || "USD";
        const total = Number(x.total_balance);
        const topped = Number(x.topped_up_balance);
        const granted = Number(x.granted_balance);
        return {
          currency,
          symbol: currencySymbol(currency),
          total_balance: Number.isFinite(total) ? Math.round(total * 10000) / 10000 : 0,
          topped_up_balance: Number.isFinite(topped) ? Math.round(topped * 10000) / 10000 : 0,
          granted_balance: Number.isFinite(granted) ? Math.round(granted * 10000) / 10000 : 0,
          formatted_total: formatMoneyAmount(Number.isFinite(total) ? total : 0, currency),
          formatted_topped_up: formatMoneyAmount(Number.isFinite(topped) ? topped : 0, currency),
          formatted_granted: formatMoneyAmount(Number.isFinite(granted) ? granted : 0, currency),
        };
      });
    const snap = {
      live: true,
      is_available: Boolean(payload?.is_available ?? true),
      balances,
      error: "",
      fetched_at: new Date().toISOString(),
      checked_at: new Date().toISOString(),
    };
    saveDeepSeekBalanceSnapshot(snap);
    return { ok: true, configured: true, snapshot: snap };
  } catch (err) {
    const hint = err?.name === "AbortError" ? "请求 DeepSeek 余额接口超时" : `连接失败：${err?.message || "网络异常"}`;
    const prev = loadDeepSeekBalanceSnapshot();
    const errSnap = {
      ...(prev || {}),
      live: false,
      error: hint,
      checked_at: new Date().toISOString(),
    };
    saveDeepSeekBalanceSnapshot(errSnap);
    return { ok: false, configured: true, error: hint, snapshot: errSnap };
  } finally {
    clearTimeout(timer);
  }
}

function saveFleetSecretsPatch(updates) {
  const p = resolveFleetSecretsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const existingLines = fs.existsSync(p) ? fs.readFileSync(p, "utf8").split(/\r?\n/) : [];
  const remaining = {};
  for (const [k, v] of Object.entries(updates || {})) {
    remaining[k] = String(v ?? "").trim();
  }
  const newLines = [];
  for (const line of existingLines) {
    const s = line.trim();
    if (!s || s.startsWith("#") || !s.includes("=")) {
      newLines.push(line);
      continue;
    }
    const idx = line.indexOf("=");
    const kClean = line.slice(0, idx).trim();
    if (Object.prototype.hasOwnProperty.call(remaining, kClean)) {
      const val = remaining[kClean];
      delete remaining[kClean];
      if (val) newLines.push(`${kClean}=${val}`);
    } else {
      newLines.push(line);
    }
  }
  for (const [kClean, val] of Object.entries(remaining)) {
    if (val) newLines.push(`${kClean}=${val}`);
  }
  const tmpPath = `${p}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${newLines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, p);
  try { fs.chmodSync(p, 0o600); } catch {}
}

export function loadQuotaNotifyConfig() {
  try {
    const raw = getSetting(QUOTA_NOTIFY_CONFIG_KEY, "");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return normalizeQuotaAlertConfig(parsed);
      }
    }
  } catch {
    // fallback default
  }
  // Default: low-quota push ON, tiers 20% / 10%, all pools monitored.
  return normalizeQuotaAlertConfig({});
}

export function updateFleetQuotaConfig({
  deepseek_api_key,
  deepseek_base_url,
  clear_deepseek_key = false,
  gemini_api_key,
  clear_gemini_api_key = false,
  gcp_project_id,
  gcp_billing_account_id,
  ai_studio_monthly_usd,
  ai_studio_used_usd,
  paid_api_monthly_usd,
  paid_api_external_used_usd,
  low_quota_notify_enabled,
  low_quota_threshold_pct,
  low_quota_selected_pools,
  low_quota_window_mode,
  low_quota_thresholds_pct,
  low_quota_pool_thresholds_pct,
  low_quota_balance_thresholds,
  low_quota_pool_window_modes,
  low_quota_cooldown_minutes,
  low_quota_hysteresis_pct,
} = {}) {
  const patch = {};
  let touchedAiStudioKey = false;
  if (clear_deepseek_key) {
    patch.DEEPSEEK_API_KEY = "";
    saveDeepSeekBalanceSnapshot(null);
  } else if (typeof deepseek_api_key === "string" && deepseek_api_key.trim()) {
    patch.DEEPSEEK_API_KEY = deepseek_api_key.trim();
  }
  if (typeof deepseek_base_url === "string" && deepseek_base_url.trim()) {
    patch.DEEPSEEK_BASE_URL = deepseek_base_url.trim().replace(/\/+$/, "");
  }
  if (clear_gemini_api_key) {
    clearAiStudioApiKey();
    patch.GEMINI_API_KEY = "";
    patch.GOOGLE_API_KEY = "";
    touchedAiStudioKey = true;
  } else if (typeof gemini_api_key === "string" && gemini_api_key.trim()) {
    saveAiStudioApiKey(gemini_api_key.trim());
    touchedAiStudioKey = true;
  }
  if (typeof gcp_project_id === "string") {
    patch.GCP_PROJECT_ID = gcp_project_id.trim();
  }
  if (typeof gcp_billing_account_id === "string") {
    patch.GCP_BILLING_ACCOUNT_ID = gcp_billing_account_id.trim();
  }
  if (ai_studio_monthly_usd !== undefined) {
    if (ai_studio_monthly_usd === "" || ai_studio_monthly_usd === null) {
      patch.AI_STUDIO_MONTHLY_USD = "";
    } else {
      const n = Number(ai_studio_monthly_usd);
      if (!Number.isFinite(n) || n < 0) throw new Error("AI Studio 月度预算必须为非负数字");
      patch.AI_STUDIO_MONTHLY_USD = String(n);
    }
  }
  if (ai_studio_used_usd !== undefined) {
    if (ai_studio_used_usd === "" || ai_studio_used_usd === null) {
      patch.AI_STUDIO_USED_USD = "";
    } else {
      const n = Number(ai_studio_used_usd);
      if (!Number.isFinite(n) || n < 0) throw new Error("AI Studio 已用支出必须为非负数字");
      patch.AI_STUDIO_USED_USD = String(n);
    }
  }
  if (paid_api_monthly_usd !== undefined && paid_api_monthly_usd !== "") {
    const n = Number(paid_api_monthly_usd);
    if (!Number.isFinite(n) || n < 0) throw new Error("GCP 月度预算必须为非负数字");
    patch.PAID_API_MONTHLY_USD = String(n);
  }
  if (paid_api_external_used_usd !== undefined && paid_api_external_used_usd !== "") {
    const n = Number(paid_api_external_used_usd);
    if (!Number.isFinite(n) || n < 0) throw new Error("GCP 已用校准必须为非负数字");
    patch.PAID_API_EXTERNAL_USED_USD = String(n);
  }
  if (Object.keys(patch).length > 0 || touchedAiStudioKey) {
    if (Object.keys(patch).length > 0) saveFleetSecretsPatch(patch);
    resetQuotaCache();
  }

  if (
    low_quota_notify_enabled !== undefined ||
    low_quota_threshold_pct !== undefined ||
    low_quota_selected_pools !== undefined ||
    low_quota_window_mode !== undefined ||
    low_quota_thresholds_pct !== undefined ||
    low_quota_pool_thresholds_pct !== undefined ||
    low_quota_balance_thresholds !== undefined ||
    low_quota_pool_window_modes !== undefined ||
    low_quota_cooldown_minutes !== undefined ||
    low_quota_hysteresis_pct !== undefined
  ) {
    const prev = loadQuotaNotifyConfig();
    let thresholds = prev.thresholds_pct;
    if (Array.isArray(low_quota_thresholds_pct) && low_quota_thresholds_pct.length) {
      thresholds = normalizeQuotaAlertConfig({ thresholds_pct: low_quota_thresholds_pct }).thresholds_pct;
    } else if (low_quota_threshold_pct !== undefined && Number.isFinite(Number(low_quota_threshold_pct))) {
      const clamped = Math.max(1, Math.min(80, Math.round(Number(low_quota_threshold_pct))));
      thresholds = [clamped];
    }
    let nextPoolThresholds = { ...(prev.pool_thresholds_pct || {}) };
    if (low_quota_pool_thresholds_pct && typeof low_quota_pool_thresholds_pct === "object" && !Array.isArray(low_quota_pool_thresholds_pct)) {
      nextPoolThresholds = {
        ...nextPoolThresholds,
        ...normalizeQuotaAlertConfig({ pool_thresholds_pct: low_quota_pool_thresholds_pct }).pool_thresholds_pct,
      };
    }
    let nextBalanceThresholds = { ...(prev.balance_thresholds || {}) };
    if (low_quota_balance_thresholds && typeof low_quota_balance_thresholds === "object" && !Array.isArray(low_quota_balance_thresholds)) {
      nextBalanceThresholds = {
        ...nextBalanceThresholds,
        ...normalizeQuotaAlertConfig({ balance_thresholds: low_quota_balance_thresholds }).balance_thresholds,
      };
    }
    let nextPoolWindowModes = { ...(prev.pool_window_modes || {}) };
    if (low_quota_pool_window_modes && typeof low_quota_pool_window_modes === "object" && !Array.isArray(low_quota_pool_window_modes)) {
      nextPoolWindowModes = {
        ...nextPoolWindowModes,
        ...normalizeQuotaAlertConfig({ pool_window_modes: low_quota_pool_window_modes }).pool_window_modes,
      };
    }
    const nextCfg = normalizeQuotaAlertConfig({
      enabled: low_quota_notify_enabled !== undefined ? Boolean(low_quota_notify_enabled) : prev.enabled,
      thresholds_pct: thresholds,
      pool_thresholds_pct: nextPoolThresholds,
      balance_thresholds: nextBalanceThresholds,
      pool_window_modes: nextPoolWindowModes,
      selected_pools: low_quota_selected_pools !== undefined ? low_quota_selected_pools : prev.selected_pools,
      window_mode: low_quota_window_mode !== undefined ? low_quota_window_mode : prev.window_mode,
      cooldown_minutes: low_quota_cooldown_minutes !== undefined
        ? Math.max(0, Math.min(1440, Number(low_quota_cooldown_minutes) || 0))
        : prev.cooldown_ms / 60_000,
      hysteresis_pct: low_quota_hysteresis_pct !== undefined
        ? Number(low_quota_hysteresis_pct)
        : prev.hysteresis_pct,
    });
    setSetting(QUOTA_NOTIFY_CONFIG_KEY, JSON.stringify(nextCfg));
  }

  return {
    ok: true,
    config: {
      ...readFleetSecretsSummary(),
      notify: loadQuotaNotifyConfig(),
    },
  };
}

export async function refreshAiStudioStatusLive({ force = true, fetchImpl = fetch, baseUrl } = {}) {
  const secretsMap = readFleetSecretsRawMap();
  const probe = await probeAiStudioLive({ secretsMap, force, fetchImpl, ...(baseUrl ? { baseUrl } : {}) });
  return {
    ok: Boolean(probe.key_valid || probe.monitoring_synced),
    ai_studio: probe,
    message: !probe.configured
      ? "未检测到 Gemini API Key，请先配置 Key"
      : (probe.error
          ? probe.error
          : (probe.monitoring_synced
              ? `AI Studio 已连通（今日 ${probe.requests_today ?? 0} 次请求 · 本月 ${probe.requests_month ?? 0} 次）`
              : `AI Studio API Key 已连通（可用 ${probe.model_count ?? 0} 个模型；0 Token 探测）`)),
  };
}

export async function syncGcpCreditsLive({ fetchImpl = fetch } = {}) {
  const secretsMap = readFleetSecretsRawMap();
  const billing = await probeGcpBillingLive({ secretsMap, force: true, fetchImpl });
  if (billing.ok) {
    // If Cloud Billing returned a budget cap and user hasn't set one manually, save it cleanly.
    const summary = readFleetSecretsSummary();
    if (billing.budget_limit_usd && billing.budget_limit_usd > 0 && !summary.paid_api_monthly_usd) {
      saveFleetSecretsPatch({ PAID_API_MONTHLY_USD: String(billing.budget_limit_usd) });
    }
    resetQuotaCache();
    // Preserve fresh billing probe right after cache reset
    await probeGcpBillingLive({ secretsMap: readFleetSecretsRawMap(), force: true, fetchImpl }).catch(() => null);
    return { ok: true, message: billing.message, gcp_billing: billing };
  }

  const fleetCli = resolveFleetCliPath();
  if (!fleetCli) {
    return { ok: false, message: billing.message || "未检测到 gcloud 登录；请点「设预算/校准」手动记录赠金余量", gcp_billing: billing };
  }
  const pythonBin = resolvePythonBin();
  try {
    const { stdout, stderr } = await execFileAsync(pythonBin, [fleetCli, "sync-gcp-credits"], {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    resetQuotaCache();
    const out = String(stdout || stderr || "").trim();
    return { ok: true, message: out || "已触发 GCP 赠金账单同步", gcp_billing: billing };
  } catch (err) {
    const detail = String(err?.stdout || err?.stderr || err?.message || "").trim();
    return {
      ok: false,
      message: detail
        ? detail.split(/\r?\n/).slice(-2).join(" ")
        : (billing.message || "GCP 账单同步未成功（可点「设预算/校准」手动设置美元总额）"),
      gcp_billing: billing,
    };
  }
}

function resolveAgyBin() {
  return locateAgyBinary();
}

export function getWakeupStates() {
  const now = Date.now();
  const out = {};
  for (const [k, st] of wakeupStates.entries()) {
    const refTs = st.finished_at ? Date.parse(st.finished_at) : Date.parse(st.started_at);
    if (st.status !== "running" && Number.isFinite(refTs) && now - refTs > WAKEUP_STATE_RETENTION_MS) {
      wakeupStates.delete(k);
      continue;
    }
    out[k] = { ...st };
  }
  return out;
}

function resolveWakeupTarget(pool = "") {
  const rawPool = String(pool || "").trim();
  const isClaudePool = /claude|oss/i.test(rawPool);
  const isGeminiPool = !isClaudePool;
  const poolKey = rawPool || "agy_gemini_weekly";
  const modelId = isGeminiPool ? "gemini-4-hydrogen-low" : "claude-sonnet-5-5-low";
  const poolLabel = isGeminiPool ? "Antigravity 额度" : "AGY 内置 Claude 5.5 / OSS 池";
  return { poolKey, isGeminiPool, isClaudePool, modelId, poolLabel };
}

async function runWakeupProbe({ poolKey, isClaudePool, modelId, poolLabel }) {
  const startedMs = Date.now();
  if (isClaudePool) {
    return {
      ok: false,
      disabled: true,
      pool: poolKey,
      model: modelId,
      elapsed_ms: 0,
      message: "AGY 内置 Claude 额度较少，已关闭一键唤醒；请在实际需要使用时直接对话启动 5h 计时",
    };
  }
  const agyBin = resolveAgyBin();
  if (agyBin) {
    try {
      // Note: agy model IDs like `gemini-4-hydrogen-low` already encode reasoning effort;
      // passing `--effort none` alongside a `-low` model ID conflicts and fails in agy CLI.
      const agyArgs = [
        "--model",
        modelId,
        "--disable-slash-commands",
        "--print-timeout",
        "25s",
        "--print=ok",
      ];
      const isWinShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(agyBin);
      const execCmd = isWinShim ? (process.env.ComSpec || "cmd.exe") : agyBin;
      const execArgv = isWinShim ? ["/d", "/s", "/c", agyBin, ...agyArgs] : agyArgs;
      await execFileAsync(
        execCmd,
        execArgv,
        {
          cwd: os.tmpdir(),
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          env: { ...process.env },
        },
      );
      resetQuotaCache();
      const elapsedMs = Date.now() - startedMs;
      return {
        ok: true,
        pool: poolKey,
        model: modelId,
        elapsed_ms: elapsedMs,
        message: `已唤醒 ${poolLabel}（${(elapsedMs / 1000).toFixed(1)}s），5h 滚动计时已启动`,
      };
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || "").trim();
      return {
        ok: false,
        pool: poolKey,
        model: modelId,
        elapsed_ms: Date.now() - startedMs,
        message: detail
          ? `唤醒失败：${detail.split(/\r?\n/).slice(-2).join(" ")}`
          : "唤醒超时或失败，请确认 Antigravity CLI 已登录",
      };
    }
  }

  const fleetCli = resolveFleetCliPath();
  if (!fleetCli) {
    return { ok: false, pool: poolKey, elapsed_ms: Date.now() - startedMs, message: "未找到本机 agy CLI（~/.local/bin/agy）或 google-pool CLI" };
  }
  const pythonBin = resolvePythonBin();
  try {
    const { stdout, stderr } = await execFileAsync(pythonBin, [fleetCli, "wakeup"], {
      timeout: 20_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    resetQuotaCache();
    const out = String(stdout || stderr || "").trim();
    return { ok: true, pool: poolKey, elapsed_ms: Date.now() - startedMs, message: out || "已触发 Antigravity 5h 窗口唤醒" };
  } catch (err) {
    const detail = String(err?.stdout || err?.stderr || err?.message || "").trim();
    return {
      ok: false,
      pool: poolKey,
      elapsed_ms: Date.now() - startedMs,
      message: detail
        ? detail.split(/\r?\n/).slice(-2).join(" ")
        : "待唤醒窗口只需在 Antigravity 发起任意一次提问即可自动启动计时",
    };
  }
}

export function startFleetWakeupAsync({ pool = "", onUpdate = null } = {}) {
  const target = resolveWakeupTarget(pool);
  const { poolKey, isClaudePool, modelId, poolLabel } = target;
  if (isClaudePool) {
    return {
      ok: false,
      accepted: false,
      deduped: false,
      disabled: true,
      status: "disabled",
      pool: poolKey,
      model: modelId,
      message: "AGY 内置 Claude 额度较少，已关闭一键唤醒；请在实际需要使用时直接对话启动 5h 计时",
      wakeup_states: getWakeupStates(),
    };
  }
  const now = Date.now();
  const existing = wakeupStates.get(poolKey);

  // Single-flight lock: never spawn duplicate agy probes for the same pool
  if (existing && existing.status === "running") {
    const runningSec = ((now - Date.parse(existing.started_at)) / 1000).toFixed(1);
    return {
      ok: true,
      accepted: true,
      deduped: true,
      status: "running",
      pool: poolKey,
      model: modelId,
      started_at: existing.started_at,
      message: `${poolLabel} 正在唤醒中（已等待 ${runningSec}s），已拦截重复点击`,
      wakeup_states: getWakeupStates(),
    };
  }

  // Cooldown guard: ignore accidental rapid re-clicks right after a successful wakeup
  if (existing && existing.status === "done" && existing.finished_at && now - Date.parse(existing.finished_at) < WAKEUP_COOLDOWN_MS) {
    return {
      ok: true,
      accepted: false,
      deduped: true,
      status: "done",
      pool: poolKey,
      model: modelId,
      message: `${poolLabel} 刚刚已唤醒，无需重复消耗 Token`,
      wakeup_states: getWakeupStates(),
    };
  }

  const startedAtIso = new Date(now).toISOString();
  const runningState = {
    status: "running",
    pool: poolKey,
    model: modelId,
    label: poolLabel,
    started_at: startedAtIso,
    finished_at: null,
    elapsed_ms: 0,
    message: `正在唤醒 ${poolLabel}…`,
  };
  wakeupStates.set(poolKey, runningState);

  // Fire-and-forget background probe; notify SSE immediately on completion
  (async () => {
    const res = await runWakeupProbe(target);
    const finishedAtIso = new Date().toISOString();
    const finalState = {
      status: res.ok ? "done" : "error",
      pool: poolKey,
      model: modelId,
      label: poolLabel,
      started_at: startedAtIso,
      finished_at: finishedAtIso,
      elapsed_ms: res.elapsed_ms || (Date.now() - now),
      message: res.message,
    };
    wakeupStates.set(poolKey, finalState);
    let freshQuota = null;
    try {
      freshQuota = await getCooperationQuota({ force: Boolean(res.ok) });
    } catch {
      // non-fatal
    }
    if (typeof onUpdate === "function") {
      try {
        onUpdate({
          ...res,
          status: finalState.status,
          started_at: startedAtIso,
          finished_at: finishedAtIso,
          wakeup_states: getWakeupStates(),
          quota: freshQuota,
        });
      } catch {
        // non-fatal
      }
    }
  })();

  return {
    ok: true,
    accepted: true,
    deduped: false,
    status: "running",
    pool: poolKey,
    model: modelId,
    started_at: startedAtIso,
    message: `⚡ 已发出 ${poolLabel} 唤醒探测（已加防重锁），激活后自动刷新…`,
    wakeup_states: getWakeupStates(),
  };
}

export async function triggerFleetWakeup({ pool = "" } = {}) {
  const target = resolveWakeupTarget(pool);
  return runWakeupProbe(target);
}

function resolvePythonBin() {
  return resolvePython();
}

function buildRoutingAdvice(data) {
  const routing = data?.routing || {};
  const harness = data?.harness_routing || routing?.harness_routing || {};
  const pools = Array.isArray(data?.pools) ? data.pools : [];
  const findPct = (needle) => {
    const p = pools.find((x) => String(x?.pool || "").toLowerCase().includes(needle));
    if (!p) return null;
    const v = p.pct_5h ?? p.pct ?? p.pct_weekly;
    return Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const gemPct = findPct("gemini");
  const claudePct = findPct("claude");
  const deepseekReady = Boolean(harness?.deepseek_ready);

  const planTarget =
    harness?.planner_recommendation?.model_pool ||
    harness?.plan_review_pool ||
    (gemPct !== null && gemPct < 20 ? "Claude" : "Gemini");
  const codeTarget =
    harness?.executor_recommendation?.model_pool ||
    harness?.coding_pool ||
    (claudePct !== null && claudePct >= 20 ? "Claude" : "Gemini");

  const shortPool = (val, fallback) => {
    const s = String(val || fallback);
    if (/gemini/i.test(s)) return "Gemini";
    if (/claude/i.test(s)) return "Claude";
    if (/deepseek/i.test(s)) return "DeepSeek";
    return s;
  };

  const fallbackLabel = deepseekReady ? "DeepSeek" : "AI Studio";
  const summary = `建议：${shortPool(planTarget, "Gemini")} 规划 · ${shortPool(codeTarget, "Claude")} 编码 · ${fallbackLabel} 兜底`;

  return {
    mode: String(routing?.mode || "balanced"),
    summary,
    headline: String(routing?.headline_zh || routing?.headline || summary),
    reason: String(routing?.reason_zh || routing?.reason || ""),
    recommended_coding_model: String(routing?.recommended_coding_model || ""),
    recommended_triage_model: String(routing?.recommended_triage_model || ""),
    gemini_low: gemPct !== null && gemPct <= 20,
    claude_low: claudePct !== null && claudePct <= 20,
  };
}

function computeResetClocks() {
  const now = new Date();
  // Next Pacific Midnight (UTC-8 PST / UTC-7 PDT via Intl)
  let dailyResetText = "每日 16:00 重置";
  try {
    const laParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(now);
    const laHour = Number(laParts.find((p) => p.type === "hour")?.value || 0);
    const laMin = Number(laParts.find((p) => p.type === "minute")?.value || 0);
    const minsLeft = Math.max(1, 24 * 60 - (laHour * 60 + laMin));
    const h = Math.floor(minsLeft / 60);
    const m = minsLeft % 60;
    dailyResetText = `${h}h ${m}m 后每日重置`;
  } catch {
    // fallback
  }

  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0);
  const daysLeft = Math.max(1, Math.ceil((endOfMonth.getTime() - now.getTime()) / 86400_000));
  const monthlyResetText = `本月剩余 ${daysLeft} 天清零`;

  const pad = (n) => String(n).padStart(2, "0");
  const dayPeriod = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const monthPeriod = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;

  return { dailyResetText, monthlyResetText, daysLeft, dayPeriod, monthPeriod };
}

function normalizeAccountId(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  return s.replace(/\s+/g, "_").slice(0, 120);
}

function loadLegacyManualUsage() {
  try {
    const raw = getSetting(MANUAL_USAGE_SETTING_KEY, "{}");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function loadLegacyGeminiOfficialQuota() {
  try {
    const raw = getSetting(GEMINI_APP_OFFICIAL_QUOTA_KEY, "");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function loadLegacyTierOverride() {
  try {
    const v = String(getSetting(TIER_OVERRIDE_SETTING_KEY, "") || "").trim().toLowerCase();
    return ["free", "pro", "ultra"].includes(v) ? v : "auto";
  } catch {
    return "auto";
  }
}

function loadAccountsStore() {
  try {
    const raw = getSetting(QUOTA_ACCOUNTS_SETTING_KEY, "");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.accounts && typeof parsed.accounts === "object") {
        return {
          active_account_id: String(parsed.active_account_id || ""),
          agy_active_account_id: String(parsed.agy_active_account_id || ""),
          gemini_app_active_account_id: String(parsed.gemini_app_active_account_id || ""),
          last_live_account_id: String(parsed.last_live_account_id || ""),
          migrated_legacy: Boolean(parsed.migrated_legacy),
          accounts: parsed.accounts,
        };
      }
    }
  } catch {
    // fall through to fresh store
  }
  return {
    active_account_id: "",
    agy_active_account_id: "",
    gemini_app_active_account_id: "",
    last_live_account_id: "",
    migrated_legacy: false,
    accounts: {},
  };
}

function saveAccountsStore(store) {
  setSetting(QUOTA_ACCOUNTS_SETTING_KEY, JSON.stringify(store));
}

function ensureAccountRecord(store, id, defaults = {}) {
  const cleanId = normalizeAccountId(id) || "default";
  const nowIso = new Date().toISOString();
  if (!store.accounts[cleanId]) {
    store.accounts[cleanId] = {
      id: cleanId,
      email: String(defaults.email || (cleanId.includes("@") ? cleanId : "")).trim(),
      label: String(defaults.label || "").trim(),
      detected_tier: String(defaults.detected_tier || ""),
      tier_override: ["free", "pro", "ultra"].includes(String(defaults.tier_override || "").toLowerCase())
        ? String(defaults.tier_override).toLowerCase()
        : "auto",
      manual_usage: defaults.manual_usage && typeof defaults.manual_usage === "object" ? defaults.manual_usage : {},
      gemini_app_official: defaults.gemini_app_official || null,
      agy_snapshot: defaults.agy_snapshot || null,
      created_at: nowIso,
      updated_at: nowIso,
    };
  }
  return store.accounts[cleanId];
}

function resolveTargetAccountId(store, explicitAccountId = "", scope = "") {
  const explicit = normalizeAccountId(explicitAccountId);
  if (explicit && store.accounts[explicit]) return explicit;
  const normScope = String(scope || "").trim().toLowerCase();
  if ((normScope === "antigravity" || normScope === "builtin_antigravity") && store.agy_active_account_id && store.accounts[store.agy_active_account_id]) {
    return store.agy_active_account_id;
  }
  if ((normScope === "gemini_app" || normScope === "builtin_gemini_app") && store.gemini_app_active_account_id && store.accounts[store.gemini_app_active_account_id]) {
    return store.gemini_app_active_account_id;
  }
  if (store.active_account_id && store.accounts[store.active_account_id]) return store.active_account_id;
  if (store.last_live_account_id && store.accounts[store.last_live_account_id]) return store.last_live_account_id;
  const firstKey = Object.keys(store.accounts)[0];
  return firstKey || "default";
}

export function upsertQuotaAccount({ id = "", email = "", label = "", tier_override = "auto", switch_to = false } = {}) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanLabel = String(label || "").trim();
  const cleanId = normalizeAccountId(id || cleanEmail || cleanLabel);
  if (!cleanId) throw new Error("email or label is required");
  const cleanTier = ["auto", "free", "pro", "ultra"].includes(String(tier_override || "auto").trim().toLowerCase())
    ? String(tier_override || "auto").trim().toLowerCase()
    : "auto";

  const store = loadAccountsStore();
  const existed = Boolean(store.accounts[cleanId]);
  const rec = ensureAccountRecord(store, cleanId, {
    email: cleanEmail,
    label: cleanLabel,
    tier_override: cleanTier,
  });
  if (cleanEmail) rec.email = cleanEmail;
  if (cleanLabel || !existed) rec.label = cleanLabel;
  if (tier_override !== undefined) rec.tier_override = cleanTier;
  rec.updated_at = new Date().toISOString();

  if (switch_to || !store.active_account_id) {
    store.active_account_id = cleanId;
  }
  saveAccountsStore(store);
  return { ok: true, account: rec, active_account_id: store.active_account_id };
}

export function switchQuotaAccount(accountId, scope = "") {
  const store = loadAccountsStore();
  const raw = String(accountId || "").trim();
  const normScope = String(scope || "").trim().toLowerCase();
  const targetId = (raw === "live" && store.last_live_account_id && store.accounts[store.last_live_account_id])
    ? store.last_live_account_id
    : normalizeAccountId(raw);
  if (!targetId || !store.accounts[targetId]) {
    throw new Error(`Account not found: ${accountId}`);
  }
  const fallbackOther =
    (store.active_account_id && store.accounts[store.active_account_id])
      ? store.active_account_id
      : ((store.last_live_account_id && store.accounts[store.last_live_account_id]) ? store.last_live_account_id : targetId);

  if (normScope === "antigravity" || normScope === "builtin_antigravity") {
    if (!store.gemini_app_active_account_id || !store.accounts[store.gemini_app_active_account_id]) {
      store.gemini_app_active_account_id = fallbackOther;
    }
    store.agy_active_account_id = targetId;
    store.active_account_id = targetId;
  } else if (normScope === "gemini_app" || normScope === "builtin_gemini_app") {
    if (!store.agy_active_account_id || !store.accounts[store.agy_active_account_id]) {
      store.agy_active_account_id = fallbackOther;
    }
    store.gemini_app_active_account_id = targetId;
  } else {
    store.active_account_id = targetId;
    store.agy_active_account_id = targetId;
    store.gemini_app_active_account_id = targetId;
  }
  saveAccountsStore(store);
  return {
    ok: true,
    active_account_id: store.active_account_id,
    agy_active_account_id: store.agy_active_account_id,
    gemini_app_active_account_id: store.gemini_app_active_account_id,
    scope: normScope || "all",
  };
}

export function deleteQuotaAccount(accountId) {
  const store = loadAccountsStore();
  const cleanId = normalizeAccountId(accountId);
  if (!cleanId || !store.accounts[cleanId]) {
    return { ok: true, deleted: false, active_account_id: store.active_account_id };
  }
  const keys = Object.keys(store.accounts);
  if (keys.length <= 1) {
    throw new Error("至少保留一个账号档案");
  }
  if (store.last_live_account_id && cleanId === store.last_live_account_id) {
    throw new Error("当前 Antigravity 实时登录账号会自动同步，无法删除");
  }
  delete store.accounts[cleanId];
  const fallbackId =
    (store.last_live_account_id && store.accounts[store.last_live_account_id])
      ? store.last_live_account_id
      : Object.keys(store.accounts)[0] || "";
  if (store.active_account_id === cleanId) store.active_account_id = fallbackId;
  if (store.agy_active_account_id === cleanId) store.agy_active_account_id = fallbackId;
  if (store.gemini_app_active_account_id === cleanId) store.gemini_app_active_account_id = fallbackId;
  saveAccountsStore(store);
  return { ok: true, deleted: true, active_account_id: store.active_account_id };
}

export function updateManualEntitlementUsage({
  key,
  used,
  remaining = undefined,
  cap = undefined,
  reset_text = undefined,
  clear = false,
  period = "month",
  account_id = "",
}) {
  const cleanKey = String(key || "").trim();
  if (!cleanKey) throw new Error("entitlement key is required");
  const clocks = computeResetClocks();
  const periodStamp = period === "day" ? clocks.dayPeriod : (period === "static" ? "static" : clocks.monthPeriod);
  const store = loadAccountsStore();
  const targetId = resolveTargetAccountId(store, account_id, "gemini_app");
  const rec = ensureAccountRecord(store, targetId);
  if (!rec.manual_usage || typeof rec.manual_usage !== "object") rec.manual_usage = {};

  if (clear) {
    delete rec.manual_usage[cleanKey];
    rec.updated_at = new Date().toISOString();
    saveAccountsStore(store);
    return { ok: true, cleared: true, account_id: targetId, key: cleanKey };
  }

  const parsedCap = cap !== undefined && cap !== null && cap !== "" && Number.isFinite(Number(cap)) && Number(cap) > 0
    ? Math.round(Number(cap) * 100) / 100
    : null;
  const cleanResetText = reset_text !== undefined && reset_text !== null
    ? String(reset_text).trim().slice(0, 80)
    : "";
  const hasRemaining = remaining !== undefined && remaining !== null && remaining !== "" && Number.isFinite(Number(remaining));
  let numUsed = Math.max(0, Math.round((Number(used) || 0) * 100) / 100);
  let numRemaining = null;
  if (hasRemaining) {
    numRemaining = Math.max(0, Math.round(Number(remaining) * 100) / 100);
    if (parsedCap !== null) {
      numUsed = Math.max(0, Math.round((parsedCap - numRemaining) * 100) / 100);
    } else if (used === undefined || used === null || used === "") {
      numUsed = 0;
    }
  }

  rec.manual_usage[cleanKey] = {
    used: numUsed,
    ...(numRemaining !== null ? { remaining: numRemaining } : {}),
    ...(parsedCap !== null ? { cap: parsedCap } : {}),
    ...(cleanResetText ? { reset_text: cleanResetText } : {}),
    period: periodStamp,
    updated_at: new Date().toISOString(),
  };
  rec.updated_at = new Date().toISOString();
  saveAccountsStore(store);
  return {
    ok: true,
    account_id: targetId,
    key: cleanKey,
    used: numUsed,
    remaining: numRemaining,
    cap: parsedCap,
    reset_text: cleanResetText,
    period: periodStamp,
  };
}

function getManualRecordForPeriod(manualMap, key, expectedPeriod) {
  const rec = manualMap?.[key];
  if (!rec || typeof rec !== "object") return null;
  if (expectedPeriod !== "static" && rec.period !== expectedPeriod) return null;
  const usedVal = Number(rec.used);
  const remVal = rec.remaining !== undefined && rec.remaining !== null ? Number(rec.remaining) : null;
  const capVal = rec.cap !== undefined && rec.cap !== null ? Number(rec.cap) : null;
  if (!Number.isFinite(usedVal) && !Number.isFinite(remVal)) return null;
  return {
    used: Number.isFinite(usedVal) && usedVal >= 0 ? usedVal : 0,
    remaining: remVal !== null && Number.isFinite(remVal) && remVal >= 0 ? remVal : null,
    cap: capVal !== null && Number.isFinite(capVal) && capVal > 0 ? capVal : null,
    reset_text: String(rec.reset_text || "").trim(),
    updated_at: String(rec.updated_at || ""),
  };
}

function getManualUsedForPeriod(manualMap, key, expectedPeriod) {
  const rec = getManualRecordForPeriod(manualMap, key, expectedPeriod);
  return rec ? rec.used : null;
}

function formatShortCalibratedTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

export function saveGeminiAppOfficialQuota({
  current_used_pct,
  current_reset = "",
  weekly_used_pct,
  weekly_reset = "",
  ai_credits_remaining = null,
  updated_label = "",
  source = "gemini_app_ax",
  // Optional Voyager UsageSnapshot compatibility ({ daily: { percent, resetLabel, resetEpoch }, weekly: { ... } })
  daily = null,
  weekly = null,
  account_id = "",
}) {
  const rawCur = current_used_pct !== undefined && current_used_pct !== null ? current_used_pct : daily?.percent;
  const rawWk = weekly_used_pct !== undefined && weekly_used_pct !== null ? weekly_used_pct : weekly?.percent;
  const curUsed =
    rawCur !== null && rawCur !== undefined && Number.isFinite(Number(rawCur))
      ? Math.max(0, Math.min(100, Number(rawCur)))
      : null;
  const wkUsed =
    rawWk !== null && rawWk !== undefined && Number.isFinite(Number(rawWk))
      ? Math.max(0, Math.min(100, Number(rawWk)))
      : null;
  if (curUsed === null && wkUsed === null) {
    throw new Error("current_used_pct or weekly_used_pct is required");
  }
  const formatResetFromVoyager = (metric) => {
    if (!metric) return "";
    if (metric.resetLabel) return String(metric.resetLabel).trim();
    if (Number.isFinite(Number(metric.resetEpoch)) && Number(metric.resetEpoch) > 1_600_000_000) {
      try {
        return new Date(Number(metric.resetEpoch) * 1000).toLocaleString("zh-CN", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
      } catch {
        return "";
      }
    }
    return "";
  };
  const parsedCredits =
    ai_credits_remaining !== null && ai_credits_remaining !== undefined && Number.isFinite(Number(ai_credits_remaining))
      ? Math.max(0, Math.round(Number(ai_credits_remaining)))
      : null;
  const payload = {
    current_used_pct: curUsed,
    current_reset: String(current_reset || formatResetFromVoyager(daily) || "").trim(),
    weekly_used_pct: wkUsed,
    weekly_reset: String(weekly_reset || formatResetFromVoyager(weekly) || "").trim(),
    ai_credits_remaining: parsedCredits,
    updated_label: String(updated_label || "").trim(),
    source: String(source || (daily || weekly ? "voyager_bridge" : "gemini_app_ax")).trim(),
    synced_at: new Date().toISOString(),
  };
  const store = loadAccountsStore();
  const targetId = resolveTargetAccountId(store, account_id, "gemini_app");
  const rec = ensureAccountRecord(store, targetId);

  // A-first priority: if Channel A (Chrome Web Extension) is online and pushed fresh data recently (< 45s),
  // ignore passive Channel B overwrites so A always wins while active; B automatically takes over when A is offline.
  if (payload.source === "gemini_app_passive_ax") {
    const prev = rec.gemini_app_official;
    const bridge = getWebBridgeStatus();
    const prevSyncedMs = prev?.synced_at ? Date.parse(prev.synced_at) : 0;
    const prevIsFreshA =
      prev &&
      isChannelASource(prev.source) &&
      Number.isFinite(prevSyncedMs) &&
      Date.now() - prevSyncedMs < 45_000;
    if (bridge.online && bridge.tab_url && prevIsFreshA) {
      return { ok: true, skipped_by_priority_a: true, account_id: targetId, official_quota: prev };
    }
  }

  rec.gemini_app_official = payload;
  rec.updated_at = new Date().toISOString();
  saveAccountsStore(store);
  return { ok: true, account_id: targetId, official_quota: payload };
}

/**
 * Persist automatic background telemetry pushed by Chrome Web Bridge (gemini.google.com jSf9Qc RPC,
 * one.google.com/storage, labs.google/fx Flow credits, colab.research.google.com CU, jules.google.com).
 */
export function saveWebQuotaTelemetry({
  gemini_app = null,
  entitlements = null,
  tier = "",
  email = "",
  account_id = "",
  source = "web_auto",
} = {}) {
  const store = loadAccountsStore();
  // If extension reports the exact logged-in Google email and it matches an existing account profile,
  // route quota & detected tier directly to that account (prevents cross-account mixing!).
  const cleanEmail = String(email || "").trim().toLowerCase();
  const matchedByEmail = cleanEmail
    ? Object.values(store.accounts).find(
        (a) => a && (String(a.email || "").trim().toLowerCase() === cleanEmail || a.id === cleanEmail),
      )
    : null;
  const targetId = resolveTargetAccountId(store, account_id || matchedByEmail?.id || "", "gemini_app");
  const rec = ensureAccountRecord(store, targetId);
  const nowIso = new Date().toISOString();
  let updatedAny = false;

  if (gemini_app && typeof gemini_app === "object") {
    const hasMetric =
      gemini_app.current_used_pct != null ||
      gemini_app.weekly_used_pct != null ||
      gemini_app.daily?.percent != null ||
      gemini_app.weekly?.percent != null;
    if (hasMetric) {
      const savedOfficial = saveGeminiAppOfficialQuota({
        ...gemini_app,
        updated_label: gemini_app.updated_label || "更新时间：刚刚（通道 A）",
        source: gemini_app.source || source || "gemini_web_rpc_auto",
        account_id: targetId,
      });
      updatedAny = true;
      notifyWebQuotaRefreshWaiters(savedOfficial);
    }
  }

  const freshStore = loadAccountsStore();
  const freshRec = ensureAccountRecord(freshStore, targetId);

  if (tier && typeof tier === "string") {
    const tLow = tier.toLowerCase();
    const nextTier = tLow.includes("ultra")
      ? "Google AI Ultra"
      : (tLow.includes("pro") || tLow.includes("advanced"))
        ? "Google AI Pro"
        : tLow.includes("free")
          ? "Google AI Free"
          : "";
    if (nextTier && freshRec.detected_tier !== nextTier) {
      freshRec.detected_tier = nextTier;
      freshRec.updated_at = nowIso;
      updatedAny = true;
    }
  }

  if (entitlements && typeof entitlements === "object") {
    if (!freshRec.web_entitlements || typeof freshRec.web_entitlements !== "object") {
      freshRec.web_entitlements = {};
    }
    const allowedKeys = new Set([
      "flow_credits",
      "colab_cu",
      "google_one_storage",
      "jules_agent",
      "deep_research",
      "gemini_cli",
      "notebooklm",
    ]);
    for (const [k, v] of Object.entries(entitlements)) {
      if (!allowedKeys.has(k) || !v || typeof v !== "object") continue;
      const pctNum = v.pct !== null && v.pct !== undefined && Number.isFinite(Number(v.pct))
        ? Math.max(0, Math.min(100, Number(v.pct)))
        : null;
      freshRec.web_entitlements[k] = {
        primary: String(v.primary || "").trim(),
        used: v.used !== undefined && v.used !== null && Number.isFinite(Number(v.used)) ? Number(v.used) : null,
        remaining: v.remaining !== undefined && v.remaining !== null && Number.isFinite(Number(v.remaining)) ? Number(v.remaining) : null,
        cap: v.cap !== undefined && v.cap !== null && Number.isFinite(Number(v.cap)) ? Number(v.cap) : null,
        pct: pctNum,
        reset_text: String(v.reset_text || "").trim().slice(0, 80),
        detail: String(v.detail || "").trim(),
        source: String(v.source || source || "web_auto"),
        synced_at: nowIso,
      };
      updatedAny = true;
    }
  }

  if (updatedAny) {
    freshRec.updated_at = nowIso;
    saveAccountsStore(freshStore);
  }
  return {
    ok: true,
    updated: updatedAny,
    account_id: targetId,
    web_entitlements: freshRec.web_entitlements || {},
  };
}

export function setQuotaTierOverride(tier = "auto", account_id = "") {
  const clean = String(tier || "auto").trim().toLowerCase();
  const allowed = new Set(["auto", "free", "pro", "ultra"]);
  const next = allowed.has(clean) ? clean : "auto";
  const store = loadAccountsStore();
  const targetId = resolveTargetAccountId(store, account_id, "gemini_app");
  const rec = ensureAccountRecord(store, targetId);
  rec.tier_override = next;
  rec.updated_at = new Date().toISOString();
  saveAccountsStore(store);
  return { ok: true, account_id: targetId, tier_override: next };
}

function resolveTierCode(detectedTierName, overrideCode) {
  if (overrideCode && overrideCode !== "auto") return overrideCode;
  const s = String(detectedTierName || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (s.includes("ultra")) return "ultra";
  if (s.includes("pro") || s.includes("advanced") || s.includes("one ai")) return "pro";
  if (s.includes("free") || s.includes("standard") || s.includes("basic") || s.includes("starter") || s.includes("individual")) return "free";
  return "unknown";
}

function tierDisplayName(code, rawDetectedName = "") {
  if (code === "ultra") return "Google AI Ultra";
  if (code === "pro") return "Google AI Pro";
  if (code === "free") return "Google AI Free";
  const cleanRaw = String(rawDetectedName || "").trim();
  return cleanRaw || "未识别方案";
}

function extractLiveAccountInfo(rawData) {
  const rawPools = Array.isArray(rawData?.pools) ? rawData.pools : [];
  const agyGem = rawPools.find((p) => String(p?.pool || "") === "agy_gemini_weekly") || null;
  const titleStr = String(agyGem?.title || "");
  const detailStr = String(agyGem?.detail || "");
  const tierMatch = titleStr.match(/\((Google AI [^)]+)\)/i);
  const detectedTierName = String(rawData?.account?.tier || agyGem?.meta?.tier || (tierMatch ? tierMatch[1] : "") || "").trim();
  const directEmail = String(rawData?.account?.email || agyGem?.meta?.email || "").trim().toLowerCase();
  const emailMatch = detailStr.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  const liveEmail = directEmail || (emailMatch ? emailMatch[0].toLowerCase() : "");
  return {
    liveEmail,
    liveId: normalizeAccountId(liveEmail) || "default",
    detectedTierName,
  };
}

function syncLiveTelemetryToAccountsStore(rawData, structuredPools, routingAdvice, fetchedAt, summaryMetrics) {
  const store = loadAccountsStore();
  const { liveEmail, liveId, detectedTierName } = extractLiveAccountInfo(rawData);
  const agyPools = structuredPools.filter((p) => p.pool === "agy_gemini_weekly" || p.pool === "agy_claude_5h");

  // One-time seamless migration of legacy single-account settings into the primary live account
  let changed = false;
  if (!store.migrated_legacy) {
    const rec = ensureAccountRecord(store, liveId, {
      email: liveEmail,
      detected_tier: detectedTierName,
      tier_override: loadLegacyTierOverride(),
      manual_usage: loadLegacyManualUsage(),
      gemini_app_official: loadLegacyGeminiOfficialQuota(),
    });
    if (liveEmail && !rec.email) rec.email = liveEmail;
    store.migrated_legacy = true;
    changed = true;
  }

  // Ensure live account exists (and merge/clean up placeholder "default" if a real email appeared)
  if (liveEmail && liveId !== "default" && store.accounts.default && !store.accounts.default.email) {
    const defRec = store.accounts.default;
    if (!store.accounts[liveId]) {
      store.accounts[liveId] = { ...defRec, id: liveId, email: liveEmail };
    } else {
      const dst = store.accounts[liveId];
      if (!dst.gemini_app_official && defRec.gemini_app_official) {
        dst.gemini_app_official = defRec.gemini_app_official;
      }
      if (defRec.web_entitlements && typeof defRec.web_entitlements === "object") {
        dst.web_entitlements = { ...(defRec.web_entitlements || {}), ...(dst.web_entitlements || {}) };
      }
    }
    delete store.accounts.default;
    if (store.active_account_id === "default") store.active_account_id = liveId;
    changed = true;
  }

  const liveRec = ensureAccountRecord(store, liveId, {
    email: liveEmail,
    detected_tier: detectedTierName,
  });
  if (liveEmail && liveRec.email !== liveEmail) {
    liveRec.email = liveEmail;
    changed = true;
  }
  if (agyPools.length > 0) {
    liveRec.detected_tier = detectedTierName;
    liveRec.agy_snapshot = {
      fetched_at: fetchedAt,
      agy_pools: agyPools,
      pools: structuredPools,
      routing_advice: routingAdvice,
      pct: summaryMetrics?.pct ?? null,
      claude_pct: summaryMetrics?.claude_pct ?? null,
      label: summaryMetrics?.label || "",
      title: summaryMetrics?.title || "",
    };
    liveRec.updated_at = fetchedAt;
    changed = true;
  }

  // If the actual logged-in Antigravity email changed since last check, auto-follow the new live account
  if (liveEmail && store.last_live_account_id && store.last_live_account_id !== liveId) {
    store.active_account_id = liveId;
    changed = true;
  }
  if (liveEmail && store.last_live_account_id !== liveId) {
    store.last_live_account_id = liveId;
    changed = true;
  }
  if (!store.active_account_id || !store.accounts[store.active_account_id]) {
    store.active_account_id = liveId;
    changed = true;
  }

  if (changed) saveAccountsStore(store);
  return { store, liveId, liveEmail, detectedTierName };
}

function buildAccountsSummaryList(store, liveId, activeId) {
  const entries = Object.values(store.accounts).map((rec) => {
    const tierCode = resolveTierCode(rec.detected_tier || "", rec.tier_override || "auto");
    const tier = tierDisplayName(tierCode, rec.detected_tier || "");
    const snap = rec.agy_snapshot || null;
    const snapPools = Array.isArray(snap?.agy_pools) ? snap.agy_pools : [];
    const gemPool = snapPools.find((p) => p.pool === "agy_gemini_weekly");
    const claudePool = snapPools.find((p) => p.pool === "agy_claude_5h");
    const agyGemPct =
      gemPool?.pct_5h !== null && gemPool?.pct_5h !== undefined
        ? Number(gemPool.pct_5h)
        : (gemPool?.pct !== null && gemPool?.pct !== undefined ? Number(gemPool.pct) : null);
    const agyClaudePct =
      claudePool?.pct_5h !== null && claudePool?.pct_5h !== undefined
        ? Number(claudePool.pct_5h)
        : (claudePool?.pct !== null && claudePool?.pct !== undefined ? Number(claudePool.pct) : null);

    const gemOff = rec.gemini_app_official || null;
    const gemCurUsed =
      gemOff?.current_used_pct !== null && gemOff?.current_used_pct !== undefined && Number.isFinite(Number(gemOff.current_used_pct))
        ? Number(gemOff.current_used_pct)
        : null;
    const gemWkUsed =
      gemOff?.weekly_used_pct !== null && gemOff?.weekly_used_pct !== undefined && Number.isFinite(Number(gemOff.weekly_used_pct))
        ? Number(gemOff.weekly_used_pct)
        : null;

    const scoreParts = [];
    if (agyGemPct !== null) scoreParts.push(agyGemPct);
    if (agyClaudePct !== null) scoreParts.push(agyClaudePct);
    if (gemCurUsed !== null) scoreParts.push(Math.max(0, 100 - gemCurUsed));
    const headroomScore = scoreParts.length
      ? Math.round((scoreParts.reduce((a, b) => a + b, 0) / scoreParts.length) * 10) / 10
      : null;

    const isLive = Boolean(rec.id === liveId && (rec.email || liveId === "default"));
    return {
      id: rec.id,
      email: rec.email || "",
      label: rec.label || "",
      display_name: rec.label ? `${rec.label}${rec.email ? ` (${rec.email})` : ""}` : (rec.email || rec.id),
      tier,
      tier_code: tierCode,
      tier_override: rec.tier_override || "auto",
      is_live: isLive,
      is_active: rec.id === activeId,
      agy_gemini_pct: agyGemPct,
      agy_claude_pct: agyClaudePct,
      gem_current_used_pct: gemCurUsed,
      gem_weekly_used_pct: gemWkUsed,
      gem_current_reset: gemOff?.current_reset || "",
      snapshot_at: snap?.fetched_at || gemOff?.synced_at || rec.updated_at || "",
      headroom_score: headroomScore,
    };
  });

  entries.sort((a, b) => {
    if (a.is_live !== b.is_live) return a.is_live ? -1 : 1;
    if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
    return String(b.snapshot_at || "").localeCompare(String(a.snapshot_at || ""));
  });

  let recommendedId = "";
  if (entries.length >= 2) {
    let bestScore = -1;
    for (const e of entries) {
      if (e.headroom_score !== null && e.headroom_score > bestScore) {
        bestScore = e.headroom_score;
        recommendedId = e.id;
      }
    }
  }

  return { accounts_summary: entries, recommended_account_id: recommendedId };
}

function buildProEntitlementsAndGeminiApp(rawData, structuredPools, accountContext) {
  const { store, activeRec, isLiveAccount, liveId, gemRec = activeRec, isGemLive = isLiveAccount } = accountContext;
  const rawPools = isLiveAccount && Array.isArray(rawData?.pools) ? rawData.pools : [];
  const clocks = computeResetClocks();
  const manualMap = activeRec?.manual_usage && typeof activeRec.manual_usage === "object" ? activeRec.manual_usage : {};
  const geminiStats = readGeminiAppUsageStats();

  const detectedTierName = String(activeRec?.detected_tier || "").trim();
  const accountEmail = activeRec?.email || "";
  const accountLabel = activeRec?.label || "";
  const tierOverride = activeRec?.tier_override || "auto";
  const tierCode = resolveTierCode(detectedTierName, tierOverride);
  const tierDetected = tierCode !== "unknown";
  const accountTier = tierDisplayName(tierCode, detectedTierName);
  const isUltra = tierCode === "ultra";
  const isFree = tierCode === "free";

  const gemDetectedTierName = String(gemRec?.detected_tier || "").trim();
  const gemTierOverride = gemRec?.tier_override || "auto";
  const gemTierCode = resolveTierCode(gemDetectedTierName, gemTierOverride);
  const gemAccountTier = tierDisplayName(gemTierCode, gemDetectedTierName);
  const gemAccountObj = {
    id: gemRec?.id || liveId,
    label: gemRec?.label || "",
    tier: gemAccountTier,
    tier_code: gemTierCode,
    tier_detected: gemTierCode !== "unknown",
    detected_tier: gemDetectedTierName,
    tier_override: gemTierOverride,
    email: gemRec?.email || "",
    is_ultra: gemTierCode === "ultra",
    is_live: Boolean(isGemLive),
    snapshot_at: isGemLive ? "" : (gemRec?.gemini_app_official?.synced_at || gemRec?.updated_at || ""),
  };

  // Tier-specific concrete caps for shared Google AI entitlements
  const flowCap = isUltra ? 25000 : (isFree ? 100 : 1000);
  const drCap = isUltra ? 200 : (isFree ? 5 : 20);
  const drPeriod = isFree ? "month" : "day";
  const colabCap = isUltra ? 400 : (isFree ? 0 : 200);
  const julesCap = isUltra ? 300 : (isFree ? 15 : 100);
  const julesConcurrency = isUltra ? 60 : (isFree ? 3 : 15);
  const storageCapGb = isUltra ? 30720 : (isFree ? 15 : 5120);
  const storageCapLabel = isUltra ? "30 TB" : (isFree ? "15 GB" : "5 TB");
  const aiStudioDefaultCreditUsd = isUltra ? 100 : (isFree ? 0 : 10);
  const benefitsMoreUrl = "https://one.google.com/benefits?g1_landing_page=2";

  // Gemini.app official dual-window quota (per-account, independent of Antigravity account) + local turn stats + A/B silent channel priority status
  const officialGem = gemRec?.gemini_app_official || null;
  const hasOfficialGem = Boolean(
    officialGem && (officialGem.current_used_pct !== null || officialGem.weekly_used_pct !== null),
  );
  const usedToday = geminiStats.turns_today;
  const webBridge = getWebBridgeStatus();
  const officialSyncedMs = officialGem?.synced_at ? Date.parse(officialGem.synced_at) : 0;
  const officialFreshAgeMs = Number.isFinite(officialSyncedMs) && officialSyncedMs > 0 ? Date.now() - officialSyncedMs : Infinity;
  const channelAOnline = Boolean(
    (webBridge.online && webBridge.tab_url) ||
    (officialGem && isChannelASource(officialGem.source) && officialFreshAgeMs < 90_000),
  );
  const channelBOnline = Boolean(
    officialGem && isChannelBSource(officialGem.source) && officialFreshAgeMs < 90_000,
  );
  const activeSilentChannel = channelAOnline ? "A" : (channelBOnline ? "B" : "none");
  const silentChannelLabel = activeSilentChannel === "A"
    ? "通道 A · Chrome 扩展无感同步"
    : (activeSilentChannel === "B"
      ? "通道 B · 客户端后台窗口无感同步"
      : "无感通道待就绪（优先 A: Chrome 扩展 / 备选 B: ⌘M 最小化 Gemini 用量窗）");
  const gemBadge = activeSilentChannel === "A"
    ? "🟢 通道 A · Web 扩展"
    : (activeSilentChannel === "B"
      ? "🟢 通道 B · 客户端后台"
      : (hasOfficialGem ? "🟡 缓存快照（A/B 未在线）" : "⚪ 待开启 A/B 无感同步"));

  const geminiApp = {
    available: geminiStats.available || hasOfficialGem,
    title: "Gemini App（Mac 客户端 & 网页）",
    badge: gemBadge,
    official_synced: hasOfficialGem,
    silent_channel: {
      active: activeSilentChannel,
      priority: "A -> B",
      channel_a_online: channelAOnline,
      channel_b_online: channelBOnline,
      label: silentChannelLabel,
    },
    local_stats_shared: !isLiveAccount,
    current_used_pct: hasOfficialGem ? officialGem.current_used_pct : null,
    current_remaining_pct:
      hasOfficialGem && officialGem.current_used_pct !== null
        ? Math.max(0, Math.round((100 - officialGem.current_used_pct) * 10) / 10)
        : null,
    current_reset: hasOfficialGem ? (officialGem.current_reset || "") : "",
    weekly_used_pct: hasOfficialGem ? officialGem.weekly_used_pct : null,
    weekly_remaining_pct:
      hasOfficialGem && officialGem.weekly_used_pct !== null
        ? Math.max(0, Math.round((100 - officialGem.weekly_used_pct) * 10) / 10)
        : null,
    weekly_reset: hasOfficialGem ? (officialGem.weekly_reset || "") : "",
    ai_credits_remaining:
      hasOfficialGem && officialGem.ai_credits_remaining !== null && officialGem.ai_credits_remaining !== undefined
        ? Number(officialGem.ai_credits_remaining)
        : null,
    updated_label: hasOfficialGem ? (officialGem.updated_label || "") : "",
    official_source: hasOfficialGem ? (officialGem.source || "gemini_app_ax") : "",
    official_synced_at: hasOfficialGem ? (officialGem.synced_at || "") : "",
    turns_5h: geminiStats.turns_5h,
    turns_today: usedToday,
    turns_24h: geminiStats.turns_24h,
    turns_7d: geminiStats.turns_7d,
    turns_30d: geminiStats.turns_30d,
    total_turns: geminiStats.total_turns,
    total_messages: geminiStats.total_messages,
    active_convs_7d: geminiStats.active_convs_7d,
    last_turn_at: geminiStats.last_turn_at,
    reset_text: clocks.dailyResetText,
  };

  const secretsSummary = readFleetSecretsSummary();
  const aiStudioProbe = getCachedAiStudioProbe();
  const gcpBillingProbe = getCachedGcpBillingProbe();

  // Pull raw statuses for adjacent pools from fleet telemetry
  const rawFlow = rawPools.find((p) => p?.pool === "flow_credits");
  const rawColab = rawPools.find((p) => p?.pool === "colab_cu");
  const rawStudio = rawPools.find((p) => p?.pool === "ai_studio_daily");
  const rawGcp = rawPools.find((p) => p?.pool === "paid_gemini_api");

  const webEntMap = (activeRec?.web_entitlements && typeof activeRec.web_entitlements === "object")
    ? activeRec.web_entitlements
    : {};
  const webEnt = (key) => {
    const rec = webEntMap[key];
    return rec && typeof rec === "object" ? rec : null;
  };

  const fmtRemainingCap = (rem, cap, unit) => {
    const r = Math.max(0, Math.round(Number(rem) * 100) / 100);
    const c = Math.max(0, Math.round(Number(cap) * 100) / 100);
    return `剩余 ${r.toLocaleString()} / ${c.toLocaleString()} ${unit}`;
  };

  // Flow / Whisk / Veo
  const flowWeb = webEnt("flow_credits");
  const flowManual = getManualRecordForPeriod(manualMap, "flow_credits", clocks.monthPeriod);
  const flowEffCap = flowWeb?.cap || flowManual?.cap || flowCap;
  const flowLivePct =
    rawFlow?.pct !== null && rawFlow?.pct !== undefined && Number.isFinite(Number(rawFlow.pct))
      ? Number(rawFlow.pct)
      : (flowWeb?.pct ?? null);
  const flowUsed = flowWeb?.used ?? flowManual?.used ?? null;
  const flowRem = flowWeb?.remaining
    ?? (flowManual?.remaining !== null && flowManual?.remaining !== undefined ? flowManual.remaining : (flowUsed !== null ? Math.max(0, flowEffCap - flowUsed) : null));
  const flowPct = flowLivePct !== null
    ? flowLivePct
    : (flowRem !== null && flowEffCap > 0 ? Math.max(0, Math.min(100, Math.round((flowRem / flowEffCap) * 1000) / 10)) : null);
  const flowMode = (flowWeb || rawFlow?.pct != null) ? "live" : (flowManual ? "manual" : "reference");

  // Colab Compute Units
  const colabWeb = webEnt("colab_cu");
  const colabManual = getManualRecordForPeriod(manualMap, "colab_cu", clocks.monthPeriod);
  const colabEffCap = colabWeb?.cap || colabManual?.cap || colabCap;
  const colabLivePct =
    rawColab?.pct !== null && rawColab?.pct !== undefined && Number.isFinite(Number(rawColab.pct))
      ? Number(rawColab.pct)
      : (colabWeb?.pct ?? null);
  const colabUsed = colabWeb?.used ?? colabManual?.used ?? null;
  const colabRem = colabWeb?.remaining
    ?? (colabManual?.remaining !== null && colabManual?.remaining !== undefined ? colabManual.remaining : (colabUsed !== null && colabEffCap > 0 ? Math.max(0, colabEffCap - colabUsed) : null));
  const colabPct = colabLivePct !== null
    ? colabLivePct
    : (colabRem !== null && colabEffCap > 0 ? Math.max(0, Math.min(100, Math.round((colabRem / colabEffCap) * 1000) / 10)) : null);
  const colabMode = (colabWeb || rawColab?.pct != null) ? "live" : (colabManual ? "manual" : "reference");

  // Deep Research
  const drWeb = webEnt("deep_research");
  const drManual = getManualRecordForPeriod(manualMap, "deep_research", drPeriod === "month" ? clocks.monthPeriod : clocks.dayPeriod);
  const drEffCap = drWeb?.cap || drManual?.cap || drCap;
  const drUsed = drWeb?.used ?? drManual?.used ?? null;
  const drRem = drWeb?.remaining
    ?? (drManual?.remaining !== null && drManual?.remaining !== undefined ? drManual.remaining : (drUsed !== null ? Math.max(0, drEffCap - drUsed) : null));
  const drPct = drWeb?.pct ?? (drRem !== null && drEffCap > 0 ? Math.max(0, Math.min(100, Math.round((drRem / drEffCap) * 1000) / 10)) : null);
  const drMode = drWeb ? "live" : (drManual ? "manual" : "reference");

  // Jules Agent
  const julesWeb = webEnt("jules_agent");
  const julesManual = getManualRecordForPeriod(manualMap, "jules_agent", clocks.dayPeriod);
  const julesEffCap = julesWeb?.cap || julesManual?.cap || julesCap;
  const julesUsed = julesWeb?.used ?? julesManual?.used ?? null;
  const julesRem = julesWeb?.remaining
    ?? (julesManual?.remaining !== null && julesManual?.remaining !== undefined ? julesManual.remaining : (julesUsed !== null ? Math.max(0, julesEffCap - julesUsed) : null));
  const julesPct = julesWeb?.pct !== undefined && julesWeb?.pct !== null
    ? julesWeb.pct
    : (julesRem !== null && julesEffCap > 0 ? Math.max(0, Math.min(100, Math.round((julesRem / julesEffCap) * 1000) / 10)) : null);
  const julesMode = julesWeb ? "live" : (julesManual ? "manual" : "reference");

  // Google One Storage
  const storageWeb = webEnt("google_one_storage");
  const storageManual = getManualRecordForPeriod(manualMap, "google_one_storage", "static");
  const storageEffCap = storageWeb?.cap || storageManual?.cap || storageCapGb;
  const storageUsedGb = storageWeb?.used ?? storageManual?.used ?? null;
  const storageRemGb = storageWeb?.remaining
    ?? (storageManual?.remaining !== null && storageManual?.remaining !== undefined ? storageManual.remaining : (storageUsedGb !== null ? Math.max(0, storageEffCap - storageUsedGb) : null));
  const storagePct = storageWeb?.pct !== null && storageWeb?.pct !== undefined
    ? storageWeb.pct
    : (storageRemGb !== null && storageEffCap > 0
        ? Math.max(0, Math.min(100, Math.round((storageRemGb / storageEffCap) * 1000) / 10))
        : null);
  const storageMode = storageWeb ? "live" : (storageManual ? "manual" : "reference");

  // AI Studio + Monthly $10 Credit / GCP Billing (merged into one clear balance card; top-level gcp_credits kept for backward compatibility)
  const gcpRaw = rawGcp || (Array.isArray(rawData?.pools) ? rawData.pools : []).find((p) => p?.pool === "paid_gemini_api") || null;
  const gcpMeta = gcpRaw?.meta || {};
  const gcpBudget = Number(gcpMeta.budget_usd || secretsSummary.paid_api_monthly_usd || gcpBillingProbe?.budget_limit_usd || 0);
  const gcpExternalUsed = Number(gcpMeta.external_used_usd ?? secretsSummary.paid_api_external_used_usd ?? 0);
  const gcpLocalUsed = Number(gcpMeta.local_used_usd || 0);
  const gcpTotalUsed = Math.round((gcpExternalUsed + gcpLocalUsed) * 100) / 100;
  const gcpRemUsd = gcpBudget > 0 ? Math.max(0, Math.round((gcpBudget - gcpTotalUsed) * 100) / 100) : null;
  const gcpRemPct = gcpRaw?.pct !== null && gcpRaw?.pct !== undefined && Number.isFinite(Number(gcpRaw.pct))
    ? Number(gcpRaw.pct)
    : (gcpBudget > 0 ? Math.max(0, Math.min(100, Math.round(((gcpBudget - gcpTotalUsed) / gcpBudget) * 1000) / 10)) : null);
  const gcpLiveSynced = Boolean(gcpMeta.gcp_synced || gcpBillingProbe?.ok);
  const gcpCardPrimary = gcpRaw?.primary && gcpRaw.primary !== "待同步 GCP 账单"
    ? String(gcpRaw.primary)
    : (gcpBudget > 0
        ? `剩余 $${gcpRemUsd.toFixed(2)} / $${gcpBudget.toFixed(gcpBudget % 1 ? 2 : 0)}${gcpTotalUsed > 0 ? `（已用 $${gcpTotalUsed.toFixed(2)}）` : ""}`
        : (gcpBillingProbe?.ok
            ? `结算账户已连通：${gcpBillingProbe.billing_account_name}`
            : (aiStudioDefaultCreditUsd > 0 ? `套餐参考：$${aiStudioDefaultCreditUsd} 赠金 / 月` : "未校准赠金余量")));
  const gcpCardBadge = gcpLiveSynced
    ? (gcpBudget > 0 ? "🟢 结算账户已连 · 已设预算" : "🟢 结算账户已连")
    : (gcpBudget > 0 ? "🔵 手动校准" : "⚪ 套餐参考 · 可校准");
  const gcpCardDetail = gcpBillingProbe?.message
    || String(gcpRaw?.detail || "官网 AI Studio 账单页可查精确余量；支持 gcloud 同步结算账户或点「校准」记录");

  const aiStudioConfigured = Boolean(secretsSummary.gemini_api_key_configured || aiStudioProbe?.configured);
  const aiStudioBudgetUsd = Number(secretsSummary.ai_studio_monthly_usd || gcpBudget || 0);
  const aiStudioUsedUsd = Number(secretsSummary.ai_studio_monthly_usd > 0 ? secretsSummary.ai_studio_used_usd : (gcpBudget > 0 ? gcpTotalUsed : 0));
  const aiStudioHasBudget = aiStudioBudgetUsd > 0;
  const aiStudioRemUsd = aiStudioHasBudget ? Math.max(0, Math.round((aiStudioBudgetUsd - aiStudioUsedUsd) * 100) / 100) : null;
  const aiStudioPct = aiStudioHasBudget
    ? Math.max(0, Math.min(100, Math.round((aiStudioRemUsd / aiStudioBudgetUsd) * 1000) / 10))
    : null;
  const aiStudioMonSynced = Boolean(aiStudioProbe?.monitoring_synced);
  const aiStudioKeyValid = Boolean(aiStudioProbe?.key_valid);
  const aiStudioMode = (aiStudioMonSynced || gcpLiveSynced)
    ? "live"
    : (aiStudioHasBudget ? "manual" : (aiStudioKeyValid ? "live" : "reference"));
  let aiStudioPrimary = aiStudioDefaultCreditUsd > 0
    ? `套餐参考：$${aiStudioDefaultCreditUsd} 赠金 / 月`
    : "未绑定 API Key";
  let aiStudioBadge = "⚪ 套餐参考 · 官网可查";
  let aiStudioDetail = "官网 AI Studio 账单页可看精确赠金余量；点「配置」可绑 Key（0-Token 探测）或录入本月已用";
  if (aiStudioMonSynced) {
    aiStudioPrimary = `今日 ${Number(aiStudioProbe.requests_today || 0).toLocaleString()} 次 · 本月 ${Number(aiStudioProbe.requests_month || 0).toLocaleString()} 次`
      + (aiStudioHasBudget ? ` · 剩余 $${aiStudioRemUsd.toFixed(2)}` : "");
    aiStudioBadge = "🟢 Cloud Monitoring 实测";
    aiStudioDetail = `项目 ${aiStudioProbe.project_id}${aiStudioProbe.model_count != null ? ` · Key 可用（${aiStudioProbe.model_count} 模型）` : ""} · 太平洋午夜重置`;
  } else if (aiStudioHasBudget) {
    aiStudioPrimary = `剩余 $${aiStudioRemUsd.toFixed(2)} / $${aiStudioBudgetUsd.toFixed(2)}`
      + (aiStudioUsedUsd > 0 ? `（已用 $${aiStudioUsedUsd.toFixed(2)}）` : "");
    aiStudioBadge = aiStudioKeyValid ? "🟢 Key 已连通 · 已校准余额" : "🔵 手动校准";
    aiStudioDetail = aiStudioConfigured
      ? `${secretsSummary.gemini_api_key_source_label || "已绑定 Key"}${secretsSummary.gemini_api_key_hint ? `（${secretsSummary.gemini_api_key_hint}）` : ""}${aiStudioProbe?.model_count != null ? ` · ${aiStudioProbe.model_count} 个可用模型` : ""}`
      : "已按 AI Studio 账单页手动校准，可点「账单 ↗」随时核对";
  } else if (aiStudioConfigured) {
    if (aiStudioProbe?.rate_limited) {
      aiStudioPrimary = "API Key 触发限流（HTTP 429）";
      aiStudioBadge = "🟠 触发限流";
      aiStudioDetail = `${secretsSummary.gemini_api_key_source_label}（${secretsSummary.gemini_api_key_hint}）· 点「用量 ↗ / 账单 ↗」查看明细`;
    } else if (aiStudioProbe?.error) {
      aiStudioPrimary = aiStudioProbe.error;
      aiStudioBadge = "🔴 Key 探测异常";
      aiStudioDetail = `${secretsSummary.gemini_api_key_source_label}（${secretsSummary.gemini_api_key_hint}）· 点「配置」重新检查`;
    } else if (aiStudioKeyValid) {
      aiStudioPrimary = (aiStudioDefaultCreditUsd > 0 ? `$${aiStudioDefaultCreditUsd} 赠金/月 · ` : "") + `Key 已连通（${aiStudioProbe.model_count ?? 0} 模型）`;
      aiStudioBadge = "🟢 Key 已连通";
      aiStudioDetail = `${secretsSummary.gemini_api_key_source_label}（${secretsSummary.gemini_api_key_hint}）· 赠金余量点「账单 ↗」查看后可点「配置」校准`;
    } else {
      aiStudioPrimary = (aiStudioDefaultCreditUsd > 0 ? `套餐参考：$${aiStudioDefaultCreditUsd} 赠金/月 · ` : "") + `已检出 Key（${secretsSummary.gemini_api_key_hint || "本地"}）`;
      aiStudioBadge = "🟡 待探测";
      aiStudioDetail = `${secretsSummary.gemini_api_key_source_label} · 点「探测」进行 0-Token 连通性检测`;
    }
  }

  // 4 balance-visible cards (has_visible_balance: true) + compact list for other benefits (has_visible_balance: false)
  const commonEntitlements = [
    {
      key: "ai_studio_daily",
      card_kind: "ai_studio",
      has_visible_balance: true,
      data_mode: aiStudioMode,
      title: "AI Studio 赠金 & 用量",
      category: "API 账单",
      unit: "USD",
      period: "month",
      cap: aiStudioHasBudget ? aiStudioBudgetUsd : (aiStudioDefaultCreditUsd || null),
      used: aiStudioHasBudget ? aiStudioUsedUsd : null,
      remaining: aiStudioRemUsd,
      pct: aiStudioPct,
      primary: rawStudio?.primary && !aiStudioConfigured && !aiStudioHasBudget ? String(rawStudio.primary) : aiStudioPrimary,
      badge: aiStudioBadge,
      reset: aiStudioMonSynced ? "太平洋午夜重置 · 账单按结算周期刷新" : "按订阅 / 结算周期刷新（以账单页为准）",
      detail: aiStudioDetail,
      trackable: true,
      configurable: true,
      url: "https://aistudio.google.com/billing",
      usage_url: "https://aistudio.google.com/usage",
      meta: {
        configured: aiStudioConfigured,
        bound: secretsSummary.gemini_api_key_bound,
        source: secretsSummary.gemini_api_key_source,
        source_label: secretsSummary.gemini_api_key_source_label,
        key_hint: secretsSummary.gemini_api_key_hint,
        key_type: secretsSummary.gemini_api_key_type,
        key_valid: aiStudioKeyValid,
        rate_limited: Boolean(aiStudioProbe?.rate_limited),
        model_count: aiStudioProbe?.model_count ?? null,
        project_id: aiStudioProbe?.project_id || secretsSummary.gcp_project_id || "",
        monitoring_synced: aiStudioMonSynced,
        requests_today: aiStudioProbe?.requests_today ?? null,
        requests_month: aiStudioProbe?.requests_month ?? null,
        monthly_usd: aiStudioBudgetUsd,
        used_usd: aiStudioUsedUsd,
        checked_at: aiStudioProbe?.checked_at || "",
        error: aiStudioProbe?.error || "",
      },
    },
    {
      key: "flow_credits",
      card_kind: "entitlement",
      has_visible_balance: true,
      data_mode: flowMode,
      title: "Flow 积分（Veo / Whisk）",
      category: "创作生成",
      unit: "积分",
      period: "month",
      cap: flowEffCap,
      used: flowUsed,
      remaining: flowRem,
      pct: flowPct,
      primary: flowWeb?.primary
        ? flowWeb.primary
        : (rawFlow?.pct != null && rawFlow?.primary
            ? String(rawFlow.primary)
            : (flowManual
                ? fmtRemainingCap(flowRem, flowEffCap, "积分")
                : `套餐参考：${flowEffCap.toLocaleString()} 积分 / 月`)),
      badge: flowWeb
        ? "🟢 网页自动同步"
        : (rawFlow?.pct != null
            ? "🟢 官方直连"
            : (flowManual
                ? `🔵 手动校准${flowManual.updated_at ? ` · ${formatShortCalibratedTime(flowManual.updated_at)}` : ""}`
                : "⚪ 官网可看余量")),
      reset: flowWeb?.reset_text || flowManual?.reset_text || "按订阅账单日每月重置（以 Flow 官网显示为准）",
      reset_custom: flowWeb?.reset_text || flowManual?.reset_text || "",
      detail: flowWeb?.detail
        || (flowManual
            ? "已按 Flow 官网剩余积分校准（按订阅账单日重置）"
            : "Flow 官网可查剩余积分与重置时间，查完后点「校准」记录"),
      trackable: true,
      url: "https://labs.google/fx/tools/flow",
    },
    {
      key: "colab_cu",
      card_kind: "entitlement",
      has_visible_balance: true,
      data_mode: colabMode,
      title: "Colab 算力单元",
      category: "算力",
      unit: "CU",
      period: "month",
      cap: colabEffCap,
      used: colabUsed,
      remaining: colabRem,
      pct: colabPct,
      primary: colabWeb?.primary
        ? colabWeb.primary
        : (rawColab?.pct != null && rawColab?.primary
            ? String(rawColab.primary)
            : (colabManual
                ? fmtRemainingCap(colabRem ?? 0, colabEffCap || colabRem || 200, "CU")
                : (colabEffCap === 0
                    ? "套餐参考：免费基础 T4（无月度 CU）"
                    : `套餐参考：${colabEffCap} 单元 / 月`))),
      badge: colabWeb
        ? "🟢 网页自动同步"
        : (rawColab?.pct != null
            ? "🟢 官方直连"
            : (colabManual
                ? `🔵 手动校准${colabManual.updated_at ? ` · ${formatShortCalibratedTime(colabManual.updated_at)}` : ""}`
                : "⚪ 官网可看余量")),
      reset: colabWeb?.reset_text || colabManual?.reset_text || "按订阅账单日发放（以 Colab 余额页为准）",
      reset_custom: colabWeb?.reset_text || colabManual?.reset_text || "",
      detail: colabWeb?.detail
        || (colabManual
            ? "已按 Colab 余额页剩余 Compute Units 校准"
            : "Colab 余额页可查剩余单元与发放周期，查完后点「校准」记录"),
      trackable: true,
      url: "https://colab.research.google.com/",
    },
    {
      key: "google_one_storage",
      card_kind: "entitlement",
      has_visible_balance: true,
      data_mode: storageMode,
      title: "Google One 存储",
      category: "云服务",
      unit: "GB",
      period: "static",
      cap: storageEffCap,
      used: storageUsedGb,
      remaining: storageRemGb,
      pct: storagePct,
      primary: storageWeb?.primary
        ? storageWeb.primary
        : (storageUsedGb !== null
            ? `已用 ${storageUsedGb} GB / ${storageCapLabel}（剩 ${Math.max(0, Math.round((storageEffCap - storageUsedGb) * 10) / 10)} GB）`
            : `套餐参考：${storageCapLabel} 云存储`),
      badge: storageWeb
        ? "🟢 网页自动同步"
        : (storageManual
            ? `🔵 手动校准${storageManual.updated_at ? ` · ${formatShortCalibratedTime(storageManual.updated_at)}` : ""}`
            : "⚪ 官网可看已用"),
      reset: isFree ? "基础云空间" : "Drive / Gmail / 相册共享 · 含 Workspace AI",
      detail: storageWeb?.detail || "one.google.com 可看精确已用空间，查完后点「校准」记录",
      trackable: true,
      url: "https://one.google.com/storage",
    },
    // --- Other plan benefits (official site does not expose exact remaining counts; shown as compact summary list) ---
    {
      key: "gemini_flagship_quota",
      card_kind: "benefit_item",
      has_visible_balance: false,
      data_mode: "reference",
      title: "Gemini 旗舰模型",
      category: "模型额度",
      unit: "",
      period: "static",
      cap: null,
      used: null,
      remaining: null,
      pct: null,
      primary: isUltra ? "最高旗舰额度（5h + 周池）" : (isFree ? "标准免费额度" : "4× 免费额度（5h 刷新 + 周上限）"),
      badge: "⚪ 不显示精确余量",
      reset: "",
      detail: "官网只显示重置时间与使用进度",
      trackable: false,
      url: "https://gemini.google.com/",
    },
    {
      key: "jules_agent",
      card_kind: "benefit_item",
      has_visible_balance: false,
      data_mode: julesMode,
      title: "Jules 异步 Agent",
      category: "研发编码",
      unit: "任务",
      period: "day",
      cap: julesEffCap,
      used: julesUsed,
      remaining: julesRem,
      pct: julesPct,
      primary: `约 ${julesEffCap} 任务 / 日 · ${julesConcurrency} 并发`,
      badge: "⚪ 不显示精确余量",
      reset: clocks.dailyResetText,
      detail: "GitHub 仓库云端异步修 Bug、写测试并提 PR",
      trackable: false,
      url: "https://jules.google.com/",
    },
    {
      key: "deep_research",
      card_kind: "benefit_item",
      has_visible_balance: false,
      data_mode: drMode,
      title: "Deep Research",
      category: "研究分析",
      unit: "份",
      period: drPeriod,
      cap: drEffCap,
      used: drUsed,
      remaining: drRem,
      pct: drPct,
      primary: `约 ${drEffCap} 份 / ${drPeriod === "month" ? "月" : "日"}`,
      badge: "⚪ 不显示精确余量",
      reset: drPeriod === "month" ? "按订阅周期每月刷新" : clocks.dailyResetText,
      detail: "多步联网检索与结构化长报告生成",
      trackable: false,
      url: "https://gemini.google.com/",
    },
    {
      key: "notebooklm",
      card_kind: "benefit_item",
      has_visible_balance: false,
      data_mode: "reference",
      title: "NotebookLM",
      category: "知识库",
      unit: "",
      period: "static",
      cap: null,
      used: null,
      remaining: null,
      pct: null,
      primary: isUltra ? "最高扩容（全量问答与音频）" : (isFree ? "100 本 · 50 来源/本" : "500 本 · 300 来源/本"),
      badge: "⚪ 不显示精确余量",
      reset: "",
      detail: "多文档知识库问答与音频概览",
      trackable: false,
      url: "https://notebooklm.google.com/",
    },
    {
      key: "google_store_rebate",
      card_kind: "benefit_item",
      has_visible_balance: false,
      data_mode: "reference",
      title: "Google 商店返利",
      category: "会员福利",
      unit: "",
      period: "static",
      cap: null,
      used: null,
      remaining: null,
      pct: null,
      primary: isFree ? "仅会员包含" : "10% 返利",
      badge: "⚪ 会员福利",
      reset: "",
      detail: "Google Store 购物返积分",
      trackable: false,
      url: "https://store.google.com/",
    },
    {
      key: "youtube_premium",
      card_kind: "benefit_item",
      has_visible_balance: false,
      data_mode: "reference",
      title: "YouTube Premium",
      category: "会员福利",
      unit: "",
      period: "static",
      cap: null,
      used: null,
      remaining: null,
      pct: null,
      primary: isUltra
        ? "完整版个人会员（免广告 & 后台播放）"
        : (isFree ? "仅会员包含" : "Premium Lite（去广告观看）"),
      badge: "⚪ 会员福利",
      reset: "",
      detail: isUltra ? "随 Google AI Ultra 附赠完整版个人会员" : "Google AI Pro 含 YouTube Premium Lite 去广告观看",
      trackable: false,
      url: "https://www.youtube.com/premium",
    },
  ];

  // Ultra-exclusive entitlements separated clearly from common entitlements
  const exclusiveEntitlements = [
    {
      key: "ultra_deep_think",
      title: "Gemini Deep Think 深度推理",
      required_tier: "Google AI Ultra",
      included: isUltra,
      primary: isUltra ? "已激活 · Ultra 专属高阶推理" : "仅 Ultra 包含",
      badge: isUltra ? "🟢 Ultra 已激活" : "🔒 Ultra 专属",
      detail: "面向复杂数学、代码与科研的增强多路径推理模式",
      url: "https://gemini.google.com/",
    },
    {
      key: "ultra_project_mariner",
      title: "Project Mariner 浏览器代理",
      required_tier: "Google AI Ultra",
      included: isUltra,
      primary: isUltra ? "已激活 · 最高 10 并发网页任务" : "仅 Ultra 包含",
      badge: isUltra ? "🟢 Ultra 已激活" : "🔒 Ultra 专属",
      detail: "云端多任务自主浏览与网页操作代理",
      url: "https://labs.google/mariner",
    },
    {
      key: "ultra_youtube_premium",
      title: "YouTube Premium 完整版（Ultra 升级）",
      required_tier: "Google AI Ultra",
      included: isUltra,
      primary: isUltra ? "已激活 · 完整版（含后台播放 & Music）" : "Ultra 升级完整版（Pro 含 Lite）",
      badge: isUltra ? "🟢 Ultra 已激活" : "🔒 Ultra 升级",
      detail: "Google AI Pro 已含 Premium Lite，升级 Ultra 解锁完整版免广告、后台播放与 YouTube Music",
      url: "https://www.youtube.com/premium",
    },
  ];

  const activeAgyPools = isLiveAccount
    ? structuredPools.filter((p) => p.pool === "agy_gemini_weekly" || p.pool === "agy_claude_5h")
    : (Array.isArray(activeRec?.agy_snapshot?.agy_pools) ? activeRec.agy_snapshot.agy_pools : []);
  const { accounts_summary, recommended_account_id } = buildAccountsSummaryList(store, liveId, activeRec?.id || liveId);

  const notifyConfig = loadQuotaNotifyConfig();
  const rawDeepseek = (Array.isArray(rawData?.pools) ? rawData.pools : []).find((p) => p?.pool === "deepseek_api") || null;
  const dsLedger = rawData?.deepseek_ledger || rawDeepseek?.meta?.ledger || {
    provider: "deepseek",
    today: { calls: 0, prompt_tokens: 0, completion_tokens: 0, cache_hit_tokens: 0, cost_usd: 0 },
    d7: { calls: 0, prompt_tokens: 0, completion_tokens: 0, cache_hit_tokens: 0, cost_usd: 0 },
    all_time: { calls: 0, prompt_tokens: 0, completion_tokens: 0, cache_hit_tokens: 0, cost_usd: 0 },
  };
  const dsSnap = secretsSummary.deepseek_key_configured ? loadDeepSeekBalanceSnapshot() : null;
  let dsBalances = Array.isArray(dsSnap?.balances) && dsSnap.balances.length ? dsSnap.balances : [];
  if (!dsBalances.length && rawDeepseek?.meta?.balance !== undefined && rawDeepseek?.meta?.balance !== null) {
    const balNum = Number(rawDeepseek.meta.balance);
    const curr = String(rawDeepseek.meta.currency || "USD").trim().toUpperCase() || "USD";
    if (Number.isFinite(balNum)) {
      dsBalances = [
        {
          currency: curr,
          symbol: currencySymbol(curr),
          total_balance: balNum,
          topped_up_balance: null,
          granted_balance: null,
          formatted_total: formatMoneyAmount(balNum, curr),
          formatted_topped_up: "",
          formatted_granted: "",
        },
      ];
    }
  }
  const dsConfigured = Boolean(rawDeepseek?.meta?.configured || secretsSummary.deepseek_key_configured);
  const dsLive = Boolean(dsSnap?.live || rawDeepseek?.meta?.live);
  const dsHasBalance = dsConfigured && dsBalances.length > 0;
  const dsTotalDisplay = dsHasBalance ? dsBalances.map((b) => b.formatted_total).join(" · ") : "";
  const dsFirstBal = dsHasBalance ? dsBalances[0] : null;
  const dsError = dsConfigured && !dsLive ? String(dsSnap?.error || "") : "";
  const dsBadge = !dsConfigured
    ? "⚪ 未配置 DEEPSEEK_API_KEY"
    : (dsLive
      ? "🟢 官方实时余额"
      : (dsHasBalance ? "🟡 余额快照" : "🟡 余额查询暂不可用"));
  const deepseekCard = {
    title: "DeepSeek · 官方 API 余额与账本",
    configured: dsConfigured,
    live: dsLive,
    has_balance: dsHasBalance,
    is_available: dsSnap?.is_available !== false,
    balances: dsBalances,
    total_display: dsTotalDisplay,
    topped_up_display: dsFirstBal?.formatted_topped_up || "",
    granted_display: dsFirstBal?.formatted_granted || "",
    fetched_at: dsSnap?.fetched_at || "",
    error: dsError,
    badge: dsBadge,
    primary: dsTotalDisplay || (dsConfigured ? "余额待同步" : "未配置 Key"),
    detail: !dsConfigured
      ? "配置 DeepSeek 官方 API Key 后自动查询账户余额（¥ / $）、充值余额与赠金明细"
      : (dsError
        ? `余额接口提示：${dsError}`
        : `今日账本 ${Number(dsLedger?.today?.calls || 0)} 次（$${Number(dsLedger?.today?.cost_usd || 0).toFixed(4)}）· 近 7 天 $${Number(dsLedger?.d7?.cost_usd || 0).toFixed(4)}`),
    base_url: secretsSummary.deepseek_base_url,
    ledger: dsLedger,
  };

  const gcpCreditsCard = {
    title: "Google Cloud / Gemini 赠金池",
    synced: gcpLiveSynced,
    sync_cli_available: Boolean(rawData?.capabilities?.gcp_sync_cli || gcpBillingProbe?.gcloud_installed),
    badge: gcpCardBadge,
    primary: gcpCardPrimary,
    detail: gcpCardDetail,
    pct: gcpRemPct,
    budget_usd: gcpBudget,
    local_used_usd: gcpLocalUsed,
    external_used_usd: gcpExternalUsed,
    billing_account_name: gcpBillingProbe?.billing_account_name || "",
    billing_account_id: gcpBillingProbe?.billing_account_id || secretsSummary.gcp_billing_account_id || "",
  };

  // Compute currently-active low-quota alerts for the in-app list.
  // Actual desktop push (tier crossing / cooldown / re-arm) is decided by
  // quota_alerts.js in the quota route; this list only mirrors "below
  // threshold right now". Empty pool selection = monitor all pools.
  const lowAlerts = [];
  const selectedPoolSet = new Set(Array.isArray(notifyConfig.selected_pools) ? notifyConfig.selected_pools : []);
  const winMode = notifyConfig.window_mode || "both";
  const poolWinModes = (notifyConfig.pool_window_modes && typeof notifyConfig.pool_window_modes === "object")
    ? notifyConfig.pool_window_modes
    : {};
  const matchWindow = (poolId, kind) => {
    const eff = poolWinModes[poolId] || winMode;
    return eff === "both" || eff === kind;
  };
  const fallbackThreshold = Number.isFinite(Number(notifyConfig.threshold_pct)) ? Number(notifyConfig.threshold_pct) : 20;
  const poolThresholdsMap = (notifyConfig.pool_thresholds_pct && typeof notifyConfig.pool_thresholds_pct === "object")
    ? notifyConfig.pool_thresholds_pct
    : {};
  const thresholdForPool = (poolId) => {
    const v = Number(poolThresholdsMap[poolId]);
    return Number.isFinite(v) ? v : fallbackThreshold;
  };
  if (isLiveAccount && notifyConfig.enabled) {
    for (const p of activeAgyPools) {
      if (selectedPoolSet.size > 0 && !selectedPoolSet.has(p.pool)) continue;
      const poolLimit = thresholdForPool(p.pool);
      for (const w of Array.isArray(p.windows) ? p.windows : []) {
        if (!matchWindow(p.pool, w.kind)) continue;
        if (w.pct !== null && w.pct !== undefined && Number.isFinite(Number(w.pct)) && Number(w.pct) <= poolLimit) {
          lowAlerts.push({
            id: `${p.pool}_${w.kind}`,
            pool: p.pool,
            window: w.kind,
            title: `${p.title} ${w.label}偏低`,
            body: `仅剩 ${Number(w.pct).toFixed(1)}%（已跌破 ${poolLimit}% 阈值${w.reset ? `，${w.reset}` : ""}），建议切换至其他模型池或账号。`,
            pct: Number(w.pct),
            threshold_pct: poolLimit,
          });
        }
      }
    }
    if ((selectedPoolSet.size === 0 || selectedPoolSet.has("gemini_app")) && geminiApp.official_synced) {
      const gemLimit = thresholdForPool("gemini_app");
      if (matchWindow("gemini_app", "5h") && geminiApp.current_remaining_pct !== null && geminiApp.current_remaining_pct <= gemLimit) {
        lowAlerts.push({
          id: "gemini_app_5h",
          pool: "gemini_app",
          window: "5h",
          title: "Gemini App 5h 滚动用量偏低",
          body: `仅剩 ${geminiApp.current_remaining_pct}%（已用 ${geminiApp.current_used_pct}%，已跌破 ${gemLimit}% 阈值${geminiApp.current_reset ? `，重置时间 ${geminiApp.current_reset}` : ""}）。`,
          pct: geminiApp.current_remaining_pct,
          threshold_pct: gemLimit,
        });
      }
      if (matchWindow("gemini_app", "weekly") && geminiApp.weekly_remaining_pct !== null && geminiApp.weekly_remaining_pct <= gemLimit) {
        lowAlerts.push({
          id: "gemini_app_weekly",
          pool: "gemini_app",
          window: "weekly",
          title: "Gemini App 每周限额偏低",
          body: `仅剩 ${geminiApp.weekly_remaining_pct}%（已用 ${geminiApp.weekly_used_pct}%，已跌破 ${gemLimit}% 阈值${geminiApp.weekly_reset ? `，重置时间 ${geminiApp.weekly_reset}` : ""}）。`,
          pct: geminiApp.weekly_remaining_pct,
          threshold_pct: gemLimit,
        });
      }
    }
  }

  const agyAccountObj = {
    id: activeRec?.id || liveId,
    label: accountLabel,
    tier: accountTier,
    tier_code: tierCode,
    tier_detected: tierDetected,
    detected_tier: detectedTierName,
    tier_override: tierOverride,
    email: accountEmail,
    is_ultra: isUltra,
    is_live: isLiveAccount,
    snapshot_at: isLiveAccount ? "" : (activeRec?.agy_snapshot?.fetched_at || ""),
  };

  return {
    account: agyAccountObj,
    agy_account: agyAccountObj,
    gemini_app_account: gemAccountObj,
    accounts_summary,
    recommended_account_id,
    agy_pools: activeAgyPools,
    gemini_app: geminiApp,
    deepseek: deepseekCard,
    gcp_credits: gcpCreditsCard,
    quota_config: {
      ...secretsSummary,
      notify: notifyConfig,
      wakeup_cli_available: Boolean(rawData?.capabilities?.wakeup_cli),
    },
    wakeup_states: getWakeupStates(),
    low_alerts: lowAlerts,
    entitlements: commonEntitlements,
    benefits_more_url: benefitsMoreUrl,
    exclusive_entitlements: exclusiveEntitlements,
    // Keep legacy alias for backward compatibility
    pro_entitlements: commonEntitlements,
    clocks: {
      daily_reset: clocks.dailyResetText,
      monthly_reset: clocks.monthlyResetText,
      days_left_in_month: clocks.daysLeft,
    },
  };
}
function cleanShortTitle(poolId, rawTitle) {
  const id = String(poolId || "").toLowerCase();
  if (id === "agy_gemini_weekly") return "Antigravity 额度";
  if (id === "agy_claude_5h") return "AGY 内置 Claude 5.5 / OSS 池";
  if (id === "ai_studio_daily") return "AI Studio 每日池";
  if (id === "paid_gemini_api") return "Gemini 付费赠金池";
  if (id === "deepseek_api") return "DeepSeek API";
  if (id === "colab_cu") return "Colab L4 GPU";
  return String(rawTitle || poolId || "").trim();
}

export function formatQuotaSnapshot(rawData, source = "embedded_fleet_cli", { accountId = "", fetchedAt = "" } = {}) {
  const safeRaw = rawData && typeof rawData === "object" ? rawData : {};
  const rawPools = Array.isArray(safeRaw.pools) ? safeRaw.pools : [];
  const nowIso = fetchedAt || new Date().toISOString();
  const geminiPool =
    rawPools.find((p) => String(p?.pool || "").toLowerCase().includes("gemini") && !String(p?.pool || "").includes("paid")) ||
    rawPools.find((p) => String(p?.pool || "").toLowerCase().includes("gemini")) ||
    rawPools[0] ||
    null;

  const primary = String(geminiPool?.primary || "").trim();
  const primaryPct = primary && Number.isFinite(Number(geminiPool?.pct))
    ? Number(geminiPool.pct)
    : primary && Number.isFinite(Number(geminiPool?.pct_5h))
      ? Number(geminiPool.pct_5h)
      : primary && Number.isFinite(Number(geminiPool?.pct_weekly))
        ? Number(geminiPool.pct_weekly)
        : null;

  const claudePool = rawPools.find((p) => String(p?.pool || "").toLowerCase().includes("claude")) || null;
  const claudePct = claudePool && Number.isFinite(Number(claudePool.pct)) ? Number(claudePool.pct) : null;

  const structuredPools = primary
    ? rawPools
        .filter((p) => {
          const id = String(p?.pool || "").toLowerCase();
          if (id === "gdrive_bus") return false;
          if (id === "agy_gemini_weekly" || id === "agy_claude_5h" || id === "ai_studio_daily") return true;
          if (Array.isArray(p?.windows) && p.windows.length > 0) return true;
          if (p?.pct !== null && p?.pct !== undefined && Number.isFinite(Number(p.pct))) return true;
          if (id === "deepseek_api" && p?.meta?.configured) return true;
          return false;
        })
        .slice(0, 6)
        .map((p) => ({
          pool: String(p?.pool || ""),
          title: cleanShortTitle(p?.pool, p?.title),
          full_title: String(p?.title || p?.pool || "").trim(),
          primary: String(p?.primary || "").trim(),
          badge: String(p?.badge || "").trim(),
          detail: String(p?.detail || "").trim(),
          pct: p?.pct !== null && p?.pct !== undefined && Number.isFinite(Number(p.pct)) ? Number(p.pct) : null,
          pct_5h: p?.pct_5h !== null && p?.pct_5h !== undefined && Number.isFinite(Number(p.pct_5h)) ? Number(p.pct_5h) : null,
          pct_weekly:
            p?.pct_weekly !== null && p?.pct_weekly !== undefined && Number.isFinite(Number(p.pct_weekly))
              ? Number(p.pct_weekly)
              : null,
          windows: Array.isArray(p?.windows)
            ? p.windows.map((w) => ({
                kind: String(w?.kind || ""),
                label: String(w?.label || w?.kind || ""),
                pct: w?.pct !== null && w?.pct !== undefined && Number.isFinite(Number(w.pct)) ? Number(w.pct) : null,
                reset: String(w?.reset || ""),
                idle_unstarted: Boolean(w?.idle_unstarted),
              }))
            : [],
          families: Array.isArray(p?.meta?.families) ? p.meta.families.map((f) => String(f)).filter(Boolean) : [],
          model_count: Number(p?.meta?.model_count || (Array.isArray(p?.meta?.families) ? p.meta.families.length : 0)),
        }))
    : [];

  const advisor = (Array.isArray(safeRaw.advisor) ? safeRaw.advisor : [])
    .filter((a) => a && a.title)
    .slice(0, 4)
    .map((a) => ({
      severity: String(a.severity || "info"),
      pool: String(a.pool || "").trim(),
      title: String(a.title || "").trim(),
      action: String(a.action || "").trim(),
      command: String(a.command || "").trim(),
    }));

  const routingAdvice = primary ? buildRoutingAdvice(safeRaw) : null;
  const hoverParts = primary ? [`Gemini ${primary}`] : [];
  if (primary && claudePool?.primary) hoverParts.push(`Claude ${claudePool.primary}`);

  const { store, liveId } = syncLiveTelemetryToAccountsStore(safeRaw, structuredPools, routingAdvice, nowIso, {
    pct: primaryPct,
    claude_pct: claudePct,
    label: primary ? `Gemini ${primary}` : "",
    title: hoverParts.join(" · "),
  });

  const activeId = resolveTargetAccountId(store, accountId, "antigravity");
  const activeRec = store.accounts[activeId] || ensureAccountRecord(store, activeId);
  const isLiveAccount = activeId === liveId;
  const gemActiveId = resolveTargetAccountId(store, accountId, "gemini_app");
  const gemRec = store.accounts[gemActiveId] || activeRec;
  const isGemLive = gemActiveId === liveId;

  const dashboard = buildProEntitlementsAndGeminiApp(safeRaw, structuredPools, {
    store,
    activeRec,
    isLiveAccount,
    liveId,
    gemRec,
    isGemLive,
  });

  if (!isLiveAccount) {
    const snap = activeRec?.agy_snapshot || null;
    return {
      ok: true,
      available: Boolean(snap && Array.isArray(snap.pools) && snap.pools.length),
      source: snap ? "account_snapshot" : "account_profile",
      fetched_at: snap?.fetched_at || nowIso,
      pct: snap?.pct ?? null,
      claude_pct: snap?.claude_pct ?? null,
      label: snap?.label || (activeRec.label || activeRec.email || activeRec.id),
      title: snap?.title || (activeRec.email || activeRec.label || "历史快照"),
      pools: Array.isArray(snap?.pools) ? snap.pools : [],
      routing_advice: snap?.routing_advice || null,
      advisor: [],
      ...dashboard,
    };
  }

  if (!primary) {
    return {
      ok: true,
      available: false,
      source,
      fetched_at: nowIso,
      pools: [],
      routing_advice: null,
      advisor: [],
      ...dashboard,
    };
  }

  return {
    ok: true,
    available: true,
    source,
    fetched_at: nowIso,
    pct: primaryPct,
    claude_pct: claudePct,
    label: `Gemini ${primary}`,
    title: hoverParts.join(" · "),
    pools: structuredPools,
    routing_advice: routingAdvice,
    advisor,
    ...dashboard,
  };
}

async function fetchRawFromCustomQuotaUrl(quotaUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1800);
  try {
    const res = await fetch(quotaUrl, { signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    return { rawData: data, source: "custom_quota_url", fetchedAt: new Date().toISOString() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRawFromEmbeddedFleetCli() {
  const fleetCli = resolveFleetCliPath();
  if (!fleetCli) return null;
  const pythonBin = resolvePythonBin();
  try {
    const { stdout } = await execFileAsync(pythonBin, [fleetCli, "refresh-telemetry"], {
      timeout: 12_000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    const parsed = JSON.parse(String(stdout || "{}"));
    return { rawData: parsed, source: "embedded_fleet_cli", fetchedAt: new Date().toISOString() };
  } catch {
    return null;
  }
}

async function probeFreshRawTelemetry() {
  const secretsRaw = readFleetSecretsRawMap();
  // Fire external network probes (DeepSeek / AI Studio) in the background so local quota first-paint is never blocked by WAN latency.
  if (readDeepSeekCredentials().apiKey) {
    void refreshDeepSeekBalanceLive().catch(() => null);
  }
  if (resolveAiStudioApiKey(secretsRaw).apiKey) {
    void probeAiStudioLive({ secretsMap: secretsRaw, force: false }).catch(() => null);
  }

  const customUrl = String(process.env.MAC_MCP_QUOTA_URL || "").trim();
  if (customUrl) {
    const fromUrl = await fetchRawFromCustomQuotaUrl(customUrl);
    if (fromUrl) return fromUrl;
  }

  const fromCli = await fetchRawFromEmbeddedFleetCli();
  if (fromCli) return fromCli;

  const fromNativeAgy = await probeAntigravityNativeTelemetry().catch(() => null);
  if (fromNativeAgy) return fromNativeAgy;

  return { rawData: {}, source: "none", fetchedAt: new Date().toISOString() };
}

export async function getCooperationQuota({ force = false, accountId = "" } = {}) {
  const now = Date.now();
  const isFresh = cachedLiveRaw && now - cachedAtMs < CACHE_TTL_MS;

  if (!force && isFresh) {
    const projected = formatQuotaSnapshot(cachedLiveRaw.rawData, cachedLiveRaw.source, {
      accountId,
      fetchedAt: cachedLiveRaw.fetchedAt,
    });
    return { ...projected, cached: true };
  }

  if (!force && cachedLiveRaw) {
    if (!inflightPromise) {
      inflightPromise = probeFreshRawTelemetry()
        .then((res) => {
          if (res?.source !== "none" || !cachedLiveRaw || cachedLiveRaw.source === "none") {
            cachedLiveRaw = res;
            cachedAtMs = Date.now();
          }
          return res;
        })
        .finally(() => {
          inflightPromise = null;
        });
    }
    const projected = formatQuotaSnapshot(cachedLiveRaw.rawData, cachedLiveRaw.source, {
      accountId,
      fetchedAt: cachedLiveRaw.fetchedAt,
    });
    return { ...projected, cached: true, refreshing: true };
  }

  if (!inflightPromise) {
    inflightPromise = probeFreshRawTelemetry()
      .then((res) => {
        cachedLiveRaw = res;
        cachedAtMs = Date.now();
        return res;
      })
      .finally(() => {
        inflightPromise = null;
      });
  }

  const freshRaw = await inflightPromise;
  const projected = formatQuotaSnapshot(freshRaw.rawData, freshRaw.source, {
    accountId,
    fetchedAt: freshRaw.fetchedAt,
  });
  return { ...projected, cached: false };
}

export function resetQuotaCache() {
  cachedLiveRaw = null;
  cachedAtMs = 0;
  inflightPromise = null;
  resetEntitlementTelemetryCaches();
}
