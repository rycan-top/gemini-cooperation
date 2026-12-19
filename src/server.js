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
  DESKTOP_TOOLS,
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
import { registerPrompts } from "./prompts.js";
import { resolveToolProfile, writeToolProfileToEnvFile } from "./tool_profile.js";

/**
 * Resolve active tool exposure profile from MAC_MCP_TOOL_PROFILE.
 * Three tiers: "coding" (default), "desktop", "all". Legacy five-tier
 * values map onto these (see tool_profile.js); unset/invalid falls back
 * to "coding" (never silently widens to "all").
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

export function createMacMcpServer() {
  const profile = getToolProfile();
  const serverName = getMcpServerName();
  const server = new McpServer(
    {
      name: serverName,
      version: "1.3.0",
    },
    {
      instructions: [
        `Tool batching best practices for ${serverName}:`,
        "1. Prefer `project_tree`, `ripgrep_search`, and `batch_read_files` over many sequential single-file reads.",
        "2. When making multiple edits across one or several files, ALWAYS bundle all changes into a SINGLE `edit_file({ edits: [...] })` call or a single `apply_patch` call instead of calling `edit_file` repeatedly.",
        "3. Every `edit_file`, `write_file`, and `apply_patch` automatically snapshots touched files for 1-click rollback in the Cooperation Changes tab.",
        `4. Tool tiers: you are currently in the "${profile}" tier. Call \`switch_tool_profile\` yourself when the task type changes -- "coding" for writing code, "desktop" for operating computer software (apps/clipboard/terminal/screenshot), "all" when you need both. Do not ask the user to switch manually.`,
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
  const applyToolProfile = (next) => {
    currentProfile = next;
    const allow = next === "all" ? null : next === "desktop" ? DESKTOP_TOOLS : CODING_TOOLS;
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
        const result = await cb(toolArgs, extra);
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
      args[args.length - 1] = withAudit(name, guarded);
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

  // Meta tool, visible in every tier: the model picks its own tier by task
  // type instead of the user toggling the HUD dropdown. readOnlyHint keeps
  // it out of the PIN/pause gate -- widening exposure is safe on its own
  // because every write/execution tool behind it stays PIN-gated, and the
  // switch itself is audit-logged via withAudit like any other tool.
  server.tool(
    "switch_tool_profile",
    [
      "Switch which MCP tools are visible to you, by task type. Call this yourself whenever the task type changes; do not ask the user to switch manually.",
      '- "coding" (32 tools, default): writing/reading code, shell, git review, research.',
      '- "desktop" (21 tools): operating computer software -- apps, clipboard, screenshot, AppleScript, terminal sessions, browser page check. No coding tools.',
      '- "all" (69 tools): both coding and desktop tools, when a task genuinely needs both.',
      "Prefer the leanest tier that covers the task (fewer tools = less context, sharper tool choice). After switching, a tools/list_changed notification is sent; if the new tools still do not appear in this session, tell the user the switch is saved and takes effect in a new session / after reconnecting MCP.",
    ].join("\n"),
    {
      profile: z.enum(["coding", "desktop", "all"]).describe("Target tier: coding = write code, desktop = operate computer software, all = everything"),
    },
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async ({ profile: requested }) => {
      const previous = currentProfile;
      if (requested === previous) {
        return textResult(JSON.stringify({ ok: true, profile: requested, previous, changed: false, message: `Already in the "${requested}" tier.` }, null, 2));
      }
      // Persist (HUD dropdown reflects this) + apply to this process so the
      // next per-request HTTP server and any tools/list re-request agree.
      let persisted = true;
      try {
        writeToolProfileToEnvFile(requested);
      } catch {
        persisted = false;
      }
      process.env.MAC_MCP_TOOL_PROFILE = requested;
      applyToolProfile(requested);
      let notified = false;
      try {
        server.sendToolListChanged();
        notified = true;
      } catch { /* not connected / stateless transport: re-list still works */ }
      return textResult(JSON.stringify({
        ok: true,
        profile: requested,
        previous,
        changed: true,
        persisted,
        list_changed_notified: notified,
        message: `Switched to the "${requested}" tier. If the new tools are not visible yet in this session, they will appear after the client refreshes the tool list (new session / reconnect MCP); the switch is saved either way.`,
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
    label: "诊断与扩展面板",
    tools: ["mac_mcp_doctor", "diagnose_changes", "switch_tool_profile", "voyager_probe", "voyager_probe_report"],
  },
];

const toolCatalogCache = new Map();

/**
 * Return categorized list of all registered MCP tools for the current profile.
 */
export function getMcpToolCatalog() {
  const profile = getToolProfile();
  if (toolCatalogCache.has(profile)) {
    return toolCatalogCache.get(profile);
  }
  const server = createMacMcpServer();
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
  };
  toolCatalogCache.set(profile, catalog);
  return catalog;
}
