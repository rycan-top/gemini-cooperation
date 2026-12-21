import assert from "node:assert/strict";
import {
  GLOBAL_GUARD_LIMITS,
  getResponseGuardStats,
  guardPlainText,
  guardToolResult,
  resetResponseGuardState,
} from "../src/response_guard.js";

process.env.MAC_MCP_QUIET_GUARD = "1";

// 1. Plain text head truncation
resetResponseGuardState();
const bigSearch = "match line\n".repeat(2000);
const guardedSearch = guardPlainText(bigSearch, "search_files", { now: 1_000_000 });
assert.ok(guardedSearch.length < 10_500, `search_files should be capped ~10k, got ${guardedSearch.length}`);
assert.ok(guardedSearch.includes("[truncated"), "head truncation marker expected");
assert.ok(guardedSearch.includes("[MCP-Guard]"), "next-step hint expected");

// 2. Shell output uses head-tail preservation
resetResponseGuardState();
const bigShell = `START_MARKER\n${"x".repeat(20_000)}\nEND_ERROR_STACK`;
const guardedShell = guardPlainText(bigShell, "run_shell", { now: 1_000_000 });
assert.ok(guardedShell.startsWith("START_MARKER"), "head preserved");
assert.ok(guardedShell.includes("END_ERROR_STACK"), "tail error stack preserved");
assert.ok(guardedShell.includes("omitted"), "middle omission marker expected");

// 3. JSON payloads are never mutated (keep JSON.parse intact)
resetResponseGuardState();
const bigJson = JSON.stringify({ ok: true, blob: "z".repeat(25_000) });
const guardedJson = guardPlainText(bigJson, "find_symbol_refs", { now: 1_000_000 });
assert.equal(guardedJson, bigJson, "JSON payload must remain intact");
assert.equal(JSON.parse(guardedJson).ok, true);

// 4. Rolling 30-min window soft warning at >= 80k chars
resetResponseGuardState();
let now = 2_000_000;
for (let i = 0; i < 4; i += 1) {
  guardPlainText("a".repeat(20_000), "read_file", { now: now + i * 1000 });
}
const stats = getResponseGuardStats(now + 5000);
assert.ok(stats.total_chars >= GLOBAL_GUARD_LIMITS.windowWarnChars);
const warned = guardToolResult("read_file", {
  content: [{ type: "text", text: "small file" }],
}, { now: now + 6000 });
assert.ok(warned.content[0].text.includes("[Token-Guard]"), "soft session warning appended once window >= 80k");

// After 31 minutes, window expires and warning disappears
const later = guardToolResult("read_file", {
  content: [{ type: "text", text: "small file" }],
}, { now: now + 31 * 60 * 1000 });
assert.ok(!later.content[0].text.includes("[Token-Guard]"), "expired window should not warn");

console.log("response_guard.test.js: all assertions passed");
