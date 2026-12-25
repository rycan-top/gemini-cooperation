const BRIDGE_BASE = "http://127.0.0.1:3848/api/cooperation/research/bridge";
const QUOTA_WEB_SYNC_URL = "http://127.0.0.1:3848/api/cooperation/quota/web-sync";
const EXT_VERSION = "1.1.15";
let busyJobId = null;
let streamActive = false;
let streamRetryTimer = null;
let lastWebGenerating = false;

async function pushWebQuotaUpdate(payload) {
  if (!payload || typeof payload !== "object") return;
  await fetch(QUOTA_WEB_SYNC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

async function pushWebSessions(payload) {
  if (!payload || !Array.isArray(payload.conversations)) return;
  await fetch(`${BRIDGE_BASE}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "gwb_quota_update" && msg.payload) {
    pushWebQuotaUpdate(msg.payload);
  } else if (msg?.type === "gwb_heartbeat") {
    if (typeof msg.generating === "boolean") lastWebGenerating = msg.generating;
    if (msg.web_sessions) pushWebSessions(msg.web_sessions);
    pollOnce();
  }
});

async function triggerSilentGeminiQuotaRefresh() {
  try {
    const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: "gwb_refresh_gemini_quota" }).catch(() => {});
      }
    }
  } catch {}
}

function preserveAccountPrefix(targetUrl, currentTabUrl) {
  const want = String(targetUrl || "").trim();
  if (!want || !want.startsWith("https://gemini.google.com/")) return want;
  if (/^https:\/\/gemini\.google\.com\/u\/\d+\//.test(want)) return want;
  const m = String(currentTabUrl || "").match(/^https:\/\/gemini\.google\.com(\/u\/\d+)\//);
  if (!m) return want;
  return want.replace(/^https:\/\/gemini\.google\.com\//, `https://gemini.google.com${m[1]}/`);
}

function extractConvIdFromUrl(u) {
  const m = String(u || "").match(/\/app\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : "";
}

async function pickBestGeminiTab(tabs, targetUrl = "") {
  if (!Array.isArray(tabs) || tabs.length === 0) return null;
  if (tabs.length === 1) return tabs[0];
  const wantConvId = extractConvIdFromUrl(targetUrl);
  if (wantConvId) {
    const exact = tabs.find((t) => extractConvIdFromUrl(t.url) === wantConvId);
    if (exact) return exact;
  }
  let focusedWinId = null;
  try {
    const win = await chrome.windows.getLastFocused();
    if (win && win.id != null) focusedWinId = win.id;
  } catch {}
  if (focusedWinId != null) {
    const activeInFocused = tabs.find((t) => t.active && t.windowId === focusedWinId);
    if (activeInFocused) return activeInFocused;
  }
  const anyActive = tabs.find((t) => t.active);
  if (anyActive) return anyActive;
  return tabs[tabs.length - 1];
}

async function findOrOpenGeminiTab(targetUrl = "") {
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  const best = await pickBestGeminiTab(tabs, targetUrl);
  if (best) return best;
  return chrome.tabs.create({ url: targetUrl || "https://gemini.google.com/app", active: false });
}

async function waitForTabReady(tabId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let injected = false;
  while (Date.now() < deadline) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: "gwb_ping" });
      if (pong && pong.ok) return true;
    } catch {
      // Tab was already open before extension loaded/reloaded — inject content.js dynamically
      if (!injected && chrome.scripting?.executeScript) {
        injected = true;
        try {
          await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 450));
  }
  return false;
}

async function reportComplete(payload) {
  await fetch(`${BRIDGE_BASE}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

async function pollOnce() {
  if (busyJobId) return;
  try {
    const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    const bestTab = await pickBestGeminiTab(tabs);
    const tabUrl = bestTab?.url || "";
    const busyParam = tabUrl && lastWebGenerating ? "1" : "0";
    const url = `${BRIDGE_BASE}/poll?ext_ver=${encodeURIComponent(EXT_VERSION)}&tab_url=${encodeURIComponent(tabUrl)}&busy=${busyParam}`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    if (data?.refresh_quota) {
      triggerSilentGeminiQuotaRefresh();
    }
    if (!data?.ok || !data.job) return;

    const job = data.job;
    busyJobId = job.id;
    try {
      const rawTargetUrl = String(job.target_url || "").trim();
      const tab = await findOrOpenGeminiTab(rawTargetUrl);
      const targetUrl = preserveAccountPrefix(rawTargetUrl, tab?.url || "");
      if (targetUrl && targetUrl.startsWith("https://gemini.google.com/")) {
        const curUrl = String(tab.url || "").split("?")[0].replace(/\/+$/, "");
        const wantUrl = targetUrl.split("?")[0].replace(/\/+$/, "");
        if (curUrl !== wantUrl) {
          await chrome.tabs.update(tab.id, { url: targetUrl });
          await new Promise((r) => setTimeout(r, 1400));
        }
      }
      const ready = await waitForTabReady(tab.id, 18000);
      if (!ready) {
        await reportComplete({
          job_id: job.id,
          needs_attention: true,
          error: "Gemini Web 标签页未就绪，请检查是否已登录 gemini.google.com",
        });
        return;
      }

      const reply = await chrome.tabs.sendMessage(tab.id, {
        type: "gwb_run_job",
        job,
      });

      if (reply?.ok && reply.result_markdown) {
        await reportComplete({
          job_id: job.id,
          result_markdown: reply.result_markdown,
          ...(reply.conv_id ? { conv_id: reply.conv_id } : {}),
          ...(reply.tab_url ? { tab_url: reply.tab_url } : {}),
        });
      } else {
        await reportComplete({
          job_id: job.id,
          needs_attention: Boolean(reply?.needs_attention),
          error: reply?.error || "Gemini Web 未返回有效内容",
        });
      }
    } catch (err) {
      await reportComplete({
        job_id: job.id,
        error: String(err?.message || err),
      });
    } finally {
      busyJobId = null;
    }
  } catch {
    // Cooperation server not running or offline
  }
}

async function reinjectOpenGeminiTabs() {
  if (!chrome.scripting?.executeScript) return;
  try {
    const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    for (const tab of tabs) {
      if (tab.id) {
        chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["quota_main_world.js"], world: "MAIN" }).catch(() => {});
        chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] }).catch(() => {});
      }
    }
  } catch {}
}

async function connectBridgeStream() {
  if (streamActive) return;
  streamActive = true;
  if (streamRetryTimer) {
    clearTimeout(streamRetryTimer);
    streamRetryTimer = null;
  }
  try {
    const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    const bestTab = await pickBestGeminiTab(tabs);
    const tabUrl = bestTab?.url || "";
    const url = `${BRIDGE_BASE}/stream?ext_ver=${encodeURIComponent(EXT_VERSION)}&tab_url=${encodeURIComponent(tabUrl)}`;
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok || !res.body) throw new Error("stream_failed");
    // Immediately check if any queued job is waiting
    pollOnce();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      if (buf.includes("event: job")) {
        buf = "";
        pollOnce();
      } else if (buf.length > 4096) {
        buf = buf.slice(-512);
      }
    }
  } catch {
    // Server offline or restarting — retry automatically
  } finally {
    streamActive = false;
    streamRetryTimer = setTimeout(connectBridgeStream, 2000);
  }
}

chrome.tabs.onRemoved.addListener(() => {
  pollOnce();
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && String(tab?.url || "").startsWith("https://gemini.google.com/")) {
    pollOnce();
  }
});

chrome.runtime.onInstalled.addListener(() => {
  reinjectOpenGeminiTabs();
  connectBridgeStream();
  pollOnce();
});
chrome.runtime.onStartup.addListener(() => {
  reinjectOpenGeminiTabs();
  connectBridgeStream();
  pollOnce();
});

// Keep lightweight heartbeat + SSE stream + 1-min alarm wake & silent quota sync
setInterval(() => {
  if (!streamActive) connectBridgeStream();
  pollOnce();
}, 4000);
chrome.alarms.create("gwb_poll_keepalive", { periodInMinutes: 1 });
chrome.alarms.create("gwb_quota_refresh", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gwb_poll_keepalive") {
    connectBridgeStream();
    pollOnce();
  }
  if (alarm.name === "gwb_quota_refresh") triggerSilentGeminiQuotaRefresh();
});
reinjectOpenGeminiTabs();
connectBridgeStream();
pollOnce();
setTimeout(triggerSilentGeminiQuotaRefresh, 4000);
