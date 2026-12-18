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

console.log("feedback.test.js PASSED");
