// Workspace checkpoints (Harness Phase 4): a code snapshot + HANDOFF.md
// snapshot bound as one node under ~/.gemini-cooperation/checkpoints/.
// Unlike Turn Checkpoints (per-edit file snapshots in the DB), a workspace
// checkpoint captures the whole tracked/untracked tree so "rollback and
// start a new session" can restore code AND handoff context together.
// Rollback always creates a safety checkpoint of the current state first,
// so a rollback itself is reversible.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { homeDir, resolveGit } from "./platform.js";

const execFileAsync = promisify(execFile);

export const CHECKPOINT_IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".cache", "__pycache__",
  ".venv", "venv", ".build", "coverage", ".turbo", "target",
]);
const MAX_CHECKPOINT_FILES = 3000;
const MAX_CHECKPOINT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CHECKPOINT_TOTAL_BYTES = 128 * 1024 * 1024;

export function getCheckpointDir() {
  const custom = (process.env.GEMINI_COOPERATION_CHECKPOINT_DIR || "").trim();
  if (custom) return path.resolve(custom.replace(/^~(?=$|\/)/, homeDir()));
  return path.join(homeDir(), ".gemini-cooperation", "checkpoints");
}

function makeCheckpointId() {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `wcp_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
}

function assertSafeCheckpointId(id) {
  const clean = String(id || "").trim();
  if (!/^wcp_[A-Za-z0-9_]+$/.test(clean)) throw new Error(`Invalid checkpoint id: ${id}`);
  return clean;
}

async function gitLines(ws, args) {
  try {
    const { stdout } = await execFileAsync(resolveGit(), ["-C", ws, ...args], {
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return String(stdout || "").split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

async function walkWorkspaceFiles(rootDir) {
  const results = [];
  async function walk(dir, depth) {
    if (depth > 12 || results.length >= MAX_CHECKPOINT_FILES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (results.length >= MAX_CHECKPOINT_FILES) break;
      if (CHECKPOINT_IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile()) results.push(path.relative(rootDir, full).split(path.sep).join("/"));
    }
  }
  await walk(rootDir, 0);
  return results;
}

/** Relative paths that make up the workspace state (git-aware when possible). */
export async function listWorkspaceStateFiles(ws) {
  const gitFiles = await gitLines(ws, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  const rels = gitFiles !== null ? gitFiles : await walkWorkspaceFiles(ws);
  const set = new Set(rels.filter((rel) => {
    const segs = rel.split("/");
    return !segs.some((s) => CHECKPOINT_IGNORED_DIRS.has(s));
  }));
  // HANDOFF.md is part of the checkpoint even when gitignored.
  if (fsSync.existsSync(path.join(ws, "HANDOFF.md"))) set.add("HANDOFF.md");
  return [...set].sort();
}

/**
 * Create a workspace checkpoint. Copies file contents under
 * <checkpointDir>/<id>/files/<relpath> plus meta.json.
 */
export async function createWorkspaceCheckpoint({
  workspaceDir,
  label = "",
  sessionKey = "",
  kind = "manual",
  checkpointDir = getCheckpointDir(),
} = {}) {
  const ws = path.resolve(String(workspaceDir || ""));
  if (!ws || !fsSync.existsSync(ws) || !fsSync.statSync(ws).isDirectory()) {
    throw new Error(`Workspace directory not found: ${workspaceDir}`);
  }
  const id = makeCheckpointId();
  const dir = path.join(checkpointDir, id);
  const filesDir = path.join(dir, "files");
  await fs.mkdir(filesDir, { recursive: true });

  const rels = await listWorkspaceStateFiles(ws);
  const files = [];
  const skipped = [];
  const missing = [];
  let totalBytes = 0;
  for (const rel of rels.slice(0, MAX_CHECKPOINT_FILES)) {
    const abs = path.join(ws, rel);
    if (!fsSync.existsSync(abs)) { missing.push(rel); continue; }
    try {
      const st = await fs.stat(abs);
      if (!st.isFile()) continue;
      if (st.size > MAX_CHECKPOINT_FILE_BYTES || totalBytes + st.size > MAX_CHECKPOINT_TOTAL_BYTES) {
        skipped.push({ path: rel, size: st.size, reason: "too_large" });
        continue;
      }
      const dest = path.join(filesDir, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(abs, dest);
      totalBytes += st.size;
      files.push({ path: rel, size: st.size });
    } catch {
      skipped.push({ path: rel, reason: "unreadable" });
    }
  }

  const headLines = await gitLines(ws, ["rev-parse", "HEAD"]);
  const branchLines = await gitLines(ws, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const handoffAbs = path.join(ws, "HANDOFF.md");
  const meta = {
    id,
    kind,
    label: String(label || "").trim() || `Checkpoint ${new Date().toLocaleString("zh-CN", { hour12: false })}`,
    workspace_path: ws,
    session_key: String(sessionKey || ""),
    git_head: headLines?.[0] || "",
    git_branch: branchLines?.[0] || "",
    file_count: files.length,
    total_bytes: totalBytes,
    files,
    skipped,
    missing,
    handoff_exists: fsSync.existsSync(handoffAbs),
    created_at: new Date().toISOString(),
  };
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  return meta;
}

export async function readWorkspaceCheckpoint(id, checkpointDir = getCheckpointDir()) {
  const clean = assertSafeCheckpointId(id);
  try {
    const raw = await fs.readFile(path.join(checkpointDir, clean, "meta.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** List workspace checkpoints (newest first), optionally for one workspace. */
export async function listWorkspaceCheckpoints({ workspaceDir = "", limit = 30, checkpointDir = getCheckpointDir() } = {}) {
  const entries = await fs.readdir(checkpointDir, { withFileTypes: true }).catch(() => []);
  const metas = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("wcp_")) continue;
    const meta = await readWorkspaceCheckpoint(entry.name, checkpointDir).catch(() => null);
    if (!meta) continue;
    if (workspaceDir && path.resolve(meta.workspace_path) !== path.resolve(workspaceDir)) continue;
    const { files, ...summary } = meta;
    metas.push({ ...summary, file_count: meta.file_count ?? (files || []).length });
  }
  metas.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return metas.slice(0, Math.max(1, Math.min(Number(limit) || 30, 100)));
}

/**
 * Roll the workspace back to a checkpoint: restore every captured file,
 * delete state files that did not exist at checkpoint time (they are kept
 * in the auto-created safety checkpoint), and restore/remove HANDOFF.md
 * to match. Returns { checkpoint, safety_checkpoint, restored, deleted,
 * handoff } where handoff is the restored HANDOFF.md text ("" if none).
 */
export async function rollbackWorkspaceCheckpoint(id, {
  workspaceDir = "",
  createSafety = true,
  checkpointDir = getCheckpointDir(),
} = {}) {
  const meta = await readWorkspaceCheckpoint(id, checkpointDir);
  if (!meta) throw new Error(`Workspace checkpoint not found: ${id}`);
  const ws = path.resolve(workspaceDir || meta.workspace_path);
  if (path.resolve(meta.workspace_path) !== ws) {
    throw new Error(`Checkpoint belongs to ${meta.workspace_path}, not ${ws}`);
  }

  let safety = null;
  if (createSafety) {
    safety = await createWorkspaceCheckpoint({
      workspaceDir: ws,
      label: `回滚前安全快照（回滚到 ${meta.label} 前）`,
      kind: "safety",
      checkpointDir,
    });
  }

  const filesDir = path.join(checkpointDir, meta.id, "files");
  const captured = new Set((meta.files || []).map((f) => f.path));
  const skippedPaths = new Set((meta.skipped || []).map((f) => f.path));
  const currentRels = await listWorkspaceStateFiles(ws);

  const restored = [];
  for (const rel of captured) {
    const src = path.join(filesDir, rel);
    const dest = path.join(ws, rel);
    if (!dest.startsWith(ws + path.sep) && dest !== ws) continue;
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    restored.push(rel);
  }

  const missingAtCheckpoint = new Set(meta.missing || []);
  const deleted = [];
  for (const rel of currentRels) {
    if (captured.has(rel) || (skippedPaths.has(rel) && !missingAtCheckpoint.has(rel))) continue;
    const abs = path.join(ws, rel);
    if (!abs.startsWith(ws + path.sep)) continue;
    await fs.unlink(abs).catch(() => {});
    deleted.push(rel);
  }
  // HANDOFF.md absent at checkpoint time -> remove the current one too
  // (it is preserved inside the safety checkpoint).
  if (!meta.handoff_exists && !captured.has("HANDOFF.md")) {
    const handoffAbs = path.join(ws, "HANDOFF.md");
    if (fsSync.existsSync(handoffAbs)) {
      await fs.unlink(handoffAbs).catch(() => {});
      if (!deleted.includes("HANDOFF.md")) deleted.push("HANDOFF.md");
    }
  }

  let handoff = "";
  try {
    handoff = await fs.readFile(path.join(ws, "HANDOFF.md"), "utf8");
  } catch {
    handoff = "";
  }
  const { files, ...summary } = meta;
  return {
    checkpoint: { ...summary, file_count: meta.file_count ?? (files || []).length },
    safety_checkpoint: safety
      ? { id: safety.id, label: safety.label, created_at: safety.created_at, file_count: safety.file_count }
      : null,
    restored_count: restored.length,
    deleted,
    handoff,
  };
}
