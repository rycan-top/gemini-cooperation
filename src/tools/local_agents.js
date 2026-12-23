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
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { distillAndPersistLog } from "../harness.js";
import { getControlState } from "../control.js";
import { requestPinApproval } from "../pin_gate.js";
import { homeDir, resolveGit } from "../platform.js";
import { assertPathAllowed, resolvePath, textResult } from "../utils.js";
import { getEffectiveWorkspaceDir } from "./workspace.js";
import { isDesktopCdpEnabled, runStartDesktopTask, runGetDesktopTaskStatus } from "./desktop.js";

const execFileAsync = promisify(execFile);

// ------------------------------------------------------ recognition dict
// Dictionary only recognizes discovered binaries/apps; entries not found
// on the machine are never surfaced in the UI or agent list.
// channel: "cli" spawn a CLI subprocess | "cdp" Antigravity Desktop CDP |
// "queue" cooperation queue (Gemini.app) | "none" detect-only, no dispatch.
export const AGENT_DICTIONARY = [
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
    buildArgs: (prompt, model) => ["exec", ...(model ? ["--model", model] : []), prompt],
  },
  {
    id: "cline", label: "Cline CLI", kind: "cli", channel: "cli",
    binNames: ["cline"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt) => [prompt],
  },
  {
    id: "opencode", label: "OpenCode CLI", kind: "cli", channel: "cli",
    binNames: ["opencode"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt, model) => ["run", ...(model ? ["-m", model] : []), prompt],
  },
  {
    id: "aider", label: "Aider CLI", kind: "cli", channel: "cli",
    binNames: ["aider"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt, model) => [
      "--message", prompt, "--no-auto-commits",
      ...(model ? ["--model", model] : []),
    ],
  },
  {
    id: "dsh", label: "DSH Headless CLI", kind: "cli", channel: "cli",
    binNames: ["dsh"], providerId: null, timeoutMs: 300_000,
    buildArgs: (prompt) => [prompt],
  },
  {
    id: "antigravity-desktop", label: "Antigravity 桌面版", kind: "desktop", channel: "cdp",
    bundleNames: ["Antigravity.app"], providerId: "gemini", timeoutMs: 600_000,
  },
  {
    id: "gemini-app", label: "Gemini 桌面版", kind: "desktop", channel: "queue",
    bundleNames: ["Gemini.app"], providerId: "gemini", timeoutMs: 300_000,
    channelNote: "走合作队列派单",
  },
  {
    id: "claude-desktop", label: "Claude 桌面版", kind: "desktop", channel: "none",
    bundleNames: ["Claude.app"], providerId: "anthropic", timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "cursor", label: "Cursor", kind: "desktop", channel: "none",
    bundleNames: ["Cursor.app"], providerId: null, timeoutMs: 300_000,
    channelNote: "无公开派单通道，仅检测安装",
  },
  {
    id: "vscode", label: "VS Code", kind: "desktop", channel: "none",
    bundleNames: ["Visual Studio Code.app"], providerId: null, timeoutMs: 300_000,
    channelNote: "无统一结果回收通道，仅检测安装",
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
  const names = [...(preset.binNames || [])];
  if (platform === "win32") {
    return names.flatMap((n) => [`${n}.cmd`, `${n}.exe`, n]);
  }
  return names.filter((n) => !/\.(cmd|exe|bat)$/i.test(n));
}

function primaryDirs(home, { envPath = process.env.PATH, systemDirs = ["/opt/homebrew/bin", "/usr/local/bin"] } = {}) {
  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    ...systemDirs,
    ...String(envPath || "").split(path.delimiter).filter(Boolean),
  ];
  return [...new Set(dirs)];
}

function nvmFallbackDirs(home, excludeSet) {
  const dirs = [];
  try {
    const nvmRoot = path.join(home, ".nvm", "versions", "node");
    const versions = fs.readdirSync(nvmRoot).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }),
    );
    for (const v of versions) {
      const binDir = path.join(nvmRoot, v, "bin");
      if (!excludeSet.has(binDir)) dirs.push(binDir);
    }
  } catch {}
  return dirs;
}

function findBinaryWithSource(preset, home, platform, scanOpts) {
  const primary = primaryDirs(home, scanOpts);
  const primarySet = new Set(primary);
  const fallback = nvmFallbackDirs(home, primarySet);
  const names = platformBinNames(preset, platform);

  for (const name of names) {
    if (path.isAbsolute(name)) {
      try {
        fs.accessSync(name, fs.constants.X_OK);
        return { binary: name, source: "path" };
      } catch {
        continue;
      }
    }
    for (const dir of primary) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return { binary: full, source: "path" };
      } catch {}
    }
  }
  for (const name of names) {
    if (path.isAbsolute(name)) continue;
    for (const dir of fallback) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return { binary: full, source: "nvm_fallback" };
      } catch {}
    }
  }
  return null;
}

function findBundle(preset, home, appRoots = ["/Applications", path.join(home, "Applications")]) {
  for (const name of preset.bundleNames || []) {
    for (const root of appRoots) {
      const full = path.join(root, name);
      try {
        if (fs.statSync(full).isDirectory()) return full;
      } catch {}
    }
  }
  return null;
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
    const { loadProvidersConfig } = await import("../cooperation/providers.js");
    const cfg = loadProvidersConfig();
    const out = {};
    for (const p of cfg.providers || []) {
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
  if (!q || (!q.plan && !(q.windows || []).length)) return null;
  return { provider: preset.providerId, plan: q.plan || null, windows: q.windows || [] };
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

export function upsertCustomAgent({ id, label, binary, args_template, timeout_ms } = {}) {
  const cleanId = String(id || "").trim().toLowerCase();
  if (!CUSTOM_ID_RE.test(cleanId)) {
    throw new Error("id 格式无效：仅允许小写字母、数字、- 和 _，且以字母或数字开头");
  }
  if (DICT_BY_ID.has(cleanId)) {
    throw new Error(`id '${cleanId}' 与内置识别词典重名，请换一个自定义名称`);
  }
  const cleanBin = resolvePath(String(binary || "").trim());
  if (!cleanBin) throw new Error("请填写可执行文件路径");
  try {
    fs.accessSync(cleanBin, fs.constants.X_OK);
  } catch {
    throw new Error(`可执行文件不存在或无执行权限：${cleanBin}`);
  }
  const tpl = normalizeArgsTemplate(args_template);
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
  return cfg.agents[id].enabled;
}

function defaultEnabled(channel, source) {
  if (!isDispatchableChannel(channel)) return false;
  // Binaries found only in an inactive nvm version default OFF so we
  // never silently dispatch into a stale/unauthenticated runtime.
  if (source === "nvm_fallback") return false;
  return true;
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

export async function detectAgents({ force = false, home = homeDir(), platform = process.platform, envPath = process.env.PATH, systemDirs = ["/opt/homebrew/bin", "/usr/local/bin"], appRoots = null } = {}) {
  if (!force && detectCache && Date.now() - detectCache.at < DETECT_TTL_MS) {
    return detectCache.agents;
  }
  const scanOpts = { envPath, systemDirs };
  const effectiveAppRoots = appRoots || ["/Applications", path.join(home, "Applications")];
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
      bundle = findBundle(preset, home, effectiveAppRoots);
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
  let customIdx = 0;
  for (const [id, raw] of Object.entries(custom)) {
    if (!raw || !raw.binary || DICT_BY_ID.has(id)) continue;
    try {
      fs.accessSync(raw.binary, fs.constants.X_OK);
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
export function spawnCliJob({ preset, binary, prompt, model, cwd, timeoutMs }) {
  const taskId = `agent-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const job = {
    task_id: taskId,
    agent: preset.id,
    channel: "cli",
    status: "running",
    cwd,
    model: model || null,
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

  const args = preset.buildArgs(prompt, model);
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

// --------------------------------------------------------------- dispatch
export async function dispatchAgent({ agent, prompt, workspace_dir, model, timeout_ms, user_confirmed }) {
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
  if (!cleanPrompt) return { ok: false, error: "prompt is required for action='run'." };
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
  if (!info.enabled) {
    const extra = info.source === "nvm_fallback" ? "（该 CLI 位于非当前 nvm 目录，默认关闭）" : "";
    return { ok: false, error: `${preset.label} 的派单开关未开启${extra}。请在设置页「本机多智能体派单」打开开关后再派单。` };
  }
  if (getControlState().paused) {
    return { ok: false, error: "MCP 当前处于急停暂停状态，已拒绝派单。请先在协作面板恢复运行。" };
  }
  const pinRes = await requestPinApproval({
    tool: "dispatch_local_agent",
    args: { agent, workspace_dir: workspace_dir || null, prompt: cleanPrompt.slice(0, 120) },
  });
  if (!pinRes.allowed) {
    return { ok: false, error: pinRes.message || "PIN 安全锁未通过，已拒绝派单。", pin: pinRes };
  }

  const cwd = getEffectiveWorkspaceDir(workspace_dir || null);
  assertPathAllowed(resolvePath(cwd));
  const timeoutMs = Math.min(Math.max(Number(timeout_ms) || preset.timeoutMs, 5_000), 900_000);

  if (preset.channel === "cdp") {
    if (!isDesktopCdpEnabled()) {
      return { ok: false, error: "Antigravity Desktop CDP 通道已通过 MAC_MCP_ENABLE_DESKTOP_CDP=0 禁用。" };
    }
    const startDesktop = desktopRunnerOverride?.start || runStartDesktopTask;
    const result = await startDesktop({ prompt: cleanPrompt, workspace_dir: cwd });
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
      desktop: result,
      hint: "用 action='status' 查进度，action='wait' 同步等结果。",
    };
  }

  const job = spawnCliJob({ preset, binary: info.binary, prompt: cleanPrompt, model, cwd, timeoutMs });
  return {
    ok: true,
    agent,
    channel: "cli",
    task_id: job.task_id,
    status: job.status,
    cwd,
    hint: "用 action='status' 查进度，action='wait' 同步等结果。",
  };
}

// --------------------------------------------------------- tool registration
export function registerLocalAgentTools(server) {
  server.tool(
    "dispatch_local_agent",
    "Internal multi-agent dispatcher (fact-based). action='list' returns only agents actually detected on this machine (recognized CLI + desktop apps + user custom CLIs) with enabled/channel/source/model/quota and magpie-style display groups (first 2 pinned, rest folded). action='run' dispatches a scoped task to one installed & enabled agent and returns a task_id immediately; requires user_confirmed=true after explicit user approval. action='status' / 'wait' poll or block on a task_id (supports both CLI and Antigravity Desktop CDP tasks). action='refresh' forces re-detection.",
    {
      action: z.enum(["list", "run", "status", "wait", "refresh"]).describe("list installed agents | run a task | task status | wait for task | force re-detect"),
      agent: z.string().optional().describe("Target agent id from action='list' (required for action='run')"),
      prompt: z.string().optional().describe("Task prompt (required for action='run')"),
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
    async ({ action, agent, prompt, workspace_dir, model, timeout_ms, task_id, user_confirmed = false }) => {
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
        const out = await dispatchAgent({ agent, prompt, workspace_dir, model, timeout_ms, user_confirmed });
        return textResult(JSON.stringify(out), !out.ok);
      } catch (err) {
        return textResult(JSON.stringify({ ok: false, error: err?.message || String(err) }), true);
      }
    },
  );
}
