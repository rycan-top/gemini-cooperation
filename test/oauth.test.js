import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");
const binPath = path.join(projectDir, "bin", "mac-mcp-server");

// Free ephemeral port: fixed ports collide when suites run in parallel.
const port = await new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once("error", reject);
  srv.listen(0, "127.0.0.1", () => {
    const { port: freePort } = srv.address();
    srv.close(() => resolve(freePort));
  });
});
const testPassword = "test-secret-pass-2026";
const tmpStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-oauth-test-"));

const child = spawn("bash", [binPath, "--oauth", "--port", String(port)], {
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    // Pin full: default profile is coding; this test asserts the
    // complete tool surface (e.g. list_running_apps) over OAuth.
    MAC_MCP_TOOL_PROFILE: "all",
    MAC_MCP_APPROVAL_PASSWORD: testPassword,
    MAC_MCP_OAUTH_STATE_PATH: path.join(tmpStateDir, "oauth-state.json"),
    MAC_MCP_SECRETS_PATH: path.join(tmpStateDir, "secrets.json"),
  },
});

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("OAuth server startup timeout")), 5000);
    child.stderr.on("data", (d) => {
      if (d.toString().includes("OAuth 2.1 + PKCE + Dynamic Registration ENABLED")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited early with code ${code}`));
    });
  });

  const base = `http://127.0.0.1:${port}`;
  const fwdHeaders = {
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": "demo-mac.trycloudflare.com",
  };

  // 1. Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata
  const unauthRes = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...fwdHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(unauthRes.status, 401);
  const wwwAuth = unauthRes.headers.get("www-authenticate") || "";
  assert.ok(
    wwwAuth.includes('resource_metadata="https://demo-mac.trycloudflare.com/.well-known/oauth-protected-resource"'),
    `Unexpected WWW-Authenticate: ${wwwAuth}`,
  );

  // 2. Discovery endpoints (RFC 9728 + RFC 8414)
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`, { headers: fwdHeaders })).json();
  assert.equal(prm.resource, "https://demo-mac.trycloudflare.com/mcp");
  assert.deepEqual(prm.authorization_servers, ["https://demo-mac.trycloudflare.com"]);

  const asMeta = await (await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: fwdHeaders })).json();
  assert.equal(asMeta.issuer, "https://demo-mac.trycloudflare.com");
  assert.equal(asMeta.registration_endpoint, "https://demo-mac.trycloudflare.com/oauth/register");
  assert.equal(asMeta.authorization_endpoint, "https://demo-mac.trycloudflare.com/oauth/authorize");
  assert.equal(asMeta.token_endpoint, "https://demo-mac.trycloudflare.com/oauth/token");

  // 3. Dynamic Client Registration (RFC 7591)
  const redirectUri = "https://oauth-redirect.googleusercontent.com/r/gemini-spark";
  const regRes = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Spark Test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(regRes.status, 201);
  const regJson = await regRes.json();
  assert.ok(regJson.client_id);

  // 4. PKCE authorize GET consent page
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const state = "state-xyz-123";

  const authQuery = new URLSearchParams({
    response_type: "code",
    client_id: regJson.client_id,
    redirect_uri: redirectUri,
    state,
    scope: "mcp:tools",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  const consentPageRes = await fetch(`${base}/oauth/authorize?${authQuery}`);
  assert.equal(consentPageRes.status, 200);
  const html = await consentPageRes.text();
  assert.ok(html.includes("Gemini Spark Test"));

  // 5. Wrong password rejected (401)
  const badForm = new URLSearchParams(authQuery);
  badForm.set("decision", "approve");
  badForm.set("approval_password", "wrong-password");
  const badApprove = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: badForm,
    redirect: "manual",
  });
  assert.equal(badApprove.status, 401);

  // 6. Correct password redirects with code + state
  const goodForm = new URLSearchParams(authQuery);
  goodForm.set("decision", "approve");
  goodForm.set("approval_password", testPassword);
  const goodApprove = await fetch(`${base}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: goodForm,
    redirect: "manual",
  });
  assert.equal(goodApprove.status, 302);
  const loc = new URL(goodApprove.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, redirectUri);
  assert.equal(loc.searchParams.get("state"), state);
  const authCode = loc.searchParams.get("code");
  assert.ok(authCode);

  // 7. Token exchange with PKCE verifier
  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: redirectUri,
      client_id: regJson.client_id,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokenJson = await tokenRes.json();
  assert.ok(tokenJson.access_token);
  assert.ok(tokenJson.refresh_token);

  // 8. Authenticated /mcp call succeeds!
  const mcpRes = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tokenJson.access_token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpBody = await mcpRes.text();
  assert.ok(mcpBody.includes("list_running_apps") && mcpBody.includes("write_file"));

  // 9. Refresh token works
  const refreshRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokenJson.refresh_token,
      client_id: regJson.client_id,
    }),
  });
  assert.equal(refreshRes.status, 200);
  const refreshJson = await refreshRes.json();
  assert.ok(refreshJson.access_token && refreshJson.access_token !== tokenJson.access_token);

  // 10. Multi-instance DCR refresh (same client_name + same redirect_uri, like Google OpenAuth) succeeds
  const reg2Res = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Spark Test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "client_secret_post",
    }),
  });
  assert.equal(reg2Res.status, 201);
  const reg2Json = await reg2Res.json();
  const crossRefreshRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshJson.refresh_token,
      client_id: reg2Json.client_id,
      client_secret: reg2Json.client_secret,
    }),
  });
  assert.equal(crossRefreshRes.status, 200);

  // 11. Unrelated client with different redirect_uri is STILL rejected (400)
  const regOtherRes = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini Spark Test",
      redirect_uris: ["https://evil.example.com/cb"],
      token_endpoint_auth_method: "none",
    }),
  });
  const regOtherJson = await regOtherRes.json();
  const badCrossRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshJson.refresh_token,
      client_id: regOtherJson.client_id,
    }),
  });
  assert.equal(badCrossRes.status, 400);

  console.log("ALL OAUTH 2.1 + PKCE + MCP TESTS PASSED!");
} finally {
  child.kill("SIGTERM");
  await fs.rm(tmpStateDir, { recursive: true, force: true });
}
