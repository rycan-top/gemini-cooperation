import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  getSavedCustomPublicOrigin,
  getTunnelStatus,
  normalizeCustomPublicUrl,
  normalizeNgrokDomain,
  restoreSavedTunnelIfNeeded,
  switchTunnel,
} from "../src/tunnel.js";
import { getPublicOrigin } from "../src/oauth.js";
import {
  getPinGateStatus,
  requestPinApproval,
  resolvePinApproval,
  updatePinGateConfig,
} from "../src/pin_gate.js";
import {
  completeResearchJob,
  createResearchJob,
  getResearchJobStatus,
  listResearchJobs,
  pollNextWebBridgeJob,
  resetWebBridgeStateForTest,
} from "../src/research_bridge.js";
import { handleCooperationRequest } from "../src/cooperation/web.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");
const binPath = path.join(projectDir, "bin", "mac-mcp-server");

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mac-mcp-ops-test-"));
process.env.MAC_MCP_DISABLE_NOTIFY = "1";
process.env.MAC_MCP_PIN_STATE_PATH = path.join(tmpDir, "pin-gate.json");
process.env.MAC_MCP_RESEARCH_DIR = path.join(tmpDir, "research-jobs");
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpDir, "cooperation.db");
resetWebBridgeStateForTest();

try {
  // ===== 1. TUNNEL STATUS & CUSTOM DOMAIN NORMALIZATION =====
  const tunnelStatus = await getTunnelStatus();
  assert.equal(tunnelStatus.ok, true);
  assert.ok(["ngrok", "cloudflare", "tailscale", "custom", "off"].includes(tunnelStatus.active_provider));
  assert.ok(
    tunnelStatus.providers.ngrok &&
      tunnelStatus.providers.cloudflare &&
      tunnelStatus.providers.tailscale &&
      tunnelStatus.providers.custom,
  );
  assert.ok(tunnelStatus.local_mcp && typeof tunnelStatus.local_mcp.healthy === "boolean");
  assert.ok(
    tunnelStatus.tunnel_layer &&
      ["connected", "connecting", "disconnected", "unknown", "off"].includes(tunnelStatus.tunnel_layer.state),
  );
  assert.ok(tunnelStatus.connectivity && typeof tunnelStatus.connectivity.status === "string");
  assert.equal(tunnelStatus.tunnel_layer.probed, false);

  // 1a. Domain normalization helpers
  assert.equal(normalizeNgrokDomain("https://Demo-Host.ngrok-free.dev/mcp"), "demo-host.ngrok-free.dev");
  assert.equal(normalizeNgrokDomain(""), "");
  assert.throws(() => normalizeNgrokDomain("bad host name"), /无效的 ngrok 域名/);

  assert.equal(normalizeCustomPublicUrl("mcp.example.com/mcp"), "https://mcp.example.com");
  assert.equal(normalizeCustomPublicUrl("https://mcp.example.com/"), "https://mcp.example.com");
  assert.equal(normalizeCustomPublicUrl(""), "");
  assert.throws(() => normalizeCustomPublicUrl("ftp://mcp.example.com"), /仅支持 https:\/\/ 或 http:\/\//);

  // 1b. Saved custom public origin integrates with getPublicOrigin()
  const prevRunDir = process.env.MAC_MCP_RUN_DIR;
  const prevPublicUrl = process.env.MAC_MCP_PUBLIC_URL;
  try {
    delete process.env.MAC_MCP_PUBLIC_URL;
    process.env.MAC_MCP_RUN_DIR = path.join(tmpDir, "run");
    await fsp.mkdir(process.env.MAC_MCP_RUN_DIR, { recursive: true });
    await fsp.writeFile(
      path.join(process.env.MAC_MCP_RUN_DIR, "tunnel-state.json"),
      JSON.stringify({
        active_provider: "custom",
        custom_public_url: "https://mcp.user-domain.com",
        ngrok_domain: "my-box.ngrok-free.dev",
      }),
      "utf8",
    );
    assert.equal(getSavedCustomPublicOrigin(), "https://mcp.user-domain.com");
    assert.equal(
      getPublicOrigin({ headers: { host: "127.0.0.1:3847" } }, "127.0.0.1", 3847),
      "https://mcp.user-domain.com",
    );
    // Explicit X-Forwarded-Host still takes precedence over saved custom domain
    assert.equal(
      getPublicOrigin({ headers: { "x-forwarded-host": "proxy.example.org" } }, "127.0.0.1", 3847),
      "https://proxy.example.org",
    );
    const customStatus = await getTunnelStatus();
    assert.equal(customStatus.ngrok_domain, "my-box.ngrok-free.dev");
    assert.equal(customStatus.custom_public_url, "https://mcp.user-domain.com");
    assert.equal(customStatus.providers.custom.mcp_url, "https://mcp.user-domain.com/mcp");

    // 1b-2. Active public health probe distinguishes live vs unreachable custom tunnel
    const mockServer = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "mock-mcp" }));
    });
    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockServer.address().port;
    const mockOrigin = ["http:", "", `127.0.0.1:${mockPort}`].join("/");
    try {
      await switchTunnel({ provider: "custom", customPublicUrl: mockOrigin, waitForReady: false });
      const probed = await getTunnelStatus({ port: mockPort, probePublic: true, forceProbe: true });
      assert.equal(probed.local_mcp.healthy, true);
      assert.equal(probed.tunnel_layer.probed, true);
      assert.equal(probed.tunnel_layer.probe_ok, true);
      assert.equal(probed.tunnel_layer.state, "connected");
      assert.equal(probed.connectivity.status, "ready");
    } finally {
      await new Promise((resolve) => mockServer.close(resolve));
    }

    // 1c. Millisecond-level switch between custom and off (no bash forks)
    const tSwitch0 = Date.now();
    const swCustom = await switchTunnel({ provider: "custom", customPublicUrl: "https://fast.example.com", waitForReady: false });
    const swOff = await switchTunnel({ provider: "off", waitForReady: false });
    const swElapsed = Date.now() - tSwitch0;
    assert.equal(swCustom.active_provider, "custom");
    assert.equal(swCustom.mcp_url, "https://fast.example.com/mcp");
    assert.equal(swOff.active_provider, "off");
    assert.equal(swOff.mcp_url, "");
    assert.ok(swElapsed < 250, `custom<->off switch should be ms-level (<250ms), took ${swElapsed}ms`);
    assert.ok(swCustom.oauth_persistence && typeof swCustom.oauth_persistence.path === "string");

    // 1d. restoreSavedTunnelIfNeeded skips cleanly when active_provider is off or disabled by env
    const rOff = await restoreSavedTunnelIfNeeded({ alreadyServingMcpPort: true });
    assert.equal(rOff.restored, false);
    process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL = "1";
    const rDisabled = await restoreSavedTunnelIfNeeded({ alreadyServingMcpPort: true });
    assert.equal(rDisabled.skipped, true);
    delete process.env.MAC_MCP_NO_AUTO_RESTORE_TUNNEL;
  } finally {
    if (prevRunDir === undefined) delete process.env.MAC_MCP_RUN_DIR;
    else process.env.MAC_MCP_RUN_DIR = prevRunDir;
    if (prevPublicUrl === undefined) delete process.env.MAC_MCP_PUBLIC_URL;
    else process.env.MAC_MCP_PUBLIC_URL = prevPublicUrl;
  }

  // ===== 2. LOCAL PIN AUTHORIZATION GATE =====
  updatePinGateConfig({ enabled: true, ttl_minutes: 30, lock_now: true });
  const initialPin = getPinGateStatus();
  assert.equal(initialPin.enabled, true);
  assert.equal(initialPin.unlocked, false);

  // 2a. Start a mutating tool approval, reject wrong PIN, then approve with exact 6-digit PIN
  const pendingPromise = requestPinApproval({
    tool: "edit_file",
    args: { path: "/tmp/demo.js", old_text: "a", new_text: "b" },
    timeoutMs: 8000,
  });

  // Wait a tick for pending map registration
  await new Promise((r) => setTimeout(r, 20));
  const during = getPinGateStatus();
  assert.equal(during.pending.length, 1);
  const req = during.pending[0];
  assert.match(req.pin, /^\d{6}$/);

  const wrong = resolvePinApproval({ id: req.id, pin: "000000", action: "allow_window" });
  assert.equal(wrong.ok, false);

  const approved = resolvePinApproval({ id: req.id, pin: req.pin, action: "allow_window" });
  assert.equal(approved.ok, true);
  assert.equal(approved.status.unlocked, true);

  const outcome = await pendingPromise;
  assert.equal(outcome.allowed, true);
  assert.equal(outcome.reason, "allow_window");

  // 2b. Subsequent call within window passes immediately without prompting
  const fastPass = await requestPinApproval({ tool: "write_file", args: { path: "/tmp/a.txt" } });
  assert.equal(fastPass.allowed, true);
  assert.equal(fastPass.reason, "unlocked_window");

  // 2c. Re-lock and verify deny path
  updatePinGateConfig({ lock_now: true });
  const denyPromise = requestPinApproval({ tool: "run_shell", args: { command: "echo hi" }, timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  const req2 = getPinGateStatus().pending[0];
  const denied = resolvePinApproval({ id: req2.id, action: "deny" });
  assert.equal(denied.ok, true);
  const denyOutcome = await denyPromise;
  assert.equal(denyOutcome.allowed, false);
  assert.equal(denyOutcome.reason, "pin_approval_denied");

  // Disable PIN gate for remaining tests
  updatePinGateConfig({ enabled: false });

  // ===== 3. DUAL-TARGET REVERSE RESEARCH BRIDGE (GEMINI.APP + GEMINI WEB) =====
  const sampleRepo = path.join(tmpDir, "repo");
  await fsp.mkdir(sampleRepo, { recursive: true });
  const sampleSrc = path.join(sampleRepo, "app.js");
  const sampleImg = path.join(sampleRepo, "mockup.png");
  const sampleOut = path.join(sampleRepo, "RESEARCH_NOTE.md");
  await fsp.writeFile(sampleSrc, "export function hello() { return 'world'; }\n", "utf8");
  // Minimal 1x1 PNG header bytes
  await fsp.writeFile(
    sampleImg,
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
  );

  // 3a. Sensitive path shield enforced on bundled files
  await assert.rejects(
    () => createResearchJob({ prompt: "read ssh", files: ["~/.ssh/id_rsa"] }),
    /sensitive path shield/i,
  );

  // 3b. Gemini.app mode (auto when Web Bridge offline) + RESEARCH_NOTE.md auto-completion watcher
  const appJobRes = await createResearchJob({
    prompt: "Analyze app.js and mockup.png",
    title: "App Research Test",
    files: [sampleSrc],
    images: [sampleImg],
    target: "auto",
    workspace_dir: sampleRepo,
    output_file: sampleOut,
  });
  assert.equal(appJobRes.ok, true);
  assert.equal(appJobRes.job.target, "gemini_app");
  assert.equal(appJobRes.job.status, "queued_for_app");
  assert.equal(appJobRes.job.attachment_count, 1);

  // Simulate Gemini.app writing RESEARCH_NOTE.md after job creation
  await new Promise((r) => setTimeout(r, 30));
  await fsp.writeFile(
    sampleOut,
    `<!-- research_job_id: ${appJobRes.job.id} -->\n\n# Findings\nEverything looks clean.\n`,
    "utf8",
  );
  const watchedStatus = getResearchJobStatus(appJobRes.job.id);
  assert.equal(watchedStatus.ok, true);
  assert.equal(watchedStatus.job.status, "completed");
  assert.equal(watchedStatus.job.result_source, "output_file_watch");
  assert.ok(watchedStatus.job.result_markdown.includes("Everything looks clean"));

  // 3c. Gemini Web mode (Chrome Extension heartbeat online -> auto routes to gemini_web -> poll claims -> complete writes output)
  const pollEmpty = pollNextWebBridgeJob({ tab_url: "https://gemini.google.com/app", extension_version: "1.0.0" });
  assert.equal(pollEmpty.ok, true);
  assert.equal(pollEmpty.job, null);
  assert.equal(pollEmpty.web_bridge.online, true);

  const webOut = path.join(sampleRepo, "WEB_RESEARCH.md");
  const webJobRes = await createResearchJob({
    prompt: "Deep visual review of mockup.png",
    files: [sampleSrc],
    images: [sampleImg],
    target: "auto",
    workspace_dir: sampleRepo,
    output_file: webOut,
  });
  assert.equal(webJobRes.job.target, "gemini_web");
  assert.equal(webJobRes.job.status, "queued_for_web");

  const claimed = pollNextWebBridgeJob({ tab_url: "https://gemini.google.com/app", extension_version: "1.0.0" });
  assert.equal(claimed.job.id, webJobRes.job.id);
  assert.equal(claimed.job.attachments.length, 1);
  assert.ok(claimed.job.full_prompt.includes("export function hello"));

  const done = await completeResearchJob(webJobRes.job.id, {
    result_markdown: "## Vision Report\nLooks crisp.",
    source: "gemini_web_bridge",
  });
  assert.equal(done.ok, true);
  assert.equal(done.job.status, "completed");
  const writtenWebOut = await fsp.readFile(webOut, "utf8");
  assert.ok(writtenWebOut.includes("Looks crisp."));

  const listed = listResearchJobs({ limit: 10 });
  assert.ok(listed.jobs.length >= 2);

  // ===== 4. MCP TOOLS EXPOSURE IN all PROFILE (research tools live in all, omitted from lean coding) =====
  const transport = new StdioClientTransport({
    command: binPath,
    args: [],
    env: {
      ...process.env,
      MAC_MCP_TOOL_PROFILE: "all",
      MAC_MCP_PIN_STATE_PATH: path.join(tmpDir, "pin-stdio.json"),
      MAC_MCP_RESEARCH_DIR: path.join(tmpDir, "research-stdio"),
      MAC_MCP_DISABLE_NOTIFY: "1",
    },
  });
  const client = new Client({ name: "ops-test-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("start_gemini_research"), "all should expose start_gemini_research");
    assert.ok(names.includes("get_gemini_research_status"), "all should expose get_gemini_research_status");
    assert.ok(names.includes("list_gemini_research_jobs"), "all should expose list_gemini_research_jobs");
  } finally {
    await client.close();
  }

  // ===== 5. COOPERATION HTTP ROUTES & HTML =====
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await handleCooperationRequest(req, res, url.pathname, url);
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const html = await fetch(`http://127.0.0.1:${port}/cooperation`).then((r) => r.text());
    assert.ok(html.includes('id="pinApprovalBanner"'));
    assert.ok(html.includes('id="tunnelSelectorRoot"'));
    assert.ok(html.includes('id="pinGateSettingsRoot"'));
    assert.ok(html.includes('id="researchBridgeRoot"'));
    assert.ok(html.includes('id="mcpInlineLayers"'));
    assert.ok(!html.includes('id="mcpStatusPopover"'), "MCP status should display inline on top row without a dropdown popover");
    assert.ok(html.includes('/cooperation/hud/ops.js'));

    const opsJs = await fetch(`http://127.0.0.1:${port}/cooperation/hud/ops.js`);
    assert.equal(opsJs.status, 200);
    const opsTxt = await opsJs.text();
    assert.ok(opsTxt.includes("cooperation_mcp_fold_order_v1"), "MCP folds should persist custom drag order");
    assert.ok(opsTxt.includes("initMcpFoldSorting"), "MCP folds should initialize drag-to-reorder");

    const tunApi = await fetch(`http://127.0.0.1:${port}/api/cooperation/tunnel/status`).then((r) => r.json());
    assert.equal(tunApi.ok, true);

    const pinApi = await fetch(`http://127.0.0.1:${port}/api/cooperation/pin/status`).then((r) => r.json());
    assert.equal(pinApi.ok, true);

    const rjApi = await fetch(`http://127.0.0.1:${port}/api/cooperation/research/jobs`).then((r) => r.json());
    assert.equal(rjApi.ok, true);
    assert.ok(rjApi.jobs.length >= 2);

    // Verify Quota page removed manual tracking / manual sync buttons & supports /api/cooperation/quota/web-sync
    assert.ok(!html.includes(">记已用<"), "Quota UI should not render manual 记已用 buttons");
    assert.ok(!html.includes('id="btnSyncGeminiAppQuota"'), "Quota UI should not render manual Gemini App sync button");
    assert.ok(!html.includes('id="btnSyncGcpCredits"'), "Quota UI should not render manual GCP sync button");
    assert.ok(!html.includes('id="btnOpenGcpBudget"'), "Quota UI should not render manual GCP budget button");
    assert.ok(!html.includes('id="btnQuotaForceRefresh"'), "Quota UI should not render manual refresh button");

    const webSyncRes = await fetch(`http://127.0.0.1:${port}/api/cooperation/quota/web-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "chrome-extension://demo-bridge-id" },
      body: JSON.stringify({
        gemini_app: {
          daily: { percent: 15, resetLabel: "03:00" },
          weekly: { percent: 8, resetLabel: "12月18日 12:00" },
        },
        entitlements: {
          google_one_storage: { used: 320, cap: 2048, pct: 84.4, primary: "已用 320 GB / 2 TB" },
          colab_cu: { remaining: 82.5, cap: 100, pct: 82.5, primary: "剩余 82.5 Compute Units" },
        },
      }),
    });
    assert.equal(webSyncRes.status, 200);
    const webSyncJson = await webSyncRes.json();
    assert.equal(webSyncJson.ok, true);
    assert.equal(webSyncJson.updated, true);

    const quotaAfterWeb = await fetch(`http://127.0.0.1:${port}/api/cooperation/quota`).then((r) => r.json());
    assert.equal(quotaAfterWeb.gemini_app.current_used_pct, 15);
    assert.equal(quotaAfterWeb.gemini_app.weekly_used_pct, 8);
    const gOne = quotaAfterWeb.entitlements.find((e) => e.key === "google_one_storage");
    assert.equal(gOne.badge, "🟢 网页自动同步");
    assert.equal(gOne.trackable, false);
    assert.equal(gOne.primary, "已用 320 GB / 2 TB");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log("PASS: tunnel_pin_research.test.js (tunnel selector, local PIN gate, Gemini Web & App reverse research bridge)");
} finally {
  await fsp.rm(tmpDir, { recursive: true, force: true });
}
