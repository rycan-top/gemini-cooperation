/**
 * B7 Unit Tests: Bailian Official CLI (`bl usage`) + Grok Split (`supergrok` + `xai`)
 * - Bailian: window drift (5h+week vs monthly), empty `{}` unsubscribed, session expired, not_installed
 * - Grok split: SuperGrok ~/.grok/auth.json + weekly pool; xAI Management API team balance vs regular API Key unavailable
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-b7-test-"));
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GC_DISABLE_HOST_KEYCHAIN = "1";

const {
  parseBailianUsageOutput,
  readSuperGrokLocalToken,
  parseSuperGrokQuota,
  parseXaiManagementBalance,
  fetchQuota,
  setAccountSecret,
} = await import("../src/cooperation/providers.js");

try {
  // 1. Bailian window drift sample A: 5h + 7d windows
  const blDriftA = parseBailianUsageOutput(JSON.stringify({
    plan: "Coding Plan Pro",
    five_hour: { used: 30, total: 100, resetAt: "2027-01-01T05:00:00Z" },
    weekly: { usedPercent: 45, resetAt: "2027-01-07T00:00:00Z" },
  }));
  assert.equal(blDriftA.empty, false);
  assert.equal(blDriftA.windows.length, 2);
  assert.equal(blDriftA.windows[0].label, "5 小时");
  assert.equal(blDriftA.windows[1].label, "7 天");

  // 2. Bailian window drift sample B: monthly window only (never hardcodes 5h/week as 0)
  const blDriftB = parseBailianUsageOutput(JSON.stringify({
    plan: "Token Plan",
    monthly: { used: 250000, total: 1000000, resetAt: "2027-02-01T00:00:00Z" },
  }));
  assert.equal(blDriftB.windows.length, 1);
  assert.equal(blDriftB.windows[0].label, "本月");
  assert.equal(blDriftB.windows[0].usedPercent, 25);

  // 3. Bailian empty `{}` -> unsubscribed (no fake 0 numbers)
  const blEmpty = await fetchQuota(
    { id: "bailian-plan", name: "百炼套餐", adapter: "local_auto", baseUrl: "" },
    { id: "bl-empty", label: "main", authRef: "keychain:quota:bl-empty" },
    fetch,
    { blBin: "/usr/local/bin/bl", execBl: async () => ({ stdout: "{}" }) },
  );
  assert.equal(blEmpty.windows.length, 0);
  assert.equal(blEmpty.status, "not_logged_in");
  assert.ok(blEmpty.note.includes("未订阅") || blEmpty.note.includes("官方未返回该窗口"));

  // 4. Bailian session expired -> login_expired guiding `bl auth login --console`
  const blExpired = await fetchQuota(
    { id: "bailian-plan", name: "百炼套餐", adapter: "local_auto", baseUrl: "" },
    { id: "bl-exp", label: "main", authRef: "keychain:quota:bl-exp" },
    fetch,
    { blBin: "/usr/local/bin/bl", execBl: async () => { throw new Error("session expired: 401 unauthorized"); } },
  );
  assert.equal(blExpired.unifiedRecord?.status, "login_expired");
  assert.ok(blExpired.note.includes("bl auth login --console"));

  // 5. Bailian happy path invoking `bl usage coding-plan --output json` and `bl usage token-plan --output json`
  const blCmds = [];
  const blOk = await fetchQuota(
    { id: "bailian-plan", name: "百炼套餐", adapter: "local_auto", baseUrl: "" },
    { id: "bl-ok", label: "main", authRef: "keychain:quota:bl-ok" },
    fetch,
    {
      blBin: "/usr/local/bin/bl",
      execBl: async (args) => {
        blCmds.push(args.join(" "));
        if (args[1] === "coding-plan") return { stdout: JSON.stringify({ plan: "Coding Plan", five_hour: { usedPercent: 18 } }) };
        return { stdout: JSON.stringify({ plan: "Token Plan", monthly: { usedPercent: 42 } }) };
      },
    },
  );
  assert.deepEqual(blCmds, ["usage coding-plan --output json", "usage token-plan --output json"]);
  assert.equal(blOk.windows.length, 2);
  assert.equal(blOk.source, "official");

  // 6. SuperGrok: ~/.grok/auth.json + weekly pool
  const fakeHome = path.join(tmpDir, "home");
  fs.mkdirSync(path.join(fakeHome, ".grok"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, ".grok", "auth.json"), JSON.stringify({ access_token: "grok_tok_redacted" }));
  assert.equal(readSuperGrokLocalToken({ homeOverride: fakeHome, envOverride: {} }), "grok_tok_redacted");
  assert.equal(parseSuperGrokQuota({ remainingQueries: 60, totalQueries: 100 }).windows[0].usedPercent, 40);

  setAccountSecret("keychain:quota:sg-1", "grok_tok_redacted");
  const sgSnap = await fetchQuota(
    { id: "supergrok", name: "SuperGrok", adapter: "local_auto", baseUrl: "https://grok.com" },
    { id: "sg-1", label: "grok-user", authRef: "keychain:quota:sg-1" },
    async () => ({ ok: true, status: 200, json: async () => ({ tier: "SuperGrok", remainingQueries: 75, totalQueries: 100 }) }),
  );
  assert.equal(sgSnap.windows[0].label, "周限额");
  assert.equal(sgSnap.windows[0].usedPercent, 25);
  assert.equal(sgSnap.unifiedRecord?.source, "unofficial");

  // 7. xAI API: Management Key + Team ID -> official balance; regular API Key -> unavailable
  assert.equal(parseXaiManagementBalance({ total: { val: -2550 } }).amount, "25.50");
  setAccountSecret("keychain:quota:xai-mgmt", "team_abc123:xai_mgmt_key_redacted");
  const xaiMgmt = await fetchQuota(
    { id: "xai", name: "xAI API", adapter: "balance_api", baseUrl: "https://api.x.ai" },
    { id: "xai-mgmt", label: "team", authRef: "keychain:quota:xai-mgmt" },
    async (u) => {
      assert.ok(String(u).includes("/v1/billing/teams/team_abc123/prepaid/balance"));
      return { ok: true, status: 200, json: async () => ({ total: { val: -4200 } }) };
    },
  );
  assert.equal(xaiMgmt.balance.amount, "42.00");
  assert.equal(xaiMgmt.source, "official");

  setAccountSecret("keychain:quota:xai-reg", "xai-regular-key-without-team");
  const xaiReg = await fetchQuota(
    { id: "xai", name: "xAI API", adapter: "balance_api", baseUrl: "https://api.x.ai" },
    { id: "xai-reg", label: "regular", authRef: "keychain:quota:xai-reg" },
    async () => { throw new Error("regular xAI key must not guess wallet balance"); },
  );
  assert.equal(xaiReg.status, "unavailable");

  console.log("PASS: b7_bailian_grok.test.js (Bailian bl usage drift/empty/expired + SuperGrok/xAI split)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
