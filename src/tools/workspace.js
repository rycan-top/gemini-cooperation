import { execFile } from "node:child_process";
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
    "Set the shared active project workspace directory used by default across Gemini.app and Antigravity (for PLAN.md, HANDOFF.md, git review, and start_antigravity_task).",
    {
      workspace_dir: z.string().min(1).describe("Absolute or ~ path to the project directory"),
      label: z.string().optional().describe("Optional friendly project label"),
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
          JSON.stringify(
            {
              active_workspace: resolved,
              label: nextState.activeLabel,
              has_plan_md: hasPlan,
              has_handoff_md: hasHandoff,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error setting active workspace: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_active_workspace",
    "Get the currently active shared workspace directory, recent projects, and whether PLAN.md / HANDOFF.md exist.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        const state = readWorkspaceStateSync();
        if (!state.activeWorkspace) {
          return textResult(
            JSON.stringify(
              {
                active_workspace: null,
                hint: "Call set_active_workspace(workspace_dir) to bind your current project folder.",
                recent_workspaces: state.recentWorkspaces || [],
              },
              null,
              2,
            ),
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
          JSON.stringify(
            {
              active_workspace: ws,
              label: state.activeLabel || path.basename(ws),
              git_branch: gitBranch,
              has_plan_md: hasPlan,
              has_handoff_md: hasHandoff,
              plan_path: path.join(ws, "PLAN.md"),
              handoff_path: path.join(ws, "HANDOFF.md"),
              recent_workspaces: state.recentWorkspaces || [],
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error reading active workspace: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "read_handoff",
    "Read HANDOFF.md (and optionally PLAN.md) from the active workspace or specified workspace_dir to seamlessly resume work between Gemini.app and Antigravity.",
    {
      workspace_dir: z.string().optional().describe("Optional project directory (defaults to active workspace)"),
      include_plan: z.boolean().optional().default(true).describe("Also include PLAN.md if present"),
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
    "Write or update HANDOFF.md in the active workspace (or specified workspace_dir) with structured progress so the other agent (Gemini.app or Antigravity) can seamlessly take over.",
    {
      workspace_dir: z.string().optional().describe("Optional project directory (defaults to active workspace)"),
      updated_by: z
        .enum(["Gemini.app", "Antigravity", "User"])
        .optional()
        .default("Gemini.app")
        .describe("Which side wrote this handoff"),
      goal: z.string().min(1).describe("Current task objective"),
      completed: z.array(z.string()).optional().default([]).describe("Completed items / files modified"),
      in_progress: z.array(z.string()).optional().default([]).describe("Items currently in progress"),
      next_steps: z.array(z.string()).optional().default([]).describe("Concrete next steps for the next agent"),
      verification: z.string().optional().default("").describe("Tests/commands run and their latest results"),
      notes: z.string().optional().default("").describe("Key pitfalls, decisions, or conversation_id references"),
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
    "Read-only git review helper: returns current branch, `git status --short`, `git diff --stat`, and optionally the patch diff so Gemini.app can audit Antigravity's edits before approving or requesting revisions. Pass worktree_path (from start_antigravity_task) to review an isolated task worktree instead of the main directory; the diff against the worktree's base commit is included.",
    {
      workspace_dir: z.string().optional().describe("Optional git repository path (defaults to active workspace)"),
      worktree_path: z
        .string()
        .optional()
        .describe("Optional isolated task worktree path to review (takes precedence over workspace_dir)"),
      include_diff: z.boolean().optional().default(true).describe("Include unified git diff output"),
      max_diff_chars: z.number().int().min(1000).max(80_000).optional().default(20_000),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ workspace_dir, worktree_path, include_diff, max_diff_chars }) => {
      try {
        return textResult(
          await getGitReviewSummary({ workspace_dir, worktree_path, include_diff, max_diff_chars }),
        );
      } catch (err) {
        return textResult(`Error reading git review summary: ${err.message}`, true);
      }
    },
  );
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
  max_diff_chars = 20_000,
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

  const [branch, status, stat, stagedStat] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(["status", "--short"]),
    runGit(["diff", "--stat"]),
    runGit(["diff", "--cached", "--stat"]),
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

  if (include_diff) {
    if (baseSha) {
      // Committed + staged + unstaged tracked changes vs the base the
      // worktree was cut from (untracked files show in status above).
      const baseDiff = await runGit(["diff", baseSha]).catch(() => "");
      if (baseDiff) {
        parts.push(`\n--- git diff vs base ${String(baseSha).slice(0, 12)} ---\n${truncateText(baseDiff, max_diff_chars)}`);
      }
    }
    const diff = await runGit(["diff"]);
    const stagedDiff = await runGit(["diff", "--cached"]);
    if (diff) {
      parts.push(`\n--- git diff (unstaged) ---\n${truncateText(diff, max_diff_chars)}`);
    }
    if (stagedDiff) {
      parts.push(`\n--- git diff --cached (staged) ---\n${truncateText(stagedDiff, max_diff_chars)}`);
    }
  }

  return parts.join("\n");
}
