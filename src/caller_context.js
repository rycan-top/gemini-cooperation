import { AsyncLocalStorage } from "node:async_hooks";

// Per-request MCP caller identity (OAuth client), propagated to audit logs
// and tool events so HUD can show who called each tool.
const storage = new AsyncLocalStorage();

export function runWithCaller(caller, fn) {
  return storage.run(caller || { clientId: "local", clientName: "本地" }, fn);
}

export function currentCaller() {
  return storage.getStore() || { clientId: "local", clientName: "本地" };
}

export function callerLabel(caller) {
  const name = String(caller?.clientName || "").trim();
  if (name) return name;
  const id = String(caller?.clientId || "").trim();
  if (!id || id === "static" || id === "local") return "本地";
  return id;
}
