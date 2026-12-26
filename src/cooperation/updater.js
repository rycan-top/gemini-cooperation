import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCommitStyleLine } from "./release_notes.js";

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
    notes: descMatch ? stripHtml(descMatch[1]).slice(0, 2400) : "",
  };
}

/**
 * Clean verbose GitHub release boilerplate (SHA-256 checksum tables, Gatekeeper/quarantine
 * hints, install instructions) so update cards only show concise human-readable changelog lines.
 * @param {string} raw
 * @returns {string}
 */
export function cleanReleaseNotes(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n").trim();
  if (!text) return "";
  const lines = text.split("\n");
  const kept = [];
  let skipSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#{1,4}\s*(安装说明|校验|校验和|sha[- ]?256|checksum|download|安装方式|macOS\s*安全提示|macOS\s*安装包)/i.test(line)) {
      skipSection = true;
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      skipSection = false;
      const heading = line.replace(/^#{1,4}\s+/, "").trim();
      if (heading && !/^(v?\d+\.\d+\.\d+|gemini cooperation|what's changed|full changelog)/i.test(heading)) {
        kept.push(heading);
      }
      continue;
    }
    if (skipSection) continue;
    if (!line) continue;
    if (/[0-9a-f]{40,64}/i.test(line)) continue;
    if (/未验证开发者|无法验证开发者|xattr\s+-|Gatekeeper|SHA-?256|SHA256SUMS|standalone\.dmg|universal-lite\.dmg|Full Changelog:/i.test(line)) {
      continue;
    }
    if (/^```/.test(line) || /^\|[-\s|:]+\|$/.test(line)) continue;
    const cleaned = line
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^[-*]\s+/, "• ");
    if (!cleaned || isCommitStyleLine(cleaned)) continue;
    kept.push(cleaned);
    if (kept.length >= 30) break;
  }
  return kept.join("\n").slice(0, 1800).trim();
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      cache: "no-store",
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

const _lastUpdateSnapshot = {
  app: null,
  hot: null,
  updated_at: "",
};

/**
 * Return cached update status from the latest shell/hot check (re-evaluated against live runtime/disk meta
 * so applied updates clear stale flags immediately without waiting for another network fetch).
 * @param {{ hotMetaPath?: string }} [options]
 * @returns {Record<string, any>}
 */
export function getCachedUpdateStatus({ hotMetaPath } = {}) {
  const runtime = getHotUpdateRuntimeInfo({ hotMetaPath });
  const app = _lastUpdateSnapshot.app;
  const hot = _lastUpdateSnapshot.hot;

  const latestShellVer = String(app?.latest_version || "").replace(/^v/i, "").trim();
  const shellFromApp = Boolean(app?.has_update) && Boolean(latestShellVer) && compareSemver(latestShellVer, runtime.shell_version) > 0;
  const minShell = String(hot?.min_shell_version || "").replace(/^v/i, "").trim();
  const needsShellUpgrade = Boolean(hot?.needs_shell_upgrade) && Boolean(minShell) && compareSemver(minShell, runtime.shell_version) > 0;
  const hasShell = shellFromApp || needsShellUpgrade;

  const effectiveBuild = runtime.effective_build || runtime.hot_build || runtime.bundled_build;
  const hotBuild = String(hot?.latest_build || "").trim();
  const hotSha = String(hot?.sha256 || "").trim().toLowerCase();
  const sameShaAlreadyApplied = Boolean(runtime.hot_sha256) && Boolean(hotSha) && runtime.hot_sha256 === hotSha;
  const buildNewer = Boolean(hotBuild) && (
    effectiveBuild ? hotBuild > effectiveBuild : hotBuild !== runtime.hot_build
  );
  const hasHot = !needsShellUpgrade && Boolean(hot?.has_hot_update) && !sameShaAlreadyApplied && buildNewer;

  const kind = hasShell ? "shell" : (hasHot ? "hot" : "none");
  return {
    ok: true,
    ...runtime,
    has_update: hasShell || hasHot,
    has_shell_update: hasShell,
    has_hot_update: hasHot,
    needs_shell_upgrade: needsShellUpgrade,
    kind,
    latest_version: hasShell
      ? (latestShellVer || String(hot?.latest_version || "").replace(/^v/i, "").trim())
      : "",
    latest_build: hasHot ? hotBuild : "",
    message: hasShell
      ? String(app?.message || hot?.message || "发现新版本")
      : hasHot
        ? String(hot?.message || "发现可用热更新")
        : String(app?.message || hot?.message || ""),
    checked_at: _lastUpdateSnapshot.updated_at || "",
  };
}

async function fetchWithRetry(url, opts = {}, timeoutMs = 6000, retries = 0) {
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
    await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr || new Error("网络请求失败");
}

/** @param {{ repo?: string, appcastUrl?: string, currentVersion?: string }} [options] @returns {Promise<Record<string, any>>} */
export async function checkForUpdates({
  repo = process.env.COOPERATION_GITHUB_REPO || DEFAULT_REPO,
  appcastUrl = process.env.COOPERATION_APPCAST_URL || "",
  currentVersion = getCurrentAppVersion(),
} = {}) {
  const hasExplicitAppcast = Boolean(String(appcastUrl || "").trim());
  const effectiveAppcastUrl =
    appcastUrl || `https://github.com/${repo}/releases/latest/download/appcast.xml`;
  const releasesPageUrl = `https://github.com/${repo}/releases`;
  const checkedAt = new Date().toISOString();

  let latest = null;
  let lastError = "";
  let notPublishedYet = false;

  const fetchFromAppcast = async () => {
    const res = await fetchWithRetry(effectiveAppcastUrl, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
      },
    }, 5500, 0);
    if (res.ok) {
      const parsed = parseAppcastXml(await res.text());
      if (parsed) return { latest: parsed };
      return { error: "appcast 解析为空" };
    }
    if (res.status === 404) return { notPublished: true };
    return { error: `appcast HTTP ${res.status}` };
  };

  const fetchFromGitHubApi = async () => {
    const apiRes = await fetchWithRetry(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
    }, 5500, 0);
    if (apiRes.ok) {
      const data = await apiRes.json();
      const tagVer = String(data?.tag_name || data?.name || "").replace(/^v/i, "").trim();
      const assets = Array.isArray(data?.assets) ? data.assets : [];
      const dmgAsset =
        assets.find((a) => String(a?.name || "").toLowerCase().endsWith(".dmg")) || assets[0] || null;
      if (tagVer) {
        return {
          latest: {
            source: "github_releases",
            version: tagVer,
            build: tagVer,
            download_url: String(dmgAsset?.browser_download_url || data?.html_url || releasesPageUrl),
            release_url: String(data?.html_url || releasesPageUrl),
            size_bytes: Number(dmgAsset?.size || 0),
            ed_signature: "",
            published_at: String(data?.published_at || ""),
            notes: String(data?.body || "").trim().slice(0, 2400),
          },
        };
      }
      return { error: "GitHub API 返回空版本号" };
    }
    if (apiRes.status === 404) return { notPublished: true };
    return { error: `GitHub API HTTP ${apiRes.status}` };
  };

  if (hasExplicitAppcast) {
    // Explicit/test appcast URL: query it directly without touching public GitHub API unless it fails.
    try {
      const r = await fetchFromAppcast();
      if (r.latest) latest = r.latest;
      else if (r.notPublished) notPublishedYet = true;
      else if (r.error) lastError = r.error;
    } catch (err) {
      lastError = err?.name === "AbortError" ? "请求更新源超时" : String(err?.message || err);
    }
  } else {
    // Production default: race appcast.xml and GitHub Releases API in parallel so first check finishes in ~1-2s.
    try {
      latest = await Promise.any([
        fetchFromAppcast().then((r) => {
          if (r.latest) return r.latest;
          if (r.notPublished) notPublishedYet = true;
          if (r.error && !lastError) lastError = r.error;
          throw new Error(r.error || "no_appcast");
        }),
        fetchFromGitHubApi().then((r) => {
          if (r.latest) return r.latest;
          if (r.notPublished) notPublishedYet = true;
          if (r.error && !lastError) lastError = r.error;
          throw new Error(r.error || "no_github_release");
        }),
      ]);
    } catch (aggErr) {
      if (!lastError && !notPublishedYet) {
        const first = Array.isArray(aggErr?.errors) ? aggErr.errors[0] : aggErr;
        lastError = first?.name === "AbortError" ? "请求更新源超时" : String(first?.message || "连接更新源失败");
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
  // Shell update detection strictly compares remote release version against native .app shell_version.
  // Even if a hot bundle already updated the JS/UI layer, a newer shell version MUST trigger has_update
  // so the indicator dots and in-app replacement prompt stay strictly consistent with the shell version.
  const shellBehind = compareSemver(latest.version, shellVersion) > 0;
  const hasUpdate = shellBehind;
  const cleanedNotes = cleanReleaseNotes(latest.notes);
  // Release assets are macOS .dmg installers; on Windows/Linux the update
  // route is `git pull` + restart, so never hand out a .dmg download URL.
  const dmgOnly = process.platform !== "darwin";
  const result = {
    ok: true,
    platform: process.platform,
    current_version: shellVersion,
    shell_version: shellVersion,
    hot_active: hotActive,
    hot_build: runtime.hot_build,
    latest_version: latest.version,
    has_update: hasUpdate,
    shell_behind: shellBehind,
    hot_already_at_latest: false,
    status: hasUpdate ? "update_available" : "up_to_date",
    message: hasUpdate
      ? dmgOnly
        ? `发现新版本 v${latest.version}（当前壳 v${shellVersion}）；Windows/Linux 请 git pull 后重启（.dmg 仅适用于 macOS）`
        : `发现新版本 v${latest.version}（当前壳 v${shellVersion}）`
      : `当前已是最新版本（v${shellVersion}）`,
    ...(dmgOnly && hasUpdate
      ? { unsupported: true, code: "UNSUPPORTED_PLATFORM", feature: "dmg-update" }
      : {}),
    source: latest.source,
    download_url: dmgOnly ? latest.release_url || releasesPageUrl : latest.download_url || latest.release_url,
    release_url: latest.release_url || releasesPageUrl,
    size_bytes: latest.size_bytes,
    ed_signature_present: Boolean(latest.ed_signature),
    published_at: latest.published_at,
    notes: cleanedNotes,
    feed_url: effectiveAppcastUrl,
    releases_url: releasesPageUrl,
    checked_at: checkedAt,
  };
  _lastUpdateSnapshot.app = result;
  _lastUpdateSnapshot.updated_at = checkedAt;
  return result;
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
 * @returns {{ current_version: string, shell_version: string, hot_active: boolean, hot_build: string, hot_sha256: string, bundled_build: string, effective_build: string }}
 */
export function getHotUpdateRuntimeInfo({ hotMetaPath } = {}) {
  const hotActive = process.env.GEMINI_COOPERATION_HOT_ACTIVE === "1";
  const envHotBuild = String(process.env.GEMINI_COOPERATION_HOT_BUILD || "").trim();
  const bundledBuild = String(process.env.GEMINI_COOPERATION_BUNDLED_BUILD || "").trim();
  const baseVersion = getCurrentAppVersion();
  const shellVersion = String(process.env.GEMINI_COOPERATION_SHELL_VERSION || baseVersion).trim().replace(/^v/, "");
  let currentVersion = baseVersion;
  let hotBuild = envHotBuild;
  let hotSha256 = "";
  let effectiveBuild = (hotActive && hotBuild) ? hotBuild : bundledBuild;

  // Decoupled from semver: hot bundles track build timestamps & sha256 directly.
  const diskMeta = readDiskHotMeta(hotMetaPath);
  if (diskMeta) {
    const diskStaleVsBundled = Boolean(bundledBuild) && diskMeta.build < bundledBuild;
    if (!diskStaleVsBundled && (!effectiveBuild || diskMeta.build >= effectiveBuild)) {
      if (diskMeta.version) currentVersion = diskMeta.version;
      hotBuild = diskMeta.build;
      hotSha256 = diskMeta.sha256 || "";
      effectiveBuild = diskMeta.build;
    }
  }

  return {
    current_version: currentVersion,
    shell_version: shellVersion,
    hot_active: hotActive,
    hot_build: hotBuild,
    hot_sha256: hotSha256,
    bundled_build: bundledBuild,
    effective_build: effectiveBuild,
  };
}

/**
 * Check rolling lightweight hot-update manifest (~400 KB JS/UI bundle, zero .app replacement).
 * Hot updates are decoupled from semver version comparisons and track build stamp + sha256 directly.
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
    }, 6000, 0);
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
    const latestVersion = String(manifest?.version || runtime.current_version || "").trim().replace(/^v/, "");
    const latestBuild = String(manifest?.build || "").trim();
    const minShell = String(manifest?.min_shell_version || "1.5.1").trim().replace(/^v/, "");
    const bundleUrl = String(manifest?.bundle_url || "").trim();
    const sha256 = String(manifest?.sha256 || "").trim().toLowerCase();
    const sizeBytes = Number(manifest?.size_bytes || 0);
    const notes = cleanReleaseNotes(manifest?.notes || "");
    const signature = String(manifest?.signature || "").trim();
    const signatureAlgorithm = String(manifest?.signature_algorithm || "").trim();

    if (!latestBuild || !bundleUrl || sha256.length !== 64) {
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
    // Decoupled from version numbers: compare strictly by build stamp (YYYYMMDDHHMMSS-<commit>) + sha256.
    // Still refuses older/equal builds vs bundled/active build to prevent reload loops.
    const effectiveBuild = runtime.effective_build || runtime.hot_build || runtime.bundled_build;
    const sameShaAlreadyApplied = Boolean(runtime.hot_sha256) && runtime.hot_sha256 === sha256;
    const buildNewer = Boolean(latestBuild) && (
      effectiveBuild ? latestBuild > effectiveBuild : latestBuild !== runtime.hot_build
    );
    const hasHotUpdate = !needsShellUpgrade && !sameShaAlreadyApplied && buildNewer;

    const hotResult = {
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
          ? `发现可用热更新（约 ${Math.max(1, Math.round(sizeBytes / 1024))} KB）`
          : "已是最新热更新",
      releases_url: `https://github.com/${effectiveRepo}/releases/latest`,
      checked_at: checkedAt,
    };
    _lastUpdateSnapshot.hot = hotResult;
    _lastUpdateSnapshot.updated_at = checkedAt;
    return hotResult;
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
