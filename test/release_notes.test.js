import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  formatStructuredNotesMarkdown,
  formatStructuredNotesPlain,
  isCommitStyleLine,
  validateReleaseNotesForVersion,
} from "../src/cooperation/release_notes.js";
import { cleanReleaseNotes } from "../src/cooperation/updater.js";
import { renderCooperationHtml } from "../src/cooperation/web_html.js";

// 1. Repo RELEASE_NOTES.md must pass validation for current package.json version
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const repoNotes = fs.readFileSync("RELEASE_NOTES.md", "utf8");
const repoCheck = validateReleaseNotesForVersion(repoNotes, pkg.version);
assert.equal(repoCheck.ok, true, `RELEASE_NOTES.md failed for v${pkg.version}: ${repoCheck.errors.join("; ")}`);
const formattedPlain = formatStructuredNotesPlain(repoCheck.entry);
assert.ok(formattedPlain.includes("新增功能"), "plain notes include section heading");
assert.ok(formattedPlain.includes("体验优化"), "plain notes include improvements section");
assert.ok(formattedPlain.includes("• "), "plain notes include bullet points");
assert.ok(!isCommitStyleLine(formattedPlain), "formatted notes are not commit-style");

const formattedMd = formatStructuredNotesMarkdown(repoCheck.entry);
assert.ok(formattedMd.includes("### 新增功能"));
assert.ok(formattedMd.includes("- "));

// 2. Reject missing version entry
const missingRes = validateReleaseNotesForVersion(repoNotes, "9.9.9");
assert.equal(missingRes.ok, false);
assert.ok(missingRes.errors.some((e) => e.includes("v9.9.9")));

// 3. Reject raw git commit subjects (e.g. "feat(i18n): ...")
const commitStyleMd = `
## [v1.5.19] - 2026-12-26

### 新增功能
- feat(i18n): supplement latest i18n and settings updates
`;
const commitRes = validateReleaseNotesForVersion(commitStyleMd, "1.5.19");
assert.equal(commitRes.ok, false, "must reject conventional commit subjects");
assert.ok(commitRes.errors.some((e) => e.includes("技术提交信息")));

// 4. Reject empty sections & placeholders
const placeholderMd = `
## [v1.5.20] - 2026-12-26

### 体验优化
- TODO
`;
const placeholderRes = validateReleaseNotesForVersion(placeholderMd, "1.5.20");
assert.equal(placeholderRes.ok, false, "must reject placeholder text");

const emptyMd = `
## [v1.5.21] - 2026-12-26

### 新增功能
`;
const emptyRes = validateReleaseNotesForVersion(emptyMd, "1.5.21");
assert.equal(emptyRes.ok, false, "must reject empty sections");

// 5. cleanReleaseNotes must strip raw commit subjects and preserve multi-section user notes
assert.equal(
  cleanReleaseNotes("feat(i18n): supplement latest i18n and settings updates"),
  "",
  "raw commit subject must be stripped to empty so modal shows friendly fallback"
);
const cleanedStructured = cleanReleaseNotes(formattedMd + "\n\n### macOS 安装包（macOS 13+）\n- Gemini-Cooperation-1.5.18-arm64-standalone.dmg\n");
assert.ok(cleanedStructured.includes("新增功能"));
assert.ok(cleanedStructured.includes("体验优化"));
assert.ok(cleanedStructured.includes("问题修复"));
assert.ok(!cleanedStructured.includes("standalone.dmg"), "install boilerplate must be stripped");

// 6. CLI gate script check-release-notes.mjs exits 0 on valid version and non-zero on missing version
const cliOut = execFileSync(process.execPath, [path.resolve("scripts/check-release-notes.mjs"), "--version", pkg.version], {
  encoding: "utf8",
});
assert.ok(cliOut.includes("OK"));

let failedAsExpected = false;
try {
  execFileSync(process.execPath, [path.resolve("scripts/check-release-notes.mjs"), "--version", "9.9.9"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (err) {
  failedAsExpected = err.status === 1;
}
assert.equal(failedAsExpected, true, "CLI gate must exit 1 when version notes are missing");

// 7. Simulated in-app update modal rendering test (multi-section notes + fallback + no commit leak)
const renderedHtml = renderCooperationHtml("test-token");
for (const m of renderedHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
  const code = m[1];
  if (code.trim()) new Function(code); // guards against any template-literal syntax error in inline client scripts
}
const fnMatch = renderedHtml.match(
  /const UPDATE_NOTES_COMMIT_RE =[\s\S]*?window\.__renderStructuredUpdateNotesHtml = renderStructuredUpdateNotesHtml;/
);
assert.ok(fnMatch, "renderStructuredUpdateNotesHtml must exist in rendered HTML");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mockWindow = {};
const fnRunner = new Function("window", "esc", fnMatch[0]);
fnRunner(mockWindow, esc);
const renderNotes = mockWindow.__renderStructuredUpdateNotesHtml;

const renderedMulti = renderNotes(formattedPlain, { fallbackWhenEmpty: true });
assert.ok(renderedMulti.includes('<div class="update-notes-heading">新增功能</div>'));
assert.ok(renderedMulti.includes('<div class="update-notes-heading">体验优化</div>'));
assert.ok(renderedMulti.includes('<div class="update-notes-heading">问题修复</div>'));
assert.ok((renderedMulti.match(/<li>/g) || []).length >= 5, "modal renders all multi-line bullets");

const renderedCommitFallback = renderNotes("feat(i18n): supplement latest i18n and settings updates", { fallbackWhenEmpty: true });
assert.ok(!renderedCommitFallback.includes("feat(i18n)"), "modal must never show raw commit subject");
assert.ok(renderedCommitFallback.includes("update-notes-fallback"), "modal renders friendly fallback when notes are commit-only");

const renderedEmptyFallback = renderNotes("", { fallbackWhenEmpty: true });
assert.ok(renderedEmptyFallback.includes("本次更新包含功能改进与体验优化"), "modal renders friendly fallback when notes are empty");

console.log("release_notes.test.js PASSED");
