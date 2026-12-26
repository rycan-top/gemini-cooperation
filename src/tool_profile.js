import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./platform.js";

/**
 * MCP tool exposure groups -- scenario-based, model-switchable.
 *
 *   coding       (default, 15 tools) core coding loop: files/search/edit/shell/git/pipeline + find_tools/invoke_tool
 *   desktop      (14 tools) macOS GUI apps, clipboard, screenshot, AppleScript, browser check
 *   terminal     (14 tools) interactive terminal sessions (iTerm2/Terminal/tmux/WezTerm/Kitty) + background shells
 *   antigravity  (15 tools) Antigravity Desktop/CLI orchestration, worktrees, workspace & git handoff
 *   cooperation  (22 tools) prompts, folders, conversations, task queue & reverse research bridge
 *   all          (71 tools) full toolset across all scenarios
 *
 * The model can narrow or widen groups autonomously via the always-visible
 * `switch_tool_profile` meta tool; unset/invalid values fall back to "coding".
 */
export const TOOL_PROFILES = ["coding", "desktop", "terminal", "antigravity", "cooperation", "all"];
export const DEFAULT_TOOL_PROFILE = "coding";
export const SWITCH_TOOL_NAME = "switch_tool_profile";

export const LEGACY_TOOL_PROFILE_MAP = {
  "dev-coding": "coding",
  minimal: "coding",
  full: "all",
  dev: "all",
};

export const TOOL_PROFILE_OPTIONS = [
  { value: "coding", label: "编程研发", tool_count: 16, desc: "默认冻结 15 核心门面工具（含 project_bootstrap + do_all_process + find_tools/invoke_tool），极致省 Token 且永不漂移" },
  { value: "desktop", label: "桌面与浏览器", tool_count: 14, desc: "macOS 应用/剪贴板/截图/AppleScript/页面检视/桌面任务（内部按需路由）" },
  { value: "terminal", label: "终端与后台进程", tool_count: 14, desc: "iTerm2/Terminal/tmux/WezTerm/Kitty 会话控制与后台 Shell（内部按需路由）" },
  { value: "antigravity", label: "Antigravity 编排", tool_count: 15, desc: "Antigravity 桌面/CLI 委派、Worktree 隔离与 Git 交接（内部按需路由）" },
  { value: "cooperation", label: "协作、队列与调研", tool_count: 22, desc: "提示词库、会话整理、任务队列与反向调研桥（内部按需路由）" },
  { value: "all", label: "全部工具", tool_count: 76, desc: "全部已注册内部工具总览（远程模式通过 do_all_process / invoke_tool 零开销按需调用）" },
];

export function isRecognizedToolProfile(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  return TOOL_PROFILES.includes(v) || Object.hasOwn(LEGACY_TOOL_PROFILE_MAP, v);
}

export function resolveToolProfile(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (TOOL_PROFILES.includes(v)) return v;
  if (Object.hasOwn(LEGACY_TOOL_PROFILE_MAP, v)) return LEGACY_TOOL_PROFILE_MAP[v];
  return DEFAULT_TOOL_PROFILE;
}

export function getUserEnvPath() {
  return process.env.GEMINI_COOPERATION_ENV_FILE
    || path.join(homeDir(), ".gemini-cooperation", ".env");
}

/** Read MAC_MCP_TOOL_PROFILE from .env content; null when absent/commented. */
export function parseEnvFileProfile(content) {
  for (const line of String(content ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?MAC_MCP_TOOL_PROFILE\s*=\s*(.*)$/);
    if (m) {
      let val = m[1].trim();
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      return val;
    }
  }
  return null;
}

/**
 * Current profile for display: .env value first (what the user configured),
 * then the running process env, then the default. Invalid -> default.
 */
export function readCurrentToolProfile(envPath = getUserEnvPath()) {
  try {
    if (fs.existsSync(envPath)) {
      const fromFile = parseEnvFileProfile(fs.readFileSync(envPath, "utf8"));
      if (fromFile !== null) return resolveToolProfile(fromFile);
    }
  } catch { /* fall through to process env / default */ }
  return resolveToolProfile(process.env.MAC_MCP_TOOL_PROFILE);
}

/**
 * Return updated .env content with MAC_MCP_TOOL_PROFILE set, preserving all
 * other lines. Handles: existing active line (replaced in place), commented
 * line (uncommented in place), and missing key (appended).
 */
export function updateEnvContentProfile(content, profile) {
  const next = resolveToolProfile(profile);
  const line = `MAC_MCP_TOOL_PROFILE=${next}`;
  const lines = String(content ?? "").split(/\r?\n/);
  let done = false;
  const out = lines.map((l) => {
    if (done) return l;
    if (/^\s*(?:export\s+)?MAC_MCP_TOOL_PROFILE\s*=/.test(l)) { done = true; return line; }
    return l;
  });
  if (!done) {
    for (let i = 0; i < out.length; i += 1) {
      if (/^\s*#\s*(?:export\s+)?MAC_MCP_TOOL_PROFILE\s*=/.test(out[i])) {
        out[i] = line;
        done = true;
        break;
      }
    }
  }
  if (!done) {
    while (out.length && out[out.length - 1] === "") out.pop();
    out.push(line, "");
  }
  return out.join("\n");
}

/** Write profile into the user .env file. Throws on failure (never silent). */
export function writeToolProfileToEnvFile(profile, envPath = getUserEnvPath()) {
  const next = resolveToolProfile(profile);
  let content = "";
  if (fs.existsSync(envPath)) content = fs.readFileSync(envPath, "utf8");
  else fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, updateEnvContentProfile(content, next), "utf8");
  return { profile: next, env_path: envPath };
}
