#!/usr/bin/env node
/**
 * Sign a DMG with Sparkle EdDSA (plain Ed25519 over artifact bytes).
 * Usage: SPARKLE_PRIVATE_ED_KEY=... node scripts/sign-sparkle.mjs <sign_update_bin> <dmg>
 * sign_update_bin arg kept for workflow compatibility; signing is done in
 * pure Node crypto so binary path/argument quirks cannot break the release.
 * Prints signature=<base64> on stdout (for $GITHUB_OUTPUT).
 * Diagnostics go to stderr (stdout is redirected to $GITHUB_OUTPUT by the
 * workflow, so ::error:: on stdout would never reach the log/annotations).
 * Diagnostics contain only lengths/shape, never key material.
 */
import crypto from "node:crypto";
import fs from "node:fs";

const [, dmg] = process.argv.slice(2);
const raw = process.env.SPARKLE_PRIVATE_ED_KEY || "";

function fail(msg) {
  console.error(`::error title=Sparkle signing failed::${msg}`);
  process.exit(1);
}

if (!dmg) fail("usage: sign-sparkle.mjs <sign_update_bin> <dmg>");
if (!raw.trim()) { console.log("signature="); console.error("SPARKLE_PRIVATE_ED_KEY not set, skipping."); process.exit(0); }
if (!fs.existsSync(dmg)) fail(`DMG missing at ${dmg}`);

// Normalize common secret-paste formats and extract the Ed25519 seed.
// Accepted: base64 32-byte seed (44 chars), base64 64-byte seed||public
// (88 chars, what generate_keys -x exports), hex seed, PEM PKCS8,
// surrounding quotes, label lines ("Private key: ..."), literal \n escapes.
function extractSeed(input) {
  let v = String(input).trim().replace(/\\n/g, "\n");
  if (v.includes("BEGIN") && v.includes("PRIVATE KEY")) {
    try {
      const keyObj = crypto.createPrivateKey(v);
      const der = keyObj.export({ type: "pkcs8", format: "der" });
      return { seed: der.subarray(der.length - 32), format: "pem" };
    } catch { /* fall through to token scan */ }
  }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  const tokens = v.split(/[\s"',;]+/).filter(Boolean);
  // Prefer longest base64 token decoding to 64 bytes, then 32.
  const b64 = tokens.filter((t) => /^[A-Za-z0-9+/]+={0,2}$/.test(t) && t.length >= 40)
    .map((t) => ({ t, bytes: Buffer.from(t, "base64") }))
    .filter((x) => [32, 64].includes(x.bytes.length) && x.bytes.toString("base64").replace(/=+$/, "") === x.t.replace(/=+$/, ""))
    .sort((a, b) => b.bytes.length - a.bytes.length);
  if (b64.length) return { seed: b64[0].bytes.subarray(0, 32), format: `base64-${b64[0].bytes.length}B`, keyLen: b64[0].t.length };
  const hex = tokens.find((t) => /^[0-9a-fA-F]{64}$/.test(t) || /^[0-9a-fA-F]{128}$/.test(t));
  if (hex) return { seed: Buffer.from(hex.slice(0, 64), "hex"), format: "hex", keyLen: hex.length };
  return null;
}

const shape = `rawLen=${raw.trim().length} hasQuotes=${/["']/.test(raw)} hasNewline=${/\n/.test(raw.trim())} hasPemHeader=${raw.includes("BEGIN")}`;
const extracted = extractSeed(raw);
if (!extracted) {
  fail(`SPARKLE_PRIVATE_ED_KEY is not a recognizable Sparkle private key (${shape}). Expected exactly the single base64 line from the file exported by generate_keys -x (88 chars, or 44 for a bare seed), pasted alone: no label, no quotes, no PEM header.`);
}
console.error(`Sparkle key parsed: format=${extracted.format} ${shape}`);

const pkcs8 = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  extracted.seed,
]);
const privateKey = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
const data = fs.readFileSync(dmg);
const signature = crypto.sign(null, data, privateKey);
// Self-verify with derived public key before emitting.
const publicKey = crypto.createPublicKey(privateKey);
if (!crypto.verify(null, data, publicKey, signature)) fail("internal signature self-verification failed");
const pubB64 = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
// Pair check: when the workflow also passes SPARKLE_PUBLIC_ED_KEY (the key
// embedded in the app), it must be the public half of this private key.
// A mismatch (keys swapped, or from different generate_keys runs) would
// otherwise publish an update every installed app rejects as
// "improperly signed". Fail the release here instead. Public key material
// is not secret, but diagnostics still only report shape, never values.
const expectedPubRaw = process.env.SPARKLE_PUBLIC_ED_KEY || "";
if (expectedPubRaw.trim()) {
  let expected = expectedPubRaw.replace(/\s+/g, "");
  if ((expected.startsWith('"') && expected.endsWith('"')) || (expected.startsWith("'") && expected.endsWith("'"))) {
    expected = expected.slice(1, -1);
  }
  const expectedBytes = /^[A-Za-z0-9+/]+={0,2}$/.test(expected) ? Buffer.from(expected, "base64") : Buffer.alloc(0);
  if (expectedBytes.length !== 32) {
    fail(`SPARKLE_PUBLIC_ED_KEY is not a recognizable Sparkle public key (length=${expected.length}). Expected the 44-char base64 line printed by generate_keys, ending in "=". The 88-char value ending in "==" is the private key; do not put it here.`);
  }
  if (expectedBytes.toString("base64") !== pubB64) {
    fail("SPARKLE_PUBLIC_ED_KEY does not match SPARKLE_PRIVATE_ED_KEY (not the same keypair). Re-export both from the same generate_keys run; publishing now would make every installed app reject the update as improperly signed.");
  }
  console.error("Sparkle keypair check passed: public key matches private key.");
} else {
  console.error("SPARKLE_PUBLIC_ED_KEY not passed to signing step; keypair match not verified. Add it to the signing step env in release.yml to enable the check.");
}
console.error(`Sparkle EdDSA signature generated (derived public key length=${pubB64.length}).`);
console.log(`signature=${signature.toString("base64")}`);
