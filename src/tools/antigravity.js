import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { augmentedPath, homeDir, killProcessGroup, sendNotification } from "../platform.js";
import { z } from "zod";
import { textResult, truncateText } from "../utils.js";
import {
  createTaskWorktree,
  findTaskMetaByConversation,
  findTaskMetaByWorktreePath,
  getAgyTasksRoot,
  gitResult,
  manageTaskWorktree,
  reuseTaskWorktree,
} from "../worktree.js";
import { getEffectiveWorkspaceDir } from "./workspace.js";
import {
  TASK_IMAGES_SCHEMA,
  USER_VERBATIM_SCHEMA,
  stageTaskImages,
  composeTaskPrompt,
} from "./task_attachments.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const EXEC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const ACTION_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const MODEL_ALIASES = {
  flash: "gemini-4-carbon-medium",
  fast: "gemini-4-carbon-low",
  light: "gemini-4-carbon-low",
  carbon: "gemini-4-carbon-medium",
  hydrogen: "gemini-4-hydrogen-medium",
  pro: "gemini-4-neon-high",
  neon: "gemini-4-neon-high",
  xhigh: "gemini-4-neon-xhigh",
  max: "gemini-4-neon-xhigh",
  orchestrator: "gemini-pro-orchestrator-neon",
  sonnet: "claude-sonnet-5-5-medium",
  opus: "claude-opus-5-5-high",
};

function resolveModelName(input) {
  if (!input || !input.trim()) return null;
  const key = input.trim().toLowerCase();
  return MODEL_ALIASES[key] || input.trim();
}

function normalizeMode(input) {
  if (!input || input === "auto") return "accept-edits";
  return input;
}

/**
 * Worktree default policy (Phase 5): omitted use_worktree defaults ON for
 * edit modes (multi-round / parallel tasks stay isolated from the main
 * directory and each other), OFF for read-only plan mode. Pass
 * use_worktree=false for a small single task that should edit the main
 * directory directly, or when the task must see uncommitted main-dir
 * changes (a worktree is cut from HEAD and does not contain them).
 */
export function resolveUseWorktree({ use_worktree, mode } = {}) {
  if (typeof use_worktree === "boolean") return use_worktree;
  return normalizeMode(mode) !== "plan";
}

function findAgyBinary() {
  const candidates = [
    process.env.MAC_MCP_AGY_BIN,
    path.join(homeDir(), ".local", "bin", process.platform === "win32" ? "agy.exe" : "agy"),
    ...(process.platform === "win32"
      ? [path.join(homeDir(), "AppData", "Local", "agy", "agy.exe")]
      : ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
  ].filter(Boolean);

  for (const bin of candidates) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function detectQuotaExhausted(parsed, stderrText) {
  const haystack = `${parsed?.error || ""}\n${parsed?.status || ""}\n${stderrText || ""}`.toLowerCase();
  if (!haystack.trim()) return false;
  return (
    haystack.includes("resource_exhausted") ||
    haystack.includes("quota") ||
    haystack.includes("rate limit") ||
    haystack.includes("rate_limit") ||
    haystack.includes("too many requests") ||
    haystack.includes("429") ||
    haystack.includes("usage limit") ||
    haystack.includes("limit reached")
  );
}

function fireDesktopNotification(title, message, sound = "Tink") {
  sendNotification(title, message, { sound }).catch(() => {
    // best-effort notification (macOS / Windows toast / Linux notify-send)
  });
}

async function readMeta(taskDir) {
  const raw = await fsp.readFile(path.join(taskDir, "meta.json"), "utf8");
  return JSON.parse(raw);
}

async function writeMeta(taskDir, meta) {
  const target = path.join(taskDir, "meta.json");
  const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), "utf8");
  await fsp.rename(tmp, target);
}

function parseAgyJsonOutput(stdoutText) {
  const trimmed = (stdoutText || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split("\n").reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") && candidate.endsWith("}")) {
        try {
          return JSON.parse(candidate);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

async function resolveTaskDir(taskId) {
  const tasksRoot = getAgyTasksRoot();
  await fsp.mkdir(tasksRoot, { recursive: true });
  if (!taskId || taskId === "latest") {
    const entries = await fsp.readdir(tasksRoot, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
    if (dirs.length === 0) return null;
    return path.join(tasksRoot, dirs[0]);
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
    throw new Error("Invalid task_id format.");
  }
  const dir = path.join(tasksRoot, taskId);
  try {
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) return null;
    return dir;
  } catch {
    return null;
  }
}

function worktreeMetaFields(wt, warning) {
  if (!wt) {
    return {
      worktree_path: null,
      worktree_branch: null,
      worktree_base_sha: null,
      worktree_base_branch: null,
      repo_root: null,
      main_dirty_at_start: null,
      worktree_reused: false,
      worktree_status: null,
      worktree_warning: warning || null,
    };
  }
  return {
    worktree_path: wt.worktree_path,
    worktree_branch: wt.branch,
    worktree_base_sha: wt.base_sha,
    worktree_base_branch: wt.base_branch,
    repo_root: wt.repo_root,
    main_dirty_at_start: wt.main_dirty,
    worktree_reused: Boolean(wt.reused),
    worktree_status: "active",
    worktree_warning: warning || null,
  };
}

export async function runStartAntigravityTask({
  workspace_dir,
  prompt,
  user_verbatim = "",
  images = [],
  user_confirmed = false,
  mode = "accept-edits",
  model,
  effort,
  conversation_id,
  timeout_seconds = 600,
  notify = true,
  use_worktree,
}) {
  if (user_confirmed !== true) {
    return {
      ok: false,
      confirmation_required: true,
      target: "antigravity_cli",
      message:
        "User approval is required before calling Antigravity CLI (`agy`). Please show the user the workspace, target (agy CLI), mode/model, and task summary, wait for their explicit confirmation, and then re-call start_antigravity_task with user_confirmed=true.",
    };
  }
  const agyBin = findAgyBinary();
  if (!agyBin) {
    throw new Error("Antigravity CLI (`agy`) not found. Install it via: curl -fsSL https://antigravity.google/cli/install.sh | bash");
  }
  const fullDir = getEffectiveWorkspaceDir(workspace_dir);
  const dirStat = await fsp.stat(fullDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${fullDir}`);
  }

  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const taskId = `agy_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
  const effectiveMode = normalizeMode(mode);
  const resolvedModel = resolveModelName(model);
  const wantWorktree = resolveUseWorktree({ use_worktree, mode: effectiveMode });

  // Phase 5 isolation: run in a git worktree on its own branch so the main
  // directory (and its uncommitted changes) is untouched. Explicit
  // use_worktree=true failing is an error (never run unisolated silently);
  // default-on failing (e.g. non-git workspace) falls back to the main
  // directory with an explicit warning in the result and task meta.
  let wt = null;
  let worktreeWarning = null;
  if (wantWorktree) {
    try {
      if (conversation_id) {
        const prior = await findTaskMetaByConversation(conversation_id);
        if (prior) wt = await reuseTaskWorktree({ workspaceDir: fullDir, meta: prior.meta });
      }
      if (!wt) wt = await createTaskWorktree({ workspaceDir: fullDir, taskId });
      if (wt.main_dirty) {
        worktreeWarning =
          `Main directory ${fullDir} has uncommitted changes (${wt.main_dirty_files.length} file(s)); ` +
          `the worktree was cut from HEAD (${String(wt.base_sha || "").slice(0, 12)}) and does NOT contain those changes. ` +
          `They stay untouched in the main directory.`;
      }
    } catch (err) {
      if (use_worktree === true) {
        throw new Error(`use_worktree=true but worktree creation failed, task NOT started: ${err.message}`);
      }
      worktreeWarning =
        `Worktree isolation unavailable (${err.message}); task runs in the main directory ${fullDir} instead. ` +
        `Pass use_worktree=false to silence this, or use a git repository for isolation.`;
      wt = null;
    }
  }
  const executionDir = wt ? wt.run_dir : fullDir;

  const taskDir = path.join(getAgyTasksRoot(), taskId);
  await fsp.mkdir(taskDir, { recursive: true });
  const stdoutPath = path.join(taskDir, "stdout.log");
  const stderrPath = path.join(taskDir, "stderr.log");

  const staged = await stageTaskImages(images, { taskDir, taskId });
  const stagedPaths = staged.files.map((f) => f.path);
  if (!String(prompt || "").trim() && !String(user_verbatim || "").trim()) {
    throw new Error("prompt or user_verbatim is required.");
  }
  const composedPrompt = composeTaskPrompt({
    prompt,
    userVerbatim: user_verbatim,
    fallbackImagePaths: stagedPaths,
    workspaceDir: executionDir,
    includeFixedConstraints: true,
  });

  const effectivePrompt = wt
    ? `[Isolated git worktree] You are working in ${executionDir} on branch ${wt.branch}, ` +
      `cut from HEAD of the main workspace ${fullDir}. Make all edits in this worktree; ` +
      `do not edit the main directory. Uncommitted changes in the main directory are not present here.\n\n${composedPrompt}`
    : composedPrompt;

  const args = ["-p", effectivePrompt, "--output-format", "json", "--print-timeout", `${timeout_seconds}s`];
  if (effectiveMode !== "default") args.push("--mode", effectiveMode);
  if (effectiveMode !== "plan") args.push("--dangerously-skip-permissions");
  if (resolvedModel) args.push("--model", resolvedModel);
  if (effort) args.push("--effort", effort);
  if (conversation_id) args.push("--conversation", conversation_id);

  const stdoutFd = fs.openSync(stdoutPath, "w");
  const stderrFd = fs.openSync(stderrPath, "w");
  const child = spawn(agyBin, args, {
    cwd: executionDir,
    stdio: ["ignore", stdoutFd, stderrFd],
    detached: true,
    env: {
      ...process.env,
      PATH: augmentedPath(),
    },
  });
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);

  const meta = {
    task_id: taskId,
    pid: child.pid,
    workspace_dir: fullDir,
    execution_dir: executionDir,
    use_worktree: wantWorktree,
    ...worktreeMetaFields(wt, worktreeWarning),
    mode: effectiveMode,
    model: resolvedModel,
    requested_model: model || null,
    effort: effort || null,
    conversation_id: conversation_id || null,
    timeout_seconds,
    notify,
    prompt,
    status: "running",
    quota_exhausted: false,
    started_at: now.toISOString(),
    finished_at: null,
    exit_code: null,
    result: null,
  };
  await writeMeta(taskDir, meta);

  child.on("close", async (code, signal) => {
    try {
      const current = await readMeta(taskDir).catch(() => meta);
      if (current.status === "cancelled") return;
      const [stdoutText, stderrText] = await Promise.all([
        fsp.readFile(stdoutPath, "utf8").catch(() => ""),
        fsp.readFile(stderrPath, "utf8").catch(() => ""),
      ]);
      const parsed = parseAgyJsonOutput(stdoutText);
      const quotaHit = detectQuotaExhausted(parsed, stderrText);
      current.finished_at = new Date().toISOString();
      current.exit_code = code;
      current.signal = signal || null;
      current.quota_exhausted = quotaHit;
      if (parsed?.conversation_id) current.conversation_id = parsed.conversation_id;
      current.result = parsed;
      current.status = code === 0 && (!parsed?.status || parsed.status === "SUCCESS") ? "completed" : "failed";
      await writeMeta(taskDir, current);
      if (current.notify) {
        const projName = path.basename(current.workspace_dir);
        if (current.status === "completed") {
          fireDesktopNotification(`Antigravity 任务完成 (${projName})`, `任务 ${taskId} 已完成，可回到 Gemini 查看结果与 Git Diff。`, "Tink");
        } else if (quotaHit) {
          fireDesktopNotification(`Antigravity 触发限流 (${projName})`, `任务 ${taskId} 触及额度限制，可由 Gemini 读 HANDOFF.md 无缝接管。`, "Basso");
        } else {
          fireDesktopNotification(`Antigravity 任务失败 (${projName})`, `任务 ${taskId} 退出码 ${code}，请查看日志。`, "Basso");
        }
      }
    } catch {
      // ignore
    }
  });
  child.unref();

  return {
    ok: true,
    task_id: taskId,
    status: "running",
    pid: child.pid,
    workspace_dir: fullDir,
    execution_dir: executionDir,
    use_worktree: wantWorktree,
    worktree_path: wt?.worktree_path || null,
    worktree_branch: wt?.branch || null,
    worktree_reused: Boolean(wt?.reused),
    main_dirty_at_start: wt ? wt.main_dirty : null,
    ...(worktreeWarning ? { worktree_warning: worktreeWarning } : {}),
    mode: effectiveMode,
    model: resolvedModel || "(default)",
    started_at: meta.started_at,
    next_step: wt
      ? `Call get_antigravity_task_status(task_id="${taskId}") to poll. When done, review with ` +
        `get_git_review_summary(worktree_path="${wt.worktree_path}"), then ask the user before ` +
        `manage_antigravity_worktree(task_id="${taskId}", action="merge_and_cleanup", confirmed=true). ` +
        `Never merge or clean up without explicit user confirmation.`
      : `Call get_antigravity_task_status(task_id="${taskId}") to poll progress and get the final result.`,
  };
}

export async function runGetAntigravityTaskStatus({ task_id = "latest", tail_chars = 6000 } = {}) {
  const taskDir = await resolveTaskDir(task_id);
  if (!taskDir) {
    return { ok: false, error: `Task not found: ${task_id}` };
  }
  const meta = await readMeta(taskDir);
  const [stdoutText, stderrText] = await Promise.all([
    fsp.readFile(path.join(taskDir, "stdout.log"), "utf8").catch(() => ""),
    fsp.readFile(path.join(taskDir, "stderr.log"), "utf8").catch(() => ""),
  ]);
  if (meta.status === "running" && !isPidAlive(meta.pid)) {
    const parsed = parseAgyJsonOutput(stdoutText);
    meta.finished_at = meta.finished_at || new Date().toISOString();
    meta.quota_exhausted = detectQuotaExhausted(parsed, stderrText);
    if (parsed?.conversation_id) meta.conversation_id = parsed.conversation_id;
    meta.result = parsed;
    meta.status = parsed?.status === "SUCCESS" ? "completed" : "failed";
    await writeMeta(taskDir, meta);
  }
  const parsed = meta.result || parseAgyJsonOutput(stdoutText);
  const quotaExhausted = Boolean(meta.quota_exhausted || detectQuotaExhausted(parsed, stderrText));
  const startMs = Date.parse(meta.started_at);
  const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
  const elapsedSeconds = Number(((endMs - startMs) / 1000).toFixed(1));
  return {
    ok: true,
    task_id: meta.task_id,
    status: meta.status,
    quota_exhausted: quotaExhausted,
    ...(quotaExhausted
      ? {
          fallback_hint:
            "Antigravity appears rate-limited/out of quota. Call read_handoff() and seamlessly continue executing directly with Mac Mcp Server tools (edit_file/write_file/run_shell).",
        }
      : {}),
    workspace_dir: meta.workspace_dir,
    execution_dir: meta.execution_dir || meta.workspace_dir,
    use_worktree: Boolean(meta.use_worktree),
    worktree_path: meta.worktree_path || null,
    worktree_branch: meta.worktree_branch || null,
    worktree_status: meta.worktree_status || null,
    worktree_reused: Boolean(meta.worktree_reused),
    main_dirty_at_start: meta.main_dirty_at_start ?? null,
    ...(meta.worktree_warning ? { worktree_warning: meta.worktree_warning } : {}),
    mode: meta.mode,
    model: meta.model,
    elapsed_seconds: elapsedSeconds,
    exit_code: meta.exit_code,
    conversation_id: parsed?.conversation_id || meta.conversation_id,
    agy_status: parsed?.status || null,
    usage: parsed?.usage || null,
    response: parsed?.response ? truncateText(parsed.response, tail_chars) : null,
    error: parsed?.error || null,
    stdout_tail: !parsed?.response && stdoutText ? stdoutText.slice(-tail_chars) : null,
    stderr_tail: stderrText ? stderrText.slice(-Math.min(tail_chars, 3000)) : null,
  };
}

export async function runListAntigravityTasks({ limit = 10 } = {}) {
  const tasksRoot = getAgyTasksRoot();
  await fsp.mkdir(tasksRoot, { recursive: true });
  const entries = await fsp.readdir(tasksRoot, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse()
    .slice(0, limit);
  const rows = [];
  for (const id of dirs) {
    try {
      const meta = await readMeta(path.join(tasksRoot, id));
      const alive = meta.status === "running" ? isPidAlive(meta.pid) : false;
      rows.push({
        task_id: meta.task_id,
        status: meta.status === "running" && !alive ? "finished(unreconciled)" : meta.status,
        quota_exhausted: Boolean(meta.quota_exhausted),
        mode: meta.mode,
        workspace_dir: meta.workspace_dir,
        worktree_path: meta.worktree_path || null,
        worktree_branch: meta.worktree_branch || null,
        worktree_status: meta.worktree_status || null,
        prompt_snippet: (meta.prompt || "").replace(/\s+/g, " ").slice(0, 80),
      });
    } catch {
      rows.push({ task_id: id, status: "unreadable" });
    }
  }
  return rows;
}

/**
 * Merge / clean up a task's isolated worktree. Destructive: requires
 * confirmed=true (after showing the user the preview); the MCP wrapper
 * additionally PIN-gates this tool. Never called automatically.
 */
export async function runManageAntigravityWorktree({ task_id, worktree_path, action = "merge_and_cleanup", confirmed = false } = {}) {
  if (!["merge", "cleanup", "merge_and_cleanup"].includes(action)) {
    return { ok: false, error: `Invalid action: ${action} (expected merge | cleanup | merge_and_cleanup)` };
  }
  if (!task_id && !worktree_path) {
    return { ok: false, error: "Provide task_id or worktree_path explicitly (no implicit 'latest' for destructive worktree actions)." };
  }
  let taskDir = null;
  let meta = null;
  if (task_id) {
    taskDir = await resolveTaskDir(task_id);
    if (!taskDir) return { ok: false, error: `Task not found: ${task_id}` };
    meta = await readMeta(taskDir);
  } else {
    const found = await findTaskMetaByWorktreePath(worktree_path);
    if (found) {
      taskDir = found.taskDir;
      meta = found.meta;
    } else if (fs.existsSync(worktree_path)) {
      // Managed worktree without a task record: derive branch from git.
      const br = await gitResult(worktree_path, ["rev-parse", "--abbrev-ref", "HEAD"]);
      meta = {
        task_id: null,
        workspace_dir: null,
        worktree_path,
        worktree_branch: br.code === 0 ? br.stdout.trim() : null,
      };
    } else {
      return { ok: false, error: `Worktree not found: ${worktree_path}` };
    }
  }
  if (worktree_path && meta.worktree_path && path.resolve(worktree_path) !== path.resolve(meta.worktree_path)) {
    return { ok: false, error: `worktree_path does not match task ${meta.task_id}'s recorded worktree (${meta.worktree_path}).` };
  }
  const isRunning = meta.status === "running" && isPidAlive(meta.pid);
  const { result, metaPatch } = await manageTaskWorktree({ meta, action, confirmed, isRunning });
  if (taskDir && Object.keys(metaPatch).length) {
    Object.assign(meta, metaPatch);
    await writeMeta(taskDir, meta).catch(() => {});
  }
  return { task_id: meta.task_id || null, ...result };
}

export function registerAntigravityTools(server) {
  server.tool(
    "start_antigravity_task",
    "CONFIRMATION REQUIRED — FALLBACK headless Antigravity CLI (`agy -p`) runner. Prefer start_desktop_task first whenever Antigravity Desktop is running; use this CLI tool only when Desktop is unavailable or headless CLI is explicitly requested. For zero-summary forwarding, pass ONLY `user_verbatim` (+ optional `images`) and omit `prompt` — NO `[用户原话]` wrapper is added, and fixed coding constraints (workspace, uncommitted edits, no commit/push/tag/release/version bump, no MCP App restart) are injected automatically by the server. Only pass `prompt` for genuinely extra supplementary notes (placed under `[补充说明]`). You MUST ALWAYS ask the user for explicit approval (stating workspace, target=agy CLI, model/mode, and task summary) BEFORE calling this tool, and only pass user_confirmed=true after the user agrees. " +
      "Worktree isolation: by default (use_worktree omitted) edit-mode tasks run in an isolated git worktree on branch agy/task-<taskId> outside the repo (~/.gemini/mac-mcp-run/worktrees/), cut from HEAD, so the main directory and its uncommitted changes are untouched — use this for multi-round/parallel tasks. Pass use_worktree=false for a small single task that should edit the main directory directly or must see uncommitted main-dir changes. Plan mode defaults to no worktree. After a worktree task finishes, review via get_git_review_summary(worktree_path=...) and merge only via manage_antigravity_worktree after explicit user confirmation.",
    {
      workspace_dir: z
        .string()
        .optional()
        .describe("Local project directory path (optional if active workspace is set via set_active_workspace)"),
      prompt: z.string().optional().default("").describe("Optional supplementary technical notes ONLY (placed under `[补充说明]`). Omit when forwarding `user_verbatim` directly so you do not paraphrase or repeat the user's words or rewrite fixed constraints."),
      user_verbatim: USER_VERBATIM_SCHEMA,
      images: TASK_IMAGES_SCHEMA,
      user_confirmed: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "MUST be true ONLY after the user has explicitly approved launching this `agy` CLI task. If false/omitted, execution is blocked.",
        ),
      mode: z
        .enum(["accept-edits", "default", "plan", "auto"])
        .optional()
        .default("accept-edits")
        .describe(
          "Execution mode: 'accept-edits' (default, auto-accepts file edits cleanly), 'default' (standard CLI mode), or 'plan' (read-only). Passing 'auto' is automatically mapped to 'accept-edits'.",
        ),
      model: z
        .string()
        .optional()
        .describe(
          "Optional model ID from `agy models` (e.g. 'gemini-4-carbon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'claude-sonnet-5-5-medium', 'claude-opus-5-5-high') or shorthand alias ('flash'/'fast'/'pro'/'xhigh'/'sonnet'/'opus'). Omit to use agy default.",
        ),
      effort: z.enum(["low", "medium", "high", "max"]).optional().describe("Optional reasoning effort level"),
      conversation_id: z
        .string()
        .optional()
        .describe("Optional existing Antigravity conversation ID to resume/continue (great for review-and-fix loops). With worktree isolation, the prior task's worktree for this conversation is reused when it still exists."),
      timeout_seconds: z
        .number()
        .int()
        .min(30)
        .max(3600)
        .optional()
        .default(600)
        .describe("Max run duration in seconds (default 600, max 3600)"),
      notify: z
        .boolean()
        .optional()
        .default(true)
        .describe("Send a macOS desktop notification when the background task finishes (default true)"),
      use_worktree: z
        .boolean()
        .optional()
        .describe(
          "Git worktree isolation. Omitted = default ON for edit modes (multi-round/parallel safe), OFF for plan mode. " +
            "true = require isolation (task does not start if worktree creation fails, e.g. non-git workspace). " +
            "false = run in the main directory directly (small single task, or task must see uncommitted main-dir changes). " +
            "A worktree is cut from HEAD and does NOT contain uncommitted main-dir changes; the result warns when the main directory is dirty.",
        ),
    },
    EXEC_ANNOTATIONS,
    async (args) => {
      try {
        const result = await runStartAntigravityTask(args);
        return textResult(JSON.stringify(result, null, 2), result.ok === false);
      } catch (err) {
        return textResult(`Error starting Antigravity task: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_antigravity_task_status",
    "Check the status, logs, conversation_id, token usage, quota_exhausted flag, worktree path/branch/status, and final response of an Antigravity CLI task.",
    {
      task_id: z
        .string()
        .optional()
        .default("latest")
        .describe("Task ID returned by start_antigravity_task, or 'latest' (default)"),
      tail_chars: z
        .number()
        .int()
        .min(200)
        .max(30_000)
        .optional()
        .default(6000)
        .describe("Max characters of stdout/stderr tail to return"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ task_id, tail_chars }) => {
      try {
        const payload = await runGetAntigravityTaskStatus({ task_id, tail_chars });
        if (payload.ok === false) return textResult(payload.error, true);
        const { ok, ...rest } = payload;
        return textResult(JSON.stringify(rest, null, 2));
      } catch (err) {
        return textResult(`Error checking Antigravity task status: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "list_antigravity_tasks",
    "List recent Antigravity CLI tasks launched through this Mac MCP server, including worktree path/branch when isolated.",
    {
      limit: z.number().int().min(1).max(50).optional().default(10),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ limit }) => {
      try {
        const rows = await runListAntigravityTasks({ limit });
        if (rows.length === 0) return textResult("No Antigravity tasks recorded yet.");
        return textResult(
          rows
            .map((r) => {
              if (r.status === "unreadable") return `${r.task_id} | unreadable`;
              const quotaTag = r.quota_exhausted ? " [QUOTA_HIT]" : "";
              const wtTag = r.worktree_path
                ? ` | worktree ${r.worktree_branch} (${r.worktree_status || "active"}) @ ${r.worktree_path}`
                : "";
              return `${r.task_id} | ${r.status}${quotaTag} | ${r.mode} | ${r.workspace_dir}${wtTag} | "${r.prompt_snippet}"`;
            })
            .join("\n"),
        );
      } catch (err) {
        return textResult(`Error listing tasks: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "cancel_antigravity_task",
    "Cancel a running Antigravity CLI task by task_id. Cancelling never merges or deletes its worktree; use manage_antigravity_worktree explicitly for that.",
    {
      task_id: z.string().min(1).describe("Task ID to cancel"),
    },
    ACTION_ANNOTATIONS,
    async ({ task_id }) => {
      try {
        const taskDir = await resolveTaskDir(task_id);
        if (!taskDir) {
          return textResult(`Task not found: ${task_id}`, true);
        }
        const meta = await readMeta(taskDir);
        if (meta.status !== "running") {
          return textResult(`Task ${meta.task_id} is already ${meta.status}.`);
        }

        if (isPidAlive(meta.pid)) {
          try {
            killProcessGroup(meta.pid, "SIGTERM");
          } catch {
            // ignore
          }
          setTimeout(() => {
            if (isPidAlive(meta.pid)) {
              try {
                killProcessGroup(meta.pid, "SIGKILL");
              } catch {
                // ignore
              }
            }
          }, 3000).unref();
        }

        meta.status = "cancelled";
        meta.finished_at = new Date().toISOString();
        await writeMeta(taskDir, meta);

        return textResult(`Cancelled Antigravity task ${meta.task_id} (PID ${meta.pid}).`);
      } catch (err) {
        return textResult(`Error cancelling task: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "manage_antigravity_worktree",
    "CONFIRMATION REQUIRED — merge and/or clean up an isolated Antigravity task worktree (branch agy/task-<taskId>). " +
      "action='merge' commits any uncommitted worktree edits and merges the branch into the main repo's current branch (conflicts abort the merge, restore main, and report files; never force-resolved). " +
      "action='cleanup' removes the worktree and deletes its branch without merging (discards its changes). " +
      "action='merge_and_cleanup' (default) does both. " +
      "Without confirmed=true this only returns a preview and changes nothing: show the user the branch, worktree path, dirty files and diff stat, wait for explicit agreement, then re-call with confirmed=true. Never merge or clean up automatically.",
    {
      task_id: z.string().optional().describe("Task ID whose worktree to manage (preferred; explicit, no implicit latest)"),
      worktree_path: z.string().optional().describe("Worktree path returned by start_antigravity_task (alternative to task_id)"),
      action: z
        .enum(["merge", "cleanup", "merge_and_cleanup"])
        .optional()
        .default("merge_and_cleanup")
        .describe("merge = merge branch into main current branch, keep worktree; cleanup = remove worktree+branch without merging; merge_and_cleanup = both"),
      confirmed: z
        .boolean()
        .optional()
        .default(false)
        .describe("MUST be true ONLY after the user explicitly approved this merge/cleanup. If false/omitted, only a preview is returned and nothing changes."),
    },
    EXEC_ANNOTATIONS,
    async (args) => {
      try {
        const result = await runManageAntigravityWorktree(args);
        return textResult(JSON.stringify(result, null, 2), result.ok === false);
      } catch (err) {
        return textResult(`Error managing Antigravity worktree: ${err.message}`, true);
      }
    },
  );
}
