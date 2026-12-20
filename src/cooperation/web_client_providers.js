// Cooperation Panel client script part: multi-provider quota panel.
// Concatenated verbatim inside a single <script> by web_html.js; order matters (after core).
export const CLIENT_SCRIPT_PART = `
  // ===== MULTI-PROVIDER QUOTA PANEL =====
  let provCfg = null, provSnap = null, provManageOpen = false;
  const provRoot = () => document.getElementById("providersRoot");
  function provActive() {
    if (!provCfg) return null;
    return provCfg.providers.find(p => p.id === provCfg.activeProviderId) || provCfg.providers.find(p => p.enabled) || provCfg.providers[0];
  }
  function provCountdown(resetAt) {
    const t = Date.parse(resetAt); if (!t) return "";
    const ms = t - Date.now(); if (ms <= 0) return "已到重置时间";
    const d = Math.floor(ms / 864e5), h = Math.floor(ms % 864e5 / 36e5), m = Math.floor(ms % 36e5 / 6e4);
    return "还剩 " + (d ? d + " 天 " : "") + h + " 小时" + (d ? "" : " " + m + " 分钟");
  }
  async function provLoad(attempt = 0) {
    const root = provRoot(); if (!root) return;
    root.innerHTML = '<div class="card" style="padding:10px 12px;margin-bottom:10px;"><b>各厂商额度与余额</b> <span class="card-meta">正在加载 Gemini / Muse…</span></div>';
    try { const r = await api("/api/cooperation/providers"); provCfg = r.config; }
    catch {
      if (attempt < 5) { setTimeout(() => provLoad(attempt + 1), 1000 * (attempt + 1)); return; }
      root.innerHTML = '<div class="card" style="padding:10px 12px;margin-bottom:10px;"><b>各厂商额度与余额</b> <span class="card-meta">加载失败</span> <button type="button" class="btn xs" onclick="location.reload()">重新加载</button></div>';
      return;
    }
    provRender(); provFetch();
  }
  function provHideLegacy() {
    const root = provRoot(); if (!root) return;
    document.querySelectorAll('.quota-section-fold-title').forEach(el => {
      if (el.textContent.includes('DeepSeek 额度与余额')) {
        const sec = el.closest('details') || el.parentElement;
        if (sec && sec.parentElement && root.parentElement !== sec.parentElement) {
          sec.parentElement.insertBefore(root, sec);
        }
        if (sec) sec.style.display = 'none';
      }
    });
  }
  // Dashboard re-renders wipe/reorder sections; keep panel at legacy DeepSeek spot.
  new MutationObserver(() => provHideLegacy()).observe(document.body, { childList: true, subtree: true });
  async function provSave() {
    const r = await api("/api/cooperation/providers/config", { method: "POST", body: JSON.stringify({ config: provCfg }) });
    provCfg = r.config; provRender();
  }
  async function provFetch() {
    const p = provActive(); if (!p) return;
    try {
      const r = await api("/api/cooperation/providers/quota", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId }) });
      provSnap = r.snapshot;
    } catch { provSnap = null; }
    provRender();
  }
  function provRender() {
    const root = provRoot(); if (!root || !provCfg) return;
    const enabled = provCfg.providers.filter(p => p.enabled);
    const p = provActive();
    const tabs = enabled.map(x =>
      '<button type="button" class="btn' + (p && x.id === p.id ? " primary" : "") + '" data-prov-tab="' + esc(x.id) + '">' + esc(x.name) + "</button>").join("");
    let html = '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;padding:10px 12px;border:1px solid var(--border,rgba(0,0,0,.12));border-radius:12px;background:var(--card,rgba(255,255,255,.92));"><b style="margin-right:2px;">各厂商额度与余额</b>' + tabs +
      '<button type="button" class="btn xs" id="provManageBtn" style="margin-left:auto;">+ 管理厂商</button></div>';
    if (provManageOpen) {
      html += '<div class="card" style="padding:10px;margin-bottom:8px;"><div class="card-meta">勾选显示的厂商（没订阅的可隐藏或删除），顺序即 Tab 顺序：</div>' +
        provCfg.providers.map((x, i) =>
          '<div style="display:flex;gap:8px;align-items:center;padding:4px 0;">' +
          '<label style="flex:1;"><input type="checkbox" data-prov-enable="' + esc(x.id) + '"' + (x.enabled ? " checked" : "") + "> " + esc(x.name) + "</label>" +
          '<button type="button" class="btn xs" data-prov-up="' + esc(x.id) + '"' + (i === 0 ? " disabled" : "") + ">↑</button>" +
          '<button type="button" class="btn xs" data-prov-del="' + esc(x.id) + '">删除</button></div>').join("") +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
        '<input id="provNewName" placeholder="新厂商名（如 Kimi）" style="flex:1;min-width:140px;">' +
        '<select id="provNewAdapter"><option value="manual">手动校准</option><option value="balance_api">余额 API</option></select>' +
        '<input id="provNewBase" placeholder="接口地址（余额型填）" style="flex:1;min-width:160px;">' +
        '<button type="button" class="btn xs primary" id="provAddBtn">添加厂商</button>' +
        '<button type="button" class="btn xs" id="provExportBtn">导出配置</button>' +
        '<label class="btn xs" style="cursor:pointer;">导入配置<input type="file" id="provImportFile" accept=".json" style="display:none;"></label></div></div>';
    }
    if (p) {
      const acct = p.accounts.find(a => a.id === p.activeAccountId) || p.accounts[0];
      html += '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">' +
        p.accounts.map(a => '<button type="button" class="btn xs' + (a.id === acct.id ? " primary" : "") + '" data-prov-acct="' + esc(a.id) + '">' + esc(a.label) + (a.plan ? " · " + esc(a.plan) : "") + "</button>").join("") +
        '<button type="button" class="btn xs" id="provAddAcctBtn">+ 添加账号</button>' +
        '<span class="tag-quiet" title="每账号独立凭证，不与 Gemini 共用">独立凭证</span>' +
        '<button type="button" class="btn xs" id="provRefreshBtn" style="margin-left:auto;">刷新</button>' +
        (provSnap ? '<span class="card-meta">更新 ' + esc(String(provSnap.updatedAt || "").slice(11, 16)) + "</span>" : "") + "</div>";
      if (p.id !== "gemini") {
        const w = provSnap && provSnap.windows && provSnap.windows[0];
        html += '<div class="card" style="padding:14px;margin-bottom:10px;">' +
          '<div style="display:flex;justify-content:space-between;"><b>' + esc(p.name) + (acct.plan ? " · " + esc(acct.plan) : "") + "</b>" +
          (w ? "<span>已用 " + w.usedPercent + "%</span>" : "") + "</div>";
        if (w) {
          html += '<div style="height:8px;background:rgba(0,0,0,.08);border-radius:4px;margin:10px 0;"><div style="height:8px;border-radius:4px;width:' + w.usedPercent + '%;background:var(--accent,#2563eb);"></div></div>' +
            '<div class="card-meta">重置：' + esc(String(w.resetAt || "").slice(0, 16).replace("T", " ")) + " · " + esc(provCountdown(w.resetAt)) + "</div>";
        }
        if (provSnap && provSnap.balance) {
          html += '<div style="margin-top:8px;">余额：<b>' + esc(provSnap.balance.amount ?? "—") + " " + esc(provSnap.balance.currency || "") + "</b>" +
            (provSnap.balance.raw ? ' <span class="card-meta">' + esc(provSnap.balance.raw) + "</span>" : "") + "</div>";
        }
        if (provSnap && provSnap.note) html += '<div class="card-meta" style="margin-top:6px;">' + esc(provSnap.note) + "</div>";
        if (p.adapter === "balance_api") {
          html += '<div style="display:flex;gap:6px;margin-top:10px;"><input id="provKeyInput" type="password" placeholder="' + (acct.hasKey ? "已填 Key（留空不改，填新值覆盖）" : "填 API Key 查余额") + '" style="flex:1;">' +
            '<button type="button" class="btn xs primary" id="provKeyBtn">保存 Key</button></div>';
        }
        if (p.adapter === "manual") {
          html += '<details style="margin-top:10px;"><summary class="card-meta" style="cursor:pointer;">校准（把客户端看到的百分比同步过来）</summary>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">' +
            '<input id="provCalPct" type="number" min="0" max="100" placeholder="已用 %" style="width:90px;">' +
            '<input id="provCalReset" type="datetime-local">' +
            '<input id="provCalPlan" placeholder="档位（免费版/订阅版）" value="' + esc(acct.plan || "") + '" style="width:140px;">' +
            '<button type="button" class="btn xs primary" id="provCalBtn">保存校准</button></div></details>';
        }
        html += "</div>";
      }
    }
    root.innerHTML = html; provHideLegacy(); setTimeout(provHideLegacy, 800);
    const dash = document.getElementById("quotaDashboardRoot");
    if (dash) dash.style.display = (!p || p.id === "gemini") ? "" : "none";
    root.querySelectorAll("[data-prov-tab]").forEach(b => b.onclick = () => { provCfg.activeProviderId = b.dataset.provTab; provSnap = null; provSave().then(provFetch); });
    root.querySelectorAll("[data-prov-acct]").forEach(b => b.onclick = () => { p.activeAccountId = b.dataset.provAcct; provSnap = null; provSave().then(provFetch); });
    root.querySelectorAll("[data-prov-enable]").forEach(c => c.onchange = () => { const x = provCfg.providers.find(y => y.id === c.dataset.provEnable); x.enabled = c.checked; provSave(); });
    root.querySelectorAll("[data-prov-del]").forEach(b => b.onclick = () => { provCfg.providers = provCfg.providers.filter(y => y.id !== b.dataset.provDel); provSave(); });
    root.querySelectorAll("[data-prov-up]").forEach(b => b.onclick = () => {
      const i = provCfg.providers.findIndex(y => y.id === b.dataset.provUp);
      if (i > 0) { const t = provCfg.providers[i - 1]; provCfg.providers[i - 1] = provCfg.providers[i]; provCfg.providers[i] = t; provCfg.providers.forEach((y, j) => y.order = j + 1); provSave(); }
    });
    const mb = document.getElementById("provManageBtn"); if (mb) mb.onclick = () => { provManageOpen = !provManageOpen; provRender(); };
    const rb = document.getElementById("provRefreshBtn"); if (rb) rb.onclick = provFetch;
    const ab = document.getElementById("provAddBtn");
    if (ab) ab.onclick = () => {
      const name = document.getElementById("provNewName").value.trim(); if (!name) return;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || ("custom-" + Date.now());
      if (provCfg.providers.some(y => y.id === id)) { toast("该厂商已存在"); return; }
      provCfg.providers.push({ id, name, enabled: true, order: provCfg.providers.length + 1, adapter: document.getElementById("provNewAdapter").value, baseUrl: document.getElementById("provNewBase").value.trim(), activeAccountId: id + "-main", accounts: [{ id: id + "-main", label: "主账号", plan: "", authRef: "keychain:quota:" + id + "-main" }] });
      provCfg.activeProviderId = id; provSave().then(provFetch);
    };
    const aab = document.getElementById("provAddAcctBtn");
    if (aab) aab.onclick = () => {
      const label = prompt("账号名称（如 备用号 / 订阅号）"); if (!label) return;
      const id = p.id + "-" + Date.now().toString(36);
      p.accounts.push({ id, label, plan: "", authRef: "keychain:quota:" + id });
      p.activeAccountId = id; provSave().then(provFetch);
    };
    const kb = document.getElementById("provKeyBtn");
    if (kb) kb.onclick = async () => {
      const key = document.getElementById("provKeyInput").value.trim(); if (!key) return;
      const r = await api("/api/cooperation/providers/key", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, key }) });
      provCfg = r.config; toast("Key 已保存（独立凭证）"); provFetch();
    };
    const cb = document.getElementById("provCalBtn");
    if (cb) cb.onclick = async () => {
      const pct = document.getElementById("provCalPct").value;
      const reset = document.getElementById("provCalReset").value;
      const r = await api("/api/cooperation/providers/calibrate", { method: "POST", body: JSON.stringify({ providerId: p.id, accountId: p.activeAccountId, usedPercent: Number(pct) || 0, resetAt: reset ? new Date(reset).toISOString() : "", plan: document.getElementById("provCalPlan").value.trim() }) });
      provCfg = r.config; provSnap = r.snapshot; toast("已校准"); provRender();
    };
    const eb = document.getElementById("provExportBtn");
    if (eb) eb.onclick = () => {
      const blob = new Blob([JSON.stringify(provCfg, null, 2)], { type: "application/json" });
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
`;
