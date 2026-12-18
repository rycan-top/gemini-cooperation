#!/usr/bin/env node
/**
 * Sign a DMG with Sparkle's sign_update, normalizing the private key secret.
 * Usage: SPARKLE_PRIVATE_ED_KEY=... node scripts/sign-sparkle.mjs <sign_update_bin> <dmg>
 * Prints signature=<base64> (for $GITHUB_OUTPUT) on success.
 * On failure emits a ::error:: annotation with safe diagnostics only
 * (lengths / shape, never key material) so CI logs are readable via API.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const [signBin, dmg] = process.argv.slice(2);
const raw = process.env.SPARKLE_PRIVATE_ED_KEY || "";

function fail(msg) {
  console.log(`::error title=Sparkle signing failed::${msg}`);
  process.exit(1);
}

if (!signBin || !dmg) fail("usage: sign-sparkle.mjs <sign_update_bin> <dmg>");
if (!raw.trim()) { console.log("signature="); console.log("SPARKLE_PRIVATE_ED_KEY not set, skipping."); process.exit(0); }
if (!fs.existsSync(signBin)) fail(`sign_update binary missing at ${signBin}`);
if (!fs.existsSync(dmg)) fail(`DMG missing at ${dmg}`);

// Normalize common secret-paste formats: surrounding quotes, label lines
// (e.g. "Private key: ..."), literal \n escapes, embedded whitespace/newlines.
// Sparkle private key = base64 of 32-byte seed (44 chars) or 64-byte
// seed||public (88 chars), as exported by `generate_keys -x`.
function normalizeKey(input) {
  let v = String(input).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  v = v.replace(/\\n/g, "\n");
  const tokens = v.split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter((t) => /^[A-Za-z0-9+/=]+$/.test(t) && t.length >= 40);
  const candidate = tokens.sort((a, b) => b.length - a.length)[0] || v.replace(/\s+/g, "");
  return candidate.replace(/^["']|["']$/g, "");
}

const key = normalizeKey(raw);
let decodedLen = -1;
try { decodedLen = Buffer.from(key, "base64").length; } catch {}
const shape = `rawLen=${raw.trim().length} keyLen=${key.length} decodedBytes=${decodedLen} hasQuotes=${/["']/.test(raw)} hasNewline=${/\n/.test(raw.trim())}`;
if (![32, 64].includes(decodedLen)) {
  fail(`SPARKLE_PRIVATE_ED_KEY does not decode to 32/64 bytes (${shape}). Expected the base64 string exported by generate_keys -x, pasted alone with no label/quotes.`);
}

let out;
try {
  out = execFileSync(signBin, ["--ed-key-file", "-", dmg], { input: key, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
} catch (e) {
  const stderr = String(e.stderr || "").trim().slice(0, 300);
  fail(`sign_update exited ${e.status} (${shape}). stderr: ${stderr || "(empty)"}`);
}
const m = out.match(/sparkle:edSignature="([^"]+)"/);
if (!m) fail(`sign_update output had no edSignature (${shape}): ${out.slice(0, 200)}`);
console.log(`signature=${m[1]}`);
console.error("Sparkle EdDSA signature generated.");
