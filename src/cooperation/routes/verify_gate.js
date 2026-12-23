import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  addQueueItem,
  getQueueItemById,
  getQueueRun,
  listQueueItems,
  updateQueueItem,
  upsertQueueRun,
} from "../db.js";
import { distillAndPersistLog } from "../../harness.js";
import { appendAuditLog, emitToolEvent, getRecentToolEvents } from "../../audit.js";
import { getControlState, setControlPaused, setControlServerName, setControlReplyNotify } from "../../control.js";
import { getMcpToolCatalog } from "../../server.js";
import { readCurrentToolProfile } from "../../tool_profile.js";
import { interruptActiveShells, runShellCommand } from "../../tools/shell.js";
import { listTerminalSessions, readTerminalOutput, sendTerminalCommand } from "../../tools/terminal.js";
import { getEffectiveWorkspaceDir } from "../../tools/workspace.js";
import { assertPathAllowed, resolvePath } from "../../utils.js";
import { readFileIfExists, readJsonBody, runGit, sendJson, sendMacNotification } from "./helpers.js";
import { computeGitSnapshot, errorFingerprint, appendHandoffProgress } from "../queue_automation.js";

// Remember last auto-recorded git snapshot per workspace so pure chat turns
// on an already-dirty repo never write duplicate HANDOFF.md entries.
const lastAutoHandoffSnapshot = new Map();

async function getGitChangedFilesAndBranch(cwd) {
  let changedFiles = [];
  let branch = "";
  try {
    const { stdout: statusOut } = await runGit(cwd, ["status", "--porcelain"], 5000);
    changedFiles = statusOut
      .split("\n")
      .map((l) => l.slice(3).trim().replace(/^"|"$/g, ""))
      .filter((f) => f && f !== "HANDOFF.md" && !f.endsWith(" -> HANDOFF.md"));
  } catch {
    return { changedFiles: [], branch: "" };
  }
  try {
    const { stdout: bOut } = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], 3000);
    branch = bOut.trim();
  } catch { /* detached or empty repo */ }
  return { changedFiles, branch };
}
import { getSetting } from "../db_sync.js";

function parsePlanCheckboxes(markdown) {
  const lines = String(markdown || "").split("\n");
  const items = [];
  let currentHeading = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      currentHeading = hMatch[2].trim();
      continue;
    }
    const cbMatch = line.match(/^(\s*[-*]\s+)\[ \]\s+(.+)$/);
    if (cbMatch) {
      const text = cbMatch[2].trim();
      if (!text) continue;
      items.push({
        index: items.length,
        line_number: i + 1,
        heading: currentHeading,
        raw_line: line,
        text,
      });
    }
  }
  return items;
}

async function checkOffPlanLine(planFile, rawLineText) {
  if (!planFile || !rawLineText) return false;
  try {
    const resolved = resolvePath(planFile);
    assertPathAllowed(resolved);
    if (!fs.existsSync(resolved)) return false;
    const raw = await fsp.readFile(resolved, "utf8");
    const lines = raw.split("\n");
    const targetTrim = rawLineText.trim();
    let changed = false;
    const nextLines = lines.map((line) => {
      if (!changed && line.trim() === targetTrim && /\[\s\]/.test(line)) {
        changed = true;
        return line.replace("[ ]", "[x]");
      }
      return line;
    });
    if (changed) {
      await fsp.writeFile(resolved, nextLines.join("\n"), "utf8");
    }
    return changed;
  } catch {
    return false;
  }
}

export async function handleVerifyGateRoutes(req, res, pathname, url, ctx) {
  // ===== GET ROUTES =====
  if (pathname === "/api/cooperation/verify-gate" && req.method === "GET") {
    const sKey = url?.searchParams?.get("session_key") || "sess_default";
    sendJson(res, 200, { ok: true, run: getQueueRun(sKey) });
    return true;
  }

  if (pathname === "/api/cooperation/control/status" && req.method === "GET") {
    sendJson(res, 200, { ok: true, control: getControlState() });
    return true;
  }

  if (pathname === "/api/cooperation/tools/recent" && req.method === "GET") {
    const rawLimit = url?.searchParams?.get("limit");
    const limit = rawLimit ? Number(rawLimit) : 1000;
    const rawAge = url?.searchParams?.get("max_age_ms");
    const maxAgeMs = rawAge ? Number(rawAge) : 5 * 60 * 1000;
    sendJson(res, 200, {
      ok: true,
      ttl_ms: maxAgeMs,
      events: getRecentToolEvents(limit, maxAgeMs),
      control: getControlState(),
    });
    return true;
  }

  if (pathname === "/api/cooperation/tools/catalog" && req.method === "GET") {
    const reqProfile = url?.searchParams?.get("profile") || "all";
    sendJson(res, 200, {
      ok: true,
      ...getMcpToolCatalog(reqProfile),
    });
    return true;
  }

  if (pathname === "/api/cooperation/terminal/sessions" && req.method === "GET") {
    try {
      const listRes = await listTerminalSessions({ app: "all" });
      const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
      sendJson(res, 200, { ok: true, available: sessions.length > 0, sessions });
    } catch (err) {
      sendJson(res, 200, { ok: true, available: false, sessions: [], error: err.message });
    }
    return true;
  }

  if (pathname === "/api/cooperation/terminal/output" && req.method === "GET") {
    try {
      let sessionId = String(url?.searchParams?.get("session_id") || "").trim();
      const lines = Math.max(10, Math.min(Number(url?.searchParams?.get("lines") || 60), 200));
      if (!sessionId) {
        const listRes = await listTerminalSessions({ app: "all" });
        const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
        if (!sessions.length) {
          sendJson(res, 200, { ok: true, available: false, session_id: "", output: "" });
          return true;
        }
        sessionId = (sessions.find((s) => s.active) || sessions[0]).session_id;
      }
      const outRes = await readTerminalOutput({ session_id: sessionId, lines });
      sendJson(res, 200, {
        ok: true,
        available: true,
        session_id: sessionId,
        output: outRes?.output || "",
      });
    } catch (err) {
      sendJson(res, 200, { ok: true, available: false, session_id: "", output: "", error: err.message });
    }
    return true;
  }

  // ===== MUTATION ROUTES =====
  if (
    pathname === "/api/cooperation/verify-gate" ||
    pathname === "/api/cooperation/verify-gate/run" ||
    pathname === "/api/cooperation/handoff/auto-record" ||
    pathname === "/api/cooperation/queue/import-plan" ||
    pathname === "/api/cooperation/control/estop" ||
    pathname === "/api/cooperation/control/resume" ||
    pathname === "/api/cooperation/control/server-name" ||
    pathname === "/api/cooperation/control/reply-notify" ||
    pathname === "/api/cooperation/terminal/send" ||
    pathname === "/api/cooperation/terminal/quick-run"
  ) {
    if (!ctx.verifyMutationAuth(req, res)) return true;

    try {
      if (pathname === "/api/cooperation/handoff/auto-record" && req.method === "POST") {
        if (getSetting("auto_write_handoff", "1") === "0" || getSetting("queue_automation_enabled", "1") === "0") {
          sendJson(res, 200, { ok: true, written: false, reason: "disabled" });
          return true;
        }
        const body = await readJsonBody(req);
        let ws = String(body.workspace_dir || "").trim();
        if (!ws) {
          try { ws = getEffectiveWorkspaceDir(""); } catch { ws = ""; }
        } else {
          ws = resolvePath(ws);
        }
        if (!ws) {
          sendJson(res, 200, { ok: true, written: false, reason: "no_workspace" });
          return true;
        }
        assertPathAllowed(ws);
        const { changedFiles, branch } = await getGitChangedFilesAndBranch(ws);
        if (!changedFiles.length) {
          sendJson(res, 200, { ok: true, written: false, reason: "no_changes" });
          return true;
        }
        const snapshot = await computeGitSnapshot(ws);
        if (snapshot && lastAutoHandoffSnapshot.get(ws) === snapshot) {
          sendJson(res, 200, { ok: true, written: false, reason: "unchanged_since_last_record" });
          return true;
        }
        const written = await appendHandoffProgress(ws, {
          task: String(body.task || body.session_title || "本轮代码改动").trim(),
          sessionTitle: String(body.session_title || "").trim(),
          branch,
          changedFiles,
          verifyResult: String(body.verify_result || "本轮回复已完成（未绑定自动验证）").trim(),
        });
        if (snapshot) lastAutoHandoffSnapshot.set(ws, snapshot);
        sendJson(res, 200, { ok: true, written, changed_count: changedFiles.length, branch });
        return true;
      }
      if (pathname === "/api/cooperation/verify-gate" && req.method === "PUT") {
        const body = await readJsonBody(req);
        const sKey = String(body.session_key || "sess_default").trim() || "sess_default";
        const run = upsertQueueRun(sKey, {
          verify_cmd: body.verify_cmd,
          verify_cwd: body.verify_cwd,
          max_retries: body.max_retries, // strictly clamped 0..3 inside db.js
          retry_count: body.reset_retries ? 0 : body.retry_count,
          gate_status: body.gate_status,
        });
        ctx.broadcastSse("verify_gate", run);
        sendJson(res, 200, { ok: true, run });
        return true;
      }

      if (pathname === "/api/cooperation/verify-gate/run" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "当前处于急停暂停状态，Verify Gate 已暂停。" });
          return true;
        }
        const body = await readJsonBody(req);
        const queueItemId = String(body.queue_item_id || "").trim();
        const queueItem = queueItemId ? getQueueItemById(queueItemId) : null;
        const sKey = String(body.session_key || queueItem?.session_key || "sess_default").trim() || "sess_default";
        const curRun = getQueueRun(sKey);
        // Per-item Verify Gate (Phase 4): the queue item's own verify_cmd /
        // max_retries / retry_count win over the session-level run config.
        const verifyCmd = [body.verify_cmd, queueItem?.verify_cmd, curRun.verify_cmd]
          .map((v) => String(v || "").trim()).find(Boolean) || "";
        if (!verifyCmd) {
          sendJson(res, 400, { ok: false, error: "verify_cmd is not configured" });
          return true;
        }
        let verifyCwd = [body.verify_cwd, queueItem?.verify_cwd, curRun.verify_cwd]
          .map((v) => String(v || "").trim()).find(Boolean) || "";
        if (!verifyCwd) {
          try {
            verifyCwd = getEffectiveWorkspaceDir("");
          } catch {
            verifyCwd = process.cwd();
          }
        } else {
          verifyCwd = resolvePath(verifyCwd);
        }
        assertPathAllowed(verifyCwd);

        // Item-scoped only when the item carries its own verify_cmd; a bare
        // queue_item_id with session config keeps legacy session semantics.
        const itemScoped = Boolean(queueItem?.verify_cmd);
        const maxRetries = Math.max(0, Math.min(10, Number(
          body.max_retries ?? (itemScoped ? queueItem.max_retries : curRun.max_retries) ?? 3,
        )));
        const timeoutMs = Math.max(2000, Math.min(120_000, Number(body.timeout_ms || 120_000)));

        // Change-aware trigger: snapshot taken before send vs now.
        // No code change on the original task -> skip the gate entirely.
        // No code change after a self-heal attempt -> early circuit-break.
        const currentSnapshot = itemScoped && queueItem.verify_snapshot
          ? await computeGitSnapshot(verifyCwd)
          : "";
        if (itemScoped && queueItem.verify_snapshot && currentSnapshot
          && currentSnapshot === queueItem.verify_snapshot) {
          const isRetry = (queueItem.retry_count || 0) > 0;
          if (isRetry) {
            updateQueueItem(queueItem.id, {
              status: "failed",
              verify_status: "blocked",
              result_summary: "Verify Gate 提前熔断：自修后零文件改动，队列已暂停",
              updated_by: "VerifyGate",
            });
            const run = upsertQueueRun(sKey, { gate_status: "blocked", last_output: "自修后零文件改动，提前熔断" });
            ctx.broadcastSse("verify_gate", run);
            sendMacNotification("Gemini 协作 · Verify Gate 已暂停", "自修后零文件改动，已提前熔断，请人工介入。", "Basso");
            sendJson(res, 200, { ok: true, passed: false, action: "blocked", early_break: "zero_change", run });
            return true;
          }
          updateQueueItem(queueItem.id, {
            status: "done",
            verify_status: "skipped",
            result_summary: "Verify Gate 跳过：回答后无代码变更",
            updated_by: "VerifyGate",
          });
          const run = upsertQueueRun(sKey, { retry_count: 0, gate_status: "passed", last_output: "无代码变更，跳过 Verify Gate" });
          ctx.broadcastSse("verify_gate", run);
          sendJson(res, 200, { ok: true, passed: true, skipped: true, action: "advance", run });
          return true;
        }

        upsertQueueRun(sKey, {
          verify_cmd: verifyCmd,
          verify_cwd: verifyCwd,
          max_retries: maxRetries,
          gate_status: "verifying",
        });
        ctx.broadcastSse("verify_gate", getQueueRun(sKey));

        const start = Date.now();
        const evtId = `vg-${start}`;
        emitToolEvent({ id: evtId, tool: "verify_gate", hint: verifyCmd, status: "running", elapsed_ms: 0 });

        const execRes = await runShellCommand({
          command: verifyCmd,
          cwd: verifyCwd,
          timeout_ms: timeoutMs,
        });
        const elapsedMs = Date.now() - start;

        appendAuditLog({
          tool: "verify_gate",
          args: { session_key: sKey, verify_cmd: verifyCmd, cwd: verifyCwd },
          ok: execRes.ok,
          durationMs: elapsedMs,
          error: execRes.ok ? undefined : execRes.error,
        });
        emitToolEvent({
          id: evtId,
          tool: "verify_gate",
          hint: verifyCmd,
          status: execRes.ok ? "ok" : "error",
          elapsed_ms: elapsedMs,
          error: execRes.ok ? null : `exit ${execRes.exitCode}`,
        });

        const combinedOut = [execRes.stdout, execRes.stderr].filter((x) => x && x.trim()).join("\n").trim();
        // Phase 3 log distillation: head + error context + tail, full log persisted.
        const tail80 = distillAndPersistLog(combinedOut, { label: "verify-gate" }).text;

        if (execRes.ok) {
          let checkedPlan = false;
          if (queueItemId) {
            const item = getQueueItemById(queueItemId);
            if (item) {
              updateQueueItem(item.id, {
                status: "done",
                verify_status: "passed",
                result_summary: `Verify Gate 通过 (${(elapsedMs / 1000).toFixed(1)}s)`,
                updated_by: "VerifyGate",
              });
              if (item.plan_file && item.plan_line_text) {
                checkedPlan = await checkOffPlanLine(item.plan_file, item.plan_line_text);
              }
            }
          }
          // Auto-write handoff progress (closed loop with auto-attach):
          // only when this round actually changed code; uses rolling 5-entry block.
          try {
            if (getSetting("auto_write_handoff", "1") !== "0" && getSetting("queue_automation_enabled", "1") !== "0") {
              const { changedFiles, branch } = await getGitChangedFilesAndBranch(verifyCwd);
              const item = queueItemId ? getQueueItemById(queueItemId) : null;
              await appendHandoffProgress(verifyCwd, {
                task: item?.content || verifyCmd,
                sessionTitle: item?.session_title || "",
                branch,
                changedFiles,
                verifyResult: `通过（${verifyCmd}，${(elapsedMs / 1000).toFixed(1)}s）`,
              });
              const postSnap = await computeGitSnapshot(verifyCwd);
              if (postSnap) lastAutoHandoffSnapshot.set(verifyCwd, postSnap);
            }
          } catch { /* handoff write must never break the gate */ }
          const run = upsertQueueRun(sKey, {
            retry_count: 0,
            gate_status: "passed",
            last_output: tail80.slice(-4000),
          });
          ctx.broadcastSse("verify_gate", run);
          sendJson(res, 200, {
            ok: true,
            passed: true,
            action: "advance",
            exit_code: 0,
            elapsed_ms: elapsedMs,
            plan_checked_off: checkedPlan,
            output_tail: tail80,
            run,
          });
          return true;
        }

        // Failed -> check retry budget
        let diffStat = "";
        try {
          const { stdout } = await runGit(verifyCwd, ["diff", "--stat"], 5000);
          diffStat = stdout.trim();
        } catch {
          // non-git
        }

        const currentRetries = itemScoped ? (queueItem.retry_count || 0) : (curRun.retry_count || 0);
        const fingerprint = errorFingerprint(combinedOut || execRes.error || "");
        const sameFingerprint = itemScoped && fingerprint
          && queueItem.verify_fingerprint && queueItem.verify_fingerprint === fingerprint
          && currentRetries > 0;
        if (currentRetries < maxRetries && !sameFingerprint) {
          const nextRetry = currentRetries + 1;
          const retryPrompt = [
            `[Verify Gate 自动验证失败 · 第 ${nextRetry}/${maxRetries} 次自动修复]`,
            `验证命令：\`${verifyCmd}\`（目录：\`${verifyCwd}\`，退出码：${execRes.exitCode}${execRes.killed ? " / 超时" : ""}）`,
            diffStat ? `\n当前变更概览 (\`git diff --stat\`)：\n\`\`\`text\n${diffStat}\n\`\`\`` : "",
            `\n关键报错日志（已蒸馏）：\n\`\`\`text\n${tail80 || execRes.error || "(无输出)"}\n\`\`\``,
            `\n请定位根因并直接修复，使上述验证命令通过。`,
          ]
            .filter(Boolean)
            .join("\n");

          const run = upsertQueueRun(sKey, {
            retry_count: nextRetry,
            gate_status: "retrying",
            last_output: tail80.slice(-4000),
          });
          ctx.broadcastSse("verify_gate", run);
          // Item-scoped gate: insert the fix prompt at the head of the same
          // session queue. It goes through the normal atomic-claim dispatch
          // (silent background send), so it cannot duplicate or steal focus.
          let retryItem = null;
          if (itemScoped) {
            const pendingSame = listQueueItems("pending")
              .filter((x) => (x.session_key || "sess_default") === sKey);
            const headOrder = pendingSame.length
              ? Math.min(...pendingSame.map((x) => Number(x.sort_order || 0))) - 10
              : undefined;
            retryItem = addQueueItem({
              content: retryPrompt,
              session_key: queueItem.session_key || sKey,
              session_title: queueItem.session_title || "",
              gemini_conv_id: queueItem.gemini_conv_id || "",
              folder_id: queueItem.folder_id || "",
              verify_cmd: verifyCmd,
              verify_cwd: verifyCwd,
              max_retries: maxRetries,
              retry_count: nextRetry,
              verify_snapshot: await computeGitSnapshot(verifyCwd),
              verify_fingerprint: fingerprint,
              updated_by: "VerifyGate",
              ...(headOrder !== undefined ? { sort_order: headOrder } : {}),
            });
            updateQueueItem(queueItem.id, {
              status: "failed",
              verify_status: "retrying",
              retry_count: nextRetry,
              result_summary: `Verify Gate 失败，已插入第 ${nextRetry}/${maxRetries} 次自动修复任务`,
              updated_by: "VerifyGate",
            });
          }
          sendJson(res, 200, {
            ok: true,
            passed: false,
            action: "retry",
            exit_code: execRes.exitCode,
            elapsed_ms: elapsedMs,
            retry_count: nextRetry,
            max_retries: maxRetries,
            output_tail: tail80,
            retry_prompt: retryPrompt,
            retry_item: retryItem,
            run,
          });
          return true;
        }

        // Retries exhausted -> circuit-break: pause this session's queue
        // (gate_status=blocked; auto-drain skips blocked sessions) + notify.
        if (itemScoped) {
          updateQueueItem(queueItem.id, {
            status: "failed",
            verify_status: "blocked",
            result_summary: sameFingerprint
              ? "Verify Gate 提前熔断：连续两次报错指纹相同，队列已暂停"
              : `Verify Gate 熔断：已达最大自动修复次数 (${maxRetries})，队列已暂停`,
            updated_by: "VerifyGate",
          });
        }
        const run = upsertQueueRun(sKey, {
          gate_status: "blocked",
          last_output: tail80.slice(-4000),
        });
        ctx.broadcastSse("verify_gate", run);
        sendMacNotification(
          "Gemini 协作 · Verify Gate 已暂停",
          `验证命令「${verifyCmd}」已达最大自动修复次数 (${maxRetries})，请人工介入查看报错。`,
          "Basso",
        );
        sendJson(res, 200, {
          ok: true,
          passed: false,
          action: "blocked",
          exit_code: execRes.exitCode,
          elapsed_ms: elapsedMs,
          retry_count: currentRetries,
          max_retries: maxRetries,
          ...(sameFingerprint ? { early_break: "same_fingerprint" } : {}),
          output_tail: tail80,
          run,
        });
        return true;
      }

      if (pathname === "/api/cooperation/queue/import-plan" && req.method === "POST") {
        const body = await readJsonBody(req);
        const ws = getEffectiveWorkspaceDir(body.workspace_dir || "");
        const planPath = body.plan_path
          ? resolvePath(body.plan_path)
          : path.join(ws, "PLAN.md");
        assertPathAllowed(planPath);
        const raw = await readFileIfExists(planPath);
        if (!raw.trim()) {
          sendJson(res, 404, { ok: false, error: `未找到 PLAN.md（${planPath}）` });
          return true;
        }
        const parsed = parsePlanCheckboxes(raw);
        if (body.preview === true) {
          sendJson(res, 200, { ok: true, preview: true, plan_path: planPath, items: parsed });
          return true;
        }

        const selectedSet = Array.isArray(body.indices)
          ? new Set(body.indices.map((n) => Number(n)))
          : null;
        const toImport = selectedSet ? parsed.filter((it) => selectedSet.has(it.index)) : parsed;
        const sKey = String(body.session_key || "sess_default").trim() || "sess_default";
        const sTitle = String(body.session_title || path.basename(ws)).trim();
        const folderId = String(body.folder_id || "").trim();

        const created = [];
        for (const it of toImport) {
          const prefix = it.heading ? `[${it.heading}] ` : "";
          const qItem = addQueueItem({
            content: `${prefix}${it.text}`,
            session_key: sKey,
            session_title: sTitle,
            plan_file: planPath,
            plan_line_text: it.raw_line,
            folder_id: folderId,
            verify_cmd: String(body.verify_cmd || "").trim(),
            max_retries: body.max_retries !== undefined ? Number(body.max_retries) : 3,
            updated_by: "PlanImport",
          });
          created.push(qItem);
        }
        sendJson(res, 200, { ok: true, plan_path: planPath, imported_count: created.length, items: created });
        return true;
      }

      if (pathname === "/api/cooperation/control/estop" && req.method === "POST") {
        const body = await readJsonBody(req);
        const reason = String(body.reason || "用户从协作浮窗触发紧急暂停").trim();
        const control = setControlPaused(true, reason);
        const interrupted = interruptActiveShells();
        emitToolEvent({
          tool: "control_estop",
          hint: `急停激活（已中断 ${interrupted} 个 shell 进程）`,
          status: "error",
          elapsed_ms: 0,
        });
        ctx.broadcastSse("control_state", { control, interrupted });
        sendJson(res, 200, { ok: true, control, interrupted });
        return true;
      }

      if (pathname === "/api/cooperation/control/resume" && req.method === "POST") {
        const control = setControlPaused(false, "");
        emitToolEvent({
          tool: "control_resume",
          hint: "已解除急停，恢复写入与执行工具",
          status: "ok",
          elapsed_ms: 0,
        });
        ctx.broadcastSse("control_state", { control, interrupted: 0 });
        sendJson(res, 200, { ok: true, control });
        return true;
      }

      if (pathname === "/api/cooperation/control/server-name" && req.method === "POST") {
        const body = await readJsonBody(req);
        const rawName = String(body.server_name ?? body.serverName ?? "").trim();
        const control = setControlServerName(rawName);
        ctx.broadcastSse("control_state", { control, interrupted: 0 });
        sendJson(res, 200, { ok: true, control });
        return true;
      }

      if (pathname === "/api/cooperation/control/reply-notify" && req.method === "POST") {
        const body = await readJsonBody(req);
        const control = setControlReplyNotify({
          enabled: body.enabled ?? body.reply_notify_enabled,
          skipFrontmost: body.skip_frontmost ?? body.reply_notify_skip_frontmost,
          longSessionRemindEnabled: body.long_session_remind_enabled ?? body.longSessionRemindEnabled,
          longSessionTurnThreshold: body.long_session_turn_threshold ?? body.longSessionTurnThreshold,
          longSessionCharThreshold: body.long_session_char_threshold ?? body.longSessionCharThreshold,
        });
        ctx.broadcastSse("control_state", { control, interrupted: 0 });
        sendJson(res, 200, { ok: true, control });
        return true;
      }

      if (pathname === "/api/cooperation/terminal/send" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停已激活，禁止向终端发送命令。" });
          return true;
        }
        const body = await readJsonBody(req);
        const command = String(body.command || "").trim();
        if (!command) {
          sendJson(res, 400, { ok: false, error: "command is required" });
          return true;
        }
        let sessionId = String(body.session_id || "").trim();
        if (!sessionId) {
          const listRes = await listTerminalSessions({ app: "all" });
          const sessions = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
          if (!sessions.length) {
            sendJson(res, 404, { ok: false, error: "未找到活跃终端会话" });
            return true;
          }
          sessionId = (sessions.find((s) => s.active) || sessions[0]).session_id;
        }
        const result = await sendTerminalCommand({
          session_id: sessionId,
          command,
          press_enter: body.press_enter !== false,
          wait_seconds: 0,
        });
        sendJson(res, 200, { ok: true, session_id: sessionId, result });
        return true;
      }

      if (pathname === "/api/cooperation/terminal/quick-run" && req.method === "POST") {
        const ctrl = getControlState();
        if (ctrl.paused) {
          sendJson(res, 423, { ok: false, control_paused: true, error: "急停已激活，请先恢复。" });
          return true;
        }
        const body = await readJsonBody(req);
        const command = String(body.command || "").trim();
        if (!command) {
          sendJson(res, 400, { ok: false, error: "command is required" });
          return true;
        }
        let cwd = String(body.cwd || "").trim();
        if (!cwd) {
          try {
            cwd = getEffectiveWorkspaceDir("");
          } catch {
            cwd = process.cwd();
          }
        }
        const start = Date.now();
        const evtId = `qr-${start}`;
        emitToolEvent({ id: evtId, tool: "quick_run", hint: command, status: "running", elapsed_ms: 0 });
        const execRes = await runShellCommand({ command, cwd, timeout_ms: 120_000 });
        const elapsedMs = Date.now() - start;
        emitToolEvent({
          id: evtId,
          tool: "quick_run",
          hint: command,
          status: execRes.ok ? "ok" : "error",
          elapsed_ms: elapsedMs,
          error: execRes.ok ? null : `exit ${execRes.exitCode}`,
        });
        const combined = [execRes.stdout, execRes.stderr].filter((s) => s && s.trim()).join("\n").trim();
        sendJson(res, 200, {
          ok: execRes.ok,
          exit_code: execRes.exitCode,
          elapsed_ms: elapsedMs,
          cwd: execRes.cwd,
          output: combined.split("\n").slice(-80).join("\n"),
        });
        return true;
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message || "Bad request" });
      return true;
    }
  }

  return false;
}
