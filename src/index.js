import { homeDir } from "./platform.js";
import { runWithCaller, identifyMcpClient } from "./caller_context.js";

// Cache MCP clientInfo.name seen during `initialize` keyed by OAuth clientId or UA+remote
const mcpInitClientCache = new Map();
import "./env.js";
import http from "node:http";
import os from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMacMcpServer, getToolProfile, getMcpServerName } from "./server.js";
import { resolveToolProfile } from "./tool_profile.js";
import { OAuth21Provider, getPublicOrigin } from "./oauth.js";
import { handleDashboardRequest } from "./dashboard.js";
import { broadcastCooperationEvent, handleCooperationRequest } from "./cooperation/web.js";
import { runDoctorCheck } from "./tools/doctor.js";
import { getControlState } from "./control.js";
import { appendTransportTrace } from "./audit.js";
import { restoreSavedTunnelIfNeeded, startTunnelHealthWatchdog } from "./tunnel.js";

function parseArgs(argv) {
  const envLocalPort = process.env.MAC_MCP_LOCAL_PORT ? Number(process.env.MAC_MCP_LOCAL_PORT) : null;
  const args = {
    stdio: false,
    http: false,
    oauth: false,
    cooperationOnly: false,
    doctor: false,
    profile: "",
    host: process.env.MAC_MCP_HOST || "127.0.0.1",
    port: Number(process.env.MAC_MCP_PORT || 3847),
    localPort: Number.isFinite(envLocalPort) && envLocalPort > 0 ? envLocalPort : null,
    shellTimeoutMs: Number(process.env.MAC_MCP_SHELL_TIMEOUT_MS || 120_000),
    serverName: (process.env.MAC_MCP_SERVER_NAME || "").trim(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--stdio") {
      args.stdio = true;
      args.http = false;
      args.oauth = false;
      args.cooperationOnly = false;
    } else if (flag === "--http") {
      args.http = true;
      args.stdio = false;
    } else if (flag === "--oauth") {
      args.http = true;
      args.oauth = true;
      args.stdio = false;
    } else if (flag === "--cooperation-only") {
      args.cooperationOnly = true;
      args.stdio = false;
    } else if (flag === "--doctor") {
      args.doctor = true;
    } else if (flag === "--profile" && argv[i + 1]) {
      args.profile = resolveToolProfile(argv[++i]);
    } else if (flag.startsWith("--profile=")) {
      args.profile = resolveToolProfile(flag.slice("--profile=".length));
    } else if (flag === "--port" && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (flag === "--local-port" && argv[i + 1]) {
      args.localPort = Number(argv[++i]);
    } else if (flag === "--host" && argv[i + 1]) {
      args.host = argv[++i];
    } else if (flag === "--name" && argv[i + 1]) {
      args.serverName = String(argv[++i]).trim();
    } else if (flag === "--shell-timeout-ms" && argv[i + 1]) {
      args.shellTimeoutMs = Number(argv[++i]);
    }
  }
  if (args.profile) {
    process.env.MAC_MCP_TOOL_PROFILE = args.profile;
  }
  if (args.serverName) {
    process.env.MAC_MCP_SERVER_NAME = args.serverName;
  }
  if (Number.isFinite(args.shellTimeoutMs) && args.shellTimeoutMs >= 1000) {
    process.env.MAC_MCP_SHELL_TIMEOUT_MS = String(Math.min(300_000, Math.round(args.shellTimeoutMs)));
  }
  return args;
}

function readRawBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return undefined;
  return JSON.parse(raw);
}

async function readFormOrJsonParams(req) {
  const raw = await readRawBody(req);
  const contentType = (req.headers["content-type"] || "").toLowerCase();
  if (contentType.includes("application/json")) {
    const parsed = raw ? JSON.parse(raw) : {};
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(parsed)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
    return params;
  }
  return new URLSearchParams(raw);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

async function startStdio() {
  const server = createMacMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${getMcpServerName()}] Running on stdio transport`);
}

async function startHttp({ host, port, oauth, localPort = null }) {
  // In --oauth mode (exposed via HTTPS tunnel), default allowed dir to user home (~)
  // unless explicitly overridden via MAC_MCP_ALLOWED_DIRS.
  if (oauth && !process.env.MAC_MCP_ALLOWED_DIRS) {
    process.env.MAC_MCP_ALLOWED_DIRS = homeDir();
  }

  const dualPortIsolated = Boolean(
    localPort && Number.isFinite(localPort) && localPort > 0 && localPort !== port,
  );
  const effectiveLocalUiPort = dualPortIsolated ? localPort : port;

  const requiredStaticToken = process.env.MAC_MCP_TOKEN?.trim() || "";
  const oauthProvider = oauth ? new OAuth21Provider() : null;
  // In stateless Streamable HTTP mode each /mcp request instantiates a fresh McpServer;
  // retain session-only switch_tool_profile changes in memory with an automatic idle TTL
  // (default 15m, or 5m for "all") so a one-off escalation never leaks 71 schemas into
  // subsequent conversations.
  const rawProfileTtlMs = Number(process.env.MAC_MCP_PROFILE_TTL_MS || "");
  const defaultProfileTtlMs = Number.isFinite(rawProfileTtlMs) && rawProfileTtlMs > 0 ? rawProfileTtlMs : 15 * 60 * 1000;
  const allProfileTtlMs = Number.isFinite(rawProfileTtlMs) && rawProfileTtlMs > 0 ? Math.min(rawProfileTtlMs, 5 * 60 * 1000) : 5 * 60 * 1000;
  let activeHttpToolProfile = null;
  let activeHttpToolProfileExpiresAt = 0;
  const setActiveHttpToolProfile = (nextProfile, { persisted = false } = {}) => {
    if (persisted || !nextProfile) {
      activeHttpToolProfile = null;
      activeHttpToolProfileExpiresAt = 0;
      return;
    }
    const ttl = nextProfile === "all" ? allProfileTtlMs : defaultProfileTtlMs;
    activeHttpToolProfile = nextProfile;
    activeHttpToolProfileExpiresAt = Date.now() + ttl;
  };
  const resolveHttpToolProfile = ({ touch = false } = {}) => {
    if (activeHttpToolProfile) {
      if (Date.now() >= activeHttpToolProfileExpiresAt) {
        activeHttpToolProfile = null;
        activeHttpToolProfileExpiresAt = 0;
      } else {
        // Slide TTL on active narrow-group usage; "all" uses a strict non-sliding cap.
        if (touch && activeHttpToolProfile !== "all") {
          activeHttpToolProfileExpiresAt = Date.now() + defaultProfileTtlMs;
        }
        return activeHttpToolProfile;
      }
    }
    return getToolProfile();
  };

  const httpServer = http.createServer(async (req, res) => {
    const origin = getPublicOrigin(req, host, port);
    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
    const pathname = url.pathname;

    // Handle CORS preflight cleanly
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      });
      res.end();
      return;
    }

    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        server: getMcpServerName(),
        version: "1.4.0",
        role: dualPortIsolated ? "mcp-public" : "combined",
        dualPortIsolated,
        localUiPort: effectiveLocalUiPort,
        oauth: Boolean(oauthProvider),
        toolProfile: resolveHttpToolProfile(),
        controlPaused: getControlState().paused,
        allowedDirs: process.env.MAC_MCP_ALLOWED_DIRS || "*",
      });
      return;
    }

    if (pathname === "/" && req.method === "GET") {
      sendJson(res, 200, {
        name: getMcpServerName(),
        mcpEndpoint: `${origin}/mcp`,
        oauth: Boolean(oauthProvider),
        dualPortIsolated,
      });
      return;
    }

    // When dual-port isolation is NOT active, serve local-only UI panels on the same port.
    // When dualPortIsolated is true, these routes are physically absent from the tunnel-facing port
    // and served exclusively on 127.0.0.1:<localPort>.
    if (!dualPortIsolated) {
      if (await handleDashboardRequest(req, res, pathname, url)) {
        return;
      }
      if (await handleCooperationRequest(req, res, pathname, url)) {
        return;
      }
    }

    // OAuth 2.1 Discovery & Endpoints (RFC 9728, RFC 8414, RFC 7591)
    if (oauthProvider) {
      if (
        (pathname === "/.well-known/oauth-protected-resource" ||
          pathname === "/.well-known/oauth-protected-resource/mcp") &&
        req.method === "GET"
      ) {
        sendJson(res, 200, oauthProvider.getProtectedResourceMetadata(origin));
        return;
      }

      if (
        (pathname === "/.well-known/oauth-authorization-server" ||
          pathname === "/.well-known/openid-configuration") &&
        req.method === "GET"
      ) {
        sendJson(res, 200, oauthProvider.getAuthorizationServerMetadata(origin));
        return;
      }

      if (pathname === "/oauth/register" && req.method === "POST") {
        try {
          const body = await readJsonBody(req);
          const result = oauthProvider.registerClient(body);
          sendJson(res, result.status, result.json);
        } catch (err) {
          sendJson(res, 400, { error: "invalid_client_metadata", error_description: err.message });
        }
        return;
      }

      if (pathname === "/oauth/authorize" && req.method === "GET") {
        const parsed = oauthProvider.validateAuthorizeParams(url.searchParams);
        if (!parsed.ok) {
          sendHtml(res, 400, `<h3>OAuth Error: ${parsed.error}</h3><p>${parsed.description}</p>`);
          return;
        }
        sendHtml(res, 200, oauthProvider.renderConsentHtml(parsed));
        return;
      }

      if (pathname === "/oauth/authorize" && req.method === "POST") {
        try {
          const params = await readFormOrJsonParams(req);
          const result = oauthProvider.handleConsentPost(params);
          if (result.status === 302 && result.location) {
            res.writeHead(302, { Location: result.location, "Cache-Control": "no-store" });
            res.end();
          } else {
            sendHtml(res, result.status, result.html);
          }
        } catch (err) {
          sendHtml(res, 400, `<p>Invalid request: ${err.message}</p>`);
        }
        return;
      }

      if ((pathname === "/oauth/token" || pathname === "/token") && req.method === "POST") {
        try {
          const params = await readFormOrJsonParams(req);
          const result = oauthProvider.handleTokenRequest(req, params);
          sendJson(res, result.status, result.json);
        } catch (err) {
          sendJson(res, 400, { error: "invalid_request", error_description: err.message });
        }
        return;
      }
    }

    if (pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not found. Use POST /mcp or GET /health." });
      return;
    }

    // Auth check on /mcp
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

    let oauthRecord = null;
    if (oauthProvider) {
      const staticOk = requiredStaticToken && bearer === requiredStaticToken;
      oauthRecord = staticOk ? { clientId: "static" } : oauthProvider.verifyAccessToken(bearer);
      if (!oauthRecord) {
        const wwwAuth = bearer
          ? `Bearer error="invalid_token", error_description="Access token expired or invalid", resource_metadata="${origin}/.well-known/oauth-protected-resource"`
          : `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
        sendJson(
          res,
          401,
          {
            error: bearer ? "invalid_token" : "unauthorized",
            error_description: bearer ? "Access token expired or invalid." : "Valid Bearer token required.",
          },
          { "WWW-Authenticate": wwwAuth },
        );
        return;
      }
    } else if (requiredStaticToken) {
      if (bearer !== requiredStaticToken) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      sendJson(
        res,
        405,
        { error: "Method not allowed. Stateless Streamable HTTP accepts POST /mcp." },
        { Allow: "POST, DELETE, OPTIONS" },
      );
      return;
    }

    let server = null;
    let transport = null;
    let cleanedUp = false;
    let traceWritten = false;
    let rpcMethod = null;
    let toolName = null;
    let traceError = null;
    const reqStartMs = Date.now();

    const writeTraceOnce = () => {
      if (traceWritten) return;
      traceWritten = true;
      appendTransportTrace({
        method: req.method,
        path: pathname,
        status: res.headersSent ? res.statusCode : null,
        durationMs: Date.now() - reqStartMs,
        aborted: !res.writableEnded,
        rpcMethod,
        toolName,
        error: traceError,
      });
    };

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      writeTraceOnce();
      transport?.close().catch(() => {});
      server?.close().catch(() => {});
    };

    try {
      const body = await readJsonBody(req);
      const ua = String(req.headers["user-agent"] || "").slice(0, 120) || null;
      const remote = req.socket?.remoteAddress || null;
      const headerClient = String(req.headers["x-mcp-client"] || req.headers["x-client-name"] || "").trim();
      const cacheKey = (oauthRecord?.clientId && oauthRecord.clientId !== "static")
        ? `oauth:${oauthRecord.clientId}`
        : `net:${ua || ""}|${remote || ""}`;
      let initClientName = mcpInitClientCache.get(cacheKey) || "";
      if (body && typeof body === "object" && !Array.isArray(body)) {
        rpcMethod = typeof body.method === "string" ? body.method : null;
        if (rpcMethod === "initialize" && typeof body.params?.clientInfo?.name === "string") {
          initClientName = body.params.clientInfo.name.trim();
          if (initClientName) {
            if (mcpInitClientCache.size >= 100) mcpInitClientCache.delete(mcpInitClientCache.keys().next().value);
            mcpInitClientCache.set(cacheKey, initClientName);
          }
        }
        if (rpcMethod === "tools/call" && typeof body.params?.name === "string") {
          toolName = body.params.name;
        }
      }
      const freezeRemoteTools = Boolean(oauth) && process.env.MAC_MCP_ALLOW_REMOTE_PROFILE_SWITCH !== "1";
      server = createMacMcpServer(freezeRemoteTools ? "coding" : resolveHttpToolProfile({ touch: true }), {
        freezeToolList: freezeRemoteTools,
        onProfileChange: (nextProfile, meta) => {
          if (!freezeRemoteTools) {
            setActiveHttpToolProfile(nextProfile, meta);
          }
        },
      });
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on("close", cleanup);
      res.on("finish", writeTraceOnce);

      await server.connect(transport);
      const viaTunnel = Boolean(req.headers["x-forwarded-for"] || req.headers["cf-connecting-ip"]);
      const detectedClient = identifyMcpClient({
        headerClient,
        initClientName,
        oauthClientName: oauthRecord?.client_name || "",
        userAgent: ua || "",
      });
      const caller = oauthRecord
        ? oauthRecord.clientId === "static"
          ? { clientId: "static", clientName: detectedClient || "静态令牌客户端", detail: detectedClient ? null : (ua || remote) }
          : { clientId: oauthRecord.clientId || "oauth", clientName: detectedClient || oauthRecord.client_name || oauthRecord.clientId, detail: (viaTunnel || detectedClient) ? null : ua }
        : { clientId: "local-direct", clientName: detectedClient || "本机直连", detail: detectedClient ? null : (ua || remote) };
      await runWithCaller(caller, () => transport.handleRequest(req, res, body));
    } catch (err) {
      traceError = err?.message || String(err);
      console.error("[mac-mcp-server] /mcp request error:", err?.stack || err?.message || err);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: err.message || "Internal server error" },
          id: null,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
      cleanup();
    }
  });

  // Prevent Node's default 5s keepAliveTimeout from racing with ngrok/reverse-proxy
  // connection pools and causing HTTP 503 (ERR_NGROK_3004) on reused sockets.
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 70_000;
  httpServer.requestTimeout = 300_000;
  httpServer.maxRequestsPerSocket = 0;

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });

  if (dualPortIsolated) {
    const localHttpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${localPort}`}`);
      const pathname = url.pathname;

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type, Accept, X-Cooperation-Token",
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        });
        res.end();
        return;
      }

      if (pathname === "/health" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          server: getMcpServerName(),
          version: "1.4.0",
          role: "local-ui",
          dualPortIsolated: true,
          mcpPort: port,
          localUiPort: localPort,
          toolProfile: resolveHttpToolProfile(),
          controlPaused: getControlState().paused,
        });
        return;
      }

      if (pathname === "/" && req.method === "GET") {
        res.writeHead(302, { Location: "/cooperation", "Cache-Control": "no-store" });
        res.end();
        return;
      }

      if (await handleDashboardRequest(req, res, pathname, url)) {
        return;
      }
      if (await handleCooperationRequest(req, res, pathname, url)) {
        return;
      }

      sendJson(res, 404, {
        error: "Not found on local UI port. MCP endpoint is isolated on main port.",
      });
    });

    localHttpServer.keepAliveTimeout = 65_000;
    localHttpServer.headersTimeout = 70_000;
    localHttpServer.requestTimeout = 300_000;
    localHttpServer.maxRequestsPerSocket = 0;

    await new Promise((resolve, reject) => {
      localHttpServer.once("error", reject);
      localHttpServer.listen(localPort, "127.0.0.1", () => resolve());
    });
  }

  console.error(`[mac-mcp-server] Streamable HTTP listening on http://${host}:${port}/mcp`);
  if (dualPortIsolated) {
    console.error(`[mac-mcp-server] Dual-port isolation ENABLED: local UI strictly bound to 127.0.0.1:${localPort}`);
  }
  console.error(`[mac-mcp-server] Gemini Cooperation Panel: http://127.0.0.1:${effectiveLocalUiPort}/cooperation`);
  console.error(`[mac-mcp-server] Audit & Snapshots Panel: http://127.0.0.1:${effectiveLocalUiPort}/audit`);
  console.error(`[mac-mcp-server] Allowed dirs: ${process.env.MAC_MCP_ALLOWED_DIRS || "*"}`);
  if (oauthProvider) {
    console.error(`[mac-mcp-server] OAuth 2.1 + PKCE + Dynamic Registration ENABLED.`);
    console.error(`[mac-mcp-server] OAuth state persisted at: ${oauthProvider.statePath} (mode 0600)`);
    console.error(`[mac-mcp-server] Approval password stored in: ${oauthProvider.secretsPath}`);
  } else if (requiredStaticToken) {
    console.error("[mac-mcp-server] Bearer token authentication is ENABLED (MAC_MCP_TOKEN).");
  }

  // Auto-restore saved fixed-domain tunnel (e.g. after Mac reboot) without blocking startup
  if (oauth && process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL !== "1") {
    const customStatePath = process.env.MAC_MCP_OAUTH_STATE_PATH || "";
    const isTempTestState = customStatePath && customStatePath.startsWith(os.tmpdir());
    if (!isTempTestState) {
      restoreSavedTunnelIfNeeded({
        port,
        alreadyServingMcpPort: true,
        onUpdate: (snap) => broadcastCooperationEvent("tunnel_updated", snap),
      }).catch(() => {});
      startTunnelHealthWatchdog({
        port,
        alreadyServingMcpPort: true,
        onUpdate: (snap) => broadcastCooperationEvent("tunnel_updated", snap),
      });
    }
  }
}

async function startCooperationOnly({ port }) {
  const uiPort = Number(process.env.MAC_MCP_LOCAL_PORT || port || 3848);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${uiPort}`}`);
    const pathname = url.pathname;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Accept, X-Cooperation-Token",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      });
      res.end();
      return;
    }

    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        server: "gemini-cooperation",
        version: "1.5.1",
        role: "cooperation-only",
        platform: process.platform,
        arch: process.arch,
        localUiPort: uiPort,
      });
      return;
    }

    if (pathname === "/" && req.method === "GET") {
      res.writeHead(302, { Location: "/cooperation", "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (await handleDashboardRequest(req, res, pathname, url)) {
      return;
    }

    if (await handleCooperationRequest(req, res, pathname, url)) {
      return;
    }

    sendJson(res, 404, { error: "Not found (running in --cooperation-only mode)" });
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 300_000;
  server.maxRequestsPerSocket = 0;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(uiPort, "127.0.0.1", () => resolve());
  });

  console.error(`[gemini-cooperation] Cooperation-only mode listening on http://127.0.0.1:${uiPort}/cooperation`);

  // If the user previously enabled a fixed-domain tunnel (ngrok fixed domain or custom reverse proxy),
  // automatically restore :3847 OAuth MCP + tunnel after Mac reboot so Gemini never loses connection.
  if (process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL !== "1") {
    const mcpPort = Number(process.env.MAC_MCP_PORT || 3847);
    restoreSavedTunnelIfNeeded({
      port: mcpPort,
      alreadyServingMcpPort: false,
      onUpdate: (snap) => broadcastCooperationEvent("tunnel_updated", snap),
    }).catch(() => {});
    startTunnelHealthWatchdog({
      port: mcpPort,
      alreadyServingMcpPort: false,
      onUpdate: (snap) => broadcastCooperationEvent("tunnel_updated", snap),
    });
  }
}

const config = parseArgs(process.argv.slice(2));
if (config.doctor) {
  runDoctorCheck({ probeTunnel: true })
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exit(0);
    })
    .catch((err) => {
      console.error("[mac-mcp-server] Doctor check failed:", err);
      process.exit(1);
    });
} else if (config.cooperationOnly) {
  startCooperationOnly({ port: config.localPort || (config.port === 3847 ? 3848 : config.port) }).catch((err) => {
    console.error("[gemini-cooperation] Fatal cooperation-only error:", err);
    process.exit(1);
  });
} else if (config.http) {
  startHttp(config).catch((err) => {
    console.error("[mac-mcp-server] Fatal HTTP error:", err);
    process.exit(1);
  });
} else {
  startStdio().catch((err) => {
    console.error("[mac-mcp-server] Fatal stdio error:", err);
    process.exit(1);
  });
}
