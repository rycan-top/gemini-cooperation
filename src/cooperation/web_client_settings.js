// Cooperation Panel client script part: sync, updates, quota, SSE (extracted from web_html.js, P1-2).
// Concatenated verbatim inside a single <script> by web_html.js; order matters.
export const CLIENT_SCRIPT_PART = `  // ===== SYNC / TAKEOUT / EXPORT DIR SETTINGS =====
  function refreshSyncStatusLine() {
    const line = document.getElementById("syncStatusLine");
    if (!line) return;
    const live = document.getElementById("syncLiveAlert");
    const cloud = document.getElementById("syncCloudLine");
    const show = (live && live.style.display !== "none") || (cloud && cloud.style.display !== "none");
    line.style.display = show ? "block" : "none";
  }
  function updateLiveSyncUi(connected) {
    sseConnected = Boolean(connected);
    const pill = document.getElementById("btnSyncPill");
    const dot = document.getElementById("sseDot");
    const pillText = document.getElementById("sseStatusText");
    const dlgDot = document.getElementById("syncLiveDot");
    const dlgVal = document.getElementById("syncLiveStatusVal");
    if (pill) {
      pill.style.display = sseConnected ? "none" : "inline-flex";
      pill.classList.toggle("disconnected", !sseConnected);
    }
    if (dot) dot.classList.toggle("live", sseConnected);
    if (pillText) pillText.textContent = sseConnected ? "已连接" : "已断开 · 重连中";
    if (dlgDot) dlgDot.classList.toggle("live", sseConnected);
    if (dlgVal) dlgVal.textContent = sseConnected ? "已连接（本机实时生效）" : "本地实时同步连接中断，正在重连…";
    const liveAlert = document.getElementById("syncLiveAlert");
    if (liveAlert) liveAlert.style.display = sseConnected ? "none" : "inline";
    refreshSyncStatusLine();
    if (typeof window.__COOPERATION_OPS__?.onSseStateChanged === "function") {
      window.__COOPERATION_OPS__.onSseStateChanged(sseConnected);
    }
  }

  const MCP_AI_GUIDE_PROMPTS = [
    {
      id: "local_task",
      title: "1. 本地 Gemini「任务（Task）」模式接入提示词",
      text: "请帮我为本地 Gemini 桌面端配置 mac-mcp-server（stdio 模式）：\\n1. 仅在 Gemini 的「任务（Task）」模式下调用本地 MCP 工具（对话模式不会触发）；\\n2. 将 MAC_MCP_ALLOWED_DIRS 限制在我的开发工作区目录；\\n3. 帮我生成对应的 MCP JSON 配置并验证连接状态。",
    },
    {
      id: "remote_https",
      title: "2. 远程网络 / 公网 HTTPS 域名（OAuth）配置提示词",
      text: "我需要在网页版 gemini.google.com 或远程网络中使用本机 Mac MCP Server，请按双端口隔离架构帮我配置：\\n1. 先帮我配置并启动公网 HTTPS 域名隧道（ngrok 固定域名 / Cloudflare Tunnel / Tailscale Funnel），将公网 HTTPS 流量转发到 127.0.0.1:3847；\\n2. 确认本机协作面板（127.0.0.1:3848）物理隔离绝不暴露公网；\\n3. 指导我在连接器中填写 https://<我的公网域名>/mcp 并完成 OAuth 授权。",
    },
    {
      id: "security_pin",
      title: "3. 工作区白名单与首次写操作 PIN 门禁检查提示词",
      text: "请调用 mac_mcp_doctor 检查当前 Mac MCP Server 的工作区允许目录（MAC_MCP_ALLOWED_DIRS）、工具权限档位（MAC_MCP_TOOL_PROFILE）以及首次写操作 6 位本地 PIN 门禁状态，确保安全边界已生效。",
    },
  ];

  let mcpFeatureEnabled = false;

  function applyMcpFeatureUi(enabled) {
    mcpFeatureEnabled = Boolean(enabled);
    const mcpTabBtn = document.querySelector('.tab-btn[data-tab="mcp"]');
    if (mcpTabBtn) {
      mcpTabBtn.style.display = mcpFeatureEnabled ? "" : "none";
    }
    const chk = document.getElementById("chkMcpFeatureEnabled");
    if (chk) chk.checked = mcpFeatureEnabled;
    const badge = document.getElementById("mcpFeatureStateBadge");
    if (badge) {
      badge.textContent = mcpFeatureEnabled ? "已开启" : "已关闭";
      badge.style.color = mcpFeatureEnabled ? "var(--ok)" : "";
    }
    if (!mcpFeatureEnabled && document.getElementById("view-mcp")?.classList.contains("active")) {
      document.querySelector('.tab-btn[data-tab="quota"]')?.click();
    }
  }

  async function syncMcpFeatureSetting() {
    try {
      const settings = await api("/api/cooperation/settings");
      applyMcpFeatureUi(Boolean(settings?.mcp_enabled));
    } catch {}
  }

  async function saveMcpFeatureEnabled(enabled) {
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ mcp_enabled: Boolean(enabled) }),
      });
      const nextOn = Boolean(res?.settings?.mcp_enabled);
      applyMcpFeatureUi(nextOn);
      toast(nextOn ? "✓ 已开启 Mac MCP 扩展能力，顶部导航已显示「MCP」标签页" : "✓ 已关闭 Mac MCP 扩展能力，MCP 入口已隐藏");
    } catch (err) {
      applyMcpFeatureUi(mcpFeatureEnabled);
      toast("保存 MCP 开关失败：" + (err?.message || err));
    }
  }

  let newsFeatureEnabled = true;
  let newsExtraSourcesEnabled = false;

  function applyNewsFeatureUi(enabled) {
    newsFeatureEnabled = enabled !== false;
    window.__NEWS_ENABLED__ = newsFeatureEnabled;
    window.__COOPERATION_NEWS__?.setNewsEnabled?.(newsFeatureEnabled);
    const newsTabBtn = document.querySelector('.tab-btn[data-tab="news"]');
    if (newsTabBtn) newsTabBtn.style.display = newsFeatureEnabled ? "" : "none";
    const chk = document.getElementById("chkNewsEnabled");
    if (chk) chk.checked = newsFeatureEnabled;
    const parentRow = document.getElementById("rowNewsEnabled");
    const extraRow = document.getElementById("rowNewsExtraSources");
    if (extraRow) extraRow.style.display = newsFeatureEnabled ? "" : "none";
    if (parentRow) parentRow.classList.toggle("has-visible-sub", newsFeatureEnabled);
    if (!newsFeatureEnabled && document.getElementById("view-news")?.classList.contains("active")) {
      document.querySelector('.tab-btn[data-tab="quota"]')?.click();
    }
  }

  function applyNewsExtraSourcesUi(enabled) {
    newsExtraSourcesEnabled = Boolean(enabled);
    window.__NEWS_EXTRA_SOURCES_ENABLED__ = newsExtraSourcesEnabled;
    window.__COOPERATION_NEWS__?.setExtraSourcesEnabled?.(newsExtraSourcesEnabled);
    const chk = document.getElementById("chkNewsExtraSources");
    if (chk) chk.checked = newsExtraSourcesEnabled;
  }

  let queueFeatureEnabled = true;

  function applyQueueFeatureUi(enabled) {
    queueFeatureEnabled = enabled !== false;
    window.__QUEUE_ENABLED__ = queueFeatureEnabled;
    const queueTabBtn = document.querySelector('.tab-btn[data-tab="queue"]');
    if (queueTabBtn) queueTabBtn.style.display = queueFeatureEnabled ? "" : "none";
    const chk = document.getElementById("chkQueueEnabled");
    if (chk) chk.checked = queueFeatureEnabled;
    if (!queueFeatureEnabled && document.getElementById("view-queue")?.classList.contains("active")) {
      document.querySelector('.tab-btn[data-tab="quota"]')?.click();
    }
  }

  let hostsFeatureEnabled = true;

  function applyHostsFeatureUi(enabled) {
    hostsFeatureEnabled = enabled !== false;
    window.__HOSTS_ENABLED__ = hostsFeatureEnabled;
    const hostsTabBtn = document.querySelector('.tab-btn[data-tab="hosts"]');
    if (hostsTabBtn) hostsTabBtn.style.display = hostsFeatureEnabled ? "" : "none";
    const chk = document.getElementById("chkHostsEnabled");
    if (chk) chk.checked = hostsFeatureEnabled;
    if (!hostsFeatureEnabled) {
      window.__COOPERATION_HOSTS__?.deactivate?.();
      if (document.getElementById("view-hosts")?.classList.contains("active")) {
        document.querySelector('.tab-btn[data-tab="quota"]')?.click();
      }
    }
  }

  // Settings left-sidebar category tab switching (supports legacy "alerts" deep-link -> "notify" + scroll to alerts section)
  function selectSettingsTab(rawTarget) {
    const dlg = document.getElementById("syncDialog");
    if (!dlg) return;
    const isLegacyAlerts = rawTarget === "alerts";
    const target = isLegacyAlerts ? "notify" : rawTarget;
    dlg.querySelectorAll(".settings-nav-item[data-settings-tab]").forEach((b) => {
      const on = b.dataset.settingsTab === target;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    dlg.querySelectorAll(".settings-pane[data-settings-pane]").forEach((pane) => {
      pane.classList.toggle("active", pane.dataset.settingsPane === target);
    });
    const scroller = dlg.querySelector(".settings-pane-scroll");
    if (target === "about" && availableUpdateState?.kind === "hot") {
      markHotNotesSeen(availableUpdateState.build);
      updateAvailableIndicators(null);
    }
    if (target === "features") {
      loadUnifiedQuotaSettingsUi().catch(() => {});
    }
    if (isLegacyAlerts) {
      const sec = document.getElementById("settingsQuotaAlertsSection");
      if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (scroller) {
      scroller.scrollTop = 0;
    }
  }
  window.__gcSelectSettingsTab = selectSettingsTab;

  (function bindSettingsSidebarNav() {
    const dlg = document.getElementById("syncDialog");
    if (!dlg) return;
    dlg.querySelectorAll(".settings-nav-item[data-settings-tab]").forEach((btn) => {
      btn.addEventListener("click", () => selectSettingsTab(btn.dataset.settingsTab));
    });
  })();

  // Low-quota alert config lives inside Settings (通知与提醒 -> 用量告警).
  function applyQuotaAlertSettingsUi(notifyCfg) {
    const cfg = notifyCfg || latestQuotaData?.quota_config?.notify || {};
    const el = document.getElementById("quotaAlertSettingsStatus");
    if (!el) return;
    if (cfg.enabled === false) {
      el.textContent = "已关闭";
      return;
    }
    const basePct = Number.isFinite(Number(cfg.threshold_pct)) ? Number(cfg.threshold_pct) : 20;
    const poolMap = (cfg.pool_thresholds_pct && typeof cfg.pool_thresholds_pct === "object") ? cfg.pool_thresholds_pct : {};
    const extModels = window.__GC_PROVIDERS_STATE__?.getAlertModels?.() || [];
    const pctIds = ["agy_gemini_weekly", "agy_claude_5h", "gemini_app"]
      .concat(extModels.filter((m) => m.mode === "pct").map((m) => m.id));
    const vals = pctIds.map((id) => (Number.isFinite(Number(poolMap[id])) ? Number(poolMap[id]) : basePct));
    const allSame = vals.length > 0 && vals.every((v) => v === vals[0]);
    const pctText = allSame ? (vals[0] + "%") : (vals.slice(0, 4).join("% / ") + (vals.length > 4 ? "%…" : "%"));
    const pools = Array.isArray(cfg.selected_pools) ? cfg.selected_pools : [];
    el.textContent = "已开启 · " + (pools.length ? ("已选 " + pools.length + " 个模型") : "全部模型")
      + " · " + pctText;
  }

  // Queue automation toggles: write-handoff & silent verify gate default ON.
  const QUEUE_AUTO_TOGGLES = [
    ["chkAutoVerifyGate", "auto_verify_gate", "答完自动跑测试校验", true],
    ["chkAutoWriteHandoff", "auto_write_handoff", "自动写交接进度", true],
  ];
  function applyQueueAutomationSettingsUi(settings) {
    if (!settings) return;
    for (const [id, key, , defaultOn] of QUEUE_AUTO_TOGGLES) {
      const chk = document.getElementById(id);
      if (chk) chk.checked = defaultOn ? settings[key] !== false : settings[key] === true;
    }
    window.__QUEUE_AUTOMATION_SETTINGS__ = {
      auto_enabled: settings.queue_automation_enabled !== false,
      auto_write_handoff: settings.auto_write_handoff !== false,
      auto_verify_gate: settings.auto_verify_gate !== false,
      verify_max_retries: Number(settings.verify_max_retries ?? 3),
    };
    const master = document.getElementById("chkQueueAutoMaster");
    if (master) master.checked = settings.queue_automation_enabled !== false;
    document.querySelectorAll("[data-verify-retries]").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.verifyRetries) === Number(settings.verify_max_retries ?? 3));
    });
    if (state?.settings) {
      state.settings.queue_automation_enabled = settings.queue_automation_enabled !== false;
      state.settings.verify_max_retries = Number(settings.verify_max_retries ?? 3);
    }
  }
  document.getElementById("chkQueueAutoMaster")?.addEventListener("change", async (e) => {
    const on = Boolean(e.target.checked);
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ queue_automation_enabled: on }),
      });
      applyQueueAutomationSettingsUi(res?.settings);
      toast(on ? "✓ 已开启队列自动化" : "已关闭队列自动化（手动按钮仍可用）");
      window.__COOPERATION_HUD__?.onQueueAutomationSettingsChanged?.();
    } catch (err) {
      e.target.checked = !on;
      toast("保存自动化总开关失败：" + (err?.message || err));
    }
  });
  document.querySelectorAll("[data-verify-retries]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const value = Number(btn.dataset.verifyRetries);
      try {
        const res = await api("/api/cooperation/settings", {
          method: "POST",
          body: JSON.stringify({ verify_max_retries: value }),
        });
        applyQueueAutomationSettingsUi(res?.settings);
        toast("✓ 自动修复次数上限已设为 " + value);
      } catch (err) {
        toast("保存自修上限失败：" + (err?.message || err));
      }
    });
  });
  for (const [id, key, label] of QUEUE_AUTO_TOGGLES) {
    document.getElementById(id)?.addEventListener("change", async (e) => {
      const on = Boolean(e.target.checked);
      try {
        const res = await api("/api/cooperation/settings", {
          method: "POST",
          body: JSON.stringify({ [key]: on }),
        });
        applyQueueAutomationSettingsUi(res?.settings);
        toast(on ? ("✓ 已开启" + label) : ("已关闭" + label + "（手动按钮仍可用）"));
        window.__COOPERATION_HUD__?.onQueueAutomationSettingsChanged?.();
      } catch (err) {
        e.target.checked = !on;
        toast("保存" + label + "开关失败：" + (err?.message || err));
      }
    });
  }

  document.getElementById("chkQueueEnabled")?.addEventListener("change", async (e) => {
    const on = Boolean(e.target.checked);
    applyQueueFeatureUi(on);
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ queue_enabled: on }),
      });
      applyQueueFeatureUi(res?.settings?.queue_enabled !== false);
      toast(on ? "✓ 已开启任务队列标签" : "✓ 已关闭任务队列，标签已隐藏");
    } catch (err) {
      applyQueueFeatureUi(!on);
      toast("保存队列开关失败：" + (err?.message || err));
    }
  });

  function applyAutoDiscoverySettingsUi(settings) {
    if (!settings || typeof settings !== "object") return;
    const on = Boolean(settings.enabled);
    const chk = document.getElementById("chkAutoDiscoverAccounts");
    if (chk) chk.checked = on;
    const chkOnb = document.getElementById("chkOnbAutoDiscoverAccounts");
    if (chkOnb) chkOnb.checked = on;
    const resetBtn = document.getElementById("btnResetIgnoredAccounts");
    if (resetBtn) {
      const cnt = Array.isArray(settings.ignoredFingerprints) ? settings.ignoredFingerprints.length : 0;
      resetBtn.style.display = cnt > 0 ? "" : "none";
      resetBtn.textContent = "恢复已忽略 (" + cnt + ")";
    }
  }
  window.__gcSyncDiscoverySettingsUi = applyAutoDiscoverySettingsUi;

  async function saveAutoDiscoverySetting(on, { silent = false } = {}) {
    const chk = document.getElementById("chkAutoDiscoverAccounts");
    const chkOnb = document.getElementById("chkOnbAutoDiscoverAccounts");
    if (chk) chk.checked = on;
    if (chkOnb) chkOnb.checked = on;
    try {
      const res = await api("/api/cooperation/providers/discovery-settings", {
        method: "POST",
        body: JSON.stringify({ enabled: on }),
      });
      if (res?.settings) applyAutoDiscoverySettingsUi(res.settings);
      if (typeof window.__gcApplyDiscoveryPayload === "function" && res?.discovery) {
        window.__gcApplyDiscoveryPayload(res.discovery, res.settings);
      }
      if (!silent) toast(on ? "✓ 已开启自动发现本机已登录账号" : "已关闭自动发现（手动添加仍可用）");
    } catch (err) {
      if (chk) chk.checked = !on;
      if (chkOnb) chkOnb.checked = !on;
      if (!silent) toast("保存自动发现开关失败：" + (err?.message || err));
    }
  }

  document.getElementById("chkAutoDiscoverAccounts")?.addEventListener("change", (e) => {
    saveAutoDiscoverySetting(Boolean(e.target.checked));
  });
  document.getElementById("chkOnbAutoDiscoverAccounts")?.addEventListener("change", (e) => {
    saveAutoDiscoverySetting(Boolean(e.target.checked));
  });

  document.getElementById("btnResetIgnoredAccounts")?.addEventListener("click", async () => {
    try {
      const res = await api("/api/cooperation/providers/discovery-settings", {
        method: "POST",
        body: JSON.stringify({ resetIgnored: true }),
      });
      if (res?.settings) applyAutoDiscoverySettingsUi(res.settings);
      document.querySelector('.tab-btn[data-tab="quota"]')?.click();
      if (typeof window.__gcApplyDiscoveryPayload === "function" && res?.discovery) {
        window.__gcApplyDiscoveryPayload(res.discovery, res.settings, { openDrawer: true });
      } else if (typeof window.__gcOpenManageModelsDrawer === "function") {
        window.__gcOpenManageModelsDrawer({ scrollToDiscovery: true });
      }
      toast("✓ 已恢复被忽略的候选账号");
    } catch (err) {
      toast("恢复失败：" + (err?.message || err));
    }
  });

  // B2 Unified Settings Surfaces: Read-only Pay-as-you-go Balances + Unofficial Channel Switches
  async function loadUnifiedQuotaSettingsUi() {
    const balEl = document.getElementById("settingsUnifiedBalancesList");
    const chEl = document.getElementById("settingsUnofficialChannelsList");
    if (!balEl && !chEl) return;
    try {
      const data = await api("/api/cooperation/quota/unified");
      const records = Array.isArray(data?.records) ? data.records : [];
      if (balEl) {
        const balanceRows = [];
        for (const rec of records) {
          const balWin = (rec.windows || []).find((w) => w.kind === "balance");
          const credWin = (rec.windows || []).find((w) => w.kind === "credits_pool");
          if (balWin && balWin.remaining !== null && balWin.remaining !== undefined) {
            const sym = balWin.unit === "cny" ? "¥" : (balWin.unit === "usd" ? "$" : "");
            const suffix = sym ? "" : (" " + String(balWin.unit || "").toUpperCase());
            balanceRows.push(
              '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">' +
                '<span><b>' + esc(rec.providerId) + '</b> <span class="card-meta">' + esc(rec.accountLabel || "") + ' · ' + esc(rec.sourceLabel || "") + '</span></span>' +
                '<strong>' + esc(sym + balWin.remaining + suffix) + '</strong>' +
              '</div>'
            );
          } else if (credWin && credWin.remaining !== null && credWin.remaining !== undefined) {
            const txt = credWin.total ? (credWin.remaining + " / " + credWin.total + " 积分") : (credWin.remaining + " 积分");
            balanceRows.push(
              '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">' +
                '<span><b>' + esc(rec.providerId) + '</b> <span class="card-meta">' + esc(rec.accountLabel || "") + ' · ' + esc(rec.sourceLabel || "") + '</span></span>' +
                '<strong>' + esc(txt) + '</strong>' +
              '</div>'
            );
          } else if (rec.status === "unavailable") {
            balanceRows.push(
              '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 0;border-bottom:1px solid var(--border);">' +
                '<span><b>' + esc(rec.providerId) + '</b> <span class="card-meta">查不到</span></span>' +
                '<span class="card-meta">这家查不到额度，cooperation 不显示猜测数字。</span>' +
              '</div>'
            );
          }
        }
        balEl.innerHTML = balanceRows.length
          ? balanceRows.join("")
          : '<div class="card-meta">暂无按量余额记录（请在额度页添加并刷新对应账号）</div>';
      }
      if (chEl) {
        const items = Array.isArray(data?.channelSwitches?.items) ? data.channelSwitches.items : [];
        chEl.innerHTML = items.map((item) =>
          '<div style="display:flex;align-items:center;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--border);">' +
            '<span><b>' + esc(item.name) + '</b> <span class="tag-quiet">' + esc(item.sourceLabel || "非官方通道") + '</span></span>' +
            '<label class="hig-switch" aria-label="' + esc(item.name) + '">' +
              '<input type="checkbox" data-unofficial-channel="' + esc(item.providerId) + '"' + (item.enabled ? " checked" : "") + ' />' +
              '<span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>' +
            '</label>' +
          '</div>'
        ).join("");
        chEl.querySelectorAll("[data-unofficial-channel]").forEach((inp) => {
          inp.addEventListener("change", async () => {
            const pid = inp.dataset.unofficialChannel;
            const nextOn = Boolean(inp.checked);
            try {
              await api("/api/cooperation/quota/channel-switches", {
                method: "POST",
                body: JSON.stringify({ providerId: pid, enabled: nextOn }),
              });
              toast(nextOn ? ("✓ 已开启 " + pid + " 非官方通道") : ("已关闭 " + pid + " 非官方通道"));
              if (typeof window.__gcRefreshProvidersPanel === "function") window.__gcRefreshProvidersPanel();
              loadUnifiedQuotaSettingsUi().catch(() => {});
            } catch (err) {
              inp.checked = !nextOn;
              toast("切换非官方通道失败：" + (err?.message || err));
            }
          });
        });
      }
    } catch {
      if (balEl) balEl.textContent = "暂时无法读取统一余额记录";
    }
  }
  window.__gcRefreshUnifiedQuotaSettings = loadUnifiedQuotaSettingsUi;
  window.__gcOpenUnofficialChannelSettings = () => {
    const dlg = document.getElementById("syncDialog");
    if (dlg && !dlg.open) dlg.showModal();
    selectSettingsTab("features");
    loadUnifiedQuotaSettingsUi().then(() => {
      document.getElementById("settingsUnofficialChannelsSection")?.scrollIntoView({ behavior: "smooth", block: "center" });
    }).catch(() => {});
  };

  document.getElementById("chkNewsEnabled")?.addEventListener("change", async (e) => {
    const on = Boolean(e.target.checked);
    applyNewsFeatureUi(on);
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ news_enabled: on }),
      });
      applyNewsFeatureUi(res?.settings?.news_enabled !== false);
      toast(on ? "✓ 已开启资讯热点（首次打开「热点」标签时加载）" : "✓ 已关闭资讯热点，标签已隐藏并停止抓取");
    } catch (err) {
      applyNewsFeatureUi(!on);
      toast("保存资讯开关失败：" + (err?.message || err));
    }
  });

  document.getElementById("chkNewsExtraSources")?.addEventListener("change", async (e) => {
    const on = Boolean(e.target.checked);
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ news_extra_sources_enabled: on }),
      });
      applyNewsExtraSourcesUi(Boolean(res?.settings?.news_extra_sources_enabled));
      toast(on ? "✓ 已开启 GitHub 与开发者论坛标签" : "✓ 已关闭 GitHub 与开发者论坛（仅看今日精华与大厂动态）");
    } catch (err) {
      applyNewsExtraSourcesUi(!on);
      toast("保存扩展信源开关失败：" + (err?.message || err));
    }
  });

  document.getElementById("chkHostsEnabled")?.addEventListener("change", async (e) => {
    const on = Boolean(e.target.checked);
    applyHostsFeatureUi(on);
    try {
      const res = await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ hosts_enabled: on }),
      });
      applyHostsFeatureUi(res?.settings?.hosts_enabled !== false);
      toast(on ? "✓ 已开启远程服务器监控（在「更多 → 服务器」查看）" : "✓ 已关闭远程服务器监控，标签已隐藏");
    } catch (err) {
      applyHostsFeatureUi(!on);
      toast("保存服务器开关失败：" + (err?.message || err));
    }
  });

  function renderMcpGuidePrompts() {
    const listEl = document.getElementById("mcpGuidePromptsList");
    if (!listEl) return;
    listEl.innerHTML = MCP_AI_GUIDE_PROMPTS.map((item, idx) =>
      '<div class="mcp-guide-prompt-card">' +
        '<div class="mcp-guide-prompt-head">' +
          '<span class="mcp-guide-prompt-title">' + esc(item.title) + '</span>' +
          '<div style="display:flex;align-items:center;gap:5px;">' +
            '<button type="button" class="btn xs" data-mcp-copy-prompt="' + idx + '">复制提示词</button>' +
            '<button type="button" class="btn xs primary" data-mcp-queue-prompt="' + idx + '">填入队列</button>' +
          '</div>' +
        '</div>' +
        '<pre class="mcp-guide-prompt-text">' + esc(item.text) + '</pre>' +
      '</div>'
    ).join("");

    listEl.querySelectorAll("[data-mcp-copy-prompt]").forEach((btn) => {
      btn.onclick = async () => {
        const item = MCP_AI_GUIDE_PROMPTS[Number(btn.dataset.mcpCopyPrompt)];
        if (!item) return;
        await copyText(item.text);
        toast("已复制 AI 配置提示词");
      };
    });

    listEl.querySelectorAll("[data-mcp-queue-prompt]").forEach((btn) => {
      btn.onclick = () => {
        const item = MCP_AI_GUIDE_PROMPTS[Number(btn.dataset.mcpQueuePrompt)];
        if (!item) return;
        document.getElementById("mcpEnableGuideDialog")?.close();
        document.getElementById("syncDialog")?.close();
        const queueTabBtn = document.querySelector('.tab-btn[data-tab="queue"]');
        if (queueTabBtn) queueTabBtn.click();
        const input = document.getElementById("queueInput");
        if (input) {
          input.value = item.text;
          input.focus();
        }
        toast("已填入发送框，可直接发送给 AI");
      };
    });
  }

  function openMcpEnableGuideModal({ confirmMode = true } = {}) {
    const dlg = document.getElementById("mcpEnableGuideDialog");
    if (!dlg) return;
    renderMcpGuidePrompts();
    const titleEl = document.getElementById("mcpGuideDialogTitle");
    if (titleEl) {
      titleEl.textContent = confirmMode ? "开启 Mac MCP 扩展能力 · 使用须知" : "Mac MCP 接入说明与 AI 配置提示词";
    }
    const cancelBtn = document.getElementById("btnCancelMcpEnable");
    const confirmBtn = document.getElementById("btnConfirmMcpEnable");
    if (cancelBtn) cancelBtn.style.display = confirmMode ? "" : "none";
    if (confirmBtn) {
      confirmBtn.textContent = confirmMode ? "确认开启 MCP 能力" : (mcpFeatureEnabled ? "完成" : "开启 MCP 能力");
      confirmBtn.dataset.mode = confirmMode ? "confirm" : (mcpFeatureEnabled ? "close" : "confirm");
    }
    dlg.showModal();
  }
  window.__gcOpenMcpGuideModal = openMcpEnableGuideModal;

  const chkMcpFeature = document.getElementById("chkMcpFeatureEnabled");
  if (chkMcpFeature) {
    chkMcpFeature.addEventListener("change", () => {
      const wantEnable = Boolean(chkMcpFeature.checked);
      if (wantEnable) {
        // Revert visual toggle until user confirms in the reminder dialog
        chkMcpFeature.checked = false;
        openMcpEnableGuideModal({ confirmMode: true });
      } else {
        saveMcpFeatureEnabled(false);
      }
    });
  }

  // Tool scenario groups are chosen autonomously by the model via
  // switch_tool_profile; HUD displays all tools + group overview read-only.

  document.getElementById("btnOpenMcpGuide")?.addEventListener("click", () => {
    openMcpEnableGuideModal({ confirmMode: false });
  });

  document.getElementById("btnCloseMcpGuideTop")?.addEventListener("click", () => {
    document.getElementById("mcpEnableGuideDialog")?.close();
    applyMcpFeatureUi(mcpFeatureEnabled);
  });

  document.getElementById("btnCancelMcpEnable")?.addEventListener("click", () => {
    document.getElementById("mcpEnableGuideDialog")?.close();
    applyMcpFeatureUi(mcpFeatureEnabled);
  });

  document.getElementById("btnConfirmMcpEnable")?.addEventListener("click", async (e) => {
    const mode = e.currentTarget?.dataset?.mode || "confirm";
    document.getElementById("mcpEnableGuideDialog")?.close();
    if (mode === "confirm") {
      await saveMcpFeatureEnabled(true);
    }
  });

  // ===== UPDATES CHECK & 3-STEP ONBOARDING WIZARD =====
  let onbCurrentStep = 1;
  let lastUpdateDownloadUrl = "";
  let onbAutoPromptChecked = false;
  const nativePermWaiters = new Map();
  const nativeUpdateWaiters = new Map();

  function renderPermBadge(el, state, label) {
    if (!el) return;
    el.className = "onb-perm-badge " + (state === "ok" ? "ok" : (state === "danger" ? "danger" : "warn"));
    const dotCls = state === "ok" ? "ok" : (state === "danger" ? "danger" : "warn");
    el.innerHTML = '<span class="ink-dot ' + dotCls + '"></span><span>' + esc(label) + '</span>';
  }

  let lastKnownAxPermission = null;
  let lastNativePermPayload = null;
  const onbReadiness = {
    isNativeApp: null,
    accessibility: false,
    notifications: false,
    quotaReady: false,
  };
  let axPermissionWatchTimer = null;
  let axPermissionWatchAttempts = 0;

  function isOnboardingAllConfigured() {
    if (onbReadiness.isNativeApp === true) {
      return Boolean(onbReadiness.accessibility && onbReadiness.notifications && onbReadiness.quotaReady);
    }
    if (onbReadiness.isNativeApp === false) {
      return Boolean(state?.settings?.onboarding_completed && onbReadiness.quotaReady);
    }
    return false;
  }

  function updateOnboardingSkipButton() {
    const allReady = isOnboardingAllConfigured();
    const skipBtn = document.getElementById("btnOnbSkipTop");
    const closeBtn = document.getElementById("btnOnbCloseTop");
    const dlg = document.getElementById("onboardingDialog");
    if (skipBtn) skipBtn.style.display = allReady ? "none" : "";
    if (closeBtn) closeBtn.style.display = allReady ? "" : "none";
    if (dlg) dlg.dataset.allConfigured = allReady ? "1" : "0";
  }

  function evaluateOnbQuotaReady(data) {
    if (!data || typeof data !== "object") return false;
    const channels = Array.isArray(data.health_channels) ? data.health_channels : [];
    const ext = channels.find((c) => c.channel === "gemini_app");
    const extOk = Boolean(ext && !ext.stale && ext.last_synced_at);
    const gApp = data.gemini_app;
    const channelBOk = Boolean(
      gApp && gApp.available && (gApp.official_synced || gApp.current_remaining_pct !== undefined && gApp.current_remaining_pct !== null),
    );
    return extOk || channelBOk;
  }

  function stopAxPermissionWatch() {
    if (axPermissionWatchTimer) {
      clearInterval(axPermissionWatchTimer);
      axPermissionWatchTimer = null;
    }
    axPermissionWatchAttempts = 0;
  }

  function startAxPermissionWatch() {
    if (!window.webkit?.messageHandlers?.getPermissionsStatus) return;
    stopAxPermissionWatch();
    axPermissionWatchAttempts = 60; // ~90s at 1.5s interval
    axPermissionWatchTimer = setInterval(() => {
      axPermissionWatchAttempts -= 1;
      if (axPermissionWatchAttempts <= 0) {
        stopAxPermissionWatch();
        return;
      }
      requestNativePermissionsRefresh();
    }, 1500);
  }
  window.__startAxPermissionWatch = startAxPermissionWatch;

  function applyPermissionsStatus(payload) {
    if (!payload || typeof payload !== "object") return;
    lastNativePermPayload = payload;
    const isNative = Boolean(payload.isNativeApp);
    onbReadiness.isNativeApp = isNative;
    onbReadiness.accessibility = Boolean(payload.accessibility);
    const nsInit = String(payload.notifications || "");
    onbReadiness.notifications = nsInit === "authorized" || nsInit === "provisional";
    if (payload.appVersion) {
      const verBadge = document.getElementById("appVersionBadge");
      const shellVer = String(payload.appVersion).replace(/^v/, "");
      if (verBadge) {
        verBadge.textContent = "当前 v" + shellVer;
        verBadge.title = "当前版本 v" + shellVer;
      }
    }
    const axBadge = document.getElementById("onbAxBadge");
    if (!isNative) {
      renderPermBadge(axBadge, "warn", "浏览器模式");
    } else if (payload.accessibility) {
      renderPermBadge(axBadge, "ok", "已授权");
    } else {
      renderPermBadge(axBadge, "warn", "未授权");
    }
    const settingsAxBadge = document.getElementById("settingsNativeAxBadge");
    if (settingsAxBadge) {
      if (!isNative) {
        settingsAxBadge.textContent = "浏览器模式";
        settingsAxBadge.style.color = "var(--muted)";
      } else if (typeof payload.accessibility === "boolean") {
        settingsAxBadge.textContent = payload.accessibility ? "已授权" : "未授权";
        settingsAxBadge.style.color = payload.accessibility ? "var(--ok)" : "var(--warn, #b56700)";
      }
    }
    const axBtn = document.getElementById("btnOnbOpenAx");
    if (axBtn) axBtn.textContent = payload.accessibility ? "打开辅助功能设置" : "去系统设置开启辅助功能";

    // Sync top Accessibility warning banner immediately whenever native permissions update
    if (isNative && typeof payload.accessibility === "boolean") {
      const prevAx = lastKnownAxPermission;
      lastKnownAxPermission = payload.accessibility;
      const axBanner = document.getElementById("axWarningBanner");
      if (axBanner) {
        axBanner.style.display = payload.accessibility ? "none" : "flex";
      }
      if (typeof currentGeminiSession === "object" && currentGeminiSession) {
        currentGeminiSession.trusted = payload.accessibility;
      }
      if (payload.accessibility) {
        stopAxPermissionWatch();
        if (prevAx === false) {
          toast("✓ 辅助功能权限已生效");
          if (typeof getDispatchBusyState === "function") {
            getDispatchBusyState({ includeSidebar: true }).catch(() => {});
          }
        }
      }
    }

    const notifBadge = document.getElementById("onbNotifBadge");
    const ns = String(payload.notifications || "");
    if (!isNative) {
      renderPermBadge(notifBadge, "warn", "浏览器模式");
    } else if (ns === "authorized" || ns === "provisional") {
      renderPermBadge(notifBadge, "ok", ns === "provisional" ? "临时授权" : "已授权");
    } else if (ns === "denied") {
      renderPermBadge(notifBadge, "danger", "已在系统关闭");
    } else {
      renderPermBadge(notifBadge, "warn", "待授权");
    }
    updateOnboardingSkipButton();
  }

  window.__onNativePermissionsStatus = (reqId, payload) => {
    applyPermissionsStatus(payload || {});
    if (reqId && nativePermWaiters.has(reqId)) {
      const fn = nativePermWaiters.get(reqId);
      nativePermWaiters.delete(reqId);
      fn(payload || {});
    }
  };

  async function requestNativePermissionsRefresh({ triggerBtn = null, feedbackScope = "" } = {}) {
    const origText = triggerBtn ? triggerBtn.textContent : "";
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "检测中…";
    }
    const finishFeedback = (res) => {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origText || "重新检测";
      }
      if (!feedbackScope) return;
      if (res?.isNativeApp === false) {
        toast("当前在浏览器中运行，请在原生 App 浮窗中检测权限");
        return;
      }
      if (feedbackScope === "ax") {
        toast(res?.accessibility ? "✓ 检测完成：辅助功能已授权" : "✓ 检测完成：辅助功能尚未开启（请在系统设置中勾选）");
      } else if (feedbackScope === "notif") {
        const st = String(res?.notifications || "notDetermined");
        if (st === "authorized" || st === "provisional") {
          toast("✓ 检测完成：系统通知已授权");
        } else if (st === "denied") {
          toast("✓ 检测完成：系统通知未开启（未开启时将自动使用原生 App 图标浮窗提醒）");
        } else {
          toast("✓ 检测完成：系统通知待授权");
        }
      }
    };
    const handler = window.webkit?.messageHandlers?.getPermissionsStatus;
    if (!handler) {
      applyPermissionsStatus({ isNativeApp: false });
      finishFeedback({ isNativeApp: false });
      return { isNativeApp: false };
    }
    const reqId = "perm_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
    const res = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        nativePermWaiters.delete(reqId);
        resolve({ ok: false });
      }, 4000);
      nativePermWaiters.set(reqId, (p) => {
        clearTimeout(timer);
        resolve(p);
      });
      handler.postMessage({ reqId });
    });
    finishFeedback(res);
    return res;
  }

  let updateResultActionUrl = "";
  let updateResultPrimaryFn = null;
  let updateResultRetryFn = null;
  let lastUpdateCheckPayload = null;
  const nativeUpdateAlertWaiters = new Map();
  const nativeShellUpdateWaiters = new Map();
  window.__onNativeUpdateAlertResult = (reqId, payload) => {
    const fn = nativeUpdateAlertWaiters.get(reqId);
    if (fn) {
      nativeUpdateAlertWaiters.delete(reqId);
      fn(payload || {});
    }
  };
  window.__onNativeShellUpdateResult = (reqId, payload) => {
    const fn = nativeShellUpdateWaiters.get(reqId);
    if (fn) {
      nativeShellUpdateWaiters.delete(reqId);
      fn(payload || { ok: false, error: "无响应" });
    }
  };
  let availableUpdateState = null;
  let lastUnifiedUpdateCheckAt = 0;
  let unifiedUpdateInFlight = false;
  const HOME_UPDATE_DISMISS_KEY = "gc_dismissed_update_sig_v1";

  const HOT_NOTES_SEEN_KEY = "gc_hot_notes_seen_sig_v1";

  function getHotSig(hotRes) {
    if (!hotRes || typeof hotRes !== "object") return "";
    return String(hotRes.latest_build || hotRes.hot_build || hotRes.sha256 || "").trim();
  }

  function hasUnseenHotNotes(hotRes) {
    if (!hotRes || typeof hotRes !== "object") return false;
    if (hotRes.has_hot_update && !hotRes.needs_shell_upgrade) return true;
    const notes = String(hotRes.notes || "").trim();
    const sig = getHotSig(hotRes);
    if (!notes || !sig) return false;
    try {
      return localStorage.getItem(HOT_NOTES_SEEN_KEY) !== sig;
    } catch {
      return false;
    }
  }

  function markHotNotesSeen(sig) {
    const s = String(sig || "").trim();
    if (!s) return;
    try { localStorage.setItem(HOT_NOTES_SEEN_KEY, s); } catch {}
  }

  function getUpdateSig(avail) {
    if (!avail) return "";
    return [avail.kind || "", avail.version || "", avail.build || ""].join("@");
  }

  function updateAvailableIndicators(avail) {
    availableUpdateState = avail || null;
    const hasShell = Boolean(avail && avail.kind === "shell");
    const hasHot = Boolean(avail && avail.kind === "hot");
    const suppressDots = Boolean(hasShell && avail?.suppressDots);
    // Hot updates ONLY show indicator dots in two places:
    // (1) Home Settings entry (#gearUpdateDot) and (2) Settings -> Check Updates (#settingsUpdateDot).
    // When both hot update and shell update trigger simultaneously, suppress the redundant dots.
    const gearDot = document.getElementById("gearUpdateDot");
    const settingsDot = document.getElementById("settingsUpdateDot");
    const checkBtn = document.getElementById("btnCheckAppUpdates");
    const homeBanner = document.getElementById("homeUpdateBanner");
    const homeText = document.getElementById("homeUpdateBannerText");
    const homeBtn = document.getElementById("btnHomeApplyUpdate");

    if (gearDot) gearDot.style.display = (!suppressDots && (hasShell || hasHot)) ? "inline-block" : "none";
    if (settingsDot) settingsDot.style.display = (!suppressDots && (hasShell || hasHot)) ? "inline-block" : "none";

    if (checkBtn && !checkBtn.disabled) {
      const cleanVer = String(avail?.version || "").replace(/^v/, "");
      checkBtn.textContent = hasShell
        ? (cleanVer ? ("立即更新 v" + cleanVer) : "立即更新")
        : "检查更新";
      checkBtn.classList.toggle("primary", hasShell);
    }

    if (homeBanner) {
      let dismissed = false;
      if (hasShell) {
        try {
          dismissed = sessionStorage.getItem(HOME_UPDATE_DISMISS_KEY) === getUpdateSig(avail);
        } catch {}
      }
      const capsuleActive = Boolean(document.getElementById("updateRestartPill")?.classList.contains("visible"));
      if (hasShell && !dismissed && !capsuleActive) {
        const cleanVer = String(avail.version || "").replace(/^v/, "");
        if (homeText) {
          homeText.textContent = "发现新版本" + (cleanVer ? (" v" + cleanVer) : "") + "，点击即可原地更新";
        }
        if (homeBtn && !homeBtn.disabled) {
          homeBtn.textContent = "立即更新";
        }
        homeBanner.style.display = "flex";
      } else {
        homeBanner.style.display = "none";
      }
    }
  }

  function setUpdateButtonsBusy(busy, label) {
    const checkBtn = document.getElementById("btnCheckAppUpdates");
    const homeBtn = document.getElementById("btnHomeApplyUpdate");
    if (checkBtn) {
      checkBtn.disabled = busy;
      if (busy && label) checkBtn.textContent = label;
    }
    if (homeBtn) {
      homeBtn.disabled = busy;
      if (busy && label) homeBtn.textContent = label;
      else if (!busy) homeBtn.textContent = "立即更新";
    }
    if (!busy) {
      updateAvailableIndicators(availableUpdateState);
    }
  }

  let _updateRestartPillTimer = null;
  let _updateCapsuleAutoHideTimer = null;
  let _updateCapsuleRetryFn = null;

  function closeSettingsModalForUpdate() {
    const syncDlg = document.getElementById("syncDialog");
    if (syncDlg && syncDlg.open) {
      try { syncDlg.close(); } catch { syncDlg.removeAttribute("open"); }
    }
    const resDlg = document.getElementById("updateResultDialog");
    if (resDlg && resDlg.open) {
      try { resDlg.close(); } catch { resDlg.removeAttribute("open"); }
    }
    const homeBanner = document.getElementById("homeUpdateBanner");
    if (homeBanner) homeBanner.style.display = "none";
  }

  function clearUpdateCapsuleTimers() {
    if (_updateRestartPillTimer) {
      clearInterval(_updateRestartPillTimer);
      _updateRestartPillTimer = null;
    }
    if (_updateCapsuleAutoHideTimer) {
      clearTimeout(_updateCapsuleAutoHideTimer);
      _updateCapsuleAutoHideTimer = null;
    }
  }

  function showUpdateCapsule({
    stage = "downloading",
    text = "正在更新…",
    meta = "",
    percent = null,
    mode = "full",
    retryFn = null,
    closable = false,
    autoHideMs = 0,
  } = {}) {
    const pill = document.getElementById("updateRestartPill");
    const labelEl = document.getElementById("updateRestartPillText");
    const metaEl = document.getElementById("updateCapsuleMeta");
    const fillEl = document.getElementById("updateCapsuleFill");
    const retryBtn = document.getElementById("btnUpdateCapsuleRetry");
    const closeBtn = document.getElementById("btnUpdateCapsuleClose");
    if (!pill || !labelEl) return;

    clearUpdateCapsuleTimers();
    pill.setAttribute("data-stage", stage);
    pill.setAttribute("data-mode", mode);

    const stepMap = {
      downloading: { download: "active", install: "", restart: "", sep1: "", sep2: "" },
      verifying: { download: "done", install: "active", restart: "", sep1: "done", sep2: "" },
      installing: { download: "done", install: "active", restart: "", sep1: "done", sep2: "" },
      relaunching: { download: "done", install: "done", restart: "active", sep1: "done", sep2: "done" },
      error: { download: "error", install: "", restart: "", sep1: "", sep2: "" },
      info: { download: "done", install: "done", restart: "done", sep1: "done", sep2: "done" },
    };
    const st = stepMap[stage] || stepMap.downloading;
    pill.querySelectorAll(".uc-step").forEach((el) => {
      const k = el.getAttribute("data-uc-step");
      el.classList.remove("active", "done", "error");
      if (st[k]) el.classList.add(st[k]);
    });
    const seps = pill.querySelectorAll(".uc-sep");
    if (seps[0]) seps[0].classList.toggle("done", st.sep1 === "done");
    if (seps[1]) seps[1].classList.toggle("done", st.sep2 === "done");

    labelEl.textContent = String(text || "正在更新…");
    if (metaEl) {
      if (meta) {
        metaEl.textContent = String(meta);
        metaEl.style.display = "";
      } else {
        metaEl.textContent = "";
        metaEl.style.display = "none";
      }
    }
    if (fillEl) {
      if (stage === "downloading" && percent !== null && Number.isFinite(Number(percent))) {
        const clamped = Math.max(0, Math.min(100, Math.round(Number(percent))));
        fillEl.style.width = clamped + "%";
      } else if (stage === "downloading") {
        fillEl.style.width = "6%";
      }
    }
    _updateCapsuleRetryFn = typeof retryFn === "function" ? retryFn : null;
    if (retryBtn) retryBtn.style.display = _updateCapsuleRetryFn ? "" : "none";
    if (closeBtn) closeBtn.style.display = (closable || stage === "error") ? "" : "none";

    pill.classList.add("visible");
    pill.setAttribute("aria-hidden", "false");

    if (stage === "downloading" || stage === "verifying" || stage === "installing" || stage === "relaunching") {
      const homeBanner = document.getElementById("homeUpdateBanner");
      if (homeBanner) homeBanner.style.display = "none";
    }

    if (autoHideMs > 0) {
      _updateCapsuleAutoHideTimer = setTimeout(() => {
        hideUpdateStatusPill();
      }, autoHideMs);
    }
  }

  function showUpdateStatusPill(text, opts = {}) {
    showUpdateCapsule({ stage: opts.stage || "downloading", text, ...opts });
  }

  function hideUpdateStatusPill() {
    clearUpdateCapsuleTimers();
    _updateCapsuleRetryFn = null;
    const pill = document.getElementById("updateRestartPill");
    if (!pill) return;
    pill.classList.remove("visible");
    pill.setAttribute("aria-hidden", "true");
    updateAvailableIndicators(availableUpdateState);
  }

  document.getElementById("btnUpdateCapsuleRetry")?.addEventListener("click", () => {
    const fn = _updateCapsuleRetryFn;
    if (fn) fn();
  });
  document.getElementById("btnUpdateCapsuleClose")?.addEventListener("click", () => {
    hideUpdateStatusPill();
  });

  function showUpdateRestartCountdown({ seconds = 3, finalText = "正在重启…", prefix = "将在 ", suffix = " 秒后自动重启…", mode = "full" } = {}) {
    const pill = document.getElementById("updateRestartPill");
    const labelEl = document.getElementById("updateRestartPillText");
    if (!pill || !labelEl) return;
    closeSettingsModalForUpdate();
    let remain = Math.max(1, Math.round(Number(seconds) || 3));
    showUpdateCapsule({
      stage: "relaunching",
      text: prefix + remain + suffix,
      meta: "",
      percent: 100,
      mode,
    });
    _updateRestartPillTimer = setInterval(() => {
      remain -= 1;
      if (remain > 0) {
        labelEl.textContent = prefix + remain + suffix;
      } else {
        labelEl.textContent = finalText;
        clearInterval(_updateRestartPillTimer);
        _updateRestartPillTimer = null;
      }
    }, 1000);
  }

  function formatBytesMB(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return "";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function formatDownloadProgressMeta(recBytes, totBytes, speedText) {
    let sizeMeta = "";
    if (recBytes > 0 && totBytes > 0) {
      sizeMeta = (recBytes / (1024 * 1024)).toFixed(1) + " / " + (totBytes / (1024 * 1024)).toFixed(1) + " MB";
    } else if (recBytes > 0) {
      sizeMeta = formatBytesMB(recBytes);
    }
    return [sizeMeta, speedText].filter(Boolean).join(" · ");
  }

  window.__onNativeShellUpdateProgress = (payload) => {
    const msg = String(payload?.message || "").trim();
    const stage = String(payload?.stage || "");
    const mode = payload?.mode === "hot" ? "compact" : "full";
    const hasPct = payload?.percent !== undefined && payload?.percent !== null && Number.isFinite(Number(payload.percent));
    const pct = hasPct ? Math.max(0, Math.min(100, Math.round(Number(payload.percent)))) : null;
    const speedText = String(payload?.speed_text || "").trim();
    const recBytes = Number(payload?.received_bytes || 0);
    const totBytes = Number(payload?.total_bytes || 0);
    const metaStr = formatDownloadProgressMeta(recBytes, totBytes, speedText);

    if (stage === "relaunching") {
      const isHot = payload?.mode === "hot";
      showUpdateRestartCountdown({
        seconds: Number(payload?.countdown_seconds) || 3,
        finalText: isHot ? "正在刷新…" : "正在重启…",
        prefix: isHot ? "热更新已就绪 · " : "将在 ",
        suffix: isHot ? " 秒后自动刷新…" : " 秒后自动重启…",
        mode,
      });
    } else if (stage === "downloading") {
      showUpdateCapsule({
        stage: "downloading",
        text: pct !== null ? ("正在下载 " + pct + "%") : (msg || "正在下载…"),
        meta: metaStr,
        percent: pct,
        mode,
      });
    } else if (stage === "verifying" || stage === "installing") {
      showUpdateCapsule({
        stage: "installing",
        text: msg || "正在校验并原地安装…",
        meta: "",
        mode,
      });
    } else if (stage === "error") {
      showUpdateCapsule({
        stage: "error",
        text: msg || "更新失败，请重试",
        meta: "",
        closable: true,
        retryFn: availableUpdateState ? () => applyAvailableUpdate({ skipConfirm: true }) : null,
      });
    }
    if (!msg) return;
    const txt = document.getElementById("appUpdateStatusText");
    const banner = document.getElementById("appUpdateStatusBanner");
    if (banner && txt) {
      banner.style.display = "flex";
      txt.textContent = msg;
    }
    const stageLabel = stage === "downloading"
      ? (pct !== null ? ("下载中 " + pct + "%") : "下载中…")
      : stage === "verifying" || stage === "installing"
        ? "安装中…"
        : stage === "relaunching"
          ? "重启中…"
          : "";
    if (stageLabel) {
      const checkBtn = document.getElementById("btnCheckAppUpdates");
      const homeBtn = document.getElementById("btnHomeApplyUpdate");
      if (checkBtn && checkBtn.disabled) checkBtn.textContent = stageLabel;
      if (homeBtn && homeBtn.disabled) homeBtn.textContent = stageLabel;
    }
  };

  async function runShellAppUpdate({ version = "", downloadUrl = "", sizeBytes = 0 } = {}) {
    // Always exit Settings modal immediately so the top-center 3-stage capsule is the sole focal element on Home.
    closeSettingsModalForUpdate();
    const handler = window.webkit?.messageHandlers?.installAppUpdate;
    if (!handler) {
      const fallbackUrl = String(downloadUrl || lastUpdateDownloadUrl || "").trim();
      if (fallbackUrl) window.open(fallbackUrl, "_blank", "noopener");
      return;
    }
    setUpdateButtonsBusy(true, "下载中…");
    showUpdateCapsule({ stage: "downloading", text: "正在连接下载源…", percent: 0, mode: "full" });
    let relaunching = false;
    try {
      const reqId = "shellupd_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
      const res = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          nativeShellUpdateWaiters.delete(reqId);
          resolve({
            ok: false,
            error: "下载超时，请点击重试",
            download_url: String(downloadUrl || lastUpdateDownloadUrl || "").trim(),
          });
        }, 210000);
        nativeShellUpdateWaiters.set(reqId, (p) => {
          clearTimeout(timer);
          resolve(p);
        });
        handler.postMessage({
          reqId,
          version: String(version || "").replace(/^v/, ""),
          download_url: String(downloadUrl || "").trim(),
          size_bytes: Number(sizeBytes || lastUpdateCheckPayload?.size_bytes || 0),
        });
      });
      if (res?.ok) {
        relaunching = true;
        showUpdateRestartCountdown({ seconds: Number(res.countdown_seconds) || 3, finalText: "正在重启…" });
        return;
      }
      showUpdateCapsule({
        stage: "error",
        text: res?.error || "替换安装失败，请重试",
        closable: true,
        retryFn: () => runShellAppUpdate({ version, downloadUrl, sizeBytes }),
      });
    } finally {
      if (!relaunching) {
        setUpdateButtonsBusy(false);
      }
    }
  }

  function showNativeUpdateDialog({
    title = "检查更新",
    message = "",
    primaryButton = "好",
    secondaryButton = "",
    actionUrl = "",
    style = "informational",
    onPrimary = null,
  } = {}) {
    const handler = window.webkit?.messageHandlers?.showNativeUpdateAlert;
    if (!handler) return false;
    const reqId = "ualert_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    if (typeof onPrimary === "function") {
      nativeUpdateAlertWaiters.set(reqId, (res) => {
        if (res?.button === "primary") onPrimary();
      });
    }
    handler.postMessage({
      reqId,
      title,
      message,
      primaryButton,
      secondaryButton,
      actionUrl: actionUrl || "",
      style,
    });
    return true;
  }

  const UPDATE_NOTES_COMMIT_RE = /^(?:feat|fix|chore|refactor|docs|test|style|perf|build|ci|revert)(?:\\([^)]+\\))?!?:\\s*/i;
  const UPDATE_NOTES_HEADING_RE = /^(?:###\\s*|【)?(新增功能|体验优化|问题修复|功能新增|新功能|优化改进|缺陷修复|New Features?|Improvements?|Enhancements?|Bug Fixes?)(?:】)?$/i;

  function renderStructuredUpdateNotesHtml(rawNotes, { fallbackWhenEmpty = false } = {}) {
    const raw = String(rawNotes || "").replace(/\\r\\n/g, "\\n").trim();
    const lines = raw ? raw.split("\\n") : [];
    const groups = [];
    let curGroup = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const headMatch = line.match(UPDATE_NOTES_HEADING_RE);
      if (headMatch) {
        curGroup = { heading: headMatch[1].trim(), items: [] };
        groups.push(curGroup);
        continue;
      }
      const cleaned = line.replace(/^[•\\-*]\\s+/, "").trim();
      if (!cleaned || UPDATE_NOTES_COMMIT_RE.test(cleaned) || /^Merge\\s+(?:pull request|branch)\\b/i.test(cleaned)) {
        continue;
      }
      if (!curGroup) {
        curGroup = { heading: "本次更新内容", items: [] };
        groups.push(curGroup);
      }
      curGroup.items.push(cleaned);
    }
    const nonEmptyGroups = groups.filter((g) => g.items.length > 0);
    if (!nonEmptyGroups.length) {
      if (!fallbackWhenEmpty) return "";
      return '<div class="update-notes-fallback">本次更新包含功能改进与体验优化，详细变更可前往发布页查看。</div>';
    }
    return nonEmptyGroups.map((g) => (
      '<div class="update-notes-group">' +
        '<div class="update-notes-heading">' + esc(g.heading) + '</div>' +
        '<ul class="update-notes-list">' +
          g.items.map((it) => '<li>' + esc(it) + '</li>').join("") +
        '</ul>' +
      '</div>'
    )).join("");
  }
  window.__renderStructuredUpdateNotesHtml = renderStructuredUpdateNotesHtml;

  function openUpdateResultDialog({
    title = "更新结果",
    badge = "更新",
    badgeTone = "ok",
    message = "",
    meta = "",
    notes = "",
    showFallbackNotes = false,
    actionLabel = "",
    actionUrl = "",
    primaryFn = null,
    retryFn = null,
    closeLabel = "好",
    isProgress = false,
    preferWebDialog = false,
  } = {}) {
    // Use the centered in-app Top-Layer <dialog id="updateResultDialog"> when preferWebDialog is true
    // (renders above Settings #syncDialog on both macOS & Windows and follows Chinese/English UI).
    if (!preferWebDialog && window.webkit?.messageHandlers?.showNativeUpdateAlert) {
      if (isProgress) {
        if (message) toast(message);
        return;
      }
      const hasPrimaryFn = typeof primaryFn === "function";
      const hasAction = hasPrimaryFn || Boolean(String(actionUrl || "").trim());
      const hasRetry = typeof retryFn === "function";
      const bodyParts = [message, notes].filter(Boolean);
      showNativeUpdateDialog({
        title,
        message: bodyParts.join("\\n\\n"),
        primaryButton: hasAction ? (actionLabel.replace(/\\s*↗$/, "") || "立即更新") : (hasRetry ? "重试" : (closeLabel || "好")),
        secondaryButton: (hasAction || hasRetry) ? "好" : "",
        actionUrl: hasPrimaryFn ? "" : (hasAction ? String(actionUrl).trim() : ""),
        style: badgeTone === "danger" ? "warning" : "informational",
        onPrimary: hasPrimaryFn ? primaryFn : ((!hasAction && hasRetry) ? retryFn : null),
      });
      return;
    }

    const dlg = document.getElementById("updateResultDialog");
    if (!dlg) {
      if (message) toast(message);
      return;
    }
    const badgeEl = document.getElementById("updateResultBadge");
    const titleEl = document.getElementById("updateResultTitle");
    const msgEl = document.getElementById("updateResultMsg");
    const metaEl = document.getElementById("updateResultMeta");
    const notesEl = document.getElementById("updateResultNotes");
    const actBtn = document.getElementById("btnUpdateResultAction");
    const retryBtn = document.getElementById("btnUpdateResultRetry");
    const closeBtn = document.getElementById("btnCloseUpdateResult");

    if (badgeEl) {
      badgeEl.className = "news-badge " + (badgeTone === "danger" ? "bad" : (badgeTone === "warn" ? "warn" : "ok"));
      badgeEl.textContent = badge;
    }
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message || "操作已完成";
    if (metaEl) {
      if (meta) {
        metaEl.textContent = meta;
        metaEl.style.display = "block";
      } else {
        metaEl.style.display = "none";
      }
    }
    if (notesEl) {
      const notesHtml = renderStructuredUpdateNotesHtml(notes, { fallbackWhenEmpty: Boolean(showFallbackNotes) });
      if (notesHtml) {
        notesEl.innerHTML = notesHtml;
        notesEl.style.display = "block";
      } else {
        notesEl.innerHTML = "";
        notesEl.style.display = "none";
      }
    }
    updateResultPrimaryFn = typeof primaryFn === "function" ? primaryFn : null;
    updateResultActionUrl = String(actionUrl || "").trim();
    const hasPrimaryAction = Boolean(updateResultPrimaryFn || updateResultActionUrl);
    if (actBtn) {
      actBtn.style.display = hasPrimaryAction ? "" : "none";
      if (actionLabel) actBtn.textContent = actionLabel;
    }
    updateResultRetryFn = typeof retryFn === "function" ? retryFn : null;
    if (retryBtn) retryBtn.style.display = updateResultRetryFn ? "" : "none";
    if (closeBtn) {
      closeBtn.textContent = closeLabel;
      closeBtn.classList.toggle("primary", !hasPrimaryAction);
    }

    try {
      if (dlg.open) dlg.close();
      dlg.showModal();
    } catch {
      dlg.setAttribute("open", "open");
    }
  }

  function closeUpdateResultDialog() {
    const dlg = document.getElementById("updateResultDialog");
    if (dlg && dlg.open) {
      try { dlg.close(); } catch { dlg.removeAttribute("open"); }
    }
  }
  document.getElementById("btnCloseUpdateResult")?.addEventListener("click", closeUpdateResultDialog);
  document.getElementById("btnCloseUpdateResultTop")?.addEventListener("click", closeUpdateResultDialog);
  document.getElementById("btnUpdateResultAction")?.addEventListener("click", () => {
    const fn = updateResultPrimaryFn;
    if (fn) {
      closeUpdateResultDialog();
      fn();
      return;
    }
    if (!updateResultActionUrl) return;
    if (window.webkit?.messageHandlers?.openExternalUrl) {
      window.webkit.messageHandlers.openExternalUrl.postMessage({ url: updateResultActionUrl });
    } else {
      window.open(updateResultActionUrl, "_blank", "noopener");
    }
    closeUpdateResultDialog();
  });
  document.getElementById("btnUpdateResultRetry")?.addEventListener("click", () => {
    const fn = updateResultRetryFn;
    closeUpdateResultDialog();
    if (fn) fn();
  });
  document.getElementById("updateResultDialog")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeUpdateResultDialog();
  });

  function renderUpdateCheckResult(res) {
    const banner = document.getElementById("appUpdateStatusBanner");
    const txt = document.getElementById("appUpdateStatusText");
    const notes = document.getElementById("appUpdateStatusNotes");
    if (!banner || !txt) return;
    banner.style.display = "flex";
    const hasUpdate = Boolean(res?.has_update);
    banner.classList.toggle("has-update", hasUpdate);
    txt.textContent = String(res?.message || (hasUpdate ? "发现新版本" : "当前已是最新版本"));
    const noteStr = String(res?.notes || "").trim();
    if (notes) {
      if (noteStr) {
        notes.textContent = noteStr;
        notes.style.display = "block";
      } else {
        notes.style.display = "none";
      }
    }
    const targetUrl = String(res?.download_url || res?.releases_url || "").trim();
    lastUpdateDownloadUrl = targetUrl;
    lastUpdateCheckPayload = res || null;
  }

  function showUpdateCheckFeedback(res, { hotRes = null } = {}) {
    // Always show an unmistakable Top-Layer <dialog id="updateResultDialog"> above Settings (#syncDialog):
    // - Up to date -> clearly tell the user they are already on the latest version.
    // - Update available -> require explicit user permission ("允许并更新" vs "暂不更新") before downloading/installing.
    // - Error -> clearly report error with Retry button.
    const status = String(res?.status || "");
    const hasUpdate = Boolean(res?.has_update);
    const hasPendingHot = Boolean(hotRes?.has_hot_update && !hotRes?.needs_shell_upgrade && window.webkit?.messageHandlers?.applyHotUpdate);
    const isErr = status === "offline" || res?.ok === false;
    const cleanShell = String(res?.shell_version || hotRes?.shell_version || res?.current_version || "").replace(/^v/, "");
    const cleanLatest = String(res?.latest_version || "").replace(/^v/, "");

    if (isErr && !hasPendingHot) {
      openUpdateResultDialog({
        preferWebDialog: true,
        badge: "检查失败",
        badgeTone: "danger",
        title: "检查更新失败",
        message: String(res?.message || "检查更新失败，请检查网络后重试"),
        retryFn: () => runCheckAppUpdates(),
        closeLabel: "关闭",
      });
      return;
    }

    if (hasUpdate) {
      const dlUrl = String(res?.download_url || res?.releases_url || lastUpdateDownloadUrl || "").trim();
      const sizeBytes = Number(res?.size_bytes || 0);
      const canInstallNative = Boolean(window.webkit?.messageHandlers?.installAppUpdate && dlUrl);
      openUpdateResultDialog({
        preferWebDialog: true,
        badge: "发现新版本",
        badgeTone: "warn",
        title: cleanLatest ? ("发现新版本 v" + cleanLatest) : "发现新版本",
        message: cleanShell && cleanLatest
          ? ("当前版本 v" + cleanShell + "，检测到新版本 v" + cleanLatest + "。是否允许下载并安装此次更新？")
          : (cleanLatest ? ("检测到新版本 v" + cleanLatest + "。是否允许下载并安装此次更新？") : "检测到可用新版本。是否允许下载并安装此次更新？"),
        notes: String(res?.notes || "").trim(),
        showFallbackNotes: true,
        actionLabel: canInstallNative ? "允许并更新" : "前往下载 ↗",
        actionUrl: canInstallNative ? "" : dlUrl,
        primaryFn: canInstallNative
          ? () => runShellAppUpdate({ version: cleanLatest, downloadUrl: dlUrl, sizeBytes })
          : null,
        closeLabel: "暂不更新",
      });
      return;
    }

    if (hasPendingHot) {
      openUpdateResultDialog({
        preferWebDialog: true,
        badge: "发现热更新",
        badgeTone: "warn",
        title: "发现可用热更新",
        message: "检测到新的功能优化与问题修复，是否允许立即下载并应用？",
        notes: String(hotRes?.notes || "").trim(),
        showFallbackNotes: true,
        actionLabel: "允许并更新",
        primaryFn: () => applyHotUpdateNow(hotRes, { silent: false }),
        closeLabel: "暂不更新",
      });
      return;
    }

    const hotNotesStr = String(hotRes?.notes || "").trim();
    if (hotNotesStr) {
      markHotNotesSeen(getHotSig(hotRes));
      if (availableUpdateState?.kind === "hot") updateAvailableIndicators(null);
      openUpdateResultDialog({
        preferWebDialog: true,
        badge: "已是最新版本",
        badgeTone: "ok",
        title: "当前已是最新版本",
        message: cleanShell
          ? ("Gemini Cooperation v" + cleanShell + " 已是最新版本。以下为最近一次功能与修复内容：")
          : "当前已是最新版本。以下为最近一次功能与修复内容：",
        notes: hotNotesStr,
        showFallbackNotes: false,
        closeLabel: "知道了",
      });
      return;
    }

    openUpdateResultDialog({
      preferWebDialog: true,
      badge: "已是最新版本",
      badgeTone: "ok",
      title: "当前已是最新版本",
      message: cleanShell
        ? ("Gemini Cooperation v" + cleanShell + " 已是最新版本，无需更新。")
        : "Gemini Cooperation 已是最新版本，无需更新。",
      closeLabel: "知道了",
    });
  }

  window.__onNativeUpdateCheckResult = (reqId, payload) => {
    renderUpdateCheckResult(payload || {});
    if (reqId && nativeUpdateWaiters.has(reqId)) {
      const fn = nativeUpdateWaiters.get(reqId);
      nativeUpdateWaiters.delete(reqId);
      fn(payload || {});
    }
  };

  async function applyHotUpdateNow(info, { silent = false } = {}) {
    const nativeHandler = window.webkit?.messageHandlers?.applyHotUpdate;
    if (!nativeHandler) {
      return { ok: false, no_native: true };
    }

    // Guard against silent reload loops: never silently re-attempt the exact same hot build within one session.
    const attemptKey = "gc_hot_attempted_build_v1";
    const buildSig = (info?.latest_build || "") + "@" + (info?.sha256 || "");
    if (silent && buildSig !== "@") {
      try {
        if (sessionStorage.getItem(attemptKey) === buildSig) return { ok: false, skipped: true };
        sessionStorage.setItem(attemptKey, buildSig);
      } catch {}
    }

    if (!silent) {
      closeSettingsModalForUpdate();
      setUpdateButtonsBusy(true, "下载中…");
      showUpdateCapsule({ stage: "downloading", text: "正在下载热更新…", percent: 0, mode: "full" });
    }

    let relaunching = false;
    try {
      const reqId = "hot_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
      const applyRes = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          nativeHotUpdateWaiters.delete(reqId);
          resolve({ ok: false, timeout: true, error: "下载或校验热更新超时，请检查网络后重试" });
        }, 90000);
        nativeHotUpdateWaiters.set(reqId, (p) => {
          clearTimeout(timer);
          resolve(p);
        });
        nativeHandler.postMessage({
          reqId,
          bundle_url: info.bundle_url,
          sha256: info.sha256,
          signature: info.signature || "",
          version: info.latest_version || "",
          build: info.latest_build,
          silent: Boolean(silent),
        });
      });

      if (applyRes?.ok) {
        relaunching = true;
        if (!silent) {
          markHotNotesSeen(getHotSig(info));
          if (availableUpdateState?.kind === "hot") updateAvailableIndicators(null);
        }
        showUpdateRestartCountdown({
          seconds: Number(applyRes.countdown_seconds) || 3,
          finalText: "正在刷新…",
          prefix: "热更新已就绪 · ",
          suffix: " 秒后自动刷新…",
          mode: silent ? "compact" : "full",
        });
      } else if (!silent && !applyRes?.skipped) {
        showUpdateCapsule({
          stage: "error",
          text: applyRes?.error || "热更新失败，请重试",
          closable: true,
          retryFn: () => applyHotUpdateNow(info, { silent: false }),
        });
      }
      return applyRes;
    } finally {
      if (!relaunching && !silent) {
        setUpdateButtonsBusy(false);
      }
    }
  }

  async function checkUnifiedUpdates({ silent = false, autoApplyHot = true } = {}) {
    if (unifiedUpdateInFlight) return null;
    unifiedUpdateInFlight = true;
    lastUnifiedUpdateCheckAt = Date.now();
    if (!silent) setUpdateButtonsBusy(true, "检查中…");
    try {
      const [appSettled, hotSettled] = await Promise.allSettled([
        api("/api/cooperation/updates/check"),
        api("/api/cooperation/updates/hot"),
      ]);
      const appRes = appSettled.status === "fulfilled" ? appSettled.value : null;
      const hotRes = hotSettled.status === "fulfilled" ? hotSettled.value : null;

      // 1. Hot updates are decoupled from shell version: auto-apply silently in background whenever available
      //    and auto hot-update is enabled (unless a shell upgrade is strictly required by min_shell_version).
      //    Full .app shell updates NEVER auto-install; they only light up indicators until the user clicks.
      if (hotRes?.has_hot_update && !hotRes?.needs_shell_upgrade) {
        const canNativeHot = Boolean(window.webkit?.messageHandlers?.applyHotUpdate);
        const allowAutoHot = !state?.settings || (state.settings.auto_check_updates !== false && state.settings.auto_hot_update !== false);
        if (autoApplyHot && allowAutoHot && canNativeHot) {
          // Run hot update silently; if a shell update ALSO exists, still light up the 3 blue dots below.
          applyHotUpdateNow(hotRes, { silent: true }).catch(() => {});
        }
      }

      // 2. Shell update detection strictly tracks remote release version vs native .app shell_version.
      const needsShell = Boolean(hotRes?.needs_shell_upgrade) || Boolean(appRes?.has_update);
      if (needsShell) {
        const cleanVer = String(appRes?.latest_version || hotRes?.latest_version || "").replace(/^v/, "");
        const dlUrl = String(appRes?.download_url || appRes?.releases_url || hotRes?.releases_url || "").trim();
        const merged = {
          ...(appRes || {}),
          ok: true,
          has_update: true,
          latest_version: cleanVer,
          current_version: appRes?.current_version || hotRes?.current_version || "",
          shell_version: appRes?.shell_version || hotRes?.shell_version || "",
          download_url: dlUrl,
          releases_url: appRes?.releases_url || hotRes?.releases_url || dlUrl,
          size_bytes: Number(appRes?.size_bytes || 0),
          message: hotRes?.needs_shell_upgrade ? (hotRes.message || appRes?.message) : (appRes?.message || ("发现新版本 v" + cleanVer)),
          notes: appRes?.notes || hotRes?.notes || "",
        };
        const bothUpdating = Boolean(hotRes?.has_hot_update || hotRes?.needs_shell_upgrade);
        if (bothUpdating) markHotNotesSeen(getHotSig(hotRes));
        renderUpdateCheckResult(merged);
        updateAvailableIndicators({
          kind: "shell",
          version: cleanVer,
          build: "",
          suppressDots: bothUpdating,
          message: merged.message,
          notes: merged.notes,
          downloadUrl: dlUrl,
          sizeBytes: merged.size_bytes,
        });
        if (!silent) {
          showUpdateCheckFeedback(merged);
        }
        return merged;
      }

      // 3. Up to date (or offline error)
      const appErr = !appRes || appRes.status === "offline" || appRes.ok === false;
      const hotErr = !hotRes || hotRes.status === "offline" || hotRes.status === "invalid_manifest" || hotRes.ok === false;
      if (!appErr || !hotErr) {
        const cleanShell = String(appRes?.shell_version || hotRes?.shell_version || appRes?.current_version || "").replace(/^v/, "");
        const hotNotesStr = String(hotRes?.notes || "").trim();
        const showHotDot = hasUnseenHotNotes(hotRes);
        if (showHotDot) {
          updateAvailableIndicators({
            kind: "hot",
            build: getHotSig(hotRes),
            notes: hotNotesStr,
            pending: Boolean(hotRes?.has_hot_update && !hotRes?.needs_shell_upgrade),
          });
        } else {
          updateAvailableIndicators(null);
        }
        const baseMsg = appRes && !appErr && appRes.message
          ? appRes.message
          : ("当前已是最新版本（v" + cleanShell + "）");
        const upToDateRes = {
          ...(appRes && !appErr ? appRes : {}),
          ok: true,
          has_update: false,
          shell_version: cleanShell,
          current_version: cleanShell,
          message: baseMsg,
          notes: hotNotesStr,
        };
        if (!silent) {
          renderUpdateCheckResult(upToDateRes);
          showUpdateCheckFeedback(upToDateRes, { hotRes });
        } else if (showHotDot && hotNotesStr) {
          renderUpdateCheckResult(upToDateRes);
        }
        return upToDateRes;
      }

      const failRes = {
        ok: false,
        status: "offline",
        has_update: false,
        message: appRes?.message || hotRes?.message || "暂时无法连接更新源，请检查网络后重试",
      };
      if (!silent) {
        renderUpdateCheckResult(failRes);
        showUpdateCheckFeedback(failRes);
      }
      return failRes;
    } catch (err) {
      const failRes = { ok: false, status: "offline", has_update: false, message: "检查更新失败：" + (err?.message || err) };
      if (!silent) {
        renderUpdateCheckResult(failRes);
        showUpdateCheckFeedback(failRes);
      }
      return failRes;
    } finally {
      unifiedUpdateInFlight = false;
      if (!silent) setUpdateButtonsBusy(false);
    }
  }

  window.__triggerUnifiedUpdateCheck = () => {
    checkUnifiedUpdates({ silent: false, autoApplyHot: false }).catch(() => {});
  };

  async function applyAvailableUpdate({ skipConfirm = false } = {}) {
    if (!availableUpdateState) {
      return checkUnifiedUpdates({ silent: false, autoApplyHot: false });
    }
    if (availableUpdateState.kind === "shell") {
      if (!skipConfirm) {
        const curShell = String(lastUpdateCheckPayload?.shell_version || lastUpdateCheckPayload?.current_version || "").replace(/^v/, "");
        showUpdateCheckFeedback({
          ...(lastUpdateCheckPayload || {}),
          ok: true,
          has_update: true,
          shell_version: curShell,
          latest_version: availableUpdateState.version || "",
          download_url: availableUpdateState.downloadUrl || lastUpdateDownloadUrl || "",
          size_bytes: Number(availableUpdateState.sizeBytes || lastUpdateCheckPayload?.size_bytes || 0),
          notes: availableUpdateState.notes || lastUpdateCheckPayload?.notes || "",
        });
        return null;
      }
      return runShellAppUpdate({
        version: availableUpdateState.version || "",
        downloadUrl: availableUpdateState.downloadUrl || lastUpdateDownloadUrl || "",
        sizeBytes: Number(availableUpdateState.sizeBytes || lastUpdateCheckPayload?.size_bytes || 0),
      });
    }
    return checkUnifiedUpdates({ silent: false, autoApplyHot: false });
  }

  async function runCheckAppUpdates() {
    return checkUnifiedUpdates({ silent: false, autoApplyHot: false });
  }

  function applyAutoUpdateSettingUi(enabled) {
    const on = enabled !== false && enabled !== "0";
    const c1 = document.getElementById("chkAutoCheckUpdates");
    const c2 = document.getElementById("chkOnbAutoUpdate");
    if (c1) c1.checked = on;
    if (c2) c2.checked = on;
  }

  const nativeHotUpdateWaiters = new Map();
  window.__onNativeHotUpdateResult = (reqId, payload) => {
    const fn = nativeHotUpdateWaiters.get(reqId);
    if (fn) {
      nativeHotUpdateWaiters.delete(reqId);
      fn(payload || { ok: false, error: "无响应" });
    }
  };

  async function saveAutoUpdateSetting(enabled) {
    const on = Boolean(enabled);
    applyAutoUpdateSettingUi(on);
    try {
      window.webkit?.messageHandlers?.checkForUpdates?.postMessage({ setAutoCheck: on });
    } catch {}
    try {
      await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ auto_check_updates: on, auto_hot_update: on }),
      });
      toast(on ? "✓ 已开启自动更新（小更新自动装好，大版本自动提醒）" : "✓ 已关闭自动更新");
      if (on) {
        setTimeout(() => { checkUnifiedUpdates({ silent: true, autoApplyHot: true }).catch(() => {}); }, 800);
      }
    } catch (err) {
      toast("保存更新设置失败：" + (err?.message || err));
    }
  }

  function setOnboardingStep(step) {
    const MAX_ONB_STEP = 5;
    onbCurrentStep = Math.max(1, Math.min(MAX_ONB_STEP, Number(step) || 1));
    document.querySelectorAll(".onb-step-pill").forEach((pill) => {
      const s = Number(pill.dataset.onbStep);
      pill.classList.toggle("active", s === onbCurrentStep);
      pill.classList.toggle("done", s < onbCurrentStep);
    });
    document.querySelectorAll(".onb-panel").forEach((panel) => {
      const s = Number(panel.dataset.onbPanel);
      panel.classList.toggle("active", s === onbCurrentStep);
    });
    const scrollBody = document.getElementById("onbScrollBody");
    if (scrollBody) scrollBody.scrollTop = 0;
    const prevBtn = document.getElementById("btnOnbPrev");
    const nextBtn = document.getElementById("btnOnbNext");
    const finBtn = document.getElementById("btnOnbFinish");
    if (prevBtn) prevBtn.style.visibility = onbCurrentStep > 1 ? "visible" : "hidden";
    if (nextBtn) nextBtn.style.display = onbCurrentStep < MAX_ONB_STEP ? "" : "none";
    if (finBtn) finBtn.style.display = onbCurrentStep === MAX_ONB_STEP ? "" : "none";
  }

  document.querySelectorAll("[data-copy-ext-path]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const extPath = "/Applications/Gemini Cooperation.app/Contents/Resources/extensions/gemini-web-bridge";
      try {
        await navigator.clipboard.writeText(extPath);
        toast("已复制 Chrome 扩展目录路径（DMG 安装版），可直接粘贴到访达前往文件夹 ⌘⇧G");
      } catch {
        toast("扩展路径：" + extPath);
      }
    });
  });

  let onbExtPollTimer = null;
  async function refreshOnbExtStatus() {
    const badge = document.getElementById("onbExtBadge");
    try {
      const data = await api("/api/cooperation/quota");
      const channels = Array.isArray(data?.health_channels) ? data.health_channels : [];
      const ext = channels.find((c) => c.channel === "gemini_app");
      const ok = !!(ext && !ext.stale && ext.last_synced_at);
      onbReadiness.quotaReady = evaluateOnbQuotaReady(data);
      if (badge) {
        badge.className = "onb-perm-badge " + (ok ? "ok" : "warn");
        badge.innerHTML = '<span class="ink-dot ' + (ok ? "ok" : "warn") + '"></span><span>' + (ok ? "扩展已连接，额度同步中" : "未检测到扩展连接（装好后自动变绿）") + "</span>";
      }
      updateOnboardingSkipButton();
    } catch {}
  }
  function startOnbExtPolling() {
    refreshOnbExtStatus();
    if (onbExtPollTimer) clearInterval(onbExtPollTimer);
    onbExtPollTimer = setInterval(() => {
      if (!document.getElementById("onboardingDialog")?.open) { clearInterval(onbExtPollTimer); onbExtPollTimer = null; return; }
      refreshOnbExtStatus();
    }, 5000);
  }

  function openOnboardingWizard(step = 1) {
    const dlg = document.getElementById("onboardingDialog");
    if (!dlg) return;
    document.getElementById("syncDialog")?.close?.();
    // Seed readiness synchronously from cached state to avoid flashing "稍后配置" when already configured
    if (lastNativePermPayload) {
      applyPermissionsStatus(lastNativePermPayload);
    }
    if (typeof latestQuotaData === "object" && latestQuotaData) {
      onbReadiness.quotaReady = evaluateOnbQuotaReady(latestQuotaData);
    }
    updateOnboardingSkipButton();
    const chkDisc = document.getElementById("chkAutoDiscoverAccounts");
    const chkOnbDisc = document.getElementById("chkOnbAutoDiscoverAccounts");
    if (chkDisc && chkOnbDisc) chkOnbDisc.checked = chkDisc.checked;
    setOnboardingStep(step);
    requestNativePermissionsRefresh();
    startOnbExtPolling();
    if (!dlg.open) dlg.showModal();
  }
  window.__openOnboardingWizard = () => openOnboardingWizard(1);

  async function completeOnboarding({ silent = false } = {}) {
    document.getElementById("onboardingDialog")?.close?.();
    const onbDiscEl = document.getElementById("chkOnbAutoDiscoverAccounts");
    const discOn = onbDiscEl ? Boolean(onbDiscEl.checked) : true;
    try {
      await api("/api/cooperation/settings", {
        method: "POST",
        body: JSON.stringify({ onboarding_completed: true }),
      });
    } catch {}
    await saveAutoDiscoverySetting(discOn, { silent: true });
    if (discOn && typeof window.__gcMaybeAutoOpenDiscoveryDrawer === "function") {
      window.__gcMaybeAutoOpenDiscoveryDrawer({ fromOnboarding: true });
    }
    if (!silent) toast("✓ 初始引导已完成，按 ⌘⇧G 可随时呼出浮窗");
  }

  document.querySelectorAll(".onb-step-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      setOnboardingStep(Number(pill.dataset.onbStep) || 1);
      requestNativePermissionsRefresh();
    });
  });
  document.getElementById("btnOnbPrev")?.addEventListener("click", () => setOnboardingStep(onbCurrentStep - 1));
  document.getElementById("btnOnbNext")?.addEventListener("click", () => {
    setOnboardingStep(onbCurrentStep + 1);
    requestNativePermissionsRefresh();
  });
  document.getElementById("btnOnbSkipTop")?.addEventListener("click", () => completeOnboarding({ silent: true }));
  document.getElementById("btnOnbCloseTop")?.addEventListener("click", () => {
    document.getElementById("onboardingDialog")?.close?.();
  });
  document.getElementById("btnOnbFinish")?.addEventListener("click", () => completeOnboarding({ silent: false }));
  document.getElementById("btnReopenOnboarding")?.addEventListener("click", () => openOnboardingWizard(1));
  // Feedback dialog: user writes a description, preview (redacted,
  // version/system/recent events) regenerates from it and stays editable.
  let feedbackPreviewEdited = false;
  let feedbackRegenTimer = 0;
  async function regenFeedbackPreview() {
    const descEl = document.getElementById("feedbackDescInput");
    const prevEl = document.getElementById("feedbackPreviewInput");
    if (!prevEl) return;
    const data = await api("/api/cooperation/feedback/report", {
      method: "POST",
      body: JSON.stringify({
        description: descEl?.value || "",
        lang: window.__COOPERATION_I18N__?.getLang?.() || "zh",
      }),
    });
    const report = String(data?.report || "");
    if (!report) throw new Error("报告为空");
    prevEl.value = report;
    feedbackPreviewEdited = false;
  }
  async function openFeedbackDialogWithTemplate(prefillText = "") {
    const dlg = document.getElementById("feedbackDialog");
    if (!dlg) return;
    const descEl = document.getElementById("feedbackDescInput");
    if (descEl && prefillText) descEl.value = prefillText;
    try {
      await regenFeedbackPreview();
      if (!dlg.open) dlg.showModal();
      descEl?.focus();
    } catch (err) {
      toast("生成报告失败：" + (err?.message || err));
    }
  }
  window.openToolRequestTicket = function openToolRequestTicket(fromArea = "") {
    const isEn = window.__COOPERATION_I18N__?.getLang?.() === "en";
    if (isEn) {
      const areaEn = fromArea
        ? ("Source: " + (window.__COOPERATION_I18N__?.translateText?.(fromArea) || fromArea) + "\\n")
        : "";
      openFeedbackDialogWithTemplate(
        "[Request New AI Tool Support]\\n" +
        areaEn +
        "Tool Name: \\n" +
        "Type (CLI / Desktop App): \\n" +
        "Terminal Command or App Name: \\n" +
        "Website / Docs URL: \\n" +
        "Requested Features (Quota Monitor / Multi-Agent Dispatch): \\n"
      );
      return;
    }
    const areaLine = fromArea ? ("来源页面：" + fromArea + "\\n") : "";
    openFeedbackDialogWithTemplate(
      "[申请适配新 AI 工具]\\n" +
      areaLine +
      "工具名称：\\n" +
      "类型（CLI / 桌面客户端）：\\n" +
      "终端启动命令或 App 名：\\n" +
      "官网 / 文档链接：\\n" +
      "期望能力（额度监控 / 多智能体派单）：\\n"
    );
  };
  document.getElementById("btnFeedbackReport")?.addEventListener("click", () => openFeedbackDialogWithTemplate(""));
  document.getElementById("feedbackDescInput")?.addEventListener("input", () => {
    if (feedbackPreviewEdited) return;
    if (feedbackRegenTimer) clearTimeout(feedbackRegenTimer);
    feedbackRegenTimer = setTimeout(() => {
      regenFeedbackPreview().catch(() => {});
    }, 350);
  });
  document.getElementById("feedbackPreviewInput")?.addEventListener("input", () => {
    feedbackPreviewEdited = true;
  });
  document.getElementById("btnFeedbackRegen")?.addEventListener("click", async () => {
    try {
      await regenFeedbackPreview();
      toast("预览已按当前描述重新生成");
    } catch (err) {
      toast("生成报告失败：" + (err?.message || err));
    }
  });
  document.getElementById("btnFeedbackCopy")?.addEventListener("click", async () => {
    const text = document.getElementById("feedbackPreviewInput")?.value || "";
    if (!text.trim()) {
      toast("报告为空，先填写问题描述");
      return;
    }
    try {
      await copyText(text);
      toast("✓ 问题报告已复制，可粘贴到 GitHub Issue");
    } catch (err) {
      toast("复制失败：" + (err?.message || err));
    }
  });
  document.getElementById("btnFeedbackOpenGithub")?.addEventListener("click", async () => {
    const desc = (document.getElementById("feedbackDescInput")?.value || "").trim();
    const text = (document.getElementById("feedbackPreviewInput")?.value || desc || "").trim();
    if (!text) {
      toast("报告为空，先填写问题描述");
      return;
    }
    try { await copyText(text); } catch {}
    const isEn = window.__COOPERATION_I18N__?.getLang?.() === "en";
    const firstLine = (desc.split(/\\r?\\n/).find(l => l.trim()) || (isEn ? "User Feedback / Tool Support Request" : "用户反馈 / 适配申请")).trim().slice(0, 80);
    const bodyParam = text.length > 3500
      ? (text.slice(0, 3500) + (isEn ? "\\n\\n(Full report has been copied to your clipboard — paste to append.)" : "\\n\\n（完整报告已自动复制到剪贴板，可直接粘贴补充）"))
      : text;
    const url = "https://github.com/rycan-top/gemini-cooperation/issues/new?title=" +
      encodeURIComponent(firstLine) + "&body=" + encodeURIComponent(bodyParam);
    if (window.webkit?.messageHandlers?.openExternalUrl) {
      window.webkit.messageHandlers.openExternalUrl.postMessage({ url });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    toast("✓ 已打开 GitHub 新建工单页面（完整内容也已复制到剪贴板）");
  });

  document.getElementById("btnOnbOpenAx")?.addEventListener("click", () => {
    if (window.webkit?.messageHandlers?.openAccessibilitySettings) {
      window.webkit.messageHandlers.openAccessibilitySettings.postMessage({});
      startAxPermissionWatch();
      toast("已打开系统设置 → 辅助功能，开启后将自动更新状态");
    } else {
      toast("请在系统设置 → 隐私与安全性 → 辅助功能中勾选 Gemini Cooperation");
    }
  });
  window.addEventListener("focus", () => {
    const axBanner = document.getElementById("axWarningBanner");
    const onbDlg = document.getElementById("onboardingDialog");
    if (window.webkit?.messageHandlers?.getPermissionsStatus && ((axBanner && axBanner.style.display !== "none") || onbDlg?.open)) {
      requestNativePermissionsRefresh();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    const axBanner = document.getElementById("axWarningBanner");
    const onbDlg = document.getElementById("onboardingDialog");
    if (window.webkit?.messageHandlers?.getPermissionsStatus && ((axBanner && axBanner.style.display !== "none") || onbDlg?.open)) {
      requestNativePermissionsRefresh();
    }
  });
  document.getElementById("btnOnbRefreshAx")?.addEventListener("click", (e) => {
    requestNativePermissionsRefresh({ triggerBtn: e.currentTarget, feedbackScope: "ax" });
  });

  document.getElementById("btnOnbReqNotif")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (!window.webkit?.messageHandlers?.requestNotificationPermission) {
      toast("请在原生 Gemini Cooperation.app 中授权系统通知");
      return;
    }
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "请求中…";
    const reqId = "notif_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    const res = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        nativePermWaiters.delete(reqId);
        resolve(null);
      }, 5000);
      nativePermWaiters.set(reqId, (p) => {
        clearTimeout(timer);
        resolve(p);
      });
      window.webkit.messageHandlers.requestNotificationPermission.postMessage({ reqId });
    });
    btn.disabled = false;
    btn.textContent = origText;
    const st = String(res?.notifications || "");
    if (st === "authorized" || st === "provisional") {
      toast("✓ 系统通知已授权");
    } else {
      toast("已为你打开「系统设置 → 通知」；未开启系统通知时也会自动使用 App 图标浮窗提醒");
    }
  });
  document.getElementById("btnOnbOpenNotifSettings")?.addEventListener("click", () => {
    if (window.webkit?.messageHandlers?.openNotificationSettings) {
      window.webkit.messageHandlers.openNotificationSettings.postMessage({});
      toast("已打开系统设置 → 通知");
    } else {
      toast("请在系统设置 → 通知中开启 Gemini Cooperation 通知");
    }
  });
  document.getElementById("btnOnbRefreshNotif")?.addEventListener("click", (e) => {
    requestNativePermissionsRefresh({ triggerBtn: e.currentTarget, feedbackScope: "notif" });
  });

  document.getElementById("chkAutoCheckUpdates")?.addEventListener("change", (e) => {
    saveAutoUpdateSetting(Boolean(e.currentTarget.checked));
  });
  document.getElementById("chkOnbAutoUpdate")?.addEventListener("change", (e) => {
    saveAutoUpdateSetting(Boolean(e.currentTarget.checked));
  });
  document.getElementById("btnCheckAppUpdates")?.addEventListener("click", () => {
    if (availableUpdateState) applyAvailableUpdate();
    else runCheckAppUpdates();
  });
  document.getElementById("btnHomeApplyUpdate")?.addEventListener("click", () => {
    applyAvailableUpdate();
  });
  document.getElementById("btnDismissHomeUpdate")?.addEventListener("click", () => {
    if (availableUpdateState) {
      try { sessionStorage.setItem(HOME_UPDATE_DISMISS_KEY, getUpdateSig(availableUpdateState)); } catch {}
    }
    const homeBanner = document.getElementById("homeUpdateBanner");
    if (homeBanner) homeBanner.style.display = "none";
  });

  async function refreshSyncAndSettings() {
    updateLiveSyncUi(sseConnected);
    try {
      const [info, settings] = await Promise.all([
        api("/api/cooperation/sync/status"),
        api("/api/cooperation/settings"),
      ]);
      applyMcpFeatureUi(Boolean(settings.mcp_enabled));
      applyQueueFeatureUi(settings.queue_enabled !== false);
      applyNewsFeatureUi(settings.news_enabled !== false);
      applyNewsExtraSourcesUi(Boolean(settings.news_extra_sources_enabled));
      applyHostsFeatureUi(settings.hosts_enabled !== false);
      if (settings.ui_language) {
        window.__COOPERATION_I18N__?.syncFromSettings?.(settings.ui_language);
      }
      applyQuotaAlertSettingsUi(null);
      applyAutoUpdateSettingUi(settings.auto_check_updates !== false);
      applyQueueAutomationSettingsUi(settings);
      const gitUrl = info.git_repo_url || info.github_repo_url || "";
      const isGitMode = info.mode === "github" || info.mode === "gitee";
      const providerLabel = info.mode === "gitee" ? "Gitee" : "GitHub";
      document.getElementById("syncPathInput").value = gitUrl;
      document.getElementById("exportDirInput").value = settings.export_dir || "";
      document.getElementById("exportDirInput").placeholder = settings.effective_export_dir || "";
      const cloudVal = document.getElementById("syncCloudStatusVal");
      if (cloudVal) {
        if (isGitMode) {
          cloudVal.textContent = info.exists ? (providerLabel + " 快照已就绪") : (providerLabel + " 已配置 · 尚未推送");
        } else {
          cloudVal.textContent = "Git 仓库未配置 · 尚未推送";
        }
      }
      const cloudLine = document.getElementById("syncCloudLine");
      if (cloudLine) cloudLine.style.display = isGitMode ? "inline" : "none";
      document.getElementById("syncStatusText").textContent = isGitMode
        ? (info.exists
            ? ("上次推送：" + new Date(info.last_modified).toLocaleString())
            : "尚未推送，展开「数据备份与导入」推送快照")
        : "";
      refreshSyncStatusLine();
    } catch (err) {
      const cloudVal = document.getElementById("syncCloudStatusVal");
      if (cloudVal) cloudVal.textContent = "状态检测失败";
      document.getElementById("syncStatusText").textContent = err.message;
    }
  }

  // ===== NATIVE DESKTOP PREFERENCES BRIDGE (MERGED FROM MENUBAR) =====
  const nativePrefsWaiters = new Map();
  window.__onNativeAppPrefsResult = (res) => {
    const reqId = String(res?.reqId || "");
    const waiter = nativePrefsWaiters.get(reqId);
    if (waiter) {
      nativePrefsWaiters.delete(reqId);
      waiter(res);
    }
    if (res && typeof res === "object") applyNativeAppPrefsUi(res);
  };

  function hasNativeAppPrefsBridge() {
    return Boolean(window.webkit?.messageHandlers?.getNativeAppPrefs && window.webkit?.messageHandlers?.setNativeAppPref);
  }

  function applyNativeAppPrefsUi(prefs) {
    const sec = document.getElementById("settingsNativeDesktopSection");
    if (!hasNativeAppPrefsBridge()) {
      if (sec) sec.style.display = "none";
      return;
    }
    if (sec) sec.style.display = "";
    if (!prefs) {
      const axBadge = document.getElementById("settingsNativeAxBadge");
      if (axBadge && lastNativePermPayload && typeof lastNativePermPayload.accessibility === "boolean") {
        axBadge.textContent = lastNativePermPayload.accessibility ? "已授权" : "未授权";
        axBadge.style.color = lastNativePermPayload.accessibility ? "var(--ok)" : "var(--warn, #b56700)";
      }
      return;
    }
    const chkPin = document.getElementById("chkNativePinOnTop");
    if (chkPin && prefs.isPinnedOnTop !== undefined) chkPin.checked = Boolean(prefs.isPinnedOnTop);
    const chkDock = document.getElementById("chkNativeShowDock");
    if (chkDock && prefs.showDockIcon !== undefined) chkDock.checked = Boolean(prefs.showDockIcon);
    const chkLogin = document.getElementById("chkNativeLaunchAtLogin");
    if (chkLogin && prefs.launchAtLogin !== undefined) chkLogin.checked = Boolean(prefs.launchAtLogin);
    const axBadge = document.getElementById("settingsNativeAxBadge");
    if (axBadge) {
      const trusted = prefs.axTrusted !== undefined
        ? Boolean(prefs.axTrusted)
        : (typeof lastNativePermPayload?.accessibility === "boolean" ? lastNativePermPayload.accessibility : null);
      if (trusted !== null) {
        axBadge.textContent = trusted ? "已授权" : "未授权";
        axBadge.style.color = trusted ? "var(--ok)" : "var(--warn, #b56700)";
      }
    }
    const srvBadge = document.getElementById("settingsNativeServerBadge");
    if (srvBadge && prefs.serverStatusText) {
      srvBadge.textContent = String(prefs.serverStatusText);
    }
  }

  function callNativePrefsBridge(handlerName, payload = {}) {
    return new Promise((resolve) => {
      const handler = window.webkit?.messageHandlers?.[handlerName];
      if (!handler) { resolve(null); return; }
      const reqId = "np_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      const timer = setTimeout(() => {
        nativePrefsWaiters.delete(reqId);
        resolve(null);
      }, 4000);
      nativePrefsWaiters.set(reqId, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      try {
        handler.postMessage({ ...payload, reqId });
      } catch {
        clearTimeout(timer);
        nativePrefsWaiters.delete(reqId);
        resolve(null);
      }
    });
  }

  async function refreshNativeAppPrefs() {
    if (!hasNativeAppPrefsBridge()) {
      applyNativeAppPrefsUi(null);
      return;
    }
    applyNativeAppPrefsUi(null);
    const res = await callNativePrefsBridge("getNativeAppPrefs");
    if (res) applyNativeAppPrefsUi(res);
  }

  const bindNativeSwitch = (id, key, label) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("change", async () => {
      const want = Boolean(el.checked);
      const res = await callNativePrefsBridge("setNativeAppPref", { key, value: want });
      if (res && res.ok === false) {
        toast(res.error || (label + "设置失败"));
      } else if (res) {
        toast("✓ 已" + (want ? "开启" : "关闭") + label);
      }
    });
  };
  bindNativeSwitch("chkNativePinOnTop", "isPinnedOnTop", "窗口始终置顶");
  bindNativeSwitch("chkNativeShowDock", "showDockIcon", "在 Dock 中显示图标");
  bindNativeSwitch("chkNativeLaunchAtLogin", "launchAtLogin", "开机自动启动");

  document.getElementById("btnSettingsOpenAx")?.addEventListener("click", () => {
    window.webkit?.messageHandlers?.nativeAppAction?.postMessage({ action: "openAccessibility" });
    startAxPermissionWatch();
  });

  const openSyncModal = () => {
    refreshSyncAndSettings();
    refreshNativeAppPrefs();
    window.__COOPERATION_OPS__?.refreshMcpIdentity?.();
    const dlg = document.getElementById("syncDialog");
    if (dlg && !dlg.open) dlg.showModal();
  };
  window.__openCooperationSettings = openSyncModal;
  window.__openCooperationTab = (tabName) => {
    const dlg = document.getElementById("syncDialog");
    if (dlg?.open) dlg.close();
    const btn = document.querySelector('.tab-btn[data-tab="' + String(tabName || "") + '"]');
    if (!btn) return;
    if (btn.closest("#navSecondaryTabs")) {
      const secondary = document.getElementById("navSecondaryTabs");
      const moreBtn = document.getElementById("navMoreBtn");
      if (secondary?.hidden) {
        secondary.hidden = false;
        if (moreBtn) {
          moreBtn.setAttribute("aria-expanded", "true");
          moreBtn.classList.add("expanded");
          moreBtn.textContent = "|";
          moreBtn.title = "收起会话、提示词、预览与服务器";
          moreBtn.setAttribute("aria-label", "收起更多标签");
        }
      }
    }
    btn.click();
  };
  document.getElementById("btnOpenSync").onclick = openSyncModal;
  const syncPillBtn = document.getElementById("btnSyncPill");
  if (syncPillBtn) syncPillBtn.onclick = openSyncModal;
  document.getElementById("btnExportJson").onclick = () => {
    window.location.href = "/api/cooperation/export";
    toast("正在下载 JSON 备份");
  };
  document.getElementById("importJsonFile").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const res = await api("/api/cooperation/import", {
        method: "POST",
        body: JSON.stringify(JSON.parse(await file.text())),
      });
      toast("导入完成：提示词 " + res.imported.prompts + " / 文件夹 " + res.imported.folders + " / 会话 " + res.imported.conversations);
      loadState();
    } catch (err) {
      toast("导入失败：" + err.message);
    } finally {
      e.target.value = "";
    }
  };
  document.getElementById("importTakeoutFile").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      toast("正在解析 Takeout 历史记录...");
      const res = await api("/api/cooperation/import/takeout", {
        method: "POST",
        body: JSON.stringify({ filename: file.name, content: await file.text() }),
      });
      toast("Takeout 导入完成：已归档 " + res.imported + " 条历史记录");
      loadState();
    } catch (err) {
      toast("Takeout 导入失败：" + err.message);
    } finally {
      e.target.value = "";
    }
  };
  document.getElementById("btnSaveExportDir").onclick = async () => {
    const val = document.getElementById("exportDirInput").value.trim();
    const res = await api("/api/cooperation/settings", {
      method: "POST",
      body: JSON.stringify({ export_dir: val }),
    });
    toast("默认导出目录已更新：" + res.settings.effective_export_dir);
    refreshSyncAndSettings();
  };
  document.getElementById("btnRebuildFts").onclick = async () => {
    const res = await api("/api/cooperation/search/rebuild", { method: "POST" });
    toast("已完成全文索引重建（共 " + res.indexed + " 条会话）");
  };
  document.getElementById("btnOpenDataDir").onclick = async () => {
    try {
      await api("/api/cooperation/open-dir", { method: "POST", body: JSON.stringify({ target: "data" }) });
      toast("已在 Finder 打开 ~/.gemini-cooperation");
    } catch (err) {
      toast("打开失败：" + err.message);
    }
  };
  document.getElementById("btnSyncPush").onclick = async () => {
    const res = await api("/api/cooperation/sync/push", {
      method: "POST",
      body: JSON.stringify({ path: document.getElementById("syncPathInput").value.trim() || undefined }),
    });
    toast("已推送快照（" + res.counts.prompts + " 提示词 / " + res.counts.conversations + " 会话，已保留滚动备份）");
    refreshSyncAndSettings();
  };
  document.getElementById("btnSyncPull").onclick = async () => {
    const res = await api("/api/cooperation/sync/pull", {
      method: "POST",
      body: JSON.stringify({ path: document.getElementById("syncPathInput").value.trim() || undefined }),
    });
    toast("已合并快照（提示词 " + res.imported.prompts + " / 会话 " + res.imported.conversations + "）");
    loadState();
    refreshSyncAndSettings();
  };

  // ===== LOCAL QUOTA STATUS PILL & USAGE BAR POPOVER =====
  let latestQuotaData = null;

  function quotaBarToneClass(pct) {
    const n = Number(pct);
    if (!Number.isFinite(n)) return "";
    if (n <= 15) return "danger";
    if (n <= 40) return "warn";
    return "ok";
  }

  // Reset labels arrive as text like "12月23日18:58" (no year); parse to the next occurrence.
  function resetCountdownText(resetLabel, now = Date.now()) {
    const s = String(resetLabel || "").trim();
    if (!s) return "";
    let target = null;
    const m = s.match(/(\\d{1,2})月(\\d{1,2})日\\s*(\\d{1,2}):(\\d{2})/);
    if (m) {
      const d = new Date(now);
      target = new Date(d.getFullYear(), Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]));
      if (target.getTime() <= now) target.setFullYear(target.getFullYear() + 1);
    } else {
      const t = Date.parse(s.split("/").join("-"));
      if (Number.isFinite(t)) target = new Date(t);
    }
    if (!target) return "";
    let mins = Math.max(0, Math.round((target.getTime() - now) / 60000));
    if (mins <= 0) return "即将重置";
    const days = Math.floor(mins / 1440); mins %= 1440;
    const hours = Math.floor(mins / 60); const minutes = mins % 60;
    if (days > 0) return "还剩 " + days + " 天 " + hours + " 小时";
    if (hours > 0) return "还剩 " + hours + " 小时 " + minutes + " 分钟";
    return "还剩 " + minutes + " 分钟";
  }

  function resetLineHtml(resetLabel) {
    const cd = resetCountdownText(resetLabel);
    return '<div class="card-meta" style="margin-top:2px;">重置时间：' + esc(resetLabel) +
      (cd ? ' <span class="quota-reset-countdown" data-reset-label="' + esc(resetLabel) + '" style="font-variant-numeric:tabular-nums;">· ' + cd + '</span>' : '') + '</div>';
  }

  // Minute tick keeps countdowns fresh; also backfills any reset line
  // rendered without a countdown span (stale DOM / alternate render path).
  function refreshResetCountdowns() {
    document.querySelectorAll(".quota-reset-countdown[data-reset-label]").forEach((el) => {
      const cd = resetCountdownText(el.getAttribute("data-reset-label"));
      if (cd) el.textContent = "· " + cd;
    });
    document.querySelectorAll(".card-meta").forEach((el) => {
      if (el.querySelector(".quota-reset-countdown")) return;
      const m = String(el.textContent || "").match(/重置时间：\\s*(\\d{1,2}月\\d{1,2}日\\s*\\d{1,2}:\\d{2})/);
      if (!m) return;
      const cd = resetCountdownText(m[1]);
      if (!cd) return;
      const span = document.createElement("span");
      span.className = "quota-reset-countdown";
      span.setAttribute("data-reset-label", m[1]);
      span.style.fontVariantNumeric = "tabular-nums";
      span.textContent = " · " + cd;
      el.appendChild(span);
    });
  }
  setInterval(refreshResetCountdowns, 60000);
  setTimeout(refreshResetCountdowns, 1500);

  function renderQuotaPopover(data) {
    const pop = document.getElementById("quotaPopover");
    if (!pop) return;
    if (!data || !data.available) {
      pop.innerHTML = '<div class="card-meta">未检测到本机额度监控服务（:7788）</div>';
      return;
    }
    const pools = Array.isArray(data.pools) ? data.pools : [];
    const poolsHtml = pools.map((p) => {
      const wins = Array.isArray(p.windows) ? p.windows : [];
      let barsHtml = "";
      if (wins.length) {
        barsHtml = wins.map((w) => {
          const pct = Number.isFinite(Number(w.pct)) ? Math.max(0, Math.min(100, Number(w.pct))) : 0;
          const tone = quotaBarToneClass(pct);
          return (
            '<div class="quota-win-row">' +
              '<span style="min-width:62px;">' + esc(w.label || w.kind || "") + '</span>' +
              '<span class="quota-bar-track"><span class="quota-bar-fill ' + tone + '" style="width:' + pct.toFixed(0) + '%;"></span></span>' +
              '<span class="quota-pct-num ' + tone + '" style="min-width:36px;text-align:right;font-weight:700;">' + pct.toFixed(0) + '%</span>' +
            '</div>' +
            (w.reset ? '<div class="quota-pool-sub"><span>' + esc(w.reset) + '</span></div>' : '')
          );
        }).join("");
      } else if (Number.isFinite(Number(p.pct))) {
        const pct = Math.max(0, Math.min(100, Number(p.pct)));
        const tone = quotaBarToneClass(pct);
        barsHtml =
          '<div class="quota-win-row">' +
            '<span class="quota-bar-track"><span class="quota-bar-fill ' + tone + '" style="width:' + pct.toFixed(0) + '%;"></span></span>' +
            '<span class="quota-pct-num ' + tone + '" style="min-width:36px;text-align:right;font-weight:700;">' + pct.toFixed(0) + '%</span>' +
          '</div>';
      }
      return (
        '<div class="quota-pool-row">' +
          '<div class="quota-pool-top">' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(p.title || p.pool) + '</span>' +
            '<span style="color:var(--accent);font-variant-numeric:tabular-nums;flex-shrink:0;">' + esc(p.primary || "") + '</span>' +
          '</div>' +
          barsHtml +
          (p.badge ? '<div class="quota-pool-sub"><span>' + esc(p.badge) + '</span></div>' : '') +
        '</div>'
      );
    }).join("");

    pop.innerHTML =
      '<div class="quota-pop-head">' +
        '<span>📊 本机各模型剩余额度</span>' +
        (data.dashboard_url ? '<a class="link-muted" href="' + esc(data.dashboard_url) + '" target="_blank" rel="noopener">完整面板 ↗</a>' : '') +
      '</div>' +
      (poolsHtml || '<div class="card-meta">' + esc(data.title || data.label) + '</div>');
    window.__COOPERATION_HUD__?.renderQuotaRoutingBanner?.(data);
  }

  const localWakingPools = new Map(); // poolId -> { status, startedAt, finishedAt, message }
  let wakeupTickTimer = null;

  function syncWakeupStatesFromServer(serverStates) {
    if (!serverStates || typeof serverStates !== "object") return;
    const now = Date.now();
    for (const [poolId, st] of Object.entries(serverStates)) {
      if (!st) continue;
      const startedAt = st.started_at ? Date.parse(st.started_at) : now;
      const finishedAt = st.finished_at ? Date.parse(st.finished_at) : 0;
      localWakingPools.set(poolId, {
        status: st.status || "running",
        startedAt: Number.isFinite(startedAt) ? startedAt : now,
        finishedAt: Number.isFinite(finishedAt) ? finishedAt : 0,
        message: st.message || "",
      });
    }
    ensureWakeupTicker();
  }

  function getActiveWakeupState(poolId, serverStates) {
    const now = Date.now();
    const srv = serverStates && serverStates[poolId] ? serverStates[poolId] : null;
    const loc = localWakingPools.get(poolId) || null;
    const st = srv ? {
      status: srv.status,
      startedAt: srv.started_at ? Date.parse(srv.started_at) : (loc?.startedAt || now),
      finishedAt: srv.finished_at ? Date.parse(srv.finished_at) : 0,
      message: srv.message || "",
    } : loc;
    if (!st) return null;
    if (st.status === "running") {
      if (now - st.startedAt > 35000) {
        localWakingPools.delete(poolId);
        return null;
      }
      return st;
    }
    if (st.status === "done" && st.finishedAt && now - st.finishedAt < 18000) {
      return st;
    }
    if (st.status !== "running") {
      localWakingPools.delete(poolId);
    }
    return null;
  }

  function updateRunningWakeButtonsText() {
    let anyRunning = false;
    const now = Date.now();
    document.querySelectorAll("[data-wake-pool]").forEach((btn) => {
      const poolId = btn.dataset.wakePool || "";
      const st = localWakingPools.get(poolId);
      if (st && st.status === "running") {
        anyRunning = true;
        const sec = Math.max(0.1, (now - st.startedAt) / 1000).toFixed(1);
        btn.disabled = true;
        btn.textContent = "唤醒中 " + sec + "s…";
      }
    });
    if (!anyRunning && wakeupTickTimer) {
      clearInterval(wakeupTickTimer);
      wakeupTickTimer = null;
    }
  }

  function ensureWakeupTicker() {
    let anyRunning = false;
    for (const st of localWakingPools.values()) {
      if (st && st.status === "running") { anyRunning = true; break; }
    }
    if (anyRunning && !wakeupTickTimer) {
      wakeupTickTimer = setInterval(updateRunningWakeButtonsText, 200);
    } else if (!anyRunning && wakeupTickTimer) {
      clearInterval(wakeupTickTimer);
      wakeupTickTimer = null;
    }
  }

  const QUOTA_FOLD_KEY = "gemini_cooperation_quota_folds_v3";
  let commonFoldOpenState = false;
  // Signature of the stale-channel set the user manually collapsed;
  // a different stale set re-expands the health strip automatically.
  let healthStaleDismissedSig = "";
  function readQuotaFoldMap() {
    try { return JSON.parse(localStorage.getItem(QUOTA_FOLD_KEY) || "{}") || {}; } catch { return {}; }
  }
  function getQuotaFoldOpen(foldId, defaultOpen = false) {
    const m = readQuotaFoldMap();
    return Object.prototype.hasOwnProperty.call(m, foldId) ? Boolean(m[foldId]) : Boolean(defaultOpen);
  }
  function setQuotaFoldOpen(foldId, isOpen) {
    try {
      const m = readQuotaFoldMap();
      m[foldId] = Boolean(isOpen);
      localStorage.setItem(QUOTA_FOLD_KEY, JSON.stringify(m));
    } catch {}
  }

  const syncHeaderHeightVar = () => {
    const h = document.querySelector("header")?.getBoundingClientRect()?.height;
    if (h && h > 20) document.documentElement.style.setProperty("--header-h", Math.ceil(h) + "px");
  };
  syncHeaderHeightVar();
  window.addEventListener("resize", syncHeaderHeightVar);

  function revealQuotaProvidersRoot() {
    const pr = document.getElementById("providersRoot");
    if (pr && pr.style.display === "none") pr.style.display = "";
  }

  function saveQuotaLocalCache(data) {
    if (!data || typeof data !== "object") return;
    try {
      const copy = { ...data, quota_notifications: [], quota_notification_deliveries: [] };
      localStorage.setItem("gc_quota_cache_v1", JSON.stringify(copy));
    } catch {}
  }

  function hydrateQuotaFromLocalCache() {
    try {
      const raw = localStorage.getItem("gc_quota_cache_v1");
      if (!raw) return false;
      const cached = JSON.parse(raw);
      if (cached && typeof cached === "object" && cached.account) {
        latestQuotaData = cached;
        renderQuotaDashboard(cached);
        return true;
      }
    } catch {}
    return false;
  }

  function renderQuotaDashboard(data) {
    const root = document.getElementById("quotaDashboardRoot");
    if (!root) return;
    if (data?.wakeup_states) {
      syncWakeupStatesFromServer(data.wakeup_states);
    }
    if (!data) {
      root.innerHTML = '<div class="empty">正在加载额度总览…</div>';
      return;
    }

    const acct = data.account || { id: "default", label: "", tier: "未识别方案", tier_code: "unknown", tier_detected: false, detected_tier: "", tier_override: "auto", email: "", is_live: true };
    const accountsSummary = Array.isArray(data.accounts_summary) ? data.accounts_summary : [];
    const recommendedAccountId = data.recommended_account_id || "";
    const advice = data.routing_advice || null;
    const agyPools = Array.isArray(data.agy_pools) && data.agy_pools.length
      ? data.agy_pools
      : (Array.isArray(data.pools) ? data.pools.filter((p) => p.pool === "agy_gemini_weekly" || p.pool === "agy_claude_5h") : []);
    const gemApp = data.gemini_app || null;
    const commonList = Array.isArray(data.entitlements)
      ? data.entitlements
      : (Array.isArray(data.pro_entitlements) ? data.pro_entitlements : []);
    const exclusiveList = Array.isArray(data.exclusive_entitlements) ? data.exclusive_entitlements : [];
    const fetchedStr = data.fetched_at
      ? new Date(data.fetched_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "";

    const quotaToneFor = (pct, accent = "ok") => {
      const base = quotaBarToneClass(pct);
      if (base !== "ok") return base;
      if (accent === true || accent === "purple") return "purple";
      if (accent === "green") return "green";
      return "ok";
    };

    const renderBar = (pct, accent = "ok") => {
      const safe = Math.max(0, Math.min(100, Number(pct)));
      const tone = quotaToneFor(safe, accent);
      const trackCls = tone === "danger" ? " is-danger" : (tone === "warn" ? " is-warn" : "");
      return '<div class="quota-bar-lg' + trackCls + '"><div class="quota-bar-fill ' + tone + '" style="width:' + safe.toFixed(1) + '%;"></div></div>';
    };

    const fmtInkBadge = (raw) => {
      const s = String(raw || "");
      const m = s.match(/^(🟢|⚪|🔵|🔴|🟠|🟡|🔒)\s*/);
      if (!m) return esc(s);
      const cls = m[1] === "🟢" ? "ok" : (m[1] === "🔴" ? "danger" : (m[1] === "🟠" || m[1] === "🟡" || m[1] === "🔒" ? "warn" : (m[1] === "🔵" ? "accent" : "")));
      return '<span class="ink-dot' + (cls ? (' ' + cls) : '') + '"></span>' + esc(s.slice(m[0].length));
    };

    const renderUsedBar = (usedPct) => {
      const safe = Math.max(0, Math.min(100, Number(usedPct)));
      const tone = safe >= 85 ? "danger" : (safe >= 60 ? "warn" : "ok");
      const trackCls = tone === "danger" ? " is-danger" : (tone === "warn" ? " is-warn" : "");
      return '<div class="quota-bar-lg' + trackCls + '"><div class="quota-bar-fill ' + tone + '" style="width:' + safe.toFixed(1) + '%;"></div></div>';
    };

    const curOverride = acct.tier_override || "auto";
    const detectedLbl = acct.detected_tier || acct.tier || "Google AI Pro";

    const accountOptionsHtml = accountsSummary.length
      ? accountsSummary.map((a) => {
          const prefix = a.is_live ? "● " : "○ ";
          const suffix = a.is_live ? " · 当前登录" : "";
          return '<option value="' + esc(a.id) + '"' + (a.id === acct.id ? ' selected' : '') + '>' + esc(prefix + a.display_name + suffix) + '</option>';
        }).join("")
      : '<option value="' + esc(acct.id || "default") + '" selected>' + esc(acct.email || "当前账号") + '</option>';

    const fetchedIso = data?.fetched_at || acct.snapshot_at || "";
    const fetchedMs = fetchedIso ? Date.parse(fetchedIso) : NaN;
    const ageSec = Number.isFinite(fetchedMs) ? Math.max(0, Math.floor((Date.now() - fetchedMs) / 1000)) : null;
    const staleThresholdSec = 180;
    const isStale = ageSec !== null && ageSec >= staleThresholdSec;
    const ageLabel = ageSec === null
      ? ""
      : ageSec < 60
        ? (ageSec + "s 前")
        : ageSec < 3600
          ? (Math.floor(ageSec / 60) + "m 前")
          : (Math.floor(ageSec / 3600) + "h 前");

    const liveStatusBadge = isStale
      ? '<span class="tag-quiet" style="border-color:var(--warn,#d97706);color:var(--warn,#d97706);" title="超过 3 分钟未同步，快照可能已过期"><span class="ink-dot warn"></span>可能已过期' + (ageLabel ? (' · ' + esc(ageLabel)) : '') + '</span>'
      : (acct.is_live
        ? '<span class="tag-quiet"><span class="ink-dot ok"></span>当前登录</span>'
        : '<span class="tag-quiet"><span class="ink-dot"></span>历史快照' + (ageLabel ? (' · ' + esc(ageLabel)) : '') + '</span>');

    // 1. Minimalist Hero Strip: Current Account + Auto-Refresh Status (zero manual sync / config buttons)
    const acctDisplay = acct.label || acct.email || "当前登录账号";
    const accountChipHtml = accountsSummary.length >= 2
      ? '<select id="quotaAccountSelect" class="quota-account-select acct-maskable" aria-label="切换查看账号">' + accountOptionsHtml + '</select>'
      : '<span class="card-meta acct-maskable" style="font-weight:500;color:var(--text);">' + esc(acctDisplay) + '</span>';

    const tierChipHtml = acct.tier_detected
      ? '<span class="quota-tier-badge" title="根据当前登录账号自动识别">' + esc(acct.tier) + '</span>'
      : '<select id="quotaTierSelect" class="quota-tier-select" aria-label="选择当前账号套餐">' +
          '<option value="auto"' + (curOverride === "auto" ? ' selected' : '') + '>未识别方案（自动）</option>' +
          '<option value="free"' + (curOverride === "free" ? ' selected' : '') + '>Google AI Free</option>' +
          '<option value="pro"' + (curOverride === "pro" ? ' selected' : '') + '>Google AI Pro</option>' +
          '<option value="ultra"' + (curOverride === "ultra" ? ' selected' : '') + '>Google AI Ultra</option>' +
        '</select>';

    const heroHtml =
      '<div class="quota-hero">' +
        '<div class="quota-hero-left">' +
          '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
            tierChipHtml +
            accountChipHtml +
            liveStatusBadge +
            '<button id="btnAddMoreAccountInline" class="btn xs" type="button" title="添加或管理多个 Google 账号">+ 添加账号</button>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
          '<span class="tag-quiet" style="font-variant-numeric:tabular-nums;' + (isStale ? 'border-color:var(--warn,#d97706);color:var(--warn,#d97706);' : '') + '"><span class="ink-dot ' + (isStale ? 'warn' : 'ok') + '"></span>' + (isStale ? '数据可能已过期' : '自动刷新 · 5s / App 15s') + (fetchedStr ? (' · ' + esc(fetchedStr)) : '') + '</span>' +
        '</div>' +
      '</div>';

    // 1.5 Collapsible Multi-Account Comparison Bar
    const fmtRemPill = (label, pct) => {
      if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) {
        return '<span class="quota-acct-pill">' + label + ' --</span>';
      }
      const n = Number(pct);
      const cls = n >= 60 ? "good" : (n >= 25 ? "warn" : "bad");
      return '<span class="quota-acct-pill ' + cls + '">' + label + ' ' + n.toFixed(0) + '%</span>';
    };
    const fmtUsedPill = (label, usedPct) => {
      if (usedPct === null || usedPct === undefined || !Number.isFinite(Number(usedPct))) {
        return '<span class="quota-acct-pill">' + label + ' 未同步</span>';
      }
      const n = Number(usedPct);
      const cls = n < 60 ? "good" : (n < 85 ? "warn" : "bad");
      return '<span class="quota-acct-pill ' + cls + '">' + label + ' ' + n + '%</span>';
    };

    let compareHtml = "";
    if (accountsSummary.length >= 2) {
      const recObj = accountsSummary.find((a) => a.id === recommendedAccountId);
      const rowsHtml = accountsSummary.map((a) => {
        const isBest = Boolean(recommendedAccountId && a.id === recommendedAccountId);
        return (
          '<div class="quota-acct-row' + (a.is_active ? ' active' : '') + '" data-switch-acct="' + esc(a.id) + '" title="点击切换到此账号详情">' +
            '<div class="quota-acct-left">' +
              '<span class="ink-dot ' + (a.is_live ? 'ok' : '') + '"></span>' +
              '<span class="quota-acct-name">' + esc(a.display_name) + '</span>' +
              '<span class="tag-quiet">' + esc(a.tier.replace(/^Google AI\\s+/i, "")) + '</span>' +
              (isBest ? '<span class="tag-quiet" style="color:var(--q-ok);">余量最足</span>' : '') +
            '</div>' +
            '<div class="quota-acct-metrics">' +
              fmtRemPill("AGY Gem", a.agy_gemini_pct) +
              fmtRemPill("AGY Claude", a.agy_claude_pct) +
              fmtUsedPill("App 已用", a.gem_current_used_pct) +
              (!a.is_live
                ? '<button class="quota-acct-del-btn" type="button" data-del-acct="' + esc(a.id) + '" title="删除此账号档案" aria-label="删除此账号">×</button>'
                : '') +
            '</div>' +
          '</div>'
        );
      }).join("");
      const compareOpenAttr = getQuotaFoldOpen("compare", false) ? " open" : "";
      compareHtml =
        '<details class="quota-compare-fold" data-quota-fold="compare"' + compareOpenAttr + '>' +
          '<summary>' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>多账号余量对比（' + accountsSummary.length + ' 个账号）</span></span>' +
            '<span class="card-meta">' + (recObj ? ('推荐优先使用：' + esc(recObj.label || recObj.email || recObj.id)) : '点击任意账号切换详情') + '</span>' +
          '</summary>' +
          '<div class="quota-acct-list">' + rowsHtml + '</div>' +
        '</details>';
    } else {
      compareHtml = "";
    }

    // Desktop push is decided server-side by the quota alert engine
    // (tier crossing / cooldown / re-arm, persisted). Only if server
    // delivery failed do we fall back to the native app notification
    // bridge, so the user never gets the same alert twice.
    if (Array.isArray(data.quota_notifications) && data.quota_notifications.length
      && window.webkit?.messageHandlers?.notifyLowQuota) {
      const deliveries = Array.isArray(data.quota_notification_deliveries)
        ? data.quota_notification_deliveries
        : [];
      data.quota_notifications.forEach((note, idx) => {
        if (!deliveries[idx]?.ok) {
          try {
            window.webkit.messageHandlers.notifyLowQuota.postMessage({ title: note.title, body: note.body });
          } catch {}
        }
      });
    }

    // 2. Section 1: Antigravity Live / Archived Dual-Window Pools (with 待唤醒 pill + collapsible 子模型明细)
    const agySectionMeta = acct.is_live
      ? "5h 滚动 + 7d 周池"
      : (acct.snapshot_at ? ("历史快照 · " + new Date(acct.snapshot_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })) : "尚未采集此账号快照");
    const hasIdleWindow = agyPools.some((p) => Array.isArray(p.windows) && p.windows.some((w) => w.idle_unstarted && w.kind === "5h" && Number(w.pct) >= 100));
    const agyCardsHtml = agyPools.length
      ? agyPools.map((p, poolIdx) => {
          const wins = Array.isArray(p.windows) ? p.windows : [];
          const fams = Array.isArray(p.families) ? p.families : [];
          const winRows = wins.map((w, winIdx) => {
            const pct = Number.isFinite(Number(w.pct)) ? Number(w.pct) : 0;
            const wakeSt = acct.is_live ? getActiveWakeupState(p.pool || "", data.wakeup_states) : null;
            const wakeBtnLabel = wakeSt?.status === "running"
              ? ("唤醒中 " + Math.max(0.1, (Date.now() - wakeSt.startedAt) / 1000).toFixed(1) + "s…")
              : (wakeSt?.status === "done" ? "✓ 已唤醒" : "一键唤醒");
            const wakeBtnDisabled = wakeSt && (wakeSt.status === "running" || wakeSt.status === "done");
            const isClaudePool = /claude|oss/i.test(String(p.pool || ""));
            const isTrulyIdle5h = Boolean(w.idle_unstarted && w.kind === "5h" && pct >= 100);
            const showIdleBadge = !isClaudePool && isTrulyIdle5h;
            const showWakeBtn = acct.is_live && !isClaudePool && (isTrulyIdle5h || wakeSt?.status === "running");
            const idlePill = (showIdleBadge || showWakeBtn)
              ? (
                  (showIdleBadge ? '<span class="quota-idle-pill" title="首次提问后自动启动 5 小时滚动计时">待唤醒</span>' : '') +
                  (showWakeBtn
                    ? '<button class="btn xs ' + (wakeBtnDisabled ? '' : 'primary') + '" type="button" data-wake-pool="' + esc(p.pool || "") + '" data-wake-title="' + esc(p.title || p.pool || "") + '"' + (wakeBtnDisabled ? ' disabled' : '') + ' style="margin-left:6px;padding:1px 7px;font-size:11px;line-height:1.5;font-variant-numeric:tabular-nums;" title="通过本机 agy 发送极轻探测，立即启动该池 5 小时滚动计时">' + esc(wakeBtnLabel) + '</button>'
                    : '')
                )
              : '';
            const resetText = (isClaudePool && (isTrulyIdle5h || String(w.reset || "").includes("待唤醒")))
              ? "5h 滚动周期（满额）"
              : String(w.reset || "");
            const winAccent = isClaudePool
              ? (winIdx % 2 === 0 ? "purple" : "green")
              : (winIdx % 2 === 0 ? "ok" : "green");
            const pctTone = quotaToneFor(pct, winAccent);
            return (
              '<div class="quota-win-block">' +
                '<div class="quota-win-meta">' +
                  '<span>' + esc(w.label || w.kind) + idlePill + '</span>' +
                  '<strong class="quota-pct-num ' + pctTone + '">' + pct.toFixed(1) + '%</strong>' +
                '</div>' +
                renderBar(pct, winAccent) +
                (resetText ? '<div class="card-meta" style="margin-top:2px;">' + esc(resetText) + '</div>' : '') +
              '</div>'
            );
          }).join("");
          const familiesFoldHtml = fams.length
            ? '<details class="quota-families-fold">' +
                '<summary><span>包含子模型（' + fams.length + '）</span><span>▾</span></summary>' +
                '<div class="quota-chip-row" style="margin-top:6px;">' +
                  fams.map((f) => '<span class="tag-quiet">' + esc(f) + '</span>').join("") +
                '</div>' +
              '</details>'
            : '';
          return (
            '<div class="quota-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(p.title || p.pool) + '</span>' +
                '<span class="tag-quiet">' + fmtInkBadge(acct.is_live ? (p.badge || "官方直连") : "历史快照") + '</span>' +
              '</div>' +
              winRows +
              familiesFoldHtml +
              (p.detail ? '<div class="quota-card-foot">' + esc(p.detail.split("·").slice(2).join("·").trim() || p.detail) + '</div>' : '') +
            '</div>'
          );
        }).join("")
      : '<div class="quota-card"><div class="card-meta">' + (acct.is_live ? '暂未连上 Antigravity 本地遥测（请确认 Antigravity 已登录运行，或点击右上角刷新）' : '该账号尚无 Antigravity 快照。在 Antigravity 登录此账号后点击「刷新额度」即可自动归档。') + '</div></div>';

    // 3. Section 2: Gemini.app Official Dual-Window Usage (当前用量 + 每周限额) + Local Activity Stats
    let gemAppHtml = "";
    if (gemApp) {
      const usedToday = Number(gemApp.turns_today || 0);
      const hasCur = gemApp.current_used_pct !== null && gemApp.current_used_pct !== undefined && Number.isFinite(Number(gemApp.current_used_pct));
      const hasWk = gemApp.weekly_used_pct !== null && gemApp.weekly_used_pct !== undefined && Number.isFinite(Number(gemApp.weekly_used_pct));
      const officialSynced = Boolean(gemApp.official_synced && (hasCur || hasWk));
      const syncedAtStr = gemApp.official_synced_at
        ? new Date(gemApp.official_synced_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
        : "";

      const gemCurUsedVal = hasCur ? Number(gemApp.current_used_pct) : null;
      const gemIsIdle = Boolean(officialSynced && hasCur && gemCurUsedVal === 0 && Number(gemApp.turns_5h || 0) === 0);
      const gemWakeSt = getActiveWakeupState("__gemini_app__", null);
      const showGemWakeBtn = gemIsIdle || gemWakeSt?.status === "running";
      const gemWakeLabel = gemWakeSt?.status === "running"
        ? ("唤醒中 " + Math.max(0.1, (Date.now() - gemWakeSt.startedAt) / 1000).toFixed(1) + "s…")
        : (gemWakeSt?.status === "done" ? "✓ 已唤醒" : "一键唤醒");
      const gemWakeDisabled = Boolean(gemWakeSt && (gemWakeSt.status === "running" || gemWakeSt.status === "done"));

      let officialBlocksHtml = "";
      if (officialSynced) {
        if (hasCur) {
          const curUsed = gemCurUsedVal;
          const curRem = Math.max(0, Math.round((100 - curUsed) * 10) / 10);
          const gemIdlePill = gemIsIdle
            ? '<span class="quota-idle-pill" title="点击右上角「一键唤醒」或首次提问后启动 5 小时滚动计时">待唤醒</span>'
            : '';
          const curTone = quotaToneFor(curRem, "ok");
          officialBlocksHtml +=
            '<div class="quota-win-block">' +
              '<div class="quota-win-meta">' +
                '<span>当前用量（5h 滚动窗口）' + gemIdlePill + '</span>' +
                '<strong class="quota-pct-num ' + curTone + '">剩余 ' + curRem + '% <span class="card-meta" style="font-weight:500;">(已用 ' + curUsed + '%)</span></strong>' +
              '</div>' +
              renderBar(curRem, "ok") +
              (gemApp.current_reset ? resetLineHtml(gemApp.current_reset) : '') +
            '</div>';
        }
        if (hasWk) {
          const wkUsed = Number(gemApp.weekly_used_pct);
          const wkRem = Math.max(0, Math.round((100 - wkUsed) * 10) / 10);
          const wkTone = quotaToneFor(wkRem, "purple");
          officialBlocksHtml +=
            '<div class="quota-win-block" style="margin-top:6px;padding-top:6px;border-top:1px solid color-mix(in srgb, var(--border) 65%, transparent);">' +
              '<div class="quota-win-meta">' +
                '<span>每周限额</span>' +
                '<strong class="quota-pct-num ' + wkTone + '">剩余 ' + wkRem + '% <span class="card-meta" style="font-weight:500;">(已用 ' + wkUsed + '%)</span></strong>' +
              '</div>' +
              renderBar(wkRem, "purple") +
              (gemApp.weekly_reset ? resetLineHtml(gemApp.weekly_reset) : '') +
            '</div>';
        }
        if (gemApp.ai_credits_remaining !== null && gemApp.ai_credits_remaining !== undefined) {
          officialBlocksHtml +=
            '<div class="card-meta" style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;">' +
              '<span>AI 点数余量：<strong>' + esc(gemApp.ai_credits_remaining) + '</strong></span>' +
              (gemApp.updated_label ? '<span>' + esc(gemApp.updated_label) + '</span>' : '') +
            '</div>';
        }
      } else {
        officialBlocksHtml =
          '<div class="quota-card-foot" style="padding:6px 8px;border-radius:8px;background:var(--panel-2);">' +
            '正在等待后台自动同步官方双周期百分比（支持 Gemini Web 扩展静默同步或 Gemini.app 后台自动读取）。' +
          '</div>';
      }

      const sc = gemApp.silent_channel || {};
      const scText = sc.label || "后台自动同步（A 优先 → B 备选）";
      const gemAppOpenAttr = getQuotaFoldOpen("gemapp", true) ? " open" : "";
      gemAppHtml =
        '<details class="quota-section-fold" data-quota-fold="gemapp"' + gemAppOpenAttr + '>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Gemini App 官方双周期用量</span></span>' +
            '<span class="card-meta">' + esc(scText) + (syncedAtStr ? (' · ' + esc(syncedAtStr)) : '') + '</span>' +
          '</summary>' +
          '<div class="quota-section-fold-body">' +
            '<div class="quota-card quota-gem-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(gemApp.title) + '</span>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
                  '<span class="tag-quiet">' + fmtInkBadge(gemApp.badge || "") + '</span>' +
                  (showGemWakeBtn
                    ? '<button id="btnWakeGeminiApp" class="btn xs' + (gemIsIdle && !gemWakeDisabled ? ' primary' : '') + '" type="button" data-wake-pool="__gemini_app__"' + (gemWakeDisabled ? ' disabled' : '') + ' style="font-variant-numeric:tabular-nums;" title="向 Gemini.app 新对话发送极轻消息 Hi，立即启动 5 小时滚动窗口计时并自动刷新额度">' + esc(gemWakeLabel) + '</button>'
                    : '') +
                '</div>' +
              '</div>' +
              officialBlocksHtml +
              '<div class="card-meta" style="margin-top:4px;padding-top:6px;border-top:1px solid color-mix(in srgb, var(--border) 55%, transparent);">本地提问次数统计（自动统计）</div>' +
              '<div class="quota-stat-strip">' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + usedToday + '</div><div class="quota-stat-lbl">今日提问</div></div>' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + Number(gemApp.turns_5h || 0) + '</div><div class="quota-stat-lbl">近 5 小时</div></div>' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + Number(gemApp.turns_7d || 0) + '</div><div class="quota-stat-lbl">近 7 天</div></div>' +
                '<div class="quota-stat-cell"><div class="quota-stat-val">' + Number(gemApp.turns_30d || 0) + '</div><div class="quota-stat-lbl">近 30 天</div></div>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</details>';
    }

    // 3.2 Inline Quota Usage Alert Panel (Model Multi-Select + 5h/Weekly Pool + Per-Pool Single Threshold)
    const notifyCfg = (data.quota_config && data.quota_config.notify) || {
      enabled: true,
      threshold_pct: 20,
      thresholds_pct: [20],
      pool_thresholds_pct: {},
      selected_pools: [],
      window_mode: "both",
    };
    const alertEnabled = notifyCfg.enabled !== false;
    const alertThreshold = Number.isFinite(Number(notifyCfg.threshold_pct))
      ? Number(notifyCfg.threshold_pct)
      : (Array.isArray(notifyCfg.thresholds_pct) && Number.isFinite(Number(notifyCfg.thresholds_pct[0]))
        ? Number(notifyCfg.thresholds_pct[0])
        : 20);
    const poolThresholdsMap = (notifyCfg.pool_thresholds_pct && typeof notifyCfg.pool_thresholds_pct === "object")
      ? notifyCfg.pool_thresholds_pct
      : {};
    const balanceThresholdsMap = (notifyCfg.balance_thresholds && typeof notifyCfg.balance_thresholds === "object")
      ? notifyCfg.balance_thresholds
      : {};
    const poolWindowModesMap = (notifyCfg.pool_window_modes && typeof notifyCfg.pool_window_modes === "object")
      ? notifyCfg.pool_window_modes
      : {};
    const selectedAlertPools = Array.isArray(notifyCfg.selected_pools) ? notifyCfg.selected_pools : [];
    const selectedAlertSet = new Set(selectedAlertPools);
    const alertWinMode = notifyCfg.window_mode === "5h" || notifyCfg.window_mode === "weekly" ? notifyCfg.window_mode : "both";
    const getPoolWinMode = (poolId) => {
      const m = poolWindowModesMap[poolId];
      return m === "5h" || m === "weekly" || m === "both" ? m : alertWinMode;
    };
    const extActiveLowAlerts = window.__GC_PROVIDERS_STATE__?.getActiveLowAlerts?.() || [];
    const activeLowAlerts = (Array.isArray(data.low_alerts) ? data.low_alerts : []).concat(extActiveLowAlerts);
    const googleAcctShort = String(acct.label || acct.email || "").trim();

    const modelOptions = [
      { id: "agy_gemini_weekly", brandId: "builtin_antigravity", title: "Antigravity 额度", short: "Antigravity", sub: googleAcctShort || "Neon / Carbon / Hydrogen", mode: "pct", alertable: true, maskSub: Boolean(googleAcctShort) },
      { id: "agy_claude_5h", brandId: "builtin_agy_claude_5h", title: "AGY 内置 Claude 5.5 / OSS 池", short: "AGY Claude", sub: "Antigravity 额度 · 非 Claude 官网", mode: "pct", alertable: true },
      { id: "gemini_app", brandId: "builtin_gemini_app", title: "Gemini App", short: "Gemini App", sub: googleAcctShort || "客户端 / 网页", mode: "pct", alertable: true, maskSub: Boolean(googleAcctShort) },
    ];
    for (const p of agyPools) {
      if (p && p.pool && !modelOptions.some((m) => m.id === p.pool)) {
        modelOptions.push({
          id: p.pool,
          title: p.title || p.pool,
          short: p.title || p.pool,
          sub: Array.isArray(p.families) && p.families.length ? p.families.slice(0, 2).join(" / ") : "自定义池",
          mode: "pct",
          alertable: true,
        });
      }
    }
    const extAlertModels = window.__GC_PROVIDERS_STATE__?.getAlertModels?.() || [];
    for (const em of extAlertModels) {
      if (em && em.id && !modelOptions.some((m) => m.id === em.id)) {
        modelOptions.push(em);
      }
    }

    const getPoolAlertPct = (poolId) => {
      const v = Number(poolThresholdsMap[poolId]);
      return Number.isFinite(v) ? v : alertThreshold;
    };
    const getPoolAlertBalance = (poolId) => {
      const v = Number(balanceThresholdsMap[poolId]);
      return Number.isFinite(v) ? v : 10;
    };
    const pctModels = modelOptions.filter((m) => m.alertable && m.mode === "pct");
    const balModels = modelOptions.filter((m) => m.alertable && m.mode === "balance");
    const poolPctValues = pctModels.map((m) => getPoolAlertPct(m.id));
    const allPoolsSamePct = poolPctValues.length > 0 && poolPctValues.every((v) => v === poolPctValues[0]);
    const thresholdSummaryText = !poolPctValues.length
      ? (alertThreshold + "%")
      : (allPoolsSamePct ? (poolPctValues[0] + "%") : (poolPctValues.slice(0, 4).join("% / ") + (poolPctValues.length > 4 ? "%…" : "%")));

    const winModeText = alertWinMode === "5h" ? "5h 滚动池" : (alertWinMode === "weekly" ? "Weekly 周池" : "5h + Weekly 双池");
    const alertSummaryMeta = !alertEnabled
      ? "已关闭"
      : ((selectedAlertPools.length === 0 ? "全部模型" : ("已选 " + selectedAlertPools.length + " 项"))
          + " · " + winModeText + " · " + thresholdSummaryText);
    const alertHeaderBadge = activeLowAlerts.length > 0
      ? '<span class="tag-quiet" style="color:var(--danger);border-color:var(--danger-border);background:var(--danger-soft);">当前触发 ' + activeLowAlerts.length + ' 项告警</span>'
      : '<span class="card-meta">' + esc(alertSummaryMeta) + '</span>';

    const alertIconHtml = (m) => {
      if (typeof window.__gcProvBrandIconHtml === "function") {
        return window.__gcProvBrandIconHtml(m.brandId || m.providerId || m.id, m.title, "sm");
      }
      return '<span class="quota-alert-model-dot" aria-hidden="true"></span>';
    };

    const alertModelRowsHtml = modelOptions.map((m) => {
      const isSelected = m.alertable && (selectedAlertPools.length === 0 || selectedAlertSet.has(m.id));
      const titleHtml = m.maskAccount && m.accountLabel
        ? (esc(m.title.replace(" · " + m.accountLabel, "")) + ' · <span class="acct-maskable">' + esc(m.accountLabel) + '</span>')
        : esc(m.title);
      const subCls = "quota-alert-row-sub" + (m.maskSub ? " acct-maskable" : "");
      if (!m.alertable) {
        return (
          '<div class="quota-alert-model-row is-disabled" title="' + esc(m.unavailableReason || "暂无实时额度数据，暂不可告警") + '">' +
            '<div class="quota-alert-row-left">' +
              alertIconHtml(m) +
              '<div class="quota-alert-row-info">' +
                '<div class="quota-alert-row-name">' + titleHtml + '</div>' +
                '<div class="' + subCls + '">' + esc(m.unavailableReason || "暂无实时数据") + '</div>' +
              '</div>' +
            '</div>' +
            '<span class="tag-quiet">暂不可告警</span>' +
          '</div>'
        );
      }
      const isWeeklyOnly = m.providerId === "muse";
      const curWin = getPoolWinMode(m.id);
      const winCtrlHtml = m.mode === "balance"
        ? '<span class="tag-quiet">余额</span>'
        : (isWeeklyOnly
          ? '<span class="tag-quiet">周池</span>'
          : '<div class="style-seg quota-alert-win-seg" role="group" aria-label="' + esc(m.title) + ' 监控窗口">' +
              '<button type="button" class="style-seg-btn' + (curWin === "5h" ? " active" : "") + '" data-alert-pool-win-pid="' + esc(m.id) + '" data-alert-pool-win="5h">5h</button>' +
              '<button type="button" class="style-seg-btn' + (curWin === "weekly" ? " active" : "") + '" data-alert-pool-win-pid="' + esc(m.id) + '" data-alert-pool-win="weekly">周</button>' +
              '<button type="button" class="style-seg-btn' + (curWin === "both" ? " active" : "") + '" data-alert-pool-win-pid="' + esc(m.id) + '" data-alert-pool-win="both">双池</button>' +
            '</div>');
      const curSym = m.currency === "USD" ? "$" : (m.currency === "CNY" ? "¥" : (m.currency || "¥"));
      const threshCtrlHtml = m.mode === "balance"
        ? '<label class="quota-alert-pool-item" title="' + esc(m.title) + ' 余额阈值（按金额告警，非百分比）">' +
            '<span>' + esc(curSym) + '</span>' +
            '<input class="quota-alert-pct-input" data-alert-balance-threshold="' + esc(m.id) + '" type="number" min="0.1" max="100000" step="1" value="' + getPoolAlertBalance(m.id) + '" aria-label="' + esc(m.title) + ' 余额告警阈值" />' +
          '</label>'
        : '<label class="quota-alert-pool-item" title="' + esc(m.title) + ' · 按 ⇧↵ 可将当前数值一键同步到全部百分比池">' +
            '<input class="quota-alert-pct-input" data-alert-pool-threshold="' + esc(m.id) + '" type="number" min="1" max="80" step="1" value="' + getPoolAlertPct(m.id) + '" aria-label="' + esc(m.title) + ' 告警阈值比例" />' +
            '<span>%</span>' +
          '</label>';
      return (
        '<div class="quota-alert-model-row' + (isSelected ? '' : ' is-off') + '">' +
          '<button type="button" class="quota-alert-row-toggle' + (isSelected ? ' is-on' : '') + '" data-alert-pool="' + esc(m.id) + '" aria-pressed="' + (isSelected ? 'true' : 'false') + '" title="点击开启或关闭此模型告警">' +
            '<span class="quota-alert-row-check" aria-hidden="true">' + (isSelected ? '✓' : '') + '</span>' +
            alertIconHtml(m) +
            '<div class="quota-alert-row-info">' +
              '<div class="quota-alert-row-name">' + titleHtml + '</div>' +
              '<div class="' + subCls + '">' + esc(m.sub) + '</div>' +
            '</div>' +
          '</button>' +
          '<div class="quota-alert-row-ctrls">' +
            winCtrlHtml +
            threshCtrlHtml +
          '</div>' +
        '</div>'
      );
    }).join("");

    let alertFootHtml = "";
    if (!alertEnabled) {
      alertFootHtml = '<div class="quota-card-foot">低额度自动推送已关闭，不会推送桌面通知（默认开启，可随时打开）。</div>';
    } else if (activeLowAlerts.length > 0) {
      alertFootHtml =
        '<div class="quota-alert-active-list">' +
          activeLowAlerts.map((al) =>
            '<div><strong>• ' + esc(al.title) + '</strong>：' + esc(al.body || "") + '</div>'
          ).join("") +
        '</div>';
    } else {
      alertFootHtml = '<div class="quota-card-foot">' + (selectedAlertPools.length === 0
        ? '默认监控<strong>全部可告警模型</strong>（按模型独立选择 5h / 周 / 双池与阈值；点击左侧模型可单独开关）'
        : '已勾选监控 <strong>' + selectedAlertPools.length + '</strong> 个模型，剩余跌破对应阈值时推送桌面通知，恢复后自动重新武装。')
        + '</div>';
    }

    const quotaAlertCardHtml =
      '<div class="quota-alert-card" style="display:flex;flex-direction:column;gap:10px;">' +
        '<div class="quota-alert-row">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="quota-card-title" style="font-size:13px;">低额度桌面通知告警</div>' +
            '<div class="card-meta">按模型独立选择监控窗口与阈值（同步自额度页）</div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">' +
            '<button id="btnTestQuotaAlertInline" class="btn xs" type="button">测试告警</button>' +
            '<label class="hig-switch" aria-label="开启用量低余量桌面告警">' +
              '<input id="chkQuotaAlertEnabled" type="checkbox"' + (alertEnabled ? ' checked' : '') + ' />' +
              '<span class="hig-switch-track"><span class="hig-switch-thumb"></span></span>' +
            '</label>' +
          '</div>' +
        '</div>' +
        '<div class="quota-alert-block' + (alertEnabled ? '' : ' is-muted') + '">' +
          '<div class="quota-alert-subhead">' +
            '<span>各模型告警配置</span>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              (selectedAlertPools.length > 0
                ? '<button id="btnClearAlertModels" class="btn xs" type="button">恢复监控全部</button>'
                : '') +
              '<button id="btnSyncAllPoolThresholds" class="btn xs quota-alert-sync-btn" type="button" title="将当前输入框数值一键同步至全部百分比额度池（快捷键 ⇧↵ / Shift+Enter）"><span>同步全部</span><span class="quota-alert-kbd">⇧↵</span></button>' +
              '<button id="btnSaveQuotaAlertThreshold" class="btn xs primary quota-alert-sync-btn" type="button" title="保存各池告警阈值（快捷键 ↵ / Enter）"><span>应用</span><span class="quota-alert-kbd">↵</span></button>' +
            '</div>' +
          '</div>' +
          '<div class="quota-alert-model-list">' + alertModelRowsHtml + '</div>' +
        '</div>' +
        alertFootHtml +
      '</div>';

    // 3.5 Standalone Section: DeepSeek Official Balance (¥ / $) & Spending Ledger
    const ds = data.deepseek || null;
    let deepseekSectionHtml = "";
    if (ds) {
      const lg = ds.ledger || {};
      const tToday = lg.today || {};
      const tD7 = lg.d7 || {};
      const tAll = lg.all_time || {};
      const cacheK = Math.round(Number(tAll.cache_hit_tokens || 0) / 1000);
      const dsBalances = Array.isArray(ds.balances) ? ds.balances : [];
      const dsSyncedAt = ds.fetched_at
        ? new Date(ds.fetched_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "";

      let dsBalanceHeroHtml = "";
      if (ds.has_balance && dsBalances.length) {
        const mainBal = dsBalances[0];
        const multiBalText = dsBalances.map((b) => b.formatted_total).join(" · ");
        const subPills = [];
        if (mainBal.formatted_topped_up) subPills.push('<span class="tag-quiet">充值 ' + esc(mainBal.formatted_topped_up) + '</span>');
        if (mainBal.formatted_granted) subPills.push('<span class="tag-quiet">赠金 ' + esc(mainBal.formatted_granted) + '</span>');
        subPills.push(ds.is_available ? '<span class="tag-quiet" style="color:var(--q-ok);">可用</span>' : '<span class="tag-quiet" style="color:var(--q-danger);">余额不足</span>');
        dsBalanceHeroHtml =
          '<div class="quota-ds-balance-row">' +
            '<div>' +
              '<div class="card-meta">账户可用余额</div>' +
              '<div class="quota-ds-amount">' + esc(multiBalText) + '</div>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">' + subPills.join("") + '</div>' +
          '</div>';
      } else if (ds.configured) {
        dsBalanceHeroHtml =
          '<div class="quota-ds-balance-row">' +
            '<div>' +
              '<div class="card-meta">账户可用余额</div>' +
              '<div class="quota-ds-amount muted">--</div>' +
            '</div>' +
            '<span class="card-meta">' + esc(ds.error || "点击右上角「刷新余额」拉取实时金额") + '</span>' +
          '</div>';
      } else {
        dsBalanceHeroHtml =
          '<div class="quota-ds-balance-row">' +
            '<div>' +
              '<div class="card-meta">账户可用余额（¥ / $）</div>' +
              '<div class="quota-ds-amount muted">--</div>' +
            '</div>' +
            '<span class="card-meta">配置 API Key 后实时显示账户金额</span>' +
          '</div>';
      }

      const dsSummaryBal = (ds.has_balance && dsBalances.length)
        ? (dsBalances.map((b) => b.formatted_total).join(" · ") + (dsSyncedAt ? (" · " + dsSyncedAt) : ""))
        : (dsSyncedAt ? ("余额更新于 " + dsSyncedAt) : (ds.configured ? "已配置 Key" : "未配置 Key"));
      const dsOpenAttr = getQuotaFoldOpen("deepseek", false) ? " open" : "";
      deepseekSectionHtml =
        '<details class="quota-section-fold" data-quota-fold="deepseek"' + dsOpenAttr + '>' +
          '<summary class="quota-section-head">' +
            '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>DeepSeek 额度与余额</span></span>' +
            '<span class="card-meta">' + esc(dsSummaryBal) + '</span>' +
          '</summary>' +
          '<div class="quota-section-fold-body">' +
            '<div class="quota-card">' +
              '<div class="quota-card-head">' +
                '<span class="quota-card-title">' + esc(ds.title || "DeepSeek · 官方 API 余额与账本") + '</span>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">' +
                  '<span class="tag-quiet">' + fmtInkBadge(ds.badge || "") + '</span>' +
                  (ds.configured ? '<button id="btnRefreshDeepseekBal" class="btn xs" type="button" title="直接调用 DeepSeek /user/balance 刷新实时余额">刷新余额</button>' : '') +
                  '<button id="btnOpenDeepseekKey" class="btn xs primary" type="button">' + (ds.configured ? "改 Key" : "配置 Key") + '</button>' +
                '</div>' +
              '</div>' +
              dsBalanceHeroHtml +
              '<div class="quota-ledger-strip">' +
                '<div class="quota-ledger-cell"><div class="quota-ledger-val">$' + Number(tToday.cost_usd || 0).toFixed(4) + '</div><div class="quota-ledger-lbl">今日花费（' + Number(tToday.calls || 0) + ' 次）</div></div>' +
                '<div class="quota-ledger-cell"><div class="quota-ledger-val">$' + Number(tD7.cost_usd || 0).toFixed(4) + '</div><div class="quota-ledger-lbl">近 7 天花费</div></div>' +
                '<div class="quota-ledger-cell"><div class="quota-ledger-val">$' + Number(tAll.cost_usd || 0).toFixed(4) + '</div><div class="quota-ledger-lbl">累计花费 · 缓存 ' + cacheK + 'k</div></div>' +
              '</div>' +
              (ds.detail ? '<div class="quota-card-foot">' + esc(ds.detail) + '</div>' : '') +
            '</div>' +
          '</div>' +
        '</details>';
    }

    const externalApiHtml = deepseekSectionHtml;

    // 4. Section 3: Google Ecosystem Balance Cards (4 items with official visible balances) + Compact Other Benefits List + More link
    const balanceCards = commonList.filter((x) => x.has_visible_balance !== false);
    const otherBenefits = commonList.filter((x) => x.has_visible_balance === false);
    const benefitsMoreUrl = data.benefits_more_url || "https://one.google.com/benefits?g1_landing_page=2";
    const realBackedCount = balanceCards.filter((x) => x.data_mode && x.data_mode !== "reference").length;
    const entIconHtml = (item) => {
      const k = (String(item.key || "") + " " + String(item.card_kind || "") + " " + String(item.title || "")).toLowerCase();
      if (k.includes("ai_studio") || k.includes("studio")) {
        return '<span class="prov-brand-svg"><img src="/cooperation/hud/assets/icons/gemini-color.svg" alt="" loading="lazy" /></span>';
      }
      if (k.includes("flow") || k.includes("veo")) {
        // Google Flow / Veo stylized wave + sparkle emblem
        return '<span class="ent-ico" style="background:linear-gradient(135deg,rgba(124,58,237,0.14),rgba(37,99,235,0.14));color:#7c3aed;">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none">' +
            '<path d="M4 15.5C6.5 11.5 9.5 11.5 12 15.5C14.5 19.5 17.5 19.5 20 15.5" stroke="#7C3AED" stroke-width="2.2" stroke-linecap="round"/>' +
            '<path d="M4 9.5C6.5 5.5 9.5 5.5 12 9.5C14.5 13.5 17.5 13.5 20 9.5" stroke="#2563EB" stroke-width="2.2" stroke-linecap="round"/>' +
          '</svg>' +
        '</span>';
      }
      if (k.includes("colab")) {
        // Official Google Colab interlocking gold/orange infinity CO rings
        return '<span class="ent-ico" style="background:rgba(249,171,0,0.12);">' +
          '<svg width="17" height="17" viewBox="0 0 24 24" fill="none">' +
            '<path d="M9.6 8.3A4.7 4.7 0 1 0 9.6 15.7" stroke="#E37400" stroke-width="2.6" stroke-linecap="round"/>' +
            '<path d="M14.4 15.7A4.7 4.7 0 1 0 14.4 8.3" stroke="#F9AB00" stroke-width="2.6" stroke-linecap="round"/>' +
            '<path d="M11.6 14.7A4.7 4.7 0 0 1 9.6 8.3" stroke="#F9AB00" stroke-width="2.6" stroke-linecap="round"/>' +
            '<path d="M12.4 9.3A4.7 4.7 0 0 1 14.4 15.7" stroke="#E37400" stroke-width="2.6" stroke-linecap="round"/>' +
          '</svg>' +
        '</span>';
      }
      // Google One 4-color "1" emblem
      return '<span class="ent-ico" style="background:rgba(66,133,244,0.10);">' +
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none">' +
          '<path d="M13 4v16" stroke="#4285F4" stroke-width="3.2" stroke-linecap="round"/>' +
          '<path d="M8.5 8.5L13 4" stroke="#EA4335" stroke-width="3.2" stroke-linecap="round"/>' +
          '<path d="M13 13v7" stroke="#34A853" stroke-width="3.2" stroke-linecap="round"/>' +
          '<circle cx="8.5" cy="8.5" r="1.6" fill="#FBBC05"/>' +
        '</svg>' +
      '</span>';
    };
    const commonCardsHtml = balanceCards.map((item) => {
      const hasPct = item.pct !== null && item.pct !== undefined && Number.isFinite(Number(item.pct));
      const isRefOnly = item.data_mode === "reference";
      const actions = [];
      if (item.card_kind === "ai_studio") {
        actions.push('<button class="btn xs ghost" type="button" data-ai-studio-refresh="1" title="0-Token 检测 API Key 连通性">探测</button>');
        actions.push('<button class="btn xs ghost" type="button" data-ai-studio-config="1">配置/校准</button>');
        if (item.url) actions.push('<a class="btn xs ghost" href="' + esc(item.url) + '" target="_blank" rel="noopener">账单 ↗</a>');
        if (item.usage_url) actions.push('<a class="btn xs ghost" href="' + esc(item.usage_url) + '" target="_blank" rel="noopener">用量 ↗</a>');
      } else {
        if (item.trackable) {
          actions.push(
            '<button class="btn xs ghost" type="button" data-track-ent="' + esc(item.key) + '"' +
              ' data-ent-title="' + esc(item.title || item.key) + '"' +
              ' data-ent-unit="' + esc(item.unit || "") + '"' +
              ' data-ent-period="' + esc(item.period || "month") + '"' +
              ' data-ent-cap="' + esc(item.cap ?? "") + '"' +
              ' data-ent-used="' + esc(item.used ?? "") + '"' +
              ' data-ent-rem="' + esc(item.remaining ?? "") + '"' +
              ' data-ent-reset="' + esc(item.reset_custom || "") + '"' +
              ' data-ent-url="' + esc(item.url || "") + '"' +
              ' data-ent-mode="' + esc(item.data_mode || "reference") + '"' +
              '>校准</button>'
          );
        }
        if (item.url) actions.push('<a class="btn xs ghost" href="' + esc(item.url) + '" target="_blank" rel="noopener">官网 ↗</a>');
      }
      const rawPrimary = String(item.primary || "").replace(/^套餐参考[:：]\s*/, "");
      return (
        '<div class="ent-card-v2' + (isRefOnly ? ' is-reference' : '') + '"' + (item.detail ? (' title="' + esc(item.detail) + '"') : '') + '>' +
          '<div class="ent-card-head">' +
            entIconHtml(item) +
            '<span class="ent-card-title">' + esc(item.title) + '</span>' +
            '<span class="prov-head-spacer"></span>' +
            '<span class="prov-plan-pill">' + fmtInkBadge(item.badge || "") + '</span>' +
          '</div>' +
          '<div class="ent-card-hero">' + esc(rawPrimary) + '</div>' +
          (hasPct ? ('<div class="prov-bar-track"><div class="prov-bar-fill" style="width:' + Math.max(0, Math.min(100, Number(item.pct))) + '%;background:var(--q-ok,#2563eb);"></div></div>') : '') +
          '<div class="ent-card-foot">' +
            '<span class="ent-card-reset">' + esc(item.reset || item.detail || "") + '</span>' +
            (actions.length ? '<span class="ent-card-actions">' + actions.join("") + '</span>' : '') +
          '</div>' +
        '</div>'
      );
    }).join("");

    let otherBenefitsHtml = "";
    if (otherBenefits.length) {
      otherBenefitsHtml =
        '<div class="quota-benefits-compact">' +
          '<div class="quota-benefits-compact-head">' +
            '<span class="card-meta" style="font-weight:500;color:var(--text);">其他套餐福利（官网不展示精确余量）</span>' +
            '<a class="btn xs" href="' + esc(benefitsMoreUrl) + '" target="_blank" rel="noopener" style="text-decoration:none;">更多… ↗</a>' +
          '</div>' +
          '<div class="quota-benefits-chip-list">' +
            otherBenefits.map((b) =>
              '<a class="quota-benefit-chip" href="' + esc(b.url || benefitsMoreUrl) + '" target="_blank" rel="noopener" title="' + esc(b.detail || b.title) + '">' +
                '<span class="quota-benefit-chip-name">' + esc(b.title) + '</span>' +
                '<span class="quota-benefit-chip-val">' + esc(b.primary || "") + '</span>' +
              '</a>'
            ).join("") +
          '</div>' +
        '</div>';
    }

    const commonOpenAttr = commonFoldOpenState ? " open" : "";
    const commonSummaryMeta = balanceCards.length + ' 项可查余额' + (realBackedCount > 0 ? ('（已接 ' + realBackedCount + ' 项）') : '') + ' · ' + otherBenefits.length + ' 项其他福利';
    const tierSuffixTitle = acct.tier ? ('（当前：' + esc(acct.tier) + '）') : '';
    const commonSectionHtml =
      '<details class="quota-section-fold" data-quota-fold="common"' + commonOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Google 生态余额与福利' + tierSuffixTitle + '</span></span>' +
          '<span class="card-meta">' + esc(commonSummaryMeta) + '</span>' +
        '</summary>' +
        '<div class="quota-section-fold-body">' +
          '<div class="quota-ent-grid">' + commonCardsHtml + '</div>' +
          otherBenefitsHtml +
        '</div>' +
      '</details>';

    const agyOpenAttr = getQuotaFoldOpen("agy", true) ? " open" : "";
    const agySectionHtml =
      '<details class="quota-section-fold" data-quota-fold="agy"' + agyOpenAttr + '>' +
        '<summary class="quota-section-head">' +
          '<span class="quota-section-fold-title"><span class="fold-caret" aria-hidden="true">▸</span><span>Antigravity IDE / CLI（' + (acct.is_live ? '实时双周期池' : '账号快照') + '）</span></span>' +
          '<span class="card-meta">' + esc(agySectionMeta) + '</span>' +
        '</summary>' +
        '<div class="quota-section-fold-body"><div class="quota-grid-2">' + agyCardsHtml + '</div></div>' +
      '</details>';

    const alertSettingsRoot = document.getElementById("quotaAlertsSettingsRoot");
    if (alertSettingsRoot) {
      alertSettingsRoot.innerHTML = quotaAlertCardHtml;
    }

    // Do not detach/re-render #providersRoot while user is typing in an inline form or popover
    const isProvEditing = typeof provIsUserEditing === "function" && provIsUserEditing();
    const provEl = document.getElementById("providersRoot");
    if (isProvEditing && provEl && root.contains(provEl)) {
      return;
    }

    // Preserve #providersRoot before replacing root.innerHTML (prevents 5s auto-refresh from detaching it!)
    if (provEl && root.contains(provEl) && root.parentElement) {
      root.parentElement.appendChild(provEl);
    }

    root.innerHTML =
      '<div id="unifiedProvidersMount"></div>' +
      externalApiHtml +
      commonSectionHtml;
    const mount = document.getElementById("unifiedProvidersMount");
    if (mount && provEl) {
      provEl.style.marginTop = "0";
      provEl.style.display = "block";
      mount.appendChild(provEl);
    }
    revealQuotaProvidersRoot();
    if (typeof provRender === "function" && !isProvEditing) {
      try { provRender(); } catch {}
    }

    root.querySelectorAll("details[data-quota-fold]").forEach((det) => {
      if (det.dataset.quotaFold === "providers") return;
      if (det.dataset.quotaFold === "common") {
        const sum = det.querySelector(":scope > summary");
        if (sum) {
          sum.addEventListener("click", () => {
            commonFoldOpenState = !det.open;
          });
        }
        return;
      }
      det.addEventListener("toggle", () => {
        if (det.dataset.quotaFold) setQuotaFoldOpen(det.dataset.quotaFold, det.open);
      });
    });

    const doSwitchAccount = async (targetId, scope = "") => {
      if (!targetId) return;
      if (!scope && targetId === acct.id) return;
      try {
        const res = await api("/api/cooperation/quota/accounts/switch", {
          method: "POST",
          body: JSON.stringify({ account_id: targetId, ...(scope ? { scope } : {}) }),
        });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        const switchedAcct = scope === "gemini_app"
          ? (res?.quota?.gemini_app_account || res?.quota?.account)
          : (res?.quota?.agy_account || res?.quota?.account);
        toast("已切换查看账号：" + (switchedAcct?.label || switchedAcct?.email || targetId));
      } catch (err) {
        toast("切换账号失败：" + err.message);
      }
    };

    const doDeleteAccount = async (targetId, displayName, { keepModalOpen = false, skipConfirm = false } = {}) => {
      if (!targetId) return;
      if (!skipConfirm && !window.webkit?.messageHandlers) {
        if (!confirm("删除账号档案「" + (displayName || targetId) + "」？仅移除协作本地记录，不影响 Google 原账号。")) return;
      }
      try {
        const res = await api("/api/cooperation/quota/accounts/" + encodeURIComponent(targetId), { method: "DELETE" });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        if (keepModalOpen) {
          renderAccountManagerList();
        }
        toast("已删除账号档案：" + (displayName || targetId));
      } catch (err) {
        toast("删除失败：" + err.message);
      }
    };

    const refreshAllBtn = document.getElementById("btnRefreshAllQuota");
    const floatRefreshBtn = document.getElementById("btnFloatRefreshQuota");
    const refreshTitle = "立即强制刷新全部额度（Antigravity + Gemini App + 订阅池）" + (fetchedStr ? (" · 上次 " + fetchedStr) : "");
    if (refreshAllBtn) refreshAllBtn.title = refreshTitle;
    if (floatRefreshBtn) floatRefreshBtn.title = refreshTitle;
    updateQuotaFloatRefresh();
    if (refreshAllBtn || floatRefreshBtn) {
      const setRefreshBtnBusy = (busy) => {
        [document.getElementById("btnRefreshAllQuota"), document.getElementById("btnFloatRefreshQuota")].forEach((curBtn) => {
          if (!curBtn) return;
          curBtn.disabled = busy;
          curBtn.classList.toggle("is-spinning", busy);
          const lbl = curBtn.querySelector(".btn-label");
          if (lbl) lbl.textContent = busy ? "刷新中…" : "立即刷新";
        });
      };
      const handleRefreshAllQuota = async () => {
        const activeBtn = document.getElementById("btnRefreshAllQuota") || document.getElementById("btnFloatRefreshQuota");
        if (activeBtn?.disabled) return;
        setRefreshBtnBusy(true);
        let gemChannelUsed = "";
        try {
          const tasks = [
            refreshQuotaPill(true),
            (async () => {
              const targetAcctId = latestQuotaData?.gemini_app_account?.id || latestQuotaData?.account?.id || acct.id || "";
              const chanAOnline = Boolean(latestQuotaData?.gemini_app?.silent_channel?.channel_a_online);
              // Direct zero-hop native Channel B sync when inside menubar WebView and Channel A isn't connected
              if (!chanAOnline && window.webkit?.messageHandlers?.syncGeminiAppQuota) {
                const nativeRes = await callNativeSyncGeminiAppQuota({ silentOnly: false });
                if (nativeRes?.ok) {
                  const saved = await api("/api/cooperation/quota/gemini-app", {
                    method: "POST",
                    body: JSON.stringify({
                      account_id: targetAcctId,
                      current_used_pct: nativeRes.current_used_pct,
                      current_reset: nativeRes.current_reset || "",
                      weekly_used_pct: nativeRes.weekly_used_pct,
                      weekly_reset: nativeRes.weekly_reset || "",
                      ai_credits_remaining: nativeRes.ai_credits_remaining ?? null,
                      updated_label: nativeRes.updated_label || "",
                      source: "gemini_app_manual_ax",
                    }),
                  });
                  if (saved?.quota) latestQuotaData = saved.quota;
                  gemChannelUsed = "B";
                  return;
                }
              }
              // Priority A (Chrome Ext) -> SSE bridge to Channel B (when clicked from external browser)
              const synced = await api("/api/cooperation/quota/gemini-app/sync", {
                method: "POST",
                body: JSON.stringify({
                  account_id: targetAcctId,
                  allow_open_channel_b: true,
                }),
              });
              if (synced?.ok && synced?.quota) {
                latestQuotaData = synced.quota;
                gemChannelUsed = synced.channel || "A";
              }
            })().catch(() => {}),
          ];
          await Promise.all(tasks);
          await refreshQuotaPill(true);
          if (gemChannelUsed === "A") {
            toast("已通过通道 A（Chrome 扩展）刷新全部额度");
          } else if (gemChannelUsed === "B") {
            toast("已通过通道 B 刷新最新额度（之后会自动刷新）");
          } else {
            toast("已刷新 Antigravity 额度（请确认 Gemini.app 正在运行）");
          }
        } catch (err) {
          toast("刷新失败：" + (err?.message || "请重试"));
        } finally {
          setRefreshBtnBusy(false);
        }
      };
      if (refreshAllBtn) refreshAllBtn.onclick = handleRefreshAllQuota;
      if (floatRefreshBtn) floatRefreshBtn.onclick = handleRefreshAllQuota;
    }

    root.querySelectorAll("[data-wake-pool]").forEach((btn) => {
      if (btn.id === "btnWakeGeminiApp") return;
      btn.onclick = async () => {
        if (btn.disabled) return;
        const poolId = btn.dataset.wakePool || "";
        const poolTitle = btn.dataset.wakeTitle || "该额度池";
        const existing = getActiveWakeupState(poolId, latestQuotaData?.wakeup_states);
        if (existing && (existing.status === "running" || existing.status === "done")) {
          toast(existing.status === "running" ? (poolTitle + " 正在唤醒中，请勿重复点击") : (poolTitle + " 刚刚已唤醒"));
          return;
        }
        // Instant 0ms local visual feedback + lock against double-clicks & 5s re-renders
        const now = Date.now();
        localWakingPools.set(poolId, { status: "running", startedAt: now, finishedAt: 0, message: "" });
        btn.disabled = true;
        btn.classList.remove("primary");
        btn.textContent = "唤醒中 0.1s…";
        ensureWakeupTicker();
        toast("已发送 " + poolTitle + " 唤醒探测（已加防重锁），激活后自动刷新…");
        try {
          const res = await api("/api/cooperation/quota/wakeup", {
            method: "POST",
            body: JSON.stringify({ pool: poolId }),
          });
          if (res?.wakeup_states) {
            syncWakeupStatesFromServer(res.wakeup_states);
          }
          if (res?.deduped && res?.message) {
            toast(res.message);
          }
          if (res?.status === "done" || res?.status === "error") {
            localWakingPools.set(poolId, {
              status: res.status,
              startedAt: now,
              finishedAt: Date.now(),
              message: res.message || "",
            });
            ensureWakeupTicker();
            toast(res?.message || (res?.ok ? ("已唤醒 " + poolTitle) : "唤醒未完成"));
            if (res?.quota) {
              latestQuotaData = res.quota;
              renderQuotaDashboard(res.quota);
            } else {
              await refreshQuotaPill(true);
            }
          }
        } catch (err) {
          localWakingPools.delete(poolId);
          ensureWakeupTicker();
          toast("唤醒失败：" + (err?.message || "请确认 agy 已登录"));
          btn.disabled = false;
          btn.classList.add("primary");
          btn.textContent = "一键唤醒";
        }
      };
    });
    ensureWakeupTicker();

    const wakeGemAppBtn = document.getElementById("btnWakeGeminiApp");
    if (wakeGemAppBtn) {
      wakeGemAppBtn.onclick = async () => {
        if (wakeGemAppBtn.disabled) return;
        const existing = getActiveWakeupState("__gemini_app__", null);
        if (existing && (existing.status === "running" || existing.status === "done")) {
          toast(existing.status === "running" ? "Gemini App 正在唤醒中，请勿重复点击" : "Gemini App 刚刚已唤醒");
          return;
        }
        const now = Date.now();
        localWakingPools.set("__gemini_app__", { status: "running", startedAt: now, finishedAt: 0, message: "" });
        wakeGemAppBtn.disabled = true;
        wakeGemAppBtn.classList.remove("primary");
        wakeGemAppBtn.textContent = "唤醒中 0.1s…";
        ensureWakeupTicker();
        try {
          const hasNativeBridge = Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pasteToGemini);
          const sendRes = hasNativeBridge
            ? await callNativePasteGlobal({
                text: "Hi",
                autoSend: true,
                createNewChat: true,
                checkBusyAfterSwitch: false,
              })
            : await api("/api/cooperation/queue/send-to-gemini", {
                method: "POST",
                body: JSON.stringify({ text: "Hi", auto_send: true, create_new_chat: true }),
              });
          if (sendRes?.needs_accessibility || !sendRes?.pasted) {
            localWakingPools.delete("__gemini_app__");
            ensureWakeupTicker();
            toast(sendRes?.hint || sendRes?.error || "唤醒未完成，请确认 Gemini.app 已打开并已开启辅助功能权限");
            const curBtn = document.getElementById("btnWakeGeminiApp");
            if (curBtn) {
              curBtn.disabled = false;
              curBtn.textContent = "一键唤醒";
            }
            return;
          }
          toast("已向 Gemini.app 新对话发送 Hi，约 4 秒后自动刷新额度…");
          await new Promise((r) => setTimeout(r, 4500));
          try {
            await api("/api/cooperation/quota/gemini-app/sync", {
              method: "POST",
              body: JSON.stringify({
                account_id: latestQuotaData?.account?.id || acct.id || "",
                allow_open_channel_b: true,
              }),
            });
          } catch {}
          localWakingPools.set("__gemini_app__", {
            status: "done",
            startedAt: now,
            finishedAt: Date.now(),
            message: "Gemini App 已唤醒",
          });
          ensureWakeupTicker();
          await refreshQuotaPill(true);
          toast("Gemini App 已唤醒，5 小时滚动窗口已同步");
        } catch (err) {
          localWakingPools.delete("__gemini_app__");
          ensureWakeupTicker();
          toast("唤醒 Gemini App 失败：" + (err?.message || "请确认 Gemini.app 正在运行"));
          const curBtn = document.getElementById("btnWakeGeminiApp");
          if (curBtn) {
            curBtn.disabled = false;
            curBtn.textContent = "一键唤醒";
          }
        }
      };
    }

    const acctSel = document.getElementById("quotaAccountSelect");
    if (acctSel) {
      acctSel.onchange = () => doSwitchAccount(acctSel.value);
    }

    const delActiveBtn = document.getElementById("btnDeleteActiveQuotaAccount");
    if (delActiveBtn) {
      delActiveBtn.onclick = () => doDeleteAccount(acct.id, acct.label || acct.email || acct.id);
    }

    root.querySelectorAll("[data-del-acct]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const target = accountsSummary.find((x) => x.id === btn.dataset.delAcct);
        doDeleteAccount(btn.dataset.delAcct, target?.display_name || btn.dataset.delAcct);
      };
    });

    root.querySelectorAll("[data-switch-acct]").forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest("[data-del-acct]")) return;
        doSwitchAccount(row.dataset.switchAcct);
      };
    });

    const renderAccountManagerList = () => {
      const listEl = document.getElementById("quotaMgrList");
      if (!listEl) return;
      const list = Array.isArray(latestQuotaData?.accounts_summary) ? latestQuotaData.accounts_summary : accountsSummary;
      listEl.innerHTML = list.length
        ? list.map((a) => (
            '<div class="quota-mgr-item">' +
              '<div style="min-width:0;flex:1;">' +
                '<div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:flex;align-items:center;gap:6px;"><span class="ink-dot ' + (a.is_live ? 'ok' : '') + '"></span>' + esc(a.display_name) + '</div>' +
                '<div class="card-meta">' + esc(a.tier) + (a.is_live ? ' · 当前登录' : '') + '</div>' +
              '</div>' +
              '<div style="display:flex;gap:4px;flex-shrink:0;align-items:center;">' +
                '<button class="btn xs" type="button" data-mgr-edit="' + esc(a.id) + '">编辑</button>' +
                (!a.is_live && list.length > 1
                  ? '<button class="btn xs danger" type="button" data-mgr-del="' + esc(a.id) + '">删除</button>'
                  : '<span class="tag-quiet" title="当前 Antigravity 实时登录账号会自动同步">当前登录</span>') +
              '</div>' +
            '</div>'
          )).join("")
        : '<div class="card-meta">暂无已保存账号</div>';

      listEl.querySelectorAll("[data-mgr-edit]").forEach((b) => {
        b.onclick = () => {
          const target = list.find((x) => x.id === b.dataset.mgrEdit);
          if (!target) return;
          document.getElementById("qafEmail").value = target.email || "";
          document.getElementById("qafLabel").value = target.label || "";
          document.getElementById("qafTier").value = target.tier_override || "auto";
          document.getElementById("qafEmail").focus();
        };
      });
      listEl.querySelectorAll("[data-mgr-del]").forEach((b) => {
        b.onclick = () => {
          const target = list.find((x) => x.id === b.dataset.mgrDel);
          doDeleteAccount(b.dataset.mgrDel, target?.display_name || b.dataset.mgrDel, { keepModalOpen: true });
        };
      });
    };

    const openAccountManager = () => {
      const dlg = document.getElementById("quotaAccountDialog");
      if (!dlg) return;
      renderAccountManagerList();
      document.getElementById("qafEmail").value = "";
      document.getElementById("qafLabel").value = "";
      document.getElementById("qafTier").value = "auto";
      dlg.showModal();
    };

    window.__gcSwitchQuotaAccount = doSwitchAccount;
    window.__gcOpenQuotaAccountManager = openAccountManager;
    window.__gcDeleteQuotaAccount = doDeleteAccount;

    const mgrBtn = document.getElementById("btnManageQuotaAccounts");
    if (mgrBtn) mgrBtn.onclick = openAccountManager;
    const inlineAddBtn = document.getElementById("btnAddMoreAccountInline");
    if (inlineAddBtn) inlineAddBtn.onclick = openAccountManager;

    const refreshDsBtn = document.getElementById("btnRefreshDeepseekBal");
    if (refreshDsBtn) {
      refreshDsBtn.onclick = async () => {
        refreshDsBtn.disabled = true;
        refreshDsBtn.textContent = "查询中…";
        try {
          const res = await api("/api/cooperation/quota/deepseek/refresh", { method: "POST", body: JSON.stringify({}) });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          }
          if (res?.ok && res?.quota?.deepseek?.total_display) {
            toast("DeepSeek 当前余额：" + res.quota.deepseek.total_display);
          } else {
            toast(res?.error || "DeepSeek 余额刷新失败");
          }
        } catch (err) {
          toast("查询 DeepSeek 余额失败：" + err.message);
        } finally {
          refreshDsBtn.disabled = false;
          refreshDsBtn.textContent = "刷新余额";
        }
      };
    }

    const openDeepseekBtn = document.getElementById("btnOpenDeepseekKey");
    if (openDeepseekBtn) {
      openDeepseekBtn.onclick = () => {
        const dlg = document.getElementById("deepseekKeyDialog");
        if (!dlg) return;
        const cfg = latestQuotaData?.quota_config || data.quota_config || {};
        const keyInp = document.getElementById("qcfDeepseekKey");
        const urlInp = document.getElementById("qcfDeepseekUrl");
        const clrChk = document.getElementById("qcfClearDeepseekKey");
        if (keyInp) {
          keyInp.value = "";
          keyInp.placeholder = cfg.deepseek_key_configured ? "已配置 Key（留空保持不变）" : "sk-...";
        }
        if (urlInp) urlInp.value = cfg.deepseek_base_url || "https://api.deepseek.com";
        if (clrChk) clrChk.checked = false;
        dlg.showModal();
        keyInp?.focus();
      };
    }

    const openGcpDialog = () => {
      const dlg = document.getElementById("gcpBudgetDialog");
      if (!dlg) return;
      const cfg = latestQuotaData?.quota_config || data.quota_config || {};
      const budInp = document.getElementById("qcfGcpBudget");
      const usedInp = document.getElementById("qcfGcpUsed");
      const billInp = document.getElementById("qcfGcpBillingId");
      if (budInp) budInp.value = cfg.paid_api_monthly_usd > 0 ? String(cfg.paid_api_monthly_usd) : "";
      if (usedInp) usedInp.value = cfg.paid_api_external_used_usd > 0 ? String(cfg.paid_api_external_used_usd) : "";
      if (billInp) billInp.value = cfg.gcp_billing_account_id || "";
      dlg.showModal();
      budInp?.focus();
    };
    const openGcpBtn = document.getElementById("btnOpenGcpBudget");
    if (openGcpBtn) openGcpBtn.onclick = openGcpDialog;
    root.querySelectorAll("[data-gcp-config]").forEach((btn) => { btn.onclick = openGcpDialog; });

    const runGcpSyncAction = async (btn) => {
      const origText = btn ? btn.textContent : "";
      if (btn) { btn.disabled = true; btn.textContent = "同步中…"; }
      try {
        const res = await api("/api/cooperation/quota/sync-gcp", { method: "POST", body: JSON.stringify({}) });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        toast(res?.message || (res?.ok ? "GCP 赠金账单已同步" : "未能自动同步结算账户，请点「校准」手动设置"));
      } catch (err) {
        toast("GCP 同步失败：" + err.message);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = origText; }
      }
    };
    root.querySelectorAll("[data-gcp-sync]").forEach((btn) => {
      btn.onclick = () => runGcpSyncAction(btn);
    });

    const openAiStudioDialog = () => {
      const dlg = document.getElementById("aiStudioConfigDialog");
      if (!dlg) return;
      const cfg = latestQuotaData?.quota_config || data.quota_config || {};
      const hintEl = document.getElementById("aiStudioKeyStatusHint");
      const keyInp = document.getElementById("qcfAiStudioKey");
      const projInp = document.getElementById("qcfGcpProjectId");
      const monInp = document.getElementById("qcfAiStudioMonthlyUsd");
      const usedInp = document.getElementById("qcfAiStudioUsedUsd");
      const clrChk = document.getElementById("qcfClearAiStudioKey");
      if (hintEl) {
        hintEl.textContent = cfg.gemini_api_key_configured
          ? ("当前 Key 来源：" + (cfg.gemini_api_key_source_label || "本地已配置") + (cfg.gemini_api_key_hint ? ("（" + cfg.gemini_api_key_hint + "）") : "") + "。纯 API Key 可做 0-Token 连通探测；查询项目请求数需 gcloud + Project ID，支出预算可在此手动校准。")
          : "暂未检测到本地 Gemini API Key。输入 Key 后仅存 macOS 钥匙串，用于 0-Token 连通性检测，绝不消耗模型额度。";
      }
      if (keyInp) {
        keyInp.value = "";
        keyInp.placeholder = cfg.gemini_api_key_bound ? "已保存独立 Key（留空保持不变）" : "留空则自动复用 gemini-api 钥匙串，或填新 Key";
      }
      if (projInp) projInp.value = cfg.gcp_project_id || "";
      if (monInp) monInp.value = cfg.ai_studio_monthly_usd > 0 ? String(cfg.ai_studio_monthly_usd) : "";
      if (usedInp) usedInp.value = cfg.ai_studio_used_usd > 0 ? String(cfg.ai_studio_used_usd) : "";
      if (clrChk) clrChk.checked = false;
      dlg.showModal();
    };
    root.querySelectorAll("[data-ai-studio-config]").forEach((btn) => { btn.onclick = openAiStudioDialog; });

    const runAiStudioProbe = async (btn) => {
      const origText = btn ? btn.textContent : "";
      if (btn) { btn.disabled = true; btn.textContent = "探测中…"; }
      try {
        const res = await api("/api/cooperation/quota/ai-studio/refresh", { method: "POST", body: JSON.stringify({}) });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        toast(res?.message || (res?.ok ? "AI Studio 探测完成" : "AI Studio 探测失败"));
      } catch (err) {
        toast("AI Studio 探测失败：" + err.message);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = origText; }
      }
    };
    root.querySelectorAll("[data-ai-studio-refresh]").forEach((btn) => {
      btn.onclick = () => runAiStudioProbe(btn);
    });

    const saveInlineQuotaAlertPatch = async (patch, successMsg) => {
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(patch),
        });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        if (successMsg) toast(successMsg);
      } catch (err) {
        toast("保存告警配置失败：" + err.message);
      }
    };

    const chkAlertOn = document.getElementById("chkQuotaAlertEnabled");
    if (chkAlertOn) {
      chkAlertOn.onchange = () => {
        const on = Boolean(chkAlertOn.checked);
        saveInlineQuotaAlertPatch({ low_quota_notify_enabled: on }, on ? "已开启用量低余量告警" : "已关闭用量低余量告警");
      };
    }

    const alertScope = alertSettingsRoot || root;
    alertScope.querySelectorAll("[data-alert-pool]").forEach((chip) => {
      chip.onclick = () => {
        const poolId = chip.dataset.alertPool || "";
        if (!poolId) return;
        const curNotify = (latestQuotaData?.quota_config?.notify) || notifyCfg;
        const allAlertableIds = modelOptions.filter((m) => m.alertable).map((m) => m.id);
        const curSel = Array.isArray(curNotify.selected_pools) ? curNotify.selected_pools : [];
        // When currently monitoring all (empty array), clicking a model toggles it OFF by selecting all others
        const nextSet = new Set(curSel.length === 0 ? allAlertableIds : curSel);
        const adding = !nextSet.has(poolId);
        if (adding) nextSet.add(poolId);
        else nextSet.delete(poolId);
        const nextArr = nextSet.size >= allAlertableIds.length ? [] : Array.from(nextSet);
        saveInlineQuotaAlertPatch(
          { low_quota_selected_pools: nextArr },
          nextArr.length === 0 ? "已恢复监控全部模型" : (adding ? "已开启该模型告警" : "已关闭该模型告警")
        );
      };
    });

    const btnClearAlertModels = document.getElementById("btnClearAlertModels");
    if (btnClearAlertModels) {
      btnClearAlertModels.onclick = () => {
        saveInlineQuotaAlertPatch({ low_quota_selected_pools: [] }, "已恢复监控全部模型");
      };
    }

    alertScope.querySelectorAll("[data-alert-pool-win]").forEach((btn) => {
      btn.onclick = () => {
        const pid = btn.dataset.alertPoolWinPid || "";
        const mode = btn.dataset.alertPoolWin || "both";
        if (!pid) return;
        const label = mode === "5h" ? "5h" : (mode === "weekly" ? "周池" : "5h + Weekly");
        saveInlineQuotaAlertPatch(
          { low_quota_pool_window_modes: { [pid]: mode } },
          "监控窗口已设为：" + label
        );
      };
    });

    const poolInputs = Array.from(alertScope.querySelectorAll("[data-alert-pool-threshold]"));
    const balInputs = Array.from(alertScope.querySelectorAll("[data-alert-balance-threshold]"));
    let lastFocusedPoolInput = poolInputs[0] || null;
    const clampPoolPct = (val) => {
      const n = Number(val);
      return Number.isFinite(n) ? Math.max(1, Math.min(80, Math.round(n))) : 20;
    };
    const clampBalAmt = (val) => {
      const n = Number(val);
      return Number.isFinite(n) ? Math.max(0.1, Math.min(100000, Math.round(n * 100) / 100)) : 10;
    };
    const collectPoolThresholds = () => {
      const map = {};
      for (const inp of poolInputs) {
        const pid = String(inp.dataset.alertPoolThreshold || "").trim();
        if (!pid) continue;
        const clamped = clampPoolPct(inp.value);
        inp.value = String(clamped);
        map[pid] = clamped;
      }
      return map;
    };
    const collectBalanceThresholds = () => {
      const map = {};
      for (const inp of balInputs) {
        const pid = String(inp.dataset.alertBalanceThreshold || "").trim();
        if (!pid) continue;
        const clamped = clampBalAmt(inp.value);
        inp.value = String(clamped);
        map[pid] = clamped;
      }
      return map;
    };
    const applyPoolThresholds = () => {
      const map = collectPoolThresholds();
      const balMap = collectBalanceThresholds();
      const vals = Object.values(map);
      const firstVal = vals.length ? vals[0] : 20;
      const allSame = vals.length > 0 && vals.every((v) => v === firstVal);
      saveInlineQuotaAlertPatch(
        {
          low_quota_threshold_pct: firstVal,
          low_quota_pool_thresholds_pct: map,
          ...(Object.keys(balMap).length ? { low_quota_balance_thresholds: balMap } : {}),
        },
        allSame && !Object.keys(balMap).length
          ? ("全部额度池告警阈值已设为 ≤ " + firstVal + "%")
          : "已保存各模型独立告警阈值",
      );
    };
    const syncAllPoolThresholds = (sourceInp = null) => {
      const src = sourceInp || lastFocusedPoolInput || poolInputs[0];
      if (!src) return;
      const targetVal = clampPoolPct(src.value);
      const map = {};
      for (const inp of poolInputs) {
        const pid = String(inp.dataset.alertPoolThreshold || "").trim();
        inp.value = String(targetVal);
        if (pid) map[pid] = targetVal;
      }
      saveInlineQuotaAlertPatch(
        {
          low_quota_threshold_pct: targetVal,
          low_quota_pool_thresholds_pct: map,
        },
        "已一键同步全部百分比额度池阈值为 ≤ " + targetVal + "%",
      );
    };

    const btnSaveAlertPct = document.getElementById("btnSaveQuotaAlertThreshold");
    const btnSyncAllPools = document.getElementById("btnSyncAllPoolThresholds");
    if (btnSaveAlertPct) btnSaveAlertPct.onclick = applyPoolThresholds;
    if (btnSyncAllPools) btnSyncAllPools.onclick = () => syncAllPoolThresholds();
    for (const inp of poolInputs) {
      inp.onfocus = () => { lastFocusedPoolInput = inp; };
      inp.oninput = () => { lastFocusedPoolInput = inp; };
      inp.onkeydown = (e) => {
        if ((e.shiftKey || e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          syncAllPoolThresholds(inp);
        } else if (e.key === "Enter") {
          e.preventDefault();
          applyPoolThresholds();
        }
      };
    }
    for (const inp of balInputs) {
      inp.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          applyPoolThresholds();
        }
      };
    }
    window.__gcRefreshQuotaAlertPanel = () => {
      if (latestQuotaData) renderQuotaDashboard(latestQuotaData);
    };

    const btnTestQuotaAlertInline = document.getElementById("btnTestQuotaAlertInline");
    if (btnTestQuotaAlertInline) {
      btnTestQuotaAlertInline.onclick = () => {
        if (window.webkit?.messageHandlers?.notifyLowQuota) {
          window.webkit.messageHandlers.notifyLowQuota.postMessage({
            title: "Gemini Cooperation 用量告警测试",
            body: "通知链路正常：所选额度池（" + winModeText + "）剩余跌破 " + thresholdSummaryText + " 时将推送桌面通知。",
          });
          toast("已发送测试告警通知");
        } else {
          toast("请在原生 Gemini Cooperation 浮窗中测试系统通知");
        }
      };
    }

    const syncGcpBtn = document.getElementById("btnSyncGcpCredits");
    if (syncGcpBtn) {
      syncGcpBtn.onclick = async () => {
        syncGcpBtn.disabled = true;
        syncGcpBtn.textContent = "同步中…";
        try {
          const res = await api("/api/cooperation/quota/sync-gcp", { method: "POST", body: JSON.stringify({}) });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          }
          toast(res?.message || (res?.ok ? "GCP 赠金账单已同步" : "GCP 同步未成功，可点「设预算」手动设置"));
        } catch (err) {
          toast("GCP 同步失败：" + err.message);
        } finally {
          syncGcpBtn.disabled = false;
          syncGcpBtn.textContent = "同步 GCP 账单";
        }
      };
    }

    const wakeupBtn = document.getElementById("btnTriggerFleetWakeup");
    if (wakeupBtn) {
      wakeupBtn.onclick = async () => {
        wakeupBtn.disabled = true;
        wakeupBtn.textContent = "唤醒中…";
        try {
          const res = await api("/api/cooperation/quota/wakeup", { method: "POST", body: JSON.stringify({}) });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          }
          toast(res?.message || (res?.ok ? "已触发 5h 窗口唤醒" : "在 Antigravity 任意提问一次即可启动 5h 计时"));
        } catch (err) {
          toast("唤醒失败：" + err.message);
        } finally {
          wakeupBtn.disabled = false;
          wakeupBtn.textContent = "一键唤醒";
        }
      };
    }

    const switchClientBtn = document.getElementById("btnSwitchClientAccount");
    if (switchClientBtn) {
      switchClientBtn.onclick = async () => {
        switchClientBtn.disabled = true;
        try {
          const res = await callNativeOpenGeminiAccountSwitcher();
          toast(res?.hint || (res?.ok ? "已打开 Gemini.app 账号切换入口" : "请直接在 Gemini.app 左下角头像菜单切换账号"));
        } finally {
          switchClientBtn.disabled = false;
        }
      };
    }

    const tierSel = document.getElementById("quotaTierSelect");
    if (tierSel) {
      tierSel.onchange = async () => {
        try {
          const res = await api("/api/cooperation/quota/track", {
            method: "POST",
            body: JSON.stringify({ tier_override: tierSel.value, account_id: acct.id }),
          });
          if (res?.quota) {
            latestQuotaData = res.quota;
            renderQuotaDashboard(res.quota);
          } else {
            await refreshQuotaPill(false);
          }
          toast("已切换方案：" + (tierSel.options[tierSel.selectedIndex]?.text || tierSel.value));
        } catch (err) {
          toast("切换方案失败：" + err.message);
        }
      };
    }

    const syncGemBtn = document.getElementById("btnSyncGeminiAppQuota");
    if (syncGemBtn) {
      syncGemBtn.onclick = async () => {
        syncGemBtn.disabled = true;
        syncGemBtn.textContent = "同步中…";
        try {
          if (window.webkit?.messageHandlers?.syncGeminiAppQuota) {
            const nativeRes = await callNativeSyncGeminiAppQuota();
            if (!nativeRes?.ok) {
              toast(nativeRes?.hint || "未能从 Gemini.app 读取官方用量");
              return;
            }
            const saved = await api("/api/cooperation/quota/gemini-app", {
              method: "POST",
              body: JSON.stringify({
                account_id: acct.id,
                current_used_pct: nativeRes.current_used_pct,
                current_reset: nativeRes.current_reset || "",
                weekly_used_pct: nativeRes.weekly_used_pct,
                weekly_reset: nativeRes.weekly_reset || "",
                ai_credits_remaining: nativeRes.ai_credits_remaining ?? null,
                updated_label: nativeRes.updated_label || "",
                source: "gemini_app_ax",
              }),
            });
            if (saved?.quota) {
              latestQuotaData = saved.quota;
              renderQuotaDashboard(saved.quota);
            } else {
              await refreshQuotaPill(false);
            }
            const curTxt = nativeRes.current_used_pct != null ? ("当前已用 " + nativeRes.current_used_pct + "%") : "";
            const wkTxt = nativeRes.weekly_used_pct != null ? ("每周已用 " + nativeRes.weekly_used_pct + "%") : "";
            toast("已同步官方用量到「" + (acct.label || acct.email || acct.id) + "」：" + [curTxt, wkTxt].filter(Boolean).join(" · "));
          } else {
            // Browser mode: bridge through running Gemini Cooperation.app over SSE
            const bridged = await api("/api/cooperation/quota/gemini-app/sync", {
              method: "POST",
              body: JSON.stringify({ account_id: acct.id }),
            });
            if (!bridged?.ok) {
              toast(bridged?.hint || "未能从 Gemini.app 同步官方用量");
              return;
            }
            if (bridged?.quota) {
              latestQuotaData = bridged.quota;
              renderQuotaDashboard(bridged.quota);
            } else {
              await refreshQuotaPill(false);
            }
            const oq = bridged.official_quota || {};
            const curTxt = oq.current_used_pct != null ? ("当前已用 " + oq.current_used_pct + "%") : "";
            const wkTxt = oq.weekly_used_pct != null ? ("每周已用 " + oq.weekly_used_pct + "%") : "";
            toast("已同步官方用量：" + [curTxt, wkTxt].filter(Boolean).join(" · "));
          }
        } catch (err) {
          toast("同步官方用量失败：" + err.message);
        } finally {
          syncGemBtn.disabled = false;
          syncGemBtn.textContent = "同步官方用量";
        }
      };
    }

    const refBtn = document.getElementById("btnQuotaForceRefresh");
    if (refBtn) {
      refBtn.onclick = async () => {
        refBtn.disabled = true;
        refBtn.textContent = "刷新中…";
        try {
          await refreshQuotaPill(true);
          toast("额度已刷新");
        } finally {
          refBtn.disabled = false;
          refBtn.textContent = "刷新额度";
        }
      };
    }

    root.querySelectorAll("[data-track-ent]").forEach((btn) => {
      btn.onclick = () => {
        const dlg = document.getElementById("entitlementCalibrateDialog");
        if (!dlg) return;
        const key = btn.dataset.trackEnt || "";
        const title = btn.dataset.entTitle || key;
        const unit = btn.dataset.entUnit || "";
        const period = btn.dataset.entPeriod || "month";
        const capRaw = btn.dataset.entCap || "";
        const usedRaw = btn.dataset.entUsed || "";
        const remRaw = btn.dataset.entRem || "";
        const resetRaw = btn.dataset.entReset || "";
        const url = btn.dataset.entUrl || "";
        const mode = btn.dataset.entMode || "reference";
        const periodLabel = period === "day" ? "今日" : (period === "static" ? "当前" : "当前周期");
        const unitSuffix = unit ? ("（" + unit + "）") : "";

        const titleEl = document.getElementById("entCalTitle");
        const urlEl = document.getElementById("entCalUrl");
        const descEl = document.getElementById("entCalDesc");
        const keyInp = document.getElementById("entCalKey");
        const periodInp = document.getElementById("entCalPeriod");
        const acctInp = document.getElementById("entCalAccountId");
        const remLbl = document.getElementById("entCalRemLabel");
        const usedLbl = document.getElementById("entCalUsedLabel");
        const capLbl = document.getElementById("entCalCapLabel");
        const remInp = document.getElementById("entCalRemaining");
        const usedInp = document.getElementById("entCalUsed");
        const capInp = document.getElementById("entCalCap");
        const resetRow = document.getElementById("entCalResetRow");
        const resetInp = document.getElementById("entCalResetText");
        const clrBtn = document.getElementById("btnEntCalClear");

        if (titleEl) titleEl.textContent = "校准 · " + title;
        if (urlEl) {
          if (url) { urlEl.href = url; urlEl.style.display = ""; }
          else { urlEl.style.display = "none"; }
        }
        if (descEl) {
          descEl.textContent = "填「" + periodLabel + "剩余」或「" + periodLabel + "已用」任一项即可，系统按上限自动换算。" + (period === "day" ? "跨日自动重置。" : (period === "month" ? "按订阅账单日重置，可顺手填官网显示的重置时间。" : ""));
        }
        if (keyInp) keyInp.value = key;
        if (periodInp) periodInp.value = period;
        if (acctInp) acctInp.value = acct.id || "";
        if (remLbl) remLbl.textContent = periodLabel + "剩余" + unitSuffix;
        if (usedLbl) usedLbl.textContent = periodLabel + "已用" + unitSuffix;
        if (capLbl) capLbl.textContent = "周期上限" + unitSuffix;
        if (capInp) capInp.value = capRaw;
        if (remInp) remInp.value = remRaw;
        if (usedInp) usedInp.value = usedRaw;
        if (resetRow) resetRow.style.display = period === "static" ? "none" : "";
        if (resetInp) resetInp.value = resetRaw;
        if (clrBtn) clrBtn.style.display = mode === "manual" ? "" : "none";

        dlg.showModal();
        if (key === "google_one_storage") usedInp?.focus();
        else remInp?.focus();
      };
    });
  }

  const quotaAccountForm = document.getElementById("quotaAccountForm");
  if (quotaAccountForm) {
    quotaAccountForm.onsubmit = async (e) => {
      e.preventDefault();
      const email = document.getElementById("qafEmail")?.value?.trim() || "";
      const label = document.getElementById("qafLabel")?.value?.trim() || "";
      const tier_override = document.getElementById("qafTier")?.value || "auto";
      const switch_to = Boolean(document.getElementById("qafSwitch")?.checked);
      if (!email && !label) {
        toast("请填写 Google 邮箱");
        return;
      }
      try {
        const res = await api("/api/cooperation/quota/accounts", {
          method: "POST",
          body: JSON.stringify({ email, label, tier_override, switch_to }),
        });
        document.getElementById("quotaAccountDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        toast("已保存账号：" + (label || email));
      } catch (err) {
        toast("保存账号失败：" + err.message);
      }
    };
  }

  const deepseekKeyForm = document.getElementById("deepseekKeyForm");
  if (deepseekKeyForm) {
    deepseekKeyForm.onsubmit = async (e) => {
      e.preventDefault();
      const deepseek_api_key = document.getElementById("qcfDeepseekKey")?.value?.trim() || "";
      const deepseek_base_url = document.getElementById("qcfDeepseekUrl")?.value?.trim() || "";
      const clear_deepseek_key = Boolean(document.getElementById("qcfClearDeepseekKey")?.checked);
      const body = { clear_deepseek_key };
      if (deepseek_api_key) body.deepseek_api_key = deepseek_api_key;
      if (deepseek_base_url) body.deepseek_base_url = deepseek_base_url;
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(body),
        });
        document.getElementById("deepseekKeyDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(true);
        }
        toast(clear_deepseek_key ? "已清除 DeepSeek API Key" : "DeepSeek API Key 已保存并刷新余额");
      } catch (err) {
        toast("保存 DeepSeek Key 失败：" + err.message);
      }
    };
  }

  const gcpBudgetForm = document.getElementById("gcpBudgetForm");
  if (gcpBudgetForm) {
    gcpBudgetForm.onsubmit = async (e) => {
      e.preventDefault();
      const budRaw = document.getElementById("qcfGcpBudget")?.value?.trim() || "";
      const usedRaw = document.getElementById("qcfGcpUsed")?.value?.trim() || "";
      const billRaw = document.getElementById("qcfGcpBillingId")?.value?.trim() || "";
      const body = { gcp_billing_account_id: billRaw };
      if (budRaw !== "") body.paid_api_monthly_usd = Number(budRaw);
      if (usedRaw !== "") body.paid_api_external_used_usd = Number(usedRaw);
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(body),
        });
        document.getElementById("gcpBudgetDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(true);
        }
        toast("GCP 赠金校准已保存");
      } catch (err) {
        toast("保存预算失败：" + err.message);
      }
    };
  }

  const btnDialogSyncGcp = document.getElementById("btnDialogSyncGcp");
  if (btnDialogSyncGcp) {
    btnDialogSyncGcp.onclick = async () => {
      btnDialogSyncGcp.disabled = true;
      btnDialogSyncGcp.textContent = "同步中…";
      try {
        const billRaw = document.getElementById("qcfGcpBillingId")?.value?.trim() || "";
        if (billRaw) {
          await api("/api/cooperation/quota/config", { method: "POST", body: JSON.stringify({ gcp_billing_account_id: billRaw }) });
        }
        const res = await api("/api/cooperation/quota/sync-gcp", { method: "POST", body: JSON.stringify({}) });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        toast(res?.message || (res?.ok ? "GCP 结算账户已同步" : "未能自动同步结算账户"));
      } catch (err) {
        toast("同步失败：" + err.message);
      } finally {
        btnDialogSyncGcp.disabled = false;
        btnDialogSyncGcp.textContent = "同步结算账户";
      }
    };
  }

  const aiStudioConfigForm = document.getElementById("aiStudioConfigForm");
  if (aiStudioConfigForm) {
    aiStudioConfigForm.onsubmit = async (e) => {
      e.preventDefault();
      const keyVal = document.getElementById("qcfAiStudioKey")?.value?.trim() || "";
      const projVal = document.getElementById("qcfGcpProjectId")?.value?.trim() || "";
      const monRaw = document.getElementById("qcfAiStudioMonthlyUsd")?.value?.trim() || "";
      const usedRaw = document.getElementById("qcfAiStudioUsedUsd")?.value?.trim() || "";
      const clearKey = Boolean(document.getElementById("qcfClearAiStudioKey")?.checked);
      const body = {
        clear_gemini_api_key: clearKey,
        gcp_project_id: projVal,
        ai_studio_monthly_usd: monRaw === "" ? "" : Number(monRaw),
        ai_studio_used_usd: usedRaw === "" ? "" : Number(usedRaw),
      };
      if (keyVal && !clearKey) body.gemini_api_key = keyVal;
      try {
        const res = await api("/api/cooperation/quota/config", {
          method: "POST",
          body: JSON.stringify(body),
        });
        document.getElementById("aiStudioConfigDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
          renderQuotaPill(res.quota);
        } else {
          await refreshQuotaPill(true);
        }
        toast(clearKey ? "已清除独立 Gemini API Key" : "AI Studio 配置已保存并完成探测");
      } catch (err) {
        toast("保存 AI Studio 配置失败：" + err.message);
      }
    };
  }

  const btnDialogProbeAiStudio = document.getElementById("btnDialogProbeAiStudio");
  if (btnDialogProbeAiStudio) {
    btnDialogProbeAiStudio.onclick = async () => {
      btnDialogProbeAiStudio.disabled = true;
      btnDialogProbeAiStudio.textContent = "探测中…";
      try {
        const res = await api("/api/cooperation/quota/ai-studio/refresh", { method: "POST", body: JSON.stringify({}) });
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        }
        toast(res?.message || (res?.ok ? "AI Studio 探测完成" : "探测失败"));
      } catch (err) {
        toast("探测失败：" + err.message);
      } finally {
        btnDialogProbeAiStudio.disabled = false;
        btnDialogProbeAiStudio.textContent = "0-Token 探测";
      }
    };
  }

  const entCalRemInp = document.getElementById("entCalRemaining");
  const entCalUsedInp = document.getElementById("entCalUsed");
  const entCalCapInp = document.getElementById("entCalCap");
  if (entCalRemInp && entCalUsedInp && entCalCapInp) {
    entCalRemInp.addEventListener("input", () => {
      const cap = Number(entCalCapInp.value);
      const rem = Number(entCalRemInp.value);
      if (entCalRemInp.value !== "" && Number.isFinite(cap) && cap > 0 && Number.isFinite(rem) && rem >= 0) {
        entCalUsedInp.value = String(Math.max(0, Math.round((cap - rem) * 100) / 100));
      }
    });
    entCalUsedInp.addEventListener("input", () => {
      const cap = Number(entCalCapInp.value);
      const used = Number(entCalUsedInp.value);
      if (entCalUsedInp.value !== "" && Number.isFinite(cap) && cap > 0 && Number.isFinite(used) && used >= 0) {
        entCalRemInp.value = String(Math.max(0, Math.round((cap - used) * 100) / 100));
      }
    });
  }

  const entitlementCalibrateForm = document.getElementById("entitlementCalibrateForm");
  if (entitlementCalibrateForm) {
    entitlementCalibrateForm.onsubmit = async (e) => {
      e.preventDefault();
      const key = document.getElementById("entCalKey")?.value || "";
      const period = document.getElementById("entCalPeriod")?.value || "month";
      const account_id = document.getElementById("entCalAccountId")?.value || "";
      const remRaw = document.getElementById("entCalRemaining")?.value?.trim() || "";
      const usedRaw = document.getElementById("entCalUsed")?.value?.trim() || "";
      const capRaw = document.getElementById("entCalCap")?.value?.trim() || "";
      const resetRaw = document.getElementById("entCalResetText")?.value?.trim() || "";
      if (!key) return;
      const capNum = capRaw !== "" && Number.isFinite(Number(capRaw)) && Number(capRaw) > 0 ? Number(capRaw) : null;
      if (remRaw === "" && usedRaw === "" && capNum === null) {
        toast("请填写当前剩余、已用或周期上限");
        return;
      }
      const payload = { key, period, account_id };
      if (capNum !== null) payload.cap = capNum;
      if (resetRaw !== "") payload.reset_text = resetRaw;
      if (remRaw !== "") payload.remaining = Number(remRaw);
      else if (usedRaw === "" && capNum !== null) {
        payload.remaining = capNum;
        payload.used = 0;
      }
      if (usedRaw !== "") payload.used = Number(usedRaw);
      try {
        const res = await api("/api/cooperation/quota/track", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        document.getElementById("entitlementCalibrateDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        toast("已保存手动校准");
      } catch (err) {
        toast("保存校准失败：" + err.message);
      }
    };
  }

  const btnEntCalClear = document.getElementById("btnEntCalClear");
  if (btnEntCalClear) {
    btnEntCalClear.onclick = async () => {
      const key = document.getElementById("entCalKey")?.value || "";
      const period = document.getElementById("entCalPeriod")?.value || "month";
      const account_id = document.getElementById("entCalAccountId")?.value || "";
      if (!key) return;
      try {
        const res = await api("/api/cooperation/quota/track", {
          method: "POST",
          body: JSON.stringify({ key, period, account_id, clear: true }),
        });
        document.getElementById("entitlementCalibrateDialog")?.close();
        if (res?.quota) {
          latestQuotaData = res.quota;
          renderQuotaDashboard(res.quota);
        } else {
          await refreshQuotaPill(false);
        }
        toast("已清除该项手动校准");
      } catch (err) {
        toast("清除失败：" + err.message);
      }
    };
  }

  const quotaPillBtn = document.getElementById("quotaPill");
  const quotaPopoverEl = document.getElementById("quotaPopover");
  if (quotaPillBtn && quotaPopoverEl) {
    quotaPillBtn.onclick = (e) => {
      e.stopPropagation();
      const quotaTab = document.querySelector('.tab-btn[data-tab="quota"]');
      const quotaView = document.getElementById("view-quota");
      if (quotaTab && quotaView && !quotaView.classList.contains("active")) {
        quotaTab.click();
        return;
      }
      quotaPopoverEl.classList.toggle("open");
      if (quotaPopoverEl.classList.contains("open") && latestQuotaData) {
        renderQuotaPopover(latestQuotaData);
      }
    };
    document.addEventListener("click", (e) => {
      if (quotaPopoverEl.classList.contains("open") && !e.target.closest("#quotaWrap")) {
        quotaPopoverEl.classList.remove("open");
      }
    });
  }

  function renderQuotaPill() {}
  async function refreshQuotaPill(force = false) {
    const pill = document.getElementById("quotaPill");
    const pillText = document.getElementById("quotaPillText");
    const pillBar = document.getElementById("quotaPillBar");
    try {
      const data = await api("/api/cooperation/quota" + (force ? "?force=1" : ""));
      latestQuotaData = data;
      saveQuotaLocalCache(data);
      renderQuotaDashboard(data);
      if (pill && data && data.available && data.label) {
        if (pillText) pillText.textContent = data.label;
        else pill.textContent = data.label;
        if (pillBar) {
          const pct = Number.isFinite(Number(data.pct)) ? Math.max(0, Math.min(100, Number(data.pct))) : 100;
          pillBar.style.width = pct.toFixed(0) + "%";
          pillBar.className = "quota-bar-fill " + quotaBarToneClass(pct);
        }
        pill.title = (data.title || "本机实时额度监控") + " · 点击切到额度总览";
        pill.style.display = "inline-flex";
        if (quotaPopoverEl && quotaPopoverEl.classList.contains("open")) {
          renderQuotaPopover(data);
        }
      } else if (pill) {
        pill.style.display = "none";
      }
    } catch {
      if (pill) pill.style.display = "none";
      revealQuotaProvidersRoot();
    }
  }

  // Expose clean hooks for modular Coding HUD (/cooperation/hud/hud.js)
  window.__COOPERATION_HOOKS__ = {
    api,
    toast,
    esc,
    copyText,
    loadState,
    getCurrentSession: () => currentGeminiSession,
    getQueueTarget: () => {
      if (selectedQueueTarget.mode === "new") {
        return { mode: "new", session_key: "", session_title: "新会话", is_new_session: true };
      }
      const resolved = resolveQueueTargetSession();
      return {
        mode: selectedQueueTarget.mode,
        session_key: resolved.session_key,
        session_title: resolved.session_title,
        is_new_session: false,
      };
    },
    sendPayloadToGemini,
    selectNewChatTarget,
    setQueueImageFromBase64: async (b64, name = "screenshot.png") => {
      if (!b64) return;
      if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) {
        toast("单条最多附带 " + MAX_QUEUE_IMAGES + " 张图片");
        return;
      }
      const rawDataUrl = "data:image/png;base64," + b64;
      const out = typeof window.__compressQueueImageDataUrl === "function"
        ? await window.__compressQueueImageDataUrl(rawDataUrl)
        : { dataUrl: rawDataUrl, base64: b64, origBytes: 0, finalBytes: 0, compressed: false };
      if (pendingImageAttachments.length >= MAX_QUEUE_IMAGES) return;
      const finalName = out.dataUrl.startsWith("data:image/jpeg") ? name.replace(/\\.png$/i, ".jpg") : name;
      pendingImageAttachments.push({
        name: finalName,
        base64: out.base64 || b64,
        dataUrl: out.dataUrl || rawDataUrl,
      });
      renderQueueImagesBar();
      if (out.compressed && out.origBytes > out.finalBytes + 20_000) {
        const kb0 = Math.round(out.origBytes / 1024);
        const kb1 = Math.round(out.finalBytes / 1024);
        toast("已附带区域截图（压缩 " + kb0 + "KB → " + kb1 + "KB，共 " + pendingImageAttachments.length + " 张）");
      } else {
        toast("已附带区域截图（共 " + pendingImageAttachments.length + " 张）");
      }
    },
  };

  // Passive zero-flash quota update pushed by native Gemini Cooperation.app every 5s whenever Usage window is open
  let lastPassiveQuotaSig = "";
  let lastPassiveQuotaAt = 0;
  window.__onPassiveGeminiQuotaUpdate = async (payload) => {
    if (!payload || !payload.ok) return;
    if (payload.current_used_pct == null && payload.weekly_used_pct == null) return;
    const sig = [
      payload.current_used_pct ?? "",
      payload.current_reset || "",
      payload.weekly_used_pct ?? "",
      payload.weekly_reset || "",
      payload.ai_credits_remaining ?? "",
      payload.updated_label || "",
    ].join("|");
    const now = Date.now();
    if (sig === lastPassiveQuotaSig && now - lastPassiveQuotaAt < 12000) return;
    lastPassiveQuotaSig = sig;
    lastPassiveQuotaAt = now;
    try {
      const saved = await api("/api/cooperation/quota/gemini-app", {
        method: "POST",
        body: JSON.stringify({
          account_id: latestQuotaData?.account?.id || "",
          current_used_pct: payload.current_used_pct,
          current_reset: payload.current_reset || "",
          weekly_used_pct: payload.weekly_used_pct,
          weekly_reset: payload.weekly_reset || "",
          ai_credits_remaining: payload.ai_credits_remaining ?? null,
          updated_label: payload.updated_label || "",
          source: "gemini_app_passive_ax",
        }),
      });
      if (saved?.quota) {
        latestQuotaData = saved.quota;
        renderQuotaDashboard(saved.quota);
      }
    } catch {}
  };

  // ===== SSE REAL-TIME SYNC =====
  let sseHadConnectedOnce = false;
  let sseWasDisconnected = false;
  function connectSse() {
    const isNativeHost = Boolean(window.webkit?.messageHandlers?.notifyLowQuota);
    const es = new EventSource(isNativeHost ? "/api/cooperation/events?native=1" : "/api/cooperation/events");
    es.onopen = () => {
      updateLiveSyncUi(true);
      if (sseHadConnectedOnce && sseWasDisconnected) {
        location.reload();
        return;
      }
      sseHadConnectedOnce = true;
      sseWasDisconnected = false;
    };
    es.addEventListener("desktop_notify", (e) => {
      if (!window.webkit?.messageHandlers?.notifyLowQuota) return;
      try {
        const d = JSON.parse(e?.data || "{}");
        const title = String(d?.title || "Gemini Cooperation").trim();
        const body = String(d?.body || "").trim();
        if (title || body) {
          window.webkit.messageHandlers.notifyLowQuota.postMessage({ title, body });
        }
      } catch {}
    });
    es.addEventListener("change", (e) => {
      let entity = "";
      try { entity = JSON.parse(e?.data || "{}")?.entity || ""; } catch {}
      const queueOnly = entity === "queue";
      if (_sseChangeTimer) clearTimeout(_sseChangeTimer);
      _sseChangeTimer = setTimeout(() => {
        _sseChangeTimer = null;
        loadState({ queueOnly }).catch(() => {});
        if (!queueOnly) syncMcpFeatureSetting();
      }, 120);
    });
    es.addEventListener("quota_updated", () => {
      refreshQuotaPill(false);
    });
    es.addEventListener("sync_gemini_quota_request", async (e) => {
      if (!window.webkit?.messageHandlers?.syncGeminiAppQuota) return;
      let data = {};
      try { data = JSON.parse(e.data || "{}"); } catch {}
      const reqId = String(data.req_id || "");
      const accountId = String(data.account_id || latestQuotaData?.account?.id || "");
      const silentOnly = data.silent_only !== false;
      try {
        const nativeRes = await callNativeSyncGeminiAppQuota({ silentOnly });
        if (nativeRes?.ok) {
          await api("/api/cooperation/quota/gemini-app", {
            method: "POST",
            body: JSON.stringify({
              sync_req_id: reqId,
              account_id: accountId,
              current_used_pct: nativeRes.current_used_pct,
              current_reset: nativeRes.current_reset || "",
              weekly_used_pct: nativeRes.weekly_used_pct,
              weekly_reset: nativeRes.weekly_reset || "",
              ai_credits_remaining: nativeRes.ai_credits_remaining ?? null,
              updated_label: nativeRes.updated_label || "",
              source: "gemini_app_ax",
            }),
          });
        } else {
          await api("/api/cooperation/quota/gemini-app", {
            method: "POST",
            body: JSON.stringify({
              sync_req_id: reqId,
              sync_failed: true,
              hint: nativeRes?.hint || "未能从 Gemini.app 读取官方用量",
            }),
          });
        }
      } catch (err) {
        api("/api/cooperation/quota/gemini-app", {
          method: "POST",
          body: JSON.stringify({ sync_req_id: reqId, sync_failed: true, hint: err?.message || "同步失败" }),
        }).catch(() => {});
      }
    });
    es.addEventListener("quota_updated", () => {
      refreshQuotaPill(false);
    });
    es.addEventListener("quota_wakeup_update", (e) => {
      try {
        const payload = JSON.parse(e.data || "{}");
        if (payload?.wakeup_states) {
          syncWakeupStatesFromServer(payload.wakeup_states);
        }
        if (payload?.pool && (payload.status === "done" || payload.status === "error")) {
          localWakingPools.set(payload.pool, {
            status: payload.status,
            startedAt: payload.started_at ? Date.parse(payload.started_at) : Date.now(),
            finishedAt: Date.now(),
            message: payload.message || "",
          });
          ensureWakeupTicker();
          if (payload.message) toast(payload.message);
        }
        if (payload?.quota) {
          latestQuotaData = payload.quota;
          renderQuotaDashboard(payload.quota);
        }
        if (payload?.status === "done") {
          setTimeout(() => { refreshQuotaPill(true); }, 1500);
        }
      } catch {}
    });
    for (const evtName of ["tool_event", "control_state", "changes_updated", "workspace_changed", "verify_gate", "external_sync", "pin_state", "pin_approval_required", "tunnel_updated", "research_job", "news_updated", "session_budget_warn", "session_budget_reset", "schema_status_updated", "mcp_hub_updated"]) {
      es.addEventListener(evtName, (e) => {
        try {
          const parsed = JSON.parse(e.data || "{}");
          if (evtName === "research_job" && parsed?.sessions_updated && typeof refreshWebSessions === "function") {
            refreshWebSessions();
          }
          window.__onCooperationSseEvent?.(evtName, parsed);
        } catch {}
      });
    }
    es.onerror = () => {
      sseWasDisconnected = true;
      updateLiveSyncUi(false);
      es.close();
      setTimeout(connectSse, 2500);
    };
  }

  // Strictly zero-popup auto-refresh: NEVER opens/flashes Gemini.app Settings window.
  // Gemini official quota updates 100% silently via:
  //   (1) Chrome extension extensions/gemini-web-bridge background sync (/api/cooperation/quota/web-sync), or
  //   (2) Passive zero-focus AXPress when Gemini.app's Usage window is already open/minimized in background.
  loadState().then(() => {
    if (state?.settings) {
      applyQueueFeatureUi(state.settings.queue_enabled !== false);
      applyNewsFeatureUi(state.settings.news_enabled !== false);
      applyNewsExtraSourcesUi(Boolean(state.settings.news_extra_sources_enabled));
      applyHostsFeatureUi(state.settings.hosts_enabled !== false);
      applyQueueAutomationSettingsUi(state.settings);
      applyAutoUpdateSettingUi(state.settings.auto_check_updates !== false);
      // Startup update check after settings load: auto-applies hot updates only; shell updates show dots/banner only.
      checkUnifiedUpdates({ silent: true, autoApplyHot: true }).catch(() => {});
      // Periodic 30-minute auto-update check (plus resume-from-hidden check after 15m)
      setInterval(() => {
        checkUnifiedUpdates({ silent: true, autoApplyHot: true }).catch(() => {});
      }, 30 * 60 * 1000);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && (Date.now() - lastUnifiedUpdateCheckAt) >= 15 * 60 * 1000) {
          checkUnifiedUpdates({ silent: true, autoApplyHot: true }).catch(() => {});
        }
      });
      if (!onbAutoPromptChecked && !state.settings.onboarding_completed && window.webkit?.messageHandlers?.getPermissionsStatus) {
        onbAutoPromptChecked = true;
        setTimeout(() => openOnboardingWizard(1), 550);
      } else {
        setTimeout(() => { window.__gcMaybeAutoOpenDiscoveryDrawer?.(); }, 150);
      }
    }
  }).catch(() => {});
  syncMcpFeatureSetting();
  connectSse();
  // Instant 0ms warm hydration so top Quota panel & bottom Providers panel appear together with zero split
  if (!hydrateQuotaFromLocalCache()) {
    setTimeout(revealQuotaProvidersRoot, 2500);
  }
  refreshQuotaPill();
  setTimeout(() => { getDispatchBusyState({ includeSidebar: true }).catch(() => {}); }, 1200);
  document.querySelector('.tab-btn[data-tab="conversations"]')?.addEventListener("click", () => {
    getDispatchBusyState({ includeSidebar: true }).catch(() => {});
  });
  // Auto-refresh Quota dashboard every 60s while visible (SSE pushes instant updates; strictly silent, zero popups)
  setInterval(() => {
    if (!document.hidden && document.getElementById("view-quota")?.classList.contains("active")) {
      refreshQuotaPill(false);
      window.__COOPERATION_NEWS__?.refreshQuotaResetBanner?.(false)?.catch?.(() => {});
    }
  }, 60000);
  setInterval(() => {
    if (!document.hidden) {
      getDispatchBusyState({ includeSidebar: true }).catch(() => {});
    }
  }, 60000);
})();`;
