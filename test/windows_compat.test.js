import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildSshCliCommand, probeHost } from "../src/cooperation/hosts.js";
import { locateAgyBinary } from "../src/cooperation/agy_probe.js";
import { scanInstalledProviders } from "../src/cooperation/providers.js";
import { detectAgents, _setQuotaLoaderForTest } from "../src/tools/local_agents.js";

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "gc-win-compat-"));
process.env.GC_PROVIDERS_DIR = path.join(tmp, "providers-cfg");
process.env.GC_LOCAL_AGENTS_CONFIG = path.join(tmp, "local-agents.json");

try {
  // 1. Windows SSH probe disables POSIX ControlMaster Unix sockets and never injects /usr/bin/nc
  let capturedWinArgs = [];
  const winSampleOut = [
    "===HOST===", "win-test-vps",
    "===OS===", "Ubuntu 24.04",
    "===KERNEL===", "6.8.0",
    "===UPTIME===", "1200 2400",
    "===LOAD===", "0.1 0.1 0.1",
    "===CORES===", "2",
    "===CPU1===", "cpu 100 0 20 880 0 0 0 0 0 0",
    "===CPU2===", "cpu 110 0 20 970 0 0 0 0 0 0",
    "===MEM===", "MemTotal: 2048000 kB\nMemAvailable: 1024000 kB",
    "===DISK===", "/dev/vda1 10000 2500 7500 25% /",
    "===NET===", "1000 2000",
    "===PROCS===", "",
  ].join("\n");

  const snapWin = await probeHost(
    { name: "VPS", host: "198.51.100.12", port: 2222, user: "root", keyPath: "" },
    {
      platform: "win32",
      updateCache: false,
      execFileFn: async (_bin, args) => {
        capturedWinArgs = args;
        return { stdout: winSampleOut, stderr: "" };
      },
    },
  );
  assert.equal(snapWin.ok, true);
  assert.ok(capturedWinArgs.includes("ControlMaster=no"), "win32 SSH must disable ControlMaster");
  assert.ok(capturedWinArgs.includes("ControlPath=none"), "win32 SSH must disable ControlPath");
  assert.ok(!capturedWinArgs.some((a) => String(a).includes("/usr/bin/nc")), "win32 SSH must not use /usr/bin/nc");

  const winCmd = buildSshCliCommand(
    { host: "198.51.100.12", port: 2222, user: "root", keyPath: "C:\\Users\\demo\\.ssh\\id_ed25519" },
    { platform: "win32" },
  );
  assert.equal(winCmd, 'ssh -i "C:\\Users\\demo\\.ssh\\id_ed25519" -p 2222 root@198.51.100.12');

  // 2. Windows agy.cmd / agy.exe discovery
  const winHome = path.join(tmp, "win-home");
  const npmBin = path.join(winHome, "AppData", "Roaming", "npm");
  const localPrograms = path.join(winHome, "AppData", "Local", "Programs");
  const appData = path.join(winHome, "AppData", "Roaming");
  const localAppData = path.join(winHome, "AppData", "Local");
  fs.mkdirSync(npmBin, { recursive: true });
  fs.mkdirSync(path.join(localPrograms, "cursor"), { recursive: true });
  fs.mkdirSync(path.join(localPrograms, "Antigravity"), { recursive: true });
  fs.mkdirSync(path.join(localPrograms, "Microsoft VS Code"), { recursive: true });
  fs.mkdirSync(path.join(localAppData, "AnthropicClaude"), { recursive: true });
  fs.mkdirSync(path.join(appData, "Claude"), { recursive: true });

  const agyCmd = path.join(npmBin, "agy.cmd");
  const codexCmd = path.join(npmBin, "codex.cmd");
  const cursorExe = path.join(localPrograms, "cursor", "Cursor.exe");
  const antigravityExe = path.join(localPrograms, "Antigravity", "Antigravity.exe");
  const vscodeExe = path.join(localPrograms, "Microsoft VS Code", "Code.exe");
  const claudeExe = path.join(localAppData, "AnthropicClaude", "claude.exe");
  for (const f of [agyCmd, codexCmd, cursorExe, antigravityExe, vscodeExe, claudeExe]) {
    fs.writeFileSync(f, "stub");
  }

  const foundAgy = locateAgyBinary({
    platform: "win32",
    home: winHome,
    env: { APPDATA: appData, LOCALAPPDATA: localAppData, PATH: "" },
  });
  assert.equal(foundAgy, agyCmd, "locateAgyBinary must find agy.cmd in APPDATA\\npm on win32");

  // 3. Windows providers software scanner
  const winProviders = scanInstalledProviders({
    platformOverride: "win32",
    homeOverride: winHome,
    appsDirOverride: localPrograms,
    envOverride: { APPDATA: appData, LOCALAPPDATA: localAppData, PATH: npmBin },
  });
  const byProvId = Object.fromEntries(winProviders.map((x) => [x.id, x]));
  assert.equal(byProvId.openai.detected, true, "codex.cmd should be detected on win32");
  assert.equal(byProvId.anthropic.detected, true, "AnthropicClaude\\claude.exe should be detected on win32");
  assert.equal(byProvId.cursor.detected, true, "Cursor.exe should be detected on win32");

  // 4. Windows local_agents CLI + desktop app detection
  _setQuotaLoaderForTest(async () => ({}));
  const winAgents = await detectAgents({
    force: true,
    platform: "win32",
    home: winHome,
    envPath: npmBin,
    systemDirs: [],
    appRoots: [localPrograms, localAppData],
  });
  const winAgentMap = Object.fromEntries(winAgents.map((a) => [a.id, a]));
  assert.equal(winAgentMap.agy?.binary, agyCmd);
  assert.equal(winAgentMap.codex?.binary, codexCmd);
  assert.equal(winAgentMap["antigravity-desktop"]?.bundle, antigravityExe);
  assert.equal(winAgentMap.cursor?.bundle, cursorExe);
  assert.equal(winAgentMap.vscode?.bundle, vscodeExe);
  assert.equal(winAgentMap["claude-desktop"]?.bundle, claudeExe);
  _setQuotaLoaderForTest(null);

  // 5. Windows launcher & installer scripts exist with expected flags
  const ps1 = await fsp.readFile("start-windows.ps1", "utf8");
  assert.ok(ps1.includes("--app="), "start-windows.ps1 should support Edge/Chrome standalone App Window");
  assert.ok(ps1.includes("--oauth"), "start-windows.ps1 should support MCP OAuth mode");
  const installPs1 = await fsp.readFile("scripts/install-windows.ps1", "utf8");
  assert.ok(installPs1.includes("Gemini Cooperation.lnk"), "install-windows.ps1 should create Desktop shortcut");

  console.log("PASS: windows_compat.test.js (SSH, agy_probe, providers scan, local_agents, launchers)");
} finally {
  await fsp.rm(tmp, { recursive: true, force: true });
}
