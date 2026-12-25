// Bundle export/import, git sync and settings (extracted from db.js, P1-3).
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveGit, homeDir, expandTilde } from "../platform.js";
import { emitChange, getDb, getDefaultExportDir, listConversations, listFolders, listPrompts, nowIso, organizeConversation, upsertFolder, upsertPrompt } from "./db.js";

const execFileAsync = promisify(execFile);
// Local copy: importing DEFAULT_DB_DIR from db.js would hit a circular-import TDZ.
const DEFAULT_DB_DIR = path.join(homeDir(), ".gemini-cooperation");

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
  homeDir(),
  "Library",
  "Mobile Documents",
  "com~apple~CloudDocs",
);

export function getDefaultSyncPath() {
  if (process.env.GEMINI_COOPERATION_SYNC_PATH) {
    return path.resolve(expandTilde(process.env.GEMINI_COOPERATION_SYNC_PATH));
  }
  if (process.platform === "darwin" && fs.existsSync(ICLOUD_DOCS_DIR)) {
    return path.join(ICLOUD_DOCS_DIR, "GeminiCooperation", "cooperation-backup.json");
  }
  return path.join(DEFAULT_DB_DIR, "backups", "cooperation-backup.json");
}

function resolveSyncPath(customPath) {
  if (customPath && String(customPath).trim()) {
    return path.resolve(expandTilde(String(customPath).trim()));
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
    queue_enabled: map.queue_enabled !== "0",
    research_default_target:
      map.research_default_target === "gemini_web" || map.research_default_target === "gemini_app"
        ? map.research_default_target
        : "auto",
    // News defaults ON but lazy-loads on first 热点 tab open; explicit "0" hides the tab and stops fetching.
    news_enabled: map.news_enabled !== "0",
    // Extra noisy feeds (GitHub Trending + Developer Forums) default OFF; user opts in when needed.
    news_extra_sources_enabled: map.news_extra_sources_enabled === "1",
    // Remote SSH server monitor defaults ON inside 「更多」; explicit "0" hides it and stops polling.
    hosts_enabled: map.hosts_enabled !== "0",
    // UI language: "zh" (Simplified Chinese, default) or "en" (English).
    ui_language: map.ui_language === "en" ? "en" : "zh",
    onboarding_completed: map.onboarding_completed === "1",
    auto_check_updates: map.auto_check_updates !== "0",
    auto_hot_update: map.auto_hot_update !== "0",
    // Queue automation: auto-write HANDOFF & silent Verify Gate default ON.
    auto_write_handoff: map.auto_write_handoff !== "0",
    auto_verify_gate: map.auto_verify_gate !== "0",
    queue_automation_enabled: map.queue_automation_enabled !== "0",
    verify_max_retries: Math.max(0, Math.min(10, Number(map.verify_max_retries ?? 3) || 0)),
  };
}

// ==================== PROMPT QUEUE / SHARED TASK BOARD ====================


