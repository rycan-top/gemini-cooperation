import assert from "node:assert/strict";
import {
  DEV_CODING_TOOLS,
  buildWriteFooter,
  checkGuardrails,
  distillLog,
  matchEdit,
  runVerifyCommand,
} from "../src/harness.js";

// dev-coding allowlist: core coding loop present, heavy modules absent
for (const name of ["edit_file", "write_file", "read_file", "batch_read_files", "search_files", "apply_patch", "run_shell", "get_active_workspace", "project_tree", "file_outline", "get_git_review_summary", "read_handoff", "write_handoff", "diagnose_changes"]) {
  assert.ok(DEV_CODING_TOOLS.has(name), `dev-coding should include ${name}`);
}
for (const name of ["take_screenshot", "queue_add", "open_terminal_session", "start_gemini_research", "set_clipboard"]) {
  assert.ok(!DEV_CODING_TOOLS.has(name), `dev-coding should exclude ${name}`);
}
assert.ok(DEV_CODING_TOOLS.size <= 24, "dev-coding stays lean");

// guardrails: sensitive files blocked, .env.example allowed
assert.ok(checkGuardrails("read_file", { path: "/proj/.env" }));
assert.ok(checkGuardrails("read_file", { path: "/proj/.env.local" }));
assert.equal(checkGuardrails("read_file", { path: "/proj/.env.example" }), null);
assert.ok(checkGuardrails("read_file", { path: "~/.ssh/id_ed25519" }));
assert.equal(checkGuardrails("read_file", { path: "~/.ssh/id_ed25519.pub" }), null);
assert.ok(checkGuardrails("write_file", { path: "/proj/.git/config" }));
assert.ok(checkGuardrails("edit_file", { edits: [{ path: "src/.env", old_text: "a", new_text: "b" }] }));
assert.equal(checkGuardrails("read_file", { path: "/proj/src/index.js" }), null);

// guardrails: workspace escape via relative traversal
assert.ok(checkGuardrails("read_file", { path: "../outside.txt" }, { workspaceDir: "/proj" }));
assert.equal(checkGuardrails("read_file", { path: "src/index.js" }, { workspaceDir: "/proj" }), null);
assert.equal(checkGuardrails("read_file", { path: "/elsewhere/file.txt" }, { workspaceDir: "/proj" }), null);

// guardrails: dangerous commands blocked, normal git push allowed
assert.ok(checkGuardrails("run_shell", { command: "rm -rf /" }));
assert.ok(checkGuardrails("run_shell", { command: "git push --force origin main" }));
assert.ok(checkGuardrails("run_shell", { command: "git reset --hard origin/main" }));
assert.equal(checkGuardrails("run_shell", { command: "git push origin main" }), null);
assert.equal(checkGuardrails("run_shell", { command: "git push --force-with-lease origin main" }), null);
assert.equal(checkGuardrails("run_shell", { command: "rm -rf node_modules" }), null);
assert.equal(checkGuardrails("run_shell", { command: "npm test" }), null);

// footer: short, path rule matched
const footer = buildWriteFooter({ paths: ["src/app.css"], verifyStatus: "passed (exit 0)" });
assert.ok(footer.split("\n").length <= 3);
assert.ok(footer.includes("select"));
assert.ok(footer.includes("passed"));
const swiftFooter = buildWriteFooter({ paths: ["App.swift"] });
assert.ok(swiftFooter.includes("Swift"));

// matchEdit tier 1 exact + ambiguity
let r = matchEdit("a\nb\nc\n", "b", "B");
assert.equal(r.ok, true); assert.equal(r.mode, "exact"); assert.equal(r.line, 2);
assert.equal(r.content, "a\nB\nc\n");
r = matchEdit("x\nx\n", "x", "y");
assert.equal(r.ok, false);
r = matchEdit("x\nx\n", "x", "y", { replaceAll: true });
assert.equal(r.ok, true); assert.equal(r.count, 2);

// tier 2 whitespace-normalized (extra indentation in old_text)
r = matchEdit("function f() {\n  return 1;\n}\n", "    return 1;", "  return 2;");
assert.equal(r.ok, true); assert.equal(r.mode, "whitespace_normalized"); assert.equal(r.line, 2);
assert.ok(r.content.includes("return 2;"));

// tier 3 fuzzy: one small typo across 3 lines, unique winner
const src = ["const alpha = computeAlpha(input);", "const beta = computeBeta(alpha);", "return alpha + beta;", "const other = 1;"].join("\n");
const oldFuzzy = ["const alpha = computeAlpha(input);", "const beta = computeBeta(alpha);", "return alpha + betaa;"].join("\n");
r = matchEdit(src, oldFuzzy, "return alpha + beta + 1;");
assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.mode, "fuzzy"); assert.equal(r.line, 1);

// fuzzy refuses when nothing is close
r = matchEdit(src, "zzz\nyyy\nxxx", "nope");
assert.equal(r.ok, false);
// short search never fuzzes
r = matchEdit("hello world\n", "hello wurld", "hi");
assert.equal(r.ok, false);

// distillLog keeps error lines, caps length
const longLog = Array.from({ length: 500 }, (_, i) => (i === 250 ? "Error: boom happened" : `line ${i}`)).join("\n");
const distilled = distillLog(longLog);
assert.ok(distilled.includes("Error: boom happened"));
assert.ok(distilled.split("\n").length <= 40);

// runVerifyCommand pass/fail
const okRes = await runVerifyCommand("node -e \"process.exit(0)\"", { cwd: process.cwd() });
assert.equal(okRes.passed, true); assert.equal(okRes.exitCode, 0);
const badRes = await runVerifyCommand("node -e \"console.error('Error: nope'); process.exit(3)\"", { cwd: process.cwd() });
assert.equal(badRes.passed, false); assert.equal(badRes.exitCode, 3);
assert.ok(badRes.output.includes("Error: nope"));

console.log("harness.test.js: all assertions passed");
