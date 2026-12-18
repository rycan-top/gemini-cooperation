import assert from "node:assert/strict";
import test from "node:test";
import { isMacOS, resolveGit, resolveOsascript, resolveShell } from "../src/platform.js";

test("platform helpers: isMacOS", () => {
  assert.equal(isMacOS("darwin"), true);
  assert.equal(isMacOS("linux"), false);
});

test("platform helpers: resolveShell filters unsupported shells and respects platform fallback", () => {
  const existing = new Set(["/bin/zsh", "/bin/bash", "/bin/sh"]);
  const exists = (p) => existing.has(p);

  assert.equal(resolveShell({ env: { SHELL: "/opt/homebrew/bin/fish" }, platform: "darwin", existsSync: exists }), "/bin/zsh");
  assert.equal(resolveShell({ env: { SHELL: "/bin/bash" }, platform: "darwin", existsSync: exists }), "/bin/bash");
  assert.equal(resolveShell({ env: { SHELL: "/bin/zsh" }, platform: "linux", existsSync: exists }), "/bin/zsh");
  assert.equal(
    resolveShell({ env: {}, platform: "linux", existsSync: (p) => p === "/bin/bash" || p === "/bin/sh" }),
    "/bin/bash",
  );
  assert.equal(resolveShell({ env: {}, platform: "linux", existsSync: () => false }), "/bin/sh");
});

test("platform helpers: resolveGit and resolveOsascript", () => {
  assert.equal(resolveGit({ existsSync: () => true }), "/usr/bin/git");
  assert.equal(resolveGit({ existsSync: () => false }), "git");
  assert.equal(resolveOsascript({ platform: "linux", existsSync: () => true }), null);
  assert.equal(resolveOsascript({ platform: "darwin", existsSync: () => false }), "osascript");
});
