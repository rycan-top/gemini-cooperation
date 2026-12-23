/**
 * Zero-dependency built-in Antigravity local telemetry probe.
 *
 * 1. Discovers running local Antigravity Language Server daemons via
 *    `~/.gemini/antigravity/daemon/hub_*.json` (or `antigravity-cli/daemon/hub_*.json`)
 *    and queries `GetUserStatus` + `RetrieveUserQuotaSummary` directly over
 *    loopback (`127.0.0.1`, proxy-free).
 * 2. Falls back to the official `agy -p "/usage" --output-format json` CLI if installed.
 * 3. Normalizes into the dual-window (`5h` + `7d weekly`) schema consumed by `quota.js`.
 */

import { homeDir } from "../platform.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const USER_STATUS_RPC_PATH = "/exa.language_server_pb.LanguageServerService/GetUserStatus";
const QUOTA_SUMMARY_RPC_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const LS_RPC_BODY = JSON.stringify({
  metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" },
});

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function discoverAntigravityDaemonEndpoints() {
  const endpoints = [];
  const seen = new Set();
  const home = homeDir();
  const daemonDirs = [
    path.join(home, ".gemini", "antigravity", "daemon"),
    path.join(home, ".gemini", "antigravity-cli", "daemon"),
  ];

  for (const dir of daemonDirs) {
    if (!fs.existsSync(dir)) continue;
    let files = [];
    try {
      files = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith("hub_") && f.endsWith(".json"))
        .map((f) => {
          const full = path.join(dir, f);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            mtimeMs = 0;
          }
          return { full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      continue;
    }

    for (const { full } of files) {
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(full, "utf8"));
      } catch {
        continue;
      }
      const pid = Number(meta?.pid || 0);
      const httpPort = Number(meta?.httpPort || 0);
      const csrf = String(meta?.csrfToken || "").trim();
      const ver = String(meta?.lsVersion || "").trim();
      if (httpPort > 0 && csrf && isPidAlive(pid)) {
        const key = `127.0.0.1:${httpPort}`;
        if (!seen.has(key)) {
          seen.add(key);
          endpoints.push({ host: "127.0.0.1", port: httpPort, csrf, version: ver });
        }
      }
    }
  }

  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const envCsrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (envAddr && envCsrf) {
    try {
      const normalized = /^https?:\/\//i.test(envAddr) ? envAddr : `http://${envAddr}`;
      const u = new URL(normalized);
      const host = u.hostname || "127.0.0.1";
      const port = Number(u.port || 80);
      const key = `${host}:${port}`;
      if (port > 0 && !seen.has(key)) {
        seen.add(key);
        endpoints.push({
          host,
          port,
          csrf: envCsrf,
          version: String(process.env.ANTIGRAVITY_LS_VERSION || "").trim(),
        });
      }
    } catch {
      // ignore invalid env URL
    }
  }

  return endpoints;
}

function postLocalLsRpc({ host, port, csrf }, rpcPath, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request(
      {
        host,
        port,
        path: rpcPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(LS_RPC_BODY, "utf8"),
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": csrf,
          "x-antigravity-csrf-token": csrf,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            finish(null);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            finish(parsed && typeof parsed === "object" ? parsed : null);
          } catch {
            finish(null);
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.write(LS_RPC_BODY);
    req.end();
  });
}

function readAntigravityStoredEmail() {
  const candidates = [
    path.join(homeDir(), "Library", "Application Support", "Antigravity", "app_storage.json"),
    path.join(
      process.env.APPDATA || path.join(homeDir(), "AppData", "Roaming"),
      "Antigravity",
      "app_storage.json",
    ),
    path.join(homeDir(), ".config", "Antigravity", "app_storage.json"),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, "utf8");
      const m = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
      if (m) return m[0].toLowerCase();
    } catch {
      // ignore
    }
  }
  return "";
}

function formatCountdown(resetIso, windowKind = "", pct = null) {
  if (!resetIso || String(resetIso).startsWith("1970-01-01")) {
    if (windowKind === "5h" && pct !== null && pct >= 100) {
      return { text: "待唤醒（首请求启动 5h 计时）", hoursLeft: null, idleUnstarted: true };
    }
    if (windowKind === "weekly" && pct !== null && pct >= 100) {
      return { text: "7天滚动周期（满额）", hoursLeft: null, idleUnstarted: false };
    }
    return { text: "未知重置时间", hoursLeft: null, idleUnstarted: false };
  }
  const targetMs = Date.parse(String(resetIso));
  if (!Number.isFinite(targetMs)) {
    return { text: String(resetIso), hoursLeft: null, idleUnstarted: false };
  }
  const hours = (targetMs - Date.now()) / 3_600_000;
  if (hours <= 0) {
    return { text: "即将刷新", hoursLeft: 0, idleUnstarted: false };
  }
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = Math.floor(hours % 24);
    return { text: `${days}天 ${remH}小时后重置`, hoursLeft: Math.round(hours * 100) / 100, idleUnstarted: false };
  }
  const h = Math.floor(hours);
  const m = Math.floor((hours - h) * 60);
  return { text: `${h}h ${m}m 后重置`, hoursLeft: Math.round(hours * 100) / 100, idleUnstarted: false };
}

function isClaudeOrOssBucket(label, hoursLeft) {
  const low = String(label || "").toLowerCase();
  if (/(claude|gpt|oss|anthropic|openai|opus|sonnet)/i.test(low)) return true;
  if (hoursLeft !== null && hoursLeft <= 8.0 && !low.includes("gemini") && !low.includes("orchestrator")) {
    return true;
  }
  return false;
}

function extractGroupFamilies(groupDesc) {
  const desc = String(groupDesc || "");
  const low = desc.toLowerCase();
  const marker = "models within this group:";
  const idx = low.indexOf(marker);
  if (idx === -1) return [];
  const rawList = desc.slice(idx + marker.length);
  const out = [];
  for (const part of rawList.split(",")) {
    const base = part.split("(")[0].trim();
    if (base && !out.includes(base)) out.push(base);
  }
  return out.slice(0, 5);
}

function extractPctValue(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  let num = Number(val);
  if (typeof val === "string") {
    num = Number(val.trim().replace(/%$/, ""));
  }
  if (!Number.isFinite(num)) return null;
  const pct = num >= 0 && num <= 1 ? num * 100 : num;
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

function buildWindowRec(pct, kind, resetIso = "") {
  const cleanReset = String(resetIso || "").startsWith("1970-01-01") ? "" : String(resetIso || "");
  const cd = formatCountdown(cleanReset, kind, pct);
  return {
    kind,
    label: kind === "5h" ? "5h 滚动额度" : "1周滚动额度",
    remaining_pct: pct,
    reset_time: cleanReset,
    reset_text: cd.text,
    hours_left: cd.hoursLeft,
    idle_unstarted: cd.idleUnstarted,
  };
}

export function parseQuotaSummaryPayload(summaryResp) {
  if (!summaryResp || typeof summaryResp !== "object") return {};
  const root = summaryResp.response && typeof summaryResp.response === "object" ? summaryResp.response : summaryResp;
  const container = root.quotaSummary || root.quota_summary || root;
  if (!container || typeof container !== "object") return {};

  const entries = [];
  const groups = container.groups || container.quotaGroups || container.quota_groups || [];
  if (Array.isArray(groups)) {
    for (const g of groups) {
      if (!g || typeof g !== "object") continue;
      const gName = String(g.displayName || g.display_name || g.name || "");
      const gId = String(g.groupId || g.group_id || g.id || "");
      const gDesc = String(g.description || "");
      const bs = g.buckets || g.quotaBuckets || g.quota_buckets || [];
      if (Array.isArray(bs)) {
        for (const b of bs) entries.push({ b, gName, gId, gDesc });
      }
    }
  }
  const topBuckets = container.buckets || container.quotaBuckets || container.quota_buckets || [];
  if (Array.isArray(topBuckets)) {
    for (const b of topBuckets) entries.push({ b, gName: "", gId: "", gDesc: "" });
  }

  const out = {};
  for (const { b, gName, gId, gDesc } of entries) {
    if (!b || typeof b !== "object") continue;
    const bucketId = String(b.bucketId || b.bucket_id || b.id || "");
    const displayName = String(b.displayName || b.display_name || b.label || b.name || "");
    const windowVal = String(b.window || b.windowType || b.window_type || "");
    const q = b.quotaInfo || b.quota_info || b.quota || b;
    if (!q || typeof q !== "object") continue;
    const resetTime = String(q.resetTime || q.reset_time || q.resetAt || "");
    let rem = q.remainingFraction;
    if (rem === undefined || rem === null) rem = q.remaining_fraction;
    if (rem === undefined || rem === null) rem = q.fractionRemaining;
    if ((rem === undefined || rem === null) && resetTime) rem = 0;
    if ((rem === undefined || rem === null) && !resetTime) continue;

    const numRem = Number(rem);
    if (!Number.isFinite(numRem)) continue;
    const pct = Math.round(Math.max(0, Math.min(100, numRem * 100)) * 10) / 10;

    const catText = `${bucketId} ${gName} ${gId} ${gDesc}`.toLowerCase();
    let category = "";
    if (catText.includes("gemini") || catText.includes("google")) {
      category = "gemini";
    } else if (/(3p|claude|gpt|oss|third|anthropic|openai|opus|sonnet)/.test(catText)) {
      category = "claude";
    } else {
      continue;
    }

    const winText = `${windowVal} ${bucketId} ${displayName}`.toLowerCase();
    let kind = "";
    if (/(weekly|7d|7-day|7_day)/.test(winText)) {
      kind = "weekly";
    } else if (/(5h|5-hour|5_hour|five)/.test(winText)) {
      kind = "5h";
    } else {
      const guess = formatCountdown(resetTime);
      if (guess.hoursLeft !== null && guess.hoursLeft <= 8.5) kind = "5h";
      else if (guess.hoursLeft !== null && guess.hoursLeft > 24) kind = "weekly";
      else continue;
    }

    const winRec = buildWindowRec(pct, kind, resetTime);
    if (!out[category]) out[category] = { windows: {}, families: [] };
    const prev = out[category].windows[kind];
    const scoreNew = [winRec.remaining_pct, winRec.hours_left ?? 9999];
    const scorePrev = prev ? [prev.remaining_pct, prev.hours_left ?? 9999] : null;
    if (!prev || scoreNew[0] < scorePrev[0] || (scoreNew[0] === scorePrev[0] && scoreNew[1] < scorePrev[1])) {
      out[category].windows[kind] = winRec;
    }
    if (!out[category].families.length && gDesc) {
      out[category].families = extractGroupFamilies(gDesc);
    }
  }
  return out;
}

function mergePoolSummary(usSum, sumCat, defaultUsKind) {
  const sumWindows = sumCat?.windows || {};
  let w5 = sumWindows["5h"] || null;
  let wwk = sumWindows.weekly || null;

  if (w5 || wwk) {
    if (usSum) {
      if (!w5 && (usSum.is_rolling_5h || defaultUsKind === "5h")) {
        w5 = buildWindowRec(usSum.remaining_pct, "5h", usSum.reset_time);
      }
      if (!wwk && !usSum.is_rolling_5h && defaultUsKind === "weekly") {
        wwk = buildWindowRec(usSum.remaining_pct, "weekly", usSum.reset_time);
      }
    }
    const families = (usSum?.families?.length ? usSum.families : sumCat?.families || []).slice(0, 5);
    const modelCount = Number(usSum?.model_count || families.length);
    if (w5 && wwk) {
      const effPct = Math.round(Math.min(w5.remaining_pct, wwk.remaining_pct) * 10) / 10;
      const rep = w5.remaining_pct <= wwk.remaining_pct ? w5 : wwk;
      return {
        remaining_pct: effPct,
        reset_time: rep.reset_time,
        reset_text: rep.reset_text,
        hours_left: rep.hours_left,
        is_rolling_5h: true,
        has_weekly: true,
        window_5h: w5,
        window_weekly: wwk,
        families,
        model_count: modelCount,
      };
    }
    const only = w5 || wwk;
    return {
      remaining_pct: only.remaining_pct,
      reset_time: only.reset_time,
      reset_text: only.reset_text,
      hours_left: only.hours_left,
      is_rolling_5h: only.kind === "5h",
      has_weekly: only.kind === "weekly",
      ...(w5 ? { window_5h: w5 } : {}),
      ...(wwk ? { window_weekly: wwk } : {}),
      families,
      model_count: modelCount,
    };
  }

  if (!usSum) return null;
  const kind = usSum.is_rolling_5h || defaultUsKind === "5h" ? "5h" : "weekly";
  const singleWin = buildWindowRec(usSum.remaining_pct, kind, usSum.reset_time);
  return {
    ...usSum,
    has_weekly: kind === "weekly",
    ...(kind === "5h" ? { window_5h: singleWin } : { window_weekly: singleWin }),
  };
}

export function parseUserStatusSnapshot(userStatus, { lsVersion = "", quotaSummary = null } = {}) {
  const us = userStatus && typeof userStatus === "object" ? userStatus : {};
  const email = String(us.email || "").trim() || readAntigravityStoredEmail();
  const tierObj = us.userTier;
  const tierName = String(
    (tierObj && typeof tierObj === "object" ? tierObj.name : tierObj) || "",
  ).trim();
  const planName = String(us?.planStatus?.planInfo?.planName || "").trim();

  const configs = us?.cascadeModelConfigData?.clientModelConfigs || [];
  const geminiModels = [];
  const rollingModels = [];

  for (const item of Array.isArray(configs) ? configs : []) {
    if (!item || typeof item !== "object") continue;
    const label = String(item.label || "").trim();
    const qi = item.quotaInfo || {};
    const resetTime = String(qi.resetTime || "");
    let rem = qi.remainingFraction;
    if ((rem === undefined || rem === null) && resetTime) rem = 0;
    if (rem === undefined || rem === null) continue;
    const numRem = Number(rem);
    if (!Number.isFinite(numRem)) continue;
    const pct = Math.max(0, Math.min(100, numRem * 100));
    const leaving = String(item.tagTitle || "").trim().toLowerCase() === "leaving soon";
    const cd = formatCountdown(resetTime, "", Math.round(pct * 10) / 10);
    const rec = {
      label,
      remaining_pct: Math.round(pct * 100) / 100,
      reset_time: resetTime,
      reset_text: cd.text,
      hours_left: cd.hoursLeft,
      leaving,
    };
    if (isClaudeOrOssBucket(label, cd.hoursLeft)) rollingModels.push(rec);
    else geminiModels.push(rec);
  }

  const summarize = (models) => {
    if (!models.length) return null;
    let minPct = Infinity;
    let rep = models[0];
    for (const m of models) {
      if (m.remaining_pct < minPct) minPct = m.remaining_pct;
      const curH = m.hours_left ?? 9999;
      const repH = rep.hours_left ?? 9999;
      if (m.remaining_pct < rep.remaining_pct || (m.remaining_pct === rep.remaining_pct && curH < repH)) {
        rep = m;
      }
    }
    const ordered = [...models.filter((m) => !m.leaving), ...models.filter((m) => m.leaving)];
    const families = [];
    for (const m of ordered) {
      const base = m.label.split("(")[0].trim();
      if (base && !families.includes(base)) families.push(base);
    }
    return {
      remaining_pct: Math.round(minPct * 10) / 10,
      reset_time: rep.reset_time,
      reset_text: rep.reset_text,
      hours_left: rep.hours_left,
      is_rolling_5h: Boolean(rep.hours_left !== null && rep.hours_left <= 8.5),
      families: families.slice(0, 5),
      model_count: models.length,
    };
  };

  const summaryParsed = parseQuotaSummaryPayload(quotaSummary);
  const geminiMerged = mergePoolSummary(summarize(geminiModels), summaryParsed.gemini, "weekly");
  const claudeMerged = mergePoolSummary(summarize(rollingModels), summaryParsed.claude, "5h");

  if (!geminiMerged && !claudeMerged) return null;
  return {
    email,
    tier: tierName || planName || "",
    plan_name: planName,
    ls_version: lsVersion,
    fetched_at: new Date().toISOString(),
    gemini_weekly: geminiMerged,
    claude_rolling_5h: claudeMerged,
  };
}

export function parseAgyUsageJsonPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const cmdData = payload.command && typeof payload.command === "object" ? payload.command.data || {} : {};
  const rawGroups = cmdData.groups || payload.groups || payload.pools || payload.buckets;
  let entries = [];
  if (Array.isArray(rawGroups)) {
    entries = rawGroups.filter((g) => g && typeof g === "object");
  } else if (rawGroups && typeof rawGroups === "object") {
    entries = Object.entries(rawGroups).map(([k, v]) => ({ name: k, ...(v && typeof v === "object" ? v : {}) }));
  } else {
    return null;
  }

  const parsedCats = {};
  for (const item of entries) {
    const labelRaw = String(item.name || item.group || item.id || item.displayName || "").trim();
    const desc = String(item.description || "");
    const catText = `${labelRaw} ${desc}`.toLowerCase();
    let category = "";
    if (catText.includes("gemini") || catText.includes("google")) category = "gemini";
    else if (/(claude|gpt|oss|3p|anthropic|openai)/.test(catText)) category = "claude";
    else continue;

    const windows = {};
    if (Array.isArray(item.buckets)) {
      for (const b of item.buckets) {
        if (!b || typeof b !== "object") continue;
        const bWin = String(b.window || b.id || b.kind || "").toLowerCase();
        const pct = extractPctValue(b.remaining_fraction ?? b.remaining_pct ?? b.remainingFraction);
        if (pct === null) continue;
        const rst = String(b.reset_time || b.reset_at || b.resetTime || "");
        if (bWin.includes("5h") || bWin.includes("five")) windows["5h"] = buildWindowRec(pct, "5h", rst);
        else if (bWin.includes("week") || bWin.includes("7d")) windows.weekly = buildWindowRec(pct, "weekly", rst);
      }
    }

    const w5Raw = item["5h"] || item.five_hour || item.rolling_5h;
    if (w5Raw && typeof w5Raw === "object" && !windows["5h"]) {
      const pct5 = extractPctValue(w5Raw.remaining_pct ?? w5Raw.remaining ?? w5Raw.remaining_fraction ?? w5Raw.remainingFraction);
      if (pct5 !== null) {
        windows["5h"] = buildWindowRec(pct5, "5h", w5Raw.reset_at || w5Raw.reset_time || w5Raw.resetTime || "");
      }
    }
    const w7Raw = item["7d"] || item.weekly || item.rolling_7d;
    if (w7Raw && typeof w7Raw === "object" && !windows.weekly) {
      const pct7 = extractPctValue(w7Raw.remaining_pct ?? w7Raw.remaining ?? w7Raw.remaining_fraction ?? w7Raw.remainingFraction);
      if (pct7 !== null) {
        windows.weekly = buildWindowRec(pct7, "weekly", w7Raw.reset_at || w7Raw.reset_time || w7Raw.resetTime || "");
      }
    }

    if (Object.keys(windows).length) {
      const families = desc ? extractGroupFamilies(desc) : labelRaw ? [labelRaw] : [];
      parsedCats[category] = { windows, families: families.slice(0, 5) };
    }
  }

  const gemMerged = mergePoolSummary(null, parsedCats.gemini, "weekly");
  const claMerged = mergePoolSummary(null, parsedCats.claude, "5h");
  if (!gemMerged && !claMerged) return null;

  return {
    email: String(payload.email || "").trim() || readAntigravityStoredEmail(),
    tier: String(payload.tier || payload.plan || "").trim(),
    plan_name: String(payload.plan || payload.tier || "").trim(),
    ls_version: String(payload.version || "").trim(),
    source_mode: "official_agy_cli_json",
    fetched_at: new Date().toISOString(),
    gemini_weekly: gemMerged,
    claude_rolling_5h: claMerged,
  };
}

export function locateAgyBinary({ platform = process.platform, env = process.env, home = homeDir() } = {}) {
  const explicit = String(env?.MAC_MCP_AGY_BIN || env?.AGY_BIN || "").trim();
  if (explicit) {
    return fs.existsSync(explicit) ? explicit : null;
  }
  const isWin = platform === "win32";
  const binNames = isWin ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const dirs = isWin
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".gemini", "antigravity-cli", "bin"),
        env?.APPDATA ? path.join(env.APPDATA, "npm") : path.join(home, "AppData", "Roaming", "npm"),
        env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin") : path.join(home, "AppData", "Local", "Programs", "Antigravity", "bin"),
        env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links"),
        ...String(env?.PATH || env?.Path || "").split(";").filter(Boolean),
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".gemini", "antigravity-cli", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        ...String(env?.PATH || "").split(":").filter(Boolean),
      ];
  for (const dir of [...new Set(dirs)]) {
    for (const name of binNames) {
      const p = path.join(dir, name);
      try {
        if (fs.existsSync(p)) return p;
      } catch {}
    }
  }
  return null;
}

async function execAgyCli(bin, args, opts) {
  const isWinShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
  const cmd = isWinShim ? (process.env.ComSpec || "cmd.exe") : bin;
  const argv = isWinShim ? ["/d", "/s", "/c", bin, ...args] : args;
  return execFileAsync(cmd, argv, opts);
}

async function fetchQuotaFromOfficialAgyCli(timeoutMs = 8000) {
  const bin = locateAgyBinary();
  if (!bin) return null;
  try {
    const { stdout } = await execAgyCli(bin, ["-p", "/usage", "--output-format", "json"], {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
    });
    const raw = String(stdout || "").trim();
    const braceIdx = raw.indexOf("{");
    if (braceIdx === -1) return null;
    const parsed = JSON.parse(raw.slice(braceIdx));
    return parseAgyUsageJsonPayload(parsed);
  } catch {
    return null;
  }
}

function buildCardWindows(poolSnap, { hideWakeup = false } = {}) {
  const out = [];
  for (const [kind, w] of [
    ["5h", poolSnap?.window_5h],
    ["weekly", poolSnap?.window_weekly],
  ]) {
    if (!w || typeof w !== "object") continue;
    const isIdle5h = Boolean(w.idle_unstarted && kind === "5h");
    const rawReset = String(w.reset_text || "");
    const reset = (hideWakeup && (isIdle5h || rawReset.includes("待唤醒")))
      ? "5h 滚动周期（满额）"
      : rawReset;
    out.push({
      kind,
      label: String(w.label || (kind === "5h" ? "5h 滚动额度" : "1周滚动额度")),
      pct: Math.round(Number(w.remaining_pct || 0) * 10) / 10,
      reset,
      hours_left: w.hours_left ?? null,
      idle_unstarted: hideWakeup ? false : Boolean(w.idle_unstarted),
    });
  }
  return out;
}

function asFiniteNumber(val) {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function fmtDualPct(pct5h, pctWk, eff) {
  if (pct5h !== null && pctWk !== null) {
    return `5h ${pct5h.toFixed(0)}% · 周 ${pctWk.toFixed(0)}%`;
  }
  if (eff !== null) return `${eff.toFixed(0)}%`;
  return "n/a";
}

/**
 * Pure-JS zero-dependency quota routing advisor derived from Antigravity dual-window pools.
 * Emits items compatible with `quota.js` and `web.js` (`severity`: "critical" | "warn" | "info").
 */
export function buildQuotaAdvisor(pools) {
  const list = Array.isArray(pools) ? pools : [];
  const gem = list.find((p) => p?.pool === "agy_gemini_weekly") || null;
  const c5 = list.find((p) => p?.pool === "agy_claude_5h") || null;
  if (!gem && !c5) return [];

  const gemMeta = gem?.meta && typeof gem.meta === "object" ? gem.meta : {};
  const c5Meta = c5?.meta && typeof c5.meta === "object" ? c5.meta : {};
  const gemW5 = gemMeta.window_5h && typeof gemMeta.window_5h === "object" ? gemMeta.window_5h : null;
  const gemWwk = gemMeta.window_weekly && typeof gemMeta.window_weekly === "object" ? gemMeta.window_weekly : null;
  const c5W5 = c5Meta.window_5h && typeof c5Meta.window_5h === "object" ? c5Meta.window_5h : null;
  const c5Wwk = c5Meta.window_weekly && typeof c5Meta.window_weekly === "object" ? c5Meta.window_weekly : null;

  const gem5h = asFiniteNumber(gem?.pct_5h) ?? asFiniteNumber(gemW5?.remaining_pct);
  const gemWk = asFiniteNumber(gem?.pct_weekly) ?? asFiniteNumber(gemWwk?.remaining_pct);
  const gemVals = [gem5h, gemWk].filter((v) => v !== null);
  const gemEff = asFiniteNumber(gem?.pct) ?? (gemVals.length ? Math.min(...gemVals) : null);

  const c5_5h = asFiniteNumber(c5?.pct_5h) ?? asFiniteNumber(c5W5?.remaining_pct);
  const c5Wk = asFiniteNumber(c5?.pct_weekly) ?? asFiniteNumber(c5Wwk?.remaining_pct);
  const c5Vals = [c5_5h, c5Wk].filter((v) => v !== null);
  const c5Eff = asFiniteNumber(c5?.pct) ?? (c5Vals.length ? Math.min(...c5Vals) : null);

  const gemReset = String(gemW5?.reset_text || gemMeta.reset_text || "5小时内重置");
  const c5Reset = String(c5W5?.reset_text || c5Meta.reset_text || "5小时内重置");
  const gemStr = fmtDualPct(gem5h, gemWk, gemEff);
  const c5Str = fmtDualPct(c5_5h, c5Wk, c5Eff);

  const advice = [];

  if (c5Wk !== null && c5Wk < 25.0 && gemEff !== null && gemEff >= 40.0) {
    advice.push({
      severity: c5Wk < 15.0 ? "critical" : "warn",
      pool: "Claude 5.5 周池保卫",
      title: `Claude 5.5 周额度仅剩 ${c5Wk.toFixed(1)}%（Gemini 4 尚余 ${gemStr}）`,
      action: "虽然 Claude 5h 滚动池仍有余量，但周池接近见底；建议把主力编码与审查切回 Gemini 4 Neon / Carbon，保留本周剩余 Claude 额度。",
      command: "",
    });
  } else if (
    gemEff !== null &&
    gemEff < 25.0 &&
    c5Eff !== null &&
    c5Eff >= 40.0 &&
    (c5_5h === null || c5_5h >= 40.0)
  ) {
    const gemLow = gemWk !== null && gemWk < 25.0 ? gemWk : gemEff;
    const gemKindLabel = gemWk !== null && gemWk < 25.0 ? "周额度" : "主池";
    advice.push({
      severity: gemLow < 15.0 ? "critical" : "warn",
      pool: "Gemini 4 周池保卫",
      title: `Gemini 4 ${gemKindLabel}仅剩 ${gemLow.toFixed(1)}%（Claude 5.5 尚余 ${c5Str}）`,
      action: "Gemini 池余量偏紧，建议优先将编码、Review 与子代理任务切至 Claude Opus / Sonnet 5.5，降低 Gemini 周池消耗。",
      command: "",
    });
  } else if (gemEff !== null && gemEff < 20.0 && (c5Eff === null || c5Eff < 20.0)) {
    advice.push({
      severity: "critical",
      pool: "Antigravity 双池警戒",
      title: `双池余量偏低（Gemini ${gemStr}${c5Eff !== null ? ` · Claude 5.5 ${c5Str}` : ""}）`,
      action: "主力模型池均接近阈值，建议优先切至轻量 Flash 模型、外部 API 或等待下一轮 5h 滚动窗口重置。",
      command: "",
    });
  } else if (
    c5Eff !== null &&
    c5Eff >= 45.0 &&
    c5_5h !== null &&
    c5_5h >= 50.0 &&
    (gem5h === null || (gemWk !== null && gemWk < 45.0))
  ) {
    const gemLow = gemWk !== null ? gemWk : gemEff;
    const gemNote = gemLow !== null && gemLow < 45.0 ? `（当前 Gemini 周池仅剩 ${gemLow.toFixed(1)}%）` : "";
    const c5WkNote = c5Wk !== null ? ` · 周池 ${c5Wk.toFixed(0)}%` : "";
    advice.push({
      severity: gemLow !== null && gemLow < 35.0 ? "warn" : "info",
      pool: "Claude 5.5 5h 滚动池",
      title: `Claude Opus / Sonnet 5.5 还有 ${c5_5h.toFixed(0)}% 可用（${c5Reset}${c5WkNote}）${gemNote}`,
      action: "建议把编码、Review 与子代理线程切换到 Claude 5.5，充分利用高频 5h 滚动窗口并保护 Gemini 周池。",
      command: "",
    });
  } else if (gemEff !== null && c5Eff !== null && gemEff >= 45.0 && c5Eff >= 45.0) {
    advice.push({
      severity: "info",
      pool: "Antigravity 双池充沛",
      title: `双池额度充沛（Gemini ${gemStr} · Claude 5.5 ${c5Str}）`,
      action: "两个主池独立刷新且余量充足：可在 Antigravity 中并行运行 Gemini 4 Neon / Carbon 与 Claude Opus 5.5。",
      command: "",
    });
  }

  const idleNames = [];
  const gem5hIdle = Boolean(gemW5?.idle_unstarted || (gem5h !== null && gem5h >= 99.9 && gemReset.includes("待唤醒")));
  // Only suggest one-click wakeup for Gemini 4; AGY's built-in Claude pool is scarce and should not burn tokens on wakeup probes.
  if (gem5hIdle && (gemWk === null || gemWk >= 20.0)) idleNames.push("Gemini 4");
  if (idleNames.length > 0) {
    advice.push({
      severity: "info",
      pool: "5h 滚动池待唤醒",
      title: `${idleNames.join(" / ")} 的 5h 滚动计时尚未启动`,
      action: "如计划近期高频使用，可点击卡片上的「一键唤醒」提前开启 5h 滚动重置倒计时。",
      command: "",
    });
  }

  return advice;
}

function buildRawTelemetryFromSnap(snap, sourceMode) {
  const tier = String(snap.tier || snap.plan_name || "").trim();
  const tierSuffix = tier ? ` (${tier})` : "";
  const email = String(snap.email || "").trim();
  const verDisp = snap.ls_version ? ` v${snap.ls_version}` : "";
  const sourceBadge =
    sourceMode === "official_agy_cli_json" ? `🟢 官方 CLI 只读${verDisp}` : `🟢 官方直连${verDisp}`;

  const pools = [];
  const gw = snap.gemini_weekly;
  if (gw && typeof gw === "object") {
    const windows = buildCardWindows(gw);
    const famsTxt = (gw.families || []).slice(0, 3).join(", ");
    if (gw.window_5h && gw.window_weekly) {
      const rem5 = Number(gw.window_5h.remaining_pct || 0);
      const remW = Number(gw.window_weekly.remaining_pct || 0);
      const eff = Math.min(rem5, remW);
      const tail = [famsTxt, email].filter(Boolean).join(" · ");
      pools.push({
        pool: "agy_gemini_weekly",
        title: `Antigravity · Gemini 4 双周期池${tierSuffix}`,
        badge: sourceBadge,
        primary: `5h ${rem5.toFixed(1)}% · 周 ${remW.toFixed(1)}%`,
        detail: `5h: ${gw.window_5h.reset_text} · 周: ${gw.window_weekly.reset_text}${tail ? ` · ${tail}` : ""}`,
        pct: eff,
        pct_5h: rem5,
        pct_weekly: remW,
        windows,
        meta: { ...gw, email, tier, ls_version: snap.ls_version || "" },
      });
    } else {
      const rem = Number(gw.remaining_pct || 0);
      const tail = [famsTxt, email].filter(Boolean).join(" · ");
      pools.push({
        pool: "agy_gemini_weekly",
        title: `Antigravity · Gemini 4 双周期池${tierSuffix}`,
        badge: sourceBadge,
        primary: `剩余 ${rem.toFixed(1)}%`,
        detail: `${gw.reset_text || ""}${tail ? ` · ${tail}` : ""}`,
        pct: rem,
        pct_5h: gw.window_5h ? Number(gw.window_5h.remaining_pct) : null,
        pct_weekly: gw.window_weekly ? Number(gw.window_weekly.remaining_pct) : null,
        windows,
        meta: { ...gw, email, tier, ls_version: snap.ls_version || "" },
      });
    }
  }

  const c5 = snap.claude_rolling_5h;
  if (c5 && typeof c5 === "object") {
    const windows = buildCardWindows(c5, { hideWakeup: true });
    const famsTxt = (c5.families || []).slice(0, 3).join(", ");
    const cleanClaudeReset = (txt) => (String(txt || "").includes("待唤醒") ? "5h 滚动周期（满额）" : String(txt || ""));
    if (c5.window_5h && c5.window_weekly) {
      const rem5 = Number(c5.window_5h.remaining_pct || 0);
      const remW = Number(c5.window_weekly.remaining_pct || 0);
      const eff = Math.min(rem5, remW);
      pools.push({
        pool: "agy_claude_5h",
        title: "Antigravity 内置 · Claude 5.5 / OSS 双周期池",
        badge: sourceBadge,
        primary: `5h ${rem5.toFixed(1)}% · 周 ${remW.toFixed(1)}%`,
        detail: `5h: ${cleanClaudeReset(c5.window_5h.reset_text)} · 周: ${c5.window_weekly.reset_text}${famsTxt ? ` · ${famsTxt}` : ""}（Antigravity 内置额度，非 Claude 官网订阅；独立 5h + 1周双池，与 Gemini 互不占用）`,
        pct: eff,
        pct_5h: rem5,
        pct_weekly: remW,
        windows,
        meta: { ...c5, email, tier, ls_version: snap.ls_version || "" },
      });
    } else {
      const rem = Number(c5.remaining_pct || 0);
      pools.push({
        pool: "agy_claude_5h",
        title: "Antigravity 内置 · Claude 5.5 / OSS 5h 滚动池",
        badge: sourceBadge,
        primary: `剩余 ${rem.toFixed(1)}%`,
        detail: `${cleanClaudeReset(c5.reset_text)}${famsTxt ? ` · ${famsTxt}` : ""}（Antigravity 内置额度，非 Claude 官网订阅；独立 5h 滚动池，与 Gemini 互不占用）`,
        pct: rem,
        pct_5h: c5.window_5h ? Number(c5.window_5h.remaining_pct) : null,
        pct_weekly: c5.window_weekly ? Number(c5.window_weekly.remaining_pct) : null,
        windows,
        meta: { ...c5, email, tier, ls_version: snap.ls_version || "" },
      });
    }
  }

  return {
    account: { email, tier, plan_name: snap.plan_name || "" },
    pools,
    advisor: buildQuotaAdvisor(pools),
    capabilities: {
      wakeup_cli: Boolean(locateAgyBinary()),
      gcp_sync_cli: false,
    },
  };
}

/**
 * Probe Antigravity live quota natively without any external CLI dependency.
 * Returns `{ rawData, source, fetchedAt }` or `null` if Antigravity isn't running/available.
 */
export async function probeAntigravityNativeTelemetry() {
  if (process.env.MAC_MCP_DISABLE_NATIVE_AGY_PROBE === "1") {
    return null;
  }

  // 1. Direct loopback Language Server RPC (fastest & zero-overhead)
  const endpoints = discoverAntigravityDaemonEndpoints();
  for (const ep of endpoints) {
    const [usResp, sumResp] = await Promise.all([
      postLocalLsRpc(ep, USER_STATUS_RPC_PATH, 4500),
      postLocalLsRpc(ep, QUOTA_SUMMARY_RPC_PATH, 4500),
    ]);
    const userStatus = usResp && typeof usResp.userStatus === "object" ? usResp.userStatus : null;
    if (userStatus || sumResp) {
      const snap = parseUserStatusSnapshot(userStatus || {}, {
        lsVersion: ep.version,
        quotaSummary: sumResp,
      });
      if (snap) {
        return {
          rawData: buildRawTelemetryFromSnap(snap, "local_ls_rpc"),
          source: "native_agy_ls_rpc",
          fetchedAt: new Date().toISOString(),
        };
      }
    }
  }

  // 2. Fallback: official `agy -p "/usage" --output-format json` CLI
  const cliSnap = await fetchQuotaFromOfficialAgyCli();
  if (cliSnap) {
    return {
      rawData: buildRawTelemetryFromSnap(cliSnap, "official_agy_cli_json"),
      source: "native_agy_cli",
      fetchedAt: new Date().toISOString(),
    };
  }

  return null;
}
