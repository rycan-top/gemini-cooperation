// Sequential test runner: runs every file (does not stop at first failure)
// and, on GitHub Actions, emits ::error:: annotations with the failure tail
// so failures are visible in the annotations API without log access.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const groups = {
  core: ["platform","quota_health","shared_modules","hot_signing","audit","desktop","terminal","cooperation","cooperation_hud","news","doctor_snapshot","quota_alerts","feedback","queue_features","harness","tool_profile","response_guard","schema_lock","ui_assertions","phase4","phase5_worktree","queue_automation","providers","entitlement_telemetry","local_agents","hosts","windows_compat","i18n","tunnel_watchdog_b1","quota_unified_b2","b3_deletions_migration","b4_existing_auto_providers","b5_manual_to_auto","b6_official_cli_group","b7_bailian_grok","b8_optin_zen","b9_networking_options","batch_wait_tools"],
  mac: ["smoke","oauth","tunnel_pin_research","coding_tools","control_profile_trace"],
};
const group = process.argv[2] || "core";
const files = (groups[group] || []).map((n) => `test/${n}.test.js`);
if (!files.length) { console.error(`unknown test group: ${group}`); process.exit(2); }

// Hermetic sandbox dir so NO test can ever pollute the user's real ~/.gemini-cooperation/.env or audit.jsonl!
const testSandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gc-test-runner-"));
let failed = [];
try {
  for (const file of files) {
    console.log(`\n=== ${file} ===`);
    const childEnv = {
      ...process.env,
      GEMINI_COOPERATION_ENV_FILE: path.join(testSandbox, "env"),
      MAC_MCP_AUDIT_LOG: path.join(testSandbox, "audit.jsonl"),
      GC_DISABLE_HOST_KEYCHAIN: "1",
      MAC_MCP_DISABLE_NOTIFY: "1",
      GC_DISABLE_QUOTA_NOTIFY: "1",
    };
    delete childEnv.MAC_MCP_ALLOWED_DIRS;
    const res = spawnSync(process.execPath, [file], { encoding: "utf8", env: childEnv });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.status !== 0) {
      failed.push(file);
      if (process.env.GITHUB_ACTIONS) {
        const errLines = (res.stderr || "").trim().split("\n").filter((l) => !l.startsWith("warning:") && !l.includes("ExperimentalWarning") && !l.includes("trace-warnings")); const outLines = (res.stdout || "").trim().split("\n"); const tail = ["STDERR:", ...errLines.slice(-30), "STDOUT tail:", ...outLines.slice(-10)].join("\n").replace(/%/g, "%25").replace(/\r/g, "").replace(/\n/g, "%0A");
        console.log(`::error title=${file} failed::${tail}`);
      }
    }
  }
} finally {
  fs.rmSync(testSandbox, { recursive: true, force: true });
}
console.log(`\n${group}: ${files.length - failed.length}/${files.length} passed${failed.length ? `; failed: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
