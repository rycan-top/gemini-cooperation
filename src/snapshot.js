import { homeDir } from "./platform.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { resolvePath } from "./utils.js";

export function getSnapshotDir() {
  const custom = process.env.MAC_MCP_SNAPSHOT_DIR?.trim();
  if (custom) return resolvePath(custom);
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "snapshots");
}

function encodeTargetKey(targetPath) {
  return crypto.createHash("sha256").update(targetPath, "utf8").digest("hex").slice(0, 16);
}

/**
 * Save a snapshot of an existing file before modifying it.
 * Returns snapshot metadata or null if the file did not exist.
 */
export async function createFileSnapshot(targetPath, snapshotDir = getSnapshotDir()) {
  const st = await fsp.stat(targetPath).catch(() => null);
  if (!st || !st.isFile()) {
    return null;
  }

  const key = encodeTargetKey(targetPath);
  const targetSnapDir = path.join(snapshotDir, key);
  await fsp.mkdir(targetSnapDir, { recursive: true });

  const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const snapFile = path.join(targetSnapDir, `${id}.bak`);
  const metaFile = path.join(targetSnapDir, `${id}.json`);

  await fsp.copyFile(targetPath, snapFile);
  const meta = {
    id,
    targetPath,
    snapshotPath: snapFile,
    createdAt: new Date().toISOString(),
    size: st.size,
  };
  await fsp.writeFile(metaFile, JSON.stringify(meta, null, 2), "utf8");
  return meta;
}

/**
 * List available snapshots for a target file (newest first).
 */
export async function listFileSnapshots(targetPath, snapshotDir = getSnapshotDir()) {
  const key = encodeTargetKey(targetPath);
  const targetSnapDir = path.join(snapshotDir, key);
  const entries = await fsp.readdir(targetSnapDir).catch(() => []);
  const metas = [];

  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = await fsp.readFile(path.join(targetSnapDir, name), "utf8");
      const meta = JSON.parse(raw);
      if (fs.existsSync(meta.snapshotPath)) {
        metas.push(meta);
      }
    } catch {
      // skip malformed metadata
    }
  }

  metas.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return metas;
}

/**
 * Restore a file from its latest snapshot or a specific snapshot ID.
 */
export async function rollbackFileSnapshot(targetPath, snapshotId = null, snapshotDir = getSnapshotDir()) {
  const snapshots = await listFileSnapshots(targetPath, snapshotDir);
  if (snapshots.length === 0) {
    throw new Error(`No snapshots found for ${targetPath}`);
  }

  const chosen = snapshotId
    ? snapshots.find((s) => s.id === snapshotId)
    : snapshots[0];

  if (!chosen) {
    throw new Error(`Snapshot "${snapshotId}" not found for ${targetPath}`);
  }

  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  await fsp.copyFile(chosen.snapshotPath, targetPath);
  return chosen;
}

/**
 * List recent snapshots across all files (newest first).
 */
export async function listAllSnapshots(limit = 50, snapshotDir = getSnapshotDir()) {
  const subdirs = await fsp.readdir(snapshotDir, { withFileTypes: true }).catch(() => []);
  const metas = [];

  for (const dirent of subdirs) {
    if (!dirent.isDirectory()) continue;
    const dirPath = path.join(snapshotDir, dirent.name);
    const entries = await fsp.readdir(dirPath).catch(() => []);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = await fsp.readFile(path.join(dirPath, name), "utf8");
        const meta = JSON.parse(raw);
        if (meta.snapshotPath && fs.existsSync(meta.snapshotPath)) {
          metas.push({
            id: meta.id,
            targetPath: meta.targetPath,
            createdAt: meta.createdAt,
            size: meta.size,
          });
        }
      } catch {
        // skip malformed metadata
      }
    }
  }

  metas.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return metas.slice(0, limit);
}
