import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getResponseGuardStats,
  onSessionBudgetWarn,
  resetResponseGuardState,
} from "../response_guard.js";
import {
  acknowledgeRuntimeSchema,
  checkRuntimeSchemaChange,
} from "../schema_lock.js";
import {
  importScannedIdeMcpServers,
  listExternalMcpView,
  parseAndUpsertExternalMcpInput,
  removeExternalMcpServer,
} from "../mcp_hub.js";
import { buildCooperationRouteContext } from "./web_router_helpers.js";
import {
  addQueueItem,
  appendFileToActiveCheckpoint,
  batchUpdateConversations,
  cleanupQueueItemAttachments,
  clearQueueItems,
  composeQueueItemSendText,
  cooperationEvents,
  deleteConversation,
  dedupeGhostConversations,
  deleteFolder,
  deletePrompt,
  claimQueueItemForDispatch,
  deleteQueueItem,
  exportBundle,
  exportFolderDigest,
  getAllSettings,
  getCooperationDbPath,
  getConversationById,
  getDbDataVersion,
  getQueueItemById,
  getQueueItemImageFile,
  getQueuePauseBlocker,
  getSetting,
  getSyncInfo,
  importBundle,
  importTakeoutHistory,
  incrementPromptUsage,
  listConversations,
  listFolders,
  listPrompts,
  listQueueItems,
  moveConversationToFolder,
  organizeConversation,
  popNextQueueItem,
  settleQueueItemClaim,
  readQueueItemImageBase64,
  readQueueItemImagesBase64,
  rebuildSearchIndex,
  reorderQueueItem,
  reorderQueueItems,
  searchConversationsFullText,
  setSetting,
  syncPull,
  syncPush,
  togglePromptPin,
  updateQueueItem,
  upsertFolder,
  upsertPrompt,
} from "./db.js";
import { buildConversationUrls, openExportedFile, openGeminiConversation, pasteToGeminiApp } from "./launcher.js";
import { findMostRecentlyActiveGeminiConv, makeSessionKeyFromTitle, readGeminiLocalSessions } from "./gemini_store.js";
import { toolEvents, getRecentToolEvents } from "../audit.js";
import {
  TOOL_PROFILE_OPTIONS,
  isRecognizedToolProfile,
  readCurrentToolProfile,
  writeToolProfileToEnvFile,
} from "../tool_profile.js";
import { buildFeedbackReport } from "./feedback.js";
import { getActiveWorkspaceInfo } from "../tools/workspace.js";
import { handleWorkspaceRoutes } from "./routes/workspace.js";
import { handleChangesRoutes } from "./routes/changes.js";
import { handleVerifyGateRoutes } from "./routes/verify_gate.js";
import { handleSyncRoutes } from "./routes/sync.js";
import { handleNewsRoutes } from "./routes/news.js";
import { handleTunnelRoutes } from "./routes/tunnel.js";
import { handlePinRoutes } from "./routes/pin.js";
import { handleResearchBridgeRoutes } from "./routes/research_bridge.js";
import { handleProvidersRoutes } from "./routes/providers.js";
import { handleHostsRoutes } from "./routes/hosts.js";
import { handleAgentsRoutes } from "./routes/agents.js";
import { checkForUpdates, checkForHotUpdate, getCachedUpdateStatus, getCurrentAppVersion, getHotUpdateRuntimeInfo } from "./updater.js";
import {
  expandTilde,
  isPortListening,
  homeDir,
  openExternal,
  platformCapabilities,
  readClipboard,
  runPlatformCommand,
  setNativeNotificationHandler,
  unsupportedResult,
  writeClipboard,
  zipDirectoryCommand,
} from "../platform.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = path.join(__dirname, "vendor");
const HUD_DIR = path.join(__dirname, "hud");
const VENDOR_CACHE_DIR = path.join(homeDir(), ".gemini-cooperation", "vendor-cache");
const MERMAID_CDN_URLS = [
  "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js",
  "https://unpkg.com/mermaid@11/dist/mermaid.min.js",
];
let _cachedBundledServerRoot = undefined;
let _mermaidDownloadPromise = null;

function getBundledServerRoot() {
  if (_cachedBundledServerRoot !== undefined) return _cachedBundledServerRoot;
  try {
    const serverRoot = path.resolve(__dirname, "..", "..");
    const realMods = fs.realpathSync(path.join(serverRoot, "node_modules"));
    const candidate = path.dirname(realMods);
    _cachedBundledServerRoot = candidate !== serverRoot ? candidate : null;
  } catch {
    _cachedBundledServerRoot = null;
  }
  return _cachedBundledServerRoot;
}

function resolveStaticAssetFile(primaryDir, fallbackSubdir, relPath) {
  const candidates = [primaryDir];
  const bundledRoot = getBundledServerRoot();
  if (bundledRoot) candidates.push(path.join(bundledRoot, fallbackSubdir));
  for (const baseDir of candidates) {
    const resolved = path.resolve(baseDir, relPath);
    if (resolved.startsWith(baseDir + path.sep) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  }
  return null;
}

async function ensureCachedMermaidFile() {
  const cachedFile = path.join(VENDOR_CACHE_DIR, "mermaid.min.js");
  if (fs.existsSync(cachedFile) && fs.statSync(cachedFile).size > 100_000) {
    return cachedFile;
  }
  if (_mermaidDownloadPromise) return _mermaidDownloadPromise;
  _mermaidDownloadPromise = (async () => {
    await fsp.mkdir(VENDOR_CACHE_DIR, { recursive: true });
    for (const cdnUrl of MERMAID_CDN_URLS) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15_000);
      try {
        const resp = await fetch(cdnUrl, { signal: ctrl.signal });
        if (!resp.ok) continue;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.byteLength < 100_000) continue;
        const tmpFile = `${cachedFile}.tmp.${process.pid}`;
        await fsp.writeFile(tmpFile, buf);
        await fsp.rename(tmpFile, cachedFile);
        return cachedFile;
      } catch {
        // try next mirror
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  })().finally(() => {
    _mermaidDownloadPromise = null;
  });
  return _mermaidDownloadPromise;
}
const VENDOR_MIME = {
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

const COOPERATION_TOKEN = crypto.randomBytes(24).toString("hex");
const sseClients = new Set();
const nativeSseClients = new Set();
let versionPollTimer = null;
let lastObservedDataVersion = null;
let hotUpdatePollTimer = null;
let hotUpdatePollInFlight = false;
let lastBroadcastUpdateSig = "";

setNativeNotificationHandler(({ title, body, sound } = {}) => {
  if (!nativeSseClients.size) return { ok: false, reason: "no_native_client" };
  const payload = `event: desktop_notify\ndata: ${JSON.stringify({
    title: String(title || "Gemini Cooperation"),
    body: String(body || ""),
    sound: String(sound || "Tink"),
  })}\n\n`;
  for (const res of nativeSseClients) {
    try {
      res.write(payload);
      return { ok: true, channel: "native-app" };
    } catch {
      nativeSseClients.delete(res);
      sseClients.delete(res);
    }
  }
  return { ok: false, reason: "native_write_failed" };
});

export function getCooperationToken() {
  return COOPERATION_TOKEN;
}

function readMacClipboard() {
  return readClipboard();
}

function writeMacClipboard(text) {
  return writeClipboard(String(text ?? ""));
}

async function openPathInFinderOrDefault(targetPath, reveal = false) {
  const resolved = path.resolve(expandTilde(String(targetPath || "")));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: ${resolved}`);
  }
  await openExternal(resolved, { reveal: Boolean(reveal), timeout: 10000 });
  return { ok: true, path: resolved, reveal: Boolean(reveal), platform: process.platform };
}

function isLoopbackRequest(req) {
  const remote = req.socket?.remoteAddress || "";
  const isLocalIp =
    remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
  if (!isLocalIp) return false;
  if (req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"] || req.headers["forwarded"]) {
    return false;
  }
  const host = (req.headers.host || "").toLowerCase();
  if (
    !host.startsWith("127.0.0.1:") &&
    !host.startsWith("localhost:") &&
    host !== "127.0.0.1" &&
    host !== "localhost"
  ) {
    return false;
  }
  return true;
}

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function verifyMutationAuth(req, res) {
  if (!isOriginAllowed(req)) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return false;
  }
  const token = String(req.headers["x-cooperation-token"] || "").trim();
  if (!token || token !== COOPERATION_TOKEN) {
    sendJson(res, 403, { ok: false, error: "Invalid or missing X-Cooperation-Token", code: "TOKEN_MISMATCH" });
    return false;
  }
  return true;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

export function broadcastCooperationEvent(eventName, data) {
  broadcastSse(eventName, data);
}

function broadcastSse(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

cooperationEvents.on("change", (payload) => {
  try {
    lastObservedDataVersion = getDbDataVersion();
  } catch {
    // ignore
  }
  broadcastSse("change", payload);
});

toolEvents.on("tool_event", (record) => {
  broadcastSse("tool_event", record);
});

toolEvents.on("changes_updated", (detail) => {
  broadcastSse("changes_updated", detail);
});

toolEvents.on("pin_approval_required", (detail) => {
  broadcastSse("pin_approval_required", detail);
});

toolEvents.on("pin_state_changed", (detail) => {
  broadcastSse("pin_state", detail);
});

toolEvents.on("research_job_updated", (detail) => {
  broadcastSse("research_job", detail);
});

onSessionBudgetWarn((stats) => {
  broadcastSse("session_budget_warn", stats);
});

toolEvents.on("file_snapshot", async ({ path: filePath, snapshot }) => {
  if (!filePath || !snapshot?.id) return;
  try {
    const info = await getActiveWorkspaceInfo();
    if (info?.active_workspace && filePath.startsWith(info.active_workspace)) {
      appendFileToActiveCheckpoint({
        workspace_path: info.active_workspace,
        file_path: filePath,
        snapshot_id: snapshot.id,
      });
    }
  } catch {
    // non-fatal checkpoint record error
  }
});

function ensureVersionPolling() {
  if (versionPollTimer) return;
  try {
    lastObservedDataVersion = getDbDataVersion();
  } catch {
    lastObservedDataVersion = 0;
  }
  versionPollTimer = setInterval(() => {
    if (sseClients.size === 0) {
      clearInterval(versionPollTimer);
      versionPollTimer = null;
      return;
    }
    try {
      const current = getDbDataVersion();
      if (lastObservedDataVersion !== null && current !== lastObservedDataVersion) {
        lastObservedDataVersion = current;
        broadcastSse("change", {
          entity: "all",
          action: "external_sync",
          ts: new Date().toISOString(),
        });
      }
    } catch {
      // ignore transient lock
    }
  }, 1000);
  versionPollTimer.unref?.();
}

function ensureHotUpdatePolling() {
  if (hotUpdatePollTimer || process.env.COOPERATION_DISABLE_HOT_POLL === "1") return;
  const intervalMs = Math.max(15000, Number(process.env.COOPERATION_HOT_POLL_MS) || 90000);
  hotUpdatePollTimer = setInterval(async () => {
    if (sseClients.size === 0) {
      clearInterval(hotUpdatePollTimer);
      hotUpdatePollTimer = null;
      return;
    }
    if (hotUpdatePollInFlight) return;
    try {
      const settings = getAllSettings();
      if (settings.auto_check_updates === false) return;
    } catch {
      // keep polling on transient settings read error
    }
    hotUpdatePollInFlight = true;
    try {
      const hotRes = await checkForHotUpdate();
      if (hotRes?.has_hot_update || hotRes?.needs_shell_upgrade) {
        const kind = hotRes.needs_shell_upgrade ? "shell" : "hot";
        const sig = `${kind}:${hotRes.latest_build || ""}:${hotRes.sha256 || ""}:${hotRes.min_shell_version || ""}`;
        if (sig !== lastBroadcastUpdateSig) {
          lastBroadcastUpdateSig = sig;
          broadcastSse("update_available", {
            kind,
            hot: hotRes,
            ts: new Date().toISOString(),
          });
        }
      }
    } catch {
      // ignore transient network failure during background hot-update poll
    } finally {
      hotUpdatePollInFlight = false;
    }
  }, intervalMs);
  hotUpdatePollTimer.unref?.();
}

function renderManifest() {
  return JSON.stringify(
    {
      name: "Gemini Cooperation",
      short_name: "Gemini Cooperation",
      start_url: "/cooperation",
      display: "standalone",
      background_color: "#F7F5EA",
      theme_color: "#F7F5EA",
      description: "Local prompt library, folder tree, prompt queue, FTS5 search, and Mermaid/LaTeX renderer for Gemini",
    },
    null,
    2,
  );
}

import { renderCooperationHtml } from "./web_html.js";

const SHORT_API_PREFIXES = [
  "/api/workspace",
  "/api/changes",
  "/api/actions",
  "/api/verify-gate",
  "/api/control",
  "/api/tools",
  "/api/terminal",
  "/api/handoff",
  "/api/history",
  "/api/drafts",
  "/api/sync",
  "/api/folders",
  "/api/queue/import-plan",
  "/api/conversations",
];

function normalizeCooperationApiPath(pathname) {
  if (pathname.startsWith("/api/cooperation/")) return pathname;
  for (const prefix of SHORT_API_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return `/api/cooperation${pathname.slice("/api".length)}`;
    }
  }
  return pathname;
}

export async function handleCooperationRequest(req, res, pathname, url) {
  const effectivePath = normalizeCooperationApiPath(pathname);
  if (
    effectivePath !== "/cooperation" &&
    effectivePath !== "/cooperation/manifest.webmanifest" &&
    !effectivePath.startsWith("/cooperation/vendor/") &&
    !effectivePath.startsWith("/cooperation/hud/") &&
    !effectivePath.startsWith("/api/cooperation/")
  ) {
    return false;
  }

  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { error: "Cooperation Panel is restricted to local loopback (127.0.0.1 / localhost) only." });
    return true;
  }

  if (effectivePath.startsWith("/cooperation/hud/") && req.method === "GET") {
    const relPath = decodeURIComponent(effectivePath.slice("/cooperation/hud/".length));
    const resolved = resolveStaticAssetFile(HUD_DIR, path.join("src", "cooperation", "hud"), relPath);
    if (!resolved) {
      sendJson(res, 404, { error: "HUD asset not found" });
      return true;
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = VENDOR_MIME[ext] || "application/octet-stream";
    const buf = await fsp.readFile(resolved);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
    });
    res.end(buf);
    return true;
  }

  const routeCtx = buildCooperationRouteContext({
    verifyMutationAuth,
    broadcastSse,
    getCooperationToken,
  });

  if (await handleWorkspaceRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleChangesRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleVerifyGateRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleSyncRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleNewsRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleTunnelRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handlePinRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleResearchBridgeRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleProvidersRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleHostsRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleAgentsRoutes(req, res, effectivePath, url, routeCtx)) return true;

  pathname = effectivePath;

  if (pathname.startsWith("/cooperation/vendor/") && req.method === "GET") {
    const relPath = decodeURIComponent(pathname.slice("/cooperation/vendor/".length));
    let resolved = resolveStaticAssetFile(VENDOR_DIR, path.join("src", "cooperation", "vendor"), relPath);
    if (!resolved && relPath === "mermaid.min.js") {
      resolved = await ensureCachedMermaidFile();
    }
    if (!resolved) {
      sendJson(res, 404, { error: "Vendor asset not found" });
      return true;
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = VENDOR_MIME[ext] || "application/octet-stream";
    const buf = await fsp.readFile(resolved);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
    });
    res.end(buf);
    return true;
  }

  if (pathname === "/cooperation" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(renderCooperationHtml(COOPERATION_TOKEN));
    return true;
  }

  if (pathname === "/cooperation/manifest.webmanifest" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(renderManifest());
    return true;
  }

  if (pathname === "/api/cooperation/events" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    const isNativeClient = url?.searchParams?.get("native") === "1";
    sseClients.add(res);
    if (isNativeClient) nativeSseClients.add(res);
    ensureVersionPolling();
    ensureHotUpdatePolling();
    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
      }
    }, 25000);
    req.on("close", () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      nativeSseClients.delete(res);
    });
    return true;
  }

  if (pathname === "/api/cooperation/state" && req.method === "GET") {
    const rawConvs = listConversations({ limit: 500 });
    let enrichedConvs = rawConvs;
    try {
      const localStore = readGeminiLocalSessions({ limit: 200, includeEmpty: true });
      if (localStore?.available && Array.isArray(localStore.sessions) && localStore.sessions.length) {
        const localById = new Map();
        for (const ls of localStore.sessions) {
          if (ls.robin_id) localById.set(ls.robin_id, ls);
          if (ls.chat_uuid) localById.set(ls.chat_uuid, ls);
        }
        enrichedConvs = rawConvs.map((c) => {
          const meta = c.gemini_conv_id ? localById.get(c.gemini_conv_id) : null;
          if (!meta) return c;
          const dbMs = c.updated_at ? Date.parse(c.updated_at) : 0;
          const replyMs = meta.last_reply_ms || 0;
          const localUpdMs = meta.updated_ms || 0;
          const bestMs = Math.max(Number.isFinite(dbMs) ? dbMs : 0, replyMs, localUpdMs);
          const bestIso = bestMs > 0 ? new Date(bestMs).toISOString() : (c.updated_at || "");
          return {
            ...c,
            updated_at: bestIso,
            last_reply_at: meta.last_reply_at || bestIso,
          };
        });
      }
    } catch {
      // non-fatal local store read failure
    }
    enrichedConvs.sort((a, b) => {
      const ta = Date.parse(a.last_reply_at || a.updated_at || a.created_at || "") || 0;
      const tb = Date.parse(b.last_reply_at || b.updated_at || b.created_at || "") || 0;
      return tb - ta;
    });
    sendJson(res, 200, {
      db_path: getCooperationDbPath(),
      prompts: listPrompts({ limit: 500 }),
      folders: listFolders(),
      conversations: enrichedConvs,
      queue: listQueueItems(),
      settings: getAllSettings(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/platform" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      platform: process.platform,
      arch: process.arch,
      home_dir: homeDir(),
      capabilities: platformCapabilities(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/session-budget" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      ...getResponseGuardStats(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/session-budget/reset" && req.method === "POST") {
    if (!verifyMutationAuth(req, res)) return true;
    resetResponseGuardState();
    const stats = getResponseGuardStats();
    broadcastSse("session_budget_reset", stats);
    sendJson(res, 200, { ok: true, ...stats });
    return true;
  }

  if (pathname === "/api/cooperation/schema-status" && req.method === "GET") {
    try {
      const status = await checkRuntimeSchemaChange();
      sendJson(res, 200, status);
    } catch (err) {
      sendJson(res, 500, { ok: false, needs_resync: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/cooperation/schema-status/ack" && req.method === "POST") {
    if (!verifyMutationAuth(req, res)) return true;
    try {
      const status = await acknowledgeRuntimeSchema();
      broadcastSse("schema_status_updated", status);
      sendJson(res, 200, status);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/cooperation/open-web-extension-dir" && req.method === "POST") {
    const candidates = [
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extensions", "gemini-web-bridge"),
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "extensions", "gemini-web-bridge"),
    ];
    const extDir = candidates.find((p) => fs.existsSync(p)) || candidates[0];
    if (!fs.existsSync(extDir)) {
      sendJson(res, 404, { ok: false, error: "未找到插件目录", path: extDir });
      return true;
    }
    try {
      await openExternal(extDir, { timeout: 10000 });
      sendJson(res, 200, { ok: true, path: extDir });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || "打开目录失败", path: extDir });
    }
    return true;
  }

  const getIgnoredMcpHubImports = () => {
    try {
      const parsed = JSON.parse(String(getSetting("mcp_hub_ignored_imports", "[]") || "[]"));
      return Array.isArray(parsed) ? parsed.map((x) => String(x || "").trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  };

  if (pathname === "/api/cooperation/mcp-hub" && req.method === "GET") {
    sendJson(res, 200, listExternalMcpView(undefined, { ignoredNames: getIgnoredMcpHubImports() }));
    return true;
  }

  if (pathname === "/api/cooperation/mcp-hub/import" && req.method === "POST") {
    if (!verifyMutationAuth(req, res)) return true;
    try {
      const body = await readJsonBody(req);
      const out = await parseAndUpsertExternalMcpInput(body || {});
      const view = { ...out, ...listExternalMcpView(undefined, { ignoredNames: getIgnoredMcpHubImports() }) };
      broadcastSse("mcp_hub_updated", view);
      sendJson(res, 200, view);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/cooperation/mcp-hub/scan-import" && req.method === "POST") {
    if (!verifyMutationAuth(req, res)) return true;
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      const names = Array.isArray(body?.names) ? body.names : (body?.name ? [body.name] : null);
      const out = await importScannedIdeMcpServers(undefined, { names, ignoredNames: getIgnoredMcpHubImports() });
      broadcastSse("mcp_hub_updated", out);
      sendJson(res, 200, out);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/cooperation/mcp-hub/ignore" && req.method === "POST") {
    if (!verifyMutationAuth(req, res)) return true;
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      let next = getIgnoredMcpHubImports();
      if (body?.reset) {
        next = [];
      } else if (body?.name) {
        const clean = String(body.name).trim();
        if (clean && !next.includes(clean)) next.push(clean);
      }
      setSetting("mcp_hub_ignored_imports", JSON.stringify(next.slice(0, 100)));
      const view = listExternalMcpView(undefined, { ignoredNames: next });
      broadcastSse("mcp_hub_updated", view);
      sendJson(res, 200, view);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (pathname.startsWith("/api/cooperation/mcp-hub/") && req.method === "DELETE") {
    if (!verifyMutationAuth(req, res)) return true;
    try {
      const name = decodeURIComponent(pathname.slice("/api/cooperation/mcp-hub/".length));
      const out = await removeExternalMcpServer(name);
      const view = { ...out, ...listExternalMcpView(undefined, { ignoredNames: getIgnoredMcpHubImports() }) };
      broadcastSse("mcp_hub_updated", view);
      sendJson(res, 200, view);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (pathname === "/api/cooperation/feedback/report" && (req.method === "GET" || req.method === "POST")) {
    let description = "";
    let lang = url.searchParams.get("lang") || "zh";
    if (req.method === "POST") {
      const body = await readJsonBody(req, 64 * 1024).catch(() => ({}));
      description = String(body?.description || "").slice(0, 4000);
      if (body?.lang) lang = String(body.lang);
    }
    sendJson(res, 200, {
      ok: true,
      report: buildFeedbackReport({
        version: getCurrentAppVersion(),
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        osRelease: os.release(),
        description,
        lang,
        recentEvents: getRecentToolEvents(20),
      }),
    });
    return true;
  }

  if (pathname === "/api/cooperation/clipboard" && req.method === "GET") {
    try {
      const text = await readMacClipboard();
      sendJson(res, 200, { ok: true, text, platform: process.platform });
    } catch (err) {
      if (err?.unsupported) {
        sendJson(res, 200, { ...unsupportedResult("clipboard"), text: "" });
      } else {
        sendJson(res, 500, { ok: false, error: err.message });
      }
    }
    return true;
  }

  if (pathname === "/api/cooperation/search" && req.method === "GET") {
    const q = url?.searchParams?.get("q") || "";
    const results = searchConversationsFullText(q, 100);
    sendJson(res, 200, { ok: true, query: q, count: results.length, results });
    return true;
  }

  if (pathname === "/api/cooperation/settings" && req.method === "GET") {
    sendJson(res, 200, {
      ...getAllSettings(),
      tool_profile: readCurrentToolProfile(),
      tool_profile_options: TOOL_PROFILE_OPTIONS,
    });
    return true;
  }

  if (pathname === "/api/cooperation/updates/check" && req.method === "GET") {
    try {
      const result = await checkForUpdates();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        has_update: false,
        current_version: getCurrentAppVersion(),
        message: err?.message || "检查更新失败",
      });
    }
    return true;
  }

  if (pathname === "/api/cooperation/updates/hot" && req.method === "GET") {
    try {
      const result = await checkForHotUpdate();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        has_hot_update: false,
        ...getHotUpdateRuntimeInfo(),
        message: err?.message || "检查热更新失败",
      });
    }
    return true;
  }

  if (pathname === "/api/cooperation/updates/status" && req.method === "GET") {
    try {
      if (url?.searchParams?.get("refresh") === "1") {
        await checkForHotUpdate();
        if (url?.searchParams?.get("full") === "1") {
          await checkForUpdates();
        }
      }
      sendJson(res, 200, getCachedUpdateStatus());
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        has_update: false,
        ...getHotUpdateRuntimeInfo(),
        message: err?.message || "读取更新状态失败",
      });
    }
    return true;
  }

  if (pathname === "/api/cooperation/queue" && req.method === "GET") {
    sendJson(res, 200, { ok: true, items: listQueueItems() });
    return true;
  }

  const queueMultiImgMatch = pathname.match(/^\/api\/cooperation\/queue\/([^/]+)\/images\/(\d+)$/);
  if (queueMultiImgMatch && req.method === "GET") {
    const imgFile = getQueueItemImageFile(decodeURIComponent(queueMultiImgMatch[1]), Number(queueMultiImgMatch[2]));
    if (!imgFile || !imgFile.path || !fs.existsSync(imgFile.path)) {
      sendJson(res, 404, { ok: false, error: "Queue image not found" });
      return true;
    }
    const ext = path.extname(imgFile.path).toLowerCase();
    const mimeMap = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".gif": "image/gif",
    };
    const buf = await fsp.readFile(imgFile.path);
    res.writeHead(200, {
      "Content-Type": mimeMap[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(buf);
    return true;
  }

  if (pathname === "/api/cooperation/gemini-local-sessions" && req.method === "GET") {
    sendJson(res, 200, { ok: true, ...readGeminiLocalSessions({ limit: 40 }) });
    return true;
  }

  const queueImageMatch = pathname.match(/^\/api\/cooperation\/queue\/([^/]+)\/image$/);
  if (queueImageMatch && req.method === "GET") {
    const item = getQueueItemById(decodeURIComponent(queueImageMatch[1]));
    if (!item || !item.image_path || !fs.existsSync(item.image_path)) {
      sendJson(res, 404, { ok: false, error: "Queue image not found" });
      return true;
    }
    const ext = path.extname(item.image_path).toLowerCase();
    const mimeMap = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
      ".gif": "image/gif",
    };
    const buf = await fsp.readFile(item.image_path);
    res.writeHead(200, {
      "Content-Type": mimeMap[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    res.end(buf);
    return true;
  }

  if (pathname === "/api/cooperation/export" && req.method === "GET") {
    const bundle = exportBundle();
    const filename = `gemini-cooperation-backup-${new Date().toISOString().slice(0, 10)}.json`;
    sendJson(res, 200, bundle, {
      "Content-Disposition": `attachment; filename="${filename}"`,
    });
    return true;
  }

  if (pathname === "/api/cooperation/sync/status" && req.method === "GET") {
    sendJson(res, 200, getSyncInfo());
    return true;
  }

  const exportContentMatch = pathname.match(/^\/api\/cooperation\/conversations\/([^/]+)\/export-content$/);
  if (exportContentMatch && req.method === "GET") {
    const conv = getConversationById(decodeURIComponent(exportContentMatch[1]));
    if (!conv || !conv.export_path || !fs.existsSync(conv.export_path)) {
      sendJson(res, 404, { ok: false, error: "Exported file not found" });
      return true;
    }
    const content = await fsp.readFile(conv.export_path, "utf8");
    sendJson(res, 200, { ok: true, export_path: conv.export_path, content });
    return true;
  }

  // All remaining endpoints are mutations -> enforce Origin + X-Cooperation-Token
  if (!verifyMutationAuth(req, res)) {
    return true;
  }

  try {
    if (pathname === "/api/cooperation/clipboard" && req.method === "POST") {
      const body = await readJsonBody(req);
      try {
        sendJson(res, 200, await writeMacClipboard(body.text ?? ""));
      } catch (err) {
        if (err?.unsupported) sendJson(res, 200, unsupportedResult("clipboard"));
        else throw err;
      }
      return true;
    }

    if (pathname === "/api/cooperation/open-dir" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dirToOpen =
        body.target === "exports"
          ? getAllSettings().effective_export_dir
          : path.dirname(getCooperationDbPath());
      sendJson(res, 200, await openPathInFinderOrDefault(dirToOpen, false));
      return true;
    }

    if (pathname === "/api/cooperation/settings" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body.export_dir !== undefined) setSetting("export_dir", body.export_dir);
      if (body.sync_path !== undefined) setSetting("sync_path", body.sync_path);
      let mcpPortCheck = null;
      if (body.mcp_enabled !== undefined) {
        setSetting("mcp_enabled", body.mcp_enabled ? "1" : "0");
        if (!body.mcp_enabled) {
          // MCP runs as its own process/mode; verify its port was actually
          // released and log loudly if something is still listening.
          const mcpPort = Number(process.env.MAC_MCP_PORT || 3847);
          const stillListening = await isPortListening(mcpPort);
          mcpPortCheck = { port: mcpPort, listening: stillListening, released: !stillListening };
          if (stillListening) {
            console.warn(`[mcp] MCP 已关闭，但端口 ${mcpPort} 仍有进程监听（可能是独立启动的 MCP 服务），端口尚未释放。`);
          } else {
            console.error(`[mcp] MCP 已关闭，端口 ${mcpPort} 已释放。`);
          }
        }
      }
      if (body.queue_enabled !== undefined) setSetting("queue_enabled", body.queue_enabled ? "1" : "0");
      if (body.research_default_target !== undefined) {
        const rawT = String(body.research_default_target || "auto").trim();
        const safeT = rawT === "gemini_web" || rawT === "gemini_app" ? rawT : "auto";
        setSetting("research_default_target", safeT);
      }
      if (body.news_enabled !== undefined) setSetting("news_enabled", body.news_enabled ? "1" : "0");
      if (body.news_extra_sources_enabled !== undefined) {
        setSetting("news_extra_sources_enabled", body.news_extra_sources_enabled ? "1" : "0");
      }
      if (body.hosts_enabled !== undefined) setSetting("hosts_enabled", body.hosts_enabled ? "1" : "0");
      if (body.ui_language !== undefined) {
        const nextLang = String(body.ui_language || "").toLowerCase().startsWith("en") ? "en" : "zh";
        setSetting("ui_language", nextLang);
      }
      if (body.onboarding_completed !== undefined) {
        setSetting("onboarding_completed", body.onboarding_completed ? "1" : "0");
      }
      if (body.auto_check_updates !== undefined) {
        setSetting("auto_check_updates", body.auto_check_updates ? "1" : "0");
      }
      if (body.auto_hot_update !== undefined) {
        setSetting("auto_hot_update", body.auto_hot_update ? "1" : "0");
      }
      for (const key of ["auto_write_handoff", "auto_verify_gate", "queue_automation_enabled"]) {
        if (body[key] !== undefined) setSetting(key, body[key] ? "1" : "0");
      }
      if (body.verify_max_retries !== undefined) {
        setSetting("verify_max_retries", String(Math.max(0, Math.min(10, Math.round(Number(body.verify_max_retries) || 0)))));
      }
      let toolProfileResult = null;
      if (body.tool_profile !== undefined) {
        const requested = String(body.tool_profile || "").trim().toLowerCase();
        if (!isRecognizedToolProfile(requested)) {
          sendJson(res, 400, { ok: false, error: `未知工具档位：${body.tool_profile}` });
          return true;
        }
        // Persist to ~/.gemini-cooperation/.env (throws on failure -> 500,
        // never silent) and apply to this process immediately: the HTTP MCP
        // endpoint builds a fresh server per request and re-reads the env,
        // so no engine restart is needed. Gemini still needs a new
        // session / MCP reconnect to re-list tools.
        toolProfileResult = writeToolProfileToEnvFile(requested);
        process.env.MAC_MCP_TOOL_PROFILE = toolProfileResult.profile;
      }
      sendJson(res, 200, {
        ok: true,
        settings: {
          ...getAllSettings(),
          tool_profile: readCurrentToolProfile(),
          tool_profile_options: TOOL_PROFILE_OPTIONS,
        },
        ...(toolProfileResult ? { tool_profile: toolProfileResult.profile, reconnect_required: true } : {}),
        ...(mcpPortCheck ? { mcp_port_check: mcpPortCheck } : {}),
      });
      return true;
    }

    if (pathname === "/api/cooperation/search/rebuild" && req.method === "POST") {
      sendJson(res, 200, rebuildSearchIndex());
      return true;
    }

    if (pathname === "/api/cooperation/import" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, importBundle(body));
      return true;
    }

    if (pathname === "/api/cooperation/import/takeout" && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = await importTakeoutHistory({
        content: body.content,
        filename: body.filename,
        folder_name: body.folder_name || "Takeout 历史导入",
        export_files: body.export_files !== false,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === "/api/cooperation/sync/push" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await syncPush(body.path));
      return true;
    }

    if (pathname === "/api/cooperation/sync/pull" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await syncPull(body.path));
      return true;
    }

    if (pathname === "/api/cooperation/preview/export-bundle" && req.method === "POST") {
      const body = await readJsonBody(req);
      const rawMarkdown = String(body.markdown || "");
      if (!rawMarkdown.trim()) {
        sendJson(res, 400, { ok: false, error: "markdown content is required" });
        return true;
      }
      const settings = getAllSettings();
      const baseExportDir = settings.effective_export_dir || path.join(homeDir(), "Documents", "GeminiExports");
      const rawTitle = String(body.title || "gemini-research").trim();
      const safeTitle = rawTitle
        .replace(/[\/\\:*?"<>|]+/g, "-")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "gemini-research";
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const bundleName = `${safeTitle}-${stamp}`;
      const bundleDir = path.join(baseExportDir, bundleName);
      const assetsDir = path.join(bundleDir, "assets");
      await fsp.mkdir(assetsDir, { recursive: true });

      const savedAssets = [];
      const mermaidSvgs = Array.isArray(body.mermaid_svgs) ? body.mermaid_svgs : [];
      for (let i = 0; i < mermaidSvgs.length; i += 1) {
        const svgStr = String(mermaidSvgs[i] || "").trim();
        if (!svgStr) continue;
        const filename = `diagram-${i + 1}.svg`;
        await fsp.writeFile(path.join(assetsDir, filename), svgStr, "utf8");
        savedAssets.push({ type: "mermaid_svg", file: `assets/${filename}` });
      }

      // Archive inline data-URI images, local images, and reachable remote images into assets/
      let rewrittenMd = rawMarkdown;
      const imgMatches = [...rawMarkdown.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)];
      const homeDirPath = homeDir();
      let imgIdx = 0;
      const extFromMime = (mime) => {
        const m = String(mime || "").toLowerCase();
        if (m.includes("png")) return ".png";
        if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
        if (m.includes("webp")) return ".webp";
        if (m.includes("gif")) return ".gif";
        if (m.includes("svg")) return ".svg";
        return ".png";
      };

      for (const m of imgMatches) {
        const fullMatch = m[0];
        const alt = m[1] || "image";
        const src = String(m[2] || "").trim();
        if (!src) continue;
        imgIdx += 1;
        try {
          if (src.startsWith("data:image/")) {
            const dm = src.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
            if (dm) {
              const ext = extFromMime(dm[1]);
              const filename = `image-${imgIdx}${ext}`;
              await fsp.writeFile(path.join(assetsDir, filename), Buffer.from(dm[2], "base64"));
              rewrittenMd = rewrittenMd.replace(fullMatch, `![${alt}](./assets/${filename})`);
              savedAssets.push({ type: "image", file: `assets/${filename}`, source: "data-uri" });
            }
          } else if (src.startsWith("/") || src.startsWith("~/") || src.startsWith("~\\") || /^[a-zA-Z]:[\\/]/.test(src)) {
            const resolved = path.resolve(expandTilde(src));
            if (resolved.startsWith(homeDirPath) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
              const ext = path.extname(resolved) || ".png";
              const filename = `image-${imgIdx}${ext}`;
              await fsp.copyFile(resolved, path.join(assetsDir, filename));
              rewrittenMd = rewrittenMd.replace(fullMatch, `![${alt}](./assets/${filename})`);
              savedAssets.push({ type: "image", file: `assets/${filename}`, source: resolved });
            }
          } else if (/^https?:\/\//i.test(src)) {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 4000);
            try {
              const imgRes = await fetch(src, { signal: ctrl.signal });
              if (imgRes.ok) {
                const ct = imgRes.headers.get("content-type") || "";
                const arrBuf = await imgRes.arrayBuffer();
                if (arrBuf.byteLength > 0 && arrBuf.byteLength <= 5 * 1024 * 1024) {
                  const ext = extFromMime(ct);
                  const filename = `image-${imgIdx}${ext}`;
                  await fsp.writeFile(path.join(assetsDir, filename), Buffer.from(arrBuf));
                  rewrittenMd = rewrittenMd.replace(fullMatch, `![${alt}](./assets/${filename})`);
                  savedAssets.push({ type: "image", file: `assets/${filename}`, source: src });
                }
              }
            } finally {
              clearTimeout(t);
            }
          }
        } catch {
          // Keep original reference if individual image archive fails
        }
      }

      const sources = Array.isArray(body.sources) ? body.sources : [];
      const thoughts = Array.isArray(body.thoughts) ? body.thoughts : [];
      if (sources.length && !/##\s*参考来源/.test(rewrittenMd)) {
        const srcBlock = sources
          .map((s, idx) => `${idx + 1}. [${String(s?.label || s?.url || "").trim()}](${String(s?.url || "").trim()})`)
          .join("\n");
        rewrittenMd = `${rewrittenMd.trimEnd()}\n\n## 参考来源\n\n${srcBlock}\n`;
      }

      const indexMdPath = path.join(bundleDir, "index.md");
      await fsp.writeFile(indexMdPath, rewrittenMd, "utf8");
      const metaPath = path.join(bundleDir, "research-meta.json");
      await fsp.writeFile(
        metaPath,
        JSON.stringify(
          {
            title: rawTitle,
            exported_at: new Date().toISOString(),
            source_count: sources.length,
            thought_count: thoughts.length,
            asset_count: savedAssets.length,
            sources,
            thoughts,
            assets: savedAssets,
          },
          null,
          2,
        ),
        "utf8",
      );

      let zipPath = "";
      const candidateZip = `${bundleDir}.zip`;
      try {
        const zipCmd = zipDirectoryCommand({ zipPath: candidateZip, bundleName, cwd: baseExportDir });
        await runPlatformCommand(zipCmd.file, zipCmd.args, {
          cwd: baseExportDir,
          timeout: 15000,
          env: { ...process.env, ...(zipCmd.env || {}) },
        });
        if (fs.existsSync(candidateZip)) zipPath = candidateZip;
      } catch {
        // Non-fatal: folder bundle is already saved
      }

      sendJson(res, 200, {
        ok: true,
        dir_path: bundleDir,
        index_md_path: indexMdPath,
        meta_path: metaPath,
        zip_path: zipPath,
        asset_count: savedAssets.length,
        source_count: sources.length,
      });
      return true;
    }

    // Queue endpoints
    if (pathname === "/api/cooperation/queue" && req.method === "POST") {
      const body = await readJsonBody(req);
      const item = addQueueItem(body);
      sendJson(res, 200, { ok: true, item });
      return true;
    }

    if (pathname === "/api/cooperation/queue/next" && req.method === "POST") {
      const item = popNextQueueItem();
      sendJson(res, 200, { ok: true, item });
      return true;
    }

    if (pathname === "/api/cooperation/queue/send-to-gemini" && req.method === "POST") {
      const body = await readJsonBody(req);
      let item = null;
      let claimToken = "";
      let textToSend = "";

      if (body.text && String(body.text).trim()) {
        textToSend = String(body.text).trim();
      } else if (body.id) {
        const existing = getQueueItemById(String(body.id));
        if (!existing) {
          sendJson(res, 404, { ok: false, error: "Queue item not found" });
          return true;
        }
        const pauseBlocker = getQueuePauseBlocker(existing.id);
        if (pauseBlocker) {
          sendJson(res, 200, {
            ok: true,
            item: existing,
            claimed: false,
            paused_blocked: true,
            paused_self: pauseBlocker.self,
            blocker_id: pauseBlocker.blocker?.id || "",
            copied: false,
            pasted: false,
            text: "",
            hint: pauseBlocker.self
              ? "该消息已暂停，请先取消暂停后再发送"
              : "前面有已暂停的消息，本条及后续消息均已暂停发送，请先取消前面的暂停",
          });
          return true;
        }
        // Atomic claim BEFORE handing out the text: a second HUD window /
        // auto-drain loop racing the same item gets claimed:false and no
        // text, so the same message can never be pasted twice. The item is
        // only marked sent after the native side confirms delivery.
        claimToken = String(body.claim_token || "").trim() || ("c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
        item = claimQueueItemForDispatch(existing.id, claimToken);
        if (!item) {
          sendJson(res, 200, { ok: true, item: existing, claimed: false, already_claimed: true, copied: false, pasted: false, text: "" });
          return true;
        }
        textToSend = composeQueueItemSendText(item);
      } else if (body.pop_next) {
        item = popNextQueueItem();
        if (!item) {
          sendJson(res, 200, { ok: true, item: null, copied: false, pasted: false });
          return true;
        }
        textToSend = composeQueueItemSendText(item);
      } else {
        sendJson(res, 400, { ok: false, error: "Provide id, pop_next: true, or text" });
        return true;
      }

      if (body.skip_paste) {
        const imgs = item ? readQueueItemImagesBase64(item.id) : [];
        const imgB64 = imgs[0]?.base64 || null;
        sendJson(res, 200, {
          ok: true,
          item,
          claimed: true,
          claim_token: claimToken,
          text: textToSend,
          image_base64: imgB64,
          images_base64: imgs.map((im) => im.base64),
        });
        return true;
      }

      const pasteRes = await pasteToGeminiApp(textToSend, {
        autoSend: Boolean(body.auto_send),
        createNewChat: Boolean(body.create_new_chat),
      });
      if (item && item.id && claimToken) {
        item = settleQueueItemClaim(item.id, claimToken, pasteRes.pasted ? "sent" : "release") || item;
      }
      if (item && item.id && pasteRes.pasted) {
        cleanupQueueItemAttachments(item.id);
      }
      sendJson(res, 200, { ...pasteRes, item });
      return true;
    }

    const dispatchResultMatch = pathname.match(/^\/api\/cooperation\/queue\/([^/]+)\/dispatch-result$/);
    if (dispatchResultMatch && req.method === "POST") {
      const body = await readJsonBody(req);
      const outcome = body.outcome === "sent" ? "sent" : body.outcome === "release" ? "release" : "";
      if (!outcome) {
        sendJson(res, 400, { ok: false, error: "outcome must be sent or release" });
        return true;
      }
      const item = settleQueueItemClaim(decodeURIComponent(dispatchResultMatch[1]), String(body.claim_token || ""), outcome);
      if (item && outcome === "sent") cleanupQueueItemAttachments(item.id);
      sendJson(res, 200, { ok: true, settled: Boolean(item), item });
      return true;
    }

    if (pathname === "/api/cooperation/queue/clear" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, ...clearQueueItems(body.mode || "sent") });
      return true;
    }

    if (pathname === "/api/cooperation/queue/reorder" && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = reorderQueueItems(body.ordered_ids || body.ids || []);
      sendJson(res, 200, result);
      return true;
    }

    const queueReorderMatch = pathname.match(/^\/api\/cooperation\/queue\/([^/]+)\/reorder$/);
    if (queueReorderMatch && req.method === "POST") {
      const body = await readJsonBody(req);
      const direction = body.direction === "down" ? "down" : "up";
      const result = reorderQueueItem(decodeURIComponent(queueReorderMatch[1]), direction);
      sendJson(res, 200, result);
      return true;
    }

    const queueItemMatch = pathname.match(/^\/api\/cooperation\/queue\/([^/]+)$/);
    if (queueItemMatch && req.method === "PATCH") {
      const body = await readJsonBody(req);
      const item = updateQueueItem(decodeURIComponent(queueItemMatch[1]), body);
      if (!item) {
        sendJson(res, 404, { ok: false, error: "Queue item not found" });
        return true;
      }
      sendJson(res, 200, { ok: true, item });
      return true;
    }

    if (queueItemMatch && req.method === "DELETE") {
      sendJson(res, 200, { ok: true, ...deleteQueueItem(decodeURIComponent(queueItemMatch[1])) });
      return true;
    }

    if (pathname === "/api/cooperation/prompts" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, prompt: upsertPrompt(body) });
      return true;
    }

    const promptUseMatch = pathname.match(/^\/api\/cooperation\/prompts\/([^/]+)\/use$/);
    if (promptUseMatch && req.method === "POST") {
      const prompt = incrementPromptUsage(decodeURIComponent(promptUseMatch[1]));
      if (!prompt) {
        sendJson(res, 404, { ok: false, error: "Prompt not found" });
        return true;
      }
      sendJson(res, 200, { ok: true, prompt });
      return true;
    }

    const promptPinMatch = pathname.match(/^\/api\/cooperation\/prompts\/([^/]+)\/pin$/);
    if (promptPinMatch && req.method === "POST") {
      const body = await readJsonBody(req);
      const prompt = togglePromptPin(decodeURIComponent(promptPinMatch[1]), body.is_pinned);
      if (!prompt) {
        sendJson(res, 404, { ok: false, error: "Prompt not found" });
        return true;
      }
      sendJson(res, 200, { ok: true, prompt });
      return true;
    }

    const promptDelMatch = pathname.match(/^\/api\/cooperation\/prompts\/([^/]+)$/);
    if (promptDelMatch && req.method === "DELETE") {
      sendJson(res, 200, { ok: true, ...deletePrompt(decodeURIComponent(promptDelMatch[1])) });
      return true;
    }

    if (pathname === "/api/cooperation/folders" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, folder: upsertFolder(body) });
      return true;
    }

    if (pathname === "/api/cooperation/folders/export-digest" && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = await exportFolderDigest(body);
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    const folderDelMatch = pathname.match(/^\/api\/cooperation\/folders\/([^/]+)$/);
    if (folderDelMatch && req.method === "DELETE") {
      sendJson(res, 200, { ok: true, ...deleteFolder(decodeURIComponent(folderDelMatch[1])) });
      return true;
    }

    if (pathname === "/api/cooperation/conversations" && req.method === "POST") {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, conversation: organizeConversation(body) });
      return true;
    }

    if (pathname === "/api/cooperation/conversations/auto-track" && req.method === "POST") {
      const body = await readJsonBody(req);
      const genericTitles = new Set([
        "", "默认会话", "当前会话", "gemini", "google gemini", "新会话", "新对话", "新建对话", "发起新对话", "new chat",
        "hi! how can i help you today?", "how can i help you today?", "how can i help you?",
        "where should we start?", "你好！今天我能帮你什么？", "有什么可以帮你？",
        "常规", "快速查看", "扩展程序", "用量限额", "用量", "使用限额", "设置", "偏好设置", "任务设置",
        "已关联的应用", "关联的应用", "权限", "调试",
        "快捷键", "账号", "帐户", "隐私", "关于", "外观", "通知", "通用",
        "general", "extensions", "quick look", "usage", "usage limits", "settings", "preferences",
        "shortcuts", "account", "privacy", "about", "appearance", "notifications",
        "tasks", "connected apps", "connectors", "computer use",
      ]);
      const isGenericOrNonChatTitle = (t) => {
        const s = String(t || "").trim().toLowerCase();
        return !s || s.length < 2 || genericTitles.has(s);
      };
      let dismissedSet = new Set();
      try {
        const rawDismissed = getSetting("dismissed_conv_ids", "[]");
        const arr = JSON.parse(rawDismissed);
        if (Array.isArray(arr)) dismissedSet = new Set(arr.map((x) => String(x || "").trim()).filter(Boolean));
      } catch {}
      const existingAll = listConversations({ limit: 500 });
      const localStore = readGeminiLocalSessions({ limit: 150, includeEmpty: true });
      const localById = new Map();
      for (const ls of localStore.sessions) {
        if (ls.chat_uuid) localById.set(ls.chat_uuid, ls);
        if (ls.robin_id) localById.set(ls.robin_id, ls);
      }

      let createdCount = 0;
      let updatedCount = 0;
      let errorCount = 0;
      let primaryConv = null;

      const cleanSidebarTitle = (raw) => {
        let s = String(raw || "").trim();
        let pinned = false;
        const pinRe = /(?:[，,]\s*(?:已固定|pinned))$/i;
        const statusRe = /(?:[，,]\s*(?:准备就绪|ready|需要注意|needs attention|正在生成|正在回复|生成中|generating|responding|等待确认|等待回复))$/i;
        for (let i = 0; i < 4; i += 1) {
          const prev = s;
          s = s.replace(statusRe, "").trim();
          if (pinRe.test(s)) {
            pinned = true;
            s = s.replace(pinRe, "").trim();
          }
          if ((s.startsWith("“") && s.endsWith("”")) || (s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("‘") && s.endsWith("’"))) {
            s = s.slice(1, -1).trim();
          }
          if (s === prev) break;
        }
        return { title: s, isPinned: pinned };
      };

      const upsertTrackedConv = ({ rawTitle, rawSessionKey = "", rawConvId = "", isPinned = false }) => {
        const cleaned = cleanSidebarTitle(rawTitle);
        const cleanTitle = cleaned.title;
        const effectivePinned = Boolean(isPinned || cleaned.isPinned);
        if (isGenericOrNonChatTitle(cleanTitle)) return null;
        const cleanConvId = String(rawConvId || "").trim();
        const sKey = makeSessionKeyFromTitle(cleanTitle) || String(rawSessionKey || "").trim();
        if ((cleanConvId && dismissedSet.has(cleanConvId)) || (sKey && dismissedSet.has(sKey))) {
          return null;
        }
        const localMeta = cleanConvId ? localById.get(cleanConvId) : null;
        const realUpdatedAt = localMeta?.last_reply_at || localMeta?.updated_at || undefined;

        // Pass 1: exact gemini_conv_id match takes strict priority so two distinct
        // chats with the same title never collide or trigger UNIQUE constraint errors.
        let found = cleanConvId
          ? (existingAll.find((c) => c.gemini_conv_id === cleanConvId) || null)
          : null;
        // Pass 2: only match unbound records (no conflicting gemini_conv_id) by session_key/title
        if (!found) {
          found = existingAll.find(
            (c) =>
              (!cleanConvId || !c.gemini_conv_id) &&
              ((sKey && sKey !== "sess_default" && c.session_key === sKey) ||
                String(c.title || "").trim().toLowerCase() === cleanTitle.toLowerCase()),
          ) || null;
        }

        try {
          if (found) {
            const needsId = Boolean(cleanConvId) && found.gemini_conv_id !== cleanConvId;
            const needsKey = !found.session_key || found.session_key === "sess_default" || found.session_key !== sKey;
            const needsTitle = found.title !== cleanTitle;
            const needsPin = effectivePinned && !found.is_starred;
            const foundMs = found.updated_at ? Date.parse(found.updated_at) : 0;
            const realMs = realUpdatedAt ? Date.parse(realUpdatedAt) : 0;
            const needsTime = Boolean(realMs) && (!Number.isFinite(foundMs) || realMs > foundMs);
            if (needsId || needsKey || needsTitle || needsPin || needsTime) {
              const nextUpdatedAt = needsTime ? realUpdatedAt : (found.updated_at || realUpdatedAt);
              const updated = organizeConversation({
                id: found.id,
                title: cleanTitle,
                gemini_conv_id: cleanConvId || undefined,
                session_key: sKey,
                is_starred: needsPin ? true : undefined,
                updated_at: nextUpdatedAt,
              });
              Object.assign(found, updated);
              updatedCount += 1;
              return updated;
            }
            return found;
          }

          const created = organizeConversation({
            title: cleanTitle,
            session_key: sKey,
            gemini_conv_id: cleanConvId || undefined,
            folder_id: null,
            is_starred: effectivePinned,
            tags: [],
            summary: "",
            updated_at: realUpdatedAt,
          });
          existingAll.push(created);
          createdCount += 1;
          return created;
        } catch {
          errorCount += 1;
          return null;
        }
      };

      // Primary source: exact sidebar.conversation.<c_xxxx> items from Gemini.app AX tree
      const sidebarConvs = Array.isArray(body.sidebar_conversations) ? body.sidebar_conversations : [];
      for (const item of sidebarConvs.slice(0, 120)) {
        upsertTrackedConv({
          rawTitle: item?.title,
          rawSessionKey: item?.session_key || "",
          rawConvId: item?.conv_id || "",
          isPinned: Boolean(item?.is_pinned),
        });
      }

      // Active focused window title (only if not already covered by sidebar_conversations)
      const mainTitle = String(body.title || "").trim();
      if (mainTitle) {
        primaryConv = upsertTrackedConv({ rawTitle: mainTitle, rawSessionKey: body.session_key || "" });
      }

      const activeSessions = Array.isArray(body.active_sessions) ? body.active_sessions : [];
      for (const s of activeSessions) {
        const t = String(s?.session_title || "").trim();
        if (t) upsertTrackedConv({ rawTitle: t, rawSessionKey: s?.session_key || "" });
      }

      // Backward-compatible fallback if only sidebar_titles strings were provided (e.g. unit tests)
      if (!sidebarConvs.length && Array.isArray(body.sidebar_titles)) {
        for (const t of body.sidebar_titles.slice(0, 80)) {
          upsertTrackedConv({ rawTitle: t });
        }
      }

      // Purge pre-existing unbound ghost rows whose titles are Gemini welcome/settings/Quick Look chrome
      for (const c of existingAll) {
        if (!c.gemini_conv_id && !c.folder_id && !c.summary && !(Array.isArray(c.tags) && c.tags.length) && isGenericOrNonChatTitle(c.title)) {
          try {
            const del = deleteConversation(c.id);
            if (del?.deleted) updatedCount += 1;
          } catch {}
        }
      }

      // Clean up any pre-existing empty-ID ghost rows that duplicate a real conv_id row
      const dedupeRes = dedupeGhostConversations();
      if (dedupeRes.merged > 0) updatedCount += dedupeRes.merged;

      sendJson(res, 200, {
        ok: true,
        created: createdCount > 0,
        created_count: createdCount,
        updated_count: updatedCount,
        deduped_count: dedupeRes.merged,
        error_count: errorCount,
        local_store_available: localStore.available,
        local_store_count: localStore.sessions.length,
        conversation: primaryConv,
      });
      return true;
    }

    if (pathname === "/api/cooperation/conversations/batch" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (body.action === "delete") {
        const cleanIds = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((x) => String(x || "").trim()).filter(Boolean))];
        let removed = 0;
        for (const id of cleanIds) {
          const r = deleteConversation(id);
          if (r?.deleted) removed += 1;
        }
        sendJson(res, 200, { ok: true, action: "delete", updated: removed, ids: cleanIds });
        return true;
      }
      sendJson(res, 200, batchUpdateConversations(body));
      return true;
    }

    const convMoveMatch = pathname.match(/^\/api\/cooperation\/conversations\/([^/]+)\/move$/);
    if (convMoveMatch && req.method === "POST") {
      const id = decodeURIComponent(convMoveMatch[1]);
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, conversation: moveConversationToFolder(id, body.folder_id ?? null) });
      return true;
    }

    const convOpenMatch = pathname.match(/^\/api\/cooperation\/conversations\/([^/]+)\/open$/);
    if (convOpenMatch && req.method === "POST") {
      const id = decodeURIComponent(convOpenMatch[1]);
      const body = await readJsonBody(req);
      const mode = body.mode || "native";
      const conv = getConversationById(id);

      if (mode === "file") {
        if (!conv?.export_path) {
          sendJson(res, 404, { ok: false, error: "No export_path linked to this conversation" });
          return true;
        }
        sendJson(res, 200, await openExportedFile(conv.export_path, Boolean(body.reveal)));
        return true;
      }

      const convId = conv?.gemini_conv_id || id;
      const resOpen = await openGeminiConversation(convId, mode, body.shortcut_name);
      sendJson(res, 200, { ...resOpen, urls: buildConversationUrls(convId) });
      return true;
    }

    const convDelMatch = pathname.match(/^\/api\/cooperation\/conversations\/([^/]+)$/);
    if (convDelMatch && req.method === "DELETE") {
      const targetId = decodeURIComponent(convDelMatch[1]);
      const existingConv = getConversationById(targetId);
      const delRes = deleteConversation(targetId);
      if (delRes?.deleted && existingConv && url.searchParams.get("suppress") === "1") {
        try {
          const prev = JSON.parse(getSetting("dismissed_conv_ids", "[]"));
          const set = new Set(Array.isArray(prev) ? prev : []);
          if (existingConv.gemini_conv_id) set.add(existingConv.gemini_conv_id);
          if (existingConv.session_key && existingConv.session_key !== "sess_default") set.add(existingConv.session_key);
          setSetting("dismissed_conv_ids", JSON.stringify([...set].slice(-500)));
        } catch {}
      }
      sendJson(res, 200, { ok: true, ...delRes });
      return true;
    }

    sendJson(res, 404, { ok: false, error: "Cooperation endpoint not found" });
    return true;
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message || "Bad request" });
    return true;
  }
}
