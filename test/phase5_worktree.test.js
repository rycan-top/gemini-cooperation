// Phase 5: git worktree isolation for Antigravity tasks.
// Cross-platform (runs in test:core on ubuntu/macos/windows); the fake-agy
// spawn portion is POSIX-only because a fake .exe cannot be scripted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cooperation-phase5-"));
process.env.MAC_MCP_WORKTREE_ROOT = path.join(tmpRoot, "worktrees");
process.env.MAC_MCP_AGY_TASKS_ROOT = path.join(tmpRoot, "agy-tasks");
process.env.MAC_MCP_WORKSPACE_STATE_PATH = path.join(tmpRoot, "workspace.json");
process.env.MAC_MCP_AUDIT_LOG = path.join(tmpRoot, "audit.jsonl");
process.env.MAC_MCP_CONTROL_STATE_PATH = path.join(tmpRoot, "control.json");

function readText(file) {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}
function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
function makeRepo(name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "app.txt"), "line1\nline2\n");
  execFileSync("git", ["-C", dir, "init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

const {
  createTaskWorktree, isManagedWorktreePath, manageTaskWorktree,
} = await import("../src/worktree.js");
const {
  resolveUseWorktree, runStartAntigravityTask, runGetAntigravityTaskStatus,
  runListAntigravityTasks, runManageAntigravityWorktree,
} = await import("../src/tools/antigravity.js");
const { getGitReviewSummary } = await import("../src/tools/workspace.js");
const { CODING_TOOLS, DESKTOP_TOOLS, checkGuardrails } = await import("../src/harness.js");

// ---- default policy ----
assert.equal(resolveUseWorktree({}), true, "edit mode defaults to worktree");
assert.equal(resolveUseWorktree({ mode: "plan" }), false, "plan defaults to main dir");
assert.equal(resolveUseWorktree({ use_worktree: false }), false, "explicit false (small task)");
assert.equal(resolveUseWorktree({ use_worktree: true, mode: "plan" }), true, "explicit true wins");
assert.ok(!CODING_TOOLS.has("manage_antigravity_worktree"), "heavy agy worktree tool moved out of lean coding tier to all");
assert.ok(!DESKTOP_TOOLS.has("manage_antigravity_worktree"), "manage tool not in desktop tier");
assert.equal(checkGuardrails("manage_antigravity_worktree", { worktree_path: "/tmp/x" }), null);
assert.ok(checkGuardrails("get_git_review_summary", { worktree_path: "/tmp/repo/.env" }),
  "guardrail still blocks sensitive worktree_path");

// ---- create: dirty main is reported, isolated, untouched ----
const repo = makeRepo("repo");
fs.writeFileSync(path.join(repo, "app.txt"), "line1\nMAIN DIRTY\n");
fs.writeFileSync(path.join(repo, "untracked-main.txt"), "main only\n");
const wt = await createTaskWorktree({ workspaceDir: repo, taskId: "agy_test1" });
assert.equal(wt.branch, "agy/task-agy_test1");
assert.ok(isManagedWorktreePath(wt.worktree_path), "worktree under managed root outside repo");
assert.ok(!wt.worktree_path.startsWith(repo + path.sep), "worktree not inside repo");
assert.equal(wt.main_dirty, true, "dirty main reported");
assert.ok(wt.main_dirty_files.length >= 2);
assert.equal(readText(path.join(wt.worktree_path, "app.txt")), "line1\nline2\n",
  "worktree cut from HEAD, does not contain main dirty change");
assert.ok(!fs.existsSync(path.join(wt.worktree_path, "untracked-main.txt")));
assert.equal(readText(path.join(repo, "app.txt")), "line1\nMAIN DIRTY\n", "main untouched");
assert.ok(!git(repo, ["status", "--porcelain"]).includes("worktrees"),
  "main git status does not report the external worktree");

// ---- review summary on worktree, incl. allowed-dirs exemption ----
fs.writeFileSync(path.join(wt.worktree_path, "app.txt"), "line1\nWORKTREE EDIT\n");
const meta1 = {
  task_id: "agy_test1", status: "completed", workspace_dir: repo,
  worktree_path: wt.worktree_path, worktree_branch: wt.branch,
  worktree_base_sha: wt.base_sha, repo_root: wt.repo_root,
};
const taskDir1 = path.join(process.env.MAC_MCP_AGY_TASKS_ROOT, "agy_test1");
fs.mkdirSync(taskDir1, { recursive: true });
fs.writeFileSync(path.join(taskDir1, "meta.json"), JSON.stringify(meta1));
const prevAllowed = process.env.MAC_MCP_ALLOWED_DIRS;
process.env.MAC_MCP_ALLOWED_DIRS = repo; // worktree is outside this
try {
  const review = await getGitReviewSummary({ worktree_path: wt.worktree_path });
  assert.ok(review.includes("Worktree:"), review);
  assert.ok(review.includes("agy/task-agy_test1"), review);
  assert.ok(review.includes("WORKTREE EDIT"), "review diff shows worktree edit");
  assert.ok(review.includes("git diff vs base"), "review includes diff vs base");
  await assert.rejects(
    () => getGitReviewSummary({ worktree_path: tmpRoot }),
    /outside MAC_MCP_ALLOWED_DIRS/,
    "non-managed outside path still blocked by path guard",
  );
} finally {
  if (prevAllowed === undefined) delete process.env.MAC_MCP_ALLOWED_DIRS;
  else process.env.MAC_MCP_ALLOWED_DIRS = prevAllowed;
}

// ---- unconfirmed merge changes nothing ----
const previewRes = await runManageAntigravityWorktree({ task_id: "agy_test1", action: "merge_and_cleanup" });
assert.equal(previewRes.ok, false);
assert.equal(previewRes.confirmation_required, true);
assert.equal(previewRes.preview.branch, "agy/task-agy_test1");
assert.ok(previewRes.preview.worktree_dirty_files.length >= 1);
assert.ok(fs.existsSync(wt.worktree_path), "unconfirmed: worktree kept");
assert.equal(readText(path.join(repo, "app.txt")), "line1\nMAIN DIRTY\n",
  "unconfirmed: main unchanged");

// ---- confirmed merge+cleanup: worktree edit lands, main dirty file preserved ----
// Restore main app.txt to HEAD first so the merge itself is clean; keep an
// unrelated dirty file to prove merge does not clobber main-dir work.
git(repo, ["checkout", "--", "app.txt"]);
const mergeRes = await runManageAntigravityWorktree({
  task_id: "agy_test1", action: "merge_and_cleanup", confirmed: true,
});
assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes));
assert.equal(mergeRes.merged, true);
assert.ok(mergeRes.worktree_commit, "uncommitted worktree edits committed before merge");
assert.equal(readText(path.join(repo, "app.txt")), "line1\nWORKTREE EDIT\n");
assert.equal(readText(path.join(repo, "untracked-main.txt")), "main only\n",
  "unrelated main dirty file preserved through merge");
assert.ok(!fs.existsSync(wt.worktree_path), "worktree removed after cleanup");
assert.equal(mergeRes.branch_deleted, "agy/task-agy_test1");
const meta1After = JSON.parse(readText(path.join(taskDir1, "meta.json")));
assert.equal(meta1After.worktree_status, "merged_and_cleaned", "meta records merge+cleanup");

// ---- conflict: stop, abort, report, keep branch+worktree ----
const repo2 = makeRepo("repo2");
const wt2 = await createTaskWorktree({ workspaceDir: repo2, taskId: "agy_test2" });
fs.writeFileSync(path.join(wt2.worktree_path, "app.txt"), "line1\nWORKTREE SIDE\n");
fs.writeFileSync(path.join(repo2, "app.txt"), "line1\nMAIN SIDE\n");
git(repo2, ["add", "-A"]);
git(repo2, ["commit", "-q", "-m", "main side"]);
const meta2 = {
  task_id: "agy_test2", status: "completed", workspace_dir: repo2,
  worktree_path: wt2.worktree_path, worktree_branch: wt2.branch,
  worktree_base_sha: wt2.base_sha, repo_root: wt2.repo_root,
};
const conflict = await manageTaskWorktree({ meta: meta2, action: "merge_and_cleanup", confirmed: true });
assert.equal(conflict.result.ok, false);
assert.equal(conflict.result.conflict, true);
assert.deepEqual(conflict.result.conflict_files, ["app.txt"]);
assert.equal(readText(path.join(repo2, "app.txt")), "line1\nMAIN SIDE\n",
  "conflict abort restores main");
assert.ok(!fs.existsSync(path.join(repo2, ".git", "MERGE_HEAD")), "no merge left in progress");
assert.ok(fs.existsSync(wt2.worktree_path), "conflict keeps worktree for manual resolution");
// cleanup-only confirmed discards it
const cleaned = await manageTaskWorktree({ meta: meta2, action: "cleanup", confirmed: true });
assert.equal(cleaned.result.ok, true, JSON.stringify(cleaned.result));
assert.ok(!fs.existsSync(wt2.worktree_path));
assert.equal(cleaned.result.branch_deleted, "agy/task-agy_test2");
assert.equal(cleaned.metaPatch.worktree_status, "cleaned");

// ---- non-git: explicit error, never silent ----
const plainDir = path.join(tmpRoot, "plain");
fs.mkdirSync(plainDir, { recursive: true });
await assert.rejects(
  () => createTaskWorktree({ workspaceDir: plainDir, taskId: "agy_test3" }),
  /not a git repository/,
);

// ---- fake agy end-to-end (POSIX only) ----
if (process.platform !== "win32") {
  const fakeAgy = path.join(tmpRoot, "fake-agy");
  fs.writeFileSync(fakeAgy,
    "#!/bin/sh\nprintf 'agy was here\\n' > agy-output.txt\n" +
    "printf '{\"status\":\"SUCCESS\",\"conversation_id\":\"conv-1\",\"response\":\"done\"}\\n'\n");
  fs.chmodSync(fakeAgy, 0o755);
  process.env.MAC_MCP_AGY_BIN = fakeAgy;
  const waitDone = async (taskId) => {
    for (let i = 0; i < 100; i += 1) {
      const st = await runGetAntigravityTaskStatus({ task_id: taskId });
      if (st.status !== "running") return st;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`task ${taskId} did not finish`);
  };

  // default-on isolation in a git repo with dirty main
  const repo3 = makeRepo("repo3");
  fs.writeFileSync(path.join(repo3, "app.txt"), "line1\nMAIN DIRTY\n");
  const started = await runStartAntigravityTask({
    workspace_dir: repo3, prompt: "do it", user_confirmed: true, notify: false,
  });
  assert.equal(started.ok, true);
  assert.equal(started.use_worktree, true, "default-on worktree");
  assert.ok(started.worktree_path && started.worktree_branch.startsWith("agy/task-"));
  assert.equal(started.main_dirty_at_start, true);
  assert.ok(started.worktree_warning.includes("does NOT contain"), started.worktree_warning);
  const done = await waitDone(started.task_id);
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(done.worktree_path, started.worktree_path, "status shows worktree");
  assert.ok(fs.existsSync(path.join(started.worktree_path, "agy-output.txt")), "agy ran in worktree");
  assert.ok(!fs.existsSync(path.join(repo3, "agy-output.txt")), "main dir not polluted by agy");
  assert.equal(readText(path.join(repo3, "app.txt")), "line1\nMAIN DIRTY\n");
  const listed = await runListAntigravityTasks({ limit: 5 });
  assert.ok(listed.some((r) => r.task_id === started.task_id && r.worktree_path === started.worktree_path),
    "list shows worktree");

  // multi-round: same conversation reuses the same worktree
  const resumed = await runStartAntigravityTask({
    workspace_dir: repo3, prompt: "continue", user_confirmed: true, notify: false,
    conversation_id: "conv-1",
  });
  assert.equal(resumed.worktree_path, started.worktree_path, "conversation reuses worktree");
  assert.equal(resumed.worktree_reused, true);
  await waitDone(resumed.task_id);

  // explicit use_worktree=true on non-git: error, task not started
  await assert.rejects(
    () => runStartAntigravityTask({
      workspace_dir: plainDir, prompt: "x", user_confirmed: true, notify: false, use_worktree: true,
    }),
    /worktree creation failed, task NOT started/,
  );
  // default-on on non-git: explicit fallback warning, runs in main dir
  const fallback = await runStartAntigravityTask({
    workspace_dir: plainDir, prompt: "x", user_confirmed: true, notify: false,
  });
  assert.equal(fallback.worktree_path, null);
  assert.ok(fallback.worktree_warning.includes("runs in the main directory"), fallback.worktree_warning);
  const fbDone = await waitDone(fallback.task_id);
  assert.equal(fbDone.status, "completed");
  assert.ok(fs.existsSync(path.join(plainDir, "agy-output.txt")), "fallback ran in main dir");

  // use_worktree=false: direct main-dir run, no warning
  const direct = await runStartAntigravityTask({
    workspace_dir: repo3, prompt: "small", user_confirmed: true, notify: false, use_worktree: false,
  });
  assert.equal(direct.worktree_path, null);
  assert.equal(direct.worktree_warning, undefined);
  await waitDone(direct.task_id);
  assert.ok(fs.existsSync(path.join(repo3, "agy-output.txt")), "use_worktree=false edits main dir");
  delete process.env.MAC_MCP_AGY_BIN;
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* windows locks */ }
console.log("phase5_worktree.test.js: all assertions passed");
