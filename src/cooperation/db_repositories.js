// Incremental repository extraction helpers for cooperation SQLite tables (P1-3).
// Re-exports shared primitives and provides domain-scoped table factories
// so callers can migrate incrementally without altering DB schema or SQL semantics.

export { createDbRepository, normalizeDbTags, parseDbJsonArray } from "./db_shared.js";

export function createPromptsRepository(db) {
  return {
    table: "prompts",
    count() {
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM prompts").get();
      return Number(row?.cnt || 0);
    },
  };
}

export function createQueueRepository(db) {
  return {
    table: "cooperation_queue",
    countByStatus(status = "") {
      if (!status) {
        const row = db.prepare("SELECT COUNT(*) AS cnt FROM cooperation_queue").get();
        return Number(row?.cnt || 0);
      }
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM cooperation_queue WHERE status = ?").get(status);
      return Number(row?.cnt || 0);
    },
  };
}
