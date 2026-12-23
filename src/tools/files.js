import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { homeDir, resolveGit } from "../platform.js";
import { promisify } from "node:util";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";
import { createFileSnapshot, listFileSnapshots, rollbackFileSnapshot } from "../snapshot.js";
import { toolEvents } from "../audit.js";
import { getEffectiveWorkspaceDir } from "./workspace.js";
import { generateRepoMap } from "../repo_map.js";
import {
  escapeRegExp,
  getDistilledLogsDir,
  matchEdit,
  rankSymbolMatches,
  runVerifyCommand,
  truncateSymbolLine,
} from "../harness.js";
import { allocateWaterFillBudgets } from "./pipeline.js";

const editReceiptLedger = new Map(); // key -> { ts, summary }
const EDIT_RECEIPT_TTL_MS = 60_000;

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

const execFileAsync = promisify(execFile);

function findRipgrepBinary() {
  const winCandidates = process.platform === "win32"
    ? [
        path.join(homeDir(), ".cargo", "bin", "rg.exe"),
        path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "rg.exe"),
        "rg.exe",
      ]
    : ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"];
  for (const cand of [process.env.MAC_MCP_RG_BIN, ...winCandidates].filter(Boolean)) {
    if (cand === "rg.exe") return cand; // rely on PATH lookup at exec time
    try {
      fsSync.accessSync(cand, fsSync.constants.X_OK);
      return cand;
    } catch {
      // try next
    }
  }
  return null;
}

function globToRegExp(glob) {
  const escaped = String(glob || "*")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

async function walkFilesForSearch(rootDir, { maxFiles = 4000, maxDepth = 8 } = {}) {
  const results = [];
  async function walk(dir, depth) {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (TREE_IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && !isNoisyAssetPath(full)) results.push(full);
    }
  }
  await walk(rootDir, 0);
  return results;
}

/**
 * Pure-Node search fallback for platforms without grep/find (Windows)
 * or when ripgrep/git-grep are unavailable.
 */
async function nodeSearchFallback(fullDir, { name_pattern, content_query, max_results }) {
  const nameRe = name_pattern ? globToRegExp(name_pattern) : null;
  const files = (await walkFilesForSearch(fullDir)).filter(
    (file) => !nameRe || nameRe.test(path.basename(file)),
  );
  if (!content_query) {
    const shown = files.slice(0, max_results);
    const extra = files.length > max_results ? `\n... (${files.length - max_results} more files)` : "";
    return shown.join("\n") + extra || "No matching files found.";
  }
  let contentRe;
  try {
    contentRe = new RegExp(content_query, "i");
  } catch {
    contentRe = new RegExp(String(content_query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const matches = [];
  for (const file of files) {
    if (matches.length >= max_results) break;
    let text;
    try {
      const st = await fs.stat(file);
      if (st.size > 2 * 1024 * 1024) continue;
      text = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && matches.length < max_results; i += 1) {
      if (contentRe.test(lines[i])) matches.push(`${file}:${i + 1}:${lines[i].slice(0, 300)}`);
    }
  }
  return matches.join("\n") || "No matches found.";
}

const TREE_IGNORED_DIRS = new Set([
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
  ".turbo",
  "target",
  "vendor",
]);

const NOISY_IGNORED_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "composer.lock",
  ".DS_Store",
]);

const NOISY_IGNORED_EXTENSIONS = [
  ".min.js",
  ".min.css",
  ".map",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
];

const SEARCH_EXCLUDED_GLOBS = [
  "!.git/**",
  "!node_modules/**",
  "!dist/**",
  "!build/**",
  "!.next/**",
  "!coverage/**",
  "!target/**",
  "!vendor/**",
  "!*lock*.json",
  "!*lock*.yaml",
  "!*.lock",
  "!*.lockb",
  "!*.min.js",
  "!*.min.css",
  "!*.map",
];

function isNoisyAssetPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  const base = path.basename(normalized);
  if (NOISY_IGNORED_FILES.has(base)) return true;
  const lower = base.toLowerCase();
  return NOISY_IGNORED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function extractPatchTouchedFiles(patchText) {
  const files = new Set();
  for (const line of String(patchText || "").split("\n")) {
    const m1 = line.match(/^\+\+\+\s+(?:b\/)?(.+?)(?:\t.*)?$/);
    if (m1 && m1[1] && m1[1].trim() !== "/dev/null") {
      files.add(m1[1].trim().replace(/^"|"$/g, ""));
    }
    const m2 = line.match(/^---\s+(?:a\/)?(.+?)(?:\t.*)?$/);
    if (m2 && m2[1] && m2[1].trim() !== "/dev/null") {
      files.add(m2[1].trim().replace(/^"|"$/g, ""));
    }
  }
  return [...files];
}

function buildIndentedTree(relPaths, { maxDepth = 4, maxEntries = 300 } = {}) {
  const root = new Map();
  for (const rel of relPaths) {
    const segs = rel.split("/").filter(Boolean);
    if (!segs.length) continue;
    let node = root;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const isLast = i === segs.length - 1;
      if (i >= maxDepth - 1 && !isLast) {
        if (!node.has(seg)) node.set(seg, new Map([["...", null]]));
        break;
      }
      if (!node.has(seg)) node.set(seg, isLast ? null : new Map());
      const next = node.get(seg);
      if (next instanceof Map) node = next;
    }
  }

  const lines = [];
  let truncated = false;
  function render(map, prefix) {
    const entries = [...map.entries()].sort((a, b) => {
      const aDir = a[1] instanceof Map;
      const bDir = b[1] instanceof Map;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a[0].localeCompare(b[0]);
    });
    for (let i = 0; i < entries.length; i += 1) {
      if (lines.length >= maxEntries) {
        truncated = true;
        return;
      }
      const [name, child] = entries[i];
      const isLast = i === entries.length - 1;
      const branch = isLast ? "└── " : "├── ";
      if (child instanceof Map) {
        lines.push(`${prefix}${branch}${name}/`);
        render(child, prefix + (isLast ? "    " : "│   "));
      } else {
        lines.push(`${prefix}${branch}${name}`);
      }
    }
  }
  render(root, "");
  return { lines, truncated };
}

function extractOutlineSymbols(content, filePath, maxSymbols = 150) {
  const ext = path.extname(filePath).toLowerCase();
  const lines = String(content || "").split("\n");
  const out = [];

  const isMd = ext === ".md" || ext === ".mdx";
  const isPy = ext === ".py";
  const isSwift = ext === ".swift";
  const isGo = ext === ".go";
  const isRust = ext === ".rs";

  const patterns = isMd
    ? [/^(#{1,4}\s+.+)$/]
    : isPy
      ? [/^\s*(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)/, /^\s*class\s+[A-Za-z_]\w*/]
      : isSwift
        ? [
            /^\s*(?:public|private|internal|fileprivate|open|final|@objc\s+)*(?:class|struct|enum|protocol|extension)\s+[A-Za-z_]\w*/,
            /^\s*(?:public|private|internal|fileprivate|open|override|static|class|@objc\s+)*func\s+[A-Za-z_]\w*\s*\([^)]*\)/,
          ]
        : isGo
          ? [/^func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\([^)]*\)/, /^type\s+[A-Za-z_]\w+\s+(?:struct|interface)\b/]
          : isRust
            ? [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*/, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|impl)\s+[A-Za-z_]\w*/]
            : [
                /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)/,
                /^\s*(?:export\s+(?:default\s+)?)?class\s+[A-Za-z_$][\w$]*/,
                /^\s*export\s+(?:const|let|var|type|interface|enum)\s+[A-Za-z_$][\w$]*/,
                /^\s*(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/,
                /^\s*server\.(?:tool|registerTool)\(\s*["'][^"']+["']/,
              ];

  for (let i = 0; i < lines.length && out.length < maxSymbols; i += 1) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    for (const re of patterns) {
      if (re.test(raw)) {
        const snippet = raw.trim().replace(/\s+/g, " ");
        out.push(`L${i + 1}: ${snippet.length > 110 ? `${snippet.slice(0, 110)}…` : snippet}`);
        break;
      }
    }
  }
  return out;
}


const SYMBOL_MATCH_CAP = 2000;

/**
 * Collect whole-word symbol matches via the ripgrep channel (same binary
 * lookup as search_files, --json so file/line/text parse unambiguously).
 * Returns null when ripgrep is unavailable/fails so the caller can fall
 * back to the pure-Node walker.
 */
async function collectSymbolMatchesRg(fullDir, symbol) {
  const rgBin = findRipgrepBinary();
  if (!rgBin) return null;
  const pattern = `\\b${escapeRegExp(symbol)}\\b`;
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      rgBin,
      ["--json", "--color=never", "--max-count", "50", "--", pattern, fullDir],
      { timeout: 20_000, maxBuffer: 16 * 1024 * 1024 },
    ));
  } catch (err) {
    if (err.code === 1) return { matches: [], capped: false };
    if (err.stdout) stdout = err.stdout;
    else return null;
  }
  const matches = [];
  let capped = false;
  for (const line of String(stdout || "").split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type !== "match") continue;
    const file = event.data?.path?.text;
    const lineNo = event.data?.line_number;
    const text = String(event.data?.lines?.text || "").replace(/\r?\n$/, "");
    if (!file || !lineNo) continue;
    if (matches.length >= SYMBOL_MATCH_CAP) {
      capped = true;
      break;
    }
    matches.push({ file, line: lineNo, text });
  }
  return { matches, capped };
}

/** Pure-Node fallback (no ripgrep): walk + whole-word regex per line. */
async function collectSymbolMatchesNode(fullDir, symbol) {
  const re = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
  const files = await walkFilesForSearch(fullDir);
  const matches = [];
  let capped = false;
  for (const file of files) {
    if (capped) break;
    let text;
    try {
      const st = await fs.stat(file);
      if (st.size > 2 * 1024 * 1024) continue;
      text = await fs.readFile(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split(/\r?\n/);
    let perFile = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (!re.test(lines[i])) continue;
      if (matches.length >= SYMBOL_MATCH_CAP) {
        capped = true;
        break;
      }
      matches.push({ file, line: i + 1, text: lines[i] });
      perFile += 1;
      if (perFile >= 50) break;
    }
  }
  return { matches, capped };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const DEFAULT_READ_FILE_MAX_CHARS = 8_000;
const RANGE_READ_FILE_MAX_CHARS = 16_000;
const DEFAULT_BATCH_READ_MAX_CHARS = 10_000;
const MAX_BATCH_READ_MAX_CHARS = 20_000;
const BATCH_PER_FILE_UNRANGED_MAX_CHARS = 3_000;
const DEFAULT_SEARCH_MAX_RESULTS = 15;
const MAX_SEARCH_LINE_CHARS = 180;
const MAX_SEARCH_TOTAL_CHARS = 8_000;

function resolveRealPathBestEffort(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (true) {
    try {
      const real = fsSync.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isDistilledLogPath(fullPath) {
  const logDir = resolveRealPathBestEffort(getDistilledLogsDir());
  const resolved = resolveRealPathBestEffort(fullPath);
  return resolved === logDir || resolved.startsWith(logDir + path.sep);
}

function clipSearchLine(line) {
  const s = String(line || "");
  if (s.length <= MAX_SEARCH_LINE_CHARS) return s;
  return `${s.slice(0, MAX_SEARCH_LINE_CHARS)}… [line truncated +${s.length - MAX_SEARCH_LINE_CHARS} chars]`;
}

function formatSearchOutput(lines, maxResults, emptyMsg = "No matches found.") {
  if (!lines.length) return emptyMsg;
  const shown = lines.slice(0, maxResults).map(clipSearchLine);
  const extra = lines.length > maxResults ? `\n... (${lines.length - maxResults} more matches; narrow query or raise max_results)` : "";
  return truncateText(shown.join("\n") + extra, MAX_SEARCH_TOTAL_CHARS);
}

export function registerFileTools(server) {
  server.tool(
    "read_file",
    "Read a text file or distilled log (supports start_line/end_line, tail_lines, and line filter with context). Whole-file reads cap at 8k chars (16k ranged); use file_outline/search_files first.",
    {
      path: z.string().describe("File path"),
      start_line: z.number().int().min(1).optional().describe("1-based start line"),
      end_line: z.number().int().min(1).optional().describe("1-based end line"),
      tail_lines: z.number().int().min(1).max(2000).optional().describe("Read last N lines (great for logs)"),
      filter: z.string().min(1).optional().describe("Case-insensitive substring/regex to filter lines (ideal for distilled logs)"),
      context_lines: z.number().int().min(0).max(10).optional().default(2).describe("Context +-lines around filter hits (default 2)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ path: inputPath, start_line, end_line, tail_lines, filter, context_lines = 2 }) => {
      try {
        const fullPath = resolvePath(inputPath);
        if (!isDistilledLogPath(fullPath)) assertPathAllowed(fullPath);

        const content = await fs.readFile(fullPath, "utf8");
        const lines = content.split("\n");
        let start = start_line ? Math.max(1, start_line) : 1;
        let end = end_line ? Math.min(lines.length, end_line) : lines.length;
        if (tail_lines && !start_line && !end_line) {
          start = Math.max(1, lines.length - tail_lines + 1);
          end = lines.length;
        }

        if (start > end && lines.length > 0) {
          return textResult(`No lines in range ${start}-${end} (file has ${lines.length} lines).`);
        }

        if (filter) {
          let re;
          try {
            re = new RegExp(filter, "i");
          } catch {
            re = new RegExp(escapeRegExp(filter), "i");
          }
          const hitIndices = [];
          for (let i = start - 1; i < end; i += 1) {
            if (re.test(lines[i])) hitIndices.push(i);
          }
          if (!hitIndices.length) {
            return textResult(`File: ${fullPath} (lines ${start}-${end} of ${lines.length})\nNo lines matched filter "${filter}".`);
          }
          const keep = new Set();
          const ctx = Math.max(0, Math.min(10, context_lines ?? 2));
          for (const idx of hitIndices) {
            for (let j = Math.max(start - 1, idx - ctx); j <= Math.min(end - 1, idx + ctx); j += 1) {
              keep.add(j);
            }
          }
          const sorted = [...keep].sort((a, b) => a - b);
          const outLines = [];
          let prev = -2;
          for (const idx of sorted) {
            if (prev >= 0 && idx > prev + 1) outLines.push("---");
            outLines.push(`${idx + 1}: ${lines[idx]}`);
            prev = idx;
          }
          const header = `File: ${fullPath} (${hitIndices.length} filter hit(s) in lines ${start}-${end} of ${lines.length})\n\n`;
          const fullOut = header + outLines.join("\n");
          if (fullOut.length <= RANGE_READ_FILE_MAX_CHARS) return textResult(fullOut);
          return textResult(
            `${fullOut.slice(0, RANGE_READ_FILE_MAX_CHARS)}\n\n...[truncated ${fullOut.length - RANGE_READ_FILE_MAX_CHARS} chars; narrow filter or pass start_line/end_line]`,
          );
        }

        const hasExplicitRange = Boolean(start_line || end_line || tail_lines);
        // Token guard: unranged full read on a large (>300 lines) code/doc file returns
        // header + symbol outline so the model gets exact line numbers in ~1.5k chars
        // instead of burning 8k chars on truncated top-of-file boilerplate.
        if (!hasExplicitRange && !filter && lines.length > 300) {
          const symbols = extractOutlineSymbols(content, fullPath, 60);
          if (symbols.length >= 3) {
            const headSlice = lines.slice(0, 30).map((line, i) => `${i + 1}: ${line}`).join("\n");
            return textResult(
              `File: ${fullPath} (${lines.length} lines — large unranged read auto-summarized to save tokens)\n\n` +
              `--- Top 30 lines ---\n${headSlice}\n\n` +
              `--- Outline (${symbols.length} symbols) ---\n${symbols.join("\n")}\n\n` +
              `[Pass start_line/end_line, tail_lines, or filter to read exact code sections.]`,
            );
          }
        }
        const slice = lines.slice(start - 1, end);
        const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n");
        const header = `File: ${fullPath} (lines ${start}-${end} of ${lines.length})\n\n`;
        const cap = hasExplicitRange ? RANGE_READ_FILE_MAX_CHARS : DEFAULT_READ_FILE_MAX_CHARS;
        const fullOut = header + numbered;
        if (fullOut.length <= cap) return textResult(fullOut);
        const omitted = fullOut.length - cap;
        return textResult(
          `${fullOut.slice(0, cap)}\n\n...[truncated ${omitted} chars (${lines.length} lines). Pass start_line/end_line, tail_lines, or filter.]`,
        );
      } catch (err) {
        return textResult(`Error reading file: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "write_file",
    "Create or overwrite a local file (auto-creates parent dirs and snapshot).",
    {
      path: z.string().describe("Target file path"),
      content: z.string().describe("Text content"),
      append: z.boolean().optional().default(false).describe("Append instead of overwrite"),
    },
    WRITE_ANNOTATIONS,
    async ({ path: inputPath, content, append }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        const snap = await createFileSnapshot(fullPath).catch(() => null);
        if (snap) {
          toolEvents.emit("file_snapshot", { path: fullPath, snapshot: snap, tool: "write_file" });
        }
        if (append) {
          await fs.appendFile(fullPath, content, "utf8");
        } else {
          await fs.writeFile(fullPath, content, "utf8");
        }
        const bytes = Buffer.byteLength(content, "utf8");
        return textResult(
          `${append ? "Appended" : "Wrote"} ${bytes} bytes to ${fullPath}`,
        );
      } catch (err) {
        return textResult(`Error writing file: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "edit_file",
    "Atomically edit one or more files in a SINGLE call. Prefer `edits: [{ path?, old_text, new_text, replace_all? }]`; validates all matches before writing and auto-snapshots every touched file.",
    {
      path: z.string().optional().describe("Default file path"),
      old_text: z.string().min(1).optional().describe("Single-edit find text"),
      new_text: z.string().optional().describe("Single-edit replacement"),
      replace_all: z.boolean().optional().default(false).describe("Replace all (single-edit)"),
      edits: z
        .array(
          z.object({
            path: z.string().optional().describe("File path"),
            old_text: z.string().min(1).describe("Exact text to find"),
            new_text: z.string().describe("Replacement text"),
            replace_all: z.boolean().optional().default(false),
          }),
        )
        .min(1)
        .optional()
        .describe("Batch edits across one or more files"),
      verify_cmd: z.string().optional().describe("Optional post-edit verify command"),
      rollback_on_fail: z.boolean().optional().default(false).describe("Restore files if verify_cmd fails"),
      fuzzy_threshold: z.number().min(0.5).max(1).optional().default(0.92),
    },
    WRITE_ANNOTATIONS,
    async ({ path: inputPath, old_text, new_text, replace_all, edits, verify_cmd, rollback_on_fail, fuzzy_threshold }) => {
      try {
        const rawEdits = Array.isArray(edits) && edits.length > 0
          ? edits
          : (old_text !== undefined && new_text !== undefined
            ? [{ path: inputPath, old_text, new_text, replace_all }]
            : []);

        if (rawEdits.length === 0) {
          return textResult("Provide either `edits` array or `path` + `old_text` + `new_text`.", true);
        }

        // Resolve & authorize all target paths first, then check 60s idempotency receipt ledger
        const resolvedEdits = [];
        for (let i = 0; i < rawEdits.length; i += 1) {
          const item = rawEdits[i];
          const targetInput = item.path || inputPath;
          if (!targetInput) {
            return textResult(`Edit #${i + 1}: missing target path.`, true);
          }
          const fullPath = resolvePath(targetInput);
          assertPathAllowed(fullPath);
          resolvedEdits.push({
            fullPath,
            old_text: item.old_text,
            new_text: item.new_text,
            replace_all: Boolean(item.replace_all),
          });
        }

        const nowMs = Date.now();
        for (const [k, rec] of editReceiptLedger.entries()) {
          if (nowMs - rec.ts > EDIT_RECEIPT_TTL_MS) editReceiptLedger.delete(k);
        }
        const receiptKey = sha256Text(JSON.stringify({ resolvedEdits, verify_cmd: verify_cmd || "" }));
        const recentReceipt = editReceiptLedger.get(receiptKey);
        if (recentReceipt && nowMs - recentReceipt.ts <= EDIT_RECEIPT_TTL_MS) {
          let stillMatchesDisk = true;
          for (const [p, expectedHash] of Object.entries(recentReceipt.writtenHashes || {})) {
            const diskText = await fs.readFile(p, "utf8").catch(() => null);
            if (diskText === null || sha256Text(diskText) !== expectedHash) {
              stillMatchesDisk = false;
              break;
            }
          }
          if (stillMatchesDisk) {
            return textResult(`${recentReceipt.summary}\n[Idempotency] Skipped duplicate retry within 60s.`);
          }
          editReceiptLedger.delete(receiptKey);
        }

        // Group edits by resolved absolute path and validate all matches atomically before writing
        const fileBuffers = new Map(); // fullPath -> { original, current, replacements }
        const errors = [];

        for (let i = 0; i < resolvedEdits.length; i += 1) {
          const item = resolvedEdits[i];
          const fullPath = item.fullPath;

          if (!fileBuffers.has(fullPath)) {
            const original = await fs.readFile(fullPath, "utf8");
            fileBuffers.set(fullPath, { original, current: original, replacements: 0 });
          }
          const entry = fileBuffers.get(fullPath);
          const matched = matchEdit(entry.current, item.old_text, item.new_text, {
            replaceAll: item.replace_all,
            fuzzyThreshold: fuzzy_threshold ?? 0.92,
          });
          if (!matched.ok) {
            errors.push(`Edit #${i + 1} (${fullPath}): ${matched.reason}.`);
            continue;
          }
          entry.current = matched.content;
          entry.replacements += matched.count;
          entry.matchNotes = entry.matchNotes || [];
          entry.matchNotes.push(
            `match_mode=${matched.mode} line=${matched.line}${matched.score ? ` score=${matched.score}` : ""}`,
          );
        }

        if (errors.length > 0) {
          return textResult(`Atomic preflight failed (no files modified):\n- ${errors.join("\n- ")}`, true);
        }

        const summaries = [];
        const writtenHashes = new Map();
        for (const [fullPath, entry] of fileBuffers.entries()) {
          const snap = await createFileSnapshot(fullPath).catch(() => null);
          if (snap) {
            toolEvents.emit("file_snapshot", { path: fullPath, snapshot: snap, tool: "edit_file" });
          }
          await fs.writeFile(fullPath, entry.current, "utf8");
          writtenHashes.set(fullPath, sha256Text(entry.current));
          summaries.push(
            `${fullPath} (${entry.replacements} replacement${entry.replacements > 1 ? "s" : ""}; ${(entry.matchNotes || []).join(", ")})`,
          );
        }

        let verifyNote = "";
        if (verify_cmd) {
          let cwd;
          try {
            cwd = getEffectiveWorkspaceDir(undefined);
          } catch {
            cwd = path.dirname([...fileBuffers.keys()][0]);
          }
          const verify = await runVerifyCommand(verify_cmd, { cwd });
          if (!verify.passed && rollback_on_fail) {
            const skippedDrift = [];
            for (const [fullPath, entry] of fileBuffers.entries()) {
              const diskNow = await fs.readFile(fullPath, "utf8").catch(() => null);
              if (diskNow !== null && sha256Text(diskNow) !== writtenHashes.get(fullPath)) {
                skippedDrift.push(fullPath);
                continue;
              }
              await fs.writeFile(fullPath, entry.original, "utf8").catch(() => {});
            }
            const driftNote = skippedDrift.length
              ? ` (skipped ${skippedDrift.length} externally modified file(s): ${skippedDrift.join(", ")})`
              : "";
            return textResult(
              `verify: failed (exit ${verify.exitCode}) — rolled back ${fileBuffers.size - skippedDrift.length} file(s) to pre-edit content${driftNote}.\n${verify.output}`,
              true,
            );
          }
          verifyNote = `\nverify: ${verify.passed ? "passed" : "failed"} (exit ${verify.exitCode})${verify.output ? `\n${verify.output}` : ""}`;
          if (!verify.passed) {
            return textResult(
              `Atomically updated ${summaries.length} file(s) but verification failed:\n- ${summaries.join("\n- ")}${verifyNote}`,
              true,
            );
          }
        }

        const okSummary = summaries.length === 1
          ? `Updated ${summaries[0]}.${verifyNote}`
          : `Atomically updated ${summaries.length} files (${rawEdits.length} edits):\n- ${summaries.join("\n- ")}${verifyNote}`;
        editReceiptLedger.set(receiptKey, {
          ts: Date.now(),
          summary: okSummary,
          writtenHashes: Object.fromEntries(writtenHashes),
        });
        return textResult(okSummary);
      } catch (err) {
        return textResult(`Error editing file: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "search_files",
    "Search files by filename glob or text/regex content (30 hits, 8k cap; auto-excludes lock/minified/build files).",
    {
      directory: z.string().describe("Root directory"),
      name_pattern: z.string().optional().describe("Filename glob (e.g. '*.ts')"),
      content_query: z.string().optional().describe("Content text or regex"),
      max_results: z.number().int().min(1).max(200).optional().default(DEFAULT_SEARCH_MAX_RESULTS),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ directory, name_pattern, content_query, max_results }) => {
      try {
        const fullDir = resolvePath(directory);
        assertPathAllowed(fullDir);

        if (!name_pattern && !content_query) {
          return textResult("Provide at least one of name_pattern or content_query.", true);
        }

        if (content_query) {
          const rgBin = findRipgrepBinary();
          if (rgBin) {
            const rgArgs = ["--no-heading", "--line-number", "--color=never", "--max-count", "30"];
            for (const g of SEARCH_EXCLUDED_GLOBS) rgArgs.push("--glob", g);
            if (name_pattern) rgArgs.push("--glob", name_pattern);
            rgArgs.push("--", content_query, fullDir);
            try {
              const { stdout } = await execFileAsync(rgBin, rgArgs, {
                timeout: 20_000,
                maxBuffer: 4 * 1024 * 1024,
              });
              const lines = stdout.trim().split("\n").filter(Boolean);
              return textResult(formatSearchOutput(lines, max_results));
            } catch (err) {
              if (err.code === 1) return textResult("No matches found.");
              // fall through to git grep / grep
            }
          }

          // Prefer `git grep` in Git repositories so .gitignore is automatically respected
          if (fsSync.existsSync(path.join(fullDir, ".git"))) {
            const gitArgs = ["-C", fullDir, "grep", "-nI", "-E", content_query];
            if (name_pattern) gitArgs.push("--", name_pattern);
            try {
              const { stdout } = await execFileAsync(resolveGit(), gitArgs, {
                timeout: 20_000,
                maxBuffer: 4 * 1024 * 1024,
              });
              const lines = stdout.trim().split("\n").filter(Boolean);
              return textResult(formatSearchOutput(lines, max_results));
            } catch (err) {
              if (err.code === 1) return textResult("No matches found.");
              // fall through to /usr/bin/grep
            }
          }

          if (process.platform === "win32") {
            const raw = await nodeSearchFallback(fullDir, { name_pattern, content_query, max_results });
            return textResult(formatSearchOutput(raw.split("\n").filter(Boolean), max_results));
          }
          const args = [
            "-rnI",
            "--exclude-dir=.git",
            "--exclude-dir=node_modules",
            "--exclude-dir=.next",
            "--exclude-dir=dist",
          ];
          if (name_pattern) {
            args.push(`--include=${name_pattern}`);
          }
          args.push("-E", content_query, fullDir);

          try {
            const { stdout } = await execFileAsync("/usr/bin/grep", args, {
              timeout: 20_000,
              maxBuffer: 4 * 1024 * 1024,
            });
            const lines = stdout.trim().split("\n").filter(Boolean);
            return textResult(formatSearchOutput(lines, max_results));
          } catch (err) {
            if (err.code === 1) {
              return textResult("No matches found.");
            }
            if (err.code === "ENOENT") {
              const raw = await nodeSearchFallback(fullDir, { name_pattern, content_query, max_results });
              return textResult(formatSearchOutput(raw.split("\n").filter(Boolean), max_results));
            }
            throw err;
          }
        } else {
          const rgBin = findRipgrepBinary();
          if (rgBin) {
            try {
              const { stdout } = await execFileAsync(rgBin, ["--files", "--glob", name_pattern, fullDir], {
                timeout: 20_000,
                maxBuffer: 4 * 1024 * 1024,
              });
              const lines = stdout.trim().split("\n").filter(Boolean);
              const shown = lines.slice(0, max_results);
              const extra = lines.length > max_results ? `\n... (${lines.length - max_results} more files)` : "";
              return textResult(truncateText(shown.join("\n") + extra || "No matching files found."));
            } catch (err) {
              if (err.code === 1) return textResult("No matching files found.");
            }
          }

          if (process.platform === "win32") {
            return textResult(truncateText(await nodeSearchFallback(fullDir, { name_pattern, max_results })));
          }
          const args = [
            fullDir,
            "-maxdepth",
            "8",
            "(",
            "-name",
            ".git",
            "-o",
            "-name",
            "node_modules",
            "-o",
            "-name",
            "dist",
            "-o",
            "-name",
            ".next",
            ")",
            "-prune",
            "-o",
            "-iname",
            name_pattern,
            "-print",
          ];
          const { stdout } = await execFileAsync("/usr/bin/find", args, {
            timeout: 20_000,
            maxBuffer: 4 * 1024 * 1024,
          });
          const lines = stdout.trim().split("\n").filter(Boolean);
          const shown = lines.slice(0, max_results);
          const extra = lines.length > max_results ? `\n... (${lines.length - max_results} more files)` : "";
          return textResult(truncateText(shown.join("\n") + extra || "No matching files found."));
        }
      } catch (err) {
        return textResult(`Error searching files: ${err.message}`, true);
      }
    },
  );


  server.tool(
    "find_symbol_refs",
    "Find whole-word symbol definitions & usages with +-2 lines context (definitions first).",
    {
      symbol: z.string().min(1).describe("Identifier name"),
      directory: z.string().optional().describe("Root dir (default active workspace)"),
      max_results: z.number().int().min(1).max(200).optional(),
      maxResults: z.number().int().min(1).max(200).optional(),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ symbol, directory, max_results, maxResults }) => {
      try {
        const name = String(symbol || "").trim();
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
          return textResult(
            `Invalid symbol "${symbol}": expected a plain identifier (letters, digits, _ and $).`,
            true,
          );
        }
        const fullDir = directory ? resolvePath(directory) : getEffectiveWorkspaceDir(undefined);
        assertPathAllowed(fullDir);
        const limit = max_results ?? maxResults ?? 30;

        const collected =
          (await collectSymbolMatchesRg(fullDir, name)) ||
          (await collectSymbolMatchesNode(fullDir, name));
        const ranked = rankSymbolMatches(collected.matches, name);
        const shown = ranked.slice(0, limit);

        // Attach +-2 lines of context, reading each shown file once.
        const fileLines = new Map();
        const results = [];
        for (const match of shown) {
          if (!fileLines.has(match.file)) {
            const content = await fs.readFile(match.file, "utf8").catch(() => "");
            fileLines.set(match.file, content.split(/\r?\n/));
          }
          const lines = fileLines.get(match.file);
          const context = [];
          for (let ln = Math.max(1, match.line - 2); ln <= Math.min(lines.length, match.line + 2); ln += 1) {
            context.push({
              line: ln,
              text: truncateSymbolLine(lines[ln - 1] ?? ""),
              is_match: ln === match.line,
            });
          }
          results.push({
            file: match.file,
            line: match.line,
            kind: match.kind,
            text: truncateSymbolLine(match.text),
            context,
          });
        }

        return textResult(
          JSON.stringify(
            {
              ok: true,
              symbol: name,
              directory: fullDir,
              total: ranked.length,
              returned: results.length,
              truncated: collected.capped || ranked.length > results.length,
              definitions: ranked.filter((m) => m.kind === "definition").length,
              results,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error finding symbol refs: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "rollback_file",
    "Restore a file from its automatic snapshot, or pass list_only=true to inspect available snapshots.",
    {
      path: z.string().describe("Target file path"),
      snapshot_id: z.string().optional().describe("Snapshot ID (default latest)"),
      list_only: z.boolean().optional().default(false).describe("Only list snapshots without restoring"),
    },
    WRITE_ANNOTATIONS,
    async ({ path: inputPath, snapshot_id, list_only = false }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

        if (list_only) {
          const snapshots = await listFileSnapshots(fullPath);
          return textResult(
            JSON.stringify({
              path: fullPath,
              count: snapshots.length,
              snapshots: snapshots.map((s) => ({ id: s.id, createdAt: s.createdAt, size: s.size })),
            }),
          );
        }

        const restored = await rollbackFileSnapshot(fullPath, snapshot_id || null);
        return textResult(
          `Rolled back ${fullPath} to snapshot ${restored.id} (created at ${restored.createdAt}).`,
        );
      } catch (err) {
        return textResult(`Error rolling back file: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "list_file_snapshots",
    "List available automatic snapshots for a file (newest first).",
    {
      path: z.string().describe("Target file path"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ path: inputPath }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

        const snapshots = await listFileSnapshots(fullPath);
        return textResult(
          JSON.stringify({
            path: fullPath,
            count: snapshots.length,
            snapshots: snapshots.map((s) => ({
              id: s.id,
              createdAt: s.createdAt,
              size: s.size,
            })),
          }),
        );
      } catch (err) {
        return textResult(`Error listing file snapshots: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "batch_read_files",
    "Read up to 20 files in one call (pass start_line/end_line on large files; default 10k, max 20k chars).",
    {
      files: z
        .array(
          z.object({
            path: z.string().min(1),
            start_line: z.number().int().min(1).optional(),
            end_line: z.number().int().min(1).optional(),
          }),
        )
        .min(1)
        .max(20),
      max_total_chars: z
        .number()
        .int()
        .min(2000)
        .max(MAX_BATCH_READ_MAX_CHARS)
        .optional()
        .default(DEFAULT_BATCH_READ_MAX_CHARS),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ files, max_total_chars }) => {
      const effectiveMaxTotal = Math.min(max_total_chars ?? DEFAULT_BATCH_READ_MAX_CHARS, MAX_BATCH_READ_MAX_CHARS);
      const rawEntries = [];
      const seenRanges = new Set();
      for (const item of files) {
        try {
          const fullPath = resolvePath(item.path);
          assertPathAllowed(fullPath);

          const rangeKey = `${fullPath}:${item.start_line || ""}:${item.end_line || ""}`;
          if (seenRanges.has(rangeKey)) continue;
          seenRanges.add(rangeKey);

          if (!item.start_line && !item.end_line && isNoisyAssetPath(fullPath)) {
            rawEntries.push({
              body: `=== File: ${fullPath} ===\n[SKIPPED] Noisy/lock/minified asset skipped to save tokens. Pass explicit start_line/end_line or use read_file if needed.`,
              ranged: true,
            });
            continue;
          }

          const content = await fs.readFile(fullPath, "utf8");
          const lines = content.split("\n");
          const hasRange = Boolean(item.start_line || item.end_line);
          // Token guard: large (>260 lines) unranged files in a batch return header +
          // outline instead of eating the whole 10k char budget and starving sibling files.
          if (!hasRange && lines.length > 260) {
            const symbols = extractOutlineSymbols(content, fullPath, 45);
            if (symbols.length >= 3) {
              const head = lines.slice(0, 20).map((line, i) => `${i + 1}: ${line}`).join("\n");
              rawEntries.push({
                body:
                  `=== File: ${fullPath} (${lines.length} lines — outline-first to save tokens) ===\n` +
                  `${head}\n--- Outline (${symbols.length} symbols) ---\n${symbols.join("\n")}\n` +
                  `[Pass start_line/end_line to read target sections.]`,
                ranged: false,
              });
              continue;
            }
          }

          const start = item.start_line ? Math.max(1, item.start_line) : 1;
          const end = item.end_line ? Math.min(lines.length, item.end_line) : lines.length;

          if (start > end && lines.length > 0) {
            rawEntries.push({
              body: `=== File: ${fullPath} ===\n(No lines in range ${start}-${end}; file has ${lines.length} lines)`,
              ranged: true,
            });
            continue;
          }

          const slice = lines.slice(start - 1, end);
          const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n");
          rawEntries.push({
            body: `=== File: ${fullPath} (lines ${start}-${end} of ${lines.length}) ===\n${numbered}`,
            ranged: hasRange,
          });
        } catch (err) {
          rawEntries.push({
            body: `=== File: ${item.path} ===\n[ERROR] ${err.message}`,
            ranged: true,
          });
        }
      }
      // Max-min water-filling char budget: short files donate surplus to larger files
      const sepOverhead = Math.max(0, (rawEntries.length - 1) * 2);
      const budgets = allocateWaterFillBudgets(
        rawEntries.map((e) => e.body.length),
        Math.max(1000, effectiveMaxTotal - sepOverhead),
        effectiveMaxTotal,
      );
      const sections = rawEntries.map((entry, idx) => {
        const cap = Math.max(200, budgets[idx] ?? effectiveMaxTotal);
        if (entry.body.length <= cap) return entry.body;
        let cut = cap;
        const lastNl = entry.body.lastIndexOf("\n", cap);
        if (lastNl > cap * 0.7) cut = lastNl;
        return `${entry.body.slice(0, cut)}\n...[truncated +${entry.body.length - cut} chars; pass start_line/end_line for targeted lines]`;
      });
      return textResult(sections.join("\n\n"));
    },
  );

  server.tool(
    "project_tree",
    "Return a concise .gitignore-aware directory tree in one call.",
    {
      directory: z.string().optional().describe("Project dir (default active workspace)"),
      max_depth: z.number().int().min(1).max(8).optional().default(4),
      max_entries: z.number().int().min(20).max(1000).optional().default(300),
      include_hidden: z.boolean().optional().default(false),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ directory, max_depth, max_entries, include_hidden }) => {
      try {
        const fullDir = getEffectiveWorkspaceDir(directory);
        let relFiles = [];
        let source = "walk";

        if (fsSync.existsSync(path.join(fullDir, ".git"))) {
          try {
            const { stdout } = await execFileAsync(
              resolveGit(),
              ["-C", fullDir, "ls-files", "--cached", "--others", "--exclude-standard"],
              { timeout: 15_000, maxBuffer: 6 * 1024 * 1024 },
            );
            relFiles = stdout.split("\n").map((s) => s.trim()).filter(Boolean);
            source = "git(.gitignore-aware)";
          } catch {
            // fall through to manual walk
          }
        }

        if (source === "walk") {
          async function walk(dir, depth) {
            if (depth > max_depth || relFiles.length >= max_entries * 4) return;
            const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const ent of entries) {
              if (!include_hidden && ent.name.startsWith(".")) continue;
              if (TREE_IGNORED_DIRS.has(ent.name)) continue;
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) {
                await walk(full, depth + 1);
              } else if (ent.isFile()) {
                relFiles.push(path.relative(fullDir, full));
              }
            }
          }
          await walk(fullDir, 0);
        }

        const { lines, truncated } = buildIndentedTree(relFiles, { maxDepth: max_depth, maxEntries: max_entries });
        const header = `Project Tree: ${fullDir} (${relFiles.length} files, source: ${source})`;
        const footer = truncated ? `\n... (truncated at ${max_entries} entries; increase max_entries or narrow directory)` : "";
        return textResult(truncateText(`${header}\n\n${lines.join("\n") || "(empty)"}${footer}`));
      } catch (err) {
        return textResult(`Error building project tree: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "file_outline",
    "List top-level functions, classes, exports, methods, and Markdown headings with line numbers.",
    {
      path: z.string().min(1),
      max_symbols: z.number().int().min(10).max(500).optional().default(150),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ path: inputPath, max_symbols }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);
        const content = await fs.readFile(fullPath, "utf8");
        const totalLines = content.split("\n").length;
        const symbols = extractOutlineSymbols(content, fullPath, max_symbols);
        const header = `Outline: ${fullPath} (${totalLines} lines, ${symbols.length} symbols)`;
        return textResult(
          symbols.length
            ? `${header}\n\n${symbols.join("\n")}`
            : `${header}\n\n(No top-level symbols matched; use read_file directly.)`,
        );
      } catch (err) {
        return textResult(`Error extracting file outline: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_repo_map",
    "Return a <=1500-token ranked RepoMap of active source files and top-level signatures.",
    {
      directory: z.string().optional(),
      max_chars: z.number().int().min(500).max(20000).optional().default(5000),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ directory, max_chars }) => {
      try {
        const fullDir = getEffectiveWorkspaceDir(directory);
        assertPathAllowed(fullDir);
        const map = await generateRepoMap(fullDir, { maxChars: max_chars ?? 5000 });
        return textResult(map.text);
      } catch (err) {
        return textResult(`Error building repo map: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "apply_patch",
    "Atomically validate, snapshot, and apply a multi-file Unified Diff patch.",
    {
      patch: z.string().min(1).describe("Unified diff patch"),
      workspace_dir: z.string().optional(),
      dry_run: z.boolean().optional().default(false),
      verify_cmd: z.string().optional(),
      rollback_on_fail: z.boolean().optional().default(false),
    },
    WRITE_ANNOTATIONS,
    async ({ patch, workspace_dir, dry_run, verify_cmd, rollback_on_fail }) => {
      let tmpPatch = "";
      try {
        const ws = getEffectiveWorkspaceDir(workspace_dir);
        const touched = extractPatchTouchedFiles(patch);
        if (touched.length === 0) {
          return textResult("No valid file headers (`---` / `+++`) found in patch.", true);
        }

        const resolvedTargets = [];
        for (const rel of touched) {
          const abs = path.resolve(ws, rel);
          if (abs !== ws && !abs.startsWith(ws + path.sep)) {
            return textResult(`Access denied: patch target "${rel}" escapes workspace "${ws}".`, true);
          }
          assertPathAllowed(abs);
          resolvedTargets.push({ rel, abs });
        }

        tmpPatch = path.join(os.tmpdir(), `mac-mcp-patch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.diff`);
        const normalizedPatch = patch.endsWith("\n") ? patch : `${patch}\n`;
        await fs.writeFile(tmpPatch, normalizedPatch, "utf8");

        // Mandatory preflight check before mutating any file
        try {
          await execFileAsync(resolveGit(), ["-C", ws, "apply", "--check", tmpPatch], {
            timeout: 15_000,
            maxBuffer: 4 * 1024 * 1024,
          });
        } catch (checkErr) {
          return textResult(
            `Patch preflight check failed (\`git apply --check\`): ${checkErr.stderr?.trim() || checkErr.message}`,
            true,
          );
        }

        if (dry_run) {
          return textResult(
            JSON.stringify(
              { ok: true, dry_run: true, workspace: ws, files: touched },
              null,
              2,
            ),
          );
        }

        // Capture pre-patch contents so verify failure can roll back.
        const originals = new Map();
        for (const { abs } of resolvedTargets) {
          originals.set(abs, await fs.readFile(abs, "utf8").catch(() => null));
        }

        // Snapshot all existing touched files and bind to active Turn Checkpoint
        const snapshots = [];
        for (const { rel, abs } of resolvedTargets) {
          const snap = await createFileSnapshot(abs).catch(() => null);
          if (snap) {
            snapshots.push({ file: rel, snapshot_id: snap.id });
            toolEvents.emit("file_snapshot", { path: abs, snapshot: snap, tool: "apply_patch" });
          }
        }

        await execFileAsync(resolveGit(), ["-C", ws, "apply", tmpPatch], {
          timeout: 15_000,
          maxBuffer: 4 * 1024 * 1024,
        });

        let verify = null;
        if (verify_cmd) {
          verify = await runVerifyCommand(verify_cmd, { cwd: ws });
          if (!verify.passed && rollback_on_fail) {
            for (const [abs, original] of originals.entries()) {
              if (original === null) await fs.unlink(abs).catch(() => {});
              else await fs.writeFile(abs, original, "utf8").catch(() => {});
            }
            return textResult(
              `verify: failed (exit ${verify.exitCode}) — rolled back ${originals.size} file(s) to pre-patch content.\n${verify.output}`,
              true,
            );
          }
        }

        const payload = {
          ok: verify ? verify.passed : true,
          workspace: ws,
          applied_files: touched,
          snapshots,
          ...(verify
            ? { verify: { passed: verify.passed, exitCode: verify.exitCode, output: verify.output } }
            : {}),
        };
        return textResult(JSON.stringify(payload, null, 2), verify ? !verify.passed : false);
      } catch (err) {
        return textResult(`Error applying patch: ${err.message}`, true);
      } finally {
        if (tmpPatch) {
          await fs.unlink(tmpPatch).catch(() => {});
        }
      }
    },
  );

  server.tool(
    "diagnose_changes",
    "Incremental syntax/type diagnostics for git-changed or explicit files (JS/JSON/TS/Swift).",
    {
      workspace_dir: z.string().optional(),
      files: z.array(z.string()).max(100).optional().describe("Explicit file paths (default git-changed)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ workspace_dir, files }) => {
      try {
        const ws = getEffectiveWorkspaceDir(workspace_dir);
        let targets = Array.isArray(files) && files.length ? files : null;
        if (!targets) {
          const { stdout } = await execFileAsync(resolveGit(), ["-C", ws, "status", "--porcelain"], {
            timeout: 15_000,
            maxBuffer: 4 * 1024 * 1024,
          }).catch(() => ({ stdout: "" }));
          targets = stdout
            .split("\n")
            .map((line) => line.slice(3).trim())
            .filter(Boolean)
            .map((entry) => (entry.includes(" -> ") ? entry.split(" -> ")[1] : entry).replace(/^"|"$/g, ""));
        }

        const diagnostics = [];
        const skipped = [];
        const tsFiles = [];
        const swiftFiles = [];

        for (const rel of targets) {
          const abs = path.isAbsolute(rel) ? resolvePath(rel) : path.resolve(ws, rel);
          assertPathAllowed(abs);
          const ext = path.extname(abs).toLowerCase();
          if (!fsSync.existsSync(abs)) continue;
          if ([".js", ".mjs", ".cjs"].includes(ext)) {
            try {
              await execFileAsync(process.execPath, ["--check", abs], { timeout: 15_000 });
              // `node --check` does not validate ESM syntax; compile (without
              // executing) via vm.SourceTextModule when the file uses ESM.
              const source = await fs.readFile(abs, "utf8").catch(() => "");
              if (ext === ".mjs" || /^\s*(import|export)\s/m.test(source)) {
                await execFileAsync(
                  process.execPath,
                  [
                    "--experimental-vm-modules",
                    "--input-type=module",
                    "-e",
                    "import vm from 'node:vm'; import fs from 'node:fs'; new vm.SourceTextModule(fs.readFileSync(process.argv[1], 'utf8'));",
                    abs,
                  ],
                  { timeout: 15_000 },
                );
              }
            } catch (err) {
              const text = `${err.stderr || ""}\n${err.stdout || ""}`;
              const lineMatch = text.match(new RegExp(`${abs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)`)) || text.match(/vm:module\(\d+\):(\d+)/);
              const msgMatch = text.match(/(SyntaxError:[^\n]*)/);
              diagnostics.push({
                file: rel,
                line: lineMatch ? Number(lineMatch[1]) : 1,
                col: 1,
                severity: "error",
                message: msgMatch ? msgMatch[1] : "node --check failed",
              });
            }
          } else if (ext === ".json") {
            try {
              JSON.parse(await fs.readFile(abs, "utf8"));
            } catch (err) {
              diagnostics.push({ file: rel, line: 1, col: 1, severity: "error", message: err.message });
            }
          } else if ([".ts", ".tsx"].includes(ext)) {
            tsFiles.push(rel);
          } else if (ext === ".swift") {
            swiftFiles.push(rel);
          }
        }

        if (tsFiles.length) {
          const localTsc = path.join(ws, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
          if (fsSync.existsSync(localTsc)) {
            try {
              await execFileAsync(localTsc, ["--noEmit", "--pretty", "false", "-p", ws], {
                timeout: 60_000,
                maxBuffer: 4 * 1024 * 1024,
              });
            } catch (err) {
              const text = `${err.stdout || ""}\n${err.stderr || ""}`;
              for (const line of text.split("\n")) {
                const m = line.match(/^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+:\s*.+)$/);
                if (m && tsFiles.some((f) => m[1].endsWith(f))) {
                  diagnostics.push({ file: m[1], line: Number(m[2]), col: Number(m[3]), severity: m[4], message: m[5] });
                }
              }
            }
          } else {
            skipped.push(`tsc not found in workspace node_modules; skipped ${tsFiles.length} TS file(s)`);
          }
        }

        if (swiftFiles.length) {
          const swiftcAvailable = await execFileAsync("swiftc", ["--version"], { timeout: 10_000 })
            .then(() => true)
            .catch(() => false);
          if (swiftcAvailable) {
            for (const rel of swiftFiles) {
              const abs = path.isAbsolute(rel) ? rel : path.resolve(ws, rel);
              try {
                await execFileAsync("swiftc", ["-typecheck", abs], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
              } catch (err) {
                const text = `${err.stderr || ""}\n${err.stdout || ""}`;
                for (const line of text.split("\n")) {
                  const m = line.match(/:(\d+):(\d+):\s*(error|warning):\s*(.+)$/);
                  if (m) {
                    diagnostics.push({ file: rel, line: Number(m[1]), col: Number(m[2]), severity: m[3], message: m[4] });
                  }
                }
              }
            }
          } else {
            skipped.push(`swiftc not available; skipped ${swiftFiles.length} Swift file(s)`);
          }
        }

        return textResult(
          JSON.stringify({
            ok: diagnostics.length === 0,
            workspace: ws,
            checked: targets.length,
            total: diagnostics.length,
            diagnostics: diagnostics.slice(0, 25),
            skipped,
          }),
        );
      } catch (err) {
        return textResult(`Error running diagnose_changes: ${err.message}`, true);
      }
    },
  );

}
