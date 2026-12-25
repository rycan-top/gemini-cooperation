import { readJsonBody, sendJson } from "./helpers.js";
import {
  loadProvidersConfig, saveProvidersConfig, publicProvidersView,
  setAccountSecret, fetchQuota, parseResetLabelToIso, scanInstalledProviders,
  getQuotaHistory,
} from "../providers.js";
import { clearDetectAgentsCache } from "../../tools/local_agents.js";

// Multi-provider quota panel API. Secrets are write-only (never returned).
export async function handleProvidersRoutes(req, res, pathname, url, ctx = {}) {
  if (!pathname.startsWith("/api/cooperation/providers")) return false;
  if (pathname === "/api/cooperation/providers" && req.method === "GET") {
    sendJson(res, 200, { ok: true, config: publicProvidersView() });
    return true;
  }
  if (pathname === "/api/cooperation/providers/scan" && req.method === "GET") {
    clearDetectAgentsCache();
    sendJson(res, 200, { ok: true, items: scanInstalledProviders(), config: publicProvidersView(), scannedAt: new Date().toISOString() });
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
  if (pathname === "/api/cooperation/providers/config") {
    // Save whole config (enable/disable, order, add/remove provider/account, active ids).
    // Strip any secret-like fields defensively.
    const cfg = saveProvidersConfig(body.config || body);
    sendJson(res, 200, { ok: true, config: publicProvidersView(), saved: cfg.providers.length });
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
      a.calibration = {
        label: String(body.label || a.calibration?.label || "周限额").trim().slice(0, 24) || "周限额",
        usedPercent: Number(body.usedPercent) || 0,
        resetAt: String(body.resetAt || ""),
        syncedAt: new Date().toISOString(),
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
    sendJson(res, 200, { ok: true, config: publicProvidersView(), snapshot: await fetchQuota(p, a) });
    return true;
  }
  if (pathname === "/api/cooperation/providers/muse-sync") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === "muse" || x.adapter === "muse_app");
    if (!p) { sendJson(res, 404, { ok: false, error: "未找到 Muse 配置" }); return true; }
    const a = p.accounts.find((x) => x.id === (body.accountId || p.activeAccountId)) || p.accounts[0];
    if (!a) { sendJson(res, 404, { ok: false, error: "未找到 Muse 账号" }); return true; }
    const resetLabel = String(body.resetLabel || "").trim().slice(0, 60);
    const resetAt = String(body.resetAt || "") || parseResetLabelToIso(resetLabel);
    a.calibration = {
      label: "周限额",
      usedPercent: Number(body.usedPercent) || 0,
      resetAt,
      resetLabel,
      source: "muse_app_ax",
      syncedAt: new Date().toISOString(),
    };
    if (body.plan && String(body.plan).trim()) {
      a.plan = String(body.plan).trim().slice(0, 20);
    }
    saveProvidersConfig(cfg);
    sendJson(res, 200, { ok: true, config: publicProvidersView(), snapshot: await fetchQuota(p, a) });
    return true;
  }
  if (pathname === "/api/cooperation/providers/quota") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === body.providerId) || cfg.providers[0];
    const a = p.accounts.find((x) => x.id === body.accountId) || p.accounts[0];
    const snapshot = await fetchQuota(p, a);
    sendJson(res, 200, { ok: true, snapshot, history: getQuotaHistory(p.id, a.id, 30) });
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
