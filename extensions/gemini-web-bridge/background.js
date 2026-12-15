const BRIDGE_BASE = "http://127.0.0.1:3848/api/cooperation/research/bridge";
const QUOTA_WEB_SYNC_URL = "http://127.0.0.1:3848/api/cooperation/quota/web-sync";
const EXT_VERSION = "1.1.0";
let busyJobId = null;

async function pushWebQuotaUpdate(payload) {
  if (!payload || typeof payload !== "object") return;
  await fetch(QUOTA_WEB_SYNC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "gwb_quota_update" && msg.payload) {
    pushWebQuotaUpdate(msg.payload);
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

async function findOrOpenGeminiTab() {
  const tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
  if (tabs.length > 0) {
    return tabs[0];
  }
  return chrome.tabs.create({ url: "https://gemini.google.com/app", active: false });
}

async function waitForTabReady(tabId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: "gwb_ping" });
      if (pong && pong.ok) return true;
    } catch {
      // content script still loading
    }
    await new Promise((r) => setTimeout(r, 500));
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
    const tabUrl = tabs[0]?.url || "";
    const url = `${BRIDGE_BASE}/poll?ext_ver=${encodeURIComponent(EXT_VERSION)}&tab_url=${encodeURIComponent(tabUrl)}`;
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
      const tab = await findOrOpenGeminiTab();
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

// Keep lightweight heartbeat every 3s while service worker is active, plus 1-min alarm wake & 2-min silent quota sync
setInterval(pollOnce, 3000);
chrome.alarms.create("gwb_poll_keepalive", { periodInMinutes: 1 });
chrome.alarms.create("gwb_quota_refresh", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "gwb_poll_keepalive") pollOnce();
  if (alarm.name === "gwb_quota_refresh") triggerSilentGeminiQuotaRefresh();
});
pollOnce();
setTimeout(triggerSilentGeminiQuotaRefresh, 4000);
