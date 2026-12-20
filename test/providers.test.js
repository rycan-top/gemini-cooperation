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
cfg.providers.find(p => p.id === "muse").accounts[0].calibration = { usedPercent: 28, resetAt: "2026-12-23T00:00:00Z" };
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

// sanitize drops junk/dupes
assert.equal(sanitizeConfig({ providers: [{ id: "a" }, { id: "a" }, {}] }).providers.length, 1);
console.log("providers.test.js PASS");
