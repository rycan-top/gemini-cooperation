import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { resolveGit, homeDir, expandTilde } from "../platform.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { makeSessionKeyFromTitle } from "./gemini_store.js";
import { getSetting } from "./db_sync.js";
import { removeConversationFromFts, indexConversationContent, stripHtml } from "./db_search.js";
import {
  appendQueueAttachmentSections,
  buildQueueAttachmentSection,
  normalizeQueueFileAttachments,
} from "./queue_attachments.js";

const execFileAsync = promisify(execFile);

export const cooperationEvents = new EventEmitter();
cooperationEvents.setMaxListeners(50);

const DEFAULT_DB_DIR = path.join(homeDir(), ".gemini-cooperation");
const DEFAULT_EXPORT_DIR = path.join(homeDir(), "Documents", "GeminiExports");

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
    return path.resolve(expandTilde(process.env.GEMINI_COOPERATION_EXPORT_DIR));
  }
  try {
    const custom = getSetting("export_dir", "");
    if (custom) {
      return path.resolve(expandTilde(custom));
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

export function nowIso() {
  return new Date().toISOString();
}

export function makeId(prefix) {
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
  if (!queueCols.some((col) => col.name === "attachments_json")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]';");
  }
  // Phase 4 per-item Verify Gate self-healing fields (old rows get defaults:
  // no verify_cmd = gate off, max_retries 3, retry_count 0).
  if (!queueCols.some((col) => col.name === "verify_cmd")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN verify_cmd TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "verify_cwd")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN verify_cwd TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "max_retries")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 3;");
  }
  if (!queueCols.some((col) => col.name === "retry_count")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;");
  }
  if (!queueCols.some((col) => col.name === "verify_status")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN verify_status TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "verify_snapshot")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN verify_snapshot TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "verify_fingerprint")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN verify_fingerprint TEXT NOT NULL DEFAULT '';");
  }
  if (!queueCols.some((col) => col.name === "is_paused")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN is_paused INTEGER NOT NULL DEFAULT 0;");
  }
  if (!queueCols.some((col) => col.name === "target_channel")) {
    db.exec("ALTER TABLE queue_items ADD COLUMN target_channel TEXT NOT NULL DEFAULT '';");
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

export function emitChange(entity, action, id = null) {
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
    existing = normalizedGeminiId
      ? db
          .prepare("SELECT * FROM conversations WHERE session_key = ? AND (gemini_conv_id IS NULL OR gemini_conv_id = '')")
          .get(normalizedSessionKey)
      : db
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
    // When Gemini auto-renames a conversation (same gemini_conv_id, new title/session_key),
    // keep active AND completed queue items in sync so they don't stay orphaned under the stale/generic title.
    if (
      cleanGeminiId &&
      (nextSessionKey !== existing.session_key || nextTitle !== existing.title)
    ) {
      try {
        const resSync = db
          .prepare(
            `UPDATE queue_items
             SET session_key = ?, session_title = ?, updated_at = ?
             WHERE status IN ('pending', 'in_progress', 'sent', 'done')
               AND (gemini_conv_id = ? OR (? != '' AND ? != 'sess_default' AND session_key = ?))`,
          )
          .run(
            nextSessionKey,
            nextTitle,
            ts,
            cleanGeminiId,
            existing.session_key || "",
            existing.session_key || "",
            existing.session_key || "",
          );
        if (resSync?.changes > 0) {
          emitChange("queue", "session_renamed", cleanGeminiId);
        }
      } catch {
        // non-fatal queue sync
      }
    }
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

const GENERIC_WEB_QUEUE_TITLES = new Set([
  "",
  "gemini 网页版",
  "gemini 网页版（新会话）",
  "gemini web",
  "gemini web (new chat)",
  "新对话",
  "新建对话",
  "新会话",
  "默认会话",
  "gemini",
  "google gemini",
]);

export function isGenericQueueSessionTitle(title) {
  return GENERIC_WEB_QUEUE_TITLES.has(String(title || "").trim().toLowerCase());
}

/**
 * Backfill real conversation titles onto Gemini Web queue items (including completed/sent
 * items) once the real chat title and conv_id become known.
 *
 * Pass 1 (exact match, any age): updates any queue item already bound to `gemini_conv_id`
 *   or `session_key` (`web:<conv_id>`) whose title is missing, generic, or stale.
 * Pass 2 (active new-chat placeholder, recent window): when `active === true`, binds
 *   recent generic web placeholder items (`sess_gemini_web` / `web_new` with empty
 *   `gemini_conv_id`) to this newly active web conversation so message #1 merges into
 *   the same group as message #2+.
 */
export function backfillWebQueueSessionTitle({
  gemini_conv_id = "",
  session_key = "",
  session_title = "",
  active = false,
  windowMs = 15 * 60 * 1000,
  nowMs = Date.now(),
} = {}) {
  const cleanTitle = String(session_title || "").trim();
  if (!cleanTitle || isGenericQueueSessionTitle(cleanTitle)) {
    return { updated: 0 };
  }
  const cleanConvId = String(gemini_conv_id || "").trim();
  const targetKey = String(session_key || "").trim() || (cleanConvId ? `web:${cleanConvId}` : "");
  if (!cleanConvId && !targetKey) {
    return { updated: 0 };
  }

  const db = getDb();
  const ts = nowIso();
  let totalUpdated = 0;

  // Pass 1: exact match by gemini_conv_id or session_key (covers all historical items with an ID)
  const exactRes = db
    .prepare(
      `UPDATE queue_items
       SET session_key = CASE WHEN ? != '' THEN ? ELSE session_key END,
           gemini_conv_id = CASE WHEN ? != '' THEN ? ELSE gemini_conv_id END,
           session_title = ?,
           updated_at = ?
       WHERE (
         (? != '' AND gemini_conv_id = ?)
         OR (? != '' AND ? != 'sess_default' AND session_key = ?)
       )
       AND (
         session_title != ?
         OR (? != '' AND gemini_conv_id != ?)
         OR (? != '' AND session_key != ?)
       )`,
    )
    .run(
      targetKey, targetKey,
      cleanConvId, cleanConvId,
      cleanTitle,
      ts,
      cleanConvId, cleanConvId,
      targetKey, targetKey, targetKey,
      cleanTitle,
      cleanConvId, cleanConvId,
      targetKey, targetKey,
    );
  totalUpdated += Number(exactRes?.changes || 0);

  // Pass 2: active web new-chat placeholder items (sent before Gemini Web assigned /app/<id> & title)
  if (active) {
    const cutoffIso = new Date(nowMs - Math.max(60_000, Number(windowMs) || 15 * 60 * 1000)).toISOString();
    const candidates = db
      .prepare(
        `SELECT id, session_key, session_title, gemini_conv_id, target_channel, created_at, updated_at
         FROM queue_items
         WHERE (gemini_conv_id IS NULL OR gemini_conv_id = '')
           AND (
             target_channel = 'web'
             OR session_key IN ('sess_gemini_web', 'web_new')
           )
           AND (updated_at >= ? OR created_at >= ?)`,
      )
      .all(cutoffIso, cutoffIso);

    const updateStmt = db.prepare(
      `UPDATE queue_items
       SET session_key = ?, session_title = ?, gemini_conv_id = ?, updated_at = ?
       WHERE id = ?`,
    );
    for (const row of candidates) {
      if (!isGenericQueueSessionTitle(row.session_title) && row.session_key !== "sess_gemini_web" && row.session_key !== "web_new") {
        continue;
      }
      const r = updateStmt.run(targetKey, cleanTitle, cleanConvId, ts, row.id);
      totalUpdated += Number(r?.changes || 0);
    }
  }

  if (totalUpdated > 0) {
    emitChange("queue", "session_renamed", cleanConvId || targetKey);
  }
  return { updated: totalUpdated };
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

/**
 * Merge & remove ghost conversation rows that lack a real `gemini_conv_id`
 * whenever a real row (with non-empty `gemini_conv_id`) already exists for the
 * same `session_key` or normalized title. Preserves any folder/tags/star/summary
 * metadata from the ghost row; never merges two distinct real `gemini_conv_id`s.
 */
export function dedupeGhostConversations() {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM conversations ORDER BY updated_at DESC").all();
  const realByKey = new Map();
  const realByTitle = new Map();
  for (const r of rows) {
    const cid = String(r.gemini_conv_id || "").trim();
    if (!cid) continue;
    const sk = String(r.session_key || "").trim();
    const tl = String(r.title || "").trim().toLowerCase();
    if (sk && sk !== "sess_default" && !realByKey.has(sk)) realByKey.set(sk, r);
    if (tl && !realByTitle.has(tl)) realByTitle.set(tl, r);
  }
  let merged = 0;
  for (const r of rows) {
    if (String(r.gemini_conv_id || "").trim()) continue;
    const sk = String(r.session_key || "").trim();
    const tl = String(r.title || "").trim().toLowerCase();
    const real = (sk && sk !== "sess_default" ? realByKey.get(sk) : null) || (tl ? realByTitle.get(tl) : null);
    if (!real || real.id === r.id) continue;

    // Preserve any user-curated metadata from the ghost onto the real row if missing
    const mergedFolder = real.folder_id || r.folder_id || null;
    const realTags = parseJsonArray(real.tags);
    const ghostTags = parseJsonArray(r.tags);
    const mergedTags = normalizeTags([...realTags, ...ghostTags]);
    const mergedStar = real.is_starred || r.is_starred ? 1 : 0;
    const mergedSummary = String(real.summary || "").trim() || String(r.summary || "").trim();
    const mergedExport = String(real.export_path || "").trim() || String(r.export_path || "").trim();
    const needsUpdate =
      mergedFolder !== real.folder_id ||
      mergedTags.length !== realTags.length ||
      mergedStar !== real.is_starred ||
      mergedSummary !== (real.summary || "") ||
      mergedExport !== (real.export_path || "");
    if (needsUpdate) {
      db.prepare(
        "UPDATE conversations SET folder_id = ?, tags = ?, is_starred = ?, summary = ?, export_path = ? WHERE id = ?",
      ).run(mergedFolder, JSON.stringify(mergedTags), mergedStar, mergedSummary, mergedExport, real.id);
      real.folder_id = mergedFolder;
      real.tags = JSON.stringify(mergedTags);
      real.is_starred = mergedStar;
      real.summary = mergedSummary;
      real.export_path = mergedExport;
    }
    db.prepare("DELETE FROM conversations WHERE id = ?").run(r.id);
    try { removeConversationFromFts(r.id); } catch {}
    merged += 1;
  }
  if (merged > 0) emitChange("conversations", "deduped", null);
  return { merged };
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
  const dir = output_dir ? path.resolve(expandTilde(output_dir)) : getDefaultExportDir();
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

// ==================== extracted to db_sync.js (P1-3) ====================
export {
  exportBundle,
  importBundle,
  getDefaultSyncPath,
  detectGitProvider,
  isGitRepoUrl,
  isGitHubRepoUrl,
  getSyncInfo,
  syncPush,
  syncPull,
  getSetting,
  setSetting,
  getAllSettings,
} from "./db_sync.js";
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

function getQueueFilesDir() {
  const dir = path.join(path.dirname(getCooperationDbPath()), "queue-files");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function parseStoredQueueAttachments(row) {
  let parsed = [];
  if (row?.attachments_json) {
    try {
      const arr = JSON.parse(row.attachments_json);
      if (Array.isArray(arr)) parsed = arr;
    } catch {
      parsed = [];
    }
  }
  return parsed
    .filter((e) => e && typeof e === "object" && String(e.name || "").trim())
    .map((e) => ({
      path: String(e.path || ""),
      name: String(e.name),
      ext: String(e.ext || ""),
      size: Number(e.size || 0),
      cleaned: Boolean(e.cleaned),
    }));
}

function saveQueueAttachmentFile(id, att, index, uniqueTag = "") {
  const suffix = uniqueTag ? `_${uniqueTag}_${index}` : `_${index}`;
  const safeExt = att.ext ? `.${att.ext}` : ".txt";
  const outPath = path.join(getQueueFilesDir(), `${id}${suffix}${safeExt}`);
  fs.writeFileSync(outPath, att.buffer);
  return { path: outPath, name: att.name, ext: att.ext, size: att.size, cleaned: false };
}

function removeQueueAttachmentFile(attPath) {
  if (!attPath) return;
  try {
    const dir = getQueueFilesDir();
    const resolved = path.resolve(attPath);
    if (resolved.startsWith(dir + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // ignore cleanup error
  }
}

function removeAllQueueRowAttachments(row) {
  if (!row) return;
  for (const att of parseStoredQueueAttachments(row)) {
    removeQueueAttachmentFile(att.path);
  }
}

/** Inline sections for a queue item's file attachments, ready to append to the message. */
export function readQueueItemAttachmentSections(id) {
  const db = getDb();
  const row = db.prepare("SELECT attachments_json FROM queue_items WHERE id = ?").get(id);
  if (!row) return [];
  const sections = [];
  for (const att of parseStoredQueueAttachments(row)) {
    if (att.cleaned || !att.path || !fs.existsSync(att.path)) continue;
    try {
      sections.push(buildQueueAttachmentSection(att.name, fs.readFileSync(att.path, "utf8")));
    } catch {
      // skip unreadable attachment; metadata stays visible in the queue UI
    }
  }
  return sections;
}

/** Compose the exact text delivered to Gemini for a queue item (content + file sections). */
export function composeQueueItemSendText(item) {
  if (!item) return "";
  return appendQueueAttachmentSections(item.content || "", readQueueItemAttachmentSections(item.id));
}

/**
 * Delete stored attachment files after a confirmed send, keeping name/size
 * metadata so the completed queue entry still shows what was attached.
 */
export function cleanupQueueItemAttachments(id) {
  const db = getDb();
  const row = db.prepare("SELECT attachments_json FROM queue_items WHERE id = ?").get(id);
  if (!row) return { cleaned: 0 };
  const atts = parseStoredQueueAttachments(row);
  let cleaned = 0;
  const next = atts.map((att) => {
    if (att.cleaned) return att;
    removeQueueAttachmentFile(att.path);
    cleaned += 1;
    return { ...att, path: "", cleaned: true };
  });
  if (cleaned > 0) {
    db.prepare("UPDATE queue_items SET attachments_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(next), nowIso(), id);
    emitChange("queue", "attachments_cleaned", id);
  }
  return { cleaned };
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
    attachments: parseStoredQueueAttachments(row).map((att, idx) => ({
      index: idx,
      name: att.name,
      ext: att.ext,
      size: att.size,
      cleaned: att.cleaned || !att.path || !fs.existsSync(att.path),
    })),
    attachment_count: parseStoredQueueAttachments(row).length,
    plan_file: row.plan_file || "",
    plan_line_text: row.plan_line_text || "",
    folder_id: row.folder_id || "",
    verify_cmd: row.verify_cmd || "",
    verify_cwd: row.verify_cwd || "",
    max_retries: Math.max(0, Math.min(10, Number(row.max_retries ?? 3))),
    retry_count: Math.max(0, Number(row.retry_count || 0)),
    verify_status: row.verify_status || "",
    verify_snapshot: row.verify_snapshot || "",
    verify_fingerprint: row.verify_fingerprint || "",
    is_paused: Boolean(row.is_paused),
    target_channel: row.target_channel === "web" || row.target_channel === "app" ? row.target_channel : "",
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
  attachments = [],
  plan_file = "",
  plan_line_text = "",
  folder_id = "",
  verify_cmd = "",
  verify_cwd = "",
  max_retries = 3,
  retry_count = 0,
  verify_status = "",
  verify_snapshot = "",
  verify_fingerprint = "",
  is_paused = false,
  target_channel = "",
  status = "pending",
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
  const incomingAttachments = normalizeQueueFileAttachments(attachments);
  if (!clean && incomingImages.length === 0 && incomingAttachments.length === 0) {
    throw new Error("queue content is required");
  }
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
  const savedAttachments = incomingAttachments.map((att, idx) => saveQueueAttachmentFile(id, att, idx));
  // Only pending (normal enqueue) or sent (already delivered directly,
  // e.g. new-chat send carrying a Verify Gate) may be created directly;
  // a sent item is never dispatched again, so it cannot duplicate-send.
  const initialStatus = status === "sent" ? "sent" : status === "done" ? "done" : "pending";
  const initialChannel = target_channel === "web" || target_channel === "app" ? target_channel : "";
  const initialVerifyStatus = String(verify_status || "").trim()
    || (initialStatus === "sent" && String(verify_cmd || "").trim() ? "pending" : "");
  db.prepare(
    `INSERT INTO queue_items (id, content, status, result_summary, updated_by, session_key, session_title, gemini_conv_id, image_path, images_json, attachments_json, plan_file, plan_line_text, folder_id, verify_cmd, verify_cwd, max_retries, retry_count, verify_status, verify_snapshot, verify_fingerprint, is_paused, target_channel, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    clean,
    initialStatus,
    String(updated_by || "User"),
    String(session_key || "").trim(),
    String(session_title || "").trim(),
    extractGeminiConvId(gemini_conv_id),
    savedImagePath,
    JSON.stringify(savedImages),
    JSON.stringify(savedAttachments),
    String(plan_file || "").trim(),
    String(plan_line_text || ""),
    String(folder_id || "").trim(),
    String(verify_cmd || "").trim(),
    String(verify_cwd || "").trim(),
    Math.max(0, Math.min(10, Math.round(Number(max_retries ?? 3)) || 0)),
    Math.max(0, Math.round(Number(retry_count) || 0)),
    initialVerifyStatus,
    String(verify_snapshot || "").trim(),
    String(verify_fingerprint || "").trim(),
    is_paused ? 1 : 0,
    initialChannel,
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
  // Preserve the minimum existing sort_order among the reordered items so dragging
  // within Session A never drops its sort_order below unrelated sessions globally.
  const placeholders = ids.map(() => "?").join(", ");
  const minRow = db
    .prepare(`SELECT MIN(sort_order) AS m FROM queue_items WHERE id IN (${placeholders}) AND status = 'pending'`)
    .get(...ids);
  const baseOrder = Number.isFinite(Number(minRow?.m)) && Number(minRow.m) > 0 ? Number(minRow.m) : 10;
  let updated = 0;
  ids.forEach((id, idx) => {
    const res = db
      .prepare("UPDATE queue_items SET sort_order = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(baseOrder + idx * 10, ts, id);
    if (res.changes > 0) updated += 1;
  });
  if (updated > 0) emitChange("queue", "reordered", ids[0]);
  return { ok: true, updated };
}

export function updateQueueItem(
  id,
  { content, status, sort_order, append_to_tail, result_summary, updated_by, session_key, session_title, gemini_conv_id, images, keep_image_indices, attachments, keep_attachment_indices, cleanup_attachments, verify_cmd, verify_cwd, max_retries, retry_count, verify_status, verify_snapshot, verify_fingerprint, is_paused, target_channel },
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

  let nextAttachmentsJson = existing.attachments_json || "[]";
  let finalAttachmentCount = parseStoredQueueAttachments(existing).filter((a) => !a.cleaned).length;
  const updatingAttachments = keep_attachment_indices !== undefined || Array.isArray(attachments);
  if (cleanup_attachments) {
    const atts = parseStoredQueueAttachments(existing);
    for (const att of atts) removeQueueAttachmentFile(att.path);
    nextAttachmentsJson = JSON.stringify(atts.map((att) => ({ ...att, path: "", cleaned: true })));
    finalAttachmentCount = 0;
  } else if (updatingAttachments) {
    const existingAtts = parseStoredQueueAttachments(existing);
    const kept = [];
    const keptPaths = new Set();
    if (Array.isArray(keep_attachment_indices)) {
      const seenIdx = new Set();
      for (const rawIdx of keep_attachment_indices) {
        const idx = Number(rawIdx);
        if (!Number.isInteger(idx) || idx < 0 || idx >= existingAtts.length || seenIdx.has(idx)) continue;
        seenIdx.add(idx);
        kept.push(existingAtts[idx]);
        if (existingAtts[idx].path) keptPaths.add(existingAtts[idx].path);
      }
    } else {
      for (const att of existingAtts) {
        kept.push(att);
        if (att.path) keptPaths.add(att.path);
      }
    }
    const liveKept = kept.filter((a) => !a.cleaned);
    const incoming = normalizeQueueFileAttachments(Array.isArray(attachments) ? attachments : [], {
      existingCount: liveKept.length,
      existingBytes: liveKept.reduce((sum, a) => sum + Number(a.size || 0), 0),
    });
    const tag = String(Date.now());
    incoming.forEach((att, i) => {
      const saved = saveQueueAttachmentFile(id, att, i, tag);
      kept.push(saved);
      keptPaths.add(saved.path);
    });
    for (const oldAtt of existingAtts) {
      if (oldAtt.path && !keptPaths.has(oldAtt.path)) removeQueueAttachmentFile(oldAtt.path);
    }
    nextAttachmentsJson = JSON.stringify(kept);
    finalAttachmentCount = kept.filter((a) => !a.cleaned).length;
  }

  const nextContent = content !== undefined
    ? (String(content).trim() || (finalImageCount > 0 || finalAttachmentCount > 0 ? "" : existing.content))
    : existing.content;
  const nextStatus = status && VALID_QUEUE_STATUSES.has(status) ? status : existing.status;
  let nextOrder = existing.sort_order;
  if (sort_order !== undefined && sort_order !== null && sort_order !== "" && Number.isFinite(Number(sort_order))) {
    nextOrder = Number(sort_order);
  } else if (append_to_tail) {
    const maxRow = db.prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM queue_items").get();
    nextOrder = Number(maxRow?.m || 0) + 10;
  }
  const nextSummary = result_summary !== undefined ? String(result_summary || "") : existing.result_summary || "";
  const nextBy = updated_by !== undefined ? String(updated_by || "User") : existing.updated_by || "User";
  const nextSessionKey = session_key !== undefined ? String(session_key || "").trim() : existing.session_key || "";
  const nextSessionTitle = session_title !== undefined ? String(session_title || "").trim() : existing.session_title || "";
  const nextConvId = gemini_conv_id !== undefined ? extractGeminiConvId(gemini_conv_id) : existing.gemini_conv_id || "";
  const nextVerifyCmd = verify_cmd !== undefined ? String(verify_cmd || "").trim() : existing.verify_cmd || "";
  const nextVerifyCwd = verify_cwd !== undefined ? String(verify_cwd || "").trim() : existing.verify_cwd || "";
  const nextMaxRetries = max_retries !== undefined && Number.isFinite(Number(max_retries))
    ? Math.max(0, Math.min(10, Math.round(Number(max_retries))))
    : Math.max(0, Math.min(10, Number(existing.max_retries ?? 3)));
  const nextRetryCount = retry_count !== undefined && Number.isFinite(Number(retry_count))
    ? Math.max(0, Math.round(Number(retry_count)))
    : Math.max(0, Number(existing.retry_count || 0));
  const nextVerifyStatus = verify_status !== undefined ? String(verify_status || "").trim() : existing.verify_status || "";
  const nextVerifySnapshot = verify_snapshot !== undefined ? String(verify_snapshot || "").trim() : existing.verify_snapshot || "";
  const nextVerifyFingerprint = verify_fingerprint !== undefined ? String(verify_fingerprint || "").trim() : existing.verify_fingerprint || "";
  const nextPaused = is_paused !== undefined ? (is_paused ? 1 : 0) : (existing.is_paused ? 1 : 0);
  const nextChannel = target_channel !== undefined
    ? (target_channel === "web" || target_channel === "app" ? target_channel : "")
    : (existing.target_channel || "");
  db.prepare(
    `UPDATE queue_items
     SET content = ?, status = ?, result_summary = ?, updated_by = ?, session_key = ?, session_title = ?, gemini_conv_id = ?, image_path = ?, images_json = ?, attachments_json = ?, verify_cmd = ?, verify_cwd = ?, max_retries = ?, retry_count = ?, verify_status = ?, verify_snapshot = ?, verify_fingerprint = ?, is_paused = ?, target_channel = ?, sort_order = ?, updated_at = ?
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
    nextAttachmentsJson,
    nextVerifyCmd,
    nextVerifyCwd,
    nextMaxRetries,
    nextRetryCount,
    nextVerifyStatus,
    nextVerifySnapshot,
    nextVerifyFingerprint,
    nextPaused,
    nextChannel,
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
  const row = db.prepare("SELECT id, image_path, images_json, attachments_json FROM queue_items WHERE id = ?").get(id);
  if (!row) return { deleted: false };
  removeAllQueueRowImages(row);
  removeAllQueueRowAttachments(row);
  db.prepare("DELETE FROM queue_items WHERE id = ?").run(id);
  emitChange("queue", "deleted", id);
  return { deleted: true, id };
}

/**
 * Check whether a pending queue item is blocked by pause:
 * either the item itself is paused (`is_paused = 1`), or an earlier pending item
 * in the same session (`session_key`) is paused.
 * Returns null if allowed to send, or `{ blocked: true, self: boolean, blocker }`.
 */
export function getQueuePauseBlocker(id) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id);
  if (!row || row.status !== "pending") return null;
  if (row.is_paused) {
    return { blocked: true, self: true, blocker: formatQueueRow(row) };
  }
  const earlier = db
    .prepare(
      `SELECT * FROM queue_items
       WHERE status = 'pending'
         AND is_paused = 1
         AND COALESCE(session_key, '') = COALESCE(?, '')
         AND (
           sort_order < ?
           OR (sort_order = ? AND created_at < ?)
           OR (sort_order = ? AND created_at = ? AND id < ?)
         )
       ORDER BY sort_order ASC, created_at ASC, id ASC
       LIMIT 1`,
    )
    .get(
      row.session_key || "",
      Number(row.sort_order || 0),
      Number(row.sort_order || 0),
      row.created_at || "",
      Number(row.sort_order || 0),
      row.created_at || "",
      row.id,
    );
  if (earlier) {
    return { blocked: true, self: false, blocker: formatQueueRow(earlier) };
  }
  return null;
}

export function popNextQueueItem() {
  const db = getDb();
  const next = db
    .prepare(
      `SELECT q.* FROM queue_items q
       WHERE q.status = 'pending'
         AND COALESCE(q.is_paused, 0) = 0
         AND NOT EXISTS (
           SELECT 1 FROM queue_items p
           WHERE p.status = 'pending'
             AND COALESCE(p.is_paused, 0) = 1
             AND COALESCE(p.session_key, '') = COALESCE(q.session_key, '')
             AND (
               p.sort_order < q.sort_order
               OR (p.sort_order = q.sort_order AND p.created_at < q.created_at)
               OR (p.sort_order = q.sort_order AND p.created_at = q.created_at AND p.id < q.id)
             )
         )
       ORDER BY q.sort_order ASC, q.created_at ASC
       LIMIT 1`,
    )
    .get();
  if (!next) return null;
  const info = db.prepare("UPDATE queue_items SET status = 'sent', updated_by = 'User', updated_at = ? WHERE id = ? AND status = 'pending' AND COALESCE(is_paused, 0) = 0").run(
    nowIso(),
    next.id,
  );
  if (!info.changes) return null;
  const updated = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(next.id));
  emitChange("queue", "popped", updated.id);
  return updated;
}

// Atomic dispatch claim: exactly one dispatcher (HUD window / auto-drain
// loop) may take a pending item. The claim token is persisted in updated_by
// so release/confirm only apply to the claim that actually sent it; an
// ambiguous outcome (native timeout) stays in_progress for human review
// instead of being blindly re-queued and re-sent.
export function claimQueueItemForDispatch(id, claimToken) {
  const db = getDb();
  const token = "dispatch:" + String(claimToken || "").trim();
  if (!id || token === "dispatch:") return null;
  if (getQueuePauseBlocker(id)) return null;
  const info = db.prepare(
    "UPDATE queue_items SET status = 'in_progress', updated_by = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND COALESCE(is_paused, 0) = 0",
  ).run(token, nowIso(), id);
  if (!info.changes) return null;
  const updated = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id));
  emitChange("queue", "claimed", updated.id);
  return updated;
}

export function settleQueueItemClaim(id, claimToken, outcome) {
  const db = getDb();
  const token = "dispatch:" + String(claimToken || "").trim();
  const nextStatus = outcome === "sent" ? "sent" : outcome === "release" ? "pending" : null;
  if (!id || !nextStatus) return null;
  // A sent item with a verify_cmd becomes verify-pending: the HUD runs the
  // gate once generation ends (same atomic claim path for any retry item).
  const info = db.prepare(
    `UPDATE queue_items SET status = ?, updated_by = ?, updated_at = ?,
       verify_status = CASE WHEN ? = 'sent' AND verify_cmd != '' THEN 'pending' ELSE verify_status END
     WHERE id = ? AND status = 'in_progress' AND updated_by = ?`,
  ).run(nextStatus, outcome === "sent" ? "User" : "dispatch-release", nowIso(), outcome, id, token);
  if (!info.changes) return null;
  const updated = formatQueueRow(db.prepare("SELECT * FROM queue_items WHERE id = ?").get(id));
  emitChange("queue", outcome === "sent" ? "sent" : "released", updated.id);
  return updated;
}

export function claimNextQueueItem(updated_by = "Gemini") {
  const db = getDb();
  const next = db
    .prepare(
      `SELECT q.* FROM queue_items q
       WHERE q.status = 'pending'
         AND COALESCE(q.is_paused, 0) = 0
         AND NOT EXISTS (
           SELECT 1 FROM queue_items p
           WHERE p.status = 'pending'
             AND COALESCE(p.is_paused, 0) = 1
             AND COALESCE(p.session_key, '') = COALESCE(q.session_key, '')
             AND (
               p.sort_order < q.sort_order
               OR (p.sort_order = q.sort_order AND p.created_at < q.created_at)
               OR (p.sort_order = q.sort_order AND p.created_at = q.created_at AND p.id < q.id)
             )
         )
       ORDER BY q.sort_order ASC, q.created_at ASC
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
    const imgs = db.prepare("SELECT image_path, images_json, attachments_json FROM queue_items WHERE image_path != '' OR images_json != '[]' OR attachments_json != '[]'").all();
    for (const r of imgs) { removeAllQueueRowImages(r); removeAllQueueRowAttachments(r); }
    const info = db.prepare("DELETE FROM queue_items").run();
    emitChange("queue", "cleared", null);
    return { cleared: Number(info.changes || 0), mode: "all" };
  }
  const imgs = db.prepare("SELECT image_path, images_json, attachments_json FROM queue_items WHERE (status IN ('sent', 'done') OR (status = 'failed' AND COALESCE(verify_status, '') != 'blocked')) AND (image_path != '' OR images_json != '[]' OR attachments_json != '[]')").all();
  for (const r of imgs) { removeAllQueueRowImages(r); removeAllQueueRowAttachments(r); }
  const info = db.prepare("DELETE FROM queue_items WHERE status IN ('sent', 'done') OR (status = 'failed' AND COALESCE(verify_status, '') != 'blocked')").run();
  emitChange("queue", "cleared", null);
  return { cleared: Number(info.changes || 0), mode: "sent" };
}

// ==================== FTS5 FULL-TEXT SEARCH ====================

// ==================== extracted to db_search.js (P1-3) ====================
export {
  removeConversationFromFts,
  indexConversationContent,
  rebuildSearchIndex,
  searchConversationsFullText,
} from "./db_search.js";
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
    ? path.resolve(expandTilde(output_dir))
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

// ==================== extracted to db_sessions.js (P1-3) ====================
export {
  addPromptHistory,
  listPromptHistory,
  getSessionDraft,
  saveSessionDraft,
  createCheckpoint,
  appendFileToActiveCheckpoint,
  listCheckpoints,
  getCheckpointById,
  getQueueRun,
  upsertQueueRun,
} from "./db_sessions.js";
// ==================== INTEL / DAILY AI NEWS (extracted to db_intel.js) ====================
export {
  countIntelItems,
  getIntelItemById,
  getIntelTabCounts,
  upsertIntelItems,
  upsertIntelDailyBrief,
  getLatestIntelDailyBrief,
  listIntelFeed,
  updateIntelItemState,
  markIntelDayRead,
  pruneOldIntelItems,
  listIntelItemsNeedingSummary,
  applyIntelSummaries,
  markIntelItemsProcessStatus,
  getIntelSummaryStats,
} from "./db_intel.js";
