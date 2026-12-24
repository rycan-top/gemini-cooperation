import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { homeDir, resolveBash, unsupportedError } from "./platform.js";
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
  let publicUrl = "";
  if (running) {
    try {
      const log = fs.readFileSync(path.join(runDir, "cloudflared.log"), "utf8");
      const m = log.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
      if (m) publicUrl = m[0];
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
        "-o", "/dev/null",
        "-w", "%{http_code}",
        "--max-time", String(timeoutSec),
        "-H", "ngrok-skip-browser-warning: 1",
        healthUrl,
      ],
      { timeout: (timeoutSec + 1) * 1000 },
    );
    const code = Number(String(stdout || "").trim());
    if (Number.isInteger(code) && code >= 100 && code < 600) {
      const ok = code >= 200 && code < 300;
      return {
        probed: true,
        ok,
        http_status: code,
        latency_ms: Date.now() - t0,
        error: ok ? null : `HTTP ${code}`,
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

async function probePublicTunnelHealth(publicUrl, { force = false, timeoutMs = 4500 } = {}) {
  const clean = String(publicUrl || "").trim().replace(/\/+$/, "");
  if (!clean || !/^https?:\/\//i.test(clean)) return null;
  const now = Date.now();
  const cached = publicProbeCache.get(clean);
  if (!force && cached && now - cached.checkedAt < PUBLIC_PROBE_TTL_MS) {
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
    if (res.ok) {
      const json = await res.json().catch(() => null);
      bodyOk = json?.ok === true;
    }
    result = {
      probed: true,
      ok: bodyOk,
      http_status: res.status,
      latency_ms: latencyMs,
      error: bodyOk ? null : (res.ok ? "公网返回非 MCP 健康页（可能为网关拦截页）" : `HTTP ${res.status}`),
      checked_at: new Date().toISOString(),
    };
  } catch (err) {
    const curlFallback = await probePublicViaCurl(healthUrl, Math.max(2, Math.round(timeoutMs / 1000)));
    if (curlFallback) {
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
  publicProbe = null,
  sessionConfirmed = false,
}) {
  const provider = activeProvider || "off";
  const label = PROVIDER_LABELS[provider] || provider;
  let state = "off";
  let effectiveProbeOk = publicProbe ? Boolean(publicProbe.ok) : null;
  let effectiveProbeError = publicProbe?.error || lastError || null;
  let probeNote = null;

  if (provider === "off") {
    state = "off";
  } else if (starting) {
    state = "connecting";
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
    ...(probeNote ? { probe_note: probeNote } : {}),
    checked_at: publicProbe?.checked_at || null,
  };
}

function buildConnectivitySummary(localMcp, tunnelLayer) {
  if (localMcp && !localMcp.healthy) {
    return {
      status: "local_down",
      label: "本地 MCP 未启动",
      detail: localMcp.error || `${LOOPBACK_HOST}:${localMcp.port} 未响应`,
    };
  }
  if (tunnelLayer.state === "connected") {
    return {
      status: "ready",
      label: "MCP 就绪",
      detail: `本地 :${localMcp?.port || 3847} 与公网隧道（${tunnelLayer.label}）均已连通`,
    };
  }
  if (tunnelLayer.state === "connecting") {
    return {
      status: "tunnel_connecting",
      label: "仅本地 · 隧道连接中",
      detail: `本地 :${localMcp?.port || 3847} 运行中，正在等待 ${tunnelLayer.label} 建立公网连接`,
    };
  }
  if (tunnelLayer.state === "disconnected") {
    return {
      status: "tunnel_error",
      label: "仅本地 · 隧道未通",
      detail: tunnelLayer.probe_error || `${tunnelLayer.label} 公网不可达，Gemini 云端无法访问本机`,
    };
  }
  return {
    status: "local_only",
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
  const tunnelLayer = buildTunnelLayer({
    activeProvider,
    publicUrl: activePublicUrl,
    mcpUrl: activeMcpUrl,
    starting: false,
    lastError: !preferred && fallbackSavedProvider ? (saved.last_error || "隧道未运行") : "",
    publicProbe,
    sessionConfirmed,
  });
  const connectivity = buildConnectivitySummary(localMcp, tunnelLayer);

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
    connectivity,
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
      if (/127\.0\.0\.1:\d+|localhost:\d+/.test(raw) && !portRe.test(raw)) {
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
      if (/ERR_NGROK_9009|http_proxy/i.test(detail)) {
        return { ok: false, error: "ngrok 免费版不支持通过 http_proxy 代理连接（ERR_NGROK_9009）。请关闭系统 HTTP 代理或开启 TUN 模式，也可改用 Cloudflare Tunnel / Tailscale。" };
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

async function spawnCloudflareProcess({ port = 3847 } = {}) {
  const bin = findBinary(tunnelBinaryCandidates("cloudflared"));
  if (!bin) throw new Error("cloudflared 未安装，请先运行: brew install cloudflared");

  const runDir = getRunDir();
  await fsp.mkdir(runDir, { recursive: true });
  const pidFile = path.join(runDir, "cloudflared.pid");
  const logFile = path.join(runDir, "cloudflared.log");
  const cfProto = process.env.MAC_MCP_CF_PROTOCOL || "auto";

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
  return { pid: child.pid, logFile, bin };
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
      return { ok: false, error: `Cloudflare Tunnel 提前退出${detail ? "：" + detail : `，请检查 ${logFile}`}` };
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  const detail = tailFileSafe(logFile, 220);
  return { ok: false, error: `Cloudflare Tunnel 启动超时${detail ? "：" + detail : `，请检查 ${logFile}`}` };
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
  const connectivity = buildConnectivitySummary(localMcp, tunnelLayer);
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
    connectivity,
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

  // Stop all other providers in parallel (zero-fork when idle -> <2ms)
  await Promise.all([
    normalized !== "ngrok" ? stopNgrokOnly() : Promise.resolve(),
    normalized !== "cloudflare" ? stopCloudflareOnly() : Promise.resolve(),
    normalized !== "tailscale" ? stopTailscaleOnly() : Promise.resolve(),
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
      const result = normalized === "ngrok"
        ? await waitForNgrokReady(procInfo.pid, procInfo.logFile, { seq: mySeq })
        : await waitForCloudflareReady(procInfo.pid, procInfo.logFile, { seq: mySeq });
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

  // Respect explicit user "off"; otherwise recover fixed-domain ngrok automatically
  // on app boot, hot-reload, or reinstall (even if an older failure cleared active_provider).
  const provider = userDisabled
    ? "off"
    : (rawProvider === "ngrok" || rawProvider === "custom"
        ? rawProvider
        : (fixedDomain && findBinary(tunnelBinaryCandidates("ngrok")) ? "ngrok" : rawProvider));

  if (provider === "ngrok") {
    if (!fixedDomain) {
      return { restored: false, skipped: true, reason: "no_fixed_ngrok_domain" };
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
 * Pure single-tick tunnel & local MCP health watchdog (inspired by gemini-pc-agent/watchdog.py).
 * Detects 502/503/504/unreachable public `/health` or dead local :3847 MCP server after wake/restart,
 * requiring `failureThreshold` consecutive failures + exponential backoff before self-healing.
 */
export async function runTunnelWatchdogTick({
  port = Number(process.env.MAC_MCP_PORT || 3847),
  alreadyServingMcpPort = false,
  state,
  nowMs = Date.now(),
  failureThreshold = 2,
  loadStateFn = loadTunnelState,
  probeLocalFn = probeLocalMcp,
  ensureLocalFn = ensureLocalMcpServer,
  probePublicHealthFn = null,
  healTunnelFn = null,
  onUpdate = null,
} = {}) {
  const wd = state || {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
  };
  if (wd.healing) return { action: "busy", state: wd };

  const saved = loadStateFn() || {};
  if (saved.user_disabled === true) {
    wd.consecutiveFailures = 0;
    return { action: "disabled", state: wd };
  }
  const provider = String(saved.active_provider || "").trim().toLowerCase();
  const fixedDomain =
    safeNormalizeNgrokDomain(saved.ngrok_domain) ||
    safeNormalizeNgrokDomain(process.env.MAC_MCP_NGROK_DOMAIN) ||
    "";
  const publicBase =
    provider === "ngrok" && fixedDomain
      ? `https://${fixedDomain.toLowerCase()}`
      : (provider === "custom" && typeof saved.custom_public_url === "string" ? saved.custom_public_url.trim().replace(/\/+$/, "") : "");

  if (!publicBase) {
    wd.consecutiveFailures = 0;
    return { action: "skip_no_fixed_tunnel", state: wd };
  }

  // 1. Check local :3847 MCP server health first
  let localOk = alreadyServingMcpPort;
  if (!alreadyServingMcpPort) {
    const localRes = await probeLocalFn(port).catch(() => ({ healthy: false }));
    localOk = Boolean(localRes?.healthy);
    if (!localOk) {
      await ensureLocalFn(port).catch(() => {});
    }
  }

  // 2. Probe public /health (reuses ngrok-skip-browser-warning + curl proxy fallback + strict j.ok === true)
  const checkPublic = probePublicHealthFn || (async (url) => {
    const r = await probePublicTunnelHealth(url, { force: true, timeoutMs: 5000 });
    return { ok: Boolean(r?.ok), status: r?.http_status ?? 0, error: r?.error || null };
  });

  const pub = await checkPublic(publicBase);
  if (pub?.ok && localOk) {
    wd.consecutiveFailures = 0;
    wd.backoffMs = 15_000;
    return { action: "healthy", status: pub.status || 200, state: wd };
  }

  // Behind macOS system proxies, direct public probe may fail with status=0 even while ngrok 4040 confirms an active tunnel.
  if (!probePublicHealthFn && provider === "ngrok" && localOk && (pub?.status ?? 0) === 0) {
    const ngrokSnap = await probeNgrok().catch(() => null);
    if (ngrokSnap?.running && String(ngrokSnap.public_url || "").toLowerCase().replace(/\/+$/, "") === publicBase) {
      wd.consecutiveFailures = 0;
      wd.backoffMs = 15_000;
      return { action: "healthy_session_confirmed", status: 0, state: wd };
    }
  }

  wd.consecutiveFailures += 1;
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
      `[tunnel-watchdog] public /health failed (status=${pub?.status ?? 0}, localOk=${localOk}, streak=${wd.consecutiveFailures}); self-healing ${provider}...`,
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
  intervalMs = Number(process.env.MAC_MCP_WATCHDOG_INTERVAL_MS || 30_000),
  onUpdate = null,
} = {}) {
  if (process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL === "1") return () => {};
  if (activeTunnelWatchdogTimer) {
    clearInterval(activeTunnelWatchdogTimer);
    activeTunnelWatchdogTimer = null;
  }
  const safeInterval = Math.max(10_000, Math.min(300_000, Number(intervalMs) || 30_000));
  const wdState = { consecutiveFailures: 0, lastHealAtMs: 0, backoffMs: 15_000, healing: false };
  activeTunnelWatchdogTimer = setInterval(() => {
    if (!tryClaimWatchdogLease(Math.max(90_000, safeInterval * 3))) return;
    runTunnelWatchdogTick({
      port,
      alreadyServingMcpPort,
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
