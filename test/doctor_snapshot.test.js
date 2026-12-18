import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createFileSnapshot, listAllSnapshots, listFileSnapshots, rollbackFileSnapshot } from "../src/snapshot.js";
import { assertPathAllowed } from "../src/utils.js";
import { checkShellPolicy } from "../src/tools/shell.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(__dirname, "..");

// 1. Snapshot create / list / listAll / rollback
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-snap-"));
const snapDir = path.join(tmpRoot, "snaps");
const targetFile = path.join(tmpRoot, "config.txt");

await fs.writeFile(targetFile, "version=1\n", "utf8");
const snap1 = await createFileSnapshot(targetFile, snapDir);
assert.ok(snap1 && snap1.id);

await fs.writeFile(targetFile, "version=2\n", "utf8");
const list = await listFileSnapshots(targetFile, snapDir);
assert.equal(list.length, 1);

const allList = await listAllSnapshots(10, snapDir);
assert.equal(allList.length, 1);
assert.equal(allList[0].id, snap1.id);

const restored = await rollbackFileSnapshot(targetFile, null, snapDir);
assert.equal(restored.id, snap1.id);

const contentAfter = await fs.readFile(targetFile, "utf8");
assert.equal(contentAfter, "version=1\n");

// 2. Symlink escape protection in assertPathAllowed
const allowedDir = path.join(tmpRoot, "allowed");
const outsideDir = path.join(tmpRoot, "outside");
await fs.mkdir(allowedDir, { recursive: true });
await fs.mkdir(outsideDir, { recursive: true });
const secretFile = path.join(outsideDir, "secret.txt");
await fs.writeFile(secretFile, "top-secret", "utf8");
const escapeLink = path.join(allowedDir, "escape.txt");
let symlinkAvailable = true;
try {
  await fs.symlink(secretFile, escapeLink);
} catch (err) {
  // Environment gate only (e.g. Windows without symlink privilege / Developer Mode).
  if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
    symlinkAvailable = false;
    console.log("SKIP: symlink-escape section (symlink creation not permitted on this Windows host)");
  } else {
    throw err;
  }
}

if (symlinkAvailable) {
  const prevAllowed = process.env.MAC_MCP_ALLOWED_DIRS;
  try {
    process.env.MAC_MCP_ALLOWED_DIRS = allowedDir;
    assertPathAllowed(path.join(allowedDir, "new-file.txt"));
    assert.throws(
      () => assertPathAllowed(escapeLink),
      /Access denied/,
      "Symlink pointing outside MAC_MCP_ALLOWED_DIRS must be rejected",
    );
  } finally {
    if (prevAllowed === undefined) delete process.env.MAC_MCP_ALLOWED_DIRS;
    else process.env.MAC_MCP_ALLOWED_DIRS = prevAllowed;
  }
}

// 3. Shell safe mode & allowlist policy
const prevSafe = process.env.MAC_MCP_SAFE_MODE;
const prevAllow = process.env.MAC_MCP_SHELL_ALLOWLIST;
try {
  delete process.env.MAC_MCP_SAFE_MODE;
  delete process.env.MAC_MCP_SHELL_ALLOWLIST;
  assert.equal(checkShellPolicy("echo ok").allowed, true);

  process.env.MAC_MCP_SAFE_MODE = "1";
  assert.equal(checkShellPolicy("echo ok").allowed, false);

  delete process.env.MAC_MCP_SAFE_MODE;
  process.env.MAC_MCP_SHELL_ALLOWLIST = "git,node";
  assert.equal(checkShellPolicy("git status").allowed, true);
  assert.equal(checkShellPolicy("rm -rf /tmp/x").allowed, false);
  assert.equal(checkShellPolicy("git status && rm -rf /tmp/x").allowed, false);
} finally {
  if (prevSafe === undefined) delete process.env.MAC_MCP_SAFE_MODE;
  else process.env.MAC_MCP_SAFE_MODE = prevSafe;
  if (prevAllow === undefined) delete process.env.MAC_MCP_SHELL_ALLOWLIST;
  else process.env.MAC_MCP_SHELL_ALLOWLIST = prevAllow;
}

// 4. CLI --doctor mode
const { stdout } = await execFileAsync(process.execPath, [path.join(projectDir, "src", "index.js"), "--doctor"], {
  timeout: 15_000,
});
const doc = JSON.parse(stdout);
assert.equal(doc.ok, true);
assert.ok(doc.tunnels && "tailscale" in doc.tunnels);
assert.ok(doc.sandbox && "safeMode" in doc.sandbox);

await fs.rm(tmpRoot, { recursive: true, force: true });
console.log("ALL DOCTOR, SECURITY & SNAPSHOT TESTS PASSED!");
