import { toolEvents } from "../../audit.js";
import {
  completeResearchJob,
  createResearchJob,
  getResearchJobStatus,
  getWebBridgeStatus,
  getWebSessions,
  listResearchJobs,
  pollNextWebBridgeJob,
  recordWebSessions,
  registerWebBridgeStream,
  unregisterWebBridgeStream,
  waitForWebBridgeClaim,
} from "../../research_bridge.js";
import { consumeWebQuotaRefreshFlag } from "../quota.js";
import { backfillWebQueueSessionTitle, organizeConversation } from "../db.js";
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
  if (pathname === "/api/cooperation/research/bridge/stream" && req.method === "GET") {
    const origin = String(req.headers.origin || "");
    const allowOrigin =
      origin.startsWith("chrome-extension://") ||
      origin === "https://gemini.google.com" ||
      origin.startsWith("http://127.0.0.1") ||
      origin.startsWith("http://localhost")
        ? origin
        : "http://127.0.0.1:3848";
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": allowOrigin,
    });
    const tabUrl = String(url?.searchParams?.get("tab_url") || "");
    const extVer = String(url?.searchParams?.get("ext_ver") || "");
    const conn = { res };
    registerWebBridgeStream(conn, { tab_url: tabUrl, extension_version: extVer });
    ctx.broadcastSse?.("research_job", { bridge_changed: true, online: true });
    try {
      res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    } catch {}

    const onJob = (job) => {
      if (job && job.status === "queued_for_web") {
        try {
          res.write(`event: job\ndata: ${JSON.stringify({ id: job.id })}\n\n`);
        } catch {}
      }
    };
    toolEvents.on("research_job_updated", onJob);

    const keepalive = setInterval(() => {
      try {
        res.write(`: ping\n\n`);
      } catch {}
    }, 15000);

    req.on("close", () => {
      clearInterval(keepalive);
      toolEvents.off("research_job_updated", onJob);
      unregisterWebBridgeStream(conn, (st) => {
        ctx.broadcastSse?.("research_job", { bridge_changed: true, online: st.online });
      });
    });
    return true;
  }

  if (pathname === "/api/cooperation/research/bridge/sessions" && req.method === "GET") {
    sendBridgeJson(req, res, 200, { ok: true, ...getWebSessions(), web_bridge: getWebBridgeStatus() });
    return true;
  }

  if (pathname === "/api/cooperation/research/bridge/sessions" && req.method === "POST") {
    const body = await readJsonBody(req).catch(() => ({}));
    const saved = recordWebSessions(body || {});
    let backfilled = 0;
    for (const c of saved.conversations) {
      try {
        organizeConversation({
          title: c.title,
          gemini_conv_id: c.id,
          session_key: `web:${c.id}`,
        });
        const bf = backfillWebQueueSessionTitle({
          gemini_conv_id: c.id,
          session_key: `web:${c.id}`,
          session_title: c.title,
          active: Boolean(c.active),
        });
        backfilled += Number(bf?.updated || 0);
      } catch {
        // non-fatal if db busy
      }
    }
    const activeConv = saved.conversations.find((c) => c && c.active) || null;
    ctx.broadcastSse?.("research_job", {
      sessions_updated: true,
      active_conv_id: activeConv?.id || "",
      active_title: activeConv?.title || "",
      backfilled,
    });
    sendBridgeJson(req, res, 200, { ok: true, count: saved.conversations.length, backfilled });
    return true;
  }

  if (pathname === "/api/cooperation/research/bridge/poll" && req.method === "GET") {
    const prevBridge = getWebBridgeStatus();
    const tabUrl = String(url?.searchParams?.get("tab_url") || "");
    const extVer = String(url?.searchParams?.get("ext_ver") || "");
    const busyRaw = url?.searchParams?.get("busy");
    const busy = busyRaw === "1" ? true : busyRaw === "0" ? false : undefined;
    const result = pollNextWebBridgeJob({ tab_url: tabUrl, extension_version: extVer, busy });
    const nextBridge = result?.web_bridge || {};
    if (prevBridge.online !== nextBridge.online || prevBridge.tab_url !== nextBridge.tab_url || prevBridge.busy !== nextBridge.busy) {
      ctx.broadcastSse?.("research_job", { bridge_changed: true, online: nextBridge.online, tab_url: nextBridge.tab_url, busy: nextBridge.busy });
    }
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
      conv_id: body?.conv_id || "",
      tab_url: body?.tab_url || "",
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
      if (body?.wait_for_claim && created?.job?.target === "gemini_web") {
        const claimRes = await waitForWebBridgeClaim(created.job.id, Number(body?.claim_timeout_ms) || 4500);
        if (!claimRes.claimed) {
          ctx.broadcastSse?.("research_job", claimRes.job || created.job);
          sendJson(res, 200, {
            ok: false,
            claimed: false,
            web_bridge_online: Boolean(getWebBridgeStatus().online),
            error: claimRes.job?.error || "浏览器扩展未响应（请确认扩展已开启且已打开 gemini.google.com 标签页）",
          });
          return true;
        }
        if (claimRes.job && (claimRes.job.status === "failed" || claimRes.job.status === "needs_attention")) {
          sendJson(res, 200, {
            ok: false,
            claimed: true,
            error: claimRes.job.error || "Gemini 网页版未能接收消息",
          });
          return true;
        }
        if (claimRes.job && claimRes.job.mode === "chat" && claimRes.job.status === "running") {
          sendJson(res, 200, {
            ok: false,
            claimed: true,
            ambiguous: true,
            job: claimRes.job,
            error: "Gemini 网页版仍在上传/处理中，暂未确认是否发出（已保留待确认，避免重复发送）",
          });
          return true;
        }
        sendJson(res, 200, { ...created, claimed: true, job: claimRes.job || created.job });
        return true;
      }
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
