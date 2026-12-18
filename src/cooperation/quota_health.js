// Explicit quota channel health & staleness evaluation (P2-3).

export const DEFAULT_QUOTA_STALE_MS = 15 * 60 * 1000;

/**
 * @typedef {'fresh' | 'stale' | 'missing' | 'unknown'} QuotaHealthStatus
 */

/**
 * Evaluate whether a quota snapshot/channel is fresh, stale, or missing.
 * Never mutates or fabricates quota figures; only attaches explicit status metadata.
 * @param {{ channel?: string, lastSyncedAt?: string, staleAfterMs?: number, nowMs?: number }} [options]
 * @returns {{ channel: string, status: QuotaHealthStatus, stale: boolean, age_ms: number | null, label: string }}
 */
export function evaluateQuotaChannelHealth(
  { channel = "unknown", lastSyncedAt = "", staleAfterMs = DEFAULT_QUOTA_STALE_MS, nowMs = Date.now() } = {},
) {
  const raw = String(lastSyncedAt || "").trim();
  if (!raw) {
    return {
      channel,
      status: "missing",
      stale: true,
      age_ms: null,
      label: "尚未同步",
    };
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    return {
      channel,
      status: "unknown",
      stale: true,
      age_ms: null,
      label: "时间未知",
    };
  }
  const ageMs = Math.max(0, nowMs - parsed);
  const stale = ageMs > Math.max(1000, Number(staleAfterMs) || DEFAULT_QUOTA_STALE_MS);
  return {
    channel,
    status: stale ? "stale" : "fresh",
    stale,
    age_ms: ageMs,
    label: stale ? "数据可能已过期" : "已同步",
  };
}

/**
 * Attach non-breaking channel health metadata to a quota payload.
 * @param {Record<string, any> | null | undefined} quotaPayload
 * @param {number} [nowMs]
 */
export function attachQuotaHealth(quotaPayload, nowMs = Date.now()) {
  if (!quotaPayload || typeof quotaPayload !== "object") return quotaPayload;
  const syncedAt = quotaPayload.snapshot_at || quotaPayload.synced_at || quotaPayload.updated_at || "";
  const health = evaluateQuotaChannelHealth({
    channel: quotaPayload.source || "quota",
    lastSyncedAt: syncedAt,
    nowMs,
  });
  return { ...quotaPayload, health };
}
