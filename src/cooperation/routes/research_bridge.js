import {
  completeResearchJob,
  createResearchJob,
  getResearchJobStatus,
  listResearchJobs,
  pollNextWebBridgeJob,
} from "../../research_bridge.js";
import { consumeWebQuotaRefreshFlag } from "../quota.js";
import { readJsonBody, sendJson } from "./helpers.js";

function sendBridgeJson(req, res, status, payload) {
  const origin = String(req.headers.origin || "");
  const allowOrigin =
    origin.startsWith("chrome-extension://") ||
    origin === "https://gemini.google.com" ||
    origin.startsWith("http://127.0.0.1") ||
    origin.startsWith("http://localhost")
      ? origin
      : "http://127.0.0.1:3848";
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "Content-Type, Accept, X-Cooperation-Token",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(JSON.stringify(payload));
}

/**
 * Cooperation & Chrome Extension Web Bridge routes for dual-target (Gemini Web + Gemini.app) reverse research.
 */
export async function handleResearchBridgeRoutes(req, res, pathname, url, ctx) {
  // ===== CHROME EXTENSION WEB BRIDGE (127.0.0.1 ONLY) =====
  if (pathname === "/api/cooperation/research/bridge/poll" && req.method === "GET") {
    const tabUrl = String(url?.searchParams?.get("tab_url") || "");
    const extVer = String(url?.searchParams?.get("ext_ver") || "");
    const result = pollNextWebBridgeJob({ tab_url: tabUrl, extension_version: extVer });
    sendBridgeJson(req, res, 200, {
      ...result,
      refresh_quota: consumeWebQuotaRefreshFlag(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/research/bridge/complete" && req.method === "POST") {
    const origin = String(req.headers.origin || "");
    const isExtOrigin = origin.startsWith("chrome-extension://") || origin === "https://gemini.google.com";
    if (!isExtOrigin && !ctx.verifyMutationAuth(req, res)) return true;

    const body = await readJsonBody(req).catch(() => ({}));
    const jobId = String(body?.job_id || "").trim();
    if (!jobId) {
      sendBridgeJson(req, res, 400, { ok: false, error: "job_id is required" });
      return true;
    }
    const status = body?.needs_attention
      ? "needs_attention"
      : body?.error
        ? "failed"
        : "completed";
    const outcome = await completeResearchJob(jobId, {
      result_markdown: body?.result_markdown || "",
      status,
      source: "gemini_web_bridge",
      error: body?.error || "",
    });
    ctx.broadcastSse?.("research_job", outcome.job || { id: jobId, status });
    sendBridgeJson(req, res, outcome.ok ? 200 : 400, outcome);
    return true;
  }

  // ===== COOPERATION UI ROUTES =====
  if (pathname === "/api/cooperation/research/jobs" && req.method === "GET") {
    const limit = Number(url?.searchParams?.get("limit") || 20);
    sendJson(res, 200, listResearchJobs({ limit }));
    return true;
  }

  if (pathname === "/api/cooperation/research/jobs" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      const created = await createResearchJob(body || {});
      ctx.broadcastSse?.("research_job", created.job);
      sendJson(res, 200, created);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  const jobMatch = pathname.match(/^\/api\/cooperation\/research\/jobs\/([^/]+)(?:\/(complete|cancel))?$/);
  if (jobMatch) {
    const jobId = decodeURIComponent(jobMatch[1]);
    const action = jobMatch[2] || "";

    if (!action && req.method === "GET") {
      const st = getResearchJobStatus(jobId);
      sendJson(res, st.ok ? 200 : 404, st);
      return true;
    }

    if (action === "complete" && req.method === "POST") {
      if (!ctx.verifyMutationAuth(req, res)) return true;
      const body = await readJsonBody(req).catch(() => ({}));
      const outcome = await completeResearchJob(jobId, {
        result_markdown: body?.result_markdown || "",
        status: "completed",
        source: String(body?.source || "cooperation_ui"),
      });
      if (outcome.ok) ctx.broadcastSse?.("research_job", outcome.job);
      sendJson(res, outcome.ok ? 200 : 400, outcome);
      return true;
    }

    if (action === "cancel" && req.method === "POST") {
      if (!ctx.verifyMutationAuth(req, res)) return true;
      const outcome = await completeResearchJob(jobId, {
        status: "cancelled",
        source: "cooperation_ui",
        error: "Cancelled by user in Cooperation UI",
      });
      if (outcome.ok) ctx.broadcastSse?.("research_job", outcome.job);
      sendJson(res, outcome.ok ? 200 : 400, outcome);
      return true;
    }
  }

  return false;
}
