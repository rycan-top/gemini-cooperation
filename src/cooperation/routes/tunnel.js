import { getTunnelStatus, switchTunnel } from "../../tunnel.js";
import { readJsonBody, sendJson } from "./helpers.js";

/**
 * Local-only (:3848) Tunnel One-Click Selector API routes.
 */
export async function handleTunnelRoutes(req, res, pathname, _url, ctx) {
  if (pathname === "/api/cooperation/tunnel/status" && req.method === "GET") {
    const status = await getTunnelStatus();
    sendJson(res, 200, status);
    return true;
  }

  if (pathname === "/api/cooperation/tunnel/switch" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      const hasNgrokDomain = Object.prototype.hasOwnProperty.call(body || {}, "ngrok_domain");
      const hasCustomPublicUrl = Object.prototype.hasOwnProperty.call(body || {}, "custom_public_url");
      const status = await switchTunnel({
        provider: body?.provider,
        port: Number(body?.port || process.env.MAC_MCP_PORT || 3847),
        ...(hasNgrokDomain ? { ngrokDomain: String(body?.ngrok_domain ?? "").trim() } : {}),
        ...(hasCustomPublicUrl ? { customPublicUrl: String(body?.custom_public_url ?? "").trim() } : {}),
        waitForReady: body?.wait_for_ready === true,
        onUpdate: (nextStatus) => {
          ctx.broadcastSse?.("tunnel_updated", nextStatus);
        },
      });
      ctx.broadcastSse?.("tunnel_updated", status);
      sendJson(res, 200, status);
    } catch (err) {
      if (err?.unsupported) {
        sendJson(res, 200, {
          ok: false,
          unsupported: true,
          code: err.code || "UNSUPPORTED_PLATFORM",
          feature: err.feature || "tunnel",
          platform: process.platform,
          error: err.message,
        });
      } else {
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
    }
    return true;
  }

  return false;
}
