import crypto from "node:crypto";
import { expandTilde, homeDir, sendNotification } from "./platform.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toolEvents } from "./audit.js";
import { currentCaller, normalizeMcpCaller } from "./caller_context.js";
import { addQueueItem, getSetting, updateQueueItem } from "./cooperation/db.js";
import { getEffectiveWorkspaceDir } from "./tools/workspace.js";
import { assertPathAllowed, resolvePath } from "./utils.js";

const DEFAULT_RESEARCH_DIR = path.join(homeDir(), ".gemini-cooperation", "research-jobs");
const ALLOWED_ATTACHMENT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf"]);
const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
};
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const WEB_BRIDGE_TTL_MS = 25_000;

let webBridgeState = {
  last_seen_ms: 0,
  tab_url: "",
  extension_version: "",
  busy: false,
  last_sent_at_ms: 0,
  active_job_id: "",
  active_job_since_ms: 0,
};

const liveBridgeStreams = new Set();
let bridgeDisconnectTimer = null;

export function registerWebBridgeStream(conn, { tab_url = "", extension_version = "" } = {}) {
  if (bridgeDisconnectTimer) {
    clearTimeout(bridgeDisconnectTimer);
    bridgeDisconnectTimer = null;
  }
  liveBridgeStreams.add(conn);
  webBridgeState.last_seen_ms = Date.now();
  if (typeof tab_url === "string" && tab_url) {
    webBridgeState.tab_url = tab_url.slice(0, 300);
  } else if (typeof tab_url === "string" && !webBridgeState.tab_url) {
    webBridgeState.tab_url = "";
  }
  if (extension_version) webBridgeState.extension_version = String(extension_version).slice(0, 40);
  return getWebBridgeStatus();
}

export function unregisterWebBridgeStream(conn, onOffline = null) {
  liveBridgeStreams.delete(conn);
  if (liveBridgeStreams.size === 0) {
    if (bridgeDisconnectTimer) clearTimeout(bridgeDisconnectTimer);
    // 8s grace window so MV3 service worker SSE reconnects never flicker "未连接 / 网页版断连",
    // while disabling the extension still flips offline cleanly.
    bridgeDisconnectTimer = setTimeout(() => {
      bridgeDisconnectTimer = null;
      if (liveBridgeStreams.size === 0) {
        webBridgeState.last_seen_ms = 0;
        webBridgeState.tab_url = "";
        if (typeof onOffline === "function") onOffline(getWebBridgeStatus());
      }
    }, 8000);
  }
  return getWebBridgeStatus();
}

function getWebSessionsFilePath() {
  return path.join(getResearchDir(), "_web_sessions.json");
}

function loadWebSessionsFromDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(getWebSessionsFilePath(), "utf8"));
    if (raw && Array.isArray(raw.conversations)) return raw;
  } catch {}
  return { conversations: [], active_url: "", updated_at: null };
}

let webSessionsState = loadWebSessionsFromDisk();

const GENERIC_WEB_SESSION_TITLES = new Set([
  "",
  "google gemini",
  "gemini",
  "new chat",
  "新对话",
  "新建对话",
  "新会话",
  "gemini 网页版",
  "gemini 网页版（新会话）",
  "gemini web",
  "gemini web (new chat)",
]);

function isGenericWebSessionTitle(t) {
  return GENERIC_WEB_SESSION_TITLES.has(String(t || "").replace(/\s+/g, " ").trim().toLowerCase());
}

export function recordWebSessions({ conversations = [], active_url = "" } = {}) {
  const stripIconLigatures = (t) =>
    String(t || "")
      .replace(/\b(?:more_vert|more_horiz|push_pin|keep_off|keep|delete|edit|pin_drop|star|star_border)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  const prevById = new Map();
  for (const prev of (Array.isArray(webSessionsState?.conversations) ? webSessionsState.conversations : [])) {
    if (prev && prev.id && !isGenericWebSessionTitle(prev.title)) {
      prevById.set(prev.id, prev.title);
    }
  }
  const clean = Array.isArray(conversations)
    ? conversations
        .filter((c) => c && c.id)
        .slice(0, 50)
        .map((c) => {
          const id = String(c.id).slice(0, 80);
          const rawTitle = stripIconLigatures(c.title).slice(0, 100);
          const title = !isGenericWebSessionTitle(rawTitle) ? rawTitle : (prevById.get(id) || "");
          return {
            id,
            title,
            url: String(c.url || `https://gemini.google.com/app/${id}`).slice(0, 240),
            active: Boolean(c.active),
          };
        })
        .filter((c) => Boolean(c.title))
    : [];
  webSessionsState = {
    conversations: clean,
    active_url: String(active_url || "").slice(0, 300),
    updated_at: new Date().toISOString(),
  };
  try {
    const dir = getResearchDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(getWebSessionsFilePath(), JSON.stringify(webSessionsState, null, 2), { encoding: "utf8", mode: 0o600 });
  } catch {}
  return webSessionsState;
}

export function getWebSessions() {
  return webSessionsState;
}

export function getResearchDir() {
  const envVal = process.env.MAC_MCP_RESEARCH_DIR?.trim();
  return envVal ? resolvePath(envVal) : DEFAULT_RESEARCH_DIR;
}

function getJobFilePath(jobId) {
  const safeId = String(jobId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) throw new Error("Invalid research job_id.");
  return path.join(getResearchDir(), `${safeId}.json`);
}

function saveJobSync(job) {
  const dir = getResearchDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = getJobFilePath(job.id);
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, target);
  return job;
}

function loadJobSync(jobId) {
  try {
    const raw = JSON.parse(fs.readFileSync(getJobFilePath(jobId), "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

export function getDefaultResearchTarget() {
  try {
    const val = String(getSetting("research_default_target", "auto") || "auto").trim();
    if (val === "gemini_web" || val === "gemini_app") return val;
  } catch {}
  return "auto";
}

export function getWebBridgeStatus() {
  const online =
    liveBridgeStreams.size > 0 ||
    Boolean(webBridgeState.last_seen_ms && Date.now() - webBridgeState.last_seen_ms < WEB_BRIDGE_TTL_MS);
  const inPostSendCooldown = Boolean(webBridgeState.last_sent_at_ms && Date.now() - webBridgeState.last_sent_at_ms < 6000);
  const hasActiveJob = Boolean(
    webBridgeState.active_job_id &&
    webBridgeState.active_job_since_ms &&
    Date.now() - webBridgeState.active_job_since_ms < 25_000,
  );
  return {
    online,
    live_stream: liveBridgeStreams.size > 0,
    last_seen_at: webBridgeState.last_seen_ms ? new Date(webBridgeState.last_seen_ms).toISOString() : null,
    tab_url: online ? (webBridgeState.tab_url || "") : "",
    busy: online ? Boolean(webBridgeState.busy || inPostSendCooldown || hasActiveJob) : false,
    extension_version: webBridgeState.extension_version || "",
  };
}

export function markWebBridgeOffline() {
  webBridgeState.last_seen_ms = 0;
  webBridgeState.tab_url = "";
  webBridgeState.active_job_id = "";
  webBridgeState.active_job_since_ms = 0;
  return getWebBridgeStatus();
}

export async function waitForWebBridgeClaim(jobId, timeoutMs = 7500) {
  const deadline = Date.now() + Math.max(1500, Math.min(25000, Number(timeoutMs) || 7500));
  let everClaimed = false;
  while (Date.now() < deadline) {
    const cur = loadJobSync(jobId);
    if (!cur) return { claimed: false, job: null };
    if (cur.status !== "queued_for_web") {
      everClaimed = true;
      // For direct chat mode, wait for the extension to confirm delivery (completed/failed/needs_attention)
      // so an unconfirmed paste is NEVER falsely marked as sent in Queue.
      if (cur.mode !== "chat" || cur.status !== "running") {
        return { claimed: true, job: sanitizeJobForList(cur) };
      }
    }
    await new Promise((r) => setTimeout(r, 220));
  }
  const stale = loadJobSync(jobId);
  if (stale && stale.status === "queued_for_web") {
    stale.status = "cancelled";
    stale.error = liveBridgeStreams.size > 0
      ? "浏览器扩展正忙于上一条任务，请稍后重试"
      : "浏览器扩展未响应（已关闭或未打开 gemini.google.com）";
    stale.updated_at = new Date().toISOString();
    saveJobSync(stale);
    if (liveBridgeStreams.size === 0) {
      markWebBridgeOffline();
    }
    toolEvents.emit("research_job_updated", sanitizeJobForList(stale));
    return { claimed: false, job: sanitizeJobForList(stale) };
  }
  return { claimed: everClaimed || Boolean(stale && stale.status !== "queued_for_web"), job: stale ? sanitizeJobForList(stale) : null };
}

export function recordWebBridgeHeartbeat({ tab_url = "", extension_version = "", busy = undefined } = {}) {
  const prevTab = webBridgeState.tab_url || "";
  const prevBusy = Boolean(webBridgeState.busy);
  const nextTab = typeof tab_url === "string" ? tab_url.slice(0, 300) : prevTab;
  const inCooldown = Boolean(webBridgeState.last_sent_at_ms && Date.now() - webBridgeState.last_sent_at_ms < 4500);
  let nextBusy = prevBusy;
  if (typeof busy === "boolean") {
    if (!nextTab) nextBusy = false;
    else if (busy) nextBusy = true;
    else nextBusy = inCooldown; // ignore premature busy=false during 4.5s post-send upload/boot window
  }
  webBridgeState = {
    ...webBridgeState,
    last_seen_ms: Date.now(),
    tab_url: nextTab,
    busy: nextBusy,
    extension_version: String(extension_version || webBridgeState.extension_version || "").slice(0, 40),
  };
  if (prevTab !== nextTab || prevBusy !== nextBusy) {
    toolEvents.emit("research_job_updated", { bridge_changed: true, tab_url: nextTab, busy: nextBusy });
  }
  return getWebBridgeStatus();
}

export function resetWebBridgeStateForTest() {
  webBridgeState = { last_seen_ms: 0, tab_url: "", extension_version: "" };
}

/**
 * Wait until a research job reaches a terminal state (completed/cancelled/needs_attention)
 * or timeoutMs elapses. Used by start_gemini_research when wait=true for 1-call automation.
 */
export async function waitForResearchJob(jobId, timeoutMs = 120_000) {
  const deadline = Date.now() + Math.max(5_000, Math.min(240_000, Number(timeoutMs) || 120_000));
  while (Date.now() < deadline) {
    const st = getResearchJobStatus(jobId);
    if (!st.ok || !st.job) return st;
    if (["completed", "cancelled", "needs_attention"].includes(st.job.status)) {
      return st;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return getResearchJobStatus(jobId);
}

function sendResearchNotification(title, body) {
  if (process.env.MAC_MCP_DISABLE_NOTIFY === "1") return;
  sendNotification(title, body).catch(() => {});
}

function summarizeMarkdown(md, maxChars = 400) {
  const clean = String(md || "").trim();
  if (!clean) return "";
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1).trim()}…`;
}

function sanitizeJobForList(job) {
  if (!job) return null;
  const { attachments, full_prompt, ...rest } = job;
  return {
    ...rest,
    attachment_count: Array.isArray(attachments) ? attachments.length : 0,
    attachment_names: Array.isArray(attachments) ? attachments.map((a) => a.name) : [],
    prompt_chars: typeof full_prompt === "string" ? full_prompt.length : 0,
  };
}

/**
 * Create a reverse-delegation research / multimodal vision job targeting Gemini Web or Gemini.app.
 * Host agents return immediately (0 tokens consumed while Gemini works).
 */
export async function createResearchJob({
  prompt = "",
  title = "",
  files = [],
  images = [],
  inline_attachments = [],
  target = "auto",
  target_url = "",
  mode = "research",
  workspace_dir = "",
  output_file = "",
  max_file_chars = 60_000,
} = {}) {
  const cleanPrompt = String(prompt || "").trim();
  const hasInlineAtt = Array.isArray(inline_attachments) && inline_attachments.length > 0;
  const hasFileImg = Array.isArray(images) && images.length > 0;
  if (!cleanPrompt && !hasInlineAtt && !hasFileImg) throw new Error("prompt is required.");

  const cleanTarget = String(target || "auto").trim().toLowerCase();
  if (!["auto", "gemini_web", "gemini_app"].includes(cleanTarget)) {
    throw new Error('target must be one of "auto", "gemini_web", or "gemini_app".');
  }

  let effectiveWs = "";
  try {
    effectiveWs = getEffectiveWorkspaceDir(workspace_dir || undefined);
  } catch {
    effectiveWs = workspace_dir ? resolvePath(workspace_dir) : "";
  }

  let resolvedOutput = "";
  if (output_file) {
    resolvedOutput = path.isAbsolute(output_file) || output_file.startsWith("~/")
      ? resolvePath(output_file)
      : effectiveWs
        ? path.resolve(effectiveWs, output_file)
        : resolvePath(output_file);
    assertPathAllowed(resolvedOutput);
  } else if (effectiveWs) {
    resolvedOutput = path.join(effectiveWs, "RESEARCH_NOTE.md");
    assertPathAllowed(resolvedOutput);
  }

  // Bundle text files cleanly (enforcing sensitive-path shield)
  const fileSections = [];
  const bundledFiles = [];
  const maxChars = Math.max(4000, Math.min(200_000, Number(max_file_chars) || 60_000));
  let usedChars = 0;

  for (const rawFile of Array.isArray(files) ? files.slice(0, 25) : []) {
    const abs = path.isAbsolute(rawFile) || String(rawFile).startsWith("~/")
      ? resolvePath(String(rawFile))
      : effectiveWs
        ? path.resolve(effectiveWs, String(rawFile))
        : resolvePath(String(rawFile));
    assertPathAllowed(abs);
    const content = await fsp.readFile(abs, "utf8");
    const relLabel = effectiveWs && abs.startsWith(effectiveWs + path.sep) ? path.relative(effectiveWs, abs) : abs;
    const remaining = maxChars - usedChars;
    if (remaining <= 200) {
      bundledFiles.push({ path: relLabel, truncated: true, chars: 0 });
      continue;
    }
    const snippet = content.length > remaining ? `${content.slice(0, remaining)}\n...[truncated]` : content;
    usedChars += snippet.length;
    bundledFiles.push({ path: relLabel, truncated: content.length > remaining, chars: snippet.length });
    fileSections.push(`### File: \`${relLabel}\`\n\`\`\`\n${snippet}\n\`\`\``);
  }

  // Bundle image / PDF attachments (enforcing sensitive-path shield & size cap)
  const attachments = [];
  for (const rawImg of Array.isArray(images) ? images.slice(0, 4) : []) {
    const abs = path.isAbsolute(rawImg) || String(rawImg).startsWith("~/")
      ? resolvePath(String(rawImg))
      : effectiveWs
        ? path.resolve(effectiveWs, String(rawImg))
        : resolvePath(String(rawImg));
    assertPathAllowed(abs);
    const ext = path.extname(abs).toLowerCase();
    if (!ALLOWED_ATTACHMENT_EXTS.has(ext)) {
      throw new Error(`Unsupported attachment type "${ext}" for ${abs}. Allowed: png, jpg, jpeg, webp, gif, pdf.`);
    }
    const st = await fsp.stat(abs);
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Attachment "${abs}" exceeds 8MB limit (${st.size} bytes).`);
    }
    const buf = await fsp.readFile(abs);
    attachments.push({
      name: path.basename(abs),
      path: abs,
      mime: MIME_BY_EXT[ext] || "application/octet-stream",
      size: st.size,
      base64: buf.toString("base64"),
    });
  }
  for (const rawAtt of Array.isArray(inline_attachments) ? inline_attachments.slice(0, 4) : []) {
    if (!rawAtt || !rawAtt.base64) continue;
    const rawB64 = String(rawAtt.base64).replace(/^data:([^;]+);base64,/i, "");
    if (!rawB64) continue;
    const mimeMatch = String(rawAtt.base64).match(/^data:([^;]+);base64,/i);
    const mime = String(rawAtt.mime || (mimeMatch ? mimeMatch[1] : "image/png"));
    attachments.push({
      name: String(rawAtt.name || "image.png").slice(0, 80),
      path: "",
      mime,
      size: Math.floor((rawB64.length * 3) / 4),
      base64: rawB64,
    });
  }

  const webStatus = getWebBridgeStatus();
  const preferredDefault = getDefaultResearchTarget();
  const effectiveChoice =
    cleanTarget === "gemini_web" || cleanTarget === "gemini_app"
      ? cleanTarget
      : preferredDefault;
  const resolvedTarget =
    effectiveChoice === "gemini_web"
      ? "gemini_web"
      : effectiveChoice === "gemini_app"
        ? "gemini_app"
        : webStatus.online
          ? "gemini_web"
          : "gemini_app";

  const jobId = `rj_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const jobTitle = String(title || "").trim() || cleanPrompt.split("\n")[0].slice(0, 64);

  // Build self-contained prompt packet for Gemini Web / Gemini.app
  const promptParts = [
    `# 反向调研/视觉分析任务 (${jobId})`,
    "",
    cleanPrompt,
  ];
  if (fileSections.length) {
    promptParts.push("", "## 附带本地文件内容", "", ...fileSections);
  }
  if (attachments.length && resolvedTarget === "gemini_app") {
    promptParts.push(
      "",
      "## 附带图片/文档（已随协作队列附件或路径提供）",
      ...attachments.map((a) => `- \`${a.path}\` (${a.mime})`),
    );
  }
  if (resolvedTarget === "gemini_app" && resolvedOutput) {
    promptParts.push(
      "",
      "---",
      `完成后请给出精炼的结构化 Markdown 结论；如当前已连接 mac-mcp-server，可将结果写入 \`${resolvedOutput}\`（首行保留注释 \`<!-- research_job_id: ${jobId} -->\`），宿主 Agent 会自动感知并回收结果。`,
    );
  }
  const isChatMode = String(mode || "research").toLowerCase() === "chat";
  const fullPrompt = isChatMode ? cleanPrompt : promptParts.join("\n");

  const nowMs = Date.now();
  let outputBaselineMtimeMs = 0;
  if (resolvedOutput) {
    try {
      outputBaselineMtimeMs = fs.statSync(resolvedOutput).mtimeMs;
    } catch {
      outputBaselineMtimeMs = 0;
    }
  }

  let queueItemId = null;
  if (resolvedTarget === "gemini_app") {
    try {
      const imagePaths = attachments
        .filter((a) => a.mime.startsWith("image/"))
        .map((a) => a.path);
      const qItem = addQueueItem({
        content: fullPrompt,
        title: `[反向调研] ${jobTitle}`,
        image_path: imagePaths[0] || "",
      });
      queueItemId = qItem?.id || null;
    } catch {
      // non-fatal if cooperation db unavailable in isolated test
    }
  }

  const caller = currentCaller();
  const sourceClient = normalizeMcpCaller(caller?.clientName || "")
    || (caller?.clientId === "local" ? "面板手动" : "");

  const job = {
    id: jobId,
    title: jobTitle,
    mode: isChatMode ? "chat" : "research",
    source_client: sourceClient,
    prompt: cleanPrompt,
    full_prompt: fullPrompt,
    target_requested: cleanTarget,
    target: resolvedTarget,
    target_url: String(target_url || "").trim().slice(0, 240),
    status: resolvedTarget === "gemini_web" ? "queued_for_web" : "queued_for_app",
    workspace_dir: effectiveWs,
    output_file: resolvedOutput,
    output_baseline_mtime_ms: outputBaselineMtimeMs,
    bundled_files: bundledFiles,
    attachments,
    queue_item_id: queueItemId,
    result_markdown: "",
    result_summary: "",
    result_source: "",
    error: "",
    created_at_ms: nowMs,
    created_at: new Date(nowMs).toISOString(),
    updated_at: new Date(nowMs).toISOString(),
    completed_at: null,
  };

  saveJobSync(job);
  toolEvents.emit("research_job_updated", sanitizeJobForList(job));

  if (resolvedTarget === "gemini_app") {
    sendResearchNotification("Gemini.app 反向调研任务已入队", `${jobTitle}（在协作队列一键发送，或完成后写回结果）`);
  }

  return {
    ok: true,
    job: sanitizeJobForList(job),
    web_bridge_online: webStatus.online,
    next_step:
      resolvedTarget === "gemini_web"
        ? (webStatus.online
            ? "Chrome Web Bridge 在线，任务将自动派发到 gemini.google.com；请稍后调用 get_gemini_research_status 获取结果。"
            : "任务已排队等待 Gemini Web Bridge 扩展领取（请确认已加载 extensions/gemini-web-bridge 且打开了 gemini.google.com），也可在协作面板手动回传结果。")
        : "任务已自动加入协作「队列」（兼容 Gemini.app），发送给 Gemini.app 并写回 RESEARCH_NOTE.md 或在协作点击「回传结果」后，get_gemini_research_status 会自动回收结论。",
  };
}

/**
 * Inspect job status; automatically detects if Gemini.app wrote the target output_file (e.g. RESEARCH_NOTE.md).
 */
function archiveCompletedResearchToQueue(job) {
  if (!job || job.mode === "chat" || job.status !== "completed") return;
  try {
    if (job.queue_item_id) {
      updateQueueItem(job.queue_item_id, {
        status: "done",
        result_summary: String(job.result_summary || "").slice(0, 500),
        updated_by: job.source_client || "MCP",
      });
    } else {
      const added = addQueueItem({
        status: "done",
        session_key: job.target === "gemini_web" ? "sess_gemini_web" : "sess_default",
        session_title: job.target === "gemini_web" ? "Gemini 网页版 · 外部调研" : "Gemini.app · 外部调研",
        content: `[外部调研] ${job.title || "反向调研"}`,
        result_summary: String(job.result_summary || "").slice(0, 500),
        updated_by: job.source_client || "MCP",
      });
      if (added?.id) job.queue_item_id = added.id;
    }
  } catch {
    // non-fatal if db is unavailable in isolated unit tests
  }
}

export function getResearchJobStatus(jobId) {
  const job = loadJobSync(jobId);
  if (!job) {
    return { ok: false, error: `Research job not found: ${jobId}` };
  }

  const activeStatuses = new Set(["queued_for_app", "queued_for_web", "running", "needs_attention"]);
  if (activeStatuses.has(job.status) && job.output_file && fs.existsSync(job.output_file)) {
    try {
      const st = fs.statSync(job.output_file);
      if (st.mtimeMs > Math.max(job.output_baseline_mtime_ms || 0, job.created_at_ms)) {
        const content = fs.readFileSync(job.output_file, "utf8").trim();
        // Match either explicit job marker OR any newly written note for gemini_app jobs
        if (content && (content.includes(job.id) || job.target === "gemini_app")) {
          job.status = "completed";
          job.result_markdown = content;
          job.result_summary = summarizeMarkdown(content, 500);
          job.result_source = "output_file_watch";
          job.completed_at = new Date().toISOString();
          job.updated_at = job.completed_at;
          archiveCompletedResearchToQueue(job);
          saveJobSync(job);
          toolEvents.emit("research_job_updated", sanitizeJobForList(job));
        }
      }
    } catch {
      // ignore read race
    }
  }

  const elapsedMs = (job.completed_at ? Date.parse(job.completed_at) : Date.now()) - (job.created_at_ms || Date.now());
  return {
    ok: true,
    job: {
      ...sanitizeJobForList(job),
      elapsed_ms: Math.max(0, elapsedMs),
    },
    web_bridge: getWebBridgeStatus(),
  };
}

/**
 * Complete, fail, cancel, or mark needs_attention on a research job (called by Chrome Web Bridge or Cooperation UI).
 */
export async function completeResearchJob(
  jobId,
  { result_markdown = "", status = "completed", source = "manual", error = "", conv_id = "", tab_url = "" } = {},
) {
  const job = loadJobSync(jobId);
  if (!job) {
    return { ok: false, error: `Research job not found: ${jobId}` };
  }
  if (webBridgeState.active_job_id === jobId) {
    webBridgeState.active_job_id = "";
    webBridgeState.active_job_since_ms = 0;
  }

  const cleanStatus = ["completed", "failed", "cancelled", "needs_attention"].includes(status)
    ? status
    : "completed";
  const cleanMd = String(result_markdown || "").trim();

  if (cleanStatus === "completed" && !cleanMd) {
    return { ok: false, error: "result_markdown is required to complete a research job." };
  }

  job.status = cleanStatus;
  job.result_source = String(source || "manual");
  job.error = String(error || "").trim();
  if (conv_id) job.conv_id = String(conv_id).trim().slice(0, 80);
  if (tab_url) job.tab_url = String(tab_url).trim().slice(0, 300);
  job.updated_at = new Date().toISOString();

  if (cleanStatus === "completed") {
    job.result_markdown = cleanMd;
    job.result_summary = summarizeMarkdown(cleanMd, 500);
    job.completed_at = job.updated_at;

    // Persist to output_file (e.g. RESEARCH_NOTE.md) so host agents & Gemini.app share state
    if (job.output_file) {
      try {
        assertPathAllowed(job.output_file);
        await fsp.mkdir(path.dirname(job.output_file), { recursive: true });
        const header = `<!-- research_job_id: ${job.id} | target: ${job.target} | completed_at: ${job.completed_at} -->\n\n`;
        const finalText = cleanMd.includes(job.id) ? cleanMd : `${header}${cleanMd}\n`;
        await fsp.writeFile(job.output_file, finalText, "utf8");
      } catch {
        // non-fatal
      }
    }
    archiveCompletedResearchToQueue(job);
    sendResearchNotification("Gemini 反向调研已完成", `${job.title}（宿主 Agent 可直接回收结果）`);
  }

  saveJobSync(job);
  toolEvents.emit("research_job_updated", sanitizeJobForList(job));
  return { ok: true, job: sanitizeJobForList(job) };
}

export function listResearchJobs({ limit = 20 } = {}) {
  const dir = getResearchDir();
  if (!fs.existsSync(dir)) {
    return { ok: true, jobs: [], web_bridge: getWebBridgeStatus(), default_target: getDefaultResearchTarget() };
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const items = [];
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (raw && raw.id) items.push(sanitizeJobForList(raw));
    } catch {
      // skip corrupt file
    }
  }
  items.sort((a, b) => (b.created_at_ms || 0) - (a.created_at_ms || 0));
  return {
    ok: true,
    jobs: items.slice(0, Math.max(1, Math.min(100, Number(limit) || 20))),
    web_bridge: getWebBridgeStatus(),
    default_target: getDefaultResearchTarget(),
  };
}

/**
 * Called by the Chrome MV3 Gemini Web Bridge extension on its poll loop.
 * Claims the oldest queued_for_web job atomically and returns full_prompt + attachments.
 */
export function pollNextWebBridgeJob({ tab_url = "", extension_version = "", busy = undefined } = {}) {
  const bridge = recordWebBridgeHeartbeat({ tab_url, extension_version, busy });
  const dir = getResearchDir();
  if (!fs.existsSync(dir)) {
    return { ok: true, job: null, web_bridge: bridge };
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  const queued = [];
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (raw && raw.status === "queued_for_web") {
        queued.push(raw);
      }
    } catch {
      // skip
    }
  }
  queued.sort((a, b) => (a.created_at_ms || 0) - (b.created_at_ms || 0));
  const next = queued[0];
  if (!next) {
    return { ok: true, job: null, web_bridge: bridge };
  }

  next.status = "running";
  next.updated_at = new Date().toISOString();
  webBridgeState.active_job_id = next.id;
  webBridgeState.active_job_since_ms = Date.now();
  saveJobSync(next);
  webBridgeState.last_sent_at_ms = Date.now();
  webBridgeState.busy = true;
  toolEvents.emit("research_job_updated", sanitizeJobForList(next));

  return {
    ok: true,
    job: {
      id: next.id,
      title: next.title,
      mode: next.mode || "research",
      target_url: next.target_url || "",
      prompt: next.prompt || "",
      full_prompt: next.full_prompt,
      attachments: Array.isArray(next.attachments) ? next.attachments : [],
    },
    web_bridge: bridge,
  };
}
