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

const CHANNEL_DEFS = [
  {
    channel: "agy",
    label: "Antigravity 额度池",
    hint: "确认 Antigravity 已登录并运行，然后点「立即刷新」；仍过期可运行 npm run doctor 排查。",
    pick: (q) => (q.available === false ? "" : (q.fetched_at || q.account?.snapshot_at || "")),
    include: () => true,
  },
  {
    channel: "gemini_app",
    label: "Gemini App 官方用量",
    hint: "打开 Gemini.app 用量窗（或保持 Chrome 扩展在线）等待无感同步；仍过期可运行 npm run doctor 排查。",
    pick: (q) => q.gemini_app?.official_synced_at || "",
    include: (q) => Boolean(q.gemini_app),
  },
  {
    channel: "deepseek",
    label: "DeepSeek 余额",
    hint: "检查 DeepSeek API Key 是否有效并点「刷新余额」；仍过期可运行 npm run doctor 排查。",
    pick: (q) => q.deepseek?.fetched_at || "",
    include: (q) => Boolean(q.deepseek?.configured || q.deepseek?.fetched_at),
  },
];

/**
 * Per-channel health rows for the quota dashboard: last sync time,
 * fresh/stale/missing status, and a one-click troubleshooting hint.
 * Only reports timestamps already present in the payload.
 */
export function buildQuotaChannelHealth(quotaPayload, nowMs = Date.now()) {
  if (!quotaPayload || typeof quotaPayload !== "object") return [];
  const rows = [];
  for (const def of CHANNEL_DEFS) {
    if (!def.include(quotaPayload)) continue;
    const lastSyncedAt = String(def.pick(quotaPayload) || "");
    const health = evaluateQuotaChannelHealth({
      channel: def.channel,
      lastSyncedAt,
      nowMs,
    });
    rows.push({
      ...health,
      label_text: def.label,
      last_synced_at: lastSyncedAt || null,
      hint: health.stale ? def.hint : "",
      doctor_command: "npm run doctor",
    });
  }
  return rows;
}

/**
 * Attach non-breaking channel health metadata to a quota payload.
 * @param {Record<string, any> | null | undefined} quotaPayload
 * @param {number} [nowMs]
 */
export function attachQuotaHealth(quotaPayload, nowMs = Date.now()) {
  if (!quotaPayload || typeof quotaPayload !== "object") return quotaPayload;
  const syncedAt = quotaPayload.fetched_at
    || quotaPayload.snapshot_at
    || quotaPayload.synced_at
    || quotaPayload.updated_at
    || quotaPayload.account?.snapshot_at
    || "";
  const health = evaluateQuotaChannelHealth({
    channel: quotaPayload.source || "quota",
    lastSyncedAt: syncedAt,
    nowMs,
  });
  const channels = buildQuotaChannelHealth(quotaPayload, nowMs);
  return {
    ...quotaPayload,
    health,
    health_channels: channels,
    quota_health: { ...health, channels, stale_after_ms: DEFAULT_QUOTA_STALE_MS },
  };
}
