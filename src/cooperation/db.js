import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { resolveGit } from "../platform.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { makeSessionKeyFromTitle } from "./gemini_store.js";

const execFileAsync = promisify(execFile);

export const cooperationEvents = new EventEmitter();
cooperationEvents.setMaxListeners(50);

const DEFAULT_DB_DIR = path.join(os.homedir(), ".gemini-cooperation");
const DEFAULT_EXPORT_DIR = path.join(os.homedir(), "Documents", "GeminiExports");

let cachedDb = null;
let cachedDbPath = null;
let fts5Supported = false;

export function isFts5Supported() {
  getDb();
  return fts5Supported;
}

export function getCooperationDbPath() {
  return process.env.GEMINI_COOPERATION_DB_PATH || path.join(DEFAULT_DB_DIR, "data.db");
}

export function getDefaultExportDir() {
  if (process.env.GEMINI_COOPERATION_EXPORT_DIR) {
    return path.resolve(process.env.GEMINI_COOPERATION_EXPORT_DIR.replace(/^~(?=\/|$)/, os.homedir()));
  }
  try {
    const custom = getSetting("export_dir", "");
    if (custom) {
      return path.resolve(custom.replace(/^~(?=\/|$)/, os.homedir()));
    }
  } catch {
    // ignore before db init
  }
  return DEFAULT_EXPORT_DIR;
}

export function extractGeminiConvId(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  // Match .../app/<id> or googlegemini://conversation/<id> or .../gem/<gemId>/<id>
  const urlMatch = raw.match(/(?:\/app\/|conversation\/|\/gem\/[^/?#]+\/)([a-zA-Z0-9_-]{4,128})/);
  if (urlMatch) return urlMatch[1];
  return raw;
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function slugify(input, fallbackPrefix = "prompt") {
  const base = String(input || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base || makeId(fallbackPrefix);
}

function parseJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((v) => String(v).trim()).filter(Boolean);
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function normalizeTags(tags) {
  if (!tags) return [];
  const arr = Array.isArray(tags) ? tags : String(tags).split(/[,，]/);
  return [...new Set(arr.map((t) => String(t).trim()).filter(Boolean))];
}

export function getDb() {
  const dbPath = getCooperationDbPath();
  if (cachedDb && cachedDbPath === dbPath) {
    return cachedDb;
  }
  if (cachedDb) {
    try {
      cachedDb.close();
    } catch {
      // ignore
    }
    cachedDb = null;
  }

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS prompts (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '通用',
      tags TEXT NOT NULL DEFAULT '[]',
      usage_count INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      parent_id TEXT,
      color TEXT NOT NULL DEFAULT '#6366f1',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      gemini_conv_id TEXT UNIQUE,
      folder_id TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      is_starred INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      export_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS queue_items (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_prompts_category ON prompts(category);
    CREATE INDEX IF NOT EXISTS idx_prompts_usage ON prompts(usage_count DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_conversations_folder ON conversations(folder_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_starred ON conversations(is_starred DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_queue_order ON queue_items(status ASC, sort_order ASC, created_at ASC);
  `);

  // Initialize conv_fts with automatic fallback when Node's built-in SQLite lacks FTS5 (e.g. Homebrew Node)
  fts5Supported = false;
  const existingFts = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conv_fts'")
    .get();
  if (existingFts && /USING\s+fts5/i.test(String(existingFts.sql || ""))) {
    try {
      db.prepare("SELECT conv_id FROM conv_fts LIMIT 1").get();
      fts5Supported = true;
    } catch {
      fts5Supported = false;
    }
  } else if (existingFts) {
    fts5Supported = false;
  } else {
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS conv_fts USING fts5(
          conv_id UNINDEXED,
          title,
          summary,
          tags,
          body_text,
          tokenize='unicode61'
        );
      `);
      fts5Supported = true;
    } catch {
      fts5Supported = false;
      db.exec(`
        CREATE TABLE IF NOT EXISTS conv_fts (
          conv_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '',
          body_text TEXT NOT NULL DEFAULT ''
        );
      `);
    }
  }

  // Safe schema migration for existing DBs missing prompts.is_pinned
  const promptCols = db.prepare("PRAGMA table_info(prompts)").all();
  if (!promptCols.some((col) => col.name === "is_pinned")) {
    db.exec("ALTER TABLE prompts ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0;");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_prompts_pinned_usage ON prompts(is_pinned DESC, usage_count DESC, updated_at DESC);");

  // Safe schema migration for queue_items (result_summary, updated_by for MCP bidirectional task board)
  const queueCols = db.prepare("PRAGMA table_info(queue_items)").all();
  if (!queueCols.some((col) => col.name === "result_summary")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN result_summary TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "updated_by")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN updated_by TEXT NOT NULL DEFAULT 'User';");
  }
  if (!queueCols.some((col) => col.name === "session_key")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN session_key TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "session_title")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN session_title TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "image_path")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN image_path TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "images_json")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!queueCols.some((col) => col.name === "gemini_conv_id")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN gemini_conv_id TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "plan_file")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN plan_file TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "plan_line_text")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN plan_line_text TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "folder_id")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN folder_id TEXT NOT NULL DEFAULT '';");
  }

  // Safe schema migrations for folders (Folder-as-Project)
  const folderCols = db.prepare("PRAGMA table_info(folders)").all();
  if (!folderCols.some((col) => col.name === "workspace_path")) {
    db.exec("ALTER TABLE folders ADD COLUMN workspace_path TEXT NOT NULL DEFAULT '';");
  }
  if (!folderCols.some((col) => col.name === "project_rules")) {
    db.exec("ALTER TABLE folders ADD COLUMN project_rules TEXT NOT NULL DEFAULT '';");
  }
  if (!folderCols.some((col) => col.name === "auto_inject_handoff")) {
    db.exec("ALTER TABLE folders ADD COLUMN auto_inject_handoff INTEGER NOT NULL DEFAULT 1;");
  }
  if (!folderCols.some((col) => col.name === "verify_cmd")) {
    db.exec("ALTER TABLE folders ADD COLUMN verify_cmd TEXT NOT NULL DEFAULT '';");
  }

  // Safe schema migrations for conversations (Fork provenance)
  const convCols = db.prepare("PRAGMA table_info(conversations)").all();
  if (!convCols.some((col) => col.name === "parent_conv_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN parent_conv_id TEXT NOT NULL DEFAULT '';");
  }
  if (!convCols.some((col) => col.name === "fork_turn")) {
    db.exec("ALTER TABLE conversations ADD COLUMN fork_turn INTEGER NOT NULL DEFAULT 0;");
  }
  if (!convCols.some((col) => col.name === "session_key")) {
    db.exec("ALTER TABLE conversations ADD COLUMN session_key TEXT NOT NULL DEFAULT '';");
  }

  // New tables for Prompt History, Session Drafts, Turn Checkpoints, and Verify Gate Runs
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_history (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL DEFAULT '',
      folder_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_history_sess_time ON prompt_history(session_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_prompt_history_time ON prompt_history(created_at DESC);

    CREATE TABLE IF NOT EXISTS session_drafts (
      session_key TEXT PRIMARY KEY,
      content TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      workspace_path TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      session_key TEXT NOT NULL DEFAULT '',
      files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_checkpoints_ws_time ON checkpoints(workspace_path, created_at DESC);

    CREATE TABLE IF NOT EXISTS queue_runs (
      session_key TEXT PRIMARY KEY,
      verify_cmd TEXT NOT NULL DEFAULT '',
      verify_cwd TEXT NOT NULL DEFAULT '',
      max_retries INTEGER NOT NULL DEFAULT 2,
      retry_count INTEGER NOT NULL DEFAULT 0,
      gate_status TEXT NOT NULL DEFAULT 'idle',
      last_output TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS intel_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tab_group TEXT NOT NULL,
      sub_group TEXT NOT NULL DEFAULT '',
      origin_channel TEXT NOT NULL DEFAULT 'direct',
      source_label TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'media',
      canonical_url TEXT NOT NULL UNIQUE,
      url TEXT NOT NULL,
      context_url TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT '',
      version TEXT NOT NULL DEFAULT '',
      rank_num INTEGER NOT NULL DEFAULT 0,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      cross_source_count INTEGER NOT NULL DEFAULT 1,
      day_key TEXT NOT NULL,
      published_at TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      user_state TEXT NOT NULL DEFAULT 'unread',
      read_at TEXT,
      kept_at TEXT,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_intel_items_tab_timeline
      ON intel_items(tab_group, user_state, day_key DESC, published_at DESC);
    CREATE INDEX IF NOT EXISTS idx_intel_items_kept
      ON intel_items(user_state, kept_at DESC);
    CREATE INDEX IF NOT EXISTS idx_intel_items_day
      ON intel_items(day_key DESC, published_at DESC);

    CREATE TABLE IF NOT EXISTS intel_daily_briefs (
      day_key TEXT PRIMARY KEY,
      headline TEXT NOT NULL,
      lead_paragraph TEXT NOT NULL DEFAULT '',
      sections_json TEXT NOT NULL DEFAULT '[]',
      url TEXT NOT NULL DEFAULT 'https://aihot.news',
      source TEXT NOT NULL DEFAULT 'aihot',
      fetched_at TEXT NOT NULL
    );
  `);

  // Safe schema migrations for intel_items (Gemini Flash Chinese summarization fields)
  const intelCols = db.prepare("PRAGMA table_info(intel_items)").all();
  if (!intelCols.some((col) => col.name === "title_zh")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN title_zh TEXT NOT NULL DEFAULT '';");
  }
  if (!intelCols.some((col) => col.name === "one_liner")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN one_liner TEXT NOT NULL DEFAULT '';");
  }
  if (!intelCols.some((col) => col.name === "dev_score")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN dev_score INTEGER NOT NULL DEFAULT 0;");
  }
  if (!intelCols.some((col) => col.name === "tags_json")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!intelCols.some((col) => col.name === "action_hint")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN action_hint TEXT NOT NULL DEFAULT '';");
  }
  if (!intelCols.some((col) => col.name === "process_status")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN process_status TEXT NOT NULL DEFAULT 'pending';");
  }
  if (!intelCols.some((col) => col.name === "summarized_at")) {
    db.exec("ALTER TABLE intel_items ADD COLUMN summarized_at TEXT;");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_intel_items_process ON intel_items(tab_group, process_status, day_key DESC, published_at DESC);",
  );

  // Auto-clean any stale Gemini.app Settings/dialog window titles accidentally tracked without a real gemini_conv_id
  try {
    const bogusPlaceholders = SYSTEM_WINDOW_TITLES_LIST.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM conversations WHERE (gemini_conv_id IS NULL OR TRIM(gemini_conv_id) = '') AND LOWER(TRIM(title)) IN (${bogusPlaceholders})`,
    ).run(...SYSTEM_WINDOW_TITLES_LIST);
  } catch {
    // non-fatal cleanup
  }

  cachedDb = db;
  cachedDbPath = dbPath;
  return db;
}

const SYSTEM_WINDOW_TITLES_LIST = [
  "常规",
  "快速查看",
  "扩展程序",
  "用量限额",
  "用量",
  "使用限额",
  "设置",
  "偏好设置",
  "快捷键",
  "账号",
  "帐户",
  "隐私",
  "关于",
  "外观",
  "通知",
  "通用",
  "general",
  "extensions",
  "quick look",
  "usage",
  "usage limits",
  "settings",
  "preferences",
  "shortcuts",
  "account",
  "privacy",
  "about",
  "appearance",
  "notifications",
];
export const SYSTEM_WINDOW_TITLES = new Set(SYSTEM_WINDOW_TITLES_LIST);

export function isIgnoredSystemWindowTitle(title) {
  return SYSTEM_WINDOW_TITLES.has(String(title || "").trim().toLowerCase());
}

export function getDbDataVersion() {
  const db = getDb();
  const row = db.prepare("PRAGMA data_version;").get();
  return row ? Number(row.data_version || 0) : 0;
}

function emitChange(entity, action, id = null) {
  cooperationEvents.emit("change", {
    entity,
    action,
    id,
    ts: nowIso(),
  });
}

// ==================== PROMPTS ====================

function formatPromptRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    content: row.content,
    category: row.category || "通用",
    tags: parseJsonArray(row.tags),
    usage_count: Number(row.usage_count || 0),
    is_pinned: Boolean(row.is_pinned),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function upsertPrompt({ id, slug, title, content, category = "通用", tags = [], is_pinned }) {
  const db = getDb();
  const cleanTitle = String(title || "").trim();
  const cleanContent = String(content || "").trim();
  if (!cleanTitle) throw new Error("title is required");
  if (!cleanContent) throw new Error("content is required");

  const cleanCategory = String(category || "通用").trim() || "通用";
  const cleanTags = normalizeTags(tags);
  const ts = nowIso();

  let existing = null;
  if (id) {
    existing = db.prepare("SELECT * FROM prompts WHERE id = ?").get(id);
  }
  if (!existing && slug) {
    existing = db.prepare("SELECT * FROM prompts WHERE slug = ?").get(slug);
  }

  if (existing) {
    const nextSlug = slug ? slugify(slug) : existing.slug;
    const nextPinned = is_pinned !== undefined ? (is_pinned ? 1 : 0) : Number(existing.is_pinned || 0);
    db.prepare(
      `UPDATE prompts
       SET slug = ?, title = ?, content = ?, category = ?, tags = ?, is_pinned = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextSlug, cleanTitle, cleanContent, cleanCategory, JSON.stringify(cleanTags), nextPinned, ts, existing.id);
    const updated = formatPromptRow(db.prepare("SELECT * FROM prompts WHERE id = ?").get(existing.id));
    emitChange("prompts", "updated", updated.id);
    return updated;
  }

  const newId = id || makeId("prm");
  let baseSlug = slug ? slugify(slug) : slugify(cleanTitle);
  const conflict = db.prepare("SELECT id FROM prompts WHERE slug = ?").get(baseSlug);
  if (conflict) {
    baseSlug = `${baseSlug}-${crypto.randomBytes(2).toString("hex")}`;
  }

  db.prepare(
    `INSERT INTO prompts (id, slug, title, content, category, tags, usage_count, is_pinned, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(newId, baseSlug, cleanTitle, cleanContent, cleanCategory, JSON.stringify(cleanTags), is_pinned ? 1 : 0, ts, ts);

  const created = formatPromptRow(db.prepare("SELECT * FROM prompts WHERE id = ?").get(newId));
  emitChange("prompts", "created", created.id);
  return created;
}

export function listPrompts({ query = "", category = "", tag = "", limit = 200 } = {}) {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM prompts ORDER BY is_pinned DESC, usage_count DESC, updated_at DESC LIMIT ?")
    .all(Math.max(1, Math.min(Number(limit) || 200, 1000)));

  const q = String(query || "").trim().toLowerCase();
  const cat = String(category || "").trim().toLowerCase();
  const tg = String(tag || "").trim().toLowerCase();

  return rows
    .map(formatPromptRow)
    .filter((item) => {
      if (cat && item.category.toLowerCase() !== cat) return false;
      if (tg && !item.tags.some((t) => t.toLowerCase() === tg)) return false;
      if (q) {
        const haystack = `${item.title} ${item.slug} ${item.category} ${item.tags.join(" ")} ${item.content}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
}

export function togglePromptPin(idOrSlug, pinned) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM prompts WHERE id = ? OR slug = ?").get(idOrSlug, idOrSlug);
  if (!row) return null;
  const nextPinned = typeof pinned === "boolean" ? (pinned ? 1 : 0) : row.is_pinned ? 0 : 1;
  db.prepare("UPDATE prompts SET is_pinned = ?, updated_at = ? WHERE id = ?").run(
    nextPinned,
    nowIso(),
    row.id,
  );
  const updated = formatPromptRow(db.prepare("SELECT * FROM prompts WHERE id = ?").get(row.id));
  emitChange("prompts", nextPinned ? "pinned" : "unpinned", updated.id);
  return updated;
}

export function incrementPromptUsage(idOrSlug) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM prompts WHERE id = ? OR slug = ?").get(idOrSlug, idOrSlug);
  if (!row) return null;
  db.prepare("UPDATE prompts SET usage_count = usage_count + 1, updated_at = ? WHERE id = ?").run(
    nowIso(),
    row.id,
  );
  const updated = formatPromptRow(db.prepare("SELECT * FROM prompts WHERE id = ?").get(row.id));
  emitChange("prompts", "used", updated.id);
  return updated;
}

export function deletePrompt(idOrSlug) {
  const db = getDb();
  const row = db.prepare("SELECT id FROM prompts WHERE id = ? OR slug = ?").get(idOrSlug, idOrSlug);
  if (!row) return { deleted: false };
  db.prepare("DELETE FROM prompts WHERE id = ?").run(row.id);
  emitChange("prompts", "deleted", row.id);
  return { deleted: true, id: row.id };
}

// ==================== FOLDERS ====================

function formatFolderRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    parent_id: row.parent_id || null,
    color: row.color || "#6366f1",
    sort_order: Number(row.sort_order || 0),
    workspace_path: row.workspace_path || "",
    project_rules: row.project_rules || "",
    auto_inject_handoff: row.auto_inject_handoff === undefined ? true : Boolean(row.auto_inject_handoff),
    verify_cmd: row.verify_cmd || "",
    conversation_count: Number(row.conversation_count || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getFolderById(id) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT f.*, (SELECT COUNT(*) FROM conversations c WHERE c.folder_id = f.id) AS conversation_count
       FROM folders f WHERE f.id = ?`,
    )
    .get(String(id || "").trim());
  return formatFolderRow(row);
}

function hasFolderCycle(db, folderId, candidateParentId) {
  let cursor = candidateParentId;
  const visited = new Set([folderId]);
  while (cursor) {
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    const row = db.prepare("SELECT parent_id FROM folders WHERE id = ?").get(cursor);
    cursor = row?.parent_id || null;
  }
  return false;
}

export function upsertFolder({
  id,
  name,
  parent_id,
  parent_name,
  color = "#6366f1",
  sort_order = 0,
  workspace_path,
  project_rules,
  auto_inject_handoff,
  verify_cmd,
}) {
  const db = getDb();
  let existing = null;
  if (id) {
    existing = db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
  }
  const cleanName = name !== undefined ? String(name || "").trim() : existing?.name || "";
  if (!cleanName) throw new Error("folder name is required");
  const ts = nowIso();

  let resolvedParentId = parent_id !== undefined ? parent_id || null : undefined;
  if (resolvedParentId === undefined && parent_name !== undefined) {
    const cleanParentName = String(parent_name || "").trim();
    if (!cleanParentName) {
      resolvedParentId = null;
    } else {
      const parentFolder = upsertFolder({ name: cleanParentName });
      resolvedParentId = parentFolder.id;
    }
  }

  if (!existing) {
    existing = db.prepare("SELECT * FROM folders WHERE name = ?").get(cleanName);
  }

  if (existing) {
    const nextParentId = resolvedParentId !== undefined ? resolvedParentId : existing.parent_id;
    if (nextParentId && hasFolderCycle(db, existing.id, nextParentId)) {
      throw new Error("Cannot set folder parent to itself or one of its descendants");
    }
    const nextWsPath = workspace_path !== undefined ? String(workspace_path || "").trim() : existing.workspace_path || "";
    const nextRules = project_rules !== undefined ? String(project_rules || "") : existing.project_rules || "";
    const nextAutoHandoff =
      auto_inject_handoff !== undefined
        ? (auto_inject_handoff ? 1 : 0)
        : (existing.auto_inject_handoff === undefined ? 1 : Number(existing.auto_inject_handoff));
    const nextVerifyCmd = verify_cmd !== undefined ? String(verify_cmd || "").trim() : existing.verify_cmd || "";
    const nextOrder = sort_order !== undefined ? Number(sort_order || 0) : Number(existing.sort_order || 0);

    db.prepare(
      `UPDATE folders
       SET name = ?, parent_id = ?, color = ?, sort_order = ?,
           workspace_path = ?, project_rules = ?, auto_inject_handoff = ?, verify_cmd = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      cleanName,
      nextParentId || null,
      color || existing.color,
      nextOrder,
      nextWsPath,
      nextRules,
      nextAutoHandoff,
      nextVerifyCmd,
      ts,
      existing.id,
    );
    const updated = getFolderById(existing.id);
    emitChange("folders", "updated", updated.id);
    return updated;
  }

  const newId = id || makeId("fld");
  const finalParentId = resolvedParentId || null;
  if (finalParentId && hasFolderCycle(db, newId, finalParentId)) {
    throw new Error("Circular parent folder reference");
  }
  db.prepare(
    `INSERT INTO folders (id, name, parent_id, color, sort_order, workspace_path, project_rules, auto_inject_handoff, verify_cmd, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId,
    cleanName,
    finalParentId,
    color || "#6366f1",
    Number(sort_order || 0),
    String(workspace_path || "").trim(),
    String(project_rules || ""),
    auto_inject_handoff === undefined ? 1 : (auto_inject_handoff ? 1 : 0),
    String(verify_cmd || "").trim(),
    ts,
    ts,
  );

  const created = getFolderById(newId);
  emitChange("folders", "created", created.id);
  return created;
}

export function listFolders() {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT f.*, (SELECT COUNT(*) FROM conversations c WHERE c.folder_id = f.id) AS conversation_count
       FROM folders f
       ORDER BY f.sort_order ASC, f.name ASC`,
    )
    .all();
  return rows.map(formatFolderRow);
}

export function deleteFolder(idOrName) {
  const db = getDb();
  const row = db.prepare("SELECT id FROM folders WHERE id = ? OR name = ?").get(idOrName, idOrName);
  if (!row) return { deleted: false };
  db.prepare("DELETE FROM folders WHERE id = ?").run(row.id);
  emitChange("folders", "deleted", row.id);
  return { deleted: true, id: row.id };
}

// ==================== CONVERSATIONS ====================

function formatConversationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    gemini_conv_id: row.gemini_conv_id || "",
    session_key: row.session_key || makeSessionKeyFromTitle(row.title),
    folder_id: row.folder_id || null,
    folder_name: row.folder_name || "",
    tags: parseJsonArray(row.tags),
    is_starred: Boolean(row.is_starred),
    summary: row.summary || "",
    export_path: row.export_path || "",
    parent_conv_id: row.parent_conv_id || "",
    fork_turn: Number(row.fork_turn || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getConversationById(idOrGeminiId) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT c.*, f.name AS folder_name
       FROM conversations c
       LEFT JOIN folders f ON c.folder_id = f.id
       WHERE c.id = ? OR c.gemini_conv_id = ?`,
    )
    .get(idOrGeminiId, idOrGeminiId);
  return formatConversationRow(row);
}

export function organizeConversation({
  id,
  title,
  gemini_conv_id,
  session_key,
  folder_id,
  folder_name,
  tags,
  is_starred,
  summary,
  export_path,
  parent_conv_id,
  fork_turn,
  updated_at,
}) {
  const db = getDb();
  const ts = (updated_at && String(updated_at).trim()) || nowIso();

  let resolvedFolderId = folder_id || null;
  if (!resolvedFolderId && folder_name && String(folder_name).trim()) {
    const folder = upsertFolder({ name: String(folder_name).trim() });
    resolvedFolderId = folder.id;
  }

  const normalizedGeminiId =
    gemini_conv_id !== undefined ? extractGeminiConvId(gemini_conv_id) : undefined;
  const normalizedSessionKey =
    session_key !== undefined ? String(session_key || "").trim() : undefined;

  let existing = null;
  if (id) {
    existing = db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
  }
  if (!existing && normalizedGeminiId) {
    existing = db
      .prepare("SELECT * FROM conversations WHERE gemini_conv_id = ?")
      .get(normalizedGeminiId);
  }
  if (!existing && normalizedSessionKey && normalizedSessionKey !== "sess_default") {
    existing = db
      .prepare("SELECT * FROM conversations WHERE session_key = ?")
      .get(normalizedSessionKey);
  }

  const cleanGeminiId =
    normalizedGeminiId !== undefined
      ? normalizedGeminiId || null
      : existing?.gemini_conv_id || null;

  if (existing) {
    const nextTitle = title !== undefined ? String(title).trim() || existing.title : existing.title;
    const nextSessionKey =
      normalizedSessionKey !== undefined
        ? normalizedSessionKey || makeSessionKeyFromTitle(nextTitle)
        : existing.session_key || makeSessionKeyFromTitle(nextTitle);
    const nextFolderId =
      folder_id !== undefined || folder_name !== undefined ? resolvedFolderId : existing.folder_id;
    const nextTags = tags !== undefined ? normalizeTags(tags) : parseJsonArray(existing.tags);
    const nextStarred = is_starred !== undefined ? (is_starred ? 1 : 0) : existing.is_starred;
    const nextSummary = summary !== undefined ? String(summary || "") : existing.summary;
    const nextExportPath = export_path !== undefined ? String(export_path || "") : existing.export_path;
    const nextParentConvId = parent_conv_id !== undefined ? String(parent_conv_id || "") : existing.parent_conv_id || "";
    const nextForkTurn = fork_turn !== undefined ? Number(fork_turn || 0) : Number(existing.fork_turn || 0);

    db.prepare(
      `UPDATE conversations
       SET title = ?, gemini_conv_id = ?, session_key = ?, folder_id = ?, tags = ?, is_starred = ?, summary = ?, export_path = ?, parent_conv_id = ?, fork_turn = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextTitle,
      cleanGeminiId,
      nextSessionKey,
      nextFolderId,
      JSON.stringify(nextTags),
      nextStarred,
      nextSummary,
      nextExportPath,
      nextParentConvId,
      nextForkTurn,
      ts,
      existing.id,
    );

    const updated = getConversationById(existing.id);
    try {
      indexConversationContent(updated.id);
    } catch {
      // non-fatal FTS error
    }
    emitChange("conversations", "updated", updated.id);
    return updated;
  }

  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) throw new Error("title is required when creating a new conversation record");

  const newId = id || makeId("conv");
  const cleanTags = normalizeTags(tags);
  const finalSessionKey = normalizedSessionKey || makeSessionKeyFromTitle(cleanTitle);
  db.prepare(
    `INSERT INTO conversations (id, title, gemini_conv_id, session_key, folder_id, tags, is_starred, summary, export_path, parent_conv_id, fork_turn, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId,
    cleanTitle,
    cleanGeminiId,
    finalSessionKey,
    resolvedFolderId,
    JSON.stringify(cleanTags),
    is_starred ? 1 : 0,
    String(summary || ""),
    String(export_path || ""),
    String(parent_conv_id || ""),
    Number(fork_turn || 0),
    ts,
    ts,
  );

  const created = getConversationById(newId);
  try {
    indexConversationContent(created.id);
  } catch {
    // non-fatal FTS error
  }
  emitChange("conversations", "created", created.id);
  return created;
}

export function listConversations({
  folder_id = "",
  folder_name = "",
  tag = "",
  starred_only = false,
  query = "",
  limit = 200,
} = {}) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT c.*, f.name AS folder_name
       FROM conversations c
       LEFT JOIN folders f ON c.folder_id = f.id
       ORDER BY c.updated_at DESC, c.is_starred DESC
       LIMIT ?`,
    )
    .all(Math.max(1, Math.min(Number(limit) || 200, 1000)));

  const fId = String(folder_id || "").trim();
  const fName = String(folder_name || "").trim().toLowerCase();
  const tg = String(tag || "").trim().toLowerCase();
  const q = String(query || "").trim().toLowerCase();

  return rows
    .map(formatConversationRow)
    .filter((item) => {
      if (starred_only && !item.is_starred) return false;
      if (fId === "__unfiled__" && item.folder_id !== null) return false;
      if (fId && fId !== "__unfiled__" && item.folder_id !== fId) return false;
      if (fName && item.folder_name.toLowerCase() !== fName) return false;
      if (tg && !item.tags.some((t) => t.toLowerCase() === tg)) return false;
      if (q) {
        const haystack =
          `${item.title} ${item.gemini_conv_id} ${item.folder_name} ${item.tags.join(" ")} ${item.summary}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
}

export function deleteConversation(idOrGeminiId) {
  const db = getDb();
  const row = db
    .prepare("SELECT id FROM conversations WHERE id = ? OR gemini_conv_id = ?")
    .get(idOrGeminiId, idOrGeminiId);
  if (!row) return { deleted: false };
  db.prepare("DELETE FROM conversations WHERE id = ?").run(row.id);
  try {
    removeConversationFromFts(row.id);
  } catch {
    // ignore
  }
  emitChange("conversations", "deleted", row.id);
  return { deleted: true, id: row.id };
}

// ==================== EXPORT ====================

function safeFilename(title) {
  const base = String(title || "gemini-conversation")
    .trim()
    .replace(/[\/\\:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return base || "gemini-conversation";
}

export async function exportConversationFile({
  id,
  title,
  gemini_conv_id,
  folder_name,
  tags,
  is_starred,
  summary,
  content_markdown,
  messages,
  format = "md",
  output_dir,
}) {
  const cleanTitle = String(title || "Untitled Conversation").trim();
  const ext = format === "json" ? "json" : "md";
  const dir = output_dir ? path.resolve(output_dir.replace(/^~(?=\/|$)/, os.homedir())) : getDefaultExportDir();
  await fsp.mkdir(dir, { recursive: true });

  const datePrefix = new Date().toISOString().slice(0, 10);
  const baseName = `${datePrefix}_${safeFilename(cleanTitle)}`;
  let fullPath = path.join(dir, `${baseName}.${ext}`);

  // Avoid overwriting an existing exported file for a different conversation or different content
  const existingConv =
    (id && getConversationById(id)) ||
    (gemini_conv_id && getConversationById(gemini_conv_id)) ||
    null;
  const ownsSamePath = existingConv && existingConv.export_path === fullPath;
  if (!ownsSamePath && fs.existsSync(fullPath)) {
    let suffix = 2;
    while (fs.existsSync(path.join(dir, `${baseName}_${suffix}.${ext}`))) {
      suffix += 1;
    }
    fullPath = path.join(dir, `${baseName}_${suffix}.${ext}`);
  }

  const cleanTags = normalizeTags(tags);
  if (ext === "json") {
    const payload = {
      title: cleanTitle,
      gemini_conv_id: gemini_conv_id || "",
      folder_name: folder_name || "",
      tags: cleanTags,
      is_starred: Boolean(is_starred),
      summary: summary || "",
      exported_at: nowIso(),
      messages: Array.isArray(messages) ? messages : undefined,
      content_markdown: content_markdown || "",
    };
    await fsp.writeFile(fullPath, JSON.stringify(payload, null, 2), "utf8");
  } else {
    const frontmatter = [
      "---",
      `title: "${cleanTitle.replace(/"/g, '\\"')}"`,
      gemini_conv_id ? `gemini_conv_id: "${gemini_conv_id}"` : null,
      folder_name ? `folder: "${folder_name}"` : null,
      cleanTags.length ? `tags: [${cleanTags.map((t) => `"${t}"`).join(", ")}]` : null,
      `exported_at: "${nowIso()}"`,
      "---",
      "",
    ]
      .filter((line) => line !== null)
      .join("\n");

    let body = String(content_markdown || "").trim();
    if (!body && Array.isArray(messages) && messages.length > 0) {
      body = messages
        .map((m) => `### ${m.role === "user" ? "User" : "Gemini"}\n\n${m.content || ""}`)
        .join("\n\n---\n\n");
    }
    const fullContent = `${frontmatter}# ${cleanTitle}\n\n${body}\n`;
    await fsp.writeFile(fullPath, fullContent, "utf8");
  }

  const record = organizeConversation({
    id,
    title: cleanTitle,
    gemini_conv_id,
    folder_name,
    tags: cleanTags,
    is_starred,
    summary,
    export_path: fullPath,
  });

  return {
    export_path: fullPath,
    format: ext,
    conversation: record,
  };
}

export function moveConversationToFolder(convId, folderId) {
  const db = getDb();
  const existing = db
    .prepare("SELECT id FROM conversations WHERE id = ? OR gemini_conv_id = ?")
    .get(convId, convId);
  if (!existing) throw new Error("Conversation not found");

  let targetFolderId = null;
  if (folderId && folderId !== "__unfiled__") {
    const folder = db.prepare("SELECT id FROM folders WHERE id = ? OR name = ?").get(folderId, folderId);
    if (!folder) throw new Error("Target folder not found");
    targetFolderId = folder.id;
  }

  db.prepare("UPDATE conversations SET folder_id = ?, updated_at = ? WHERE id = ?").run(
    targetFolderId,
    nowIso(),
    existing.id,
  );
  const updated = getConversationById(existing.id);
  emitChange("conversations", "moved", updated.id);
  return updated;
}

// ==================== BUNDLE EXPORT / IMPORT & SYNC ====================

export function exportBundle() {
  return {
    version: 1,
    source: "gemini-cooperation",
    exported_at: nowIso(),
    folders: listFolders(),
    prompts: listPrompts({ limit: 1000 }),
    conversations: listConversations({ limit: 1000 }),
  };
}

export function importBundle(rawPayload) {
  if (!rawPayload || typeof rawPayload !== "object") {
    throw new Error("Invalid JSON bundle payload");
  }

  const imported = { folders: 0, prompts: 0, conversations: 0 };
  const folderIdMap = new Map();

  // 1. Folders (topological / multi-pass so parent_id links resolve cleanly)
  const rawFolders = Array.isArray(rawPayload.folders) ? rawPayload.folders : [];
  if (rawFolders.length > 0) {
    // First pass: create/update all folders without parent_id
    for (const f of rawFolders) {
      const name = String(f?.name || f?.title || "").trim();
      if (!name) continue;
      const saved = upsertFolder({
        name,
        color: f.color || "#6366f1",
        sort_order: Number(f.sort_order || 0),
      });
      if (f.id) folderIdMap.set(f.id, saved.id);
      folderIdMap.set(name, saved.id);
      imported.folders += 1;
    }
    // Second pass: link parent_id / parent_name
    for (const f of rawFolders) {
      const name = String(f?.name || f?.title || "").trim();
      if (!name) continue;
      const mappedParentId =
        (f.parent_id && folderIdMap.get(f.parent_id)) ||
        (f.parent_name && folderIdMap.get(f.parent_name)) ||
        null;
      if (mappedParentId) {
        const selfId = (f.id && folderIdMap.get(f.id)) || folderIdMap.get(name);
        if (selfId && selfId !== mappedParentId) {
          try {
            upsertFolder({ id: selfId, name, parent_id: mappedParentId });
          } catch {
            // ignore cycle in external data
          }
        }
      }
    }
  }

  // 2. Prompts (supports Cooperation format and Voyager-style { items / prompts } with name/text/prompt)
  const rawPrompts = Array.isArray(rawPayload.prompts)
    ? rawPayload.prompts
    : Array.isArray(rawPayload.items)
      ? rawPayload.items
      : Array.isArray(rawPayload)
        ? rawPayload
        : [];

  const db = getDb();
  for (const p of rawPrompts) {
    if (!p || typeof p !== "object") continue;
    const title = String(p.title || p.name || "").trim();
    const content = String(p.content || p.text || p.prompt || "").trim();
    if (!title || !content) continue;
    const existingPrompt = p.slug
      ? db.prepare("SELECT id FROM prompts WHERE slug = ?").get(p.slug)
      : db.prepare("SELECT id FROM prompts WHERE title = ?").get(title);
    upsertPrompt({
      id: existingPrompt?.id || undefined,
      slug: p.slug || undefined,
      title,
      content,
      category: String(p.category || p.group || "通用").trim() || "通用",
      tags: p.tags || [],
      is_pinned: p.is_pinned !== undefined ? Boolean(p.is_pinned) : p.pinned !== undefined ? Boolean(p.pinned) : undefined,
    });
    imported.prompts += 1;
  }

  // 3. Conversations
  const rawConvs = Array.isArray(rawPayload.conversations)
    ? rawPayload.conversations
    : Array.isArray(rawPayload.chats)
      ? rawPayload.chats
      : [];

  for (const c of rawConvs) {
    if (!c || typeof c !== "object") continue;
    const title = String(c.title || c.name || "").trim();
    if (!title) continue;
    const geminiId = c.gemini_conv_id || c.conversation_id || c.convId || undefined;
    const existingConv = geminiId
      ? db.prepare("SELECT id FROM conversations WHERE gemini_conv_id = ?").get(geminiId)
      : (c.id && db.prepare("SELECT id FROM conversations WHERE id = ?").get(c.id)) ||
        db.prepare("SELECT id FROM conversations WHERE title = ?").get(title);
    const mappedFolderId =
      (c.folder_id && folderIdMap.get(c.folder_id)) ||
      (c.folder_name && folderIdMap.get(c.folder_name)) ||
      undefined;
    organizeConversation({
      id: existingConv?.id || undefined,
      title,
      gemini_conv_id: geminiId,
      folder_id: mappedFolderId,
      folder_name: mappedFolderId ? undefined : c.folder_name || c.folder || undefined,
      tags: c.tags || [],
      is_starred: Boolean(c.is_starred || c.starred),
      summary: c.summary || c.note || "",
      export_path: c.export_path || undefined,
    });
    imported.conversations += 1;
  }

  emitChange("all", "imported", null);
  return { ok: true, imported };
}

const ICLOUD_DOCS_DIR = path.join(
  os.homedir(),
  "Library",
  "Mobile Documents",
  "com~apple~CloudDocs",
);

export function getDefaultSyncPath() {
  if (process.env.GEMINI_COOPERATION_SYNC_PATH) {
    return path.resolve(process.env.GEMINI_COOPERATION_SYNC_PATH.replace(/^~(?=\/|$)/, os.homedir()));
  }
  if (fs.existsSync(ICLOUD_DOCS_DIR)) {
    return path.join(ICLOUD_DOCS_DIR, "GeminiCooperation", "cooperation-backup.json");
  }
  return path.join(DEFAULT_DB_DIR, "backups", "cooperation-backup.json");
}

function resolveSyncPath(customPath) {
  if (customPath && String(customPath).trim()) {
    return path.resolve(String(customPath).trim().replace(/^~(?=\/|$)/, os.homedir()));
  }
  return getDefaultSyncPath();
}

const GITHUB_SYNC_DIR = path.join(DEFAULT_DB_DIR, "github-sync-repo");

export function detectGitProvider(raw) {
  const s = String(raw || "").trim();
  if (/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(s) || /^git@github\.com:[^/\s]+\/[^/\s]+/i.test(s)) {
    return "github";
  }
  if (/^https:\/\/gitee\.com\/[^/\s]+\/[^/\s]+/i.test(s) || /^git@gitee\.com:[^/\s]+\/[^/\s]+/i.test(s)) {
    return "gitee";
  }
  return "";
}

export function isGitRepoUrl(raw) {
  return Boolean(detectGitProvider(raw));
}

export function isGitHubRepoUrl(raw) {
  return isGitRepoUrl(raw);
}

async function runGitSyncCmd(args, cwd) {
  return execFileAsync(resolveGit(), args, {
    cwd,
    timeout: 25_000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

async function ensureGitSyncRepo(repoUrl) {
  const gitDir = path.join(GITHUB_SYNC_DIR, ".git");
  if (!fs.existsSync(gitDir)) {
    await fsp.rm(GITHUB_SYNC_DIR, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(path.dirname(GITHUB_SYNC_DIR), { recursive: true });
    await runGitSyncCmd(["clone", repoUrl, GITHUB_SYNC_DIR], DEFAULT_DB_DIR);
  } else {
    const { stdout } = await runGitSyncCmd(["remote", "get-url", "origin"], GITHUB_SYNC_DIR).catch(() => ({ stdout: "" }));
    if (String(stdout || "").trim() !== repoUrl) {
      await runGitSyncCmd(["remote", "set-url", "origin", repoUrl], GITHUB_SYNC_DIR);
    }
    await runGitSyncCmd(["pull", "--rebase", "--autostash"], GITHUB_SYNC_DIR).catch(() => {});
  }
  return path.join(GITHUB_SYNC_DIR, "cooperation-snapshot.json");
}

export function getSyncInfo(customPath) {
  const savedSetting = customPath !== undefined ? String(customPath || "").trim() : String(getSetting("sync_path", "") || "").trim();
  const provider = detectGitProvider(savedSetting);
  if (provider) {
    const snapFile = path.join(GITHUB_SYNC_DIR, "cooperation-snapshot.json");
    let exists = false;
    let lastModified = null;
    let sizeBytes = 0;
    try {
      const stat = fs.statSync(snapFile);
      exists = stat.isFile();
      lastModified = stat.mtime.toISOString();
      sizeBytes = stat.size;
    } catch {
      // not cloned/pushed yet
    }
    return {
      mode: provider,
      provider,
      git_repo_url: savedSetting,
      github_repo_url: savedSetting,
      path: savedSetting,
      icloud_available: false,
      exists,
      last_modified: lastModified,
      size_bytes: sizeBytes,
    };
  }

  const targetPath = resolveSyncPath(customPath);
  const icloudAvailable = fs.existsSync(ICLOUD_DOCS_DIR);
  let exists = false;
  let lastModified = null;
  let sizeBytes = 0;
  try {
    const stat = fs.statSync(targetPath);
    exists = stat.isFile();
    lastModified = stat.mtime.toISOString();
    sizeBytes = stat.size;
  } catch {
    // not yet created
  }
  return {
    mode: "local",
    provider: "",
    git_repo_url: "",
    github_repo_url: "",
    path: targetPath,
    icloud_available: icloudAvailable,
    exists,
    last_modified: lastModified,
    size_bytes: sizeBytes,
  };
}

export async function syncPush(customPath, keepSnapshots = 10) {
  const rawInput = customPath !== undefined ? String(customPath || "").trim() : String(getSetting("sync_path", "") || "").trim();
  const provider = detectGitProvider(rawInput);
  const isGit = Boolean(provider);
  if (isGit) {
    setSetting("sync_path", rawInput);
  }
  const targetPath = isGit ? await ensureGitSyncRepo(rawInput) : resolveSyncPath(customPath);
  const bundle = exportBundle();
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  const serialized = JSON.stringify(bundle, null, 2);
  await fsp.writeFile(tmpPath, serialized, "utf8");
  await fsp.rename(tmpPath, targetPath);

  if (isGit) {
    await runGitSyncCmd(["add", "cooperation-snapshot.json"], GITHUB_SYNC_DIR);
    const { stdout: stOut } = await runGitSyncCmd(["status", "--porcelain"], GITHUB_SYNC_DIR);
    if (String(stOut || "").trim()) {
      await runGitSyncCmd(["commit", "-m", `chore: sync gemini-cooperation snapshot (${bundle.exported_at})`], GITHUB_SYNC_DIR);
    }
    await runGitSyncCmd(["push", "-u", "origin", "HEAD"], GITHUB_SYNC_DIR);
  }

  // Keep rolling snapshots in ~/.gemini-cooperation/backups/snapshots for safety
  try {
    const snapDir = path.join(DEFAULT_DB_DIR, "backups", "snapshots");
    await fsp.mkdir(snapDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fsp.writeFile(path.join(snapDir, `snapshot_${stamp}.json`), serialized, "utf8");
    const files = (await fsp.readdir(snapDir))
      .filter((f) => f.startsWith("snapshot_") && f.endsWith(".json"))
      .sort()
      .reverse();
    for (const oldFile of files.slice(Math.max(1, keepSnapshots))) {
      await fsp.unlink(path.join(snapDir, oldFile)).catch(() => {});
    }
  } catch {
    // non-fatal snapshot retention
  }

  return {
    ok: true,
    mode: isGit ? provider : "local",
    provider: provider || "local",
    path: isGit ? rawInput : targetPath,
    synced_at: bundle.exported_at,
    counts: {
      folders: bundle.folders.length,
      prompts: bundle.prompts.length,
      conversations: bundle.conversations.length,
    },
  };
}

export async function syncPull(customPath) {
  const rawInput = customPath !== undefined ? String(customPath || "").trim() : String(getSetting("sync_path", "") || "").trim();
  const provider = detectGitProvider(rawInput);
  const isGit = Boolean(provider);
  if (isGit) {
    setSetting("sync_path", rawInput);
  }
  const sourcePath = isGit ? await ensureGitSyncRepo(rawInput) : resolveSyncPath(customPath);
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Sync snapshot not found at: ${isGit ? `${rawInput} (cooperation-snapshot.json)` : sourcePath}`);
  }
  const raw = await fsp.readFile(sourcePath, "utf8");
  const parsed = JSON.parse(raw);
  const result = importBundle(parsed);
  return {
    ok: true,
    mode: isGit ? provider : "local",
    provider: provider || "local",
    path: isGit ? rawInput : sourcePath,
    ...result,
  };
}

// ==================== SETTINGS ====================

export function getSetting(key, fallback = "") {
  const db = getDb();
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(String(key));
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  const db = getDb();
  const k = String(key || "").trim();
  if (!k) throw new Error("setting key is required");
  const v = String(value ?? "").trim();
  const ts = nowIso();
  if (!v) {
    db.prepare("DELETE FROM settings WHERE key = ?").run(k);
  } else {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(k, v, ts);
  }
  emitChange("settings", "updated", k);
  return { key: k, value: v };
}

export function getAllSettings() {
  const db = getDb();
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  return {
    export_dir: map.export_dir || "",
    effective_export_dir: getDefaultExportDir(),
    sync_path: map.sync_path || "",
    effective_sync_path: getDefaultSyncPath(),
    mcp_enabled: map.mcp_enabled === "1",
    onboarding_completed: map.onboarding_completed === "1",
    auto_check_updates: map.auto_check_updates !== "0",
  };
}

// ==================== PROMPT QUEUE / SHARED TASK BOARD ====================

const VALID_QUEUE_STATUSES = new Set(["pending", "in_progress", "done", "sent", "failed"]);

function getQueueImagesDir() {
  const dir = path.join(path.dirname(getCooperationDbPath()), "queue-images");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function saveQueueImageFile(id, imageBase64, imageName = "image.png", index = 0, uniqueTag = "") {
  const cleanB64 = String(imageBase64 || "").trim();
  if (!cleanB64) return "";
  const rawExt = path.extname(String(imageName || "")).toLowerCase().replace(/[^a-z0-9.]/g, "");
  const ext = [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(rawExt) ? rawExt : ".png";
  const suffix = uniqueTag ? `_${uniqueTag}_${index}` : (index > 0 ? `_${index}` : "");
  const outPath = path.join(getQueueImagesDir(), `${id}${suffix}${ext}`);
  const buf = Buffer.from(cleanB64, "base64");
  if (!buf.length) return "";
  fs.writeFileSync(outPath, buf);
  return outPath;
}

function parseStoredQueueImages(row) {
  const result = [];
  let parsed = [];
  if (row?.images_json) {
    try {
      const arr = JSON.parse(row.images_json);
      if (Array.isArray(arr)) parsed = arr;
    } catch {
      parsed = [];
    }
  }
  const seen = new Set();
  for (const entry of parsed) {
    const p = typeof entry === "string" ? entry : String(entry?.path || "").trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    result.push({
      path: p,
      name: (typeof entry === "object" && entry?.name) ? String(entry.name) : path.basename(p),
    });
  }
  const legacyPath = String(row?.image_path || "").trim();
  if (legacyPath && !seen.has(legacyPath)) {
    result.unshift({ path: legacyPath, name: path.basename(legacyPath) });
  }
  return result;
}

function removeQueueImageFile(imagePath) {
  if (!imagePath) return;
  try {
    const dir = getQueueImagesDir();
    const resolved = path.resolve(imagePath);
    if (resolved.startsWith(dir + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // ignore cleanup error
  }
}

function removeAllQueueRowImages(row) {
  if (!row) return;
  for (const img of parseStoredQueueImages(row)) {
    removeQueueImageFile(img.path);
  }
}

export function getQueueItemImageFile(id, index = 0) {
  const db = getDb();
  const row = db.prepare("SELECT image_path, images_json FROM queue_items WHERE id = ?").get(id);
  if (!row) return null;
  const imgs = parseStoredQueueImages(row).filter((img) => img.path && fs.existsSync(img.path));
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= imgs.length) return null;
  return imgs[idx];
}

export function readQueueItemImagesBase64(id) {
  const db = getDb();
  const row = db.prepare("SELECT image_path, images_json FROM queue_items WHERE id = ?").get(id);
  if (!row) return [];
  const out = [];
  for (const img of parseStoredQueueImages(row)) {
    if (!img.path || !fs.existsSync(img.path)) continue;
    try {
      out.push({
        base64: fs.readFileSync(img.path).toString("base64"),
        name: img.name || path.basename(img.path),
      });
    } catch {
      // skip unreadable
    }
  }
  return out;
}

export function readQueueItemImageBase64(id) {
  const all = readQueueItemImagesBase64(id);
  return all.length > 0 ? all[0].base64 : null;
}

function formatQueueRow(row) {
  if (!row) return null;
  const existingImgs = parseStoredQueueImages(row).filter((img) => img.path && fs.existsSync(img.path));
  const firstPath = existingImgs[0]?.path || "";
  return {
    id: row.id,
    content: row.content,
    status: row.status || "pending",
    result_summary: row.result_summary || "",
    updated_by: row.updated_by || "User",
    session_key: row.session_key || "",
    session_title: row.session_title || "",
    gemini_conv_id: row.gemini_conv_id || "",
    image_path: firstPath,
    has_image: existingImgs.length > 0,
    image_count: existingImgs.length,
    images: existingImgs.map((img, idx) => ({
      index: idx,
      name: img.name || `image-${idx + 1}.png`,
      url: `/api/cooperation/queue/${encodeURIComponent(row.id)}/images/${idx}`,
    })),
    plan_file: row.plan_file || "",
    plan_line_text: row.plan_line_text || "",
    folder_id: row.folder_id || "",
    sort_order: Number(row.sort_order || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getQueueItemById(id) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id);
  return formatQueueRow(row);
}

export function listQueueItems(statusFilter = "") {
  const db = getDb();
  const cleanStatus = String(statusFilter || "").trim();
  const rows = cleanStatus && VALID_QUEUE_STATUSES.has(cleanStatus)
    ? db
        .prepare(
          `SELECT * FROM queue_items
           WHERE status = ?
           ORDER BY sort_order ASC, created_at ASC`,
        )
        .all(cleanStatus)
    : db
        .prepare(
          `SELECT * FROM queue_items
           ORDER BY CASE status
             WHEN 'in_progress' THEN 0
             WHEN 'pending' THEN 1
             WHEN 'failed' THEN 2
             WHEN 'done' THEN 3
             ELSE 4
           END ASC, sort_order ASC, created_at ASC`,
        )
        .all();
  return rows.map(formatQueueRow);
}

export function addQueueItem({
  content,
  sort_order,
  updated_by = "User",
  session_key = "",
  session_title = "",
  gemini_conv_id = "",
  image_base64 = "",
  image_name = "",
  images = [],
  plan_file = "",
  plan_line_text = "",
  folder_id = "",
}) {
  const db = getDb();
  const clean = String(content || "").trim();
  const incomingImages = [];
  if (Array.isArray(images) && images.length > 0) {
    for (const img of images.slice(0, 10)) {
      const b64 = String(typeof img === "string" ? img : img?.base64 || "").trim();
      if (!b64) continue;
      incomingImages.push({
        base64: b64,
        name: String((typeof img === "object" && img?.name) || `image-${incomingImages.length + 1}.png`),
      });
    }
  } else if (String(image_base64 || "").trim()) {
    incomingImages.push({
      base64: String(image_base64).trim(),
      name: String(image_name || "image.png"),
    });
  }
  if (!clean && incomingImages.length === 0) throw new Error("queue content is required");
  const ts = nowIso();
  let order = Number(sort_order);
  if (!Number.isFinite(order)) {
    const row = db.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM queue_items").get();
    order = Number(row?.m || 0) + 10;
  }
  const id = makeId("que");
  const savedImages = [];
  incomingImages.forEach((img, idx) => {
    const p = saveQueueImageFile(id, img.base64, img.name, idx);
    if (p) savedImages.push({ path: p, name: img.name });
  });
  const savedImagePath = savedImages[0]?.path || "";
  db.prepare(
    `INSERT INTO queue_items (id, content, status, result_summary, updated_by, session_key, session_title, gemini_conv_id, image_path, images_json, plan_file, plan_line_text, folder_id, sort_order, created_at, updated_at)
     VALUES (?, ?, 'pending', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    clean,
    String(updated_by || "User"),
    String(session_key || "").trim(),
    String(session_title || "").trim(),
    extractGeminiConvId(gemini_conv_id),
    savedImagePath,
    JSON.stringify(savedImages),
    String(plan_file || "").trim(),
    String(plan_line_text || ""),
    String(folder_id || "").trim(),
    order,
    ts,
    ts,
  );
  const created = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id));
  emitChange("queue", "created", created.id);
  return created;
}

export function reorderQueueItem(id, direction = "up") {
  const db = getDb();
  const target = db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id);
  if (!target || target.status !== "pending") return { ok: false, moved: false };
  const siblings = db
    .prepare(
      `SELECT id, sort_order FROM queue_items
       WHERE status = 'pending' AND session_key = ?
       ORDER BY sort_order ASC, created_at ASC`,
    )
    .all(target.session_key || "");
  const idx = siblings.findIndex((s) => s.id === id);
  if (idx < 0) return { ok: false, moved: false };
  const swapIdx = direction === "down" ? idx + 1 : idx - 1;
  if (swapIdx < 0 || swapIdx >= siblings.length) return { ok: true, moved: false };

  // Normalize orders if equal before swapping so the visual order always changes cleanly
  const a = siblings[idx];
  const b = siblings[swapIdx];
  let orderA = Number(a.sort_order || 0);
  let orderB = Number(b.sort_order || 0);
  if (orderA === orderB) {
    siblings.forEach((s, i) => {
      db.prepare("UPDATE queue_items SET sort_order = ? WHERE id = ?").run((i + 1) * 10, s.id);
    });
    orderA = (idx + 1) * 10;
    orderB = (swapIdx + 1) * 10;
  }
  const ts = nowIso();
  db.prepare("UPDATE queue_items SET sort_order = ?, updated_at = ? WHERE id = ?").run(orderB, ts, a.id);
  db.prepare("UPDATE queue_items SET sort_order = ?, updated_at = ? WHERE id = ?").run(orderA, ts, b.id);
  emitChange("queue", "reordered", id);
  return { ok: true, moved: true, id, swapped_with: b.id };
}

export function reorderQueueItems(orderedIds = []) {
  const ids = Array.isArray(orderedIds) ? orderedIds.map((x) => String(x || "").trim()).filter(Boolean) : [];
  if (!ids.length) return { ok: true, updated: 0 };
  const db = getDb();
  const ts = nowIso();
  let updated = 0;
  ids.forEach((id, idx) => {
    const res = db
      .prepare("UPDATE queue_items SET sort_order = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run((idx + 1) * 10, ts, id);
    if (res.changes > 0) updated += 1;
  });
  if (updated > 0) emitChange("queue", "reordered", ids[0]);
  return { ok: true, updated };
}

export function updateQueueItem(
  id,
  { content, status, sort_order, result_summary, updated_by, session_key, session_title, gemini_conv_id, images, keep_image_indices },
) {
  const db = getDb();
  const existing = db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id);
  if (!existing) return null;

  let nextImagePath = existing.image_path || "";
  let nextImagesJson = existing.images_json || "[]";
  const updatingImages = keep_image_indices !== undefined || Array.isArray(images);
  let finalImageCount = parseStoredQueueImages(existing).length;

  if (updatingImages) {
    const existingImgs = parseStoredQueueImages(existing);
    const kept = [];
    const keptPaths = new Set();
    if (Array.isArray(keep_image_indices)) {
      const seenIdx = new Set();
      for (const rawIdx of keep_image_indices) {
        const idx = Number(rawIdx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= existingImgs.length || seenIdx.has(idx)) continue;
        seenIdx.add(idx);
        const entry = existingImgs[idx];
        kept.push(entry);
        keptPaths.add(entry.path);
      }
    } else {
      for (const entry of existingImgs) {
        kept.push(entry);
        keptPaths.add(entry.path);
      }
    }

    const newImgs = Array.isArray(images) ? images : [];
    const tag = String(Date.now());
    for (let i = 0; i < newImgs.length && kept.length < 8; i += 1) {
      const im = newImgs[i];
      if (!im || !im.base64) continue;
      const savedPath = saveQueueImageFile(id, im.base64, im.name || `image_${kept.length + 1}.png`, i, tag);
      if (savedPath) {
        kept.push({ path: savedPath, name: String(im.name || path.basename(savedPath)) });
        keptPaths.add(savedPath);
      }
    }

    for (const oldImg of existingImgs) {
      if (!keptPaths.has(oldImg.path)) {
        removeQueueImageFile(oldImg.path);
      }
    }

    nextImagePath = kept[0]?.path || "";
    nextImagesJson = JSON.stringify(kept);
    finalImageCount = kept.length;
  }

  const nextContent = content !== undefined
    ? (String(content).trim() || (finalImageCount > 0 ? "" : existing.content))
    : existing.content;
  const nextStatus = status && VALID_QUEUE_STATUSES.has(status) ? status : existing.status;
  const nextOrder =
    sort_order !== undefined && sort_order !== null && sort_order !== "" && Number.isFinite(Number(sort_order))
      ? Number(sort_order)
      : existing.sort_order;
  const nextSummary = result_summary !== undefined ? String(result_summary || "") : existing.result_summary || "";
  const nextBy = updated_by !== undefined ? String(updated_by || "User") : existing.updated_by || "User";
  const nextSessionKey = session_key !== undefined ? String(session_key || "").trim() : existing.session_key || "";
  const nextSessionTitle = session_title !== undefined ? String(session_title || "").trim() : existing.session_title || "";
  const nextConvId = gemini_conv_id !== undefined ? extractGeminiConvId(gemini_conv_id) : existing.gemini_conv_id || "";
  db.prepare(
    `UPDATE queue_items
     SET content = ?, status = ?, result_summary = ?, updated_by = ?, session_key = ?, session_title = ?, gemini_conv_id = ?, image_path = ?, images_json = ?, sort_order = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    nextContent,
    nextStatus,
    nextSummary,
    nextBy,
    nextSessionKey,
    nextSessionTitle,
    nextConvId,
    nextImagePath,
    nextImagesJson,
    nextOrder,
    nowIso(),
    id,
  );
  const updated = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id));
  emitChange("queue", "updated", updated.id);
  return updated;
}

export function deleteQueueItem(id) {
  const db = getDb();
  const row = db.prepare("SELECT id, image_path, images_json FROM queue_items WHERE id = ?").get(id);
  if (!row) return { deleted: false };
  removeAllQueueRowImages(row);
  db.prepare("DELETE FROM queue_items WHERE id = ?").run(id);
  emitChange("queue", "deleted", id);
  return { deleted: true, id };
}

export function popNextQueueItem() {
  const db = getDb();
  const next = db
    .prepare(
      `SELECT * FROM queue_items
       WHERE status = 'pending'
       ORDER BY sort_order ASC, created_at ASC
       LIMIT 1`,
    )
    .get();
  if (!next) return null;
  db.prepare("UPDATE queue_items SET status = 'sent', updated_by = 'User', updated_at = ? WHERE id = ?").run(
    nowIso(),
    next.id,
  );
  const updated = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(next.id));
  emitChange("queue", "popped", updated.id);
  return updated;
}

export function claimNextQueueItem(updated_by = "Gemini") {
  const db = getDb();
  const next = db
    .prepare(
      `SELECT * FROM queue_items
       WHERE status = 'pending'
       ORDER BY sort_order ASC, created_at ASC
       LIMIT 1`,
    )
    .get();
  if (!next) return null;
  db.prepare("UPDATE queue_items SET status = 'in_progress', updated_by = ?, updated_at = ? WHERE id = ?").run(
    String(updated_by || "Gemini"),
    nowIso(),
    next.id,
  );
  const updated = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(next.id));
  emitChange("queue", "claimed", updated.id);
  return updated;
}

export function completeQueueItem(id, { status = "done", result_summary = "", updated_by = "Gemini" } = {}) {
  const finalStatus = status === "failed" ? "failed" : "done";
  return updateQueueItem(id, {
    status: finalStatus,
    result_summary,
    updated_by,
  });
}

export function clearQueueItems(mode = "sent") {
  const db = getDb();
  if (mode === "all") {
    const imgs = db.prepare("SELECT image_path, images_json FROM queue_items WHERE image_path != '' OR images_json != '[]'").all();
    for (const r of imgs) removeAllQueueRowImages(r);
    const info = db.prepare("DELETE FROM queue_items").run();
    emitChange("queue", "cleared", null);
    return { cleared: Number(info.changes || 0), mode: "all" };
  }
  const imgs = db.prepare("SELECT image_path, images_json FROM queue_items WHERE status IN ('sent', 'done') AND (image_path != '' OR images_json != '[]')").all();
  for (const r of imgs) removeAllQueueRowImages(r);
  const info = db.prepare("DELETE FROM queue_items WHERE status IN ('sent', 'done')").run();
  emitChange("queue", "cleared", null);
  return { cleared: Number(info.changes || 0), mode: "sent" };
}

// ==================== FTS5 FULL-TEXT SEARCH ====================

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
    return { ok: false, indexed: 0, fts5: fts5Supported };
  }
  const convs = listConversations({ limit: 1000 });
  let indexed = 0;
  for (const c of convs) {
    if (indexConversationContent(c.id)) indexed += 1;
  }
  return { ok: true, indexed, fts5: fts5Supported };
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

  if (fts5Supported && ftsTokens.length > 0) {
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

function stripHtml(html) {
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

export async function importTakeoutHistory({
  content,
  filename = "MyActivity.json",
  folder_name = "Takeout 历史导入",
  export_files = true,
}) {
  const raw = String(content || "").trim();
  if (!raw) throw new Error("Takeout content is empty");

  const entries = [];
  const lowerName = String(filename || "").toLowerCase();

  if (lowerName.endsWith(".json") || raw.startsWith("[") || raw.startsWith("{")) {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed.activities) ? parsed.activities : [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const rawTitle = String(item.title || "").replace(/^Prompted\s+/i, "").trim();
      if (!rawTitle) continue;
      const time = item.time || "";
      const safeHtmls = Array.isArray(item.safeHtmlItem)
        ? item.safeHtmlItem.map((x) => stripHtml(x?.html || "")).filter(Boolean)
        : [];
      const subtitles = Array.isArray(item.subtitles)
        ? item.subtitles.map((x) => String(x?.name || "").trim()).filter(Boolean)
        : [];
      const body = [
        `### User`,
        rawTitle,
        safeHtmls.length ? `\n### Gemini\n\n${safeHtmls.join("\n\n")}` : "",
        subtitles.length ? `\n> ${subtitles.join(" · ")}` : "",
        time ? `\n_Recorded: ${time}_` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      entries.push({
        title: rawTitle.split("\n")[0].slice(0, 72),
        summary: (safeHtmls[0] || rawTitle).replace(/\s+/g, " ").slice(0, 160),
        body,
        time,
      });
    }
  } else {
    // Google Takeout MyActivity.html parser
    const cells = raw.split(/<div class="outer-cell[^>]*>/i).slice(1);
    for (const cell of cells) {
      const contentMatch = cell.match(/<div class="content-cell[^>]*>([\s\S]*?)<\/div>/i);
      const text = stripHtml(contentMatch ? contentMatch[1] : cell);
      if (!text) continue;
      const lines = text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      if (!lines.length) continue;
      const firstLine = lines[0].replace(/^Prompted\s+/i, "").trim();
      entries.push({
        title: firstLine.slice(0, 72),
        summary: lines.slice(0, 3).join(" ").slice(0, 160),
        body: lines.join("\n\n"),
        time: "",
      });
    }
  }

  let imported = 0;
  const db = getDb();
  for (const entry of entries.slice(0, 500)) {
    const existing = db.prepare("SELECT id FROM conversations WHERE title = ?").get(entry.title);
    if (export_files) {
      await exportConversationFile({
        id: existing?.id || undefined,
        title: entry.title,
        folder_name,
        tags: ["Takeout"],
        summary: entry.summary,
        content_markdown: entry.body,
        format: "md",
      });
    } else {
      const conv = organizeConversation({
        id: existing?.id || undefined,
        title: entry.title,
        folder_name,
        tags: ["Takeout"],
        summary: entry.summary,
      });
      indexConversationContent(conv.id, entry.body);
    }
    imported += 1;
  }

  emitChange("all", "takeout_imported", null);
  return { ok: true, imported, total_parsed: entries.length, folder_name };
}

// ==================== BATCH CONVERSATION ACTIONS ====================

export function batchUpdateConversations({ ids = [], action, folder_id, tags }) {
  const db = getDb();
  const cleanIds = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (cleanIds.length === 0) {
    throw new Error("At least one conversation id is required");
  }

  const ts = nowIso();
  const updatedIds = [];

  if (action === "move") {
    let targetFolderId = null;
    if (folder_id && folder_id !== "__unfiled__") {
      const folder = db.prepare("SELECT id FROM folders WHERE id = ? OR name = ?").get(folder_id, folder_id);
      if (!folder) throw new Error("Target folder not found");
      targetFolderId = folder.id;
    }
    const stmt = db.prepare("UPDATE conversations SET folder_id = ?, updated_at = ? WHERE id = ?");
    for (const convId of cleanIds) {
      const info = stmt.run(targetFolderId, ts, convId);
      if (info.changes > 0) updatedIds.push(convId);
    }
  } else if (action === "add_tags" || action === "remove_tags") {
    const targetTags = normalizeTags(tags);
    if (targetTags.length === 0) {
      throw new Error("At least one tag is required");
    }
    const removeSet = new Set(targetTags.map((t) => t.toLowerCase()));
    const selStmt = db.prepare("SELECT id, tags FROM conversations WHERE id = ?");
    const updStmt = db.prepare("UPDATE conversations SET tags = ?, updated_at = ? WHERE id = ?");
    for (const convId of cleanIds) {
      const row = selStmt.get(convId);
      if (!row) continue;
      const current = parseJsonArray(row.tags);
      let nextTags;
      if (action === "add_tags") {
        nextTags = [...new Set([...current, ...targetTags])];
      } else {
        nextTags = current.filter((t) => !removeSet.has(t.toLowerCase()));
      }
      updStmt.run(JSON.stringify(nextTags), ts, convId);
      try {
        indexConversationContent(convId);
      } catch {
        // non-fatal
      }
      updatedIds.push(convId);
    }
  } else if (action === "star" || action === "unstar") {
    const val = action === "star" ? 1 : 0;
    const stmt = db.prepare("UPDATE conversations SET is_starred = ?, updated_at = ? WHERE id = ?");
    for (const convId of cleanIds) {
      const info = stmt.run(val, ts, convId);
      if (info.changes > 0) updatedIds.push(convId);
    }
  } else {
    throw new Error(`Unsupported batch action: ${action}`);
  }

  emitChange("conversations", `batch_${action}`, null);
  return { ok: true, action, updated: updatedIds.length, ids: updatedIds };
}

// ==================== FOLDER MERGED PROJECT DIGEST EXPORT ====================

function stripFrontmatter(md) {
  return String(md || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/m, "").trim();
}

export async function exportFolderDigest({
  folder_id,
  folder_name,
  include_subfolders = true,
  output_dir,
}) {
  const db = getDb();
  const allFolders = listFolders();
  let scopeName = "";
  let targetFolderIds = null;
  let starredOnly = false;
  let unfiledOnly = false;

  if (folder_id === "__all__") {
    scopeName = "All-Conversations";
  } else if (folder_id === "__starred__") {
    scopeName = "Starred";
    starredOnly = true;
  } else if (folder_id === "__unfiled__") {
    scopeName = "Unfiled";
    unfiledOnly = true;
  } else {
    const folder = folder_id
      ? db.prepare("SELECT * FROM folders WHERE id = ?").get(folder_id)
      : folder_name
        ? db.prepare("SELECT * FROM folders WHERE name = ?").get(String(folder_name).trim())
        : null;
    if (!folder) throw new Error("Target folder not found");
    scopeName = folder.name;
    targetFolderIds = new Set([folder.id]);
    if (include_subfolders) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const f of allFolders) {
          if (f.parent_id && targetFolderIds.has(f.parent_id) && !targetFolderIds.has(f.id)) {
            targetFolderIds.add(f.id);
            changed = true;
          }
        }
      }
    }
  }

  const allConvs = listConversations({ limit: 1000 });
  const matched = allConvs
    .filter((c) => {
      if (starredOnly) return c.is_starred;
      if (unfiledOnly) return !c.folder_id;
      if (targetFolderIds) return targetFolderIds.has(c.folder_id);
      return true;
    })
    .sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")));

  if (matched.length === 0) {
    throw new Error(`No conversations found in "${scopeName}" to merge`);
  }

  const allTags = [...new Set(matched.flatMap((c) => c.tags || []))];
  const generatedAt = nowIso();
  const datePrefix = generatedAt.slice(0, 10);

  const tocLines = matched.map((c, idx) => {
    const tagStr = c.tags.length ? ` (${c.tags.map((t) => `#${t}`).join(" ")})` : "";
    const subFolderStr = c.folder_name && c.folder_name !== scopeName ? ` · [${c.folder_name}]` : "";
    return `${idx + 1}. **${c.title}**${subFolderStr}${tagStr} — _${String(c.updated_at || "").slice(0, 10)}_`;
  });

  const sections = [];
  for (let i = 0; i < matched.length; i += 1) {
    const c = matched[i];
    const metaParts = [
      c.folder_name ? `文件夹：${c.folder_name}` : null,
      c.tags.length ? `标签：${c.tags.join(", ")}` : null,
      c.gemini_conv_id ? `会话 ID：\`${c.gemini_conv_id}\`` : null,
      c.updated_at ? `更新：${c.updated_at.slice(0, 10)}` : null,
    ].filter(Boolean);

    let body = "";
    if (c.export_path && fs.existsSync(c.export_path)) {
      try {
        const rawFile = await fsp.readFile(c.export_path, "utf8");
        body = stripFrontmatter(rawFile);
      } catch {
        body = "";
      }
    }
    if (!body) {
      body = c.summary ? `> 摘要：${c.summary}` : "_（该会话尚未导出详细正文）_";
    }

    sections.push(
      [
        `## ${i + 1}. ${c.title}`,
        metaParts.length ? `> ${metaParts.join(" | ")}` : "",
        "",
        body,
      ]
        .filter((line) => line !== "")
        .join("\n"),
    );
  }

  const frontmatter = [
    "---",
    `title: "${scopeName.replace(/"/g, '\\"')} - Project Digest"`,
    `folder: "${scopeName.replace(/"/g, '\\"')}"`,
    `conversation_count: ${matched.length}`,
    allTags.length ? `tags: [${allTags.map((t) => `"${t}"`).join(", ")}]` : null,
    `generated_at: "${generatedAt}"`,
    "---",
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");

  const markdown = [
    `${frontmatter}# ${scopeName} — Project Digest`,
    "",
    `> 共合并 **${matched.length}** 条会话（生成时间：${generatedAt}）`,
    "",
    "## 目录",
    "",
    ...tocLines,
    "",
    "---",
    "",
    sections.join("\n\n---\n\n"),
    "",
  ].join("\n");

  const dir = output_dir
    ? path.resolve(output_dir.replace(/^~(?=\/|$)/, os.homedir()))
    : getDefaultExportDir();
  await fsp.mkdir(dir, { recursive: true });
  const filename = `${datePrefix}_${safeFilename(scopeName)}_Project-Digest.md`;
  const fullPath = path.join(dir, filename);
  await fsp.writeFile(fullPath, markdown, "utf8");

  return {
    ok: true,
    export_path: fullPath,
    filename,
    folder_name: scopeName,
    conversation_count: matched.length,
    markdown,
  };
}

// ==================== PROMPT HISTORY ====================

export function addPromptHistory({ session_key = "", folder_id = "", content = "" } = {}) {
  const db = getDb();
  const clean = String(content || "").trim();
  if (!clean) return null;
  const sKey = String(session_key || "").trim();
  const fId = String(folder_id || "").trim();

  // Deduplicate consecutive identical content within the same session_key
  const latest = db
    .prepare("SELECT id, content FROM prompt_history WHERE session_key = ? ORDER BY created_at DESC LIMIT 1")
    .get(sKey);
  if (latest && latest.content === clean) {
    return {
      id: latest.id,
      session_key: sKey,
      folder_id: fId,
      content: clean,
      deduplicated: true,
    };
  }

  const id = makeId("hst");
  const ts = nowIso();
  db.prepare(
    `INSERT INTO prompt_history (id, session_key, folder_id, content, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, sKey, fId, clean, ts);

  // Retain most recent 500 entries
  db.exec(`
    DELETE FROM prompt_history
    WHERE id NOT IN (
      SELECT id FROM prompt_history ORDER BY created_at DESC LIMIT 500
    );
  `);

  return { id, session_key: sKey, folder_id: fId, content: clean, created_at: ts };
}

export function listPromptHistory({ session_key = "", limit = 50 } = {}) {
  const db = getDb();
  const maxRows = Math.max(1, Math.min(Number(limit) || 50, 200));
  const sKey = String(session_key || "").trim();
  const rows = sKey
    ? db
        .prepare("SELECT * FROM prompt_history WHERE session_key = ? OR session_key = '' ORDER BY created_at DESC LIMIT ?")
        .all(sKey, maxRows)
    : db.prepare("SELECT * FROM prompt_history ORDER BY created_at DESC LIMIT ?").all(maxRows);
  return rows.map((r) => ({
    id: r.id,
    session_key: r.session_key || "",
    folder_id: r.folder_id || "",
    content: r.content,
    created_at: r.created_at,
  }));
}

// ==================== SESSION DRAFTS ====================

export function getSessionDraft(session_key = "sess_default") {
  const db = getDb();
  const sKey = String(session_key || "sess_default").trim() || "sess_default";
  const row = db.prepare("SELECT * FROM session_drafts WHERE session_key = ?").get(sKey);
  if (!row) {
    return { session_key: sKey, content: "", attachments: [], updated_at: null };
  }
  let attachments = [];
  try {
    const parsed = JSON.parse(row.attachments_json || "[]");
    if (Array.isArray(parsed)) attachments = parsed;
  } catch {
    attachments = [];
  }
  return {
    session_key: row.session_key,
    content: row.content || "",
    attachments,
    updated_at: row.updated_at,
  };
}

export function saveSessionDraft(session_key = "sess_default", { content = "", attachments = [] } = {}) {
  const db = getDb();
  const sKey = String(session_key || "sess_default").trim() || "sess_default";
  const ts = nowIso();
  const safeAttachments = Array.isArray(attachments) ? attachments : [];
  db.prepare(
    `INSERT INTO session_drafts (session_key, content, attachments_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       content = excluded.content,
       attachments_json = excluded.attachments_json,
       updated_at = excluded.updated_at`,
  ).run(sKey, String(content || ""), JSON.stringify(safeAttachments), ts);
  return {
    session_key: sKey,
    content: String(content || ""),
    attachments: safeAttachments,
    updated_at: ts,
  };
}

// ==================== TURN CHECKPOINTS ====================

function formatCheckpointRow(row) {
  if (!row) return null;
  let files = [];
  try {
    const parsed = JSON.parse(row.files_json || "[]");
    if (Array.isArray(parsed)) files = parsed;
  } catch {
    files = [];
  }
  return {
    id: row.id,
    workspace_path: row.workspace_path,
    label: row.label || "",
    session_key: row.session_key || "",
    files,
    created_at: row.created_at,
  };
}

export function createCheckpoint({ workspace_path, label = "", session_key = "", files = [] }) {
  const db = getDb();
  const ws = String(workspace_path || "").trim();
  if (!ws) throw new Error("workspace_path is required");
  const id = makeId("chk");
  const ts = nowIso();
  const safeFiles = Array.isArray(files) ? files : [];
  db.prepare(
    `INSERT INTO checkpoints (id, workspace_path, label, session_key, files_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, ws, String(label || "").trim() || `Turn ${ts.slice(11, 19)}`, String(session_key || "").trim(), JSON.stringify(safeFiles), ts);
  const created = formatCheckpointRow(db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(id));
  emitChange("checkpoints", "created", created.id);
  return created;
}

export function appendFileToActiveCheckpoint({ workspace_path, file_path, snapshot_id, session_key = "" }) {
  const db = getDb();
  const ws = String(workspace_path || "").trim();
  if (!ws || !file_path || !snapshot_id) return null;
  // Reuse the latest checkpoint for this workspace if created within the last 10 minutes; otherwise open a new Turn Checkpoint
  const latest = db
    .prepare("SELECT * FROM checkpoints WHERE workspace_path = ? ORDER BY created_at DESC LIMIT 1")
    .get(ws);
  const tenMinAgo = Date.now() - 10 * 60 * 1000;
  let target = latest && Date.parse(latest.created_at) >= tenMinAgo ? formatCheckpointRow(latest) : null;
  if (!target) {
    target = createCheckpoint({
      workspace_path: ws,
      label: `编辑轮次 ${new Date().toTimeString().slice(0, 8)}`,
      session_key,
      files: [],
    });
  }
  const files = Array.isArray(target.files) ? [...target.files] : [];
  // Keep the EARLIEST pre-edit snapshot_id for each file in the turn so rolling back restores the whole turn cleanly
  if (!files.some((f) => f.path === file_path)) {
    files.push({ path: file_path, snapshot_id, recorded_at: nowIso() });
    db.prepare("UPDATE checkpoints SET files_json = ? WHERE id = ?").run(JSON.stringify(files), target.id);
    target.files = files;
    emitChange("checkpoints", "updated", target.id);
  }
  return target;
}

export function listCheckpoints(workspace_path = "", limit = 20) {
  const db = getDb();
  const maxRows = Math.max(1, Math.min(Number(limit) || 20, 100));
  const ws = String(workspace_path || "").trim();
  const rows = ws
    ? db
        .prepare("SELECT * FROM checkpoints WHERE workspace_path = ? ORDER BY created_at DESC LIMIT ?")
        .all(ws, maxRows)
    : db.prepare("SELECT * FROM checkpoints ORDER BY created_at DESC LIMIT ?").all(maxRows);
  return rows.map(formatCheckpointRow);
}

export function getCheckpointById(id) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(String(id || "").trim());
  return formatCheckpointRow(row);
}

// ==================== QUEUE VERIFY GATE RUNS ====================

const VALID_GATE_STATUSES = new Set(["idle", "verifying", "passed", "retrying", "blocked"]);

export function getQueueRun(session_key = "sess_default") {
  const db = getDb();
  const sKey = String(session_key || "sess_default").trim() || "sess_default";
  const row = db.prepare("SELECT * FROM queue_runs WHERE session_key = ?").get(sKey);
  if (!row) {
    return {
      session_key: sKey,
      verify_cmd: "",
      verify_cwd: "",
      max_retries: 2,
      retry_count: 0,
      gate_status: "idle",
      last_output: "",
      updated_at: null,
    };
  }
  return {
    session_key: row.session_key,
    verify_cmd: row.verify_cmd || "",
    verify_cwd: row.verify_cwd || "",
    max_retries: Math.max(0, Math.min(3, Number(row.max_retries ?? 2))),
    retry_count: Math.max(0, Number(row.retry_count || 0)),
    gate_status: VALID_GATE_STATUSES.has(row.gate_status) ? row.gate_status : "idle",
    last_output: row.last_output || "",
    updated_at: row.updated_at,
  };
}

export function upsertQueueRun(session_key = "sess_default", patch = {}) {
  const db = getDb();
  const sKey = String(session_key || "sess_default").trim() || "sess_default";
  const cur = getQueueRun(sKey);
  const nextCmd = patch.verify_cmd !== undefined ? String(patch.verify_cmd || "").trim() : cur.verify_cmd;
  const nextCwd = patch.verify_cwd !== undefined ? String(patch.verify_cwd || "").trim() : cur.verify_cwd;
  const rawMax = patch.max_retries !== undefined ? Number(patch.max_retries) : cur.max_retries;
  const nextMax = Number.isFinite(rawMax) ? Math.max(0, Math.min(3, Math.round(rawMax))) : cur.max_retries;
  const rawRetry = patch.retry_count !== undefined ? Number(patch.retry_count) : cur.retry_count;
  const nextRetry = Number.isFinite(rawRetry) ? Math.max(0, Math.round(rawRetry)) : cur.retry_count;
  const nextStatus =
    patch.gate_status && VALID_GATE_STATUSES.has(patch.gate_status) ? patch.gate_status : cur.gate_status;
  const nextOutput = patch.last_output !== undefined ? String(patch.last_output || "") : cur.last_output;
  const ts = nowIso();

  db.prepare(
    `INSERT INTO queue_runs (session_key, verify_cmd, verify_cwd, max_retries, retry_count, gate_status, last_output, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       verify_cmd = excluded.verify_cmd,
       verify_cwd = excluded.verify_cwd,
       max_retries = excluded.max_retries,
       retry_count = excluded.retry_count,
       gate_status = excluded.gate_status,
       last_output = excluded.last_output,
       updated_at = excluded.updated_at`,
  ).run(sKey, nextCmd, nextCwd, nextMax, nextRetry, nextStatus, nextOutput, ts);

  const updated = getQueueRun(sKey);
  emitChange("queue_runs", "updated", sKey);
  return updated;
}

// ==================== INTEL / DAILY AI NEWS ====================

const VALID_INTEL_TABS = new Set(["hot", "official", "github", "forum"]);
const VALID_INTEL_STATES = new Set(["unread", "read", "kept", "deleted"]);

function parseJsonObject(raw) {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function formatIntelRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tab_group: row.tab_group,
    sub_group: row.sub_group || "",
    origin_channel: row.origin_channel || "direct",
    source_label: row.source_label || "",
    source_kind: row.source_kind || "media",
    canonical_url: row.canonical_url,
    url: row.url,
    context_url: row.context_url || "",
    title: row.title,
    title_zh: row.title_zh || "",
    summary: row.summary || "",
    one_liner: row.one_liner || "",
    dev_score: Number(row.dev_score || 0),
    tags: parseJsonArray(row.tags_json),
    action_hint: row.action_hint || "",
    process_status: row.process_status || "pending",
    summarized_at: row.summarized_at || null,
    language: row.language || "",
    version: row.version || "",
    rank_num: Number(row.rank_num || 0),
    metrics: parseJsonObject(row.metrics_json),
    cross_source_count: Number(row.cross_source_count || 1),
    day_key: row.day_key,
    published_at: row.published_at,
    fetched_at: row.fetched_at,
    user_state: VALID_INTEL_STATES.has(row.user_state) ? row.user_state : "unread",
    read_at: row.read_at || null,
    kept_at: row.kept_at || null,
    deleted_at: row.deleted_at || null,
  };
}

export function countIntelItems() {
  const db = getDb();
  const row = db.prepare("SELECT COUNT(*) AS cnt FROM intel_items WHERE user_state != 'deleted'").get();
  return Number(row?.cnt || 0);
}

export function getIntelItemById(id) {
  const db = getDb();
  const numId = Number(id);
  if (!Number.isFinite(numId) || numId <= 0) return null;
  const row = db.prepare("SELECT * FROM intel_items WHERE id = ?").get(numId);
  return formatIntelRow(row);
}

export function getIntelTabCounts() {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT tab_group, user_state, COUNT(*) AS cnt
       FROM intel_items
       WHERE user_state != 'deleted'
       GROUP BY tab_group, user_state`,
    )
    .all();

  const counts = {
    hot: { unread: 0, total: 0 },
    official: { unread: 0, total: 0 },
    github: { unread: 0, total: 0 },
    forum: { unread: 0, total: 0 },
    kept: { unread: 0, total: 0 },
  };

  for (const r of rows) {
    const cnt = Number(r.cnt || 0);
    const tab = VALID_INTEL_TABS.has(r.tab_group) ? r.tab_group : "hot";
    counts[tab].total += cnt;
    if (r.user_state === "unread") {
      counts[tab].unread += cnt;
    }
    if (r.user_state === "kept") {
      counts.kept.total += cnt;
    }
  }

  const totalUnread =
    counts.hot.unread + counts.official.unread + counts.github.unread + counts.forum.unread;

  return { tab_counts: counts, total_unread: totalUnread };
}

/**
 * Batch upsert normalized intel items into SQLite.
 * CRITICAL: Items with user_state = 'deleted' are strictly skipped to prevent resurrection.
 * Existing read/kept states are strictly preserved across refreshes.
 */
export function upsertIntelItems(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { inserted: 0, updated: 0, skipped_deleted: 0 };
  }
  const db = getDb();
  const now = nowIso();

  const findStmt = db.prepare(
    `SELECT id, user_state, summary, context_url, metrics_json, rank_num,
            cross_source_count, source_label, origin_channel, tab_group, sub_group, language, version
     FROM intel_items
     WHERE canonical_url = ?`,
  );

  const insertStmt = db.prepare(
    `INSERT INTO intel_items (
      tab_group, sub_group, origin_channel, source_label, source_kind,
      canonical_url, url, context_url, title, summary,
      language, version, rank_num, metrics_json, cross_source_count,
      day_key, published_at, fetched_at, user_state
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread')`,
  );

  const updateStmt = db.prepare(
    `UPDATE intel_items
     SET summary = ?,
         context_url = ?,
         metrics_json = ?,
         rank_num = ?,
         cross_source_count = ?,
         language = ?,
         version = ?,
         fetched_at = ?
     WHERE id = ?`,
  );

  let inserted = 0;
  let updated = 0;
  let skippedDeleted = 0;

  db.exec("BEGIN");
  try {
    for (const raw of items) {
      const canonical = String(raw?.canonical_url || "").trim();
      const title = String(raw?.title || "").trim();
      const url = String(raw?.url || canonical).trim();
      if (!canonical || !title || !url) continue;

      const tabGroup = VALID_INTEL_TABS.has(raw.tab_group) ? raw.tab_group : "hot";
      const subGroup = String(raw.sub_group || "").trim();
      const originChannel = raw.origin_channel === "aihot" ? "aihot" : "direct";
      const sourceLabel = String(raw.source_label || "AI 资讯").trim();
      const sourceKind = String(raw.source_kind || "media").trim();
      const contextUrl = String(raw.context_url || "").trim();
      const summary = String(raw.summary || "").trim();
      const language = String(raw.language || "").trim();
      const version = String(raw.version || "").trim();
      const rankNum = Number.isFinite(Number(raw.rank_num)) ? Number(raw.rank_num) : 0;
      const metricsObj = parseJsonObject(raw.metrics);
      const dayKey = String(raw.day_key || now.slice(0, 10)).slice(0, 10);
      const publishedAt = String(raw.published_at || now);

      const existing = findStmt.get(canonical);
      if (existing) {
        if (existing.user_state === "deleted") {
          skippedDeleted += 1;
          continue;
        }
        const mergedMetrics = {
          ...parseJsonObject(existing.metrics_json),
          ...metricsObj,
        };
        const nextSummary = summary.length > String(existing.summary || "").length ? summary : (existing.summary || summary);
        const nextContextUrl = contextUrl || existing.context_url || "";
        const nextRank = rankNum > 0 ? rankNum : Number(existing.rank_num || 0);
        const nextLang = language || existing.language || "";
        const nextVersion = version || existing.version || "";
        const sameSource = String(existing.source_label || "").toLowerCase() === sourceLabel.toLowerCase();
        const nextCross = sameSource
          ? Number(existing.cross_source_count || 1)
          : Math.min(20, Number(existing.cross_source_count || 1) + 1);

        updateStmt.run(
          nextSummary,
          nextContextUrl,
          JSON.stringify(mergedMetrics),
          nextRank,
          nextCross,
          nextLang,
          nextVersion,
          now,
          existing.id,
        );
        updated += 1;
      } else {
        insertStmt.run(
          tabGroup,
          subGroup,
          originChannel,
          sourceLabel,
          sourceKind,
          canonical,
          url,
          contextUrl,
          title,
          summary,
          language,
          version,
          rankNum,
          JSON.stringify(metricsObj),
          Math.max(1, Number(raw.cross_source_count || 1)),
          dayKey,
          publishedAt,
          now,
        );
        inserted += 1;
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  if (inserted > 0) {
    emitChange("intel_items", "synced");
  }
  return { inserted, updated, skipped_deleted: skippedDeleted };
}

export function upsertIntelDailyBrief(brief) {
  if (!brief || !brief.day_key || (!brief.headline && !brief.lead_paragraph)) return null;
  const db = getDb();
  const ts = nowIso();
  db.prepare(
    `INSERT INTO intel_daily_briefs (day_key, headline, lead_paragraph, sections_json, url, source, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(day_key) DO UPDATE SET
       headline = excluded.headline,
       lead_paragraph = excluded.lead_paragraph,
       sections_json = excluded.sections_json,
       url = excluded.url,
       source = excluded.source,
       fetched_at = excluded.fetched_at`,
  ).run(
    String(brief.day_key).slice(0, 10),
    String(brief.headline || "").trim(),
    String(brief.lead_paragraph || "").trim(),
    JSON.stringify(Array.isArray(brief.sections) ? brief.sections : []),
    String(brief.url || "https://aihot.news"),
    String(brief.source || "aihot"),
    ts,
  );
  return getLatestIntelDailyBrief();
}

export function getLatestIntelDailyBrief() {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM intel_daily_briefs ORDER BY day_key DESC LIMIT 1")
    .get();
  if (!row) return null;
  let sections = [];
  try {
    const parsed = JSON.parse(row.sections_json || "[]");
    if (Array.isArray(parsed)) sections = parsed;
  } catch {
    sections = [];
  }
  return {
    date: row.day_key,
    day_key: row.day_key,
    lead_title: row.headline,
    lead_paragraph: row.lead_paragraph || "",
    sections,
    url: row.url || "https://aihot.news",
    source: row.source || "aihot",
    fetched_at: row.fetched_at,
  };
}

/**
 * List intel items grouped by local day_key (DESC) and ordered by published_at DESC.
 */
export function listIntelFeed({
  tab = "hot",
  onlyUnread = false,
  subGroup = "",
  language = "",
  query = "",
  limit = 260,
} = {}) {
  const db = getDb();
  const normTab = tab === "kept" ? "kept" : (VALID_INTEL_TABS.has(tab) ? tab : "hot");
  const maxRows = Math.max(10, Math.min(600, Number(limit || 260)));

  const clauses = [];
  const params = [];

  if (normTab === "kept") {
    clauses.push("user_state = 'kept'");
  } else {
    clauses.push("tab_group = ?");
    params.push(normTab);
    if (onlyUnread) {
      clauses.push("user_state = 'unread'");
    } else {
      clauses.push("user_state != 'deleted'");
    }
  }

  const sub = String(subGroup || "").trim();
  if (sub && sub !== "all") {
    const subParts = sub
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (subParts.length === 1) {
      clauses.push("sub_group = ?");
      params.push(subParts[0]);
    } else if (subParts.length > 1) {
      clauses.push(`sub_group IN (${subParts.map(() => "?").join(", ")})`);
      params.push(...subParts);
    }
  }

  const lang = String(language || "").trim();
  if (lang && lang !== "all") {
    clauses.push("LOWER(language) = LOWER(?)");
    params.push(lang);
  }

  const q = String(query || "").trim();
  if (q) {
    const like = `%${q}%`;
    clauses.push(
      "(title LIKE ? OR title_zh LIKE ? OR summary LIKE ? OR one_liner LIKE ? OR source_label LIKE ? OR language LIKE ? OR version LIKE ?)",
    );
    params.push(like, like, like, like, like, like, like);
  }

  const sql = `
    SELECT * FROM intel_items
    WHERE ${clauses.join(" AND ")}
    ORDER BY day_key DESC, published_at DESC, id DESC
    LIMIT ?
  `;
  params.push(maxRows);

  const rows = db.prepare(sql).all(...params).map(formatIntelRow);

  const dayMap = new Map();
  for (const item of rows) {
    let bucket = dayMap.get(item.day_key);
    if (!bucket) {
      bucket = {
        day_key: item.day_key,
        total: 0,
        unread_count: 0,
        items: [],
      };
      dayMap.set(item.day_key, bucket);
    }
    bucket.items.push(item);
    bucket.total += 1;
    if (item.user_state === "unread") {
      bucket.unread_count += 1;
    }
  }

  const { tab_counts, total_unread } = getIntelTabCounts();

  return {
    tab: normTab,
    total_items: rows.length,
    total_unread,
    tab_counts,
    days: [...dayMap.values()],
  };
}

export function updateIntelItemState(id, nextState) {
  const db = getDb();
  const numId = Number(id);
  const state = String(nextState || "").trim().toLowerCase();
  if (!Number.isFinite(numId) || numId <= 0 || !VALID_INTEL_STATES.has(state)) {
    return { ok: false, error: "Invalid intel item id or state" };
  }
  const existing = db.prepare("SELECT * FROM intel_items WHERE id = ?").get(numId);
  if (!existing) {
    return { ok: false, error: "Intel item not found" };
  }
  const ts = nowIso();
  const readAt = state === "read" || state === "kept" ? (existing.read_at || ts) : (state === "unread" ? null : existing.read_at);
  const keptAt = state === "kept" ? ts : (state === "deleted" ? existing.kept_at : null);
  const deletedAt = state === "deleted" ? ts : null;

  db.prepare(
    `UPDATE intel_items
     SET user_state = ?, read_at = ?, kept_at = ?, deleted_at = ?
     WHERE id = ?`,
  ).run(state, readAt, keptAt, deletedAt, numId);

  const item = getIntelItemById(numId);
  const { tab_counts, total_unread } = getIntelTabCounts();
  emitChange("intel_items", `state_${state}`, String(numId));
  return { ok: true, item, tab_counts, total_unread };
}

export function markIntelDayRead(dayKey, tabGroup = "") {
  const db = getDb();
  const dk = String(dayKey || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) {
    return { ok: false, error: "Invalid day_key format (expected YYYY-MM-DD)" };
  }
  const ts = nowIso();
  let info;
  if (tabGroup && VALID_INTEL_TABS.has(tabGroup)) {
    info = db
      .prepare(
        `UPDATE intel_items
         SET user_state = 'read', read_at = COALESCE(read_at, ?)
         WHERE day_key = ? AND tab_group = ? AND user_state = 'unread'`,
      )
      .run(ts, dk, tabGroup);
  } else {
    info = db
      .prepare(
        `UPDATE intel_items
         SET user_state = 'read', read_at = COALESCE(read_at, ?)
         WHERE day_key = ? AND user_state = 'unread'`,
      )
      .run(ts, dk);
  }
  const { tab_counts, total_unread } = getIntelTabCounts();
  emitChange("intel_items", "mark_day_read", dk);
  return {
    ok: true,
    day_key: dk,
    updated_count: Number(info?.changes || 0),
    tab_counts,
    total_unread,
  };
}

export function pruneOldIntelItems({ readDays = 90, deletedDays = 180 } = {}) {
  const db = getDb();
  const readCutoff = new Date(Date.now() - Math.max(7, Number(readDays || 90)) * 86400_000).toISOString();
  const deletedCutoff = new Date(Date.now() - Math.max(30, Number(deletedDays || 180)) * 86400_000).toISOString();
  // Kept items are NEVER pruned.
  const r1 = db
    .prepare("DELETE FROM intel_items WHERE user_state = 'read' AND fetched_at < ?")
    .run(readCutoff);
  const r2 = db
    .prepare("DELETE FROM intel_items WHERE user_state = 'deleted' AND COALESCE(deleted_at, fetched_at) < ?")
    .run(deletedCutoff);
  return {
    pruned_read: Number(r1?.changes || 0),
    pruned_deleted: Number(r2?.changes || 0),
  };
}

const VALID_PROCESS_STATUSES = new Set(["pending", "ready", "fallback", "skipped"]);

export function listIntelItemsNeedingSummary({
  tabs = ["official", "github", "forum"],
  limit = 50,
  includeFallback = false,
} = {}) {
  const db = getDb();
  const validTabs = (Array.isArray(tabs) ? tabs : ["official", "github", "forum"]).filter((t) =>
    VALID_INTEL_TABS.has(t),
  );
  if (!validTabs.length) return [];
  const statuses = includeFallback ? ["pending", "fallback"] : ["pending"];
  const maxRows = Math.max(1, Math.min(200, Number(limit || 50)));
  const sql = `
    SELECT * FROM intel_items
    WHERE user_state != 'deleted'
      AND tab_group IN (${validTabs.map(() => "?").join(", ")})
      AND (title_zh IS NULL OR title_zh = '')
      AND (one_liner IS NULL OR one_liner = '')
      AND process_status IN (${statuses.map(() => "?").join(", ")})
    ORDER BY day_key DESC, published_at DESC, id DESC
    LIMIT ?
  `;
  return db
    .prepare(sql)
    .all(...validTabs, ...statuses, maxRows)
    .map(formatIntelRow);
}

export function applyIntelSummaries(summaries = []) {
  if (!Array.isArray(summaries) || summaries.length === 0) return 0;
  const db = getDb();
  const ts = nowIso();
  const stmt = db.prepare(
    `UPDATE intel_items
     SET title_zh = ?,
         one_liner = ?,
         dev_score = ?,
         tags_json = ?,
         action_hint = ?,
         process_status = 'ready',
         summarized_at = ?
     WHERE id = ?`,
  );

  let updated = 0;
  db.exec("BEGIN");
  try {
    for (const s of summaries) {
      const id = Number(s?.id);
      const titleZh = String(s?.title_zh || "").trim();
      const oneLiner = String(s?.one_liner || "").trim();
      if (!Number.isFinite(id) || id <= 0 || (!titleZh && !oneLiner)) continue;
      const score = Number.isFinite(Number(s?.dev_score))
        ? Math.max(0, Math.min(10, Math.round(Number(s.dev_score))))
        : 0;
      const tagsJson = JSON.stringify(normalizeTags(s?.tags || []).slice(0, 4));
      const actionHint = String(s?.action_hint || "").trim();
      const info = stmt.run(titleZh, oneLiner, score, tagsJson, actionHint, ts, id);
      updated += Number(info?.changes || 0);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }

  if (updated > 0) {
    emitChange("intel_items", "summarized");
  }
  return updated;
}

export function markIntelItemsProcessStatus(ids = [], status = "fallback") {
  if (!Array.isArray(ids) || ids.length === 0) return 0;
  const normStatus = VALID_PROCESS_STATUSES.has(status) ? status : "fallback";
  const cleanIds = ids.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
  if (!cleanIds.length) return 0;
  const db = getDb();
  const sql = `UPDATE intel_items SET process_status = ? WHERE id IN (${cleanIds.map(() => "?").join(", ")})`;
  const info = db.prepare(sql).run(normStatus, ...cleanIds);
  return Number(info?.changes || 0);
}

export function getIntelSummaryStats(todayDayKey = "") {
  const db = getDb();
  const dayPrefix = String(todayDayKey || nowIso().slice(0, 10)).slice(0, 10);
  const rows = db
    .prepare(
      `SELECT process_status, COUNT(*) AS cnt
       FROM intel_items
       WHERE user_state != 'deleted'
         AND tab_group IN ('official', 'github', 'forum')
       GROUP BY process_status`,
    )
    .all();

  let pendingEnglish = 0;
  let readyCount = 0;
  let fallbackCount = 0;
  for (const r of rows) {
    const cnt = Number(r.cnt || 0);
    if (r.process_status === "pending") pendingEnglish += cnt;
    else if (r.process_status === "ready") readyCount += cnt;
    else if (r.process_status === "fallback") fallbackCount += cnt;
  }

  let startUtcIso;
  const parsedDay = String(todayDayKey || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (parsedDay) {
    startUtcIso = new Date(
      Number(parsedDay[1]),
      Number(parsedDay[2]) - 1,
      Number(parsedDay[3]),
    ).toISOString();
  } else {
    startUtcIso = new Date(Date.now() - 24 * 3600_000).toISOString();
  }

  const todayRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM intel_items
       WHERE summarized_at IS NOT NULL AND summarized_at >= ?`,
    )
    .get(startUtcIso);

  return {
    pending_english: pendingEnglish,
    ready_count: readyCount,
    fallback_count: fallbackCount,
    today_summarized: Number(todayRow?.cnt || 0),
  };
}
