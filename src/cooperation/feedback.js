// Feedback / problem-report builder (P3-3).
// Produces a copy-paste report with version + system info and recent tool
// events, aggressively redacted. Nothing is sent anywhere; the user reviews
// the text and chooses where to paste it.

export function redactSensitive(text) {
  return String(text ?? "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/\b(Bearer|token|api[_-]?key|secret|password|cookie)\b\s*[:=]?\s*\S+/gi, "$1 [redacted]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[hex]")
    .replace(/\/(?:Users|home)\/[^/\s]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, "~");
}

/**
 * @param {{ version?: string, platform?: string, arch?: string, node?: string,
 *           osRelease?: string, description?: string,
 *           recentEvents?: Array<Record<string, any>>,
 *           now?: Date }} [input]
 * @returns {string} markdown report, safe to paste into a GitHub issue
 */
export function buildFeedbackReport(input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const events = Array.isArray(input.recentEvents) ? input.recentEvents.slice(0, 20) : [];
  const description = String(input.description ?? "").trim().slice(0, 4000);
  const lines = [
    "## Gemini Cooperation 问题报告",
    "",
    `- 版本: ${input.version || "unknown"}`,
    `- 系统: ${input.platform || "unknown"} ${input.arch || ""} ${input.osRelease || ""}`.trimEnd(),
    `- Node: ${input.node || "unknown"}`,
    `- 生成时间: ${now.toISOString()}`,
    "",
    "### 问题描述",
    "",
    description || "<!-- 发生了什么、期望是什么、如何复现（请补充） -->",
    "",
    "### 最近事件（已脱敏）",
    "",
  ];
  if (!events.length) {
    lines.push("（无最近事件记录）");
  } else {
    for (const ev of events) {
      const ts = ev.ts || ev.time || ev.at || "";
      const name = ev.tool || ev.type || ev.name || "event";
      const detail = ev.error || ev.message || ev.summary || "";
      lines.push(`- ${ts} ${name}${detail ? `: ${detail}` : ""}`);
    }
  }
  lines.push("", "<!-- 由 App 内「反馈/报告问题」生成，发送前请检查内容 -->");
  return redactSensitive(lines.join("\n"));
}
