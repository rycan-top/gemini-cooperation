import { z } from "zod";
import {
  createResearchJob,
  getResearchJobStatus,
  listResearchJobs,
  waitForResearchJob,
} from "../research_bridge.js";
import { textResult, truncateText } from "../utils.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export function registerResearchBridgeTools(server) {
  server.tool(
    "start_gemini_research",
    "Offload heavy multi-file codebase reading, architecture research, or image/PDF visual understanding to Gemini Web (via Chrome Bridge extension) or Gemini.app (via Cooperation Queue + RESEARCH_NOTE.md auto-watcher). Returns a job_id immediately so the host coding agent spends 0 tokens while waiting.",
    {
      prompt: z.string().min(1).describe("Research question or multimodal analysis instructions for Gemini"),
      title: z.string().optional().describe("Optional short title for the Cooperation job card"),
      files: z
        .array(z.string().min(1))
        .max(25)
        .optional()
        .default([])
        .describe("Optional list of local text/source file paths to bundle for Gemini to read"),
      images: z
        .array(z.string().min(1))
        .max(4)
        .optional()
        .default([])
        .describe("Optional list of up to 4 local image/PDF paths (png, jpg, webp, gif, pdf) for Gemini vision analysis"),
      target: z
        .enum(["auto", "gemini_web", "gemini_app"])
        .optional()
        .default("auto")
        .describe('Execution target: "auto" (uses Gemini Web Bridge if online, else Gemini.app Cooperation Queue), "gemini_web", or "gemini_app"'),
      workspace_dir: z.string().optional().describe("Optional workspace directory (defaults to active workspace)"),
      output_file: z
        .string()
        .optional()
        .describe("Optional output Markdown path (defaults to <workspace>/RESEARCH_NOTE.md)"),
      max_file_chars: z
        .number()
        .int()
        .min(4000)
        .max(200_000)
        .optional()
        .default(60_000)
        .describe("Max combined text characters bundled from files[] (default 60000)"),
      wait: z
        .boolean()
        .optional()
        .default(true)
        .describe("Wait automatically for Gemini Web to finish and return the full Markdown answer directly (default true when Web extension is online; set false to return job_id immediately)"),
      timeout_seconds: z
        .number()
        .int()
        .min(10)
        .max(240)
        .optional()
        .default(120)
        .describe("Max seconds to wait when wait=true (default 120)"),
    },
    WRITE_ANNOTATIONS,
    async (args) => {
      try {
        const res = await createResearchJob(args);
        const shouldWait = args.wait !== false && Boolean(res?.job?.id) && (res?.job?.target === "gemini_web" || res?.job?.target === "gemini_app");
        if (shouldWait) {
          const finalSt = await waitForResearchJob(res.job.id, (args.timeout_seconds || 120) * 1000);
          if (finalSt?.job?.status === "completed" && finalSt.job.result_markdown) {
            return textResult(
              JSON.stringify(
                {
                  ok: true,
                  job_id: res.job.id,
                  status: "completed",
                  target: res.job.target,
                  result_markdown: truncateText(finalSt.job.result_markdown, 32_000),
                },
                null,
                2,
              ),
            );
          }
          return textResult(JSON.stringify({ ...res, waited_status: finalSt?.job?.status, error: finalSt?.job?.error || "" }, null, 2));
        }
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error starting Gemini research job: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_gemini_research_status",
    "Check the status and retrieve the condensed Markdown result of a reverse-delegated Gemini Web / Gemini.app research job. Automatically detects when Gemini.app writes RESEARCH_NOTE.md.",
    {
      job_id: z.string().min(1).describe("Job ID returned by start_gemini_research"),
      include_markdown: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include full result_markdown when completed (default true)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ job_id, include_markdown }) => {
      try {
        const res = getResearchJobStatus(job_id);
        if (!res.ok) return textResult(res.error || "Job not found", true);
        if (!include_markdown && res.job) {
          res.job = { ...res.job, result_markdown: undefined };
        }
        return textResult(truncateText(JSON.stringify(res, null, 2), 120_000));
      } catch (err) {
        return textResult(`Error reading Gemini research job: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "list_gemini_research_jobs",
    "List recent reverse-delegated Gemini Web / Gemini.app research jobs and check whether the Chrome Gemini Web Bridge extension is currently connected.",
    {
      limit: z.number().int().min(1).max(50).optional().default(15),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ limit }) => {
      try {
        return textResult(JSON.stringify(listResearchJobs({ limit }), null, 2));
      } catch (err) {
        return textResult(`Error listing Gemini research jobs: ${err.message}`, true);
      }
    },
  );
}
