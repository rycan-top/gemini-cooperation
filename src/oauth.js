import { homeDir } from "./platform.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEffectiveServerName } from "./control.js";
import { getSavedCustomPublicOrigin } from "./tunnel.js";

export const DEFAULT_OAUTH_STATE_PATH = path.join(homeDir(), ".gemini", "mac-mcp-oauth-state.json");
const DEFAULT_STATE_PATH = DEFAULT_OAUTH_STATE_PATH;
const DEFAULT_SECRETS_PATH = path.join(homeDir(), ".gemini", "mac-mcp-secrets.json");
const ACCESS_TOKEN_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const REFRESH_TOKEN_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365 days (sliding on every refresh)

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonSecure(filePath, data) {
  ensureDir(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sha256Base64Url(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("base64url");
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function ensureSecureMode(filePath) {
  try {
    const st = fs.statSync(filePath);
    if ((st.mode & 0o777) !== 0o600) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // ignore if missing or unsupported filesystem
  }
}

export function getOAuthPersistenceStatus(
  statePath = process.env.MAC_MCP_OAUTH_STATE_PATH || DEFAULT_STATE_PATH,
) {
  const exists = fs.existsSync(statePath);
  let mode = null;
  let secureMode = false;
  if (exists) {
    try {
      const m = fs.statSync(statePath).mode & 0o777;
      mode = `0${m.toString(8)}`;
      secureMode = process.platform === "win32" || (m & 0o077) === 0;
    } catch {
      // ignore
    }
  }
  const raw = exists ? readJsonSafe(statePath, null) : null;
  const now = Date.now();
  const clients = raw?.clients && typeof raw.clients === "object" ? Object.keys(raw.clients).length : 0;
  const activeAccess =
    raw?.accessTokens && typeof raw.accessTokens === "object"
      ? Object.values(raw.accessTokens).filter((v) => !v?.expiresAt || v.expiresAt > now).length
      : 0;
  const activeRefresh =
    raw?.refreshTokens && typeof raw.refreshTokens === "object"
      ? Object.values(raw.refreshTokens).filter((v) => !v?.expiresAt || v.expiresAt > now).length
      : 0;
  return {
    path: statePath,
    exists,
    mode,
    secure_mode: secureMode,
    has_signing_key: Boolean(typeof raw?.signingKey === "string" && raw.signingKey.length >= 32),
    client_count: clients,
    active_access_tokens: activeAccess,
    active_refresh_tokens: activeRefresh,
  };
}

/**
 * Ensure a persistent approval password exists for the OAuth consent page.
 */
export function ensureApprovalPassword(secretsPath = DEFAULT_SECRETS_PATH) {
  if (process.env.MAC_MCP_APPROVAL_PASSWORD?.trim()) {
    return {
      password: process.env.MAC_MCP_APPROVAL_PASSWORD.trim(),
      secretsPath,
      generated: false,
    };
  }

  const existing = readJsonSafe(secretsPath, null);
  if (existing?.approvalPassword && typeof existing.approvalPassword === "string") {
    ensureSecureMode(secretsPath);
    return {
      password: existing.approvalPassword,
      secretsPath,
      generated: false,
    };
  }

  const password = crypto.randomBytes(12).toString("base64url");
  writeJsonSecure(secretsPath, {
    approvalPassword: password,
    createdAt: new Date().toISOString(),
  });
  return { password, secretsPath, generated: true };
}

function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase();
  if (!h) return true;
  if (h.startsWith("[::1]")) return true;
  const bare = h.replace(/:\d+$/, "");
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1" || bare === "0.0.0.0";
}

/**
 * Determine the public HTTPS origin seen by the remote client (e.g. Gemini Spark).
 */
export function getPublicOrigin(req, fallbackHost, fallbackPort) {
  const configured = process.env.MAC_MCP_PUBLIC_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  const forwardedProto = (req.headers["x-forwarded-proto"] || "").toString().split(",")[0].trim();
  const forwardedHost = (req.headers["x-forwarded-host"] || "").toString().split(",")[0].trim();
  if (forwardedHost) {
    const proto = forwardedProto || (isLoopbackHost(forwardedHost) ? "http" : "https");
    return `${proto}://${forwardedHost}`;
  }
  const savedCustom = getSavedCustomPublicOrigin();
  if (savedCustom) {
    return savedCustom;
  }
  const host = req.headers.host || `${fallbackHost}:${fallbackPort}`;
  const proto =
    forwardedProto ||
    (host.includes("trycloudflare.com") || host.includes("ngrok") || host.includes(".ts.net") || !isLoopbackHost(host)
      ? "https"
      : "http");
  return `${proto}://${host}`;
}

export class OAuth21Provider {
  constructor(options = {}) {
    this.statePath = options.statePath || process.env.MAC_MCP_OAUTH_STATE_PATH || DEFAULT_STATE_PATH;
    this.secretsPath = options.secretsPath || process.env.MAC_MCP_SECRETS_PATH || DEFAULT_SECRETS_PATH;
    const { password } = ensureApprovalPassword(this.secretsPath);
    this.approvalPassword = options.approvalPassword || password;
    this.authCodes = new Map();
    this._stateMtimeMs = 0;
    this.state = this._loadState();
    // Persist initial state (including stable signingKey) and guarantee 0600 permissions immediately
    if (!fs.existsSync(this.statePath) || this._needsInitialSave) {
      this._saveState();
      this._needsInitialSave = false;
    } else {
      ensureSecureMode(this.statePath);
    }
  }

  _loadState() {
    const raw = readJsonSafe(this.statePath, null);
    try {
      this._stateMtimeMs = fs.statSync(this.statePath).mtimeMs;
    } catch {
      this._stateMtimeMs = 0;
    }
    const existingKey = typeof raw?.signingKey === "string" && raw.signingKey.length >= 32 ? raw.signingKey : "";
    if (!existingKey) {
      this._needsInitialSave = true;
    }
    return {
      signingKey: existingKey || randomToken(32),
      clients: raw?.clients && typeof raw.clients === "object" ? raw.clients : {},
      accessTokens: raw?.accessTokens && typeof raw.accessTokens === "object" ? raw.accessTokens : {},
      refreshTokens: raw?.refreshTokens && typeof raw.refreshTokens === "object" ? raw.refreshTokens : {},
    };
  }

  _reloadStateIfChanged() {
    try {
      const mtimeMs = fs.statSync(this.statePath).mtimeMs;
      if (mtimeMs > this._stateMtimeMs) {
        this.state = this._loadState();
        return true;
      }
    } catch {
      // file not present
    }
    return false;
  }

  _saveState() {
    this._pruneExpiredTokens();
    writeJsonSecure(this.statePath, this.state);
    try {
      this._stateMtimeMs = fs.statSync(this.statePath).mtimeMs;
    } catch {
      // ignore
    }
  }

  _pruneExpiredTokens() {
    const now = Date.now();
    for (const [tok, info] of Object.entries(this.state.accessTokens)) {
      if (info.expiresAt && info.expiresAt < now) delete this.state.accessTokens[tok];
    }
    for (const [tok, info] of Object.entries(this.state.refreshTokens)) {
      if (info.expiresAt && info.expiresAt < now) delete this.state.refreshTokens[tok];
    }
    for (const [code, info] of this.authCodes.entries()) {
      if (info.expiresAt < now) this.authCodes.delete(code);
    }
  }

  getProtectedResourceMetadata(origin) {
    return {
      resource: `${origin}/mcp`,
      resource_name: getEffectiveServerName(),
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools"],
    };
  }

  getAuthorizationServerMetadata(origin) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools"],
    };
  }

  registerClient(body) {
    if (!body || typeof body !== "object") {
      return { status: 400, json: { error: "invalid_client_metadata", error_description: "Expected JSON object" } };
    }
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    if (redirectUris.length === 0) {
      return {
        status: 400,
        json: { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array" },
      };
    }

    for (const uri of redirectUris) {
      try {
        const u = new URL(uri);
        if (!["https:", "http:"].includes(u.protocol)) {
          throw new Error("Unsupported protocol");
        }
      } catch {
        return {
          status: 400,
          json: { error: "invalid_redirect_uri", error_description: `Invalid redirect_uri: ${uri}` },
        };
      }
    }

    const authMethod = body.token_endpoint_auth_method || "none";
    const clientId = `mcp_client_${randomToken(16)}`;
    const needsSecret = authMethod === "client_secret_post" || authMethod === "client_secret_basic";
    const clientSecret = needsSecret ? `mcp_secret_${randomToken(24)}` : undefined;
    const issuedAt = Math.floor(Date.now() / 1000);

    const record = {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: issuedAt,
      client_name: body.client_name || "MCP Client",
      redirect_uris: redirectUris,
      grant_types: Array.isArray(body.grant_types) && body.grant_types.length
        ? body.grant_types
        : ["authorization_code", "refresh_token"],
      response_types: Array.isArray(body.response_types) && body.response_types.length
        ? body.response_types
        : ["code"],
      token_endpoint_auth_method: authMethod,
      scope: body.scope || "mcp:tools",
    };

    this.state.clients[clientId] = record;
    this._saveState();

    return { status: 201, json: record };
  }

  validateAuthorizeParams(params) {
    const responseType = params.get("response_type");
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri");
    const state = params.get("state") || "";
    const scope = params.get("scope") || "mcp:tools";
    const codeChallenge = params.get("code_challenge") || "";
    const codeChallengeMethod = params.get("code_challenge_method") || "";
    const resource = params.get("resource") || "";

    if (responseType !== "code") {
      return { error: "unsupported_response_type", description: "response_type must be 'code'" };
    }
    let client = clientId ? this.state.clients[clientId] : null;
    if (!client && clientId && this._reloadStateIfChanged()) {
      client = this.state.clients[clientId] || null;
    }
    if (!client) {
      return { error: "invalid_client", description: "Unknown client_id. Register via /oauth/register first." };
    }
    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      return { error: "invalid_request", description: "redirect_uri is missing or does not match registered URIs." };
    }
    if (codeChallenge && codeChallengeMethod && codeChallengeMethod !== "S256") {
      return { error: "invalid_request", description: "Only PKCE code_challenge_method=S256 is supported." };
    }

    return {
      ok: true,
      client,
      clientId,
      redirectUri,
      state,
      scope,
      codeChallenge,
      codeChallengeMethod: codeChallenge ? (codeChallengeMethod || "S256") : "",
      resource,
    };
  }

  renderConsentHtml(parsed, errorMessage = "") {
    let redirectHost = parsed.redirectUri;
    try {
      redirectHost = new URL(parsed.redirectUri).host;
    } catch {
      // keep raw
    }

    const allowedDirs = process.env.MAC_MCP_ALLOWED_DIRS || homeDir();

    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权接入本机 Mac MCP</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #141416;
      --card: rgba(34, 34, 38, 0.84);
      --surface: rgba(48, 48, 52, 0.65);
      --hairline: rgba(255, 255, 255, 0.1);
      --text: #f5f5f7;
      --secondary: rgba(235, 235, 245, 0.64);
      --accent: #0a84ff;
      --red: #ff453a;
      --red-soft: rgba(255, 69, 58, 0.15);
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f5f5f7;
        --card: rgba(255, 255, 255, 0.9);
        --surface: rgba(0, 0, 0, 0.04);
        --hairline: rgba(0, 0, 0, 0.09);
        --text: #1d1d1f;
        --secondary: rgba(60, 60, 67, 0.68);
        --accent: #007aff;
        --red: #d70015;
        --red-soft: rgba(255, 59, 48, 0.12);
      }
    }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", sans-serif;
      -webkit-font-smoothing: antialiased;
      background: var(--bg);
      color: var(--text);
      display: flex;
      min-height: 100vh;
      align-items: center;
      justify-content: center;
      margin: 0;
      padding: 20px;
    }
    .card {
      background: var(--card);
      backdrop-filter: saturate(180%) blur(24px);
      -webkit-backdrop-filter: saturate(180%) blur(24px);
      border: 1px solid var(--hairline);
      border-radius: 18px;
      max-width: 440px;
      width: 100%;
      padding: 28px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.35), inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
    }
    h1 { font-size: 19px; font-weight: 600; letter-spacing: -0.02em; margin: 0 0 8px; }
    p { font-size: 13.5px; line-height: 1.55; color: var(--secondary); margin: 0 0 18px; }
    .meta {
      background: var(--surface);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: 12px 14px;
      font-size: 12.5px;
      margin-bottom: 18px;
    }
    .meta div { margin: 5px 0; word-break: break-all; }
    .label { color: var(--secondary); }
    .err {
      background: var(--red-soft);
      border: 1px solid rgba(255, 69, 58, 0.45);
      color: var(--red);
      padding: 10px 12px;
      border-radius: 10px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    label { display: block; font-size: 12.5px; font-weight: 600; margin-bottom: 6px; }
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--hairline);
      background: var(--surface);
      color: var(--text);
      font-size: 14px;
      margin-bottom: 18px;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    input[type="password"]:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3.5px rgba(10, 132, 255, 0.32);
    }
    .actions { display: flex; gap: 10px; }
    button {
      flex: 1;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid transparent;
      font-size: 13.5px;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
      transition: opacity 0.15s ease, transform 0.1s ease;
    }
    button:active { transform: scale(0.98); }
    .approve { background: var(--accent); color: #fff; box-shadow: 0 2px 10px rgba(10, 132, 255, 0.32); }
    .approve:hover { opacity: 0.92; }
    .deny { background: var(--surface); border-color: var(--hairline); color: var(--text); }
    .deny:hover { opacity: 0.85; }
  </style>
</head>
<body>
  <div class="card">
    <h1>授权访问本机 Mac MCP</h1>
    <p>客户端请求连接到你 Mac 上的 <strong>${escapeHtml(getEffectiveServerName())}</strong>（读写代码/配置、执行终端命令及控制 macOS 应用）。请输入你本机生成的审批密码以确认授权。</p>
    <div class="meta">
      <div><span class="label">客户端名称：</span>${escapeHtml(parsed.client.client_name)}</div>
      <div><span class="label">回调域名：</span>${escapeHtml(redirectHost)}</div>
      <div><span class="label">允许访问目录：</span>${escapeHtml(allowedDirs)}</div>
      <div><span class="label">本机主机名：</span>${escapeHtml(os.hostname())}</div>
    </div>
    ${errorMessage ? `<div class="err">${escapeHtml(errorMessage)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${escapeHtml(parsed.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(parsed.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(parsed.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(parsed.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(parsed.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(parsed.codeChallengeMethod)}" />
      <input type="hidden" name="resource" value="${escapeHtml(parsed.resource)}" />
      <label for="approval_password">本机审批密码</label>
      <input id="approval_password" name="approval_password" type="password" autocomplete="current-password" autofocus required />
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">确认授权</button>
      </div>
    </form>
  </div>
</body>
</html>`;
  }

  handleConsentPost(params) {
    const parsed = this.validateAuthorizeParams(params);
    if (!parsed.ok) {
      return { status: 400, html: `<p>${escapeHtml(parsed.description)}</p>` };
    }

    const decision = params.get("decision");
    const redirectUrl = new URL(parsed.redirectUri);

    if (decision === "deny") {
      redirectUrl.searchParams.set("error", "access_denied");
      redirectUrl.searchParams.set("error_description", "User denied authorization");
      if (parsed.state) redirectUrl.searchParams.set("state", parsed.state);
      return { status: 302, location: redirectUrl.toString() };
    }

    const suppliedPassword = (params.get("approval_password") || "").trim();
    if (!timingSafeStringEqual(suppliedPassword, this.approvalPassword)) {
      return {
        status: 401,
        html: this.renderConsentHtml(parsed, "审批密码不正确，请核对后重试。"),
      };
    }

    const code = `mcp_code_${randomToken(24)}`;
    this.authCodes.set(code, {
      clientId: parsed.clientId,
      redirectUri: parsed.redirectUri,
      scope: parsed.scope,
      codeChallenge: parsed.codeChallenge,
      codeChallengeMethod: parsed.codeChallengeMethod,
      resource: parsed.resource,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    redirectUrl.searchParams.set("code", code);
    if (parsed.state) redirectUrl.searchParams.set("state", parsed.state);
    return { status: 302, location: redirectUrl.toString() };
  }

  _authenticateTokenClient(req, params) {
    let clientId = params.get("client_id") || "";
    let clientSecret = params.get("client_secret") || "";

    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Basic ")) {
      try {
        const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
        const idx = decoded.indexOf(":");
        if (idx !== -1) {
          clientId = decodeURIComponent(decoded.slice(0, idx));
          clientSecret = decodeURIComponent(decoded.slice(idx + 1));
        }
      } catch {
        return { error: "invalid_client", error_description: "Malformed Basic Authorization header" };
      }
    }

    let client = clientId ? this.state.clients[clientId] : null;
    if (!client && clientId && this._reloadStateIfChanged()) {
      client = this.state.clients[clientId] || null;
    }
    if (!client) {
      return { error: "invalid_client", error_description: "Unknown client_id" };
    }
    if (client.client_secret) {
      if (!clientSecret || !timingSafeStringEqual(clientSecret, client.client_secret)) {
        return { error: "invalid_client", error_description: "Invalid client_secret" };
      }
    }
    return { ok: true, client };
  }

  _clientsEquivalent(clientA, clientB) {
    if (!clientA || !clientB) return false;
    if (clientA.client_id === clientB.client_id) return true;
    if (!clientA.client_name || clientA.client_name !== clientB.client_name) return false;
    const setB = new Set(clientB.redirect_uris || []);
    return (clientA.redirect_uris || []).some((uri) => setB.has(uri));
  }

  handleTokenRequest(req, params) {
    this._pruneExpiredTokens();
    const grantType = params.get("grant_type");

    if (grantType === "authorization_code") {
      const code = params.get("code") || "";
      const redirectUri = params.get("redirect_uri") || "";
      const codeVerifier = params.get("code_verifier") || "";

      const record = this.authCodes.get(code);
      if (!record) {
        return { status: 400, json: { error: "invalid_grant", error_description: "Invalid or expired authorization code" } };
      }
      // Single-use code
      this.authCodes.delete(code);

      if (record.expiresAt < Date.now()) {
        return { status: 400, json: { error: "invalid_grant", error_description: "Authorization code expired" } };
      }

      // If client_id omitted in body/header, fall back to code's clientId only when client has no secret
      const effectiveParams = new URLSearchParams(params);
      if (!effectiveParams.get("client_id") && !(req.headers.authorization || "").startsWith("Basic ")) {
        effectiveParams.set("client_id", record.clientId);
      }
      const clientAuth = this._authenticateTokenClient(req, effectiveParams);
      if (!clientAuth.ok) {
        return { status: 401, json: clientAuth };
      }
      if (clientAuth.client.client_id !== record.clientId) {
        return { status: 400, json: { error: "invalid_grant", error_description: "client_id mismatch" } };
      }
      if (redirectUri && redirectUri !== record.redirectUri) {
        return { status: 400, json: { error: "invalid_grant", error_description: "redirect_uri mismatch" } };
      }

      if (record.codeChallenge) {
        if (!codeVerifier) {
          return { status: 400, json: { error: "invalid_grant", error_description: "Missing PKCE code_verifier" } };
        }
        const computed = sha256Base64Url(codeVerifier);
        if (!timingSafeStringEqual(computed, record.codeChallenge)) {
          return { status: 400, json: { error: "invalid_grant", error_description: "Invalid PKCE code_verifier" } };
        }
      }

      return this._issueTokenPair(record.clientId, record.scope);
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token") || "";
      let stored = this.state.refreshTokens[refreshToken];
      if (!stored && refreshToken && this._reloadStateIfChanged()) {
        stored = this.state.refreshTokens[refreshToken];
      }
      if (!stored || stored.expiresAt < Date.now()) {
        return { status: 400, json: { error: "invalid_grant", error_description: "Invalid or expired refresh_token" } };
      }

      const effectiveParams = new URLSearchParams(params);
      if (!effectiveParams.get("client_id") && !(req.headers.authorization || "").startsWith("Basic ")) {
        effectiveParams.set("client_id", stored.clientId);
      }
      const clientAuth = this._authenticateTokenClient(req, effectiveParams);
      if (!clientAuth.ok) {
        return { status: 401, json: clientAuth };
      }
      const originalClient = this.state.clients[stored.clientId];
      if (!this._clientsEquivalent(clientAuth.client, originalClient)) {
        return { status: 400, json: { error: "invalid_grant", error_description: "client_id mismatch" } };
      }

      // Preserve the existing refresh_token with a sliding 365-day TTL so clients that do not
      // overwrite refresh_token (or concurrent Google OpenAuth shards) never lose authorization.
      return this._issueTokenPair(clientAuth.client.client_id, stored.scope, {
        existingRefreshToken: refreshToken,
      });
    }

    return {
      status: 400,
      json: { error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` },
    };
  }

  _issueTokenPair(clientId, scope, options = {}) {
    const accessToken = `mcp_at_${randomToken(32)}`;
    const refreshToken = options.existingRefreshToken || `mcp_rt_${randomToken(32)}`;
    const expiresIn = ACCESS_TOKEN_TTL_SEC;
    const now = Date.now();
    const prevRefresh = options.existingRefreshToken
      ? this.state.refreshTokens[options.existingRefreshToken]
      : null;

    this.state.accessTokens[accessToken] = {
      clientId,
      scope: scope || "mcp:tools",
      createdAt: now,
      expiresAt: now + expiresIn * 1000,
    };
    this.state.refreshTokens[refreshToken] = {
      clientId,
      scope: scope || "mcp:tools",
      createdAt: prevRefresh?.createdAt || now,
      lastRefreshedAt: now,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    };
    this._saveState();

    return {
      status: 200,
      json: {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: expiresIn,
        refresh_token: refreshToken,
        scope: scope || "mcp:tools",
      },
    };
  }

  verifyAccessToken(token) {
    if (!token) return null;
    let record = this.state.accessTokens[token];
    if (!record && this._reloadStateIfChanged()) {
      record = this.state.accessTokens[token];
    }
    if (!record) return null;
    if (record.expiresAt && record.expiresAt < Date.now()) {
      delete this.state.accessTokens[token];
      this._saveState();
      return null;
    }
    const client = record.clientId ? this.state.clients[record.clientId] : null;
    return { ...record, client_name: client?.client_name || null };
  }
}
