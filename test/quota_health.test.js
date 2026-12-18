import assert from "node:assert/strict";
import test from "node:test";
import { evaluateQuotaChannelHealth } from "../src/cooperation/quota_health.js";

test("quota channel health: missing, fresh, stale, invalid timestamp", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z");

  const missing = evaluateQuotaChannelHealth({ channel: "extension", lastSyncedAt: "", nowMs: now });
  assert.equal(missing.stale, true);
  assert.equal(missing.status, "missing");

  const fresh = evaluateQuotaChannelHealth({
    channel: "extension",
    lastSyncedAt: "2026-12-18T11:55:00.000Z",
    staleAfterMs: 15 * 60 * 1000,
    nowMs: now,
  });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.age_ms, 5 * 60 * 1000);

  const stale = evaluateQuotaChannelHealth({
    channel: "client",
    lastSyncedAt: "2026-12-18T11:30:00.000Z",
    staleAfterMs: 15 * 60 * 1000,
    nowMs: now,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.status, "stale");
  assert.equal(stale.label, "数据可能已过期");

  const invalid = evaluateQuotaChannelHealth({ channel: "deepseek", lastSyncedAt: "not-a-date", nowMs: now });
  assert.equal(invalid.stale, true);
  assert.equal(invalid.status, "unknown");
});
