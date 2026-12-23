import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gc-entitlement-telemetry-"));
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpRoot, "data.db");
process.env.GC_PROVIDERS_DIR = path.join(tmpRoot, "providers");
process.env.GC_GEMINI_HOME = path.join(tmpRoot, "gemini-home");
process.env.GC_DISABLE_HOST_KEYCHAIN = "1";
process.env.FLEET_SECRETS_PATH = path.join(tmpRoot, "secrets.env");

const {
  classifyGeminiApiKey,
  decodeKeychainSecret,
  getLatestPacificMidnightMs,
  probeAiStudioLive,
  probeGcpBillingLive,
  readGeminiCliLocalStats,
  resetEntitlementTelemetryCaches,
  saveAiStudioApiKey,
  clearAiStudioApiKey,
} = await import("../src/cooperation/entitlement_telemetry.js");

const {
  formatQuotaSnapshot,
  getCooperationQuota,
  resetQuotaCache,
  updateFleetQuotaConfig,
  updateManualEntitlementUsage,
} = await import("../src/cooperation/quota.js");

test("readGeminiCliLocalStats estimates calls since Pacific midnight & deduplicates logs/chats", () => {
  const nowMs = Date.now();
  const pacificMidnightMs = getLatestPacificMidnightMs(nowMs);
  const projDir = path.join(process.env.GC_GEMINI_HOME, "tmp", "demo-proj");
  const chatsDir = path.join(projDir, "chats");
  fs.mkdirSync(chatsDir, { recursive: true });

  const todayTs1 = new Date(pacificMidnightMs + 60_000).toISOString();
  const todayTs2 = new Date(pacificMidnightMs + 120_000).toISOString();
  const oldTs = new Date(pacificMidnightMs - 3 * 86400_000).toISOString();

  // 2 user turns today + 1 old turn 3 days ago
  fs.writeFileSync(
    path.join(projDir, "logs.json"),
    JSON.stringify([
      { sessionId: "sess-1", messageId: 0, type: "user", message: "hi", timestamp: todayTs1 },
      { sessionId: "sess-1", messageId: 1, type: "user", message: "fix bug", timestamp: todayTs2 },
      { sessionId: "sess-old", messageId: 0, type: "user", message: "old", timestamp: oldTs },
    ]),
  );

  // Chat file duplicates sess-1:0 and adds a model response with tokens + 1 new turn in sess-2
  fs.writeFileSync(
    path.join(chatsDir, "session-2026-demo.json"),
    JSON.stringify({
      sessionId: "sess-1",
      messages: [
        { type: "user", timestamp: todayTs1, content: "hi" },
        { type: "gemini", timestamp: todayTs1, tokens: { input: 1000, output: 500, total: 1500 } },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(chatsDir, "session-2026-extra.json"),
    JSON.stringify({
      sessionId: "sess-2",
      messages: [
        { type: "user", timestamp: todayTs2, content: "extra turn" },
        { type: "gemini", timestamp: todayTs2, tokens: { total: 800 } },
      ],
    }),
  );

  const stats = readGeminiCliLocalStats({ geminiHome: process.env.GC_GEMINI_HOME, nowMs, force: true });
  assert.equal(stats.available, true);
  assert.equal(stats.calls_today, 3, "2 from logs.json + 1 unique from sess-2 (deduped sess-1:0)");
  assert.equal(stats.calls_7d, 4, "3 today + 1 three days ago");
  assert.equal(stats.tokens_today, 2300);
});

test("probeAiStudioLive performs 0-token models probe & optional Cloud Monitoring without leaking secret", async () => {
  resetEntitlementTelemetryCaches();
  const fakeKey = "AQ.Ab8RN-test-secret-do-not-leak-9999";
  assert.equal(
    decodeKeychainSecret(`go-keyring-base64:${Buffer.from(fakeKey, "utf8").toString("base64")}`),
    fakeKey,
  );
  saveAiStudioApiKey(fakeKey);
  assert.equal(classifyGeminiApiKey(fakeKey).key_type, "auth_key");

  const seenUrls = [];
  const mockFetch = async (url, init) => {
    seenUrls.push(String(url));
    if (String(url).includes("/v1beta/models")) {
      assert.equal(init.headers["x-goog-api-key"], fakeKey);
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: "models/gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }] }),
      };
    }
    if (String(url).includes("monitoring.googleapis.com")) {
      assert.equal(init.headers.Authorization, "Bearer fake-gcloud-token");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          timeSeries: [{ points: [{ value: { int64Value: "42" } }] }],
        }),
      };
    }
    throw new Error(`unexpected URL: ${url}`);
  };

  const res = await probeAiStudioLive({
    force: true,
    fetchImpl: mockFetch,
    gcloudToken: "fake-gcloud-token",
    projectIdOverride: "demo-gcp-proj",
  });
  assert.equal(res.configured, true);
  assert.equal(res.key_valid, true);
  assert.equal(res.model_count, 2);
  assert.equal(res.monitoring_synced, true);
  assert.equal(res.requests_today, 42);
  assert.equal(res.requests_month, 42);
  assert.equal(JSON.stringify(res).includes(fakeKey), false, "raw API key must never appear in probe output");
  assert.ok(seenUrls.some((u) => u.includes("/v1beta/models")));

  clearAiStudioApiKey();
});

test("probeGcpBillingLive reads billing account & budget limit when gcloud OAuth token is available", async () => {
  resetEntitlementTelemetryCaches();
  const mockFetch = async (url) => {
    if (String(url).includes("/v1/billingAccounts") && !String(url).includes("/budgets")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          billingAccounts: [
            { name: "billingAccounts/01AA-22BB-33CC", displayName: "Personal Billing", open: true, currencyCode: "USD" },
          ],
        }),
      };
    }
    if (String(url).includes("/budgets")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          budgets: [
            { displayName: "Monthly Credits", amount: { specifiedAmount: { units: "300", nanos: 0, currencyCode: "USD" } } },
          ],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const res = await probeGcpBillingLive({ force: true, fetchImpl: mockFetch, gcloudToken: "fake-tok" });
  assert.equal(res.ok, true);
  assert.equal(res.billing_account_id, "01AA-22BB-33CC");
  assert.equal(res.billing_account_name, "Personal Billing");
  assert.equal(res.budget_limit_usd, 300);
});

test("entitlement cards honestly distinguish real/estimated/manual vs static reference & support remaining/clear calibration", async () => {
  resetQuotaCache();
  // Ensure clean state
  updateManualEntitlementUsage({ key: "flow_credits", clear: true, period: "month" });
  updateManualEntitlementUsage({ key: "colab_cu", clear: true, period: "month" });
  updateFleetQuotaConfig({ ai_studio_monthly_usd: 50, ai_studio_used_usd: 12.5, paid_api_monthly_usd: 100, paid_api_external_used_usd: 25 });

  const q1 = await getCooperationQuota({ force: false });
  const balanceCards = q1.entitlements.filter((e) => e.has_visible_balance === true);
  const otherBenefits = q1.entitlements.filter((e) => e.has_visible_balance === false);
  const flow1 = q1.entitlements.find((e) => e.key === "flow_credits");
  const colab1 = q1.entitlements.find((e) => e.key === "colab_cu");
  const storage1 = q1.entitlements.find((e) => e.key === "google_one_storage");
  const cli1 = q1.entitlements.find((e) => e.key === "gemini_cli");
  const ai1 = q1.entitlements.find((e) => e.key === "ai_studio_daily");

  assert.deepEqual(
    balanceCards.map((e) => e.key),
    ["ai_studio_daily", "flow_credits", "colab_cu", "google_one_storage"],
    "only the 4 official balance-visible items should render as standalone balance cards",
  );
  assert.ok(otherBenefits.length >= 6, "other non-balance benefits should include YouTube Premium");
  assert.ok(otherBenefits.some((e) => e.key === "youtube_premium"), "YouTube Premium must be in other benefits");
  assert.equal(q1.benefits_more_url, "https://one.google.com/benefits?g1_landing_page=2");
  assert.equal(colab1.cap, 200);
  assert.equal(storage1.cap, 5120);
  assert.equal(flow1.data_mode, "reference");
  assert.equal(flow1.trackable, true);
  assert.match(flow1.primary, /套餐参考/);
  assert.doesNotMatch(flow1.reset, /本月剩余.*清零/, "Flow credits reset on subscription billing date, not calendar month-end");
  assert.doesNotMatch(colab1.reset, /本月剩余.*清零/, "Colab compute units do not reset on calendar month-end");
  assert.doesNotMatch(ai1.reset, /本月剩余.*清零/, "AI Studio credits follow billing cycle, not calendar month-end");
  assert.equal(cli1, undefined, "deprecated personal Code Assist / gemini_cli card must be removed");
  assert.equal(ai1.data_mode, "manual");
  assert.match(ai1.primary, /\$37\.50/);
  assert.equal(q1.gcp_credits.budget_usd, 100);

  // Calibrate Flow credits by entering remaining=750 directly + custom subscription reset time
  updateManualEntitlementUsage({ key: "flow_credits", remaining: 750, cap: 1000, reset_text: "重置时间：12月27日 00:16", period: "month" });
  const q2 = await getCooperationQuota({ force: false });
  const flow2 = q2.entitlements.find((e) => e.key === "flow_credits");
  assert.equal(flow2.data_mode, "manual");
  assert.equal(flow2.remaining, 750);
  assert.equal(flow2.used, 250);
  assert.equal(flow2.pct, 75);
  assert.equal(flow2.reset, "重置时间：12月27日 00:16");
  assert.match(flow2.primary, /剩余 750 \/ 1,000 积分/);

  // Clear calibration reverts cleanly to reference
  updateManualEntitlementUsage({ key: "flow_credits", clear: true, period: "month" });
  const q3 = await getCooperationQuota({ force: false });
  const flow3 = q3.entitlements.find((e) => e.key === "flow_credits");
  assert.equal(flow3.data_mode, "reference");
  assert.equal(flow3.pct, null);

  // Verify dynamic tier detection without hardcoding Pro when telemetry has no tier
  const emptySnap = formatQuotaSnapshot({ account: { email: "unlinked-test@example.com", tier: "" }, pools: [] }, "none");
  assert.equal(emptySnap.account.tier_code, "unknown");
  assert.equal(emptySnap.account.tier, "未识别方案");
  assert.equal(emptySnap.account.tier_detected, false);

  const freeSnap = formatQuotaSnapshot({ account: { email: "free-user@example.com", tier: "Google AI Free" }, pools: [] }, "native");
  assert.equal(freeSnap.account.tier_code, "free");
  assert.equal(freeSnap.account.tier, "Google AI Free");
  assert.equal(freeSnap.account.tier_detected, true);
  assert.equal(freeSnap.entitlements.find((e) => e.key === "google_one_storage").cap, 15);

  const ultraSnap = formatQuotaSnapshot({ account: { email: "ultra-user@example.com", tier: "Google AI Ultra" }, pools: [] }, "native");
  assert.equal(ultraSnap.account.tier_code, "ultra");
  assert.equal(ultraSnap.account.tier, "Google AI Ultra");
  assert.equal(ultraSnap.entitlements.find((e) => e.key === "flow_credits").cap, 25000);
  assert.equal(ultraSnap.entitlements.find((e) => e.key === "colab_cu").cap, 400);

  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});
