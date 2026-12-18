// Queue file attachments (non-image).
//
// Delivery channel reality: Gemini.app is driven through the native paste
// bridge (clipboard text + images) and the web bridge pastes text/images too.
// Neither channel can upload an arbitrary binary file (PDF/Office/zip/...)
// without native shell changes, so supported queue attachments are:
//   - images (existing queue-images path, pasted as real images), and
//   - text-like files (docs / code / data), inlined into the outgoing
//     message as a fenced "### File: `name`" section at send time.
// Anything else is rejected up front with a clear message instead of being
// silently dropped at send time.

export const MAX_QUEUE_FILE_ATTACHMENTS = 5;
export const MAX_QUEUE_FILE_BYTES = 512 * 1024;
export const MAX_QUEUE_FILES_TOTAL_BYTES = 1536 * 1024;

export const QUEUE_FILE_EXTENSIONS = new Set([
  "txt", "text", "md", "markdown", "mdx", "rst", "org",
  "json", "jsonl", "ndjson", "csv", "tsv", "log", "xml", "yaml", "yml",
  "toml", "ini", "cfg", "conf", "properties",
  "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "svelte",
  "py", "rb", "php", "java", "kt", "kts", "swift", "go", "rs",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "m", "mm",
  "sh", "bash", "zsh", "fish", "ps1", "bat",
  "html", "htm", "css", "scss", "less", "sql", "graphql", "gql", "proto",
  "r", "lua", "pl", "scala", "hs", "ex", "exs", "erl", "clj", "dart",
  "diff", "patch", "gitignore", "dockerignore", "editorconfig",
]);

const QUEUE_FILE_BASENAMES = new Set([
  "dockerfile", "makefile", "readme", "license", "licence", "changelog",
  ".gitignore", ".dockerignore", ".editorconfig",
]);

export function queueAttachmentExtension(name = "") {
  const base = String(name || "").split(/[\\/]/).pop() || "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSupportedQueueFileName(name = "") {
  const base = (String(name || "").split(/[\\/]/).pop() || "").trim();
  if (!base) return false;
  if (QUEUE_FILE_BASENAMES.has(base.toLowerCase())) return true;
  return QUEUE_FILE_EXTENSIONS.has(queueAttachmentExtension(base));
}

export function sanitizeQueueAttachmentName(name = "", fallback = "attachment.txt") {
  const base = (String(name || "").split(/[\\/]/).pop() || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 120);
  return base || fallback;
}

function decodeAttachmentBuffer(entry) {
  if (entry && typeof entry.text === "string") return Buffer.from(entry.text, "utf8");
  const b64 = String(entry?.base64 || "").trim();
  if (!b64) return Buffer.alloc(0);
  return Buffer.from(b64, "base64");
}

/**
 * Validate + normalize incoming attachments [{ name, base64 | text }].
 * Throws Error with a user-facing (Chinese) message on any violation so the
 * API layer can surface it verbatim; nothing is partially accepted.
 * Returns [{ name, ext, size, buffer, text }].
 */
export function normalizeQueueFileAttachments(input, { existingCount = 0, existingBytes = 0 } = {}) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) return [];
  if (existingCount + list.length > MAX_QUEUE_FILE_ATTACHMENTS) {
    throw new Error(`单条消息最多附带 ${MAX_QUEUE_FILE_ATTACHMENTS} 个文件附件`);
  }
  const out = [];
  let total = existingBytes;
  for (const entry of list) {
    const name = sanitizeQueueAttachmentName(entry?.name);
    if (!isSupportedQueueFileName(name)) {
      throw new Error(
        `暂不支持附件「${name}」：Gemini 通道只能传图片与文本类文件（txt/md/json/csv/代码等），` +
        `PDF/Office/压缩包等二进制文件请先转成文本、截图，或在 Gemini 里手动上传`,
      );
    }
    const buffer = decodeAttachmentBuffer(entry);
    if (!buffer.length) throw new Error(`附件「${name}」为空或读取失败`);
    if (buffer.length > MAX_QUEUE_FILE_BYTES) {
      throw new Error(`附件「${name}」超过 ${Math.round(MAX_QUEUE_FILE_BYTES / 1024)} KB 上限（当前 ${Math.ceil(buffer.length / 1024)} KB）`);
    }
    total += buffer.length;
    if (total > MAX_QUEUE_FILES_TOTAL_BYTES) {
      throw new Error(`文件附件总大小超过 ${Math.round(MAX_QUEUE_FILES_TOTAL_BYTES / 1024)} KB 上限`);
    }
    if (buffer.includes(0)) {
      throw new Error(`附件「${name}」看起来是二进制文件，暂不支持随队列发送`);
    }
    const text = buffer.toString("utf8");
    // Reject content that is not valid UTF-8 (replacement chars everywhere).
    const replacements = (text.match(/\uFFFD/g) || []).length;
    if (replacements > Math.max(4, text.length / 50)) {
      throw new Error(`附件「${name}」不是 UTF-8 文本，暂不支持随队列发送`);
    }
    out.push({ name, ext: queueAttachmentExtension(name), size: buffer.length, buffer, text });
  }
  return out;
}

/** Render one attachment as the fenced section appended to the message. */
export function buildQueueAttachmentSection(name, text) {
  const body = String(text || "").replace(/\r\n/g, "\n");
  let fence = "```";
  while (body.includes(fence)) fence += "`";
  const lang = queueAttachmentExtension(name);
  return `### File: \`${sanitizeQueueAttachmentName(name)}\`\n${fence}${lang}\n${body}${body.endsWith("\n") ? "" : "\n"}${fence}`;
}

/** Append attachment sections to the outgoing message text. */
export function appendQueueAttachmentSections(content, sections = []) {
  const clean = String(content || "").trim();
  const parts = (Array.isArray(sections) ? sections : []).filter(Boolean);
  if (!parts.length) return clean;
  return [clean, ...parts].filter(Boolean).join("\n\n");
}
