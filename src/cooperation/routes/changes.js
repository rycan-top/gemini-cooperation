import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { openExternal, resolveGit } from "../../platform.js";
import {
  appendFileToActiveCheckpoint,
  createCheckpoint,
  getCheckpointById,
  listCheckpoints,
  listQueueItems,
} from "../db.js";
import { emitWorkspaceChange } from "../../audit.js";
import { getControlState } from "../../control.js";
import { createFileSnapshot, listAllSnapshots, listFileSnapshots, rollbackFileSnapshot } from "../../snapshot.js";
import { listTerminalSessions, sendTerminalCommand } from "../../tools/terminal.js";
import { getEffectiveWorkspaceDir } from "../../tools/workspace.js";
import { assertPathAllowed, resolvePath } from "../../utils.js";
import {
  createWorkspaceCheckpoint,
  listWorkspaceCheckpoints,
  rollbackWorkspaceCheckpoint,
} from "../../checkpoint.js";
import { generateRepoMap } from "../../repo_map.js";
import { readJsonBody, runGit, sendJson } from "./helpers.js";

const execFileAsync = promisify(execFile);

const DANGEROUS_CMD_RE =
  /(\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\b|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\b|\bsudo\b|\bmkfs\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+--force\b|\bgit\s+clean\s+-fd|\bchmod\s+-R\s+777\b|\bshutdown\b|\breboot\b|:\(\)\{)/i;

function parseGitNumstat(numstatText) {
  const map = new Map();
  for (const line of String(numstatText || "").split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
    const file = parts.slice(2).join("\t").trim();
    const prev = map.get(file) || { additions: 0, deletions: 0 };
    map.set(file, { additions: prev.additions + add, deletions: prev.deletions + del });
  }
  return map;
}

function extractPatchTouchedFiles(patchText) {
  const files = new Set();
  for (const line of String(patchText || "").split("\n")) {
    const m1 = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/);
    if (m1 && m1[1] && m1[1] !== "/dev/null") {
      files.add(m1[1].trim());
    }
    const m2 = line.match(/^---\s+(?:a\/)?(.+)$/);
    if (m2 && m2[1] && m2[1] !== "/dev/null") {
      files.add(m2[1].trim());
    }
  }
  return [...files];
}

function extractTurnContextSummary(rawContent) {
  const text = String(rawContent || "");
  const badges = [];
  const fileMatches = [...text.matchAll(/(?:^|\n)(?:参考文件(?:\/目录)?：|### File: )`([^`]+)`/g)];
  if (fileMatches.length) {
    badges.push({
      kind: "file",
      label: fileMatches.length === 1 ? path.basename(fileMatches[0][1]) : `${fileMatches.length} files`,
    });
  }
  if (/```diff\n/.test(text)) badges.push({ kind: "diff", label: "diff" });
  if (/# Terminal output|```text\n/.test(text)) badges.push({ kind: "terminal", label: "终端" });
  if (/### HANDOFF\.md/.test(text)) badges.push({ kind: "handoff", label: "HANDOFF" });
  if (/### RESEARCH_NOTE\.md/.test(text)) badges.push({ kind: "research", label: "调研" });
  if (/\[项目上下文/.test(text)) badges.push({ kind: "project", label: "项目规则" });

  let cleaned = text
    .replace(/### File: `[^`]+`[^\n]*\n```[\s\S]*?```\n*/g, "")
    .replace(/参考文件(?:\/目录)?：`[^`]+`[^\n]*\n*/g, "")
    .replace(/```diff\n[\s\S]*?```\n*/g, "")
    .replace(/```text\n# Terminal output[\s\S]*?```\n*/g, "")
    .replace(/### (?:HANDOFF|PLAN|RESEARCH_NOTE)\.md[^\n]*\n[\s\S]*?(?=\n\n[^\n#\-*]|$)/g, "")
    .trim();
  if (!cleaned) cleaned = text.trim();
  return {
    badges,
    display_prompt: cleaned.slice(0, 1200),
  };
}

async function readFileUnifiedDiffLines(ws, cleanRel, abs, statusCode) {
  let diffText = "";
  try {
    const [{ stdout: unstaged }, { stdout: staged }] = await Promise.all([
      runGit(ws, ["diff", "--", cleanRel]).catch(() => ({ stdout: "" })),
      runGit(ws, ["diff", "--cached", "--", cleanRel]).catch(() => ({ stdout: "" })),
    ]);
    diffText = [staged.trim(), unstaged.trim()].filter(Boolean).join("\n");
  } catch {
    diffText = "";
  }
  if (!diffText && (statusCode.includes("?") || statusCode.includes("A")) && fs.existsSync(abs)) {
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size <= 120_000) {
        const raw = await fsp.readFile(abs, "utf8");
        const rawLines = raw.split("\n");
        diffText =
          `--- /dev/null\n+++ b/${cleanRel}\n@@ -0,0 +1,${rawLines.length} @@\n` +
          rawLines.slice(0, 180).map((l) => `+${l}`).join("\n");
      }
    } catch {
      // ignore binary/unreadable
    }
  }
  const allLines = diffText ? diffText.split("\n") : [];
  const cap = 260;
  return {
    lines: allLines.slice(0, cap),
    total_lines: allLines.length,
    truncated: allLines.length > cap,
  };
}

export async function handleChangesRoutes(req, res, pathname, url, ctx) {
  // ===== GET ROUTES =====
  if (pathname === "/api/cooperation/timeline" && req.method === "GET") {
    let ws = null;
    try {
      ws = getEffectiveWorkspaceDir(url?.searchParams?.get("workspace_dir") || "");
    } catch {
      ws = null;
    }

    const sessionFilter = String(url?.searchParams?.get("session_key") || "").trim();
    const allQueue = listQueueItems();
    const completedItems = allQueue
      .filter((it) => it.status !== "pending")
      .filter((it) => !sessionFilter || !it.session_key || it.session_key === sessionFilter)
      .slice(-30);

    const checkpoints = ws ? listCheckpoints(ws, 20) : [];
    let isGitRepo = false;
    let branch = "";
    const liveChanges = [];

    if (ws) {
      try {
        const [{ stdout: brOut }, { stdout: stOut }, { stdout: numUnstaged }, { stdout: numStaged }] = await Promise.all([
          runGit(ws, ["rev-parse", "--abbrev-ref", "HEAD"]),
          runGit(ws, ["status", "--short"]),
          runGit(ws, ["diff", "--numstat"]),
          runGit(ws, ["diff", "--cached", "--numstat"]),
        ]);
        isGitRepo = true;
        branch = brOut.trim();
        const statsMap = parseGitNumstat(`${numUnstaged}\n${numStaged}`);
        const statusLines = stOut.split("\n").filter((l) => l.length >= 4).slice(0, 20);

        for (const line of statusLines) {
          const code = line.slice(0, 2);
          let rel = line.slice(3).trim();
          if (rel.includes(" -> ")) rel = rel.split(" -> ").pop().trim();
          const cleanRel = rel.replace(/^"|"$/g, "");
          const abs = path.resolve(ws, cleanRel);
          const st = statsMap.get(cleanRel) || { additions: 0, deletions: 0 };
          const [snaps, diffObj] = await Promise.all([
            listFileSnapshots(abs).catch(() => []),
            readFileUnifiedDiffLines(ws, cleanRel, abs, code),
          ]);
          const adds =
            st.additions ||
            (code.includes("?")
              ? diffObj.lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length
              : 0);
          liveChanges.push({
            file: cleanRel,
            abs_path: abs,
            status: code.trim() || "M",
            additions: adds,
            deletions: st.deletions,
            snapshot_count: snaps.length,
            latest_snapshot_id: snaps[0]?.id || null,
            diff_lines: diffObj.lines,
            total_diff_lines: diffObj.total_lines,
            diff_truncated: diffObj.truncated,
          });
        }
      } catch {
        isGitRepo = false;
      }
    }

    const turns = completedItems.map((it) => {
      const parsed = extractTurnContextSummary(it.content);
      return {
        id: it.id,
        status: it.status,
        session_key: it.session_key || "",
        session_title: it.session_title || "",
        display_prompt: parsed.display_prompt,
        badges: parsed.badges,
        result_summary: it.result_summary || "",
        has_image: Boolean(it.has_image),
        created_at: it.created_at,
        updated_at: it.updated_at,
      };
    });

    sendJson(res, 200, {
      ok: true,
      workspace: ws,
      label: ws ? path.basename(ws) : "",
      is_git_repo: isGitRepo,
      git_branch: branch,
      dirty_count: liveChanges.length,
      turns,
      checkpoints,
      live_changes: liveChanges,
    });
    return true;
  }

  if (pathname === "/api/cooperation/changes/summary" && req.method === "GET") {
    let ws;
    try {
      ws = getEffectiveWorkspaceDir(url?.searchParams?.get("workspace_dir") || "");
    } catch {
      sendJson(res, 200, { ok: true, available: false, is_git_repo: false, workspace: null, files: [], checkpoints: [], workspace_checkpoints: [] });
      return true;
    }

    const checkpoints = listCheckpoints(ws, 15);
    const workspaceCheckpoints = await listWorkspaceCheckpoints({ workspaceDir: ws, limit: 20 }).catch(() => []);
    let isGitRepo = false;
    let branch = "";
    const fileList = [];

    try {
      const [{ stdout: brOut }, { stdout: stOut }, { stdout: numUnstaged }, { stdout: numStaged }] = await Promise.all([
        runGit(ws, ["rev-parse", "--abbrev-ref", "HEAD"]),
        runGit(ws, ["status", "--short"]),
        runGit(ws, ["diff", "--numstat"]),
        runGit(ws, ["diff", "--cached", "--numstat"]),
      ]);
      isGitRepo = true;
      branch = brOut.trim();
      const statsMap = parseGitNumstat(`${numUnstaged}\n${numStaged}`);
      const statusLines = stOut.split("\n").filter((l) => l.length >= 4);

      for (const line of statusLines) {
        const code = line.slice(0, 2);
        let rel = line.slice(3).trim();
        if (rel.includes(" -> ")) rel = rel.split(" -> ").pop().trim();
        const cleanRel = rel.replace(/^"|"$/g, "");
        const abs = path.resolve(ws, cleanRel);
        const st = statsMap.get(cleanRel) || { additions: 0, deletions: 0 };
        const snaps = await listFileSnapshots(abs).catch(() => []);
        fileList.push({
          file: cleanRel,
          abs_path: abs,
          status: code.trim() || "M",
          additions: st.additions,
          deletions: st.deletions,
          snapshot_count: snaps.length,
          latest_snapshot_id: snaps[0]?.id || null,
          latest_snapshot_at: snaps[0]?.createdAt || null,
        });
      }
    } catch {
      // Non-git workspace: surface files tracked in recent checkpoints AND recent file snapshots inside ws
      const seen = new Set();
      const wsPrefix = path.resolve(ws) + path.sep;
      for (const cp of checkpoints) {
        for (const f of cp.files || []) {
          if (!f?.path || seen.has(f.path)) continue;
          seen.add(f.path);
          const snaps = await listFileSnapshots(f.path).catch(() => []);
          fileList.push({
            file: path.relative(ws, f.path),
            abs_path: f.path,
            status: "S",
            additions: 0,
            deletions: 0,
            snapshot_count: snaps.length,
            latest_snapshot_id: snaps[0]?.id || f.snapshot_id || null,
            latest_snapshot_at: snaps[0]?.createdAt || f.recorded_at || null,
          });
        }
      }
      const allSnaps = await listAllSnapshots(80).catch(() => []);
      for (const s of allSnaps) {
        const tp = s.targetPath ? path.resolve(s.targetPath) : "";
        if (!tp || !tp.startsWith(wsPrefix) || seen.has(tp)) continue;
        if (!fs.existsSync(tp)) continue;
        seen.add(tp);
        const snaps = await listFileSnapshots(tp).catch(() => []);
        fileList.push({
          file: path.relative(ws, tp),
          abs_path: tp,
          status: "S",
          additions: 0,
          deletions: 0,
          snapshot_count: snaps.length || 1,
          latest_snapshot_id: snaps[0]?.id || s.id || null,
          latest_snapshot_at: snaps[0]?.createdAt || s.createdAt || null,
        });
        if (fileList.length >= 25) break;
      }
    }

    sendJson(res, 200, {
      ok: true,
      available: true,
      workspace: ws,
      is_git_repo: isGitRepo,
      branch,
      files: fileList,
      checkpoints,
      workspace_checkpoints: workspaceCheckpoints,
    });
    return true;
  }

  if (pathname === "/api/cooperation/changes/diff" && req.method === "GET") {
    try {
      const ws = getEffectiveWorkspaceDir(url?.searchParams?.get("workspace_dir") || "");
      const file = String(url?.searchParams?.get("file") || "").trim();
      if (!file) {
        sendJson(res, 400, { ok: false, error: "file query parameter is required" });
        return true;
      }
      const abs = path.isAbsolute(file) ? resolvePath(file) : path.resolve(ws, file);
      assertPathAllowed(abs);
      let diff = "";
      try {
        const [{ stdout: unstaged }, { stdout: staged }] = await Promise.all([
          runGit(ws, ["diff", "--", file]),
          runGit(ws, ["diff", "--cached", "--", file]),
        ]);
        diff = [staged.trim(), unstaged.trim()].filter(Boolean).join("\n\n");
      } catch {
        // non-git or untracked
      }
      if (!diff && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        // Non-git fallback: diff against latest pre-edit snapshot if available
        const snaps = await listFileSnapshots(abs).catch(() => []);
        if (snaps[0]?.snapshotPath && fs.existsSync(snaps[0].snapshotPath)) {
          // git diff --no-index is cross-platform (no /usr/bin/diff on Windows);
          // it exits 1 when files differ, which is the expected case here.
          diff = await new Promise((resolve) => {
            execFile(
              resolveGit(),
              ["diff", "--no-index", "--", snaps[0].snapshotPath, abs],
              { timeout: 6000, maxBuffer: 2 * 1024 * 1024 },
              (_err, stdout) => resolve(String(stdout || "").trim()),
            );
          });
          if (!diff) diff = "(当前文件与最近快照一致，无差异)";
        } else {
          const raw = await fsp.readFile(abs, "utf8");
          const lines = raw.split("\n").slice(0, 300);
          diff = `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;
        }
      }
      sendJson(res, 200, { ok: true, file, diff: diff || "(无差异)" });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return true;
  }

  // ===== MUTATION ROUTES =====
  if (
    pathname.startsWith("/api/cooperation/changes/") ||
    pathname.startsWith("/api/cooperation/actions/") ||
    pathname === "/api/cooperation/open-file"
  ) {
    if (!ctx.verifyMutationAuth(req, res)) return true;

    try {
      if ((pathname === "/api/cooperation/open-file" || pathname === "/api/cooperation/changes/open-file") && req.method === "POST") {
        const body = await readJsonBody(req);
        let target = String(body.abs_path || "").trim();
        if (!target && body.file) {
          const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
          target = path.resolve(ws, String(body.file).trim());
        }
        if (!target) {
          sendJson(res, 400, { ok: false, error: "file or abs_path is required" });
          return true;
        }
        const resolved = resolvePath(target);
        assertPathAllowed(resolved);
        if (!fs.existsSync(resolved)) {
          sendJson(res, 404, { ok: false, error: `文件不存在: ${resolved}` });
          return true;
        }
        await openExternal(resolved, { timeout: 6000 });
        sendJson(res, 200, { ok: true, opened: resolved, platform: process.platform });
        return true;
      }

      if (pathname === "/api/cooperation/changes/checkpoint" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const cp = createCheckpoint({
          workspace_path: ws,
          label: body.label || "",
          session_key: body.session_key || "",
          files: Array.isArray(body.files) ? body.files : [],
        });
        sendJson(res, 200, { ok: true, checkpoint: cp });
        return true;
      }

      if (pathname === "/api/cooperation/changes/rollback" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");

        // Mode 1: Batch rollback an entire Turn Checkpoint
        if (body.checkpoint_id) {
          const cp = getCheckpointById(body.checkpoint_id);
          if (!cp) {
            sendJson(res, 404, { ok: false, error: "Checkpoint not found" });
            return true;
          }
          const restored = [];
          const errors = [];
          for (const entry of cp.files || []) {
            try {
              const target = resolvePath(entry.path);
              assertPathAllowed(target);
              const snap = await rollbackFileSnapshot(target, entry.snapshot_id || null);
              restored.push({ path: target, snapshot_id: snap.id });
            } catch (e) {
              errors.push({ path: entry.path, error: e.message });
            }
          }
          emitWorkspaceChange({ tool: "checkpoint_rollback", checkpoint_id: cp.id });
          sendJson(res, 200, { ok: errors.length === 0, checkpoint_id: cp.id, restored, errors });
          return true;
        }

        // Mode 2: Single file rollback (snapshot first, or optional git checkout if requested)
        const rawFile = String(body.file || body.path || "").trim();
        if (!rawFile) {
          sendJson(res, 400, { ok: false, error: "Provide file or checkpoint_id" });
          return true;
        }
        const abs = path.isAbsolute(rawFile) ? resolvePath(rawFile) : path.resolve(ws, rawFile);
        assertPathAllowed(abs);
        const snaps = await listFileSnapshots(abs).catch(() => []);
        if (snaps.length > 0) {
          const restored = await rollbackFileSnapshot(abs, body.snapshot_id || null);
          emitWorkspaceChange({ tool: "rollback_file", path: abs });
          sendJson(res, 200, { ok: true, mode: "snapshot", path: abs, snapshot: restored });
          return true;
        }
        if (body.fallback_git === true) {
          await runGit(ws, ["checkout", "--", rawFile]);
          emitWorkspaceChange({ tool: "git_checkout", path: abs });
          sendJson(res, 200, { ok: true, mode: "git_checkout", path: abs });
          return true;
        }
        sendJson(res, 404, { ok: false, error: `No snapshots found for ${rawFile}` });
        return true;
      }

      if (pathname === "/api/cooperation/changes/workspace-checkpoint" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        assertPathAllowed(ws);
        const cp = await createWorkspaceCheckpoint({
          workspaceDir: ws,
          label: body.label || "",
          sessionKey: body.session_key || "",
        });
        const { files, ...summary } = cp;
        emitWorkspaceChange({ tool: "workspace_checkpoint_create", checkpoint_id: cp.id });
        sendJson(res, 200, { ok: true, checkpoint: summary });
        return true;
      }

      if (pathname === "/api/cooperation/changes/workspace-checkpoint-rollback" && req.method === "POST") {
        const body = await readJsonBody(req);
        // Overwriting the workspace requires explicit double confirmation
        // from the HUD (two confirm dialogs -> confirmed: true).
        if (body.confirmed !== true) {
          sendJson(res, 200, {
            ok: false,
            confirmation_required: true,
            message: "回滚将覆盖当前工作区代码与 HANDOFF.md（回滚前会自动打安全快照），请二次确认。",
          });
          return true;
        }
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        assertPathAllowed(ws);
        const result = await rollbackWorkspaceCheckpoint(String(body.checkpoint_id || ""), { workspaceDir: ws });
        const map = await generateRepoMap(ws, { maxChars: 5000 }).catch(() => null);
        const contextParts = [
          `[已回滚到存档点「${result.checkpoint.label}」，以下为新会话上下文]`,
        ];
        if (result.handoff.trim()) contextParts.push(`### HANDOFF.md\n${result.handoff.trim().slice(0, 4000)}`);
        if (map?.text) contextParts.push(`### RepoMap\n${map.text}`);
        emitWorkspaceChange({ tool: "workspace_checkpoint_rollback", checkpoint_id: result.checkpoint.id });
        sendJson(res, 200, {
          ok: true,
          checkpoint: result.checkpoint,
          safety_checkpoint: result.safety_checkpoint,
          restored_count: result.restored_count,
          deleted: result.deleted,
          context_text: contextParts.join("\n\n"),
        });
        return true;
      }

      if (pathname === "/api/cooperation/changes/commit" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "当前处于急停暂停状态，请先恢复后再提交。" });
          return true;
        }
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const message = String(body.message || "").trim();
        if (!message) {
          sendJson(res, 400, { ok: false, error: "commit message is required" });
          return true;
        }
        const shouldPush = body.push !== false;
        if (Array.isArray(body.files) && body.files.length > 0) {
          await runGit(ws, ["add", "--", ...body.files.map((f) => String(f))]);
        } else {
          await runGit(ws, ["add", "-A"]);
        }
        const { stdout } = await runGit(ws, ["commit", "-m", message]);
        emitWorkspaceChange({ tool: "git_commit", workspace: ws });

        let pushed = false;
        let pushSkipped = false;
        let pushOutput = "";
        let pushError = "";
        let pushMessage = "";

        if (shouldPush) {
          const remotesRaw = await runGit(ws, ["remote"]).then((r) => r.stdout.trim()).catch(() => "");
          const remotes = remotesRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          if (!remotes.length) {
            pushSkipped = true;
            pushMessage = "本地已提交（该仓库未配置远程仓库，已跳过推送）";
          } else {
            try {
              const hasUpstream = await runGit(ws, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
                .then(() => true)
                .catch(() => false);
              let pushRes;
              if (hasUpstream) {
                pushRes = await runGit(ws, ["push"], 35_000);
              } else {
                const branch = (await runGit(ws, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
                const remoteName = remotes.includes("origin") ? "origin" : remotes[0];
                pushRes = await runGit(ws, ["push", "-u", remoteName, branch], 35_000);
              }
              pushed = true;
              pushOutput = String(pushRes.stdout || pushRes.stderr || "").trim();
              emitWorkspaceChange({ tool: "git_push", workspace: ws });
            } catch (err) {
              const detail = String(err?.stderr || err?.stdout || err?.message || "推送失败").trim();
              pushError = detail.split(/\r?\n/).slice(-3).join(" ").slice(0, 220);
            }
          }
        }

        sendJson(res, 200, {
          ok: true,
          committed: true,
          pushed,
          push_skipped: pushSkipped,
          push_message: pushMessage,
          push_output: pushOutput,
          push_error: pushError,
          output: stdout.trim(),
        });
        return true;
      }

      if (pathname === "/api/cooperation/actions/write-code" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停开关已激活，已阻止写入文件。" });
          return true;
        }
        const body = await readJsonBody(req);
        const rawTarget = String(body.path || "").trim();
        if (!rawTarget) {
          sendJson(res, 400, { ok: false, error: "target file path is required" });
          return true;
        }
        const content = String(body.content ?? "");
        let fullPath;
        if (path.isAbsolute(rawTarget) || rawTarget.startsWith("~/")) {
          fullPath = resolvePath(rawTarget);
        } else {
          const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
          fullPath = path.resolve(ws, rawTarget);
        }
        assertPathAllowed(fullPath);
        await fsp.mkdir(path.dirname(fullPath), { recursive: true });
        // Mandatory snapshot before overwrite
        const snap = await createFileSnapshot(fullPath).catch(() => null);
        await fsp.writeFile(fullPath, content, "utf8");
        if (snap) {
          try {
            const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
            appendFileToActiveCheckpoint({
              workspace_path: ws,
              file_path: fullPath,
              snapshot_id: snap.id,
              session_key: body.session_key || "",
            });
          } catch {
            // ignore if no active workspace
          }
        }
        emitWorkspaceChange({ tool: "cooperation_write_code", path: fullPath });
        sendJson(res, 200, {
          ok: true,
          path: fullPath,
          bytes: Buffer.byteLength(content, "utf8"),
          snapshot_id: snap?.id || null,
        });
        return true;
      }

      if (pathname === "/api/cooperation/actions/apply-patch" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停开关已激活，已阻止应用 Patch。" });
          return true;
        }
        const body = await readJsonBody(req);
        const patchText = String(body.patch || "");
        if (!patchText.trim()) {
          sendJson(res, 400, { ok: false, error: "patch content is required" });
          return true;
        }
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const tmpPatch = path.join(os.tmpdir(), `cooperation-patch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.diff`);
        await fsp.writeFile(tmpPatch, patchText.endsWith("\n") ? patchText : `${patchText}\n`, "utf8");

        try {
          // Mandatory pre-flight check via `git apply --check`
          await execFileAsync(resolveGit(), ["-C", ws, "apply", "--check", tmpPatch], { timeout: 10_000 });

          // Snapshot every file touched by the patch before applying
          const touched = extractPatchTouchedFiles(patchText);
          const snapshots = [];
          for (const rel of touched) {
            const abs = path.resolve(ws, rel);
            assertPathAllowed(abs);
            const snap = await createFileSnapshot(abs).catch(() => null);
            if (snap) {
              snapshots.push({ path: abs, snapshot_id: snap.id });
              appendFileToActiveCheckpoint({
                workspace_path: ws,
                file_path: abs,
                snapshot_id: snap.id,
                session_key: body.session_key || "",
              });
            }
          }

          await execFileAsync(resolveGit(), ["-C", ws, "apply", tmpPatch], { timeout: 10_000 });

          emitWorkspaceChange({ tool: "cooperation_apply_patch", workspace: ws, files: touched });
          sendJson(res, 200, { ok: true, workspace: ws, files: touched, snapshots });
        } finally {
          await fsp.unlink(tmpPatch).catch(() => {});
        }
        return true;
      }

      if (pathname === "/api/cooperation/actions/run-terminal" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停开关已激活，已阻止发送到终端。" });
          return true;
        }
        const body = await readJsonBody(req);
        const command = String(body.command || "").trim();
        if (!command) {
          sendJson(res, 400, { ok: false, error: "command is required" });
          return true;
        }
        const isDangerous = DANGEROUS_CMD_RE.test(command);
        if (isDangerous && body.confirmed !== true) {
          sendJson(res, 200, {
            ok: false,
            confirmation_required: true,
            dangerous: true,
            command,
            message: "检测到潜在高危命令（如 rm -rf / sudo / git reset --hard），请二次确认后再发送到终端。",
          });
          return true;
        }
        let sessionId = String(body.session_id || "").trim();
        if (!sessionId) {
          const listRes = await listTerminalSessions({ app: "all" });
          const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
          if (!sessions.length) {
            sendJson(res, 404, { ok: false, error: "未找到活跃终端会话，请先打开终端窗口。" });
            return true;
          }
          sessionId = (sessions.find((s) => s.active) || sessions[0]).session_id;
        }
        const sendRes = await sendTerminalCommand({
          session_id: sessionId,
          command,
          press_enter: body.press_enter !== false,
          wait_seconds: 0,
        });
        sendJson(res, 200, { ok: true, session_id: sessionId, result: sendRes });
        return true;
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || "Bad request" });
      return true;
    }
  }

  return false;
}
