import {
  openExternal,
  runOsascript,
  unsupportedResult,
  writeClipboard,
} from "../platform.js";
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

  if (mode === "shortcut" && process.platform !== "darwin") {
    return Promise.resolve({
      ...unsupportedResult("shortcuts", process.platform, "Windows 请使用 web 模式打开 Gemini 网页版。"),
      mode: "shortcut",
      conv_id: clean,
    });
  }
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

  // The googlegemini:// native-app scheme only exists on macOS; elsewhere
  // gracefully fall back to the Gemini web app instead of failing.
  const useWeb = mode === "web" || process.platform !== "darwin";
  const targetUrl = useWeb ? urls.webUrl : urls.nativeUrl;
  return openExternal(targetUrl, { timeout: 10000 }).then(() => ({
    ok: true,
    mode: useWeb ? "web" : "native",
    ...(mode !== "web" && useWeb ? { fallback: "web", unsupported: "gemini-native-app" } : {}),
    target: targetUrl,
    conv_id: clean,
  }));
}

export function openExportedFile(filePath, revealInFinder = false) {
  const cleanPath = String(filePath || "").trim();
  if (!cleanPath || !fs.existsSync(cleanPath)) {
    throw new Error("Exported file does not exist");
  }
  return openExternal(cleanPath, { reveal: Boolean(revealInFinder), timeout: 10000 }).then(() => ({
    ok: true,
    path: cleanPath,
    revealed: Boolean(revealInFinder),
  }));
}

function writeClipboardRaw(text) {
  return writeClipboard(String(text ?? ""));
}

export async function pasteToGeminiApp(text, { autoSend = false, createNewChat = false, appName = "Gemini" } = {}) {
  const payload = String(text ?? "");
  if (!payload.trim()) {
    throw new Error("Text to paste cannot be empty");
  }
  await writeClipboardRaw(payload);

  if (process.platform !== "darwin") {
    // No Gemini native app / AppleScript automation off macOS: the text is
    // on the clipboard; the user pastes into the Gemini web app manually.
    return {
      ...unsupportedResult("gemini-native-app-paste", process.platform),
      ok: true,
      copied: true,
      pasted: false,
      auto_sent: false,
      hint: "内容已复制到剪贴板，请切到浏览器中的 Gemini 网页版按 Ctrl+V 粘贴（Windows/Linux 无 Gemini 原生 App 自动粘贴）。",
    };
  }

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

  return runOsascript(["-e", scriptLines.join("\n")], { timeout: 10000 })
    .then(() => ({
      ok: true,
      copied: true,
      pasted: true,
      auto_sent: Boolean(autoSend),
      app: safeApp,
    }))
    .catch((err) => {
      const msg = String(err?.stderr || err?.message || "").trim();
      const needsPerm = /not allowed|assistive|1002|accessibility|permission/i.test(msg);
      return {
        ok: true,
        copied: true,
        pasted: false,
        auto_sent: false,
        needs_accessibility: needsPerm,
        error: msg,
        hint: needsPerm
          ? "内容已复制到剪贴板，但自动粘贴需要 macOS 辅助功能权限（系统设置 → 隐私与安全性 → 辅助功能，允许终端/Node 或 Gemini），也可直接切到 Gemini 按 ⌘V。"
          : `内容已复制到剪贴板，自动切窗粘贴未完成：${msg}`,
      };
    });
}
