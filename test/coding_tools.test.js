import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { findLocalChromeBinary } from "../src/tools/browser_check.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");
const binPath = path.join(projectDir, "bin", "mac-mcp-server");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mac-mcp-coding-tools-"));
const repoDir = path.join(tmpRoot, "repo");
fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
fs.mkdirSync(path.join(repoDir, "ignored_dir"), { recursive: true });
fs.writeFileSync(path.join(repoDir, ".gitignore"), "ignored_dir/\n*.secret\n", "utf8");
fs.writeFileSync(path.join(repoDir, "ignored_dir", "hidden.js"), "export const secret = 1;\n", "utf8");
fs.writeFileSync(path.join(repoDir, "a.secret"), "topsecret\n", "utf8");
fs.writeFileSync(
  path.join(repoDir, "src", "math.js"),
  ["export function add(a, b) {", "  return a + b;", "}", "", "export class Calculator {", "  mul(a, b) { return a * b; }", "}", ""].join("\n"),
  "utf8",
);
fs.writeFileSync(path.join(repoDir, "src", "greet.js"), "export const greet = (name) => `Hi ${name}`;\n", "utf8");
fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo\n\n## Architecture\nDetails\n", "utf8");
// Dangling symlink test fixture
fs.symlinkSync(path.join(tmpRoot, "does-not-exist-target"), path.join(repoDir, "dangling.link"));

execFileSync("git", ["-C", repoDir, "init", "-q"]);
execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
execFileSync("git", ["-C", repoDir, "config", "user.name", "Test User"]);
execFileSync("git", ["-C", repoDir, "add", "-A"]);
execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

const testHtmlServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><head><title>Coding QA Demo</title></head><body><h1>QA Heading</h1><p>Hello isolated browser</p><script>console.error("demo_console_boom");</script></body></html>`);
});
await new Promise((resolve) => testHtmlServer.listen(0, "127.0.0.1", resolve));
const htmlPort = testHtmlServer.address().port;

const transport = new StdioClientTransport({
  command: binPath,
  args: [],
  env: {
    ...process.env,
    MAC_MCP_TOOL_PROFILE: "dev-coding",
    MAC_MCP_SNAPSHOT_DIR: path.join(tmpRoot, "snapshots"),
    MAC_MCP_SHELL_JOBS_DIR: path.join(tmpRoot, "jobs"),
    MAC_MCP_WORKSPACE_STATE_PATH: path.join(tmpRoot, "workspace.json"),
    MAC_MCP_CONTROL_STATE_PATH: path.join(tmpRoot, "control.json"),
    MAC_MCP_AUDIT_LOG: path.join(tmpRoot, "audit.jsonl"),
  },
});

const client = new Client({ name: "coding-tools-test", version: "1.0.0" });
await client.connect(transport);

try {
  // 1. Verify dev-coding profile tool set
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("apply_patch"));
  assert.ok(names.includes("project_tree"));
  assert.ok(names.includes("file_outline"));
  assert.ok(names.includes("run_background_shell"));
  assert.ok(names.includes("inspect_web_page"));
  assert.ok(!names.includes("prompt_upsert"), "dev-coding should omit cooperation CRUD tools");
  assert.ok(!names.includes("take_screenshot"), "dev-coding should omit macOS GUI tools");

  // Bind workspace
  const wsRes = await client.callTool({ name: "set_active_workspace", arguments: { workspace_dir: repoDir } });
  assert.ok(!wsRes.isError, wsRes.content[0].text);

  // 2. Sensitive path shield & dangling symlink protection
  const sshBlocked = await client.callTool({ name: "read_file", arguments: { path: "~/.ssh/id_rsa" } });
  assert.equal(sshBlocked.isError, true);
  assert.ok(sshBlocked.content[0].text.includes("sensitive path shield"), sshBlocked.content[0].text);

  const chromeBlocked = await client.callTool({
    name: "read_file",
    arguments: { path: "~/Library/Application Support/Google/Chrome/Default/Cookies" },
  });
  assert.equal(chromeBlocked.isError, true);
  assert.ok(chromeBlocked.content[0].text.includes("sensitive path shield"), chromeBlocked.content[0].text);

  const danglingBlocked = await client.callTool({
    name: "read_file",
    arguments: { path: path.join(repoDir, "dangling.link") },
  });
  assert.equal(danglingBlocked.isError, true);
  assert.ok(danglingBlocked.content[0].text.includes("dangling symlink"), danglingBlocked.content[0].text);

  // 3. project_tree (.gitignore-aware)
  const treeRes = await client.callTool({ name: "project_tree", arguments: {} });
  assert.ok(!treeRes.isError, treeRes.content[0].text);
  const treeText = treeRes.content[0].text;
  assert.ok(treeText.includes("math.js"));
  assert.ok(treeText.includes("greet.js"));
  assert.ok(!treeText.includes("hidden.js"), "ignored_dir should be excluded by .gitignore");
  assert.ok(!treeText.includes("a.secret"), "*.secret should be excluded by .gitignore");

  // 4. file_outline
  const outlineJs = await client.callTool({ name: "file_outline", arguments: { path: path.join(repoDir, "src", "math.js") } });
  assert.ok(!outlineJs.isError);
  assert.ok(outlineJs.content[0].text.includes("L1: export function add"));
  assert.ok(outlineJs.content[0].text.includes("L5: export class Calculator"));

  const outlineMd = await client.callTool({ name: "file_outline", arguments: { path: path.join(repoDir, "README.md") } });
  assert.ok(!outlineMd.isError);
  assert.ok(outlineMd.content[0].text.includes("L3: ## Architecture"));

  // 5. apply_patch (bad patch, traversal guard, dry_run, real multi-file apply + snapshots + rollback)
  const badPatch = await client.callTool({ name: "apply_patch", arguments: { patch: "garbage patch" } });
  assert.equal(badPatch.isError, true);

  const escapePatch = [
    "--- a/../../outside.txt",
    "+++ b/../../outside.txt",
    "@@ -1 +1 @@",
    "-a",
    "+b",
  ].join("\n");
  const escapeRes = await client.callTool({ name: "apply_patch", arguments: { patch: escapePatch } });
  assert.equal(escapeRes.isError, true);
  assert.ok(escapeRes.content[0].text.includes("escapes workspace"));

  const multiPatch = [
    "diff --git a/src/math.js b/src/math.js",
    "--- a/src/math.js",
    "+++ b/src/math.js",
    "@@ -1,3 +1,3 @@",
    " export function add(a, b) {",
    "-  return a + b;",
    "+  return Number(a) + Number(b);",
    " }",
    "diff --git a/src/greet.js b/src/greet.js",
    "--- a/src/greet.js",
    "+++ b/src/greet.js",
    "@@ -1 +1 @@",
    "-export const greet = (name) => `Hi ${name}`;",
    "+export const greet = (name) => `Hello ${name}!`;",
    "",
  ].join("\n");

  const dryRes = await client.callTool({ name: "apply_patch", arguments: { patch: multiPatch, dry_run: true } });
  assert.ok(!dryRes.isError, dryRes.content[0].text);
  assert.ok(fs.readFileSync(path.join(repoDir, "src", "greet.js"), "utf8").includes("Hi "));

  const applyRes = await client.callTool({ name: "apply_patch", arguments: { patch: multiPatch } });
  assert.ok(!applyRes.isError, applyRes.content[0].text);
  const applyJson = JSON.parse(applyRes.content[0].text);
  assert.equal(applyJson.applied_files.length, 2);
  assert.equal(applyJson.snapshots.length, 2);
  assert.ok(fs.readFileSync(path.join(repoDir, "src", "greet.js"), "utf8").includes("Hello "));

  const rbRes = await client.callTool({
    name: "rollback_file",
    arguments: { path: path.join(repoDir, "src", "greet.js") },
  });
  assert.ok(!rbRes.isError, rbRes.content[0].text);
  assert.ok(fs.readFileSync(path.join(repoDir, "src", "greet.js"), "utf8").includes("Hi "));

  // 6. Background shell jobs lifecycle
  const bgStart = await client.callTool({
    name: "run_background_shell",
    arguments: { command: "echo bg_ready_marker; sleep 20", label: "demo-bg" },
  });
  assert.ok(!bgStart.isError, bgStart.content[0].text);
  const bgJson = JSON.parse(bgStart.content[0].text);
  assert.equal(bgJson.status, "running");
  assert.ok(bgJson.initial_output.includes("bg_ready_marker"));

  const bgRead = await client.callTool({ name: "read_shell_job", arguments: { job_id: bgJson.job_id } });
  assert.ok(!bgRead.isError);
  const readJson = JSON.parse(bgRead.content[0].text);
  assert.equal(readJson.status, "running");
  assert.ok(readJson.output_tail.includes("bg_ready_marker"));

  const bgList = await client.callTool({ name: "list_shell_jobs", arguments: { limit: 5 } });
  assert.ok(!bgList.isError);
  const listJson = JSON.parse(bgList.content[0].text);
  assert.ok(listJson.jobs.some((j) => j.job_id === bgJson.job_id));

  const bgStop = await client.callTool({ name: "stop_shell_job", arguments: { job_id: bgJson.job_id } });
  assert.ok(!bgStop.isError);
  const stopJson = JSON.parse(bgStop.content[0].text);
  assert.equal(stopJson.ok, true);

  // 7. Isolated headless browser QA check (inspect_web_page)
  // Environment gate only: skip when no Chrome/Chromium binary is discoverable
  // by the same lookup the product uses (MAC_MCP_CHROME_BIN or known app paths).
  if (!findLocalChromeBinary()) {
    console.log("SKIP: inspect_web_page section (no local Chrome/Chromium binary; set MAC_MCP_CHROME_BIN to enable)");
  } else {
  const shotPath = path.join(tmpRoot, "qa-shot.png");
  const webRes = await client.callTool({
    name: "inspect_web_page",
    arguments: {
      url: `http://127.0.0.1:${htmlPort}/`,
      viewport_width: 450,
      viewport_height: 700,
      wait_ms: 400,
      screenshot_path: shotPath,
    },
  });
  assert.ok(!webRes.isError, webRes.content[0].text);
  const webJson = JSON.parse(webRes.content[0].text);
  assert.equal(webJson.http_status, 200);
  assert.equal(webJson.title, "Coding QA Demo");
  assert.equal(webJson.horizontal_overflow, false);
  assert.ok(webJson.console_error_count >= 1);
  assert.ok(webJson.console_errors.some((e) => e.includes("demo_console_boom")));
  assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 1000);
  }

  console.log("ALL CODING TOOLS TESTS PASSED!");
} finally {
  await client.close();
  testHtmlServer.close();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
}
