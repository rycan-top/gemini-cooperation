// Cooperation Panel client script part: multi-provider quota panel (Magpie-aligned).
// Concatenated verbatim inside a single <script> by web_html.js; order matters (after core).
export const CLIENT_SCRIPT_PART = `
  // ===== MULTI-PROVIDER QUOTA PANEL (MAGPIE-ALIGNED CARDS, TABLE, PACE, TREND & DRAWER) =====
  let provCfg = null, provDrawerOpen = false, provDrawerClosing = false, provScanLoading = false;
  let provDiscovery = null;
  let provDiscoverySelected = new Set();
  let provAutoOpenedDiscoveryOnce = false;
  let provDrawerScrollToDiscovery = false;
  let provAddModalOpen = false;
  let provAddModalStep = 1; // 1 = choose preset, 2 = paste key or subscription account
  let provAddModalAuthMode = "api_key"; // "api_key" | "account"
  let provAddModalQuery = "";
  let provAddModalPreset = null;
  let provAddModalSubmitting = false;
  let provEditModalPid = "";
  let provImportableItems = null;
  let provImportSelected = new Set();
  let provDiscExpandedSet = new Set();
  let provNewAdapterVal = "manual";
  let provMuseAutoSynced = false;
  let provAutoRefreshing = false;
  let provManualRefreshing = false;
  const provRefreshingPids = new Set();
  let provLastRefreshAt = 0;
  let provViewMode = localStorage.getItem("gc_prov_view_mode") || "cards"; // "cards" | "table"
  let provCardStyle = localStorage.getItem("gc_prov_card_style") || "rings"; // "rings" (collapsed rings) | "bars" (expanded bars)
  let provTrendRange = localStorage.getItem("gc_prov_trend_range") || "cycle"; // "cycle" | "7d" | "30d"
  let provMaskAccounts = localStorage.getItem("gc_prov_mask_acct") === "1";
  let provOrderList = (() => { try { const a = JSON.parse(localStorage.getItem("gc_prov_order_v1") || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } })();
  let provDragId = "";
  function provSaveOrder(ids) {
    provOrderList = ids;
    try { localStorage.setItem("gc_prov_order_v1", JSON.stringify(ids)); } catch {}
  }
  function provSortItems(items) {
    if (!provOrderList.length) return items;
    const rank = new Map(provOrderList.map((id, i) => [id, i]));
    return items.slice().sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id) : 9999;
      const rb = rank.has(b.id) ? rank.get(b.id) : 9999;
      return ra - rb;
    });
  }
  const PROV_ICO_SWITCH_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.5h10M10.5 3 13 5.5 10.5 8M13 10.5H3M5.5 8 3 10.5 5.5 13"/></svg>';
  const PROV_ICO_ADD_SVG = '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';
  const PROV_ICO_EYE_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z"/><circle cx="8" cy="8" r="1.8"/></svg>';
  const PROV_ICO_EYE_OFF_SVG = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 2l12 12M6.7 6.7a1.8 1.8 0 0 0 2.6 2.6M4.3 4.3C2.6 5.4 1.5 8 1.5 8s2.4 4 6.5 4c1.3 0 2.5-.4 3.5-1M10.1 4.4A6.7 6.7 0 0 1 14.5 8s-.9 1.6-2.4 2.7"/></svg>';
  function provKeyInputHtml(pid, placeholder) {
    return '<div class="prov-key-input-wrap">' +
      '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="' + esc(placeholder) + '" autocomplete="off" spellcheck="false">' +
      '<button type="button" class="prov-key-eye-btn" data-prov-toggle-key-vis="' + esc(pid) + '" title="显示 / 隐藏 Key" aria-label="显示 / 隐藏 Key">' + PROV_ICO_EYE_SVG + '</button>' +
    '</div>';
  }
  let provOpenMenuPid = "";
  let provOpenAcctPopPid = "";
  const PROV_AUTO_REFRESH_MS = 60000;
  const provSnapCache = Object.create(null);
  const provHistCache = Object.create(null);
  const provAddAcctOpenSet = new Set();
  const provKeyEditOpenSet = new Set();
  const provCalOpenSet = new Set();
  const provExpandedOverrides = new Map(); // pid -> boolean (overrides global provCardStyle)
  const provMuseWaiters = new Map();

  window.__onNativeMuseQuotaResult = (reqId, payload) => {
    const fn = provMuseWaiters.get(reqId);
    if (fn) { provMuseWaiters.delete(reqId); fn(payload); }
  };
  function callNativeSyncMuseQuota(accountId = "", silentOnly = false) {
    const handler = window.webkit?.messageHandlers?.syncMuseAppQuota;
    if (!handler) return Promise.resolve({ ok: false, no_bridge: true });
    const reqId = "muse_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { provMuseWaiters.delete(reqId); resolve({ ok: false, hint: "读取 Muse.app 用量超时" }); }, 6000);
      provMuseWaiters.set(reqId, (res) => { clearTimeout(timer); resolve(res || { ok: false }); });
      handler.postMessage({ reqId, accountId, silentOnly });
    });
  }

  const provRoot = () => document.getElementById("providersRoot");
  function provExternalProviders() {
    if (!provCfg || !Array.isArray(provCfg.providers)) return [];
    return provCfg.providers.filter(p => p.id !== "gemini");
  }
  function provCacheKey(p, acct) {
    return p && acct ? (p.id + ":" + acct.id) : "";
  }
  function provMaskHtml(s) {
    const str = String(s || "").trim();
    if (!str) return "";
    return '<span class="acct-maskable">' + esc(str) + '</span>';
  }
  function provSyncMaskClass() {
    document.documentElement.classList.toggle("gc-mask-accounts", Boolean(provMaskAccounts));
  }
  provSyncMaskClass();
  function provIsCardExpanded(pid) {
    if (provExpandedOverrides.has(pid)) return provExpandedOverrides.get(pid);
    return provCardStyle === "bars";
  }
  function provShortWinLabel(lbl) {
    const s = String(lbl || "").trim();
    if (/claude/i.test(s) && /5\s*(h|小时)/i.test(s)) return "Claude 5h";
    if (/claude/i.test(s) && (/7\s*(d|天)/i.test(s) || /周/.test(s))) return "Claude 7d";
    if (/gemini/i.test(s) && /5\s*(h|小时)/i.test(s)) return "Gem 5h";
    if (/gemini/i.test(s) && (/7\s*(d|天)/i.test(s) || /周/.test(s))) return "Gem 7d";
    if (/5\s*(h|小时)/i.test(s) || /当前/.test(s)) return "5h";
    if (/7\s*(d|天)/i.test(s) || /周/.test(s)) return "7d";
    if (/月|month/i.test(s)) return "本月";
    return s.slice(0, 6);
  }
  function provRingColor(remPct, accent = "purple") {
    if (remPct <= 10) return "var(--q-danger,#dc2626)";
    if (remPct <= 30) return "var(--q-warn,#d97706)";
    if (accent === "ok" || accent === "blue") return "var(--q-ok,#2563eb)";
    if (accent === "green") return "var(--q-green,#16a34a)";
    return "var(--q-purple,#7c3aed)";
  }
  function provRenderRingSvg(pctVal, remPct, shortLabel, accent = "purple") {
    const safe = Math.max(0, Math.min(100, Number(pctVal) || 0));
    const r = 18;
    const c = 2 * Math.PI * r;
    const dash = ((safe / 100) * c).toFixed(1);
    const col = provRingColor(remPct, accent);
    const disp = Math.round(safe) + "%";
    return '<div class="prov-ring-item">' +
      '<svg class="prov-ring-svg" viewBox="0 0 44 44" aria-hidden="true">' +
        '<circle cx="22" cy="22" r="' + r + '" fill="none" class="prov-ring-track" stroke-width="4"/>' +
        '<circle cx="22" cy="22" r="' + r + '" fill="none" stroke="' + col + '" stroke-width="4" stroke-linecap="round" stroke-dasharray="' + dash + ' ' + c.toFixed(1) + '" transform="rotate(-90 22 22)"/>' +
        '<text x="22" y="25.5" text-anchor="middle" class="prov-ring-txt">' + esc(disp) + '</text>' +
      '</svg>' +
      '<span class="prov-ring-lbl">' + esc(shortLabel) + '</span>' +
    '</div>';
  }
  function provBuildBuiltinCards() {
    const d = typeof latestQuotaData !== "undefined" ? latestQuotaData : null;
    if (!d) return [];
    const cards = [];
    const agyAcct = d.agy_account || d.account || {};
    const gemAcct = d.gemini_app_account || d.account || {};
    const accountsSummary = Array.isArray(d.accounts_summary) ? d.accounts_summary : [];
    const agyAccounts = accountsSummary.map((a) => ({ ...a, is_active: a.id === agyAcct.id }));
    const gemAccounts = accountsSummary.map((a) => ({ ...a, is_active: a.id === gemAcct.id }));
    const fetchedIso = d.fetched_at || agyAcct.snapshot_at || "";
    const fetchedMs = fetchedIso ? Date.parse(fetchedIso) : NaN;
    const ageSec = Number.isFinite(fetchedMs) ? Math.max(0, Math.floor((Date.now() - fetchedMs) / 1000)) : null;
    const isStale = ageSec !== null && ageSec >= 180;
    const agyPools = Array.isArray(d.agy_pools) && d.agy_pools.length
      ? d.agy_pools
      : (Array.isArray(d.pools) ? d.pools.filter((p) => p.pool === "agy_gemini_weekly" || p.pool === "agy_claude_5h") : []);
    if (agyPools.length || agyAcct.id) {
      const mergedWins = [];
      const mergedFamilies = [];
      for (const pool of agyPools) {
        const isClaude = /claude|oss/i.test(String(pool.pool || ""));
        const prefix = isClaude ? "Claude " : "Gemini ";
        for (const [idx, w] of (Array.isArray(pool.windows) ? pool.windows : []).entries()) {
          const rem = Math.max(0, Math.min(100, Number(w.pct) || 0));
          const baseLbl = String(w.label || w.kind || "周期")
            .replace(/滚动额度/g, "")
            .replace(/1周/g, "7d")
            .trim();
          mergedWins.push({
            label: prefix + baseLbl,
            usedPercent: Math.round((100 - rem) * 10) / 10,
            resetLabel: String(w.reset || ""),
            accent: isClaude ? "purple" : (idx === 0 ? "ok" : "green"),
          });
        }
        if (Array.isArray(pool.families)) {
          for (const f of pool.families) {
            if (!mergedFamilies.includes(f)) mergedFamilies.push(f);
          }
        }
      }
      cards.push({
        id: "builtin_antigravity",
        switchScope: "antigravity",
        name: "Antigravity 额度",
        plan: agyAcct.is_live ? "官方直连" : "账号快照",
        sourceLabel: "Antigravity IDE / CLI（含内置 Claude）",
        updatedAt: d.fetched_at || "",
        windows: mergedWins,
        families: mergedFamilies,
        emptyNote: !mergedWins.length && !agyAcct.is_live
          ? "该账号暂无 Antigravity 额度快照，点击上方 ⇄ 可切回当前登录账号"
          : "",
        account: agyAcct,
        accounts: agyAccounts,
        isStale,
      });
    }
    const gem = d.gemini_app;
    if (gem) {
      const wins = [];
      if (gem.current_used_pct !== null && gem.current_used_pct !== undefined) {
        wins.push({
          label: "5 小时窗口",
          usedPercent: Math.max(0, Math.min(100, Number(gem.current_used_pct) || 0)),
          resetLabel: gem.current_reset || "",
          accent: "ok",
        });
      }
      if (gem.weekly_used_pct !== null && gem.weekly_used_pct !== undefined) {
        wins.push({
          label: "周限额",
          usedPercent: Math.max(0, Math.min(100, Number(gem.weekly_used_pct) || 0)),
          resetLabel: gem.weekly_reset || "",
          accent: "purple",
        });
      }
      cards.push({
        id: "builtin_gemini_app",
        switchScope: "gemini_app",
        name: "Gemini App",
        plan: gemAcct.tier || "官方双周期",
        brand: { ch: "G", bg: "#1a73e8" },
        sourceLabel: gem.silent_channel?.label || "Gemini.app 同步",
        updatedAt: gem.synced_at || d.fetched_at || "",
        windows: wins,
        credits: gem.ai_credits_remaining,
        turns: { today: gem.turns_today || 0, h5: gem.turns_5h || 0, d7: gem.turns_7d || 0, d30: gem.turns_30d || 0 },
        account: gemAcct,
        accounts: gemAccounts,
        isStale,
      });
    }
    return cards;
  }
  function provRecordBuiltinHistory(card) {
    if (!card || !card.id || !Array.isArray(card.windows) || !card.windows.length) return;
    const key = card.id;
    const now = Date.now();
    const list = Array.isArray(provHistCache[key]) ? provHistCache[key] : [];
    const point = {
      ts: now,
      windows: card.windows.map(w => {
        const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
        return { label: String(w.label || ""), rem: Math.max(0, Math.round((100 - used) * 10) / 10), used };
      }),
    };
    const last = list[list.length - 1];
    const unchanged = last
      && (now - Number(last.ts || 0)) < 2 * 60 * 1000
      && JSON.stringify(last.windows || []) === JSON.stringify(point.windows);
    if (unchanged) return;
    const cutoff = now - 35 * 86400000;
    const next = list.filter(p => Number(p?.ts || 0) >= cutoff);
    next.push(point);
    provHistCache[key] = next.slice(-200);
    provSaveLocalCache();
  }
  function provRenderBuiltinCardHtml(item) {
    provRecordBuiltinHistory(item);
    const expanded = provIsCardExpanded(item.id);
    const wins = item.windows || [];
    const hist = provHistCache[item.id] || [];
    const resetSummary = wins.map(w => provCountdownText(w.resetAt, w.resetLabel)).filter(Boolean).slice(0, 2).join(" · ");

    if (!expanded) {
      const ringsHtml = wins.length
        ? '<div class="prov-rings-row">' + wins.map(w => {
            const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
            const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
            return provRenderRingSvg(rem, rem, provShortWinLabel(w.label), w.accent || "ok");
          }).join("") + '</div>'
        : '<span class="card-meta">同步中…</span>';
      return '<div class="prov-card is-ring-mode" draggable="true" data-prov-drag="' + esc(item.id) + '" data-prov-card="' + esc(item.id) + '" data-prov-toggle-card="' + esc(item.id) + '" title="点击展开进度条与走势 · 拖拽可调整顺序">' +
        '<div class="prov-ring-card-body">' +
          '<div class="prov-ring-left">' +
            '<div class="prov-card-head" style="gap:7px;">' +
              provBrandIconHtml(item.id, item.name) +
              '<span class="prov-card-name">' + esc(item.name) + '</span>' +
              (item.plan ? '<span class="prov-plan-pill">' + esc(item.plan) + '</span>' : '') +
            '</div>' +
            '<div class="prov-ring-sub">' + esc(resetSummary || item.sourceLabel) + '</div>' +
          '</div>' +
          ringsHtml +
        '</div>' +
      '</div>';
    }

    const winsHtml = wins.length
      ? '<div class="prov-wins-grid' + (wins.length === 1 ? ' is-single' : '') + '">' +
          wins.map(w => {
            const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
            const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
            const col = provRingColor(rem, w.accent || "ok");
            const cdText = provCountdownText(w.resetAt, w.resetLabel);
            const pace = provComputePace(w);
            const tickHtml = pace ? ('<span class="prov-pace-tick" style="left:' + pace.idealRemPct + '%;" title="均匀基准剩余 ' + pace.idealRemPct + '%"></span>') : '';
            const paceSpan = pace
              ? (' · <span class="prov-pace ' + (pace.paceDelta >= 0 ? 'is-good' : 'is-warn') + '">' + (pace.paceDelta >= 0 ? ('比均匀省 +' + pace.paceDelta + '%') : ('超前消耗 ' + Math.abs(pace.paceDelta) + '%')) + '</span>')
              : '';
            return '<div class="prov-win-item">' +
              '<div class="prov-win-row">' +
                '<span class="prov-win-lbl">' + esc(w.label) + '</span>' +
                '<strong class="prov-win-val" style="color:' + col + ';">剩余 ' + rem + '%</strong>' +
              '</div>' +
              '<div class="prov-bar-track">' +
                '<div class="prov-bar-fill" style="width:' + rem + '%;background:' + col + ';"></div>' +
                tickHtml +
              '</div>' +
              ((cdText || paceSpan) ? '<div class="prov-win-sub">' + esc(cdText) + paceSpan + '</div>' : '') +
            '</div>';
          }).join("") +
        '</div>'
      : '<div class="card-meta">' + esc(item.emptyNote || "正在等待后台自动同步官方双周期百分比…") + '</div>';

    const trendHtml = wins.length ? provRenderWindowsTrendHtml(hist, wins) : "";
    const extraHtml = item.turns
      ? '<div class="prov-mini-stats">今日 ' + item.turns.today + ' · 5h ' + item.turns.h5 + ' · 7天 ' + item.turns.d7 + ' · 30天 ' + item.turns.d30 + (item.credits != null ? (' · AI 点数 ' + esc(item.credits)) : '') + '</div>'
      : (item.families?.length ? '<div class="prov-mini-stats">包含模型：' + esc(item.families.slice(0, 4).join(" · ")) + (item.families.length > 4 ? (' 等 ' + item.families.length + ' 个') : '') + '</div>' : '');

    const acct = item.account || {};
    const acctList = Array.isArray(item.accounts) && item.accounts.length
      ? item.accounts
      : (acct.id || acct.email || acct.label
        ? [{ id: acct.id || "default", display_name: acct.label || acct.email || "当前账号", tier: acct.tier || "", is_live: Boolean(acct.is_live), is_active: true }]
        : []);
    const statusPillHtml = item.isStale
      ? '<span class="prov-auth-pill is-warn" title="超过 3 分钟未同步，快照可能已过期"><span class="ink-dot warn"></span>可能已过期</span>'
      : (acct.is_live
        ? '<span class="prov-auth-pill is-ok"><span class="ink-dot ok"></span>当前登录</span>'
        : '<span class="prov-auth-pill"><span class="ink-dot"></span>历史快照</span>');
    const activeBuiltinAcct = acctList.find((a) => a.is_active || (acct.id && a.id === acct.id)) || acctList[0] || null;
    const otherBuiltinAccts = activeBuiltinAcct ? acctList.filter((a) => a.id !== activeBuiltinAcct.id) : [];
    const activeTierShort = activeBuiltinAcct ? String(activeBuiltinAcct.tier || "").replace(/^Google AI\\s+/i, "").trim() : "";
    const activeDotCls = activeBuiltinAcct?.is_live ? "ink-dot ok" : "ink-dot";
    const acctPopOpen = provOpenAcctPopPid === item.id;
    const acctStripHtml = '<div class="prov-acct-strip">' +
      (activeBuiltinAcct
        ? '<span class="prov-acct-pill is-active" style="cursor:default;"><span class="' + activeDotCls + '"></span>' + provMaskHtml(activeBuiltinAcct.display_name || activeBuiltinAcct.email || activeBuiltinAcct.id) + (activeTierShort ? (' · ' + esc(activeTierShort)) : '') + '</span>'
        : '') +
      (otherBuiltinAccts.length > 0
        ? '<div class="prov-acct-pop-wrap">' +
            '<button type="button" class="prov-acct-ico-btn' + (acctPopOpen ? ' is-open' : '') + '" data-prov-acct-pop-btn="' + esc(item.id) + '" title="切换账号" aria-label="切换账号">' + PROV_ICO_SWITCH_SVG + '</button>' +
            '<div class="prov-acct-pop' + (acctPopOpen ? ' is-open' : '') + '">' +
              otherBuiltinAccts.map((a) => {
                const tShort = String(a.tier || "").replace(/^Google AI\\s+/i, "").trim();
                return '<button type="button" class="prov-acct-pop-item" data-builtin-switch-acct="' + esc(a.id) + '" data-builtin-switch-scope="' + esc(item.switchScope || "") + '">' +
                  '<span class="' + (a.is_live ? 'ink-dot ok' : 'ink-dot') + '"></span>' +
                  '<span class="prov-acct-pop-name">' + provMaskHtml(a.display_name || a.email || a.id) + '</span>' +
                  (tShort ? '<span class="card-meta">' + esc(tShort) + '</span>' : '') +
                '</button>';
              }).join("") +
              '<div class="prov-acct-pop-sep"></div>' +
              '<button type="button" class="prov-acct-pop-item is-add" data-builtin-manage-acct="1">+ 添加账号</button>' +
            '</div>' +
          '</div>'
        : '<button type="button" class="prov-acct-ico-btn" data-builtin-manage-acct="1" title="添加账号" aria-label="添加账号">' + PROV_ICO_ADD_SVG + '</button>') +
    '</div>';

    return '<div class="prov-card" draggable="true" data-prov-drag="' + esc(item.id) + '" data-prov-card="' + esc(item.id) + '">' +
      '<div class="prov-card-head">' +
        provBrandIconHtml(item.id, item.name) +
        '<span class="prov-card-name">' + esc(item.name) + '</span>' +
        (item.plan ? '<span class="prov-plan-pill">' + esc(item.plan) + '</span>' : '') +
        statusPillHtml +
        '<span class="prov-head-spacer"></span>' +
        '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-collapse="' + esc(item.id) + '" title="折叠为环形图">⌃</button>' +
        '<div class="prov-menu-wrap">' +
          '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-menu-btn="' + esc(item.id) + '" title="更多操作">⋯</button>' +
          '<div class="prov-menu-pop' + (provOpenMenuPid === item.id ? ' is-open' : '') + '">' +
            '<button type="button" class="prov-menu-item" data-builtin-manage-acct="1">编辑</button>' +
            '<button type="button" class="prov-menu-item" data-prov-refresh-all="1">刷新</button>' +
          '</div>' +
        '</div>' +
      '</div>' +
      acctStripHtml +
      winsHtml +
      trendHtml +
      extraHtml +
      '<div class="prov-card-foot">' +
        '<span class="prov-foot-src">' + esc(item.sourceLabel) + '</span>' +
        '<span class="prov-foot-time">' + (item.updatedAt ? ('更新 ' + esc(provFormatLocalHm(item.updatedAt))) : '') + '</span>' +
      '</div>' +
    '</div>';
  }

  const PROV_BRAND_ICON_FILES = {
    builtin_antigravity: "antigravity-color.svg",
    builtin_agy_gemini_weekly: "antigravity-color.svg",
    builtin_agy_claude_5h: "claude-color.svg",
    builtin_gemini_app: "gemini-color.svg",
    gemini: "gemini-color.svg",
    deepseek: "deepseek-color.svg",
    openai: "codex-color.svg",
    codex: "codex-color.svg",
    anthropic: "claude-color.svg",
    claude: "claude-color.svg",
    opencode: "opencode.svg",
    "command-code": "command-code.svg",
    "github-copilot": "copilot.svg",
    copilot: "copilot.svg",
    moonshot: "kimi.svg",
    "kimi-code": "kimi.svg",
    zhipu: "zhipu-color.svg",
    zai: "zai.svg",
    minimax: "minimax-color.svg",
    qwen: "qwen-color.svg",
    "bailian-plan": "bailian-plan.svg",
    openrouter: "openrouter.svg",
    xai: "xai.svg",
    cursor: "cursor.svg",
    muse: "muse.png",
    windsurf: "windsurf.svg",
    trae: "trae.svg",
    kiro: "kiro-color.svg",
    workbuddy: "workbuddy-color.svg",
    siliconflow: "siliconcloud-color.svg",
    cline: "cline.svg",
  };
  function provFallbackToneIdx(seed) {
    const s = String(seed || "");
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
    return h % 6;
  }
  function provBrandIconHtml(id, name, sizeCls = "") {
    const file = PROV_BRAND_ICON_FILES[id] || "";
    if (file) {
      return '<span class="prov-brand-svg' + (sizeCls ? " " + sizeCls : "") + '"><img src="/cooperation/hud/assets/icons/' + esc(file) + '" alt="" loading="lazy" /></span>';
    }
    const raw = String(name || id || "•").trim();
    const ch = (raw.replace(/^[^A-Za-z0-9\u4e00-\u9fff]+/, "").slice(0, 1) || raw.slice(0, 1) || "•").toUpperCase();
    const tone = provFallbackToneIdx(id || name);
    return '<span class="prov-brand-svg is-fallback' + (sizeCls ? " " + sizeCls : "") + '" data-tone="' + tone + '" aria-hidden="true">' + esc(ch) + '</span>';
  }
  window.__gcProvBrandIconHtml = provBrandIconHtml;
  function provCountdown(resetAt) {
    const t = Date.parse(resetAt); if (!t) return "";
    const ms = t - Date.now(); if (ms <= 0) return "已到重置";
    const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), m = Math.floor(ms % 36e5 / 6e4);
    if (d > 0) return d + "天" + (h ? " " + h + "小时" : "") + "后重置";
    if (h > 0) return h + "h" + (m ? " " + m + "m" : "") + " 后重置";
    return Math.max(1, m) + "m 后重置";
  }
  function provParseResetLabelToMs(label) {
    const raw = String(label || "").trim();
    if (!raw) return NaN;
    const now = new Date();
    // 1) "HH:MM" (e.g. "22:58")
    const hm = raw.match(/^(\\d{1,2}):(\\d{2})$/);
    if (hm) {
      const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Number(hm[1]), Number(hm[2]), 0, 0);
      if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
      return target.getTime();
    }
    // 2) "Dec 30 at 18:58" or "Dec 30, 18:58"
    const enMon = raw.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+(\\d{1,2})(?:\\s*(?:at|,)\\s*(\\d{1,2}):(\\d{2}))?/i);
    if (enMon) {
      const months = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
      const mon = months[enMon[1].slice(0, 3).toLowerCase()];
      const day = Number(enMon[2]);
      const hh = enMon[3] !== undefined ? Number(enMon[3]) : 23;
      const mi = enMon[4] !== undefined ? Number(enMon[4]) : 59;
      let yr = now.getFullYear();
      let target = new Date(yr, mon, day, hh, mi, 0, 0);
      if (target.getTime() < now.getTime() - 12 * 3600 * 1000) {
        target = new Date(yr + 1, mon, day, hh, mi, 0, 0);
      }
      return target.getTime();
    }
    // 3) "12月30日" / "周限额重置时间：12月30日" (optional HH:MM)
    const zhDate = raw.match(/(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*日(?:\\s*(\\d{1,2}):(\\d{2}))?/);
    if (zhDate) {
      const mon = Number(zhDate[1]) - 1;
      const day = Number(zhDate[2]);
      const hh = zhDate[3] !== undefined ? Number(zhDate[3]) : 23;
      const mi = zhDate[4] !== undefined ? Number(zhDate[4]) : 59;
      let yr = now.getFullYear();
      let target = new Date(yr, mon, day, hh, mi, 0, 0);
      if (target.getTime() < now.getTime() - 12 * 3600 * 1000) {
        target = new Date(yr + 1, mon, day, hh, mi, 0, 0);
      }
      return target.getTime();
    }
    // 4) Direct ISO / date string
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  function provCountdownText(resetAt, resetLabel) {
    const raw = String(resetLabel || "").trim();
    // Already a countdown string like "4h 4m 后重置" or "5天 1小时后重置"
    if (raw && /后重置|后$/.test(raw)) return raw;
    if (resetAt) {
      const cd = provCountdown(resetAt);
      if (cd) return cd;
    }
    const ts = provParseResetLabelToMs(raw);
    if (Number.isFinite(ts)) {
      return provCountdown(new Date(ts).toISOString());
    }
    return raw;
  }
  function provParseCountdownMs(label) {
    const raw = String(label || "").trim();
    if (!raw) return NaN;
    let total = 0, hit = false;
    const dM = raw.match(/(\\d+)\\s*(?:天|d\\b)/i);
    if (dM) { total += Number(dM[1]) * 86400000; hit = true; }
    const hM = raw.match(/(\\d+)\\s*(?:小时|h\\b)/i);
    if (hM) { total += Number(hM[1]) * 3600000; hit = true; }
    const mM = raw.match(/(\\d+)\\s*(?:分钟|分|m\\b)/i);
    if (mM) { total += Number(mM[1]) * 60000; hit = true; }
    return hit ? total : NaN;
  }
  function provWindowDurationMs(label) {
    const s = String(label || "").toLowerCase();
    if (/5\\s*h|5\\s*小时|当前/.test(s)) return 5 * 3600000;
    if (/7\\s*d|7\\s*天|周|week/.test(s)) return 7 * 86400000;
    if (/30\\s*d|月|month/.test(s)) return 30 * 86400000;
    return 7 * 86400000;
  }
  function provComputePace(w) {
    if (!w) return null;
    const rawLbl = String(w.resetLabel || "");
    if (/满额|full|idle/i.test(rawLbl) && Number(w.usedPercent || 0) <= 0.1) return null;
    const durationMs = provWindowDurationMs(w.label);
    let remMs = NaN;
    if (w.resetAt) {
      const t = Date.parse(w.resetAt);
      if (Number.isFinite(t)) remMs = t - Date.now();
    }
    if (!Number.isFinite(remMs) && w.resetLabel) {
      remMs = provParseCountdownMs(w.resetLabel);
      if (!Number.isFinite(remMs)) {
        const t = provParseResetLabelToMs(w.resetLabel);
        if (Number.isFinite(t)) remMs = t - Date.now();
      }
    }
    const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
    const actualRem = Math.max(0, Math.round((100 - used) * 10) / 10);
    let elapsedPct = typeof w.elapsedPct === "number" ? w.elapsedPct : NaN;
    if (!Number.isFinite(elapsedPct)) {
      if (!Number.isFinite(remMs) || remMs < 0) return null;
      const clampedRem = Math.min(durationMs, Math.max(0, remMs));
      elapsedPct = ((durationMs - clampedRem) / durationMs) * 100;
    } else if (!Number.isFinite(remMs)) {
      remMs = durationMs * Math.max(0, (100 - elapsedPct) / 100);
    }
    const idealRemPct = Math.max(0, Math.min(100, Math.round((100 - elapsedPct) * 10) / 10));
    const paceDelta = Math.round(actualRem - idealRemPct);
    const elapsedMs = durationMs * (elapsedPct / 100);
    let survives = true;
    let etaText = "按当前速度，能撑到重置";
    let msToEmpty = Infinity;
    if (actualRem <= 0) {
      survives = false;
      msToEmpty = 0;
      etaText = "当前周期额度已用完";
    } else if (used > 0.5 && elapsedMs > 60000) {
      const ratePerMs = used / elapsedMs;
      msToEmpty = actualRem / ratePerMs;
      if (msToEmpty < remMs) {
        survives = false;
        const etaTs = Date.now() + msToEmpty;
        const etaCd = provCountdown(new Date(etaTs).toISOString()).replace(/后重置$/, "后用完");
        etaText = "预计 " + provFormatDateShort(etaTs) + " 用完（" + etaCd + "）";
      }
    }
    const cycleStartTs = Date.now() - elapsedMs;
    const resetTs = Date.now() + Math.max(0, remMs);
    return {
      label: w.label || "",
      durationMs,
      elapsedPct: Math.max(0, Math.min(100, elapsedPct)),
      idealRemPct,
      actualRem,
      paceDelta,
      survives,
      msToEmpty,
      remMs: Math.max(0, remMs),
      cycleStartTs,
      resetTs,
      etaText,
    };
  }
  function provFormatResetShort(resetAt) {
    const t = Date.parse(resetAt);
    if (!Number.isFinite(t)) return "";
    const d = new Date(t);
    const mm = d.getMonth() + 1, dd = d.getDate();
    const hh = String(d.getHours()).padStart(2, "0"), mi = String(d.getMinutes()).padStart(2, "0");
    return mm + "月" + dd + "日 " + hh + ":" + mi;
  }
  function provToLocalInputValue(iso) {
    const t = Date.parse(iso); if (!Number.isFinite(t)) return "";
    const d = new Date(t - new Date().getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  }
  function provBarColor(remPct) {
    if (remPct <= 10) return "var(--q-danger,#c0392b)";
    if (remPct <= 30) return "var(--q-warn,#c27c1a)";
    return "var(--q-purple,#6b5bd6)";
  }
  function provFormatLocalHm(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "";
    try {
      return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    } catch {
      return String(iso || "").slice(11, 16);
    }
  }
  function provFormatDateShort(ts) {
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return "";
    return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  let provFoldOpenState = true;
  function provGetFoldOpen() {
    return provFoldOpenState;
  }
  function provSetFoldOpen(isOpen) {
    provFoldOpenState = Boolean(isOpen);
  }
  function provSaveLocalCache() {
    try {
      localStorage.setItem("gc_providers_cache_v2", JSON.stringify({ cfg: provCfg, snapCache: provSnapCache, histCache: provHistCache }));
    } catch {}
  }
  function provHydrateLocalCache() {
    try {
      const raw = localStorage.getItem("gc_providers_cache_v2") || localStorage.getItem("gc_providers_cache_v1");
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed?.cfg && Array.isArray(parsed.cfg.providers)) {
        provCfg = parsed.cfg;
        if (parsed.snapCache && typeof parsed.snapCache === "object") Object.assign(provSnapCache, parsed.snapCache);
        if (parsed.histCache && typeof parsed.histCache === "object") Object.assign(provHistCache, parsed.histCache);
        return true;
      }
    } catch {}
    return false;
  }

  function provApplyDiscoveryPayload(disc, settings) {
    if (disc && typeof disc === "object") {
      provDiscovery = disc;
      const validIds = new Set((Array.isArray(disc.candidates) ? disc.candidates : []).map((c) => c.candidateId));
      for (const old of [...provDiscoverySelected]) {
        if (!validIds.has(old)) provDiscoverySelected.delete(old);
      }
      for (const c of (Array.isArray(disc.candidates) ? disc.candidates : [])) {
        if (c.status === "ok" || c.status === "changed") provDiscoverySelected.add(c.candidateId);
      }
    }
    if (settings && typeof window.__gcSyncDiscoverySettingsUi === "function") {
      window.__gcSyncDiscoverySettingsUi(settings);
    }
  }
  window.__gcApplyDiscoveryPayload = (disc, settings, opts = {}) => {
    provApplyDiscoveryPayload(disc, settings);
    if (opts?.openDrawer) {
      provDrawerOpen = true;
      provDrawerScrollToDiscovery = true;
      provImportableItems = null;
      api("/api/cooperation/providers/importable-configs").then((res) => {
        provImportableItems = Array.isArray(res?.items) ? res.items : [];
        provImportSelected.clear();
        for (const it of provImportableItems) {
          if (!it.alreadyHasKey) provImportSelected.add(it.importId);
        }
        provDrawerScrollToDiscovery = true;
        provRender();
      }).catch(() => {});
    }
    provRender();
  };
  window.__gcOpenManageModelsDrawer = ({ scrollToDiscovery = false } = {}) => {
    provDrawerOpen = true;
    provScanStatus = null;
    provDrawerScrollToDiscovery = Boolean(scrollToDiscovery);
    provImportableItems = null;
    provRender();
    api("/api/cooperation/providers/importable-configs").then((res) => {
      provImportableItems = Array.isArray(res?.items) ? res.items : [];
      provImportSelected.clear();
      for (const it of provImportableItems) {
        if (!it.alreadyHasKey) provImportSelected.add(it.importId);
      }
      if (scrollToDiscovery) provDrawerScrollToDiscovery = true;
      provRender();
    }).catch(() => {});
  };

  function provCurrentAppVersionKey() {
    const stVer = (typeof state === "object" && state?.version) ? String(state.version).trim() : "";
    const badge = (document.getElementById("onbEngineBadge")?.textContent || "").trim();
    return stVer || badge || "v1";
  }

  window.__gcMaybeAutoOpenDiscoveryDrawer = ({ fromOnboarding = false } = {}) => {
    if (provAutoOpenedDiscoveryOnce) return false;
    if (document.getElementById("onboardingDialog")?.open) return false;
    const curVer = provCurrentAppVersionKey();
    let seenVer = "";
    try { seenVer = localStorage.getItem("gc_prov_disc_auto_seen_ver_v1") || ""; } catch {}
    // Same-version restart/reload: never auto-open; only auto-open on first page visit, after onboarding, or after app version update.
    if (!fromOnboarding && seenVer === curVer) return false;
    provAutoOpenedDiscoveryOnce = true;
    try { localStorage.setItem("gc_prov_disc_auto_seen_ver_v1", curVer); } catch {}
    if (!provDiscovery?.enabled || !Array.isArray(provDiscovery.candidates) || !provDiscovery.candidates.length) return false;
    provDrawerOpen = true;
    provDrawerScrollToDiscovery = true;
    provRender();
    api("/api/cooperation/providers/importable-configs").then((impRes) => {
      provImportableItems = Array.isArray(impRes?.items) ? impRes.items : [];
      provImportSelected.clear();
      for (const it of provImportableItems) {
        if (!it.alreadyHasKey) provImportSelected.add(it.importId);
      }
      provDrawerScrollToDiscovery = true;
      provRender();
    }).catch(() => {});
    return true;
  };

  async function provLoad(attempt = 0) {
    const root = provRoot(); if (!root) return;
    const hadWarmCache = attempt === 0 && provHydrateLocalCache();
    if (hadWarmCache) {
      provRender();
    } else if (attempt === 0) {
      root.innerHTML =
        '<details class="quota-section-fold" data-quota-fold="providers" open>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>其他模型额度</span></span>' +
            '<span class="card-meta">正在加载…</span>' +
          '</summary>' +
        '</details>';
    }
    try {
      const r = await api("/api/cooperation/providers");
      provCfg = r.config;
      // B2: Hydrate last-good unified records immediately on restart before live refresh
      if (Array.isArray(r.unifiedRecords)) {
        for (const rec of r.unifiedRecords) {
          if (!rec || !rec.providerId || !rec.accountId) continue;
          const k = rec.providerId + ":" + rec.accountId;
          if (!provSnapCache[k]) {
            const balWin = (rec.windows || []).find((w) => w.kind === "balance");
            const credWin = (rec.windows || []).find((w) => w.kind === "credits_pool");
            provSnapCache[k] = {
              providerId: rec.providerId,
              accountId: rec.accountId,
              plan: rec.plan || "",
              windows: (rec.windows || []).filter((w) => w.kind !== "balance"),
              balance: balWin ? { amount: balWin.remaining, currency: String(balWin.unit || "usd").toUpperCase() } : null,
              ...(credWin ? { credits: { remaining: credWin.remaining, total: credWin.total, unit: "积分" } } : {}),
              source: rec.source,
              status: rec.status,
              updatedAt: rec.updatedAt,
              note: rec.statusMessage || "",
              unifiedRecord: rec,
            };
          }
        }
      }
      provApplyDiscoveryPayload(r.discovery, r.discoverySettings);
      provSaveLocalCache();
      if (typeof state === "object" && state?.settings?.onboarding_completed === true) {
        window.__gcMaybeAutoOpenDiscoveryDrawer?.();
      }
    } catch (err) {
      if (attempt < 5) { setTimeout(() => provLoad(attempt + 1), 1000 * (attempt + 1)); return; }
      if (!hadWarmCache) {
        root.innerHTML = '<div class="card" style="display:block;padding:10px 12px;margin-bottom:10px;"><b>其他模型额度</b> <span class="card-meta">加载失败' + (err?.message ? "（" + esc(err.message) + "）" : "") + '</span> <button type="button" class="btn xs" onclick="location.reload()">重新加载</button></div>';
      }
      return;
    }
    provRender();
    provFetchAll();
  }

  function provHideLegacy() {
    const dash = document.getElementById("quotaDashboardRoot");
    if (!dash) return;
    dash.querySelectorAll(".quota-section-fold-title").forEach(el => {
      if (el.textContent.includes("DeepSeek 额度与余额")) {
        const sec = el.closest("details") || el.parentElement;
        if (sec && sec.style.display !== "none") {
          sec.dataset.provLegacyHidden = "1";
          sec.style.display = "none";
        }
      }
    });
  }
  (function bindProvLegacyObserver() {
    const dash = document.getElementById("quotaDashboardRoot");
    if (!dash || typeof MutationObserver === "undefined") return;
    new MutationObserver(() => provHideLegacy()).observe(dash, { childList: true });
  })();

  const provActiveAlertsByKey = {};

  function provHandleQuotaAlertResponse(key, r) {
    if (!key || !r) return;
    if (Array.isArray(r.low_alerts)) {
      provActiveAlertsByKey[key] = r.low_alerts;
    }
    if (Array.isArray(r.quota_notifications) && r.quota_notifications.length && window.webkit?.messageHandlers?.notifyLowQuota) {
      const deliveries = Array.isArray(r.quota_notification_deliveries) ? r.quota_notification_deliveries : [];
      r.quota_notifications.forEach((note, idx) => {
        if (!deliveries[idx]?.ok) {
          try {
            window.webkit.messageHandlers.notifyLowQuota.postMessage({
              title: note.title || "额度偏低",
              body: note.body || "",
              id: note.id || "",
            });
          } catch {}
        }
      });
    }
  }

  function provBuildAlertModels() {
    if (!provCfg) return [];
    const list = [];
    const enabled = provExternalProviders().filter(x => x.enabled);
    for (const p of enabled) {
      const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
      if (!acct) continue;
      const key = provCacheKey(p, acct);
      const snap = provSnapCache[key] || null;
      const acctName = String(acct.label || "").trim();
      const showAcct = acctName && acctName !== "主账号";
      const poolId = "prov:" + p.id + ":" + acct.id;
      const hasWindows = Boolean(snap && !snap.error && Array.isArray(snap.windows) && snap.windows.length > 0);
      const hasBalance = Boolean(snap && !snap.error && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined);
      let mode = "unavailable";
      let unavailableReason = "";
      let currency = "";
      if (hasWindows) {
        mode = "pct";
      } else if (hasBalance) {
        mode = "balance";
        currency = String(snap.balance.currency || "").trim().toUpperCase();
      } else if (snap?.error) {
        unavailableReason = "快照异常 / 暂不可告警";
      } else if (p.adapter === "balance_api" && !acct.hasKey) {
        unavailableReason = "未配置 Key / 暂无余额数据";
      } else {
        unavailableReason = "未同步或未校准 / 暂无额度数据";
      }
      list.push({
        id: poolId,
        providerId: p.id,
        accountId: acct.id,
        title: showAcct ? (p.name + " · " + acctName) : p.name,
        short: showAcct ? (p.name + " (" + acctName + ")") : p.name,
        sub: mode === "balance"
          ? ("余额监控" + (currency ? (" · " + currency) : ""))
          : (mode === "pct"
            ? (snap?.plan || acct.plan || provSourceLabel(snap, p))
            : unavailableReason),
        mode,
        alertable: mode !== "unavailable",
        unavailableReason,
        currency,
        maskAccount: showAcct,
        accountLabel: acctName,
      });
    }
    return list;
  }

  window.__GC_PROVIDERS_STATE__ = {
    getAlertModels: provBuildAlertModels,
    getQuotaSummaryForProvider: (providerId, agentId = "") => {
      const aid = String(agentId || "").toLowerCase();
      const pid = String(providerId || "").toLowerCase();
      const d = typeof latestQuotaData !== "undefined" ? latestQuotaData : null;
      if (aid === "agy" || aid === "antigravity-desktop") {
        const pools = Array.isArray(d?.agy_pools) ? d.agy_pools : [];
        let minRem = null;
        for (const p of pools) {
          for (const w of (Array.isArray(p.windows) ? p.windows : [])) {
            const rem = Number(w.pct);
            if (Number.isFinite(rem) && (minRem === null || rem < minRem)) minRem = rem;
          }
        }
        if (minRem !== null) {
          const rounded = Math.round(minRem);
          return { text: "剩余 " + rounded + "%", tone: rounded <= 10 ? "danger" : (rounded <= 30 ? "warn" : "ok") };
        }
        return null;
      }
      if (aid === "gemini-desktop" || aid === "gemini-app") {
        const gem = d?.gemini_app;
        const vals = [];
        if (gem?.current_used_pct != null && Number.isFinite(Number(gem.current_used_pct))) vals.push(Math.max(0, 100 - Number(gem.current_used_pct)));
        if (gem?.weekly_used_pct != null && Number.isFinite(Number(gem.weekly_used_pct))) vals.push(Math.max(0, 100 - Number(gem.weekly_used_pct)));
        if (vals.length) {
          const minRem = Math.round(Math.min(...vals));
          return { text: "剩余 " + minRem + "%", tone: minRem <= 10 ? "danger" : (minRem <= 30 ? "warn" : "ok") };
        }
        return null;
      }
      if (!pid || !provCfg) return null;
      const p = provExternalProviders().find((x) => x.id === pid);
      if (!p) return null;
      const acct = p.accounts.find((a) => a.id === p.activeAccountId) || p.accounts[0];
      if (!acct) return null;
      const snap = provSnapCache[provCacheKey(p, acct)];
      if (!snap) return null;
      if (snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
        const sym = snap.balance.currency === "USD" ? "$" : (snap.balance.currency === "CNY" ? "¥" : "");
        const num = Number(snap.balance.amount);
        return {
          text: sym + snap.balance.amount + (sym ? "" : (" " + (snap.balance.currency || ""))),
          tone: Number.isFinite(num) && num <= 5 ? "warn" : "ok",
        };
      }
      const wins = Array.isArray(snap.windows) ? snap.windows : [];
      if (wins.length) {
        const rems = wins.map((w) => Math.max(0, Math.round(100 - (Number(w.usedPercent) || 0))));
        const minRem = Math.min(...rems);
        return { text: "剩余 " + minRem + "%", tone: minRem <= 10 ? "danger" : (minRem <= 30 ? "warn" : "ok") };
      }
      return null;
    },
    getActiveLowAlerts: () => {
      if (!provCfg) return [];
      const out = [];
      for (const p of provExternalProviders().filter(x => x.enabled)) {
        const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
        if (!acct) continue;
        const arr = provActiveAlertsByKey[provCacheKey(p, acct)];
        if (Array.isArray(arr) && arr.length) out.push(...arr);
      }
      return out;
    },
  };

  async function provSave() {
    const payload = { version: provCfg.version || 1, activeProviderId: provCfg.activeProviderId, providers: provCfg.providers };
    const r = await api("/api/cooperation/providers/config", { method: "POST", body: JSON.stringify({ config: payload }) });
    provCfg = r.config; provSaveLocalCache(); provRender();
    if (typeof window.__gcRefreshQuotaAlertPanel === "function") window.__gcRefreshQuotaAlertPanel();
  }

  async function provFetchOne(providerId, forceRender = false) {
    if (!provCfg || provRefreshingPids.has(providerId)) return;
    const p = provExternalProviders().find(x => x.id === providerId);
    if (!p) return;
    const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
    if (!acct) return;
    const key = provCacheKey(p, acct);
    provRefreshingPids.add(providerId);
    try {
      const r = await api("/api/cooperation/providers/quota", {
        method: "POST",
        body: JSON.stringify({ providerId: p.id, accountId: acct.id }),
      });
      if (r?.config) provCfg = r.config;
      if (key && r?.snapshot) provSnapCache[key] = r.snapshot;
      if (key && Array.isArray(r?.history)) provHistCache[key] = r.history;
      provHandleQuotaAlertResponse(key, r);
      provLastRefreshAt = Date.now();
      provSaveLocalCache();
    } catch {} finally {
      provRefreshingPids.delete(providerId);
    }
    if (forceRender || !provIsUserEditing()) provRender();
    if (typeof window.__gcRefreshQuotaAlertPanel === "function") window.__gcRefreshQuotaAlertPanel();
  }

  async function provApplyNativeMuseSync(museProv, museAcct, silentOnly = true) {
    if (!museProv || !museAcct || !window.webkit?.messageHandlers?.syncMuseAppQuota) return null;
    const res = await callNativeSyncMuseQuota(museAcct.id, silentOnly).catch(() => null);
    if (!res || !res.ok || res.used_pct === undefined || res.used_pct === null) return res;
    try {
      const saved = await api("/api/cooperation/providers/muse-sync", {
        method: "POST",
        body: JSON.stringify({
          accountId: museAcct.id,
          usedPercent: res.used_pct,
          plan: res.plan || "",
          resetLabel: res.reset_label || "",
          source: "muse_app_ax",
        }),
      });
      if (saved?.config) provCfg = saved.config;
      const k = provCacheKey(museProv, museAcct);
      if (k && saved?.snapshot) provSnapCache[k] = saved.snapshot;
      if (k && Array.isArray(saved?.history)) provHistCache[k] = saved.history;
      provHandleQuotaAlertResponse(k, saved);
      provSaveLocalCache();
    } catch {}
    return res;
  }

  async function provFetchAll({ showFeedback = false } = {}) {
    if (!provCfg || provManualRefreshing) return;
    const enabled = provExternalProviders().filter(x => x.enabled);
    if (!enabled.length) return;
    provManualRefreshing = true;
    const btn = document.getElementById("provRefreshAllBtn");
    if (btn) {
      btn.classList.add("is-spinning");
      btn.disabled = true;
    }
    if (showFeedback) toast("正在刷新额度…");
    try {
      // Kick off Muse.app AX sync in background so slow AX calls never stall HTTP provider refresh rendering.
      const museProv = enabled.find(x => x.id === "muse" || x.adapter === "muse_app");
      let musePromise = null;
      if (museProv && window.webkit?.messageHandlers?.syncMuseAppQuota) {
        const museAcct = museProv.accounts.find(a => a.id === museProv.activeAccountId) || museProv.accounts[0];
        if (museAcct) {
          provMuseAutoSynced = true;
          musePromise = provApplyNativeMuseSync(museProv, museAcct, true).catch(() => null);
        }
      }
      await Promise.all(enabled.map(async (tp) => {
        const ta = tp.accounts.find(a => a.id === tp.activeAccountId) || tp.accounts[0];
        if (!ta) return;
        const k = provCacheKey(tp, ta);
        try {
          const r = await api("/api/cooperation/providers/quota", {
            method: "POST",
            body: JSON.stringify({ providerId: tp.id, accountId: ta.id }),
          });
          if (k && r?.snapshot) provSnapCache[k] = r.snapshot;
          if (k && Array.isArray(r?.history)) provHistCache[k] = r.history;
          provHandleQuotaAlertResponse(k, r);
        } catch {}
      }));
      provLastRefreshAt = Date.now();
      provSaveLocalCache();
      if (!provIsUserEditing()) provRender();
      if (typeof window.__gcRefreshQuotaAlertPanel === "function") window.__gcRefreshQuotaAlertPanel();
      if (musePromise) {
        musePromise.then(() => {
          provLastRefreshAt = Date.now();
          provSaveLocalCache();
          if (!provIsUserEditing()) provRender();
        });
      }
      if (showFeedback) toast("✓ 额度已刷新");
    } finally {
      provManualRefreshing = false;
      const freshBtn = document.getElementById("provRefreshAllBtn");
      if (freshBtn) {
        freshBtn.classList.remove("is-spinning");
        freshBtn.disabled = false;
      }
    }
  }

  function provIsUserEditing() {
    if (provDrawerOpen || provAddModalOpen || provEditModalPid || provOpenMenuPid || provOpenAcctPopPid || provAddAcctOpenSet.size > 0 || provKeyEditOpenSet.size > 0 || provCalOpenSet.size > 0) return true;
    const root = provRoot();
    if (!root) return false;
    const el = document.activeElement;
    if (el && root.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
    const dirty = root.querySelectorAll("[data-prov-key-input], [data-prov-new-acct-label]");
    for (const inp of dirty) {
      if (String(inp.value || "").trim().length > 0) return true;
    }
    return false;
  }

  async function provAutoRefreshAll() {
    if (!provCfg || provAutoRefreshing) return;
    const enabled = provExternalProviders().filter(x => x.enabled);
    if (!enabled.length) return;
    provAutoRefreshing = true;
    try {
      const museProv = enabled.find(x => x.id === "muse" || x.adapter === "muse_app");
      if (museProv && window.webkit?.messageHandlers?.syncMuseAppQuota) {
        const museAcct = museProv.accounts.find(a => a.id === museProv.activeAccountId) || museProv.accounts[0];
        if (museAcct) await provApplyNativeMuseSync(museProv, museAcct, true).catch(() => {});
      }
      try {
        const fresh = await api("/api/cooperation/providers");
        if (fresh?.config) provCfg = fresh.config;
      } catch {}
      await provFetchAll();
    } finally {
      provAutoRefreshing = false;
    }
  }

  async function provScanLocalSoftware() {
    if (provScanLoading) return;
    provScanLoading = true;
    provScanStatus = { kind: "loading", text: "正在扫描本机已安装的 AI CLI 与已登录账号…" };
    provRender();
    const startedAt = Date.now();
    try {
      const res = await api("/api/cooperation/providers/scan");
      const elapsed = Date.now() - startedAt;
      if (elapsed < 280) await new Promise((r) => setTimeout(r, 280 - elapsed));
      if (res?.config) {
        provCfg = res.config;
        provSaveLocalCache();
      }
      provApplyDiscoveryPayload(res?.discovery, res?.discoverySettings);
      const detectedCount = Array.isArray(res?.items) ? res.items.filter(x => x.detected).length : 0;
      const discCount = (res?.discovery?.candidates?.length || 0) + (res?.discovery?.alreadyAddedCount || 0);
      const nowStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      provScanStatus = {
        kind: "ok",
        text: "扫描完成 · 本机工具 " + detectedCount + " 个已安装" + (res?.discovery?.enabled ? (" · 发现已登录账号 " + discCount + " 个") : "") + "（" + nowStr + "）",
      };
      if (typeof window.refreshLocalAgents === "function") {
        window.refreshLocalAgents(true, false).catch?.(() => {});
      }
      toast("✓ 本机工具 " + detectedCount + " 个已安装" + (res?.discovery?.enabled ? (" · 发现已登录账号 " + discCount + " 个") : ""));
    } catch (err) {
      provScanStatus = { kind: "err", text: "扫描失败：" + (err?.message || err) };
      toast("扫描本机失败：" + (err?.message || err));
    } finally {
      provScanLoading = false;
      provRender();
    }
  }

  function provFilterHistory(hist) {
    if (!Array.isArray(hist) || !hist.length) return [];
    const now = Date.now();
    const days = provTrendRange === "7d" ? 7 : (provTrendRange === "30d" ? 30 : 14);
    const cutoff = now - days * 86400000;
    const filtered = hist.filter(pt => Number(pt?.ts || 0) >= cutoff);
    return filtered.length ? filtered : hist.slice(-20);
  }

  function provRenderBalanceTrendHtml(hist, curBal, currency) {
    const pts = provFilterHistory(hist).filter(x => typeof x.balance === "number" && Number.isFinite(x.balance));
    if (pts.length < 2) {
      return '<div class="prov-trend-empty">已开始记录余额走势，积累 2 次以上刷新后自动绘制曲线</div>';
    }
    const vals = pts.map(p => p.balance);
    const minV = Math.min(...vals), maxV = Math.max(...vals);
    const spanV = Math.max(0.01, maxV - minV);
    const t0 = pts[0].ts, t1 = Math.max(pts[pts.length - 1].ts, t0 + 1);
    const coords = pts.map(p => {
      const x = Math.round(((p.ts - t0) / (t1 - t0)) * 380 + 10);
      const y = Math.round(58 - ((p.balance - minV) / spanV) * 44);
      return x + "," + y;
    }).join(" ");
    const daysSpan = Math.max(1 / 24, (t1 - t0) / 86400000);
    const spent = Math.max(0, pts[0].balance - pts[pts.length - 1].balance);
    const daily = spent / daysSpan;
    const curSymbol = currency === "USD" ? "$" : (currency === "CNY" ? "¥" : (currency ? currency + " " : ""));
    const rateText = daily >= 0.01
      ? ("约每天 " + curSymbol + daily.toFixed(2) + (Number(curBal) > 0 ? " · 约可用 " + Math.min(999, Math.floor(Number(curBal) / daily)) + " 天" : ""))
      : "近期消耗平稳";
    const seriesData = {
      kind: "balance",
      curSymbol,
      pts: pts.map(p => ({
        xPct: Math.round(((p.ts - t0) / (t1 - t0)) * 95 + 2.5),
        time: provFormatDateShort(p.ts),
        rows: [{ label: "余额", val: curSymbol + p.balance.toFixed(2), color: "var(--q-purple,#7c3aed)" }],
      })),
    };
    return '<div class="prov-trend-box">' +
      '<div class="prov-trend-head"><span>余额走势</span><span class="prov-trend-note">' + esc(rateText) + '</span></div>' +
      '<div class="prov-trend-plot" data-trend-series="' + esc(JSON.stringify(seriesData)) + '">' +
        '<svg class="prov-trend-svg" viewBox="0 0 400 68" preserveAspectRatio="none">' +
          '<line x1="0" y1="16" x2="400" y2="16" class="prov-grid-line"/>' +
          '<line x1="0" y1="54" x2="400" y2="54" class="prov-grid-line"/>' +
          '<polyline fill="none" stroke="var(--q-purple,#7c3aed)" stroke-width="2" points="' + coords + '"/>' +
        '</svg>' +
        '<div class="prov-trend-cursor"></div>' +
        '<div class="prov-trend-tip"></div>' +
      '</div>' +
      '<div class="prov-trend-axis"><span>' + esc(provFormatDateShort(t0)) + '</span><span>现在</span></div>' +
    '</div>';
  }

  function provRenderWindowsTrendHtml(hist, wins) {
    if (!wins || !wins.length) return "";
    const pts = provFilterHistory(hist).filter(x => Array.isArray(x.windows) && x.windows.length);
    const defaultAccents = ["ok", "purple", "green", "purple"];
    // When a card has >2 windows (e.g. Antigravity 4 pools), plot the primary 7d/weekly curves so the chart stays clean and matches the cycle diagonal
    const weeklyWins = wins.filter(w => /7d|周|week|月/i.test(String(w.label || "")));
    const shownWins = (wins.length > 2 && weeklyWins.length) ? weeklyWins.slice(0, 2) : wins.slice(0, 2);
    const colorOf = (w, idx) => {
      const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
      const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
      return provRingColor(rem, w.accent || defaultAccents[idx % 4]);
    };
    const paceByIdx = shownWins.map(w => provComputePace(w));
    const validPaces = paceByIdx.filter(Boolean);
    const primaryPace = validPaces.find(p => !p.survives)
      || validPaces.find(p => /7d|周|week|月/i.test(p.label))
      || validPaces[0]
      || null;

    const legend = shownWins.map((w, idx) => {
      const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
      const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
      return '<span><i style="background:' + colorOf(w, idx) + '"></i>' + esc(w.label) + ' 剩余 ' + rem + '%</span>';
    }).join("") + '<span><i class="is-ideal"></i>均匀基准</span>';

    // SVG plot area: x in [2, 398], y in [6, 66] (100% -> 6, 50% -> 36, 0% -> 66)
    const yOf = (remPct) => Math.round(66 - (Math.min(100, Math.max(0, remPct)) / 100) * 60);
    // Position "Now" at the real cycle elapsed fraction (clamped to [16%, 82%] so both history & forecast are clearly visible)
    const nowFrac = primaryPace
      ? Math.max(0.16, Math.min(0.82, primaryPace.elapsedPct / 100))
      : 0.65;
    const xNow = Math.round(2 + nowFrac * 396);
    const nowLeftPct = ((xNow / 400) * 100).toFixed(1);
    const idealYAtNow = primaryPace ? yOf(primaryPace.idealRemPct) : yOf(Math.round((1 - nowFrac) * 100));

    // Ideal diagonal passes cleanly from (2, 100%) -> (xNow, idealRemPct) -> (398, 0%)
    const gridSvg =
      '<line x1="0" y1="6" x2="400" y2="6" class="prov-grid-line" vector-effect="non-scaling-stroke"/>' +
      '<line x1="0" y1="36" x2="400" y2="36" class="prov-grid-line" vector-effect="non-scaling-stroke"/>' +
      '<line x1="0" y1="66" x2="400" y2="66" class="prov-grid-line" vector-effect="non-scaling-stroke"/>' +
      '<polyline fill="none" points="2,6 ' + xNow + ',' + idealYAtNow + ' 398,66" class="prov-ideal-line" vector-effect="non-scaling-stroke"/>' +
      '<line x1="' + xNow + '" y1="2" x2="' + xNow + '" y2="70" class="prov-now-line" vector-effect="non-scaling-stroke"/>';

    const tipFooter = primaryPace ? [
      "均匀基准 " + primaryPace.idealRemPct + "% · " + (primaryPace.paceDelta >= 0 ? ("比均匀省 +" + primaryPace.paceDelta + "%") : ("超前消耗 " + Math.abs(primaryPace.paceDelta) + "%")),
      primaryPace.etaText,
    ] : [];

    const idealDotHtml = primaryPace
      ? '<span class="prov-trend-dot is-ideal-dot" style="left:' + nowLeftPct + '%;top:' + ((idealYAtNow / 72) * 100).toFixed(1) + '%;" title="均匀基准剩余 ' + primaryPace.idealRemPct + '%"></span>'
      : "";

    const startLabel = primaryPace ? provFormatDateShort(primaryPace.cycleStartTs) : "周期开始";
    const endLabel = primaryPace ? provFormatDateShort(primaryPace.resetTs) : "下次重置";
    const nowStr = provFormatDateShort(Date.now());

    let linesSvg = "", dotsHtml = "";
    const startRows = [], nowRows = [], projRows = [];
    const cycleStartTs = primaryPace ? primaryPace.cycleStartTs : (Date.now() - 86400000);
    const nowTs = Date.now();

    shownWins.forEach((w, idx) => {
      const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
      const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
      const col = colorOf(w, idx);
      const pace = paceByIdx[idx];
      const yNow = yOf(rem);

      // Build historical polyline anchored at (2, 100%) -> any real sampled points in this cycle -> (xNow, rem)
      const polyPts = ["2,6"];
      if (pts.length >= 2 && nowTs > cycleStartTs + 60000) {
        const span = nowTs - cycleStartTs;
        for (const p of pts) {
          if (p.ts <= cycleStartTs || p.ts >= nowTs - 15000) continue;
          const hit = p.windows.find(pw => pw.label === w.label) || p.windows[idx];
          if (!hit) continue;
          const val = Math.min(100, Math.max(0, Number(hit.rem ?? (100 - (hit.used ?? 0))) || 0));
          const x = Math.round(2 + ((p.ts - cycleStartTs) / span) * (xNow - 2));
          if (x > 4 && x < xNow - 2) polyPts.push(x + "," + yOf(val));
        }
      }
      polyPts.push(xNow + "," + yNow);

      // Real-slope dashed forecast line from (xNow, yNow):
      // - If burning faster than average (survives === false), line slopes down to y=66 (0%) at the actual projected exhaustion X!
      // - Otherwise slopes gently to x=398 at the projected remaining % at reset!
      let xEnd = 398, yEnd = yNow, projRemAtEnd = rem;
      if (pace && !pace.survives && pace.remMs > 0 && Number.isFinite(pace.msToEmpty)) {
        const fracToEmpty = Math.max(0.04, Math.min(1, pace.msToEmpty / pace.remMs));
        xEnd = Math.round(xNow + fracToEmpty * (398 - xNow));
        yEnd = 66;
        projRemAtEnd = 0;
      } else if (pace && pace.elapsedPct > 1 && used > 0) {
        const totalProjUsed = used * (100 / pace.elapsedPct);
        projRemAtEnd = Math.max(0, Math.round((100 - totalProjUsed) * 10) / 10);
        yEnd = yOf(projRemAtEnd);
      }

      linesSvg += '<polyline fill="none" stroke="' + col + '" stroke-width="2" vector-effect="non-scaling-stroke" points="' + polyPts.join(" ") + '"/>' +
        '<line x1="' + xNow + '" y1="' + yNow + '" x2="' + xEnd + '" y2="' + yEnd + '" stroke="' + col + '" stroke-width="1.6" stroke-dasharray="4 4" vector-effect="non-scaling-stroke" opacity="0.72"/>';
      dotsHtml += '<span class="prov-trend-dot" style="left:' + nowLeftPct + '%;top:' + ((yNow / 72) * 100).toFixed(1) + '%;background:' + col + ';"></span>';

      startRows.push({ label: w.label, val: "100%", color: col });
      nowRows.push({ label: w.label, val: rem + "%", color: col });
      projRows.push({ label: w.label, val: projRemAtEnd <= 0 ? "已用完 (0%)" : ("预计剩 " + projRemAtEnd + "%"), color: col });
    });

    const hoverSeries = {
      footer: tipFooter,
      pts: [
        { xPct: 2, time: startLabel, rows: startRows },
        { xPct: Number(nowLeftPct), time: nowStr + "（现在）", rows: nowRows },
        { xPct: 98, time: endLabel + "（重置）", rows: projRows },
      ],
    };

    const verdict = primaryPace ? primaryPace.etaText : "悬停查看历史详情";
    const verdictCls = primaryPace && !primaryPace.survives ? " is-warn" : "";
    return '<div class="prov-trend-box">' +
      '<div class="prov-trend-head"><span>剩余额度走势</span><span class="prov-trend-note' + verdictCls + '">' + esc(verdict) + '</span></div>' +
      '<div class="prov-trend-body">' +
        '<div class="prov-y-axis"><span>100%</span><span>50%</span><span>0%</span></div>' +
        '<div class="prov-trend-plot" data-trend-series="' + esc(JSON.stringify(hoverSeries)) + '">' +
          '<svg class="prov-trend-svg" viewBox="0 0 400 72" preserveAspectRatio="none">' + gridSvg + linesSvg + '</svg>' +
          idealDotHtml +
          dotsHtml +
          '<div class="prov-trend-cursor"></div>' +
          '<div class="prov-trend-tip"></div>' +
        '</div>' +
      '</div>' +
      '<div class="prov-trend-axis"><span>' + esc(startLabel) + '</span><span>现在</span><span>' + esc(endLabel) + '</span></div>' +
      '<div class="prov-trend-legend">' + legend + '</div>' +
    '</div>';
  }

  function provSourceLabel(snap, p) {
    if (snap?.unifiedRecord?.sourceLabel) return snap.unifiedRecord.sourceLabel;
    if (!snap) return p.adapter === "balance_api" ? "API Key" : "手动校准";
    if (snap.source === "codex_local") return "非官方通道";
    if (snap.source === "claude_local") return "非官方通道";
    if (snap.source === "opencode_local") return "官方";
    if (snap.source === "opencode_go") return "官方";
    if (snap.source === "muse_app_ax") return "Muse.app 同步";
    if (snap.source === "balance_api") return "官方";
    if (snap.source === "local_cache") return "本机缓存";
    if (snap.source === "unofficial") return "非官方通道";
    if (snap.source === "unavailable") return "查不到";
    if (snap.source === "manual_sync") return "手动校准";
    if (snap.source === "local_detected") return "本机已检测";
    return "手动校准";
  }

  function provAccountLoginHint(p) {
    const pid = p?.id || "";
    const adapter = p?.adapter || "";
    if (pid === "openai" || pid === "codex") {
      return "每个账号可独立配置 API Key；若使用本地 Codex CLI 登录，请在终端运行 codex login 切换。";
    }
    if (pid === "opencode" || adapter === "opencode_go") {
      return "每个账号可独立配置 OpenCode Go API Key；也可在终端运行 opencode auth login。";
    }
    if (pid === "anthropic" || pid === "claude") {
      return "支持多账号档案与独立校准；本地 Claude Code 实时会话请在终端运行 claude login 切换。";
    }
    if (pid === "muse" || adapter === "muse_app") {
      return "支持多账号档案与独立额度记录；实时同步跟随 Muse.app 当前登录账号，切换登录请在 Muse.app 内操作。";
    }
    if (adapter === "balance_api") {
      return "每个账号独立保存 API Key，切换账号即自动查询对应余额。";
    }
    return "支持多账号档案与独立手动校准；实际账号登录请在对应客户端 / CLI 内完成。";
  }

  function provAuthStatusBadgeHtml(p, acct, snap, supportsKey) {
    if (supportsKey && acct?.hasKey) {
      return '<span class="prov-auth-pill is-ok"><span class="ink-dot ok"></span>已配 Key</span>';
    }
    if (snap?.source === "muse_app_ax" || snap?.source === "cli_json" || snap?.source === "local_estimate" || acct?.calibration?.source === "muse_app_ax") {
      return '<span class="prov-auth-pill is-ok"><span class="ink-dot ok"></span>已同步</span>';
    }
    if (snap?.source === "codex_local" || snap?.source === "claude_local" || snap?.source === "opencode_local") {
      return '<span class="prov-auth-pill is-ok"><span class="ink-dot ok"></span>本地已登录</span>';
    }
    if (snap?.source === "manual_sync" || acct?.calibration) {
      return '<span class="prov-auth-pill"><span class="ink-dot"></span>已校准</span>';
    }
    return '<span class="prov-auth-pill"><span class="ink-dot"></span>未登录</span>';
  }

  function provRenderCardHtml(p, vaultLabel) {
    const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
    if (!acct) return "";
    const pid = p.id;
    const key = provCacheKey(p, acct);
    const snap = provSnapCache[key] || null;
    const hist = provHistCache[key] || [];
    const isPureBalance = pid === "deepseek" || pid === "moonshot" || pid === "openrouter" || pid === "siliconflow";
    const isOpenCode = pid === "opencode" || p.adapter === "opencode_go";
    const isMuse = pid === "muse" || p.adapter === "muse_app";
    const hasNativeMuseBridge = Boolean(window.webkit?.messageHandlers?.syncMuseAppQuota);
    const wins = Array.isArray(snap?.windows) ? snap.windows : [];
    const cal = acct.calibration || {};
    const secCal = cal.secondaryWindow || {};
    const planDisp = snap?.plan || acct.plan || (isPureBalance ? "按量" : "");
    const addAcctOpen = provAddAcctOpenSet.has(pid);
    const keyEditOpen = provKeyEditOpenSet.has(pid);
    const calOpen = provCalOpenSet.has(pid);
    const isCollapsed = !provIsCardExpanded(pid);
    const supportsKey = p.adapter === "balance_api" || isOpenCode || pid === "workbuddy";

    const isNoPublicApiManual = p.adapter === "manual" && pid !== "anthropic" && pid !== "claude";
    const isNoPublicBalanceApi = pid === "xai" || pid === "qwen" || pid === "bailian-plan";
    const creditsObj = snap?.credits || acct.calibration?.credits || null;
    const fmtCredits = (c) => {
      if (!c || !Number.isFinite(Number(c.remaining))) return "";
      const rem = Number(c.remaining).toLocaleString();
      const unit = String(c.unit || "积分");
      if (c.total && Number(c.total) > 0) return rem + " / " + Number(c.total).toLocaleString() + " " + unit;
      return rem + " " + unit;
    };
    const fmtCreditsBreakdown = (c) => {
      const b = c?.breakdown;
      if (!b || typeof b !== "object") return "";
      const parts = [];
      if (Number.isFinite(Number(b.plan))) parts.push("套餐 " + Number(b.plan).toLocaleString());
      if (Number.isFinite(Number(b.addon))) parts.push("加购 " + Number(b.addon).toLocaleString());
      if (Number.isFinite(Number(b.reward))) parts.push("奖励 " + Number(b.reward).toLocaleString());
      return parts.join(" · ");
    };

    // Collapsed Magpie ring / balance / credits tile
    if (isCollapsed && !addAcctOpen && !keyEditOpen && !calOpen) {
      let rightVisual = '<span class="card-meta">' + ((isNoPublicApiManual || isNoPublicBalanceApi) ? "手动校准" : "未配置") + '</span>';
      let subText = provSourceLabel(snap, p);
      if (snap?.error) {
        rightVisual = '<span class="prov-ring-err">异常</span>';
        subText = snap.error;
      } else if (creditsObj && Number.isFinite(Number(creditsObj.remaining))) {
        const cRem = Number(creditsObj.remaining);
        const cTot = creditsObj.total && Number(creditsObj.total) > 0 ? Number(creditsObj.total) : null;
        const unit = String(creditsObj.unit || "积分");
        rightVisual = '<strong class="prov-ring-bal prov-ring-credits">' + esc(cRem.toLocaleString() + " " + unit) + '</strong>';
        const bd = fmtCreditsBreakdown(creditsObj);
        subText = bd || (cTot
          ? ("剩余 " + cRem.toLocaleString() + " / " + cTot.toLocaleString() + " " + unit)
          : ("积分余额 · " + (snap?.updatedAt ? provFormatLocalHm(snap.updatedAt) : "手动校准")));
      } else if (isPureBalance && snap?.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
        const sym = snap.balance.currency === "USD" ? "$" : (snap.balance.currency === "CNY" ? "¥" : "");
        rightVisual = '<strong class="prov-ring-bal">' + esc(sym + snap.balance.amount + (sym ? "" : " " + (snap.balance.currency || ""))) + '</strong>';
        subText = "按量余额 · " + (snap.updatedAt ? provFormatLocalHm(snap.updatedAt) : "");
      } else if (wins.length) {
        rightVisual = '<div class="prov-rings-row">' + wins.slice(0, 3).map((w, idx) => {
          const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
          const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
          const acc = idx === 0 ? "ok" : (idx === 1 ? "purple" : "green");
          return provRenderRingSvg(rem, rem, provShortWinLabel(w.label), acc);
        }).join("") + '</div>';
        const rs = wins.map(w => provCountdownText(w.resetAt, w.resetLabel)).filter(Boolean).slice(0, 2).join(" · ");
        if (rs) subText = rs;
      } else if (isNoPublicApiManual) {
        subText = "无公开额度接口";
      } else if (isNoPublicBalanceApi) {
        subText = "无公开余额接口";
      }
      return '<div class="prov-card is-ring-mode" draggable="true" data-prov-drag="' + esc(pid) + '" data-prov-card="' + esc(pid) + '" data-prov-toggle-card="' + esc(pid) + '" title="点击展开进度条详情 · 拖拽可调整顺序">' +
        '<div class="prov-ring-card-body">' +
          '<div class="prov-ring-left">' +
            '<div class="prov-card-head" style="gap:7px;">' +
              provBrandIconHtml(pid, p.name) +
              '<span class="prov-card-name">' + esc(p.name) + '</span>' +
              (planDisp ? '<span class="prov-plan-pill">' + esc(planDisp) + '</span>' : '') +
            '</div>' +
            '<div class="prov-ring-sub">' + esc(subText) + '</div>' +
          '</div>' +
          rightVisual +
        '</div>' +
      '</div>';
    }

    const fmtAcctLabel = (a) => {
      const lbl = String(a.label || "").trim();
      const pln = String(a.plan || "").trim();
      if (!pln || pln.toLowerCase() === lbl.toLowerCase()) return provMaskHtml(lbl || pln || "主账号");
      return provMaskHtml(lbl) + " · " + esc(pln);
    };

    let card = '<div class="prov-card" draggable="true" data-prov-drag="' + esc(pid) + '" data-prov-card="' + esc(pid) + '">';
    // Header: brand icon + name + plan pill + auth status + collapse toggle + overflow menu
    card += '<div class="prov-card-head">' +
      provBrandIconHtml(pid, p.name) +
      '<span class="prov-card-name">' + esc(p.name) + '</span>' +
      (planDisp ? '<span class="prov-plan-pill">' + esc(planDisp) + '</span>' : '') +
      provAuthStatusBadgeHtml(p, acct, snap, supportsKey) +
      '<span class="prov-head-spacer"></span>' +
      '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-collapse="' + esc(pid) + '" title="' + (isCollapsed ? "展开详情" : "折叠详情") + '">' + (isCollapsed ? "⌄" : "⌃") + '</button>' +
      '<div class="prov-menu-wrap">' +
        '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-menu-btn="' + esc(pid) + '" title="更多操作">⋯</button>' +
        '<div class="prov-menu-pop' + (provOpenMenuPid === pid ? ' is-open' : '') + '">' +
          '<button type="button" class="prov-menu-item" data-prov-open-edit="' + esc(pid) + '">编辑</button>' +
          (isMuse && hasNativeMuseBridge
            ? '<button type="button" class="prov-menu-item" data-prov-muse-sync="' + esc(pid) + '">刷新</button>'
            : '<button type="button" class="prov-menu-item" data-prov-refresh="' + esc(pid) + '">刷新</button>') +
        '</div>' +
      '</div>' +
    '</div>';

    // Compact account switcher: [Current Account] + [⇄ popover if >1 account | ＋ add if only 1]
    if (!isCollapsed) {
      const otherAccts = p.accounts.filter((a) => a.id !== acct.id);
      const acctPopOpen = provOpenAcctPopPid === pid;
      card += '<div class="prov-acct-strip">' +
        '<span class="prov-acct-pill is-active" style="cursor:default;">' + fmtAcctLabel(acct) + '</span>' +
        (otherAccts.length > 0
          ? '<div class="prov-acct-pop-wrap">' +
              '<button type="button" class="prov-acct-ico-btn' + (acctPopOpen ? ' is-open' : '') + '" data-prov-acct-pop-btn="' + esc(pid) + '" title="切换账号" aria-label="切换账号">' + PROV_ICO_SWITCH_SVG + '</button>' +
              '<div class="prov-acct-pop' + (acctPopOpen ? ' is-open' : '') + '">' +
                otherAccts.map((a) =>
                  '<button type="button" class="prov-acct-pop-item" data-prov-acct-pid="' + esc(pid) + '" data-prov-acct="' + esc(a.id) + '">' +
                    '<span class="prov-acct-pop-name">' + fmtAcctLabel(a) + '</span>' +
                  '</button>'
                ).join("") +
                '<div class="prov-acct-pop-sep"></div>' +
                '<button type="button" class="prov-acct-pop-item is-add" data-prov-add-acct="' + esc(pid) + '">+ 添加账号</button>' +
              '</div>' +
            '</div>'
          : '<button type="button" class="prov-acct-ico-btn" data-prov-add-acct="' + esc(pid) + '" title="添加账号" aria-label="添加账号">' + PROV_ICO_ADD_SVG + '</button>') +
      '</div>';
    }

    if (!isCollapsed && addAcctOpen) {
      card += '<div class="prov-inline-form-wrap">' +
        '<div class="prov-inline-form">' +
          '<input data-prov-new-acct-label="' + esc(pid) + '" type="text" placeholder="账号名称（如 个人号）" style="flex:1;min-width:100px;">' +
          '<button type="button" class="btn xs primary" data-prov-save-acct="' + esc(pid) + '">添加</button>' +
          '<button type="button" class="btn xs ghost" data-prov-cancel-acct="' + esc(pid) + '">取消</button>' +
        '</div>' +
        '<div class="prov-login-hint">' + esc(provAccountLoginHint(p)) + '</div>' +
      '</div>';
    }

    // Main body
    if (!isCollapsed) {
      const uRec = snap?.unifiedRecord || null;
      if (uRec?.status === "disabled") {
        card += '<div class="prov-err-box">' +
          '<span>' + esc(uRec.statusMessage || "非官方通道已关闭，开启后可自动查询。") + '</span>' +
          '<button type="button" class="btn xs primary" data-prov-open-unofficial-settings="1">去设置开启</button>' +
        '</div>';
      } else if (uRec?.status === "login_expired" || uRec?.status === "channel_invalid") {
        card += '<div class="prov-err-box">' +
          '<span>' + esc(uRec.statusMessage || snap?.error || "暂时无法获取额度") + '</span>' +
          '<button type="button" class="btn xs ghost" data-prov-refresh="' + esc(pid) + '">重试</button>' +
        '</div>';
      } else if (snap?.error) {
        card += '<div class="prov-err-box">' +
          '<span><b>暂时无法获取额度</b>：' + esc(snap.error) + '</span>' +
          '<button type="button" class="btn xs ghost" data-prov-refresh="' + esc(pid) + '">重试</button>' +
        '</div>';
      }

      if (isPureBalance) {
        if (!acct.hasKey) {
          card += '<div class="prov-key-inline">' +
            provKeyInputHtml(pid, "粘贴 " + p.name + " API Key 查询余额") +
            '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          '</div>';
        } else if (snap && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
          const sym = snap.balance.currency === "USD" ? "$" : (snap.balance.currency === "CNY" ? "¥" : "");
          const suffix = sym ? "" : (" " + (snap.balance.currency || ""));
          card += '<div class="prov-balance-row">' +
            '<span class="prov-balance-lbl">余额</span>' +
            '<strong class="prov-balance-num">' + esc(sym + snap.balance.amount + suffix) + '</strong>' +
          '</div>';
          card += provRenderBalanceTrendHtml(hist, snap.balance.amount, snap.balance.currency);
        } else if (!snap?.error) {
          card += '<div class="card-meta">' + esc(snap?.note || "正在查询余额…") + '</div>' +
            '<div class="prov-empty-actions">' +
              '<button type="button" class="btn xs primary" data-prov-refresh="' + esc(pid) + '">立即刷新</button>' +
              '<button type="button" class="btn xs ghost" data-prov-toggle-key="' + esc(pid) + '">修改 Key</button>' +
            '</div>';
        }
      } else {
        // Subscription / multi-window provider
        if (wins.length) {
          const isWeeklyOut = wins.some(x => /7\s*天|周/.test(x.label || "") && Number(x.usedPercent) >= 100);
          card += '<div class="prov-wins-grid' + (wins.length === 1 ? ' is-single' : '') + '">' +
            wins.map((w, wIdx) => {
              const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
              const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
              const valLabel = "剩余 " + rem + "%";
              const col = provRingColor(rem, wIdx === 0 ? "ok" : (wIdx === 1 ? "purple" : "green"));
              const pace = provComputePace(w);
              const tickPos = pace ? pace.idealRemPct : (typeof w.elapsedPct === "number" ? Math.max(0, Math.min(100, 100 - w.elapsedPct)) : null);
              const cd = provCountdownText(w.resetAt, w.resetLabel);
              const resetParts = cd ? [cd] : [];
              const paceVal = pace ? pace.paceDelta : (typeof w.pacePct === "number" ? w.pacePct : null);
              const paceHtml = paceVal !== null
                ? (' · <span class="prov-pace ' + (paceVal >= 0 ? 'is-good' : 'is-warn') + '">' + (paceVal >= 0 ? ('比均匀省 +' + paceVal + '%') : ('超前消耗 ' + Math.abs(paceVal) + '%')) + '</span>')
                : "";
              const heldWarn = isWeeklyOut && /5\s*(h|小时)/i.test(w.label || "")
                ? '<div class="prov-win-sub is-warn">周额度已用完，当前窗口受限</div>'
                : "";
              return '<div class="prov-win-item">' +
                '<div class="prov-win-row">' +
                  '<span class="prov-win-lbl">' + esc(w.label || "周期") + (w.estimated ? ' <span class="tag-quiet">估算</span>' : '') + '</span>' +
                  '<strong class="prov-win-val" style="color:' + col + ';">' + esc(valLabel) + '</strong>' +
                '</div>' +
                '<div class="prov-bar-track">' +
                  '<div class="prov-bar-fill" style="width:' + rem + '%;background:' + col + ';"></div>' +
                  (tickPos !== null ? '<span class="prov-pace-tick" style="left:' + tickPos + '%;" title="均匀用量基准线"></span>' : '') +
                '</div>' +
                (resetParts.length || paceHtml
                  ? '<div class="prov-win-sub">' + esc(resetParts.join(" · ")) + paceHtml + '</div>'
                  : '') +
                heldWarn +
              '</div>';
            }).join("") +
          '</div>';
          card += provRenderWindowsTrendHtml(hist, wins);
        } else if (isOpenCode && !acct.hasKey && !snap?.error) {
          card += '<div class="prov-key-inline">' +
            provKeyInputHtml(pid, "粘贴 OpenCode Go API Key（或本地 opencode auth login）") +
            '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          '</div>';
        } else if (!snap?.error) {
          const isLocallyDetected = snap?.source === "codex_local" || snap?.source === "claude_local" || snap?.source === "opencode_local";
          let emptyActs = "";
          if (isMuse && hasNativeMuseBridge) {
            emptyActs = '<button type="button" class="btn xs primary" data-prov-muse-sync="' + esc(pid) + '">立即同步 Muse.app</button>';
          } else if (!isLocallyDetected && supportsKey && !acct.hasKey && !keyEditOpen) {
            emptyActs = '<button type="button" class="btn xs primary" data-prov-toggle-key="' + esc(pid) + '">配置 API Key</button>';
          }
          card += '<div class="card-meta">' + esc(snap?.note || "暂无数据，点右上角 ⋯ 手动校准或刷新") + '</div>' +
            (emptyActs ? ('<div class="prov-empty-actions">' + emptyActs + '</div>') : '');
        }

        if (creditsObj && Number.isFinite(Number(creditsObj.remaining))) {
          const bd = fmtCreditsBreakdown(creditsObj);
          const uPkgs = Array.isArray(snap?.unifiedRecord?.packages) ? snap.unifiedRecord.packages : [];
          const pkgLines = uPkgs
            .filter((pk) => pk && pk.expiresAt && Number(pk.remaining) > 0)
            .map((pk) => "其中 " + pk.name + " " + Number(pk.remaining).toLocaleString() + "，" + String(pk.expiresAt).slice(0, 10) + " 到期")
            .join(" · ");
          card += '<div class="prov-balance-row" style="padding-top:2px;">' +
            '<span class="prov-balance-lbl">积分余额</span>' +
            '<strong class="prov-balance-num" style="font-size:18px;">' + esc(fmtCredits(creditsObj)) + '</strong>' +
          '</div>' +
          (bd ? ('<div class="prov-mini-stats">' + esc(bd) + '</div>') : '') +
          (pkgLines ? ('<div class="prov-mini-stats">' + esc(pkgLines) + '</div>') : '') +
          '<div class="card-meta" style="margin-top:2px;">不同模型消耗倍率不同，积分不可跨厂商比较</div>';
        }
        if (snap && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
          card += '<div class="prov-balance-row" style="padding-top:4px;">' +
            '<span class="prov-balance-lbl">API 余额</span>' +
            '<strong class="prov-balance-num" style="font-size:17px;">' + esc(snap.balance.amount + " " + (snap.balance.currency || "")) + '</strong>' +
          '</div>';
        }
      }

      // Key edit form (when toggled from ⋯ menu)
      if (supportsKey && keyEditOpen) {
        card += '<div class="prov-inline-form">' +
          provKeyInputHtml(pid, "输入新的 API Key") +
          '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          (acct.hasKey ? '<button type="button" class="btn xs danger" data-prov-key-clear="' + esc(pid) + '">清除</button>' : '') +
          '<button type="button" class="btn xs ghost" data-prov-toggle-key="' + esc(pid) + '">取消</button>' +
        '</div>';
      }

      // Calibration form (when toggled from ⋯ menu)
      const hasAutoPlanSource = pid === "openai" || pid === "codex" || pid === "anthropic" || pid === "claude" || isOpenCode || isMuse;
      if (!isPureBalance && calOpen) {
        card += '<div class="prov-cal-panel">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
            '<input data-prov-cal-label="' + esc(pid) + '" type="text" placeholder="主周期名" value="' + esc(cal.label || "周限额") + '" style="width:82px;">' +
            '<input data-prov-cal-pct="' + esc(pid) + '" type="number" min="0" max="100" placeholder="已用 %" value="' + (cal.usedPercent !== undefined ? esc(String(cal.usedPercent)) : "") + '" style="width:70px;">' +
            '<input data-prov-cal-reset="' + esc(pid) + '" type="datetime-local" value="' + esc(provToLocalInputValue(cal.resetAt)) + '" style="flex:1;min-width:136px;">' +
            (!hasAutoPlanSource
              ? '<input data-prov-cal-plan="' + esc(pid) + '" type="text" placeholder="档位（选填）" value="' + esc(acct.plan || "") + '" style="width:88px;">'
              : '') +
          '</div>' +
          (!isMuse
            ? '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;align-items:center;">' +
                '<input data-prov-cal2-label="' + esc(pid) + '" type="text" placeholder="第二周期" value="' + esc(secCal.label || "5h 窗口") + '" style="width:82px;">' +
                '<input data-prov-cal2-pct="' + esc(pid) + '" type="number" min="0" max="100" placeholder="已用 %（选填）" value="' + (secCal.usedPercent !== undefined ? esc(String(secCal.usedPercent)) : "") + '" style="width:94px;">' +
                '<input data-prov-cal2-reset="' + esc(pid) + '" type="datetime-local" value="' + esc(provToLocalInputValue(secCal.resetAt)) + '" style="flex:1;min-width:136px;">' +
              '</div>'
            : '') +
          '<div style="display:flex;gap:6px;margin-top:7px;">' +
            '<button type="button" class="btn xs primary" data-prov-cal-save="' + esc(pid) + '">保存校准</button>' +
            (acct.calibration ? '<button type="button" class="btn xs danger" data-prov-cal-clear="' + esc(pid) + '">清除</button>' : '') +
            '<button type="button" class="btn xs ghost" data-prov-toggle-cal="' + esc(pid) + '">收起</button>' +
          '</div>' +
        '</div>';
      }
    }

    // Quiet single-line footer
    const footSrc = esc(provSourceLabel(snap, p) || vaultLabel);
    const footAcct = acct.label && acct.label !== "主账号" ? (' · ' + provMaskHtml(acct.label)) : "";
    const isUnofficialSrc = snap?.unifiedRecord?.source === "unofficial";
    const unofficialLink = isUnofficialSrc
      ? ' · <button type="button" class="btn xs ghost" style="padding:0 4px;font-size:11px;" data-prov-open-unofficial-settings="1">管理非官方通道</button>'
      : "";
    card += '<div class="prov-card-foot">' +
      '<span class="prov-foot-src">' + footSrc + footAcct + unofficialLink + '</span>' +
      '<span class="prov-foot-time">' + (snap?.updatedAt ? ('更新 ' + esc(provFormatLocalHm(snap.updatedAt))) : '') + '</span>' +
    '</div>';

    card += '</div>';
    return card;
  }

  const provTableExpandedIds = new Set();

  function provRenderTableHtml(orderedItems, vaultLabel) {
    const rows = orderedItems.map((entry) => {
      const id = entry.id;
      const isExpanded = provTableExpandedIds.has(id);
      const chevron = '<span class="prov-tbl-caret' + (isExpanded ? ' is-open' : '') + '" aria-hidden="true">▸</span>';
      let detailRow = "";
      if (isExpanded) {
        const prevOverride = provExpandedOverrides.get(id);
        provExpandedOverrides.set(id, true);
        const detailCard = entry.kind === "builtin"
          ? provRenderBuiltinCardHtml(entry.data)
          : provRenderCardHtml(entry.data, vaultLabel);
        if (prevOverride === undefined) provExpandedOverrides.delete(id);
        else provExpandedOverrides.set(id, prevOverride);
        detailRow = '<tr class="prov-tbl-detail-row"><td colspan="6"><div class="prov-tbl-detail-inner">' + detailCard + '</div></td></tr>';
      }

      if (entry.kind === "builtin") {
        const item = entry.data;
        const wins = Array.isArray(item.windows) ? item.windows : [];
        const metricHtml = wins.length
          ? '<div class="prov-tbl-chips">' + wins.map((w, idx) => {
              const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
              const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
              const col = provRingColor(rem, w.accent || (idx === 0 ? "ok" : "purple"));
              return '<span class="prov-tbl-chip">' + esc(w.label) + ' <b style="color:' + col + ';">剩余 ' + rem + '%</b></span>';
            }).join("") + '</div>'
          : '<span class="prov-tbl-empty">同步中…</span>';
        const acctName = item.account?.label || item.account?.email || "";
        const acctCount = Array.isArray(item.accounts) && item.accounts.length > 1 ? (' (' + item.accounts.length + ')') : "";
        const planAcctCell = (item.plan ? esc(item.plan) : "") +
          (acctName ? ((item.plan ? ' · ' : '') + provMaskHtml(acctName)) : (!item.plan ? "—" : "")) +
          (acctCount ? '<span class="card-meta">' + esc(acctCount) + '</span>' : '');
        return '<tr class="prov-tbl-row' + (isExpanded ? ' is-expanded' : '') + '" draggable="true" data-prov-drag="' + esc(item.id) + '" data-prov-tbl-toggle="' + esc(item.id) + '">' +
          '<td class="prov-tbl-model"><div class="prov-tbl-model-cell"><span class="prov-drag-grip" title="拖拽调整顺序">⋮⋮</span>' + chevron + provBrandIconHtml(item.id, item.name, "sm") + '<strong class="prov-tbl-name">' + esc(item.name) + '</strong></div></td>' +
          '<td class="prov-tbl-muted">' + planAcctCell + '</td>' +
          '<td class="prov-tbl-metric">' + metricHtml + '</td>' +
          '<td class="prov-tbl-muted prov-tbl-num is-center">—</td>' +
          '<td class="prov-tbl-muted prov-tbl-num is-center">' + (item.updatedAt ? esc(provFormatLocalHm(item.updatedAt)) : "—") + '</td>' +
          '<td class="prov-tbl-act"><button type="button" class="btn xs ghost" data-prov-refresh-all="1" title="刷新">↻</button></td>' +
        '</tr>' + detailRow;
      }
      const p = entry.data;
      const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
      const snap = acct ? provSnapCache[provCacheKey(p, acct)] : null;
      const wins = Array.isArray(snap?.windows) ? snap.windows : [];
      let metricHtml = '<span class="prov-tbl-empty">—</span>';
      if (snap?.error) {
        metricHtml = '<span style="color:var(--q-danger,#c0392b);font-size:12px;">' + esc(snap.error) + '</span>';
      } else if (snap?.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
        const sym = snap.balance.currency === "USD" ? "$" : (snap.balance.currency === "CNY" ? "¥" : "");
        metricHtml = '<strong class="prov-tbl-num">' + esc(sym + snap.balance.amount + (sym ? "" : " " + (snap.balance.currency || ""))) + '</strong>';
      } else if (wins.length) {
        metricHtml = '<div class="prov-tbl-chips">' + wins.map((w, idx) => {
          const used = Math.min(100, Math.max(0, Number(w.usedPercent) || 0));
          const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
          const col = provRingColor(rem, idx === 0 ? "ok" : (idx === 1 ? "purple" : "green"));
          return '<span class="prov-tbl-chip">' + esc(w.label) + ' <b style="color:' + col + ';">剩余 ' + rem + '%</b></span>';
        }).join("") + '</div>';
      }
      const paceWin = wins.find(w => typeof w.pacePct === "number");
      const paceText = paceWin ? ((paceWin.pacePct >= 0 ? "+" : "") + paceWin.pacePct + "%") : "—";
      const pPlan = String(snap?.plan || acct?.plan || "").trim();
      const pLbl = String(acct?.label || "").trim();
      const showLbl = pLbl && pLbl !== "主账号" && pLbl.toLowerCase() !== pPlan.toLowerCase();
      const pAcctCount = p.accounts.length > 1 ? (' (' + p.accounts.length + ')') : "";
      const extPlanAcctCell = (pPlan ? esc(pPlan) : "") +
        (showLbl ? ((pPlan ? ' · ' : '') + provMaskHtml(pLbl)) : (!pPlan ? provMaskHtml(pLbl || "—") : "")) +
        (pAcctCount ? '<span class="card-meta">' + esc(pAcctCount) + '</span>' : '');
      return '<tr class="prov-tbl-row' + (isExpanded ? ' is-expanded' : '') + '" draggable="true" data-prov-drag="' + esc(p.id) + '" data-prov-tbl-toggle="' + esc(p.id) + '">' +
        '<td class="prov-tbl-model"><div class="prov-tbl-model-cell"><span class="prov-drag-grip" title="拖拽调整顺序">⋮⋮</span>' + chevron + provBrandIconHtml(p.id, p.name, "sm") + '<strong class="prov-tbl-name">' + esc(p.name) + '</strong></div></td>' +
        '<td class="prov-tbl-muted">' + extPlanAcctCell + '</td>' +
        '<td class="prov-tbl-metric">' + metricHtml + '</td>' +
        '<td class="prov-tbl-muted prov-tbl-num is-center">' + esc(paceText) + '</td>' +
        '<td class="prov-tbl-muted prov-tbl-num is-center">' + (snap?.updatedAt ? esc(provFormatLocalHm(snap.updatedAt)) : "—") + '</td>' +
        '<td class="prov-tbl-act"><button type="button" class="btn xs ghost" data-prov-refresh="' + esc(p.id) + '" title="刷新">↻</button></td>' +
      '</tr>' + detailRow;
    }).join("");
    return '<div class="prov-table-wrap"><table class="prov-table">' +
      '<thead><tr><th>模型</th><th>档位 / 账号</th><th class="is-center">剩余 / 余额</th><th class="is-center">配速</th><th class="is-center">更新</th><th></th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  let provScanStatus = null;

  const PROV_VENDOR_IDS = new Set([
    "anthropic", "openai", "gemini", "deepseek", "xai",
    "moonshot", "kimi-code", "zhipu", "zai", "minimax", "qwen", "bailian-plan",
  ]);

  function provCategoryOf(it) {
    return PROV_VENDOR_IDS.has(it.id) ? "vendor" : "relay";
  }

  const PROV_AUTH_CAP_MAP = {
    // Only API Key
    deepseek: { modes: ["api_key"], def: "api_key", modeLabel: "官方余额 API Key", apiKeyUrl: "https://platform.deepseek.com/api_keys", homeUrl: "https://platform.deepseek.com/", homeLabel: "platform.deepseek.com" },
    moonshot: { modes: ["api_key"], def: "api_key", modeLabel: "Moonshot 开放平台 API Key", apiKeyUrl: "https://platform.moonshot.cn/console/api-keys", homeUrl: "https://platform.moonshot.cn/", homeLabel: "platform.moonshot.cn" },
    openrouter: { modes: ["api_key"], def: "api_key", modeLabel: "OpenRouter API Key", apiKeyUrl: "https://openrouter.ai/keys", homeUrl: "https://openrouter.ai/", homeLabel: "openrouter.ai" },
    siliconflow: { modes: ["api_key"], def: "api_key", modeLabel: "SiliconFlow API Key", apiKeyUrl: "https://cloud.siliconflow.cn/account/ak", homeUrl: "https://cloud.siliconflow.cn/", homeLabel: "cloud.siliconflow.cn" },
    // Both Subscription Account & API Key (API-first)
    zhipu: { modes: ["api_key", "account"], def: "api_key", modeLabel: "API Key / Coding Plan 订阅账号", cliHint: "支持粘贴智谱开放平台 API Key，或填写 GLM Coding Plan 订阅账号", apiKeyUrl: "https://bigmodel.cn/usercenter/apikeys", homeUrl: "https://bigmodel.cn/", homeLabel: "bigmodel.cn" },
    zai: { modes: ["api_key", "account"], def: "api_key", modeLabel: "Z.ai API Key / Coding Plan", cliHint: "支持粘贴 Z.ai API Key（自动查询 Coding Plan 套餐窗口），或填写 Z.ai 订阅账号", apiKeyUrl: "https://z.ai/manage-apikey/apikey-list", homeUrl: "https://z.ai/", homeLabel: "z.ai" },
    "bailian-plan": { modes: ["api_key", "account"], def: "api_key", modeLabel: "百炼 Coding Plan API Key / 订阅账号", cliHint: "支持粘贴阿里云百炼 Coding Plan API Key（暂无公开余额 API，可在编辑中手动校准百分比或积分）", apiKeyUrl: "https://bailian.console.aliyun.com/", keyHint: "请在控制台内选择对应地域创建 Key", homeUrl: "https://bailian.console.aliyun.com/", homeLabel: "bailian.console.aliyun.com" },
    minimax: { modes: ["api_key", "account"], def: "api_key", modeLabel: "API Key / Coding Plan 订阅账号", cliHint: "支持粘贴 MiniMax 开放平台 API Key，或填写 MiniMax Coding Plan 订阅账号", apiKeyUrl: "https://platform.minimaxi.com/", homeUrl: "https://platform.minimaxi.com/", homeLabel: "platform.minimaxi.com" },
    qwen: { modes: ["api_key", "account"], def: "api_key", modeLabel: "DashScope API Key / Qwen 订阅账号", cliHint: "若已在终端登录 Qwen CLI，扫描本机可自动识别；也可填订阅账号或切到 API Key", apiKeyUrl: "https://bailian.console.aliyun.com/", keyHint: "请在控制台内选择对应地域创建 Key", homeUrl: "https://bailian.console.aliyun.com/", homeLabel: "bailian.console.aliyun.com" },
    xai: { modes: ["api_key", "account"], def: "api_key", modeLabel: "xAI API Key / SuperGrok 订阅账号", cliHint: "支持粘贴 xAI API Key，或填写 SuperGrok / X 订阅账号", apiKeyUrl: "https://console.x.ai/", homeUrl: "https://console.x.ai/", homeLabel: "console.x.ai" },
    // Both Subscription Account & API Key (Subscription-first)
    "kimi-code": { modes: ["account", "api_key"], def: "account", modeLabel: "Kimi Code 订阅账号 / API Key", cliHint: "支持 Kimi Code 订阅账号（若已在终端执行 kimi login，扫描本机可自动发现），也可切到 API Key 登录", apiKeyUrl: "https://www.kimi.com/code/console", homeUrl: "https://www.kimi.com/code", homeLabel: "kimi.com" },
    opencode: { modes: ["account", "api_key"], def: "account", modeLabel: "OpenCode 订阅账号 / Go API Key", cliHint: "支持在终端执行 opencode auth login 自动读取 5h / 7天 / 本月窗口，也可切到 API Key 登录", apiKeyUrl: "https://opencode.ai/auth", homeUrl: "https://opencode.ai/", homeLabel: "opencode.ai" },
    anthropic: { modes: ["account", "api_key"], def: "account", modeLabel: "Claude 订阅账号 / API Key", cliHint: "支持在终端执行 claude login 自动读取 Claude Pro/Max 订阅额度，也可切到 API Key 登录", apiKeyUrl: "https://console.anthropic.com/settings/keys", homeUrl: "https://console.anthropic.com/", homeLabel: "console.anthropic.com" },
    openai: { modes: ["account", "api_key"], def: "account", modeLabel: "ChatGPT 订阅账号 / OpenAI API Key", cliHint: "支持在终端执行 codex login 自动读取 ChatGPT Plus/Pro 额度，也可切到 API Key 登录", apiKeyUrl: "https://platform.openai.com/api-keys", homeUrl: "https://platform.openai.com/", homeLabel: "platform.openai.com" },
    // Only Subscription Account
    muse: { modes: ["account"], def: "account", modeLabel: "Muse.app 订阅账号", cliHint: "填写你在 Muse.app 登录的账号名/邮箱，添加后直接同步 Muse.app 用量", homeUrl: "https://muse.app/", homeLabel: "muse.app" },
    cursor: { modes: ["account"], def: "account", modeLabel: "Cursor 订阅账号", cliHint: "填写你的 Cursor 订阅账号（邮箱/用户名）；Cursor 暂无公开额度接口，添加后可在卡片内手动校准", homeUrl: "https://www.cursor.com/settings", homeLabel: "cursor.com" },
    "github-copilot": { modes: ["account"], def: "account", modeLabel: "GitHub Copilot 订阅账号", cliHint: "填写你的 GitHub 用户名；若本机已登录 Copilot 插件，扫描本机可自动发现，添加后可在卡片内校准", homeUrl: "https://github.com/settings/copilot", homeLabel: "github.com" },
    "command-code": { modes: ["account"], def: "account", modeLabel: "Command Code 订阅账号", cliHint: "填写你的 Command Code 订阅账号；若已在终端登录，扫描本机可自动发现", homeUrl: "https://commandcode.ai/", homeLabel: "commandcode.ai" },
    windsurf: { modes: ["account"], def: "account", modeLabel: "Windsurf 订阅账号", cliHint: "填写你的 Windsurf 订阅账号（邮箱/用户名）；Windsurf 暂无公开额度接口，添加后可在卡片内手动校准", homeUrl: "https://windsurf.com/subscription/usage", homeLabel: "windsurf.com" },
    trae: { modes: ["account"], def: "account", modeLabel: "Trae 订阅账号", cliHint: "填写你的 Trae 订阅账号；Trae 暂无公开额度接口，添加后可在卡片内手动校准", homeUrl: "https://www.trae.ai/", homeLabel: "trae.ai" },
    kiro: { modes: ["account"], def: "account", modeLabel: "Kiro 订阅账号", cliHint: "填写你的 Kiro 订阅账号；Kiro 暂无公开额度接口，添加后可在卡片内手动校准", homeUrl: "https://kiro.dev/", homeLabel: "kiro.dev" },
    workbuddy: { modes: ["account", "api_key"], def: "account", modeLabel: "WorkBuddy AI 账号 / 登录态 Token", cliHint: "仅填邮箱无法拉取云端积分；如需自动同步积分，请切换到 API Key 模式粘贴 WorkBuddy Access Token（仅存钥匙串，不读加密文件、不存密码）。", homeUrl: "https://www.codebuddy.cn/", homeLabel: "codebuddy.cn" },
  };

  function provAuthCapFor(preset) {
    const id = String(preset?.id || "");
    const baseUrl = String(preset?.baseUrl || "").toLowerCase();
    const raw = PROV_AUTH_CAP_MAP[id];
    if (raw) {
      let apiKeyUrl = raw.apiKeyUrl || "";
      let homeUrl = raw.homeUrl || "";
      let homeLabel = raw.homeLabel || "";
      // Strictly align button URL region with the provider's configured baseUrl
      if (id === "moonshot" && baseUrl.includes("moonshot.ai")) {
        apiKeyUrl = "https://platform.moonshot.ai/console/api-keys";
        homeUrl = "https://platform.moonshot.ai/";
        homeLabel = "platform.moonshot.ai";
      } else if (id === "zhipu" && baseUrl.includes("z.ai")) {
        apiKeyUrl = "https://z.ai/manage-apikey/apikey-list";
        homeUrl = "https://z.ai/";
        homeLabel = "z.ai";
      } else if (id === "siliconflow" && baseUrl.includes("siliconflow.com")) {
        apiKeyUrl = "https://cloud.siliconflow.com/account/ak";
        homeUrl = "https://cloud.siliconflow.com/";
        homeLabel = "cloud.siliconflow.com";
      } else if (id === "minimax" && baseUrl.includes("minimax.io")) {
        apiKeyUrl = "https://platform.minimax.io/";
        homeUrl = "https://platform.minimax.io/";
        homeLabel = "platform.minimax.io";
      }
      return { ...raw, apiKeyUrl, homeUrl, homeLabel };
    }
    const isApi = preset?.adapter === "balance_api";
    return {
      modes: isApi ? ["api_key", "account"] : ["account", "api_key"],
      def: isApi ? "api_key" : "account",
      modeLabel: isApi ? "官方余额 API Key" : "订阅账号 / API Key",
      cliHint: "填写该工具的订阅账号标识；不会索要或保存你的账号密码。",
    };
  }

  function provRenderAddModalHtml(extProviders, extraPresets) {
    if (!provAddModalOpen) return "";
    const allPresets = [];
    const seen = new Set();
    for (const x of [...extProviders, ...extraPresets]) {
      if (!x || !x.id || x.id === "gemini" || x.id === "muse" || seen.has(x.id)) continue;
      seen.add(x.id);
      allPresets.push({
        id: x.id,
        name: x.name || x.id,
        adapter: x.adapter || "manual",
        baseUrl: x.baseUrl || "",
        modeLabel: x.adapter === "balance_api"
          ? "官方余额 API"
          : (x.adapter === "opencode_go" ? "套餐窗口 + Key" : "本地 CLI / 校准"),
      });
    }
    const q = String(provAddModalQuery || "").trim().toLowerCase();
    const filtered = q
      ? allPresets.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
      : allPresets;
    const vendors = filtered.filter((p) => provCategoryOf(p) === "vendor");
    const relays = filtered.filter((p) => provCategoryOf(p) === "relay");

    const renderTile = (p) =>
      '<button type="button" class="prov-add-tile" data-prov-modal-pick="' + esc(p.id) + '">' +
        provBrandIconHtml(p.id, p.name, "sm") +
        '<span class="prov-add-tile-body">' +
          '<strong>' + esc(p.name) + '</strong>' +
          '<span>' + esc(p.modeLabel) + '</span>' +
        '</span>' +
        '<span class="prov-add-tile-arrow" aria-hidden="true">›</span>' +
      '</button>';

    let bodyHtml = "";
    let footHtml = "";
    if (provAddModalStep === 1 || !provAddModalPreset) {
      const unconfImp = Array.isArray(provImportableItems) ? provImportableItems.filter((it) => !it.alreadyHasKey) : [];
      bodyHtml =
        '<div class="prov-add-step-bar">' +
          '<span class="prov-step-pill is-active">1. 选择供应商</span>' +
          '<span class="prov-step-sep">›</span>' +
          '<span class="prov-step-pill">2. 粘贴 API Key</span>' +
        '</div>' +
        (unconfImp.length
          ? '<div class="prov-add-imp-banner">' +
              '<span>检测到本机配置文件中有 ' + unconfImp.length + ' 项未导入 Key</span>' +
              '<button type="button" class="btn xs" id="provModalGoImport">去导入 →</button>' +
            '</div>'
          : '') +
        '<input id="provAddModalSearch" class="prov-add-search" type="search" value="' + esc(provAddModalQuery) + '" placeholder="搜索厂商，如 DeepSeek、Kimi、GLM、OpenRouter…" />' +
        '<div class="prov-add-scroll">' +
          (vendors.length
            ? '<div class="prov-add-group"><div class="prov-add-group-title">供应商 · 模型厂商 API</div><div class="prov-add-grid">' + vendors.map(renderTile).join("") + '</div></div>'
            : '') +
          (relays.length
            ? '<div class="prov-add-group"><div class="prov-add-group-title">中转 · 一个密钥，多家模型</div><div class="prov-add-grid">' + relays.map(renderTile).join("") + '</div></div>'
            : '') +
          (!vendors.length && !relays.length
            ? '<div class="prov-drawer-sec-note" style="padding:16px 0;text-align:center;">未找到匹配的供应商</div>'
            : '') +
        '</div>';
      footHtml =
        '<span class="card-meta" style="font-size:11.5px;">选择预设后粘贴 Key 即可自动查额度，无需手填档位</span>' +
        '<button type="button" class="btn xs ghost" id="provAddModalCancel">取消</button>';
    } else {
      const sel = provAddModalPreset;
      const cap = provAuthCapFor(sel);
      const modes = cap.modes;
      const curMode = modes.includes(provAddModalAuthMode) ? provAddModalAuthMode : cap.def;
      const isKeyMode = curMode === "api_key";
      const autoPlanBadge = isKeyMode
        ? (sel.adapter === "balance_api" ? "按量" : (sel.adapter === "opencode_go" ? "Go" : "API"))
        : "订阅账号";
      const modeSwitchHtml = modes.length > 1
        ? '<div class="prov-add-mode-row">' +
            '<span class="prov-add-mode-lbl">登录方式</span>' +
            '<div class="prov-seg" role="group" aria-label="登录方式">' +
              modes.map((m) =>
                '<button type="button" class="prov-seg-btn' + (curMode === m ? ' active' : '') + '" data-prov-modal-auth="' + m + '">' +
                  (m === "account" ? "订阅账号登录" : "API Key 登录") +
                '</button>'
              ).join("") +
            '</div>' +
          '</div>'
        : '<div class="prov-add-mode-row">' +
            '<span class="prov-add-mode-lbl">登录方式</span>' +
            '<span class="prov-plan-pill">' + (isKeyMode ? "仅支持 API Key 登录" : "仅支持订阅账号登录") + '</span>' +
          '</div>';
      bodyHtml =
        '<div class="prov-add-step-bar">' +
          '<span class="prov-step-pill is-done">1. 选择模型 / 供应商</span>' +
          '<span class="prov-step-sep">›</span>' +
          '<span class="prov-step-pill is-active">2. ' + (isKeyMode ? '粘贴 API Key' : '填写订阅账号') + '</span>' +
        '</div>' +
        '<div class="prov-add-chosen">' +
          provBrandIconHtml(sel.id, sel.name, "sm") +
          '<div class="prov-add-chosen-info">' +
            '<div style="display:flex;align-items:center;gap:6px;"><strong>' + esc(sel.name) + '</strong><span class="prov-plan-pill">' + esc(autoPlanBadge) + '</span></div>' +
            '<span class="card-meta">' + esc(cap.modeLabel || sel.modeLabel) + '</span>' +
          '</div>' +
        '</div>' +
        modeSwitchHtml +
        (isKeyMode
          ? '<label class="prov-add-field">' +
              '<span class="prov-add-field-head">' +
                '<span>API Key</span>' +
                (cap.apiKeyUrl
                  ? '<button type="button" class="prov-getkey-link" data-prov-open-url="' + esc(cap.apiKeyUrl) + '" title="' + esc(cap.keyHint || ("在新窗口打开 " + cap.apiKeyUrl)) + '">获取 ' + esc(sel.name) + ' 密钥 ↗</button>'
                  : '') +
              '</span>' +
              (cap.keyHint ? '<span class="card-meta" style="font-size:11px;font-weight:400;">' + esc(cap.keyHint) + '</span>' : '') +
              provKeyInputHtml("__modal__", "粘贴 " + sel.name + " API Key") +
            '</label>' +
            '<label class="prov-add-field">' +
              '<span>账号名称（选填，留空自动生成）</span>' +
              '<input id="provAddModalLabel" type="text" maxlength="40" placeholder="' + esc("默认：" + sel.name + " ···尾号") + '" />' +
            '</label>' +
            '<div class="prov-add-sec-note">API Key 仅保存在本机 macOS 钥匙串（隔离加密），不上传、不回显原文；档位自动识别无需手填。</div>'
          : '<label class="prov-add-field">' +
              '<span>订阅账号（邮箱或用户名）</span>' +
              '<input id="provAddModalLabel" type="text" maxlength="60" placeholder="如：name@example.com 或账号名" />' +
            '</label>' +
            '<div class="prov-add-sec-note">' + esc(cap.cliHint || "填写该工具的订阅账号标识；不会索要或保存你的账号密码。") + '</div>');
      footHtml =
        '<button type="button" class="btn xs ghost" id="provAddModalBackFoot">← 上一步</button>' +
        '<span style="flex:1;"></span>' +
        '<button type="button" class="btn xs ghost" id="provAddModalCancel">取消</button>' +
        '<button type="button" class="btn xs primary" id="provAddModalSubmit"' + (provAddModalSubmitting ? ' disabled' : '') + '>' +
          (provAddModalSubmitting ? '正在连接…' : (isKeyMode ? '添加并查额度' : '添加订阅账号')) +
        '</button>';
    }

    const modalCap = provAddModalStep === 2 && provAddModalPreset ? provAuthCapFor(provAddModalPreset) : null;
    const modalHeadLink = modalCap && (modalCap.homeUrl || modalCap.apiKeyUrl) && modalCap.homeLabel
      ? '<button type="button" class="prov-getkey-link prov-add-head-link" data-prov-open-url="' + esc(modalCap.homeUrl || modalCap.apiKeyUrl) + '">' + esc(modalCap.homeLabel) + ' ↗</button>'
      : '';
    return '<div class="prov-add-mask" id="provAddModalMask">' +
      '<div class="prov-add-dialog" role="dialog" aria-modal="true" aria-label="添加供应商">' +
        '<div class="prov-add-head">' +
          '<h3>添加供应商</h3>' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            modalHeadLink +
            '<button type="button" class="btn xs ghost" id="provAddModalClose" aria-label="关闭">✕</button>' +
          '</div>' +
        '</div>' +
        '<div class="prov-add-body">' + bodyHtml + '</div>' +
        '<div class="prov-add-foot">' + footHtml + '</div>' +
      '</div>' +
    '</div>';
  }

  function provRenderEditModalHtml(extProviders) {
    if (!provEditModalPid) return "";
    const p = (Array.isArray(extProviders) ? extProviders : []).find(x => x.id === provEditModalPid);
    if (!p) return "";
    const pid = p.id;
    const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0] || { id: "main", label: "主账号", plan: "", hasKey: false };
    const snap = provSnapCache[provCacheKey(p, acct)] || null;
    const isPureBalance = p.adapter === "balance_api";
    const isOpenCode = pid === "opencode" || p.adapter === "opencode_go";
    const isMuse = pid === "muse" || p.adapter === "muse_app";
    const supportsKey = isPureBalance || isOpenCode || p.adapter === "manual" || pid === "workbuddy";
    const canBindCli = pid === "openai" || pid === "codex" || pid === "anthropic" || pid === "claude" || isOpenCode;
    const hasAutoPlanSource = pid === "openai" || pid === "codex" || pid === "anthropic" || pid === "claude" || isOpenCode || isMuse;
    const cal = acct.calibration || {};
    const secCal = cal.secondary || {};
    const planDisp = String(acct.plan || snap?.plan || "").trim();
    const acctPillsHtml = p.accounts.map((a) => {
      const isAct = a.id === acct.id;
      const lbl = String(a.label || "").trim() || "主账号";
      const pln = String(a.plan || "").trim();
      const disp = (!pln || pln.toLowerCase() === lbl.toLowerCase()) ? provMaskHtml(lbl) : (provMaskHtml(lbl) + " · " + esc(pln));
      return '<button type="button" class="prov-acct-pill' + (isAct ? ' is-active' : '') + '" data-prov-edit-acct="' + esc(a.id) + '">' + disp + '</button>';
    }).join("");

    let bodyHtml = "";
    // 1. Account management
    bodyHtml += '<div class="prov-edit-sec">' +
      '<div class="prov-edit-sec-head"><strong>账号管理</strong><span class="card-meta">' + p.accounts.length + ' 个账号</span></div>' +
      '<div class="prov-edit-accts">' + acctPillsHtml + '</div>' +
      '<div class="prov-inline-form">' +
        '<input id="provEditNewAcctLabel" type="text" maxlength="40" placeholder="账号名称（如 个人号）" style="flex:1;min-width:160px;" />' +
        '<button type="button" class="btn xs primary" id="provEditAddAcctBtn">＋ 添加账号</button>' +
      '</div>' +
    '</div>';

    // 2. API Key (wide input, never echoes plaintext)
    if (supportsKey) {
      const editCap = provAuthCapFor(p);
      const isWbIntl = pid === "workbuddy" && /workbuddy\.ai/i.test(String(p.baseUrl || ""));
      const wbRegionTabsHtml = pid === "workbuddy"
        ? '<div class="prov-add-mode-row" style="margin-bottom:2px;">' +
            '<span class="prov-add-mode-lbl">服务区域</span>' +
            '<div class="prov-seg" role="tablist" aria-label="WorkBuddy 服务区域">' +
              '<button type="button" class="prov-seg-btn' + (!isWbIntl ? ' active' : '') + '" data-prov-wb-region="cn" role="tab" aria-selected="' + (!isWbIntl ? 'true' : 'false') + '">国内版</button>' +
              '<button type="button" class="prov-seg-btn' + (isWbIntl ? ' active' : '') + '" data-prov-wb-region="intl" role="tab" aria-selected="' + (isWbIntl ? 'true' : 'false') + '">国际版</button>' +
            '</div>' +
          '</div>'
        : '';
      bodyHtml += '<div class="prov-edit-sec">' +
        '<div class="prov-edit-sec-head">' +
          '<strong>' + (pid === "workbuddy" ? "Access Token" : (acct.hasKey ? "修改 API Key" : "配置 API Key")) + '</strong>' +
          '<div style="display:flex;align-items:center;gap:8px;">' +
            (editCap.apiKeyUrl
              ? '<button type="button" class="prov-getkey-link" data-prov-open-url="' + esc(editCap.apiKeyUrl) + '" title="' + esc(editCap.keyHint || ("在新窗口打开 " + editCap.apiKeyUrl)) + '">获取 ' + esc(p.name) + ' 密钥 ↗</button>'
              : '') +
            '<span class="prov-auth-pill' + (acct.hasKey ? ' is-ok' : '') + '">' + (acct.hasKey ? '已保存（不回显明文）' : '未配置') + '</span>' +
          '</div>' +
        '</div>' +
        wbRegionTabsHtml +
        (editCap.keyHint ? '<div class="card-meta" style="font-size:11px;">' + esc(editCap.keyHint) + '</div>' : '') +
        '<div class="prov-edit-key-row">' +
          provKeyInputHtml("__edit__", pid === "workbuddy" ? (acct.hasKey ? "留空不变，粘贴新 Token 替换" : (isWbIntl ? "粘贴国际版 (workbuddy.ai) Access Token" : "粘贴国内版 (codebuddy.cn) Access Token")) : (acct.hasKey ? "留空不变，粘贴新 API Key 替换" : ("粘贴 " + p.name + " API Key"))) +
        '</div>' +
        '<div class="prov-edit-key-foot is-end">' +
          '<button type="button" class="btn xs primary" id="provEditKeySaveBtn">' + (pid === "workbuddy" ? "保存 Token" : "保存 Key") + '</button>' +
        '</div>' +
      '</div>';
    }

    // 3. Local CLI session bind
    if (canBindCli) {
      bodyHtml += '<div class="prov-edit-sec">' +
        '<div class="prov-edit-inline-act">' +
          '<strong>本机 CLI 登录态</strong>' +
          '<button type="button" class="btn xs" id="provEditBindCliBtn">绑定当前登录态</button>' +
        '</div>' +
      '</div>';
    }

    // 4. Manual calibration (collapsed by default, clean 3-column grid with zero overflow)
    if (!isPureBalance) {
      bodyHtml += '<details class="prov-edit-sec prov-edit-cal-fold">' +
        '<summary class="prov-edit-cal-summary">' +
          '<span><strong>手动校准</strong></span>' +
          '<span class="prov-edit-cal-caret" aria-hidden="true">▸</span>' +
        '</summary>' +
        '<div class="prov-edit-cal-body">' +
          '<div class="prov-edit-cal-grid">' +
            '<input id="provEditCalLabel" type="text" placeholder="主周期名" value="' + esc(cal.label || "周限额") + '" />' +
            '<input id="provEditCalPct" type="number" min="0" max="100" placeholder="已用 %" value="' + (cal.usedPercent !== undefined ? esc(String(cal.usedPercent)) : "") + '" />' +
            '<input id="provEditCalReset" type="datetime-local" value="' + esc(provToLocalInputValue(cal.resetAt)) + '" />' +
          '</div>' +
          (!isMuse
            ? '<div class="prov-edit-cal-grid">' +
                '<input id="provEditCal2Label" type="text" placeholder="第二周期" value="' + esc(secCal.label || "5h 窗口") + '" />' +
                '<input id="provEditCal2Pct" type="number" min="0" max="100" placeholder="已用 %（选填）" value="' + (secCal.usedPercent !== undefined ? esc(String(secCal.usedPercent)) : "") + '" />' +
                '<input id="provEditCal2Reset" type="datetime-local" value="' + esc(provToLocalInputValue(secCal.resetAt)) + '" />' +
              '</div>'
            : '') +
          '<div class="prov-edit-cal-grid">' +
            '<input id="provEditCredRem" type="number" min="0" placeholder="剩余积分（选填）" value="' + (cal.credits?.remaining !== undefined ? esc(String(cal.credits.remaining)) : "") + '" />' +
            '<input id="provEditCredTot" type="number" min="0" placeholder="总积分（选填）" value="' + (cal.credits?.total !== undefined && cal.credits?.total !== null ? esc(String(cal.credits.total)) : "") + '" />' +
            '<input id="provEditCredUnit" type="text" maxlength="12" placeholder="单位（如 积分）" value="' + esc(cal.credits?.unit || "积分") + '" />' +
          '</div>' +
          (!hasAutoPlanSource
            ? '<div class="prov-edit-cal-plan-row">' +
                '<input id="provEditCalPlan" type="text" placeholder="档位（选填）" value="' + esc(acct.plan || "") + '" />' +
              '</div>'
            : '') +
          '<div class="prov-edit-inline-act is-end">' +
            (acct.calibration ? '<button type="button" class="btn xs danger" id="provEditCalClearBtn">清除校准</button>' : '') +
            '<button type="button" class="btn xs primary" id="provEditCalSaveBtn">保存校准</button>' +
          '</div>' +
        '</div>' +
      '</details>';
    }

    // 5. Danger zone (red styling, existing flows preserved)
    bodyHtml += '<div class="prov-edit-sec is-danger">' +
      '<div class="prov-edit-sec-head"><strong class="prov-danger-title">危险操作</strong></div>' +
      '<div class="prov-edit-danger-row">' +
        (supportsKey && acct.hasKey ? '<button type="button" class="btn xs danger" id="provEditKeyClearBtn">清除 API Key</button>' : '') +
        '<button type="button" class="btn xs danger" id="provEditDelAcctBtn">' + (p.accounts.length > 1 ? "删除当前账号" : "清除账号与凭证") + '</button>' +
        '<button type="button" class="btn xs danger" id="provEditHideBtn">从面板隐藏</button>' +
      '</div>' +
    '</div>';

    return '<div class="prov-add-mask" id="provEditModalMask">' +
      '<div class="prov-add-dialog prov-edit-dialog" role="dialog" aria-modal="true" aria-label="编辑 ' + esc(p.name) + '">' +
        '<div class="prov-add-head">' +
          '<div style="display:flex;align-items:center;gap:8px;min-width:0;">' +
            provBrandIconHtml(pid, p.name, "sm") +
            '<h3 style="margin:0;">' + esc(p.name) + '</h3>' +
            (planDisp ? '<span class="prov-plan-pill">' + esc(planDisp) + '</span>' : '') +
            provAuthStatusBadgeHtml(p, acct, snap, supportsKey) +
          '</div>' +
          '<button type="button" class="btn xs ghost" id="provEditModalClose" aria-label="关闭">✕</button>' +
        '</div>' +
        '<div class="prov-add-body prov-edit-body">' + bodyHtml + '</div>' +
        '<div class="prov-add-foot">' +
          '<span class="card-meta" style="font-size:11.5px;">管理账号、API Key、手动校准与显示状态</span>' +
          '<button type="button" class="btn xs primary" id="provEditModalDone">完成</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function provRenderDrawerHtml(extProviders, extraPresets, detectedById, presetIds) {
    if (!provDrawerOpen) return "";
    const allItems = [];
    const seenIds = new Set();
    for (const x of extProviders) {
      seenIds.add(x.id);
      const det = detectedById.get(x.id);
      allItems.push({
        id: x.id, name: x.name, adapter: x.adapter, enabled: Boolean(x.enabled),
        detected: Boolean(det?.detected), sources: det?.sources || [],
        quotaMode: det?.quotaMode || (x.adapter === "balance_api" ? "余额 API" : "手动校准"),
        isCustom: !presetIds.has(x.id),
      });
    }
    for (const ex of extraPresets) {
      if (seenIds.has(ex.id)) continue;
      seenIds.add(ex.id);
      const det = detectedById.get(ex.id);
      allItems.push({
        id: ex.id, name: ex.name, adapter: ex.adapter, enabled: false,
        detected: Boolean(det?.detected), sources: det?.sources || [],
        quotaMode: det?.quotaMode || "订阅 / 校准",
        isCustom: false,
      });
    }
    const subscribedItems = allItems.filter(it => it.enabled);
    const unsubscribedItems = allItems.filter(it => !it.enabled);
    const vendorInstalled = unsubscribedItems.filter(it => provCategoryOf(it) === "vendor" && it.detected);
    const vendorUninstalled = unsubscribedItems.filter(it => provCategoryOf(it) === "vendor" && !it.detected);
    const relayInstalled = unsubscribedItems.filter(it => provCategoryOf(it) === "relay" && it.detected);
    const relayUninstalled = unsubscribedItems.filter(it => provCategoryOf(it) === "relay" && !it.detected);
    const enabledCount = subscribedItems.length;

    const renderChip = (it) => {
      const tip = [it.sources.join(" · "), it.quotaMode].filter(Boolean).join(" — ");
      return '<label class="prov-drawer-chip' + (it.enabled ? ' is-on' : '') + '" title="' + esc(tip) + '">' +
        '<input type="checkbox" data-prov-enable="' + esc(it.id) + '"' + (it.enabled ? " checked" : "") + ' />' +
        provBrandIconHtml(it.id, it.name, "xs") +
        '<span>' + esc(it.name) + '</span>' +
        (it.isCustom ? '<button type="button" class="prov-chip-del" data-prov-del="' + esc(it.id) + '" title="删除自定义厂商">×</button>' : '') +
      '</label>';
    };

    const renderInstalledSplit = (installedArr, uninstalledArr) => {
      let out = "";
      if (installedArr.length) {
        out += '<div class="prov-drawer-subsec">' +
          '<div class="prov-drawer-sublabel">已安装 · ' + installedArr.length + '</div>' +
          '<div class="prov-drawer-chips">' + installedArr.map(renderChip).join("") + '</div>' +
        '</div>';
      }
      if (uninstalledArr.length) {
        out += '<div class="prov-drawer-subsec">' +
          '<div class="prov-drawer-sublabel">未安装 · ' + uninstalledArr.length + '</div>' +
          '<div class="prov-drawer-chips">' + uninstalledArr.map(renderChip).join("") + '</div>' +
        '</div>';
      }
      return out;
    };

    const scanBarHtml = provScanStatus
      ? ('<div class="prov-drawer-scan-bar is-' + esc(provScanStatus.kind) + '">' +
          (provScanStatus.kind === "loading"
            ? '<span class="mcp-spin-icon" aria-hidden="true"></span>'
            : '<span class="ink-dot ' + (provScanStatus.kind === "ok" ? "ok" : "danger") + '" aria-hidden="true"></span>') +
          '<span>' + esc(provScanStatus.text) + '</span>' +
        '</div>')
      : "";

    const combinedDiscoveryHtml = (() => {
      const impItems = Array.isArray(provImportableItems) ? provImportableItems.filter((it) => !it.alreadyHasKey) : [];
      const cands = provDiscovery?.enabled && Array.isArray(provDiscovery.candidates) ? provDiscovery.candidates : [];
      if (!impItems.length && !cands.length) return "";
      const parts = [];
      if (impItems.length) {
        const impCount = impItems.filter((it) => provImportSelected.has(it.importId)).length;
        const rowsHtml = impItems.map((it) => {
          const chk = provImportSelected.has(it.importId);
          const expKey = "imp:" + it.importId;
          const isOpen = provDiscExpandedSet.has(expKey);
          return '<div class="prov-disc-item' + (isOpen ? ' is-open' : '') + '">' +
            '<div class="prov-disc-row" data-prov-disc-toggle="' + esc(expKey) + '" title="点击展开详情">' +
              '<label class="prov-disc-check" data-stop-toggle="1"><input type="checkbox" data-prov-imp-chk="' + esc(it.importId) + '"' + (chk ? ' checked' : '') + ' /></label>' +
              provBrandIconHtml(it.providerId, it.providerName, "xs") +
              '<div class="prov-disc-line">' +
                '<strong>' + esc(it.providerName) + '</strong>' +
                '<span class="prov-disc-meta-mono">····' + esc(it.keyLast4) + '</span>' +
                '<span class="prov-disc-meta-trunc">' + esc(it.sourceTool) + (it.model ? (' · ' + esc(it.model)) : '') + '</span>' +
              '</div>' +
              '<span class="prov-disc-caret" aria-hidden="true">▸</span>' +
              '<div class="prov-disc-row-acts" data-stop-toggle="1">' +
                '<button type="button" class="btn xs ghost" data-prov-imp-ignore="' + esc(it.importId) + '">忽略</button>' +
              '</div>' +
            '</div>' +
            '<div class="prov-disc-detail">' +
              '<div>来源：' + esc(it.sourceTool) + '（' + esc(it.sourceFile) + '）' + (it.model ? (' · 模型：' + esc(it.model)) : '') + ' · 直接进系统钥匙串，不回显原文</div>' +
            '</div>' +
          '</div>';
        }).join("");
        parts.push(
          '<div class="prov-disc-head">' +
            '<div class="prov-disc-title">从本机配置导入 Key (' + impItems.length + ')</div>' +
            '<div class="prov-disc-actions">' +
              '<button type="button" class="btn xs primary" id="provImportSubmitBtn"' + (impCount ? '' : ' disabled') + '>导入所选 (' + impCount + ')</button>' +
            '</div>' +
          '</div>' +
          '<div class="prov-disc-list">' + rowsHtml + '</div>'
        );
      }
      if (cands.length) {
        const selCount = cands.filter((c) => provDiscoverySelected.has(c.candidateId)).length;
        const statusBadge = (st) => {
          if (st === "ok") return '<span class="prov-auth-pill is-ok"><span class="ink-dot ok"></span>已登录</span>';
          if (st === "expired") return '<span class="prov-auth-pill is-danger"><span class="ink-dot danger"></span>已过期</span>';
          if (st === "discontinued") return '<span class="prov-auth-pill"><span class="ink-dot"></span>已停用</span>';
          if (st === "proxy") return '<span class="prov-auth-pill is-warn"><span class="ink-dot warn"></span>代理</span>';
          if (st === "changed") return '<span class="prov-auth-pill is-warn"><span class="ink-dot warn"></span>已变更</span>';
          return '<span class="prov-auth-pill"><span class="ink-dot"></span>待确认</span>';
        };
        const rowsHtml = cands.map((c) => {
          const checked = provDiscoverySelected.has(c.candidateId);
          const expKey = "cand:" + c.candidateId;
          const isOpen = provDiscExpandedSet.has(expKey);
          return '<div class="prov-disc-item' + (isOpen ? ' is-open' : '') + '">' +
            '<div class="prov-disc-row" data-prov-disc-toggle="' + esc(expKey) + '" title="点击展开详情">' +
              '<label class="prov-disc-check" data-stop-toggle="1">' +
                '<input type="checkbox" data-prov-disc-chk="' + esc(c.candidateId) + '"' + (checked ? ' checked' : '') + ' />' +
              '</label>' +
              provBrandIconHtml(c.providerId, c.providerName, "xs") +
              '<div class="prov-disc-line">' +
                '<strong>' + esc(c.sourceTool || c.providerName) + '</strong>' +
                '<span class="prov-disc-meta-mono">' + provMaskHtml(c.identityLabel) + '</span>' +
                statusBadge(c.status) +
              '</div>' +
              '<span class="prov-disc-caret" aria-hidden="true">▸</span>' +
              '<div class="prov-disc-row-acts" data-stop-toggle="1">' +
                '<button type="button" class="btn xs ghost" data-prov-disc-ignore="' + esc(c.candidateId) + '">忽略</button>' +
              '</div>' +
            '</div>' +
            '<div class="prov-disc-detail">' +
              '<div>' + (c.plan ? ('档位：' + esc(c.plan) + ' · ') : '') + esc(c.statusNote || ("来自 " + (c.slotRef || c.sourceTool))) + '</div>' +
              (c.status === "changed"
                ? '<div class="prov-disc-detail-acts"><button type="button" class="btn xs" data-prov-disc-update="' + esc(c.candidateId) + '">更新原账号</button></div>'
                : '') +
            '</div>' +
          '</div>';
        }).join("");
        parts.push(
          '<div class="prov-disc-head">' +
            '<div class="prov-disc-title">发现本机已登录账号 · 待确认 (' + cands.length + ')</div>' +
            '<div class="prov-disc-actions">' +
              '<button type="button" class="btn xs primary" id="provDiscConfirmBtn"' + (selCount ? '' : ' disabled') + '>添加所选 (' + selCount + ')</button>' +
              '<button type="button" class="btn xs ghost" id="provDiscIgnoreAllBtn">全部忽略</button>' +
            '</div>' +
          '</div>' +
          '<div class="prov-disc-list">' + rowsHtml + '</div>'
        );
      }
      return '<div class="prov-disc-card">' + parts.join('<div class="prov-disc-sep"></div>') + '</div>';
    })();

    return '<div class="prov-drawer-mask" id="provDrawerMask"></div>' +
      '<aside class="prov-drawer" role="dialog" aria-label="管理模型">' +
        '<div class="prov-drawer-head">' +
          '<h3>管理模型</h3>' +
          '<div class="prov-drawer-head-actions">' +
            '<button type="button" class="btn xs primary" id="provScanBtn"' + (provScanLoading ? ' disabled' : '') + ' title="重新扫描本机已安装的 AI CLI 与桌面工具（与 MCP 多智能体协同共用同一套扫描）">' +
              (provScanLoading ? '<span class="mcp-spin-icon" aria-hidden="true"></span>扫描中…' : '↻ 扫描本机') +
            '</button>' +
            '<button type="button" class="btn xs ghost" id="provDrawerClose" aria-label="关闭">✕</button>' +
          '</div>' +
        '</div>' +
        '<div class="prov-drawer-body">' +
          scanBarHtml +
          '<div class="prov-drawer-sec">' +
            '<h4>已订阅 · ' + subscribedItems.length + '</h4>' +
            '<div class="prov-drawer-sec-note">与 MCP「多智能体协同」共用同一套扫描：此处勾选控制看额度，派单页开关控制能否派活。</div>' +
            (subscribedItems.length
              ? '<div class="prov-drawer-chips">' + subscribedItems.map(renderChip).join("") + '</div>'
              : '<div class="prov-drawer-sec-note">暂无已订阅模型，可从下方供应商或中转中选择添加。</div>') +
          '</div>' +
          ((vendorInstalled.length || vendorUninstalled.length)
            ? '<div class="prov-drawer-sec">' +
                '<h4>供应商 · ' + (vendorInstalled.length + vendorUninstalled.length) + ' <span class="prov-drawer-h4-sub">模型厂商的 API</span></h4>' +
                renderInstalledSplit(vendorInstalled, vendorUninstalled) +
              '</div>'
            : '') +
          ((relayInstalled.length || relayUninstalled.length)
            ? '<div class="prov-drawer-sec">' +
                '<h4>中转 · ' + (relayInstalled.length + relayUninstalled.length) + ' <span class="prov-drawer-h4-sub">一个密钥，多家模型</span></h4>' +
                renderInstalledSplit(relayInstalled, relayUninstalled) +
              '</div>'
            : '') +
          '<div id="provDrawerDiscZone">' + combinedDiscoveryHtml + '</div>' +
          '<div class="prov-drawer-ticket-hint">' +
            '<span>未收录的 AI 工具？前往</span>' +
            '<button type="button" class="prov-link-btn" id="provRequestToolBtn">设置 → 反馈 / 提交工单</button>' +
            '<span>申请适配</span>' +
          '</div>' +
        '</div>' +
        '<div class="prov-drawer-foot">' +
          '<span class="card-meta" style="font-size:11.5px;">勾选后在额度页展示</span>' +
          '<button type="button" class="btn xs primary" id="provDrawerDone" style="margin-left:auto;">完成（已选 ' + enabledCount + '）</button>' +
        '</div>' +
      '</aside>';
  }

  function provRenderDiscoveryZoneHtml() {
    // Magpie flow: scan & discover automatically -> user checks & confirms -> quota card appears
    const cands = provDiscovery?.enabled && Array.isArray(provDiscovery.candidates) ? provDiscovery.candidates : [];
    if (!cands.length) return "";
    const selCount = cands.filter((c) => provDiscoverySelected.has(c.candidateId)).length;
    const statusBadge = (st) => {
      if (st === "ok") return '<span class="prov-auth-pill is-ok"><span class="ink-dot ok"></span>已登录</span>';
      if (st === "expired") return '<span class="prov-auth-pill is-danger"><span class="ink-dot danger"></span>已过期</span>';
      if (st === "discontinued") return '<span class="prov-auth-pill"><span class="ink-dot"></span>已停用</span>';
      if (st === "proxy") return '<span class="prov-auth-pill is-warn"><span class="ink-dot warn"></span>代理</span>';
      if (st === "changed") return '<span class="prov-auth-pill is-warn"><span class="ink-dot warn"></span>已变更</span>';
      return '<span class="prov-auth-pill"><span class="ink-dot"></span>待确认</span>';
    };
    return '<div class="prov-disc-card">' +
      '<div class="prov-disc-head">' +
        '<div class="prov-disc-title">发现本机已登录账号 · 待确认 (' + cands.length + ')</div>' +
        '<div class="prov-disc-actions">' +
          '<button type="button" class="btn xs primary" id="provDiscConfirmBtn"' + (selCount ? '' : ' disabled') + '>添加所选 (' + selCount + ')</button>' +
          '<button type="button" class="btn xs ghost" id="provDiscIgnoreAllBtn">全部忽略</button>' +
        '</div>' +
      '</div>' +
      '<div class="prov-disc-list">' +
        cands.map((c) => {
          const checked = provDiscoverySelected.has(c.candidateId);
          const expKey = "cand:" + c.candidateId;
          const isOpen = provDiscExpandedSet.has(expKey);
          return '<div class="prov-disc-item' + (isOpen ? ' is-open' : '') + '">' +
            '<div class="prov-disc-row" data-prov-disc-toggle="' + esc(expKey) + '" title="点击展开详情">' +
              '<label class="prov-disc-check" data-stop-toggle="1">' +
                '<input type="checkbox" data-prov-disc-chk="' + esc(c.candidateId) + '"' + (checked ? ' checked' : '') + ' />' +
              '</label>' +
              provBrandIconHtml(c.providerId, c.providerName, "xs") +
              '<div class="prov-disc-line">' +
                '<strong>' + esc(c.sourceTool || c.providerName) + '</strong>' +
                '<span class="prov-disc-meta-mono">' + provMaskHtml(c.identityLabel) + '</span>' +
                statusBadge(c.status) +
              '</div>' +
              '<span class="prov-disc-caret" aria-hidden="true">▸</span>' +
              '<div class="prov-disc-row-acts" data-stop-toggle="1">' +
                '<button type="button" class="btn xs ghost" data-prov-disc-ignore="' + esc(c.candidateId) + '">忽略</button>' +
              '</div>' +
            '</div>' +
            '<div class="prov-disc-detail">' +
              '<div>' + (c.plan ? ('档位：' + esc(c.plan) + ' · ') : '') + esc(c.statusNote || ("来自 " + (c.slotRef || c.sourceTool))) + '</div>' +
              (c.status === "changed"
                ? '<div class="prov-disc-detail-acts"><button type="button" class="btn xs" data-prov-disc-update="' + esc(c.candidateId) + '">更新原账号</button></div>'
                : '') +
            '</div>' +
          '</div>';
        }).join("") +
      '</div>' +
    '</div>';
  }

  function provRender() {
    if (provDrawerClosing) return;
    const root = provRoot(); if (!root || !provCfg) return;
    const extProviders = provExternalProviders();
    const enabled = extProviders.filter(p => p.enabled);
    const detectedList = Array.isArray(provCfg.detected) ? provCfg.detected : [];
    const detectedById = new Map(detectedList.map(d => [d.id, d]));
    const presets = (Array.isArray(provCfg.presets) ? provCfg.presets : []).filter(pr => pr.id !== "gemini");
    const extraPresets = Array.isArray(provCfg.extraPresets) ? provCfg.extraPresets : [];
    const presetIds = new Set([...presets.map(pr => pr.id), ...extraPresets.map(pr => pr.id)]);
    const vaultLabel = provCfg.vaultBackend === "keychain" ? "macOS 钥匙串" : "独立凭证 (0600)";

    const builtinCards = provBuildBuiltinCards();
    const totalModels = builtinCards.length + enabled.length;
    const foldSummaryMeta = totalModels
      ? (builtinCards.map(x => x.name.replace(/^Antigravity · /, "Agy ")).concat(enabled.map(x => x.name)).slice(0, 4).join(" · ") + "（共 " + totalModels + " 项）")
      : "未添加模型 · 点「管理模型」选择";
    const foldOpenAttr = provGetFoldOpen() ? " open" : "";

    let html =
      '<details class="quota-section-fold" data-quota-fold="providers"' + foldOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>模型额度总览</span></span>' +
          '<span class="card-meta">' + esc(foldSummaryMeta) + '</span>' +
        '</summary>' +
        '<div class="quota-section-fold-body">';

    const pendingDiscCount = provDiscovery?.enabled && Array.isArray(provDiscovery.candidates) ? provDiscovery.candidates.length : 0;
    // Unified macOS-style single-baseline toolbar (28px uniform height, logical grouping)
    html += '<div class="prov-toolbar">' +
      '<div class="prov-toolbar-left">' +
        '<span class="card-meta">' + (provLastRefreshAt ? ("更新于 " + esc(provFormatLocalHm(new Date(provLastRefreshAt).toISOString()))) : (totalModels + " 个模型")) + '</span>' +
      '</div>' +
      '<div class="prov-toolbar-right">' +
        '<div class="prov-seg" role="group" aria-label="视图切换">' +
          '<button type="button" class="prov-seg-btn' + (provViewMode === "cards" ? " active" : "") + '" data-prov-view="cards">卡片</button>' +
          '<button type="button" class="prov-seg-btn' + (provViewMode === "table" ? " active" : "") + '" data-prov-view="table">表格</button>' +
        '</div>' +
        '<div class="prov-seg" role="group" aria-label="展开形态">' +
          '<button type="button" class="prov-seg-btn' + (provCardStyle === "rings" ? " active" : "") + '" data-prov-style="rings" title="折叠为 Magpie 环形圈（点击单卡可展开进度条）">环形</button>' +
          '<button type="button" class="prov-seg-btn' + (provCardStyle === "bars" ? " active" : "") + '" data-prov-style="bars" title="全部展开为进度条与走势图">进度条</button>' +
        '</div>' +
        '<div class="prov-seg" role="group" aria-label="走势范围">' +
          '<button type="button" class="prov-seg-btn' + (provTrendRange === "cycle" ? " active" : "") + '" data-prov-trend="cycle">本周期</button>' +
          '<button type="button" class="prov-seg-btn' + (provTrendRange === "7d" ? " active" : "") + '" data-prov-trend="7d">7天</button>' +
          '<button type="button" class="prov-seg-btn' + (provTrendRange === "30d" ? " active" : "") + '" data-prov-trend="30d">30天</button>' +
        '</div>' +
        '<span class="prov-tb-sep" aria-hidden="true"></span>' +
        '<button type="button" class="prov-tb-btn' + (provMaskAccounts ? " is-active" : "") + '" id="provMaskBtn" title="隐藏邮箱与账号名">账号打码</button>' +
        '<button type="button" class="prov-tb-btn is-primary" id="provDrawerBtn"><span>＋ 管理模型</span>' + (pendingDiscCount > 0 ? ('<span class="prov-tb-badge">' + pendingDiscCount + '</span>') : '') + '</button>' +
        '<button type="button" class="prov-tb-btn is-icon" id="provRefreshAllBtn" title="刷新全部模型额度" aria-label="刷新全部模型额度">↻</button>' +
      '</div>' +
    '</div>';

    const orderedItems = provSortItems(
      builtinCards.map(c => ({ id: c.id, kind: "builtin", data: c }))
        .concat(enabled.map(p => ({ id: p.id, kind: "ext", data: p })))
    );

    if (totalModels) {
      if (provViewMode === "table") {
        html += provRenderTableHtml(orderedItems, vaultLabel);
      } else {
        // True 2-column independent masonry (expanded card in one column never leaves blank hole in the other!)
        const allCardsHtml = orderedItems.map((entry) =>
          entry.kind === "builtin" ? provRenderBuiltinCardHtml(entry.data) : provRenderCardHtml(entry.data, vaultLabel)
        );
        const leftCol = [], rightCol = [];
        allCardsHtml.forEach((cHtml, idx) => {
          if (idx % 2 === 0) leftCol.push(cHtml); else rightCol.push(cHtml);
        });
        html += '<div class="prov-masonry-2col">' +
          '<div class="prov-masonry-col">' + leftCol.join("") + '</div>' +
          '<div class="prov-masonry-col">' + rightCol.join("") + '</div>' +
        '</div>';
      }
    } else {
      html += '<div class="prov-empty-card" id="provEmptyAdd">＋ 添加外部模型（DeepSeek / OpenCode Go / Claude / Codex / Muse…）</div>';
    }

    html += '</div></details>';
    root.innerHTML = html;

    // Mount drawer in a document.body portal so it always floats above the sticky topbar
    let portal = document.getElementById("provDrawerPortal");
    if (!portal) {
      portal = document.createElement("div");
      portal.id = "provDrawerPortal";
      document.body.appendChild(portal);
    }
    portal.innerHTML = provRenderDrawerHtml(extProviders, extraPresets, detectedById, presetIds) + provRenderAddModalHtml(extProviders, extraPresets) + provRenderEditModalHtml(extProviders);
    if (provDrawerOpen && provDrawerScrollToDiscovery) {
      provDrawerScrollToDiscovery = false;
      requestAnimationFrame(() => {
        portal.querySelector("#provDrawerDiscZone")?.scrollIntoView({ behavior: "smooth", block: "end" });
      });
    }
    provHideLegacy();
    setTimeout(provHideLegacy, 800);

    // Bindings
    const provFoldEl = root.querySelector('details[data-quota-fold="providers"]');
    if (provFoldEl) {
      const provSummaryEl = provFoldEl.querySelector(":scope > summary");
      if (provSummaryEl) {
        provSummaryEl.addEventListener("click", () => {
          // Capture intended post-click state synchronously (immune to WKWebView async/spurious toggle events)
          provSetFoldOpen(!provFoldEl.open);
        });
      }
    }

    const loadImportableConfigs = async () => {
      try {
        const res = await api("/api/cooperation/providers/importable-configs");
        provImportableItems = Array.isArray(res?.items) ? res.items : [];
        provImportSelected.clear();
        for (const it of provImportableItems) {
          if (!it.alreadyHasKey) provImportSelected.add(it.importId);
        }
      } catch {
        provImportableItems = [];
      }
      provRender();
    };
    const openDrawer = () => {
      provDrawerOpen = true;
      provScanStatus = null;
      provOpenMenuPid = "";
      provImportableItems = null;
      provRender();
      loadImportableConfigs();
    };
    const closeDrawer = () => {
      if (provDrawerClosing || !provDrawerOpen) return;
      const drawerEl = portal.querySelector(".prov-drawer");
      const maskEl = portal.querySelector("#provDrawerMask");
      const targetBtn = document.getElementById("provDrawerBtn") || document.getElementById("provEmptyAdd");
      const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      let canvasEl = null;
      let rafId = 0;
      const finishClose = (withCatchPulse = false) => {
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        if (canvasEl && canvasEl.parentNode) canvasEl.parentNode.removeChild(canvasEl);
        canvasEl = null;
        provDrawerClosing = false;
        provDrawerOpen = false;
        provRender();
        if (withCatchPulse) {
          const freshBtn = document.getElementById("provDrawerBtn") || document.getElementById("provEmptyAdd");
          if (freshBtn) {
            freshBtn.classList.remove("prov-drawer-btn-catch");
            void freshBtn.offsetWidth;
            freshBtn.classList.add("prov-drawer-btn-catch");
            setTimeout(() => freshBtn.classList.remove("prov-drawer-btn-catch"), 520);
          }
        }
      };
      if (!drawerEl || !targetBtn || reduceMotion) {
        finishClose(false);
        return;
      }
      const dr = drawerEl.getBoundingClientRect();
      const br = targetBtn.getBoundingClientRect();
      if (!dr.width || !dr.height || !br.width || !br.height) {
        finishClose(false);
        return;
      }
      provDrawerClosing = true;
      drawerEl.classList.add("is-closing");
      if (maskEl) maskEl.classList.add("is-closing");

      const tx = br.left + br.width / 2;
      const ty = br.top + br.height / 2;
      const dx = tx - (dr.left + dr.width / 2);
      const dy = ty - (dr.top + dr.height / 2);

      // 1) Dissolve the solid drawer surface into the sandstorm gust
      try {
        if (typeof drawerEl.animate === "function") {
          drawerEl.animate([
            {
              offset: 0,
              transform: "translate3d(0px, 0px, 0) scale(1, 1) skewX(0deg)",
              opacity: 1,
              filter: "blur(0px)",
            },
            {
              offset: 0.45,
              transform: "translate3d(" + (dx * 0.14).toFixed(1) + "px, " + (dy * 0.10).toFixed(1) + "px, 0) scale(0.92, 0.94) skewX(-3deg)",
              opacity: 0.55,
              filter: "blur(3px)",
            },
            {
              offset: 1,
              transform: "translate3d(" + (dx * 0.34).toFixed(1) + "px, " + (dy * 0.28).toFixed(1) + "px, 0) scale(0.72, 0.78) skewX(-6deg)",
              opacity: 0,
              filter: "blur(10px)",
            },
          ], {
            duration: 340,
            easing: "cubic-bezier(0.4, 0, 0.6, 1)",
            fill: "forwards",
          });
        } else {
          drawerEl.style.opacity = "0";
        }
      } catch {}

      // 2) Full-viewport high-DPI sandstorm vortex canvas sucking grains into #provDrawerBtn
      const vw = window.innerWidth || document.documentElement.clientWidth || 1200;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvasEl = document.createElement("canvas");
      canvasEl.className = "prov-sandstorm-canvas";
      canvasEl.width = Math.max(1, Math.round(vw * dpr));
      canvasEl.height = Math.max(1, Math.round(vh * dpr));
      canvasEl.style.width = vw + "px";
      canvasEl.style.height = vh + "px";
      document.body.appendChild(canvasEl);
      const ctx = canvasEl.getContext("2d");
      if (!ctx) {
        setTimeout(() => finishClose(true), 340);
        return;
      }
      ctx.scale(dpr, dpr);

      const palette = [
        "rgba(31, 41, 55, ",     // ink charcoal
        "rgba(75, 85, 99, ",     // slate dust
        "rgba(148, 134, 112, ",  // warm sand
        "rgba(184, 169, 146, ",  // fine paper sand
        "rgba(100, 116, 139, ",  // cool dust
        "rgba(37, 99, 235, ",    // subtle accent spark
      ];
      const particles = [];
      const count = 260;
      for (let i = 0; i < count; i++) {
        const rx = dr.left + Math.random() * dr.width;
        const ry = dr.top + Math.random() * dr.height;
        const nx = (rx - dr.left) / Math.max(1, dr.width); // 0 = left edge, 1 = right edge
        const ny = (ry - dr.top) / Math.max(1, dr.height);
        // Erosion wave sweeps from left/bottom inward toward the button
        const delay = Math.round((1 - nx) * 95 + ny * 65 + Math.random() * 55);
        const dur = 390 + Math.random() * 190;
        const swirlDir = (Math.random() < 0.72) ? 1 : -1;
        const swirlAmp = (28 + Math.random() * 78) * swirlDir;
        const windX = -(18 + Math.random() * 42);
        const windY = (Math.random() - 0.5) * 44;
        const colorIdx = i % 19 === 0 ? 5 : (i % 5);
        particles.push({
          sx: rx,
          sy: ry,
          px: rx,
          py: ry,
          delay,
          dur,
          swirlAmp,
          swirlFreq: 1.6 + Math.random() * 1.4,
          windX,
          windY,
          size: 1.3 + Math.random() * 2.5,
          alpha: 0.42 + Math.random() * 0.48,
          color: palette[colorIdx],
        });
      }

      const startTs = performance.now();
      const maxTotalMs = 680;
      let done = false;
      let pulsedEarly = false;
      const safeFinish = () => {
        if (done) return;
        done = true;
        finishClose(true);
      };
      const safetyTimer = setTimeout(safeFinish, maxTotalMs + 120);

      const tick = (now) => {
        if (done) return;
        const elapsed = now - startTs;
        ctx.clearRect(0, 0, vw, vh);

        // Subtle glowing suction halo at the target button during peak absorption
        if (elapsed > 260 && elapsed < 640) {
          const hp = Math.sin(((elapsed - 260) / 380) * Math.PI);
          const grad = ctx.createRadialGradient(tx, ty, 2, tx, ty, 36 + hp * 16);
          grad.addColorStop(0, "rgba(31, 41, 55, " + (0.16 * hp).toFixed(3) + ")");
          grad.addColorStop(0.55, "rgba(184, 169, 146, " + (0.10 * hp).toFixed(3) + ")");
          grad.addColorStop(1, "rgba(184, 169, 146, 0)");
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(tx, ty, 52, 0, Math.PI * 2);
          ctx.fill();
        }

        if (!pulsedEarly && elapsed >= 470) {
          pulsedEarly = true;
          targetBtn.classList.remove("prov-drawer-btn-catch");
          void targetBtn.offsetWidth;
          targetBtn.classList.add("prov-drawer-btn-catch");
        }

        let activeCount = 0;
        for (let i = 0; i < particles.length; i++) {
          const p = particles[i];
          const tRaw = (elapsed - p.delay) / p.dur;
          if (tRaw < 0) {
            activeCount++;
            continue;
          }
          if (tRaw >= 1) continue;
          activeCount++;

          // Accelerating vortex pull (ease-in-out cubic biased toward strong suction at the end)
          const t = tRaw;
          const easePull = t < 0.35
            ? (t / 0.35) * 0.16
            : (0.16 + 0.84 * Math.pow((t - 0.35) / 0.65, 2.15));

          // Gust lift peaks early then collapses cleanly to 0 at target
          const gustEnv = Math.sin(t * Math.PI) * (1 - t);
          const bx = p.sx + (tx - p.sx) * easePull + p.windX * gustEnv;
          const by = p.sy + (ty - p.sy) * easePull + p.windY * gustEnv;

          // Swirling perpendicular vortex offset that tightens into a funnel as t -> 1
          const vx = tx - p.sx;
          const vy = ty - p.sy;
          const vLen = Math.hypot(vx, vy) || 1;
          const perpX = -vy / vLen;
          const perpY = vx / vLen;
          const funnelEnv = Math.sin(t * Math.PI) * Math.pow(1 - t, 0.75);
          const swirlWave = Math.sin(t * Math.PI * p.swirlFreq) * p.swirlAmp * funnelEnv;

          const x = bx + perpX * swirlWave;
          const y = by + perpY * swirlWave;

          // Fade in as grain lifts off, stay crisp in storm, vanish right into button center
          const aIn = Math.min(1, t / 0.14);
          const aOut = t > 0.84 ? Math.max(0, (1 - t) / 0.16) : 1;
          const alpha = p.alpha * aIn * aOut;
          const curSize = Math.max(0.7, p.size * (1 - t * 0.55));

          // Motion-blur dust streak from previous frame to current frame
          if (t > 0.04) {
            ctx.strokeStyle = p.color + (alpha * 0.52).toFixed(3) + ")";
            ctx.lineWidth = curSize * 0.85;
            ctx.lineCap = "round";
            ctx.beginPath();
            ctx.moveTo(p.px, p.py);
            ctx.lineTo(x, y);
            ctx.stroke();
          }

          ctx.fillStyle = p.color + alpha.toFixed(3) + ")";
          ctx.beginPath();
          ctx.arc(x, y, curSize * 0.65, 0, Math.PI * 2);
          ctx.fill();

          p.px = x;
          p.py = y;
        }

        if (activeCount === 0 || elapsed >= maxTotalMs) {
          clearTimeout(safetyTimer);
          safeFinish();
          return;
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };
    document.getElementById("provDrawerBtn")?.addEventListener("click", openDrawer);
    document.getElementById("provEmptyAdd")?.addEventListener("click", openDrawer);
    document.getElementById("provDrawerMask")?.addEventListener("click", closeDrawer);
    document.getElementById("provDrawerClose")?.addEventListener("click", closeDrawer);
    document.getElementById("provDrawerDone")?.addEventListener("click", closeDrawer);
    document.getElementById("provScanBtn")?.addEventListener("click", () => {
      provScanLocalSoftware();
      loadImportableConfigs();
    });
    const openAddModal = (presetObj = null) => {
      if (!presetObj) provDrawerOpen = false;
      provAddModalOpen = true;
      provAddModalSubmitting = false;
      provAddModalQuery = "";
      if (presetObj) {
        provAddModalPreset = presetObj;
        provAddModalAuthMode = provAuthCapFor(presetObj).def;
        provAddModalStep = 2;
      } else {
        provAddModalPreset = null;
        provAddModalStep = 1;
      }
      provRender();
      if (provAddModalStep === 2) {
        const focusTarget = provAddModalAuthMode === "api_key"
          ? portal.querySelector('[data-prov-key-input="__modal__"]')
          : portal.querySelector("#provAddModalLabel");
        focusTarget?.focus();
      } else {
        portal.querySelector("#provAddModalSearch")?.focus();
      }
    };
    const closeAddModal = () => {
      provAddModalOpen = false;
      provAddModalSubmitting = false;
      provRender();
    };
    document.getElementById("provOpenAddModalBtn")?.addEventListener("click", () => openAddModal(null));
    document.getElementById("provAddModalClose")?.addEventListener("click", closeAddModal);
    document.getElementById("provAddModalCancel")?.addEventListener("click", closeAddModal);
    document.getElementById("provAddModalMask")?.addEventListener("click", (ev) => {
      if (ev.target && ev.target.id === "provAddModalMask") closeAddModal();
    });
    document.getElementById("provModalGoImport")?.addEventListener("click", () => {
      provAddModalOpen = false;
      openDrawer();
    });
    const searchInp = document.getElementById("provAddModalSearch");
    if (searchInp) {
      searchInp.addEventListener("input", () => {
        const pos = searchInp.selectionStart || searchInp.value.length;
        provAddModalQuery = searchInp.value;
        provRender();
        const nextInp = document.getElementById("provAddModalSearch");
        if (nextInp) {
          nextInp.focus();
          try { nextInp.setSelectionRange(pos, pos); } catch {}
        }
      });
    }
    portal.querySelectorAll("[data-prov-open-url]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const url = btn.dataset.provOpenUrl;
        if (!url) return;
        if (window.webkit?.messageHandlers?.openExternalUrl) {
          window.webkit.messageHandlers.openExternalUrl.postMessage({ url });
        } else {
          window.open(url, "_blank", "noopener");
        }
      };
    });
    portal.querySelectorAll("[data-prov-modal-pick]").forEach((btn) => {
      btn.onclick = () => {
        const pid = btn.dataset.provModalPick;
        const found = [...extProviders, ...extraPresets].find((x) => x && x.id === pid);
        if (!found) return;
        provAddModalPreset = {
          id: found.id,
          name: found.name || found.id,
          adapter: found.adapter || "manual",
          baseUrl: found.baseUrl || "",
          modeLabel: found.adapter === "balance_api"
            ? "官方余额 API"
            : (found.adapter === "opencode_go" ? "套餐窗口 + Key" : "本地 CLI / 校准"),
        };
        provAddModalStep = 2;
        provRender();
        portal.querySelector('[data-prov-key-input="__modal__"]')?.focus();
      };
    });
    const goBackStep1 = () => {
      provAddModalOpen = false;
      provAddModalPreset = null;
      provAddModalStep = 1;
      if (provDrawerOpen) provRender(); else openDrawer();
    };
    document.getElementById("provAddModalBackFoot")?.addEventListener("click", goBackStep1);
    portal.querySelectorAll("[data-prov-toggle-key-vis]").forEach((b) => {
      b.onclick = (ev) => {
        ev.preventDefault();
        const wrap = b.closest(".prov-key-input-wrap");
        const inp = wrap?.querySelector("input[data-prov-key-input]");
        if (!inp) return;
        const showing = inp.type === "text";
        inp.type = showing ? "password" : "text";
        b.innerHTML = showing ? PROV_ICO_EYE_SVG : PROV_ICO_EYE_OFF_SVG;
        b.classList.toggle("is-showing", !showing);
        inp.focus();
      };
    });
    portal.querySelectorAll("[data-prov-modal-auth]").forEach((b) => {
      b.onclick = () => {
        const mode = b.dataset.provModalAuth;
        if (mode !== "account" && mode !== "api_key") return;
        provAddModalAuthMode = mode;
        provRender();
        const focusTarget = mode === "api_key"
          ? portal.querySelector('[data-prov-key-input="__modal__"]')
          : portal.querySelector("#provAddModalLabel");
        focusTarget?.focus();
      };
    });
    document.getElementById("provAddModalSubmit")?.addEventListener("click", async () => {
      if (!provAddModalPreset || provAddModalSubmitting) return;
      const sel = provAddModalPreset;
      const cap = provAuthCapFor(sel);
      const curMode = cap.modes.includes(provAddModalAuthMode) ? provAddModalAuthMode : cap.def;
      const isKeyMode = curMode === "api_key";
      const key = (portal.querySelector('[data-prov-key-input="__modal__"]')?.value || "").trim();
      const label = (portal.querySelector("#provAddModalLabel")?.value || "").trim();
      if (isKeyMode && !key) {
        toast("请粘贴 API Key");
        portal.querySelector('[data-prov-key-input="__modal__"]')?.focus();
        return;
      }
      if (!isKeyMode && !label) {
        toast("请填写订阅账号（邮箱或用户名）");
        portal.querySelector("#provAddModalLabel")?.focus();
        return;
      }
      provAddModalSubmitting = true;
      provRender();
      try {
        if (isKeyMode) {
          const r = await api("/api/cooperation/providers/quick-add-key", {
            method: "POST",
            body: JSON.stringify({ providerId: sel.id, key, label }),
          });
          if (r?.config) provCfg = r.config;
          if (r?.snapshot && r?.accountId) provSnapCache[sel.id + ":" + r.accountId] = r.snapshot;
          if (Array.isArray(r?.history) && r?.accountId) provHistCache[sel.id + ":" + r.accountId] = r.history;
          provExpandedOverrides.set(sel.id, true);
          provAddModalOpen = false;
          provAddModalSubmitting = false;
          provSaveLocalCache();
          toast("✓ 已添加 " + sel.name + " 并查询额度");
          provRender();
          if (typeof window.__gcRefreshQuotaAlertPanel === "function") window.__gcRefreshQuotaAlertPanel();
        } else {
          let target = provCfg.providers.find((y) => y.id === sel.id);
          if (!target) {
            target = {
              id: sel.id, name: sel.name, adapter: sel.adapter || "manual", baseUrl: sel.baseUrl || "",
              enabled: true, order: provCfg.providers.length + 1,
              activeAccountId: sel.id + "-main",
              accounts: [{ id: sel.id + "-main", label, plan: "", authType: "manual", authRef: "keychain:quota:" + sel.id + "-main" }],
            };
            provCfg.providers.push(target);
          } else {
            target.enabled = true;
            const onlyPlaceholder = target.accounts.length === 1
              && (target.accounts[0].label === "主账号" || target.accounts[0].label === "免费版")
              && !target.accounts[0].hasKey && !target.accounts[0].slotRef && !target.accounts[0].calibration;
            if (onlyPlaceholder) {
              target.accounts[0].label = label;
              target.activeAccountId = target.accounts[0].id;
            } else {
              const aid = sel.id + "-" + Date.now().toString(36);
              target.accounts.push({ id: aid, label, plan: "", authType: "manual", authRef: "keychain:quota:" + aid });
              target.activeAccountId = aid;
            }
          }
          provExpandedOverrides.set(sel.id, true);
          provAddModalOpen = false;
          provAddModalSubmitting = false;
          await provSave();
          await provFetchOne(sel.id, true);
          toast("✓ 已添加订阅账号：" + label);
        }
      } catch (err) {
        provAddModalSubmitting = false;
        toast("添加失败：" + (err?.message || err));
        provRender();
      }
    });
    portal.querySelectorAll("[data-prov-disc-toggle]").forEach((row) => {
      row.addEventListener("click", (ev) => {
        if (ev.target && ev.target.closest?.('[data-stop-toggle="1"]')) return;
        const key = row.dataset.provDiscToggle;
        if (!key) return;
        const item = row.closest(".prov-disc-item");
        const willOpen = !provDiscExpandedSet.has(key);
        if (willOpen) provDiscExpandedSet.add(key); else provDiscExpandedSet.delete(key);
        if (item) item.classList.toggle("is-open", willOpen);
      });
    });
    portal.querySelectorAll("[data-prov-imp-chk]").forEach((chk) => {
      chk.onchange = () => {
        const id = chk.dataset.provImpChk;
        if (chk.checked) provImportSelected.add(id); else provImportSelected.delete(id);
        const btn = document.getElementById("provImportSubmitBtn");
        if (btn) {
          btn.disabled = provImportSelected.size === 0;
          btn.textContent = "导入所选 (" + provImportSelected.size + ")";
        }
      };
    });
    portal.querySelectorAll("[data-prov-imp-ignore]").forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.provImpIgnore;
        if (!id) return;
        provImportSelected.delete(id);
        try {
          const res = await api("/api/cooperation/providers/discovery-settings", {
            method: "POST",
            body: JSON.stringify({ ignoreFingerprint: id }),
          });
          provImportableItems = Array.isArray(res?.importable)
            ? res.importable
            : (Array.isArray(provImportableItems) ? provImportableItems.filter((x) => x.importId !== id) : []);
          provApplyDiscoveryPayload(res?.discovery, res?.settings);
          provRender();
        } catch {}
      };
    });
    document.getElementById("provImportSubmitBtn")?.addEventListener("click", async () => {
      const ids = [...provImportSelected];
      if (!ids.length) return;
      try {
        const r = await api("/api/cooperation/providers/import-configs", {
          method: "POST",
          body: JSON.stringify({ importIds: ids }),
        });
        if (r?.config) provCfg = r.config;
        if (r?.snapshots) Object.assign(provSnapCache, r.snapshots);
        provImportableItems = Array.isArray(r?.importable) ? r.importable : [];
        provImportSelected.clear();
        provSaveLocalCache();
        toast("✓ 已导入 " + (r?.importedCount || ids.length) + " 项配置到钥匙串");
        provRender();
        if (typeof window.__gcRefreshQuotaAlertPanel === "function") window.__gcRefreshQuotaAlertPanel();
      } catch (err) {
        toast("导入失败：" + (err?.message || err));
      }
    });

    // Discovery confirmation bindings (inside Manage Models drawer portal)
    portal.querySelectorAll("[data-prov-disc-chk]").forEach((chk) => {
      chk.onchange = () => {
        const cid = chk.dataset.provDiscChk;
        if (chk.checked) provDiscoverySelected.add(cid); else provDiscoverySelected.delete(cid);
        const btn = document.getElementById("provDiscConfirmBtn");
        if (btn) {
          btn.disabled = provDiscoverySelected.size === 0;
          btn.textContent = "添加所选 (" + provDiscoverySelected.size + ")";
        }
      };
    });
    document.getElementById("provDiscConfirmBtn")?.addEventListener("click", async () => {
      const ids = [...provDiscoverySelected];
      if (!ids.length) return;
      try {
        const r = await api("/api/cooperation/providers/confirm-discovered", {
          method: "POST",
          body: JSON.stringify({ candidateIds: ids, mode: "add" }),
        });
        if (r?.config) provCfg = r.config;
        if (r?.snapshots) Object.assign(provSnapCache, r.snapshots);
        provApplyDiscoveryPayload(r?.discovery, null);
        provSaveLocalCache();
        toast("✓ 已添加 " + (r?.addedCount || ids.length) + " 个账号并刷新额度");
        provRender();
        if (typeof window.__gcRefreshQuotaAlertPanel === "function") window.__gcRefreshQuotaAlertPanel();
      } catch (err) {
        toast("添加失败：" + (err?.message || err));
      }
    });
    portal.querySelectorAll("[data-prov-disc-update]").forEach((b) => {
      b.onclick = async () => {
        const cid = b.dataset.provDiscUpdate;
        try {
          const r = await api("/api/cooperation/providers/confirm-discovered", {
            method: "POST",
            body: JSON.stringify({ candidateIds: [cid], mode: "update" }),
          });
          if (r?.config) provCfg = r.config;
          if (r?.snapshots) Object.assign(provSnapCache, r.snapshots);
          provApplyDiscoveryPayload(r?.discovery, null);
          provSaveLocalCache();
          toast("✓ 已更新账号绑定并刷新额度");
          provRender();
        } catch (err) {
          toast("更新失败：" + (err?.message || err));
        }
      };
    });
    portal.querySelectorAll("[data-prov-disc-ignore]").forEach((b) => {
      b.onclick = async () => {
        const cid = b.dataset.provDiscIgnore;
        try {
          const res = await api("/api/cooperation/providers/discovery-settings", {
            method: "POST",
            body: JSON.stringify({ ignoreFingerprint: cid }),
          });
          provApplyDiscoveryPayload(res?.discovery, res?.settings);
          provRender();
        } catch {}
      };
    });
    document.getElementById("provDiscIgnoreAllBtn")?.addEventListener("click", async () => {
      const allIds = (provDiscovery?.candidates || []).map((c) => c.candidateId);
      if (!allIds.length) return;
      try {
        const res = await api("/api/cooperation/providers/discovery-settings", {
          method: "POST",
          body: JSON.stringify({ ignoreFingerprints: allIds }),
        });
        provApplyDiscoveryPayload(res?.discovery, res?.settings);
        toast("已忽略当前待确认账号（可在设置中恢复）");
        provRender();
      } catch {}
    });
    document.getElementById("provRefreshAllBtn")?.addEventListener("click", () => {
      if (typeof loadQuotaDashboard === "function") loadQuotaDashboard(true);
      provFetchAll({ showFeedback: true });
    });
    document.getElementById("provMaskBtn")?.addEventListener("click", () => {
      provMaskAccounts = !provMaskAccounts;
      try { localStorage.setItem("gc_prov_mask_acct", provMaskAccounts ? "1" : "0"); } catch {}
      provSyncMaskClass();
      provRender();
    });
    root.querySelectorAll("[data-prov-view]").forEach(b => b.onclick = () => {
      provViewMode = b.dataset.provView;
      try { localStorage.setItem("gc_prov_view_mode", provViewMode); } catch {}
      provRender();
    });
    root.querySelectorAll("[data-prov-pct]").forEach(b => b.onclick = () => {
      provPctMode = b.dataset.provPct;
      try { localStorage.setItem("gc_prov_pct_mode", provPctMode); } catch {}
      provRender();
    });
    root.querySelectorAll("[data-prov-trend]").forEach(b => b.onclick = () => {
      provTrendRange = b.dataset.provTrend;
      try { localStorage.setItem("gc_prov_trend_range", provTrendRange); } catch {}
      provRender();
    });

    root.querySelectorAll("[data-prov-style]").forEach(b => b.onclick = () => {
      provCardStyle = b.dataset.provStyle;
      provExpandedOverrides.clear();
      try { localStorage.setItem("gc_prov_card_style", provCardStyle); } catch {}
      provRender();
    });
    root.querySelectorAll("[data-prov-toggle-card]").forEach(el => el.onclick = () => {
      const pid = el.dataset.provToggleCard;
      provExpandedOverrides.set(pid, true);
      provRender();
    });
    root.querySelectorAll("[data-prov-tbl-toggle]").forEach(tr => {
      tr.addEventListener("click", (ev) => {
        if (ev.target.closest("button, a, input, select, .prov-drag-grip")) return;
        const pid = tr.dataset.provTblToggle;
        if (!pid) return;
        if (provTableExpandedIds.has(pid)) provTableExpandedIds.delete(pid);
        else provTableExpandedIds.add(pid);
        provRender();
      });
    });
    root.querySelectorAll("[data-prov-collapse]").forEach(b => b.onclick = (ev) => {
      ev.stopPropagation();
      const pid = b.dataset.provCollapse;
      if (provViewMode === "table") {
        provTableExpandedIds.delete(pid);
      } else {
        provExpandedOverrides.set(pid, !provIsCardExpanded(pid));
      }
      provRender();
    });
    root.querySelectorAll("[data-prov-menu-btn]").forEach(b => b.onclick = (ev) => {
      ev.stopPropagation();
      const pid = b.dataset.provMenuBtn;
      provOpenAcctPopPid = "";
      provOpenMenuPid = provOpenMenuPid === pid ? "" : pid;
      provRender();
    });
    root.querySelectorAll("[data-prov-acct-pop-btn]").forEach(b => b.onclick = (ev) => {
      ev.stopPropagation();
      const pid = b.dataset.provAcctPopBtn;
      provOpenMenuPid = "";
      provOpenAcctPopPid = provOpenAcctPopPid === pid ? "" : pid;
      provRender();
    });
    root.querySelectorAll("[data-prov-open-edit]").forEach(b => b.onclick = (ev) => {
      ev.stopPropagation();
      provOpenMenuPid = "";
      provOpenAcctPopPid = "";
      provEditModalPid = b.dataset.provOpenEdit || "";
      provRender();
    });
    const closeEditModal = () => {
      if (!provEditModalPid) return;
      provEditModalPid = "";
      provRender();
    };
    portal.querySelector("#provEditModalClose")?.addEventListener("click", closeEditModal);
    portal.querySelector("#provEditModalDone")?.addEventListener("click", closeEditModal);
    portal.querySelector("#provEditModalMask")?.addEventListener("click", (ev) => {
      if (ev.target && ev.target.id === "provEditModalMask") closeEditModal();
    });
    portal.querySelectorAll("[data-prov-wb-region]").forEach(b => b.onclick = async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const region = b.dataset.provWbRegion === "intl" ? "intl" : "cn";
      const nextUrl = region === "intl" ? "https://www.workbuddy.ai" : "https://www.codebuddy.cn";
      if (p.baseUrl === nextUrl) return;
      p.baseUrl = nextUrl;
      await provSave();
      provRender();
      const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
      if (acct?.hasKey) await provFetchOne(p.id, true);
    });
    portal.querySelectorAll("[data-prov-edit-acct]").forEach(b => b.onclick = async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const nextId = b.dataset.provEditAcct;
      if (!nextId || nextId === p.activeAccountId) return;
      p.activeAccountId = nextId;
      await provSave();
      await provFetchOne(p.id);
    });
    portal.querySelector("#provEditAddAcctBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const inp = portal.querySelector("#provEditNewAcctLabel");
      const label = (inp?.value || "").trim();
      if (!label) { toast("请填写账号名称"); inp?.focus(); return; }
      if ((p.id === "muse" || p.adapter === "muse_app") && p.accounts.length === 1 && (p.accounts[0].label === "主账号" || p.accounts[0].label === "免费版")) {
        p.accounts[0].label = label;
        p.activeAccountId = p.accounts[0].id;
      } else {
        const id = p.id + "-" + Date.now().toString(36);
        p.accounts.push({ id, label, plan: "", authRef: "keychain:quota:" + id });
        p.activeAccountId = id;
      }
      await provSave();
      await provFetchOne(p.id);
      toast("✓ 已添加账号：" + label);
    });
    portal.querySelector("#provEditKeySaveBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const inp = portal.querySelector('[data-prov-key-input="__edit__"]');
      const key = (inp?.value || "").trim();
      if (!key) { toast("请粘贴 API Key"); inp?.focus(); return; }
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, key }) });
      if (r?.config) provCfg = r.config;
      if (inp) inp.value = "";
      provSaveLocalCache();
      provRender();
      toast("Key 已保存（独立凭证）");
      await provFetchOne(p.id, true);
    });
    portal.querySelector("#provEditKeyClearBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, key: "" }) });
      if (r?.config) provCfg = r.config;
      delete provSnapCache[p.id + ":" + p.activeAccountId];
      provSaveLocalCache();
      toast("已清除该账号 API Key");
      provRender();
      await provFetchOne(p.id, true);
    });
    portal.querySelector("#provEditBindCliBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      try {
        const r = await api("/api/cooperation/providers/bind-cli-slot", {
          method: "POST",
          body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId }),
        });
        if (r?.config) provCfg = r.config;
        if (r?.snapshot) provSnapCache[p.id + ":" + p.activeAccountId] = r.snapshot;
        provSaveLocalCache();
        toast("✓ 已绑定当前 CLI 登录态");
        provRender();
      } catch (err) {
        toast("绑定失败：" + (err?.message || err));
      }
    });
    portal.querySelector("#provEditCalSaveBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const label = (portal.querySelector("#provEditCalLabel")?.value || "").trim() || "周限额";
      const pctInp = portal.querySelector("#provEditCalPct");
      const pctRaw = (pctInp?.value || "").trim();
      const credRemRaw = (portal.querySelector("#provEditCredRem")?.value || "").trim();
      const credTotRaw = (portal.querySelector("#provEditCredTot")?.value || "").trim();
      const credUnit = (portal.querySelector("#provEditCredUnit")?.value || "").trim() || "积分";
      const hasPct = pctRaw !== "" && Number.isFinite(Number(pctRaw));
      const hasCred = credRemRaw !== "" && Number.isFinite(Number(credRemRaw));
      if (!hasPct && !hasCred) {
        toast("请填写「已用 %」或「剩余积分」");
        pctInp?.focus();
        return;
      }
      const reset = portal.querySelector("#provEditCalReset")?.value || "";
      const planEl = portal.querySelector("#provEditCalPlan");
      const plan = planEl ? (planEl.value || "").trim() : undefined;
      const secLabel = (portal.querySelector("#provEditCal2Label")?.value || "").trim() || "5h 窗口";
      const secPctRaw = (portal.querySelector("#provEditCal2Pct")?.value || "").trim();
      const secReset = portal.querySelector("#provEditCal2Reset")?.value || "";
      const payload = {
        providerId: p.id, accountId: p.activeAccountId, label,
        ...(hasPct ? { usedPercent: Number(pctRaw) } : {}),
        ...(hasCred ? { creditsRemaining: Number(credRemRaw), creditsTotal: credTotRaw !== "" ? Number(credTotRaw) : null, creditsUnit: credUnit } : {}),
        resetAt: reset ? new Date(reset).toISOString() : "",
        ...(plan !== undefined ? { plan } : {}),
      };
      if (secPctRaw !== "") {
        payload.secondaryLabel = secLabel;
        payload.secondaryUsedPercent = Number(secPctRaw) || 0;
        payload.secondaryResetAt = secReset ? new Date(secReset).toISOString() : "";
      }
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify(payload) });
      if (r?.config) provCfg = r.config;
      if (r?.snapshot) provSnapCache[p.id + ":" + p.activeAccountId] = r.snapshot;
      provSaveLocalCache();
      toast("已校准");
      provRender();
    });
    portal.querySelector("#provEditCalClearBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, clear: true }) });
      if (r?.config) provCfg = r.config;
      if (r?.snapshot) provSnapCache[p.id + ":" + p.activeAccountId] = r.snapshot;
      provSaveLocalCache();
      toast("已清除校准");
      provRender();
    });
    portal.querySelector("#provEditDelAcctBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      const curId = p.activeAccountId;
      await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: curId, key: "" }) }).catch(() => {});
      delete provSnapCache[p.id + ":" + curId];
      if (p.accounts.length > 1) {
        p.accounts = p.accounts.filter(a => a.id !== curId);
        p.activeAccountId = p.accounts[0].id;
        await provSave();
        await provFetchOne(p.id, true);
        toast("✓ 已删除当前账号");
      } else {
        const only = p.accounts[0];
        if (only) {
          only.label = "主账号";
          only.plan = p.id === "muse" ? "免费版" : "";
          delete only.calibration;
          delete only.fingerprint;
          delete only.slotRef;
          only.hasKey = false;
        }
        await provSave();
        await provFetchOne(p.id, true);
        toast("✓ 已清除当前账号与凭证");
      }
    });
    portal.querySelector("#provEditHideBtn")?.addEventListener("click", async () => {
      const p = provCfg.providers.find(x => x.id === provEditModalPid);
      if (!p) return;
      p.enabled = false;
      provEditModalPid = "";
      await provSave();
      toast("已从面板隐藏");
    });

    root.querySelectorAll("[data-prov-hide]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provHide;
      const t = provCfg.providers.find(y => y.id === pid);
      if (t) { t.enabled = false; provOpenMenuPid = ""; await provSave(); }
    });

    // Drawer checkbox enable/disable (query from portal since drawer is mounted on body)
    // Checking an unconfigured API-Key provider smoothly enters Step-2 Paste API Key (unified Magpie flow!)
    portal.querySelectorAll("[data-prov-enable]").forEach(c => {
      c.onchange = async () => {
        const id = c.dataset.provEnable;
        let target = provCfg.providers.find(y => y.id === id);
        const presetMeta = target || extraPresets.find(e => e.id === id) || presets.find(e => e.id === id);
        const hasConfiguredAcct = Boolean(
          target && Array.isArray(target.accounts) && target.accounts.some((a) => {
            if (a.hasKey || a.slotRef || a.fingerprint || a.calibration) return true;
            if (a.authType === "api_key") return false;
            const lbl = String(a.label || "").trim();
            return Boolean(lbl && lbl !== "主账号" && lbl !== "免费版" && !lbl.includes("···"));
          })
        );
        if (c.checked && presetMeta && !hasConfiguredAcct) {
          c.checked = false;
          const cap = provAuthCapFor(presetMeta);
          openAddModal({
            id: presetMeta.id,
            name: presetMeta.name || presetMeta.id,
            adapter: presetMeta.adapter || "manual",
            baseUrl: presetMeta.baseUrl || "",
            modeLabel: cap.modeLabel,
          });
          return;
        }
        if (!target && c.checked) {
          const ex = extraPresets.find(e => e.id === id) || presets.find(e => e.id === id);
          if (ex) {
            target = {
              ...ex, enabled: true, order: provCfg.providers.length + 1,
              activeAccountId: id + "-main",
              accounts: [{ id: id + "-main", label: "主账号", plan: "", authRef: "keychain:quota:" + id + "-main" }],
            };
            provCfg.providers.push(target);
          }
        } else if (target) {
          target.enabled = c.checked;
        }
        await provSave();
        if (c.checked) await provFetchOne(id, true);
      };
    });

    portal.querySelectorAll("[data-prov-del]").forEach(b => b.onclick = async (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      const id = b.dataset.provDel;
      if (id === "gemini") return;
      provCfg.providers = provCfg.providers.filter(y => y.id !== id);
      await provSave();
    });

    document.getElementById("provRequestToolBtn")?.addEventListener("click", () => {
      closeDrawer();
      if (typeof window.openToolRequestTicket === "function") {
        window.openToolRequestTicket("额度页 · 管理模型");
      } else {
        toast("请点击右上角「反馈/报告问题」提交新工具适配工单");
      }
    });

    document.getElementById("provExportBtn")?.addEventListener("click", () => {
      const exportData = { version: provCfg.version || 1, activeProviderId: provCfg.activeProviderId, providers: provCfg.providers };
      const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "providers.json"; a.click();
    });

    const imp = document.getElementById("provImportFile");
    if (imp) imp.onchange = async () => {
      const f = imp.files[0]; if (!f) return;
      try {
        const cfg = JSON.parse(await f.text());
        const r = await api("/api/cooperation/providers/import", { method: "POST", body: JSON.stringify({ config: cfg }) });
        provCfg = r.config; toast("配置已导入"); provRender(); provFetchAll();
      } catch { toast("导入失败：不是有效的 providers.json"); }
    };

    // Interactive Magpie-style hover crosshair + detail tooltip on trend plots
    root.querySelectorAll(".prov-trend-plot[data-trend-series]").forEach((plot) => {
      let parsed = null;
      try { parsed = JSON.parse(plot.dataset.trendSeries || "{}"); } catch {}
      const pts = Array.isArray(parsed?.pts) ? parsed.pts : [];
      if (!pts.length) return;
      const cursor = plot.querySelector(".prov-trend-cursor");
      const tip = plot.querySelector(".prov-trend-tip");
      if (!cursor || !tip) return;
      plot.addEventListener("mousemove", (ev) => {
        const rect = plot.getBoundingClientRect();
        if (!rect.width) return;
        const pct = Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100));
        let nearest = pts[0], bestDist = Math.abs(pts[0].xPct - pct);
        for (let i = 1; i < pts.length; i++) {
          const d = Math.abs(pts[i].xPct - pct);
          if (d < bestDist) { bestDist = d; nearest = pts[i]; }
        }
        cursor.style.display = "block";
        cursor.style.left = nearest.xPct + "%";
        const footLines = Array.isArray(parsed?.footer) ? parsed.footer : [];
        const footHtml = footLines.length
          ? '<div class="prov-tip-foot">' + footLines.map(l => '<div>' + esc(l) + '</div>').join("") + '</div>'
          : "";
        tip.innerHTML =
          '<div class="prov-tip-time">' + esc(nearest.time) + '</div>' +
          (nearest.rows || []).map(r =>
            '<div class="prov-tip-row"><span class="prov-tip-dot" style="background:' + r.color + ';"></span><span class="prov-tip-lbl">' + esc(r.label) + '</span><strong class="prov-tip-val">' + esc(r.val) + '</strong></div>'
          ).join("") +
          footHtml;
        tip.style.display = "block";
        const placeLeft = nearest.xPct > 56;
        tip.style.left = placeLeft ? "auto" : ("min(" + (nearest.xPct + 2) + "%, calc(100% - 160px))");
        tip.style.right = placeLeft ? ((100 - nearest.xPct + 2) + "%") : "auto";
      });
      plot.addEventListener("mouseleave", () => {
        cursor.style.display = "none";
        tip.style.display = "none";
      });
    });

    // Drag-and-drop reorder for both cards and table rows
    const orderedIds = orderedItems.map(x => x.id);
    root.querySelectorAll("[data-prov-drag]").forEach((el) => {
      el.addEventListener("dragstart", (ev) => {
        provDragId = el.dataset.provDrag || "";
        el.classList.add("is-dragging");
        try { ev.dataTransfer.effectAllowed = "move"; ev.dataTransfer.setData("text/plain", provDragId); } catch {}
      });
      el.addEventListener("dragend", () => {
        provDragId = "";
        root.querySelectorAll(".is-dragging, .is-drag-over").forEach(n => n.classList.remove("is-dragging", "is-drag-over"));
      });
      el.addEventListener("dragover", (ev) => {
        const targetId = el.dataset.provDrag || "";
        if (!provDragId || provDragId === targetId) return;
        ev.preventDefault();
        el.classList.add("is-drag-over");
      });
      el.addEventListener("dragleave", () => el.classList.remove("is-drag-over"));
      el.addEventListener("drop", (ev) => {
        ev.preventDefault();
        el.classList.remove("is-drag-over");
        const targetId = el.dataset.provDrag || "";
        if (!provDragId || !targetId || provDragId === targetId) return;
        const next = orderedIds.slice();
        const fromIdx = next.indexOf(provDragId);
        const toIdx = next.indexOf(targetId);
        if (fromIdx < 0 || toIdx < 0) return;
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        provSaveOrder(next);
        provDragId = "";
        provRender();
      });
    });

    // Card actions
    root.querySelectorAll("[data-prov-open-unofficial-settings]").forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      if (typeof window.__gcOpenUnofficialChannelSettings === "function") {
        window.__gcOpenUnofficialChannelSettings();
      }
    });
    root.querySelectorAll("[data-prov-refresh-all]").forEach(b => b.onclick = () => {
      provOpenMenuPid = "";
      provRender();
      if (typeof loadQuotaDashboard === "function") loadQuotaDashboard(true);
      provFetchAll({ showFeedback: true });
    });
    root.querySelectorAll("[data-builtin-switch-acct]").forEach(b => b.onclick = () => {
      provOpenAcctPopPid = "";
      const targetId = b.dataset.builtinSwitchAcct;
      const scope = b.dataset.builtinSwitchScope || "";
      if (targetId && typeof window.__gcSwitchQuotaAccount === "function") {
        window.__gcSwitchQuotaAccount(targetId, scope);
      }
    });
    root.querySelectorAll("[data-builtin-manage-acct]").forEach(b => b.onclick = () => {
      provOpenMenuPid = "";
      provOpenAcctPopPid = "";
      if (typeof window.__gcOpenQuotaAccountManager === "function") {
        window.__gcOpenQuotaAccountManager();
      }
    });
    root.querySelectorAll("[data-builtin-del-acct]").forEach(b => b.onclick = () => {
      provOpenMenuPid = "";
      const targetId = b.dataset.builtinDelAcct;
      const targetName = b.dataset.builtinDelName || targetId;
      if (targetId && typeof window.__gcDeleteQuotaAccount === "function") {
        window.__gcDeleteQuotaAccount(targetId, targetName, { skipConfirm: true });
      }
    });
    root.querySelectorAll("[data-prov-bind-cli]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provBindCli;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      provOpenMenuPid = "";
      try {
        const r = await api("/api/cooperation/providers/bind-cli-slot", {
          method: "POST",
          body: JSON.stringify({ providerId: pid, accountId: p.activeAccountId }),
        });
        if (r?.config) provCfg = r.config;
        if (r?.snapshot) provSnapCache[pid + ":" + p.activeAccountId] = r.snapshot;
        provSaveLocalCache();
        toast("✓ 已绑定当前 CLI 登录态");
        provRender();
      } catch (err) {
        toast("绑定失败：" + (err?.message || err));
      }
    });
    root.querySelectorAll("[data-prov-refresh]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provRefresh;
      provOpenMenuPid = "";
      provRender();
      toast("正在刷新…");
      await provFetchOne(pid, true);
      toast("✓ 已刷新");
    });
    root.querySelectorAll("[data-prov-muse-sync]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provMuseSync;
      const p = provCfg.providers.find(x => x.id === pid);
      const acct = p ? (p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0]) : null;
      provOpenMenuPid = "";
      toast("正在从 Muse.app 同步…");
      try {
        const res = await provApplyNativeMuseSync(p, acct, false);
        if (res && res.ok) {
          toast("✓ 已从 Muse.app 同步：已用 " + res.used_pct + "%");
        } else {
          toast(res?.hint || "同步 Muse.app 用量失败");
        }
      } catch (e) {
        toast("同步 Muse.app 用量失败：" + (e?.message || e));
      } finally {
        provRender();
      }
    });
    root.querySelectorAll("[data-prov-toggle-cal]").forEach(b => b.onclick = () => {
      const pid = b.dataset.provToggleCal;
      provOpenMenuPid = "";
      provExpandedOverrides.set(pid, true);
      if (provCalOpenSet.has(pid)) provCalOpenSet.delete(pid); else provCalOpenSet.add(pid);
      provRender();
    });
    root.querySelectorAll("[data-prov-toggle-key]").forEach(b => b.onclick = () => {
      const pid = b.dataset.provToggleKey;
      provOpenMenuPid = "";
      provExpandedOverrides.set(pid, true);
      if (provKeyEditOpenSet.has(pid)) provKeyEditOpenSet.delete(pid); else provKeyEditOpenSet.add(pid);
      provRender();
      root.querySelector('[data-prov-key-input="' + pid + '"]')?.focus();
    });
    root.querySelectorAll("[data-prov-acct]").forEach(b => b.onclick = async () => {
      provOpenAcctPopPid = "";
      const pid = b.dataset.provAcctPid;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      p.activeAccountId = b.dataset.provAcct;
      await provSave();
      await provFetchOne(pid);
    });
    root.querySelectorAll("[data-prov-add-acct]").forEach(b => b.onclick = () => {
      const pid = b.dataset.provAddAcct;
      provOpenMenuPid = "";
      provOpenAcctPopPid = "";
      provEditModalPid = pid;
      provRender();
      requestAnimationFrame(() => {
        portal.querySelector("#provEditNewAcctLabel")?.focus();
      });
    });
    root.querySelectorAll("[data-prov-cancel-acct]").forEach(b => b.onclick = () => {
      provAddAcctOpenSet.delete(b.dataset.provCancelAcct);
      provRender();
    });
    root.querySelectorAll("[data-prov-save-acct]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provSaveAcct;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      const label = (root.querySelector('[data-prov-new-acct-label="' + pid + '"]')?.value || "").trim();
      if (!label) { toast("请填写账号名称"); return; }
      if ((pid === "muse" || p.adapter === "muse_app") && p.accounts.length === 1 && (p.accounts[0].label === "主账号" || p.accounts[0].label === "免费版")) {
        p.accounts[0].label = label;
        p.activeAccountId = p.accounts[0].id;
      } else {
        const id = pid + "-" + Date.now().toString(36);
        p.accounts.push({ id, label, plan: "", authRef: "keychain:quota:" + id });
        p.activeAccountId = id;
      }
      provAddAcctOpenSet.delete(pid);
      await provSave();
      await provFetchOne(pid);
    });
    root.querySelectorAll("[data-prov-toggle-key-vis]").forEach(b => b.onclick = (ev) => {
      ev.preventDefault();
      const wrap = b.closest(".prov-key-input-wrap");
      const inp = wrap?.querySelector("input[data-prov-key-input]");
      if (!inp) return;
      const showing = inp.type === "text";
      inp.type = showing ? "password" : "text";
      b.innerHTML = showing ? PROV_ICO_EYE_SVG : PROV_ICO_EYE_OFF_SVG;
      b.classList.toggle("is-showing", !showing);
      inp.focus();
    });
    root.querySelectorAll("[data-prov-del-acct]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provDelAcct;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      provOpenMenuPid = "";
      provKeyEditOpenSet.delete(pid);
      provAddAcctOpenSet.delete(pid);
      provCalOpenSet.delete(pid);
      const curId = p.activeAccountId;
      await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: curId, key: "" }) }).catch(() => {});
      delete provSnapCache[pid + ":" + curId];
      if (p.accounts.length > 1) {
        p.accounts = p.accounts.filter(a => a.id !== curId);
        p.activeAccountId = p.accounts[0].id;
        await provSave();
        await provFetchOne(pid, true);
        toast("✓ 已删除当前账号");
      } else {
        const only = p.accounts[0];
        if (only) {
          only.label = "主账号";
          only.plan = pid === "muse" ? "免费版" : "";
          delete only.calibration;
          delete only.fingerprint;
          delete only.slotRef;
          only.hasKey = false;
        }
        await provSave();
        await provFetchOne(pid, true);
        toast("✓ 已清除当前账号与凭证");
      }
    });
    root.querySelectorAll("[data-prov-key-save]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provKeySave;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      const key = (root.querySelector('[data-prov-key-input="' + pid + '"]')?.value || "").trim();
      if (!key) { toast("请粘贴 API Key"); return; }
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: p.activeAccountId, key }) });
      provCfg = r.config;
      provKeyEditOpenSet.delete(pid);
      provAddAcctOpenSet.delete(pid);
      provSaveLocalCache();
      provRender();
      toast("Key 已保存（独立凭证）");
      await provFetchOne(pid, true);
    });
    root.querySelectorAll("[data-prov-key-clear]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provKeyClear;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      provOpenMenuPid = "";
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: p.activeAccountId, key: "" }) });
      provCfg = r.config;
      provKeyEditOpenSet.delete(pid);
      delete provSnapCache[pid + ":" + p.activeAccountId];
      provSaveLocalCache();
      toast("已清除该账号 API Key");
      provRender();
      await provFetchOne(pid, true);
    });
    root.querySelectorAll("[data-prov-cal-save]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provCalSave;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      const label = (root.querySelector('[data-prov-cal-label="' + pid + '"]')?.value || "").trim() || "周限额";
      const pctInp = root.querySelector('[data-prov-cal-pct="' + pid + '"]');
      const pctRaw = (pctInp?.value || "").trim();
      if (pctRaw === "" || !Number.isFinite(Number(pctRaw))) {
        toast("请先填写「已用 %」（0–100）");
        pctInp?.focus();
        return;
      }
      const reset = root.querySelector('[data-prov-cal-reset="' + pid + '"]')?.value || "";
      const planEl = root.querySelector('[data-prov-cal-plan="' + pid + '"]');
      const plan = planEl ? (planEl.value || "").trim() : undefined;
      const secLabel = (root.querySelector('[data-prov-cal2-label="' + pid + '"]')?.value || "").trim() || "5h 窗口";
      const secPctRaw = (root.querySelector('[data-prov-cal2-pct="' + pid + '"]')?.value || "").trim();
      const secReset = root.querySelector('[data-prov-cal2-reset="' + pid + '"]')?.value || "";
      const payload = {
        providerId: pid, accountId: p.activeAccountId, label,
        usedPercent: Number(pctRaw), resetAt: reset ? new Date(reset).toISOString() : "",
        ...(plan !== undefined ? { plan } : {}),
      };
      if (secPctRaw !== "") {
        payload.secondaryLabel = secLabel;
        payload.secondaryUsedPercent = Number(secPctRaw) || 0;
        payload.secondaryResetAt = secReset ? new Date(secReset).toISOString() : "";
      }
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify(payload) });
      provCfg = r.config;
      provSnapCache[pid + ":" + p.activeAccountId] = r.snapshot;
      provCalOpenSet.delete(pid);
      provSaveLocalCache();
      toast("已校准");
      provRender();
    });
    root.querySelectorAll("[data-prov-cal-clear]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provCalClear;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: p.activeAccountId, clear: true }) });
      provCfg = r.config;
      provSnapCache[pid + ":" + p.activeAccountId] = r.snapshot;
      provCalOpenSet.delete(pid);
      provSaveLocalCache();
      toast("已清除校准");
      provRender();
    });
  }

  document.addEventListener("click", (e) => {
    let changed = false;
    if (provOpenMenuPid && !e.target.closest?.(".prov-menu-wrap")) {
      provOpenMenuPid = "";
      changed = true;
    }
    if (provOpenAcctPopPid && !e.target.closest?.(".prov-acct-pop-wrap")) {
      provOpenAcctPopPid = "";
      changed = true;
    }
    if (changed) provRender();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && provEditModalPid) {
      provEditModalPid = "";
      provRender();
      return;
    }
    if (e.key === "Escape" && provAddModalOpen) {
      provAddModalOpen = false;
      provAddModalSubmitting = false;
      provRender();
      return;
    }
    if (e.key === "Escape" && provDrawerOpen && !provDrawerClosing) {
      document.getElementById("provDrawerClose")?.click();
      return;
    }
    if (e.key === "Escape" && (provOpenMenuPid || provOpenAcctPopPid)) {
      provOpenMenuPid = "";
      provOpenAcctPopPid = "";
      provRender();
    }
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", provLoad); else provLoad();
  setInterval(() => {
    if (!document.hidden && document.getElementById("view-quota")?.classList.contains("active")) {
      provAutoRefreshAll();
    }
  }, PROV_AUTO_REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && document.getElementById("view-quota")?.classList.contains("active") && (Date.now() - provLastRefreshAt) >= PROV_AUTO_REFRESH_MS) {
      provAutoRefreshAll();
    }
  });
  document.querySelector('.tab-btn[data-tab="quota"]')?.addEventListener("click", () => {
    if ((Date.now() - provLastRefreshAt) >= PROV_AUTO_REFRESH_MS) {
      provAutoRefreshAll();
    }
  });
`;
