import { execFile } from "node:child_process";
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
      else if (entry.isFile()) results.push(full);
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
]);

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

export function registerFileTools(server) {
  server.tool(
    "read_file",
    "Read the contents of a local text file on this Mac, with optional 1-based start_line and end_line.",
    {
      path: z.string().describe("File path (supports ~ expansion)"),
      start_line: z.number().int().min(1).optional().describe("1-based start line (inclusive)"),
      end_line: z.number().int().min(1).optional().describe("1-based end line (inclusive)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ path: inputPath, start_line, end_line }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

        const content = await fs.readFile(fullPath, "utf8");
        const lines = content.split("\n");
        const start = start_line ? Math.max(1, start_line) : 1;
        const end = end_line ? Math.min(lines.length, end_line) : lines.length;

        if (start > end && lines.length > 0) {
          return textResult(`No lines in range ${start}-${end} (file has ${lines.length} lines).`);
        }

        const slice = lines.slice(start - 1, end);
        const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n");
        const header = `File: ${fullPath} (lines ${start}-${end} of ${lines.length})\n\n`;
        return textResult(truncateText(header + numbered));
      } catch (err) {
        return textResult(`Error reading file: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "write_file",
    "Create or overwrite a local file on this Mac. Automatically creates parent directories.",
    {
      path: z.string().describe("Target file path (supports ~ expansion)"),
      content: z.string().describe("Full text content to write"),
      append: z.boolean().optional().default(false).describe("If true, append instead of overwriting"),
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
    "Edit one or multiple files atomically in a SINGLE call. Pass `edits: [{ path?, old_text, new_text, replace_all? }, ...]` to bundle all modifications across one or several files into ONE tool call (preferred — avoids multiple sequential edits and reduces approval prompts), or pass `path` + `old_text` + `new_text` for a single edit. All matches are validated before any file is modified, and every touched file is snapshotted for 1-click rollback.",
    {
      path: z.string().optional().describe("Target file path (supports ~ expansion). Required unless every item in `edits` specifies its own `path`."),
      old_text: z.string().min(1).optional().describe("Exact text to find (for single-edit mode)"),
      new_text: z.string().optional().describe("Replacement text (for single-edit mode)"),
      replace_all: z
        .boolean()
        .optional()
        .default(false)
        .describe("Replace all occurrences in single-edit mode (default false; errors if multiple matches exist)"),
      edits: z
        .array(
          z.object({
            path: z.string().optional().describe("File path for this edit (falls back to top-level `path`)"),
            old_text: z.string().min(1).describe("Exact text to find"),
            new_text: z.string().describe("Replacement text"),
            replace_all: z.boolean().optional().default(false).describe("Replace all occurrences"),
          }),
        )
        .min(1)
        .optional()
        .describe("PREFERRED: Batch multiple exact replacements across one or more files in a single atomic call"),
    },
    WRITE_ANNOTATIONS,
    async ({ path: inputPath, old_text, new_text, replace_all, edits }) => {
      try {
        const rawEdits = Array.isArray(edits) && edits.length > 0
          ? edits
          : (old_text !== undefined && new_text !== undefined
            ? [{ path: inputPath, old_text, new_text, replace_all }]
            : []);

        if (rawEdits.length === 0) {
          return textResult("Provide either `edits` array or `path` + `old_text` + `new_text`.", true);
        }

        // Group edits by resolved absolute path and validate all paths & matches atomically before writing
        const fileBuffers = new Map(); // fullPath -> { original, current, replacements }
        const errors = [];

        for (let i = 0; i < rawEdits.length; i += 1) {
          const item = rawEdits[i];
          const targetInput = item.path || inputPath;
          if (!targetInput) {
            errors.push(`Edit #${i + 1}: missing target path.`);
            continue;
          }
          const fullPath = resolvePath(targetInput);
          assertPathAllowed(fullPath);

          if (!fileBuffers.has(fullPath)) {
            const original = await fs.readFile(fullPath, "utf8");
            fileBuffers.set(fullPath, { original, current: original, replacements: 0 });
          }
          const entry = fileBuffers.get(fullPath);
          const parts = entry.current.split(item.old_text);
          const matchCount = parts.length - 1;

          if (matchCount === 0) {
            errors.push(`Edit #${i + 1} (${fullPath}): target text not found.`);
            continue;
          }
          if (matchCount > 1 && !item.replace_all) {
            errors.push(
              `Edit #${i + 1} (${fullPath}): found ${matchCount} occurrences; provide more surrounding context or set replace_all=true.`,
            );
            continue;
          }

          entry.current = item.replace_all
            ? parts.join(item.new_text)
            : entry.current.replace(item.old_text, () => item.new_text);
          entry.replacements += item.replace_all ? matchCount : 1;
        }

        if (errors.length > 0) {
          return textResult(`Atomic preflight failed (no files modified):\n- ${errors.join("\n- ")}`, true);
        }

        const summaries = [];
        for (const [fullPath, entry] of fileBuffers.entries()) {
          const snap = await createFileSnapshot(fullPath).catch(() => null);
          if (snap) {
            toolEvents.emit("file_snapshot", { path: fullPath, snapshot: snap, tool: "edit_file" });
          }
          await fs.writeFile(fullPath, entry.current, "utf8");
          summaries.push(
            `${fullPath} (${entry.replacements} replacement${entry.replacements > 1 ? "s" : ""})`,
          );
        }

        if (summaries.length === 1) {
          return textResult(`Updated ${summaries[0]}.`);
        }
        return textResult(
          `Atomically updated ${summaries.length} files (${rawEdits.length} edits):\n- ${summaries.join("\n- ")}`,
        );
      } catch (err) {
        return textResult(`Error editing file: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "list_directory",
    "List files and subdirectories in a local directory on this Mac.",
    {
      path: z.string().optional().default("~").describe("Directory path (default ~)"),
      show_hidden: z.boolean().optional().default(false).describe("Include dotfiles"),
      max_entries: z.number().int().min(1).max(1000).optional().default(200),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ path: inputPath, show_hidden, max_entries }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

        const entries = await fs.readdir(fullPath, { withFileTypes: true });
        const filtered = entries
          .filter((e) => show_hidden || !e.name.startsWith("."))
          .sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.name.localeCompare(b.name);
          });

        const limited = filtered.slice(0, max_entries);
        const rows = await Promise.all(
          limited.map(async (entry) => {
            const entryPath = path.join(fullPath, entry.name);
            let type = "file";
            if (entry.isDirectory()) type = "dir";
            else if (entry.isSymbolicLink()) type = "symlink";
            try {
              const st = await fs.lstat(entryPath);
              const size = type === "dir" ? "-" : `${st.size}B`;
              return `[${type.padEnd(7)}] ${entry.name}  (${size})`;
            } catch {
              return `[${type.padEnd(7)}] ${entry.name}`;
            }
          }),
        );

        const suffix =
          filtered.length > max_entries
            ? `\n... (${filtered.length - max_entries} more entries omitted)`
            : "";
        return textResult(`Directory: ${fullPath} (${filtered.length} entries)\n\n${rows.join("\n")}${suffix}`);
      } catch (err) {
        return textResult(`Error listing directory: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "search_files",
    "Search for files by filename pattern or search text content inside a directory.",
    {
      directory: z.string().describe("Root directory to search (supports ~ expansion)"),
      name_pattern: z.string().optional().describe("Case-insensitive filename glob (e.g. '*.ts', '*config*')"),
      content_query: z.string().optional().describe("Text or regex to search inside file contents"),
      max_results: z.number().int().min(1).max(500).optional().default(100),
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
            const rgArgs = ["--no-heading", "--line-number", "--color=never", "--max-count", "50"];
            if (name_pattern) rgArgs.push("--glob", name_pattern);
            rgArgs.push("--", content_query, fullDir);
            try {
              const { stdout } = await execFileAsync(rgBin, rgArgs, {
                timeout: 20_000,
                maxBuffer: 4 * 1024 * 1024,
              });
              const lines = stdout.trim().split("\n").filter(Boolean);
              const shown = lines.slice(0, max_results);
              const extra = lines.length > max_results ? `\n... (${lines.length - max_results} more matches)` : "";
              return textResult(truncateText(shown.join("\n") + extra || "No matches found."));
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
              const shown = lines.slice(0, max_results);
              const extra = lines.length > max_results ? `\n... (${lines.length - max_results} more matches)` : "";
              return textResult(truncateText(shown.join("\n") + extra || "No matches found."));
            } catch (err) {
              if (err.code === 1) return textResult("No matches found.");
              // fall through to /usr/bin/grep
            }
          }

          if (process.platform === "win32") {
            return textResult(truncateText(await nodeSearchFallback(fullDir, { name_pattern, content_query, max_results })));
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
            const shown = lines.slice(0, max_results);
            const extra = lines.length > max_results ? `\n... (${lines.length - max_results} more matches)` : "";
            return textResult(truncateText(shown.join("\n") + extra || "No matches found."));
          } catch (err) {
            if (err.code === 1) {
              return textResult("No matches found.");
            }
            if (err.code === "ENOENT") {
              return textResult(truncateText(await nodeSearchFallback(fullDir, { name_pattern, content_query, max_results })));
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
    "rollback_file",
    "Restore a file from its previous automatic snapshot captured before write_file or edit_file.",
    {
      path: z.string().describe("Target file path to roll back (supports ~ expansion)"),
      snapshot_id: z.string().optional().describe("Optional specific snapshot ID; defaults to the most recent snapshot"),
    },
    WRITE_ANNOTATIONS,
    async ({ path: inputPath, snapshot_id }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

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
    "List available automatic snapshots for a specific file (newest first) so you can inspect or pass snapshot_id to rollback_file.",
    {
      path: z.string().describe("Target file path to list snapshots for (supports ~ expansion)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ path: inputPath }) => {
      try {
        const fullPath = resolvePath(inputPath);
        assertPathAllowed(fullPath);

        const snapshots = await listFileSnapshots(fullPath);
        return textResult(
          JSON.stringify(
            {
              path: fullPath,
              count: snapshots.length,
              snapshots: snapshots.map((s) => ({
                id: s.id,
                createdAt: s.createdAt,
                size: s.size,
              })),
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error listing file snapshots: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "batch_read_files",
    "Read multiple local text files in a single tool call (with optional 1-based start_line and end_line per file) to reduce round-trips when inspecting codebases.",
    {
      files: z
        .array(
          z.object({
            path: z.string().min(1).describe("File path (supports ~ expansion)"),
            start_line: z.number().int().min(1).optional().describe("Optional 1-based start line (inclusive)"),
            end_line: z.number().int().min(1).optional().describe("Optional 1-based end line (inclusive)"),
          }),
        )
        .min(1)
        .max(20)
        .describe("List of up to 20 files to read"),
      max_total_chars: z
        .number()
        .int()
        .min(2000)
        .max(200_000)
        .optional()
        .default(100_000)
        .describe("Max combined characters returned across all files (default 100000)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ files, max_total_chars }) => {
      const sections = [];
      for (const item of files) {
        try {
          const fullPath = resolvePath(item.path);
          assertPathAllowed(fullPath);

          const content = await fs.readFile(fullPath, "utf8");
          const lines = content.split("\n");
          const start = item.start_line ? Math.max(1, item.start_line) : 1;
          const end = item.end_line ? Math.min(lines.length, item.end_line) : lines.length;

          if (start > end && lines.length > 0) {
            sections.push(`=== File: ${fullPath} ===\n(No lines in range ${start}-${end}; file has ${lines.length} lines)`);
            continue;
          }

          const slice = lines.slice(start - 1, end);
          const numbered = slice.map((line, i) => `${start + i}: ${line}`).join("\n");
          sections.push(`=== File: ${fullPath} (lines ${start}-${end} of ${lines.length}) ===\n${numbered}`);
        } catch (err) {
          sections.push(`=== File: ${item.path} ===\n[ERROR] ${err.message}`);
        }
      }
      return textResult(truncateText(sections.join("\n\n"), max_total_chars));
    },
  );

  server.tool(
    "project_tree",
    "Return a concise, .gitignore-aware indented directory tree of a project in a single call (far fewer tokens and calls than repeated list_directory).",
    {
      directory: z.string().optional().describe("Project directory path (defaults to active workspace)"),
      max_depth: z.number().int().min(1).max(8).optional().default(4).describe("Max directory depth (default 4)"),
      max_entries: z.number().int().min(20).max(1000).optional().default(300).describe("Max lines in tree (default 300)"),
      include_hidden: z.boolean().optional().default(false).describe("Include dotfiles in non-git fallback walk"),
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
    "Extract top-level functions, classes, exports, methods, and Markdown headings with exact line numbers so you can jump straight to relevant line ranges via read_file.",
    {
      path: z.string().min(1).describe("File path (supports ~ expansion)"),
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
    "apply_patch",
    "Atomically validate (`git apply --check`), snapshot every touched file for 1-click rollback, and apply a multi-file Unified Diff patch in a single tool call.",
    {
      patch: z.string().min(1).describe("Standard unified diff patch (e.g. `diff --git` or `--- a/...` / `+++ b/...`)"),
      workspace_dir: z.string().optional().describe("Repository/workspace directory (defaults to active workspace)"),
      dry_run: z.boolean().optional().default(false).describe("If true, only run `git apply --check` without modifying files"),
    },
    WRITE_ANNOTATIONS,
    async ({ patch, workspace_dir, dry_run }) => {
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

        return textResult(
          JSON.stringify(
            {
              ok: true,
              workspace: ws,
              applied_files: touched,
              snapshots,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        return textResult(`Error applying patch: ${err.message}`, true);
      } finally {
        if (tmpPatch) {
          await fs.unlink(tmpPatch).catch(() => {});
        }
      }
    },
  );
}
