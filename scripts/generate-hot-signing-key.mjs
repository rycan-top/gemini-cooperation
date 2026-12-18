#!/usr/bin/env node
/**
 * Generate an Ed25519 keypair for hot-bundle signing.
 * - Put the PRIVATE key PEM into the GitHub Secret HOT_BUNDLE_SIGNING_KEY.
 * - Put the PUBLIC key (base64, raw 32 bytes) into HOT_BUNDLE_PUBLIC_KEY_B64
 *   in apps/gemini-cooperation-menubar/main.swift, then ship a new shell.
 * Never commit the private key.
 */
import crypto from "node:crypto";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const publicRaw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
console.log("HOT_BUNDLE_PUBLIC_KEY_B64 (bake into main.swift):");
console.log(publicRaw.toString("base64"));
console.log("\nHOT_BUNDLE_SIGNING_KEY (GitHub Secret, keep private):");
console.log(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
