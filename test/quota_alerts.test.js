import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import {
  evaluateQuotaAlerts,
  extractQuotaReadings,
  normalizeQuotaAlertConfig,
  processQuotaAlerts,
} from "../src/cooperation/quota_alerts.js";
import { attachQuotaHealth, buildQuotaChannelHealth } from "../src/cooperation/quota_health.js";
import { buildNotifyCommand, isPortListening, notify } from "../src/platform.js";

const reading = (pct, id = "agy_gemini_weekly:5h") => ({
  id,
  pool: "agy_gemini_weekly",
  window: "5h",
  title: "Gemini 池",
  window_label: "5h 窗口",
  pct,
  reset: "",
});

function runSequence(pcts, { config = {}, startMs = 1_000_000, stepMs = 60_000 } = {}) {
  let state = null;
  const all = [];
  pcts.forEach((pct, i) => {
    const res = evaluateQuotaAlerts({
      readings: [reading(pct)],
      config,
      state,
      nowMs: startMs + i * stepMs,
    });
    state = res.state;
    all.push(...res.notifications);
  });
  return { notifications: all, state };
}

test("quota alerts: defaults are enabled with single 20% threshold and support per-pool overrides", () => {
  const cfg = normalizeQuotaAlertConfig({});
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.thresholds_pct, [20]);
  assert.equal(cfg.threshold_pct, 20);
  assert.deepEqual(cfg.pool_thresholds_pct, {});
  assert.deepEqual(cfg.selected_pools, []);
  // single threshold stays single
  assert.deepEqual(normalizeQuotaAlertConfig({ threshold_pct: 30 }).thresholds_pct, [30]);
  // per-pool overrides normalized and clamped
  const perPool = normalizeQuotaAlertConfig({
    pool_thresholds_pct: { agy_gemini_weekly: 25, agy_claude_5h: 15, gemini_app: 30 },
  });
  assert.deepEqual(perPool.pool_thresholds_pct, {
    agy_gemini_weekly: 25,
    agy_claude_5h: 15,
    gemini_app: 30,
  });
});

test("quota alerts: per-pool thresholds evaluate independently", () => {
  const res = evaluateQuotaAlerts({
    readings: [
      { ...reading(22, "agy_gemini_weekly:5h"), pool: "agy_gemini_weekly" },
      { ...reading(22, "agy_claude_5h:5h"), pool: "agy_claude_5h" },
      { ...reading(28, "gemini_app:5h"), pool: "gemini_app" },
    ],
    config: {
      pool_thresholds_pct: {
        agy_gemini_weekly: 25,
        agy_claude_5h: 15,
        gemini_app: 30,
      },
    },
    state: null,
    nowMs: 0,
  });
  assert.deepEqual(res.notifications.map((n) => [n.pool, n.threshold_pct]), [
    ["agy_gemini_weekly", 25],
    ["gemini_app", 30],
  ]);
});

test("quota alerts: crossing each explicit tier fires once, no repeats while low", () => {
  const { notifications } = runSequence([50, 19, 18, 15, 9, 8, 5], {
    config: { thresholds_pct: [20, 10] },
  });
  assert.equal(notifications.length, 2);
  assert.equal(notifications[0].threshold_pct, 20);
  assert.equal(notifications[1].threshold_pct, 10);
});

test("quota alerts: jumping past both explicit tiers fires one most-severe alert", () => {
  const { notifications } = runSequence([60, 4, 3], {
    config: { thresholds_pct: [20, 10] },
  });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].threshold_pct, 10);
});

test("quota alerts: recovery past threshold+hysteresis re-arms", () => {
  // 19 fires 20-tier; 23 is within hysteresis (20+5) so no re-arm;
  // back to 19 must not refire. 26 re-arms; 19 fires again
  // (cooldown disabled here to isolate hysteresis behaviour).
  const { notifications } = runSequence([19, 23, 19, 26, 19], {
    config: { cooldown_ms: 0 },
  });
  assert.equal(notifications.length, 2);
  assert.ok(notifications.every((n) => n.threshold_pct === 20));
});

test("quota alerts: cooldown suppresses re-alert but escalation passes", () => {
  const cfg = { cooldown_ms: 30 * 60_000, thresholds_pct: [20, 10] };
  let state = null;
  const step = (pct, nowMs) => {
    const res = evaluateQuotaAlerts({ readings: [reading(pct)], config: cfg, state, nowMs });
    state = res.state;
    return res.notifications;
  };
  assert.equal(step(19, 0).length, 1); // 20-tier fires
  assert.equal(step(90, 60_000).length, 0); // recovered + re-armed
  assert.equal(step(19, 120_000).length, 0); // inside cooldown -> suppressed
  const escalated = step(9, 180_000); // lower tier escalates through cooldown
  assert.equal(escalated.length, 1);
  assert.equal(escalated[0].threshold_pct, 10);
});

test("quota alerts: suppressed alert fires after cooldown expires if still low", () => {
  const cfg = { cooldown_ms: 10 * 60_000 };
  let state = null;
  const step = (pct, nowMs) => {
    const res = evaluateQuotaAlerts({ readings: [reading(pct)], config: cfg, state, nowMs });
    state = res.state;
    return res.notifications;
  };
  assert.equal(step(19, 0).length, 1);
  assert.equal(step(90, 60_000).length, 0);
  assert.equal(step(19, 120_000).length, 0); // cooldown
  assert.equal(step(19, 11 * 60_000).length, 1); // cooldown over, still low
});

test("quota alerts: disabled switch never fires and does not consume tiers", () => {
  const off = evaluateQuotaAlerts({
    readings: [reading(5)],
    config: { enabled: false },
    state: null,
    nowMs: 0,
  });
  assert.equal(off.notifications.length, 0);
  assert.equal(off.changed, false);
  // re-enabling while still low alerts immediately
  const on = evaluateQuotaAlerts({
    readings: [reading(5)],
    config: { enabled: true },
    state: off.state,
    nowMs: 1000,
  });
  assert.equal(on.notifications.length, 1);
});

test("quota alerts: selected pools and window mode filter readings", () => {
  const res = evaluateQuotaAlerts({
    readings: [reading(5), { ...reading(5, "other:weekly"), pool: "other", window: "weekly" }],
    config: { selected_pools: ["other"], window_mode: "weekly" },
    state: null,
    nowMs: 0,
  });
  assert.equal(res.notifications.length, 1);
  assert.equal(res.notifications[0].pool, "other");
});

test("quota alerts: extract readings from quota snapshot shape", () => {
  const readings = extractQuotaReadings({
    agy_pools: [{
      pool: "agy_gemini_weekly",
      title: "Gemini 池",
      windows: [
        { kind: "5h", label: "5h", pct: 18 },
        { kind: "weekly", label: "周", pct: null },
      ],
    }],
    gemini_app: {
      official_synced: true,
      current_remaining_pct: 8,
      weekly_remaining_pct: 55,
    },
  });
  assert.deepEqual(readings.map((r) => r.id), [
    "agy_gemini_weekly:5h",
    "gemini_app:5h",
    "gemini_app:weekly",
  ]);
});

test("quota alerts: process persists state and delivers via injected notify", async () => {
  const store = new Map();
  const delivered = [];
  const snapshot = {
    agy_pools: [{
      pool: "agy_claude_5h",
      title: "Claude 池",
      windows: [{ kind: "5h", label: "5h", pct: 12 }],
    }],
  };
  const opts = {
    config: {},
    getSettingFn: (k, fb) => store.get(k) ?? fb,
    setSettingFn: (k, v) => store.set(k, v),
    notifyFn: async (title, body) => {
      delivered.push({ title, body });
      return { ok: true, channel: "mock" };
    },
    nowMs: 5000,
  };
  const first = await processQuotaAlerts(snapshot, opts);
  assert.equal(first.notifications.length, 1);
  assert.equal(delivered.length, 1);
  assert.ok(store.size > 0, "state persisted");
  // second poll with same snapshot: no duplicate push
  const second = await processQuotaAlerts(snapshot, { ...opts, nowMs: 6000 });
  assert.equal(second.notifications.length, 0);
  assert.equal(delivered.length, 1);
});

test("platform notify: command building per OS and failure degradation", async () => {
  const mac = buildNotifyCommand('a "quoted" title', "body", { platform: "darwin" });
  assert.equal(mac.channel, "macos-osascript");
  assert.match(mac.args[1], /display notification/);
  assert.match(mac.args[1], /\\"/);

  const win = buildNotifyCommand("t", "b", { platform: "win32" });
  assert.equal(win.channel, "windows-toast");
  assert.equal(win.file, "powershell.exe");
  assert.match(win.args.at(-1), /ToastNotificationManager/);

  const linux = buildNotifyCommand("t", "b", { platform: "linux" });
  assert.deepEqual(linux.args, ["t", "b"]);

  const calls = [];
  const ok = await notify("t", "b", {
    platform: "linux",
    execFileFn: async (file, args) => calls.push([file, args]),
    logger: { warn() {} },
  });
  assert.equal(ok.ok, true);
  assert.equal(calls[0][0], "notify-send");

  const failed = await notify("t", "b", {
    platform: "linux",
    execFileFn: async () => { throw new Error("no notify-send"); },
    logger: { warn() {} },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.channel, "log");
});

test("platform isPortListening: detects listening and released ports", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  assert.equal(await isPortListening(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await isPortListening(port), false);
});

test("quota health: per-channel rows flag stale with doctor hint", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z");
  const payload = {
    source: "embedded_fleet_cli",
    fetched_at: "2026-12-18T11:58:00.000Z",
    gemini_app: { official_synced_at: "2026-12-18T11:00:00.000Z" },
    deepseek: { configured: true, fetched_at: "" },
  };
  const channels = buildQuotaChannelHealth(payload, now);
  const byId = Object.fromEntries(channels.map((c) => [c.channel, c]));
  assert.equal(byId.agy.status, "fresh");
  assert.equal(byId.gemini_app.status, "stale");
  assert.equal(byId.gemini_app.label, "数据可能已过期");
  assert.match(byId.gemini_app.hint, /doctor/);
  assert.equal(byId.deepseek.status, "missing");

  const attached = attachQuotaHealth(payload, now);
  assert.equal(attached.health.status, "fresh");
  assert.equal(attached.health_channels.length, 3);
});
