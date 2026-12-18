import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { textResult } from "../utils.js";
import { getAuditLogPath, getTransportTracePath, isTransportTraceEnabled } from "../audit.js";
import { getControlState } from "../control.js";
import { getSnapshotDir } from "../snapshot.js";
import { isDesktopCdpEnabled } from "./desktop.js";
import { getShellAllowlist, isSafeModeEnabled, resolveShell } from "./shell.js";
import { homeDir, platformCapabilities, shellCommand, splitPathList } from "../platform.js";

const execFileAsync = promisify(execFile);

async function checkBinary(name) {
  try {
    const probe = process.platform === "win32"
      ? `(Get-Command ${name} -ErrorAction SilentlyContinue).Source`
      : `command -v ${name}`;
    const shellCmd = shellCommand(probe);
    const { stdout } = await execFileAsync(shellCmd.file, shellCmd.args, {
      timeout: 5000,
    });
    const binPath = stdout.trim();
    return binPath ? { available: true, path: binPath } : { available: false, path: null };
  } catch {
    return { available: false, path: null };
  }
}

function inspectFileMode(filePath) {
  try {
    const st = fs.statSync(filePath);
    const modeOctal = (st.mode & 0o777).toString(8).padStart(3, "0");
    const groupOrWorldReadable = (st.mode & 0o077) !== 0;
    return {
      exists: true,
      path: filePath,
      mode: modeOctal,
      overlyPermissive: groupOrWorldReadable,
    };
  } catch {
    return {
      exists: false,
      path: filePath,
      mode: null,
      overlyPermissive: false,
    };
  }
}

async function probePublicTunnelHealth(home) {
  const urlFile = path.join(home, ".gemini", "mac-mcp-run", "public-url.txt");
  if (!fs.existsSync(urlFile)) {
    return { configuredUrl: null, healthUrl: null, reachable: false, status: null, error: "public-url.txt not found" };
  }

  let configuredUrl = "";
  try {
    configuredUrl = fs.readFileSync(urlFile, "utf8").trim();
  } catch (err) {
    return { configuredUrl: null, healthUrl: null, reachable: false, status: null, error: err.message };
  }

  if (!configuredUrl) {
    return { configuredUrl: null, healthUrl: null, reachable: false, status: null, error: "public-url.txt is empty" };
  }

  let healthUrl = null;
  try {
    const u = new URL(configuredUrl);
    u.pathname = u.pathname.replace(/\/mcp\/?$/, "") + "/health";
    healthUrl = u.toString();
  } catch (err) {
    return { configuredUrl, healthUrl: null, reachable: false, status: null, error: `Invalid URL: ${err.message}` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await fetch(healthUrl, { method: "GET", signal: controller.signal });
    return {
      configuredUrl,
      healthUrl,
      reachable: resp.ok,
      status: resp.status,
      error: resp.ok ? null : `HTTP ${resp.status}`,
    };
  } catch (err) {
    return {
      configuredUrl,
      healthUrl,
      reachable: false,
      status: null,
      error: err?.name === "AbortError" ? "Timed out after 4s" : err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run a full health check report (shared by the MCP tool and CLI `--doctor`).
 */
export async function runDoctorCheck({ probeTunnel = true } = {}) {
  const home = homeDir();
  const [ngrok, cloudflared, tailscale, git, tunnelHealth] = await Promise.all([
    checkBinary("ngrok"),
    checkBinary("cloudflared"),
    checkBinary("tailscale"),
    checkBinary("git"),
    probeTunnel ? probePublicTunnelHealth(home) : Promise.resolve(null),
  ]);

  const secretsFile = inspectFileMode(
    process.env.MAC_MCP_SECRETS_PATH || path.join(home, ".gemini", "mac-mcp-secrets.json"),
  );
  const oauthStateFile = inspectFileMode(
    process.env.MAC_MCP_OAUTH_STATE_PATH || path.join(home, ".gemini", "mac-mcp-oauth-state.json"),
  );

  const allowedDirsRaw = process.env.MAC_MCP_ALLOWED_DIRS?.trim() || "";
  const allowedDirs = allowedDirsRaw ? splitPathList(allowedDirsRaw) : [];

  const shellAllowlist = getShellAllowlist();
  const safeMode = isSafeModeEnabled();
  const controlState = getControlState();
  const rawProfile = (process.env.MAC_MCP_TOOL_PROFILE || "full").trim().toLowerCase();
  const toolProfile = ["full", "dev", "minimal", "cooperation"].includes(rawProfile) ? rawProfile : "full";
  const traceEnabled = isTransportTraceEnabled();

  const report = {
    ok: true,
    platform: `${process.platform} (${process.arch})`,
    capabilities: platformCapabilities(),
    shell: resolveShell(),
    nodeVersion: process.version,
    toolProfile,
    sandbox: {
      allowedDirsConfigured: allowedDirs.length > 0,
      allowedDirs: allowedDirs.length > 0 ? allowedDirs : ["*"],
      safeMode,
      shellAllowlist: shellAllowlist.length > 0 ? shellAllowlist : null,
      controlPaused: controlState.paused,
    },
    tunnels: {
      ngrok,
      cloudflared,
      tailscale,
      ngrokDomainConfigured: Boolean(process.env.MAC_MCP_NGROK_DOMAIN?.trim()),
      ...(tunnelHealth ? { publicHealth: tunnelHealth } : {}),
    },
    tooling: {
      git,
    },
    security: {
      secretsFile,
      oauthStateFile,
      auditLogPath: getAuditLogPath(),
      snapshotDir: getSnapshotDir(),
      desktopCdpEnabled: isDesktopCdpEnabled(),
      transportTraceEnabled: traceEnabled,
      transportTracePath: traceEnabled ? getTransportTracePath() : null,
    },
    recommendations: [],
  };

  if (allowedDirs.length === 0) {
    report.recommendations.push(
      process.platform === "win32"
        ? "Set MAC_MCP_ALLOWED_DIRS (e.g. C:\\Projects;C:\\Developer, semicolon-separated) if exposing over HTTP/tunnel."
        : "Set MAC_MCP_ALLOWED_DIRS (e.g. ~/Projects:~/Developer) if exposing over HTTP/tunnel.",
    );
  }
  if (secretsFile.exists && secretsFile.overlyPermissive) {
    report.recommendations.push(
      `Tighten permissions on ${secretsFile.path} to 0600 (currently ${secretsFile.mode}).`,
    );
  }
  if (oauthStateFile.exists && oauthStateFile.overlyPermissive) {
    report.recommendations.push(
      `Tighten permissions on ${oauthStateFile.path} to 0600 (currently ${oauthStateFile.mode}).`,
    );
  }
  if (tunnelHealth?.configuredUrl && !tunnelHealth.reachable) {
    report.recommendations.push(
      `Public tunnel ${tunnelHealth.healthUrl || tunnelHealth.configuredUrl} is not reachable (${tunnelHealth.error}). Restart tunnel if remote access is needed.`,
    );
  }

  return report;
}

export function registerDoctorTools(server) {
  server.tool(
    "mac_mcp_doctor",
    "Run a one-click environment, tunnel, OAuth state permission, shell policy, and audit/snapshot configuration health check.",
    {},
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async () => {
      const report = await runDoctorCheck({ probeTunnel: true });
      return textResult(JSON.stringify(report, null, 2));
    },
  );
}
