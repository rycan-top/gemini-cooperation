import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";

const CHROME_CANDIDATES = [
  process.env.MAC_MCP_CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
].filter(Boolean);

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

export async function runInspectWebPage({
  url,
  viewport_width = 1280,
  viewport_height = 800,
  wait_ms = 1200,
  click_selector = "",
  screenshot_path = "",
  max_text_chars = 2500,
}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol)) {
    throw new Error("Only http:// and https:// URLs are supported.");
  }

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
      expression: `(() => {
        const vw = window.innerWidth;
        const sw = document.documentElement.scrollWidth;
        const headings = [...document.querySelectorAll("h1,h2,h3")].slice(0, 12).map(h => (h.innerText || "").trim()).filter(Boolean);
        const overflowEls = [];
        for (const el of document.querySelectorAll("button,input,select,a,section,header")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.right > vw + 2) {
            overflowEls.push({ tag: el.tagName, id: el.id || "", text: (el.innerText || "").trim().slice(0, 40), right: Math.round(r.right) });
            if (overflowEls.length >= 10) break;
          }
        }
        return {
          final_url: location.href,
          title: document.title || "",
          viewport: { width: vw, height: window.innerHeight },
          scroll_width: sw,
          horizontal_overflow: sw > vw + 2,
          overflow_elements: overflowEls,
          headings,
          body_text: (document.body?.innerText || "").trim(),
        };
      })()`,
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

export function registerBrowserCheckTools(server) {
  server.tool(
    "inspect_web_page",
    "Open a local or preview web page in an ephemeral, isolated headless Chrome instance (never touches your real browser cookies) and inspect HTTP status, JS console errors, failed network requests, horizontal layout overflow, visible text, and optional screenshot.",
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
        const result = await runInspectWebPage(args);
        return textResult(JSON.stringify(result, null, 2));
      } catch (err) {
        return textResult(`Error inspecting web page: ${err.message}`, true);
      }
    },
  );
}
