import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-providers-"));
process.env.GC_PROVIDERS_DIR = dir;
const { loadProvidersConfig, saveProvidersConfig, publicProvidersView, setAccountSecret, fetchQuota, sanitizeConfig } =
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
console.log("providers.test.js PASS");
