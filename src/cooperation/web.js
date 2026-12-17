import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addQueueItem,
  appendFileToActiveCheckpoint,
  batchUpdateConversations,
  clearQueueItems,
  cooperationEvents,
  deleteConversation,
  deleteFolder,
  deletePrompt,
  deleteQueueItem,
  exportBundle,
  exportFolderDigest,
  getAllSettings,
  getCooperationDbPath,
  getConversationById,
  getDbDataVersion,
  getQueueItemById,
  getQueueItemImageFile,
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
import { toolEvents } from "../audit.js";
import { getActiveWorkspaceInfo } from "../tools/workspace.js";
import { handleWorkspaceRoutes } from "./routes/workspace.js";
import { handleChangesRoutes } from "./routes/changes.js";
import { handleVerifyGateRoutes } from "./routes/verify_gate.js";
import { handleSyncRoutes } from "./routes/sync.js";
import { handleNewsRoutes } from "./routes/news.js";
import { handleTunnelRoutes } from "./routes/tunnel.js";
import { handlePinRoutes } from "./routes/pin.js";
import { handleResearchBridgeRoutes } from "./routes/research_bridge.js";
import { checkForUpdates, checkForHotUpdate, getCurrentAppVersion, getHotUpdateRuntimeInfo } from "./updater.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = path.join(__dirname, "vendor");
const HUD_DIR = path.join(__dirname, "hud");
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
let versionPollTimer = null;
let lastObservedDataVersion = null;

export function getCooperationToken() {
  return COOPERATION_TOKEN;
}

function readMacClipboard() {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/pbpaste",
      [],
      {
        maxBuffer: 5 * 1024 * 1024,
        timeout: 4000,
        encoding: "utf8",
        env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", LC_CTYPE: "UTF-8" },
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout || "");
      },
    );
  });
}

function writeMacClipboard(text) {
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/pbcopy", [], { timeout: 4000 }, (err) => {
      if (err) reject(err);
      else resolve({ ok: true });
    });
    child.stdin?.end(String(text ?? ""), "utf8");
  });
}

function openPathInFinderOrDefault(targetPath, reveal = false) {
  const resolved = path.resolve(String(targetPath || "").replace(/^~(?=\/|$)/, os.homedir()));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: ${resolved}`);
  }
  const args = reveal ? ["-R", resolved] : [resolved];
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", args, { timeout: 10000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(stderr?.trim() || err.message));
      else resolve({ ok: true, path: resolved, reveal: Boolean(reveal) });
    });
  });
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

function renderCooperationHtml(token) {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-style="song" data-theme="light">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Gemini Cooperation · 本地协作面板</title>
<script>
(() => {
  try {
    const p = new URLSearchParams(location.search);
    const s = p.get("style") || localStorage.getItem("gemini_cooperation_style_v1") || "song";
    const t = p.get("theme") || localStorage.getItem("gemini_cooperation_theme_ink_v2") || "light";
    document.documentElement.setAttribute("data-style", s === "ink" ? "ink" : "song");
    document.documentElement.setAttribute("data-theme", t === "dark" ? "dark" : "light");
  } catch {}
})();
</script>
<link rel="manifest" href="/cooperation/manifest.webmanifest" />
<link rel="stylesheet" href="/cooperation/vendor/katex.min.css" />
<link rel="stylesheet" href="/cooperation/hud/hud.css" />
<style>
  :root {
    color-scheme: dark light;
    /* ===== 风格 A：水墨风 · 玄墨朱砂（Prism Ink 五色深卷） ===== */
    --bg: #0A0A0A;
    --panel: rgba(20, 20, 19, 0.86);
    --panel-solid: #141413;
    --panel-2: rgba(240, 237, 230, 0.048);
    --panel-hover: rgba(240, 237, 230, 0.09);
    --seg-track: transparent;
    --seg-active: #1E1E1C;
    --border: rgba(240, 237, 230, 0.095);
    --border-strong: rgba(240, 237, 230, 0.17);
    --inner-glow: none;
    --card-glaze: none;
    --text: #F0EDE6;
    --muted: #C6C4BD;
    --tertiary: #888782;
    --ink-solid: #E4E1D9;
    --ink-on: #0A0A0A;
    --seal: #C8282B;
    --seal-soft: rgba(200, 40, 43, 0.14);
    --seal-border: rgba(200, 40, 43, 0.44);
    --accent: #DFDCD4;
    --accent-soft: rgba(240, 237, 230, 0.10);
    --accent-border: rgba(240, 237, 230, 0.28);
    --accent-2: #B8B6AE;
    --ok: #E2DFD7;
    --ok-soft: rgba(240, 237, 230, 0.09);
    --ok-border: rgba(240, 237, 230, 0.24);
    --warn: #C6C4BD;
    --warn-soft: rgba(240, 237, 230, 0.08);
    --warn-border: rgba(240, 237, 230, 0.24);
    --danger: #C8282B;
    --danger-soft: rgba(200, 40, 43, 0.14);
    --danger-border: rgba(200, 40, 43, 0.44);
    /* 额度专用高辨识语义色（水墨暗色：青竹绿 / 琥珀金 / 朱砂红） */
    --q-track: rgba(240, 237, 230, 0.12);
    --q-ok: #52D69A;
    --q-ok-grad: linear-gradient(90deg, #2EA974, #5FE0A6);
    --q-ok-glow: 0 0 8px rgba(82, 214, 154, 0.34);
    --q-warn: #F5B84B;
    --q-warn-grad: linear-gradient(90deg, #DC9224, #FACB6B);
    --q-warn-glow: 0 0 8px rgba(245, 184, 75, 0.34);
    --q-danger: #F05255;
    --q-danger-grad: linear-gradient(90deg, #C8282B, #F46669);
    --q-danger-glow: 0 0 8px rgba(240, 82, 85, 0.38);
    --q-danger-track: rgba(200, 40, 43, 0.22);
    --q-danger-border: rgba(240, 82, 85, 0.48);
    --src-official: #F0EDE6;
    --src-github: #C6C4BD;
    --src-paper: #D8D5CD;
    --src-forum: #A8A69E;
    --src-media: #C8282B;
    --font-body: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", sans-serif;
    --font-title: "Songti SC", "STSong", "Noto Serif SC", serif;
    --font-brand: "Kaiti SC", "STKaiti", "Songti SC", serif;
    --r-sm: 2px;
    --r-md: 6px;
    --r-lg: 10px;
    --radius: 10px;
    --fs-xs: 11px;
    --fs-sm: 12px;
    --fs-md: 13px;
    --fs-lg: 15px;
    --fs-xl: 18px;
    --header-bg: rgba(10, 10, 10, 0.88);
    --code-bg: #0E0E0D;
    --preview-sub: rgba(240, 237, 230, 0.86);
    --shadow: 0 2px 10px rgba(0, 0, 0, 0.42);
    --shadow-lg: 0 16px 40px rgba(0, 0, 0, 0.62);
    --focus-ring: 0 0 0 2.5px rgba(240, 237, 230, 0.34);
    --ink-painting: url("/cooperation/hud/assets/ink-bg-dark.jpg");
    --ink-art-op: 0.60;
    --ink-veil: linear-gradient(90deg, rgba(6, 6, 6, 0.18) 0%, rgba(8, 8, 7, 0.56) 14%, rgba(8, 8, 7, 0.74) 30%, rgba(8, 8, 7, 0.74) 70%, rgba(8, 8, 7, 0.56) 86%, rgba(6, 6, 6, 0.18) 100%);
    --feibai-h: linear-gradient(90deg, transparent, rgba(240, 237, 230, 0.28) 16%, rgba(240, 237, 230, 0.75) 50%, rgba(240, 237, 230, 0.24) 84%, transparent);
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
    --ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);
  }
  :root[data-theme="light"] {
    /* ===== 风格 A：水墨风 · 烟波素宣（Prism Ink 五色素宣） ===== */
    --bg: #F4EFE2;
    --panel: rgba(250, 246, 236, 0.88);
    --panel-solid: #FAF6EC;
    --panel-2: rgba(28, 24, 18, 0.055);
    --panel-hover: rgba(28, 24, 18, 0.095);
    --seg-track: transparent;
    --seg-active: #FAF6EC;
    --border: rgba(28, 24, 18, 0.12);
    --border-strong: rgba(28, 24, 18, 0.20);
    --inner-glow: none;
    --card-glaze: none;
    --text: #1B1814;
    --muted: #443E36;
    --tertiary: #6D6B65;
    --ink-solid: #1D1D1A;
    --ink-on: #FAF8F3;
    --seal: #B51F24;
    --seal-soft: rgba(181, 31, 36, 0.10);
    --seal-border: rgba(181, 31, 36, 0.38);
    --accent: #1D1D1A;
    --accent-soft: rgba(22, 22, 20, 0.08);
    --accent-border: rgba(22, 22, 20, 0.26);
    --accent-2: #443E36;
    --ok: #1D1D1A;
    --ok-soft: rgba(22, 22, 20, 0.075);
    --ok-border: rgba(22, 22, 20, 0.22);
    --warn: #5D574E;
    --warn-soft: rgba(28, 24, 18, 0.08);
    --warn-border: rgba(28, 24, 18, 0.24);
    --danger: #B51F24;
    --danger-soft: rgba(181, 31, 36, 0.10);
    --danger-border: rgba(181, 31, 36, 0.38);
    /* 额度专用高辨识语义色（水墨浅色：松烟黛绿 / 赭石藤黄 / 朱砂红） */
    --q-track: rgba(28, 24, 18, 0.10);
    --q-ok: #1E7E57;
    --q-ok-grad: linear-gradient(90deg, #196B49, #2E9B6E);
    --q-ok-glow: none;
    --q-warn: #BA6D12;
    --q-warn-grad: linear-gradient(90deg, #A45D0D, #D6841E);
    --q-warn-glow: none;
    --q-danger: #C4242A;
    --q-danger-grad: linear-gradient(90deg, #A91C22, #D9383E);
    --q-danger-glow: none;
    --q-danger-track: rgba(196, 36, 42, 0.13);
    --q-danger-border: rgba(196, 36, 42, 0.38);
    --src-official: #1B1814;
    --src-github: #443E36;
    --src-paper: #2C2B28;
    --src-forum: #5D574E;
    --src-media: #B51F24;
    --header-bg: rgba(244, 239, 226, 0.88);
    --code-bg: #EDE6D8;
    --preview-sub: rgba(27, 24, 20, 0.86);
    --shadow: 0 2px 8px rgba(22, 22, 20, 0.05);
    --shadow-lg: 0 12px 32px rgba(22, 22, 20, 0.13);
    --focus-ring: 0 0 0 2.5px rgba(22, 22, 20, 0.26);
    --ink-painting: url("/cooperation/hud/assets/ink-bg-light.jpg");
    --ink-art-op: 0.56;
    --ink-veil: linear-gradient(90deg, rgba(244, 239, 226, 0.10) 0%, rgba(244, 239, 226, 0.44) 14%, rgba(244, 239, 226, 0.66) 30%, rgba(244, 239, 226, 0.66) 70%, rgba(244, 239, 226, 0.44) 86%, rgba(244, 239, 226, 0.10) 100%);
    --feibai-h: linear-gradient(90deg, transparent, rgba(22, 22, 20, 0.26) 16%, rgba(22, 22, 20, 0.78) 50%, rgba(22, 22, 20, 0.22) 84%, transparent);
  }
  :root[data-style="song"] {
    /* ===== 风格 B：宋韵 · 梅兰竹菊黑底描金（玄墨 + 复古描金 + 石青 + 朱砂） ===== */
    --bg: #1B1C15;
    --panel: rgba(31, 31, 25, 0.84);
    --panel-solid: #1F1F19;
    --panel-2: rgba(212, 176, 98, 0.06);
    --panel-hover: rgba(212, 176, 98, 0.12);
    --seg-active: #28271F;
    --border: rgba(204, 168, 96, 0.16);
    --border-strong: rgba(212, 176, 98, 0.34);
    --card-glaze: inset 0 1px 0 rgba(243, 237, 224, 0.06), 0 4px 16px rgba(0, 0, 0, 0.30);
    --text: #F3EDE0;
    --muted: #AEA493;
    --tertiary: #7D7567;
    --ink-solid: #D4B062;
    --ink-on: #181712;
    --seal: #D9635B;
    --seal-soft: rgba(217, 99, 91, 0.14);
    --seal-border: rgba(217, 99, 91, 0.42);
    --accent: #D4B062;
    --accent-soft: rgba(212, 176, 98, 0.13);
    --accent-border: rgba(212, 176, 98, 0.38);
    --accent-2: #7CA4B8;
    --ok: #D4B062;
    --ok-soft: rgba(212, 176, 98, 0.12);
    --ok-border: rgba(212, 176, 98, 0.34);
    --warn: #C79642;
    --warn-soft: rgba(199, 150, 66, 0.14);
    --warn-border: rgba(199, 150, 66, 0.38);
    --danger: #D9635B;
    --danger-soft: rgba(217, 99, 91, 0.14);
    --danger-border: rgba(217, 99, 91, 0.42);
    /* 额度专用高辨识语义色（宋韵暗色：汝窑翡翠青 / 泥金琥珀 / 宋瓷朱砂） */
    --q-track: rgba(212, 176, 98, 0.13);
    --q-ok: #5ED0A8;
    --q-ok-grad: linear-gradient(90deg, #3FA885, #76DFBA);
    --q-ok-glow: 0 0 8px rgba(94, 208, 168, 0.32);
    --q-warn: #F0B94D;
    --q-warn-grad: linear-gradient(90deg, #D4962A, #F7CB6E);
    --q-warn-glow: 0 0 8px rgba(240, 185, 77, 0.32);
    --q-danger: #EE6A62;
    --q-danger-grad: linear-gradient(90deg, #CC4A42, #F57F78);
    --q-danger-glow: 0 0 8px rgba(238, 106, 98, 0.36);
    --q-danger-track: rgba(217, 99, 91, 0.22);
    --q-danger-border: rgba(238, 106, 98, 0.46);
    --src-official: #7CA4B8;
    --src-github: #D4B062;
    --src-paper: #C4B49A;
    --src-forum: #C79642;
    --src-media: #D9635B;
    --r-sm: 4px;
    --r-md: 8px;
    --r-lg: 12px;
    --radius: 12px;
    --header-bg: rgba(27, 28, 21, 0.80);
    --code-bg: #151610;
    --preview-sub: rgba(243, 237, 224, 0.86);
    --shadow: 0 3px 14px rgba(0, 0, 0, 0.30);
    --shadow-lg: 0 16px 40px rgba(0, 0, 0, 0.50);
    --focus-ring: 0 0 0 2.5px rgba(212, 176, 98, 0.32);
    --song-painting: url("/cooperation/hud/assets/song-bg-dark.jpg");
    --song-art-op: 0.76;
    --song-veil: radial-gradient(ellipse 68% 68% at 50% 50%, rgba(27, 28, 21, 0.36), transparent 86%);
  }
  :root[data-style="song"][data-theme="light"] {
    /* ===== 风格 B：宋韵 · 梅兰竹菊暖米白描金（暖米白 + 复古金箔 + 矿物质石青 + 朱砂） ===== */
    --bg: #F7F5EA;
    --panel: rgba(254, 252, 246, 0.84);
    --panel-solid: #FEFCF6;
    --panel-2: rgba(154, 116, 43, 0.055);
    --panel-hover: rgba(154, 116, 43, 0.10);
    --seg-active: #FEFCF6;
    --border: rgba(168, 134, 68, 0.22);
    --border-strong: rgba(154, 116, 43, 0.42);
    --card-glaze: inset 0 1px 0 rgba(255, 255, 255, 0.92), 0 3px 14px rgba(38, 31, 23, 0.036);
    --text: #261F17;
    --muted: #63584A;
    --tertiary: #8F8372;
    --ink-solid: #2B4F66;
    --ink-on: #FAF6EE;
    --seal: #B53A32;
    --seal-soft: rgba(181, 58, 50, 0.09);
    --seal-border: rgba(181, 58, 50, 0.36);
    --accent: #2B4F66;
    --accent-soft: rgba(43, 79, 102, 0.09);
    --accent-border: rgba(43, 79, 102, 0.34);
    --accent-2: #9A742B;
    --ok: #2B4F66;
    --ok-soft: rgba(43, 79, 102, 0.09);
    --ok-border: rgba(43, 79, 102, 0.32);
    --warn: #9A742B;
    --warn-soft: rgba(154, 116, 43, 0.10);
    --warn-border: rgba(154, 116, 43, 0.36);
    --danger: #B53A32;
    --danger-soft: rgba(181, 58, 50, 0.09);
    --danger-border: rgba(181, 58, 50, 0.36);
    /* 额度专用高辨识语义色（宋韵浅色：天青石绿 / 古金琥珀 / 朱砂） */
    --q-track: rgba(154, 116, 43, 0.12);
    --q-ok: #1E7A63;
    --q-ok-grad: linear-gradient(90deg, #186653, #2E9A7F);
    --q-ok-glow: none;
    --q-warn: #B56E14;
    --q-warn-grad: linear-gradient(90deg, #9C5C0E, #CF8320);
    --q-warn-glow: none;
    --q-danger: #C23830;
    --q-danger-grad: linear-gradient(90deg, #A92D26, #D84D45);
    --q-danger-glow: none;
    --q-danger-track: rgba(194, 56, 48, 0.13);
    --q-danger-border: rgba(194, 56, 48, 0.38);
    --src-official: #2B4F66;
    --src-github: #9A742B;
    --src-paper: #5C5244;
    --src-forum: #8F6128;
    --src-media: #B53A32;
    --header-bg: rgba(247, 245, 234, 0.80);
    --code-bg: #EFECE0;
    --preview-sub: rgba(38, 31, 23, 0.86);
    --shadow: 0 2px 12px rgba(38, 31, 23, 0.04);
    --shadow-lg: 0 14px 36px rgba(38, 31, 23, 0.11);
    --focus-ring: 0 0 0 2.5px rgba(43, 79, 102, 0.28);
    --song-painting: url("/cooperation/hud/assets/song-bg-light.jpg");
    --song-art-op: 0.78;
    --song-veil: radial-gradient(ellipse 68% 68% at 50% 50%, rgba(247, 245, 234, 0.36), transparent 86%);
  }
  ::selection { background: var(--accent-soft); color: var(--text); }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    position: relative;
    background: var(--bg);
    color: var(--text);
    font-family: var(--font-body);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    caret-color: var(--accent);
    font-size: var(--fs-md);
    letter-spacing: 0.01em;
    line-height: 1.6;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  /* ===== 水墨风背景（双态水墨画卷 + 中轴护眼留白雾层） ===== */
  body::before {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background-image: var(--ink-painting);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    opacity: var(--ink-art-op);
  }
  body::after {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background: var(--ink-veil);
  }
  body.no-mountain::before { opacity: 0; }
  body.no-mountain::after { display: none; }
  /* ===== 宋韵背景（新中式青绿勾金工笔 + 宋式留白：四角梅兰竹菊画卷 + 中央净宣柔雾） ===== */
  :root[data-style="song"] body::before {
    background-image: var(--song-painting);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    opacity: var(--song-art-op);
  }
  :root[data-style="song"] body::after {
    inset: 0;
    width: auto;
    height: auto;
    opacity: 1;
    background: var(--song-veil);
    -webkit-mask: none;
            mask: none;
  }
  :root[data-style="song"] body.no-mountain::before { opacity: 0; }
  :root[data-style="song"] body.no-mountain::after { display: none; }
  /* ===== 宋韵专属 UI 气质覆写（暖米白宣纸 · 复古描金 · 矿物质石青） ===== */
  :root[data-style="song"] header {
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }
  :root[data-style="song"] .brand {
    font-family: var(--font-title);
    font-weight: 600;
    letter-spacing: 0.12em;
  }
  :root[data-style="song"] .brand-badge {
    border-radius: 50%;
    background: var(--accent);
    color: var(--ink-on);
    font-family: var(--font-title);
    font-size: 12px;
    font-weight: 600;
    box-shadow: inset 0 0 0 1.5px rgba(212, 176, 98, 0.65);
  }
  :root[data-style="song"] .tab-btn.active {
    color: var(--accent);
  }
  :root[data-style="song"] .tab-btn.active::after {
    left: 10px;
    right: 10px;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--accent-2) 18%, var(--accent) 50%, var(--accent-2) 82%, transparent);
    border-radius: 2px;
  }
  :root[data-style="song"] .card,
  :root[data-style="song"] .folder-sidebar,
  :root[data-style="song"] .queue-session-group,
  :root[data-style="song"] .preview-box,
  :root[data-style="song"] .section-box {
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    box-shadow: var(--card-glaze);
  }
  :root[data-style="song"] button.btn:not(.primary):not(.ok):not(.danger),
  :root[data-style="song"] label.btn:not(.primary):not(.ok):not(.danger) {
    background: var(--panel);
  }
  :root[data-style="song"] button.btn:not(.primary):not(.ok):not(.danger):hover,
  :root[data-style="song"] label.btn:not(.primary):not(.ok):not(.danger):hover {
    background: var(--panel-hover);
  }
  :root[data-style="song"] input[type="search"],
  :root[data-style="song"] .toolbar > input.grow[type="text"] {
    background: var(--panel);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    padding: 7px 11px;
  }
  :root[data-style="song"] input[type="search"]:focus,
  :root[data-style="song"] .toolbar > input.grow[type="text"]:focus {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
  :root[data-style="song"] .quota-bar-fill:not(.warn):not(.danger) {
    background: var(--q-ok-grad);
    box-shadow: var(--q-ok-glow);
    opacity: 1;
  }
  :root[data-style="song"] .tag {
    color: var(--accent-2);
    border-color: color-mix(in srgb, var(--accent-2) 42%, transparent);
    background: color-mix(in srgb, var(--accent-2) 8%, transparent);
  }
  /* 顶栏一键风格切换胶囊（宋韵 / 水墨） */
  .style-quick-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 9px;
    margin-bottom: 9px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--panel);
    color: var(--muted);
    font-family: var(--font-title);
    font-size: var(--fs-xs);
    font-weight: 600;
    letter-spacing: 0.08em;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 200ms ease, border-color 200ms ease, background-color 200ms ease;
  }
  .style-quick-btn:hover {
    color: var(--text);
    border-color: var(--accent-border);
    background: var(--panel-hover);
  }
  .style-quick-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--seal);
    flex-shrink: 0;
  }
  :root[data-style="song"] .style-quick-dot {
    background: var(--accent);
  }
  /* 顶栏右侧操作胶囊（如额度页「立即刷新」） */
  .header-action-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 10px;
    margin-bottom: 9px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--panel);
    color: var(--text);
    font-family: inherit;
    font-size: var(--fs-xs);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 180ms ease, border-color 180ms ease, background-color 180ms ease, transform 120ms ease;
  }
  .header-action-btn:hover {
    border-color: var(--accent-border);
    background: var(--panel-hover);
  }
  .header-action-btn:active {
    transform: scale(0.97);
  }
  .header-action-btn:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
  }
  .header-action-btn:disabled {
    opacity: 0.62;
    cursor: default;
  }
  .header-action-btn .refresh-ico {
    flex-shrink: 0;
    transition: transform 200ms ease;
  }
  @keyframes headerRefreshSpin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  .header-action-btn.is-spinning .refresh-ico,
  .quota-float-refresh.is-spinning .refresh-ico {
    animation: headerRefreshSpin 0.85s linear infinite;
  }
  /* 额度页下滑后右下角轻悬浮刷新胶囊（与顶栏「立即刷新」状态实时同步） */
  .quota-float-refresh {
    position: fixed;
    right: 20px;
    bottom: 20px;
    z-index: 60;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 34px;
    padding: 0 13px;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: color-mix(in srgb, var(--panel-solid) 86%, transparent);
    backdrop-filter: saturate(180%) blur(18px);
    -webkit-backdrop-filter: saturate(180%) blur(18px);
    color: var(--text);
    font-family: inherit;
    font-size: var(--fs-xs);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.02em;
    box-shadow: var(--shadow-lg), inset 0 0.5px 0 rgba(255, 255, 255, 0.1);
    cursor: pointer;
    opacity: 0;
    transform: translateY(10px) scale(0.96);
    pointer-events: none;
    transition: opacity 200ms ease, transform 200ms ease, border-color 180ms ease, background-color 180ms ease;
  }
  .quota-float-refresh.visible {
    opacity: 1;
    transform: translateY(0) scale(1);
    pointer-events: auto;
  }
  .quota-float-refresh:hover {
    border-color: var(--accent-border);
    background: var(--panel-solid);
  }
  .quota-float-refresh:active {
    transform: translateY(0) scale(0.97);
  }
  .quota-float-refresh:focus-visible {
    outline: none;
    box-shadow: var(--shadow-lg), var(--focus-ring);
  }
  .quota-float-refresh:disabled {
    opacity: 0.72;
    cursor: default;
  }
  .quota-float-refresh .refresh-ico {
    flex-shrink: 0;
  }
  @media (prefers-reduced-motion: reduce) {
    .header-action-btn.is-spinning .refresh-ico,
    .quota-float-refresh.is-spinning .refresh-ico { animation: none; }
    .quota-float-refresh { transition: opacity 120ms ease; transform: none; }
    .quota-float-refresh.visible { transform: none; }
  }
  .style-seg {
    display: inline-flex;
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    overflow: hidden;
    background: var(--panel);
  }
  .style-seg-btn {
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 5px 12px;
    font-size: var(--fs-sm);
    font-family: inherit;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 180ms ease, color 180ms ease;
  }
  .style-seg-btn + .style-seg-btn {
    border-left: 1px solid var(--border);
  }
  .style-seg-btn.active {
    background: var(--ink-solid);
    color: var(--ink-on);
    font-weight: 600;
  }
  header, main, .ax-warning-banner, .pin-approval-banner { position: relative; z-index: 1; }
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--header-bg);
    border-bottom: 1px solid var(--border);
    padding: 10px 20px 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: nowrap;
    overflow-x: auto;
    scrollbar-width: none;
  }
  header::-webkit-scrollbar { display: none; }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding-bottom: 10px;
    font-family: var(--font-brand);
    font-weight: 500;
    font-size: 16px;
    letter-spacing: 0.08em;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .brand-badge {
    width: 22px;
    height: 22px;
    border-radius: var(--r-sm);
    background: var(--seal);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #F8F1E4;
    font-family: var(--font-brand);
    font-size: 13.5px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: 0;
    flex-shrink: 0;
  }
  .dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--warn);
    flex-shrink: 0;
  }
  .dot.live { background: var(--ok); }
  .ink-dot {
    display: inline-block;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--tertiary);
    vertical-align: middle;
    flex-shrink: 0;
  }
  .ink-dot.ok { background: var(--ok); }
  .ink-dot.warn { background: var(--warn); }
  .ink-dot.danger { background: var(--seal); }
  .ink-dot.accent { background: var(--accent); }
  .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: nowrap;
    flex-shrink: 0;
  }
  .tabs {
    display: inline-flex;
    align-items: flex-end;
    gap: 2px;
    background: transparent;
    padding: 0;
    border-radius: 0;
    border: none;
    flex-wrap: nowrap;
  }
  .tab-sep {
    color: var(--border-strong);
    padding: 0 3px 11px;
    font-size: var(--fs-xs);
    user-select: none;
    flex-shrink: 0;
  }
  .tab-btn {
    position: relative;
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 6px 8px 11px;
    border-radius: 0;
    cursor: pointer;
    font-size: var(--fs-sm);
    font-weight: 500;
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.06em;
    white-space: nowrap;
    flex-shrink: 0;
    transition: color 200ms ease;
  }
  .tab-btn:hover { color: var(--text); }
  .tab-btn:focus-visible { outline: none; box-shadow: var(--focus-ring); border-radius: var(--r-sm); }
  .tab-btn.active {
    background: transparent;
    color: var(--text);
    font-weight: 600;
    box-shadow: none;
  }
  /* 笔触下划线：两端收锋 */
  .tab-btn.active::after {
    content: "";
    position: absolute;
    left: 6px;
    right: 6px;
    bottom: -1px;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--text) 18%, var(--text) 82%, transparent);
    border-radius: var(--r-sm);
  }
  header #btnOpenSync {
    margin-bottom: 9px;
    border-color: transparent;
    background: transparent;
    color: var(--muted);
  }
  header #btnOpenSync:hover {
    color: var(--text);
    background: var(--panel-2);
    border-color: var(--border);
  }
  main {
    flex: 1;
    padding: 20px 22px 40px;
    max-width: 1180px;
    width: 100%;
    margin: 0 auto;
  }
  @media (max-width: 660px) {
    header { padding: 8px 12px 0; gap: 6px; }
    main { padding: 14px 14px 28px; }
    .brand { font-size: 14px; gap: 6px; }
    .tab-btn { padding: 5px 6px 9px; font-size: var(--fs-xs); }
    .tab-sep { padding: 0 2px 9px; }
  }
  .toolbar {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
    margin-bottom: 14px;
  }
  input[type="text"], input[type="search"], textarea, select {
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    padding: 7px 11px;
    font-size: var(--fs-md);
    font-family: inherit;
    outline: none;
    transition: border-color 200ms ease, box-shadow 200ms ease, background-color 200ms ease;
  }
  input[type="search"],
  .toolbar > input.grow[type="text"] {
    background: transparent;
    border: 0;
    border-bottom: 1px solid var(--border-strong);
    border-radius: 0;
    padding: 7px 4px;
  }
  input[type="search"]:focus,
  .toolbar > input.grow[type="text"]:focus {
    border-bottom-color: var(--accent);
    box-shadow: none;
  }
  input::placeholder, textarea::placeholder { color: var(--tertiary); }
  input:focus, textarea:focus, select:focus {
    border-color: var(--accent);
    box-shadow: var(--focus-ring);
  }
  .grow { flex: 1; min-width: 150px; }
  button.btn, label.btn {
    background: transparent;
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-md);
    padding: 5px 12px;
    font-size: var(--fs-sm);
    font-weight: 500;
    font-family: inherit;
    letter-spacing: 0.03em;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 200ms ease, border-color 200ms ease, color 200ms ease, opacity 200ms ease;
  }
  button.btn:hover, label.btn:hover { background: var(--panel-hover); border-color: var(--border-strong); }
  button.btn:active, label.btn:active { opacity: 0.85; }
  button.btn:focus-visible, label.btn:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  button.btn.primary, label.btn.primary,
  button.btn.ok {
    background: var(--ink-solid);
    border-color: transparent;
    color: var(--ink-on);
    font-weight: 600;
    box-shadow: none;
  }
  button.btn.primary:hover, label.btn.primary:hover,
  button.btn.ok:hover { background: var(--ink-solid); opacity: 0.88; }
  button.btn.danger {
    color: var(--danger);
    border-color: var(--danger-border);
    background: transparent;
  }
  button.btn.danger:hover { border-color: var(--danger); background: var(--danger-soft); }
  button.btn.xs { padding: 3px 8px; font-size: var(--fs-xs); border-radius: var(--r-md); }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 28px;
    height: 28px;
    padding: 0 8px;
  }
  .pills { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
  .pill {
    padding: 3px 10px;
    border-radius: var(--r-sm);
    background: transparent;
    border: 1px solid var(--border);
    color: var(--muted);
    font-size: var(--fs-sm);
    font-weight: 500;
    letter-spacing: 0.03em;
    cursor: pointer;
    transition: background-color 200ms ease, border-color 200ms ease, color 200ms ease;
  }
  .pill:hover { color: var(--text); border-color: var(--border-strong); background: var(--panel-2); }
  .pill:focus-visible { outline: none; box-shadow: var(--focus-ring); }
  .pill.active { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); font-weight: 600; }
  .preset-chips { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 4px; }
  .preset-chip {
    background: transparent;
    border: 1px solid var(--accent-border);
    color: var(--accent);
    border-radius: var(--r-sm);
    padding: 2px 8px;
    font-size: var(--fs-xs);
    font-weight: 500;
    cursor: pointer;
    transition: background-color 200ms ease, color 200ms ease;
  }
  .preset-chip:hover { background: var(--accent); color: var(--ink-on); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
  .conv-shell { display: grid; grid-template-columns: 225px 1fr; gap: 14px; align-items: start; }
  @media (max-width: 660px) {
    .conv-shell { grid-template-columns: 1fr; gap: 10px; }
    .folder-sidebar { max-height: 184px; overflow-y: auto; }
    .conv-shell .grid { grid-template-columns: 1fr; }
    #view-conversations .card-head { flex-wrap: wrap; }
    #view-conversations .card-footer { flex-wrap: wrap; }
  }
  .folder-sidebar {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .sidebar-hint {
    font-size: var(--fs-xs);
    color: var(--muted);
    padding: 4px 6px 6px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }
  .tree-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 8px;
    border-radius: var(--r-md);
    cursor: pointer;
    color: var(--muted);
    border: 1px solid transparent;
    user-select: none;
    transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease;
  }
  .tree-item:hover { background: var(--panel-2); color: var(--text); }
  .tree-item.active { background: var(--accent-soft); border-color: var(--accent-border); color: var(--text); font-weight: 600; }
  .tree-item.drag-over { background: var(--accent-soft); border-color: var(--accent); color: var(--text); }
  .tree-label {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-sm);
  }
  .tree-actions { display: flex; align-items: center; gap: 3px; flex-shrink: 0; }
  .count-badge {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    background: var(--panel-2);
    padding: 0 6px;
    border-radius: var(--r-sm);
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 9px;
    transition: border-color 200ms ease, background-color 200ms ease;
  }
  .card:hover { border-color: var(--border-strong); }
  .card[draggable="true"] { cursor: grab; }
  .card.dragging { opacity: 0.45; border-style: dashed; border-color: var(--accent); }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .card-title { font-family: var(--font-title); font-weight: 600; font-size: var(--fs-md); letter-spacing: 0.04em; word-break: break-word; }
  .card-meta { color: var(--muted); font-size: var(--fs-xs); font-variant-numeric: tabular-nums; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .tag {
    background: transparent;
    border: 1px solid var(--accent-border);
    border-radius: var(--r-sm);
    padding: 1px 6px;
    font-size: var(--fs-xs);
    color: var(--accent);
  }
  .var-badge {
    background: var(--warn-soft);
    border: 1px solid var(--warn-border);
    color: var(--warn);
    border-radius: var(--r-sm);
    padding: 1px 6px;
    font-size: var(--fs-xs);
    font-weight: 500;
  }
  .snippet-box {
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    padding: 6px 9px;
    border-radius: var(--r-md);
    font-size: var(--fs-xs);
    color: var(--preview-sub);
  }
  .snippet-box mark {
    background: var(--warn-soft);
    color: var(--text);
    padding: 0 3px;
    border-radius: var(--r-sm);
  }
  .prompt-preview {
    color: var(--preview-sub);
    font-size: var(--fs-sm);
    line-height: 1.55;
    white-space: pre-wrap;
    max-height: 88px;
    overflow: hidden;
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    padding: 8px 10px;
    cursor: pointer;
    transition: border-color 200ms ease;
  }
  .prompt-preview:hover { border-color: var(--border-strong); }
  .card-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: auto; }
  .queue-item {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 12px 14px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 8px;
    transition: border-color 200ms ease, background-color 200ms ease;
  }
  .queue-item.sent, .queue-item.done { opacity: 0.65; }
  .queue-item.sent .queue-text, .queue-item.done .queue-text { text-decoration: line-through; }
  .queue-item.in_progress {
    border-color: var(--accent-border);
    background: var(--accent-soft);
  }
  .queue-item.failed {
    border-color: var(--danger-border);
    background: var(--danger-soft);
  }
  .queue-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .queue-result {
    font-size: var(--fs-xs);
    color: var(--preview-sub);
    background: var(--panel-2);
    border: 1px solid var(--ok-border);
    padding: 5px 9px;
    border-radius: var(--r-md);
    white-space: pre-wrap;
  }
  .queue-item.failed .queue-result { border-color: var(--danger-border); }
  .q-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--fs-xs);
    font-weight: 500;
    padding: 2px 8px;
    border-radius: var(--r-sm);
    border: 1px solid var(--border);
    background: transparent;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .q-badge.in_progress { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
  .q-badge.done { color: var(--ok); border-color: var(--ok-border); background: var(--ok-soft); }
  .q-badge.failed { color: var(--danger); border-color: var(--danger-border); background: var(--danger-soft); }
  .queue-session-group {
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--panel);
    box-shadow: none;
    padding: 12px 14px 8px;
    margin-bottom: 12px;
    transition: border-color 200ms ease;
  }
  .queue-session-group.active-session {
    border-color: var(--ok-border);
  }
  .queue-session-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-family: var(--font-title);
    font-size: var(--fs-sm);
    font-weight: 600;
    letter-spacing: 0.06em;
    color: var(--text);
    margin-bottom: 8px;
    padding-bottom: 7px;
    border-bottom: 1px solid var(--border);
  }
  .queue-session-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sess-marker {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--tertiary);
    flex-shrink: 0;
  }
  .sess-marker.live { background: var(--ok); }
  .sess-marker.open { background: var(--accent); }
  .queue-session-id {
    font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    padding: 1px 6px;
  }
  .queue-text { white-space: pre-wrap; flex: 1; font-size: var(--fs-md); word-break: break-word; }
  .queue-edit-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
  }
  .queue-edit-textarea {
    width: 100%;
    min-height: 68px;
    resize: vertical;
    font-size: var(--fs-md);
    line-height: 1.5;
  }
  .queue-edit-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .queue-num {
    min-width: 22px;
    height: 22px;
    border-radius: var(--r-sm);
    background: var(--accent-soft);
    color: var(--accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: var(--fs-xs);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .empty {
    text-align: center;
    padding: 40px 16px;
    color: var(--tertiary);
    font-family: var(--font-title);
    letter-spacing: 0.08em;
    border: 1px dashed var(--border-strong);
    border-radius: var(--r-lg);
  }
  @keyframes inkFadeIn {
    from { opacity: 0; transform: translateY(2px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes inkBreathe {
    0%, 100% { opacity: 0.3; }
    50% { opacity: 0.85; }
  }
  .ink-pulse {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text);
    vertical-align: middle;
    margin-right: 6px;
    animation: inkBreathe 1.8s ease-in-out infinite;
  }
  .view { display: none; }
  .view.active { display: block; animation: inkFadeIn 180ms ease; }
  body.preview-tab-active {
    height: 100vh;
    overflow: hidden;
  }
  body.preview-tab-active main {
    max-width: none;
    width: 100%;
    padding: 10px 14px 12px;
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  #view-preview.active {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    height: 100%;
  }
  #view-preview .toolbar {
    flex-shrink: 0;
    margin-bottom: 10px;
  }
  #view-preview .research-panel {
    flex-shrink: 0;
  }
  .preview-folder-group {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .preview-folder-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 155px;
    white-space: nowrap;
  }
  .preview-folder-btn #previewFolderLabel {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .preview-folder-clear {
    padding: 0 7px !important;
    min-width: 24px;
    height: 28px;
    font-size: 13px !important;
    line-height: 1;
  }
  .preview-layout {
    flex: 1;
    min-height: 0;
    height: 100%;
    display: flex;
    align-items: stretch;
    gap: 10px;
    width: 100%;
  }
  .preview-split {
    --split-pct: 48%;
    flex: 1;
    min-width: 0;
    min-height: 0;
    height: 100%;
    display: flex;
    align-items: stretch;
    gap: 0;
    position: relative;
  }
  .preview-pane {
    min-width: 0;
    min-height: 0;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .preview-pane-left {
    flex: 0 0 calc(var(--split-pct, 48%) - 9px);
  }
  .preview-pane-right {
    flex: 1 1 0%;
  }
  .preview-split[data-pane-mode="right-only"] .preview-pane-left {
    display: none;
  }
  .preview-split[data-pane-mode="right-only"] .preview-pane-right {
    flex: 1 1 100%;
  }
  .preview-split[data-pane-mode="left-only"] .preview-pane-right {
    display: none;
  }
  .preview-split[data-pane-mode="left-only"] .preview-pane-left {
    flex: 1 1 100%;
  }
  .preview-split.is-dragging {
    user-select: none;
    cursor: col-resize;
  }
  .preview-split.is-dragging * {
    user-select: none;
  }
  .preview-split.is-drop-target #mdInput,
  .preview-split.is-drop-target #mdOutput {
    border-color: var(--accent) !important;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 28%, transparent);
  }
  .preview-splitter {
    flex: 0 0 18px;
    width: 18px;
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    cursor: col-resize;
    user-select: none;
    touch-action: none;
    z-index: 4;
  }
  .preview-splitter::before {
    content: "";
    position: absolute;
    top: 8px;
    bottom: 8px;
    left: 50%;
    width: 2px;
    transform: translateX(-50%);
    border-radius: 2px;
    background: var(--border);
    transition: background-color 150ms ease, width 150ms ease;
  }
  .preview-splitter:hover::before,
  .preview-split.is-dragging .preview-splitter::before {
    background: var(--accent);
    width: 3px;
  }
  .preview-split[data-pane-mode="right-only"] .preview-splitter,
  .preview-split[data-pane-mode="left-only"] .preview-splitter {
    cursor: default;
    flex: 0 0 22px;
    width: 22px;
  }
  .preview-split[data-pane-mode="right-only"] .preview-splitter::before,
  .preview-split[data-pane-mode="left-only"] .preview-splitter::before {
    display: none;
  }
  .preview-split[data-pane-mode="right-only"] #btnHidePreviewLeft {
    display: none;
  }
  .preview-split[data-pane-mode="left-only"] #btnHidePreviewRight {
    display: none;
  }
  .preview-split-arrow {
    position: relative;
    z-index: 2;
    width: 18px;
    height: 28px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--panel-solid);
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: var(--shadow);
    transition: color 150ms ease, border-color 150ms ease, background-color 150ms ease, transform 120ms ease;
  }
  .preview-split-arrow:hover {
    color: var(--text);
    border-color: var(--accent-border);
    background: var(--panel-hover);
  }
  .preview-split-arrow:active {
    transform: scale(0.93);
  }
  .preview-split-arrow:focus-visible {
    outline: none;
    box-shadow: var(--focus-ring);
  }
  #mdInput {
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    resize: none;
    overflow: auto;
    border-radius: var(--radius);
    padding: 16px 18px;
    line-height: 1.68;
    font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace;
    font-size: 13px;
  }
  .preview-outline.is-collapsed {
    display: none;
  }
  .preview-box {
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    max-height: none;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 18px 20px;
    overflow: auto;
    line-height: 1.72;
    font-size: 13.5px;
    word-break: break-word;
  }
  .preview-box h1, .preview-box h2, .preview-box h3, .preview-box h4 {
    margin: 1.1em 0 0.5em;
    line-height: 1.35;
    font-weight: 600;
  }
  .preview-box h1 { font-size: 1.45em; border-bottom: 1px solid var(--border); padding-bottom: 0.3em; }
  .preview-box h2 { font-size: 1.24em; border-bottom: 1px dashed var(--border); padding-bottom: 0.25em; }
  .preview-box h3 { font-size: 1.08em; }
  .preview-box p { margin: 0.55em 0; }
  .preview-box ul, .preview-box ol { margin: 0.5em 0 0.7em; padding-left: 1.55em; }
  .preview-box li { margin: 0.25em 0; }
  .preview-box blockquote {
    margin: 0.75em 0;
    padding: 6px 12px;
    border-left: 3px solid var(--accent);
    background: var(--accent-soft);
    border-radius: 0 6px 6px 0;
    color: var(--text);
  }
  .preview-box pre {
    margin: 0.75em 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    overflow-x: auto;
    line-height: 1.5;
    font-size: 12px;
  }
  .preview-box code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.9em;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--bg-card);
  }
  .preview-box pre code { padding: 0; background: transparent; }
  .preview-box table {
    width: 100%;
    border-collapse: collapse;
    margin: 0.8em 0;
    font-size: 12.5px;
  }
  .preview-box th, .preview-box td {
    border: 1px solid var(--border);
    padding: 6px 9px;
    text-align: left;
  }
  .preview-box th { background: var(--bg-card); font-weight: 600; }
  .preview-box hr { border: none; border-top: 1px solid var(--border); margin: 1em 0; }
  .preview-box img { max-width: 100%; border-radius: 8px; }
  .preview-outline {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 10px 11px;
    flex: 0 0 196px;
    width: 196px;
    height: 100%;
    max-height: none;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .outline-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.01em;
    padding-bottom: 5px;
    border-bottom: 1px solid var(--border);
  }
  .outline-head-title {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .outline-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    position: relative;
    padding-left: 10px;
  }
  .outline-list::before {
    content: "";
    position: absolute;
    left: 4px;
    top: 8px;
    bottom: 8px;
    width: 1.5px;
    background: var(--border-strong);
    border-radius: 2px;
  }
  .outline-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 7px;
    font-size: 11.5px;
    color: var(--preview-sub);
    cursor: pointer;
    transition: background-color 150ms var(--ease-out), color 150ms var(--ease-out);
    position: relative;
  }
  .outline-item:hover { background: var(--panel-2); color: var(--text); }
  .outline-item.lv-2 { padding-left: 12px; }
  .outline-item.lv-3 { padding-left: 18px; font-size: 11px; color: var(--muted); }
  .outline-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    flex-shrink: 0;
    margin-left: -9px;
    box-shadow: 0 0 0 2px var(--panel);
  }
  .outline-item.starred .outline-dot { background: var(--warn); }
  .outline-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .outline-star {
    background: transparent;
    border: none;
    color: var(--muted);
    cursor: pointer;
    font-size: 11px;
    padding: 0 2px;
    line-height: 1;
    opacity: 0.65;
  }
  .outline-item.starred .outline-star,
  .outline-star:hover { color: var(--warn); opacity: 1; }
  .outline-sources {
    margin-top: 4px;
    padding-top: 7px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .outline-source-link {
    font-size: 11px;
    color: var(--accent-2);
    text-decoration: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    display: block;
  }
  .outline-source-link:hover { text-decoration: underline; }
  .card.pinned {
    border-color: var(--warn-border);
  }
  body.compact-mode .grid {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  body.compact-mode .card {
    padding: 8px 12px;
    gap: 6px;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    border-radius: var(--r-md);
  }
  body.compact-mode .card-head {
    flex: 1;
    min-width: 180px;
    align-items: center;
  }
  body.compact-mode .prompt-preview,
  body.compact-mode .card-summary {
    display: none;
  }
  body.compact-mode .card-actions {
    margin-top: 0;
    gap: 4px;
  }
  body.compact-mode .card-actions .btn {
    padding: 3px 8px;
    font-size: var(--fs-xs);
  }
  .preview-box pre { background: var(--code-bg); border: 1px solid var(--border); padding: 12px; border-radius: var(--r-md); overflow-x: auto; font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace; font-size: var(--fs-sm); }
  .preview-box .mermaid { background: var(--code-bg); border: 1px solid var(--border); padding: 12px; border-radius: var(--r-lg); text-align: center; }
  dialog {
    background: var(--panel-solid);
    color: var(--text);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    border-radius: var(--r-lg);
    padding: 20px 22px;
    width: min(560px, 94vw);
    max-height: 90vh;
    overflow-y: auto;
  }
  dialog h3 {
    font-family: var(--font-title);
    font-size: var(--fs-lg);
    font-weight: 600;
    letter-spacing: 0.08em;
  }
  dialog::backdrop {
    background: rgba(27, 25, 21, 0.48);
  }
  dialog.sheet-dialog {
    padding: 0;
    overflow: hidden;
  }
  dialog.sheet-dialog[open] {
    display: flex;
    flex-direction: column;
    height: min(84vh, 760px);
    max-height: 88vh;
  }
  .dialog-sticky-head {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 15px 22px 13px;
    border-bottom: 1px solid var(--border);
    background: var(--panel-solid);
  }
  .dialog-scroll-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 22px 20px;
    overscroll-behavior: contain;
  }
  .field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 11px; }
  .field label { font-size: var(--fs-sm); font-weight: 500; color: var(--muted); }
  .section-box {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 14px 16px;
    margin-bottom: 12px;
  }
  dialog .section-box {
    background: var(--panel-2);
    box-shadow: none;
    border-radius: var(--r-lg);
  }
  .section-box h4 { margin: 0 0 8px; font-family: var(--font-title); font-size: var(--fs-md); font-weight: 600; letter-spacing: 0.08em; }
  #toast {
    position: fixed;
    bottom: 64px;
    right: 16px;
    background: var(--ink-solid);
    color: var(--ink-on);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-lg);
    padding: 8px 16px;
    border-radius: var(--r-md);
    font-size: var(--fs-sm);
    font-weight: 500;
    letter-spacing: 0.03em;
    opacity: 0;
    transform: translateY(6px);
    pointer-events: none;
    transition: opacity 200ms ease, transform 200ms ease;
    z-index: 120;
  }
  #toast.show { opacity: 1; transform: translateY(0); }
  a.link-muted {
    color: var(--muted);
    text-decoration: none;
    font-size: var(--fs-sm);
    font-weight: 500;
    padding: 2px 6px;
    border-radius: var(--r-md);
    transition: color 200ms ease, background-color 200ms ease;
  }
  a.link-muted:hover { color: var(--text); background: var(--panel-2); }
  .sync-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 7px;
    border-radius: var(--r-sm);
    background: transparent;
    border: 1px solid var(--border);
    font-family: var(--font-body);
    font-size: var(--fs-xs);
    font-weight: 500;
    letter-spacing: 0.02em;
    color: var(--muted);
    cursor: pointer;
    transition: border-color 200ms ease, color 200ms ease;
  }
  .sync-pill:hover { color: var(--text); border-color: var(--border-strong); }
  .quota-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .quota-pill {
    display: none;
    align-items: center;
    gap: 7px;
    padding: 3px 9px;
    border-radius: var(--r-sm);
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    font-size: var(--fs-xs);
    font-weight: 500;
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    color: var(--accent);
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 200ms ease, border-color 200ms ease;
  }
  .quota-pill:hover { background: var(--accent-soft); border-color: var(--accent); }
  .quota-bar-track {
    width: 44px;
    height: 5px;
    border-radius: 999px;
    background: var(--q-track);
    overflow: hidden;
    display: inline-block;
    flex-shrink: 0;
  }
  .quota-bar-fill {
    display: block;
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: var(--q-ok-grad);
    box-shadow: var(--q-ok-glow);
    opacity: 1;
    transition: width 240ms ease, background-color 200ms ease;
  }
  .quota-bar-fill.warn { background: var(--q-warn-grad); box-shadow: var(--q-warn-glow); opacity: 1; }
  .quota-bar-fill.danger { background: var(--q-danger-grad); box-shadow: var(--q-danger-glow); opacity: 1; }
  .quota-popover {
    display: none;
    position: absolute;
    top: calc(100% + 8px);
    left: 0;
    width: min(330px, 86vw);
    background: var(--panel-solid);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-lg);
    padding: 12px;
    z-index: 60;
    flex-direction: column;
    gap: 9px;
  }
  .quota-popover.open { display: flex; }
  .quota-pop-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: var(--font-title);
    font-size: var(--fs-sm);
    font-weight: 600;
    letter-spacing: 0.06em;
    color: var(--text);
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border);
  }
  .quota-pool-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 7px 8px;
    border-radius: var(--r-md);
    background: var(--panel-2);
    border: 1px solid var(--border);
  }
  .quota-pool-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--text);
  }
  .quota-pool-sub {
    font-size: var(--fs-xs);
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }
  .quota-win-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-xs);
    color: var(--preview-sub);
    font-variant-numeric: tabular-nums;
  }
  .quota-win-row .quota-bar-track { flex: 1; width: auto; height: 4px; }
  .research-panel {
    margin-bottom: 10px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .research-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 8px;
  }
  .research-box {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-md);
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    max-height: 170px;
    overflow-y: auto;
  }
  .research-box-title {
    font-family: var(--font-title);
    font-size: var(--fs-sm);
    font-weight: 600;
    letter-spacing: 0.05em;
    color: var(--text);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .research-box-heading {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .outline-item.active {
    background: var(--accent-soft);
    color: var(--accent);
    font-weight: 600;
  }
  .outline-item.active .outline-dot {
    transform: scale(1.25);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }
  .outline-item.is-turn .outline-dot {
    background: var(--ok);
  }
  .outline-turn-tag {
    font-size: var(--fs-xs);
    font-weight: 600;
    padding: 0 4px;
    border-radius: var(--r-sm);
    background: var(--ok-soft);
    color: var(--ok);
    flex-shrink: 0;
  }
  .outline-filter-btn {
    background: transparent;
    border: 1px solid var(--border);
    border-radius: var(--r-sm);
    color: var(--muted);
    font-size: var(--fs-xs);
    padding: 1px 6px;
    cursor: pointer;
    font-family: inherit;
  }
  .outline-filter-btn.active {
    background: var(--warn-soft);
    border-color: var(--warn-border);
    color: var(--warn);
  }
  .queue-thumb {
    width: 48px;
    height: 48px;
    object-fit: cover;
    border-radius: var(--r-md);
    border: 1px solid var(--border);
    margin-top: 4px;
    display: block;
  }
  .card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: auto;
    padding-top: 4px;
  }
  .card-primary-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .tag-quiet {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: var(--fs-xs);
    color: var(--muted);
    background: var(--panel-2);
    padding: 1px 7px;
    border-radius: var(--r-sm);
  }
  .tag-quiet.var {
    color: var(--warn);
    background: var(--warn-soft);
    font-weight: 500;
  }
  .more-menu { position: relative; display: inline-block; }
  .more-menu > summary { list-style: none; }
  .more-menu > summary::-webkit-details-marker { display: none; }
  .more-btn {
    width: 28px;
    height: 28px;
    border-radius: var(--r-md);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: 1px solid transparent;
    color: var(--muted);
    cursor: pointer;
    transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease;
  }
  .more-btn:hover, .more-menu[open] .more-btn {
    background: var(--panel-2);
    border-color: var(--border);
    color: var(--text);
  }
  .more-popover {
    position: absolute;
    right: 0;
    bottom: calc(100% + 6px);
    min-width: 148px;
    background: var(--panel-solid);
    border: 1px solid var(--border-strong);
    border-radius: var(--r-lg);
    box-shadow: var(--shadow-lg);
    padding: 4px;
    z-index: 40;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .more-item {
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: var(--r-md);
    padding: 6px 10px;
    font-size: var(--fs-sm);
    font-family: inherit;
    color: var(--text);
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 7px;
    transition: background-color 200ms ease;
  }
  .more-item:hover { background: var(--panel-hover); }
  .more-item.danger { color: var(--danger); }
  .more-item.danger:hover { background: var(--danger-soft); }
  .more-sep { height: 1px; background: var(--border); margin: 3px 6px; }
  .star-btn {
    background: transparent;
    border: none;
    padding: 0 2px;
    font-size: var(--fs-md);
    line-height: 1;
    color: var(--tertiary);
    cursor: pointer;
    transition: color 200ms ease;
  }
  .star-btn:hover { color: var(--warn); }
  .star-btn.active { color: var(--warn); }
  .card.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .conv-check {
    width: 15px;
    height: 15px;
    accent-color: var(--accent);
    cursor: pointer;
    flex-shrink: 0;
  }
  .batch-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    background: var(--panel);
    border: 1px solid var(--accent-border);
    border-radius: var(--r-lg);
    padding: 8px 12px;
    margin-bottom: 12px;
  }
  .batch-bar.show { display: flex; }
  .sidebar-footer {
    margin-top: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .sidebar-footer .btn { flex: 1; text-align: center; }
  .status-banner {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin-bottom: 14px;
  }
  @media (max-width: 520px) { .status-banner { grid-template-columns: 1fr; } }
  .status-card {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .status-card-title { font-size: var(--fs-xs); font-weight: 600; color: var(--muted); display: flex; align-items: center; gap: 6px; }
  .status-card-val { font-size: var(--fs-md); font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; }
  .status-card-sub { font-size: var(--fs-xs); color: var(--muted); }
  .settings-group {
    background: var(--panel-2);
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    overflow: hidden;
    margin-bottom: 12px;
  }
  .settings-group-title {
    font-family: var(--font-title);
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.10em;
    margin: 0 0 6px 4px;
  }
  .settings-advanced-details {
    margin-top: 8px;
    border: 1px solid var(--border);
    border-radius: var(--r-lg);
    background: var(--panel-2);
    overflow: hidden;
  }
  .settings-advanced-summary {
    list-style: none;
    cursor: pointer;
    padding: 10px 13px;
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }
  .settings-advanced-summary::-webkit-details-marker { display: none; }
  .settings-advanced-summary::before {
    content: "▸";
    display: inline-block;
    font-size: var(--fs-xs);
    transition: transform 200ms ease;
  }
  .settings-advanced-details[open] > .settings-advanced-summary::before {
    transform: rotate(90deg);
  }
  .settings-advanced-details[open] > .settings-advanced-summary {
    color: var(--text);
    border-bottom: 1px solid var(--border);
  }
  .settings-advanced-body {
    padding: 10px 10px 2px;
  }
  .settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 13px;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .settings-row:last-child { border-bottom: none; }
  .settings-row-info { flex: 1; min-width: 180px; }
  .settings-row-label { font-size: var(--fs-md); font-weight: 500; color: var(--text); }
  .settings-row-desc { font-size: var(--fs-xs); color: var(--muted); margin-top: 1px; }
  .settings-row-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }
  ::-webkit-scrollbar-thumb:hover { background: var(--tertiary); border: 2px solid transparent; background-clip: content-box; }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; }
  }

  @media print {
    body { background: #fff !important; color: #111 !important; }
    body::before, body::after { display: none !important; }
    header, .toolbar, #mdInput, .preview-pane-left, .preview-splitter, .preview-outline, #view-prompts, #view-conversations, #view-queue, #toast, dialog { display: none !important; }
    body.preview-tab-active, body.preview-tab-active main, #view-preview, .preview-layout, .preview-split, .preview-pane-right, .preview-box { height: auto !important; max-height: none !important; overflow: visible !important; }
    #view-preview { display: block !important; }
    main { padding: 0 !important; max-width: 100% !important; }
    .preview-layout { display: block !important; }
    .preview-box {
      background: #fff !important;
      color: #111 !important;
      border: none !important;
      padding: 0 !important;
      min-height: auto !important;
      overflow: visible !important;
    }
    .preview-box pre, .preview-box .mermaid {
      background: #f5f7fa !important;
      color: #111 !important;
      border: 1px solid #d0d7de !important;
    }
  }
  .queue-composer-card { overflow: visible !important; position: relative; z-index: 30; }
  .unified-input-box { position: relative; overflow: visible !important; }
  .composer-cmd-popover {
    display: none;
    position: absolute;
    left: 0;
    right: 0;
    top: calc(100% + 6px);
    max-height: 280px;
    overflow-y: auto;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
    z-index: 120;
    padding: 4px;
  }
  .composer-cmd-popover.open { display: block; }
  .composer-cmd-head {
    font-size: 11px;
    color: var(--text-dim);
    padding: 4px 8px 6px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }
  .composer-cmd-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 7px;
    cursor: pointer;
    font-size: 12.5px;
    color: var(--text);
  }
  .composer-cmd-item:hover,
  .composer-cmd-item.active {
    background: var(--accent-soft);
  }
  .composer-cmd-item-main {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .composer-cmd-item-sub {
    font-size: 11px;
    color: var(--text-dim);
    margin-left: 6px;
  }
  .composer-cmd-tag {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--bg-card);
    border: 1px solid var(--border);
    color: var(--text-dim);
    flex-shrink: 0;
  }
  .queue-item.pending[draggable="true"] .queue-num { cursor: grab; }
  .queue-item.pending[draggable="true"] .queue-num:active { cursor: grabbing; }
  .queue-item.dragging { opacity: 0.42; }
  .queue-item.drop-before { box-shadow: inset 0 2.5px 0 var(--accent); }
  .queue-item.drop-after { box-shadow: inset 0 -2.5px 0 var(--accent); }
  .more-item:disabled { opacity: 0.38; cursor: not-allowed; pointer-events: none; }
</style>
</head>
<body>
<header>
  <div class="header-left">
    <div class="tabs" role="tablist" aria-label="功能分区">
      <button class="tab-btn active" data-tab="quota" role="tab">额度</button>
      <button class="tab-btn" data-tab="news" role="tab">热点<span id="newsResetDot" class="news-tab-dot" style="display:none;"></span></button>
      <button class="tab-btn" data-tab="prompts" role="tab">提示词</button>
      <button class="tab-btn" data-tab="conversations" role="tab">会话</button>
      <span class="tab-sep" aria-hidden="true">·</span>
      <button class="tab-btn" data-tab="queue" role="tab">队列<span id="queuePendingBadge" class="tab-count-badge"></span></button>
      <button class="tab-btn" data-tab="changes" role="tab">变更<span id="changesCountBadge" class="tab-count-badge"></span></button>
      <button class="tab-btn" data-tab="preview" role="tab">预览</button>
      <button class="tab-btn" data-tab="mcp" role="tab" style="display:none;">MCP<span id="mcpPendingBadge" class="tab-count-badge"></span></button>
    </div>
  </div>
  <div class="header-right">
    <span id="btnSyncPill" class="sync-pill" style="display:none;margin-bottom:9px;" title="本地 SSE 实时同步状态 · 点击查看同步与设置">
      <span id="sseDot" class="dot"></span>
      <span id="sseStatusText">重连中</span>
    </span>
    <button id="btnRefreshAllQuota" class="header-action-btn" type="button" title="立即强制刷新全部额度（Antigravity + Gemini App + 订阅池）" aria-label="立即刷新全部额度">
      <svg class="refresh-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
      <span class="btn-label">立即刷新</span>
    </button>
    <button id="btnQuickStyle" class="style-quick-btn" type="button" title="切换美学风格：宋代美学 / 水墨风" aria-label="切换美学风格">
      <span class="style-quick-dot" aria-hidden="true"></span>
      <span id="quickStyleLabel">宋韵</span>
    </button>
    <button id="btnOpenSync" class="btn icon-btn" aria-label="设置与同步">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
    </button>
  </div>
</header>

<div id="axWarningBanner" class="ax-warning-banner" style="display:none;" role="alert">
  <span>辅助功能权限未生效，无法自动同步 Gemini 会话或自动发送</span>
  <button id="btnOpenAxSettings" class="btn xs primary" type="button">去系统设置开启</button>
</div>
<div id="pinApprovalBanner" class="pin-approval-banner" style="display:none;" role="alert"></div>

<main>
  <!-- TAB 0 (DEFAULT): QUOTA & GOOGLE AI PRO ENTITLEMENTS -->
  <section id="view-quota" class="view active">
    <div id="quotaDashboardRoot" class="quota-dashboard">
      <div class="empty">正在读取本机实时额度与 Pro 权益…</div>
    </div>
  </section>

  <!-- TAB 0.5: AI HOT NEWS, OFFICIAL GOOGLE RELEASES & HOT METRICS -->
  <section id="view-news" class="view">
    <div id="newsHubRoot" class="news-hub">
      <div class="empty">点击「热点」加载 AIHOT 热点、谷歌官方更新与全球热点数据…</div>
    </div>
  </section>

  <!-- TAB 1: PROMPTS -->
  <section id="view-prompts" class="view">
    <div class="toolbar">
      <input id="promptSearch" class="grow" type="search" placeholder="搜索提示词标题、标签或内容（按 / 快速聚焦）…" />
      <button id="btnNewPrompt" class="btn primary">+ 新建提示词</button>
    </div>
    <div id="promptCategories" class="pills"></div>
    <div id="promptList" class="grid"></div>
  </section>

  <!-- TAB 2: CONVERSATIONS (VERTICAL FOLDER-GROUPED VIEW) -->
  <section id="view-conversations" class="view">
    <div class="toolbar">
      <input id="convSearch" class="grow" type="search" placeholder="搜索会话…" />
      <button id="btnToggleAllConvFolds" class="btn" type="button" title="一键折叠或展开全部会话分组">全部折叠</button>
      <button id="btnSyncGeminiConvs" class="btn" type="button" title="从 Gemini.app 与本地存储同步最新会话">同步会话</button>
      <details class="more-menu" style="position:relative;">
        <summary class="btn" type="button" title="筛选与管理">⋯</summary>
        <div class="more-popover" style="top:calc(100% + 6px); bottom:auto; right:0; min-width:176px; padding:8px; display:flex; flex-direction:column; gap:6px;">
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;padding:2px 4px;">
            <input id="convFtsToggle" type="checkbox" style="margin:0;" /> 全文检索 (FTS5)
          </label>
          <select id="convSort" aria-label="排序" style="font-size:12px;padding:4px 6px;">
            <option value="recent">按最近回答（时间倒序）</option>
            <option value="starred">按星标优先</option>
            <option value="title">按标题 A-Z</option>
          </select>
          <div class="more-sep"></div>
          <button id="btnToggleConvSelect" class="more-item" type="button">多选批量操作</button>
          <button id="btnNewFolder" class="more-item" type="button">+ 新建目录</button>
          <button id="btnCopyArchiveGuide" class="more-item" type="button">复制归档指令</button>
        </div>
      </details>
      <button id="btnNewConv" class="btn primary" type="button">+ 会话</button>
    </div>
    <div id="convBatchBar" class="batch-bar">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong id="convBatchCount" style="font-size:12.5px;">已选 0 项</strong>
        <button id="btnConvSelectAll" class="btn xs" type="button">全选当前</button>
        <select id="convBatchMoveSelect" style="padding:4px 8px;font-size:12px;"></select>
        <button id="btnConvBatchMove" class="btn xs primary" type="button">移动</button>
        <button id="btnConvBatchTag" class="btn xs" type="button">批量加标签</button>
        <button id="btnConvBatchStar" class="btn xs" type="button">批量星标</button>
        <button id="btnConvBatchDelete" class="btn xs danger" type="button">批量删除</button>
      </div>
      <button id="btnConvExitSelect" class="btn xs" type="button">完成</button>
    </div>
    <div id="convTagPills" class="pills" style="display:none;"></div>
    <aside id="folderTree" style="display:none;"></aside>
    <div id="convList" class="conv-grouped-list"></div>
  </section>

  <!-- TAB 3: STREAMLINED GEMINI UNIFIED MULTI-IMAGE COMPOSER + SESSION-MAPPED QUEUE -->
  <section id="view-queue" class="view">
    <div class="section-box queue-composer-card" style="margin-bottom:10px;">
      <div class="queue-target-bar">
        <div class="queue-target-left">
          <label for="queueTargetSelect" class="card-meta" style="flex-shrink:0;">目标会话</label>
          <select id="queueTargetSelect" class="queue-target-select" aria-label="选择目标 Gemini 会话"></select>
        </div>
        <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
          <span id="dispatchModeStatus" class="q-badge done">空闲</span>
          <button id="btnClearSentQueue" class="btn xs" type="button">清理已完</button>
        </div>
      </div>
      <div id="composerChipsBar" class="composer-chips-bar"></div>
      <div id="unifiedComposerBox" class="unified-input-box">
        <div id="composerCmdPopover" class="composer-cmd-popover" role="listbox" aria-label="快捷指令与 @ 提及补全"></div>
        <textarea id="queueInput" rows="3" placeholder="输入消息，输入 @ 提及扩展/MCP，输入 / 调用模板，⌘V 粘贴或拖入图片…（↵ 发送，⇧↵ 换行）"></textarea>
        <div id="queueImagePreviewBar" class="unified-img-strip" style="display:none;"></div>
        <div class="unified-composer-footer">
          <div style="display:flex; align-items:center; gap:8px;">
            <button id="btnAddQueueImages" class="btn xs" type="button" title="选择或追加多张图片">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
              <span>+ 图片</span>
            </button>
            <input id="queueImageFileInput" type="file" accept="image/*" multiple style="display:none;" />
            <span id="queueImageCountHint" class="card-meta" style="display:none;"></span>
          </div>
          <button id="btnAddQueueSingle" class="btn ok sm" style="display:inline-flex; align-items:center; justify-content:center; gap:6px; padding:6px 14px;" type="button">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
            <span id="btnAddQueueLabel">发送到 Gemini · ↵</span>
          </button>
        </div>
      </div>
    </div>
    <div id="researchJobsQueueSlot"></div>
    <div id="queueList"></div>
  </section>

  <!-- TAB 3.5: CHANGES, INLINE DIFF & SNAPSHOTS -->
  <section id="view-changes" class="view">
    <div class="ws-bar ws-bar-inline" aria-label="工作区与外部同步状态">
      <div class="ws-bar-left">
        <div class="ws-switch-wrap">
          <button id="btnWsSwitch" class="ws-btn" type="button" title="点击切换本地活跃工作区">
            <span id="wsCurrentName">未绑定工作区 ▾</span>
          </button>
          <div id="wsPopover" class="ws-popover" role="dialog" aria-label="切换本地工作区"></div>
        </div>
        <span id="wsBranchLabel" class="ws-branch"></span>
        <button id="wsDirtyBadge" class="ws-dirty-pill clean" type="button" title="查看工作区未提交变更与自动快照">±0</button>
      </div>
      <div class="ws-bar-right">
        <button id="extSyncPill" class="ext-sync-pill" type="button" title="检测到外部 Agent 更新了 HANDOFF/PLAN/记录 · 点击拉取摘要">
          <span class="ext-sync-dot"></span>
          <span>外部进度已更新</span>
        </button>
        <button id="btnOpenHandoff" class="btn xs" type="button" title="更新 HANDOFF.md 并一键交接给 Antigravity / Claude Code / Codex">交接</button>
      </div>
    </div>
    <div id="changesHeaderBar" class="changes-header-bar">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <select id="checkpointSelect" style="font-size:12px;max-width:190px;" aria-label="选择 Turn Checkpoint"></select>
        <button id="btnRollbackTurn" class="btn xs danger" type="button" title="将该轮所有被修改的文件回滚至编辑前快照">回滚本轮</button>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button id="btnReviewDiffGemini" class="btn xs primary" type="button">审查 Diff</button>
        <button id="btnCommitChanges" class="btn xs ok" type="button">Commit</button>
        <button id="btnRefreshChanges" class="btn xs" type="button">刷新</button>
      </div>
    </div>
    <div id="changesFileList" class="changes-file-list"></div>
  </section>

  <!-- TAB 4: MERMAID / LATEX PREVIEW + CLIPBOARD + PDF / PNG / SVG EXPORT -->
  <section id="view-preview" class="view">
    <div class="toolbar">
      <div class="preview-folder-group">
        <button id="btnOpenPreviewFile" class="btn preview-folder-btn" type="button" title="直接选择本地单个文件（Markdown / 文本 / 代码）立即预览">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          <span>打开文件</span>
        </button>
        <input id="previewFileInput" type="file" style="display:none;" />
        <button id="btnPickPreviewFolder" class="btn preview-folder-btn" type="button" title="选择本地文件夹，把目录内所有可读文件列到右侧下拉框方便切换">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
          <span id="previewFolderLabel">选文件夹</span>
        </button>
        <button id="btnClearPreviewFolder" class="btn xs preview-folder-clear" type="button" style="display:none;" title="取消文件夹筛选，切回默认列表" aria-label="取消文件夹筛选">×</button>
      </div>
      <select id="exportSelect" class="grow" aria-label="切换当前预览文件">
        <option value="">— 打开文件 / 选文件夹，或直接拖入文档 —</option>
      </select>
      <button id="btnReadClipboard" class="btn ok" type="button">剪贴板</button>
      <button id="btnTogglePreviewOutline" class="btn" type="button" title="展开或隐藏右侧大纲导航">大纲</button>
      <button id="btnSaveResearchNote" class="btn" type="button" title="一键将调研结论（预览区或剪贴板）落盘至工作区 RESEARCH_NOTE.md，并复制 Antigravity 直读指令">存调研笔记</button>
      <details class="more-menu" style="position:relative;">
        <summary class="btn" type="button">更多</summary>
        <div class="more-popover" style="top:calc(100% + 6px); bottom:auto; right:0; min-width:168px;">
          <button id="btnAppendResearchNote" class="more-item" type="button">追加到 RESEARCH_NOTE.md</button>
          <div class="more-sep"></div>
          <button id="btnCleanMd" class="more-item" type="button">清洗格式</button>
          <button id="btnCopyWordMath" class="more-item" type="button">复制 Word 公式</button>
          <button id="btnDeepResearch" class="more-item" type="button">提取研究摘要</button>
          <button id="btnExportBundle" class="more-item" type="button">导出归档包</button>
          <div class="more-sep"></div>
          <button id="btnCopyMd" class="more-item" type="button">复制 MD</button>
          <button id="btnExportPdf" class="more-item" type="button">导出 PDF</button>
          <button id="btnExportPng" class="more-item" type="button">导出长图</button>
          <button id="btnExportSvg" class="more-item" type="button">导出 SVG</button>
        </div>
      </details>
    </div>
    <div id="deepResearchPanel" class="research-panel" style="display:none;"></div>
    <div class="preview-layout">
      <div id="previewSplit" class="preview-split" data-pane-mode="split">
        <div class="preview-pane preview-pane-left">
          <textarea id="mdInput" placeholder="输入或粘贴包含 Mermaid 图表、LaTeX 公式（$...$ / $$...$$）的 Markdown，右侧将自动实时渲染…"># 示例预览

公式测试：$$E = mc^2, \\quad \\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$

\`\`\`mermaid
flowchart LR
  A[Gemini.app] -->|MCP Tools| B[(SQLite WAL + FTS5)]
  B -->|SSE 实时同步| C[本地协作面板 / 菜单栏浮窗]
  C -->|googlegemini://| A
\`\`\`
</textarea>
        </div>
        <div id="previewSplitter" class="preview-splitter" role="separator" aria-orientation="vertical" title="拖动调整左右比例（双击恢复 50/50）">
          <button id="btnHidePreviewLeft" class="preview-split-arrow" type="button" title="隐藏左侧输入框" aria-label="隐藏左侧输入框">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>
          </button>
          <button id="btnHidePreviewRight" class="preview-split-arrow" type="button" title="隐藏右侧展示框" aria-label="隐藏右侧展示框">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
        <div class="preview-pane preview-pane-right">
          <div id="mdOutput" class="preview-box"></div>
        </div>
      </div>
      <aside id="previewOutline" class="preview-outline is-collapsed" aria-label="时间轴与大纲导航"></aside>
    </div>
  </section>

  <!-- TAB: MCP SERVICE, STATUS, TOOLS, TUNNEL, PIN GATE & REVERSE RESEARCH BRIDGE -->
  <section id="view-mcp" class="view">
    <details class="settings-advanced-details mcp-fold" id="mcpFoldTools" open>
      <summary class="settings-advanced-summary mcp-tools-summary">
        <div class="mcp-status-strip-main">
          <span id="hudStatusDot" class="hud-dot"></span>
          <span id="hudTickerText" class="hud-ticker-text">MCP 工具空闲</span>
          <span id="mcpTabLivePill" class="sync-pill" style="display:inline-flex; cursor:default;" title="本机 MCP 实时连接状态">
            <span id="mcpTabLiveDot" class="dot"></span>
            <span id="mcpTabLiveText">检测中…</span>
          </span>
          <span id="mcpToolsCountMeta" class="card-meta" style="white-space:nowrap;">近 5 分钟 · 0 条</span>
        </div>
        <div class="mcp-status-strip-actions" onclick="event.stopPropagation()">
          <button id="btnHudEstop" class="estop-btn" type="button" title="冻结所有写入与命令工具，并向运行中的 shell 发送 SIGINT">急停</button>
          <button id="btnToggleAllMcpFolds" class="btn xs" type="button">展开全部</button>
          <button id="btnRefreshMcpTab" class="btn xs primary" type="button">刷新</button>
          <button id="btnOpenAuditModal" class="btn xs" type="button" title="在当前窗口悬浮查看工具调用审计日志、文件快照与传输层诊断">审计台</button>
        </div>
      </summary>
      <div class="settings-advanced-body" style="padding:8px 12px 10px;">
        <div id="hudDrawerTools" class="mcp-tools-list"></div>
      </div>
    </details>

    <details class="settings-advanced-details mcp-fold" id="mcpFoldCatalog" open>
      <summary class="settings-advanced-summary">
        <span>已注册 MCP 工具分类目录</span>
        <span id="mcpCatalogCountMeta" class="card-meta" style="margin-left:8px;font-weight:400;">加载中…</span>
      </summary>
      <div class="settings-advanced-body" style="padding:10px 12px 12px;">
        <div id="mcpToolCatalogRoot"><div class="card-meta">正在读取已注册 MCP 工具分类…</div></div>
      </div>
    </details>

    <details class="settings-advanced-details mcp-fold" id="mcpFoldIdentity">
      <summary class="settings-advanced-summary">MCP 服务名称与标识（<span id="mcpServerNameBadge">mac-mcp-server</span>）</summary>
      <div class="settings-advanced-body" style="padding:10px 12px 12px;">
        <div id="mcpIdentityRoot">
          <div style="display:flex; gap:6px; align-items:center;">
            <input id="mcpServerNameInput" type="text" maxlength="80" placeholder="mac-mcp-server" style="flex:1; min-width:0;" />
            <button id="btnSaveMcpServerName" class="btn xs primary" type="button">保存</button>
            <button id="btnResetMcpServerName" class="btn xs" type="button" title="恢复默认名称">恢复默认</button>
          </div>
          <div id="mcpServerNameHint" class="card-meta" style="margin-top:6px;">
            实时生效于 MCP 协议 <code>serverInfo.name</code>、<code>/health</code> 与 OAuth 授权页，无需改代码或重启（已连接客户端重连后显示新名称）。
          </div>
        </div>
      </div>
    </details>

    <details class="settings-advanced-details mcp-fold" id="mcpFoldTunnel" open>
      <summary class="settings-advanced-summary">公网隧道一键选择器（ngrok / Cloudflare / Tailscale）</summary>
      <div class="settings-advanced-body" style="padding:10px 12px 12px;">
        <div id="tunnelSelectorRoot"><div class="card-meta">切换到 MCP 标签时自动检测隧道状态…</div></div>
      </div>
    </details>

    <details class="settings-advanced-details mcp-fold" id="mcpFoldPin">
      <summary class="settings-advanced-summary">首次写操作本地 PIN 授权（Gemination 安全门禁）</summary>
      <div class="settings-advanced-body" style="padding:10px 12px 12px;">
        <div id="pinGateSettingsRoot"><div class="card-meta">读取 PIN 门禁配置…</div></div>
      </div>
    </details>

    <details class="settings-advanced-details mcp-fold" id="mcpFoldResearch">
      <summary class="settings-advanced-summary">反向调研 / 视觉子 Agent 桥（兼容 Gemini Web & Gemini.app）</summary>
      <div class="settings-advanced-body" style="padding:10px 12px 12px;">
        <div id="researchBridgeRoot"><div class="card-meta">读取反向调研桥状态…</div></div>
      </div>
    </details>
  </section>
</main>

<!-- PROMPT DIALOG -->
<dialog id="promptDialog">
  <form id="promptForm" method="dialog">
    <h3 id="promptDialogTitle" style="margin:0 0 12px;">新建提示词</h3>
    <input type="hidden" id="pfId" />
    <div class="field"><label>标题 *</label><input id="pfTitle" type="text" required /></div>
    <div class="field"><label>分类</label><input id="pfCategory" type="text" value="通用" /></div>
    <div class="field"><label>标签（逗号分隔）</label><input id="pfTags" type="text" placeholder="代码审查, 架构" /></div>
    <div class="field">
      <label>提示词内容 *（可用 <code>{{变量名}}</code> 或 <code>{{变量名:默认值}}</code> 定义填空变量）</label>
      <textarea id="pfContent" rows="6" required></textarea>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('promptDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>
</dialog>

<!-- PROMPT VARIABLE FILL DIALOG -->
<dialog id="varDialog">
  <form id="varForm" method="dialog">
    <h3 id="varDialogTitle" style="margin:0 0 10px;">填充模板变量</h3>
    <div id="varFields"></div>
    <details style="margin-bottom:10px;">
      <summary class="card-meta" style="cursor:pointer; user-select:none; margin-bottom:6px;">预览</summary>
      <textarea id="varPreview" rows="5" readonly style="opacity:0.92; width:100%;"></textarea>
    </details>
    <div style="display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap;">
      <button type="button" class="btn" onclick="document.getElementById('varDialog').close()">取消</button>
      <button type="button" id="btnVarFillClip" class="btn" title="读取 macOS 剪贴板填入第一个变量">从剪贴板填入</button>
      <button type="button" id="btnCopyRawTemplate" class="btn">直接复制原模板</button>
      <button type="button" id="btnVarPushQueue" class="btn ok">填充并推入队列</button>
      <button type="submit" class="btn primary">填充并复制</button>
    </div>
  </form>
</dialog>

<!-- FOLDER DIALOG -->
<dialog id="folderDialog">
  <form id="folderForm" method="dialog">
    <h3 id="folderDialogTitle" style="margin:0 0 12px;">新建文件夹</h3>
    <input type="hidden" id="ffId" />
    <div class="field"><label>文件夹名称 *</label><input id="ffName" type="text" required /></div>
    <div class="field">
      <label>上级文件夹（留空为顶级文件夹）</label>
      <select id="ffParent"></select>
    </div>
    <div class="field">
      <label>绑定本地工作区路径（Folder-as-Project，可选）</label>
      <div style="display:flex;gap:6px;">
        <input id="ffWorkspacePath" type="text" list="wsRecentDatalist" placeholder="~/Projects/my-app" style="flex:1;" />
        <button id="btnPickFolderWorkspace" type="button" class="btn xs">选择…</button>
      </div>
      <datalist id="wsRecentDatalist"></datalist>
    </div>
    <div class="field">
      <label>默认验证命令（Verify Gate，可选）</label>
      <input id="ffVerifyCmd" type="text" placeholder="如 npm test / pytest / swift build" />
    </div>
    <details style="margin-bottom:10px;">
      <summary class="card-meta" style="cursor:pointer;user-select:none;margin-bottom:6px;">项目规则与系统指令（展开编辑）</summary>
      <textarea id="ffProjectRules" rows="4" style="width:100%;" placeholder="技术栈、代码规范、禁用项等…"></textarea>
    </details>
    <div class="field" style="margin-bottom:12px;">
      <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
        <input id="ffAutoHandoff" type="checkbox" checked /> 激活项目时自动注入项目规则与 HANDOFF.md 摘要
      </label>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('folderDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>
</dialog>

<!-- CONVERSATION DIALOG -->
<dialog id="convDialog">
  <form id="convForm" method="dialog">
    <h3 id="convDialogTitle" style="margin:0 0 12px;">记录 / 编辑会话</h3>
    <input type="hidden" id="cfId" />
    <div class="field"><label>会话标题 *</label><input id="cfTitle" type="text" required /></div>
    <div class="field">
      <label>Gemini 会话链接或 ID（直接粘贴完整网页链接或 googlegemini:// 将自动提取 ID）</label>
      <input id="cfGeminiId" type="text" placeholder="粘贴完整链接或纯 ID..." />
    </div>
    <div class="field">
      <label>所属文件夹</label>
      <input id="cfFolder" type="text" list="folderDatalist" placeholder="选择已有文件夹或输入新名称" />
      <datalist id="folderDatalist"></datalist>
    </div>
    <div class="field"><label>标签（逗号分隔）</label><input id="cfTags" type="text" placeholder="工作, 方案设计" /></div>
    <div class="field"><label>备注 / 摘要</label><textarea id="cfSummary" rows="3"></textarea></div>
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <label style="font-size:12px;"><input id="cfStarred" type="checkbox" /> 标星置顶</label>
      <div style="display:flex; gap:8px;">
        <button type="button" class="btn" onclick="document.getElementById('convDialog').close()">取消</button>
        <button type="submit" class="btn primary">保存</button>
      </div>
    </div>
  </form>
</dialog>

<!-- MULTI-ACCOUNT QUOTA MANAGER DIALOG -->
<dialog id="quotaAccountDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">多账号管理</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('quotaAccountDialog').close()">完成</button>
  </div>
  <div id="quotaMgrList" class="quota-mgr-list"></div>
  <form id="quotaAccountForm" method="dialog" style="border-top:1px solid var(--border); padding-top:10px;">
    <div style="font-size:12px; font-weight:600; margin-bottom:8px;">添加 / 更新账号档案</div>
    <div class="field">
      <label>Google 邮箱 *</label>
      <input id="qafEmail" type="email" placeholder="如 alt@gmail.com" required />
    </div>
    <div class="field">
      <label>备注别名（可选）</label>
      <input id="qafLabel" type="text" placeholder="如 主号 / Ultra 副号 / 公司号" />
    </div>
    <div class="field">
      <label>订阅方案</label>
      <select id="qafTier">
        <option value="auto">自动识别</option>
        <option value="pro">Google AI Pro</option>
        <option value="ultra">Google AI Ultra</option>
        <option value="free">Google AI Free</option>
      </select>
    </div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
      <label style="font-size:12px; cursor:pointer;"><input id="qafSwitch" type="checkbox" checked /> 保存后立即切换查看</label>
      <button type="submit" class="btn primary">保存账号</button>
    </div>
  </form>
</dialog>

<!-- DEEPSEEK API KEY CONFIG DIALOG (DECOUPLED) -->
<dialog id="deepseekKeyDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">配置 DeepSeek 官方 API Key</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('deepseekKeyDialog').close()">完成</button>
  </div>
  <form id="deepseekKeyForm" method="dialog">
    <div class="card-meta" style="margin-bottom:10px;">仅写入本地 secrets.env（权限 0600），用于同步 DeepSeek 官方余额与花费账本。</div>
    <div class="field">
      <label>DEEPSEEK_API_KEY</label>
      <input id="qcfDeepseekKey" type="password" autocomplete="off" placeholder="sk-..." />
    </div>
    <div class="field">
      <label>DEEPSEEK_BASE_URL</label>
      <input id="qcfDeepseekUrl" type="text" placeholder="https://api.deepseek.com" />
    </div>
    <div class="field" style="margin-bottom:12px;">
      <label style="font-size:12px; cursor:pointer;"><input id="qcfClearDeepseekKey" type="checkbox" /> 清除已保存的 DEEPSEEK_API_KEY</label>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('deepseekKeyDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存 Key</button>
    </div>
  </form>
</dialog>

<!-- GCP / GEMINI CREDITS BUDGET DIALOG (DECOUPLED) -->
<dialog id="gcpBudgetDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">Google Cloud / Gemini 赠金预算校准</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('gcpBudgetDialog').close()">完成</button>
  </div>
  <form id="gcpBudgetForm" method="dialog">
    <div class="card-meta" style="margin-bottom:10px;">用于手动校准月度 GCP / Gemini API 赠金预算上限与外部已用金额（USD）。</div>
    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:12px;">
      <div class="field">
        <label>月度赠金预算 ($)</label>
        <input id="qcfGcpBudget" type="number" min="0" step="0.01" placeholder="如 10 / 40 / 100" />
      </div>
      <div class="field">
        <label>外部已用校准 ($)</label>
        <input id="qcfGcpUsed" type="number" min="0" step="0.01" placeholder="0" />
      </div>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('gcpBudgetDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存预算</button>
    </div>
  </form>
</dialog>

<!-- LOW-QUOTA ALERT DIALOG (DECOUPLED) -->
<dialog id="quotaNotifyDialog">
  <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:10px;">
    <h3 style="margin:0;">低额度 macOS 系统通知</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('quotaNotifyDialog').close()">完成</button>
  </div>
  <form id="quotaNotifyForm" method="dialog">
    <div class="field" style="margin-bottom:10px;">
      <label style="font-size:12px; cursor:pointer;"><input id="qcfNotifyEnabled" type="checkbox" checked /> 任一模型池剩余额度低于阈值时推送系统通知</label>
    </div>
    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:14px;">
      <div style="display:flex; align-items:center; gap:6px;">
        <label style="font-size:12px;">预警阈值 (%)</label>
        <input id="qcfNotifyThreshold" type="number" min="5" max="80" step="5" value="20" style="width:72px;" />
      </div>
      <button id="btnTestLowQuotaNotify" type="button" class="btn xs">测通知</button>
    </div>
    <div style="display:flex; justify-content:flex-end; gap:8px;">
      <button type="button" class="btn" onclick="document.getElementById('quotaNotifyDialog').close()">取消</button>
      <button type="submit" class="btn primary">保存提醒</button>
    </div>
  </form>
</dialog>

<!-- SYNC / IMPORT / SETTINGS DIALOG -->
<dialog id="syncDialog" class="sheet-dialog">
  <div class="dialog-sticky-head">
    <h3 style="margin:0;">设置与同步</h3>
    <button type="button" class="btn xs primary" onclick="document.getElementById('syncDialog').close()">完成</button>
  </div>
  <div class="dialog-scroll-body">

  <div class="status-banner">
    <div class="status-card">
      <div class="status-card-title"><span id="syncLiveDot" class="dot"></span>本地实时同步 (SSE)</div>
      <div id="syncLiveStatusVal" class="status-card-val">检测中…</div>
      <div class="status-card-sub">与 Gemini.app / MCP 工具的本机实时联动</div>
    </div>
    <div class="status-card">
      <div class="status-card-title">跨设备快照 (GitHub / Gitee)</div>
      <div id="syncCloudStatusVal" class="status-card-val">检测中…</div>
      <div id="syncStatusText" class="status-card-sub">填写 GitHub 或 Gitee 仓库地址后可一键推送/拉取跨设备快照</div>
    </div>
  </div>

  <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
    <span>桌面通知</span>
    <span id="mcpNotifyStateBadge" class="tag-quiet">已开启 · 前台免打扰</span>
  </div>
  <div class="settings-group">
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">回复完成时弹出桌面通知（使用 App 图标）</div>
        <div class="settings-row-desc">Gemini 后台生成完毕时通过原生 App 图标推送系统横幅提醒。</div>
      </div>
      <div class="settings-row-actions">
        <label class="hig-switch" aria-label="回复完成时弹出桌面通知">
          <input id="chkReplyNotifyEnabled" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">Gemini.app 已在前台时免打扰</div>
        <div class="settings-row-desc">当前正在查看 Gemini.app 窗口时静默跳过横幅提醒。</div>
      </div>
      <div class="settings-row-actions">
        <label class="hig-switch" id="wrapReplyNotifySkipFront" aria-label="Gemini.app 已在前台时免打扰">
          <input id="chkReplyNotifySkipFront" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">通知通路检测</div>
        <div class="settings-row-desc">默认走原生 App 图标通知，不再使用脚本编辑器图标；低额度告警请前往「额度」标签页配置。</div>
      </div>
      <div class="settings-row-actions">
        <button id="btnTestReplyNotify" class="btn xs" type="button">测试通知</button>
      </div>
    </div>
  </div>

  <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
    <span>Mac MCP 扩展能力（可选）</span>
    <span id="mcpFeatureStateBadge" class="tag-quiet">已关闭</span>
  </div>
  <div class="settings-group">
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">启用 Mac MCP Server 扩展</div>
        <div class="settings-row-desc">开启后显示「MCP」标签页；本地仅限「任务」模式使用，远程网络需先配置公网 HTTPS 域名。</div>
      </div>
      <div class="settings-row-actions">
        <label class="hig-switch" aria-label="启用 Mac MCP Server 扩展">
          <input id="chkMcpFeatureEnabled" type="checkbox" />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">接入说明与 AI 配置提示词</div>
        <div class="settings-row-desc">查看本地任务模式限制、远程 HTTPS 域名配置步骤，并一键复制提示词发给 AI 执行。</div>
      </div>
      <div class="settings-row-actions">
        <button id="btnOpenMcpGuide" class="btn xs" type="button">查看提示词</button>
      </div>
    </div>
  </div>

  <div class="settings-group-title">外观与视图</div>
  <div class="settings-group">
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">美学风格</div>
        <div class="settings-row-desc">宋代工笔（暖米白宣纸 · 描金石青 · 四角梅兰竹菊）与水墨风（纯墨五色 · 双态山水画卷）自由切换。</div>
      </div>
      <div class="settings-row-actions">
        <div class="style-seg" role="group" aria-label="美学风格选择">
          <button id="btnStyleSong" class="style-seg-btn" type="button">宋代美学</button>
          <button id="btnStyleInk" class="style-seg-btn" type="button">水墨风</button>
        </div>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">明暗外观</div>
        <div class="settings-row-desc" id="themeModeDesc">在天青月白（浅色）与玄瓷茶夜（深色）之间切换。</div>
      </div>
      <div class="settings-row-actions">
        <button id="btnToggleTheme" class="btn" type="button" aria-label="切换明暗外观">切换明暗</button>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">背景意境画卷</div>
        <div class="settings-row-desc" id="ornamentDesc">宋韵显示四角梅兰竹菊工笔描金画卷，水墨风显示墨韵山水画卷。</div>
      </div>
      <div class="settings-row-actions">
        <button id="btnToggleMountain" class="btn" type="button">当前：已开启</button>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">列表密度</div>
        <div class="settings-row-desc">卡片模式或紧凑单行模式。</div>
      </div>
      <div class="settings-row-actions">
        <button id="btnToggleCompact" class="btn" type="button">切换为紧凑单行</button>
      </div>
    </div>
  </div>

  <div class="settings-group-title" style="display:flex;align-items:center;justify-content:space-between;padding-right:4px;">
    <span>应用更新与引导</span>
    <span id="appVersionBadge" class="tag-quiet">v${getCurrentAppVersion()}</span>
  </div>
  <div class="settings-group">
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">自动检查更新（Sparkle 2 / Appcast）</div>
        <div class="settings-row-desc">每日静默检测 GitHub Releases 新版本（支持 Sparkle 2 原生更新与离线安全降级）。</div>
      </div>
      <div class="settings-row-actions">
        <label class="hig-switch" aria-label="自动检查更新">
          <input id="chkAutoCheckUpdates" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
        <button id="btnCheckAppUpdates" class="btn xs" type="button">检查更新</button>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">自动热更新（免换包 · 秒级生效）</div>
        <div class="settings-row-desc">推送 <code>main</code> 后自动拉取 ~400 KB 增量包并校验 SHA256，不替换 <code>.app</code>、不触发 Gatekeeper 拦截、不丢辅助功能权限。</div>
      </div>
      <div class="settings-row-actions">
        <label class="hig-switch" aria-label="自动热更新">
          <input id="chkAutoHotUpdate" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
        <button id="btnCheckHotUpdate" class="btn xs primary" type="button">热更新</button>
      </div>
    </div>
    <div id="appUpdateStatusBanner" class="update-status-banner" style="display:none;">
      <div class="update-status-head">
        <span id="appUpdateStatusText">尚未检查更新</span>
        <button id="btnOpenUpdateDownload" class="btn xs primary" type="button" style="display:none;">前往下载 ↗</button>
      </div>
      <p id="appUpdateStatusNotes" class="update-status-notes" style="display:none;"></p>
    </div>
    <div class="settings-row">
      <div class="settings-row-info">
        <div class="settings-row-label">首次启动引导弹窗预览</div>
        <div class="settings-row-desc">查看或重新核对「概览」「辅助功能」「Gemini App 额度 A/B 双通道」「系统通知与合规使用提示」。</div>
      </div>
      <div class="settings-row-actions">
        <button id="btnReopenOnboarding" class="btn xs" type="button">预览引导弹窗</button>
      </div>
    </div>
  </div>

  <details class="settings-advanced-details" id="settingsAdvancedDetails">
    <summary class="settings-advanced-summary">高级与数据维护（GitHub / Gitee 快照、JSON 备份、本地目录与历史导入）</summary>
    <div class="settings-advanced-body">
      <div class="settings-group-title">跨设备快照与备份（GitHub / Gitee）</div>
      <div class="settings-group">
        <div class="settings-row" style="flex-direction:column; align-items:stretch; gap:8px;">
          <div class="settings-row-info">
            <div class="settings-row-label">Git 仓库地址（GitHub / Gitee）</div>
            <div class="settings-row-desc">填写私有或公开 GitHub / Gitee 仓库地址（HTTPS / SSH），通过本机 git 自动推送或拉取 cooperation-snapshot.json。</div>
          </div>
          <input id="syncPathInput" type="text" placeholder="https://github.com/owner/repo.git 或 https://gitee.com/owner/repo.git" />
          <div class="settings-row-actions">
            <button id="btnSyncPush" class="btn primary" type="button">推送到 Git 仓库 (Push)</button>
            <button id="btnSyncPull" class="btn" type="button">从 Git 仓库拉取 (Pull)</button>
          </div>
        </div>
        <div class="settings-row">
          <div class="settings-row-info">
            <div class="settings-row-label">JSON 全量备份</div>
            <div class="settings-row-desc">导出或导入提示词、文件夹与会话元数据（兼容 Voyager 格式）。</div>
          </div>
          <div class="settings-row-actions">
            <button id="btnExportJson" class="btn" type="button">导出 JSON</button>
            <label class="btn" style="display:inline-flex; align-items:center; gap:5px;">
              导入 JSON
              <input id="importJsonFile" type="file" accept=".json,application/json" style="display:none;" />
            </label>
          </div>
        </div>
      </div>

      <div class="settings-group-title">本地目录、索引与历史导入</div>
      <div class="settings-group">
        <div class="settings-row" style="flex-direction:column; align-items:stretch; gap:8px;">
          <div class="settings-row-info">
            <div class="settings-row-label">Markdown 默认导出目录</div>
            <div class="settings-row-desc">留空默认 ~/Documents/GeminiExports，可直接指向 Obsidian Vault。</div>
          </div>
          <div style="display:flex; gap:6px;">
            <input id="exportDirInput" type="text" class="grow" placeholder="~/Documents/ObsidianVault/Gemini" />
            <button id="btnSaveExportDir" class="btn primary" type="button">保存</button>
          </div>
        </div>
        <div class="settings-row">
          <div class="settings-row-info">
            <div class="settings-row-label">Google Takeout 官方历史导入</div>
            <div class="settings-row-desc">导入 MyActivity.json / .html 并自动建 FTS5 全文索引。</div>
          </div>
          <div class="settings-row-actions">
            <label class="btn" style="display:inline-flex; align-items:center; gap:5px;">
              选择文件导入
              <input id="importTakeoutFile" type="file" accept=".json,.html,.htm" style="display:none;" />
            </label>
          </div>
        </div>
        <div class="settings-row">
          <div class="settings-row-info">
            <div class="settings-row-label">维护与本地数据</div>
            <div class="settings-row-desc">重建 SQLite 全文索引或在 Finder 中打开数据库目录。</div>
          </div>
          <div class="settings-row-actions">
            <button id="btnRebuildFts" class="btn" type="button">重建全文索引</button>
            <button id="btnOpenDataDir" class="btn" type="button">打开数据目录</button>
          </div>
        </div>
      </div>
    </div>
  </details>
  </div>
</dialog>

<!-- PLAN.MD IMPORT DIALOG -->
<dialog id="planImportDialog">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
    <h3 style="margin:0;">从 PLAN.md 导入队列任务</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('planImportDialog').close()">关闭</button>
  </div>
  <div id="planImportPath" class="card-meta" style="margin-bottom:8px;font-family:ui-monospace,monospace;"></div>
  <div id="planImportList" style="max-height:280px;overflow:auto;border:1px solid var(--border);border-radius:10px;margin-bottom:12px;"></div>
  <div style="display:flex;justify-content:flex-end;gap:8px;">
    <button type="button" class="btn" onclick="document.getElementById('planImportDialog').close()">取消</button>
    <button type="button" id="btnConfirmPlanImport" class="btn primary">导入选中到队列</button>
  </div>
</dialog>

<!-- HANDOFF DIALOG -->
<dialog id="handoffDialog">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
    <h3 style="margin:0;">一键交接（Write HANDOFF & Handoff）</h3>
    <button type="button" class="btn xs" onclick="document.getElementById('handoffDialog').close()">关闭</button>
  </div>
  <div class="field">
    <label>目标执行引擎</label>
    <select id="handoffEngineSelect">
      <option value="desktop">Antigravity Desktop（推荐 · 可视化接管）</option>
      <option value="cli">Antigravity CLI (agy)（兜底 · 无头执行）</option>
      <option value="copy">仅写 HANDOFF.md 并复制交接指令给 Claude Code / Codex</option>
    </select>
  </div>
  <div class="field">
    <label>交接补充任务指令（可选）</label>
    <input id="handoffPromptInput" type="text" placeholder="默认：先读 HANDOFF.md 并继续完成 Next Steps 后验证" />
  </div>
  <div class="field">
    <label>即将写入的 HANDOFF.md 预览（可微调）</label>
    <textarea id="handoffMdInput" rows="8" style="font-family:ui-monospace,monospace;font-size:11.5px;"></textarea>
  </div>
  <div id="handoffStatusBox" class="card-meta" style="margin-bottom:10px;"></div>
  <div style="display:flex;justify-content:flex-end;gap:8px;">
    <button type="button" class="btn" onclick="document.getElementById('handoffDialog').close()">取消</button>
    <button type="button" id="btnExecuteHandoff" class="btn primary">确认写入 HANDOFF 并移交</button>
  </div>
</dialog>

<!-- MCP ENABLE REMINDER & AI PROMPTS DIALOG -->
<dialog id="mcpEnableGuideDialog">
  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
    <h3 id="mcpGuideDialogTitle" style="margin:0;">开启 Mac MCP 扩展能力 · 使用须知</h3>
    <button type="button" id="btnCloseMcpGuideTop" class="btn xs">关闭</button>
  </div>

  <div class="mcp-guide-notices">
    <div class="mcp-guide-notice warn">
      <div class="mcp-guide-notice-title">1. 本地使用限制：仅在「任务（Task）」模式中生效</div>
      <div>在本地 Gemini 桌面端中，自定义 MCP 连接器<strong>仅在「任务」模式下</strong>才会调用本机文件读写、终端与桌面操控工具，普通「对话（Chat）」模式不会自动触发；建议配合工作区白名单（<code>MAC_MCP_ALLOWED_DIRS</code>）与首次写操作 6 位 PIN 门禁使用。</div>
    </div>
    <div class="mcp-guide-notice">
      <div class="mcp-guide-notice-title">2. 远程网络使用前置：需先配置公网 HTTPS 域名 / 隧道</div>
      <div>若需通过网页版 <code>gemini.google.com</code> 或外部网络访问本机 MCP，<strong>必须先配置公网 HTTPS 域名</strong>（如 ngrok 固定域名、Cloudflare Tunnel 或 Tailscale Funnel）并以双端口 OAuth 模式启动（<code>:3847</code> 对外 MCP，<code>:3848</code> 本地协作界面物理隔离绝不暴露公网）。</div>
    </div>
  </div>

  <div class="settings-group-title" style="margin-bottom:6px;">可直接复制发给 AI 的配置与排查提示词</div>
  <div id="mcpGuidePromptsList" class="mcp-guide-prompts"></div>

  <div style="display:flex;justify-content:flex-end;gap:8px;">
    <button type="button" id="btnCancelMcpEnable" class="btn">暂不开启</button>
    <button type="button" id="btnConfirmMcpEnable" class="btn primary">确认开启 MCP 能力</button>
  </div>
</dialog>

<!-- FIRST-LAUNCH ONBOARDING WIZARD DIALOG (4 STEPS) -->
<dialog id="onboardingDialog" aria-labelledby="onbDialogTitle">
  <div class="onb-header">
    <div>
      <h3 id="onbDialogTitle" style="margin:0;">欢迎使用 Gemini Cooperation</h3>
      <p class="onb-subtitle">4 步完成初始配置，了解权限、额度双通道与安全规范</p>
    </div>
    <button type="button" id="btnOnbSkipTop" class="btn xs">稍后配置</button>
  </div>

  <div class="onb-stepper" role="tablist" aria-label="引导步骤">
    <button type="button" class="onb-step-pill active" data-onb-step="1" role="tab">
      <span class="onb-step-num"><span>1</span></span>
      <span>概览</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="2" role="tab">
      <span class="onb-step-num"><span>2</span></span>
      <span>辅助功能</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="3" role="tab">
      <span class="onb-step-num"><span>3</span></span>
      <span>额度通道</span>
    </button>
    <button type="button" class="onb-step-pill" data-onb-step="4" role="tab">
      <span class="onb-step-num"><span>4</span></span>
      <span>通知与合规</span>
    </button>
  </div>

  <!-- Step 1: Welcome & Quick Overview -->
  <div class="onb-panel active" data-onb-panel="1">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">本地协作引擎已就绪</span>
        <span id="onbEngineBadge" class="onb-perm-badge ok"><span class="ink-dot ok"></span><span>v${getCurrentAppVersion()}</span></span>
      </div>
      <div class="onb-card-desc">所有提示词、会话归档与额度快照均保存在本机 <code>~/.gemini-cooperation/</code>，默认采用纯净协作模式运行（零公网暴露）。如需 Mac MCP 扩展，可随时在「设置」中开启。</div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">常用全局快捷键</div>
      <div class="onb-shortcuts-grid">
        <div class="onb-shortcut-item"><span>显示 / 隐藏浮窗</span><kbd>⌘⇧G</kbd></div>
        <div class="onb-shortcut-item"><span>引用选中追问</span><kbd>⌘⇧R</kbd></div>
        <div class="onb-shortcut-item"><span>报错一键送修</span><kbd>⌘⇧E</kbd></div>
        <div class="onb-shortcut-item"><span>区域截图提问</span><kbd>⌘⇧S</kbd></div>
      </div>
    </div>
  </div>

  <!-- Step 2: Accessibility Permission -->
  <div class="onb-panel" data-onb-panel="2">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">辅助功能权限（推荐）</span>
        <span id="onbAxBadge" class="onb-perm-badge warn"><span class="ink-dot warn"></span><span>检测中…</span></span>
      </div>
      <div class="onb-card-desc">用于与 <strong>Gemini.app</strong> 联动自动切换会话、发送提示词队列、读取官方双周期额度以及全局选区引用。授权后切回本窗口将自动刷新状态。</div>
      <div class="onb-actions-row">
        <button type="button" id="btnOnbOpenAx" class="btn sm primary">去系统设置开启辅助功能</button>
        <button type="button" id="btnOnbRefreshAx" class="btn sm">重新检测</button>
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">授权路径说明</div>
      <div class="onb-card-desc">打开「系统设置 → 隐私与安全性 → 辅助功能」，找到并打开 <strong>Gemini Cooperation</strong> 开关即可；若使用外部浏览器打开，该步骤可跳过。</div>
    </div>
  </div>

  <!-- Step 3: Gemini App Quota Channel A/B Guide -->
  <div class="onb-panel" data-onb-panel="3">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">Gemini App 额度 A/B 双通道（自动优先级：A → B）</span>
        <span class="onb-perm-badge ok"><span class="ink-dot ok"></span><span>自动切换</span></span>
      </div>
      <div class="onb-card-desc">系统优先采用 <strong>通道 A（Chrome 扩展）</strong>，通道 A 离线时自动回退至 <strong>通道 B（原生客户端最小化保活）</strong>，无需手动切换。</div>
    </div>
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">通道 A（推荐 · Chrome 扩展无感同步）</span>
        <button type="button" class="btn xs" data-copy-ext-path>复制扩展路径</button>
      </div>
      <div class="onb-card-desc">
        1. Chrome 打开 <code>chrome://extensions/</code> 并开启右上角「开发者模式」；<br />
        2. 点击「加载已解压的扩展程序」，选择：<br />
        <code>/Applications/Gemini Cooperation.app/Contents/Resources/extensions/gemini-web-bridge</code>（源码运行则选项目内 <code>extensions/gemini-web-bridge</code>）；<br />
        3. 保持任意一个已登录 <code>gemini.google.com/app</code> 标签页即可自动同步。
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">通道 B（原生客户端后台只读）注意点</div>
      <div class="onb-card-desc">
        • <strong>最小化保活</strong>：首次读取会自动打开 <code>Gemini.app</code> 的「设置 → 用量限额」并立即最小化到程序坞，之后每 2 分钟及回复完成后静默更新；<br />
        • <strong>使用注意</strong>：需保持 <code>Gemini.app</code> 运行且开启辅助功能权限，请保留最小化的用量窗口（若手动关闭，后台将按需静默重建）；<br />
        • <strong>零注入安全</strong>：纯 macOS 无障碍只读读取，不修改二进制/内存，也不抓包或盗用 Cookie。
      </div>
    </div>
  </div>

  <!-- Step 4: System Notifications, Update Preference & Compliance -->
  <div class="onb-panel" data-onb-panel="4">
    <div class="onb-card">
      <div class="onb-card-row">
        <span class="onb-card-title">系统通知权限</span>
        <span id="onbNotifBadge" class="onb-perm-badge warn"><span class="ink-dot warn"></span><span>检测中…</span></span>
      </div>
      <div class="onb-card-desc">用于推送 <strong>Gemini 回复完成提醒</strong>（前台免打扰）以及你在「额度」Tab 中自选模型的<strong>低余量告警</strong>（默认使用原生 App 图标横幅）。</div>
      <div class="onb-actions-row">
        <button type="button" id="btnOnbReqNotif" class="btn sm primary">授权系统通知</button>
        <button type="button" id="btnOnbOpenNotifSettings" class="btn sm">打开通知设置</button>
        <button type="button" id="btnOnbRefreshNotif" class="btn sm">刷新状态</button>
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-row">
        <div>
          <div class="onb-card-title">自动检查应用更新</div>
          <div class="onb-card-desc">启动后每日静默检查 GitHub Releases 新版本（可通过 Sparkle 2 / Appcast 一键升级）。</div>
        </div>
        <label class="hig-switch" aria-label="开启自动检查应用更新">
          <input id="chkOnbAutoUpdate" type="checkbox" checked />
          <span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>
        </label>
      </div>
    </div>
    <div class="onb-card">
      <div class="onb-card-title">合规与安全使用提示</div>
      <div class="onb-card-desc">
        本工具仅用于<strong>个人本地效率辅助</strong>（提示词队列、会话归档与额度观测）。请按正常人工节奏使用，<strong>切勿用于</strong>多账号批量刷量、无人值守高频并发抓取或将个人订阅账号二次转售/中转给第三方；所有本地数据仅保存在 <code>~/.gemini-cooperation/</code>，绝不上传第三方服务器。
      </div>
    </div>
  </div>

  <div class="onb-footer">
    <button type="button" id="btnOnbPrev" class="btn" style="visibility:hidden;">上一步</button>
    <div style="display:flex;align-items:center;gap:8px;">
      <button type="button" id="btnOnbNext" class="btn primary">下一步</button>
      <button type="button" id="btnOnbFinish" class="btn ok" style="display:none;">完成并开始使用</button>
    </div>
  </div>
</dialog>

<!-- IN-APP MCP AUDIT & SECURITY CONTROL MODAL -->
<dialog id="auditDialog" class="sheet-dialog audit-sheet-dialog" aria-labelledby="auditDialogTitle">
  <div class="dialog-sticky-head">
    <div style="display:flex;align-items:center;gap:8px;min-width:0;">
      <h3 id="auditDialogTitle" style="margin:0;">Mac MCP 审计台与安全控制</h3>
      <span id="auditModalCountPill" class="tag-quiet" style="font-variant-numeric:tabular-nums;">加载中…</span>
    </div>
    <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
      <button type="button" id="btnAuditModalRefresh" class="btn xs">刷新</button>
      <button type="button" class="btn xs primary" onclick="document.getElementById('auditDialog').close()">完成</button>
    </div>
  </div>
  <div class="dialog-scroll-body">
    <div id="auditModalCtrlBar" class="audit-modal-ctrl-bar">
      <div class="audit-modal-ctrl-info">
        <span id="auditModalCtrlBadge" class="news-badge ok">正常运行中</span>
        <span id="auditModalCtrlDesc" class="card-meta">所有读写与执行工具正常放行。可随时暂停写入与执行（不断开 MCP 连接，只读工具仍可用）。</span>
      </div>
      <button type="button" id="btnAuditModalTogglePause" class="btn xs danger">暂停写入与执行</button>
    </div>
    <div class="audit-modal-controls">
      <div class="style-seg" role="tablist" aria-label="审计视图切换">
        <button type="button" class="style-seg-btn active" data-audit-tab="audit" role="tab">工具调用日志</button>
        <button type="button" class="style-seg-btn" data-audit-tab="snapshots" role="tab">文件自动快照</button>
        <button type="button" class="style-seg-btn" data-audit-tab="trace" role="tab">传输层诊断</button>
      </div>
      <input id="auditModalFilter" class="audit-modal-filter" type="search" placeholder="按工具名 / 路径 / RPC 方法过滤…" />
    </div>
    <div id="auditModalPathLabel" class="card-meta audit-modal-path">加载中…</div>
    <div id="auditModalContent" class="audit-modal-table-wrap">
      <div class="empty">正在加载审计数据…</div>
    </div>
  </div>
</dialog>

<button id="btnFloatRefreshQuota" class="quota-float-refresh" type="button" title="立即强制刷新全部额度（Antigravity + Gemini App + 订阅池）" aria-label="立即刷新全部额度" aria-hidden="true" tabindex="-1">
  <svg class="refresh-ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
  <span class="btn-label">立即刷新</span>
</button>

<div id="toast"></div>

<script>window.__COOPERATION_TOKEN__ = ${JSON.stringify(token)};</script>
<script src="/cooperation/vendor/marked.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script src="/cooperation/vendor/katex.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script src="/cooperation/vendor/mermaid.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script src="/cooperation/vendor/html2canvas.min.js" onerror="window.__OFFLINE_CDN__=true"></script>
<script>
(() => {
  const TOKEN = window.__COOPERATION_TOKEN__;
  try {
    window.webkit?.messageHandlers?.registerCooperationToken?.postMessage({ token: TOKEN });
  } catch {}
  const VAR_HIST_KEY = "gemini_cooperation_var_history_v1";
  const STYLE_KEY = "gemini_cooperation_style_v1";
  const THEME_KEY = "gemini_cooperation_theme_ink_v2";
  const MOUNTAIN_KEY = "gemini_cooperation_mountain_v1";
  const COMPACT_KEY = "gemini_cooperation_compact_v1";
  const PRESET_VALUES = {
    语言: ["TypeScript", "JavaScript", "Python", "Swift", "Go"],
    框架: ["Node.js", "React", "SwiftUI", "FastAPI"],
    目录: ["~/Projects", "~/Developer"],
  };

  let state = { prompts: [], folders: [], conversations: [], queue: [], settings: {} };
  const nativePasteWaitersGlobal = new Map();
  window.__onNativePasteResult = (reqId, payload) => {
    const fn = nativePasteWaitersGlobal.get(reqId);
    if (fn) {
      nativePasteWaitersGlobal.delete(reqId);
      fn(payload || { ok: true, copied: true, pasted: false });
    }
  };
  const nativeBusyWaitersGlobal = new Map();
  window.__onNativeBusyResult = (reqId, payload) => {
    const fn = nativeBusyWaitersGlobal.get(reqId);
    if (fn) {
      nativeBusyWaitersGlobal.delete(reqId);
      fn(payload || { ok: true, busy: false });
    }
  };
  const nativeSwitchWaitersGlobal = new Map();
  window.__onNativeSwitchResult = (reqId, payload) => {
    const fn = nativeSwitchWaitersGlobal.get(reqId);
    if (fn) {
      nativeSwitchWaitersGlobal.delete(reqId);
      fn(payload || { switched: false });
    }
  };
  const nativeDeleteConvWaitersGlobal = new Map();
  window.__onNativeDeleteConvResult = (reqId, payload) => {
    const fn = nativeDeleteConvWaitersGlobal.get(reqId);
    if (fn) {
      nativeDeleteConvWaitersGlobal.delete(reqId);
      fn(payload || { ok: false, deleted_remote: false });
    }
  };
  const nativeMentionsWaitersGlobal = new Map();
  window.__onNativeGeminiMentionsResult = (reqId, payload) => {
    const fn = nativeMentionsWaitersGlobal.get(reqId);
    if (fn) {
      nativeMentionsWaitersGlobal.delete(reqId);
      fn(payload || { ok: false, items: [] });
    }
  };
  const nativeGeminiQuotaWaitersGlobal = new Map();
  window.__onNativeGeminiQuotaResult = (reqId, payload) => {
    const fn = nativeGeminiQuotaWaitersGlobal.get(reqId);
    if (fn) {
      nativeGeminiQuotaWaitersGlobal.delete(reqId);
      fn(payload || { ok: false });
    }
  };
  const nativeAccountSwitchWaitersGlobal = new Map();
  window.__onNativeAccountSwitchResult = (reqId, payload) => {
    const fn = nativeAccountSwitchWaitersGlobal.get(reqId);
    if (fn) {
      nativeAccountSwitchWaitersGlobal.delete(reqId);
      fn(payload || { ok: false });
    }
  };
  const btnOpenAx = document.getElementById("btnOpenAxSettings");
  if (btnOpenAx) {
    btnOpenAx.onclick = () => {
      if (window.webkit?.messageHandlers?.openAccessibilitySettings) {
        window.webkit.messageHandlers.openAccessibilitySettings.postMessage({});
      } else {
        toast("请在系统设置 → 隐私与安全性 → 辅助功能中勾选 Gemini Cooperation");
      }
    };
  }
  window.__injectQuoteToQueue = (quoteText) => {
    const text = String(quoteText || "");
    if (!text.trim()) return;
    const queueTabBtn = document.querySelector('.tab-btn[data-tab="queue"]');
    if (queueTabBtn) queueTabBtn.click();
    const input = document.getElementById("queueInput");
    if (!input) return;
    const prev = input.value;
    input.value = prev && prev.trim() ? (text + prev) : text;
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
    toast("已引用选中文本，可直接补充追问 (↵ 发送)");
  };
  let activeCategory = "";
  let activeFolder = "__all__";
  let activeConvTag = "";
  let convSort = "recent";
  let convSelectMode = false;
  const selectedConvIds = new Set();
  let currentVarPrompt = null;
  let ftsResults = null;
  let sseConnected = false;

  const SUN_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
  const MOON_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const MORE_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>';
  const ICON_STAR_ON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const ICON_STAR_OFF = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  const ICON_FOLDER = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
  const ICON_BRANCH = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
  const ICON_LINK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
  const ICON_LAYERS = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>';
  const ICON_CHART = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>';
  const ICON_PIN = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>';
  const ICON_PACKAGE = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 9.4l-9-5.19"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>';

  document.addEventListener("click", (e) => {
    document.querySelectorAll("details.more-menu[open]").forEach((d) => {
      if (!d.contains(e.target)) d.removeAttribute("open");
    });
  });

  function syncAppearanceUI() {
    const t = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const s = document.documentElement.getAttribute("data-style") === "ink" ? "ink" : "song";
    try {
      window.webkit?.messageHandlers?.setWindowTheme?.postMessage({ theme: t, style: s });
    } catch {}
    const qLbl = document.getElementById("quickStyleLabel");
    const qBtn = document.getElementById("btnQuickStyle");
    if (qLbl) qLbl.textContent = s === "song" ? "宋韵" : "水墨";
    if (qBtn) qBtn.title = s === "song" ? "当前：宋代美学（天青月白）· 点击切换水墨风" : "当前：水墨风（墨韵画卷）· 点击切换宋代美学";
    const btnSong = document.getElementById("btnStyleSong");
    const btnInk = document.getElementById("btnStyleInk");
    if (btnSong) btnSong.classList.toggle("active", s === "song");
    if (btnInk) btnInk.classList.toggle("active", s === "ink");
    const desc = document.getElementById("themeModeDesc");
    if (desc) {
      desc.textContent = s === "song"
        ? "在暖米白描金（浅色）与黑底描金（深色）之间切换。"
        : "在烟波素宣（浅色）与玄墨朱砂（深色）之间切换。";
    }
    const btn = document.getElementById("btnToggleTheme");
    if (btn) {
      const lightName = s === "song" ? "素宣描金" : "烟波素宣";
      const darkName = s === "song" ? "玄金暗卷" : "玄墨朱砂";
      btn.innerHTML = t === "light"
        ? (MOON_SVG + '<span style="margin-left:5px;">当前：' + lightName + '（切至' + darkName + '）</span>')
        : (SUN_SVG + '<span style="margin-left:5px;">当前：' + darkName + '（切至' + lightName + '）</span>');
      btn.style.display = "inline-flex";
      btn.style.alignItems = "center";
    }
    if (window.mermaid) {
      mermaid.initialize({ startOnLoad: false, theme: t === "light" ? "neutral" : "dark", securityLevel: "strict" });
    }
  }

  function applyStyle(style, persist = true) {
    const s = style === "ink" ? "ink" : "song";
    document.documentElement.setAttribute("data-style", s);
    if (persist) {
      try { localStorage.setItem(STYLE_KEY, s); } catch {}
    }
    syncAppearanceUI();
  }

  function applyTheme(theme, persist = true) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    if (persist) {
      try { localStorage.setItem(THEME_KEY, t); } catch {}
    }
    syncAppearanceUI();
  }

  function applyMountain(enabled) {
    const on = Boolean(enabled);
    document.body.classList.toggle("no-mountain", !on);
    try { localStorage.setItem(MOUNTAIN_KEY, on ? "1" : "0"); } catch {}
    const btn = document.getElementById("btnToggleMountain");
    if (btn) btn.textContent = on ? "当前：已开启（点击关闭）" : "当前：已关闭（点击开启）";
  }

  function applyCompact(enabled) {
    document.body.classList.toggle("compact-mode", Boolean(enabled));
    try { localStorage.setItem(COMPACT_KEY, enabled ? "1" : "0"); } catch {}
    const btn = document.getElementById("btnToggleCompact");
    if (btn) btn.textContent = enabled ? "当前：紧凑单行（切回卡片）" : "当前：卡片模式（切为紧凑）";
  }

  const initParams = new URLSearchParams(window.location.search);
  const urlStyle = initParams.get("style");
  const urlTheme = initParams.get("theme");
  applyStyle((() => {
    if (urlStyle === "song" || urlStyle === "ink") return urlStyle;
    try {
      const saved = localStorage.getItem(STYLE_KEY);
      if (saved === "song" || saved === "ink") return saved;
    } catch {}
    return "song";
  })(), false);
  applyTheme((() => {
    if (urlTheme === "light" || urlTheme === "dark") return urlTheme;
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === "light" || saved === "dark") return saved;
    } catch {}
    return "light";
  })(), false);
  applyMountain((() => { try { return localStorage.getItem(MOUNTAIN_KEY) !== "0"; } catch { return true; } })());
  applyCompact((() => { try { return localStorage.getItem(COMPACT_KEY) === "1"; } catch { return false; } })());

  const btnQuickStyle = document.getElementById("btnQuickStyle");
  if (btnQuickStyle) {
    btnQuickStyle.onclick = () => {
      const cur = document.documentElement.getAttribute("data-style") === "ink" ? "ink" : "song";
      const next = cur === "song" ? "ink" : "song";
      applyStyle(next, true);
      toast(next === "song" ? "已切换至「宋代美学 · 汝窑天青」" : "已切换至「水墨风 · 宣纸墨韵」");
    };
  }
  const btnStyleSong = document.getElementById("btnStyleSong");
  const btnStyleInk = document.getElementById("btnStyleInk");
  if (btnStyleSong) btnStyleSong.onclick = () => { applyStyle("song", true); toast("已切换至「宋代美学」"); };
  if (btnStyleInk) btnStyleInk.onclick = () => { applyStyle("ink", true); toast("已切换至「水墨风」"); };

  document.getElementById("btnToggleTheme").onclick = () => {
    const cur = document.documentElement.getAttribute("data-theme") || "light";
    applyTheme(cur === "dark" ? "light" : "dark");
    if (document.getElementById("view-preview").classList.contains("active")) {
      renderMarkdownPreview();
    }
  };
  const btnToggleMountain = document.getElementById("btnToggleMountain");
  if (btnToggleMountain) {
    btnToggleMountain.onclick = () => {
      applyMountain(document.body.classList.contains("no-mountain"));
    };
  }
  document.getElementById("btnToggleCompact").onclick = () => {
    applyCompact(!document.body.classList.contains("compact-mode"));
  };

  const AUTO_SEND_KEY = "gemini_cooperation_auto_send_v1";
  let autoSendEnabled = true;
  const chkAutoSend = document.getElementById("chkAutoSendGemini");
  if (chkAutoSend) {
    chkAutoSend.checked = autoSendEnabled;
    chkAutoSend.addEventListener("change", () => {
      autoSendEnabled = chkAutoSend.checked;
      try { localStorage.setItem(AUTO_SEND_KEY, autoSendEnabled ? "1" : "0"); } catch {}
    });
  }

  if (window.__OFFLINE_CDN__) {
    setTimeout(() => toast("部分本地静态渲染库未找到，Markdown 预览将自动降级为纯文本/基础排版"), 300);
  }

  function toast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove("show"), 2500);
  }

  function esc(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function copyText(text) {
    const val = String(text ?? "");
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
        return;
      }
    } catch {}
    await api("/api/cooperation/clipboard", { method: "POST", body: JSON.stringify({ text: val }) });
  }

  function extractConvIdClient(raw) {
    const s = String(raw || "").trim();
    const m = s.match(/(?:\\/app\\/|conversation\\/|\\/gem\\/[^/?#]+\\/)([a-zA-Z0-9_-]{4,128})/);
    return m ? m[1] : s;
  }

  function loadVarHistory() {
    try { return JSON.parse(localStorage.getItem(VAR_HIST_KEY) || "{}"); } catch { return {}; }
  }

  function saveVarHistory(vals) {
    try {
      const prev = loadVarHistory();
      for (const [k, v] of Object.entries(vals || {})) {
        if (String(v || "").trim()) prev[k] = String(v).trim();
      }
      localStorage.setItem(VAR_HIST_KEY, JSON.stringify(prev));
    } catch {}
  }

  async function api(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.method && opts.method !== "GET") {
      headers["X-Cooperation-Token"] = TOKEN;
      if (opts.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    }
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (res.status === 403 && data.code === "TOKEN_MISMATCH") {
      toast("服务已重启，正在自动刷新页面恢复连接...");
      setTimeout(() => window.location.reload(), 600);
      throw new Error("Session token refreshed, reloading...");
    }
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  let _loadStateInFlight = null;
  let _loadStateQueued = false;
  let _sseChangeTimer = null;

  async function loadQueueOnly() {
    try {
      const res = await api("/api/cooperation/queue");
      if (Array.isArray(res?.items)) {
        state.queue = res.items;
        renderQueue();
      }
    } catch {}
  }

  async function loadState({ queueOnly = false } = {}) {
    if (queueOnly) {
      await loadQueueOnly();
      return;
    }
    if (_loadStateInFlight) {
      _loadStateQueued = true;
      return _loadStateInFlight;
    }
    _loadStateInFlight = (async () => {
      try {
        state = await api("/api/cooperation/state");
        const activeTabEl = document.querySelector(".view.active");
        const activeId = activeTabEl ? activeTabEl.id : "";
        // Render the visible tab immediately so typing stays 60fps; defer hidden tabs out of the current frame
        if (activeId === "view-queue") {
          renderQueue();
          renderQueueTargetSelect();
          setTimeout(() => {
            renderPrompts();
            renderFolderTree();
            renderConversations();
            renderExportSelect();
            updateFolderDatalist();
          }, 0);
        } else {
          renderPrompts();
          renderFolderTree();
          renderConversations();
          renderQueueTargetSelect();
          renderQueue();
          renderExportSelect();
          updateFolderDatalist();
        }
      } finally {
        _loadStateInFlight = null;
        if (_loadStateQueued) {
          _loadStateQueued = false;
          setTimeout(() => { loadState().catch(() => {}); }, 80);
        }
      }
    })();
    return _loadStateInFlight;
  }

  // Tabs
  const updateQuotaFloatRefresh = () => {
    const floatBtn = document.getElementById("btnFloatRefreshQuota");
    if (!floatBtn) return;
    const isQuota = Boolean(document.getElementById("view-quota")?.classList.contains("active"));
    let showFloat = false;
    if (isQuota) {
      const hero = document.querySelector("#quotaDashboardRoot .quota-hero");
      const headerH = document.querySelector("header")?.getBoundingClientRect()?.height || 48;
      showFloat = hero ? (hero.getBoundingClientRect().bottom < headerH + 6) : (window.scrollY > 100);
    }
    floatBtn.classList.toggle("visible", showFloat);
    floatBtn.setAttribute("aria-hidden", showFloat ? "false" : "true");
    floatBtn.tabIndex = showFloat ? 0 : -1;
  };
  const syncHeaderTabActions = (tabName) => {
    const refreshBtn = document.getElementById("btnRefreshAllQuota");
    if (refreshBtn) refreshBtn.style.display = tabName === "quota" ? "" : "none";
    document.body.classList.toggle("preview-tab-active", tabName === "preview");
    updateQuotaFloatRefresh();
  };
  window.addEventListener("scroll", updateQuotaFloatRefresh, { passive: true });
  document.addEventListener("scroll", updateQuotaFloatRefresh, { passive: true, capture: true });
  window.addEventListener("resize", updateQuotaFloatRefresh, { passive: true });
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("view-" + btn.dataset.tab).classList.add("active");
      syncHeaderTabActions(btn.dataset.tab);
      if (btn.dataset.tab === "quota") refreshQuotaPill(false);
      if (btn.dataset.tab === "news") window.__COOPERATION_NEWS__?.refreshNewsTab?.(false);
      if (btn.dataset.tab === "preview") {
        renderMarkdownPreview();
        if (typeof refreshPreviewFolderIfSelected === "function") refreshPreviewFolderIfSelected(true);
      }
      if (btn.dataset.tab === "queue") refreshDispatchStatusIndicator();
      if (btn.dataset.tab === "changes") window.__COOPERATION_HUD__?.refreshChangesTab?.();
      if (btn.dataset.tab === "mcp") window.__COOPERATION_OPS__?.refreshAll?.();
    });
  });
  syncHeaderTabActions(document.querySelector(".tab-btn.active")?.dataset?.tab || "quota");

  // Click backdrop outside modal dialog to close (except guided onboarding)
  document.querySelectorAll("dialog").forEach((dlg) => {
    if (dlg.id === "onboardingDialog") return;
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) dlg.close();
    });
  });

  // Keyboard shortcuts: '/' focuses search
  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    const isTyping = tag === "INPUT" || tag === "TEXTAREA" || document.activeElement?.isContentEditable;
    if (e.key === "/" && !isTyping && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (document.getElementById("view-prompts").classList.contains("active")) {
        document.getElementById("promptSearch").focus();
      } else if (document.getElementById("view-conversations").classList.contains("active")) {
        document.getElementById("convSearch").focus();
      }
    }
  });

  // ===== TEMPLATE VARIABLES + HISTORY + PRESETS =====
  function extractVariables(content) {
    const vars = [];
    const seen = new Set();
    const re = /\\{\\{\\s*([^}:]+?)(?::([^}]*))?\\s*\\}\\}/g;
    let m;
    while ((m = re.exec(String(content || ""))) !== null) {
      const name = m[1].trim();
      const defVal = m[2] !== undefined ? m[2].trim() : "";
      if (name && !seen.has(name)) {
        seen.add(name);
        vars.push({ name, defaultValue: defVal });
      }
    }
    return vars;
  }

  function interpolateTemplate(content, values) {
    return String(content || "").replace(/\\{\\{\\s*([^}:]+?)(?::([^}]*))?\\s*\\}\\}/g, (_, rawName, rawDef) => {
      const name = rawName.trim();
      const val = values[name];
      if (val !== undefined && val !== "") return val;
      return rawDef !== undefined ? rawDef.trim() : "{{" + name + "}}";
    });
  }

  function openVarDialog(item) {
    currentVarPrompt = item;
    const vars = extractVariables(item.content);
    const hist = loadVarHistory();
    document.getElementById("varDialogTitle").textContent = "填充变量 · " + item.title;
    const fieldsEl = document.getElementById("varFields");
    fieldsEl.innerHTML = vars.map((v, idx) => {
      const initVal = hist[v.name] || v.defaultValue || "";
      const presets = PRESET_VALUES[v.name] || [];
      return \`
        <div class="field">
          <label>\${esc(v.name)}</label>
          <input type="text" data-var-name="\${esc(v.name)}" value="\${esc(initVal)}" placeholder="输入 \${esc(v.name)}..." \${idx === 0 ? "autofocus" : ""} />
          \${presets.length ? '<div class="preset-chips">' + presets.map((pr) => '<span class="preset-chip" data-preset-for="' + esc(v.name) + '" data-preset-val="' + esc(pr) + '">' + esc(pr) + '</span>').join('') + '</div>' : ''}
        </div>
      \`;
    }).join("");

    const updatePreview = () => {
      const vals = {};
      fieldsEl.querySelectorAll("input[data-var-name]").forEach((inp) => {
        vals[inp.dataset.varName] = inp.value;
      });
      document.getElementById("varPreview").value = interpolateTemplate(item.content, vals);
    };
    fieldsEl.querySelectorAll("input[data-var-name]").forEach((inp) => { inp.oninput = updatePreview; });
    fieldsEl.querySelectorAll(".preset-chip").forEach((chip) => {
      chip.onclick = () => {
        const inp = fieldsEl.querySelector('input[data-var-name="' + CSS.escape(chip.dataset.presetFor) + '"]');
        if (inp) {
          inp.value = chip.dataset.presetVal;
          updatePreview();
        }
      };
    });
    updatePreview();
    const fillClipBtn = document.getElementById("btnVarFillClip");
    if (fillClipBtn) {
      fillClipBtn.onclick = async () => {
        try {
          const res = await api("/api/cooperation/clipboard");
          const clipText = String(res.text || "").trim();
          if (!clipText) return toast("当前剪贴板为空");
          const firstInp = fieldsEl.querySelector("input[data-var-name]");
          if (firstInp) {
            firstInp.value = clipText;
            updatePreview();
            toast("已从剪贴板填入变量：" + firstInp.dataset.varName);
          }
        } catch (err) {
          toast("读取剪贴板失败：" + err.message);
        }
      };
    }
    document.getElementById("varDialog").showModal();
  }

  document.getElementById("varForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!currentVarPrompt) return;
    const vals = {};
    document.querySelectorAll("#varFields input[data-var-name]").forEach((inp) => {
      vals[inp.dataset.varName] = inp.value;
    });
    saveVarHistory(vals);
    await copyText(document.getElementById("varPreview").value);
    document.getElementById("varDialog").close();
    toast("已拼装并复制：" + currentVarPrompt.title);
    api("/api/cooperation/prompts/" + encodeURIComponent(currentVarPrompt.id) + "/use", { method: "POST" }).catch(() => {});
  };

  async function pushTextToQueue(rawText, titleForToast = "") {
    const blocks = String(rawText || "")
      .trim()
      .split(/(?:\\n\\s*---\\s*\\n|\\n\\s*\\n)/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!blocks.length) return toast("内容为空，无法推入队列");
    let busyState = null;
    try {
      busyState = await getDispatchBusyState();
    } catch {}
    const target = resolveQueueTargetSession(busyState);
    for (const block of blocks) {
      await api("/api/cooperation/queue", {
        method: "POST",
        body: JSON.stringify({
          content: block,
          session_key: target.session_key,
          session_title: target.session_title,
        }),
      });
    }
    const sessPrefix = target.session_title ? ("[" + target.session_title + "] ") : "";
    toast(sessPrefix + "已推入队列（" + blocks.length + " 步）" + (titleForToast ? "：" + titleForToast : ""));
    await loadState();
    startAutoDrainLoop();
  }

  document.getElementById("btnVarPushQueue").onclick = async () => {
    if (!currentVarPrompt) return;
    const vals = {};
    document.querySelectorAll("#varFields input[data-var-name]").forEach((inp) => {
      vals[inp.dataset.varName] = inp.value;
    });
    saveVarHistory(vals);
    const rendered = document.getElementById("varPreview").value;
    document.getElementById("varDialog").close();
    await pushTextToQueue(rendered, currentVarPrompt.title);
    api("/api/cooperation/prompts/" + encodeURIComponent(currentVarPrompt.id) + "/use", { method: "POST" }).catch(() => {});
  };

  document.getElementById("btnCopyRawTemplate").onclick = async () => {
    if (!currentVarPrompt) return;
    await copyText(currentVarPrompt.content);
    document.getElementById("varDialog").close();
    toast("已复制原模板：" + currentVarPrompt.title);
    api("/api/cooperation/prompts/" + encodeURIComponent(currentVarPrompt.id) + "/use", { method: "POST" }).catch(() => {});
  };

  async function copyArchiveGuide() {
    const guide = [
      "请帮我整理并沉淀当前对话：",
      "1. 调用 conv_export 将本次对话的核心结论、方案细节与代码要点整理为结构化 Markdown 导出（可顺便归入合适的 folder_name 并打上 tags）。",
      "2. 如果涉及会话链接/ID，请一并记录 gemini_conv_id。",
    ].join("\\n");
    await copyText(guide);
    toast("已复制「会话归档指令」，直接粘贴发给 Gemini 即可");
  }

  // ===== PROMPTS =====
  function stripMarkdownForPreview(raw) {
    return String(raw || "")
      .replace(/^#{1,6}\\s+/gm, "")
      .replace(/\\*\\*([^*]+)\\*\\*/g, "$1")
      .replace(/\`([^\`]+)\`/g, "$1")
      .replace(/\\n{2,}/g, "\\n")
      .trim();
  }

  function renderPrompts() {
    const allSorted = [...(state.prompts || [])].sort((a, b) => {
      if (Boolean(b.is_pinned) !== Boolean(a.is_pinned)) return b.is_pinned ? 1 : -1;
      const uDiff = Number(b.usage_count || 0) - Number(a.usage_count || 0);
      if (uDiff !== 0) return uDiff;
      return String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
    });

    const cats = [...new Set(allSorted.map((p) => p.category || "通用"))];
    const pillsEl = document.getElementById("promptCategories");
    pillsEl.innerHTML = [
      '<span class="pill ' + (activeCategory === "" ? "active" : "") + '" data-cat="">全部 (' + allSorted.length + ')</span>',
      ...cats.map((c) => '<span class="pill ' + (activeCategory === c ? "active" : "") + '" data-cat="' + esc(c) + '">' + esc(c) + '</span>')
    ].join("");
    pillsEl.querySelectorAll(".pill").forEach((p) => {
      p.onclick = () => { activeCategory = p.dataset.cat; renderPrompts(); };
    });

    const q = document.getElementById("promptSearch").value.trim().toLowerCase();
    const list = allSorted.filter((p) => {
      if (activeCategory && p.category !== activeCategory) return false;
      if (!q) return true;
      return (p.title + " " + p.category + " " + p.tags.join(" ") + " " + p.content).toLowerCase().includes(q);
    });

    const container = document.getElementById("promptList");
    if (!list.length) {
      container.innerHTML = '<div class="empty">暂无匹配的提示词</div>';
      return;
    }

    container.innerHTML = list.map((p) => {
      const vars = extractVariables(p.content);
      const dedupTags = (p.tags || []).filter((t) => t && t !== p.category).slice(0, 2);
      const metaBadges = [
        vars.length ? '<span class="tag-quiet var">' + vars.length + ' 变量</span>' : "",
        ...dedupTags.map((t) => '<span class="tag-quiet">' + esc(t) + '</span>'),
      ].filter(Boolean).join("");
      const cleanPreview = stripMarkdownForPreview(p.content);
      return \`
      <div class="card \${p.is_pinned ? "pinned" : ""}" data-card-edit-prompt="\${esc(p.id)}" style="cursor:pointer;" title="点击直接编辑提示词">
        <div class="card-head">
          <div class="card-title">\${esc(p.title)}</div>
          <span class="card-meta">\${esc(p.category)}\${p.usage_count ? " · " + p.usage_count + "次" : ""}</span>
        </div>
        \${metaBadges ? '<div class="card-meta">' + metaBadges + '</div>' : ''}
        <div class="prompt-preview clean-clamp">\${esc(cleanPreview)}</div>
        <div class="card-footer">
          <div class="card-primary-actions">
            <button class="btn primary" data-use-prompt="\${esc(p.id)}" title="填入队列输入框（⌘+点击直接发送）">\${vars.length ? "填充并使用" : "使用"}</button>
          </div>
          <details class="more-menu">
            <summary class="more-btn" aria-label="更多操作" title="更多操作">\${MORE_SVG}</summary>
            <div class="more-popover">
              <button class="more-item" type="button" data-copy="\${esc(p.id)}">仅复制正文</button>
              <button class="more-item" type="button" data-queue-prompt="\${esc(p.id)}">直接入队</button>
              <button class="more-item" type="button" data-clip-prompt="\${esc(p.id)}">附带剪贴板入队</button>
              <button class="more-item" type="button" data-pin-prompt="\${esc(p.id)}">\${p.is_pinned ? "取消置顶" : "置顶提示词"}</button>
              <button class="more-item" type="button" data-edit-prompt="\${esc(p.id)}">编辑</button>
              <div class="more-sep"></div>
              <button class="more-item danger" type="button" data-del-prompt="\${esc(p.id)}">删除</button>
            </div>
          </details>
        </div>
      </div>
    \`;
    }).join("");

    container.querySelectorAll("[data-card-edit-prompt]").forEach((cardEl) => {
      cardEl.onclick = (e) => {
        if (e.target.closest("button, details, summary, .more-popover, a, input, textarea")) return;
        const sel = window.getSelection?.()?.toString?.() || "";
        if (sel.trim()) return;
        const item = state.prompts.find((x) => x.id === cardEl.dataset.cardEditPrompt);
        if (item) openPromptDialog(item);
      };
    });

    container.querySelectorAll("[data-use-prompt]").forEach((el) => {
      el.onclick = async (e) => {
        e.stopPropagation();
        const item = state.prompts.find((x) => x.id === el.dataset.usePrompt);
        if (!item) return;
        if (extractVariables(item.content).length > 0) return openVarDialog(item);
        api("/api/cooperation/prompts/" + encodeURIComponent(item.id) + "/use", { method: "POST" }).catch(() => {});
        if (e.metaKey || e.ctrlKey) {
          await pushTextToQueue(item.content, item.title);
          return;
        }
        const qIn = document.getElementById("queueInput");
        if (qIn) {
          qIn.value = qIn.value.trim() ? qIn.value.trim() + "\\n\\n" + item.content : item.content;
        }
        document.querySelector('.tab-btn[data-tab="queue"]')?.click();
        qIn?.focus();
        toast("已填入队列（↵ 发送）");
      };
    });

    container.querySelectorAll("[data-copy]").forEach((el) => {
      el.onclick = async () => {
        const item = state.prompts.find((x) => x.id === el.dataset.copy);
        if (!item) return;
        if (extractVariables(item.content).length > 0) return openVarDialog(item);
        await copyText(item.content);
        toast("已复制：" + item.title);
        api("/api/cooperation/prompts/" + encodeURIComponent(item.id) + "/use", { method: "POST" }).catch(() => {});
      };
    });
    container.querySelectorAll("[data-queue-prompt]").forEach((el) => {
      el.onclick = async () => {
        const item = state.prompts.find((x) => x.id === el.dataset.queuePrompt);
        if (!item) return;
        if (extractVariables(item.content).length > 0) return openVarDialog(item);
        await pushTextToQueue(item.content, item.title);
        api("/api/cooperation/prompts/" + encodeURIComponent(item.id) + "/use", { method: "POST" }).catch(() => {});
      };
    });
    container.querySelectorAll("[data-clip-prompt]").forEach((el) => {
      el.onclick = async () => {
        const item = state.prompts.find((x) => x.id === el.dataset.clipPrompt);
        if (!item) return;
        try {
          const clipRes = await api("/api/cooperation/clipboard");
          const clipText = String(clipRes.text || "").trim();
          if (!clipText) return toast("当前剪贴板为空，请先复制代码或报错内容");
          const vars = extractVariables(item.content);
          let composed = "";
          if (vars.length > 0) {
            const hist = loadVarHistory();
            const vals = {};
            vars.forEach((v, idx) => {
              vals[v.name] = idx === 0 ? clipText : (hist[v.name] || v.defaultValue || "");
            });
            composed = interpolateTemplate(item.content, vals);
          } else {
            composed = item.content.trim() + "\\n\\n" + clipText;
          }
          await pushTextToQueue(composed, item.title + "（含剪贴板）");
          api("/api/cooperation/prompts/" + encodeURIComponent(item.id) + "/use", { method: "POST" }).catch(() => {});
        } catch (err) {
          toast("附带剪贴板入队失败：" + err.message);
        }
      };
    });
    container.querySelectorAll("[data-pin-prompt]").forEach((el) => {
      el.onclick = async () => {
        const item = state.prompts.find((x) => x.id === el.dataset.pinPrompt);
        if (!item) return;
        await api("/api/cooperation/prompts/" + encodeURIComponent(item.id) + "/pin", {
          method: "POST",
          body: JSON.stringify({ is_pinned: !item.is_pinned }),
        });
        toast(item.is_pinned ? "已取消置顶" : "已置顶：" + item.title);
        loadState();
      };
    });
    container.querySelectorAll("[data-edit-prompt]").forEach((el) => {
      el.onclick = () => openPromptDialog(state.prompts.find((x) => x.id === el.dataset.editPrompt));
    });
    container.querySelectorAll("[data-del-prompt]").forEach((el) => {
      el.onclick = async () => {
        if (!confirm("确定删除这条提示词吗？")) return;
        await api("/api/cooperation/prompts/" + encodeURIComponent(el.dataset.delPrompt), { method: "DELETE" });
        toast("已删除");
        loadState();
      };
    });
  }

  function openPromptDialog(item) {
    document.getElementById("promptDialogTitle").textContent = item ? "编辑提示词" : "新建提示词";
    document.getElementById("pfId").value = item?.id || "";
    document.getElementById("pfTitle").value = item?.title || "";
    document.getElementById("pfCategory").value = item?.category || "通用";
    document.getElementById("pfTags").value = (item?.tags || []).join(", ");
    document.getElementById("pfContent").value = item?.content || "";
    document.getElementById("promptDialog").showModal();
  }

  document.getElementById("btnNewPrompt").onclick = () => openPromptDialog(null);
  document.getElementById("promptSearch").oninput = renderPrompts;
  document.getElementById("promptForm").onsubmit = async (e) => {
    e.preventDefault();
    await api("/api/cooperation/prompts", {
      method: "POST",
      body: JSON.stringify({
        id: document.getElementById("pfId").value || undefined,
        title: document.getElementById("pfTitle").value,
        category: document.getElementById("pfCategory").value || "通用",
        tags: document.getElementById("pfTags").value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        content: document.getElementById("pfContent").value,
      }),
    });
    document.getElementById("promptDialog").close();
    toast("提示词已保存");
    loadState();
  };

  // ===== FOLDER TREE + RENAME/MOVE + DRAG & DROP =====
  function getFolderDescendantIds(folderId) {
    const result = new Set([folderId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const f of state.folders) {
        if (f.parent_id && result.has(f.parent_id) && !result.has(f.id)) {
          result.add(f.id);
          changed = true;
        }
      }
    }
    return result;
  }

  function buildOrderedFolderTree() {
    const byParent = new Map();
    const idSet = new Set(state.folders.map((f) => f.id));
    for (const f of state.folders) {
      const pid = f.parent_id && idSet.has(f.parent_id) ? f.parent_id : "__root__";
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(f);
    }
    const ordered = [];
    const walk = (pid, depth) => {
      for (const f of byParent.get(pid) || []) {
        ordered.push({ ...f, depth });
        walk(f.id, depth + 1);
      }
    };
    walk("__root__", 0);
    return ordered;
  }

  function renderFolderTree() {
    const ordered = buildOrderedFolderTree();
    const batchSel = document.getElementById("convBatchMoveSelect");
    if (batchSel) {
      batchSel.innerHTML =
        '<option value="__unfiled__">移至：未归类</option>' +
        ordered.map((f) => '<option value="' + esc(f.id) + '">移至：' + "　".repeat(f.depth) + esc(f.name) + '</option>').join("");
    }
    const guideBtn = document.getElementById("btnCopyArchiveGuide");
    if (guideBtn) guideBtn.onclick = copyArchiveGuide;
  }

  function openFolderDialog(folder, defaultParentId = "") {
    document.getElementById("folderDialogTitle").textContent = folder ? "编辑 / 重命名文件夹" : (defaultParentId ? "新建子文件夹" : "新建文件夹");
    document.getElementById("ffId").value = folder?.id || "";
    document.getElementById("ffName").value = folder?.name || "";
    const sel = document.getElementById("ffParent");
    const blocked = folder ? getFolderDescendantIds(folder.id) : new Set();
    const ordered = buildOrderedFolderTree();
    sel.innerHTML = '<option value="">（无 — 作为顶级文件夹）</option>' +
      ordered
        .filter((f) => !blocked.has(f.id))
        .map((f) => '<option value="' + esc(f.id) + '">' + "　".repeat(f.depth) + esc(f.name) + '</option>')
        .join("");
    sel.value = folder?.parent_id || defaultParentId || "";
    const wsEl = document.getElementById("ffWorkspacePath");
    const vcEl = document.getElementById("ffVerifyCmd");
    const prEl = document.getElementById("ffProjectRules");
    const ahEl = document.getElementById("ffAutoHandoff");
    if (wsEl) wsEl.value = folder?.workspace_path || "";
    if (vcEl) vcEl.value = folder?.verify_cmd || "";
    if (prEl) prEl.value = folder?.project_rules || "";
    if (ahEl) ahEl.checked = folder ? folder.auto_inject_handoff !== false : true;
    document.getElementById("folderDialog").showModal();
  }

  function updateFolderDatalist() {
    document.getElementById("folderDatalist").innerHTML = state.folders.map((f) => '<option value="' + esc(f.name) + '"></option>').join("");
  }

  document.getElementById("btnNewFolder").onclick = () => openFolderDialog(null, "");
  document.getElementById("folderForm").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api("/api/cooperation/folders", {
        method: "POST",
        body: JSON.stringify({
          id: document.getElementById("ffId").value || undefined,
          name: document.getElementById("ffName").value.trim(),
          parent_id: document.getElementById("ffParent").value || null,
          workspace_path: document.getElementById("ffWorkspacePath")?.value?.trim() || "",
          verify_cmd: document.getElementById("ffVerifyCmd")?.value?.trim() || "",
          project_rules: document.getElementById("ffProjectRules")?.value || "",
          auto_inject_handoff: document.getElementById("ffAutoHandoff")?.checked !== false,
        }),
      });
      document.getElementById("folderDialog").close();
      toast("文件夹已保存");
      loadState();
    } catch (err) {
      toast("保存失败：" + err.message);
    }
  };

  // ===== CONVERSATIONS + FTS5 SEARCH + FINDER OPEN =====
  function formatSnippetHtml(raw) {
    return esc(raw || "").replace(/\\[\\[([\\s\\S]*?)\\]\\]/g, "<mark>$1</mark>");
  }

  async function triggerConvSearch() {
    const q = document.getElementById("convSearch").value.trim();
    const useFts = document.getElementById("convFtsToggle").checked;
    if (useFts && q) {
      try {
        const res = await api("/api/cooperation/search?q=" + encodeURIComponent(q));
        ftsResults = res.results || [];
      } catch {
        ftsResults = [];
      }
    } else {
      ftsResults = null;
    }
    renderConversations();
  }

  document.getElementById("convSearch").oninput = () => {
    clearTimeout(window._ftsTimer);
    window._ftsTimer = setTimeout(triggerConvSearch, 220);
  };
  document.getElementById("convFtsToggle").onchange = triggerConvSearch;

  const convSortEl = document.getElementById("convSort");
  if (convSortEl) {
    convSortEl.onchange = () => {
      convSort = convSortEl.value || "recent";
      renderConversations();
    };
  }

  function updateConvBatchBar() {
    const bar = document.getElementById("convBatchBar");
    const countEl = document.getElementById("convBatchCount");
    const toggleBtn = document.getElementById("btnToggleConvSelect");
    if (bar) bar.classList.toggle("show", convSelectMode);
    if (countEl) countEl.textContent = "已选 " + selectedConvIds.size + " 项";
    if (toggleBtn) toggleBtn.classList.toggle("primary", convSelectMode);
  }

  const toggleSelectBtn = document.getElementById("btnToggleConvSelect");
  if (toggleSelectBtn) {
    toggleSelectBtn.onclick = () => {
      convSelectMode = !convSelectMode;
      if (!convSelectMode) selectedConvIds.clear();
      updateConvBatchBar();
      renderConversations();
    };
  }
  const exitSelectBtn = document.getElementById("btnConvExitSelect");
  if (exitSelectBtn) {
    exitSelectBtn.onclick = () => {
      convSelectMode = false;
      selectedConvIds.clear();
      updateConvBatchBar();
      renderConversations();
    };
  }

  function getFilteredConversations() {
    const q = document.getElementById("convSearch").value.trim().toLowerCase();
    const allowedFolderIds = !activeFolder.startsWith("__") ? getFolderDescendantIds(activeFolder) : null;
    const source = ftsResults !== null ? ftsResults : state.conversations;
    const filtered = source.filter((c) => {
      if (activeFolder === "__starred__" && !c.is_starred) return false;
      if (activeFolder === "__unfiled__" && c.folder_id) return false;
      if (allowedFolderIds && !allowedFolderIds.has(c.folder_id)) return false;
      if (activeConvTag && !(c.tags || []).includes(activeConvTag)) return false;
      if (ftsResults !== null || !q) return true;
      return (c.title + " " + c.gemini_conv_id + " " + c.folder_name + " " + (c.tags || []).join(" ") + " " + c.summary).toLowerCase().includes(q);
    });
    const list = [...filtered];
    const getConvTimeMs = (c) => {
      const raw = c?.last_reply_at || c?.updated_at || c?.created_at || "";
      const t = raw ? Date.parse(raw) : NaN;
      return Number.isFinite(t) ? t : 0;
    };
    if (convSort === "starred") {
      list.sort((a, b) => Number(Boolean(b.is_starred)) - Number(Boolean(a.is_starred)) || (getConvTimeMs(b) - getConvTimeMs(a)));
    } else if (convSort === "title") {
      list.sort((a, b) => String(a.title || "").localeCompare(String(b.title || ""), "zh-CN"));
    } else {
      list.sort((a, b) => getConvTimeMs(b) - getConvTimeMs(a));
    }
    return list;
  }

  const selectAllBtn = document.getElementById("btnConvSelectAll");
  if (selectAllBtn) {
    selectAllBtn.onclick = () => {
      const current = getFilteredConversations();
      const allSelected = current.length > 0 && current.every((c) => selectedConvIds.has(c.id));
      if (allSelected) {
        current.forEach((c) => selectedConvIds.delete(c.id));
      } else {
        current.forEach((c) => selectedConvIds.add(c.id));
      }
      updateConvBatchBar();
      renderConversations();
    };
  }

  async function runConvBatch(payload, successMsg) {
    const ids = [...selectedConvIds];
    if (!ids.length) return toast("请先勾选要操作的会话");
    try {
      const res = await api("/api/cooperation/conversations/batch", {
        method: "POST",
        body: JSON.stringify({ ids, ...payload }),
      });
      toast(successMsg(res));
      selectedConvIds.clear();
      updateConvBatchBar();
      loadState();
    } catch (err) {
      toast("批量操作失败：" + err.message);
    }
  }

  const batchMoveBtn = document.getElementById("btnConvBatchMove");
  if (batchMoveBtn) {
    batchMoveBtn.onclick = () => {
      const folderId = document.getElementById("convBatchMoveSelect")?.value || "__unfiled__";
      runConvBatch({ action: "move", folder_id: folderId }, (r) => "已移动 " + r.updated + " 条会话");
    };
  }
  const batchTagBtn = document.getElementById("btnConvBatchTag");
  if (batchTagBtn) {
    batchTagBtn.onclick = () => {
      const raw = prompt("输入要批量添加的标签（多个用逗号分隔）：");
      if (!raw || !raw.trim()) return;
      const tags = raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      if (!tags.length) return;
      runConvBatch({ action: "add_tags", tags }, (r) => "已为 " + r.updated + " 条会话添加标签");
    };
  }
  const batchStarBtn = document.getElementById("btnConvBatchStar");
  if (batchStarBtn) {
    batchStarBtn.onclick = () => {
      runConvBatch({ action: "star" }, (r) => "已星标 " + r.updated + " 条会话");
    };
  }
  const batchDelBtn = document.getElementById("btnConvBatchDelete");
  if (batchDelBtn) {
    batchDelBtn.onclick = () => {
      const count = selectedConvIds.size;
      if (!count) return toast("请先勾选要删除的会话");
      if (!confirm("确定移除选中的 " + count + " 条本地会话记录？不会影响 Gemini 里的原对话。")) return;
      runConvBatch({ action: "delete" }, (r) => "已移除 " + r.updated + " 条会话记录");
    };
  }

  function renderConvTagPills() {
    const tagPillsEl = document.getElementById("convTagPills");
    if (!tagPillsEl) return;
    if (!activeConvTag) {
      tagPillsEl.style.display = "none";
      tagPillsEl.innerHTML = "";
      return;
    }
    tagPillsEl.style.display = "flex";
    tagPillsEl.innerHTML =
      '<span class="pill active" data-conv-tag="" title="点击清除标签筛选">标签：#' + esc(activeConvTag) + ' ×</span>';
    tagPillsEl.querySelectorAll("[data-conv-tag]").forEach((el) => {
      el.onclick = () => {
        activeConvTag = "";
        renderConvTagPills();
        renderConversations();
      };
    });
  }

  function formatConvActivityTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    const pad = (n) => String(n).padStart(2, "0");
    const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((todayStart - dayStart) / 86400000);
    if (diffDays === 0) return "今天 " + hm;
    if (diffDays === 1) return "昨天 " + hm;
    if (d.getFullYear() === now.getFullYear()) return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + hm;
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function renderSingleConvRow(c) {
    const isSelected = convSelectMode && selectedConvIds.has(c.id);
    const visibleTags = (c.tags || []).slice(0, 3);
    const extraTagCount = Math.max(0, (c.tags || []).length - visibleTags.length);
    const activityIso = c.last_reply_at || c.updated_at || c.created_at || "";
    const dateStr = formatConvActivityTime(activityIso);
    const isLiveOpen = Boolean(c.session_key && openGeminiSessions.has(c.session_key));
    return \`
      <div class="card conv-row-card \${isSelected ? "selected" : ""}" draggable="\${convSelectMode ? "false" : "true"}" data-drag-conv="\${esc(c.id)}">
        <div class="card-head">
          <div style="display:flex;align-items:center;gap:7px;min-width:0;flex:1;">
            \${convSelectMode ? '<input type="checkbox" class="conv-check" data-select-conv="' + esc(c.id) + '" ' + (isSelected ? "checked" : "") + ' aria-label="选择会话" />' : ''}
            \${isLiveOpen ? '<span class="sess-marker live" title="Gemini.app 中已打开"></span>' : ''}
            <div class="card-title">\${esc(c.title)}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            \${c.gemini_conv_id ? '<span class="tag-quiet" title="已绑定真实 Gemini 会话 ID：' + esc(c.gemini_conv_id) + '">ID</span>' : ''}
            <button class="star-btn \${c.is_starred ? "active" : ""}" type="button" data-star-conv="\${esc(c.id)}" aria-label="\${c.is_starred ? "取消星标" : "设为星标"}" title="\${c.is_starred ? "取消星标" : "设为星标"}">\${c.is_starred ? ICON_STAR_ON : ICON_STAR_OFF}</button>
          </div>
        </div>
        \${c.match_snippet ? '<div class="snippet-box">' + formatSnippetHtml(c.match_snippet) + '</div>' : ''}
        <div class="card-meta">
          \${visibleTags.map((t) => '<button type="button" class="tag-quiet tag-clickable' + (activeConvTag === t ? ' active' : '') + '" data-filter-tag="' + esc(t) + '" title="点击按标签筛选">#' + esc(t) + '</button>').join('')}
          \${extraTagCount > 0 ? '<span class="tag-quiet">+' + extraTagCount + '</span>' : ''}
          \${dateStr ? '<span>' + esc(dateStr) + '</span>' : ''}
        </div>
        <div class="card-footer">
          <div class="card-primary-actions">
            <button class="btn xs primary" type="button" data-queue-conv="\${esc(c.id)}" title="在队列中选中此会话发送消息">发到此会话</button>
            <button class="btn xs" type="button" data-open-conv="\${esc(c.id)}" data-mode="native" title="在 Gemini.app 中切换到此会话">打开</button>
          </div>
          <details class="more-menu">
            <summary class="more-btn" aria-label="更多操作" title="更多操作">\${MORE_SVG}</summary>
            <div class="more-popover">
              \${c.gemini_conv_id ? '<button class="more-item" type="button" data-open-conv="' + esc(c.id) + '" data-mode="web">在网页中打开</button>' : ''}
              \${c.export_path ? '<button class="more-item" type="button" data-open-file="' + esc(c.id) + '" data-reveal="0">打开本地 MD</button>' : ''}
              \${c.export_path ? '<button class="more-item" type="button" data-open-file="' + esc(c.id) + '" data-reveal="1">在 Finder 中显示</button>' : ''}
              <button class="more-item" type="button" data-edit-conv="\${esc(c.id)}">编辑信息</button>
              <div class="more-sep"></div>
              <button class="more-item danger" type="button" data-del-conv="\${esc(c.id)}">仅删除本地记录</button>
              <button class="more-item danger" type="button" data-del-conv-remote="\${esc(c.id)}">同时删除远程会话</button>
            </div>
          </details>
        </div>
      </div>
    \`;
  }

  const CONV_FOLD_KEY = "gemini_cooperation_conv_folds_v2";
  function readConvFoldMap() {
    try { return JSON.parse(localStorage.getItem(CONV_FOLD_KEY) || "{}") || {}; } catch { return {}; }
  }
  function getConvFoldOpen(foldKey, defaultOpen = false) {
    const m = readConvFoldMap();
    return Object.prototype.hasOwnProperty.call(m, foldKey) ? Boolean(m[foldKey]) : Boolean(defaultOpen);
  }
  function setConvFoldOpen(foldKey, isOpen) {
    try {
      const m = readConvFoldMap();
      m[foldKey] = Boolean(isOpen);
      localStorage.setItem(CONV_FOLD_KEY, JSON.stringify(m));
    } catch {}
  }
  function updateToggleAllConvFoldsLabel() {
    const btn = document.getElementById("btnToggleAllConvFolds");
    if (!btn) return;
    const folds = Array.from(document.querySelectorAll("#convList details[data-conv-fold]"));
    if (!folds.length) {
      btn.textContent = "全部折叠";
      btn.disabled = true;
      return;
    }
    btn.disabled = false;
    const anyOpen = folds.some((d) => d.open);
    btn.textContent = anyOpen ? "全部折叠" : "全部展开";
  }

  function renderConversations() {
    renderConvTagPills();
    updateConvBatchBar();
    activeFolder = "__all__";
    const list = getFilteredConversations();
    const container = document.getElementById("convList");
    const isFiltering = Boolean(document.getElementById("convSearch")?.value?.trim() || activeConvTag);

    const orderedFolders = buildOrderedFolderTree();
    const groups = [];

    const starredList = list.filter((c) => c.is_starred);
    if (starredList.length) {
      groups.push({
        key: "__starred__",
        title: "星标置顶",
        icon: ICON_STAR_ON,
        dropFolder: "",
        folder: null,
        items: starredList,
      });
    }

    for (const f of orderedFolders) {
      const fItems = list.filter((c) => c.folder_id === f.id);
      if (isFiltering && !fItems.length) continue;
      groups.push({
        key: f.id,
        title: ("　".repeat(Math.min(f.depth, 3))) + f.name,
        icon: f.depth > 0 ? ICON_BRANCH : ICON_FOLDER,
        dropFolder: f.id,
        folder: f,
        items: fItems,
      });
    }

    const unfiledList = list.filter((c) => !c.folder_id);
    if (unfiledList.length || (!isFiltering && !groups.length)) {
      groups.push({
        key: "__unfiled__",
        title: "未归类",
        icon: "",
        dropFolder: "__unfiled__",
        folder: null,
        items: unfiledList,
        defaultOpen: false,
      });
    }

    if (!list.length && !orderedFolders.length) {
      container.innerHTML = '<div class="empty">暂无会话 · 点击上方「同步会话」从 Gemini.app 自动拉取</div>';
      return;
    }

    container.innerHTML = groups.map((g) => {
      const folderActions = g.folder
        ? \`<span class="conv-group-actions">
             \${g.folder.workspace_path ? '<button class="btn xs ok" type="button" data-activate-folder="' + esc(g.folder.id) + '" title="切换工作区并注入项目上下文">项目</button>' : ''}
             <button class="btn xs" type="button" data-add-sub="\${esc(g.folder.id)}" title="新建子目录">+</button>
             <button class="btn xs" type="button" data-edit-folder="\${esc(g.folder.id)}" title="编辑目录">改名</button>
             <button class="btn xs" type="button" data-export-folder="\${esc(g.folder.id)}" title="导出本目录合集">导出</button>
             <button class="btn xs danger" type="button" data-del-folder="\${esc(g.folder.id)}" title="删除目录">删</button>
           </span>\`
        : "";
      const rowsHtml = g.items.length
        ? g.items.map(renderSingleConvRow).join("")
        : '<div class="conv-group-empty">拖入会话归类到此目录</div>';
      const isOpen = isFiltering ? true : getConvFoldOpen(g.key, g.defaultOpen === true);
      const openAttr = isOpen ? "open" : "";
      return \`
        <details class="conv-folder-group" data-conv-fold="\${esc(g.key)}" \${openAttr} \${g.dropFolder ? 'data-drop-folder="' + esc(g.dropFolder) + '"' : ""}>
          <summary class="conv-folder-summary">
            <span class="conv-folder-label">\${g.icon}<span>\${esc(g.title)}</span><span class="count-badge">\${g.items.length}</span></span>
            \${folderActions}
          </summary>
          <div class="conv-folder-items grid">\${rowsHtml}</div>
        </details>
      \`;
    }).join("");

    container.querySelectorAll("details[data-conv-fold]").forEach((det) => {
      det.addEventListener("toggle", () => {
        if (!isFiltering) setConvFoldOpen(det.dataset.convFold, det.open);
        updateToggleAllConvFoldsLabel();
      });
    });
    updateToggleAllConvFoldsLabel();

    container.querySelectorAll("[data-filter-tag]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const t = btn.dataset.filterTag;
        activeConvTag = activeConvTag === t ? "" : t;
        renderConvTagPills();
        renderConversations();
      };
    });

    container.querySelectorAll("[data-queue-conv]").forEach((btn) => {
      btn.onclick = () => {
        const c = state.conversations.find((x) => x.id === btn.dataset.queueConv);
        if (!c) return;
        selectQueueTargetConversation(c);
        const qTab = document.querySelector('.tab-btn[data-tab="queue"]');
        if (qTab) qTab.click();
        document.getElementById("queueInput")?.focus();
        toast("已定位目标会话：「" + c.title + "」");
      };
    });

    container.querySelectorAll("[data-activate-folder]").forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        window.__COOPERATION_HUD__?.activateProjectFolder?.(btn.dataset.activateFolder);
      };
    });
    container.querySelectorAll("[data-add-sub]").forEach((btn) => {
      btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openFolderDialog(null, btn.dataset.addSub); };
    });
    container.querySelectorAll("[data-edit-folder]").forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const folder = state.folders.find((x) => x.id === btn.dataset.editFolder);
        if (folder) openFolderDialog(folder, folder.parent_id || "");
      };
    });
    container.querySelectorAll("[data-export-folder]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          const res = await api("/api/cooperation/folders/export-digest", {
            method: "POST",
            body: JSON.stringify({ folder_id: btn.dataset.exportFolder, include_subfolders: true }),
          });
          toast("已合并导出 " + (res.count ?? 0) + " 条会话");
        } catch (err) {
          toast("导出失败：" + err.message);
        }
      };
    });
    container.querySelectorAll("[data-del-folder]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const folder = state.folders.find((x) => x.id === btn.dataset.delFolder);
        if (!confirm("删除文件夹「" + (folder?.name || "") + "」？里面的会话将保留在未归类中。")) return;
        await api("/api/cooperation/folders/" + encodeURIComponent(btn.dataset.delFolder), { method: "DELETE" });
        toast("文件夹已删除");
        loadState();
      };
    });
    container.querySelectorAll("[data-drop-folder]").forEach((target) => {
      target.addEventListener("dragover", (e) => { e.preventDefault(); target.classList.add("drag-over"); });
      target.addEventListener("dragleave", () => target.classList.remove("drag-over"));
      target.addEventListener("drop", async (e) => {
        e.preventDefault();
        target.classList.remove("drag-over");
        const convId = e.dataTransfer.getData("text/plain");
        const targetFolderId = target.dataset.dropFolder;
        if (!convId || !targetFolderId) return;
        await api("/api/cooperation/conversations/" + encodeURIComponent(convId) + "/move", {
          method: "POST",
          body: JSON.stringify({ folder_id: targetFolderId === "__unfiled__" ? null : targetFolderId }),
        });
        toast("已移动到目标文件夹");
        loadState();
      });
    });

    container.querySelectorAll("[data-select-conv]").forEach((chk) => {
      chk.onchange = () => {
        if (chk.checked) selectedConvIds.add(chk.dataset.selectConv);
        else selectedConvIds.delete(chk.dataset.selectConv);
        updateConvBatchBar();
        chk.closest(".card")?.classList.toggle("selected", chk.checked);
      };
    });

    container.querySelectorAll("[data-drag-conv]").forEach((card) => {
      card.addEventListener("dragstart", (e) => {
        card.classList.add("dragging");
        e.dataTransfer.setData("text/plain", card.dataset.dragConv);
        e.dataTransfer.effectAllowed = "move";
      });
      card.addEventListener("dragend", () => card.classList.remove("dragging"));
    });
    const openConversationNative = async (c) => {
      if (!c) return;
      if (window.webkit?.messageHandlers?.switchGeminiConversation) {
        const res = await callNativeSwitchConversation({
          targetSessionKey: c.session_key || "",
          targetSessionTitle: c.title || "",
          targetConvId: c.gemini_conv_id || "",
        });
        if (res?.switched) {
          toast("已切换到「" + c.title + "」" + (res.elapsed_ms != null ? (" (" + res.elapsed_ms + "ms)") : ""));
        } else {
          toast(res?.hint || "未在 Gemini 侧边栏中找到该会话，请先显示 Gemini 窗口并点「同步会话」");
        }
        return;
      }
      toast("请在原生 Gemini 协作浮窗中点击以精准切换会话");
    };

    container.querySelectorAll(".conv-row-card").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (convSelectMode) return;
        // Note: card lives inside <details class="conv-folder-group">, so never exclude generic details here!
        if (e.target.closest("button, a, input, select, summary, .more-menu")) return;
        const c = state.conversations.find((x) => x.id === card.dataset.dragConv);
        if (c) openConversationNative(c);
      });
    });

    container.querySelectorAll("[data-open-conv]").forEach((el) => {
      el.onclick = async (e) => {
        e.stopPropagation();
        const c = state.conversations.find((x) => x.id === el.dataset.openConv);
        try {
          if (el.dataset.mode === "native") {
            await openConversationNative(c);
            return;
          }
          if (c?.gemini_conv_id) {
            await api("/api/cooperation/conversations/" + encodeURIComponent(el.dataset.openConv) + "/open", {
              method: "POST",
              body: JSON.stringify({ mode: el.dataset.mode }),
            });
            toast("已在浏览器中打开 Gemini 会话");
          } else {
            toast("该会话缺少云端 ID，无法在网页中打开");
          }
        } catch (err) {
          toast("打开失败：" + err.message);
        }
      };
    });
    container.querySelectorAll("[data-open-file]").forEach((el) => {
      el.onclick = async () => {
        try {
          await api("/api/cooperation/conversations/" + encodeURIComponent(el.dataset.openFile) + "/open", {
            method: "POST",
            body: JSON.stringify({ mode: "file", reveal: el.dataset.reveal === "1" }),
          });
          toast(el.dataset.reveal === "1" ? "已在 Finder 中定位" : "已调用系统默认应用打开");
        } catch (err) {
          toast("打开失败：" + err.message);
        }
      };
    });
    container.querySelectorAll("[data-star-conv]").forEach((el) => {
      el.onclick = async () => {
        const item = state.conversations.find((x) => x.id === el.dataset.starConv);
        if (!item) return;
        await api("/api/cooperation/conversations", {
          method: "POST",
          body: JSON.stringify({ id: item.id, is_starred: !item.is_starred }),
        });
        loadState();
      };
    });
    container.querySelectorAll("[data-edit-conv]").forEach((el) => {
      el.onclick = () => openConvDialog(state.conversations.find((x) => x.id === el.dataset.editConv));
    });
    container.querySelectorAll("[data-del-conv]").forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        const convId = el.dataset.delConv;
        const c = state.conversations.find((x) => x.id === convId);
        if (!c) return;
        // Instant optimistic removal from UI (<5ms) — never blocks!
        state.conversations = state.conversations.filter((x) => x.id !== convId);
        renderConversations();
        renderQueueTargetSelect();
        toast("已删除本地记录");
        api("/api/cooperation/conversations/" + encodeURIComponent(convId) + "?suppress=1", { method: "DELETE" })
          .catch((err) => { toast("删除失败：" + err.message); loadState(); });
      };
    });
    container.querySelectorAll("[data-del-conv-remote]").forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        const convId = el.dataset.delConvRemote;
        const c = state.conversations.find((x) => x.id === convId);
        if (!c) return;
        if (!confirm("确定要同时删除 Gemini.app 里的远程会话「" + c.title + "」与本地记录？远程删除后不可恢复。")) return;
        if (!window.webkit?.messageHandlers?.deleteGeminiConversation) {
          toast("请在原生 Gemini 协作浮窗中执行远程删除");
          return;
        }
        // Optimistically remove from UI immediately; commit local DB delete only after Gemini confirms removal, or roll back on error!
        state.conversations = state.conversations.filter((x) => x.id !== convId);
        renderConversations();
        renderQueueTargetSelect();
        toast("正在删除 Gemini 远程会话…");
        callNativeDeleteConversation({
          targetConvId: c.gemini_conv_id || "",
          targetSessionTitle: c.title || "",
          targetSessionKey: c.session_key || "",
        }).then(async (res) => {
          if (res?.deleted_remote) {
            await api("/api/cooperation/conversations/" + encodeURIComponent(convId) + "?suppress=1", { method: "DELETE" }).catch(() => {});
            toast("已同时删除 Gemini 远程会话与本地记录");
            loadState();
          } else {
            toast("Gemini 端删除失败：" + (res?.hint || "请重试") + "，已自动恢复本地条目");
            loadState();
          }
        }).catch(() => {
          toast("远程删除异常，已自动恢复本地条目");
          loadState();
        });
      };
    });
  }

  const toggleAllConvFoldsBtn = document.getElementById("btnToggleAllConvFolds");
  if (toggleAllConvFoldsBtn) {
    toggleAllConvFoldsBtn.onclick = () => {
      const folds = Array.from(document.querySelectorAll("#convList details[data-conv-fold]"));
      if (!folds.length) return;
      const shouldOpen = !folds.some((d) => d.open);
      const map = readConvFoldMap();
      folds.forEach((d) => {
        d.open = shouldOpen;
        if (d.dataset.convFold) map[d.dataset.convFold] = shouldOpen;
      });
      try { localStorage.setItem(CONV_FOLD_KEY, JSON.stringify(map)); } catch {}
      updateToggleAllConvFoldsLabel();
    };
  }

  const syncConvBtn = document.getElementById("btnSyncGeminiConvs");
  if (syncConvBtn) {
    syncConvBtn.onclick = async () => {
      syncConvBtn.disabled = true;
      try {
        const status = await getDispatchBusyState({ includeSidebar: true, fullScroll: true, forceSync: true });
        await loadState();
        const foundCnt = status?.sidebarConversations?.length || status?.sidebarTitles?.length || 0;
        if (status?.trusted === false) {
          toast("请先开启「辅助功能」权限，才能同步 Gemini.app 会话列表");
        } else if (!status?.hasActiveWindow) {
          toast("Gemini.app 窗口当前未显示，请先显示 Gemini 窗口并展开左侧边栏后再点同步");
        } else if (foundCnt > 0) {
          toast("同步完成：已拉取 " + foundCnt + " 条 Gemini 对话（全部绑定真实 ID）");
        } else {
          toast("未在侧边栏扫到对话，请确认 Gemini 左侧边栏已展开");
        }
      } finally {
        syncConvBtn.disabled = false;
      }
    };
  }

  function openConvDialog(item) {
    document.getElementById("convDialogTitle").textContent = item ? "编辑会话记录" : "记录会话";
    document.getElementById("cfId").value = item?.id || "";
    document.getElementById("cfTitle").value = item?.title || "";
    document.getElementById("cfGeminiId").value = item?.gemini_conv_id || "";
    document.getElementById("cfFolder").value = item?.folder_name || "";
    document.getElementById("cfTags").value = (item?.tags || []).join(", ");
    document.getElementById("cfSummary").value = item?.summary || "";
    document.getElementById("cfStarred").checked = Boolean(item?.is_starred);
    document.getElementById("convDialog").showModal();
  }

  document.getElementById("cfGeminiId").addEventListener("input", (e) => {
    const raw = e.target.value;
    const extracted = extractConvIdClient(raw);
    if (extracted && extracted !== raw.trim()) {
      e.target.value = extracted;
      toast("已自动提取会话 ID：" + extracted);
    }
  });

  document.getElementById("btnNewConv").onclick = () => openConvDialog(null);
  document.getElementById("convForm").onsubmit = async (e) => {
    e.preventDefault();
    await api("/api/cooperation/conversations", {
      method: "POST",
      body: JSON.stringify({
        id: document.getElementById("cfId").value || undefined,
        title: document.getElementById("cfTitle").value,
        gemini_conv_id: extractConvIdClient(document.getElementById("cfGeminiId").value),
        folder_name: document.getElementById("cfFolder").value.trim(),
        tags: document.getElementById("cfTags").value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        summary: document.getElementById("cfSummary").value,
        is_starred: document.getElementById("cfStarred").checked,
      }),
    });
    document.getElementById("convDialog").close();
    toast("会话记录已保存");
    loadState();
  };

  // ===== STREAMLINED GEMINI SEND + IMAGE PASTE + BUSY AUTO-QUEUE =====

  const QUEUE_STATUS_META = {
    in_progress: { label: "执行中", icon: "▶" },
    pending: { label: "排队中", icon: "" },
    done: { label: "已完成", icon: "✓" },
    sent: { label: "已发送", icon: "✓" },
    failed: { label: "失败", icon: "!" },
  };

  let pendingImageAttachments = []; // Array<{ name, base64, dataUrl }>
  const MAX_QUEUE_IMAGES = 10;

  function renderQueueImagesBar() {
    const bar = document.getElementById("queueImagePreviewBar");
    const hint = document.getElementById("queueImageCountHint");
    if (!bar) return;
    if (!pendingImageAttachments.length) {
      bar.style.display = "none";
      bar.innerHTML = "";
      if (hint) { hint.style.display = "none"; hint.textContent = ""; }
      return;
    }
    bar.style.display = "flex";
    bar.innerHTML = pendingImageAttachments.map((img, idx) => (
      '<div class="unified-img-tile" title="' + esc(img.name) + '">' +
        '<img src="' + img.dataUrl + '" alt="' + esc(img.name) + '" />' +
        '<button class="unified-img-rm" type="button" data-rm-img="' + idx + '" aria-label="移除此图">×</button>' +
      '</div>'
    )).join("");
    bar.querySelectorAll("[data-rm-img]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.rmImg);
        if (Number.isInteger(idx) && idx >= 0 && idx < pendingImageAttachments.length) {
          pendingImageAttachments.splice(idx, 1);
          renderQueueImagesBar();
        }
      };
    });
    if (hint) {
      hint.style.display = "inline";
      hint.textContent = "已附 " + pendingImageAttachments.length + " 张图";
    }
  }

  function clearQueueImages() {
    pendingImageAttachments = [];
    renderQueueImagesBar();
  }

  function appendQueueImageFile(file) {
    if (!file) return;
    if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) {
      toast("单条最多附带 " + MAX_QUEUE_IMAGES + " 张图片");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const commaIdx = dataUrl.indexOf(",");
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
      if (!base64) return toast("图片读取失败");
      if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) return;
      pendingImageAttachments.push({
        name: file.name || ("image-" + (pendingImageAttachments.length + 1) + ".png"),
        base64,
        dataUrl,
      });
      renderQueueImagesBar();
    };
    reader.readAsDataURL(file);
  }

  function setQueueImageAttachment(file) {
    if (!file) {
      clearQueueImages();
      return;
    }
    appendQueueImageFile(file);
  }

  const btnAddQueueImagesEl = document.getElementById("btnAddQueueImages");
  const queueImageFileInputEl = document.getElementById("queueImageFileInput");
  if (btnAddQueueImagesEl && queueImageFileInputEl) {
    btnAddQueueImagesEl.onclick = () => queueImageFileInputEl.click();
    queueImageFileInputEl.onchange = () => {
      const files = Array.from(queueImageFileInputEl.files || []);
      for (const f of files) {
        if (String(f.type || "").startsWith("image/")) appendQueueImageFile(f);
      }
      queueImageFileInputEl.value = "";
    };
  }

  const queueInputEl = document.getElementById("queueInput");
  const unifiedComposerBoxEl = document.getElementById("unifiedComposerBox") || queueInputEl;
  queueInputEl.addEventListener("paste", (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const imgFiles = [];
    if (dt.items) {
      for (const it of dt.items) {
        if (it.kind === "file" && String(it.type || "").startsWith("image/")) {
          const blob = it.getAsFile();
          if (blob) imgFiles.push(blob);
        }
      }
    }
    if (!imgFiles.length && dt.files && dt.files.length) {
      for (const f of dt.files) {
        if (String(f.type || "").startsWith("image/")) imgFiles.push(f);
      }
    }
    if (imgFiles.length) {
      e.preventDefault();
      for (const f of imgFiles) appendQueueImageFile(f);
    }
  });
  const RECENT_MENTIONS_KEY = "cooperation_recent_mentions_v1";
  const BUILTIN_GEMINI_MENTIONS = [
    { name: "Google Drive", desc: "云端硬盘检索与文件", kind: "扩展" },
    { name: "Gmail", desc: "邮件查询与草稿", kind: "扩展" },
    { name: "Google Docs", desc: "文档读写", kind: "扩展" },
    { name: "YouTube", desc: "视频检索与总结", kind: "扩展" },
    { name: "Google Calendar", desc: "日程与提醒", kind: "扩展" },
    { name: "Google Maps", desc: "地点与路线", kind: "扩展" },
    { name: "Google Workspace", desc: "Workspace 套件", kind: "扩展" },
    { name: "Antigravity", desc: "本地 Agent 协作", kind: "扩展" },
  ];

  function loadRecentMentions() {
    try {
      const arr = JSON.parse(localStorage.getItem(RECENT_MENTIONS_KEY) || "[]");
      return Array.isArray(arr) ? arr.map((s) => String(s || "").trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  function rememberMention(name) {
    const clean = String(name || "").trim().replace(/^@+/, "");
    if (!clean || clean.length > 48) return;
    const prev = loadRecentMentions().filter((x) => x.toLowerCase() !== clean.toLowerCase());
    prev.unshift(clean);
    try {
      localStorage.setItem(RECENT_MENTIONS_KEY, JSON.stringify(prev.slice(0, 20)));
    } catch {}
  }

  const liveGeminiMentionsCache = new Map(); // queryLow -> { ts, items }
  let liveMentionFetchTimer = null;
  let liveMentionFetching = false;

  function callNativeFetchGeminiMentions(query = "") {
    if (!window.webkit?.messageHandlers?.fetchGeminiMentions) {
      return Promise.resolve({ ok: false, items: [] });
    }
    return new Promise((resolve) => {
      const reqId = "gm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      const timer = setTimeout(() => {
        nativeMentionsWaitersGlobal.delete(reqId);
        resolve({ ok: false, items: [] });
      }, 2500);
      nativeMentionsWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { ok: false, items: [] });
      });
      window.webkit.messageHandlers.fetchGeminiMentions.postMessage({ reqId, query: String(query || "") });
    });
  }

  async function refreshLiveGeminiMentions(query = "", force = false) {
    const qLow = String(query || "").trim().toLowerCase();
    const cached = liveGeminiMentionsCache.get(qLow);
    if (!force && cached && Date.now() - cached.ts < 45000 && cached.items.length > 0) {
      return cached.items;
    }
    if (liveMentionFetching) return cached?.items || [];
    liveMentionFetching = true;
    try {
      const res = await callNativeFetchGeminiMentions(query);
      const items = Array.isArray(res?.items) ? res.items : [];
      if (items.length > 0) {
        liveGeminiMentionsCache.set(qLow, { ts: Date.now(), items });
        if (composerCmdState.open && composerCmdState.trigger === "@") {
          updateComposerCmdAutocomplete(true);
        }
      }
      return items;
    } finally {
      liveMentionFetching = false;
    }
  }

  function getAllKnownMentions(query = "") {
    const out = [];
    const seen = new Set();
    const push = (name, desc, kind) => {
      const clean = String(name || "").trim().replace(/^@+/, "");
      if (!clean) return;
      const k = clean.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ name: clean, desc: desc || "", kind: kind || "Gemini" });
    };
    const qLow = String(query || "").trim().toLowerCase();
    // 1. Exact live items mirrored from Gemini.app's real @ popover (query-specific first, then base @ list)
    const exactLive = liveGeminiMentionsCache.get(qLow)?.items || [];
    for (const it of exactLive) push(it.name, it.desc, it.kind || "Gemini");
    const baseLive = liveGeminiMentionsCache.get("")?.items || [];
    for (const it of baseLive) push(it.name, it.desc, it.kind || "Gemini");
    // 2. Local custom MCP name & user's recent @ mentions
    const mcpName = document.getElementById("mcpServerNameBadge")?.textContent?.trim();
    if (mcpName) push(mcpName, "本机 MCP 服务", "MCP");
    for (const r of loadRecentMentions()) push(r, "最近使用", "常用");
    // 3. Fallback built-ins only if Gemini.app hasn't returned a live list yet
    if (!exactLive.length && !baseLive.length) {
      for (const b of BUILTIN_GEMINI_MENTIONS) push(b.name, b.desc, b.kind);
    }
    return out;
  }

  // Silently prefetch Gemini.app's live @ popover list once after launch (zero focus steal)
  setTimeout(() => { refreshLiveGeminiMentions("", false).catch(() => {}); }, 2200);

  function detectLeadingMention(text) {
    const s = String(text || "").trimStart();
    if (!s.startsWith("@")) return "";
    // First match longest known multi-word or single-word mention (e.g. "@Ry Mac ", "@Google Drive ")
    const known = getAllKnownMentions().sort((a, b) => b.name.length - a.name.length);
    for (const m of known) {
      const prefix = "@" + m.name;
      if (s.toLowerCase().startsWith(prefix.toLowerCase())) {
        const nextCh = s.charAt(prefix.length);
        if (!nextCh || /\\s/.test(nextCh)) {
          return s.slice(1, 1 + m.name.length);
        }
      }
    }
    // Fallback: single-token @mention followed by whitespace (e.g. "@mac-mcp-server 帮我...")
    const match = s.match(/^@([^\\s@]{1,36})(?=\\s)/);
    return match ? match[1] : "";
  }

  const composerCmdPopEl = document.getElementById("composerCmdPopover");
  let composerCmdState = { open: false, trigger: "", startIdx: -1, endIdx: -1, items: [], activeIdx: 0 };

  function closeComposerCmdPopover() {
    composerCmdState = { open: false, trigger: "", startIdx: -1, endIdx: -1, items: [], activeIdx: 0 };
    if (composerCmdPopEl) {
      composerCmdPopEl.classList.remove("open");
      composerCmdPopEl.innerHTML = "";
    }
  }

  function applyComposerCmdItem(item) {
    if (!item || !queueInputEl) return;
    const val = queueInputEl.value || "";
    const before = val.slice(0, composerCmdState.startIdx);
    const after = val.slice(composerCmdState.endIdx);
    closeComposerCmdPopover();

    if (item.action === "new_chat") {
      queueInputEl.value = (before + after).trimStart();
      selectedQueueTarget = { mode: "new", session_key: "", session_title: "新会话", gemini_conv_id: "" };
      renderQueueTargetSelect(true);
      toast("已切换到：新建独立 Gemini 会话");
      queueInputEl.focus();
      return;
    }
    if (item.action === "clear_input") {
      queueInputEl.value = "";
      clearQueueImages();
      queueInputEl.focus();
      return;
    }
    if (item.action === "prompt") {
      const p = item.prompt;
      const vars = typeof extractTemplateVars === "function" ? extractTemplateVars(p.content || "") : [];
      queueInputEl.value = before + after;
      if (vars.length && typeof openVarDialog === "function") {
        openVarDialog(p);
      } else {
        const inserted = String(p.content || "");
        queueInputEl.value = before + inserted + after;
        const pos = before.length + inserted.length;
        queueInputEl.setSelectionRange(pos, pos);
        queueInputEl.focus();
      }
      return;
    }
    if (item.action === "mention") {
      rememberMention(item.name);
      const inserted = "@" + item.name + " ";
      queueInputEl.value = before + inserted + after.replace(/^\\s+/, "");
      const pos = before.length + inserted.length;
      queueInputEl.setSelectionRange(pos, pos);
      queueInputEl.focus();
    }
  }

  function renderComposerCmdPopover() {
    if (!composerCmdPopEl) return;
    const { open, trigger, items, activeIdx } = composerCmdState;
    if (!open || !items.length) {
      closeComposerCmdPopover();
      return;
    }
    const headTitle = trigger === "@" ? "@ 提及 MCP / Gemini 扩展（发送时自动联动绑定）" : "/ 提示词模板与快捷指令";
    composerCmdPopEl.innerHTML =
      '<div class="composer-cmd-head"><span>' + esc(headTitle) + '</span><span>↑↓ 选择 · ↵/Tab 填入 · Esc 关闭</span></div>' +
      items.map((it, idx) =>
        '<div class="composer-cmd-item' + (idx === activeIdx ? " active" : "") + '" data-cmd-idx="' + idx + '" role="option">' +
          '<div class="composer-cmd-item-main">' +
            '<strong>' + esc(it.label) + '</strong>' +
            (it.desc ? '<span class="composer-cmd-item-sub">' + esc(it.desc) + '</span>' : '') +
          '</div>' +
          '<span class="composer-cmd-tag">' + esc(it.kind || "") + '</span>' +
        '</div>'
      ).join("");
    composerCmdPopEl.classList.add("open");
    composerCmdPopEl.querySelectorAll(".composer-cmd-item").forEach((el) => {
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const idx = Number(el.getAttribute("data-cmd-idx"));
        if (composerCmdState.items[idx]) applyComposerCmdItem(composerCmdState.items[idx]);
      });
    });
    const activeEl = composerCmdPopEl.querySelector(".composer-cmd-item.active");
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }

  function updateComposerCmdAutocomplete(skipLiveFetch = false) {
    if (!queueInputEl || !composerCmdPopEl) return;
    const cursor = queueInputEl.selectionStart ?? (queueInputEl.value || "").length;
    const beforeCursor = (queueInputEl.value || "").slice(0, cursor);
    // Match @query or /query at start of text or after whitespace
    const m = beforeCursor.match(/(?:^|\\s)([@\\/])([^\\n@\\/]{0,36})$/);
    if (!m) {
      if (composerCmdState.open) closeComposerCmdPopover();
      return;
    }
    const trigger = m[1];
    const query = (m[2] || "").trim();
    const qLow = query.toLowerCase();
    const startIdx = beforeCursor.length - m[0].length + (m[0].startsWith(trigger) ? 0 : 1);
    const items = [];

    if (trigger === "@") {
      // Trigger live mirror fetch from Gemini.app's real @ popover (debounced) so user sees exact Gemini options
      if (!skipLiveFetch && window.webkit?.messageHandlers?.fetchGeminiMentions) {
        const cachedEntry = liveGeminiMentionsCache.get(qLow);
        if (!cachedEntry || Date.now() - cachedEntry.ts >= 45000) {
          if (liveMentionFetchTimer) clearTimeout(liveMentionFetchTimer);
          liveMentionFetchTimer = setTimeout(() => {
            refreshLiveGeminiMentions(query, false).catch(() => {});
          }, query ? 180 : 40);
        }
      }
      const allMentions = getAllKnownMentions(query);
      const filtered = allMentions.filter((x) => !qLow || x.name.toLowerCase().includes(qLow) || x.desc.toLowerCase().includes(qLow) || x.kind.toLowerCase().includes(qLow));
      for (const x of filtered.slice(0, 16)) {
        items.push({ action: "mention", name: x.name, label: "@" + x.name, desc: x.desc, kind: x.kind });
      }
      if (query && !query.includes("  ") && !filtered.some((x) => x.name.toLowerCase() === qLow)) {
        items.push({ action: "mention", name: query, label: "+ 使用并记住 @" + query, desc: "自定义 MCP / 扩展名称", kind: "自定义" });
      }
    } else if (trigger === "/") {
      const builtins = [
        { action: "new_chat", label: "/new", desc: "新建独立 Gemini 会话", kind: "指令" },
        { action: "clear_input", label: "/clear", desc: "清空当前输入框与附件", kind: "指令" },
      ];
      for (const b of builtins) {
        if (!qLow || b.label.includes(qLow) || b.desc.toLowerCase().includes(qLow)) items.push(b);
      }
      const prompts = (state.prompts || []).filter((p) => {
        if (!qLow) return true;
        const hay = ((p.title || "") + " " + (p.category || "") + " " + (p.tags || []).join(" ")).toLowerCase();
        return hay.includes(qLow);
      });
      for (const p of prompts.slice(0, 14)) {
        items.push({
          action: "prompt",
          prompt: p,
          label: "/" + (p.title || "未命名模板"),
          desc: p.category || "",
          kind: "模板",
        });
      }
    }

    if (!items.length) {
      closeComposerCmdPopover();
      return;
    }
    composerCmdState = {
      open: true,
      trigger,
      startIdx,
      endIdx: cursor,
      items,
      activeIdx: Math.min(composerCmdState.activeIdx || 0, items.length - 1),
    };
    renderComposerCmdPopover();
  }

  let _composerInputRaf = 0;
  queueInputEl.addEventListener("input", (e) => {
    // Never block Chinese/Japanese IME composition keystrokes
    if (e && e.isComposing) return;
    // Ultra-fast path: when popover is closed and text has neither / nor @, skip autocomplete completely
    const val = queueInputEl.value || "";
    if (!composerCmdState.open && !val.includes("@") && !val.trimStart().startsWith("/")) return;
    if (_composerInputRaf) cancelAnimationFrame(_composerInputRaf);
    _composerInputRaf = requestAnimationFrame(() => {
      _composerInputRaf = 0;
      updateComposerCmdAutocomplete();
    });
  });
  queueInputEl.addEventListener("compositionend", () => {
    const val = queueInputEl.value || "";
    if (composerCmdState.open || val.includes("@") || val.trimStart().startsWith("/")) {
      updateComposerCmdAutocomplete();
    }
  });
  queueInputEl.addEventListener("blur", () => {
    setTimeout(() => {
      if (document.activeElement !== queueInputEl) closeComposerCmdPopover();
    }, 140);
  });
  queueInputEl.addEventListener("keydown", (e) => {
    if (composerCmdState.open && composerCmdState.items.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopImmediatePropagation();
        composerCmdState.activeIdx = (composerCmdState.activeIdx + 1) % composerCmdState.items.length;
        renderComposerCmdPopover();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopImmediatePropagation();
        composerCmdState.activeIdx = (composerCmdState.activeIdx - 1 + composerCmdState.items.length) % composerCmdState.items.length;
        renderComposerCmdPopover();
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopImmediatePropagation();
        applyComposerCmdItem(composerCmdState.items[composerCmdState.activeIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeComposerCmdPopover();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
      if (document.getElementById("atFilePopover")?.classList.contains("open")) return;
      e.preventDefault();
      submitQueueInput();
    }
  });
  unifiedComposerBoxEl.addEventListener("dragover", (e) => {
    e.preventDefault();
    unifiedComposerBoxEl.classList.add("drag-over");
  });
  unifiedComposerBoxEl.addEventListener("dragleave", () => {
    unifiedComposerBoxEl.classList.remove("drag-over");
  });
  unifiedComposerBoxEl.addEventListener("drop", (e) => {
    unifiedComposerBoxEl.classList.remove("drag-over");
    const files = e.dataTransfer?.files;
    if (!files || !files.length) return;
    const imgFiles = [];
    for (const f of files) {
      if (String(f.type || "").startsWith("image/")) imgFiles.push(f);
    }
    if (imgFiles.length) {
      e.preventDefault();
      for (const f of imgFiles) appendQueueImageFile(f);
    }
  });

  let currentGeminiSession = { key: "", title: "", running: false, hasActiveWindow: false, trusted: true };
  let openGeminiSessions = new Map(); // session_key -> { session_key, session_title, busy, is_focused }
  let selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
  const sessionDrainState = new Map(); // session_key -> { lastSentAt, seenBusyAfterSend, consecutiveIdle, nextCheckAt }
  let editingQueueItemId = null;
  let editingQueueDraft = null;
  let isSubmittingQueue = false;
  let lastAutoTrackKey = "";

  function getOrCreateDrainState(sessionKey) {
    const k = sessionKey || "sess_default";
    let st = sessionDrainState.get(k);
    if (!st) {
      st = { lastSentAt: 0, seenBusyAfterSend: false, consecutiveIdle: 0, nextCheckAt: 0 };
      sessionDrainState.set(k, st);
    }
    return st;
  }

  function findConversationMetaForSession(sessionKey, sessionTitle = "") {
    const convs = state.conversations || [];
    if (sessionKey) {
      const byKey = convs.find((c) => c.session_key && c.session_key === sessionKey);
      if (byKey) return byKey;
    }
    if (sessionTitle) {
      const low = String(sessionTitle).trim().toLowerCase();
      const byTitle = convs.find((c) => String(c.title || "").trim().toLowerCase() === low);
      if (byTitle) return byTitle;
    }
    return null;
  }

  function selectQueueTargetConversation(conv) {
    if (!conv) {
      selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
    } else {
      selectedQueueTarget = {
        mode: "session",
        session_key: conv.session_key || "",
        session_title: conv.title || conv.session_title || "",
        gemini_conv_id: conv.gemini_conv_id || "",
      };
    }
    renderQueueTargetSelect();
  }

  let _lastQueueTargetHtml = "";
  let _lastQueueTargetVal = "";
  let _queueTargetInteracting = false;
  let _queueTargetRenderPending = false;
  let _queueTargetInteractTimer = null;

  function renderQueueTargetSelect(force = false) {
    const sel = document.getElementById("queueTargetSelect");
    if (!sel) return;
    // Never mutate <select> DOM while user is clicking/opening the native popup menu in WKWebView!
    if (!force && (_queueTargetInteracting || document.activeElement === sel)) {
      _queueTargetRenderPending = true;
      return;
    }
    _queueTargetRenderPending = false;

    const curTitle = currentGeminiSession.title && !["默认会话", "当前会话", "Gemini", "Google Gemini"].includes(currentGeminiSession.title)
      ? currentGeminiSession.title
      : "";
    const autoLabel = curTitle
      ? ("✦ 跟随当前：" + (curTitle.length > 18 ? curTitle.slice(0, 18) + "…" : curTitle))
      : (currentGeminiSession.hasActiveWindow ? "✦ 跟随当前 Gemini 会话" : "✦ 跟随当前（无窗口将自动新建）");

    const openArr = [...openGeminiSessions.values()].filter((s) => s.session_key && s.session_key !== "sess_default");
    const openKeySet = new Set(openArr.map((s) => s.session_key));
    const syncedConvs = (state.conversations || []).filter((c) => c.title && !openKeySet.has(c.session_key));

    let html = '<option value="auto">' + esc(autoLabel) + '</option>';
    if (openArr.length) {
      html += '<optgroup label="已打开的 Gemini 窗口">' + openArr.map((s) => {
        const meta = findConversationMetaForSession(s.session_key, s.session_title);
        const val = "sess:" + s.session_key;
        const stTag = s.busy ? " · 回复中" : " · 空闲";
        return '<option value="' + esc(val) + '" data-title="' + esc(s.session_title) + '" data-conv-id="' + esc(meta?.gemini_conv_id || "") + '">' +
          esc(s.session_title + stTag) + '</option>';
      }).join("") + '</optgroup>';
    }
    if (syncedConvs.length) {
      html += '<optgroup label="已同步会话">' + syncedConvs.slice(0, 50).map((c) => {
        const val = "conv:" + c.id;
        return '<option value="' + esc(val) + '" data-key="' + esc(c.session_key || "") + '" data-title="' + esc(c.title) + '" data-conv-id="' + esc(c.gemini_conv_id || "") + '">' +
          esc(c.title) + (c.gemini_conv_id ? " ✓" : "") + '</option>';
      }).join("") + '</optgroup>';
    }
    html += '<option value="new">+ 新建独立 Gemini 会话</option>';

    let nextVal = "auto";
    if (selectedQueueTarget.mode === "new") {
      nextVal = "new";
    } else if (selectedQueueTarget.mode === "session") {
      const openVal = "sess:" + selectedQueueTarget.session_key;
      const convMatch = (state.conversations || []).find((c) =>
        (selectedQueueTarget.session_key && c.session_key === selectedQueueTarget.session_key) ||
        (selectedQueueTarget.gemini_conv_id && c.gemini_conv_id === selectedQueueTarget.gemini_conv_id) ||
        (selectedQueueTarget.session_title && c.title === selectedQueueTarget.session_title)
      );
      if (openKeySet.has(selectedQueueTarget.session_key)) {
        nextVal = openVal;
      } else if (convMatch) {
        nextVal = "conv:" + convMatch.id;
      } else {
        nextVal = "auto";
        selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
      }
    }

    if (html !== _lastQueueTargetHtml) {
      sel.innerHTML = html;
      _lastQueueTargetHtml = html;
      _lastQueueTargetVal = "";
    }
    if (sel.value !== nextVal || nextVal !== _lastQueueTargetVal) {
      sel.value = nextVal;
      _lastQueueTargetVal = nextVal;
    }
    updateSendButtonLabel();
  }

  function updateSendButtonLabel() {
    const labelEl = document.getElementById("btnAddQueueLabel");
    if (!labelEl) return;
    if (selectedQueueTarget.mode === "new") {
      labelEl.textContent = "新建会话并发送 · ↵";
      return;
    }
    const targetKey = selectedQueueTarget.mode === "session"
      ? selectedQueueTarget.session_key
      : currentGeminiSession.key;
    const openSess = targetKey ? openGeminiSessions.get(targetKey) : null;
    const hasPendingAhead = targetKey
      ? (state.queue || []).some((x) => (x.status === "pending" || x.status === "in_progress") && x.session_key === targetKey)
      : false;
    if (openSess?.busy || hasPendingAhead) {
      labelEl.textContent = "加入此会话队列 · ↵";
    } else {
      labelEl.textContent = "发送到 Gemini · ↵";
    }
  }

  const queueTargetSelectEl = document.getElementById("queueTargetSelect");
  if (queueTargetSelectEl) {
    const markQueueTargetInteracting = () => {
      _queueTargetInteracting = true;
      if (_queueTargetInteractTimer) clearTimeout(_queueTargetInteractTimer);
      // Safety unlock in case macOS native NSPopUpButton dismisses without firing blur/change
      _queueTargetInteractTimer = setTimeout(() => {
        _queueTargetInteracting = false;
        if (_queueTargetRenderPending && document.activeElement !== queueTargetSelectEl) {
          renderQueueTargetSelect(true);
        }
      }, 6000);
    };
    const releaseQueueTargetInteracting = () => {
      _queueTargetInteracting = false;
      if (_queueTargetInteractTimer) {
        clearTimeout(_queueTargetInteractTimer);
        _queueTargetInteractTimer = null;
      }
      if (_queueTargetRenderPending) {
        setTimeout(() => {
          if (!_queueTargetInteracting) renderQueueTargetSelect(true);
        }, 60);
      }
    };
    queueTargetSelectEl.addEventListener("pointerdown", markQueueTargetInteracting);
    queueTargetSelectEl.addEventListener("mousedown", markQueueTargetInteracting);
    queueTargetSelectEl.addEventListener("focus", markQueueTargetInteracting);
    queueTargetSelectEl.addEventListener("blur", releaseQueueTargetInteracting);

    queueTargetSelectEl.onchange = () => {
      const val = queueTargetSelectEl.value || "auto";
      _lastQueueTargetVal = val;
      if (val === "auto") {
        selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
      } else if (val === "new") {
        selectedQueueTarget = { mode: "new", session_key: "", session_title: "新会话", gemini_conv_id: "" };
      } else if (val.startsWith("sess:")) {
        const sKey = val.slice(5);
        const openSess = openGeminiSessions.get(sKey);
        const meta = findConversationMetaForSession(sKey, openSess?.session_title || "");
        selectedQueueTarget = {
          mode: "session",
          session_key: sKey,
          session_title: openSess?.session_title || meta?.title || sKey,
          gemini_conv_id: meta?.gemini_conv_id || "",
        };
      } else if (val.startsWith("conv:")) {
        const cid = val.slice(5);
        const c = (state.conversations || []).find((x) => x.id === cid);
        if (c) {
          selectedQueueTarget = {
            mode: "session",
            session_key: c.session_key || "",
            session_title: c.title || "",
            gemini_conv_id: c.gemini_conv_id || "",
          };
        }
      }
      updateSendButtonLabel();
      releaseQueueTargetInteracting();
    };
  }

  function resolveQueueTargetSession(busyState = null) {
    if (selectedQueueTarget.mode === "session" && (selectedQueueTarget.session_key || selectedQueueTarget.session_title)) {
      return {
        session_key: selectedQueueTarget.session_key || "sess_default",
        session_title: selectedQueueTarget.session_title || "默认会话",
        gemini_conv_id: selectedQueueTarget.gemini_conv_id || "",
      };
    }
    const curKey = String(busyState?.sessionKey || currentGeminiSession.key || "").trim();
    const curTitle = String(busyState?.sessionTitle || currentGeminiSession.title || "").trim();
    const meta = findConversationMetaForSession(curKey, curTitle);
    return {
      session_key: curKey || "sess_default",
      session_title: curTitle || "默认会话",
      gemini_conv_id: meta?.gemini_conv_id || "",
    };
  }

  function callNativeOpenGeminiAccountSwitcher() {
    if (!window.webkit?.messageHandlers?.openGeminiAccountSwitcher) {
      return Promise.resolve({ ok: false, no_native_bridge: true, hint: "请在原生 Gemini Cooperation 浮窗中点击，或在 Gemini.app 左下角头像菜单切换账号" });
    }
    return new Promise((resolve) => {
      const reqId = "asw_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const timer = setTimeout(() => {
        nativeAccountSwitchWaitersGlobal.delete(reqId);
        resolve({ ok: false, hint: "呼出 Gemini.app 账号菜单超时" });
      }, 4500);
      nativeAccountSwitchWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { ok: false });
      });
      window.webkit.messageHandlers.openGeminiAccountSwitcher.postMessage({ reqId });
    });
  }

  function callNativeSyncGeminiAppQuota({ silentOnly = true } = {}) {
    if (!window.webkit?.messageHandlers?.syncGeminiAppQuota) {
      return Promise.resolve({ ok: false, no_native_bridge: true, hint: "请在原生 Gemini Cooperation 浮窗中使用通道 B，或在 Chrome 加载扩展使用通道 A" });
    }
    return new Promise((resolve) => {
      const reqId = "gquota_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const timer = setTimeout(() => {
        nativeGeminiQuotaWaitersGlobal.delete(reqId);
        resolve({ ok: false, hint: "同步官方用量超时" });
      }, silentOnly ? 7500 : 12000);
      nativeGeminiQuotaWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { ok: false });
      });
      window.webkit.messageHandlers.syncGeminiAppQuota.postMessage({ reqId, silentOnly: Boolean(silentOnly) });
    });
  }

  function callNativeDeleteConversation({ targetSessionKey = "", targetSessionTitle = "", targetConvId = "" } = {}) {
    if (!window.webkit?.messageHandlers?.deleteGeminiConversation) {
      return Promise.resolve({ ok: false, deleted_remote: false, hint: "需要在原生协作浮窗中执行" });
    }
    return new Promise((resolve) => {
      const reqId = "del_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const timer = setTimeout(() => {
        nativeDeleteConvWaitersGlobal.delete(reqId);
        resolve({ ok: false, deleted_remote: false, hint: "远程删除超时，请检查 Gemini.app 是否有弹窗待确认" });
      }, 6000);
      nativeDeleteConvWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { ok: false, deleted_remote: false });
      });
      window.webkit.messageHandlers.deleteGeminiConversation.postMessage({
        reqId,
        targetSessionKey,
        targetSessionTitle,
        targetConvId,
      });
    });
  }

  function callNativeSwitchConversation({ targetSessionKey = "", targetSessionTitle = "", targetConvId = "", createNewChat = false } = {}) {
    if (!window.webkit?.messageHandlers?.switchGeminiConversation) {
      return Promise.resolve({ switched: false, reason: "no_native_bridge" });
    }
    return new Promise((resolve) => {
      const reqId = "sw_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const timer = setTimeout(() => {
        nativeSwitchWaitersGlobal.delete(reqId);
        resolve({ switched: false, reason: "timeout" });
      }, 3500);
      nativeSwitchWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { switched: false });
      });
      window.webkit.messageHandlers.switchGeminiConversation.postMessage({
        reqId,
        targetSessionKey,
        targetSessionTitle,
        targetConvId,
        createNewChat: Boolean(createNewChat),
      });
    });
  }

  function callNativeBusyCheck({ includeSidebar = false, fullScroll = false } = {}) {
    const hasBusyBridge = Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.checkGeminiBusy);
    if (!hasBusyBridge) {
      return Promise.resolve({ ok: true, busy: false, trusted: true, running: false, has_active_window: false, session_key: "", session_title: "", sessions: [], sidebar_conversations: [], sidebar_titles: [], reason: "no_native_bridge" });
    }
    return new Promise((resolve) => {
      const reqId = "nb_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const timer = setTimeout(() => {
        nativeBusyWaitersGlobal.delete(reqId);
        resolve({ ok: true, busy: false, trusted: currentGeminiSession.trusted, running: currentGeminiSession.running, has_active_window: currentGeminiSession.hasActiveWindow, session_key: currentGeminiSession.key, session_title: currentGeminiSession.title, sessions: [], sidebar_conversations: [], sidebar_titles: [], reason: "timeout" });
      }, fullScroll ? 5500 : (includeSidebar ? 3000 : 1800));
      nativeBusyWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res || { ok: true, busy: false, trusted: true, running: false, has_active_window: false, session_key: "", session_title: "", sessions: [], sidebar_conversations: [], sidebar_titles: [] });
      });
      window.webkit.messageHandlers.checkGeminiBusy.postMessage({ reqId, includeSidebar: Boolean(includeSidebar), fullScroll: Boolean(fullScroll) });
    });
  }

  async function getDispatchBusyState({ includeSidebar = false, fullScroll = false, forceSync = false } = {}) {
    const nativeRes = await callNativeBusyCheck({ includeSidebar, fullScroll });
    const trusted = nativeRes?.trusted !== false;
    const axBanner = document.getElementById("axWarningBanner");
    if (axBanner) {
      axBanner.style.display = (window.webkit?.messageHandlers?.checkGeminiBusy && !trusted) ? "flex" : "none";
    }

    const sessionKey = String(nativeRes?.session_key || "").trim();
    const sessionTitle = String(nativeRes?.session_title || "").trim();
    const sidebarConversations = Array.isArray(nativeRes?.sidebar_conversations) ? nativeRes.sidebar_conversations : [];
    const sidebarTitles = Array.isArray(nativeRes?.sidebar_titles) ? nativeRes.sidebar_titles : [];
    const rawSessions = Array.isArray(nativeRes?.sessions) ? nativeRes.sessions : [];

    const syncSignature = sessionTitle + "|" + sidebarConversations.slice(0, 30).map((c) => c.conv_id || c.title).join(",");
    const hasMeaningfulTitle = Boolean(sessionTitle && !["默认会话", "当前会话", "Gemini", "Google Gemini", "新对话"].includes(sessionTitle));
    let trackResult = null;
    const shouldCallAutoTrack = trusted && (forceSync || ((hasMeaningfulTitle || sidebarConversations.length > 0) && syncSignature !== lastAutoTrackKey));
    if (shouldCallAutoTrack) {
      if (hasMeaningfulTitle || sidebarConversations.length > 0) lastAutoTrackKey = syncSignature;
      const trackPromise = api("/api/cooperation/conversations/auto-track", {
        method: "POST",
        body: JSON.stringify({
          title: sessionTitle,
          session_key: sessionKey,
          sidebar_conversations: sidebarConversations,
          sidebar_titles: sidebarTitles,
          active_sessions: rawSessions.map((s) => ({
            session_key: s.session_key || "",
            session_title: s.session_title || "",
          })),
        }),
      }).then((r) => {
        trackResult = r;
        if (!forceSync && r && (r.created || r.created_count > 0 || r.updated_count > 0)) loadState();
        return r;
      }).catch(() => null);
      if (forceSync) {
        await trackPromise;
      }
    }

    const nextOpen = new Map();
    for (const s of rawSessions) {
      const k = String(s?.session_key || "").trim();
      if (!k) continue;
      nextOpen.set(k, {
        session_key: k,
        session_title: String(s?.session_title || "").trim() || "默认会话",
        busy: Boolean(s?.busy),
        is_focused: Boolean(s?.is_focused),
      });
    }
    if (!nextOpen.size && sessionKey) {
      nextOpen.set(sessionKey, {
        session_key: sessionKey,
        session_title: sessionTitle || "默认会话",
        busy: Boolean(nativeRes?.busy),
        is_focused: true,
      });
    }
    openGeminiSessions = nextOpen;

    const prevKey = currentGeminiSession.key;
    const prevTitle = currentGeminiSession.title;
    currentGeminiSession = {
      key: sessionKey,
      title: sessionTitle,
      running: Boolean(nativeRes?.running),
      hasActiveWindow: Boolean(nativeRes?.has_active_window),
      trusted,
    };
    const changed = sessionKey !== prevKey || sessionTitle !== prevTitle;
    renderQueueTargetSelect();
    if (changed) {
      renderQueue();
      window.__COOPERATION_HUD__?.onSessionChanged?.(sessionKey);
    }

    const localRunning = (state.queue || []).some(
      (x) => x.status === "in_progress" && (!sessionKey || !x.session_key || x.session_key === sessionKey),
    );
    const geminiBusy = Boolean(nativeRes && nativeRes.busy);
    return {
      busy: localRunning || geminiBusy,
      localRunning,
      geminiBusy,
      trusted,
      running: Boolean(nativeRes?.running),
      hasActiveWindow: Boolean(nativeRes?.has_active_window),
      sessionKey,
      sessionTitle,
      sessions: [...nextOpen.values()],
      sidebarConversations,
      sidebarTitles,
      trackResult,
      matchedLabel: nativeRes?.matched_label || "",
      reason: !trusted ? "no_accessibility" : (geminiBusy ? "gemini_generating" : (localRunning ? "local_in_progress" : "idle")),
    };
  }

  async function refreshDispatchStatusIndicator() {
    const el = document.getElementById("dispatchModeStatus");
    if (!el) return;
    const status = await getDispatchBusyState();
    const shortTitle = status.sessionTitle
      ? (status.sessionTitle.length > 14 ? status.sessionTitle.slice(0, 14) + "…" : status.sessionTitle)
      : "";
    const sessSuffix = shortTitle ? " · " + shortTitle : "";
    el.className = "q-badge";
    if (status.geminiBusy) {
      el.classList.add("in_progress");
      el.textContent = "生成中" + sessSuffix;
    } else if (status.localRunning) {
      el.classList.add("in_progress");
      el.textContent = "排队中" + sessSuffix;
    } else {
      el.classList.add("done");
      el.textContent = "空闲" + sessSuffix;
    }
    el.title = status.sessionKey
      ? ("当前会话：" + (status.sessionTitle || "默认会话") + " (" + status.sessionKey + ")")
      : "空闲直接贴入并发送 Gemini.app；忙碌时自动同步到下方队列";
    if ((state.queue || []).some((x) => x.status === "pending" || x.status === "in_progress") && !autoDrainEnabled) {
      startAutoDrainLoop();
    }
  }

  function parseQueueItemDisplay(rawContent) {
    const text = String(rawContent || "");
    const badges = [];
    const fileMatches = [...text.matchAll(/(?:^|\\n)(?:参考文件(?:\\/目录)?：|### File: )\`([^\`]+)\`/g)];
    if (fileMatches.length) {
      badges.push(fileMatches.length === 1 ? fileMatches[0][1].split("/").pop() : fileMatches.length + " files");
    }
    if (/\`\`\`diff\\n/.test(text)) badges.push("diff");
    if (/# Terminal output|\`\`\`text\\n/.test(text)) badges.push("终端");
    if (/### HANDOFF\\.md/.test(text)) badges.push("HANDOFF");
    if (/### PLAN\\.md/.test(text)) badges.push("PLAN");
    if (/### RESEARCH_NOTE\\.md/.test(text)) badges.push("调研笔记");
    if (/\\[项目上下文/.test(text)) badges.push("项目规则");

    let cleaned = text
      .replace(/### File: \`[^\`]+\`[^\\n]*\\n\`\`\`[\\s\\S]*?\`\`\`\\n*/g, "")
      .replace(/参考文件(?:\\/目录)?：\`[^\`]+\`[^\\n]*\\n*/g, "")
      .replace(/\`\`\`diff\\n[\\s\\S]*?\`\`\`\\n*/g, "")
      .replace(/\`\`\`text\\n# Terminal output[\\s\\S]*?\`\`\`\\n*/g, "")
      .replace(/### (?:HANDOFF|PLAN|RESEARCH_NOTE)\\.md[^\\n]*\\n[\\s\\S]*?(?=\\n\\n[^\\n#\\-*]|$)/g, "")
      .trim();
    if (!cleaned) {
      cleaned = badges.length ? "（附带 " + badges.join(" · ") + "）" : text.trim();
    }
    const firstLine = cleaned.split("\\n").find((l) => l.trim()) || cleaned;
    return { badges, displayText: cleaned, firstLine: firstLine.slice(0, 120) };
  }

  let _lastQueueRenderSig = "";
  function renderQueue(forceRender = false) {
    const items = state.queue || [];
    const activeCount = items.filter((x) => x.status === "pending" || x.status === "in_progress").length;
    document.getElementById("queuePendingBadge").textContent = activeCount > 0 ? String(activeCount) : "";

    const container = document.getElementById("queueList");
    // Preserve active inline editor draft when background SSE refreshes arrive
    if (!forceRender && editingQueueItemId && container.contains(document.activeElement)) {
      return;
    }
    if (editingQueueItemId && !items.some((x) => x.id === editingQueueItemId)) {
      editingQueueItemId = null;
      editingQueueDraft = null;
    }

    // Fast signature diff: skip full DOM rebuild when queue & session badges haven't changed
    const openSig = [...openGeminiSessions.entries()]
      .map(([k, v]) => k + ":" + (v?.awaiting_approval ? "A" : v?.busy ? "B" : "I"))
      .join(",");
    const renderSig = [
      editingQueueItemId || "",
      currentGeminiSession?.key || "",
      openSig,
      items.map((x) => x.id + "|" + x.status + "|" + (x.sort_order ?? "") + "|" + (x.updated_at || "") + "|" + (x.image_count || 0) + "|" + (x.session_key || "") + "|" + (x.content || "").length).join(";"),
    ].join("#");
    if (!forceRender && renderSig === _lastQueueRenderSig) {
      return;
    }
    _lastQueueRenderSig = renderSig;

    if (!items.length) {
      container.innerHTML = '<div class="empty">空闲 · 忙时自动按会话排队</div>';
      return;
    }

    // Group queue items by unique session_key so Conversation A and B stay isolated
    const groups = [];
    const groupMap = new Map();
    for (const item of items) {
      const sKey = item.session_key || "sess_default";
      const sTitle = item.session_title || (sKey === "sess_default" ? "默认会话" : sKey);
      let g = groupMap.get(sKey);
      if (!g) {
        g = { key: sKey, title: sTitle, items: [] };
        groupMap.set(sKey, g);
        groups.push(g);
      }
      g.items.push(item);
    }

    const showGroupHeaders = true;
    container.innerHTML = groups.map((g) => {
      const isCurrent = Boolean(currentGeminiSession.key && g.key === currentGeminiSession.key);
      const activeItems = g.items.filter((x) => x.status !== "done" && x.status !== "sent");
      const doneItems = g.items.filter((x) => x.status === "done" || x.status === "sent");
      const pendingInGroup = activeItems.filter((x) => x.status === "pending").length;
      let pendingIdx = 0;

      const activeRowsHtml = activeItems.map((item) => {
        const st = item.status || "pending";
        const isPending = st === "pending";
        const isEditable = st === "pending" || st === "failed";
        const isEditing = editingQueueItemId === item.id;
        if (isPending) pendingIdx += 1;
        const meta = QUEUE_STATUS_META[st] || QUEUE_STATUS_META.pending;
        const badgeNum = isPending ? pendingIdx : meta.icon;
        const parsed = parseQueueItemDisplay(item.content);
        const ctxBadgesHtml = parsed.badges.map((b) => '<span class="tag-quiet var">' + esc(b) + '</span>').join("");
        const imgList = Array.isArray(item.images) && item.images.length
          ? item.images
          : (item.has_image ? [{ url: "/api/cooperation/queue/" + encodeURIComponent(item.id) + "/image", name: "附带图片" }] : []);
        const thumbHtml = imgList.length
          ? '<div class="queue-thumbs-row">' +
              imgList.slice(0, 4).map((im) => '<img class="queue-thumb" src="' + esc(im.url) + '" alt="' + esc(im.name || "附带图片") + '" />').join("") +
              (imgList.length > 4 ? '<span class="tag-quiet">+' + (imgList.length - 4) + '</span>' : '') +
            '</div>'
          : "";

        if (isEditing) {
          return \`
            <div class="queue-item \${esc(st)}">
              <span class="queue-num">\${badgeNum}</span>
              <div class="queue-edit-box" data-q-edit-box="\${esc(item.id)}">
                <textarea class="queue-edit-textarea" data-q-edit-input="\${esc(item.id)}" placeholder="编辑排队内容，或直接 ⌘V 粘贴 / 拖入图片…" aria-label="编辑排队内容">\${esc(item.content)}</textarea>
                <div class="unified-img-strip" data-q-edit-imgs="\${esc(item.id)}" style="display:none;margin-top:6px;"></div>
                <div class="queue-edit-actions" style="justify-content:space-between;align-items:center;gap:8px;">
                  <div style="display:flex;align-items:center;gap:6px;">
                    <button class="btn xs" type="button" data-q-edit-add-img="\${esc(item.id)}" title="选择或追加多张图片">+ 图片</button>
                    <input type="file" accept="image/*" multiple data-q-edit-file="\${esc(item.id)}" style="display:none;" />
                    <span class="card-meta" data-q-edit-img-hint="\${esc(item.id)}" style="display:none;"></span>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <button class="btn xs" type="button" data-q-cancel="\${esc(item.id)}">取消 (Esc)</button>
                    <button class="btn xs primary" type="button" data-q-save="\${esc(item.id)}">保存 (↵)</button>
                  </div>
                </div>
              </div>
            </div>
          \`;
        }

        const canDrag = isPending && pendingInGroup > 1;
        return \`
          <div class="queue-item \${esc(st)}" \${canDrag ? 'draggable="true" data-q-drag-id="' + esc(item.id) + '" data-q-drag-group="' + esc(g.key) + '"' : ''}>
            <span class="queue-num" \${canDrag ? 'title="按住拖动可上下调整顺序"' : ''}>\${badgeNum}</span>
            <div class="queue-body">
              \${ctxBadgesHtml ? '<div class="card-meta" style="margin-bottom:3px;">' + ctxBadgesHtml + '</div>' : ''}
              <div class="queue-text clamp-2" data-q-expand="\${esc(item.id)}" \${isEditable ? 'data-q-dbl-edit="' + esc(item.id) + '" title="点击展开/收起，双击直接编辑"' : 'title="点击展开/收起全文"'}>\${esc(parsed.displayText || (item.has_image ? "[图片附件]" : ""))}</div>
              \${thumbHtml}
              \${item.result_summary ? '<div class="queue-result">' + esc(item.result_summary) + '</div>' : ''}
            </div>
            <div class="queue-row-actions">
              \${isEditable ? '<button class="btn xs" type="button" data-q-edit="' + esc(item.id) + '" title="编辑此条未发送消息">编辑</button>' : ''}
              <button class="btn xs danger" type="button" data-q-del="\${esc(item.id)}" title="删除此条消息">删除</button>
              <details class="more-menu" style="position:relative;">
                <summary class="more-btn" aria-label="更多操作">\${MORE_SVG}</summary>
                <div class="more-popover" style="right:0;min-width:110px;">
                  \${isPending && pendingInGroup > 1 ? '<button class="more-item" type="button" data-q-move="' + esc(item.id) + '" data-dir="up"' + (pendingIdx <= 1 ? ' disabled' : '') + '>上移</button>' : ''}
                  \${isPending && pendingInGroup > 1 ? '<button class="more-item" type="button" data-q-move="' + esc(item.id) + '" data-dir="down"' + (pendingIdx >= pendingInGroup ? ' disabled' : '') + '>下移</button>' : ''}
                  <button class="more-item" type="button" data-q-toggle="\${esc(item.id)}">标为完成</button>
                </div>
              </details>
            </div>
          </div>
        \`;
      }).join("");

      const doneFoldHtml = doneItems.length
        ? '<details class="queue-done-fold"><summary>已完成 (' + doneItems.length + ')</summary><div class="queue-done-list">' +
          doneItems.slice(-20).reverse().map((item) => {
            const parsed = parseQueueItemDisplay(item.content);
            const tStr = item.updated_at ? new Date(item.updated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
            const stLabel = item.status === "done" ? "已回复" : "已发";
            const ctxTiny = parsed.badges.slice(0, 2).map((b) => '<span class="tag-quiet">' + esc(b) + '</span>').join("");
            const imgBadge = item.image_count > 0 ? '<span class="tag-quiet">图×' + item.image_count + '</span>' : '';
            return (
              '<div class="queue-done-row">' +
                '<span class="queue-done-text" title="' + esc(parsed.displayText) + '">' + esc(parsed.firstLine || (item.image_count > 0 ? "[图片消息]" : "")) + '</span>' +
                imgBadge +
                ctxTiny +
                '<span class="card-meta" style="flex-shrink:0;">' + esc(stLabel) + (tStr ? ' · ' + esc(tStr) : '') + '</span>' +
                '<button class="btn xs" type="button" data-q-requeue="' + esc(item.id) + '" title="重新放回待发队列" style="flex-shrink:0;padding:2px 7px;font-size:11px;">重回队列</button>' +
                '<button class="queue-done-del" type="button" data-q-del="' + esc(item.id) + '" aria-label="删除" title="删除此条">×</button>' +
              '</div>'
            );
          }).join("") +
          '</div></details>'
        : "";

      const openSess = openGeminiSessions.get(g.key);
      let sessStatusBadge = "";
      if (openSess) {
        if (openSess.awaiting_approval) sessStatusBadge = '<span class="q-badge in_progress">等待确认</span>';
        else if (openSess.busy) sessStatusBadge = '<span class="q-badge in_progress">回答中</span>';
        else if (pendingInGroup > 0) sessStatusBadge = '<span class="q-badge done">就绪</span>';
      }
      const markerClass = isCurrent ? "live" : (openSess ? "open" : "");
      const headerHtml = showGroupHeaders
        ? \`<div class="queue-session-header">
            <span class="queue-session-title">
              <span class="sess-marker \${markerClass}" aria-hidden="true"></span>
              <span>\${esc(g.title)}</span>
            </span>
            <span style="display:flex; gap:5px; align-items:center; flex-shrink:0;">
              \${sessStatusBadge}
              <span class="card-meta">待发 \${pendingInGroup}</span>
            </span>
          </div>\`
        : "";

      return \`<div class="queue-session-group \${isCurrent ? "active-session" : ""}">\${headerHtml}\${activeRowsHtml}\${doneFoldHtml}</div>\`;
    }).join("");

    container.querySelectorAll("[data-q-expand]").forEach((el) => {
      el.onclick = () => el.classList.toggle("clamp-2");
    });
    const renderInlineEditImages = (id) => {
      if (!editingQueueDraft || editingQueueDraft.id !== id) return;
      const strip = container.querySelector('[data-q-edit-imgs="' + CSS.escape(id) + '"]');
      const hint = container.querySelector('[data-q-edit-img-hint="' + CSS.escape(id) + '"]');
      if (!strip) return;
      const existing = editingQueueDraft.existingImages || [];
      const added = editingQueueDraft.newImages || [];
      const total = existing.length + added.length;
      if (!total) {
        strip.style.display = "none";
        strip.innerHTML = "";
        if (hint) { hint.style.display = "none"; hint.textContent = ""; }
        return;
      }
      strip.style.display = "flex";
      const existingHtml = existing.map((im, idx) => (
        '<div class="unified-img-tile" title="' + esc(im.name || "附带图片") + '">' +
          '<img src="' + esc(im.url) + '" alt="' + esc(im.name || "附带图片") + '" />' +
          '<button class="unified-img-rm" type="button" data-q-edit-rm-existing="' + idx + '" aria-label="移除此图">×</button>' +
        '</div>'
      )).join("");
      const newHtml = added.map((im, idx) => (
        '<div class="unified-img-tile" title="' + esc(im.name || "新增图片") + '">' +
          '<img src="' + im.dataUrl + '" alt="' + esc(im.name || "新增图片") + '" />' +
          '<button class="unified-img-rm" type="button" data-q-edit-rm-new="' + idx + '" aria-label="移除此图">×</button>' +
        '</div>'
      )).join("");
      strip.innerHTML = existingHtml + newHtml;
      strip.querySelectorAll("[data-q-edit-rm-existing]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.qEditRmExisting);
          if (Number.isInteger(idx) && idx >= 0 && idx < editingQueueDraft.existingImages.length) {
            editingQueueDraft.existingImages.splice(idx, 1);
            renderInlineEditImages(id);
          }
        };
      });
      strip.querySelectorAll("[data-q-edit-rm-new]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.qEditRmNew);
          if (Number.isInteger(idx) && idx >= 0 && idx < editingQueueDraft.newImages.length) {
            editingQueueDraft.newImages.splice(idx, 1);
            renderInlineEditImages(id);
          }
        };
      });
      if (hint) {
        hint.style.display = "inline";
        hint.textContent = "已附 " + total + " 张图";
      }
    };

    const appendInlineEditImageFile = (id, file) => {
      if (!file || !editingQueueDraft || editingQueueDraft.id !== id) return;
      const total = editingQueueDraft.existingImages.length + editingQueueDraft.newImages.length;
      if (total >= MAX_QUEUE_IMAGES) {
        toast("单条最多附带 " + MAX_QUEUE_IMAGES + " 张图片");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (!editingQueueDraft || editingQueueDraft.id !== id) return;
        const dataUrl = String(reader.result || "");
        const commaIdx = dataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
        if (!base64) return toast("图片读取失败");
        if (editingQueueDraft.existingImages.length + editingQueueDraft.newImages.length >= MAX_QUEUE_IMAGES) return;
        editingQueueDraft.newImages.push({
          name: file.name || ("image-" + (editingQueueDraft.existingImages.length + editingQueueDraft.newImages.length + 1) + ".png"),
          base64,
          dataUrl,
        });
        renderInlineEditImages(id);
      };
      reader.readAsDataURL(file);
    };

    const openInlineEditor = (id) => {
      const targetItem = items.find((x) => x.id === id);
      const existingImgs = Array.isArray(targetItem?.images) && targetItem.images.length
        ? targetItem.images.map((im, idx) => ({
            index: Number.isInteger(im.index) ? im.index : idx,
            url: im.url,
            name: im.name || ("图片 " + (idx + 1)),
          }))
        : (targetItem?.has_image
            ? [{ index: 0, url: "/api/cooperation/queue/" + encodeURIComponent(id) + "/image", name: "附带图片" }]
            : []);
      editingQueueItemId = id;
      editingQueueDraft = { id, existingImages: existingImgs, newImages: [] };
      renderQueue(true);
      const ta = container.querySelector('[data-q-edit-input="' + CSS.escape(editingQueueItemId) + '"]');
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    };
    if (editingQueueItemId) {
      renderInlineEditImages(editingQueueItemId);
    }
    container.querySelectorAll("[data-q-dbl-edit]").forEach((el) => {
      el.ondblclick = () => openInlineEditor(el.dataset.qDblEdit);
    });

    container.querySelectorAll("[data-q-move]").forEach((btn) => {
      btn.onclick = async () => {
        if (btn.disabled) return;
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(btn.dataset.qMove) + "/reorder", {
            method: "POST",
            body: JSON.stringify({ direction: btn.dataset.dir || "up" }),
          });
          await loadState();
        } catch (err) {
          toast("调序失败：" + err.message);
        }
      };
    });

    // Drag-and-drop reordering for pending queue items within the same session group
    let draggedQId = null;
    let draggedQGroup = null;
    const clearDropIndicators = () => {
      container.querySelectorAll(".queue-item.drop-before, .queue-item.drop-after").forEach((el) => {
        el.classList.remove("drop-before", "drop-after");
      });
    };
    container.querySelectorAll("[data-q-drag-id]").forEach((row) => {
      row.addEventListener("dragstart", (e) => {
        if (e.target && e.target.closest("button, details, textarea, input")) {
          e.preventDefault();
          return;
        }
        draggedQId = row.dataset.qDragId;
        draggedQGroup = row.dataset.qDragGroup;
        row.classList.add("dragging");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", draggedQId);
        }
      });
      row.addEventListener("dragend", () => {
        row.classList.remove("dragging");
        draggedQId = null;
        draggedQGroup = null;
        clearDropIndicators();
      });
      row.addEventListener("dragover", (e) => {
        if (!draggedQId || draggedQGroup !== row.dataset.qDragGroup || draggedQId === row.dataset.qDragId) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        clearDropIndicators();
        const rect = row.getBoundingClientRect();
        const placeAfter = (e.clientY - rect.top) > rect.height / 2;
        row.classList.add(placeAfter ? "drop-after" : "drop-before");
      });
      row.addEventListener("dragleave", () => {
        row.classList.remove("drop-before", "drop-after");
      });
      row.addEventListener("drop", async (e) => {
        if (!draggedQId || draggedQGroup !== row.dataset.qDragGroup || draggedQId === row.dataset.qDragId) return;
        e.preventDefault();
        const rect = row.getBoundingClientRect();
        const placeAfter = (e.clientY - rect.top) > rect.height / 2;
        const targetId = row.dataset.qDragId;
        const srcId = draggedQId;
        const grp = draggedQGroup;
        clearDropIndicators();
        const groupRows = Array.from(container.querySelectorAll('[data-q-drag-group="' + CSS.escape(grp) + '"]'));
        const ids = groupRows.map((el) => el.dataset.qDragId).filter(Boolean);
        const fromIdx = ids.indexOf(srcId);
        if (fromIdx < 0) return;
        ids.splice(fromIdx, 1);
        let toIdx = ids.indexOf(targetId);
        if (toIdx < 0) return;
        if (placeAfter) toIdx += 1;
        ids.splice(toIdx, 0, srcId);
        try {
          await api("/api/cooperation/queue/reorder", {
            method: "POST",
            body: JSON.stringify({ ordered_ids: ids }),
          });
          await loadState();
        } catch (err) {
          toast("拖动调序失败：" + err.message);
        }
      });
    });
    container.querySelectorAll("[data-q-edit]").forEach((btn) => {
      btn.onclick = () => openInlineEditor(btn.dataset.qEdit);
    });
    container.querySelectorAll("[data-q-cancel]").forEach((btn) => {
      btn.onclick = () => {
        editingQueueItemId = null;
        editingQueueDraft = null;
        renderQueue(true);
        if (autoDrainEnabled) autoDrainStep();
      };
    });
    const saveInlineEdit = async (id) => {
      const ta = container.querySelector('[data-q-edit-input="' + CSS.escape(id) + '"]');
      const nextText = (ta?.value || "").trim();
      const hasDraft = editingQueueDraft && editingQueueDraft.id === id;
      const keepIndices = hasDraft ? editingQueueDraft.existingImages.map((im) => im.index) : undefined;
      const addedImages = hasDraft ? editingQueueDraft.newImages.map((im) => ({ base64: im.base64, name: im.name })) : [];
      const totalImgs = hasDraft ? (keepIndices.length + addedImages.length) : 0;
      if (!nextText && totalImgs === 0) return toast("内容和图片不能同时为空");
      try {
        const body = { content: nextText, updated_by: "User" };
        if (hasDraft) {
          body.keep_image_indices = keepIndices;
          body.images = addedImages;
        }
        await api("/api/cooperation/queue/" + encodeURIComponent(id), {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        editingQueueItemId = null;
        editingQueueDraft = null;
        toast("已更新排队内容（顺序不变）");
        await loadState();
        if (autoDrainEnabled) autoDrainStep();
      } catch (err) {
        toast("保存失败：" + err.message);
      }
    };
    container.querySelectorAll("[data-q-save]").forEach((btn) => {
      btn.onclick = () => saveInlineEdit(btn.dataset.qSave);
    });
    container.querySelectorAll("[data-q-edit-add-img]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.qEditAddImg;
        const fileIn = container.querySelector('[data-q-edit-file="' + CSS.escape(id) + '"]');
        if (fileIn) fileIn.click();
      };
    });
    container.querySelectorAll("[data-q-edit-file]").forEach((fileIn) => {
      fileIn.onchange = () => {
        const id = fileIn.dataset.qEditFile;
        const files = Array.from(fileIn.files || []);
        for (const f of files) {
          if (String(f.type || "").startsWith("image/")) appendInlineEditImageFile(id, f);
        }
        fileIn.value = "";
      };
    });
    container.querySelectorAll("[data-q-edit-box]").forEach((box) => {
      const id = box.dataset.qEditBox;
      box.addEventListener("dragover", (e) => {
        e.preventDefault();
        box.classList.add("drag-over");
      });
      box.addEventListener("dragleave", () => {
        box.classList.remove("drag-over");
      });
      box.addEventListener("drop", (e) => {
        e.preventDefault();
        box.classList.remove("drag-over");
        const files = Array.from(e.dataTransfer?.files || []).filter((f) => String(f.type || "").startsWith("image/"));
        for (const f of files) appendInlineEditImageFile(id, f);
      });
    });
    container.querySelectorAll("[data-q-edit-input]").forEach((ta) => {
      const id = ta.dataset.qEditInput;
      ta.addEventListener("paste", (e) => {
        const dt = e.clipboardData;
        if (!dt) return;
        const imgFiles = [];
        if (dt.items) {
          for (const it of dt.items) {
            if (it.kind === "file" && String(it.type || "").startsWith("image/")) {
              const blob = it.getAsFile();
              if (blob) imgFiles.push(blob);
            }
          }
        }
        if (!imgFiles.length && dt.files && dt.files.length) {
          for (const f of dt.files) {
            if (String(f.type || "").startsWith("image/")) imgFiles.push(f);
          }
        }
        if (imgFiles.length) {
          e.preventDefault();
          for (const f of imgFiles) appendInlineEditImageFile(id, f);
        }
      });
      ta.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          editingQueueItemId = null;
          editingQueueDraft = null;
          renderQueue(true);
          if (autoDrainEnabled) autoDrainStep();
        } else if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          saveInlineEdit(id);
        }
      });
    });
    container.querySelectorAll("[data-q-toggle]").forEach((btn) => {
      btn.onclick = async () => {
        const item = items.find((x) => x.id === btn.dataset.qToggle);
        if (!item) return;
        const nextStatus = item.status === "done" || item.status === "sent" ? "pending" : "done";
        await api("/api/cooperation/queue/" + encodeURIComponent(item.id), {
          method: "PATCH",
          body: JSON.stringify({ status: nextStatus, updated_by: "User" }),
        });
        loadState();
      };
    });
    container.querySelectorAll("[data-q-requeue]").forEach((btn) => {
      btn.onclick = async () => {
        const qId = btn.dataset.qRequeue;
        if (!qId) return;
        btn.disabled = true;
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(qId), {
            method: "PATCH",
            body: JSON.stringify({
              status: "pending",
              sort_order: Math.floor(Date.now() / 1000),
              updated_by: "User",
            }),
          });
          toast("已重新放回待发队列");
          await loadState();
        } catch (err) {
          toast("重回队列失败：" + (err?.message || err));
          btn.disabled = false;
        }
      };
    });
    container.querySelectorAll("[data-q-del]").forEach((btn) => {
      btn.onclick = async () => {
        if (editingQueueItemId === btn.dataset.qDel) {
          editingQueueItemId = null;
          editingQueueDraft = null;
        }
        await api("/api/cooperation/queue/" + encodeURIComponent(btn.dataset.qDel), { method: "DELETE" });
        loadState();
      };
    });

    if (items.some((x) => x.status === "pending") && !autoDrainEnabled) {
      startAutoDrainLoop();
    }
  }

  let autoDrainTimer = null;
  let autoDrainRunning = false;
  let autoDrainEnabled = false;
  let autoDrainTurboMode = false;

  async function autoDrainStep() {
    if (!autoDrainEnabled || autoDrainRunning || editingQueueItemId) return;
    autoDrainRunning = true;
    autoDrainTurboMode = false;
    try {
      const pendingItems = (state.queue || []).filter((x) => x.status === "pending");
      if (!pendingItems.length) {
        autoDrainEnabled = false;
        if (autoDrainTimer) { clearTimeout(autoDrainTimer); autoDrainTimer = null; }
        return;
      }
      const busy = await getDispatchBusyState();
      if (busy.trusted === false) return;

      const openMap = new Map();
      const openList = Array.isArray(busy.sessions) && busy.sessions.length
        ? [...busy.sessions].sort((a, b) => Number(Boolean(b.is_focused)) - Number(Boolean(a.is_focused)))
        : (busy.sessionKey ? [{ session_key: busy.sessionKey, session_title: busy.sessionTitle, busy: busy.geminiBusy, is_focused: true }] : []);
      for (const s of openList) {
        if (s.session_key) openMap.set(s.session_key, s);
      }

      // Group pending items by session_key; prioritize currently open windows first, then background bound sessions
      const sessionKeys = [];
      const seenKeys = new Set();
      for (const s of openList) {
        if (s.session_key && pendingItems.some((x) => (x.session_key || "sess_default") === s.session_key)) {
          sessionKeys.push(s.session_key);
          seenKeys.add(s.session_key);
        }
      }
      for (const item of pendingItems) {
        const k = item.session_key || "sess_default";
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          sessionKeys.push(k);
        }
      }

      const now = Date.now();
      for (const sKey of sessionKeys) {
        const matching = pendingItems.filter((x) => (x.session_key || "sess_default") === sKey);
        if (!matching.length) continue;

        const st = getOrCreateDrainState(sKey);
        if (st.nextCheckAt && now < st.nextCheckAt) continue;

        const localRunningForSession = (state.queue || []).some(
          (x) => x.status === "in_progress" && (x.session_key || "sess_default") === sKey,
        );
        const openSess = openMap.get(sKey);
        const isDefaultFallback = sKey === "sess_default";
        const focusedSess = openList.find((s) => s.is_focused) || openList[0] || null;
        const isBlankNewChat = (title) => {
          const t = String(title || "").trim().toLowerCase();
          return !t || ["默认会话", "当前会话", "gemini", "google gemini", "新会话", "新对话", "new chat"].includes(t);
        };

        // CRITICAL FIX: Never steal focus or switch Gemini.app away when the user is viewing another session (e.g. historical B or New Chat)!
        // Auto-drain only dispatches when the item's bound session is CURRENTLY OPEN in Gemini.app.
        if (!isDefaultFallback && !openSess) {
          st.consecutiveIdle = 0;
          continue;
        }
        // For floating sess_default items, never hijack a freshly opened blank New Chat!
        if (isDefaultFallback && (!focusedSess || isBlankNewChat(focusedSess.session_title))) {
          st.consecutiveIdle = 0;
          continue;
        }

        const anySessionBusy = Boolean(busy.geminiBusy || openList.some((s) => s.busy || s.awaiting_approval || s.composer_has_text));
        if (localRunningForSession || openSess?.busy || openSess?.awaiting_approval || openSess?.composer_has_text || (isDefaultFallback && anySessionBusy)) {
          if (openSess?.busy || openSess?.awaiting_approval || (isDefaultFallback && busy.geminiBusy)) {
            st.seenBusyAfterSend = true;
            // Turbo-watch at 90ms while waiting for active reply to finish (pause turbo when waiting for manual approval)
            if (!openSess?.awaiting_approval) autoDrainTurboMode = true;
          }
          st.consecutiveIdle = 0;
          continue;
        }

        if (st.lastSentAt > 0) {
          const elapsed = now - st.lastSentAt;
          if (!st.seenBusyAfterSend && elapsed < 2200) {
            autoDrainTurboMode = true;
            continue;
          }
          if (elapsed < 220) {
            autoDrainTurboMode = true;
            continue;
          }
        }
        if (openSess || isDefaultFallback) {
          st.consecutiveIdle += 1;
          // 1 quick 90ms re-check after busy->idle transition confirms no approval card popped up (~10x faster than 1200ms!)
          if (st.lastSentAt > 0 && st.consecutiveIdle < 2) {
            autoDrainTurboMode = true;
            continue;
          }
        }

        const target = matching[0];
        const meta = findConversationMetaForSession(sKey, target.session_title);
        const res = await sendPayloadToGemini({
          id: target.id,
          auto_send: true,
          targetSessionKey: isDefaultFallback ? "" : sKey,
          targetSessionTitle: target.session_title || meta?.title || "",
          targetConvId: target.gemini_conv_id || meta?.gemini_conv_id || "",
          checkBusyAfterSwitch: true,
        });
        if (res && res.pasted) {
          st.lastSentAt = Date.now();
          st.lastSentItemId = target.id;
          st.seenBusyAfterSend = false;
          st.consecutiveIdle = 0;
          st.nextCheckAt = 0;
          const remaining = Math.max(0, matching.length - 1);
          const sessLabel = target.session_title ? ("[" + target.session_title + "] ") : "";
          toast(
            remaining > 0
              ? (sessLabel + "已自动发送下一条（本会话剩余 " + remaining + " 条）")
              : (sessLabel + "已自动发送本会话最后一条排队消息"),
          );
          await loadQueueOnly();
          await refreshDispatchStatusIndicator();
          break;
        } else if (res && res.target_busy) {
          if (!res.composer_has_text) {
            st.seenBusyAfterSend = true;
          }
          st.consecutiveIdle = 0;
          st.nextCheckAt = now + (res.composer_has_text ? 2000 : 1200);
        } else if (res && res.session_mismatch) {
          st.consecutiveIdle = 0;
          st.nextCheckAt = now + 3000;
        }
      }
    } catch {
      // Keep autoDrainTimer alive on transient errors so no queued item is ever abandoned
    } finally {
      autoDrainRunning = false;
    }
  }

  function scheduleNextAutoDrainTick() {
    if (autoDrainTimer) {
      clearTimeout(autoDrainTimer);
      autoDrainTimer = null;
    }
    if (!autoDrainEnabled) return;
    const delayMs = autoDrainTurboMode ? 90 : 550;
    autoDrainTimer = setTimeout(async () => {
      autoDrainTimer = null;
      if (!autoDrainEnabled) return;
      if (!isSubmittingQueue) {
        await autoDrainStep();
      }
      scheduleNextAutoDrainTick();
    }, delayMs);
  }

  function startAutoDrainLoop() {
    autoDrainEnabled = true;
    autoDrainTurboMode = true;
    if (autoDrainTimer) {
      clearTimeout(autoDrainTimer);
      autoDrainTimer = null;
    }
    autoDrainTimer = setTimeout(async () => {
      autoDrainTimer = null;
      if (!autoDrainEnabled) return;
      if (!isSubmittingQueue) {
        await autoDrainStep();
      }
      scheduleNextAutoDrainTick();
    }, 30);
  }

  setInterval(() => {
    const qView = document.getElementById("view-queue");
    if (qView && qView.classList.contains("active") && !document.hidden) {
      refreshDispatchStatusIndicator();
    }
  }, 5000);

  function callNativePasteGlobal(opts) {
    return new Promise((resolve) => {
      const reqId = "np_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const imgs = Array.isArray(opts.imagesBase64) ? opts.imagesBase64.filter(Boolean) : [];
      const timeoutMs = imgs.length > 0 ? Math.max(18000, 12000 + imgs.length * 4500) : 12000;
      const timer = setTimeout(() => {
        nativePasteWaitersGlobal.delete(reqId);
        resolve({ ok: true, copied: true, pasted: false, hint: "已复制到剪贴板，可直接切到 Gemini 按 ⌘V" });
      }, timeoutMs);
      nativePasteWaitersGlobal.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      const msg = {
        reqId,
        text: opts.text || "",
        autoSend: Boolean(opts.autoSend),
        checkBusyAfterSwitch: opts.checkBusyAfterSwitch !== false,
        createNewChat: Boolean(opts.createNewChat),
      };
      if (imgs.length) {
        msg.imagesBase64 = imgs;
        msg.imageBase64 = imgs[0];
      } else if (opts.imageBase64) {
        msg.imageBase64 = opts.imageBase64;
        msg.imagesBase64 = [opts.imageBase64];
      }
      const detectedMention = detectLeadingMention(msg.text);
      if (detectedMention) {
        msg.leadingMention = detectedMention;
        rememberMention(detectedMention);
      }
      if (opts.targetSessionKey) msg.targetSessionKey = opts.targetSessionKey;
      if (opts.targetSessionTitle) msg.targetSessionTitle = opts.targetSessionTitle;
      if (opts.targetConvId) msg.targetConvId = opts.targetConvId;
      window.webkit.messageHandlers.pasteToGemini.postMessage(msg);
    });
  }

  async function sendPayloadToGemini(payload) {
    const hasNativeBridge = Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pasteToGemini);
    if (!hasNativeBridge) {
      return api("/api/cooperation/queue/send-to-gemini", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    }
    let textToSend = payload.text || "";
    let imagesToSend = Array.isArray(payload.imagesBase64)
      ? payload.imagesBase64.filter(Boolean)
      : (payload.imageBase64 ? [payload.imageBase64] : []);
    let item = null;
    if (!textToSend && !imagesToSend.length) {
      const prep = await api("/api/cooperation/queue/send-to-gemini", {
        method: "POST",
        body: JSON.stringify({ ...payload, skip_paste: true }),
      });
      item = prep.item || null;
      textToSend = prep.text || "";
      imagesToSend = Array.isArray(prep.images_base64) && prep.images_base64.length
        ? prep.images_base64
        : (prep.image_base64 ? [prep.image_base64] : []);
      if (!textToSend && !imagesToSend.length) return { ok: true, item: null, copied: false, pasted: false };
    }
    const nativeRes = await callNativePasteGlobal({
      text: textToSend,
      autoSend: payload.auto_send,
      imagesBase64: imagesToSend,
      targetSessionKey: payload.targetSessionKey || "",
      targetSessionTitle: payload.targetSessionTitle || "",
      targetConvId: payload.targetConvId || "",
      createNewChat: Boolean(payload.createNewChat),
      checkBusyAfterSwitch: payload.checkBusyAfterSwitch !== false,
    });
    // If native paste did not paste (e.g. target busy or session mismatch), revert queue item back to pending so nothing is lost
    if (item && item.id && !nativeRes.pasted) {
      try {
        await api("/api/cooperation/queue/" + encodeURIComponent(item.id), {
          method: "PATCH",
          body: JSON.stringify({ status: "pending", updated_by: "User" }),
        });
      } catch {}
    }
    return { ...nativeRes, item };
  }

  async function submitQueueInput() {
    const inputEl = document.getElementById("queueInput");
    const rawVal = (inputEl?.value || "").trim();
    const val = window.__COOPERATION_HUD__?.composeFinalMessage
      ? window.__COOPERATION_HUD__.composeFinalMessage(rawVal)
      : rawVal;
    const imgsPayload = pendingImageAttachments.map((im) => ({ base64: im.base64, name: im.name }));
    const imgsB64 = imgsPayload.map((im) => im.base64);
    if (!val && !imgsB64.length) {
      toast("请输入内容，或直接 ⌘V 粘贴/拖入图片");
      return;
    }

    // 0ms Millisecond-Level Instant UI Response: clear composer & unlock next input IMMEDIATELY!
    const targetModeSnap = { ...selectedQueueTarget };
    inputEl.value = "";
    clearQueueImages();
    inputEl.focus();

    const enqueueForTarget = async (targetInfo, reasonToast) => {
      await api("/api/cooperation/queue", {
        method: "POST",
        body: JSON.stringify({
          content: val,
          session_key: targetInfo.session_key || "sess_default",
          session_title: targetInfo.session_title || "默认会话",
          gemini_conv_id: targetInfo.gemini_conv_id || "",
          images: imgsPayload,
        }),
      });
      window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, targetInfo.session_key || "sess_default").catch?.(() => {});
      toast(reasonToast);
      await loadState();
      if (!autoDrainEnabled) startAutoDrainLoop();
    };

    // If another send is currently mid-flight in JS, immediately enqueue behind it to guarantee zero merge & zero lag!
    if (isSubmittingQueue) {
      const target = resolveQueueTargetSession();
      await enqueueForTarget(target, "⏳ 上一条正在推送，已排入队列防止两条消息合并");
      return;
    }

    isSubmittingQueue = true;
    // Insert 0ms optimistic visual row so user sees instant "推送中…" feedback
    const optimisticId = "opt_" + Date.now();
    const resolvedPreviewTarget = targetModeSnap.mode === "new"
      ? { session_key: "sess_new", session_title: "新建对话", gemini_conv_id: "" }
      : resolveQueueTargetSession();
    const optimisticItem = {
      id: optimisticId,
      content: val,
      status: "in_progress",
      session_key: resolvedPreviewTarget.session_key || "sess_default",
      session_title: resolvedPreviewTarget.session_title || "默认会话",
      gemini_conv_id: resolvedPreviewTarget.gemini_conv_id || "",
      has_image: imgsPayload.length > 0,
      image_count: imgsPayload.length,
      images: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    state.queue = [optimisticItem, ...(state.queue || [])];
    renderQueue(true);
    const clearOptimistic = () => {
      state.queue = (state.queue || []).filter((x) => x.id !== optimisticId);
      renderQueue(true);
    };

    try {
      // Case 1: Explicit new Gemini conversation — immediate dispatch
      if (targetModeSnap.mode === "new") {
        toast("⚡ 正在新建会话并推送…");
        const res = await sendPayloadToGemini({
          text: val,
          auto_send: autoSendEnabled,
          imagesBase64: imgsB64,
          createNewChat: true,
          checkBusyAfterSwitch: false,
        });
        clearOptimistic();
        window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, res.session_key || "sess_default").catch?.(() => {});
        selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
        renderQueueTargetSelect();
        toast(res.pasted ? ("✓ 已新建会话并送达" + (res.elapsed_ms ? (" (" + res.elapsed_ms + "ms)") : "")) : (res.hint || "已复制到剪贴板"));
        setTimeout(() => { getDispatchBusyState({ includeSidebar: true }).catch(() => {}); }, 900);
        return;
      }

      const isExplicitSession = targetModeSnap.mode === "session" && (targetModeSnap.session_key || targetModeSnap.session_title);

      // Case 2: Explicit target conversation
      if (isExplicitSession) {
        const target = {
          session_key: targetModeSnap.session_key || "sess_default",
          session_title: targetModeSnap.session_title || "默认会话",
          gemini_conv_id: targetModeSnap.gemini_conv_id || "",
        };
        const st = getOrCreateDrainState(target.session_key);
        const inPostSendGrace = st.lastSentAt > 0 && !st.seenBusyAfterSend && (Date.now() - st.lastSentAt < 2400);
        const openSess = openGeminiSessions.get(target.session_key);
        const hasPendingOrRunning = (state.queue || []).some(
          (x) => x.id !== optimisticId && (x.status === "pending" || x.status === "in_progress") && x.session_key === target.session_key,
        );
        if (hasPendingOrRunning || inPostSendGrace || openSess?.busy) {
          clearOptimistic();
          await enqueueForTarget(
            target,
            inPostSendGrace
              ? ("[" + target.session_title + "] 上一条刚发出，已自动入队防止合并")
              : ("[" + target.session_title + "] " + (openSess?.busy ? "正在回复中" : "队列尚有前置任务") + "，已入队等待自动发送"),
          );
          return;
        }
        const res = await sendPayloadToGemini({
          text: val,
          auto_send: autoSendEnabled,
          imagesBase64: imgsB64,
          targetSessionKey: target.session_key,
          targetSessionTitle: target.session_title,
          targetConvId: target.gemini_conv_id || "",
          checkBusyAfterSwitch: true,
        });
        clearOptimistic();
        if (res && res.pasted) {
          st.lastSentAt = Date.now();
          st.seenBusyAfterSend = false;
          st.consecutiveIdle = 0;
          window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, target.session_key).catch?.(() => {});
          toast("✓ 已送达「" + target.session_title + "」" + (res.elapsed_ms ? (" (" + res.elapsed_ms + "ms)") : ""));
          refreshDispatchStatusIndicator().catch(() => {});
          return;
        }
        if (res && (res.target_busy || res.session_mismatch)) {
          await enqueueForTarget(
            target,
            res.target_busy
              ? ("[" + target.session_title + "] 正在回复中，已排入队列，完成后自动发送")
              : (res.hint || ("[" + target.session_title + "] 暂未切到目标窗口，已安全入队")),
          );
          return;
        }
        toast(res?.hint || "已复制到剪贴板");
        return;
      }

      // Case 3: Follow current Gemini conversation
      const curKey = currentGeminiSession.key || "";
      const effectiveCurKey = curKey || "sess_default";
      const curSt = getOrCreateDrainState(effectiveCurKey);
      const inCurPostSendGrace = curSt.lastSentAt > 0 && !curSt.seenBusyAfterSend && (Date.now() - curSt.lastSentAt < 2400);
      const curOpenSess = openGeminiSessions.get(effectiveCurKey);
      const hasPendingInCurrent = (state.queue || []).some(
        (x) => x.id !== optimisticId && (x.status === "pending" || x.status === "in_progress") && (x.session_key || "sess_default") === effectiveCurKey,
      );
      if (hasPendingInCurrent || inCurPostSendGrace || curOpenSess?.busy) {
        clearOptimistic();
        const target = resolveQueueTargetSession();
        await enqueueForTarget(
          target,
          inCurPostSendGrace
            ? ("[" + target.session_title + "] 上一条刚发出，已自动入队防止合并")
            : ("[" + target.session_title + "] " + (curOpenSess?.busy ? "回复中" : "队列有前置任务") + "，已入队等待自动发送"),
        );
        return;
      }

      const res = await sendPayloadToGemini({
        text: val,
        auto_send: autoSendEnabled,
        imagesBase64: imgsB64,
        checkBusyAfterSwitch: true,
      });
      clearOptimistic();
      if (res && res.target_busy) {
        const meta = findConversationMetaForSession(res.session_key || curKey, res.session_title || currentGeminiSession.title);
        const busyTarget = {
          session_key: res.session_key || curKey || "sess_default",
          session_title: res.session_title || currentGeminiSession.title || "默认会话",
          gemini_conv_id: meta?.gemini_conv_id || "",
        };
        await enqueueForTarget(busyTarget, "[" + busyTarget.session_title + "] 回复中，已加入队列等待自动发送");
        return;
      }
      const sentKey = res?.session_key || curKey || "sess_default";
      if (res && res.pasted && sentKey) {
        const st = getOrCreateDrainState(sentKey);
        st.lastSentAt = Date.now();
        st.seenBusyAfterSend = false;
        st.consecutiveIdle = 0;
      }
      window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, sentKey).catch?.(() => {});
      toast(res.pasted ? ("✓ 已送达 Gemini" + (res.elapsed_ms ? (" (" + res.elapsed_ms + "ms)") : "")) : (res.hint || "已复制到剪贴板"));
      refreshDispatchStatusIndicator().catch(() => {});
    } catch (err) {
      clearOptimistic();
      if (inputEl && !inputEl.value) inputEl.value = rawVal;
      toast("发送失败：" + err.message);
    } finally {
      isSubmittingQueue = false;
    }
  }

  document.getElementById("btnAddQueueSingle").onclick = () => submitQueueInput();

  document.getElementById("btnClearSentQueue").onclick = async () => {
    const res = await api("/api/cooperation/queue/clear", { method: "POST", body: JSON.stringify({ mode: "sent" }) });
    toast("已清理 " + res.cleared + " 条已完成指令");
    loadState();
  };

  // ===== PREVIEW (FOLDER BROWSER + SPLIT PANE + CLIPBOARD + MERMAID + KATEX + PDF / PNG / SVG) =====
  const PREVIEW_FOLDER_KEY = "cooperation_preview_folder_v1";
  const PREVIEW_SPLIT_KEY = "cooperation_preview_split_v1";
  const PREVIEW_OUTLINE_KEY = "cooperation_preview_outline_v1";
  let previewFolderState = {
    dir: (() => { try { return localStorage.getItem(PREVIEW_FOLDER_KEY) || ""; } catch { return ""; } })(),
    name: "",
    files: [],
  };
  const openedPreviewFiles = []; // [{ id, name, content }]

  function updatePreviewFolderUi() {
    const lbl = document.getElementById("previewFolderLabel");
    const btn = document.getElementById("btnPickPreviewFolder");
    const clr = document.getElementById("btnClearPreviewFolder");
    if (previewFolderState.dir) {
      const shortName = previewFolderState.name || previewFolderState.dir.split("/").filter(Boolean).pop() || previewFolderState.dir;
      if (lbl) lbl.textContent = shortName;
      if (btn) btn.title = "当前文件夹：" + previewFolderState.dir + "（点击切换其他文件夹）";
      if (clr) clr.style.display = "inline-flex";
    } else {
      if (lbl) lbl.textContent = "选文件夹";
      if (btn) btn.title = "选择本地文件夹，把目录内所有可读文件列到右侧下拉框方便切换";
      if (clr) clr.style.display = "none";
    }
  }

  function renderExportSelect(selectedValue = "") {
    const sel = document.getElementById("exportSelect");
    if (!sel) return;
    const exported = state.conversations.filter((c) => c.export_path);
    const current = selectedValue || sel.value;
    const parts = [];
    const fList = previewFolderState.dir && Array.isArray(previewFolderState.files) ? previewFolderState.files : [];
    const shortName = previewFolderState.dir
      ? (previewFolderState.name || previewFolderState.dir.split("/").filter(Boolean).pop() || "当前文件夹")
      : "";

    if (previewFolderState.dir) {
      parts.push('<option value="">— 文件夹：' + esc(shortName) + '（' + fList.length + ' 个文件）—</option>');
    } else if (openedPreviewFiles.length || exported.length) {
      parts.push('<option value="">— 切换已打开文件 / 导出会话（或拖入文档）—</option>');
    } else {
      parts.push('<option value="">— 点击左侧「打开文件」「选文件夹」或直接拖入文档 —</option>');
    }

    if (openedPreviewFiles.length) {
      parts.push(
        '<optgroup label="最近打开的本地文件 (' + openedPreviewFiles.length + ')">' +
          openedPreviewFiles.map((f) => '<option value="mem::' + esc(f.id) + '">' + esc(f.name) + '</option>').join("") +
        '</optgroup>'
      );
    }
    if (fList.length) {
      parts.push(
        '<optgroup label="文件夹：' + esc(shortName) + ' (' + fList.length + ')">' +
          fList.map((f) => '<option value="file::' + esc(f.abs_path) + '">' + esc(f.rel) + '</option>').join("") +
        '</optgroup>'
      );
    }
    if (exported.length) {
      parts.push(
        '<optgroup label="已导出会话 (' + exported.length + ')">' +
          exported.map((c) => '<option value="' + esc(c.id) + '">' + esc(c.title) + ' (' + esc(c.export_path.split("/").pop()) + ')</option>').join("") +
        '</optgroup>'
      );
    }
    sel.innerHTML = parts.join("");
    if (current && Array.from(sel.options).some((o) => o.value === current)) {
      sel.value = current;
    }
    updatePreviewFolderUi();
  }

  async function openDroppedOrPickedFile(file) {
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) {
      toast("文件「" + file.name + "」超过 3 MB，暂不支持直接预览");
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const probe = new Uint8Array(buf.slice(0, Math.min(4096, buf.byteLength)));
      for (let i = 0; i < probe.length; i += 1) {
        if (probe[i] === 0) {
          toast("「" + file.name + "」是二进制文件，暂不支持文本预览");
          return;
        }
      }
      const text = new TextDecoder("utf-8").decode(buf);
      const existing = openedPreviewFiles.find((x) => x.name === file.name);
      let entry;
      if (existing) {
        existing.content = text;
        entry = existing;
      } else {
        entry = { id: "local_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6), name: file.name, content: text };
        openedPreviewFiles.unshift(entry);
        if (openedPreviewFiles.length > 20) openedPreviewFiles.pop();
      }
      document.getElementById("mdInput").value = text;
      renderExportSelect("mem::" + entry.id);
      await renderMarkdownPreview();
      toast("已打开：" + file.name);
    } catch (err) {
      toast("读取文件失败：" + (err?.message || err));
    }
  }

  async function loadLocalFileIntoPreview(absPath) {
    try {
      const data = await api("/api/cooperation/preview/read-file?path=" + encodeURIComponent(absPath));
      document.getElementById("mdInput").value = data.content || "";
      await renderMarkdownPreview();
      toast("已加载：" + (data.name || absPath.split("/").pop()));
    } catch (err) {
      toast("读取文件失败：" + err.message);
    }
  }

  async function loadPreviewFolder(dirPath, { silent = false, autoLoadFirst = false } = {}) {
    if (!dirPath) {
      previewFolderState = { dir: "", name: "", files: [] };
      try { localStorage.removeItem(PREVIEW_FOLDER_KEY); } catch {}
      renderExportSelect();
      return;
    }
    try {
      const data = await api("/api/cooperation/preview/list-dir?dir=" + encodeURIComponent(dirPath));
      previewFolderState = {
        dir: data.dir || dirPath,
        name: data.name || dirPath.split("/").filter(Boolean).pop() || dirPath,
        files: Array.isArray(data.files) ? data.files : [],
      };
      try { localStorage.setItem(PREVIEW_FOLDER_KEY, previewFolderState.dir); } catch {}
      renderExportSelect();
      if (!silent) {
        toast("已选择文件夹「" + previewFolderState.name + "」（共 " + previewFolderState.files.length + " 个可读文件）");
      }
      if (autoLoadFirst && previewFolderState.files.length) {
        const first = previewFolderState.files[0];
        const sel = document.getElementById("exportSelect");
        if (sel) sel.value = "file::" + first.abs_path;
        await loadLocalFileIntoPreview(first.abs_path);
      }
    } catch (err) {
      if (!silent) toast("读取文件夹失败：" + err.message);
      if (silent) {
        previewFolderState = { dir: "", name: "", files: [] };
        renderExportSelect();
      }
    }
  }

  function refreshPreviewFolderIfSelected(silent = true) {
    if (previewFolderState.dir) {
      loadPreviewFolder(previewFolderState.dir, { silent, autoLoadFirst: false });
    }
  }

  async function pickPreviewFolder() {
    try {
      let picked = null;
      if (typeof window.__COOPERATION_HUD__?.pickLocalFolder === "function") {
        picked = await window.__COOPERATION_HUD__.pickLocalFolder({
          initialPath: previewFolderState.dir || "",
          prompt: "选择文件夹（将其中的 Markdown / 文本 / 代码文件列到下拉框切换）",
          autoActivate: false,
        });
      } else {
        const res = await api("/api/cooperation/workspace/pick-folder", {
          method: "POST",
          body: JSON.stringify({
            initial_path: previewFolderState.dir || "",
            prompt: "选择文件夹（将其中的 Markdown / 文本 / 代码文件列到下拉框切换）",
            auto_activate: false,
          }),
        });
        picked = { cancelled: Boolean(res.cancelled || !res.path), path: res.path || "" };
      }
      if (!picked || picked.cancelled || !picked.path) return;
      await loadPreviewFolder(picked.path, { silent: false, autoLoadFirst: true });
    } catch (err) {
      toast("选择文件夹失败：" + err.message);
    }
  }

  document.getElementById("btnOpenPreviewFile")?.addEventListener("click", () => {
    const inp = document.getElementById("previewFileInput");
    if (inp) {
      inp.value = "";
      inp.click();
    }
  });
  document.getElementById("previewFileInput")?.addEventListener("change", (e) => {
    const f = e.target.files?.[0];
    if (f) openDroppedOrPickedFile(f);
    e.target.value = "";
  });

  // Drag & drop any text/Markdown file directly onto the preview workspace
  const previewDropZone = document.getElementById("previewSplit");
  if (previewDropZone) {
    let dragDepth = 0;
    previewDropZone.addEventListener("dragenter", (e) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files")) {
        e.preventDefault();
        dragDepth += 1;
        previewDropZone.classList.add("is-drop-target");
      }
    });
    previewDropZone.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }
    });
    previewDropZone.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) previewDropZone.classList.remove("is-drop-target");
    });
    previewDropZone.addEventListener("drop", (e) => {
      dragDepth = 0;
      previewDropZone.classList.remove("is-drop-target");
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        e.preventDefault();
        openDroppedOrPickedFile(files[0]);
      }
    });
  }

  document.getElementById("btnPickPreviewFolder")?.addEventListener("click", pickPreviewFolder);
  document.getElementById("btnClearPreviewFolder")?.addEventListener("click", () => {
    loadPreviewFolder("");
    toast("已取消文件夹筛选");
  });
  updatePreviewFolderUi();
  if (previewFolderState.dir) {
    loadPreviewFolder(previewFolderState.dir, { silent: true, autoLoadFirst: false });
  }

  async function loadExportedIntoPreview(convId) {
    try {
      const data = await api("/api/cooperation/conversations/" + encodeURIComponent(convId) + "/export-content");
      document.getElementById("mdInput").value = data.content || "";
      document.querySelector('[data-tab="preview"]')?.click();
      renderMarkdownPreview();
      toast("已加载导出文件");
    } catch (err) {
      toast("读取导出文件失败：" + err.message);
    }
  }

  document.getElementById("exportSelect").onchange = (e) => {
    const val = e.target.value;
    if (!val) return;
    if (val.startsWith("mem::")) {
      const id = val.slice("mem::".length);
      const found = openedPreviewFiles.find((x) => x.id === id);
      if (found) {
        document.getElementById("mdInput").value = found.content || "";
        renderMarkdownPreview();
      }
    } else if (val.startsWith("file::")) {
      loadLocalFileIntoPreview(val.slice("file::".length));
    } else {
      loadExportedIntoPreview(val);
    }
  };

  // Interactive split-pane (drag ratio + direct collapse/expand arrows)
  let previewSplitState = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PREVIEW_SPLIT_KEY) || "null");
      if (saved && typeof saved === "object") {
        const ratio = Math.max(18, Math.min(82, Number(saved.ratio) || 48));
        const mode = ["split", "right-only", "left-only"].includes(saved.mode) ? saved.mode : "split";
        return { ratio, mode };
      }
    } catch {}
    return { ratio: 48, mode: "split" };
  })();

  function applyPreviewSplitState() {
    const splitEl = document.getElementById("previewSplit");
    if (!splitEl) return;
    splitEl.style.setProperty("--split-pct", previewSplitState.ratio.toFixed(1) + "%");
    splitEl.setAttribute("data-pane-mode", previewSplitState.mode);
    const leftBtn = document.getElementById("btnHidePreviewLeft");
    const rightBtn = document.getElementById("btnHidePreviewRight");
    if (leftBtn) {
      const isLeftOnly = previewSplitState.mode === "left-only";
      leftBtn.title = isLeftOnly ? "展开右侧展示框" : "隐藏左侧输入框";
      leftBtn.setAttribute("aria-label", leftBtn.title);
    }
    if (rightBtn) {
      const isRightOnly = previewSplitState.mode === "right-only";
      rightBtn.title = isRightOnly ? "展开左侧输入框" : "隐藏右侧展示框";
      rightBtn.setAttribute("aria-label", rightBtn.title);
    }
    try { localStorage.setItem(PREVIEW_SPLIT_KEY, JSON.stringify(previewSplitState)); } catch {}
  }

  applyPreviewSplitState();

  document.getElementById("btnHidePreviewLeft")?.addEventListener("pointerdown", (e) => e.stopPropagation());
  document.getElementById("btnHidePreviewRight")?.addEventListener("pointerdown", (e) => e.stopPropagation());
  document.getElementById("btnHidePreviewLeft")?.addEventListener("click", (e) => {
    e.stopPropagation();
    previewSplitState.mode = previewSplitState.mode === "left-only" ? "split" : "right-only";
    applyPreviewSplitState();
  });
  document.getElementById("btnHidePreviewRight")?.addEventListener("click", (e) => {
    e.stopPropagation();
    previewSplitState.mode = previewSplitState.mode === "right-only" ? "split" : "left-only";
    applyPreviewSplitState();
  });

  const previewSplitterEl = document.getElementById("previewSplitter");
  if (previewSplitterEl) {
    previewSplitterEl.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      previewSplitState.mode = "split";
      previewSplitState.ratio = 50;
      applyPreviewSplitState();
    });
    previewSplitterEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      if (previewSplitState.mode !== "split") return;
      const splitEl = document.getElementById("previewSplit");
      if (!splitEl) return;
      e.preventDefault();
      splitEl.classList.add("is-dragging");
      previewSplitterEl.setPointerCapture?.(e.pointerId);
      const rect = splitEl.getBoundingClientRect();
      const onMove = (ev) => {
        if (rect.width <= 0) return;
        const pct = ((ev.clientX - rect.left) / rect.width) * 100;
        previewSplitState.ratio = Math.max(18, Math.min(82, pct));
        splitEl.style.setProperty("--split-pct", previewSplitState.ratio.toFixed(1) + "%");
      };
      const onUp = () => {
        splitEl.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        applyPreviewSplitState();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  // Collapsible outline toggle (collapsed by default so editor + preview fill 100% area)
  function applyPreviewOutlineOpen(isOpen) {
    const el = document.getElementById("previewOutline");
    const btn = document.getElementById("btnTogglePreviewOutline");
    if (el) el.classList.toggle("is-collapsed", !isOpen);
    if (btn) btn.classList.toggle("primary", Boolean(isOpen));
    try { localStorage.setItem(PREVIEW_OUTLINE_KEY, isOpen ? "1" : "0"); } catch {}
  }
  applyPreviewOutlineOpen((() => { try { return localStorage.getItem(PREVIEW_OUTLINE_KEY) === "1"; } catch { return false; } })());
  document.getElementById("btnTogglePreviewOutline")?.addEventListener("click", () => {
    const el = document.getElementById("previewOutline");
    applyPreviewOutlineOpen(Boolean(el?.classList.contains("is-collapsed")));
  });

  let _mdInputRenderTimer = null;
  document.getElementById("mdInput")?.addEventListener("input", () => {
    if (_mdInputRenderTimer) clearTimeout(_mdInputRenderTimer);
    _mdInputRenderTimer = setTimeout(() => { renderMarkdownPreview(); }, 180);
  });
  document.getElementById("mdInput")?.addEventListener("paste", () => {
    setTimeout(() => { renderMarkdownPreview(); }, 20);
  });

  document.getElementById("btnReadClipboard").onclick = async () => {
    try {
      const res = await api("/api/cooperation/clipboard");
      if (!res.text || !res.text.trim()) return toast("当前剪贴板为空");
      document.getElementById("mdInput").value = res.text;
      await renderMarkdownPreview();
      toast("已读取剪贴板并完成渲染");
    } catch (err) {
      toast("读取剪贴板失败：" + err.message);
    }
  };

  function fallbackMarkdownToHtml(md) {
    const lines = String(md || "").split("\\n");
    const out = [];
    let inCode = false;
    let codeLang = "";
    let codeBuf = [];
    for (const line of lines) {
      if (line.startsWith("\`\`\`")) {
        if (!inCode) {
          inCode = true;
          codeLang = line.slice(3).trim();
          codeBuf = [];
        } else {
          out.push('<pre><code class="language-' + esc(codeLang) + '">' + esc(codeBuf.join("\\n")) + "</code></pre>");
          inCode = false;
        }
        continue;
      }
      if (inCode) { codeBuf.push(line); continue; }
      if (/^###\\s+/.test(line)) out.push("<h3>" + esc(line.replace(/^###\\s+/, "")) + "</h3>");
      else if (/^##\\s+/.test(line)) out.push("<h2>" + esc(line.replace(/^##\\s+/, "")) + "</h2>");
      else if (/^#\\s+/.test(line)) out.push("<h1>" + esc(line.replace(/^#\\s+/, "")) + "</h1>");
      else if (!line.trim()) out.push("<br/>");
      else out.push("<p>" + esc(line) + "</p>");
    }
    return out.join("\\n");
  }

  async function renderMarkdownPreview() {
    let md = String(document.getElementById("mdInput").value || "").replace(/\\r\\n?/g, "\\n");
    const out = document.getElementById("mdOutput");

    // Protect fenced code blocks & inline code BEFORE extracting LaTeX so shell variables ($HOME / $1) never turn into math!
    const codeTokens = [];
    const protectCode = (src) => {
      let s = src.replace(/(\`\`\`[\\s\\S]*?\`\`\`)/g, (m) => {
        const idx = codeTokens.length;
        codeTokens.push(m);
        return "@@CODE_PROTECT_" + idx + "@@";
      });
      s = s.replace(/(\`[^\`\\n]+\`)/g, (m) => {
        const idx = codeTokens.length;
        codeTokens.push(m);
        return "@@CODE_PROTECT_" + idx + "@@";
      });
      return s;
    };
    const restoreCode = (src) => src.replace(/@@CODE_PROTECT_(\\d+)@@/g, (_, idx) => codeTokens[Number(idx)] || "");

    const mathTokens = [];
    if (window.katex) {
      md = protectCode(md);
      md = md.replace(/\\$\\$([\\s\\S]+?)\\$\\$/g, (_, tex) => {
        const idx = mathTokens.length;
        try {
          mathTokens.push(katex.renderToString(tex.trim(), { displayMode: true, throwOnError: false }));
        } catch {
          mathTokens.push("<pre>" + esc(tex) + "</pre>");
        }
        return "@@MATH_BLOCK_" + idx + "@@";
      });
      md = md.replace(/(^|[^$\\\\])\\$([^\\s$\\n][^$\\n]*?[^\\s$\\n]|[^\\s$\\n])\\$(?!\\d)/g, (full, pre, tex) => {
        // Avoid mis-parsing currency amounts like "$5 ... $20"
        if (/^\\d+(?:[.,]\\d+)?$/.test(tex.trim())) return full;
        const idx = mathTokens.length;
        try {
          mathTokens.push(katex.renderToString(tex.trim(), { displayMode: false, throwOnError: false }));
        } catch {
          mathTokens.push("<code>" + esc(tex) + "</code>");
        }
        return pre + "@@MATH_BLOCK_" + idx + "@@";
      });
      md = restoreCode(md);
    }

    let html = window.marked ? marked.parse(md, { gfm: true, breaks: true }) : fallbackMarkdownToHtml(md);
    html = html.replace(/@@MATH_BLOCK_(\\d+)@@/g, (_, idx) => mathTokens[Number(idx)] || "");
    out.innerHTML = html;

    const codeBlocks = out.querySelectorAll("pre > code.language-mermaid");
    for (let i = 0; i < codeBlocks.length; i++) {
      const pre = codeBlocks[i].parentElement;
      const div = document.createElement("div");
      div.className = "mermaid";
      div.textContent = codeBlocks[i].textContent;
      pre.replaceWith(div);
    }
    if (window.mermaid && out.querySelector(".mermaid")) {
      try {
        await mermaid.run({ nodes: out.querySelectorAll(".mermaid") });
      } catch (err) {
        console.warn("Mermaid render warning:", err);
      }
    }
    renderPreviewOutline();
    window.__COOPERATION_HUD__?.enhancePreview?.();
  }

  const OUTLINE_STAR_KEY = "gemini_cooperation_outline_stars_v1";
  let outlineStarredOnly = false;
  let lastDeepResearchData = null;

  function loadOutlineStars() {
    try { return new Set(JSON.parse(localStorage.getItem(OUTLINE_STAR_KEY) || "[]")); } catch { return new Set(); }
  }
  function saveOutlineStars(set) {
    try { localStorage.setItem(OUTLINE_STAR_KEY, JSON.stringify([...set].slice(-200))); } catch {}
  }

  function extractDeepResearch(rawMd, renderedEl) {
    const text = String(rawMd || "");
    const thoughts = [];

    // 1) Extract <thought>...</thought> or <details>...</details> reasoning blocks
    const thoughtTagRe = /<(?:thought|thinking)>([\\s\\S]*?)<\\/(?:thought|thinking)>/gi;
    let tm;
    while ((tm = thoughtTagRe.exec(text)) !== null) {
      const body = tm[1].trim();
      if (body) thoughts.push({ title: "思考过程", body: body.slice(0, 1200) });
    }
    const detailsRe = /<details[^>]*>([\\s\\S]*?)<\\/details>/gi;
    let dm;
    while ((dm = detailsRe.exec(text)) !== null) {
      const inner = dm[1].trim();
      const sumMatch = inner.match(/<summary[^>]*>([\\s\\S]*?)<\\/summary>/i);
      const title = sumMatch ? sumMatch[1].replace(/<[^>]+>/g, "").trim() : "折叠研究步骤";
      const body = inner.replace(/<summary[^>]*>[\\s\\S]*?<\\/summary>/i, "").replace(/<[^>]+>/g, "").trim();
      if (body) thoughts.push({ title, body: body.slice(0, 1200) });
    }
    // 2) Extract Markdown sections titled Thinking / Research Plan / 思考过程 / 研究步骤
    const secRe = /^#{1,3}\\s+([^\\n]*(?:思考|推理|研究计划|研究步骤|Research Plan|Thinking|Reasoning)[^\\n]*)\\n([\\s\\S]*?)(?=\\n#{1,3}\\s+|\\s*$)/gim;
    let sm;
    while ((sm = secRe.exec(text)) !== null) {
      const title = sm[1].trim();
      const body = sm[2].trim();
      if (body) thoughts.push({ title, body: body.slice(0, 1200) });
    }

    // 3) Extract all reference sources (Markdown links, rendered anchors, and bare URLs)
    const sourcesMap = new Map();
    const addSource = (href, label) => {
      const cleanUrl = String(href || "").trim().replace(/[),.;:!?]+$/, "");
      if (!/^https?:\\/\\//i.test(cleanUrl)) return;
      if (sourcesMap.has(cleanUrl)) return;
      let host = "";
      try { host = new URL(cleanUrl).hostname.replace(/^www\\./, ""); } catch {}
      const cleanLabel = String(label || "").trim() || host || cleanUrl.slice(0, 48);
      sourcesMap.set(cleanUrl, { url: cleanUrl, label: cleanLabel, host });
    };

    const mdLinkRe = /\\[([^\\]]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g;
    let lm;
    while ((lm = mdLinkRe.exec(text)) !== null) {
      addSource(lm[2], lm[1]);
    }
    if (renderedEl) {
      renderedEl.querySelectorAll('a[href^="http"]').forEach((a) => {
        addSource(a.getAttribute("href"), a.textContent);
      });
    }
    const bareUrlRe = /(?:^|[\\s(（\\[【])(https?:\\/\\/[^\\s)）\\]】"'<>]+)/g;
    let um;
    while ((um = bareUrlRe.exec(text)) !== null) {
      addSource(um[1], "");
    }
    const sources = [...sourcesMap.values()];

    // 4) Extract images, Mermaid diagrams, and display formulas
    const images = [];
    const imgRe = /!\\[([^\\]]*)\\]\\(([^)]+)\\)/g;
    let im;
    while ((im = imgRe.exec(text)) !== null) {
      images.push({ alt: im[1].trim() || "image", src: im[2].trim() });
    }
    const mermaidCount = (text.match(/\`\`\`mermaid\\b/gi) || []).length;
    const formulaCount = (text.match(/\\$\\$[\\s\\S]+?\\$\\$/g) || []).length;

    return { thoughts, sources, images, mermaidCount, formulaCount };
  }

  function renderDeepResearchPanel(forceShow = false) {
    const panel = document.getElementById("deepResearchPanel");
    if (!panel) return;
    const rawMd = document.getElementById("mdInput")?.value || "";
    const out = document.getElementById("mdOutput");
    const data = extractDeepResearch(rawMd, out);
    lastDeepResearchData = data;

    if (!forceShow && panel.style.display === "none") return;
    panel.style.display = "flex";

    const thoughtsHtml = data.thoughts.length
      ? data.thoughts.map((t, i) =>
          '<div style="font-size:11px;line-height:1.45;padding:4px 0;border-bottom:1px dashed var(--border);">' +
          '<div style="font-weight:600;color:var(--text);">' + (i + 1) + '. ' + esc(t.title) + '</div>' +
          '<div style="color:var(--muted);white-space:pre-wrap;margin-top:2px;">' + esc(t.body.slice(0, 220)) + (t.body.length > 220 ? '…' : '') + '</div>' +
          '</div>'
        ).join("")
      : '<div class="card-meta">未检测到 &lt;thought&gt; / &lt;details&gt; 或“思考过程 / 研究步骤”段落</div>';

    const sourcesHtml = data.sources.length
      ? data.sources.slice(0, 25).map((s, i) =>
          '<a class="outline-source-link" href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(s.url) + '">' +
          (i + 1) + '. ' + esc(s.label) + (s.host ? ' <span style="color:var(--muted);">(' + esc(s.host) + ')</span>' : '') +
          '</a>'
        ).join("")
      : '<div class="card-meta">正文未检测到外部参考链接</div>';

    const assetsSummary = [
      'Mermaid 图表：<b>' + data.mermaidCount + '</b>',
      '图片资产：<b>' + data.images.length + '</b>',
      '块级公式：<b>' + data.formulaCount + '</b>',
    ].join(' · ');

    panel.innerHTML =
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
        '<div style="font-size:12.5px;font-weight:600;">Deep Research 结构化提取 · ' +
          '<span class="card-meta" style="font-weight:400;">思考 ' + data.thoughts.length + ' 段 / 来源 ' + data.sources.length + ' 条 / 图表 ' + (data.mermaidCount + data.images.length) + ' 项</span>' +
        '</div>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
          '<button id="btnAppendSourcesMd" class="btn xs" type="button">追加来源清单到正文</button>' +
          '<button id="btnCopyResearchSources" class="btn xs" type="button">复制来源清单</button>' +
          '<button id="btnPanelExportBundle" class="btn xs primary" type="button">' + ICON_PACKAGE + '<span>导出带图归档包</span></button>' +
          '<button id="btnCloseResearchPanel" class="btn xs" type="button">收起</button>' +
        '</div>' +
      '</div>' +
      '<div class="research-grid">' +
        '<div class="research-box"><div class="research-box-title"><span class="research-box-heading">' + ICON_LAYERS + '<span>思考与研究过程</span></span><span>' + data.thoughts.length + '</span></div>' + thoughtsHtml + '</div>' +
        '<div class="research-box"><div class="research-box-title"><span class="research-box-heading">' + ICON_LINK + '<span>参考来源清单</span></span><span>' + data.sources.length + '</span></div>' + sourcesHtml + '</div>' +
        '<div class="research-box"><div class="research-box-title"><span class="research-box-heading">' + ICON_CHART + '<span>图表与视觉资产</span></span><span>' + (data.mermaidCount + data.images.length + data.formulaCount) + '</span></div>' +
          '<div style="font-size:11.5px;color:var(--preview-sub);line-height:1.6;">' + assetsSummary + '</div>' +
          '<div class="card-meta">点击「导出带图归档包」将自动把 Mermaid SVG、正文图片与 sources.json 打包到 ~/Documents/GeminiExports（含 ZIP）。</div>' +
        '</div>' +
      '</div>';

    document.getElementById("btnCloseResearchPanel").onclick = () => {
      panel.style.display = "none";
    };
    document.getElementById("btnCopyResearchSources").onclick = async () => {
      if (!data.sources.length) return toast("当前没有可复制的参考来源");
      const listText = data.sources.map((s, i) => (i + 1) + ". [" + s.label + "](" + s.url + ")").join("\\n");
      await copyText(listText);
      toast("已复制 " + data.sources.length + " 条参考来源");
    };
    document.getElementById("btnAppendSourcesMd").onclick = async () => {
      if (!data.sources.length) return toast("当前没有可追加的参考来源");
      const inp = document.getElementById("mdInput");
      const block = "\\n\\n## 参考来源\\n\\n" + data.sources.map((s, i) => (i + 1) + ". [" + s.label + "](" + s.url + ")").join("\\n") + "\\n";
      inp.value = (inp.value || "").trimEnd() + block;
      await renderMarkdownPreview();
      toast("已将 " + data.sources.length + " 条参考来源追加到正文末尾");
    };
    document.getElementById("btnPanelExportBundle").onclick = () => exportResearchBundle();
  }

  async function exportResearchBundle() {
    const rawMd = document.getElementById("mdInput")?.value || "";
    if (!rawMd.trim()) return toast("请先加载或粘贴内容再导出归档包");
    await renderMarkdownPreview();
    const out = document.getElementById("mdOutput");
    const data = extractDeepResearch(rawMd, out);
    const mermaidSvgs = [...out.querySelectorAll(".mermaid svg")].map((svg) => svg.outerHTML);
    const firstHeading = rawMd.match(/^#\s+(.+)$/m);
    const title = firstHeading ? firstHeading[1].trim() : ("gemini-research-" + new Date().toISOString().slice(0, 10));

    toast("正在打包正文、来源清单与图片/SVG 资产...");
    try {
      const res = await api("/api/cooperation/preview/export-bundle", {
        method: "POST",
        body: JSON.stringify({
          title,
          markdown: rawMd,
          sources: data.sources,
          thoughts: data.thoughts,
          mermaid_svgs: mermaidSvgs,
        }),
      });
      toast("归档包已保存（含 " + res.asset_count + " 个图表/图片资产）: " + (res.zip_path || res.dir_path).split("/").pop());
    } catch (err) {
      toast("导出归档包失败：" + err.message);
    }
  }

  function renderPreviewOutline() {
    const outlineEl = document.getElementById("previewOutline");
    const out = document.getElementById("mdOutput");
    if (!outlineEl || !out) return;

    const stars = loadOutlineStars();
    const turnPattern = /^(?:用户|你|提问|问题|User|You|Prompt|Question|Q\\d+|Turn\\s*\\d+|第\\s*\\d+\\s*轮)\\s*[:：\\-—]?/i;
    const nodes = [];
    let turnNum = 0;

    // Scan headings AND conversation turn markers in document order
    out.querySelectorAll("h1, h2, h3, p, blockquote").forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const text = (el.textContent || "").trim().replace(/\\s+/g, " ");
      if (!text) return;

      if (tag === "h1" || tag === "h2" || tag === "h3") {
        const isTurn = turnPattern.test(text);
        if (isTurn) turnNum += 1;
        nodes.push({
          el,
          lv: Number(tag.slice(1)) || 1,
          text,
          isTurn,
          turnIndex: isTurn ? turnNum : 0,
        });
      } else if ((tag === "p" || tag === "blockquote") && text.length <= 240 && turnPattern.test(text)) {
        // Avoid duplicating if parent blockquote already matched
        if (tag === "p" && el.closest("blockquote")) return;
        turnNum += 1;
        nodes.push({
          el,
          lv: 1,
          text,
          isTurn: true,
          turnIndex: turnNum,
        });
      }
    });

    const researchData = extractDeepResearch(document.getElementById("mdInput")?.value || "", out);
    lastDeepResearchData = researchData;
    const sources = researchData.sources;

    const visibleNodes = nodes
      .map((n, idx) => {
        const hid = "md-sec-" + idx;
        n.el.id = hid;
        const starKey = n.text.slice(0, 60);
        return { ...n, hid, starKey, isStarred: stars.has(starKey) };
      })
      .filter((n) => !outlineStarredOnly || n.isStarred);

    const starredCount = nodes.filter((n) => stars.has(n.text.slice(0, 60))).length;

    let html =
      '<div class="outline-head">' +
        '<span class="outline-head-title">' + ICON_PIN + '<span>时间轴 (' + nodes.length + ')</span></span>' +
        '<button id="btnToggleOutlineStarFilter" class="outline-filter-btn ' + (outlineStarredOnly ? "active" : "") + '" type="button" title="仅显示已星标的重点节点">' + ICON_STAR_ON + '<span>' + starredCount + '</span></button>' +
      '</div>';

    if (!visibleNodes.length) {
      html += '<div class="card-meta" style="padding:4px 0;">' +
        (outlineStarredOnly ? '暂无星标重点（点击节点右侧星标即可收藏）' : '暂无标题或对话轮次节点（支持 # 标题及「用户：/ User:」自动解析）') +
        '</div>';
    } else {
      html += '<div class="outline-list">' + visibleNodes.map((n) => {
        return '<div class="outline-item lv-' + n.lv + (n.isTurn ? " is-turn" : "") + (n.isStarred ? " starred" : "") + '" data-scroll-id="' + n.hid + '" title="' + esc(n.text) + '">' +
          '<span class="outline-dot"></span>' +
          (n.isTurn ? '<span class="outline-turn-tag">Q' + n.turnIndex + '</span>' : '') +
          '<span class="outline-label">' + esc(n.text) + '</span>' +
          '<button class="outline-star" type="button" data-star-key="' + esc(n.starKey) + '" title="星标重点">' + (n.isStarred ? ICON_STAR_ON : ICON_STAR_OFF) + '</button>' +
          '</div>';
      }).join("") + '</div>';
    }

    if (sources.length) {
      html += '<div class="outline-sources">' +
        '<div class="outline-head" style="border-bottom:none;padding-bottom:2px;"><span class="outline-head-title">' + ICON_LINK + '<span>来源 (' + sources.length + ')</span></span>' +
        '<button id="btnCopyOutlineSources" class="btn xs" type="button">复制</button></div>' +
        sources.slice(0, 12).map((s, idx) =>
          '<a class="outline-source-link" href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer" title="' + esc(s.url) + '">' + (idx + 1) + '. ' + esc(s.label) + '</a>'
        ).join("") +
        '</div>';
    }

    outlineEl.innerHTML = html;

    const filterBtn = document.getElementById("btnToggleOutlineStarFilter");
    if (filterBtn) {
      filterBtn.onclick = () => {
        outlineStarredOnly = !outlineStarredOnly;
        renderPreviewOutline();
      };
    }

    const syncActiveDot = () => {
      const boxRect = out.getBoundingClientRect();
      let activeId = visibleNodes[0]?.hid || "";
      for (const n of visibleNodes) {
        const r = n.el.getBoundingClientRect();
        if (r.top - boxRect.top <= 48) {
          activeId = n.hid;
        }
      }
      outlineEl.querySelectorAll("[data-scroll-id]").forEach((row) => {
        row.classList.toggle("active", row.dataset.scrollId === activeId);
      });
    };
    out.onscroll = syncActiveDot;
    syncActiveDot();

    outlineEl.querySelectorAll("[data-scroll-id]").forEach((row) => {
      row.onclick = (e) => {
        if (e.target && e.target.closest("[data-star-key]")) return;
        const target = document.getElementById(row.dataset.scrollId);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          outlineEl.querySelectorAll("[data-scroll-id]").forEach((r) => r.classList.toggle("active", r === row));
        }
      };
    });
    outlineEl.querySelectorAll("[data-star-key]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const k = btn.dataset.starKey;
        const next = loadOutlineStars();
        if (next.has(k)) next.delete(k);
        else next.add(k);
        saveOutlineStars(next);
        renderPreviewOutline();
      };
    });
    const copySrcBtn = document.getElementById("btnCopyOutlineSources");
    if (copySrcBtn) {
      copySrcBtn.onclick = async () => {
        const listText = sources.map((s, idx) => (idx + 1) + ". [" + s.label + "](" + s.url + ")").join("\\n");
        await copyText(listText);
        toast("已复制 " + sources.length + " 条参考来源");
      };
    }
    renderDeepResearchPanel(false);
  }

  function cleanGeminiMarkdown(raw) {
    let s = String(raw || "");
    let fixes = 0;
    const beforeZero = s;
    s = s.replace(/[\\u200B-\\u200D\\uFEFF]/g, "");
    if (s !== beforeZero) fixes += 1;

    // Normalize LaTeX \\[...\\] and \\(...\\) to $$...$$ and $...$
    const beforeTex = s;
    s = s.replace(/\\\\\\[([\\s\\S]+?)\\\\\\]/g, (_, inner) => "$$" + inner.trim() + "$$");
    s = s.replace(/\\\\\\((.+?)\\\\\\)/g, (_, inner) => "$" + inner.trim() + "$");
    if (s !== beforeTex) fixes += 1;

    // Fix Gemini CJK bold quirks like **「文字」** or **文字：** adjacent to CJK punctuation
    const beforeBold = s;
    s = s.replace(/\\*\\*\\s+([^\\n*]+?)\\s+\\*\\*/g, "**$1**");
    s = s.replace(/([\\u4e00-\\u9fa5])\\*\\*([「『（《【“‘][^\\n*]+?[」』）》】”’])\\*\\*/g, "$1 **$2**");
    s = s.replace(/\\*\\*([^\\n*]+?[：:，,。！？!?])\\*\\*([\\u4e00-\\u9fa5])/g, "**$1** $2");
    if (s !== beforeBold) fixes += 1;

    // Collapse excessive blank lines & normalize CRLF
    const beforeSpace = s;
    s = s.replace(/\\r\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
    if (s !== beforeSpace) fixes += 1;

    return { text: s, fixes };
  }

  async function copyWordMathContent() {
    const raw = document.getElementById("mdInput").value || "";
    if (!raw.trim()) return toast("请先输入或读取包含公式的内容");
    if (!window.katex) return toast("离线状态下 KaTeX 未加载，无法转换 MathML");

    let formulaCount = 0;
    const toMathMl = (tex, displayMode) => {
      formulaCount += 1;
      try {
        const rendered = katex.renderToString(tex.trim(), { output: "mathml", displayMode, throwOnError: false });
        const m = rendered.match(/<math[\\s\\S]*?<\\/math>/i);
        return m ? m[0] : rendered;
      } catch {
        return esc(tex);
      }
    };

    const mathTokens = [];
    let body = raw
      .replace(/\\$\\$([\\s\\S]+?)\\$\\$/g, (_, tex) => {
        const idx = mathTokens.length;
        mathTokens.push('<p>' + toMathMl(tex, true) + '</p>');
        return "@@WORD_MATH_" + idx + "@@";
      })
      .replace(/(^|[^$])\\$([^\\n$]+?)\\$/g, (_, pre, tex) => {
        const idx = mathTokens.length;
        mathTokens.push(toMathMl(tex, false));
        return pre + "@@WORD_MATH_" + idx + "@@";
      });

    if (formulaCount === 0) {
      return toast("当前内容中未检测到 $...$ 或 $$...$$ 公式");
    }

    let html = window.marked ? marked.parse(body) : fallbackMarkdownToHtml(body);
    html = html.replace(/@@WORD_MATH_(\\d+)@@/g, (_, idx) => mathTokens[Number(idx)] || "");
    const fullHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>' + html + '</body></html>';
    const plainMathMl = mathTokens.map((m) => m.replace(/^<p>|<\\/p>$/g, "")).join("\\n\\n");

    try {
      if (navigator.clipboard && window.ClipboardItem) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/html": new Blob([fullHtml], { type: "text/html" }),
            "text/plain": new Blob([plainMathMl], { type: "text/plain" }),
          }),
        ]);
        toast("已复制 Word 可编辑公式（共 " + formulaCount + " 处 MathML），直接粘贴到 Word 即可");
        return;
      }
    } catch {}
    await copyText(plainMathMl);
    toast("已复制 " + formulaCount + " 处 MathML 公式源码，可直接粘贴到 Word");
  }

  document.getElementById("btnCleanMd").onclick = async () => {
    const inp = document.getElementById("mdInput");
    const { text, fixes } = cleanGeminiMarkdown(inp.value);
    inp.value = text;
    await renderMarkdownPreview();
    toast(fixes > 0 ? ("已清洗并修复 " + fixes + " 类 Markdown/公式格式问题") : "格式已规范，无需清洗");
  };
  document.getElementById("btnCopyWordMath").onclick = copyWordMathContent;
  document.getElementById("btnDeepResearch").onclick = async () => {
    await renderMarkdownPreview();
    const panel = document.getElementById("deepResearchPanel");
    if (panel && panel.style.display !== "none") {
      panel.style.display = "none";
    } else {
      renderDeepResearchPanel(true);
    }
  };
  document.getElementById("btnExportBundle").onclick = () => exportResearchBundle();

  document.getElementById("btnCopyMd").onclick = async () => {
    await copyText(document.getElementById("mdInput").value);
    toast("已复制 Markdown");
  };
  document.getElementById("btnExportPdf").onclick = async () => {
    await renderMarkdownPreview();
    window.print();
  };
  document.getElementById("btnExportPng").onclick = async () => {
    if (!window.html2canvas) return toast("离线状态下 html2canvas 未加载，请改用导出 PDF");
    await renderMarkdownPreview();
    toast("正在生成高清长图...");
    try {
      const canvas = await html2canvas(document.getElementById("mdOutput"), {
        backgroundColor: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#F2EDE2",
        scale: 2,
        useCORS: true,
        logging: false,
      });
      const a = document.createElement("a");
      a.href = canvas.toDataURL("image/png");
      a.download = "gemini-preview-" + new Date().toISOString().slice(0, 10) + ".png";
      a.click();
      toast("已导出高清长图 PNG");
    } catch (err) {
      toast("导出长图失败：" + err.message);
    }
  };
  document.getElementById("btnExportSvg").onclick = () => {
    const svg = document.querySelector("#mdOutput .mermaid svg");
    if (!svg) return toast("当前预览中没有 Mermaid 图表");
    const blob = new Blob([svg.outerHTML], { type: "image/svg+xml;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "gemini-diagram.svg";
    a.click();
    toast("已导出 SVG");
  };

  // ===== SYNC / TAKEOUT / EXPORT DIR SETTINGS =====
  function updateLiveSyncUi(connected) {
    sseConnected = Boolean(connected);
    const pill = document.getElementById("btnSyncPill");
    const dot = document.getElementById("sseDot");
    const pillText = document.getElementById("sseStatusText");
    const dlgDot = document.getElementById("syncLiveDot");
    const dlgVal = document.getElementById("syncLiveStatusVal");
    if (pill) {
      pill.style.display = sseConnected ? "none" : "inline-flex";
      pill.classList.toggle("disconnected", !sseConnected);
    }
    if (dot) dot.classList.toggle("live", sseConnected);
    if (pillText) pillText.textContent = sseConnected ? "已连接" : "已断开 · 重连中";
    if (dlgDot) dlgDot.classList.toggle("live", sseConnected);
    if (dlgVal) dlgVal.textContent = sseConnected ? "已连接（本机实时生效）" : "连接中断，正在重连…";
    const mcpDot = document.getElementById("mcpTabLiveDot");
    const mcpText = document.getElementById("mcpTabLiveText");
    if (mcpDot) mcpDot.classList.toggle("live", sseConnected);
    if (mcpText) mcpText.textContent = sseConnected ? "MCP 实时在线" : "重连中…";
  }

  const MCP_AI_GUIDE_PROMPTS = [
    {
      id: "local_task",
      title: "1. 本地 Gemini「任务（Task）」模式接入提示词",
      text: "请帮我为本地 Gemini 桌面端配置 mac-mcp-server（stdio 模式）：\\n1. 仅在 Gemini 的「任务（Task）」模式下调用本地 MCP 工具（对话模式不会触发）；\\n2. 将 MAC_MCP_ALLOWED_DIRS 限制在我的开发工作区目录；\\n3. 帮我生成对应的 MCP JSON 配置并验证连接状态。",
    },
    {
      id: "remote_https",
      title: "2. 远程网络 / 公网 HTTPS 域名（OAuth）配置提示词",
      text: "我需要在网页版 gemini.google.com 或远程网络中使用本机 Mac MCP Server，请按双端口隔离架构帮我配置：\\n1. 先帮我配置并启动公网 HTTPS 域名隧道（ngrok 固定域名 / Cloudflare Tunnel / Tailscale Funnel），将公网 HTTPS 流量转发到 127.0.0.1:3847；\\n2. 确认本机协作面板（127.0.0.1:3848）物理隔离绝不暴露公网；\\n3. 指导我在连接器中填写 https://<我的公网域名>/mcp 并完成 OAuth 授权。",
    },
    {
      id: "security_pin",
      title: "3. 工作区白名单与首次写操作 PIN 门禁检查提示词",
      text: "请调用 mac_mcp_doctor 检查当前 Mac MCP Server 的工作区允许目录（MAC_MCP_ALLOWED_DIRS）、工具权限档位（MAC_MCP_TOOL_PROFILE）以及首次写操作 6 位本地 PIN 门禁状态，确保安全边界已生效。",
    },
  ];

  let mcpFeatureEnabled = false;

  function applyMcpFeatureUi(enabled) {
    mcpFeatureEnabled = Boolean(enabled);
    const mcpTabBtn = document.querySelector('.tab-btn[data-tab="mcp"]');
    if (mcpTabBtn) {
      mcpTabBtn.style.display = mcpFeatureEnabled ? "" : "none";
    }
    const chk = document.getElementById("chkMcpFeatureEnabled");
    if (chk) chk.checked = mcpFeatureEnabled;
    const badge = document.getElementById("mcpFeatureStateBadge");
    if (badge) {
      badge.textContent = mcpFeatureEnabled ? "已开启" : "已关闭";
      badge.style.color = mcpFeatureEnabled ? "var(--ok)" : "";
    }
    if (!mcpFeatureEnabled && document.getElementById("view-mcp")?.classList.contains("active")) {
      document.querySelector('.tab-btn[data-tab="quota"]')?.click();
    }
  }

  async function syncMcpFeatureSetting() {
    try {
      const settings = await api("/api/cooperation/settings");
      applyMcpFeatureUi(Boolean(settings?.mcp_enabled));
    } catch {}
  }

  async function saveMcpFeatureEnabled(enabled) {
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ mcp_enabled: Boolean(enabled) }),
      });
      const nextOn = Boolean(res?.settings?.mcp_enabled);
      applyMcpFeatureUi(nextOn);
      toast(nextOn ? "✓ 已开启 Mac MCP 扩展能力，顶部已显示 MCP 标签页" : "✓ 已关闭 Mac MCP 扩展能力，MCP 标签页已隐藏");
    } catch (err) {
      applyMcpFeatureUi(mcpFeatureEnabled);
      toast("保存 MCP 开关失败：" + (err?.message || err));
    }
  }

  function renderMcpGuidePrompts() {
    const listEl = document.getElementById("mcpGuidePromptsList");
    if (!listEl) return;
    listEl.innerHTML = MCP_AI_GUIDE_PROMPTS.map((item, idx) =>
      '<div class="mcp-guide-prompt-card">' +
        '<div class="mcp-guide-prompt-head">' +
          '<span class="mcp-guide-prompt-title">' + esc(item.title) + '</span>' +
          '<div style="display:flex;align-items:center;gap:5px;">' +
            '<button type="button" class="btn xs" data-mcp-copy-prompt="' + idx + '">复制提示词</button>' +
            '<button type="button" class="btn xs primary" data-mcp-queue-prompt="' + idx + '">填入队列</button>' +
          '</div>' +
        '</div>' +
        '<pre class="mcp-guide-prompt-text">' + esc(item.text) + '</pre>' +
      '</div>'
    ).join("");

    listEl.querySelectorAll("[data-mcp-copy-prompt]").forEach((btn) => {
      btn.onclick = async () => {
        const item = MCP_AI_GUIDE_PROMPTS[Number(btn.dataset.mcpCopyPrompt)];
        if (!item) return;
        await copyText(item.text);
        toast("已复制 AI 配置提示词");
      };
    });

    listEl.querySelectorAll("[data-mcp-queue-prompt]").forEach((btn) => {
      btn.onclick = () => {
        const item = MCP_AI_GUIDE_PROMPTS[Number(btn.dataset.mcpQueuePrompt)];
        if (!item) return;
        document.getElementById("mcpEnableGuideDialog")?.close();
        document.getElementById("syncDialog")?.close();
        const queueTabBtn = document.querySelector('.tab-btn[data-tab="queue"]');
        if (queueTabBtn) queueTabBtn.click();
        const input = document.getElementById("queueInput");
        if (input) {
          input.value = item.text;
          input.focus();
        }
        toast("已填入发送框，可直接发送给 AI");
      };
    });
  }

  function openMcpEnableGuideModal({ confirmMode = true } = {}) {
    const dlg = document.getElementById("mcpEnableGuideDialog");
    if (!dlg) return;
    renderMcpGuidePrompts();
    const titleEl = document.getElementById("mcpGuideDialogTitle");
    if (titleEl) {
      titleEl.textContent = confirmMode ? "开启 Mac MCP 扩展能力 · 使用须知" : "Mac MCP 接入说明与 AI 配置提示词";
    }
    const cancelBtn = document.getElementById("btnCancelMcpEnable");
    const confirmBtn = document.getElementById("btnConfirmMcpEnable");
    if (cancelBtn) cancelBtn.style.display = confirmMode ? "" : "none";
    if (confirmBtn) {
      confirmBtn.textContent = confirmMode ? "确认开启 MCP 能力" : (mcpFeatureEnabled ? "完成" : "开启 MCP 能力");
      confirmBtn.dataset.mode = confirmMode ? "confirm" : (mcpFeatureEnabled ? "close" : "confirm");
    }
    dlg.showModal();
  }

  const chkMcpFeature = document.getElementById("chkMcpFeatureEnabled");
  if (chkMcpFeature) {
    chkMcpFeature.addEventListener("change", () => {
      const wantEnable = Boolean(chkMcpFeature.checked);
      if (wantEnable) {
        // Revert visual toggle until user confirms in the reminder dialog
        chkMcpFeature.checked = false;
        openMcpEnableGuideModal({ confirmMode: true });
      } else {
        saveMcpFeatureEnabled(false);
      }
    });
  }

  document.getElementById("btnOpenMcpGuide")?.addEventListener("click", () => {
    openMcpEnableGuideModal({ confirmMode: false });
  });

  document.getElementById("btnCloseMcpGuideTop")?.addEventListener("click", () => {
    document.getElementById("mcpEnableGuideDialog")?.close();
    applyMcpFeatureUi(mcpFeatureEnabled);
  });

  document.getElementById("btnCancelMcpEnable")?.addEventListener("click", () => {
    document.getElementById("mcpEnableGuideDialog")?.close();
    applyMcpFeatureUi(mcpFeatureEnabled);
  });

  document.getElementById("btnConfirmMcpEnable")?.addEventListener("click", async (e) => {
    const mode = e.currentTarget?.dataset?.mode || "confirm";
    document.getElementById("mcpEnableGuideDialog")?.close();
    if (mode === "confirm") {
      await saveMcpFeatureEnabled(true);
    }
  });

  // ===== UPDATES CHECK & 3-STEP ONBOARDING WIZARD =====
  let onbCurrentStep = 1;
  let lastUpdateDownloadUrl = "";
  let onbAutoPromptChecked = false;
  const nativePermWaiters = new Map();
  const nativeUpdateWaiters = new Map();

  function renderPermBadge(el, state, label) {
    if (!el) return;
    el.className = "onb-perm-badge " + (state === "ok" ? "ok" : (state === "danger" ? "danger" : "warn"));
    const dotCls = state === "ok" ? "ok" : (state === "danger" ? "danger" : "warn");
    el.innerHTML = '<span class="ink-dot ' + dotCls + '"></span><span>' + esc(label) + '</span>';
  }

  function applyPermissionsStatus(payload) {
    if (!payload || typeof payload !== "object") return;
    const isNative = Boolean(payload.isNativeApp);
    if (payload.appVersion) {
      const verBadge = document.getElementById("appVersionBadge");
      if (verBadge) verBadge.textContent = "v" + String(payload.appVersion).replace(/^v/, "");
    }
    const axBadge = document.getElementById("onbAxBadge");
    if (!isNative) {
      renderPermBadge(axBadge, "warn", "浏览器模式");
    } else if (payload.accessibility) {
      renderPermBadge(axBadge, "ok", "已授权");
    } else {
      renderPermBadge(axBadge, "warn", "未授权");
    }
    const axBtn = document.getElementById("btnOnbOpenAx");
    if (axBtn) axBtn.textContent = payload.accessibility ? "打开辅助功能设置" : "去系统设置开启辅助功能";

    const notifBadge = document.getElementById("onbNotifBadge");
    const ns = String(payload.notifications || "");
    if (!isNative) {
      renderPermBadge(notifBadge, "warn", "浏览器模式");
    } else if (ns === "authorized" || ns === "provisional") {
      renderPermBadge(notifBadge, "ok", ns === "provisional" ? "临时授权" : "已授权");
    } else if (ns === "denied") {
      renderPermBadge(notifBadge, "danger", "已在系统关闭");
    } else {
      renderPermBadge(notifBadge, "warn", "待授权");
    }
  }

  window.__onNativePermissionsStatus = (reqId, payload) => {
    applyPermissionsStatus(payload || {});
    if (reqId && nativePermWaiters.has(reqId)) {
      const fn = nativePermWaiters.get(reqId);
      nativePermWaiters.delete(reqId);
      fn(payload || {});
    }
  };

  async function requestNativePermissionsRefresh({ triggerBtn = null, feedbackScope = "" } = {}) {
    const origText = triggerBtn ? triggerBtn.textContent : "";
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "检测中…";
    }
    const finishFeedback = (res) => {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText || "重新检测";
      }
      if (!feedbackScope) return;
      if (res?.isNativeApp === false) {
        toast("当前在浏览器中运行，请在原生 App 浮窗中检测权限");
        return;
      }
      if (feedbackScope === "ax") {
        toast(res?.accessibility ? "✓ 检测完成：辅助功能已授权" : "✓ 检测完成：辅助功能尚未开启（请在系统设置中勾选）");
      } else if (feedbackScope === "notif") {
        const st = String(res?.notifications || "notDetermined");
        if (st === "authorized" || st === "provisional") {
          toast("✓ 检测完成：系统通知已授权");
        } else if (st === "denied") {
          toast("✓ 检测完成：系统通知未开启（未开启时将自动使用原生 App 图标浮窗提醒）");
        } else {
          toast("✓ 检测完成：系统通知待授权");
        }
      }
    };
    const handler = window.webkit?.messageHandlers?.getPermissionsStatus;
    if (!handler) {
      applyPermissionsStatus({ isNativeApp: false });
      finishFeedback({ isNativeApp: false });
      return { isNativeApp: false };
    }
    const reqId = "perm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
    const res = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        nativePermWaiters.delete(reqId);
        resolve({ ok: false });
      }, 4000);
      nativePermWaiters.set(reqId, (p) => {
        clearTimeout(timer);
        resolve(p);
      });
      handler.postMessage({ reqId });
    });
    finishFeedback(res);
    return res;
  }

  function renderUpdateCheckResult(res) {
    const banner = document.getElementById("appUpdateStatusBanner");
    const txt = document.getElementById("appUpdateStatusText");
    const notes = document.getElementById("appUpdateStatusNotes");
    const dlBtn = document.getElementById("btnOpenUpdateDownload");
    if (!banner || !txt) return;
    banner.style.display = "flex";
    const hasUpdate = Boolean(res?.has_update);
    banner.classList.toggle("has-update", hasUpdate);
    txt.textContent = String(res?.message || (hasUpdate ? "发现新版本" : "已是最新版本"));
    const noteStr = String(res?.notes || "").trim();
    if (notes) {
      if (noteStr && hasUpdate) {
        notes.textContent = noteStr;
        notes.style.display = "block";
      } else {
        notes.style.display = "none";
      }
    }
    const targetUrl = String(res?.download_url || res?.releases_url || "").trim();
    lastUpdateDownloadUrl = targetUrl;
    if (dlBtn) {
      dlBtn.style.display = hasUpdate && targetUrl ? "" : "none";
      dlBtn.textContent = hasUpdate ? ("下载 v" + String(res?.latest_version || "").replace(/^v/, "") + " ↗") : "前往 Releases ↗";
    }
  }

  window.__onNativeUpdateCheckResult = (reqId, payload) => {
    renderUpdateCheckResult(payload || {});
    if (reqId && nativeUpdateWaiters.has(reqId)) {
      const fn = nativeUpdateWaiters.get(reqId);
      nativeUpdateWaiters.delete(reqId);
      fn(payload || {});
    }
  };

  async function runCheckAppUpdates() {
    const btn = document.getElementById("btnCheckAppUpdates");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "检查中…";
    }
    try {
      const nativeHandler = window.webkit?.messageHandlers?.checkForUpdates;
      if (nativeHandler) {
        const reqId = "upd_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
        const res = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            nativeUpdateWaiters.delete(reqId);
            resolve(null);
          }, 12000);
          nativeUpdateWaiters.set(reqId, (p) => {
            clearTimeout(timer);
            resolve(p);
          });
          nativeHandler.postMessage({ reqId });
        });
        if (res) {
          renderUpdateCheckResult(res);
          if (res.message) toast(res.message);
          return;
        }
      }
      const res = await api("/api/cooperation/updates/check");
      renderUpdateCheckResult(res);
      toast(res?.message || "检查更新完成");
    } catch (err) {
      renderUpdateCheckResult({ has_update: false, message: "检查更新失败：" + (err?.message || err) });
      toast("检查更新失败：" + (err?.message || err));
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "检查更新";
      }
    }
  }

  function applyAutoUpdateSettingUi(enabled) {
    const on = enabled !== false;
    const c1 = document.getElementById("chkAutoCheckUpdates");
    const c2 = document.getElementById("chkOnbAutoUpdate");
    if (c1) c1.checked = on;
    if (c2) c2.checked = on;
  }

  function applyAutoHotUpdateSettingUi(enabled) {
    const on = enabled !== false && enabled !== "0";
    const c = document.getElementById("chkAutoHotUpdate");
    if (c) c.checked = on;
  }

  const nativeHotUpdateWaiters = new Map();
  window.__onNativeHotUpdateResult = (reqId, payload) => {
    const fn = nativeHotUpdateWaiters.get(reqId);
    if (fn) {
      nativeHotUpdateWaiters.delete(reqId);
      fn(payload || { ok: false, error: "无响应" });
    }
  };

  async function runHotUpdateFlow({ silent = false, autoApply = true } = {}) {
    const btn = document.getElementById("btnCheckHotUpdate");
    if (btn && !silent) {
      btn.disabled = true;
      btn.textContent = "检测中…";
    }
    try {
      const info = await api("/api/cooperation/updates/hot");
      if (!info?.has_hot_update) {
        if (info?.needs_shell_upgrade) {
          renderUpdateCheckResult({
            has_update: true,
            message: info.message,
            notes: info.notes,
            download_url: info.releases_url,
          });
          if (!silent) toast(info.message);
        } else if (!silent) {
          renderUpdateCheckResult({ has_update: false, message: info?.message || "已是最新版本" });
          toast(info?.message || "已是最新版本");
        }
        return info;
      }

      const nativeHandler = window.webkit?.messageHandlers?.applyHotUpdate;
      if (!nativeHandler) {
        if (!silent) {
          renderUpdateCheckResult({ has_update: true, message: info.message + "（请在原生 .app 内应用热更新）", download_url: info.releases_url });
          toast("发现热更新，请在原生 Gemini Cooperation.app 内一键应用");
        }
        return info;
      }

      if (!autoApply) {
        renderUpdateCheckResult({ has_update: true, message: info.message, notes: info.notes });
        return info;
      }

      if (btn && !silent) btn.textContent = "更新中…";
      if (!silent) toast("正在下载并校验热更新包（~" + Math.max(1, Math.round((info.size_bytes || 0) / 1024)) + " KB）…");

      const reqId = "hot_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
      const applyRes = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          nativeHotUpdateWaiters.delete(reqId);
          resolve({ ok: false, error: "热更新超时" });
        }, 25000);
        nativeHotUpdateWaiters.set(reqId, (p) => {
          clearTimeout(timer);
          resolve(p);
        });
        nativeHandler.postMessage({
          reqId,
          bundle_url: info.bundle_url,
          sha256: info.sha256,
          version: info.latest_version,
          build: info.latest_build,
        });
      });

      if (applyRes?.ok) {
        toast("✓ 已自动热更新至 v" + info.latest_version + "（免重装生效）");
      } else if (!silent) {
        toast("热更新失败：" + (applyRes?.error || "未知错误"));
      }
      return applyRes;
    } catch (err) {
      if (!silent) toast("热更新检查失败：" + (err?.message || err));
      return null;
    } finally {
      if (btn && !silent) {
        btn.disabled = false;
        btn.textContent = "热更新";
      }
    }
  }

  document.getElementById("chkAutoHotUpdate")?.addEventListener("change", async (e) => {
    const on = Boolean(e.target.checked);
    applyAutoHotUpdateSettingUi(on);
    try {
      await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ auto_hot_update: on }),
      });
      toast(on ? "✓ 已开启自动热更新（免换包）" : "已关闭自动热更新");
    } catch (err) {
      toast("保存热更新设置失败：" + (err?.message || err));
    }
  });
  document.getElementById("btnCheckHotUpdate")?.addEventListener("click", () => {
    runHotUpdateFlow({ silent: false, autoApply: true });
  });

  async function saveAutoUpdateSetting(enabled) {
    const on = Boolean(enabled);
    applyAutoUpdateSettingUi(on);
    try {
      window.webkit?.messageHandlers?.checkForUpdates?.postMessage({ setAutoCheck: on });
    } catch {}
    try {
      await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ auto_check_updates: on }),
      });
      toast(on ? "✓ 已开启自动检查更新" : "✓ 已关闭自动检查更新");
    } catch (err) {
      toast("保存更新设置失败：" + (err?.message || err));
    }
  }

  function setOnboardingStep(step) {
    const MAX_ONB_STEP = 4;
    onbCurrentStep = Math.max(1, Math.min(MAX_ONB_STEP, Number(step) || 1));
    document.querySelectorAll(".onb-step-pill").forEach((pill) => {
      const s = Number(pill.dataset.onbStep);
      pill.classList.toggle("active", s === onbCurrentStep);
      pill.classList.toggle("done", s < onbCurrentStep);
    });
    document.querySelectorAll(".onb-panel").forEach((panel) => {
      const s = Number(panel.dataset.onbPanel);
      panel.classList.toggle("active", s === onbCurrentStep);
    });
    const prevBtn = document.getElementById("btnOnbPrev");
    const nextBtn = document.getElementById("btnOnbNext");
    const finBtn = document.getElementById("btnOnbFinish");
    if (prevBtn) prevBtn.style.visibility = onbCurrentStep > 1 ? "visible" : "hidden";
    if (nextBtn) nextBtn.style.display = onbCurrentStep < MAX_ONB_STEP ? "" : "none";
    if (finBtn) finBtn.style.display = onbCurrentStep === MAX_ONB_STEP ? "" : "none";
  }

  document.querySelectorAll("[data-copy-ext-path]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const extPath = "/Applications/Gemini Cooperation.app/Contents/Resources/extensions/gemini-web-bridge";
      try {
        await navigator.clipboard.writeText(extPath);
        toast("已复制 Chrome 扩展目录路径（DMG 安装版），可直接粘贴到访达前往文件夹 ⌘⇧G");
      } catch {
        toast("扩展路径：" + extPath);
      }
    });
  });

  function openOnboardingWizard(step = 1) {
    const dlg = document.getElementById("onboardingDialog");
    if (!dlg) return;
    document.getElementById("syncDialog")?.close?.();
    setOnboardingStep(step);
    requestNativePermissionsRefresh();
    if (!dlg.open) dlg.showModal();
  }
  window.__openOnboardingWizard = () => openOnboardingWizard(1);

  async function completeOnboarding({ silent = false } = {}) {
    document.getElementById("onboardingDialog")?.close?.();
    try {
      await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ onboarding_completed: true }),
      });
    } catch {}
    if (!silent) toast("✓ 初始引导已完成，按 ⌘⇧G 可随时呼出浮窗");
  }

  document.querySelectorAll(".onb-step-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      setOnboardingStep(Number(pill.dataset.onbStep) || 1);
      requestNativePermissionsRefresh();
    });
  });
  document.getElementById("btnOnbPrev")?.addEventListener("click", () => setOnboardingStep(onbCurrentStep - 1));
  document.getElementById("btnOnbNext")?.addEventListener("click", () => {
    setOnboardingStep(onbCurrentStep + 1);
    requestNativePermissionsRefresh();
  });
  document.getElementById("btnOnbSkipTop")?.addEventListener("click", () => completeOnboarding({ silent: true }));
  document.getElementById("btnOnbFinish")?.addEventListener("click", () => completeOnboarding({ silent: false }));
  document.getElementById("btnReopenOnboarding")?.addEventListener("click", () => openOnboardingWizard(1));

  document.getElementById("btnOnbOpenAx")?.addEventListener("click", () => {
    if (window.webkit?.messageHandlers?.openAccessibilitySettings) {
      window.webkit.messageHandlers.openAccessibilitySettings.postMessage({});
      toast("已打开系统设置 → 辅助功能，开启后切回自动更新状态");
    } else {
      toast("请在系统设置 → 隐私与安全性 → 辅助功能中勾选 Gemini Cooperation");
    }
  });
  document.getElementById("btnOnbRefreshAx")?.addEventListener("click", (e) => {
    requestNativePermissionsRefresh({ triggerBtn: e.currentTarget, feedbackScope: "ax" });
  });

  document.getElementById("btnOnbReqNotif")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (!window.webkit?.messageHandlers?.requestNotificationPermission) {
      toast("请在原生 Gemini Cooperation.app 中授权系统通知");
      return;
    }
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "请求中…";
    const reqId = "notif_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    const res = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        nativePermWaiters.delete(reqId);
        resolve(null);
      }, 5000);
      nativePermWaiters.set(reqId, (p) => {
        clearTimeout(timer);
        resolve(p);
      });
      window.webkit.messageHandlers.requestNotificationPermission.postMessage({ reqId });
    });
    btn.disabled = false;
    btn.textContent = origText;
    const st = String(res?.notifications || "");
    if (st === "authorized" || st === "provisional") {
      toast("✓ 系统通知已授权");
    } else {
      toast("已为你打开「系统设置 → 通知」；未开启系统通知时也会自动使用 App 图标浮窗提醒");
    }
  });
  document.getElementById("btnOnbOpenNotifSettings")?.addEventListener("click", () => {
    if (window.webkit?.messageHandlers?.openNotificationSettings) {
      window.webkit.messageHandlers.openNotificationSettings.postMessage({});
      toast("已打开系统设置 → 通知");
    } else {
      toast("请在系统设置 → 通知中开启 Gemini Cooperation 通知");
    }
  });
  document.getElementById("btnOnbRefreshNotif")?.addEventListener("click", (e) => {
    requestNativePermissionsRefresh({ triggerBtn: e.currentTarget, feedbackScope: "notif" });
  });

  document.getElementById("chkAutoCheckUpdates")?.addEventListener("change", (e) => {
    saveAutoUpdateSetting(Boolean(e.currentTarget.checked));
  });
  document.getElementById("chkOnbAutoUpdate")?.addEventListener("change", (e) => {
    saveAutoUpdateSetting(Boolean(e.currentTarget.checked));
  });
  document.getElementById("btnCheckAppUpdates")?.addEventListener("click", () => runCheckAppUpdates());
  document.getElementById("btnOpenUpdateDownload")?.addEventListener("click", () => {
    if (!lastUpdateDownloadUrl) return;
    if (window.webkit?.messageHandlers?.openExternalUrl) {
      window.webkit.messageHandlers.openExternalUrl.postMessage({ url: lastUpdateDownloadUrl });
    } else {
      window.open(lastUpdateDownloadUrl, "_blank", "noopener");
    }
  });

  async function refreshSyncAndSettings() {
    updateLiveSyncUi(sseConnected);
    try {
      const [info, settings] = await Promise.all([
        api("/api/cooperation/sync/status"),
        api("/api/cooperation/settings"),
      ]);
      applyMcpFeatureUi(Boolean(settings.mcp_enabled));
      applyAutoUpdateSettingUi(settings.auto_check_updates !== false);
      const gitUrl = info.git_repo_url || info.github_repo_url || "";
      const isGitMode = info.mode === "github" || info.mode === "gitee";
      const providerLabel = info.mode === "gitee" ? "Gitee" : "GitHub";
      document.getElementById("syncPathInput").value = gitUrl;
      document.getElementById("exportDirInput").value = settings.export_dir || "";
      document.getElementById("exportDirInput").placeholder = settings.effective_export_dir || "";
      const cloudVal = document.getElementById("syncCloudStatusVal");
      if (cloudVal) {
        if (isGitMode) {
          cloudVal.textContent = info.exists ? (providerLabel + " 快照已就绪") : (providerLabel + " 已配置 · 尚未推送");
        } else {
          cloudVal.textContent = "Git 仓库未配置 · 尚未推送";
        }
      }
      document.getElementById("syncStatusText").textContent = isGitMode
        ? (info.exists
            ? ("上次同步：" + new Date(info.last_modified).toLocaleString() + " · " + gitUrl)
            : ("仓库：" + gitUrl + " · 展开「高级与数据维护」推送快照"))
        : "展开下方「高级与数据维护」填入 GitHub / Gitee 仓库地址后推送";
    } catch (err) {
      const cloudVal = document.getElementById("syncCloudStatusVal");
      if (cloudVal) cloudVal.textContent = "状态检测失败";
      document.getElementById("syncStatusText").textContent = err.message;
    }
  }

  const openSyncModal = () => {
    refreshSyncAndSettings();
    window.__COOPERATION_OPS__?.refreshMcpIdentity?.();
    document.getElementById("syncDialog").showModal();
  };
  document.getElementById("btnOpenSync").onclick = openSyncModal;
  const syncPillBtn = document.getElementById("btnSyncPill");
  if (syncPillBtn) syncPillBtn.onclick = openSyncModal;
  document.getElementById("btnExportJson").onclick = () => {
    window.location.href = "/api/cooperation/export";
    toast("正在下载 JSON 备份");
  };
  document.getElementById("importJsonFile").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const res = await api("/api/cooperation/import", {
        method: "POST",
        body: JSON.stringify(JSON.parse(await file.text())),
      });
      toast("导入完成：提示词 " + res.imported.prompts + " / 文件夹 " + res.imported.folders + " / 会话 " + res.imported.conversations);
      loadState();
    } catch (err) {
      toast("导入失败：" + err.message);
    } finally {
      e.target.value = "";
    }
  };
  document.getElementById("importTakeoutFile").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      toast("正在解析 Takeout 历史记录...");
      const res = await api("/api/cooperation/import/takeout", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, content: await file.text() }),
      });
      toast("Takeout 导入完成：已归档 " + res.imported + " 条历史记录");
      loadState();
    } catch (err) {
      toast("Takeout 导入失败：" + err.message);
    } finally {
      e.target.value = "";
    }
  };
  document.getElementById("btnSaveExportDir").onclick = async () => {
    const val = document.getElementById("exportDirInput").value.trim();
    const res = await api("/api/cooperation/settings", {
      method: "POST",
      body: JSON.stringify({ export_dir: val }),
    });
    toast("默认导出目录已更新：" + res.settings.effective_export_dir);
    refreshSyncAndSettings();
  };
  document.getElementById("btnRebuildFts").onclick = async () => {
    const res = await api("/api/cooperation/search/rebuild", { method: "POST" });
    toast("已完成全文索引重建（共 " + res.indexed + " 条会话）");
  };
  document.getElementById("btnOpenDataDir").onclick = async () => {
    try {
      await api("/api/cooperation/open-dir", { method: "POST", body: JSON.stringify({ target: "data" }) });
      toast("已在 Finder 打开 ~/.gemini-cooperation");
    } catch (err) {
      toast("打开失败：" + err.message);
    }
  };
  document.getElementById("btnSyncPush").onclick = async () => {
    const res = await api("/api/cooperation/sync/push", {
      method: "POST",
      body: JSON.stringify({ path: document.getElementById("syncPathInput").value.trim() || undefined }),
    });
    toast("已推送快照（" + res.counts.prompts + " 提示词 / " + res.counts.conversations + " 会话，已保留滚动备份）");
    refreshSyncAndSettings();
  };
  document.getElementById("btnSyncPull").onclick = async () => {
    const res = await api("/api/cooperation/sync/pull", {
      method: "POST",
      body: JSON.stringify({ path: document.getElementById("syncPathInput").value.trim() || undefined }),
    });
    toast("已合并快照（提示词 " + res.imported.prompts + " / 会话 " + res.imported.conversations + "）");
    loadState();
    refreshSyncAndSettings();
  };

  // ===== LOCAL QUOTA STATUS PILL & USAGE BAR POPOVER =====
  let latestQuotaData = null;

  function quotaBarToneClass(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n)) return "";
    if (n <= 15) return "danger";
    if (n <= 40) return "warn";
    return "ok";
  }

  function renderQuotaPopover(data) {
    const pop = document.getElementById("quotaPopover");
    if (!pop) return;
    if (!data || !data.available) {
      pop.innerHTML = '<div class="card-meta">未检测到本机额度监控服务（:7788）</div>';
      return;
    }
    const pools = Array.isArray(data.pools) ? data.pools : [];
    const poolsHtml = pools.map((p) => {
      const wins = Array.isArray(p.windows) ? p.windows : [];
      let barsHtml = "";
      if (wins.length) {
        barsHtml = wins.map((w) => {
          const pct = Number.isFinite(Number(w.pct)) ? Math.max(0, Math.min(100, Number(w.pct))) : 0;
          const tone = quotaBarToneClass(pct);
          return (
            '<div class="quota-win-row">' +
              '<span style="min-width:62px;">' + esc(w.label || w.kind || "") + '</span>' +
              '<span class="quota-bar-track"><span class="quota-bar-fill ' + tone + '" style="width:' + pct.toFixed(0) + '%;"></span></span>' +
              '<span class="quota-pct-num ' + tone + '" style="min-width:36px;text-align:right;font-weight:700;">' + pct.toFixed(0) + '%</span>' +
            '</div>' +
            (w.reset ? '<div class="quota-pool-sub"><span>' + esc(w.reset) + '</span></div>' : '')
          );
        }).join("");
      } else if (Number.isFinite(Number(p.pct))) {
        const pct = Math.max(0, Math.min(100, Number(p.pct)));
        const tone = quotaBarToneClass(pct);
        barsHtml =
          '<div class="quota-win-row">' +
            '<span class="quota-bar-track"><span class="quota-bar-fill ' + tone + '" style="width:' + pct.toFixed(0) + '%;"></span></span>' +
            '<span class="quota-pct-num ' + tone + '" style="min-width:36px;text-align:right;font-weight:700;">' + pct.toFixed(0) + '%</span>' +
          '</div>';
      }
      return (
        '<div class="quota-pool-row">' +
          '<div class="quota-pool-top">' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(p.title || p.pool) + '</span>' +
            '<span style="color:var(--accent);font-variant-numeric:tabular-nums;flex-shrink:0;">' + esc(p.primary || "") + '</span>' +
          '</div>' +
          barsHtml +
          (p.badge ? '<div class="quota-pool-sub"><span>' + esc(p.badge) + '</span></div>' : '') +
        '</div>'
      );
    }).join("");

    pop.innerHTML =
      '<div class="quota-pop-head">' +
        '<span>📊 本机各模型剩余额度</span>' +
        (data.dashboard_url ? '<a class="link-muted" href="' + esc(data.dashboard_url) + '" target="_blank" rel="noopener">完整面板 ↗</a>' : '') +
      '</div>' +
      (poolsHtml || '<div class="card-meta">' + esc(data.title || data.label) + '</div>');
    window.__COOPERATION_HUD__?.renderQuotaRoutingBanner?.(data);
  }

  const localWakingPools = new Map(); // poolId -> { status, startedAt, finishedAt, message }
  let wakeupTickTimer = null;

  function syncWakeupStatesFromServer(serverStates) {
    if (!serverStates || typeof serverStates !== "object") return;
    const now = Date.now();
    for (const [poolId, st] of Object.entries(serverStates)) {
      if (!st) continue;
      const startedAt = st.started_at ? Date.parse(st.started_at) : now;
      const finishedAt = st.finished_at ? Date.parse(st.finished_at) : 0;
      localWakingPools.set(poolId, {
        status: st.status || "running",
        startedAt: Number.isFinite(startedAt) ? startedAt : now,
        finishedAt: Number.isFinite(finishedAt) ? finishedAt : 0,
        message: st.message || "",
      });
    }
    ensureWakeupTicker();
  }

  function getActiveWakeupState(poolId, serverStates) {
    const now = Date.now();
    const srv = serverStates && serverStates[poolId] ? serverStates[poolId] : null;
    const loc = localWakingPools.get(poolId) || null;
    const st = srv ? {
      status: srv.status,
      startedAt: srv.started_at ? Date.parse(srv.started_at) : (loc?.startedAt || now),
      finishedAt: srv.finished_at ? Date.parse(srv.finished_at) : 0,
      message: srv.message || "",
    } : loc;
    if (!st) return null;
    if (st.status === "running") {
      if (now - st.startedAt > 35000) {
        localWakingPools.delete(poolId);
        return null;
      }
      return st;
    }
    if (st.status === "done" && st.finishedAt && now - st.finishedAt < 18000) {
      return st;
    }
    if (st.status !== "running") {
      localWakingPools.delete(poolId);
    }
    return null;
  }

  function updateRunningWakeButtonsText() {
    let anyRunning = false;
    const now = Date.now();
    document.querySelectorAll("[data-wake-pool]").forEach((btn) => {
      const poolId = btn.dataset.wakePool || "";
      const st = localWakingPools.get(poolId);
      if (st && st.status === "running") {
        anyRunning = true;
        const sec = Math.max(0.1, (now - st.startedAt) / 1000).toFixed(1);
        btn.disabled = true;
        btn.textContent = "唤醒中 " + sec + "s…";
      }
    });
    if (!anyRunning && wakeupTickTimer) {
      clearInterval(wakeupTickTimer);
      wakeupTickTimer = null;
    }
  }

  function ensureWakeupTicker() {
    let anyRunning = false;
    for (const st of localWakingPools.values()) {
      if (st && st.status === "running") { anyRunning = true; break; }
    }
    if (anyRunning && !wakeupTickTimer) {
      wakeupTickTimer = setInterval(updateRunningWakeButtonsText, 200);
    } else if (!anyRunning && wakeupTickTimer) {
      clearInterval(wakeupTickTimer);
      wakeupTickTimer = null;
    }
  }

  const QUOTA_FOLD_KEY = "gemini_cooperation_quota_folds_v1";
  function readQuotaFoldMap() {
    try { return JSON.parse(localStorage.getItem(QUOTA_FOLD_KEY) || "{}") || {}; } catch { return {}; }
  }
  function getQuotaFoldOpen(foldId, defaultOpen = false) {
    const m = readQuotaFoldMap();
    return Object.prototype.hasOwnProperty.call(m, foldId) ? Boolean(m[foldId]) : Boolean(defaultOpen);
  }
  function setQuotaFoldOpen(foldId, isOpen) {
    try {
      const m = readQuotaFoldMap();
      m[foldId] = Boolean(isOpen);
      localStorage.setItem(QUOTA_FOLD_KEY, JSON.stringify(m));
    } catch {}
  }

  const syncHeaderHeightVar = () => {
    const h = document.querySelector("header")?.getBoundingClientRect()?.height;
    if (h && h > 20) document.documentElement.style.setProperty("--header-h", Math.ceil(h) + "px");
  };
  syncHeaderHeightVar();
  window.addEventListener("resize", syncHeaderHeightVar);

  function renderQuotaDashboard(data) {
    const root = document.getElementById("quotaDashboardRoot");
    if (!root) return;
    if (data?.wakeup_states) {
      syncWakeupStatesFromServer(data.wakeup_states);
    }
    if (!data) {
      root.innerHTML = '<div class="empty">正在读取额度数据…</div>';
      return;
    }

    const acct = data.account || { id: "default", label: "", tier: "Google AI Pro", tier_code: "pro", detected_tier: "Google AI Pro", tier_override: "auto", email: "", is_live: true };
    const accountsSummary = Array.isArray(data.accounts_summary) ? data.accounts_summary : [];
    const recommendedAccountId = data.recommended_account_id || "";
    const advice = data.routing_advice || null;
    const agyPools = Array.isArray(data.agy_pools) && data.agy_pools.length
      ? data.agy_pools
      : (Array.isArray(data.pools) ? data.pools.filter((p) => p.pool === "agy_gemini_weekly" || p.pool === "agy_claude_5h") : []);
    const gemApp = data.gemini_app || null;
    const commonList = Array.isArray(data.entitlements)
      ? data.entitlements
      : (Array.isArray(data.pro_entitlements) ? data.pro_entitlements : []);
    const exclusiveList = Array.isArray(data.exclusive_entitlements) ? data.exclusive_entitlements : [];
    const fetchedStr = data.fetched_at
      ? new Date(data.fetched_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "";

    const renderBar = (pct) => {
      const safe = Math.max(0, Math.min(100, Number(pct)));
      const tone = quotaBarToneClass(safe);
      const trackCls = tone === "danger" ? " is-danger" : (tone === "warn" ? " is-warn" : "");
      return '<div class="quota-bar-lg' + trackCls + '"><div class="quota-bar-fill ' + tone + '" style="width:' + safe.toFixed(1) + '%;"></div></div>';
    };

    const fmtInkBadge = (raw) => {
      const s = String(raw || "");
      const m = s.match(/^(🟢|⚪|🔵|🔴|🟠|🟡|🔒)\s*/);
      if (!m) return esc(s);
      const cls = m[1] === "🟢" ? "ok" : (m[1] === "🔴" ? "danger" : (m[1] === "🟠" || m[1] === "🟡" || m[1] === "🔒" ? "warn" : (m[1] === "🔵" ? "accent" : "")));
      return '<span class="ink-dot' + (cls ? (' ' + cls) : '') + '"></span>' + esc(s.slice(m[0].length));
    };

    const renderUsedBar = (usedPct) => {
      const safe = Math.max(0, Math.min(100, Number(usedPct)));
      const tone = safe >= 85 ? "danger" : (safe >= 60 ? "warn" : "ok");
      const trackCls = tone === "danger" ? " is-danger" : (tone === "warn" ? " is-warn" : "");
      return '<div class="quota-bar-lg' + trackCls + '"><div class="quota-bar-fill ' + tone + '" style="width:' + safe.toFixed(1) + '%;"></div></div>';
    };

    const curOverride = acct.tier_override || "auto";
    const detectedLbl = acct.detected_tier || acct.tier || "Google AI Pro";

    const accountOptionsHtml = accountsSummary.length
      ? accountsSummary.map((a) => {
          const prefix = a.is_live ? "● " : "○ ";
          const suffix = a.is_live ? " · 当前登录" : "";
          return '<option value="' + esc(a.id) + '"' + (a.id === acct.id ? ' selected' : '') + '>' + esc(prefix + a.display_name + suffix) + '</option>';
        }).join("")
      : '<option value="' + esc(acct.id || "default") + '" selected>' + esc(acct.email || "当前账号") + '</option>';

    const liveStatusBadge = acct.is_live
      ? '<span class="tag-quiet"><span class="ink-dot ok"></span>当前登录</span>'
      : '<span class="tag-quiet"><span class="ink-dot"></span>历史快照</span>';

    // 1. Minimalist Hero Strip: Current Account + Auto-Refresh Status (zero manual sync / config buttons)
    const acctDisplay = acct.label || acct.email || "当前登录账号";
    const accountChipHtml = accountsSummary.length >= 2
      ? '<select id="quotaAccountSelect" class="quota-account-select" aria-label="切换查看账号">' + accountOptionsHtml + '</select>'
      : '<span class="card-meta" style="font-weight:500;color:var(--text);">' + esc(acctDisplay) + '</span>';

    const heroHtml =
      '<div class="quota-hero">' +
        '<div class="quota-hero-left">' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<span class="quota-tier-badge">' + esc(acct.tier || "Google AI Pro") + '</span>' +
            accountChipHtml +
            liveStatusBadge +
            '<button id="btnAddMoreAccountInline" class="btn xs" type="button" title="添加或管理多个 Google 账号">+ 添加账号</button>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
          '<span class="tag-quiet" style="font-variant-numeric:tabular-nums;"><span class="ink-dot ok"></span>自动刷新 · 5s / App 15s' + (fetchedStr ? (' · ' + esc(fetchedStr)) : '') + '</span>' +
        '</div>' +
      '</div>';

    // 1.5 Collapsible Multi-Account Comparison Bar
    const fmtRemPill = (label, pct) => {
      if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) {
        return '<span class="quota-acct-pill">' + label + ' --</span>';
      }
      const n = Number(pct);
      const cls = n >= 60 ? "good" : (n >= 25 ? "warn" : "bad");
      return '<span class="quota-acct-pill ' + cls + '">' + label + ' ' + n.toFixed(0) + '%</span>';
    };
    const fmtUsedPill = (label, usedPct) => {
      if (usedPct === null || usedPct === undefined || !Number.isFinite(Number(usedPct))) {
        return '<span class="quota-acct-pill">' + label + ' 未同步</span>';
      }
      const n = Number(usedPct);
      const cls = n < 60 ? "good" : (n < 85 ? "warn" : "bad");
      return '<span class="quota-acct-pill ' + cls + '">' + label + ' ' + n + '%</span>';
    };

    let compareHtml = "";
    if (accountsSummary.length >= 2) {
      const recObj = accountsSummary.find((a) => a.id === recommendedAccountId);
      const rowsHtml = accountsSummary.map((a) => {
        const isBest = Boolean(recommendedAccountId && a.id === recommendedAccountId);
        return (
          '<div class="quota-acct-row' + (a.is_active ? ' active' : '') + '" data-switch-acct="' + esc(a.id) + '" title="点击切换到此账号详情">' +
            '<div class="quota-acct-left">' +
              '<span class="ink-dot ' + (a.is_live ? 'ok' : '') + '"></span>' +
              '<span class="quota-acct-name">' + esc(a.display_name) + '</span>' +
              '<span class="tag-quiet">' + esc(a.tier.replace(/^Google AI\\s+/i, "")) + '</span>' +
              (isBest ? '<span class="tag-quiet" style="color:var(--ok);">余量最足</span>' : '') +
            '</div>' +
            '<div class="quota-acct-metrics">' +
              fmtRemPill("AGY Gem", a.agy_gemini_pct) +
              fmtRemPill("Claude", a.agy_claude_pct) +
              fmtUsedPill("App 已用", a.gem_current_used_pct) +
              (!a.is_live
                ? '<button class="quota-acct-del-btn" type="button" data-del-acct="' + esc(a.id) + '" title="删除此账号档案" aria-label="删除此账号">×</button>'
                : '') +
            '</div>' +
          '</div>'
        );
      }).join("");
      const compareOpenAttr = getQuotaFoldOpen("compare", false) ? " open" : "";
      compareHtml =
        '<details class="quota-compare-fold" data-quota-fold="compare"' + compareOpenAttr + '>' +
          '<summary>' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>多账号余量对比（' + accountsSummary.length + ' 个账号）</span></span>' +
            '<span class="card-meta">' + (recObj ? ('推荐优先使用：' + esc(recObj.label || recObj.email || recObj.id)) : '点击任意账号切换详情') + '</span>' +
          '</summary>' +
          '<div class="quota-acct-list">' + rowsHtml + '</div>' +
        '</details>';
    } else {
      compareHtml = "";
    }

    // 1.7 Dismissible Burn Advisor Banner + Auto Low-Quota macOS Notification
    const advisorList = Array.isArray(data.advisor) ? data.advisor.filter((a) => a && a.title) : [];
    const dismissedKey = "gemini_cooperation_advisor_dismissed_v1";
    const advisorSig = advisorList.map((a) => a.title).join("|").slice(0, 120);
    const isAdvisorDismissed = advisorSig && sessionStorage.getItem(dismissedKey) === advisorSig;
    let advisorHtml = "";
    if (advisorList.length && !isAdvisorDismissed) {
      const topAdv = advisorList[0];
      const sevClass = topAdv.severity === "critical" || topAdv.severity === "high"
        ? "critical"
        : (topAdv.severity === "warn" ? "warn" : "");
      const sevDot = sevClass === "critical"
        ? '<span class="ink-dot danger" style="margin-right:6px;"></span>'
        : (sevClass === "warn"
            ? '<span class="ink-dot warn" style="margin-right:6px;"></span>'
            : '<span class="ink-dot accent" style="margin-right:6px;"></span>');
      const extraAdvHtml = advisorList.length > 1
        ? '<details style="margin-top:2px;"><summary class="card-meta" style="cursor:pointer;">展开其余 ' + (advisorList.length - 1) + ' 条顾问建议</summary>' +
            advisorList.slice(1).map((a) =>
              '<div style="margin-top:5px;padding-top:5px;border-top:1px dashed var(--border);">' +
                '<div class="quota-advisor-title" style="font-size:11.5px;">' + esc(a.title) + '</div>' +
                (a.action ? '<div class="quota-advisor-action">' + esc(a.action) + '</div>' : '') +
              '</div>'
            ).join("") +
          '</details>'
        : "";
      advisorHtml =
        '<div class="quota-advisor-bar ' + sevClass + '">' +
          '<div class="quota-advisor-head">' +
            '<div style="min-width:0;flex:1;">' +
              '<div class="quota-advisor-title">' + sevDot + esc(topAdv.title) + '</div>' +
              (topAdv.action ? '<div class="quota-advisor-action">' + esc(topAdv.action) + '</div>' : '') +
            '</div>' +
            '<button id="btnDismissAdvisor" class="quota-acct-del-btn" type="button" title="本次关闭提示" aria-label="关闭建议">×</button>' +
          '</div>' +
          extraAdvHtml +
        '</div>';
    }

    // Trigger throttled native macOS notification when any live pool drops below threshold (max once / 30 min per pool)
    if (Array.isArray(data.low_alerts) && data.low_alerts.length && window.webkit?.messageHandlers?.notifyLowQuota) {
      try {
        const sentMap = JSON.parse(localStorage.getItem("gemini_cooperation_low_alert_ts_v1") || "{}");
        const nowMs = Date.now();
        let mutated = false;
        for (const al of data.low_alerts) {
          const lastTs = Number(sentMap[al.id] || 0);
          if (nowMs - lastTs > 30 * 60 * 1000) {
            window.webkit.messageHandlers.notifyLowQuota.postMessage({ title: al.title, body: al.body });
            sentMap[al.id] = nowMs;
            mutated = true;
          }
        }
        if (mutated) localStorage.setItem("gemini_cooperation_low_alert_ts_v1", JSON.stringify(sentMap));
      } catch {}
    }

    // 2. Section 1: Antigravity Live / Archived Dual-Window Pools (with 待唤醒 pill + collapsible 子模型明细)
    const agySectionMeta = acct.is_live
      ? "5h 滚动 + 7d 周池"
      : (acct.snapshot_at ? ("历史快照 · " + new Date(acct.snapshot_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) : "尚未采集此账号快照");
    const hasIdleWindow = agyPools.some((p) => Array.isArray(p.windows) && p.windows.some((w) => w.idle_unstarted));
    const agyCardsHtml = agyPools.length
      ? agyPools.map((p) => {
          const wins = Array.isArray(p.windows) ? p.windows : [];
          const fams = Array.isArray(p.families) ? p.families : [];
          const winRows = wins.map((w) => {
            const pct = Number.isFinite(Number(w.pct)) ? Number(w.pct) : 0;
            const wakeSt = acct.is_live ? getActiveWakeupState(p.pool || "", data.wakeup_states) : null;
            const wakeBtnLabel = wakeSt?.status === "running"
              ? ("唤醒中 " + Math.max(0.1, (Date.now() - wakeSt.startedAt) / 1000).toFixed(1) + "s…")
              : (wakeSt?.status === "done" ? "✓ 已唤醒" : "一键唤醒");
            const wakeBtnDisabled = wakeSt && (wakeSt.status === "running" || wakeSt.status === "done");
            const idlePill = w.idle_unstarted
              ? (
                  '<span class="quota-idle-pill" title="首次提问后自动启动 5 小时滚动计时">待唤醒</span>' +
                  (acct.is_live
                    ? '<button class="btn xs ' + (wakeBtnDisabled ? '' : 'primary') + '" type="button" data-wake-pool="' + esc(p.pool || "") + '" data-wake-title="' + esc(p.title || p.pool || "") + '"' + (wakeBtnDisabled ? ' disabled' : '') + ' style="margin-left:6px;padding:1px 7px;font-size:11px;line-height:1.5;font-variant-numeric:tabular-nums;" title="通过本机 agy 发送极轻探测，立即启动该池 5 小时滚动计时">' + esc(wakeBtnLabel) + '</button>'
                    : '')
                )
              : '';
            const pctTone = quotaBarToneClass(pct);
            return (
              '<div class="quota-win-block">' +
                '<div class="quota-win-meta">' +
                  '<span>' + esc(w.label || w.kind) + idlePill + '</span>' +
                  '<strong class="quota-pct-num ' + pctTone + '">' + pct.toFixed(1) + '%</strong>' +
                '</div>' +
                renderBar(pct) +
                (w.reset ? '<div class="card-meta" style="margin-top:2px;">' + esc(w.reset) + '</div>' : '') +
              '</div>'
            );
          }).join("");
          const familiesFoldHtml = fams.length
            ? '<details class="quota-families-fold">' +
                '<summary><span>包含子模型（' + fams.length + '）</span><span>▾</span></summary>' +
                '<div class="quota-chip-row" style="margin-top:6px;">' +
                  fams.map((f) => '<span class="tag-quiet">' + esc(f) + '</span>').join("") +
                '</div>' +
              '</details>'
            : '';
          return (
            '<div class="quota-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(p.title || p.pool) + '</span>' +
                '<span class="tag-quiet">' + fmtInkBadge(acct.is_live ? (p.badge || "官方直连") : "历史快照") + '</span>' +
              '</div>' +
              winRows +
              familiesFoldHtml +
              (p.detail ? '<div class="quota-card-foot">' + esc(p.detail.split("·").slice(2).join("·").trim() || p.detail) + '</div>' : '') +
            '</div>'
          );
        }).join("")
      : '<div class="quota-card"><div class="card-meta">' + (acct.is_live ? '暂未连上 Antigravity 本地遥测（请确认 Antigravity 已登录运行，或点击右上角刷新）' : '该账号尚无 Antigravity 快照。在 Antigravity 登录此账号后点击「刷新额度」即可自动归档。') + '</div></div>';

    // 3. Section 2: Gemini.app Official Dual-Window Usage (当前用量 + 每周限额) + Local Activity Stats
    let gemAppHtml = "";
    if (gemApp) {
      const usedToday = Number(gemApp.turns_today || 0);
      const hasCur = gemApp.current_used_pct !== null && gemApp.current_used_pct !== undefined && Number.isFinite(Number(gemApp.current_used_pct));
      const hasWk = gemApp.weekly_used_pct !== null && gemApp.weekly_used_pct !== undefined && Number.isFinite(Number(gemApp.weekly_used_pct));
      const officialSynced = Boolean(gemApp.official_synced && (hasCur || hasWk));
      const syncedAtStr = gemApp.official_synced_at
        ? new Date(gemApp.official_synced_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : "";

      const gemCurUsedVal = hasCur ? Number(gemApp.current_used_pct) : null;
      const gemIsIdle = hasCur && gemCurUsedVal === 0;
      const gemWakeSt = getActiveWakeupState("__gemini_app__", null);
      const gemWakeLabel = gemWakeSt?.status === "running"
        ? ("唤醒中 " + Math.max(0.1, (Date.now() - gemWakeSt.startedAt) / 1000).toFixed(1) + "s…")
        : (gemWakeSt?.status === "done" ? "✓ 已唤醒" : "一键唤醒");
      const gemWakeDisabled = Boolean(gemWakeSt && (gemWakeSt.status === "running" || gemWakeSt.status === "done"));

      let officialBlocksHtml = "";
      if (officialSynced) {
        if (hasCur) {
          const curUsed = gemCurUsedVal;
          const curRem = Math.max(0, Math.round((100 - curUsed) * 10) / 10);
          const gemIdlePill = gemIsIdle
            ? '<span class="quota-idle-pill" title="点击右上角「一键唤醒」或首次提问后启动 5 小时滚动计时">待唤醒</span>'
            : '';
          const curTone = quotaBarToneClass(curRem);
          officialBlocksHtml +=
            '<div class="quota-win-block">' +
              '<div class="quota-win-meta">' +
                '<span>当前用量（5h 滚动窗口）' + gemIdlePill + '</span>' +
                '<strong class="quota-pct-num ' + curTone + '">剩余 ' + curRem + '% <span class="card-meta" style="font-weight:500;">(已用 ' + curUsed + '%)</span></strong>' +
              '</div>' +
              renderBar(curRem) +
              (gemApp.current_reset ? '<div class="card-meta" style="margin-top:2px;">重置时间：' + esc(gemApp.current_reset) + '</div>' : '') +
            '</div>';
        }
        if (hasWk) {
          const wkUsed = Number(gemApp.weekly_used_pct);
          const wkRem = Math.max(0, Math.round((100 - wkUsed) * 10) / 10);
          const wkTone = quotaBarToneClass(wkRem);
          officialBlocksHtml +=
            '<div class="quota-win-block" style="margin-top:6px;padding-top:6px;border-top:1px solid color-mix(in srgb, var(--border) 65%, transparent);">' +
              '<div class="quota-win-meta">' +
                '<span>每周限额</span>' +
                '<strong class="quota-pct-num ' + wkTone + '">剩余 ' + wkRem + '% <span class="card-meta" style="font-weight:500;">(已用 ' + wkUsed + '%)</span></strong>' +
              '</div>' +
              renderBar(wkRem) +
              (gemApp.weekly_reset ? '<div class="card-meta" style="margin-top:2px;">重置时间：' + esc(gemApp.weekly_reset) + '</div>' : '') +
            '</div>';
        }
        if (gemApp.ai_credits_remaining !== null && gemApp.ai_credits_remaining !== undefined) {
          officialBlocksHtml +=
            '<div class="card-meta" style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;">' +
              '<span>AI 点数余量：<strong>' + esc(gemApp.ai_credits_remaining) + '</strong></span>' +
              (gemApp.updated_label ? '<span>' + esc(gemApp.updated_label) + '</span>' : '') +
            '</div>';
        }
      } else {
        officialBlocksHtml =
          '<div class="quota-card-foot" style="padding:6px 8px;border-radius:8px;background:var(--panel-2);">' +
            '正在等待后台自动同步官方双周期百分比（支持 Gemini Web 扩展静默同步或 Gemini.app 后台自动读取）。' +
          '</div>';
      }

      const sc = gemApp.silent_channel || {};
      const scText = sc.label || "后台无感同步（A 优先 → B 备选）";
      const gemAppOpenAttr = getQuotaFoldOpen("gemapp", true) ? " open" : "";
      gemAppHtml =
        '<details class="quota-section-fold" data-quota-fold="gemapp"' + gemAppOpenAttr + '>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Gemini App 官方双周期用量</span></span>' +
            '<span class="card-meta">' + esc(scText) + (syncedAtStr ? (' · ' + esc(syncedAtStr)) : '') + '</span>' +
          '</summary>' +
          '<div class="quota-section-fold-body">' +
            '<div class="quota-card quota-gem-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(gemApp.title) + '</span>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
                  '<span class="tag-quiet">' + fmtInkBadge(gemApp.badge || "") + '</span>' +
                  '<button id="btnWakeGeminiApp" class="btn xs' + (gemIsIdle && !gemWakeDisabled ? ' primary' : '') + '" type="button" data-wake-pool="__gemini_app__"' + (gemWakeDisabled ? ' disabled' : '') + ' style="font-variant-numeric:tabular-nums;" title="向 Gemini.app 新对话发送极轻消息 Hi，立即启动 5 小时滚动窗口计时并自动刷新额度">' + esc(gemWakeLabel) + '</button>' +
                '</div>' +
              '</div>' +
              officialBlocksHtml +
              '<div class="card-meta" style="margin-top:4px;padding-top:6px;border-top:1px solid color-mix(in srgb, var(--border) 55%, transparent);">本地提问次数统计（自动统计）</div>' +
              '<div class="quota-stat-strip">' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + usedToday + '</div><div class="quota-stat-lbl">今日提问</div></div>' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + Number(gemApp.turns_5h || 0) + '</div><div class="quota-stat-lbl">近 5 小时</div></div>' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + Number(gemApp.turns_7d || 0) + '</div><div class="quota-stat-lbl">近 7 天</div></div>' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + Number(gemApp.turns_30d || 0) + '</div><div class="quota-stat-lbl">近 30 天</div></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</details>';
    }

    // 3.2 Inline Quota Usage Alert Panel (Model Multi-Select + 5h/Weekly Pool + Percentage Threshold)
    const notifyCfg = (data.quota_config && data.quota_config.notify) || {
      enabled: true,
      threshold_pct: 20,
      selected_pools: [],
      window_mode: "both",
    };
    const alertEnabled = notifyCfg.enabled !== false;
    const alertThreshold = Number.isFinite(Number(notifyCfg.threshold_pct)) ? Number(notifyCfg.threshold_pct) : 20;
    const selectedAlertPools = Array.isArray(notifyCfg.selected_pools) ? notifyCfg.selected_pools : [];
    const selectedAlertSet = new Set(selectedAlertPools);
    const alertWinMode = notifyCfg.window_mode === "5h" || notifyCfg.window_mode === "weekly" ? notifyCfg.window_mode : "both";
    const activeLowAlerts = Array.isArray(data.low_alerts) ? data.low_alerts : [];

    const modelOptions = [
      { id: "agy_gemini_weekly", title: "Gemini 4 双周期池", sub: "Neon / Carbon / Hydrogen" },
      { id: "agy_claude_5h", title: "Claude 5.5 / OSS 池", sub: "Opus / Sonnet" },
      { id: "gemini_app", title: "Gemini App", sub: "客户端 / 网页" },
    ];
    for (const p of agyPools) {
      if (p && p.pool && !modelOptions.some((m) => m.id === p.pool)) {
        modelOptions.push({
          id: p.pool,
          title: p.title || p.pool,
          sub: Array.isArray(p.families) && p.families.length ? p.families.slice(0, 2).join(" / ") : "自定义池",
        });
      }
    }

    const winModeText = alertWinMode === "5h" ? "5h 滚动池" : (alertWinMode === "weekly" ? "Weekly 周池" : "5h + Weekly 双池");
    const alertSummaryMeta = !alertEnabled
      ? "已关闭"
      : (selectedAlertPools.length === 0
          ? "未选模型 · 不告警"
          : ("已选 " + selectedAlertPools.length + " 项 · " + winModeText + " · ≤ " + alertThreshold + "%"));
    const alertHeaderBadge = activeLowAlerts.length > 0
      ? '<span class="tag-quiet" style="color:var(--danger);border-color:var(--danger-border);background:var(--danger-soft);">当前触发 ' + activeLowAlerts.length + ' 项告警</span>'
      : '<span class="card-meta">' + esc(alertSummaryMeta) + '</span>';

    const modelChipsHtml = modelOptions.map((m) => {
      const active = selectedAlertSet.has(m.id);
      return (
        '<button type="button" class="quota-alert-model-chip' + (active ? ' active' : '') + '" data-alert-pool="' + esc(m.id) + '" aria-pressed="' + (active ? 'true' : 'false') + '">' +
          '<span class="quota-alert-model-dot" aria-hidden="true"></span>' +
          '<span>' + esc(m.title) + '</span>' +
          '<span class="quota-alert-model-sub">' + esc(m.sub) + '</span>' +
        '</button>'
      );
    }).join("");

    const pctPresets = [10, 15, 20, 30, 50];
    const pctPresetsHtml = pctPresets.map((v) =>
      '<button type="button" class="quota-alert-pct-btn' + (alertThreshold === v ? ' active' : '') + '" data-alert-pct="' + v + '">' + v + '%</button>'
    ).join("");

    let alertFootHtml = "";
    if (!alertEnabled) {
      alertFootHtml = '<div class="quota-card-foot">用量告警已关闭，不会推送低额度系统通知。</div>';
    } else if (selectedAlertPools.length === 0) {
      alertFootHtml = '<div class="quota-card-foot">未选择任何模型，当前<strong>不会触发任何告警</strong>；点击上方模型胶囊即可仅对所选模型开启监控。</div>';
    } else if (activeLowAlerts.length > 0) {
      alertFootHtml =
        '<div class="quota-alert-active-list">' +
          activeLowAlerts.map((al) =>
            '<div><strong>• ' + esc(al.title) + '</strong>：' + esc(al.body) + '</div>'
          ).join("") +
        '</div>';
    } else {
      alertFootHtml = '<div class="quota-card-foot">仅监控已选的 <strong>' + selectedAlertPools.length + '</strong> 个模型 · <strong>' + esc(winModeText) + '</strong> 剩余比例 ≤ <strong>' + alertThreshold + '%</strong> 时推送原生通知（同池 30 分钟内防重复）。</div>';
    }

    const alertsOpenAttr = getQuotaFoldOpen("alerts", true) ? " open" : "";
    const quotaAlertSectionHtml =
      '<details class="quota-section-fold" data-quota-fold="alerts"' + alertsOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>用量告警</span></span>' +
          alertHeaderBadge +
        '</summary>' +
        '<div class="quota-section-fold-body">' +
          '<div class="quota-card quota-alert-card">' +
            '<div class="quota-alert-row">' +
              '<div style="min-width:0;flex:1;">' +
                '<div class="quota-card-title" style="font-size:13.5px;">低额度桌面通知告警</div>' +
                '<div class="card-meta">按模型与时间窗口独立监控，不选择模型则静默不告警</div>' +
              '</div>' +
              '<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">' +
                '<button id="btnTestQuotaAlertInline" class="btn xs" type="button">测试告警</button>' +
                '<label class="hig-switch" aria-label="开启用量低余量桌面告警">' +
                  '<input id="chkQuotaAlertEnabled" type="checkbox"' + (alertEnabled ? ' checked' : '') + ' />' +
                  '<span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>' +
                '</label>' +
              '</div>' +
            '</div>' +
            '<div class="quota-alert-block' + (alertEnabled ? '' : ' is-muted') + '">' +
              '<div class="quota-alert-subhead">' +
                '<span>1. 选择告警模型（多选 · 未选则不告警）</span>' +
                (selectedAlertPools.length > 0
                  ? '<button id="btnClearAlertModels" class="btn xs" type="button" style="padding:1px 7px;font-size:11px;">清空选择</button>'
                  : '<span class="card-meta" style="font-weight:400;">当前未选（静默）</span>') +
              '</div>' +
              '<div class="quota-alert-models">' + modelChipsHtml + '</div>' +
            '</div>' +
            '<div class="quota-alert-block' + (alertEnabled ? '' : ' is-muted') + '">' +
              '<div class="quota-alert-controls">' +
                '<div style="display:flex;flex-direction:column;gap:5px;">' +
                  '<span class="quota-alert-subhead">2. 监控额度池</span>' +
                  '<div class="style-seg" role="group" aria-label="监控额度池窗口">' +
                    '<button type="button" class="style-seg-btn' + (alertWinMode === '5h' ? ' active' : '') + '" data-alert-win="5h" style="padding:4px 10px;font-size:12px;">5h 滚动池</button>' +
                    '<button type="button" class="style-seg-btn' + (alertWinMode === 'weekly' ? ' active' : '') + '" data-alert-win="weekly" style="padding:4px 10px;font-size:12px;">Weekly 周池</button>' +
                    '<button type="button" class="style-seg-btn' + (alertWinMode === 'both' ? ' active' : '') + '" data-alert-win="both" style="padding:4px 10px;font-size:12px;">5h + Weekly</button>' +
                  '</div>' +
                '</div>' +
                '<div style="display:flex;flex-direction:column;gap:5px;">' +
                  '<span class="quota-alert-subhead">3. 剩余额度告警比例（≤ 阈值触发）</span>' +
                  '<div class="quota-alert-pct-presets">' +
                    pctPresetsHtml +
                    '<span class="quota-alert-pct-input-wrap">' +
                      '<input id="inpQuotaAlertThreshold" class="quota-alert-pct-input" type="number" min="5" max="80" step="5" value="' + alertThreshold + '" aria-label="自定义告警比例" />' +
                      '<span>%</span>' +
                      '<button id="btnSaveQuotaAlertThreshold" class="btn xs primary" type="button" style="padding:3px 8px;">应用</button>' +
                    '</span>' +
                  '</div>' +
                '</div>' +
              '</div>' +
            '</div>' +
            alertFootHtml +
          '</div>' +
        '</div>' +
      '</details>';

    // 3.5 Standalone Section: DeepSeek Official Balance (¥ / $) & Spending Ledger
    const ds = data.deepseek || null;
    let deepseekSectionHtml = "";
    if (ds) {
      const lg = ds.ledger || {};
      const tToday = lg.today || {};
      const tD7 = lg.d7 || {};
      const tAll = lg.all_time || {};
      const cacheK = Math.round(Number(tAll.cache_hit_tokens || 0) / 1000);
      const dsBalances = Array.isArray(ds.balances) ? ds.balances : [];
      const dsSyncedAt = ds.fetched_at
        ? new Date(ds.fetched_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "";

      let dsBalanceHeroHtml = "";
      if (ds.has_balance && dsBalances.length) {
        const mainBal = dsBalances[0];
        const multiBalText = dsBalances.map((b) => b.formatted_total).join(" · ");
        const subPills = [];
        if (mainBal.formatted_topped_up) subPills.push('<span class="tag-quiet">充值 ' + esc(mainBal.formatted_topped_up) + '</span>');
        if (mainBal.formatted_granted) subPills.push('<span class="tag-quiet">赠金 ' + esc(mainBal.formatted_granted) + '</span>');
        subPills.push(ds.is_available ? '<span class="tag-quiet" style="color:var(--ok);">可用</span>' : '<span class="tag-quiet" style="color:var(--danger);">余额不足</span>');
        dsBalanceHeroHtml =
          '<div class="quota-ds-balance-row">' +
            '<div>' +
              '<div class="card-meta">账户可用余额</div>' +
              '<div class="quota-ds-amount">' + esc(multiBalText) + '</div>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' + subPills.join("") + '</div>' +
          '</div>';
      } else if (ds.configured) {
        dsBalanceHeroHtml =
          '<div class="quota-ds-balance-row">' +
            '<div>' +
              '<div class="card-meta">账户可用余额</div>' +
              '<div class="quota-ds-amount muted">--</div>' +
            '</div>' +
            '<span class="card-meta">' + esc(ds.error || "点击右上角「刷新余额」拉取实时金额") + '</span>' +
          '</div>';
      } else {
        dsBalanceHeroHtml =
          '<div class="quota-ds-balance-row">' +
            '<div>' +
              '<div class="card-meta">账户可用余额（¥ / $）</div>' +
              '<div class="quota-ds-amount muted">--</div>' +
            '</div>' +
            '<span class="card-meta">配置 API Key 后实时显示账户金额</span>' +
          '</div>';
      }

      const dsSummaryBal = (ds.has_balance && dsBalances.length)
        ? (dsBalances.map((b) => b.formatted_total).join(" · ") + (dsSyncedAt ? (" · " + dsSyncedAt) : ""))
        : (dsSyncedAt ? ("余额更新于 " + dsSyncedAt) : (ds.configured ? "已配置 Key" : "未配置 Key"));
      const dsOpenAttr = getQuotaFoldOpen("deepseek", false) ? " open" : "";
      deepseekSectionHtml =
        '<details class="quota-section-fold" data-quota-fold="deepseek"' + dsOpenAttr + '>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>DeepSeek 额度与余额</span></span>' +
            '<span class="card-meta">' + esc(dsSummaryBal) + '</span>' +
          '</summary>' +
          '<div class="quota-section-fold-body">' +
            '<div class="quota-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(ds.title || "DeepSeek · 官方 API 余额与账本") + '</span>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
                  '<span class="tag-quiet">' + fmtInkBadge(ds.badge || "") + '</span>' +
                  (ds.configured ? '<button id="btnRefreshDeepseekBal" class="btn xs" type="button" title="直接调用 DeepSeek /user/balance 刷新实时余额">刷新余额</button>' : '') +
                  '<button id="btnOpenDeepseekKey" class="btn xs primary" type="button">' + (ds.configured ? "改 Key" : "配置 Key") + '</button>' +
                '</div>' +
              '</div>' +
              dsBalanceHeroHtml +
              '<div class="quota-ledger-strip">' +
                '<div class="quota-ledger-cell"><div class="quota-ledger-val">$' + Number(tToday.cost_usd || 0).toFixed(4) + '</div><div class="quota-ledger-lbl">今日花费（' + Number(tToday.calls || 0) + ' 次）</div></div>' +
                '<div class="quota-ledger-cell"><div class="quota-ledger-val">$' + Number(tD7.cost_usd || 0).toFixed(4) + '</div><div class="quota-ledger-lbl">近 7 天花费</div></div>' +
                '<div class="quota-ledger-cell"><div class="quota-ledger-val">$' + Number(tAll.cost_usd || 0).toFixed(4) + '</div><div class="quota-ledger-lbl">累计花费 · 缓存 ' + cacheK + 'k</div></div>' +
              '</div>' +
              (ds.detail ? '<div class="quota-card-foot">' + esc(ds.detail) + '</div>' : '') +
            '</div>' +
          '</div>' +
        '</details>';
    }

    const gcp = data.gcp_credits || null;
    let gcpSectionHtml = "";
    if (gcp && (gcp.synced || Number(gcp.budget_usd || 0) > 0)) {
      const hasGcpPct = gcp.pct !== null && gcp.pct !== undefined && Number.isFinite(Number(gcp.pct));
      const gcpOpenAttr = getQuotaFoldOpen("gcp", false) ? " open" : "";
      gcpSectionHtml =
        '<details class="quota-section-fold" data-quota-fold="gcp"' + gcpOpenAttr + '>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Google Cloud / Gemini 赠金池</span></span>' +
            '<span class="card-meta">' + esc(gcp.primary || "后台自动同步") + '</span>' +
          '</summary>' +
          '<div class="quota-section-fold-body">' +
            '<div class="quota-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(gcp.title || "Google Cloud / Gemini 赠金池") + '</span>' +
                '<span class="tag-quiet">' + fmtInkBadge(gcp.badge || "") + '</span>' +
              '</div>' +
              '<div class="quota-ent-primary">' + esc(gcp.primary || "") + '</div>' +
              (hasGcpPct ? renderBar(Number(gcp.pct)) : '') +
              (gcp.detail ? '<div class="quota-card-foot">' + esc(gcp.detail) + '</div>' : '') +
            '</div>' +
          '</div>' +
        '</details>';
    }
    const externalApiHtml = deepseekSectionHtml + gcpSectionHtml;

    // 4. Section 3: Common Google AI Entitlements (100% read-only auto-synced; ZERO manual entry buttons)
    const filteredCommonList = commonList.filter((x) => x.key !== "gcp_credits");
    const commonCardsHtml = filteredCommonList.map((item) => {
      const hasPct = item.pct !== null && item.pct !== undefined && Number.isFinite(Number(item.pct));
      return (
        '<div class="quota-card quota-ent-card">' +
          '<div class="quota-card-head">' +
            '<span class="quota-card-title">' + esc(item.title) + '</span>' +
            '<span class="tag-quiet">' + fmtInkBadge(item.badge || "") + '</span>' +
          '</div>' +
          '<div class="quota-ent-primary">' + esc(item.primary || "") + '</div>' +
          (hasPct ? renderBar(Number(item.pct)) : '') +
          '<div class="quota-ent-meta">' +
            '<span>' + esc(item.reset || "") + '</span>' +
            (item.url
              ? '<span class="quota-ent-actions"><a class="btn xs" href="' + esc(item.url) + '" target="_blank" rel="noopener">官网 ↗</a></span>'
              : '') +
          '</div>' +
          (item.detail ? '<div class="quota-card-foot">' + esc(item.detail) + '</div>' : '') +
        '</div>'
      );
    }).join("");
    const commonOpenAttr = getQuotaFoldOpen("common", false) ? " open" : "";
    const commonSectionHtml =
      '<details class="quota-section-fold" data-quota-fold="common"' + commonOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Google AI 通用订阅权益（当前：' + esc(acct.tier || "Google AI Pro") + '）</span></span>' +
          '<span class="card-meta">共 ' + filteredCommonList.length + ' 项</span>' +
        '</summary>' +
        '<div class="quota-section-fold-body"><div class="quota-ent-grid">' + commonCardsHtml + '</div></div>' +
      '</details>';

    // 5. Section 4: Ultra-Exclusive Entitlements (collapsible, state persisted)
    let exclusiveHtml = "";
    if (exclusiveList.length) {
      const exCards = exclusiveList.map((item) => (
        '<div class="quota-card quota-ent-card ' + (item.included ? '' : 'locked') + '">' +
          '<div class="quota-card-head">' +
            '<span class="quota-card-title">' + esc(item.title) + '</span>' +
            '<span class="tag-quiet">' + fmtInkBadge(item.badge || "") + '</span>' +
          '</div>' +
          '<div class="quota-ent-primary">' + esc(item.primary || "") + '</div>' +
          '<div class="quota-ent-meta">' +
            '<span>' + esc(item.detail || "") + '</span>' +
            (item.url ? '<a class="btn xs" href="' + esc(item.url) + '" target="_blank" rel="noopener">了解 ↗</a>' : '') +
          '</div>' +
        '</div>'
      )).join("");
      const exOpenAttr = getQuotaFoldOpen("exclusive", false) ? " open" : "";
      const exTitle = acct.is_ultra
        ? 'Google AI Ultra 独享权益（当前已激活）'
        : ('Google AI Ultra 独享权益（当前 ' + esc(acct.tier || "Pro") + ' 方案未包含）');
      const exMeta = acct.is_ultra ? (exclusiveList.length + ' 项专属') : (exclusiveList.length + ' 项差异');
      exclusiveHtml =
        '<details class="quota-section-fold quota-exclusive-fold" data-quota-fold="exclusive"' + exOpenAttr + '>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>' + exTitle + '</span></span>' +
            '<span class="card-meta">' + exMeta + '</span>' +
          '</summary>' +
          '<div class="quota-section-fold-body"><div class="quota-ent-grid">' + exCards + '</div></div>' +
        '</details>';
    }

    const agyOpenAttr = getQuotaFoldOpen("agy", true) ? " open" : "";
    const agySectionHtml =
      '<details class="quota-section-fold" data-quota-fold="agy"' + agyOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Antigravity IDE / CLI（' + (acct.is_live ? '实时双周期池' : '账号快照') + '）</span></span>' +
          '<span class="card-meta">' + esc(agySectionMeta) + '</span>' +
        '</summary>' +
        '<div class="quota-section-fold-body"><div class="quota-grid-2">' + agyCardsHtml + '</div></div>' +
      '</details>';

    root.innerHTML =
      heroHtml +
      compareHtml +
      advisorHtml +
      agySectionHtml +
      gemAppHtml +
      quotaAlertSectionHtml +
      externalApiHtml +
      commonSectionHtml +
      exclusiveHtml;

    root.querySelectorAll("details[data-quota-fold]").forEach((det) => {
      det.addEventListener("toggle", () => {
        if (det.dataset.quotaFold) setQuotaFoldOpen(det.dataset.quotaFold, det.open);
      });
    });

    const doSwitchAccount = async (targetId) => {
      if (!targetId || targetId === acct.id) return;
      try {
        const res = await api("/api/cooperation/quota/accounts/switch", {
          method: "POST",
          body: JSON.stringify({ account_id: targetId }),
        });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        toast("已切换查看账号：" + (res?.quota?.account?.label || res?.quota?.account?.email || targetId));
      } catch (err) {
        toast("切换账号失败：" + err.message);
      }
    };

    const doDeleteAccount = async (targetId, displayName, { keepModalOpen = false } = {}) => {
      if (!targetId) return;
      if (!confirm("删除账号档案「" + (displayName || targetId) + "」？仅移除协作本地记录，不影响 Google 原账号。")) return;
      try {
        const res = await api("/api/cooperation/quota/accounts/" + encodeURIComponent(targetId), { method: "DELETE" });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        if (keepModalOpen) {
          renderAccountManagerList();
        }
        toast("已删除账号档案：" + (displayName || targetId));
      } catch (err) {
        toast("删除失败：" + err.message);
      }
    };

    const refreshAllBtn = document.getElementById("btnRefreshAllQuota");
    const floatRefreshBtn = document.getElementById("btnFloatRefreshQuota");
    const refreshTitle = "立即强制刷新全部额度（Antigravity + Gemini App + 订阅池）" + (fetchedStr ? (" · 上次 " + fetchedStr) : "");
    if (refreshAllBtn) refreshAllBtn.title = refreshTitle;
    if (floatRefreshBtn) floatRefreshBtn.title = refreshTitle;
    updateQuotaFloatRefresh();
    if (refreshAllBtn || floatRefreshBtn) {
      const setRefreshBtnBusy = (busy) => {
        [document.getElementById("btnRefreshAllQuota"), document.getElementById("btnFloatRefreshQuota")].forEach((curBtn) => {
          if (!curBtn) return;
          curBtn.disabled = busy;
          curBtn.classList.toggle("is-spinning", busy);
          const lbl = curBtn.querySelector(".btn-label");
          if (lbl) lbl.textContent = busy ? "刷新中…" : "立即刷新";
        });
      };
      const handleRefreshAllQuota = async () => {
        const activeBtn = document.getElementById("btnRefreshAllQuota") || document.getElementById("btnFloatRefreshQuota");
        if (activeBtn?.disabled) return;
        setRefreshBtnBusy(true);
        let gemChannelUsed = "";
        try {
          const tasks = [
            refreshQuotaPill(true),
            (async () => {
              const targetAcctId = latestQuotaData?.account?.id || acct.id || "";
              const chanAOnline = Boolean(latestQuotaData?.gemini_app?.silent_channel?.channel_a_online);
              // Direct zero-hop native Channel B sync when inside menubar WebView and Channel A isn't connected
              if (!chanAOnline && window.webkit?.messageHandlers?.syncGeminiAppQuota) {
                const nativeRes = await callNativeSyncGeminiAppQuota({ silentOnly: false });
                if (nativeRes?.ok) {
                  const saved = await api("/api/cooperation/quota/gemini-app", {
                    method: "POST",
                    body: JSON.stringify({
                      account_id: targetAcctId,
                      current_used_pct: nativeRes.current_used_pct,
                      current_reset: nativeRes.current_reset || "",
                      weekly_used_pct: nativeRes.weekly_used_pct,
                      weekly_reset: nativeRes.weekly_reset || "",
                      ai_credits_remaining: nativeRes.ai_credits_remaining ?? null,
                      updated_label: nativeRes.updated_label || "",
                      source: "gemini_app_manual_ax",
                    }),
                  });
                  if (saved?.quota) latestQuotaData = saved.quota;
                  gemChannelUsed = "B";
                  return;
                }
              }
              // Priority A (Chrome Ext) -> SSE bridge to Channel B (when clicked from external browser)
              const synced = await api("/api/cooperation/quota/gemini-app/sync", {
                method: "POST",
                body: JSON.stringify({
                  account_id: targetAcctId,
                  allow_open_channel_b: true,
                }),
              });
              if (synced?.ok && synced?.quota) {
                latestQuotaData = synced.quota;
                gemChannelUsed = synced.channel || "A";
              }
            })().catch(() => {}),
          ];
          await Promise.all(tasks);
          await refreshQuotaPill(true);
          if (gemChannelUsed === "A") {
            toast("已通过通道 A (Chrome 扩展) 无感刷新全部额度");
          } else if (gemChannelUsed === "B") {
            toast("已通过通道 B 刷新最新额度（已自动最小化保活，后续全自动无感刷新）");
          } else {
            toast("已刷新 Antigravity 额度（请确认 Gemini.app 正在运行）");
          }
        } catch (err) {
          toast("刷新失败：" + (err?.message || "请重试"));
        } finally {
          setRefreshBtnBusy(false);
        }
      };
      if (refreshAllBtn) refreshAllBtn.onclick = handleRefreshAllQuota;
      if (floatRefreshBtn) floatRefreshBtn.onclick = handleRefreshAllQuota;
    }

    root.querySelectorAll("[data-wake-pool]").forEach((btn) => {
      if (btn.id === "btnWakeGeminiApp") return;
      btn.onclick = async () => {
        if (btn.disabled) return;
        const poolId = btn.dataset.wakePool || "";
        const poolTitle = btn.dataset.wakeTitle || "该额度池";
        const existing = getActiveWakeupState(poolId, latestQuotaData?.wakeup_states);
        if (existing && (existing.status === "running" || existing.status === "done")) {
          toast(existing.status === "running" ? (poolTitle + " 正在唤醒中，请勿重复点击") : (poolTitle + " 刚刚已唤醒"));
          return;
        }
        // Instant 0ms local visual feedback + lock against double-clicks & 5s re-renders
        const now = Date.now();
        localWakingPools.set(poolId, { status: "running", startedAt: now, finishedAt: 0, message: "" });
        btn.disabled = true;
        btn.classList.remove("primary");
        btn.textContent = "唤醒中 0.1s…";
        ensureWakeupTicker();
        toast("已发送 " + poolTitle + " 唤醒探测（已加防重锁），激活后自动刷新…");
        try {
          const res = await api("/api/cooperation/quota/wakeup", {
            method: "POST",
            body: JSON.stringify({ pool: poolId }),
          });
          if (res?.wakeup_states) {
            syncWakeupStatesFromServer(res.wakeup_states);
          }
          if (res?.deduped && res?.message) {
            toast(res.message);
          }
          if (res?.status === "done" || res?.status === "error") {
            localWakingPools.set(poolId, {
              status: res.status,
              startedAt: now,
              finishedAt: Date.now(),
              message: res.message || "",
            });
            ensureWakeupTicker();
            toast(res?.message || (res?.ok ? ("已唤醒 " + poolTitle) : "唤醒未完成"));
            if (res?.quota) {
              latestQuotaData = res.quota;
              renderQuotaDashboard(res.quota);
            } else {
              await refreshQuotaPill(true);
            }
          }
        } catch (err) {
          localWakingPools.delete(poolId);
          ensureWakeupTicker();
          toast("唤醒失败：" + (err?.message || "请确认 agy 已登录"));
          btn.disabled = false;
          btn.classList.add("primary");
          btn.textContent = "一键唤醒";
        }
      };
    });
    ensureWakeupTicker();

    const wakeGemAppBtn = document.getElementById("btnWakeGeminiApp");
    if (wakeGemAppBtn) {
      wakeGemAppBtn.onclick = async () => {
        if (wakeGemAppBtn.disabled) return;
        const existing = getActiveWakeupState("__gemini_app__", null);
        if (existing && (existing.status === "running" || existing.status === "done")) {
          toast(existing.status === "running" ? "Gemini App 正在唤醒中，请勿重复点击" : "Gemini App 刚刚已唤醒");
          return;
        }
        const now = Date.now();
        localWakingPools.set("__gemini_app__", { status: "running", startedAt: now, finishedAt: 0, message: "" });
        wakeGemAppBtn.disabled = true;
        wakeGemAppBtn.classList.remove("primary");
        wakeGemAppBtn.textContent = "唤醒中 0.1s…";
        ensureWakeupTicker();
        try {
          const hasNativeBridge = Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pasteToGemini);
          const sendRes = hasNativeBridge
            ? await callNativePasteGlobal({
                text: "Hi",
                autoSend: true,
                createNewChat: true,
                checkBusyAfterSwitch: false,
              })
            : await api("/api/cooperation/queue/send-to-gemini", {
                method: "POST",
                body: JSON.stringify({ text: "Hi", auto_send: true, create_new_chat: true }),
              });
          if (sendRes?.needs_accessibility || !sendRes?.pasted) {
            localWakingPools.delete("__gemini_app__");
            ensureWakeupTicker();
            toast(sendRes?.hint || sendRes?.error || "唤醒未完成，请确认 Gemini.app 已打开并已开启辅助功能权限");
            const curBtn = document.getElementById("btnWakeGeminiApp");
            if (curBtn) {
              curBtn.disabled = false;
              curBtn.textContent = "一键唤醒";
            }
            return;
          }
          toast("已向 Gemini.app 新对话发送 Hi，约 4 秒后自动刷新额度…");
          await new Promise((r) => setTimeout(r, 4500));
          try {
            await api("/api/cooperation/quota/gemini-app/sync", {
              method: "POST",
              body: JSON.stringify({
                account_id: latestQuotaData?.account?.id || acct.id || "",
                allow_open_channel_b: true,
              }),
            });
          } catch {}
          localWakingPools.set("__gemini_app__", {
            status: "done",
            startedAt: now,
            finishedAt: Date.now(),
            message: "Gemini App 已唤醒",
          });
          ensureWakeupTicker();
          await refreshQuotaPill(true);
          toast("Gemini App 已唤醒，5 小时滚动窗口已同步");
        } catch (err) {
          localWakingPools.delete("__gemini_app__");
          ensureWakeupTicker();
          toast("唤醒 Gemini App 失败：" + (err?.message || "请确认 Gemini.app 正在运行"));
          const curBtn = document.getElementById("btnWakeGeminiApp");
          if (curBtn) {
            curBtn.disabled = false;
            curBtn.textContent = "一键唤醒";
          }
        }
      };
    }

    const acctSel = document.getElementById("quotaAccountSelect");
    if (acctSel) {
      acctSel.onchange = () => doSwitchAccount(acctSel.value);
    }

    const delActiveBtn = document.getElementById("btnDeleteActiveQuotaAccount");
    if (delActiveBtn) {
      delActiveBtn.onclick = () => doDeleteAccount(acct.id, acct.label || acct.email || acct.id);
    }

    root.querySelectorAll("[data-del-acct]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const target = accountsSummary.find((x) => x.id === btn.dataset.delAcct);
        doDeleteAccount(btn.dataset.delAcct, target?.display_name || btn.dataset.delAcct);
      };
    });

    root.querySelectorAll("[data-switch-acct]").forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest("[data-del-acct]")) return;
        doSwitchAccount(row.dataset.switchAcct);
      };
    });

    const renderAccountManagerList = () => {
      const listEl = document.getElementById("quotaMgrList");
      if (!listEl) return;
      const list = Array.isArray(latestQuotaData?.accounts_summary) ? latestQuotaData.accounts_summary : accountsSummary;
      listEl.innerHTML = list.length
        ? list.map((a) => (
            '<div class="quota-mgr-item">' +
              '<div style="min-width:0;flex:1;">' +
                '<div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:flex;align-items:center;gap:6px;"><span class="ink-dot ' + (a.is_live ? 'ok' : '') + '"></span>' + esc(a.display_name) + '</div>' +
                '<div class="card-meta">' + esc(a.tier) + (a.is_live ? ' · 当前登录' : '') + '</div>' +
              '</div>' +
              '<div style="display:flex;gap:4px;flex-shrink:0;align-items:center;">' +
                '<button class="btn xs" type="button" data-mgr-edit="' + esc(a.id) + '">编辑</button>' +
                (!a.is_live && list.length > 1
                  ? '<button class="btn xs danger" type="button" data-mgr-del="' + esc(a.id) + '">删除</button>'
                  : '<span class="tag-quiet" title="当前 Antigravity 实时登录账号会自动同步">当前登录</span>') +
              '</div>' +
            '</div>'
          )).join("")
        : '<div class="card-meta">暂无已保存账号</div>';

      listEl.querySelectorAll("[data-mgr-edit]").forEach((b) => {
        b.onclick = () => {
          const target = list.find((x) => x.id === b.dataset.mgrEdit);
          if (!target) return;
          document.getElementById("qafEmail").value = target.email || "";
          document.getElementById("qafLabel").value = target.label || "";
          document.getElementById("qafTier").value = target.tier_override || "auto";
          document.getElementById("qafEmail").focus();
        };
      });
      listEl.querySelectorAll("[data-mgr-del]").forEach((b) => {
        b.onclick = () => {
          const target = list.find((x) => x.id === b.dataset.mgrDel);
          doDeleteAccount(b.dataset.mgrDel, target?.display_name || b.dataset.mgrDel, { keepModalOpen: true });
        };
      });
    };

    const openAccountManager = () => {
      const dlg = document.getElementById("quotaAccountDialog");
      if (!dlg) return;
      renderAccountManagerList();
      document.getElementById("qafEmail").value = "";
      document.getElementById("qafLabel").value = "";
      document.getElementById("qafTier").value = "pro";
      dlg.showModal();
    };

    const mgrBtn = document.getElementById("btnManageQuotaAccounts");
    if (mgrBtn) mgrBtn.onclick = openAccountManager;
    const inlineAddBtn = document.getElementById("btnAddMoreAccountInline");
    if (inlineAddBtn) inlineAddBtn.onclick = openAccountManager;

    const dismissAdvBtn = document.getElementById("btnDismissAdvisor");
    if (dismissAdvBtn) {
      dismissAdvBtn.onclick = () => {
        try { if (advisorSig) sessionStorage.setItem(dismissedKey, advisorSig); } catch {}
        dismissAdvBtn.closest(".quota-advisor-bar")?.remove();
      };
    }

    const refreshDsBtn = document.getElementById("btnRefreshDeepseekBal");
    if (refreshDsBtn) {
      refreshDsBtn.onclick = async () => {
        refreshDsBtn.disabled = true;
        refreshDsBtn.textContent = "查询中…";
        try {
          const res = await api("/api/cooperation/quota/deepseek/refresh", { method: "POST", body: JSON.stringify({}) });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          }
          if (res?.ok && res?.quota?.deepseek?.total_display) {
            toast("DeepSeek 当前余额：" + res.quota.deepseek.total_display);
          } else {
            toast(res?.error || "DeepSeek 余额刷新失败");
          }
        } catch (err) {
          toast("查询 DeepSeek 余额失败：" + err.message);
        } finally {
          refreshDsBtn.disabled = false;
          refreshDsBtn.textContent = "刷新余额";
        }
      };
    }

    const openDeepseekBtn = document.getElementById("btnOpenDeepseekKey");
    if (openDeepseekBtn) {
      openDeepseekBtn.onclick = () => {
        const dlg = document.getElementById("deepseekKeyDialog");
        if (!dlg) return;
        const cfg = latestQuotaData?.quota_config || data.quota_config || {};
        const keyInp = document.getElementById("qcfDeepseekKey");
        const urlInp = document.getElementById("qcfDeepseekUrl");
        const clrChk = document.getElementById("qcfClearDeepseekKey");
        if (keyInp) {
          keyInp.value = "";
          keyInp.placeholder = cfg.deepseek_key_configured ? "已配置 Key（留空保持不变）" : "sk-...";
        }
        if (urlInp) urlInp.value = cfg.deepseek_base_url || "https://api.deepseek.com";
        if (clrChk) clrChk.checked = false;
        dlg.showModal();
        keyInp?.focus();
      };
    }

    const openGcpBtn = document.getElementById("btnOpenGcpBudget");
    if (openGcpBtn) {
      openGcpBtn.onclick = () => {
        const dlg = document.getElementById("gcpBudgetDialog");
        if (!dlg) return;
        const cfg = latestQuotaData?.quota_config || data.quota_config || {};
        const budInp = document.getElementById("qcfGcpBudget");
        const usedInp = document.getElementById("qcfGcpUsed");
        if (budInp) budInp.value = cfg.paid_api_monthly_usd > 0 ? String(cfg.paid_api_monthly_usd) : "";
        if (usedInp) usedInp.value = cfg.paid_api_external_used_usd > 0 ? String(cfg.paid_api_external_used_usd) : "";
        dlg.showModal();
        budInp?.focus();
      };
    }

    const saveInlineQuotaAlertPatch = async (patch, successMsg) => {
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(patch),
        });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        if (successMsg) toast(successMsg);
      } catch (err) {
        toast("保存告警配置失败：" + err.message);
      }
    };

    const chkAlertOn = document.getElementById("chkQuotaAlertEnabled");
    if (chkAlertOn) {
      chkAlertOn.onchange = () => {
        const on = Boolean(chkAlertOn.checked);
        saveInlineQuotaAlertPatch({ low_quota_notify_enabled: on }, on ? "已开启用量低余量告警" : "已关闭用量低余量告警");
      };
    }

    root.querySelectorAll("[data-alert-pool]").forEach((chip) => {
      chip.onclick = () => {
        const poolId = chip.dataset.alertPool || "";
        if (!poolId) return;
        const curNotify = (latestQuotaData?.quota_config?.notify) || notifyCfg;
        const nextSet = new Set(Array.isArray(curNotify.selected_pools) ? curNotify.selected_pools : []);
        const adding = !nextSet.has(poolId);
        if (adding) nextSet.add(poolId);
        else nextSet.delete(poolId);
        const nextArr = Array.from(nextSet);
        saveInlineQuotaAlertPatch(
          { low_quota_selected_pools: nextArr },
          nextArr.length === 0 ? "已取消全部告警模型（当前不告警）" : (adding ? "已加入监控模型" : "已移除监控模型")
        );
      };
    });

    const btnClearAlertModels = document.getElementById("btnClearAlertModels");
    if (btnClearAlertModels) {
      btnClearAlertModels.onclick = () => {
        saveInlineQuotaAlertPatch({ low_quota_selected_pools: [] }, "已清空告警模型（当前不告警）");
      };
    }

    root.querySelectorAll("[data-alert-win]").forEach((btn) => {
      btn.onclick = () => {
        const mode = btn.dataset.alertWin || "both";
        const label = mode === "5h" ? "5h 滚动池" : (mode === "weekly" ? "Weekly 周池" : "5h + Weekly 双池");
        saveInlineQuotaAlertPatch({ low_quota_window_mode: mode }, "告警额度池已设为：" + label);
      };
    });

    root.querySelectorAll("[data-alert-pct]").forEach((btn) => {
      btn.onclick = () => {
        const pct = Number(btn.dataset.alertPct || 20);
        saveInlineQuotaAlertPatch({ low_quota_threshold_pct: pct }, "告警剩余比例阈值已设为 ≤ " + pct + "%");
      };
    });

    const inpAlertPct = document.getElementById("inpQuotaAlertThreshold");
    const btnSaveAlertPct = document.getElementById("btnSaveQuotaAlertThreshold");
    const applyCustomAlertPct = () => {
      const raw = Number(inpAlertPct?.value || 20);
      const clamped = Number.isFinite(raw) ? Math.max(5, Math.min(80, Math.round(raw))) : 20;
      if (inpAlertPct) inpAlertPct.value = String(clamped);
      saveInlineQuotaAlertPatch({ low_quota_threshold_pct: clamped }, "告警剩余比例阈值已设为 ≤ " + clamped + "%");
    };
    if (btnSaveAlertPct) btnSaveAlertPct.onclick = applyCustomAlertPct;
    if (inpAlertPct) {
      inpAlertPct.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          applyCustomAlertPct();
        }
      };
    }

    const btnTestQuotaAlertInline = document.getElementById("btnTestQuotaAlertInline");
    if (btnTestQuotaAlertInline) {
      btnTestQuotaAlertInline.onclick = () => {
        if (window.webkit?.messageHandlers?.notifyLowQuota) {
          window.webkit.messageHandlers.notifyLowQuota.postMessage({
            title: "Gemini Cooperation 用量告警测试",
            body: "通知链路正常：仅对已勾选模型在所选额度池（" + winModeText + "）剩余 ≤ " + alertThreshold + "% 时推送提醒。",
          });
          toast("已发送测试告警通知");
        } else {
          toast("请在原生 Gemini Cooperation 浮窗中测试系统通知");
        }
      };
    }

    const openNotifyBtn = document.getElementById("btnOpenQuotaNotify") || document.getElementById("btnOpenQuotaNotifyInSettings");
    if (openNotifyBtn) {
      openNotifyBtn.onclick = () => {
        document.getElementById("syncDialog")?.close?.();
        const dlg = document.getElementById("quotaNotifyDialog");
        if (!dlg) return;
        const cfg = latestQuotaData?.quota_config || data.quota_config || {};
        const notifyChk = document.getElementById("qcfNotifyEnabled");
        const thInp = document.getElementById("qcfNotifyThreshold");
        if (notifyChk) notifyChk.checked = cfg.notify?.enabled !== false;
        if (thInp) thInp.value = String(cfg.notify?.threshold_pct ?? 20);
        dlg.showModal();
      };
    }

    const syncGcpBtn = document.getElementById("btnSyncGcpCredits");
    if (syncGcpBtn) {
      syncGcpBtn.onclick = async () => {
        syncGcpBtn.disabled = true;
        syncGcpBtn.textContent = "同步中…";
        try {
          const res = await api("/api/cooperation/quota/sync-gcp", { method: "POST", body: JSON.stringify({}) });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          }
          toast(res?.message || (res?.ok ? "GCP 赠金账单已同步" : "GCP 同步未成功，可点「设预算」手动设置"));
        } catch (err) {
          toast("GCP 同步失败：" + err.message);
        } finally {
          syncGcpBtn.disabled = false;
          syncGcpBtn.textContent = "同步 GCP 账单";
        }
      };
    }

    const wakeupBtn = document.getElementById("btnTriggerFleetWakeup");
    if (wakeupBtn) {
      wakeupBtn.onclick = async () => {
        wakeupBtn.disabled = true;
        wakeupBtn.textContent = "唤醒中…";
        try {
          const res = await api("/api/cooperation/quota/wakeup", { method: "POST", body: JSON.stringify({}) });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          }
          toast(res?.message || (res?.ok ? "已触发 5h 窗口唤醒" : "在 Antigravity 任意提问一次即可启动 5h 计时"));
        } catch (err) {
          toast("唤醒失败：" + err.message);
        } finally {
          wakeupBtn.disabled = false;
          wakeupBtn.textContent = "一键唤醒";
        }
      };
    }

    const switchClientBtn = document.getElementById("btnSwitchClientAccount");
    if (switchClientBtn) {
      switchClientBtn.onclick = async () => {
        switchClientBtn.disabled = true;
        try {
          const res = await callNativeOpenGeminiAccountSwitcher();
          toast(res?.hint || (res?.ok ? "已打开 Gemini.app 账号切换入口" : "请直接在 Gemini.app 左下角头像菜单切换账号"));
        } finally {
          switchClientBtn.disabled = false;
        }
      };
    }

    const tierSel = document.getElementById("quotaTierSelect");
    if (tierSel) {
      tierSel.onchange = async () => {
        try {
          const res = await api("/api/cooperation/quota/track", {
            method: "POST",
            body: JSON.stringify({ tier_override: tierSel.value, account_id: acct.id }),
          });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          } else {
            await refreshQuotaPill(false);
          }
          toast("已切换方案：" + (tierSel.options[tierSel.selectedIndex]?.text || tierSel.value));
        } catch (err) {
          toast("切换方案失败：" + err.message);
        }
      };
    }

    const syncGemBtn = document.getElementById("btnSyncGeminiAppQuota");
    if (syncGemBtn) {
      syncGemBtn.onclick = async () => {
        syncGemBtn.disabled = true;
        syncGemBtn.textContent = "同步中…";
        try {
          if (window.webkit?.messageHandlers?.syncGeminiAppQuota) {
            const nativeRes = await callNativeSyncGeminiAppQuota();
            if (!nativeRes?.ok) {
              toast(nativeRes?.hint || "未能从 Gemini.app 读取官方用量");
              return;
            }
            const saved = await api("/api/cooperation/quota/gemini-app", {
              method: "POST",
              body: JSON.stringify({
                account_id: acct.id,
                current_used_pct: nativeRes.current_used_pct,
                current_reset: nativeRes.current_reset || "",
                weekly_used_pct: nativeRes.weekly_used_pct,
                weekly_reset: nativeRes.weekly_reset || "",
                ai_credits_remaining: nativeRes.ai_credits_remaining ?? null,
                updated_label: nativeRes.updated_label || "",
                source: "gemini_app_ax",
              }),
            });
            if (saved?.quota) {
              latestQuotaData = saved.quota;
              renderQuotaDashboard(saved.quota);
            } else {
              await refreshQuotaPill(false);
            }
            const curTxt = nativeRes.current_used_pct != null ? ("当前已用 " + nativeRes.current_used_pct + "%") : "";
            const wkTxt = nativeRes.weekly_used_pct != null ? ("每周已用 " + nativeRes.weekly_used_pct + "%") : "";
            toast("已同步官方用量到「" + (acct.label || acct.email || acct.id) + "」：" + [curTxt, wkTxt].filter(Boolean).join(" · "));
          } else {
            // Browser mode: bridge through running Gemini Cooperation.app over SSE
            const bridged = await api("/api/cooperation/quota/gemini-app/sync", {
              method: "POST",
              body: JSON.stringify({ account_id: acct.id }),
            });
            if (!bridged?.ok) {
              toast(bridged?.hint || "未能从 Gemini.app 同步官方用量");
              return;
            }
            if (bridged?.quota) {
              latestQuotaData = bridged.quota;
              renderQuotaDashboard(bridged.quota);
            } else {
              await refreshQuotaPill(false);
            }
            const oq = bridged.official_quota || {};
            const curTxt = oq.current_used_pct != null ? ("当前已用 " + oq.current_used_pct + "%") : "";
            const wkTxt = oq.weekly_used_pct != null ? ("每周已用 " + oq.weekly_used_pct + "%") : "";
            toast("已同步官方用量：" + [curTxt, wkTxt].filter(Boolean).join(" · "));
          }
        } catch (err) {
          toast("同步官方用量失败：" + err.message);
        } finally {
          syncGemBtn.disabled = false;
          syncGemBtn.textContent = "同步官方用量";
        }
      };
    }

    const refBtn = document.getElementById("btnQuotaForceRefresh");
    if (refBtn) {
      refBtn.onclick = async () => {
        refBtn.disabled = true;
        refBtn.textContent = "刷新中…";
        try {
          await refreshQuotaPill(true);
          toast("额度已刷新");
        } finally {
          refBtn.disabled = false;
          refBtn.textContent = "刷新额度";
        }
      };
    }

    root.querySelectorAll("[data-track-ent]").forEach((btn) => {
      btn.onclick = async () => {
        const key = btn.dataset.trackEnt;
        const title = btn.dataset.entTitle || key;
        const unit = btn.dataset.entUnit || "";
        const period = btn.dataset.entPeriod || "month";
        const prev = btn.dataset.entUsed || "0";
        const periodLabel = period === "day" ? "今日" : (period === "static" ? "当前" : "本月");
        const input = prompt("记录「" + title + "」" + periodLabel + "已用" + (unit ? ("（单位：" + unit + "）") : "") + "：", prev);
        if (input === null) return;
        const num = Number(String(input).trim());
        if (!Number.isFinite(num) || num < 0) {
          toast("请输入有效的非负数字");
          return;
        }
        try {
          const res = await api("/api/cooperation/quota/track", {
            method: "POST",
            body: JSON.stringify({ key, used: num, period, account_id: acct.id }),
          });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          } else {
            await refreshQuotaPill(false);
          }
          toast("已更新「" + title + "」已用记录");
        } catch (err) {
          toast("保存失败：" + err.message);
        }
      };
    });
  }

  const quotaAccountForm = document.getElementById("quotaAccountForm");
  if (quotaAccountForm) {
    quotaAccountForm.onsubmit = async (e) => {
      e.preventDefault();
      const email = document.getElementById("qafEmail")?.value?.trim() || "";
      const label = document.getElementById("qafLabel")?.value?.trim() || "";
      const tier_override = document.getElementById("qafTier")?.value || "auto";
      const switch_to = Boolean(document.getElementById("qafSwitch")?.checked);
      if (!email && !label) {
        toast("请填写 Google 邮箱");
        return;
      }
      try {
        const res = await api("/api/cooperation/quota/accounts", {
          method: "POST",
          body: JSON.stringify({ email, label, tier_override, switch_to }),
        });
        document.getElementById("quotaAccountDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        toast("已保存账号：" + (label || email));
      } catch (err) {
        toast("保存账号失败：" + err.message);
      }
    };
  }

  const deepseekKeyForm = document.getElementById("deepseekKeyForm");
  if (deepseekKeyForm) {
    deepseekKeyForm.onsubmit = async (e) => {
      e.preventDefault();
      const deepseek_api_key = document.getElementById("qcfDeepseekKey")?.value?.trim() || "";
      const deepseek_base_url = document.getElementById("qcfDeepseekUrl")?.value?.trim() || "";
      const clear_deepseek_key = Boolean(document.getElementById("qcfClearDeepseekKey")?.checked);
      const body = { clear_deepseek_key };
      if (deepseek_api_key) body.deepseek_api_key = deepseek_api_key;
      if (deepseek_base_url) body.deepseek_base_url = deepseek_base_url;
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(body),
        });
        document.getElementById("deepseekKeyDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(true);
        }
        toast(clear_deepseek_key ? "已清除 DeepSeek API Key" : "DeepSeek API Key 已保存并刷新余额");
      } catch (err) {
        toast("保存 DeepSeek Key 失败：" + err.message);
      }
    };
  }

  const gcpBudgetForm = document.getElementById("gcpBudgetForm");
  if (gcpBudgetForm) {
    gcpBudgetForm.onsubmit = async (e) => {
      e.preventDefault();
      const budRaw = document.getElementById("qcfGcpBudget")?.value?.trim() || "";
      const usedRaw = document.getElementById("qcfGcpUsed")?.value?.trim() || "";
      const body = {};
      if (budRaw !== "") body.paid_api_monthly_usd = Number(budRaw);
      if (usedRaw !== "") body.paid_api_external_used_usd = Number(usedRaw);
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(body),
        });
        document.getElementById("gcpBudgetDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(true);
        }
        toast("GCP 赠金预算已保存");
      } catch (err) {
        toast("保存预算失败：" + err.message);
      }
    };
  }

  const quotaNotifyForm = document.getElementById("quotaNotifyForm");
  if (quotaNotifyForm) {
    quotaNotifyForm.onsubmit = async (e) => {
      e.preventDefault();
      const low_quota_notify_enabled = Boolean(document.getElementById("qcfNotifyEnabled")?.checked);
      const low_quota_threshold_pct = Number(document.getElementById("qcfNotifyThreshold")?.value || 20);
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify({ low_quota_notify_enabled, low_quota_threshold_pct }),
        });
        document.getElementById("quotaNotifyDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        toast("低额度提醒设置已保存");
      } catch (err) {
        toast("保存提醒设置失败：" + err.message);
      }
    };
  }

  const btnTestLowNotify = document.getElementById("btnTestLowQuotaNotify");
  if (btnTestLowNotify) {
    btnTestLowNotify.onclick = () => {
      if (window.webkit?.messageHandlers?.notifyLowQuota) {
        window.webkit.messageHandlers.notifyLowQuota.postMessage({
          title: "Gemini Cooperation 低额度测试提醒",
          body: "系统通知链路正常：当任一模型池剩余额度低于阈值时会自动推送提醒。",
        });
        toast("已发送测试系统通知");
      } else {
        toast("请在原生 Gemini Cooperation 浮窗中测试系统通知");
      }
    };
  }

  const quotaPillBtn = document.getElementById("quotaPill");
  const quotaPopoverEl = document.getElementById("quotaPopover");
  if (quotaPillBtn && quotaPopoverEl) {
    quotaPillBtn.onclick = (e) => {
      e.stopPropagation();
      const quotaTab = document.querySelector('.tab-btn[data-tab="quota"]');
      const quotaView = document.getElementById("view-quota");
      if (quotaTab && quotaView && !quotaView.classList.contains("active")) {
        quotaTab.click();
        return;
      }
      quotaPopoverEl.classList.toggle("open");
      if (quotaPopoverEl.classList.contains("open") && latestQuotaData) {
        renderQuotaPopover(latestQuotaData);
      }
    };
    document.addEventListener("click", (e) => {
      if (quotaPopoverEl.classList.contains("open") && !e.target.closest("#quotaWrap")) {
        quotaPopoverEl.classList.remove("open");
      }
    });
  }

  async function refreshQuotaPill(force = false) {
    const pill = document.getElementById("quotaPill");
    const pillText = document.getElementById("quotaPillText");
    const pillBar = document.getElementById("quotaPillBar");
    try {
      const data = await api("/api/cooperation/quota" + (force ? "?force=1" : ""));
      latestQuotaData = data;
      renderQuotaDashboard(data);
      if (pill && data && data.available && data.label) {
        if (pillText) pillText.textContent = data.label;
        else pill.textContent = data.label;
        if (pillBar) {
          const pct = Number.isFinite(Number(data.pct)) ? Math.max(0, Math.min(100, Number(data.pct))) : 100;
          pillBar.style.width = pct.toFixed(0) + "%";
          pillBar.className = "quota-bar-fill " + quotaBarToneClass(pct);
        }
        pill.title = (data.title || "本机实时额度监控") + " · 点击切到额度总览";
        pill.style.display = "inline-flex";
        if (quotaPopoverEl && quotaPopoverEl.classList.contains("open")) {
          renderQuotaPopover(data);
        }
      } else if (pill) {
        pill.style.display = "none";
      }
    } catch {
      if (pill) pill.style.display = "none";
    }
  }

  // Expose clean hooks for modular Coding HUD (/cooperation/hud/hud.js)
  window.__COOPERATION_HOOKS__ = {
    api,
    toast,
    esc,
    copyText,
    loadState,
    getCurrentSession: () => currentGeminiSession,
    sendPayloadToGemini,
    setQueueImageFromBase64: (b64, name = "screenshot.png") => {
      if (!b64) return;
      if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) {
        toast("单条最多附带 " + MAX_QUEUE_IMAGES + " 张图片");
        return;
      }
      pendingImageAttachments.push({
        name,
        base64: b64,
        dataUrl: "data:image/png;base64," + b64,
      });
      renderQueueImagesBar();
      toast("已附带区域截图（共 " + pendingImageAttachments.length + " 张）");
    },
  };

  // Passive zero-flash quota update pushed by native Gemini Cooperation.app every 5s whenever Usage window is open
  let lastPassiveQuotaSig = "";
  let lastPassiveQuotaAt = 0;
  window.__onPassiveGeminiQuotaUpdate = async (payload) => {
    if (!payload || !payload.ok) return;
    if (payload.current_used_pct == null && payload.weekly_used_pct == null) return;
    const sig = [
      payload.current_used_pct ?? "",
      payload.current_reset || "",
      payload.weekly_used_pct ?? "",
      payload.weekly_reset || "",
      payload.ai_credits_remaining ?? "",
      payload.updated_label || "",
    ].join("|");
    const now = Date.now();
    if (sig === lastPassiveQuotaSig && now - lastPassiveQuotaAt < 12000) return;
    lastPassiveQuotaSig = sig;
    lastPassiveQuotaAt = now;
    try {
      const saved = await api("/api/cooperation/quota/gemini-app", {
        method: "POST",
        body: JSON.stringify({
          account_id: latestQuotaData?.account?.id || "",
          current_used_pct: payload.current_used_pct,
          current_reset: payload.current_reset || "",
          weekly_used_pct: payload.weekly_used_pct,
          weekly_reset: payload.weekly_reset || "",
          ai_credits_remaining: payload.ai_credits_remaining ?? null,
          updated_label: payload.updated_label || "",
          source: "gemini_app_passive_ax",
        }),
      });
      if (saved?.quota) {
        latestQuotaData = saved.quota;
        renderQuotaDashboard(saved.quota);
      }
    } catch {}
  };

  // ===== SSE REAL-TIME SYNC =====
  let sseHadConnectedOnce = false;
  let sseWasDisconnected = false;
  function connectSse() {
    const es = new EventSource("/api/cooperation/events");
    es.onopen = () => {
      updateLiveSyncUi(true);
      if (sseHadConnectedOnce && sseWasDisconnected) {
        location.reload();
        return;
      }
      sseHadConnectedOnce = true;
      sseWasDisconnected = false;
    };
    es.addEventListener("change", (e) => {
      let entity = "";
      try { entity = JSON.parse(e?.data || "{}")?.entity || ""; } catch {}
      const queueOnly = entity === "queue";
      if (_sseChangeTimer) clearTimeout(_sseChangeTimer);
      _sseChangeTimer = setTimeout(() => {
        _sseChangeTimer = null;
        loadState({ queueOnly }).catch(() => {});
        if (!queueOnly) syncMcpFeatureSetting();
      }, 120);
    });
    es.addEventListener("quota_updated", () => {
      refreshQuotaPill(false);
    });
    es.addEventListener("sync_gemini_quota_request", async (e) => {
      if (!window.webkit?.messageHandlers?.syncGeminiAppQuota) return;
      let data = {};
      try { data = JSON.parse(e.data || "{}"); } catch {}
      const reqId = String(data.req_id || "");
      const accountId = String(data.account_id || latestQuotaData?.account?.id || "");
      const silentOnly = data.silent_only !== false;
      try {
        const nativeRes = await callNativeSyncGeminiAppQuota({ silentOnly });
        if (nativeRes?.ok) {
          await api("/api/cooperation/quota/gemini-app", {
            method: "POST",
            body: JSON.stringify({
              sync_req_id: reqId,
              account_id: accountId,
              current_used_pct: nativeRes.current_used_pct,
              current_reset: nativeRes.current_reset || "",
              weekly_used_pct: nativeRes.weekly_used_pct,
              weekly_reset: nativeRes.weekly_reset || "",
              ai_credits_remaining: nativeRes.ai_credits_remaining ?? null,
              updated_label: nativeRes.updated_label || "",
              source: "gemini_app_ax",
            }),
          });
        } else {
          await api("/api/cooperation/quota/gemini-app", {
            method: "POST",
            body: JSON.stringify({
              sync_req_id: reqId,
              sync_failed: true,
              hint: nativeRes?.hint || "未能从 Gemini.app 读取官方用量",
            }),
          });
        }
      } catch (err) {
        api("/api/cooperation/quota/gemini-app", {
          method: "POST",
          body: JSON.stringify({ sync_req_id: reqId, sync_failed: true, hint: err?.message || "同步失败" }),
        }).catch(() => {});
      }
    });
    es.addEventListener("quota_updated", () => {
      refreshQuotaPill(false);
    });
    es.addEventListener("quota_wakeup_update", (e) => {
      try {
        const payload = JSON.parse(e.data || "{}");
        if (payload?.wakeup_states) {
          syncWakeupStatesFromServer(payload.wakeup_states);
        }
        if (payload?.pool && (payload.status === "done" || payload.status === "error")) {
          localWakingPools.set(payload.pool, {
            status: payload.status,
            startedAt: payload.started_at ? Date.parse(payload.started_at) : Date.now(),
            finishedAt: Date.now(),
            message: payload.message || "",
          });
          ensureWakeupTicker();
          if (payload.message) toast(payload.message);
        }
        if (payload?.quota) {
          latestQuotaData = payload.quota;
          renderQuotaDashboard(payload.quota);
        }
        if (payload?.status === "done") {
          setTimeout(() => { refreshQuotaPill(true); }, 1500);
        }
      } catch {}
    });
    for (const evtName of ["tool_event", "control_state", "changes_updated", "workspace_changed", "verify_gate", "external_sync", "pin_state", "pin_approval_required", "tunnel_updated", "research_job", "news_updated"]) {
      es.addEventListener(evtName, (e) => {
        try {
          window.__onCooperationSseEvent?.(evtName, JSON.parse(e.data || "{}"));
        } catch {}
      });
    }
    es.onerror = () => {
      sseWasDisconnected = true;
      updateLiveSyncUi(false);
      es.close();
      setTimeout(connectSse, 2500);
    };
  }

  // Strictly zero-popup auto-refresh: NEVER opens/flashes Gemini.app Settings window.
  // Gemini official quota updates 100% silently via:
  //   (1) Chrome extension extensions/gemini-web-bridge background sync (/api/cooperation/quota/web-sync), or
  //   (2) Passive zero-focus AXPress when Gemini.app's Usage window is already open/minimized in background.
  loadState().then(() => {
    if (state?.settings) {
      applyAutoUpdateSettingUi(state.settings.auto_check_updates !== false);
      const hotEnabled = state.settings.auto_hot_update !== false && state.settings.auto_hot_update !== "0";
      applyAutoHotUpdateSettingUi(hotEnabled);
      if (hotEnabled && window.webkit?.messageHandlers?.applyHotUpdate) {
        setTimeout(() => { runHotUpdateFlow({ silent: true, autoApply: true }).catch(() => {}); }, 6000);
      }
      if (!onbAutoPromptChecked && !state.settings.onboarding_completed && window.webkit?.messageHandlers?.getPermissionsStatus) {
        onbAutoPromptChecked = true;
        setTimeout(() => openOnboardingWizard(1), 550);
      }
    }
  }).catch(() => {});
  syncMcpFeatureSetting();
  connectSse();
  refreshQuotaPill();
  setTimeout(() => { getDispatchBusyState({ includeSidebar: true }).catch(() => {}); }, 1200);
  document.querySelector('.tab-btn[data-tab="conversations"]')?.addEventListener("click", () => {
    getDispatchBusyState({ includeSidebar: true }).catch(() => {});
  });
  // Auto-refresh Quota dashboard every 30s while visible (SSE pushes instant updates; strictly silent, zero popups)
  setInterval(() => {
    if (!document.hidden && document.getElementById("view-quota")?.classList.contains("active")) {
      refreshQuotaPill(false);
      window.__COOPERATION_NEWS__?.refreshQuotaResetBanner?.(false)?.catch?.(() => {});
    }
  }, 30000);
  setInterval(() => {
    if (!document.hidden) {
      getDispatchBusyState({ includeSidebar: true }).catch(() => {});
    }
  }, 60000);
})();
</script>
<script src="/cooperation/hud/hud.js"></script>
<script src="/cooperation/hud/news.js"></script>
<script src="/cooperation/hud/ops.js"></script>
</body>
</html>`;
}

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
    const resolved = path.resolve(HUD_DIR, relPath);
    if (!resolved.startsWith(HUD_DIR + path.sep) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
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

  const routeCtx = {
    verifyMutationAuth,
    broadcastSse,
    getCooperationToken,
  };

  if (await handleWorkspaceRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleChangesRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleVerifyGateRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleSyncRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleNewsRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleTunnelRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handlePinRoutes(req, res, effectivePath, url, routeCtx)) return true;
  if (await handleResearchBridgeRoutes(req, res, effectivePath, url, routeCtx)) return true;

  pathname = effectivePath;

  if (pathname.startsWith("/cooperation/vendor/") && req.method === "GET") {
    const relPath = decodeURIComponent(pathname.slice("/cooperation/vendor/".length));
    const resolved = path.resolve(VENDOR_DIR, relPath);
    if (!resolved.startsWith(VENDOR_DIR + path.sep) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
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
    sseClients.add(res);
    ensureVersionPolling();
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

  if (pathname === "/api/cooperation/clipboard" && req.method === "GET") {
    try {
      const text = await readMacClipboard();
      sendJson(res, 200, { ok: true, text });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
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
    sendJson(res, 200, getAllSettings());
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
      sendJson(res, 200, await writeMacClipboard(body.text ?? ""));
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
      if (body.mcp_enabled !== undefined) setSetting("mcp_enabled", body.mcp_enabled ? "1" : "0");
      if (body.onboarding_completed !== undefined) {
        setSetting("onboarding_completed", body.onboarding_completed ? "1" : "0");
      }
      if (body.auto_check_updates !== undefined) {
        setSetting("auto_check_updates", body.auto_check_updates ? "1" : "0");
      }
      if (body.auto_hot_update !== undefined) {
        setSetting("auto_hot_update", body.auto_hot_update ? "1" : "0");
      }
      sendJson(res, 200, { ok: true, settings: getAllSettings() });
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
      const baseExportDir = settings.effective_export_dir || path.join(os.homedir(), "Documents", "GeminiExports");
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
      const homeDir = os.homedir();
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
          } else if (src.startsWith("/") || src.startsWith("~/")) {
            const resolved = path.resolve(src.startsWith("~/") ? path.join(homeDir, src.slice(2)) : src);
            if (resolved.startsWith(homeDir) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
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
        await new Promise((resolve, reject) => {
          execFile("/usr/bin/zip", ["-rq", candidateZip, bundleName], { cwd: baseExportDir, timeout: 15000 }, (err) => {
            if (err) reject(err);
            else resolve();
          });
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
      let textToSend = "";

      if (body.text && String(body.text).trim()) {
        textToSend = String(body.text).trim();
      } else if (body.id) {
        item = getQueueItemById(String(body.id));
        if (!item) {
          sendJson(res, 404, { ok: false, error: "Queue item not found" });
          return true;
        }
        textToSend = item.content;
        item = updateQueueItem(item.id, { status: "sent", updated_by: "User" });
      } else if (body.pop_next) {
        item = popNextQueueItem();
        if (!item) {
          sendJson(res, 200, { ok: true, item: null, copied: false, pasted: false });
          return true;
        }
        textToSend = item.content;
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
      if (item && item.id && !pasteRes.pasted) {
        item = updateQueueItem(item.id, { status: "pending", updated_by: "User" }) || item;
      }
      sendJson(res, 200, { ...pasteRes, item });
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
        "", "默认会话", "当前会话", "Gemini", "Google Gemini", "新会话", "新对话", "New chat", "New Chat",
        "常规", "快速查看", "扩展程序", "用量限额", "用量", "使用限额", "设置", "偏好设置",
        "快捷键", "账号", "帐户", "隐私", "关于", "外观", "通知", "通用",
        "general", "extensions", "quick look", "usage", "usage limits", "settings", "preferences",
        "shortcuts", "account", "privacy", "about", "appearance", "notifications",
      ]);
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
      let primaryConv = null;

      const upsertTrackedConv = ({ rawTitle, rawSessionKey = "", rawConvId = "", isPinned = false }) => {
        const cleanTitle = String(rawTitle || "").trim();
        if (genericTitles.has(cleanTitle) || cleanTitle.length < 2) return null;
        const cleanConvId = String(rawConvId || "").trim();
        const sKey = String(rawSessionKey || "").trim() || makeSessionKeyFromTitle(cleanTitle);
        if ((cleanConvId && dismissedSet.has(cleanConvId)) || (sKey && dismissedSet.has(sKey))) {
          return null;
        }
        const localMeta = cleanConvId ? localById.get(cleanConvId) : null;
        const realUpdatedAt = localMeta?.last_reply_at || localMeta?.updated_at || undefined;

        const found = existingAll.find(
          (c) =>
            (cleanConvId && c.gemini_conv_id === cleanConvId) ||
            (sKey && sKey !== "sess_default" && c.session_key === sKey) ||
            String(c.title || "").trim().toLowerCase() === cleanTitle.toLowerCase(),
        );

        if (found) {
          const needsId = Boolean(cleanConvId) && found.gemini_conv_id !== cleanConvId;
          const needsKey = !found.session_key || found.session_key === "sess_default" || found.session_key !== sKey;
          const needsTitle = found.title !== cleanTitle;
          const needsPin = isPinned && !found.is_starred;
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
          is_starred: Boolean(isPinned),
          tags: [],
          summary: "",
          updated_at: realUpdatedAt,
        });
        existingAll.push(created);
        createdCount += 1;
        return created;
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

      sendJson(res, 200, {
        ok: true,
        created: createdCount > 0,
        created_count: createdCount,
        updated_count: updatedCount,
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
