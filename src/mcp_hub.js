import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { redactSecrets } from "./audit.js";
import { getControlState } from "./control.js";
import { requestPinApproval } from "./pin_gate.js";
import { homeDir } from "./platform.js";
import { textResult } from "./utils.js";

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CIRCUIT_WINDOW_MS = 5 * 60 * 1000;
const CIRCUIT_OPEN_MS = 5 * 60 * 1000;
const CIRCUIT_MAX_CRASHES = 3;
const MAX_EXTERNAL_OUTPUT_CHARS = 24_000;

const SENSITIVE_ENV_RE =
  /^(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY|MOONSHOT_API_KEY|AWS_SECRET.*|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|MAC_MCP_TOKEN|MAC_MCP_OAUTH.*|GEMINI_COOPERATION_TOKEN)$/i;
const SENSITIVE_HEADER_RE = /^(?:authorization|cookie|set-cookie|x-api-key|x-auth-token|proxy-authorization)$/i;
const SELF_NEST_RE = /(?:mac-mcp-server|gemini-cooperation\/src\/index\.js)/i;

export function getHubConfigPath() {
  return (
    process.env.GEMINI_COOPERATION_MCP_HUB_CONFIG?.trim() ||
    path.join(homeDir(), ".gemini-cooperation", "mcp-hub.json")
  );
}

function buildSafeChildEnv(extraEnv = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  const depth = Number(process.env.GEMINI_COOPERATION_HUB_DEPTH || "0") || 0;
  clean.GEMINI_COOPERATION_HUB_DEPTH = String(depth + 1);
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === "string") clean[k] = v;
    }
  }
  return clean;
}

/**
 * Resolve `${ENV_VAR}` placeholders in HTTP headers so secrets don't need to be
 * stored in plaintext inside `~/.gemini-cooperation/mcp-hub.json`.
 */
function resolveHeaderValues(rawHeaders = {}) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (typeof v !== "string") continue;
    out[k] = v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, envKey) => process.env[envKey] ?? "");
  }
  return out;
}

function hasSensitiveHeaders(rawHeaders = {}) {
  if (!rawHeaders || typeof rawHeaders !== "object") return false;
  return Object.keys(rawHeaders).some((k) => SENSITIVE_HEADER_RE.test(k));
}

export function assertSafeExternalUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`Invalid external MCP URL: "${s}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked external MCP URL scheme "${parsed.protocol}" (only http:// and https:// allowed).`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.startsWith("169.254.") ||
    host === "100.100.100.200" ||
    host.startsWith("::ffff:a9fe:") ||
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("fe80:") ||
    host === "fd00:ec2::254"
  ) {
    throw new Error(`Blocked SSRF/cloud-metadata host: "${host}"`);
  }
  return parsed;
}

function detectServerTransport(def) {
  const explicit = String(def?.transport || def?.type || "").trim().toLowerCase();
  const url = String(def?.url || def?.httpUrl || def?.serverUrl || "").trim();
  if (explicit === "stdio") return { kind: "stdio", url: "" };
  if (explicit === "sse") return { kind: "sse", url };
  if (explicit === "streamable_http" || explicit === "streamable-http" || explicit === "http") {
    return { kind: "streamable_http", url };
  }
  if (url) {
    if (/\/sse(?:$|\?)/i.test(url)) return { kind: "sse", url };
    return { kind: "auto_http", url };
  }
  return { kind: "stdio", url: "" };
}

export function loadExternalMcpConfig(overridePath) {
  const cfgPath = overridePath || getHubConfigPath();
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const servers = raw?.mcpServers || raw?.servers || {};
    return servers && typeof servers === "object" ? servers : {};
  } catch {
    return {};
  }
}

export function saveExternalMcpConfig(serversMap, overridePath) {
  const cfgPath = overridePath || getHubConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const payload = { mcpServers: serversMap || {} };
  const tmp = `${cfgPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, cfgPath);
  return cfgPath;
}

function deriveServerNameFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const hostPart = u.hostname.split(".")[0] || "mcp";
    const segs = u.pathname.split("/").filter(Boolean).filter((s) => s.toLowerCase() !== "mcp" && s.toLowerCase() !== "sse");
    const tail = segs.length ? `-${segs[segs.length - 1]}` : "";
    return `${hostPart}${tail}`.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "external-mcp";
  } catch {
    return "external-mcp";
  }
}

function normalizeServerEntry(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Server entry must be an object with `url` or `command`.");
  }
  const url = String(raw.url || raw.httpUrl || raw.serverUrl || "").trim();
  const command = String(raw.command || "").trim();
  if (!url && !command) {
    throw new Error("Server entry requires `url` (for HTTP/SSE) or `command` (for stdio).");
  }
  const entry = {};
  if (url) {
    assertSafeExternalUrl(url);
    entry.url = url;
    const tr = String(raw.transport || raw.type || "").trim().toLowerCase();
    if (tr === "sse" || tr === "streamable_http" || tr === "auto") entry.transport = tr;
    else if (tr === "streamable-http" || tr === "http") entry.transport = "streamable_http";
    else entry.transport = /\/sse(?:$|\?)/i.test(url) ? "sse" : "auto";
    if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
      const cleanHeaders = {};
      for (const [k, v] of Object.entries(raw.headers)) {
        if (k && typeof v === "string" && v.trim()) cleanHeaders[k.trim()] = v.trim();
      }
      if (Object.keys(cleanHeaders).length) entry.headers = cleanHeaders;
    }
  } else {
    entry.transport = "stdio";
    entry.command = command;
    if (Array.isArray(raw.args)) entry.args = raw.args.map(String);
    if (typeof raw.cwd === "string" && raw.cwd.trim()) entry.cwd = raw.cwd.trim();
    if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      const cleanEnv = {};
      for (const [k, v] of Object.entries(raw.env)) {
        if (k && typeof v === "string") cleanEnv[k] = v;
      }
      if (Object.keys(cleanEnv).length) entry.env = cleanEnv;
    }
  }
  if (raw.keepAlive === true) entry.keepAlive = true;
  return entry;
}

export function listExternalMcpView(overridePath, { ignoredNames = [] } = {}) {
  const cfgPath = overridePath || getHubConfigPath();
  const cfg = loadExternalMcpConfig(cfgPath);
  const ignoredSet = new Set((Array.isArray(ignoredNames) ? ignoredNames : []).map((x) => String(x || "").trim()).filter(Boolean));
  const servers = Object.entries(cfg).map(([name, def]) => {
    const det = detectServerTransport(def);
    const sess = externalMcpHub.sessions.get(name);
    return {
      name,
      transport: sess?.transportKind || det.kind,
      ...(det.url ? { url: det.url } : { command: def?.command || "", args: Array.isArray(def?.args) ? def.args : [] }),
      has_auth_headers: hasSensitiveHeaders(def?.headers),
      connected: Boolean(sess),
      circuit_open: externalMcpHub.isCircuitOpen(name),
      keep_alive: Boolean(def?.keepAlive),
    };
  });
  const allDiscovered = scanLocalIdeMcpConfigs();
  // Hide servers already configured in mcp-hub.json and servers explicitly ignored by user
  const discovered = allDiscovered.filter((item) => item?.name && !cfg[item.name] && !ignoredSet.has(item.name));
  return {
    ok: true,
    config_path: cfgPath,
    servers,
    discovered,
    ignored_count: ignoredSet.size,
  };
}

/**
 * Smart parser & upserter for Cooperation MCP Tab UI:
 * accepts either structured HTTP/SSE form fields OR pasted raw JSON / bare URL,
 * automatically normalizing and merging into `~/.gemini-cooperation/mcp-hub.json`.
 */
export async function parseAndUpsertExternalMcpInput(
  { name = "", url = "", command = "", args = "", transport = "streamable_http", headers = null, auth_header = "", raw_json = "" } = {},
  overridePath,
) {
  const cfgPath = overridePath || getHubConfigPath();
  const cfg = loadExternalMcpConfig(cfgPath);
  const added = [];
  const rawText = String(raw_json || "").trim();

  if (rawText) {
    if (/^https?:\/\/\S+$/i.test(rawText)) {
      const cleanUrl = rawText;
      const derived = String(name || "").trim() || deriveServerNameFromUrl(cleanUrl);
      cfg[derived] = normalizeServerEntry({ url: cleanUrl, transport });
      added.push(derived);
    } else {
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (err) {
        throw new Error(`JSON 解析失败：${err.message}`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("请粘贴合法的 JSON 对象（如 {\"mcpServers\": {...}} 或单个服务对象）或 http(s):// 链接");
      }
      if (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers)) {
        for (const [k, v] of Object.entries(parsed.mcpServers)) {
          const cleanName = String(k || "").trim();
          if (!cleanName) continue;
          cfg[cleanName] = normalizeServerEntry(v);
          added.push(cleanName);
        }
      } else if (parsed.url || parsed.httpUrl || parsed.serverUrl || parsed.command) {
        const derived =
          String(name || parsed.name || "").trim() ||
          (parsed.url || parsed.httpUrl || parsed.serverUrl
            ? deriveServerNameFromUrl(parsed.url || parsed.httpUrl || parsed.serverUrl)
            : "local-mcp");
        cfg[derived] = normalizeServerEntry(parsed);
        added.push(derived);
      } else {
        // Map of { "server-name": { url/command, ... } }
        for (const [k, v] of Object.entries(parsed)) {
          const cleanName = String(k || "").trim();
          if (!cleanName || !v || typeof v !== "object") continue;
          cfg[cleanName] = normalizeServerEntry(v);
          added.push(cleanName);
        }
      }
    }
  } else if (transport === "stdio" || (String(command || "").trim() && !String(url || "").trim())) {
    const cleanCmd = String(command || "").trim();
    if (!cleanCmd) throw new Error("请填写 stdio 启动命令（如 npx 或 uvx）");
    const argList = Array.isArray(args)
      ? args.map((x) => String(x || "").trim()).filter(Boolean)
      : String(args || "").trim().split(/\s+/).filter(Boolean);
    const derived = String(name || "").trim() || path.basename(cleanCmd).replace(/[^a-zA-Z0-9_-]/g, "") || "stdio-mcp";
    cfg[derived] = normalizeServerEntry({ command: cleanCmd, args: argList });
    added.push(derived);
  } else {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) throw new Error("请填写外部 MCP 的 http(s):// 链接");
    const derived = String(name || "").trim() || deriveServerNameFromUrl(cleanUrl);
    const mergedHeaders = { ...(headers && typeof headers === "object" ? headers : {}) };
    const cleanAuth = String(auth_header || "").trim();
    if (cleanAuth) {
      mergedHeaders.Authorization = /^(?:Bearer|Basic|Token)\s+/i.test(cleanAuth) ? cleanAuth : `Bearer ${cleanAuth}`;
    }
    cfg[derived] = normalizeServerEntry({
      url: cleanUrl,
      transport,
      headers: Object.keys(mergedHeaders).length ? mergedHeaders : undefined,
    });
    added.push(derived);
  }

  if (added.length === 0) {
    throw new Error("未识别到有效的 MCP 服务配置（需包含 url 或 command）");
  }
  saveExternalMcpConfig(cfg, cfgPath);
  for (const sName of added) {
    await externalMcpHub.closeServer(sName);
    externalMcpHub.crashes.delete(sName);
  }
  return {
    ...listExternalMcpView(cfgPath),
    added,
  };
}

export async function removeExternalMcpServer(name, overridePath) {
  const cfgPath = overridePath || getHubConfigPath();
  const cleanName = String(name || "").trim();
  const cfg = loadExternalMcpConfig(cfgPath);
  if (!cleanName || !cfg[cleanName]) {
    throw new Error(`未找到外部 MCP 服务「${cleanName}」`);
  }
  delete cfg[cleanName];
  saveExternalMcpConfig(cfg, cfgPath);
  await externalMcpHub.closeServer(cleanName);
  externalMcpHub.crashes.delete(cleanName);
  return { ...listExternalMcpView(cfgPath), removed: cleanName };
}

export async function importScannedIdeMcpServers(overridePath, { names = null, ignoredNames = [] } = {}) {
  const cfgPath = overridePath || getHubConfigPath();
  const cfg = loadExternalMcpConfig(cfgPath);
  const ignoredSet = new Set((Array.isArray(ignoredNames) ? ignoredNames : []).map((x) => String(x || "").trim()).filter(Boolean));
  const wantSet = Array.isArray(names) && names.length ? new Set(names.map((x) => String(x || "").trim()).filter(Boolean)) : null;
  const discovered = scanLocalIdeMcpConfigs();
  const imported = [];
  for (const item of discovered) {
    if (!item?.name || cfg[item.name] || ignoredSet.has(item.name)) continue;
    if (wantSet && !wantSet.has(item.name)) continue;
    try {
      cfg[item.name] = normalizeServerEntry(item);
      imported.push(item.name);
    } catch {
      // skip invalid/blocked entry
    }
  }
  if (imported.length > 0) {
    saveExternalMcpConfig(cfg, cfgPath);
  }
  return { ...listExternalMcpView(cfgPath, { ignoredNames }), imported };
}

function parseTomlStringArray(rawArr) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'/g;
  let m;
  while ((m = re.exec(rawArr)) !== null) {
    const val = m[1] !== undefined ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : m[2];
    out.push(val);
  }
  return out;
}

function parseCodexTomlMcpServers(tomlText) {
  const found = [];
  const lines = String(tomlText || "").split(/\r?\n/);
  let curName = "";
  let cur = null;
  let collectingArgs = false;
  let argsBuf = "";
  const flush = () => {
    if (!curName || !cur) return;
    if (cur.url || cur.command) {
      found.push({
        source: "codex",
        name: curName,
        transport: cur.url ? (/\/sse(?:$|\?)/i.test(cur.url) ? "sse" : "streamable_http") : "stdio",
        ...(cur.url ? { url: cur.url } : {}),
        ...(cur.command ? { command: cur.command, args: Array.isArray(cur.args) ? cur.args : [] } : {}),
      });
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (collectingArgs) {
      argsBuf += " " + line;
      if (line.includes("]")) {
        collectingArgs = false;
        if (cur) cur.args = parseTomlStringArray(argsBuf);
        argsBuf = "";
      }
      continue;
    }
    const sec = line.match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]$/);
    if (sec) {
      flush();
      curName = sec[1] || sec[2] || sec[3] || "";
      cur = {};
      continue;
    }
    if (line.startsWith("[")) {
      flush();
      curName = "";
      cur = null;
      continue;
    }
    if (!cur) continue;
    const urlM = line.match(/^(?:url|httpUrl)\s*=\s*"([^"]+)"/);
    if (urlM) cur.url = urlM[1];
    const cmdM = line.match(/^command\s*=\s*"([^"]+)"/);
    if (cmdM) cur.command = cmdM[1];
    const argsM = line.match(/^args\s*=\s*(\[.*)$/);
    if (argsM) {
      if (argsM[1].includes("]")) {
        cur.args = parseTomlStringArray(argsM[1]);
      } else {
        collectingArgs = true;
        argsBuf = argsM[1];
      }
    }
  }
  flush();
  return found;
}

export function scanLocalIdeMcpConfigs() {
  const home = homeDir();
  const candidates = [
    { source: "antigravity", file: path.join(home, ".gemini", "antigravity", "mcp_config.json") },
    { source: "claude_desktop", file: path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json") },
    { source: "cursor", file: path.join(home, ".cursor", "mcp.json") },
  ];
  const found = [];
  for (const c of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(c.file, "utf8"));
      const servers = raw?.mcpServers || {};
      for (const [name, def] of Object.entries(servers)) {
        if (!def || typeof def !== "object") continue;
        const url = String(def.url || def.httpUrl || def.serverUrl || "").trim();
        if (!def.command && !url) continue;
        if (def.command && SELF_NEST_RE.test(`${def.command} ${(def.args || []).join(" ")}`)) continue;
        found.push({
          source: c.source,
          name,
          transport: url ? (/\/sse(?:$|\?)/i.test(url) ? "sse" : "streamable_http") : "stdio",
          ...(url ? { url } : { command: def.command, args: Array.isArray(def.args) ? def.args : [] }),
        });
      }
    } catch {
      // ignore missing/unreadable IDE config
    }
  }
  // Also scan Codex CLI ~/.codex/config.toml (commonly holds corporate HTTP/SSE MCPs)
  try {
    const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    found.push(...parseCodexTomlMcpServers(codexToml));
  } catch {
    // ignore if Codex not installed
  }
  return found;
}

const FORBIDDEN_SERVER_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function computeDefHash(def) {
  return crypto.createHash("sha256").update(JSON.stringify(def || {})).digest("hex").slice(0, 16);
}

class ExternalMcpHubManager {
  constructor() {
    this.sessions = new Map(); // serverName -> { client, transport, transportKind, defHash, tools, lastUsedAt, keepAlive, timer }
    this.connecting = new Map(); // serverName -> Promise<session>
    this.crashes = new Map(); // serverName -> { timestamps: number[], openUntil: number, defHash?: string }
  }

  isCircuitOpen(serverName, now = Date.now(), currentDefHash = null) {
    const rec = this.crashes.get(serverName);
    if (!rec) return false;
    // Config changed on disk (e.g. edited from :3848 UI): clear old circuit breaker automatically
    if (currentDefHash && rec.defHash && rec.defHash !== currentDefHash) {
      this.crashes.delete(serverName);
      return false;
    }
    return rec.openUntil > now;
  }

  recordCrash(serverName, now = Date.now(), defHash = null) {
    const rec = this.crashes.get(serverName) || { timestamps: [], openUntil: 0, defHash };
    rec.timestamps = rec.timestamps.filter((t) => now - t <= CIRCUIT_WINDOW_MS);
    rec.timestamps.push(now);
    rec.defHash = defHash || rec.defHash || null;
    if (rec.timestamps.length >= CIRCUIT_MAX_CRASHES) {
      rec.openUntil = now + CIRCUIT_OPEN_MS;
    }
    this.crashes.set(serverName, rec);
  }

  async closeServer(serverName) {
    const s = this.sessions.get(serverName);
    if (!s) return;
    this.sessions.delete(serverName);
    if (s.timer) clearTimeout(s.timer);
    try { await s.client?.close(); } catch {}
    try { await s.transport?.close(); } catch {}
  }

  scheduleIdleReap(serverName) {
    const s = this.sessions.get(serverName);
    if (!s || s.keepAlive) return;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      this.closeServer(serverName).catch(() => {});
    }, DEFAULT_IDLE_TIMEOUT_MS);
    s.timer.unref?.();
  }

  async connectHttpWithTransport(urlObj, kind, headers) {
    const requestInit = Object.keys(headers).length ? { headers } : undefined;
    const tryConnect = async (TransportCtor, transportKind) => {
      const transport = new TransportCtor(urlObj, requestInit ? { requestInit } : undefined);
      const client = new Client({ name: "gemini-cooperation-hub", version: "1.0.0" });
      try {
        await client.connect(transport);
        return { client, transport, transportKind };
      } catch (err) {
        try { await client.close(); } catch {}
        try { await transport.close(); } catch {}
        throw err;
      }
    };
    if (kind === "sse") return tryConnect(SSEClientTransport, "sse");
    if (kind === "streamable_http") return tryConnect(StreamableHTTPClientTransport, "streamable_http");
    // auto_http: try Streamable HTTP first, fall back cleanly to Legacy SSE
    try {
      return await tryConnect(StreamableHTTPClientTransport, "streamable_http");
    } catch (streamErr) {
      try {
        return await tryConnect(SSEClientTransport, "sse");
      } catch {
        throw streamErr;
      }
    }
  }

  async ensureConnected(serverName, serverDef) {
    const defHash = computeDefHash(serverDef);
    if (this.isCircuitOpen(serverName, Date.now(), defHash)) {
      throw new Error(`Circuit breaker open for "${serverName}" after repeated failures. Call mcp_hub(action="reconnect", server="${serverName}") to reset.`);
    }

    const existing = this.sessions.get(serverName);
    if (existing) {
      if (existing.defHash === defHash) {
        existing.lastUsedAt = Date.now();
        this.scheduleIdleReap(serverName);
        return existing;
      }
      // Config changed on disk (e.g. hot-updated from :3848): recycle stale session automatically
      await this.closeServer(serverName);
    }

    const inflight = this.connecting.get(serverName);
    if (inflight) return inflight;

    const connectPromise = (async () => {
      const detected = detectServerTransport(serverDef);
      let client = null;
      let transport = null;
      let transportKind = detected.kind;

      try {
        if (detected.kind === "stdio") {
          const depth = Number(process.env.GEMINI_COOPERATION_HUB_DEPTH || "0") || 0;
          if (depth >= 1) {
            throw new Error("Self-nesting guard blocked nested external MCP spawn.");
          }
          if (!serverDef?.command) {
            throw new Error(`External MCP server "${serverName}" has neither stdio command nor HTTP url configured.`);
          }
          const cmdStr = `${serverDef.command} ${(serverDef.args || []).join(" ")}`;
          if (SELF_NEST_RE.test(cmdStr)) {
            throw new Error(`Self-nesting guard blocked spawning "${serverName}" (${serverDef.command}).`);
          }
          transport = new StdioClientTransport({
            command: String(serverDef.command),
            args: Array.isArray(serverDef.args) ? serverDef.args.map(String) : [],
            cwd: serverDef.cwd ? String(serverDef.cwd) : undefined,
            env: buildSafeChildEnv(serverDef.env),
          });
          client = new Client({ name: "gemini-cooperation-hub", version: "1.0.0" });
          await client.connect(transport);
        } else {
          const urlObj = assertSafeExternalUrl(detected.url);
          const headers = resolveHeaderValues(serverDef?.headers);
          const conn = await this.connectHttpWithTransport(urlObj, detected.kind, headers);
          client = conn.client;
          transport = conn.transport;
          transportKind = conn.transportKind;
        }

        const { tools = [] } = await client.listTools();
        const session = {
          client,
          transport,
          transportKind,
          defHash,
          tools,
          lastUsedAt: Date.now(),
          keepAlive: Boolean(serverDef.keepAlive),
          timer: null,
        };
        this.sessions.set(serverName, session);
        this.scheduleIdleReap(serverName);
        return session;
      } catch (err) {
        this.recordCrash(serverName, Date.now(), defHash);
        try { await client?.close(); } catch {}
        try { await transport?.close(); } catch {}
        throw err;
      } finally {
        this.connecting.delete(serverName);
      }
    })();

    this.connecting.set(serverName, connectPromise);
    return connectPromise;
  }

  async callTool(serverName, toolName, args = {}) {
    const cfg = loadExternalMcpConfig();
    const def = cfg[serverName];
    if (!def) {
      throw new Error(`Unknown external MCP server "${serverName}". Add it to ${getHubConfigPath()} or call action="upsert_server".`);
    }
    const session = await this.ensureConnected(serverName, def);
    try {
      const res = await session.client.callTool({ name: toolName, arguments: args || {} });
      session.lastUsedAt = Date.now();
      this.scheduleIdleReap(serverName);
      const text = Array.isArray(res?.content)
        ? res.content
            .map((c) => (c?.type === "text" ? c.text : JSON.stringify(c)))
            .join("\n")
        : JSON.stringify(res);
      const safe = redactSecrets(text);
      const capped = safe.length > MAX_EXTERNAL_OUTPUT_CHARS
        ? `${safe.slice(0, MAX_EXTERNAL_OUTPUT_CHARS)}\n... [truncated ${safe.length - MAX_EXTERNAL_OUTPUT_CHARS} chars]`
        : safe;
      return { ok: !res?.isError, output: capped, transport: session.transportKind };
    } catch (err) {
      this.recordCrash(serverName);
      await this.closeServer(serverName);
      throw err;
    }
  }
}

export const externalMcpHub = new ExternalMcpHubManager();

/**
 * Register the internal `mcp_hub` meta-tool for lazy external MCP aggregation
 * supporting stdio, Streamable HTTP, and Legacy SSE (not exposed in frozen outer
 * tools/list; zero Schema bloat).
 */
export function registerExternalMcpHubTool(server) {
  server.tool(
    "mcp_hub",
    "Proxy external MCP servers (stdio, Streamable HTTP, and SSE) on demand via ~/.gemini-cooperation/mcp-hub.json with lazy connect, 10m idle reap, circuit breaker, header redaction, and zero outer Schema bloat. Actions: list_servers | scan | search | call | reconnect | upsert_server | remove_server.",
    {
      action: z
        .enum(["list_servers", "scan", "search", "call", "reconnect", "upsert_server", "remove_server"])
        .describe("Hub action"),
      server: z.string().optional().describe("External MCP server name"),
      tool: z.string().optional().describe("External tool name (for action='call')"),
      query: z.string().optional().describe("Keyword filter (for action='search')"),
      args: z.record(z.string(), z.any()).optional().default({}).describe("Tool arguments (for action='call')"),
      config: z
        .object({
          transport: z.enum(["auto", "stdio", "streamable_http", "sse"]).optional(),
          url: z.string().optional(),
          command: z.string().optional(),
          args: z.array(z.string()).optional(),
          cwd: z.string().optional(),
          headers: z.record(z.string(), z.string()).optional(),
          env: z.record(z.string(), z.string()).optional(),
          keepAlive: z.boolean().optional(),
        })
        .optional()
        .describe("Server config for action='upsert_server'"),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ action, server: serverName, tool: toolName, query, args = {}, config }) => {
      try {
        if (action === "scan") {
          return textResult(JSON.stringify({ ok: true, config_path: getHubConfigPath(), discovered: scanLocalIdeMcpConfigs() }));
        }
        const cfg = loadExternalMcpConfig();
        if (action === "list_servers") {
          const list = Object.entries(cfg).map(([name, def]) => {
            const det = detectServerTransport(def);
            const sess = externalMcpHub.sessions.get(name);
            return {
              name,
              transport: sess?.transportKind || det.kind,
              ...(det.url ? { url: det.url } : { command: def?.command || "" }),
              has_auth_headers: hasSensitiveHeaders(def?.headers),
              connected: Boolean(sess),
              circuit_open: externalMcpHub.isCircuitOpen(name),
              keep_alive: Boolean(def?.keepAlive),
            };
          });
          return textResult(JSON.stringify({ ok: true, config_path: getHubConfigPath(), servers: list }));
        }
        const enforceMutatingGate = async (opLabel, opArgs) => {
          if (getControlState().paused) {
            return textResult(JSON.stringify({ ok: false, error: "MCP is currently paused (E-Stop active). Resume in Cooperation panel first." }), true);
          }
          const pinRes = await requestPinApproval({ tool: `mcp_hub:${opLabel}`, args: opArgs });
          if (!pinRes.allowed) {
            return textResult(JSON.stringify({ ok: false, error: pinRes.message || "PIN approval required", pin: pinRes }), true);
          }
          return null;
        };

        if (action === "upsert_server") {
          const name = String(serverName || "").trim();
          if (!name || FORBIDDEN_SERVER_NAMES.has(name)) {
            return textResult(JSON.stringify({ ok: false, error: "Valid server name is required" }), true);
          }
          const blocked = await enforceMutatingGate("upsert_server", { server: name, url: config?.url, command: config?.command });
          if (blocked) return blocked;
          const normalized = normalizeServerEntry(config);
          cfg[name] = normalized;
          const savedPath = saveExternalMcpConfig(cfg);
          await externalMcpHub.closeServer(name);
          externalMcpHub.crashes.delete(name);
          return textResult(JSON.stringify({ ok: true, server: name, config_path: savedPath, transport: detectServerTransport(normalized).kind }));
        }
        if (action === "remove_server") {
          const name = String(serverName || "").trim();
          if (!name || FORBIDDEN_SERVER_NAMES.has(name) || !Object.prototype.hasOwnProperty.call(cfg, name)) {
            return textResult(JSON.stringify({ ok: false, error: `Unknown server "${name}"` }), true);
          }
          const blocked = await enforceMutatingGate("remove_server", { server: name });
          if (blocked) return blocked;
          delete cfg[name];
          const savedPath = saveExternalMcpConfig(cfg);
          await externalMcpHub.closeServer(name);
          externalMcpHub.crashes.delete(name);
          return textResult(JSON.stringify({ ok: true, removed: name, config_path: savedPath }));
        }
        if (action === "reconnect") {
          if (!serverName || !Object.prototype.hasOwnProperty.call(cfg, serverName)) {
            return textResult(JSON.stringify({ ok: false, error: `Unknown server "${serverName || ""}"` }), true);
          }
          const det = detectServerTransport(cfg[serverName]);
          if (det.kind === "stdio") {
            const blocked = await enforceMutatingGate("reconnect_stdio", { server: serverName, command: cfg[serverName]?.command });
            if (blocked) return blocked;
          }
          externalMcpHub.crashes.delete(serverName);
          await externalMcpHub.closeServer(serverName);
          const s = await externalMcpHub.ensureConnected(serverName, cfg[serverName]);
          return textResult(JSON.stringify({ ok: true, server: serverName, transport: s.transportKind, tools: s.tools.map((t) => t.name) }));
        }
        if (action === "search") {
          const targetNames = serverName ? [serverName] : Object.keys(cfg);
          const q = String(query || "").trim().toLowerCase();
          const hits = [];
          const errors = [];
          for (const name of targetNames) {
            if (!Object.prototype.hasOwnProperty.call(cfg, name)) continue;
            try {
              const det = detectServerTransport(cfg[name]);
              if (det.kind === "stdio" && !externalMcpHub.sessions.has(name)) {
                if (getControlState().paused) {
                  errors.push({ server: name, error: "skipped stdio spawn while paused" });
                  continue;
                }
              }
              const s = await externalMcpHub.ensureConnected(name, cfg[name]);
              for (const t of s.tools || []) {
                const desc = String(t.description || "").split("\n")[0];
                if (q && !t.name.toLowerCase().includes(q) && !desc.toLowerCase().includes(q)) continue;
                hits.push({ server: name, transport: s.transportKind, tool: t.name, desc: desc.slice(0, 120) });
              }
            } catch (err) {
              errors.push({ server: name, error: err?.message || String(err) });
            }
          }
          return textResult(JSON.stringify({ ok: true, total: hits.length, matches: hits.slice(0, 40), ...(errors.length ? { errors } : {}) }));
        }
        if (action === "call") {
          if (!serverName || !toolName) {
            return textResult(JSON.stringify({ ok: false, error: "server and tool are required for action='call'" }), true);
          }
          const blocked = await enforceMutatingGate("call", { server: serverName, tool: toolName });
          if (blocked) return blocked;
          const out = await externalMcpHub.callTool(serverName, toolName, args);
          return textResult(out.output, !out.ok);
        }
        return textResult(JSON.stringify({ ok: false, error: `Unsupported action: ${action}` }), true);
      } catch (err) {
        return textResult(JSON.stringify({ ok: false, error: err?.message || String(err) }), true);
      }
    },
  );
}
