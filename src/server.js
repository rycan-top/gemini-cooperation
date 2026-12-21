import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { textResult, withAudit } from "./utils.js";
import { getControlState, getEffectiveServerName } from "./control.js";
import { requestPinApproval } from "./pin_gate.js";
import { registerFileTools } from "./tools/files.js";
import { registerShellTools } from "./tools/shell.js";
import { registerMacOSTools } from "./tools/macos.js";
import { registerWorkspaceTools, readWorkspaceStateSync } from "./tools/workspace.js";
import {
  CODING_TOOLS,
  PROFILE_TOOL_SETS,
  WRITE_FOOTER_TOOLS,
  buildWriteFooter,
  checkGuardrails,
  extractArgPaths,
} from "./harness.js";
import { registerAntigravityTools } from "./tools/antigravity.js";
import { registerDesktopTools } from "./tools/desktop.js";
import { registerVoyagerTools } from "./tools/voyager.js";
import { registerTerminalTools } from "./tools/terminal.js";
import { registerCooperationTools } from "./tools/cooperation.js";
import { registerDoctorTools } from "./tools/doctor.js";
import { registerBrowserCheckTools } from "./tools/browser_check.js";
import { registerResearchBridgeTools } from "./tools/research_bridge.js";
import { registerPipelineTools } from "./tools/pipeline.js";
import { registerPrompts } from "./prompts.js";
import { guardToolResult } from "./response_guard.js";
import { TOOL_PROFILES, TOOL_PROFILE_OPTIONS, resolveToolProfile, writeToolProfileToEnvFile } from "./tool_profile.js";

/**
 * Resolve active tool exposure profile from MAC_MCP_TOOL_PROFILE.
 * Six scenario groups: "coding" (default, 21 tools), "desktop", "terminal",
 * "antigravity", "cooperation", "all" (70 tools). Legacy values map onto these
 * (see tool_profile.js); unset/invalid falls back to "coding".
 */
export function getToolProfile() {
  return resolveToolProfile(process.env.MAC_MCP_TOOL_PROFILE);
}

function extractReadOnlyHint(args) {
  for (let i = 1; i < args.length - 1; i += 1) {
    const candidate = args[i];
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      typeof candidate.readOnlyHint === "boolean"
    ) {
      return candidate.readOnlyHint;
    }
    // registerTool(name, { annotations: { readOnlyHint } }, cb) shape
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      typeof candidate.annotations?.readOnlyHint === "boolean"
    ) {
      return candidate.annotations.readOnlyHint;
    }
  }
  return false;
}

/**
 * Resolve MCP server display/protocol name from MAC_MCP_SERVER_NAME (or --name CLI flag).
 * Defaults to "mac-mcp-server".
 */
export function getMcpServerName() {
  return getEffectiveServerName();
}

export function createMacMcpServer(profileOverride, { onProfileChange } = {}) {
  const profile = profileOverride ? resolveToolProfile(profileOverride) : getToolProfile();
  const serverName = getMcpServerName();
  const server = new McpServer(
    {
      name: serverName,
      title: serverName,
      version: "1.3.0",
    },
    {
      instructions: [
        `Efficiency rules for ${serverName} (minimize round-trips & token burn):`,
        "1. Targeted reads only: for files >300 lines, call `file_outline` or `search_files` first, then `read_file` / `batch_read_files` with tight `start_line`/`end_line` ranges instead of dumping whole files.",
        "2. Batch edits & pipelines: bundle file edits into a SINGLE `edit_file({ edits: [...] })` or `apply_patch`, or chain search -> edit -> verify in one `run_pipeline` call. Every write auto-snapshots for 1-click rollback.",
        `3. Scenario tool groups (current: "${profile}"): call \`switch_tool_profile\` autonomously for this session when the task shifts -- "coding" (21 core coding/pipeline), "desktop" (15 macOS GUI/browser), "terminal" (13 terminal/background shell), "antigravity" (14 agy/worktree/handoff), "cooperation" (21 prompts/queue/research), "all" (70 everything). Stay in the narrowest group that fits.`,
        "4. Context & verification: decide autonomously when to call `get_repo_map`, `read_handoff`, `diagnose_changes`, or pass `verify_cmd` to write/shell tools; never ask the user to fill them manually.",
      ].join("\n"),
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
      },
    },
  );

  // All tools register once; the active tier toggles `enabled` on each
  // handle. The SDK omits disabled tools from tools/list and rejects calls
  // to them, and advertises tools.listChanged -- so a tier switch can take
  // effect mid-session on clients that honor the notification.
  let currentProfile = profile;
  const toolHandles = new Map();
  const toolHandlers = new Map();
  const applyToolProfile = (next) => {
    currentProfile = next;
    const allow = Object.hasOwn(PROFILE_TOOL_SETS, next) ? PROFILE_TOOL_SETS[next] : CODING_TOOLS;
    for (const [toolName, handle] of toolHandles) {
      if (handle) handle.enabled = !allow || allow.has(toolName);
    }
  };

  const origTool = server.tool.bind(server);
  const origRegisterTool = server.registerTool.bind(server);
  const wrapRegistration = (register) => (...args) => {
    const cb = args[args.length - 1];
    const name = typeof args[0] === "string" ? args[0] : "unknown";
    const isReadOnly = extractReadOnlyHint(args);
    if (typeof cb === "function") {
      const guarded = async (toolArgs, extra) => {
        // Deterministic guardrails apply to read and write tools alike and
        // reject outright (no PIN override); pause/PIN flow is unchanged.
        const guardrailReason = checkGuardrails(name, toolArgs, {
          workspaceDir: readWorkspaceStateSync().activeWorkspace || null,
        });
        if (guardrailReason) {
          return textResult(
            JSON.stringify(
              { ok: false, guardrail_blocked: true, tool: name, message: guardrailReason },
              null,
              2,
            ),
            true,
          );
        }
        if (!isReadOnly) {
          const ctrl = getControlState();
          if (ctrl.paused) {
            return textResult(
              JSON.stringify(
                {
                  ok: false,
                  control_paused: true,
                  tool: name,
                  reason: ctrl.reason || "Paused via local emergency pause switch",
                  message:
                    "Write and execution tools are currently paused locally. Read-only inspection tools remain available. Resume control from the local /audit panel to continue.",
                },
                null,
                2,
              ),
              true,
            );
          }
          const pinRes = await requestPinApproval({ tool: name, args: toolArgs });
          if (!pinRes.allowed) {
            return textResult(
              JSON.stringify(
                {
                  ok: false,
                  pin_approval_required: true,
                  tool: name,
                  reason: pinRes.reason || "pin_approval_denied",
                  message:
                    pinRes.message ||
                    "Write/execution tool requires local 6-digit PIN confirmation in Cooperation panel (http://127.0.0.1:3848/cooperation).",
                },
                null,
                2,
              ),
              true,
            );
          }
        }
        const result = guardToolResult(name, await cb(toolArgs, extra));
        if (
          WRITE_FOOTER_TOOLS.has(name) &&
          result &&
          !result.isError &&
          Array.isArray(result.content) &&
          result.content[0]?.type === "text"
        ) {
          const text = result.content[0].text || "";
          // Never append the footer to JSON payloads (apply_patch) — it would
          // break consumers that JSON.parse the response.
          if (/^\s*[{[]/.test(text)) return result;
          const verifyMatch = text.match(/verify:\s*(passed|failed)[^\n]*/i);
          const footer = buildWriteFooter({
            paths: extractArgPaths(toolArgs),
            verifyStatus: verifyMatch ? verifyMatch[0].replace(/^verify:\s*/i, "") : null,
          });
          result.content[0] = { ...result.content[0], text: `${text}\n${footer}` };
        }
        return result;
      };
      const wrapped = withAudit(name, guarded);
      args[args.length - 1] = wrapped;
      toolHandlers.set(name, wrapped);
    }
    const handle = register(...args);
    toolHandles.set(name, handle);
    return handle;
  };
  server.tool = wrapRegistration(origTool);
  server.registerTool = wrapRegistration(origRegisterTool);

  registerFileTools(server);
  registerShellTools(server);
  registerMacOSTools(server);
  registerWorkspaceTools(server);
  registerBrowserCheckTools(server);
  registerAntigravityTools(server);
  registerDesktopTools(server);
  registerVoyagerTools(server);
  registerTerminalTools(server);
  registerCooperationTools(server);
  registerResearchBridgeTools(server);
  registerDoctorTools(server);
  registerPipelineTools(server, {
    isToolEnabled: (toolName) => {
      const handle = toolHandles.get(toolName);
      return Boolean(handle && handle.enabled !== false && toolHandlers.has(toolName));
    },
    invokeTool: async (toolName, toolArgs, extra) => {
      const fn = toolHandlers.get(toolName);
      if (!fn) throw new Error(`Unknown tool: ${toolName}`);
      return fn(toolArgs, extra);
    },
  });

  // Meta tool, visible in every group: the model picks its own scenario group
  // autonomously instead of requiring manual user switching. readOnlyHint keeps
  // it out of the PIN/pause gate -- widening exposure is safe on its own
  // because every write/execution tool behind it stays PIN-gated, and the
  // switch itself is audit-logged via withAudit like any other tool.
  server.tool(
    "switch_tool_profile",
    [
      "Switch visible MCP tools by scenario group for the current session (do not ask user):",
      '- "coding" (21 tools, default): lean file/search/edit/shell/git/handoff/run_pipeline loop.',
      '- "desktop" (15 tools): macOS apps, clipboard, screenshot, AppleScript, browser check.',
      '- "terminal" (13 tools): iTerm2/Terminal/tmux/WezTerm/Kitty sessions + background shell jobs.',
      '- "antigravity" (14 tools): Antigravity Desktop/CLI tasks, worktrees, workspace & git handoff.',
      '- "cooperation" (21 tools): prompts, folders, conversations, task queue & reverse research bridge.',
      '- "all" (70 tools): everything across all scenarios (higher schema token cost).',
      "Defaults to session/process memory only (does not overwrite user .env unless persist=true).",
    ].join("\n"),
    {
      profile: z.enum(TOOL_PROFILES).describe("Target scenario group: coding | desktop | terminal | antigravity | cooperation | all"),
      persist: z.boolean().optional().default(false).describe("Persist to user .env for future sessions (default false: session-only)"),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ profile: requested, persist = false }) => {
      const previous = currentProfile;
      if (requested === previous && !persist) {
        return textResult(JSON.stringify({ ok: true, profile: requested, previous, changed: false, persisted: false, message: `Already in the "${requested}" tier.` }, null, 2));
      }
      let persisted = false;
      if (persist) {
        try {
          writeToolProfileToEnvFile(requested);
          process.env.MAC_MCP_TOOL_PROFILE = requested;
          persisted = true;
        } catch {
          persisted = false;
        }
      }
      applyToolProfile(requested);
      if (typeof onProfileChange === "function") {
        try {
          onProfileChange(requested);
        } catch { /* ignore callback failure */ }
      }
      let notified = false;
      try {
        server.sendToolListChanged();
        notified = true;
      } catch { /* not connected / stateless transport: re-list still works */ }
      return textResult(JSON.stringify({
        ok: true,
        profile: requested,
        previous,
        changed: requested !== previous,
        persisted,
        list_changed_notified: notified,
        message: persisted
          ? `Switched to "${requested}" tier and saved to .env.`
          : `Switched to "${requested}" tier in memory for this server session (does not overwrite .env).`,
      }, null, 2));
    },
  );

  applyToolProfile(currentProfile);

  registerPrompts(server);

  return server;
}

const TOOL_CATEGORY_RULES = [
  {
    id: "file_read",
    label: "读文件与检索",
    tools: ["read_file", "batch_read_files", "list_directory", "search_files", "project_tree", "file_outline", "get_repo_map", "list_file_snapshots"],
  },
  {
    id: "file_write",
    label: "写文件与补丁",
    tools: ["write_file", "edit_file", "apply_patch", "rollback_file"],
  },
  {
    id: "shell",
    label: "Shell 与后台任务",
    tools: ["run_shell", "run_background_shell", "read_shell_job", "list_shell_jobs", "stop_shell_job"],
  },
  {
    id: "terminal",
    label: "终端会话控制",
    tools: ["list_terminal_sessions", "open_terminal_session", "send_terminal_command", "send_terminal_key", "read_terminal_output", "close_terminal_session"],
  },
  {
    id: "macos",
    label: "macOS 系统与剪贴板",
    tools: ["get_clipboard", "set_clipboard", "open_app_or_path", "run_applescript", "take_screenshot", "send_notification", "list_running_apps", "get_system_info"],
  },
  {
    id: "workspace",
    label: "工作区与 Git 交接",
    tools: ["get_active_workspace", "set_active_workspace", "read_handoff", "write_handoff", "get_git_review_summary"],
  },
  {
    id: "antigravity",
    label: "Antigravity 协同编排",
    tools: ["start_desktop_task", "get_desktop_task_status", "start_antigravity_task", "get_antigravity_task_status", "list_antigravity_tasks", "cancel_antigravity_task", "manage_antigravity_worktree"],
  },
  {
    id: "research_web",
    label: "反向调研与网页检视",
    tools: ["start_gemini_research", "get_gemini_research_status", "list_gemini_research_jobs", "inspect_web_page"],
  },
  {
    id: "cooperation",
    label: "提示词、会话与队列",
    tools: [
      "prompt_upsert", "prompt_list", "prompt_delete",
      "folder_upsert", "folder_list", "folder_delete",
      "conv_organize", "conv_list", "conv_delete", "conv_export", "conv_open",
      "cooperation_sync", "companion_sync",
      "queue_list", "queue_add", "queue_next", "queue_complete",
    ],
  },
  {
    id: "diagnostics",
    label: "诊断、批处理与扩展",
    tools: ["run_pipeline", "mac_mcp_doctor", "diagnose_changes", "switch_tool_profile", "voyager_probe", "voyager_probe_report"],
  },
];

const toolCatalogCache = new Map();

/**
 * Return categorized list of all registered MCP tools for the current profile.
 */
export function getMcpToolCatalog(requestedProfile) {
  const profile = requestedProfile ? resolveToolProfile(requestedProfile) : getToolProfile();
  if (toolCatalogCache.has(profile)) {
    return toolCatalogCache.get(profile);
  }
  const server = createMacMcpServer(profile);
  const reg = server?._registeredTools || {};
  const toolMetaByName = new Map();
  for (const [name, info] of Object.entries(reg)) {
    if (info && info.enabled === false) continue;
    toolMetaByName.set(name, {
      name,
      read_only: Boolean(info?.annotations?.readOnlyHint),
      description: String(info?.description || "").trim(),
    });
  }

  const assigned = new Set();
  const categories = [];
  for (const rule of TOOL_CATEGORY_RULES) {
    const matched = [];
    for (const toolName of rule.tools) {
      const meta = toolMetaByName.get(toolName);
      if (meta) {
        matched.push(meta);
        assigned.add(toolName);
      }
    }
    if (matched.length) {
      categories.push({
        id: rule.id,
        label: rule.label,
        count: matched.length,
        tools: matched,
      });
    }
  }

  const others = [];
  for (const [name, meta] of toolMetaByName.entries()) {
    if (!assigned.has(name)) others.push(meta);
  }
  if (others.length) {
    categories.push({
      id: "other",
      label: "其他工具",
      count: others.length,
      tools: others,
    });
  }

  const total = toolMetaByName.size;
  let readOnlyCount = 0;
  for (const meta of toolMetaByName.values()) {
    if (meta.read_only) readOnlyCount += 1;
  }

  const catalog = {
    profile,
    total,
    read_only_count: readOnlyCount,
    write_count: total - readOnlyCount,
    categories,
    profiles: TOOL_PROFILE_OPTIONS,
  };
  toolCatalogCache.set(profile, catalog);
  return catalog;
}
