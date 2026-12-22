import { z } from "zod";
import { textResult } from "../utils.js";

const MAX_PIPELINE_STEPS = 15;
const DEFAULT_MAX_OUTPUT_CHARS = 4000;
const DEFAULT_MAX_TOTAL_CHARS = 12000;
const SUMMARY_OUTPUT_CHARS = 240;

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

/**
 * Register the `run_pipeline` batch-execution tool.
 * Every step delegates to the already-wrapped tool handler from server.js,
 * so guardrails, emergency pause, PIN approval, write footers, and audit
 * logging are enforced per step with zero bypass.
 */
export function registerPipelineTools(server, { invokeTool, isToolEnabled, hasTool }) {
  server.tool(
    "run_pipeline",
    "Run up to 15 MCP tools sequentially in ONE round-trip (full guardrails/pause/PIN/audit per step). Use step.return_output='on_error' or 'summary' on intermediate steps to save tokens.",
    {
      steps: z
        .array(
          z.object({
            tool: z.string().min(1).describe("Tool name"),
            args: z
              .record(z.string(), z.any())
              .optional()
              .default({})
              .describe("Tool args"),
            return_output: z
              .enum(["always", "on_error", "summary"])
              .optional()
              .default("always")
              .describe("always | on_error (omit ok output) | summary (240c)"),
          }),
        )
        .min(1)
        .max(MAX_PIPELINE_STEPS)
        .describe("1..15 ordered steps"),
      stop_on_error: z
        .boolean()
        .optional()
        .default(true)
        .describe("Stop on first failure (default true)"),
      max_output_chars_per_step: z
        .number()
        .int()
        .min(200)
        .max(20000)
        .optional()
        .default(DEFAULT_MAX_OUTPUT_CHARS)
        .describe("Per-step char cap (default 4000)"),
      max_total_chars: z
        .number()
        .int()
        .min(1000)
        .max(32000)
        .optional()
        .default(DEFAULT_MAX_TOTAL_CHARS)
        .describe("Cumulative char cap across all steps (default 12000)"),
      allow_cross_group: z
        .boolean()
        .optional()
        .default(false)
        .describe("Allow calling registered tools outside current group"),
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
        allow_cross_group = false,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      const results = [];
      let failedSteps = 0;
      let stoppedEarly = false;
      let remainingBudget = max_total_chars;

      for (let i = 0; i < steps.length; i += 1) {
        const stepNum = i + 1;
        const step = steps[i];
        const toolName = String(step.tool || "").trim();
        const stepArgs = step.args && typeof step.args === "object" ? step.args : {};
        const returnMode = step.return_output || "always";
        const stepStart = Date.now();

        if (toolName === "run_pipeline" || toolName === "invoke_tool") {
          failedSteps += 1;
          results.push({
            step: stepNum,
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            output: `Recursive ${toolName} calls are not allowed.`,
            truncated: false,
          });
          if (stop_on_error) {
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
          results.push({
            step: stepNum,
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            output: `Tool "${toolName}" is not enabled in the current tool group (or does not exist). Pass allow_cross_group=true, use invoke_tool, or call switch_tool_profile.`,
            truncated: false,
          });
          if (stop_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
          continue;
        }

        try {
          const res = await invokeTool(toolName, stepArgs, extra);
          const rawOut = extractResultText(res);
          const ok = !res?.isError;
          if (!ok) failedSteps += 1;

          let output;
          let truncated = false;
          if (ok && returnMode === "on_error") {
            output = `(ok; omitted ${rawOut.length} chars)`;
          } else {
            const modeCap = ok && returnMode === "summary" ? Math.min(SUMMARY_OUTPUT_CHARS, max_output_chars_per_step) : max_output_chars_per_step;
            const effectiveCap = Math.max(200, Math.min(modeCap, remainingBudget));
            if (remainingBudget <= 0) {
              truncated = rawOut.length > 0;
              output = `[pipeline total budget ${max_total_chars} chars reached; omitted ${rawOut.length} chars]`;
            } else if (rawOut.length > effectiveCap) {
              truncated = true;
              output = `${rawOut.slice(0, effectiveCap)}\n... [truncated ${rawOut.length - effectiveCap} chars]`;
            } else {
              output = rawOut;
            }
            remainingBudget = Math.max(0, remainingBudget - output.length);
          }

          results.push({
            step: stepNum,
            tool: toolName,
            ok,
            duration_ms: Date.now() - stepStart,
            output,
            truncated,
          });
          if (!ok && stop_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
        } catch (err) {
          failedSteps += 1;
          results.push({
            step: stepNum,
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            output: err?.message || String(err),
            truncated: false,
          });
          if (stop_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
        }
      }

      const payload = {
        ok: failedSteps === 0,
        total_steps: steps.length,
        executed_steps: results.length,
        failed_steps: failedSteps,
        stopped_early: stoppedEarly,
        duration_ms: Date.now() - startedAt,
        results,
      };
      return textResult(JSON.stringify(payload), failedSteps > 0);
    },
  );
}
