import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";
import { chromeCandidates } from "../platform.js";

const CHROME_CANDIDATES = chromeCandidates();

export function findLocalChromeBinary() {
  for (const bin of CHROME_CANDIDATES) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForCdpTarget(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = Array.isArray(targets)
          ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
          : null;
        if (page) return page;
      }
    } catch {
      // retry until Chrome binds CDP port
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for headless Chrome DevTools port.");
}

class MinimalCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), timeoutMs);
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || "CDP WebSocket error"));
      });
      ws.addEventListener("message", (evt) => {
        let msg;
        try {
          msg = JSON.parse(String(evt.data || ""));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej, timer: t } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(t);
          if (msg.error) rej(new Error(msg.error.message || "CDP command failed"));
          else res(msg.result || {});
        } else if (msg.method) {
          const handlers = this.listeners.get(msg.method) || [];
          for (const fn of handlers) {
            try {
              fn(msg.params || {});
            } catch {
              // ignore handler errors
            }
          }
        }
      });
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("CDP WebSocket is not open"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}


export const POPUP_MAX_HEIGHT = 320;

/**
 * Turn raw page detections into structured UI issues. Pure (no browser) so
 * the thresholds are unit-testable:
 * - NATIVE_SELECT_DETECTED: a visible native <select> (project rule: use a
 *   fixed-height scrollable custom dropdown instead).
 * - POPUP_OUT_OF_VIEWPORT: popup rect extends beyond the viewport.
 * - POPUP_UNBOUNDED_HEIGHT: popup taller than 320px with no internal
 *   scrolling (overflow-y auto/scroll + scrollable content).
 * - HORIZONTAL_OVERFLOW: surfaced from the existing overflow detection.
 */
export function buildUiIssues(pageInfo = {}) {
  const issues = [];
  const viewport = pageInfo.viewport || {};
  const vw = Number(viewport.width) || 0;
  const vh = Number(viewport.height) || 0;

  for (const sel of pageInfo.native_selects || []) {
    issues.push({
      code: "NATIVE_SELECT_DETECTED",
      severity: "warning",
      message: `Visible native <select>${sel.id ? `#${sel.id}` : ""} detected; use a fixed-height scrollable custom dropdown instead.`,
      element: sel,
    });
  }

  for (const popup of pageInfo.popups || []) {
    const rect = popup.rect || {};
    if (
      vw > 0 && vh > 0 &&
      (rect.left < -2 || rect.top < -2 || rect.right > vw + 2 || rect.bottom > vh + 2)
    ) {
      issues.push({
        code: "POPUP_OUT_OF_VIEWPORT",
        severity: "warning",
        message: `Popup ${popup.selector || popup.tag || ""} extends beyond the viewport (${vw}x${vh}).`,
        element: popup,
        viewport: { width: vw, height: vh },
      });
    }
    if (Number(rect.height) > POPUP_MAX_HEIGHT && !popup.has_internal_scroll) {
      issues.push({
        code: "POPUP_UNBOUNDED_HEIGHT",
        severity: "warning",
        message: `Popup ${popup.selector || popup.tag || ""} is ${Math.round(rect.height)}px tall (> ${POPUP_MAX_HEIGHT}px) with no internal scrolling; cap its height and scroll internally.`,
        element: popup,
      });
    }
  }

  if (pageInfo.horizontal_overflow) {
    issues.push({
      code: "HORIZONTAL_OVERFLOW",
      severity: "warning",
      message: `Page scroll width ${pageInfo.scroll_width || "?"}px exceeds viewport width ${vw}px.`,
      elements: pageInfo.overflow_elements || [],
    });
  }
  return issues;
}

/**
 * In-page inspection script (evaluated via CDP). Returns raw detections;
 * issue classification happens in buildUiIssues above.
 */
export const INSPECT_PAGE_SCRIPT = `(() => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const sw = document.documentElement.scrollWidth;
  const headings = [...document.querySelectorAll("h1,h2,h3")].slice(0, 12).map(h => (h.innerText || "").trim()).filter(Boolean);
  const isVisible = (el, r) => {
    if (!r || r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) > 0;
  };
  const describe = (el, r) => ({
    tag: el.tagName,
    id: el.id || "",
    class_name: String(el.className || "").slice(0, 80),
    role: el.getAttribute("role") || "",
    selector: el.tagName.toLowerCase() + (el.id ? "#" + el.id : ""),
    text: (el.innerText || "").trim().slice(0, 40),
    rect: {
      left: Math.round(r.left), top: Math.round(r.top),
      right: Math.round(r.right), bottom: Math.round(r.bottom),
      width: Math.round(r.width), height: Math.round(r.height),
    },
  });
  const overflowEls = [];
  for (const el of document.querySelectorAll("button,input,select,a,section,header")) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.right > vw + 2) {
      overflowEls.push({ tag: el.tagName, id: el.id || "", text: (el.innerText || "").trim().slice(0, 40), right: Math.round(r.right) });
      if (overflowEls.length >= 10) break;
    }
  }
  const nativeSelects = [];
  for (const el of document.querySelectorAll("select")) {
    const r = el.getBoundingClientRect();
    if (!isVisible(el, r)) continue;
    nativeSelects.push({ ...describe(el, r), name: el.getAttribute("name") || "", option_count: el.options ? el.options.length : 0 });
    if (nativeSelects.length >= 10) break;
  }
  const popupSelector = [
    '[role="menu"]', '[role="listbox"]', '[role="dialog"]',
    '[class*="popup" i]', '[class*="dropdown" i]', '[class*="popover" i]',
    '[class*="menu" i]', '[class*="modal" i]',
    '[id*="popup" i]', '[id*="dropdown" i]', '[id*="popover" i]',
  ].join(",");
  const candidates = [...document.querySelectorAll(popupSelector)]
    .filter((el) => el.tagName !== "SELECT");
  const candidateSet = new Set(candidates);
  const popups = [];
  for (const el of candidates) {
    // Outermost popup only: a menu inside a dropdown is one popup, not two.
    let ancestor = el.parentElement;
    let nested = false;
    while (ancestor) {
      if (candidateSet.has(ancestor)) { nested = true; break; }
      ancestor = ancestor.parentElement;
    }
    if (nested) continue;
    const r = el.getBoundingClientRect();
    if (!isVisible(el, r)) continue;
    const cs = getComputedStyle(el);
    const role = el.getAttribute("role") || "";
    const positioned = cs.position === "fixed" || cs.position === "absolute";
    if (!positioned && role !== "dialog") continue;
    const overflowY = cs.overflowY;
    const hasInternalScroll =
      (overflowY === "auto" || overflowY === "scroll") &&
      el.scrollHeight > el.clientHeight + 2;
    popups.push({
      ...describe(el, r),
      position: cs.position,
      overflow_y: overflowY,
      scroll_height: el.scrollHeight,
      client_height: el.clientHeight,
      has_internal_scroll: hasInternalScroll,
    });
    if (popups.length >= 10) break;
  }
  return {
    final_url: location.href,
    title: document.title || "",
    viewport: { width: vw, height: vh },
    scroll_width: sw,
    horizontal_overflow: sw > vw + 2,
    overflow_elements: overflowEls,
    native_selects: nativeSelects,
    popups,
    headings,
    body_text: (document.body?.innerText || "").trim(),
  };
})()`;

export async function runInspectWebPage({
  url,
  viewport_width = 1280,
  viewport_height = 800,
  wait_ms = 1200,
  click_selector = "",
  screenshot_path = "",
  max_text_chars = 2500,
}) {
  assertSafeInspectUrl(url);
  const parsedUrl = new URL(String(url || "").trim());

  let resolvedShot = "";
  if (screenshot_path && screenshot_path.trim()) {
    resolvedShot = resolvePath(screenshot_path.trim());
    assertPathAllowed(resolvedShot);
  }

  const chromeBin = findLocalChromeBinary();
  if (!chromeBin) {
    throw new Error(
      "No local Chrome/Chromium binary found. Install Google Chrome or set MAC_MCP_CHROME_BIN.",
    );
  }

  const debugPort = await getFreePort();
  const tempProfile = await fsp.mkdtemp(path.join(os.tmpdir(), "mac-mcp-chrome-iso-"));
  const chromeArgs = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${tempProfile}`,
    `--window-size=${viewport_width},${viewport_height}`,
    "about:blank",
  ];

  const proc = spawn(chromeBin, chromeArgs, { stdio: ["ignore", "ignore", "pipe"] });
  let cdp = null;

  try {
    const target = await waitForCdpTarget(debugPort, 9000);
    cdp = new MinimalCdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();

    const consoleErrors = [];
    const consoleWarnings = [];
    const failedRequests = [];
    const requestUrls = new Map();
    let mainDocStatus = null;

    cdp.on("Runtime.consoleAPICalled", (p) => {
      const text = (p.args || [])
        .map((a) => a.value ?? a.description ?? a.type ?? "")
        .join(" ")
        .trim()
        .slice(0, 400);
      if (!text) return;
      if (p.type === "error") consoleErrors.push(text);
      else if (p.type === "warning") consoleWarnings.push(text);
    });

    cdp.on("Runtime.exceptionThrown", (p) => {
      const desc =
        p.exceptionDetails?.exception?.description ||
        p.exceptionDetails?.text ||
        "Uncaught JS exception";
      consoleErrors.push(String(desc).slice(0, 400));
    });

    cdp.on("Network.requestWillBeSent", (p) => {
      if (p.requestId && p.request?.url) {
        requestUrls.set(p.requestId, p.request.url);
      }
    });

    cdp.on("Network.responseReceived", (p) => {
      const status = Number(p.response?.status || 0);
      const reqUrl = p.response?.url || requestUrls.get(p.requestId) || "";
      if (p.type === "Document" && mainDocStatus === null) {
        mainDocStatus = status;
      }
      if (status >= 400) {
        failedRequests.push({ status, url: reqUrl, type: p.type || "" });
      }
    });

    cdp.on("Network.loadingFailed", (p) => {
      if (p.canceled) return;
      failedRequests.push({
        status: 0,
        url: requestUrls.get(p.requestId) || "",
        error: p.errorText || "loadingFailed",
      });
    });

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: viewport_width,
      height: viewport_height,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const loadPromise = new Promise((resolve) => {
      const t = setTimeout(resolve, 12_000);
      cdp.on("Page.loadEventFired", () => {
        clearTimeout(t);
        resolve();
      });
    });

    await cdp.send("Page.navigate", { url: parsedUrl.toString() });
    await loadPromise;

    if (wait_ms > 0) {
      await new Promise((r) => setTimeout(r, Math.min(wait_ms, 8000)));
    }

    let clickResult = null;
    if (click_selector && click_selector.trim()) {
      const evalClick = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const el = document.querySelector(${JSON.stringify(click_selector.trim())});
          if (!el) return { clicked: false, reason: "selector not found" };
          el.click();
          return { clicked: true, tag: el.tagName, text: (el.innerText || "").slice(0, 80) };
        })()`,
        returnByValue: true,
      });
      clickResult = evalClick?.result?.value || null;
      await new Promise((r) => setTimeout(r, 400));
    }

    const inspectEval = await cdp.send("Runtime.evaluate", {
      expression: INSPECT_PAGE_SCRIPT,
      returnByValue: true,
    });

    const pageInfo = inspectEval?.result?.value || {};
    let savedScreenshot = null;
    if (resolvedShot) {
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      if (shot?.data) {
        await fsp.mkdir(path.dirname(resolvedShot), { recursive: true });
        await fsp.writeFile(resolvedShot, Buffer.from(shot.data, "base64"));
        savedScreenshot = resolvedShot;
      }
    }

    return {
      ok: true,
      http_status: mainDocStatus,
      final_url: pageInfo.final_url || parsedUrl.toString(),
      title: pageInfo.title || "",
      viewport: pageInfo.viewport || { width: viewport_width, height: viewport_height },
      horizontal_overflow: Boolean(pageInfo.horizontal_overflow),
      overflow_elements: pageInfo.overflow_elements || [],
      native_select_count: (pageInfo.native_selects || []).length,
      popup_count: (pageInfo.popups || []).length,
      issues: buildUiIssues(pageInfo),
      console_error_count: consoleErrors.length,
      console_errors: consoleErrors.slice(0, 20),
      console_warnings: consoleWarnings.slice(0, 10),
      failed_request_count: failedRequests.length,
      failed_requests: failedRequests.slice(0, 20),
      headings: pageInfo.headings || [],
      click_result: clickResult,
      screenshot_path: savedScreenshot,
      text_excerpt: truncateText(pageInfo.body_text || "", max_text_chars),
    };
  } finally {
    cdp?.close();
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await fsp.rm(tempProfile, { recursive: true, force: true }).catch(() => {});
  }
}

function assertSafeInspectUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`Invalid URL: ${s}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked URL scheme "${parsed.protocol}" (only http/https allowed; file:// and others are blocked).`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // Block cloud metadata endpoints & IPv4/IPv6 link-local SSRF targets while allowing localhost/127.0.0.1 dev previews
  if (
    host === "169.254.169.254" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host.startsWith("169.254.") ||
    host === "100.100.100.200" ||
    host.startsWith("::ffff:a9fe:") ||
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("fe80:") ||
    host === "fd00:ec2::254"
  ) {
    throw new Error(`Blocked SSRF/metadata host: ${host}`);
  }
}

export function registerBrowserCheckTools(server) {
  server.tool(
    "inspect_web_page",
    "Open a local or preview web page in an ephemeral, isolated headless Chrome instance (never touches your real browser cookies) and inspect HTTP status, JS console errors, failed network requests, horizontal layout overflow, visible text, and optional screenshot. UI assertions are returned as structured issues: NATIVE_SELECT_DETECTED (visible native <select>), POPUP_OUT_OF_VIEWPORT, POPUP_UNBOUNDED_HEIGHT (popup >320px tall with no internal scrolling), HORIZONTAL_OVERFLOW. Use click_selector to open a dropdown/popup before asserting on it.",
    {
      url: z.string().min(1).describe("Target http:// or https:// URL (e.g. http://127.0.0.1:3847/cooperation)"),
      viewport_width: z.number().int().min(320).max(2560).optional().default(1280).describe("Viewport width in px (e.g. 450 for narrow panel check)"),
      viewport_height: z.number().int().min(320).max(2000).optional().default(800).describe("Viewport height in px"),
      wait_ms: z.number().int().min(0).max(8000).optional().default(1200).describe("Post-load hydration wait in ms (default 1200)"),
      click_selector: z.string().optional().describe("Optional CSS selector to click after load before inspecting"),
      screenshot_path: z.string().optional().describe("Optional absolute or ~ PNG path to save a screenshot"),
      max_text_chars: z.number().int().min(200).max(20_000).optional().default(2500),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async (args) => {
      try {
        assertSafeInspectUrl(args?.url);
        const result = await runInspectWebPage(args);
        return textResult(JSON.stringify(result));
      } catch (err) {
        return textResult(`Error inspecting web page: ${err.message}`, true);
      }
    },
  );
}
