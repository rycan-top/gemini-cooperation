import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { textResult, withAudit } from "./utils.js";
import { getControlState } from "./control.js";
import { requestPinApproval } from "./pin_gate.js";
import { registerFileTools } from "./tools/files.js";
import { registerShellTools } from "./tools/shell.js";
import { registerMacOSTools } from "./tools/macos.js";
import { registerWorkspaceTools } from "./tools/workspace.js";
import { registerAntigravityTools } from "./tools/antigravity.js";
import { registerDesktopTools } from "./tools/desktop.js";
import { registerVoyagerTools } from "./tools/voyager.js";
import { registerTerminalTools } from "./tools/terminal.js";
import { registerCooperationTools } from "./tools/cooperation.js";
import { registerDoctorTools } from "./tools/doctor.js";
import { registerBrowserCheckTools } from "./tools/browser_check.js";
import { registerResearchBridgeTools } from "./tools/research_bridge.js";
import { registerPrompts } from "./prompts.js";

const VALID_PROFILES = new Set(["full", "dev", "dev-coding", "minimal", "cooperation"]);

/**
 * Resolve active tool exposure profile from MAC_MCP_TOOL_PROFILE.
 * Supported values: "full" (default), "dev", "dev-coding", "minimal", "cooperation".
 */
export function getToolProfile() {
  const raw = (process.env.MAC_MCP_TOOL_PROFILE || "full").trim().toLowerCase();
  return VALID_PROFILES.has(raw) ? raw : "full";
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
  }
  return false;
}

/**
 * Resolve MCP server display/protocol name from MAC_MCP_SERVER_NAME (or --name CLI flag).
 * Defaults to "mac-mcp-server".
 */
export function getMcpServerName() {
  const raw = (process.env.MAC_MCP_SERVER_NAME || "").trim();
  return raw ? raw.slice(0, 80) : "mac-mcp-server";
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
      ].join("\n"),
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
      },
    },
  );

  const origTool = server.tool.bind(server);
  server.tool = (...args) => {
    const cb = args[args.length - 1];
    const name = typeof args[0] === "string" ? args[0] : "unknown";
    const isReadOnly = extractReadOnlyHint(args);
    if (typeof cb === "function") {
      const guarded = async (toolArgs, extra) => {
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
        return cb(toolArgs, extra);
      };
      args[args.length - 1] = withAudit(name, guarded);
    }
    return origTool(...args);
  };

  if (profile === "cooperation") {
    registerCooperationTools(server);
    registerDoctorTools(server);
  } else if (profile === "minimal") {
    registerFileTools(server);
    registerShellTools(server);
    registerWorkspaceTools(server);
    registerResearchBridgeTools(server);
    registerDoctorTools(server);
  } else if (profile === "dev-coding") {
    registerFileTools(server);
    registerShellTools(server);
    registerWorkspaceTools(server);
    registerBrowserCheckTools(server);
    registerAntigravityTools(server);
    registerDesktopTools(server);
    registerResearchBridgeTools(server);
    registerDoctorTools(server);
  } else if (profile === "dev") {
    registerFileTools(server);
    registerShellTools(server);
    registerWorkspaceTools(server);
    registerBrowserCheckTools(server);
    registerAntigravityTools(server);
    registerDesktopTools(server);
    registerTerminalTools(server);
    registerResearchBridgeTools(server);
    registerDoctorTools(server);
  } else {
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
  }

  registerPrompts(server);

  return server;
}
