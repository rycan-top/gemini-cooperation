/**
 * B8 Unit Tests: Opt-in Unofficial Channel (OpenCode Zen, default OFF) + Trae Unavailable Guard
 * - Switch OFF by default -> strictly ZERO network requests
 * - opencode.db opened read-only (account_state.active_org_id + account.access_token)
 * - balanceMicroCents / 1e8 = USD (NEVER substitutes availableMicroCents)
 * - 401/403 -> login_expired, no self-refresh, token never leaks in logs/notes
 * - UI never uses the word "实验层"
 * - Trae remains unavailable (no decryption, no cookie reading)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-b8-test-"));
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GC_DISABLE_HOST_KEYCHAIN = "1";

const {
  readOpenCodeZenLocalAuth,
  parseOpenCodeZenBilling,
  fetchQuota,
} = await import("../src/cooperation/providers.js");
const { defaultQuotaEngine } = await import("../src/cooperation/quota_model.js");
const { BODY_HTML } = await import("../src/cooperation/web_html_body.js");
const { CLIENT_SCRIPT_PART: PROV_JS } = await import("../src/cooperation/web_client_providers.js");
const { CLIENT_SCRIPT_PART: SET_JS } = await import("../src/cooperation/web_client_settings.js");

try {
  // 1. Default OFF -> zero network requests
  assert.equal(defaultQuotaEngine.isChannelEnabled("opencode-zen"), false, "OpenCode Zen must be OFF by default");
  let reqCount = 0;
  const offSnap = await fetchQuota(
    { id: "opencode-zen", name: "OpenCode Zen", adapter: "local_auto", baseUrl: "https://opencode.ai" },
    { id: "zen-1", label: "zen", authRef: "keychain:quota:zen-1" },
    async () => { reqCount += 1; return { ok: true, json: async () => ({}) }; },
    { zenAuth: { token: "zen_secret_tok_1234567890", orgId: "org_123" } },
  );
  assert.equal(reqCount, 0, "OpenCode Zen must make ZERO requests when switch is OFF");
  assert.equal(offSnap.status, "disabled");

  // 2. Read-only opencode.db reader (matches real schema: account_state + account)
  const dbp = path.join(tmpDir, "opencode.db");
  const db = new DatabaseSync(dbp);
  db.exec(`
    CREATE TABLE account (id TEXT PRIMARY KEY, email TEXT NOT NULL, url TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, token_expiry INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
    CREATE TABLE account_state (id INTEGER PRIMARY KEY, active_account_id TEXT, active_org_id TEXT);
  `);
  db.prepare("INSERT INTO account VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("acc-1", "dev@example.com", "https://opencode.ai", "zen_live_tok_redacted_999", "ref", 0, 1, 1);
  db.prepare("INSERT INTO account_state VALUES (?, ?, ?)").run(1, "acc-1", "org_live_42");
  db.close();
  const mtimeBefore = fs.statSync(dbp).mtimeMs;
  const auth = readOpenCodeZenLocalAuth({ dbPath: dbp });
  assert.equal(auth.token, "zen_live_tok_redacted_999");
  assert.equal(auth.orgId, "org_live_42");
  assert.equal(fs.statSync(dbp).mtimeMs, mtimeBefore, "opencode.db must never be modified");

  // 3. balanceMicroCents / 1e8 = USD; availableMicroCents must NEVER substitute balanceMicroCents
  assert.equal(parseOpenCodeZenBilling({ balanceMicroCents: 1234500000, availableMicroCents: 9999000000 }).balance.amount, "12.35");
  assert.equal(parseOpenCodeZenBilling({ availableMicroCents: 5000000000 }), null, "availableMicroCents must NOT substitute balanceMicroCents");

  // 4. Switch ON -> sends x-org-id, handles success & 401 without leaking token
  defaultQuotaEngine.setChannelEnabled("opencode-zen", true);
  let seenHeaders = null;
  const onSnap = await fetchQuota(
    { id: "opencode-zen", name: "OpenCode Zen", adapter: "local_auto", baseUrl: "https://opencode.ai" },
    { id: "zen-1", label: "zen", authRef: "keychain:quota:zen-1" },
    async (u, opts) => {
      assert.ok(String(u).endsWith("/console/api/billing/status"));
      seenHeaders = opts.headers;
      return { ok: true, status: 200, json: async () => ({ balanceMicroCents: 2500000000 }) };
    },
    { zenAuth: auth },
  );
  assert.equal(seenHeaders["x-org-id"], "org_live_42");
  assert.equal(onSnap.balance.amount, "25.00");
  assert.equal(onSnap.unifiedRecord?.source, "unofficial");

  const expiredSnap = await fetchQuota(
    { id: "opencode-zen", name: "OpenCode Zen", adapter: "local_auto", baseUrl: "https://opencode.ai" },
    { id: "zen-2", label: "zen", authRef: "keychain:quota:zen-2" },
    async () => ({ ok: false, status: 401, json: async () => ({}) }),
    { zenAuth: { token: "sk-zen-supersecret-1234567890", orgId: "org_live_42" } },
  );
  assert.equal(expiredSnap.unifiedRecord?.status, "login_expired");
  assert.equal(JSON.stringify(expiredSnap).includes("sk-zen-supersecret"), false, "token must never appear in snapshot/notes");
  defaultQuotaEngine.setChannelEnabled("opencode-zen", false);

  // 5. UI must never contain the word "实验层"
  const uiBundle = `${BODY_HTML}\n${PROV_JS}\n${SET_JS}`;
  assert.equal(uiBundle.includes("实验层"), false, "UI must never use the internal word '实验层'");

  // 6. Trae stays unavailable
  const traeSnap = await fetchQuota(
    { id: "trae", name: "Trae", adapter: "unavailable", baseUrl: "" },
    { id: "trae-1", label: "main", authRef: "keychain:quota:trae-1" },
    async () => { throw new Error("Trae must make zero requests"); },
  );
  assert.equal(traeSnap.source, "unavailable");

  console.log("PASS: b8_optin_zen.test.js (Zen default-OFF 0-req, opencode.db read-only, balanceMicroCents, 401, no 实验层, Trae unavailable)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
