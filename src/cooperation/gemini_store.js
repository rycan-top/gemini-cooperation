import { homeDir, expandTilde } from "../platform.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const APPLE_EPOCH_OFFSET_SEC = 978307200; // 2001-01-01T00:00:00Z

export function makeSessionKeyFromTitle(title) {
  const clean = String(title || "").trim();
  if (!clean) return "sess_default";
  const bytes = Buffer.from(clean, "utf8");
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `sess_${hash.toString(16).padStart(8, "0")}`;
}

export function locateGeminiChatStore() {
  if (process.env.GEMINI_APP_CHAT_STORE_PATH) {
    const p = path.resolve(expandTilde(process.env.GEMINI_APP_CHAT_STORE_PATH));
    return fs.existsSync(p) ? p : null;
  }
  if (process.platform !== "darwin") return null; // Gemini.app cache is macOS-only
  const base = path.join(homeDir(), "Library", "Caches", "com.google.GeminiMacOS", "Gemini");
  if (!fs.existsSync(base)) return null;
  try {
    const entries = fs.readdirSync(base, { withFileTypes: true });
    let bestPath = null;
    let bestMtime = 0;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const candidate = path.join(base, ent.name, "ChatInfo2.store");
      if (!fs.existsSync(candidate)) continue;
      const wal = `${candidate}-wal`;
      const stat = fs.existsSync(wal) ? fs.statSync(wal) : fs.statSync(candidate);
      if (stat.mtimeMs >= bestMtime) {
        bestMtime = stat.mtimeMs;
        bestPath = candidate;
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

/**
 * Read non-sensitive plaintext conversation metadata (IDs, timestamps, message counts)
 * from Gemini.app's local CoreData/SwiftData cache store in strict read-only mode.
 * Never touches encrypted proto blobs or auth files.
 */
export function readGeminiLocalSessions({ limit = 40, includeEmpty = false } = {}) {
  const storePath = locateGeminiChatStore();
  if (!storePath) {
    return {
      available: false,
      store_path: null,
      sessions: [],
      ...(process.platform !== "darwin"
        ? { unsupported: true, code: "UNSUPPORTED_PLATFORM", feature: "gemini-native-app-sessions", platform: process.platform }
        : {}),
    };
  }
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 40));
  let db = null;
  try {
    db = new DatabaseSync(storePath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT
           c.Z_PK AS pk,
           c.ZLASTUPDATEDTIME AS last_updated_apple,
           c.ZCHATUUID AS chat_uuid,
           c.ZROBINCONVERSATIONID AS robin_id,
           (SELECT COUNT(*) FROM ZCHATMESSAGESTOREDMODEL m WHERE m.ZCHATUUID = c.ZCHATUUID) AS msg_count,
           (SELECT MAX(m.ZCREATEDTIME) FROM ZCHATMESSAGESTOREDMODEL m WHERE m.ZCHATUUID = c.ZCHATUUID AND m.ZISUSERTURN = 0) AS last_reply_apple,
           (SELECT MAX(m.ZCREATEDTIME) FROM ZCHATMESSAGESTOREDMODEL m WHERE m.ZCHATUUID = c.ZCHATUUID) AS last_msg_apple
         FROM ZCHATINFOSTOREDMODEL c
         ORDER BY MAX(COALESCE(last_reply_apple, 0), COALESCE(last_msg_apple, 0), COALESCE(c.ZLASTUPDATEDTIME, 0)) DESC
         LIMIT ?`,
      )
      .all(safeLimit);

    const sessions = [];
    for (const r of rows) {
      const chatUuid = String(r.chat_uuid || "").trim();
      const robinId = String(r.robin_id || "").trim();
      const msgCount = Number(r.msg_count || 0);
      const convId = robinId || chatUuid;
      if (!convId) continue;
      if (!includeEmpty && !robinId && msgCount === 0) continue;
      const toMs = (appleSec) =>
        appleSec !== null && appleSec !== undefined && Number.isFinite(Number(appleSec)) && Number(appleSec) > 0
          ? Math.round((Number(appleSec) + APPLE_EPOCH_OFFSET_SEC) * 1000)
          : 0;
      const rawUpdatedMs = toMs(r.last_updated_apple);
      const lastReplyMs = toMs(r.last_reply_apple);
      const lastMsgMs = toMs(r.last_msg_apple);
      const effectiveMs = Math.max(lastReplyMs, lastMsgMs, rawUpdatedMs);
      sessions.push({
        chat_uuid: chatUuid,
        robin_id: robinId,
        conv_id: convId,
        has_cloud_id: Boolean(robinId),
        msg_count: msgCount,
        last_reply_ms: lastReplyMs,
        last_reply_at: lastReplyMs > 0 ? new Date(lastReplyMs).toISOString() : "",
        updated_ms: effectiveMs,
        updated_at: effectiveMs > 0 ? new Date(effectiveMs).toISOString() : "",
      });
    }
    return { available: true, store_path: storePath, sessions };
  } catch (err) {
    return { available: false, store_path: storePath, sessions: [], error: String(err?.message || err) };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

export function findMostRecentlyActiveGeminiConv({ maxAgeMs = 180000 } = {}) {
  const res = readGeminiLocalSessions({ limit: 10, includeEmpty: false });
  if (!res.available || !res.sessions.length) return null;
  const now = Date.now();
  const top = res.sessions[0];
  if (maxAgeMs > 0 && top.updated_ms > 0 && now - top.updated_ms > maxAgeMs) {
    return null;
  }
  return top;
}

/**
 * Read real local prompt/message turn counts from Gemini.app's ChatInfo2.store (read-only).
 * Never touches encrypted proto blobs or auth files.
 */
export function readGeminiAppUsageStats() {
  const storePath = locateGeminiChatStore();
  if (!storePath) {
    return {
      available: false,
      turns_5h: 0,
      turns_today: 0,
      turns_24h: 0,
      turns_7d: 0,
      turns_30d: 0,
      total_turns: 0,
      total_messages: 0,
      active_convs_7d: 0,
      last_turn_at: "",
    };
  }
  let db = null;
  try {
    db = new DatabaseSync(storePath, { readOnly: true });
    const nowSec = Date.now() / 1000;
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const cut5h = nowSec - 5 * 3600 - APPLE_EPOCH_OFFSET_SEC;
    const cutToday = startOfToday.getTime() / 1000 - APPLE_EPOCH_OFFSET_SEC;
    const cut24h = nowSec - 24 * 3600 - APPLE_EPOCH_OFFSET_SEC;
    const cut7d = nowSec - 7 * 86400 - APPLE_EPOCH_OFFSET_SEC;
    const cut30d = nowSec - 30 * 86400 - APPLE_EPOCH_OFFSET_SEC;

    const countSince = (cut) =>
      Number(
        db
          .prepare("SELECT COUNT(*) AS c FROM ZCHATMESSAGESTOREDMODEL WHERE ZISUSERTURN = 1 AND ZCREATEDTIME >= ?")
          .get(cut)?.c || 0,
      );
    const totalTurns = Number(
      db.prepare("SELECT COUNT(*) AS c FROM ZCHATMESSAGESTOREDMODEL WHERE ZISUSERTURN = 1").get()?.c || 0,
    );
    const totalMessages = Number(
      db.prepare("SELECT COUNT(*) AS c FROM ZCHATMESSAGESTOREDMODEL").get()?.c || 0,
    );
    const activeConvs7d = Number(
      db
        .prepare("SELECT COUNT(DISTINCT ZCHATUUID) AS c FROM ZCHATMESSAGESTOREDMODEL WHERE ZISUSERTURN = 1 AND ZCREATEDTIME >= ?")
        .get(cut7d)?.c || 0,
    );
    const lastRow = db
      .prepare("SELECT MAX(ZCREATEDTIME) AS m FROM ZCHATMESSAGESTOREDMODEL WHERE ZISUSERTURN = 1")
      .get();
    const lastMs = Number.isFinite(Number(lastRow?.m)) && Number(lastRow?.m) > 0
      ? Math.round((Number(lastRow.m) + APPLE_EPOCH_OFFSET_SEC) * 1000)
      : 0;

    return {
      available: true,
      turns_5h: countSince(cut5h),
      turns_today: countSince(cutToday),
      turns_24h: countSince(cut24h),
      turns_7d: countSince(cut7d),
      turns_30d: countSince(cut30d),
      total_turns: totalTurns,
      total_messages: totalMessages,
      active_convs_7d: activeConvs7d,
      last_turn_at: lastMs > 0 ? new Date(lastMs).toISOString() : "",
    };
  } catch (err) {
    return {
      available: false,
      turns_5h: 0,
      turns_today: 0,
      turns_24h: 0,
      turns_7d: 0,
      turns_30d: 0,
      total_turns: 0,
      total_messages: 0,
      active_convs_7d: 0,
      last_turn_at: "",
      error: String(err?.message || err),
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}
