import { homeDir } from "../../platform.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendFileToActiveCheckpoint, getSetting, setSetting } from "../db.js";
import { processQuotaAlerts } from "../quota_alerts.js";
import { notify } from "../../platform.js";
import { attachQuotaHealth } from "../quota_health.js";
import {
  COPY_CREDITS_MULTIPLIER_NOTE,
  COPY_UNAVAILABLE,
  COPY_UNOFFICIAL_NOTICE,
  QUOTA_SOURCE_LABELS,
  defaultQuotaEngine,
  geminiQuotaToUnifiedRecords,
  isUnifiedQuotaEngineEnabled,
} from "../quota_model.js";
import {
  deleteQuotaAccount,
  getCooperationQuota,
  refreshAiStudioStatusLive,
  refreshDeepSeekBalanceLive,
  requestWebQuotaRefresh,
  saveGeminiAppOfficialQuota,
  saveWebQuotaTelemetry,
  setQuotaTierOverride,
  startFleetWakeupAsync,
  switchQuotaAccount,
  syncGcpCreditsLive,
  updateFleetQuotaConfig,
  updateManualEntitlementUsage,
  upsertQuotaAccount,
} from "../quota.js";
import { emitToolEvent, emitWorkspaceChange } from "../../audit.js";
import { getControlState } from "../../control.js";
import { createFileSnapshot } from "../../snapshot.js";
import { runGetAntigravityTaskStatus, runStartAntigravityTask } from "../../tools/antigravity.js";
import { parseTranscriptSummary, runGetDesktopTaskStatus, runStartDesktopTask } from "../../tools/desktop.js";
import { getActiveWorkspaceInfo, getEffectiveWorkspaceDir } from "../../tools/workspace.js";
import { assertPathAllowed } from "../../utils.js";
import {
  readFileIfExists,
  readJsonBody,
  sendJson,
  summarizeHandoffMarkdown,
} from "./helpers.js";

const BRAIN_ROOT = path.join(homeDir(), ".gemini", "antigravity", "brain");
const pendingGeminiQuotaSyncs = new Map();

async function findLatestBrainTranscript() {
  try {
    const entries = await fsp.readdir(BRAIN_ROOT, { withFileTypes: true });
    let latest = null;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(BRAIN_ROOT, ent.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = await fsp.stat(tPath);
        if (!latest || st.mtimeMs > latest.mtimeMs) {
          latest = { conversation_id: ent.name, path: tPath, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString() };
        }
      } catch {
        // skip
      }
    }
    return latest;
  } catch {
    return null;
  }
}

function formatHandoffMarkdown({ workspace, updatedBy = "Gemini.app", goal, completed, inProgress, nextSteps, notes }) {
  const fmtList = (arr) => {
    const clean = (Array.isArray(arr) ? arr : String(arr || "").split("\n"))
      .map((s) => String(s || "").replace(/^[-*]\s*/, "").trim())
      .filter(Boolean);
    return clean.length ? clean.map((s) => `- ${s}`).join("\n") : "- (none)";
  };
  return [
    "# HANDOFF",
    "",
    `- **Updated At**: ${new Date().toISOString()}`,
    `- **Updated By**: ${updatedBy}`,
    `- **Workspace**: \`${workspace}\``,
    "",
    "## Goal",
    String(goal || "继续推进当前工作区开发任务").trim(),
    "",
    "## Completed",
    fmtList(completed),
    "",
    "## In Progress",
    fmtList(inProgress),
    "",
    "## Next Steps",
    fmtList(nextSteps),
    "",
    "## Key Decisions & Notes",
    String(notes || "(none)").trim(),
    "",
  ].join("\n");
}

export async function handleSyncRoutes(req, res, pathname, url, ctx) {
  // ===== GET ROUTES =====
  if (pathname === "/api/cooperation/quota" && req.method === "GET") {
    const force = url?.searchParams?.get("force") === "1" || url?.searchParams?.get("force") === "true";
    const accountId = String(url?.searchParams?.get("account") || "").trim();
    const result = await getCooperationQuota({ force, accountId });
    // Quota refresh path: run the low-quota alert engine on every poll.
    // Persisted fired-state makes repeat polls no-ops; only live-account
    // snapshots may push (historical snapshots must not alert).
    let quotaNotifications = [];
    let quotaDeliveries = [];
    if (result?.account?.is_live !== false && process.env.GC_DISABLE_QUOTA_NOTIFY !== "1") {
      try {
        const alertResult = await processQuotaAlerts(result, {
          config: result?.quota_config?.notify || {},
          getSettingFn: getSetting,
          setSettingFn: setSetting,
          notifyFn: notify,
        });
        quotaNotifications = alertResult.notifications;
        quotaDeliveries = alertResult.deliveries;
      } catch (err) {
        console.warn("[quota-alerts] evaluation failed:", err?.message || err);
      }
    }
    if (isUnifiedQuotaEngineEnabled()) {
      try {
        for (const rec of geminiQuotaToUnifiedRecords(result)) {
          defaultQuotaEngine.putRecord(rec);
        }
      } catch {}
    }
    sendJson(res, 200, attachQuotaHealth({
      ...result,
      quota_notifications: quotaNotifications,
      quota_notification_deliveries: quotaDeliveries,
    }));
    return true;
  }

  if (pathname === "/api/cooperation/quota/unified" && req.method === "GET") {
    sendJson(res, 200, {
      ok: true,
      enabled: isUnifiedQuotaEngineEnabled(),
      records: defaultQuotaEngine.getAllCachedRecords(),
      channelSwitches: defaultQuotaEngine.getChannelSwitchesView(),
      sourceLabels: QUOTA_SOURCE_LABELS,
      copy: {
        unofficialNotice: COPY_UNOFFICIAL_NOTICE,
        unavailable: COPY_UNAVAILABLE,
        creditsMultiplierNote: COPY_CREDITS_MULTIPLIER_NOTE,
      },
    });
    return true;
  }

  if (pathname === "/api/cooperation/quota/channel-switches" && req.method === "POST") {
    if (!ctx?.verifyMutationAuth?.(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const pid = String(body?.providerId || "").trim().toLowerCase();
    if (!pid || typeof body?.enabled !== "boolean") {
      sendJson(res, 400, { ok: false, error: "需要提供 providerId 与 enabled 布尔值" });
      return true;
    }
    const channelSwitches = defaultQuotaEngine.setChannelEnabled(pid, body.enabled);
    ctx?.broadcastSse?.("quota_updated", { source: "channel_switch", providerId: pid, enabled: body.enabled });
    sendJson(res, 200, {
      ok: true,
      channelSwitches,
      records: defaultQuotaEngine.getAllCachedRecords(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/quota/web-sync" && req.method === "POST") {
    const origin = String(req.headers.origin || "");
    const isAllowedExt =
      origin.startsWith("chrome-extension://") ||
      origin === "https://gemini.google.com" ||
      origin === "https://one.google.com" ||
      origin === "https://labs.google" ||
      origin === "https://colab.research.google.com" ||
      origin === "https://jules.google.com";
    if (!isAllowedExt && !ctx.verifyMutationAuth(req, res)) return true;

    const body = await readJsonBody(req).catch(() => ({}));
    const saved = saveWebQuotaTelemetry(body || {});
    if (saved.updated) {
      ctx.broadcastSse?.("quota_updated", { account_id: saved.account_id, source: "web_auto" });
    }
    const allowOrigin = isAllowedExt ? origin : "http://127.0.0.1:3848";
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Headers": "Content-Type, Accept, X-Cooperation-Token",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    });
    res.end(JSON.stringify(saved));
    return true;
  }

  if (pathname === "/api/cooperation/quota/accounts" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req);
    const saved = upsertQuotaAccount(body || {});
    const refreshed = await getCooperationQuota({ force: false });
    sendJson(res, 200, { ...saved, quota: refreshed });
    return true;
  }

  if (pathname === "/api/cooperation/quota/accounts/switch" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req);
    const switched = switchQuotaAccount(body?.account_id || body?.id || "", body?.scope || "");
    const refreshed = await getCooperationQuota({ force: false });
    sendJson(res, 200, { ...switched, quota: refreshed });
    return true;
  }

  if (pathname.startsWith("/api/cooperation/quota/accounts/") && req.method === "DELETE") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const targetId = decodeURIComponent(pathname.slice("/api/cooperation/quota/accounts/".length));
    try {
      const removed = deleteQuotaAccount(targetId);
      const refreshed = await getCooperationQuota({ force: false });
      sendJson(res, 200, { ...removed, quota: refreshed });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || "删除账号失败" });
    }
    return true;
  }

  if (pathname === "/api/cooperation/quota/gemini-app" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req);
    const syncReqId = String(body?.sync_req_id || "").trim();
    if (body?.sync_failed && syncReqId) {
      const waiter = pendingGeminiQuotaSyncs.get(syncReqId);
      if (waiter) {
        pendingGeminiQuotaSyncs.delete(syncReqId);
        waiter.resolve({ ok: false, hint: String(body?.hint || "同步官方用量失败") });
      }
      sendJson(res, 200, { ok: true, acknowledged: true });
      return true;
    }
    const saved = saveGeminiAppOfficialQuota(body || {});
    const refreshed = await getCooperationQuota({ force: false });
    if (syncReqId) {
      const waiter = pendingGeminiQuotaSyncs.get(syncReqId);
      if (waiter) {
        pendingGeminiQuotaSyncs.delete(syncReqId);
        waiter.resolve({ ok: true, ...saved, quota: refreshed });
      }
    }
    ctx.broadcastSse?.("quota_updated", { account_id: saved.account_id, official_quota: saved.official_quota });
    sendJson(res, 200, { ...saved, quota: refreshed });
    return true;
  }

  if (pathname === "/api/cooperation/quota/gemini-app/sync" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const allowOpenChannelB = Boolean(body?.allow_open_channel_b);

    // Priority 1: Channel A (Chrome Web Bridge extension — 100% zero-popup background RPC)
    const channelARes = await requestWebQuotaRefresh(4500);
    if (channelARes?.ok) {
      const refreshed = await getCooperationQuota({ force: false });
      sendJson(res, 200, { ok: true, channel: "A", official_quota: channelARes.official_quota, quota: refreshed });
      return true;
    }

    // Priority 2: Channel B (Gemini.app open/minimized Usage window; only opens once & minimizes on explicit manual click)
    const reqId = `gsync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const waitMs = allowOpenChannelB ? 12000 : 6500;
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingGeminiQuotaSyncs.delete(reqId);
        resolve({
          ok: false,
          channel: "none",
          silent_skip: !allowOpenChannelB,
          hint: "通道 A (Chrome 扩展) 未连接且通道 B 暂未返回，请确认 Gemini.app 与 Gemini Cooperation.app 正在运行",
        });
      }, waitMs);
      pendingGeminiQuotaSyncs.set(reqId, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val?.ok ? { ...val, channel: "B" } : { ...val, channel: "none" });
        },
      });
      ctx.broadcastSse?.("sync_gemini_quota_request", {
        req_id: reqId,
        account_id: String(body?.account_id || ""),
        silent_only: !allowOpenChannelB,
      });
    });
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === "/api/cooperation/quota/web-sync" && req.method === "POST") {
    const origin = String(req.headers.origin || "");
    const isAllowedExt =
      origin.startsWith("chrome-extension://") ||
      origin === "https://gemini.google.com" ||
      origin === "https://one.google.com" ||
      origin === "https://labs.google" ||
      origin === "https://colab.research.google.com" ||
      origin === "https://jules.google.com";
    if (!isAllowedExt && !ctx.verifyMutationAuth(req, res)) return true;

    const body = await readJsonBody(req).catch(() => ({}));
    const saved = saveWebQuotaTelemetry(body || {});
    if (saved.updated) {
      ctx.broadcastSse?.("quota_updated", { account_id: saved.account_id, source: "web_auto" });
    }
    const allowOrigin = isAllowedExt ? origin : "http://127.0.0.1:3848";
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Headers": "Content-Type, Accept, X-Cooperation-Token",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    });
    res.end(JSON.stringify(saved));
    return true;
  }

  if (pathname === "/api/cooperation/quota/track" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req);
    const saved = body.tier_override !== undefined
      ? setQuotaTierOverride(body.tier_override, body.account_id || "")
      : updateManualEntitlementUsage({
          key: body.key,
          used: body.used,
          remaining: body.remaining,
          cap: body.cap,
          reset_text: body.reset_text,
          clear: Boolean(body.clear),
          period: body.period || "month",
          account_id: body.account_id || "",
        });
    const refreshed = await getCooperationQuota({ force: false });
    sendJson(res, 200, { ...saved, quota: refreshed });
    return true;
  }

  if (pathname === "/api/cooperation/quota/config" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const saved = updateFleetQuotaConfig(body || {});
      if (body?.deepseek_api_key || body?.deepseek_base_url) {
        await refreshDeepSeekBalanceLive();
      }
      if (body?.gemini_api_key || body?.clear_gemini_api_key || body?.gcp_project_id !== undefined) {
        await refreshAiStudioStatusLive({ force: true });
      }
      const shouldForce = Boolean(
        body?.paid_api_monthly_usd !== undefined ||
        body?.paid_api_external_used_usd !== undefined ||
        body?.ai_studio_monthly_usd !== undefined ||
        body?.ai_studio_used_usd !== undefined ||
        body?.gcp_billing_account_id !== undefined,
      );
      const refreshed = await getCooperationQuota({ force: shouldForce });
      sendJson(res, 200, { ...saved, quota: refreshed });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || "保存配置失败" });
    }
    return true;
  }

  if (pathname === "/api/cooperation/quota/ai-studio/refresh" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const probeRes = await refreshAiStudioStatusLive({ force: true });
    const refreshed = await getCooperationQuota({ force: false });
    sendJson(res, 200, { ...probeRes, quota: refreshed });
    return true;
  }

  if (pathname === "/api/cooperation/quota/deepseek/refresh" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const dsRes = await refreshDeepSeekBalanceLive();
    const refreshed = await getCooperationQuota({ force: false });
    sendJson(res, 200, { ...dsRes, quota: refreshed });
    return true;
  }

  if (pathname === "/api/cooperation/quota/sync-gcp" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const syncRes = await syncGcpCreditsLive();
    const refreshed = await getCooperationQuota({ force: syncRes.ok });
    sendJson(res, 200, { ...syncRes, quota: refreshed });
    return true;
  }

  if (pathname === "/api/cooperation/quota/wakeup" && req.method === "POST") {
    if (!ctx.verifyMutationAuth(req, res)) return true;
    const body = await readJsonBody(req).catch(() => ({}));
    const wakeRes = startFleetWakeupAsync({
      pool: body?.pool || "",
      onUpdate: (donePayload) => {
        ctx.broadcastSse?.("quota_wakeup_update", donePayload);
      },
    });
    if (!wakeRes.deduped) {
      ctx.broadcastSse?.("quota_wakeup_update", wakeRes);
    }
    sendJson(res, wakeRes.status === "running" ? 202 : 200, wakeRes);
    return true;
  }

  if (pathname === "/api/cooperation/sync/external-status" && req.method === "GET") {
    const info = await getActiveWorkspaceInfo();
    const ws = info.active_workspace;
    const files = {};
    if (ws) {
      for (const name of ["HANDOFF.md", "PLAN.md", "RESEARCH_NOTE.md"]) {
        const p = path.join(ws, name);
        try {
          const st = await fsp.stat(p);
          files[name] = { exists: true, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString(), size: st.size };
        } catch {
          files[name] = { exists: false, mtimeMs: 0, mtime: null, size: 0 };
        }
      }
    }
    const latestTranscript = await findLatestBrainTranscript();
    const latestMtimeMs = Math.max(
      files["HANDOFF.md"]?.mtimeMs || 0,
      files["PLAN.md"]?.mtimeMs || 0,
      files["RESEARCH_NOTE.md"]?.mtimeMs || 0,
      latestTranscript?.mtimeMs || 0,
    );
    sendJson(res, 200, {
      ok: true,
      workspace: ws,
      files,
      latest_transcript: latestTranscript,
      latest_mtime_ms: latestMtimeMs,
    });
    return true;
  }

  if (pathname === "/api/cooperation/handoff/status" && req.method === "GET") {
    const engine = String(url?.searchParams?.get("engine") || "desktop").toLowerCase();
    const taskId = String(url?.searchParams?.get("task_id") || "latest").trim();
    try {
      const status =
        engine === "cli"
          ? await runGetAntigravityTaskStatus({ task_id: taskId, tail_chars: 3000 })
          : await runGetDesktopTaskStatus({ task_id: taskId, tail_chars: 3000 });
      sendJson(res, 200, { ok: true, engine, status });
    } catch (err) {
      sendJson(res, 200, { ok: false, engine, error: err.message });
    }
    return true;
  }

  // ===== MUTATION ROUTES =====
  if (
    pathname === "/api/cooperation/sync/push-handoff" ||
    pathname === "/api/cooperation/sync/save-research-note" ||
    pathname === "/api/cooperation/sync/notify-ide" ||
    pathname === "/api/cooperation/sync/pull-summary" ||
    pathname === "/api/cooperation/handoff/preview" ||
    pathname === "/api/cooperation/handoff/execute"
  ) {
    if (!ctx.verifyMutationAuth(req, res)) return true;

    try {
      if (pathname === "/api/cooperation/sync/push-handoff" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停已激活，禁止写入 HANDOFF.md。" });
          return true;
        }
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const handoffPath = path.join(ws, "HANDOFF.md");
        assertPathAllowed(handoffPath);

        const content = body.markdown
          ? String(body.markdown)
          : formatHandoffMarkdown({
              workspace: ws,
              updatedBy: body.updated_by || "Gemini.app",
              goal: body.goal,
              completed: body.completed,
              inProgress: body.in_progress,
              nextSteps: body.next_steps,
              notes: body.notes,
            });
        await fsp.writeFile(handoffPath, content, "utf8");
        emitToolEvent({ tool: "sync_push_handoff", hint: path.basename(ws), status: "ok", elapsed_ms: 0 });
        ctx.broadcastSse("external_sync", { action: "pushed_handoff", workspace: ws, path: handoffPath });
        sendJson(res, 200, { ok: true, path: handoffPath, bytes: Buffer.byteLength(content, "utf8"), content });
        return true;
      }

      if (pathname === "/api/cooperation/sync/save-research-note" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停已激活，禁止写入 RESEARCH_NOTE.md。" });
          return true;
        }
        const body = await readJsonBody(req);
        const rawContent = String(body.content || "").trim();
        if (!rawContent) {
          sendJson(res, 400, { ok: false, error: "调研内容不能为空" });
          return true;
        }
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const requestedName = String(body.filename || "RESEARCH_NOTE.md").trim() || "RESEARCH_NOTE.md";
        if (path.isAbsolute(requestedName)) {
          sendJson(res, 400, { ok: false, error: "filename 必须是工作区内的相对路径（如 RESEARCH_NOTE.md）" });
          return true;
        }
        const resolvedWs = path.resolve(ws);
        const targetPath = path.resolve(resolvedWs, requestedName);
        if (targetPath === resolvedWs || !targetPath.startsWith(resolvedWs + path.sep)) {
          sendJson(res, 400, { ok: false, error: "不允许写入当前工作区目录之外的路径" });
          return true;
        }
        assertPathAllowed(targetPath);

        const relFilename = path.relative(resolvedWs, targetPath);
        const title = String(body.title || "").trim() || "Gemini 调研结论";
        const now = new Date().toISOString();
        const existed = fs.existsSync(targetPath);
        let snap = null;
        if (existed) {
          snap = await createFileSnapshot(targetPath);
          if (snap?.id) {
            appendFileToActiveCheckpoint(resolvedWs, {
              file: relFilename,
              abs_path: targetPath,
              snapshot_id: snap.id,
            });
          }
        } else {
          await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        }

        let finalMarkdown = "";
        const appended = Boolean(body.append && existed);
        if (appended) {
          const prev = await fsp.readFile(targetPath, "utf8");
          finalMarkdown = `${prev.trimEnd()}\n\n---\n\n## ${title}\n\n- **Appended At**: ${now}\n- **Source**: Gemini.app\n\n${rawContent}\n`;
        } else {
          finalMarkdown = [
            `# ${title}`,
            "",
            `- **Updated At**: ${now}`,
            `- **Source**: Gemini.app (Reverse Research Handoff)`,
            `- **Workspace**: \`${resolvedWs}\``,
            "",
            "---",
            "",
            rawContent,
            "",
          ].join("\n");
        }

        await fsp.writeFile(targetPath, finalMarkdown, "utf8");

        let linkedHandoff = false;
        if (body.also_link_handoff === true) {
          const handoffPath = path.join(resolvedWs, "HANDOFF.md");
          if (fs.existsSync(handoffPath)) {
            const hPrev = await fsp.readFile(handoffPath, "utf8");
            if (!hPrev.includes(relFilename)) {
              await fsp.writeFile(
                handoffPath,
                `${hPrev.trimEnd()}\n\n- **Research Note**: \`${relFilename}\` — ${title} (${now})\n`,
                "utf8",
              );
              linkedHandoff = true;
            }
          }
        }

        emitToolEvent({
          tool: "sync_save_research",
          hint: `${path.basename(resolvedWs)}/${relFilename}`,
          status: "ok",
          elapsed_ms: 0,
        });
        emitWorkspaceChange({ workspace: resolvedWs, file: relFilename, action: "save_research_note" });
        ctx.broadcastSse("external_sync", {
          action: "saved_research_note",
          workspace: resolvedWs,
          path: targetPath,
          filename: relFilename,
        });

        const handoffPrompt = `@${relFilename} 请先阅读该调研结论并直接按其中的方案实施，无需重复探索已调研的文件。`;
        sendJson(res, 200, {
          ok: true,
          workspace: resolvedWs,
          path: targetPath,
          filename: relFilename,
          bytes: Buffer.byteLength(finalMarkdown, "utf8"),
          appended,
          linked_handoff: linkedHandoff,
          snapshot_id: snap?.id || null,
          handoff_prompt: handoffPrompt,
        });
        return true;
      }

      if (pathname === "/api/cooperation/sync/notify-ide" && req.method === "POST") {
        const body = await readJsonBody(req);
        const payload = {
          source: "gemini-cooperation",
          event: body.event || "handoff_updated",
          workspace: body.workspace || "",
          summary: String(body.summary || "").slice(0, 4000),
          ts: new Date().toISOString(),
        };
        const targetUrl = String(body.url || process.env.MAC_MCP_IDE_NOTIFY_URL || "").trim();
        if (targetUrl) {
          // Strict loopback guard so notify-ide can never exfiltrate data off-machine
          let parsed;
          try {
            parsed = new URL(targetUrl);
          } catch {
            sendJson(res, 400, { ok: false, error: "Invalid notify-ide URL" });
            return true;
          }
          if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) {
            sendJson(res, 403, { ok: false, error: "notify-ide only allows loopback (127.0.0.1 / localhost) endpoints" });
            return true;
          }
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 2000);
          try {
            const ideRes = await fetch(targetUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
              signal: ctrl.signal,
            });
            sendJson(res, 200, { ok: ideRes.ok, delivered: ideRes.ok, mode: "http", status: ideRes.status });
            return true;
          } catch (err) {
            sendJson(res, 200, { ok: false, delivered: false, mode: "http", error: err.message });
            return true;
          } finally {
            clearTimeout(timer);
          }
        }
        sendJson(res, 200, { ok: true, delivered: false, mode: "clipboard_fallback", payload });
        return true;
      }

      if (pathname === "/api/cooperation/sync/pull-summary" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const parts = [`[外部 Agent 最新进展同步 · ${path.basename(ws)}]`];

        const hRaw = await readFileIfExists(path.join(ws, "HANDOFF.md"));
        if (hRaw.trim()) {
          parts.push(`\n### HANDOFF.md\n${summarizeHandoffMarkdown(hRaw, 2400)}`);
        }
        const pRaw = await readFileIfExists(path.join(ws, "PLAN.md"));
        if (pRaw.trim()) {
          const openItems = pRaw
            .split("\n")
            .filter((l) => /^\s*[-*]\s+\[ \]/.test(l))
            .slice(0, 8);
          if (openItems.length) {
            parts.push(`\n### PLAN.md 未完成项\n${openItems.join("\n")}`);
          }
        }

        const latestTranscript = await findLatestBrainTranscript();
        if (latestTranscript) {
          try {
            const tSummary = await parseTranscriptSummary(latestTranscript.conversation_id, { tailChars: 1500 });
            if (tSummary?.lastResponse) {
              parts.push(`\n### Antigravity 最近会话摘要 (${latestTranscript.conversation_id.slice(0, 8)})\n${tSummary.lastResponse.slice(0, 1200)}`);
            }
          } catch {
            // ignore transcript parse error
          }
        }

        sendJson(res, 200, {
          ok: true,
          workspace: ws,
          summary: parts.join("\n"),
        });
        return true;
      }

      if (pathname === "/api/cooperation/handoff/preview" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const existing = await readFileIfExists(path.join(ws, "HANDOFF.md"));
        const researchRaw = await readFileIfExists(path.join(ws, "RESEARCH_NOTE.md"));
        const hasResearchNote = Boolean(researchRaw.trim());
        const defaultNotes = [
          String(body.notes || "").trim(),
          hasResearchNote ? "已落盘调研结论：`RESEARCH_NOTE.md`（实施前请先阅读，避免重复探索）" : "",
        ]
          .filter(Boolean)
          .join("\n");
        const previewMd =
          existing.trim() ||
          formatHandoffMarkdown({
            workspace: ws,
            updatedBy: "Gemini.app",
            goal: body.goal || `继续开发 ${path.basename(ws)}`,
            completed: body.completed || [],
            inProgress: body.in_progress || [],
            nextSteps: body.next_steps || ["请先阅读当前仓库变更与 PLAN.md（及 RESEARCH_NOTE.md 如有），继续完成剩余实现与验证"],
            notes: defaultNotes,
          });
        sendJson(res, 200, {
          ok: true,
          workspace: ws,
          has_research_note: hasResearchNote,
          handoff_markdown: previewMd,
        });
        return true;
      }

      if (pathname === "/api/cooperation/handoff/execute" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停已激活，请先恢复后再执行交接。" });
          return true;
        }
        const body = await readJsonBody(req);
        const engine = String(body.engine || "desktop").toLowerCase(); // desktop | cli | copy
        if ((engine === "desktop" || engine === "cli") && body.user_confirmed !== true) {
          sendJson(res, 400, {
            ok: false,
            confirmation_required: true,
            error: "移交外部执行引擎前必须由用户在浮窗内显式点击确认（user_confirmed=true）。",
          });
          return true;
        }

        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const handoffPath = path.join(ws, "HANDOFF.md");
        assertPathAllowed(handoffPath);

        // Mandatory: write HANDOFF.md before handing off
        const handoffMd = String(body.handoff_markdown || "").trim()
          ? String(body.handoff_markdown)
          : formatHandoffMarkdown({
              workspace: ws,
              updatedBy: "Gemini.app",
              goal: body.goal || `继续开发 ${path.basename(ws)}`,
              completed: body.completed || [],
              inProgress: body.in_progress || [],
              nextSteps: body.next_steps || [],
              notes: body.notes || "",
            });
        await fsp.writeFile(handoffPath, handoffMd, "utf8");

        const hasResearchNote = fs.existsSync(path.join(ws, "RESEARCH_NOTE.md"));
        const taskPrompt =
          String(body.prompt || "").trim() ||
          (hasResearchNote
            ? `请先阅读工作区根目录的 HANDOFF.md、RESEARCH_NOTE.md（及 PLAN.md 如有），直接承接调研结论与上下文完成 Next Steps，完成后运行测试验证并更新 HANDOFF.md。`
            : `请先阅读工作区根目录的 HANDOFF.md（及 PLAN.md 如有），直接承接上下文并继续完成其中的 Next Steps，完成后运行测试验证并更新 HANDOFF.md。`);

        if (engine === "copy") {
          const copyText = `工作区：${ws}\n\n${taskPrompt}\n\n---\n${handoffMd}`;
          sendJson(res, 200, {
            ok: true,
            engine: "copy",
            workspace: ws,
            handoff_path: handoffPath,
            copy_text: copyText,
          });
          return true;
        }

        if (engine === "desktop") {
          emitToolEvent({ tool: "handoff_desktop", hint: path.basename(ws), status: "running", elapsed_ms: 0 });
          const resDesktop = await runStartDesktopTask({
            workspace_dir: ws,
            prompt: taskPrompt,
            user_confirmed: true,
            model: body.model || undefined,
          });
          emitToolEvent({
            tool: "handoff_desktop",
            hint: `${path.basename(ws)} (${resDesktop.task_id || "ok"})`,
            status: resDesktop.ok === false ? "error" : "ok",
            elapsed_ms: 0,
          });
          sendJson(res, 200, { ok: true, engine: "desktop", workspace: ws, handoff_path: handoffPath, task: resDesktop });
          return true;
        }

        if (engine === "cli") {
          emitToolEvent({ tool: "handoff_cli", hint: path.basename(ws), status: "running", elapsed_ms: 0 });
          const resCli = await runStartAntigravityTask({
            workspace_dir: ws,
            prompt: taskPrompt,
            user_confirmed: true,
            mode: body.mode || "accept-edits",
            model: body.model || undefined,
            // Handoff prompt reads the HANDOFF.md just written (possibly
            // uncommitted) in the main directory; a HEAD worktree would
            // not contain it, so this path explicitly opts out.
            use_worktree: false,
          });
          emitToolEvent({
            tool: "handoff_cli",
            hint: `${path.basename(ws)} (${resCli.task_id || "ok"})`,
            status: resCli.ok === false ? "error" : "ok",
            elapsed_ms: 0,
          });
          sendJson(res, 200, { ok: true, engine: "cli", workspace: ws, handoff_path: handoffPath, task: resCli });
          return true;
        }

        sendJson(res, 400, { ok: false, error: `Unsupported handoff engine: ${engine}` });
        return true;
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || "Bad request" });
      return true;
    }
  }

  return false;
}
