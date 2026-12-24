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

const KNOWN_CLIENTS = [
  [/antigravity|\bagy\b/i, "Antigravity"],
  [/claude[-_\s]?code/i, "Claude Code"],
  [/claude[-_\s]?desktop|claude[-_\s]?ai|\bclaude\b/i, "Claude"],
  [/\bcursor\b/i, "Cursor"],
  [/\bcodex\b|openai/i, "Codex"],
  [/opencode/i, "OpenCode"],
  [/windsurf|codeium/i, "Windsurf"],
  [/\btrae\b/i, "Trae"],
  [/\bkiro\b/i, "Kiro"],
  [/\bmuse\b/i, "Muse"],
  [/\bcline\b|roo[-_\s]?code/i, "Cline"],
  [/workbuddy/i, "WorkBuddy AI"],
  [/vscode|visual\s*studio\s*code|copilot/i, "VS Code"],
  [/gemini|\bgoogle\b/i, "Gemini"],
];

/**
 * Normalize an MCP caller string into a clean client display name
 * ("Antigravity", "Claude Code", "Cursor", "Codex", "Muse", "Gemini", etc.),
 * returning "" only for internal local UI / unit-test noise.
 */
export function normalizeMcpCaller(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (
    lower.includes("本地测试") ||
    lower.includes("local-test") ||
    s === "本机界面" ||
    s === "本地" ||
    lower === "local"
  ) {
    return "";
  }
  for (const [re, name] of KNOWN_CLIENTS) {
    if (re.test(s)) return name;
  }
  // Preserve any other real external MCP client name cleanly (strip trailing " · detail" or "/version")
  const primary = s.split(" · ")[0].split("/")[0].trim();
  if (!primary || /^(static|local-direct|本机直连|静态令牌客户端|node|undici|mozilla)$/i.test(primary)) {
    return "";
  }
  return primary.slice(0, 32);
}

/**
 * Identify the calling MCP client from HTTP headers, MCP initialize clientInfo,
 * OAuth client_name, and User-Agent.
 */
export function identifyMcpClient({ headerClient = "", initClientName = "", oauthClientName = "", userAgent = "" } = {}) {
  const candidates = [headerClient, initClientName, oauthClientName, userAgent];
  for (const c of candidates) {
    const norm = normalizeMcpCaller(c);
    if (norm) return norm;
  }
  const cleanInit = String(initClientName || headerClient || oauthClientName || "").split("/")[0].trim();
  if (cleanInit && !/^(static|local|oauth)$/i.test(cleanInit)) return cleanInit.slice(0, 32);
  return "";
}

export function callerLabel(caller) {
  let name = String(caller?.clientName || "").trim();
  const norm = normalizeMcpCaller(name);
  if (norm) name = norm;
  else if (name === "本地") name = "本机界面";
  else if (name === "本地测试") name = "本地测试（发起方未记录）";
  if (!name) {
    const id = String(caller?.clientId || "").trim();
    name = !id || id === "static" || id === "local" ? "本机界面" : id;
  }
  const detail = String(caller?.detail || "").trim();
  return detail ? `${name} · ${detail}` : name;
}
