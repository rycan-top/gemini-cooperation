import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-providers-"));
process.env.GC_PROVIDERS_DIR = dir;
const { loadProvidersConfig, saveProvidersConfig, publicProvidersView, setAccountSecret, fetchQuota, sanitizeConfig, probeCodexLocalQuota, probeClaudeLocalQuota, detectLocalProviderPlan, scanInstalledProviders, enrichWindowPace, getQuotaHistory, fetchOpenCodeGoQuota, parseZhipuPlanQuota, parseKimiCodeQuota, parseMiniMaxPlanQuota, bindCliAuthSlot, readOpenCodeLocalKey, readKimiCodeLocalToken, parseGitHubCopilotQuota, parseCursorUsageQuota } =
  await import("../src/cooperation/providers.js");

// defaults: only gemini enabled by default (B3: Muse personal card retired)
let cfg = loadProvidersConfig();
assert.deepEqual(cfg.providers.filter(p => p.enabled).map(p => p.id), ["gemini"]);
assert.equal(cfg.providers.length, 7);

// save/load roundtrip with custom provider (B3: calibration stripped, manual retired)
cfg.providers.push({ id: "custom-x", name: "CustomX", enabled: true, order: 9, adapter: "balance_api", activeAccountId: "custom-x-main", accounts: [{ id: "custom-x-main", label: "主账号" }] });
saveProvidersConfig(cfg);
cfg = loadProvidersConfig();
assert.equal(cfg.providers.length, 8);

// secret isolation: stored, never in public view/config file
setAccountSecret("keychain:quota:deepseek-main", "sk-test-secret");
const view = JSON.stringify(publicProvidersView());
assert.ok(!view.includes("sk-test-secret"));
assert.ok(!fs.readFileSync(path.join(dir, "providers.json"), "utf8").includes("sk-test-secret"));
assert.equal(publicProvidersView().providers.find(p => p.id === "deepseek").accounts[0].hasKey, true);
if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "provider-secrets.json")).mode & 0o777, 0o600);

// balance adapter with fake fetch
const ds = cfg.providers.find(p => p.id === "deepseek");
let snap = await fetchQuota(ds, ds.accounts[0], async () => ({ ok: true, json: async () => ({ balance_infos: [{ total_balance: "12.34", currency: "CNY" }] }) }));
assert.equal(snap.balance.amount, "12.34");

// sanitize drops junk/dupes, migrates muse_app to unavailable and strips manual calibration (B3)
assert.equal(sanitizeConfig({ providers: [{ id: "a" }, { id: "a" }, {}] }).providers.length, 1);
const aliasCfg = sanitizeConfig({
  providers: [
    { id: "gemini", name: "Gemini", adapter: "oauth_quota", accounts: [{ id: "gem-main", label: "主账号" }] },
    { id: "muse", name: "Muse", adapter: "muse_app", accounts: [{ id: "muse-free", label: "主账号", calibration: { usedPercent: 40 } }] },
  ],
});
assert.equal(aliasCfg.providers[0].adapter, "gemini_existing");
assert.equal(aliasCfg.providers[0].accounts[0].authType, "oauth_cli");
assert.equal(aliasCfg.providers[1].adapter, "unavailable");
assert.equal(aliasCfg.providers[1].accounts[0].authType, "session_ref");
assert.equal(aliasCfg.providers[1].accounts[0].calibration, undefined);
const museAliasSnap = await fetchQuota(aliasCfg.providers[1], aliasCfg.providers[1].accounts[0]);
assert.equal(museAliasSnap.source, "unavailable");
assert.deepEqual(museAliasSnap.windows, []);

assert.ok(Array.isArray(publicProvidersView().presets) && publicProvidersView().presets.length === 7);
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
fs.writeFileSync(path.join(scanHome, ".local", "bin", "muse"), "#!/bin/sh\necho ok\n");
fs.chmodSync(path.join(scanHome, ".local", "bin", "muse"), 0o755);
fs.mkdirSync(path.join(scanApps, "Muse.app"), { recursive: true });
const scanned = scanInstalledProviders({ homeOverride: scanHome, appsDirOverride: scanApps, skipEnv: true, platformOverride: "darwin" });
assert.equal(scanned.find(x => x.id === "openai")?.detected, true);
assert.equal(scanned.find(x => x.id === "cursor")?.detected, true);
assert.equal(scanned.find(x => x.id === "muse-code")?.detected, true);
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
    const cssSrc = fs.readFileSync("src/cooperation/hud/hud.css", "utf8");
    assert.ok(!clientSrc.includes("data-prov-new-acct-plan"), "add-account form must not have manual plan input");

    // 7. Regression guards for quota render crash, account click-to-edit, autocapitalize=off, and no danger-zone header
    assert.ok(!clientSrc.includes("!calOpen"), "collapsed card branch must not reference deleted calOpen variable");
    assert.ok(!clientSrc.includes("危险操作"), "edit modal must not render '危险操作' banner/title");
    assert.ok(!clientSrc.includes("prov-edit-sec is-danger"), "edit modal must not wrap buttons in red danger box");
    assert.ok(clientSrc.includes('id="provEditDelAcctBtn"') && clientSrc.includes('id="provEditHideBtn"'), "edit modal must still render delete/hide buttons directly");
    assert.ok(clientSrc.includes('data-prov-open-edit="') && clientSrc.includes('class="prov-acct-pill is-active is-clickable"'), "active account pill must be a clickable button that opens edit modal");
    assert.ok(clientSrc.includes('id="provEditRenameAcctInput"') && clientSrc.includes('id="provEditRenameAcctBtn"'), "edit modal must allow editing current account name directly");
    assert.ok(clientSrc.includes('id="provEditNewAcctLabel" type="text" maxlength="40" placeholder="新增账号名称（如 个人号）" autocapitalize="off" autocorrect="off"'), "new account input must disable autocapitalize/autocorrect");
    assert.ok(clientSrc.includes('"muse-code": "muse.png"'), "Muse Code must use the Muse brand icon");
    assert.ok(clientSrc.includes('root.querySelectorAll("[data-prov-open-url]")'), "card external URL buttons (去官网查看) must be bound on root");
    assert.ok(cssSrc.includes(".prov-acct-pill.is-active::selection"), "active account pill must override ::selection so text never disappears on click");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

// 8. Live OAuth/CLI & multi-provider quota fetchers (Codex wham, Claude OAuth, Copilot, Cursor, WorkBuddy cross-region, Moonshot cross-domain, Kimi Code/OpenCode local token)
{
  const liveHome = fs.mkdtempSync(path.join(os.tmpdir(), "gc-live-quota-"));
  try {
    // 8a. Codex wham/usage via bound CLI slot (must not crash on undefined `estimated`)
    const codexDir = path.join(liveHome, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "auth.json"), JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "codex-slot-tok", account_id: "acct_123" },
    }));
    const bindCodex = bindCliAuthSlot("openai", "openai-slot-1", { home: liveHome, env: { CODEX_HOME: codexDir } });
    assert.equal(bindCodex.ok, true);
    let seenCodexHeaders = null;
    const codexSnap = await fetchQuota(
      { id: "openai", name: "GPT / Codex", adapter: "balance_api", baseUrl: "https://api.openai.com" },
      { id: "openai-slot-1", label: "codex@example.com", authRef: "keychain:quota:openai-slot-1" },
      async (url, opts) => {
        if (String(url).includes("/wham/usage")) {
          seenCodexHeaders = opts.headers;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              plan_type: "plus",
              rate_limit: {
                primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_at: Math.floor((Date.now() + 7200e3) / 1000) },
                secondary_window: { used_percent: 33, limit_window_seconds: 604800, reset_at: Math.floor((Date.now() + 3 * 86400e3) / 1000) },
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      },
    );
    assert.equal(codexSnap.windows.length, 2, "Codex wham/usage must return 5h and 7d windows");
    assert.equal(codexSnap.windows[0].usedPercent, 18);
    assert.equal(codexSnap.windows[1].usedPercent, 33);
    assert.equal(seenCodexHeaders?.["ChatGPT-Account-Id"], "acct_123");

    // 8b. Claude OAuth /api/oauth/usage via bound CLI slot (must not crash on undefined `estimated`)
    const claudeDir = path.join(liveHome, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "claude-slot-tok", subscriptionType: "max" },
    }));
    const bindClaude = bindCliAuthSlot("anthropic", "anthropic-slot-1", { home: liveHome, env: { CLAUDE_CONFIG_DIR: claudeDir } });
    assert.equal(bindClaude.ok, true);
    const claudeSnap = await fetchQuota(
      { id: "anthropic", name: "Claude", adapter: "local_auto", baseUrl: "https://api.anthropic.com" },
      { id: "anthropic-slot-1", label: "claude@example.com", authRef: "keychain:quota:anthropic-slot-1" },
      async (url) => {
        if (String(url).includes("/api/oauth/usage")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              five_hour: { utilization: 0.25, resets_at: new Date(Date.now() + 3600e3).toISOString() },
              seven_day: { utilization: 0.4, resets_at: new Date(Date.now() + 4 * 86400e3).toISOString() },
            }),
          };
        }
        return { ok: false, status: 404 };
      },
    );
    assert.equal(claudeSnap.windows.length, 2, "Claude OAuth must return 5h and 7d windows");
    assert.equal(claudeSnap.windows[0].usedPercent, 25);
    assert.equal(claudeSnap.windows[1].usedPercent, 40);

    // 8c. GitHub Copilot & Cursor parsers + fetchQuota
    setAccountSecret("keychain:quota:gh-1", "gho_test_token_123456");
    const ghSnap = await fetchQuota(
      { id: "github-copilot", name: "GitHub Copilot", adapter: "local_auto", baseUrl: "" },
      { id: "gh-1", label: "octocat", authRef: "keychain:quota:gh-1" },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          copilot_plan: "individual_pro",
          quota_reset_date_utc: "2027-01-01T00:00:00Z",
          quota_snapshots: { premium_interactions: { percent_remaining: 72, remaining: 216, entitlement: 300 } },
        }),
      }),
    );
    assert.equal(ghSnap.windows.length, 1);
    assert.equal(ghSnap.windows[0].usedPercent, 28);
    assert.equal(ghSnap.credits?.remaining, 216);

    setAccountSecret("keychain:quota:cur-1", "cursor_test_token_123456");
    const curSnap = await fetchQuota(
      { id: "cursor", name: "Cursor", adapter: "local_auto", baseUrl: "" },
      { id: "cur-1", label: "dev@example.com", authRef: "keychain:quota:cur-1" },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          membershipType: "pro",
          billingCycleEnd: "2027-01-01T00:00:00Z",
          individualUsage: { plan: { used: 120, limit: 500 } },
        }),
      }),
    );
    assert.equal(curSnap.windows.length, 1);
    assert.equal(curSnap.windows[0].usedPercent, 24);
    assert.ok(parseGitHubCopilotQuota({ quota_snapshots: { premium_interactions: { remaining: 50, entitlement: 100 } } }));
    assert.ok(parseCursorUsageQuota({ "gpt-4": { numRequests: 100, maxRequestUsage: 500 } }));

    // 8d. WorkBuddy auto cross-region retry (CN fails 401 -> Intl succeeds)
    setAccountSecret("keychain:quota:wb-auto", "wb-intl-token-12345");
    const wbAutoSnap = await fetchQuota(
      { id: "workbuddy", name: "WorkBuddy AI", adapter: "local_auto", baseUrl: "" },
      { id: "wb-auto", label: "intl-user", authRef: "keychain:quota:wb-auto" },
      async (url) => {
        if (String(url).includes("codebuddy.cn")) return { ok: false, status: 401 };
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { Accounts: [{ PackageName: "Monthly Plan", CycleCapacityRemain: 80, CycleCapacitySize: 100 }] } }),
        };
      },
    );
    assert.equal(wbAutoSnap.credits?.remaining, 80);

    // 8e. Moonshot cross-domain retry (.cn 401 -> .ai succeeds)
    setAccountSecret("keychain:quota:ms-intl", "sk-moonshot-intl-12345");
    const msSnap = await fetchQuota(
      { id: "moonshot", name: "Kimi", adapter: "balance_api", baseUrl: "https://api.moonshot.cn" },
      { id: "ms-intl", label: "intl", authRef: "keychain:quota:ms-intl" },
      async (url) => {
        if (String(url).includes("moonshot.cn")) return { ok: false, status: 401 };
        return { ok: true, status: 200, json: async () => ({ data: { available_balance: 19.5 } }) };
      },
    );
    assert.equal(msSnap.balance?.amount, 19.5);

    // 8f. OpenCode local key reads OAuth `access` field & Kimi Code local token reader works
    const ocDir = path.join(liveHome, ".opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(path.join(ocDir, "auth.json"), JSON.stringify({ "opencode-go": { access: "oc-access-tok" } }));
    assert.equal(readOpenCodeLocalKey({ homeOverride: liveHome, envOverride: {} }).key, "oc-access-tok");
    const kimiDir = path.join(liveHome, ".kimi");
    fs.mkdirSync(kimiDir, { recursive: true });
    fs.writeFileSync(path.join(kimiDir, "credentials.json"), JSON.stringify({ access_token: "kimi-oauth-tok" }));
    assert.equal(readKimiCodeLocalToken({ homeOverride: liveHome, envOverride: {} }).token, "kimi-oauth-tok");
  } finally {
    fs.rmSync(liveHome, { recursive: true, force: true });
  }
}

console.log("providers.test.js PASS");
