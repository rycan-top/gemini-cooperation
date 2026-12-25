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
  let keepaliveBusyIds = new Set();
  let pendingDeleteId = "";
  let pendingDeleteTimer = null;
  let deletedIds = new Set();
  let hostsMutationSeq = 0;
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

  function fmtDateTimeShort(iso) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      const pad = (n) => String(n).padStart(2, "0");
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

  function tokenizeSshWords(input) {
    const tokens = [];
    let cur = "";
    let quote = "";
    const s = String(input || "").trim();
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (quote) {
        if (ch === "\\" && quote === '"' && i + 1 < s.length) {
          cur += s[++i];
        } else if (ch === quote) {
          quote = "";
        } else {
          cur += ch;
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (cur) {
          tokens.push(cur);
          cur = "";
        }
      } else if (ch === "\\" && i + 1 < s.length) {
        cur += s[++i];
      } else {
        cur += ch;
      }
    }
    if (cur) tokens.push(cur);
    return tokens;
  }

  function parseSshCommandInput(raw) {
    const s = String(raw || "").trim();
    if (!s) return null;
    const tokens = tokenizeSshWords(s);
    if (!tokens.length) return null;
    let idx = /^(?:\/[^\s]*\/)?ssh(?:\.exe)?$/i.test(tokens[0]) ? 1 : 0;
    let user = "";
    let host = "";
    let port = 22;
    let keyPath = "";
    for (; idx < tokens.length; idx += 1) {
      const tk = tokens[idx];
      if ((tk === "-p" || tk === "-P") && tokens[idx + 1]) {
        const p = Number(tokens[++idx]);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) port = p;
      } else if (/^-p(\d+)$/.test(tk)) {
        port = Number(tk.slice(2));
      } else if (tk === "-i" && tokens[idx + 1]) {
        keyPath = tokens[++idx];
      } else if (/^-i(.+)$/.test(tk)) {
        keyPath = tk.slice(2);
      } else if (tk === "-l" && tokens[idx + 1]) {
        user = tokens[++idx];
      } else if (/^-[IoFJbBcDEeLmOQRSWw]$/.test(tk) && tokens[idx + 1]) {
        idx += 1;
      } else if (tk.startsWith("-")) {
        continue;
      } else if (!host) {
        if (tk.includes("@")) {
          const at = tk.lastIndexOf("@");
          if (!user) user = tk.slice(0, at);
          host = tk.slice(at + 1);
        } else {
          host = tk;
        }
      } else {
        break;
      }
    }
    if (!host) return null;
    return { user: user || "root", host, port, keyPath };
  }

  function formatEditableSshCmd(h) {
    if (!h) return "";
    const parts = ["ssh"];
    if (h.keyPath) parts.push("-i", h.keyPath);
    parts.push(`${h.user || "root"}@${h.host}`);
    if (h.port && Number(h.port) !== 22) parts.push("-p", String(h.port));
    return parts.join(" ");
  }

  function renderHostCard(h) {
    const snap = snapshots[h.id] || null;
    const isProbing = probingIds.has(h.id);
    const isKeepaliveBusy = keepaliveBusyIds.has(h.id);
    const isConfirmDel = pendingDeleteId === h.id;
    const statusCls = !snap ? "pending" : (snap.ok ? "online" : "offline");
    const statusText = isProbing
      ? "采集中…"
      : !snap
        ? "待检测"
        : snap.ok
          ? `在线 · ${snap.latencyMs}ms`
          : "离线";
    const m = snap?.ok ? snap.metrics : null;
    const cmdLine = formatEditableSshCmd(h);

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
          <div class="host-error-hint">检查时间 ${esc(fmtClock(snap.checkedAt))} · 密钥 <code>${esc(h.keyPath || "默认本机 ssh / ssh-agent")}</code></div>
        </div>
      `;
    } else {
      bodyHtml = `<div class="host-pending-box">${isProbing ? "正在通过 SSH 采集系统状态…" : "点击右侧「刷新」拉取实时状态"}</div>`;
    }

    const kaOn = Boolean(h.keepaliveEnabled);
    const kaLog = h.keepaliveLogPath || (h.user === "root" ? "/root/keepalive.log" : "$HOME/keepalive.log");
    const kaParts = [];
    kaParts.push(kaOn ? `每日自动保活已开启（写入 ${kaLog}）` : "每日自动保活未开启");
    if (h.lastKeepaliveAt) {
      const kaTime = fmtDateTimeShort(h.lastKeepaliveAt);
      kaParts.push(
        h.lastKeepaliveOk
          ? `最近保活 ${kaTime}${h.lastKeepaliveOutput ? ` · ${h.lastKeepaliveOutput}` : ""}`
          : `最近保活失败 ${kaTime}${h.lastKeepaliveOutput ? ` · ${h.lastKeepaliveOutput}` : ""}`,
      );
    }
    const keepaliveBarHtml = `
      <div class="host-keepalive-bar${kaOn ? " is-on" : ""}${h.lastKeepaliveAt && h.lastKeepaliveOk === false ? " is-err" : ""}">
        <span class="host-keepalive-text">${esc(kaParts.join(" · "))}</span>
        <div class="host-keepalive-acts">
          <button class="btn xs${kaOn ? " is-keepalive-on" : " ghost"}" type="button" data-host-act="toggle-keepalive" data-host-id="${esc(h.id)}" title="每天自动 SSH 登录一次写入 keepalive.log">${kaOn ? "● 自动保活中" : "开启每日保活"}</button>
          <button class="btn xs" type="button" data-host-act="run-keepalive" data-host-id="${esc(h.id)}" ${isKeepaliveBusy ? "disabled" : ""} title="立即执行一次轻量 SSH 保活写入日志">${isKeepaliveBusy ? "保活中…" : "立即保活"}</button>
        </div>
      </div>
    `;

    return `
      <article class="host-card" data-host-id="${esc(h.id)}">
        <div class="host-card-head">
          <div class="host-card-title-wrap">
            <span class="host-status-dot ${statusCls}" aria-hidden="true"></span>
            <div class="host-card-ident">
              <div class="host-card-name">${esc(h.name || h.host)}</div>
              <div class="host-card-addr" title="${esc(cmdLine)}">${esc(cmdLine)}</div>
            </div>
          </div>
          <div class="host-card-actions">
            <span class="host-status-pill ${statusCls}">${esc(statusText)}</span>
            <button class="btn xs" type="button" data-host-act="terminal" data-host-id="${esc(h.id)}" title="在终端打开 SSH 会话">终端</button>
            <button class="btn xs" type="button" data-host-act="copy" data-host-id="${esc(h.id)}" title="复制 SSH 命令">复制</button>
            <button class="btn xs" type="button" data-host-act="refresh" data-host-id="${esc(h.id)}" ${isProbing ? "disabled" : ""}>刷新</button>
            <button class="btn xs" type="button" data-host-act="edit" data-host-id="${esc(h.id)}">编辑</button>
            <button class="btn xs danger${isConfirmDel ? " is-confirm-del" : ""}" type="button" data-host-act="delete" data-host-id="${esc(h.id)}">${isConfirmDel ? "确认删除？" : "删除"}</button>
          </div>
        </div>
        ${bodyHtml}
        ${keepaliveBarHtml}
      </article>
    `;
  }

  function clearPendingDelete() {
    pendingDeleteId = "";
    if (pendingDeleteTimer) {
      clearTimeout(pendingDeleteTimer);
      pendingDeleteTimer = null;
    }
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
          <div style="margin-bottom:12px;">直接填入本机 SSH 命令即可监控资源并开启每日自动保活，无需输入私钥、零服务端 Agent。</div>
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

        if (act !== "delete" && pendingDeleteId) {
          clearPendingDelete();
        }

        if (act === "refresh") {
          await refreshSingleHost(id);
        } else if (act === "edit") {
          openHostModal(target);
        } else if (act === "copy") {
          const cmd = target.sshCommand || formatEditableSshCmd(target);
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
        } else if (act === "toggle-keepalive") {
          const nextOn = !target.keepaliveEnabled;
          const prevOn = target.keepaliveEnabled;
          target.keepaliveEnabled = nextOn;
          hostsMutationSeq += 1;
          renderHostsView();
          try {
            const res = await api("/api/cooperation/hosts/keepalive", {
              method: "POST",
              body: JSON.stringify({ id, action: "toggle", enabled: nextOn }),
            });
            if (Array.isArray(res?.hosts)) {
              hosts = res.hosts.filter((x) => !deletedIds.has(x.id));
            }
            renderHostsView();
            toast(nextOn ? "✓ 已开启每日自动保活（每天轻量登录写一次日志）" : "已关闭自动保活");
          } catch (err) {
            target.keepaliveEnabled = prevOn;
            renderHostsView();
            toast("切换自动保活失败：" + (err?.message || err));
          }
        } else if (act === "run-keepalive") {
          if (keepaliveBusyIds.has(id)) return;
          keepaliveBusyIds.add(id);
          renderHostsView();
          try {
            const res = await api("/api/cooperation/hosts/keepalive", {
              method: "POST",
              body: JSON.stringify({ id, action: "run" }),
            });
            if (Array.isArray(res?.hosts)) {
              hosts = res.hosts.filter((x) => !deletedIds.has(x.id));
            }
            if (res?.ok) {
              toast(`✓ 保活成功：${res.result?.output || target.name || target.host}`);
            } else {
              toast(`保活失败：${res?.result?.error || res?.error || "SSH 执行失败"}`);
            }
          } catch (err) {
            toast("保活失败：" + (err?.message || err));
          } finally {
            keepaliveBusyIds.delete(id);
            renderHostsView();
          }
        } else if (act === "delete") {
          // Two-click inline confirm (WKWebView does not support window.confirm reliably!)
          if (pendingDeleteId !== id) {
            clearPendingDelete();
            pendingDeleteId = id;
            pendingDeleteTimer = setTimeout(() => {
              pendingDeleteId = "";
              pendingDeleteTimer = null;
              renderHostsView();
            }, 4000);
            renderHostsView();
            return;
          }
          clearPendingDelete();
          // Optimistic instant removal so UI reacts immediately and in-flight refreshes cannot resurrect it
          const backupHosts = hosts.slice();
          const backupSnap = snapshots[id];
          deletedIds.add(id);
          hostsMutationSeq += 1;
          hosts = hosts.filter((x) => x.id !== id);
          delete snapshots[id];
          updateTabDot();
          renderHostsView();
          try {
            const res = await api(`/api/cooperation/hosts/${encodeURIComponent(id)}`, { method: "DELETE" });
            if (Array.isArray(res?.hosts)) {
              hosts = res.hosts.filter((x) => !deletedIds.has(x.id));
            }
            updateTabDot();
            renderHostsView();
            toast("✓ 已删除服务器");
          } catch (err) {
            deletedIds.delete(id);
            hosts = backupHosts;
            if (backupSnap) snapshots[id] = backupSnap;
            updateTabDot();
            renderHostsView();
            toast("删除失败：" + (err?.message || err));
          }
        }
      });
    });

    updateTabDot();
  }

  async function loadHostsList() {
    const seq = hostsMutationSeq;
    try {
      const res = await api("/api/cooperation/hosts");
      if (seq !== hostsMutationSeq) return;
      hosts = (Array.isArray(res?.hosts) ? res.hosts : []).filter((x) => !deletedIds.has(x.id));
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
    const seq = hostsMutationSeq;
    loadingAll = true;
    hosts.forEach((h) => probingIds.add(h.id));
    renderHostsView();
    try {
      const res = await api("/api/cooperation/hosts/metrics");
      if (seq === hostsMutationSeq && Array.isArray(res?.hosts)) {
        hosts = res.hosts.filter((x) => !deletedIds.has(x.id));
      }
      if (res?.snapshots) {
        for (const [k, v] of Object.entries(res.snapshots)) {
          if (!deletedIds.has(k)) snapshots[k] = v;
        }
      }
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
    if (probingIds.has(id) || deletedIds.has(id)) return;
    probingIds.add(id);
    renderHostsView();
    try {
      const res = await api(`/api/cooperation/hosts/metrics?id=${encodeURIComponent(id)}`);
      if (!deletedIds.has(id) && res?.snapshot) snapshots[id] = res.snapshot;
      lastRefreshedAt = new Date().toISOString();
    } catch (err) {
      toast("采集失败：" + (err?.message || err));
    } finally {
      probingIds.delete(id);
      renderHostsView();
    }
  }

  function updateParsedPreview() {
    const cmdInput = document.getElementById("hostSshCmdInput");
    const preview = document.getElementById("hostParsedPreview");
    if (!cmdInput || !preview) return;
    const raw = cmdInput.value.trim();
    if (!raw) {
      preview.style.display = "none";
      preview.textContent = "";
      return;
    }
    const parsed = parseSshCommandInput(raw);
    preview.style.display = "block";
    if (!parsed) {
      preview.className = "host-parsed-preview is-err";
      preview.textContent = "未能解析主机地址，请输入如：ssh -i ~/.ssh/id_ed25519 root@host -p 22";
      return;
    }
    preview.className = "host-parsed-preview";
    preview.textContent = `解析目标：${parsed.user}@${parsed.host}:${parsed.port}` + (parsed.keyPath ? ` · 密钥 ${parsed.keyPath}` : " · 默认 ssh-agent");
  }

  function openHostModal(hostObj) {
    const dlg = document.getElementById("hostModalDialog");
    if (!dlg) return;
    editingHostId = hostObj?.id || null;
    const titleEl = document.getElementById("hostModalTitle");
    if (titleEl) titleEl.textContent = editingHostId ? "编辑远程服务器" : "添加远程服务器";
    const nameEl = document.getElementById("hostNameInput");
    const cmdEl = document.getElementById("hostSshCmdInput");
    const kaEl = document.getElementById("hostKeepaliveChk");
    if (nameEl) nameEl.value = hostObj?.name || "";
    if (cmdEl) cmdEl.value = hostObj ? formatEditableSshCmd(hostObj) : "";
    if (kaEl) kaEl.checked = Boolean(hostObj?.keepaliveEnabled);
    updateParsedPreview();
    const testOut = document.getElementById("hostTestResult");
    if (testOut) {
      testOut.style.display = "none";
      testOut.textContent = "";
      testOut.className = "host-test-result";
    }
    try { dlg.showModal(); } catch { dlg.setAttribute("open", "open"); }
  }

  function readModalForm() {
    const sshCommand = document.getElementById("hostSshCmdInput")?.value?.trim() || "";
    const parsed = parseSshCommandInput(sshCommand);
    return {
      ...(editingHostId ? { id: editingHostId } : {}),
      name: document.getElementById("hostNameInput")?.value?.trim() || "",
      sshCommand,
      host: parsed?.host || "",
      port: parsed?.port || 22,
      user: parsed?.user || "root",
      keyPath: parsed?.keyPath || "",
      privateKey: "",
      keepaliveEnabled: Boolean(document.getElementById("hostKeepaliveChk")?.checked),
    };
  }

  function bindModalEvents() {
    const dlg = document.getElementById("hostModalDialog");
    if (!dlg) return;
    document.getElementById("btnCloseHostModal")?.addEventListener("click", () => dlg.close());
    document.getElementById("btnCancelHostModal")?.addEventListener("click", () => dlg.close());
    document.getElementById("hostSshCmdInput")?.addEventListener("input", updateParsedPreview);

    document.getElementById("btnTestHostConn")?.addEventListener("click", async () => {
      const btn = document.getElementById("btnTestHostConn");
      const out = document.getElementById("hostTestResult");
      const payload = readModalForm();
      if (!payload.host) {
        toast("请先填写有效的 SSH 连接命令");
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
        toast("请填写有效的 SSH 连接命令");
        return;
      }
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "保存中…"; }
      try {
        hostsMutationSeq += 1;
        const res = await api("/api/cooperation/hosts", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!res?.ok) throw new Error(res?.error || "保存失败");
        if (res.host?.id) deletedIds.delete(res.host.id);
        hosts = (res.hosts || hosts).filter((x) => !deletedIds.has(x.id));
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
