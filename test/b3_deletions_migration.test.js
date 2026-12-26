import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { renderCooperationHtml } from "../src/cooperation/web_html.js";
import {
  AUTH_TYPES,
  EXTRA_DETECTABLE_PROVIDERS,
  NO_QUOTA_TOOL_IDS,
  PRESET_PROVIDERS,
  fetchQuota,
  hasAccountSecret,
  loadProvidersConfig,
  migrateLegacyProvidersConfig,
  providersConfigPath,
  setAccountSecret,
} from "../src/cooperation/providers.js";
import { AGENT_DICTIONARY } from "../src/tools/local_agents.js";
import { handleCooperationRequest } from "../src/cooperation/web.js";

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gc-b3-del-"));
const prevProvidersDir = process.env.GC_PROVIDERS_DIR;
const prevDbPath = process.env.GEMINI_COOPERATION_DB_PATH;
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpDir, "cooperation.db");

try {
  // ===== 1. DOM / HTML REAL NODE ABSENCE ASSERTIONS =====
  const html = renderCooperationHtml("tok");
  for (const forbidden of [
    'id="entitlementCalibrateDialog"',
    'id="gcpBudgetDialog"',
    'id="qcfAiStudioMonthlyUsd"',
    'id="qcfAiStudioUsedUsd"',
    'class="prov-cal-panel"',
    'class="prov-edit-sec prov-edit-cal-fold"',
    'data-prov-cal-save=',
    'data-prov-muse-sync=',
    '立即同步 Muse.app',
  ]) {
    assert.equal(html.includes(forbidden), false, `B3: deleted UI node must not exist in rendered HTML: ${forbidden}`);
  }

  // ===== 2. AUTH_TYPES & PROVIDER LIST CLEANUP =====
  assert.equal(AUTH_TYPES.has("manual"), false, "authType 'manual' must be retired");
  assert.ok(AUTH_TYPES.has("api_key") && AUTH_TYPES.has("oauth_cli") && AUTH_TYPES.has("session_ref"));

  const allProviderIds = new Set([...PRESET_PROVIDERS, ...EXTRA_DETECTABLE_PROVIDERS].map((p) => p.id));
  for (const noQuotaId of NO_QUOTA_TOOL_IDS) {
    assert.equal(allProviderIds.has(noQuotaId), false, `no-quota tool '${noQuotaId}' must not appear in quota/add-account providers`);
  }
  assert.ok(allProviderIds.has("muse") && allProviderIds.has("muse-code"), "Muse must be split into Muse (personal) and Muse Code");
  assert.equal(EXTRA_DETECTABLE_PROVIDERS.find((p) => p.id === "muse")?.adapter, "unavailable");
  assert.equal(EXTRA_DETECTABLE_PROVIDERS.find((p) => p.id === "muse-code")?.adapter, "local_auto");
  for (const unavailId of ["muse", "trae", "siliconflow", "qwen"]) {
    assert.equal(EXTRA_DETECTABLE_PROVIDERS.find((p) => p.id === unavailId)?.adapter, "unavailable", `${unavailId} must be unavailable`);
  }
  for (const removedId of ["zed", "cherry-cloud", "lmstudio-cloud"]) {
    assert.equal(allProviderIds.has(removedId), false, `${removedId} must be removed from quota providers`);
  }

  // ===== 3. DEPRECATED ENDPOINTS & DISPATCH DICTIONARY CLEANUP =====
  // SiliconFlow must make ZERO requests to deprecated /v1/user/info
  let sfFetchCalled = false;
  const sfSnap = await fetchQuota(
    { id: "siliconflow", name: "SiliconFlow", adapter: "unavailable", baseUrl: "https://api.siliconflow.cn" },
    { id: "sf-1", label: "主账号", authRef: "keychain:quota:sf-1" },
    async () => { sfFetchCalled = true; return { ok: true, json: async () => ({}) }; },
  );
  assert.equal(sfFetchCalled, false, "SiliconFlow must never call deprecated /v1/user/info");
  assert.equal(sfSnap.source, "unavailable");
  assert.deepEqual(sfSnap.windows, []);

  // Bailian Plan key-balance path deleted (B7 uses official `bl` CLI; zero HTTP calls with pasted Key)
  const blSnap = await fetchQuota(
    { id: "bailian-plan", name: "Bailian Plan", adapter: "local_auto", baseUrl: "https://coding.dashscope.aliyuncs.com" },
    { id: "bl-1", label: "主账号", authRef: "keychain:quota:bl-1" },
    async () => { throw new Error("bailian-plan must not query key balance"); },
  );
  assert.ok(blSnap.source === "unavailable" || blSnap.status === "not_installed", "bailian-plan must never query HTTP key balance");

  // Qoder must NOT map to qwen; no-quota/unavailable tools keep dispatch entries with providerId null
  const qoderEntry = AGENT_DICTIONARY.find((a) => a.id === "qoder");
  assert.equal(qoderEntry?.providerId, "qoder", "Qoder must no longer map under qwen");
  assert.equal(AGENT_DICTIONARY.find((a) => a.id === "qwen")?.providerId, null);
  assert.equal(AGENT_DICTIONARY.find((a) => a.id === "trae")?.providerId, null);
  assert.equal(AGENT_DICTIONARY.find((a) => a.id === "muse")?.providerId, null);
  assert.equal(AGENT_DICTIONARY.find((a) => a.id === "cline")?.providerId, null);

  // ===== 4. HTTP ROUTES RETIRED (410 GONE) =====
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await handleCooperationRequest(req, res, url.pathname, url);
    if (!handled) { res.writeHead(404); res.end("not found"); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const rCal = await fetch(`http://127.0.0.1:${port}/api/cooperation/providers/calibrate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "cursor", accountId: "c-1", usedPercent: 20 }),
    });
    assert.equal(rCal.status, 410, "/api/cooperation/providers/calibrate must be retired (410)");

    const rMuse = await fetch(`http://127.0.0.1:${port}/api/cooperation/providers/muse-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usedPercent: 30 }),
    });
    assert.equal(rMuse.status, 410, "/api/cooperation/providers/muse-sync must be retired (410)");

    const pageHtml = await fetch(`http://127.0.0.1:${port}/cooperation`).then((r) => r.text());
    const tokMatch = pageHtml.match(/window\.__COOPERATION_TOKEN__\s*=\s*"([^"]+)"/) || pageHtml.match(/const\s+TOKEN\s*=\s*"([^"]+)"/);
    const authHeaders = {
      "Content-Type": "application/json",
      ...(tokMatch ? { "X-Cooperation-Token": tokMatch[1] } : {}),
    };
    const rTrack = await fetch(`http://127.0.0.1:${port}/api/cooperation/quota/track`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ key: "flow_credits", remaining: 500 }),
    });
    assert.equal(rTrack.status, 410, "/api/cooperation/quota/track manual calibration must be retired (410)");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // ===== 5. LEGACY CONFIG MIGRATION + PRE-B3 BACKUP =====
  // Seed a pasted DeepSeek API key in the vault before migration
  setAccountSecret("keychain:quota:ds-pasted", "sk-ds-preserve-me-12345");
  const legacyV1 = {
    version: 1,
    activeProviderId: "gemini",
    providers: [
      { id: "gemini", name: "Gemini", adapter: "gemini_existing", enabled: true, order: 1, activeAccountId: "gemini-main", accounts: [{ id: "gemini-main", label: "主账号", authType: "oauth_cli", authRef: "keychain:quota:gemini-main" }] },
      {
        id: "deepseek", name: "DeepSeek", adapter: "balance_api", baseUrl: "https://api.deepseek.com", enabled: true, order: 2, activeAccountId: "ds-pasted",
        accounts: [
          { id: "ds-pasted", label: "主账号", authType: "manual", authRef: "keychain:quota:ds-pasted", calibration: { label: "周限额", usedPercent: 45 } },
          { id: "ds-manual-only", label: "手填假号", authType: "manual", authRef: "keychain:quota:ds-manual-only", calibration: { label: "周限额", usedPercent: 80 } },
        ],
      },
      {
        id: "anthropic", name: "Claude", adapter: "manual", enabled: true, order: 3, activeAccountId: "cl-disc",
        accounts: [
          { id: "cl-disc", label: "alice@example.com", authType: "oauth_cli", authRef: "keychain:quota:cl-disc", fingerprint: "fp-123", slotRef: "claude:default", calibration: { label: "5h", usedPercent: 20 } },
        ],
      },
      {
        id: "muse", name: "Muse", adapter: "muse_app", enabled: true, order: 4, activeAccountId: "muse-main",
        accounts: [{ id: "muse-main", label: "免费版", authType: "manual", authRef: "keychain:quota:muse-main", calibration: { label: "周限额", usedPercent: 60 } }],
      },
      {
        id: "trae", name: "Trae", adapter: "manual", enabled: true, order: 5, activeAccountId: "trae-1",
        accounts: [{ id: "trae-1", label: "手填Trae", authType: "manual", authRef: "keychain:quota:trae-1", calibration: { label: "月", usedPercent: 50 } }],
      },
    ],
  };

  // Pure migration unit check
  const pureRes = migrateLegacyProvidersConfig(legacyV1);
  assert.equal(pureRes.migrated, true);
  assert.equal(pureRes.stats.preservedKeys, 1);
  assert.ok(pureRes.stats.removedCalibrations >= 4);
  assert.ok(pureRes.stats.removedManualAccounts >= 2);

  // Disk migration creates backup before mutating, preserves pasted Key & discovered account, strips calibration & manual-only accounts
  fs.writeFileSync(providersConfigPath(), JSON.stringify(legacyV1, null, 2), "utf8");
  const migrated = loadProvidersConfig();
  assert.equal(migrated.version, 2);

  const backups = fs.readdirSync(tmpDir).filter((f) => f.startsWith("providers.pre-b3-backup-"));
  assert.equal(backups.length, 1, "migration must write pre-B3 backup file before modifying providers.json");

  const dsAfter = migrated.providers.find((p) => p.id === "deepseek");
  assert.equal(dsAfter.accounts.length, 1, "manual-only DeepSeek account removed, pasted-Key account preserved");
  assert.equal(dsAfter.accounts[0].id, "ds-pasted");
  assert.equal(dsAfter.accounts[0].authType, "api_key");
  assert.equal(dsAfter.accounts[0].calibration, undefined, "calibration cleared");
  assert.equal(hasAccountSecret("keychain:quota:ds-pasted"), true, "pasted API key secret must remain intact");

  const clAfter = migrated.providers.find((p) => p.id === "anthropic");
  assert.equal(clAfter.adapter, "local_auto");
  assert.equal(clAfter.accounts[0].id, "cl-disc");
  assert.equal(clAfter.accounts[0].fingerprint, "fp-123", "discovered account preserved");
  assert.equal(clAfter.accounts[0].calibration, undefined);

  assert.equal(migrated.providers.find((p) => p.id === "trae"), undefined, "manual-only Trae provider removed on migration");
  assert.equal(migrated.providers.find((p) => p.id === "muse"), undefined, "legacy manual-only Muse personal card removed on migration");

  console.log("PASS: b3_deletions_migration.test.js (DOM absence, 410 routes, provider cleanup, pre-B3 backup & migration)");
} finally {
  if (prevProvidersDir === undefined) delete process.env.GC_PROVIDERS_DIR;
  else process.env.GC_PROVIDERS_DIR = prevProvidersDir;
  if (prevDbPath === undefined) delete process.env.GEMINI_COOPERATION_DB_PATH;
  else process.env.GEMINI_COOPERATION_DB_PATH = prevDbPath;
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
