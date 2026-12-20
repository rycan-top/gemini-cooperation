import { readJsonBody, sendJson } from "./helpers.js";
import {
  loadProvidersConfig, saveProvidersConfig, publicProvidersView,
  setAccountSecret, fetchQuota,
} from "../providers.js";

// Multi-provider quota panel API. Secrets are write-only (never returned).
export async function handleProvidersRoutes(req, res, pathname, url, ctx = {}) {
  if (!pathname.startsWith("/api/cooperation/providers")) return false;
  if (pathname === "/api/cooperation/providers" && req.method === "GET") {
    sendJson(res, 200, { ok: true, config: publicProvidersView() });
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
    a.calibration = { usedPercent: Number(body.usedPercent) || 0, resetAt: String(body.resetAt || ""), syncedAt: new Date().toISOString() };
    if (body.plan) a.plan = String(body.plan).slice(0, 20);
    saveProvidersConfig(cfg);
    sendJson(res, 200, { ok: true, config: publicProvidersView(), snapshot: await fetchQuota(p, a) });
    return true;
  }
  if (pathname === "/api/cooperation/providers/quota") {
    const cfg = loadProvidersConfig();
    const p = cfg.providers.find((x) => x.id === body.providerId) || cfg.providers[0];
    const a = p.accounts.find((x) => x.id === body.accountId) || p.accounts[0];
    sendJson(res, 200, { ok: true, snapshot: await fetchQuota(p, a) });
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
