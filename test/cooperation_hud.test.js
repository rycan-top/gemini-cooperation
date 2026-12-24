import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

process.env.MAC_MCP_DISABLE_NOTIFY = "1";
process.env.GC_DISABLE_QUOTA_NOTIFY = "1";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cooperation-hud-test-"));
const repoDir = path.join(tmpRoot, "sample-repo");
fs.mkdirSync(repoDir, { recursive: true });
fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
fs.mkdirSync(path.join(repoDir, "node_modules", "ignored-pkg"), { recursive: true });
fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const answer = 41;\n", "utf8");
fs.writeFileSync(path.join(repoDir, "src", "util.js"), "export const add = (a, b) => a + b;\n", "utf8");
fs.writeFileSync(path.join(repoDir, "node_modules", "ignored-pkg", "index.js"), "// ignored\n", "utf8");
fs.writeFileSync(
  path.join(repoDir, "PLAN.md"),
  [
    "# Sample Plan",
    "",
    "## Phase 1",
    "- [ ] Fix answer constant in src/app.js",
    "- [ ] Add unit check for util.js",
    "- [x] Already completed item",
    "",
  ].join("\n"),
  "utf8",
);
fs.writeFileSync(
  path.join(repoDir, "HANDOFF.md"),
  `# HANDOFF\n\n## Goal\nShip HUD\n\n## Completed\n- Setup\n\n## Next Steps\n- Implement features\n\n## Extra\n${"x".repeat(4000)}\n`,
  "utf8",
);

execFileSync("git", ["-C", repoDir, "init", "-q"]);
execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
execFileSync("git", ["-C", repoDir, "config", "user.name", "Test User"]);
execFileSync("git", ["-C", repoDir, "add", "-A"]);
execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "initial"]);

process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpRoot, "cooperation.db");
process.env.GEMINI_COOPERATION_EXPORT_DIR = path.join(tmpRoot, "exports");
process.env.MAC_MCP_SNAPSHOT_DIR = path.join(tmpRoot, "snapshots");
process.env.MAC_MCP_CONTROL_STATE_PATH = path.join(tmpRoot, "control.json");
process.env.MAC_MCP_AUDIT_LOG = path.join(tmpRoot, "audit.jsonl");
process.env.MAC_MCP_WORKSPACE_STATE_PATH = path.join(tmpRoot, "workspace.json");

const { upsertFolder, organizeConversation } = await import("../src/cooperation/db.js");
const { getCooperationToken, handleCooperationRequest } = await import("../src/cooperation/web.js");

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  const handled = await handleCooperationRequest(req, res, url.pathname, url);
  if (!handled) {
    res.writeHead(404);
    res.end("not found");
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;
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
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

try {
  // 1. Static HUD assets & path traversal protection
  const cssRes = await fetch(`${base}/cooperation/hud/hud.css`);
  assert.equal(cssRes.status, 200);
  const jsRes = await fetch(`${base}/cooperation/hud/hud.js`);
  assert.equal(jsRes.status, 200);
  const jsSource = await jsRes.text();
  new Function(jsSource); // syntax validation
  const travRes = await fetch(`${base}/cooperation/hud/%2e%2e/db.js`);
  assert.equal(travRes.status, 404);

  // 2. Folder-as-Project + context preamble truncation + activation (shorthand /api/folders/...)
  const folder = upsertFolder({ name: "HUD Test Project" });
  const putRes = await reqJson("PUT", `/api/folders/${folder.id}`, {
    workspace_path: repoDir,
    project_rules: "Always write tests.",
    auto_inject_handoff: true,
    verify_cmd: "node -e 'process.exit(0)'",
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.data.folder.workspace_path, repoDir);
  assert.equal(putRes.data.folder.verify_cmd, "node -e 'process.exit(0)'");

  const actRes = await reqJson("POST", `/api/folders/${folder.id}/activate`, { session_key: "sess_hud" });
  assert.equal(actRes.status, 200);
  assert.equal(actRes.data.workspace.active_workspace, repoDir);

  const preRes = await reqJson("GET", `/api/folders/${folder.id}/context-preamble`);
  assert.equal(preRes.status, 200);
  assert.ok(preRes.data.preamble.includes("Always write tests."));
  assert.ok(preRes.data.preamble.includes("Ship HUD"));
  assert.ok(preRes.data.preamble.length < 3600, "Preamble should truncate oversized HANDOFF.md");

  // 3. Prompt history (dedup) & Session drafts
  await reqJson("POST", "/api/history", { session_key: "sess_hud", content: "first prompt" });
  await reqJson("POST", "/api/history", { session_key: "sess_hud", content: "first prompt" }); // consecutive dedup
  await reqJson("POST", "/api/history", { session_key: "sess_hud", content: "second prompt" });
  const histRes = await reqJson("GET", "/api/history?session_key=sess_hud&limit=10");
  assert.equal(histRes.status, 200);
  assert.equal(histRes.data.items.length, 2);
  assert.equal(histRes.data.items[0].content, "second prompt");

  await reqJson("PUT", "/api/drafts/sess_hud", {
    content: "unsent draft text",
    attachments: [{ kind: "file", label: "@src/app.js", text: "ref" }],
  });
  const draftRes = await reqJson("GET", "/api/drafts/sess_hud");
  assert.equal(draftRes.status, 200);
  assert.equal(draftRes.data.draft.content, "unsent draft text");
  assert.equal(draftRes.data.draft.attachments.length, 1);

  // 4. Workspace @file fuzzy search & snippet & context chips
  const filesRes = await reqJson("GET", "/api/workspace/files?q=app");
  assert.equal(filesRes.status, 200);
  assert.ok(filesRes.data.files.some((f) => f.path === "src/app.js"));
  assert.ok(!filesRes.data.files.some((f) => f.path.includes("node_modules")));

  const snipRes = await reqJson("GET", "/api/cooperation/workspace/file-snippet?path=src/app.js&start=1&end=1");
  assert.equal(snipRes.status, 200);
  assert.ok(snipRes.data.content.includes("answer = 41"));

  // 5. Write-code with mandatory snapshot + Turn Checkpoint + Diff + Batch Rollback
  const write1 = await reqJson("POST", "/api/actions/write-code", {
    path: "src/app.js",
    content: "export const answer = 42;\n",
    session_key: "sess_hud",
  });
  assert.equal(write1.status, 200);
  assert.ok(write1.data.snapshot_id);
  const write2 = await reqJson("POST", "/api/actions/write-code", {
    path: "src/util.js",
    content: "export const add = (a, b) => a + b + 1;\n",
    session_key: "sess_hud",
  });
  assert.equal(write2.status, 200);
  assert.ok(write2.data.snapshot_id);

  const sumRes = await reqJson("GET", "/api/changes/summary");
  assert.equal(sumRes.status, 200);
  assert.equal(sumRes.data.is_git_repo, true);
  assert.ok(sumRes.data.files.length >= 2);
  assert.ok(sumRes.data.checkpoints.length >= 1);

  const diffRes = await reqJson("GET", "/api/changes/diff?file=src/app.js");
  assert.equal(diffRes.status, 200);
  assert.ok(diffRes.data.diff.includes("-export const answer = 41;"));
  assert.ok(diffRes.data.diff.includes("+export const answer = 42;"));

  // Batch rollback Turn Checkpoint -> restores BOTH files to original content!
  const cpId = sumRes.data.checkpoints[0].id;
  const rbRes = await reqJson("POST", "/api/changes/rollback", { checkpoint_id: cpId });
  assert.equal(rbRes.status, 200);
  assert.equal(rbRes.data.restored.length, 2);
  assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8").replace(/\r\n/g, "\n"), "export const answer = 41;\n");
  assert.equal(fs.readFileSync(path.join(repoDir, "src", "util.js"), "utf8").replace(/\r\n/g, "\n"), "export const add = (a, b) => a + b;\n");

  // 6. Apply Patch (git apply --check preflight + snapshot) & Run Terminal dangerous-command guard
  const badPatchRes = await reqJson("POST", "/api/actions/apply-patch", { patch: "not a valid patch" });
  assert.equal(badPatchRes.status, 400);

  const validPatch = [
    "diff --git a/src/app.js b/src/app.js",
    "--- a/src/app.js",
    "+++ b/src/app.js",
    "@@ -1 +1 @@",
    "-export const answer = 41;",
    "+export const answer = 99;",
    "",
  ].join("\n");
  const goodPatchRes = await reqJson("POST", "/api/actions/apply-patch", { patch: validPatch });
  assert.equal(goodPatchRes.status, 200);
  assert.equal(goodPatchRes.data.snapshots.length, 1);
  assert.equal(fs.readFileSync(path.join(repoDir, "src", "app.js"), "utf8").replace(/\r\n/g, "\n"), "export const answer = 99;\n");

  const dangerTermRes = await reqJson("POST", "/api/actions/run-terminal", { command: "rm -rf /tmp/fake-dir" });
  assert.equal(dangerTermRes.status, 200);
  assert.equal(dangerTermRes.data.confirmation_required, true);

  // 7. PLAN.md import + Verify Gate retry cap (<= 3), retry prompt, blocked state, and auto-checkoff on pass
  const planPreview = await reqJson("POST", "/api/queue/import-plan", { preview: true });
  assert.equal(planPreview.status, 200);
  assert.equal(planPreview.data.items.length, 2);

  const planImport = await reqJson("POST", "/api/queue/import-plan", {
    preview: false,
    indices: [0],
    session_key: "sess_vg",
    session_title: "VG Session",
  });
  assert.equal(planImport.status, 200);
  assert.equal(planImport.data.imported_count, 1);
  const importedItemId = planImport.data.items[0].id;

  // Retry limit must be strictly clamped to <= 3
  const vgCap = await reqJson("PUT", "/api/verify-gate", {
    session_key: "sess_vg",
    verify_cmd: "echo boom >&2 && exit 1",
    max_retries: 99,
    reset_retries: true,
  });
  assert.equal(vgCap.status, 200);
  assert.equal(vgCap.data.run.max_retries, 3);

  // Configure max_retries = 1 -> first fail retries, second fail blocks
  await reqJson("PUT", "/api/verify-gate", {
    session_key: "sess_vg",
    verify_cmd: "echo test_failure_marker >&2 && exit 1",
    max_retries: 1,
    reset_retries: true,
  });
  const fail1 = await reqJson("POST", "/api/verify-gate/run", { session_key: "sess_vg", queue_item_id: importedItemId });
  assert.equal(fail1.status, 200);
  assert.equal(fail1.data.passed, false);
  assert.equal(fail1.data.action, "retry");
  assert.equal(fail1.data.retry_count, 1);
  assert.ok(fail1.data.retry_prompt.includes("test_failure_marker"));

  const fail2 = await reqJson("POST", "/api/verify-gate/run", { session_key: "sess_vg", queue_item_id: importedItemId });
  assert.equal(fail2.status, 200);
  assert.equal(fail2.data.action, "blocked");
  assert.equal(fail2.data.run.gate_status, "blocked");

  // Passing verify_cmd checks off PLAN.md line [ ] -> [x]
  const passRes = await reqJson("POST", "/api/verify-gate/run", {
    session_key: "sess_vg",
    verify_cmd: "node -e 'process.exit(0)'",
    queue_item_id: importedItemId,
  });
  assert.equal(passRes.status, 200);
  assert.equal(passRes.data.passed, true);
  assert.equal(passRes.data.plan_checked_off, true);
  const updatedPlan = fs.readFileSync(path.join(repoDir, "PLAN.md"), "utf8");
  assert.ok(updatedPlan.includes("- [x] Fix answer constant in src/app.js"));

  // 8. E-Stop blocks mutating actions (423) and Resume restores them
  const estopRes = await reqJson("POST", "/api/control/estop", { reason: "test estop" });
  assert.equal(estopRes.status, 200);
  assert.equal(estopRes.data.control.paused, true);
  const blockedWrite = await reqJson("POST", "/api/actions/write-code", { path: "src/app.js", content: "blocked" });
  assert.equal(blockedWrite.status, 423);
  const resumeRes = await reqJson("POST", "/api/control/resume", {});
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.data.control.paused, false);

  const recentTools = await reqJson("GET", "/api/cooperation/tools/recent?limit=10");
  assert.equal(recentTools.status, 200);
  assert.ok(recentTools.data.events.length >= 2);

  // 9. Bidirectional Context Sync + Handoff confirmation gate
  const pushH = await reqJson("POST", "/api/sync/push-handoff", {
    goal: "Updated from HUD test",
    completed: ["Step A"],
    next_steps: ["Step B"],
  });
  assert.equal(pushH.status, 200);
  assert.ok(fs.readFileSync(path.join(repoDir, "HANDOFF.md"), "utf8").includes("Updated from HUD test"));

  const extStatus = await reqJson("GET", "/api/sync/external-status");
  assert.equal(extStatus.status, 200);
  assert.equal(extStatus.data.files["HANDOFF.md"].exists, true);

  const pullSum = await reqJson("POST", "/api/sync/pull-summary", {});
  assert.equal(pullSum.status, 200);
  assert.ok(pullSum.data.summary.includes("Updated from HUD test"));

  // notify-ide must reject non-loopback URLs
  const badIde = await reqJson("POST", "/api/sync/notify-ide", { url: "https://example.com/hook" });
  assert.equal(badIde.status, 403);

  // Handoff execute MUST require explicit user_confirmed=true for desktop/cli
  const unconfirmedHandoff = await reqJson("POST", "/api/handoff/execute", { engine: "desktop" });
  assert.equal(unconfirmedHandoff.status, 400);
  assert.equal(unconfirmedHandoff.data.confirmation_required, true);

  const copyHandoff = await reqJson("POST", "/api/handoff/execute", {
    engine: "copy",
    goal: "Copy handoff test",
  });
  assert.equal(copyHandoff.status, 200);
  assert.ok(copyHandoff.data.copy_text.includes("Copy handoff test"));

  // 9. Reverse Research Note save (RESEARCH_NOTE.md) + snapshot + append + context chip + path guard
  const saveNote1 = await reqJson("POST", "/api/sync/save-research-note", {
    title: "架构调研结论",
    content: "1. 拆分双端口隔离\n2. 复用现有 snapshot.js 做覆盖保护",
    also_link_handoff: true,
  });
  assert.equal(saveNote1.status, 200);
  assert.equal(saveNote1.data.ok, true);
  assert.equal(saveNote1.data.filename, "RESEARCH_NOTE.md");
  assert.equal(saveNote1.data.appended, false);
  assert.equal(saveNote1.data.linked_handoff, true);
  assert.ok(saveNote1.data.handoff_prompt.includes("@RESEARCH_NOTE.md"));
  assert.ok(fs.readFileSync(path.join(repoDir, "RESEARCH_NOTE.md"), "utf8").includes("拆分双端口隔离"));
  assert.ok(fs.readFileSync(path.join(repoDir, "HANDOFF.md"), "utf8").includes("RESEARCH_NOTE.md"));

  const saveNote2 = await reqJson("POST", "/api/sync/save-research-note", {
    title: "补充边界条件",
    content: "- 兼容单端口模式测试",
    append: true,
  });
  assert.equal(saveNote2.status, 200);
  assert.equal(saveNote2.data.appended, true);
  assert.ok(saveNote2.data.snapshot_id, "overwriting/appending RESEARCH_NOTE.md should create snapshot");
  const mergedNote = fs.readFileSync(path.join(repoDir, "RESEARCH_NOTE.md"), "utf8");
  assert.ok(mergedNote.includes("拆分双端口隔离") && mergedNote.includes("兼容单端口模式测试"));

  const escapeNote = await reqJson("POST", "/api/sync/save-research-note", {
    filename: "../escape.md",
    content: "should fail",
  });
  assert.equal(escapeNote.status, 400);

  const absNote = await reqJson("POST", "/api/sync/save-research-note", {
    filename: "/tmp/escape.md",
    content: "should fail",
  });
  assert.equal(absNote.status, 400);

  const noteChip = await reqJson("GET", "/api/workspace/context-chip?kind=research_note");
  assert.equal(noteChip.status, 200);
  assert.equal(noteChip.data.available, true);
  assert.ok(noteChip.data.text.includes("拆分双端口隔离"));

  const handoffPrev = await reqJson("POST", "/api/handoff/preview", {});
  assert.equal(handoffPrev.status, 200);
  assert.equal(handoffPrev.data.has_research_note, true);

  // E-Stop must block saving research notes too
  await reqJson("POST", "/api/control/estop", { reason: "research-note-guard" });
  const blockedNote = await reqJson("POST", "/api/sync/save-research-note", {
    content: "blocked while paused",
  });
  assert.equal(blockedNote.status, 423);
  await reqJson("POST", "/api/control/resume", {});

  console.log("cooperation_hud.test.js PASSED");
} finally {
  server.close();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { if (!["EBUSY","EPERM"].includes(e.code)) throw e; console.log("cleanup deferred (locked temp files):", e.code); }
}
