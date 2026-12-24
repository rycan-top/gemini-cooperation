/* Gemini Cooperation — SSH Server Monitor Tab (服务器监控) */
(function () {
  const hooks = window.__COOPERATION_HOOKS__;
  if (!hooks) return;

  const { api, toast, esc, copyText } = hooks;

  const POLL_INTERVAL_MS = 20_000;
  let hosts = [];
  let snapshots = {};
  let loadingAll = false;
  let probingIds = new Set();
  let pollTimer = null;
  let tabActive = false;
  let lastRefreshedAt = null;
  let editingHostId = null;

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let idx = 0;
    let val = n;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
  }

  function fmtRate(bps) {
    if (bps === null || bps === undefined || !Number.isFinite(Number(bps))) return "—";
    return `${fmtBytes(bps)}/s`;
  }

  function fmtUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (!s) return "—";
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d} 天 ${h} 小时`;
    if (h > 0) return `${h} 小时 ${m} 分`;
    return `${m} 分钟`;
  }

  function fmtClock(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch {
      return "";
    }
  }

  function pctTone(pct) {
    const v = Number(pct) || 0;
    if (v >= 85) return "danger";
    if (v >= 65) return "warn";
    return "ok";
  }

  function updateTabDot() {
    const dot = document.getElementById("hostsStatusDot");
    if (!dot) return;
    if (!hosts.length) {
      dot.style.display = "none";
      return;
    }
    const vals = hosts.map((h) => snapshots[h.id]).filter(Boolean);
    if (!vals.length) {
      dot.style.display = "none";
      return;
    }
    const anyOffline = vals.some((s) => !s.ok);
    dot.className = "hosts-tab-dot " + (anyOffline ? "is-offline" : "is-online");
    dot.style.display = "inline-block";
  }

  function renderHostCard(h) {
    const snap = snapshots[h.id] || null;
    const isProbing = probingIds.has(h.id);
    const statusCls = !snap ? "pending" : (snap.ok ? "online" : "offline");
    const statusText = isProbing
      ? "采集中…"
      : !snap
        ? "待检测"
        : snap.ok
          ? `在线 · ${snap.latencyMs}ms`
          : "离线";
    const m = snap?.ok ? snap.metrics : null;
    const addr = `${h.user}@${h.host}:${h.port}`;

    let bodyHtml = "";
    if (m) {
      const cpuTone = pctTone(m.cpuPercent);
      const memTone = pctTone(m.memPercent);
      const diskTone = pctTone(m.diskPercent);
      const loadStr = Array.isArray(m.load) ? m.load.map((v) => Number(v).toFixed(2)).join(" / ") : "—";
      const procsHtml = Array.isArray(m.topProcesses) && m.topProcesses.length
        ? `<details class="host-procs-fold">
            <summary>进程占用 Top ${m.topProcesses.length}</summary>
            <div class="host-procs-list">
              ${m.topProcesses.map((p) => `
                <div class="host-proc-row">
                  <span class="host-proc-cmd" title="${esc(p.command)}">${esc(p.command)}</span>
                  <span class="host-proc-meta">PID ${p.pid}</span>
                  <span class="host-proc-num">CPU ${Number(p.cpu).toFixed(1)}%</span>
                  <span class="host-proc-num">MEM ${Number(p.mem).toFixed(1)}%</span>
                </div>
              `).join("")}
            </div>
          </details>`
        : "";

      bodyHtml = `
        <div class="host-sys-line">
          <span>${esc(m.osName || m.hostname || "Linux")}</span>
          <span>已运行 ${esc(fmtUptime(m.uptimeSeconds))}</span>
          <span>更新 ${esc(fmtClock(snap.checkedAt))}</span>
        </div>
        <div class="host-metrics-grid">
          <div class="host-metric">
            <div class="host-metric-head">
              <span class="host-metric-label">CPU</span>
              <span class="host-metric-val ${cpuTone}">${m.cpuPercent.toFixed(1)}%</span>
            </div>
            <div class="host-bar"><div class="host-bar-fill ${cpuTone}" style="width:${Math.min(100, m.cpuPercent)}%"></div></div>
            <div class="host-metric-sub">${m.cpuCores} 核 · 负载 ${esc(loadStr)}</div>
          </div>

          <div class="host-metric">
            <div class="host-metric-head">
              <span class="host-metric-label">内存</span>
              <span class="host-metric-val ${memTone}">${m.memPercent.toFixed(1)}%</span>
            </div>
            <div class="host-bar"><div class="host-bar-fill ${memTone}" style="width:${Math.min(100, m.memPercent)}%"></div></div>
            <div class="host-metric-sub">${esc(fmtBytes(m.memUsedBytes))} / ${esc(fmtBytes(m.memTotalBytes))}</div>
          </div>

          <div class="host-metric">
            <div class="host-metric-head">
              <span class="host-metric-label">磁盘 /</span>
              <span class="host-metric-val ${diskTone}">${m.diskPercent.toFixed(1)}%</span>
            </div>
            <div class="host-bar"><div class="host-bar-fill ${diskTone}" style="width:${Math.min(100, m.diskPercent)}%"></div></div>
            <div class="host-metric-sub">${esc(fmtBytes(m.diskUsedBytes))} / ${esc(fmtBytes(m.diskTotalBytes))}</div>
          </div>

          <div class="host-metric">
            <div class="host-metric-head">
              <span class="host-metric-label">网络</span>
              <span class="host-metric-val net">↓ ${esc(fmtRate(m.netRxBps))} · ↑ ${esc(fmtRate(m.netTxBps))}</span>
            </div>
            <div class="host-metric-sub" style="margin-top:8px;">累计 ↓ ${esc(fmtBytes(m.netRxBytes))} · ↑ ${esc(fmtBytes(m.netTxBytes))}</div>
          </div>
        </div>
        ${procsHtml}
      `;
    } else if (snap && !snap.ok) {
      bodyHtml = `
        <div class="host-error-box">
          <div class="host-error-msg">${esc(snap.error || "无法连接到远端服务器")}</div>
          <div class="host-error-hint">检查时间 ${esc(fmtClock(snap.checkedAt))} · 密钥 <code>${esc(h.privateKey ? "已填私钥" : (h.keyPath || "默认 ssh-agent"))}</code></div>
        </div>
      `;
    } else {
      bodyHtml = `<div class="host-pending-box">${isProbing ? "正在通过 SSH 采集系统状态…" : "点击右侧「刷新」拉取实时状态"}</div>`;
    }

    return `
      <article class="host-card" data-host-id="${esc(h.id)}">
        <div class="host-card-head">
          <div class="host-card-title-wrap">
            <span class="host-status-dot ${statusCls}" aria-hidden="true"></span>
            <div class="host-card-ident">
              <div class="host-card-name">${esc(h.name || h.host)}</div>
              <div class="host-card-addr">${esc(addr)}</div>
            </div>
          </div>
          <div class="host-card-actions">
            <span class="host-status-pill ${statusCls}">${esc(statusText)}</span>
            <button class="btn xs" type="button" data-host-act="terminal" data-host-id="${esc(h.id)}" title="在终端打开 SSH 会话">终端</button>
            <button class="btn xs" type="button" data-host-act="copy" data-host-id="${esc(h.id)}" title="复制 SSH 命令">复制</button>
            <button class="btn xs" type="button" data-host-act="refresh" data-host-id="${esc(h.id)}" ${isProbing ? "disabled" : ""}>刷新</button>
            <button class="btn xs" type="button" data-host-act="edit" data-host-id="${esc(h.id)}">编辑</button>
            <button class="btn xs danger" type="button" data-host-act="delete" data-host-id="${esc(h.id)}">删除</button>
          </div>
        </div>
        ${bodyHtml}
      </article>
    `;
  }

  function renderHostsView() {
    const root = document.getElementById("hostsDashboardRoot");
    if (!root) return;

    const onlineCount = hosts.filter((h) => snapshots[h.id]?.ok).length;
    const summaryText = hosts.length
      ? `${onlineCount}/${hosts.length} 在线` + (lastRefreshedAt ? ` · ${fmtClock(lastRefreshedAt)}` : "")
      : "尚未添加服务器";

    const listHtml = hosts.length
      ? `<div class="host-card-list">${hosts.map(renderHostCard).join("")}</div>`
      : `<div class="empty host-empty">
          <div style="font-size:13px;font-weight:600;color:var(--text);margin-bottom:6px;">还没有配置远程服务器</div>
          <div style="margin-bottom:12px;">通过本机 SSH 密钥直连采集 CPU、内存、磁盘、网络与进程，零服务端 Agent、私钥不出本机。</div>
          <button id="btnEmptyAddHost" class="btn primary sm" type="button">+ 添加服务器</button>
        </div>`;

    root.innerHTML = `
      <div class="hosts-toolbar">
        <div class="hosts-toolbar-left">
          <span class="hosts-title">远程服务器监控</span>
          <span class="hosts-summary-pill">${esc(summaryText)}</span>
        </div>
        <div class="hosts-toolbar-right">
          <button id="btnRefreshAllHosts" class="btn xs" type="button" ${loadingAll ? "disabled" : ""}>${loadingAll ? "采集中…" : "立即刷新"}</button>
          <button id="btnAddHost" class="btn xs primary" type="button">+ 添加服务器</button>
        </div>
      </div>
      ${listHtml}
    `;

    root.querySelector("#btnAddHost")?.addEventListener("click", () => openHostModal(null));
    root.querySelector("#btnEmptyAddHost")?.addEventListener("click", () => openHostModal(null));
    root.querySelector("#btnRefreshAllHosts")?.addEventListener("click", () => refreshAllHosts(true));

    root.querySelectorAll("[data-host-act]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const act = btn.dataset.hostAct;
        const id = btn.dataset.hostId;
        const target = hosts.find((x) => x.id === id);
        if (!target) return;
        if (act === "refresh") {
          await refreshSingleHost(id);
        } else if (act === "edit") {
          openHostModal(target);
        } else if (act === "copy") {
          const cmd = target.sshCommand || `ssh -p ${target.port} ${target.user}@${target.host}`;
          copyText(cmd);
          toast("✓ 已复制 SSH 命令");
        } else if (act === "terminal") {
          try {
            const res = await api("/api/cooperation/hosts/terminal", {
              method: "POST",
              body: JSON.stringify({ id }),
            });
            if (res?.ok) toast("✓ 已在终端打开 SSH 连接");
            else toast(res?.error || "打开终端失败");
          } catch (err) {
            toast("打开终端失败：" + (err?.message || err));
          }
        } else if (act === "delete") {
          if (!confirm(`确定删除服务器「${target.name || target.host}」吗？`)) return;
          try {
            const res = await api(`/api/cooperation/hosts/${encodeURIComponent(id)}`, { method: "DELETE" });
            hosts = res?.hosts || hosts.filter((x) => x.id !== id);
            delete snapshots[id];
            updateTabDot();
            renderHostsView();
            toast("✓ 已删除服务器");
          } catch (err) {
            toast("删除失败：" + (err?.message || err));
          }
        }
      });
    });

    updateTabDot();
  }

  async function loadHostsList() {
    try {
      const res = await api("/api/cooperation/hosts");
      hosts = Array.isArray(res?.hosts) ? res.hosts : [];
      snapshots = res?.snapshots && typeof res.snapshots === "object" ? res.snapshots : {};
      renderHostsView();
    } catch (err) {
      toast("加载服务器列表失败：" + (err?.message || err));
    }
  }

  async function refreshAllHosts(manual = false) {
    if (loadingAll) return;
    if (!hosts.length) {
      await loadHostsList();
      if (!hosts.length) return;
    }
    loadingAll = true;
    hosts.forEach((h) => probingIds.add(h.id));
    renderHostsView();
    try {
      const res = await api("/api/cooperation/hosts/metrics");
      if (Array.isArray(res?.hosts)) hosts = res.hosts;
      if (res?.snapshots) snapshots = { ...snapshots, ...res.snapshots };
      lastRefreshedAt = new Date().toISOString();
      if (manual) toast("✓ 服务器状态已刷新");
    } catch (err) {
      if (manual) toast("刷新服务器状态失败：" + (err?.message || err));
    } finally {
      loadingAll = false;
      probingIds.clear();
      renderHostsView();
    }
  }

  async function refreshSingleHost(id) {
    if (probingIds.has(id)) return;
    probingIds.add(id);
    renderHostsView();
    try {
      const res = await api(`/api/cooperation/hosts/metrics?id=${encodeURIComponent(id)}`);
      if (res?.snapshot) snapshots[id] = res.snapshot;
      lastRefreshedAt = new Date().toISOString();
    } catch (err) {
      toast("采集失败：" + (err?.message || err));
    } finally {
      probingIds.delete(id);
      renderHostsView();
    }
  }

  function openHostModal(hostObj) {
    const dlg = document.getElementById("hostModalDialog");
    if (!dlg) return;
    editingHostId = hostObj?.id || null;
    const titleEl = document.getElementById("hostModalTitle");
    if (titleEl) titleEl.textContent = editingHostId ? "编辑远程服务器" : "添加远程服务器";
    document.getElementById("hostNameInput").value = hostObj?.name || "";
    document.getElementById("hostAddrInput").value = hostObj?.host || "";
    document.getElementById("hostPortInput").value = hostObj?.port ?? 22;
    document.getElementById("hostUserInput").value = hostObj?.user || "root";
    document.getElementById("hostKeyInput").value = hostObj?.privateKey || "";
    const testOut = document.getElementById("hostTestResult");
    if (testOut) {
      testOut.style.display = "none";
      testOut.textContent = "";
      testOut.className = "host-test-result";
    }
    try { dlg.showModal(); } catch { dlg.setAttribute("open", "open"); }
  }

  function parseSshCommandInput(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    if (!/^ssh\s+/i.test(s) && !s.includes("@") && !/\s-p\s+\d+/.test(s)) return null;
    const tokens = s.replace(/^ssh\s+/i, "").split(/\s+/).filter(Boolean);
    let user = "", host = "", port = "";
    for (let i = 0; i < tokens.length; i += 1) {
      const tk = tokens[i];
      if ((tk === "-p" || tk === "-P") && tokens[i + 1]) {
        port = tokens[++i];
      } else if (/^-p(\d+)$/.test(tk)) {
        port = tk.slice(2);
      } else if (tk === "-l" && tokens[i + 1]) {
        user = tokens[++i];
      } else if (/^-[iIoFJbBcDEeLmOQRSWw]$/.test(tk) && tokens[i + 1]) {
        i += 1; // skip value of other ssh flags
      } else if (tk.startsWith("-")) {
        continue;
      } else if (!host) {
        if (tk.includes("@")) {
          const idx = tk.lastIndexOf("@");
          if (!user) user = tk.slice(0, idx);
          host = tk.slice(idx + 1);
        } else {
          host = tk;
        }
      }
    }
    if (!host) return null;
    return { user, host, port: port && /^\d+$/.test(port) ? Number(port) : null };
  }

  function readModalForm() {
    const rawAddr = document.getElementById("hostAddrInput")?.value?.trim() || "";
    const parsed = parseSshCommandInput(rawAddr);
    return {
      ...(editingHostId ? { id: editingHostId } : {}),
      name: document.getElementById("hostNameInput")?.value?.trim() || "",
      host: parsed?.host || rawAddr,
      port: parsed?.port || Number(document.getElementById("hostPortInput")?.value || 22),
      user: parsed?.user || document.getElementById("hostUserInput")?.value?.trim() || "root",
      privateKey: document.getElementById("hostKeyInput")?.value?.trim() || "",
      keyPath: "",
    };
  }

  function bindModalEvents() {
    const dlg = document.getElementById("hostModalDialog");
    if (!dlg) return;
    document.getElementById("btnCloseHostModal")?.addEventListener("click", () => dlg.close());
    document.getElementById("btnCancelHostModal")?.addEventListener("click", () => dlg.close());
    const addrInput = document.getElementById("hostAddrInput");
    addrInput?.addEventListener("input", () => {
      const parsed = parseSshCommandInput(addrInput.value);
      if (!parsed) return;
      addrInput.value = parsed.host;
      if (parsed.user) document.getElementById("hostUserInput").value = parsed.user;
      if (parsed.port) document.getElementById("hostPortInput").value = parsed.port;
    });

    document.getElementById("btnTestHostConn")?.addEventListener("click", async () => {
      const btn = document.getElementById("btnTestHostConn");
      const out = document.getElementById("hostTestResult");
      const payload = readModalForm();
      if (!payload.host) {
        toast("请先填写服务器地址");
        return;
      }
      if (btn) { btn.disabled = true; btn.textContent = "测试中…"; }
      if (out) {
        out.style.display = "block";
        out.className = "host-test-result";
        out.textContent = "正在通过 SSH 测试连接…";
      }
      try {
        const res = await api("/api/cooperation/hosts/test", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        const snap = res?.snapshot;
        if (snap?.ok) {
          const m = snap.metrics || {};
          if (out) {
            out.className = "host-test-result ok";
            out.textContent = `✓ 连接成功（${snap.latencyMs}ms）· ${m.osName || m.hostname || "Linux"} · CPU ${m.cpuPercent}% · 内存 ${m.memPercent}%`;
          }
        } else if (out) {
          out.className = "host-test-result err";
          out.textContent = `✕ ${snap?.error || res?.error || "连接失败"}`;
        }
      } catch (err) {
        if (out) {
          out.className = "host-test-result err";
          out.textContent = `✕ ${err?.message || "测试请求失败"}`;
        }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = "测试连接"; }
      }
    });

    document.getElementById("hostModalForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const saveBtn = document.getElementById("btnSaveHostModal");
      const payload = readModalForm();
      if (!payload.host) {
        toast("请填写服务器地址");
        return;
      }
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "保存中…"; }
      try {
        const res = await api("/api/cooperation/hosts", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!res?.ok) throw new Error(res?.error || "保存失败");
        hosts = res.hosts || hosts;
        dlg.close();
        renderHostsView();
        toast(`✓ 已保存服务器：${res.host?.name || payload.host}`);
        if (res.host?.id) refreshSingleHost(res.host.id);
      } catch (err) {
        toast("保存失败：" + (err?.message || err));
      } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "保存"; }
      }
    });
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(() => {
      if (tabActive && !document.hidden && hosts.length > 0) {
        refreshAllHosts(false);
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function activate() {
    tabActive = true;
    await loadHostsList();
    if (hosts.length > 0) {
      refreshAllHosts(false);
    }
    startPolling();
  }

  function deactivate() {
    tabActive = false;
    stopPolling();
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && tabActive && hosts.length > 0) {
      refreshAllHosts(false);
    }
  });

  bindModalEvents();

  window.__COOPERATION_HOSTS__ = {
    activate,
    deactivate,
    refreshAllHosts,
    openHostModal,
  };
})();
