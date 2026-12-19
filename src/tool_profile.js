import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./platform.js";

/**
 * MCP tool exposure profiles -- three tiers, model-switchable.
 *
 *   coding   (default, 31 tools) writing code: files/shell/workspace/research
 *   desktop  (21 tools) operating computer software, not coding:
 *            macOS apps/clipboard/screenshot, terminal sessions, browser check
 *   all      (68 tools) everything
 *
 * The model switches tiers itself via the always-visible
 * `switch_tool_profile` meta tool; the HUD dropdown is only a manual
 * override. Unset AND invalid values fall back to "coding" -- a typo must
 * never silently widen exposure to "all".
 *
 * Legacy five-tier values in existing .env files keep working via
 * LEGACY_TOOL_PROFILE_MAP (capability-preserving: dev/cooperation users
 * keep the tools they had, which only "all" still contains).
 */
export const TOOL_PROFILES = ["coding", "desktop", "all"];
export const DEFAULT_TOOL_PROFILE = "coding";
export const SWITCH_TOOL_NAME = "switch_tool_profile";

export const LEGACY_TOOL_PROFILE_MAP = {
  "dev-coding": "coding",
  minimal: "coding",
  full: "all",
  dev: "all",
  cooperation: "all",
};

export const TOOL_PROFILE_OPTIONS = [
  { value: "coding", label: "coding · 写代码", tool_count: 31, desc: "编码闭环 + 研究 + 诊断（默认，模型可自选）" },
  { value: "desktop", label: "desktop · 操作电脑", tool_count: 21, desc: "操作软件/剪贴板/终端/截图，不含写代码工具" },
  { value: "all", label: "all · 全部", tool_count: 68, desc: "全部工具，写代码 + 操作电脑都要时用" },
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
