import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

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
