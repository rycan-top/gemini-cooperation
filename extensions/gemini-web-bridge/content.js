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

  async function attachFilesViaPaste(composer, attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return;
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
        await new Promise((r) => setTimeout(r, 900));
      }
    } catch {
      // ignore if browser blocks synthetic paste; text prompt still goes through
    }
  }

  function insertTextIntoComposer(composer, text) {
    composer.focus();
    if (composer.tagName === "TEXTAREA") {
      composer.value = text;
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    composer.textContent = "";
    document.execCommand("insertText", false, text);
    if (!composer.textContent || composer.textContent.trim().length < Math.min(20, text.length)) {
      composer.textContent = text;
    }
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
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

    const beforeCount = collectAssistantMessages().length;
    await attachFilesViaPaste(composer, job.attachments || []);
    insertTextIntoComposer(composer, job.full_prompt || "");
    await new Promise((r) => setTimeout(r, 350));

    const sendBtn = findSendButton();
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
    } else {
      composer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }),
      );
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

  // Relay silent MAIN-world Gemini usage RPC snapshots to background worker -> Cooperation web-sync
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (d && d.source === "macmcp-quota-main" && d.type === "usage-snapshot" && d.payload) {
      try {
        chrome.runtime.sendMessage({
          type: "gwb_quota_update",
          payload: {
            gemini_app: {
              daily: d.payload.daily || null,
              weekly: d.payload.weekly || null,
              source: "gemini_web_rpc_auto",
            },
          },
        });
      } catch {}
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
})();
