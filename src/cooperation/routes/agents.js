import { readJsonBody, sendJson } from "./helpers.js";
import {
  listAgentsView,
  setAgentEnabled,
  upsertCustomAgent,
  removeCustomAgent,
  probeEnabledCliAgents,
} from "../../tools/local_agents.js";

// Local multi-agent panel API: fact-based installed detection (magpie-style
// display groups), per-agent enable switches (dispatchable channels only),
// and optional user custom CLI registration. Dispatch stays on the MCP tool.
export async function handleAgentsRoutes(req, res, pathname, url, ctx = {}) {
  if (!pathname.startsWith("/api/cooperation/agents")) return false;
  try {
    if (pathname === "/api/cooperation/agents" && req.method === "GET") {
      const force = url?.searchParams?.get("refresh") === "1";
      sendJson(res, 200, await listAgentsView({ force }));
      return true;
    }
    if (pathname === "/api/cooperation/agents/toggle" && req.method === "POST") {
      if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
      const body = await readJsonBody(req).catch(() => ({}));
      const enabled = setAgentEnabled(String(body.id || ""), Boolean(body.enabled));
      sendJson(res, 200, { ok: true, id: body.id, enabled, ...(await listAgentsView({ force: true })) });
      return true;
    }
    if (pathname === "/api/cooperation/agents/probe" && req.method === "POST") {
      if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
      const body = await readJsonBody(req).catch(() => ({}));
      const ids = Array.isArray(body.ids)
        ? body.ids
        : (body.id ? [String(body.id)] : null);
      const timeoutMs = Number.isFinite(Number(body.timeout_ms)) ? Number(body.timeout_ms) : 25_000;
      const probeRes = await probeEnabledCliAgents({ ids, timeoutMs, force: true });
      sendJson(res, 200, probeRes);
      return true;
    }
    if (pathname === "/api/cooperation/agents/custom" && req.method === "POST") {
      if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
      const body = await readJsonBody(req).catch(() => ({}));
      const saved = upsertCustomAgent(body);
      sendJson(res, 200, { ok: true, custom: saved, ...(await listAgentsView({ force: true })) });
      return true;
    }
    if (pathname === "/api/cooperation/agents/custom" && req.method === "DELETE") {
      if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
      const id = url?.searchParams?.get("id") || (await readJsonBody(req).catch(() => ({}))).id || "";
      removeCustomAgent(id);
      sendJson(res, 200, { ok: true, removed: id, ...(await listAgentsView({ force: true })) });
      return true;
    }
    sendJson(res, 404, { ok: false, error: "unknown agents route" });
    return true;
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    return true;
  }
}
