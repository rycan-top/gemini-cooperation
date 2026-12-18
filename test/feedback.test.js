import assert from "node:assert/strict";
import { buildFeedbackReport, redactSensitive } from "../src/cooperation/feedback.js";

assert.equal(redactSensitive("mail me at a.b@example.com please"), "mail me at [email] please");
assert.ok(!redactSensitive("token: abc123secret").includes("abc123secret"));
assert.ok(!redactSensitive("/Users/can/project/file.js").includes("/Users/can"));
assert.ok(!redactSensitive("C:\\Users\\can\\file.js").includes("can\\file"));

const report = buildFeedbackReport({
  version: "1.5.1",
  platform: "darwin",
  arch: "arm64",
  node: "v22.0.0",
  osRelease: "24.0.0",
  now: new Date("2026-12-18T00:00:00Z"),
  recentEvents: [{ ts: "2026-12-18T00:00:00Z", tool: "shell", error: "failed for user@example.com" }],
});
assert.ok(report.includes("版本: 1.5.1"));
assert.ok(report.includes("darwin arm64"));
assert.ok(!report.includes("user@example.com"));
assert.ok(report.includes("问题描述"));

const empty = buildFeedbackReport({});
assert.ok(empty.includes("无最近事件记录"));
assert.ok(empty.includes("请补充"), "empty description keeps the fill-in placeholder");

const withDesc = buildFeedbackReport({
  version: "1.5.2",
  description: "队列页 @ 列表发糊，联系 me@example.com，token: abc123secret",
  recentEvents: [],
});
assert.ok(withDesc.includes("队列页 @ 列表发糊"), "user description is included verbatim");
assert.ok(!withDesc.includes("me@example.com"), "description is redacted like the rest");
assert.ok(!withDesc.includes("abc123secret"), "secrets in description are redacted");
assert.ok(!withDesc.includes("请补充"), "placeholder is replaced once description is given");

const longDesc = buildFeedbackReport({ description: "x".repeat(9000) });
assert.ok(longDesc.length < 6000, "overlong description is capped");

console.log("feedback.test.js PASSED");
