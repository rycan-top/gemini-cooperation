// Prompt history, session drafts, checkpoints and queue runs (extracted from db.js, P1-3).
import { getDb, emitChange, makeId, nowIso } from "./db.js";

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

