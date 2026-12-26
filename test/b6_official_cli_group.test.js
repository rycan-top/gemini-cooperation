/**
 * B6 Unit Tests: Official CLI & Billing Group
 * - agy usage --json, muse usage, Qoder (CLI & PAT + packages), amp usage, Factory Droid, Ollama Cloud
 * - Tests 3-class degradation: not_installed, not_logged_in / auth_expired, output format changed
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-b6-test-"));
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GC_DISABLE_HOST_KEYCHAIN = "1";

const {
  parseAgyUsageOutput,
  parseMuseUsageOutput,
  parseQoderUsageInfo,
  parseAmpUsageOutput,
  parseFactoryDroidQuota,
  parseOllamaCloudQuota,
  fetchQuota,
  setAccountSecret,
  NO_QUOTA_TOOL_IDS,
} = await import("../src/cooperation/providers.js");

try {
  // 1. agy usage --json parser
  const agyOk = parseAgyUsageOutput(JSON.stringify({
    plan: "AI Pro",
    five_hour: { usedPercent: 15, resetAt: "2027-01-01T05:00:00Z" },
    weekly: { usedPercent: 40, resetAt: "2027-01-07T00:00:00Z" },
  }));
  assert.equal(agyOk.windows.length, 2);
  assert.equal(parseAgyUsageOutput("not json"), null);

  // 2. muse usage: 3-class degradation (not_installed, not_logged_in, format changed) + happy path
  const museNotInst = await fetchQuota(
    { id: "muse-code", name: "Muse Code", adapter: "local_auto", baseUrl: "" },
    { id: "mc-1", label: "main", authRef: "keychain:quota:mc-1" },
  );
  assert.equal(museNotInst.status, "not_installed");

  const museArgsSeen = [];
  const museOk = await fetchQuota(
    { id: "muse-code", name: "Muse Code", adapter: "local_auto", baseUrl: "" },
    { id: "mc-2", label: "main", authRef: "keychain:quota:mc-2" },
    fetch,
    {
      museBin: "/usr/local/bin/muse",
      execMuse: async (args) => {
        museArgsSeen.push(args.join(" "));
        return { stdout: JSON.stringify({ plan: "Muse Code Pro", windows: [{ label: "5 小时", usedPercent: 22 }] }) };
      },
    },
  );
  assert.equal(museArgsSeen[0], "usage --json", "Muse Code must invoke `muse usage`, not `muse quota`");
  assert.equal(museOk.windows[0].usedPercent, 22);
  assert.equal(museOk.source, "official");

  const museExpired = await fetchQuota(
    { id: "muse-code", name: "Muse Code", adapter: "local_auto", baseUrl: "" },
    { id: "mc-3", label: "main", authRef: "keychain:quota:mc-3" },
    fetch,
    { museBin: "/usr/local/bin/muse", execMuse: async () => { throw new Error("unauthorized: please login"); } },
  );
  assert.equal(museExpired.unifiedRecord?.status, "login_expired");

  const museBroken = await fetchQuota(
    { id: "muse-code", name: "Muse Code", adapter: "local_auto", baseUrl: "" },
    { id: "mc-4", label: "main", authRef: "keychain:quota:mc-4" },
    fetch,
    { museBin: "/usr/local/bin/muse", execMuse: async () => ({ stdout: "unexpected-format-without-percent" }) },
  );
  assert.equal(museBroken.status, "channel_invalid");

  // 3. Qoder independent provider: CLI + PAT + packages[]
  const qoderCli = await fetchQuota(
    { id: "qoder", name: "Qoder", adapter: "local_auto", baseUrl: "" },
    { id: "qd-1", label: "dev", authRef: "keychain:quota:qd-1" },
    fetch,
    {
      qoderBin: "/usr/local/bin/qoder",
      execQoder: async () => ({
        stdout: JSON.stringify({
          plan: "Qoder Pro",
          region: "cn",
          remainingCredits: 450,
          totalCredits: 1000,
          packages: [{ name: "赠送包", remaining: 50, total: 100, expiresAt: "2027-01-05T00:00:00Z" }],
        }),
      }),
    },
  );
  assert.equal(qoderCli.credits.remaining, 450);
  assert.equal(qoderCli.packages.length, 1);

  // 4. Amp: amp usage JSON & text
  assert.equal(parseAmpUsageOutput("Remaining: 80 / 200 credits").credits.remaining, 80);
  const ampOk = await fetchQuota(
    { id: "amp", name: "Amp", adapter: "local_auto", baseUrl: "" },
    { id: "amp-1", label: "dev", authRef: "keychain:quota:amp-1" },
    fetch,
    { ampBin: "/usr/local/bin/amp", execAmp: async () => ({ stdout: JSON.stringify({ remaining: 140, total: 200 }) }) },
  );
  assert.equal(ampOk.credits.remaining, 140);
  assert.equal(ampOk.source, "official");

  // 5. Factory Droid billing limits
  setAccountSecret("keychain:quota:fd-1", "fd_key_redacted");
  const fdOk = await fetchQuota(
    { id: "factory-droid", name: "Factory Droid", adapter: "local_auto", baseUrl: "https://api.factory.ai" },
    { id: "fd-1", label: "dev", authRef: "keychain:quota:fd-1" },
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ plan: "Pro", limits: [{ label: "5 小时", used: 30, limit: 100, windowSeconds: 18000 }] }),
    }),
  );
  assert.equal(fdOk.windows[0].usedPercent, 30);

  // 6. Ollama Cloud official /api/balance + /api/usage (local ollama remains NO_QUOTA_TOOL_IDS)
  assert.ok(NO_QUOTA_TOOL_IDS.has("ollama"), "local ollama must remain excluded from quota cards");
  setAccountSecret("keychain:quota:ocld-1", "ol_key_redacted");
  const ocldOk = await fetchQuota(
    { id: "ollama-cloud", name: "Ollama Cloud", adapter: "local_auto", baseUrl: "https://ollama.com" },
    { id: "ocld-1", label: "cloud", authRef: "keychain:quota:ocld-1" },
    async (u) => {
      if (String(u).endsWith("/api/balance")) return { ok: true, status: 200, json: async () => ({ balance: 14.5, currency: "USD" }) };
      return { ok: true, status: 200, json: async () => ({ windows: [{ label: "本月", usedPercent: 25 }] }) };
    },
  );
  assert.equal(ocldOk.balance.amount, "14.50");
  assert.equal(ocldOk.windows[0].usedPercent, 25);

  console.log("PASS: b6_official_cli_group.test.js (agy, muse usage, Qoder, Amp, Factory Droid, Ollama Cloud + 3-class degradation)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
