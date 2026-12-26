import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { homeDir, notify, resolveBash, unsupportedError } from "./platform.js";
import { getOAuthPersistenceStatus } from "./oauth.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const BIN_DIR = path.join(PROJECT_ROOT, "bin");

function getRunDir() {
  return process.env.MAC_MCP_RUN_DIR?.trim() || path.join(homeDir(), ".gemini", "mac-mcp-run");
}

function getTunnelStatePath() {
  return path.join(getRunDir(), "tunnel-state.json");
}

function getPublicUrlPath() {
  return path.join(getRunDir(), "public-url.txt");
}

function getNgrokUsagePath() {
  return path.join(getRunDir(), "ngrok-usage.json");
}

export const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000;
export const DEFAULT_PUBLIC_PROBE_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const NGROK_FREE_MONTHLY_REQUEST_LIMIT = 20_000;
export const NGROK_FREE_MONTHLY_OUTBOUND_BYTES = 1024 * 1024 * 1024;
export const NGROK_QUOTA_EXHAUSTED_MSG = "ngrok 本月额度已用完，下月 1 日恢复";

function currentMonthKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Classify ngrok HTTP/log errors into structured, user-facing categories.
 * Recognizes monthly quota exhaustion (ERR_NGROK_727 / ERR_NGROK_725) and proxy block (ERR_NGROK_9009).
 */
export function classifyNgrokError(httpStatus, text = "") {
  const raw = String(text || "");
  const mQuota = raw.match(/ERR_NGROK_(727|725)\b/i);
  if (mQuota) {
    return {
      code: "ngrok_quota_exhausted",
      ngrok_code: `ERR_NGROK_${mQuota[1]}`,
      exhausted: true,
      message: NGROK_QUOTA_EXHAUSTED_MSG,
    };
  }
  if (/ERR_NGROK_9009|http_proxy/i.test(raw)) {
    return {
      code: "ngrok_proxy_blocked",
      ngrok_code: "ERR_NGROK_9009",
      exhausted: false,
      message: "ngrok 免费版不支持通过 http_proxy 代理连接（ERR_NGROK_9009）。请关闭系统 HTTP 代理或开启 TUN 模式，也可改用 Cloudflare Tunnel / Tailscale。",
    };
  }
  if (Number(httpStatus) === 403 && /ngrok.*(?:bandwidth|requests?|usage|limit|quota)/i.test(raw)) {
    return {
      code: "ngrok_quota_exhausted",
      ngrok_code: null,
      exhausted: true,
      message: NGROK_QUOTA_EXHAUSTED_MSG,
    };
  }
  return null;
}

function loadNgrokUsageStore(nowMs = Date.now()) {
  const month = currentMonthKey(nowMs);
  const empty = {
    month,
    requests: 0,
    outbound_bytes: 0,
    seen_ids: [],
    notified_90: false,
    notified_100: false,
    quota_exhausted: false,
    quota_error_code: null,
    updated_at: null,
  };
  try {
    const raw = JSON.parse(fs.readFileSync(getNgrokUsagePath(), "utf8"));
    if (!raw || typeof raw !== "object" || raw.month !== month) return empty;
    return {
      month,
      requests: Math.max(0, Number(raw.requests) || 0),
      outbound_bytes: Math.max(0, Number(raw.outbound_bytes) || 0),
      seen_ids: Array.isArray(raw.seen_ids) ? raw.seen_ids.slice(-200).map(String) : [],
      notified_90: Boolean(raw.notified_90),
      notified_100: Boolean(raw.notified_100),
      quota_exhausted: Boolean(raw.quota_exhausted),
      quota_error_code: raw.quota_error_code || null,
      updated_at: raw.updated_at || null,
    };
  } catch {
    return empty;
  }
}

function saveNgrokUsageStore(store) {
  const runDir = getRunDir();
  fs.mkdirSync(runDir, { recursive: true });
  const target = getNgrokUsagePath();
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
}

/**
 * Pure summary calculator for ngrok free-tier monthly estimated usage.
 */
export function buildNgrokUsageSummary(store = {}, nowMs = Date.now()) {
  const month = store?.month || currentMonthKey(nowMs);
  const requests = Math.max(0, Number(store?.requests) || 0);
  const outboundBytes = Math.max(0, Number(store?.outbound_bytes) || 0);
  const requestPct = Math.round((requests / NGROK_FREE_MONTHLY_REQUEST_LIMIT) * 1000) / 10;
  const outboundPct = Math.round((outboundBytes / NGROK_FREE_MONTHLY_OUTBOUND_BYTES) * 1000) / 10;
  const maxPct = Math.max(requestPct, outboundPct);
  const exhausted = Boolean(store?.quota_exhausted) || maxPct >= 100;
  const level = exhausted
    ? "exhausted"
    : (maxPct >= 90 ? "critical" : (maxPct >= 70 ? "warn" : "ok"));
  return {
    month,
    estimated: true,
    requests,
    request_limit: NGROK_FREE_MONTHLY_REQUEST_LIMIT,
    request_pct: requestPct,
    outbound_bytes: outboundBytes,
    outbound_limit_bytes: NGROK_FREE_MONTHLY_OUTBOUND_BYTES,
    outbound_pct: outboundPct,
    max_pct: maxPct,
    level,
    quota_exhausted: exhausted,
    quota_error_code: store?.quota_error_code || null,
    updated_at: store?.updated_at || null,
  };
}

/**
 * Merge opaque request samples from ngrok's loopback API (127.0.0.1:4040/api/requests/http).
 * NEVER stores headers, bodies, auth tokens, or query strings — only request id & byte length.
 */
export function mergeNgrokUsageSamples(store, entries = [], nowMs = Date.now()) {
  const month = currentMonthKey(nowMs);
  const next = store && store.month === month
    ? {
        ...store,
        seen_ids: Array.isArray(store.seen_ids) ? [...store.seen_ids] : [],
      }
    : loadNgrokUsageStore(nowMs);
  const seenSet = new Set(next.seen_ids);
  let addedRequests = 0;
  let addedBytes = 0;
  for (const item of Array.isArray(entries) ? entries : []) {
    const id = String(item?.id || "").trim();
    if (!id || seenSet.has(id)) continue;
    seenSet.add(id);
    next.seen_ids.push(id);
    addedRequests += 1;
    const rawRespLen = Number(item?.response?.raw_length ?? item?.response_bytes ?? 0);
    if (Number.isFinite(rawRespLen) && rawRespLen > 0) {
      addedBytes += Math.round(rawRespLen);
    } else if (typeof item?.response?.raw === "string" && item.response.raw.length > 0) {
      // Estimate decoded raw bytes from base64 length without storing payload
      addedBytes += Math.floor((item.response.raw.length * 3) / 4);
    }
  }
  if (next.seen_ids.length > 200) {
    next.seen_ids = next.seen_ids.slice(-200);
  }
  if (addedRequests > 0 || addedBytes > 0) {
    next.requests = (Number(next.requests) || 0) + addedRequests;
    next.outbound_bytes = (Number(next.outbound_bytes) || 0) + addedBytes;
    next.updated_at = new Date(nowMs).toISOString();
  }
  return { store: next, addedRequests, addedBytes, summary: buildNgrokUsageSummary(next, nowMs) };
}

async function maybeNotifyNgrokUsage(store, summary, { notifyFn = notify } = {}) {
  if (process.env.MAC_MCP_DISABLE_NOTIFY === "1") return false;
  let changed = false;
  if (summary.level === "exhausted" && !store.notified_100) {
    store.notified_100 = true;
    store.notified_90 = true;
    changed = true;
    await notifyFn("ngrok 本月额度已用完", `${NGROK_QUOTA_EXHAUSTED_MSG}，请在远程连接页切换到 Cloudflare 或 Tailscale。`).catch(() => {});
  } else if (summary.level === "critical" && !store.notified_90) {
    store.notified_90 = true;
    changed = true;
    await notifyFn(
      "ngrok 免费额度接近上限（估算）",
      `本月估算已用 ${summary.max_pct}%（${summary.requests}/${summary.request_limit} 次请求），建议提前切换其他连接方式。`,
    ).catch(() => {});
  }
  return changed;
}

async function sampleNgrokLocalUsage({ nowMs = Date.now() } = {}) {
  let store = loadNgrokUsageStore(nowMs);
  let mutated = false;
  try {
    const res = await fetch("http://127.0.0.1:4040/api/requests/http?limit=50", {
      signal: AbortSignal.timeout(400),
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      const list = Array.isArray(json?.requests) ? json.requests : [];
      const merged = mergeNgrokUsageSamples(store, list, nowMs);
      store = merged.store;
      if (merged.addedRequests > 0 || merged.addedBytes > 0) {
        mutated = true;
      }
    }
  } catch {
    // ngrok 4040 API not listening; return last persisted estimate
  }
  const summary = buildNgrokUsageSummary(store, nowMs);
  if (await maybeNotifyNgrokUsage(store, summary)) {
    mutated = true;
  }
  if (mutated) {
    try { saveNgrokUsageStore(store); } catch {}
  }
  return summary;
}

function markNgrokQuotaExhausted(ngrokCode = null, nowMs = Date.now()) {
  const store = loadNgrokUsageStore(nowMs);
  store.quota_exhausted = true;
  store.quota_error_code = ngrokCode || store.quota_error_code || "ERR_NGROK_727";
  store.updated_at = new Date(nowMs).toISOString();
  try { saveNgrokUsageStore(store); } catch {}
  const summary = buildNgrokUsageSummary(store, nowMs);
  maybeNotifyNgrokUsage(store, summary).then((changed) => {
    if (changed) {
      try { saveNgrokUsageStore(store); } catch {}
    }
  }).catch(() => {});
  return summary;
}

function clearNgrokQuotaExhausted(nowMs = Date.now()) {
  const store = loadNgrokUsageStore(nowMs);
  if (!store.quota_exhausted) return;
  store.quota_exhausted = false;
  store.quota_error_code = null;
  store.updated_at = new Date(nowMs).toISOString();
  try { saveNgrokUsageStore(store); } catch {}
}

function getEffectiveCloudflareProtocol() {
  const raw = String(process.env.MAC_MCP_CF_PROTOCOL || "http2").trim().toLowerCase();
  return raw || "http2";
}

function getEffectivePublicProbeIntervalMs(overrideMs) {
  const raw = overrideMs !== undefined ? Number(overrideMs) : Number(process.env.MAC_MCP_PUBLIC_PROBE_INTERVAL_MS || DEFAULT_PUBLIC_PROBE_INTERVAL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PUBLIC_PROBE_INTERVAL_MS;
  return Math.max(30_000, Math.min(24 * 60 * 60 * 1000, Math.round(raw)));
}

function getNgrokLaunchdLabel() {
  return process.env.MAC_MCP_NGROK_LAUNCHD_LABEL?.trim() || "local.macmcp.ngrok";
}

function getNgrokPlistPath() {
  return path.join(homeDir(), "Library", "LaunchAgents", `${getNgrokLaunchdLabel()}.plist`);
}

async function runBashScript(script, args, options = {}) {
  const bash = resolveBash();
  if (!bash) {
    throw unsupportedError(
      "bash-tunnel-scripts",
      process.platform,
      "Windows 隧道脚本需要 Git Bash（安装 Git for Windows）或设置 MAC_MCP_BASH_BIN。",
    );
  }
  return execFileAsync(bash, [script, ...args], options);
}

function tunnelBinaryCandidates(name) {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(homeDir(), "AppData", "Local");
    return [
      path.join(localAppData, "Microsoft", "WinGet", "Links", `${name}.exe`),
      `${name}.exe`,
    ];
  }
  return [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`];
}

function findBinary(candidates) {
  for (const c of candidates.filter(Boolean)) {
    if (!c.includes("/") && !c.includes("\\")) return c; // bare name: PATH lookup at exec time
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // try next
    }
  }
  return null;
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 1) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch {
    return false;
  }
}

function readPidFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    const num = Number(raw);
    return Number.isInteger(num) && num > 1 ? num : null;
  } catch {
    return null;
  }
}

function loadTunnelState() {
  try {
    const raw = JSON.parse(fs.readFileSync(getTunnelStatePath(), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/**
 * Normalize an ngrok domain input (e.g. "https://foo.ngrok-free.dev/mcp" -> "foo.ngrok-free.dev").
 * Returns "" for empty input; throws on invalid hostname.
 */
export function normalizeNgrokDomain(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^https?:\/\//i, "").replace(/\/mcp\/?$/i, "").replace(/\/+$/, "");
  if (s.includes("/") || s.includes("?") || s.includes("#") || /\s/.test(s)) {
    throw new Error(`无效的 ngrok 域名: "${raw}"（请填写纯域名，例如 your-domain.ngrok-free.dev）`);
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$/.test(s)) {
    throw new Error(`无效的 ngrok 域名格式: "${raw}"（例如 your-domain.ngrok-free.dev）`);
  }
  return s.toLowerCase();
}

/**
 * Normalize a custom public origin / domain input (e.g. "mcp.example.com/mcp" -> "https://mcp.example.com").
 * Returns "" for empty input; throws on invalid URL.
 */
export function normalizeCustomPublicUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    s = `https://${s}`;
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`无效的自定义公网域名: "${raw}"（例如 https://mcp.yourdomain.com）`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("自定义公网地址仅支持 https:// 或 http://");
  }
  if (!parsed.hostname || /\s/.test(parsed.hostname)) {
    throw new Error(`无效的自定义公网域名: "${raw}"`);
  }
  const cleanPath = parsed.pathname.replace(/\/mcp\/?$/i, "").replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Return the user-configured custom public origin when custom domain mode is active.
 */
export function getSavedCustomPublicOrigin() {
  const saved = loadTunnelState();
  if (saved.active_provider === "custom" && typeof saved.custom_public_url === "string" && saved.custom_public_url.trim()) {
    return saved.custom_public_url.trim().replace(/\/+$/, "");
  }
  return "";
}

async function saveTunnelState(state) {
  const runDir = getRunDir();
  await fsp.mkdir(runDir, { recursive: true });
  const target = getTunnelStatePath();
  const tmp = `${target}.tmp.${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmp, target);
}

async function probeNgrok() {
  const bin = findBinary(tunnelBinaryCandidates("ngrok"));
  const plistExists = fs.existsSync(getNgrokPlistPath());
  let running = false;
  let apiOnline = false;
  let publicUrl = "";
  let targetAddr = "";
  let managedBy = "";

  const pid = readPidFile(path.join(getRunDir(), "ngrok.pid"));
  const pidAlive = Boolean(pid && isPidAlive(pid));

  try {
    const res = await fetch("http://127.0.0.1:4040/api/tunnels", { signal: AbortSignal.timeout(400) });
    if (res.ok) {
      const json = await res.json();
      const hit = (json.tunnels || []).find((t) => typeof t.public_url === "string" && t.public_url.startsWith("https://"));
      if (hit) {
        running = true;
        apiOnline = true;
        publicUrl = hit.public_url.replace(/\/+$/, "");
        targetAddr = String(hit.config?.addr || "");
        managedBy = plistExists ? "launchd" : "pid";
      }
    }
  } catch {
    // ngrok API not listening
  }

  if (!running && pidAlive) {
    running = true;
    managedBy = "pid";
  }

  return {
    provider: "ngrok",
    label: "ngrok",
    installed: Boolean(bin),
    bin: bin || null,
    launchd_plist: plistExists,
    running,
    api_online: apiOnline,
    target_addr: targetAddr,
    managed_by: managedBy,
    public_url: publicUrl,
    mcp_url: publicUrl ? `${publicUrl}/mcp` : "",
  };
}

async function probeCloudflare() {
  const bin = findBinary(tunnelBinaryCandidates("cloudflared"));
  const runDir = getRunDir();
  const pid = readPidFile(path.join(runDir, "cloudflared.pid"));
  const running = Boolean(pid && isPidAlive(pid));
  const protocol = getEffectiveCloudflareProtocol();
  let publicUrl = "";
  let quicFallbackNote = "";
  let quicTimeoutDetected = false;
  if (running) {
    try {
      const log = fs.readFileSync(path.join(runDir, "cloudflared.log"), "utf8");
      const m = log.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (m) publicUrl = m[0];
      if (/failed to dial to edge with quic|QUIC connection failed/i.test(log)) {
        quicTimeoutDetected = true;
        quicFallbackNote = protocol === "http2"
          ? "已默认使用 HTTP/2 连接，避开 QUIC 超时"
          : "检测到 QUIC 连接超时，已自动回退到 HTTP/2";
      }
    } catch {
      // ignore
    }
  }
  return {
    provider: "cloudflare",
    label: "Cloudflare Tunnel",
    installed: Boolean(bin),
    bin: bin || null,
    running,
    pid: running ? pid : null,
    protocol,
    quic_timeout_detected: quicTimeoutDetected,
    ...(quicFallbackNote ? { quic_fallback_note: quicFallbackNote } : {}),
    public_url: publicUrl,
    mcp_url: publicUrl ? `${publicUrl}/mcp` : "",
  };
}

async function probeTailscale() {
  const bin = findBinary([
    ...tunnelBinaryCandidates("tailscale"),
    ...(process.platform === "darwin"
      ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
      : []),
  ]);
  let running = false;
  let publicUrl = "";
  let detail = "";
  if (bin) {
    try {
      const { stdout } = await execFileAsync(bin, ["funnel", "status"], { timeout: 3500 });
      const text = String(stdout || "").trim();
      const urlMatch = text.match(/https:\/\/[a-zA-Z0-9.-]+\.ts\.net/);
      if (urlMatch && !/no serve config/i.test(text)) {
        running = true;
        publicUrl = urlMatch[0];
      }
      detail = text.slice(0, 180);
    } catch (err) {
      detail = err?.stderr?.trim?.() || err?.message || "";
    }
  }
  return {
    provider: "tailscale",
    label: "Tailscale Funnel",
    installed: Boolean(bin),
    bin: bin || null,
    running,
    public_url: publicUrl,
    mcp_url: publicUrl ? `${publicUrl}/mcp` : "",
    detail,
  };
}

const LOOPBACK_HOST = ["127", "0", "0", "1"].join(".");
const PUBLIC_PROBE_TTL_MS = 10_000;
const publicProbeCache = new Map();

function loopbackOrigin(port) {
  return ["http:", "", `${LOOPBACK_HOST}:${port}`].join("/");
}

/**
 * Probe local mac-mcp-server health on 127.0.0.1:<port>/health (loopback, ~1-5ms).
 */
export async function probeLocalMcp(port = Number(process.env.MAC_MCP_PORT || 3847)) {
  const runDir = getRunDir();
  const pid = readPidFile(path.join(runDir, "mcp.pid"));
  const pidAlive = Boolean(pid && isPidAlive(pid));
  const logPath = path.join(runDir, "mcp.log");
  const t0 = Date.now();
  try {
    const res = await fetch(`${loopbackOrigin(port)}/health`, { signal: AbortSignal.timeout(350) });
    const latencyMs = Date.now() - t0;
    if (res.ok) {
      let serverName = "";
      try {
        const json = await res.json();
        serverName = String(json?.server || json?.name || json?.service || "").trim();
      } catch {
        // plain text health response is also acceptable
      }
      return {
        port,
        healthy: true,
        pid_alive: pidAlive,
        pid: pidAlive ? pid : null,
        latency_ms: latencyMs,
        server_name: serverName || null,
        error: null,
        log_path: logPath,
        log_tail: "",
      };
    }
    return {
      port,
      healthy: false,
      pid_alive: pidAlive,
      pid: pidAlive ? pid : null,
      latency_ms: latencyMs,
      server_name: null,
      error: `HTTP ${res.status}`,
      log_path: logPath,
      log_tail: tailFileSafe(logPath, 260),
    };
  } catch (err) {
    return {
      port,
      healthy: false,
      pid_alive: pidAlive,
      pid: pidAlive ? pid : null,
      latency_ms: null,
      server_name: null,
      error: err?.name === "TimeoutError" ? "响应超时" : (pidAlive ? "进程存在但端口未就绪" : "服务未监听"),
      log_path: logPath,
      log_tail: tailFileSafe(logPath, 260),
    };
  }
}

function clearPublicProbeCache(publicUrl = "") {
  const clean = String(publicUrl || "").trim().replace(/\/+$/, "");
  if (clean) publicProbeCache.delete(clean);
  else publicProbeCache.clear();
}

async function probePublicViaCurl(healthUrl, timeoutSec = 4) {
  if (process.platform === "win32") return null;
  const curlBin = findBinary(["/usr/bin/curl", "/opt/homebrew/bin/curl", "/usr/local/bin/curl"]);
  if (!curlBin) return null;
  const t0 = Date.now();
  try {
    const { stdout } = await execFileAsync(
      curlBin,
      [
        "-sS",
        "-i",
        "-w", "\n__GC_HTTP_CODE__:%{http_code}",
        "--max-time", String(timeoutSec),
        "-H", "ngrok-skip-browser-warning: 1",
        healthUrl,
      ],
      { timeout: (timeoutSec + 1) * 1000, maxBuffer: 64 * 1024 },
    );
    const text = String(stdout || "");
    const markerIdx = text.lastIndexOf("\n__GC_HTTP_CODE__:");
    const code = markerIdx >= 0 ? Number(text.slice(markerIdx + "\n__GC_HTTP_CODE__:".length).trim()) : 0;
    const rawResp = markerIdx >= 0 ? text.slice(0, Math.min(markerIdx, 2048)) : "";
    if (Number.isInteger(code) && code >= 100 && code < 600) {
      const ok = code >= 200 && code < 300;
      const classified = ok ? null : classifyNgrokError(code, rawResp);
      return {
        probed: true,
        ok,
        http_status: code,
        latency_ms: Date.now() - t0,
        error: ok ? null : (classified?.message || `HTTP ${code}`),
        ...(classified ? { error_code: classified.code, ngrok_error_code: classified.ngrok_code } : {}),
        checked_at: new Date().toISOString(),
      };
    }
  } catch {
    // curl fallback also failed
  }
  return null;
}

function safeNormalizeNgrokDomain(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    return normalizeNgrokDomain(s);
  } catch {
    return "";
  }
}

async function probePublicTunnelHealth(publicUrl, { force = false, timeoutMs = 4500, ttlMs = null } = {}) {
  const clean = String(publicUrl || "").trim().replace(/\/+$/, "");
  if (!clean || !/^https?:\/\//i.test(clean)) return null;
  const now = Date.now();
  const effectiveTtlMs = ttlMs !== null ? Number(ttlMs) : getEffectivePublicProbeIntervalMs();
  const cached = publicProbeCache.get(clean);
  if (!force && cached && now - cached.checkedAt < effectiveTtlMs) {
    return cached.result;
  }
  const healthUrl = `${clean}/health`;
  const t0 = Date.now();
  let result;
  try {
    const res = await fetch(healthUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "ngrok-skip-browser-warning": "1" },
    });
    const latencyMs = Date.now() - t0;
    let bodyOk = res.ok;
    let classified = null;
    if (res.ok) {
      const json = await res.json().catch(() => null);
      bodyOk = json?.ok === true;
      if (bodyOk) clearNgrokQuotaExhausted(now);
    } else {
      const headerErr = res.headers?.get?.("ngrok-error-code") || "";
      const bodySnippet = await res.text().then((t) => String(t || "").slice(0, 2048)).catch(() => "");
      classified = classifyNgrokError(res.status, `${headerErr}\n${bodySnippet}`);
      if (classified?.exhausted) {
        markNgrokQuotaExhausted(classified.ngrok_code, now);
      }
    }
    result = {
      probed: true,
      ok: bodyOk,
      http_status: res.status,
      latency_ms: latencyMs,
      error: bodyOk ? null : (classified?.message || (res.ok ? "公网返回非 MCP 健康页（可能为网关拦截页）" : `HTTP ${res.status}`)),
      ...(classified ? { error_code: classified.code, ngrok_error_code: classified.ngrok_code } : {}),
      checked_at: new Date().toISOString(),
    };
  } catch (err) {
    const curlFallback = await probePublicViaCurl(healthUrl, Math.max(2, Math.round(timeoutMs / 1000)));
    if (curlFallback) {
      if (curlFallback.ok) clearNgrokQuotaExhausted(now);
      else if (curlFallback.error_code === "ngrok_quota_exhausted") {
        markNgrokQuotaExhausted(curlFallback.ngrok_error_code, now);
      }
      result = curlFallback;
    } else {
      result = {
        probed: true,
        ok: false,
        http_status: null,
        latency_ms: Date.now() - t0,
        error: err?.name === "TimeoutError" ? "公网探测超时" : (err?.cause?.code || err?.message || "公网不可达"),
        checked_at: new Date().toISOString(),
      };
    }
  }
  publicProbeCache.set(clean, { checkedAt: now, result });
  return result;
}

const PROVIDER_LABELS = {
  ngrok: "ngrok",
  cloudflare: "Cloudflare Tunnel",
  tailscale: "Tailscale Funnel",
  custom: "自定义域名",
  off: "未开启",
};

function buildTunnelLayer({
  activeProvider,
  publicUrl = "",
  mcpUrl = "",
  starting = false,
  lastError = "",
  lastErrorCode = null,
  publicProbe = null,
  sessionConfirmed = false,
}) {
  const provider = activeProvider || "off";
  const label = PROVIDER_LABELS[provider] || provider;
  let state = "off";
  let effectiveProbeOk = publicProbe ? Boolean(publicProbe.ok) : null;
  let effectiveProbeError = publicProbe?.error || lastError || null;
  let effectiveErrorCode = publicProbe?.error_code || lastErrorCode || null;
  let probeNote = null;

  if (provider === "off") {
    state = "off";
  } else if (starting) {
    state = "connecting";
  } else if (effectiveErrorCode === "ngrok_quota_exhausted") {
    state = "disconnected";
    effectiveProbeOk = false;
    effectiveProbeError = NGROK_QUOTA_EXHAUSTED_MSG;
  } else if (lastError) {
    state = "disconnected";
  } else if (publicProbe?.probed) {
    if (publicProbe.ok) {
      state = "connected";
    } else if (sessionConfirmed && publicProbe.http_status === null) {
      // ngrok's local 4040 API confirms an active edge tunnel targeting local :3847
      // and local :3847 is healthy; only our local loopback fetch timed out (typical
      // behind macOS system proxies). Do not report a false red disconnection.
      state = "connected";
      effectiveProbeOk = true;
      effectiveProbeError = null;
      probeNote = "隧道在线（按 ngrok 会话确认连通）";
    } else {
      state = "disconnected";
    }
  } else if (provider === "custom") {
    state = publicUrl ? "unknown" : "disconnected";
  } else if (publicUrl) {
    state = "connected";
  } else {
    state = "disconnected";
  }

  return {
    provider,
    label,
    state,
    public_url: publicUrl,
    mcp_url: mcpUrl,
    probed: Boolean(publicProbe?.probed),
    probe_ok: effectiveProbeOk,
    probe_http_status: publicProbe?.http_status ?? null,
    probe_latency_ms: publicProbe?.latency_ms ?? null,
    probe_error: effectiveProbeError,
    ...(effectiveErrorCode ? { error_code: effectiveErrorCode } : {}),
    ...(publicProbe?.ngrok_error_code ? { ngrok_error_code: publicProbe.ngrok_error_code } : {}),
    ...(probeNote ? { probe_note: probeNote } : {}),
    checked_at: publicProbe?.checked_at || null,
  };
}

/**
 * Three-layer health attribution model:
 * 1) local_mcp (127.0.0.1:3847/health)
 * 2) tunnel_process (ngrok 4040 API / cloudflared PID / tailscale status)
 * 3) public_endpoint (low-frequency external URL health check)
 */
export function buildHealthLayers(localMcp, processInfo, tunnelLayer) {
  const provider = tunnelLayer?.provider || "off";
  const localLayer = localMcp
    ? {
        ok: Boolean(localMcp.healthy),
        state: localMcp.healthy ? "ok" : "down",
        label: "本地 MCP",
        detail: localMcp.healthy
          ? `127.0.0.1:${localMcp.port || 3847}${typeof localMcp.latency_ms === "number" ? ` · ${localMcp.latency_ms}ms` : ""}`
          : (localMcp.error || `127.0.0.1:${localMcp.port || 3847} 未响应`),
      }
    : {
        ok: null,
        state: "checking",
        label: "本地 MCP",
        detail: "待检测",
      };

  let processLayer;
  if (provider === "off") {
    processLayer = { ok: null, state: "off", label: "隧道进程", detail: "未开启" };
  } else if (provider === "custom") {
    processLayer = { ok: null, state: "external", label: "隧道进程", detail: "外部反代托管" };
  } else if (tunnelLayer?.state === "connecting") {
    processLayer = { ok: null, state: "checking", label: "隧道进程", detail: `${tunnelLayer.label} 启动中…` };
  } else if (processInfo?.running) {
    processLayer = {
      ok: true,
      state: "ok",
      label: "隧道进程",
      detail: processInfo.api_online
        ? `${tunnelLayer.label} 在线（本机 4040 API 正常）`
        : `${tunnelLayer.label} 运行中`,
    };
  } else {
    processLayer = {
      ok: false,
      state: "down",
      label: "隧道进程",
      detail: `${tunnelLayer.label} 进程未运行`,
    };
  }

  let publicLayer;
  if (provider === "off") {
    publicLayer = { ok: null, state: "off", label: "对外地址", detail: "仅本地模式" };
  } else if (tunnelLayer?.error_code === "ngrok_quota_exhausted") {
    publicLayer = { ok: false, state: "quota_exhausted", label: "对外地址", detail: NGROK_QUOTA_EXHAUSTED_MSG };
  } else if (tunnelLayer?.state === "connected") {
    publicLayer = {
      ok: true,
      state: "ok",
      label: "对外地址",
      detail: tunnelLayer.probe_note || (tunnelLayer.probed
        ? `已连通${typeof tunnelLayer.probe_latency_ms === "number" ? ` · ${tunnelLayer.probe_latency_ms}ms` : ""}`
        : "已就绪（每 12 小时低频巡检）"),
    };
  } else if (tunnelLayer?.state === "connecting") {
    publicLayer = { ok: null, state: "checking", label: "对外地址", detail: "等待分配地址…" };
  } else if (tunnelLayer?.state === "unknown") {
    publicLayer = { ok: null, state: "unknown", label: "对外地址", detail: "待低频探测" };
  } else {
    publicLayer = {
      ok: false,
      state: "down",
      label: "对外地址",
      detail: tunnelLayer?.probe_error || "公网地址不可达",
    };
  }

  return {
    local_mcp: localLayer,
    tunnel_process: processLayer,
    public_endpoint: publicLayer,
  };
}

function buildConnectivitySummary(localMcp, tunnelLayer, healthLayers = null) {
  if (localMcp && !localMcp.healthy) {
    return {
      status: "local_down",
      broken_layer: "local_mcp",
      label: "本地 MCP 未启动",
      detail: localMcp.error || `${LOOPBACK_HOST}:${localMcp.port} 未响应`,
    };
  }
  if (tunnelLayer?.error_code === "ngrok_quota_exhausted") {
    return {
      status: "quota_exhausted",
      broken_layer: "public_endpoint",
      label: "ngrok 额度已用完",
      detail: NGROK_QUOTA_EXHAUSTED_MSG,
    };
  }
  if (healthLayers?.tunnel_process?.state === "down") {
    return {
      status: "process_down",
      broken_layer: "tunnel_process",
      label: "仅本地 · 隧道进程未运行",
      detail: healthLayers.tunnel_process.detail || `${tunnelLayer.label} 进程已退出`,
    };
  }
  if (tunnelLayer.state === "connected") {
    return {
      status: "ready",
      broken_layer: null,
      label: "MCP 就绪",
      detail: `本地 :${localMcp?.port || 3847} 与公网隧道（${tunnelLayer.label}）均已连通`,
    };
  }
  if (tunnelLayer.state === "connecting") {
    return {
      status: "tunnel_connecting",
      broken_layer: null,
      label: "仅本地 · 隧道连接中",
      detail: `本地 :${localMcp?.port || 3847} 运行中，正在等待 ${tunnelLayer.label} 建立公网连接`,
    };
  }
  if (tunnelLayer.state === "disconnected") {
    return {
      status: "tunnel_error",
      broken_layer: "public_endpoint",
      label: "仅本地 · 对外地址未通",
      detail: tunnelLayer.probe_error || `${tunnelLayer.label} 公网不可达，Gemini 云端无法访问本机`,
    };
  }
  return {
    status: "local_only",
    broken_layer: null,
    label: "仅本地在线",
    detail: tunnelLayer.provider === "custom"
      ? "已配置自定义域名，等待公网可达性探测"
      : "本地 MCP 运行中，未开启公网隧道（Gemini 云端需隧道才可调用）",
  };
}

/**
 * Inspect installation and live running status of ngrok, Cloudflare Quick Tunnel, and Tailscale Funnel.
 */
export async function getTunnelStatus({
  port = Number(process.env.MAC_MCP_PORT || 3847),
  probePublic = false,
  forceProbe = false,
} = {}) {
  const [ngrok, cloudflare, tailscale, localMcp] = await Promise.all([
    probeNgrok(),
    probeCloudflare(),
    probeTailscale(),
    probeLocalMcp(port),
  ]);
  const saved = loadTunnelState();
  const savedNgrokDomain =
    safeNormalizeNgrokDomain(saved.ngrok_domain) ||
    safeNormalizeNgrokDomain(process.env.MAC_MCP_NGROK_DOMAIN) ||
    "";
  const savedCustomPublicUrl =
    (typeof saved.custom_public_url === "string" ? saved.custom_public_url.trim() : "") ||
    process.env.MAC_MCP_PUBLIC_URL?.trim()?.replace(/\/+$/, "") ||
    "";

  const custom = {
    provider: "custom",
    label: "自定义域名",
    installed: true,
    running: saved.active_provider === "custom" && Boolean(savedCustomPublicUrl),
    public_url: savedCustomPublicUrl,
    mcp_url: savedCustomPublicUrl ? `${savedCustomPublicUrl}/mcp` : "",
  };

  const runningList = [ngrok, cloudflare, tailscale, custom].filter((p) => p.running);
  const preferred =
    runningList.find((p) => p.provider === saved.active_provider) ||
    runningList[0] ||
    null;

  let persistedUrl = "";
  try {
    persistedUrl = fs.readFileSync(getPublicUrlPath(), "utf8").trim();
  } catch {
    // ignore
  }

  const savedProvider = typeof saved.active_provider === "string" ? saved.active_provider.trim().toLowerCase() : "";
  const userDisabled = saved.user_disabled === true;
  const fallbackSavedProvider =
    !preferred && !userDisabled && (savedProvider === "ngrok" || savedProvider === "cloudflare" || savedProvider === "tailscale")
      ? savedProvider
      : (!preferred && !userDisabled && !savedProvider && savedNgrokDomain && ngrok.installed ? "ngrok" : "");

  const activeProvider = preferred ? preferred.provider : (fallbackSavedProvider || "off");
  const activePublicUrl = preferred?.public_url || "";
  const activeMcpUrl =
    preferred?.mcp_url ||
    (preferred ? persistedUrl : (activeProvider === "ngrok" && savedNgrokDomain ? `https://${savedNgrokDomain}/mcp` : ""));
  const publicProbe =
    probePublic && activePublicUrl
      ? await probePublicTunnelHealth(activePublicUrl, { force: forceProbe })
      : null;
  const ngrokTargetsPort = !ngrok.target_addr || ngrok.target_addr.includes(String(port));
  const sessionConfirmed = Boolean(
    activeProvider === "ngrok" &&
    ngrok.api_online &&
    ngrokTargetsPort &&
    localMcp?.healthy,
  );
  const ngrokUsage = ngrok.installed || activeProvider === "ngrok"
    ? await sampleNgrokLocalUsage()
    : null;
  const savedErrorCode = publicProbe?.ok
    ? null
    : (publicProbe?.error_code || saved.error_code || (ngrokUsage?.quota_exhausted && activeProvider === "ngrok" ? "ngrok_quota_exhausted" : null));
  const tunnelLayer = buildTunnelLayer({
    activeProvider,
    publicUrl: activePublicUrl,
    mcpUrl: activeMcpUrl,
    starting: false,
    lastError: !preferred && fallbackSavedProvider ? (saved.last_error || "隧道未运行") : (savedErrorCode === "ngrok_quota_exhausted" ? NGROK_QUOTA_EXHAUSTED_MSG : ""),
    lastErrorCode: savedErrorCode,
    publicProbe,
    sessionConfirmed,
  });
  const activeProcessInfo = activeProvider === "ngrok"
    ? ngrok
    : (activeProvider === "cloudflare" ? cloudflare : (activeProvider === "tailscale" ? tailscale : null));
  const healthLayers = buildHealthLayers(localMcp, activeProcessInfo, tunnelLayer);
  const connectivity = buildConnectivitySummary(localMcp, tunnelLayer, healthLayers);

  return {
    ok: true,
    platform: process.platform,
    bash_scripts_available: Boolean(resolveBash()),
    active_provider: activeProvider,
    user_disabled: userDisabled,
    public_url: activePublicUrl,
    mcp_url: activeMcpUrl,
    ngrok_domain: savedNgrokDomain,
    custom_public_url: savedCustomPublicUrl,
    running_providers: runningList.map((p) => p.provider),
    providers: { ngrok, cloudflare, tailscale, custom },
    oauth_persistence: getOAuthPersistenceStatus(),
    local_mcp: localMcp,
    tunnel_layer: tunnelLayer,
    health_layers: healthLayers,
    connectivity,
    ...(ngrokUsage ? { ngrok_usage: ngrokUsage } : {}),
    public_probe_interval_ms: getEffectivePublicProbeIntervalMs(),
    updated_at: saved.updated_at || null,
  };
}

let switchSeq = 0;

function tailFileSafe(filePath, maxChars = 400) {
  try {
    const text = fs.readFileSync(filePath, "utf8").trim();
    if (!text) return "";
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return "";
  }
}

async function isLocalMcpHealthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(200) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Ensure the local OAuth MCP server is running on `port` using the EXACT
 * current Node 22+ executable (`process.execPath`), never falling back to a
 * stale system `node` on PATH. Spawns detached in ~2-5ms.
 */
export async function ensureLocalMcpServer(port = Number(process.env.MAC_MCP_PORT || 3847)) {
  if (await isLocalMcpHealthy(port)) return { started: false, alreadyRunning: true };
  const runDir = getRunDir();
  await fsp.mkdir(runDir, { recursive: true });
  const pidFile = path.join(runDir, "mcp.pid");
  const existingPid = readPidFile(pidFile);
  if (existingPid && isPidAlive(existingPid)) {
    // Already booting — give it a tiny check rather than double-spawning
    return { started: false, alreadyRunning: true, pid: existingPid };
  }
  const logFile = path.join(runDir, "mcp.log");
  const entryJs = path.join(PROJECT_ROOT, "src", "index.js");
  const outFd = fs.openSync(logFile, "w");
  const child = spawn(process.execPath, [entryJs, "--oauth", "--port", String(port)], {
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: {
      ...process.env,
      MAC_MCP_PORT: String(port),
      MAC_MCP_NODE_BIN: process.execPath,
    },
  });
  child.unref();
  fs.closeSync(outFd);
  await fsp.writeFile(pidFile, `${child.pid}\n`, "utf8");
  return { started: true, pid: child.pid, logFile };
}

async function stopNgrokOnly() {
  const runDir = getRunDir();
  const pidFile = path.join(runDir, "ngrok.pid");
  const pid = readPidFile(pidFile);
  let killed = false;
  if (pid && isPidAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); killed = true; } catch {}
  }
  await fsp.unlink(pidFile).catch(() => {});

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (process.platform === "darwin" && uid !== null && fs.existsSync(getNgrokPlistPath())) {
    await execFileAsync("/bin/launchctl", ["bootout", `gui/${uid}/${getNgrokLaunchdLabel()}`], {
      timeout: 1500,
    }).catch(() => {});
  }
  // If we killed a PID, wait briefly (max 150ms) for port 4040 / process exit so restart doesn't race
  if (killed && pid) {
    for (let i = 0; i < 6; i += 1) {
      if (!isPidAlive(pid)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (isPidAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
}

async function stopCloudflareOnly() {
  const pidFile = path.join(getRunDir(), "cloudflared.pid");
  const pid = readPidFile(pidFile);
  if (pid && isPidAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  await fsp.unlink(pidFile).catch(() => {});
}

async function stopTailscaleOnly(expectedPort = Number(process.env.MAC_MCP_PORT || 3847)) {
  const bin = findBinary([
    ...tunnelBinaryCandidates("tailscale"),
    ...(process.platform === "darwin"
      ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"]
      : []),
  ]);
  // Zero-cost skip when Tailscale is not installed (avoids spawning bash on every switch!)
  if (!bin) return;
  // Non-destructive port-ownership guard (borrowed from gemini-pc-agent):
  // inspect `tailscale funnel status --json` and skip teardown if `/` proxies a foreign port.
  try {
    const { stdout } = await execFileAsync(bin, ["funnel", "status", "--json"], { timeout: 2500 });
    const raw = String(stdout || "").trim();
    if (raw) {
      const portRe = new RegExp(`:(?:${expectedPort})\\b`);
      if (raw === "{}" || raw === "null" || !/(?:127\.0\.0\.1|localhost):\d+/.test(raw)) {
        return;
      }
      if (!portRe.test(raw)) {
        return;
      }
    }
  } catch {
    // proceed to best-effort stop script when status JSON is unavailable
  }
  const stopScript = path.join(BIN_DIR, "stop-tailscale-funnel");
  if (fs.existsSync(stopScript)) {
    await runBashScript(stopScript, ["--funnel-only"], { timeout: 3000 }).catch(() => {});
  }
}

async function spawnNgrokProcess({ port = 3847, ngrokDomain = "" } = {}) {
  const bin = findBinary(tunnelBinaryCandidates("ngrok"));
  if (!bin) throw new Error("ngrok 未安装，请先运行: brew install ngrok");

  const runDir = getRunDir();
  await fsp.mkdir(runDir, { recursive: true });
  const pidFile = path.join(runDir, "ngrok.pid");
  const logFile = path.join(runDir, "ngrok.log");

  // Ensure local OAuth MCP server on `port` is running using Node 22+
  await ensureLocalMcpServer(port);

  const args = ["http", `127.0.0.1:${port}`, "--log=stdout", "--log-format=term"];
  if (ngrokDomain) args.push(`--url=${ngrokDomain}`);

  const cleanEnv = { ...process.env, MAC_MCP_PORT: String(port) };
  // ngrok free tier refuses to start with ERR_NGROK_9009 if any proxy env var is present.
  for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
    delete cleanEnv[k];
  }

  const outFd = fs.openSync(logFile, "w");
  const child = spawn(bin, args, {
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: cleanEnv,
  });
  child.unref();
  fs.closeSync(outFd);
  await fsp.writeFile(pidFile, `${child.pid}\n`, "utf8");
  return { pid: child.pid, logFile, bin };
}

async function waitForNgrokReady(pid, logFile, { maxWaitMs = 12_000, seq = null } = {}) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (seq !== null && seq !== switchSeq) return { cancelled: true };
    if (!isPidAlive(pid)) {
      const detail = tailFileSafe(logFile, 280);
      const classified = classifyNgrokError(null, detail);
      if (classified) {
        if (classified.exhausted) markNgrokQuotaExhausted(classified.ngrok_code);
        return { ok: false, error: classified.message, error_code: classified.code };
      }
      return { ok: false, error: `ngrok 提前退出${detail ? "：" + detail : `，请检查 ${logFile}`}` };
    }
    const probed = await probeNgrok();
    if (probed.running && probed.public_url) {
      return { ok: true, probed };
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  const detail = tailFileSafe(logFile, 220);
  return { ok: false, error: `ngrok 等待公网地址超时${detail ? "：" + detail : `，请检查 ${logFile}`}` };
}

async function spawnCloudflareProcess({ port = 3847, protocolOverride = "" } = {}) {
  const bin = findBinary(tunnelBinaryCandidates("cloudflared"));
  if (!bin) throw new Error("cloudflared 未安装，请先运行: brew install cloudflared");

  const runDir = getRunDir();
  await fsp.mkdir(runDir, { recursive: true });
  const pidFile = path.join(runDir, "cloudflared.pid");
  const logFile = path.join(runDir, "cloudflared.log");
  const cfProto = protocolOverride || getEffectiveCloudflareProtocol();

  await ensureLocalMcpServer(port);

  const outFd = fs.openSync(logFile, "w");
  const child = spawn(
    bin,
    ["tunnel", "--no-autoupdate", "--protocol", cfProto, "--url", `http://127.0.0.1:${port}`],
    { detached: true, stdio: ["ignore", outFd, outFd] },
  );
  child.unref();
  fs.closeSync(outFd);
  await fsp.writeFile(pidFile, `${child.pid}\n`, "utf8");
  return { pid: child.pid, logFile, bin, protocol: cfProto };
}

async function waitForCloudflareReady(pid, logFile, { maxWaitMs = 15_000, seq = null } = {}) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (seq !== null && seq !== switchSeq) return { cancelled: true };
    const probed = await probeCloudflare();
    if (probed.running && probed.public_url) {
      return { ok: true, probed };
    }
    if (!isPidAlive(pid)) {
      const detail = tailFileSafe(logFile, 280);
      const quicTimeout = /failed to dial to edge with quic|QUIC connection failed/i.test(detail);
      return { ok: false, quicTimeout, error: `Cloudflare Tunnel 提前退出${detail ? "：" + detail : `，请检查 ${logFile}`}` };
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  const detail = tailFileSafe(logFile, 220);
  const quicTimeout = /failed to dial to edge with quic|QUIC connection failed/i.test(detail);
  return { ok: false, quicTimeout, error: `Cloudflare Tunnel 启动超时${detail ? "：" + detail : `，请检查 ${logFile}`}` };
}

async function startTailscaleTunnel({ port = 3847 } = {}) {
  await ensureLocalMcpServer(port);
  const startScript = path.join(BIN_DIR, "start-tailscale-funnel");
  await runBashScript(startScript, ["--port", String(port)], {
    timeout: 20_000,
    env: { ...process.env, MAC_MCP_PORT: String(port), MAC_MCP_NODE_BIN: process.execPath },
  });
  return probeTailscale();
}

function buildFastStatusSnapshot({
  activeProvider,
  publicUrl = "",
  mcpUrl = "",
  ngrokDomain = "",
  customPublicUrl = "",
  starting = false,
  lastError = "",
  localMcp = null,
  publicProbe = null,
  sessionConfirmed = false,
  userDisabled = false,
  updatedAt = new Date().toISOString(),
  elapsedMs = 0,
}) {
  const ngrokBin = findBinary(tunnelBinaryCandidates("ngrok"));
  const cfBin = findBinary(tunnelBinaryCandidates("cloudflared"));
  const tsBin = findBinary([
    ...tunnelBinaryCandidates("tailscale"),
    ...(process.platform === "darwin" ? ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"] : []),
  ]);
  const providers = {
    ngrok: {
      provider: "ngrok",
      label: "ngrok",
      installed: Boolean(ngrokBin),
      bin: ngrokBin || null,
      launchd_plist: fs.existsSync(getNgrokPlistPath()),
      running: activeProvider === "ngrok",
      managed_by: activeProvider === "ngrok" ? "pid" : "",
      public_url: activeProvider === "ngrok" ? publicUrl : "",
      mcp_url: activeProvider === "ngrok" ? mcpUrl : "",
    },
    cloudflare: {
      provider: "cloudflare",
      label: "Cloudflare Tunnel",
      installed: Boolean(cfBin),
      bin: cfBin || null,
      running: activeProvider === "cloudflare",
      protocol: getEffectiveCloudflareProtocol(),
      public_url: activeProvider === "cloudflare" ? publicUrl : "",
      mcp_url: activeProvider === "cloudflare" ? mcpUrl : "",
    },
    tailscale: {
      provider: "tailscale",
      label: "Tailscale Funnel",
      installed: Boolean(tsBin),
      bin: tsBin || null,
      running: activeProvider === "tailscale",
      public_url: activeProvider === "tailscale" ? publicUrl : "",
      mcp_url: activeProvider === "tailscale" ? mcpUrl : "",
    },
    custom: {
      provider: "custom",
      label: "自定义域名",
      installed: true,
      running: activeProvider === "custom" && Boolean(customPublicUrl),
      public_url: customPublicUrl,
      mcp_url: customPublicUrl ? `${customPublicUrl}/mcp` : "",
    },
  };
  const tunnelLayer = buildTunnelLayer({
    activeProvider,
    publicUrl,
    mcpUrl,
    starting,
    lastError,
    publicProbe,
    sessionConfirmed,
  });
  const healthLayers = buildHealthLayers(localMcp, providers[activeProvider] || null, tunnelLayer);
  const connectivity = buildConnectivitySummary(localMcp, tunnelLayer, healthLayers);
  return {
    ok: true,
    platform: process.platform,
    bash_scripts_available: Boolean(resolveBash()),
    active_provider: activeProvider,
    user_disabled: Boolean(userDisabled),
    public_url: publicUrl,
    mcp_url: mcpUrl,
    ngrok_domain: ngrokDomain,
    custom_public_url: customPublicUrl,
    running_providers: activeProvider !== "off" ? [activeProvider] : [],
    providers,
    oauth_persistence: getOAuthPersistenceStatus(),
    ...(localMcp ? { local_mcp: localMcp } : {}),
    tunnel_layer: tunnelLayer,
    health_layers: healthLayers,
    connectivity,
    public_probe_interval_ms: getEffectivePublicProbeIntervalMs(),
    starting,
    ...(lastError ? { last_error: lastError } : {}),
    elapsed_ms: elapsedMs,
    updated_at: updatedAt,
  };
}

const VALID_TUNNEL_PROVIDERS = new Set(["ngrok", "cloudflare", "tailscale", "custom", "off"]);

/**
 * Mutually exclusively switch the active public tunnel provider (or turn all tunnels off)
 * without disturbing the running mac-mcp-server process.
 *
 * When `waitForReady` is false (interactive UI mode), spawns processes natively and returns
 * in milliseconds (~5-25ms), then pushes the confirmed public URL (or early error) via `onUpdate`.
 */
export async function switchTunnel({
  provider,
  port = 3847,
  ngrokDomain,
  customPublicUrl,
  forceRestart = false,
  waitForReady = true,
  onUpdate = null,
} = {}) {
  const t0 = Date.now();
  clearPublicProbeCache();
  const clean = String(provider || "").trim().toLowerCase();
  const normalized =
    clean === "cf"
      ? "cloudflare"
      : clean === "ts"
        ? "tailscale"
        : clean === "self" || clean === "domain"
          ? "custom"
          : clean;
  if (!VALID_TUNNEL_PROVIDERS.has(normalized)) {
    throw new Error(`Unsupported tunnel provider "${provider}". Use ngrok, cloudflare, tailscale, custom, or off.`);
  }

  const prev = loadTunnelState();
  const nextNgrokDomain =
    ngrokDomain !== undefined
      ? normalizeNgrokDomain(ngrokDomain)
      : (typeof prev.ngrok_domain === "string" ? prev.ngrok_domain.trim() : "") ||
        process.env.MAC_MCP_NGROK_DOMAIN?.trim() ||
        "";
  const nextCustomPublicUrl =
    customPublicUrl !== undefined
      ? normalizeCustomPublicUrl(customPublicUrl)
      : (typeof prev.custom_public_url === "string" ? prev.custom_public_url.trim() : "") ||
        process.env.MAC_MCP_PUBLIC_URL?.trim()?.replace(/\/+$/, "") ||
        "";

  if (normalized === "custom" && !nextCustomPublicUrl) {
    throw new Error("请先输入自定义公网域名（例如 https://mcp.yourdomain.com）");
  }

  const mySeq = ++switchSeq;

  const shouldStopTailscale =
    normalized !== "tailscale" &&
    (prev.active_provider === "tailscale" || String(prev.public_url || "").includes(".ts.net"));

  // Stop all other providers in parallel (zero-fork when idle -> <2ms)
  await Promise.all([
    normalized !== "ngrok" ? stopNgrokOnly() : Promise.resolve(),
    normalized !== "cloudflare" ? stopCloudflareOnly() : Promise.resolve(),
    shouldStopTailscale ? stopTailscaleOnly() : Promise.resolve(),
  ]);

  const nowTs = new Date().toISOString();

  if (normalized === "off") {
    await saveTunnelState({
      active_provider: "off",
      user_disabled: true,
      public_url: "",
      mcp_url: "",
      ngrok_domain: nextNgrokDomain,
      custom_public_url: nextCustomPublicUrl,
      last_error: "",
      updated_at: nowTs,
    });
    return buildFastStatusSnapshot({
      activeProvider: "off",
      userDisabled: true,
      ngrokDomain: nextNgrokDomain,
      customPublicUrl: nextCustomPublicUrl,
      updatedAt: nowTs,
      elapsedMs: Date.now() - t0,
    });
  }

  if (normalized === "custom") {
    const mcpUrl = `${nextCustomPublicUrl}/mcp`;
    await fsp.mkdir(getRunDir(), { recursive: true });
    await Promise.all([
      fsp.writeFile(getPublicUrlPath(), `${mcpUrl}\n`, "utf8"),
      saveTunnelState({
        active_provider: "custom",
        user_disabled: false,
        public_url: nextCustomPublicUrl,
        mcp_url: mcpUrl,
        ngrok_domain: nextNgrokDomain,
        custom_public_url: nextCustomPublicUrl,
        last_error: "",
        updated_at: nowTs,
      }),
    ]);
    return buildFastStatusSnapshot({
      activeProvider: "custom",
      publicUrl: nextCustomPublicUrl,
      mcpUrl,
      ngrokDomain: nextNgrokDomain,
      customPublicUrl: nextCustomPublicUrl,
      updatedAt: nowTs,
      elapsedMs: Date.now() - t0,
    });
  }

  if (normalized === "ngrok" || normalized === "cloudflare") {
    const expectedPublicUrl = normalized === "ngrok" && nextNgrokDomain ? `https://${nextNgrokDomain}` : "";
    const expectedMcpUrl = expectedPublicUrl ? `${expectedPublicUrl}/mcp` : "";

    // Zero-downtime fast path: only when caller did NOT explicitly request a restart
    // and ngrok's 4040 API confirms an active session on the exact same fixed domain
    // with a healthy local :3847 MCP server.
    if (normalized === "ngrok" && expectedPublicUrl && !forceRestart) {
      const [probed, localMcp] = await Promise.all([probeNgrok(), probeLocalMcp(port)]);
      const targetsPort = !probed.target_addr || probed.target_addr.includes(String(port));
      if (probed.api_online && targetsPort && probed.public_url.toLowerCase() === expectedPublicUrl.toLowerCase()) {
        if (!localMcp.healthy) await ensureLocalMcpServer(port);
        const refreshedLocal = localMcp.healthy ? localMcp : await probeLocalMcp(port);
        await Promise.all([
          fsp.mkdir(getRunDir(), { recursive: true }).then(() =>
            fsp.writeFile(getPublicUrlPath(), `${expectedMcpUrl}\n`, "utf8").catch(() => {}),
          ),
          saveTunnelState({
            active_provider: "ngrok",
            user_disabled: false,
            public_url: probed.public_url,
            mcp_url: `${probed.public_url}/mcp`,
            ngrok_domain: nextNgrokDomain,
            custom_public_url: nextCustomPublicUrl,
            last_error: "",
            updated_at: nowTs,
          }),
        ]);
        return buildFastStatusSnapshot({
          activeProvider: "ngrok",
          publicUrl: probed.public_url,
          mcpUrl: `${probed.public_url}/mcp`,
          ngrokDomain: nextNgrokDomain,
          customPublicUrl: nextCustomPublicUrl,
          starting: false,
          localMcp: refreshedLocal,
          sessionConfirmed: Boolean(probed.api_online && refreshedLocal.healthy),
          updatedAt: nowTs,
          elapsedMs: Date.now() - t0,
        });
      }
    }

    let procInfo;
    if (normalized === "ngrok") {
      await stopNgrokOnly();
      procInfo = await spawnNgrokProcess({ port, ngrokDomain: nextNgrokDomain });
    } else {
      await stopCloudflareOnly();
      procInfo = await spawnCloudflareProcess({ port });
    }

    await saveTunnelState({
      active_provider: normalized,
      user_disabled: false,
      public_url: expectedPublicUrl,
      mcp_url: expectedMcpUrl,
      ngrok_domain: nextNgrokDomain,
      custom_public_url: nextCustomPublicUrl,
      last_error: "",
      updated_at: nowTs,
    });
    if (expectedMcpUrl) {
      await fsp.writeFile(getPublicUrlPath(), `${expectedMcpUrl}\n`, "utf8").catch(() => {});
    }

    const finalizeBg = async () => {
      let result = normalized === "ngrok"
        ? await waitForNgrokReady(procInfo.pid, procInfo.logFile, { seq: mySeq })
        : await waitForCloudflareReady(procInfo.pid, procInfo.logFile, { seq: mySeq });
      // Auto-fallback to HTTP/2 when caller overrode protocol to QUIC/auto and QUIC timed out
      if (normalized === "cloudflare" && !result.ok && !result.cancelled && result.quicTimeout && procInfo.protocol !== "http2") {
        await stopCloudflareOnly();
        procInfo = await spawnCloudflareProcess({ port, protocolOverride: "http2" });
        result = await waitForCloudflareReady(procInfo.pid, procInfo.logFile, { seq: mySeq });
        if (result.ok && result.probed) {
          result.probed.quic_fallback_note = "检测到 QUIC 超时，已自动回退到 HTTP/2";
        }
      }
      if (result.cancelled || mySeq !== switchSeq) return null;
      const doneTs = new Date().toISOString();
      if (result.ok && result.probed?.public_url) {
        const pub = result.probed.public_url;
        const mcp = result.probed.mcp_url || `${pub}/mcp`;
        clearPublicProbeCache(pub);
        await Promise.all([
          fsp.writeFile(getPublicUrlPath(), `${mcp}\n`, "utf8").catch(() => {}),
          saveTunnelState({
            active_provider: normalized,
            user_disabled: false,
            public_url: pub,
            mcp_url: mcp,
            ngrok_domain: nextNgrokDomain,
            custom_public_url: nextCustomPublicUrl,
            last_error: "",
            updated_at: doneTs,
          }),
        ]);
        const localMcp = await probeLocalMcp(port);
        const sessionConfirmed = Boolean(normalized === "ngrok" && result.probed?.api_online && localMcp?.healthy);
        const readySnap = buildFastStatusSnapshot({
          activeProvider: normalized,
          publicUrl: pub,
          mcpUrl: mcp,
          ngrokDomain: nextNgrokDomain,
          customPublicUrl: nextCustomPublicUrl,
          starting: false,
          localMcp,
          sessionConfirmed,
          updatedAt: doneTs,
          elapsedMs: Date.now() - t0,
        });
        onUpdate?.(readySnap);
        return readySnap;
      }
      const errMsg = result.error || `${normalized} 启动失败`;
      // Never overwrite active_provider to "off" on transient startup failure:
      // preserve the user's desired provider so auto-restore on reboot/reinstall still works.
      await saveTunnelState({
        active_provider: normalized,
        user_disabled: false,
        public_url: "",
        mcp_url: expectedMcpUrl,
        ngrok_domain: nextNgrokDomain,
        custom_public_url: nextCustomPublicUrl,
        last_error: errMsg,
        updated_at: doneTs,
      }).catch(() => {});
      const localMcp = await probeLocalMcp(port);
      const failSnap = buildFastStatusSnapshot({
        activeProvider: normalized,
        publicUrl: "",
        mcpUrl: expectedMcpUrl,
        ngrokDomain: nextNgrokDomain,
        customPublicUrl: nextCustomPublicUrl,
        starting: false,
        lastError: errMsg,
        localMcp,
        updatedAt: doneTs,
        elapsedMs: Date.now() - t0,
      });
      onUpdate?.(failSnap);
      return failSnap;
    };

    if (!waitForReady) {
      finalizeBg().catch(() => {});
      return buildFastStatusSnapshot({
        activeProvider: normalized,
        publicUrl: expectedPublicUrl,
        mcpUrl: expectedMcpUrl,
        ngrokDomain: nextNgrokDomain,
        customPublicUrl: nextCustomPublicUrl,
        starting: true,
        updatedAt: nowTs,
        elapsedMs: Date.now() - t0,
      });
    }

    const done = await finalizeBg();
    if (done?.last_error) throw new Error(done.last_error);
    return done || getTunnelStatus();
  }

  // Tailscale Funnel
  const started = await startTailscaleTunnel({ port });
  if (started?.mcp_url) {
    await fsp.mkdir(getRunDir(), { recursive: true });
    await fsp.writeFile(getPublicUrlPath(), `${started.mcp_url}\n`, "utf8");
  }
  await saveTunnelState({
    active_provider: normalized,
    public_url: started?.public_url || "",
    mcp_url: started?.mcp_url || "",
    ngrok_domain: nextNgrokDomain,
    custom_public_url: nextCustomPublicUrl,
    updated_at: nowTs,
  });
  return getTunnelStatus();
}

/**
 * Auto-restore a fixed-domain public tunnel (and local :3847 OAuth MCP server) on app/server
 * boot after a Mac reboot or service restart, without interrupting an already-running tunnel.
 * Only restores fixed-domain modes (`ngrok` with `ngrok_domain`, or `custom` reverse-proxy) so
 * Gemini's saved OAuth connector URL stays stable and never needs re-authorization.
 */
export async function restoreSavedTunnelIfNeeded({
  port = Number(process.env.MAC_MCP_PORT || 3847),
  alreadyServingMcpPort = false,
  onUpdate = null,
} = {}) {
  if (process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL === "1") {
    return { restored: false, skipped: true, reason: "disabled_by_env" };
  }
  const saved = loadTunnelState();
  const rawProvider = String(saved.active_provider || "").trim().toLowerCase();
  const userDisabled = saved.user_disabled === true;
  const fixedDomain =
    safeNormalizeNgrokDomain(saved.ngrok_domain) ||
    safeNormalizeNgrokDomain(process.env.MAC_MCP_NGROK_DOMAIN) ||
    "";

  // Respect explicit user "off" AND explicit switches to cloudflare/tailscale;
  // never hijack cloudflare/tailscale back to ngrok on reload!
  const provider = userDisabled
    ? "off"
    : (rawProvider === "ngrok" || rawProvider === "custom" || rawProvider === "cloudflare" || rawProvider === "tailscale"
        ? rawProvider
        : (fixedDomain && findBinary(tunnelBinaryCandidates("ngrok")) ? "ngrok" : rawProvider));

  if (provider === "ngrok") {
    if (!fixedDomain) {
      return { restored: false, skipped: true, reason: "no_fixed_ngrok_domain" };
    }
    const usageStore = loadNgrokUsageStore();
    if (saved.error_code === "ngrok_quota_exhausted" || usageStore.quota_exhausted) {
      return { restored: false, skipped: true, reason: "ngrok_quota_exhausted", provider: "ngrok" };
    }
    const expectedUrl = `https://${fixedDomain.toLowerCase()}`;
    if (!alreadyServingMcpPort) {
      await ensureLocalMcpServer(port).catch(() => {});
      // Wait briefly for local :3847 MCP server to listen before connecting ngrok
      const waitDeadline = Date.now() + 2500;
      while (Date.now() < waitDeadline) {
        if (await isLocalMcpHealthy(port)) break;
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    const probed = await probeNgrok();
    const targetsPort = !probed.target_addr || probed.target_addr.includes(String(port));
    if (probed.api_online && targetsPort && probed.public_url.toLowerCase() === expectedUrl) {
      const localMcp = await probeLocalMcp(port);
      const liveSnap = buildFastStatusSnapshot({
        activeProvider: "ngrok",
        publicUrl: probed.public_url,
        mcpUrl: `${probed.public_url}/mcp`,
        ngrokDomain: fixedDomain,
        customPublicUrl: typeof saved.custom_public_url === "string" ? saved.custom_public_url.trim() : "",
        starting: false,
        localMcp,
        sessionConfirmed: Boolean(localMcp?.healthy),
      });
      onUpdate?.(liveSnap);
      return { restored: false, alreadyRunning: true, provider: "ngrok", public_url: probed.public_url };
    }

    const attemptStart = async (retryIdx = 0) => {
      const seqBefore = switchSeq;
      try {
        const snap = await switchTunnel({
          provider: "ngrok",
          port,
          ngrokDomain: fixedDomain,
          forceRestart: true,
          waitForReady: false,
          onUpdate: (nextSnap) => {
            onUpdate?.(nextSnap);
            if (nextSnap?.last_error && retryIdx < 2 && switchSeq === seqBefore + 1) {
              const delayMs = retryIdx === 0 ? 5000 : 15000;
              const timer = setTimeout(() => {
                if (switchSeq !== seqBefore + 1) return;
                attemptStart(retryIdx + 1).catch(() => {});
              }, delayMs);
              timer.unref?.();
            }
          },
        });
        onUpdate?.(snap);
        return { restored: true, provider: "ngrok", public_url: snap.public_url, mcp_url: snap.mcp_url };
      } catch (err) {
        return { restored: false, provider: "ngrok", error: err?.message || String(err) };
      }
    };
    return attemptStart(0);
  }

  if (provider === "custom" && typeof saved.custom_public_url === "string" && saved.custom_public_url.trim()) {
    if (!alreadyServingMcpPort) {
      await ensureLocalMcpServer(port).catch(() => {});
    }
    return { restored: true, provider: "custom", public_url: saved.custom_public_url.trim() };
  }

  return { restored: false, skipped: true, provider: provider || "off" };
}

/**
 * Local-first tunnel & MCP health watchdog (B1: stop ngrok free-tier probe burn).
 *
 * Strategy:
 * - Every tick (default 30s): check local :3847/health + local tunnel process state
 *   (ngrok 127.0.0.1:4040 loopback API / cloudflared PID / tailscale status) — ZERO public requests.
 * - Also samples ngrok's local 4040 request stats for the estimated monthly usage meter.
 * - Public /health probe runs at most once per `publicProbeIntervalMs` (default 12 hours),
 *   plus immediately after a local/process anomaly or self-heal/reconnect verification.
 * - When ERR_NGROK_727 / ERR_NGROK_725 is detected, classifies as `quota_exhausted` and
 *   stops futile restart loops with an actionable message.
 */
export async function runTunnelWatchdogTick({
  port = Number(process.env.MAC_MCP_PORT || 3847),
  alreadyServingMcpPort = false,
  state,
  nowMs = Date.now(),
  failureThreshold = 2,
  publicProbeIntervalMs,
  loadStateFn = loadTunnelState,
  saveStateFn = saveTunnelState,
  probeLocalFn = probeLocalMcp,
  ensureLocalFn = ensureLocalMcpServer,
  probeTunnelProcessFn = null,
  probePublicHealthFn = null,
  healTunnelFn = null,
  onUpdate = null,
} = {}) {
  const safePublicIntervalMs = getEffectivePublicProbeIntervalMs(publicProbeIntervalMs);
  const wd = state || {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
    lastPublicProbeAtMs: 0,
    pendingPublicVerify: false,
    publicProbeCount: 0,
  };
  if (wd.lastPublicProbeAtMs === undefined) wd.lastPublicProbeAtMs = 0;
  if (wd.pendingPublicVerify === undefined) wd.pendingPublicVerify = false;
  if (wd.publicProbeCount === undefined) wd.publicProbeCount = 0;
  if (wd.healing) return { action: "busy", state: wd };

  const saved = loadStateFn() || {};
  if (saved.user_disabled === true) {
    wd.consecutiveFailures = 0;
    wd.pendingPublicVerify = false;
    return { action: "disabled", state: wd };
  }
  const provider = String(saved.active_provider || "").trim().toLowerCase();
  if (!provider || provider === "off") {
    wd.consecutiveFailures = 0;
    wd.pendingPublicVerify = false;
    return { action: "skip_no_fixed_tunnel", state: wd };
  }
  const fixedDomain =
    safeNormalizeNgrokDomain(saved.ngrok_domain) ||
    safeNormalizeNgrokDomain(process.env.MAC_MCP_NGROK_DOMAIN) ||
    "";
  const savedPublicUrl = typeof saved.public_url === "string" ? saved.public_url.trim().replace(/\/+$/, "") : "";
  let publicBase =
    provider === "ngrok" && fixedDomain
      ? `https://${fixedDomain.toLowerCase()}`
      : (provider === "custom" && typeof saved.custom_public_url === "string"
          ? saved.custom_public_url.trim().replace(/\/+$/, "")
          : (provider === "cloudflare" || provider === "tailscale" ? savedPublicUrl : ""));

  if (!publicBase && provider !== "cloudflare" && provider !== "tailscale") {
    wd.consecutiveFailures = 0;
    wd.pendingPublicVerify = false;
    return { action: "skip_no_fixed_tunnel", state: wd };
  }

  // Stop futile heal loops when this month's ngrok quota is already confirmed exhausted
  const monthKey = currentMonthKey(nowMs);
  if (provider === "ngrok" && wd.quotaExhaustedMonth === monthKey && !probePublicHealthFn) {
    return {
      action: "quota_exhausted",
      error_code: "ngrok_quota_exhausted",
      message: NGROK_QUOTA_EXHAUSTED_MSG,
      publicProbeSkipped: true,
      state: wd,
    };
  }

  // 1. Check local :3847 MCP server health first (loopback only)
  let localOk = alreadyServingMcpPort;
  let localSnap = alreadyServingMcpPort ? { port, healthy: true } : null;
  if (!alreadyServingMcpPort) {
    const localRes = await probeLocalFn(port).catch(() => ({ port, healthy: false }));
    localSnap = localRes;
    localOk = Boolean(localRes?.healthy);
    if (!localOk) {
      wd.pendingPublicVerify = true;
      await ensureLocalFn(port).catch(() => {});
    }
  }

  // 2. Check local tunnel process state (loopback/PID only — zero public requests)
  let processOk = true;
  let processInfo = null;
  const shouldCheckRealProcess = Boolean(probeTunnelProcessFn) || !probePublicHealthFn;
  if (shouldCheckRealProcess) {
    if (probeTunnelProcessFn) {
      processInfo = await probeTunnelProcessFn(provider).catch(() => ({ running: false }));
    } else if (provider === "ngrok") {
      processInfo = await probeNgrok().catch(() => ({ running: false }));
      // Sample local 4040 request stats for monthly estimate (pure loopback, no secrets saved)
      await sampleNgrokLocalUsage({ nowMs }).catch(() => {});
    } else if (provider === "cloudflare") {
      processInfo = await probeCloudflare().catch(() => ({ running: false }));
    } else if (provider === "tailscale") {
      processInfo = await probeTailscale().catch(() => ({ running: false }));
    } else {
      processInfo = { running: true, external: true };
    }
    if (!publicBase && processInfo?.public_url) {
      publicBase = String(processInfo.public_url).trim().replace(/\/+$/, "");
    }
    if (provider !== "custom") {
      processOk = Boolean(processInfo?.running);
      if (!processOk) {
        wd.pendingPublicVerify = true;
      }
    }
  }

  // 3. Decide whether a low-frequency public /health probe is due
  const dueForHourlyProbe = wd.lastPublicProbeAtMs === 0 || (nowMs - wd.lastPublicProbeAtMs) >= safePublicIntervalMs;
  const shouldProbePublic = dueForHourlyProbe || Boolean(wd.pendingPublicVerify) || !localOk || !processOk;

  if (!shouldProbePublic) {
    return {
      action: "healthy_local",
      provider,
      localOk,
      processOk,
      publicProbeSkipped: true,
      state: wd,
    };
  }

  // 4. If the tunnel process itself is dead, act without wasting a public request
  if (!processOk) {
    // Cloudflare Quick Tunnel has a random URL per restart — never rotate silently!
    if (provider === "cloudflare") {
      const downSnap = buildFastStatusSnapshot({
        activeProvider: "cloudflare",
        publicUrl: "",
        mcpUrl: "",
        ngrokDomain: fixedDomain,
        customPublicUrl: typeof saved.custom_public_url === "string" ? saved.custom_public_url : "",
        localMcp: localSnap,
        lastError: "Cloudflare Tunnel 进程已退出，请手动重新连接（Quick 地址重连后会变化）",
        updatedAt: new Date(nowMs).toISOString(),
      });
      downSnap.health_layers.tunnel_process = {
        ok: false,
        state: "down",
        label: "隧道进程",
        detail: "Cloudflare Tunnel 进程未运行",
      };
      downSnap.connectivity = buildConnectivitySummary(localSnap, downSnap.tunnel_layer, downSnap.health_layers);
      onUpdate?.(downSnap);
      return { action: "process_down", provider: "cloudflare", localOk, processOk: false, publicProbeSkipped: true, state: wd };
    }
    if ((provider === "ngrok" && fixedDomain) || provider === "tailscale") {
      wd.consecutiveFailures += 1;
      if (wd.lastHealAtMs > 0 && nowMs - wd.lastHealAtMs < wd.backoffMs) {
        return { action: "backoff_wait", consecutiveFailures: wd.consecutiveFailures, publicProbeSkipped: true, state: wd };
      }
      wd.healing = true;
      wd.lastHealAtMs = nowMs;
      wd.backoffMs = Math.min(120_000, wd.backoffMs * 2);
      try {
        const doHeal = healTunnelFn || (async () =>
          switchTunnel({
            provider,
            port,
            ...(provider === "ngrok" ? { ngrokDomain: fixedDomain } : {}),
            forceRestart: true,
            waitForReady: true,
            onUpdate,
          }));
        const snap = await doHeal();
        onUpdate?.(snap);
        wd.consecutiveFailures = 0;
        wd.pendingPublicVerify = true; // Verify public endpoint once after reconnect
        return { action: "healed", reason: "process_down", provider, publicProbeSkipped: true, state: wd };
      } catch (err) {
        return { action: "heal_failed", reason: "process_down", error: err?.message || String(err), state: wd };
      } finally {
        wd.healing = false;
      }
    }
  }

  if (!publicBase) {
    return { action: "healthy_local", provider, localOk, processOk, publicProbeSkipped: true, state: wd };
  }

  // 5. Run public /health probe (every 12h by default, or exception/post-heal verification)
  const checkPublic = probePublicHealthFn || (async (url) => {
    const r = await probePublicTunnelHealth(url, { force: true, timeoutMs: 5000 });
    return {
      ok: Boolean(r?.ok),
      status: r?.http_status ?? 0,
      error: r?.error || null,
      error_code: r?.error_code || null,
      ngrok_error_code: r?.ngrok_error_code || null,
    };
  });

  wd.publicProbeCount += 1;
  const pub = await checkPublic(publicBase);

  // Detect ERR_NGROK_727 / ERR_NGROK_725 quota exhaustion — never loop-restart!
  const classified = pub?.error_code === "ngrok_quota_exhausted"
    ? { code: "ngrok_quota_exhausted", ngrok_code: pub.ngrok_error_code || "ERR_NGROK_727", exhausted: true, message: NGROK_QUOTA_EXHAUSTED_MSG }
    : classifyNgrokError(pub?.status, pub?.error || "");
  if (classified?.exhausted) {
    wd.quotaExhaustedMonth = monthKey;
    wd.consecutiveFailures = 0;
    wd.pendingPublicVerify = false;
    wd.lastPublicProbeAtMs = nowMs;
    if (!probePublicHealthFn) {
      markNgrokQuotaExhausted(classified.ngrok_code, nowMs);
      await saveStateFn({
        ...saved,
        last_error: NGROK_QUOTA_EXHAUSTED_MSG,
        error_code: "ngrok_quota_exhausted",
        updated_at: new Date(nowMs).toISOString(),
      }).catch(() => {});
    }
    const exhaustedSnap = buildFastStatusSnapshot({
      activeProvider: provider,
      publicUrl: "",
      mcpUrl: saved.mcp_url || `${publicBase}/mcp`,
      ngrokDomain: fixedDomain,
      customPublicUrl: typeof saved.custom_public_url === "string" ? saved.custom_public_url : "",
      localMcp: localSnap,
      lastError: NGROK_QUOTA_EXHAUSTED_MSG,
      updatedAt: new Date(nowMs).toISOString(),
    });
    exhaustedSnap.tunnel_layer.error_code = "ngrok_quota_exhausted";
    exhaustedSnap.health_layers.public_endpoint = {
      ok: false,
      state: "quota_exhausted",
      label: "对外地址",
      detail: NGROK_QUOTA_EXHAUSTED_MSG,
    };
    exhaustedSnap.connectivity = buildConnectivitySummary(localSnap, exhaustedSnap.tunnel_layer, exhaustedSnap.health_layers);
    onUpdate?.(exhaustedSnap);
    return {
      action: "quota_exhausted",
      status: pub?.status ?? 403,
      error_code: "ngrok_quota_exhausted",
      ngrok_error_code: classified.ngrok_code,
      message: NGROK_QUOTA_EXHAUSTED_MSG,
      state: wd,
    };
  }

  if (pub?.ok && localOk && processOk) {
    wd.consecutiveFailures = 0;
    wd.backoffMs = 15_000;
    wd.pendingPublicVerify = false;
    wd.lastPublicProbeAtMs = nowMs;
    return { action: "healthy", status: pub.status || 200, publicProbeSkipped: false, state: wd };
  }

  // Behind macOS system proxies, direct public probe may fail with status=0 even while ngrok 4040 confirms an active tunnel.
  if (!probePublicHealthFn && provider === "ngrok" && localOk && processOk && (pub?.status ?? 0) === 0) {
    const ngrokSnap = processInfo || await probeNgrok().catch(() => null);
    if (ngrokSnap?.running && String(ngrokSnap.public_url || "").toLowerCase().replace(/\/+$/, "") === publicBase) {
      wd.consecutiveFailures = 0;
      wd.backoffMs = 15_000;
      wd.pendingPublicVerify = false;
      wd.lastPublicProbeAtMs = nowMs;
      return { action: "healthy_session_confirmed", status: 0, publicProbeSkipped: false, state: wd };
    }
  }

  wd.consecutiveFailures += 1;
  wd.pendingPublicVerify = true;
  if (wd.consecutiveFailures < failureThreshold) {
    return { action: "degraded_wait", consecutiveFailures: wd.consecutiveFailures, status: pub?.status ?? 0, state: wd };
  }
  if (wd.lastHealAtMs > 0 && nowMs - wd.lastHealAtMs < wd.backoffMs) {
    return { action: "backoff_wait", consecutiveFailures: wd.consecutiveFailures, status: pub?.status ?? 0, state: wd };
  }

  wd.healing = true;
  wd.lastHealAtMs = nowMs;
  wd.backoffMs = Math.min(120_000, wd.backoffMs * 2);
  try {
    console.error(
      `[tunnel-watchdog] public /health failed (status=${pub?.status ?? 0}, localOk=${localOk}, processOk=${processOk}, streak=${wd.consecutiveFailures}); self-healing ${provider}...`,
    );
    if (!alreadyServingMcpPort) {
      await ensureLocalFn(port).catch(() => {});
    }
    if (provider === "ngrok" && fixedDomain) {
      const doHeal = healTunnelFn || (async () =>
        switchTunnel({
          provider: "ngrok",
          port,
          ngrokDomain: fixedDomain,
          forceRestart: true,
          waitForReady: true,
          onUpdate,
        }));
      const snap = await doHeal();
      onUpdate?.(snap);
      wd.consecutiveFailures = 0;
      wd.pendingPublicVerify = true;
      return { action: "healed", provider, status: pub?.status ?? 0, state: wd };
    }
    wd.consecutiveFailures = 0;
    return { action: localOk ? "unhealable_custom" : "healed_local", provider, status: pub?.status ?? 0, state: wd };
  } catch (err) {
    console.error(`[tunnel-watchdog] self-heal failed: ${err?.message || err}`);
    return { action: "heal_failed", error: err?.message || String(err), state: wd };
  } finally {
    wd.healing = false;
  }
}

let activeTunnelWatchdogTimer = null;

function tryClaimWatchdogLease(leaseMs = 90_000) {
  const lockFile = path.join(getRunDir(), "tunnel-watchdog.lock");
  const now = Date.now();
  try {
    const raw = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    const ownerPid = Number(raw?.pid || 0);
    const expiresAt = Number(raw?.expires_at || 0);
    if (ownerPid && ownerPid !== process.pid && expiresAt > now) {
      try {
        process.kill(ownerPid, 0);
        return false; // another live process owns the watchdog lease
      } catch {
        // owner pid is dead; take over lease
      }
    }
  } catch {}
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const tmp = `${lockFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, expires_at: now + leaseMs }), "utf8");
    fs.renameSync(tmp, lockFile);
  } catch {}
  return true;
}

/**
 * Start background periodic health watchdog for fixed-domain tunnels (30s interval, unref'd).
 */
export function startTunnelHealthWatchdog({
  port = Number(process.env.MAC_MCP_PORT || 3847),
  alreadyServingMcpPort = false,
  intervalMs = Number(process.env.MAC_MCP_WATCHDOG_INTERVAL_MS || DEFAULT_WATCHDOG_INTERVAL_MS),
  publicProbeIntervalMs = Number(process.env.MAC_MCP_PUBLIC_PROBE_INTERVAL_MS || DEFAULT_PUBLIC_PROBE_INTERVAL_MS),
  onUpdate = null,
} = {}) {
  if (process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL === "1") return () => {};
  if (activeTunnelWatchdogTimer) {
    clearInterval(activeTunnelWatchdogTimer);
    activeTunnelWatchdogTimer = null;
  }
  const safeInterval = Math.max(10_000, Math.min(300_000, Number(intervalMs) || DEFAULT_WATCHDOG_INTERVAL_MS));
  const safePublicInterval = getEffectivePublicProbeIntervalMs(publicProbeIntervalMs);
  const wdState = {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
    lastPublicProbeAtMs: 0,
    pendingPublicVerify: false,
    publicProbeCount: 0,
  };
  activeTunnelWatchdogTimer = setInterval(() => {
    if (!tryClaimWatchdogLease(Math.max(90_000, safeInterval * 3))) return;
    runTunnelWatchdogTick({
      port,
      alreadyServingMcpPort,
      publicProbeIntervalMs: safePublicInterval,
      state: wdState,
      onUpdate,
    }).catch(() => {});
  }, safeInterval);
  activeTunnelWatchdogTimer.unref?.();
  return () => {
    if (activeTunnelWatchdogTimer) {
      clearInterval(activeTunnelWatchdogTimer);
      activeTunnelWatchdogTimer = null;
    }
  };
}
