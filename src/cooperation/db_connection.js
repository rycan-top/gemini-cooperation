// Database path and connection metadata helpers (PR-D1).
// Keeps schema and singleton semantics in db.js while isolating path resolution.

import { homeDir } from "../platform.js";
import os from "node:os";
import path from "node:path";

export const COOPERATION_DEFAULT_DB_DIR = path.join(homeDir(), ".gemini-cooperation");
export const COOPERATION_DEFAULT_EXPORT_DIR = path.join(homeDir(), "Documents", "GeminiExports");

export function resolveCooperationDbPath(env = process.env) {
  const custom = String(env?.GEMINI_COOPERATION_DB_PATH || "").trim();
  return custom || path.join(COOPERATION_DEFAULT_DB_DIR, "data.db");
}
