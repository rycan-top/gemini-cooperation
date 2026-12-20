import { pickFolder, runOsascript, unsupportedResult } from "../../platform.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  addPromptHistory,
  getAllSettings,
  getFolderById,
  getSessionDraft,
  getSetting,
  listFolders,
  listPromptHistory,
  listQueueItems,
  saveSessionDraft,
  setSetting,
  upsertFolder,
  upsertQueueRun,
} from "../db.js";
import {
  AUTO_CONTEXT_STATE_KEY,
  VERIFY_BY_PROJECT_KEY,
  computeGitSnapshot,
  contextEligible,
  decideAutoChips,
  handoffDowngrade,
  hashText,
  inferVerifyCommand,
  isCodingTask,
  parseAutoContextState,
  parseHandoffBranch,
  repoMapStructure,
  shouldResendRepoMap,
  verifyNeedsConfirm,
} from "../queue_automation.js";
import {
  getActiveWorkspaceInfo,
  getEffectiveWorkspaceDir,
  setActiveWorkspaceDirect,
} from "../../tools/workspace.js";
import { listTerminalSessions, readTerminalOutput } from "../../tools/terminal.js";
import { assertPathAllowed, resolvePath } from "../../utils.js";
import { generateRepoMap } from "../../repo_map.js";
import {
  readFileIfExists,
  readJsonBody,
  runGit,
  sendJson,
  summarizeHandoffMarkdown,
} from "./helpers.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  "build",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  ".build",
  "coverage",
]);

async function walkWorkspaceFiles(rootDir, { maxFiles = 2500, maxDepth = 7 } = {}) {
  const results = [];
  async function walk(dir, depth) {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith(".") && entry.name !== ".env.example" && entry.name !== ".github") {
        if (IGNORED_DIRS.has(entry.name) || entry.isDirectory()) continue;
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        results.push(path.relative(rootDir, full).split(path.sep).join("/")); // API paths are posix-style on every platform
      }
    }
  }
  await walk(rootDir, 0);
  return results;
}

function fuzzyScoreFile(relPath, query) {
  if (!query) return 1;
  const q = query.toLowerCase();
  const low = relPath.toLowerCase();
  const base = path.basename(low);
  if (base === q) return 1000;
  if (base.startsWith(q)) return 600 - relPath.length * 0.1;
  if (base.includes(q)) return 400 - relPath.length * 0.1;
  if (low.includes(q)) return 200 - relPath.length * 0.1;
  // Subsequence match
  let qi = 0;
  for (let i = 0; i < low.length && qi < q.length; i += 1) {
    if (low[i] === q[qi]) qi += 1;
  }
  if (qi === q.length) return 50 - relPath.length * 0.05;
  return 0;
}

function extractErrorSnippetFromTerminal(rawText) {
  const lines = String(rawText || "").split("\n").slice(-60);
  if (!lines.length) return "";
  const errorRe = /(error|exception|traceback|failed|fail\b|panic|syntaxerror|typeerror|referenceerror|assertionerror|exit code [1-9]|command failed|npm err|enoent|eaddrinuse|cannot find)/i;
  let firstErrIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (errorRe.test(lines[i])) {
      firstErrIdx = i;
      break;
    }
  }
  const chosen = firstErrIdx >= 0 ? lines.slice(Math.max(0, firstErrIdx - 3)) : lines.slice(-30);
  return chosen.join("\n").trim();
}

async function pickMacFolderViaDialog({ prompt = "选择项目工作区文件夹", initialPath = "" } = {}) {
  if (process.platform === "win32") {
    const picked = await pickFolder({ prompt, initialPath });
    return { cancelled: Boolean(picked.cancelled), path: picked.path || "" };
  }
  if (process.platform !== "darwin") {
    return { ...unsupportedResult("folder-picker", process.platform, "请手动输入文件夹路径。"), cancelled: true, path: "" };
  }
  const safePrompt = String(prompt || "选择项目工作区文件夹").replace(/["\\\n\r]/g, " ");
  let defaultLocClause = "";
  if (initialPath) {
    try {
      const resolved = resolvePath(initialPath);
      const target = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
        ? resolved
        : path.dirname(resolved);
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
        const escaped = target.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        defaultLocClause = ` default location (POSIX file "${escaped}")`;
      }
    } catch {
      // ignore invalid initialPath
    }
  }
  const script = `POSIX path of (choose folder with prompt "${safePrompt}"${defaultLocClause})`;
  try {
    const { stdout } = await runOsascript(["-e", script], {
      timeout: 120_000,
    });
    const raw = String(stdout || "").trim();
    if (!raw) return { cancelled: true, path: "" };
    const clean = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
    return { cancelled: false, path: clean };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || "");
    if (msg.includes("-128") || /user canceled/i.test(msg)) {
      return { cancelled: true, path: "" };
    }
    throw new Error(msg.trim() || "无法打开系统文件夹选择器");
  }
}

async function findWorkspaceDoc(ws, fname) {
  let foundDir = ws;
  let content = await readFileIfExists(path.join(ws, fname));
  if (!content.trim()) {
    let cur = ws;
    for (let depth = 0; depth < 3; depth += 1) {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
      const candidate = path.join(cur, fname);
      try {
        assertPathAllowed(candidate);
        const raw = await readFileIfExists(candidate);
        if (raw.trim()) {
          content = raw;
          foundDir = cur;
          break;
        }
      } catch {
        break;
      }
    }
  }
  let mtimeMs = 0;
  if (content.trim()) {
    try {
      mtimeMs = fs.statSync(path.join(foundDir, fname)).mtimeMs;
    } catch {}
  }
  return { content, foundDir, mtimeMs };
}

export async function handleWorkspaceRoutes(req, res, pathname, url, ctx) {
  // ===== GET ROUTES (read-only) =====

  if (pathname === "/api/cooperation/workspace" && req.method === "GET") {
    const info = await getActiveWorkspaceInfo();
    const projectFolders = listFolders().filter((f) => Boolean(f.workspace_path));
    sendJson(res, 200, { ok: true, ...info, project_folders: projectFolders });
    return true;
  }

  if (pathname === "/api/cooperation/workspace/files" && req.method === "GET") {
    let ws;
    try {
      ws = getEffectiveWorkspaceDir(url?.searchParams?.get("workspace_dir") || "");
    } catch {
      sendJson(res, 200, { ok: true, available: false, workspace: null, files: [] });
      return true;
    }
    const q = String(url?.searchParams?.get("q") || "").trim();
    const limit = Math.max(1, Math.min(Number(url?.searchParams?.get("limit") || 40), 120));
    const allFiles = await walkWorkspaceFiles(ws);
    const scored = allFiles
      .map((rel) => ({ rel, score: fuzzyScoreFile(rel, q) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel))
      .slice(0, limit)
      .map((x) => ({ path: x.rel, abs_path: path.join(ws, x.rel) }));
    sendJson(res, 200, { ok: true, available: true, workspace: ws, query: q, files: scored });
    return true;
  }

  if (pathname === "/api/cooperation/workspace/file-snippet" && req.method === "GET") {
    try {
      const ws = getEffectiveWorkspaceDir(url?.searchParams?.get("workspace_dir") || "");
      const rel = String(url?.searchParams?.get("path") || "").trim();
      if (!rel) {
        sendJson(res, 400, { ok: false, error: "path is required" });
        return true;
      }
      const fullPath = path.isAbsolute(rel) ? resolvePath(rel) : path.resolve(ws, rel);
      assertPathAllowed(fullPath);
      const raw = await fsp.readFile(fullPath, "utf8");
      const lines = raw.split("\n");
      const start = Math.max(1, Number(url?.searchParams?.get("start") || 1));
      const requestedEnd = Number(url?.searchParams?.get("end") || 0);
      const end = requestedEnd > 0 ? Math.min(lines.length, requestedEnd) : Math.min(lines.length, start + 199);
      const snippet = lines.slice(start - 1, end).join("\n");
      const truncated = snippet.length > 8000 ? `${snippet.slice(0, 8000)}\n... (已截断)` : snippet;
      sendJson(res, 200, {
        ok: true,
        path: rel,
        abs_path: fullPath,
        start_line: start,
        end_line: end,
        total_lines: lines.length,
        content: truncated,
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return true;
  }

  if (pathname === "/api/cooperation/workspace/context-chip" && req.method === "GET") {
    const kind = String(url?.searchParams?.get("kind") || "").trim().toLowerCase();
    try {
      if (kind === "terminal_error") {
        let sessions = [];
        try {
          const listRes = await listTerminalSessions({ app: "all" });
          sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
        } catch {
          sessions = [];
        }
        if (!sessions.length) {
          sendJson(res, 200, {
            ok: true,
            available: false,
            kind,
            label: "终端报错",
            text: "",
            reason: "未检测到已打开的 iTerm / Terminal 窗口（可打开终端，或在 IDE 选中报错按 ⌘⇧E 抓取）",
          });
          return true;
        }
        const preferred = sessions.find((s) => s.is_active || s.active) || sessions[0];
        const outRes = await readTerminalOutput({ session_id: preferred.session_id, lines: 60 });
        const snippet = extractErrorSnippetFromTerminal(outRes?.output || "");
        sendJson(res, 200, {
          ok: true,
          available: Boolean(snippet),
          kind,
          label: `终端(${preferred.title || preferred.app})`,
          session_id: preferred.session_id,
          text: snippet ? `\`\`\`text\n# Terminal output (${preferred.title || preferred.app})\n${snippet}\n\`\`\`` : "",
          reason: snippet ? "" : "当前终端窗口暂无可读输出",
        });
        return true;
      }

      const ws = getEffectiveWorkspaceDir(url?.searchParams?.get("workspace_dir") || "");
      if (kind === "repo_map") {
        const map = await generateRepoMap(ws, { maxChars: 5000 });
        sendJson(res, 200, {
          ok: true,
          available: map.total > 0,
          kind,
          label: `RepoMap (${path.basename(ws)})`,
          text: map.total > 0 ? `### RepoMap\n${map.text}` : "",
          reason: map.total > 0 ? "" : "工作区未扫描到源码文件",
        });
        return true;
      }
      if (kind === "diff") {
        try {
          const [{ stdout: statOut }, { stdout: diffOut }] = await Promise.all([
            runGit(ws, ["diff", "--stat"]),
            runGit(ws, ["diff"]),
          ]);
          const combined = diffOut.trim();
          if (!combined && !statOut.trim()) {
            const { stdout: statusOut } = await runGit(ws, ["status", "--short"]);
            sendJson(res, 200, {
              ok: true,
              available: Boolean(statusOut.trim()),
              kind,
              label: "Git 状态",
              text: statusOut.trim() ? `\`\`\`text\n# git status (${path.basename(ws)})\n${statusOut.trim()}\n\`\`\`` : "",
              reason: statusOut.trim() ? "" : "工作区暂无未提交变更",
            });
            return true;
          }
          let body = combined;
          if (body.length > 8000) {
            const { stdout: namesOut } = await runGit(ws, ["diff", "--name-only"]);
            const top3 = namesOut.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 3);
            let topDiff = "";
            if (top3.length) {
              const res3 = await runGit(ws, ["diff", "--", ...top3]);
              topDiff = res3.stdout.slice(0, 6500);
            }
            body = `# git diff --stat\n${statOut.trim()}\n\n# 最近变更文件节选 (${top3.join(", ")})\n${topDiff}`;
          }
          sendJson(res, 200, {
            ok: true,
            available: true,
            kind,
            label: `Git Diff (${path.basename(ws)})`,
            text: `\`\`\`diff\n${body.trim()}\n\`\`\``,
          });
        } catch {
          sendJson(res, 200, { ok: true, available: false, kind, label: "Git Diff", text: "", reason: "当前目录非 Git 仓库" });
        }
        return true;
      }

      if (kind === "handoff" || kind === "plan" || kind === "research_note") {
        const fname = kind === "plan" ? "PLAN.md" : kind === "research_note" ? "RESEARCH_NOTE.md" : "HANDOFF.md";
        const { content, foundDir } = await findWorkspaceDoc(ws, fname);
        if (!content.trim()) {
          sendJson(res, 200, { ok: true, available: false, kind, label: fname, text: "", reason: `工作区未找到 ${fname}` });
          return true;
        }
        const trimmed = summarizeHandoffMarkdown(content, 4000);
        sendJson(res, 200, {
          ok: true,
          available: true,
          kind,
          label: `${fname} (${path.basename(foundDir)})`,
          text: `### ${fname} (${foundDir})\n${trimmed}`,
        });
        return true;
      }

      sendJson(res, 400, { ok: false, error: `Unsupported context chip kind: ${kind}` });
    } catch (err) {
      sendJson(res, 200, { ok: true, available: false, kind, text: "", reason: err.message });
    }
    return true;
  }

  const preambleMatch = pathname.match(/^\/api\/cooperation\/folders\/([^/]+)\/context-preamble$/);
  if (preambleMatch && req.method === "GET") {
    const folder = getFolderById(decodeURIComponent(preambleMatch[1]));
    if (!folder) {
      sendJson(res, 404, { ok: false, error: "Folder not found" });
      return true;
    }
    const parts = [];
    parts.push(`[项目上下文 · ${folder.name}]`);
    if (folder.workspace_path) {
      parts.push(`- 工作区路径: \`${folder.workspace_path}\``);
      try {
        const { stdout } = await runGit(folder.workspace_path, ["rev-parse", "--abbrev-ref", "HEAD"], 4000);
        if (stdout.trim()) parts.push(`- 当前分支: \`${stdout.trim()}\``);
      } catch {
        // non-git workspace
      }
    }
    if (folder.verify_cmd) {
      parts.push(`- 默认验证命令: \`${folder.verify_cmd}\``);
    }
    if (folder.project_rules && folder.project_rules.trim()) {
      parts.push(`\n### 项目规则与约定\n${folder.project_rules.trim()}`);
    }
    if (folder.auto_inject_handoff && folder.workspace_path) {
      const handoffRaw = await readFileIfExists(path.join(folder.workspace_path, "HANDOFF.md"));
      if (handoffRaw.trim()) {
        parts.push(`\n### HANDOFF.md 摘要\n${summarizeHandoffMarkdown(handoffRaw, 3000)}`);
      } else {
        const planRaw = await readFileIfExists(path.join(folder.workspace_path, "PLAN.md"));
        if (planRaw.trim()) {
          parts.push(`\n### PLAN.md 摘要\n${summarizeHandoffMarkdown(planRaw, 3000)}`);
        }
      }
    }
    sendJson(res, 200, {
      ok: true,
      folder_id: folder.id,
      folder_name: folder.name,
      workspace_path: folder.workspace_path,
      verify_cmd: folder.verify_cmd,
      preamble: parts.join("\n"),
    });
    return true;
  }

  if (pathname === "/api/cooperation/history" && req.method === "GET") {
    const session_key = url?.searchParams?.get("session_key") || "";
    const limit = Number(url?.searchParams?.get("limit") || 50);
    sendJson(res, 200, { ok: true, items: listPromptHistory({ session_key, limit }) });
    return true;
  }

  const draftGetMatch = pathname.match(/^\/api\/cooperation\/drafts\/([^/]+)$/);
  if (draftGetMatch && req.method === "GET") {
    const sKey = decodeURIComponent(draftGetMatch[1]);
    sendJson(res, 200, { ok: true, draft: getSessionDraft(sKey) });
    return true;
  }

  // ===== MUTATION ROUTES (require auth) =====
  if (
    pathname === "/api/cooperation/workspace/activate" ||
    pathname === "/api/cooperation/workspace/pick-folder" ||
    pathname === "/api/cooperation/workspace/init-git" ||
    pathname === "/api/cooperation/queue/automation/prepare" ||
    pathname === "/api/cooperation/queue/automation/verify-command" ||
    pathname === "/api/cooperation/history" ||
    /^\/api\/cooperation\/drafts\/[^/]+$/.test(pathname) ||
    /^\/api\/cooperation\/folders\/[^/]+(\/activate)?$/.test(pathname)
  ) {
    if (req.method === "DELETE") return false; // let core folder DELETE handle it
    if (!ctx.verifyMutationAuth(req, res)) return true;

    try {
      if (pathname === "/api/cooperation/queue/automation/verify-command" && req.method === "POST") {
        // Persist a user-confirmed / user-edited Verify command per project.
        const body = await readJsonBody(req);
        let ws = "";
        try { ws = getEffectiveWorkspaceDir(body.workspace_dir || ""); } catch { ws = ""; }
        const cmd = String(body.cmd || "").trim().slice(0, 240);
        if (!ws) { sendJson(res, 400, { ok: false, error: "no workspace" }); return true; }
        let byProject = {};
        try { byProject = JSON.parse(getSetting(VERIFY_BY_PROJECT_KEY, "{}")) || {}; } catch { byProject = {}; }
        if (cmd) byProject[ws] = { cmd, confirmed: true, updated_at: new Date().toISOString() };
        else delete byProject[ws];
        setSetting(VERIFY_BY_PROJECT_KEY, JSON.stringify(byProject));
        sendJson(res, 200, { ok: true, workspace: ws, cmd });
        return true;
      }

      if (pathname === "/api/cooperation/queue/automation/prepare" && req.method === "POST") {
        // Phase 4 queue automation: decide auto RepoMap/HANDOFF chips for
        // this session+workspace and (when task text is given) infer a
        // Verify Gate command for coding tasks. Chips are returned to the
        // composer UI where they stay visible and removable before send;
        // nothing is sent or enqueued here.
        const body = await readJsonBody(req);
        const allSettings = getAllSettings();
        const settings = { ...allSettings, auto_enabled: allSettings.queue_automation_enabled };
        const sessionKey = String(body.session_key || "sess_default").trim() || "sess_default";
        const taskText = String(body.text || "").slice(0, 20000);
        let ws = "";
        try {
          ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        } catch {
          ws = "";
        }
        if (body.snapshot_only) {
          sendJson(res, 200, {
            ok: true, workspace: ws || null,
            git_snapshot: ws ? await computeGitSnapshot(ws) : "",
          });
          return true;
        }
        const eligible = contextEligible(taskText);
        const state = parseAutoContextState(getSetting(AUTO_CONTEXT_STATE_KEY, "{}"));
        const record = state[sessionKey] || null;

        // Short confirmations / chat: never inject; withdraw unsent auto
        // chips and un-consume their one-shot state so a later coding
        // message in this session can still receive context.
        if (!eligible) {
          const attached = Array.isArray(body.auto_chips_attached) ? body.auto_chips_attached : [];
          if (record && attached.length) {
            const reset = { ...record };
            if (attached.includes("repo_map")) { reset.repo_head = ""; reset.repo_map_hash = ""; reset.repo_map_files = []; }
            if (attached.includes("handoff")) { reset.handoff_hash = ""; reset.handoff_workspace = ""; }
            state[sessionKey] = reset;
            setSetting(AUTO_CONTEXT_STATE_KEY, JSON.stringify(parseAutoContextState(JSON.stringify(state))));
          }
          sendJson(res, 200, {
            ok: true, workspace: ws || null, session_key: sessionKey,
            chips: [], withdraw_auto_chips: true, coding_task: false, verify: null,
            reasons: { repo_map: "chat_or_short", handoff: "chat_or_short" },
          });
          return true;
        }

        let gitHead = "";
        let gitBranch = "";
        if (ws) {
          try {
            const { stdout } = await runGit(ws, ["rev-parse", "HEAD"], 4000);
            gitHead = stdout.trim();
          } catch { gitHead = ""; }
          try {
            const { stdout } = await runGit(ws, ["rev-parse", "--abbrev-ref", "HEAD"], 4000);
            gitBranch = stdout.trim();
          } catch { gitBranch = ""; }
        }
        const handoff = ws ? await findWorkspaceDoc(ws, "HANDOFF.md") : { content: "", foundDir: ws, mtimeMs: 0 };
        const handoffHash = handoff.content.trim() ? hashText(handoff.content) : "";
        const sessionHasHistory = !record && !body.is_new_session && !body.workspace_changed && !body.force_handoff && (
          listPromptHistory({ session_key: sessionKey, limit: 5 }).some((h) => h.session_key === sessionKey)
          || listQueueItems().some((q) => (q.session_key || "sess_default") === sessionKey)
        );
        const decision = decideAutoChips({
          settings,
          record,
          workspace: ws,
          gitHead,
          handoffHash,
          isNewSession: Boolean(body.is_new_session),
          workspaceChanged: Boolean(body.workspace_changed),
          sessionHasHistory,
          forceHandoff: Boolean(body.force_handoff),
        });
        const nextRecord = { ...decision.nextRecord, repo_map_hash: record?.repo_map_hash || "", repo_map_files: record?.repo_map_files || [] };
        const chips = [];
        if (decision.attachRepoMap && ws) {
          const map = await generateRepoMap(ws, { maxChars: 5000 });
          if (map.total > 0) {
            const files = repoMapStructure(map.text);
            const mapHash = hashText(map.text);
            // HEAD moved but structure barely changed: do not resend.
            const structureGate = decision.reasons.repo_map === "head_changed"
              && record?.repo_map_hash && !shouldResendRepoMap(record.repo_map_files || [], files);
            nextRecord.repo_map_hash = mapHash;
            nextRecord.repo_map_files = files.slice(0, 200);
            if (structureGate) {
              decision.reasons.repo_map = "structure_unchanged";
            } else {
              chips.push({
                kind: "repo_map",
                label: `RepoMap (${path.basename(ws)})`,
                text: `### RepoMap\n${map.text}`,
                auto: true,
                reason: decision.reasons.repo_map,
              });
            }
          }
        }
        if (decision.attachHandoff && handoff.content.trim()) {
          const down = handoffDowngrade({
            mtimeMs: handoff.mtimeMs,
            handoffBranch: parseHandoffBranch(handoff.content),
            currentBranch: gitBranch,
          });
          if (down.downgrade) {
            const ageH = handoff.mtimeMs ? Math.max(1, Math.round((Date.now() - handoff.mtimeMs) / 3600000)) : 0;
            chips.push({
              kind: "handoff",
              label: `HANDOFF 提示 (${path.basename(handoff.foundDir)})`,
              text: down.reason === "branch_mismatch"
                ? `提示：工作区有 HANDOFF.md，但其记录的分支与当前分支（${gitBranch}）不一致，未自动注入摘要；需要时请先确认再手动 +HANDOFF。`
                : `提示：工作区有 HANDOFF.md，但已 ${ageH} 小时未更新（>72h），未自动注入摘要；需要时可手动 +HANDOFF。`,
              auto: true,
              reason: down.reason,
            });
          } else {
            chips.push({
              kind: "handoff",
              label: `HANDOFF.md (${path.basename(handoff.foundDir)})`,
              text: `### HANDOFF.md (${handoff.foundDir})\n${summarizeHandoffMarkdown(handoff.content, 4000)}`,
              auto: true,
              reason: decision.reasons.handoff,
            });
          }
        }
        const material = (r) => r ? [r.workspace, r.repo_head, r.repo_map_hash, r.handoff_hash, r.handoff_workspace].join("|") : "";
        if (material(record) !== material(nextRecord)) {
          state[sessionKey] = nextRecord;
          setSetting(AUTO_CONTEXT_STATE_KEY, JSON.stringify(parseAutoContextState(JSON.stringify(state))));
        }

        let verify = null;
        const coding = taskText ? isCodingTask(taskText) : false;
        if (settings.auto_enabled && settings.auto_verify_gate && coding && ws) {
          const plan = await findWorkspaceDoc(ws, "PLAN.md");
          const folder = listFolders().find((f) => f.workspace_path && path.resolve(f.workspace_path) === path.resolve(ws));
          let byProject = {};
          try { byProject = JSON.parse(getSetting(VERIFY_BY_PROJECT_KEY, "{}")) || {}; } catch { byProject = {}; }
          const saved = byProject[ws] || null;
          const inferred = inferVerifyCommand({
            taskText,
            planText: plan.content,
            folderVerifyCmd: folder?.verify_cmd || "",
            workspaceDir: ws,
            savedVerifyCmd: saved?.cmd || "",
          });
          if (inferred) {
            verify = {
              cmd: inferred.cmd,
              source: inferred.source,
              max_retries: settings.verify_max_retries,
              needs_confirm: verifyNeedsConfirm({ cmd: inferred.cmd, source: inferred.source, confirmed: Boolean(saved?.confirmed) }),
            };
          }
        }
        const gitSnapshot = body.want_snapshot && ws ? await computeGitSnapshot(ws) : "";
        sendJson(res, 200, {
          ok: true,
          settings: {
            auto_enabled: settings.auto_enabled,
            auto_repo_map: settings.auto_repo_map,
            auto_handoff: settings.auto_handoff,
            auto_verify_gate: settings.auto_verify_gate,
            verify_max_retries: settings.verify_max_retries,
          },
          workspace: ws || null,
          git_head: gitHead || null,
          git_snapshot: gitSnapshot,
          session_key: sessionKey,
          chips,
          withdraw_auto_chips: false,
          reasons: decision.reasons,
          coding_task: coding,
          verify,
        });
        return true;
      }

      if (pathname === "/api/cooperation/workspace/pick-folder" && req.method === "POST") {
        const body = await readJsonBody(req);
        const picked = await pickMacFolderViaDialog({
          prompt: body.prompt || "选择项目工作区文件夹",
          initialPath: body.initial_path || "",
        });
        if (picked.cancelled || !picked.path) {
          sendJson(res, 200, {
            ok: !picked.unsupported,
            cancelled: true,
            path: "",
            ...(picked.unsupported
              ? { unsupported: true, code: picked.code, feature: picked.feature, platform: picked.platform, error: picked.error }
              : {}),
          });
          return true;
        }
        assertPathAllowed(picked.path);
        let wsInfo = null;
        if (body.auto_activate === true) {
          await setActiveWorkspaceDirect(picked.path, body.label || undefined);
          wsInfo = await getActiveWorkspaceInfo();
          ctx.broadcastSse("workspace_changed", wsInfo);
        }
        sendJson(res, 200, {
          ok: true,
          cancelled: false,
          path: picked.path,
          workspace: wsInfo,
        });
        return true;
      }

      if (pathname === "/api/cooperation/workspace/init-git" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        assertPathAllowed(ws);
        await runGit(ws, ["init"]);
        const info = await getActiveWorkspaceInfo();
        ctx.broadcastSse("workspace_changed", info);
        sendJson(res, 200, { ok: true, workspace: info });
        return true;
      }

      if (pathname === "/api/cooperation/workspace/activate" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = await setActiveWorkspaceDirect(body.workspace_dir, body.label);
        const info = await getActiveWorkspaceInfo();
        ctx.broadcastSse("workspace_changed", info);
        sendJson(res, 200, { ok: true, ...result, workspace: info });
        return true;
      }

      const folderPutMatch = pathname.match(/^\/api\/cooperation\/folders\/([^/]+)$/);
      if (folderPutMatch && req.method === "PUT") {
        const id = decodeURIComponent(folderPutMatch[1]);
        const body = await readJsonBody(req);
        const updated = upsertFolder({ ...body, id });
        sendJson(res, 200, { ok: true, folder: updated });
        return true;
      }

      const folderActivateMatch = pathname.match(/^\/api\/cooperation\/folders\/([^/]+)\/activate$/);
      if (folderActivateMatch && req.method === "POST") {
        const id = decodeURIComponent(folderActivateMatch[1]);
        const body = await readJsonBody(req);
        const folder = getFolderById(id);
        if (!folder) {
          sendJson(res, 404, { ok: false, error: "Folder not found" });
          return true;
        }
        let wsInfo = null;
        if (folder.workspace_path) {
          await setActiveWorkspaceDirect(folder.workspace_path, folder.name);
          wsInfo = await getActiveWorkspaceInfo();
          ctx.broadcastSse("workspace_changed", wsInfo);
        }
        if (folder.verify_cmd) {
          const sKey = String(body.session_key || "sess_default").trim() || "sess_default";
          upsertQueueRun(sKey, {
            verify_cmd: folder.verify_cmd,
            verify_cwd: folder.workspace_path || "",
          });
        }
        sendJson(res, 200, { ok: true, folder, workspace: wsInfo });
        return true;
      }

      if (pathname === "/api/cooperation/history" && req.method === "POST") {
        const body = await readJsonBody(req);
        const entry = addPromptHistory(body);
        sendJson(res, 200, { ok: true, entry });
        return true;
      }

      const draftPutMatch = pathname.match(/^\/api\/cooperation\/drafts\/([^/]+)$/);
      if (draftPutMatch && req.method === "PUT") {
        const sKey = decodeURIComponent(draftPutMatch[1]);
        const body = await readJsonBody(req);
        const draft = saveSessionDraft(sKey, {
          content: body.content ?? "",
          attachments: body.attachments ?? [],
        });
        sendJson(res, 200, { ok: true, draft });
        return true;
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || "Bad request" });
      return true;
    }
  }

  return false;
}
