import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getControlState, setControlPaused, setControlTransportTrace } from "../src/control.js";
import { appendTransportTrace, isTransportTraceEnabled } from "../src/audit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");
const binPath = path.join(projectDir, "bin", "mac-mcp-server");

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mac-mcp-ctrl-"));

// Environment probe only: decide HTTP-section skipping from whether loopback
// networking works at all on this host, never from a test result/failure.
async function probeLoopback() {
  const srv = http.createServer((req, res) => { res.writeHead(200); res.end("ok"); });
  try {
    await new Promise((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", resolve);
    });
    const { port } = srv.address();
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
    await res.text();
    return res.ok;
  } catch {
    return false;
  } finally {
    srv.close();
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}
try {
  // 1. Control state unit tests
  const ctrlPath = path.join(tmpDir, "control-state.json");
  assert.equal(getControlState(ctrlPath).paused, false);
  const pausedState = setControlPaused(true, "unit test pause", ctrlPath);
  assert.equal(pausedState.paused, true);
  assert.equal(pausedState.reason, "unit test pause");
  assert.equal(getControlState(ctrlPath).paused, true);
  setControlPaused(false, "", ctrlPath);
  assert.equal(getControlState(ctrlPath).paused, false);

  // 1b. Runtime transport trace switch (persisted in control-state.json, no restart needed)
  const traceCtrlPath = path.join(tmpDir, "control-state-trace.json");
  assert.equal(getControlState(traceCtrlPath).transportTraceEnabled, null);
  assert.equal(isTransportTraceEnabled(traceCtrlPath), false);
  setControlTransportTrace(true, traceCtrlPath);
  assert.equal(getControlState(traceCtrlPath).transportTraceEnabled, true);
  assert.equal(isTransportTraceEnabled(traceCtrlPath), true);
  // Toggling pause preserves transportTraceEnabled
  setControlPaused(true, "check preserve", traceCtrlPath);
  assert.equal(getControlState(traceCtrlPath).transportTraceEnabled, true);
  setControlPaused(false, "", traceCtrlPath);
  setControlTransportTrace(false, traceCtrlPath);
  assert.equal(isTransportTraceEnabled(traceCtrlPath), false);

  // 2. Transport trace unit test (metadata only, no secrets)
  const tracePath = path.join(tmpDir, "transport-trace.jsonl");
  appendTransportTrace(
    {
      method: "POST",
      path: "/mcp",
      status: 200,
      durationMs: 18,
      aborted: false,
      rpcMethod: "tools/call",
      toolName: "read_file",
      error: "Bearer secret_token_12345678901234567890",
    },
    tracePath,
  );
  const traceLines = fs.readFileSync(tracePath, "utf8").trim().split("\n");
  assert.equal(traceLines.length, 1);
  const traceRec = JSON.parse(traceLines[0]);
  assert.equal(traceRec.rpcMethod, "tools/call");
  assert.equal(traceRec.toolName, "read_file");
  assert.ok(!traceRec.error.includes("secret_token_1234567890"));
  assert.ok(traceRec.error.includes("[REDACTED_TOKEN]"));

  // 3. Tool profile filtering via stdio (scenario groups + legacy mapping + explicit --stdio --profile)
  for (const [profile, expectedInclude, expectedExclude, cliArgs] of [
    ["coding", "do_all_process", "prompt_upsert", []],
    ["desktop", "take_screenshot", "edit_file", []],
    ["terminal", "open_terminal_session", "edit_file", ["--stdio", "--profile", "terminal"]],
    ["antigravity", "manage_antigravity_worktree", "prompt_upsert", ["--stdio", "--profile=antigravity"]],
    ["cooperation", "prompt_upsert", "edit_file", []],
    ["all", "prompt_upsert", "no_such_tool_xyz", []],
    ["minimal", "read_file", "prompt_upsert", []],
    ["dev", "open_terminal_session", "no_such_tool_xyz", []],
    ["dev-coding", "edit_file", "prompt_upsert", []],
  ]) {
    const env = { ...process.env, MAC_MCP_CONTROL_STATE_PATH: ctrlPath };
    if (cliArgs.length) delete env.MAC_MCP_TOOL_PROFILE;
    else env.MAC_MCP_TOOL_PROFILE = profile;
    const transport = new StdioClientTransport({
      command: binPath,
      args: cliArgs,
      env,
    });
    const client = new Client({ name: `profile-test-${profile}`, version: "1.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes(expectedInclude), `${profile} should include ${expectedInclude}`);
      assert.ok(!names.includes(expectedExclude), `${profile} should exclude ${expectedExclude}`);
      assert.ok(names.includes("switch_tool_profile"), `${profile} should always include switch_tool_profile`);
    } finally {
      await client.close();
    }
  }

  // 4. Pause gate blocks write tools while allowing read-only tools
  setControlPaused(true, "emergency pause test", ctrlPath);
  const pausedTransport = new StdioClientTransport({
    command: binPath,
    args: [],
    env: { ...process.env, MAC_MCP_TOOL_PROFILE: "coding", MAC_MCP_CONTROL_STATE_PATH: ctrlPath },
  });
  const pausedClient = new Client({ name: "pause-gate-test", version: "1.0.0" });
  await pausedClient.connect(pausedTransport);
  try {
    const writeBlocked = await pausedClient.callTool({
      name: "write_file",
      arguments: { path: path.join(tmpDir, "blocked.txt"), content: "nope" },
    });
    assert.equal(writeBlocked.isError, true, "write_file must be blocked when paused");
    assert.ok(writeBlocked.content[0].text.includes("control_paused"), writeBlocked.content[0].text);

    const docAllowed = await pausedClient.callTool({ name: "invoke_tool", arguments: { tool: "mac_mcp_doctor", args: {} } });
    assert.ok(!docAllowed.isError, "Read-only mac_mcp_doctor via invoke_tool must remain allowed when paused");
    const docJson = JSON.parse(docAllowed.content[0].text);
    assert.equal(docJson.sandbox.controlPaused, true);

    // do_all_process enforces pause gate per step: read-only step allowed, write step blocked
    const pipeWriteBlocked = await pausedClient.callTool({
      name: "do_all_process",
      arguments: {
        steps: [
          { tool: "find_tools", args: { query: "doctor" } },
          { tool: "write_file", args: { path: path.join(tmpDir, "blocked2.txt"), content: "nope" } },
        ],
      },
    });
    assert.equal(pipeWriteBlocked.isError, true, "write step inside do_all_process must be pause-blocked");
    const pipeBlockedJson = JSON.parse(pipeWriteBlocked.content[0].text);
    assert.equal(pipeBlockedJson.results[0].ok, true);
    assert.equal(pipeBlockedJson.results[1].ok, false);
    assert.ok(pipeBlockedJson.results[1].output.includes("control_paused"));
  } finally {
    await pausedClient.close();
    setControlPaused(false, "", ctrlPath);
  }

  // 5. HTTP /api/dashboard/control & /api/dashboard/trace end-to-end
  const loopbackOk = await probeLoopback();
  if (!loopbackOk) {
    console.log("SKIP: control_profile_trace HTTP sections 5-6 (loopback 127.0.0.1 unreachable in this environment)");
  } else {
  const port = await getFreePort();
  const httpTracePath = path.join(tmpDir, "http-trace.jsonl");
  const httpEnv = {
    ...process.env,
    GEMINI_COOPERATION_ENV_FILE: path.join(tmpDir, "isolated.env"),
    MAC_MCP_CONTROL_STATE_PATH: ctrlPath,
    MAC_MCP_TRACE_TRANSPORT: "1",
    MAC_MCP_TRACE_PATH: httpTracePath,
  };
  delete httpEnv.MAC_MCP_TOOL_PROFILE;
  const child = spawn(binPath, ["--http", "--port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: httpEnv,
  });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("HTTP server startup timeout")), 5000);
      child.stderr.on("data", (d) => {
        if (d.toString().includes("Streamable HTTP listening")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`HTTP server exited early with code ${code}`));
      });
    });

    // Toggle pause via API
    const pauseRes = await fetch(`http://127.0.0.1:${port}/api/dashboard/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true, reason: "http test" }),
    });
    assert.equal(pauseRes.status, 200);
    const pauseJson = await pauseRes.json();
    assert.equal(pauseJson.paused, true);

    const healthJson = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    assert.equal(healthJson.controlPaused, true);

    // Resume via API
    const resumeJson = await fetch(`http://127.0.0.1:${port}/api/dashboard/control`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: false }),
    }).then((r) => r.json());
    assert.equal(resumeJson.paused, false);

    // Trigger one /mcp request and verify default profile is "coding" (21 tools) + transport trace API records it
    const parseSseOrJson = (raw) => {
      const trimmed = raw.trim();
      if (trimmed.startsWith("{")) return JSON.parse(trimmed);
      const dataLine = trimmed.split("\n").find((l) => l.startsWith("data:"));
      return dataLine ? JSON.parse(dataLine.slice(5).trim()) : {};
    };
    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    const listDefaultPayload = parseSseOrJson(await mcpRes.text());
    assert.equal(listDefaultPayload.result?.tools?.length, 16, "HTTP /mcp defaults to coding (16 tools in local non-frozen mode)");

    // Stateless HTTP switch_tool_profile must retain the switched profile in server memory across requests
    const swRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "switch_tool_profile", arguments: { profile: "desktop", persist: false } },
      }),
    });
    assert.equal(swRes.status, 200);
    await swRes.text();

    const healthAfterSwitch = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    assert.equal(healthAfterSwitch.toolProfile, "desktop", "/health reflects in-memory stateless HTTP profile switch");

    const listAfterSwitchRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    assert.equal(listAfterSwitchRes.status, 200);
    const listAfterSwitch = parseSseOrJson(await listAfterSwitchRes.text());
    assert.equal(listAfterSwitch.result?.tools?.length, 14, "subsequent stateless HTTP tools/list retains desktop (14 tools)");

    const traceApiJson = await fetch(`http://127.0.0.1:${port}/api/dashboard/trace?limit=10`).then((r) => r.json());
    assert.equal(traceApiJson.enabled, true);
    assert.ok(traceApiJson.entries.some((e) => e.rpcMethod === "tools/list" && e.status === 200));

    // Toggle transport trace off and back on via POST /api/dashboard/trace
    const traceOff = await fetch(`http://127.0.0.1:${port}/api/dashboard/trace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    }).then((r) => r.json());
    assert.equal(traceOff.ok, true);
    assert.equal(traceOff.enabled, false);
    const traceOn = await fetch(`http://127.0.0.1:${port}/api/dashboard/trace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json());
    assert.equal(traceOn.ok, true);
    assert.equal(traceOn.enabled, true);
  } finally {
    child.kill("SIGTERM");
  }

  // 6. Dual-port physical isolation (--port <mcp> + --local-port <ui>)
  const mcpPort = await getFreePort();
  const localUiPort = await getFreePort();
  const isoChild = spawn(
    binPath,
    ["--http", "--port", String(mcpPort), "--local-port", String(localUiPort)],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        MAC_MCP_CONTROL_STATE_PATH: ctrlPath,
      },
    },
  );

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Dual-port server startup timeout")), 5000);
      isoChild.stderr.on("data", (d) => {
        if (d.toString().includes("Dual-port isolation ENABLED")) {
          clearTimeout(timeout);
          resolve();
        }
      });
      isoChild.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Dual-port server exited early with code ${code}`));
      });
    });

    const pubHealth = await fetch(`http://127.0.0.1:${mcpPort}/health`).then((r) => r.json());
    assert.equal(pubHealth.dualPortIsolated, true);
    assert.equal(pubHealth.role, "mcp-public");
    assert.equal(pubHealth.localUiPort, localUiPort);

    // Public MCP port MUST NOT expose Cooperation / Dashboard / Audit
    for (const blockedPath of ["/cooperation", "/dashboard", "/audit", "/api/cooperation/state", "/api/dashboard/control"]) {
      const r = await fetch(`http://127.0.0.1:${mcpPort}${blockedPath}`);
      assert.equal(r.status, 404, `Public port must return 404 for ${blockedPath}, got ${r.status}`);
    }

    // Public MCP port MUST still serve /mcp
    const isoMcpRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(isoMcpRes.status, 200);
    await isoMcpRes.text();

    // Local UI port MUST serve Cooperation / Audit / State and MUST NOT serve /mcp
    const uiHealth = await fetch(`http://127.0.0.1:${localUiPort}/health`).then((r) => r.json());
    assert.equal(uiHealth.dualPortIsolated, true);
    assert.equal(uiHealth.role, "local-ui");
    assert.equal(uiHealth.mcpPort, mcpPort);

    for (const uiPath of ["/cooperation", "/audit", "/api/cooperation/state"]) {
      const r = await fetch(`http://127.0.0.1:${localUiPort}${uiPath}`);
      assert.equal(r.status, 200, `Local UI port must return 200 for ${uiPath}, got ${r.status}`);
    }

    const uiMcpBlocked = await fetch(`http://127.0.0.1:${localUiPort}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    assert.equal(uiMcpBlocked.status, 404, "Local UI port must return 404 for /mcp");
  } finally {
    isoChild.kill("SIGTERM");
  }

  }
  console.log("ALL CONTROL, PROFILE & TRACE TESTS PASSED!");
} finally {
  await fsp.rm(tmpDir, { recursive: true, force: true });
}
