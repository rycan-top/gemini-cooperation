import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ALLOWED_SHELLS = new Set(["/bin/zsh", "/bin/bash", "/bin/sh", "/usr/bin/zsh", "/usr/bin/bash", "/usr/bin/sh"]);

export function isMacOS(platform = process.platform) {
  return platform === "darwin";
}

export function isWindows(platform = process.platform) {
  return platform === "win32";
}

export function isLinux(platform = process.platform) {
  return platform === "linux";
}

/** Path module matching the (possibly injected) target platform. */
function pathFor(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Resolve the user's home directory for a platform.
 * Windows: %USERPROFILE% first (Git Bash may set HOME to a POSIX-style path
 * that native Windows tools cannot use), then %HOMEDRIVE%%HOMEPATH%.
 * POSIX: $HOME, then os.homedir().
 */
export function homeDir({ env = process.env, platform = process.platform, homedir = os.homedir } = {}) {
  if (platform === "win32") {
    const profile = String(env?.USERPROFILE || "").trim();
    if (profile) return profile;
    const drive = String(env?.HOMEDRIVE || "").trim();
    const homePath = String(env?.HOMEPATH || "").trim();
    if (drive && homePath) return `${drive}${homePath}`;
    return homedir();
  }
  const home = String(env?.HOME || "").trim();
  return home || homedir();
}

/**
 * Expand a leading "~", "~/" (and "~\" on Windows) to the home directory.
 * "~user" forms are left untouched. Returns the input unchanged otherwise.
 */
export function expandTilde(input, options = {}) {
  const platform = options.platform || process.platform;
  const s = String(input ?? "");
  if (s === "~") return homeDir({ ...options, platform });
  if (s.startsWith("~/") || (platform === "win32" && s.startsWith("~\\"))) {
    return pathFor(platform).join(homeDir({ ...options, platform }), s.slice(2));
  }
  return s;
}

/** Delimiter for PATH-style lists such as MAC_MCP_ALLOWED_DIRS. */
export function pathListDelimiter(platform = process.platform) {
  return platform === "win32" ? ";" : ":";
}

/**
 * Split a PATH-style list. On Windows entries are ";" separated so drive
 * letters ("C:\...") survive; on POSIX they are ":" separated (historical).
 */
export function splitPathList(raw, platform = process.platform) {
  return String(raw || "")
    .split(pathListDelimiter(platform))
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Default local data directory: ~/.gemini-cooperation (all platforms). */
export function cooperationDataDir(options = {}) {
  const platform = options.platform || process.platform;
  return pathFor(platform).join(homeDir({ ...options, platform }), ".gemini-cooperation");
}

/** Default export directory: ~/Documents/GeminiExports (all platforms). */
export function defaultExportDir(options = {}) {
  const platform = options.platform || process.platform;
  return pathFor(platform).join(homeDir({ ...options, platform }), "Documents", "GeminiExports");
}

/**
 * Structured "feature not available on this platform" result. API layers
 * return this marker instead of crashing on macOS-only functionality.
 * @param {string} feature @param {string} [platform] @param {string} [hint] */
export function unsupportedResult(feature, platform = process.platform, hint = "") {
  return {
    ok: false,
    unsupported: true,
    code: "UNSUPPORTED_PLATFORM",
    feature,
    platform,
    error: `${feature} is not supported on ${platform}${hint ? `. ${hint}` : ""}`,
  };
}

/** Error carrying the unsupported marker, for throw-style call sites. */
export function unsupportedError(feature, platform = process.platform, hint = "") {
  const result = unsupportedResult(feature, platform, hint);
  const err = /** @type {Error & Record<string, unknown>} */ (new Error(result.error));
  err.code = result.code;
  err.unsupported = true;
  err.feature = feature;
  err.platform = platform;
  return err;
}

/**
 * Capability matrix used by the degradation table / diagnostics.
 * Values: true = native, "fallback" = reduced equivalent, false = unsupported.
 */
export function platformCapabilities(platform = process.platform) {
  const mac = platform === "darwin";
  const win = platform === "win32";
  return {
    platform,
    cooperationWebUi: true,
    shell: true,
    clipboard: mac || win ? true : "fallback",
    openExternal: true,
    revealInFileManager: true,
    notification: mac ? true : "fallback",
    folderPicker: mac || win ? true : false,
    applescript: mac,
    shortcuts: mac,
    screenshot: mac,
    geminiNativeApp: mac,
    launchdTunnel: mac,
    bashTunnelScripts: win ? "fallback" : true,
  };
}

/** Resolve Windows PowerShell (pwsh preferred, then Windows PowerShell 5.1). */
export function resolvePowerShell({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  if (platform !== "win32") return null;
  const explicit = String(env?.MAC_MCP_POWERSHELL_BIN || "").trim();
  if (explicit) return explicit;
  const programFiles = String(env?.ProgramFiles || "C:\\Program Files").trim();
  const systemRoot = String(env?.SystemRoot || env?.windir || "C:\\Windows").trim();
  const candidates = [
    path.win32.join(programFiles, "PowerShell", "7", "pwsh.exe"),
    path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  // Windows PowerShell 5.1 ships with Windows 10/11; rely on PATH.
  return "powershell.exe";
}

/**
 * Resolve a safe interactive/login shell path for the current platform.
 * POSIX: filters out unsupported shells (such as fish/nu) that do not share
 * POSIX/zsh -lc semantics. Windows: PowerShell (pwsh / powershell.exe),
 * falling back to %ComSpec% (cmd.exe). Override with MAC_MCP_SHELL.
 */
export function resolveShell({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  const explicit = String(env?.MAC_MCP_SHELL || env?.GEMINI_COOPERATION_SHELL || "").trim();
  if (explicit) return explicit;

  if (platform === "win32") {
    const ps = resolvePowerShell({ env, platform, existsSync });
    if (ps) return ps;
    return String(env?.ComSpec || "cmd.exe").trim() || "cmd.exe";
  }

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
 * Build the argv to run a command string in the platform shell:
 * POSIX shells take "-lc <cmd>", PowerShell "-Command <cmd>",
 * cmd.exe "/d /s /c <cmd>".
 */
export function shellCommand(command, options = {}) {
  const platform = options.platform || process.platform;
  const shell = options.shell || resolveShell({ ...options, platform });
  const base = pathFor(platform).basename(String(shell)).toLowerCase();
  if (base === "pwsh.exe" || base === "pwsh" || base === "powershell.exe" || base === "powershell") {
    return { file: shell, args: ["-NoProfile", "-NonInteractive", "-Command", String(command)], kind: "powershell" };
  }
  if (base === "cmd.exe" || base === "cmd") {
    return { file: shell, args: ["/d", "/s", "/c", String(command)], kind: "cmd" };
  }
  return { file: shell, args: ["-lc", String(command)], kind: "posix" };
}

/**
 * Resolve a bash binary for helper scripts (tunnel start/stop scripts are bash).
 * Windows: Git Bash when present, otherwise null (callers degrade gracefully).
 * POSIX falls back to /bin/bash to preserve historical macOS behavior.
 */
export function resolveBash({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  const explicit = String(env?.MAC_MCP_BASH_BIN || "").trim();
  if (explicit) return explicit;
  if (platform === "win32") {
    const programFiles = String(env?.ProgramFiles || "C:\\Program Files").trim();
    const candidates = [
      path.win32.join(programFiles, "Git", "bin", "bash.exe"),
      path.win32.join(programFiles, "Git", "usr", "bin", "bash.exe"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
  if (existsSync("/bin/bash")) return "/bin/bash";
  if (existsSync("/usr/bin/bash")) return "/usr/bin/bash";
  return "bash";
}

/**
 * Resolve the git binary path, preserving /usr/bin/git preference when present.
 * Windows: Git for Windows install dir when present, otherwise "git" on PATH.
 */
export function resolveGit({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  if (platform === "win32") {
    const programFiles = String(env?.ProgramFiles || "C:\\Program Files").trim();
    const candidate = path.win32.join(programFiles, "Git", "cmd", "git.exe");
    if (existsSync(candidate)) return candidate;
    return "git";
  }
  if (existsSync("/usr/bin/git")) return "/usr/bin/git";
  return "git";
}

/** Resolve a Python 3 interpreter for helper CLIs. */
export function resolvePython({ env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  const explicit = String(env?.MAC_MCP_PYTHON_BIN || "").trim();
  if (explicit) return explicit;
  if (platform === "win32") return "python";
  const candidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "python3";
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
  const bin = resolveOsascript(options);
  if (!bin) {
    throw unsupportedError("osascript", options.platform || process.platform);
  }
  const { platform: _ignored, ...execOptions } = options;
  return execFileAsync(bin, args, execOptions);
}

/**
 * Low-level command runner with optional stdin. Injectable for tests:
 * options.execFileImpl(file, args, { input, timeout, env, cwd }) must
 * resolve to { stdout, stderr } and reject with an error carrying .code.
 */
export function runPlatformCommand(file, args = [], options = {}) {
  const { input, timeout = 10_000, env, cwd, execFileImpl } = options;
  if (typeof execFileImpl === "function") {
    return execFileImpl(file, args, { input, timeout, env, cwd });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env: env || process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Command timed out after ${timeout}ms: ${file}`));
      }
    }, timeout);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ stdout, stderr, code });
        } else {
          const err = /** @type {Error & Record<string, unknown>} */ (new Error(stderr.trim() || `${file} exited with code ${code}`));
          err.code = code;
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        }
      }
    });
    if (input !== undefined && input !== null) {
      child.stdin.end(String(input), "utf8");
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Command to open a URL / file / folder with the OS default handler,
 * or reveal it in Finder / Explorer / the Linux file manager.
 * Windows uses `cmd /c start` (the documented shell-open route) and
 * `explorer /select,` for reveal (explorer exits 1 even on success).
 */
export function openExternalCommand(target, { platform = process.platform, reveal = false, env = process.env } = {}) {
  const value = String(target || "");
  if (platform === "darwin") {
    return { file: "/usr/bin/open", args: reveal ? ["-R", value] : [value] };
  }
  if (platform === "win32") {
    if (reveal) {
      return { file: "explorer.exe", args: [`/select,${value}`], tolerateExitCode: 1 };
    }
    const comSpec = String(env?.ComSpec || "cmd.exe").trim() || "cmd.exe";
    return { file: comSpec, args: ["/d", "/s", "/c", "start", "", value] };
  }
  return { file: "xdg-open", args: [value] };
}

/** Open a URL/path with the OS default handler. Resolves { ok: true, ... }. */
export async function openExternal(target, options = {}) {
  const platform = options.platform || process.platform;
  const cmd = openExternalCommand(target, { ...options, platform });
  try {
    await runPlatformCommand(cmd.file, cmd.args, options);
  } catch (err) {
    if (!(cmd.tolerateExitCode !== undefined && err?.code === cmd.tolerateExitCode)) {
      throw err;
    }
  }
  return { ok: true, target: String(target || ""), reveal: Boolean(options.reveal), platform };
}

const PS_CLIPBOARD_READ =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw";
const PS_CLIPBOARD_WRITE =
  "[Console]::InputEncoding=[Text.Encoding]::UTF8; $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t";

/** Command to read ("read") or write ("write") the plain-text clipboard. */
export function clipboardCommand(action, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === "darwin") {
    return action === "write"
      ? { file: "/usr/bin/pbcopy", args: [] }
      : { file: "/usr/bin/pbpaste", args: [] };
  }
  if (platform === "win32") {
    const ps = resolvePowerShell({ ...options, platform });
    return {
      file: ps,
      args: ["-NoProfile", "-NonInteractive", "-Command", action === "write" ? PS_CLIPBOARD_WRITE : PS_CLIPBOARD_READ],
    };
  }
  if (platform === "linux") {
    return action === "write"
      ? { file: "xclip", args: ["-selection", "clipboard", "-i"] }
      : { file: "xclip", args: ["-selection", "clipboard", "-o"] };
  }
  return null;
}

/** Read plain-text clipboard. Throws unsupportedError on unknown platforms. */
export async function readClipboard(options = {}) {
  const platform = options.platform || process.platform;
  const cmd = clipboardCommand("read", { ...options, platform });
  if (!cmd) throw unsupportedError("clipboard", platform);
  const env = platform === "darwin"
    ? { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LC_CTYPE: "UTF-8" }
    : options.env;
  try {
    const { stdout } = await runPlatformCommand(cmd.file, cmd.args, { timeout: 4000, ...options, env });
    return String(stdout || "");
  } catch (err) {
    if (err?.code === "ENOENT") throw unsupportedError("clipboard", platform, `${cmd.file} not found.`);
    throw err;
  }
}

/** Write plain-text clipboard. Resolves { ok: true }. */
export async function writeClipboard(text, options = {}) {
  const platform = options.platform || process.platform;
  const cmd = clipboardCommand("write", { ...options, platform });
  if (!cmd) throw unsupportedError("clipboard", platform);
  try {
    await runPlatformCommand(cmd.file, cmd.args, {
      timeout: 4000,
      ...options,
      input: String(text ?? ""),
    });
  } catch (err) {
    if (err?.code === "ENOENT") throw unsupportedError("clipboard", platform, `${cmd.file} not found.`);
    throw err;
  }
  return { ok: true, platform };
}

const PS_TOAST_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null",
  "$t=[System.Security.SecurityElement]::Escape($env:GC_NOTIFY_TITLE)",
  "$m=[System.Security.SecurityElement]::Escape($env:GC_NOTIFY_MESSAGE)",
  "$xml=New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$m</text></binding></visual></toast>\")",
  "$toast=[Windows.UI.Notifications.ToastNotification]::new($xml)",
  "$appId='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
].join("; ");

/**
 * Command to show a desktop notification. Title/message travel via argv
 * (macOS/Linux) or environment variables (Windows toast) — never interpolated
 * into script source.
 */
export function notificationCommand(title, message, options = {}) {
  const platform = options.platform || process.platform;
  const cleanTitle = String(title || "Gemini 协作");
  const cleanMessage = String(message || "");
  if (platform === "darwin") {
    const script = [
      "on run argv",
      "  display notification (item 1 of argv) with title (item 2 of argv) sound name (item 3 of argv)",
      "end run",
    ].join("\n");
    return {
      file: resolveOsascript({ platform, existsSync: options.existsSync }),
      args: ["-e", script, cleanMessage, cleanTitle, String(options.sound || "Glass")],
    };
  }
  if (platform === "win32") {
    return {
      file: resolvePowerShell({ ...options, platform }),
      args: ["-NoProfile", "-NonInteractive", "-Command", PS_TOAST_SCRIPT],
      env: { GC_NOTIFY_TITLE: cleanTitle, GC_NOTIFY_MESSAGE: cleanMessage },
    };
  }
  if (platform === "linux") {
    return { file: "notify-send", args: [cleanTitle, cleanMessage] };
  }
  return null;
}

let nativeNotificationHandler = null;

/**
 * Register a native desktop host notification handler (e.g. macOS Swift app
 * UNUserNotificationCenter via SSE bridge) so notifications display the real
 * Gemini Cooperation App icon instead of osascript's Script Editor icon.
 */
export function setNativeNotificationHandler(fn) {
  nativeNotificationHandler = typeof fn === "function" ? fn : null;
}

/**
 * Best-effort desktop notification. Never throws: resolves
 * { ok: true } or an unsupportedResult marker.
 */
export async function sendNotification(title, message, options = {}) {
  const platform = options.platform || process.platform;
  if (process.env.MAC_MCP_DISABLE_NOTIFY === "1" && !options.force) {
    return { ok: false, skipped: true, platform };
  }
  if (platform === "darwin" && nativeNotificationHandler && !options.execFile) {
    try {
      const res = await nativeNotificationHandler({
        title: String(title || "Gemini Cooperation"),
        body: String(message || ""),
        sound: String(options.sound || "Glass"),
      });
      if (res?.ok) return { ok: true, channel: "native-app", platform };
    } catch {
      // Fall through to osascript fallback when native host is unavailable
    }
  }
  const cmd = notificationCommand(title, message, { ...options, platform });
  if (!cmd || !cmd.file) return unsupportedResult("notification", platform);
  try {
    await runPlatformCommand(cmd.file, cmd.args, {
      timeout: 5000,
      ...options,
      env: { ...(options.env || process.env), ...(cmd.env || {}) },
    });
    return { ok: true, platform };
  } catch (err) {
    return { ok: false, platform, error: String(err?.message || err) };
  }
}

const PS_PICK_FOLDER_SCRIPT = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$d=New-Object System.Windows.Forms.FolderBrowserDialog",
  "if ($env:GC_PICK_PROMPT) { $d.Description=$env:GC_PICK_PROMPT }",
  "if ($env:GC_PICK_INITIAL -and (Test-Path -LiteralPath $env:GC_PICK_INITIAL)) { $d.SelectedPath=$env:GC_PICK_INITIAL }",
  "$d.ShowNewFolderButton=$true",
  "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
].join("; ");

/** Command for a native folder-picker dialog, or null when unsupported.
 * @param {{ prompt?: string, initialPath?: string, platform?: string, env?: NodeJS.ProcessEnv, existsSync?: (p: string) => boolean }} [options] */
export function pickFolderCommand({ prompt = "", initialPath = "", ...options } = {}) {
  const platform = options.platform || process.platform;
  if (platform === "win32") {
    return {
      file: resolvePowerShell({ ...options, platform }),
      args: ["-NoProfile", "-STA", "-Command", PS_PICK_FOLDER_SCRIPT],
      env: { GC_PICK_PROMPT: String(prompt || ""), GC_PICK_INITIAL: String(initialPath || "") },
    };
  }
  return null;
}

/**
 * Native folder picker for Windows (PowerShell FolderBrowserDialog).
 * macOS keeps its AppleScript dialog at the call site; other platforms
 * resolve an unsupportedResult marker instead of throwing.
 */
/** @param {{ prompt?: string, initialPath?: string, platform?: string, env?: NodeJS.ProcessEnv, existsSync?: (p: string) => boolean, execFileImpl?: Function, timeout?: number }} [options] */
export async function pickFolder(options = {}) {
  const platform = options.platform || process.platform;
  const cmd = pickFolderCommand({ ...options, platform });
  if (!cmd) return unsupportedResult("folder-picker", platform, "请手动输入文件夹路径。");
  const { stdout } = await runPlatformCommand(cmd.file, cmd.args, {
    timeout: 120_000,
    ...options,
    env: { ...(options.env || process.env), ...(cmd.env || {}) },
  });
  const picked = String(stdout || "").trim();
  if (!picked) return { ok: true, cancelled: true, path: "", platform };
  return { ok: true, cancelled: false, path: picked, platform };
}

/**
 * Command to zip a directory bundle. POSIX uses `zip -rq`; Windows uses
 * PowerShell Compress-Archive with paths passed via environment variables.
 */
/** @param {{ zipPath?: string, bundleName?: string, cwd?: string, platform?: string, env?: NodeJS.ProcessEnv, existsSync?: (p: string) => boolean }} [options] */
export function zipDirectoryCommand({ zipPath, bundleName, cwd, ...options } = {}) {
  const platform = options.platform || process.platform;
  if (platform === "win32") {
    const source = cwd && bundleName ? path.win32.join(cwd, bundleName) : String(bundleName || "");
    return {
      file: resolvePowerShell({ ...options, platform }),
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Compress-Archive -LiteralPath $env:GC_ZIP_SOURCE -DestinationPath $env:GC_ZIP_DEST -Force",
      ],
      env: { GC_ZIP_SOURCE: source, GC_ZIP_DEST: String(zipPath || "") },
    };
  }
  return { file: "zip", args: ["-rq", String(zipPath || ""), String(bundleName || "")] };
}

let cachedNodeManagerBins = null;

function discoverNodeManagerBins(home, platform) {
  if (platform === "win32" || !home) return [];
  if (cachedNodeManagerBins && cachedNodeManagerBins.home === home) {
    return cachedNodeManagerBins.dirs;
  }
  const dirs = [];
  const addIfDir = (dir) => {
    try {
      if (dir && fs.statSync(dir).isDirectory()) dirs.push(dir);
    } catch {
      // ignore missing path
    }
  };
  // Prefer highest semver nvm Node version (so npm/npx match Node >=22 instead of legacy /usr/local/bin/node v12)
  const nvmDir = path.posix.join(home, ".nvm", "versions", "node");
  try {
    const entries = fs.readdirSync(nvmDir)
      .filter((name) => /^v\d+/.test(name))
      .sort((a, b) => {
        const pa = a.replace(/^v/, "").split(".").map((n) => Number(n) || 0);
        const pb = b.replace(/^v/, "").split(".").map((n) => Number(n) || 0);
        for (let i = 0; i < 3; i += 1) {
          if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
        }
        return 0;
      });
    for (const ver of entries) {
      const bin = path.posix.join(nvmDir, ver, "bin");
      if (fs.existsSync(path.posix.join(bin, "npm")) || fs.existsSync(path.posix.join(bin, "node"))) {
        dirs.push(bin);
        break;
      }
    }
  } catch {
    // nvm not installed
  }
  addIfDir(path.posix.join(home, ".volta", "bin"));
  addIfDir(path.posix.join(home, ".fnm", "aliases", "default", "bin"));
  addIfDir(path.posix.join(home, ".asdf", "shims"));
  addIfDir(path.posix.join(home, ".mise", "shims"));
  cachedNodeManagerBins = { home, dirs };
  return dirs;
}

/**
 * High-priority per-user Node / runtime bin dirs that MUST stay ahead of
 * `/usr/local/bin` even after macOS `/etc/zprofile` runs `path_helper` in `-lc`.
 */
export function preferredRuntimePathPrefix({ env = process.env, platform = process.platform } = {}) {
  if (platform === "win32") return "";
  const home = homeDir({ env, platform });
  const p = pathFor(platform);
  const dirs = [
    ...discoverNodeManagerBins(home, platform),
    p.dirname(process.execPath),
    p.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
  ];
  const seen = new Set();
  return dirs.filter((d) => {
    if (!d || seen.has(d)) return false;
    seen.add(d);
    return true;
  }).join(pathListDelimiter(platform));
}

/** PATH augmented with per-user / package-manager bin dirs for the platform. */
export function augmentedPath({ env = process.env, platform = process.platform } = {}) {
  const delimiter = pathListDelimiter(platform);
  const home = homeDir({ env, platform });
  const p = pathFor(platform);
  const extra = platform === "win32"
    ? [p.join(home, ".local", "bin"), p.dirname(process.execPath)]
    : [
        ...discoverNodeManagerBins(home, platform),
        p.dirname(process.execPath),
        p.join(home, ".local", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ];
  const rawExisting = String(env?.PATH || env?.Path || "").split(delimiter).filter(Boolean);
  const seen = new Set();
  const merged = [];
  for (const entry of [...extra, ...rawExisting]) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  return merged.join(delimiter);
}

/**
 * Signal a process group on POSIX, or just the process on Windows
 * (negative PIDs / process groups do not exist there).
 */
export function killProcessGroup(pid, signal = "SIGTERM", platform = process.platform) {
  if (platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // fall through to single-process kill
    }
  }
  process.kill(pid, signal);
  return true;
}

/** Candidate Chromium-family browser binaries for headless checks.
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, home?: string }} [options] */
export function chromeCandidates({ env = process.env, platform = process.platform, home } = {}) {
  const explicit = String(env?.MAC_MCP_CHROME_BIN || "").trim();
  const list = explicit ? [explicit] : [];
  if (platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (platform === "win32") {
    const programFiles = String(env?.ProgramFiles || "C:\\Program Files").trim();
    const programFilesX86 = String(env?.["ProgramFiles(x86)"] || "C:\\Program Files (x86)").trim();
    const localAppData = String(
      env?.LOCALAPPDATA || path.win32.join(home || homeDir({ env, platform }), "AppData", "Local"),
    ).trim();
    for (const root of [programFiles, programFilesX86, localAppData]) {
      list.push(
        path.win32.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.win32.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        path.win32.join(root, "Chromium", "Application", "chrome.exe"),
      );
    }
  } else {
    list.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
    );
  }
  return list;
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
  if (platform === "darwin" && nativeNotificationHandler && !execFileFn) {
    try {
      const res = await nativeNotificationHandler({
        title: String(title ?? "").trim() || "Gemini Cooperation",
        body: String(body ?? "").trim(),
      });
      if (res?.ok) return { ok: true, channel: "native-app" };
    } catch {
      // Fall through to osascript fallback
    }
  }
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
