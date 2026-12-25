(function () {
  if (window.__geminiWebBridgeInstalled) return;
  window.__geminiWebBridgeInstalled = true;

  function findComposer() {
    return (
      document.querySelector('rich-textarea [contenteditable="true"]') ||
      document.querySelector('div.ql-editor[contenteditable="true"]') ||
      document.querySelector('[role="textbox"][contenteditable="true"]') ||
      document.querySelector("textarea")
    );
  }

  function findSendButton() {
    return (
      document.querySelector('button[aria-label*="Send" i]') ||
      document.querySelector('button[aria-label*="发送"]') ||
      document.querySelector('button.send-button')
    );
  }

  function isGenerating() {
    return Boolean(
      document.querySelector('button[aria-label*="Stop" i]') ||
      document.querySelector('button[aria-label*="停止"]') ||
      document.querySelector('[data-test-id="stop-button"]'),
    );
  }

  function collectAssistantMessages() {
    const selectors = [
      "model-response message-content",
      "model-response .markdown",
      ".model-response-text",
      '[data-message-author-role="model"]',
    ];
    for (const sel of selectors) {
      const nodes = [...document.querySelectorAll(sel)];
      if (nodes.length > 0) return nodes;
    }
    return [];
  }

  function base64ToFile(att) {
    const bin = atob(att.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], att.name || "attachment", { type: att.mime || "application/octet-stream" });
  }

  function hasComposerImagePreview() {
    return Boolean(
      document.querySelector('img[src^="blob:"], .file-preview, [data-test-id*="image-preview"], .image-preview, uploader-file-preview'),
    );
  }

  async function attachFilesViaPaste(composer, attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return;
    // Prevent duplicate image paste on retry when the image is already attached in the composer
    if (hasComposerImagePreview()) return;
    try {
      const dt = new DataTransfer();
      for (const att of attachments) {
        if (att && att.base64) dt.items.add(base64ToFile(att));
      }
      if (dt.files.length > 0) {
        composer.focus();
        const pasteEvt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        composer.dispatchEvent(pasteEvt);
        // Wait for preview thumbnail to appear (up to 2.5s) before typing text
        const previewEnd = Date.now() + 2500;
        while (Date.now() < previewEnd && !hasComposerImagePreview()) {
          await new Promise((r) => setTimeout(r, 150));
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    } catch {
      // ignore if browser blocks synthetic paste; text prompt still goes through
    }
  }

  function insertTextIntoComposer(composer, text) {
    composer.focus();
    const cur = (composer.tagName === "TEXTAREA" ? composer.value : (composer.innerText || composer.textContent || "")).trim();
    if (cur === text.trim()) return;
    if (composer.tagName === "TEXTAREA") {
      composer.value = text;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    composer.textContent = "";
    const ok = document.execCommand("insertText", false, text);
    if (!ok || !composer.textContent || composer.textContent.trim().length < Math.min(10, text.trim().length)) {
      composer.textContent = text;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  async function runResearchJob(job) {
    // Never attempt to bypass login or verification challenges; hand back to user cleanly
    if (location.hostname !== "gemini.google.com" || location.pathname.includes("/signin")) {
      return { ok: false, needs_attention: true, error: "请在浏览器中先登录 gemini.google.com" };
    }

    const composer = findComposer();
    if (!composer) {
      return {
        ok: false,
        needs_attention: true,
        error: "未找到 Gemini 网页输入框（请确认已登录且页面未停留在验证弹窗）",
      };
    }

    if (job.mode === "chat" && isGenerating()) {
      return {
        ok: false,
        error: "web_busy",
      };
    }

    const beforeCount = collectAssistantMessages().length;
    const hasAtts = Array.isArray(job.attachments) && job.attachments.length > 0;
    await attachFilesViaPaste(composer, job.attachments || []);
    const textToSend = (job.mode === "chat" ? (job.prompt || job.full_prompt || "") : (job.full_prompt || job.prompt || "")).trim();
    if (textToSend) {
      insertTextIntoComposer(composer, textToSend);
    }
    // Wait for Angular to finish image upload & enable the send button (up to 10s for images, 2s for text)
    await new Promise((r) => setTimeout(r, 150));
    const waitEnd = Date.now() + (hasAtts ? 10000 : 2000);
    let sendBtn = findSendButton();
    while (Date.now() < waitEnd && (isGenerating() || !sendBtn || sendBtn.disabled || sendBtn.getAttribute("aria-disabled") === "true")) {
      await new Promise((r) => setTimeout(r, 180));
      sendBtn = findSendButton();
    }
    const triggerSend = () => {
      const btn = findSendButton();
      if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
        btn.click();
        return true;
      }
      if (!hasAtts) {
        composer.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }),
        );
      }
      return false;
    };
    triggerSend();

    // Direct queue chat mode: verify composer actually cleared OR Gemini started generating before confirming!
    if (job.mode === "chat") {
      const verifyDeadline = Date.now() + (hasAtts ? 5000 : 2800);
      let retried = false;
      while (Date.now() < verifyDeadline) {
        await new Promise((r) => setTimeout(r, 200));
        const curText = (composer.tagName === "TEXTAREA" ? composer.value : (composer.innerText || composer.textContent || "")).trim();
        if (isGenerating() || (!hasAtts && curText.length === 0) || (hasAtts && curText.length === 0 && !hasComposerImagePreview())) {
          // For newly created chats on /app, wait briefly (up to 2.5s) for Angular to assign /app/<conv_id>
          let convMatch = location.pathname.match(/\/app\/([A-Za-z0-9_-]{6,})/);
          if (!convMatch) {
            const urlDeadline = Date.now() + 2500;
            while (Date.now() < urlDeadline) {
              await new Promise((r) => setTimeout(r, 200));
              convMatch = location.pathname.match(/\/app\/([A-Za-z0-9_-]{6,})/);
              if (convMatch) break;
            }
          }
          return {
            ok: true,
            result_markdown: "已发送至 Gemini 网页版",
            ...(convMatch ? { conv_id: convMatch[1], tab_url: location.href } : { tab_url: location.href }),
          };
        }
        if (!retried && !isGenerating() && Date.now() > verifyDeadline - 1800) {
          retried = true;
          triggerSend();
        }
      }
      return { ok: false, error: "Gemini 网页版未确认发送，已保留在队列中等待确认" };
    }

    // Wait up to 3 minutes for Gemini Web to finish streaming and stabilize
    const deadline = Date.now() + 180_000;
    let lastText = "";
    let stableSince = 0;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 600));
      const nodes = collectAssistantMessages();
      if (nodes.length <= beforeCount) continue;
      const latest = nodes[nodes.length - 1];
      const text = (latest.innerText || latest.textContent || "").trim();
      const generating = isGenerating();

      if (text && !generating) {
        if (text === lastText) {
          if (!stableSince) stableSince = Date.now();
          if (Date.now() - stableSince >= 2000) {
            return { ok: true, result_markdown: text };
          }
        } else {
          lastText = text;
          stableSince = Date.now();
        }
      } else {
        lastText = text;
        stableSince = 0;
      }
    }

    if (lastText) {
      return { ok: true, result_markdown: lastText };
    }
    return { ok: false, error: "等待 Gemini Web 回复超时（180s）" };
  }

  // Cache real conversation titles fetched by MAIN-world MaZiqc RPC (works even when sidebar is collapsed!)
  const rpcConversationsById = new Map();
  function requestRpcConversationsRefresh() {
    try {
      window.postMessage({ source: "macmcp-quota-cmd", type: "refresh-conversations" }, location.origin);
    } catch {}
  }

  // Relay silent MAIN-world Gemini usage & conversations RPC snapshots to background worker
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (d && d.source === "macmcp-quota-main" && d.type === "usage-snapshot" && d.payload) {
      try {
        const hasMetrics = Boolean(d.payload.daily || d.payload.weekly);
        const tier = String(d.payload.tier || "").trim();
        const email = String(d.payload.email || "").trim().toLowerCase();
        chrome.runtime.sendMessage({
          type: "gwb_quota_update",
          payload: {
            ...(hasMetrics
              ? {
                  gemini_app: {
                    daily: d.payload.daily || null,
                    weekly: d.payload.weekly || null,
                    source: "gemini_web_rpc_auto",
                  },
                }
              : {}),
            ...(tier ? { tier } : {}),
            ...(email ? { email } : {}),
          },
        });
      } catch {}
    } else if (d && d.source === "macmcp-quota-main" && d.type === "conversations-snapshot" && Array.isArray(d.payload?.conversations)) {
      let changed = false;
      for (const c of d.payload.conversations) {
        if (!c || !c.id || !c.title) continue;
        const clean = String(c.title).replace(/\s+/g, " ").trim().slice(0, 100);
        if (!clean || isGenericWebTitle(clean)) continue;
        if (rpcConversationsById.get(c.id) !== clean) {
          rpcConversationsById.set(c.id, clean);
          changed = true;
        }
      }
      if (changed) pingBackground();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "gwb_ping") {
      sendResponse({ ok: true, hasComposer: Boolean(findComposer()) });
      return false;
    }
    if (msg?.type === "gwb_refresh_gemini_quota") {
      window.postMessage({ source: "macmcp-quota-cmd", type: "refresh-usage" }, location.origin);
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "gwb_run_job" && msg.job) {
      runResearchJob(msg.job)
        .then((res) => {
          // Immediately push fresh web_sessions & replay MaZiqc RPC so newly created chat titles echo back fast
          for (const delay of [1200, 2800, 5000, 8000, 12000, 18000]) {
            setTimeout(() => {
              requestRpcConversationsRefresh();
              pingBackground();
            }, delay);
          }
          // Trigger fresh usage RPC right after a reply finishes
          setTimeout(() => {
            window.postMessage({ source: "macmcp-quota-cmd", type: "refresh-usage" }, location.origin);
          }, 3000);
          sendResponse(res);
        })
        .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true;
    }
    return false;
  });

  const GENERIC_WEB_TITLES = new Set([
    "google gemini",
    "gemini",
    "new chat",
    "新对话",
    "新建对话",
    "新会话",
    "gemini 网页版",
    "gemini web",
  ]);
  function isGenericWebTitle(t) {
    const s = String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
    return !s || GENERIC_WEB_TITLES.has(s);
  }

  function readActiveHeaderTitle() {
    // When sidebar is collapsed, Gemini Web displays the active conversation title in the top bar
    const selectors = [
      '[data-test-id="conversation-title"]',
      'conversation-actions-menu .conversation-title',
      '.conversation-title-container .conversation-title',
      '.conversation-title-container',
      'top-bar-actions .conversation-title',
      'header .conversation-title',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      // Skip if inside sidebar
      if (el.closest?.('bard-sidenav, side-navigation-v2, conversations-list, .conversation-items-container')) continue;
      const txt = (el.innerText || el.textContent || "")
        .replace(/\b(?:more_vert|more_horiz|arrow_drop_down|expand_more|keyboard_arrow_down|push_pin|keep|delete|edit)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (txt && txt.length >= 1 && txt.length <= 100 && !isGenericWebTitle(txt)) {
        return txt;
      }
    }
    return "";
  }

  function collectWebConversations() {
    const seen = new Set();
    const list = [];
    const curPath = location.pathname || "";
    const curMatch = curPath.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
    const curId = curMatch ? curMatch[1] : "";
    const prefixMatch = curPath.match(/^(\/u\/\d+)(?=\/|$)/);
    const accountPrefix = prefixMatch ? prefixMatch[1] : "";
    const makeUrl = (id) => "https://gemini.google.com" + accountPrefix + "/app/" + id;

    // 1) Scan both anchor links (/app/<id>) AND Angular sidebar conversation items ([data-test-id="conversation"])
    const nodes = document.querySelectorAll('a[href*="/app/"], [data-test-id="conversation"], .conversation-items-container [role="button"], conversations-list [role="listitem"]');
    for (const el of nodes) {
      const a = el.tagName === "A" ? el : el.querySelector?.('a[href*="/app/"]');
      const href = a?.getAttribute?.("href") || el.getAttribute?.("href") || "";
      let id = "";
      const hm = href.match(/\/app\/([a-zA-Z0-9_-]{6,})/);
      if (hm) {
        id = hm[1];
      } else {
        // Gemini Angular sidebar stores conversation id in jslog attribute like 'c_45949ac872964572'
        const jslog = el.getAttribute?.("jslog") || el.closest?.("[jslog]")?.getAttribute?.("jslog") || "";
        const jm = jslog.match(/["'\[]c_([a-zA-Z0-9_-]{8,})/);
        if (jm) id = jm[1];
      }
      if (!id || seen.has(id)) continue;
      const titleEl = el.querySelector?.('.conversation-title, .gds-label-l, [class*="title"]') || el;
      const domTitle = (titleEl.innerText || titleEl.textContent || "")
        .replace(/\b(?:more_vert|more_horiz|push_pin|keep_off|keep|delete|edit|pin_drop|star|star_border)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      const title = !isGenericWebTitle(domTitle) ? domTitle : (rpcConversationsById.get(id) || "");
      if (!title) continue;
      seen.add(id);
      list.push({
        id,
        title: title.slice(0, 80),
        url: makeUrl(id),
        active: curId === id,
      });
      if (list.length >= 40) break;
    }

    // 2) Merge RPC-discovered conversations (covers collapsed sidebar & brand-new chats immediately!)
    for (const [id, title] of rpcConversationsById.entries()) {
      if (seen.has(id) || isGenericWebTitle(title)) continue;
      seen.add(id);
      list.push({
        id,
        title: title.slice(0, 80),
        url: makeUrl(id),
        active: curId === id,
      });
      if (list.length >= 45) break;
    }

    // 3) Always include the current open /app/<id> chat even if sidebar is collapsed
    if (curId && !seen.has(curId)) {
      const headerTitle = readActiveHeaderTitle();
      const docTitle = (document.title || "")
        .replace(/^\s*Google\s*Gemini\s*$/i, "")
        .replace(/\s*[-–—|]\s*Google\s*Gemini.*$/i, "")
        .replace(/^Gemini\s*[-–—:]?\s*/i, "")
        .trim();
      const bestTitle = headerTitle || (!isGenericWebTitle(docTitle) ? docTitle : "") || (rpcConversationsById.get(curId) || "");
      if (bestTitle) {
        list.unshift({
          id: curId,
          title: bestTitle.slice(0, 80),
          url: makeUrl(curId),
          active: true,
        });
      }
    }
    // Keep active chat first for clear ordering
    list.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));
    return list;
  }

  let lastSessionsSig = "";
  let lastSessionsPushAt = 0;
  let lastGeneratingState = null;
  let lastPathname = location.pathname;
  // Keep MV3 Service Worker awake and polling whenever a Gemini Web tab is open
  function pingBackground() {
    try {
      const convs = collectWebConversations();
      const generating = isGenerating();
      const sig = location.pathname + "|" + convs.map((c) => c.id + ":" + c.title + ":" + (c.active ? 1 : 0)).join(";");
      const msg = { type: "gwb_heartbeat", generating };
      const now = Date.now();
      if (convs.length && (sig !== lastSessionsSig || now - lastSessionsPushAt >= 15000)) {
        lastSessionsSig = sig;
        lastSessionsPushAt = now;
        msg.web_sessions = { conversations: convs, active_url: location.href };
      }
      lastGeneratingState = generating;
      chrome.runtime.sendMessage(msg).catch?.(() => {});
    } catch {}
  }
  pingBackground();
  setInterval(pingBackground, 2000);
  // Fast 700ms watcher so flipping generating true->false or URL /app/<id> changes immediately notify & fetch title
  setInterval(() => {
    try {
      const g = isGenerating();
      const p = location.pathname;
      const pathChanged = p !== lastPathname;
      if (pathChanged) {
        lastPathname = p;
        requestRpcConversationsRefresh();
        setTimeout(requestRpcConversationsRefresh, 2000);
        pingBackground();
      }
      if (lastGeneratingState !== null && g !== lastGeneratingState) {
        if (!g) {
          requestRpcConversationsRefresh();
          setTimeout(requestRpcConversationsRefresh, 1500);
        }
        pingBackground();
      }
    } catch {}
  }, 700);
})();
