import { AsyncLocalStorage } from "node:async_hooks";

// Per-request MCP caller identity, propagated to audit logs and tool
// events so HUD can show who called each tool. OAuth clients carry their
// client_name (Gemini/Muse/agy); unauthenticated in-process calls are
// labelled by origin instead of a vague "local".
const storage = new AsyncLocalStorage();

function defaultCaller() {
  const entry = String(process.argv[1] || "");
  const isTest = /[/\\]test[/\\][^/\\]+\.test\.js$/.test(entry) || process.env.NODE_ENV === "test";
  const initiator = String(process.env.MAC_MCP_CALLER_NAME || "").trim();
  return isTest
    ? { clientId: "local-test", clientName: initiator ? `${initiator} · 本地测试` : "本地测试（发起方未记录）", detail: entry.split("/").pop() || null }
    : { clientId: "local", clientName: "本机界面", detail: null };
}

export function runWithCaller(caller, fn) {
  return storage.run(caller || defaultCaller(), fn);
}

export function currentCaller() {
  return storage.getStore() || defaultCaller();
}

/**
 * Normalize an MCP caller string into one of the real MCP client sources
 * ("Gemini" | "Muse"), returning "" for local UI / test / internal events so
 * MCP execution views never invent a third bogus caller category.
 */
export function normalizeMcpCaller(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower.includes("本地测试") || lower.includes("local-test")) return "";
  if (lower === "muse" || lower.startsWith("muse ") || lower.startsWith("muse.") || lower.startsWith("muse·") || lower.startsWith("muse ·")) {
    return "Muse";
  }
  if (
    lower === "gemini" ||
    lower === "google" ||
    lower.startsWith("gemini ") ||
    lower.startsWith("gemini.") ||
    lower.startsWith("google ") ||
    lower.startsWith("google.") ||
    lower.includes("gemini")
  ) {
    return "Gemini";
  }
  return "";
}

export function callerLabel(caller) {
  let name = String(caller?.clientName || "").trim();
  if (/^google$/i.test(name)) name = "Gemini";
  else if (/^muse(?:\.app)?$/i.test(name)) name = "Muse";
  if (name === "本地") name = "本机界面";
  if (name === "本地测试") name = "本地测试（发起方未记录）";
  if (!name) {
    const id = String(caller?.clientId || "").trim();
    name = !id || id === "static" || id === "local" ? "本机界面" : id;
  }
  const detail = String(caller?.detail || "").trim();
  return detail ? `${name} · ${detail}` : name;
}
