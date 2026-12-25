// Cooperation Panel client script part: core state, prompts, conversations (extracted from web_html.js, P1-2).
// Concatenated verbatim inside a single <script> by web_html.js; order matters.
export const CLIENT_SCRIPT_PART = `(() => {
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
        window.__startAxPermissionWatch?.();
        toast("已打开系统设置 → 辅助功能，开启后将自动关闭提醒");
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
  applyMountain((() => { try { return localStorage.getItem(MOUNTAIN_KEY) === "1"; } catch { return false; } })());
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
    if (!el) return;
    const i18n = window.__COOPERATION_I18N__;
    const text = (i18n && typeof i18n.getLang === "function" && i18n.getLang() === "en" && typeof i18n.translateText === "function")
      ? i18n.translateText(String(msg ?? ""))
      : String(msg ?? "");
    el.textContent = text;
    const canPopover = typeof el.showPopover === "function";
    if (canPopover) {
      if (!el.hasAttribute("popover")) el.setAttribute("popover", "manual");
      if (el.parentElement !== document.body) document.body.appendChild(el);
      try { if (el.matches(":popover-open")) el.hidePopover(); } catch {}
      try { el.showPopover(); } catch {}
    } else {
      const openDialogs = Array.from(document.querySelectorAll("dialog[open]"));
      const host = openDialogs[openDialogs.length - 1] || document.body;
      if (el.parentElement !== host) host.appendChild(el);
    }
    el.classList.add("show");
    clearTimeout(el._t);
    clearTimeout(el._hidePopT);
    el._t = setTimeout(() => {
      el.classList.remove("show");
      if (canPopover) {
        el._hidePopT = setTimeout(() => {
          if (!el.classList.contains("show")) {
            try { if (el.matches(":popover-open")) el.hidePopover(); } catch {}
          }
        }, 220);
      }
    }, 2500);
  }
  window.__cooperationToast = toast;

  function esc(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function copyText(text, okMsg = "") {
    const val = String(text ?? "");
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
        copied = true;
      }
    } catch {}
    if (!copied) {
      await api("/api/cooperation/clipboard", { method: "POST", body: JSON.stringify({ text: val }) });
    }
    if (okMsg) toast(okMsg);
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
    headers["X-Cooperation-Token"] = TOKEN;
    if (opts.method && opts.method !== "GET") {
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
  const SECONDARY_TABS = new Set(["conversations", "prompts", "preview", "hosts"]);
  // 「更多」横向展开剩余 Tab 一行展示；再次点击收起。状态不持久化，重启恢复首屏+更多
  document.getElementById("navMoreBtn")?.addEventListener("click", (e) => {
    const btn = e.currentTarget;
    const secondary = document.getElementById("navSecondaryTabs");
    const expanded = secondary?.hidden !== false;
    if (secondary) secondary.hidden = !expanded;
    btn.setAttribute("aria-expanded", String(expanded));
    // 展开后「更多」文字隐藏，按钮本身变成分隔线「|」，点击分隔线收起
    btn.classList.toggle("expanded", expanded);
    btn.textContent = expanded ? "|" : "更多 ▸";
    btn.title = expanded ? "收起会话、提示词、预览与服务器" : "展开会话、提示词、预览与服务器";
    btn.setAttribute("aria-label", expanded ? "收起更多标签" : "展开更多标签");
  });
  document.querySelectorAll(".tab-btn[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
      btn.classList.add("active");
      // 当前页在次级区时高亮「更多」入口；展开状态不因选页收起
      document.getElementById("navMoreBtn")?.classList.toggle("active", SECONDARY_TABS.has(btn.dataset.tab));
      document.getElementById("view-" + btn.dataset.tab).classList.add("active");
      syncHeaderTabActions(btn.dataset.tab);
      if (btn.dataset.tab === "quota") refreshQuotaPill(false);
      if (btn.dataset.tab === "news" && window.__NEWS_ENABLED__ !== false) window.__COOPERATION_NEWS__?.refreshNewsTab?.(false);
      if (btn.dataset.tab === "preview") renderMarkdownPreview();
      if (btn.dataset.tab === "queue") refreshDispatchStatusIndicator();
      if (btn.dataset.tab === "changes") window.__COOPERATION_HUD__?.refreshChangesTab?.();
      if (btn.dataset.tab === "mcp") window.__COOPERATION_OPS__?.refreshAll?.();
      if (btn.dataset.tab === "hosts") window.__COOPERATION_HOSTS__?.activate?.();
      else window.__COOPERATION_HOSTS__?.deactivate?.();
    });
  });
  syncHeaderTabActions(document.querySelector(".tab-btn.active")?.dataset?.tab || "quota");

  // Click backdrop outside modal dialog to close (guided onboarding only allows backdrop close once all configured)
  document.querySelectorAll("dialog").forEach((dlg) => {
    dlg.addEventListener("click", (e) => {
      if (dlg.id === "onboardingDialog" && dlg.dataset.allConfigured !== "1") return;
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
    const prEl = document.getElementById("ffProjectRules");
    const ahEl = document.getElementById("ffAutoHandoff");
    if (wsEl) wsEl.value = folder?.workspace_path || "";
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

  // ===== CONVERSATIONS + FULL-TEXT SEARCH + FINDER OPEN =====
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
          onLateResult: async (lateRes) => {
            if (lateRes?.deleted_remote) {
              await api("/api/cooperation/conversations/" + encodeURIComponent(convId) + "?suppress=1", { method: "DELETE" }).catch(() => {});
              toast("✓ Gemini 远程删除延迟确认，已同步清理本地记录");
              loadState();
            }
          },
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
        } else if (status?.nativeReason === "timeout") {
          toast("扫描 Gemini 侧边栏超时，请确认 Gemini 窗口未卡顿后重试");
        } else if (status?.trackError) {
          toast("同步入库失败：" + status.trackError);
        } else if (!status?.hasActiveWindow) {
          const webSess = await api("/api/cooperation/research/bridge/sessions").catch(() => null);
          const webOnline = Boolean(webSess?.web_bridge?.online && webSess?.web_bridge?.tab_url);
          const webCnt = webOnline && Array.isArray(webSess?.conversations) ? webSess.conversations.length : 0;
          if (webCnt > 0) {
            await loadState();
            toast("✓ 已从 Gemini 网页版同步 " + webCnt + " 条会话（Gemini.app 未打开）");
          } else {
            toast("未检测到已打开的 Gemini.app 窗口或 Gemini 网页版标签页，请先打开其中一个后再同步");
          }
        } else if (foundCnt > 0) {
          const added = status?.trackResult?.created_count || 0;
          const updated = status?.trackResult?.updated_count || 0;
          const suffix = (added || updated) ? ("（新增 " + added + "，更新 " + updated + "）") : "（全部已是最新）";
          toast("同步完成：已扫描 " + foundCnt + " 条 Gemini 对话" + suffix);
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
`;
