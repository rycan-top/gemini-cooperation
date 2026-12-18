// Shared helpers for cooperation DB repositories (extracted from db.js).

export function parseDbJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeDbTags(tags) {
  const arr = Array.isArray(tags) ? tags : [];
  return [...new Set(arr.map((t) => String(t || "").trim()).filter(Boolean))];
}

/**
 * Create a lightweight repository wrapper over a node:sqlite DatabaseSync handle
 * so domain modules can be extracted incrementally without altering schema or SQL semantics.
 */
export function createDbRepository(db, tableName, primaryKey = "id") {
  if (!db) throw new Error("db handle is required");
  if (!tableName) throw new Error("tableName is required");
  return {
    tableName,
    primaryKey,
    count() {
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`).get();
      return Number(row?.cnt || 0);
    },
    getById(id) {
      return db.prepare(`SELECT * FROM ${tableName} WHERE ${primaryKey} = ?`).get(id) || null;
    },
  };
}
