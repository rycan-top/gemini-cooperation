// Cooperation Panel client script part: multi-provider quota panel.
// Concatenated verbatim inside a single <script> by web_html.js; order matters (after core).
export const CLIENT_SCRIPT_PART = `
  // ===== MULTI-PROVIDER QUOTA PANEL =====
  let provCfg = null, provSnap = null, provManageOpen = false, provAddAcctOpen = false, provKeyEditOpen = false;
  let provNewAdapterVal = "manual";
  let provMuseAutoSynced = false;
  let provAutoRefreshing = false;
  let provLastRefreshAt = 0;
  const PROV_AUTO_REFRESH_MS = 60000;
  const provSnapCache = Object.create(null);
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
  function provActive() {
    const ext = provExternalProviders();
    if (!ext.length) return null;
    const enabled = ext.filter(p => p.enabled);
    return enabled.find(p => p.id === provCfg.activeProviderId) || enabled[0] || ext[0];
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
  function provBarColor(remPct) {
    if (remPct <= 15) return "var(--danger,#c84b31)";
    if (remPct <= 35) return "var(--warn,#b56700)";
    return "var(--ok,#1f7a53)";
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
        const p = provActive();
        const acct = p && (p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0]);
        provSnap = provSnapCache[provCacheKey(p, acct)] || null;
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
      root.innerHTML = '<div class="card" style="display:block;padding:10px 12px;margin-bottom:10px;"><b>其他模型额度</b> <span class="card-meta">正在加载…</span></div>';
    }
    try {
      const r = await api("/api/cooperation/providers");
      provCfg = r.config;
      provSaveLocalCache();
    }
    catch (err) {
      if (attempt < 5) { setTimeout(() => provLoad(attempt + 1), 1000 * (attempt + 1)); return; }
      if (!hadWarmCache) {
        root.innerHTML = '<div class="card" style="display:block;padding:10px 12px;margin-bottom:10px;"><b>其他模型额度</b> <span class="card-meta">加载失败' + (err?.message ? "（" + esc(err.message) + "）" : "") + '</span> <button type="button" class="btn xs" onclick="location.reload()">重新加载</button></div>';
      }
      return;
    }
    provRender(); provFetch();
  }
  function provHideLegacy() {
    // Never move #providersRoot inside #quotaDashboardRoot — renderQuotaDashboard()
    // replaces #quotaDashboardRoot.innerHTML and would destroy #providersRoot!
    // Simply hide the legacy single-vendor DeepSeek fold so #providersRoot (sibling below)
    // replaces it cleanly with the multi-provider horizontal tabs.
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
  // Observe only #quotaDashboardRoot re-renders so the legacy DeepSeek fold stays hidden.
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
  async function provFetch() {
    const p = provActive(); if (!p) return;
    const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
    const key = provCacheKey(p, acct);
    if (key && provSnapCache[key]) { provSnap = provSnapCache[key]; provRender(); }
    try {
      const r = await api("/api/cooperation/providers/quota", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: acct.id }) });
      if (key) provSnapCache[key] = r.snapshot;
      const curP = provActive();
      const curA = curP && (curP.accounts.find(a => a.id === curP.activeAccountId) || curP.accounts[0]);
      if (provCacheKey(curP, curA) === key) provSnap = r.snapshot;
      provLastRefreshAt = Date.now();
      provSaveLocalCache();
    } catch {
      if (!provSnapCache[key]) provSnap = null;
    }
    provRender();
  }
  function provIsUserEditing() {
    if (provManageOpen || provAddAcctOpen || provKeyEditOpen) return true;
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
      // Pull latest providers config so passive Muse AX syncs or external calibrations reflect immediately
      try {
        const fresh = await api("/api/cooperation/providers");
        if (fresh?.config) {
          const curActiveId = provCfg.activeProviderId;
          provCfg = fresh.config;
          if (curActiveId && provCfg.providers?.some(x => x.id === curActiveId)) {
            provCfg.activeProviderId = curActiveId;
          }
        }
      } catch {}
      const targets = provExternalProviders().filter(x => x.enabled);
      await Promise.all(targets.map(async (tp) => {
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
      const curP = provActive();
      const curA = curP && (curP.accounts.find(a => a.id === curP.activeAccountId) || curP.accounts[0]);
      const curKey = provCacheKey(curP, curA);
      if (curKey && provSnapCache[curKey]) provSnap = provSnapCache[curKey];
      provLastRefreshAt = Date.now();
      provSaveLocalCache();
      if (!provIsUserEditing()) provRender();
    } finally {
      provAutoRefreshing = false;
    }
  }
  function provRender() {
    const root = provRoot(); if (!root || !provCfg) return;
    const extProviders = provExternalProviders();
    const enabled = extProviders.filter(p => p.enabled);
    const p = provActive();
    const presets = (Array.isArray(provCfg.presets) ? provCfg.presets : []).filter(pr => pr.id !== "gemini");
    const missingPresets = presets.filter(pr => !extProviders.some(x => x.id === pr.id));
    const tabs = enabled.map(x =>
      '<button type="button" class="btn xs' + (p && x.id === p.id ? " primary" : "") + '" data-prov-tab="' + esc(x.id) + '">' + esc(x.name) + "</button>").join("");
    let html = '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:10px;padding:10px 12px;border:1px solid var(--border-strong,var(--border));border-radius:12px;background:var(--panel-solid,var(--card));"><b style="margin-right:2px;font-size:13px;">其他模型额度</b>' + tabs +
      '<button type="button" class="btn xs" id="provManageBtn" style="margin-left:auto;">' + (provManageOpen ? "收起管理" : "+ 管理厂商") + "</button></div>";
    if (provManageOpen) {
      const presetIds = new Set(presets.map(pr => pr.id));
      html += '<div class="card" style="display:block;padding:12px 14px;margin-bottom:10px;">' +
        '<div class="card-meta" style="margin-bottom:10px;">勾选要显示的模型：</div>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;">' +
        extProviders.map((x) => {
          const isCustom = !presetIds.has(x.id);
          return '<div style="display:flex;gap:6px;align-items:center;padding:7px 10px;border:1px solid var(--border);border-radius:10px;background:color-mix(in srgb, var(--panel-solid,var(--card)) 75%, transparent);">' +
            '<label style="display:inline-flex;align-items:center;gap:8px;flex:1;min-width:0;cursor:pointer;user-select:none;" aria-label="显示 ' + esc(x.name) + '">' +
              '<input type="checkbox" data-prov-enable="' + esc(x.id) + '"' + (x.enabled ? " checked" : "") + ' style="width:16px;height:16px;margin:0;flex-shrink:0;accent-color:var(--accent);cursor:pointer;">' +
              '<span style="font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(x.name) + "</span>" +
            "</label>" +
            (isCustom ? '<button type="button" class="btn xs danger" data-prov-del="' + esc(x.id) + '" title="删除自定义模型" style="padding:1px 6px;">×</button>' : "") +
          "</div>";
        }).join("") +
        "</div>" +
        (missingPresets.length
          ? '<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;"><span class="card-meta">按需重新添加预设：</span>' +
            missingPresets.map(pr => '<button type="button" class="btn xs" data-prov-restore="' + esc(pr.id) + '">+ ' + esc(pr.name) + "</button>").join("") + "</div>"
          : "") +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:10px;padding-top:10px;border-top:0.5px solid var(--border);">' +
        '<input id="provNewName" type="text" placeholder="自定义厂商名（如 OpenRouter）" style="flex:1;min-width:140px;">' +
        '<div class="style-seg" role="group" aria-label="适配器类型">' +
          '<button type="button" class="style-seg-btn' + (provNewAdapterVal === "manual" ? " active" : "") + '" data-prov-new-adapter="manual">手动校准</button>' +
          '<button type="button" class="style-seg-btn' + (provNewAdapterVal === "balance_api" ? " active" : "") + '" data-prov-new-adapter="balance_api">余额 API</button>' +
        "</div>" +
        '<input id="provNewBase" type="text" placeholder="接口地址（余额型填，如 https://...）" style="flex:1;min-width:160px;' + (provNewAdapterVal === "balance_api" ? "" : "display:none;") + '">' +
        '<button type="button" class="btn xs primary" id="provAddBtn">添加厂商</button>' +
        '<button type="button" class="btn xs" id="provExportBtn">导出配置</button>' +
        '<label class="btn xs" style="cursor:pointer;">导入配置<input type="file" id="provImportFile" accept=".json" style="display:none;"></label></div></div>';
    }
    if (p) {
      const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
      const snap = provSnap || provSnapCache[provCacheKey(p, acct)] || null;
      const vaultLabel = provCfg.vaultBackend === "keychain" ? "macOS 钥匙串隔离" : "独立凭证 (0600)";
      const isPureBalance = p.id === "deepseek" || p.id === "moonshot";
      const isMuse = p.id === "muse" || p.adapter === "muse_app";
      const hasNativeMuseBridge = Boolean(window.webkit?.messageHandlers?.syncMuseAppQuota);
      if (p.id === "gemini") {
        // Gemini's own multi-account & dual-pool dashboard is already rendered right above.
        html += '<div class="card-meta" style="padding:2px 4px 6px;">Gemini 账号与双周期额度见上方主面板；点击上方横向标签可管理 Muse / GPT / Claude / Grok / Kimi / DeepSeek 等独立账号额度。</div>';
      } else {
        html += '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">' +
          p.accounts.map(a => '<button type="button" class="btn xs' + (a.id === acct.id ? " primary" : "") + '" data-prov-acct="' + esc(a.id) + '">' + esc(a.label) + (a.plan ? " · " + esc(a.plan) : "") + "</button>").join("") +
          '<button type="button" class="btn xs" id="provAddAcctBtn">+ 添加账号</button>' +
          (p.accounts.length > 1 ? '<button type="button" class="btn xs danger" id="provDelAcctBtn" title="删除当前选中的账号">删当前账号</button>' : "") +
          '<span class="tag-quiet" title="每账号独立存放，不与 Gemini 共用凭证">' + esc(vaultLabel) + "</span>" +
          (p.adapter === "balance_api" && acct.hasKey ? '<button type="button" class="btn xs" id="provToggleKeyEditBtn">' + (provKeyEditOpen ? "收起 Key" : "更换 Key") + "</button>" : "") +
          (isMuse && hasNativeMuseBridge ? '<button type="button" class="btn xs primary" id="provMuseSyncBtn" style="margin-left:auto;" title="手动读取一次 Muse 设置里的最新用量（平时后台仅无感静默监听，绝不弹出 Muse）">手动同步 Muse</button>' : '<button type="button" class="btn xs" id="provRefreshBtn" style="margin-left:auto;">刷新</button>') +
          (snap ? '<span class="card-meta" style="font-variant-numeric:tabular-nums;">更新 ' + esc(provFormatLocalHm(snap.updatedAt)) + "</span>" : "") + "</div>";
        if (provAddAcctOpen) {
          html += '<div class="card" style="padding:8px 10px;margin-bottom:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
            '<input id="provNewAcctLabel" type="text" placeholder="账号名称（如 订阅号 / 工作号）" style="flex:1;min-width:130px;">' +
            '<input id="provNewAcctPlan" type="text" placeholder="档位（如 免费版 / 订阅版）" style="width:140px;">' +
            '<button type="button" class="btn xs primary" id="provSaveAcctBtn">确认添加</button>' +
            '<button type="button" class="btn xs" id="provCancelAcctBtn">取消</button></div>';
        }
        if (p.adapter === "balance_api" && acct.hasKey && provKeyEditOpen) {
          html += '<div class="card" style="padding:8px 10px;margin-bottom:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
            '<input id="provKeyInput" type="password" placeholder="输入新的 API Key 覆盖当前凭证" style="flex:1;min-width:180px;">' +
            '<button type="button" class="btn xs primary" id="provKeyBtn">保存 Key</button>' +
            '<button type="button" class="btn xs danger" id="provClearKeyBtn">清除 Key</button></div>';
        }
        const wins = Array.isArray(snap?.windows) ? snap.windows : [];
        const w = wins[0] || null;
        const w2 = wins[1] || null;
        const usedPct = w ? Math.min(100, Math.max(0, Number(w.usedPercent) || 0)) : null;
        const remPct = usedPct !== null ? Math.max(0, Math.round((100 - usedPct) * 10) / 10) : null;
        const cal = acct.calibration || {};
        const secCal = cal.secondaryWindow || {};
        html += '<div class="card" style="display:block;padding:14px;margin-bottom:10px;">';
        if (isPureBalance) {
          html += '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><b>' + esc(p.name) + "</b></div>";
          if (!acct.hasKey) {
            html += '<div style="display:flex;gap:6px;margin-top:10px;align-items:center;">' +
              '<input id="provKeyInput" type="password" placeholder="填入 ' + esc(p.name) + ' API Key 查询余额" style="flex:1;">' +
              '<button type="button" class="btn xs primary" id="provKeyBtn">保存 Key</button></div>';
          } else if (snap && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
            html += '<div style="margin-top:8px;font-size:15px;font-variant-numeric:tabular-nums;">余额：<b>' + esc(snap.balance.amount) + " " + esc(snap.balance.currency || "") + "</b></div>";
          } else {
            html += '<div class="card-meta" style="margin-top:8px;">' + esc(snap?.note || "正在查询余额…") + "</div>";
          }
        } else {
          html += '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;"><b>' + esc(p.name) + (acct.plan ? " · " + esc(acct.plan) : "") + (w && w.label ? ' <span class="tag-quiet">' + esc(w.label) + "</span>" : "") + "</b>" +
            (w ? '<span style="font-variant-numeric:tabular-nums;font-weight:600;color:' + provBarColor(remPct) + ';">剩余 ' + remPct + '% <span class="card-meta" style="display:inline;font-weight:400;">(已用 ' + usedPct + "%)</span></span>" : "") + "</div>";
          if (w) {
            const resetText = w.resetLabel
              ? (esc(w.resetLabel) + (w.resetAt ? " · " + esc(provCountdown(w.resetAt)) : ""))
              : ("重置时间：" + esc(w.resetAt ? String(w.resetAt).slice(0, 16).replace("T", " ") : "未设置") + (w.resetAt ? " · " + esc(provCountdown(w.resetAt)) : ""));
            html += '<div style="height:8px;background:color-mix(in srgb, var(--border-strong,var(--border)) 55%, transparent);border-radius:4px;margin:10px 0;overflow:hidden;"><div style="height:100%;border-radius:4px;width:' + remPct + '%;background:' + provBarColor(remPct) + ';"></div></div>' +
              '<div class="card-meta" style="font-variant-numeric:tabular-nums;">' + resetText + "</div>";
          }
          if (w2 && !isMuse) {
            const used2 = Math.min(100, Math.max(0, Number(w2.usedPercent) || 0));
            const rem2 = Math.max(0, Math.round((100 - used2) * 10) / 10);
            html += '<details open style="margin-top:10px;padding-top:8px;border-top:0.5px solid var(--border);"><summary class="card-meta" style="cursor:pointer;">第二周期 · ' + esc(w2.label || "5h 窗口") + '（剩余 ' + rem2 + '%）</summary>' +
              '<div style="height:6px;background:color-mix(in srgb, var(--border-strong,var(--border)) 55%, transparent);border-radius:3px;margin:8px 0 6px;overflow:hidden;"><div style="height:100%;border-radius:3px;width:' + rem2 + '%;background:' + provBarColor(rem2) + ';"></div></div>' +
              '<div class="card-meta" style="font-variant-numeric:tabular-nums;">已用 ' + used2 + '% · 重置时间：' + esc(w2.resetAt ? String(w2.resetAt).slice(0, 16).replace("T", " ") : "未设置") + (w2.resetAt ? " · " + esc(provCountdown(w2.resetAt)) : "") + "</div></details>";
          }
          if (snap && snap.balance && snap.balance.amount !== null && snap.balance.amount !== undefined) {
            html += '<div style="margin-top:8px;font-variant-numeric:tabular-nums;">余额：<b>' + esc(snap.balance.amount) + " " + esc(snap.balance.currency || "") + "</b></div>";
          }
          if (isMuse) {
            html += '<div class="card-meta" style="margin-top:6px;">前提：需先在本机下载并安装 Muse 桌面端（Muse.app）且登录账号。Muse 仅按周限额计费（无 5 小时额度），平时打开 Muse 设置时自动无感同步，绝不弹窗。</div>';
          }
          if (snap && snap.note) html += '<div class="card-meta" style="margin-top:6px;">' + esc(snap.note) + "</div>";
          if (p.adapter === "balance_api" && !acct.hasKey) {
            html += '<div style="display:flex;gap:6px;margin-top:10px;align-items:center;"><input id="provKeyInput" type="password" placeholder="填入该账号 API Key（可选）" style="flex:1;">' +
              '<button type="button" class="btn xs primary" id="provKeyBtn">保存 Key</button></div>';
          }
          // Calibration fold: Muse only has weekly quota (no 5h window); other subscription providers support dual-pool
          if (isMuse) {
            html += '<details style="margin-top:10px;"><summary class="card-meta" style="cursor:pointer;">手动校准周限额（未安装或未运行 Muse.app 时备用）</summary>' +
              '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;align-items:center;">' +
              '<input id="provCalLabel" type="text" placeholder="周期名（周限额）" value="' + esc(cal.label || "周限额") + '" style="width:96px;">' +
              '<input id="provCalPct" type="number" min="0" max="100" placeholder="已用 %" value="' + (cal.usedPercent !== undefined ? esc(String(cal.usedPercent)) : "") + '" style="width:82px;">' +
              '<input id="provCalReset" type="datetime-local" value="' + esc(provToLocalInputValue(cal.resetAt)) + '">' +
              '<input id="provCalPlan" type="text" placeholder="档位（免费版/订阅版）" value="' + esc(acct.plan || "") + '" style="width:120px;">' +
              '<button type="button" class="btn xs primary" id="provCalBtn">保存校准</button>' +
              (acct.calibration ? '<button type="button" class="btn xs danger" id="provCalClearBtn">清除校准</button>' : "") +
              "</div></details>";
          } else {
            html += '<details style="margin-top:10px;"><summary class="card-meta" style="cursor:pointer;">校准订阅额度（支持主周期 + 可选第二周期双池）</summary>' +
              '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;align-items:center;">' +
              '<input id="provCalLabel" type="text" placeholder="主周期名（如 周限额）" value="' + esc(cal.label || "周限额") + '" style="width:110px;">' +
              '<input id="provCalPct" type="number" min="0" max="100" placeholder="已用 %" value="' + (cal.usedPercent !== undefined ? esc(String(cal.usedPercent)) : "") + '" style="width:82px;">' +
              '<input id="provCalReset" type="datetime-local" value="' + esc(provToLocalInputValue(cal.resetAt)) + '">' +
              '<input id="provCalPlan" type="text" placeholder="档位（免费版/订阅版）" value="' + esc(acct.plan || "") + '" style="width:128px;">' +
              "</div>" +
              '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;align-items:center;">' +
              '<input id="provCal2Label" type="text" placeholder="第二周期（可选，如 5h 窗口）" value="' + esc(secCal.label || "5h 窗口") + '" style="width:140px;">' +
              '<input id="provCal2Pct" type="number" min="0" max="100" placeholder="已用 %（留空不启用）" value="' + (secCal.usedPercent !== undefined ? esc(String(secCal.usedPercent)) : "") + '" style="width:130px;">' +
              '<input id="provCal2Reset" type="datetime-local" value="' + esc(provToLocalInputValue(secCal.resetAt)) + '">' +
              '<button type="button" class="btn xs primary" id="provCalBtn">保存校准</button>' +
              (acct.calibration ? '<button type="button" class="btn xs danger" id="provCalClearBtn">清除校准</button>' : "") +
              "</div></details>";
          }
        }
        html += "</div>";
      }
    }
    root.innerHTML = html; provHideLegacy(); setTimeout(provHideLegacy, 800);
    root.querySelectorAll("[data-prov-tab]").forEach(b => b.onclick = () => {
      provCfg.activeProviderId = b.dataset.provTab;
      provAddAcctOpen = false;
      provKeyEditOpen = false;
      const nextP = provActive();
      const nextA = nextP && (nextP.accounts.find(a => a.id === nextP.activeAccountId) || nextP.accounts[0]);
      provSnap = provSnapCache[provCacheKey(nextP, nextA)] || null;
      provSave().then(async () => {
        await provFetch();
        if (nextP && (nextP.id === "muse" || nextP.adapter === "muse_app") && !provMuseAutoSynced && !nextA?.calibration && window.webkit?.messageHandlers?.syncMuseAppQuota) {
          provMuseAutoSynced = true;
          const res = await callNativeSyncMuseQuota(nextA?.id || "", true);
          if (res?.ok) {
            const fresh = await api("/api/cooperation/providers");
            provCfg = fresh.config;
            await provFetch();
          }
        }
      });
    });
    root.querySelectorAll("[data-prov-acct]").forEach(b => b.onclick = () => {
      p.activeAccountId = b.dataset.provAcct;
      provAddAcctOpen = false;
      provKeyEditOpen = false;
      const nextA = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
      provSnap = provSnapCache[provCacheKey(p, nextA)] || null;
      provSave().then(provFetch);
    });
    root.querySelectorAll("[data-prov-enable]").forEach(c => c.onchange = () => {
      const x = provCfg.providers.find(y => y.id === c.dataset.provEnable);
      if (!x) return;
      x.enabled = c.checked;
      if (!x.enabled && provCfg.activeProviderId === x.id) {
        const firstOn = provExternalProviders().find(y => y.enabled);
        if (firstOn) provCfg.activeProviderId = firstOn.id;
      }
      provSave().then(provFetch);
    });
    root.querySelectorAll("[data-prov-del]").forEach(b => b.onclick = () => {
      const id = b.dataset.provDel;
      if (id === "gemini") return;
      provCfg.providers = provCfg.providers.filter(y => y.id !== id);
      if (provCfg.activeProviderId === id) {
        const firstOn = provExternalProviders().find(y => y.enabled) || provExternalProviders()[0];
        if (firstOn) provCfg.activeProviderId = firstOn.id;
      }
      provSave().then(provFetch);
    });
    root.querySelectorAll("[data-prov-restore]").forEach(b => b.onclick = () => {
      const pr = presets.find(x => x.id === b.dataset.provRestore);
      if (!pr || provCfg.providers.some(x => x.id === pr.id)) return;
      provCfg.providers.push({
        ...pr, enabled: true, order: provCfg.providers.length + 1,
        activeAccountId: pr.id + "-main",
        accounts: [{ id: pr.id + "-main", label: pr.id === "muse" ? "免费版" : "主账号", plan: pr.id === "muse" ? "free" : "", authRef: "keychain:quota:" + pr.id + "-main" }],
      });
      provCfg.activeProviderId = pr.id;
      provSave().then(provFetch);
    });
    root.querySelectorAll("[data-prov-up]").forEach(b => b.onclick = () => {
      const ext = provExternalProviders();
      const idx = ext.findIndex(y => y.id === b.dataset.provUp);
      if (idx > 0) {
        const a = provCfg.providers.indexOf(ext[idx - 1]);
        const c = provCfg.providers.indexOf(ext[idx]);
        const t = provCfg.providers[a]; provCfg.providers[a] = provCfg.providers[c]; provCfg.providers[c] = t;
        provCfg.providers.forEach((y, j) => y.order = j + 1);
        provSave();
      }
    });
    root.querySelectorAll("[data-prov-down]").forEach(b => b.onclick = () => {
      const ext = provExternalProviders();
      const idx = ext.findIndex(y => y.id === b.dataset.provDown);
      if (idx >= 0 && idx < ext.length - 1) {
        const a = provCfg.providers.indexOf(ext[idx + 1]);
        const c = provCfg.providers.indexOf(ext[idx]);
        const t = provCfg.providers[a]; provCfg.providers[a] = provCfg.providers[c]; provCfg.providers[c] = t;
        provCfg.providers.forEach((y, j) => y.order = j + 1);
        provSave();
      }
    });
    root.querySelectorAll("[data-prov-new-adapter]").forEach(b => b.onclick = () => {
      provNewAdapterVal = b.dataset.provNewAdapter;
      provRender();
    });
    const mb = document.getElementById("provManageBtn"); if (mb) mb.onclick = () => { provManageOpen = !provManageOpen; provRender(); };
    const rb = document.getElementById("provRefreshBtn"); if (rb) rb.onclick = provFetch;
    const tkb = document.getElementById("provToggleKeyEditBtn"); if (tkb) tkb.onclick = () => { provKeyEditOpen = !provKeyEditOpen; provRender(); };
    const msb = document.getElementById("provMuseSyncBtn");
    if (msb) msb.onclick = async () => {
      msb.disabled = true;
      msb.textContent = "同步中…";
      try {
        const res = await callNativeSyncMuseQuota(p?.activeAccountId || "", false);
        if (res && res.ok) {
          const fresh = await api("/api/cooperation/providers");
          provCfg = fresh.config;
          delete provSnapCache[provCacheKey(p, p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0])];
          await provFetch();
          toast("✓ 已从 Muse.app 同步：已用 " + res.used_pct + "%" + (res.plan ? " · " + res.plan : ""));
        } else {
          toast(res?.hint || "同步 Muse.app 用量失败");
        }
      } catch (e) {
        toast("同步 Muse.app 用量失败：" + (e?.message || e));
      } finally {
        provRender();
      }
    };
    const ab = document.getElementById("provAddBtn");
    if (ab) ab.onclick = () => {
      const name = document.getElementById("provNewName").value.trim(); if (!name) return;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("custom-" + Date.now());
      if (provCfg.providers.some(y => y.id === id)) { toast("该厂商已存在"); return; }
      provCfg.providers.push({ id, name, enabled: true, order: provCfg.providers.length + 1, adapter: provNewAdapterVal, baseUrl: (document.getElementById("provNewBase")?.value || "").trim(), activeAccountId: id + "-main", accounts: [{ id: id + "-main", label: "主账号", plan: "", authRef: "keychain:quota:" + id + "-main" }] });
      provCfg.activeProviderId = id; provSave().then(provFetch);
    };
    const aab = document.getElementById("provAddAcctBtn");
    if (aab) aab.onclick = () => { provAddAcctOpen = !provAddAcctOpen; provRender(); document.getElementById("provNewAcctLabel")?.focus(); };
    const cab = document.getElementById("provCancelAcctBtn");
    if (cab) cab.onclick = () => { provAddAcctOpen = false; provRender(); };
    const sab = document.getElementById("provSaveAcctBtn");
    if (sab) sab.onclick = () => {
      const label = (document.getElementById("provNewAcctLabel")?.value || "").trim();
      if (!label) { toast("请填写账号名称"); return; }
      const plan = (document.getElementById("provNewAcctPlan")?.value || "").trim();
      const id = p.id + "-" + Date.now().toString(36);
      p.accounts.push({ id, label, plan, authRef: "keychain:quota:" + id });
      p.activeAccountId = id; provAddAcctOpen = false; provSnap = null;
      provSave().then(provFetch);
    };
    const dab = document.getElementById("provDelAcctBtn");
    if (dab && p && p.accounts.length > 1) dab.onclick = async () => {
      const curId = p.activeAccountId;
      await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: curId, key: "" }) }).catch(() => {});
      delete provSnapCache[p.id + ":" + curId];
      p.accounts = p.accounts.filter(a => a.id !== curId);
      p.activeAccountId = p.accounts[0].id;
      provSnap = provSnapCache[provCacheKey(p, p.accounts[0])] || null;
      provSave().then(provFetch);
    };
    const kb = document.getElementById("provKeyBtn");
    if (kb) kb.onclick = async () => {
      const key = document.getElementById("provKeyInput").value.trim(); if (!key) return;
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, key }) });
      provCfg = r.config; provKeyEditOpen = false; toast("Key 已保存（独立凭证）"); provFetch();
    };
    const ckb = document.getElementById("provClearKeyBtn");
    if (ckb) ckb.onclick = async () => {
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, key: "" }) });
      provCfg = r.config; provKeyEditOpen = false; delete provSnapCache[p.id + ":" + p.activeAccountId]; provSnap = null; toast("已清除该账号 API Key"); provFetch();
    };
    const cb = document.getElementById("provCalBtn");
    if (cb) cb.onclick = async () => {
      const label = (document.getElementById("provCalLabel")?.value || "").trim() || "周限额";
      const pctRaw = (document.getElementById("provCalPct")?.value || "").trim();
      if (pctRaw === "" || !Number.isFinite(Number(pctRaw))) {
        toast("请先填写客户端看到的实际「已用 %」（0–100）");
        document.getElementById("provCalPct")?.focus();
        return;
      }
      const reset = document.getElementById("provCalReset").value;
      const secLabel = (document.getElementById("provCal2Label")?.value || "").trim() || "5h 窗口";
      const secPctRaw = (document.getElementById("provCal2Pct")?.value || "").trim();
      const secReset = document.getElementById("provCal2Reset")?.value || "";
      const payload = {
        providerId: p.id,
        accountId: p.activeAccountId,
        label,
        usedPercent: Number(pctRaw),
        resetAt: reset ? new Date(reset).toISOString() : "",
        plan: document.getElementById("provCalPlan").value.trim(),
      };
      if (secPctRaw !== "") {
        payload.secondaryLabel = secLabel;
        payload.secondaryUsedPercent = Number(secPctRaw) || 0;
        payload.secondaryResetAt = secReset ? new Date(secReset).toISOString() : "";
      }
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify(payload) });
      provCfg = r.config; provSnap = r.snapshot;
      provSnapCache[p.id + ":" + p.activeAccountId] = r.snapshot;
      toast("已校准"); provRender();
    };
    const ccb = document.getElementById("provCalClearBtn");
    if (ccb) ccb.onclick = async () => {
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, clear: true }) });
      provCfg = r.config; provSnap = r.snapshot;
      provSnapCache[p.id + ":" + p.activeAccountId] = r.snapshot;
      toast("已清除校准"); provRender();
    };
    const eb = document.getElementById("provExportBtn");
    if (eb) eb.onclick = () => {
      const exportData = { version: provCfg.version || 1, activeProviderId: provCfg.activeProviderId, providers: provCfg.providers };
      const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "providers.json"; a.click();
    };
    const imp = document.getElementById("provImportFile");
    if (imp) imp.onchange = async () => {
      const f = imp.files[0]; if (!f) return;
      try {
        const cfg = JSON.parse(await f.text());
        const r = await api("/api/cooperation/providers/import", { method: "POST", body: JSON.stringify({ config: cfg }) });
        provCfg = r.config; toast("配置已导入"); provRender(); provFetch();
      } catch { toast("导入失败：不是有效的 providers.json"); }
    };
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", provLoad); else provLoad();
  // Auto-refresh all enabled external providers every 60s while Quota tab is visible (silent, never steals focus)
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
