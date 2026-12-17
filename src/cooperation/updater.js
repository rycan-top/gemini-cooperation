import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, "..", "..", "package.json");

const DEFAULT_REPO = "rycan-top/gemini-cooperation";
const DEFAULT_APPCAST_URL = `https://github.com/${DEFAULT_REPO}/releases/latest/download/appcast.xml`;

export function getCurrentAppVersion() {
  const fromEnv = String(process.env.GEMINI_COOPERATION_APP_VERSION || "").trim().replace(/^v/, "");
  if (fromEnv) return fromEnv;
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
    return String(pkg.version || "1.5.1").trim().replace(/^v/, "");
  } catch {
    return "1.5.1";
  }
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || "0.0.0")
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => {
        const x = Number.parseInt(n, 10);
        return Number.isFinite(x) ? x : 0;
      });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function unescapeXml(s) {
  return String(s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripHtml(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .trim();
}

export function parseAppcastXml(xml) {
  const text = String(xml || "");
  const itemMatch = text.match(/<item\b[^>]*>([\s\S]*?)<\/item>/i);
  if (!itemMatch) return null;
  const item = itemMatch[1];

  const shortVerMatch = item.match(/<sparkle:shortVersionString>([^<]+)<\/sparkle:shortVersionString>/i);
  const verMatch = item.match(/<sparkle:version>([^<]+)<\/sparkle:version>/i);
  const titleMatch = item.match(/<title>([^<]+)<\/title>/i);
  const linkMatch = item.match(/<link>([^<]+)<\/link>/i);
  const notesLinkMatch = item.match(/<sparkle:releaseNotesLink>([^<]+)<\/sparkle:releaseNotesLink>/i);
  const pubMatch = item.match(/<pubDate>([^<]+)<\/pubDate>/i);
  const descMatch = item.match(/<description>([\s\S]*?)<\/description>/i);
  const encMatch = item.match(/<enclosure\b([^>]*?)\/?>/i);

  const encAttrs = encMatch ? encMatch[1] : "";
  const urlAttr = encAttrs.match(/\burl="([^"]+)"/i);
  const lenAttr = encAttrs.match(/\blength="(\d+)"/i);
  const sigAttr = encAttrs.match(/sparkle:edSignature="([^"]+)"/i);

  const rawVersion =
    shortVerMatch?.[1] ||
    verMatch?.[1] ||
    (titleMatch?.[1] || "").replace(/^v/i, "").trim();
  if (!rawVersion) return null;

  return {
    source: "appcast",
    version: unescapeXml(rawVersion).replace(/^v/i, "").trim(),
    build: unescapeXml(verMatch?.[1] || rawVersion).trim(),
    download_url: unescapeXml(urlAttr?.[1] || ""),
    release_url: unescapeXml(notesLinkMatch?.[1] || linkMatch?.[1] || `https://github.com/${DEFAULT_REPO}/releases`),
    size_bytes: lenAttr ? Number(lenAttr[1]) : 0,
    ed_signature: unescapeXml(sigAttr?.[1] || ""),
    published_at: unescapeXml(pubMatch?.[1] || ""),
    notes: descMatch ? stripHtml(descMatch[1]).slice(0, 800) : "",
  };
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Gemini-Cooperation-Updater",
        ...(opts.headers || {}),
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForUpdates({
  repo = process.env.COOPERATION_GITHUB_REPO || DEFAULT_REPO,
  appcastUrl = process.env.COOPERATION_APPCAST_URL || "",
  currentVersion = getCurrentAppVersion(),
} = {}) {
  const effectiveAppcastUrl =
    appcastUrl || `https://github.com/${repo}/releases/latest/download/appcast.xml`;
  const releasesPageUrl = `https://github.com/${repo}/releases`;
  const checkedAt = new Date().toISOString();

  // 1. Prefer Sparkle 2 appcast.xml
  let latest = null;
  let lastError = "";
  let notPublishedYet = false;

  try {
    const res = await fetchWithTimeout(effectiveAppcastUrl, {
      headers: { Accept: "application/rss+xml, application/xml, text/xml, */*" },
    });
    if (res.ok) {
      const xml = await res.text();
      latest = parseAppcastXml(xml);
    } else if (res.status === 404) {
      notPublishedYet = true;
    } else {
      lastError = `appcast HTTP ${res.status}`;
    }
  } catch (err) {
    lastError = err?.name === "AbortError" ? "请求更新源超时" : String(err?.message || err);
  }

  // 2. Fallback to GitHub Releases REST API
  if (!latest) {
    try {
      const apiRes = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json" },
      });
      if (apiRes.ok) {
        const data = await apiRes.json();
        const tagVer = String(data?.tag_name || data?.name || "").replace(/^v/i, "").trim();
        const assets = Array.isArray(data?.assets) ? data.assets : [];
        const dmgAsset =
          assets.find((a) => String(a?.name || "").toLowerCase().endsWith(".dmg")) || assets[0] || null;
        if (tagVer) {
          notPublishedYet = false;
          latest = {
            source: "github_releases",
            version: tagVer,
            build: tagVer,
            download_url: String(dmgAsset?.browser_download_url || data?.html_url || releasesPageUrl),
            release_url: String(data?.html_url || releasesPageUrl),
            size_bytes: Number(dmgAsset?.size || 0),
            ed_signature: "",
            published_at: String(data?.published_at || ""),
            notes: String(data?.body || "").trim().slice(0, 800),
          };
        }
      } else if (apiRes.status === 404) {
        notPublishedYet = true;
      } else if (!lastError) {
        lastError = `GitHub API HTTP ${apiRes.status}`;
      }
    } catch (err) {
      if (!lastError) {
        lastError = err?.name === "AbortError" ? "连接 GitHub Releases 超时" : String(err?.message || err);
      }
    }
  }

  if (!latest) {
    return {
      ok: true,
      current_version: currentVersion,
      has_update: false,
      status: notPublishedYet ? "no_release" : "offline",
      message: notPublishedYet
        ? "仓库暂未发布官方 Release 安装包，当前为最新源码构建。"
        : `暂时无法连接更新源（${lastError || "请检查网络"}）`,
      feed_url: effectiveAppcastUrl,
      releases_url: releasesPageUrl,
      checked_at: checkedAt,
    };
  }

  const hasUpdate = compareSemver(latest.version, currentVersion) > 0;
  return {
    ok: true,
    current_version: currentVersion,
    latest_version: latest.version,
    has_update: hasUpdate,
    status: hasUpdate ? "update_available" : "up_to_date",
    message: hasUpdate
      ? `发现新版本 v${latest.version}（当前 v${currentVersion}）`
      : `已是最新版本（v${currentVersion}）`,
    source: latest.source,
    download_url: latest.download_url || latest.release_url,
    release_url: latest.release_url || releasesPageUrl,
    size_bytes: latest.size_bytes,
    ed_signature_present: Boolean(latest.ed_signature),
    published_at: latest.published_at,
    notes: latest.notes,
    feed_url: effectiveAppcastUrl,
    releases_url: releasesPageUrl,
    checked_at: checkedAt,
  };
}
