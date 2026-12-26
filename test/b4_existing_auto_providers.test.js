/**
 * B4 Unit Tests: Existing Auto Providers Completion
 * - Claude Keychain + multi-config dir discovery + failure degradation + 401 login_expired
 * - Kimi Code 5h-only parsing + monthly pool unavailable note
 * - OpenRouter /v1/credits + /v1/key mutual fallback
 * - OpenCode Go /inference/usage migration + /usage fallback
 * - WorkBuddy local auth discovery (plaintext & encrypted no-decrypt fallback) + packages[] expiry
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-b4-test-"));
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GC_DISABLE_HOST_KEYCHAIN = "1";

const {
  listClaudeConfigDirs,
  readClaudeOAuthToken,
  readWorkBuddyLocalAuth,
  parseKimiCodeQuota,
  parseWorkBuddySummary,
  parseWorkBuddyResources,
  fetchOpenCodeGoQuota,
  fetchQuota,
  setAccountSecret,
} = await import("../src/cooperation/providers.js");
const { discoverLocalAccounts } = await import("../src/cooperation/account_discovery.js");

try {
  // 1. Claude multi-config dir + Keychain fallback & failure degradation
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(path.join(fakeHome, ".claude-work"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".claude-work", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-multidir-redacted", subscriptionType: "max", email: "work@example.com" } }),
  );
  const dirs = listClaudeConfigDirs({ homeOverride: fakeHome, envOverride: {} });
  assert.ok(dirs.some((d) => d.endsWith(".claude-work")), "must discover ~/.claude-work multi-config dir");
  assert.equal(readClaudeOAuthToken({ homeOverride: fakeHome, envOverride: {} }), "sk-ant-oat01-multidir-redacted");

  // Discovery finds multi-config dir Claude account
  const disc = discoverLocalAccounts({ homeOverride: fakeHome, envOverride: {}, useKeychain: false, installedItems: [], config: { providers: [] } });
  assert.ok(disc.candidates.some((c) => c.providerId === "anthropic" && c.slotRef.includes(".claude-work")), "account_discovery must find ~/.claude-work");

  // Keychain fallback when no files exist, and graceful degradation on Keychain denial
  const emptyHome = path.join(tmpDir, "empty-home");
  fs.mkdirSync(emptyHome, { recursive: true });
  assert.equal(
    readClaudeOAuthToken({
      homeOverride: emptyHome,
      envOverride: {},
      keychainReader: () => JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-keychain-redacted" } }),
    }),
    "sk-ant-oat01-keychain-redacted",
  );
  assert.equal(
    readClaudeOAuthToken({
      homeOverride: emptyHome,
      envOverride: {},
      keychainReader: () => { throw new Error("User canceled Keychain prompt"); },
    }),
    "",
    "Keychain read failure must degrade cleanly to empty string",
  );

  // Claude 401 -> login_expired unified state
  setAccountSecret("keychain:quota:claude-b4", "sk-ant-oat01-expired-tok");
  const claude401 = await fetchQuota(
    { id: "anthropic", name: "Claude", adapter: "local_auto", baseUrl: "https://api.anthropic.com" },
    { id: "claude-b4", label: "work", authRef: "keychain:quota:claude-b4" },
    async () => ({ ok: false, status: 401, json: async () => ({}) }),
  );
  assert.equal(claude401.unifiedRecord?.status, "login_expired");
  assert.equal(claude401.unifiedRecord?.errorCode, "auth_expired");

  // 2. Kimi Code 5h-only parsing + monthly pool unavailable
  const kimiParsed = parseKimiCodeQuota({
    limits: [
      { window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: 200, used: 50, resetTime: "2027-01-01T05:00:00Z" } },
      { window: { duration: 30, timeUnit: "TIME_UNIT_DAY" }, detail: { limit: 1000, used: 300 } },
    ],
    usages: { limit_month_total: { limit: 5000, used: 1000 } },
  });
  assert.equal(kimiParsed.windows.length, 1, "Kimi Code must output 5h window only");
  assert.equal(kimiParsed.windows[0].label, "5 小时");
  assert.equal(kimiParsed.windows[0].usedPercent, 25);
  assert.equal(kimiParsed.monthlyUnavailable, true);

  setAccountSecret("keychain:quota:kimi-b4", "sk-kimi-b4-redacted");
  const kimiSnap = await fetchQuota(
    { id: "kimi-code", name: "Kimi Code", adapter: "balance_api", baseUrl: "https://api.kimi.com/coding/v1" },
    { id: "kimi-b4", label: "kimi", authRef: "keychain:quota:kimi-b4" },
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        limits: [{ window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: 100, used: 40 } }],
      }),
    }),
  );
  assert.equal(kimiSnap.windows.length, 1);
  assert.ok(kimiSnap.note.includes("月池"), "Kimi Code note must explicitly state monthly pool unavailable");

  // 3. OpenRouter /v1/credits -> /v1/key fallback
  setAccountSecret("keychain:quota:or-b4", "sk-or-v1-b4-redacted");
  const seenOrUrls = [];
  const orSnap = await fetchQuota(
    { id: "openrouter", name: "OpenRouter", adapter: "balance_api", baseUrl: "https://openrouter.ai/api" },
    { id: "or-b4", label: "or", authRef: "keychain:quota:or-b4" },
    async (u) => {
      seenOrUrls.push(String(u));
      if (String(u).endsWith("/v1/credits")) return { ok: false, status: 403, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ data: { limit: 50, usage: 12.5, limit_remaining: 37.5 } }) };
    },
  );
  assert.equal(seenOrUrls.length, 2, "OpenRouter must fall back from /v1/credits to /v1/key");
  assert.equal(orSnap.balance?.amount, "37.50");
  assert.equal(orSnap.balance?.currency, "USD");

  // 4. OpenCode Go /inference/usage primary path + /usage fallback
  const ocUrls = [];
  const ocPrimary = await fetchOpenCodeGoQuota("oc-key-b4", async (u) => {
    ocUrls.push(String(u));
    return {
      ok: true,
      status: 200,
      json: async () => ({ usage: { rolling: { percent: 18 }, weekly: { percent: 42 }, monthly: { percent: 12 } } }),
    };
  });
  assert.equal(ocPrimary.ok, true);
  assert.ok(ocUrls[0].endsWith("/inference/usage"), "OpenCode Go must call /inference/usage first");
  assert.equal(ocPrimary.windows.length, 3);

  const ocFallbackUrls = [];
  const ocFb = await fetchOpenCodeGoQuota("oc-key-b4", async (u) => {
    ocFallbackUrls.push(String(u));
    if (String(u).endsWith("/inference/usage")) return { ok: false, status: 404, text: async () => "not found" };
    return { ok: true, status: 200, json: async () => ({ usage: { rolling: { percent: 30 } } }) };
  });
  assert.equal(ocFb.ok, true);
  assert.equal(ocFallbackUrls.length, 2, "OpenCode Go must fall back to /usage on 404");

  // 5. WorkBuddy local auth discovery (plaintext & encrypted no-decrypt fallback) + packages[]
  const wbPlainHome = path.join(tmpDir, "wb-plain");
  fs.mkdirSync(path.join(wbPlainHome, ".workbuddy"), { recursive: true });
  fs.writeFileSync(path.join(wbPlainHome, ".workbuddy", "auth.json"), JSON.stringify({ accessToken: "wb-local-tok-redacted", region: "cn" }));
  const wbPlain = readWorkBuddyLocalAuth({ homeOverride: wbPlainHome, envOverride: {} });
  assert.equal(wbPlain.token, "wb-local-tok-redacted");
  assert.equal(wbPlain.encrypted, false);

  const wbEncHome = path.join(tmpDir, "wb-enc");
  fs.mkdirSync(path.join(wbEncHome, ".workbuddy"), { recursive: true });
  fs.writeFileSync(path.join(wbEncHome, ".workbuddy", "auth.json"), JSON.stringify({ encrypted: true, ciphertext: "base64..." }));
  const wbEnc = readWorkBuddyLocalAuth({ homeOverride: wbEncHome, envOverride: {} });
  assert.equal(wbEnc.token, "", "Must never decrypt encrypted WorkBuddy auth");
  assert.equal(wbEnc.encrypted, true);

  const wbSum = parseWorkBuddySummary({
    data: {
      packageName: "Pro",
      packageRemain: 600,
      addonRemain: 200,
      rewardRemain: 100,
      totalCapacity: 1000,
      nextResetTime: "2027-01-15T00:00:00Z",
      rewardExpireTime: "2027-01-03T00:00:00Z",
    },
  });
  assert.equal(wbSum.credits.remaining, 900);
  assert.ok(Array.isArray(wbSum.packages) && wbSum.packages.length === 3, "WorkBuddy summary must build packages[] with expiry");

  const wbIntl = parseWorkBuddyResources({
    data: {
      Accounts: [
        { PackageName: "Base Plan", CycleCapacityRemain: 400, CycleCapacitySize: 500, CycleEndTime: "2027-02-01T00:00:00Z" },
        { PackageName: "Gift Bonus", CycleCapacityRemain: 50, CycleCapacitySize: 100, ExpireTime: "2027-01-02T00:00:00Z" },
      ],
    },
  });
  assert.equal(wbIntl.packages.length, 2);
  assert.equal(wbIntl.packages[1].name, "Gift Bonus");
  assert.ok(wbIntl.packages[1].expiresAt);

  console.log("PASS: b4_existing_auto_providers.test.js (Claude Keychain/multidir, Kimi 5h-only, OpenRouter fallback, OpenCode Go inference, WorkBuddy packages)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
