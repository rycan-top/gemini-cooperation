#!/usr/bin/env node
/**
 * Build a lightweight hot-update bundle (`dist/hot-bundle.tar.gz` + `dist/hot-manifest.json`)
 * containing only `src/`, `package.json`, `bin/`, and `extensions/` (~300-500 KB).
 * Node runtime & `node_modules` stay in the installed `.app` bundle, so updates apply in ~1s
 * without replacing `/Applications/Gemini Cooperation.app`, triggering Gatekeeper, or losing TCC permissions.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(REPO_ROOT, "dist");

function gitOut(args, fallback = "") {
  try {
    return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return fallback;
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
const version = String(process.env.HOT_VERSION || pkg.version || "1.5.1").replace(/^v/, "");
const minShellVersion = String(process.env.HOT_MIN_SHELL_VERSION || "1.5.1").replace(/^v/, "");
const repoSlug = String(process.env.COOPERATION_GITHUB_REPO || "rycan-top/gemini-cooperation").trim();
const hotTag = String(process.env.HOT_RELEASE_TAG || "hot-latest").trim();

const commitFull = gitOut(["rev-parse", "HEAD"], "local");
const commitShort = commitFull.slice(0, 8);
const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
const build = String(process.env.HOT_BUILD || `${stamp}-${commitShort}`);
const notes = String(process.env.HOT_NOTES || gitOut(["log", "-1", "--pretty=%s"], `Hot update ${version}`)).slice(0, 300);

fs.mkdirSync(DIST_DIR, { recursive: true });

const includeItems = ["package.json", "src", "bin", "extensions"].filter((rel) =>
  fs.existsSync(path.join(REPO_ROOT, rel))
);

const bundleName = "hot-bundle.tar.gz";
const bundlePath = path.join(DIST_DIR, bundleName);
const manifestPath = path.join(DIST_DIR, "hot-manifest.json");

execFileSync(
  "tar",
  ["-czf", bundlePath, "--exclude=.DS_Store", "--exclude=*.map", "-C", REPO_ROOT, ...includeItems],
  { stdio: "inherit" }
);

const buf = fs.readFileSync(bundlePath);
const sha256 = crypto.createHash("sha256").update(buf).digest("hex");

const manifest = {
  version,
  build,
  commit: commitShort,
  min_shell_version: minShellVersion,
  bundle_url: `https://github.com/${repoSlug}/releases/download/${hotTag}/${bundleName}`,
  sha256,
  size_bytes: buf.length,
  published_at: new Date().toISOString(),
  notes,
};

// Optional Ed25519 signature over "version\nbuild\nsha256". The private key
// lives only in the HOT_BUNDLE_SIGNING_KEY GitHub Secret; the app verifies
// with the matching public key baked into the native shell. Without the
// secret the manifest stays unsigned (legacy behaviour) so local builds work.
const signingKeyPem = String(process.env.HOT_BUNDLE_SIGNING_KEY || "").trim();
if (signingKeyPem) {
  const payload = Buffer.from(`${version}\n${build}\n${sha256}`, "utf8");
  const signature = crypto.sign(null, payload, crypto.createPrivateKey(signingKeyPem));
  manifest.signature_algorithm = "ed25519";
  manifest.signature = signature.toString("base64");
  console.log("Manifest signed with Ed25519 (HOT_BUNDLE_SIGNING_KEY).");
} else {
  console.log("HOT_BUNDLE_SIGNING_KEY not set; manifest left unsigned.");
}

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Built hot-update bundle: ${bundlePath} (${(buf.length / 1024).toFixed(1)} KB)`);
console.log(`SHA256: ${sha256}`);
console.log(`Manifest: ${manifestPath} (version=${version}, build=${build})`);
