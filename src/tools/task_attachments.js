// Universal original-image staging & verbatim user-prompt composition.
// Shared across all MCP task dispatch tools:
// - start_desktop_task (CDP native file-input / paste / path fallback)
// - start_antigravity_task (agy CLI)
// - dispatch_local_agent (all Top-20+ mainstream CLI & Desktop agents)
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { homeDir } from "../platform.js";

const DEFAULT_MAX_IMAGES = 6;
const DEFAULT_MAX_BYTES = 12 * 1024 * 1024; // 12 MB per image

const EXT_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".svg": "image/svg+xml",
};

const MIME_TO_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/svg+xml": ".svg",
};

export const TASK_IMAGE_ITEM_SCHEMA = z.union([
  z.string().min(1).describe("Local absolute or ~/ image file path"),
  z.object({
    path: z.string().min(1).optional().describe("Local image file path"),
    base64: z.string().min(1).optional().describe("Base64-encoded image bytes or data:image/...;base64,... URL"),
    mime_type: z.string().optional().describe("Optional MIME type, e.g. image/png, image/jpeg, image/webp"),
    filename: z.string().optional().describe("Optional display filename, e.g. screenshot-1.png"),
  }),
]);

export const TASK_IMAGES_SCHEMA = z
  .array(TASK_IMAGE_ITEM_SCHEMA)
  .max(DEFAULT_MAX_IMAGES)
  .optional()
  .describe(
    "Optional original images/screenshots (up to 6) to attach faithfully: each item may be a local file path or { base64, mime_type?, filename? }. Desktop CDP injects them natively into the composer; CLIs use native image flags when supported and otherwise receive staged absolute paths.",
  );

export const USER_VERBATIM_SCHEMA = z
  .string()
  .optional()
  .describe(
    "Verbatim original user message/quote. Prefer passing ONLY `user_verbatim` (+ optional `images`) with `prompt` omitted for zero-summary direct forwarding — NO `[用户原话]` header and NO host paraphrase are added. Fixed safety constraints (workspace, uncommitted edits, no commit/push/tag/release/version bump, no MCP App restart) are injected automatically by the server for start_desktop_task / start_antigravity_task.",
  );

function sanitizeFilename(name, fallbackExt = ".png", idx = 1) {
  const base = path.basename(String(name || "").trim()).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!base) return `image-${String(idx).padStart(2, "0")}${fallbackExt}`;
  const ext = path.extname(base).toLowerCase();
  if (ext && EXT_TO_MIME[ext]) return base;
  return `${base}${fallbackExt}`;
}

function expandHomePath(p) {
  const s = String(p || "").trim();
  if (s === "~") return homeDir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(homeDir(), s.slice(2));
  }
  return s;
}

function parseDataUrlOrBase64(raw, explicitMime = "") {
  const trimmed = String(raw || "").trim();
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (m) {
    return { mime: m[1].toLowerCase(), b64: m[2].replace(/\s+/g, "") };
  }
  const mime = String(explicitMime || "image/png").trim().toLowerCase();
  return { mime: MIME_TO_EXT[mime] ? mime : "image/png", b64: trimmed.replace(/\s+/g, "") };
}

export function defaultAttachmentsDir(taskId = null) {
  const id = taskId || `att-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  return path.join(homeDir(), ".gemini", "mac-mcp-run", "task-attachments", id);
}

/**
 * Validate and stage all image inputs (local path or base64) into a stable
 * task-scoped directory so both Desktop CDP (DOM.setFileInputFiles) and CLI
 * agents can read them reliably.
 */
export async function stageTaskImages(
  images,
  { taskDir = null, taskId = null, maxImages = DEFAULT_MAX_IMAGES, maxBytes = DEFAULT_MAX_BYTES } = {},
) {
  if (!Array.isArray(images) || images.length === 0) {
    return { files: [], dir: null };
  }
  if (images.length > maxImages) {
    throw new Error(`Too many images (${images.length}); maximum is ${maxImages}.`);
  }

  const outDir = taskDir ? path.join(taskDir, "attachments") : defaultAttachmentsDir(taskId);
  await fsp.mkdir(outDir, { recursive: true });

  const staged = [];
  const usedNames = new Set();
  const uniqueName = (candidate) => {
    let name = candidate;
    let n = 2;
    const ext = path.extname(candidate);
    const stem = candidate.slice(0, candidate.length - ext.length);
    while (usedNames.has(name.toLowerCase())) {
      name = `${stem}-${n}${ext}`;
      n += 1;
    }
    usedNames.add(name.toLowerCase());
    return name;
  };

  for (let i = 0; i < images.length; i += 1) {
    const item = images[i];
    const idx = i + 1;
    const rawPath = typeof item === "string" ? item : item?.path;
    const rawB64 = typeof item === "object" && item ? item.base64 : null;

    if (rawPath) {
      const absSrc = path.resolve(expandHomePath(rawPath));
      let st;
      try {
        st = await fsp.stat(absSrc);
      } catch {
        throw new Error(`Image file not found: ${absSrc}`);
      }
      if (!st.isFile()) {
        throw new Error(`Image path is not a regular file: ${absSrc}`);
      }
      if (st.size <= 0) {
        throw new Error(`Image file is empty: ${absSrc}`);
      }
      if (st.size > maxBytes) {
        throw new Error(`Image exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)}MB limit: ${absSrc}`);
      }
      const ext = path.extname(absSrc).toLowerCase();
      const mime = EXT_TO_MIME[ext] || String(typeof item === "object" ? item.mime_type || "" : "").toLowerCase();
      if (!EXT_TO_MIME[ext] && !MIME_TO_EXT[mime]) {
        throw new Error(`Unsupported image format (${ext || mime || "unknown"}): ${absSrc}`);
      }
      const fallbackExt = EXT_TO_MIME[ext] ? ext : (MIME_TO_EXT[mime] || ".png");
      const filename = uniqueName(
        sanitizeFilename((typeof item === "object" && item.filename) || path.basename(absSrc), fallbackExt, idx),
      );
      const destPath = path.join(outDir, filename);
      await fsp.copyFile(absSrc, destPath);
      staged.push({
        path: destPath,
        original_path: absSrc,
        filename,
        mime_type: EXT_TO_MIME[ext] || mime || "image/png",
        bytes: st.size,
        source: "file",
      });
    } else if (rawB64) {
      const { mime, b64 } = parseDataUrlOrBase64(rawB64, item.mime_type);
      const ext = MIME_TO_EXT[mime];
      if (!ext) {
        throw new Error(`Unsupported image MIME type: ${mime}`);
      }
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 0) {
        throw new Error(`Image #${idx} base64 payload decoded to 0 bytes.`);
      }
      if (buf.length > maxBytes) {
        throw new Error(`Image #${idx} exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)}MB limit.`);
      }
      const filename = uniqueName(sanitizeFilename(item.filename || "", ext, idx));
      const destPath = path.join(outDir, filename);
      await fsp.writeFile(destPath, buf);
      staged.push({
        path: destPath,
        original_path: null,
        filename,
        mime_type: mime,
        bytes: buf.length,
        source: "base64",
      });
    } else {
      throw new Error(`Image #${idx} must provide either a local path or base64 payload.`);
    }
  }

  return { files: staged, dir: outDir };
}

export function buildFixedConstraintsBlock({ workspaceDir = "", includeConstraints = true } = {}) {
  if (!includeConstraints) return "";
  const ws = String(workspaceDir || "").trim();
  const lines = ["[固定约束]"];
  if (ws) lines.push(`- 工作区：${ws}`);
  lines.push(
    "- 不要回退或覆盖既有未提交改动，只改与本单直接相关的文件；开始和结束看 git status。",
    "- 不要提交、推送、打标、发布或改版本号；改动保留未提交状态供用户复核。",
    "- 不要重启或杀掉正在承载 MCP 的已安装 App；必须重启验证时先停下说明。",
  );
  return lines.join("\n");
}

/**
 * Compose a prompt that preserves the user's exact original words verbatim
 * (with zero `[用户原话]` wrapper), clearly separates optional supplementary
 * host notes under `[补充说明]`, attaches staged image paths when needed, and
 * optionally appends the short fixed server-side constraints block.
 */
export function composeTaskPrompt({
  prompt = "",
  userVerbatim = "",
  fallbackImagePaths = [],
  workspaceDir = "",
  includeFixedConstraints = false,
} = {}) {
  const parts = [];
  const verbatim = String(userVerbatim || "").trim();
  const mainPrompt = String(prompt || "").trim();

  if (verbatim && !mainPrompt) {
    // Direct verbatim pass-through (no `[用户原话]` header, zero summary tokens)
    parts.push(verbatim);
  } else if (verbatim && mainPrompt) {
    if (mainPrompt.includes(verbatim)) {
      parts.push(mainPrompt);
    } else {
      parts.push(verbatim);
      parts.push(`[补充说明]\n${mainPrompt}`);
    }
  } else if (mainPrompt) {
    parts.push(mainPrompt);
  }
  if (Array.isArray(fallbackImagePaths) && fallbackImagePaths.length > 0) {
    const lines = fallbackImagePaths.map((p) => `- ${p}`).join("\n");
    parts.push(`[附件原图（本机绝对路径，请直接读取查看）]\n${lines}`);
  }
  if (includeFixedConstraints) {
    const block = buildFixedConstraintsBlock({ workspaceDir, includeConstraints: true });
    if (block) parts.push(block);
  }
  return parts.join("\n\n");
}
