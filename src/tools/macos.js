import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  homeDir,
  openExternal,
  readClipboard,
  resolveOsascript,
  sendNotification,
  unsupportedResult,
  writeClipboard,
} from "../platform.js";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";

const execFileAsync = promisify(execFile);

function runWithStdin(command, args, stdinText, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Command timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(stderr.trim() || `Exited with code ${code}`));
        }
      }
    });

    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const ACTION_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const SCRIPT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

function unsupportedToolResult(feature, hint = "") {
  return textResult(JSON.stringify(unsupportedResult(feature, process.platform, hint), null, 2));
}

export function registerMacOSTools(server) {
  server.tool(
    "get_clipboard",
    "Read the current plain-text contents of the system clipboard (pbpaste on macOS, PowerShell Get-Clipboard on Windows).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        const text = await readClipboard();
        return textResult(truncateText(text));
      } catch (err) {
        return textResult(`Error reading clipboard: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "set_clipboard",
    "Write text to the system clipboard (pbcopy on macOS, PowerShell Set-Clipboard on Windows).",
    {
      text: z.string().describe("Text to copy into the system clipboard"),
    },
    ACTION_ANNOTATIONS,
    async ({ text }) => {
      try {
        await writeClipboard(text);
        return textResult(`Copied ${Buffer.byteLength(text, "utf8")} bytes to clipboard.`);
      } catch (err) {
        return textResult(`Error setting clipboard: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "open_app_or_path",
    "Open an application (macOS only), file, folder, or URL using the OS default handler (`open` on macOS, `start` on Windows, `xdg-open` on Linux).",
    {
      app: z.string().optional().describe("Application name (e.g. 'Visual Studio Code', 'Safari', 'Notes')"),
      target: z.string().optional().describe("File path, folder path, or URL to open"),
      reveal_in_finder: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, reveal target in Finder (`open -R`)"),
    },
    ACTION_ANNOTATIONS,
    async ({ app, target, reveal_in_finder }) => {
      try {
        if (!app && !target) {
          return textResult("Provide at least one of app or target.", true);
        }

        if (app && !target) {
          if (process.platform !== "darwin") {
            return unsupportedToolResult("open-app-by-name", "Windows/Linux 请传 target（文件/文件夹/URL 路径）。");
          }
          await execFileAsync("/usr/bin/open", ["-a", app], { timeout: 15_000 });
          return textResult(`Executed: open -a ${app}`);
        }
        const isUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(target);
        const value = isUrl ? target : resolvePath(target);
        if (!isUrl) assertPathAllowed(value);
        await openExternal(value, { reveal: Boolean(reveal_in_finder), timeout: 15_000 });
        return textResult(`Opened: ${value}${reveal_in_finder ? " (revealed in file manager)" : ""}`);
      } catch (err) {
        return textResult(`Error opening target: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "run_applescript",
    "Run an AppleScript or JavaScript for Automation (JXA) script via macOS `osascript` to control apps and system features.",
    {
      script: z.string().min(1).describe("AppleScript or JXA source code"),
      language: z
        .enum(["applescript", "javascript"])
        .optional()
        .default("applescript")
        .describe("Script language: 'applescript' (default) or 'javascript' (JXA)"),
      timeout_ms: z.number().int().min(1000).max(120_000).optional().default(20_000),
    },
    SCRIPT_ANNOTATIONS,
    async ({ script, language, timeout_ms }) => {
      try {
        const args = language === "javascript" ? ["-l", "JavaScript", "-"] : ["-"];
        const osaBin = resolveOsascript();
        if (!osaBin) return unsupportedToolResult("applescript");
        const { stdout, stderr } = await runWithStdin(osaBin, args, script, timeout_ms);
        const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
        return textResult(truncateText(output || "(script completed with no output)"));
      } catch (err) {
        return textResult(`AppleScript error: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "take_screenshot",
    "Take a screenshot on this Mac using `screencapture` (requires macOS Screen Recording permission). Saves a PNG file and can return it directly as an image.",
    {
      output_path: z
        .string()
        .optional()
        .describe("Optional PNG output path (defaults to /tmp/mac-mcp-screenshot-<timestamp>.png)"),
      main_display_only: z
        .boolean()
        .optional()
        .default(true)
        .describe("Capture only the main display (-m)"),
      region: z
        .string()
        .optional()
        .describe("Optional capture rectangle as 'x,y,width,height' (e.g. '0,0,1280,800')"),
      return_image: z
        .boolean()
        .optional()
        .default(true)
        .describe("Return the screenshot inline as a base64 PNG image block"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ output_path, main_display_only, region, return_image }) => {
      if (process.platform !== "darwin") {
        return unsupportedToolResult("screenshot", "Windows 请使用系统截图工具（Win+Shift+S）后把图片路径发给协作面板。");
      }
      try {
        const outFile = output_path
          ? resolvePath(output_path)
          : path.join(os.tmpdir(), `mac-mcp-screenshot-${Date.now()}.png`);
        if (output_path) {
          assertPathAllowed(outFile);
          await fs.mkdir(path.dirname(outFile), { recursive: true });
        }

        const args = ["-x", "-t", "png"];
        if (region) {
          if (!/^\d+,\d+,\d+,\d+$/.test(region.trim())) {
            return textResult("Invalid region format. Expected 'x,y,width,height'.", true);
          }
          args.push("-R", region.trim());
        } else if (main_display_only) {
          args.push("-m");
        }
        args.push(outFile);

        await execFileAsync("/usr/sbin/screencapture", args, { timeout: 15_000 });
        const buf = await fs.readFile(outFile);
        const content = [
          {
            type: "text",
            text: `Screenshot saved to ${outFile} (${buf.length} bytes).`,
          },
        ];

        if (return_image) {
          content.push({
            type: "image",
            data: buf.toString("base64"),
            mimeType: "image/png",
          });
        }
        return { content };
      } catch (err) {
        return textResult(
          `Error taking screenshot: ${err.message}. Make sure Screen Recording permission is granted in macOS System Settings > Privacy & Security > Screen & System Audio Recording.`,
          true,
        );
      }
    },
  );

  server.tool(
    "send_notification",
    "Display a desktop notification (macOS notification / Windows toast / Linux notify-send).",
    {
      title: z.string().min(1).describe("Notification title"),
      message: z.string().min(1).describe("Notification body text"),
      subtitle: z.string().optional().describe("Optional subtitle"),
      sound: z.string().optional().describe("Optional macOS sound name (e.g. 'Glass', 'Ping', 'Pop')"),
    },
    ACTION_ANNOTATIONS,
    async ({ title, message, subtitle, sound }) => {
      const body = subtitle ? `${subtitle}\n${message}` : message;
      const result = await sendNotification(title, body, { sound: sound || "Glass" });
      if (result.ok) return textResult(`Notification sent: "${title}" - "${message}"`);
      if (result.unsupported) return unsupportedToolResult("notification");
      return textResult(`Error sending notification: ${result.error || "unknown error"}`, true);
    },
  );

  server.tool(
    "list_running_apps",
    "List currently running foreground/GUI applications on this Mac.",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        const script = `
          ObjC.import('AppKit');
          const ws = $.NSWorkspace.sharedWorkspace;
          const apps = ObjC.unwrap(ws.runningApplications);
          const out = [];
          for (const app of apps) {
            if (Number(app.activationPolicy) === 0) {
              const name = ObjC.unwrap(app.localizedName) || 'Unknown';
              const bundle = ObjC.unwrap(app.bundleIdentifier) || '';
              const active = Boolean(app.active) ? ' [active]' : '';
              out.push(name + (bundle ? ' (' + bundle + ')' : '') + active);
            }
          }
          out.sort().join('\\n');
        `;
        const osaBin = resolveOsascript();
        if (!osaBin) return unsupportedToolResult("list-running-apps");
        const { stdout } = await runWithStdin(osaBin, ["-l", "JavaScript", "-"], script, 10_000);
        return textResult(stdout.trim() || "No foreground apps detected.");
      } catch (err) {
        return textResult(`Error listing running apps: ${err.message}`, true);
      }
    },
  );

  server.tool(
    "get_system_info",
    "Get basic system information (OS version, hostname, CPU, RAM, disk space).",
    {},
    READ_ONLY_ANNOTATIONS,
    async () => {
      try {
        const [swVers, dfOut] = await Promise.all([
          process.platform === "darwin"
            ? execFileAsync("/usr/bin/sw_vers", []).then((r) => r.stdout.trim()).catch(() => "unknown")
            : Promise.resolve(`${os.type()} ${os.release()}`),
          process.platform === "win32"
            ? Promise.resolve("unknown (use PowerShell Get-PSDrive for disk space)")
            : execFileAsync("/bin/df", ["-h", "/"]).then((r) => r.stdout.trim()).catch(() => "unknown"),
        ]);

        const totalGb = (os.totalmem() / 1024 ** 3).toFixed(1);
        const freeGb = (os.freemem() / 1024 ** 3).toFixed(1);
        const info = [
          `Hostname: ${os.hostname()}`,
          `User: ${os.userInfo().username} (${homeDir()})`,
          `Arch: ${os.arch()} | CPUs: ${os.cpus().length}`,
          `Memory: ${freeGb} GB free / ${totalGb} GB total`,
          `Uptime: ${(os.uptime() / 3600).toFixed(1)} hours`,
          ``,
          `--- OS Version (${process.platform}) ---`,
          swVers,
          ``,
          `--- Root Disk ---`,
          dfOut,
        ].join("\n");

        return textResult(info);
      } catch (err) {
        return textResult(`Error getting system info: ${err.message}`, true);
      }
    },
  );
}
