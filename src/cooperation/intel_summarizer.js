import {
  applyIntelSummaries,
  getIntelSummaryStats,
  listIntelItemsNeedingSummary,
  markIntelItemsProcessStatus,
} from "./db.js";
import { sanitizeExternalText, toLocalDayKey } from "./intel_sanitizer.js";

const TRANSLATE_HOST = ["translate", "googleapis", "com"].join(".");
const TRANSLATE_ENDPOINT = `https://${TRANSLATE_HOST}/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t`;
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const TARGET_TABS = ["official", "github", "forum"];
const MAX_BATCH_ITEMS = 20;
const MAX_BATCH_CHARS = 4500;
const MAX_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 8_000;
const FALLBACK_COOLDOWN_MS = 3 * 60_000;
const DEFAULT_DAILY_LIMIT = 400;

let runningPromise = null;
let runningTab = "";
let lastRunAt = null;
let lastError = "";
let degradedUntil = 0;

function isMostlyChinese(text) {
  const s = String(text || "").trim();
  if (!s) return true;
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (s.match(/[A-Za-z]/g) || []).length;
  if (latin < 8) return true;
  if (cjk >= 6 && cjk / (cjk + latin) >= 0.16) return true;
  // Handle Chinese titles/labels paired with an English model/product identifier
  // (e.g. "DeepSeek-V4.1-Flash-1214 更新" or "开源权重发布：Qwen/Qwen4-35B-A3B-FP8")
  if (cjk >= 2) {
    const withoutIds = s.replace(/[A-Za-z0-9]+(?:[-_./][A-Za-z0-9]+)+/g, " ");
    const plainEnglishWords = (withoutIds.match(/\b[A-Za-z]{3,}\b/g) || []).length;
    if (plainEnglishWords <= 2) return true;
  }
  return false;
}

/**
 * Determine whether an intel item has English title or summary that needs Chinese translation.
 * - official & forum: translate English title and/or English summary.
 * - github_repo: keep owner/repo title as-is; translate English description (summary).
 * - Already-Chinese entries (e.g. DeepSeek zh-cn updates, HF Chinese model drops) are skipped.
 */
export function needsChineseSummary(item) {
  if (!item || !TARGET_TABS.includes(item.tab_group)) return false;
  if (String(item.title_zh || "").trim() || String(item.one_liner || "").trim()) return false;

  const isGithubRepo = item.sub_group === "github_repo";
  const title = String(item.title || "").trim();
  const summary = String(item.summary || "").trim();

  if (isGithubRepo) {
    return Boolean(summary) && !isMostlyChinese(summary);
  }

  const isHfModel = Boolean(item.metrics?.model_id) || title.startsWith("开源权重发布：");
  if (isHfModel && isMostlyChinese(title) && isMostlyChinese(summary)) {
    return false;
  }

  const titleNeeds = Boolean(title) && !isMostlyChinese(title);
  const summaryNeeds =
    Boolean(summary) &&
    !/^(作者\s*@|Show HN by\s*@)/i.test(summary) &&
    !isMostlyChinese(summary);

  return titleNeeds || summaryNeeds;
}

export function getDailyTranslateLimit() {
  const raw = Number(process.env.MAC_MCP_INTEL_DAILY_TRANSLATE_LIMIT || DEFAULT_DAILY_LIMIT);
  if (!Number.isFinite(raw) || raw < 20) return DEFAULT_DAILY_LIMIT;
  return Math.min(2000, Math.round(raw));
}

export function resetSummarizerStateForTest() {
  runningPromise = null;
  runningTab = "";
  lastRunAt = null;
  lastError = "";
  degradedUntil = 0;
}

export async function getSummarizerStatus() {
  const todayKey = toLocalDayKey(new Date().toISOString());
  const stats = getIntelSummaryStats(todayKey);
  const dailyLimit = getDailyTranslateLimit();

  return {
    configured: true,
    mode: "free_translate",
    engine: "轻量免费直译（零模型额度）",
    running: Boolean(runningPromise),
    degraded: degradedUntil > Date.now(),
    daily_count: stats.today_summarized,
    daily_limit: dailyLimit,
    daily_remaining: Math.max(0, dailyLimit - stats.today_summarized),
    pending_count: stats.pending_english,
    ready_count: stats.ready_count,
    fallback_count: stats.fallback_count,
    last_run_at: lastRunAt,
    last_error: lastError,
  };
}

function cleanLineForTranslate(text, maxLen = 280) {
  return sanitizeExternalText(String(text || ""), maxLen)
    .replace(/[\r\n]+/g, " ")
    .replace(/\[\[/g, "(")
    .replace(/\]\]/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build indexed line batch (`[[T0]] ...`, `[[S0]] ...`) for a chunk of items.
 */
export function buildTranslationBatch(items) {
  const lines = [];
  const plan = [];

  items.forEach((it, idx) => {
    const isGithubRepo = it.sub_group === "github_repo";
    const rawTitle = String(it.title || "").trim();
    const rawSummary = String(it.summary || "").trim();

    const wantTitle = !isGithubRepo && Boolean(rawTitle) && !isMostlyChinese(rawTitle);
    const wantSummary =
      Boolean(rawSummary) &&
      !/^(作者\s*@|Show HN by\s*@)/i.test(rawSummary) &&
      !isMostlyChinese(rawSummary);

    if (!wantTitle && !wantSummary) return;

    plan.push({ idx, id: it.id, wantTitle, wantSummary });
    if (wantTitle) {
      lines.push(`[[T${idx}]] ${cleanLineForTranslate(rawTitle, 200)}`);
    }
    if (wantSummary) {
      lines.push(`[[S${idx}]] ${cleanLineForTranslate(rawSummary, 320)}`);
    }
  });

  return { text: lines.join("\n"), plan };
}

/**
 * Parse marker-prefixed translated output back into `{ id, title_zh, one_liner }` entries.
 * Tolerates full-width brackets `【【T0】】` and extra spacing introduced by translation engines.
 */
export function parseTranslatedBatch(translatedText, plan) {
  const src = String(translatedText || "").trim();
  if (!src || !Array.isArray(plan) || plan.length === 0) return [];

  const markerRe = /(?:(?:^|\n)\s*[\[【]{1,2}|[\[【]{2})\s*([TS])\s*(\d+)\s*[\]】]{1,2}\s*[:：]?\s*/gi;
  const matches = [];
  let m;
  while ((m = markerRe.exec(src)) !== null) {
    matches.push({
      kind: m[1].toUpperCase(),
      idx: Number(m[2]),
      contentStart: m.index + m[0].length,
      markerStart: m.index,
    });
  }

  const byIdx = new Map();
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].markerStart : src.length;
    const value = src
      .slice(cur.contentStart, nextStart)
      .replace(/\s+/g, " ")
      .trim();
    if (!value) continue;
    let entry = byIdx.get(cur.idx);
    if (!entry) {
      entry = { title_zh: "", one_liner: "" };
      byIdx.set(cur.idx, entry);
    }
    if (cur.kind === "T") entry.title_zh = value.slice(0, 120);
    else if (cur.kind === "S") entry.one_liner = value.slice(0, 280);
  }

  const out = [];
  for (const p of plan) {
    const entry = byIdx.get(p.idx);
    if (!entry) continue;
    const titleZh = p.wantTitle ? entry.title_zh : "";
    const summaryZh = p.wantSummary ? entry.one_liner : "";
    if (!titleZh && !summaryZh) continue;
    out.push({
      id: p.id,
      title_zh: titleZh,
      one_liner: summaryZh,
      dev_score: 0,
      tags: [],
      action_hint: "",
    });
  }
  return out;
}

async function translateBatchText(text, { fetchFn = fetch } = {}) {
  const res = await fetchFn(TRANSLATE_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      "User-Agent": DEFAULT_UA,
      Accept: "application/json",
    },
    body: `q=${encodeURIComponent(text)}`,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!res.ok) {
    const err = new Error(`Translate HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  const data = await res.json();
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error("Invalid translation response structure");
  }
  return data[0]
    .map((seg) => (Array.isArray(seg) ? String(seg[0] || "") : ""))
    .join("");
}

function splitIntoSafeChunks(items) {
  const chunks = [];
  let current = [];
  let currentChars = 0;

  for (const it of items) {
    const estChars =
      Math.min(200, String(it.title || "").length) +
      Math.min(320, String(it.summary || "").length) +
      24;
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_ITEMS || currentChars + estChars > MAX_BATCH_CHARS)
    ) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(it);
    currentChars += estChars;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Translate pending English intel items (official / github / forum) into Chinese
 * using lightweight free translation (zero API key, zero AI model quota).
 */
export async function summarizePendingIntel({
  tab = "",
  maxItems = 48,
  includeFallback = false,
  concurrency = MAX_CONCURRENCY,
  fetchFn = fetch,
  onProgress = null,
} = {}) {
  if (runningPromise) {
    // If another tab or manual retry is explicitly requested while a background
    // job is running for a different tab, wait for the in-flight wave and then
    // run for the requested tab instead of silently returning the other tab's result.
    if (tab && runningTab && tab !== runningTab) {
      await runningPromise.catch(() => {});
    } else {
      return runningPromise;
    }
  }
  if (runningPromise) {
    return runningPromise;
  }

  const run = async () => {
    const tabs = tab && TARGET_TABS.includes(tab) ? [tab] : TARGET_TABS;
    const effectiveMax = Math.max(1, Number(maxItems || 48));
    const candidates = listIntelItemsNeedingSummary({
      tabs,
      limit: Math.max(MAX_BATCH_ITEMS, Math.min(200, effectiveMax * 2)),
      includeFallback: Boolean(includeFallback),
    });

    const skipIds = [];
    const needItems = [];
    for (const it of candidates) {
      if (needsChineseSummary(it)) {
        needItems.push(it);
      } else if (it.process_status === "pending") {
        skipIds.push(it.id);
      }
    }
    if (skipIds.length > 0) {
      markIntelItemsProcessStatus(skipIds, "skipped");
    }

    const todayKey = toLocalDayKey(new Date().toISOString());
    const statsBefore = getIntelSummaryStats(todayKey);
    const dailyLimit = getDailyTranslateLimit();
    const budgetLeft = Math.max(0, dailyLimit - statsBefore.today_summarized);

    if (budgetLeft <= 0) {
      const status = await getSummarizerStatus();
      return {
        ok: true,
        reason: "daily_limit_reached",
        summarized: 0,
        skipped_chinese: skipIds.length,
        status,
      };
    }

    const toProcess = needItems.slice(0, Math.min(budgetLeft, effectiveMax));
    if (toProcess.length === 0) {
      lastRunAt = new Date().toISOString();
      const status = await getSummarizerStatus();
      return {
        ok: true,
        summarized: 0,
        skipped_chinese: skipIds.length,
        status,
      };
    }

    const chunks = splitIntoSafeChunks(toProcess);
    let totalTranslated = 0;
    let totalFallback = 0;
    let rateLimitedOrAborted = false;
    let nextChunkIdx = 0;
    const workerCount = Math.max(1, Math.min(Number(concurrency) || MAX_CONCURRENCY, chunks.length));

    const worker = async () => {
      while (true) {
        if (rateLimitedOrAborted) return;
        const idx = nextChunkIdx;
        nextChunkIdx += 1;
        if (idx >= chunks.length) return;

        const chunk = chunks[idx];
        const { text, plan } = buildTranslationBatch(chunk);
        if (!text || plan.length === 0) continue;

        try {
          const translatedRaw = await translateBatchText(text, { fetchFn });
          const parsed = parseTranslatedBatch(translatedRaw, plan);
          if (parsed.length > 0) {
            applyIntelSummaries(parsed);
            totalTranslated += parsed.length;
          }
          const matchedIds = new Set(parsed.map((x) => x.id));
          const missedIds = chunk.filter((x) => !matchedIds.has(x.id)).map((x) => x.id);
          if (missedIds.length > 0) {
            markIntelItemsProcessStatus(missedIds, "fallback");
            totalFallback += missedIds.length;
          }
          lastError = "";
          degradedUntil = 0;
          if (parsed.length > 0 && typeof onProgress === "function") {
            try {
              onProgress({ summarized: totalTranslated, batch_size: parsed.length, chunk_index: idx, total_chunks: chunks.length });
            } catch {}
          }
        } catch (err) {
          markIntelItemsProcessStatus(chunk.map((x) => x.id), "fallback");
          totalFallback += chunk.length;
          lastError = err?.message || "免费翻译请求失败";
          degradedUntil = Date.now() + FALLBACK_COOLDOWN_MS;
          if (err?.status === 429 || err?.status === 403 || err?.name === "TimeoutError" || err?.name === "AbortError") {
            rateLimitedOrAborted = true;
            return;
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    lastRunAt = new Date().toISOString();
    const status = await getSummarizerStatus();
    return {
      ok: totalTranslated > 0 || !lastError,
      mode: "free_translate",
      summarized: totalTranslated,
      fallback: totalFallback,
      skipped_chinese: skipIds.length,
      error: lastError || undefined,
      status,
    };
  };

  runningTab = tab || "";
  runningPromise = run().finally(() => {
    runningPromise = null;
    runningTab = "";
  });
  return runningPromise;
}

/**
 * Non-blocking background translation trigger called after news sync or tab switch.
 */
export function triggerBackgroundSummarize({ tab = "", maxItems = 40, fetchFn = fetch, onDone = null } = {}) {
  if (process.env.MAC_MCP_DISABLE_AUTO_TRANSLATE === "1") return false;
  if (runningPromise) return false;
  if (degradedUntil > Date.now()) return false;

  let notifiedCount = 0;
  summarizePendingIntel({
    tab,
    maxItems,
    includeFallback: false,
    fetchFn,
    onProgress: (prog) => {
      if (prog && prog.batch_size > 0 && typeof onDone === "function") {
        notifiedCount = prog.summarized || notifiedCount + prog.batch_size;
        onDone({ summarized: prog.summarized, batch_size: prog.batch_size, partial: true });
      }
    },
  })
    .then((res) => {
      if (res && res.summarized > notifiedCount && typeof onDone === "function") {
        onDone(res);
      }
    })
    .catch(() => {
      // non-fatal background work
    });
  return true;
}
