import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveGit, homeDir } from "../platform.js";
import { promisify } from "node:util";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";
import { findTaskMetaByWorktreePath, isRecordedWorktreePath } from "../worktree.js";

const execFileAsync = promisify(execFile);
function getWorkspaceStatePath() {
  const custom = process.env.MAC_MCP_WORKSPACE_STATE_PATH?.trim();
  if (custom) return resolvePath(custom);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "workspace.json");
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export function readWorkspaceStateSync() {
  try {
    return JSON.parse(fs.readFileSync(getWorkspaceStatePath(), "utf8"));
  } catch {
    return { activeWorkspace: null, recentWorkspaces: [] };
  }
}

export async function setActiveWorkspaceDirect(workspace_dir, label) {
  const resolved = resolvePath(workspace_dir);
  assertPathAllowed(resolved);
  const st = await fsp.stat(resolved).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }

  const state = readWorkspaceStateSync();
  const recent = Array.isArray(state.recentWorkspaces) ? state.recentWorkspaces : [];
  const filtered = recent.filter((item) => item.path !== resolved);
  filtered.unshift({
    path: resolved,
    label: label || path.basename(resolved),
    updatedAt: new Date().toISOString(),
  });

  const nextState = {
    activeWorkspace: resolved,
    activeLabel: label || path.basename(resolved),
    updatedAt: new Date().toISOString(),
    recentWorkspaces: filtered.slice(0, 15),
  };
  await writeWorkspaceState(nextState);

  const [hasPlan, hasHandoff] = await Promise.all([
    fileExists(path.join(resolved, "PLAN.md")),
    fileExists(path.join(resolved, "HANDOFF.md")),
  ]);

  return {
    active_workspace: resolved,
    label: nextState.activeLabel,
    has_plan_md: hasPlan,
    has_handoff_md: hasHandoff,
    recent_workspaces: nextState.recentWorkspaces,
  };
}

export async function getActiveWorkspaceInfo() {
  const state = readWorkspaceStateSync();
  if (!state.activeWorkspace) {
    return {
      active_workspace: null,
      label: "",
      git_branch: null,
      is_git_repo: false,
      dirty_count: 0,
      has_plan_md: false,
      has_handoff_md: false,
      recent_workspaces: state.recentWorkspaces || [],
    };
  }

  const ws = state.activeWorkspace;
  const [hasPlan, hasHandoff] = await Promise.all([
    fileExists(path.join(ws, "PLAN.md")),
    fileExists(path.join(ws, "HANDOFF.md")),
  ]);

  let gitBranch = null;
  let dirtyCount = 0;
  let isGitRepo = false;
  try {
    const { stdout: brOut } = await execFileAsync(resolveGit(), ["-C", ws, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 4000,
    });
    gitBranch = brOut.trim();
    isGitRepo = true;
    const { stdout: stOut } = await execFileAsync(resolveGit(), ["-C", ws, "status", "--short"], {
      timeout: 4000,
    });
    dirtyCount = stOut.split("\n").filter((l) => l.trim()).length;
  } catch {
    // not a git repo
  }

  return {
    active_workspace: ws,
    label: state.activeLabel || path.basename(ws),
    git_branch: gitBranch,
    is_git_repo: isGitRepo,
    dirty_count: dirtyCount,
    has_plan_md: hasPlan,
    has_handoff_md: hasHandoff,
    plan_path: path.join(ws, "PLAN.md"),
    handoff_path: path.join(ws, "HANDOFF.md"),
    recent_workspaces: state.recentWorkspaces || [],
  };
}

async function writeWorkspaceState(state) {
  const target = getWorkspaceStatePath();
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fsp.rename(tmp, target);
}

/**
 * Resolve an explicit workspace_dir or fall back to the saved active workspace.
 */
export function getEffectiveWorkspaceDir(workspaceDirInput) {
  if (workspaceDirInput && workspaceDirInput.trim()) {
    const resolved = resolvePath(workspaceDirInput.trim());
    assertPathAllowed(resolved);
    return resolved;
  }
  const state = readWorkspaceStateSync();
  if (state.activeWorkspace) {
    const resolved = resolvePath(state.activeWorkspace);
    assertPathAllowed(resolved);
    return resolved;
  }
  throw new Error(
    "No workspace_dir provided and no active workspace is set. Call set_active_workspace first or pass workspace_dir explicitly.",
  );
}

async function fileExists(filePath) {
  try {
    const st = await fsp.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

export function registerWorkspaceTools(server) {
  server.tool(
    "set_active_workspace",
    "Set the active shared project workspace directory.",
    {
      workspace_dir: z.string().min(1).describe("Project directory path"),
      label: z.string().optional(),
    },
    WRITE_ANNOTATIONS,
    async ({ workspace_dir, label }) => {
      try {
        const resolved = resolvePath(workspace_dir);
        assertPathAllowed(resolved);
        const st = await fsp.stat(resolved).catch(() => null);
        if (!st || !st.isDirectory()) {
          return textResult(`Directory does not exist: ${resolved}`, true);
        }

        const state = readWorkspaceStateSync();
        const recent = Array.isArray(state.recentWorkspaces) ? state.recentWorkspaces : [];
        const filtered = recent.filter((item) => item.path !== resolved);
        filtered.unshift({
          path: resolved,
          label: label || path.basename(resolved),
          updatedAt: new Date().toISOString(),
        });

        const nextState = {
          activeWorkspace: resolved,
          activeLabel: label || path.basename(resolved),
          updatedAt: new Date().toISOString(),
          recentWorkspaces: filtered.slice(0, 15),
        };
        await writeWorkspaceState(nextState);

        const [hasPlan, hasHandoff] = await Promise.all([
          fileExists(path.join(resolved, "PLAN.md")),
          fileExists(path.join(resolved, "HANDOFF.md")),
        ]);

        return textResult(
          JSON.stringify({
            active_workspace: resolved,
            label: nextState.activeLabel,
            has_plan_md: hasPlan,
            has_handoff_md: hasHandoff,
          }),
        );
      } catch (err) {
        return textResult(`Error setting active workspace: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_active_workspace",
    "Get the active workspace directory, git branch, and PLAN.md / HANDOFF.md presence.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        const state = readWorkspaceStateSync();
        if (!state.activeWorkspace) {
          return textResult(
            JSON.stringify({
              active_workspace: null,
              hint: "Call set_active_workspace(workspace_dir) to bind your current project folder.",
              recent_workspaces: state.recentWorkspaces || [],
            }),
          );
        }

        const ws = state.activeWorkspace;
        const [hasPlan, hasHandoff] = await Promise.all([
          fileExists(path.join(ws, "PLAN.md")),
          fileExists(path.join(ws, "HANDOFF.md")),
        ]);

        let gitBranch = null;
        try {
          const { stdout } = await execFileAsync(resolveGit(), ["-C", ws, "rev-parse", "--abbrev-ref", "HEAD"], {
            timeout: 5000,
          });
          gitBranch = stdout.trim();
        } catch {
          // not a git repo
        }

        return textResult(
          JSON.stringify({
            active_workspace: ws,
            label: state.activeLabel || path.basename(ws),
            git_branch: gitBranch,
            has_plan_md: hasPlan,
            has_handoff_md: hasHandoff,
            plan_path: path.join(ws, "PLAN.md"),
            handoff_path: path.join(ws, "HANDOFF.md"),
            recent_workspaces: state.recentWorkspaces || [],
          }),
        );
      } catch (err) {
        return textResult(`Error reading active workspace: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "read_handoff",
    "Read HANDOFF.md (and optionally PLAN.md) from the workspace.",
    {
      workspace_dir: z.string().optional(),
      include_plan: z.boolean().optional().default(true),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ workspace_dir, include_plan }) => {
      try {
        const ws = getEffectiveWorkspaceDir(workspace_dir);
        const handoffPath = path.join(ws, "HANDOFF.md");
        const planPath = path.join(ws, "PLAN.md");

        const sections = [`Workspace: ${ws}`];

        if (await fileExists(handoffPath)) {
          const content = await fsp.readFile(handoffPath, "utf8");
          sections.push(`=== HANDOFF.md (${handoffPath}) ===\n${content}`);
        } else {
          sections.push(`=== HANDOFF.md ===\n(not found)`);
        }

        if (include_plan) {
          if (await fileExists(planPath)) {
            const plan = await fsp.readFile(planPath, "utf8");
            sections.push(`=== PLAN.md (${planPath}) ===\n${plan}`);
          } else {
            sections.push(`=== PLAN.md ===\n(not found)`);
          }
        }

        return textResult(truncateText(sections.join("\n\n")));
      } catch (err) {
        return textResult(`Error reading handoff files: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "write_handoff",
    "Write/update HANDOFF.md in the workspace with structured progress.",
    {
      workspace_dir: z.string().optional(),
      updated_by: z.enum(["Gemini.app", "Antigravity", "User"]).optional().default("Gemini.app"),
      goal: z.string().min(1),
      completed: z.array(z.string()).optional().default([]),
      in_progress: z.array(z.string()).optional().default([]),
      next_steps: z.array(z.string()).optional().default([]),
      verification: z.string().optional().default(""),
      notes: z.string().optional().default(""),
    },
    WRITE_ANNOTATIONS,
    async ({ workspace_dir, updated_by, goal, completed, in_progress, next_steps, verification, notes }) => {
      try {
        const ws = getEffectiveWorkspaceDir(workspace_dir);
        const handoffPath = path.join(ws, "HANDOFF.md");
        const formatList = (arr) => (arr && arr.length ? arr.map((x) => `- ${x}`).join("\n") : "- (none)");

        const md = [
          `# HANDOFF`,
          ``,
          `- **Updated At**: ${new Date().toISOString()}`,
          `- **Updated By**: ${updated_by}`,
          `- **Workspace**: \`${ws}\``,
          ``,
          `## Goal`,
          goal,
          ``,
          `## Completed`,
          formatList(completed),
          ``,
          `## In Progress`,
          formatList(in_progress),
          ``,
          `## Next Steps`,
          formatList(next_steps),
          ``,
          `## Verification`,
          verification || "(not run yet)",
          ``,
          `## Notes / Context`,
          notes || "(none)",
          ``,
        ].join("\n");

        await fsp.writeFile(handoffPath, md, "utf8");
        return textResult(`Updated ${handoffPath} (${Buffer.byteLength(md, "utf8")} bytes).`);
      } catch (err) {
        return textResult(`Error writing HANDOFF.md: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_git_review_summary",
    "Read-only git status/diff/history review (workspace or worktree). Defaults to compact stats (include_diff=false) and excludes lock/minified/map/svg noise; pass include_diff=true (+ files) or recent_commits/commit_ref for details.",
    {
      workspace_dir: z.string().optional(),
      worktree_path: z.string().optional().describe("Isolated worktree path (takes precedence)"),
      include_diff: z.boolean().optional().default(false).describe("Include patch diff (default false)"),
      files: z.array(z.string()).max(50).optional().describe("Filter diff to specific paths"),
      exclude_noisy: z.boolean().optional().default(true).describe("Exclude lock/min/map/svg from diff"),
      recent_commits: z.number().int().min(0).max(20).optional().default(0).describe("Show last N commits (--oneline)"),
      commit_ref: z.string().optional().describe("Read-only git show for a commit/range (e.g. HEAD~1)"),
      max_diff_chars: z.number().int().min(1000).max(80_000).optional().default(12_000),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ workspace_dir, worktree_path, include_diff, files, exclude_noisy, recent_commits, commit_ref, max_diff_chars }) => {
      try {
        return textResult(
          await getGitReviewSummary({
            workspace_dir,
            worktree_path,
            include_diff,
            files,
            exclude_noisy,
            recent_commits,
            commit_ref,
            max_diff_chars,
          }),
        );
      } catch (err) {
        return textResult(`Error reading git review summary: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "project_bootstrap",
    "One-shot workspace orientation: returns active workspace, git branch/status/recent commits, top-level entries, package.json scripts, and 60/40 head-tail summaries of HANDOFF.md & PLAN.md in a SINGLE call. Call this first instead of chaining 4-5 discovery calls.",
    {
      workspace_dir: z.string().optional().describe("Optional workspace path (defaults to active workspace)"),
      include_plan: z.boolean().optional().default(true).describe("Include PLAN.md summary if present"),
      max_doc_chars: z.number().int().min(400).max(8000).optional().default(1800).describe("Max chars per doc summary"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ workspace_dir, include_plan = true, max_doc_chars = 1800 }) => {
      try {
        const ws = getEffectiveWorkspaceDir(workspace_dir);
        const gitBin = resolveGit();
        const runGit = async (args) => {
          try {
            const { stdout } = await execFileAsync(gitBin, args, { cwd: ws, timeout: 5000, maxBuffer: 512 * 1024 });
            return String(stdout || "").trimEnd();
          } catch {
            return "";
          }
        };
        const sliceHeadTail = (raw, limit) => {
          const text = String(raw || "").trim();
          if (!text || text.length <= limit) return text;
          const headLen = Math.floor(limit * 0.6);
          const tailLen = Math.max(80, limit - headLen - 40);
          return `${text.slice(0, headLen).trimEnd()}\n... [omitted ${text.length - headLen - tailLen} chars] ...\n${text.slice(-tailLen).trimStart()}`;
        };

        const [branch, statusShort, recentCommits, entries, pkgRaw, handoffRaw, planRaw] = await Promise.all([
          runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
          runGit(["status", "--short"]),
          runGit(["log", "-n5", "--oneline"]),
          fsp.readdir(ws, { withFileTypes: true }).catch(() => []),
          fsp.readFile(path.join(ws, "package.json"), "utf8").catch(() => ""),
          fsp.readFile(path.join(ws, "HANDOFF.md"), "utf8").catch(() => ""),
          include_plan ? fsp.readFile(path.join(ws, "PLAN.md"), "utf8").catch(() => "") : Promise.resolve(""),
        ]);

        const topEntries = entries
          .filter((e) => !e.name.startsWith(".") || e.name === ".env.example")
          .filter((e) => !["node_modules", "dist", "build", ".git"].includes(e.name))
          .slice(0, 40)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));

        let pkgSummary = null;
        if (pkgRaw) {
          try {
            const pkg = JSON.parse(pkgRaw);
            pkgSummary = {
              name: pkg.name || "",
              version: pkg.version || "",
              scripts: pkg.scripts ? Object.keys(pkg.scripts).slice(0, 20) : [],
            };
          } catch {
            pkgSummary = null;
          }
        }

        const payload = {
          ok: true,
          workspace: ws,
          branch: branch || "(not a git repo)",
          git_status_short: statusShort ? statusShort.split("\n").slice(0, 30) : [],
          recent_commits: recentCommits ? recentCommits.split("\n") : [],
          top_level_entries: topEntries,
          package: pkgSummary,
          handoff_summary: handoffRaw ? sliceHeadTail(handoffRaw, max_doc_chars) : "",
          plan_summary: planRaw ? sliceHeadTail(planRaw, max_doc_chars) : "",
        };
        payload.context_version = crypto
          .createHash("sha256")
          .update(JSON.stringify({ w: payload.workspace, b: payload.branch, s: payload.git_status_short, h: payload.handoff_summary }))
          .digest("hex")
          .slice(0, 12);
        return textResult(JSON.stringify(payload));
      } catch (err) {
        return textResult(JSON.stringify({ ok: false, error: err.message }), true);
      }
    },
  );
}

const NOISY_DIFF_PATHSPECS = [
  ":(exclude)package-lock.json",
  ":(exclude)yarn.lock",
  ":(exclude)pnpm-lock.yaml",
  ":(exclude)*.lock",
  ":(exclude)*.min.js",
  ":(exclude)*.min.css",
  ":(exclude)*.map",
  ":(exclude)*.svg",
];

function buildDiffPathspecArgs(files, excludeNoisy) {
  const specs = [];
  if (Array.isArray(files) && files.length > 0) {
    for (const f of files) {
      const clean = String(f || "").trim();
      if (clean && !clean.startsWith("-")) specs.push(clean);
    }
  }
  if (excludeNoisy !== false) {
    specs.push(...NOISY_DIFF_PATHSPECS);
  }
  return specs.length ? ["--", ...specs] : [];
}

/**
 * Git review summary for the main workspace or an isolated task worktree.
 * A managed/recorded worktree path is explicitly allowed past the
 * MAC_MCP_ALLOWED_DIRS guard (it lives outside the repo by design); any
 * other path still goes through assertPathAllowed. Only worktrees this
 * tool created get the exemption.
 */
export async function getGitReviewSummary({
  workspace_dir,
  worktree_path,
  include_diff = true,
  files = null,
  exclude_noisy = true,
  recent_commits = 0,
  commit_ref = "",
  max_diff_chars = 12_000,
} = {}) {
  let ws;
  let baseSha = null;
  let isWorktree = false;
  if (worktree_path && worktree_path.trim()) {
    ws = resolvePath(worktree_path.trim());
    if (!(await isRecordedWorktreePath(ws))) assertPathAllowed(ws);
    const found = await findTaskMetaByWorktreePath(ws);
    baseSha = found?.meta?.worktree_base_sha || null;
    isWorktree = true;
  } else {
    ws = getEffectiveWorkspaceDir(workspace_dir);
  }
  const runGit = async (args) => {
    const { stdout } = await execFileAsync(resolveGit(), ["-C", ws, ...args], {
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trimEnd();
  };

  const pathspecArgs = buildDiffPathspecArgs(files, exclude_noisy);
  const [branch, status, stat, stagedStat] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(["status", "--short"]),
    runGit(["diff", "--stat", ...pathspecArgs]),
    runGit(["diff", "--cached", "--stat", ...pathspecArgs]),
  ]);

  const parts = [
    isWorktree ? `Worktree: ${ws}` : `Repository: ${ws}`,
    `Branch: ${branch}`,
    ...(baseSha ? [`Base commit: ${baseSha}`] : []),
    `\n--- git status --short ---\n${status || "(clean)"}`,
    `\n--- git diff --stat (unstaged) ---\n${stat || "(none)"}`,
  ];
  if (stagedStat) {
    parts.push(`\n--- git diff --cached --stat (staged) ---\n${stagedStat}`);
  }

  if (recent_commits > 0) {
    const logOut = await runGit(["log", `-n${Math.min(20, Math.max(1, recent_commits))}`, "--oneline", "--decorate"]).catch(() => "");
    if (logOut) parts.push(`\n--- recent commits ---\n${logOut}`);
  }

  const cleanRef = String(commit_ref || "").trim();
  if (cleanRef) {
    if (cleanRef.startsWith("-") || /[\s;&|`]/.test(cleanRef)) {
      throw new Error(`Invalid commit_ref "${cleanRef}"`);
    }
    const showArgs = include_diff
      ? ["show", "--stat", "--patch", cleanRef, ...pathspecArgs]
      : ["show", "--stat", "--format=medium", cleanRef, ...pathspecArgs];
    const showOut = await runGit(showArgs);
    if (showOut) parts.push(`\n--- git show ${cleanRef} ---\n${truncateText(showOut, max_diff_chars)}`);
  }

  if (include_diff) {
    if (baseSha) {
      // Committed + staged + unstaged tracked changes vs the base the
      // worktree was cut from (untracked files show in status above).
      const baseDiff = await runGit(["diff", baseSha, ...pathspecArgs]).catch(() => "");
      if (baseDiff) {
        parts.push(`\n--- git diff vs base ${String(baseSha).slice(0, 12)} ---\n${truncateText(baseDiff, max_diff_chars)}`);
      }
    }
    const diff = await runGit(["diff", ...pathspecArgs]);
    const stagedDiff = await runGit(["diff", "--cached", ...pathspecArgs]);
    if (diff) {
      parts.push(`\n--- git diff (unstaged) ---\n${truncateText(diff, max_diff_chars)}`);
    }
    if (stagedDiff) {
      parts.push(`\n--- git diff --cached (staged) ---\n${truncateText(stagedDiff, max_diff_chars)}`);
    }
  }

  return parts.join("\n");
}
