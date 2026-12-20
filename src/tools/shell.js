import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";
import { distillAndPersistLog } from "../harness.js";
import { currentCaller } from "../caller_context.js";
import { readWorkspaceStateSync } from "./workspace.js";
import { augmentedPath, homeDir, resolveShell, shellCommand } from "../platform.js";

export { resolveShell };

function getShellJobsDir() {
  const custom = process.env.MAC_MCP_SHELL_JOBS_DIR?.trim();
  if (custom) return resolvePath(custom);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "shell-jobs");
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

async function readJobMeta(jobDir) {
  const raw = await fsp.readFile(path.join(jobDir, "meta.json"), "utf8");
  return JSON.parse(raw);
}

async function writeJobMeta(jobDir, meta) {
  const target = path.join(jobDir, "meta.json");
  const tmp = `${target}.tmp.${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), "utf8");
  await fsp.rename(tmp, target);
}

async function resolveJobDir(jobId) {
  const root = getShellJobsDir();
  await fsp.mkdir(root, { recursive: true });
  if (!jobId || jobId === "latest") {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
    return dirs.length ? path.join(root, dirs[0]) : null;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(jobId)) {
    throw new Error("Invalid job_id format.");
  }
  const dir = path.join(root, jobId);
  const st = await fsp.stat(dir).catch(() => null);
  return st && st.isDirectory() ? dir : null;
}

const activeShellChildren = new Set();

export function interruptActiveShells() {
  let count = 0;
  for (const child of activeShellChildren) {
    try {
      if (child && !child.killed && child.exitCode === null) {
        child.kill("SIGINT");
        count += 1;
      }
    } catch {
      // ignore
    }
  }
  return count;
}

function buildShellExec(command) {
  const augPath = augmentedPath();
  const baseCmd = shellCommand(command);
  const env = {
    ...process.env,
    PATH: augPath,
    MAC_MCP_AUGMENTED_PATH: augPath,
    TERM: "dumb",
    MAC_MCP_CALLER_NAME: String(currentCaller()?.clientName || "").split(" · ")[0],
  };
  // On macOS, `/bin/zsh -lc` sources `/etc/zprofile` (`path_helper`), which
  // moves `/usr/local/bin` back ahead of env.PATH (re-exposing legacy Node).
  // Re-prepend augmented PATH inside the shell after login profile init.
  if (baseCmd.kind === "posix" && Array.isArray(baseCmd.args) && baseCmd.args.length >= 2) {
    const args = [...baseCmd.args];
    args[args.length - 1] = `export PATH="$MAC_MCP_AUGMENTED_PATH:$PATH"\n${args[args.length - 1]}`;
    return { file: baseCmd.file, args, env };
  }
  return { file: baseCmd.file, args: baseCmd.args, env };
}

export function runShellCommand({ command, cwd, timeout_ms } = {}) {
  const policy = checkShellPolicy(command);
  if (!policy.allowed) {
    return Promise.resolve({
      ok: false,
      blocked: true,
      exitCode: -1,
      cwd: "",
      stdout: "",
      stderr: "",
      error: `Blocked by shell policy: ${policy.reason}`,
    });
  }

  const resolvedCwd = cwd ? resolvePath(cwd) : resolvePath("~");
  assertPathAllowed(resolvedCwd);
  const effectiveTimeout = Math.max(
    1000,
    Math.min(300_000, Number(timeout_ms) || getDefaultShellTimeoutMs()),
  );

  return new Promise((resolve) => {
    const shellExec = buildShellExec(command);
    const child = execFile(
      shellExec.file,
      shellExec.args,
      {
        cwd: resolvedCwd,
        timeout: effectiveTimeout,
        maxBuffer: 10 * 1024 * 1024,
        env: shellExec.env,
      },
      (err, stdout, stderr) => {
        activeShellChildren.delete(child);
        if (!err) {
          resolve({
            ok: true,
            exitCode: 0,
            killed: false,
            cwd: resolvedCwd,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
            error: null,
          });
          return;
        }
        resolve({
          ok: false,
          exitCode: typeof err.code === "number" ? err.code : 1,
          killed: Boolean(err.killed),
          cwd: resolvedCwd,
          stdout: String(stdout || err.stdout || ""),
          stderr: String(stderr || err.stderr || ""),
          error: err.message || String(err),
        });
      },
    );
    activeShellChildren.add(child);
  });
}

export function isSafeModeEnabled() {
  const raw = (process.env.MAC_MCP_SAFE_MODE || "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function getShellAllowlist() {
  const raw = (process.env.MAC_MCP_SHELL_ALLOWLIST || "").trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const CHAIN_METACHARS = /[;&|`\n\r]|\$\(/;

/**
 * Validate a shell command against optional MAC_MCP_SAFE_MODE and MAC_MCP_SHELL_ALLOWLIST.
 * Returns { allowed: true } or { allowed: false, reason: string }.
 */
export function checkShellPolicy(command) {
  if (isSafeModeEnabled()) {
    return {
      allowed: false,
      reason: "run_shell is disabled because MAC_MCP_SAFE_MODE is enabled.",
    };
  }

  const allowlist = getShellAllowlist();
  if (allowlist.length === 0) {
    return { allowed: true };
  }

  const trimmed = String(command || "").trim();
  if (!trimmed) {
    return { allowed: false, reason: "Empty command is not allowed." };
  }
  if (CHAIN_METACHARS.test(trimmed)) {
    return {
      allowed: false,
      reason:
        "Shell command chaining/substitution characters (;, &, |, `, $(), newlines) are blocked when MAC_MCP_SHELL_ALLOWLIST is active.",
    };
  }

  const firstToken = trimmed.split(/\s+/)[0];
  const baseCmd = path.basename(firstToken);
  if (!allowlist.includes(firstToken) && !allowlist.includes(baseCmd)) {
    return {
      allowed: false,
      reason: `Command "${baseCmd}" is not in MAC_MCP_SHELL_ALLOWLIST (${allowlist.join(", ")}).`,
    };
  }

  return { allowed: true };
}

export function getDefaultShellTimeoutMs() {
  const raw = Number(process.env.MAC_MCP_SHELL_TIMEOUT_MS || "");
  if (Number.isFinite(raw) && raw >= 1000) {
    return Math.min(300_000, Math.round(raw));
  }
  return 120_000;
}

export function registerShellTools(server) {
  const defaultTimeout = getDefaultShellTimeoutMs();
  server.tool(
    "run_shell",
    "Run a shell command in the platform shell (zsh/bash on macOS/Linux, PowerShell on Windows) for building code, running scripts, git, package managers, or editing configs. Output over 80 lines or 4000 chars is distilled (head + error context + tail) with the full log saved under ~/.gemini-cooperation/logs/ and its path appended.",
    {
      command: z.string().min(1).describe("The shell command string to execute (zsh/bash syntax on POSIX, PowerShell syntax on Windows)"),
      cwd: z.string().optional().describe("Working directory (defaults to user home directory)"),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(300_000)
        .optional()
        .default(defaultTimeout)
        .describe(`Timeout in milliseconds (default ${defaultTimeout}, max 300000)`),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ command, cwd, timeout_ms }) => {
      try {
        const res = await runShellCommand({ command, cwd, timeout_ms });
        if (res.blocked) {
          return textResult(res.error, true);
        }
        if (res.ok) {
          const sections = [`Exit code: 0`, `CWD: ${res.cwd}`];
          if (res.stdout?.trim()) sections.push(`--- STDOUT ---\n${res.stdout.trimEnd()}`);
          if (res.stderr?.trim()) sections.push(`--- STDERR ---\n${res.stderr.trimEnd()}`);
          if (!res.stdout?.trim() && !res.stderr?.trim()) sections.push("(no output)");
          return textResult(distillAndPersistLog(sections.join("\n\n"), { label: "run-shell" }).text);
        }
        const sections = [
          `Exit code: ${res.exitCode}${res.killed ? " (timed out)" : ""}`,
          `CWD: ${res.cwd}`,
        ];
        if (res.stdout?.trim()) sections.push(`--- STDOUT ---\n${res.stdout.trimEnd()}`);
        if (res.stderr?.trim()) sections.push(`--- STDERR ---\n${res.stderr.trimEnd()}`);
        if (!res.stdout?.trim() && !res.stderr?.trim()) {
          sections.push(`Error: ${res.error}`);
        }
        return textResult(distillAndPersistLog(sections.join("\n\n"), { label: "run-shell" }).text, true);
      } catch (err) {
        return textResult(`Error running command: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "run_background_shell",
    "Start a headless background shell job (dev server, watcher, or long build) without blocking the MCP request or opening a Terminal window. Use read_shell_job / stop_shell_job to monitor and stop it.",
    {
      command: z.string().min(1).describe("The shell command to run in the background (PowerShell syntax on Windows)"),
      cwd: z.string().optional().describe("Working directory (defaults to active workspace, or ~)"),
      label: z.string().optional().describe("Optional short label for this background job"),
    },
    {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ command, cwd, label }) => {
      try {
        const policy = checkShellPolicy(command);
        if (!policy.allowed) {
          return textResult(`Blocked by shell policy: ${policy.reason}`, true);
        }

        const defaultWs = readWorkspaceStateSync()?.activeWorkspace || "~";
        const resolvedCwd = cwd ? resolvePath(cwd) : resolvePath(defaultWs);
        assertPathAllowed(resolvedCwd);
        const st = await fsp.stat(resolvedCwd).catch(() => null);
        if (!st || !st.isDirectory()) {
          return textResult(`Working directory does not exist: ${resolvedCwd}`, true);
        }

        const now = new Date();
        const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
        const jobId = `job_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
        const jobDir = path.join(getShellJobsDir(), jobId);
        await fsp.mkdir(jobDir, { recursive: true });
        const logPath = path.join(jobDir, "output.log");

        const outFd = fs.openSync(logPath, "w");
        const bgShellExec = buildShellExec(command);
        const child = spawn(bgShellExec.file, bgShellExec.args, {
          cwd: resolvedCwd,
          stdio: ["ignore", outFd, outFd],
          detached: true,
          env: bgShellExec.env,
        });
        fs.closeSync(outFd);
        activeShellChildren.add(child);

        const meta = {
          job_id: jobId,
          label: String(label || "").trim() || command.slice(0, 48),
          command,
          cwd: resolvedCwd,
          pid: child.pid,
          status: "running",
          exit_code: null,
          signal: null,
          started_at: now.toISOString(),
          finished_at: null,
          log_path: logPath,
        };
        await writeJobMeta(jobDir, meta);

        child.on("close", async (code, signal) => {
          activeShellChildren.delete(child);
          try {
            const cur = await readJobMeta(jobDir).catch(() => meta);
            if (cur.status === "stopped") return;
            cur.exit_code = code;
            cur.signal = signal || null;
            cur.finished_at = new Date().toISOString();
            cur.status = code === 0 ? "completed" : "failed";
            await writeJobMeta(jobDir, cur);
          } catch {
            // ignore
          }
        });
        child.unref();

        // Brief settle so immediate startup errors or port banners are visible right away
        await new Promise((r) => setTimeout(r, 250));
        const latestMeta = await readJobMeta(jobDir).catch(() => meta);
        const initialLog = await fsp.readFile(logPath, "utf8").catch(() => "");

        return textResult(
          JSON.stringify(
            {
              ok: true,
              job_id: jobId,
              label: latestMeta.label,
              pid: latestMeta.pid,
              cwd: resolvedCwd,
              status: latestMeta.status,
              exit_code: latestMeta.exit_code,
              initial_output: initialLog ? truncateText(initialLog, 2000) : "",
              next_step: `Call read_shell_job(job_id="${jobId}") to inspect logs or stop_shell_job(job_id="${jobId}") to stop it.`,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error starting background shell job: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "read_shell_job",
    "Read the current status, PID, elapsed time, exit code, and recent log output of a background shell job. Logs over 80 lines or 4000 chars are distilled (head + error context + tail) instead of tail-clipped, with the full log saved under ~/.gemini-cooperation/logs/ (full_log_path).",
    {
      job_id: z.string().optional().default("latest").describe("Job ID from run_background_shell, or 'latest'"),
      tail_lines: z.number().int().min(10).max(500).optional().default(120).describe("Max tail lines to return"),
      tail_chars: z.number().int().min(500).max(40_000).optional().default(12_000).describe("Max characters to return"),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ job_id, tail_lines, tail_chars }) => {
      try {
        const jobDir = await resolveJobDir(job_id);
        if (!jobDir) {
          return textResult(`Background shell job not found: ${job_id}`, true);
        }
        const meta = await readJobMeta(jobDir);
        if (meta.status === "running" && !isPidAlive(meta.pid)) {
          meta.status = meta.exit_code === 0 ? "completed" : "finished";
          meta.finished_at = meta.finished_at || new Date().toISOString();
          await writeJobMeta(jobDir, meta);
        }
        const rawLog = await fsp.readFile(path.join(jobDir, "output.log"), "utf8").catch(() => "");
        const lines = rawLog.split("\n");
        const distilled = distillAndPersistLog(rawLog, { label: "read-shell-job" });
        let outputTail;
        if (distilled.distilled) {
          outputTail = distilled.text;
        } else {
          const tail = lines.slice(-tail_lines).join("\n");
          outputTail = tail.length > tail_chars ? tail.slice(-tail_chars) : tail;
        }
        const startMs = Date.parse(meta.started_at);
        const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
        const elapsedSeconds = Number(((endMs - startMs) / 1000).toFixed(1));

        return textResult(
          JSON.stringify(
            {
              ok: true,
              job_id: meta.job_id,
              label: meta.label,
              command: meta.command,
              cwd: meta.cwd,
              pid: meta.pid,
              status: meta.status,
              exit_code: meta.exit_code,
              elapsed_seconds: elapsedSeconds,
              total_lines: distilled.totalLines,
              distilled: distilled.distilled,
              full_log_path: distilled.logPath,
              output_tail: outputTail,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error reading background shell job: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "list_shell_jobs",
    "List recent background shell jobs launched via run_background_shell with their live status.",
    {
      limit: z.number().int().min(1).max(50).optional().default(15),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ limit }) => {
      try {
        const root = getShellJobsDir();
        await fsp.mkdir(root, { recursive: true });
        const entries = await fsp.readdir(root, { withFileTypes: true });
        const dirs = entries
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort()
          .reverse()
          .slice(0, limit);
        const jobs = [];
        for (const name of dirs) {
          try {
            const jobDir = path.join(root, name);
            const meta = await readJobMeta(jobDir);
            const alive = meta.status === "running" ? isPidAlive(meta.pid) : false;
            jobs.push({
              job_id: meta.job_id,
              label: meta.label,
              pid: meta.pid,
              cwd: meta.cwd,
              status: meta.status === "running" && !alive ? "finished" : meta.status,
              exit_code: meta.exit_code,
              started_at: meta.started_at,
            });
          } catch {
            // skip malformed job
          }
        }
        return textResult(JSON.stringify({ ok: true, count: jobs.length, jobs }, null, 2));
      } catch (err) {
        return textResult(`Error listing background shell jobs: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "stop_shell_job",
    "Stop a running background shell job cleanly by sending SIGTERM/SIGINT/SIGKILL to its process group.",
    {
      job_id: z.string().min(1).describe("Job ID from run_background_shell (or 'latest')"),
      signal: z.enum(["SIGTERM", "SIGINT", "SIGKILL"]).optional().default("SIGTERM"),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ job_id, signal }) => {
      try {
        const jobDir = await resolveJobDir(job_id);
        if (!jobDir) {
          return textResult(`Background shell job not found: ${job_id}`, true);
        }
        const meta = await readJobMeta(jobDir);
        const alive = isPidAlive(meta.pid);
        let signaled = false;
        if (alive) {
          try {
            // Negative PID = process group on POSIX; unsupported on Windows.
            if (process.platform === "win32") throw new Error("no process groups on Windows");
            process.kill(-meta.pid, signal);
            signaled = true;
          } catch {
            try {
              process.kill(meta.pid, signal);
              signaled = true;
            } catch {
              // already exited
            }
          }
        }
        meta.status = "stopped";
        meta.signal = signal;
        meta.finished_at = new Date().toISOString();
        await writeJobMeta(jobDir, meta);

        return textResult(
          JSON.stringify(
            { ok: true, job_id: meta.job_id, pid: meta.pid, was_alive: alive, signaled, signal },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error stopping background shell job: ${err.message}`, true);
      }
    },
  );
}
