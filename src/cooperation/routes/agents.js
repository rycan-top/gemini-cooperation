import { readJsonBody, sendJson } from "./helpers.js";
import {
  AGENT_DICTIONARY,
  listAgentsView,
  setAgentEnabled,
  upsertCustomAgent,
  removeCustomAgent,
  probeEnabledCliAgents,
} from "../../tools/local_agents.js";
import { getLocalAuthStatusByProvider } from "../account_discovery.js";

const AGENT_PROVIDER_FALLBACK = {
  codex: "openai",
  "codex-desktop": "openai",
  claude: "anthropic",
  "claude-desktop": "anthropic",
  opencode: "opencode",
  "opencode-desktop": "opencode",
  kimi: "kimi-code",
  grok: "xai",
  muse: "muse",
  gemini: "gemini",
};
const DICT_PROVIDER_BY_ID = new Map(
  (Array.isArray(AGENT_DICTIONARY) ? AGENT_DICTIONARY : [])
    .filter((d) => d && d.id && d.providerId)
    .map((d) => [d.id, d.providerId]),
);

function enrichAgentsWithAuthStatus(view) {
  if (!view || !Array.isArray(view.agents)) return view;
  let authMap = {};
  try {
    authMap = getLocalAuthStatusByProvider();
  } catch {
    authMap = {};
  }
  return {
    ...view,
    agents: view.agents.map((a) => {
      const pid = String(
        a?.provider_id || a?.providerId || DICT_PROVIDER_BY_ID.get(a.id) || AGENT_PROVIDER_FALLBACK[a.id] || "",
      ).trim().toLowerCase();
      const out = pid ? { ...a, provider_id: pid } : { ...a };
      // Antigravity CLI/Desktop & Gemini.app use their own built-in OAuth, not personal Gemini CLI
      if (a.id === "agy" || a.id === "antigravity-desktop" || a.id === "gemini-desktop" || a.id === "gemini-app") {
        return out;
      }
      const st = pid && authMap[pid] ? authMap[pid] : null;
      return st ? { ...out, auth_status: st } : out;
    }),
  };
}

// Local multi-agent panel API: fact-based installed detection (magpie-style
// display groups), per-agent enable switches (dispatchable channels only),
// and optional user custom CLI registration. Dispatch stays on the MCP tool.
export async function handleAgentsRoutes(req, res, pathname, url, ctx = {}) {
  if (!pathname.startsWith("/api/cooperation/agents")) return false;
  try {
    if (pathname === "/api/cooperation/agents" && req.method === "GET") {
      const force = url?.searchParams?.get("refresh") === "1";
      sendJson(res, 200, enrichAgentsWithAuthStatus(await listAgentsView({ force })));
      return true;
    }
    if (pathname === "/api/cooperation/agents/toggle" && req.method === "POST") {
      if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
      const body = await readJsonBody(req).catch(() => ({}));
      const enabled = setAgentEnabled(String(body.id || ""), Boolean(body.enabled));
      sendJson(res, 200, { ok: true, id: body.id, enabled, ...enrichAgentsWithAuthStatus(await listAgentsView({ force: true })) });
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
      sendJson(res, 200, { ok: true, custom: saved, ...enrichAgentsWithAuthStatus(await listAgentsView({ force: true })) });
      return true;
    }
    if (pathname === "/api/cooperation/agents/custom" && req.method === "DELETE") {
      if (ctx.verifyMutationAuth && !ctx.verifyMutationAuth(req, res)) return true;
      const id = url?.searchParams?.get("id") || (await readJsonBody(req).catch(() => ({}))).id || "";
      removeCustomAgent(id);
      sendJson(res, 200, { ok: true, removed: id, ...enrichAgentsWithAuthStatus(await listAgentsView({ force: true })) });
      return true;
    }
    sendJson(res, 404, { ok: false, error: "unknown agents route" });
    return true;
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    return true;
  }
}
