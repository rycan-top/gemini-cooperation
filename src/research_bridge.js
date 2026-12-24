import crypto from "node:crypto";
import { expandTilde, homeDir, sendNotification } from "./platform.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toolEvents } from "./audit.js";
import { currentCaller, normalizeMcpCaller } from "./caller_context.js";
import { addQueueItem } from "./cooperation/db.js";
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
const WEB_BRIDGE_TTL_MS = 18_000;

let webBridgeState = {
  last_seen_ms: 0,
  tab_url: "",
  extension_version: "",
};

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

export function getWebBridgeStatus() {
  const online = Boolean(webBridgeState.last_seen_ms && Date.now() - webBridgeState.last_seen_ms < WEB_BRIDGE_TTL_MS);
  return {
    online,
    last_seen_at: webBridgeState.last_seen_ms ? new Date(webBridgeState.last_seen_ms).toISOString() : null,
    tab_url: webBridgeState.tab_url || "",
    extension_version: webBridgeState.extension_version || "",
  };
}

export function recordWebBridgeHeartbeat({ tab_url = "", extension_version = "" } = {}) {
  webBridgeState = {
    last_seen_ms: Date.now(),
    tab_url: String(tab_url || webBridgeState.tab_url || "").slice(0, 300),
    extension_version: String(extension_version || webBridgeState.extension_version || "").slice(0, 40),
  };
  return getWebBridgeStatus();
}

export function resetWebBridgeStateForTest() {
  webBridgeState = { last_seen_ms: 0, tab_url: "", extension_version: "" };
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
  prompt,
  title = "",
  files = [],
  images = [],
  target = "auto",
  workspace_dir = "",
  output_file = "",
  max_file_chars = 60_000,
} = {}) {
  const cleanPrompt = String(prompt || "").trim();
  if (!cleanPrompt) throw new Error("prompt is required.");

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

  const webStatus = getWebBridgeStatus();
  const resolvedTarget =
    cleanTarget === "gemini_web"
      ? "gemini_web"
      : cleanTarget === "gemini_app"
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
  const fullPrompt = promptParts.join("\n");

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
    source_client: sourceClient,
    prompt: cleanPrompt,
    full_prompt: fullPrompt,
    target_requested: cleanTarget,
    target: resolvedTarget,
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
  { result_markdown = "", status = "completed", source = "manual", error = "" } = {},
) {
  const job = loadJobSync(jobId);
  if (!job) {
    return { ok: false, error: `Research job not found: ${jobId}` };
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
    sendResearchNotification("Gemini 反向调研已完成", `${job.title}（宿主 Agent 可直接回收结果）`);
  }

  saveJobSync(job);
  toolEvents.emit("research_job_updated", sanitizeJobForList(job));
  return { ok: true, job: sanitizeJobForList(job) };
}

export function listResearchJobs({ limit = 20 } = {}) {
  const dir = getResearchDir();
  if (!fs.existsSync(dir)) {
    return { ok: true, jobs: [], web_bridge: getWebBridgeStatus() };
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
  };
}

/**
 * Called by the Chrome MV3 Gemini Web Bridge extension on its poll loop.
 * Claims the oldest queued_for_web job atomically and returns full_prompt + attachments.
 */
export function pollNextWebBridgeJob({ tab_url = "", extension_version = "" } = {}) {
  const bridge = recordWebBridgeHeartbeat({ tab_url, extension_version });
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
  saveJobSync(next);
  toolEvents.emit("research_job_updated", sanitizeJobForList(next));

  return {
    ok: true,
    job: {
      id: next.id,
      title: next.title,
      full_prompt: next.full_prompt,
      attachments: Array.isArray(next.attachments) ? next.attachments : [],
    },
    web_bridge: bridge,
  };
}
