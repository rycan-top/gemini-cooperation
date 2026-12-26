import { readJsonBody, sendJson } from "./helpers.js";
import {
  loadProvidersConfig, saveProvidersConfig, publicProvidersView,
  setAccountSecret, fetchQuota, parseResetLabelToIso, scanInstalledProviders,
  getQuotaHistory, detectLocalProviderPlan, bindCliAuthSlot, activateCliAuthSlot,
  PRESET_PROVIDERS, EXTRA_DETECTABLE_PROVIDERS,
} from "../providers.js";
import {
  getDiscoverySettings,
  updateDiscoverySettings,
  discoverLocalAccounts,
  confirmDiscoveredAccounts,
  discoverImportableKeyConfigs,
  importDiscoveredKeyConfigs,
} from "../account_discovery.js";
import { getSetting, setSetting } from "../db.js";
import { notify } from "../../platform.js";
import { loadQuotaNotifyConfig } from "../quota.js";
import { processProviderQuotaAlerts } from "../quota_alerts.js";
import { clearDetectAgentsCache } from "../../tools/local_agents.js";
import { defaultQuotaEngine, isUnifiedQuotaEngineEnabled } from "../quota_model.js";

async function evaluateProviderAlertIfEnabled(provider, account, snapshot) {
  if (!provider || provider.enabled === false || process.env.GC_DISABLE_QUOTA_NOTIFY === "1") {
    return { notifications: [], deliveries: [], active: [] };
  }
  try {
    return await processProviderQuotaAlerts(provider, account, snapshot, {
      config: loadQuotaNotifyConfig(),
      getSettingFn: getSetting,
      setSettingFn: setSetting,
      notifyFn: notify,
    });
  } catch (err) {
    console.warn("[quota-alerts] provider evaluation failed:", err?.message || err);
    return { notifications: [], deliveries: [], active: [] };
  }
}

// Multi-provider quota panel API. Secrets are write-only (never returned).
export async function handleProvidersRoutes(req, res, pathname, url, ctx = {}) {
  if (!pathname.startsWith("/api/cooperation/providers")) return false;
  if (pathname === "/api/cooperation/providers" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      config: publicProvidersView(),
      discovery: discoverLocalAccounts(),
      discoverySettings: getDiscoverySettings(),
      ...(isUnifiedQuotaEngineEnabled() ? {
        unifiedRecords: defaultQuotaEngine.getAllCachedRecords(),
        channelSwitches: defaultQuotaEngine.getChannelSwitchesView(),
      } : {}),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/scan" && req.method === "GET") {
    clearDetectAgentsCache();
    const items = scanInstalledProviders();
    sendJson(res, 200, {
      ok: true,
      items,
      config: publicProvidersView(),
      discovery: discoverLocalAccounts({ installedItems: items }),
      discoverySettings: getDiscoverySettings(),
      scannedAt: new Date().toISOString(),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/discover-accounts" && req.method === "GET") {
    sendJson(res, 200, {
      ...discoverLocalAccounts(),
      settings: getDiscoverySettings(),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/importable-configs" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      items: discoverImportableKeyConfigs(),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/history" && req.method === "GET") {
    const pid = String(url?.searchParams?.get("providerId") || "").trim();
    const aid = String(url?.searchParams?.get("accountId") || "").trim();
    const days = Number(url?.searchParams?.get("days") || 30);
    sendJson(res, 200, { ok: true, history: pid && aid ? getQuotaHistory(pid, aid, days) : [] });
    return true;
  }
  if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "method not allowed" }); return true; }
  const body = await readJsonBody(req).catch(() => ({}));
  if (pathname === "/api/cooperation/providers/discovery-settings") {
    const settings = updateDiscoverySettings({
      enabled: body.enabled,
      ignoreFingerprint: body.ignoreFingerprint || "",
      ignoreFingerprints: Array.isArray(body.ignoreFingerprints) ? body.ignoreFingerprints : null,
      resetIgnored: Boolean(body.resetIgnored),
    });
    sendJson(res, 200, {
      ok: true,
      settings,
      discovery: discoverLocalAccounts(),
      importable: discoverImportableKeyConfigs(),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/confirm-discovered") {
    const result = await confirmDiscoveredAccounts({
      candidateIds: Array.isArray(body.candidateIds) ? body.candidateIds : [],
      mode: body.mode === "update" ? "update" : "add",
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return true;
    }
    sendJson(res, 200, {
      ...result,
      config: publicProvidersView(),
      discovery: discoverLocalAccounts(),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/import-configs") {
    const result = await importDiscoveredKeyConfigs({
      importIds: Array.isArray(body.importIds) ? body.importIds : [],
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return true;
    }
    sendJson(res, 200, {
      ...result,
      config: publicProvidersView(),
      importable: discoverImportableKeyConfigs(),
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/quick-add-key") {
    const pid = String(body.providerId || "").trim().toLowerCase();
    const rawKey = String(body.key || "").trim();
    if (!pid || !rawKey) {
      sendJson(res, 400, { ok: false, error: "请选择厂商并填写 API Key" });
      return true;
    }
    const cfg = loadProvidersConfig();
    let p = cfg.providers.find((x) => x.id === pid);
    if (!p) {
      const preset = [...PRESET_PROVIDERS, ...EXTRA_DETECTABLE_PROVIDERS].find((x) => x.id === pid);
      if (!preset) {
        sendJson(res, 404, { ok: false, error: "未找到该厂商预设" });
        return true;
      }
      p = {
        ...preset,
        enabled: true,
        order: cfg.providers.length + 1,
        activeAccountId: `${pid}-main`,
        accounts: [{ id: `${pid}-main`, label: "主账号", plan: "", authType: "api_key", authRef: `keychain:quota:${pid}-main` }],
      };
      cfg.providers.push(p);
    }
    p.enabled = true;
    const keyLast4 = rawKey.length >= 4 ? rawKey.slice(-4) : rawKey;
    const label = String(body.label || "").trim().slice(0, 40) || `${p.name} ···${keyLast4}`;
    let acct = null;
    if (p.accounts.length === 1 && p.accounts[0].label === "主账号" && !p.accounts[0].calibration) {
      acct = p.accounts[0];
      acct.label = label;
      acct.authType = "api_key";
    } else {
      const aid = `${pid}-${Date.now().toString(36)}`;
      acct = { id: aid, label, plan: p.adapter === "balance_api" ? "按量" : "", authType: "api_key", authRef: `keychain:quota:${aid}` };
      p.accounts.push(acct);
    }
    const detPlan = detectLocalProviderPlan(pid);
    if (detPlan?.plan) acct.plan = detPlan.plan;
    p.activeAccountId = acct.id;
    setAccountSecret(acct.authRef, rawKey);
    saveProvidersConfig(cfg);
    const snapshot = await fetchQuota(p, acct);
    const alertRes = await evaluateProviderAlertIfEnabled(p, acct, snapshot);
    sendJson(res, 200, {
      ok: true,
      accountId: acct.id,
      config: publicProvidersView(),
      snapshot,
      history: getQuotaHistory(p.id, acct.id, 30),
      low_alerts: alertRes.active,
      quota_notifications: alertRes.notifications,
      quota_notification_deliveries: alertRes.deliveries,
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/config") {
    // Save whole config (enable/disable, order, add/remove provider/account, active ids).
    // Auto-populate account.plan from local tool config files when available;
    // if unavailable, preserve any existing plan without clearing it.
    const incoming = body.config || body;
    const prevCfg = loadProvidersConfig();
    const planHints = {};
    if (incoming && Array.isArray(incoming.providers)) {
      for (const p of incoming.providers) {
        if (!p || !Array.isArray(p.accounts)) continue;
        const prevP = prevCfg.providers.find((x) => x.id === p.id);
        if (prevP && p.activeAccountId && prevP.activeAccountId !== p.activeAccountId) {
          try { activateCliAuthSlot(p.id, p.activeAccountId); } catch {}
        }
        const detected = detectLocalProviderPlan(p.id);
        if (detected.plan) {
          const activeAcct = p.accounts.find((a) => a && a.id === p.activeAccountId) || p.accounts[0];
          if (activeAcct) activeAcct.plan = detected.plan;
          planHints[p.id] = detected;
        } else if (detected.reason) {
          planHints[p.id] = detected;
        }
      }
    }
    const cfg = saveProvidersConfig(incoming);
    sendJson(res, 200, { ok: true, config: publicProvidersView(), saved: cfg.providers.length, planHints });
    return true;
  }
  if (pathname === "/api/cooperation/providers/bind-cli-slot") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === body.providerId);
    const a = p?.accounts.find((x) => x.id === (body.accountId || p.activeAccountId));
    if (!p || !a) { sendJson(res, 404, { ok: false, error: "账号不存在" }); return true; }
    const resBind = bindCliAuthSlot(p.id, a.id);
    if (!resBind.ok) { sendJson(res, 400, resBind); return true; }
    const detected = detectLocalProviderPlan(p.id);
    if (detected.plan) {
      a.plan = detected.plan;
      saveProvidersConfig(cfg);
    }
    const snapshot = await fetchQuota(p, a);
    sendJson(res, 200, { ok: true, config: publicProvidersView(), snapshot });
    return true;
  }
  if (pathname === "/api/cooperation/providers/key") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === body.providerId);
    const a = p?.accounts.find((x) => x.id === body.accountId);
    if (!a) { sendJson(res, 404, { ok: false, error: "账号不存在" }); return true; }
    setAccountSecret(a.authRef, String(body.key || "").trim());
    sendJson(res, 200, { ok: true, config: publicProvidersView() });
    return true;
  }
  if (pathname === "/api/cooperation/providers/calibrate") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === body.providerId);
    const a = p?.accounts.find((x) => x.id === body.accountId);
    if (!a) { sendJson(res, 404, { ok: false, error: "账号不存在" }); return true; }
    if (body.clear) {
      delete a.calibration;
    } else {
      const hasSecondary = body.secondaryUsedPercent !== undefined && body.secondaryUsedPercent !== "" && body.secondaryUsedPercent !== null;
      const hasCredits = body.creditsRemaining !== undefined && body.creditsRemaining !== "" && body.creditsRemaining !== null && Number.isFinite(Number(body.creditsRemaining));
      const cRem = hasCredits ? Math.max(0, Number(body.creditsRemaining)) : null;
      const cTotRaw = body.creditsTotal !== undefined && body.creditsTotal !== "" && body.creditsTotal !== null ? Number(body.creditsTotal) : null;
      const cTot = cTotRaw !== null && Number.isFinite(cTotRaw) && cTotRaw > 0 ? cTotRaw : null;
      const cUnit = String(body.creditsUnit || "积分").trim().slice(0, 12) || "积分";
      const hasExplicitPct = body.usedPercent !== undefined && body.usedPercent !== "" && body.usedPercent !== null && Number.isFinite(Number(body.usedPercent));
      const effUsedPct = hasExplicitPct
        ? Number(body.usedPercent)
        : (hasCredits && cTot ? Math.min(100, Math.max(0, Math.round(((cTot - cRem) / cTot) * 1000) / 10)) : 0);
      a.calibration = {
        label: String(body.label || a.calibration?.label || "周限额").trim().slice(0, 24) || "周限额",
        usedPercent: effUsedPct,
        resetAt: String(body.resetAt || ""),
        syncedAt: new Date().toISOString(),
        ...(hasCredits ? { credits: { remaining: cRem, total: cTot, unit: cUnit } } : {}),
        ...(hasSecondary ? {
          secondaryWindow: {
            label: String(body.secondaryLabel || "5h 窗口").trim().slice(0, 24) || "5h 窗口",
            usedPercent: Number(body.secondaryUsedPercent) || 0,
            resetAt: String(body.secondaryResetAt || ""),
          },
        } : {}),
      };
      if (body.plan !== undefined) a.plan = String(body.plan || "").slice(0, 20);
    }
    saveProvidersConfig(cfg);
    const snapshot = await fetchQuota(p, a);
    const alertRes = await evaluateProviderAlertIfEnabled(p, a, snapshot);
    sendJson(res, 200, {
      ok: true,
      config: publicProvidersView(),
      snapshot,
      low_alerts: alertRes.active,
      quota_notifications: alertRes.notifications,
      quota_notification_deliveries: alertRes.deliveries,
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/muse-sync") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === "muse" || x.adapter === "muse_app");
    if (!p) { sendJson(res, 404, { ok: false, error: "未找到 Muse 配置" }); return true; }
    const a = p.accounts.find((x) => x.id === (body.accountId || p.activeAccountId)) || p.accounts[0];
    if (!a) { sendJson(res, 404, { ok: false, error: "未找到 Muse 账号" }); return true; }
    const resetLabel = String(body.resetLabel || body.reset_label || "").trim().slice(0, 60);
    const resetAt = String(body.resetAt || body.reset_at || "") || parseResetLabelToIso(resetLabel);
    const usedRaw = body.usedPercent !== undefined ? body.usedPercent : body.used_pct;
    a.calibration = {
      label: "周限额",
      usedPercent: Number(usedRaw) || 0,
      resetAt,
      resetLabel,
      source: "muse_app_ax",
      syncedAt: new Date().toISOString(),
    };
    if (body.plan && String(body.plan).trim()) {
      a.plan = String(body.plan).trim().slice(0, 20);
    }
    saveProvidersConfig(cfg);
    const snapshot = await fetchQuota(p, a);
    const alertRes = await evaluateProviderAlertIfEnabled(p, a, snapshot);
    sendJson(res, 200, {
      ok: true,
      config: publicProvidersView(),
      snapshot,
      history: getQuotaHistory(p.id, a.id, 30),
      low_alerts: alertRes.active,
      quota_notifications: alertRes.notifications,
      quota_notification_deliveries: alertRes.deliveries,
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/quota") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === body.providerId) || cfg.providers[0];
    const a = p.accounts.find((x) => x.id === body.accountId) || p.accounts[0];
    const snapshot = await fetchQuota(p, a);
    const localPlan = detectLocalProviderPlan(p.id);
    const resolvedPlan = String(snapshot?.plan || localPlan.plan || "").trim().slice(0, 20);
    let configChanged = false;
    if (resolvedPlan && resolvedPlan !== a.plan) {
      a.plan = resolvedPlan;
      saveProvidersConfig(cfg);
      configChanged = true;
    }
    const alertRes = await evaluateProviderAlertIfEnabled(p, a, snapshot);
    sendJson(res, 200, {
      ok: true,
      snapshot,
      ...(configChanged ? { config: publicProvidersView() } : {}),
      history: getQuotaHistory(p.id, a.id, 30),
      low_alerts: alertRes.active,
      quota_notifications: alertRes.notifications,
      quota_notification_deliveries: alertRes.deliveries,
    });
    return true;
  }
  if (pathname === "/api/cooperation/providers/import") {
    const cfg = saveProvidersConfig(body.config || body);
    sendJson(res, 200, { ok: true, config: publicProvidersView(), imported: cfg.providers.length });
    return true;
  }
  sendJson(res, 404, { ok: false, error: "unknown providers route" });
  return true;
}
