// RepoMap (Harness Phase 4): a <=~1500-token (default 5000 chars) map of a
// workspace for first-message context injection. Scans source files
// (ignoring node_modules/build/.git/vendor/minified), weights files by
// recent git activity (last 30 commits) + cross-file references, extracts
// exported/top-level signatures by regex, and renders a tree-shaped summary
// that is strictly truncated to the character budget.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveGit } from "./platform.js";

const execFileAsync = promisify(execFile);

export const REPO_MAP_DEFAULT_MAX_CHARS = 5000;
export const REPO_MAP_IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".cache", "__pycache__",
  ".venv", "venv", ".build", "coverage", ".turbo", "vendor", "target", ".idea",
]);
const SOURCE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".swift", ".py", ".go", ".rs",
  ".java", ".kt", ".kts", ".c", ".h", ".cpp", ".hpp", ".rb", ".php", ".cs",
]);
const MAX_SCAN_FILES = 3000;
const MAX_FILE_BYTES = 512 * 1024;

function cleanSignature(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .replace(/\s*\{\s*$/, "")
    .trim()
    .slice(0, 120);
}

/**
 * Extract exported / top-level signatures from one source file by regex.
 * Covers JS/TS exports, Swift struct/class/func, Python def/class,
 * Go func/type, Rust fn/struct. Returns short signature strings.
 */
export function extractSignatures(content, filePath, maxSignatures = 12) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const lines = String(content || "").split("\n");
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const sig = cleanSignature(raw);
    if (!sig || seen.has(sig) || out.length >= maxSignatures) return;
    seen.add(sig);
    out.push(sig);
  };

  for (const rawLine of lines) {
    if (out.length >= maxSignatures) break;
    const line = rawLine.trim();
    if (!line || line.startsWith("//") || line.startsWith("#") && ext !== ".py") continue;
    let m;
    if (ext === ".swift") {
      m = line.match(/^(?:public|private|internal|fileprivate|open|final|@\w+\s+)*\s*(?:class|struct|enum|protocol|extension|actor)\s+[A-Za-z_]\w*(?:\s*:\s*[^{]+)?/);
      if (m) { push(m[0]); continue; }
      m = line.match(/^(?:public|private|internal|fileprivate|open|override|static|class|final|@\w+\s+)*\s*func\s+[A-Za-z_]\w*\s*\([^)]*\)(?:\s*->\s*[^{]+)?/);
      if (m) push(m[0]);
    } else if (ext === ".py") {
      m = line.match(/^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)(?:\s*->\s*[^:]+)?/);
      if (m && !/^\s/.test(rawLine)) { push(m[0]); continue; }
      m = line.match(/^class\s+[A-Za-z_]\w*(?:\([^)]*\))?/);
      if (m && !/^\s/.test(rawLine)) push(m[0]);
    } else if (ext === ".go") {
      m = line.match(/^func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*\s*\([^)]*\)[^{]*/);
      if (m) { push(m[0]); continue; }
      m = line.match(/^type\s+[A-Za-z_]\w+\s+(?:struct|interface)\b/);
      if (m) push(m[0]);
    } else if (ext === ".rs") {
      m = line.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+[A-Za-z_]\w*\s*\([^)]*\)[^{]*/);
      if (m) { push(m[0]); continue; }
      m = line.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+[A-Za-z_]\w*/);
      if (m) push(m[0]);
    } else {
      // JS/TS family: exported declarations first, then top-level ones.
      m = line.match(/^export\s+(?:default\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)/);
      if (m) { push(m[0].replace(/^export\s+/, "")); continue; }
      m = line.match(/^export\s+(?:default\s+)?(?:abstract\s+)?class\s+[A-Za-z_$][\w$]*(?:\s+extends\s+[A-Za-z_$][\w$.]*)?/);
      if (m) { push(m[0].replace(/^export\s+/, "")); continue; }
      m = line.match(/^export\s+(?:const|let|var)\s+[A-Za-z_$][\w$]*(?:\s*:\s*[^=]+)?(?:\s*=\s*(?:async\s*)?\([^)]*\)\s*=>)?/);
      if (m) { push(m[0].replace(/^export\s+/, "")); continue; }
      m = line.match(/^export\s+(?:interface|type|enum)\s+[A-Za-z_$][\w$]*/);
      if (m) { push(m[0].replace(/^export\s+/, "")); continue; }
      m = line.match(/^export\s*\{([^}]+)\}/);
      if (m) { push(`exports { ${m[1].trim().slice(0, 80)} }`); continue; }
      if (!/^\s/.test(rawLine)) {
        m = line.match(/^(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)/);
        if (m) { push(m[0]); continue; }
        m = line.match(/^class\s+[A-Za-z_$][\w$]*(?:\s+extends\s+[A-Za-z_$][\w$.]*)?/);
        if (m) push(m[0]);
      }
    }
  }
  return out;
}

function scoreEntry(entry) {
  const activity = Number(entry.activity || 0);
  const refs = Number(entry.refs || 0);
  const sigs = Array.isArray(entry.signatures) ? entry.signatures.length : 0;
  // Recent-commit activity dominates, then how often other files mention
  // this file, then exported surface size.
  return activity * 10 + Math.min(refs, 20) * 2 + sigs;
}

/**
 * Render entries [{ path, signatures, activity, refs }] as a tree-shaped
 * summary grouped by directory, highest-scored files first, strictly
 * truncated to maxChars (footer included in the budget).
 */
export function buildRepoMapFromEntries(entries, { maxChars = REPO_MAP_DEFAULT_MAX_CHARS, rootLabel = "" } = {}) {
  const budget = Math.max(200, Math.floor(Number(maxChars) || REPO_MAP_DEFAULT_MAX_CHARS));
  const scored = (entries || [])
    .filter((e) => e && e.path)
    .map((e) => ({ ...e, score: scoreEntry(e) }))
    .sort((a, b) => b.score - a.score || String(a.path).localeCompare(String(b.path)));

  const header = `RepoMap${rootLabel ? ` · ${rootLabel}` : ""} (${scored.length} source files, by recent activity + references)`;
  const lines = [header];
  let used = header.length;
  let shown = 0;
  let lastDir = null;
  for (const entry of scored) {
    const dir = path.posix.dirname(String(entry.path).split(path.sep).join("/"));
    const dirLine = dir === "." ? null : `${dir}/`;
    const sigText = (entry.signatures || []).slice(0, 6).join("; ");
    const fileLine = `  ${path.posix.basename(String(entry.path))}${sigText ? ` — ${sigText}` : ""}`;
    const extra = (dirLine && dirLine !== lastDir ? dirLine.length + 1 : 0) + fileLine.length + 1;
    // Reserve room for the omission footer.
    if (used + extra + 64 > budget) break;
    if (dirLine && dirLine !== lastDir) {
      lines.push(dirLine);
      used += dirLine.length + 1;
      lastDir = dirLine;
    }
    lines.push(fileLine);
    used += fileLine.length + 1;
    shown += 1;
  }
  const omitted = scored.length - shown;
  if (omitted > 0) lines.push(`… (${omitted} more files omitted; use project_tree/file_outline for detail)`);
  let text = lines.join("\n");
  if (text.length > budget) text = text.slice(0, budget);
  return { text, shown, total: scored.length, omitted, chars: text.length, maxChars: budget };
}

async function walkSourceFiles(rootDir) {
  const results = [];
  async function walk(dir, depth) {
    if (depth > 10 || results.length >= MAX_SCAN_FILES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) break;
      if (entry.isDirectory()) {
        if (REPO_MAP_IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        await walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SOURCE_EXTS.has(ext)) continue;
        if (/\.min\.(js|css)$/i.test(entry.name)) continue;
        results.push(path.join(dir, entry.name));
      }
    }
  }
  await walk(rootDir, 0);
  return results;
}

/** File activity from the last 30 commits: relPath -> touch count. */
export async function gitActivityByFile(rootDir, commits = 30) {
  const activity = new Map();
  try {
    const { stdout } = await execFileAsync(
      resolveGit(),
      ["-C", rootDir, "log", `-${commits}`, "--name-only", "--pretty=format:"],
      { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
    );
    for (const line of String(stdout || "").split("\n")) {
      const rel = line.trim();
      if (rel) activity.set(rel, (activity.get(rel) || 0) + 1);
    }
  } catch {
    // non-git workspace: activity stays empty, refs/signatures still rank
  }
  return activity;
}

/**
 * Generate the RepoMap for a workspace directory.
 * Returns { text, shown, total, omitted, chars, maxChars, workspace }.
 */
export async function generateRepoMap(rootDir, { maxChars = REPO_MAP_DEFAULT_MAX_CHARS } = {}) {
  const root = path.resolve(String(rootDir || ""));
  const [files, activity] = await Promise.all([walkSourceFiles(root), gitActivityByFile(root)]);
  const entries = [];
  const contents = new Map();
  for (const abs of files) {
    try {
      const st = await fs.stat(abs);
      if (st.size > MAX_FILE_BYTES) continue;
      const content = await fs.readFile(abs, "utf8");
      if (content.includes("\0")) continue;
      const rel = path.relative(root, abs).split(path.sep).join("/");
      contents.set(rel, content);
      entries.push({
        path: rel,
        signatures: extractSignatures(content, abs),
        activity: activity.get(rel) || 0,
        refs: 0,
      });
    } catch {
      // unreadable file: skip
    }
  }
  // Reference weight: how many other files mention this file's stem/path.
  // Skipped for very large scans to keep generation snappy (activity +
  // signatures still rank).
  for (const entry of entries.length <= 800 ? entries : []) {
    const stem = path.posix.basename(entry.path).replace(/\.[^.]+$/, "");
    if (stem.length < 3) continue;
    let refs = 0;
    for (const [rel, content] of contents) {
      if (rel === entry.path) continue;
      if (content.includes(stem)) refs += 1;
      if (refs >= 20) break;
    }
    entry.refs = refs;
  }
  const built = buildRepoMapFromEntries(entries, { maxChars, rootLabel: path.basename(root) });
  return { ...built, workspace: root, git_activity_files: activity.size };
}

export function repoMapRootExists(rootDir) {
  try {
    return fsSync.statSync(rootDir).isDirectory();
  } catch {
    return false;
  }
}
