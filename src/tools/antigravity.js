import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { z } from "zod";
import { textResult, truncateText } from "../utils.js";
import { getEffectiveWorkspaceDir } from "./workspace.js";

const TASKS_ROOT = path.join(os.homedir(), ".gemini", "mac-mcp-run", "agy-tasks");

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

function findAgyBinary() {
  const candidates = [
    process.env.MAC_MCP_AGY_BIN,
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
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

function fireDesktopNotification(title, message, sound = "Glass") {
  const script = [
    "on run argv",
    "  display notification (item 1 of argv) with title (item 2 of argv) sound name (item 3 of argv)",
    "end run",
  ].join("\n");
  execFile("/usr/bin/osascript", ["-e", script, message, title, sound], { timeout: 5000 }, () => {
    // best-effort notification
  });
}

async function readMeta(taskDir) {
  const raw = await fsp.readFile(path.join(taskDir, "meta.json"), "utf8");
  return JSON.parse(raw);
}

async function writeMeta(taskDir, meta) {
  const target = path.join(taskDir, "meta.json");
  const tmp = `${target}.tmp.${process.pid}`;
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
  await fsp.mkdir(TASKS_ROOT, { recursive: true });
  if (!taskId || taskId === "latest") {
    const entries = await fsp.readdir(TASKS_ROOT, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
    if (dirs.length === 0) return null;
    return path.join(TASKS_ROOT, dirs[0]);
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
    throw new Error("Invalid task_id format.");
  }
  const dir = path.join(TASKS_ROOT, taskId);
  try {
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) return null;
    return dir;
  } catch {
    return null;
  }
}

export async function runStartAntigravityTask({
  workspace_dir,
  prompt,
  user_confirmed = false,
  mode = "accept-edits",
  model,
  effort,
  conversation_id,
  timeout_seconds = 600,
  notify = true,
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
  const taskDir = path.join(TASKS_ROOT, taskId);
  await fsp.mkdir(taskDir, { recursive: true });

  const stdoutPath = path.join(taskDir, "stdout.log");
  const stderrPath = path.join(taskDir, "stderr.log");
  const effectiveMode = normalizeMode(mode);
  const resolvedModel = resolveModelName(model);

  const args = ["-p", prompt, "--output-format", "json", "--print-timeout", `${timeout_seconds}s`];
  if (effectiveMode !== "default") args.push("--mode", effectiveMode);
  if (effectiveMode !== "plan") args.push("--dangerously-skip-permissions");
  if (resolvedModel) args.push("--model", resolvedModel);
  if (effort) args.push("--effort", effort);
  if (conversation_id) args.push("--conversation", conversation_id);

  const stdoutFd = fs.openSync(stdoutPath, "w");
  const stderrFd = fs.openSync(stderrPath, "w");
  const child = spawn(agyBin, args, {
    cwd: fullDir,
    stdio: ["ignore", stdoutFd, stderrFd],
    detached: true,
    env: {
      ...process.env,
      PATH: [
        path.join(os.homedir(), ".local", "bin"),
        path.dirname(process.execPath),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        process.env.PATH || "",
      ]
        .filter(Boolean)
        .join(":"),
    },
  });
  fs.closeSync(stdoutFd);
  fs.closeSync(stderrFd);

  const meta = {
    task_id: taskId,
    pid: child.pid,
    workspace_dir: fullDir,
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
          fireDesktopNotification(`Antigravity 任务完成 (${projName})`, `任务 ${taskId} 已完成，可回到 Gemini 查看结果与 Git Diff。`, "Glass");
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
    mode: effectiveMode,
    model: resolvedModel || "(default)",
    started_at: meta.started_at,
    next_step: `Call get_antigravity_task_status(task_id="${taskId}") to poll progress and get the final result.`,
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

export function registerAntigravityTools(server) {
  server.tool(
    "start_antigravity_task",
    "CONFIRMATION REQUIRED — FALLBACK headless Antigravity CLI (`agy -p`) runner. Prefer start_desktop_task first whenever Antigravity Desktop is running; use this CLI tool only when Desktop is unavailable or headless CLI is explicitly requested. You MUST ALWAYS ask the user for explicit approval (stating workspace, target=agy CLI, model/mode, and task summary) BEFORE calling this tool, and only pass user_confirmed=true after the user agrees.",
    {
      workspace_dir: z
        .string()
        .optional()
        .describe("Local project directory path (optional if active workspace is set via set_active_workspace)"),
      prompt: z.string().min(1).describe("Detailed task prompt for Antigravity to execute"),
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
        .describe("Optional existing Antigravity conversation ID to resume/continue (great for review-and-fix loops)"),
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
    },
    EXEC_ANNOTATIONS,
    async ({ workspace_dir, prompt, user_confirmed, mode, model, effort, conversation_id, timeout_seconds, notify }) => {
      if (user_confirmed !== true) {
        return textResult(
          JSON.stringify(
            {
              ok: false,
              confirmation_required: true,
              target: "antigravity_cli",
              message:
                "User approval is required before calling Antigravity CLI (`agy`). Please show the user the workspace, target (agy CLI), mode/model, and task summary, wait for their explicit confirmation, and then re-call start_antigravity_task with user_confirmed=true.",
            },
            null,
            2,
          ),
          true,
        );
      }
      try {
        const agyBin = findAgyBinary();
        if (!agyBin) {
          return textResult(
            "Antigravity CLI (`agy`) not found. Install it via: curl -fsSL https://antigravity.google/cli/install.sh | bash",
            true,
          );
        }

        const fullDir = getEffectiveWorkspaceDir(workspace_dir);
        const dirStat = await fsp.stat(fullDir).catch(() => null);
        if (!dirStat || !dirStat.isDirectory()) {
          return textResult(`Workspace directory does not exist: ${fullDir}`, true);
        }

        const now = new Date();
        const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
        const taskId = `agy_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
        const taskDir = path.join(TASKS_ROOT, taskId);
        await fsp.mkdir(taskDir, { recursive: true });

        const stdoutPath = path.join(taskDir, "stdout.log");
        const stderrPath = path.join(taskDir, "stderr.log");

        const effectiveMode = normalizeMode(mode);
        const resolvedModel = resolveModelName(model);

        const args = [
          "-p",
          prompt,
          "--output-format",
          "json",
          "--print-timeout",
          `${timeout_seconds}s`,
        ];
        if (effectiveMode !== "default") {
          args.push("--mode", effectiveMode);
        }
        if (effectiveMode !== "plan") {
          args.push("--dangerously-skip-permissions");
        }
        if (resolvedModel) args.push("--model", resolvedModel);
        if (effort) args.push("--effort", effort);
        if (conversation_id) args.push("--conversation", conversation_id);

        const stdoutFd = fs.openSync(stdoutPath, "w");
        const stderrFd = fs.openSync(stderrPath, "w");

        const child = spawn(agyBin, args, {
          cwd: fullDir,
          stdio: ["ignore", stdoutFd, stderrFd],
          detached: true,
          env: {
            ...process.env,
            PATH: [
              path.join(os.homedir(), ".local", "bin"),
              path.dirname(process.execPath),
              "/opt/homebrew/bin",
              "/usr/local/bin",
              "/usr/bin",
              "/bin",
              process.env.PATH || "",
            ]
              .filter(Boolean)
              .join(":"),
          },
        });

        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);

        const meta = {
          task_id: taskId,
          pid: child.pid,
          workspace_dir: fullDir,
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
            if (parsed?.conversation_id) {
              current.conversation_id = parsed.conversation_id;
            }
            current.result = parsed;

            if (code === 0 && (!parsed?.status || parsed.status === "SUCCESS")) {
              current.status = "completed";
            } else {
              current.status = "failed";
            }
            await writeMeta(taskDir, current);

            if (current.notify) {
              const projName = path.basename(current.workspace_dir);
              if (current.status === "completed") {
                fireDesktopNotification(
                  `Antigravity 任务完成 (${projName})`,
                  `任务 ${taskId} 已完成，可回到 Gemini 查看结果与 Git Diff。`,
                  "Glass",
                );
              } else if (quotaHit) {
                fireDesktopNotification(
                  `Antigravity 触发限流 (${projName})`,
                  `任务 ${taskId} 触及额度限制，可由 Gemini 读 HANDOFF.md 无缝接管。`,
                  "Basso",
                );
              } else {
                fireDesktopNotification(
                  `Antigravity 任务失败 (${projName})`,
                  `任务 ${taskId} 退出码 ${code}，请查看日志。`,
                  "Basso",
                );
              }
            }
          } catch {
            // ignore background finalization error
          }
        });

        child.unref();

        return textResult(
          JSON.stringify(
            {
              task_id: taskId,
              status: "running",
              pid: child.pid,
              workspace_dir: fullDir,
              mode: effectiveMode,
              model: resolvedModel || "(default)",
              started_at: meta.started_at,
              next_step: `Call get_antigravity_task_status(task_id="${taskId}") to poll progress and get the final result.`,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error starting Antigravity task: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_antigravity_task_status",
    "Check the status, logs, conversation_id, token usage, quota_exhausted flag, and final response of an Antigravity CLI task.",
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
        const taskDir = await resolveTaskDir(task_id);
        if (!taskDir) {
          return textResult(`Task not found: ${task_id}`, true);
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

        const payload = {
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

        return textResult(JSON.stringify(payload, null, 2));
      } catch (err) {
        return textResult(`Error checking Antigravity task status: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "list_antigravity_tasks",
    "List recent Antigravity CLI tasks launched through this Mac MCP server.",
    {
      limit: z.number().int().min(1).max(50).optional().default(10),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ limit }) => {
      try {
        await fsp.mkdir(TASKS_ROOT, { recursive: true });
        const entries = await fsp.readdir(TASKS_ROOT, { withFileTypes: true });
        const dirs = entries
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort()
          .reverse()
          .slice(0, limit);

        if (dirs.length === 0) {
          return textResult("No Antigravity tasks recorded yet.");
        }

        const rows = [];
        for (const id of dirs) {
          try {
            const meta = await readMeta(path.join(TASKS_ROOT, id));
            const alive = meta.status === "running" ? isPidAlive(meta.pid) : false;
            const effectiveStatus = meta.status === "running" && !alive ? "finished(unreconciled)" : meta.status;
            const quotaTag = meta.quota_exhausted ? " [QUOTA_HIT]" : "";
            const snippet = (meta.prompt || "").replace(/\s+/g, " ").slice(0, 80);
            rows.push(
              `${meta.task_id} | ${effectiveStatus}${quotaTag} | ${meta.mode} | ${meta.workspace_dir} | "${snippet}"`,
            );
          } catch {
            rows.push(`${id} | unreadable`);
          }
        }
        return textResult(rows.join("\n"));
      } catch (err) {
        return textResult(`Error listing tasks: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "cancel_antigravity_task",
    "Cancel a running Antigravity CLI task by task_id.",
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
            process.kill(-meta.pid, "SIGTERM");
          } catch {
            try {
              process.kill(meta.pid, "SIGTERM");
            } catch {
              // ignore
            }
          }
          setTimeout(() => {
            if (isPidAlive(meta.pid)) {
              try {
                process.kill(-meta.pid, "SIGKILL");
              } catch {
                try {
                  process.kill(meta.pid, "SIGKILL");
                } catch {
                  // ignore
                }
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
}
