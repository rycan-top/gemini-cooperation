import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fetchWorkBuddyCredits,
  fetchQuota,
  parseWorkBuddySummary,
  parseWorkBuddyResources,
  setAccountSecret,
} from "../src/cooperation/providers.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-wb-test-"));
const prevDir = process.env.GC_PROVIDERS_DIR;
process.env.GC_PROVIDERS_DIR = tmpDir;

const FAKE_TOKEN = "wb-super-secret-bearer-token-998877";

try {
  // 1. CN summary parser (350 = plan 100 + addon 0 + reward 250)
  const cnParsed = parseWorkBuddySummary({
    data: {
      packageName: "基础积分",
      packageRemain: 100,
      addonRemain: 0,
      rewardRemain: 250,
      totalRemain: 350,
      totalCapacity: 350,
      nextResetTime: "2027-01-01T00:00:00Z",
    },
  });
  assert.ok(cnParsed);
  assert.equal(cnParsed.credits.remaining, 350);
  assert.deepEqual(cnParsed.credits.breakdown, { plan: 100, addon: 0, reward: 250 });

  // 2. CN fetch endpoint & method (MUST NOT contain /v2)
  let seenUrl = "";
  let seenMethod = "";
  const cnRes = await fetchWorkBuddyCredits(FAKE_TOKEN, {
    region: "cn",
    fetchImpl: async (url, opts) => {
      seenUrl = String(url);
      seenMethod = opts.method;
      assert.equal(opts.headers.Authorization, `Bearer ${FAKE_TOKEN}`);
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { packageRemain: 100, addonRemain: 0, rewardRemain: 250 } }),
      };
    },
  });
  assert.equal(cnRes.ok, true);
  assert.equal(seenMethod, "POST");
  assert.equal(seenUrl, "https://www.codebuddy.cn/billing/meter/get-user-resource-summary");
  assert.equal(seenUrl.includes("/v2/"), false, "CN endpoint must NOT have /v2 prefix");
  assert.equal(cnRes.credits.remaining, 350);
  assert.equal(JSON.stringify(cnRes).includes(FAKE_TOKEN), false, "Token must never leak");

  // 3. Intl resources parser & exact request body
  const intlParsed = parseWorkBuddyResources({
    data: {
      Accounts: [
        { PackageName: "Monthly Plan", CycleCapacityRemain: 80, CycleCapacitySize: 100, CycleEndTime: "2027-01-01T00:00:00Z" },
        { PackageName: "Reward Bonus", CapacityRemain: 250, CapacitySize: 250 },
        { PackageName: "Add-on Pack", CapacityRemain: 20, CapacitySize: 50 },
      ],
    },
  });
  assert.ok(intlParsed);
  assert.equal(intlParsed.credits.remaining, 350);
  assert.equal(intlParsed.credits.total, 400);
  assert.deepEqual(intlParsed.credits.breakdown, { plan: 80, addon: 20, reward: 250 });

  let intlBody = null;
  let intlUrl = "";
  const intlRes = await fetchWorkBuddyCredits(FAKE_TOKEN, {
    region: "intl",
    fetchImpl: async (url, opts) => {
      intlUrl = String(url);
      intlBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            Accounts: [{ PackageName: "Monthly Plan", CycleCapacityRemain: 100, CycleCapacitySize: 100 }],
          },
        }),
      };
    },
  });
  assert.equal(intlRes.ok, true);
  assert.equal(intlUrl, "https://www.workbuddy.ai/v2/billing/meter/get-user-resource");
  assert.deepEqual(intlBody, { PageNumber: 1, PageSize: 100, ProductCode: "p_tcaca", Status: [0, 3] });

  // 4. HTTP 401 -> clean expired-token message, zero token leak
  const expiredRes = await fetchWorkBuddyCredits(FAKE_TOKEN, {
    region: "cn",
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  assert.equal(expiredRes.ok, false);
  assert.ok(expiredRes.error.includes("过期") || expiredRes.error.includes("401"));
  assert.equal(JSON.stringify(expiredRes).includes(FAKE_TOKEN), false);

  // 5. fetchQuota without token -> honest note, no fake credits
  const noTokSnap = await fetchQuota(
    { id: "workbuddy", name: "WorkBuddy AI", adapter: "manual", baseUrl: "" },
    { id: "wb-no-tok", label: "rycan.top@gmail.com", plan: "", authRef: "keychain:quota:wb-no-tok" },
  );
  assert.equal(noTokSnap.credits, undefined);
  assert.ok(noTokSnap.note.includes("Access Token"));

  // 6. fetchQuota with token -> live CN credits + breakdown
  setAccountSecret("keychain:quota:wb-tok", FAKE_TOKEN);
  const liveSnap = await fetchQuota(
    { id: "workbuddy", name: "WorkBuddy AI", adapter: "manual", baseUrl: "" },
    { id: "wb-tok", label: "rycan.top@gmail.com", plan: "", authRef: "keychain:quota:wb-tok" },
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { packageName: "基础积分", packageRemain: 100, addonRemain: 0, rewardRemain: 250, totalCapacity: 350 } }),
    }),
  );
  assert.equal(liveSnap.source, "workbuddy_api");
  assert.equal(liveSnap.credits.remaining, 350);
  assert.deepEqual(liveSnap.credits.breakdown, { plan: 100, addon: 0, reward: 250 });
  assert.equal(JSON.stringify(liveSnap).includes(FAKE_TOKEN), false);

  console.log("workbuddy_credits.test.js PASS (6/6 checks)");
} finally {
  if (prevDir === undefined) delete process.env.GC_PROVIDERS_DIR;
  else process.env.GC_PROVIDERS_DIR = prevDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
