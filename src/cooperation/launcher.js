import { execFile } from "node:child_process";
import fs from "node:fs";

export const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

export function validateConversationId(convId) {
  const clean = String(convId || "").trim();
  if (!CONV_ID_RE.test(clean)) {
    throw new Error("Invalid gemini_conv_id format (allowed: 4-128 chars of a-z, A-Z, 0-9, _, -)");
  }
  return clean;
}

export function buildConversationUrls(convId) {
  const clean = validateConversationId(convId);
  const encoded = encodeURIComponent(clean);
  return {
    nativeUrl: `googlegemini://conversation/${encoded}`,
    webUrl: `https://gemini.google.com/app/${encoded}`,
    shortcutUrl: `shortcuts://run-shortcut?${new URLSearchParams({
      name: "OpenGeminiConv",
      input: "text",
      text: clean,
    }).toString()}`,
  };
}

export function openGeminiConversation(convId, mode = "native", shortcutName = "OpenGeminiConv") {
  const clean = validateConversationId(convId);
  const urls = buildConversationUrls(clean);

  if (mode === "shortcut") {
    const cleanShortcut = String(shortcutName || "OpenGeminiConv").trim();
    if (!cleanShortcut || cleanShortcut.length > 80) {
      throw new Error("Invalid shortcut name");
    }
    return new Promise((resolve, reject) => {
      const child = execFile(
        "/usr/bin/shortcuts",
        ["run", cleanShortcut],
        { timeout: 10000 },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(stderr?.trim() || err.message));
            return;
          }
          resolve({ ok: true, mode: "shortcut", target: cleanShortcut, conv_id: clean, stdout: stdout?.trim() || "" });
        },
      );
      child.stdin?.end(clean);
    });
  }

  const targetUrl = mode === "web" ? urls.webUrl : urls.nativeUrl;
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", [targetUrl], { timeout: 10000 }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve({ ok: true, mode: mode === "web" ? "web" : "native", target: targetUrl, conv_id: clean });
    });
  });
}

export function openExportedFile(filePath, revealInFinder = false) {
  const cleanPath = String(filePath || "").trim();
  if (!cleanPath || !fs.existsSync(cleanPath)) {
    throw new Error("Exported file does not exist");
  }
  const args = revealInFinder ? ["-R", cleanPath] : [cleanPath];
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/open", args, { timeout: 10000 }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve({ ok: true, path: cleanPath, revealed: Boolean(revealInFinder) });
    });
  });
}

function writeClipboardRaw(text) {
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/pbcopy", [], { timeout: 4000 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
    child.stdin?.end(String(text ?? ""), "utf8");
  });
}

export async function pasteToGeminiApp(text, { autoSend = false, createNewChat = false, appName = "Gemini" } = {}) {
  const payload = String(text ?? "");
  if (!payload.trim()) {
    throw new Error("Text to paste cannot be empty");
  }
  await writeClipboardRaw(payload);

  const safeApp = String(appName || "Gemini").replace(/[^a-zA-Z0-9 ._-]/g, "") || "Gemini";
  const scriptLines = [
    `tell application "${safeApp}" to activate`,
    `delay 0.35`,
    `tell application "System Events"`,
    ...(createNewChat ? [`  keystroke "n" using command down`, `  delay 0.45`] : []),
    `  keystroke "v" using command down`,
    ...(autoSend ? [`  delay 0.15`, `  key code 36`] : []),
    `end tell`,
  ];

  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", scriptLines.join("\n")], { timeout: 10000 }, (err, _stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || "").trim();
        const needsPerm = /not allowed|assistive|1002|accessibility|permission/i.test(msg);
        resolve({
          ok: true,
          copied: true,
          pasted: false,
          auto_sent: false,
          needs_accessibility: needsPerm,
          error: msg,
          hint: needsPerm
            ? "内容已复制到剪贴板，但自动粘贴需要 macOS 辅助功能权限（系统设置 → 隐私与安全性 → 辅助功能，允许终端/Node 或 Gemini），也可直接切到 Gemini 按 ⌘V。"
            : `内容已复制到剪贴板，自动切窗粘贴未完成：${msg}`,
        });
        return;
      }
      resolve({
        ok: true,
        copied: true,
        pasted: true,
        auto_sent: Boolean(autoSend),
        app: safeApp,
      });
    });
  });
}
