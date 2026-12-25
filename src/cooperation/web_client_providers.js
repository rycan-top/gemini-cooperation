// Cooperation Panel client script part: multi-provider quota panel (Magpie-aligned).
// Concatenated verbatim inside a single <script> by web_html.js; order matters (after core).
export const CLIENT_SCRIPT_PART = `
  // ===== MULTI-PROVIDER QUOTA PANEL (MAGPIE-ALIGNED CARDS, TABLE, PACE, TREND & DRAWER) =====
  let provCfg = null, provDrawerOpen = false, provScanLoading = false;
  let provNewAdapterVal = "manual";
  let provMuseAutoSynced = false;
  let provAutoRefreshing = false;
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
  let provOpenMenuPid = "";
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
    const agyPools = Array.isArray(d.agy_pools) && d.agy_pools.length
      ? d.agy_pools
      : (Array.isArray(d.pools) ? d.pools.filter((p) => p.pool === "agy_gemini_weekly" || p.pool === "agy_claude_5h") : []);
    if (agyPools.length) {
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
        name: "Antigravity 额度",
        plan: d.account?.is_live ? "官方直连" : "账号快照",
        sourceLabel: "Antigravity IDE / CLI（含内置 Claude）",
        updatedAt: d.fetched_at || "",
        windows: mergedWins,
        families: mergedFamilies,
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
        name: "Gemini App",
        plan: d.account?.tier || "官方双周期",
        brand: { ch: "G", bg: "#1a73e8" },
        sourceLabel: gem.silent_channel?.label || "Gemini.app 同步",
        updatedAt: gem.synced_at || d.fetched_at || "",
        windows: wins,
        credits: gem.ai_credits_remaining,
        turns: { today: gem.turns_today || 0, h5: gem.turns_5h || 0, d7: gem.turns_7d || 0, d30: gem.turns_30d || 0 },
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
      : '<div class="card-meta">正在等待后台自动同步官方双周期百分比…</div>';

    const trendHtml = wins.length ? provRenderWindowsTrendHtml(hist, wins) : "";
    const extraHtml = item.turns
      ? '<div class="prov-mini-stats">今日 ' + item.turns.today + ' · 5h ' + item.turns.h5 + ' · 7天 ' + item.turns.d7 + ' · 30天 ' + item.turns.d30 + (item.credits != null ? (' · AI 点数 ' + esc(item.credits)) : '') + '</div>'
      : (item.families?.length ? '<div class="prov-mini-stats">包含模型：' + esc(item.families.slice(0, 4).join(" · ")) + (item.families.length > 4 ? (' 等 ' + item.families.length + ' 个') : '') + '</div>' : '');

    return '<div class="prov-card" draggable="true" data-prov-drag="' + esc(item.id) + '" data-prov-card="' + esc(item.id) + '">' +
      '<div class="prov-card-head">' +
        provBrandIconHtml(item.id, item.name) +
        '<span class="prov-card-name">' + esc(item.name) + '</span>' +
        (item.plan ? '<span class="prov-plan-pill">' + esc(item.plan) + '</span>' : '') +
        '<span class="prov-head-spacer"></span>' +
        '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-collapse="' + esc(item.id) + '" title="折叠为环形图">⌃</button>' +
      '</div>' +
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
    minimax: "minimax-color.svg",
    qwen: "qwen-color.svg",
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
  function provGetFoldOpen() {
    try { if (typeof getQuotaFoldOpen === "function") return getQuotaFoldOpen("providers", true); } catch {}
    return true;
  }
  function provSetFoldOpen(isOpen) {
    try { if (typeof setQuotaFoldOpen === "function") setQuotaFoldOpen("providers", Boolean(isOpen)); } catch {}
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
      provSaveLocalCache();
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

  async function provSave() {
    const payload = { version: provCfg.version || 1, activeProviderId: provCfg.activeProviderId, providers: provCfg.providers };
    const r = await api("/api/cooperation/providers/config", { method: "POST", body: JSON.stringify({ config: payload }) });
    provCfg = r.config; provSaveLocalCache(); provRender();
  }

  async function provFetchOne(providerId) {
    if (!provCfg) return;
    const p = provExternalProviders().find(x => x.id === providerId);
    if (!p) return;
    const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
    if (!acct) return;
    const key = provCacheKey(p, acct);
    try {
      const r = await api("/api/cooperation/providers/quota", {
        method: "POST",
        body: JSON.stringify({ providerId: p.id, accountId: acct.id }),
      });
      if (key && r?.snapshot) provSnapCache[key] = r.snapshot;
      if (key && Array.isArray(r?.history)) provHistCache[key] = r.history;
      provLastRefreshAt = Date.now();
      provSaveLocalCache();
    } catch {}
    if (!provIsUserEditing()) provRender();
  }

  async function provFetchAll() {
    if (!provCfg) return;
    const enabled = provExternalProviders().filter(x => x.enabled);
    if (!enabled.length) return;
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
      } catch {}
    }));
    const museProv = enabled.find(x => x.id === "muse" || x.adapter === "muse_app");
    if (museProv && !provMuseAutoSynced && window.webkit?.messageHandlers?.syncMuseAppQuota) {
      const museAcct = museProv.accounts.find(a => a.id === museProv.activeAccountId) || museProv.accounts[0];
      if (museAcct && !museAcct.calibration) {
        provMuseAutoSynced = true;
        callNativeSyncMuseQuota(museAcct.id, true).then(async (res) => {
          if (res?.ok) {
            const fresh = await api("/api/cooperation/providers").catch(() => null);
            if (fresh?.config) provCfg = fresh.config;
            await provFetchOne(museProv.id);
          }
        }).catch(() => {});
      }
    }
    provLastRefreshAt = Date.now();
    provSaveLocalCache();
    if (!provIsUserEditing()) provRender();
  }

  function provIsUserEditing() {
    if (provDrawerOpen || provOpenMenuPid || provAddAcctOpenSet.size > 0 || provKeyEditOpenSet.size > 0 || provCalOpenSet.size > 0) return true;
    const root = provRoot();
    const el = document.activeElement;
    return Boolean(root && el && root.contains(el) && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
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
        if (museAcct) await callNativeSyncMuseQuota(museAcct.id, true).catch(() => {});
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
    provScanStatus = { kind: "loading", text: "正在扫描本机已安装的 AI CLI 与桌面工具…" };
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
      const detectedCount = Array.isArray(res?.items) ? res.items.filter(x => x.detected).length : 0;
      const nowStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      provScanStatus = {
        kind: "ok",
        text: "扫描完成 · 本机检出 " + detectedCount + " 个已安装工具（" + nowStr + "）",
      };
      if (typeof window.refreshLocalAgents === "function") {
        window.refreshLocalAgents(true, false).catch?.(() => {});
      }
      toast(detectedCount > 0
        ? ("✓ 扫描完成：本机检测到 " + detectedCount + " 个已安装工具")
        : "扫描完成：未检测到已安装的外部模型软件");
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
    if (!snap) return p.adapter === "balance_api" ? "API Key" : "手动校准";
    if (snap.source === "codex_local") return "~/.codex/auth.json";
    if (snap.source === "claude_local") return "~/.claude";
    if (snap.source === "opencode_local") return "~/.local/share/opencode/auth.json";
    if (snap.source === "opencode_go") return "OpenCode Go API";
    if (snap.source === "muse_app_ax") return "Muse.app 同步";
    if (snap.source === "balance_api") return "官方余额 API";
    if (snap.source === "manual_sync") return "手动校准";
    if (snap.source === "local_detected") return "本机已检测";
    return "手动校准";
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
    const supportsKey = p.adapter === "balance_api" || isOpenCode;

    // Collapsed Magpie ring / balance tile
    if (isCollapsed && !addAcctOpen && !keyEditOpen && !calOpen) {
      let rightVisual = '<span class="card-meta">未配置</span>';
      let subText = provSourceLabel(snap, p);
      if (snap?.error) {
        rightVisual = '<span class="prov-ring-err">异常</span>';
        subText = snap.error;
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
    // Header: brand icon + name + plan pill + collapse toggle + overflow menu
    card += '<div class="prov-card-head">' +
      provBrandIconHtml(pid, p.name) +
      '<span class="prov-card-name">' + esc(p.name) + '</span>' +
      (planDisp ? '<span class="prov-plan-pill">' + esc(planDisp) + '</span>' : '') +
      '<span class="prov-head-spacer"></span>' +
      '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-collapse="' + esc(pid) + '" title="' + (isCollapsed ? "展开详情" : "折叠详情") + '">' + (isCollapsed ? "⌄" : "⌃") + '</button>' +
      '<div class="prov-menu-wrap">' +
        '<button type="button" class="btn xs ghost prov-ico-btn" data-prov-menu-btn="' + esc(pid) + '" title="更多操作">⋯</button>' +
        '<div class="prov-menu-pop' + (provOpenMenuPid === pid ? ' is-open' : '') + '">' +
          (isMuse && hasNativeMuseBridge
            ? '<button type="button" class="prov-menu-item" data-prov-muse-sync="' + esc(pid) + '">立即同步 Muse.app</button>'
            : '<button type="button" class="prov-menu-item" data-prov-refresh="' + esc(pid) + '">立即刷新</button>') +
          (!isPureBalance ? '<button type="button" class="prov-menu-item" data-prov-toggle-cal="' + esc(pid) + '">' + (calOpen ? "收起校准" : "手动校准") + '</button>' : '') +
          (supportsKey ? '<button type="button" class="prov-menu-item" data-prov-toggle-key="' + esc(pid) + '">' + (acct.hasKey ? "修改 / 清除 Key" : "配置 API Key") + '</button>' : '') +
          '<button type="button" class="prov-menu-item" data-prov-add-acct="' + esc(pid) + '">＋ 添加账号</button>' +
          (p.accounts.length > 1 ? '<button type="button" class="prov-menu-item is-danger" data-prov-del-acct="' + esc(pid) + '">删除当前账号</button>' : '') +
          '<button type="button" class="prov-menu-item is-danger" data-prov-hide="' + esc(pid) + '">从面板隐藏</button>' +
        '</div>' +
      '</div>' +
    '</div>';

    // Multi-account switcher (compact pills only when >1 account)
    if (!isCollapsed && p.accounts.length > 1) {
      card += '<div class="prov-acct-strip">' +
        p.accounts.map(a => '<button type="button" class="prov-acct-pill' + (a.id === acct.id ? ' is-active' : '') + '" data-prov-acct-pid="' + esc(pid) + '" data-prov-acct="' + esc(a.id) + '">' + fmtAcctLabel(a) + '</button>').join("") +
      '</div>';
    }

    if (!isCollapsed && addAcctOpen) {
      card += '<div class="prov-inline-form">' +
        '<input data-prov-new-acct-label="' + esc(pid) + '" type="text" placeholder="账号名称（如 个人号）" style="flex:1;min-width:100px;">' +
        '<input data-prov-new-acct-plan="' + esc(pid) + '" type="text" placeholder="档位" style="width:76px;">' +
        '<button type="button" class="btn xs primary" data-prov-save-acct="' + esc(pid) + '">添加</button>' +
        '<button type="button" class="btn xs ghost" data-prov-cancel-acct="' + esc(pid) + '">取消</button>' +
      '</div>';
    }

    // Main body
    if (!isCollapsed) {
      if (snap?.error) {
        card += '<div class="prov-err-box">' +
          '<span><b>暂时无法获取额度</b>：' + esc(snap.error) + '</span>' +
          '<button type="button" class="btn xs ghost" data-prov-refresh="' + esc(pid) + '">重试</button>' +
        '</div>';
      }

      if (isPureBalance) {
        if (!acct.hasKey) {
          card += '<div class="prov-key-inline">' +
            '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="粘贴 ' + esc(p.name) + ' API Key 查询余额">' +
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
          card += '<div class="card-meta">' + esc(snap?.note || "正在查询余额…") + '</div>';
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
                  '<span class="prov-win-lbl">' + esc(w.label || "周期") + '</span>' +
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
            '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="粘贴 OpenCode Go API Key（或本地 opencode auth login）">' +
            '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          '</div>';
        } else if (!snap?.error) {
          card += '<div class="card-meta">' + esc(snap?.note || "暂无数据，点右上角 ⋯ 手动校准或配置 Key") + '</div>';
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
          '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="输入新的 API Key" style="flex:1;min-width:0;">' +
          '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          (acct.hasKey ? '<button type="button" class="btn xs danger" data-prov-key-clear="' + esc(pid) + '">清除</button>' : '') +
          '<button type="button" class="btn xs ghost" data-prov-toggle-key="' + esc(pid) + '">取消</button>' +
        '</div>';
      }

      // Calibration form (when toggled from ⋯ menu)
      if (!isPureBalance && calOpen) {
        card += '<div class="prov-cal-panel">' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
            '<input data-prov-cal-label="' + esc(pid) + '" type="text" placeholder="主周期名" value="' + esc(cal.label || "周限额") + '" style="width:82px;">' +
            '<input data-prov-cal-pct="' + esc(pid) + '" type="number" min="0" max="100" placeholder="已用 %" value="' + (cal.usedPercent !== undefined ? esc(String(cal.usedPercent)) : "") + '" style="width:70px;">' +
            '<input data-prov-cal-reset="' + esc(pid) + '" type="datetime-local" value="' + esc(provToLocalInputValue(cal.resetAt)) + '" style="flex:1;min-width:136px;">' +
            '<input data-prov-cal-plan="' + esc(pid) + '" type="text" placeholder="档位" value="' + esc(acct.plan || "") + '" style="width:76px;">' +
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
    card += '<div class="prov-card-foot">' +
      '<span class="prov-foot-src">' + footSrc + footAcct + '</span>' +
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
        return '<tr class="prov-tbl-row' + (isExpanded ? ' is-expanded' : '') + '" draggable="true" data-prov-drag="' + esc(item.id) + '" data-prov-tbl-toggle="' + esc(item.id) + '">' +
          '<td class="prov-tbl-model"><div class="prov-tbl-model-cell"><span class="prov-drag-grip" title="拖拽调整顺序">⋮⋮</span>' + chevron + provBrandIconHtml(item.id, item.name, "sm") + '<strong class="prov-tbl-name">' + esc(item.name) + '</strong></div></td>' +
          '<td class="prov-tbl-muted">' + esc(item.plan || "—") + '</td>' +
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
      return '<tr class="prov-tbl-row' + (isExpanded ? ' is-expanded' : '') + '" draggable="true" data-prov-drag="' + esc(p.id) + '" data-prov-tbl-toggle="' + esc(p.id) + '">' +
        '<td class="prov-tbl-model"><div class="prov-tbl-model-cell"><span class="prov-drag-grip" title="拖拽调整顺序">⋮⋮</span>' + chevron + provBrandIconHtml(p.id, p.name, "sm") + '<strong class="prov-tbl-name">' + esc(p.name) + '</strong></div></td>' +
        '<td class="prov-tbl-muted">' + (snap?.plan || acct?.plan ? esc(snap?.plan || acct?.plan) : provMaskHtml(acct?.label || "—")) + '</td>' +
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
    "moonshot", "kimi-code", "zhipu", "minimax", "qwen",
  ]);

  function provCategoryOf(it) {
    return PROV_VENDOR_IDS.has(it.id) ? "vendor" : "relay";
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
    const detectedItems = allItems.filter(it => it.detected);
    const otherItems = allItems.filter(it => !it.detected);
    const enabledCount = allItems.filter(it => it.enabled).length;

    const renderChip = (it) => {
      const tip = [it.sources.join(" · "), it.quotaMode].filter(Boolean).join(" — ");
      return '<label class="prov-drawer-chip' + (it.enabled ? ' is-on' : '') + '" title="' + esc(tip) + '">' +
        '<input type="checkbox" data-prov-enable="' + esc(it.id) + '"' + (it.enabled ? " checked" : "") + ' />' +
        provBrandIconHtml(it.id, it.name, "xs") +
        '<span>' + esc(it.name) + '</span>' +
        (it.isCustom ? '<button type="button" class="prov-chip-del" data-prov-del="' + esc(it.id) + '" title="删除自定义厂商">×</button>' : '') +
      '</label>';
    };

    const renderSubGroups = (items) => {
      const vendors = items.filter(it => provCategoryOf(it) === "vendor");
      const relays = items.filter(it => provCategoryOf(it) === "relay");
      let out = "";
      if (vendors.length) {
        out += '<div class="prov-drawer-subsec"><h5><strong>供应商</strong><span>模型厂商的 API</span></h5><div class="prov-drawer-chips">' + vendors.map(renderChip).join("") + '</div></div>';
      }
      if (relays.length) {
        out += '<div class="prov-drawer-subsec"><h5><strong>中转</strong><span>一个密钥，多家模型</span></h5><div class="prov-drawer-chips">' + relays.map(renderChip).join("") + '</div></div>';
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
      : '<div class="prov-drawer-scan-bar is-idle"><span>新装了 AI 工具？点右上角「↻ 扫描本机」立即刷新识别。</span></div>';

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
            '<h4>本机已检测到 · ' + detectedItems.length + '</h4>' +
            '<div class="prov-drawer-sec-note">与 MCP「多智能体协同」共用同一套扫描：此处勾选控制看额度，派单页开关控制能否派活。</div>' +
            (detectedItems.length
              ? renderSubGroups(detectedItems)
              : '<div class="prov-drawer-sec-note">暂未检测到已安装的 AI 工具，可点右上角「↻ 扫描本机」重试。</div>') +
          '</div>' +
          (otherItems.length
            ? '<div class="prov-drawer-sec">' +
                '<h4>本机未检测到 · ' + otherItems.length + '</h4>' +
                renderSubGroups(otherItems) +
              '</div>'
            : '') +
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

  function provRender() {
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

    // Magpie-aligned toolbar
    html += '<div class="prov-toolbar">' +
      '<div class="prov-toolbar-left">' +
        '<span class="card-meta">' + (provLastRefreshAt ? ("更新于 " + esc(provFormatLocalHm(new Date(provLastRefreshAt).toISOString()))) : (totalModels + " 个模型")) + '</span>' +
      '</div>' +
      '<div class="prov-toolbar-right">' +
        '<div class="style-seg" role="group" aria-label="展开形态">' +
          '<button type="button" class="style-seg-btn' + (provCardStyle === "rings" ? " active" : "") + '" data-prov-style="rings" title="折叠为 Magpie 环形圈（点击单卡可展开进度条）">环形</button>' +
          '<button type="button" class="style-seg-btn' + (provCardStyle === "bars" ? " active" : "") + '" data-prov-style="bars" title="全部展开为进度条与走势图">进度条</button>' +
        '</div>' +
        '<div class="style-seg" role="group" aria-label="走势范围">' +
          '<button type="button" class="style-seg-btn' + (provTrendRange === "cycle" ? " active" : "") + '" data-prov-trend="cycle">本周期</button>' +
          '<button type="button" class="style-seg-btn' + (provTrendRange === "7d" ? " active" : "") + '" data-prov-trend="7d">7天</button>' +
          '<button type="button" class="style-seg-btn' + (provTrendRange === "30d" ? " active" : "") + '" data-prov-trend="30d">30天</button>' +
        '</div>' +
        '<button type="button" class="btn xs' + (provMaskAccounts ? " primary" : " ghost") + '" id="provMaskBtn" title="隐藏邮箱与账号名">账号打码</button>' +
        '<div class="style-seg" role="group" aria-label="视图切换">' +
          '<button type="button" class="style-seg-btn' + (provViewMode === "cards" ? " active" : "") + '" data-prov-view="cards">卡片</button>' +
          '<button type="button" class="style-seg-btn' + (provViewMode === "table" ? " active" : "") + '" data-prov-view="table">表格</button>' +
        '</div>' +
        '<button type="button" class="btn xs" id="provDrawerBtn">＋ 管理模型</button>' +
        '<button type="button" class="btn xs ghost" id="provRefreshAllBtn" title="刷新全部模型额度">↻</button>' +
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
    portal.innerHTML = provRenderDrawerHtml(extProviders, extraPresets, detectedById, presetIds);
    provHideLegacy();
    setTimeout(provHideLegacy, 800);

    // Bindings
    const provFoldEl = root.querySelector('details[data-quota-fold="providers"]');
    if (provFoldEl) provFoldEl.addEventListener("toggle", () => provSetFoldOpen(provFoldEl.open));

    const openDrawer = () => { provDrawerOpen = true; provOpenMenuPid = ""; provRender(); };
    const closeDrawer = () => { provDrawerOpen = false; provRender(); };
    document.getElementById("provDrawerBtn")?.addEventListener("click", openDrawer);
    document.getElementById("provEmptyAdd")?.addEventListener("click", openDrawer);
    document.getElementById("provDrawerMask")?.addEventListener("click", closeDrawer);
    document.getElementById("provDrawerClose")?.addEventListener("click", closeDrawer);
    document.getElementById("provDrawerDone")?.addEventListener("click", closeDrawer);
    document.getElementById("provScanBtn")?.addEventListener("click", provScanLocalSoftware);
    document.getElementById("provRefreshAllBtn")?.addEventListener("click", () => {
      if (typeof loadQuotaDashboard === "function") loadQuotaDashboard(true);
      provFetchAll();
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
      provOpenMenuPid = provOpenMenuPid === pid ? "" : pid;
      provRender();
    });
    root.querySelectorAll("[data-prov-hide]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provHide;
      const t = provCfg.providers.find(y => y.id === pid);
      if (t) { t.enabled = false; provOpenMenuPid = ""; await provSave(); }
    });

    // Drawer checkbox enable/disable (query from portal since drawer is mounted on body)
    portal.querySelectorAll("[data-prov-enable]").forEach(c => {
      c.onchange = async () => {
        const id = c.dataset.provEnable;
        let target = provCfg.providers.find(y => y.id === id);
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
        if (c.checked) await provFetchOne(id);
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
    root.querySelectorAll("[data-prov-refresh-all]").forEach(b => b.onclick = () => {
      if (typeof loadQuotaDashboard === "function") loadQuotaDashboard(true);
      provFetchAll();
    });
    root.querySelectorAll("[data-prov-refresh]").forEach(b => b.onclick = () => {
      provOpenMenuPid = "";
      provFetchOne(b.dataset.provRefresh);
    });
    root.querySelectorAll("[data-prov-muse-sync]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provMuseSync;
      const p = provCfg.providers.find(x => x.id === pid);
      provOpenMenuPid = "";
      toast("正在从 Muse.app 同步…");
      try {
        const res = await callNativeSyncMuseQuota(p?.activeAccountId || "", false);
        if (res && res.ok) {
          const fresh = await api("/api/cooperation/providers");
          provCfg = fresh.config;
          await provFetchOne(pid);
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
      provExpandedOverrides.set(pid, true);
      if (provAddAcctOpenSet.has(pid)) provAddAcctOpenSet.delete(pid); else provAddAcctOpenSet.add(pid);
      provRender();
      root.querySelector('[data-prov-new-acct-label="' + pid + '"]')?.focus();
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
      const plan = (root.querySelector('[data-prov-new-acct-plan="' + pid + '"]')?.value || "").trim();
      const id = pid + "-" + Date.now().toString(36);
      p.accounts.push({ id, label, plan, authRef: "keychain:quota:" + id });
      p.activeAccountId = id;
      provAddAcctOpenSet.delete(pid);
      await provSave();
      await provFetchOne(pid);
    });
    root.querySelectorAll("[data-prov-del-acct]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provDelAcct;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p || p.accounts.length <= 1) return;
      provOpenMenuPid = "";
      const curId = p.activeAccountId;
      await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: curId, key: "" }) }).catch(() => {});
      delete provSnapCache[pid + ":" + curId];
      p.accounts = p.accounts.filter(a => a.id !== curId);
      p.activeAccountId = p.accounts[0].id;
      await provSave();
      await provFetchOne(pid);
    });
    root.querySelectorAll("[data-prov-key-save]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provKeySave;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      const key = (root.querySelector('[data-prov-key-input="' + pid + '"]')?.value || "").trim();
      if (!key) return;
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: p.activeAccountId, key }) });
      provCfg = r.config;
      provKeyEditOpenSet.delete(pid);
      toast("Key 已保存（独立凭证）");
      await provFetchOne(pid);
    });
    root.querySelectorAll("[data-prov-key-clear]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provKeyClear;
      const p = provCfg.providers.find(x => x.id === pid);
      if (!p) return;
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: p.activeAccountId, key: "" }) });
      provCfg = r.config;
      provKeyEditOpenSet.delete(pid);
      delete provSnapCache[pid + ":" + p.activeAccountId];
      toast("已清除该账号 API Key");
      provRender();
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
      const plan = (root.querySelector('[data-prov-cal-plan="' + pid + '"]')?.value || "").trim();
      const secLabel = (root.querySelector('[data-prov-cal2-label="' + pid + '"]')?.value || "").trim() || "5h 窗口";
      const secPctRaw = (root.querySelector('[data-prov-cal2-pct="' + pid + '"]')?.value || "").trim();
      const secReset = root.querySelector('[data-prov-cal2-reset="' + pid + '"]')?.value || "";
      const payload = {
        providerId: pid, accountId: p.activeAccountId, label,
        usedPercent: Number(pctRaw), resetAt: reset ? new Date(reset).toISOString() : "", plan,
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
    if (provOpenMenuPid && !e.target.closest?.(".prov-menu-wrap")) {
      provOpenMenuPid = "";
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
