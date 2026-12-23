import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEV_CODING_TOOLS,
  buildWriteFooter,
  checkGuardrails,
  distillAndPersistLog,
  distillLog,
  distillLogText,
  isSymbolDefinitionLine,
  matchEdit,
  rankSymbolMatches,
  runVerifyCommand,
  truncateSymbolLine,
} from "../src/harness.js";

// dev-coding allowlist: lean 15-tool core coding loop (low-freq tools accessible via invoke_tool)
for (const name of ["project_bootstrap", "edit_file", "write_file", "read_file", "batch_read_files", "search_files", "find_symbol_refs", "run_shell", "do_all_process", "project_tree", "file_outline", "get_git_review_summary", "diagnose_changes", "find_tools", "invoke_tool", "switch_tool_profile"]) {
  assert.ok(DEV_CODING_TOOLS.has(name), `dev-coding should include ${name}`);
}
for (const name of ["take_screenshot", "queue_add", "open_terminal_session", "set_clipboard", "apply_patch", "get_repo_map"]) {
  assert.ok(!DEV_CODING_TOOLS.has(name), `dev-coding should exclude ${name}`);
}
assert.equal(DEV_CODING_TOOLS.size, 16, "local coding tier is 16 tools (15 frozen core + switch_tool_profile)");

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

// distillLog: under threshold (80 lines / 4000 chars) returned verbatim
const shortLog = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
assert.equal(distillLogText(shortLog).distilled, false);
assert.equal(distillLogText(shortLog).text, shortLog);
assert.equal(distillLog("a\nb\n"), "a\nb\n");
// 81 lines crosses the line threshold even when short
const eightyOne = Array.from({ length: 81 }, (_, i) => `l${i}`).join("\n");
assert.equal(distillLogText(eightyOne).distilled, true);
// few lines but over 4000 chars crosses the char threshold
const fatLog = "x".repeat(4001);
const fat = distillLogText(fatLog);
assert.equal(fat.distilled, true);
assert.ok(fat.text.length <= 400, "single huge line is capped for display");

// distillLog keeps head + error context + tail, total lines bounded
const longLog = Array.from({ length: 500 }, (_, i) => (i === 250 ? "Error: boom happened" : `line ${i}`)).join("\n");
const distilled = distillLog(longLog);
assert.ok(distilled.includes("line 0"), "head kept");
assert.ok(distilled.includes("line 9"), "head is 10 lines");
assert.ok(distilled.includes("Error: boom happened"), "error line kept");
assert.ok(distilled.includes("line 248") && distilled.includes("line 252"), "error context +-2 kept");
assert.ok(!distilled.includes("line 247\n") && !distilled.includes("line 253\n"), "context stops at +-2");
assert.ok(distilled.includes("line 499"), "tail kept");
assert.ok(distilled.includes("line 475"), "tail is 25 lines");
assert.ok(!distilled.includes("line 100\n"), "middle non-error lines omitted");
assert.ok(distilled.includes("[omitted"), "omission markers present");
assert.ok(distilled.split("\n").length <= 10 + 40 + 25 + 4, "total lines controlled");

// error section capped at 40 lines even with errors everywhere
const errorStorm = Array.from({ length: 1000 }, (_, i) => (i % 10 === 0 ? `error: failure ${i}` : `line ${i}`)).join("\n");
const storm = distillLogText(errorStorm);
assert.equal(storm.errorLineCount, 100);
assert.ok(storm.text.split("\n").length <= 10 + 40 + 25 + 12, `storm lines bounded, got ${storm.text.split("\n").length}`);
// TS diagnostics and FAIL count as error lines
for (const probe of ["src/a.ts(1,2): error TS2304: Cannot find name", "FAIL test/foo.test.js", "AssertionError: expected 1", "Traceback (most recent call last):"]) {
  const log = [...Array.from({ length: 200 }, (_, i) => `filler ${i}`), probe, ...Array.from({ length: 200 }, (_, i) => `tail ${i}`)].join("\n");
  assert.ok(distillLog(log).includes(probe), `error probe kept: ${probe}`);
}

// distillAndPersistLog: full log saved, path appended; short log untouched
{
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "distill-logs-"));
  try {
    const short = distillAndPersistLog("hello\nworld", { label: "unit", logDir });
    assert.equal(short.distilled, false);
    assert.equal(short.logPath, null);
    assert.equal(short.text, "hello\nworld");
    assert.equal(fs.readdirSync(logDir).length, 0, "nothing persisted under threshold");

    const long = distillAndPersistLog(longLog, { label: "unit", logDir });
    assert.equal(long.distilled, true);
    assert.ok(long.logPath && long.logPath.startsWith(logDir), "full log path returned");
    assert.ok(long.text.includes(long.logPath), "path appended to returned text");
    assert.equal(fs.readFileSync(long.logPath, "utf8"), longLog, "persisted log is the full original");
  } finally {
    fs.rmSync(logDir, { recursive: true, force: true });
  }
}

// find_symbol_refs helpers: definition detection across languages
assert.ok(isSymbolDefinitionLine("export function add(a, b) {", "add"));
assert.ok(isSymbolDefinitionLine("export class Calculator {", "Calculator"));
assert.ok(isSymbolDefinitionLine("export const greet = (name) => name;", "greet"));
assert.ok(isSymbolDefinitionLine("const handler = async (req) => {", "handler"));
assert.ok(isSymbolDefinitionLine("def compute_total(items):", "compute_total"));
assert.ok(isSymbolDefinitionLine("func (s *Server) Start() error {", "Start"));
assert.ok(isSymbolDefinitionLine("type Config struct {", "Config"));
assert.ok(isSymbolDefinitionLine("struct Point {", "Point"));
assert.ok(isSymbolDefinitionLine("  mul(a, b) { return a * b; }", "mul"));
assert.ok(!isSymbolDefinitionLine("  return add(a, b);", "add"), "call site is not a definition");
assert.ok(!isSymbolDefinitionLine("const x = add;", "add"), "bare reference is not a definition");
assert.ok(!isSymbolDefinitionLine("export function addAll(a) {", "add"), "word boundary respected");

// ranking: definitions first, then file/line; long lines truncated to 160
{
  const ranked = rankSymbolMatches([
    { file: "/p/b.js", line: 3, text: "add(1, 2);" },
    { file: "/p/a.js", line: 9, text: "add(3, 4);" },
    { file: "/p/z.js", line: 1, text: "export function add(a, b) {" },
  ], "add");
  assert.equal(ranked[0].kind, "definition");
  assert.equal(ranked[0].file, "/p/z.js");
  assert.deepEqual(ranked.slice(1).map((m) => m.file), ["/p/a.js", "/p/b.js"]);
  assert.equal(truncateSymbolLine("y".repeat(300)).length, 160);
  assert.equal(truncateSymbolLine("short"), "short");
}

// runVerifyCommand pass/fail
const okRes = await runVerifyCommand("node -e \"process.exit(0)\"", { cwd: process.cwd() });
assert.equal(okRes.passed, true); assert.equal(okRes.exitCode, 0);
const badRes = await runVerifyCommand("node -e \"console.error('Error: nope'); process.exit(3)\"", { cwd: process.cwd() });
assert.equal(badRes.passed, false); assert.equal(badRes.exitCode, 3);
assert.ok(badRes.output.includes("Error: nope"));

// verify_cmd long output is distilled with the full log persisted
{
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-logs-"));
  const prevLogDir = process.env.GEMINI_COOPERATION_LOG_DIR;
  process.env.GEMINI_COOPERATION_LOG_DIR = logDir;
  try {
    const script = "for (let i = 0; i < 300; i++) console.log(i === 150 ? 'Error: verify boom' : 'vline ' + i); process.exit(1)";
    const res = await runVerifyCommand(`node -e "${script}"`, { cwd: process.cwd() });
    assert.equal(res.passed, false);
    assert.equal(res.distilled, true);
    assert.ok(res.output.includes("Error: verify boom"), "verify error line kept");
    assert.ok(res.output.includes("vline 299"), "verify tail kept");
    assert.ok(res.logPath && fs.existsSync(res.logPath), "verify full log persisted");
    assert.ok(fs.readFileSync(res.logPath, "utf8").includes("vline 100"), "full log has omitted middle");
  } finally {
    if (prevLogDir === undefined) delete process.env.GEMINI_COOPERATION_LOG_DIR;
    else process.env.GEMINI_COOPERATION_LOG_DIR = prevLogDir;
    fs.rmSync(logDir, { recursive: true, force: true });
  }
}

console.log("harness.test.js: all assertions passed");
