// Phase 5: git worktree isolation for Antigravity CLI tasks.
//
// Worktrees live OUTSIDE the user's repository, under
//   ~/.gemini/mac-mcp-run/worktrees/<repo>-<taskId>
// (next to the agy task state), so they never pollute the main repo's
// `git status`, need no .gitignore edits, and survive reboots until the
// user explicitly merges/cleans them. Override with MAC_MCP_WORKTREE_ROOT
// (tests). Task state root override: MAC_MCP_AGY_TASKS_ROOT.
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { homeDir, resolveGit } from "./platform.js";

const execFileAsync = promisify(execFile);

export const WORKTREE_BRANCH_RE = /^agy\/task-[A-Za-z0-9_-]+$/;

export function getAgyTasksRoot() {
  const custom = process.env.MAC_MCP_AGY_TASKS_ROOT?.trim();
  if (custom) return path.resolve(custom);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "agy-tasks");
}

export function getWorktreeRoot() {
  const custom = process.env.MAC_MCP_WORKTREE_ROOT?.trim();
  if (custom) return path.resolve(custom);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "worktrees");
}

function normalizeForCompare(p) {
  const resolved = path.resolve(String(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** True when `p` is inside the managed worktree root created by this tool. */
export function isManagedWorktreePath(p) {
  if (!p || typeof p !== "string") return false;
  const root = normalizeForCompare(getWorktreeRoot());
  const target = normalizeForCompare(p);
  return target === root || target.startsWith(root + path.sep);
}

async function readAllTaskMetas() {
  const root = getAgyTasksRoot();
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const metas = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(root, entry.name, "meta.json"), "utf8"));
      metas.push({ taskDir: path.join(root, entry.name), meta });
    } catch { /* unreadable task dir */ }
  }
  metas.sort((a, b) => String(b.meta.started_at || "").localeCompare(String(a.meta.started_at || "")));
  return metas;
}

/** Find a recorded task meta by its worktree path (exact, path-normalized). */
export async function findTaskMetaByWorktreePath(worktreePath) {
  const target = normalizeForCompare(worktreePath);
  for (const { taskDir, meta } of await readAllTaskMetas()) {
    if (meta.worktree_path && normalizeForCompare(meta.worktree_path) === target) {
      return { taskDir, meta };
    }
  }
  return null;
}

/** Latest recorded task meta for an agy conversation (multi-round reuse). */
export async function findTaskMetaByConversation(conversationId) {
  if (!conversationId) return null;
  for (const { taskDir, meta } of await readAllTaskMetas()) {
    if (meta.conversation_id === conversationId && meta.worktree_path) {
      return { taskDir, meta };
    }
  }
  return null;
}

/**
 * A worktree path is allowed past the workspace path guard only when this
 * tool created it: under the managed root, or recorded in a task meta.
 */
export async function isRecordedWorktreePath(p) {
  if (isManagedWorktreePath(p)) return true;
  return Boolean(await findTaskMetaByWorktreePath(p));
}

export async function gitResult(cwd, args, { timeout = 60_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(resolveGit(), ["-C", cwd, ...args], {
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout || "").trimEnd(),
      stderr: String(err.stderr || err.message || "").trimEnd(),
    };
  }
}

export async function gitOrThrow(cwd, args, label) {
  const res = await gitResult(cwd, args);
  if (res.code !== 0) {
    throw new Error(`${label} failed: ${res.stderr || res.stdout || `git exited ${res.code}`}`);
  }
  return res.stdout;
}

function realpathSafe(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export async function getRepoInfo(workspaceDir) {
  const top = await gitResult(workspaceDir, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.stdout) return null;
  const repoRoot = top.stdout.trim();
  const head = await gitResult(repoRoot, ["rev-parse", "HEAD"]);
  if (head.code !== 0 || !head.stdout) {
    return { repoRoot, headSha: null, branch: null, dirtyFiles: [] };
  }
  const branchRes = await gitResult(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const statusRes = await gitResult(repoRoot, ["status", "--porcelain"]);
  return {
    repoRoot,
    headSha: head.stdout.trim(),
    branch: branchRes.stdout.trim() || null,
    dirtyFiles: statusRes.stdout ? statusRes.stdout.split("\n").filter(Boolean) : [],
  };
}

function sanitizeRepoName(name) {
  return String(name || "repo").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
}

/**
 * Create an isolated branch + worktree for a task, cut from the main
 * repo's current HEAD. Uncommitted changes in the main directory are NOT
 * included; they are reported back so the caller can warn explicitly.
 * Throws (never silently falls back) -- the caller decides fallback policy.
 */
export async function createTaskWorktree({ workspaceDir, taskId }) {
  const info = await getRepoInfo(workspaceDir);
  if (!info) {
    throw new Error(`not a git repository: ${workspaceDir} (worktree isolation requires git)`);
  }
  if (!info.headSha) {
    throw new Error(`git repository has no commits yet (no HEAD): ${info.repoRoot}`);
  }
  const branch = `agy/task-${taskId}`;
  const worktreePath = path.join(
    getWorktreeRoot(),
    `${sanitizeRepoName(path.basename(info.repoRoot))}-${taskId}`,
  );
  if (fs.existsSync(worktreePath)) {
    throw new Error(`worktree path already exists: ${worktreePath}`);
  }
  await fsp.mkdir(getWorktreeRoot(), { recursive: true });
  await gitOrThrow(info.repoRoot, ["worktree", "add", "-b", branch, worktreePath, info.headSha],
    `git worktree add (${branch})`);
  // Run in the same subdirectory of the worktree the user pointed at.
  const rel = path.relative(realpathSafe(info.repoRoot), realpathSafe(workspaceDir));
  const runDir = rel && !rel.startsWith("..") ? path.join(worktreePath, rel) : worktreePath;
  return {
    worktree_path: worktreePath,
    branch,
    repo_root: info.repoRoot,
    base_sha: info.headSha,
    base_branch: info.branch,
    main_dirty: info.dirtyFiles.length > 0,
    main_dirty_files: info.dirtyFiles,
    run_dir: runDir,
    reused: false,
  };
}

/** Reuse a previous task's worktree for a multi-round conversation. */
export async function reuseTaskWorktree({ workspaceDir, meta }) {
  if (!meta?.worktree_path || !fs.existsSync(meta.worktree_path)) return null;
  const branchRes = await gitResult(meta.worktree_path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branchRes.code !== 0 || branchRes.stdout.trim() !== meta.worktree_branch) return null;
  const info = await getRepoInfo(workspaceDir);
  const rel = meta.repo_root
    ? path.relative(realpathSafe(meta.repo_root), realpathSafe(workspaceDir))
    : "";
  return {
    worktree_path: meta.worktree_path,
    branch: meta.worktree_branch,
    repo_root: meta.repo_root || info?.repoRoot || workspaceDir,
    base_sha: meta.worktree_base_sha || null,
    base_branch: meta.worktree_base_branch || info?.branch || null,
    main_dirty: Boolean(info?.dirtyFiles?.length),
    main_dirty_files: info?.dirtyFiles || [],
    run_dir: rel && !rel.startsWith("..") ? path.join(meta.worktree_path, rel) : meta.worktree_path,
    reused: true,
  };
}

async function resolveMainRepoRoot(meta) {
  if (meta.repo_root && fs.existsSync(meta.repo_root)) return meta.repo_root;
  if (meta.worktree_path && fs.existsSync(meta.worktree_path)) {
    const common = await gitResult(meta.worktree_path, ["rev-parse", "--git-common-dir"]);
    if (common.code === 0 && common.stdout) {
      const commonAbs = path.isAbsolute(common.stdout)
        ? common.stdout
        : path.resolve(meta.worktree_path, common.stdout);
      if (path.basename(commonAbs) === ".git") return path.dirname(commonAbs);
    }
  }
  if (meta.workspace_dir) {
    const info = await getRepoInfo(meta.workspace_dir);
    if (info) return info.repoRoot;
  }
  return null;
}

async function worktreePreview(meta, mainRoot) {
  const worktreeExists = Boolean(meta.worktree_path && fs.existsSync(meta.worktree_path));
  let dirtyFiles = [];
  if (worktreeExists) {
    const st = await gitResult(meta.worktree_path, ["status", "--porcelain"]);
    dirtyFiles = st.stdout ? st.stdout.split("\n").filter(Boolean) : [];
  }
  let mainBranch = null;
  let mainDirtyFiles = [];
  let commitsAhead = null;
  let diffStat = "";
  if (mainRoot) {
    const br = await gitResult(mainRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    mainBranch = br.stdout.trim() || null;
    const st = await gitResult(mainRoot, ["status", "--porcelain"]);
    mainDirtyFiles = st.stdout ? st.stdout.split("\n").filter(Boolean) : [];
    if (meta.worktree_branch) {
      const count = await gitResult(mainRoot, ["rev-list", "--count", `HEAD..${meta.worktree_branch}`]);
      if (count.code === 0) commitsAhead = Number(count.stdout.trim());
      const stat = await gitResult(mainRoot, ["diff", "--stat", `HEAD...${meta.worktree_branch}`]);
      diffStat = stat.stdout;
    }
  }
  return {
    worktree_path: meta.worktree_path || null,
    worktree_exists: worktreeExists,
    branch: meta.worktree_branch || null,
    repo_root: mainRoot,
    main_branch: mainBranch,
    main_dirty_files: mainDirtyFiles,
    worktree_dirty_files: dirtyFiles,
    commits_ahead_of_main: commitsAhead,
    diff_stat_vs_main: diffStat || null,
  };
}

/**
 * Merge and/or clean up a task worktree. Destructive: without
 * confirmed=true this only returns a preview and changes nothing.
 * Merge conflicts abort the merge (main restored), keep branch+worktree,
 * and report the conflicted files -- never force-resolved.
 * Returns { result, metaPatch }.
 */
export async function manageTaskWorktree({ meta, action, confirmed = false, isRunning = false }) {
  const branch = meta.worktree_branch || null;
  const worktreePath = meta.worktree_path || null;
  if (!worktreePath && !branch) {
    return { result: { ok: false, error: "This task has no worktree (it ran in the main directory)." }, metaPatch: {} };
  }
  if (branch && !WORKTREE_BRANCH_RE.test(branch)) {
    return { result: { ok: false, error: `Refusing to manage non-agy branch: ${branch}` }, metaPatch: {} };
  }
  if (worktreePath && !isManagedWorktreePath(worktreePath)) {
    const recorded = await findTaskMetaByWorktreePath(worktreePath);
    if (!recorded) {
      return { result: { ok: false, error: `Refusing to manage worktree not created by this tool: ${worktreePath}` }, metaPatch: {} };
    }
  }
  const mainRoot = await resolveMainRepoRoot(meta);
  if (!mainRoot) {
    return { result: { ok: false, error: "Could not locate the main repository for this worktree." }, metaPatch: {} };
  }
  const preview = await worktreePreview(meta, mainRoot);

  if (confirmed !== true) {
    return {
      result: {
        ok: false,
        confirmation_required: true,
        action,
        message:
          `Confirmation required before ${action}. Show the user this preview (branch, worktree, dirty files, diff stat) ` +
          `and only re-call with confirmed=true after they explicitly agree. Nothing has been changed.`,
        preview,
      },
      metaPatch: {},
    };
  }
  if (isRunning) {
    return { result: { ok: false, error: "Task is still running; wait for it to finish or cancel it before merge/cleanup.", preview }, metaPatch: {} };
  }

  const metaPatch = {};
  const result = { ok: true, action, preview };
  const wantsMerge = action === "merge" || action === "merge_and_cleanup";
  const wantsCleanup = action === "cleanup" || action === "merge_and_cleanup";

  if (wantsMerge) {
    if (!branch) return { result: { ok: false, error: "No worktree branch recorded; cannot merge.", preview }, metaPatch: {} };
    if (!preview.main_branch || preview.main_branch === "HEAD") {
      return { result: { ok: false, error: "Main repository is in detached HEAD state; check out a branch before merging.", preview }, metaPatch: {} };
    }
    // Commit uncommitted worktree edits first, otherwise the branch merge
    // would silently miss the agent's actual changes.
    if (preview.worktree_exists && preview.worktree_dirty_files.length) {
      await gitOrThrow(worktreePath, ["add", "-A"], "git add (worktree)");
      const staged = await gitResult(worktreePath, ["diff", "--cached", "--quiet"]);
      if (staged.code !== 0) {
        const email = await gitResult(worktreePath, ["config", "user.email"]);
        const identity = email.code === 0 && email.stdout
          ? []
          : ["-c", "user.name=Gemini Cooperation", "-c", "user.email=gemini-cooperation@localhost"];
        const msg = `agy task ${meta.task_id || branch}: worktree changes`;
        await gitOrThrow(worktreePath, [...identity, "commit", "-m", msg], "git commit (worktree)");
        const sha = await gitResult(worktreePath, ["rev-parse", "HEAD"]);
        result.worktree_commit = sha.stdout.trim();
        metaPatch.worktree_commit = result.worktree_commit;
      }
    }
    const aheadRes = await gitResult(mainRoot, ["rev-list", "--count", `HEAD..${branch}`]);
    const ahead = aheadRes.code === 0 ? Number(aheadRes.stdout.trim()) : null;
    if (ahead === 0) {
      result.merged = false;
      result.nothing_to_merge = true;
      result.message = `Branch ${branch} has no commits ahead of ${preview.main_branch}; nothing to merge.`;
    } else {
      const mergeRes = await gitResult(mainRoot, [
        "merge", "--no-ff", "-m", `Merge agy task ${meta.task_id || ""} (${branch})`.trim(), branch,
      ]);
      if (mergeRes.code !== 0) {
        const unmerged = await gitResult(mainRoot, ["diff", "--name-only", "--diff-filter=U"]);
        const conflictFiles = unmerged.stdout ? unmerged.stdout.split("\n").filter(Boolean) : [];
        await gitResult(mainRoot, ["merge", "--abort"]);
        return {
          result: {
            ok: false,
            conflict: true,
            action,
            error:
              `Merge of ${branch} into ${preview.main_branch} conflicted; merge aborted, main directory restored, ` +
              `branch and worktree kept for manual resolution.`,
            conflict_files: conflictFiles,
            git_output: [mergeRes.stdout, mergeRes.stderr].filter(Boolean).join("\n"),
            preview,
          },
          metaPatch,
        };
      }
      const headSha = await gitResult(mainRoot, ["rev-parse", "HEAD"]);
      result.merged = true;
      result.merge_commit = headSha.stdout.trim();
      result.merged_into = preview.main_branch;
      metaPatch.worktree_status = "merged";
      metaPatch.merged_at = new Date().toISOString();
      metaPatch.merge_commit = result.merge_commit;
    }
  }

  if (wantsCleanup) {
    if (preview.worktree_exists) {
      // confirmed=true is the user's explicit go-ahead, including discarding
      // uncommitted worktree edits on a cleanup-only action.
      const rm = await gitResult(mainRoot, ["worktree", "remove", "--force", worktreePath]);
      if (rm.code !== 0 && fs.existsSync(worktreePath)) {
        return {
          result: { ...result, ok: false, error: `Failed to remove worktree: ${rm.stderr || rm.stdout}` },
          metaPatch,
        };
      }
      result.worktree_removed = true;
    } else {
      await gitResult(mainRoot, ["worktree", "prune"]);
      result.worktree_removed = false;
      result.worktree_already_gone = true;
    }
    if (branch) {
      const delFlag = wantsMerge ? "-d" : "-D";
      const del = await gitResult(mainRoot, ["branch", delFlag, branch]);
      if (del.code === 0) {
        result.branch_deleted = branch;
      } else {
        result.branch_kept = branch;
        result.branch_delete_error = del.stderr || del.stdout;
      }
    }
    metaPatch.worktree_status = wantsMerge && result.merged ? "merged_and_cleaned" : "cleaned";
    metaPatch.cleaned_at = new Date().toISOString();
  }

  if (!result.message) {
    result.message = wantsMerge && result.merged
      ? `Merged ${branch} into ${result.merged_into} (${result.merge_commit}).${wantsCleanup ? " Worktree and branch cleaned up." : " Worktree kept; clean up explicitly when done."}`
      : wantsCleanup
        ? `Cleaned up worktree ${worktreePath}${result.branch_deleted ? ` and branch ${result.branch_deleted}` : ""}.`
        : "Done.";
  }
  return { result, metaPatch };
}
