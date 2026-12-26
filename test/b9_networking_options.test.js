/**
 * B9 Unit Tests: Side-by-Side 5 Networking Options, Tailscale Safety, Auto-Failover Default OFF, & AI Install Prompts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-b9-test-"));
process.env.MAC_MCP_RUN_DIR = tmpDir;

const {
  NETWORKING_OPTION_IDS,
  loadNetworkingPrefs,
  saveNetworkingPrefs,
  inspectTailscaleSafety,
  buildNetworkingInstallPrompt,
  buildNetworkingOptionsView,
} = await import("../src/networking_options.js");

try {
  // 1. Default prefs: auto_failover MUST be OFF by default
  const defPrefs = loadNetworkingPrefs();
  assert.equal(defPrefs.auto_failover, false, "auto_failover must default to false");

  // 2. Persist auto_failover + dual secondary channel
  const saved = saveNetworkingPrefs({ auto_failover: true, secondary_option: "ngrok" });
  assert.equal(saved.auto_failover, true);
  assert.equal(saved.secondary_option, "ngrok");
  saveNetworkingPrefs({ auto_failover: false });

  // 3. Tailscale safety: GUI edition Funnel warning + sensitive machine name + 30-day key expiry reminder
  const now = Date.parse("2026-12-27T00:00:00Z");
  const tsCheck = inspectTailscaleSafety({
    edition: "standalone",
    machineName: "company-admin-macbook-pro-of-can",
    keyExpiryIso: "2027-01-10T00:00:00Z",
    relayed: true,
    nowMs: now,
  });
  assert.equal(tsCheck.funnel_supported, false, "macOS GUI standalone edition must flag Funnel unsupported");
  assert.equal(tsCheck.key_expiring_soon, true, "Key expiring in <=30 days must trigger reminder");
  assert.ok(tsCheck.warnings.some((w) => w.includes("Funnel")));
  assert.ok(tsCheck.warnings.some((w) => w.includes("证书日志")));
  assert.ok(tsCheck.warnings.some((w) => w.includes("Disable Key Expiry")));
  assert.ok(tsCheck.relay_note.includes("中继"));

  // 4. All 5 options rendered side-by-side with exact recommendation & public warnings
  const view = buildNetworkingOptionsView(
    {
      active_provider: "tailscale",
      mcp_url: "https://home-mac.tail123.ts.net/mcp",
      tunnel_layer: { state: "connected" },
      providers: {
        tailscale: { installed: true },
        ngrok: { installed: true },
        cloudflare: { installed: true },
      },
      ngrok_domain: "can-dev.ngrok-free.dev",
    },
    loadNetworkingPrefs(),
    { edition: "standalone" },
  );
  assert.equal(view.options.length, 5, "Must present all 5 side-by-side networking options");
  assert.deepEqual(view.options.map((o) => o.id), [...NETWORKING_OPTION_IDS]);
  assert.equal(view.options[0].id, "tailscale_serve");
  assert.equal(view.options[0].recommended, true);
  assert.equal(view.options[0].active, true);
  assert.equal(view.options[1].secondary, true, "Dual-channel secondary option must be reflected");
  assert.ok(view.options[3].public_warning.includes("任何人拿到地址都能尝试连接"));
  assert.equal(view.options[3].ready_badge, "需开源版 CLI");

  // 5. Self-contained "让 AI 帮我装" prompts for all 5 options: safety boundaries, port auto-filled, zero secrets
  for (const optId of NETWORKING_OPTION_IDS) {
    const prompt = buildNetworkingInstallPrompt(optId, { port: 3847 });
    assert.ok(prompt.includes("3847"), `${optId} prompt must auto-fill port 3847`);
    assert.ok(prompt.includes("公司电脑全程不安装任何软件"), `${optId} prompt must include company PC boundary`);
    assert.ok(prompt.includes("连续失败 2 次"), `${optId} prompt must include 2-failure stop branch`);
    assert.ok(prompt.includes("不要索要或记录"), `${optId} prompt must forbid credential collection`);
  }

  console.log("PASS: b9_networking_options.test.js (5 side-by-side options, Tailscale safety, auto-failover OFF, dual channel, AI prompts)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
