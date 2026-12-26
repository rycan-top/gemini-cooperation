/**
 * B5 Unit Tests: Manual-to-Auto Providers (Copilot, Cursor, Command Code, Windsurf, Kiro)
 * Verifies read-only local state reading (never modifies files), parser fixtures,
 * unofficial channel toggle off -> zero requests, and Kiro CLI official degradation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-b5-test-"));
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GC_DISABLE_HOST_KEYCHAIN = "1";

const {
  readGitHubCopilotLocalToken,
  readCursorLocalToken,
  readCommandCodeLocalToken,
  readWindsurfCachedPlanInfo,
  parseCursorUsageQuota,
  parseCommandCodeQuota,
  parseKiroUsageOutput,
  fetchQuota,
  setAccountSecret,
} = await import("../src/cooperation/providers.js");
const { defaultQuotaEngine } = await import("../src/cooperation/quota_model.js");

try {
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(path.join(fakeHome, ".config", "github-copilot"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".commandcode"), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, ".codeium", "windsurf"), { recursive: true });

  // 1. Copilot: apps.json read-only + gh fallback + unofficial switch off -> 0 requests
  const appsPath = path.join(fakeHome, ".config", "github-copilot", "apps.json");
  const appsPayload = JSON.stringify({ "github.com:Iv1": { user: "octocat", oauth_token: "ghu_copilot_redacted" } });
  fs.writeFileSync(appsPath, appsPayload);
  const appsMtimeBefore = fs.statSync(appsPath).mtimeMs;
  assert.equal(readGitHubCopilotLocalToken({ homeOverride: fakeHome, envOverride: {} }), "ghu_copilot_redacted");
  assert.equal(fs.statSync(appsPath).mtimeMs, appsMtimeBefore, "apps.json must be opened read-only");
  assert.equal(readGitHubCopilotLocalToken({ homeOverride: tmpDir, envOverride: {}, ghExec: () => "gho_from_gh_cli" }), "gho_from_gh_cli");

  defaultQuotaEngine.setChannelEnabled("github-copilot", false);
  let copilotReqCount = 0;
  const ghDisabled = await fetchQuota(
    { id: "github-copilot", name: "GitHub Copilot", adapter: "local_auto", baseUrl: "" },
    { id: "gh-off", label: "octocat", authRef: "keychain:quota:gh-off" },
    async () => { copilotReqCount += 1; return { ok: true, json: async () => ({}) }; },
  );
  assert.equal(copilotReqCount, 0, "Disabled unofficial channel must make zero network requests");
  assert.equal(ghDisabled.status, "disabled");
  defaultQuotaEngine.setChannelEnabled("github-copilot", true);

  // 2. Cursor: read-only state.vscdb + usage-summary weekly pool % without fabricated total
  const cursorDbPath = path.join(tmpDir, "cursor-state.vscdb");
  const cdb = new DatabaseSync(cursorDbPath);
  cdb.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
  cdb.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("cursorAuth/accessToken", "eyJ_cursor_token_redacted_123456");
  cdb.close();
  const cdbMtimeBefore = fs.statSync(cursorDbPath).mtimeMs;
  assert.equal(readCursorLocalToken({ stateDbPath: cursorDbPath }), "eyJ_cursor_token_redacted_123456");
  assert.equal(fs.statSync(cursorDbPath).mtimeMs, cdbMtimeBefore, "Cursor state.vscdb must never be written");

  const curParsed = parseCursorUsageQuota({
    membershipType: "pro",
    weeklyUsage: { percentUsed: 36.5, resetAt: "2027-01-05T00:00:00Z" },
  });
  assert.equal(curParsed.windows.length, 1);
  assert.equal(curParsed.windows[0].label, "周用量池");
  assert.equal(curParsed.windows[0].usedPercent, 36.5);
  assert.equal(curParsed.windows[0].total, undefined, "Cursor must not fabricate absolute total");

  // 3. Command Code: ~/.commandcode/auth.json + billing credits + 5h/7d windows
  fs.writeFileSync(path.join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ access_token: "cc_tok_redacted" }));
  assert.equal(readCommandCodeLocalToken({ homeOverride: fakeHome, envOverride: {} }), "cc_tok_redacted");
  const ccParsed = parseCommandCodeQuota({
    plan: "Pro",
    credits_remaining: 320,
    credits_total: 500,
    reset_at: "2027-02-01T00:00:00Z",
    windows: { five_hour: { usedPercent: 20 }, weekly: { usedPercent: 45 } },
  });
  assert.equal(ccParsed.credits.remaining, 320);
  assert.equal(ccParsed.windows.length, 3);

  setAccountSecret("keychain:quota:cc-1", "cc_tok_redacted");
  const ccSnap = await fetchQuota(
    { id: "command-code", name: "Command Code", adapter: "local_auto", baseUrl: "https://api.commandcode.ai" },
    { id: "cc-1", label: "dev", authRef: "keychain:quota:cc-1" },
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ plan: "Pro", credits_remaining: 320, credits_total: 500, windows: { five_hour: { usedPercent: 20 } } }),
    }),
  );
  assert.equal(ccSnap.credits.remaining, 320);
  assert.equal(ccSnap.unifiedRecord?.source, "unofficial");

  // 4. Windsurf: read-only local cachedPlanInfo, zero network requests
  fs.writeFileSync(
    path.join(fakeHome, ".codeium", "windsurf", "cached_plan_info.json"),
    JSON.stringify({
      cachedPlanInfo: {
        planName: "Windsurf Pro",
        daily: { used: 20, total: 100 },
        weekly: { usedPercent: 55 },
      },
    }),
  );
  const wsCache = readWindsurfCachedPlanInfo({ homeOverride: fakeHome, envOverride: {} });
  assert.equal(wsCache.plan, "Windsurf Pro");
  assert.equal(wsCache.windows.length, 2);
  let wsNetCalls = 0;
  const wsSnap = await fetchQuota(
    { id: "windsurf", name: "Windsurf", adapter: "local_auto", baseUrl: "" },
    { id: "ws-1", label: "dev", authRef: "keychain:quota:ws-1" },
    async () => { wsNetCalls += 1; return { ok: true, json: async () => ({}) }; },
    { windsurfCache: wsCache },
  );
  assert.equal(wsNetCalls, 0, "Windsurf local cache must make zero network requests");
  assert.equal(wsSnap.source, "local_cache");
  assert.equal(wsSnap.windows.length, 2);

  // 5. Kiro: official CLI JSON & text parsing + not_logged_in copy
  const kiroJson = parseKiroUsageOutput(JSON.stringify({ plan: "Kiro Pro", remaining: 180, total: 500 }));
  assert.equal(kiroJson.credits.remaining, 180);
  assert.equal(kiroJson.windows[0].usedPercent, 64);

  const kiroText = parseKiroUsageOutput("Kiro Monthly Credits\nUsed: 100 / 500 credits");
  assert.equal(kiroText.credits.remaining, 400);

  const kiroOk = await fetchQuota(
    { id: "kiro", name: "Kiro", adapter: "local_auto", baseUrl: "" },
    { id: "kiro-1", label: "dev", authRef: "keychain:quota:kiro-1" },
    fetch,
    { kiroBin: "/usr/local/bin/kiro-cli", execKiro: async () => ({ stdout: JSON.stringify({ remaining: 250, total: 500 }) }) },
  );
  assert.equal(kiroOk.source, "official");
  assert.equal(kiroOk.credits.remaining, 250);

  const kiroNotLogged = await fetchQuota(
    { id: "kiro", name: "Kiro", adapter: "local_auto", baseUrl: "" },
    { id: "kiro-2", label: "dev", authRef: "keychain:quota:kiro-2" },
    fetch,
    { kiroBin: "/usr/local/bin/kiro-cli", execKiro: async () => { throw new Error("not logged in"); } },
  );
  assert.equal(kiroNotLogged.status, "not_logged_in");
  assert.ok(kiroNotLogged.note.includes("已安装 Kiro，还没登录"));

  console.log("PASS: b5_manual_to_auto.test.js (Copilot, Cursor state.vscdb, Command Code, Windsurf cache, Kiro CLI)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
