// FTS5 conversation search index (extracted from db.js, P1-3).
import fs from "node:fs";
import { getDb, isFts5Supported, getConversationById, listConversations } from "./db.js";

export function removeConversationFromFts(convId) {
  const db = getDb();
  try {
    db.prepare("DELETE FROM conv_fts WHERE conv_id = ?").run(convId);
  } catch {
    // non-fatal if existing DB has unavailable virtual table module
  }
}

export function indexConversationContent(convId, overrideBodyText = null) {
  const db = getDb();
  const conv = getConversationById(convId);
  if (!conv) return false;

  let bodyText = overrideBodyText !== null ? String(overrideBodyText) : "";
  if (overrideBodyText === null && conv.export_path && fs.existsSync(conv.export_path)) {
    try {
      const stat = fs.statSync(conv.export_path);
      if (stat.isFile() && stat.size <= 2 * 1024 * 1024) {
        bodyText = fs.readFileSync(conv.export_path, "utf8");
      }
    } catch {
      bodyText = "";
    }
  }

  try {
    db.prepare("DELETE FROM conv_fts WHERE conv_id = ?").run(conv.id);
    db.prepare(
      `INSERT INTO conv_fts (conv_id, title, summary, tags, body_text)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(conv.id, conv.title, conv.summary, conv.tags.join(" "), bodyText);
    return true;
  } catch {
    return false;
  }
}

export function rebuildSearchIndex() {
  const db = getDb();
  try {
    db.prepare("DELETE FROM conv_fts").run();
  } catch {
    return { ok: false, indexed: 0, fts5: isFts5Supported() };
  }
  const convs = listConversations({ limit: 1000 });
  let indexed = 0;
  for (const c of convs) {
    if (indexConversationContent(c.id)) indexed += 1;
  }
  return { ok: true, indexed, fts5: isFts5Supported() };
}

function buildExcerpt(text, query) {
  const src = String(text || "").replace(/\s+/g, " ").trim();
  if (!src) return "";
  const idx = src.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return src.slice(0, 140);
  const start = Math.max(0, idx - 45);
  const end = Math.min(src.length, idx + query.length + 75);
  return (start > 0 ? "…" : "") + src.slice(start, end) + (end < src.length ? "…" : "");
}

export function searchConversationsFullText(query, limit = 50) {
  const db = getDb();
  const q = String(query || "").trim();
  if (!q) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 50, 200));

  const hitMap = new Map();

  // 1. Try FTS5 MATCH (fast token search with snippet, only when FTS5 module is available)
  const ftsTokens = q
    .split(/\s+/)
    .map((t) => t.replace(/"/g, ""))
    .filter(Boolean)
    .map((t) => `"${t}"*`);

  if (isFts5Supported() && ftsTokens.length > 0) {
    try {
      const ftsQuery = ftsTokens.join(" AND ");
      const rows = db
        .prepare(
          `SELECT conv_id, snippet(conv_fts, 4, '[[', ']]', '…', 18) AS body_snippet,
                  snippet(conv_fts, 1, '[[', ']]', '…', 12) AS title_snippet
           FROM conv_fts
           WHERE conv_fts MATCH ?
           ORDER BY bm25(conv_fts)
           LIMIT ?`,
        )
        .all(ftsQuery, cap);
      for (const r of rows) {
        hitMap.set(r.conv_id, r.body_snippet || r.title_snippet || "");
      }
    } catch {
      // Fallback below
    }
  }

  // 2. Substring LIKE fallback on conv_fts (works on both FTS5 and standard table; ensures Chinese / CJK partial phrases always match)
  if (hitMap.size < cap) {
    const likePattern = `%${q}%`;
    try {
      const rows = db
        .prepare(
          `SELECT conv_id, title, summary, body_text
           FROM conv_fts
           WHERE title LIKE ? OR summary LIKE ? OR tags LIKE ? OR body_text LIKE ?
           LIMIT ?`,
        )
        .all(likePattern, likePattern, likePattern, likePattern, cap);
      for (const r of rows) {
        if (!hitMap.has(r.conv_id)) {
          const snippet = buildExcerpt(r.body_text || r.summary || r.title, q);
          hitMap.set(r.conv_id, snippet);
        }
      }
    } catch {
      // Fallback directly to conversations table if conv_fts virtual table cannot be queried
      const rows = db
        .prepare(
          `SELECT id AS conv_id, title, summary
           FROM conversations
           WHERE title LIKE ? OR summary LIKE ? OR tags LIKE ?
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(likePattern, likePattern, likePattern, cap);
      for (const r of rows) {
        if (!hitMap.has(r.conv_id)) {
          hitMap.set(r.conv_id, buildExcerpt(r.summary || r.title, q));
        }
      }
    }
  }

  const results = [];
  for (const [convId, snippet] of hitMap.entries()) {
    const conv = getConversationById(convId);
    if (conv) {
      results.push({ ...conv, match_snippet: snippet });
    }
  }
  return results;
}

// ==================== GOOGLE TAKEOUT OFFICIAL HISTORY IMPORT ====================

export function stripHtml(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

