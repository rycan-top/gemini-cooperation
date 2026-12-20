import { homeDir } from "../platform.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { textResult } from "../utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const VOYAGER_PROBE_URI = "ui://voyager/probe.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";
const DEFAULT_HTML_PATH = path.resolve(__dirname, "..", "apps", "voyager-probe.html");
const REPORT_DIR = path.join(homeDir(), ".gemini", "mac-mcp-run", "voyager-probe");

function resolveBundledFallbackHtml() {
  try {
    const serverRoot = path.resolve(__dirname, "..", "..");
    const realMods = fsSync.realpathSync(path.join(serverRoot, "node_modules"));
    const bundled = path.join(path.dirname(realMods), "src", "apps", "voyager-probe.html");
    if (fsSync.existsSync(bundled)) return bundled;
  } catch {
    // ignore
  }
  return DEFAULT_HTML_PATH;
}

async function loadProbeHtml() {
  const htmlPath = process.env.MAC_MCP_VOYAGER_PROBE_HTML
    || (fsSync.existsSync(DEFAULT_HTML_PATH) ? DEFAULT_HTML_PATH : resolveBundledFallbackHtml());
  return fs.readFile(htmlPath, "utf8");
}

export function registerVoyagerTools(server, { reportDir = REPORT_DIR } = {}) {
  server.registerResource(
    "voyager_probe_app",
    VOYAGER_PROBE_URI,
    {
      title: "Voyager Probe",
      description: "Minimal MCP Apps panel that verifies whether the host can render interactive UI.",
      mimeType: MCP_APP_MIME,
      _meta: { ui: { prefersBorder: true } },
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: MCP_APP_MIME,
          text: await loadProbeHtml(),
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  server.registerTool(
    "voyager_probe",
    {
      title: "Voyager Probe（MCP Apps 交互面板验证）",
      description:
        "Open the Voyager Probe interactive panel inside the conversation. Use when the user asks to open Voyager, test MCP Apps, or verify whether custom app UI can render. Read-only; changes nothing on the Mac.",
      inputSchema: {
        note: z.string().optional().describe("Optional note shown in the panel log"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: {
        ui: { resourceUri: VOYAGER_PROBE_URI },
        "ui/resourceUri": VOYAGER_PROBE_URI,
      },
    },
    async ({ note } = {}) => {
      const payload = {
        probe: "voyager",
        version: "0.1.0",
        note: note || null,
        opened_at: new Date().toISOString(),
      };
      return {
        content: [
          {
            type: "text",
            text:
              "已请求打开 Voyager Probe 交互面板。如果对话中出现了面板，说明 Gemini.app 支持 MCP Apps；如果只看到这段文字，说明当前宿主只支持纯文本工具结果。",
          },
        ],
        structuredContent: payload,
      };
    },
  );

  server.registerTool(
    "voyager_probe_report",
    {
      title: "Voyager Probe report (app-only)",
      description:
        "App-only diagnostic sink: the Voyager Probe panel calls this to save host capability info locally. Not intended for the model.",
      inputSchema: {
        report_json: z.string().max(20_000).describe("JSON diagnostics produced by the panel"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    async ({ report_json }) => {
      let parsed;
      try {
        parsed = JSON.parse(report_json);
      } catch {
        parsed = { raw: report_json };
      }
      const record = { received_at: new Date().toISOString(), report: parsed };
      try {
        await fs.mkdir(reportDir, { recursive: true });
        await fs.writeFile(path.join(reportDir, "last-report.json"), JSON.stringify(record, null, 2), "utf8");
        await fs.appendFile(path.join(reportDir, "reports.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
        return textResult(`Voyager Probe 诊断已保存（${record.received_at}）`);
      } catch (err) {
        return textResult(`保存诊断失败：${err.message}`, true);
      }
    },
  );
}
