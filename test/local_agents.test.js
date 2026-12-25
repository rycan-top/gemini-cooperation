import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gc-local-agents-"));
process.env.GC_LOCAL_AGENTS_CONFIG = path.join(tmp, "local-agents.json");
process.env.MAC_MCP_ALLOWED_DIRS = tmp;
process.env.GC_LOCAL_AGENT_TASKS_DIR = path.join(tmp, "agent-tasks");

const {
  AGENT_DICTIONARY,
  AGENT_PRESETS,
  platformBinNames,
  parseModelConfig,
  detectAgents,
  displayGroups,
  setAgentEnabled,
  upsertCustomAgent,
  removeCustomAgent,
  buildChildEnvForBinary,
  dispatchAgent,
  probeEnabledCliAgents,
  getAgentTask,
  getAgentTaskStatus,
  waitAgentTask,
  _setQuotaLoaderForTest,
  _setDesktopRunnerForTest,
} = await import("../src/tools/local_agents.js");

// 1. Recognition dictionary: Top-18 CLI + Top-20 Desktop mainstream agents (38 total, no VS Code), channels assigned, no auto-approve flags
assert.equal(AGENT_DICTIONARY, AGENT_PRESETS);
assert.equal(AGENT_DICTIONARY.length, 38);
assert.equal(AGENT_DICTIONARY.filter((p) => p.kind === "cli").length, 18);
assert.equal(AGENT_DICTIONARY.filter((p) => p.kind === "desktop").length, 20);
const byId = Object.fromEntries(AGENT_DICTIONARY.map((p) => [p.id, p]));
assert.equal(byId["antigravity-desktop"].channel, "cdp");
assert.equal(byId["gemini-app"].channel, "queue");
assert.equal(byId["claude-desktop"].channel, "none");
assert.equal(byId["cursor"].channel, "none");
assert.equal(byId["vscode"], undefined);
for (const p of AGENT_DICTIONARY) {
  if (!p.buildArgs) continue;
  const args = p.buildArgs("hello", "m").join(" ");
  assert.ok(!/dangerously|yes-always|--yolo/.test(args), `${p.id} must not auto-approve`);
}

// 2. Platform filtering: macOS never surfaces .cmd/.exe; win32 never surfaces bare cmd
assert.deepEqual(platformBinNames(byId.codex, "darwin"), ["codex"]);
assert.ok(platformBinNames(byId.codex, "win32").includes("codex.cmd"));
assert.ok(platformBinNames(byId["command-code"], "darwin").includes("cmd"));
assert.ok(!platformBinNames(byId["command-code"], "win32").includes("cmd"));
assert.ok(!platformBinNames(byId["command-code"], "win32").includes("cmd.exe"));

// 3. Model config parsing: names only, secrets never returned
const home = path.join(tmp, "home");
fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({
  env: {
    ANTHROPIC_MODEL: "GLM-5.3",
    ANTHROPIC_BASE_URL: "https://joycode.example.com/v1?key=should-not-leak",
    ANTHROPIC_AUTH_TOKEN: "sk-secret-value",
  },
}));
const claudeModel = parseModelConfig(byId.claude, home);
assert.equal(claudeModel.model, "GLM-5.3");
assert.equal(claudeModel.provider, "joycode.example.com");
assert.ok(!JSON.stringify(claudeModel).includes("secret"));
assert.ok(!JSON.stringify(claudeModel).includes("should-not-leak"));

fs.writeFileSync(path.join(home, ".codex", "config.toml"),
  'model = "JD-GLM-5.2"\nmodel_provider = "jd"\n\n[mcp_servers.x.env]\nAPI_KEY = "sk-secret"\n');
const codexModel = parseModelConfig(byId.codex, home);
assert.equal(codexModel.model, "JD-GLM-5.2");
assert.equal(codexModel.provider, "jd");
assert.ok(!JSON.stringify(codexModel).includes("secret"));

fs.writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({ security: {} }));
assert.equal(parseModelConfig(byId.gemini, home), null);
assert.equal(parseModelConfig(byId.agy, home), null);

// 4. Fact-based detection: only installed agents returned; nvm_fallback defaults OFF
const binDir = path.join(home, ".local", "bin");
fs.mkdirSync(binDir, { recursive: true });
const isWin = process.platform === "win32";
for (const name of ["agy", "gemini", "claude"]) {
  const f = path.join(binDir, isWin ? `${name}.cmd` : name);
  fs.writeFileSync(f, isWin ? "@echo fake-agent-output PATH=%PATH%\r\n" : "#!/bin/sh\necho \"fake-agent-output PATH=$PATH\"\n");
  fs.chmodSync(f, 0o755);
}
if (isWin) {
  const f = path.join(binDir, "codex.cmd");
  fs.writeFileSync(f, "@echo codex-out PATH=%PATH%\r\n");
  fs.chmodSync(f, 0o755);
}
const nvmBinDir = path.join(home, ".nvm", "versions", "node", "v16.13.0", "bin");
fs.mkdirSync(nvmBinDir, { recursive: true });
const fakeCodex = path.join(nvmBinDir, isWin ? "codex.cmd" : "codex");
fs.writeFileSync(fakeCodex, isWin ? "@echo codex-out PATH=%PATH%\r\n" : "#!/bin/sh\necho \"codex-out PATH=$PATH\"\n");
fs.chmodSync(fakeCodex, 0o755);

_setQuotaLoaderForTest(async () => ({
  gemini: { plan: "AI Pro", windows: [{ label: "5h 窗口", usedPercent: 40, resetAt: null }] },
}));
const isoScan = { home, platform: process.platform, envPath: "", systemDirs: [], appRoots: [path.join(home, "Applications")] };
const agents = await detectAgents({ force: true, ...isoScan });
const found = Object.fromEntries(agents.map((a) => [a.id, a]));
assert.equal(found.agy.installed, true);
assert.equal(found.agy.source, "path");
assert.equal(found.agy.enabled, true, "primary installed CLI defaults enabled");
assert.equal(found.gemini.installed, true);
assert.equal(found.claude.installed, true);
assert.equal(found.claude.model, "GLM-5.3");
assert.equal(found.agy.quota.plan, "AI Pro");
if (isWin) {
  assert.equal(found.codex.installed, true, "win32 codex via primary dir"); assert.notEqual(found.codex.source, "nvm_fallback");
} else {
  assert.equal(found.codex.installed, true);
  assert.equal(found.codex.source, "nvm_fallback");
  assert.equal(found.codex.enabled, true, "Way A: inactive nvm fallback also defaults enabled");
}
// Uninstalled dictionary entries must NOT appear in fact-based agents list
assert.equal(found.cline, undefined, "uninstalled cline must not appear");
assert.equal(found.aider, undefined, "uninstalled aider must not appear");

const groups = displayGroups(agents);
assert.equal(groups.pinned.length, 2, "first 2 installed pinned");
assert.ok(groups.folded.length >= 2, "remaining installed folded");
assert.equal(groups.unset, undefined, "no unset section in fact-based display");

// Child PATH prepends binary directory (critical for nvm-installed CLIs)
const childEnv = buildChildEnvForBinary(fakeCodex, { PATH: "/usr/bin:/bin" });
assert.equal(childEnv.PATH.split(path.delimiter)[0], nvmBinDir);

// 5. Enable switch persists; non-dispatchable channels refuse toggle
setAgentEnabled("claude", false);
const agents2 = await detectAgents({ force: true, ...isoScan });
assert.equal(agents2.find((a) => a.id === "claude").enabled, false);
setAgentEnabled("claude", true);
assert.throws(() => setAgentEnabled("cursor", true), /暂不支持直接派单/);
assert.throws(() => setAgentEnabled("gemini-app", true), /暂不支持直接派单/);
await detectAgents({ force: true, ...isoScan });

// 6. Dispatch validation: unknown/uninstalled id, strict user_confirmed gate, Way B auto-enable on confirmed dispatch
const ws = path.join(tmp, "ws");
fs.mkdirSync(ws, { recursive: true });
const unknown = await dispatchAgent({ agent: "nope", prompt: "x", user_confirmed: true });
assert.equal(unknown.ok, false);
assert.ok(unknown.available_agents.includes("agy"));
const noConfirm = await dispatchAgent({ agent: "agy", prompt: "x", user_confirmed: false });
assert.equal(noConfirm.error, "confirmation_required");

// Way B: explicitly disable codex -> unconfirmed dispatch MUST stay disabled; confirmed dispatch auto-enables & runs
setAgentEnabled("codex", false);
const afterOff = await detectAgents({ force: true, ...isoScan });
assert.equal(afterOff.find((a) => a.id === "codex").enabled, false);
const noConfirmDisabled = await dispatchAgent({ agent: "codex", prompt: "x", workspace_dir: ws, user_confirmed: false });
assert.equal(noConfirmDisabled.ok, false);
assert.equal(noConfirmDisabled.error, "confirmation_required");
const stillOff = await detectAgents({ force: true, ...isoScan });
assert.equal(stillOff.find((a) => a.id === "codex").enabled, false, "unconfirmed dispatch must not auto-enable");

const autoEnabledRun = await dispatchAgent({ agent: "codex", prompt: "x", workspace_dir: ws, user_confirmed: true });
assert.equal(autoEnabledRun.ok, true, JSON.stringify(autoEnabledRun));
assert.equal(autoEnabledRun.auto_enabled, true, "Way B: confirmed dispatch auto-enables toggled-off CLI");
const autoEnabledDone = await waitAgentTask(autoEnabledRun.task_id, 15_000);
assert.equal(autoEnabledDone.status, "completed");
assert.ok(autoEnabledDone.output.includes("codex-out"));
const nowOn = await detectAgents({ force: true, ...isoScan });
assert.equal(nowOn.find((a) => a.id === "codex").enabled, true, "auto-enabled state persists");

// 6b. Manual one-click CLI probe: probes only enabled CLI agents cleanly in tmpdir
setAgentEnabled("claude", false);
const probeRes = await probeEnabledCliAgents({ force: true, scanOpts: isoScan, timeoutMs: 10_000 });
assert.equal(probeRes.ok, true);
assert.equal(probeRes.total, 3, "only enabled CLIs (agy, gemini, codex) are probed");
assert.equal(probeRes.passed, 3);
assert.ok(!probeRes.results.some((r) => r.id === "claude"), "disabled claude must not be probed");
for (const r of probeRes.results) {
  assert.equal(r.ok, true);
  assert.equal(typeof r.elapsed_ms, "number");
  assert.ok(r.output.length > 0);
}
setAgentEnabled("claude", true);
await detectAgents({ force: true, ...isoScan });

// 7. Custom CLI registration + detection + removal
const customBin = path.join(tmp, isWin ? "my-custom-agent.cmd" : "my-custom-agent");
fs.writeFileSync(customBin, isWin ? "@echo custom:%*\r\n" : "#!/bin/sh\necho \"custom:$*\"\n");
fs.chmodSync(customBin, 0o755);
upsertCustomAgent({ id: "my-cli", label: "My CLI", binary: customBin, args_template: "-p {prompt}" });
const withCustom = await detectAgents({ force: true, ...isoScan });
const customEntry = withCustom.find((a) => a.id === "my-cli");
assert.ok(customEntry && customEntry.source === "custom" && customEntry.enabled === true);
const customRun = await dispatchAgent({ agent: "my-cli", prompt: "hello-custom", workspace_dir: ws, user_confirmed: true });
assert.equal(customRun.ok, true);
const customDone = await waitAgentTask(customRun.task_id, 15_000);
assert.equal(customDone.status, "completed");
assert.ok(customDone.output.includes("custom:-p hello-custom"));
removeCustomAgent("my-cli");

// 7b. Simplified command-only custom CLI registration (auto PATH lookup, auto id, inline args)
const shortCmdBin = path.join(binDir, isWin ? "quick-ai.cmd" : "quick-ai");
fs.writeFileSync(shortCmdBin, isWin ? "@echo quick:%*\r\n" : "#!/bin/sh\necho \"quick:$*\"\n");
fs.chmodSync(shortCmdBin, 0o755);
const autoSaved = upsertCustomAgent({ command: "quick-ai --ask" }, isoScan);
assert.equal(autoSaved.id, "quick-ai");
assert.equal(autoSaved.binary, shortCmdBin);
assert.deepEqual(autoSaved.args_template, ["--ask"]);
await detectAgents({ force: true, ...isoScan });
const quickRun = await dispatchAgent({ agent: "quick-ai", prompt: "hi-short", workspace_dir: ws, user_confirmed: true });
assert.equal(quickRun.ok, true);
const quickDone = await waitAgentTask(quickRun.task_id, 15_000);
assert.equal(quickDone.status, "completed");
assert.ok(quickDone.output.includes("quick:--ask hi-short"));
removeCustomAgent("quick-ai");

// 8. Async CLI job lifecycle (spawn -> taskId -> wait -> done + PATH check)
await detectAgents({ force: true, ...isoScan });
const run = await dispatchAgent({
  agent: "agy", prompt: "say hi", workspace_dir: ws, user_confirmed: true, timeout_ms: 30_000,
});
assert.equal(run.ok, true, JSON.stringify(run));
assert.ok(run.task_id);
const done = await waitAgentTask(run.task_id, 30_000);
assert.equal(done.status, "completed");
assert.ok(done.output.includes("fake-agent-output"));
assert.ok(done.output.includes(`PATH=${binDir}`));
assert.ok(Array.isArray(done.git_status_short));
const persisted = getAgentTask(run.task_id);
assert.equal(persisted.status, "completed");

// 9. Unified CDP dispatch -> status -> wait routing + universal images & user_verbatim forwarding
const fakeApp = path.join(home, "Applications", "Antigravity.app");
fs.mkdirSync(fakeApp, { recursive: true });
if (isWin) { const exeDir = path.join(home, "Applications", "Antigravity"); fs.mkdirSync(exeDir, { recursive: true }); fs.writeFileSync(path.join(exeDir, "Antigravity.exe"), "fake"); }
await detectAgents({ force: true, ...isoScan });
let cdpPolls = 0;
let capturedDesktopArgs = null;
_setDesktopRunnerForTest({
  start: async (args) => {
    capturedDesktopArgs = args;
    return { task_id: "desktop-t-1", conversation_id: "conv-1", status: "running", images_attached_via: "cdp_file_input", images_count: (args.images || []).length };
  },
  getStatus: async ({ task_id }) => {
    cdpPolls += 1;
    if (cdpPolls === 1) return { task_id, status: "running", is_generating: true, response: "partial" };
    return { task_id, status: "completed", is_generating: false, response: "cdp-final-answer" };
  },
});
const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const cdpRun = await dispatchAgent({
  agent: "antigravity-desktop",
  prompt: "check ui",
  user_verbatim: "这是用户原话，不能改写",
  images: [{ base64: tinyPngB64, mime_type: "image/png", filename: "shot.png" }],
  workspace_dir: ws,
  user_confirmed: true,
});
assert.equal(cdpRun.ok, true);
assert.equal(cdpRun.task_id, "desktop-t-1");
assert.equal(cdpRun.images_attached_via, "cdp_file_input");
assert.equal(cdpRun.images_count, 1);
assert.equal(cdpRun.has_user_verbatim, true);
assert.equal(capturedDesktopArgs.user_verbatim, "这是用户原话，不能改写");
assert.equal(capturedDesktopArgs.images.length, 1);
const cdpFirst = await getAgentTaskStatus(cdpRun.task_id);
assert.equal(cdpFirst.status, "running");
assert.equal(cdpFirst.channel, "cdp");
const cdpDone = await waitAgentTask(cdpRun.task_id, 10_000);
assert.equal(cdpDone.status, "completed");
assert.equal(cdpDone.output, "cdp-final-answer");

// 10. Universal images + user_verbatim on CLI agents (native cli_flag on codex vs prompt_path_fallback on agy)
const codexImgRun = await dispatchAgent({
  agent: "codex",
  prompt: "inspect screenshot",
  user_verbatim: "原话：看这张图",
  images: [{ base64: tinyPngB64, mime_type: "image/png", filename: "ui.png" }],
  workspace_dir: ws,
  user_confirmed: true,
});
assert.equal(codexImgRun.ok, true);
assert.equal(codexImgRun.images_attached_via, "cli_flag");
assert.equal(codexImgRun.images_count, 1);
assert.equal(codexImgRun.has_user_verbatim, true);
await waitAgentTask(codexImgRun.task_id, 15_000);

const agyImgRun = await dispatchAgent({
  agent: "agy",
  prompt: "inspect screenshot",
  user_verbatim: "原话：看这张图",
  images: [{ base64: tinyPngB64, mime_type: "image/png", filename: "ui2.png" }],
  workspace_dir: ws,
  user_confirmed: true,
});
assert.equal(agyImgRun.ok, true);
assert.equal(agyImgRun.images_attached_via, "prompt_path_fallback");
assert.equal(agyImgRun.images_count, 1);
assert.equal(agyImgRun.has_user_verbatim, true);
await waitAgentTask(agyImgRun.task_id, 15_000);

_setDesktopRunnerForTest(null);
_setQuotaLoaderForTest(null);
console.log("local_agents.test.js: all assertions passed");
