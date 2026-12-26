// Multi-agent dispatch: fact-based detection (only installed agents are
// surfaced), recognition dictionary (CLI + desktop) + optional user custom
// CLI registry, per-agent enable switches (dispatchable channels only),
// current-model parsing from each CLI's config (names only, never secrets),
// quota summary mounted from the providers panel, and unified async job
// lifecycle (spawn -> taskId -> status/wait) covering both CLI process
// groups and Antigravity Desktop CDP tasks.
//
// Internal tool only: registered in the internal registry and reached via
// invoke_tool, so it does not occupy the frozen outer Schema.
import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { distillAndPersistLog } from "../harness.js";
import { getControlState } from "../control.js";
import { requestPinApproval } from "../pin_gate.js";
import { homeDir, resolveGit } from "../platform.js";
import {
  platformBinNames as sharedPlatformBinNames,
  findCliBinary,
  findDesktopBundle,
} from "../local_tools_scanner.js";
import { assertPathAllowed, resolvePath, textResult } from "../utils.js";
import { getEffectiveWorkspaceDir } from "./workspace.js";
import { isDesktopCdpEnabled, runStartDesktopTask, runGetDesktopTaskStatus } from "./desktop.js";
import {
  TASK_IMAGES_SCHEMA,
  USER_VERBATIM_SCHEMA,
  stageTaskImages,
  composeTaskPrompt,
} from "./task_attachments.js";

const execFileAsync = promisify(execFile);

// ------------------------------------------------------ recognition dict
// Curated Top-20+ mainstream AI Agents catalog (CLI + Desktop).
// Fact-based detection: only tools actually installed on the machine are
// surfaced in the UI or agent list. Every CLI entry declares how it receives
// prompts and (optionally) native image flags; CLIs without native image flags
// automatically receive staged absolute image paths in the prompt.
// channel: "cli" spawn a CLI subprocess | "cdp" Antigravity Desktop CDP |
// "queue" cooperation queue (Gemini.app) | "none" detect-only, no dispatch.
export const AGENT_DICTIONARY = [
  // ---- Top mainstream CLI agents (18) ----
  {
    id: "agy", label: "Antigravity CLI", kind: "cli", channel: "cli",
    binNames: ["agy"], providerId: "gemini", timeoutMs: 600_000,
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "gemini", label: "Gemini CLI", kind: "cli", channel: "cli",
    binNames: ["gemini"], providerId: "gemini", timeoutMs: 180_000,
    modelConfig: { file: ".gemini/settings.json", format: "json" },
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["-m", model] : [])],
  },
  {
    id: "claude", label: "Claude Code CLI", kind: "cli", channel: "cli",
    binNames: ["claude"], providerId: "anthropic", timeoutMs: 300_000,
    modelConfig: { file: ".claude/settings.json", format: "claude-json" },
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["--model", model] : [])],
  },
  {
    id: "codex", label: "OpenAI Codex CLI", kind: "cli", channel: "cli",
    binNames: ["codex"], providerId: "openai", timeoutMs: 300_000,
    modelConfig: { file: ".codex/config.toml", format: "codex-toml" },
    buildImageArgs: (imagePaths) => imagePaths.flatMap((p) => ["-i", p]),
    buildArgs: (prompt, model, imagePaths = []) => [
      "exec",
      ...(model ? ["--model", model] : []),
      ...imagePaths.flatMap((p) => ["-i", p]),
      prompt,
    ],
  },
  {
    id: "opencode", label: "OpenCode CLI", kind: "cli", channel: "cli",
    binNames: ["opencode"], providerId: "opencode", timeoutMs: 300_000,
    buildImageArgs: (imagePaths) => imagePaths.flatMap((p) => ["-f", p]),
    buildArgs: (prompt, model, imagePaths = []) => [
      "run",
      ...(model ? ["-m", model] : []),
      ...imagePaths.flatMap((p) => ["-f", p]),
      prompt,
    ],
  },
  {
    id: "command-code", label: "Command Code CLI", kind: "cli", channel: "cli",
    binNames: ["command-code", "commandCode"], unixOnlyBinNames: ["cmd"],
    providerId: "command-code", timeoutMs: 300_000,
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["--model", model] : [])],
  },
  {
    id: "cursor-agent", label: "Cursor CLI", kind: "cli", channel: "cli",
    binNames: ["cursor-agent"], providerId: "cursor", timeoutMs: 300_000,
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["--model", model] : [])],
  },
  {
    id: "cline", label: "Cline CLI", kind: "cli", channel: "cli",
    binNames: ["cline"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt) => [prompt],
  },
  {
    id: "aider", label: "Aider CLI", kind: "cli", channel: "cli",
    binNames: ["aider"], providerId: null, timeoutMs: 300_000,
    buildImageArgs: (imagePaths) => imagePaths.flatMap((p) => ["--read", p]),
    buildArgs: (prompt, model, imagePaths = []) => [
      "--message", prompt, "--no-auto-commits",
      ...(model ? ["--model", model] : []),
      ...imagePaths.flatMap((p) => ["--read", p]),
    ],
  },
  {
    id: "kimi", label: "Kimi Code CLI", kind: "cli", channel: "cli",
    binNames: ["kimi"], providerId: "kimi-code", timeoutMs: 300_000,
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["--model", model] : [])],
  },
  {
    id: "qwen", label: "Qwen Code CLI", kind: "cli", channel: "cli",
    binNames: ["qwen"], providerId: "qwen", timeoutMs: 300_000,
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["-m", model] : [])],
  },
  {
    id: "grok", label: "Grok CLI", kind: "cli", channel: "cli",
    binNames: ["grok"], providerId: "xai", timeoutMs: 300_000,
    buildArgs: (prompt, model) => ["-p", prompt, ...(model ? ["--model", model] : [])],
  },
  {
    id: "copilot", label: "GitHub Copilot CLI", kind: "cli", channel: "cli",
    binNames: ["copilot"], providerId: "github-copilot", timeoutMs: 300_000,
    buildArgs: (prompt) => ["-p", prompt],
  },
  {
    id: "goose", label: "Goose CLI", kind: "cli", channel: "cli",
    binNames: ["goose"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt) => ["run", "-t", prompt],
  },
  {
    id: "amp", label: "Amp CLI", kind: "cli", channel: "cli",
    binNames: ["amp"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt) => ["-x", prompt],
  },
  {
    id: "kiro-cli", label: "Kiro CLI", kind: "cli", channel: "cli",
    binNames: ["kiro-cli"], providerId: "kiro", timeoutMs: 300_000,
    buildArgs: (prompt) => ["chat", "--no-interactive", prompt],
  },
  {
    id: "droid", label: "Factory Droid CLI", kind: "cli", channel: "cli",
    binNames: ["droid"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt) => ["exec", prompt],
  },
  {
    id: "dsh", label: "DSH Headless CLI", kind: "cli", channel: "cli",
    binNames: ["dsh"], providerId: "deepseek", timeoutMs: 300_000,
    buildArgs: (prompt) => [prompt],
  },
  // ---- Top mainstream Desktop agents (20) ----
  {
    id: "antigravity-desktop", label: "Antigravity 桌面版", kind: "desktop", channel: "cdp",
    bundleNames: ["Antigravity.app"], winExePaths: ["Antigravity/Antigravity.exe", "antigravity/Antigravity.exe"],
    providerId: "gemini", timeoutMs: 600_000,
  },
  {
    id: "gemini-app", label: "Gemini 桌面版", kind: "desktop", channel: "queue",
    bundleNames: ["Gemini.app"], providerId: "gemini", timeoutMs: 300_000,
    channelNote: "走合作队列派单",
  },
  {
    id: "claude-desktop", label: "Claude 桌面版", kind: "desktop", channel: "none",
    bundleNames: ["Claude.app"], winExePaths: ["AnthropicClaude/claude.exe", "Claude/Claude.exe"],
    providerId: "anthropic", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "chatgpt-desktop", label: "ChatGPT 桌面版", kind: "desktop", channel: "none",
    bundleNames: ["ChatGPT.app"], winExePaths: ["ChatGPT/ChatGPT.exe"],
    providerId: "openai", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "codex-desktop", label: "Codex 桌面版", kind: "desktop", channel: "none",
    bundleNames: ["Codex.app"], winExePaths: ["Codex/Codex.exe"],
    providerId: "openai", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "cursor", label: "Cursor", kind: "desktop", channel: "none",
    bundleNames: ["Cursor.app"], winExePaths: ["cursor/Cursor.exe", "Cursor/Cursor.exe"],
    providerId: "cursor", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "windsurf", label: "Windsurf", kind: "desktop", channel: "none",
    bundleNames: ["Windsurf.app"], winExePaths: ["Windsurf/Windsurf.exe"],
    providerId: "windsurf", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "trae", label: "Trae", kind: "desktop", channel: "none",
    bundleNames: ["Trae.app"], winExePaths: ["Trae/Trae.exe"],
    providerId: "trae", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "kiro", label: "Kiro", kind: "desktop", channel: "none",
    bundleNames: ["Kiro.app"], winExePaths: ["Kiro/Kiro.exe"],
    providerId: "kiro", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "zed", label: "Zed", kind: "desktop", channel: "none",
    bundleNames: ["Zed.app"], winExePaths: ["Zed/Zed.exe"],
    providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "muse", label: "Muse", kind: "desktop", channel: "none",
    bundleNames: ["Muse.app"], winExePaths: ["Muse/Muse.exe"],
    providerId: "muse", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "deepseek-desktop", label: "DeepSeek 桌面版", kind: "desktop", channel: "none",
    bundleNames: ["DeepSeek.app", "DeepSeek Harness.app"], winExePaths: ["DeepSeek/DeepSeek.exe"],
    providerId: "deepseek", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "kimi-desktop", label: "Kimi 桌面版", kind: "desktop", channel: "none",
    bundleNames: ["Kimi.app"], winExePaths: ["Kimi/Kimi.exe"],
    providerId: "moonshot", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "workbuddy", label: "WorkBuddy AI", kind: "desktop", channel: "none",
    bundleNames: ["WorkBuddy AI.app", "WorkBuddy.app"], winExePaths: ["WorkBuddy AI/WorkBuddy AI.exe", "WorkBuddy/WorkBuddy.exe"],
    providerId: "workbuddy", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "klaus", label: "Klaus", kind: "desktop", channel: "none",
    bundleNames: ["Klaus.app"], winExePaths: ["Klaus/Klaus.exe"],
    providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "qoder", label: "Qoder", kind: "desktop", channel: "none",
    bundleNames: ["Qoder.app"], winExePaths: ["Qoder/Qoder.exe"],
    providerId: "qwen", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "codebuddy", label: "CodeBuddy", kind: "desktop", channel: "none",
    bundleNames: ["CodeBuddy.app"], winExePaths: ["CodeBuddy/CodeBuddy.exe"],
    providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "cherry-studio", label: "Cherry Studio", kind: "desktop", channel: "none",
    bundleNames: ["Cherry Studio.app"], winExePaths: ["Cherry Studio/Cherry Studio.exe"],
    providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "lm-studio", label: "LM Studio", kind: "desktop", channel: "none",
    bundleNames: ["LM Studio.app"], winExePaths: ["LM Studio/LM Studio.exe"],
    providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "ollama-app", label: "Ollama", kind: "desktop", channel: "none",
    bundleNames: ["Ollama.app"], winExePaths: ["Ollama/Ollama.exe"],
    providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
];

// Alias kept for backwards compatibility with existing imports/tests.
export const AGENT_PRESETS = AGENT_DICTIONARY;

const DICT_BY_ID = new Map(AGENT_DICTIONARY.map((p) => [p.id, p]));
const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isDispatchableChannel(channel) {
  return channel === "cli" || channel === "cdp";
}

// Candidate binary names filtered by platform: never surface Windows
// .cmd/.exe names on macOS, and vice versa.
export function platformBinNames(preset, platform = process.platform) {
  return sharedPlatformBinNames(preset, platform);
}

function findBinaryWithSource(preset, home, platform, scanOpts) {
  return findCliBinary(preset, { ...(scanOpts || {}), home, platform });
}

function findBundle(preset, home, appRoots = null, platform = process.platform) {
  return findDesktopBundle(preset, { home, appRoots, platform });
}

// ------------------------------------------------- current model parsing
// Read-only, model/provider names only. Secret-bearing fields (auth token,
// api key, base url path/query) are never returned; a base URL contributes
// only its hostname as the routing provider label.
function safeModelName(v) {
  const s = String(v || "").trim();
  if (!s || s.length > 80) return null;
  if (/key|token|secret|password/i.test(s)) return null;
  return s;
}
function providerFromBaseUrl(v) {
  try {
    const host = new URL(String(v)).hostname;
    return host || null;
  } catch {
    return null;
  }
}

export function parseModelConfig(preset, home) {
  const cfg = preset?.modelConfig;
  if (!cfg) return null;
  const file = path.join(home, cfg.file);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    if (cfg.format === "claude-json" || cfg.format === "json") {
      const data = JSON.parse(raw);
      const env = (data && typeof data.env === "object" && data.env) || {};
      const model = safeModelName(data?.model) || safeModelName(env.ANTHROPIC_MODEL)
        || safeModelName(env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME)
        || safeModelName(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
      const provider = providerFromBaseUrl(env.ANTHROPIC_BASE_URL);
      if (!model && !provider) return null;
      return { model: model || null, provider: provider || null };
    }
    if (cfg.format === "codex-toml") {
      // Only top-level keys (before the first [section]); section bodies
      // can carry env tables with secrets and are never inspected.
      const head = raw.split(/^\s*\[/m)[0];
      const grab = (key) => {
        const m = head.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m"));
        return m ? safeModelName(m[1]) : null;
      };
      const model = grab("model");
      const provider = grab("model_provider");
      if (!model && !provider) return null;
      return { model: model || null, provider: provider || null };
    }
  } catch {
    return null;
  }
  return null;
}

// ------------------------------------------------------------ quota mount
// Reuses the providers panel data (providers.json calibration windows +
// plan). No network calls here; agents without provider data get null.
let quotaLoaderOverride = null;
export function _setQuotaLoaderForTest(fn) { quotaLoaderOverride = fn; }

let desktopRunnerOverride = null;
export function _setDesktopRunnerForTest(runner) { desktopRunnerOverride = runner; }

async function loadQuotaByProvider() {
  if (quotaLoaderOverride) return quotaLoaderOverride();
  try {
    const [{ loadProvidersConfig }, { defaultQuotaEngine, isUnifiedQuotaEngineEnabled }] = await Promise.all([
      import("../cooperation/providers.js"),
      import("../cooperation/quota_model.js"),
    ]);
    const cfg = loadProvidersConfig();
    const out = {};

    // B2 single source of truth: read unified quota records first
    if (isUnifiedQuotaEngineEnabled()) {
      for (const rec of defaultQuotaEngine.getAllCachedRecords()) {
        if (!rec || !rec.providerId) continue;
        // Prefer active account if configured, otherwise first cached record for that provider
        const pCfg = (cfg.providers || []).find((x) => x.id === rec.providerId);
        if (pCfg?.activeAccountId && rec.accountId !== pCfg.activeAccountId && out[rec.providerId]) continue;
        out[rec.providerId] = {
          plan: rec.plan || null,
          windows: Array.isArray(rec.windows) ? rec.windows : [],
          packages: rec.packages || null,
          source: rec.source,
          sourceLabel: rec.sourceLabel,
          status: rec.status,
          updatedAt: rec.updatedAt,
          stale: Boolean(rec.stale),
        };
      }
    }

    // Legacy fallback during B2 coexistence (removed in B3)
    for (const p of cfg.providers || []) {
      if (out[p.id]) continue;
      const a = (p.accounts || []).find((x) => x.id === p.activeAccountId) || (p.accounts || [])[0];
      if (!a) continue;
      const c = a.calibration;
      const windows = [];
      if (c && Number.isFinite(Number(c.usedPercent))) {
        windows.push({ label: c.label || "周限额", usedPercent: Number(c.usedPercent), resetAt: c.resetAt || null });
        if (c.secondaryWindow && Number.isFinite(Number(c.secondaryWindow.usedPercent))) {
          windows.push({
            label: c.secondaryWindow.label || "5h 窗口",
            usedPercent: Number(c.secondaryWindow.usedPercent),
            resetAt: c.secondaryWindow.resetAt || null,
          });
        }
      }
      out[p.id] = { plan: a.plan || null, windows };
    }
    return out;
  } catch {
    return {};
  }
}

function quotaSummary(preset, quotaByProvider) {
  if (!preset.providerId) return null;
  const q = quotaByProvider?.[preset.providerId];
  if (!q) return null;
  if (q.status === "unavailable" || q.status === "disabled" || q.status === "not_installed" || q.status === "not_logged_in") {
    return { provider: preset.providerId, plan: null, windows: [], source: q.source || "unavailable", status: q.status };
  }
  if (!q.plan && !(q.windows || []).length) return null;
  return {
    provider: preset.providerId,
    plan: q.plan || null,
    windows: q.windows || [],
    ...(q.source ? { source: q.source } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.updatedAt ? { updatedAt: q.updatedAt } : {}),
  };
}

/**
 * Advisory pre-dispatch quota check (B2 §2.5).
 * - Reads the working agent's unified ledger.
 * - Never blocks dispatch silently and NEVER injects quota into the dispatch prompt.
 * - Unavailable / disabled / missing ledgers return null (no guessing, no blocking).
 */
export function evaluateDispatchQuotaPrecheck(agentId, agents = [], {
  lowRemainingPct = 15,
  lowBalanceThreshold = 1,
} = {}) {
  const target = (agents || []).find((a) => a.id === agentId);
  const q = target?.quota;
  if (!q || !Array.isArray(q.windows) || !q.windows.length) return null;
  if (q.status === "unavailable" || q.status === "disabled" || q.status === "not_installed" || q.status === "not_logged_in") {
    return null;
  }

  let lowReason = "";
  let resetAt = null;
  for (const w of q.windows) {
    if (!w) continue;
    if (w.kind === "balance" && w.remaining !== null && w.remaining !== undefined && Number.isFinite(Number(w.remaining))) {
      if (Number(w.remaining) <= lowBalanceThreshold) {
        lowReason = `${w.label || "余额"}偏低（剩余 ${w.remaining} ${String(w.unit || "").toUpperCase()}）`;
        break;
      }
      continue;
    }
    if (w.usedPercent !== null && w.usedPercent !== undefined && Number.isFinite(Number(w.usedPercent))) {
      const remPct = Math.max(0, Math.round((100 - Number(w.usedPercent)) * 10) / 10);
      if (remPct <= lowRemainingPct) {
        lowReason = `${w.label || "窗口"}仅剩 ${remPct}%`;
        resetAt = w.resetAt || null;
        break;
      }
    }
  }
  if (!lowReason) return null;

  const alternatives = (agents || [])
    .filter((a) => a.id !== agentId && a.dispatchable && a.installed)
    .filter((a) => {
      const aq = a.quota;
      if (!aq || !Array.isArray(aq.windows) || !aq.windows.length) return true;
      return !aq.windows.some((w) => w?.usedPercent !== null && w?.usedPercent !== undefined && (100 - Number(w.usedPercent)) <= lowRemainingPct);
    })
    .map((a) => a.id)
    .slice(0, 3);

  const altHint = alternatives.length ? `，可考虑换用 ${alternatives.join(" / ")}` : "";
  const resetHint = resetAt ? `或等待 ${resetAt} 重置` : "";
  return {
    level: "low",
    provider: q.provider || null,
    reason: lowReason,
    reset_at: resetAt,
    suggested_alternatives: alternatives,
    message: `${target.label || agentId} 当前${lowReason}${altHint}${resetHint}（未拦截，仍按要求派发）。`,
  };
}

// --------------------------------------------------- config & custom CLIs
export function agentsConfigPath() {
  return process.env.GC_LOCAL_AGENTS_CONFIG
    || path.join(homeDir(), ".gemini-cooperation", "local-agents.json");
}

export function loadAgentsConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(agentsConfigPath(), "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function saveAgentsConfig(cfg) {
  const file = agentsConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  detectCache = null;
}

function normalizeArgsTemplate(input) {
  if (Array.isArray(input) && input.length > 0) {
    const arr = input.map((s) => String(s).trim()).filter(Boolean);
    if (arr.length > 0) return arr;
  }
  if (typeof input === "string" && input.trim()) {
    const arr = input.trim().split(/\s+/).filter(Boolean);
    if (arr.length > 0) return arr;
  }
  return ["{prompt}"];
}

function buildCustomPreset(entry) {
  const tpl = normalizeArgsTemplate(entry.args_template);
  return {
    id: entry.id,
    label: entry.label || entry.id,
    kind: "cli",
    channel: "cli",
    providerId: null,
    timeoutMs: Number(entry.timeout_ms) || 300_000,
    customBinary: entry.binary,
    args_template: tpl,
    buildArgs: (prompt, model) => {
      let replaced = false;
      const out = [];
      for (let i = 0; i < tpl.length; i += 1) {
        const token = tpl[i];
        // Drop paired flag + {model} when model is omitted (e.g. ["--model", "{model}"])
        if (!model && token.startsWith("-") && tpl[i + 1] === "{model}") {
          i += 1;
          continue;
        }
        if (token === "{model}") {
          if (model) out.push(model);
          continue;
        }
        if (token.includes("{prompt}")) {
          replaced = true;
          out.push(token.replaceAll("{prompt}", prompt));
        } else {
          out.push(token);
        }
      }
      if (!replaced) out.push(prompt);
      return out;
    },
  };
}

function getAllEntries(cfg) {
  const map = new Map(DICT_BY_ID);
  const custom = cfg?.customAgents && typeof cfg.customAgents === "object" ? cfg.customAgents : {};
  for (const [id, raw] of Object.entries(custom)) {
    if (!raw || typeof raw !== "object" || !raw.binary) continue;
    if (map.has(id)) continue; // dictionary ids take precedence
    map.set(id, buildCustomPreset({ ...raw, id }));
  }
  return map;
}

function parseCommandTokens(raw) {
  const s = String(raw || "").trim();
  if (!s) return [];
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function upsertCustomAgent({ id, label, command, binary, args_template, timeout_ms } = {}, scanOpts) {
  const rawInput = String(binary || command || "").trim();
  if (!rawInput) throw new Error("请输入命令名或可执行路径，例如 kimi 或 my-cli -p");

  let binToken = rawInput;
  let inlineArgs = [];
  let isDirectExec = false;
  if (rawInput.includes("/") || rawInput.includes("\\") || rawInput.startsWith("~")) {
    try {
      fs.accessSync(resolvePath(rawInput), fs.constants.X_OK);
      isDirectExec = true;
    } catch {}
  }
  if (!isDirectExec) {
    const tokens = parseCommandTokens(rawInput);
    binToken = tokens[0] || "";
    inlineArgs = tokens.slice(1);
  }
  if (!binToken) throw new Error("请输入命令名或可执行路径");

  let cleanBin = "";
  if (binToken.includes("/") || binToken.includes("\\") || binToken.startsWith("~")) {
    cleanBin = resolvePath(binToken);
    try {
      fs.accessSync(cleanBin, fs.constants.X_OK);
    } catch {
      throw new Error(`可执行文件不存在或无执行权限：${cleanBin}`);
    }
  } else {
    const found = findBinaryWithSource({ binNames: [binToken] }, scanOpts?.home || homeDir(), scanOpts?.platform || process.platform, scanOpts);
    if (!found?.binary) {
      throw new Error(`未在 PATH 或常用目录中找到命令「${binToken}」，请确认已安装或填完整路径`);
    }
    cleanBin = found.binary;
  }

  let cleanId = String(id || "").trim().toLowerCase();
  if (!cleanId) {
    const base = path.basename(cleanBin).replace(/\.(cmd|exe|bat|sh)$/i, "").toLowerCase();
    cleanId = base.replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 32) || "custom-cli";
    if (DICT_BY_ID.has(cleanId)) cleanId = `${cleanId}-custom`;
  }
  if (!CUSTOM_ID_RE.test(cleanId)) {
    throw new Error("id 格式无效：仅允许小写字母、数字、- 和 _，且以字母或数字开头");
  }
  if (DICT_BY_ID.has(cleanId)) {
    throw new Error(`id '${cleanId}' 与内置识别词典重名，请换一个自定义名称`);
  }

  const hasExplicitArgs = Array.isArray(args_template)
    ? args_template.length > 0
    : Boolean(String(args_template || "").trim());
  const tpl = normalizeArgsTemplate(hasExplicitArgs ? args_template : (inlineArgs.length ? inlineArgs : undefined));
  const cfg = loadAgentsConfig();
  cfg.customAgents = cfg.customAgents || {};
  cfg.customAgents[cleanId] = {
    id: cleanId,
    label: String(label || cleanId).trim().slice(0, 48) || cleanId,
    binary: cleanBin,
    args_template: tpl,
    timeout_ms: Number.isFinite(Number(timeout_ms)) ? Math.min(Math.max(Number(timeout_ms), 5_000), 900_000) : 300_000,
  };
  cfg.agents = cfg.agents || {};
  if (typeof cfg.agents[cleanId]?.enabled !== "boolean") {
    cfg.agents[cleanId] = { ...(cfg.agents[cleanId] || {}), enabled: true };
  }
  saveAgentsConfig(cfg);
  return cfg.customAgents[cleanId];
}

export function removeCustomAgent(id) {
  const cleanId = String(id || "").trim();
  const cfg = loadAgentsConfig();
  if (!cfg.customAgents || !cfg.customAgents[cleanId]) {
    throw new Error(`未找到自定义智能体：${cleanId}`);
  }
  delete cfg.customAgents[cleanId];
  if (cfg.agents && cfg.agents[cleanId]) delete cfg.agents[cleanId];
  saveAgentsConfig(cfg);
  return true;
}

export function setAgentEnabled(id, enabled) {
  const cfg = loadAgentsConfig();
  const entry = getAllEntries(cfg).get(id);
  if (!entry) throw new Error(`unknown agent: ${id}`);
  if (!isDispatchableChannel(entry.channel)) {
    throw new Error(`${entry.label} 暂不支持直接派单（channel=${entry.channel}），无需开关`);
  }
  cfg.agents = cfg.agents || {};
  cfg.agents[id] = { ...(cfg.agents[id] || {}), enabled: Boolean(enabled) };
  saveAgentsConfig(cfg);
  if (detectCache && Array.isArray(detectCache.agents)) {
    const hit = detectCache.agents.find((a) => a.id === id);
    if (hit) hit.enabled = cfg.agents[id].enabled;
  }
  return cfg.agents[id].enabled;
}

function defaultEnabled(channel) {
  // Way A: every detected dispatchable CLI/desktop channel (including nvm_fallback)
  // defaults ON so users do not have to toggle them manually; dispatch still
  // requires explicit user_confirmed=true before running any task.
  return isDispatchableChannel(channel);
}

function isEnabled(entry, source, cfg) {
  if (!isDispatchableChannel(entry.channel)) return false;
  const explicit = cfg?.agents?.[entry.id]?.enabled;
  if (typeof explicit === "boolean") return explicit;
  return defaultEnabled(entry.channel, source);
}

// --------------------------------------------------------------- detection
const DETECT_TTL_MS = 5 * 60 * 1000;
let detectCache = null; // { at, agents }

export function clearDetectAgentsCache() {
  detectCache = null;
}

export async function detectAgents({ force = false, home = homeDir(), platform = process.platform, envPath = process.env.PATH, systemDirs = null, appRoots = null } = {}) {
  if (!force && detectCache && Date.now() - detectCache.at < DETECT_TTL_MS) {
    return detectCache.agents;
  }
  const scanOpts = { envPath, systemDirs };
  const effectiveAppRoots = appRoots || (platform === "win32" ? null : ["/Applications", path.join(home, "Applications")]);
  const cfg = loadAgentsConfig();
  const quotaByProvider = await loadQuotaByProvider();
  const discovered = [];

  AGENT_DICTIONARY.forEach((preset, index) => {
    let binary = null;
    let bundle = null;
    let source = null;
    if (preset.kind === "cli") {
      const hit = findBinaryWithSource(preset, home, platform, scanOpts);
      if (hit) {
        binary = hit.binary;
        source = hit.source;
      }
    } else {
      bundle = findBundle(preset, home, effectiveAppRoots, platform);
      if (bundle) source = "app_bundle";
    }
    if (!binary && !bundle) return; // fact-only: never emit uninstalled entries

    const modelInfo = parseModelConfig(preset, home);
    const dispatchable = isDispatchableChannel(preset.channel);
    discovered.push({
      id: preset.id,
      label: preset.label,
      kind: preset.kind,
      channel: preset.channel,
      dispatchable,
      channel_note: preset.channelNote || null,
      source,
      installed: true,
      binary,
      bundle,
      enabled: isEnabled(preset, source, cfg),
      model: modelInfo?.model || null,
      model_provider: modelInfo?.provider || null,
      quota: quotaSummary(preset, quotaByProvider),
      _tier: dispatchable ? (source === "nvm_fallback" ? 1 : 0) : 2,
      _order: index,
    });
  });

  // Append user-registered custom CLIs that still exist on disk
  const custom = cfg?.customAgents && typeof cfg.customAgents === "object" ? cfg.customAgents : {};
  const customAccessMode = platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK;
  let customIdx = 0;
  for (const [id, raw] of Object.entries(custom)) {
    if (!raw || !raw.binary || DICT_BY_ID.has(id)) continue;
    try {
      fs.accessSync(raw.binary, customAccessMode);
    } catch {
      continue;
    }
    const preset = buildCustomPreset({ ...raw, id });
    discovered.push({
      id: preset.id,
      label: preset.label,
      kind: "cli",
      channel: "cli",
      dispatchable: true,
      channel_note: null,
      source: "custom",
      installed: true,
      binary: raw.binary,
      bundle: null,
      args_template: preset.args_template,
      enabled: isEnabled(preset, "custom", cfg),
      model: null,
      model_provider: null,
      quota: null,
      _tier: 0,
      _order: 1000 + customIdx++,
    });
  }

  // Primary dispatchable first -> nvm_fallback -> detect-only/queue desktop apps
  discovered.sort((a, b) => (a._tier - b._tier) || (a._order - b._order));
  for (const a of discovered) {
    delete a._tier;
    delete a._order;
  }
  detectCache = { at: Date.now(), agents: discovered };
  return discovered;
}

// Display grouping (magpie-style, fact-only): first 2 installed pinned,
// the rest folded behind "显示其余 N 个". Uninstalled agents are omitted.
export function displayGroups(agents) {
  const installed = agents.filter((a) => a.installed);
  return {
    pinned: installed.slice(0, 2).map((a) => a.id),
    folded: installed.slice(2).map((a) => a.id),
  };
}

export async function listAgentsView({ force = false } = {}) {
  const agents = await detectAgents({ force });
  return {
    ok: true,
    agents,
    display: displayGroups(agents),
    detected_at: new Date(detectCache?.at || Date.now()).toISOString(),
    cache_ttl_ms: DETECT_TTL_MS,
  };
}

// ------------------------------------------------------------ async jobs
export function agentTasksDir() {
  return process.env.GC_LOCAL_AGENT_TASKS_DIR
    || path.join(homeDir(), ".gemini-cooperation", "agent-tasks");
}

const jobs = new Map(); // taskId -> job (in-memory; meta persisted to disk)

function persistJob(job) {
  try {
    const dir = path.join(agentTasksDir(), job.task_id);
    fs.mkdirSync(dir, { recursive: true });
    const { child, waiters, ...meta } = job;
    fs.writeFileSync(path.join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  } catch {}
}

function publicJob(job) {
  if (!job) return null;
  const { child, waiters, ...rest } = job;
  return rest;
}

function readPersistedMeta(taskId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(agentTasksDir(), taskId, "meta.json"), "utf8"));
  } catch {
    return null;
  }
}

export function getAgentTask(taskId) {
  const job = jobs.get(taskId);
  if (job) return publicJob(job);
  const meta = readPersistedMeta(taskId);
  if (!meta) return null;
  if (meta.channel === "cli" && meta.status === "running") {
    return { ...meta, status: "stale", note: "App 重启后进程已不在，任务结果不可查" };
  }
  return meta;
}

async function resolveCdpTaskStatus(meta) {
  const getStatus = desktopRunnerOverride?.getStatus || runGetDesktopTaskStatus;
  const desktop = await getStatus({
    task_id: meta.desktop_task_id || meta.task_id,
    conversation_id: meta.conversation_id || null,
  });
  const rawStatus = String(desktop?.status || "").toLowerCase();
  const isRunning = Boolean(desktop?.is_generating) || rawStatus === "running" || rawStatus === "in_progress" || rawStatus === "pending";
  let status;
  if (isRunning) {
    status = "running";
  } else if (rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "stopped") {
    status = "cancelled";
  } else if (rawStatus === "failed" || rawStatus === "error" || desktop?.error) {
    status = "failed";
  } else if (rawStatus === "unknown") {
    status = "unknown";
  } else {
    status = "completed";
  }
  const updated = {
    ...meta,
    status,
    conversation_id: desktop?.conversation_id || meta.conversation_id || null,
    output: desktop?.response || meta.output || "",
    error: desktop?.error || null,
    finished_at: status === "running" ? null : (meta.finished_at || new Date().toISOString()),
    desktop,
  };
  const live = jobs.get(meta.task_id);
  if (live) Object.assign(live, updated);
  persistJob(updated);
  return publicJob(updated);
}

export async function getAgentTaskStatus(taskId) {
  const current = getAgentTask(taskId);
  if (current && current.channel === "cdp") {
    return resolveCdpTaskStatus(current);
  }
  if (current) return current;
  // Allow querying a raw Antigravity Desktop task_id directly if passed
  try {
    const getStatus = desktopRunnerOverride?.getStatus || runGetDesktopTaskStatus;
    const desktop = await getStatus({ task_id: taskId });
    if (desktop) {
      const isRunning = Boolean(desktop.is_generating) || String(desktop.status || "").toLowerCase() === "running";
      return {
        task_id: desktop.task_id || taskId,
        agent: "antigravity-desktop",
        channel: "cdp",
        status: isRunning ? "running" : (desktop.error ? "failed" : "completed"),
        output: desktop.response || "",
        error: desktop.error || null,
        desktop,
      };
    }
  } catch {}
  return null;
}

export async function waitAgentTask(taskId, timeoutMs = 120_000) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const job = jobs.get(taskId);
    const meta = job || readPersistedMeta(taskId);
    if (meta?.channel === "cdp") {
      const snap = await resolveCdpTaskStatus(meta);
      if (snap.status !== "running") return snap;
      const remain = deadline - Date.now();
      if (remain <= 0) return snap;
      await new Promise((r) => setTimeout(r, Math.min(remain, 1500)));
      continue;
    }
    if (!job) return getAgentTaskStatus(taskId);
    if (job.status !== "running") return publicJob(job);
    const remain = deadline - Date.now();
    if (remain <= 0) return publicJob(job);
    await new Promise((resolve) => {
      const wake = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        const idx = job.waiters.indexOf(wake);
        if (idx >= 0) job.waiters.splice(idx, 1);
        resolve();
      }, Math.min(remain, 1000));
      job.waiters.push(wake);
    });
  }
}

async function gitStatusShort(cwd) {
  try {
    const { stdout } = await execFileAsync(resolveGit(), ["status", "--short"], { cwd, timeout: 4000 });
    const lines = String(stdout || "").trim().split("\n").filter(Boolean);
    return lines.slice(0, 30);
  } catch {
    return [];
  }
}

function pruneFinishedJobs() {
  if (jobs.size <= 100) return;
  for (const [id, j] of jobs.entries()) {
    if (jobs.size <= 80) break;
    if (j.status !== "running") jobs.delete(id);
  }
}

function finishJob(job, patch) {
  Object.assign(job, patch, { finished_at: new Date().toISOString(), child: null });
  persistJob(job);
  const waiters = job.waiters.splice(0);
  for (const wake of waiters) wake();
  pruneFinishedJobs();
}

export function buildChildEnvForBinary(binary, baseEnv = process.env) {
  const binDir = path.dirname(binary);
  const existing = String(baseEnv.PATH || "").split(path.delimiter).filter(Boolean);
  const merged = [binDir, ...existing.filter((d) => d !== binDir)];
  return { ...baseEnv, PATH: merged.join(path.delimiter) };
}

// Spawn a CLI agent as a detached process group so timeout can kill the
// whole tree. Prompt is a single argv, never through a shell.
export function spawnCliJob({ preset, binary, prompt, model, cwd, timeoutMs, imagePaths = [], taskId: presetTaskId = null }) {
  const taskId = presetTaskId || `agent-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const job = {
    task_id: taskId,
    agent: preset.id,
    channel: "cli",
    status: "running",
    cwd,
    model: model || null,
    images: imagePaths,
    started_at: new Date().toISOString(),
    finished_at: null,
    exit_code: null,
    output: "",
    git_status_short: [],
    waiters: [],
    child: null,
  };
  jobs.set(taskId, job);
  persistJob(job);

  const args = preset.buildArgs(prompt, model, imagePaths);
  // Windows .cmd/.bat shims (npm-installed CLIs) cannot be spawned directly
  // by modern Node (EINVAL); route through cmd.exe with argv preserved.
  const isWinShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
  const spawnCmd = isWinShim ? (process.env.ComSpec || "cmd.exe") : binary;
  const spawnArgs = isWinShim ? ["/d", "/s", "/c", binary, ...args] : args;
  const child = spawn(spawnCmd, spawnArgs, {
    cwd,
    shell: false,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: buildChildEnvForBinary(binary, process.env),
  });
  job.child = child;
  let buf = "";
  const onData = (chunk) => { if (buf.length < 512 * 1024) buf += chunk.toString(); };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
    setTimeout(() => {
      try { if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
    }, 3000).unref?.();
  }, timeoutMs);
  timer.unref?.();

  child.on("error", (err) => {
    clearTimeout(timer);
    finishJob(job, { status: "failed", exit_code: null, output: String(err?.message || err) });
  });
  child.on("close", async (code) => {
    clearTimeout(timer);
    const distilled = distillAndPersistLog(buf, { label: `agent-${preset.id}` });
    finishJob(job, {
      status: timedOut ? "timeout" : (code === 0 ? "completed" : "failed"),
      exit_code: code,
      output: distilled.text,
      full_log_path: distilled.logPath || null,
      git_status_short: await gitStatusShort(cwd),
    });
  });
  return job;
}

// ---------------------------------------------------------- one-click probe
const PROBE_PROMPT = "Reply with only OK. Do not modify any files or run any commands.";

function compactProbeText(raw, maxLen = 180) {
  // Strip ANSI escape codes and collapse whitespace for clean inline display
  const cleaned = String(raw || "")
    .replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function runSingleCliProbe({ info, preset, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const args = preset.buildArgs(PROBE_PROMPT);
    const isWinShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(info.binary);
    const spawnCmd = isWinShim ? (process.env.ComSpec || "cmd.exe") : info.binary;
    const spawnArgs = isWinShim ? ["/d", "/s", "/c", info.binary, ...args] : args;

    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    let timedOut = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({
        id: info.id,
        label: info.label,
        elapsed_ms: Date.now() - t0,
        ...result,
      });
    };

    let child;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd,
        shell: false,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildChildEnvForBinary(info.binary, process.env),
      });
    } catch (err) {
      finish({ ok: false, exit_code: null, output: "", error: compactProbeText(err?.message || err) });
      return;
    }

    child.stdout?.on("data", (chunk) => {
      if (stdoutBuf.length < 16 * 1024) stdoutBuf += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBuf.length < 16 * 1024) stderrBuf += chunk.toString();
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { if (process.platform !== "win32") process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      setTimeout(() => {
        try { if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
      }, 2000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({ ok: false, exit_code: null, output: "", error: compactProbeText(err?.message || err) });
    });
function stripAnsi(s) {
  return String(s || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function diagnoseProbeFailure(agentId, rawText, exitCode, timedOut, timeoutMs) {
  if (timedOut) {
    return `响应超时（>${Math.round(timeoutMs / 1000)}s），可能网络较慢或卡在终端交互提示`;
  }
  const clean = stripAnsi(rawText).trim();
  const low = clean.toLowerCase();
  if (/token_expired|could not validate your token|access token could not be refreshed|401 unauthorized/i.test(clean)) {
    const cmd = agentId === "codex" ? "codex login" : `${agentId} login`;
    return `登录 Token 已过期（401），请在终端执行 \`${cmd}\` 重新登录`;
  }
  if (/not signed in|authentication required|please run ['"`]?([^'"`\n]+login[^'"`\n]*)['"`]?|api key.*missing|missing api key|no api key/i.test(clean)) {
    const loginHint = {
      "cursor-agent": "cursor-agent login（或配置 CURSOR_API_KEY）",
      grok: "grok login",
      claude: "claude login",
      codex: "codex login",
      opencode: "opencode auth login",
      "command-code": "command-code login",
      gemini: "配置 GEMINI_API_KEY 或企业账号",
    }[agentId] || `${agentId} login`;
    return `尚未登录或缺少凭证，请先在终端执行 ${loginHint}`;
  }
  if (/diagnostics_channel|tracingchannel|err_unknown_builtin_module|unsupported engine|requires node/i.test(clean)) {
    return "Node 运行时版本过低（需 Node 20+），请切换默认 nvm 版本或升级 Node";
  }
  if (/not a git repository|skip-git-repo-check/i.test(clean)) {
    return "目标 CLI 要求在 Git 仓库目录内运行（缺少 --skip-git-repo-check）";
  }
  if (/429|rate.?limit|quota.?exceeded|resource_exhausted|insufficient_quota/i.test(clean)) {
    return "额度不足或触发接口限流（429），请检查账号余额/配额";
  }
  if (/econnrefused|enotfound|etimedout|fetch failed|network|proxy|tls|certificate/i.test(low)) {
    return "网络连接失败或代理不可达，请检查网络/代理设置";
  }
  if (/enoent|command not found|no such file/i.test(low)) {
    return "可执行文件不存在或已被移动，请点击「重新检测」刷新路径";
  }
  if (/eacces|permission denied/i.test(low)) {
    return "无执行权限（EACCES），请检查文件权限";
  }
  // Extract the most informative error line (skip pure timestamp/stack noise)
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.find((l) => /^error\b|syntaxerror|typeerror|failed|exception|fatal|invalid/i.test(l))
    || lines[0]
    || "";
  if (meaningful) {
    return meaningful.slice(0, 120);
  }
  return `进程异常退出（退出码 ${exitCode ?? "未知"}）`;
}

    child.on("close", (code) => {
      clearTimeout(timer);
      const outText = compactProbeText(stripAnsi(stdoutBuf));
      const errText = compactProbeText(stripAnsi(stderrBuf));
      if (timedOut) {
        const reason = diagnoseProbeFailure(info.id, errText || outText, code, true, timeoutMs);
        finish({ ok: false, exit_code: code, output: outText, error: reason, reason });
        return;
      }
      if (code === 0) {
        finish({ ok: true, exit_code: 0, output: outText || "OK", error: "", reason: "" });
        return;
      }
      const rawErr = errText || outText || `退出码 ${code}`;
      const reason = diagnoseProbeFailure(info.id, rawErr, code, false, timeoutMs);
      finish({
        ok: false,
        exit_code: code,
        output: outText,
        error: rawErr,
        reason,
      });
    });
  });
}

// Manual-only connectivity probe: runs a harmless read-only "Reply with only OK"
// prompt in os.tmpdir() against enabled CLI agents. Never invoked automatically
// in the background so it does not consume model quota unexpectedly.
export async function probeEnabledCliAgents({ ids = null, timeoutMs = 25_000, cwd = os.tmpdir(), force = true, scanOpts = null } = {}) {
  const agents = await detectAgents({ force, ...(scanOpts || {}) });
  const cfg = loadAgentsConfig();
  const entries = getAllEntries(cfg);
  const idFilter = Array.isArray(ids) && ids.length
    ? new Set(ids.map((x) => String(x || "").trim()).filter(Boolean))
    : null;
  const targets = agents.filter((a) =>
    a.channel === "cli"
    && a.enabled
    && a.binary
    && (!idFilter || idFilter.has(a.id))
  );
  const clampedTimeout = Math.min(Math.max(Number(timeoutMs) || 25_000, 3_000), 60_000);
  const results = await Promise.all(targets.map((info) => {
    const preset = entries.get(info.id);
    if (!preset || typeof preset.buildArgs !== "function") {
      return Promise.resolve({
        id: info.id,
        label: info.label,
        ok: false,
        elapsed_ms: 0,
        exit_code: null,
        output: "",
        error: "缺少命令参数模板",
      });
    }
    return runSingleCliProbe({ info, preset, cwd, timeoutMs: clampedTimeout });
  }));
  return {
    ok: true,
    probed_at: new Date().toISOString(),
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    results,
  };
}

// --------------------------------------------------------------- dispatch
export async function dispatchAgent({ agent, prompt, user_verbatim = "", images = [], workspace_dir, model, timeout_ms, user_confirmed }) {
  const agents = await detectAgents();
  const availableIds = agents.filter((a) => a.dispatchable).map((a) => a.id);
  const info = agents.find((a) => a.id === agent);
  const cfg = loadAgentsConfig();
  const preset = getAllEntries(cfg).get(agent);

  if (!info || !preset) {
    return {
      ok: false,
      error: `agent '${agent}' 未在本机安装或未登记，无法派单。`,
      available_agents: availableIds,
    };
  }
  const cleanPrompt = String(prompt || "").trim();
  const cleanVerbatim = String(user_verbatim || "").trim();
  if (!cleanPrompt && !cleanVerbatim) return { ok: false, error: "prompt or user_verbatim is required for action='run'." };
  // Gate 1 (always enforced first): explicit user confirmation before any enable or execution.
  if (!user_confirmed) {
    return {
      ok: false,
      error: "confirmation_required",
      message: `派单给 ${preset.label} 前必须先向用户说明工作目录、目标 agent 和任务摘要，用户明确同意后再以 user_confirmed=true 重调。`,
    };
  }
  if (preset.channel === "none") {
    return { ok: false, error: `${preset.label} ${preset.channelNote || "无派单通道"}，不能派单。` };
  }
  if (preset.channel === "queue") {
    return { ok: false, error: "Gemini 桌面版走合作队列派单：请用队列功能把任务发到目标会话，本工具不直接驱动 Gemini.app。" };
  }
  if (getControlState().paused) {
    return { ok: false, error: "MCP 当前处于急停暂停状态，已拒绝派单。请先在协作面板恢复运行。" };
  }
  const pinRes = await requestPinApproval({
    tool: "dispatch_local_agent",
    args: { agent, workspace_dir: workspace_dir || null, prompt: (cleanPrompt || cleanVerbatim).slice(0, 120) },
  });
  if (!pinRes.allowed) {
    return { ok: false, error: pinRes.message || "PIN 安全锁未通过，已拒绝派单。", pin: pinRes };
  }

  // Way B: once user explicitly confirmed (and E-Stop + PIN passed), auto-enable
  // an installed dispatchable agent that was previously toggled off.
  let autoEnabled = false;
  if (!info.enabled) {
    setAgentEnabled(agent, true);
    autoEnabled = true;
  }

  const cwd = getEffectiveWorkspaceDir(workspace_dir || null);
  assertPathAllowed(resolvePath(cwd));
  const timeoutMs = Math.min(Math.max(Number(timeout_ms) || preset.timeoutMs, 5_000), 900_000);
  // B2 pre-dispatch advisory check (never blocks, never enters prompt/finalPrompt)
  const quotaWarning = evaluateDispatchQuotaPrecheck(agent, agents);

  if (preset.channel === "cdp") {
    if (!isDesktopCdpEnabled()) {
      return { ok: false, error: "Antigravity Desktop CDP 通道已通过 MAC_MCP_ENABLE_DESKTOP_CDP=0 禁用。" };
    }
    const startDesktop = desktopRunnerOverride?.start || runStartDesktopTask;
    const result = await startDesktop({
      prompt: cleanPrompt,
      user_verbatim,
      images,
      workspace_dir: cwd,
    });
    const desktopTaskId = result?.task_id || result?.taskId || null;
    const taskId = desktopTaskId || `cdp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const job = {
      task_id: taskId,
      desktop_task_id: desktopTaskId,
      conversation_id: result?.conversation_id || null,
      agent,
      channel: "cdp",
      status: "running",
      cwd,
      started_at: new Date().toISOString(),
      finished_at: null,
      output: "",
      desktop: result,
    };
    jobs.set(taskId, job);
    persistJob(job);
    return {
      ok: true,
      agent,
      channel: "cdp",
      task_id: taskId,
      status: "running",
      cwd,
      ...(autoEnabled ? { auto_enabled: true } : {}),
      ...(result?.images_attached_via ? { images_attached_via: result.images_attached_via, images_count: result.images_count || 0 } : {}),
      has_user_verbatim: Boolean(String(user_verbatim || "").trim()),
      ...(quotaWarning ? { quota_warning: quotaWarning } : {}),
      desktop: result,
      hint: "用 action='status' 查进度，action='wait' 同步等结果。",
    };
  }

  const cliTaskId = `agent-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const staged = await stageTaskImages(images, { taskId: cliTaskId });
  const stagedPaths = staged.files.map((f) => f.path);
  const supportsNativeImageFlag = typeof preset.buildImageArgs === "function";
  const finalPrompt = composeTaskPrompt({
    prompt: cleanPrompt,
    userVerbatim: user_verbatim,
    fallbackImagePaths: stagedPaths.length > 0 && !supportsNativeImageFlag ? stagedPaths : [],
  });
  const imagesAttachedVia = stagedPaths.length === 0
    ? "none"
    : (supportsNativeImageFlag ? "cli_flag" : "prompt_path_fallback");

  const job = spawnCliJob({
    preset,
    binary: info.binary,
    prompt: finalPrompt,
    model,
    cwd,
    timeoutMs,
    imagePaths: supportsNativeImageFlag ? stagedPaths : [],
    taskId: cliTaskId,
  });
  return {
    ok: true,
    agent,
    channel: "cli",
    task_id: job.task_id,
    status: job.status,
    cwd,
    ...(autoEnabled ? { auto_enabled: true } : {}),
    images_count: stagedPaths.length,
    images_attached_via: imagesAttachedVia,
    has_user_verbatim: Boolean(String(user_verbatim || "").trim()),
    ...(quotaWarning ? { quota_warning: quotaWarning } : {}),
    hint: "用 action='status' 查进度，action='wait' 同步等结果。",
  };
}

// --------------------------------------------------------- tool registration
export function registerLocalAgentTools(server) {
  server.tool(
    "dispatch_local_agent",
    "Internal multi-agent dispatcher (fact-based Top-20+ mainstream CLI & Desktop agents). action='list' returns only agents actually detected on this machine with enabled/channel/source/model/quota and magpie-style display groups. action='run' dispatches a scoped task to one installed agent with universal support for original images (`images`) and verbatim user quotes (`user_verbatim`, forwarded directly with NO `[用户原话]` wrapper when `prompt` is omitted); requires user_confirmed=true after explicit user approval. action='status' / 'wait' poll or block on a task_id (supports both CLI and Antigravity Desktop CDP tasks). action='refresh' forces re-detection.",
    {
      action: z.enum(["list", "run", "status", "wait", "refresh"]).describe("list installed agents | run a task | task status | wait for task | force re-detect"),
      agent: z.string().optional().describe("Target agent id from action='list' (required for action='run')"),
      prompt: z.string().optional().describe("Optional supplementary notes ONLY (placed under `[补充说明]`). Omit when forwarding `user_verbatim` directly."),
      user_verbatim: USER_VERBATIM_SCHEMA,
      images: TASK_IMAGES_SCHEMA,
      workspace_dir: z.string().optional().describe("Workspace directory (defaults to active workspace)"),
      model: z.string().optional().describe("Optional model override (CLI agents that support it)"),
      timeout_ms: z.number().int().min(5_000).max(900_000).optional().describe("Task timeout; defaults per agent"),
      task_id: z.string().optional().describe("Task id from action='run' (required for status/wait)"),
      user_confirmed: z.boolean().optional().default(false).describe("Must be true after explicit user confirmation"),
    },
    {
      // List/status/wait are read-only; action='run' enforces E-Stop pause + PIN + user_confirmed internally.
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async ({ action, agent, prompt, user_verbatim, images, workspace_dir, model, timeout_ms, task_id, user_confirmed = false }) => {
      try {
        if (action === "list" || action === "refresh") {
          return textResult(JSON.stringify(await listAgentsView({ force: action === "refresh" })));
        }
        if (action === "status" || action === "wait") {
          if (!task_id) return textResult(JSON.stringify({ ok: false, error: "task_id is required." }), true);
          const task = action === "wait"
            ? await waitAgentTask(task_id, timeout_ms || 120_000)
            : await getAgentTaskStatus(task_id);
          if (!task) return textResult(JSON.stringify({ ok: false, error: `task not found: ${task_id}` }), true);
          return textResult(JSON.stringify({ ok: true, task }));
        }
        const out = await dispatchAgent({ agent, prompt, user_verbatim, images, workspace_dir, model, timeout_ms, user_confirmed });
        return textResult(JSON.stringify(out), !out.ok);
      } catch (err) {
        return textResult(JSON.stringify({ ok: false, error: err?.message || String(err) }), true);
      }
    },
  );
}
