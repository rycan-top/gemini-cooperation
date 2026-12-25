// Cooperation Panel client script part: send flow, preview (extracted from web_html.js, P1-2).
// Concatenated verbatim inside a single <script> by web_html.js; order matters.
export const CLIENT_SCRIPT_PART = `  // ===== STREAMLINED GEMINI SEND + IMAGE PASTE + BUSY AUTO-QUEUE =====

  const QUEUE_STATUS_META = {
    in_progress: { label: "执行中", icon: "▶" },
    pending: { label: "排队中", icon: "" },
    done: { label: "已完成", icon: "✓" },
    sent: { label: "已发送", icon: "✓" },
    failed: { label: "失败", icon: "!" },
  };

  let pendingImageAttachments = []; // Array<{ name, base64, dataUrl }>
  const activeDispatchingIds = new Set(); // queue item IDs actively in-flight in sendPayloadToGemini
  const MAX_QUEUE_IMAGES = 10;
  // Non-image file attachments: Gemini's paste channels only carry text +
  // images, so text-like files are inlined into the message at send time and
  // binary files (PDF/Office/zip) are rejected with guidance. Keep these
  // limits in sync with src/cooperation/queue_attachments.js.
  let pendingFileAttachments = []; // Array<{ name, size, text }>
  const MAX_QUEUE_FILES = 5;
  const MAX_QUEUE_FILE_BYTES = 512 * 1024;
  const MAX_QUEUE_FILES_TOTAL_BYTES = 1536 * 1024;
  const QUEUE_FILE_EXTS = new Set(("txt text md markdown mdx rst org json jsonl ndjson csv tsv log xml yaml yml toml ini cfg conf properties js mjs cjs ts tsx jsx vue svelte py rb php java kt kts swift go rs c h cc cpp cxx hpp cs m mm sh bash zsh fish ps1 bat html htm css scss less sql graphql gql proto r lua pl scala hs ex exs erl clj dart diff patch gitignore dockerignore editorconfig").split(" "));
  const QUEUE_FILE_BASENAMES = new Set(["dockerfile", "makefile", "readme", "license", "licence", "changelog", ".gitignore", ".dockerignore", ".editorconfig"]);
  function queueFileExt(name) {
    const base = String(name || "").split(/[\\/]/).pop() || "";
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  }
  function isSupportedQueueFile(name) {
    const base = (String(name || "").split(/[\\/]/).pop() || "").trim().toLowerCase();
    return QUEUE_FILE_BASENAMES.has(base) || QUEUE_FILE_EXTS.has(queueFileExt(base));
  }
  function formatFileSize(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
    return (n / 1024 / 1024).toFixed(1) + " MB";
  }
  function buildFileAttachmentSection(name, text) {
    const body = String(text || "").replace(/\\r\\n/g, "\\n");
    let fence = "\x60\x60\x60";
    while (body.includes(fence)) fence += "\x60";
    return "### File: \x60" + name + "\x60\\n" + fence + queueFileExt(name) + "\\n" + body + (body.endsWith("\\n") ? "" : "\\n") + fence;
  }
  function composeWithFileAttachments(text, files) {
    const parts = [String(text || "").trim()];
    for (const f of files || []) parts.push(buildFileAttachmentSection(f.name, f.text));
    return parts.filter(Boolean).join("\\n\\n");
  }

  function renderQueueImagesBar() {
    const bar = document.getElementById("queueImagePreviewBar");
    const hint = document.getElementById("queueImageCountHint");
    if (!bar) return;
    if (!pendingImageAttachments.length && !pendingFileAttachments.length) {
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
    )).join("") + pendingFileAttachments.map((f, idx) => (
      '<span class="queue-file-chip" title="' + esc(f.name) + '（发送时将文件内容附在消息后）">' +
        '<span class="queue-file-chip-name">' + esc(f.name) + '</span>' +
        '<span class="card-meta">' + esc(formatFileSize(f.size)) + '</span>' +
        '<button class="queue-file-chip-rm" type="button" data-rm-file="' + idx + '" aria-label="移除此附件">×</button>' +
      '</span>'
    )).join("");
    bar.querySelectorAll("[data-rm-file]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.rmFile);
        if (Number.isInteger(idx) && idx >= 0 && idx < pendingFileAttachments.length) {
          pendingFileAttachments.splice(idx, 1);
          renderQueueImagesBar();
        }
      };
    });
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
      const parts = [];
      if (pendingImageAttachments.length) parts.push(pendingImageAttachments.length + " 张图");
      if (pendingFileAttachments.length) parts.push(pendingFileAttachments.length + " 个文件");
      hint.textContent = "已附 " + parts.join(" · ");
    }
  }

  function clearQueueImages() {
    pendingImageAttachments = [];
    pendingFileAttachments = [];
    renderQueueImagesBar();
  }

  function compressQueueImageDataUrl(rawDataUrl, { maxEdge = 1440, jpegQuality = 0.84, minConvertBytes = 160_000 } = {}) {
    return new Promise((resolve) => {
      const fallback = () => {
        const commaIdx = rawDataUrl.indexOf(",");
        const base64 = commaIdx >= 0 ? rawDataUrl.slice(commaIdx + 1) : "";
        const bytes = Math.round(base64.length * 0.75);
        resolve({ dataUrl: rawDataUrl, base64, origBytes: bytes, finalBytes: bytes, width: 0, height: 0, compressed: false });
      };
      if (!rawDataUrl || typeof Image === "undefined" || typeof document === "undefined") return fallback();
      const commaIdx = rawDataUrl.indexOf(",");
      const origBase64 = commaIdx >= 0 ? rawDataUrl.slice(commaIdx + 1) : "";
      const origBytes = Math.round(origBase64.length * 0.75);
      const img = new Image();
      img.onload = () => {
        try {
          const nw = img.naturalWidth || img.width || 0;
          const nh = img.naturalHeight || img.height || 0;
          if (!nw || !nh) return fallback();
          const longest = Math.max(nw, nh);
          const needsResize = longest > maxEdge;
          if (!needsResize && origBytes <= minConvertBytes) {
            return resolve({ dataUrl: rawDataUrl, base64: origBase64, origBytes, finalBytes: origBytes, width: nw, height: nh, compressed: false });
          }
          const scale = needsResize ? (maxEdge / longest) : 1;
          const w = Math.max(1, Math.round(nw * scale));
          const h = Math.max(1, Math.round(nh * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) return fallback();
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0, w, h);
          let hasAlpha = false;
          try {
            const px = ctx.getImageData(0, 0, w, h).data;
            for (let i = 3; i < px.length; i += 16) {
              if (px[i] < 250) { hasAlpha = true; break; }
            }
          } catch {
            hasAlpha = false;
          }
          let bestDataUrl = canvas.toDataURL("image/png");
          if (!hasAlpha) {
            const jpgUrl = canvas.toDataURL("image/jpeg", jpegQuality);
            if (jpgUrl.length < bestDataUrl.length) bestDataUrl = jpgUrl;
          }
          const nextComma = bestDataUrl.indexOf(",");
          const nextBase64 = nextComma >= 0 ? bestDataUrl.slice(nextComma + 1) : "";
          const finalBytes = Math.round(nextBase64.length * 0.75);
          if (!needsResize && finalBytes >= origBytes) {
            return resolve({ dataUrl: rawDataUrl, base64: origBase64, origBytes, finalBytes: origBytes, width: nw, height: nh, compressed: false });
          }
          resolve({ dataUrl: bestDataUrl, base64: nextBase64, origBytes, finalBytes, width: w, height: h, compressed: finalBytes < origBytes || needsResize });
        } catch {
          fallback();
        }
      };
      img.onerror = fallback;
      img.src = rawDataUrl;
    });
  }
  window.__compressQueueImageDataUrl = compressQueueImageDataUrl;

  function appendQueueImageFile(file) {
    if (!file) return;
    if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) {
      toast("单条最多附带 " + MAX_QUEUE_IMAGES + " 张图片");
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      const rawDataUrl = String(reader.result || "");
      if (!rawDataUrl) return toast("图片读取失败");
      const out = await compressQueueImageDataUrl(rawDataUrl);
      if (!out.base64) return toast("图片读取失败");
      if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) return;
      const isJpeg = out.dataUrl.startsWith("data:image/jpeg");
      const origName = file.name || ("image-" + (pendingImageAttachments.length + 1) + ".png");
      const finalName = isJpeg ? origName.replace(/\\.png$/i, ".jpg") : origName;
      pendingImageAttachments.push({
        name: finalName,
        base64: out.base64,
        dataUrl: out.dataUrl,
      });
      renderQueueImagesBar();
      if (out.compressed && out.origBytes > out.finalBytes + 20_000) {
        toast("已自动压缩图片 " + formatFileSize(out.origBytes) + " → " + formatFileSize(out.finalBytes) + "（省视觉 Token）");
      }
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

  function appendQueueFileAttachment(file) {
    if (!file) return;
    const name = file.name || "attachment.txt";
    if (!isSupportedQueueFile(name)) {
      toast("暂不支持「" + name + "」：只能附图片与文本类文件（txt/md/json/csv/代码等）；PDF/Office/压缩包请先转文本、截图，或在 Gemini 里手动上传");
      return;
    }
    if (pendingFileAttachments.length >= MAX_QUEUE_FILES) {
      toast("单条最多附带 " + MAX_QUEUE_FILES + " 个文件");
      return;
    }
    if (file.size > MAX_QUEUE_FILE_BYTES) {
      toast("「" + name + "」超过 " + Math.round(MAX_QUEUE_FILE_BYTES / 1024) + " KB 上限（当前 " + formatFileSize(file.size) + "）");
      return;
    }
    const totalBytes = pendingFileAttachments.reduce((sum, f) => sum + Number(f.size || 0), 0) + file.size;
    if (totalBytes > MAX_QUEUE_FILES_TOTAL_BYTES) {
      toast("文件附件总大小超过 " + Math.round(MAX_QUEUE_FILES_TOTAL_BYTES / 1024) + " KB 上限");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || "");
      if (text.includes("\\u0000")) {
        toast("「" + name + "」看起来是二进制文件，暂不支持随队列发送");
        return;
      }
      if (pendingFileAttachments.length >= MAX_QUEUE_FILES) return;
      pendingFileAttachments.push({ name, size: file.size, text });
      renderQueueImagesBar();
    };
    reader.onerror = () => toast("读取「" + name + "」失败");
    reader.readAsText(file);
  }

  function appendQueueAttachmentFile(file) {
    if (!file) return;
    if (String(file.type || "").startsWith("image/")) appendQueueImageFile(file);
    else appendQueueFileAttachment(file);
  }

  const btnAddQueueImagesEl = document.getElementById("btnAddQueueImages");
  const queueImageFileInputEl = document.getElementById("queueImageFileInput");
  if (btnAddQueueImagesEl && queueImageFileInputEl) {
    btnAddQueueImagesEl.onclick = () => queueImageFileInputEl.click();
    queueImageFileInputEl.onchange = () => {
      const files = Array.from(queueImageFileInputEl.files || []);
      for (const f of files) appendQueueAttachmentFile(f);
      queueImageFileInputEl.value = "";
    };
  }

  const queueInputEl = document.getElementById("queueInput");
  const unifiedComposerBoxEl = document.getElementById("unifiedComposerBox") || queueInputEl;
  const btnExpandQueueInputEl = document.getElementById("btnExpandQueueInput");
  if (btnExpandQueueInputEl && unifiedComposerBoxEl) {
    const EXPAND_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
    const COLLAPSE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
    btnExpandQueueInputEl.addEventListener("click", () => {
      const isExpanded = unifiedComposerBoxEl.classList.toggle("expanded");
      btnExpandQueueInputEl.setAttribute("aria-pressed", isExpanded ? "true" : "false");
      btnExpandQueueInputEl.title = isExpanded ? "收起输入框" : "放大输入框";
      btnExpandQueueInputEl.setAttribute("aria-label", isExpanded ? "收起输入框" : "放大输入框");
      btnExpandQueueInputEl.innerHTML = isExpanded ? COLLAPSE_SVG : EXPAND_SVG;
      if (queueInputEl) queueInputEl.focus();
    });
  }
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
    const otherFiles = [];
    if (dt.files && dt.files.length) {
      for (const f of dt.files) {
        if (!String(f.type || "").startsWith("image/")) otherFiles.push(f);
      }
    }
    if (!imgFiles.length && dt.files && dt.files.length) {
      for (const f of dt.files) {
        if (String(f.type || "").startsWith("image/")) imgFiles.push(f);
      }
    }
    if (imgFiles.length || otherFiles.length) {
      e.preventDefault();
      for (const f of imgFiles) appendQueueImageFile(f);
      for (const f of otherFiles) appendQueueFileAttachment(f);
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
    const mcpName = String(window.__mcpEffectiveServerName || "").trim();
    if (mcpName) push(mcpName, "本机 MCP 服务", "MCP");
    for (const r of loadRecentMentions()) push(r, "最近使用", "常用");
    // 3. Fallback built-ins only if Gemini.app hasn't returned a live list yet
    if (!exactLive.length && !baseLive.length) {
      for (const b of BUILTIN_GEMINI_MENTIONS) push(b.name, b.desc, b.kind);
    }
    return out;
  }

  // Do NOT probe Gemini.app's composer on app launch/refresh: injecting "@" into
  // Gemini.app's input box pops open Gemini's @ autocomplete menu every time the
  // Cooperation UI loads. Live @ mentions are fetched strictly on demand when the
  // user types "@" inside the Cooperation composer.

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

  let _selfHandoffPollTimer = null;

  async function attachSessionHandoffChip({ session_key = "", conv_id = "", title = "", silentToast = false } = {}) {
    const qs = new URLSearchParams();
    if (session_key) qs.set("session_key", session_key);
    if (conv_id) qs.set("conv_id", conv_id);
    if (title) qs.set("title", title);
    const res = await api("/api/cooperation/sessions/handoff?" + qs.toString());
    if (!res?.ok || !res.text) {
      if (!silentToast) toast("未能读取该会话的续接上下文");
      return null;
    }
    window.__COOPERATION_HUD__?.addAttachedChip?.({
      kind: "session_handoff",
      label: res.label || ("续接：" + (title || "历史会话")),
      text: res.text,
    });
    if (!silentToast) {
      const modeHint = res.has_summary ? "Gemini 总结" : "本地记录";
      toast("已挂载「" + (res.label || "续接上下文") + "」（" + modeHint + " · " + (res.elapsed_ms ?? 0) + "ms，点胶囊可预览）");
    }
    return res;
  }

  function collectHandoffCandidateSessions(qLow) {
    const seenKeys = new Set();
    const seenTitles = new Set();
    const list = [];
    const genericTitles = new Set(["默认会话", "当前会话", "新会话", "Gemini", "Google Gemini"]);
    const convByKey = new Map();
    for (const c of (state.conversations || [])) {
      if (c.session_key) convByKey.set(c.session_key, c);
    }

    for (const s of [...openGeminiSessions.values()]) {
      if (!s?.session_key || s.session_key === "sess_default") continue;
      const t = String(s.session_title || "").trim();
      if (!t || genericTitles.has(t)) continue;
      const matchedConv = convByKey.get(s.session_key);
      const summary = String(matchedConv?.summary || "").trim();
      const hay = (t + " " + summary + " " + (matchedConv?.folder_name || "")).toLowerCase();
      if (qLow && !hay.includes(qLow)) continue;
      seenKeys.add(s.session_key);
      seenTitles.add(t.toLowerCase());
      list.push({
        action: "session_handoff",
        session_key: s.session_key,
        conv_id: matchedConv?.id || s.gemini_conv_id || "",
        title: t,
        label: "&" + t,
        desc: summary ? summary.slice(0, 60) : (s.busy ? "当前打开 · 回复中" : "当前打开 · 本地 L1 秒出"),
        kind: summary ? "⚡ 已有总结" : "已打开",
      });
    }

    const convs = [...(state.conversations || [])].sort((a, b) =>
      String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")),
    );
    for (const c of convs) {
      const t = String(c.title || "").trim();
      if (!t || genericTitles.has(t)) continue;
      if ((c.session_key && seenKeys.has(c.session_key)) || seenTitles.has(t.toLowerCase())) continue;
      const summary = String(c.summary || "").trim();
      const hay = (t + " " + summary + " " + (c.folder_name || "") + " " + (c.tags || []).join(" ")).toLowerCase();
      if (qLow && !hay.includes(qLow)) continue;
      if (c.session_key) seenKeys.add(c.session_key);
      seenTitles.add(t.toLowerCase());
      list.push({
        action: "session_handoff",
        session_key: c.session_key || "",
        conv_id: c.id || c.gemini_conv_id || "",
        title: t,
        label: "&" + t,
        desc: summary ? summary.slice(0, 60) : (c.folder_name ? ("目录：" + c.folder_name + " · 本地 L1 秒出") : "本地 L1 秒出（标题 + 提问 + git）"),
        kind: summary ? "⚡ 已有总结" : "历史会话",
      });
      if (list.length >= 16) break;
    }
    return list.slice(0, 16);
  }

  window.__runGeminiSelfHandoffFlow = runGeminiSelfHandoffFlow;
  async function runGeminiSelfHandoffFlow() {
    if (_selfHandoffPollTimer) {
      clearInterval(_selfHandoffPollTimer);
      _selfHandoffPollTimer = null;
    }
    // Determine source session: prefer explicit selected session, else active Gemini session
    let srcKey = "";
    let srcTitle = "";
    let srcConvId = "";
    if (selectedQueueTarget.mode === "session" && selectedQueueTarget.session_key) {
      srcKey = selectedQueueTarget.session_key;
      srcTitle = selectedQueueTarget.session_title || "";
      srcConvId = selectedQueueTarget.gemini_conv_id || "";
    } else if (currentGeminiSession?.session_key && currentGeminiSession.session_key !== "sess_default") {
      srcKey = currentGeminiSession.session_key;
      srcTitle = currentGeminiSession.title || "";
      srcConvId = currentGeminiSession.gemini_conv_id || "";
    }
    const meta = findConversationMetaForSession(srcKey, srcTitle);
    if (meta) {
      if (!srcKey && meta.session_key) srcKey = meta.session_key;
      if (!srcTitle && meta.title) srcTitle = meta.title;
      if (!srcConvId && meta.gemini_conv_id) srcConvId = meta.gemini_conv_id;
    }
    const genericTitles = new Set(["", "默认会话", "当前会话", "新会话", "Gemini", "Google Gemini"]);
    if (!srcKey && genericTitles.has(srcTitle)) {
      toast("请先切到要总结的旧会话，再执行 /handoff");
      return;
    }

    const prevSummary = String(meta?.summary || "").trim();
    const safeTitle = srcTitle || srcKey;
    const summarizePrompt = [
      "请用不超过 200 字精炼总结我们当前会话，供新会话无缝续接（包含：目标、已完成、关键文件与决策、下一步待办）。",
      "如果可用，请调用 conv_organize 工具把该总结写入本会话的 summary 字段（title: " + JSON.stringify(safeTitle) + (srcKey ? (", session_key: " + JSON.stringify(srcKey)) : "") + (srcConvId ? (", gemini_conv_id: " + JSON.stringify(srcConvId)) : "") + "）；完成后只需简短回复「已保存会话总结」。",
    ].join("");

    toast("⚡ 正在让当前 Gemini 总结本会话，完成后自动切到新会话并挂载…");
    const sendRes = await sendPayloadToGemini({
      text: summarizePrompt,
      auto_send: true,
      targetSessionKey: srcKey,
      targetSessionTitle: safeTitle,
      targetConvId: srcConvId,
      checkBusyAfterSwitch: false,
      silentBackground: true,
    });
    if (!sendRes?.pasted) {
      toast("发送总结指令未成功，已改用本地 L1 直接切新会话续接");
      selectNewChatTarget({ toggle: false, focusInput: true, silent: true });
      await attachSessionHandoffChip({ session_key: srcKey, conv_id: meta?.id || srcConvId, title: safeTitle });
      return;
    }

    const startedAt = Date.now();
    let sawBusy = false;
    let idleStreak = 0;
    const finishHandoff = async (usedGeminiSummary) => {
      if (_selfHandoffPollTimer) {
        clearInterval(_selfHandoffPollTimer);
        _selfHandoffPollTimer = null;
      }
      try { await loadState(); } catch {}
      selectNewChatTarget({ toggle: false, focusInput: true, silent: true });
      const res = await attachSessionHandoffChip({
        session_key: srcKey,
        conv_id: meta?.id || srcConvId,
        title: safeTitle,
        silentToast: true,
      });
      if (res) {
        toast(usedGeminiSummary
          ? ("✓ Gemini 总结已保存！已自动切到新会话并挂载「" + res.label + "」")
          : ("✓ 已自动切到新会话并挂载「" + res.label + "」（本地 L1 上下文）"));
      }
    };

    _selfHandoffPollTimer = setInterval(async () => {
      try {
        const qs = new URLSearchParams();
        if (srcKey) qs.set("session_key", srcKey);
        if (meta?.id || srcConvId) qs.set("conv_id", meta?.id || srcConvId);
        if (safeTitle) qs.set("title", safeTitle);
        const hRes = await api("/api/cooperation/sessions/handoff?" + qs.toString());
        const newSummary = String(hRes?.summary || "").trim();
        if (newSummary && newSummary !== prevSummary) {
          await finishHandoff(true);
          return;
        }
        const elapsed = Date.now() - startedAt;
        if (elapsed >= 4000) {
          const busyInfo = await getDispatchBusyState({ includeSidebar: false });
          if (busyInfo?.busy) {
            sawBusy = true;
            idleStreak = 0;
          } else if (sawBusy || elapsed >= 14000) {
            idleStreak += 1;
            if (idleStreak >= 2) {
              await finishHandoff(Boolean(newSummary));
              return;
            }
          }
        }
        if (elapsed >= 45000) {
          await finishHandoff(Boolean(newSummary));
        }
      } catch {}
    }, 1500);
  }

  function applyComposerCmdItem(item) {
    if (!item || !queueInputEl) return;
    const val = queueInputEl.value || "";
    const before = val.slice(0, composerCmdState.startIdx);
    const after = val.slice(composerCmdState.endIdx);
    closeComposerCmdPopover();

    if (item.action === "new_chat") {
      queueInputEl.value = (before + after).trimStart();
      selectNewChatTarget({ toggle: false, focusInput: true });
      return;
    }
    if (item.action === "handoff_summarize") {
      queueInputEl.value = (before + after).trimStart();
      runGeminiSelfHandoffFlow().catch((err) => {
        toast("自动总结交接失败：" + (err?.message || err));
      });
      return;
    }
    if (item.action === "session_handoff") {
      const cleaned = (before + after.replace(/^\\s+/, "")).replace(/\\s{2,}/g, " ");
      queueInputEl.value = cleaned;
      const pos = Math.min(before.length, cleaned.length);
      queueInputEl.setSelectionRange(pos, pos);
      queueInputEl.focus();
      attachSessionHandoffChip({
        session_key: item.session_key || "",
        conv_id: item.conv_id || "",
        title: item.title || "",
      }).catch((err) => {
        toast("加载历史会话上下文失败：" + (err?.message || err));
      });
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
    const headTitle = trigger === "@"
      ? "@ 提及 MCP / Gemini 扩展（发送时自动联动绑定）"
      : trigger === "&"
        ? "& 续接历史会话上下文（选中即挂胶囊，点击胶囊可预览）"
        : "/ 提示词模板与快捷指令";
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
    // Match @query, /query, or &query at start of text or after whitespace
    const m = beforeCursor.match(/(?:^|\\s)([@\\/&])([^\\n@\\/&]{0,36})$/);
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
    } else if (trigger === "&") {
      const candidates = collectHandoffCandidateSessions(qLow);
      for (const c of candidates) items.push(c);
    } else if (trigger === "/") {
      const builtins = [
        { action: "handoff_summarize", label: "/handoff", desc: "让当前 Gemini 总结本会话并自动切新会话挂载续接", kind: "交接" },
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
    // Ultra-fast path: when popover is closed and text has neither /, @, nor &, skip autocomplete completely
    const val = queueInputEl.value || "";
    if (!composerCmdState.open && !val.includes("@") && !val.includes("&") && !val.trimStart().startsWith("/")) return;
    if (_composerInputRaf) cancelAnimationFrame(_composerInputRaf);
    _composerInputRaf = requestAnimationFrame(() => {
      _composerInputRaf = 0;
      updateComposerCmdAutocomplete();
    });
  });
  queueInputEl.addEventListener("compositionend", () => {
    const val = queueInputEl.value || "";
    if (composerCmdState.open || val.includes("@") || val.includes("&") || val.trimStart().startsWith("/")) {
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
    e.preventDefault();
    for (const f of files) appendQueueAttachmentFile(f);
  });

  let currentGeminiSession = { key: "", title: "", running: false, hasActiveWindow: false, trusted: true };
  let openGeminiSessions = new Map(); // session_key -> { session_key, session_title, busy, is_focused }
  let selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
  const sessionDrainState = new Map(); // session_key -> { lastSentAt, seenBusyAfterSend, consecutiveIdle, nextCheckAt }
  let editingQueueItemId = null;
  let editingQueueDraft = null;
  let isSubmittingQueue = false;
  let inFlightNewChatPromise = null;
  let _staleInProgressNotified = false;
  let lastAutoTrackKey = "";

  function getOrCreateDrainState(sessionKey) {
    const k = sessionKey || "sess_default";
    let st = sessionDrainState.get(k);
    if (!st) {
      st = { lastSentAt: 0, lastSentContent: "", seenBusyAfterSend: false, consecutiveIdle: 0, nextCheckAt: 0, crossIdleSince: 0, mismatchCount: 0, targetBusyCount: 0, waitReason: "", deferredToastItemId: "" };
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

  function selectNewChatTarget({ toggle = false, focusInput = true, silent = false } = {}) {
    if (toggle && selectedQueueTarget.mode === "new") {
      selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
      renderQueueTargetSelect(true);
      window.__COOPERATION_HUD__?.onQueueTargetChanged?.();
      if (!silent) toast("已切回跟随当前会话");
      return;
    }
    selectedQueueTarget = { mode: "new", session_key: "", session_title: "新会话", gemini_conv_id: "" };
    renderQueueTargetSelect(true);
    window.__COOPERATION_HUD__?.onQueueTargetChanged?.();
    if (focusInput) document.getElementById("queueInput")?.focus();
    if (!silent) toast("已填入目标会话：新建独立会话");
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
    window.__COOPERATION_HUD__?.onQueueTargetChanged?.();
  }

  let _lastQueueTargetHtml = "";
  let _lastQueueTargetVal = "";
  let _queueTargetInteracting = false;
  let _queueTargetRenderPending = false;
  let _queueTargetInteractTimer = null;
  const NON_REAL_SESSION_TITLES = new Set([
    "", "默认会话", "当前会话", "gemini", "google gemini",
    "新会话", "新对话", "新建对话", "发起新对话", "new chat",
    "hi! how can i help you today?", "how can i help you today?", "how can i help you?",
    "where should we start?", "你好！今天我能帮你什么？", "有什么可以帮你？",
    "quick look", "快速查看", "任务设置", "常规", "通用", "扩展程序", "已关联的应用", "关联的应用",
    "用量限额", "用量", "使用限额", "设置", "偏好设置", "快捷键", "账号", "帐户", "隐私", "关于", "外观", "通知", "权限", "调试",
    "general", "extensions", "usage", "usage limits", "settings", "preferences",
    "shortcuts", "account", "privacy", "about", "appearance", "notifications",
    "tasks", "connected apps", "connectors", "computer use",
  ]);
  function isNonRealSessionTitle(rawTitle) {
    const t = String(rawTitle || "").trim().toLowerCase();
    return !t || NON_REAL_SESSION_TITLES.has(t);
  }

  let _queueTargetOptions = [];
  let _queueTargetMenuOpen = false;
  let webSessionsCache = [];
  const WEB_GENERIC_TITLES = new Set(["", "gemini 网页版", "gemini 网页版（新会话）", "gemini web", "gemini web (new chat)", "新对话", "新建对话", "新会话", "google gemini", "gemini"]);
  let _webNewChatWait = null;

  function setWebNewChatComposerLock(locked, placeholderText = "") {
    const inp = document.getElementById("queueInput");
    const btn = document.getElementById("btnQueueAdd");
    if (!inp) return;
    if (locked) {
      if (!inp.dataset.prevPlaceholder) inp.dataset.prevPlaceholder = inp.placeholder || "";
      inp.disabled = true;
      inp.placeholder = placeholderText || "正在等待网页版生成并回显会话标题，回显后自动解锁输入…";
      if (btn) btn.disabled = true;
    } else {
      inp.disabled = false;
      if (inp.dataset.prevPlaceholder !== undefined) {
        inp.placeholder = inp.dataset.prevPlaceholder;
        delete inp.dataset.prevPlaceholder;
      }
      if (btn) btn.disabled = false;
    }
  }

  function tryResolveWebNewChatFromList(list) {
    if (!_webNewChatWait || !Array.isArray(list) || !list.length) return false;
    const { gotConvId, prevConvId } = _webNewChatWait;
    const hit = (gotConvId ? list.find((c) => c && c.id === gotConvId) : null)
      || list.find((c) => c && c.active && (!prevConvId || c.id !== prevConvId))
      || list.find((c) => c && c.active);
    const hitTitle = String(hit?.title || "").trim();
    if (hit && hit.id && hitTitle && !WEB_GENERIC_TITLES.has(hitTitle.toLowerCase())) {
      const done = _webNewChatWait.resolve;
      _webNewChatWait = null;
      done({ id: hit.id, title: hitTitle, url: hit.url || ("https://gemini.google.com/app/" + hit.id) });
      return true;
    }
    return false;
  }

  function unlockComposerIfTargetSwitched() {
    if (!_webNewChatWait) return;
    const switchedToSpecific =
      queueSendChannel !== "web" ||
      selectedQueueTarget.mode === "web_session" ||
      selectedQueueTarget.mode === "session";
    if (switchedToSpecific) {
      _webNewChatWait.userSwitchedAway = true;
      setWebNewChatComposerLock(false);
    }
  }

  async function waitForWebNewChatTitleAndUnlock({ gotConvId = "", prevConvId = "", fallbackUrl = "", fallbackTitle = "Gemini 网页版（新会话）" } = {}) {
    setWebNewChatComposerLock(true);
    let waitObj = null;
    let resolvedChat = null;
    try {
      resolvedChat = await new Promise((resolve) => {
        const deadline = Date.now() + 45000;
        let timer = null;
        const finish = (chat) => {
          if (timer) { clearInterval(timer); timer = null; }
          if (_webNewChatWait && _webNewChatWait.resolve === finish) _webNewChatWait = null;
          resolve(chat);
        };
        waitObj = { gotConvId, prevConvId, userSwitchedAway: false, resolve: finish };
        _webNewChatWait = waitObj;
        if (tryResolveWebNewChatFromList(webSessionsCache)) return;
        const pollOnce = async () => {
          if (!_webNewChatWait || _webNewChatWait.resolve !== finish) return;
          if (Date.now() >= deadline) { finish(null); return; }
          const sRes = await api("/api/cooperation/research/bridge/sessions").catch(() => null);
          const list = Array.isArray(sRes?.conversations) ? sRes.conversations : [];
          if (list.length) webSessionsCache = list;
          tryResolveWebNewChatFromList(list);
        };
        pollOnce();
        timer = setInterval(pollOnce, 900);
      });
      const stillOnNewChat = !waitObj?.userSwitchedAway && queueSendChannel === "web" && selectedQueueTarget.mode === "new";
      if (resolvedChat) {
        if (stillOnNewChat) {
          selectedQueueTarget = {
            mode: "web_session",
            session_key: "web:" + resolvedChat.id,
            session_title: resolvedChat.title,
            gemini_conv_id: resolvedChat.id,
            web_url: resolvedChat.url,
          };
          renderQueueTargetSelect(true);
          toast("✓ 新网页会话已回显标题：「" + resolvedChat.title + "」");
        }
        await loadQueueOnly();
      } else if (stillOnNewChat) {
        const finalWebKey = gotConvId ? ("web:" + gotConvId) : "";
        selectedQueueTarget = gotConvId
          ? { mode: "web_session", session_key: finalWebKey, session_title: fallbackTitle, gemini_conv_id: gotConvId, web_url: fallbackUrl || ("https://gemini.google.com/app/" + gotConvId) }
          : { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
        renderQueueTargetSelect(true);
        toast("等待网页版标题超时，已解锁输入（如刚更新扩展请在 chrome://extensions 点刷新）");
      }
    } finally {
      if (!waitObj?.userSwitchedAway) {
        setWebNewChatComposerLock(false);
        document.getElementById("queueInput")?.focus();
      }
    }
  }

  async function refreshWebSessions(reopenMenu = false) {
    try {
      const res = await api("/api/cooperation/research/bridge/sessions");
      if (res?.ok && Array.isArray(res.conversations)) {
        const prevSig = webSessionsCache.map((c) => c.id + ":" + c.title + ":" + (c.active ? 1 : 0)).join(";");
        const nextSig = res.conversations.map((c) => c.id + ":" + c.title + ":" + (c.active ? 1 : 0)).join(";");
        webSessionsCache = res.conversations;
        tryResolveWebNewChatFromList(webSessionsCache);
        // Backfill selectedQueueTarget title if it was bound to a new web chat before title arrived
        if (selectedQueueTarget.mode === "web_session" && selectedQueueTarget.gemini_conv_id) {
          const matched = webSessionsCache.find((c) => c && c.id === selectedQueueTarget.gemini_conv_id);
          const mTitle = String(matched?.title || "").trim();
          if (mTitle && !WEB_GENERIC_TITLES.has(mTitle.toLowerCase()) && selectedQueueTarget.session_title !== mTitle) {
            selectedQueueTarget.session_title = mTitle;
            renderQueueTargetSelect(true);
          }
        }
        if (prevSig !== nextSig) {
          renderQueueTargetSelect(reopenMenu);
          if (_queueTargetMenuOpen) {
            const sel = document.getElementById("queueTargetSelect");
            renderQueueTargetMenu(sel?.value || "");
          }
        }
      }
    } catch {}
  }

  function renderQueueTargetSelect(force = false) {
    const sel = document.getElementById("queueTargetSelect");
    if (!sel) return;
    // Never mutate <select> DOM while user is clicking/opening the native popup menu in WKWebView!
    if (!force && (_queueTargetInteracting || document.activeElement === sel)) {
      _queueTargetRenderPending = true;
      return;
    }
    _queueTargetRenderPending = false;

    const activeWeb = Array.isArray(webSessionsCache) ? (webSessionsCache.find((c) => c && c.active) || null) : null;
    const curWebTitle = activeWeb?.title && !isNonRealSessionTitle(activeWeb.title)
      ? activeWeb.title
      : "";
    const curTitle = currentGeminiSession.title && !isNonRealSessionTitle(currentGeminiSession.title)
      ? currentGeminiSession.title
      : "";
    const autoLabel = queueSendChannel === "web"
      ? (curWebTitle
          ? ("✦ 跟随当前：" + (curWebTitle.length > 18 ? curWebTitle.slice(0, 18) + "…" : curWebTitle))
          : "✦ 跟随当前网页会话")
      : (curTitle
          ? ("✦ 跟随当前：" + (curTitle.length > 18 ? curTitle.slice(0, 18) + "…" : curTitle))
          : (currentGeminiSession.hasActiveWindow ? "✦ 跟随当前 Gemini 会话" : "✦ 跟随当前（无窗口将自动新建）"));

    const openArr = [...openGeminiSessions.values()].filter(
      (s) => s.session_key && s.session_key !== "sess_default" && !isNonRealSessionTitle(s.session_title),
    );
    const openKeySet = new Set(openArr.map((s) => s.session_key));
    const syncedConvs = (state.conversations || []).filter(
      (c) => c.title && !openKeySet.has(c.session_key) && (c.gemini_conv_id || !isNonRealSessionTitle(c.title)),
    );

    const options = [{ val: "new", label: "✦ 新建独立会话", group: "" }, { val: "auto", label: autoLabel, group: "" }];
    if (queueSendChannel === "web" && webSessionsCache.length) {
      for (const wc of webSessionsCache.slice(0, 40)) {
        options.push({ val: "web:" + wc.id, label: (wc.active ? "● " : "") + wc.title, group: "Gemini 网页版会话" });
      }
    }
    for (const s of openArr) {
      options.push({ val: "sess:" + s.session_key, label: s.session_title + (s.busy ? " · 回复中" : " · 空闲"), group: "已打开的 Gemini 窗口" });
    }
    for (const c of syncedConvs.slice(0, 50)) {
      options.push({ val: "conv:" + c.id, label: c.title, group: "已同步会话" });
    }
    if (queueSendChannel !== "web" && webSessionsCache.length) {
      for (const wc of webSessionsCache.slice(0, 40)) {
        options.push({ val: "web:" + wc.id, label: (wc.active ? "● " : "") + wc.title, group: "Gemini 网页版会话" });
      }
    }
    _queueTargetOptions = options;
    const html = options.map((o) => o.val + "|" + o.label).join(";;");

    let nextVal = "auto";
    if (selectedQueueTarget.mode === "new") {
      nextVal = "new";
    } else if (selectedQueueTarget.mode === "web_session") {
      const wHit = webSessionsCache.find((wc) => ("web:" + wc.id) === selectedQueueTarget.session_key);
      if (wHit) {
        nextVal = "web:" + wHit.id;
      } else {
        nextVal = "auto";
        selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
      }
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
      _lastQueueTargetHtml = html;
      _lastQueueTargetVal = "";
    }
    const nextLabel = options.find((o) => o.val === nextVal)?.label || autoLabel;
    if (document.activeElement !== sel && sel.value !== nextLabel) sel.value = nextLabel;
    _lastQueueTargetVal = nextVal;
    if (!_queueTargetMenuOpen) renderQueueTargetMenu("");
    updateQueueNewChatButton();
    updateSendButtonLabel();
  }

  function updateQueueNewChatButton() {
    const newChatBtn = document.getElementById("btnQueueNewChat");
    if (!newChatBtn) return;
    const isNew = selectedQueueTarget.mode === "new";
    newChatBtn.classList.toggle("primary", isNew);
    newChatBtn.setAttribute("aria-pressed", String(isNew));
  }

  function updateSendButtonLabel() {
    const labelEl = document.getElementById("btnAddQueueLabel");
    if (!labelEl) return;
    if (queueSendChannel === "web") {
      labelEl.textContent = selectedQueueTarget.mode === "new" ? "新建网页会话并发送 · ↵" : "发到网页版 · ↵";
      return;
    }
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


  function fuzzyMatchQueueTarget(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return _queueTargetOptions.slice();
    const scored = [];
    for (const o of _queueTargetOptions) {
      const label = o.label.toLowerCase();
      let score = -1;
      if (label === q) score = 0;
      else if (label.startsWith(q)) score = 1;
      else if (label.includes(q)) score = 2;
      else {
        let i = 0;
        for (const ch of label) { if (ch === q[i]) i += 1; if (i === q.length) break; }
        if (i === q.length) score = 3;
      }
      if (score >= 0) scored.push({ o, score });
    }
    return scored.sort((a, b) => a.score - b.score).map((x) => x.o);
  }

  function renderQueueTargetMenu(query) {
    const menu = document.getElementById("queueTargetMenu");
    if (!menu) return;
    const matches = fuzzyMatchQueueTarget(query);
    if (!matches.length) {
      menu.innerHTML = '<div class="queue-target-empty">没有匹配的会话</div>';
      return;
    }
    let lastGroup = null;
    menu.innerHTML = matches.map((o, idx) => {
      const groupHtml = o.group && o.group !== lastGroup ? '<div class="queue-target-group">' + esc(o.group) + '</div>' : "";
      lastGroup = o.group;
      return groupHtml + '<button type="button" role="option" class="queue-target-item' + (idx === 0 && query ? " is-first" : "") +
        '" data-val="' + esc(o.val) + '">' + esc(o.label) + '</button>';
    }).join("");
    menu.querySelectorAll(".queue-target-item").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => { e.preventDefault(); applyQueueTargetValue(btn.dataset.val); });
    });
  }

  function applyQueueTargetValue(val) {
    _lastQueueTargetVal = val;
    if (val === "auto") {
      selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
    } else if (val === "new") {
      selectedQueueTarget = { mode: "new", session_key: "", session_title: "新会话", gemini_conv_id: "" };
    } else if (val.startsWith("sess:")) {
      const sKey = val.slice(5);
      const openSess = openGeminiSessions.get(sKey);
      const meta = findConversationMetaForSession(sKey, openSess?.session_title || "");
      selectedQueueTarget = { mode: "session", session_key: sKey, session_title: openSess?.session_title || meta?.title || sKey, gemini_conv_id: meta?.gemini_conv_id || "" };
      if (queueSendChannel !== "app") {
        queueSendChannel = "app";
        try { localStorage.setItem(QUEUE_CHANNEL_KEY, "app"); } catch {}
        applyQueueChannelUi();
      }
    } else if (val.startsWith("web:")) {
      const wid = val.slice(4);
      const wc = webSessionsCache.find((x) => x.id === wid);
      if (wc) {
        selectedQueueTarget = { mode: "web_session", session_key: "web:" + wc.id, session_title: wc.title, gemini_conv_id: wc.id, web_url: wc.url };
        if (queueSendChannel !== "web") {
          queueSendChannel = "web";
          try { localStorage.setItem(QUEUE_CHANNEL_KEY, "web"); } catch {}
          applyQueueChannelUi();
        }
      }
    } else if (val.startsWith("conv:")) {
      const c = (state.conversations || []).find((x) => x.id === val.slice(5));
      if (c) selectedQueueTarget = { mode: "session", session_key: c.session_key || "", session_title: c.title || "", gemini_conv_id: c.gemini_conv_id || "" };
    }
    unlockComposerIfTargetSwitched();
    const sel = document.getElementById("queueTargetSelect");
    const menu = document.getElementById("queueTargetMenu");
    if (sel) sel.value = _queueTargetOptions.find((o) => o.val === val)?.label || sel.value;
    if (menu) menu.hidden = true;
    _queueTargetMenuOpen = false;
    updateQueueNewChatButton();
    updateSendButtonLabel();
    window.__COOPERATION_HUD__?.onQueueTargetChanged?.();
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
    const openMenu = (query) => {
      const menu = document.getElementById("queueTargetMenu");
      renderQueueTargetMenu(query);
      if (menu) menu.hidden = false;
      _queueTargetMenuOpen = true;
    };
    const closeMenuAndRevert = () => {
      const menu = document.getElementById("queueTargetMenu");
      if (menu) menu.hidden = true;
      _queueTargetMenuOpen = false;
      queueTargetSelectEl.value = _queueTargetOptions.find((o) => o.val === _lastQueueTargetVal)?.label || queueTargetSelectEl.value;
      releaseQueueTargetInteracting();
    };
    queueTargetSelectEl.addEventListener("focus", () => {
      markQueueTargetInteracting();
      queueTargetSelectEl.value = "";
      openMenu("");
      refreshWebSessions(true);
    });
    queueTargetSelectEl.addEventListener("input", () => { markQueueTargetInteracting(); openMenu(queueTargetSelectEl.value); });
    queueTargetSelectEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const first = fuzzyMatchQueueTarget(queueTargetSelectEl.value)[0];
        if (first) { applyQueueTargetValue(first.val); queueTargetSelectEl.blur(); }
      } else if (e.key === "Escape") {
        closeMenuAndRevert(); queueTargetSelectEl.blur();
      }
    });
    queueTargetSelectEl.addEventListener("blur", () => {
      const typed = queueTargetSelectEl.value.trim();
      const exact = _queueTargetOptions.find((o) => o.label === typed);
      if (exact && exact.val !== _lastQueueTargetVal) applyQueueTargetValue(exact.val);
      closeMenuAndRevert();
    });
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

  function callNativeDeleteConversation({ targetSessionKey = "", targetSessionTitle = "", targetConvId = "", onLateResult = null } = {}) {
    if (!window.webkit?.messageHandlers?.deleteGeminiConversation) {
      return Promise.resolve({ ok: false, deleted_remote: false, hint: "需要在原生协作浮窗中执行" });
    }
    return new Promise((resolve) => {
      const reqId = "del_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        if (typeof onLateResult === "function") {
          const lateExpire = setTimeout(() => { nativeDeleteConvWaitersGlobal.delete(reqId); }, 30000);
          nativeDeleteConvWaitersGlobal.set(reqId, (lateRes) => {
            clearTimeout(lateExpire);
            try { onLateResult(lateRes); } catch {}
          });
        } else {
          nativeDeleteConvWaitersGlobal.delete(reqId);
        }
        resolve({ ok: false, deleted_remote: false, timeout: true, hint: "远程删除超时，请检查 Gemini.app 是否有弹窗待确认" });
      }, 14000);
      nativeDeleteConvWaitersGlobal.set(reqId, (res) => {
        if (settled) return;
        settled = true;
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

  // Track local keyboard/IME/pointer activity inside Cooperation's own panel so
  // held-key repeats (e.g. "111111111") and Chinese IME composition — which macOS
  // CGEventSource.secondsSinceLastEventType(.keyDown) does not refresh — still
  // block foreground-stealing media dispatches until 2.5s of true inactivity.
  let lastLocalUserInputAt = 0;
  let localUserComposing = false;
  const markLocalUserInput = () => { lastLocalUserInputAt = Date.now(); };
  window.addEventListener("keydown", markLocalUserInput, true);
  window.addEventListener("keyup", markLocalUserInput, true);
  window.addEventListener("input", markLocalUserInput, true);
  window.addEventListener("pointerdown", markLocalUserInput, true);
  window.addEventListener("wheel", markLocalUserInput, { capture: true, passive: true });
  window.addEventListener("compositionstart", () => { localUserComposing = true; markLocalUserInput(); }, true);
  window.addEventListener("compositionupdate", () => { localUserComposing = true; markLocalUserInput(); }, true);
  window.addEventListener("compositionend", () => { localUserComposing = false; markLocalUserInput(); }, true);
  const getLocalUserIdleSeconds = () => (lastLocalUserInputAt ? (Date.now() - lastLocalUserInputAt) / 1000 : 999);

  function callNativeSwitchConversation({ targetSessionKey = "", targetSessionTitle = "", targetConvId = "", createNewChat = false, silentBackground = false, verifyAfterSwitch = false } = {}) {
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
        silentBackground: Boolean(silentBackground),
        verifyAfterSwitch: Boolean(verifyAfterSwitch),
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
      }, fullScroll ? 12000 : (includeSidebar ? 5000 : 1800));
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
      const showWarn = Boolean(window.webkit?.messageHandlers?.checkGeminiBusy && !trusted);
      axBanner.style.display = showWarn ? "flex" : "none";
      if (showWarn) window.__startAxPermissionWatch?.();
    }

    const sessionKey = String(nativeRes?.session_key || "").trim();
    const sessionTitle = String(nativeRes?.session_title || "").trim();
    const sidebarConversations = Array.isArray(nativeRes?.sidebar_conversations) ? nativeRes.sidebar_conversations : [];
    const sidebarTitles = Array.isArray(nativeRes?.sidebar_titles) ? nativeRes.sidebar_titles : [];
    const rawSessions = Array.isArray(nativeRes?.sessions) ? nativeRes.sessions : [];

    const syncSignature = sessionTitle + "|" + sidebarConversations.slice(0, 30).map((c) => c.conv_id || c.title).join(",");
    const hasMeaningfulTitle = Boolean(sessionTitle && !["默认会话", "当前会话", "Gemini", "Google Gemini", "新对话"].includes(sessionTitle));
    let trackResult = null;
    let trackError = "";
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
      }).catch((err) => {
        trackError = String(err?.message || err || "auto-track failed");
        return null;
      });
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
        awaiting_approval: Boolean(s?.awaiting_approval),
        composer_has_text: Boolean(s?.composer_has_text),
        is_focused: Boolean(s?.is_focused),
      });
    }
    if (!nextOpen.size && sessionKey) {
      nextOpen.set(sessionKey, {
        session_key: sessionKey,
        session_title: sessionTitle || "默认会话",
        busy: Boolean(nativeRes?.busy),
        awaiting_approval: Boolean(nativeRes?.awaiting_approval),
        composer_has_text: Boolean(nativeRes?.composer_has_text),
        is_focused: true,
      });
    }
    const prevOpen = openGeminiSessions;
    openGeminiSessions = nextOpen;

    // Detect busy -> idle transition on any visible Gemini session so normal
    // non-Verify-Gate queue items & free-form coding turns auto-record progress
    // into HANDOFF.md (change-aware rolling 5-entry block; 0 tokens, no-op if no git changes).
    if (nativeRes?.reason !== "paste_in_flight" && nativeRes?.reason !== "timeout") {
      for (const [k, cur] of nextOpen.entries()) {
        const prev = prevOpen.get(k);
        if (prev?.busy && !cur.busy && !cur.awaiting_approval) {
          const hasPendingVerify = (state.queue || []).some(
            (x) => x.status === "sent" && x.verify_cmd && x.verify_status === "pending" && (x.session_key || "sess_default") === k,
          );
          if (!hasPendingVerify) {
            const st = sessionDrainState.get(k);
            api("/api/cooperation/handoff/auto-record", {
              method: "POST",
              body: JSON.stringify({
                session_key: k,
                session_title: cur.session_title || "",
                task: st?.lastSentContent || cur.session_title || "",
              }),
            }).catch(() => {});
          }
        }
      }
    }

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
    if (changed && prevKey) {
      lastFocusedSessionChangeAt = Date.now();
    }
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
      geminiFrontmost: Boolean(nativeRes?.gemini_frontmost),
      cooperationKey: Boolean(nativeRes?.cooperation_key),
      userIdleSeconds: typeof nativeRes?.user_idle_seconds === "number" ? nativeRes.user_idle_seconds : 999,
      sessionKey,
      sessionTitle,
      sessions: [...nextOpen.values()],
      sidebarConversations,
      sidebarTitles,
      trackResult,
      trackError,
      nativeReason: nativeRes?.reason || "",
      matchedLabel: nativeRes?.matched_label || "",
      reason: !trusted ? "no_accessibility" : (geminiBusy ? "gemini_generating" : (localRunning ? "local_in_progress" : "idle")),
    };
  }

  async function refreshDispatchStatusIndicator() {
    await getDispatchBusyState();
    if ((state.queue || []).some((x) => x.status === "pending" || x.status === "in_progress" || (x.status === "sent" && x.verify_status === "pending")) && !autoDrainEnabled) {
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
    if (/### RepoMap/.test(text)) badges.push("RepoMap");
    if (/### HANDOFF\\.md/.test(text)) badges.push("HANDOFF");
    if (/### PLAN\\.md/.test(text)) badges.push("PLAN");
    if (/### RESEARCH_NOTE\\.md/.test(text)) badges.push("调研笔记");
    if (/\\[项目上下文/.test(text)) badges.push("项目规则");

    let cleaned = text
      .replace(/### File: \`[^\`]+\`[^\\n]*\\n(\`{3,})[^\\n]*\\n[\\s\\S]*?\\1\\n*/g, "")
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

  // Queue sub-tabs (待发送 / 已完成) + per-session collapse (default collapsed), persisted locally.
  const QUEUE_SUBTAB_KEY = "cooperation_queue_subtab_v1";
  const QUEUE_EXPANDED_KEY = "cooperation_queue_expanded_v1";
  let queueSubTab = (() => {
    try { return localStorage.getItem(QUEUE_SUBTAB_KEY) === "done" ? "done" : "pending"; } catch { return "pending"; }
  })();
  let expandedQueueGroups = (() => {
    try {
      const arr = JSON.parse(localStorage.getItem(QUEUE_EXPANDED_KEY) || "[]");
      return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : []);
    } catch { return new Set(); }
  })();
  function persistQueueViewState() {
    try {
      localStorage.setItem(QUEUE_SUBTAB_KEY, queueSubTab);
      localStorage.setItem(QUEUE_EXPANDED_KEY, JSON.stringify([...expandedQueueGroups].slice(-200)));
    } catch {}
  }
  function isQueueDoneItem(x) {
    if (x.status === "done" || x.status === "sent") return true;
    // Historical / retried / dismissed Verify Gate failures belong in 已完成,
    // never cluttering 待发送; only an actively-blocked gate stays in 待发送 until unblocked.
    if (x.status === "failed" && x.verify_status !== "blocked") return true;
    return false;
  }

  let lastWebSentAt = 0;
  function isWebQueueItem(item) {
    if (item?.target_channel === "web") return true;
    if (item?.target_channel === "app") return false;
    const k = String(item?.session_key || "");
    return k.startsWith("web:") || k === "sess_gemini_web" || k === "web_new";
  }

  async function dispatchPendingItemToWeb(item, { interactive = false, ignoreBusy = false } = {}) {
    if (!item || !item.id) return { ok: false, blocked: true };
    const bridgeCheck = await api("/api/cooperation/research/jobs?limit=1").catch(() => null);
    const wb = bridgeCheck?.web_bridge || {};
    updateQueueChannelDots({ webOnline: Boolean(wb.online), webHasTab: Boolean(wb.online && wb.tab_url) });
    if (!wb.online || !wb.tab_url) {
      if (interactive) {
        toast("⚠ 未检测到已打开的 Gemini 网页版标签页，请先在浏览器打开 gemini.google.com 后再发送");
      }
      return { ok: false, blocked: true };
    }
    if (!ignoreBusy && wb.busy) {
      if (interactive) {
        toast("⏳ Gemini 网页版正在回复上一条，完成后将自动发送");
      }
      return { ok: false, busy: true };
    }
    const claimToken = "w" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    let prep = null;
    try {
      prep = await api("/api/cooperation/queue/send-to-gemini", {
        method: "POST",
        body: JSON.stringify({ id: item.id, skip_paste: true, claim_token: claimToken }),
      });
    } catch (err) {
      if (interactive) toast("⚠ 发送到网页版失败：" + (err?.message || err));
      return { ok: false, error: err?.message || String(err) };
    }
    if (!prep || prep.paused_blocked || !prep.claimed) {
      if (interactive && prep?.paused_blocked) toast(prep.hint || "该消息或前置消息已暂停");
      return { ok: false, blocked: true };
    }
    const sKey = String(item.session_key || "");
    const convId = String(item.gemini_conv_id || "").trim();
    const targetUrl = convId
      ? ("https://gemini.google.com/app/" + convId)
      : sKey.startsWith("web:")
        ? ("https://gemini.google.com/app/" + sKey.slice(4))
        : (sKey === "web_new" || sKey === "sess_new" ? "https://gemini.google.com/app" : "");
    const rawImgs = Array.isArray(prep.images_base64) && prep.images_base64.length
      ? prep.images_base64
      : (prep.image_base64 ? [prep.image_base64] : []);
    const inlineAtts = rawImgs.slice(0, 4).map((b64, idx) => {
      const m = String(b64 || "").match(/^data:([^;]+);base64,/i);
      const mime = m ? m[1] : "image/png";
      const ext = mime.includes("jpeg") ? "jpg" : (mime.includes("webp") ? "webp" : "png");
      return {
        name: "image-" + (idx + 1) + "." + ext,
        mime,
        base64: String(b64 || "").replace(/^data:[^;]+;base64,/i, ""),
      };
    });
    let webRes = null;
    try {
      webRes = await api("/api/cooperation/research/jobs", {
        method: "POST",
        body: JSON.stringify({
          title: String(prep.text || item.content || "").trim().slice(0, 48) || (inlineAtts.length ? "[图片附件]" : "网页版提问"),
          prompt: String(prep.text || item.content || ""),
          inline_attachments: inlineAtts,
          target: "gemini_web",
          target_url: targetUrl,
          mode: "chat",
          wait_for_claim: true,
          claim_timeout_ms: inlineAtts.length > 0 ? 22000 : 12000,
        }),
      });
    } catch (err) {
      webRes = { ok: false, error: err?.message || String(err) };
    }
    const ok = Boolean(webRes?.ok);
    const isAmbiguous = Boolean(webRes?.ambiguous);
    if (!isAmbiguous) {
      try {
        await api("/api/cooperation/queue/" + encodeURIComponent(item.id) + "/dispatch-result", {
          method: "POST",
          body: JSON.stringify({ claim_token: prep.claim_token || claimToken, outcome: ok ? "sent" : "release" }),
        });
      } catch {}
    }
    if (ok) {
      lastWebSentAt = Date.now();
      const gotConvId = String(webRes?.job?.conv_id || "").trim();
      if (gotConvId && !item.gemini_conv_id) {
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(item.id), {
            method: "PATCH",
            body: JSON.stringify({ gemini_conv_id: gotConvId, session_key: "web:" + gotConvId }),
          });
        } catch {}
      }
      if ((sKey === "web_new" || sKey === "sess_new") && queueSendChannel === "web") {
        const prevActiveWeb = Array.isArray(webSessionsCache) ? (webSessionsCache.find((c) => c && c.active) || null) : null;
        waitForWebNewChatTitleAndUnlock({
          gotConvId,
          prevConvId: prevActiveWeb?.id || "",
          fallbackUrl: webRes?.job?.tab_url || "",
          fallbackTitle: item.session_title || "Gemini 网页版（新会话）",
        }).catch(() => {});
      }
      if (interactive) toast("✓ 已推送到「" + (item.session_title || "Gemini 网页版") + "」（不唤起 Gemini.app）");
      await loadState();
      return { ok: true };
    }
    if (isAmbiguous) {
      if (interactive) toast("⚠ " + (webRes?.error || "网页版仍在上传/处理中，已保留待确认避免重复发送"));
      await loadQueueOnly();
      return { ok: false, ambiguous: true, error: webRes?.error || "web_ambiguous" };
    }
    if (interactive) toast("⚠ " + (webRes?.error || "发送到网页版失败：请检查浏览器扩展是否在线"));
    await loadQueueOnly();
    return { ok: false, error: webRes?.error || "web_send_failed" };
  }

  // Portaled custom session switcher for pending/failed queue items (no native <select>).
  let _qItemSessPopoverEl = null;
  let _qItemSessCleanup = null;
  function closeQueueItemSessionPicker() {
    if (_qItemSessPopoverEl) _qItemSessPopoverEl.hidden = true;
    if (_qItemSessCleanup) {
      _qItemSessCleanup();
      _qItemSessCleanup = null;
    }
  }
  function buildQueueReassignSessionOptions() {
    const opts = [
      {
        session_key: "sess_new",
        session_title: "新会话",
        display_title: "✦ 新建会话",
        gemini_conv_id: "",
        badge: "发送时新建",
        group: "",
      },
    ];
    const webIdSet = new Set();
    const pushWebOpts = () => {
      if (!Array.isArray(webSessionsCache) || !webSessionsCache.length) return;
      for (const wc of webSessionsCache.slice(0, 40)) {
        if (!wc || !wc.id) continue;
        webIdSet.add(wc.id);
        opts.push({
          session_key: "web:" + wc.id,
          session_title: wc.title,
          display_title: (wc.active ? "● " : "") + wc.title,
          gemini_conv_id: wc.id,
          web_url: wc.url || ("https://gemini.google.com/app/" + wc.id),
          badge: wc.active ? "当前网页" : "网页版",
          group: "Gemini 网页版会话",
        });
      }
    };
    if (queueSendChannel === "web") pushWebOpts();
    const openArr = [...openGeminiSessions.values()].filter(
      (s) => s.session_key && s.session_key !== "sess_default" && !isNonRealSessionTitle(s.session_title),
    );
    const openKeySet = new Set(openArr.map((s) => s.session_key));
    for (const s of openArr) {
      const meta = findConversationMetaForSession(s.session_key, s.session_title);
      opts.push({
        session_key: s.session_key,
        session_title: s.session_title || meta?.title || s.session_key,
        gemini_conv_id: meta?.gemini_conv_id || "",
        badge: s.busy ? "回复中" : "空闲",
        group: "已打开的 Gemini 窗口",
      });
    }
    const syncedConvs = (state.conversations || []).filter(
      (c) =>
        c.title &&
        !openKeySet.has(c.session_key) &&
        !(c.gemini_conv_id && webIdSet.has(c.gemini_conv_id)) &&
        (c.gemini_conv_id || !isNonRealSessionTitle(c.title)),
    );
    for (const c of syncedConvs.slice(0, 80)) {
      opts.push({
        session_key: c.session_key || "sess_default",
        session_title: c.title,
        gemini_conv_id: c.gemini_conv_id || "",
        badge: "",
        group: "已同步会话",
      });
    }
    if (queueSendChannel !== "web") pushWebOpts();
    opts.push({
      session_key: "sess_default",
      session_title: "默认会话",
      gemini_conv_id: "",
      badge: "跟随当前",
      group: "其他",
    });
    return opts;
  }
  function openQueueItemSessionPicker(item, anchorBtn, onSelectOverride = null) {
    if (!item || !anchorBtn) return;
    closeQueueItemSessionPicker();
    if (!_qItemSessPopoverEl) {
      _qItemSessPopoverEl = document.createElement("div");
      _qItemSessPopoverEl.id = "queueItemSessionPopover";
      _qItemSessPopoverEl.className = "queue-item-sess-popover";
      _qItemSessPopoverEl.setAttribute("role", "listbox");
      _qItemSessPopoverEl.setAttribute("aria-label", "选择发送目标会话");
      _qItemSessPopoverEl.hidden = true;
      _qItemSessPopoverEl.innerHTML =
        '<input type="text" class="queue-item-sess-search" placeholder="搜索目标会话…" aria-label="搜索目标会话" />' +
        '<div class="queue-item-sess-list"></div>';
      document.body.appendChild(_qItemSessPopoverEl);
    }
    const pop = _qItemSessPopoverEl;
    const searchEl = pop.querySelector(".queue-item-sess-search");
    const listEl = pop.querySelector(".queue-item-sess-list");
    const currentKey = (onSelectOverride && editingQueueDraft?.targetSession?.session_key) || item.session_key || "sess_default";
    let allOpts = buildQueueReassignSessionOptions();

    const renderOpts = (query) => {
      const q = String(query || "").trim().toLowerCase();
      const filtered = q
        ? allOpts.filter((o) => String(o.display_title || o.session_title || "").toLowerCase().includes(q) || String(o.session_title || "").toLowerCase().includes(q))
        : allOpts;
      if (!filtered.length) {
        listEl.innerHTML = '<div class="queue-target-empty">没有匹配的会话</div>';
        return;
      }
      let lastGrp = "";
      listEl.innerHTML = filtered.map((o, idx) => {
        const grpHtml = o.group && o.group !== lastGrp ? '<div class="queue-target-group">' + esc(o.group) + '</div>' : "";
        lastGrp = o.group;
        const isCur = o.session_key === currentKey;
        const labelText = o.display_title || o.session_title;
        return grpHtml +
          '<button type="button" role="option" aria-selected="' + (isCur ? "true" : "false") + '" class="queue-item-sess-opt' + (isCur ? " active" : "") + '" data-opt-idx="' + idx + '">' +
            '<span class="queue-item-sess-opt-title">' + esc(labelText) + (isCur ? ' ✓' : '') + '</span>' +
            (o.badge ? '<span class="card-meta" style="flex-shrink:0;">' + esc(o.badge) + '</span>' : '') +
          '</button>';
      }).join("");
      listEl.querySelectorAll("[data-opt-idx]").forEach((btn) => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          const chosen = filtered[Number(btn.dataset.optIdx)];
          if (!chosen) return;
          closeQueueItemSessionPicker();
          if (typeof onSelectOverride === "function") {
            onSelectOverride(chosen);
            return;
          }
          if (chosen.session_key === (item.session_key || "sess_default") && chosen.session_title === (item.session_title || "")) {
            return;
          }
          try {
            await api("/api/cooperation/queue/" + encodeURIComponent(item.id), {
              method: "PATCH",
              body: JSON.stringify({
                session_key: chosen.session_key,
                session_title: chosen.session_title,
                gemini_conv_id: chosen.gemini_conv_id || "",
                append_to_tail: true,
                updated_by: "User",
              }),
            });
            const oldSt = sessionDrainState.get(item.session_key || "sess_default");
            if (oldSt) oldSt.waitReason = "";
            const newSt = getOrCreateDrainState(chosen.session_key);
            newSt.waitReason = "";
            newSt.nextCheckAt = 0;
            toast("✓ 已变更目标会话为「" + chosen.session_title + "」");
            await loadState();
            if (!autoDrainEnabled) startAutoDrainLoop();
          } catch (err) {
            toast("变更会话失败：" + (err?.message || err));
          }
        };
      });
    };

    searchEl.value = "";
    renderOpts("");
    refreshWebSessions().then(() => {
      if (!pop.hidden) {
        allOpts = buildQueueReassignSessionOptions();
        renderOpts(searchEl.value);
      }
    }).catch(() => {});
    searchEl.oninput = () => renderOpts(searchEl.value);
    searchEl.onkeydown = (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeQueueItemSessionPicker(); }
    };

    pop.hidden = false;
    const rect = anchorBtn.getBoundingClientRect();
    const margin = 8;
    const popW = Math.min(268, window.innerWidth - margin * 2);
    const left = Math.max(margin, Math.min(rect.right - popW, window.innerWidth - popW - margin));
    const spaceBelow = window.innerHeight - rect.bottom - margin - 4;
    const spaceAbove = rect.top - margin - 4;
    const estH = 270;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    pop.style.left = Math.round(left) + "px";
    if (openUp) {
      pop.style.top = "auto";
      pop.style.bottom = Math.round(window.innerHeight - rect.top + 4) + "px";
      pop.style.maxHeight = Math.max(140, Math.min(estH, spaceAbove)) + "px";
    } else {
      pop.style.bottom = "auto";
      pop.style.top = Math.round(rect.bottom + 4) + "px";
      pop.style.maxHeight = Math.max(140, Math.min(estH, spaceBelow)) + "px";
    }
    setTimeout(() => searchEl.focus(), 10);

    const onOutside = (e) => {
      if (!pop.contains(e.target) && e.target !== anchorBtn && !anchorBtn.contains(e.target)) {
        closeQueueItemSessionPicker();
      }
    };
    const onKey = (e) => {
      if (e.key === "Escape") closeQueueItemSessionPicker();
    };
    setTimeout(() => {
      document.addEventListener("mousedown", onOutside);
      document.addEventListener("keydown", onKey);
    }, 0);
    _qItemSessCleanup = () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }

  let _lastQueueRenderSig = "";
  function renderQueue(forceRender = false) {
    const items = state.queue || [];
    const activeCount = items.filter((x) => x.status === "pending" || x.status === "in_progress").length;
    document.getElementById("queuePendingBadge").textContent = activeCount > 0 ? String(activeCount) : "";
    const pendingTabCount = items.filter((x) => !isQueueDoneItem(x)).length;
    const doneTabCount = items.length - pendingTabCount;
    for (const [tabId, countId, tabName, count] of [
      ["queueTabPending", "queueTabPendingCount", "pending", pendingTabCount],
      ["queueTabDone", "queueTabDoneCount", "done", doneTabCount],
    ]) {
      const tabBtn = document.getElementById(tabId);
      const countEl = document.getElementById(countId);
      if (countEl) countEl.textContent = count > 0 ? String(count) : "";
      if (tabBtn) {
        tabBtn.classList.toggle("active", queueSubTab === tabName);
        tabBtn.setAttribute("aria-selected", queueSubTab === tabName ? "true" : "false");
        tabBtn.onclick = () => {
          if (queueSubTab === tabName) return;
          queueSubTab = tabName;
          persistQueueViewState();
          renderQueue(true);
        };
      }
    }

    const clearDoneBtn = document.getElementById("btnClearSentQueue");
    if (clearDoneBtn) clearDoneBtn.style.display = queueSubTab === "done" ? "" : "none";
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
    const waitSig = [...sessionDrainState.entries()]
      .filter(([, v]) => v?.waitReason)
      .map(([k, v]) => k + ":" + v.waitReason)
      .join(",");
    const renderSig = [
      editingQueueItemId || "",
      currentGeminiSession?.key || "",
      currentGeminiSession?.hasActiveWindow ? "A1" : "A0",
      lastWebBridgeDotState.webHasTab ? "W2" : (lastWebBridgeDotState.webOnline ? "W1" : "W0"),
      queueSubTab,
      [...expandedQueueGroups].sort().join(","),
      openSig,
      waitSig,
      items.map((x) => x.id + "|" + x.status + "|" + (x.is_paused ? "P" : "") + "|" + (x.target_channel || "") + "|" + (x.sort_order ?? "") + "|" + (x.updated_at || "") + "|" + (x.image_count || 0) + "|" + (x.attachment_count || 0) + "|" + (x.session_key || "") + "|" + (x.session_title || "") + "|" + (x.content || "").length + "|" + (x.verify_cmd || "") + "|" + (x.max_retries ?? "") + "|" + (x.verify_status || "")).join(";"),
    ].join("#");
    if (!forceRender && renderSig === _lastQueueRenderSig) {
      return;
    }
    _lastQueueRenderSig = renderSig;

    const tabItems = items.filter((x) => (queueSubTab === "done" ? isQueueDoneItem(x) : !isQueueDoneItem(x)));
    if (!tabItems.length) {
      container.innerHTML = queueSubTab === "done"
        ? '<div class="empty">暂无已完成消息 · 发送成功的队列消息会归到这里</div>'
        : '<div class="empty">空闲 · 忙时自动按会话排队</div>';
      if (items.some((x) => x.status === "pending" || (x.status === "sent" && x.verify_status === "pending")) && !autoDrainEnabled) startAutoDrainLoop();
      return;
    }

    // Group queue items: in Done tab merge by normalized session title so App & Web sends to the
    // same chat stay in one group; in Pending tab keep unique session_key for dispatch isolation.
    const GENERIC_DONE_TITLES = new Set(["gemini 网页版", "gemini 网页版（新会话）", "gemini web", "gemini web (new chat)", "新对话", "新建对话", "新会话", "默认会话"]);
    const resolveKnownRealTitleForItem = (item) => {
      const convId = String(item?.gemini_conv_id || "").trim()
        || (String(item?.session_key || "").startsWith("web:") ? String(item.session_key).slice(4).trim() : "");
      if (!convId) return "";
      const wc = Array.isArray(webSessionsCache) ? webSessionsCache.find((c) => c && c.id === convId && c.title) : null;
      if (wc && !GENERIC_DONE_TITLES.has(String(wc.title).trim().toLowerCase())) return String(wc.title).trim();
      const conv = Array.isArray(state?.conversations) ? state.conversations.find((c) => c && c.gemini_conv_id === convId && c.title) : null;
      if (conv && !GENERIC_DONE_TITLES.has(String(conv.title).trim().toLowerCase())) return String(conv.title).trim();
      return "";
    };
    const normalizeDoneGroupTitle = (item) => {
      const raw = String(item?.session_title || "").trim().replace(/^网页\s*[·•]\s*/, "");
      if (raw && !GENERIC_DONE_TITLES.has(raw.toLowerCase())) return raw;
      const resolved = resolveKnownRealTitleForItem(item);
      if (resolved) return resolved;
      if (raw) return raw;
      const k = String(item?.session_key || "sess_default");
      return k === "sess_default" ? "默认会话" : k;
    };
    const getGroupKeyForTab = (item) => {
      if (queueSubTab === "done") {
        return "done:" + normalizeDoneGroupTitle(item).toLowerCase();
      }
      return item.session_key || "sess_default";
    };
    const groups = [];
    const groupMap = new Map();
    for (const item of tabItems) {
      const sKey = getGroupKeyForTab(item);
      const sTitle = queueSubTab === "done"
        ? normalizeDoneGroupTitle(item)
        : (item.session_title || (sKey === "sess_default" ? "默认会话" : sKey));
      let g = groupMap.get(sKey);
      if (!g) {
        g = { key: sKey, title: sTitle, items: [] };
        groupMap.set(sKey, g);
        groups.push(g);
      }
      g.items.push(item);
    }

    const doneTimeMs = (x) => Date.parse(x?.sent_at || x?.updated_at || x?.created_at || "") || 0;
    const itemTimeMs = (x) => Date.parse(x?.created_at || x?.updated_at || "") || 0;
    groups.sort((a, b) => {
      const fn = queueSubTab === "done" ? doneTimeMs : itemTimeMs;
      const ta = Math.max(0, ...a.items.map(fn));
      const tb = Math.max(0, ...b.items.map(fn));
      return tb - ta;
    });

    const showGroupHeaders = true;
    container.innerHTML = groups.map((g) => {
      const isCurrent = Boolean(currentGeminiSession.key && g.key === currentGeminiSession.key);
      const activeItems = g.items
        .filter((x) => x.status !== "done" && x.status !== "sent")
        .slice()
        .sort((a, b) => (itemTimeMs(a) - itemTimeMs(b)) || ((a.sort_order || 0) - (b.sort_order || 0)) || String(a.id || "").localeCompare(String(b.id || "")));
      const doneItems = g.items.filter((x) => x.status === "done" || x.status === "sent");
      const pendingInGroup = activeItems.filter((x) => x.status === "pending").length;
      let pendingIdx = 0;
      let pausedBarrierHit = false;

      const activeRowsHtml = activeItems.map((item) => {
        const st = item.status || "pending";
        const isPending = st === "pending";
        const isPausedSelf = isPending && Boolean(item.is_paused);
        const isBlockedByPause = isPending && !isPausedSelf && pausedBarrierHit;
        if (isPausedSelf) pausedBarrierHit = true;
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
          const editTargetTitle = (editingQueueDraft && editingQueueDraft.id === item.id && editingQueueDraft.targetSession?.session_title)
            || item.session_title || "默认会话";
          return \`
            <div class="queue-item \${esc(st)}">
              <span class="queue-num">\${badgeNum}</span>
              <div class="queue-edit-box" data-q-edit-box="\${esc(item.id)}">
                <textarea class="queue-edit-textarea" data-q-edit-input="\${esc(item.id)}" placeholder="编辑排队内容，或直接 ⌘V 粘贴 / 拖入图片与文件…" aria-label="编辑排队内容">\${esc(item.content)}</textarea>
                <div class="unified-img-strip" data-q-edit-imgs="\${esc(item.id)}" style="display:none;margin-top:6px;"></div>
                <div class="queue-file-chips" data-q-edit-files="\${esc(item.id)}" style="display:none;margin-top:6px;"></div>
                <div class="queue-edit-target-row">
                  <span>发送会话：</span>
                  <button class="btn xs" type="button" data-q-edit-sess="\${esc(item.id)}" title="变更此条消息要发送到的目标会话">⇄ \${esc(editTargetTitle)}</button>
                </div>
                <div class="queue-edit-actions" style="justify-content:space-between;align-items:center;gap:8px;">
                  <div style="display:flex;align-items:center;gap:6px;">
                    <button class="btn xs" type="button" data-q-edit-add-img="\${esc(item.id)}" title="选择或追加图片与文本类文件（txt/md/json/csv/代码等）">+ 附件</button>
                    <input type="file" multiple data-q-edit-file="\${esc(item.id)}" style="display:none;" />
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
        const isActivelySending = st === "in_progress" && activeDispatchingIds.has(item.id);
        const isStuckInProgress = st === "in_progress" && !isActivelySending && !String(item.id || "").startsWith("opt_");
        const isGateBlocked = item.verify_status === "blocked";
        const drainStForGroup = sessionDrainState.get(g.key);
        const waitReasonHint = (isPending && !isPausedSelf && !isBlockedByPause && pendingIdx === 1 && drainStForGroup?.waitReason) ? drainStForGroup.waitReason : "";
        const pauseCls = isPausedSelf ? " is-paused" : (isBlockedByPause ? " is-pause-blocked" : "");
        const itemIsWeb = isWebQueueItem(item);
        const appReadyNow = Boolean(currentGeminiSession.hasActiveWindow || openGeminiSessions.size > 0);
        const itemChReady = itemIsWeb ? Boolean(lastWebBridgeDotState.webHasTab) : appReadyNow;
        const itemChPill = isEditable
          ? '<button class="btn xs" type="button" data-q-switch-ch="' + esc(item.id) + '" title="' + (itemIsWeb ? '当前走网页版，点击切换为 Gemini.app' : '当前走 Gemini.app，点击切换为网页版') + '" style="display:inline-flex;align-items:center;gap:4px;">' +
              '<span class="qch-dot' + (itemChReady ? ' is-ok' : (itemIsWeb && lastWebBridgeDotState.webOnline ? ' is-warn' : '')) + '" aria-hidden="true"></span>' +
              (itemIsWeb ? '网页版' : 'Gemini.app') +
            '</button>'
          : '';
        return \`
          <div class="queue-item \${esc(st)}\${pauseCls}" \${canDrag ? 'draggable="true" data-q-drag-id="' + esc(item.id) + '" data-q-drag-group="' + esc(g.key) + '"' : ''}\${isEditable ? ' data-q-dbl-edit="' + esc(item.id) + '" title="双击直接编辑"' : ''}>
            <span class="queue-num" \${canDrag ? 'title="按住拖动可上下调整顺序"' : ''}>\${isPausedSelf ? "⏸" : badgeNum}</span>
            <div class="queue-body">
              \${ctxBadgesHtml ? '<div class="card-meta" style="margin-bottom:3px;">' + ctxBadgesHtml + '</div>' : ''}
              <div class="queue-text clamp-2" data-q-expand="\${esc(item.id)}" title="\${isEditable ? '点击展开/收起，双击编辑' : '点击展开/收起全文'}">\${esc(parsed.displayText || (item.has_image ? "[图片附件]" : ""))}</div>
              \${thumbHtml}
              \${(item.attachments || []).length ? '<div class="queue-file-chips">' + item.attachments.map((a) => '<span class="queue-file-chip" title="' + esc(a.name) + (a.cleaned ? '（附件已随发送清理）' : '（发送时附在消息后）') + '"><span class="queue-file-chip-name">' + esc(a.name) + '</span><span class="card-meta">' + esc(formatFileSize(a.size)) + (a.cleaned ? ' · 已清理' : '') + '</span></span>').join("") + '</div>' : ''}
              \${isActivelySending ? '<div class="card-meta" style="color:var(--accent);margin-top:3px;">⏳ 正在发送到 Gemini…</div>' : ''}
              \${isStuckInProgress ? '<div class="card-meta" style="color:var(--warn,#b56700);margin-top:3px;">⚠ 不确定这条发出去没有（先暂停后面的，避免重复发）；没发出点「重发」，已发出点「已发出，继续」</div>' : ''}
              \${isGateBlocked ? '<div class="card-meta" style="color:var(--warn,#b56700);margin-top:3px;">⛔ 上一条的自动检查没通过，已暂停本会话后面的发送；核对报错后点「继续发送」</div>' : ''}
              \${isPausedSelf ? '<div class="card-meta queue-pause-hint">⏸ 已暂停（本条及后续消息均暂不发送，取消暂停后恢复）</div>' : ''}
              \${isBlockedByPause ? '<div class="card-meta queue-pause-hint muted">⏸ 前面有已暂停项，暂不发送</div>' : ''}
              \${waitReasonHint ? '<div class="card-meta" style="color:var(--warn,#b56700);margin-top:3px;">⏳ ' + esc(waitReasonHint) + '</div>' : ''}
              \${item.result_summary ? '<div class="queue-result">' + esc(item.result_summary) + '</div>' : ''}
            </div>
            <div class="queue-row-actions">
              \${itemChPill}
              \${isPending ? (isPausedSelf
                ? '<button class="btn xs primary" type="button" data-q-pause="' + esc(item.id) + '" data-paused="1" title="取消暂停，恢复本条及后续消息发送">取消暂停</button>'
                : '<button class="btn xs" type="button" data-q-pause="' + esc(item.id) + '" data-paused="0" title="暂停此条及后续消息发送">暂停</button>' + (!isBlockedByPause ? '<button class="btn xs primary" type="button" data-q-send-now="' + esc(item.id) + '" title="立即发送此条消息到目标会话">立即发</button>' : '')
              ) : ''}
              \${isGateBlocked ? '<button class="btn xs primary" type="button" data-q-unblock-gate="' + esc(item.id) + '" title="核对报错后继续发送本会话后面的队列">继续发送</button>' : ''}
              \${isStuckInProgress ? '<button class="btn xs primary" type="button" data-q-requeue="' + esc(item.id) + '" title="确认未发出，重新放回待发队列立即发送">重发</button><button class="btn xs" type="button" data-q-toggle="' + esc(item.id) + '" title="确认已在 Gemini 发出，标为完成并继续发本会话后面的消息">已发出，继续</button>' : ''}
              <details class="more-menu" style="position:relative;">
                <summary class="more-btn" aria-label="更多操作">\${MORE_SVG}</summary>
                <div class="more-popover" style="right:0;min-width:130px;">
                  \${isEditable ? '<button class="more-item" type="button" data-q-move-sess="' + esc(item.id) + '" title="选择变更此条消息发送到的目标会话">换会话</button>' : ''}
                  \${isEditable ? '<button class="more-item" type="button" data-q-switch-ch="' + esc(item.id) + '">' + (itemIsWeb ? '切到 Gemini.app' : '切到网页版') + '</button>' : ''}
                  \${isEditable ? '<button class="more-item" type="button" data-q-edit="' + esc(item.id) + '" title="编辑此条未发送消息">编辑</button>' : ''}
                  \${isPending && pendingInGroup > 1 ? '<button class="more-item" type="button" data-q-move="' + esc(item.id) + '" data-dir="up"' + (pendingIdx <= 1 ? ' disabled' : '') + '>上移</button>' : ''}
                  \${isPending && pendingInGroup > 1 ? '<button class="more-item" type="button" data-q-move="' + esc(item.id) + '" data-dir="down"' + (pendingIdx >= pendingInGroup ? ' disabled' : '') + '>下移</button>' : ''}
                  <button class="more-item" type="button" data-q-toggle="\${esc(item.id)}">标为完成</button>
                  <div class="more-sep"></div>
                  <button class="more-item danger" type="button" data-q-del="\${esc(item.id)}" title="删除此条消息">删除</button>
                </div>
              </details>
            </div>
          </div>
        \`;
      }).join("");

      const doneRowsHtml = queueSubTab === "done" && doneItems.length
        ? '<div class="queue-done-list">' +
          doneItems
            .slice()
            .sort((a, b) => (doneTimeMs(b) - doneTimeMs(a)) || String(b.id || "").localeCompare(String(a.id || "")))
            .slice(0, 50)
            .map((item) => {
            const parsed = parseQueueItemDisplay(item.content);
            const tStr = item.updated_at ? new Date(item.updated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
            const stLabel = item.status === "done" ? "已回复" : "已发";
            const chBadge = '<span class="tag-quiet" style="flex-shrink:0;">' + (isWebQueueItem(item) ? "网页版" : "App") + '</span>';
            const ctxTiny = parsed.badges.slice(0, 2).map((b) => '<span class="tag-quiet">' + esc(b) + '</span>').join("");
            const imgBadge = item.image_count > 0 ? '<span class="tag-quiet">图×' + item.image_count + '</span>' : '';
            const fileBadge = (item.attachments || []).length
              ? item.attachments.map((a) => '<span class="tag-quiet" title="' + esc(a.name) + '">' + esc(a.name) + '</span>').join("")
              : '';
            return (
              '<div class="queue-done-row">' +
                '<span class="queue-done-text" title="' + esc(parsed.displayText) + '">' + esc(parsed.firstLine || (item.image_count > 0 ? "[图片消息]" : "")) + '</span>' +
                imgBadge +
                fileBadge +
                ctxTiny +
                chBadge +
                '<span class="card-meta" style="flex-shrink:0;">' + esc(stLabel) + (tStr ? ' · ' + esc(tStr) : '') + '</span>' +
                '<button class="btn xs" type="button" data-q-requeue="' + esc(item.id) + '" title="重新放回待发队列" style="flex-shrink:0;padding:2px 7px;font-size:11px;">重回队列</button>' +
                '<button class="queue-done-del" type="button" data-q-del="' + esc(item.id) + '" aria-label="删除" title="删除此条">×</button>' +
              '</div>'
            );
          }).join("") +
          '</div>'
        : "";

      const openSess = openGeminiSessions.get(g.key);
      let sessStatusBadge = "";
      if (openSess) {
        if (openSess.awaiting_approval) sessStatusBadge = '<span class="q-badge in_progress">等待确认</span>';
        else if (openSess.busy) sessStatusBadge = '<span class="q-badge in_progress">回答中</span>';
        else if (pendingInGroup > 0) sessStatusBadge = '<span class="q-badge done">就绪</span>';
      }
      const markerClass = isCurrent ? "live" : (openSess ? "open" : "");
      const collapseKey = queueSubTab + ":" + g.key;
      const isCollapsed = !expandedQueueGroups.has(collapseKey);
      const groupCountLabel = queueSubTab === "done"
        ? ("已完成 " + doneItems.length)
        : ("待发 " + pendingInGroup);
      const headerHtml = showGroupHeaders
        ? \`<div class="queue-session-header">
            <button class="queue-session-toggle" type="button" data-q-group-toggle="\${esc(collapseKey)}" aria-expanded="\${isCollapsed ? "false" : "true"}" title="\${isCollapsed ? "展开此会话" : "折叠此会话"}">
              <span class="queue-session-chevron \${isCollapsed ? "collapsed" : ""}" aria-hidden="true">▾</span>
              <span class="queue-session-title">
                <span class="sess-marker \${markerClass}" aria-hidden="true"></span>
                <span>\${esc(g.title)}</span>
              </span>
            </button>
            <span style="display:flex; gap:5px; align-items:center; flex-shrink:0;">
              \${sessStatusBadge}
              <span class="card-meta">\${groupCountLabel}</span>
              <button class="btn xs ghost" type="button" data-q-del-group="\${esc(g.key)}" title="\${queueSubTab === 'done' ? '删除此会话下的全部已完成记录' : '删除此会话下的全部待发消息'}" style="padding:1px 6px;font-size:12px;line-height:1.2;color:var(--muted);" aria-label="删除此会话">×</button>
            </span>
          </div>\`
        : "";
      const bodyHtml = isCollapsed ? "" : (queueSubTab === "done" ? doneRowsHtml : activeRowsHtml);

      return \`<div class="queue-session-group \${isCurrent ? "active-session" : ""} \${isCollapsed ? "collapsed" : ""}">\${headerHtml}\${bodyHtml}</div>\`;
    }).join("");

    let queueExpandTimer = null;
    container.querySelectorAll("[data-q-expand]").forEach((el) => {
      el.onclick = () => {
        clearTimeout(queueExpandTimer);
        queueExpandTimer = setTimeout(() => {
          el.classList.toggle("clamp-2");
        }, 220);
      };
    });
    container.querySelectorAll("[data-q-group-toggle]").forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.qGroupToggle;
        if (expandedQueueGroups.has(key)) expandedQueueGroups.delete(key);
        else expandedQueueGroups.add(key);
        persistQueueViewState();
        renderQueue(true);
      };
    });
    container.querySelectorAll("[data-q-del-group]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const gKey = btn.dataset.qDelGroup || "sess_default";
        const targets = items.filter((x) => {
          const matchTab = queueSubTab === "done" ? isQueueDoneItem(x) : !isQueueDoneItem(x);
          return matchTab && getGroupKeyForTab(x) === gKey;
        });
        if (!targets.length) return;
        btn.disabled = true;
        try {
          await Promise.all(
            targets.map((x) => api("/api/cooperation/queue/" + encodeURIComponent(x.id), { method: "DELETE" }).catch(() => null)),
          );
          toast("✓ 已删除此会话下的 " + targets.length + " 条记录");
          await loadState();
        } catch (err) {
          toast("删除失败：" + (err?.message || err));
          btn.disabled = false;
        }
      };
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

    const renderInlineEditFiles = (id) => {
      if (!editingQueueDraft || editingQueueDraft.id !== id) return;
      const strip = container.querySelector('[data-q-edit-files="' + CSS.escape(id) + '"]');
      if (!strip) return;
      const existing = editingQueueDraft.existingFiles || [];
      const added = editingQueueDraft.newFiles || [];
      if (!existing.length && !added.length) {
        strip.style.display = "none";
        strip.innerHTML = "";
        return;
      }
      strip.style.display = "flex";
      strip.innerHTML =
        existing.map((f, idx) => (
          '<span class="queue-file-chip" title="' + esc(f.name) + '">' +
            '<span class="queue-file-chip-name">' + esc(f.name) + '</span>' +
            '<span class="card-meta">' + esc(formatFileSize(f.size)) + '</span>' +
            '<button class="queue-file-chip-rm" type="button" data-q-edit-rm-file-existing="' + idx + '" aria-label="移除此附件">×</button>' +
          '</span>'
        )).join("") +
        added.map((f, idx) => (
          '<span class="queue-file-chip" title="' + esc(f.name) + '">' +
            '<span class="queue-file-chip-name">' + esc(f.name) + '</span>' +
            '<span class="card-meta">' + esc(formatFileSize(f.size)) + '</span>' +
            '<button class="queue-file-chip-rm" type="button" data-q-edit-rm-file-new="' + idx + '" aria-label="移除此附件">×</button>' +
          '</span>'
        )).join("");
      strip.querySelectorAll("[data-q-edit-rm-file-existing]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.qEditRmFileExisting);
          if (Number.isInteger(idx) && idx >= 0 && idx < editingQueueDraft.existingFiles.length) {
            editingQueueDraft.existingFiles.splice(idx, 1);
            renderInlineEditFiles(id);
          }
        };
      });
      strip.querySelectorAll("[data-q-edit-rm-file-new]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.qEditRmFileNew);
          if (Number.isInteger(idx) && idx >= 0 && idx < editingQueueDraft.newFiles.length) {
            editingQueueDraft.newFiles.splice(idx, 1);
            renderInlineEditFiles(id);
          }
        };
      });
    };

    const appendInlineEditFileAttachment = (id, file) => {
      if (!file || !editingQueueDraft || editingQueueDraft.id !== id) return;
      if (String(file.type || "").startsWith("image/")) {
        appendInlineEditImageFile(id, file);
        return;
      }
      const name = file.name || "attachment.txt";
      if (!isSupportedQueueFile(name)) {
        toast("暂不支持「" + name + "」：只能附图片与文本类文件（txt/md/json/csv/代码等）；PDF/Office/压缩包请先转文本、截图，或在 Gemini 里手动上传");
        return;
      }
      const total = editingQueueDraft.existingFiles.length + editingQueueDraft.newFiles.length;
      if (total >= MAX_QUEUE_FILES) {
        toast("单条最多附带 " + MAX_QUEUE_FILES + " 个文件");
        return;
      }
      if (file.size > MAX_QUEUE_FILE_BYTES) {
        toast("「" + name + "」超过 " + Math.round(MAX_QUEUE_FILE_BYTES / 1024) + " KB 上限（当前 " + formatFileSize(file.size) + "）");
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (!editingQueueDraft || editingQueueDraft.id !== id) return;
        const text = String(reader.result || "");
        if (text.includes("\\u0000")) {
          toast("「" + name + "」看起来是二进制文件，暂不支持随队列发送");
          return;
        }
        if (editingQueueDraft.existingFiles.length + editingQueueDraft.newFiles.length >= MAX_QUEUE_FILES) return;
        editingQueueDraft.newFiles.push({ name, size: file.size, text });
        renderInlineEditFiles(id);
      };
      reader.onerror = () => toast("读取「" + name + "」失败");
      reader.readAsText(file);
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
      const existingFiles = (Array.isArray(targetItem?.attachments) ? targetItem.attachments : [])
        .filter((a) => !a.cleaned)
        .map((a, idx) => ({
          index: Number.isInteger(a.index) ? a.index : idx,
          name: a.name || ("附件 " + (idx + 1)),
          size: Number(a.size || 0),
        }));
      editingQueueItemId = id;
      editingQueueDraft = {
        id,
        existingImages: existingImgs,
        newImages: [],
        existingFiles,
        newFiles: [],
        targetSession: {
          session_key: targetItem?.session_key || "sess_default",
          session_title: targetItem?.session_title || "默认会话",
          gemini_conv_id: targetItem?.gemini_conv_id || "",
        },
      };
      renderQueue(true);
      const ta = container.querySelector('[data-q-edit-input="' + CSS.escape(editingQueueItemId) + '"]');
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    };
    if (editingQueueItemId) {
      renderInlineEditImages(editingQueueItemId);
      renderInlineEditFiles(editingQueueItemId);
    }
    container.querySelectorAll("[data-q-dbl-edit]").forEach((el) => {
      el.ondblclick = (e) => {
        if (e.target.closest("button, a, details, summary, input, textarea, .queue-num, .queue-edit-box, .queue-row-actions")) return;
        clearTimeout(queueExpandTimer);
        window.getSelection?.()?.removeAllRanges?.();
        openInlineEditor(el.dataset.qDblEdit);
      };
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
      const keepFileIndices = hasDraft ? (editingQueueDraft.existingFiles || []).map((f) => f.index) : undefined;
      const addedFiles = hasDraft ? (editingQueueDraft.newFiles || []).map((f) => ({ name: f.name, text: f.text })) : [];
      const totalImgs = hasDraft ? (keepIndices.length + addedImages.length) : 0;
      const totalFiles = hasDraft ? (keepFileIndices.length + addedFiles.length) : 0;
      if (!nextText && totalImgs === 0 && totalFiles === 0) return toast("内容、图片和附件不能同时为空");
      try {
        const body = { content: nextText, updated_by: "User" };
        const origItem = items.find((x) => x.id === id);
        let sessionChanged = false;
        if (hasDraft) {
          body.keep_image_indices = keepIndices;
          body.images = addedImages;
          body.keep_attachment_indices = keepFileIndices;
          body.attachments = addedFiles;
          if (editingQueueDraft.targetSession) {
            const ts = editingQueueDraft.targetSession;
            sessionChanged = (ts.session_key || "sess_default") !== (origItem?.session_key || "sess_default");
            body.session_key = ts.session_key || "sess_default";
            body.session_title = ts.session_title || "默认会话";
            body.gemini_conv_id = ts.gemini_conv_id || "";
            if (sessionChanged) body.append_to_tail = true;
          }
        }
        await api("/api/cooperation/queue/" + encodeURIComponent(id), {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        editingQueueItemId = null;
        editingQueueDraft = null;
        toast(sessionChanged ? ("已保存并移至「" + body.session_title + "」队列") : "已更新排队内容（顺序不变）");
        await loadState();
        if (autoDrainEnabled) autoDrainStep();
      } catch (err) {
        toast("保存失败：" + err.message);
      }
    };
    container.querySelectorAll("[data-q-save]").forEach((btn) => {
      btn.onclick = () => saveInlineEdit(btn.dataset.qSave);
    });
    container.querySelectorAll("[data-q-move-sess]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const item = items.find((x) => x.id === btn.dataset.qMoveSess);
        if (item) openQueueItemSessionPicker(item, btn);
      };
    });
    container.querySelectorAll("[data-q-edit-sess]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const item = items.find((x) => x.id === btn.dataset.qEditSess);
        if (!item) return;
        openQueueItemSessionPicker(item, btn, (chosen) => {
          if (editingQueueDraft && editingQueueDraft.id === item.id) {
            editingQueueDraft.targetSession = {
              session_key: chosen.session_key,
              session_title: chosen.session_title,
              gemini_conv_id: chosen.gemini_conv_id || "",
            };
            btn.textContent = "⇄ " + chosen.session_title;
          }
        });
      };
    });
    container.querySelectorAll("[data-q-unblock-gate]").forEach((btn) => {
      btn.onclick = async () => {
        const qId = btn.dataset.qUnblockGate;
        if (!qId) return;
        btn.disabled = true;
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(qId), {
            method: "PATCH",
            body: JSON.stringify({ verify_status: "dismissed", updated_by: "User" }),
          });
          toast("✓ 已继续发送，本会话队列恢复自动发送");
          await loadState();
          if (!autoDrainEnabled) startAutoDrainLoop();
        } catch (err) {
          toast("继续发送失败：" + (err?.message || err));
          btn.disabled = false;
        }
      };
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
        for (const f of files) appendInlineEditFileAttachment(id, f);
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
        const files = Array.from(e.dataTransfer?.files || []);
        for (const f of files) appendInlineEditFileAttachment(id, f);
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
    container.querySelectorAll("[data-q-pause]").forEach((btn) => {
      btn.onclick = async () => {
        const qId = btn.dataset.qPause;
        const item = items.find((x) => x.id === qId);
        if (!item) return;
        const nextPaused = !Boolean(item.is_paused);
        btn.disabled = true;
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(item.id), {
            method: "PATCH",
            body: JSON.stringify({ is_paused: nextPaused, updated_by: "User" }),
          });
          toast(nextPaused ? "⏸ 已暂停此条及后续消息发送" : "▶ 已取消暂停，恢复队列发送");
          await loadQueueOnly();
          if (!nextPaused) {
            if (!autoDrainEnabled) startAutoDrainLoop();
            else autoDrainStep();
          }
        } catch (err) {
          toast("更新暂停状态失败：" + (err?.message || err));
          btn.disabled = false;
        }
      };
    });
    container.querySelectorAll("[data-q-switch-ch]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const item = items.find((x) => x.id === btn.dataset.qSwitchCh);
        if (!item) return;
        const toWeb = !isWebQueueItem(item);
        const sKey = item.session_key || "sess_default";
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(item.id), {
            method: "PATCH",
            body: JSON.stringify({
              target_channel: toWeb ? "web" : "app",
              updated_by: "User",
            }),
          });
          const newSt = getOrCreateDrainState(sKey);
          newSt.waitReason = "";
          newSt.nextCheckAt = 0;
          toast(toWeb ? "✓ 已切换此条为「Gemini 网页版」发送" : "✓ 已切换此条为「Gemini.app」发送");
          await loadState();
          if (!item.is_paused) {
            if (!autoDrainEnabled) startAutoDrainLoop();
            else autoDrainStep();
          }
        } catch (err) {
          toast("切换发送端失败：" + (err?.message || err));
        }
      };
    });
    container.querySelectorAll("[data-q-send-now]").forEach((btn) => {
      btn.onclick = async () => {
        const qId = btn.dataset.qSendNow;
        const item = items.find((x) => x.id === qId);
        if (!item) return;
        const sKey = item.session_key || "sess_default";
        const sessionPending = items.filter((x) => x.status === "pending" && (x.session_key || "sess_default") === sKey);
        const idxInSession = sessionPending.findIndex((x) => x.id === item.id);
        const blockedByEarlierPause = idxInSession >= 0 && sessionPending.slice(0, idxInSession + 1).some((x) => x.is_paused);
        if (item.is_paused || blockedByEarlierPause) {
          toast(item.is_paused ? "该消息已暂停，请先取消暂停后再发送" : "前面有已暂停的消息，请先取消前面的暂停后再发送");
          return;
        }
        btn.disabled = true;
        // Web-bound pending item: enforce Web green-light and send via Chrome extension (never wake Gemini.app)
        if (isWebQueueItem(item)) {
          try {
            await dispatchPendingItemToWeb(item, { interactive: true });
          } finally {
            btn.disabled = false;
          }
          return;
        }
        // Gemini.app-bound pending item: enforce App green-light (never force-launch closed Gemini.app)
        if (!currentGeminiSession.hasActiveWindow && openGeminiSessions.size === 0) {
          const liveCheck = await getDispatchBusyState({ includeSidebar: false }).catch(() => null);
          if (!liveCheck?.hasActiveWindow) {
            btn.disabled = false;
            toast("⚠ 未检测到已打开的 Gemini.app 窗口，请先打开 Gemini.app（或切到「网页版」）后再发送");
            return;
          }
        }
        const isDefaultFallback = sKey === "sess_default";
        const isNewChatTarget = sKey === "sess_new" || sKey.startsWith("sess_new_");
        const meta = isNewChatTarget ? null : findConversationMetaForSession(sKey, item.session_title);
        const canSilent = !item.has_image && !detectLeadingMention(item.content || "");
        try {
          let res = await sendPayloadToGemini({
            id: item.id,
            auto_send: true,
            createNewChat: isNewChatTarget,
            targetSessionKey: (isDefaultFallback || isNewChatTarget) ? "" : sKey,
            targetSessionTitle: isNewChatTarget ? "" : (item.session_title || meta?.title || ""),
            targetConvId: isNewChatTarget ? "" : (item.gemini_conv_id || meta?.gemini_conv_id || ""),
            checkBusyAfterSwitch: !isNewChatTarget,
            silentBackground: canSilent,
          });
          if (isNewChatTarget && canSilent && res && res.background_deferred) {
            res = await sendPayloadToGemini({
              id: item.id,
              auto_send: true,
              createNewChat: true,
              targetSessionKey: "",
              targetSessionTitle: "",
              targetConvId: "",
              checkBusyAfterSwitch: false,
              silentBackground: false,
            });
          }
          const st = getOrCreateDrainState(sKey);
          if (res && res.pasted) {
            lastDispatchedSessionKey = sKey;
            st.lastSentAt = Date.now();
            st.lastSentContent = String(item.content || "").trim().slice(0, 240);
            st.seenBusyAfterSend = false;
            st.consecutiveIdle = 0;
            st.nextCheckAt = 0;
            st.targetBusyCount = 0;
            st.waitReason = "";
            toast(isNewChatTarget ? "✓ 已新建会话并发送" : ("✓ 已发送「" + (item.session_title || "目标会话") + "」"));
          } else if (res && res.ambiguous) {
            toast("发送结果待确认，已保留为处理中防重复");
          } else if (res && res.composer_has_text) {
            toast("Gemini 输入框里已有未发送的文字，请先在 Gemini 里清空或直接按回车发出，再点「立即发」");
          } else {
            toast(res?.hint || "目标会话正忙或暂未就绪，已保留在队列");
          }
          await loadQueueOnly();
          if (!autoDrainEnabled) startAutoDrainLoop();
        } catch (err) {
          toast("立即发送失败：" + (err?.message || err));
          btn.disabled = false;
        }
      };
    });
    container.querySelectorAll("[data-q-requeue]").forEach((btn) => {
      btn.onclick = async () => {
        const qId = btn.dataset.qRequeue;
        if (!qId) return;
        const origItem = items.find((x) => x.id === qId);
        btn.disabled = true;
        try {
          const patchBody = {
            status: "pending",
            is_paused: false,
            updated_by: "User",
          };
          // Preserve original queue order when resuming a stuck in_progress item; append cleanly to tail when requeuing from 已完成.
          if (!origItem || origItem.status !== "in_progress") {
            patchBody.append_to_tail = true;
          }
          await api("/api/cooperation/queue/" + encodeURIComponent(qId), {
            method: "PATCH",
            body: JSON.stringify(patchBody),
          });
          const hadCleanedAttachments = (origItem?.attachments || []).some((a) => a.cleaned);
          toast(
            origItem?.status === "in_progress"
              ? "已恢复待发并保留原顺序"
              : hadCleanedAttachments
                ? "已重回队列（注：原文本附件已在首次发送后清理，如需附带请点编辑重新添加）"
                : "已重新放回待发队列",
          );
          await loadState();
          if (!autoDrainEnabled) startAutoDrainLoop();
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

    if (!_staleInProgressNotified) {
      const staleInProg = items.find((x) =>
        x.status === "in_progress" &&
        !String(x.id || "").startsWith("opt_") &&
        (Date.now() - (Date.parse(x.updated_at || "") || 0)) > 60000
      );
      if (staleInProg) {
        _staleInProgressNotified = true;
        toast("⚠ 队列中有上次遗留的待确认消息，请点「重发」或「已发放行」恢复该会话发送");
      }
    }
    if (items.some((x) => x.status === "pending") && !autoDrainEnabled) {
      startAutoDrainLoop();
    }
  }

  let autoDrainTimer = null;
  let autoDrainRunning = false;
  let autoDrainEnabled = false;
  let autoDrainTurboMode = false;
  let lastDispatchedSessionKey = "";
  let lastFocusedSessionChangeAt = 0;
  let lastSidebarScanAt = 0;
  let cachedSidebarConversations = [];

  async function autoDrainStep() {
    if (!autoDrainEnabled || autoDrainRunning || editingQueueItemId || isSubmittingQueue) return;
    autoDrainRunning = true;
    autoDrainTurboMode = false;
    try {
      const pendingItems = (state.queue || []).filter((x) => x.status === "pending");
      const verifyPendingItems = (state.queue || []).filter(
        (x) => x.status === "sent" && x.verify_cmd && x.verify_status === "pending",
      );
      // Circuit-break: a session with a blocked Verify Gate item stays
      // paused until the user clears finished items (清理已完).
      const blockedSessions = new Set(
        (state.queue || []).filter((x) => x.verify_status === "blocked")
          .map((x) => x.session_key || "sess_default"),
      );
      if (!pendingItems.length && !verifyPendingItems.length) {
        autoDrainEnabled = false;
        if (autoDrainTimer) { clearTimeout(autoDrainTimer); autoDrainTimer = null; }
        return;
      }
      // If any pending item is bound to a non-focused session, read visible sidebar
      // status at most once every 3s (never hammering Gemini's AX IPC twice per second!).
      const curKnownKey = currentGeminiSession.key || "";
      const hasCrossSessionPending = [...pendingItems, ...verifyPendingItems].some((x) => {
        const k = x.session_key || "sess_default";
        return k !== "sess_default" && (!curKnownKey || k !== curKnownKey);
      });
      const shouldRefreshSidebar = hasCrossSessionPending && (Date.now() - lastSidebarScanAt >= 3000 || cachedSidebarConversations.length === 0);
      const busy = await getDispatchBusyState({ includeSidebar: shouldRefreshSidebar });
      if (busy.trusted === false || busy.nativeReason === "paste_in_flight") return;
      if (shouldRefreshSidebar && Array.isArray(busy.sidebarConversations)) {
        lastSidebarScanAt = Date.now();
        cachedSidebarConversations = busy.sidebarConversations;
      }

      const sidebarByConvId = new Map();
      const sidebarByKey = new Map();
      const sidebarList = (Array.isArray(busy.sidebarConversations) && busy.sidebarConversations.length)
        ? busy.sidebarConversations
        : cachedSidebarConversations;
      for (const sc of sidebarList) {
        if (sc?.conv_id) sidebarByConvId.set(sc.conv_id, sc);
        if (sc?.session_key) sidebarByKey.set(sc.session_key, sc);
      }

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
      for (const item of [...pendingItems, ...verifyPendingItems]) {
        const k = item.session_key || "sess_default";
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          sessionKeys.push(k);
        }
      }
      // Fair round-robin: when multiple sessions have pending items, rotate the
      // most recently dispatched session to the back so one session's long queue
      // never starves other idle sessions.
      if (lastDispatchedSessionKey && sessionKeys.length > 1) {
        const prevIdx = sessionKeys.indexOf(lastDispatchedSessionKey);
        if (prevIdx >= 0 && prevIdx < sessionKeys.length - 1) {
          sessionKeys.splice(prevIdx, 1);
          sessionKeys.push(lastDispatchedSessionKey);
        }
      }

      const now = Date.now();
      for (const sKey of sessionKeys) {
        const matching = pendingItems.filter((x) => (x.session_key || "sess_default") === sKey);
        const matchingVerify = verifyPendingItems.filter((x) => (x.session_key || "sess_default") === sKey);
        if (!matching.length && !matchingVerify.length) continue;
        if (blockedSessions.has(sKey) && !matchingVerify.length) continue;

        const st = getOrCreateDrainState(sKey);
        if (st.nextCheckAt && now < st.nextCheckAt) continue;

        // Web-bound queue group: never wake Gemini.app; only dispatch when Web extension & tab are green AND idle
        if (matching.length && isWebQueueItem(matching[0])) {
          if (matching[0].is_paused) {
            st.waitReason = "";
            continue;
          }
          const webOut = await dispatchPendingItemToWeb(matching[0], { interactive: false });
          if (webOut.ok) {
            st.waitReason = "";
            st.nextCheckAt = Date.now() + 2500;
          } else if (webOut.busy) {
            st.waitReason = "Gemini 网页版正在回复，完成后自动发送";
            st.nextCheckAt = Date.now() + 1500;
          } else {
            st.waitReason = "等待打开 Gemini 网页版标签页";
            st.nextCheckAt = Date.now() + 3000;
          }
          continue;
        }

        // Gemini.app-bound queue group: require an open Gemini.app window (green light) before auto-dispatching
        if (!busy.hasActiveWindow && !matchingVerify.length) {
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          st.waitReason = "等待打开 Gemini.app 窗口";
          continue;
        }

        const localRunningForSession = (state.queue || []).some(
          (x) => x.status === "in_progress" && (x.session_key || "sess_default") === sKey,
        );
        const openSess = openMap.get(sKey);
        const isDefaultFallback = sKey === "sess_default";
        const isNewChatTarget = sKey === "sess_new" || sKey.startsWith("sess_new_");
        const focusedSess = openList.find((s) => s.is_focused) || openList[0] || null;
        const isBlankNewChat = (title) => isNonRealSessionTitle(title);

        // Queue dispatch is decoupled from the session the user is viewing:
        // a bound session B may auto-send while the user stays in session A.
        // The native bridge switches Gemini.app to B (verifying the switch and
        // re-checking busy state there), sends, then we switch back to A.
        // Guardrails so this never fights the user or manual confirmation:
        //  - only when EVERY open session is idle: nothing generating, no
        //    approval/Verify-Gate card awaiting a human, no unsent text in
        //    any composer (the user may be typing in A);
        //  - only via the native bridge (the browser/clipboard fallback cannot
        //    switch sessions, so sending B's item there could misdeliver);
        //  - global idle must be stable for ~1.2s before we switch away.
        const hasNativeBridge = Boolean(window.webkit?.messageHandlers?.pasteToGemini);
        const isCrossSession = !isDefaultFallback && !isNewChatTarget && !(openSess && openSess.is_focused);
        if ((isCrossSession || isNewChatTarget) && !matchingVerify.length && (!hasNativeBridge || !busy.running || !busy.hasActiveWindow)) {
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          continue;
        }
        // For floating sess_default items, never hijack a freshly opened blank New Chat!
        if (isDefaultFallback && (!focusedSess || isBlankNewChat(focusedSess.session_title))) {
          st.consecutiveIdle = 0;
          continue;
        }

        // Per-session independence + zero-jump background status detection:
        // 1) Read background target status directly from Gemini's sidebar AXDescription
        //    (正在生成 / 需要注意 / 准备就绪) WITHOUT ever switching Gemini to it!
        // 2) Never yank Gemini away while the user is actively viewing another page
        //    that cannot be cleanly restored (e.g. New Chat / unsaved page), just
        //    switched pages (<3s), has draft text, or is watching the current page generate.
        const focusedApproval = Boolean((isCrossSession || isNewChatTarget) && focusedSess?.awaiting_approval);
        const focusedHasDraft = Boolean((isCrossSession || isNewChatTarget) && focusedSess?.composer_has_text);
        const focusedFrontmostBusy = Boolean(((isCrossSession && busy.geminiFrontmost) || isNewChatTarget) && focusedSess?.busy);
        const firstTarget = matching[0] || matchingVerify[0] || null;
        const firstMeta = firstTarget ? findConversationMetaForSession(sKey, firstTarget.session_title) : null;
        const firstConvId = firstTarget?.gemini_conv_id || firstMeta?.gemini_conv_id || "";
        const sidebarInfo = isCrossSession
          ? ((firstConvId ? sidebarByConvId.get(firstConvId) : null) || sidebarByKey.get(sKey) || null)
          : null;
        const sidebarBusy = Boolean(sidebarInfo?.busy || sidebarInfo?.awaiting_approval);
        if (localRunningForSession || openSess?.busy || openSess?.awaiting_approval || openSess?.composer_has_text || sidebarBusy || focusedApproval || focusedHasDraft || focusedFrontmostBusy) {
          if (openSess?.busy || openSess?.awaiting_approval || sidebarBusy || focusedApproval) {
            st.seenBusyAfterSend = true;
            // Turbo-watch at 90ms only when the focused session itself is actively streaming
            if (openSess?.busy && !openSess?.awaiting_approval && !openList.some((x) => x.awaiting_approval)) {
              autoDrainTurboMode = true;
            }
          }
          st.waitReason = sidebarBusy
            ? "目标会话正在回复或等待确认，完成后自动发送"
            : focusedHasDraft
              ? "当前 Gemini 输入框有未发送草稿，暂不切换"
              : focusedApproval
                ? "当前会话有待确认卡片，暂不切换"
                : "";
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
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
        st.consecutiveIdle += 1;
        // 1 quick 90ms re-check after busy->idle transition confirms no approval card popped up (~10x faster than 1200ms!)
        if (st.lastSentAt > 0 && st.consecutiveIdle < 2) {
          autoDrainTurboMode = true;
          continue;
        }

        // Verify Gate self-healing: generation for a sent item has ended
        // (session idle here) -> run its verify_cmd locally before sending
        // anything else to this session. Failure inserts a fix prompt at
        // the queue head server-side; it then dispatches through the same
        // atomic-claim silent path. Require having seen busy, or a long
        // idle age (HUD reopened after generation), to avoid verifying
        // before Gemini even starts.
        if (matchingVerify.length && !st.verifying) {
          const vItem = matchingVerify[0];
          const sentAgeMs = Date.now() - (Date.parse(vItem.updated_at || "") || 0);
          if (!st.seenBusyAfterSend && sentAgeMs < 30000) {
            autoDrainTurboMode = true;
            continue;
          }
          st.verifying = true;
          try {
            const vRes = await api("/api/cooperation/verify-gate/run", {
              method: "POST",
              body: JSON.stringify({ session_key: sKey, queue_item_id: vItem.id }),
            });
            if (vRes.action === "retry") toast("自动校验未通过，已安排第 " + vRes.retry_count + "/" + vRes.max_retries + " 次修复");
            else if (!vRes.passed) toast("自动修复已达上限，队列已暂停，请查看报错");
          } catch (err) {
            toast("后台自动校验失败：" + err.message);
          } finally {
            st.verifying = false;
            st.seenBusyAfterSend = false;
            st.consecutiveIdle = 0;
          }
          await loadQueueOnly();
          break;
        }
        if (!matching.length) continue;
        const target = matching[0];
        if (target.is_paused) {
          st.waitReason = "";
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          continue;
        }
        const meta = findConversationMetaForSession(sKey, target.session_title);
        if (isCrossSession) {
          // NEVER visibly yank Gemini.app away from Session A while the user is actively reading Gemini.app!
          // Cross-session silent dispatch runs invisibly once the user is outside Gemini.app (or switches to B).
          if (busy.geminiFrontmost) {
            st.waitReason = "等待切回 Gemini 发送——你正在看其他会话，先不打扰；切回这个会话会自动发，点「立即发」可现在发";
            st.crossIdleSince = 0;
            continue;
          }
          const targetTitle = target.session_title || meta?.title || "";
          const targetConvId = target.gemini_conv_id || meta?.gemini_conv_id || "";
          if (!targetConvId && isBlankNewChat(targetTitle)) {
            // Nothing reliable to switch to; wait instead of risking misdelivery.
            st.nextCheckAt = now + 30000;
            continue;
          }
          // In Gemini.app's sidebar, idle conversations may have NO status suffix (status_known: false),
          // whereas busy/attention ones carry explicit suffixes (正在生成 / 需要注意, already filtered above).
          // Only require explicit status_known when the target is not visible in sidebar or previously reported busy.
          const targetVisibleNotBusy = Boolean(sidebarInfo && !sidebarInfo.busy && !sidebarInfo.awaiting_approval);
          const targetConfirmedIdle = Boolean(
            targetVisibleNotBusy && (sidebarInfo.status_known || (st.targetBusyCount || 0) === 0),
          );
          if (!targetConfirmedIdle && st.targetBusyCount > 0) {
            st.crossIdleSince = 0;
            continue;
          }
          // Restorability guard: never switch away from a blank New Chat; when sidebar is visible,
          // also verify the user's viewed session is in the sidebar so we can reliably switch back.
          const backMetaCheck = focusedSess ? findConversationMetaForSession(focusedSess.session_key, focusedSess.session_title) : null;
          const focusedInSidebar = Boolean(
            sidebarByKey.size === 0 ||
            (focusedSess && (
              (backMetaCheck?.gemini_conv_id && sidebarByConvId.has(backMetaCheck.gemini_conv_id)) ||
              (focusedSess.session_key && sidebarByKey.has(focusedSess.session_key))
            )),
          );
          const canRestoreFocused = Boolean(
            focusedSess && !isBlankNewChat(focusedSess.session_title) && focusedInSidebar,
          );
          if (!canRestoreFocused) {
            st.waitReason = "等待切回 Gemini 发送——当前停在新对话页；点「立即发」可现在发";
            st.crossIdleSince = 0;
            continue;
          }
          // User-switch settle guard: never snap Gemini back right after the user switched pages!
          if (lastFocusedSessionChangeAt && (now - lastFocusedSessionChangeAt) < 800) {
            st.crossIdleSince = 0;
            continue;
          }
          if (!st.crossIdleSince) st.crossIdleSince = now;
          if (now - st.crossIdleSince < 400) continue;
        }
        // Images / @mention need a brief foreground paste into Gemini.app:
        // - If user is typing/holding a key/using IME in Cooperation panel (localIdleSec < 2.5 or composing),
        //   OR active in another app (!geminiFrontmost && userIdleSeconds < 2.5) -> wait quietly without
        //   stealing focus; once idle >= 2.5s, flash-send & restore the previous app/panel.
        const needsForegroundMedia = Boolean(target.has_image || detectLeadingMention(target.content || ""));
        const localIdleSec = getLocalUserIdleSeconds();
        const effectiveIdleSec = Math.min(busy.userIdleSeconds, localIdleSec);
        const mediaWaitingUserIdle = hasNativeBridge && needsForegroundMedia && (
          localUserComposing ||
          localIdleSec < 2.5 ||
          (!busy.geminiFrontmost && effectiveIdleSec < 2.5)
        );
        if (mediaWaitingUserIdle) {
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          st.nextCheckAt = now + 800;
          const idleHint = "检测到键鼠操作，停手 2.5 秒后自动闪切发图并切回；点「立即发」可现在发";
          if (st.waitReason !== idleHint) {
            st.waitReason = idleHint;
            renderQueue(true);
          }
          continue;
        }
        st.waitReason = "";
        const res = await sendPayloadToGemini({
          id: target.id,
          auto_send: true,
          createNewChat: isNewChatTarget,
          targetSessionKey: (isDefaultFallback || isNewChatTarget) ? "" : sKey,
          targetSessionTitle: isNewChatTarget ? "" : (target.session_title || meta?.title || ""),
          targetConvId: isNewChatTarget ? "" : (target.gemini_conv_id || meta?.gemini_conv_id || ""),
          checkBusyAfterSwitch: !isNewChatTarget,
          silentBackground: true,
          allowMediaAutoActivate: needsForegroundMedia,
          clientIdleSeconds: localIdleSec,
          clientComposing: localUserComposing,
        });
        // After a cross-session attempt, return Gemini.app to the session the
        // user was viewing (A) and VERIFY the switch back succeeded so we never trap them in B.
        const restoreViewedSession = async () => {
          if (!isCrossSession || !focusedSess || focusedSess.session_key === sKey) return;
          if (isBlankNewChat(focusedSess.session_title)) return;
          const backMeta = findConversationMetaForSession(focusedSess.session_key, focusedSess.session_title);
          const back = await callNativeSwitchConversation({
            targetSessionKey: focusedSess.session_key,
            targetSessionTitle: focusedSess.session_title,
            targetConvId: backMeta?.gemini_conv_id || "",
            silentBackground: true,
            verifyAfterSwitch: true,
          });
          if (!back?.switched) {
            toast("已发送到「" + (target.session_title || "目标会话") + "」，但未能自动切回「" + focusedSess.session_title + "」");
          }
        };
        if (res && res.pasted) {
          lastDispatchedSessionKey = sKey;
          st.lastSentAt = Date.now();
          st.lastSentContent = String(target.content || "").trim().slice(0, 240);
          st.lastSentItemId = target.id;
          st.seenBusyAfterSend = false;
          st.consecutiveIdle = 0;
          st.nextCheckAt = 0;
          st.crossIdleSince = 0;
          st.mismatchCount = 0;
          st.targetBusyCount = 0;
          if (isCrossSession) {
            // Let Gemini register the send in B before switching back to A.
            await new Promise((r) => setTimeout(r, 380));
            await restoreViewedSession();
          }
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
        } else if (res && res.ambiguous) {
          // Native side may still deliver: item stays in_progress (待确认),
          // never auto re-queued, so it cannot be sent twice.
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          toast("发送结果待确认，已保留为处理中防止重复发送，请在 Gemini 会话里核对");
          await loadQueueOnly();
          break;
        } else if (res && res.background_deferred) {
          // Silent background send not possible right now (user actively typing/mousing,
          // or hidden window): wait quietly instead of stealing focus mid-keystroke.
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          st.nextCheckAt = now + (res.waiting_user_idle ? 1200 : 5000);
          const isMediaWait = Boolean(target.has_image || detectLeadingMention(target.content || ""));
          st.waitReason = res.waiting_user_idle
            ? (res.hint || "检测到键鼠操作，停手 2.5 秒后自动闪切发图并切回；点「立即发」可现在发")
            : isMediaWait
              ? "含图片/@提及，需要切到 Gemini 窗口才会自动发；点「立即发」可现在发"
              : (res.hint || "现在还不能在后台自动发；点「立即发」，或切到 Gemini 窗口后会自动发");
          if (!res.waiting_user_idle && st.deferredToastItemId !== target.id) {
            st.deferredToastItemId = target.id;
            toast(st.waitReason);
          }
          renderQueue(true);
          await restoreViewedSession();
        } else if (res && res.target_busy) {
          if (!res.composer_has_text) {
            st.seenBusyAfterSend = true;
          }
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          st.targetBusyCount = (st.targetBusyCount || 0) + 1;
          // Cross-session busy backoff MUST be slow (12s-30s) so we never ping-pong Gemini's active page;
          // same-session busy stays responsive (1.2s-2s) with zero page switches.
          const busyDelay = isCrossSession
            ? Math.min(30000, 12000 * st.targetBusyCount)
            : (res.composer_has_text ? 2000 : 1200);
          st.nextCheckAt = now + busyDelay;
          await restoreViewedSession();
        } else if (res && res.session_mismatch) {
          st.consecutiveIdle = 0;
          st.crossIdleSince = 0;
          st.mismatchCount = (st.mismatchCount || 0) + 1;
          // Escalating backoff: a deleted/renamed target must not make
          // Gemini.app flicker through switch attempts every few seconds.
          st.nextCheckAt = now + Math.min(30000, 3000 * Math.pow(2, st.mismatchCount - 1));
          if (st.mismatchCount === 3) {
            toast("未能切到会话「" + (target.session_title || sKey) + "」，该会话队列已放慢重试；请确认会话仍在 Gemini 侧栏中");
          }
          await restoreViewedSession();
        } else if (isCrossSession) {
          st.crossIdleSince = 0;
          await restoreViewedSession();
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
    const delayMs = autoDrainTurboMode ? 120 : 1200;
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
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        if (typeof opts.onLateResult === "function") {
          // Keep listening for up to 90s so if Swift finishes late and actually sent the item,
          // we STILL move it to 「已完成」 instead of leaving it stranded in 「待发送」!
          const lateExpire = setTimeout(() => { nativePasteWaitersGlobal.delete(reqId); }, 90000);
          nativePasteWaitersGlobal.set(reqId, (lateRes) => {
            clearTimeout(lateExpire);
            try { opts.onLateResult(lateRes); } catch {}
          });
        } else {
          nativePasteWaitersGlobal.delete(reqId);
        }
        resolve({ ok: true, copied: false, pasted: false, ambiguous: true, timeout: true, hint: "原生发送超时，结果待确认" });
      }, timeoutMs);
      nativePasteWaitersGlobal.set(reqId, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      });
      const msg = {
        reqId,
        text: opts.text || "",
        autoSend: Boolean(opts.autoSend),
        checkBusyAfterSwitch: opts.checkBusyAfterSwitch !== false,
        createNewChat: Boolean(opts.createNewChat),
        silentBackground: Boolean(opts.silentBackground),
        allowMediaAutoActivate: Boolean(opts.allowMediaAutoActivate),
        clientIdleSeconds: typeof opts.clientIdleSeconds === "number" ? opts.clientIdleSeconds : 999,
        clientComposing: Boolean(opts.clientComposing),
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
    let claimToken = "";
    if (!textToSend && !imagesToSend.length) {
      const prep = await api("/api/cooperation/queue/send-to-gemini", {
        method: "POST",
        body: JSON.stringify({ ...payload, skip_paste: true }),
      });
      item = prep.item || null;
      if (prep.paused_blocked) {
        return { ok: true, item, paused_blocked: true, paused_self: Boolean(prep.paused_self), copied: false, pasted: false, hint: prep.hint || "该消息或前置消息已暂停" };
      }
      if (prep.already_claimed) return { ok: true, item, already_claimed: true, copied: false, pasted: false };
      claimToken = prep.claim_token || "";
      textToSend = prep.text || "";
      imagesToSend = Array.isArray(prep.images_base64) && prep.images_base64.length
        ? prep.images_base64
        : (prep.image_base64 ? [prep.image_base64] : []);
      if (!textToSend && !imagesToSend.length) return { ok: true, item: null, copied: false, pasted: false };
    }
    let nativeRes;
    if (item && item.id) activeDispatchingIds.add(item.id);
    try {
      nativeRes = await callNativePasteGlobal({
        text: textToSend,
        autoSend: payload.auto_send,
        imagesBase64: imagesToSend,
        targetSessionKey: payload.targetSessionKey || "",
        targetSessionTitle: payload.targetSessionTitle || "",
        targetConvId: payload.targetConvId || "",
        createNewChat: Boolean(payload.createNewChat),
        checkBusyAfterSwitch: payload.checkBusyAfterSwitch !== false,
        silentBackground: Boolean(payload.silentBackground),
        allowMediaAutoActivate: Boolean(payload.allowMediaAutoActivate),
        clientIdleSeconds: typeof payload.clientIdleSeconds === "number" ? payload.clientIdleSeconds : 999,
        clientComposing: Boolean(payload.clientComposing),
        onLateResult: (item && item.id && claimToken) ? async (lateRes) => {
          if (lateRes && lateRes.pasted) {
            try {
              await api("/api/cooperation/queue/" + encodeURIComponent(item.id) + "/dispatch-result", {
                method: "POST",
                body: JSON.stringify({ claim_token: claimToken, outcome: "sent" }),
              });
              await loadQueueOnly();
              toast("✓ 延迟送达已同步归入「已完成」");
            } catch {}
          }
        } : null,
      });
    } catch (err) {
      if (item && item.id && claimToken) {
        try {
          await api("/api/cooperation/queue/" + encodeURIComponent(item.id) + "/dispatch-result", {
            method: "POST",
            body: JSON.stringify({ claim_token: claimToken, outcome: "release" }),
          });
        } catch {}
      }
      throw err;
    } finally {
      if (item && item.id) activeDispatchingIds.delete(item.id);
    }
    // Settle the atomic claim: confirmed delivery -> sent; explicit
    // not-pasted (busy/mismatch/deferred) -> release back to pending;
    // ambiguous timeout -> leave in_progress for human confirmation,
    // NEVER blindly re-queue (that is how duplicates happened).
    if (item && item.id && claimToken && !nativeRes.ambiguous) {
      try {
        await api("/api/cooperation/queue/" + encodeURIComponent(item.id) + "/dispatch-result", {
          method: "POST",
          body: JSON.stringify({ claim_token: claimToken, outcome: nativeRes.pasted ? "sent" : "release" }),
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
    const filesPayload = pendingFileAttachments.map((f) => ({ name: f.name, size: f.size, text: f.text }));
    // Direct sends inline file contents into the message text; queued sends
    // store the files server-side and inline them at dispatch time.
    const directText = composeWithFileAttachments(val, pendingFileAttachments);
    if (!val && !imgsB64.length && !filesPayload.length) {
      toast("请输入内容，或直接 ⌘V 粘贴/拖入图片与文件");
      return;
    }

    // 0ms Millisecond-Level Instant UI Response: clear composer & unlock next input IMMEDIATELY!
    const targetModeSnap = { ...selectedQueueTarget };
    const savedImgsSnap = [...pendingImageAttachments];
    const savedFilesSnap = [...pendingFileAttachments];
    const restoreComposer = () => {
      if (inputEl && !inputEl.value && rawVal) inputEl.value = rawVal;
      if (savedImgsSnap.length && pendingImageAttachments.length === 0) {
        pendingImageAttachments.push(...savedImgsSnap);
      }
      if (savedFilesSnap.length && pendingFileAttachments.length === 0) {
        pendingFileAttachments.push(...savedFilesSnap);
      }
      if (savedImgsSnap.length || savedFilesSnap.length) {
        renderQueueImagesBar();
      }
    };
    inputEl.value = "";
    clearQueueImages();
    inputEl.focus();

    const verifyCmdVal = (window.__COOPERATION_HUD__?.getAutoVerifyCommand?.() || "").trim();
    const verifyMaxRetriesVal = Number(state?.settings?.verify_max_retries ?? window.__QUEUE_AUTOMATION_SETTINGS__?.verify_max_retries ?? 3);
    // Change-aware Verify Gate: snapshot git state before send so the
    // gate can skip when generation produced no code change.
    let verifySnapshotVal = "";
    if (verifyCmdVal) {
      try {
        const snapRes = await Promise.race([
          api("/api/cooperation/queue/automation/prepare", {
            method: "POST",
            body: JSON.stringify({ snapshot_only: true, session_key: "snapshot", text: "" }),
          }),
          new Promise((resolve) => setTimeout(() => resolve(null), 900)),
        ]);
        verifySnapshotVal = snapRes?.git_snapshot || "";
      } catch {}
    }
    const enqueueForTarget = async (targetInfo, reasonToast) => {
      await api("/api/cooperation/queue", {
        method: "POST",
        body: JSON.stringify({
          content: val,
          session_key: targetInfo.session_key || "sess_default",
          session_title: targetInfo.session_title || "默认会话",
          gemini_conv_id: targetInfo.gemini_conv_id || "",
          target_channel: targetInfo.target_channel || (queueSendChannel === "web" ? "web" : "app"),
          images: imgsPayload,
          attachments: filesPayload,
          verify_cmd: verifyCmdVal,
          max_retries: verifyMaxRetriesVal,
          verify_snapshot: verifySnapshotVal,
        }),
      });
      window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, targetInfo.session_key || "sess_default").catch?.(() => {});
      toast(reasonToast);
      await loadState();
      if (!autoDrainEnabled) startAutoDrainLoop();
    };
    const recordSentQueueItem = async (targetInfo, { verifyCmd = "", updatedBy = "User" } = {}) => {
      try {
        await api("/api/cooperation/queue", {
          method: "POST",
          body: JSON.stringify({
            content: val,
            status: "sent",
            session_key: targetInfo.session_key || "sess_default",
            session_title: targetInfo.session_title || "默认会话",
            gemini_conv_id: targetInfo.gemini_conv_id || "",
            target_channel: targetInfo.target_channel || (queueSendChannel === "web" ? "web" : "app"),
            images: imgsPayload,
            attachments: filesPayload,
            verify_cmd: verifyCmd,
            max_retries: verifyCmd ? verifyMaxRetriesVal : 3,
            verify_snapshot: verifyCmd ? verifySnapshotVal : "",
            updated_by: updatedBy,
          }),
        });
        await loadQueueOnly();
      } catch {}
    };

    // If another send is currently mid-flight in JS, immediately enqueue behind it to guarantee zero merge & zero lag!
    // If the in-flight send is creating a brand-new chat, await its resolved session_key so this 2nd message binds to the NEW chat, not the old one!
    if (isSubmittingQueue) {
      let target = resolveQueueTargetSession();
      if (inFlightNewChatPromise && targetModeSnap.mode !== "session") {
        try {
          const createdTarget = await Promise.race([
            inFlightNewChatPromise,
            new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
          ]);
          if (createdTarget && createdTarget.session_key) {
            target = createdTarget;
          }
        } catch {}
      }
      await enqueueForTarget(target, "⏳ 上一条正在推送，已排入「" + (target.session_title || "目标会话") + "」队列防止合并");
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
      attachments: filesPayload.map((f, idx) => ({ index: idx, name: f.name, size: f.size, cleaned: false })),
      attachment_count: filesPayload.length,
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
      // Channel: Gemini Web (via Chrome Extension — direct chat send, never wakes Gemini.app)
      if (queueSendChannel === "web") {
        // Strict pre-send check: require an open gemini.google.com tab with extension online
        const bridgeCheck = await api("/api/cooperation/research/jobs?limit=1").catch(() => null);
        const wb = bridgeCheck?.web_bridge || {};
        if (!wb.online || !wb.tab_url) {
          clearOptimistic();
          restoreComposer();
          toast("⚠ 未检测到已打开的 Gemini 网页版标签页，请先在浏览器打开 gemini.google.com 后再发送");
          return;
        }
        const activeWebChat = webSessionsCache.find((c) => c && c.active) || null;
        const boundConvId = targetModeSnap.mode === "new"
          ? ""
          : (selectedQueueTarget.gemini_conv_id
              || (selectedQueueTarget.mode === "web_session" && String(selectedQueueTarget.session_key || "").startsWith("web:")
                    ? String(selectedQueueTarget.session_key).slice(4)
                    : (selectedQueueTarget.mode === "auto" && activeWebChat?.id ? activeWebChat.id : "")));
        const webSessKey = targetModeSnap.mode === "new"
          ? "web_new"
          : (selectedQueueTarget.session_key
              ? selectedQueueTarget.session_key
              : (activeWebChat?.id ? ("web:" + activeWebChat.id) : "sess_gemini_web"));
        const webTargetUrl = targetModeSnap.mode === "new"
          ? "https://gemini.google.com/app"
          : (selectedQueueTarget.web_url
              ? selectedQueueTarget.web_url
              : (boundConvId ? ("https://gemini.google.com/app/" + boundConvId) : ""));
        const webSessTitle = targetModeSnap.mode === "new"
          ? "Gemini 网页版（新会话）"
          : (selectedQueueTarget.session_title
              ? selectedQueueTarget.session_title
              : (activeWebChat?.title || "Gemini 网页版"));
        // Same anti-overlap queuing as Gemini.app: if Gemini Web is currently generating OR there's
        // already a pending Web message ahead in this session, enqueue and auto-send once idle!
        const inWebSendCooldown = Date.now() - lastWebSentAt < 6500;
        const hasPendingWebAhead = (state.queue || []).some(
          (x) => (x.status === "pending" || x.status === "in_progress") && !String(x.id || "").startsWith("opt_") && isWebQueueItem(x) && (x.session_key || "sess_gemini_web") === webSessKey,
        );
        if (wb.busy || inWebSendCooldown || hasPendingWebAhead) {
          clearOptimistic();
          await enqueueForTarget(
            {
              session_key: webSessKey,
              session_title: webSessTitle,
              gemini_conv_id: boundConvId,
              target_channel: "web",
            },
            (wb.busy || inWebSendCooldown)
              ? "⏳ Gemini 网页版正在回复或上传图片中，已加入队列等待自动发送"
              : "⏳ 前面还有待发网页消息，已按序排入队列",
          );
          return;
        }
        // Lock composer immediately on new web chat before sending so user cannot send a second message before title echoes back
        const prevWebConvId = activeWebChat?.id || "";
        if (targetModeSnap.mode === "new") {
          setWebNewChatComposerLock(true, "正在创建新网页会话并等待回显标题…");
        }
        try {
          const inlineAtts = (Array.isArray(imgsB64) ? imgsB64 : []).slice(0, 4).map((b64, idx) => {
            const m = String(b64 || "").match(/^data:([^;]+);base64,/i);
            const mime = m ? m[1] : "image/png";
            const ext = mime.includes("jpeg") ? "jpg" : (mime.includes("webp") ? "webp" : "png");
            return {
              name: "image-" + (idx + 1) + "." + ext,
              mime,
              base64: String(b64 || "").replace(/^data:[^;]+;base64,/i, ""),
            };
          });
          const webRes = await api("/api/cooperation/research/jobs", {
            method: "POST",
            body: JSON.stringify({
              title: String(rawVal || "").trim().slice(0, 48) || (inlineAtts.length ? "[图片附件]" : "网页版提问"),
              prompt: directText,
              inline_attachments: inlineAtts,
              target: "gemini_web",
              target_url: webTargetUrl,
              mode: "chat",
              wait_for_claim: true,
              claim_timeout_ms: inlineAtts.length > 0 ? 22000 : 12000,
            }),
          });
          clearOptimistic();
          if (webRes?.ok) {
            lastWebSentAt = Date.now();
            const gotConvId = String(webRes?.job?.conv_id || boundConvId || "").trim();
            const finalWebKey = gotConvId ? ("web:" + gotConvId) : webSessKey;
            recordSentQueueItem({
              session_key: finalWebKey,
              session_title: webSessTitle,
              gemini_conv_id: gotConvId,
              target_channel: "web",
            }).catch(() => {});
            // Keep composer locked until Gemini Web echoes back the real session title, then bind & unlock.
            if (targetModeSnap.mode === "new") {
              waitForWebNewChatTitleAndUnlock({
                gotConvId,
                prevConvId: prevWebConvId,
                fallbackUrl: webRes?.job?.tab_url || "",
                fallbackTitle: webSessTitle,
              }).catch(() => setWebNewChatComposerLock(false));
            }
            toast("✓ 已推送到「" + webSessTitle + "」（不唤起 Gemini.app）");
          } else {
            if (targetModeSnap.mode === "new") setWebNewChatComposerLock(false);
            // Never swallow or dump back to composer on web send failure/ambiguity: safely persist in Queue!
            const fallbackStatus = webRes?.ambiguous ? "in_progress" : "pending";
            try {
              await api("/api/cooperation/queue", {
                method: "POST",
                body: JSON.stringify({
                  content: val,
                  status: fallbackStatus,
                  session_key: webSessKey,
                  session_title: webSessTitle,
                  gemini_conv_id: boundConvId,
                  target_channel: "web",
                  images: imgsPayload,
                  attachments: filesPayload,
                  updated_by: "User",
                }),
              });
              await loadState();
              if (fallbackStatus === "pending" && !autoDrainEnabled) startAutoDrainLoop();
              toast(webRes?.ambiguous
                ? "⚠ 网页版仍在处理/上传中，已放入「待发送」待确认，避免重复发送或丢消息"
                : ("⚠ 网页版暂未发送成功，已安全转入队列等待重试（" + (webRes?.error || "扩展繁忙") + "）"));
            } catch {
              restoreComposer();
              toast("⚠ " + (webRes?.error || "发送到网页版失败：请检查浏览器扩展是否在线"));
            }
          }
        } catch (webErr) {
          if (targetModeSnap.mode === "new") setWebNewChatComposerLock(false);
          clearOptimistic();
          try {
            await api("/api/cooperation/queue", {
              method: "POST",
              body: JSON.stringify({
                content: val,
                status: "pending",
                session_key: webSessKey,
                session_title: webSessTitle,
                gemini_conv_id: boundConvId,
                target_channel: "web",
                images: imgsPayload,
                attachments: filesPayload,
                updated_by: "User",
              }),
            });
            await loadState();
            if (!autoDrainEnabled) startAutoDrainLoop();
            toast("⚠ 网页版发送异常，已安全转入队列等待重试");
          } catch {
            restoreComposer();
            toast("⚠ 发送到网页版失败：" + (webErr?.message || webErr));
          }
        }
        return;
      }

      // Strict pre-send check for Gemini.app channel: require an open Gemini.app window
      if (!currentGeminiSession.hasActiveWindow && openGeminiSessions.size === 0) {
        const liveCheck = await getDispatchBusyState({ includeSidebar: false }).catch(() => null);
        if (!liveCheck?.hasActiveWindow) {
          clearOptimistic();
          restoreComposer();
          toast("⚠ 未检测到已打开的 Gemini.app 窗口，请先打开 Gemini.app（或切到「网页版」）后再发送");
          return;
        }
      }

      // Verify-Gate-configured tasks always go through the queue so the
      // gate can run after generation and self-heal via queue-head retry.
      if (verifyCmdVal && targetModeSnap.mode !== "new") {
        clearOptimistic();
        await enqueueForTarget(resolveQueueTargetSession(), "已加入队列");
        return;
      }
      const canSilentBg = !imgsB64.length && !detectLeadingMention(directText);

      // Case 1: Explicit new Gemini conversation — silent background AX new-chat for text-only sends!
      if (targetModeSnap.mode === "new") {
        let resolveNewChatTarget = null;
        inFlightNewChatPromise = new Promise((r) => { resolveNewChatTarget = r; });
        try {
          toast(canSilentBg ? "⚡ 正在后台新建会话并发送…" : "⚡ 正在新建会话并发送…");
          let res = await sendPayloadToGemini({
            text: directText,
            auto_send: autoSendEnabled,
            imagesBase64: imgsB64,
            createNewChat: true,
            checkBusyAfterSwitch: false,
            silentBackground: canSilentBg,
          });
          // If Gemini had 0 open windows so silent AX new-chat deferred, fall back once to foreground Cmd+N
          if (canSilentBg && res && res.background_deferred) {
            res = await sendPayloadToGemini({
              text: directText,
              auto_send: autoSendEnabled,
              imagesBase64: imgsB64,
              createNewChat: true,
              checkBusyAfterSwitch: false,
              silentBackground: false,
            });
          }
          clearOptimistic();
          const createdTarget = {
            session_key: res?.session_key || "sess_default",
            session_title: res?.session_title || "新会话",
            gemini_conv_id: "",
          };
          if (resolveNewChatTarget) resolveNewChatTarget(createdTarget);
          // Record every delivered direct send in the queue "已完成" history
          // (and carry Verify Gate metadata when configured; status="sent" is never re-dispatched).
          if (res.pasted) {
            await recordSentQueueItem(
              createdTarget,
              { verifyCmd: verifyCmdVal, updatedBy: verifyCmdVal ? "VerifyGate" : "User" },
            );
            if (verifyCmdVal && !autoDrainEnabled) startAutoDrainLoop();
          }
          window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, createdTarget.session_key).catch?.(() => {});
          selectedQueueTarget = { mode: "auto", session_key: "", session_title: "", gemini_conv_id: "" };
          renderQueueTargetSelect();
          toast(res.pasted ? ("✓ 已新建会话并送达" + (res.elapsed_ms ? (" (" + res.elapsed_ms + "ms)") : "")) : (res.hint || "已复制到剪贴板"));
          setTimeout(() => { getDispatchBusyState({ includeSidebar: true }).catch(() => {}); }, 900);
          return;
        } finally {
          if (resolveNewChatTarget) resolveNewChatTarget(null);
          inFlightNewChatPromise = null;
        }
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
        const cachedSbEntry = cachedSidebarConversations.find((sc) =>
          (target.gemini_conv_id && sc?.conv_id === target.gemini_conv_id) ||
          (target.session_key && sc?.session_key === target.session_key)
        );
        const sidebarTargetBusy = Boolean(cachedSbEntry?.busy || cachedSbEntry?.awaiting_approval);
        const hasPendingOrRunning = (state.queue || []).some(
          (x) => x.id !== optimisticId && (x.status === "pending" || x.status === "in_progress") && x.session_key === target.session_key,
        );
        if (hasPendingOrRunning || inPostSendGrace || openSess?.busy || sidebarTargetBusy) {
          clearOptimistic();
          await enqueueForTarget(
            target,
            inPostSendGrace
              ? ("[" + target.session_title + "] 上一条刚发出，已自动入队防止合并")
              : ("[" + target.session_title + "] " + ((openSess?.busy || sidebarTargetBusy) ? "正在回复中" : "队列尚有前置任务") + "，已入队等待自动发送"),
          );
          return;
        }
        const prevViewedKey = currentGeminiSession.key || "";
        const prevViewedTitle = currentGeminiSession.title || "";
        const res = await sendPayloadToGemini({
          text: directText,
          auto_send: autoSendEnabled,
          imagesBase64: imgsB64,
          targetSessionKey: target.session_key,
          targetSessionTitle: target.session_title,
          targetConvId: target.gemini_conv_id || "",
          checkBusyAfterSwitch: true,
          silentBackground: canSilentBg,
        });
        clearOptimistic();
        if (res && res.pasted) {
          lastDispatchedSessionKey = target.session_key;
          st.lastSentAt = Date.now();
          st.lastSentContent = String(rawVal || "").trim().slice(0, 240);
          st.seenBusyAfterSend = false;
          st.consecutiveIdle = 0;
          if (canSilentBg && prevViewedKey && prevViewedKey !== target.session_key && prevViewedTitle && !["默认会话", "当前会话", "Gemini", "Google Gemini", "新会话", "新对话"].includes(prevViewedTitle)) {
            const backMeta = findConversationMetaForSession(prevViewedKey, prevViewedTitle);
            setTimeout(() => {
              callNativeSwitchConversation({
                targetSessionKey: prevViewedKey,
                targetSessionTitle: prevViewedTitle,
                targetConvId: backMeta?.gemini_conv_id || "",
                silentBackground: true,
                verifyAfterSwitch: true,
              }).catch(() => {});
            }, 450);
          }
          window.__COOPERATION_HUD__?.onPromptSubmitted?.(rawVal, target.session_key).catch?.(() => {});
          recordSentQueueItem(target).catch(() => {});
          toast("✓ 已发送到「" + target.session_title + "」" + (res.elapsed_ms ? (" (" + res.elapsed_ms + "ms)") : ""));
          refreshDispatchStatusIndicator().catch(() => {});
          return;
        }
        if (res && (res.target_busy || res.session_mismatch || res.background_deferred)) {
          await enqueueForTarget(
            target,
            res.background_deferred
              ? ("[" + target.session_title + "] 已排队，轮到时会自动发送（不打扰你当前窗口）")
              : res.target_busy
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
        text: directText,
        auto_send: autoSendEnabled,
        imagesBase64: imgsB64,
        checkBusyAfterSwitch: true,
        silentBackground: canSilentBg,
      });
      clearOptimistic();
      if (res && (res.target_busy || res.background_deferred)) {
        const meta = findConversationMetaForSession(res.session_key || curKey, res.session_title || currentGeminiSession.title);
        const busyTarget = {
          session_key: res.session_key || curKey || "sess_default",
          session_title: res.session_title || currentGeminiSession.title || "默认会话",
          gemini_conv_id: meta?.gemini_conv_id || "",
        };
        await enqueueForTarget(
          busyTarget,
          res.background_deferred
            ? ("[" + busyTarget.session_title + "] 已排队，轮到时会自动发送（不打扰你当前窗口）")
            : ("[" + busyTarget.session_title + "] 回复中，已加入队列等待自动发送"),
        );
        return;
      }
      const sentKey = res?.session_key || curKey || "sess_default";
      if (res && res.pasted && sentKey) {
        const st = getOrCreateDrainState(sentKey);
        st.lastSentAt = Date.now();
        st.lastSentContent = String(rawVal || "").trim().slice(0, 240);
        st.seenBusyAfterSend = false;
        st.consecutiveIdle = 0;
        const sentTitle = res.session_title || currentGeminiSession.title || "默认会话";
        const sentMeta = findConversationMetaForSession(sentKey, sentTitle);
        recordSentQueueItem({
          session_key: sentKey,
          session_title: sentTitle,
          gemini_conv_id: sentMeta?.gemini_conv_id || "",
        }).catch(() => {});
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

  const QUEUE_CHANNEL_KEY = "gc_queue_channel_v1";
  let queueSendChannel = (() => {
    try { return localStorage.getItem(QUEUE_CHANNEL_KEY) === "web" ? "web" : "app"; } catch { return "app"; }
  })();
  function applyQueueChannelUi() {
    document.querySelectorAll("#queueChannelSwitch [data-queue-channel]").forEach((btn) => {
      const active = btn.dataset.queueChannel === queueSendChannel;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    const lbl = document.getElementById("btnAddQueueLabel");
    if (lbl) lbl.textContent = queueSendChannel === "web" ? "发到网页版 · ↵" : "发送到 Gemini · ↵";
  }
  document.querySelectorAll("#queueChannelSwitch [data-queue-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.queueChannel === "web" ? "web" : "app";
      if (next === queueSendChannel) return;
      queueSendChannel = next;
      try { localStorage.setItem(QUEUE_CHANNEL_KEY, queueSendChannel); } catch {}
      applyQueueChannelUi();
      unlockComposerIfTargetSwitched();
      renderQueueTargetSelect(true);
      if (queueSendChannel === "web") refreshWebSessions();
      toast(queueSendChannel === "web" ? "已切换为 Gemini 网页版（经由浏览器扩展发送，不唤起 Gemini.app）" : "已切换为桌面端 Gemini.app");
    });
  });
  let lastWebBridgeDotState = { webOnline: false, webHasTab: false };
  function updateQueueChannelDots(patch = {}) {
    if (patch.webOnline !== undefined) lastWebBridgeDotState.webOnline = Boolean(patch.webOnline);
    if (patch.webHasTab !== undefined) lastWebBridgeDotState.webHasTab = Boolean(patch.webHasTab);
    const appOpen = patch.appOpen !== undefined
      ? Boolean(patch.appOpen)
      : Boolean(currentGeminiSession.hasActiveWindow || openGeminiSessions.size > 0);
    const appDot = document.getElementById("qchDotApp");
    if (appDot) {
      appDot.classList.toggle("is-ok", appOpen);
      const appBtn = appDot.closest("button");
      if (appBtn) {
        appBtn.title = appOpen
          ? "桌面端 Gemini.app 已打开（可直接发送）"
          : "未检测到已打开的 Gemini.app 窗口";
      }
    }
    const webDot = document.getElementById("qchDotWeb");
    if (webDot) {
      webDot.classList.toggle("is-ok", lastWebBridgeDotState.webHasTab);
      webDot.classList.toggle("is-warn", lastWebBridgeDotState.webOnline && !lastWebBridgeDotState.webHasTab);
      const webBtn = webDot.closest("button");
      if (webBtn) {
        webBtn.title = lastWebBridgeDotState.webHasTab
          ? "Gemini 网页版已连接且标签页已打开（可直接发送，不唤起 Gemini.app）"
          : (lastWebBridgeDotState.webOnline
              ? "浏览器扩展已在线，但尚未打开 gemini.google.com 标签页"
              : "未检测到已连接的 Chrome 浏览器扩展");
      }
    }
  }
  window.__updateQueueChannelDots = updateQueueChannelDots;

  async function refreshQueueChannelDots() {
    try {
      const [sessRes, appRes] = await Promise.all([
        api("/api/cooperation/research/bridge/sessions").catch(() => null),
        getDispatchBusyState({ includeSidebar: false }).catch(() => null),
      ]);
      const wb = sessRes?.web_bridge || {};
      updateQueueChannelDots({
        webOnline: Boolean(wb.online),
        webHasTab: Boolean(wb.online && wb.tab_url),
        appOpen: Boolean(appRes?.hasActiveWindow || currentGeminiSession.hasActiveWindow || openGeminiSessions.size > 0),
      });
    } catch {}
  }

  applyQueueChannelUi();
  refreshWebSessions();
  refreshQueueChannelDots();
  setInterval(() => {
    if (!document.hidden && document.getElementById("view-queue")?.classList.contains("active")) {
      refreshWebSessions();
      refreshQueueChannelDots();
    }
  }, 5000);

  document.getElementById("btnAddQueueSingle").onclick = () => submitQueueInput();

  document.getElementById("btnQueueNewChat")?.addEventListener("click", () => {
    selectNewChatTarget({ toggle: true, focusInput: true });
  });

  document.getElementById("btnClearSentQueue").onclick = async () => {
    const res = await api("/api/cooperation/queue/clear", { method: "POST", body: JSON.stringify({ mode: "sent" }) });
    toast("已清理 " + res.cleared + " 条已完成指令");
    loadState();
  };

  // ===== PREVIEW (FILE PICKER + SPLIT PANE + CLIPBOARD + MERMAID + KATEX + PDF / PNG / SVG) =====
  const PREVIEW_SPLIT_KEY = "cooperation_preview_split_v1";
  const PREVIEW_OUTLINE_KEY = "cooperation_preview_outline_v1";
  const openedPreviewFiles = []; // [{ id, name, content }]

  function renderExportSelect(selectedValue = "") {
    const sel = document.getElementById("exportSelect");
    const hint = document.getElementById("previewEmptyHint");
    if (!sel) return;
    const exported = (state.conversations || []).filter((c) => c.export_path);
    const hasItems = openedPreviewFiles.length > 0 || exported.length > 0;
    if (!hasItems) {
      sel.style.display = "none";
      if (hint) hint.style.display = "";
      sel.innerHTML = '<option value="">— 选择文件 —</option>';
      return;
    }
    const current = selectedValue || sel.value;
    const parts = ['<option value="">— 切换已打开文件' + (exported.length ? ' / 导出会话' : '') + ' —</option>'];
    if (openedPreviewFiles.length) {
      parts.push(
        '<optgroup label="已打开的文件 (' + openedPreviewFiles.length + ')">' +
          openedPreviewFiles.map((f) => '<option value="mem::' + esc(f.id) + '">' + esc(f.name) + '</option>').join("") +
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
    sel.style.display = "";
    if (hint) hint.style.display = "none";
    if (current && Array.from(sel.options).some((o) => o.value === current)) {
      sel.value = current;
    }
  }

  async function openDroppedOrPickedFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    let firstLoaded = null;
    let loadedCount = 0;
    for (const file of files) {
      if (file.size > 5 * 1024 * 1024) {
        toast("文件「" + file.name + "」超过 5 MB，暂不支持直接预览");
        continue;
      }
      try {
        const buf = await file.arrayBuffer();
        const probe = new Uint8Array(buf.slice(0, Math.min(4096, buf.byteLength)));
        let isBinary = false;
        for (let i = 0; i < probe.length; i += 1) {
          if (probe[i] === 0) { isBinary = true; break; }
        }
        if (isBinary) {
          toast("「" + file.name + "」是二进制文件，暂不支持文本预览");
          continue;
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
        if (!firstLoaded) firstLoaded = entry;
        loadedCount += 1;
      } catch (err) {
        toast("读取「" + file.name + "」失败：" + (err?.message || err));
      }
    }
    if (firstLoaded) {
      document.getElementById("mdInput").value = firstLoaded.content;
      renderExportSelect("mem::" + firstLoaded.id);
      await renderMarkdownPreview();
      toast(loadedCount > 1 ? ("已打开 " + loadedCount + " 个文件，当前预览：" + firstLoaded.name) : ("已打开：" + firstLoaded.name));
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
    if (e.target.files?.length) openDroppedOrPickedFiles(e.target.files);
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
        openDroppedOrPickedFiles(files);
      }
    });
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
    if (out.querySelector(".mermaid")) {
      if (!window.mermaid) {
        try {
          if (!window.__mermaidLoadPromise__) {
            window.__mermaidLoadPromise__ = new Promise((resolve, reject) => {
              const s = document.createElement("script");
              s.src = "/cooperation/vendor/mermaid.min.js";
              s.onload = () => resolve(window.mermaid);
              s.onerror = () => reject(new Error("mermaid load failed"));
              document.head.appendChild(s);
            }).catch((err) => {
              window.__mermaidLoadPromise__ = null;
              throw err;
            });
          }
          await window.__mermaidLoadPromise__;
        } catch (err) {
          console.warn("Mermaid lazy-load warning:", err);
        }
      }
      if (window.mermaid) {
        try {
          const curTheme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "neutral";
          mermaid.initialize({ startOnLoad: false, theme: curTheme, securityLevel: "strict" });
          await mermaid.run({ nodes: out.querySelectorAll(".mermaid") });
        } catch (err) {
          console.warn("Mermaid render warning:", err);
        }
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
`;
