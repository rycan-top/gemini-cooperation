import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { checkForHotUpdate, checkForUpdates, getCurrentAppVersion } from "../src/cooperation/updater.js";

test("hot-bundle manifest Ed25519 signing and verification (valid & tampered)", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" });
  const publicDer = publicKey.export({ format: "der", type: "spki" });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hot-sign-test-"));
  try {
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const script = path.join(repoRoot, "scripts", "build-hot-bundle.mjs");

    // Run build-hot-bundle in a temporary cwd copy or check dist output via env
    execFileSync(process.execPath, [script], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOT_VERSION: "1.5.1-test",
        HOT_BUILD: "test-build-001",
        HOT_BUNDLE_SIGNING_KEY: privatePem,
      },
      stdio: "pipe",
    });

    const manifestPath = path.join(repoRoot, "dist", "hot-manifest.json");
    const bundlePath = path.join(repoRoot, "dist", "hot-bundle.tar.gz");
    assert.ok(fs.existsSync(manifestPath));
    assert.ok(fs.existsSync(bundlePath));

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const bundleSize = fs.statSync(bundlePath).size;
    assert.ok(bundleSize < 850 * 1024, `hot-bundle should stay slim (<850 KB), got ${(bundleSize / 1024).toFixed(1)} KB`);
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(bundlePath)).digest("hex");
    assert.equal(manifest.sha256, actualSha);
    assert.equal(manifest.signature_algorithm, "ed25519");
    assert.ok(typeof manifest.signature === "string" && manifest.signature.length > 0);

    const payload = Buffer.from(`${manifest.version}\n${manifest.build}\n${manifest.sha256}`, "utf8");
    const sigBuf = Buffer.from(manifest.signature, "base64");
    const pubKeyObj = crypto.createPublicKey({ key: publicDer, format: "der", type: "spki" });

    // Valid signature passes
    assert.equal(crypto.verify(null, payload, pubKeyObj, sigBuf), true);

    // Tampered sha256 fails verification
    const tamperedPayload = Buffer.from(`${manifest.version}\n${manifest.build}\n${"0".repeat(64)}`, "utf8");
    assert.equal(crypto.verify(null, tamperedPayload, pubKeyObj, sigBuf), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hot-update skips older/equal remote build when GCBundledBuild is newer (no reload loop)", async () => {
  const curVer = getCurrentAppVersion();
  let servedBuild = "20261219155953-4516fda8";
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      version: curVer,
      build: servedBuild,
      min_shell_version: "1.5.1",
      bundle_url: "https://example.com/hot-bundle.tar.gz",
      sha256: "a".repeat(64),
      size_bytes: 123456,
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const manifestUrl = `http://127.0.0.1:${port}/hot-manifest.json`;

  const prevEnv = {
    GEMINI_COOPERATION_SHELL_VERSION: process.env.GEMINI_COOPERATION_SHELL_VERSION,
    GEMINI_COOPERATION_BUNDLED_BUILD: process.env.GEMINI_COOPERATION_BUNDLED_BUILD,
    GEMINI_COOPERATION_HOT_ACTIVE: process.env.GEMINI_COOPERATION_HOT_ACTIVE,
    GEMINI_COOPERATION_HOT_BUILD: process.env.GEMINI_COOPERATION_HOT_BUILD,
    GEMINI_COOPERATION_HOT_META_PATH: process.env.GEMINI_COOPERATION_HOT_META_PATH,
  };
  try {
    process.env.GEMINI_COOPERATION_SHELL_VERSION = curVer;
    process.env.GEMINI_COOPERATION_BUNDLED_BUILD = "20261219163919-b12f7bac";
    process.env.GEMINI_COOPERATION_HOT_ACTIVE = "0";
    process.env.GEMINI_COOPERATION_HOT_BUILD = "";
    process.env.GEMINI_COOPERATION_HOT_META_PATH = "";

    // Older remote build than bundled build -> MUST NOT trigger hot update
    const older = await checkForHotUpdate({ manifestUrl });
    assert.equal(older.has_hot_update, false);
    assert.equal(older.status, "up_to_date");

    // Equal remote build -> MUST NOT trigger hot update
    servedBuild = "20261219163919-b12f7bac";
    const equal = await checkForHotUpdate({ manifestUrl });
    assert.equal(equal.has_hot_update, false);

    // Strictly newer remote build -> triggers hot update
    servedBuild = "20261219180000-deadbeef";
    const newer = await checkForHotUpdate({ manifestUrl });
    assert.equal(newer.has_hot_update, true);
    assert.equal(newer.status, "hot_update_available");

    // Shell guards also present in Swift sources
    const repoRoot = path.resolve(import.meta.dirname, "..");
    const engineSwift = fs.readFileSync(path.join(repoRoot, "apps/gemini-cooperation-menubar/engine_process.swift"), "utf8");
    const updaterSwift = fs.readFileSync(path.join(repoRoot, "apps/gemini-cooperation-menubar/updater_shell.swift"), "utf8");
    assert.ok(engineSwift.includes("GEMINI_COOPERATION_BUNDLED_BUILD"), "engine passes bundled build to Node");
    assert.ok(updaterSwift.includes("build <= bundledBuild"), "shell refuses applying stale hot bundle");
    assert.ok(updaterSwift.includes("activeResolved.hotBuild"), "shell deduplicates hot update against active hotBuild (decoupled from semver)");
    assert.ok(updaterSwift.includes("/api/cooperation/updates/hot"), "menu bar fallback update check also queries hot updates");
  } finally {
    server.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("checkForUpdates distinguishes hot-synced latest vs older shell (no duplicate 1.5.6 update confusion)", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/xml" });
    res.end(`<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel><item>
    <title>v1.5.6</title>
    <sparkle:shortVersionString>1.5.6</sparkle:shortVersionString>
    <sparkle:version>1.5.6</sparkle:version>
    <enclosure url="https://example.com/app-1.5.6.dmg" length="1000" type="application/octet-stream" />
  </item></channel>
</rss>`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const appcastUrl = `http://127.0.0.1:${port}/appcast.xml`;

  const prevEnv = {
    GEMINI_COOPERATION_APP_VERSION: process.env.GEMINI_COOPERATION_APP_VERSION,
    GEMINI_COOPERATION_SHELL_VERSION: process.env.GEMINI_COOPERATION_SHELL_VERSION,
    GEMINI_COOPERATION_HOT_ACTIVE: process.env.GEMINI_COOPERATION_HOT_ACTIVE,
    GEMINI_COOPERATION_HOT_BUILD: process.env.GEMINI_COOPERATION_HOT_BUILD,
    GEMINI_COOPERATION_HOT_META_PATH: process.env.GEMINI_COOPERATION_HOT_META_PATH,
  };
  try {
    // Shell is 1.5.5, hot-update already upgraded running code to 1.5.6:
    // Shell update MUST still trigger has_update=true so 3 blue dots stay consistent with shell_version.
    process.env.GEMINI_COOPERATION_APP_VERSION = "1.5.6";
    process.env.GEMINI_COOPERATION_SHELL_VERSION = "1.5.5";
    process.env.GEMINI_COOPERATION_HOT_ACTIVE = "1";
    process.env.GEMINI_COOPERATION_HOT_BUILD = "20261220120000-abc";
    process.env.GEMINI_COOPERATION_HOT_META_PATH = "";

    const res = await checkForUpdates({ appcastUrl, currentVersion: "1.5.6" });
    assert.equal(res.has_update, true);
    assert.equal(res.shell_behind, true);
    assert.equal(res.status, "update_available");
    assert.ok(res.message.includes("发现新版本 v1.5.6"));

    // Both shell and running are 1.5.6 -> clean up_to_date
    process.env.GEMINI_COOPERATION_SHELL_VERSION = "1.5.6";
    process.env.GEMINI_COOPERATION_HOT_ACTIVE = "0";
    const upToDate = await checkForUpdates({ appcastUrl, currentVersion: "1.5.6" });
    assert.equal(upToDate.has_update, false);
    assert.equal(upToDate.status, "up_to_date");
    assert.ok(upToDate.message.includes("当前已是最新版本"));
  } finally {
    server.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("checkForHotUpdate respects on-disk .hot-meta.json to prevent duplicate hot updates", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hot-meta-idempotent-"));
  const metaPath = path.join(tmpDir, ".hot-meta.json");
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      version: "1.5.7",
      build: "20261221120000-abcdef12",
      min_shell_version: "1.5.1",
      bundle_url: "https://example.com/hot-bundle.tar.gz",
      sha256: "b".repeat(64),
      size_bytes: 204800,
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const manifestUrl = `http://127.0.0.1:${port}/hot-manifest.json`;

  const prevEnv = {
    GEMINI_COOPERATION_APP_VERSION: process.env.GEMINI_COOPERATION_APP_VERSION,
    GEMINI_COOPERATION_SHELL_VERSION: process.env.GEMINI_COOPERATION_SHELL_VERSION,
    GEMINI_COOPERATION_HOT_ACTIVE: process.env.GEMINI_COOPERATION_HOT_ACTIVE,
    GEMINI_COOPERATION_HOT_BUILD: process.env.GEMINI_COOPERATION_HOT_BUILD,
    GEMINI_COOPERATION_BUNDLED_BUILD: process.env.GEMINI_COOPERATION_BUNDLED_BUILD,
  };
  try {
    // Simulate older shell (1.5.6) whose env hasn't restarted yet, but disk already has 1.5.7 applied
    process.env.GEMINI_COOPERATION_APP_VERSION = "1.5.6";
    process.env.GEMINI_COOPERATION_SHELL_VERSION = "1.5.6";
    process.env.GEMINI_COOPERATION_HOT_ACTIVE = "0";
    process.env.GEMINI_COOPERATION_HOT_BUILD = "";
    process.env.GEMINI_COOPERATION_BUNDLED_BUILD = "20261219100000-old11111";

    fs.writeFileSync(metaPath, JSON.stringify({
      version: "1.5.7",
      build: "20261221120000-abcdef12",
      sha256: "b".repeat(64),
    }));

    const res = await checkForHotUpdate({ manifestUrl, hotMetaPath: metaPath });
    assert.equal(res.has_hot_update, false, "must not re-trigger hot update when disk .hot-meta.json already matches");
    assert.equal(res.status, "up_to_date");

    // If .boot-failed exists, disk meta must be ignored so recovery update can proceed
    fs.writeFileSync(path.join(tmpDir, ".boot-failed"), "exit=1\n");
    const retryRes = await checkForHotUpdate({ manifestUrl, hotMetaPath: metaPath });
    assert.equal(retryRes.has_hot_update, true, "broken hot-server (.boot-failed) should allow re-applying");
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
