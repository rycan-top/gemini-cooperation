import { ensureLocalMcpServer, getTunnelStatus, probeLocalMcp, switchTunnel } from "../../tunnel.js";
import { readJsonBody, sendJson } from "./helpers.js";

/**
 * Local-only (:3848) Tunnel One-Click Selector API routes.
 */
export async function handleTunnelRoutes(req, res, pathname, _url, ctx) {
  if (pathname === "/api/cooperation/tunnel/status" && req.method === "GET") {
    const probePublic = _url?.searchParams?.get("probe") === "1";
    const forceProbe = _url?.searchParams?.get("force") === "1";
    const status = await getTunnelStatus({ probePublic, forceProbe });
    sendJson(res, 200, status);
    return true;
  }

  if (pathname === "/api/cooperation/tunnel/start-local" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const port = Number(body?.port || process.env.MAC_MCP_PORT || 3847);
    try {
      await ensureLocalMcpServer(port);
      const deadline = Date.now() + 1800;
      while (Date.now() < deadline) {
        const probed = await probeLocalMcp(port);
        if (probed.healthy) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      const status = await getTunnelStatus({ port, probePublic: true, forceProbe: true });
      ctx.broadcastSse?.("tunnel_updated", status);
      sendJson(res, 200, status);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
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
        forceRestart: body?.force_restart === true,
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
