// User-facing release notes parser, validator, and formatter.
// Shared by release CI/scripts (check-release-notes.mjs, build-hot-bundle.mjs)
// and runtime updater (src/cooperation/updater.js) so raw git commit subjects
// never leak into the in-app update modal.

const SECTION_ALIASES = [
  { key: "features", zhTitle: "新增功能", enTitle: "New Features", re: /^(?:新增功能|功能新增|新功能|new\s+features?|features?)$/i },
  { key: "improvements", zhTitle: "体验优化", enTitle: "Improvements", re: /^(?:体验优化|优化改进|功能优化|改进|improvements?|enhancements?)$/i },
  { key: "fixes", zhTitle: "问题修复", enTitle: "Bug Fixes", re: /^(?:问题修复|缺陷修复|修复|bug\s*fixes?|fixes?)$/i },
];

const COMMIT_STYLE_RE = /^(?:feat|fix|chore|refactor|docs|test|style|perf|build|ci|revert)(?:\([^)]+\))?!?:\s*/i;
const MERGE_COMMIT_RE = /^Merge\s+(?:pull request|branch|remote-tracking branch)\b/i;
const PLACEHOLDER_RE = /^(?:todo|tbd|placeholder|待补充|待填写|请填写|请补充|无|none|n\/a|\.\.\.)$/i;

/**
 * Detect whether a line looks like a raw technical git commit subject rather than
 * a user-facing release note.
 * @param {string} line
 * @returns {boolean}
 */
export function isCommitStyleLine(line) {
  const s = String(line || "")
    .replace(/^[•\-*]\s+/, "")
    .trim();
  if (!s) return false;
  if (COMMIT_STYLE_RE.test(s)) return true;
  if (MERGE_COMMIT_RE.test(s)) return true;
  if (/^[0-9a-f]{7,40}\s+/i.test(s)) return true;
  return false;
}

/**
 * Parse RELEASE_NOTES.md into structured version entries.
 * @param {string} markdown
 * @returns {Array<{ version: string, date: string, sections: { features: string[], improvements: string[], fixes: string[] }, otherBullets: string[], rawBody: string }>}
 */
export function parseReleaseNotesMarkdown(markdown) {
  const text = String(markdown || "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  const entries = [];
  let cur = null;
  let curSectionKey = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const verMatch = line.match(/^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*[-–—]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}))?\s*$/i);
    if (verMatch) {
      if (cur) entries.push(cur);
      cur = {
        version: verMatch[1],
        date: verMatch[2] || "",
        sections: { features: [], improvements: [], fixes: [] },
        otherBullets: [],
        rawLines: [],
      };
      curSectionKey = null;
      continue;
    }
    if (!cur) continue;
    cur.rawLines.push(rawLine);

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      const heading = h3[1].trim();
      const matched = SECTION_ALIASES.find((s) => s.re.test(heading));
      curSectionKey = matched ? matched.key : "other";
      continue;
    }

    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      const item = bullet[1].trim();
      if (!item) continue;
      if (curSectionKey && curSectionKey !== "other") {
        cur.sections[curSectionKey].push(item);
      } else {
        cur.otherBullets.push(item);
      }
    }
  }
  if (cur) entries.push(cur);

  return entries.map((e) => ({
    version: e.version,
    date: e.date,
    sections: e.sections,
    otherBullets: e.otherBullets,
    rawBody: e.rawLines.join("\n").trim(),
  }));
}

/**
 * Find a specific version entry in RELEASE_NOTES.md.
 * @param {string} markdown
 * @param {string} version
 */
export function findReleaseNotesEntry(markdown, version) {
  const cleanVer = String(version || "").trim().replace(/^v/i, "");
  if (!cleanVer) return null;
  const entries = parseReleaseNotesMarkdown(markdown);
  return entries.find((e) => e.version === cleanVer) || null;
}

/**
 * Strictly validate that RELEASE_NOTES.md has user-facing feature/experience notes
 * for the target version (and no raw commit messages or placeholders).
 * @param {string} markdown
 * @param {string} version
 * @returns {{ ok: boolean, errors: string[], entry: ReturnType<typeof findReleaseNotesEntry> }}
 */
export function validateReleaseNotesForVersion(markdown, version) {
  const cleanVer = String(version || "").trim().replace(/^v/i, "");
  const errors = [];
  if (!cleanVer) {
    return { ok: false, errors: ["目标版本号为空，请传入 --version 或检查 package.json。"], entry: null };
  }
  const entry = findReleaseNotesEntry(markdown, cleanVer);
  if (!entry) {
    errors.push(
      `RELEASE_NOTES.md 中缺少版本 v${cleanVer} 的用户向更新说明（需添加标题：## [v${cleanVer}] - YYYY-MM-DD）。`
    );
    return { ok: false, errors, entry: null };
  }

  const allStructured = [
    ...entry.sections.features,
    ...entry.sections.improvements,
    ...entry.sections.fixes,
  ];
  if (allStructured.length === 0) {
    errors.push(
      `v${cleanVer} 至少需要在「### 新增功能」「### 体验优化」或「### 问题修复」下填写 1 条面向用户的说明。`
    );
  }

  for (const item of [...allStructured, ...entry.otherBullets]) {
    if (isCommitStyleLine(item)) {
      errors.push(`v${cleanVer} 包含技术提交信息，请改写为面向普通用户的自然语言说明：「${item}」`);
    } else if (PLACEHOLDER_RE.test(item)) {
      errors.push(`v${cleanVer} 包含占位符文本，请填写具体更新内容：「${item}」`);
    } else if (item.length < 4) {
      errors.push(`v${cleanVer} 说明条目过短，请描述具体的功能或体验变化：「${item}」`);
    }
  }

  return { ok: errors.length === 0, errors, entry };
}

/**
 * Format a parsed release notes entry into concise structured plain text for
 * appcast.xml / hot-manifest.json / in-app update modal.
 * @param {ReturnType<typeof findReleaseNotesEntry>} entry
 * @returns {string}
 */
export function formatStructuredNotesPlain(entry) {
  if (!entry) return "";
  const blocks = [];
  for (const sec of SECTION_ALIASES) {
    const items = entry.sections?.[sec.key] || [];
    if (!items.length) continue;
    blocks.push(`${sec.zhTitle}\n${items.map((x) => `• ${x}`).join("\n")}`);
  }
  if (!blocks.length && Array.isArray(entry.otherBullets) && entry.otherBullets.length) {
    blocks.push(entry.otherBullets.map((x) => `• ${x}`).join("\n"));
  }
  return blocks.join("\n\n").trim();
}

/**
 * Format a parsed release notes entry as Markdown for GitHub Release body.
 * @param {ReturnType<typeof findReleaseNotesEntry>} entry
 * @returns {string}
 */
export function formatStructuredNotesMarkdown(entry) {
  if (!entry) return "";
  const blocks = [];
  for (const sec of SECTION_ALIASES) {
    const items = entry.sections?.[sec.key] || [];
    if (!items.length) continue;
    blocks.push(`### ${sec.zhTitle}\n\n${items.map((x) => `- ${x}`).join("\n")}`);
  }
  if (!blocks.length && Array.isArray(entry.otherBullets) && entry.otherBullets.length) {
    blocks.push(entry.otherBullets.map((x) => `- ${x}`).join("\n"));
  }
  return blocks.join("\n\n").trim();
}
