import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets, appendAuditLog } from "../src/audit.js";

const secretKey = "sk-1234567890abcdef1234567890";
const bearer = "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload123456";
const privateKey = "-----BEGIN PRIVATE KEY-----\nabcdefghij\n-----END PRIVATE KEY-----";

const redacted = redactSecrets(`token=${secretKey} auth=${bearer} key=${privateKey}`);
assert.ok(!redacted.includes("1234567890abcdef"));
assert.ok(!redacted.includes("payload123456"));
assert.ok(!redacted.includes("abcdefghij"));
assert.ok(redacted.includes("[REDACTED]"));
assert.ok(redacted.includes("[REDACTED_TOKEN]"));
assert.ok(redacted.includes("[REDACTED_PRIVATE_KEY]"));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-mcp-audit-"));
const logPath = path.join(tmpDir, "audit.jsonl");

appendAuditLog(
  {
    tool: "run_shell",
    args: { command: `curl -H "Authorization: ${bearer}" https://example.com` },
    ok: true,
    durationMs: 12,
  },
  logPath,
);

const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
assert.equal(lines.length, 1);
const parsed = JSON.parse(lines[0]);
assert.equal(parsed.tool, "run_shell");
assert.equal(parsed.ok, true);
assert.ok(!parsed.args.command.includes("payload123456"));
assert.ok(parsed.args.command.includes("[REDACTED_TOKEN]"));

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("ALL AUDIT TESTS PASSED!");
