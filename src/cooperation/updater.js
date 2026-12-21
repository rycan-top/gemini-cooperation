import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, "..", "..", "package.json");

const DEFAULT_REPO = "rycan-top/gemini-cooperation";
const DEFAULT_APPCAST_URL = `https://github.com/${DEFAULT_REPO}/releases/latest/download/appcast.xml`;

/** @returns {string} current app version without leading v */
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

/** @param {string} a @param {string} b @returns {number} -1, 0 or 1 */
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

/** @param {string} xml @returns {Record<string, any> | null} */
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

async function fetchWithTimeout(url, opts = {}, timeoutMs = 15000) {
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

async function fetchWithRetry(url, opts = {}, timeoutMs = 15000, retries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, opts, timeoutMs);
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
        return res;
      }
      if (attempt === retries) return res;
    } catch (err) {
      lastErr = err;
      if (attempt === retries) throw err;
    }
    await new Promise((r) => setTimeout(r, 600));
  }
  throw lastErr || new Error("网络请求失败");
}

/** @param {{ repo?: string, appcastUrl?: string, currentVersion?: string }} [options] @returns {Promise<Record<string, any>>} */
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
    const res = await fetchWithRetry(effectiveAppcastUrl, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
    }, 12000, 1);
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
      const apiRes = await fetchWithRetry(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json" },
      }, 12000, 1);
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

  const runtime = getHotUpdateRuntimeInfo();
  const shellVersion = runtime.shell_version || currentVersion;
  const hotActive = runtime.hot_active;
  const runningNewerMissing = compareSemver(latest.version, currentVersion) > 0;
  const shellBehind = compareSemver(latest.version, shellVersion) > 0;
  // If hot-update already brought running JS/UI to latest.version while the native .app shell
  // is still on an older minor/patch version, do not pretend the user hasn't updated yet:
  // mark as `hot_synced_shell_behind` so UI clearly explains it instead of confusingly re-updating.
  const hotAlreadyAtLatest = hotActive && !runningNewerMissing && shellBehind;
  const hasUpdate = runningNewerMissing;
  // Release assets are macOS .dmg installers; on Windows/Linux the update
  // route is `git pull` + restart, so never hand out a .dmg download URL.
  const dmgOnly = process.platform !== "darwin";
  return {
    ok: true,
    platform: process.platform,
    current_version: currentVersion,
    shell_version: shellVersion,
    hot_active: hotActive,
    hot_build: runtime.hot_build,
    latest_version: latest.version,
    has_update: hasUpdate,
    shell_behind: shellBehind,
    hot_already_at_latest: hotAlreadyAtLatest,
    status: hasUpdate
      ? "update_available"
      : hotAlreadyAtLatest
        ? "hot_synced_shell_behind"
        : "up_to_date",
    message: hasUpdate
      ? dmgOnly
        ? `发现新版本 v${latest.version}（当前 v${currentVersion}）；Windows/Linux 请 git pull 后重启（.dmg 仅适用于 macOS）`
        : `发现新版本 v${latest.version}（当前 v${currentVersion}）`
      : hotAlreadyAtLatest
        ? `当前已是最新版本（v${currentVersion}）；如需同步更新底层安装包，可按需下载 v${latest.version}`
        : `当前已是最新版本（v${currentVersion}）`,
    ...(dmgOnly && hasUpdate
      ? { unsupported: true, code: "UNSUPPORTED_PLATFORM", feature: "dmg-update" }
      : {}),
    source: latest.source,
    download_url: dmgOnly ? latest.release_url || releasesPageUrl : latest.download_url || latest.release_url,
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

const DEFAULT_HOT_MANIFEST_URL = `https://github.com/${DEFAULT_REPO}/releases/download/hot-latest/hot-manifest.json`;

/**
 * Read on-disk ~/.gemini-cooperation/hot-server/.hot-meta.json (unless .boot-failed
 * exists or GEMINI_COOPERATION_HOT_META_PATH is explicitly set to "").
 * Prevents duplicate hot-update triggers when a hot bundle was already applied on disk
 * (e.g., before restart or when an external Node process is serving :3848).
 */
export function readDiskHotMeta(hotMetaPathOverride) {
  const rawPath =
    hotMetaPathOverride !== undefined
      ? hotMetaPathOverride
      : process.env.GEMINI_COOPERATION_HOT_META_PATH !== undefined
        ? process.env.GEMINI_COOPERATION_HOT_META_PATH
        : path.join(os.homedir(), ".gemini-cooperation", "hot-server", ".hot-meta.json");
  if (!rawPath) return null;
  try {
    const dir = path.dirname(rawPath);
    if (fs.existsSync(path.join(dir, ".boot-failed"))) return null;
    if (!fs.existsSync(rawPath)) return null;
    const obj = JSON.parse(fs.readFileSync(rawPath, "utf8"));
    const version = String(obj?.version || "").trim().replace(/^v/, "");
    const build = String(obj?.build || "").trim();
    if (!version || !build) return null;
    return { version, build, sha256: String(obj?.sha256 || "").trim().toLowerCase() };
  } catch {
    return null;
  }
}

/**
 * @param {{ hotMetaPath?: string }} [options]
 * @returns {{ current_version: string, shell_version: string, hot_active: boolean, hot_build: string, bundled_build: string, effective_build: string }}
 */
export function getHotUpdateRuntimeInfo({ hotMetaPath } = {}) {
  const hotActive = process.env.GEMINI_COOPERATION_HOT_ACTIVE === "1";
  const envHotBuild = String(process.env.GEMINI_COOPERATION_HOT_BUILD || "").trim();
  const bundledBuild = String(process.env.GEMINI_COOPERATION_BUNDLED_BUILD || "").trim();
  const baseVersion = getCurrentAppVersion();
  const shellVersion = String(process.env.GEMINI_COOPERATION_SHELL_VERSION || baseVersion).trim().replace(/^v/, "");
  let currentVersion = baseVersion;
  let hotBuild = envHotBuild;
  let effectiveBuild = (hotActive && hotBuild) ? hotBuild : bundledBuild;

  const diskMeta = readDiskHotMeta(hotMetaPath);
  if (diskMeta) {
    const diskVsCur = compareSemver(diskMeta.version, currentVersion);
    const diskVsShell = compareSemver(diskMeta.version, shellVersion);
    const diskStaleVsBundled =
      diskVsShell === 0 && Boolean(bundledBuild) && diskMeta.build < bundledBuild;
    if (diskVsShell >= 0 && !diskStaleVsBundled) {
      if (diskVsCur > 0) {
        currentVersion = diskMeta.version;
        hotBuild = diskMeta.build;
        effectiveBuild = diskMeta.build;
      } else if (diskVsCur === 0 && (!effectiveBuild || diskMeta.build > effectiveBuild)) {
        hotBuild = diskMeta.build;
        effectiveBuild = diskMeta.build;
      }
    }
  }

  return {
    current_version: currentVersion,
    shell_version: shellVersion,
    hot_active: hotActive,
    hot_build: hotBuild,
    bundled_build: bundledBuild,
    effective_build: effectiveBuild,
  };
}

/**
 * Check rolling lightweight hot-update manifest (~400 KB JS/UI bundle, zero .app replacement).
 * @param {{ manifestUrl?: string, repo?: string, hotMetaPath?: string | null }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function checkForHotUpdate({ manifestUrl, repo, hotMetaPath } = {}) {
  const effectiveRepo = String(repo || process.env.COOPERATION_GITHUB_REPO || DEFAULT_REPO).trim();
  const effectiveManifestUrl = String(
    manifestUrl ||
      process.env.COOPERATION_HOT_MANIFEST_URL ||
      `https://github.com/${effectiveRepo}/releases/download/hot-latest/hot-manifest.json`
  ).trim();
  const runtime = getHotUpdateRuntimeInfo({ hotMetaPath });
  const checkedAt = new Date().toISOString();

  try {
    const res = await fetchWithRetry(effectiveManifestUrl, {
      headers: {
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
    }, 15000, 1);
    if (!res.ok) {
      return {
        ok: true,
        ...runtime,
        has_hot_update: false,
        needs_shell_upgrade: false,
        status: res.status === 404 ? "no_hot_channel" : "offline",
        message:
          res.status === 404
            ? "热更新通道尚未初始化，推送 main 分支后自动生成"
            : `暂时无法拉取热更新清单（HTTP ${res.status}）`,
        checked_at: checkedAt,
      };
    }
    const manifest = await res.json();
    const latestVersion = String(manifest?.version || "").trim().replace(/^v/, "");
    const latestBuild = String(manifest?.build || "").trim();
    const minShell = String(manifest?.min_shell_version || "1.5.1").trim().replace(/^v/, "");
    const bundleUrl = String(manifest?.bundle_url || "").trim();
    const sha256 = String(manifest?.sha256 || "").trim().toLowerCase();
    const sizeBytes = Number(manifest?.size_bytes || 0);
    const notes = String(manifest?.notes || "").trim();
    const signature = String(manifest?.signature || "").trim();
    const signatureAlgorithm = String(manifest?.signature_algorithm || "").trim();

    if (!latestVersion || !latestBuild || !bundleUrl || sha256.length !== 64) {
      return {
        ok: true,
        ...runtime,
        has_hot_update: false,
        needs_shell_upgrade: false,
        status: "invalid_manifest",
        message: "热更新清单格式不完整，已跳过",
        checked_at: checkedAt,
      };
    }

    const needsShellUpgrade = compareSemver(minShell, runtime.shell_version) > 0;
    const versionNewer = compareSemver(latestVersion, runtime.current_version) > 0;
    const versionEqual = compareSemver(latestVersion, runtime.current_version) === 0;
    // Compare against effective_build (active hot build, or bundled build when running bundled).
    // Build stamps use YYYYMMDDHHMMSS-<commit>, so lexicographical > prevents downgrading
    // a newer local/bundled build to an older hot-latest manifest (which causes an infinite reload loop).
    const effectiveBuild = runtime.effective_build || runtime.hot_build || runtime.bundled_build;
    const buildNewer = Boolean(latestBuild) && (
      effectiveBuild ? latestBuild > effectiveBuild : latestBuild !== runtime.hot_build
    );
    const hasHotUpdate = !needsShellUpgrade && (versionNewer || (versionEqual && buildNewer));

    return {
      ok: true,
      ...runtime,
      latest_version: latestVersion,
      latest_build: latestBuild,
      min_shell_version: minShell,
      has_hot_update: hasHotUpdate,
      needs_shell_upgrade: needsShellUpgrade,
      bundle_url: bundleUrl,
      sha256,
      signature,
      signature_algorithm: signatureAlgorithm,
      size_bytes: sizeBytes,
      notes,
      published_at: String(manifest?.published_at || ""),
      status: needsShellUpgrade
        ? "shell_upgrade_required"
        : hasHotUpdate
          ? "hot_update_available"
          : "up_to_date",
      message: needsShellUpgrade
        ? `新版本需要原生壳 v${minShell} 以上（当前壳 v${runtime.shell_version}），请下载新版 .dmg`
        : hasHotUpdate
          ? `发现热更新 v${latestVersion}（约 ${Math.max(1, Math.round(sizeBytes / 1024))} KB）`
          : `已是最新热更新（v${runtime.current_version}）`,
      releases_url: `https://github.com/${effectiveRepo}/releases/latest`,
      checked_at: checkedAt,
    };
  } catch (err) {
    return {
      ok: true,
      ...runtime,
      has_hot_update: false,
      needs_shell_upgrade: false,
      status: "offline",
      message: `检查热更新失败：${err?.name === "AbortError" ? "网络超时" : String(err?.message || err)}`,
      checked_at: checkedAt,
    };
  }
}

// Hot bundle signing enabled 2026-12-19 (Ed25519, verified in shell).
