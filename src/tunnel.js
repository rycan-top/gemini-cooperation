import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { homeDir, resolveBash, unsupportedError } from "./platform.js";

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
  let publicUrl = "";
  let managedBy = "";

  try {
    const res = await fetch("http://127.0.0.1:4040/api/tunnels", { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const json = await res.json();
      const hit = (json.tunnels || []).find((t) => typeof t.public_url === "string" && t.public_url.startsWith("https://"));
      if (hit) {
        running = true;
        publicUrl = hit.public_url.replace(/\/+$/, "");
        managedBy = plistExists ? "launchd" : "pid";
      }
    }
  } catch {
    // ngrok API not listening
  }

  const pid = readPidFile(path.join(getRunDir(), "ngrok.pid"));
  if (!running && pid && isPidAlive(pid)) {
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

/**
 * Inspect installation and live running status of ngrok, Cloudflare Quick Tunnel, and Tailscale Funnel.
 */
export async function getTunnelStatus() {
  const [ngrok, cloudflare, tailscale] = await Promise.all([
    probeNgrok(),
    probeCloudflare(),
    probeTailscale(),
  ]);
  const saved = loadTunnelState();
  const savedNgrokDomain =
    (typeof saved.ngrok_domain === "string" ? saved.ngrok_domain.trim() : "") ||
    process.env.MAC_MCP_NGROK_DOMAIN?.trim() ||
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

  return {
    ok: true,
    platform: process.platform,
    bash_scripts_available: Boolean(resolveBash()),
    active_provider: preferred ? preferred.provider : "off",
    public_url: preferred?.public_url || "",
    mcp_url: preferred?.mcp_url || (preferred ? persistedUrl : ""),
    ngrok_domain: savedNgrokDomain,
    custom_public_url: savedCustomPublicUrl,
    running_providers: runningList.map((p) => p.provider),
    providers: { ngrok, cloudflare, tailscale, custom },
    updated_at: saved.updated_at || null,
  };
}

async function stopNgrokOnly() {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (process.platform === "darwin" && uid !== null && fs.existsSync(getNgrokPlistPath())) {
    await execFileAsync("/bin/launchctl", ["bootout", `gui/${uid}/${getNgrokLaunchdLabel()}`], {
      timeout: 5000,
    }).catch(() => {});
  }
  const stopScript = path.join(BIN_DIR, "stop-ngrok-tunnel");
  if (fs.existsSync(stopScript)) {
    await runBashScript(stopScript, ["--ngrok-only"], { timeout: 6000 }).catch(() => {});
  }
  // Best-effort cleanup of any stray ngrok PID recorded in run dir
  const pidFile = path.join(getRunDir(), "ngrok.pid");
  const pid = readPidFile(pidFile);
  if (pid && isPidAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  await fsp.unlink(pidFile).catch(() => {});
}

async function stopCloudflareOnly() {
  const stopScript = path.join(BIN_DIR, "stop-gemini-tunnel");
  if (fs.existsSync(stopScript)) {
    await runBashScript(stopScript, ["--tunnel-only"], { timeout: 6000 }).catch(() => {});
  }
  const pidFile = path.join(getRunDir(), "cloudflared.pid");
  const pid = readPidFile(pidFile);
  if (pid && isPidAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  await fsp.unlink(pidFile).catch(() => {});
}

async function stopTailscaleOnly() {
  const stopScript = path.join(BIN_DIR, "stop-tailscale-funnel");
  if (fs.existsSync(stopScript)) {
    await runBashScript(stopScript, ["--funnel-only"], { timeout: 6000 }).catch(() => {});
  }
}

async function startNgrokTunnel({ port = 3847, ngrokDomain = "" } = {}) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const plistPath = getNgrokPlistPath();
  if (process.platform === "darwin" && !ngrokDomain && uid !== null && fs.existsSync(plistPath)) {
    await execFileAsync("/bin/launchctl", ["bootstrap", `gui/${uid}`, plistPath], { timeout: 6000 }).catch(async () => {
      await execFileAsync("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${getNgrokLaunchdLabel()}`], {
        timeout: 6000,
      }).catch(() => {});
    });
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 350));
      const p = await probeNgrok();
      if (p.running && p.public_url) return p;
    }
  }

  const startScript = path.join(BIN_DIR, "start-ngrok-tunnel");
  const args = [startScript, "--port", String(port)];
  if (ngrokDomain) args.push("--domain", ngrokDomain);
  await runBashScript(args[0], args.slice(1), {
    timeout: 25_000,
    env: { ...process.env, MAC_MCP_PORT: String(port) },
  });
  return probeNgrok();
}

async function startCloudflareTunnel({ port = 3847 } = {}) {
  const bin = findBinary(tunnelBinaryCandidates("cloudflared"));
  if (!bin) throw new Error("cloudflared 未安装，请先运行: brew install cloudflared");

  const runDir = getRunDir();
  await fsp.mkdir(runDir, { recursive: true });
  const pidFile = path.join(runDir, "cloudflared.pid");
  const logFile = path.join(runDir, "cloudflared.log");
  const cfProto = process.env.MAC_MCP_CF_PROTOCOL || "auto";

  const outFd = fs.openSync(logFile, "w");
  const child = spawn(
    bin,
    ["tunnel", "--no-autoupdate", "--protocol", cfProto, "--url", `http://127.0.0.1:${port}`],
    { detached: true, stdio: ["ignore", outFd, outFd] },
  );
  child.unref();
  fs.closeSync(outFd);
  await fsp.writeFile(pidFile, `${child.pid}\n`, "utf8");

  for (let i = 0; i < 30; i += 1) {
    await new Promise((r) => setTimeout(r, 400));
    const probed = await probeCloudflare();
    if (probed.running && probed.public_url) {
      await fsp.writeFile(getPublicUrlPath(), `${probed.mcp_url}\n`, "utf8");
      return probed;
    }
    if (!isPidAlive(child.pid)) break;
  }
  throw new Error(`Cloudflare Tunnel 启动超时，请检查日志 ${logFile}`);
}

async function startTailscaleTunnel({ port = 3847 } = {}) {
  const startScript = path.join(BIN_DIR, "start-tailscale-funnel");
  await runBashScript(startScript, ["--port", String(port)], {
    timeout: 20_000,
    env: { ...process.env, MAC_MCP_PORT: String(port) },
  });
  return probeTailscale();
}

const VALID_TUNNEL_PROVIDERS = new Set(["ngrok", "cloudflare", "tailscale", "custom", "off"]);

/**
 * Mutually exclusively switch the active public tunnel provider (or turn all tunnels off)
 * without disturbing the running mac-mcp-server process.
 */
export async function switchTunnel({ provider, port = 3847, ngrokDomain, customPublicUrl } = {}) {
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

  // Stop all other providers first so only one tunnel owns public traffic
  if (normalized !== "ngrok") await stopNgrokOnly();
  if (normalized !== "cloudflare") await stopCloudflareOnly();
  if (normalized !== "tailscale") await stopTailscaleOnly();

  if (normalized === "off") {
    await saveTunnelState({
      active_provider: "off",
      public_url: "",
      mcp_url: "",
      ngrok_domain: nextNgrokDomain,
      custom_public_url: nextCustomPublicUrl,
      updated_at: new Date().toISOString(),
    });
    return getTunnelStatus();
  }

  if (normalized === "custom") {
    const mcpUrl = `${nextCustomPublicUrl}/mcp`;
    await fsp.mkdir(getRunDir(), { recursive: true });
    await fsp.writeFile(getPublicUrlPath(), `${mcpUrl}\n`, "utf8");
    await saveTunnelState({
      active_provider: "custom",
      public_url: nextCustomPublicUrl,
      mcp_url: mcpUrl,
      ngrok_domain: nextNgrokDomain,
      custom_public_url: nextCustomPublicUrl,
      updated_at: new Date().toISOString(),
    });
    return getTunnelStatus();
  }

  let started = null;
  if (normalized === "ngrok") {
    await stopNgrokOnly();
    started = await startNgrokTunnel({ port, ngrokDomain: nextNgrokDomain });
  } else if (normalized === "cloudflare") {
    await stopCloudflareOnly();
    started = await startCloudflareTunnel({ port });
  } else if (normalized === "tailscale") {
    started = await startTailscaleTunnel({ port });
  }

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
    updated_at: new Date().toISOString(),
  });
  return getTunnelStatus();
}
