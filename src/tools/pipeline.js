import { z } from "zod";
import { textResult } from "../utils.js";

const MAX_PIPELINE_STEPS = 15;
const DEFAULT_MAX_OUTPUT_CHARS = 4000;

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
export function registerPipelineTools(server, { invokeTool, isToolEnabled }) {
  server.tool(
    "run_pipeline",
    [
      "Run up to 15 local MCP tools sequentially in a SINGLE round-trip (e.g. search_files -> edit_file -> diagnose_changes / run_shell).",
      "Reduces cloud round-trips and token burn. Every step runs through full guardrails, emergency pause, PIN approval, and audit logging.",
      "Only tools enabled in the current session tier may be called; recursive run_pipeline calls are blocked.",
    ].join("\n"),
    {
      steps: z
        .array(
          z.object({
            tool: z.string().min(1).describe("Registered MCP tool name to invoke"),
            args: z
              .record(z.string(), z.any())
              .optional()
              .default({})
              .describe("Arguments object passed to the tool"),
          }),
        )
        .min(1)
        .max(MAX_PIPELINE_STEPS)
        .describe("Ordered list of 1..15 tool calls to run sequentially"),
      stop_on_error: z
        .boolean()
        .optional()
        .default(true)
        .describe("Stop executing remaining steps if a step fails (default true)"),
      max_output_chars_per_step: z
        .number()
        .int()
        .min(200)
        .max(20000)
        .optional()
        .default(DEFAULT_MAX_OUTPUT_CHARS)
        .describe("Max characters retained per step output (default 4000)"),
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
    async ({ steps, stop_on_error = true, max_output_chars_per_step = DEFAULT_MAX_OUTPUT_CHARS }, extra) => {
      const startedAt = Date.now();
      const results = [];
      let failedSteps = 0;
      let stoppedEarly = false;

      for (let i = 0; i < steps.length; i += 1) {
        const stepNum = i + 1;
        const step = steps[i];
        const toolName = String(step.tool || "").trim();
        const stepArgs = step.args && typeof step.args === "object" ? step.args : {};
        const stepStart = Date.now();

        if (toolName === "run_pipeline") {
          failedSteps += 1;
          results.push({
            step: stepNum,
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            output: "Recursive run_pipeline calls are not allowed.",
            truncated: false,
          });
          if (stop_on_error) {
            stoppedEarly = i < steps.length - 1;
            break;
          }
          continue;
        }

        if (!isToolEnabled(toolName)) {
          failedSteps += 1;
          results.push({
            step: stepNum,
            tool: toolName,
            ok: false,
            duration_ms: Date.now() - stepStart,
            output: `Tool "${toolName}" is not enabled in the current tool group (or does not exist). Call switch_tool_profile first if needed.`,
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
          const truncated = rawOut.length > max_output_chars_per_step;
          const output = truncated
            ? `${rawOut.slice(0, max_output_chars_per_step)}\n... [truncated ${rawOut.length - max_output_chars_per_step} chars]`
            : rawOut;
          const ok = !res?.isError;
          if (!ok) failedSteps += 1;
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
      return textResult(JSON.stringify(payload, null, 2), failedSteps > 0);
    },
  );
}
