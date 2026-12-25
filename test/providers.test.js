import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-providers-"));
process.env.GC_PROVIDERS_DIR = dir;
const { loadProvidersConfig, saveProvidersConfig, publicProvidersView, setAccountSecret, fetchQuota, sanitizeConfig, probeCodexLocalQuota, probeClaudeLocalQuota, detectLocalProviderPlan, scanInstalledProviders, enrichWindowPace, getQuotaHistory, fetchOpenCodeGoQuota, parseZhipuPlanQuota, parseKimiCodeQuota, parseMiniMaxPlanQuota } =
  await import("../src/cooperation/providers.js");

// defaults: gemini+muse enabled only
let cfg = loadProvidersConfig();
assert.deepEqual(cfg.providers.filter(p => p.enabled).map(p => p.id), ["gemini", "muse"]);
assert.equal(cfg.providers.length, 8);

// save/load roundtrip, disable+delete+custom
const futureResetAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
cfg.providers.find(p => p.id === "muse").accounts[0].calibration = { usedPercent: 28, resetAt: futureResetAt };
cfg.providers.push({ id: "custom-x", name: "CustomX", enabled: true, order: 9, adapter: "manual", activeAccountId: "custom-x-main", accounts: [{ id: "custom-x-main", label: "主账号" }] });
saveProvidersConfig(cfg);
cfg = loadProvidersConfig();
assert.equal(cfg.providers.length, 9);
assert.equal(cfg.providers.find(p => p.id === "muse").accounts[0].calibration.usedPercent, 28);

// secret isolation: stored, never in public view/config file
setAccountSecret("keychain:quota:deepseek-main", "sk-test-secret");
const view = JSON.stringify(publicProvidersView());
assert.ok(!view.includes("sk-test-secret"));
assert.ok(!fs.readFileSync(path.join(dir, "providers.json"), "utf8").includes("sk-test-secret"));
assert.equal(publicProvidersView().providers.find(p => p.id === "deepseek").accounts[0].hasKey, true);
if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "provider-secrets.json")).mode & 0o777, 0o600);

// manual adapter (muse calibration)
const muse = cfg.providers.find(p => p.id === "muse");
let snap = await fetchQuota(muse, muse.accounts[0]);
assert.equal(snap.windows[0].usedPercent, 28);
assert.equal(snap.source, "manual_sync");

// balance adapter with fake fetch
const ds = cfg.providers.find(p => p.id === "deepseek");
snap = await fetchQuota(ds, ds.accounts[0], async () => ({ ok: true, json: async () => ({ balance_infos: [{ total_balance: "12.34", currency: "CNY" }] }) }));
assert.equal(snap.balance.amount, "12.34");

// sanitize drops junk/dupes and accepts muse_app + oauth_quota aliases
assert.equal(sanitizeConfig({ providers: [{ id: "a" }, { id: "a" }, {}] }).providers.length, 1);
const aliasCfg = sanitizeConfig({
  providers: [
    { id: "gemini", name: "Gemini", adapter: "oauth_quota", accounts: [{ id: "gem-main", label: "主账号" }] },
    { id: "muse", name: "Muse", adapter: "muse_app", accounts: [{ id: "muse-free", label: "免费版", calibration: { usedPercent: 40, resetAt: futureResetAt } }] },
  ],
});
assert.equal(aliasCfg.providers[0].adapter, "gemini_existing");
assert.equal(aliasCfg.providers[0].accounts[0].authType, "oauth_cli");
assert.equal(aliasCfg.providers[1].adapter, "muse_app");
assert.equal(aliasCfg.providers[1].accounts[0].authType, "manual");
const museAliasSnap = await fetchQuota(aliasCfg.providers[1], aliasCfg.providers[1].accounts[0]);
assert.equal(museAliasSnap.windows[0].usedPercent, 40);
assert.equal(museAliasSnap.source, "manual_sync");
// muse_app 3-tier fallback: cli_json -> local_estimate -> manual_sync
const museCliSnap = await fetchQuota(aliasCfg.providers[1], aliasCfg.providers[1].accounts[0], fetch, {
  cliJson: async () => ({ plan: "pro", windows: [{ label: "周限额", usedPercent: 18, resetAt: "2026-12-23T00:00:00Z" }] }),
});
assert.equal(museCliSnap.source, "cli_json");
assert.equal(museCliSnap.windows[0].usedPercent, 18);
const museEstSnap = await fetchQuota(aliasCfg.providers[1], aliasCfg.providers[1].accounts[0], fetch, {
  cliJson: async () => null,
  localEstimate: async () => ({ windows: [{ label: "周限额", usedPercent: 32, resetAt: "2026-12-23T00:00:00Z" }] }),
});
assert.equal(museEstSnap.source, "local_estimate");
assert.equal(museEstSnap.windows[0].usedPercent, 32);

// Dual-pool calibration on balance_api provider (GPT/DeepSeek subscriber + balance)
const gpt = cfg.providers.find(p => p.id === "openai");
gpt.accounts[0].calibration = {
  label: "周限额",
  usedPercent: 35,
  resetAt: "2026-12-27T00:00:00Z",
  syncedAt: "2026-12-20T12:00:00Z",
  secondaryWindow: { label: "5h 窗口", usedPercent: 12, resetAt: "2026-12-20T17:00:00Z" },
};
saveProvidersConfig(cfg);
const reloadedGpt = loadProvidersConfig().providers.find(p => p.id === "openai");
assert.equal(reloadedGpt.accounts[0].calibration.secondaryWindow.usedPercent, 12);
const gptSnap = await fetchQuota(reloadedGpt, reloadedGpt.accounts[0]);
assert.equal(gptSnap.windows.length, 2);
assert.equal(gptSnap.windows[0].usedPercent, 35);
assert.equal(gptSnap.windows[1].label, "5h 窗口");

// Default Muse localEstimate auto-resets expired calibrated window to 0%
const expiredMuse = {
  id: "muse", name: "Muse", adapter: "muse_app",
  accounts: [{ id: "m1", label: "免费版", plan: "free", calibration: { label: "周限额", usedPercent: 85, resetAt: "2020-01-01T00:00:00Z", syncedAt: "2019-12-25T00:00:00Z" } }],
};
const expiredSnap = await fetchQuota(expiredMuse, expiredMuse.accounts[0]);
assert.equal(expiredSnap.source, "local_estimate");
assert.equal(expiredSnap.windows[0].usedPercent, 0);

assert.ok(Array.isArray(publicProvidersView().presets) && publicProvidersView().presets.length === 8);
assert.ok(["keychain", "file"].includes(publicProvidersView().vaultBackend));

// Local Codex CLI probe (~/.codex/auth.json + sessions/**/*.jsonl rate_limits)
const codexTmp = fs.mkdtempSync(path.join(os.tmpdir(), "gc-codex-probe-"));
const jwtPayload = Buffer.from(JSON.stringify({
  email: "codex-user@example.com",
  "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
})).toString("base64url");
fs.writeFileSync(path.join(codexTmp, "auth.json"), JSON.stringify({
  auth_mode: "chatgpt",
  tokens: { id_token: `hdr.${jwtPayload}.sig`, access_token: "secret-should-never-leak" },
}));
const sessDir = path.join(codexTmp, "sessions", "2026", "12", "23");
fs.mkdirSync(sessDir, { recursive: true });
const futureEpochSec = Math.floor((Date.now() + 3 * 3600 * 1000) / 1000);
const futureWeekSec = Math.floor((Date.now() + 5 * 86400 * 1000) / 1000);
fs.writeFileSync(path.join(sessDir, "rollout-1.jsonl"), JSON.stringify({
  timestamp: new Date().toISOString(),
  type: "event_msg",
  payload: {
    type: "token_count",
    rate_limits: {
      primary: { used_percent: 24, window_minutes: 300, resets_at: futureEpochSec },
      secondary: { used_percent: 11, window_minutes: 10080, resets_at: futureWeekSec },
    },
  },
}) + "\n");
const codexProbe = probeCodexLocalQuota({ codexDir: codexTmp });
assert.equal(codexProbe.plan, "Codex plus");
assert.equal(codexProbe.windows.length, 2);
assert.equal(codexProbe.windows[0].label, "5h 窗口");
assert.equal(codexProbe.windows[0].usedPercent, 24);
assert.equal(codexProbe.windows[1].label, "周限额");
assert.equal(codexProbe.windows[1].usedPercent, 11);
assert.ok(!JSON.stringify(codexProbe).includes("secret-should-never-leak"));

// Local Claude Code probe (~/.claude/settings.json proxy + projects/**/*.jsonl telemetry)
const claudeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "gc-claude-probe-"));
fs.writeFileSync(path.join(claudeTmp, "settings.json"), JSON.stringify({
  env: {
    ANTHROPIC_AUTH_TOKEN: "sk-claude-secret-never-leak",
    ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
    ANTHROPIC_MODEL: "deepseek-v4-pro",
  },
}));
const projDir = path.join(claudeTmp, "projects", "-demo");
fs.mkdirSync(projDir, { recursive: true });
fs.writeFileSync(path.join(projDir, "conv.jsonl"), JSON.stringify({
  type: "assistant",
  timestamp: new Date().toISOString(),
  rate_limits: {
    five_hour: { utilization: 0.42, resets_at: futureEpochSec },
    seven_day: { utilization: 0.15, resets_at: futureWeekSec },
  },
}) + "\n");
const claudeProbe = probeClaudeLocalQuota({ claudeDir: claudeTmp });
assert.equal(claudeProbe.plan, "代理 (api.deepseek.com)");
assert.equal(claudeProbe.windows.length, 2);
assert.equal(claudeProbe.windows[0].usedPercent, 42);
assert.equal(claudeProbe.windows[1].usedPercent, 15);
assert.equal(claudeProbe.turns5h, 1);
assert.ok(!JSON.stringify(claudeProbe).includes("sk-claude-secret-never-leak"));

try { fs.rmSync(codexTmp, { recursive: true, force: true }); } catch {}
try { fs.rmSync(claudeTmp, { recursive: true, force: true }); } catch {}

// Local installed software scanner (detects apps, dotdirs, ~/.opencode/bin & command-code cleanly)
const scanHome = fs.mkdtempSync(path.join(os.tmpdir(), "gc-scan-home-"));
const scanApps = fs.mkdtempSync(path.join(os.tmpdir(), "gc-scan-apps-"));
fs.mkdirSync(path.join(scanHome, ".codex"), { recursive: true });
fs.mkdirSync(path.join(scanHome, ".cursor"), { recursive: true });
fs.mkdirSync(path.join(scanHome, ".opencode", "bin"), { recursive: true });
fs.writeFileSync(path.join(scanHome, ".opencode", "bin", "opencode"), "#!/bin/sh\necho ok\n");
fs.chmodSync(path.join(scanHome, ".opencode", "bin", "opencode"), 0o755);
fs.mkdirSync(path.join(scanHome, ".local", "bin"), { recursive: true });
fs.writeFileSync(path.join(scanHome, ".local", "bin", "command-code"), "#!/bin/sh\necho ok\n");
fs.chmodSync(path.join(scanHome, ".local", "bin", "command-code"), 0o755);
fs.mkdirSync(path.join(scanApps, "Muse.app"), { recursive: true });
const scanned = scanInstalledProviders({ homeOverride: scanHome, appsDirOverride: scanApps, skipEnv: true, platformOverride: "darwin" });
assert.equal(scanned.find(x => x.id === "openai")?.detected, true);
assert.equal(scanned.find(x => x.id === "cursor")?.detected, true);
assert.equal(scanned.find(x => x.id === "muse")?.detected, true);
assert.equal(scanned.find(x => x.id === "opencode")?.detected, true);
assert.ok(scanned.find(x => x.id === "opencode")?.sources.includes("opencode CLI"));
assert.equal(scanned.find(x => x.id === "command-code")?.detected, true);
assert.ok(scanned.find(x => x.id === "command-code")?.sources.includes("command-code CLI"));
assert.equal(scanned.find(x => x.id === "windsurf")?.detected, false);
try { fs.rmSync(scanHome, { recursive: true, force: true }); } catch {}
try { fs.rmSync(scanApps, { recursive: true, force: true }); } catch {}

// OpenCode Go multi-window (5h / 7d / Month) + pace + quota history persistence
const ocRes = await fetchOpenCodeGoQuota("oc-test-key", async () => ({
  ok: true,
  json: async () => ({
    usage: {
      rolling: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 5 * 3600e3).toISOString() },
      weekly: { status: "ok", percent: 2, resetsAt: new Date(Date.now() + 3.5 * 86400e3).toISOString() },
      monthly: { status: "ok", percent: 10, resetsAt: new Date(Date.now() + 20 * 86400e3).toISOString() },
    },
  }),
}));
assert.equal(ocRes.ok, true);
assert.equal(ocRes.windows.length, 3);
assert.equal(ocRes.windows[0].label, "5 小时");
assert.equal(ocRes.windows[1].label, "7 天");
assert.equal(ocRes.windows[2].label, "本月");
assert.ok(typeof ocRes.windows[1].pacePct === "number" && ocRes.windows[1].pacePct > 0);

// enrichWindowPace calculates surplus/deficit cleanly
const paceWin = enrichWindowPace({ label: "7 天", usedPercent: 60, resetAt: new Date(Date.now() + 5 * 86400e3).toISOString() });
assert.ok(typeof paceWin.elapsedPct === "number" && paceWin.elapsedPct > 20 && paceWin.elapsedPct < 35);
assert.ok(typeof paceWin.pacePct === "number" && paceWin.pacePct < 0);

// Quota history recorded on fetchQuota
const hist = getQuotaHistory("deepseek", ds.accounts[0].id, 30);
assert.ok(Array.isArray(hist) && hist.length >= 1);
assert.equal(hist[0].balance, 12.34);

// Mainstream domestic & international provider parsers (GLM / Kimi Code / MiniMax / OpenRouter)
const zhipuPlan = parseZhipuPlanQuota({
  success: true,
  data: {
    level: "pro",
    limits: [
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12, nextResetTime: Date.now() + 3 * 3600e3 },
      { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 40, nextResetTime: Date.now() + 4 * 86400e3 },
      { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 5, nextResetTime: Date.now() + 20 * 86400e3 },
    ],
  },
});
assert.equal(zhipuPlan.plan, "pro");
assert.equal(zhipuPlan.windows.length, 3);
assert.equal(zhipuPlan.windows[0].label, "5 小时");
assert.equal(zhipuPlan.windows[1].label, "7 天");

const kimiPlan = parseKimiCodeQuota({
  limits: [{ window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: 100, used: 25, resetTime: new Date(Date.now() + 2 * 3600e3).toISOString() } }],
  usage: { limit: 1000, used: 200, resetTime: new Date(Date.now() + 5 * 86400e3).toISOString() },
});
assert.equal(kimiPlan.windows.length, 2);
assert.equal(kimiPlan.windows[0].usedPercent, 25);
assert.equal(kimiPlan.windows[1].usedPercent, 20);

const mmPlan = parseMiniMaxPlanQuota({
  base_resp: { status_code: 0 },
  model_remains: [{
    model_name: "MiniMax-M2.5",
    current_interval_remaining_percent: 82,
    end_time: Date.now() + 3 * 3600e3,
    current_weekly_remaining_percent: 65,
    weekly_end_time: Date.now() + 4 * 86400e3,
  }],
});
assert.equal(mmPlan.windows.length, 2);
assert.equal(mmPlan.windows[0].usedPercent, 18);
assert.equal(mmPlan.windows[1].usedPercent, 35);

// --- Auto local-file plan/tier detection (no secret leakage, missing file never blocks) ---
{
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "gc-plan-home-"));
  const FAKE_SECRET = "FAKE_SECRET_TOKEN_NEVER_LEAK_999";
  try {
    // 1. Codex (~/.codex/auth.json -> chatgpt_plan_type)
    const codexDir = path.join(fakeHome, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const jwtPayload = Buffer.from(JSON.stringify({
      email: "demo@example.com",
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
    })).toString("base64url");
    fs.writeFileSync(path.join(codexDir, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { id_token: `hdr.${jwtPayload}.sig`, access_token: FAKE_SECRET },
    }));
    const codexPlan = detectLocalProviderPlan("openai", { codexDir, home: fakeHome });
    assert.equal(codexPlan.plan, "Codex plus");
    assert.ok(!JSON.stringify(codexPlan).includes(FAKE_SECRET), "codex plan detection must never leak secret");

    // 2. Claude (~/.claude/.credentials.json -> claudeAiOauth.subscriptionType)
    const claudeDir = path.join(fakeHome, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { subscriptionType: "max", accessToken: FAKE_SECRET, refreshToken: FAKE_SECRET },
    }));
    const claudePlan = detectLocalProviderPlan("anthropic", { claudeDir, home: fakeHome });
    assert.equal(claudePlan.plan, "Claude Max");
    assert.ok(!JSON.stringify(claudePlan).includes(FAKE_SECRET), "claude plan detection must never leak secret");

    // 3. OpenCode (~/.opencode/auth.json -> opencode-go key presence only)
    const ocDir = path.join(fakeHome, ".opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(path.join(ocDir, "auth.json"), JSON.stringify({
      "opencode-go": { key: FAKE_SECRET },
    }));
    const ocPlan = detectLocalProviderPlan("opencode", { home: fakeHome, env: {} });
    assert.equal(ocPlan.plan, "Go");
    assert.ok(!JSON.stringify(ocPlan).includes(FAKE_SECRET), "opencode plan detection must never leak secret");

    // 4. Missing files return empty plan with reason (never throws or blocks adding)
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "gc-plan-empty-"));
    try {
      const missCodex = detectLocalProviderPlan("openai", { codexDir: path.join(emptyHome, ".codex"), home: emptyHome });
      assert.equal(missCodex.plan, "");
      assert.ok(missCodex.reason.length > 0);
      const missClaude = detectLocalProviderPlan("anthropic", { claudeDir: path.join(emptyHome, ".claude"), home: emptyHome });
      assert.equal(missClaude.plan, "");
      assert.ok(missClaude.reason.length > 0);
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }

    // 5. Existing manually-entered plan is preserved when file is missing (never cleared)
    const c = loadProvidersConfig();
    const cursorProv = { id: "cursor", name: "Cursor", enabled: true, order: 10, adapter: "manual", activeAccountId: "cursor-1", accounts: [{ id: "cursor-1", label: "主账号", plan: "Pro" }] };
    c.providers.push(cursorProv);
    const savedC = saveProvidersConfig(c);
    assert.equal(savedC.providers.find((x) => x.id === "cursor").accounts[0].plan, "Pro");

    // 6. Add-account form no longer asks user to manually type plan
    const clientSrc = fs.readFileSync("src/cooperation/web_client_providers.js", "utf8");
    assert.ok(!clientSrc.includes("data-prov-new-acct-plan"), "add-account form must not have manual plan input");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

console.log("providers.test.js PASS");
