import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveGit, runOsascript } from "../../platform.js";

export const execFileAsync = promisify(execFile);

export function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

export function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

export async function runGit(cwd, args, timeout = 12_000) {
  const { stdout, stderr } = await execFileAsync(resolveGit(), ["-C", cwd, ...args], {
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout || ""), stderr: String(stderr || "") };
}

export function sendMacNotification(title, message, sound = "Glass") {
  if (process.platform !== "darwin") return;
  const script = [
    "on run argv",
    "  display notification (item 1 of argv) with title (item 2 of argv) sound name (item 3 of argv)",
    "end run",
  ].join("\n");
  runOsascript(["-e", script, String(message || ""), String(title || "Gemini 协作"), sound], { timeout: 5000 }).catch(() => {
    // best effort
  });
}

/**
 * Summarize/truncate HANDOFF.md to stay under maxChars (default 3000),
 * preserving Goal / Completed / In Progress / Next Steps sections when long.
 */
export function summarizeHandoffMarkdown(raw, maxChars = 3000) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (text.length <= maxChars) return text;

  const wantedHeadings = [/^##\s*(Goal|目标)/i, /^##\s*(Completed|已完成)/i, /^##\s*(In Progress|进行中)/i, /^##\s*(Next Steps|下一步)/i];
  const lines = text.split("\n");
  const picked = [];
  let keep = false;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      keep = wantedHeadings.some((re) => re.test(line));
      if (keep) picked.push(line);
      continue;
    }
    if (keep) picked.push(line);
  }
  const compact = picked.join("\n").trim();
  const base = compact || text;
  if (base.length <= maxChars) return base;
  return `${base.slice(0, maxChars - 32).trimEnd()}\n\n…(已自动截断，完整内容见 HANDOFF.md)`;
}

export async function readFileIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, "utf8");
  } catch {
    return "";
  }
}

export function expandTilde(input) {
  const s = String(input || "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  if (s.startsWith("~/")) return path.join(os.homedir(), s.slice(2));
  return s;
}
