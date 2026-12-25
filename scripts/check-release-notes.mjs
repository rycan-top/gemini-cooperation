#!/usr/bin/env node
/**
 * Validate user-facing release notes in RELEASE_NOTES.md for the target version.
 * Exits with code 1 if notes are missing, empty, placeholder, or raw git commit subjects.
 *
 * Usage:
 *   node scripts/check-release-notes.mjs
 *   node scripts/check-release-notes.mjs --version 1.5.18
 *   node scripts/check-release-notes.mjs --version 1.5.18 --format plain
 *   node scripts/check-release-notes.mjs --version 1.5.18 --format markdown
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatStructuredNotesMarkdown,
  formatStructuredNotesPlain,
  validateReleaseNotesForVersion,
} from "../src/cooperation/release_notes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const out = { version: "", file: path.join(REPO_ROOT, "RELEASE_NOTES.md"), format: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--version" && argv[i + 1]) out.version = argv[++i];
    else if (a === "--file" && argv[i + 1]) out.file = path.resolve(argv[++i]);
    else if (a === "--format" && argv[i + 1]) out.format = argv[++i];
  }
  if (!out.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    out.version = String(pkg.version || "").trim();
  }
  out.version = out.version.replace(/^v/i, "");
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!fs.existsSync(args.file)) {
  console.error(`[release-notes] 缺少更新说明文件：${args.file}`);
  console.error("请在仓库根目录创建 RELEASE_NOTES.md，并按 docs/RELEASE_GUIDE.md 填写面向用户的更新说明。");
  process.exit(1);
}

const md = fs.readFileSync(args.file, "utf8");
const result = validateReleaseNotesForVersion(md, args.version);

if (!result.ok) {
  console.error(`[release-notes] 发版校验未通过（目标版本 v${args.version}）：`);
  for (const err of result.errors) {
    console.error(`  - ${err}`);
  }
  console.error("\n示例格式（写入 RELEASE_NOTES.md 顶部）：");
  console.error(`## [v${args.version}] - ${new Date().toISOString().slice(0, 10)}`);
  console.error("");
  console.error("### 新增功能");
  console.error("- 面向普通用户描述本次新增的功能");
  console.error("");
  console.error("### 体验优化");
  console.error("- 描述本次交互、性能或视觉上的体验改进");
  console.error("");
  console.error("### 问题修复");
  console.error("- 描述本次修复的已知问题");
  process.exit(1);
}

if (args.format === "plain") {
  process.stdout.write(formatStructuredNotesPlain(result.entry) + "\n");
} else if (args.format === "markdown") {
  process.stdout.write(formatStructuredNotesMarkdown(result.entry) + "\n");
} else {
  const counts = result.entry.sections;
  console.log(
    `[release-notes] OK: v${args.version}（新增功能 ${counts.features.length} 条 · 体验优化 ${counts.improvements.length} 条 · 问题修复 ${counts.fixes.length} 条）`
  );
}
