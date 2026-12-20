// Real telemetry probes for Google ecosystem entitlement cards:
// 1) Gemini CLI local logs (~/.gemini/tmp/*/logs.json & chats/session-*.json)
// 2) AI Studio API Key health/model probe (0-token GET /v1beta/models) + optional Cloud Monitoring
// 3) Google Cloud Billing / Budgets probe (via local gcloud ADC/OAuth token if logged in)
// Security: secrets/keys are never returned to callers or written to logs.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { homeDir } from "../platform.js";
import { hasAccountSecret, setAccountSecret } from "./providers.js";

const execFileAsync = promisify(execFile);

export const AI_STUDIO_KEYCHAIN_REF = "keychain:quota:ai_studio_api_key";
const COOP_KEYCHAIN_SERVICE = "com.gemini.cooperation.providers";
const GEMINI_API_CLI_KEYCHAIN_SERVICE = "gemini-api";
const GEMINI_API_CLI_KEYCHAIN_ACCOUNT = "api-key";

const PROBE_CACHE_TTL_MS = 5 * 60_000;
let aiStudioCache = null; // { data, cachedAtMs }
let gcpBillingCache = null; // { data, cachedAtMs }
let geminiCliCache = null; // { data, cachedAtMs, geminiHome }

/**
 * Compute the exact UTC millisecond timestamp of the most recent Pacific Midnight
 * (America/Los_Angeles 00:00:00), which is when Google AI Studio & Gemini CLI daily quotas reset.
 */
export function getLatestPacificMidnightMs(nowMs = Date.now()) {
  try {
    const now = new Date(nowMs);
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    const h = Number(parts.hour || 0) % 24;
    const m = Number(parts.minute || 0);
    const s = Number(parts.second || 0);
    const elapsedSec = h * 3600 + m * 60 + s;
    const candidate = Math.floor((nowMs - elapsedSec * 1000) / 1000) * 1000;
    return candidate;
  } catch {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
}

export function getStartOfMonthIso(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0)).toISOString();
}

function resolveGeminiHome(explicitHome = "") {
  if (explicitHome) return explicitHome;
  if (process.env.GC_GEMINI_HOME) return process.env.GC_GEMINI_HOME;
  return path.join(homeDir(), ".gemini");
}

function isIsolatedTestMode() {
  return Boolean(process.env.GC_PROVIDERS_DIR || process.env.GC_DISABLE_HOST_KEYCHAIN === "1");
}

export function decodeKeychainSecret(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const prefix = "go-keyring-base64:";
  if (s.startsWith(prefix)) {
    try {
      return Buffer.from(s.slice(prefix.length), "base64").toString("utf8").trim();
    } catch {
      return "";
    }
  }
  return s;
}

function readKeychainSecretRaw(service, account) {
  if (process.platform !== "darwin") return "";
  try {
    const raw = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2500 },
    ).trim();
    return decodeKeychainSecret(raw);
  } catch {
    return "";
  }
}

function readGeminiApiCliConfigKey() {
  try {
    const cfgPath = path.join(homeDir(), ".config", "gemini-api", "config.yaml");
    if (!fs.existsSync(cfgPath)) return "";
    const raw = fs.readFileSync(cfgPath, "utf8");
    const m = raw.match(/^\s*api[_-]?key\s*:\s*['"]?([^\s'"#]+)['"]?/im);
    return m ? String(m[1] || "").trim() : "";
  } catch {
    return "";
  }
}

function readProviderFileSecretFallback(ref) {
  try {
    const dir = process.env.GC_PROVIDERS_DIR || path.join(homeDir(), ".gemini-cooperation");
    const p = path.join(dir, "provider-secrets.json");
    if (!fs.existsSync(p)) return "";
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return String(parsed?.[ref] || "").trim();
  } catch {
    return "";
  }
}

export function saveAiStudioApiKey(apiKey) {
  const clean = String(apiKey || "").trim();
  setAccountSecret(AI_STUDIO_KEYCHAIN_REF, clean);
  aiStudioCache = null;
  return { ok: true, configured: Boolean(clean) };
}

export function clearAiStudioApiKey() {
  setAccountSecret(AI_STUDIO_KEYCHAIN_REF, "");
  aiStudioCache = null;
  return { ok: true, configured: false };
}

export function classifyGeminiApiKey(rawKey) {
  const k = String(rawKey || "").trim();
  if (!k) return { key_type: "", key_hint: "" };
  const key_type = k.startsWith("AQ.")
    ? "auth_key"
    : (k.startsWith("AIza") ? "standard_key" : "custom_key");
  const prefix = k.slice(0, 4);
  const suffix = k.length >= 10 ? k.slice(-4) : "";
  const key_hint = suffix ? `${prefix}…${suffix}` : `${prefix}…`;
  return { key_type, key_hint };
}

/**
 * Resolve Gemini / AI Studio API Key from local secure storage without leaking the secret.
 * Priority:
 * 1) Cooperation Keychain / Vault (`keychain:quota:ai_studio_api_key`)
 * 2) Cooperation secrets.env (`GEMINI_API_KEY` / `GOOGLE_API_KEY`)
 * 3) Process environment (`GEMINI_API_KEY` / `GOOGLE_API_KEY`)
 * 4) Local `gemini-api` CLI macOS Keychain (`gemini-api` / `api-key`) or `~/.config/gemini-api/config.yaml`
 */
export function resolveAiStudioApiKey(secretsMap = {}) {
  // 1) Cooperation-stored key (Keychain or isolated file vault)
  if (hasAccountSecret(AI_STUDIO_KEYCHAIN_REF)) {
    const key = !isIsolatedTestMode() && process.platform === "darwin"
      ? (readKeychainSecretRaw(COOP_KEYCHAIN_SERVICE, AI_STUDIO_KEYCHAIN_REF) || readProviderFileSecretFallback(AI_STUDIO_KEYCHAIN_REF))
      : readProviderFileSecretFallback(AI_STUDIO_KEYCHAIN_REF);
    if (key) {
      return {
        apiKey: key,
        source: "cooperation_vault",
        source_label: "已绑定 Key（钥匙串）",
        ...classifyGeminiApiKey(key),
      };
    }
  }
  // 2) Cooperation secrets.env
  const fromSecrets = String(secretsMap.GEMINI_API_KEY || secretsMap.GOOGLE_API_KEY || "").trim();
  if (fromSecrets) {
    return {
      apiKey: fromSecrets,
      source: "secrets_env",
      source_label: "已绑定 Key（本地 secrets.env）",
      ...classifyGeminiApiKey(fromSecrets),
    };
  }
  // 3) Process env
  const fromEnv = String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  if (fromEnv) {
    return {
      apiKey: fromEnv,
      source: "env",
      source_label: "环境变量 GEMINI_API_KEY",
      ...classifyGeminiApiKey(fromEnv),
    };
  }
  // 4) Local gemini-api CLI Keychain / config.yaml (read-only reuse; disabled in isolated tests)
  if (!isIsolatedTestMode()) {
    const cliKey = readKeychainSecretRaw(GEMINI_API_CLI_KEYCHAIN_SERVICE, GEMINI_API_CLI_KEYCHAIN_ACCOUNT)
      || readGeminiApiCliConfigKey();
    if (cliKey) {
      return {
        apiKey: cliKey,
        source: "gemini_api_cli_keychain",
        source_label: "自动复用 gemini-api 钥匙串 Key",
        ...classifyGeminiApiKey(cliKey),
      };
    }
  }
  return { apiKey: "", source: "", source_label: "", key_type: "", key_hint: "" };
}

/**
 * Scan local @google/gemini-cli logs (~/.gemini/tmp/<project>/logs.json and chats/session-*.json)
 * to estimate requests used since the latest Pacific Midnight (and last 7 days).
 */
export function readGeminiCliLocalStats({ geminiHome = "", nowMs = Date.now(), force = false } = {}) {
  const root = resolveGeminiHome(geminiHome);
  if (!force && geminiCliCache && geminiCliCache.geminiHome === root && nowMs - geminiCliCache.cachedAtMs < 30_000) {
    return geminiCliCache.data;
  }

  const tmpDir = path.join(root, "tmp");
  const pacificMidnightMs = getLatestPacificMidnightMs(nowMs);
  const localMidnight = new Date(nowMs);
  localMidnight.setHours(0, 0, 0, 0);
  const localMidnightMs = localMidnight.getTime();
  const sevenDaysAgoMs = nowMs - 7 * 86400_000;

  let hasCliDir = false;
  let logFilesScanned = 0;
  let chatFilesScanned = 0;
  let callsTodayPacific = 0;
  let callsLocalToday = 0;
  let calls7d = 0;
  let tokensToday = 0;
  let lastCallMs = 0;
  const seenKeys = new Set();

  const recordTurn = (tsMs, dedupKey = "", tokens = 0) => {
    if (!Number.isFinite(tsMs) || tsMs <= 0 || tsMs > nowMs + 60_000) return;
    if (dedupKey) {
      if (seenKeys.has(dedupKey)) return;
      seenKeys.add(dedupKey);
    }
    if (tsMs > lastCallMs) lastCallMs = tsMs;
    if (tsMs >= pacificMidnightMs) {
      callsTodayPacific += 1;
      if (Number.isFinite(tokens) && tokens > 0) tokensToday += tokens;
    }
    if (tsMs >= localMidnightMs) callsLocalToday += 1;
    if (tsMs >= sevenDaysAgoMs) calls7d += 1;
  };

  try {
    if (fs.existsSync(tmpDir) && fs.statSync(tmpDir).isDirectory()) {
      hasCliDir = true;
      const projectEntries = fs.readdirSync(tmpDir, { withFileTypes: true });
      for (const ent of projectEntries) {
        if (!ent.isDirectory()) continue;
        const projDir = path.join(tmpDir, ent.name);

        // 1) logs.json: [{ sessionId, messageId, type: "user", message, timestamp }]
        const logsPath = path.join(projDir, "logs.json");
        if (fs.existsSync(logsPath)) {
          logFilesScanned += 1;
          try {
            const st = fs.statSync(logsPath);
            if (st.size > 0 && st.size <= 16 * 1024 * 1024) {
              const arr = JSON.parse(fs.readFileSync(logsPath, "utf8"));
              if (Array.isArray(arr)) {
                for (const item of arr) {
                  if (!item || typeof item !== "object") continue;
                  const type = String(item.type || "user").toLowerCase();
                  if (type !== "user") continue;
                  const tsMs = Date.parse(item.timestamp || "");
                  const dedup = item.sessionId && item.messageId !== undefined
                    ? `log:${item.sessionId}:${item.messageId}`
                    : `log:${ent.name}:${item.timestamp || ""}`;
                  recordTurn(tsMs, dedup, 0);
                }
              }
            }
          } catch {
            // ignore malformed logs.json
          }
        }

        // 2) chats/session-*.json or *.jsonl
        const chatsDir = path.join(projDir, "chats");
        if (fs.existsSync(chatsDir)) {
          try {
            const chatFiles = fs.readdirSync(chatsDir).filter((f) => f.endsWith(".json") || f.endsWith(".jsonl"));
            for (const cf of chatFiles) {
              const full = path.join(chatsDir, cf);
              let st;
              try { st = fs.statSync(full); } catch { continue; }
              // Skip files untouched in the last 8 days for speed
              if (st.mtimeMs < sevenDaysAgoMs - 86400_000 || st.size > 16 * 1024 * 1024) continue;
              chatFilesScanned += 1;
              try {
                const raw = fs.readFileSync(full, "utf8").trim();
                if (!raw) continue;
                const messages = [];
                let sessionId = cf;
                if (cf.endsWith(".jsonl")) {
                  for (const line of raw.split(/\r?\n/)) {
                    const s = line.trim();
                    if (!s.startsWith("{")) continue;
                    try {
                      const obj = JSON.parse(s);
                      if (obj.sessionId) sessionId = obj.sessionId;
                      if (Array.isArray(obj.messages)) messages.push(...obj.messages);
                      else if (obj.type || obj.role) messages.push(obj);
                    } catch {}
                  }
                } else {
                  const obj = JSON.parse(raw);
                  if (obj?.sessionId) sessionId = obj.sessionId;
                  if (Array.isArray(obj?.messages)) messages.push(...obj.messages);
                }
                let userIdx = 0;
                for (const m of messages) {
                  if (!m || typeof m !== "object") continue;
                  const role = String(m.type || m.role || "").toLowerCase();
                  if (role === "gemini" || role === "model" || role === "assistant") {
                    const tsMs = Date.parse(m.timestamp || "");
                    const tok = Number(m.tokens?.total || ((Number(m.tokens?.input || 0) + Number(m.tokens?.output || 0))) || 0);
                    if (Number.isFinite(tsMs) && tsMs >= pacificMidnightMs && tok > 0) {
                      tokensToday += tok;
                    }
                    continue;
                  }
                  if (role !== "user") continue;
                  const tsMs = Date.parse(m.timestamp || "");
                  const dedup = `log:${sessionId}:${userIdx}`;
                  userIdx += 1;
                  recordTurn(tsMs, dedup, 0);
                }
              } catch {
                // ignore malformed chat file
              }
            }
          } catch {
            // ignore chats dir read failure
          }
        }
      }
    }
  } catch {
    // non-fatal
  }

  const data = {
    available: hasCliDir && (logFilesScanned > 0 || chatFilesScanned > 0),
    has_cli_dir: hasCliDir,
    log_files_scanned: logFilesScanned,
    chat_files_scanned: chatFilesScanned,
    calls_today: callsTodayPacific,
    calls_local_today: callsLocalToday,
    calls_7d: calls7d,
    tokens_today: Math.round(tokensToday),
    last_call_at: lastCallMs ? new Date(lastCallMs).toISOString() : "",
    window_start_iso: new Date(pacificMidnightMs).toISOString(),
  };

  geminiCliCache = { data, cachedAtMs: nowMs, geminiHome: root };
  return data;
}

export function resolveGcloudBin() {
  const explicit = String(process.env.MAC_MCP_GCLOUD_BIN || "").trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = homeDir();
  const candidates = [
    "/opt/homebrew/bin/gcloud",
    "/opt/homebrew/share/google-cloud-sdk/bin/gcloud",
    "/usr/local/bin/gcloud",
    path.join(home, "google-cloud-sdk", "bin", "gcloud"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function getGcloudAccessToken(gcloudBin) {
  if (!gcloudBin) return "";
  for (const args of [["auth", "application-default", "print-access-token"], ["auth", "print-access-token"]]) {
    try {
      const { stdout } = await execFileAsync(gcloudBin, args, { timeout: 4000, maxBuffer: 256 * 1024 });
      const tok = String(stdout || "").trim();
      if (tok && tok.length > 20 && !tok.includes(" ")) return tok;
    } catch {
      // try next token source
    }
  }
  return "";
}

async function getGcloudDefaultProject(gcloudBin) {
  if (!gcloudBin) return "";
  try {
    const { stdout } = await execFileAsync(gcloudBin, ["config", "get-value", "project"], {
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
    const proj = String(stdout || "").trim();
    if (proj && proj !== "(unset)" && !proj.includes(" ")) return proj;
  } catch {
    // ignore
  }
  return "";
}

async function queryCloudMonitoringRequests({ projectId, accessToken, startIso, endIso, fetchImpl = fetch }) {
  if (!projectId || !accessToken) return null;
  const filter = 'metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.labels.service="generativelanguage.googleapis.com"';
  const qs = new URLSearchParams({
    filter,
    "interval.startTime": startIso,
    "interval.endTime": endIso,
    "aggregation.alignmentPeriod": "86400s",
    "aggregation.perSeriesAligner": "ALIGN_SUM",
    "aggregation.crossSeriesReducer": "REDUCE_SUM",
  });
  const url = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/timeSeries?${qs.toString()}`;
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return { ok: false, status: res.status };
  const payload = await res.json();
  const series = Array.isArray(payload?.timeSeries) ? payload.timeSeries : [];
  let total = 0;
  for (const ts of series) {
    for (const pt of Array.isArray(ts?.points) ? ts.points : []) {
      const v = Number(pt?.value?.int64Value ?? pt?.value?.doubleValue ?? 0);
      if (Number.isFinite(v) && v > 0) total += v;
    }
  }
  return { ok: true, requests: Math.round(total) };
}

/**
 * Zero-token probe for Google AI Studio API Key + optional Cloud Monitoring project request stats.
 * Never invokes generateContent / never consumes model tokens.
 */
export async function probeAiStudioLive({
  secretsMap = {},
  force = false,
  fetchImpl = fetch,
  baseUrl = "https://generativelanguage.googleapis.com",
  gcloudToken = "",
  projectIdOverride = "",
} = {}) {
  const now = Date.now();
  if (!force && aiStudioCache && now - aiStudioCache.cachedAtMs < PROBE_CACHE_TTL_MS) {
    return aiStudioCache.data;
  }

  const keyInfo = resolveAiStudioApiKey(secretsMap);
  const configuredProject = String(
    projectIdOverride || secretsMap.GCP_PROJECT_ID || process.env.GCP_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || "",
  ).trim();

  const result = {
    configured: Boolean(keyInfo.apiKey),
    source: keyInfo.source,
    source_label: keyInfo.source_label,
    key_type: keyInfo.key_type,
    key_hint: keyInfo.key_hint,
    key_valid: false,
    rate_limited: false,
    http_status: null,
    model_count: null,
    project_id: configuredProject,
    monitoring_synced: false,
    requests_today: null,
    requests_month: null,
    error: "",
    checked_at: new Date(now).toISOString(),
  };

  if (keyInfo.apiKey) {
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1beta/models?pageSize=50`;
    try {
      const res = await fetchImpl(endpoint, {
        method: "GET",
        headers: {
          "x-goog-api-key": keyInfo.apiKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5000),
      });
      result.http_status = res.status;
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        result.key_valid = true;
        result.model_count = Array.isArray(body?.models) ? body.models.length : 0;
      } else if (res.status === 429) {
        result.key_valid = true;
        result.rate_limited = true;
        result.error = "当前 API Key 触发限流（HTTP 429）";
      } else if (res.status === 401 || res.status === 403) {
        result.error = `API Key 无效或无权限（HTTP ${res.status}）`;
      } else {
        result.error = `接口返回 HTTP ${res.status}`;
      }
    } catch (err) {
      result.error = err?.name === "AbortError" ? "AI Studio 接口探测超时" : `连接失败：${String(err?.message || err).slice(0, 60)}`;
    }
  }

  // Optional: query real project request count via Google Cloud Monitoring if gcloud OAuth is available
  let token = gcloudToken;
  let projId = configuredProject;
  if (!token && !isIsolatedTestMode()) {
    const gcloudBin = resolveGcloudBin();
    if (gcloudBin) {
      if (!projId) projId = await getGcloudDefaultProject(gcloudBin);
      if (projId) token = await getGcloudAccessToken(gcloudBin);
    }
  }
  if (projId) result.project_id = projId;

  if (projId && token) {
    try {
      const nowIso = new Date(now).toISOString();
      const dayStartIso = new Date(getLatestPacificMidnightMs(now)).toISOString();
      const monthStartIso = getStartOfMonthIso(now);
      const [dayRes, monthRes] = await Promise.all([
        queryCloudMonitoringRequests({ projectId: projId, accessToken: token, startIso: dayStartIso, endIso: nowIso, fetchImpl }),
        queryCloudMonitoringRequests({ projectId: projId, accessToken: token, startIso: monthStartIso, endIso: nowIso, fetchImpl }),
      ]);
      if (dayRes?.ok) {
        result.monitoring_synced = true;
        result.requests_today = dayRes.requests;
      }
      if (monthRes?.ok) {
        result.monitoring_synced = true;
        result.requests_month = monthRes.requests;
      }
    } catch {
      // Cloud Monitoring optional; keep API key probe result
    }
  }

  aiStudioCache = { data: result, cachedAtMs: now };
  return result;
}

export function getCachedAiStudioProbe() {
  return aiStudioCache?.data || null;
}

/**
 * Probe Google Cloud Billing Accounts & Budgets using local gcloud OAuth credentials (if installed & logged in).
 * Note: Google Cloud does not expose promotional credit balances via public REST API without BigQuery Billing Export,
 * so this surfaces real billing account status & budget caps and pairs cleanly with manual credit calibration.
 */
export async function probeGcpBillingLive({
  secretsMap = {},
  force = false,
  fetchImpl = fetch,
  gcloudToken = "",
  billingAccountOverride = "",
} = {}) {
  const now = Date.now();
  if (!force && gcpBillingCache && now - gcpBillingCache.cachedAtMs < PROBE_CACHE_TTL_MS) {
    return gcpBillingCache.data;
  }

  const gcloudBin = !isIsolatedTestMode() ? resolveGcloudBin() : null;
  const token = gcloudToken || (gcloudBin ? await getGcloudAccessToken(gcloudBin) : "");
  const configuredBillingId = String(
    billingAccountOverride || secretsMap.GCP_BILLING_ACCOUNT_ID || process.env.GCP_BILLING_ACCOUNT_ID || "",
  ).trim();

  const out = {
    ok: false,
    gcloud_installed: Boolean(gcloudBin || gcloudToken),
    authenticated: Boolean(token),
    billing_account_name: "",
    billing_account_id: configuredBillingId,
    billing_open: null,
    currency: "USD",
    budget_limit_usd: null,
    budget_display_name: "",
    message: "",
    checked_at: new Date(now).toISOString(),
  };

  if (!token) {
    out.message = gcloudBin
      ? "检测到 gcloud 但未登录 ADC，可运行 gcloud auth application-default login，或直接点「设预算/校准」手动记录赠金余量"
      : "本机未安装 gcloud CLI；Google 赠金余量不支持纯 API Key 查询，请点「账单 ↗」查看后点「设预算/校准」记录";
    gcpBillingCache = { data: out, cachedAtMs: now };
    return out;
  }

  try {
    const accRes = await fetchImpl("https://cloudbilling.googleapis.com/v1/billingAccounts", {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!accRes.ok) {
      out.message = `Cloud Billing 接口返回 HTTP ${accRes.status}（需 billing.accounts.list 权限，或手动校准）`;
      gcpBillingCache = { data: out, cachedAtMs: now };
      return out;
    }
    const accData = await accRes.json().catch(() => ({}));
    const accounts = Array.isArray(accData?.billingAccounts) ? accData.billingAccounts : [];
    const target = (configuredBillingId
      ? accounts.find((a) => String(a?.name || "").includes(configuredBillingId))
      : null) || accounts.find((a) => a?.open) || accounts[0] || null;

    if (!target) {
      out.message = "已连上 Google Cloud，但未发现关联的结算账户";
      gcpBillingCache = { data: out, cachedAtMs: now };
      return out;
    }

    out.ok = true;
    out.billing_account_id = String(target.name || "").replace(/^billingAccounts\//, "");
    out.billing_account_name = String(target.displayName || out.billing_account_id);
    out.billing_open = Boolean(target.open);
    out.currency = String(target.currencyCode || "USD").toUpperCase();

    // Try reading Cloud Billing Budgets for this billing account
    try {
      const budRes = await fetchImpl(
        `https://billingbudgets.googleapis.com/v1/billingAccounts/${encodeURIComponent(out.billing_account_id)}/budgets`,
        {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (budRes.ok) {
        const budData = await budRes.json().catch(() => ({}));
        const budgets = Array.isArray(budData?.budgets) ? budData.budgets : [];
        const firstSpec = budgets.find((b) => b?.amount?.specifiedAmount?.units);
        if (firstSpec) {
          const units = Number(firstSpec.amount.specifiedAmount.units || 0);
          const nanos = Number(firstSpec.amount.specifiedAmount.nanos || 0) / 1e9;
          const total = Math.round((units + nanos) * 100) / 100;
          if (Number.isFinite(total) && total > 0) {
            out.budget_limit_usd = total;
            out.budget_display_name = String(firstSpec.displayName || "");
            if (firstSpec.amount.specifiedAmount.currencyCode) {
              out.currency = String(firstSpec.amount.specifiedAmount.currencyCode).toUpperCase();
            }
          }
        }
      }
    } catch {
      // Budgets API optional
    }

    out.message = out.budget_limit_usd
      ? `已同步结算账户「${out.billing_account_name}」（预算上限 ${out.currency} ${out.budget_limit_usd}）；赠金扣减可在校准框录入`
      : `已同步结算账户「${out.billing_account_name}」（${out.billing_open ? "启用中" : "已关闭"}）；赠金余量可在账单页核对后校准`;
  } catch (err) {
    out.message = err?.name === "AbortError" ? "Cloud Billing 查询超时" : `Cloud Billing 连接失败：${String(err?.message || err).slice(0, 60)}`;
  }

  gcpBillingCache = { data: out, cachedAtMs: now };
  return out;
}

export function getCachedGcpBillingProbe() {
  return gcpBillingCache?.data || null;
}

export function resetEntitlementTelemetryCaches() {
  aiStudioCache = null;
  gcpBillingCache = null;
  geminiCliCache = null;
}
