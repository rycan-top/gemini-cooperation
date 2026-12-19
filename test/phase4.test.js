import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cooperation-phase4-"));
const repoDir = path.join(tmpRoot, "repo");
fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
fs.mkdirSync(path.join(repoDir, "node_modules", "pkg"), { recursive: true });
fs.writeFileSync(path.join(repoDir, "src", "app.js"),
  "import { add } from './util.js';\nexport function main() { return add(1, 2); }\nexport class App {}\n");
fs.writeFileSync(path.join(repoDir, "src", "util.js"), "export const add = (a, b) => a + b;\n");
fs.writeFileSync(path.join(repoDir, "src", "View.swift"),
  "struct ContentView: View {\n  func body() {}\n}\nclass Store {\n  func load() {}\n}\n");
fs.writeFileSync(path.join(repoDir, "node_modules", "pkg", "index.js"), "export function ignored() {}\n");
fs.writeFileSync(path.join(repoDir, "HANDOFF.md"), "# HANDOFF\n\n## Next Steps\n- phase4\n");
execFileSync("git", ["-C", repoDir, "init", "-q"]);
execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
execFileSync("git", ["-C", repoDir, "add", "-A"]);
execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpRoot, "cooperation.db");
process.env.GEMINI_COOPERATION_CHECKPOINT_DIR = path.join(tmpRoot, "checkpoints");
process.env.MAC_MCP_SNAPSHOT_DIR = path.join(tmpRoot, "snapshots");
process.env.MAC_MCP_CONTROL_STATE_PATH = path.join(tmpRoot, "control.json");
process.env.MAC_MCP_AUDIT_LOG = path.join(tmpRoot, "audit.jsonl");
process.env.MAC_MCP_WORKSPACE_STATE_PATH = path.join(tmpRoot, "workspace.json");
process.env.GEMINI_COOPERATION_LOG_DIR = path.join(tmpRoot, "logs");

// ---- RepoMap signature extraction ----
const { extractSignatures, buildRepoMapFromEntries, generateRepoMap } = await import("../src/repo_map.js");
const jsSigs = extractSignatures(
  "export async function fetchAll(url) {}\nexport class Store extends Base {}\nexport const LIMIT = 3;\nfunction helper() {}\n",
  "x.js",
);
assert.ok(jsSigs.some((s) => s.includes("function fetchAll")), jsSigs.join("|"));
assert.ok(jsSigs.some((s) => s.includes("class Store")), jsSigs.join("|"));
assert.ok(jsSigs.some((s) => s.includes("const LIMIT")), jsSigs.join("|"));
const swiftSigs = extractSignatures(
  "struct ContentView: View {\n}\npublic func load() -> Int {\n}\n", "V.swift",
);
assert.ok(swiftSigs.some((s) => s.includes("struct ContentView")), swiftSigs.join("|"));
assert.ok(swiftSigs.some((s) => s.includes("func load")), swiftSigs.join("|"));

// ---- RepoMap strict truncation + activity ordering ----
const many = Array.from({ length: 300 }, (_, i) => ({
  path: `src/mod${i}.js`,
  signatures: [`function fn${i}(a, b)`, `class C${i}`],
  activity: i === 299 ? 30 : 0,
  refs: 0,
}));
const built = buildRepoMapFromEntries(many, { maxChars: 5000, rootLabel: "repo" });
assert.ok(built.text.length <= 5000, `repo map ${built.text.length} <= 5000`);
assert.ok(built.omitted > 0);
assert.ok(built.text.includes("mod299.js"), "most active file ranked first / included");
const tiny = buildRepoMapFromEntries(many, { maxChars: 500 });
assert.ok(tiny.text.length <= 500);

// ---- generateRepoMap ignores node_modules, includes Swift ----
const map = await generateRepoMap(repoDir, { maxChars: 5000 });
assert.ok(map.text.length <= 5000);
assert.ok(map.text.includes("app.js") && map.text.includes("View.swift"));
assert.ok(!map.text.includes("ignored"), "node_modules excluded");
assert.ok(map.text.includes("struct ContentView"));

// ---- Workspace checkpoint create / rollback + safety ----
const {
  createWorkspaceCheckpoint, listWorkspaceCheckpoints, rollbackWorkspaceCheckpoint,
} = await import("../src/checkpoint.js");
const cp = await createWorkspaceCheckpoint({ workspaceDir: repoDir, label: "before-change" });
assert.ok(cp.file_count >= 3);
assert.equal(cp.handoff_exists, true);
fs.writeFileSync(path.join(repoDir, "src", "app.js"), "// broken\n");
fs.writeFileSync(path.join(repoDir, "HANDOFF.md"), "# HANDOFF changed\n");
fs.writeFileSync(path.join(repoDir, "src", "newfile.js"), "export const x = 1;\n");
const rolled = await rollbackWorkspaceCheckpoint(cp.id, { workspaceDir: repoDir });
assert.ok(rolled.safety_checkpoint?.id, "safety checkpoint created before rollback");
assert.ok(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8").includes("export function main"));
assert.ok(fs.readFileSync(path.join(repoDir, "HANDOFF.md"), "utf8").includes("phase4"));
assert.ok(!fs.existsSync(path.join(repoDir, "src", "newfile.js")), "post-checkpoint file removed");
assert.ok(rolled.deleted.some((d) => d.split("\\").join("/") === "src/newfile.js"));
assert.ok(rolled.handoff.includes("phase4"));
// safety checkpoint holds the pre-rollback (broken) state -> reversible
const listed = await listWorkspaceCheckpoints({ workspaceDir: repoDir });
assert.ok(listed.some((c) => c.id === rolled.safety_checkpoint.id && c.kind === "safety"));
const back = await rollbackWorkspaceCheckpoint(rolled.safety_checkpoint.id, { workspaceDir: repoDir });
assert.ok(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8").includes("broken"));
assert.ok(fs.existsSync(path.join(repoDir, "src", "newfile.js")), "safety rollback restores new file");
assert.ok(back.safety_checkpoint?.id);
// restore clean state for HTTP part
await rollbackWorkspaceCheckpoint(cp.id, { workspaceDir: repoDir });

// ---- Queue per-item Verify Gate over HTTP ----
const { addQueueItem, getQueueItemById, listQueueItems, claimQueueItemForDispatch, settleQueueItemClaim } =
  await import("../src/cooperation/db.js");
const { getCooperationToken, handleCooperationRequest } = await import("../src/cooperation/web.js");
const { setActiveWorkspaceDirect } = await import("../src/tools/workspace.js");
await setActiveWorkspaceDirect(repoDir);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  const handled = await handleCooperationRequest(req, res, url.pathname, url);
  if (!handled) { res.writeHead(404); res.end("not found"); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const token = getCooperationToken();
async function reqJson(method, pathname, body = undefined) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      Origin: base,
      ...(method !== "GET" ? { "X-Cooperation-Token": token, "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

try {
  // defaults: old-style item has gate off, max_retries 3
  const plain = addQueueItem({ content: "plain task", session_key: "sess_p4" });
  assert.equal(plain.verify_cmd, "");
  assert.equal(plain.max_retries, 3);
  assert.equal(plain.retry_count, 0);

  // failing verify: retry item inserted at head with retry_count+1
  const later = addQueueItem({ content: "later task", session_key: "sess_p4" });
  fs.writeFileSync(path.join(repoDir, "fail-verify.js"), "console.error('boom_marker'); process.exit(1);\n");
  const task = addQueueItem({
    content: "do the thing",
    session_key: "sess_p4",
    verify_cmd: "node fail-verify.js",
    verify_cwd: repoDir,
    max_retries: 1,
  });
  assert.equal(task.max_retries, 1);
  // simulate dispatch claim -> sent marks verify pending
  const claimed = claimQueueItemForDispatch(task.id, "tok1");
  assert.ok(claimed);
  const settled = settleQueueItemClaim(task.id, "tok1", "sent");
  assert.equal(settled.verify_status, "pending");

  const fail1 = await reqJson("POST", "/api/cooperation/verify-gate/run", {
    session_key: "sess_p4", queue_item_id: task.id,
  });
  assert.equal(fail1.status, 200, JSON.stringify(fail1.data));
  assert.equal(fail1.data.action, "retry");
  assert.equal(fail1.data.retry_count, 1);
  assert.ok(fail1.data.retry_item?.id, "retry item enqueued server-side");
  assert.equal(fail1.data.retry_item.retry_count, 1);
  assert.ok(fail1.data.retry_item.content.includes("boom_marker"));
  assert.ok(fail1.data.retry_item.sort_order < later.sort_order, "retry inserted at queue head");
  assert.equal(getQueueItemById(task.id).status, "failed");
  assert.equal(getQueueItemById(task.id).verify_status, "retrying");

  // retry item fails again at cap -> circuit break blocked
  const retryId = fail1.data.retry_item.id;
  claimQueueItemForDispatch(retryId, "tok2");
  settleQueueItemClaim(retryId, "tok2", "sent");
  const fail2 = await reqJson("POST", "/api/cooperation/verify-gate/run", {
    session_key: "sess_p4", queue_item_id: retryId,
  });
  assert.equal(fail2.data.action, "blocked");
  assert.equal(getQueueItemById(retryId).verify_status, "blocked");
  assert.equal(fail2.data.run.gate_status, "blocked");

  // passing verify marks done
  const okTask = addQueueItem({
    content: "ok task", session_key: "sess_p4",
    verify_cmd: "node --version", verify_cwd: repoDir, max_retries: 3,
  });
  claimQueueItemForDispatch(okTask.id, "tok3");
  settleQueueItemClaim(okTask.id, "tok3", "sent");
  const pass = await reqJson("POST", "/api/cooperation/verify-gate/run", {
    session_key: "sess_p4", queue_item_id: okTask.id,
  });
  assert.equal(pass.data.passed, true);
  assert.equal(getQueueItemById(okTask.id).status, "done");
  assert.equal(getQueueItemById(okTask.id).verify_status, "passed");

  // RepoMap context chip
  const chip = await reqJson("GET", "/api/cooperation/workspace/context-chip?kind=repo_map");
  assert.equal(chip.status, 200);
  assert.equal(chip.data.available, true);
  assert.ok(chip.data.text.includes("RepoMap"));
  assert.ok(chip.data.text.length <= 5200);

  // Checkpoint HTTP: create, rollback requires confirmation, then succeeds
  const cpRes = await reqJson("POST", "/api/cooperation/changes/workspace-checkpoint", { label: "http-cp" });
  assert.equal(cpRes.status, 200, JSON.stringify(cpRes.data));
  const httpCpId = cpRes.data.checkpoint.id;
  fs.writeFileSync(path.join(repoDir, "src", "util.js"), "// changed\n");
  const noConfirm = await reqJson("POST", "/api/cooperation/changes/workspace-checkpoint-rollback", {
    checkpoint_id: httpCpId,
  });
  assert.equal(noConfirm.data.confirmation_required, true);
  assert.ok(fs.readFileSync(path.join(repoDir, "src", "util.js"), "utf8").includes("changed"),
    "no overwrite without confirmation");
  const rb = await reqJson("POST", "/api/cooperation/changes/workspace-checkpoint-rollback", {
    checkpoint_id: httpCpId, confirmed: true,
  });
  assert.equal(rb.data.ok, true, JSON.stringify(rb.data));
  assert.ok(rb.data.safety_checkpoint?.id);
  assert.ok(rb.data.context_text.includes("HANDOFF"));
  assert.ok(rb.data.context_text.includes("RepoMap"));
  assert.ok(fs.readFileSync(path.join(repoDir, "src", "util.js"), "utf8").includes("export const add"));

  const summary = await reqJson("GET", "/api/cooperation/changes/summary");
  assert.ok(Array.isArray(summary.data.workspace_checkpoints));
  assert.ok(summary.data.workspace_checkpoints.length >= 1);
} finally {
  server.close();
}

// Best-effort cleanup: on Windows the open SQLite handle can block rm.
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log("phase4.test.js: all assertions passed");
