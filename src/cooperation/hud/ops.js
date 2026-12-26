/* Gemini Cooperation Ops Module: Tunnel One-Click Selector, Local PIN Gate, & Dual-Target Reverse Research Bridge */
(function () {
  const hooks = window.__COOPERATION_HOOKS__;
  if (!hooks) return;

  const { api, toast, esc, copyText } = hooks;

  let tunnelState = null;
  let tunnelOptionsView = null;
  let tunnelSwitching = false;
  let sseConnectedState = true;
  let mcpProbing = false;
  let mcpStartingLocal = false;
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
  let tunnelStartingFallbackTimer = null;
  let autoTunnelApplyAttempted = false;

  async function submitTunnelSwitch(payload, successMsg, { silent = false } = {}) {
    const seq = ++tunnelSwitchSeq;
    const prevState = tunnelState ? { ...tunnelState } : null;
    if (tunnelStartingFallbackTimer) {
      clearTimeout(tunnelStartingFallbackTimer);
      tunnelStartingFallbackTimer = null;
    }
    // 0ms optimistic UI switch: turn chip immediately to 连接中 instead of lingering red
    if (tunnelState && payload?.provider) {
      const nextProv = payload.provider;
      const optNgrok = payload.ngrok_domain !== undefined ? payload.ngrok_domain : (tunnelState.ngrok_domain || "");
      const optCustom = payload.custom_public_url !== undefined ? payload.custom_public_url : (tunnelState.custom_public_url || "");
      const optUrl = nextProv === "custom" && optCustom
        ? (optCustom.replace(/\/+$/, "") + "/mcp")
        : (nextProv === "ngrok" && optNgrok ? ("https://" + optNgrok.replace(/^https?:\/\//i, "").replace(/\/mcp\/?$/i, "").replace(/\/+$/, "") + "/mcp") : (nextProv === "off" ? "" : tunnelState.mcp_url));
      const nextStarting = nextProv === "ngrok" || nextProv === "cloudflare" || nextProv === "tailscale";
      const prevLayer = tunnelState.tunnel_layer || {};
      tunnelState = {
        ...tunnelState,
        active_provider: nextProv,
        ngrok_domain: optNgrok,
        custom_public_url: optCustom,
        mcp_url: optUrl,
        starting: nextStarting,
        last_error: "",
        tunnel_layer: {
          ...prevLayer,
          provider: nextProv,
          label: nextProv === "ngrok" ? "ngrok" : (nextProv === "custom" ? "自定义域名" : (nextProv === "off" ? "未开启" : nextProv)),
          state: nextProv === "off" ? "off" : (nextStarting ? "connecting" : "unknown"),
          mcp_url: optUrl,
          probe_error: null,
        },
      };
      tunnelConfigFocus = nextProv;
      renderTunnelSelector();
      renderMcpStatusPill();
    }
    try {
      const res = await api("/api/cooperation/tunnel/switch", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (seq !== tunnelSwitchSeq) return false;
      const prevLocal = tunnelState?.local_mcp || null;
      tunnelState = res?.local_mcp ? res : { ...res, ...(prevLocal ? { local_mcp: prevLocal } : {}) };
      tunnelConfigFocus = res.active_provider || "";
      renderTunnelSelector();
      renderMcpStatusPill();
      if (res.starting) {
        if (!silent && successMsg) toast(successMsg + "（后台握手连接中…）");
        // Safety fallback poll in case SSE missed the background completion event
        tunnelStartingFallbackTimer = setTimeout(() => {
          tunnelStartingFallbackTimer = null;
          if (seq === tunnelSwitchSeq && tunnelState?.starting) {
            refreshTunnelStatus({ probe: true, force: true });
          }
        }, 4500);
      } else {
        const layerState = res?.tunnel_layer?.state;
        if (layerState === "connected") {
          if (!silent) toast("✓ " + (successMsg || "公网隧道已连通"));
        } else if (layerState === "disconnected") {
          if (!silent) toast("隧道未连通：" + (res?.tunnel_layer?.probe_error || res?.last_error || "请检查隧道进程与网络"));
        } else if (!silent && successMsg) {
          toast(successMsg);
        }
        if (res.active_provider && res.active_provider !== "off" && layerState !== "connected") {
          setTimeout(() => {
            if (seq === tunnelSwitchSeq) refreshTunnelStatus({ probe: true, force: true });
          }, 300);
        }
      }
    } catch (err) {
      if (seq !== tunnelSwitchSeq) return;
      if (prevState) tunnelState = prevState;
      if (!silent) toast("切换隧道失败：" + (err?.message || "请检查域名、二进制或网络"));
      renderTunnelSelector();
      renderMcpStatusPill();
      refreshTunnelStatus({ probe: true });
    }
  }

  let tunnelUrlEditing = false;

  function normalizeUserTunnelAddress(raw, mode) {
    const s = String(raw || "").trim();
    if (!s) return { fullUrl: "", ngrokDomain: "", customBase: "" };
    let withProto = /^https?:\/\//i.test(s) ? s : ("https://" + s.replace(/^\/+/, ""));
    withProto = withProto.replace(/\/+$/, "");
    const base = withProto.replace(/\/mcp$/i, "");
    const hostOnly = base.replace(/^https?:\/\//i, "").split("/")[0].trim();
    return {
      fullUrl: base + "/mcp",
      ngrokDomain: mode === "ngrok" ? hostOnly : "",
      customBase: base,
    };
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
      ["custom", "自定义地址", providers.custom],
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
    let mergedUrlIntoEditor = false;
    const startingBadge = tunnelState.starting
      ? '<span class="card-meta" style="white-space:nowrap;">连接中…</span>'
      : "";
    const copyInlineBtn = tunnelState.mcp_url
      ? '<button id="btnCopyTunnelUrl" class="btn xs" type="button" title="' + esc("复制 " + tunnelState.mcp_url) + '">复制</button>'
      : "";

    if (panelMode === "ngrok" || panelMode === "custom") {
      const savedFullUrl = panelMode === "ngrok"
        ? (tunnelState.ngrok_domain
            ? ("https://" + tunnelState.ngrok_domain.replace(/^https?:\/\//i, "").replace(/\/mcp$/i, "") + "/mcp")
            : (active === "ngrok" ? (tunnelState.mcp_url || "") : ""))
        : (tunnelState.custom_public_url ? (tunnelState.custom_public_url.replace(/\/+$/, "").replace(/\/mcp$/i, "") + "/mcp") : "");
      const hasSaved = Boolean(savedFullUrl);
      const isEditing = tunnelUrlEditing || !hasSaved;
      mergedUrlIntoEditor = true;
      const copyEditorBtn = hasSaved
        ? '<button id="btnCopyTunnelUrl" class="btn xs" type="button" data-copy-url="' + esc(savedFullUrl) + '" title="' + esc("复制 " + savedFullUrl) + '">复制</button>'
        : "";
      const placeholder = panelMode === "ngrok"
        ? "填写完整公网地址（如 https://xxx.ngrok-free.dev/mcp）"
        : "填写完整公网地址（如 https://mcp.yourdomain.com/mcp）";
      domainEditorHtml =
        '<div class="ops-domain-row">' +
          '<input id="tunnelFullUrlInput" type="url" value="' + esc(savedFullUrl) + '" placeholder="' + esc(placeholder) + '" style="flex:1;min-width:180px;" ' + ((tunnelSwitching || !isEditing) ? "readonly" : "") + (tunnelSwitching ? " disabled" : "") + ' />' +
          (hasSaved && !isEditing ? startingBadge + copyEditorBtn : "") +
          (isEditing
            ? '<button id="btnSaveTunnelAddress" class="btn xs primary" type="button"' + (tunnelSwitching ? " disabled" : "") + '>保存</button>'
            : '<button id="btnEditTunnelAddress" class="btn xs" type="button"' + (tunnelSwitching ? " disabled" : "") + '>编辑</button>') +
        '</div>' +
        (panelMode === "custom"
          ? '<div class="card-meta" style="margin-top:4px;">保存后自动连接并校验（将公网 HTTPS 反向代理到 <code>127.0.0.1:3847</code>）。</div>'
          : '<div class="card-meta" style="margin-top:4px;">填写完整地址后点「保存」将自动绑定并连接公网隧道。</div>');
    }

    const urlLine = mergedUrlIntoEditor
      ? ""
      : (tunnelState.mcp_url
          ? '<div class="ops-url-row">' +
              '<code class="ops-url-code">' + esc(tunnelState.mcp_url) + '</code>' +
              startingBadge +
              copyInlineBtn +
            '</div>'
          : (tunnelState.starting
              ? '<div class="card-meta" style="margin-top:6px;">隧道进程已拉起，正在分配公网地址…</div>'
              : '<div class="card-meta" style="margin-top:6px;">当前未开启公网隧道（仅 127.0.0.1 本地模式）</div>'));

    const oauthInfo = tunnelState.oauth_persistence || null;
    const hasFixedDomain =
      (active === "ngrok" && Boolean(tunnelState.ngrok_domain)) ||
      (active === "custom" && Boolean(tunnelState.custom_public_url));
    const oauthMetaParts = [];
    if (hasFixedDomain) {
      oauthMetaParts.push("✓ 固定地址 · 重启自恢复");
    } else if (active === "ngrok") {
      oauthMetaParts.push("⚠ 未填固定地址 · 建议填写后保存");
    } else if (active === "cloudflare") {
      oauthMetaParts.push("⚠ 临时域名 · 重启会变");
    }
    if (oauthInfo) {
      const modeBadge = oauthInfo.exists
        ? ("已授权 " + (oauthInfo.client_count || 0) + " 个客户端")
        : "授权后自动保存";
      oauthMetaParts.push(modeBadge);
    }
    const oauthLine = oauthMetaParts.length
      ? '<div class="card-meta" style="margin-top:6px;">' + esc(oauthMetaParts.join(" · ")) + '</div>'
      : "";

    const layerErrCode = tunnelState.tunnel_layer?.error_code || "";
    const isNgrokQuotaExhausted =
      layerErrCode === "ngrok_quota_exhausted" ||
      tunnelState.connectivity?.status === "quota_exhausted" ||
      (panelMode === "ngrok" && tunnelState.ngrok_usage?.quota_exhausted);

    let quotaAlertHtml = "";
    if (isNgrokQuotaExhausted) {
      const switchBtns =
        (active !== "cloudflare" ? '<button type="button" class="btn xs primary" data-tunnel-quick-switch="cloudflare">切到 Cloudflare</button>' : "") +
        (providers.tailscale?.installed && active !== "tailscale" ? '<button type="button" class="btn xs" data-tunnel-quick-switch="tailscale">切到 Tailscale</button>' : "");
      quotaAlertHtml =
        '<div class="ops-tunnel-alert is-err">' +
          '<div class="ops-tunnel-alert-title">ngrok 本月额度已用完，下月 1 日恢复</div>' +
          (switchBtns ? '<div class="ops-tunnel-alert-actions">' + switchBtns + '</div>' : "") +
        '</div>';
    } else if (panelMode === "ngrok" && tunnelState.ngrok_usage) {
      const u = tunnelState.ngrok_usage;
      const mbUsed = (Number(u.outbound_bytes || 0) / (1024 * 1024)).toFixed(1);
      const sevCls = u.level === "critical" ? "is-err" : (u.level === "warn" ? "is-warn" : "");
      const sevHint = u.level === "critical"
        ? " · 接近免费上限，建议提前切换"
        : (u.level === "warn" ? " · 已超过 70% 免费额度" : "");
      quotaAlertHtml =
        '<div class="ops-ngrok-usage ' + sevCls + '">' +
          '本月估算用量（估算）：' + Number(u.requests || 0).toLocaleString() + ' / ' + Number(u.request_limit || 20000).toLocaleString() +
          ' 次（' + u.request_pct + '%） · 出站 ' + mbUsed + ' MB / 1 GB（' + u.outbound_pct + '%）' + sevHint +
        '</div>';
    }

    let cfProtoNoteHtml = "";
    if (panelMode === "cloudflare" && providers.cloudflare) {
      const cfNote = providers.cloudflare.quic_fallback_note ||
        ((providers.cloudflare.protocol || "http2") === "http2" ? "默认使用 HTTP/2 连接，避开 QUIC 超时。" : "");
      if (cfNote) {
        cfProtoNoteHtml = '<div class="card-meta" style="margin-top:4px;">' + esc(cfNote) + '</div>';
      }
    }

    let cardsHtml = "";
    if (tunnelOptionsView && Array.isArray(tunnelOptionsView.options) && tunnelOptionsView.options.length) {
      const optCards = tunnelOptionsView.options.map((opt) => {
        const isOn = Boolean(opt.active);
        const stCls = opt.status?.state === "connected" ? "ok" : (opt.status?.state === "disconnected" ? "danger" : "");
        return (
          '<div class="ops-net-card' + (isOn ? ' is-active' : '') + '" data-net-option="' + esc(opt.id) + '" style="border:1px solid var(--line,rgba(128,128,128,.2));border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:6px;">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">' +
              '<strong>' + esc(opt.title) + '</strong>' +
              '<div style="display:flex;gap:4px;align-items:center;">' +
                (opt.recommended ? '<span class="pill ok" style="font-size:10px;">推荐</span>' : '') +
                (opt.public_exposure ? '<span class="pill warn" style="font-size:10px;">公网入口</span>' : '') +
                '<span class="card-meta" style="font-size:11px;">' + esc(opt.ready_badge || "") + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="card-meta" style="font-size:11.5px;">' + esc(opt.audience) + '</div>' +
            '<div class="card-meta" style="font-size:11px;">' + esc(opt.cost_and_limits) + '</div>' +
            '<div style="display:flex;align-items:center;gap:6px;font-size:11.5px;">' +
              '<span class="ink-dot ' + stCls + '"></span>' +
              '<span>' + esc(opt.status?.label || "未开启") + '</span>' +
            '</div>' +
            (opt.address
              ? '<div style="display:flex;align-items:center;gap:6px;"><code style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;">' + esc(opt.address) + '</code><button type="button" class="btn xs ghost" data-net-copy-addr="' + esc(opt.address) + '">复制</button></div>'
              : '') +
            (Array.isArray(opt.warnings) && opt.warnings.length
              ? '<div class="card-meta" style="font-size:11px;color:var(--warn,#b45309);">' + esc(opt.warnings[0]) + '</div>'
              : '') +
            '<div style="display:flex;gap:6px;margin-top:auto;padding-top:4px;">' +
              '<button type="button" class="btn xs ' + (isOn ? 'ghost' : 'primary') + '" data-net-enable="' + esc(opt.id) + '">' + (isOn ? '当前已开启' : '开启此方式') + '</button>' +
              '<button type="button" class="btn xs ghost" data-net-ai-prompt="' + esc(opt.id) + '">让 AI 帮我装</button>' +
            '</div>' +
          '</div>'
        );
      }).join("");
      cardsHtml =
        '<div class="ops-net-grid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin:10px 0;">' +
          optCards +
        '</div>' +
        '<label style="display:flex;align-items:center;gap:6px;font-size:12px;margin:6px 0 8px;cursor:pointer;">' +
          '<input type="checkbox" id="chkTunnelAutoFailover"' + (tunnelOptionsView.auto_failover ? ' checked' : '') + ' />' +
          '<span>故障时自动切换到另一套并通知我</span>' +
        '</label>';
    }

    root.innerHTML =
      '<div class="ops-seg-bar">' + btnsHtml + '</div>' +
      quotaAlertHtml +
      cardsHtml +
      domainEditorHtml +
      cfProtoNoteHtml +
      urlLine +
      oauthLine;

    root.querySelectorAll("[data-net-copy-addr]").forEach((btn) => {
      btn.onclick = () => {
        const addr = btn.dataset.netCopyAddr || "";
        if (addr) {
          copyText(addr);
          toast("✓ 已复制远程地址");
        }
      };
    });
    root.querySelectorAll("[data-net-ai-prompt]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.netAiPrompt;
        const opt = tunnelOptionsView?.options?.find((x) => x.id === id);
        if (opt?.ai_prompt) {
          copyText(opt.ai_prompt);
          toast("✓ 已复制「让 AI 帮我装」提示词，直接发给本机 AI 即可");
        }
      };
    });
    root.querySelectorAll("[data-net-enable]").forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.netEnable;
        if (!id || tunnelSwitching) return;
        const opt = tunnelOptionsView?.options?.find((x) => x.id === id);
        if (!opt || opt.active) return;
        if (active && active !== "off") {
          const ok = window.confirm("切换到「" + opt.title + "」后连接地址会改变，需要在智能体侧重新粘贴新地址并授权。确认切换吗？");
          if (!ok) return;
        }
        await submitTunnelSwitch({ provider: id }, "已切换到 " + opt.title);
        try {
          tunnelOptionsView = await api("/api/cooperation/tunnel/options");
          renderTunnelSelector();
        } catch {}
      };
    });
    const autoFailChk = document.getElementById("chkTunnelAutoFailover");
    if (autoFailChk) {
      autoFailChk.onchange = async () => {
        try {
          const r = await api("/api/cooperation/tunnel/auto-failover", {
            method: "POST",
            body: JSON.stringify({ auto_failover: autoFailChk.checked }),
          });
          if (r?.view) tunnelOptionsView = r.view;
          toast(autoFailChk.checked ? "已开启故障自动切换（切换后会通知新地址）" : "已关闭故障自动切换（故障时仅通知，确认后才切换）");
        } catch (err) {
          toast(err?.message || "保存设置失败");
        }
      };
    }

    root.querySelectorAll("[data-tunnel-quick-switch]").forEach((btn) => {
      btn.onclick = async () => {
        const target = btn.dataset.tunnelQuickSwitch;
        if (!target || tunnelSwitching) return;
        tunnelConfigFocus = target;
        tunnelUrlEditing = false;
        await submitTunnelSwitch(
          { provider: target },
          target === "cloudflare" ? "已切换到 Cloudflare Tunnel" : "已切换到 Tailscale",
        );
      };
    });

    root.querySelectorAll("[data-tunnel-switch]").forEach((btn) => {
      btn.onclick = async () => {
        const target = btn.dataset.tunnelSwitch;
        if (!target || tunnelSwitching) return;
        if (target === "custom") {
          tunnelConfigFocus = "custom";
          if (!tunnelState.custom_public_url) {
            tunnelUrlEditing = true;
            renderTunnelSelector();
            document.getElementById("tunnelFullUrlInput")?.focus();
            return;
          }
          tunnelUrlEditing = false;
          await submitTunnelSwitch(
            { provider: "custom", custom_public_url: tunnelState.custom_public_url },
            "✓ 已切换并连接自定义公网地址",
          );
          return;
        }
        if (target === "ngrok") {
          tunnelConfigFocus = "ngrok";
          if (!tunnelState.ngrok_domain) {
            tunnelUrlEditing = true;
            renderTunnelSelector();
            document.getElementById("tunnelFullUrlInput")?.focus();
            return;
          }
          tunnelUrlEditing = false;
          if (active !== "ngrok") {
            await submitTunnelSwitch(
              { provider: "ngrok", ngrok_domain: tunnelState.ngrok_domain },
              "✓ 已切换并连接 ngrok 公网隧道",
            );
          } else {
            renderTunnelSelector();
          }
          return;
        }
        tunnelConfigFocus = target;
        tunnelUrlEditing = false;
        await submitTunnelSwitch(
          { provider: target },
          target === "off" ? "已关闭所有公网隧道" : ("已切换隧道至 " + target),
        );
      };
    });

    const editBtn = document.getElementById("btnEditTunnelAddress");
    const saveBtn = document.getElementById("btnSaveTunnelAddress");
    const fullInput = document.getElementById("tunnelFullUrlInput");
    if (editBtn && fullInput) {
      editBtn.onclick = () => {
        tunnelUrlEditing = true;
        renderTunnelSelector();
        const nextInp = document.getElementById("tunnelFullUrlInput");
        if (nextInp) {
          nextInp.focus();
          nextInp.select();
        }
      };
    }
    if (saveBtn && fullInput) {
      const doSaveAndConnect = async () => {
        const rawVal = fullInput.value.trim();
        if (!rawVal) {
          toast("请先填写完整的公网隧道地址");
          fullInput.focus();
          return;
        }
        const parsed = normalizeUserTunnelAddress(rawVal, panelMode);
        if ((panelMode === "ngrok" && !parsed.ngrokDomain) || (panelMode === "custom" && !parsed.customBase)) {
          toast("公网地址格式无效，请填写完整域名或 https:// 地址");
          fullInput.focus();
          return;
        }
        toast("正在保存地址并自动连接公网隧道…");
        const prevErr = tunnelState?.last_error || "";
        if (panelMode === "ngrok") {
          await submitTunnelSwitch(
            { provider: "ngrok", ngrok_domain: parsed.ngrokDomain, force_restart: true },
            "✓ 已保存并自动连接 ngrok 隧道：" + parsed.fullUrl,
          );
        } else {
          await submitTunnelSwitch(
            { provider: "custom", custom_public_url: parsed.customBase, force_restart: true },
            "✓ 已保存并自动连接公网地址：" + parsed.fullUrl,
          );
        }
        const succeeded = !tunnelState?.last_error || tunnelState.last_error === prevErr;
        if (succeeded && ((panelMode === "ngrok" && tunnelState?.ngrok_domain) || (panelMode === "custom" && tunnelState?.custom_public_url))) {
          tunnelUrlEditing = false;
          renderTunnelSelector();
        }
      };
      saveBtn.onclick = doSaveAndConnect;
      fullInput.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          doSaveAndConnect();
        }
      };
    }

    const copyBtn = document.getElementById("btnCopyTunnelUrl");
    if (copyBtn) {
      const targetCopy = copyBtn.dataset.copyUrl || tunnelState.mcp_url || "";
      if (targetCopy) copyBtn.onclick = () => copyText(targetCopy, "已复制公网 MCP URL");
    }
  }

  // ===== 2B. DUAL-LAYER MCP STATUS PILL (LOCAL :3847 + PUBLIC TUNNEL) =====
  function computeMcpStatusModel() {
    if (!sseConnectedState) {
      return {
        pillClass: "is-offline",
        pillText: "面板连接中断",
        metaText: ":3848 重连中",
        title: "本机协作面板 (:3848) SSE 连接中断，正在重连",
        panelOk: false,
        local: { ok: false, stateClass: "is-off", label: "未知", port: 3847, detail: "等待面板重连" },
        tunnel: { state: "off", stateClass: "is-off", label: "未知", providerLabel: "公网隧道", detail: "" },
        hint: "本机协作面板正在重连，恢复后将自动刷新本地服务与公网隧道状态。",
      };
    }
    if (!tunnelState) {
      return {
        pillClass: "is-checking",
        pillText: "检测中…",
        metaText: "本地 MCP 服务 · 公网隧道",
        title: "正在探测本地 MCP 服务与公网隧道状态",
        panelOk: true,
        local: { ok: null, stateClass: "is-off", label: "检测中", port: 3847, detail: "本地 MCP 服务" },
        tunnel: { state: "checking", stateClass: "is-off", label: "检测中", providerLabel: "公网隧道", detail: "" },
        hint: "正在检查本机 MCP 与公网隧道连通性…",
      };
    }

    const localRaw = tunnelState.local_mcp || null;
    const localPort = localRaw?.port || 3847;
    const localHealthy = localRaw ? Boolean(localRaw.healthy) : null;
    const localLatency = typeof localRaw?.latency_ms === "number" ? ` · ${localRaw.latency_ms}ms` : "";
    const localInfo = localHealthy === true
      ? { ok: true, stateClass: "is-ok", label: `运行中${localLatency}`, port: localPort, detail: `127.0.0.1:${localPort}` }
      : (localHealthy === false
          ? { ok: false, stateClass: "is-err", label: localRaw?.error || "未启动", port: localPort, detail: `127.0.0.1:${localPort}` }
          : { ok: null, stateClass: "is-off", label: "待检测", port: localPort, detail: `127.0.0.1:${localPort}` });

    const layer = tunnelState.tunnel_layer || {
      provider: tunnelState.active_provider || "off",
      label: tunnelState.active_provider || "未开启",
      state: tunnelState.starting ? "connecting" : (tunnelState.active_provider && tunnelState.active_provider !== "off" ? "connected" : "off"),
      public_url: tunnelState.public_url || "",
      mcp_url: tunnelState.mcp_url || "",
      probe_latency_ms: null,
      probe_error: tunnelState.last_error || null,
    };
    const tunnelLatency = typeof layer.probe_latency_ms === "number" ? ` · ${layer.probe_latency_ms}ms` : "";
    let tunnelInfo;
    if (layer.state === "connected") {
      tunnelInfo = { state: "connected", stateClass: "is-ok", label: `已连通${tunnelLatency}`, providerLabel: layer.label, detail: layer.mcp_url || layer.public_url };
    } else if (layer.state === "connecting") {
      tunnelInfo = { state: "connecting", stateClass: "is-warn", label: "连接中…", providerLabel: layer.label, detail: layer.mcp_url || "等待分配公网地址" };
    } else if (layer.error_code === "ngrok_quota_exhausted") {
      pillClass = "is-local-only";
      pillText = "ngrok 额度已用完";
      metaText = `本地 MCP 服务 · ${layer.label} 额度已用完`;
      hint = "ngrok 本月额度已用完，下月 1 日恢复，请切换 Cloudflare 或 Tailscale。";
    } else if (layer.state === "disconnected") {
      tunnelInfo = { state: "disconnected", stateClass: "is-err", label: layer.probe_error || "未连通", providerLabel: layer.label, detail: layer.mcp_url || layer.public_url };
    } else if (layer.state === "unknown") {
      tunnelInfo = { state: "unknown", stateClass: "is-warn", label: "待探测", providerLabel: layer.label, detail: layer.mcp_url || layer.public_url };
    } else {
      tunnelInfo = { state: "off", stateClass: "is-off", label: "未开启", providerLabel: "公网隧道", detail: "纯本地模式" };
    }

    let pillClass = "is-local-only";
    let pillText = "仅本地在线";
    let metaText = "本地 MCP 服务 · 无隧道";
    let hint = "本地 MCP 服务运行中；如需让云端 Gemini 调用本机工具，请开启并连通公网隧道。";
    if (localHealthy === false) {
      pillClass = "is-error";
      pillText = "本地 MCP 异常";
      metaText = "本地 MCP 服务未监听";
      hint = layer.state === "connected" || layer.state === "connecting"
        ? "公网隧道已配置，但本地 :3847 未响应（外部访问会报 502），请先启动本地 MCP 服务。"
        : "本地 MCP 服务 (:3847) 未运行，点击下方按钮可一键拉起。";
    } else if (layer.state === "connected" && localHealthy !== false) {
      pillClass = "is-ready";
      pillText = "MCP 就绪";
      metaText = `本地 MCP 服务 · ${layer.label}`;
      hint = `本地 :${localPort} 与公网隧道（${layer.label}）均已打通，Gemini 可正常调用工具。`;
    } else if (layer.state === "connecting") {
      pillClass = "is-local-only";
      pillText = "仅本地 · 连接中";
      metaText = `本地 MCP 服务 · ${layer.label} 连接中`;
      hint = `本地 :${localPort} 已就绪，正在等待 ${layer.label} 建立公网转发…`;
    } else if (layer.error_code === "ngrok_quota_exhausted") {
      pillClass = "is-local-only";
      pillText = "ngrok 额度已用完";
      metaText = `本地 MCP 服务 · ${layer.label} 额度已用完`;
      hint = "ngrok 本月额度已用完，下月 1 日恢复，请切换 Cloudflare 或 Tailscale。";
    } else if (layer.state === "disconnected") {
      pillClass = "is-local-only";
      pillText = "仅本地 · 隧道未通";
      metaText = `本地 MCP 服务 · ${layer.label} 未连通`;
      hint = layer.provider === "custom"
        ? "自定义域名探测未通过，请确认外部反代 / ngrok / frp 进程已指向 127.0.0.1:3847。"
        : `公网隧道（${layer.label}）当前不可达，请展开下方「公网隧道选择器」检查或重启。`;
    } else if (layer.state === "unknown") {
      metaText = `本地 MCP 服务 · ${layer.label}`;
    }

    return {
      pillClass,
      pillText,
      metaText,
      title: `${pillText} · 本地 :${localPort} (${localInfo.label}) / 隧道 (${tunnelInfo.label})`,
      panelOk: true,
      local: localInfo,
      tunnel: tunnelInfo,
      mcpUrl: layer.mcp_url || tunnelState.mcp_url || "",
      localLogTail: localRaw?.log_tail || "",
      hint,
    };
  }

  function renderMcpStatusPill() {
    const layersEl = document.getElementById("mcpInlineLayers");
    if (!layersEl) return;
    const m = computeMcpStatusModel();
    const plainEl = document.getElementById("mcpPlainStatus");
    if (plainEl) {
      const connected = m.panelOk && m.local.ok === true;
      plainEl.textContent = !m.panelOk
        ? "○ 未连接（面板重连中）"
        : connected
          ? "● 已连接，AI 可操作本机"
          : m.local.ok === false
            ? "○ 未连接，AI 还不能操作本机（点下方启动）"
            : "○ 检测中…";
      plainEl.style.color = connected ? "var(--ok, #1f7a53)" : "var(--muted)";
    }
    const tunnelSummaryEl = document.getElementById("mcpTunnelSummaryMeta");
    if (tunnelSummaryEl) {
      const isExhausted = tunnelState?.tunnel_layer?.error_code === "ngrok_quota_exhausted";
      tunnelSummaryEl.textContent = m.tunnel.state === "off"
        ? "未开启"
        : (isExhausted
            ? (m.tunnel.providerLabel + " · 额度已用完")
            : (m.tunnel.state === "connected"
                ? (m.tunnel.providerLabel + " · 已连通")
                : (m.tunnel.providerLabel + " · " + (m.tunnel.state === "connecting" ? "连接中" : (m.tunnel.state === "unknown" || m.tunnel.state === "checking" ? "检测中" : "未连通")))));
      tunnelSummaryEl.style.color = m.tunnel.state === "connected" ? "var(--ok, #1f7a53)" : "";
    }

    if (!m.panelOk) {
      layersEl.innerHTML =
        '<span class="mcp-layer-chip is-err" title="本机协作面板 (:3848) 连接中断，正在重连">' +
          '<span class="mcp-layer-dot"></span><span>面板重连中</span>' +
        '</span>';
      return;
    }

    const localChip = m.local.ok === false
      ? '<button id="btnInlineStartLocalMcp" type="button" class="mcp-layer-chip is-err" title="本地 MCP 服务 (' + esc(m.local.detail) + ') 未监听，点击一键启动并查看接入说明"' + (mcpStartingLocal ? " disabled" : "") + '>' +
          '<span class="mcp-layer-dot"></span><span>本地 MCP 服务</span><span class="mcp-layer-val">' + (mcpStartingLocal ? "启动中…" : "点击启动") + '</span>' +
        '</button>'
      : '<button id="btnInlineLocalMcpGuide" type="button" class="mcp-layer-chip ' + m.local.stateClass + '" title="本地 MCP 服务 ' + esc(m.local.detail) + ' · ' + esc(m.local.label) + '（点击查看接入说明）">' +
          '<span class="mcp-layer-dot"></span><span>本地 MCP 服务' + (m.local.ok === null ? " · 检测中" : "") + '</span>' +
        '</button>';

    const tunnelLayerState = m.tunnel.state;
    const healthLayers = tunnelState?.health_layers || null;
    const procLayer = healthLayers?.tunnel_process || null;
    const pubLayer = healthLayers?.public_endpoint || null;

    const procChip = (procLayer && procLayer.state !== "off")
      ? '<span class="mcp-layer-chip ' + (procLayer.ok === true ? "is-ok" : (procLayer.ok === false ? "is-err" : (procLayer.state === "checking" ? "is-warn" : "is-off"))) + '" title="' + esc("隧道进程：" + (procLayer.detail || "")) + '">' +
          '<span class="mcp-layer-dot"></span><span>隧道进程' + (procLayer.ok === true ? " · 在线" : (procLayer.ok === false ? " · 未运行" : (procLayer.state === "external" ? " · 外部托管" : " · 启动中"))) + '</span>' +
        '</span>'
      : "";

    const tunnelText = tunnelLayerState === "off"
      ? "对外地址 · 未开"
      : (pubLayer?.state === "quota_exhausted"
          ? "对外地址 · 额度已用完"
          : (tunnelLayerState === "connected"
              ? ("对外地址 · " + m.tunnel.providerLabel)
              : ("对外地址 · " + m.tunnel.providerLabel + " " + (tunnelLayerState === "connecting" ? "连接中" : (tunnelLayerState === "unknown" || tunnelLayerState === "checking" ? "检测中" : "未连通")))));
    const tunnelTitle = pubLayer?.state === "quota_exhausted"
      ? "ngrok 本月额度已用完，下月 1 日恢复 · 点击切换其他连接方式"
      : (tunnelLayerState === "connected" && m.mcpUrl
          ? ("对外地址（" + m.tunnel.providerLabel + " · " + m.tunnel.label + "）\n" + m.mcpUrl + "\n" + (pubLayer?.detail || "") + "\n点击查看或配置隧道")
          : ("对外地址：" + (pubLayer?.detail || m.tunnel.label) + " · 点击立即应用并重连公网隧道"));
    const tunnelChip =
      '<button id="btnInlineTunnelChip" type="button" class="mcp-layer-chip ' + m.tunnel.stateClass + '" title="' + esc(tunnelTitle) + '"' + (tunnelLayerState === "connecting" ? " disabled" : "") + '>' +
        '<span class="mcp-layer-dot"></span><span>' + esc(tunnelText) + '</span>' +
      '</button>';

    const wbTop = researchState?.web_bridge || {};
    const webExtOnline = Boolean(wbTop.online);
    const webHasTab = Boolean(wbTop.online && wbTop.tab_url);
    const webExtCls = webHasTab ? "is-ok" : (webExtOnline ? "is-warn" : "is-off");
    const webExtLabel = webHasTab
      ? "Web 浏览器扩展 · 在线"
      : (webExtOnline ? "Web 浏览器扩展 · 待开网页" : "Web 浏览器扩展 · 未连接");
    const webExtTitle = webHasTab
      ? "Gemini 网页版浏览器扩展已连接 gemini.google.com（点击查看说明）"
      : (webExtOnline ? "浏览器扩展已连接，但尚未打开 gemini.google.com 标签页（点击查看说明）" : "Gemini 网页版浏览器扩展未连接（点击查看安装引导）");
    const webExtChip =
      '<button id="btnInlineWebExtChip" type="button" class="mcp-layer-chip ' + webExtCls + '" title="' + esc(webExtTitle) + '">' +
        '<span class="mcp-layer-dot"></span><span>' + webExtLabel + '</span>' +
      '</button>';

    layersEl.innerHTML = localChip + procChip + tunnelChip + webExtChip;

    if (typeof window.__updateQueueChannelDots === "function") {
      window.__updateQueueChannelDots({ webOnline: webExtOnline, webHasTab });
    }

    document.getElementById("btnInlineWebExtChip")?.addEventListener("click", () => {
      const dlg = document.getElementById("webExtGuideDialog");
      try { dlg?.showModal(); } catch { dlg?.setAttribute("open", "open"); }
    });

    document.getElementById("btnInlineLocalMcpGuide")?.addEventListener("click", () => {
      if (typeof window.__gcOpenMcpGuideModal === "function") {
        window.__gcOpenMcpGuideModal({ confirmMode: false });
      }
    });

    document.getElementById("btnInlineStartLocalMcp")?.addEventListener("click", async () => {
      if (mcpStartingLocal) return;
      if (typeof window.__gcOpenMcpGuideModal === "function") {
        window.__gcOpenMcpGuideModal({ confirmMode: false });
      }
      mcpStartingLocal = true;
      renderMcpStatusPill();
      try {
        tunnelState = await api("/api/cooperation/tunnel/start-local", { method: "POST", body: "{}" });
        renderTunnelSelector();
        renderMcpStatusPill();
        toast(tunnelState?.local_mcp?.healthy ? "✓ 本地 MCP (:3847) 已启动" : "已尝试启动本地 MCP，请检查 mcp.log");
      } catch (err) {
        toast("启动本地 MCP 失败：" + (err?.message || err));
      } finally {
        mcpStartingLocal = false;
        renderMcpStatusPill();
      }
    });

    document.getElementById("btnInlineTunnelChip")?.addEventListener("click", async () => {
      if (m.tunnel.state === "connecting") return;
      const st = tunnelState || {};
      const activeProv = String(st.active_provider || "").toLowerCase();
      const ngrokDom = String(st.ngrok_domain || "").trim();
      const customUrl = String(st.custom_public_url || "").trim();
      const hasAddress = Boolean(ngrokDom || customUrl || st.mcp_url);

      // 1. Already filled & connected: do NOT pop open config fold
      if (hasAddress && m.tunnel.state === "connected") {
        toast("✓ 公网隧道已连通：" + (m.mcpUrl || st.mcp_url || activeProv));
        return;
      }

      const openTunnelConfigFold = (focusEdit = false) => {
        const advFold = document.getElementById("mcpAdvancedConfigFold");
        const fold = document.getElementById("mcpFoldTunnel");
        if (advFold) advFold.open = true;
        if (fold) fold.open = true;
        if (focusEdit) {
          tunnelUrlEditing = true;
          if (!tunnelConfigFocus || tunnelConfigFocus === "off") {
            tunnelConfigFocus = st.providers?.ngrok?.installed !== false ? "ngrok" : "custom";
          }
          renderTunnelSelector();
          document.getElementById("tunnelFullUrlInput")?.focus();
        }
        if (fold) fold.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };

      // 2. Not filled yet: pop open config & focus single address input
      if (!hasAddress) {
        openTunnelConfigFold(true);
        toast("请填写完整公网隧道地址并点击保存");
        return;
      }

      // 2b. Monthly ngrok quota exhausted: open config fold to switch instead of restarting ngrok
      if (st.tunnel_layer?.error_code === "ngrok_quota_exhausted" || st.connectivity?.status === "quota_exhausted") {
        openTunnelConfigFold(false);
        toast("ngrok 本月额度已用完，请切换其他连接方式");
        return;
      }

      // 3. Filled but disconnected/failed: try auto-reconnect; only pop open if still failed
      toast("公网隧道未连通，正在自动重连…");
      if ((activeProv === "custom" || (!ngrokDom && customUrl)) && customUrl) {
        await submitTunnelSwitch(
          { provider: "custom", custom_public_url: customUrl, force_restart: true },
          "✓ 已重连自定义公网地址",
        );
        await refreshTunnelStatus({ probe: true, force: true });
      } else if ((activeProv === "ngrok" || ngrokDom) && st.providers?.ngrok?.installed !== false) {
        await submitTunnelSwitch(
          { provider: "ngrok", ngrok_domain: ngrokDom, force_restart: true },
          "✓ 已重连 ngrok 公网隧道",
        );
      } else if (activeProv === "cloudflare" || activeProv === "tailscale") {
        await submitTunnelSwitch(
          { provider: activeProv, force_restart: true },
          "✓ 已重连 " + activeProv + " 隧道",
        );
      } else {
        openTunnelConfigFold(true);
        return;
      }
      const after = computeMcpStatusModel();
      if (after.tunnel.state !== "connected" && after.tunnel.state !== "connecting") {
        openTunnelConfigFold(true);
      }
    });
  }

  async function refreshTunnelStatus({ probe = true, force = false } = {}) {
    mcpProbing = true;
    try {
      const qs = probe ? (force ? "?probe=1&force=1" : "?probe=1") : "";
      const [stRes, optRes] = await Promise.all([
        api("/api/cooperation/tunnel/status" + qs),
        api("/api/cooperation/tunnel/options").catch(() => null),
      ]);
      tunnelState = stRes;
      if (optRes?.options) tunnelOptionsView = optRes;
      renderTunnelSelector();
      renderMcpStatusPill();
      // Auto-apply safety net after startup/reinstall: only when ngrok is the active
      // (or unset) provider and NOT in monthly quota_exhausted state!
      if (
        !autoTunnelApplyAttempted &&
        tunnelState &&
        !tunnelState.starting &&
        !tunnelState.user_disabled &&
        tunnelState.local_mcp?.healthy === true &&
        tunnelState.tunnel_layer?.state === "disconnected" &&
        tunnelState.tunnel_layer?.error_code !== "ngrok_quota_exhausted" &&
        tunnelState.connectivity?.status !== "quota_exhausted" &&
        (!tunnelState.active_provider || tunnelState.active_provider === "ngrok")
      ) {
        const savedNgrok = String(tunnelState.ngrok_domain || "").trim();
        if (savedNgrok && tunnelState.providers?.ngrok?.installed !== false) {
          autoTunnelApplyAttempted = true;
          submitTunnelSwitch(
            { provider: "ngrok", ngrok_domain: savedNgrok, force_restart: true },
            "已自动恢复 ngrok 公网隧道",
            { silent: true },
          );
        }
      }
    } catch (err) {
      // Never leave the status chips stuck on 检测中: surface a definite
      // failure state and retry until the panel API answers again.
      if (!tunnelState) {
        tunnelState = {
          active_provider: "off",
          local_mcp: { healthy: false, error: "状态检测失败，重试中", port: 3847 },
          tunnel_layer: { provider: "off", label: "公网隧道", state: "unknown", public_url: "", mcp_url: "" },
          last_error: String(err?.message || err || ""),
        };
      }
      renderMcpStatusPill();
      setTimeout(() => refreshTunnelStatus({ probe }), 5000);
    }
    mcpProbing = false;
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
    const pinSummaryEl = document.getElementById("mcpPinSummaryMeta");
    if (pinSummaryEl) {
      pinSummaryEl.textContent = !enabled
        ? "未开启"
        : (unlocked ? ("临时放行至 " + unlockTime) : "已启用 · 首次写入需 PIN");
      pinSummaryEl.style.color = enabled ? "var(--ok, #1f7a53)" : "";
    }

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
          toast("已取消调研任务");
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
    const active = jobs.filter((j) => j.mode !== "chat" && ["queued_for_app", "queued_for_web", "running", "needs_attention"].includes(j.status));
    if (!active.length) {
      slot.innerHTML = "";
      return;
    }

    slot.innerHTML =
      '<div class="ops-research-strip">' +
        '<div class="ops-research-strip-head">' +
          '<strong>调研任务（宿主 0 Token 等待中 · ' + active.length + ' 条）</strong>' +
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
      root.innerHTML = '<div class="card-meta">正在读取调研状态…</div>';
      return;
    }

    const wb = researchState.web_bridge || {};
    const defTarget = researchState.default_target === "gemini_web" || researchState.default_target === "gemini_app"
      ? researchState.default_target
      : "auto";
    const localMcpUrl = "http://127.0.0.1:3847/mcp";
    const mcpJsonSnippet = JSON.stringify({ mcpServers: { "gemini-cooperation": { url: localMcpUrl } } }, null, 2);
    const samplePrompt = "调用 start_gemini_research，把当前核心代码打包交给 Gemini 帮我调研架构与改动方案，拿到结论后再由你实现。";

    const step3Desc = defTarget === "gemini_web"
      ? "当前已指定走网页版：由 Web 扩展在 gemini.google.com 后台自动跑完并直接返回结论。"
      : defTarget === "gemini_app"
        ? "当前已指定走本地 Gemini.app：任务入队列交给桌面 App 执行，写入 RESEARCH_NOTE.md 后自动回收结论。"
        : (wb.online
            ? "当前为自动模式（Web 扩展在线）：优先由 Web 扩展在 gemini.google.com 后台跑完直返，离线时自动退回本地 Gemini.app。"
            : "当前为自动模式（Web 扩展未连接）：自动走本地 Gemini.app 执行并监听 RESEARCH_NOTE.md 回收；装好扩展后优先走网页版。");

    root.innerHTML =
      '<div class="rj-bridge-card">' +
        '<div class="rj-channel-strip">' +
          '<div class="rj-target-switch" title="选择其他 AI 委派调研时的默认执行通道（未指定时默认自动）">' +
            '<span class="rj-target-label">默认通道</span>' +
            '<div class="rj-target-seg" role="group" aria-label="默认执行通道">' +
              '<button type="button" class="rj-target-btn' + (defTarget === 'auto' ? ' is-active' : '') + '" data-rj-target="auto">自动</button>' +
              '<button type="button" class="rj-target-btn' + (defTarget === 'gemini_web' ? ' is-active' : '') + '" data-rj-target="gemini_web">网页版</button>' +
              '<button type="button" class="rj-target-btn' + (defTarget === 'gemini_app' ? ' is-active' : '') + '" data-rj-target="gemini_app">Gemini.app</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="rj-flow-grid">' +
          '<div class="rj-flow-card">' +
            '<div class="rj-flow-head"><span class="rj-step-num">1</span><b>把本机 MCP 接入其他 AI</b></div>' +
            '<div class="rj-flow-desc">只需配一次，让 Claude Code / Cursor / Antigravity 认识本机 Gemini 通道：</div>' +
            '<div class="rj-flow-actions">' +
              '<button type="button" class="btn xs" id="btnCopyRjMcpUrl">复制 MCP 地址</button>' +
              '<button type="button" class="btn xs ghost" id="btnCopyRjMcpJson">复制通用 MCP JSON</button>' +
            '</div>' +
          '</div>' +
          '<div class="rj-flow-card">' +
            '<div class="rj-flow-head"><span class="rj-step-num">2</span><b>写代码时一句话委派</b></div>' +
            '<div class="rj-flow-desc">遇到要大范围读代码或看图/PDF 时，在原 AI 对话里直接说：</div>' +
            '<div class="rj-flow-actions">' +
              '<button type="button" class="btn xs" id="btnCopyRjPrompt">复制触发话术</button>' +
            '</div>' +
          '</div>' +
          '<div class="rj-flow-card">' +
            '<div class="rj-flow-head"><span class="rj-step-num">3</span><b>Web 或本地 App 自动返回结论</b></div>' +
            '<div class="rj-flow-desc">' + step3Desc + '</div>' +
          '</div>' +
        '</div>' +
      '</div>';

    root.querySelectorAll("[data-rj-target]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const next = btn.getAttribute("data-rj-target") || "auto";
        if (next === defTarget) return;
        try {
          await api("/api/cooperation/settings", {
            method: "POST",
            body: JSON.stringify({ research_default_target: next }),
          });
          researchState.default_target = next;
          renderResearchSettings();
          const label = next === "gemini_web" ? "网页版" : next === "gemini_app" ? "本地 Gemini.app" : "自动选择";
          toast("已切换默认执行通道：" + label);
        } catch (err) {
          toast("保存默认通道失败：" + (err?.message || err));
        }
      });
    });

    const refBtn = document.getElementById("btnRefreshResearchBridge");
    if (refBtn) refBtn.onclick = () => refreshResearchJobs(true);
    document.getElementById("btnOpenWebExtGuide")?.addEventListener("click", () => {
      const dlg = document.getElementById("webExtGuideDialog");
      try { dlg?.showModal(); } catch { dlg?.setAttribute("open", "open"); }
    });
    const settingsWebExtBtn = document.getElementById("btnSettingsWebExtGuide");
    if (settingsWebExtBtn && !settingsWebExtBtn.dataset.bound) {
      settingsWebExtBtn.dataset.bound = "1";
      settingsWebExtBtn.addEventListener("click", () => {
        const dlg = document.getElementById("webExtGuideDialog");
        try { dlg?.showModal(); } catch { dlg?.setAttribute("open", "open"); }
      });
    }
    document.getElementById("btnCopyRjMcpUrl")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(localMcpUrl).then(() => toast("✓ 已复制本机 MCP 地址：" + localMcpUrl)).catch(() => toast(localMcpUrl));
    });
    document.getElementById("btnCopyRjMcpJson")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(mcpJsonSnippet).then(() => toast("✓ 已复制通用 MCP JSON，可粘贴到任意 AI 客户端的 MCP 配置")).catch(() => toast(localMcpUrl));
    });
    document.getElementById("btnCopyRjPrompt")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(samplePrompt).then(() => toast("✓ 已复制触发话术，可直接发给 Claude Code / Cursor / Muse")).catch(() => toast(samplePrompt));
    });
    bindResearchActions(root);
  }

  function updateMcpTabBadge() {
    const badge = document.getElementById("mcpPendingBadge");
    const pinCount = Array.isArray(pinState?.pending) ? pinState.pending.length : 0;
    const jobCount = Array.isArray(researchState?.jobs)
      ? researchState.jobs.filter((j) => j.mode !== "chat" && (j.status === "queued" || j.status === "running")).length
      : 0;
    if (pinCount > 0) {
      const pinFold = document.getElementById("mcpFoldPin");
      if (pinFold && !pinFold.open) pinFold.open = true;
    }
    if (jobCount > 0) {
      const collabFold = document.getElementById("mcpFoldLocalAgents");
      if (collabFold && !collabFold.open) collabFold.open = true;
    }
    if (!badge) return;
    const total = pinCount + jobCount;
    badge.textContent = total > 0 ? String(total) : "";
    badge.classList.toggle("visible", total > 0);
  }

  async function refreshResearchJobs(interactive = false) {
    const btn = document.getElementById("btnRefreshResearchBridge");
    const statusEl = document.getElementById("researchScanStatus");
    if (interactive && btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="mcp-spin-icon" aria-hidden="true"></span>刷新中…';
    }
    try {
      researchState = await api("/api/cooperation/research/jobs?limit=15");
      renderResearchQueueBanner();
      renderResearchSettings();
      renderMcpStatusPill();
      updateMcpTabBadge();
      if (interactive) {
        const nowStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        if (statusEl) statusEl.innerHTML = '<span class="ink-dot ok" style="margin-right:4px;"></span>已刷新 ' + esc(nowStr);
        toast("✓ 调研状态已刷新");
      }
    } catch (err) {
      if (interactive) {
        if (statusEl) statusEl.innerHTML = '<span class="ink-dot danger" style="margin-right:4px;"></span>刷新失败';
        toast("刷新调研状态失败：" + (err?.message || err));
      }
    } finally {
      const latestBtn = document.getElementById("btnRefreshResearchBridge");
      if (latestBtn) {
        latestBtn.disabled = false;
        latestBtn.textContent = "刷新";
      }
    }
  }

  let longSessionConfig = {
    enabled: true,
    turnThreshold: 20,
    charThreshold: 70_000,
  };
  const longSessionState = {
    sessionKey: "default",
    sessionTitle: "当前会话",
    turns: 0,
    mcpChars: 0,
    snoozeExtraTurns: {},
    snoozeExtraChars: {},
    mutedSessions: new Set(),
  };

  function renderLongSessionBanner() {
    const banner = document.getElementById("longSessionBanner");
    const textEl = document.getElementById("longSessionBannerText");
    if (!banner || !textEl) return;
    if (!longSessionConfig.enabled) {
      banner.style.display = "none";
      return;
    }
    const key = longSessionState.sessionKey || "default";
    if (longSessionState.mutedSessions.has(key)) {
      banner.style.display = "none";
      return;
    }
    const turnLimit = longSessionConfig.turnThreshold + Number(longSessionState.snoozeExtraTurns[key] || 0);
    const hitTurns = longSessionState.turns >= turnLimit;
    if (!hitTurns) {
      banner.style.display = "none";
      return;
    }
    const titlePrefix = longSessionState.sessionTitle && longSessionState.sessionTitle !== "当前会话"
      ? ("「" + longSessionState.sessionTitle + "」")
      : "当前会话";
    textEl.textContent = titlePrefix + "已对话 " + longSessionState.turns + " 轮（阈值 " + turnLimit + "），建议压缩交接新开会话以省 Token";
    banner.style.display = "flex";
  }

  async function resetSessionBudgetAndCounters({ silent = false } = {}) {
    longSessionState.turns = 0;
    longSessionState.mcpChars = 0;
    const key = longSessionState.sessionKey || "default";
    delete longSessionState.snoozeExtraTurns[key];
    delete longSessionState.snoozeExtraChars[key];
    renderLongSessionBanner();
    try {
      await api("/api/cooperation/session-budget/reset", { method: "POST", body: "{}" });
    } catch {}
    try {
      window.webkit?.messageHandlers?.resetLongSessionCounter?.postMessage({ session_key: key });
    } catch {}
    if (!silent) toast("已重置当前会话轮数与 MCP 累计统计");
  }

  window.__onLongSessionTurnUpdate = (payload) => {
    if (!payload || typeof payload !== "object") return;
    const nextKey = String(payload.session_key || payload.session_title || "default").trim() || "default";
    const nextTitle = String(payload.session_title || "当前会话").trim() || "当前会话";
    if (nextKey !== longSessionState.sessionKey) {
      longSessionState.sessionKey = nextKey;
      longSessionState.sessionTitle = nextTitle;
    } else if (nextTitle) {
      longSessionState.sessionTitle = nextTitle;
    }
    if (Number.isFinite(Number(payload.turns))) {
      longSessionState.turns = Math.max(0, Math.round(Number(payload.turns)));
    }
    renderLongSessionBanner();
  };

  window.__onSessionBudgetEvent = (eventName, payload) => {
    if (eventName === "session_budget_reset") {
      longSessionState.mcpChars = 0;
      renderLongSessionBanner();
      return;
    }
    if (eventName === "session_budget_warn" && payload) {
      const chars = Number(payload.total_chars || 0);
      if (Number.isFinite(chars)) longSessionState.mcpChars = chars;
      renderLongSessionBanner();
    }
  };

  function switchToQueueNewChat() {
    document.querySelector('.tab-btn[data-tab="queue"]')?.click();
    if (typeof hooks?.selectNewChatTarget === "function") {
      hooks.selectNewChatTarget({ toggle: false, focusInput: true, silent: false });
    } else if (typeof window.__COOPERATION_HOOKS__?.selectNewChatTarget === "function") {
      window.__COOPERATION_HOOKS__.selectNewChatTarget({ toggle: false, focusInput: true, silent: false });
    }
  }

  document.getElementById("btnLongSessionHandoff")?.addEventListener("click", async () => {
    const banner = document.getElementById("longSessionBanner");
    if (banner) banner.style.display = "none";
    await resetSessionBudgetAndCounters({ silent: true });
    if (typeof window.__runGeminiSelfHandoffFlow === "function") {
      await window.__runGeminiSelfHandoffFlow();
    } else {
      switchToQueueNewChat();
    }
  });

  document.getElementById("btnLongSessionNewChat")?.addEventListener("click", async () => {
    const banner = document.getElementById("longSessionBanner");
    if (banner) banner.style.display = "none";
    await resetSessionBudgetAndCounters({ silent: true });
    switchToQueueNewChat();
    toast("已切换新会话并重置计数");
  });

  document.getElementById("btnLongSessionSnooze")?.addEventListener("click", () => {
    const key = longSessionState.sessionKey || "default";
    longSessionState.snoozeExtraTurns[key] = Number(longSessionState.snoozeExtraTurns[key] || 0) + 5;
    longSessionState.snoozeExtraChars[key] = Number(longSessionState.snoozeExtraChars[key] || 0) + 25_000;
    try {
      window.webkit?.messageHandlers?.syncLongSessionSuppression?.postMessage({
        action: "snooze",
        session_key: key,
        extra_turns: longSessionState.snoozeExtraTurns[key],
      });
    } catch {}
    renderLongSessionBanner();
    toast("已延后 5 轮再提醒");
  });

  document.getElementById("btnLongSessionMute")?.addEventListener("click", () => {
    const key = longSessionState.sessionKey || "default";
    longSessionState.mutedSessions.add(key);
    try {
      window.webkit?.messageHandlers?.syncLongSessionSuppression?.postMessage({
        action: "mute",
        session_key: key,
      });
    } catch {}
    renderLongSessionBanner();
    toast("本会话不再弹出长会话提醒");
  });

  // Hydrate rolling MCP output char budget on boot (important in two-process :3847/:3848 mode)
  api("/api/cooperation/session-budget").then((res) => {
    if (res && Number.isFinite(Number(res.total_chars))) {
      longSessionState.mcpChars = Number(res.total_chars);
      renderLongSessionBanner();
    }
  }).catch(() => {});

  function applyMcpIdentityUi(control) {
    if (!control) return;
    const effName = String(control.effectiveServerName || control.serverName || "mac-mcp-server").trim() || "mac-mcp-server";
    window.__mcpEffectiveServerName = effName;
    const notifyOn = control.replyNotifyEnabled !== undefined ? Boolean(control.replyNotifyEnabled) : true;
    const skipFront = control.replyNotifySkipFrontmost !== undefined ? Boolean(control.replyNotifySkipFrontmost) : true;
    const lsEnabled = control.longSessionRemindEnabled !== undefined ? Boolean(control.longSessionRemindEnabled) : true;
    const lsTurns = Number.isFinite(Number(control.longSessionTurnThreshold)) ? Math.max(5, Math.min(200, Math.round(Number(control.longSessionTurnThreshold)))) : 20;
    const lsChars = Number.isFinite(Number(control.longSessionCharThreshold)) ? Math.max(20_000, Math.min(500_000, Math.round(Number(control.longSessionCharThreshold)))) : 70_000;
    longSessionConfig = { enabled: lsEnabled, turnThreshold: lsTurns, charThreshold: lsChars };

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

    const chkLs = document.getElementById("chkLongSessionRemindEnabled");
    if (chkLs) chkLs.checked = lsEnabled;
    const inpLsTurns = document.getElementById("inpLongSessionTurns");
    if (inpLsTurns && document.activeElement !== inpLsTurns) inpLsTurns.value = String(lsTurns);
    const inpLsChars = document.getElementById("inpLongSessionCharsK");
    if (inpLsChars && document.activeElement !== inpLsChars) inpLsChars.value = String(Math.round(lsChars / 1000));
    renderLongSessionBanner();

    try {
      window.webkit?.messageHandlers?.setReplyNotifyConfig?.postMessage({
        enabled: notifyOn,
        skipFrontmost: skipFront,
        longSessionRemindEnabled: lsEnabled,
        longSessionTurnThreshold: lsTurns,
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
      toast("✓ 已保存通知与提醒设置");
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
  document.getElementById("chkLongSessionRemindEnabled")?.addEventListener("change", (e) => {
    saveReplyNotifyConfig({ long_session_remind_enabled: Boolean(e.currentTarget.checked) });
  });
  const inpLsTurnsEl = document.getElementById("inpLongSessionTurns");
  if (inpLsTurnsEl) {
    let lastSavedTurns = null;
    const commitLongSessionTurns = () => {
      const val = Math.max(5, Math.min(200, Math.round(Number(inpLsTurnsEl.value || 20))));
      inpLsTurnsEl.value = String(val);
      if (lastSavedTurns === val) return;
      lastSavedTurns = val;
      saveReplyNotifyConfig({ long_session_turn_threshold: val });
    };
    inpLsTurnsEl.addEventListener("focus", () => {
      lastSavedTurns = Number(inpLsTurnsEl.value);
    });
    inpLsTurnsEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        lastSavedTurns = null;
        commitLongSessionTurns();
        inpLsTurnsEl.blur();
      }
    });
    inpLsTurnsEl.addEventListener("change", commitLongSessionTurns);
  }
  const inpLsCharsEl = document.getElementById("inpLongSessionCharsK");
  if (inpLsCharsEl) {
    let lastSavedCharsK = null;
    const commitLongSessionCharsK = () => {
      const kVal = Math.max(20, Math.min(500, Math.round(Number(inpLsCharsEl.value || 70))));
      inpLsCharsEl.value = String(kVal);
      if (lastSavedCharsK === kVal) return;
      lastSavedCharsK = kVal;
      saveReplyNotifyConfig({ long_session_char_threshold: kVal * 1000 });
    };
    inpLsCharsEl.addEventListener("focus", () => {
      lastSavedCharsK = Number(inpLsCharsEl.value);
    });
    inpLsCharsEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        lastSavedCharsK = null;
        commitLongSessionCharsK();
        inpLsCharsEl.blur();
      }
    });
    inpLsCharsEl.addEventListener("change", commitLongSessionCharsK);
  }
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

  async function refreshMcpSchemaStatus() {
    try {
      const banner = document.getElementById("mcpSchemaBanner");
      const textEl = document.getElementById("mcpSchemaBannerText");
      if (!banner || !textEl) return;
      if (window.__MCP_ENABLED__ === false) {
        banner.style.display = "none";
        return;
      }
      const res = await api("/api/cooperation/schema-status");
      if (res?.needs_resync && window.__MCP_ENABLED__ !== false) {
        const changed = Array.isArray(res.changed_tools) && res.changed_tools.length
          ? "（变更：" + res.changed_tools.slice(0, 4).join("、") + (res.changed_tools.length > 4 ? " 等" : "") + "）"
          : "";
        textEl.textContent = "MCP 工具定义已更新" + changed + "，请在 Gemini.app 重新同步连接器";
        banner.style.display = "flex";
      } else {
        banner.style.display = "none";
      }
    } catch {}
  }

  document.getElementById("btnAckMcpSchema")?.addEventListener("click", async () => {
    try {
      await api("/api/cooperation/schema-status/ack", { method: "POST", body: "{}" });
      const banner = document.getElementById("mcpSchemaBanner");
      if (banner) banner.style.display = "none";
      toast("✓ 已确认 MCP 工具定义同步状态");
    } catch (err) {
      toast("确认失败：" + (err?.message || err));
    }
  });
  refreshMcpSchemaStatus();

  // ===== 4.5 EXTERNAL MCP HUB CONFIG (Streamable HTTP / SSE / stdio MODAL) =====
  let mcpHubSelectedTransport = "streamable_http";

  function renderExternalMcpHubView(data) {
    const listEl = document.getElementById("mcpHubServersList");
    const metaEl = document.getElementById("mcpHubSummaryMeta");
    const refreshBtn = document.getElementById("btnMcpHubRefresh");
    const scanBtn = document.getElementById("btnMcpHubScanImport");
    if (!listEl) return;
    if (refreshBtn && data?.config_path) {
      refreshBtn.title = "刷新配置（保存于 " + data.config_path + "，热生效免重连）";
    }
    const servers = Array.isArray(data?.servers) ? data.servers : [];
    const discovered = Array.isArray(data?.discovered) ? data.discovered : [];
    const ignoredCount = Number(data?.ignored_count || 0);
    if (scanBtn) {
      scanBtn.textContent = discovered.length > 0 ? ("一键导入本机 (" + discovered.length + ")") : "导入本机 IDE";
      scanBtn.style.display = discovered.length > 0 ? "" : "none";
    }
    if (metaEl) {
      metaEl.textContent = servers.length
        ? ("已配置 " + servers.length + " 个" + (discovered.length > 0 ? (" · 可导入 " + discovered.length + " 个") : ""))
        : (discovered.length > 0 ? ("未配置 · 可导入 " + discovered.length + " 个本机服务") : "未配置");
    }
    const configuredHtml = servers.length
      ? servers.map((s) => (
          '<div class="mcp-flat-row">' +
            '<span class="ink-dot' + (s.connected ? ' ok' : '') + '"></span>' +
            '<strong class="mcp-flat-name">' + esc(s.name) + '</strong>' +
            '<span class="tag-quiet">' + esc(s.transport || "auto") + '</span>' +
            (s.has_auth_headers ? '<span class="tag-quiet">含鉴权</span>' : '') +
            '<span class="mcp-flat-url" title="' + esc(s.url || s.command || "") + '">' + esc(s.url || s.command || "") + '</span>' +
            '<button type="button" class="btn xs ghost mcp-flat-del" data-hub-delete="' + esc(s.name) + '" title="从 mcp-hub.json 移除">移除</button>' +
          '</div>'
        )).join("")
      : '<div class="mcp-flat-empty">暂无外部服务，在下方粘贴链接或 JSON 即可添加（热生效、免重连）。</div>';

    const discoveredHtml = discovered.length
      ? '<div class="mcp-hub-disc-box">' +
          '<div class="mcp-hub-disc-head">发现本机 IDE 未导入的 MCP（' + discovered.length + '）</div>' +
          discovered.map((d) => (
            '<div class="mcp-flat-row is-discovered">' +
              '<strong class="mcp-flat-name">' + esc(d.name) + '</strong>' +
              (d.source ? '<span class="tag-quiet">' + esc(d.source) + '</span>' : '') +
              '<span class="mcp-flat-url" title="' + esc(d.url || d.command || "") + '">' + esc(d.url || d.command || "") + '</span>' +
              '<button type="button" class="btn xs primary" data-hub-import-one="' + esc(d.name) + '">导入</button>' +
              '<button type="button" class="btn xs ghost" data-hub-ignore-one="' + esc(d.name) + '">忽略</button>' +
            '</div>'
          )).join("") +
        '</div>'
      : "";

    const ignoredFootHtml = ignoredCount > 0
      ? '<div class="mcp-hub-ignored-foot"><button type="button" class="prov-link-btn" id="btnMcpHubResetIgnored">恢复已忽略的本机 MCP (' + ignoredCount + ')</button></div>'
      : "";

    listEl.innerHTML = configuredHtml + discoveredHtml + ignoredFootHtml;
    listEl.querySelectorAll("button[data-hub-delete]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const name = String(btn.dataset.hubDelete || "");
        if (!name) return;
        try {
          const res = await api("/api/cooperation/mcp-hub/" + encodeURIComponent(name), { method: "DELETE" });
          renderExternalMcpHubView(res);
          toast("✓ 已移除外部 MCP「" + name + "」");
        } catch (err) {
          toast("移除失败：" + (err?.message || err));
        }
      });
    });
    listEl.querySelectorAll("button[data-hub-import-one]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const name = String(btn.dataset.hubImportOne || "");
        if (!name) return;
        try {
          const res = await api("/api/cooperation/mcp-hub/scan-import", {
            method: "POST",
            body: JSON.stringify({ name }),
          });
          renderExternalMcpHubView(res);
          toast("✓ 已导入外部 MCP「" + name + "」");
        } catch (err) {
          toast("导入失败：" + (err?.message || err));
        }
      });
    });
    listEl.querySelectorAll("button[data-hub-ignore-one]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const name = String(btn.dataset.hubIgnoreOne || "");
        if (!name) return;
        try {
          const res = await api("/api/cooperation/mcp-hub/ignore", {
            method: "POST",
            body: JSON.stringify({ name }),
          });
          renderExternalMcpHubView(res);
          toast("已忽略「" + name + "」");
        } catch (err) {
          toast("忽略失败：" + (err?.message || err));
        }
      });
    });
    listEl.querySelector("#btnMcpHubResetIgnored")?.addEventListener("click", async () => {
      try {
        const res = await api("/api/cooperation/mcp-hub/ignore", {
          method: "POST",
          body: JSON.stringify({ reset: true }),
        });
        renderExternalMcpHubView(res);
        toast("✓ 已恢复被忽略的本机 MCP");
      } catch (err) {
        toast("恢复失败：" + (err?.message || err));
      }
    });
  }

  async function refreshExternalMcpHub() {
    try {
      const res = await api("/api/cooperation/mcp-hub");
      renderExternalMcpHubView(res);
    } catch {}
  }

  document.getElementById("mcpFoldExternalHub")?.addEventListener("toggle", (e) => {
    if (e.currentTarget.open) refreshExternalMcpHub();
  });
  // ===== 多智能体协同 · 本机派单面板（Magpie 极简风格：隐藏原始路径 + 扫描动效 + 状态反馈 + 手动一键探活）=====
  let localAgentsExpanded = false;
  let localAgentsCustomOpen = false;
  let localAgentsCustomAdvOpen = false;
  let localAgentsScanning = false;
  let localAgentsProbing = false;
  let localAgentsLastData = null;
  let localAgentsProbeResults = {};
  function agentBrandIconHtml(a) {
    const id = String(a?.id || "").toLowerCase();
    let file = "";
    if (id.includes("antigravity") || id === "agy") file = "antigravity-color.svg";
    else if (id === "gemini" || id.includes("gemini-cli")) file = "geminicli-color.svg";
    else if (id.includes("gemini")) file = "gemini-color.svg";
    else if (id.includes("claude")) file = "claude-color.svg";
    else if (id.includes("chatgpt")) file = "openai.svg";
    else if (id.includes("codex") || id.includes("openai")) file = "codex-color.svg";
    else if (id.includes("opencode")) file = "opencode.svg";
    else if (id.includes("command-code") || id.includes("commandcode")) file = "command-code.svg";
    else if (id.includes("copilot")) file = "copilot.svg";
    else if (id.includes("grok") || id.includes("xai")) file = "xai.svg";
    else if (id.includes("cursor")) file = "cursor.svg";
    else if (id.includes("deepseek") || id === "dsh") file = "deepseek-color.svg";
    else if (id.includes("muse")) file = "muse.png";
    else if (id.includes("cline")) file = "cline.svg";
    else if (id.includes("windsurf")) file = "windsurf.svg";
    else if (id.includes("trae")) file = "trae.svg";
    else if (id.includes("kiro")) file = "kiro-color.svg";
    else if (id.includes("workbuddy")) file = "workbuddy-color.svg";
    else if (id.includes("qwen") || id.includes("qoder")) file = "qwen-color.svg";
    else if (id.includes("kimi")) file = "kimi.svg";
    if (file) {
      return '<span class="prov-brand-svg"><img src="/cooperation/hud/assets/icons/' + esc(file) + '" alt="" loading="lazy" /></span>';
    }
    const raw = String(a?.label || a?.id || "•").trim();
    const ch = (raw.replace(/^[^A-Za-z0-9\u4e00-\u9fff]+/, "").slice(0, 1) || raw.slice(0, 1) || "•").toUpperCase();
    let h = 0;
    const seed = String(a?.id || a?.label || "");
    for (let i = 0; i < seed.length; i++) h = ((h * 31) + seed.charCodeAt(i)) >>> 0;
    return '<span class="prov-brand-svg is-fallback" data-tone="' + (h % 6) + '" aria-hidden="true">' + esc(ch) + '</span>';
  }
  function localAgentRow(a) {
    const channelLabel = { cli: "命令行", cdp: "桌面直达", queue: "合作队列", none: "仅检测" }[a.channel] || a.channel;
    const dispatchable = a.dispatchable !== undefined ? Boolean(a.dispatchable) : (a.channel === "cli" || a.channel === "cdp");
    const isOn = dispatchable && Boolean(a.enabled);
    const subParts = [channelLabel];
    if (a.model) subParts.push((a.model_provider ? a.model_provider + "/" : "") + a.model);
    if (a.quota?.plan) subParts.push(a.quota.plan);
    for (const w of a.quota?.windows || []) subParts.push(w.label + " 已用 " + w.usedPercent + "%");
    if (a.id === "gemini") subParts.push("仅 API Key / 企业号");
    if ((a.channel === "none" || a.channel === "queue") && a.channel_note) subParts.push(a.channel_note);
    const tooltipPath = [a.binary || a.bundle || "", a.source === "nvm_fallback" ? "非当前 nvm 环境（已自动注入 PATH）" : ""].filter(Boolean).join(" · ");
    const probe = isOn ? (localAgentsProbeResults[a.id] || null) : null;
    const probeSec = probe && typeof probe.elapsed_ms === "number" ? (" " + (probe.elapsed_ms / 1000).toFixed(1) + "s") : "";
    let probeErrHtml = "";
    if (probe && !probe.ok) {
      const reasonText = String(probe.reason || probe.error || probe.output || "未知错误").trim();
      const rawDetail = String(probe.error || probe.output || "").trim();
      probeErrHtml = '<div class="agent-probe-err" title="' + esc(rawDetail || reasonText) + '">' +
        '<strong>失败原因：</strong>' + esc(reasonText) +
      '</div>';
    }
    const statusHtml = !dispatchable
      ? (a.channel === "queue"
          ? '<button type="button" class="btn xs ghost" data-agent-open-queue="1" style="padding:1px 7px;font-size:11.5px;">走队列 ↗</button>'
          : '<span class="agent-status-txt">不支持</span>')
      : (!isOn
          ? '<span class="agent-status-txt"><span class="ink-dot"></span>已关闭</span>'
          : (probe
              ? (probe.ok
                  ? '<span class="agent-status-txt is-ok" title="' + esc("探活响应：" + (probe.output || "OK")) + '"><span class="ink-dot ok"></span>OK' + esc(probeSec) + '</span>'
                  : '<span class="agent-status-txt is-bad" title="' + esc("探活失败：" + (probe.reason || probe.error || probe.output || "未知错误")) + '"><span class="ink-dot danger"></span>失败' + esc(probeSec) + '</span>')
              : '<span class="agent-status-txt"><span class="ink-dot ok"></span>可派活</span>'));
    const busyLocked = Boolean(localAgentsScanning || localAgentsProbing);
    const rightCtrl = dispatchable
      ? '<div class="agent-row-right">' +
          statusHtml +
          (a.source === "custom" ? '<button type="button" class="btn xs ghost" data-agent-remove="' + esc(a.id) + '" title="移除自定义 CLI" style="padding:1px 5px;"' + (busyLocked ? ' disabled' : '') + '>×</button>' : '') +
          '<label class="agent-switch' + (busyLocked ? ' is-locked' : '') + '" title="' + (busyLocked ? '检测 / 探活进行中，暂不可切换开关' : '开启后允许向该 AI 派单') + '">' +
            '<input type="checkbox" data-agent-toggle="' + esc(a.id) + '"' + (a.enabled ? " checked" : "") + (busyLocked ? " disabled" : "") + ' />' +
            '<span class="agent-switch-track"></span>' +
          '</label>' +
        '</div>'
      : '<div class="agent-row-right">' + statusHtml + '</div>';
    const authSt = a.auth_status || null;
    const authBadgeHtml = (authSt && authSt.badge && a.id !== "gemini")
      ? (() => {
          const cls = authSt.status === "ok"
            ? "is-ok"
            : (authSt.status === "expired" ? "is-danger" : (authSt.status === "proxy" || authSt.status === "changed" ? "is-warn" : ""));
          return '<span class="agent-meta-pill ' + cls + '" title="' + esc(authSt.note || authSt.badge) + '">' + esc(authSt.badge) + '</span>';
        })()
      : "";
    const quotaSum = window.__GC_PROVIDERS_STATE__?.getQuotaSummaryForProvider?.(a.provider_id || a.providerId || "", a.id) || null;
    const quotaPillHtml = quotaSum
      ? '<span class="agent-meta-pill is-quota-' + esc(quotaSum.tone || "ok") + '" title="关联额度页实时余量">' + esc(quotaSum.text) + '</span>'
      : "";
    return (
      '<div class="agent-list-row' + (!dispatchable ? ' is-dim' : '') + (probeErrHtml ? ' has-probe-err' : '') + '"' + (tooltipPath ? (' title="' + esc(tooltipPath) + '"') : '') + '>' +
        '<div class="agent-row-top">' +
          agentBrandIconHtml(a) +
          '<div class="agent-row-main">' +
            '<div class="agent-row-title">' +
              '<span>' + esc(a.label) + '</span>' +
              (a.id === "gemini" ? '<span class="tag-quiet" style="background:rgba(217,119,6,0.12);color:#b45309;border-color:rgba(217,119,6,0.28);" title="Gemini CLI 已停用个人账号直接登录，仅支持 API Key 或企业 / Vertex AI 账号；个人使用建议改用 Antigravity CLI">个人号不可用</span>' : '') +
              authBadgeHtml +
              quotaPillHtml +
              (a.source === "custom" ? '<span class="tag-quiet">自定义</span>' : '') +
            '</div>' +
            '<div class="agent-row-sub">' + esc(subParts.join(" · ")) + '</div>' +
          '</div>' +
          rightCtrl +
        '</div>' +
        probeErrHtml +
      '</div>'
    );
  }
  function syncLocalAgentsBusyLock() {
    const busy = Boolean(localAgentsScanning || localAgentsProbing);
    const root = document.getElementById("localAgentsRoot");
    if (!root) return;
    root.classList.toggle("is-busy", busy);
    root.querySelectorAll("input[data-agent-toggle]").forEach((el) => {
      el.disabled = busy;
      const lbl = el.closest(".agent-switch");
      if (lbl) {
        lbl.classList.toggle("is-locked", busy);
        lbl.title = busy ? "检测 / 探活进行中，暂不可切换开关" : "开启后允许向该 AI 派单";
      }
    });
    root.querySelectorAll("button[data-agent-remove]").forEach((el) => {
      el.disabled = busy;
    });
  }
  function renderLocalAgentsView(data) {
    const root = document.getElementById("localAgentsRoot");
    const metaEl = document.getElementById("localAgentsSummaryMeta");
    if (!root || !data) return;
    localAgentsLastData = data;
    const agents = Array.isArray(data.agents) ? data.agents : [];
    const installedCount = agents.length;
    const isDisp = (a) => (a.dispatchable !== undefined ? Boolean(a.dispatchable) : (a.channel === "cli" || a.channel === "cdp"));
    const activeDispatchable = agents.filter((a) => isDisp(a) && Boolean(a.enabled));
    const disabledDispatchable = agents.filter((a) => isDisp(a) && !a.enabled);
    const nonDispatchableList = agents.filter((a) => !isDisp(a));
    const foldedList = disabledDispatchable.concat(nonDispatchableList);
    const enabledCount = activeDispatchable.length;
    if (metaEl) metaEl.textContent = "已装 " + installedCount + " · 可派活 " + enabledCount;
    let html = "";
    if (!installedCount) {
      html = '<div class="agent-list-card"><div class="mcp-flat-empty">本机暂未检测到已安装的 AI 命令行或桌面客户端。</div></div>';
    } else if (!activeDispatchable.length && !localAgentsExpanded) {
      html = '<div class="agent-list-card"><div class="mcp-flat-empty">当前没有已开启派活的 AI 工具，可展开下方列表重新开启。</div></div>';
    } else {
      const visibleRows = activeDispatchable.concat(localAgentsExpanded ? foldedList : []);
      html = '<div class="agent-cards-grid">' + visibleRows.map(localAgentRow).join("") + '</div>';
    }
    html += '<div class="agent-list-foot">' +
      (foldedList.length
        ? '<button type="button" class="btn xs ghost" id="btnLocalAgentsFold">' +
            (localAgentsExpanded
              ? '收起已关闭 / 不支持派单的'
              : ('另有 ' + foldedList.length + ' 个已关闭 / 不支持派单的已折叠 ▾')) +
          '</button><span class="card-meta">·</span>'
        : '') +
      '<span class="card-meta" style="font-size:11.5px;">未收录的 AI 工具？前往</span>' +
      '<button type="button" class="prov-link-btn" id="btnLocalAgentsRequestTool">设置 → 反馈 / 提交工单</button>' +
    '</div>';
    root.innerHTML = html;
    root.querySelector("#btnLocalAgentsFold")?.addEventListener("click", () => {
      localAgentsExpanded = !localAgentsExpanded;
      renderLocalAgentsView(data);
    });
    root.querySelector("#btnLocalAgentsRequestTool")?.addEventListener("click", () => {
      if (typeof window.openToolRequestTicket === "function") {
        window.openToolRequestTicket("MCP · 多智能体协同");
      } else {
        toast("请点击右上角「反馈/报告问题」提交新工具适配工单");
      }
    });
    root.querySelectorAll("[data-agent-open-queue]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qTab = document.querySelector('.tab-btn[data-tab="queue"]');
        const isQueueVisible = qTab && qTab.style.display !== "none" && !qTab.hidden && getComputedStyle(qTab).display !== "none";
        if (isQueueVisible) {
          qTab.click();
          return;
        }
        const dlg = document.getElementById("syncDialog");
        if (dlg && !dlg.open) {
          try { dlg.showModal(); } catch { dlg.setAttribute("open", "open"); }
        }
        if (typeof window.__gcSelectSettingsTab === "function") {
          window.__gcSelectSettingsTab("features");
        }
        const chk = document.getElementById("chkQueueEnabled") || document.querySelector('[data-settings-pane="features"] input[type="checkbox"]');
        if (chk) chk.scrollIntoView({ behavior: "smooth", block: "center" });
        toast("队列功能未开启，请在「功能与自动化」中打开");
      });
    });
    root.querySelectorAll("button[data-agent-remove]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.agentRemove;
        try {
          const res = await api("/api/cooperation/agents/custom?id=" + encodeURIComponent(id), { method: "DELETE" });
          renderLocalAgentsView(res);
          toast("已移除自定义 CLI：" + id);
        } catch (err) {
          toast("移除失败：" + (err?.message || err));
        }
      });
    });
    root.querySelectorAll("input[data-agent-toggle]").forEach((input) => {
      input.addEventListener("change", async () => {
        if (localAgentsScanning || localAgentsProbing) {
          input.checked = !input.checked;
          return;
        }
        const agentId = input.dataset.agentToggle;
        const nextEnabled = input.checked;
        if (!nextEnabled) delete localAgentsProbeResults[agentId];
        // Optimistic 0ms update so closing immediately shows 已关闭 & hides the row
        const localItem = agents.find((a) => a.id === agentId);
        if (localItem) localItem.enabled = nextEnabled;
        renderLocalAgentsView(data);
        try {
          const res = await api("/api/cooperation/agents/toggle", {
            method: "POST",
            body: JSON.stringify({ id: agentId, enabled: nextEnabled }),
          });
          renderLocalAgentsView(res);
          toast(nextEnabled ? "✓ 已开启，可被派活" : "已关闭并折叠，不再派活给它");
        } catch (err) {
          if (localItem) localItem.enabled = !nextEnabled;
          renderLocalAgentsView(data);
          toast("开关切换失败：" + (err?.message || err));
        }
      });
    });
  }
  async function refreshLocalAgents(force, interactive = false) {
    if (localAgentsScanning || localAgentsProbing) return;
    localAgentsScanning = true;
    const btn = document.getElementById("btnLocalAgentsRefresh");
    const probeBtn = document.getElementById("btnLocalAgentsProbe");
    const root = document.getElementById("localAgentsRoot");
    const statusEl = document.getElementById("localAgentsScanStatus");
    const startedAt = Date.now();
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="mcp-spin-icon" aria-hidden="true"></span>检测中…';
    }
    if (probeBtn) probeBtn.disabled = true;
    if (root) root.classList.add("is-scanning");
    syncLocalAgentsBusyLock();
    if (statusEl) statusEl.innerHTML = '<span class="mcp-spin-icon" aria-hidden="true"></span>正在扫描本机 AI…';
    try {
      const res = await api("/api/cooperation/agents" + (force ? "?refresh=1" : ""));
      // Keep brief visual feedback (~260ms min) on manual clicks so user clearly sees scan start -> finish
      if (interactive) {
        const elapsed = Date.now() - startedAt;
        if (elapsed < 260) await new Promise((r) => setTimeout(r, 260 - elapsed));
      }
      renderLocalAgentsView(res);
      try { localStorage.setItem("gc_local_agents_cache_v1", JSON.stringify(res)); } catch {}
      const agents = Array.isArray(res?.agents) ? res.agents : [];
      const enabledCount = agents.filter((a) => (a.dispatchable ?? (a.channel === "cli" || a.channel === "cdp")) && a.enabled).length;
      const nowStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      if (statusEl) {
        statusEl.innerHTML = '<span class="ink-dot ok" style="margin-right:4px;"></span>检测完成 · 已装 ' + agents.length + ' 个（' + esc(nowStr) + '）';
      }
      if (interactive) {
        toast("✓ 检测完成：本机已装 " + agents.length + " 个 AI（可派活 " + enabledCount + " 个）");
      }
    } catch (err) {
      if (root) root.innerHTML = '<div class="card-meta">检测失败：' + esc(err?.message || err) + '</div>';
      if (statusEl) statusEl.innerHTML = '<span class="ink-dot danger" style="margin-right:4px;"></span>检测失败';
      if (interactive) toast("检测失败：" + (err?.message || err));
    } finally {
      localAgentsScanning = false;
      if (root) root.classList.remove("is-scanning");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "↻ 重新检测";
      }
      if (probeBtn) probeBtn.disabled = false;
      syncLocalAgentsBusyLock();
    }
  }
  async function probeLocalAgents() {
    if (localAgentsProbing || localAgentsScanning) return;
    localAgentsProbing = true;
    const btn = document.getElementById("btnLocalAgentsProbe");
    const refreshBtn = document.getElementById("btnLocalAgentsRefresh");
    const statusEl = document.getElementById("localAgentsScanStatus");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="mcp-spin-icon" aria-hidden="true"></span>探活中…';
    }
    if (refreshBtn) refreshBtn.disabled = true;
    syncLocalAgentsBusyLock();
    if (statusEl) statusEl.innerHTML = '<span class="mcp-spin-icon" aria-hidden="true"></span>正在向已开启的 CLI 发送「只回复 OK」探活…';
    try {
      const res = await api("/api/cooperation/agents/probe", { method: "POST", body: "{}" });
      const results = Array.isArray(res?.results) ? res.results : [];
      const nextMap = {};
      for (const r of results) {
        if (r && r.id) nextMap[r.id] = r;
      }
      localAgentsProbeResults = nextMap;
      if (localAgentsLastData) {
        // Auto-expand folded section when probe covered folded CLI agents so user sees all badges
        const folded = localAgentsLastData.display?.folded || [];
        if (folded.some((id) => Boolean(nextMap[id]))) localAgentsExpanded = true;
        renderLocalAgentsView(localAgentsLastData);
      }
      const nowStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      if (!results.length) {
        if (statusEl) statusEl.innerHTML = '<span class="ink-dot" style="margin-right:4px;"></span>无可探活的已开启 CLI';
        toast("当前没有已开启的命令行 AI，请先打开至少一个开关");
      } else {
        const passed = Number(res.passed || 0);
        const total = results.length;
        if (statusEl) {
          statusEl.innerHTML = '<span class="ink-dot ' + (passed === total ? 'ok' : 'warn') + '" style="margin-right:4px;"></span>探活完成 · ' + passed + '/' + total + ' 连通（' + esc(nowStr) + '）';
        }
        toast(passed === total
          ? ("✓ 全部 " + total + " 个已开启 CLI 探活通过")
          : ("探活完成：" + passed + "/" + total + " 连通，失败项可悬停查看原因"));
      }
    } catch (err) {
      if (statusEl) statusEl.innerHTML = '<span class="ink-dot danger" style="margin-right:4px;"></span>探活失败';
      toast("探活失败：" + (err?.message || err));
    } finally {
      localAgentsProbing = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = "一键探活";
      }
      if (refreshBtn) refreshBtn.disabled = false;
      syncLocalAgentsBusyLock();
    }
  }
  // Instant 0ms first-paint from localStorage cache, then background live refresh
  (function initLocalAgentsImmediate() {
    try {
      const raw = localStorage.getItem("gc_local_agents_cache_v1");
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached && Array.isArray(cached.agents)) {
          renderLocalAgentsView(cached);
        }
      }
    } catch {}
    const fold = document.getElementById("mcpFoldLocalAgents");
    if (fold?.open) {
      refreshLocalAgents(false, false);
      refreshResearchJobs(false);
    }
    document.querySelector('.tab-btn[data-tab="mcp"]')?.addEventListener("click", () => {
      if (document.getElementById("mcpFoldLocalAgents")?.open) {
        if (!localAgentsLastData) refreshLocalAgents(false, false);
        refreshResearchJobs(false);
      }
    });
    setInterval(() => {
      if (!document.hidden && document.getElementById("view-mcp")?.classList.contains("active")) {
        refreshResearchJobs(false);
      }
    }, 8000);
  })();

  document.getElementById("mcpFoldLocalAgents")?.addEventListener("toggle", (e) => {
    if (e.currentTarget.open) {
      refreshLocalAgents(false, false);
      refreshResearchJobs(false);
    }
  });
  document.getElementById("btnLocalAgentsRefresh")?.addEventListener("click", () => refreshLocalAgents(true, true));
  document.getElementById("btnLocalAgentsProbe")?.addEventListener("click", () => probeLocalAgents());

  document.getElementById("btnMcpHubRefresh")?.addEventListener("click", refreshExternalMcpHub);
  document.getElementById("btnMcpHubScanImport")?.addEventListener("click", async () => {
    try {
      const res = await api("/api/cooperation/mcp-hub/scan-import", { method: "POST", body: "{}" });
      renderExternalMcpHubView(res);
      const count = Array.isArray(res?.imported) ? res.imported.length : 0;
      toast(count > 0 ? ("✓ 已自动导入 " + count + " 个本机 IDE/Codex MCP：" + res.imported.join("、")) : "本机发现的 MCP 均已在配置中或未发现新配置");
    } catch (err) {
      toast("扫描导入失败：" + (err?.message || err));
    }
  });
  function syncMcpHubModalFields() {
    const isStdio = mcpHubSelectedTransport === "stdio";
    const httpBox = document.getElementById("mcpHubHttpFields");
    const stdioBox = document.getElementById("mcpHubStdioFields");
    if (httpBox) httpBox.style.display = isStdio ? "none" : "flex";
    if (stdioBox) stdioBox.style.display = isStdio ? "flex" : "none";
    document.querySelectorAll("#mcpHubAddDialog button[data-hub-transport]").forEach((b) => {
      b.classList.toggle("active", b.dataset.hubTransport === mcpHubSelectedTransport);
    });
  }
  document.getElementById("btnOpenMcpHubAddModal")?.addEventListener("click", () => {
    mcpHubSelectedTransport = "streamable_http";
    syncMcpHubModalFields();
    const dlg = document.getElementById("mcpHubAddDialog");
    try { dlg?.showModal(); } catch { dlg?.setAttribute("open", "open"); }
    document.getElementById("inpMcpHubUrl")?.focus();
  });
  document.getElementById("btnCloseMcpHubAdd")?.addEventListener("click", () => document.getElementById("mcpHubAddDialog")?.close());
  document.getElementById("btnCancelMcpHubAdd")?.addEventListener("click", () => document.getElementById("mcpHubAddDialog")?.close());
  document.getElementById("btnCloseWebExtGuide")?.addEventListener("click", () => document.getElementById("webExtGuideDialog")?.close());
  document.getElementById("btnDoneWebExtGuide")?.addEventListener("click", () => document.getElementById("webExtGuideDialog")?.close());
  document.getElementById("btnOpenWebExtDir")?.addEventListener("click", async () => {
    try {
      const res = await api("/api/cooperation/open-web-extension-dir", { method: "POST", body: "{}" });
      if (res?.path) await copyText(res.path).catch(() => {});
      toast("✓ 已在 Finder 中打开插件目录并复制路径");
    } catch (err) {
      toast("打开插件目录失败：" + (err?.message || err));
    }
  });
  document.getElementById("btnCopyChromeExtUrl")?.addEventListener("click", async () => {
    await copyText("chrome://extensions");
    toast("✓ 已复制 chrome://extensions");
  });
  document.querySelectorAll("#mcpHubAddDialog button[data-hub-transport]").forEach((btn) => {
    btn.addEventListener("click", () => {
      mcpHubSelectedTransport = String(btn.dataset.hubTransport || "streamable_http");
      syncMcpHubModalFields();
    });
  });
  async function submitMcpHubQuickAdd(ev) {
    if (ev) ev.preventDefault();
    const nameEl = document.getElementById("inpMcpHubName");
    const urlEl = document.getElementById("inpMcpHubUrl");
    const authEl = document.getElementById("inpMcpHubAuth");
    const cmdEl = document.getElementById("inpMcpHubCmd");
    const argsEl = document.getElementById("inpMcpHubArgs");
    const isStdio = mcpHubSelectedTransport === "stdio";
    let payload;
    if (isStdio) {
      const command = String(cmdEl?.value || "").trim();
      if (!command) return toast("请填写 stdio 启动命令（如 npx 或 uvx）");
      payload = {
        name: String(nameEl?.value || "").trim(),
        command,
        args: String(argsEl?.value || "").trim(),
        transport: "stdio",
      };
    } else {
      const urlVal = String(urlEl?.value || "").trim();
      if (!urlVal) return toast("请填写服务地址 URL");
      payload = {
        name: String(nameEl?.value || "").trim(),
        url: urlVal,
        transport: mcpHubSelectedTransport,
        auth_header: String(authEl?.value || "").trim(),
      };
    }
    try {
      const res = await api("/api/cooperation/mcp-hub/import", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      renderExternalMcpHubView(res);
      if (nameEl) nameEl.value = "";
      if (urlEl) urlEl.value = "";
      if (authEl) authEl.value = "";
      if (cmdEl) cmdEl.value = "";
      if (argsEl) argsEl.value = "";
      document.getElementById("mcpHubAddDialog")?.close();
      toast("✓ 已添加外部 MCP：" + (res?.added || []).join("、"));
    } catch (err) {
      toast("添加失败：" + (err?.message || err));
    }
  }
  document.getElementById("mcpHubAddForm")?.addEventListener("submit", submitMcpHubQuickAdd);
  document.getElementById("btnMcpHubSaveJson")?.addEventListener("click", async () => {
    const txtEl = document.getElementById("txtMcpHubRawJson");
    const raw = String(txtEl?.value || "").trim();
    if (!raw) return toast("请先粘贴 JSON 配置或 MCP 链接");
    try {
      const res = await api("/api/cooperation/mcp-hub/import", {
        method: "POST",
        body: JSON.stringify({ raw_json: raw }),
      });
      renderExternalMcpHubView(res);
      if (txtEl) txtEl.value = "";
      setMcpHubSubPanel("");
      toast("✓ 已导入外部 MCP：" + (res?.added || []).join("、"));
    } catch (err) {
      toast("导入失败：" + (err?.message || err));
    }
  });

  // ===== 5. MCP TOOL CATALOG (CATEGORIZED ALL REGISTERED TOOLS) =====
  let catalogScenarioFilter = "all";

  function renderToolCatalog() {
    const root = document.getElementById("mcpToolCatalogRoot");
    const countEl = document.getElementById("mcpCatalogCountMeta");
    const summaryEl = document.getElementById("toolProfileSummaryMeta");
    const groupsRoot = document.getElementById("mcpScenarioGroupsRoot");
    if (!root) return;
    if (!toolCatalogState) {
      root.innerHTML = '<div class="card-meta">正在读取工具分类…</div>';
      return;
    }

    const total = Number(toolCatalogState.total || 0);
    const categories = Array.isArray(toolCatalogState.categories) ? toolCatalogState.categories : [];
    const profiles = Array.isArray(toolCatalogState.profiles) ? toolCatalogState.profiles : [];
    const activeProfileMeta = profiles.find((p) => p.value === catalogScenarioFilter) || null;
    if (summaryEl) {
      summaryEl.textContent = catalogScenarioFilter === "all"
        ? ("共 " + total + " 个工具 · 远程冻结 15 核心门面 · 点击卡片仅看对应工具")
        : ("当前筛选：" + (activeProfileMeta?.label || catalogScenarioFilter) + "（点「全部工具」或再次点击恢复全量）");
    }
    if (groupsRoot && profiles.length) {
      groupsRoot.innerHTML = profiles
        .map((p) => {
          const isActive = catalogScenarioFilter === p.value;
          return (
            '<button type="button" class="mcp-scenario-chip' + (isActive ? ' active' : '') + '" data-scenario-group="' + esc(p.value) + '" aria-pressed="' + (isActive ? 'true' : 'false') + '">' +
              '<div class="mcp-scenario-chip-head">' +
                '<span class="mcp-scenario-chip-name">' + esc(p.label) + '</span>' +
                '<code class="mcp-scenario-chip-id">' + esc(p.value) + '</code>' +
                '<span class="mcp-cat-count">' + Number(p.tool_count || 0) + '</span>' +
              '</div>' +
              '<div class="mcp-scenario-chip-desc">' + esc(p.desc || "") + '</div>' +
            '</button>'
          );
        })
        .join("");
      groupsRoot.querySelectorAll("button[data-scenario-group]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const val = String(btn.dataset.scenarioGroup || "all");
          catalogScenarioFilter = (val !== "all" && catalogScenarioFilter === val) ? "all" : val;
          renderToolCatalog();
        });
      });
    }

    const q = catalogSearchQuery.trim().toLowerCase();
    // Compute read-only / write counts for the currently selected scenario chip
    let scenarioTotal = 0;
    let roCount = 0;
    let rwCount = 0;
    for (const cat of categories) {
      for (const t of cat.tools || []) {
        if (catalogScenarioFilter !== "all") {
          const tGroups = Array.isArray(t.groups) ? t.groups : [];
          if (!tGroups.includes(catalogScenarioFilter)) continue;
        }
        scenarioTotal += 1;
        if (t.read_only) roCount += 1;
        else rwCount += 1;
      }
    }
    const filteredCategories = categories
      .map((cat) => {
        const catMatches = q && String(cat.label || "").toLowerCase().includes(q);
        const tools = (cat.tools || []).filter((t) => {
          if (catalogScenarioFilter !== "all") {
            const tGroups = Array.isArray(t.groups) ? t.groups : [];
            if (!tGroups.includes(catalogScenarioFilter)) return false;
          }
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
    if (countEl) {
      const shownToolCount = filteredCategories.reduce((sum, c) => sum + c.tools.length, 0);
      countEl.textContent = filteredCategories.length + " 个分类 · " + shownToolCount + " 个工具";
    }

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
          '<button type="button" class="style-seg-btn' + (catalogModeFilter === "all" ? " active" : "") + '" data-cat-mode="all">全部 (' + scenarioTotal + ')</button>' +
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
  let auditOnlyErrors = false;
  function formatCompactAuditArgs(args) {
    if (!args || typeof args !== "object") return "{}";
    const parts = [];
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null || v === "") continue;
      let valStr = typeof v === "string"
        ? v.replace(/^\/Users\/[^/]+\//, "~/").replace(/\s+/g, " ").trim()
        : JSON.stringify(v);
      if (valStr.length > 72) valStr = valStr.slice(0, 72) + "…";
      parts.push(k + "=" + valStr);
      if (parts.length >= 3) break;
    }
    return parts.length ? parts.join(" · ") : JSON.stringify(args);
  }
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
    const traceBar = document.getElementById("auditModalTraceBar");
    if (traceBar) traceBar.style.display = auditModalTab === "trace" ? "flex" : "none";
    if (!contentEl) return;

    const formatAuditTimeShort = (iso) => {
      if (!iso) return { short: "", full: "" };
      try {
        const d = new Date(iso);
        if (!Number.isFinite(d.getTime())) return { short: String(iso), full: String(iso) };
        const pad = (n) => String(n).padStart(2, "0");
        return {
          short: pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()),
          full: d.toLocaleString("zh-CN", { hour12: false }),
        };
      } catch {
        return { short: String(iso), full: String(iso) };
      }
    };
    const formatBytesShort = (n) => {
      const num = Number(n);
      if (!Number.isFinite(num) || num < 0) return "-";
      if (num >= 1024 * 1024) return (num / (1024 * 1024)).toFixed(1) + " MB";
      if (num >= 1024) return (num / 1024).toFixed(1) + " KB";
      return num + " B";
    };

    const copyIconHtml =
      '<span class="audit-copy-indicator" aria-hidden="true">' +
        '<svg class="audit-ico-copy" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>' +
        '<svg class="audit-ico-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' +
      '</span>';
    const flashRowCopied = (tr) => {
      if (!tr) return;
      tr.classList.add("is-copied");
      clearTimeout(tr._copiedTimer);
      tr._copiedTimer = setTimeout(() => tr.classList.remove("is-copied"), 1600);
    };

    if (auditModalTab === "audit") {
      const all = Array.isArray(auditModalData.audit?.entries) ? auditModalData.audit.entries : [];
      const rows = all.filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q));
      if (pathEl) pathEl.textContent = "日志文件：" + (auditModalData.audit?.path || "(disabled)");
      const normalizeAuditCaller = (raw) => {
        const s = String(raw || "").trim();
        const low = s.toLowerCase();
        if (!s || low.includes("本地测试") || low.includes("local-test") || s === "本机界面" || s === "本地" || low === "local") return "";
        if (/antigravity|\bagy\b/i.test(s)) return "Antigravity";
        if (/claude[-_\s]?code/i.test(s)) return "Claude Code";
        if (/claude/i.test(s)) return "Claude";
        if (/\bcursor\b/i.test(s)) return "Cursor";
        if (/\bcodex\b|openai/i.test(s)) return "Codex";
        if (/opencode/i.test(s)) return "OpenCode";
        if (/windsurf|codeium/i.test(s)) return "Windsurf";
        if (/\btrae\b/i.test(s)) return "Trae";
        if (/\bkiro\b/i.test(s)) return "Kiro";
        if (/\bmuse\b/i.test(s)) return "Muse";
        if (/\bcline\b|roo[-_\s]?code/i.test(s)) return "Cline";
        if (/workbuddy/i.test(s)) return "WorkBuddy AI";
        if (/vscode|visual\s*studio\s*code|copilot/i.test(s)) return "VS Code";
        if (/gemini|\bgoogle\b/i.test(s)) return "Gemini";
        const primary = s.split(" · ")[0].split("/")[0].trim();
        if (!primary || /^(static|local-direct|本机直连|静态令牌客户端)$/i.test(primary)) return "";
        return primary.slice(0, 32);
      };
      const mcpRows = rows.filter((e) => Boolean(normalizeAuditCaller(e.caller)));
      const errRows = mcpRows.filter((e) => !e.ok);
      if (auditOnlyErrors && !errRows.length) auditOnlyErrors = false;
      const visibleRows = auditOnlyErrors ? errRows : mcpRows;
      if (countPill) countPill.textContent = auditOnlyErrors ? ("仅看错误 " + visibleRows.length + " 条") : ("审计 " + mcpRows.length + " 条");
      if (!mcpRows.length) {
        contentEl.innerHTML = '<div class="empty">暂无匹配的审计记录</div>';
        return;
      }
      const errCount = errRows.length;
      const errRate = mcpRows.length ? ((errCount / mcpRows.length) * 100).toFixed(1) : "0.0";
      const durs = mcpRows
        .map((e) => Number(e.durationMs))
        .filter((n) => Number.isFinite(n) && n >= 0)
        .sort((a, b) => a - b);
      const p95Ms = durs.length ? durs[Math.min(durs.length - 1, Math.max(0, Math.ceil(durs.length * 0.95) - 1))] : 0;
      const totalChars = mcpRows.reduce((sum, e) => sum + (typeof e.response_chars === "number" ? e.response_chars : 0), 0);
      const estTokens = Math.round(totalChars / 3.8);
      const charsFmt = totalChars >= 1000 ? ((totalChars / 1000).toFixed(1) + "k 字") : (totalChars + " 字");
      const tokFmt = estTokens >= 1000 ? ("~" + (estTokens / 1000).toFixed(1) + "k tok") : ("~" + estTokens + " tok");
      const kpiHtml =
        '<div class="audit-kpi-strip">' +
          '<button type="button" id="auditKpiAllBtn" class="audit-kpi-cell is-clickable' + (!auditOnlyErrors ? ' is-active' : '') + '" title="显示全部调用日志"><span class="audit-kpi-lbl">调用次数</span><strong class="audit-kpi-val">' + mcpRows.length + '</strong></button>' +
          '<button type="button" id="auditKpiErrorsBtn" class="audit-kpi-cell is-clickable' + (auditOnlyErrors ? ' is-active-err' : '') + '" title="' + (errCount > 0 ? '点击筛选并查看失败原因' : '当前无失败记录') + '"><span class="audit-kpi-lbl">错误率' + (errCount > 0 ? (auditOnlyErrors ? ' · 仅看错误' : ' · 点击查看') : '') + '</span><strong class="audit-kpi-val' + (errCount > 0 ? ' is-warn' : '') + '">' + errRate + '% (' + errCount + ')</strong></button>' +
          '<div class="audit-kpi-cell"><span class="audit-kpi-lbl">P95 耗时</span><strong class="audit-kpi-val">' + p95Ms + ' ms</strong></div>' +
          '<div class="audit-kpi-cell"><span class="audit-kpi-lbl">累计回传 / 估算</span><strong class="audit-kpi-val">' + esc(charsFmt + " · " + tokFmt) + '</strong></div>' +
        '</div>';
      const copyPayloads = [];
      contentEl.innerHTML =
        kpiHtml +
        '<table class="audit-table">' +
          '<colgroup>' +
            '<col style="width:118px;" />' +
            '<col style="width:68px;" />' +
            '<col style="width:130px;" />' +
            '<col style="width:64px;" />' +
            '<col style="width:78px;" />' +
            '<col style="width:78px;" />' +
            '<col />' +
          '</colgroup>' +
          '<thead><tr><th>时间</th><th>调用方</th><th>工具</th><th>状态</th><th>返回体积</th><th>耗时</th><th>' + (auditOnlyErrors ? '错误原因 / 参数摘要' : '参数摘要') + '</th></tr></thead><tbody>' +
        visibleRows.map((e, idx) => {
          const rc = typeof e.response_chars === "number" ? e.response_chars : null;
          const rcText = rc === null ? "-" : (rc >= 1000 ? (rc / 1000).toFixed(1) + "k 字" : rc + " 字");
          const rcStyle = rc !== null && rc >= 15000 ? ' style="color:var(--warn,#b56700);font-weight:600;"' : "";
          const prettyJson = JSON.stringify(e.args || {}, null, 2);
          const fullJson = JSON.stringify(e.args || {});
          const compactArgs = formatCompactAuditArgs(e.args || {});
          const tFmt = formatAuditTimeShort(e.timestamp);
          const errMsg = !e.ok
            ? (e.error || "旧日志未落盘具体错误正文（新失败已自动记录完整原因）")
            : "";
          copyPayloads.push({
            isError: !e.ok,
            text: !e.ok ? ("错误：" + errMsg + "\n参数：" + prettyJson) : prettyJson,
          });
          const compactHtml = !e.ok
            ? '<span class="audit-err-inline">错误：' + esc(errMsg) + '</span> · <code>' + esc(compactArgs) + '</code>'
            : '<code>' + esc(compactArgs) + '</code>';
          const fullHtml = (!e.ok ? '<div class="audit-err-reason">错误：' + esc(errMsg) + '</div>' : '')
            + '<code>' + esc(prettyJson) + '</code>';
          return '<tr class="audit-row' + (!e.ok ? ' is-error-row' : '') + '" data-audit-row-idx="' + idx + '">' +
            '<td class="audit-td-time" title="' + esc(tFmt.full) + '">' + esc(tFmt.short) + '</td>' +
            '<td><span class="tag-quiet">' + esc(normalizeAuditCaller(e.caller)) + '</span></td>' +
            '<td class="audit-td-tool" title="' + esc(e.tool) + '"><code>' + esc(e.tool) + '</code></td>' +
            '<td><span class="news-badge ' + (e.ok ? "ok" : "bad") + '">' + (e.ok ? "OK" : "ERR") + '</span></td>' +
            '<td class="audit-td-num"' + rcStyle + '>' + esc(rcText) + '</td>' +
            '<td class="audit-td-num">' + esc(e.durationMs ?? "-") + ' ms</td>' +
            '<td class="audit-td-args" title="' + esc(fullJson + (e.error ? ("\nERR: " + e.error) : "")) + '">' +
              '<div class="audit-args-wrap">' +
                '<div class="audit-args-content">' +
                  '<div class="audit-args-compact">' + compactHtml + '</div>' +
                  '<div class="audit-args-full">' + fullHtml + '</div>' +
                '</div>' +
                copyIconHtml +
              '</div>' +
            '</td>' +
          '</tr>';
        }).join("") +
        '</tbody></table>';
      document.getElementById("auditKpiErrorsBtn")?.addEventListener("click", () => {
        if (errCount === 0) {
          toast("当前日志中没有失败记录");
          return;
        }
        auditOnlyErrors = !auditOnlyErrors;
        renderAuditModalBody();
      });
      document.getElementById("auditKpiAllBtn")?.addEventListener("click", () => {
        if (auditOnlyErrors) {
          auditOnlyErrors = false;
          renderAuditModalBody();
        }
      });
      contentEl.querySelectorAll("tr.audit-row").forEach((tr) => {
        tr.addEventListener("click", () => {
          if (window.getSelection && String(window.getSelection()).trim()) return;
          const nowExpanded = tr.classList.toggle("is-expanded");
          if (nowExpanded) {
            const item = copyPayloads[Number(tr.dataset.auditRowIdx)];
            if (item) {
              flashRowCopied(tr);
              Promise.resolve(copyText(item.text, item.isError ? "✓ 已复制错误原因与参数" : "✓ 已复制参数")).catch(() => toast("复制失败"));
            }
          }
        });
      });
    } else if (auditModalTab === "snapshots") {
      const all = Array.isArray(auditModalData.snapshots?.snapshots) ? auditModalData.snapshots.snapshots : [];
      const rows = all.filter((s) => !q || (String(s.targetPath || "") + " " + String(s.id || "")).toLowerCase().includes(q));
      if (pathEl) {
        const rawDir = String(auditModalData.snapshots?.dir || "");
        pathEl.title = rawDir;
        pathEl.textContent = "快照目录：" + rawDir.replace(/^\/Users\/[^/]+\//, "~/");
      }
      if (countPill) countPill.textContent = "快照 " + rows.length + " 份";
      if (!rows.length) {
        contentEl.innerHTML = '<div class="empty">暂无文件快照</div>';
        return;
      }
      const snapCopyPayloads = [];
      contentEl.innerHTML =
        '<table class="audit-table audit-table-snapshots">' +
          '<colgroup><col style="width:120px;" /><col style="width:186px;" /><col /><col style="width:76px;" /></colgroup>' +
          '<thead><tr><th>时间</th><th>快照 ID</th><th>目标文件</th><th style="text-align:right;">大小</th></tr></thead><tbody>' +
        rows.map((s, idx) => {
          const tFmt = formatAuditTimeShort(s.createdAt);
          snapCopyPayloads.push(String(s.targetPath || s.id || ""));
          return '<tr class="audit-row" data-snap-row-idx="' + idx + '">' +
            '<td class="audit-td-time" title="' + esc(tFmt.full) + '">' + esc(tFmt.short) + '</td>' +
            '<td class="audit-td-tool" title="' + esc(s.id) + '"><code>' + esc(s.id) + '</code></td>' +
            '<td class="audit-td-args" title="' + esc(s.targetPath) + '">' +
              '<div class="audit-args-wrap">' +
                '<div class="audit-args-content">' +
                  '<code class="audit-args-compact">' + esc(String(s.targetPath || "").replace(/^\/Users\/[^/]+\//, "~/")) + '</code>' +
                  '<div class="audit-args-full"><code>' + esc(s.targetPath) + '</code></div>' +
                '</div>' +
                copyIconHtml +
              '</div>' +
            '</td>' +
            '<td class="audit-td-num" style="text-align:right;" title="' + esc(s.size) + ' B">' + esc(formatBytesShort(s.size)) + '</td>' +
          '</tr>';
        }).join("") +
        '</tbody></table>';
      contentEl.querySelectorAll("tr.audit-row").forEach((tr) => tr.addEventListener("click", () => {
        if (window.getSelection && String(window.getSelection()).trim()) return;
        const nowExpanded = tr.classList.toggle("is-expanded");
        if (nowExpanded) {
          const txt = snapCopyPayloads[Number(tr.dataset.snapRowIdx)];
          if (txt) {
            flashRowCopied(tr);
            Promise.resolve(copyText(txt, "✓ 已复制文件路径")).catch(() => toast("复制失败"));
          }
        }
      }));
    } else {
      const traceEnabled = Boolean(auditModalData.trace?.enabled);
      const traceChk = document.getElementById("chkAuditTraceEnabled");
      const traceBadge = document.getElementById("auditTraceStateBadge");
      if (traceChk) traceChk.checked = traceEnabled;
      if (traceBadge) {
        traceBadge.className = traceEnabled ? "news-badge ok" : "tag-quiet";
        traceBadge.textContent = traceEnabled ? "已开启" : "已关闭";
      }
      const all = Array.isArray(auditModalData.trace?.entries) ? auditModalData.trace.entries : [];
      const rows = all.filter((e) => !q || JSON.stringify(e).toLowerCase().includes(q));
      if (pathEl) {
        const rawPath = String(auditModalData.trace?.path || "");
        pathEl.title = rawPath;
        pathEl.textContent = "日志文件：" + rawPath.replace(/^\/Users\/[^/]+\//, "~/");
      }
      if (countPill) countPill.textContent = "诊断 " + rows.length + " 条";
      if (!rows.length) {
        contentEl.innerHTML = '<div class="empty">' + (traceEnabled ? "已开启记录，等待新的 MCP 请求…" : "传输层诊断已关闭，排查连接问题时打开上方开关即可开始记录") + "</div>";
        return;
      }
      const hasTraceErr = rows.some((e) => Boolean(e.error));
      const traceCols = hasTraceErr
        ? '<colgroup><col style="width:120px;" /><col style="width:104px;" /><col style="width:56px;" /><col style="width:80px;" /><col style="width:230px;" /><col /></colgroup>'
        : '<colgroup><col style="width:120px;" /><col style="width:104px;" /><col style="width:56px;" /><col style="width:80px;" /><col /><col style="width:68px;" /></colgroup>';
      const traceCopyPayloads = [];
      contentEl.innerHTML =
        '<table class="audit-table audit-table-trace">' +
          traceCols +
          '<thead><tr><th>时间</th><th>HTTP</th><th>状态码</th><th>耗时</th><th>RPC / 工具</th><th>错误</th></tr></thead><tbody>' +
        rows.map((e, idx) => {
          const tFmt = formatAuditTimeShort(e.timestamp);
          const rpcText = [e.rpcMethod, e.toolName].filter(Boolean).join(" -> ") || "-";
          const httpText = ((e.method || "") + " " + (e.path || "")).trim() || "-";
          traceCopyPayloads.push([tFmt.full, httpText, e.status ?? "-", (e.durationMs ?? "-") + "ms", rpcText, e.error || ""].filter(Boolean).join(" | "));
          return '<tr class="audit-row" data-trace-row-idx="' + idx + '">' +
            '<td class="audit-td-time" title="' + esc(tFmt.full) + '">' + esc(tFmt.short) + '</td>' +
            '<td class="audit-td-tool" title="' + esc(httpText) + '"><code>' + esc(httpText) + '</code></td>' +
            '<td><span class="news-badge ' + (e.status && e.status < 400 ? "ok" : "bad") + '">' + esc(e.status ?? "-") + '</span></td>' +
            '<td class="audit-td-num">' + esc(e.durationMs ?? "-") + ' ms</td>' +
            '<td class="audit-td-tool" title="' + esc(rpcText) + '"><code>' + esc(rpcText) + '</code></td>' +
            '<td class="audit-td-args" title="' + esc(e.error || "-") + '">' +
              '<div class="audit-args-wrap">' +
                '<div class="audit-args-content">' +
                  '<code class="audit-args-compact">' + esc(e.error || "-") + '</code>' +
                  '<div class="audit-args-full"><code>' + esc(e.error || "-") + '</code></div>' +
                '</div>' +
                copyIconHtml +
              '</div>' +
            '</td>' +
          '</tr>';
        }).join("") +
        '</tbody></table>';
      contentEl.querySelectorAll("tr.audit-row").forEach((tr) => tr.addEventListener("click", () => {
        if (window.getSelection && String(window.getSelection()).trim()) return;
        const nowExpanded = tr.classList.toggle("is-expanded");
        if (nowExpanded) {
          const txt = traceCopyPayloads[Number(tr.dataset.traceRowIdx)];
          if (txt) {
            flashRowCopied(tr);
            Promise.resolve(copyText(txt, "✓ 已复制诊断记录")).catch(() => toast("复制失败"));
          }
        }
      }));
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
  document.getElementById("chkAuditTraceEnabled")?.addEventListener("change", async (e) => {
    const nextEnabled = Boolean(e.target.checked);
    try {
      const res = await fetch("/api/dashboard/trace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: nextEnabled }),
      }).then((r) => r.json());
      if (res && typeof res.enabled === "boolean") {
        auditModalData.trace = res;
        renderAuditModalBody();
        toast(res.enabled ? "✓ 已开启传输层诊断（实时生效，无需重启）" : "已关闭传输层诊断");
      }
    } catch (err) {
      e.target.checked = !nextEnabled;
      toast("切换传输层诊断开关失败：" + (err?.message || ""));
    }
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
      refreshTunnelStatus({ probe: true, force: true }),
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
      const prevLocal = tunnelState?.local_mcp || null;
      tunnelState = payload?.local_mcp ? payload : { ...payload, ...(prevLocal ? { local_mcp: prevLocal } : {}) };
      // Preserve active user typing in the tunnel URL editor across background watchdog SSE pushes
      const activeEl = document.activeElement;
      const isTypingTunnel = tunnelUrlEditing && activeEl && activeEl.id === "tunnelFullUrlInput";
      if (!isTypingTunnel) {
        renderTunnelSelector();
      }
      renderMcpStatusPill();
      if (payload?.last_error) {
        toast("隧道启动失败：" + payload.last_error);
      } else if (prevStarting && !payload?.starting && payload?.mcp_url) {
        toast("✓ 隧道已就绪：" + payload.mcp_url);
        setTimeout(() => {
          refreshTunnelStatus({ probe: true, force: true });
        }, 350);
      }
    } else if (evtName === "schema_status_updated") {
      refreshMcpSchemaStatus();
    } else if (evtName === "mcp_hub_updated") {
      if (payload && Array.isArray(payload.servers)) {
        renderExternalMcpHubView(payload);
      } else {
        refreshExternalMcpHub();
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
    onSseStateChanged: (connected) => {
      sseConnectedState = Boolean(connected);
      renderMcpStatusPill();
    },
  };

  // ===== 6. MCP FOLD DRAG-TO-REORDER (PERSISTED IN LOCALSTORAGE) =====
  const MCP_FOLD_ORDER_KEY = "cooperation_mcp_fold_order_v1";

  function applySavedMcpFoldOrder(container) {
    if (!container) return;
    let saved = [];
    try {
      const parsed = JSON.parse(localStorage.getItem(MCP_FOLD_ORDER_KEY) || "[]");
      if (Array.isArray(parsed)) saved = parsed.filter((x) => typeof x === "string" && x);
    } catch {}
    if (!saved.length) return;
    const folds = Array.from(container.querySelectorAll(":scope > details.mcp-fold[id]"));
    const byId = new Map(folds.map((el) => [el.id, el]));
    const ordered = [];
    for (const id of saved) {
      const el = byId.get(id);
      if (el) {
        ordered.push(el);
        byId.delete(id);
      }
    }
    for (const el of byId.values()) ordered.push(el);
    for (const el of ordered) container.appendChild(el);
  }

  function saveMcpFoldOrder(container) {
    if (!container) return;
    const ids = Array.from(container.querySelectorAll(":scope > details.mcp-fold[id]")).map((el) => el.id);
    try {
      localStorage.setItem(MCP_FOLD_ORDER_KEY, JSON.stringify(ids));
    } catch {}
  }

  function initMcpFoldSorting() {
    const container = document.getElementById("view-mcp");
    if (!container || container.dataset.foldSortInit === "1") return;
    container.dataset.foldSortInit = "1";

    applySavedMcpFoldOrder(container);

    let draggingFold = null;
    const clearDragMarkers = () => {
      container.querySelectorAll(":scope > details.mcp-fold").forEach((el) => {
        el.classList.remove("is-dragging", "is-drag-over-top", "is-drag-over-bottom");
      });
    };

    const folds = Array.from(container.querySelectorAll(":scope > details.mcp-fold[id]"));
    for (const fold of folds) {
      const summary = fold.querySelector(":scope > summary.settings-advanced-summary");
      if (!summary) continue;

      if (!summary.querySelector(".mcp-fold-drag-handle")) {
        const handle = document.createElement("span");
        handle.className = "mcp-fold-drag-handle";
        handle.setAttribute("aria-hidden", "true");
        handle.title = "按住拖动调整顺序";
        handle.textContent = "⋮⋮";
        summary.appendChild(handle);
      }

      summary.setAttribute("draggable", "true");
      summary.addEventListener("dragstart", (e) => {
        draggingFold = fold;
        fold.classList.add("is-dragging");
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = "move";
          try { e.dataTransfer.setData("text/plain", fold.id); } catch {}
        }
      });
      summary.addEventListener("dragend", () => {
        draggingFold = null;
        clearDragMarkers();
      });

      fold.addEventListener("dragover", (e) => {
        if (!draggingFold || draggingFold === fold) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        const rect = fold.getBoundingClientRect();
        const isTopHalf = e.clientY < rect.top + rect.height / 2;
        fold.classList.toggle("is-drag-over-top", isTopHalf);
        fold.classList.toggle("is-drag-over-bottom", !isTopHalf);
      });

      fold.addEventListener("dragleave", (e) => {
        if (!fold.contains(e.relatedTarget)) {
          fold.classList.remove("is-drag-over-top", "is-drag-over-bottom");
        }
      });

      fold.addEventListener("drop", (e) => {
        if (!draggingFold || draggingFold === fold) return;
        e.preventDefault();
        const rect = fold.getBoundingClientRect();
        const isTopHalf = e.clientY < rect.top + rect.height / 2;
        if (isTopHalf) {
          container.insertBefore(draggingFold, fold);
        } else {
          container.insertBefore(draggingFold, fold.nextSibling);
        }
        clearDragMarkers();
        saveMcpFoldOrder(container);
        draggingFold = null;
      });
    }
  }

  // 静态分组布局，不再提供拖拽排序（去掉六点手柄）

  // Initial lightweight checks
  setTimeout(() => {
    renderMcpStatusPill();
    refreshMcpIdentity();
    refreshTunnelStatus({ probe: true });
    refreshPinStatus().then(updateMcpTabBadge);
    refreshResearchJobs();
    refreshToolCatalog();
  }, 800);

  // Periodically refresh Web Extension online/offline state while panel is visible
  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    const mcpPanelActive = document.getElementById("tab-mcp")?.classList.contains("active");
    if (mcpPanelActive || researchState?.web_bridge?.online) {
      refreshResearchJobs();
    }
  }, 6000);
})();
