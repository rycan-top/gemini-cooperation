import assert from "node:assert/strict";
import test from "node:test";
import {
  isMacOS,
  resolveGit,
  resolveOsascript,
  resolveShell,
  chromeCandidates,
  clipboardCommand,
  cooperationDataDir,
  defaultExportDir,
  expandTilde,
  homeDir,
  isWindows,
  notificationCommand,
  openExternal,
  openExternalCommand,
  pickFolder,
  platformCapabilities,
  readClipboard,
  resolveBash,
  resolvePowerShell,
  resolvePython,
  sendNotification,
  shellCommand,
  splitPathList,
  unsupportedResult,
  writeClipboard,
  zipDirectoryCommand,
} from "../src/platform.js";

test("platform helpers: isMacOS", () => {
  assert.equal(isMacOS("darwin"), true);
  assert.equal(isMacOS("linux"), false);
});

test("platform helpers: resolveShell filters unsupported shells and respects platform fallback", () => {
  const existing = new Set(["/bin/zsh", "/bin/bash", "/bin/sh"]);
  const exists = (p) => existing.has(p);

  assert.equal(resolveShell({ env: { SHELL: "/opt/homebrew/bin/fish" }, platform: "darwin", existsSync: exists }), "/bin/zsh");
  assert.equal(resolveShell({ env: { SHELL: "/bin/bash" }, platform: "darwin", existsSync: exists }), "/bin/bash");
  assert.equal(resolveShell({ env: { SHELL: "/bin/zsh" }, platform: "linux", existsSync: exists }), "/bin/zsh");
  assert.equal(
    resolveShell({ env: {}, platform: "linux", existsSync: (p) => p === "/bin/bash" || p === "/bin/sh" }),
    "/bin/bash",
  );
  assert.equal(resolveShell({ env: {}, platform: "linux", existsSync: () => false }), "/bin/sh");
});

test("platform helpers: resolveGit and resolveOsascript", () => {
  assert.equal(resolveGit({ platform: "linux", existsSync: () => true }), "/usr/bin/git");
  assert.equal(resolveGit({ platform: "linux", existsSync: () => false }), "git");
  assert.equal(resolveOsascript({ platform: "linux", existsSync: () => true }), null);
  assert.equal(resolveOsascript({ platform: "darwin", existsSync: () => false }), "osascript");
});


const WIN_ENV = {
  USERPROFILE: "C:\\Users\\Can",
  ProgramFiles: "C:\\Program Files",
  SystemRoot: "C:\\Windows",
  ComSpec: "C:\\Windows\\System32\\cmd.exe",
  LOCALAPPDATA: "C:\\Users\\Can\\AppData\\Local",
};

test("platform win32: homeDir / expandTilde / data dirs", () => {
  assert.equal(isWindows("win32"), true);
  assert.equal(homeDir({ env: WIN_ENV, platform: "win32" }), "C:\\Users\\Can");
  assert.equal(
    homeDir({ env: { HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Can" }, platform: "win32" }),
    "D:\\Users\\Can",
  );
  // Git Bash HOME must not win over USERPROFILE on Windows.
  assert.equal(homeDir({ env: { ...WIN_ENV, HOME: "/c/Users/Can" }, platform: "win32" }), "C:\\Users\\Can");
  assert.equal(homeDir({ env: { HOME: "/home/can" }, platform: "linux" }), "/home/can");
  assert.equal(expandTilde("~", { env: WIN_ENV, platform: "win32" }), "C:\\Users\\Can");
  assert.equal(expandTilde("~/Documents", { env: WIN_ENV, platform: "win32" }), "C:\\Users\\Can\\Documents");
  assert.equal(expandTilde("~\\Documents", { env: WIN_ENV, platform: "win32" }), "C:\\Users\\Can\\Documents");
  assert.equal(expandTilde("~other/x", { env: WIN_ENV, platform: "win32" }), "~other/x");
  assert.equal(cooperationDataDir({ env: WIN_ENV, platform: "win32" }), "C:\\Users\\Can\\.gemini-cooperation");
  assert.equal(defaultExportDir({ env: WIN_ENV, platform: "win32" }), "C:\\Users\\Can\\Documents\\GeminiExports");
});

test("platform win32: splitPathList keeps drive letters", () => {
  assert.deepEqual(splitPathList("C:\\Projects;D:\\Work", "win32"), ["C:\\Projects", "D:\\Work"]);
  assert.deepEqual(splitPathList("~/Projects:~/Developer", "darwin"), ["~/Projects", "~/Developer"]);
});

test("platform win32: shell resolution and command argv", () => {
  const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const winPs = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  assert.equal(
    resolveShell({ env: WIN_ENV, platform: "win32", existsSync: (p) => p === pwsh }),
    pwsh,
  );
  assert.equal(
    resolveShell({ env: WIN_ENV, platform: "win32", existsSync: (p) => p === winPs }),
    winPs,
  );
  assert.equal(resolveShell({ env: WIN_ENV, platform: "win32", existsSync: () => false }), "powershell.exe");
  assert.equal(
    resolveShell({ env: { ...WIN_ENV, MAC_MCP_SHELL: "cmd.exe" }, platform: "win32", existsSync: () => false }),
    "cmd.exe",
  );
  assert.equal(resolvePowerShell({ env: WIN_ENV, platform: "linux", existsSync: () => true }), null);

  assert.deepEqual(
    shellCommand("npm test", { env: WIN_ENV, platform: "win32", existsSync: () => false }),
    { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", "npm test"], kind: "powershell" },
  );
  assert.deepEqual(
    shellCommand("dir", { platform: "win32", shell: "C:\\Windows\\System32\\cmd.exe" }).args,
    ["/d", "/s", "/c", "dir"],
  );
  assert.deepEqual(
    shellCommand("ls", { platform: "darwin", shell: "/bin/zsh" }),
    { file: "/bin/zsh", args: ["-lc", "ls"], kind: "posix" },
  );
});

test("platform win32: bash/git/python resolution", () => {
  const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
  assert.equal(resolveBash({ env: WIN_ENV, platform: "win32", existsSync: (p) => p === gitBash }), gitBash);
  assert.equal(resolveBash({ env: WIN_ENV, platform: "win32", existsSync: () => false }), null);
  assert.equal(resolveBash({ env: {}, platform: "linux", existsSync: (p) => p === "/bin/bash" }), "/bin/bash");
  const gitExe = "C:\\Program Files\\Git\\cmd\\git.exe";
  assert.equal(resolveGit({ env: WIN_ENV, platform: "win32", existsSync: (p) => p === gitExe }), gitExe);
  assert.equal(resolveGit({ env: WIN_ENV, platform: "win32", existsSync: () => false }), "git");
  assert.equal(resolvePython({ env: WIN_ENV, platform: "win32", existsSync: () => false }), "python");
});

test("platform win32: openExternal uses start / explorer reveal", async () => {
  assert.deepEqual(openExternalCommand("https://gemini.google.com/app/x", { platform: "win32", env: WIN_ENV }), {
    file: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/s", "/c", "start", "", "https://gemini.google.com/app/x"],
  });
  assert.deepEqual(openExternalCommand("C:\\Users\\Can\\a.md", { platform: "win32", reveal: true, env: WIN_ENV }), {
    file: "explorer.exe",
    args: ["/select,C:\\Users\\Can\\a.md"],
    tolerateExitCode: 1,
  });
  assert.deepEqual(openExternalCommand("/tmp/a.md", { platform: "darwin", reveal: true }), {
    file: "/usr/bin/open",
    args: ["-R", "/tmp/a.md"],
  });

  const calls = [];
  const result = await openExternal("C:\\Users\\Can\\a.md", {
    platform: "win32",
    reveal: true,
    env: WIN_ENV,
    execFileImpl: async (file, args) => {
      calls.push([file, args]);
      const err = new Error("explorer exit 1");
      err.code = 1;
      throw err;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0][0], "explorer.exe");
});

test("platform win32: clipboard via PowerShell with UTF-8 stdin", async () => {
  const read = clipboardCommand("read", { platform: "win32", env: WIN_ENV, existsSync: () => false });
  assert.equal(read.file, "powershell.exe");
  assert.match(read.args.at(-1), /Get-Clipboard -Raw/);
  const write = clipboardCommand("write", { platform: "win32", env: WIN_ENV, existsSync: () => false });
  assert.match(write.args.at(-1), /Set-Clipboard/);
  assert.deepEqual(clipboardCommand("read", { platform: "darwin" }), { file: "/usr/bin/pbpaste", args: [] });
  assert.equal(clipboardCommand("read", { platform: "freebsd" }), null);

  let written = null;
  await writeClipboard("你好 Gemini", {
    platform: "win32",
    env: WIN_ENV,
    existsSync: () => false,
    execFileImpl: async (file, args, opts) => {
      written = { file, input: opts.input };
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(written.input, "你好 Gemini");

  const text = await readClipboard({
    platform: "win32",
    env: WIN_ENV,
    existsSync: () => false,
    execFileImpl: async () => ({ stdout: "clip text", stderr: "" }),
  });
  assert.equal(text, "clip text");

  await assert.rejects(
    () => readClipboard({ platform: "freebsd" }),
    (err) => err.unsupported === true && err.code === "UNSUPPORTED_PLATFORM",
  );
});

test("platform win32: notification toast passes text via env, never script", async () => {
  const cmd = notificationCommand("标题", "正文 $(danger)", {
    platform: "win32",
    env: WIN_ENV,
    existsSync: () => false,
  });
  assert.equal(cmd.file, "powershell.exe");
  assert.equal(cmd.env.GC_NOTIFY_TITLE, "标题");
  assert.equal(cmd.env.GC_NOTIFY_MESSAGE, "正文 $(danger)");
  assert.ok(!cmd.args.at(-1).includes("danger"));

  let seenEnv = null;
  const ok = await sendNotification("t", "m", {
    platform: "win32",
    env: WIN_ENV,
    existsSync: () => false,
    force: true,
    execFileImpl: async (file, args, opts) => {
      seenEnv = opts.env;
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(seenEnv.GC_NOTIFY_TITLE, "t");

  const unsupported = await sendNotification("t", "m", { platform: "freebsd", force: true });
  assert.equal(unsupported.unsupported, true);
  assert.equal(unsupported.code, "UNSUPPORTED_PLATFORM");
});

test("platform: unsupported marker and capabilities", async () => {
  assert.deepEqual(unsupportedResult("screenshot", "win32"), {
    ok: false,
    unsupported: true,
    code: "UNSUPPORTED_PLATFORM",
    feature: "screenshot",
    platform: "win32",
    error: "screenshot is not supported on win32",
  });
  const win = platformCapabilities("win32");
  assert.equal(win.cooperationWebUi, true);
  assert.equal(win.applescript, false);
  assert.equal(win.screenshot, false);
  assert.equal(win.folderPicker, true);
  assert.equal(platformCapabilities("darwin").applescript, true);

  const picked = await pickFolder({ platform: "linux" });
  assert.equal(picked.unsupported, true);
  assert.equal(picked.feature, "folder-picker");
});

test("platform win32: zip via Compress-Archive and chrome candidates", () => {
  const zip = zipDirectoryCommand({
    zipPath: "C:\\Users\\Can\\Documents\\GeminiExports\\bundle.zip",
    bundleName: "bundle",
    cwd: "C:\\Users\\Can\\Documents\\GeminiExports",
    platform: "win32",
    env: WIN_ENV,
    existsSync: () => false,
  });
  assert.equal(zip.file, "powershell.exe");
  assert.match(zip.args.at(-1), /Compress-Archive/);
  assert.equal(zip.env.GC_ZIP_SOURCE, "C:\\Users\\Can\\Documents\\GeminiExports\\bundle");
  assert.deepEqual(
    zipDirectoryCommand({ zipPath: "/tmp/b.zip", bundleName: "b", platform: "darwin" }),
    { file: "zip", args: ["-rq", "/tmp/b.zip", "b"] },
  );

  const candidates = chromeCandidates({ env: WIN_ENV, platform: "win32" });
  assert.ok(candidates.includes("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"));
  assert.ok(candidates.includes("C:\\Users\\Can\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe"));
});
