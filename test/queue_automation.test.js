// Queue automation (Phase 4): auto RepoMap/HANDOFF chips + auto Verify Gate.
// Covers first-message attach, same-session dedupe, workspace switch,
// git HEAD expiry, HANDOFF presence/already-attached, verify inference
// priority, chat tasks never bound, and toggles off.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cooperation-queue-auto-"));
const repoDir = path.join(tmpRoot, "repo");
const repo2Dir = path.join(tmpRoot, "repo2");
for (const dir of [repoDir, repo2Dir]) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export function main() { return 1; }\n");
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
}
fs.writeFileSync(path.join(repoDir, "HANDOFF.md"), "# HANDOFF\n\n## Next Steps\n- ship automation\n");
fs.writeFileSync(path.join(repoDir, "PLAN.md"), "# PLAN\n\n- [ ] 实现队列自动化\n\n验证命令：`npm run test:core`\n");
fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({
  name: "fixture",
  scripts: { typecheck: "tsc --noEmit", test: "node test.js", build: "node build.js" },
}));
execFileSync("git", ["-C", repoDir, "add", "-A"]);
execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
execFileSync("git", ["-C", repo2Dir, "add", "-A"]);
execFileSync("git", ["-C", repo2Dir, "commit", "-q", "-m", "init"]);

process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpRoot, "cooperation.db");
process.env.GEMINI_COOPERATION_CHECKPOINT_DIR = path.join(tmpRoot, "checkpoints");
process.env.MAC_MCP_SNAPSHOT_DIR = path.join(tmpRoot, "snapshots");
process.env.MAC_MCP_CONTROL_STATE_PATH = path.join(tmpRoot, "control.json");
process.env.MAC_MCP_AUDIT_LOG = path.join(tmpRoot, "audit.jsonl");
process.env.MAC_MCP_WORKSPACE_STATE_PATH = path.join(tmpRoot, "workspace.json");
process.env.GEMINI_COOPERATION_LOG_DIR = path.join(tmpRoot, "logs");

const {
  AUTO_HANDOFF_END, AUTO_HANDOFF_MAX_ENTRIES, AUTO_HANDOFF_START,
  appendHandoffProgress,
  decideAutoChips, hashText, inferVerifyCommand, isCodingTask,
  extractVerifyCommandFromText, extractVerifyCommandFromPlan,
  isShortConfirm, isChatMessage, contextEligible, shouldResendRepoMap,
  handoffDowngrade, verifyNeedsConfirm, isWhitelistedVerifyCommand,
  errorFingerprint,
} = await import("../src/cooperation/queue_automation.js");

const ON = { auto_repo_map: true, auto_handoff: true, auto_verify_gate: true };

// ---- decideAutoChips: first message / dedupe / switch / HEAD expiry ----
let d = decideAutoChips({
  settings: ON, record: null, workspace: repoDir, gitHead: "aaa",
  handoffHash: "h1", isNewSession: true,
});
assert.equal(d.attachRepoMap, true, "new session attaches RepoMap");
assert.equal(d.attachHandoff, true, "new session attaches HANDOFF");
assert.equal(d.reasons.repo_map, "new_session");

d = decideAutoChips({
  settings: ON, record: d.nextRecord, workspace: repoDir, gitHead: "aaa",
  handoffHash: "h1", isNewSession: false,
});
assert.equal(d.attachRepoMap, false, "same session does not repeat RepoMap");
assert.equal(d.attachHandoff, false, "same session does not repeat HANDOFF");
assert.equal(d.reasons.repo_map, "already_attached");

const afterFirst = d.nextRecord;
d = decideAutoChips({
  settings: ON, record: afterFirst, workspace: repoDir, gitHead: "bbb",
  handoffHash: "h1", isNewSession: false,
});
assert.equal(d.attachRepoMap, true, "HEAD change re-attaches stale RepoMap");
assert.equal(d.reasons.repo_map, "head_changed");
assert.equal(d.attachHandoff, false, "unchanged HANDOFF stays deduped on HEAD change");

d = decideAutoChips({
  settings: ON, record: d.nextRecord, workspace: repo2Dir, gitHead: "ccc",
  handoffHash: "", isNewSession: false, workspaceChanged: true,
});
assert.equal(d.attachRepoMap, true, "workspace switch re-attaches RepoMap");
assert.equal(d.reasons.repo_map, "workspace_switch");
assert.equal(d.attachHandoff, false, "no HANDOFF.md in new workspace -> no chip");
assert.equal(d.reasons.handoff, "no_handoff");

d = decideAutoChips({
  settings: ON, record: { workspace: repoDir, repo_head: "aaa", handoff_hash: "h1", handoff_workspace: repoDir },
  workspace: repoDir, gitHead: "aaa", handoffHash: "h2", isNewSession: false,
});
assert.equal(d.attachHandoff, true, "updated HANDOFF content re-attaches");
assert.equal(d.reasons.handoff, "handoff_updated");
assert.equal(d.attachRepoMap, false);

// Existing session with history + no record: baseline, no mid-chat inject.
d = decideAutoChips({
  settings: ON, record: null, workspace: repoDir, gitHead: "aaa",
  handoffHash: "h1", isNewSession: false, sessionHasHistory: true,
});
assert.equal(d.attachRepoMap, false, "existing session is not injected mid-conversation");
assert.equal(d.attachHandoff, false);
d = decideAutoChips({
  settings: ON, record: d.nextRecord, workspace: repoDir, gitHead: "bbb",
  handoffHash: "h1", isNewSession: false, sessionHasHistory: true,
});
assert.equal(d.attachRepoMap, true, "after baseline, HEAD change attaches");

// Toggles off: nothing attaches and state is not consumed.
const OFF = { auto_repo_map: false, auto_handoff: false, auto_verify_gate: false };
d = decideAutoChips({
  settings: OFF, record: null, workspace: repoDir, gitHead: "aaa",
  handoffHash: "h1", isNewSession: true,
});
assert.equal(d.attachRepoMap, false, "toggle off: no RepoMap");
assert.equal(d.attachHandoff, false, "toggle off: no HANDOFF");
assert.equal(d.nextRecord.repo_head, "", "disabled toggle does not consume HEAD state");
d = decideAutoChips({
  settings: ON, record: d.nextRecord, workspace: repoDir, gitHead: "aaa",
  handoffHash: "h1", isNewSession: true,
});
assert.equal(d.attachRepoMap, true, "re-enabling still attaches for a new session");

// ---- isCodingTask: coding yes, chat no ----
assert.equal(isCodingTask("帮我实现队列自动化功能，并修复 hud.js 的报错"), true);
assert.equal(isCodingTask("重构 src/cooperation/web.js 里的路由逻辑"), true);
assert.equal(isCodingTask("fix the bug in queue dispatch and add a test"), true);
assert.equal(isCodingTask("你好"), false);
assert.equal(isCodingTask("什么是闭包？解释一下"), false);
assert.equal(isCodingTask("帮我写一首诗"), false);
assert.equal(isCodingTask("把这段话翻译成英文：今天天气不错"), false);
assert.equal(isCodingTask("今天天气怎么样"), false);
assert.equal(isCodingTask("总结一下这篇文章"), false);
assert.equal(isCodingTask(""), false);

// ---- verify inference priority: task > PLAN > project > manifests ----
assert.equal(extractVerifyCommandFromText("实现功能，验证命令：`npm run test:core`"), "npm run test:core");
assert.equal(extractVerifyCommandFromText("改完运行 `pytest -q` 看看"), "pytest -q");
assert.equal(extractVerifyCommandFromText("随便聊聊"), "");
assert.equal(extractVerifyCommandFromPlan("# PLAN\n验证：`cargo test`\n"), "cargo test");

let inferred = inferVerifyCommand({
  taskText: "实现功能，验证命令：`npm run test:core`",
  planText: "验证命令：`cargo test`",
  workspaceDir: repoDir,
});
assert.deepEqual(inferred, { cmd: "npm run test:core", source: "task" }, "task text wins");

inferred = inferVerifyCommand({ taskText: "实现队列自动化", planText: fs.readFileSync(path.join(repoDir, "PLAN.md"), "utf8"), workspaceDir: repoDir });
assert.deepEqual(inferred, { cmd: "npm run test:core", source: "PLAN.md" }, "PLAN.md beats package.json");

inferred = inferVerifyCommand({ taskText: "实现队列自动化", workspaceDir: repoDir });
assert.equal(inferred.cmd, "npm run typecheck && npm test", "package.json typecheck+test combined");
assert.equal(inferred.source, "package.json");

inferred = inferVerifyCommand({ taskText: "实现功能", folderVerifyCmd: "make check", workspaceDir: repoDir });
assert.deepEqual(inferred, { cmd: "make check", source: "project" }, "project default beats manifests");

// Other manifests
const pyDir = path.join(tmpRoot, "py");
fs.mkdirSync(path.join(pyDir, "tests"), { recursive: true });
fs.writeFileSync(path.join(pyDir, "pyproject.toml"), "[project]\nname='x'\n[tool.pytest.ini_options]\n");
assert.equal(inferVerifyCommand({ workspaceDir: pyDir }).cmd, "pytest");
const mkDir = path.join(tmpRoot, "mk");
fs.mkdirSync(mkDir, { recursive: true });
fs.writeFileSync(path.join(mkDir, "Makefile"), "test:\n\t./run-tests.sh\n");
assert.equal(inferVerifyCommand({ workspaceDir: mkDir }).cmd, "make test");
const emptyDir = path.join(tmpRoot, "empty");
fs.mkdirSync(emptyDir, { recursive: true });
assert.equal(inferVerifyCommand({ workspaceDir: emptyDir }), null, "nothing inferable -> null (do not bind)");

// ---- refined rules: short confirm / chat / structure / downgrade ----
assert.equal(isShortConfirm("好的"), true);
assert.equal(isShortConfirm("好的，帮我实现功能"), false);
assert.equal(isChatMessage("你好"), true);
assert.equal(contextEligible("好的"), false, "short confirmation gets no auto context");
assert.equal(contextEligible("你好，今天怎么样"), false, "chat gets no auto context");
assert.equal(contextEligible("帮我实现队列功能"), true);
assert.equal(contextEligible(""), true, "proactive attach before typing");
assert.equal(shouldResendRepoMap(["src/a.js", "src/b.js"], ["src/a.js", "src/b.js"]), false, "same structure: no resend");
assert.equal(shouldResendRepoMap(["src/a.js"], ["src/a.js", "src/b.js", "src/c.js"]), true, "structure changed materially: resend");
assert.equal(handoffDowngrade({ mtimeMs: Date.now() - 73 * 3600e3 }).downgrade, true, ">72h HANDOFF downgrades");
assert.equal(handoffDowngrade({ mtimeMs: Date.now(), handoffBranch: "feat/x", currentBranch: "main" }).reason, "branch_mismatch");
assert.equal(handoffDowngrade({ mtimeMs: Date.now(), handoffBranch: "main", currentBranch: "main" }).downgrade, false);
assert.equal(isWhitelistedVerifyCommand("npm run typecheck && npm test"), true);
assert.equal(isWhitelistedVerifyCommand("npm run build"), false);
assert.equal(verifyNeedsConfirm({ cmd: "npm run build", source: "package.json" }), true, "first-time non-whitelist needs confirm");
assert.equal(verifyNeedsConfirm({ cmd: "npm test", source: "package.json" }), false, "whitelist test-class auto-allowed");
assert.equal(verifyNeedsConfirm({ cmd: "./deploy.sh", source: "PLAN.md" }), false, "user-authored PLAN command needs no confirm");
assert.equal(
  errorFingerprint("Error at /Users/a/app.js:12 after 300ms"),
  errorFingerprint("error at /home/b/app.js:99 after 5s"),
  "fingerprint ignores paths/numbers",
);
// [verify:] inline tag + .cooperation.json priority
assert.equal(
  inferVerifyCommand({ taskText: "实现功能", planText: "- [ ] 做事 [verify: pytest -q]", workspaceDir: repoDir }).cmd,
  "pytest -q",
  "[verify:] tag wins over PLAN labeled command",
);
const cfgDir = path.join(tmpRoot, "cfg");
fs.mkdirSync(cfgDir, { recursive: true });
fs.writeFileSync(path.join(cfgDir, ".cooperation.json"), JSON.stringify({ verify: { cmd: "make check" } }));
fs.writeFileSync(path.join(cfgDir, "package.json"), JSON.stringify({ scripts: { test: "node t.js" } }));
assert.deepEqual(
  inferVerifyCommand({ taskText: "实现功能", workspaceDir: cfgDir }),
  { cmd: "make check", source: ".cooperation.json" },
  ".cooperation.json beats manifest sniffing",
);

// ---- HTTP: prepare endpoint end-to-end ----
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
  // Settings defaults: auto RepoMap & HANDOFF prompt chips default OFF (model pulls via MCP on demand);
  // silent Verify Gate defaults ON.
  let r = await reqJson("GET", "/api/cooperation/settings");
  assert.equal(r.data.auto_repo_map, false, "auto RepoMap chip defaults off");
  assert.equal(r.data.auto_handoff, false, "auto HANDOFF chip defaults off");
  assert.equal(r.data.auto_verify_gate, true, "auto Verify Gate defaults on");

  // Default state: no auto chips injected into user Q&A, while Verify Gate still infers silently
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_default", is_new_session: true,
    text: "帮我实现队列自动化功能",
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.chips, [], "default settings do not inject auto chips into Q&A");
  assert.equal(r.data.verify.cmd, "npm run test:core", "PLAN.md command still inferred by default");

  // Opt-in auto chips: enable both to verify full chip-attachment lifecycle
  await reqJson("POST", "/api/cooperation/settings", {
    auto_repo_map: true, auto_handoff: true,
  });

  // New session first prepare: both chips + verify for coding task
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", is_new_session: true,
    text: "帮我实现队列自动化功能",
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.chips.map((c) => c.kind).sort(), ["handoff", "repo_map"]);
  assert.ok(r.data.chips.every((c) => c.auto === true), "chips marked auto (visible/removable in UI)");
  assert.ok(r.data.chips.find((c) => c.kind === "repo_map").text.includes("app.js"));
  assert.ok(r.data.chips.find((c) => c.kind === "handoff").text.includes("ship automation"));
  assert.equal(r.data.coding_task, true);
  assert.equal(r.data.verify.cmd, "npm run test:core", "PLAN.md command inferred");
  assert.equal(r.data.verify.max_retries, 3, "self-heal cap defaults to 3");

  // Same session again: no repeat chips
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", is_new_session: false, text: "继续改代码，修复报错",
  });
  assert.deepEqual(r.data.chips, [], "same session: chips not repeated");
  assert.equal(r.data.reasons.repo_map, "already_attached");

  // Chat task: no verify binding
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", text: "你好，今天天气怎么样",
  });
  assert.equal(r.data.coding_task, false);
  assert.equal(r.data.verify, null, "chat is never bound to Verify Gate");

  // HEAD moves -> RepoMap re-attaches, HANDOFF does not
  fs.writeFileSync(path.join(repoDir, "src", "extra.js"), "export const x = 2;\n");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "extra"]);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", text: "",
  });
  assert.deepEqual(r.data.chips.map((c) => c.kind), ["repo_map"], "HEAD change re-attaches RepoMap only");
  assert.equal(r.data.reasons.repo_map, "head_changed");

  // Workspace switch -> RepoMap again; repo2 has no HANDOFF
  await setActiveWorkspaceDirect(repo2Dir);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", workspace_changed: true, text: "",
  });
  assert.deepEqual(r.data.chips.map((c) => c.kind), ["repo_map"]);
  assert.equal(r.data.reasons.handoff, "no_handoff");
  await setActiveWorkspaceDirect(repoDir);

  // Toggles off -> no chips, no verify
  r = await reqJson("POST", "/api/cooperation/settings", {
    auto_repo_map: false, auto_handoff: false, auto_verify_gate: false,
  });
  assert.equal(r.data.settings.auto_repo_map, false);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_2", is_new_session: true, text: "帮我实现新功能并修复 bug",
  });
  assert.deepEqual(r.data.chips, [], "toggles off: no auto chips");
  assert.equal(r.data.verify, null, "toggles off: no auto verify");
  await reqJson("POST", "/api/cooperation/settings", {
    auto_repo_map: true, auto_handoff: true, auto_verify_gate: true,
  });

  // Sent queue item carrying a gate (new-chat direct send path):
  // created already-sent, verify pending, never dispatched again.
  r = await reqJson("POST", "/api/cooperation/queue", {
    content: "实现新功能", status: "sent", session_key: "sess_auto_9",
    session_title: "新会话", verify_cmd: "npm test", max_retries: 3,
  });
  assert.equal(r.data.item.status, "sent");
  assert.equal(r.data.item.verify_status, "pending");
  assert.equal(r.data.item.verify_cmd, "npm test");
  // Editable / deletable on the item
  r = await reqJson("PATCH", `/api/cooperation/queue/${r.data.item.id}`, { verify_cmd: "npm run test:core" });
  assert.equal(r.data.item.verify_cmd, "npm run test:core", "verify cmd editable on queue item");
  r = await reqJson("PATCH", `/api/cooperation/queue/${r.data.item.id}`, { verify_cmd: "", verify_status: "" });
  assert.equal(r.data.item.verify_cmd, "", "verify cmd deletable on queue item");


  // Short confirmation / chat withdraws unsent auto chips
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", text: "好的", auto_chips_attached: ["repo_map", "handoff"],
  });
  assert.equal(r.data.withdraw_auto_chips, true, "short confirmation withdraws auto chips");
  assert.deepEqual(r.data.chips, []);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", text: "你好", auto_chips_attached: [],
  });
  assert.equal(r.data.withdraw_auto_chips, true, "chat withdraws auto chips");

  // Stale HANDOFF downgrades to lightweight pointer
  const handoffPath = path.join(repoDir, "HANDOFF.md");
  const oldTime = new Date(Date.now() - 100 * 3600e3);
  fs.utimesSync(handoffPath, oldTime, oldTime);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_stale", is_new_session: true, text: "帮我实现功能",
  });
  const staleChip = r.data.chips.find((c) => c.kind === "handoff");
  assert.ok(staleChip && staleChip.label.includes("提示"), "stale HANDOFF is a lightweight hint");
  assert.ok(!staleChip.text.includes("ship automation"), "stale HANDOFF summary not injected");
  const nowTime = new Date();
  fs.utimesSync(handoffPath, nowTime, nowTime);

  // Global self-heal cap + master switch
  r = await reqJson("POST", "/api/cooperation/settings", { verify_max_retries: 2 });
  assert.equal(r.data.settings.verify_max_retries, 2);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_1", text: "帮我实现功能并修复 bug",
  });
  assert.equal(r.data.verify.max_retries, 2, "global cap applies");
  await reqJson("POST", "/api/cooperation/settings", { verify_max_retries: 3, queue_automation_enabled: false });
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_master", is_new_session: true, text: "帮我实现功能",
  });
  assert.deepEqual(r.data.chips, [], "master off: no chips");
  assert.equal(r.data.verify, null, "master off: no verify");
  await reqJson("POST", "/api/cooperation/settings", { queue_automation_enabled: true });

  // First-time non-whitelist inferred command needs confirm, then persists per project
  const buildOnlyDir = path.join(tmpRoot, "buildonly");
  fs.mkdirSync(path.join(buildOnlyDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(buildOnlyDir, "src", "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(buildOnlyDir, "package.json"), JSON.stringify({ scripts: { build: "node build.js" } }));
  await setActiveWorkspaceDirect(buildOnlyDir);
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_build", is_new_session: true, text: "帮我实现新功能",
  });
  assert.equal(r.data.verify.cmd, "npm run build");
  assert.equal(r.data.verify.needs_confirm, true, "build-only first inference needs confirm");
  await reqJson("POST", "/api/cooperation/queue/automation/verify-command", { cmd: "npm run build" });
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", {
    session_key: "sess_auto_build", text: "帮我实现新功能",
  });
  assert.equal(r.data.verify.source, "project_saved", "confirmed command persisted per project");
  assert.equal(r.data.verify.needs_confirm, false);
  await setActiveWorkspaceDirect(repoDir);

  // Change-aware gate: no code change -> skip; retry zero-change -> early break
  r = await reqJson("POST", "/api/cooperation/queue/automation/prepare", { snapshot_only: true, session_key: "snapshot", text: "" });
  const snap = r.data.git_snapshot;
  assert.ok(snap, "git snapshot computed");
  r = await reqJson("POST", "/api/cooperation/queue", {
    content: "实现功能", status: "sent", session_key: "sess_snap_1",
    verify_cmd: "node --version", max_retries: 3, verify_snapshot: snap,
  });
  const snapItemId = r.data.item.id;
  r = await reqJson("POST", "/api/cooperation/verify-gate/run", { session_key: "sess_snap_1", queue_item_id: snapItemId });
  assert.equal(r.data.skipped, true, "no code change skips Verify Gate");
  assert.equal(r.data.passed, true);

  r = await reqJson("POST", "/api/cooperation/queue", {
    content: "自修任务", status: "sent", session_key: "sess_snap_2",
    verify_cmd: "node --version", max_retries: 3, retry_count: 1, verify_snapshot: snap,
  });
  r = await reqJson("POST", "/api/cooperation/verify-gate/run", { session_key: "sess_snap_2", queue_item_id: r.data.item.id });
  assert.equal(r.data.action, "blocked", "self-heal zero change early-breaks");
  assert.equal(r.data.early_break, "zero_change");

  // Same error fingerprint twice -> early break before cap
  const failCmd = "node -e \"console.error('boom failure'); process.exit(1)\"";
  r = await reqJson("POST", "/api/cooperation/queue", {
    content: "自修任务2", status: "sent", session_key: "sess_fp_1",
    verify_cmd: failCmd, max_retries: 3, retry_count: 1,
    verify_fingerprint: errorFingerprint("boom failure"),
  });
  r = await reqJson("POST", "/api/cooperation/verify-gate/run", { session_key: "sess_fp_1", queue_item_id: r.data.item.id });
  assert.equal(r.data.action, "blocked", "same fingerprint early-breaks");
  assert.equal(r.data.early_break, "same_fingerprint");

  // Rolling-window auto HANDOFF.md unit + HTTP tests
  {
    const hDir = path.join(tmpRoot, "handoff-rolling");
    fs.mkdirSync(hDir, { recursive: true });
    fs.writeFileSync(path.join(hDir, "HANDOFF.md"), "# 人工标题\n\n这里是人工写的核心架构说明。\n");

    // Writing only HANDOFF.md itself is ignored
    assert.equal(await appendHandoffProgress(hDir, { task: "noop", changedFiles: ["HANDOFF.md"] }), false);

    // 7 distinct updates -> rolling window keeps only the latest 5, manual content intact
    for (let i = 1; i <= 7; i += 1) {
      const ok = await appendHandoffProgress(hDir, {
        task: `任务 ${i}`,
        sessionTitle: "测试会话",
        branch: "main",
        changedFiles: [`src/f${i}.js`],
        verifyResult: `通过 #${i}`,
        now: new Date(Date.UTC(2026, 11, 20, 10, i)),
      });
      assert.equal(ok, true);
    }
    // Consecutive identical update dedupes
    assert.equal(
      await appendHandoffProgress(hDir, {
        task: "任务 7",
        sessionTitle: "测试会话",
        branch: "main",
        changedFiles: ["src/f7.js"],
        verifyResult: "通过 #7",
        now: new Date(Date.UTC(2026, 11, 20, 10, 59)),
      }),
      false,
      "consecutive identical entry deduped",
    );
    const md = fs.readFileSync(path.join(hDir, "HANDOFF.md"), "utf8");
    assert.ok(md.includes("这里是人工写的核心架构说明。"), "manual HANDOFF content preserved");
    assert.ok(md.includes(AUTO_HANDOFF_START) && md.includes(AUTO_HANDOFF_END), "fenced markers present");
    const entryCount = (md.match(/^### /gm) || []).length;
    assert.equal(entryCount, AUTO_HANDOFF_MAX_ENTRIES, "rolling window caps entries at 5");
    assert.ok(md.includes("任务 7") && md.includes("任务 3"), "latest 5 entries kept");
    assert.ok(!md.includes("任务 1") && !md.includes("任务 2"), "oldest entries rolled off");

    // HTTP /api/cooperation/handoff/auto-record on git repo: clean -> skip; dirty -> write; unchanged -> skip; new change -> write
    r = await reqJson("POST", "/api/cooperation/handoff/auto-record", { session_title: "闲聊", task: "你好" });
    assert.equal(r.status, 200);
    assert.equal(r.data.written, false, "clean repo skips auto-record");
    assert.equal(r.data.reason, "no_changes");

    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const a = 42;\n");
    r = await reqJson("POST", "/api/cooperation/handoff/auto-record", { session_title: "开发会话", task: "更新 app.js" });
    assert.equal(r.data.written, true, "dirty repo records progress");
    r = await reqJson("POST", "/api/cooperation/handoff/auto-record", { session_title: "开发会话", task: "接着纯聊两句" });
    assert.equal(r.data.written, false, "unchanged dirty repo skips duplicate write on chat turn");
    assert.equal(r.data.reason, "unchanged_since_last_record");

    await reqJson("POST", "/api/cooperation/settings", { auto_write_handoff: false });
    fs.writeFileSync(path.join(repoDir, "src", "app.js"), "export const a = 99;\n");
    r = await reqJson("POST", "/api/cooperation/handoff/auto-record", { session_title: "开发会话", task: "再改一次" });
    assert.equal(r.data.written, false, "respects auto_write_handoff=false");
    assert.equal(r.data.reason, "disabled");
    await reqJson("POST", "/api/cooperation/settings", { auto_write_handoff: true });
  }

  console.log("queue_automation: all assertions passed");
} finally {
  server.close();
}
