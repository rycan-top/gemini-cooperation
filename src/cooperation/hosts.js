import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { expandTilde, homeDir } from "../platform.js";

const execFileAsync = promisify(execFile);

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LOG_PATH_RE = /^[A-Za-z0-9_./~$-]{1,128}$/;
const SSH_TIMEOUT_MS = 10_000;
const CPU_SAMPLE_MS = 250;
const DEFAULT_KEEPALIVE_INTERVAL_HOURS = 24;

function tokenizeShellWords(input) {
  const tokens = [];
  let cur = "";
  let quote = "";
  const s = String(input || "").trim();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < s.length) {
        cur += s[++i];
      } else if (ch === quote) {
        quote = "";
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else if (ch === "\\" && i + 1 < s.length) {
      cur += s[++i];
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Parse a user-supplied SSH command such as:
 *   ssh -i ~/.ssh/id_ed25519 root@us-lax01.altare.global -p 26560
 *   ssh -p 2222 ubuntu@198.51.100.10
 * Never reads or returns private key content; only extracts connection target & optional key path.
 */
export function parseSshCommand(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (/[\0\r\n]/.test(s)) {
    throw new Error("SSH 命令不能包含换行或非法字符");
  }
  const tokens = tokenizeShellWords(s);
  if (!tokens.length) return null;
  let idx = 0;
  if (/^(?:\/[^\s]*\/)?ssh(?:\.exe)?$/i.test(tokens[0])) {
    idx = 1;
  }
  let user = "";
  let host = "";
  let port = null;
  let keyPath = "";
  for (; idx < tokens.length; idx += 1) {
    const tk = tokens[idx];
    if ((tk === "-p" || tk === "-P") && tokens[idx + 1]) {
      port = Number(tokens[++idx]);
    } else if (/^-p(\d+)$/.test(tk)) {
      port = Number(tk.slice(2));
    } else if (tk === "-i" && tokens[idx + 1]) {
      keyPath = String(tokens[++idx]).trim();
    } else if (/^-i(.+)$/.test(tk)) {
      keyPath = tk.slice(2).trim();
    } else if (tk === "-l" && tokens[idx + 1]) {
      user = String(tokens[++idx]).trim();
    } else if (/^-[IoFJbBcDEeLmOQRSWw]$/.test(tk) && tokens[idx + 1]) {
      idx += 1; // skip value of other ssh flags
    } else if (tk.startsWith("-")) {
      continue;
    } else if (!host) {
      if (tk.includes("@")) {
        const at = tk.lastIndexOf("@");
        if (!user) user = tk.slice(0, at);
        host = tk.slice(at + 1);
      } else {
        host = tk;
      }
    } else {
      // Non-flag token after user@host is the remote command; stop parsing ssh options.
      break;
    }
  }
  if (!host) return null;
  return {
    user: user || "",
    host,
    port: Number.isInteger(port) ? port : null,
    keyPath,
  };
}

export function defaultKeepaliveLogPath(user = "root") {
  return String(user || "root").trim() === "root" ? "/root/keepalive.log" : "$HOME/keepalive.log";
}

export function buildKeepaliveRemoteCommand(rawHost) {
  const h = validateHostInput(rawHost);
  const logPath = h.keepaliveLogPath || defaultKeepaliveLogPath(h.user);
  return `date >> ${logPath}; echo "alive $(hostname)" >> ${logPath}; echo "alive $(hostname)"`;
}

export function buildKeepaliveCliCommand(rawHost, opts = {}) {
  const h = validateHostInput(rawHost);
  const sshBase = buildSshCliCommand(h, opts);
  const logPath = h.keepaliveLogPath || defaultKeepaliveLogPath(h.user);
  const remote = `date >> ${logPath}; echo "alive $(hostname)" >> ${logPath}`;
  return `${sshBase} '${remote}'`;
}

// Cached last probe snapshot & previous network counters per host ID (in-memory only)
const snapshotCache = new Map();
const prevNetCache = new Map();

export function getHostsConfigPath() {
  const override = String(process.env.GEMINI_COOPERATION_HOSTS_PATH || "").trim();
  if (override) return path.resolve(expandTilde(override));
  return path.join(homeDir(), ".gemini-cooperation", "hosts.json");
}

export function getHostKeysDir() {
  return path.join(path.dirname(getHostsConfigPath()), "host-keys");
}

function getHostKeyFilePath(hostId) {
  const safeId = String(hostId || "").replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(getHostKeysDir(), `${safeId}.key`);
}

function normalizePrivateKey(rawKey) {
  const text = String(rawKey ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  if (/\0/.test(text)) {
    throw new Error("私钥内容包含非法字符");
  }
  if (/^(ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-)\s+/i.test(text)) {
    throw new Error("检测到粘贴的是公钥，请粘贴完整的私钥内容（以 -----BEGIN ... PRIVATE KEY----- 开头）");
  }
  if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text) || !/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) {
    throw new Error("私钥格式无效，请粘贴完整的私钥（包含 -----BEGIN ... PRIVATE KEY----- 和 -----END ... PRIVATE KEY-----）");
  }
  return text;
}

function syncHostKeyFile(hostObj) {
  const keyFile = getHostKeyFilePath(hostObj.id);
  if (hostObj.privateKey) {
    const dir = getHostKeysDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
    const tmpPath = `${keyFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${hostObj.privateKey}\n`, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch {}
    fs.renameSync(tmpPath, keyFile);
    return keyFile;
  }
  try {
    if (fs.existsSync(keyFile)) fs.unlinkSync(keyFile);
  } catch {}
  return "";
}

function removeHostKeyFile(hostId) {
  try {
    const keyFile = getHostKeyFilePath(hostId);
    if (fs.existsSync(keyFile)) fs.unlinkSync(keyFile);
  } catch {}
}

function getSshControlDir() {
  // macOS limits Unix domain socket paths (sun_path) to 104 bytes, while
  // os.tmpdir() (/var/folders/.../T) alone is ~49 bytes. Use /tmp on POSIX so
  // ControlPath sockets stay well under 60 bytes and never hit "ControlPath too long".
  const baseTmp = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const uid = process.getuid?.() ?? "u";
  const dir = path.join(baseTmp, `gc-ssh-${uid}`);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

function buildShortControlPath(ctlDir, hostCfg) {
  const hash = crypto
    .createHash("sha256")
    .update(`${hostCfg.user}@${hostCfg.host}:${hostCfg.port}`)
    .digest("hex")
    .slice(0, 16);
  return path.join(ctlDir, `c-${hash}`);
}

export function isLocalOrPrivateHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h === "::1" || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal")) {
    return true;
  }
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(fc|fd|fe80:)/i.test(h)) return true;
  return false;
}

function hostMatchesException(host, pattern) {
  const h = String(host || "").trim().toLowerCase();
  const p = String(pattern || "").trim().toLowerCase();
  if (!h || !p || p === "<local>") return false;
  if (p.startsWith("*.")) {
    const suffix = p.slice(1); // ".example.com"
    return h.endsWith(suffix) || h === p.slice(2);
  }
  return h === p;
}

export function parseScutilProxyOutput(stdout) {
  const text = String(stdout || "");
  const getVal = (key) => {
    const m = text.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, "m"));
    return m ? m[1].trim() : "";
  };
  const exceptions = [];
  const excBlock = text.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/);
  if (excBlock) {
    for (const line of excBlock[1].split(/\r?\n/)) {
      const m = line.match(/^\s*\d+\s*:\s*(.+)$/);
      if (m) exceptions.push(m[1].trim());
    }
  }
  const socksEnabled = getVal("SOCKSEnable") === "1";
  const socksHost = getVal("SOCKSProxy");
  const socksPort = Number(getVal("SOCKSPort"));
  if (socksEnabled && socksHost && Number.isInteger(socksPort) && socksPort > 0 && socksPort <= 65535) {
    return { type: "socks5", host: socksHost, port: socksPort, exceptions };
  }
  const httpsEnabled = getVal("HTTPSEnable") === "1";
  const httpsHost = getVal("HTTPSProxy");
  const httpsPort = Number(getVal("HTTPSPort"));
  if (httpsEnabled && httpsHost && Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535) {
    return { type: "http", host: httpsHost, port: httpsPort, exceptions };
  }
  const httpEnabled = getVal("HTTPEnable") === "1";
  const httpHost = getVal("HTTPProxy");
  const httpPort = Number(getVal("HTTPPort"));
  if (httpEnabled && httpHost && Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535) {
    return { type: "http", host: httpHost, port: httpPort, exceptions };
  }
  return null;
}

let cachedScutilProxy = { ts: 0, value: null };

function findWindowsConnectProxyHelper(env = process.env) {
  const pf = String(env?.ProgramFiles || "C:\\Program Files").trim();
  const candidates = [
    path.win32.join(pf, "Git", "mingw64", "bin", "connect.exe"),
    path.win32.join(pf, "Git", "usr", "bin", "connect.exe"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return "";
}

function parseEnvProxyUrl(env = process.env) {
  const raw = String(env?.ALL_PROXY || env?.all_proxy || env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:|^socks/i.test(raw) ? raw : `http://${raw}`);
    const port = Number(u.port || (u.protocol.startsWith("socks") ? 1080 : 80));
    if (!u.hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const type = u.protocol.toLowerCase().startsWith("socks") ? "socks5" : "http";
    return { type, host: u.hostname, port };
  } catch {
    return null;
  }
}

export async function detectSystemSshProxy(targetHost, { execFileFn = execFileAsync, platform = process.platform, env = process.env } = {}) {
  if (isLocalOrPrivateHost(targetHost)) return null;
  if (platform === "win32") {
    // Only return a Windows proxy if Git's connect.exe helper is present so ssh ProxyCommand works reliably.
    const helper = findWindowsConnectProxyHelper(env);
    if (!helper) return null;
    const fromEnv = parseEnvProxyUrl(env);
    return fromEnv ? { ...fromEnv, winHelper: helper } : null;
  }
  if (platform !== "darwin") return null;
  const now = Date.now();
  let parsed = cachedScutilProxy.value;
  if (now - cachedScutilProxy.ts > 5_000) {
    try {
      const { stdout } = await execFileFn("scutil", ["--proxy"], { timeout: 1500 });
      parsed = parseScutilProxyOutput(stdout);
    } catch {
      parsed = null;
    }
    cachedScutilProxy = { ts: now, value: parsed };
  }
  if (!parsed) return null;
  if (Array.isArray(parsed.exceptions) && parsed.exceptions.some((pat) => hostMatchesException(targetHost, pat))) {
    return null;
  }
  return { type: parsed.type, host: parsed.host, port: parsed.port };
}

function buildSshProxyCommand(proxy, platform = process.platform) {
  if (!proxy || !proxy.host || !proxy.port) return "";
  const safeHost = String(proxy.host).trim();
  const safePort = Number(proxy.port);
  if (!HOST_RE.test(safeHost) || !Number.isInteger(safePort) || safePort < 1 || safePort > 65535) return "";
  if (platform === "win32") {
    if (!proxy.winHelper) return "";
    const flag = proxy.type === "http" ? "-H" : "-S";
    return `"${proxy.winHelper}" ${flag} ${safeHost}:${safePort} %h %p`;
  }
  const protoFlag = proxy.type === "http" ? "connect" : "5";
  return `/usr/bin/nc -X ${protoFlag} -x ${safeHost}:${safePort} %h %p`;
}

export function validateHostInput(raw = {}) {
  let merged = { ...raw };
  const cmdSource = String(raw.sshCommand || "").trim()
    || (/^ssh(?:\.exe)?\s+/i.test(String(raw.host || "").trim()) ? String(raw.host || "").trim() : "");
  if (cmdSource) {
    const parsed = parseSshCommand(cmdSource);
    if (!parsed || !parsed.host) {
      throw new Error("无法解析 SSH 命令，请输入例如：ssh -i ~/.ssh/id_ed25519 root@host -p 22");
    }
    merged.host = parsed.host;
    if (parsed.user) merged.user = parsed.user;
    if (parsed.port !== null && parsed.port !== undefined) merged.port = parsed.port;
    if (parsed.keyPath) merged.keyPath = parsed.keyPath;
  }

  const host = String(merged.host || "").trim();
  if (!host || !HOST_RE.test(host)) {
    throw new Error("主机地址格式无效（仅支持域名或 IP，不能包含空格或特殊字符）");
  }
  const user = String(merged.user || "root").trim() || "root";
  if (!USER_RE.test(user)) {
    throw new Error("SSH 用户名格式无效");
  }
  const portNum = merged.port === "" || merged.port === undefined || merged.port === null ? 22 : Number(merged.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("SSH 端口必须是 1-65535 之间的整数");
  }
  const privateKey = normalizePrivateKey(merged.privateKey);
  const keyPath = privateKey ? "" : String(merged.keyPath ?? "").trim();
  if (/[\0\r\n]/.test(keyPath)) {
    throw new Error("私钥路径包含非法字符");
  }
  const name = String(merged.name || "").trim().slice(0, 60) || host;
  const notes = String(merged.notes || "").trim().slice(0, 200);
  const id = String(merged.id || "").trim() || `host_${crypto.randomBytes(6).toString("hex")}`;
  const keepaliveEnabled = Boolean(merged.keepaliveEnabled);
  const intervalRaw = merged.keepaliveIntervalHours === undefined || merged.keepaliveIntervalHours === ""
    ? DEFAULT_KEEPALIVE_INTERVAL_HOURS
    : Number(merged.keepaliveIntervalHours);
  const keepaliveIntervalHours = Number.isFinite(intervalRaw)
    ? Math.max(1, Math.min(168, Math.round(intervalRaw)))
    : DEFAULT_KEEPALIVE_INTERVAL_HOURS;
  const rawLogPath = String(merged.keepaliveLogPath || "").trim();
  const keepaliveLogPath = rawLogPath && LOG_PATH_RE.test(rawLogPath)
    ? rawLogPath
    : defaultKeepaliveLogPath(user);
  return {
    id,
    name,
    host,
    port: portNum,
    user,
    privateKey,
    keyPath,
    notes,
    keepaliveEnabled,
    keepaliveIntervalHours,
    keepaliveLogPath,
  };
}

export function loadHostsConfig() {
  const filePath = getHostsConfigPath();
  try {
    if (!fs.existsSync(filePath)) return { version: 1, hosts: [] };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const hosts = Array.isArray(parsed?.hosts) ? parsed.hosts : [];
    return { version: 1, hosts };
  } catch {
    return { version: 1, hosts: [] };
  }
}

export function saveHostsConfig(cfg) {
  const filePath = getHostsConfigPath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    version: 1,
    hosts: Array.isArray(cfg?.hosts) ? cfg.hosts : [],
  };
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(tmpPath, 0o600); } catch {}
  fs.renameSync(tmpPath, filePath);
  return payload;
}

export function listHosts() {
  return loadHostsConfig().hosts;
}

export function upsertHost(raw) {
  const clean = validateHostInput(raw);
  const cfg = loadHostsConfig();
  const now = new Date().toISOString();
  const idx = cfg.hosts.findIndex((h) => h.id === clean.id);
  let saved;
  if (idx >= 0) {
    saved = {
      ...cfg.hosts[idx],
      ...clean,
      updatedAt: now,
    };
    cfg.hosts[idx] = saved;
  } else {
    saved = {
      ...clean,
      createdAt: now,
      updatedAt: now,
    };
    cfg.hosts.push(saved);
  }
  saveHostsConfig(cfg);
  syncHostKeyFile(saved);
  return { host: saved, hosts: cfg.hosts };
}

export function deleteHost(id) {
  const targetId = String(id || "").trim();
  const cfg = loadHostsConfig();
  const before = cfg.hosts.length;
  cfg.hosts = cfg.hosts.filter((h) => h.id !== targetId);
  if (cfg.hosts.length !== before) {
    saveHostsConfig(cfg);
    removeHostKeyFile(targetId);
  }
  snapshotCache.delete(targetId);
  prevNetCache.delete(targetId);
  return { deleted: cfg.hosts.length !== before, hosts: cfg.hosts };
}

export function getCachedSnapshots() {
  const out = {};
  for (const [k, v] of snapshotCache.entries()) {
    out[k] = v;
  }
  return out;
}

/**
 * Single-roundtrip POSIX sh probe for Linux hosts.
 * Samples /proc/stat twice (250ms apart) so even the first load reports accurate CPU%.
 */
const REMOTE_PROBE_SCRIPT = [
  'echo "===HOST==="; hostname 2>/dev/null || uname -n',
  'echo "===OS==="; (grep -m1 "^PRETTY_NAME=" /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d \'"\') || uname -sr',
  'echo "===KERNEL==="; uname -rm 2>/dev/null',
  'echo "===UPTIME==="; cat /proc/uptime 2>/dev/null || echo "0 0"',
  'echo "===LOAD==="; cat /proc/loadavg 2>/dev/null || echo "0 0 0"',
  'echo "===CORES==="; nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1',
  'echo "===CPU1==="; head -n1 /proc/stat 2>/dev/null',
  'sleep 0.25',
  'echo "===CPU2==="; head -n1 /proc/stat 2>/dev/null',
  'echo "===MEM==="; grep -E "^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):" /proc/meminfo 2>/dev/null',
  'echo "===DISK==="; df -kP / 2>/dev/null | tail -n1',
  'echo "===NET==="; awk \'NR>2 && $1 !~ /^lo:/ {rx+=$2; tx+=$10} END {printf "%.0f %.0f\\n", rx, tx}\' /proc/net/dev 2>/dev/null || echo "0 0"',
  'echo "===PROCS==="; ps -eo pid,pcpu,pmem,comm --sort=-pcpu 2>/dev/null | awk \'NR>1 && NR<=6 {print $1, $2, $3, $4}\'',
].join("; ");

function parseCpuStatLine(line) {
  const parts = String(line || "").trim().split(/\s+/);
  if (parts[0] !== "cpu" || parts.length < 5) return null;
  const nums = parts.slice(1).map((x) => Number(x) || 0);
  const idle = (nums[3] || 0) + (nums[4] || 0); // idle + iowait
  const total = nums.reduce((acc, v) => acc + v, 0);
  return { idle, total };
}

export function parseRemoteProbeOutput(stdout) {
  const sections = {};
  let current = "";
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const m = rawLine.match(/^===([A-Z0-9_]+)===$/);
    if (m) {
      current = m[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(rawLine);
  }

  const firstLine = (key) => (sections[key] || []).map((s) => s.trim()).find(Boolean) || "";

  const hostname = firstLine("HOST");
  const osName = firstLine("OS");
  const kernel = firstLine("KERNEL");
  const uptimeSeconds = Math.max(0, Math.floor(Number(firstLine("UPTIME").split(/\s+/)[0]) || 0));
  const loadParts = firstLine("LOAD").split(/\s+/);
  const load = [
    Number(loadParts[0]) || 0,
    Number(loadParts[1]) || 0,
    Number(loadParts[2]) || 0,
  ];
  const cpuCores = Math.max(1, parseInt(firstLine("CORES"), 10) || 1);

  // CPU % from two /proc/stat samples
  let cpuPercent = 0;
  const c1 = parseCpuStatLine(firstLine("CPU1"));
  const c2 = parseCpuStatLine(firstLine("CPU2"));
  if (c1 && c2 && c2.total > c1.total) {
    const dt = c2.total - c1.total;
    const di = Math.max(0, c2.idle - c1.idle);
    cpuPercent = Math.max(0, Math.min(100, Number((((dt - di) / dt) * 100).toFixed(1))));
  }

  // Memory from /proc/meminfo (values in KiB)
  const memMap = {};
  for (const line of sections.MEM || []) {
    const m = line.match(/^([A-Za-z0-9_]+):\s+(\d+)/);
    if (m) memMap[m[1]] = Number(m[2]) * 1024;
  }
  const memTotalBytes = memMap.MemTotal || 0;
  const memAvailBytes =
    memMap.MemAvailable !== undefined
      ? memMap.MemAvailable
      : (memMap.MemFree || 0) + (memMap.Buffers || 0) + (memMap.Cached || 0);
  const memUsedBytes = Math.max(0, memTotalBytes - memAvailBytes);
  const memPercent = memTotalBytes > 0 ? Number(((memUsedBytes / memTotalBytes) * 100).toFixed(1)) : 0;
  const swapTotalBytes = memMap.SwapTotal || 0;
  const swapUsedBytes = Math.max(0, swapTotalBytes - (memMap.SwapFree || 0));

  // Disk from `df -kP /` (1K-blocks)
  const diskCols = firstLine("DISK").split(/\s+/);
  let diskTotalBytes = 0;
  let diskUsedBytes = 0;
  let diskAvailBytes = 0;
  let diskPercent = 0;
  if (diskCols.length >= 5) {
    diskTotalBytes = (Number(diskCols[1]) || 0) * 1024;
    diskUsedBytes = (Number(diskCols[2]) || 0) * 1024;
    diskAvailBytes = (Number(diskCols[3]) || 0) * 1024;
    const pctNum = parseFloat(String(diskCols[4] || "").replace("%", ""));
    diskPercent = Number.isFinite(pctNum)
      ? pctNum
      : (diskTotalBytes > 0 ? Number(((diskUsedBytes / diskTotalBytes) * 100).toFixed(1)) : 0);
  }

  // Network cumulative bytes
  const netCols = firstLine("NET").split(/\s+/);
  const netRxBytes = Math.max(0, Number(netCols[0]) || 0);
  const netTxBytes = Math.max(0, Number(netCols[1]) || 0);

  // Top processes
  const topProcesses = [];
  for (const line of sections.PROCS || []) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 4) {
      topProcesses.push({
        pid: Number(cols[0]) || 0,
        cpu: Number(cols[1]) || 0,
        mem: Number(cols[2]) || 0,
        command: cols.slice(3).join(" ").slice(0, 64),
      });
    }
  }

  return {
    hostname,
    osName,
    kernel,
    uptimeSeconds,
    load,
    cpuCores,
    cpuPercent,
    memTotalBytes,
    memUsedBytes,
    memPercent,
    swapTotalBytes,
    swapUsedBytes,
    diskTotalBytes,
    diskUsedBytes,
    diskAvailBytes,
    diskPercent,
    netRxBytes,
    netTxBytes,
    topProcesses,
  };
}

function formatSshError(err, hostCfg) {
  const raw = String(err?.stderr || err?.message || err || "").trim();
  const lower = raw.toLowerCase();
  if (err?.killed || lower.includes("timed out") || lower.includes("operation timed out")) {
    return "SSH 连接超时（请检查主机地址、端口或网络连通性）";
  }
  if (lower.includes("error in libcrypto") || lower.includes("invalid format")) {
    return "私钥格式无效（请确认粘贴了完整的私钥内容，包含 BEGIN 与 END 行）";
  }
  if (lower.includes("passphrase")) {
    return "私钥受密码短语保护，请使用无密码私钥或先加入 ssh-agent";
  }
  if (lower.includes("permission denied")) {
    if (hostCfg?.privateKey) {
      return "SSH 认证失败（请确认填写的私钥与远端主机公钥匹配，且私钥无密码短语）";
    }
    const keyPath = hostCfg?.keyPath || "";
    return `SSH 认证失败（请确认公钥 ${keyPath ? `${keyPath}.pub` : ""} 已添加到远端主机 authorized_keys / 控制台 SSH Keys）`;
  }
  if (lower.includes("connection refused")) {
    return "目标主机拒绝连接（请确认 SSH 端口是否正确）";
  }
  if (lower.includes("could not resolve hostname") || lower.includes("nodename nor servname")) {
    return "无法解析主机域名（请检查主机地址或 DNS）";
  }
  if (lower.includes("controlpath too long")) {
    return "SSH 复用连接路径过长，已自动切换短路径，请重试刷新";
  }
  if (lower.includes("host key verification failed")) {
    return "远端主机指纹校验失败（可在终端手动 ssh 一次更新 known_hosts）";
  }
  return raw.split(/\r?\n/).find(Boolean)?.slice(0, 180) || "SSH 连接失败";
}

export async function probeHost(rawHost, { execFileFn = execFileAsync, updateCache = true, freshAuth = false, detectProxyFn = null, platform = process.platform } = {}) {
  const hostCfg = validateHostInput(rawHost);
  const checkedAt = new Date().toISOString();
  const ctlDir = getSshControlDir();
  let tempKeyPath = "";
  let resolvedKey = "";

  if (hostCfg.privateKey) {
    tempKeyPath = path.join(ctlDir, `key-${process.pid}-${crypto.randomBytes(6).toString("hex")}.pem`);
    fs.writeFileSync(tempKeyPath, `${hostCfg.privateKey}\n`, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tempKeyPath, 0o600); } catch {}
    resolvedKey = tempKeyPath;
  } else if (hostCfg.keyPath) {
    resolvedKey = path.resolve(expandTilde(hostCfg.keyPath));
    if (!fs.existsSync(resolvedKey)) {
      const snap = {
        id: hostCfg.id,
        ok: false,
        status: "offline",
        error: `本机未找到私钥文件：${hostCfg.keyPath}`,
        checkedAt,
      };
      if (updateCache) snapshotCache.set(hostCfg.id, snap);
      return snap;
    }
  }

  // Auto-detect system proxy for public hosts so SSH works even when TUN mode is off.
  // Skip live lookup when caller passes a custom mocked execFileFn without detectProxyFn.
  let systemProxy = null;
  if (typeof detectProxyFn === "function") {
    systemProxy = await detectProxyFn(hostCfg.host);
  } else if (execFileFn === execFileAsync) {
    systemProxy = await detectSystemSshProxy(hostCfg.host, { platform });
  }
  const proxyCmd = buildSshProxyCommand(systemProxy, platform);

  // Windows OpenSSH does not support POSIX Unix-socket ControlMaster multiplexing.
  const disableControlMaster = freshAuth || platform === "win32";
  const buildArgs = (useProxyCmd) => {
    const args = [
      "-p", String(hostCfg.port),
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=6",
      "-o", "ServerAliveInterval=5",
      "-o", "StrictHostKeyChecking=accept-new",
    ];
    if (useProxyCmd) {
      args.push("-o", `ProxyCommand=${useProxyCmd}`);
    }
    if (disableControlMaster) {
      args.push("-o", "ControlMaster=no", "-o", "ControlPath=none");
    } else {
      args.push(
        "-o", "ControlMaster=auto",
        "-o", `ControlPath=${buildShortControlPath(ctlDir, hostCfg)}`,
        "-o", "ControlPersist=60",
      );
    }
    if (resolvedKey) {
      args.push("-i", resolvedKey, "-o", "IdentitiesOnly=yes");
    }
    args.push(`${hostCfg.user}@${hostCfg.host}`, REMOTE_PROBE_SCRIPT);
    return args;
  };

  const startedMs = Date.now();
  try {
    let stdout = "";
    try {
      const res = await execFileFn("ssh", buildArgs(proxyCmd), {
        timeout: SSH_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
      });
      stdout = res.stdout;
    } catch (firstErr) {
      // If local system proxy port is stale/refused, fall back once to direct SSH
      const msg = String(firstErr?.stderr || firstErr?.message || "").toLowerCase();
      const isProxyLocalErr = Boolean(proxyCmd) && (
        msg.includes("nc:") || msg.includes("proxy") || msg.includes("kex_exchange_identification") || msg.includes("connection closed by unknown")
      );
      if (!isProxyLocalErr) throw firstErr;
      const resDirect = await execFileFn("ssh", buildArgs(""), {
        timeout: SSH_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
      });
      stdout = resDirect.stdout;
    }
    const elapsedMs = Date.now() - startedMs;
    const latencyMs = Math.max(1, elapsedMs - CPU_SAMPLE_MS);
    const metrics = parseRemoteProbeOutput(stdout);

    // Compute real-time network throughput if we have a recent previous sample
    const nowMs = Date.now();
    let netRxBps = null;
    let netTxBps = null;
    const prev = prevNetCache.get(hostCfg.id);
    if (prev && nowMs > prev.ts && nowMs - prev.ts <= 120_000) {
      const dtSec = (nowMs - prev.ts) / 1000;
      if (metrics.netRxBytes >= prev.rx && metrics.netTxBytes >= prev.tx) {
        netRxBps = Math.round((metrics.netRxBytes - prev.rx) / dtSec);
        netTxBps = Math.round((metrics.netTxBytes - prev.tx) / dtSec);
      }
    }
    if (updateCache) {
      prevNetCache.set(hostCfg.id, { ts: nowMs, rx: metrics.netRxBytes, tx: metrics.netTxBytes });
    }

    const snap = {
      id: hostCfg.id,
      ok: true,
      status: "online",
      latencyMs,
      checkedAt,
      metrics: {
        ...metrics,
        netRxBps,
        netTxBps,
      },
    };
    if (updateCache) snapshotCache.set(hostCfg.id, snap);
    return snap;
  } catch (err) {
    const snap = {
      id: hostCfg.id,
      ok: false,
      status: "offline",
      error: formatSshError(err, hostCfg),
      checkedAt,
    };
    if (updateCache) snapshotCache.set(hostCfg.id, snap);
    return snap;
  } finally {
    if (tempKeyPath) {
      try { fs.unlinkSync(tempKeyPath); } catch {}
    }
  }
}

export async function probeAllHosts({ concurrency = 4, execFileFn = execFileAsync } = {}) {
  const hosts = listHosts();
  if (hosts.length === 0) return {};
  const results = {};
  let idx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), hosts.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (idx < hosts.length) {
        const cur = hosts[idx++];
        results[cur.id] = await probeHost(cur, { execFileFn, updateCache: true });
      }
    }),
  );
  return results;
}

export function buildSshCliCommand(rawHost, { proxy = null, platform = process.platform } = {}) {
  const h = validateHostInput(rawHost);
  const parts = ["ssh"];
  const proxyCmd = buildSshProxyCommand(proxy, platform);
  if (proxyCmd) {
    parts.push("-o", platform === "win32" ? `"ProxyCommand=${proxyCmd.replace(/"/g, '\\"')}"` : `'ProxyCommand=${proxyCmd}'`);
  }
  if (h.privateKey) {
    const keyFile = syncHostKeyFile(h);
    const safeKey = platform === "win32" ? `"${keyFile.replace(/"/g, '\\"')}"` : `'${keyFile.replace(/'/g, "'\\''")}'`;
    parts.push("-i", safeKey);
  } else if (h.keyPath) {
    const safeKey = platform === "win32" ? `"${h.keyPath.replace(/"/g, '\\"')}"` : `'${h.keyPath.replace(/'/g, "'\\''")}'`;
    parts.push("-i", safeKey);
  }
  if (h.port !== 22) {
    parts.push("-p", String(h.port));
  }
  parts.push(`${h.user}@${h.host}`);
  return parts.join(" ");
}

export async function openHostInTerminal(rawHost) {
  const h = validateHostInput(rawHost);
  const proxy = await detectSystemSshProxy(h.host);
  const cmd = buildSshCliCommand(h, { proxy });
  if (process.platform === "win32") {
    const sshArgs = [];
    const proxyCmd = buildSshProxyCommand(proxy, "win32");
    if (proxyCmd) sshArgs.push("-o", `ProxyCommand=${proxyCmd}`);
    if (h.privateKey) sshArgs.push("-i", syncHostKeyFile(h));
    else if (h.keyPath) sshArgs.push("-i", expandTilde(h.keyPath));
    if (h.port !== 22) sshArgs.push("-p", String(h.port));
    sshArgs.push(`${h.user}@${h.host}`);
    // Prefer Windows Terminal (wt.exe); fall back to cmd.exe new window running ssh.
    try {
      const child = spawn("wt.exe", ["new-tab", "--", "ssh.exe", ...sshArgs], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", resolve);
      });
      child.unref();
      return { ok: true, command: cmd };
    } catch {
      const child = spawn("cmd.exe", ["/c", "start", "", "ssh.exe", ...sshArgs], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref();
      return { ok: true, command: cmd };
    }
  }
  if (process.platform !== "darwin") {
    return { ok: false, command: cmd, error: "当前仅支持在 macOS / Windows 自动唤起终端，请手动执行命令" };
  }
  const escaped = cmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const script = `
    if application "iTerm" is running then
      tell application "iTerm"
        activate
        if (count of windows) = 0 then
          create window with default profile command "${escaped}"
        else
          tell current window
            create tab with default profile command "${escaped}"
          end tell
        end if
      end tell
    else
      tell application "Terminal"
        activate
        do script "${escaped}"
      end tell
    end if
  `;
  await execFileAsync("osascript", ["-e", script], { timeout: 8000 });
  return { ok: true, command: cmd };
}

/**
 * Execute lightweight real-activity SSH keepalive:
 *   date >> /root/keepalive.log; echo "alive $(hostname)" >> /root/keepalive.log
 */
export async function runHostKeepalive(
  rawHost,
  { execFileFn = execFileAsync, detectProxyFn = null, platform = process.platform, persist = true } = {},
) {
  const hostCfg = validateHostInput(rawHost);
  const checkedAt = new Date().toISOString();
  const ctlDir = getSshControlDir();
  let tempKeyPath = "";
  let resolvedKey = "";

  if (hostCfg.privateKey) {
    tempKeyPath = path.join(ctlDir, `ka-${process.pid}-${crypto.randomBytes(6).toString("hex")}.pem`);
    fs.writeFileSync(tempKeyPath, `${hostCfg.privateKey}\n`, { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(tempKeyPath, 0o600); } catch {}
    resolvedKey = tempKeyPath;
  } else if (hostCfg.keyPath) {
    resolvedKey = path.resolve(expandTilde(hostCfg.keyPath));
    if (!fs.existsSync(resolvedKey)) {
      const errMsg = `本机未找到私钥文件：${hostCfg.keyPath}`;
      const updated = persist ? updateHostKeepaliveMeta(hostCfg.id, { at: checkedAt, ok: false, output: errMsg }) : null;
      return { ok: false, id: hostCfg.id, checkedAt, error: errMsg, output: "", command: buildKeepaliveCliCommand(hostCfg, { platform }), host: updated };
    }
  }

  let systemProxy = null;
  if (typeof detectProxyFn === "function") {
    systemProxy = await detectProxyFn(hostCfg.host);
  } else if (execFileFn === execFileAsync) {
    systemProxy = await detectSystemSshProxy(hostCfg.host, { platform });
  }
  const proxyCmd = buildSshProxyCommand(systemProxy, platform);
  const remoteCmd = buildKeepaliveRemoteCommand(hostCfg);

  const buildArgs = (useProxyCmd) => {
    const args = [
      "-p", String(hostCfg.port),
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=8",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "ControlMaster=no",
      "-o", "ControlPath=none",
    ];
    if (useProxyCmd) args.push("-o", `ProxyCommand=${useProxyCmd}`);
    if (resolvedKey) args.push("-i", resolvedKey, "-o", "IdentitiesOnly=yes");
    args.push(`${hostCfg.user}@${hostCfg.host}`, remoteCmd);
    return args;
  };

  try {
    let stdout = "";
    try {
      const res = await execFileFn("ssh", buildArgs(proxyCmd), { timeout: SSH_TIMEOUT_MS, maxBuffer: 64 * 1024 });
      stdout = String(res?.stdout || "").trim();
    } catch (firstErr) {
      const msg = String(firstErr?.stderr || firstErr?.message || "").toLowerCase();
      const isProxyLocalErr = Boolean(proxyCmd) && (
        msg.includes("nc:") || msg.includes("proxy") || msg.includes("kex_exchange_identification") || msg.includes("connection closed by unknown")
      );
      if (!isProxyLocalErr) throw firstErr;
      const resDirect = await execFileFn("ssh", buildArgs(""), { timeout: SSH_TIMEOUT_MS, maxBuffer: 64 * 1024 });
      stdout = String(resDirect?.stdout || "").trim();
    }
    const line = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || `alive ${hostCfg.host}`;
    const updated = persist ? updateHostKeepaliveMeta(hostCfg.id, { at: checkedAt, ok: true, output: line }) : null;
    return {
      ok: true,
      id: hostCfg.id,
      checkedAt,
      output: line,
      command: buildKeepaliveCliCommand(hostCfg, { platform }),
      host: updated,
    };
  } catch (err) {
    const errMsg = formatSshError(err, hostCfg);
    const updated = persist ? updateHostKeepaliveMeta(hostCfg.id, { at: checkedAt, ok: false, output: errMsg }) : null;
    return {
      ok: false,
      id: hostCfg.id,
      checkedAt,
      error: errMsg,
      output: "",
      command: buildKeepaliveCliCommand(hostCfg, { platform }),
      host: updated,
    };
  } finally {
    if (tempKeyPath) {
      try { fs.unlinkSync(tempKeyPath); } catch {}
    }
  }
}

function updateHostKeepaliveMeta(hostId, { at, ok, output }) {
  const cfg = loadHostsConfig();
  const idx = cfg.hosts.findIndex((h) => h.id === hostId);
  if (idx < 0) return null;
  cfg.hosts[idx] = {
    ...cfg.hosts[idx],
    lastKeepaliveAt: at,
    lastKeepaliveOk: Boolean(ok),
    lastKeepaliveOutput: String(output || "").slice(0, 180),
  };
  saveHostsConfig(cfg);
  return cfg.hosts[idx];
}

export function setHostKeepaliveConfig(hostId, { enabled, intervalHours, logPath } = {}) {
  const cfg = loadHostsConfig();
  const idx = cfg.hosts.findIndex((h) => h.id === String(hostId || "").trim());
  if (idx < 0) return { ok: false, error: "主机不存在" };
  const cur = cfg.hosts[idx];
  const next = { ...cur };
  if (enabled !== undefined) next.keepaliveEnabled = Boolean(enabled);
  if (intervalHours !== undefined && intervalHours !== "") {
    const n = Number(intervalHours);
    if (Number.isFinite(n)) next.keepaliveIntervalHours = Math.max(1, Math.min(168, Math.round(n)));
  }
  if (logPath !== undefined) {
    const clean = String(logPath || "").trim();
    next.keepaliveLogPath = clean && LOG_PATH_RE.test(clean) ? clean : defaultKeepaliveLogPath(cur.user);
  }
  next.updatedAt = new Date().toISOString();
  cfg.hosts[idx] = next;
  saveHostsConfig(cfg);
  return { ok: true, host: next, hosts: cfg.hosts };
}

export async function runDueHostKeepalives({ nowMs = Date.now(), execFileFn = execFileAsync, detectProxyFn = null } = {}) {
  const hosts = listHosts();
  const results = [];
  for (const h of hosts) {
    if (!h.keepaliveEnabled) continue;
    const intervalMs = Math.max(1, Number(h.keepaliveIntervalHours) || DEFAULT_KEEPALIVE_INTERVAL_HOURS) * 3600_000;
    const lastMs = h.lastKeepaliveAt ? Date.parse(h.lastKeepaliveAt) : 0;
    if (Number.isFinite(lastMs) && lastMs > 0 && (nowMs - lastMs) < intervalMs) {
      continue;
    }
    const r = await runHostKeepalive(h, { execFileFn, detectProxyFn, persist: true });
    results.push(r);
  }
  return results;
}

let _keepaliveSchedulerTimer = null;
export function startHostKeepaliveScheduler() {
  if (_keepaliveSchedulerTimer || process.env.GC_DISABLE_KEEPALIVE_SCHEDULER === "1") return;
  // Check once 45s after boot, then every 15 minutes (each host runs at most once per 24h)
  const tick = () => {
    runDueHostKeepalives().catch(() => {});
  };
  const bootTimer = setTimeout(tick, 45_000);
  bootTimer.unref?.();
  _keepaliveSchedulerTimer = setInterval(tick, 15 * 60_000);
  _keepaliveSchedulerTimer.unref?.();
}
