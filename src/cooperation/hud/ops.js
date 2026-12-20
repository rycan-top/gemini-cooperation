/* Gemini Cooperation Ops Module: Tunnel One-Click Selector, Local PIN Gate, & Dual-Target Reverse Research Bridge */
(function () {
  const hooks = window.__COOPERATION_HOOKS__;
  if (!hooks) return;

  const { api, toast, esc, copyText } = hooks;

  let tunnelState = null;
  let tunnelSwitching = false;
  let pinState = null;
  let researchState = null;
  let toolCatalogState = null;
  let catalogSearchQuery = "";
  let catalogModeFilter = "all"; // all | ro | rw
  let auditModalTab = "audit";
  let auditModalData = {
    audit: { path: "", entries: [] },
    snapshots: { dir: "", snapshots: [] },
    trace: { enabled: false, path: "", entries: [] },
    control: { paused: false, reason: "", updatedAt: null },
  };

  // ===== 1. FLOATING LOCAL PIN APPROVAL BANNER =====
  function renderPinBanner() {
    const el = document.getElementById("pinApprovalBanner");
    if (!el) return;
    const pending = Array.isArray(pinState?.pending) ? pinState.pending : [];
    if (!pending.length) {
      el.style.display = "none";
      el.innerHTML = "";
      return;
    }

    const req = pending[0];
    el.style.display = "block";
    el.innerHTML =
      '<div class="pin-banner-inner">' +
        '<div class="pin-banner-head">' +
          '<span class="pin-banner-badge">🔐 本地 PIN 授权</span>' +
          '<strong>' + esc(req.tool) + '</strong>' +
          '<span class="card-meta">待确认 · 共 ' + pending.length + ' 条</span>' +
        '</div>' +
        (req.args_summary ? '<div class="pin-banner-args">' + esc(req.args_summary) + '</div>' : '') +
        '<div class="pin-banner-row">' +
          '<span class="card-meta">本次验证码：</span>' +
          '<code class="pin-code-display" title="核对验证码并输入放行">' + esc(req.pin) + '</code>' +
          '<input id="pinApproveInput" class="pin-input" type="text" inputmode="numeric" maxlength="6" placeholder="输入 6 位 PIN" autocomplete="off" />' +
          '<button id="btnPinAllowWindow" class="btn xs ok" type="button">放行 ' + esc(pinState?.ttl_minutes || 30) + ' 分钟</button>' +
          '<button id="btnPinAllowOnce" class="btn xs primary" type="button">仅放行本次</button>' +
          '<button id="btnPinDeny" class="btn xs danger" type="button">拒绝</button>' +
        '</div>' +
      '</div>';

    const submitDecision = async (action) => {
      const entered = (document.getElementById("pinApproveInput")?.value || "").trim();
      if (action !== "deny" && !entered) {
        toast("请输入上方显示的 6 位 PIN 码以确认授权");
        document.getElementById("pinApproveInput")?.focus();
        return;
      }
      try {
        const res = await api("/api/cooperation/pin/decision", {
          method: "POST",
          body: JSON.stringify({ id: req.id, pin: entered, action }),
        });
        if (res?.status) {
          pinState = res.status;
          renderPinBanner();
          renderPinSettings();
        }
        toast(action === "deny" ? "已拒绝本次操作" : (action === "allow_window" ? "PIN 已验证，已开启临时放行窗口" : "PIN 已验证，已放行本次操作"));
      } catch (err) {
        toast(err?.message || "PIN 校验失败");
      }
    };

    const btnWin = document.getElementById("btnPinAllowWindow");
    const btnOnce = document.getElementById("btnPinAllowOnce");
    const btnDeny = document.getElementById("btnPinDeny");
    const inp = document.getElementById("pinApproveInput");
    if (btnWin) btnWin.onclick = () => submitDecision("allow_window");
    if (btnOnce) btnOnce.onclick = () => submitDecision("allow_once");
    if (btnDeny) btnDeny.onclick = () => submitDecision("deny");
    if (inp) {
      inp.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submitDecision("allow_window");
        }
      };
    }
  }

  // ===== 2. TUNNEL ONE-CLICK SELECTOR (IN SETTINGS DIALOG) =====
  let tunnelConfigFocus = "";
  let tunnelSwitchSeq = 0;

  async function submitTunnelSwitch(payload, successMsg) {
    const seq = ++tunnelSwitchSeq;
    const prevState = tunnelState ? { ...tunnelState } : null;
    // 0ms optimistic UI switch: update active tab immediately without locking controls!
    if (tunnelState && payload?.provider) {
      const nextProv = payload.provider;
      const optNgrok = payload.ngrok_domain !== undefined ? payload.ngrok_domain : (tunnelState.ngrok_domain || "");
      const optCustom = payload.custom_public_url !== undefined ? payload.custom_public_url : (tunnelState.custom_public_url || "");
      const optUrl = nextProv === "custom" && optCustom
        ? (optCustom.replace(/\/+$/, "") + "/mcp")
        : (nextProv === "ngrok" && optNgrok ? ("https://" + optNgrok.replace(/^https?:\/\//i, "").replace(/\/mcp\/?$/i, "").replace(/\/+$/, "") + "/mcp") : (nextProv === "off" ? "" : tunnelState.mcp_url));
      tunnelState = {
        ...tunnelState,
        active_provider: nextProv,
        ngrok_domain: optNgrok,
        custom_public_url: optCustom,
        mcp_url: optUrl,
        starting: nextProv === "ngrok" || nextProv === "cloudflare" || nextProv === "tailscale",
        last_error: "",
      };
      tunnelConfigFocus = nextProv;
      renderTunnelSelector();
    }
    try {
      const res = await api("/api/cooperation/tunnel/switch", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (seq !== tunnelSwitchSeq) return;
      tunnelState = res;
      tunnelConfigFocus = res.active_provider || "";
      renderTunnelSelector();
      if (res.starting) {
        toast(successMsg + "（后台握手连接中…）");
      } else {
        toast(successMsg + (res.elapsed_ms != null ? (" (" + res.elapsed_ms + "ms)") : ""));
      }
    } catch (err) {
      if (seq !== tunnelSwitchSeq) return;
      if (prevState) tunnelState = prevState;
      toast("切换隧道失败：" + (err?.message || "请检查域名、二进制或网络"));
      renderTunnelSelector();
      refreshTunnelStatus();
    }
  }

  function renderTunnelSelector() {
    const root = document.getElementById("tunnelSelectorRoot");
    if (!root) return;
    if (!tunnelState) {
      root.innerHTML = '<div class="card-meta">正在检测隧道状态…</div>';
      return;
    }

    const active = tunnelState.active_provider || "off";
    const providers = tunnelState.providers || {};
    const panelMode = tunnelConfigFocus || active;
    const options = [
      ["ngrok", "ngrok", providers.ngrok],
      ["cloudflare", "Cloudflare", providers.cloudflare],
      ["tailscale", "Tailscale", providers.tailscale],
      ["custom", "自定义域名", providers.custom],
      ["off", "关闭", null],
    ];

    const btnsHtml = options
      .map(([key, label, info]) => {
        const disabled = tunnelSwitching || (info && info.installed === false);
        const title = info && info.installed === false ? (label + " 未安装") : ("切换到 " + label);
        const isActive = active === key;
        const isPendingFocus = !isActive && panelMode === key && (key === "ngrok" || key === "custom");
        return (
          '<button type="button" class="ops-seg-btn ' + (isActive ? "active" : (isPendingFocus ? "focus" : "")) + '" data-tunnel-switch="' + key + '" title="' + esc(title) + '"' + (disabled ? " disabled" : "") + '>' +
            esc(label) + (info && info.installed === false ? " (未装)" : "") +
          '</button>'
        );
      })
      .join("");

    let domainEditorHtml = "";
    if (panelMode === "ngrok") {
      const val = tunnelState.ngrok_domain || "";
      domainEditorHtml =
        '<div class="ops-domain-row">' +
          '<input id="tunnelNgrokDomainInput" type="text" value="' + esc(val) + '" placeholder="ngrok 固定域名（可选，如 xxx.ngrok-free.dev；留空则随机域名）" ' + (tunnelSwitching ? "disabled" : "") + ' />' +
          '<button id="btnApplyNgrokDomain" class="btn xs primary" type="button"' + (tunnelSwitching ? " disabled" : "") + '>' + (active === "ngrok" ? "应用并重启" : "启动 ngrok") + '</button>' +
        '</div>';
    } else if (panelMode === "custom") {
      const val = tunnelState.custom_public_url || "";
      domainEditorHtml =
        '<div class="ops-domain-row">' +
          '<input id="tunnelCustomDomainInput" type="text" value="' + esc(val) + '" placeholder="自有公网域名（如 https://mcp.yourdomain.com）" ' + (tunnelSwitching ? "disabled" : "") + ' />' +
          '<button id="btnApplyCustomDomain" class="btn xs primary" type="button"' + (tunnelSwitching ? " disabled" : "") + '>保存并启用</button>' +
        '</div>' +
        '<div class="card-meta" style="margin-top:4px;">适用于自建 Nginx / Caddy / frp / Cloudflare Named Tunnel，将公网 HTTPS 反向代理到 <code>127.0.0.1:3847</code>。</div>';
    }

    const urlLine = tunnelState.mcp_url
      ? '<div class="ops-url-row">' +
          '<code class="ops-url-code">' + esc(tunnelState.mcp_url) + '</code>' +
          (tunnelState.starting ? '<span class="card-meta" style="white-space:nowrap;">连接中…</span>' : '') +
          '<button id="btnCopyTunnelUrl" class="btn xs" type="button">复制</button>' +
        '</div>'
      : (tunnelState.starting
          ? '<div class="card-meta" style="margin-top:6px;">隧道进程已拉起，正在分配公网地址…</div>'
          : '<div class="card-meta" style="margin-top:6px;">当前未开启公网隧道（仅 127.0.0.1 本地模式）</div>');

    root.innerHTML =
      '<div class="ops-seg-bar">' + btnsHtml + '</div>' +
      domainEditorHtml +
      urlLine;

    root.querySelectorAll("[data-tunnel-switch]").forEach((btn) => {
      btn.onclick = async () => {
        const target = btn.dataset.tunnelSwitch;
        if (!target || tunnelSwitching) return;
        if (target === "custom") {
          tunnelConfigFocus = "custom";
          if (!tunnelState.custom_public_url) {
            renderTunnelSelector();
            document.getElementById("tunnelCustomDomainInput")?.focus();
            return;
          }
          await submitTunnelSwitch(
            { provider: "custom", custom_public_url: tunnelState.custom_public_url },
            "已切换为自定义公网域名",
          );
          return;
        }
        if (target === "ngrok") {
          tunnelConfigFocus = "ngrok";
          if (active !== "ngrok") {
            await submitTunnelSwitch(
              { provider: "ngrok", ngrok_domain: tunnelState.ngrok_domain || "" },
              "已切换隧道至 ngrok",
            );
          } else {
            renderTunnelSelector();
            document.getElementById("tunnelNgrokDomainInput")?.focus();
          }
          return;
        }
        tunnelConfigFocus = target;
        await submitTunnelSwitch(
          { provider: target },
          target === "off" ? "已关闭所有公网隧道" : ("已切换隧道至 " + target),
        );
      };
    });

    const applyNgrokBtn = document.getElementById("btnApplyNgrokDomain");
    const ngrokInput = document.getElementById("tunnelNgrokDomainInput");
    if (applyNgrokBtn && ngrokInput) {
      const doApplyNgrok = () =>
        submitTunnelSwitch(
          { provider: "ngrok", ngrok_domain: ngrokInput.value.trim() },
          ngrokInput.value.trim() ? "已绑定 ngrok 域名并重启隧道" : "已切换为 ngrok 随机域名",
        );
      applyNgrokBtn.onclick = doApplyNgrok;
      ngrokInput.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          doApplyNgrok();
        }
      };
    }

    const applyCustomBtn = document.getElementById("btnApplyCustomDomain");
    const customInput = document.getElementById("tunnelCustomDomainInput");
    if (applyCustomBtn && customInput) {
      const doApplyCustom = () => {
        const val = customInput.value.trim();
        if (!val) {
          toast("请先输入自定义公网域名（例如 https://mcp.yourdomain.com）");
          customInput.focus();
          return;
        }
        submitTunnelSwitch(
          { provider: "custom", custom_public_url: val },
          "已保存并启用自定义公网域名",
        );
      };
      applyCustomBtn.onclick = doApplyCustom;
      customInput.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          doApplyCustom();
        }
      };
    }

    const copyBtn = document.getElementById("btnCopyTunnelUrl");
    if (copyBtn && tunnelState.mcp_url) {
      copyBtn.onclick = () => copyText(tunnelState.mcp_url, "已复制公网 MCP URL");
    }
  }

  async function refreshTunnelStatus() {
    try {
      tunnelState = await api("/api/cooperation/tunnel/status");
      renderTunnelSelector();
    } catch {}
  }

  // ===== 3. LOCAL PIN GATE SETTINGS (IN SETTINGS DIALOG) =====
  function renderPinSettings() {
    const root = document.getElementById("pinGateSettingsRoot");
    if (!root) return;
    if (!pinState) {
      root.innerHTML = '<div class="card-meta">正在读取 PIN 门禁状态…</div>';
      return;
    }

    const enabled = Boolean(pinState.enabled);
    const unlocked = Boolean(pinState.unlocked && pinState.unlocked_until);
    const unlockTime = unlocked
      ? new Date(pinState.unlocked_until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
    const ttl = Number(pinState.ttl_minutes || 30);

    root.innerHTML =
      '<div class="ops-inline-row">' +
        '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;">' +
          '<input id="pinGateEnabledChk" type="checkbox"' + (enabled ? " checked" : "") + ' style="margin:0;" />' +
          '<span>首次写/执行操作需本地 6 位 PIN 确认</span>' +
        '</label>' +
        '<div style="display:flex;align-items:center;gap:6px;">' +
          '<select id="pinGateTtlSel" style="font-size:11.5px;padding:3px 6px;">' +
            '<option value="15"' + (ttl === 15 ? " selected" : "") + '>放行 15 分钟</option>' +
            '<option value="30"' + (ttl === 30 ? " selected" : "") + '>放行 30 分钟</option>' +
            '<option value="60"' + (ttl === 60 ? " selected" : "") + '>放行 60 分钟</option>' +
          '</select>' +
          (enabled && unlocked ? '<button id="btnPinLockNow" class="btn xs" type="button">立即重锁</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="card-meta" style="margin-top:4px;">' +
        (enabled
          ? (unlocked ? ('<span class="ink-dot ok" style="margin-right:5px;"></span>当前处于临时放行窗（至 ' + esc(unlockTime) + '）· 只读工具始终免审') : '<span class="ink-dot warn" style="margin-right:5px;"></span>已开启拦截 · 下一次写文件 / Shell / 派发任务将弹出 6 位本地 PIN 确认')
          : '<span class="ink-dot" style="margin-right:5px;"></span>未开启 · 写工具目前仅受 OAuth 2.1 与 /audit 紧急暂停开关保护') +
      '</div>';

    const chk = document.getElementById("pinGateEnabledChk");
    const sel = document.getElementById("pinGateTtlSel");
    const lockBtn = document.getElementById("btnPinLockNow");

    const saveCfg = async (extra = {}) => {
      try {
        const res = await api("/api/cooperation/pin/config", {
          method: "POST",
          body: JSON.stringify({
            enabled: Boolean(chk?.checked),
            ttl_minutes: Number(sel?.value || 30),
            ...extra,
          }),
        });
        if (res?.status) {
          pinState = res.status;
          renderPinSettings();
          renderPinBanner();
        }
        toast(extra.lock_now ? "已重新锁定 PIN 授权窗" : (chk?.checked ? "已开启本地 PIN 授权门禁" : "已关闭本地 PIN 授权门禁"));
      } catch (err) {
        toast("保存 PIN 配置失败：" + (err?.message || ""));
      }
    };

    if (chk) chk.onchange = () => saveCfg();
    if (sel) sel.onchange = () => saveCfg();
    if (lockBtn) lockBtn.onclick = () => saveCfg({ lock_now: true });
  }

  async function refreshPinStatus() {
    try {
      pinState = await api("/api/cooperation/pin/status");
      renderPinBanner();
      renderPinSettings();
    } catch {}
  }

  // ===== 4. DUAL-TARGET REVERSE RESEARCH BRIDGE (GEMINI WEB + GEMINI.APP) =====
  function statusBadge(st) {
    const map = {
      queued_for_web: ["Web 排队中", "accent"],
      queued_for_app: ["App 队列待发", "warn"],
      running: ["执行中", "accent"],
      completed: ["已完成", "ok"],
      needs_attention: ["需人工处理", "warn"],
      failed: ["失败", "bad"],
      cancelled: ["已取消", ""],
    };
    const [lbl, cls] = map[st] || [st || "未知", ""];
    return '<span class="news-badge ' + cls + '">' + esc(lbl) + '</span>';
  }

  function bindResearchActions(container) {
    container.querySelectorAll("[data-rj-complete]").forEach((btn) => {
      btn.onclick = async () => {
        const jobId = btn.dataset.rjComplete;
        const pasted = window.prompt("粘贴 Gemini.app / Gemini Web 返回的调研结果（将自动写入 RESEARCH_NOTE.md 并标记任务完成）：");
        if (!pasted || !pasted.trim()) return;
        try {
          await api("/api/cooperation/research/jobs/" + encodeURIComponent(jobId) + "/complete", {
            method: "POST",
            body: JSON.stringify({ result_markdown: pasted.trim(), source: "cooperation_ui" }),
          });
          toast("已回传结果并标记完成");
          await refreshResearchJobs();
        } catch (err) {
          toast("回传失败：" + (err?.message || ""));
        }
      };
    });

    container.querySelectorAll("[data-rj-cancel]").forEach((btn) => {
      btn.onclick = async () => {
        const jobId = btn.dataset.rjCancel;
        try {
          await api("/api/cooperation/research/jobs/" + encodeURIComponent(jobId) + "/cancel", {
            method: "POST",
            body: JSON.stringify({}),
          });
          toast("已取消反向调研任务");
          await refreshResearchJobs();
        } catch (err) {
          toast("取消失败：" + (err?.message || ""));
        }
      };
    });

    container.querySelectorAll("[data-rj-view]").forEach((btn) => {
      btn.onclick = async () => {
        const jobId = btn.dataset.rjView;
        try {
          const res = await api("/api/cooperation/research/jobs/" + encodeURIComponent(jobId));
          const md = res?.job?.result_markdown || res?.job?.result_summary || "(无结果内容)";
          const mdInput = document.getElementById("mdInput");
          if (mdInput) {
            mdInput.value = md;
            document.getElementById("syncDialog")?.close?.();
            document.querySelector('.tab-btn[data-tab="preview"]')?.click();
            toast("已载入调研结论到预览页");
          } else {
            copyText(md, "已复制调研结论");
          }
        } catch (err) {
          toast("读取结果失败：" + (err?.message || ""));
        }
      };
    });
  }

  function renderResearchQueueBanner() {
    const slot = document.getElementById("researchJobsQueueSlot");
    if (!slot) return;
    const jobs = Array.isArray(researchState?.jobs) ? researchState.jobs : [];
    const active = jobs.filter((j) => ["queued_for_app", "queued_for_web", "running", "needs_attention"].includes(j.status));
    if (!active.length) {
      slot.innerHTML = "";
      return;
    }

    slot.innerHTML =
      '<div class="ops-research-strip">' +
        '<div class="ops-research-strip-head">' +
          '<strong>反向调研任务（宿主 0 Token 等待中 · ' + active.length + ' 条）</strong>' +
          '<span class="card-meta">' + (researchState?.web_bridge?.online ? '<span class="ink-dot ok"></span>Web 扩展在线' : '<span class="ink-dot accent"></span>Gemini.app 队列模式') + '</span>' +
        '</div>' +
        active.slice(0, 3).map((j) => (
          '<div class="ops-rj-row">' +
            '<div style="min-width:0;flex:1;">' +
              '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                statusBadge(j.status) +
                '<span class="tag-quiet">' + esc(j.target === "gemini_web" ? "Gemini Web" : "Gemini.app") + '</span>' +
                '<span class="ops-rj-title">' + esc(j.title) + '</span>' +
              '</div>' +
            '</div>' +
            '<div style="display:flex;gap:5px;flex-shrink:0;">' +
              '<button class="btn xs primary" type="button" data-rj-complete="' + esc(j.id) + '">回传结果</button>' +
              '<button class="btn xs" type="button" data-rj-cancel="' + esc(j.id) + '">取消</button>' +
            '</div>' +
          '</div>'
        )).join("") +
      '</div>';

    bindResearchActions(slot);
  }

  function renderResearchSettings() {
    const root = document.getElementById("researchBridgeRoot");
    if (!root) return;
    if (!researchState) {
      root.innerHTML = '<div class="card-meta">正在读取反向调研桥状态…</div>';
      return;
    }

    const wb = researchState.web_bridge || {};
    const jobs = Array.isArray(researchState.jobs) ? researchState.jobs.slice(0, 5) : [];

    const jobsHtml = jobs.length
      ? '<div class="ops-rj-list">' +
          jobs.map((j) => (
            '<div class="ops-rj-row">' +
              '<div style="min-width:0;flex:1;">' +
                '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' +
                  statusBadge(j.status) +
                  '<span class="tag-quiet">' + esc(j.target === "gemini_web" ? "Web" : "App") + '</span>' +
                  '<span class="ops-rj-title">' + esc(j.title) + '</span>' +
                '</div>' +
                (j.error ? '<div class="card-meta" style="color:var(--warn);">' + esc(j.error) + '</div>' : '') +
              '</div>' +
              '<div style="display:flex;gap:4px;flex-shrink:0;">' +
                (j.status === "completed"
                  ? '<button class="btn xs" type="button" data-rj-view="' + esc(j.id) + '">看结论</button>'
                  : '<button class="btn xs primary" type="button" data-rj-complete="' + esc(j.id) + '">回传</button>') +
              '</div>' +
            '</div>'
          )).join("") +
        '</div>'
      : '<div class="card-meta" style="margin-top:6px;">暂无反向调研记录。Antigravity / Claude Code 可调用 MCP 工具 <code>start_gemini_research</code> 零 Token 外包任务。</div>';

    root.innerHTML =
      '<div class="ops-inline-row">' +
        '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<span class="news-badge ' + (wb.online ? "ok" : "") + '">' + (wb.online ? '<span class="ink-dot ok" style="margin-right:5px;"></span>Gemini Web 扩展在线' : '<span class="ink-dot" style="margin-right:5px;"></span>Gemini Web 扩展未连接') + '</span>' +
          '<span class="news-badge ok"><span class="ink-dot ok" style="margin-right:5px;"></span>Gemini.app 协作队列就绪</span>' +
        '</div>' +
        '<button id="btnRefreshResearchBridge" class="btn xs" type="button">刷新</button>' +
      '</div>' +
      '<div class="card-meta" style="margin-top:4px;">Chrome 扩展目录：<code>extensions/gemini-web-bridge</code>（未装扩展时 <code>target="auto"</code> 自动走 Gemini.app 队列 + <code>RESEARCH_NOTE.md</code> 自动回传）</div>' +
      jobsHtml;

    const refBtn = document.getElementById("btnRefreshResearchBridge");
    if (refBtn) refBtn.onclick = () => refreshResearchJobs();
    bindResearchActions(root);
  }

  function updateMcpTabBadge() {
    const badge = document.getElementById("mcpPendingBadge");
    const pinCount = Array.isArray(pinState?.pending) ? pinState.pending.length : 0;
    const jobCount = Array.isArray(researchState?.jobs)
      ? researchState.jobs.filter((j) => j.status === "queued" || j.status === "running").length
      : 0;
    if (pinCount > 0) {
      const pinFold = document.getElementById("mcpFoldPin");
      if (pinFold && !pinFold.open) pinFold.open = true;
    }
    if (jobCount > 0) {
      const resFold = document.getElementById("mcpFoldResearch");
      if (resFold && !resFold.open) resFold.open = true;
    }
    if (!badge) return;
    const total = pinCount + jobCount;
    badge.textContent = total > 0 ? String(total) : "";
    badge.classList.toggle("visible", total > 0);
  }

  async function refreshResearchJobs() {
    try {
      researchState = await api("/api/cooperation/research/jobs?limit=15");
      renderResearchQueueBanner();
      renderResearchSettings();
      updateMcpTabBadge();
    } catch {}
  }

  function applyMcpIdentityUi(control) {
    if (!control) return;
    const effName = String(control.effectiveServerName || control.serverName || "mac-mcp-server").trim() || "mac-mcp-server";
    const badge = document.getElementById("mcpServerNameBadge");
    if (badge) badge.textContent = effName;
    const input = document.getElementById("mcpServerNameInput");
    if (input && document.activeElement !== input) {
      input.value = String(control.serverName || effName);
    }
    const notifyOn = control.replyNotifyEnabled !== undefined ? Boolean(control.replyNotifyEnabled) : true;
    const skipFront = control.replyNotifySkipFrontmost !== undefined ? Boolean(control.replyNotifySkipFrontmost) : true;
    const notifyBadge = document.getElementById("mcpNotifyStateBadge");
    if (notifyBadge) notifyBadge.textContent = notifyOn ? (skipFront ? "已开启 · 前台免打扰" : "已开启") : "已关闭";
    const chkOn = document.getElementById("chkReplyNotifyEnabled");
    if (chkOn) chkOn.checked = notifyOn;
    const chkSkip = document.getElementById("chkReplyNotifySkipFront");
    if (chkSkip) {
      chkSkip.checked = skipFront;
      chkSkip.disabled = !notifyOn;
    }
    const wrapSkip = document.getElementById("wrapReplyNotifySkipFront");
    if (wrapSkip) wrapSkip.classList.toggle("is-disabled", !notifyOn);
    try {
      window.webkit?.messageHandlers?.setReplyNotifyConfig?.postMessage({
        enabled: notifyOn,
        skipFrontmost: skipFront,
      });
    } catch {}
  }

  async function saveReplyNotifyConfig(partial) {
    try {
      const res = await api("/api/cooperation/control/reply-notify", {
        method: "POST",
        body: JSON.stringify(partial),
      });
      applyMcpIdentityUi(res?.control);
      const on = res?.control?.replyNotifyEnabled !== false;
      toast(on ? "✓ 已更新回复完成通知设置" : "✓ 已关闭回复完成桌面通知");
    } catch (err) {
      toast("保存通知设置失败：" + (err?.message || err));
    }
  }

  document.getElementById("chkReplyNotifyEnabled")?.addEventListener("change", (e) => {
    saveReplyNotifyConfig({ enabled: Boolean(e.currentTarget.checked) });
  });
  document.getElementById("chkReplyNotifySkipFront")?.addEventListener("change", (e) => {
    saveReplyNotifyConfig({ skip_frontmost: Boolean(e.currentTarget.checked) });
  });
  document.getElementById("btnTestReplyNotify")?.addEventListener("click", () => {
    if (window.webkit?.messageHandlers?.testReplyNotify) {
      window.webkit.messageHandlers.testReplyNotify.postMessage({});
      toast("已发送 App 图标测试通知");
    } else {
      toast("请在原生菜单栏 App 浮窗中测试桌面通知");
    }
  });

  async function refreshMcpIdentity() {
    try {
      const res = await api("/api/cooperation/control/status");
      applyMcpIdentityUi(res?.control);
    } catch {}
  }

  async function saveMcpServerName(rawName) {
    const saveBtn = document.getElementById("btnSaveMcpServerName");
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api("/api/cooperation/control/server-name", {
        method: "POST",
        body: JSON.stringify({ server_name: String(rawName || "").trim() }),
      });
      applyMcpIdentityUi(res?.control);
      const eff = res?.control?.effectiveServerName || "mac-mcp-server";
      toast(rawName ? ("✓ MCP 名称已保存：" + eff) : ("✓ 已恢复默认 MCP 名称：" + eff));
    } catch (err) {
      toast("保存 MCP 名称失败：" + (err?.message || err));
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  document.getElementById("btnSaveMcpServerName")?.addEventListener("click", () => {
    const input = document.getElementById("mcpServerNameInput");
    saveMcpServerName(input ? input.value : "");
  });
  document.getElementById("btnResetMcpServerName")?.addEventListener("click", () => {
    const input = document.getElementById("mcpServerNameInput");
    if (input) input.value = "";
    saveMcpServerName("");
  });
  document.getElementById("mcpServerNameInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveMcpServerName(e.currentTarget.value);
    }
  });

  // ===== 5. MCP TOOL CATALOG (CATEGORIZED ALL REGISTERED TOOLS) =====
  function renderToolCatalog() {
    const root = document.getElementById("mcpToolCatalogRoot");
    const countEl = document.getElementById("mcpCatalogCountMeta");
    if (!root) return;
    if (!toolCatalogState) {
      root.innerHTML = '<div class="card-meta">正在读取已注册 MCP 工具分类…</div>';
      return;
    }

    const total = Number(toolCatalogState.total || 0);
    const roCount = Number(toolCatalogState.read_only_count || 0);
    const rwCount = Number(toolCatalogState.write_count || 0);
    const categories = Array.isArray(toolCatalogState.categories) ? toolCatalogState.categories : [];
    if (countEl) {
      countEl.textContent = "共 " + total + " 个工具 · " + categories.length + " 个分类（Profile: " + (toolCatalogState.profile || "coding") + "）";
    }

    const q = catalogSearchQuery.trim().toLowerCase();
    const filteredCategories = categories
      .map((cat) => {
        const catMatches = q && String(cat.label || "").toLowerCase().includes(q);
        const tools = (cat.tools || []).filter((t) => {
          if (catalogModeFilter === "ro" && !t.read_only) return false;
          if (catalogModeFilter === "rw" && t.read_only) return false;
          if (!q || catMatches) return true;
          return (
            String(t.name || "").toLowerCase().includes(q) ||
            String(t.description || "").toLowerCase().includes(q)
          );
        });
        return { ...cat, tools };
      })
      .filter((cat) => cat.tools.length > 0);

    const groupsHtml = filteredCategories.length
      ? filteredCategories
          .map((cat) => (
            '<div class="mcp-cat-card">' +
              '<div class="mcp-cat-head">' +
                '<span class="mcp-cat-title">' + esc(cat.label) + '</span>' +
                '<span class="mcp-cat-count">' + cat.tools.length + '</span>' +
              '</div>' +
              '<div class="mcp-cat-tools">' +
                cat.tools.map((t, idx) => (
                  '<button type="button" class="mcp-tool-pill ' + (t.read_only ? "ro" : "rw") + '" data-copy-tool="' + esc(t.name) + '" title="' + esc((t.read_only ? "[只读] " : "[写/执行] ") + (t.description || t.name)) + '">' +
                    '<span class="ink-dot ' + (t.read_only ? "ok" : "warn") + '"></span>' +
                    '<code>' + esc(t.name) + '</code>' +
                  '</button>' +
                  (idx < cat.tools.length - 1 ? '<span class="mcp-tool-sep" aria-hidden="true">、</span>' : '')
                )).join("") +
              '</div>' +
            '</div>'
          ))
          .join("")
      : '<div class="card-meta" style="padding:10px 4px;">没有匹配的 MCP 工具</div>';

    root.innerHTML =
      '<div class="mcp-catalog-bar">' +
        '<input id="mcpCatalogSearchInput" class="mcp-catalog-search" type="search" value="' + esc(catalogSearchQuery) + '" placeholder="搜索分类或工具名称（点击工具名可复制）…" />' +
        '<div class="style-seg" role="group" aria-label="按读写权限筛选">' +
          '<button type="button" class="style-seg-btn' + (catalogModeFilter === "all" ? " active" : "") + '" data-cat-mode="all">全部 (' + total + ')</button>' +
          '<button type="button" class="style-seg-btn' + (catalogModeFilter === "ro" ? " active" : "") + '" data-cat-mode="ro">只读 (' + roCount + ')</button>' +
          '<button type="button" class="style-seg-btn' + (catalogModeFilter === "rw" ? " active" : "") + '" data-cat-mode="rw">写/执行 (' + rwCount + ')</button>' +
        '</div>' +
      '</div>' +
      '<div class="mcp-catalog-list">' + groupsHtml + '</div>';

    const searchInp = document.getElementById("mcpCatalogSearchInput");
    if (searchInp) {
      searchInp.oninput = (e) => {
        catalogSearchQuery = e.target.value;
        const pos = e.target.selectionStart;
        renderToolCatalog();
        const nextInp = document.getElementById("mcpCatalogSearchInput");
        if (nextInp) {
          nextInp.focus();
          if (typeof pos === "number") nextInp.setSelectionRange(pos, pos);
        }
      };
    }
    root.querySelectorAll("[data-cat-mode]").forEach((btn) => {
      btn.onclick = () => {
        catalogModeFilter = btn.dataset.catMode || "all";
        renderToolCatalog();
      };
    });
    root.querySelectorAll("[data-copy-tool]").forEach((btn) => {
      btn.onclick = () => {
        const name = btn.dataset.copyTool;
        if (name) copyText(name, "已复制工具名：" + name);
      };
    });
  }

  async function refreshToolCatalog() {
    try {
      toolCatalogState = await api("/api/cooperation/tools/catalog");
      renderToolCatalog();
    } catch {}
  }

  // ===== 6. IN-APP AUDIT MODAL (NO EXTERNAL LINK JUMP) =====
  function renderAuditModalControl() {
    const bar = document.getElementById("auditModalCtrlBar");
    const badge = document.getElementById("auditModalCtrlBadge");
    const desc = document.getElementById("auditModalCtrlDesc");
    const btn = document.getElementById("btnAuditModalTogglePause");
    const ctrl = auditModalData.control || {};
    if (!bar || !badge || !desc || !btn) return;
    if (ctrl.paused) {
      bar.classList.add("is-paused");
      badge.className = "news-badge bad";
      badge.textContent = "已暂停写入与执行";
      desc.textContent = "非只读工具已被本机拦截（只读工具仍可用）。" + (ctrl.updatedAt ? (" 暂停时间：" + ctrl.updatedAt.replace("T", " ").slice(0, 19)) : "");
      btn.className = "btn xs ok";
      btn.textContent = "恢复控制";
    } else {
      bar.classList.remove("is-paused");
      badge.className = "news-badge ok";
      badge.textContent = "正常运行中";
      desc.textContent = "所有读写与执行工具正常放行。可随时暂停写入与执行（不断开 MCP 连接，只读工具仍可用）。";
      btn.className = "btn xs danger";
      btn.textContent = "暂停写入与执行";
    }
  }

  function renderAuditModalBody() {
    renderAuditModalControl();
    const q = (document.getElementById("auditModalFilter")?.value || "").trim().toLowerCase();
    const pathEl = document.getElementById("auditModalPathLabel");
    const contentEl = document.getElementById("auditModalContent");
    const countPill = document.getElementById("auditModalCountPill");
    if (!contentEl) return;

    if (auditModalTab === "audit") {
      const all = Array.isArray(auditModalData.audit?.entries) ? auditModalData.audit.entries : [];
      const rows = all.filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q));
      if (pathEl) pathEl.textContent = "日志文件：" + (auditModalData.audit?.path || "(disabled)");
      if (countPill) countPill.textContent = "审计 " + rows.length + " 条";
      if (!rows.length) {
        contentEl.innerHTML = '<div class="empty">暂无匹配的审计记录</div>';
        return;
      }
      contentEl.innerHTML =
        '<table class="audit-table"><thead><tr><th>时间</th><th>工具</th><th>状态</th><th>耗时</th><th>参数摘要</th></tr></thead><tbody>' +
        rows.map((e) => (
          '<tr>' +
            '<td class="audit-td-time">' + esc((e.timestamp || "").replace("T", " ").slice(0, 19)) + '</td>' +
            '<td><code>' + esc(e.tool) + '</code></td>' +
            '<td><span class="news-badge ' + (e.ok ? "ok" : "bad") + '">' + (e.ok ? "OK" : "ERR") + '</span></td>' +
            '<td class="audit-td-num">' + esc(e.durationMs ?? "-") + ' ms</td>' +
            '<td class="audit-td-args"><code>' + esc(JSON.stringify(e.args || {})) + (e.error ? (" | ERR: " + esc(e.error)) : "") + '</code></td>' +
          '</tr>'
        )).join("") +
        '</tbody></table>';
    } else if (auditModalTab === "snapshots") {
      const all = Array.isArray(auditModalData.snapshots?.snapshots) ? auditModalData.snapshots.snapshots : [];
      const rows = all.filter((s) => !q || (String(s.targetPath || "") + " " + String(s.id || "")).toLowerCase().includes(q));
      if (pathEl) pathEl.textContent = "快照目录：" + (auditModalData.snapshots?.dir || "");
      if (countPill) countPill.textContent = "快照 " + rows.length + " 份";
      if (!rows.length) {
        contentEl.innerHTML = '<div class="empty">暂无文件快照</div>';
        return;
      }
      contentEl.innerHTML =
        '<table class="audit-table"><thead><tr><th>时间</th><th>快照 ID</th><th>目标文件</th><th>大小</th></tr></thead><tbody>' +
        rows.map((s) => (
          '<tr>' +
            '<td class="audit-td-time">' + esc((s.createdAt || "").replace("T", " ").slice(0, 19)) + '</td>' +
            '<td><code>' + esc(s.id) + '</code></td>' +
            '<td class="audit-td-args"><code>' + esc(s.targetPath) + '</code></td>' +
            '<td class="audit-td-num">' + esc(s.size) + ' B</td>' +
          '</tr>'
        )).join("") +
        '</tbody></table>';
    } else {
      const all = Array.isArray(auditModalData.trace?.entries) ? auditModalData.trace.entries : [];
      const rows = all.filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q));
      if (pathEl) {
        pathEl.textContent = "状态：" + (auditModalData.trace?.enabled ? "已开启" : "未开启（设 MAC_MCP_TRACE_TRANSPORT=1 开启）") + " · 文件：" + (auditModalData.trace?.path || "");
      }
      if (countPill) countPill.textContent = "诊断 " + rows.length + " 条";
      if (!rows.length) {
        contentEl.innerHTML = '<div class="empty">暂无传输层诊断记录</div>';
        return;
      }
      contentEl.innerHTML =
        '<table class="audit-table"><thead><tr><th>时间</th><th>HTTP</th><th>状态码</th><th>耗时</th><th>RPC / 工具</th><th>错误</th></tr></thead><tbody>' +
        rows.map((e) => (
          '<tr>' +
            '<td class="audit-td-time">' + esc((e.timestamp || "").replace("T", " ").slice(0, 19)) + '</td>' +
            '<td><code>' + esc((e.method || "") + " " + (e.path || "")) + '</code></td>' +
            '<td><span class="news-badge ' + (e.status && e.status < 400 ? "ok" : "bad") + '">' + esc(e.status ?? "-") + '</span></td>' +
            '<td class="audit-td-num">' + esc(e.durationMs ?? "-") + ' ms</td>' +
            '<td><code>' + esc([e.rpcMethod, e.toolName].filter(Boolean).join(" -> ") || "-") + '</code></td>' +
            '<td class="audit-td-args"><code>' + esc(e.error || "-") + '</code></td>' +
          '</tr>'
        )).join("") +
        '</tbody></table>';
    }
  }

  async function loadAuditModalData() {
    const contentEl = document.getElementById("auditModalContent");
    if (contentEl && !auditModalData.audit.entries.length && !auditModalData.snapshots.snapshots.length) {
      contentEl.innerHTML = '<div class="empty">正在加载审计数据…</div>';
    }
    const [a, s, t, c] = await Promise.all([
      fetch("/api/dashboard/audit?limit=120").then((r) => r.json()).catch(() => ({ path: "", entries: [] })),
      fetch("/api/dashboard/snapshots?limit=80").then((r) => r.json()).catch(() => ({ dir: "", snapshots: [] })),
      fetch("/api/dashboard/trace?limit=120").then((r) => r.json()).catch(() => ({ enabled: false, path: "", entries: [] })),
      fetch("/api/dashboard/control").then((r) => r.json()).catch(() => ({ paused: false, reason: "", updatedAt: null })),
    ]);
    auditModalData = { audit: a, snapshots: s, trace: t, control: c };
    renderAuditModalBody();
  }

  function openAuditModal() {
    const dlg = document.getElementById("auditDialog");
    if (!dlg) return;
    if (!dlg.open) dlg.showModal();
    const body = dlg.querySelector(".dialog-scroll-body");
    if (body) body.scrollTop = 0;
    loadAuditModalData();
  }

  document.getElementById("btnOpenAuditModal")?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openAuditModal();
  });
  document.getElementById("btnAuditModalRefresh")?.addEventListener("click", () => loadAuditModalData());
  document.getElementById("auditModalFilter")?.addEventListener("input", renderAuditModalBody);
  document.querySelectorAll("[data-audit-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      auditModalTab = btn.dataset.auditTab || "audit";
      document.querySelectorAll("[data-audit-tab]").forEach((b) => b.classList.toggle("active", b === btn));
      renderAuditModalBody();
    });
  });
  document.getElementById("btnAuditModalTogglePause")?.addEventListener("click", async () => {
    const nextPaused = !Boolean(auditModalData.control?.paused);
    try {
      const res = await fetch("/api/dashboard/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: nextPaused, reason: nextPaused ? "Paused from in-app audit modal" : "" }),
      }).then((r) => r.json());
      if (res) {
        auditModalData.control = res;
        renderAuditModalControl();
        window.__COOPERATION_HUD__?.refreshToolsAndControl?.();
        toast(nextPaused ? "已暂停所有写入与执行工具" : "已恢复写入与执行控制");
      }
    } catch (err) {
      toast("切换安全控制状态失败：" + (err?.message || ""));
    }
  });

  async function refreshAll() {
    await Promise.allSettled([
      refreshMcpIdentity(),
      refreshTunnelStatus(),
      refreshPinStatus(),
      refreshResearchJobs(),
      refreshToolCatalog(),
      window.__COOPERATION_HUD__?.refreshToolsAndControl?.(),
    ]);
    updateMcpTabBadge();
  }

  // Wire into Cooperation SSE and MCP Tab
  const prevSse = window.__onCooperationSseEvent;
  window.__onCooperationSseEvent = (evtName, payload) => {
    if (typeof prevSse === "function") {
      try { prevSse(evtName, payload); } catch {}
    }
    if (evtName === "control_state" && payload?.control) {
      applyMcpIdentityUi(payload.control);
    } else if (evtName === "pin_state") {
      pinState = payload;
      renderPinBanner();
      renderPinSettings();
      updateMcpTabBadge();
    } else if (evtName === "pin_approval_required") {
      refreshPinStatus().then(updateMcpTabBadge);
    } else if (evtName === "tunnel_updated") {
      const prevStarting = Boolean(tunnelState?.starting);
      tunnelState = payload;
      renderTunnelSelector();
      if (payload?.last_error) {
        toast("隧道启动失败：" + payload.last_error);
      } else if (prevStarting && !payload?.starting && payload?.mcp_url) {
        toast("✓ 隧道已就绪：" + payload.mcp_url);
      }
    } else if (evtName === "research_job") {
      refreshResearchJobs();
    }
  };

  document.getElementById("btnRefreshMcpTab")?.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    refreshAll();
  });

  window.__COOPERATION_OPS__ = {
    refreshAll,
    refreshMcpIdentity,
    refreshTunnelStatus,
    refreshPinStatus,
    refreshResearchJobs,
    refreshToolCatalog,
    openAuditModal,
  };

  // Initial lightweight checks
  setTimeout(() => {
    refreshMcpIdentity();
    refreshPinStatus().then(updateMcpTabBadge);
    refreshResearchJobs();
    refreshToolCatalog();
  }, 800);
})();
