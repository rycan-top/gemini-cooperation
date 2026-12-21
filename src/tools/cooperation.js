import { z } from "zod";
import {
  addQueueItem,
  claimNextQueueItem,
  composeQueueItemSendText,
  completeQueueItem,
  deleteConversation,
  deleteFolder,
  deletePrompt,
  exportConversationFile,
  getCooperationDbPath,
  getConversationById,
  getSyncInfo,
  listConversations,
  listFolders,
  listPrompts,
  listQueueItems,
  organizeConversation,
  syncPull,
  syncPush,
  upsertFolder,
  upsertPrompt,
} from "../cooperation/db.js";
import { openGeminiConversation } from "../cooperation/launcher.js";
import { textResult } from "../utils.js";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_SAFE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export function registerCooperationTools(server) {
  server.tool(
    "prompt_upsert",
    "Create or update a reusable prompt in the local Gemini Cooperation SQLite library (synced live with the Web Cooperation Panel).",
    {
      id: z.string().optional().describe("Existing prompt ID to update"),
      slug: z.string().optional().describe("Short identifier / MCP Prompt slug (auto-generated from title if omitted)"),
      title: z.string().min(1).describe("Prompt title"),
      content: z.string().min(1).describe("Full prompt template content"),
      category: z.string().optional().default("通用").describe("Category name (e.g. '开发', '写作', '翻译')"),
      tags: z.array(z.string()).optional().default([]).describe("Tag list"),
    },
    WRITE_SAFE,
    async (args) => {
      const prompt = upsertPrompt(args);
      return textResult(
        JSON.stringify(
          {
            ok: true,
            db_path: getCooperationDbPath(),
            prompt,
          },
          null,
          2,
        ),
      );
    },
  );

  server.tool(
    "prompt_list",
    "Search and list saved prompts from the local Gemini Cooperation library.",
    {
      query: z.string().optional().default("").describe("Keyword search across title, tags, category, and content"),
      category: z.string().optional().default("").describe("Filter by exact category"),
      tag: z.string().optional().default("").describe("Filter by exact tag"),
      limit: z.number().int().min(1).max(500).optional().default(100),
    },
    READ_ONLY,
    async (args) => {
      const prompts = listPrompts(args);
      return textResult(JSON.stringify({ count: prompts.length, prompts }, null, 2));
    },
  );

  server.tool(
    "prompt_delete",
    "Delete a prompt from the local Gemini Cooperation library by id or slug.",
    {
      id_or_slug: z.string().min(1).describe("Prompt ID or slug"),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ id_or_slug }) => {
      const res = deletePrompt(id_or_slug);
      return textResult(JSON.stringify(res, null, 2));
    },
  );

  server.tool(
    "folder_upsert",
    "Create or update a conversation folder (supports nested subfolders via parent_id or parent_name) in the local Gemini Cooperation database.",
    {
      id: z.string().optional().describe("Optional existing folder ID"),
      name: z.string().min(1).describe("Folder name"),
      parent_id: z.string().nullable().optional().describe("Optional parent folder ID (null for root)"),
      parent_name: z.string().optional().describe("Optional parent folder name (auto-created if missing)"),
      color: z.string().optional().default("#6366f1").describe("Accent hex color"),
      sort_order: z.number().int().optional().default(0),
    },
    WRITE_SAFE,
    async (args) => {
      const folder = upsertFolder(args);
      return textResult(JSON.stringify({ ok: true, folder }, null, 2));
    },
  );

  server.tool(
    "folder_list",
    "List all conversation folders and their conversation counts.",
    {},
    READ_ONLY,
    async () => {
      const folders = listFolders();
      return textResult(JSON.stringify({ count: folders.length, folders }, null, 2));
    },
  );

  server.tool(
    "folder_delete",
    "Delete a conversation folder by id or name (conversations inside are kept as unfiled).",
    {
      id_or_name: z.string().min(1).describe("Folder ID or exact name"),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ id_or_name }) => {
      const res = deleteFolder(id_or_name);
      return textResult(JSON.stringify(res, null, 2));
    },
  );

  server.tool(
    "conv_organize",
    "Save or update a Gemini conversation's folder, tags, star status, summary, or gemini_conv_id. Auto-creates the folder if folder_name does not exist.",
    {
      id: z.string().optional().describe("Existing local record ID"),
      title: z.string().optional().describe("Conversation title (required when creating a new record)"),
      gemini_conv_id: z.string().optional().describe("Official Gemini conversation ID (e.g. from URL /app/<id>)"),
      session_key: z.string().optional().describe("Local session key (e.g. sess_xxxxxxxx)"),
      folder_name: z.string().optional().describe("Target folder name (auto-created if missing)"),
      tags: z.array(z.string()).optional().describe("Tag list"),
      is_starred: z.boolean().optional().describe("Star/pin this conversation"),
      summary: z.string().optional().describe("Brief summary or notes"),
    },
    WRITE_SAFE,
    async (args) => {
      const conversation = organizeConversation(args);
      return textResult(JSON.stringify({ ok: true, conversation }, null, 2));
    },
  );

  server.tool(
    "conv_list",
    "List and filter organized Gemini conversations by folder, tag, starred status, or keyword.",
    {
      folder_name: z.string().optional().default("").describe("Filter by folder name"),
      tag: z.string().optional().default("").describe("Filter by tag"),
      starred_only: z.boolean().optional().default(false).describe("Only return starred conversations"),
      query: z.string().optional().default("").describe("Keyword search"),
      limit: z.number().int().min(1).max(500).optional().default(100),
    },
    READ_ONLY,
    async (args) => {
      const conversations = listConversations(args);
      return textResult(JSON.stringify({ count: conversations.length, conversations }, null, 2));
    },
  );

  server.tool(
    "conv_delete",
    "Remove a conversation metadata record from the local Gemini Cooperation database (does not delete the conversation in Gemini).",
    {
      id_or_gemini_id: z.string().min(1).describe("Local record ID or gemini_conv_id"),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ id_or_gemini_id }) => {
      const res = deleteConversation(id_or_gemini_id);
      return textResult(JSON.stringify(res, null, 2));
    },
  );

  server.tool(
    "conv_export",
    "Export a clean Markdown or JSON file for a Gemini conversation to ~/Documents/GeminiExports (or output_dir) and link it in the local Cooperation database.",
    {
      id: z.string().optional().describe("Optional existing local conversation ID"),
      title: z.string().min(1).describe("Conversation title"),
      gemini_conv_id: z.string().optional().describe("Optional Gemini conversation ID"),
      folder_name: z.string().optional().describe("Optional folder name"),
      tags: z.array(z.string()).optional().default([]).describe("Optional tags"),
      is_starred: z.boolean().optional().describe("Optional star flag"),
      summary: z.string().optional().describe("Optional summary"),
      content_markdown: z.string().optional().describe("Clean Markdown content to save"),
      format: z.enum(["md", "json"]).optional().default("md").describe("Export format: md or json"),
      output_dir: z.string().optional().describe("Optional custom output directory (defaults to ~/Documents/GeminiExports)"),
    },
    WRITE_SAFE,
    async (args) => {
      const result = await exportConversationFile(args);
      return textResult(JSON.stringify({ ok: true, ...result }, null, 2));
    },
  );

  server.tool(
    "conv_open",
    "Safely open a Gemini conversation in Gemini.app (googlegemini://conversation/<id>), web browser, or via macOS Shortcuts.",
    {
      id_or_gemini_id: z.string().min(1).describe("Local record ID or raw gemini_conv_id"),
      mode: z.enum(["native", "web", "shortcut"]).optional().default("native").describe("Launch mode"),
    },
    WRITE_SAFE,
    async ({ id_or_gemini_id, mode }) => {
      const existing = getConversationById(id_or_gemini_id);
      const convId = existing?.gemini_conv_id || id_or_gemini_id;
      const res = await openGeminiConversation(convId, mode);
      return textResult(JSON.stringify(res, null, 2));
    },
  );

  server.tool(
    "cooperation_sync",
    "Check status, push a JSON backup snapshot, or pull/merge from iCloud Drive (or custom local path) for Gemini Cooperation data.",
    {
      action: z.enum(["status", "push", "pull"]).default("status").describe("Sync action"),
      path: z.string().optional().describe("Optional custom JSON snapshot path (defaults to iCloud Drive if available)"),
    },
    WRITE_SAFE,
    async ({ action, path: customPath }) => {
      if (action === "push") {
        const res = await syncPush(customPath);
        return textResult(JSON.stringify(res, null, 2));
      }
      if (action === "pull") {
        const res = await syncPull(customPath);
        return textResult(JSON.stringify(res, null, 2));
      }
      return textResult(JSON.stringify({ ok: true, sync: getSyncInfo(customPath) }, null, 2));
    },
  );

  // ==================== SHARED TASK QUEUE (BIDIRECTIONAL MCP BOARD) ====================

  server.tool(
    "queue_list",
    "List tasks in the local Gemini Cooperation shared task queue (filterable by status: pending, in_progress, done, sent, failed). Syncs live with the Cooperation floating panel.",
    {
      status: z
        .enum(["all", "pending", "in_progress", "done", "sent", "failed"])
        .optional()
        .default("all")
        .describe("Optional status filter"),
    },
    READ_ONLY,
    async ({ status }) => {
      const items = listQueueItems(status === "all" ? "" : status);
      return textResult(JSON.stringify({ ok: true, count: items.length, items }, null, 2));
    },
  );

  server.tool(
    "queue_add",
    "Add one or more tasks/steps to the local Gemini Cooperation shared task queue so the user can review, edit, reorder, and track progress live in the floating panel.",
    {
      items: z
        .array(z.string().min(1))
        .min(1)
        .max(50)
        .describe("One or more task descriptions to enqueue in order"),
      verify_cmd: z.string().optional().describe("Optional Verify Gate command run locally after generation ends; failure auto-queues a fix prompt (self-healing)"),
      verify_cwd: z.string().optional().describe("Working directory for verify_cmd (defaults to active workspace)"),
      max_retries: z.number().int().min(0).max(10).optional().default(3).describe("Max auto-fix retries before circuit-break pauses the queue (default 3)"),
      session_key: z.string().optional().describe("Target Gemini session key (defaults to sess_default)"),
      session_title: z.string().optional().describe("Target Gemini session title"),
    },
    WRITE_SAFE,
    async ({ items, verify_cmd, verify_cwd, max_retries, session_key, session_title }) => {
      const created = [];
      for (const content of items) {
        created.push(addQueueItem({
          content,
          updated_by: "Gemini",
          verify_cmd: verify_cmd || "",
          verify_cwd: verify_cwd || "",
          max_retries: max_retries ?? 3,
          session_key: session_key || "",
          session_title: session_title || "",
        }));
      }
      return textResult(JSON.stringify({ ok: true, added: created.length, items: created }, null, 2));
    },
  );

  server.tool(
    "queue_next",
    "Claim the next pending task from the local Gemini Cooperation shared task queue and mark it 'in_progress' (highlights live in the floating panel).",
    {},
    WRITE_SAFE,
    async () => {
      const item = claimNextQueueItem("Gemini");
      if (!item) {
        return textResult(JSON.stringify({ ok: true, item: null, message: "No pending tasks left in queue." }, null, 2));
      }
      return textResult(JSON.stringify({ ok: true, item: { ...item, send_text: composeQueueItemSendText(item) } }, null, 2));
    },
  );

  server.tool(
    "queue_complete",
    "Mark a task in the local Gemini Cooperation shared task queue as 'done' (or 'failed') and attach a concise result_summary displayed live in the floating panel.",
    {
      id: z.string().min(1).describe("Queue item ID (e.g. que_...)"),
      status: z.enum(["done", "failed"]).optional().default("done").describe("Completion status"),
      result_summary: z.string().optional().default("").describe("Concise summary of execution outcome or failure reason"),
    },
    WRITE_SAFE,
    async ({ id, status, result_summary }) => {
      const updated = completeQueueItem(id, { status, result_summary, updated_by: "Gemini" });
      if (!updated) {
        return textResult(JSON.stringify({ ok: false, error: `Queue item not found: ${id}` }, null, 2));
      }
      return textResult(JSON.stringify({ ok: true, item: updated }, null, 2));
    },
  );
}
