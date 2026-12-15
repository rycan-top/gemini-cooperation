import { getPinGateStatus, resolvePinApproval, updatePinGateConfig } from "../../pin_gate.js";
import { readJsonBody, sendJson } from "./helpers.js";

/**
 * Local-only (:3848) First-Operation PIN Authorization Gate API routes.
 */
export async function handlePinRoutes(req, res, pathname, _url, ctx) {
  if (pathname === "/api/cooperation/pin/status" && req.method === "GET") {
    sendJson(res, 200, getPinGateStatus());
    return true;
  }

  if (pathname === "/api/cooperation/pin/config" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const updated = updatePinGateConfig({
      enabled: body?.enabled,
      ttl_minutes: body?.ttl_minutes,
      lock_now: Boolean(body?.lock_now),
      unlock_now: Boolean(body?.unlock_now),
    });
    const status = getPinGateStatus();
    ctx.broadcastSse?.("pin_state", status);
    sendJson(res, 200, { ok: true, config: updated, status });
    return true;
  }

  if (pathname === "/api/cooperation/pin/decision" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const outcome = resolvePinApproval({
      id: body?.id,
      pin: body?.pin,
      action: body?.action || "allow_window",
    });
    if (!outcome.ok) {
      sendJson(res, 400, outcome);
      return true;
    }
    ctx.broadcastSse?.("pin_state", outcome.status);
    sendJson(res, 200, outcome);
    return true;
  }

  return false;
}
