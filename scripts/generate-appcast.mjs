#!/usr/bin/env node
/**
 * Generate a Sparkle 2-compatible appcast.xml (and optional SHA256SUMS.txt)
 * for macOS DMG releases hosted on GitHub Releases.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SPARKLE_NS_HOST = "www.andymatuschak.org";
const SPARKLE_XMLNS = `http://${SPARKLE_NS_HOST}/xml-namespaces/sparkle`;
const DC_XMLNS = "http://purl.org/dc/elements/1.1/";

function parseArgs(argv) {
  const args = {
    repo: "rycan-top/gemini-cooperation",
    minOs: "13.0",
    title: "Gemini Cooperation",
    notes: "",
    edSignature: process.env.SPARKLE_ED_SIGNATURE || "",
    checksums: "",
    output: "dist/appcast.xml",
    dmg: "",
    version: "",
    buildNumber: "",
    url: "",
    pubDate: new Date().toUTCString(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--version" && v) { args.version = v.replace(/^v/, ""); i += 1; }
    else if (k === "--build" && v) { args.buildNumber = v; i += 1; }
    else if (k === "--dmg" && v) { args.dmg = v; i += 1; }
    else if (k === "--output" && v) { args.output = v; i += 1; }
    else if (k === "--repo" && v) { args.repo = v; i += 1; }
    else if (k === "--url" && v) { args.url = v; i += 1; }
    else if (k === "--ed-signature" && v) { args.edSignature = v; i += 1; }
    else if (k === "--min-os" && v) { args.minOs = v; i += 1; }
    else if (k === "--notes" && v) { args.notes = v; i += 1; }
    else if (k === "--notes-file" && v) {
      if (fs.existsSync(v)) args.notes = fs.readFileSync(v, "utf8");
      i += 1;
    } else if (k === "--checksums" && v) { args.checksums = v; i += 1; }
    else if (k === "--pub-date" && v) { args.pubDate = v; i += 1; }
  }
  return args;
}

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeCdata(str) {
  return String(str || "").replace(/\]\]>/g, "]]]]><![CDATA[>");
}

function notesToSimpleHtml(notes, version) {
  const clean = String(notes || "").trim();
  if (!clean) {
    return `<p>Gemini Cooperation v${escapeXml(version)} macOS 独立安装镜像。</p>`;
  }
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const bullet = line.replace(/^[-*•]\s+/, "");
    items.push(`<li>${escapeXml(bullet)}</li>`);
  }
  return `<ul>${items.join("")}</ul>`;
}

export function buildAppcastXml({
  title = "Gemini Cooperation",
  repo = "rycan-top/gemini-cooperation",
  version,
  buildNumber,
  dmgUrl,
  lengthBytes,
  edSignature = "",
  sha256 = "",
  minOs = "13.0",
  notes = "",
  pubDate = new Date().toUTCString(),
}) {
  const cleanVer = String(version || "").replace(/^v/, "").trim();
  if (!cleanVer) throw new Error("Missing required version for appcast.xml");
  const cleanBuild = String(buildNumber || cleanVer).trim();
  const sigAttr = edSignature ? `\n        sparkle:edSignature="${escapeXml(edSignature.trim())}"` : "";
  const shaNote = sha256 ? `<p><strong>SHA-256:</strong> <code>${escapeXml(sha256)}</code></p>` : "";
  const htmlDesc = `${notesToSimpleHtml(notes, cleanVer)}${shaNote}`;
  const repoUrl = `https://github.com/${repo}`;
  const releaseNotesUrl = `${repoUrl}/releases/tag/v${cleanVer}`;

  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="${SPARKLE_XMLNS}" xmlns:dc="${DC_XMLNS}">
  <channel>
    <title>${escapeXml(title)}</title>
    <link>${escapeXml(repoUrl)}</link>
    <description>${escapeXml(title)} macOS 应用更新源（Sparkle 2 兼容）</description>
    <language>zh-CN</language>
    <item>
      <title>v${escapeXml(cleanVer)}</title>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <link>${escapeXml(releaseNotesUrl)}</link>
      <sparkle:releaseNotesLink>${escapeXml(releaseNotesUrl)}</sparkle:releaseNotesLink>
      <sparkle:version>${escapeXml(cleanBuild)}</sparkle:version>
      <sparkle:shortVersionString>${escapeXml(cleanVer)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>${escapeXml(minOs)}</sparkle:minimumSystemVersion>
      <description><![CDATA[${escapeCdata(htmlDesc)}]]></description>
      <enclosure
        url="${escapeXml(dmgUrl)}"
        length="${Number(lengthBytes) || 0}"
        type="application/octet-stream"${sigAttr}
      />
    </item>
  </channel>
</rss>
`;
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.version) {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
    args.version = String(pkg.version || "1.5.1").replace(/^v/, "");
  }
  if (!args.dmg) {
    const defaultDmg = path.resolve(process.cwd(), "dist", `Gemini-Cooperation-${args.version}-arm64-standalone.dmg`);
    if (!fs.existsSync(defaultDmg)) {
      throw new Error(`DMG not found (pass --dmg <path>): ${defaultDmg}`);
    }
    args.dmg = defaultDmg;
  }
  const absDmg = path.resolve(args.dmg);
  if (!fs.existsSync(absDmg)) {
    throw new Error(`DMG file does not exist: ${absDmg}`);
  }
  const st = fs.statSync(absDmg);
  const sha256 = await sha256File(absDmg);
  const dmgFilename = path.basename(absDmg);
  const dmgUrl =
    args.url || `https://github.com/${args.repo}/releases/download/v${args.version}/${dmgFilename}`;

  const xml = buildAppcastXml({
    title: args.title,
    repo: args.repo,
    version: args.version,
    buildNumber: args.buildNumber || args.version,
    dmgUrl,
    lengthBytes: st.size,
    edSignature: args.edSignature,
    sha256,
    minOs: args.minOs,
    notes: args.notes,
    pubDate: args.pubDate,
  });

  const absOut = path.resolve(args.output);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, xml, "utf8");
  console.log(`Generated appcast: ${absOut} (v${args.version}, ${st.size} bytes, sha256=${sha256.slice(0, 12)}...)`);

  if (args.checksums) {
    const absSum = path.resolve(args.checksums);
    fs.mkdirSync(path.dirname(absSum), { recursive: true });
    fs.writeFileSync(absSum, `${sha256}  ${dmgFilename}\n`, "utf8");
    console.log(`Generated checksums: ${absSum}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`generate-appcast error: ${err.message}`);
    process.exit(1);
  });
}