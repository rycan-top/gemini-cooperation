import { z } from "zod";
import { listPrompts } from "./cooperation/db.js";

export function registerPrompts(server) {
  server.prompt(
    "plan_and_delegate",
    "Research a workspace in Gemini.app, write PLAN.md, delegate implementation to Antigravity Desktop (with CLI fallback), and review git diff.",
    {
      workspace_dir: z.string().optional().describe("Project directory path (optional if active workspace is set)"),
      requirement: z.string().describe("Feature or bugfix requirement"),
    },
    ({ workspace_dir, requirement }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `Follow the Gemini -> Antigravity collaboration workflow:`,
              workspace_dir
                ? `1. Call do_all_process({ steps: [{ id: "ws", tool: "set_active_workspace", args: { workspace_dir: "${workspace_dir}" } }, { id: "boot", tool: "project_bootstrap", args: {} }] }).`
                : `1. Call project_bootstrap() once to orient on workspace, git status, HANDOFF.md, PLAN.md, and scripts.`,
              `2. Research the codebase in ONE batch using batch_read_files / search_files / file_outline (or chain them inside do_all_process) and write a concrete PLAN.md.`,
              `3. BEFORE invoking Antigravity Desktop or CLI, STOP and explicitly ask the user for approval (show workspace, execution target: Antigravity Desktop preferred or agy CLI fallback, and concise task summary). Only after the user explicitly agrees, call invoke_tool("start_desktop_task", { ..., user_confirmed: true }) first — or invoke_tool("start_antigravity_task", { ..., user_confirmed: true }) only if Desktop is unavailable.`,
              `4. Poll invoke_tool("get_desktop_task_status") (or get_antigravity_task_status if CLI fallback was used) until finished. If quota_exhausted=true, seamlessly continue executing directly with Mac Mcp Server tools.`,
              `5. Run get_git_review_summary to audit changes (for a CLI worktree task pass worktree_path); if issues exist, ask the user for confirmation before resuming with the returned conversation_id. For a worktree task, only after the user explicitly approves the reviewed diff, call invoke_tool("manage_antigravity_worktree", { task_id, action: "merge_and_cleanup", confirmed: true }); never merge or clean up automatically.`,
              `6. Update HANDOFF.md via invoke_tool("write_handoff", ...) or as the final step of do_all_process.`,
              ``,
              `Requirement: ${requirement}`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.prompt(
    "resume_from_handoff",
    "Seamlessly resume work in the active workspace by reading HANDOFF.md and PLAN.md.",
    {
      workspace_dir: z.string().optional().describe("Project directory path (optional if active workspace is set)"),
    },
    ({ workspace_dir }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              workspace_dir
                ? `Call do_all_process({ steps: [{ tool: "set_active_workspace", args: { workspace_dir: "${workspace_dir}" } }, { tool: "project_bootstrap", args: { include_plan: true } }] }).`
                : `Call project_bootstrap(include_plan=true) once to get workspace, git status, HANDOFF.md, and PLAN.md in a single round-trip.`,
              `Summarize the exact current state and immediately continue executing the next unfinished steps from HANDOFF.md.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.prompt(
    "review_and_iterate",
    "Review Antigravity's latest git diff and either approve or send revision feedback via conversation_id (preferring Antigravity Desktop).",
    {
      task_id: z.string().optional().describe("Optional task_id (defaults to 'latest')"),
    },
    ({ task_id }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `1. Call get_desktop_task_status(task_id="${task_id || "latest"}") (or get_antigravity_task_status if it was a CLI task) and get_git_review_summary(include_diff=true) — for a CLI worktree task, pass its worktree_path to get_git_review_summary.`,
              `2. Critically review the diff against PLAN.md for bugs, edge cases, missing tests, or unintended edits.`,
              `3. If fixes are needed, first ask the user for explicit approval, and after they agree call start_desktop_task(..., user_confirmed=true) with the returned conversation_id and clear fix instructions (falling back to start_antigravity_task(..., user_confirmed=true) only if Desktop is unavailable); otherwise update HANDOFF.md via write_handoff.`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.prompt(
    "run_queue",
    "Execute pending tasks in the local Gemini Cooperation shared task queue one by one via MCP, updating progress and result summaries live.",
    {
      instruction: z.string().optional().describe("Optional extra instruction or constraint for running the queue"),
    },
    ({ instruction }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "请执行我本地 Gemini 协作共享队列里的待办任务（MCP 双向协同模式）：",
              "1. 先调用 queue_list(status='pending') 查看当前所有待办步骤。",
              "2. 按顺序循环：调用 queue_next() 领取下一条任务（状态会自动变为 in_progress，浮窗实时高亮）→ 执行该步骤 → 完成后调用 queue_complete(id=..., status='done', result_summary=...) 回写简明结果摘要。",
              "3. 如果某一步需要人工确认或失败，调用 queue_complete(id=..., status='failed', result_summary=...) 说明原因并暂停询问我。",
              instruction ? `\n补充要求：${instruction}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        },
      ],
    }),
  );

  // Dynamically expose saved prompts from the local Gemini Cooperation SQLite library
  try {
    const savedPrompts = listPrompts({ limit: 100 });
    const seen = new Set(["plan_and_delegate", "resume_from_handoff", "review_and_iterate", "run_queue"]);
    for (const item of savedPrompts) {
      const safeSlug = String(item.slug || item.id)
        .replace(/[^a-zA-Z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 48);
      const promptName = `lib_${safeSlug || item.id}`;
      if (seen.has(promptName)) continue;
      seen.add(promptName);

      server.prompt(
        promptName,
        `[${item.category}] ${item.title}`,
        {
          context: z.string().optional().describe("Optional extra context appended after the prompt"),
        },
        ({ context }) => ({
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: context ? `${item.content}\n\n${context}` : item.content,
              },
            },
          ],
        }),
      );
    }
  } catch {
    // Non-fatal if SQLite is temporarily unavailable
  }
}
