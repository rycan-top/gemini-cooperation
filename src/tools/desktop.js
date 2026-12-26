import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { homeDir, sendNotification } from "../platform.js";
import { z } from "zod";
import { textResult, truncateText } from "../utils.js";
import { getEffectiveWorkspaceDir } from "./workspace.js";
import {
  TASK_IMAGES_SCHEMA,
  USER_VERBATIM_SCHEMA,
  stageTaskImages,
  composeTaskPrompt,
} from "./task_attachments.js";

const DESKTOP_TASKS_ROOT = path.join(homeDir(), ".gemini", "mac-mcp-run", "desktop-tasks");
const BRAIN_ROOT = path.join(homeDir(), ".gemini", "antigravity", "brain");
const DEFAULT_PORT_FILE =
  process.platform === "darwin"
    ? path.join(homeDir(), "Library", "Application Support", "Antigravity", "DevToolsActivePort")
    : process.platform === "win32"
      ? path.join(process.env.APPDATA || path.join(homeDir(), "AppData", "Roaming"), "Antigravity", "DevToolsActivePort")
      : path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir(), ".config"), "Antigravity", "DevToolsActivePort");

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const EXEC_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export function readDevToolsPort(portFilePath = null) {
  const targetPath = portFilePath || process.env.MAC_MCP_ANTIGRAVITY_PORT_FILE || process.env.AGY_BROWSER_ACTIVE_PORT_FILE || DEFAULT_PORT_FILE;
  try {
    const raw = fs.readFileSync(targetPath, "utf8");
    const firstLine = String(raw || "").split(/\r?\n/)[0]?.trim() || "";
    const port = Number.parseInt(firstLine, 10);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

export function isEligibleDesktopTarget(target) {
  if (!target || target.type !== "page" || !target.webSocketDebuggerUrl) return false;
  const url = String(target.url || "").trim();
  const title = String(target.title || "").trim();
  if (!url) return false;
  const lowUrl = url.toLowerCase();
  if (
    lowUrl.startsWith("devtools://") ||
    lowUrl.startsWith("data:") ||
    lowUrl.startsWith("about:") ||
    lowUrl.startsWith("chrome:") ||
    lowUrl.startsWith("chrome-extension:") ||
    lowUrl.startsWith("edge:") ||
    lowUrl.startsWith("blob:") ||
    lowUrl.startsWith("plugin:")
  ) {
    return false;
  }
  if (/^(?:untitled|launchpad)$/i.test(title) || /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(lowUrl)) return false;
  if (lowUrl.startsWith("vscode-file://") || lowUrl.startsWith("app://")) return true;
  if (lowUrl.startsWith("file://")) {
    return /workbench|antigravity/i.test(lowUrl) || /\bantigravity\b/i.test(title);
  }
  const m = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?(?:[?#]|$)/i.exec(url);
  if (!m) return false;
  const pathname = (m[3] || "/").toLowerCase();
  if (/^\/(?:viewer(?:\/|$)|sandbox(?:\/|$)|stream(?:\/|$)|api(?:\/|$))/.test(pathname)) return false;
  if (/\bantigravity\b/i.test(title)) return true;
  if (m[1].toLowerCase() === "https" && (!title || /^127\.0\.0\.1(?::\d+)?/.test(title))) return true;
  return false;
}

export async function listDesktopPages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) throw new Error(`CDP /json/list returned HTTP ${res.status}`);
  const targets = await res.json();
  return Array.isArray(targets) ? targets.filter(isEligibleDesktopTarget) : [];
}

export function pickDesktopTarget(pages, { workspaceDir = null, conversationId = null } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  if (conversationId) {
    const cidHit = pages.find((p) => String(p.url || "").includes(conversationId));
    if (cidHit) return cidHit;
  }
  if (workspaceDir) {
    const base = path.basename(workspaceDir).toLowerCase();
    const wsHit = pages.find((p) => {
      const hay = `${p.title || ""} ${p.url || ""}`.toLowerCase();
      return base && hay.includes(base);
    });
    if (wsHit) return wsHit;
  }
  return pages[0];
}

export class DesktopCdpSession {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.closed = false;

    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data || ""));
        if (msg && typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } catch {
        // ignore malformed frame
      }
    });

    const failAll = (reason) => {
      if (this.closed) return;
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener("close", () => failAll("CDP WebSocket closed"));
    ws.addEventListener("error", () => failAll("CDP WebSocket error"));
  }

  static connect(wsUrl, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        reject(new Error(`CDP WebSocket connect timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(new DesktopCdpSession(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
        },
        { once: true },
      );
    });
  }

  send(method, params = {}, timeoutMs = 8000) {
    if (this.closed) return Promise.reject(new Error("CDP session already closed"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async evalJson(expression, timeoutMs = 8000) {
    const res = await this.send(
      "Runtime.evaluate",
      {
        expression: `JSON.stringify((${expression}))`,
        returnByValue: true,
        awaitPromise: true,
      },
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Runtime.evaluate error";
      throw new Error(msg);
    }
    const raw = res?.result?.value;
    return typeof raw === "string" && raw ? JSON.parse(raw) : null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function detectQuotaExhaustedText(text) {
  const hay = String(text || "").toLowerCase();
  if (!hay.trim()) return false;
  return (
    hay.includes("resource_exhausted") ||
    hay.includes("quota") ||
    hay.includes("rate limit") ||
    hay.includes("rate_limit") ||
    hay.includes("too many requests") ||
    hay.includes("429") ||
    hay.includes("usage limit") ||
    hay.includes("limit reached")
  );
}

function fireDesktopNotification(title, message, sound = "Tink") {
  sendNotification(title, message, { sound }).catch(() => {});
}

export async function parseTranscriptSummary(conversationId, { baselineStepCount = 0, brainRoot = BRAIN_ROOT, tailChars = 6000 } = {}) {
  if (!conversationId || !GUID_RE.test(conversationId)) return null;
  const transcriptPath = path.join(brainRoot, conversationId, ".system_generated", "logs", "transcript.jsonl");
  let raw = "";
  let mtimeMs = 0;
  try {
    const st = await fsp.stat(transcriptPath);
    mtimeMs = st.mtimeMs;
    raw = await fsp.readFile(transcriptPath, "utf8");
  } catch {
    return null;
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const steps = [];
  for (const line of lines) {
    try {
      steps.push(JSON.parse(line));
    } catch {
      // ignore partial trailing line while streaming
    }
  }
  const relevant = steps.slice(Math.max(0, baselineStepCount));
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let lastModel = null;
  let finalResponse = null;
  let finalStepStatus = null;
  let errorText = null;
  const recentTools = [];

  for (const s of relevant) {
    if (typeof s.input_tokens === "number") inputTokens += s.input_tokens;
    if (typeof s.cache_read_tokens === "number") cacheReadTokens += s.cache_read_tokens;
    if (typeof s.output_tokens === "number") outputTokens += s.output_tokens;
    if (s.model) lastModel = s.model;
    if (Array.isArray(s.tool_calls)) {
      for (const tc of s.tool_calls) {
        if (tc?.name) recentTools.push(tc.name);
      }
    }
    if (s.type === "PLANNER_RESPONSE" && (!Array.isArray(s.tool_calls) || s.tool_calls.length === 0)) {
      if (typeof s.content === "string" && s.content.trim()) {
        finalResponse = s.content;
        finalStepStatus = s.status || null;
      }
    }
    if (s.status === "ERROR" || s.status === "FAILED") {
      errorText = s.error || s.content || `Step ${s.step_index} ${s.status}`;
    }
  }

  const lastStep = relevant[relevant.length - 1] || steps[steps.length - 1] || null;
  const hasPendingToolCall = Boolean(
    lastStep && lastStep.type === "PLANNER_RESPONSE" && Array.isArray(lastStep.tool_calls) && lastStep.tool_calls.length > 0,
  );
  const hasNewFinal = Boolean(
    lastStep &&
      relevant.length > 0 &&
      lastStep.type === "PLANNER_RESPONSE" &&
      (!Array.isArray(lastStep.tool_calls) || lastStep.tool_calls.length === 0) &&
      lastStep.status === "DONE" &&
      typeof lastStep.content === "string" &&
      lastStep.content.trim().length > 0,
  );

  return {
    transcript_path: transcriptPath,
    total_steps: steps.length,
    new_steps: relevant.length,
    last_step_index: lastStep?.step_index ?? null,
    last_step_type: lastStep?.type ?? null,
    last_step_status: lastStep?.status ?? null,
    last_updated_at: mtimeMs ? new Date(mtimeMs).toISOString() : null,
    model: lastModel,
    usage: {
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: outputTokens,
    },
    recent_tools: recentTools.slice(-12),
    has_pending_tool_call: hasPendingToolCall,
    has_new_final: hasNewFinal,
    final_step_status: finalStepStatus,
    response: finalResponse ? truncateText(finalResponse, tailChars) : null,
    error: errorText,
    quota_exhausted: detectQuotaExhaustedText(`${errorText || ""}\n${finalResponse || ""}`),
  };
}

async function readTaskMeta(taskDir) {
  const raw = await fsp.readFile(path.join(taskDir, "meta.json"), "utf8");
  return JSON.parse(raw);
}

async function writeTaskMeta(taskDir, meta) {
  const target = path.join(taskDir, "meta.json");
  const tmp = `${target}.tmp.${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(meta, null, 2), "utf8");
  await fsp.rename(tmp, target);
}

export async function resolveDesktopTaskDir(taskId, tasksRoot = DESKTOP_TASKS_ROOT) {
  await fsp.mkdir(tasksRoot, { recursive: true });
  if (!taskId || taskId === "latest") {
    const entries = await fsp.readdir(tasksRoot, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
    if (dirs.length === 0) return null;
    return path.join(tasksRoot, dirs[0]);
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
    throw new Error("Invalid task_id format.");
  }
  const dir = path.join(tasksRoot, taskId);
  try {
    const st = await fsp.stat(dir);
    return st.isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

async function probeDesktopConversationUi(session, conversationId) {
  const cidLiteral = JSON.stringify(conversationId || "");
  return session.evalJson(`(() => {
    const targetCid = ${cidLiteral};
    const pathMatch = (location.pathname || '').match(/\\/c\\/([0-9a-f-]{36})/i);
    const activeCid = pathMatch ? pathMatch[1] : null;
    const onTarget = !targetCid || activeCid === targetCid;
    const cancelBtn = document.querySelector('[data-testid="input-cancel-button"], [data-testid="stop-button"], [data-testid="cancel-button"], [data-testid="stop-generation-button"]');
    const cancelVisible = Boolean(cancelBtn && cancelBtn.hidden !== true && cancelBtn.style?.display !== 'none' && cancelBtn.getBoundingClientRect().width > 0);
    const row = targetCid ? document.querySelector('[data-cascade-id="' + targetCid + '"]') : null;
    const rowRunning = Boolean(row && (row.getAttribute('data-ag-cs-row-running') === '1' || row.querySelector('[data-testid="status-loading-spinner"]')));
    const responses = onTarget ? [...document.querySelectorAll('[data-testid="planner-response-text"], [data-testid="agent-response"]')] : [];
    const lastResp = responses.length > 0 ? (responses[responses.length - 1].textContent || '').trim() : null;
    const title = document.title || '';
    return {
      pathname: location.pathname || '',
      active_conversation_id: activeCid,
      on_target: onTarget,
      is_generating: onTarget ? (cancelVisible || rowRunning) : rowRunning,
      cancel_visible: onTarget && cancelVisible,
      row_running: rowRunning,
      response_count: responses.length,
      last_response_preview: lastResp ? lastResp.slice(-4000) : null,
      title,
    };
  })()`);
}

async function countComposerAttachments(session) {
  const res = await session.evalJson(`(() => {
    const box = document.querySelector('[data-testid="agent-input-box"]');
    if (!box) return 0;
    return box.querySelectorAll('[data-testid="input-attachment-open"], [data-testid="input-attachment-remove"]').length;
  })()`).catch(() => 0);
  return Number(res) || 0;
}

export async function attachImagesViaCdp(session, stagedFiles) {
  if (!Array.isArray(stagedFiles) || stagedFiles.length === 0) {
    return { ok: true, via: "none", attached_count: 0 };
  }
  const filePaths = stagedFiles.map((f) => f.path);
  const beforeCount = await countComposerAttachments(session);

  // Strategy 1 (Primary): Native CDP DOM.setFileInputFiles on composer <input type="file">
  try {
    await session.send("DOM.enable");
    const doc = await session.send("DOM.getDocument", { depth: 1 });
    let q = await session.send("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: '[data-testid="agent-input-box"] input[type="file"]',
    });
    if (!q?.nodeId) {
      q = await session.send("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: 'input[type="file"]',
      });
    }
    if (q?.nodeId) {
      await session.send("DOM.setFileInputFiles", { nodeId: q.nodeId, files: filePaths });
      for (let i = 0; i < 12; i += 1) {
        await sleep(200);
        const nowCount = await countComposerAttachments(session);
        if (nowCount > beforeCount) {
          return { ok: true, via: "cdp_file_input", attached_count: filePaths.length };
        }
      }
    }
  } catch {
    // Fall through to synthetic paste
  }

  // Strategy 2 (Secondary): Synthetic ClipboardEvent('paste') carrying File objects
  try {
    const payloads = [];
    for (const f of stagedFiles) {
      const buf = await fsp.readFile(f.path);
      payloads.push({
        name: f.filename,
        mime: f.mime_type || "image/png",
        b64: buf.toString("base64"),
      });
    }
    await session.evalJson(`(async () => {
      const box = document.querySelector('[data-testid="agent-input-box"]');
      const ed = box && box.querySelector('[data-lexical-editor="true"], [contenteditable="true"], textarea');
      if (!ed) return false;
      ed.focus();
      const dt = new DataTransfer();
      for (const item of ${JSON.stringify(payloads)}) {
        const bin = atob(item.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], item.name, { type: item.mime }));
      }
      const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
      ed.dispatchEvent(ev);
      return true;
    })()`);
    for (let i = 0; i < 10; i += 1) {
      await sleep(200);
      const nowCount = await countComposerAttachments(session);
      if (nowCount > beforeCount) {
        return { ok: true, via: "cdp_paste", attached_count: filePaths.length };
      }
    }
  } catch {
    // Fall through to prompt path fallback
  }

  return { ok: false, via: "prompt_path_fallback", attached_count: 0 };
}

export async function runStartDesktopTask(
  { prompt, user_verbatim = "", images = [], workspace_dir, conversation_id, new_conversation = true, notify = true },
  deps = {},
) {
  const tasksRoot = deps.tasksRoot || DESKTOP_TASKS_ROOT;
  const brainRoot = deps.brainRoot || BRAIN_ROOT;
  const getPort = deps.readDevToolsPort || readDevToolsPort;
  const getPages = deps.listDesktopPages || listDesktopPages;
  const connectCdp = deps.connectCdp || ((url) => DesktopCdpSession.connect(url));

  let effectiveWorkspace = null;
  try {
    effectiveWorkspace = workspace_dir ? getEffectiveWorkspaceDir(workspace_dir) : getEffectiveWorkspaceDir(null);
  } catch {
    effectiveWorkspace = workspace_dir || null;
  }

  const port = getPort();
  if (!port) {
    throw new Error(
      `Antigravity Desktop CDP port file not found (${DEFAULT_PORT_FILE}). Please make sure Antigravity Desktop is running.`,
    );
  }
  const pages = await getPages(port);
  const target = pickDesktopTarget(pages, { workspaceDir: effectiveWorkspace, conversationId: conversation_id });
  if (!target) {
    throw new Error(`No eligible Antigravity Desktop window found on CDP port ${port}.`);
  }

  const session = await connectCdp(target.webSocketDebuggerUrl);
  try {
    // 1. Navigate to target conversation or open a new conversation
    if (conversation_id) {
      const navResult = await session.evalJson(`(() => {
        const cid = ${JSON.stringify(conversation_id)};
        if (location.pathname.includes(cid)) return { ok: true, already: true };
        const row = document.querySelector('[data-cascade-id="' + cid + '"]');
        if (row && typeof row.click === 'function') { row.click(); return { ok: true, via: 'sidebar-click' }; }
        const nextUrl = '/c/' + encodeURIComponent(cid) + (location.search || '');
        history.pushState(null, '', nextUrl);
        window.dispatchEvent(new PopStateEvent('popstate'));
        return { ok: true, via: 'pushState' };
      })()`);
      if (!navResult?.already) await sleep(600);
    } else if (new_conversation !== false) {
      const clickedNew = await session.evalJson(`(() => {
        const onHome = Boolean(document.querySelector('.agy-home, [data-testid="home-greeting"]'));
        if (onHome) return { clicked: false, alreadyHome: true };
        const btn = document.querySelector('[data-testid="new-conversation-button"], [data-testid="app-icon-new-conversation-button"]');
        if (btn && typeof btn.click === 'function') { btn.click(); return { clicked: true }; }
        return { clicked: false, alreadyHome: false };
      })()`);
      if (clickedNew?.clicked) await sleep(500);
    }

    // 2. Wait for composer editor and capture baseline state
    let baseline = null;
    for (let i = 0; i < 15; i++) {
      baseline = await session.evalJson(`(() => {
        const box = document.querySelector('[data-testid="agent-input-box"]');
        const ed = box && box.querySelector('[data-lexical-editor="true"], [contenteditable="true"], textarea');
        if (!ed) return { ready: false };
        const pathMatch = (location.pathname || '').match(/\\/c\\/([0-9a-f-]{36})/i);
        const responses = document.querySelectorAll('[data-testid="planner-response-text"], [data-testid="agent-response"]').length;
        return {
          ready: true,
          tag: ed.tagName,
          pathname: location.pathname || '',
          conversation_id: pathMatch ? pathMatch[1] : null,
          response_count: responses,
        };
      })()`);
      if (baseline?.ready) break;
      await sleep(200);
    }
    if (!baseline?.ready) {
      throw new Error("Antigravity Desktop composer input ([data-testid='agent-input-box']) is not ready.");
    }

    const preTranscript = baseline.conversation_id
      ? await parseTranscriptSummary(baseline.conversation_id, { baselineStepCount: 0, brainRoot })
      : null;
    const baselineStepCount = preTranscript?.total_steps || 0;

    const now = new Date();
    const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const taskId = `desk_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
    const taskDir = path.join(tasksRoot, taskId);
    await fsp.mkdir(taskDir, { recursive: true });

    // 2b. Stage original images (local paths or base64) and attach via CDP
    const staged = await stageTaskImages(images, { taskDir, taskId });
    const attachRes = staged.files.length > 0
      ? await (deps.attachImages || attachImagesViaCdp)(session, staged.files)
      : { ok: true, via: "none", attached_count: 0 };
    const fallbackImagePaths = staged.files.length > 0 && !attachRes.ok
      ? staged.files.map((f) => f.path)
      : [];

    // 3. Focus editor, clear existing draft if any, and insert text via CDP Input.insertText (Lexical-safe)
    const focused = await session.evalJson(`(() => {
      const box = document.querySelector('[data-testid="agent-input-box"]');
      const ed = box && box.querySelector('[data-lexical-editor="true"], [contenteditable="true"], textarea');
      if (!ed) return { ok: false };
      ed.focus();
      if (ed.tagName === 'TEXTAREA') {
        ed.select();
      } else {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return { ok: true };
    })()`);
    if (!focused?.ok) {
      throw new Error("Failed to focus Antigravity Desktop composer input.");
    }

    if (!String(prompt || "").trim() && !String(user_verbatim || "").trim()) {
      throw new Error("prompt or user_verbatim is required.");
    }
    const wsForConstraints =
      effectiveWorkspace && !conversation_id && !String(target.title || "").toLowerCase().includes(path.basename(effectiveWorkspace).toLowerCase())
        ? effectiveWorkspace
        : "";
    const fullPrompt = composeTaskPrompt({
      prompt,
      userVerbatim: user_verbatim,
      fallbackImagePaths,
      workspaceDir: wsForConstraints,
      includeFixedConstraints: true,
    });

    await session.send("Input.insertText", { text: fullPrompt });
    await sleep(150);

    // 4. Click enabled send button (or dispatch Enter fallback)
    let submitted = null;
    for (let i = 0; i < 8; i++) {
      submitted = await session.evalJson(`(() => {
        const btn = document.querySelector('[data-testid="send-button"], [data-testid="agent-input-box"] button[type="submit"]');
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          btn.click();
          return { ok: true, via: 'send-button' };
        }
        return { ok: false, disabled: Boolean(btn && btn.disabled) };
      })()`);
      if (submitted?.ok) break;
      await sleep(150);
    }
    if (!submitted?.ok) {
      await session.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      submitted = { ok: true, via: "enter-key" };
    }

    // 5. Wait up to 4.5s for new conversation_id (/c/<uuid>) when starting a fresh conversation
    let resolvedCid = conversation_id || baseline.conversation_id || null;
    if (!resolvedCid) {
      for (let i = 0; i < 18; i++) {
        await sleep(250);
        const probe = await session.evalJson(`(() => {
          const m = (location.pathname || '').match(/\\/c\\/([0-9a-f-]{36})/i);
          if (m) return { cid: m[1] };
          const activeRow = document.querySelector('[data-cascade-id][data-selected="true"], [data-testid="conversation-view"][data-cascade-id]');
          const attr = activeRow && activeRow.getAttribute('data-cascade-id');
          return { cid: attr || null };
        })()`);
        if (probe?.cid && GUID_RE.test(probe.cid)) {
          resolvedCid = probe.cid;
          break;
        }
      }
    }

    const meta = {
      task_id: taskId,
      kind: "desktop",
      conversation_id: resolvedCid,
      workspace_dir: effectiveWorkspace,
      cdp_port: port,
      target_id: target.id || null,
      target_title: target.title || null,
      submitted_via: submitted.via,
      images_count: staged.files.length,
      images_attached_via: attachRes.via,
      images: staged.files.map((f) => f.path),
      has_user_verbatim: Boolean(String(user_verbatim || "").trim()),
      baseline_step_count: baselineStepCount,
      baseline_response_count: baseline.response_count || 0,
      notify: Boolean(notify),
      notified: false,
      prompt: fullPrompt,
      status: "running",
      started_at: now.toISOString(),
      finished_at: null,
    };
    await writeTaskMeta(taskDir, meta);

    return {
      task_id: taskId,
      status: "running",
      conversation_id: resolvedCid,
      workspace_dir: effectiveWorkspace,
      target_title: target.title || null,
      submitted_via: submitted.via,
      images_count: staged.files.length,
      images_attached_via: attachRes.via,
      has_user_verbatim: Boolean(String(user_verbatim || "").trim()),
      started_at: meta.started_at,
      next_step: `Call get_desktop_task_status(task_id="${taskId}") to poll progress and read the final response.`,
    };
  } finally {
    session.close();
  }
}

export async function runGetDesktopTaskStatus({ task_id = "latest", conversation_id = null, tail_chars = 6000 } = {}, deps = {}) {
  const tasksRoot = deps.tasksRoot || DESKTOP_TASKS_ROOT;
  const brainRoot = deps.brainRoot || BRAIN_ROOT;
  const getPort = deps.readDevToolsPort || readDevToolsPort;
  const getPages = deps.listDesktopPages || listDesktopPages;
  const connectCdp = deps.connectCdp || ((url) => DesktopCdpSession.connect(url));

  let taskDir = null;
  let meta = null;
  if (!conversation_id || (task_id && task_id !== "latest")) {
    taskDir = await resolveDesktopTaskDir(task_id, tasksRoot);
    if (taskDir) {
      meta = await readTaskMeta(taskDir);
    }
  }
  const cid = conversation_id || meta?.conversation_id || null;
  if (!meta && !cid) {
    throw new Error(`Desktop task not found: ${task_id}`);
  }

  // 1. Read official transcript.jsonl summary
  const transcript = cid
    ? await parseTranscriptSummary(cid, {
        baselineStepCount: meta?.baseline_step_count || 0,
        brainRoot,
        tailChars: tail_chars,
      })
    : null;

  // 2. Best-effort live CDP UI probe for running/generating state
  let uiProbe = null;
  try {
    const port = getPort();
    if (port) {
      const pages = await getPages(port);
      const target = pickDesktopTarget(pages, { workspaceDir: meta?.workspace_dir, conversationId: cid });
      if (target) {
        const session = await connectCdp(target.webSocketDebuggerUrl);
        try {
          uiProbe = await probeDesktopConversationUi(session, cid);
        } finally {
          session.close();
        }
      }
    }
  } catch {
    // UI probe is best-effort; transcript still works even if window was minimized/closed
  }

  // 3. Reconcile status
  let status = meta?.status || "unknown";
  const isGenerating = Boolean(uiProbe?.is_generating);
  const uiHasNewResp = Boolean(
    uiProbe?.on_target && meta && typeof uiProbe.response_count === "number" && uiProbe.response_count > (meta.baseline_response_count || 0),
  );

  if (isGenerating || transcript?.has_pending_tool_call || transcript?.last_step_status === "RUNNING") {
    status = "running";
  } else if (transcript?.last_step_status === "ERROR" || transcript?.last_step_status === "FAILED") {
    status = "failed";
  } else if (transcript?.last_step_status === "CANCELLED") {
    status = "cancelled";
  } else if (transcript?.has_new_final || (!isGenerating && uiHasNewResp)) {
    status = "completed";
  } else if (meta?.status === "running") {
    status = "running";
  }

  const quotaExhausted = Boolean(transcript?.quota_exhausted);
  if (meta && taskDir && status !== meta.status) {
    meta.status = status;
    if (status === "completed" || status === "failed" || status === "cancelled") {
      meta.finished_at = meta.finished_at || new Date().toISOString();
      if (meta.notify && !meta.notified) {
        meta.notified = true;
        const proj = meta.workspace_dir ? path.basename(meta.workspace_dir) : "Antigravity";
        fireDesktopNotification(
          `Antigravity Desktop ${status === "completed" ? "任务完成" : "任务结束"} (${proj})`,
          `任务 ${meta.task_id} 状态：${status}`,
          status === "completed" ? "Tink" : "Pop",
        );
      }
    }
    await writeTaskMeta(taskDir, meta);
  }

  const startMs = meta?.started_at ? Date.parse(meta.started_at) : NaN;
  const endMs = meta?.finished_at ? Date.parse(meta.finished_at) : Date.now();
  const elapsedSeconds = Number.isFinite(startMs) ? Number(((endMs - startMs) / 1000).toFixed(1)) : null;

  return {
    task_id: meta?.task_id || null,
    status,
    is_generating: isGenerating,
    quota_exhausted: quotaExhausted,
    conversation_id: cid,
    workspace_dir: meta?.workspace_dir || null,
    elapsed_seconds: elapsedSeconds,
    model: transcript?.model || null,
    usage: transcript?.usage || null,
    new_steps: transcript?.new_steps ?? null,
    recent_tools: transcript?.recent_tools || [],
    response: transcript?.response || (uiHasNewResp ? uiProbe?.last_response_preview : null) || null,
    error: transcript?.error || null,
    ui_state: uiProbe
      ? {
          pathname: uiProbe.pathname,
          on_target: uiProbe.on_target,
          cancel_visible: uiProbe.cancel_visible,
          row_running: uiProbe.row_running,
          title: uiProbe.title,
        }
      : null,
  };
}

export function isDesktopCdpEnabled() {
  const raw = (process.env.MAC_MCP_ENABLE_DESKTOP_CDP ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !["0", "false", "no", "off"].includes(raw);
}

function desktopCdpDisabledResult() {
  return textResult(
    JSON.stringify(
      {
        ok: false,
        desktop_cdp_disabled: true,
        message:
          "Antigravity Desktop CDP integration is disabled via MAC_MCP_ENABLE_DESKTOP_CDP. Unset it (or set to 1) to re-enable, or use start_antigravity_task (CLI) instead.",
      },
      null,
      2,
    ),
    true,
  );
}

export function registerDesktopTools(server) {
  server.tool(
    "start_desktop_task",
    "CONFIRMATION REQUIRED — PRIMARY / PREFERRED tool for delegating Antigravity coding tasks: submits the user's exact request (`user_verbatim` + optional `images`, with zero summary or `[用户原话]` wrapper) directly into the running Antigravity Desktop GUI via local CDP (DevToolsActivePort). Fixed coding constraints (workspace, uncommitted edits, no commit/push/tag/release/version bump, no MCP App restart) are injected automatically by the server, so do NOT rewrite them or summarize the user's words in `prompt` — omit `prompt` unless you need to attach genuinely extra technical clues under `[补充说明]`. Enabled by default (disable with MAC_MCP_ENABLE_DESKTOP_CDP=0). You MUST ALWAYS ask the user for explicit approval (stating the workspace, target=Antigravity Desktop, and task summary) BEFORE calling this tool, and only pass user_confirmed=true after the user agrees. Fall back to start_antigravity_task (CLI, also requiring user approval) when Desktop is unavailable.",
    {
      prompt: z.string().optional().default("").describe("Optional supplementary technical notes ONLY (placed under `[补充说明]`). Omit when forwarding `user_verbatim` directly so you do not paraphrase or repeat the user's words or rewrite fixed constraints."),
      user_verbatim: USER_VERBATIM_SCHEMA,
      images: TASK_IMAGES_SCHEMA,
      user_confirmed: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "MUST be true ONLY after the user has explicitly approved launching this Antigravity Desktop task. If false/omitted, execution is blocked.",
        ),
      workspace_dir: z
        .string()
        .optional()
        .describe("Optional local project directory path (defaults to active workspace if set)"),
      conversation_id: z
        .string()
        .optional()
        .describe("Optional existing Antigravity Desktop conversation UUID to continue in"),
      new_conversation: z
        .boolean()
        .optional()
        .default(true)
        .describe("Start a fresh conversation before submitting prompt when conversation_id is omitted (default true)"),
      notify: z
        .boolean()
        .optional()
        .default(true)
        .describe("Send a macOS desktop notification when the task reaches completed/failed status (default true)"),
    },
    EXEC_ANNOTATIONS,
    async (args) => {
      if (args.user_confirmed !== true) {
        return textResult(
          JSON.stringify(
            {
              ok: false,
              confirmation_required: true,
              target: "antigravity_desktop",
              message:
                "User approval is required before calling Antigravity Desktop. Please show the user the workspace, target (Antigravity Desktop), and task summary, wait for their explicit confirmation, and then re-call start_desktop_task with user_confirmed=true.",
            },
            null,
            2,
          ),
          true,
        );
      }
      if (!isDesktopCdpEnabled()) {
        return desktopCdpDisabledResult();
      }
      try {
        const res = await runStartDesktopTask(args);
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error starting Antigravity Desktop task: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_desktop_task_status",
    "Check the live status, progress, recent tool calls, token usage, and final response of an Antigravity Desktop task (combines live CDP UI state and local transcript.jsonl). Enabled by default (can be disabled with MAC_MCP_ENABLE_DESKTOP_CDP=0).",
    {
      task_id: z
        .string()
        .optional()
        .default("latest")
        .describe("Desktop task_id returned by start_desktop_task, or 'latest' (default)"),
      conversation_id: z
        .string()
        .optional()
        .describe("Optional Antigravity Desktop conversation UUID to inspect directly"),
      tail_chars: z
        .number()
        .int()
        .min(200)
        .max(30_000)
        .optional()
        .default(6000)
        .describe("Max characters of response text to return"),
    },
    READ_ONLY_ANNOTATIONS,
    async (args) => {
      if (!isDesktopCdpEnabled()) {
        return desktopCdpDisabledResult();
      }
      try {
        const res = await runGetDesktopTaskStatus(args);
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error checking Antigravity Desktop task status: ${err.message}`, true);
      }
    },
  );
}
