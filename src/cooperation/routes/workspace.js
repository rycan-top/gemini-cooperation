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
  getConversationById,
  getFolderById,
  getSessionDraft,
  getSetting,
  listConversations,
  listFolders,
  listPromptHistory,
  listQueueItems,
  saveSessionDraft,
  setSetting,
  upsertFolder,
  upsertQueueRun,
} from "../db.js";
import {
  VERIFY_BY_PROJECT_KEY,
  computeGitSnapshot,
  inferVerifyCommand,
  isCodingTask,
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
          label: `项目结构图 (${path.basename(ws)})`,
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

  if (pathname === "/api/cooperation/sessions/handoff" && req.method === "GET") {
    const t0 = Date.now();
    const qSessionKey = String(url?.searchParams?.get("session_key") || "").trim();
    const qConvId = String(url?.searchParams?.get("conv_id") || "").trim();
    const qTitle = String(url?.searchParams?.get("title") || "").trim();
    const qWorkspace = String(url?.searchParams?.get("workspace_dir") || "").trim();

    let conv = null;
    if (qConvId) {
      conv = getConversationById(qConvId);
    }
    if (!conv && (qSessionKey || qTitle)) {
      const allConvs = listConversations({ limit: 500 });
      conv = allConvs.find((c) =>
        (qSessionKey && c.session_key === qSessionKey) ||
        (qConvId && (c.id === qConvId || c.gemini_conv_id === qConvId)) ||
        (qTitle && c.title === qTitle),
      ) || null;
    }

    const effectiveSessionKey = String(conv?.session_key || qSessionKey || "").trim();
    const effectiveTitle = String(conv?.title || qTitle || effectiveSessionKey || "历史会话").trim();

    // Strip any previous injected handoff block so chained handoffs stay compact
    const cleanPromptLine = (raw) => {
      let s = String(raw || "").trim();
      s = s.replace(/^\[续接历史会话：[\s\S]*?(?:\n\n|$)/, "").trim();
      s = s.replace(/\s+/g, " ").trim();
      if (!s) return "";
      return s.length > 150 ? s.slice(0, 150) + "…" : s;
    };

    const rawRecords = [];
    if (effectiveSessionKey && effectiveSessionKey !== "sess_default") {
      const histRows = listPromptHistory({ session_key: effectiveSessionKey, limit: 30 })
        .filter((r) => r.session_key === effectiveSessionKey);
      for (const r of histRows) {
        rawRecords.push({ text: r.content, ts: r.created_at || "" });
      }
    }
    const queueRows = listQueueItems("").filter((q) => {
      if (effectiveSessionKey && effectiveSessionKey !== "sess_default" && q.session_key === effectiveSessionKey) return true;
      if (effectiveTitle && q.session_title && q.session_title === effectiveTitle) return true;
      return false;
    });
    for (const q of queueRows) {
      rawRecords.push({ text: q.content, ts: q.sent_at || q.updated_at || q.created_at || "" });
    }
    rawRecords.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));

    const seen = new Set();
    const recentPrompts = [];
    for (const rec of rawRecords) {
      const cleaned = cleanPromptLine(rec.text);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      recentPrompts.push(cleaned);
      if (recentPrompts.length >= 5) break;
    }
    recentPrompts.reverse(); // chronological order for natural reading

    // Gather active workspace git status + last 3 commits locally (pure local, zero external API)
    let wsDir = "";
    try {
      wsDir = getEffectiveWorkspaceDir(qWorkspace);
    } catch {
      wsDir = "";
    }
    let gitBranch = "";
    let gitStatusLines = [];
    let gitCommits = [];
    let hasGit = false;
    if (wsDir && fs.existsSync(wsDir)) {
      const [brRes, stRes, logRes] = await Promise.allSettled([
        runGit(wsDir, ["rev-parse", "--abbrev-ref", "HEAD"]),
        runGit(wsDir, ["status", "--short"]),
        runGit(wsDir, ["log", "-n", "3", "--oneline"]),
      ]);
      if (brRes.status === "fulfilled" && brRes.value?.stdout?.trim()) {
        hasGit = true;
        gitBranch = brRes.value.stdout.trim();
      }
      if (stRes.status === "fulfilled") {
        hasGit = true;
        gitStatusLines = String(stRes.value?.stdout || "")
          .split("\n")
          .map((l) => l.trimEnd())
          .filter(Boolean)
          .slice(0, 12);
      }
      if (logRes.status === "fulfilled" && logRes.value?.stdout?.trim()) {
        hasGit = true;
        gitCommits = logRes.value.stdout
          .trim()
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 3);
      }
    }

    const lines = [`[续接历史会话：${effectiveTitle}]`];
    const convSummary = String(conv?.summary || "").trim().replace(/\s+/g, " ");
    if (convSummary) {
      lines.push(`- 会话摘要：${convSummary.length > 220 ? convSummary.slice(0, 220) + "…" : convSummary}`);
    }
    const convNotes = String(conv?.notes || "").trim().replace(/\s+/g, " ");
    if (convNotes) {
      lines.push(`- 备注：${convNotes.length > 180 ? convNotes.slice(0, 180) + "…" : convNotes}`);
    }
    if (recentPrompts.length > 0) {
      lines.push("- 最近核心提问：");
      recentPrompts.forEach((p, idx) => {
        lines.push(`  ${idx + 1}. ${p}`);
      });
    }
    if (hasGit && wsDir) {
      const wsName = path.basename(wsDir);
      lines.push(`- 当前工作区（${wsName}${gitBranch ? ` · ${gitBranch}` : ""}）：`);
      if (gitStatusLines.length > 0) {
        lines.push(`  - git status：${gitStatusLines.join(" | ")}`);
      } else {
        lines.push("  - git status：工作区干净");
      }
      if (gitCommits.length > 0) {
        lines.push("  - 最近 3 条提交：");
        gitCommits.forEach((c) => lines.push(`    - ${c}`));
      }
    }

    const shortTitle = effectiveTitle.length > 16 ? effectiveTitle.slice(0, 16) + "…" : effectiveTitle;
    sendJson(res, 200, {
      ok: true,
      session_key: effectiveSessionKey,
      conv_id: conv?.id || qConvId || "",
      title: effectiveTitle,
      label: `续接：${shortTitle}`,
      has_summary: Boolean(convSummary),
      summary: convSummary,
      prompt_count: recentPrompts.length,
      has_git: hasGit,
      elapsed_ms: Date.now() - t0,
      text: lines.join("\n"),
    });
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
        // Queue automation: infer silent Verify Gate command for coding tasks
        // and optionally compute the pre-send git snapshot.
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
            auto_verify_gate: settings.auto_verify_gate,
            verify_max_retries: settings.verify_max_retries,
          },
          workspace: ws || null,
          git_snapshot: gitSnapshot,
          session_key: sessionKey,
          chips: [],
          withdraw_auto_chips: false,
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
