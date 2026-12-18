import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ALLOWED_SHELLS = new Set(["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/bin/zsh", "/usr/bin/bash", "/usr/bin/sh"]);

export function isMacOS(platform = process.platform) {
  return platform === "darwin";
}

/**
 * Resolve a safe interactive/login shell path for the current platform.
 * Filters out unsupported shells (such as fish/nu) that do not share POSIX/zsh -lc semantics.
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
 */
export function resolveBash({ existsSync = fs.existsSync } = {}) {
  if (existsSync("/bin/bash")) return "/bin/bash";
  if (existsSync("/usr/bin/bash")) return "/usr/bin/bash";
  return "bash";
}

/**
 * Resolve the git binary path, preserving /usr/bin/git preference when present.
 */
export function resolveGit({ existsSync = fs.existsSync } = {}) {
  if (existsSync("/usr/bin/git")) return "/usr/bin/git";
  return "git";
}

/**
 * Resolve the osascript binary path on macOS, or null on non-macOS platforms.
 */
export function resolveOsascript({ platform = process.platform, existsSync = fs.existsSync } = {}) {
  if (platform !== "darwin") return null;
  if (existsSync("/usr/bin/osascript")) return "/usr/bin/osascript";
  return "osascript";
}

/**
 * Execute an AppleScript snippet on macOS. Rejects explicitly on non-macOS hosts.
 */
export async function runOsascript(args = [], options = {}) {
  const bin = resolveOsascript();
  if (!bin) {
    throw new Error("osascript is only supported on macOS");
  }
  return execFileAsync(bin, args, options);
}
