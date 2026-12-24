// Cooperation Panel client script part: multi-provider quota panel.
// Concatenated verbatim inside a single <script> by web_html.js; order matters (after core).
export const CLIENT_SCRIPT_PART = `
  // ===== MULTI-PROVIDER QUOTA PANEL (STRUCTURED CHECKBOX PICKER + 2-COL CARDS) =====
  let provCfg = null, provPickerOpen = false, provScanLoading = false;
  let provNewAdapterVal = "manual";
  let provMuseAutoSynced = false;
  let provAutoRefreshing = false;
  let provLastRefreshAt = 0;
  const PROV_AUTO_REFRESH_MS = 60000;
  const provSnapCache = Object.create(null);
  const provAddAcctOpenSet = new Set();
  const provKeyEditOpenSet = new Set();
  const provCalOpenSet = new Set();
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
  function provCountdown(resetAt) {
    const t = Date.parse(resetAt); if (!t) return "";
    const ms = t - Date.now(); if (ms <= 0) return "已到重置时间";
    const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), m = Math.floor(ms % 36e5 / 6e4);
    return "还剩 " + (d ? d + " 天 " : "") + h + " 小时" + (d ? "" : " " + m + " 分钟");
  }
  function provToLocalInputValue(iso) {
    const t = Date.parse(iso); if (!Number.isFinite(t)) return "";
    const d = new Date(t - new Date().getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  }
  const PROV_ACCENTS = ["ok", "purple", "green"];
  function provBarColor(remPct, accent = "ok") {
    if (remPct <= 15) return "var(--q-danger,#d16969)";
    if (remPct <= 40) return "var(--q-warn,#d9884e)";
    if (accent === true || accent === "purple") return "var(--q-purple,#957cc4)";
    if (accent === "green") return "var(--q-green,#73a362)";
    return "var(--q-ok,#689bc9)";
  }
  function provBarGrad(remPct, accent = "ok") {
    if (remPct <= 15) return "var(--q-danger-grad,#e39595)";
    if (remPct <= 40) return "var(--q-warn-grad,#e8b180)";
    if (accent === true || accent === "purple") return "var(--q-purple-grad,#c2ade8)";
    if (accent === "green") return "var(--q-green-grad,#aed396)";
    return "var(--q-ok-grad,#9dc4e8)";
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
  function provGetFoldOpen() {
    try {
      if (typeof getQuotaFoldOpen === "function") return getQuotaFoldOpen("providers", true);
    } catch {}
    return true;
  }
  function provSetFoldOpen(isOpen) {
    try {
      if (typeof setQuotaFoldOpen === "function") setQuotaFoldOpen("providers", Boolean(isOpen));
    } catch {}
  }
  function provGetCardFoldOpen(pid) {
    try {
      if (typeof getQuotaFoldOpen === "function") return getQuotaFoldOpen("prov_card_" + pid, false);
    } catch {}
    return false;
  }
  function provSetCardFoldOpen(pid, isOpen) {
    try {
      if (typeof setQuotaFoldOpen === "function") setQuotaFoldOpen("prov_card_" + pid, Boolean(isOpen));
    } catch {}
  }
  function provSaveLocalCache() {
    try {
      localStorage.setItem("gc_providers_cache_v1", JSON.stringify({ cfg: provCfg, snapCache: provSnapCache }));
    } catch {}
  }
  function provHydrateLocalCache() {
    try {
      const raw = localStorage.getItem("gc_providers_cache_v1");
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed?.cfg && Array.isArray(parsed.cfg.providers)) {
        provCfg = parsed.cfg;
        if (parsed.snapCache && typeof parsed.snapCache === "object") {
          Object.assign(provSnapCache, parsed.snapCache);
        }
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
    if (provPickerOpen || provAddAcctOpenSet.size > 0 || provKeyEditOpenSet.size > 0 || provCalOpenSet.size > 0) return true;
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
        if (museAcct) {
          await callNativeSyncMuseQuota(museAcct.id, true).catch(() => {});
        }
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
    provScanLoading = true;
    provPickerOpen = true;
    provRender();
    try {
      const res = await api("/api/cooperation/providers/scan");
      if (res?.config) {
        provCfg = res.config;
        provSaveLocalCache();
      }
      const detectedCount = Array.isArray(res?.items) ? res.items.filter(x => x.detected).length : 0;
      toast(detectedCount > 0
        ? ("✓ 扫描完成：检测到 " + detectedCount + " 个本机软件/配置，勾选即可在下方以卡片展示")
        : "扫描完成：未检测到已安装的外部模型软件，可手动勾选或添加");
    } catch (err) {
      toast("扫描本机软件失败：" + (err?.message || err));
    } finally {
      provScanLoading = false;
      provRender();
    }
  }

  function provSourceBadgeHtml(snap, p) {
    if (!snap) return "";
    if (snap.source === "codex_local") return '<span class="tag-quiet"><span class="ink-dot ok"></span>本机 ~/.codex</span>';
    if (snap.source === "claude_local") return '<span class="tag-quiet"><span class="ink-dot ok"></span>本机 ~/.claude</span>';
    if (snap.source === "muse_app_ax") return '<span class="tag-quiet"><span class="ink-dot ok"></span>Muse.app 同步</span>';
    if (snap.source === "balance_api" && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
      return '<span class="tag-quiet"><span class="ink-dot ok"></span>官方余额 API</span>';
    }
    if (snap.source === "manual_sync") return '<span class="tag-quiet"><span class="ink-dot accent"></span>手动校准</span>';
    if (snap.source === "local_detected") return '<span class="tag-quiet"><span class="ink-dot ok"></span>本机已检测</span>';
    if (p.adapter === "balance_api") return '<span class="tag-quiet">余额 API / 校准</span>';
    return '<span class="tag-quiet">手动校准</span>';
  }

  function provRenderCardHtml(p, vaultLabel, cardIdx = 0) {
    const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
    if (!acct) return "";
    const pid = p.id;
    const snap = provSnapCache[provCacheKey(p, acct)] || null;
    const isPureBalance = pid === "deepseek" || pid === "moonshot";
    const isMuse = pid === "muse" || p.adapter === "muse_app";
    const hasNativeMuseBridge = Boolean(window.webkit?.messageHandlers?.syncMuseAppQuota);
    const wins = Array.isArray(snap?.windows) ? snap.windows : [];
    const w = wins[0] || null;
    const w2 = wins[1] || null;
    const usedPct = w ? Math.min(100, Math.max(0, Number(w.usedPercent) || 0)) : null;
    const remPct = usedPct !== null ? Math.max(0, Math.round((100 - usedPct) * 10) / 10) : null;
    const cal = acct.calibration || {};
    const secCal = cal.secondaryWindow || {};
    const planDisp = snap?.plan || acct.plan || "";
    const addAcctOpen = provAddAcctOpenSet.has(pid);
    const keyEditOpen = provKeyEditOpenSet.has(pid);
    const calOpen = provCalOpenSet.has(pid);
    const primaryAccent = PROV_ACCENTS[cardIdx % PROV_ACCENTS.length];
    const secondaryAccent = PROV_ACCENTS[(cardIdx + 1) % PROV_ACCENTS.length];

    const fmtAcctPillLabel = (a) => {
      const lbl = String(a.label || "").trim();
      const pln = String(a.plan || "").trim();
      if (!pln || pln.toLowerCase() === lbl.toLowerCase()) return lbl || pln || "主账号";
      return lbl + " · " + pln;
    };

    let card = '<div class="quota-card" data-prov-card="' + esc(pid) + '">';
    // Clean tile header: name + plan + source badge + refresh/sync button
    card += '<div class="quota-card-head">' +
      '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">' +
        '<span class="quota-card-title">' + esc(p.name) + '</span>' +
        (planDisp ? '<span class="card-meta" style="font-weight:500;">' + esc(planDisp) + '</span>' : '') +
        provSourceBadgeHtml(snap, p) +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">' +
        (isMuse && hasNativeMuseBridge
          ? '<button type="button" class="btn xs primary" data-prov-muse-sync="' + esc(pid) + '" title="手动读取一次 Muse 设置里的最新用量">同步</button>'
          : '<button type="button" class="btn xs" data-prov-refresh="' + esc(pid) + '" title="刷新该模型额度">刷新</button>') +
      '</div>' +
    '</div>';

    // Multi-account selector strip (deduplicated label/plan)
    if (p.accounts.length > 1 || addAcctOpen) {
      card += '<div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">' +
        p.accounts.map(a => '<button type="button" class="btn xs' + (a.id === acct.id ? " primary" : "") + '" data-prov-acct-pid="' + esc(pid) + '" data-prov-acct="' + esc(a.id) + '">' + esc(fmtAcctPillLabel(a)) + "</button>").join("") +
        (p.accounts.length > 1 ? '<button type="button" class="btn xs ghost" data-prov-del-acct="' + esc(pid) + '" title="删除当前选中账号" style="color:var(--q-danger,#dc2626);">删账号</button>' : "") +
      '</div>';
    }
    if (addAcctOpen) {
      card += '<div style="padding:7px 8px;border:1px solid var(--border);border-radius:8px;background:var(--panel-2);display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
        '<input data-prov-new-acct-label="' + esc(pid) + '" type="text" placeholder="账号名称（如 订阅号）" style="flex:1;min-width:100px;">' +
        '<input data-prov-new-acct-plan="' + esc(pid) + '" type="text" placeholder="档位" style="width:82px;">' +
        '<button type="button" class="btn xs primary" data-prov-save-acct="' + esc(pid) + '">确认</button>' +
        '<button type="button" class="btn xs" data-prov-cancel-acct="' + esc(pid) + '">取消</button></div>';
    }

    // Main metric zone
    if (isPureBalance) {
      if (!acct.hasKey) {
        card += '<div style="display:flex;gap:6px;align-items:center;padding:4px 0;">' +
          '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="填入 ' + esc(p.name) + ' API Key 查询余额" style="flex:1;min-width:0;">' +
          '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存 Key</button></div>';
      } else if (snap && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
        card += '<div class="prov-balance-hero">' +
          '<span class="card-meta">账户可用余额</span>' +
          '<strong class="prov-balance-val" style="color:' + provBarColor(100, primaryAccent) + ';">' + esc(snap.balance.amount) + ' <span style="font-size:13px;font-weight:600;opacity:0.85;">' + esc(snap.balance.currency || "") + '</span></strong>' +
        '</div>';
      } else {
        card += '<div class="card-meta" style="padding:4px 0;">' + esc(snap?.note || "正在查询余额…") + '</div>';
      }
      if (acct.hasKey && keyEditOpen) {
        card += '<div style="display:flex;gap:6px;align-items:center;">' +
          '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="输入新的 API Key" style="flex:1;min-width:0;">' +
          '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          '<button type="button" class="btn xs danger" data-prov-key-clear="' + esc(pid) + '">清除</button></div>';
      }
    } else {
      if (w) {
        const resetText = w.resetLabel
          ? (esc(w.resetLabel) + (w.resetAt ? " · " + esc(provCountdown(w.resetAt)) : ""))
          : (w.resetAt ? ("重置：" + esc(String(w.resetAt).slice(5, 16).replace("T", " ")) + " · " + esc(provCountdown(w.resetAt))) : "");
        card += '<div class="quota-win-block">' +
          '<div class="quota-win-meta">' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(w.label || "主周期") + '</span>' +
            '<span class="prov-pct-inline">' +
              '<strong class="quota-pct-num" style="color:' + provBarColor(remPct, primaryAccent) + ';">剩余 ' + remPct + '%</strong>' +
              '<span class="card-meta">(' + usedPct + '% 已用)</span>' +
            '</span>' +
          '</div>' +
          '<div class="quota-bar-lg"><div class="quota-bar-fill" style="width:' + remPct + '%;background:' + provBarGrad(remPct, primaryAccent) + ';"></div></div>' +
          (resetText ? '<div class="card-meta" style="margin-top:2px;font-variant-numeric:tabular-nums;">' + resetText + '</div>' : '') +
        '</div>';
      }
      if (w2 && !isMuse) {
        const used2 = Math.min(100, Math.max(0, Number(w2.usedPercent) || 0));
        const rem2 = Math.max(0, Math.round((100 - used2) * 10) / 10);
        const reset2 = w2.resetAt ? ("重置：" + esc(String(w2.resetAt).slice(5, 16).replace("T", " ")) + " · " + esc(provCountdown(w2.resetAt))) : "";
        card += '<div class="quota-win-block" style="margin-top:4px;padding-top:6px;border-top:1px solid color-mix(in srgb, var(--border) 60%, transparent);">' +
          '<div class="quota-win-meta">' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(w2.label || "第二周期") + '</span>' +
            '<span class="prov-pct-inline">' +
              '<strong class="quota-pct-num" style="color:' + provBarColor(rem2, secondaryAccent) + ';">剩余 ' + rem2 + '%</strong>' +
              '<span class="card-meta">(' + used2 + '% 已用)</span>' +
            '</span>' +
          '</div>' +
          '<div class="quota-bar-lg"><div class="quota-bar-fill" style="width:' + rem2 + '%;background:' + provBarGrad(rem2, secondaryAccent) + ';"></div></div>' +
          (reset2 ? '<div class="card-meta" style="margin-top:2px;font-variant-numeric:tabular-nums;">' + reset2 + '</div>' : '') +
        '</div>';
      }
      if (snap && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
        card += '<div style="font-variant-numeric:tabular-nums;font-size:13px;">余额：<b style="color:' + provBarColor(100, primaryPurple) + ';">' + esc(snap.balance.amount) + ' ' + esc(snap.balance.currency || "") + '</b></div>';
      }
      if (snap && snap.note) {
        card += '<div class="quota-card-foot">' + esc(snap.note) + '</div>';
      } else if (isMuse) {
        card += '<div class="quota-card-foot">需安装并登录 Muse.app；仅按周计费，打开设置自动同步。</div>';
      }
      if (p.adapter === "balance_api" && keyEditOpen) {
        card += '<div style="display:flex;gap:6px;align-items:center;">' +
          '<input data-prov-key-input="' + esc(pid) + '" type="password" placeholder="填入该账号独立 API Key" style="flex:1;min-width:0;">' +
          '<button type="button" class="btn xs primary" data-prov-key-save="' + esc(pid) + '">保存</button>' +
          (acct.hasKey ? '<button type="button" class="btn xs danger" data-prov-key-clear="' + esc(pid) + '">清除</button>' : '') +
        '</div>';
      }
    }

    // Inline calibration panel (only shown when user clicks "校准" button in footer)
    if (!isPureBalance && calOpen) {
      card += '<div class="prov-cal-panel">' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
          '<input data-prov-cal-label="' + esc(pid) + '" type="text" placeholder="主周期名" value="' + esc(cal.label || "周限额") + '" style="width:86px;">' +
          '<input data-prov-cal-pct="' + esc(pid) + '" type="number" min="0" max="100" placeholder="已用 %" value="' + (cal.usedPercent !== undefined ? esc(String(cal.usedPercent)) : "") + '" style="width:72px;">' +
          '<input data-prov-cal-reset="' + esc(pid) + '" type="datetime-local" value="' + esc(provToLocalInputValue(cal.resetAt)) + '" style="flex:1;min-width:140px;">' +
          '<input data-prov-cal-plan="' + esc(pid) + '" type="text" placeholder="档位" value="' + esc(acct.plan || "") + '" style="width:84px;">' +
        '</div>' +
        (!isMuse
          ? '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;align-items:center;">' +
              '<input data-prov-cal2-label="' + esc(pid) + '" type="text" placeholder="第二周期" value="' + esc(secCal.label || "5h 窗口") + '" style="width:86px;">' +
              '<input data-prov-cal2-pct="' + esc(pid) + '" type="number" min="0" max="100" placeholder="已用 %（选填）" value="' + (secCal.usedPercent !== undefined ? esc(String(secCal.usedPercent)) : "") + '" style="width:94px;">' +
              '<input data-prov-cal2-reset="' + esc(pid) + '" type="datetime-local" value="' + esc(provToLocalInputValue(secCal.resetAt)) + '" style="flex:1;min-width:140px;">' +
            '</div>'
          : '') +
        '<div style="display:flex;gap:6px;margin-top:7px;">' +
          '<button type="button" class="btn xs primary" data-prov-cal-save="' + esc(pid) + '">保存校准</button>' +
          (acct.calibration ? '<button type="button" class="btn xs danger" data-prov-cal-clear="' + esc(pid) + '">清除</button>' : '') +
          '<button type="button" class="btn xs ghost" data-prov-toggle-cal="' + esc(pid) + '">收起</button>' +
        '</div>' +
      '</div>';
    }

    // Unified compact footer
    card += '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto;padding-top:7px;border-top:0.5px solid color-mix(in srgb, var(--border) 65%, transparent);flex-wrap:wrap;">' +
      '<span class="card-meta" style="font-variant-numeric:tabular-nums;">' + (snap?.updatedAt ? ('更新 ' + esc(provFormatLocalHm(snap.updatedAt))) : esc(vaultLabel)) + '</span>' +
      '<div style="display:flex;gap:5px;align-items:center;">' +
        (!isPureBalance ? '<button type="button" class="btn xs ghost" data-prov-toggle-cal="' + esc(pid) + '">' + (calOpen ? "收起校准" : "校准") + '</button>' : '') +
        (p.adapter === "balance_api" ? '<button type="button" class="btn xs ghost" data-prov-toggle-key="' + esc(pid) + '">' + (acct.hasKey ? (keyEditOpen ? "收起 Key" : "改 Key") : "配 Key") + '</button>' : '') +
        '<button type="button" class="btn xs ghost" data-prov-add-acct="' + esc(pid) + '">+ 账号</button>' +
      '</div>' +
    '</div>';

    card += '</div>';
    return card;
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
    const vaultLabel = provCfg.vaultBackend === "keychain" ? "macOS 钥匙串隔离" : "独立凭证 (0600)";
    const detectedCount = detectedList.filter(d => d.detected).length;

    const foldSummaryMeta = enabled.length
      ? (enabled.map(x => x.name).join(" · ") + "（" + enabled.length + " 项）")
      : "未勾选外部模型 · 点「勾选模型」选择";
    const foldOpenAttr = provGetFoldOpen() ? " open" : "";

    let html =
      '<details class="quota-section-fold" data-quota-fold="providers"' + foldOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>其他模型额度</span></span>' +
          '<span class="card-meta">' + esc(foldSummaryMeta) + '</span>' +
        '</summary>' +
        '<div class="quota-section-fold-body">';

    // Quiet single-line toolbar (no floating confetti pills!)
    html += '<div class="prov-toolbar">' +
      '<span class="card-meta">已勾选 <b>' + enabled.length + '</b> 个模型' + (detectedCount > 0 ? (' · 本机检测到 <b>' + detectedCount + '</b> 个软件/配置') : '') + '</span>' +
      '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
        '<button type="button" class="btn xs' + (provPickerOpen ? ' primary' : '') + '" id="provPickerBtn">' + (provPickerOpen ? "完成勾选" : "勾选模型 ▾") + '</button>' +
        '<button type="button" class="btn xs" id="provScanBtn"' + (provScanLoading ? ' disabled' : '') + ' title="扫描本机已安装的 Codex / Claude / Muse / Cursor 等软件">' +
          (provScanLoading ? '<span class="mcp-spin-icon" aria-hidden="true"></span>扫描中…' : "扫描本机") +
        '</button>' +
        (enabled.length ? '<button type="button" class="btn xs" id="provRefreshAllBtn" title="刷新全部已勾选模型">刷新</button>' : '') +
      '</div>' +
    '</div>';

    // Structured Checkbox Picker Panel (grouped cleanly: 本机已检测到 vs 其他可选厂商)
    if (provPickerOpen) {
      const allItems = [];
      const seenIds = new Set();
      for (const x of extProviders) {
        seenIds.add(x.id);
        const det = detectedById.get(x.id);
        allItems.push({
          id: x.id,
          name: x.name,
          enabled: Boolean(x.enabled),
          detected: Boolean(det?.detected),
          sources: det?.sources || [],
          quotaMode: det?.quotaMode || (x.adapter === "balance_api" ? "余额 API / 校准" : "手动校准"),
          isCustom: !presetIds.has(x.id),
        });
      }
      for (const ex of extraPresets) {
        if (seenIds.has(ex.id)) continue;
        const det = detectedById.get(ex.id);
        if (!det?.detected) continue;
        seenIds.add(ex.id);
        allItems.push({
          id: ex.id,
          name: ex.name,
          enabled: false,
          detected: true,
          sources: det.sources || [],
          quotaMode: det.quotaMode || "本机检测 + 校准",
          isCustom: false,
        });
      }
      const detectedItems = allItems.filter(it => it.detected);
      const otherItems = allItems.filter(it => !it.detected);

      const renderCheckTile = (it) =>
        '<label class="prov-check-tile' + (it.enabled ? ' is-checked' : '') + '">' +
          '<div class="prov-check-tile-top">' +
            '<input type="checkbox" data-prov-enable="' + esc(it.id) + '"' + (it.enabled ? " checked" : "") + ' />' +
            '<span class="prov-check-tile-name">' + esc(it.name) + '</span>' +
            (it.isCustom ? '<button type="button" class="btn xs ghost" data-prov-del="' + esc(it.id) + '" title="删除自定义厂商" style="padding:0 4px;color:var(--q-danger,#dc2626);">×</button>' : '') +
          '</div>' +
          '<div class="prov-check-tile-meta">' + esc(it.detected && it.sources.length ? (it.sources[0] + " · " + it.quotaMode) : it.quotaMode) + '</div>' +
        '</label>';

      html += '<div class="prov-picker-panel">';
      if (detectedItems.length) {
        html += '<div class="prov-picker-group">' +
          '<div class="prov-picker-eyebrow">本机已检测到（勾选即在下方分块展示）</div>' +
          '<div class="prov-picker-grid">' + detectedItems.map(renderCheckTile).join("") + '</div>' +
        '</div>';
      }
      if (otherItems.length) {
        html += '<div class="prov-picker-group">' +
          '<div class="prov-picker-eyebrow">其他可选厂商</div>' +
          '<div class="prov-picker-grid">' + otherItems.map(renderCheckTile).join("") + '</div>' +
        '</div>';
      }
      html += '<div class="prov-custom-bar">' +
        '<input id="provNewName" type="text" placeholder="添加自定义厂商（如 OpenRouter）" style="flex:1;min-width:140px;">' +
        '<div class="style-seg" role="group" aria-label="适配器类型">' +
          '<button type="button" class="style-seg-btn' + (provNewAdapterVal === "manual" ? " active" : "") + '" data-prov-new-adapter="manual">手动校准</button>' +
          '<button type="button" class="style-seg-btn' + (provNewAdapterVal === "balance_api" ? " active" : "") + '" data-prov-new-adapter="balance_api">余额 API</button>' +
        '</div>' +
        '<input id="provNewBase" type="text" placeholder="接口地址（如 https://...）" style="flex:1;min-width:150px;' + (provNewAdapterVal === "balance_api" ? "" : "display:none;") + '">' +
        '<button type="button" class="btn xs primary" id="provAddBtn">添加</button>' +
        '<button type="button" class="btn xs" id="provExportBtn">导出</button>' +
        '<label class="btn xs" style="cursor:pointer;">导入<input type="file" id="provImportFile" accept=".json" style="display:none;"></label>' +
      '</div></div>';
    }

    // True 2-column side-by-side card grid (.prov-cards-grid) — never stretched horizontal rows!
    if (enabled.length) {
      html += '<div class="prov-cards-grid">' +
        enabled.map((p, idx) => provRenderCardHtml(p, vaultLabel, idx)).join("") +
      '</div>';
    } else {
      html += '<div class="quota-card"><div class="card-meta">暂未勾选外部模型；点击右上角「勾选模型」或「扫描本机」选择要展示的卡片。</div></div>';
    }

    html += '</div></details>';
    root.innerHTML = html;
    provHideLegacy();
    setTimeout(provHideLegacy, 800);

    // Bind outer fold state persistence
    const provFoldEl = root.querySelector('details[data-quota-fold="providers"]');
    if (provFoldEl) {
      provFoldEl.addEventListener("toggle", () => provSetFoldOpen(provFoldEl.open));
    }

    // Toolbar buttons
    document.getElementById("provPickerBtn")?.addEventListener("click", () => { provPickerOpen = !provPickerOpen; provRender(); });
    document.getElementById("provScanBtn")?.addEventListener("click", provScanLocalSoftware);
    document.getElementById("provRefreshAllBtn")?.addEventListener("click", () => provFetchAll());

    // Checkbox enable / disable
    root.querySelectorAll("[data-prov-enable]").forEach(c => {
      c.onchange = async () => {
        const id = c.dataset.provEnable;
        let target = provCfg.providers.find(y => y.id === id);
        if (!target && c.checked) {
          const ex = extraPresets.find(e => e.id === id) || presets.find(e => e.id === id);
          if (ex) {
            target = {
              ...ex,
              enabled: true,
              order: provCfg.providers.length + 1,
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

    root.querySelectorAll("[data-prov-del]").forEach(b => b.onclick = async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const id = b.dataset.provDel;
      if (id === "gemini") return;
      provCfg.providers = provCfg.providers.filter(y => y.id !== id);
      await provSave();
    });

    root.querySelectorAll("[data-prov-toggle-cal]").forEach(b => b.onclick = () => {
      const pid = b.dataset.provToggleCal;
      if (provCalOpenSet.has(pid)) provCalOpenSet.delete(pid);
      else provCalOpenSet.add(pid);
      provRender();
    });

    root.querySelectorAll("[data-prov-new-adapter]").forEach(b => b.onclick = () => {
      provNewAdapterVal = b.dataset.provNewAdapter;
      provRender();
    });

    document.getElementById("provAddBtn")?.addEventListener("click", async () => {
      const name = document.getElementById("provNewName")?.value?.trim() || "";
      if (!name) return;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("custom-" + Date.now());
      if (provCfg.providers.some(y => y.id === id)) { toast("该厂商已存在"); return; }
      provCfg.providers.push({
        id, name, enabled: true, order: provCfg.providers.length + 1,
        adapter: provNewAdapterVal,
        baseUrl: (document.getElementById("provNewBase")?.value || "").trim(),
        activeAccountId: id + "-main",
        accounts: [{ id: id + "-main", label: "主账号", plan: "", authRef: "keychain:quota:" + id + "-main" }],
      });
      await provSave();
      await provFetchOne(id);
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

    // Per-card actions
    root.querySelectorAll("[data-prov-refresh]").forEach(b => b.onclick = () => provFetchOne(b.dataset.provRefresh));

    root.querySelectorAll("[data-prov-muse-sync]").forEach(b => b.onclick = async () => {
      const pid = b.dataset.provMuseSync;
      const p = provCfg.providers.find(x => x.id === pid);
      b.disabled = true; b.textContent = "同步中…";
      try {
        const res = await callNativeSyncMuseQuota(p?.activeAccountId || "", false);
        if (res && res.ok) {
          const fresh = await api("/api/cooperation/providers");
          provCfg = fresh.config;
          await provFetchOne(pid);
          toast("✓ 已从 Muse.app 同步：已用 " + res.used_pct + "%" + (res.plan ? " · " + res.plan : ""));
        } else {
          toast(res?.hint || "同步 Muse.app 用量失败");
        }
      } catch (e) {
        toast("同步 Muse.app 用量失败：" + (e?.message || e));
      } finally {
        provRender();
      }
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
      if (provAddAcctOpenSet.has(pid)) provAddAcctOpenSet.delete(pid);
      else provAddAcctOpenSet.add(pid);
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
      const curId = p.activeAccountId;
      await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: pid, accountId: curId, key: "" }) }).catch(() => {});
      delete provSnapCache[pid + ":" + curId];
      p.accounts = p.accounts.filter(a => a.id !== curId);
      p.activeAccountId = p.accounts[0].id;
      await provSave();
      await provFetchOne(pid);
    });

    root.querySelectorAll("[data-prov-toggle-key]").forEach(b => b.onclick = () => {
      const pid = b.dataset.provToggleKey;
      if (provKeyEditOpenSet.has(pid)) provKeyEditOpenSet.delete(pid);
      else provKeyEditOpenSet.add(pid);
      provRender();
      root.querySelector('[data-prov-key-input="' + pid + '"]')?.focus();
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
        providerId: pid,
        accountId: p.activeAccountId,
        label,
        usedPercent: Number(pctRaw),
        resetAt: reset ? new Date(reset).toISOString() : "",
        plan,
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
