import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { homeDir, openExternal, resolveGit } from "./platform.js";
import { getControlState, setControlPaused, setControlTransportTrace } from "./control.js";
import { getSnapshotDir, listAllSnapshots } from "./snapshot.js";
import { getAuditLogPath, getTransportTracePath, isTransportTraceEnabled } from "./audit.js";

const TASKS_ROOT = path.join(homeDir(), ".gemini", "mac-mcp-run", "agy-tasks");

function isLoopbackRequest(req) {
  const remote = req.socket?.remoteAddress || "";
  const isLocalIp =
    remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLocalIp) return false;
  // Block tunneled traffic (ngrok / reverse proxy)
  if (req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"] || req.headers["forwarded"]) {
    return false;
  }
  const host = (req.headers.host || "").toLowerCase();
  if (!host.startsWith("127.0.0.1:") && !host.startsWith("localhost:") && host !== "127.0.0.1" && host !== "localhost") {
    return false;
  }
  return true;
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 4000, maxBuffer: 512 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

function parseAgyJson(stdoutText) {
  const trimmed = (stdoutText || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split("\n").reverse();
    for (const line of lines) {
      const c = line.trim();
      if (c.startsWith("{") && c.endsWith("}")) {
        try {
          return JSON.parse(c);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

async function listTasksSummary(limit = 30) {
  await fsp.mkdir(TASKS_ROOT, { recursive: true });
  const entries = await fsp.readdir(TASKS_ROOT, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse()
    .slice(0, limit);

  const tasks = [];
  for (const id of dirs) {
    const dir = path.join(TASKS_ROOT, id);
    try {
      const raw = await fsp.readFile(path.join(dir, "meta.json"), "utf8");
      const meta = JSON.parse(raw);
      const alive = meta.status === "running" ? isPidAlive(meta.pid) : false;
      const startMs = Date.parse(meta.started_at);
      const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
      const elapsedSeconds = Number.isFinite(startMs) ? Number(((endMs - startMs) / 1000).toFixed(1)) : 0;
      tasks.push({
        task_id: meta.task_id || id,
        status: meta.status === "running" && !alive ? "finished" : meta.status,
        pid: meta.pid || null,
        pid_alive: alive,
        workspace_dir: meta.workspace_dir || "",
        project: meta.workspace_dir ? path.basename(meta.workspace_dir) : "",
        mode: meta.mode || "default",
        model: meta.model || "(default)",
        quota_exhausted: Boolean(meta.quota_exhausted),
        started_at: meta.started_at || null,
        finished_at: meta.finished_at || null,
        elapsed_seconds: elapsedSeconds,
        exit_code: meta.exit_code ?? null,
        conversation_id: meta.conversation_id || meta.result?.conversation_id || null,
        usage: meta.result?.usage || null,
        prompt_preview: String(meta.prompt || "").replace(/\s+/g, " ").slice(0, 140),
      });
    } catch {
      // skip unreadable
    }
  }
  return tasks;
}

async function getTaskDetail(taskId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) return null;
  const dir = path.join(TASKS_ROOT, taskId);
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(metaPath)) return null;

  const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
  const [stdoutText, stderrText] = await Promise.all([
    fsp.readFile(path.join(dir, "stdout.log"), "utf8").catch(() => ""),
    fsp.readFile(path.join(dir, "stderr.log"), "utf8").catch(() => ""),
  ]);
  const parsed = meta.result || parseAgyJson(stdoutText);
  const alive = meta.status === "running" ? isPidAlive(meta.pid) : false;
  const startMs = Date.parse(meta.started_at);
  const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
  const elapsedSeconds = Number.isFinite(startMs) ? Number(((endMs - startMs) / 1000).toFixed(1)) : 0;

  let git = null;
  if (meta.workspace_dir && fs.existsSync(meta.workspace_dir)) {
    const [branchRes, statusRes, statRes] = await Promise.all([
      execFileAsync(resolveGit(), ["-C", meta.workspace_dir, "rev-parse", "--abbrev-ref", "HEAD"]),
      execFileAsync(resolveGit(), ["-C", meta.workspace_dir, "status", "--short"]),
      execFileAsync(resolveGit(), ["-C", meta.workspace_dir, "diff", "--stat"]),
    ]);
    if (branchRes.ok) {
      git = {
        branch: branchRes.stdout.trim(),
        status: statusRes.stdout.trim(),
        diff_stat: statRes.stdout.trim(),
      };
    }
  }

  return {
    task_id: meta.task_id || taskId,
    status: meta.status === "running" && !alive ? "finished" : meta.status,
    pid: meta.pid || null,
    pid_alive: alive,
    workspace_dir: meta.workspace_dir || "",
    project: meta.workspace_dir ? path.basename(meta.workspace_dir) : "",
    mode: meta.mode || "default",
    model: meta.model || "(default)",
    timeout_seconds: meta.timeout_seconds || 600,
    quota_exhausted: Boolean(meta.quota_exhausted),
    started_at: meta.started_at || null,
    finished_at: meta.finished_at || null,
    elapsed_seconds: elapsedSeconds,
    exit_code: meta.exit_code ?? null,
    conversation_id: parsed?.conversation_id || meta.conversation_id || null,
    usage: parsed?.usage || null,
    prompt: meta.prompt || "",
    response: parsed?.response || "",
    error: parsed?.error || "",
    stdout_tail: stdoutText.slice(-12000),
    stderr_tail: stderrText.slice(-8000),
    git,
  };
}

async function cancelTaskById(taskId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) return { ok: false, error: "Invalid task_id" };
  const dir = path.join(TASKS_ROOT, taskId);
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(metaPath)) return { ok: false, error: "Task not found" };
  const meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
  if (meta.pid && isPidAlive(meta.pid)) {
    try {
      process.kill(-meta.pid, "SIGTERM");
    } catch {
      try {
        process.kill(meta.pid, "SIGTERM");
      } catch {
        // ignore
      }
    }
  }
  meta.status = "cancelled";
  meta.finished_at = new Date().toISOString();
  await fsp.writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
  return { ok: true, task_id: taskId };
}

function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Antigravity Task Monitor · Mac MCP</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #141416;
    --bg-elevated: rgba(34, 34, 38, 0.78);
    --sidebar-bg: rgba(26, 26, 29, 0.86);
    --surface: rgba(44, 44, 48, 0.62);
    --surface-hover: rgba(58, 58, 62, 0.72);
    --code-bg: #101012;
    --hairline: rgba(255, 255, 255, 0.09);
    --hairline-strong: rgba(255, 255, 255, 0.15);
    --inner-glow: inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
    --text: #f5f5f7;
    --text-secondary: rgba(235, 235, 245, 0.64);
    --text-tertiary: rgba(235, 235, 245, 0.38);
    --accent: #0a84ff;
    --accent-soft: rgba(10, 132, 255, 0.16);
    --green: #30d158;
    --green-soft: rgba(48, 209, 88, 0.15);
    --amber: #ff9f0a;
    --red: #ff453a;
    --red-soft: rgba(255, 69, 58, 0.15);
    --shadow-card: 0 8px 24px rgba(0, 0, 0, 0.24);
    --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f5f5f7;
      --bg-elevated: rgba(255, 255, 255, 0.84);
      --sidebar-bg: rgba(242, 242, 247, 0.88);
      --surface: rgba(255, 255, 255, 0.92);
      --surface-hover: rgba(0, 0, 0, 0.04);
      --code-bg: #f2f2f5;
      --hairline: rgba(0, 0, 0, 0.08);
      --hairline-strong: rgba(0, 0, 0, 0.14);
      --inner-glow: inset 0 0.5px 0 rgba(255, 255, 255, 0.9);
      --text: #1d1d1f;
      --text-secondary: rgba(60, 60, 67, 0.68);
      --text-tertiary: rgba(60, 60, 67, 0.42);
      --accent: #007aff;
      --accent-soft: rgba(0, 122, 255, 0.12);
      --green: #28a745;
      --green-soft: rgba(52, 199, 89, 0.14);
      --amber: #d97706;
      --red: #ff3b30;
      --red-soft: rgba(255, 59, 48, 0.12);
      --shadow-card: 0 4px 18px rgba(0, 0, 0, 0.05);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", sans-serif;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    font-size: 13px;
    letter-spacing: -0.008em;
    height: 100vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  header {
    height: 54px;
    padding: 0 20px;
    border-bottom: 1px solid var(--hairline);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: var(--bg-elevated);
    backdrop-filter: saturate(180%) blur(24px);
    -webkit-backdrop-filter: saturate(180%) blur(24px);
    z-index: 20;
    flex-shrink: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 600;
    font-size: 14px;
    letter-spacing: -0.02em;
  }
  .brand-icon {
    width: 24px;
    height: 24px;
    border-radius: 7px;
    background: linear-gradient(145deg, #0a84ff, #5e5ce6);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #fff;
    box-shadow: 0 2px 8px rgba(10, 132, 255, 0.32);
  }
  .nav-seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2.5px;
    border-radius: 9px;
    background: var(--surface);
    border: 1px solid var(--hairline);
  }
  .nav-seg a {
    color: var(--text-secondary);
    text-decoration: none;
    font-size: 12px;
    font-weight: 500;
    padding: 4px 11px;
    border-radius: 6.5px;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .nav-seg a:hover { color: var(--text); }
  .nav-seg a.active {
    background: var(--accent);
    color: #fff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }
  button {
    background: var(--surface);
    color: var(--text);
    border: 1px solid var(--hairline-strong);
    box-shadow: var(--inner-glow);
    border-radius: 8px;
    padding: 5.5px 12px;
    font-size: 12px;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
  }
  button:hover { background: var(--surface-hover); border-color: var(--accent); }
  button:active { transform: scale(0.98); }
  button:focus-visible { outline: none; box-shadow: 0 0 0 3.5px rgba(10, 132, 255, 0.35); }
  button.danger { border-color: rgba(255, 69, 58, 0.38); color: var(--red); background: var(--red-soft); }
  button.danger:hover { background: rgba(255, 69, 58, 0.24); border-color: var(--red); }
  .layout { flex: 1; display: flex; min-height: 0; }
  aside {
    width: 320px;
    border-right: 1px solid var(--hairline);
    background: var(--sidebar-bg);
    overflow-y: auto;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .task-item {
    padding: 11px 13px;
    border: 1px solid transparent;
    border-radius: 11px;
    background: transparent;
    cursor: pointer;
    transition: background-color 0.14s ease, border-color 0.14s ease;
  }
  .task-item:hover { background: var(--surface); border-color: var(--hairline); }
  .task-item.active {
    background: var(--accent-soft);
    border-color: rgba(10, 132, 255, 0.42);
  }
  .task-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; }
  .proj { font-weight: 600; font-size: 13px; letter-spacing: -0.012em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    font-weight: 600;
    letter-spacing: 0.01em;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .badge.running { background: var(--green-soft); color: var(--green); }
  .badge.completed, .badge.finished { background: var(--accent-soft); color: var(--accent); }
  .badge.failed { background: var(--red-soft); color: var(--red); }
  .badge.cancelled { background: var(--surface); color: var(--text-secondary); }
  .pulse { width: 6px; height: 6px; border-radius: 50%; background: var(--green); animation: pulse 1.3s ease-in-out infinite; }
  @keyframes pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.35;transform:scale(.82)} }
  .task-meta {
    font-size: 11.5px;
    color: var(--text-secondary);
    display: flex;
    justify-content: space-between;
    margin-bottom: 5px;
    font-variant-numeric: tabular-nums;
  }
  .task-prompt {
    font-size: 12px;
    line-height: 1.45;
    color: var(--text-secondary);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  main {
    flex: 1;
    overflow-y: auto;
    padding: 20px 24px 32px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .card {
    background: var(--bg-elevated);
    border: 1px solid var(--hairline);
    box-shadow: var(--inner-glow), var(--shadow-card);
    border-radius: 14px;
    padding: 16px 18px;
  }
  .card h3 {
    margin: 0 0 12px;
    font-size: 11.5px;
    color: var(--text-secondary);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }
  .kv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(185px, 1fr)); gap: 10px; }
  .kv {
    background: var(--surface);
    border: 1px solid var(--hairline);
    border-radius: 10px;
    padding: 10px 12px;
  }
  .kv .k { font-size: 11px; color: var(--text-secondary); margin-bottom: 4px; font-weight: 500; }
  .kv .v { font-size: 12.5px; font-family: var(--mono); word-break: break-all; font-variant-numeric: tabular-nums; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
  pre {
    margin: 0;
    padding: 13px 14px;
    background: var(--code-bg);
    border: 1px solid var(--hairline);
    border-radius: 10px;
    font-family: var(--mono);
    font-size: 12px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 360px;
    overflow: auto;
  }
  .empty { color: var(--text-tertiary); font-size: 13px; text-align: center; margin-top: 72px; }
  ::-webkit-scrollbar { width: 8px; height: 8px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(142, 142, 147, 0.32); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(142, 142, 147, 0.52); border: 2px solid transparent; background-clip: content-box; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span class="brand-icon" aria-hidden="true">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
    </span>
    <span>Antigravity 任务监控</span>
  </div>
  <nav class="nav-seg" aria-label="主导航">
    <a href="/dashboard" class="active">任务监控</a>
    <a href="/audit">审计与控制</a>
    <a href="/cooperation">Cooperation</a>
  </nav>
  <div class="toolbar">
    <span id="syncLabel">自动刷新中 (2.5s)</span>
    <button id="toggleAutoBtn">暂停刷新</button>
    <button id="refreshBtn">刷新</button>
  </div>
</header>
<div class="layout">
  <aside id="taskList"></aside>
  <main id="detailArea"><div class="empty">选择左侧任务查看实时进度与 Git 改动</div></main>
</div>
<script>
let selectedId = null;
let autoRefresh = true;
let timer = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}
function fmtDur(sec) {
  sec = Math.max(0, Number(sec || 0));
  if (sec < 60) return sec.toFixed(1) + 's';
  const m = Math.floor(sec / 60), r = Math.floor(sec % 60);
  return m + 'm ' + r + 's';
}
function fmtTok(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

async function fetchTasks() {
  const res = await fetch('/api/dashboard/tasks');
  const data = await res.json();
  const tasks = data.tasks || [];
  if (!selectedId && tasks.length) selectedId = tasks[0].task_id;
  const listEl = document.getElementById('taskList');
  if (!tasks.length) {
    listEl.innerHTML = '<div class="empty">暂无后台任务</div>';
    return;
  }
  listEl.innerHTML = tasks.map(t => {
    const active = t.task_id === selectedId ? ' active' : '';
    const dot = t.status === 'running' ? '<span class="pulse"></span>' : '';
    return '<div class="task-item' + active + '" data-id="' + esc(t.task_id) + '">' +
      '<div class="task-top"><span class="proj">' + esc(t.project || t.task_id) + '</span>' +
      '<span class="badge ' + esc(t.status) + '">' + dot + esc(t.status) + '</span></div>' +
      '<div class="task-meta"><span>' + esc(t.model) + '</span><span>' + fmtDur(t.elapsed_seconds) + '</span></div>' +
      '<div class="task-prompt">' + esc(t.prompt_preview) + '</div></div>';
  }).join('');
  listEl.querySelectorAll('.task-item').forEach(el => {
    el.onclick = () => { selectedId = el.dataset.id; loadDetail(); renderSelection(); };
  });
}

function renderSelection() {
  document.querySelectorAll('.task-item').forEach(el => {
    el.classList.toggle('active', el.dataset.id === selectedId);
  });
}

async function loadDetail() {
  if (!selectedId) return;
  const res = await fetch('/api/dashboard/task?id=' + encodeURIComponent(selectedId));
  if (!res.ok) return;
  const t = await res.json();
  const u = t.usage;
  const usageStr = u ? ('Total ' + fmtTok(u.total_tokens) + ' (In ' + fmtTok(u.input_tokens) + ' / Out ' + fmtTok(u.output_tokens) + ')') : '统计中…';
  const gitHtml = t.git
    ? '<div class="card"><h3>实时 Git 改动 (' + esc(t.git.branch) + ')</h3>' +
      '<pre>' + esc((t.git.status || '(工作区暂无改动)') + (t.git.diff_stat ? '\\n\\n' + t.git.diff_stat : '')) + '</pre></div>'
    : '';
  const respHtml = t.response
    ? '<div class="card"><h3>最终输出 Response</h3><pre>' + esc(t.response) + '</pre></div>'
    : '';
  const errHtml = t.error
    ? '<div class="card"><h3>错误信息</h3><pre style="color:#fb7185">' + esc(t.error) + '</pre></div>'
    : '';
  const cancelBtn = t.status === 'running'
    ? '<button class="danger" id="cancelBtn">终止任务</button>'
    : '';
  document.getElementById('detailArea').innerHTML =
    '<div class="card">' +
      '<div class="task-top"><strong style="font-size:15px">' + esc(t.task_id) + '</strong>' +
      '<span class="badge ' + esc(t.status) + '">' + (t.status === 'running' ? '<span class="pulse"></span>' : '') + esc(t.status) + '</span></div>' +
      '<div class="kv-grid">' +
        '<div class="kv"><div class="k">工作区</div><div class="v">' + esc(t.workspace_dir) + '</div></div>' +
        '<div class="kv"><div class="k">模型 / 模式</div><div class="v">' + esc(t.model) + ' · ' + esc(t.mode) + '</div></div>' +
        '<div class="kv"><div class="k">已运行 / 超时</div><div class="v">' + fmtDur(t.elapsed_seconds) + ' / ' + t.timeout_seconds + 's</div></div>' +
        '<div class="kv"><div class="k">PID / 状态</div><div class="v">' + esc(t.pid || '-') + ' (' + (t.pid_alive ? 'alive' : 'exited') + ')</div></div>' +
        '<div class="kv"><div class="k">Token 消耗</div><div class="v">' + esc(usageStr) + '</div></div>' +
        '<div class="kv"><div class="k">Conversation ID</div><div class="v">' + esc(t.conversation_id || '-') + '</div></div>' +
      '</div>' +
      '<div class="actions">' + cancelBtn +
        '<button id="openFinderBtn">在 Finder 中打开工作区</button>' +
      '</div>' +
    '</div>' +
    gitHtml + respHtml + errHtml +
    '<div class="card"><h3>派单 Prompt</h3><pre>' + esc(t.prompt) + '</pre></div>' +
    '<div class="card"><h3>Stdout / Stderr 实时日志</h3><pre>' + esc((t.stderr_tail ? '[stderr]\\n' + t.stderr_tail + '\\n\\n' : '') + (t.stdout_tail || '(运行中暂未刷出 stdout，完成后将输出完整 JSON)')) + '</pre></div>';

  const cb = document.getElementById('cancelBtn');
  if (cb) cb.onclick = async () => {
    if (!confirm('确定终止该 Antigravity 后台任务？')) return;
    await fetch('/api/dashboard/cancel?id=' + encodeURIComponent(t.task_id), { method: 'POST' });
    await refreshAll();
  };
  const ob = document.getElementById('openFinderBtn');
  if (ob) ob.onclick = async () => {
    await fetch('/api/dashboard/open?id=' + encodeURIComponent(t.task_id), { method: 'POST' });
  };
}

async function refreshAll() {
  try {
    await fetchTasks();
    await loadDetail();
  } catch (e) {}
}

document.getElementById('refreshBtn').onclick = refreshAll;
document.getElementById('toggleAutoBtn').onclick = () => {
  autoRefresh = !autoRefresh;
  document.getElementById('toggleAutoBtn').textContent = autoRefresh ? '暂停刷新' : '恢复刷新';
  document.getElementById('syncLabel').textContent = autoRefresh ? '自动刷新中 (2.5s)' : '已暂停自动刷新';
};

refreshAll();
timer = setInterval(() => { if (autoRefresh) refreshAll(); }, 2500);
</script>
</body>
</html>`;
}

async function readRecentAuditEntries(limit = 100) {
  const logPath = getAuditLogPath();
  if (!logPath || !fs.existsSync(logPath)) {
    return { path: logPath, entries: [] };
  }
  const raw = await fsp.readFile(logPath, "utf8").catch(() => "");
  const lines = raw.trim().split("\n").filter(Boolean);
  const recent = lines.slice(-limit).reverse();
  const entries = [];
  for (const line of recent) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  return { path: logPath, entries };
}

async function readRecentTraceEntries(limit = 100) {
  const enabled = isTransportTraceEnabled();
  const tracePath = getTransportTracePath();
  if (!tracePath || !fs.existsSync(tracePath)) {
    return { enabled, path: tracePath, entries: [] };
  }
  const raw = await fsp.readFile(tracePath, "utf8").catch(() => "");
  const lines = raw.trim().split("\n").filter(Boolean);
  const recent = lines.slice(-limit).reverse();
  const entries = [];
  for (const line of recent) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  return { enabled, path: tracePath, entries };
}

function readRequestJson(req, maxBytes = 64 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total <= maxBytes) chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function renderAuditHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mac MCP 审计日志 · 控制与快照</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #141416;
      --bg-elevated: rgba(34, 34, 38, 0.78);
      --surface: rgba(44, 44, 48, 0.65);
      --surface-hover: rgba(58, 58, 62, 0.72);
      --table-head: rgba(40, 40, 44, 0.88);
      --hairline: rgba(255, 255, 255, 0.09);
      --hairline-strong: rgba(255, 255, 255, 0.15);
      --inner-glow: inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
      --text: #f5f5f7;
      --text-secondary: rgba(235, 235, 245, 0.64);
      --text-tertiary: rgba(235, 235, 245, 0.38);
      --accent: #0a84ff;
      --accent-soft: rgba(10, 132, 255, 0.16);
      --green: #30d158;
      --green-soft: rgba(48, 209, 88, 0.16);
      --red: #ff453a;
      --red-soft: rgba(255, 69, 58, 0.14);
      --code: #64d2ff;
      --shadow-card: 0 10px 28px rgba(0, 0, 0, 0.28);
      --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f5f5f7;
        --bg-elevated: rgba(255, 255, 255, 0.86);
        --surface: rgba(0, 0, 0, 0.045);
        --surface-hover: rgba(0, 0, 0, 0.075);
        --table-head: rgba(248, 248, 250, 0.94);
        --hairline: rgba(0, 0, 0, 0.08);
        --hairline-strong: rgba(0, 0, 0, 0.14);
        --inner-glow: inset 0 0.5px 0 rgba(255, 255, 255, 0.9);
        --text: #1d1d1f;
        --text-secondary: rgba(60, 60, 67, 0.68);
        --text-tertiary: rgba(60, 60, 67, 0.42);
        --accent: #007aff;
        --accent-soft: rgba(0, 122, 255, 0.12);
        --green: #248a3d;
        --green-soft: rgba(52, 199, 89, 0.16);
        --red: #d70015;
        --red-soft: rgba(255, 59, 48, 0.12);
        --code: #0055d4;
        --shadow-card: 0 4px 20px rgba(0, 0, 0, 0.06);
      }
    }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", sans-serif;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      background: var(--bg);
      color: var(--text);
      margin: 0;
      font-size: 13px;
      letter-spacing: -0.008em;
      min-height: 100vh;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      height: 54px;
      padding: 0 22px;
      background: var(--bg-elevated);
      backdrop-filter: saturate(180%) blur(24px);
      -webkit-backdrop-filter: saturate(180%) blur(24px);
      border-bottom: 1px solid var(--hairline);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
      font-size: 14px;
      letter-spacing: -0.02em;
    }
    .brand-icon {
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: linear-gradient(145deg, #30d158, #0a84ff);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: #fff;
      box-shadow: 0 2px 8px rgba(10, 132, 255, 0.28);
    }
    .nav-seg {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2.5px;
      border-radius: 9px;
      background: var(--surface);
      border: 1px solid var(--hairline);
    }
    .nav-seg a {
      color: var(--text-secondary);
      text-decoration: none;
      font-size: 12px;
      font-weight: 500;
      padding: 4px 11px;
      border-radius: 6.5px;
      transition: background-color 0.15s ease, color 0.15s ease;
    }
    .nav-seg a:hover { color: var(--text); }
    .nav-seg a.active {
      background: var(--accent);
      color: #fff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 20px 22px 36px; }
    button {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--hairline-strong);
      box-shadow: var(--inner-glow);
      border-radius: 8px;
      padding: 6.5px 13px;
      font-size: 12.5px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
    }
    button:hover { background: var(--surface-hover); }
    button:active { transform: scale(0.98); }
    button:focus-visible { outline: none; box-shadow: 0 0 0 3.5px rgba(10, 132, 255, 0.35); }
    .ctrl-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      background: var(--bg-elevated);
      border: 1px solid var(--hairline);
      box-shadow: var(--inner-glow), var(--shadow-card);
      border-radius: 14px;
      padding: 14px 18px;
      margin-bottom: 18px;
      flex-wrap: wrap;
      transition: background-color 0.2s ease, border-color 0.2s ease;
    }
    .ctrl-bar.paused {
      border-color: rgba(255, 69, 58, 0.5);
      background: linear-gradient(135deg, rgba(255, 69, 58, 0.16), var(--bg-elevated));
    }
    .ctrl-info { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .badge::before { content: ""; width: 6.5px; height: 6.5px; border-radius: 50%; background: currentColor; }
    .badge.ok { background: var(--green-soft); color: var(--green); }
    .badge.paused { background: var(--red-soft); color: var(--red); }
    .btn-danger {
      background: var(--red);
      border-color: transparent;
      color: #fff;
      font-weight: 600;
      box-shadow: 0 2px 10px rgba(255, 69, 58, 0.32);
    }
    .btn-danger:hover { background: #e63930; }
    .btn-resume {
      background: var(--green);
      border-color: transparent;
      color: #0b1f10;
      font-weight: 600;
      box-shadow: 0 2px 10px rgba(48, 209, 88, 0.3);
    }
    .btn-resume:hover { background: #28bd4f; }
    .controls-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .tabs {
      display: inline-flex;
      gap: 2px;
      padding: 3px;
      border-radius: 10px;
      background: var(--surface);
      border: 1px solid var(--hairline);
    }
    .tab {
      border: none;
      box-shadow: none;
      background: transparent;
      color: var(--text-secondary);
      padding: 5.5px 13px;
      border-radius: 7.5px;
      font-size: 12.5px;
      font-weight: 500;
    }
    .tab:hover { background: transparent; color: var(--text); }
    .tab.active {
      background: var(--bg-elevated);
      color: var(--text);
      font-weight: 600;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.22), var(--inner-glow);
    }
    .search-wrap { position: relative; display: inline-flex; align-items: center; }
    .search-wrap svg {
      position: absolute;
      left: 10px;
      color: var(--text-tertiary);
      pointer-events: none;
    }
    input {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--hairline);
      border-radius: 9px;
      padding: 6.5px 12px 6.5px 30px;
      font-size: 12.5px;
      font-family: inherit;
      min-width: 260px;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease, background-color 0.15s ease;
    }
    input::placeholder { color: var(--text-tertiary); }
    input:focus {
      border-color: var(--accent);
      background: var(--bg-elevated);
      box-shadow: 0 0 0 3.5px rgba(10, 132, 255, 0.3);
    }
    .meta { font-size: 12px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
    .path-strip { margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .table-card {
      background: var(--bg-elevated);
      border: 1px solid var(--hairline);
      box-shadow: var(--inner-glow), var(--shadow-card);
      border-radius: 14px;
      overflow: hidden;
    }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
    th, td { padding: 10px 14px; border-bottom: 1px solid var(--hairline); text-align: left; vertical-align: middle; }
    tr:last-child td { border-bottom: none; }
    th {
      background: var(--table-head);
      color: var(--text-secondary);
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    tbody tr { transition: background-color 0.12s ease; }
    tbody tr:hover { background: var(--surface); }
    .pill-ok, .pill-err {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
    }
    .pill-ok { background: var(--green-soft); color: var(--green); }
    .pill-err { background: var(--red-soft); color: var(--red); }
    code { font-family: var(--mono); font-size: 11.8px; color: var(--code); word-break: break-all; }
    .empty { padding: 44px 20px; text-align: center; color: var(--text-tertiary); font-size: 13px; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="brand-icon" aria-hidden="true">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
      </span>
      <span>Mac MCP 审计日志与安全控制</span>
    </div>
    <nav class="nav-seg" aria-label="主导航">
      <a href="/dashboard">任务监控</a>
      <a href="/audit" class="active">审计与控制</a>
      <a href="/cooperation">Cooperation</a>
    </nav>
    <button id="refreshBtn">刷新</button>
  </header>
  <div class="wrap">
    <div id="ctrlBar" class="ctrl-bar">
      <div class="ctrl-info">
        <span id="ctrlBadge" class="badge ok">正常运行中</span>
        <span id="ctrlDesc" class="meta">所有读写与执行工具正常放行。可随时暂停写入与执行（不断开 MCP 连接，只读工具仍可用）。</span>
      </div>
      <button id="togglePauseBtn" class="btn-danger">暂停写入与执行</button>
    </div>
    <div class="controls-row">
      <div class="tabs">
        <button class="tab active" data-tab="audit">工具调用审计日志</button>
        <button class="tab" data-tab="snapshots">文件自动快照</button>
        <button class="tab" data-tab="trace">传输层诊断</button>
      </div>
      <div class="search-wrap">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <input id="filterInput" placeholder="按工具名 / 路径 / RPC 方法过滤…" />
      </div>
    </div>
    <div class="path-strip">
      <span class="meta" id="pathLabel">加载中…</span>
    </div>
    <div id="content" class="table-card"></div>
  </div>
<script>
let activeTab = 'audit';
let auditData = { path: '', entries: [] };
let snapData = { dir: '', snapshots: [] };
let traceData = { enabled: false, path: '', entries: [] };
let ctrlData = { paused: false, reason: '', updatedAt: null };

function esc(s) {
  return String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function renderControl() {
  const bar = document.getElementById('ctrlBar');
  const badge = document.getElementById('ctrlBadge');
  const desc = document.getElementById('ctrlDesc');
  const btn = document.getElementById('togglePauseBtn');
  if (ctrlData.paused) {
    bar.classList.add('paused');
    badge.className = 'badge paused';
    badge.textContent = '已暂停写入与执行';
    desc.textContent = '非只读工具已被本机拦截（只读工具仍可用）。' + (ctrlData.updatedAt ? ' 暂停时间: ' + ctrlData.updatedAt.replace('T', ' ').slice(0, 19) : '');
    btn.className = 'btn-resume';
    btn.textContent = '恢复控制';
  } else {
    bar.classList.remove('paused');
    badge.className = 'badge ok';
    badge.textContent = '正常运行中';
    desc.textContent = '所有读写与执行工具正常放行。可随时暂停写入与执行（不断开 MCP 连接，只读工具仍可用）。';
    btn.className = 'btn-danger';
    btn.textContent = '暂停写入与执行';
  }
}

function render() {
  renderControl();
  const q = document.getElementById('filterInput').value.trim().toLowerCase();
  const root = document.getElementById('content');
  if (activeTab === 'audit') {
    document.getElementById('pathLabel').textContent = '日志文件: ' + (auditData.path || '(disabled)');
    const rows = (auditData.entries || []).filter(e => !q || JSON.stringify(e).toLowerCase().includes(q));
    if (!rows.length) {
      root.innerHTML = '<div class="empty">暂无匹配的审计记录</div>';
      return;
    }
    root.innerHTML = '<table><thead><tr><th>时间</th><th>工具</th><th>状态</th><th>耗时</th><th>参数摘要</th></tr></thead><tbody>' +
      rows.map(e => '<tr><td>' + esc((e.timestamp || '').replace('T', ' ').slice(0, 19)) + '</td><td><code>' + esc(e.tool) + '</code></td><td><span class="' + (e.ok ? 'pill-ok' : 'pill-err') + '">' + (e.ok ? 'OK' : 'ERR') + '</span></td><td>' + esc(e.durationMs ?? '-') + ' ms</td><td><code>' + esc(JSON.stringify(e.args || {})) + (e.error ? ' | ERR: ' + esc(e.error) : '') + '</code></td></tr>').join('') +
      '</tbody></table>';
  } else if (activeTab === 'snapshots') {
    document.getElementById('pathLabel').textContent = '快照目录: ' + (snapData.dir || '');
    const rows = (snapData.snapshots || []).filter(s => !q || (s.targetPath + ' ' + s.id).toLowerCase().includes(q));
    if (!rows.length) {
      root.innerHTML = '<div class="empty">暂无文件快照</div>';
      return;
    }
    root.innerHTML = '<table><thead><tr><th>时间</th><th>快照 ID</th><th>目标文件</th><th>大小</th></tr></thead><tbody>' +
      rows.map(s => '<tr><td>' + esc((s.createdAt || '').replace('T', ' ').slice(0, 19)) + '</td><td><code>' + esc(s.id) + '</code></td><td><code>' + esc(s.targetPath) + '</code></td><td>' + esc(s.size) + ' B</td></tr>').join('') +
      '</tbody></table>';
  } else {
    const labelEl = document.getElementById('pathLabel');
    labelEl.innerHTML = '<span>状态: <strong>' + (traceData.enabled ? '已开启' : '已关闭') + '</strong> · 文件: ' + esc(traceData.path || '') + '</span> ' +
      '<button id="toggleTraceBtn" type="button" style="margin-left:8px;padding:2px 8px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;cursor:pointer;font-size:12px;">' + (traceData.enabled ? '关闭诊断' : '开启诊断') + '</button>';
    const tBtn = document.getElementById('toggleTraceBtn');
    if (tBtn) {
      tBtn.onclick = async () => {
        const res = await fetch('/api/dashboard/trace', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !traceData.enabled }),
        }).then(r => r.json()).catch(() => null);
        if (res) {
          traceData = res;
          render();
        }
      };
    }
    const rows = (traceData.entries || []).filter(e => !q || JSON.stringify(e).toLowerCase().includes(q));
    if (!rows.length) {
      root.innerHTML = '<div class="empty">' + (traceData.enabled ? '已开启记录，等待新的 MCP 请求…' : '传输层诊断已关闭，排查连接异常时可点上方开启') + '</div>';
      return;
    }
    root.innerHTML = '<table><thead><tr><th>时间</th><th>HTTP</th><th>状态码</th><th>耗时</th><th>断流</th><th>RPC / 工具</th><th>错误</th></tr></thead><tbody>' +
      rows.map(e => '<tr><td>' + esc((e.timestamp || '').replace('T', ' ').slice(0, 19)) + '</td><td><code>' + esc(e.method + ' ' + e.path) + '</code></td><td><span class="' + (e.status && e.status < 400 ? 'pill-ok' : 'pill-err') + '">' + esc(e.status ?? '-') + '</span></td><td>' + esc(e.durationMs ?? '-') + ' ms</td><td>' + (e.aborted ? '<span class="pill-err">YES</span>' : 'NO') + '</td><td><code>' + esc([e.rpcMethod, e.toolName].filter(Boolean).join(' -> ') || '-') + '</code></td><td><code>' + esc(e.error || '-') + '</code></td></tr>').join('') +
      '</tbody></table>';
  }
}

async function loadAll() {
  const [a, s, t, c] = await Promise.all([
    fetch('/api/dashboard/audit?limit=120').then(r => r.json()).catch(() => ({ path: '', entries: [] })),
    fetch('/api/dashboard/snapshots?limit=80').then(r => r.json()).catch(() => ({ dir: '', snapshots: [] })),
    fetch('/api/dashboard/trace?limit=120').then(r => r.json()).catch(() => ({ enabled: false, path: '', entries: [] })),
    fetch('/api/dashboard/control').then(r => r.json()).catch(() => ({ paused: false, reason: '', updatedAt: null })),
  ]);
  auditData = a;
  snapData = s;
  traceData = t;
  ctrlData = c;
  render();
}

document.getElementById('togglePauseBtn').onclick = async () => {
  const nextPaused = !ctrlData.paused;
  const res = await fetch('/api/dashboard/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: nextPaused, reason: nextPaused ? 'Paused from /audit panel' : '' }),
  }).then(r => r.json()).catch(() => null);
  if (res) {
    ctrlData = res;
    renderControl();
  }
};

document.querySelectorAll('.tab').forEach(btn => {
  btn.onclick = () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b === btn));
    render();
  };
});
document.getElementById('filterInput').oninput = render;
document.getElementById('refreshBtn').onclick = loadAll;
loadAll();
</script>
</body>
</html>`;
}

export async function handleDashboardRequest(req, res, pathname, url) {
  if (pathname !== "/dashboard" && pathname !== "/audit" && !pathname.startsWith("/api/dashboard/")) {
    return false;
  }

  if (!isLoopbackRequest(req)) {
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Dashboard is strictly restricted to localhost." }));
    return true;
  }

  if (pathname === "/dashboard" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderDashboardHtml());
    return true;
  }

  if (pathname === "/audit" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(renderAuditHtml());
    return true;
  }

  if (pathname === "/api/dashboard/audit" && req.method === "GET") {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    const payload = await readRecentAuditEntries(limit);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
    return true;
  }

  if (pathname === "/api/dashboard/snapshots" && req.method === "GET") {
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") || 50)));
    const snapshots = await listAllSnapshots(limit);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ dir: getSnapshotDir(), snapshots }));
    return true;
  }

  if (pathname === "/api/dashboard/trace" && req.method === "GET") {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    const payload = await readRecentTraceEntries(limit);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
    return true;
  }

  if (pathname === "/api/dashboard/trace" && req.method === "POST") {
    const body = await readRequestJson(req);
    const enabledParam = url.searchParams.get("enabled");
    const enabled =
      typeof body.enabled === "boolean"
        ? body.enabled
        : enabledParam !== null
          ? enabledParam === "1" || enabledParam === "true"
          : !isTransportTraceEnabled();
    setControlTransportTrace(enabled);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 120)));
    const payload = await readRecentTraceEntries(limit);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ ok: true, ...payload }));
    return true;
  }

  if (pathname === "/api/dashboard/control" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(getControlState()));
    return true;
  }

  if (pathname === "/api/dashboard/control" && req.method === "POST") {
    const body = await readRequestJson(req);
    const pausedParam = url.searchParams.get("paused");
    const paused =
      typeof body.paused === "boolean"
        ? body.paused
        : pausedParam !== null
          ? pausedParam === "1" || pausedParam === "true"
          : !getControlState().paused;
    const reason = typeof body.reason === "string" ? body.reason : url.searchParams.get("reason") || "";
    const state = setControlPaused(paused, reason);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(state));
    return true;
  }

  if (pathname === "/api/dashboard/tasks" && req.method === "GET") {
    const tasks = await listTasksSummary(30);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ tasks }));
    return true;
  }

  if (pathname === "/api/dashboard/task" && req.method === "GET") {
    const id = url.searchParams.get("id") || "";
    const detail = await getTaskDetail(id);
    if (!detail) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Task not found" }));
      return true;
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(detail));
    return true;
  }

  if (pathname === "/api/dashboard/cancel" && req.method === "POST") {
    const id = url.searchParams.get("id") || "";
    const result = await cancelTaskById(id);
    res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(result));
    return true;
  }

  if (pathname === "/api/dashboard/open" && req.method === "POST") {
    const id = url.searchParams.get("id") || "";
    const detail = await getTaskDetail(id);
    if (detail?.workspace_dir && fs.existsSync(detail.workspace_dir)) {
      openExternal(detail.workspace_dir).catch(() => {});
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "Not found" }));
  return true;
}
