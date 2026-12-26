import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (process.platform !== "darwin") {
  console.log(`SKIP: smoke.test.js requires macOS (osascript / running-apps); platform=${process.platform}`);
  process.exit(0);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");
const binPath = path.join(projectDir, "bin", "mac-mcp-server");

async function testStdio() {
  const transport = new StdioClientTransport({
    command: binPath,
    args: [],
    // Pin all: default profile is coding (32 tools); smoke asserts the
    // complete 68-tool surface.
    env: { ...process.env, MAC_MCP_TOOL_PROFILE: "all" },
  });
  const client = new Client({ name: "smoke-test-client", version: "1.0.0" });
  await client.connect(transport);

  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    console.log("Registered tools:", names.join(", "));
    assert.equal(names.length, 76, `Expected 76 tools, got ${names.length}`);
    for (const newCodingTool of [
      "find_tools",
      "invoke_tool",
      "apply_patch",
      "project_tree",
      "file_outline",
      "do_all_process",
      "project_bootstrap",
      "mcp_hub",
      "run_background_shell",
      "read_shell_job",
      "list_shell_jobs",
      "stop_shell_job",
      "inspect_web_page",
      "find_symbol_refs",
    ]) {
      assert.ok(names.includes(newCodingTool), `${newCodingTool} must be registered`);
    }
    assert.ok(names.includes("mac_mcp_doctor"), "mac_mcp_doctor must be registered");
    assert.ok(names.includes("rollback_file"), "rollback_file must be registered");
    assert.ok(names.includes("list_file_snapshots"), "list_file_snapshots must be registered");
    assert.ok(names.includes("batch_read_files"), "batch_read_files must be registered");
    for (const compTool of [
      "prompt_upsert",
      "prompt_list",
      "prompt_delete",
      "folder_upsert",
      "folder_list",
      "folder_delete",
      "conv_organize",
      "conv_list",
      "conv_delete",
      "conv_export",
      "conv_open",
      "cooperation_sync",
      "queue_list",
      "queue_add",
      "queue_next",
      "queue_complete",
    ]) {
      assert.ok(names.includes(compTool), `${compTool} must be registered`);
    }
    assert.ok(names.includes("start_desktop_task"), "start_desktop_task must be registered");
    assert.ok(names.includes("get_desktop_task_status"), "get_desktop_task_status must be registered");
    for (const termTool of [
      "list_terminal_sessions",
      "open_terminal_session",
      "send_terminal_command",
      "send_terminal_key",
      "read_terminal_output",
      "close_terminal_session",
    ]) {
      assert.ok(names.includes(termTool), `${termTool} must be registered`);
    }

    // MCP Apps probe: tool _meta must point at a ui:// resource served as text/html;profile=mcp-app
    const probeTool = tools.find((t) => t.name === "voyager_probe");
    assert.ok(probeTool, "voyager_probe must be registered");
    assert.equal(probeTool._meta?.ui?.resourceUri, "ui://voyager/probe.html");
    const reportTool = tools.find((t) => t.name === "voyager_probe_report");
    assert.deepEqual(reportTool?._meta?.ui?.visibility, ["app"]);
    const { resources } = await client.listResources();
    assert.ok(resources.some((r) => r.uri === "ui://voyager/probe.html"), "probe ui resource must be listed");
    const probeRes = await client.readResource({ uri: "ui://voyager/probe.html" });
    assert.equal(probeRes.contents[0].mimeType, "text/html;profile=mcp-app");
    assert.ok(probeRes.contents[0].text.includes("Voyager Probe"), "probe html must be served");
    const probeCall = await client.callTool({ name: "voyager_probe", arguments: {} });
    assert.ok(!probeCall.isError && probeCall.structuredContent?.probe === "voyager");

    const { prompts } = await client.listPrompts();
    const promptNames = prompts.map((p) => p.name).sort();
    console.log("Registered prompts:", promptNames.join(", "));
    assert.ok(promptNames.length >= 3, `Expected at least 3 prompts, got ${promptNames.length}`);
    for (const builtinPrompt of ["plan_and_delegate", "resume_from_handoff", "review_and_iterate"]) {
      assert.ok(promptNames.includes(builtinPrompt), `${builtinPrompt} must be registered`);
    }

    // 1. File write / read / edit / search
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-test-"));
    const testFile = path.join(tmpDir, "demo.txt");

    const writeRes = await client.callTool({
      name: "write_file",
      arguments: { path: testFile, content: "hello world\nline two\n" },
    });
    assert.ok(!writeRes.isError, writeRes.content[0].text);

    const editRes = await client.callTool({
      name: "edit_file",
      arguments: { path: testFile, old_text: "world", new_text: "mac-mcp" },
    });
    assert.ok(!editRes.isError, editRes.content[0].text);

    const readRes = await client.callTool({
      name: "read_file",
      arguments: { path: testFile },
    });
    assert.ok(readRes.content[0].text.includes("hello mac-mcp"), readRes.content[0].text);

    const batchRes = await client.callTool({
      name: "batch_read_files",
      arguments: { files: [{ path: testFile, start_line: 1, end_line: 1 }] },
    });
    assert.ok(!batchRes.isError && batchRes.content[0].text.includes("hello mac-mcp"), batchRes.content[0].text);

    const snapListRes = await client.callTool({
      name: "list_file_snapshots",
      arguments: { path: testFile },
    });
    assert.ok(!snapListRes.isError);
    const snapJson = JSON.parse(snapListRes.content[0].text);
    assert.ok(snapJson.count >= 1, "edit_file should have captured at least 1 snapshot");

    const searchRes = await client.callTool({
      name: "search_files",
      arguments: { directory: tmpDir, content_query: "mac-mcp" },
    });
    assert.ok(searchRes.content[0].text.includes("demo.txt"), searchRes.content[0].text);

    // 2. Shell execution
    const shellRes = await client.callTool({
      name: "run_shell",
      arguments: { command: "echo ok-from-zsh", cwd: tmpDir },
    });
    assert.ok(!shellRes.isError && shellRes.content[0].text.includes("ok-from-zsh"));

    // 3. macOS tools: system info, running apps, AppleScript
    const sysRes = await client.callTool({ name: "get_system_info", arguments: {} });
    assert.ok(!sysRes.isError && sysRes.content[0].text.includes("Hostname:"));

    const appsRes = await client.callTool({ name: "list_running_apps", arguments: {} });
    // CI runners have no GUI session / foreground apps and no Automation
    // permission; there the tool must degrade gracefully, not list apps.
    const inCi = Boolean(process.env.CI);
    if (inCi) {
      assert.ok(appsRes.content[0].text.length > 0, "list_running_apps should respond on CI");
      console.log("CI: list_running_apps output:", appsRes.content[0].text.slice(0, 200));
    } else {
      assert.ok(
        !appsRes.isError &&
          appsRes.content[0].text.length > 0 &&
          !appsRes.content[0].text.includes("No foreground apps detected"),
        `Unexpected list_running_apps output: ${appsRes.content[0].text}`,
      );
    }

    const osaRes = await client.callTool({
      name: "run_applescript",
      arguments: { script: 'return "applescript-ok"' },
    });
    if (inCi && osaRes.isError) {
      console.log("CI: run_applescript unavailable (Automation permission):", osaRes.content[0].text.slice(0, 200));
    } else {
      assert.ok(!osaRes.isError && osaRes.content[0].text.includes("applescript-ok"));
    }

    // 4. Hard confirmation guard: Desktop & CLI launch tools must block without user_confirmed=true
    const deskBlocked = await client.callTool({
      name: "start_desktop_task",
      arguments: { prompt: "should be blocked without confirmation" },
    });
    assert.equal(deskBlocked.isError, true, "start_desktop_task must reject calls without user_confirmed=true");
    assert.ok(deskBlocked.content[0].text.includes("confirmation_required"), deskBlocked.content[0].text);

    // Doctor tool should report Desktop CDP enabled by default
    const doctorRes = await client.callTool({ name: "mac_mcp_doctor", arguments: {} });
    assert.ok(!doctorRes.isError, doctorRes.content[0].text);
    const doctorJson = JSON.parse(doctorRes.content[0].text);
    assert.equal(doctorJson.security.desktopCdpEnabled, true, "Desktop CDP must be enabled by default");

    const cliBlocked = await client.callTool({
      name: "start_antigravity_task",
      arguments: { prompt: "should be blocked without confirmation", user_confirmed: false },
    });
    assert.equal(cliBlocked.isError, true, "start_antigravity_task must reject calls with user_confirmed=false");
    assert.ok(cliBlocked.content[0].text.includes("confirmation_required"), cliBlocked.content[0].text);

    // Cleanup temp dir
    await fs.rm(tmpDir, { recursive: true, force: true });
    console.log("PASS: stdio transport & tool calls");
  } finally {
    await client.close();
  }
}

async function testHttp() {
  const port = 13847;
  const child = spawn(binPath, ["--http", "--port", String(port)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MAC_MCP_TOOL_PROFILE: "all" },
  });
  let childLog = "";
  child.stdout.on("data", (d) => { childLog += d; });
  child.stderr.on("data", (d) => { childLog += d; });
  child.once("exit", (code) => { childLog += `\n[child exit ${code}]`; });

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

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(mcpRes.status, 200);
    const bodyText = await mcpRes.text();
    assert.ok(bodyText.includes("run_applescript"), `Unexpected MCP HTTP response: ${bodyText}`);

    const fetchRetry = async (url) => {
      for (let i = 0; ; i++) {
        try { return await fetch(url, { headers: { Connection: "close" } }); }
        catch (e) { if (i >= 2) { console.log("child log tail:", childLog.slice(-2000)); throw e; } await new Promise((r) => setTimeout(r, 300)); }
      }
    };
    const auditPageRes = await fetchRetry(`http://127.0.0.1:${port}/audit`);
    assert.equal(auditPageRes.status, 200);
    const auditHtml = await auditPageRes.text();
    assert.ok(auditHtml.includes("Mac MCP 审计日志"), "Audit page HTML should render");

    const auditApiRes = await fetchRetry(`http://127.0.0.1:${port}/api/dashboard/audit?limit=10`);
    assert.equal(auditApiRes.status, 200);
    const auditApiJson = await auditApiRes.json();
    assert.ok(Array.isArray(auditApiJson.entries), "Audit API should return entries array");

    const snapApiRes = await fetchRetry(`http://127.0.0.1:${port}/api/dashboard/snapshots?limit=10`);
    assert.equal(snapApiRes.status, 200);
    const snapApiJson = await snapApiRes.json();
    assert.ok(Array.isArray(snapApiJson.snapshots), "Snapshots API should return snapshots array");

    console.log("PASS: Streamable HTTP transport (/health, /mcp, /audit)");
  } finally {
    child.kill("SIGTERM");
  }
}

await testStdio();
await testHttp();
console.log("ALL SMOKE TESTS PASSED!");
