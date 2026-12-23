import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acknowledgeRuntimeSchema,
  checkRuntimeSchemaChange,
  computeFrozenSchemaFingerprint,
} from "../src/schema_lock.js";
import {
  attachPeerSyncDelta,
  consumePeerSyncDelta,
  recordSharedMutation,
} from "../src/shared_memory_sync.js";
import { runTunnelWatchdogTick } from "../src/tunnel.js";
import { assertSafeExternalUrl, loadExternalMcpConfig, parseAndUpsertExternalMcpInput, removeExternalMcpServer, saveExternalMcpConfig } from "../src/mcp_hub.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCK_PATH = path.join(__dirname, "schema_lock.snapshot.json");

const current = await computeFrozenSchemaFingerprint();

// 1. Frozen remote OAuth facade must stay at exactly 15 core tools (no switch_tool_profile drift)
assert.equal(current.tool_count, 15, `Frozen OAuth facade must expose exactly 15 tools, got ${current.tool_count}`);
assert.ok(current.per_tool.do_all_process, "do_all_process must be in frozen facade");
assert.ok(current.per_tool.project_bootstrap, "project_bootstrap must be in frozen facade");
assert.ok(current.per_tool.find_tools && current.per_tool.invoke_tool, "meta-tools must be in frozen facade");
assert.equal(current.per_tool.switch_tool_profile, undefined, "switch_tool_profile must be hidden in frozen OAuth facade");
assert.equal(current.per_tool.mcp_hub, undefined, "mcp_hub must stay internal (zero outer Schema bloat)");

// 2. Contract lock verification (update intentionally via UPDATE_SCHEMA_LOCK=1)
if (process.env.UPDATE_SCHEMA_LOCK === "1" || !fs.existsSync(LOCK_PATH)) {
  fs.writeFileSync(LOCK_PATH, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  console.log(`[schema_lock] wrote snapshot (${current.tool_count} tools, sha256=${current.overall_sha256.slice(0, 12)})`);
} else {
  const locked = JSON.parse(fs.readFileSync(LOCK_PATH, "utf8"));
  if (locked.overall_sha256 !== current.overall_sha256) {
    const prevMap = locked.per_tool || {};
    const allNames = [...new Set([...Object.keys(prevMap), ...Object.keys(current.per_tool)])].sort();
    const drifted = allNames.filter((n) => prevMap[n] !== current.per_tool[n]);
    assert.fail(
      `Frozen MCP tools/list Schema drifted! Changed tools: [${drifted.join(", ")}].\n` +
        `This change invalidates Gemini.app 'Always Allow' authorization snapshots and requires re-syncing Ry Mac.\n` +
        `If intentional for a release, regenerate the lock with: UPDATE_SCHEMA_LOCK=1 node test/schema_lock.test.js`,
    );
  }
}

// 3. Runtime change detector & acknowledgement flow (isolated temp file)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-schema-lock-"));
try {
  const stateFile = path.join(tmpDir, "mcp_schema_state.json");
  const first = await checkRuntimeSchemaChange(stateFile);
  assert.equal(first.needs_resync, false, "first boot silently establishes baseline");

  const second = await checkRuntimeSchemaChange(stateFile);
  assert.equal(second.needs_resync, false, "unchanged schema stays silent");

  // Simulate previous release having an older read_file hash
  const mutated = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  mutated.acknowledged_sha256 = "0000000000000000";
  mutated.acknowledged_per_tool.read_file = "oldhash";
  fs.writeFileSync(stateFile, JSON.stringify(mutated, null, 2), "utf8");

  const drift = await checkRuntimeSchemaChange(stateFile);
  assert.equal(drift.needs_resync, true, "changed schema must flag needs_resync");
  assert.ok(drift.changed_tools.includes("read_file"), "must identify exact changed tool");

  const acked = await acknowledgeRuntimeSchema(stateFile);
  assert.equal(acked.needs_resync, false, "ack clears needs_resync");

  // 4. SharedMemorySync watermark delta injection (Gemini <-> Antigravity)
  const syncFile = path.join(tmpDir, "sync-state.json");
  recordSharedMutation({
    caller: "antigravity",
    tool: "edit_file",
    paths: ["/tmp/demo/src/app.js"],
    summary: "Updated handler",
    overridePath: syncFile,
  });
  // Same caller sees no self-echo
  assert.equal(consumePeerSyncDelta({ caller: "antigravity", overridePath: syncFile }), null);
  // Peer caller receives concise delta once, then watermark advances
  const delta = consumePeerSyncDelta({ caller: "gemini", overridePath: syncFile });
  assert.ok(delta && delta.includes("antigravity:edit_file") && delta.includes("app.js"), "peer must receive delta");
  assert.equal(consumePeerSyncDelta({ caller: "gemini", overridePath: syncFile }), null, "watermark prevents repeat");

  const jsonRes = attachPeerSyncDelta({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }] }, delta);
  const parsed = JSON.parse(jsonRes.content[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed._shared_sync, delta, "JSON payloads must remain valid JSON with _shared_sync");

  // 5. Tunnel 502 health watchdog self-healing cycle
  let healedCount = 0;
  let publicStatus = 502;
  const wdState = { consecutiveFailures: 0, lastHealAtMs: 0, backoffMs: 15_000, healing: false };
  const tickOpts = (nowMs) => ({
    alreadyServingMcpPort: true,
    state: wdState,
    nowMs,
    loadStateFn: () => ({ active_provider: "ngrok", ngrok_domain: "demo.ngrok.app", user_disabled: false }),
    probePublicHealthFn: async () => ({ ok: publicStatus === 200, status: publicStatus }),
    healTunnelFn: async () => { healedCount += 1; publicStatus = 200; return { ok: true }; },
  });
  const t1 = await runTunnelWatchdogTick(tickOpts(1000));
  assert.equal(t1.action, "degraded_wait", "single 502 waits for second confirmation");
  assert.equal(healedCount, 0);
  const t2 = await runTunnelWatchdogTick(tickOpts(31_000));
  assert.equal(t2.action, "healed", "two consecutive 502s trigger self-heal");
  assert.equal(healedCount, 1);
  const t3 = await runTunnelWatchdogTick(tickOpts(61_000));
  assert.equal(t3.action, "healthy", "recovered 200 resets watchdog");

  // 6. External MCP Hub config round-trip & SSRF guard (stdio + streamable_http + sse)
  const hubCfgPath = path.join(tmpDir, "mcp-hub.json");
  saveExternalMcpConfig(
    {
      "jd-code": { url: "http://channel-agent.jd.com/mcp/code", transport: "streamable_http", headers: { Authorization: "Bearer ${JD_TOKEN}" } },
      "legacy-sse": { url: "http://127.0.0.1:9001/sse", transport: "sse" },
      "local-stdio": { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
    },
    hubCfgPath,
  );
  const loadedHub = loadExternalMcpConfig(hubCfgPath);
  assert.equal(Object.keys(loadedHub).length, 3);
  assert.equal(assertSafeExternalUrl("http://channel-agent.jd.com/mcp/code").hostname, "channel-agent.jd.com");
  assert.throws(() => assertSafeExternalUrl("http://169.254.169.254/latest/meta-data/"), /Blocked SSRF/);
  assert.throws(() => assertSafeExternalUrl("file:///etc/passwd"), /Blocked external MCP URL scheme/);

  // 7. Smart HTTP / JSON / bare-URL auto-completion into mcp-hub.json
  const uiHubPath = path.join(tmpDir, "ui-mcp-hub.json");
  const rBare = await parseAndUpsertExternalMcpInput({ raw_json: "http://channel-agent.jd.com/mcp/code" }, uiHubPath);
  assert.deepEqual(rBare.added, ["channel-agent-code"]);
  const rJson = await parseAndUpsertExternalMcpInput(
    { raw_json: JSON.stringify({ mcpServers: { "my-sse": { url: "http://127.0.0.1:9009/sse" }, "my-stdio": { command: "npx", args: ["-y", "demo"] } } }) },
    uiHubPath,
  );
  assert.equal(rJson.servers.length, 3);
  const rDel = await removeExternalMcpServer("my-sse", uiHubPath);
  assert.equal(rDel.servers.length, 2);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("schema_lock.test.js passed");
