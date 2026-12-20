import { AsyncLocalStorage } from "node:async_hooks";

// Per-request MCP caller identity, propagated to audit logs and tool
// events so HUD can show who called each tool. OAuth clients carry their
// client_name (Gemini/Muse/agy); unauthenticated in-process calls are
// labelled by origin instead of a vague "local".
const storage = new AsyncLocalStorage();

function defaultCaller() {
  const entry = String(process.argv[1] || "");
  const isTest = /[/\\]test[/\\][^/\\]+\.test\.js$/.test(entry) || process.env.NODE_ENV === "test";
  return isTest
    ? { clientId: "local-test", clientName: "本地测试", detail: entry.split("/").pop() || null }
    : { clientId: "local", clientName: "本机界面", detail: null };
}

export function runWithCaller(caller, fn) {
  return storage.run(caller || defaultCaller(), fn);
}

export function currentCaller() {
  return storage.getStore() || defaultCaller();
}

export function callerLabel(caller) {
  let name = String(caller?.clientName || "").trim();
  if (name === "本地") name = "本机界面";
  if (!name) {
    const id = String(caller?.clientId || "").trim();
    name = !id || id === "static" || id === "local" ? "本机界面" : id;
  }
  const detail = String(caller?.detail || "").trim();
  return detail ? `${name} · ${detail}` : name;
}
