/* Gemini Cooperation 5-Tab Daily AI Intel Hub (AI 热点 / 官网 / GitHub / 论坛 / 已保留) */
(function () {
  const hooks = window.__COOPERATION_HOOKS__;
  if (!hooks) return;

  const { api, toast, esc, copyText } = hooks;

  let feedData = null;
  let resetsData = null;
  let activeTab = "hot";       // "hot" | "official" | "github" | "forum" | "kept"
  let subFilter = "all";       // tab-specific sub_group filter
  let langFilter = "all";      // GitHub language micro-filter
  let onlyUnread = false;
  let searchQuery = "";
  let loadingNews = false;
  let newsFetchSeq = 0;
  let showSourceDrawer = false;
  let undoState = null;        // { id, prevState, title, timer }
  let searchDebounce = null;
  let askingItemId = null;
  let summarizingNow = false;
  let extraSourcesEnabled = Boolean(window.__NEWS_EXTRA_SOURCES_ENABLED__);
  const expandedDayMore = {};  // dayKey -> true when user expanded beyond Top 8
  const DAY_TOP_LIMIT = 8;
  const FEED_CACHE_TTL_MS = 30_000;
  const feedViewCache = new Map(); // cacheKey -> { data, at }
  let currentItemById = new Map();
  let currentDaysList = [];

  function feedCacheKey(tab = activeTab, sub = subFilter, lang = langFilter, unread = onlyUnread, q = searchQuery) {
    return [tab, sub || "all", lang || "all", unread ? "1" : "0", String(q || "").trim()].join("|");
  }
  function invalidateFeedViewCache() {
    feedViewCache.clear();
  }
  function switchNewsViewInstant({ nextTab = activeTab, nextSub = subFilter, nextLang = langFilter, nextUnread = onlyUnread } = {}) {
    activeTab = nextTab;
    subFilter = nextSub;
    langFilter = nextLang;
    onlyUnread = nextUnread;
    const key = feedCacheKey();
    const cached = feedViewCache.get(key);
    if (cached && Date.now() - cached.at < FEED_CACHE_TTL_MS && cached.data) {
      feedData = cached.data;
      renderNewsHub();
      return;
    }
    // Immediate visual highlight on clicked tab/filter before network completes
    const root = document.getElementById("newsHubRoot");
    if (root) {
      root.querySelectorAll("[data-news-sub]").forEach((b) => {
        b.classList.toggle("active", (b.dataset.newsSub || "hot") === activeTab);
      });
      root.querySelectorAll("[data-sub-filter]").forEach((b) => {
        b.classList.toggle("active", (b.dataset.subFilter || "all") === subFilter);
      });
      root.querySelectorAll("[data-lang-filter]").forEach((b) => {
        b.classList.toggle("active", (b.dataset.langFilter || "all") === langFilter);
      });
    }
    fetchFeed({ force: false, silent: true });
  }

  // Session-only fold states: everything starts collapsed on initial page entry.
  // Keeping dailyBriefOpen in state prevents re-renders (e.g. toggling "今天")
  // from unexpectedly re-expanding the AI daily brief card.
  let dailyBriefOpen = false;
  const newsDayFolds = {};

  function dayFoldKey(dayKey) {
    return activeTab + ":" + (subFilter || "all") + ":" + (dayKey || "");
  }

  function isDayCollapsed(dayKey, idx = -1) {
    if (searchQuery.trim()) return false;
    const st = newsDayFolds[dayFoldKey(dayKey)];
    if (st === "open") return false;
    if (st === "collapsed") return true;
    // Auto-expand the latest day (idx === 0) across all tabs & filters (including 今日精华 · 全部精华);
    // older days stay collapsed by default until manually expanded or searched.
    if (idx === 0) return false;
    return true;
  }

  function toggleDayFold(dayKey, idx = -1) {
    if (!dayKey) return;
    const k = dayFoldKey(dayKey);
    newsDayFolds[k] = isDayCollapsed(dayKey, idx) ? "open" : "collapsed";
    renderNewsHub();
  }

  function toggleAllDayFolds(days) {
    if (!Array.isArray(days) || !days.length) return;
    const anyOpen = days.some((d, idx) => !isDayCollapsed(d.day_key, idx));
    const nextVal = anyOpen ? "collapsed" : "open";
    for (const d of days) {
      if (d?.day_key) newsDayFolds[dayFoldKey(d.day_key)] = nextVal;
    }
    renderNewsHub();
  }

  const CORE_TABS = [
    { key: "hot", label: "今日精华" },
    { key: "official", label: "大厂动态" },
  ];
  const EXTRA_TABS = [
    { key: "github", label: "GitHub" },
    { key: "forum", label: "论坛" },
  ];
  function getVisibleTabs() {
    return [
      ...CORE_TABS,
      ...(extraSourcesEnabled ? EXTRA_TABS : []),
      { key: "kept", label: "已保留" },
    ];
  }

  const SUB_FILTERS = {
    hot: [
      ["all", "全部精华"],
      ["aihot_hot", "多源热榜"],
      ["aihot_item", "精选快讯"],
    ],
    official: [
      ["all", "全部大厂"],
      ["antigravity,gemini_app,gemini_api,google_blog,openai,anthropic,xai,meta,mistral,global_labs,hf_blog,ecosystem", "国外模型", "Google / OpenAI / Claude / Grok 等"],
      ["deepseek,glm,minimax,kimi,seed,qwen,cn_models", "国产模型", "重点关注 GLM / DeepSeek / MiniMax / Kimi / Seed 豆包"],
    ],
    github: [
      ["all", "全部开源"],
      ["github_repo", "GitHub 仓库"],
      ["hf_paper", "HF 每日论文"],
    ],
    forum: [
      ["all", "全部论坛"],
      ["hackernews", "Hacker News"],
      ["show_hn", "Show HN"],
      ["lobsters", "Lobsters"],
      ["blog", "深度博客"],
    ],
  };

  function getLocalDayKey(dateObj = new Date()) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + d;
  }

  function formatDayHeading(dayKey) {
    const today = getLocalDayKey(new Date());
    const yesterday = getLocalDayKey(new Date(Date.now() - 86400_000));
    if (dayKey === today) return "今天 · " + dayKey;
    if (dayKey === yesterday) return "昨天 · " + dayKey;
    return dayKey || "未知日期";
  }

  function formatDailyBriefLabel(dateStr) {
    const d = String(dateStr || "").trim();
    if (!d) return "AI 日报";
    const today = getLocalDayKey(new Date());
    const yesterday = getLocalDayKey(new Date(Date.now() - 86400_000));
    if (d === today) return "今日 AI 日报 · " + d;
    if (d === yesterday) return "昨日 AI 日报 · " + d;
    return "AI 日报 · " + d;
  }

  function fmtClockTime(isoStr) {
    if (!isoStr) return "";
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return "";
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }

  function fmtRelTime(isoStr) {
    if (!isoStr) return "";
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return String(isoStr).slice(0, 16);
    const diffMin = Math.floor((Date.now() - ts) / 60000);
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return diffMin + " 分钟前";
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return diffHr + " 小时前";
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 14) return diffDay + " 天前";
    const d = new Date(ts);
    return (d.getMonth() + 1) + "-" + String(d.getDate()).padStart(2, "0");
  }

  function fmtNum(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num)) return "0";
    if (num >= 1000) return (num / 1000).toFixed(1) + "k";
    return String(num);
  }

  function fillQueueInput(promptText, toastMsg) {
    const queueTabBtn = document.querySelector('.tab-btn[data-tab="queue"]');
    if (queueTabBtn) queueTabBtn.click();
    const input = document.getElementById("queueInput");
    if (input) {
      input.value = promptText;
      input.focus();
      try {
        input.setSelectionRange(input.value.length, input.value.length);
      } catch {}
    }
    toast(toastMsg || "已填入队列（↵ 发送给 Gemini 解读）");
  }

  function askGeminiAboutItem({ title, source, summary, url, extra }) {
    const lines = [
      "请帮我快速解读以下 AI 资讯/版本更新，提炼核心变化、对开发者的实际影响与建议：",
      "",
      "标题：" + (title || ""),
      source ? "出处：" + source : "",
      extra ? "指标：" + extra : "",
      summary ? "摘要：" + summary : "",
      url ? "链接：" + url : "",
    ].filter((l, idx, arr) => l !== "" || (idx > 0 && arr[idx - 1] !== ""));

    fillQueueInput(lines.join("\n").trim(), "已填入队列（↵ 发送给 Gemini 解读）");
  }

  async function askGeminiByIntelId(itemId, fallbackPayload) {
    if (!itemId || askingItemId === itemId) return;
    askingItemId = itemId;
    renderNewsHub();
    try {
      const res = await api("/api/cooperation/news/items/" + itemId + "/ask", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res?.ok && res.prompt) {
        applyLocalItemState(itemId, res.item?.user_state || "read", res.tab_counts, res.total_unread);
        const hint = res.has_readme
          ? "已附带清洗后的 README 填入队列（↵ 发送解读）"
          : "已按安全模板填入队列（↵ 发送给 Gemini 解读）";
        fillQueueInput(res.prompt, hint);
      } else if (fallbackPayload) {
        askGeminiAboutItem(fallbackPayload);
      }
    } catch {
      if (fallbackPayload) askGeminiAboutItem(fallbackPayload);
    } finally {
      askingItemId = null;
      renderNewsHub();
    }
  }

  function applyLocalItemState(itemId, nextState, serverTabCounts = null, serverTotalUnread = null) {
    if (!feedData || !Array.isArray(feedData.days)) return;
    const nextDays = [];
    for (const day of feedData.days) {
      const keptItems = [];
      for (const it of day.items || []) {
        if (it.id === itemId) {
          if (nextState === "deleted") continue;
          if (activeTab === "kept" && nextState !== "kept") continue;
          if (onlyUnread && nextState !== "unread") continue;
          keptItems.push({ ...it, user_state: nextState });
        } else {
          keptItems.push(it);
        }
      }
      if (keptItems.length > 0) {
        nextDays.push({
          ...day,
          items: keptItems,
          total: keptItems.length,
          unread_count: keptItems.filter((x) => x.user_state === "unread").length,
        });
      }
    }
    feedData.days = nextDays;
    if (serverTabCounts) feedData.tab_counts = serverTabCounts;
    if (typeof serverTotalUnread === "number") feedData.total_unread = serverTotalUnread;
    updateTopTabDot();
  }

  function showUndoDelete(item, prevState) {
    if (undoState?.timer) clearTimeout(undoState.timer);
    undoState = {
      id: item.id,
      prevState: prevState || "unread",
      title: item.title || "该条讯息",
      timer: setTimeout(() => {
        undoState = null;
        renderNewsHub();
      }, 3600),
    };
  }

  async function mutateItemState(item, nextState, { silent = false } = {}) {
    if (!item || !item.id) return;
    const prevState = item.user_state || "unread";
    if (prevState === nextState) return;
    try {
      const res = await api("/api/cooperation/news/items/" + item.id + "/state", {
        method: "POST",
        body: JSON.stringify({ state: nextState }),
      });
      if (!res?.ok) return;
      invalidateFeedViewCache();
      applyLocalItemState(item.id, nextState, res.tab_counts, res.total_unread);
      if (nextState === "deleted") {
        showUndoDelete(item, prevState);
      } else if (!silent) {
        if (nextState === "kept") toast("已保留到「已保留」归档");
        else if (nextState === "read" && prevState === "kept") toast("已取消保留");
      }
      renderNewsHub();
    } catch (err) {
      if (!silent) toast("操作失败：" + (err?.message || "网络异常"));
    }
  }

  async function undoLastDelete() {
    if (!undoState) return;
    const { id, prevState, timer } = undoState;
    if (timer) clearTimeout(timer);
    undoState = null;
    try {
      await api("/api/cooperation/news/items/" + id + "/state", {
        method: "POST",
        body: JSON.stringify({ state: prevState || "unread" }),
      });
      invalidateFeedViewCache();
      toast("已撤销删除");
      await fetchFeed({ force: false, silent: true });
    } catch {
      renderNewsHub();
    }
  }

  async function markDayAllRead(dayKey) {
    if (!dayKey) return;
    try {
      const body = activeTab === "kept" ? {} : { tab: activeTab };
      const res = await api("/api/cooperation/news/days/" + encodeURIComponent(dayKey) + "/mark-read", {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (res?.ok) {
        invalidateFeedViewCache();
        toast("已将 " + dayKey + " 标记为已读（" + (res.updated_count || 0) + " 条）");
        await fetchFeed({ force: false, silent: true });
      }
    } catch (err) {
      toast("批量已读失败：" + (err?.message || "网络异常"));
    }
  }

  function updateTopTabDot() {
    const dot = document.getElementById("newsResetDot");
    if (!dot) return;
    const totalUnread = Number(feedData?.total_unread || 0);
    const events = Array.isArray(resetsData?.recent_events) ? resetsData.recent_events : [];
    const hasFreshReset = events.some((ev) => {
      const ts = Date.parse(ev.created_at || "");
      return Number.isFinite(ts) && Date.now() - ts < 72 * 3600_000;
    });
    if (totalUnread > 0) {
      dot.style.display = "inline-block";
      dot.classList.add("is-unread-amber");
      dot.title = totalUnread + " 条未读资讯";
    } else if (hasFreshReset) {
      dot.style.display = "inline-block";
      dot.classList.remove("is-unread-amber");
      dot.title = "近期有官方额度重置动态";
    } else {
      dot.style.display = "none";
      dot.classList.remove("is-unread-amber");
    }
  }

  function buildSourceHealthBadge(sourceStatus) {
    const entries = Object.entries(sourceStatus || {});
    if (!entries.length) return "";
    const okCount = entries.filter(([, v]) => v && v.ok).length;
    const failed = entries.filter(([, v]) => !v || !v.ok);
    const tone = failed.length === 0 ? "ok" : (okCount > 0 ? "warn" : "bad");
    return (
      '<button type="button" id="btnToggleSourceDrawer" class="news-health-pill ' + tone + '" title="点击展开/收起信源健康状态">' +
        okCount + "/" + entries.length + " 源在线" + (showSourceDrawer ? " ▴" : " ▾") +
      "</button>"
    );
  }

  function renderFlashSummarizerPanel(summarizer) {
    const s = summarizer || {};
    const readyCnt = Number(s.ready_count || 0);
    const pendingCnt = Number(s.pending_count || 0);
    const fallbackCnt = Number(s.fallback_count || 0);
    const running = Boolean(s.running || summarizingNow);

    return (
      '<div class="news-flash-panel">' +
        '<div class="news-flash-head">' +
          '<div class="news-flash-title">' +
            '<span class="news-flash-badge">免费直译</span>' +
            "<span>英文标题/摘要自动直译中文（免 Key · 零模型额度）</span>" +
          "</div>" +
          '<div class="news-flash-actions">' +
            '<span class="card-meta">已译 ' + readyCnt + " 条" + (pendingCnt > 0 ? " · 待译 " + pendingCnt + " 条" : "") + "</span>" +
            '<button type="button" id="btnRunFlashSummarize" class="btn xs"' + (running ? " disabled" : "") + ">" +
              (running ? "翻译中…" : (pendingCnt > 0 ? "补译 (" + pendingCnt + ")" : (fallbackCnt > 0 ? "重试 (" + fallbackCnt + ")" : "检查补译"))) +
            "</button>" +
          "</div>" +
        "</div>" +
        (s.last_error ? '<div class="news-flash-err">最近异常：' + esc(s.last_error) + "</div>" : "") +
      "</div>"
    );
  }

  function renderSourceHealthDrawer(sourceStatus, summarizer) {
    if (!showSourceDrawer) return "";
    const entries = Object.entries(sourceStatus || {});
    const rows = entries
      .map(([key, info]) => {
        const ok = Boolean(info?.ok);
        const label = info?.label || key;
        const meta = ok
          ? (info?.count !== undefined ? info.count + " 条" : (info?.date || "在线"))
          : (info?.error || "拉取失败");
        return (
          '<div class="news-source-row ' + (ok ? "ok" : "bad") + '">' +
            '<span class="news-source-dot"></span>' +
            '<span class="news-source-name">' + esc(label) + "</span>" +
            '<span class="news-source-meta">' + esc(meta) + "</span>" +
          "</div>"
        );
      })
      .join("");
    return (
      '<div class="news-health-drawer">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 0 8px;margin-bottom:8px;border-bottom:1px solid var(--border);">' +
          '<span class="card-meta">扩展信源：默认只看「今日精华」和「大厂动态」；按需开启 GitHub 与开发者论坛</span>' +
          '<label class="card-meta" style="display:flex;align-items:center;gap:5px;white-space:nowrap;">' +
            '<input type="checkbox" id="chkDrawerExtraSources"' + (extraSourcesEnabled ? " checked" : "") + " />显示 GitHub 与论坛" +
          "</label>" +
        "</div>" +
        renderFlashSummarizerPanel(summarizer) +
        '<div class="news-drawer-head">' +
          "<span>信源实时状态</span>" +
          '<button type="button" id="btnCloseSourceDrawer" class="btn xs">收起</button>' +
        "</div>" +
        '<div class="news-source-grid">' + rows + "</div>" +
      "</div>"
    );
  }

  function renderDailyBriefBanner(daily) {
    if (!daily || (!daily.lead_title && !(daily.sections && daily.sections.length))) return "";
    const dailyAskPayload = encodeURIComponent(
      JSON.stringify({
        title: "AIHOT 每日日报 (" + (daily.date || "最新") + ")：" + (daily.lead_title || ""),
        source: "AIHOT 每日日报",
        summary: daily.lead_paragraph || "",
        url: daily.url || "https://aihot.news",
      }),
    );
    const sectionsHtml = (daily.sections || [])
      .map((sec) => (
        '<div class="news-daily-sec">' +
          '<div class="news-daily-sec-title">' + esc(sec.label) + "</div>" +
          "<ul>" +
            (sec.items || []).map((it) => (
              '<li><a href="' + esc(it.url) + '" target="_blank" rel="noopener">' + esc(it.title) + "</a>" +
                (it.summary ? '<span class="news-daily-sum"> — ' + esc(it.summary) + "</span>" : "") +
              "</li>"
            )).join("") +
          "</ul>" +
        "</div>"
      ))
      .join("");

    const briefLabel = formatDailyBriefLabel(daily.date);
    const totalBriefItems = (daily.sections || []).reduce((sum, sec) => sum + ((sec.items || []).length), 0);
    const headTitle = daily.lead_title
      ? daily.lead_title
      : (totalBriefItems > 0 ? ("行业精华速览 · " + totalBriefItems + " 条") : "行业精华速览");
    const countChipHtml = totalBriefItems > 0
      ? '<span class="news-daily-count">' + totalBriefItems + ' 条要点</span>'
      : "";
    return (
      '<details id="newsDailyBriefCard" class="news-daily-card"' + (dailyBriefOpen ? " open" : "") + ">" +
        '<summary class="news-daily-head">' +
          '<div class="news-daily-lead">' +
            '<span class="news-daily-badge"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>' + esc(briefLabel) + "</span>" +
            '<strong class="news-daily-title">' + esc(headTitle) + "</strong>" +
            countChipHtml +
          "</div>" +
          '<span class="card-meta news-daily-toggle-label">' + (dailyBriefOpen ? "收起 ▴" : "展开 ▾") + "</span>" +
        "</summary>" +
        '<div class="news-daily-body">' +
          (daily.lead_paragraph ? '<p class="news-daily-para">' + esc(daily.lead_paragraph) + "</p>" : "") +
          '<div class="news-daily-grid">' + sectionsHtml + "</div>" +
          '<div class="news-card-actions" style="margin-top:10px;">' +
            '<button class="btn xs news-ask-btn" type="button" data-news-ask-raw="' + dailyAskPayload + '">问 Gemini</button>' +
            '<a class="btn xs" href="' + esc(daily.url || "https://aihot.news") + '" target="_blank" rel="noopener">完整日报 ↗</a>' +
          "</div>" +
        "</div>" +
      "</details>"
    );
  }

  function renderCompactResetStrip(resets) {
    const events = Array.isArray(resets?.recent_events) ? resets.recent_events : [];
    if (!events.length) return "";
    const latest = events[0];
    return (
      '<div class="news-reset-inline">' +
        '<span class="news-badge ok"><span class="ink-dot ok" style="margin-right:5px;"></span>额度重置 · ' + esc(latest.platform_name || latest.platform) + "</span>" +
        '<a class="news-reset-inline-title" href="' + esc(latest.url || "https://aihot.news") + '" target="_blank" rel="noopener">' + esc(latest.title) + "</a>" +
        '<span class="news-time">' + esc(fmtRelTime(latest.created_at)) + "</span>" +
      "</div>"
    );
  }

  const NEWS_BRAND_ICONS = [
    [/antigravity|\bagy\b/i, "antigravity-color.svg"],
    [/gemini|google|deepmind/i, "gemini-color.svg"],
    [/openai|chatgpt|\bgpt\b|codex/i, "openai.svg"],
    [/anthropic|claude/i, "claude-color.svg"],
    [/deepseek/i, "deepseek-color.svg"],
    [/qwen|通义|alibaba|阿里/i, "qwen-color.svg"],
    [/zhipu|glm|智谱/i, "zhipu-color.svg"],
    [/kimi|moonshot|月之暗面/i, "kimi.svg"],
    [/minimax/i, "minimax-color.svg"],
    [/grok|\bxai\b|x\.ai/i, "xai.svg"],
    [/cursor/i, "cursor.svg"],
    [/windsurf/i, "windsurf.svg"],
    [/trae/i, "trae.svg"],
    [/kiro/i, "kiro.svg"],
    [/openrouter/i, "openrouter.svg"],
    [/silicon|硅基/i, "siliconcloud-color.svg"],
  ];

  function extractHost(urlStr) {
    try {
      const u = new URL(String(urlStr || ""));
      return u.hostname.replace(/^www\./i, "");
    } catch {
      return "";
    }
  }

  const INTL_ALL_KEY = "antigravity,gemini_app,gemini_api,google_blog,openai,anthropic,xai,meta,mistral,global_labs,hf_blog,ecosystem";
  const INTL_SUB_FILTERS = [
    [INTL_ALL_KEY, "全部国外"],
    ["antigravity,gemini_app,gemini_api,google_blog", "Google / Gemini"],
    ["openai", "GPT / OpenAI"],
    ["anthropic", "Claude / Anthropic"],
    ["xai", "Grok / xAI"],
    ["meta,mistral,global_labs,hf_blog,ecosystem", "其他国外"],
  ];

  const CN_SUB_FILTERS = [
    ["deepseek,glm,minimax,kimi,seed,qwen,cn_models", "全部国产"],
    ["glm", "GLM 智谱"],
    ["deepseek", "DeepSeek"],
    ["minimax", "MiniMax"],
    ["kimi", "Kimi"],
    ["seed", "Seed 豆包"],
    ["qwen", "Qwen 千问"],
    ["cn_models", "其他国产"],
  ];

  const SEED_SVG_HTML =
    '<svg class="news-pill-ico" viewBox="0 0 24 24" fill="none">' +
      '<path d="M12 3C7.8 6.4 6 10.1 6 13.5a6 6 0 0 0 12 0C18 10.1 16.2 6.4 12 3z" fill="url(#seedGrad)"/>' +
      '<path d="M12 8.5v9.5" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>' +
      '<defs><linearGradient id="seedGrad" x1="6" y1="3" x2="18" y2="19.5" gradientUnits="userSpaceOnUse"><stop stop-color="#3B82F6"/><stop offset="1" stop-color="#06B6D4"/></linearGradient></defs>' +
    '</svg>';

  function newsSourceIconHtml(item) {
    const hay = [item?.sub_group, item?.source_label, item?.title, item?.url].filter(Boolean).join(" ");
    if (/seed|豆包|bytedance/i.test(hay)) {
      return SEED_SVG_HTML.replace('class="news-pill-ico"', 'class="news-src-ico"');
    }
    for (const [re, file] of NEWS_BRAND_ICONS) {
      if (re.test(hay)) {
        return '<img class="news-src-ico" src="/cooperation/hud/assets/icons/' + file + '" alt="" loading="lazy" />';
      }
    }
    const host = extractHost(item?.url) || extractHost(item?.context_url);
    const letter = esc((String(item?.source_label || host || "A").trim()[0] || "A").toUpperCase());
    if (host) {
      const fav = "https://www.google.com/s2/favicons?domain=" + encodeURIComponent(host) + "&sz=32";
      return '<img class="news-src-ico is-fav" src="' + esc(fav) + '" alt="" loading="lazy" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\'" /><span class="news-src-fallback" style="display:none;">' + letter + '</span>';
    }
    return '<span class="news-src-fallback">' + letter + '</span>';
  }

  function filterPillIconHtml(key) {
    if (key === INTL_ALL_KEY || key === "deepseek,glm,minimax,kimi,seed,qwen,cn_models" || key === "cn_models" || key.startsWith("meta,")) {
      return "";
    }
    if (key === "all") {
      return activeTab === "hot"
        ? '<svg class="news-pill-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>'
        : "";
    }
    if (key === "aihot_hot") {
      return '<svg class="news-pill-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>';
    }
    if (key === "aihot_item") {
      return '<svg class="news-pill-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';
    }
    if (key.includes("gemini") || key.includes("google")) {
      return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/gemini-color.svg" alt="" />';
    }
    if (key === "openai") {
      return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/openai.svg" alt="" />';
    }
    if (key === "anthropic") {
      return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/claude-color.svg" alt="" />';
    }
    if (key === "xai") {
      return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/xai.svg" alt="" />';
    }
    if (key === "glm") return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/zhipu-color.svg" alt="" />';
    if (key === "deepseek") return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/deepseek-color.svg" alt="" />';
    if (key === "minimax") return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/minimax-color.svg" alt="" />';
    if (key === "kimi") return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/kimi.svg" alt="" />';
    if (key === "seed") return SEED_SVG_HTML;
    if (key === "qwen") return '<img class="news-pill-ico" src="/cooperation/hud/assets/icons/qwen-color.svg" alt="" />';
    return "";
  }

  function renderAntigravityVersionStrip(surfaces) {
    if (!Array.isArray(surfaces) || !surfaces.length) return "";
    const allItems = Array.isArray(feedData?.items) ? feedData.items : [];
    const resolveSurfaceUrl = (s) => {
      if (s?.url && /^https?:\/\//i.test(s.url)) return s.url;
      const surf = String(s?.surface || "").toLowerCase();
      const ver = String(s?.latest_version || "").toLowerCase();
      const matched = allItems.find((it) => {
        if (!it?.url) return false;
        const u = String(it.url).toLowerCase();
        const t = String(it.title || "").toLowerCase();
        const v = String(it.version || "").toLowerCase();
        return u.includes("antigravity.google") && ((ver && v === ver) || (surf && t.includes(surf)));
      });
      return matched?.url || "https://antigravity.google/docs/changelog";
    };
    const shortSurf = (s) => String(s || "").replace(/^Antigravity\s+/i, "").replace(/extensions/i, "Ext");
    return (
      '<div class="news-ver-inline-bar">' +
        '<span class="news-ver-inline-lbl"><img class="news-ver-ico" src="/cooperation/hud/assets/icons/antigravity-color.svg" alt="" />Antigravity 版本</span>' +
        '<div class="news-ver-inline-pills">' +
          surfaces
            .map((s) => {
              const href = resolveSurfaceUrl(s);
              const tip = (s.surface || "") + " " + (s.latest_version || "") + (s.latest_date ? " · " + s.latest_date : "");
              return (
                '<a class="news-ver-chip" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer" title="' + esc(tip) + '">' +
                  '<span class="news-ver-chip-name">' + esc(shortSurf(s.surface)) + '</span>' +
                  '<b>' + esc(s.latest_version || "--") + '</b>' +
                  '<span class="news-ver-ext" aria-hidden="true">↗</span>' +
                '</a>'
              );
            })
            .join("") +
        '</div>' +
      '</div>'
    );
  }

  function buildMetricsChips(item) {
    const m = item.metrics || {};
    const chips = [];
    if (item.version) {
      chips.push('<span class="news-metric-chip accent">' + esc(item.version) + "</span>");
    }
    if (m.source_count > 1) {
      chips.push('<span class="news-metric-chip">' + m.source_count + " 信源</span>");
    }
    if (item.sub_group === "github_repo" && m.stars > 0) {
      chips.push('<span class="news-metric-chip accent">★ ' + esc(fmtNum(m.stars)) + "</span>");
    }
    if (item.sub_group === "hf_paper" && m.upvotes > 0) {
      chips.push('<span class="news-metric-chip ok">▲ ' + esc(m.upvotes) + "</span>");
    }
    if (item.tab_group === "forum" && m.points > 0) {
      chips.push('<span class="news-metric-chip warn">' + esc(m.points) + " pts</span>");
    }
    return chips.join("");
  }

  function cleanDisplaySummary(item, displayTitle) {
    const raw = String(item.one_liner || item.summary || "").trim();
    if (!raw) return "";
    if (/^(作者\s*@|Show HN by\s*@|by\s+@)/i.test(raw)) return "";
    if (raw.toLowerCase() === String(displayTitle || "").trim().toLowerCase()) return "";
    return raw;
  }

  function buildDailyDigestPrompt() {
    const firstDay = (feedData?.days || [])[0];
    const items = (firstDay?.items || []).slice(0, 12);
    const daily = feedData?.daily;
    const lines = [
      "请根据以下今日 AI 热点与大厂动态，为我提炼一份「3 分钟精华简报」，直接输出：",
      "1. 今日必看 3 件事（每条 2 句话说清发生了什么 + 为什么值得关注）",
      "2. 值得留意的模型/工具更新",
      "3. 对开发者的实际影响与行动建议",
      "",
    ];
    if (daily?.lead_title) {
      lines.push("【" + formatDailyBriefLabel(daily.date) + "】" + daily.lead_title);
      if (daily.lead_paragraph) lines.push(daily.lead_paragraph);
      lines.push("");
    }
    items.forEach((it, i) => {
      const t = (it.sub_group !== "github_repo" && it.title_zh) ? it.title_zh : it.title;
      const s = cleanDisplaySummary(it, t);
      lines.push((i + 1) + ". [" + (it.source_label || "AI") + "] " + t + (s ? " — " + s.slice(0, 160) : ""));
    });
    return lines.join("\n").trim();
  }

  function renderIntelCard(item) {
    const isUnread = item.user_state === "unread";
    const isKept = item.user_state === "kept";
    const isAsking = askingItemId === item.id;
    const clockStr = fmtClockTime(item.published_at);
    const kindClass = "src-" + (item.source_kind || "media");
    const isGithubRepo = item.sub_group === "github_repo";
    const viaTitle = item.origin_channel === "aihot" ? "出处：" + item.source_label + "（经由 AIHOT 聚合）" : "出处：" + item.source_label;

    const displayTitle = (!isGithubRepo && item.title_zh) ? item.title_zh : item.title;
    const titleTooltip = (!isGithubRepo && item.title_zh && item.title_zh !== item.title) ? ("原标题：" + item.title) : "";

    const cleanSummary = cleanDisplaySummary(item, displayTitle);
    let bodySummaryHtml = "";
    if (cleanSummary) {
      const origTip = item.one_liner && item.summary && item.one_liner !== item.summary ? ("原文：" + item.summary) : "";
      bodySummaryHtml = '<p class="news-summary"' + (origTip ? ' title="' + esc(origTip) + '"' : "") + ">" + esc(cleanSummary) + "</p>";
    }

    let secondaryLinkHtml = "";
    if (item.context_url && item.context_url !== item.url) {
      const ctxLabel = item.tab_group === "forum"
        ? "讨论 ↗"
        : (item.sub_group === "hf_paper" ? "代码 ↗" : "脉络 ↗");
      secondaryLinkHtml =
        '<a class="btn xs" href="' + esc(item.context_url) + '" target="_blank" rel="noopener" data-mark-read="' + item.id + '">' + ctxLabel + "</a>";
    } else {
      secondaryLinkHtml =
        '<a class="btn xs" href="' + esc(item.url) + '" target="_blank" rel="noopener" data-mark-read="' + item.id + '">原文 ↗</a>';
    }

    const cloneBtnHtml = isGithubRepo && item.url
      ? '<button class="btn xs news-icon-act" type="button" data-copy-clone="' + esc(item.url) + '" title="复制只读克隆命令">Clone</button>'
      : "";

    const tabTagForKept = activeTab === "kept"
      ? '<span class="tag-quiet">' + esc({ hot: "AI 热点", official: "官网", github: "GitHub", forum: "论坛" }[item.tab_group] || item.tab_group) + "</span>"
      : "";

    return (
      '<article class="news-card' + (isUnread ? " is-unread" : "") + (isKept ? " is-kept" : "") + '" data-item-id="' + item.id + '">' +
        '<div class="news-card-top">' +
          '<div class="news-title-wrap">' +
            (isUnread ? '<span class="news-unread-dot" title="未读"></span>' : "") +
            (item.rank_num > 0 && item.sub_group === "aihot_hot"
              ? '<span class="news-rank ' + (item.rank_num <= 3 ? "top" : "") + '">#' + esc(item.rank_num) + "</span>"
              : "") +
            '<a class="news-title' + (isGithubRepo ? " news-mono" : "") + '" href="' + esc(item.url) + '" target="_blank" rel="noopener" data-mark-read="' + item.id + '"' + (titleTooltip ? ' title="' + esc(titleTooltip) + '"' : "") + ">" +
              esc(displayTitle) +
            "</a>" +
          "</div>" +
          (clockStr ? '<span class="news-time" title="' + esc(item.published_at || "") + '">' + esc(clockStr) + "</span>" : "") +
        "</div>" +
        bodySummaryHtml +
        '<div class="news-card-foot">' +
          '<div class="news-meta-left">' +
            '<span class="news-source-pill ' + kindClass + '" title="' + esc(viaTitle) + '">' +
              newsSourceIconHtml(item) +
              '<span>' + esc(item.source_label || "AI 资讯") + '</span>' +
            "</span>" +
            tabTagForKept +
            buildMetricsChips(item) +
          "</div>" +
          '<div class="news-card-actions">' +
            '<button class="btn xs news-ask-btn" type="button" data-intel-ask="' + item.id + '"' + (isAsking ? " disabled" : "") + ' title="一键填入队列让 Gemini 解读（GitHub 自动附带 README）">' +
              (isAsking ? "提取中…" : "问 Gemini") +
            "</button>" +
            cloneBtnHtml +
            secondaryLinkHtml +
            '<button class="btn xs news-act-keep' + (isKept ? " active" : "") + '" type="button" data-intel-keep="' + item.id + '" title="' + (isKept ? "取消保留" : "保留该条讯息（永久归档）") + '">' +
              (isKept ? "★ 已保留" : "☆ 保留") +
            "</button>" +
            '<button class="btn xs news-act-del" type="button" data-intel-del="' + item.id + '" title="删除此条无用消息（刷新后不再出现）">删除</button>' +
          "</div>" +
        "</div>" +
      "</article>"
    );
  }

  function collectGithubLanguages() {
    const set = new Set();
    for (const day of feedData?.days || []) {
      for (const it of day.items || []) {
        if (it.language) set.add(it.language);
      }
    }
    return [...set].slice(0, 8);
  }

  const INTL_KEYS_SET = new Set(INTL_SUB_FILTERS.map((x) => x[0]));
  const CN_KEYS_SET = new Set(CN_SUB_FILTERS.map((x) => x[0]));

  function renderSubFilters() {
    const list = SUB_FILTERS[activeTab];
    let html = "";
    const isIntlSelected = activeTab === "official" && INTL_KEYS_SET.has(subFilter);
    const isCnSelected = activeTab === "official" && CN_KEYS_SET.has(subFilter);
    if (list && list.length) {
      html +=
        '<div class="pills news-filter-pills">' +
          list
            .map(([key, label, tip]) => {
              const isAct = subFilter === key
                || (isIntlSelected && key === INTL_ALL_KEY)
                || (isCnSelected && key.includes("cn_models"));
              return '<button type="button" class="pill news-brand-pill ' + (isAct ? "active" : "") + '" data-sub-filter="' + key + '"' + (tip ? ' title="' + esc(tip) + '"' : "") + ">" + filterPillIconHtml(key) + "<span>" + esc(label) + "</span></button>";
            })
            .join("") +
        "</div>";
    }
    if (isIntlSelected) {
      html +=
        '<div class="pills news-filter-pills news-cn-subpills">' +
          INTL_SUB_FILTERS
            .map(([key, label]) => (
              '<button type="button" class="pill news-brand-pill is-sub ' + (subFilter === key ? "active" : "") + '" data-sub-filter="' + key + '">' + filterPillIconHtml(key) + "<span>" + esc(label) + "</span></button>"
            ))
            .join("") +
        "</div>";
    } else if (isCnSelected) {
      html +=
        '<div class="pills news-filter-pills news-cn-subpills">' +
          CN_SUB_FILTERS
            .map(([key, label]) => (
              '<button type="button" class="pill news-brand-pill is-sub ' + (subFilter === key ? "active" : "") + '" data-sub-filter="' + key + '">' + filterPillIconHtml(key) + "<span>" + esc(label) + "</span></button>"
            ))
            .join("") +
        "</div>";
    }
    if (activeTab === "github" && subFilter !== "hf_paper") {
      const langs = collectGithubLanguages();
      if (langs.length > 1) {
        html +=
          '<div class="pills news-lang-pills">' +
            '<button type="button" class="pill ' + (langFilter === "all" ? "active" : "") + '" data-lang-filter="all">全部语言</button>' +
            langs
              .map((l) => (
                '<button type="button" class="pill ' + (langFilter === l ? "active" : "") + '" data-lang-filter="' + esc(l) + '">' + esc(l) + "</button>"
              ))
              .join("") +
          "</div>";
      }
    }
    return html;
  }

  function renderDayTimeline(days) {
    if (!Array.isArray(days) || !days.length) {
      const emptyMsg = activeTab === "kept"
        ? "暂无已保留的讯息，在任意资讯卡片点击「☆ 保留」即可永久归档"
        : (onlyUnread ? "当前分类下所有讯息都已读完" : "暂无匹配的资讯内容");
      return '<div class="empty" style="padding:20px;">' + esc(emptyMsg) + "</div>";
    }

    return days
      .map((day, idx) => {
        const collapsed = isDayCollapsed(day.day_key, idx);
        const unreadBadge = day.unread_count > 0
          ? '<span class="news-day-unread">' + day.unread_count + " 条未读</span>"
          : '<span class="card-meta">全部已读</span>';
        const markReadBtn = day.unread_count > 0 && activeTab !== "kept"
          ? '<button type="button" class="btn xs news-day-read-btn" data-mark-day="' + esc(day.day_key) + '">本天已读</button>'
          : "";
        const capEnabled = !searchQuery.trim();
        const isMoreOpen = Boolean(expandedDayMore[day.day_key]);
        const visibleItems = capEnabled && !isMoreOpen && day.items.length > DAY_TOP_LIMIT
          ? day.items.slice(0, DAY_TOP_LIMIT)
          : day.items;
        const hiddenCount = day.items.length - visibleItems.length;
        const moreBtnHtml = capEnabled && day.items.length > DAY_TOP_LIMIT
          ? '<div style="display:flex;justify-content:center;padding:8px 0 4px;">' +
              '<button type="button" class="btn xs ghost" data-day-more="' + esc(day.day_key) + '">' +
                (isMoreOpen ? "收起多余条目" : ("展开其余 " + hiddenCount + " 条 ▾")) +
              "</button>" +
            "</div>"
          : "";
        return (
          '<section class="news-day-group' + (collapsed ? " is-collapsed" : "") + '" data-day-key="' + esc(day.day_key) + '">' +
            '<div class="news-day-header" role="button" tabindex="0" aria-expanded="' + String(!collapsed) + '" data-toggle-day="' + esc(day.day_key) + '" data-day-idx="' + idx + '" title="' + (collapsed ? "点击展开当天资讯" : "点击折叠当天资讯") + '">' +
              '<div class="news-day-left">' +
                '<span class="news-day-chevron" aria-hidden="true">▸</span>' +
                '<span class="news-day-label">' + esc(formatDayHeading(day.day_key)) + "</span>" +
                '<span class="card-meta">' + day.total + " 条</span>" +
                unreadBadge +
              "</div>" +
              markReadBtn +
            "</div>" +
            (collapsed
              ? ""
              : '<div class="news-list">' + visibleItems.map(renderIntelCard).join("") + "</div>" + moreBtnHtml) +
          "</section>"
        );
      })
      .join("");
  }

  function renderUndoBar() {
    if (!undoState) return "";
    return (
      '<div class="news-undo-bar" role="status">' +
        '<span>已删除「' + esc(undoState.title.slice(0, 36)) + (undoState.title.length > 36 ? "…" : "") + "」（后续刷新不再出现）</span>" +
        '<button type="button" id="btnUndoDeleteNews" class="btn xs primary">撤销</button>' +
      "</div>"
    );
  }

  function renderNewsHub() {
    const root = document.getElementById("newsHubRoot");
    if (!root) return;

    const tabCounts = feedData?.tab_counts || {};
    const fetchedTime = feedData?.fetched_at;
    const fetchedStr = fetchedTime
      ? new Date(fetchedTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";

    const tabsHtml = getVisibleTabs().map((t) => {
      const info = tabCounts[t.key] || { unread: 0, total: 0 };
      const num = t.key === "kept" ? info.total : info.unread;
      const isUnreadAmber = t.key !== "kept" && num > 0;
      const badgeHtml = num > 0
        ? ' <span class="news-seg-num' + (isUnreadAmber ? " unread" : "") + '">' + num + "</span>"
        : "";
      return (
        '<button type="button" class="news-seg-btn ' + (activeTab === t.key ? "active" : "") + '" data-news-sub="' + t.key + '">' +
          esc(t.label) + badgeHtml +
        "</button>"
      );
    }).join("");

    const sumInfo = feedData?.summarizer || null;
    const isEnglishTab = activeTab === "official" || activeTab === "github" || activeTab === "forum";
    let flashTopPill = "";
    if (sumInfo) {
      if (sumInfo.running || summarizingNow) {
        flashTopPill = '<span class="news-flash-pill running">翻译中…</span>';
      } else if ((sumInfo.pending_count > 0 || sumInfo.fallback_count > 0) && isEnglishTab) {
        const cnt = sumInfo.pending_count || sumInfo.fallback_count;
        flashTopPill = '<button type="button" id="btnQuickRunFlash" class="news-flash-pill ready" title="免费将剩余英文标题与摘要直译为中文（不消耗模型额度）">译文 (' + cnt + ")</button>";
      }
    }

    const currentDays = Array.isArray(feedData?.days) ? feedData.days : [];
    const anyDayOpen = currentDays.some((d, idx) => !isDayCollapsed(d.day_key, idx));
    const toggleAllDaysBtn = currentDays.length > 1
      ? '<button id="btnToggleAllNewsDays" type="button" class="btn xs" title="一键折叠或展开全部日期分组">' + (anyDayOpen ? "全部折叠" : "全部展开") + "</button>"
      : "";

    const canDigest = (activeTab === "hot" || activeTab === "official") && ((feedData?.days?.[0]?.items?.length || 0) > 0 || Boolean(feedData?.daily?.lead_title));
    const digestBtnHtml = canDigest
      ? '<button id="btnNewsDigestBrief" class="btn xs" type="button" title="按需把今日核心要点填入队列，让 Gemini 生成 3 分钟精华简报（不自动消耗额度）">✨ 提炼简报</button>'
      : "";

    const toolbarHtml =
      '<div class="news-top-bar">' +
        '<div class="news-seg-tabs" role="tablist" aria-label="每日资讯分类">' +
          tabsHtml +
        "</div>" +
        '<div class="news-top-right">' +
          digestBtnHtml +
          flashTopPill +
          buildSourceHealthBadge(feedData?.source_status) +
          (fetchedStr ? '<span class="card-meta">' + esc(fetchedStr) + "</span>" : "") +
          '<button id="btnNewsForceRefresh" class="btn xs primary" type="button"' + (loadingNews ? " disabled" : "") + ">" + (loadingNews ? "刷新中…" : "刷新") + "</button>" +
        "</div>" +
      "</div>" +
      renderSourceHealthDrawer(feedData?.source_status, sumInfo) +
      '<div class="toolbar news-search-bar">' +
        '<input id="newsSearchInput" class="grow" type="search" value="' + esc(searchQuery) + '" placeholder="筛选标题、出处、模型、语言（如 Gemini、OpenAI、Swift、MCP）…" />' +
        toggleAllDaysBtn +
        (activeTab !== "kept"
          ? '<button id="btnOnlyUnread" type="button" class="btn xs news-unread-toggle' + (onlyUnread ? " active" : "") + '" title="仅展示未读（黄色标记）讯息">' +
              '<span class="news-unread-dot"></span>仅看未读' +
            "</button>"
          : "") +
      "</div>" +
      renderSubFilters();

    let bodyHtml = "";
    if (!feedData) {
      bodyHtml = '<div class="empty">' + (loadingNews ? "正在同步 AIHOT 热点、大厂官网、GitHub 飙升项目与开发者论坛…" : "点击右上角「刷新」加载每日资讯") + "</div>";
    } else {
      if (activeTab === "hot") {
        bodyHtml += renderDailyBriefBanner(feedData.daily);
        bodyHtml += renderCompactResetStrip(feedData.resets || resetsData);
      }
      bodyHtml += renderDayTimeline(feedData.days);
    }

    root.innerHTML = toolbarHtml + '<div class="news-content">' + bodyHtml + "</div>" + renderUndoBar();

    // Index current items & days for O(1) delegated event lookup (no per-card listener loops)
    currentItemById = new Map();
    currentDaysList = currentDays;
    for (const day of feedData?.days || []) {
      for (const it of day.items || []) currentItemById.set(it.id, it);
    }

    bindDelegatedNewsRoot(root);

    const drawerExtraChk = document.getElementById("chkDrawerExtraSources");
    if (drawerExtraChk) {
      drawerExtraChk.onchange = async () => {
        const on = Boolean(drawerExtraChk.checked);
        extraSourcesEnabled = on;
        const settingsChk = document.getElementById("chkNewsExtraSources");
        if (settingsChk) settingsChk.checked = on;
        if (!on && (activeTab === "github" || activeTab === "forum")) {
          activeTab = "hot";
          subFilter = "all";
        }
        try {
          await api("/api/cooperation/settings", {
            method: "POST",
            body: JSON.stringify({ news_extra_sources_enabled: on }),
          });
          window.__NEWS_EXTRA_SOURCES_ENABLED__ = on;
          invalidateFeedViewCache();
          toast(on ? "✓ 已开启 GitHub 与开发者论坛标签" : "✓ 已隐藏 GitHub 与开发者论坛");
          await fetchFeed({ force: on, silent: true });
        } catch (err) {
          extraSourcesEnabled = !on;
          window.__NEWS_EXTRA_SOURCES_ENABLED__ = !on;
          if (settingsChk) settingsChk.checked = !on;
          renderNewsHub();
          toast("保存失败：" + (err?.message || err));
        }
      };
    }

    const searchInput = document.getElementById("newsSearchInput");
    if (searchInput) {
      searchInput.oninput = () => {
        searchQuery = searchInput.value || "";
        if (searchDebounce) clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => {
          const pos = searchInput.selectionStart;
          fetchFeed({ force: false, silent: true }).then(() => {
            const nextInput = document.getElementById("newsSearchInput");
            if (nextInput) {
              nextInput.focus();
              try { nextInput.setSelectionRange(pos, pos); } catch {}
            }
          });
        }, 180);
      };
    }

    const dailyCard = document.getElementById("newsDailyBriefCard");
    if (dailyCard) {
      dailyCard.addEventListener("toggle", () => {
        dailyBriefOpen = Boolean(dailyCard.open);
        const lbl = dailyCard.querySelector(".news-daily-toggle-label");
        if (lbl) lbl.textContent = dailyBriefOpen ? "收起" : "展开";
      });
    }
  }

  function bindDelegatedNewsRoot(root) {
    if (!root || root.dataset.newsDelegated === "1") return;
    root.dataset.newsDelegated = "1";
    root.addEventListener("click", async (e) => {
      const target = e.target;
      if (!target || typeof target.closest !== "function") return;

      const tabBtn = target.closest("[data-news-sub]");
      if (tabBtn) {
        const nextTab = tabBtn.dataset.newsSub || "hot";
        if (nextTab === activeTab) return;
        switchNewsViewInstant({ nextTab, nextSub: "all", nextLang: "all" });
        return;
      }

      const subBtn = target.closest("[data-sub-filter]");
      if (subBtn) {
        const nextSub = subBtn.dataset.subFilter || "all";
        if (nextSub === subFilter && langFilter === "all") return;
        switchNewsViewInstant({ nextSub, nextLang: "all" });
        return;
      }

      const langBtn = target.closest("[data-lang-filter]");
      if (langBtn) {
        const nextLang = langBtn.dataset.langFilter || "all";
        if (nextLang === langFilter) return;
        switchNewsViewInstant({ nextLang });
        return;
      }

      if (target.closest("#btnOnlyUnread")) {
        switchNewsViewInstant({ nextUnread: !onlyUnread });
        return;
      }

      if (target.closest("#btnToggleSourceDrawer")) {
        showSourceDrawer = !showSourceDrawer;
        renderNewsHub();
        return;
      }
      if (target.closest("#btnCloseSourceDrawer")) {
        showSourceDrawer = false;
        renderNewsHub();
        return;
      }
      if (target.closest("#btnNewsDigestBrief")) {
        fillQueueInput(buildDailyDigestPrompt(), "已打包今日精华填入队列（↵ 发送给 Gemini 生成 3 分钟简报）");
        return;
      }
      if (target.closest("#btnQuickRunFlash") || target.closest("#btnRunFlashSummarize")) {
        const hasFallbackOnly = !(feedData?.summarizer?.pending_count > 0) && (feedData?.summarizer?.fallback_count > 0);
        triggerManualSummarize(hasFallbackOnly);
        return;
      }
      if (target.closest("#btnNewsForceRefresh")) {
        refreshNewsTab(true);
        return;
      }
      if (target.closest("#btnToggleAllNewsDays")) {
        toggleAllDayFolds(currentDaysList);
        return;
      }
      if (target.closest("#btnUndoDeleteNews")) {
        undoLastDelete();
        return;
      }

      const moreBtn = target.closest("[data-day-more]");
      if (moreBtn) {
        const dk = moreBtn.dataset.dayMore || "";
        if (!dk) return;
        expandedDayMore[dk] = !expandedDayMore[dk];
        renderNewsHub();
        return;
      }

      const markDayBtn = target.closest("[data-mark-day]");
      if (markDayBtn) {
        e.stopPropagation();
        markDayAllRead(markDayBtn.dataset.markDay || "");
        return;
      }

      const dayHdr = target.closest("[data-toggle-day]");
      if (dayHdr && !target.closest("button, a, input")) {
        toggleDayFold(dayHdr.dataset.toggleDay || "", Number(dayHdr.dataset.dayIdx || 0));
        return;
      }

      const askBtn = target.closest("[data-intel-ask]");
      if (askBtn) {
        const id = Number(askBtn.dataset.intelAsk || 0);
        const item = currentItemById.get(id);
        askGeminiByIntelId(id, item ? {
          title: item.title,
          source: item.source_label,
          summary: item.summary,
          url: item.url,
        } : null);
        return;
      }

      const askRawBtn = target.closest("[data-news-ask-raw]");
      if (askRawBtn) {
        try {
          const payload = JSON.parse(decodeURIComponent(askRawBtn.dataset.newsAskRaw || ""));
          askGeminiAboutItem(payload);
        } catch {}
        return;
      }

      const keepBtn = target.closest("[data-intel-keep]");
      if (keepBtn) {
        const id = Number(keepBtn.dataset.intelKeep || 0);
        const item = currentItemById.get(id);
        if (!item) return;
        const nextState = item.user_state === "kept" ? "read" : "kept";
        mutateItemState(item, nextState);
        return;
      }

      const delBtn = target.closest("[data-intel-del]");
      if (delBtn) {
        const id = Number(delBtn.dataset.intelDel || 0);
        const item = currentItemById.get(id);
        if (!item) return;
        mutateItemState(item, "deleted");
        return;
      }

      const cloneBtn = target.closest("[data-copy-clone]");
      if (cloneBtn) {
        const repoUrl = cloneBtn.dataset.copyClone || "";
        const cmd = "git clone --depth 1 " + repoUrl;
        if (typeof copyText === "function") {
          await copyText(cmd);
        } else if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(cmd);
        }
        toast("已复制只读克隆命令：" + cmd);
        return;
      }

      const markReadEl = target.closest("[data-mark-read]");
      if (markReadEl) {
        const id = Number(markReadEl.dataset.markRead || 0);
        const item = currentItemById.get(id);
        if (item && item.user_state === "unread") {
          mutateItemState(item, "read", { silent: true });
        }
      }
    });

    root.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const dayHdr = e.target?.closest?.("[data-toggle-day]");
      if (dayHdr && !e.target.closest("button, a, input")) {
        e.preventDefault();
        toggleDayFold(dayHdr.dataset.toggleDay || "", Number(dayHdr.dataset.dayIdx || 0));
      }
    });
  }

  function renderQuotaResetSlot() {
    updateTopTabDot();
    const slot = document.getElementById("quotaResetAlertSlot");
    if (slot) slot.innerHTML = "";
  }

  // P2-1 分层: nothing is fetched until the 热点 tab is first opened
  // (or news is re-enabled and the tab opened). The quota-tab reset
  // banner piggybacks on that activation instead of fetching at boot.
  let newsActivated = false;
  let newsEnabled = true;

  async function refreshQuotaResetBanner(force = false) {
    if (!newsEnabled || !newsActivated) return;
    try {
      const data = await api("/api/cooperation/news/resets" + (force ? "?force=1" : ""));
      resetsData = data;
      renderQuotaResetSlot();
    } catch {
      // non-fatal
    }
  }

  async function fetchFeed({ force = false, silent = false } = {}) {
    if (!newsEnabled) return;
    if (loadingNews && force) return;
    if (force) invalidateFeedViewCache();
    const mySeq = ++newsFetchSeq;
    const requestedTab = activeTab;
    const requestedKey = feedCacheKey(requestedTab, subFilter, langFilter, onlyUnread, searchQuery);
    loadingNews = true;
    if (!silent) renderNewsHub();
    try {
      const params = new URLSearchParams();
      params.set("tab", requestedTab);
      if (onlyUnread) params.set("onlyUnread", "1");
      if (subFilter && subFilter !== "all") params.set("subGroup", subFilter);
      if (langFilter && langFilter !== "all") params.set("language", langFilter);
      if (searchQuery.trim()) params.set("q", searchQuery.trim());
      if (force) params.set("force", "1");

      const data = await api("/api/cooperation/news/feed?" + params.toString());
      if (mySeq !== newsFetchSeq) return; // drop stale out-of-order response
      if (typeof data?.extra_sources_enabled === "boolean") {
        extraSourcesEnabled = data.extra_sources_enabled;
        window.__NEWS_EXTRA_SOURCES_ENABLED__ = extraSourcesEnabled;
        if (!extraSourcesEnabled && (requestedTab === "github" || requestedTab === "forum")) {
          activeTab = "hot";
          subFilter = "all";
          loadingNews = false;
          await fetchFeed({ force: false, silent: true });
          return;
        }
      }
      feedData = data;
      feedViewCache.set(requestedKey, { data, at: Date.now() });
      if (data?.resets) {
        resetsData = data.resets;
        renderQuotaResetSlot();
      } else {
        updateTopTabDot();
      }
      if (force) toast(extraSourcesEnabled ? "已刷新今日精华、大厂动态、GitHub 与论坛" : "已刷新今日精华与大厂动态");
    } catch (err) {
      if (mySeq !== newsFetchSeq) return;
      if (!silent) toast("刷新资讯失败：" + (err?.message || "网络异常"));
    } finally {
      if (mySeq === newsFetchSeq) {
        loadingNews = false;
        renderNewsHub();
      }
    }
  }

  async function triggerManualSummarize(includeFallback = false) {
    if (summarizingNow) return;
    summarizingNow = true;
    renderNewsHub();
    try {
      const targetTab = (activeTab === "official" || activeTab === "github" || activeTab === "forum") ? activeTab : "";
      const res = await api("/api/cooperation/news/summarize", {
        method: "POST",
        body: JSON.stringify({ tab: targetTab, limit: 48, includeFallback: Boolean(includeFallback) }),
      });
      if (res?.reason === "daily_limit_reached") {
        toast("今日免费直译次数已达上限");
      } else if (res?.summarized > 0) {
        toast("已完成 " + res.summarized + " 条英文资讯中文直译");
      } else if (res?.error) {
        toast("翻译异常：" + res.error);
      } else {
        toast("当前分类已全部完成中文翻译");
      }
      await fetchFeed({ force: false, silent: true });
    } catch (err) {
      toast("翻译请求失败：" + (err?.message || "网络异常"));
    } finally {
      summarizingNow = false;
      renderNewsHub();
    }
  }

  async function refreshNewsTab(force = false) {
    if (!newsEnabled) return;
    newsActivated = true;
    if (!force && feedData) {
      renderNewsHub();
      return;
    }
    await fetchFeed({ force, silent: false });
  }

  // Listen to SSE news_updated events to keep unread badges & list synced across windows
  let sseRefreshTimer = null;
  const prevSse = window.__onCooperationSseEvent;
  window.__onCooperationSseEvent = (evtName, payload) => {
    try {
      prevSse?.(evtName, payload);
    } catch {}
    if (evtName === "news_updated") {
      if (feedData && payload?.tab_counts) {
        feedData.tab_counts = payload.tab_counts;
      }
      if (feedData && typeof payload?.total_unread === "number") {
        feedData.total_unread = payload.total_unread;
      }
      updateTopTabDot();
      const newsView = document.getElementById("view-news");
      if (newsView && newsView.classList.contains("active")) {
        clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(() => {
          sseRefreshTimer = null;
          fetchFeed({ force: false, silent: true });
        }, 220);
      }
    }
  };

  window.__COOPERATION_NEWS__ = {
    refreshNewsTab,
    refreshQuotaResetBanner,
    renderQuotaResetSlot,
    askGeminiAboutItem,
    isNewsActivated: () => newsActivated,
    setNewsEnabled: (enabled) => {
      newsEnabled = Boolean(enabled);
      if (!newsEnabled) newsActivated = false;
    },
    setExtraSourcesEnabled: (enabled) => {
      extraSourcesEnabled = Boolean(enabled);
      if (!extraSourcesEnabled && (activeTab === "github" || activeTab === "forum")) {
        activeTab = "hot";
        subFilter = "all";
      }
      if (newsActivated) {
        fetchFeed({ force: false, silent: true });
      }
    },
  };
  // No boot-time fetch: first 热点 tab open activates news loading.
})();
