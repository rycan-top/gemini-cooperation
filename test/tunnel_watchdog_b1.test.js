import assert from "node:assert/strict";
import {
  DEFAULT_PUBLIC_PROBE_INTERVAL_MS,
  NGROK_QUOTA_EXHAUSTED_MSG,
  buildHealthLayers,
  buildNgrokUsageSummary,
  classifyNgrokError,
  mergeNgrokUsageSamples,
  runTunnelWatchdogTick,
} from "../src/tunnel.js";

// 1. 24-hour simulation: 2,880 ticks at 30s intervals must only hit public URL ~24 times (<= 24-25), NOT 2,880!
{
  const wdState = {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
    lastPublicProbeAtMs: 0,
    pendingPublicVerify: false,
    publicProbeCount: 0,
  };
  let publicCalls = 0;
  let localCalls = 0;
  let procCalls = 0;
  const startMs = Date.UTC(2026, 11, 26, 0, 0, 0);
  const ticks = 24 * 60 * 2; // 2880 ticks (every 30s for 24h)
  for (let i = 0; i < ticks; i += 1) {
    const res = await runTunnelWatchdogTick({
      alreadyServingMcpPort: false,
      publicProbeIntervalMs: DEFAULT_PUBLIC_PROBE_INTERVAL_MS,
      state: wdState,
      nowMs: startMs + i * 30_000,
      loadStateFn: () => ({ active_provider: "ngrok", ngrok_domain: "demo.ngrok-free.dev", user_disabled: false }),
      probeLocalFn: async () => { localCalls += 1; return { healthy: true }; },
      probeTunnelProcessFn: async () => { procCalls += 1; return { running: true, api_online: true }; },
      probePublicHealthFn: async () => { publicCalls += 1; return { ok: true, status: 200 }; },
      healTunnelFn: async () => ({ ok: true }),
    });
    if (i > 0 && res.publicProbeSkipped) {
      assert.equal(res.action, "healthy_local");
    }
  }
  assert.equal(localCalls, ticks, "local health should be checked on every 30s tick");
  assert.equal(procCalls, ticks, "local tunnel process should be checked on every 30s tick");
  assert.equal(publicCalls, 24, `expected exactly 24 hourly public probes in 24h, got ${publicCalls}`);
}

// 2. Kill tunnel process -> immediate self-heal without burning public requests, then verifies once
{
  const wdState = {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
    lastPublicProbeAtMs: 1000,
    pendingPublicVerify: false,
    publicProbeCount: 1,
  };
  let procAlive = false;
  let healCalls = 0;
  let publicCalls = 0;
  const r1 = await runTunnelWatchdogTick({
    alreadyServingMcpPort: true,
    state: wdState,
    nowMs: 31_000, // Only 30s after last public probe (well under 1 hour!)
    loadStateFn: () => ({ active_provider: "ngrok", ngrok_domain: "demo.ngrok-free.dev", user_disabled: false }),
    probeTunnelProcessFn: async () => ({ running: procAlive }),
    probePublicHealthFn: async () => { publicCalls += 1; return { ok: true, status: 200 }; },
    healTunnelFn: async () => { healCalls += 1; procAlive = true; return { ok: true }; },
  });
  assert.equal(r1.action, "healed", "dead ngrok process should trigger immediate self-heal");
  assert.equal(healCalls, 1);
  assert.equal(publicCalls, 0, "process restart should not waste a public probe beforehand");
  assert.equal(wdState.pendingPublicVerify, true);

  const r2 = await runTunnelWatchdogTick({
    alreadyServingMcpPort: true,
    state: wdState,
    nowMs: 61_000,
    loadStateFn: () => ({ active_provider: "ngrok", ngrok_domain: "demo.ngrok-free.dev", user_disabled: false }),
    probeTunnelProcessFn: async () => ({ running: procAlive }),
    probePublicHealthFn: async () => { publicCalls += 1; return { ok: true, status: 200 }; },
    healTunnelFn: async () => { healCalls += 1; return { ok: true }; },
  });
  assert.equal(r2.action, "healthy");
  assert.equal(publicCalls, 1, "should verify public URL once after heal");
  assert.equal(wdState.pendingPublicVerify, false);
}

// 3. ERR_NGROK_727 / ERR_NGROK_725 attribution & no restart loop
{
  const c727 = classifyNgrokError(403, "ERR_NGROK_727 bandwidth limit exceeded");
  assert.equal(c727?.code, "ngrok_quota_exhausted");
  assert.equal(c727?.ngrok_code, "ERR_NGROK_727");
  assert.equal(c727?.message, NGROK_QUOTA_EXHAUSTED_MSG);

  const c725 = classifyNgrokError(403, "ERR_NGROK_725 requests limit exceeded");
  assert.equal(c725?.code, "ngrok_quota_exhausted");
  assert.equal(c725?.ngrok_code, "ERR_NGROK_725");

  let healCalls = 0;
  let lastUpdate = null;
  const wdState = {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
    lastPublicProbeAtMs: 0,
    pendingPublicVerify: false,
    publicProbeCount: 0,
  };
  const r = await runTunnelWatchdogTick({
    alreadyServingMcpPort: true,
    state: wdState,
    nowMs: 1000,
    loadStateFn: () => ({ active_provider: "ngrok", ngrok_domain: "demo.ngrok-free.dev", user_disabled: false }),
    probeTunnelProcessFn: async () => ({ running: true }),
    probePublicHealthFn: async () => ({
      ok: false,
      status: 403,
      error: NGROK_QUOTA_EXHAUSTED_MSG,
      error_code: "ngrok_quota_exhausted",
      ngrok_error_code: "ERR_NGROK_727",
    }),
    healTunnelFn: async () => { healCalls += 1; return { ok: true }; },
    onUpdate: (snap) => { lastUpdate = snap; },
  });
  assert.equal(r.action, "quota_exhausted");
  assert.equal(r.message, NGROK_QUOTA_EXHAUSTED_MSG);
  assert.equal(healCalls, 0, "must NOT loop-restart ngrok when monthly quota is exhausted");
  assert.equal(lastUpdate?.health_layers?.public_endpoint?.state, "quota_exhausted");
}

// 4. Local MCP down triggers ensureLocalFn + immediate public verify flag
{
  let ensureCalls = 0;
  let publicCalls = 0;
  const wdState = {
    consecutiveFailures: 0,
    lastHealAtMs: 0,
    backoffMs: 15_000,
    healing: false,
    lastPublicProbeAtMs: 1000,
    pendingPublicVerify: false,
    publicProbeCount: 1,
  };
  const r = await runTunnelWatchdogTick({
    alreadyServingMcpPort: false,
    state: wdState,
    nowMs: 31_000,
    loadStateFn: () => ({ active_provider: "ngrok", ngrok_domain: "demo.ngrok-free.dev", user_disabled: false }),
    probeLocalFn: async () => ({ healthy: false, error: "服务未监听" }),
    ensureLocalFn: async () => { ensureCalls += 1; return { started: true }; },
    probeTunnelProcessFn: async () => ({ running: true }),
    probePublicHealthFn: async () => { publicCalls += 1; return { ok: false, status: 502 }; },
    healTunnelFn: async () => ({ ok: true }),
  });
  assert.equal(ensureCalls, 1, "dead local :3847 should trigger ensureLocalFn");
  assert.equal(publicCalls, 1, "local anomaly should trigger public verification");
  assert.equal(r.action, "degraded_wait");
}

// 5. ngrok local usage estimator: dedup by id, estimated flag, 70%/90%/100% thresholds, zero secret leakage
{
  const nowMs = Date.UTC(2026, 11, 26, 10, 0, 0);
  const base = { month: "2026-12", requests: 13_999, outbound_bytes: 0, seen_ids: [] };
  const merged = mergeNgrokUsageSamples(
    base,
    [
      { id: "req_1", request: { headers: { Authorization: "Bearer SECRET" } }, response: { raw_length: 1024 } },
      { id: "req_1", response: { raw_length: 1024 } }, // duplicate id ignored
    ],
    nowMs,
  );
  assert.equal(merged.addedRequests, 1);
  assert.equal(merged.addedBytes, 1024);
  assert.equal(merged.summary.estimated, true);
  assert.equal(merged.summary.level, "warn", "14,000 / 20,000 = 70% should be warn");
  assert.equal(JSON.stringify(merged.store).includes("SECRET"), false, "must never persist headers or secrets");

  const crit = buildNgrokUsageSummary({ month: "2026-12", requests: 18_000, outbound_bytes: 0 }, nowMs);
  assert.equal(crit.level, "critical");

  const done = buildNgrokUsageSummary({ month: "2026-12", requests: 20_000, outbound_bytes: 0 }, nowMs);
  assert.equal(done.level, "exhausted");
  assert.equal(done.quota_exhausted, true);
}

// 6. Three-layer health attribution
{
  const layers = buildHealthLayers(
    { healthy: true, port: 3847, latency_ms: 2 },
    { running: false },
    { provider: "ngrok", label: "ngrok", state: "disconnected", probe_error: "ERR" },
  );
  assert.equal(layers.local_mcp.state, "ok");
  assert.equal(layers.tunnel_process.state, "down");
  assert.equal(layers.public_endpoint.state, "down");

  const quotaLayers = buildHealthLayers(
    { healthy: true, port: 3847, latency_ms: 2 },
    { running: true, api_online: true },
    { provider: "ngrok", label: "ngrok", state: "disconnected", error_code: "ngrok_quota_exhausted" },
  );
  assert.equal(quotaLayers.local_mcp.state, "ok");
  assert.equal(quotaLayers.tunnel_process.state, "ok");
  assert.equal(quotaLayers.public_endpoint.state, "quota_exhausted");
  assert.equal(quotaLayers.public_endpoint.detail, NGROK_QUOTA_EXHAUSTED_MSG);
}

console.log("PASS: tunnel_watchdog_b1.test.js (24h probe cap, kill-process heal, ERR_NGROK_727/725, estimator, 3-layer health)");
