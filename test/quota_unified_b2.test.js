import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  COPY_UNAVAILABLE,
  COPY_UNOFFICIAL_NOTICE,
  MAX_RATE_LIMIT_BACKOFF_MS,
  QuotaAdapterError,
  applyErrorTransition,
  createQuotaEngine,
  defaultQuotaEngine,
  formatLoginExpiredCopy,
  geminiQuotaToUnifiedRecords,
  normalizeQuotaRecord,
  redactSensitiveText,
} from "../src/cooperation/quota_model.js";
import { fetchQuota, parseZhipuPlanQuota, setAccountSecret } from "../src/cooperation/providers.js";
import { evaluateQuotaAlerts, extractProviderQuotaReadings, extractUnifiedQuotaReadings } from "../src/cooperation/quota_alerts.js";
import { evaluateDispatchQuotaPrecheck } from "../src/tools/local_agents.js";
import { handleCooperationRequest } from "../src/cooperation/web.js";

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "gc-b2-unified-"));
const prevProvidersDir = process.env.GC_PROVIDERS_DIR;
const prevDbPath = process.env.GEMINI_COOPERATION_DB_PATH;
process.env.GC_PROVIDERS_DIR = tmpDir;
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpDir, "cooperation.db");
defaultQuotaEngine.clearCache();

try {
  // ===== 1. UNIFIED RECORD NORMALIZATION & IRON RULES =====
  {
    const rec = normalizeQuotaRecord({
      providerId: "workbuddy",
      accountId: "wb-1",
      accountLabel: "alice@example.com",
      region: "cn",
      plan: "Pro",
      source: "unofficial",
      status: "ok",
      windows: [
        { kind: "credits_pool", label: "积分池", remaining: 250, total: 1000, unit: "credits", resetAt: "2027-01-01T00:00:00Z" },
      ],
      packages: [
        { name: "赠送包", remaining: 100, expiresAt: "2026-12-30T00:00:00Z" },
      ],
      updatedAt: "2026-12-26T12:00:00Z",
    });
    assert.equal(rec.providerId, "workbuddy");
    assert.equal(rec.sourceLabel, "非官方通道");
    assert.equal(rec.windows.length, 1);
    assert.equal(rec.windows[0].usedPercent, 75, "allowed presentation conversion from remaining/total");
    assert.equal(rec.windows[0].estimated, false);
    assert.equal(rec.packages.length, 1);

    // Iron rule: unavailable record must never expose numbers or fake 0
    const unavail = normalizeQuotaRecord({
      providerId: "siliconflow",
      source: "unavailable",
      status: "unavailable",
      windows: [{ label: "余额", remaining: 0, total: 100, usedPercent: 100, unit: "cny" }],
    });
    assert.deepEqual(unavail.windows, []);
    assert.equal(unavail.packages, null);
    assert.equal(unavail.statusMessage, COPY_UNAVAILABLE);
    assert.equal(unavail.sourceLabel, "查不到");
  }

  // ===== 2. ERROR STATE MACHINE & LAST-GOOD PRESERVATION =====
  {
    const lastGood = normalizeQuotaRecord({
      providerId: "anthropic",
      accountId: "cl-1",
      accountLabel: "main",
      plan: "Max",
      source: "unofficial",
      status: "ok",
      windows: [{ kind: "window_5h", label: "5 小时", usedPercent: 42, unit: "percent", resetAt: "2026-12-26T18:00:00Z" }],
      updatedAt: "2026-12-26T12:00:00Z",
    });

    const expired = applyErrorTransition(lastGood, "auth_expired", { toolName: "Claude Code" });
    assert.equal(expired.status, "login_expired");
    assert.equal(expired.stale, true);
    assert.equal(expired.windows.length, 1, "auth_expired must retain last-good windows");
    assert.equal(expired.windows[0].usedPercent, 42);
    assert.equal(expired.updatedAt, "2026-12-26T12:00:00Z");
    assert.equal(expired.statusMessage, formatLoginExpiredCopy("Claude Code"));

    const broken = applyErrorTransition(lastGood, "channel_broken");
    assert.equal(broken.status, "channel_invalid");
    assert.equal(broken.stale, true);
    assert.equal(broken.windows.length, 1);

    const net = applyErrorTransition(lastGood, "network");
    assert.equal(net.status, "ok", "network error keeps previous status");
    assert.equal(net.stale, true);
    assert.equal(net.windows.length, 1);

    const disabled = applyErrorTransition(lastGood, "channel_disabled");
    assert.equal(disabled.status, "disabled");
    assert.deepEqual(disabled.windows, [], "disabled channel must clear numbers");
  }

  // ===== 3. ADAPTER SKELETON: THROTTLE, RATE_LIMIT BACKOFF, CLI ALLOWLIST, UNOFFICIAL SWITCH, LOG/CACHE REDACTION =====
  {
    const logged = [];
    let now = 1_700_000_000_000;
    let calls = 0;
    const engine = createQuotaEngine({
      cachePath: path.join(tmpDir, "eng-cache.json"),
      switchesPath: path.join(tmpDir, "eng-switches.json"),
      nowFn: () => now,
      minIntervalMs: 60_000,
      unofficialMinIntervalMs: 90_000,
      logger: {
        info: (m) => logged.push(m),
        warn: (m) => logged.push(m),
        error: (m) => logged.push(m),
      },
    });

    // CLI allowlist check
    engine.registerAdapter({
      id: "deepseek",
      source: "official",
      defaultEnabled: true,
      async usage(ctx) {
        calls += 1;
        // Verify non-allowlisted command is rejected
        await assert.rejects(() => ctx.execCli("rm", ["-rf", "/"]), /allowlist/);
        return {
          plan: "按量",
          windows: [{ kind: "balance", label: "账户余额", remaining: 88.5, total: null, unit: "cny" }],
        };
      },
    });

    const r1 = await engine.runUsage("deepseek", { id: "ds-1", label: "主账号" });
    assert.equal(r1.status, "ok");
    assert.equal(r1.windows[0].remaining, 88.5);
    assert.equal(calls, 1);

    // Within 60s min interval without force -> returns cached record without re-calling adapter
    now += 15_000;
    const r2 = await engine.runUsage("deepseek", { id: "ds-1", label: "主账号" });
    assert.equal(r2.windows[0].remaining, 88.5);
    assert.equal(calls, 1);

    // Unofficial adapter: switch OFF -> zero calls + disabled + never says "实验层"
    let unofficialCalls = 0;
    engine.registerAdapter({
      id: "anthropic",
      source: "unofficial",
      defaultEnabled: true,
      async usage() {
        unofficialCalls += 1;
        throw new QuotaAdapterError("rate_limited", "429 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig sk-ant-supersecret1234567890");
      },
    });

    const switchesView = engine.getChannelSwitchesView();
    assert.equal(switchesView.notice, COPY_UNOFFICIAL_NOTICE);
    assert.equal(JSON.stringify(switchesView).includes("实验层"), false, "UI metadata must never contain 实验层");

    // First call hits rate_limited -> logs redacted + doubles backoff
    const uRate1 = await engine.runUsage("anthropic", { id: "c-1", label: "主账号" });
    assert.equal(uRate1.errorCode, "rate_limited");
    assert.equal(unofficialCalls, 1);
    const th1 = engine.getThrottleState("anthropic");
    assert.ok(th1.backoffMs >= 180_000 && th1.backoffMs <= MAX_RATE_LIMIT_BACKOFF_MS);
    // Secret redaction check on BOTH logs and persisted cache file
    const allLogs = logged.join("\n");
    assert.equal(allLogs.includes("sk-ant-supersecret"), false, "logs must never leak API keys");
    assert.equal(allLogs.includes("eyJhbGciOiJIUzI1NiJ9"), false, "logs must never leak JWTs");
    const rawCache = fs.readFileSync(path.join(tmpDir, "eng-cache.json"), "utf8");
    assert.equal(rawCache.includes("sk-ant-supersecret"), false, "cache file must never leak API keys");
    assert.equal(rawCache.includes("eyJhbGciOiJIUzI1NiJ9"), false, "cache file must never leak JWTs");
    assert.equal(redactSensitiveText("Authorization: Bearer abcdefgh12345678"), "Authorization: Bearer [REDACTED]");

    // Turn switch OFF -> zero calls even after advancing clock
    engine.setChannelEnabled("anthropic", false);
    now += 10_000_000;
    const uOff = await engine.runUsage("anthropic", { id: "c-1", label: "主账号" }, { force: true });
    assert.equal(uOff.status, "disabled");
    assert.equal(uOff.errorCode, "channel_disabled");
    assert.deepEqual(uOff.windows, []);
    assert.equal(unofficialCalls, 1, "disabled unofficial adapter must make zero requests");
  }

  // ===== 4. MIGRATION PARITY & GLM ESTIMATED FLAG =====
  {
    const zDirect = parseZhipuPlanQuota({
      success: true,
      data: { level: "Pro", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 35, nextResetTime: 1893456000000 }] },
    });
    assert.equal(zDirect.windows[0].usedPercent, 35);
    assert.equal(Boolean(zDirect.windows[0].estimated), false, "direct percentage is not estimated");

    const zAbs = parseZhipuPlanQuota({
      success: true,
      data: { level: "Pro", limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, currentValue: 40, usage: 200, nextResetTime: 1893456000000 }] },
    });
    assert.equal(zAbs.windows[0].usedPercent, 20);
    assert.equal(zAbs.windows[0].estimated, true, "GLM absolute-value conversion must be marked estimated=true");

    // Snapshot parity: fetchQuota with unified engine ON vs OFF produces identical balance
    const prov = { id: "deepseek", name: "DeepSeek", adapter: "balance_api", baseUrl: "https://api.deepseek.com" };
    const acct = { id: "ds-parity", label: "主账号", authRef: "keychain:quota:ds-parity" };
    setAccountSecret(acct.authRef, "sk-ds-fake-key-1234567890");
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ balance_infos: [{ total_balance: "42.50", currency: "CNY" }] }),
    });
    const snapUnified = await fetchQuota(prov, acct, mockFetch);
    assert.equal(snapUnified.balance.amount, "42.50");
    assert.equal(snapUnified.unifiedRecord.windows[0].remaining, 42.5);
    assert.equal(snapUnified.unifiedRecord.source, "official");
    assert.equal(snapUnified.unifiedRecord.sourceLabel, "官方");

    // Rollback switch check
    process.env.GC_QUOTA_UNIFIED_ENGINE = "0";
    const snapLegacy = await fetchQuota(prov, acct, mockFetch);
    delete process.env.GC_QUOTA_UNIFIED_ENGINE;
    assert.equal(snapLegacy.balance.amount, "42.50");
    assert.equal(snapLegacy.unifiedRecord, undefined, "GC_QUOTA_UNIFIED_ENGINE=0 must bypass unified engine cleanly");
  }

  // ===== 5. FOUR-SURFACE UNIFICATION: ALERTS + DISPATCH PRE-CHECK + HTTP UNIFIED API =====
  {
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
    const wbRec = normalizeQuotaRecord({
      providerId: "workbuddy",
      accountId: "wb-main",
      accountLabel: "主账号",
      source: "unofficial",
      status: "ok",
      windows: [{ kind: "credits_pool", label: "积分池", remaining: 80, total: 1000, unit: "credits" }],
      packages: [{ name: "赠送包", remaining: 50, expiresAt: "2026-12-29T12:00:00Z" }],
      updatedAt: "2026-12-26T12:00:00Z",
    });
    const readings = extractUnifiedQuotaReadings(wbRec, { providerName: "WorkBuddy", nowMs });
    assert.equal(readings.length, 2, "should extract credits window + expiring sub-package");
    const alertEval = evaluateQuotaAlerts({ readings, config: { enabled: true, threshold_pct: 20 }, nowMs });
    assert.equal(alertEval.notifications.length, 2);
    assert.ok(alertEval.notifications.some((n) => n.unit === "package_expiry"));

    // Unavailable record must produce ZERO alert readings
    const unavailReadings = extractUnifiedQuotaReadings(
      normalizeQuotaRecord({ providerId: "siliconflow", source: "unavailable", status: "unavailable" }),
      { nowMs },
    );
    assert.deepEqual(unavailReadings, []);

    // extractProviderQuotaReadings prefers unifiedRecord
    const fromSnap = extractProviderQuotaReadings(
      { id: "workbuddy", name: "WorkBuddy" },
      { id: "wb-main", label: "主账号" },
      { unifiedRecord: wbRec },
    );
    assert.ok(fromSnap.length >= 1);

    // Surface 2: MCP dispatch pre-check (advisory only, unavailable returns null)
    const mockAgents = [
      { id: "codex", label: "Codex CLI", installed: true, dispatchable: true, quota: { provider: "openai", status: "ok", windows: [{ label: "5 小时", usedPercent: 92, resetAt: "2026-12-26T18:00:00Z" }] } },
      { id: "claude", label: "Claude Code", installed: true, dispatchable: true, quota: { provider: "anthropic", status: "ok", windows: [{ label: "5 小时", usedPercent: 25 }] } },
      { id: "trae", label: "Trae", installed: true, dispatchable: true, quota: { provider: "trae", status: "unavailable", windows: [] } },
    ];
    const warn = evaluateDispatchQuotaPrecheck("codex", mockAgents);
    assert.equal(warn?.level, "low");
    assert.deepEqual(warn?.suggested_alternatives, ["claude", "trae"]);
    assert.equal(evaluateDispatchQuotaPrecheck("claude", mockAgents), null);
    assert.equal(evaluateDispatchQuotaPrecheck("trae", mockAgents), null, "unavailable ledger must not warn or guess");

    // Gemini built-in conversion
    const gemRecs = geminiQuotaToUnifiedRecords({
      active_account_id: "g-1",
      account_email: "alice@gmail.com",
      plan: "Ultra",
      agy_pools: [{ pool: "agy_gemini", title: "Gemini", windows: [{ kind: "5h", label: "5 小时", pct: 80 }] }],
    });
    assert.equal(gemRecs.length, 1);
    assert.equal(gemRecs[0].windows[0].usedPercent, 20);
    assert.equal(gemRecs[0].accountLabel, "al***@gmail.com");

    // Surface 1 & 3 HTTP routes: /api/cooperation/quota/unified & /api/cooperation/quota/channel-switches
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const handled = await handleCooperationRequest(req, res, url.pathname, url);
      if (!handled) { res.writeHead(404); res.end("not found"); }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const uni = await fetch(`http://127.0.0.1:${port}/api/cooperation/quota/unified`).then((r) => r.json());
      assert.equal(uni.ok, true);
      assert.equal(uni.enabled, true);
      assert.ok(uni.records.some((r) => r.providerId === "deepseek" && r.windows[0]?.remaining === 42.5));
      assert.equal(uni.channelSwitches.notice, COPY_UNOFFICIAL_NOTICE);

      const provs = await fetch(`http://127.0.0.1:${port}/api/cooperation/providers`).then((r) => r.json());
      assert.equal(provs.ok, true);
      assert.ok(Array.isArray(provs.unifiedRecords));
      assert.ok(provs.unifiedRecords.some((r) => r.providerId === "deepseek" && r.windows[0]?.remaining === 42.5));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  console.log("PASS: quota_unified_b2.test.js (model, state machine, redaction, throttle, parity, 4-surface unification, rollback)");
} finally {
  defaultQuotaEngine.clearCache();
  if (prevProvidersDir === undefined) delete process.env.GC_PROVIDERS_DIR;
  else process.env.GC_PROVIDERS_DIR = prevProvidersDir;
  if (prevDbPath === undefined) delete process.env.GEMINI_COOPERATION_DB_PATH;
  else process.env.GEMINI_COOPERATION_DB_PATH = prevDbPath;
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
