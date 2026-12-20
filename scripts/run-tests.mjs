// Sequential test runner: runs every file (does not stop at first failure)
// and, on GitHub Actions, emits ::error:: annotations with the failure tail
// so failures are visible in the annotations API without log access.
import { spawnSync } from "node:child_process";

const groups = {
  core: ["platform","quota_health","shared_modules","hot_signing","audit","desktop","terminal","cooperation","cooperation_hud","news","doctor_snapshot","quota_alerts","feedback","queue_features","harness","tool_profile","ui_assertions","phase4","phase5_worktree","queue_automation","providers"],
  mac: ["smoke","oauth","tunnel_pin_research","coding_tools","control_profile_trace"],
};
const group = process.argv[2] || "core";
const files = (groups[group] || []).map((n) => `test/${n}.test.js`);
if (!files.length) { console.error(`unknown test group: ${group}`); process.exit(2); }

let failed = [];
for (const file of files) {
  console.log(`\n=== ${file} ===`);
  const res = spawnSync(process.execPath, [file], { encoding: "utf8", env: process.env });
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
console.log(`\n${group}: ${files.length - failed.length}/${files.length} passed${failed.length ? `; failed: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
