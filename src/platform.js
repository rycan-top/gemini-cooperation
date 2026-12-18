import { execFile } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ALLOWED_SHELLS = new Set(["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/bin/zsh", "/usr/bin/bash", "/usr/bin/sh"]);

/** @param {string} [platform] @returns {boolean} */
export function isMacOS(platform = process.platform) {
  return platform === "darwin";
}

/**
 * Resolve a safe interactive/login shell path for the current platform.
 * Filters out unsupported shells (such as fish/nu) that do not share POSIX/zsh -lc semantics.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, existsSync?: (p: string) => boolean }} [options]
 * @returns {string}
 */
export function resolveShell({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  const raw = String(env?.SHELL || "").trim();
  const preferred = ALLOWED_SHELLS.has(raw) ? raw : "";
  const candidates = platform === "darwin"
    ? [preferred, "/bin/zsh", "/bin/bash", "/bin/sh"]
    : [preferred, "/bin/bash", "/bin/sh", "/bin/zsh"];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return platform === "darwin" ? "/bin/zsh" : "/bin/sh";
}

/**
 * Resolve a bash binary for helper scripts (tunnel start/stop scripts are bash).
 * Falls back to /bin/bash to preserve historical macOS behavior.
 * @param {{ existsSync?: (p: string) => boolean }} [options]
 * @returns {string}
 */
export function resolveBash({ existsSync = fs.existsSync } = {}) {
  if (existsSync("/bin/bash")) return "/bin/bash";
  if (existsSync("/usr/bin/bash")) return "/usr/bin/bash";
  return "bash";
}

/**
 * Resolve the git binary path, preserving /usr/bin/git preference when present.
 * @param {{ existsSync?: (p: string) => boolean }} [options]
 * @returns {string}
 */
export function resolveGit({ existsSync = fs.existsSync } = {}) {
  if (existsSync("/usr/bin/git")) return "/usr/bin/git";
  return "git";
}

/**
 * Resolve the osascript binary path on macOS, or null on non-macOS platforms.
 * @param {{ platform?: string, existsSync?: (p: string) => boolean }} [options]
 * @returns {string | null}
 */
export function resolveOsascript({ platform = process.platform, existsSync = fs.existsSync } = {}) {
  if (platform !== "darwin") return null;
  if (existsSync("/usr/bin/osascript")) return "/usr/bin/osascript";
  return "osascript";
}

/**
 * Execute an AppleScript snippet on macOS. Rejects explicitly on non-macOS hosts.
 * @param {string[]} [args]
 * @param {import("node:child_process").ExecFileOptions} [options]
 * @returns {Promise<{ stdout: string | Buffer, stderr: string | Buffer }>}
 */
export async function runOsascript(args = [], options = {}) {
  const bin = resolveOsascript();
  if (!bin) {
    throw new Error("osascript is only supported on macOS");
  }
  return execFileAsync(bin, args, options);
}


function escapeAppleScriptString(value) {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ");
}

function escapePowerShellSingleQuoted(value) {
  return String(value ?? "").replace(/'/g, "''").replace(/[\r\n]+/g, " ");
}

function escapeXmlText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ");
}

/**
 * Build the desktop-notification command for a platform, or null when the
 * platform has no known notifier. Pure, so tests can assert the exact
 * invocation without spawning anything.
 */
export function buildNotifyCommand(title, body, { platform = process.platform } = {}) {
  const safeTitle = String(title ?? "").trim() || "Gemini Cooperation";
  const safeBody = String(body ?? "").trim();
  if (platform === "darwin") {
    return {
      channel: "macos-osascript",
      file: resolveOsascript({ platform }) || "osascript",
      args: [
        "-e",
        `display notification "${escapeAppleScriptString(safeBody)}" with title "${escapeAppleScriptString(safeTitle)}"`,
      ],
    };
  }
  if (platform === "win32") {
    const toastXml = `<toast><visual><binding template="ToastGeneric"><text>${escapeXmlText(safeTitle)}</text><text>${escapeXmlText(safeBody)}</text></binding></visual></toast>`;
    const script = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
      `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
      `$xml.LoadXml('${escapePowerShellSingleQuoted(toastXml)}')`,
      "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Gemini Cooperation').Show($toast)",
    ].join("; ");
    return {
      channel: "windows-toast",
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    };
  }
  if (platform === "linux") {
    return {
      channel: "linux-notify-send",
      file: "notify-send",
      args: [safeTitle, safeBody],
    };
  }
  return null;
}

/**
 * Deliver a desktop notification. Never throws: on any failure it logs
 * and reports { ok: false, channel: "log" } so callers can fall back to
 * in-app display. `execFileFn`/`logger` are injectable for tests.
 */
export async function notify(title, body, {
  platform = process.platform,
  execFileFn = null,
  logger = console,
  timeoutMs = 5000,
} = {}) {
  const cmd = buildNotifyCommand(title, body, { platform });
  if (!cmd) {
    logger?.warn?.(`[notify] no desktop notifier for ${platform}: ${title} — ${body}`);
    return { ok: false, channel: "log", error: `unsupported platform: ${platform}` };
  }
  const run = execFileFn || ((file, args) => execFileAsync(file, args, { timeout: timeoutMs }));
  try {
    await run(cmd.file, cmd.args);
    return { ok: true, channel: cmd.channel };
  } catch (err) {
    logger?.warn?.(`[notify] ${cmd.channel} failed (${err?.message || err}): ${title} — ${body}`);
    return { ok: false, channel: "log", error: err?.message || String(err) };
  }
}

/**
 * Probe whether something is listening on host:port (used to verify the
 * MCP port is actually released after MCP is switched off). Resolves
 * false on refusal/timeout; never throws.
 */
export function isPortListening(port, { host = "127.0.0.1", timeoutMs = 600, connectFn = null } = {}) {
  const targetPort = Number(port);
  if (!Number.isFinite(targetPort) || targetPort <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* already closed */ }
      resolve(value);
    };
    const socket = connectFn
      ? connectFn(targetPort, host)
      : net.connect({ port: targetPort, host });
    socket.setTimeout?.(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}
