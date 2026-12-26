import { z } from "zod";
import { textResult } from "../utils.js";

const MAX_PIPELINE_STEPS = 15;
const DEFAULT_MAX_OUTPUT_CHARS = 4_000;
const DEFAULT_MAX_TOTAL_CHARS = 14_000;
const SUMMARY_OUTPUT_CHARS = 240;

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const STEP_REF_RE = /\{\{\s*steps\.([A-Za-z0-9_-]+)(?:\.(text|json(?:\.[A-Za-z0-9_.-]+)?))?\s*\}\}/g;
const RAW_CONTENT_TOOLS = new Set([
  "read_file",
  "batch_read_files",
  "search_files",
  "find_symbol_refs",
  "file_outline",
  "project_tree",
  "get_repo_map",
  "read_handoff",
]);

function extractResultText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .map((item) => {
      if (item?.type === "text" && typeof item.text === "string") return item.text;
      if (item?.type === "image") return `[image:${item.mimeType || "binary"}]`;
      return JSON.stringify(item);
    })
    .join("\n");
}

function tryParseJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return { ok: false, value: null };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, value: null };
  }
}

function resolveDotPath(obj, dotPath) {
  if (!dotPath) return { found: true, value: obj };
  const parts = String(dotPath).split(".").filter(Boolean);
  let cur = obj;
  for (const seg of parts) {
    if (FORBIDDEN_PATH_KEYS.has(seg)) return { found: false, value: undefined };
    if (cur === null || cur === undefined || typeof cur !== "object") return { found: false, value: undefined };
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false, value: undefined };
    cur = cur[seg];
  }
  return { found: true, value: cur };
}

function resolveStepExpr(refKey, fieldSpec, stepMap) {
  const record = stepMap.get(String(refKey));
  if (!record) return { found: false, value: undefined };
  if (!fieldSpec || fieldSpec === "text") {
    return { found: true, value: record.rawText };
  }
  if (fieldSpec === "json") {
    return record.hasJson ? { found: true, value: record.json } : { found: false, value: undefined };
  }
  if (fieldSpec.startsWith("json.")) {
    if (!record.hasJson) return { found: false, value: undefined };
    return resolveDotPath(record.json, fieldSpec.slice(5));
  }
  return { found: false, value: undefined };
}

/**
 * Recursively interpolate `{{steps.<idOrIdx>[.text|.json[.path]]}}` in args.
 * Exact full-string matches preserve native JS types (objects/arrays/numbers);
 * embedded matches stringify non-strings. Collects unresolved refs for fail-fast.
 */
export function interpolateStepArgs(value, stepMap, unresolved = []) {
  if (typeof value === "string") {
    const exactMatch = value.match(/^\{\{\s*steps\.([A-Za-z0-9_-]+)(?:\.(text|json(?:\.[A-Za-z0-9_.-]+)?))?\s*\}\}$/);
    if (exactMatch) {
      const resolved = resolveStepExpr(exactMatch[1], exactMatch[2], stepMap);
      if (!resolved.found) {
        unresolved.push(value);
        return value;
      }
      return resolved.value;
    }
    return value.replace(STEP_REF_RE, (full, refKey, fieldSpec) => {
      const resolved = resolveStepExpr(refKey, fieldSpec, stepMap);
      if (!resolved.found) {
        unresolved.push(full);
        return full;
      }
      return typeof resolved.value === "string" ? resolved.value : JSON.stringify(resolved.value);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateStepArgs(item, stepMap, unresolved));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      out[k] = interpolateStepArgs(v, stepMap, unresolved);
    }
    return out;
  }
  return value;
}

/**
 * Max-min water-filling char budget allocator:
 * Short outputs take only what they need and donate surplus to longer outputs.
 */
export function allocateWaterFillBudgets(lengths, totalBudget, perItemCap = Infinity) {
  const n = lengths.length;
  if (n === 0) return [];
  const capped = lengths.map((len) => Math.max(0, Math.min(len, perItemCap)));
  const totalDemand = capped.reduce((a, b) => a + b, 0);
  if (totalDemand <= totalBudget) return capped;

  const order = capped.map((demand, idx) => ({ idx, demand })).sort((a, b) => a.demand - b.demand);
  const alloc = new Array(n).fill(0);
  let remaining = Math.max(0, totalBudget);
  for (let i = 0; i < n; i += 1) {
    const leftCount = n - i;
    const fairShare = Math.floor(remaining / leftCount);
    const give = Math.min(order[i].demand, fairShare);
    alloc[order[i].idx] = give;
    remaining -= give;
  }
  return alloc;
}

/**
 * Register the `do_all_process` declarative batch-execution Harness tool
 * (evolved from `run_pipeline`). Every step delegates to the already-wrapped
 * tool handler from server.js, enforcing guardrails, emergency pause, PIN
 * approval, write footers, and audit logging per step with zero bypass.
 */
export function registerPipelineTools(server, { invokeTool, isToolEnabled, hasTool }) {
  server.tool(
    "do_all_process",
    "Harness batch runner: execute 1-15 MCP tools sequentially in ONE round-trip (supports cross-group calls, step ids, {{steps.<idOrIdx>.text|json.field}} interpolation, water-filling budget, and per-step guardrails/pause/PIN/audit). Use for search->read->edit->diagnose->verify chains to avoid tool-call limits and save tokens.",
    {
      steps: z
        .array(
          z.object({
            id: z.string().optional().describe("Optional step alias (e.g. 'search', 'edit') for {{steps.<id>...}}"),
            tool: z.string().min(1).describe("Tool name"),
            args: z
              .record(z.string(), z.any())
              .optional()
              .default({})
              .describe("Tool args (supports {{steps.<idOrIdx>.text|json.a.b}})"),
            return_output: z
              .enum(["always", "on_error", "summary"])
              .optional()
              .default("always")
              .describe("always | on_error (omit ok output) | summary (240c)"),
            continue_on_error: z
              .boolean()
              .optional()
              .default(false)
              .describe("Continue pipeline even if this step fails"),
          }),
        )
        .min(1)
        .max(MAX_PIPELINE_STEPS)
        .describe("1..15 ordered steps"),
      stop_on_error: z
        .boolean()
        .optional()
        .default(true)
        .describe("Stop on first failure unless step.continue_on_error=true (default true)"),
      max_output_chars_per_step: z
        .number()
        .int()
        .min(200)
        .max(20_000)
        .optional()
        .default(DEFAULT_MAX_OUTPUT_CHARS)
        .describe("Per-step char cap (default 4000)"),
      max_total_chars: z
        .number()
        .int()
        .min(1000)
        .max(36_000)
        .optional()
        .default(DEFAULT_MAX_TOTAL_CHARS)
        .describe("Cumulative char cap across all steps (default 14000)"),
      allow_cross_group: z
        .boolean()
        .optional()
        .default(true)
        .describe("Allow calling any registered internal tool (default true)"),
    },
    {
      // Read/write enforcement happens inside each step's own wrapped handler:
      // an all-read pipeline still works while paused; any write step inside is
      // individually pause-blocked / PIN-gated.
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async (
      {
        steps,
        stop_on_error = true,
        max_output_chars_per_step = DEFAULT_MAX_OUTPUT_CHARS,
        max_total_chars = DEFAULT_MAX_TOTAL_CHARS,
        allow_cross_group = true,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      const seenIds = new Set();
      for (let i = 0; i < steps.length; i += 1) {
        const rawId = steps[i].id;
        if (rawId === undefined || rawId === "") continue;
        const cleanId = String(rawId).trim();
        if (!STEP_ID_RE.test(cleanId) || /^\d+$/.test(cleanId) || FORBIDDEN_PATH_KEYS.has(cleanId) || seenIds.has(cleanId)) {
          return textResult(
            JSON.stringify({
              ok: false,
              error: `Invalid or duplicate step id "${rawId}" at step ${i + 1} (must match [A-Za-z0-9_-]{1,64}, non-numeric, unique).`,
            }),
            true,
          );
        }
        seenIds.add(cleanId);
      }

      const stepMap = new Map();
      const rawResults = [];
      let failedSteps = 0;
      let stoppedEarly = false;
      let pausedForHandoff = false;

      for (let i = 0; i < steps.length; i += 1) {
        if (extra?.signal?.aborted) {
          stoppedEarly = true;
          break;
        }
        const stepNum = i + 1;
        const step = steps[i];
        const stepId = step.id ? String(step.id).trim() : undefined;
        const toolName = String(step.tool || "").trim();
        const returnMode = step.return_output || "always";
        const stepStart = Date.now();

        if (toolName === "do_all_process" || toolName === "run_pipeline" || toolName === "invoke_tool") {
          failedSteps += 1;
          rawResults.push({
            step: stepNum,
            ...(stepId ? { id: stepId } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            rawOut: `Recursive ${toolName} calls are not allowed.`,
            returnMode: "always",
          });
          if (stop_on_error && !step.continue_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
          continue;
        }

        const allowed = allow_cross_group
          ? (typeof hasTool === "function" ? hasTool(toolName) : isToolEnabled(toolName))
          : isToolEnabled(toolName);
        if (!allowed) {
          failedSteps += 1;
          rawResults.push({
            step: stepNum,
            ...(stepId ? { id: stepId } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            rawOut: `Tool "${toolName}" is not registered or not enabled. Call find_tools(query) to inspect valid names.`,
            returnMode: "always",
          });
          if (stop_on_error && !step.continue_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
          continue;
        }

        const unresolved = [];
        const resolvedArgs = interpolateStepArgs(
          step.args && typeof step.args === "object" ? step.args : {},
          stepMap,
          unresolved,
        );
        if (unresolved.length > 0) {
          failedSteps += 1;
          rawResults.push({
            step: stepNum,
            ...(stepId ? { id: stepId } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            rawOut: `Unresolved step interpolation reference(s): ${unresolved.slice(0, 5).join(", ")}`,
            returnMode: "always",
          });
          if (stop_on_error && !step.continue_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
          continue;
        }

        try {
          const innerExtra = extra && typeof extra === "object" ? { ...extra, __inPipeline: true } : { __inPipeline: true };
          const res = await invokeTool(toolName, resolvedArgs, innerExtra);
          const rawOut = extractResultText(res);
          const parsed = tryParseJson(rawOut);

          let ok = !res?.isError;
          let handoffRequired = false;
          if (parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
            if (parsed.value.handoff_required === true || parsed.value.handoffRequired === true) {
              handoffRequired = true;
            }
            if (!RAW_CONTENT_TOOLS.has(toolName)) {
              if (parsed.value.ok === false || parsed.value.allPassed === false) {
                ok = false;
              }
            }
          }

          if (!ok) failedSteps += 1;

          const record = { rawText: rawOut, hasJson: parsed.ok, json: parsed.value };
          stepMap.set(String(i), record);
          if (stepId) stepMap.set(stepId, record);

          rawResults.push({
            step: stepNum,
            ...(stepId ? { id: stepId } : {}),
            tool: toolName,
            ok,
            duration_ms: Date.now() - stepStart,
            rawOut,
            returnMode: ok ? returnMode : "always",
            handoffRequired,
          });

          if (handoffRequired) {
            pausedForHandoff = true;
            stoppedEarly = i < steps.length - 1;
            break;
          }
          if (!ok && stop_on_error && !step.continue_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
        } catch (err) {
          failedSteps += 1;
          const msg = err?.message || String(err);
          const record = { rawText: msg, hasJson: false, json: null };
          stepMap.set(String(i), record);
          if (stepId) stepMap.set(stepId, record);
          rawResults.push({
            step: stepNum,
            ...(stepId ? { id: stepId } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            rawOut: msg,
            returnMode: "always",
          });
          if (stop_on_error && !step.continue_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
        }
      }

      // Max-min water-filling char budget across steps that emit output
      const fullStepIndices = [];
      const fullStepLengths = [];
      for (let i = 0; i < rawResults.length; i += 1) {
        const r = rawResults[i];
        if (r.returnMode === "on_error") continue;
        const desiredLen = r.returnMode === "summary"
          ? Math.min(r.rawOut.length, SUMMARY_OUTPUT_CHARS)
          : r.rawOut.length;
        fullStepIndices.push(i);
        fullStepLengths.push(desiredLen);
      }
      const allocated = allocateWaterFillBudgets(fullStepLengths, max_total_chars, max_output_chars_per_step);
      const budgetByIdx = new Map();
      for (let k = 0; k < fullStepIndices.length; k += 1) {
        budgetByIdx.set(fullStepIndices[k], allocated[k]);
      }

      const results = rawResults.map((r, idx) => {
        let output;
        let truncated = false;
        if (r.returnMode === "on_error") {
          output = `(ok; omitted ${r.rawOut.length} chars)`;
        } else {
          const cap = Math.max(120, budgetByIdx.get(idx) ?? max_output_chars_per_step);
          if (r.rawOut.length > cap) {
            truncated = true;
            output = `${r.rawOut.slice(0, cap)}\n... [truncated ${r.rawOut.length - cap} chars]`;
          } else {
            output = r.rawOut;
          }
        }
        return {
          step: r.step,
          ...(r.id ? { id: r.id } : {}),
          tool: r.tool,
          ok: r.ok,
          duration_ms: r.duration_ms,
          output,
          truncated,
          ...(r.handoffRequired ? { handoff_required: true } : {}),
        };
      });

      const payload = {
        ok: failedSteps === 0,
        total_steps: steps.length,
        executed_steps: results.length,
        failed_steps: failedSteps,
        stopped_early: stoppedEarly,
        ...(pausedForHandoff ? { paused_for_handoff: true, handoff_required: true } : {}),
        duration_ms: Date.now() - startedAt,
        results,
      };
      return textResult(JSON.stringify(payload), failedSteps > 0);
    },
  );

  // ===== batch_invoke: parallel/sequential multi-tool call merger =====
  const MAX_BATCH_CALLS = 20;
  const BATCH_FORBIDDEN_TOOLS = new Set(["batch_invoke", "do_all_process", "run_pipeline"]);

  server.tool(
    "batch_invoke",
    "Execute up to 20 independent (parallel=true) or ordered (parallel=false) MCP tool calls in ONE round-trip. Enforces all guardrails, pause/PIN gates, and audit logging per call, with water-fill output budgeting.",
    {
      calls: z
        .array(
          z.object({
            id: z.string().min(1).max(64).optional().describe("Optional label for this call"),
            tool: z.string().min(1).describe("Target MCP tool name"),
            args: z.record(z.any()).optional().default({}).describe("Arguments object for the tool"),
          }),
        )
        .min(1)
        .max(MAX_BATCH_CALLS)
        .describe("List of tool calls to execute in one batch (1-20)"),
      parallel: z
        .boolean()
        .optional()
        .default(true)
        .describe("Run calls concurrently (true, default) or sequentially (false)"),
      stop_on_error: z
        .boolean()
        .optional()
        .default(false)
        .describe("When parallel=false, stop executing remaining calls after the first failure"),
      max_total_chars: z
        .number()
        .int()
        .min(500)
        .max(40_000)
        .optional()
        .default(DEFAULT_MAX_TOTAL_CHARS)
        .describe("Total character budget across all call outputs (default 14000)"),
    },
    { readOnlyHint: false },
    async ({ calls, parallel = true, stop_on_error = false, max_total_chars = DEFAULT_MAX_TOTAL_CHARS }, extra) => {
      const startedAt = Date.now();
      const runOne = async (call, index) => {
        const t0 = Date.now();
        const toolName = String(call.tool || "").trim();
        if (BATCH_FORBIDDEN_TOOLS.has(toolName)) {
          return {
            index,
            ...(call.id ? { id: call.id } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - t0,
            rawOut: `Recursive call to '${toolName}' is not allowed inside batch_invoke.`,
            parsed: { ok: false, value: null },
          };
        }
        if (typeof hasTool === "function" && !hasTool(toolName)) {
          return {
            index,
            ...(call.id ? { id: call.id } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - t0,
            rawOut: `Unknown tool '${toolName}'. Use find_tools to list available tools.`,
            parsed: { ok: false, value: null },
          };
        }
        try {
          const res = await invokeTool(toolName, call.args || {}, extra);
          const rawOut = extractResultText(res);
          const isErr = Boolean(res?.isError);
          return {
            index,
            ...(call.id ? { id: call.id } : {}),
            tool: toolName,
            ok: !isErr,
            duration_ms: Date.now() - t0,
            rawOut,
            parsed: tryParseJson(rawOut),
          };
        } catch (err) {
          return {
            index,
            ...(call.id ? { id: call.id } : {}),
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - t0,
            rawOut: `Tool error: ${err?.message || String(err)}`,
            parsed: { ok: false, value: null },
          };
        }
      };

      const rawItems = [];
      let stoppedEarly = false;
      if (parallel) {
        const settled = await Promise.all(calls.map((c, idx) => runOne(c, idx)));
        rawItems.push(...settled);
      } else {
        for (let i = 0; i < calls.length; i += 1) {
          const item = await runOne(calls[i], i);
          rawItems.push(item);
          if (!item.ok && stop_on_error) {
            stoppedEarly = true;
            break;
          }
        }
      }

      const budgets = allocateWaterFillBudgets(
        rawItems.map((r) => r.rawOut.length),
        max_total_chars,
        DEFAULT_MAX_OUTPUT_CHARS,
      );
      let failed = 0;
      const results = rawItems.map((r, i) => {
        if (!r.ok) failed += 1;
        const cap = Math.max(120, budgets[i] ?? DEFAULT_MAX_OUTPUT_CHARS);
        const truncated = r.rawOut.length > cap;
        const output = truncated
          ? `${r.rawOut.slice(0, cap)}\n... [truncated ${r.rawOut.length - cap} chars]`
          : r.rawOut;
        return {
          index: r.index,
          ...(r.id ? { id: r.id } : {}),
          tool: r.tool,
          ok: r.ok,
          duration_ms: r.duration_ms,
          truncated,
          output,
          ...(!truncated && r.parsed.ok ? { json: r.parsed.value } : {}),
        };
      });

      return textResult(
        JSON.stringify({
          ok: failed === 0,
          mode: parallel ? "parallel" : "sequential",
          total: calls.length,
          executed: results.length,
          succeeded: results.length - failed,
          failed,
          stopped_early: stoppedEarly,
          duration_ms: Date.now() - startedAt,
          results,
        }),
        failed > 0,
      );
    },
  );

  // ===== wait_for_task: unified waiter replacing manual polling loops =====
  const WAIT_TERMINAL_STATES = new Set([
    "completed",
    "done",
    "succeeded",
    "success",
    "failed",
    "error",
    "cancelled",
    "canceled",
    "exited",
    "stopped",
    "timeout",
    "timed_out",
    "not_found",
  ]);

  function resolveWaitTool(kind, taskId) {
    if (kind === "shell") return { kind: "shell", tool: "shell_job_status", args: { job_id: taskId } };
    if (kind === "local_agent") return { kind: "local_agent", tool: "get_local_agent_task", args: { task_id: taskId } };
    if (kind === "desktop") return { kind: "desktop", tool: "get_desktop_task_status", args: { task_id: taskId } };
    if (kind === "antigravity") return { kind: "antigravity", tool: "get_antigravity_task_status", args: { task_id: taskId } };
    if (kind === "research") return { kind: "research", tool: "get_research_job", args: { id: taskId } };
    // Auto-detect from common ID prefixes
    const id = String(taskId || "");
    if (/^job[-_]/i.test(id) || /^sh[-_]/i.test(id)) return { kind: "shell", tool: "shell_job_status", args: { job_id: id } };
    if (/^desktop[-_]/i.test(id)) return { kind: "desktop", tool: "get_desktop_task_status", args: { task_id: id } };
    if (/^agy[-_]/i.test(id)) return { kind: "antigravity", tool: "get_antigravity_task_status", args: { task_id: id } };
    if (/^res[-_]/i.test(id) || /^research[-_]/i.test(id)) return { kind: "research", tool: "get_research_job", args: { id } };
    return { kind: "local_agent", tool: "get_local_agent_task", args: { task_id: id } };
  }

  function extractTaskState(parsedObj) {
    if (!parsedObj || typeof parsedObj !== "object") return { status: "unknown", terminal: false };
    const status = String(
      parsedObj.status ?? parsedObj.state ?? parsedObj.job?.status ?? parsedObj.task?.status ?? "",
    ).trim().toLowerCase();
    const runningExplicit = parsedObj.running === false || parsedObj.done === true || parsedObj.finished === true;
    const terminal = Boolean(runningExplicit || (status && WAIT_TERMINAL_STATES.has(status)) || parsedObj.ok === false && /not found/i.test(String(parsedObj.error || "")));
    return { status: status || (runningExplicit ? "completed" : "running"), terminal };
  }

  server.tool(
    "wait_for_task",
    "Wait for a background shell job, local agent task, desktop task, Antigravity CLI task, or research job to reach a terminal state in ONE tool call (eliminates repetitive status polling loops).",
    {
      task_id: z.string().min(1).describe("Background job_id or task_id to wait for"),
      kind: z
        .enum(["auto", "shell", "local_agent", "desktop", "antigravity", "research"])
        .optional()
        .default("auto")
        .describe("Task type (auto infers from ID prefix, defaulting to local_agent)"),
      timeout_seconds: z
        .number()
        .min(0.1)
        .max(300)
        .optional()
        .default(60)
        .describe("Max seconds to wait before returning timed_out=true (default 60)"),
      poll_interval_ms: z
        .number()
        .int()
        .min(50)
        .max(5000)
        .optional()
        .default(1000)
        .describe("Polling interval in milliseconds (default 1000)"),
    },
    { readOnlyHint: true },
    async ({ task_id, kind = "auto", timeout_seconds = 60, poll_interval_ms = 1000 }, extra) => {
      const startedAt = Date.now();
      const deadline = startedAt + Math.round(timeout_seconds * 1000);
      const spec = resolveWaitTool(kind, task_id);
      if (typeof hasTool === "function" && !hasTool(spec.tool)) {
        return textResult(
          JSON.stringify({ ok: false, error: `Status tool '${spec.tool}' is not registered`, kind: spec.kind, task_id }),
          true,
        );
      }

      let polls = 0;
      let lastText = "";
      let lastJson = null;
      let lastStatus = "running";
      let reachedTerminal = false;

      while (true) {
        polls += 1;
        const res = await invokeTool(spec.tool, spec.args, extra);
        lastText = extractResultText(res);
        const parsed = tryParseJson(lastText);
        lastJson = parsed.ok ? parsed.value : null;
        const stateInfo = extractTaskState(lastJson);
        lastStatus = stateInfo.status;
        if (stateInfo.terminal || res?.isError) {
          reachedTerminal = true;
          break;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        await new Promise((r) => setTimeout(r, Math.min(poll_interval_ms, remainingMs)));
      }

      const timedOut = !reachedTerminal;
      const isFailure = ["failed", "error", "cancelled", "canceled", "not_found", "timeout", "timed_out"].includes(lastStatus);
      return textResult(
        JSON.stringify({
          ok: !timedOut && !isFailure,
          timed_out: timedOut,
          kind: spec.kind,
          status_tool: spec.tool,
          task_id,
          status: lastStatus,
          polls,
          elapsed_ms: Date.now() - startedAt,
          ...(lastJson ? { json: lastJson } : { output: lastText.slice(0, DEFAULT_MAX_OUTPUT_CHARS) }),
        }),
        false,
      );
    },
  );
}
