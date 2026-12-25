import { homeDir } from "../platform.js";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  countIntelItems,
  getIntelItemById,
  getLatestIntelDailyBrief,
  listIntelFeed,
  pruneOldIntelItems,
  updateIntelItemState,
  upsertIntelDailyBrief,
  upsertIntelItems,
} from "./db.js";
import {
  buildSafeAskPrompt,
  normalizeCanonicalUrl,
  parsePublishedIso,
  toLocalDayKey,
} from "./intel_sanitizer.js";
import {
  getSummarizerStatus,
  triggerBackgroundSummarize,
} from "./intel_summarizer.js";

const DEFAULT_CACHE_PATH = path.join(homeDir(), ".gemini-cooperation", "news-cache.json");

const SECTION_TTL_MS = {
  aihot: 5 * 60_000,      // 5 min (AIHOT s-maxage >= 60s)
  resets: 5 * 60_000,     // 5 min
  releases: 10 * 60_000,  // 10 min (global flagship AI labs official feeds & model releases)
  metrics: 15 * 60_000,   // 15 min (HF Papers, GitHub AI, HN AI, Show HN, Forums/Blogs)
};

const REQUEST_TIMEOUT_MS = 12_000;
const README_CACHE_TTL_MS = 24 * 3600_000;
const DEFAULT_UA = "GeminiCooperation/1.6 (+https://github.com/local/mac-mcp-server)";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const httpsHost = (...parts) => `https://${parts.join(".")}`;
const RSS_MIRROR_BASE = `${httpsHost("raw", "githubusercontent", "com")}/Olshansk/rss-feeds/main/feeds`;
const HF_MODELS_BASE = `${httpsHost("huggingface", "co")}/api/models`;
const GH_REPOS_BASE = `${httpsHost("api", "github", "com")}/repos`;

const URLS = {
  aihotHotTopics: "https://aihot.news/api/v1/hot-topics",
  aihotItems: "https://aihot.news/api/v1/items?limit=24",
  aihotDaily: "https://aihot.news/api/v1/dailies/latest",
  aihotResetAgy: "https://aihot.news/api/v1/antigravity-resets/recent",
  aihotResetCodex: "https://aihot.news/api/v1/codex-resets/recent",
  aihotResetClaude: "https://aihot.news/api/v1/claude-resets/recent",
  agyChangelogMd: "https://antigravity.google/docs/changelog.md",
  geminiApiChangelogMd: "https://aistudio.google.com/docs/changelog.md",
  geminiAppReleaseNotes: "https://gemini.google/us/release-notes/?hl=en",
  googleAiBlogRss: "https://blog.google/innovation-and-ai/technology/ai/rss/",
  deepMindBlogRss: "https://deepmind.google/blog/rss.xml",
  openaiNewsRss: "https://openai.com/news/rss.xml",
  openaiDevRss: `${RSS_MIRROR_BASE}/feed_openai_developer.xml`,
  openaiResearchRss: `${RSS_MIRROR_BASE}/feed_openai_research.xml`,
  openaiEngRss: `${RSS_MIRROR_BASE}/feed_openai_engineering.xml`,
  openaiCodexReleases: `${GH_REPOS_BASE}/openai/codex/releases?per_page=5`,
  anthropicNewsRss: `${RSS_MIRROR_BASE}/feed_anthropic_news.xml`,
  anthropicResearchRss: `${RSS_MIRROR_BASE}/feed_anthropic_research.xml`,
  anthropicEngRss: `${RSS_MIRROR_BASE}/feed_anthropic_engineering.xml`,
  claudeChangelogRss: `${RSS_MIRROR_BASE}/feed_claude_changelog.xml`,
  claudeCodeReleases: `${GH_REPOS_BASE}/anthropics/claude-code/releases?per_page=5`,
  deepseekUpdatesHtml: `${httpsHost("api-docs", "deepseek", "com")}/zh-cn/updates/`,
  kimiBlogHtml: `${httpsHost("www", "kimi", "com")}/blog`,
  zhipuReleasesHtml: `${httpsHost("docs", "z", "ai")}/release-notes/new-released`,
  minimaxReleasesHtml: `${httpsHost("platform", "minimax", "io")}/docs/release-notes/models`,
  seedBlogHtml: `${httpsHost("seed", "bytedance", "com")}/en/blog_list/foundation`,
  qwenBlogRss: `${httpsHost("qwenlm", "github", "io")}/blog/index.xml`,
  xaiNewsRss: `${RSS_MIRROR_BASE}/feed_xainews.xml`,
  metaAiBlogRss: `${RSS_MIRROR_BASE}/feed_meta_ai.xml`,
  metaEngAiRss: `${httpsHost("engineering", "fb", "com")}/category/ai-research/feed/`,
  mistralNewsRss: `${RSS_MIRROR_BASE}/feed_mistral.xml`,
  cohereBlogRss: `${RSS_MIRROR_BASE}/feed_cohere.xml`,
  appleMlRss: `${httpsHost("machinelearning", "apple", "com")}/rss.xml`,
  awsMlRss: `${httpsHost("aws", "amazon", "com")}/blogs/machine-learning/feed/`,
  nvidiaAiRss: `${httpsHost("blogs", "nvidia", "com")}/blog/category/deep-learning/feed/`,
  msResearchRss: `${httpsHost("www", "microsoft", "com")}/en-us/research/feed/`,
  groqBlogRss: `${RSS_MIRROR_BASE}/feed_groq.xml`,
  perplexityBlogRss: `${RSS_MIRROR_BASE}/feed_perplexity_hub.xml`,
  ollamaBlogRss: `${RSS_MIRROR_BASE}/feed_ollama.xml`,
  cursorBlogRss: `${RSS_MIRROR_BASE}/feed_cursor.xml`,
  windsurfChangelogRss: `${RSS_MIRROR_BASE}/feed_windsurf_changelog.xml`,
  hfBlogRss: "https://huggingface.co/blog/feed.xml",
  hfDailyPapers: "https://huggingface.co/api/daily_papers?limit=15",
  hnSearchBase: "https://hn.algolia.com/api/v1/search",
  githubSearchBase: "https://api.github.com/search/repositories",
  lobstersAiRss: "https://lobste.rs/t/ai.rss",
  simonWillisonAtom: "https://simonwillison.net/atom/everything/",
};

const HF_OFFICIAL_ORGS = [
  { key: "hf_org_google", author: "google", subGroup: "google_blog", sourceName: "Google / Gemma · HF 首发", label: "Google HF 权重库" },
  { key: "hf_org_deepseek", author: "deepseek-ai", subGroup: "deepseek", sourceName: "DeepSeek · HF 模型首发", label: "DeepSeek HF 权重库" },
  { key: "hf_org_qwen", author: "Qwen", subGroup: "qwen", sourceName: "Qwen 通义 · HF 模型首发", label: "Qwen HF 权重库" },
  { key: "hf_org_moonshot", author: "moonshotai", subGroup: "kimi", sourceName: "Kimi (月之暗面) · HF 首发", label: "Kimi HF 权重库" },
  { key: "hf_org_zai", author: "zai-org", subGroup: "glm", sourceName: "智谱 GLM · HF 模型首发", label: "智谱 GLM HF 权重库" },
  { key: "hf_org_minimax", author: "MiniMaxAI", subGroup: "minimax", sourceName: "MiniMax · HF 模型首发", label: "MiniMax HF 权重库" },
  { key: "hf_org_bytedance", author: "ByteDance-Seed", subGroup: "seed", sourceName: "豆包 Seed · HF 模型首发", label: "豆包 Seed HF 权重库" },
  { key: "hf_org_tencent", author: "tencent", subGroup: "cn_models", sourceName: "腾讯混元 · HF 模型首发", label: "腾讯 HF 权重库" },
  { key: "hf_org_baidu", author: "baidu", subGroup: "cn_models", sourceName: "百度文心 · HF 模型首发", label: "百度 HF 权重库" },
  { key: "hf_org_meituan", author: "meituan-longcat", subGroup: "cn_models", sourceName: "美团 LongCat · HF 首发", label: "美团 LongCat HF 库" },
  { key: "hf_org_stepfun", author: "stepfun-ai", subGroup: "cn_models", sourceName: "阶跃星辰 Step · HF 首发", label: "阶跃星辰 HF 权重库" },
  { key: "hf_org_openbmb", author: "openbmb", subGroup: "cn_models", sourceName: "面壁 MiniCPM · HF 首发", label: "面壁 MiniCPM HF 库" },
  { key: "hf_org_internlm", author: "internlm", subGroup: "cn_models", sourceName: "书生 InternLM · HF 首发", label: "书生 InternLM HF 库" },
  { key: "hf_org_xiaomi", author: "XiaomiMiMo", subGroup: "cn_models", sourceName: "小米 MiMo · HF 首发", label: "小米 MiMo HF 权重库" },
  { key: "hf_org_meta", author: "meta-llama", subGroup: "meta", sourceName: "Meta Llama · HF 模型首发", label: "Meta Llama HF 权重库" },
  { key: "hf_org_mistral", author: "mistralai", subGroup: "mistral", sourceName: "Mistral · HF 模型首发", label: "Mistral HF 权重库" },
  { key: "hf_org_xai", author: "xai-org", subGroup: "xai", sourceName: "xAI Grok · HF 模型首发", label: "xAI HF 权重库" },
  { key: "hf_org_cohere", author: "CohereLabs", subGroup: "global_labs", sourceName: "Cohere Labs · HF 首发", label: "Cohere HF 权重库" },
  { key: "hf_org_allenai", author: "allenai", subGroup: "global_labs", sourceName: "AllenAI (OLMo) · HF 首发", label: "AllenAI HF 权重库" },
  { key: "hf_org_bfl", author: "black-forest-labs", subGroup: "global_labs", sourceName: "FLUX (BFL) · HF 首发", label: "FLUX (BFL) HF 权重库" },
  { key: "hf_org_ibm", author: "ibm-granite", subGroup: "global_labs", sourceName: "IBM Granite · HF 首发", label: "IBM Granite HF 权重库" },
  { key: "hf_org_liquid", author: "LiquidAI", subGroup: "global_labs", sourceName: "LiquidAI · HF 首发", label: "LiquidAI HF 权重库" },
  { key: "hf_org_nous", author: "NousResearch", subGroup: "global_labs", sourceName: "NousResearch · HF 首发", label: "NousResearch HF 权重库" },
  { key: "hf_org_apple", author: "apple", subGroup: "ecosystem", sourceName: "Apple ML · HF 权重首发", label: "Apple HF 权重库" },
  { key: "hf_org_microsoft", author: "microsoft", subGroup: "ecosystem", sourceName: "Microsoft Phi · HF 首发", label: "Microsoft HF 权重库" },
];

let memoryCache = null;
const readmeCache = new Map();
let lastPruneAt = 0;
let bgNewsSyncInFlight = null;

function getCachePath() {
  return process.env.MAC_MCP_NEWS_CACHE_PATH?.trim() || DEFAULT_CACHE_PATH;
}

function loadDiskCache() {
  const cachePath = getCachePath();
  if (memoryCache && memoryCache.__path === cachePath) {
    return memoryCache;
  }
  try {
    const raw = fs.readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      memoryCache = {
        __path: cachePath,
        sections: parsed.sections && typeof parsed.sections === "object" ? parsed.sections : {},
      };
      return memoryCache;
    }
  } catch {
    // ignore missing/corrupt cache
  }
  memoryCache = { __path: cachePath, sections: {} };
  return memoryCache;
}

async function saveDiskCache(cacheObj) {
  const cachePath = getCachePath();
  try {
    await fsp.mkdir(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.tmp.${process.pid}`;
    const payload = JSON.stringify({ sections: cacheObj.sections || {} }, null, 2);
    await fsp.writeFile(tmpPath, payload, "utf8");
    await fsp.rename(tmpPath, cachePath);
  } catch {
    // best effort disk persistence
  }
}

export function clearNewsCacheForTest() {
  memoryCache = null;
  readmeCache.clear();
  bgNewsSyncInFlight = null;
}

export function decodeHtmlEntities(input) {
  if (!input) return "";
  return String(input)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\u00a0/g, " ");
}

export function stripHtml(html) {
  if (!html) return "";
  const cleanTags = (s) =>
    String(s)
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6])>/gi, " ")
      .replace(/<[^>]+>/g, " ");
  const firstPass = decodeHtmlEntities(cleanTags(html));
  return decodeHtmlEntities(cleanTags(firstPass))
    .replace(/\s+/g, " ")
    .trim();
}

function cleanMarkdownInline(md) {
  if (!md) return "";
  return String(md)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\{%[^%]*%\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(str, maxLen = 240) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1).trim()}…`;
}

function getGithubAuthHeaders() {
  const token = String(process.env.GITHUB_TOKEN || process.env.MAC_MCP_GITHUB_TOKEN || "").trim();
  const base = { Accept: "application/vnd.github+json" };
  if (token) {
    base.Authorization = `Bearer ${token}`;
  }
  return base;
}

async function fetchWithRetry(url, { fetchFn = fetch, headers = {}, retries = 1, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchFn(url, {
        headers: {
          "User-Agent": DEFAULT_UA,
          Accept: "*/*",
          ...headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} (${url})`);
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }
  throw lastErr;
}

async function fetchJson(url, opts = {}) {
  const res = await fetchWithRetry(url, {
    ...opts,
    headers: { Accept: "application/json", ...(opts.headers || {}) },
  });
  return res.json();
}

async function fetchText(url, opts = {}) {
  const res = await fetchWithRetry(url, opts);
  return res.text();
}

/**
 * Parse https://antigravity.google/docs/changelog.md into structured surface releases.
 */
export function parseAntigravityChangelogMd(md, { maxPerSurface = 5, maxTotal = 20 } = {}) {
  const lines = String(md || "").split(/\r?\n/);
  const surfaces = [];
  let currentSurface = null;
  let currentRelease = null;
  let bodyLines = [];

  const flushRelease = () => {
    if (!currentRelease || !currentSurface) return;
    const rawBody = bodyLines
      .map((l) => l.trim())
      .filter((l) => l && l !== "Latest" && !/^!\[/.test(l))
      .join(" ");
    currentRelease.summary = truncate(cleanMarkdownInline(rawBody), 240);
    if (!currentRelease.title) {
      currentRelease.title = currentRelease.version
        ? `${currentSurface.name} ${currentRelease.version}`
        : currentSurface.name;
    }
    currentSurface.items.push(currentRelease);
    currentRelease = null;
    bodyLines = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      flushRelease();
      currentSurface = { name: cleanMarkdownInline(h2[1]), items: [] };
      surfaces.push(currentSurface);
      continue;
    }
    if (!currentSurface) continue;

    const verLink = line.match(/^###\s+\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/);
    const verPlain = !verLink ? line.match(/^###\s+(v?\d+\.\d+(?:\.\d+)*(?:-[^\s]+)?)$/) : null;
    if (verLink || verPlain) {
      flushRelease();
      const version = (verLink ? verLink[1] : verPlain[1]).trim();
      const relHref = verLink ? verLink[2] : "";
      const url = relHref
        ? relHref.startsWith("http")
          ? relHref
          : `https://antigravity.google${relHref.startsWith("/") ? "" : "/"}${relHref}`
        : "https://antigravity.google/docs/changelog";
      currentRelease = {
        product: "antigravity",
        surface: currentSurface.name,
        version,
        date: "",
        title: "",
        summary: "",
        url,
      };
      bodyLines = [];
      continue;
    }

    if (!currentRelease) continue;

    if (!currentRelease.date && /^[A-Z][a-z]+\s+\d{1,2},\s+20\d{2}$/.test(line)) {
      currentRelease.date = line;
      continue;
    }

    const subH3 = line.match(/^###\s+(.+)$/);
    if (subH3 && !currentRelease.title) {
      currentRelease.title = cleanMarkdownInline(subH3[1]);
      continue;
    }

    if (line && line !== "Latest" && !line.startsWith("<")) {
      bodyLines.push(line);
    }
  }
  flushRelease();

  const out = [];
  const surfaceSummary = [];
  for (const s of surfaces) {
    const sliced = s.items.slice(0, maxPerSurface);
    if (sliced.length) {
      surfaceSummary.push({
        surface: s.name,
        latest_version: sliced[0].version,
        latest_date: sliced[0].date,
        url: sliced[0].url || "https://antigravity.google/docs/changelog",
        title: sliced[0].title || `${s.name} ${sliced[0].version || ""}`.trim(),
        count: sliced.length,
      });
      for (const item of sliced) {
        out.push(item);
      }
    }
  }

  const indexed = out.map((item, idx) => ({
    item,
    idx,
    ts: item.date ? Date.parse(item.date) || 0 : 0,
  }));
  indexed.sort((a, b) => (b.ts - a.ts) || (a.idx - b.idx));

  return {
    surfaces: surfaceSummary,
    items: indexed.slice(0, maxTotal).map((x) => x.item),
  };
}

/**
 * Parse https://aistudio.google.com/docs/changelog.md into dated Gemini API updates.
 */
export function parseGeminiApiChangelogMd(md, { maxItems = 18 } = {}) {
  const lines = String(md || "").split(/\r?\n/);
  const items = [];
  let currentDate = "";
  let currentAnchor = "";
  let currentBullet = null;

  const flushBullet = () => {
    if (!currentBullet) return;
    const raw = currentBullet.join(" ").trim();
    if (raw) {
      const boldLead = raw.match(/^\*\*([^*]+)\*\*\s*:?\s*([\s\S]*)$/);
      const firstLinkMatch = raw.match(/\[[^\]]+\]\(([^)\s]+)\)/);
      let url = `https://aistudio.google.com/docs/changelog${currentAnchor ? `#${currentAnchor}` : ""}`;
      if (firstLinkMatch && firstLinkMatch[1]) {
        const href = firstLinkMatch[1];
        if (href.startsWith("http")) url = href;
        else if (href.startsWith("/")) url = `https://aistudio.google.com${href}`;
      }
      const title = boldLead
        ? cleanMarkdownInline(boldLead[1])
        : truncate(cleanMarkdownInline(raw), 96);
      const summary = boldLead
        ? truncate(cleanMarkdownInline(boldLead[2]), 240)
        : truncate(cleanMarkdownInline(raw), 240);

      items.push({
        product: "gemini_api",
        surface: "Gemini API",
        version: "",
        date: currentDate,
        title,
        summary,
        url,
      });
    }
    currentBullet = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const h2 = trimmed.match(/^##\s+([A-Z][a-z]+\s+\d{1,2},\s+20\d{2})(?:\s+\{%\s*id="([^"]+)"\s*%\})?/);
    if (h2) {
      flushBullet();
      currentDate = h2[1].trim();
      currentAnchor = (h2[2] || "").trim();
      continue;
    }
    if (!currentDate) continue;

    if (/^[-*]\s+/.test(trimmed)) {
      flushBullet();
      currentBullet = [trimmed.replace(/^[-*]\s+/, "")];
    } else if (currentBullet && trimmed) {
      if (trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
        flushBullet();
      } else {
        currentBullet.push(trimmed);
      }
    } else if (!trimmed && currentBullet) {
      flushBullet();
    }
    if (items.length >= maxItems) break;
  }
  flushBullet();

  return items.slice(0, maxItems);
}

/**
 * Parse Kimi official research blog HTML (www.kimi.com/blog).
 */
export function parseKimiBlogHtml(html, { maxItems = 10 } = {}) {
  const src = String(html || "");
  const items = [];
  const seen = new Set();
  const baseUrl = `${httpsHost("www", "kimi", "com")}`;
  // Collect title -> href mapping from blog links
  const hrefByTitle = new Map();
  const linkRe = /<a\b[^>]*href="(\/(?:zh-cn|en)?\/?blog\/[a-zA-Z0-9_-]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let lm;
  while ((lm = linkRe.exec(src)) !== null) {
    const href = lm[1].startsWith("http") ? lm[1] : `${baseUrl}${lm[1]}`;
    const txt = stripHtml(lm[2]).replace(/\s+/g, " ").trim();
    if (txt && !hrefByTitle.has(txt.toLowerCase())) {
      hrefByTitle.set(txt.toLowerCase(), href);
    }
  }
  const cardRe = /<h2[^>]*card-title[^>]*>([\s\S]*?)<\/h2>[\s\S]{0,240}?<p[^>]*card-date[^>]*>([\s\S]*?)<\/p>/gi;
  let cm;
  while ((cm = cardRe.exec(src)) !== null) {
    const title = stripHtml(cm[1]).replace(/\s+/g, " ").trim();
    const dateStr = stripHtml(cm[2]).replace(/\s+/g, " ").trim();
    if (!title || seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    const url = hrefByTitle.get(title.toLowerCase()) || `${baseUrl}/blog`;
    items.push({
      source: "Kimi 官方博客",
      date: dateStr,
      published_at: parsePublishedIso(dateStr),
      title,
      summary: "",
      url,
    });
    if (items.length >= maxItems) break;
  }
  return items;
}

/**
 * Parse Zhipu Z.AI official release notes HTML (docs.z.ai/release-notes/new-released).
 */
export function parseZhipuReleasesHtml(html, { maxItems = 10 } = {}) {
  const src = String(html || "");
  const items = [];
  const baseUrl = `${httpsHost("docs", "z", "ai")}/release-notes/new-released`;
  const labels = [...src.matchAll(/data-component-part="update-label"[^>]*>([\s\S]*?)<\//gi)].map((m) => stripHtml(m[1]).trim());
  const descs = [...src.matchAll(/data-component-part="update-description"[^>]*>([\s\S]*?)<\/div>/gi)].map((m) => stripHtml(m[1]).replace(/\s+/g, " ").trim());
  const count = Math.min(labels.length, descs.length);
  for (let i = 0; i < count && items.length < maxItems; i++) {
    const dateStr = labels[i];
    const title = descs[i];
    if (!title) continue;
    items.push({
      source: "智谱 GLM 官方更新",
      date: dateStr,
      published_at: parsePublishedIso(dateStr),
      title: /^GLM/i.test(title) ? `${title} 发布` : title,
      summary: "",
      url: `${baseUrl}#${encodeURIComponent(title.toLowerCase().replace(/\s+/g, "-"))}`,
    });
  }
  return items;
}

/**
 * Parse MiniMax official model release notes HTML (platform.minimax.io/docs/release-notes/models).
 */
export function parseMiniMaxReleasesHtml(html, { maxItems = 10 } = {}) {
  const src = String(html || "");
  const items = [];
  const seen = new Set();
  const baseUrl = `${httpsHost("platform", "minimax", "io")}/docs/release-notes/models`;
  const hRe = /<h([23])\b[^>]*?(?:id="([^"]+)")?[^>]*>([\s\S]*?)<\/h\1>([\s\S]{0,600})/gi;
  let m;
  while ((m = hRe.exec(src)) !== null) {
    const anchor = (m[2] || "").trim();
    const title = stripHtml(m[3]).replace(/\s+/g, " ").trim();
    if (!title || /^(Documentation Index|On this page|Overview|Models)$/i.test(title)) continue;
    if (seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    const afterText = stripHtml(m[4]).replace(/\s+/g, " ").trim();
    const dateMatch = afterText.match(/(20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d{2})/i);
    const dateStr = dateMatch ? dateMatch[1] : "";
    items.push({
      source: "MiniMax 官方发布",
      date: dateStr,
      published_at: dateStr ? parsePublishedIso(dateStr) : undefined,
      title,
      summary: truncate(afterText, 200),
      url: anchor ? `${baseUrl}#${anchor}` : baseUrl,
    });
    if (items.length >= maxItems) break;
  }
  return items;
}

/**
 * Parse ByteDance Seed official blog list HTML (seed.bytedance.com/en/blog_list/foundation).
 */
export function parseSeedBlogHtml(html, { maxItems = 10 } = {}) {
  const src = String(html || "");
  const items = [];
  const seen = new Set();
  const baseUrl = `${httpsHost("seed", "bytedance", "com")}/en/blog_list/foundation`;
  const rowRe = /((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},\s+20\d{2})<\/span>[\s\S]{0,360}?<div[^>]*flex min-w-0 flex-col[^>]*><span[^>]*>([\s\S]*?)<\/span>(?:<span[^>]*>([\s\S]*?)<\/span>)?/gi;
  let m;
  while ((m = rowRe.exec(src)) !== null) {
    const dateStr = stripHtml(m[1]).trim();
    const title = stripHtml(m[2]).replace(/\s+/g, " ").trim();
    const summary = truncate(stripHtml(m[3] || "").replace(/\s+/g, " ").trim(), 220);
    if (!title || seen.has(title.toLowerCase())) continue;
    seen.add(title.toLowerCase());
    items.push({
      source: "豆包 Seed 官方博客",
      date: dateStr,
      published_at: parsePublishedIso(dateStr),
      title,
      summary,
      url: baseUrl,
    });
    if (items.length >= maxItems) break;
  }
  return items;
}

/**
 * Parse https://gemini.google/us/release-notes/?hl=en HTML into Gemini App release cards.
 */
export function parseGeminiAppReleaseNotesHtml(html, { maxItems = 14 } = {}) {
  const src = String(html || "");
  const items = [];
  const cardParts = src.split(/<div[^>]+class="[^"]*_releaseNoteCard_[^"]*"[^>]*>/i).slice(1);

  for (const part of cardParts) {
    const dateMatch = part.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    const date = dateMatch ? stripHtml(dateMatch[1]) : "";
    if (!date) continue;

    const featureRe = /<h3[^>]*_featureTitle_[^>]*>([\s\S]*?)<\/h3>([\s\S]*?)(?=<h3[^>]*_featureTitle_|<\/div>\s*<\/div>\s*<div[^>]+class="[^"]*_releaseNoteCard_|$)/gi;
    let m;
    let foundFeature = false;
    while ((m = featureRe.exec(part)) !== null) {
      foundFeature = true;
      const title = stripHtml(m[1]);
      const bulletsHtml = m[2] || "";
      const firstBody = bulletsHtml.match(/<div[^>]*_featureBulletBody_[^>]*>([\s\S]*?)<\/div>/i);
      const summary = truncate(stripHtml(firstBody ? firstBody[1] : bulletsHtml), 240);
      if (title) {
        items.push({
          product: "gemini_app",
          surface: "Gemini App",
          version: "",
          date,
          title,
          summary,
          url: "https://gemini.google/us/release-notes/?hl=en",
        });
      }
      if (items.length >= maxItems) break;
    }

    if (!foundFeature) {
      const cardBody = part.match(/<div[^>]*_releaseNoteCardBody_[^>]*>([\s\S]*?)<\/div>/i);
      const text = stripHtml(cardBody ? cardBody[1] : "");
      if (text) {
        items.push({
          product: "gemini_app",
          surface: "Gemini App",
          version: "",
          date,
          title: truncate(text, 96),
          summary: truncate(text, 240),
          url: "https://gemini.google/us/release-notes/?hl=en",
        });
      }
    }
    if (items.length >= maxItems) break;
  }

  return items.slice(0, maxItems);
}



/**
 * Parse standard RSS 2.0 / Atom XML feeds (Google AI Blog, DeepMind, OpenAI, HF Blog, Lobsters, Simon Willison).
 */
export function parseRssXml(xml, sourceName, { maxItems = 10 } = {}) {
  const src = String(xml || "");
  const items = [];
  const blocks = src.match(/<item\b[\s\S]*?<\/item>/gi) || src.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];

  const getTag = (block, tag) => {
    const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
    return m ? m[1] : "";
  };

  for (const block of blocks) {
    const title = stripHtml(getTag(block, "title"));
    let link = stripHtml(getTag(block, "link"));
    if (!link) {
      const altMatch = block.match(/<link[^>]+rel="alternate"[^>]+href="([^"]+)"/i);
      const hrefMatch = altMatch || block.match(/<link[^>]+href="([^"]+)"/i);
      if (hrefMatch) link = decodeHtmlEntities(hrefMatch[1]);
    }
    const commentsLink = stripHtml(getTag(block, "comments"));
    const descRaw = getTag(block, "description") || getTag(block, "summary") || getTag(block, "content");
    const summary = truncate(stripHtml(descRaw), 220);
    const pubDate = stripHtml(getTag(block, "pubDate") || getTag(block, "updated") || getTag(block, "published"));
    let publishedAt = "";
    if (pubDate) {
      const parsed = Date.parse(pubDate);
      publishedAt = Number.isFinite(parsed) ? new Date(parsed).toISOString() : pubDate;
    }

    if (title && link) {
      items.push({
        source: sourceName,
        title,
        summary,
        url: link,
        comments_url: commentsLink || "",
        published_at: publishedAt,
      });
    }
    if (items.length >= maxItems) break;
  }

  return items;
}

/**
 * Parse DeepSeek official Docusaurus changelog HTML (api-docs.deepseek.com/zh-cn/updates/).
 */
export function parseDeepSeekUpdatesHtml(html, { maxItems = 10 } = {}) {
  const src = String(html || "");
  const items = [];
  const baseUrl = `${httpsHost("api-docs", "deepseek", "com")}/zh-cn/updates/`;
  const h2Parts = src.split(/<h2\b[^>]*>/i).slice(1);

  for (const part of h2Parts) {
    const h2End = part.indexOf("</h2>");
    if (h2End < 0) continue;
    const h2Text = stripHtml(part.slice(0, h2End)).replace(/[\u200B\uFEFF]/g, "").trim();
    const dateMatch = h2Text.match(/(20\d{2}-\d{2}-\d{2})/);
    if (!dateMatch) continue;
    const dateStr = dateMatch[1];
    const bodyAfterH2 = part.slice(h2End + 5);

    const h3Re = /<h3\b[^>]*?(?:id="([^"]+)")?[^>]*>([\s\S]*?)<\/h3>([\s\S]*?)(?=<h3\b|<hr\b|<footer\b|$)/gi;
    let m;
    let foundH3 = false;
    while ((m = h3Re.exec(bodyAfterH2)) !== null) {
      foundH3 = true;
      const anchor = (m[1] || "").trim();
      const title = stripHtml(m[2]).replace(/[\u200B\uFEFF]/g, "").trim();
      const paraMatch = m[3].match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const summary = truncate(stripHtml(paraMatch ? paraMatch[1] : m[3]), 240);
      if (title) {
        items.push({
          source: "DeepSeek 官方更新",
          date: dateStr,
          published_at: parsePublishedIso(dateStr),
          title,
          summary,
          url: anchor ? `${baseUrl}#${anchor}` : baseUrl,
        });
      }
      if (items.length >= maxItems) break;
    }

    if (!foundH3) {
      const paraMatch = bodyAfterH2.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      const summary = truncate(stripHtml(paraMatch ? paraMatch[1] : ""), 240);
      if (summary) {
        items.push({
          source: "DeepSeek 官方更新",
          date: dateStr,
          published_at: parsePublishedIso(dateStr),
          title: `DeepSeek 更新 (${dateStr})`,
          summary,
          url: baseUrl,
        });
      }
    }
    if (items.length >= maxItems) break;
  }

  return items.slice(0, maxItems);
}



/**
 * Parse GitHub Releases API JSON array (e.g. openai/codex, anthropics/claude-code).
 */
export function parseGithubReleasesJson(releases, { sourceName = "GitHub Release", subGroup = "openai", maxItems = 5 } = {}) {
  if (!Array.isArray(releases)) return [];
  const filtered = releases.filter((r) => r && !r.draft && (r.tag_name || r.name));
  const stables = filtered.filter((r) => !r.prerelease);
  const chosen = (stables.length >= 2 ? stables : filtered).slice(0, maxItems);

  return chosen.map((r) => {
    const version = String(r.tag_name || r.name || "").trim();
    const rawName = String(r.name || "").trim();
    const title = rawName && rawName !== version ? `${sourceName} ${version} — ${rawName}` : `${sourceName} ${version}`;
    const bodyText = cleanMarkdownInline(
      String(r.body || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^#{1,6}\s*$/.test(l))
        .slice(0, 6)
        .join(" "),
    );
    return {
      source: sourceName,
      sub_group: subGroup,
      version,
      title: truncate(title, 120),
      summary: truncate(bodyText, 220),
      url: String(r.html_url || ""),
      published_at: String(r.published_at || r.created_at || ""),
    };
  }).filter((x) => x.url);
}

/**
 * Parse Hugging Face official organization models JSON into model-drop announcements.
 */
export function parseHfOrgModelsJson(models, orgSpec, { maxItems = 4 } = {}) {
  if (!Array.isArray(models)) return [];
  return models
    .filter((m) => m && !m.private && (m.id || m.modelId))
    .slice(0, maxItems)
    .map((m) => {
      const modelId = String(m.id || m.modelId).trim();
      const tags = Array.isArray(m.tags) ? m.tags : [];
      const licenseTag = tags.find((t) => String(t).startsWith("license:"));
      const license = licenseTag ? String(licenseTag).replace(/^license:/, "").toUpperCase() : "";
      const pipeline = String(m.pipeline_tag || "").trim();
      const summaryParts = [];
      if (pipeline) summaryParts.push(`任务：${pipeline}`);
      if (license) summaryParts.push(`协议：${license}`);
      if (Number(m.downloads || 0) > 0) summaryParts.push(`下载：${Number(m.downloads).toLocaleString()}`);
      return {
        source: orgSpec.sourceName,
        sub_group: orgSpec.subGroup,
        model_id: modelId,
        title: `开源权重发布：${modelId}`,
        summary: summaryParts.join(" · ") || "官方 Hugging Face 仓库最新公开权重",
        url: `${httpsHost("huggingface", "co")}/${modelId}`,
        published_at: String(m.createdAt || m.lastModified || ""),
        likes: Number(m.likes || 0),
        downloads: Number(m.downloads || 0),
        pipeline_tag: pipeline,
      };
    });
}

function isRawUrlString(s) {
  return /^https?:\/\/\S+$/i.test(String(s || "").trim());
}

async function fetchAihotSection({ fetchFn }) {
  const status = {};
  const [hotRes, itemsRes, dailyRes] = await Promise.allSettled([
    fetchJson(URLS.aihotHotTopics, { fetchFn }),
    fetchJson(URLS.aihotItems, { fetchFn }),
    fetchJson(URLS.aihotDaily, { fetchFn }),
  ]);

  let hotTopics = [];
  if (hotRes.status === "fulfilled" && Array.isArray(hotRes.value?.items)) {
    status.aihot_hot = { ok: true, count: hotRes.value.items.length, tab: "hot", label: "AIHOT 多源热榜" };
    hotTopics = hotRes.value.items.map((it, idx) => ({
      rank: Number(it.rank || idx + 1),
      id: String(it.id || ""),
      story_id: String(it.storyPublicId || ""),
      title: String(it.title || "").trim(),
      source: String(it.source?.name || "AIHOT").trim(),
      source_count: Number(it.sourceCount || 0),
      signal_count: Number(it.signalCount || 0),
      participant_count: Number(it.participantCount || 0),
      source_names: Array.isArray(it.sourceNames) ? it.sourceNames.slice(0, 6) : [],
      url: String(it.links?.original || it.links?.story || it.links?.aihot || "https://aihot.news"),
      story_url: String(it.links?.story || it.links?.aihot || "https://aihot.news"),
      aihot_url: String(it.links?.aihot || "https://aihot.news"),
      published_at: String(it.publishedAt || it.updatedAt || ""),
    })).filter((x) => x.title);
  } else {
    status.aihot_hot = { ok: false, tab: "hot", label: "AIHOT 多源热榜", error: hotRes.reason?.message || "Invalid AIHOT hot-topics response" };
  }

  let items = [];
  if (itemsRes.status === "fulfilled" && Array.isArray(itemsRes.value?.items)) {
    status.aihot_items = { ok: true, count: itemsRes.value.items.length, tab: "hot", label: "AIHOT 精选快讯" };
    items = itemsRes.value.items.map((it) => ({
      id: String(it.id || ""),
      title: String(it.title || "").trim(),
      original_title: String(it.originalTitle || "").trim(),
      summary: truncate(String(it.summary || it.excerpt || "").trim(), 240),
      source: String(it.source?.name || "AIHOT").trim(),
      category: String(it.category || it.topic || "").trim(),
      published_at: String(it.publishedAt || it.createdAt || ""),
      url: String(it.links?.original || it.links?.aihot || "https://aihot.news"),
      aihot_url: String(it.links?.aihot || "https://aihot.news"),
    })).filter((x) => x.title && !isRawUrlString(x.title));
  } else {
    status.aihot_items = { ok: false, tab: "hot", label: "AIHOT 精选快讯", error: itemsRes.reason?.message || "Invalid AIHOT items response" };
  }

  let daily = null;
  if (dailyRes.status === "fulfilled" && dailyRes.value?.report) {
    const r = dailyRes.value.report;
    const rawSections = Array.isArray(r.sections) ? r.sections : [];
    const sections = rawSections
      .map((sec) => {
        const cleanItems = (Array.isArray(sec.items) ? sec.items : [])
          .map((item) => {
            const title = String(item.title || "").trim();
            const summary = String(item.summary || "").trim();
            const url = String(
              item.links?.original || item.links?.aihot || (isRawUrlString(title) ? title : r.links?.aihot || "https://aihot.news"),
            );
            return {
              title: isRawUrlString(title) ? (isRawUrlString(summary) ? "" : truncate(summary, 90)) : title,
              summary: isRawUrlString(summary) ? "" : truncate(summary, 200),
              url,
            };
          })
          .filter((x) => x.title);
        return { label: String(sec.label || "要闻"), items: cleanItems.slice(0, 6) };
      })
      .filter((sec) => sec.items.length > 0);

    daily = {
      date: String(r.date || ""),
      generated_at: String(r.generatedAt || ""),
      lead_title: String(r.lead?.title || "").trim(),
      lead_paragraph: String(r.lead?.leadParagraph || "").trim(),
      url: String(r.links?.aihot || "https://aihot.news"),
      sections,
    };
    status.aihot_daily = { ok: true, date: daily.date, tab: "hot", label: "AIHOT 每日日报" };
  } else {
    status.aihot_daily = { ok: false, tab: "hot", label: "AIHOT 每日日报", error: dailyRes.reason?.message || "Invalid AIHOT daily response" };
  }

  return {
    data: {
      hot_topics: hotTopics,
      items,
      daily,
      attribution: { name: "AIHOT", url: "https://aihot.news" },
    },
    status,
  };
}

function normalizeResetPlatform(platform, name, payload) {
  const rawEvents = Array.isArray(payload?.events) ? payload.events : [];
  const events = rawEvents.slice(0, 5).map((ev) => {
    const firstPost = Array.isArray(ev.posts) && ev.posts.length ? ev.posts[0] : null;
    const postUrl = firstPost?.url || (firstPost?.author && firstPost?.id ? `https://x.com/${firstPost.author}/status/${firstPost.id}` : "https://aihot.news");
    return {
      id: String(ev.id || ""),
      platform,
      platform_name: name,
      title: String(ev.title || `${name} 额度动态`).trim(),
      label: String(ev.displayLabel || ev.label || "额度重置").trim(),
      status: String(ev.status || ev.presentation?.status || "confirmed").trim(),
      audience: String(ev.presentation?.audienceZh || ev.scope || "").trim(),
      products: String(ev.presentation?.productsZh || "").trim(),
      summary: truncate(String(firstPost?.text || firstPost?.fullText || "").trim(), 180),
      author: String(firstPost?.author || "").trim(),
      created_at: String(ev.confirmedAt || ev.updatedAt || ev.createdAt || ""),
      url: postUrl,
    };
  });

  return {
    platform,
    name,
    checked_at: String(payload?.checkedAt || ""),
    today: String(payload?.today || ""),
    count: Number(payload?.count ?? events.length),
    monitor_status: String(payload?.monitor?.status || (events.length ? "active" : "healthy")),
    events,
  };
}

async function fetchResetsSection({ fetchFn }) {
  const status = {};
  const specs = [
    ["antigravity", "Antigravity", URLS.aihotResetAgy],
    ["codex", "Codex", URLS.aihotResetCodex],
    ["claude", "Claude", URLS.aihotResetClaude],
  ];
  const results = await Promise.allSettled(specs.map(([, , url]) => fetchJson(url, { fetchFn })));

  const platforms = [];
  const allEvents = [];
  for (let i = 0; i < specs.length; i += 1) {
    const [key, name] = specs[i];
    const r = results[i];
    if (r.status === "fulfilled" && r.value && typeof r.value === "object") {
      const normalized = normalizeResetPlatform(key, name, r.value);
      platforms.push(normalized);
      allEvents.push(...normalized.events);
      status[`reset_${key}`] = { ok: true, count: normalized.events.length, tab: "hot", label: `${name} 额度重置监控` };
    } else {
      platforms.push({
        platform: key,
        name,
        checked_at: "",
        today: "",
        count: 0,
        monitor_status: "error",
        events: [],
      });
      status[`reset_${key}`] = { ok: false, tab: "hot", label: `${name} 额度重置监控`, error: r.reason?.message || `Failed to load ${name} resets` };
    }
  }

  allEvents.sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));

  return {
    data: {
      platforms,
      recent_events: allEvents.slice(0, 10),
      attribution: { name: "AIHOT Reset Monitor", url: "https://aihot.news" },
    },
    status,
  };
}

async function fetchReleasesSection({ fetchFn }) {
  const status = {};
  const ghHeaders = getGithubAuthHeaders();

  const rssOfficialSpecs = [
    { key: "openai_dev", url: URLS.openaiDevRss, subGroup: "openai", sourceName: "OpenAI Dev Blog", label: "OpenAI 开发者博客", maxItems: 8 },
    { key: "openai_research", url: URLS.openaiResearchRss, subGroup: "openai", sourceName: "OpenAI Research", label: "OpenAI 研究博客", maxItems: 6 },
    { key: "openai_eng", url: URLS.openaiEngRss, subGroup: "openai", sourceName: "OpenAI Engineering", label: "OpenAI 工程博客", maxItems: 6 },
    { key: "anthropic_news", url: URLS.anthropicNewsRss, subGroup: "anthropic", sourceName: "Anthropic 官网", label: "Anthropic 官方动态", maxItems: 10 },
    { key: "anthropic_research", url: URLS.anthropicResearchRss, subGroup: "anthropic", sourceName: "Anthropic Research", label: "Anthropic 研究博客", maxItems: 6 },
    { key: "anthropic_eng", url: URLS.anthropicEngRss, subGroup: "anthropic", sourceName: "Anthropic Engineering", label: "Anthropic 工程博客", maxItems: 6 },
    { key: "claude_changelog", url: URLS.claudeChangelogRss, subGroup: "anthropic", sourceName: "Claude 官方更新日志", label: "Claude 更新日志", maxItems: 10 },
    { key: "qwen_blog", url: URLS.qwenBlogRss, subGroup: "qwen", sourceName: "Qwen 通义官方博客", label: "Qwen 通义博客", maxItems: 8 },
    { key: "xai_news", url: URLS.xaiNewsRss, subGroup: "xai", sourceName: "xAI / Grok 官网", label: "xAI 官方动态", maxItems: 8 },
    { key: "meta_ai_blog", url: URLS.metaAiBlogRss, subGroup: "meta", sourceName: "Meta AI 官网", label: "Meta AI 官方博客", maxItems: 8 },
    { key: "meta_eng_ai", url: URLS.metaEngAiRss, subGroup: "meta", sourceName: "Meta AI Engineering", label: "Meta AI 工程博客", maxItems: 6 },
    { key: "mistral_news", url: URLS.mistralNewsRss, subGroup: "mistral", sourceName: "Mistral AI 官网", label: "Mistral 官方动态", maxItems: 8 },
    { key: "cohere_blog", url: URLS.cohereBlogRss, subGroup: "global_labs", sourceName: "Cohere 官网", label: "Cohere 官方动态", maxItems: 6 },
    { key: "apple_ml", url: URLS.appleMlRss, subGroup: "ecosystem", sourceName: "Apple ML Research", label: "苹果 ML 研究博客", maxItems: 6 },
    { key: "aws_ml", url: URLS.awsMlRss, subGroup: "ecosystem", sourceName: "AWS ML Blog", label: "AWS 机器学习博客", maxItems: 6 },
    { key: "nvidia_ai", url: URLS.nvidiaAiRss, subGroup: "ecosystem", sourceName: "NVIDIA AI 官网", label: "NVIDIA AI 博客", maxItems: 6 },
    { key: "ms_research", url: URLS.msResearchRss, subGroup: "ecosystem", sourceName: "Microsoft Research", label: "微软研究院博客", maxItems: 6 },
    { key: "groq_blog", url: URLS.groqBlogRss, subGroup: "ecosystem", sourceName: "Groq 官网", label: "Groq 官方动态", maxItems: 6 },
    { key: "perplexity_blog", url: URLS.perplexityBlogRss, subGroup: "ecosystem", sourceName: "Perplexity 官网", label: "Perplexity 官方博客", maxItems: 6 },
    { key: "ollama_blog", url: URLS.ollamaBlogRss, subGroup: "ecosystem", sourceName: "Ollama 官方博客", label: "Ollama 官方博客", maxItems: 6 },
    { key: "cursor_blog", url: URLS.cursorBlogRss, subGroup: "ecosystem", sourceName: "Cursor 官方博客", label: "Cursor 官方博客", maxItems: 6 },
    { key: "windsurf_changelog", url: URLS.windsurfChangelogRss, subGroup: "ecosystem", sourceName: "Windsurf 更新日志", label: "Windsurf 更新日志", maxItems: 6 },
  ];

  const [
    agyRes,
    apiRes,
    appRes,
    gBlogRes,
    dmBlogRes,
    openaiRes,
    hfBlogRes,
    deepseekRes,
    kimiBlogRes,
    zhipuRelRes,
    minimaxRelRes,
    seedBlogRes,
    codexRelRes,
    claudeCodeRelRes,
    ...restRes
  ] = await Promise.allSettled([
    fetchText(URLS.agyChangelogMd, { fetchFn, headers: { "User-Agent": BROWSER_UA } }),
    fetchText(URLS.geminiApiChangelogMd, { fetchFn, headers: { "User-Agent": BROWSER_UA } }),
    fetchText(URLS.geminiAppReleaseNotes, { fetchFn, headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9" } }),
    fetchText(URLS.googleAiBlogRss, { fetchFn }),
    fetchText(URLS.deepMindBlogRss, { fetchFn }),
    fetchText(URLS.openaiNewsRss, { fetchFn, retries: 0 }),
    fetchText(URLS.hfBlogRss, { fetchFn, retries: 0 }),
    fetchText(URLS.deepseekUpdatesHtml, { fetchFn, headers: { "User-Agent": BROWSER_UA }, retries: 0 }),
    fetchText(URLS.kimiBlogHtml, { fetchFn, headers: { "User-Agent": BROWSER_UA }, retries: 0 }),
    fetchText(URLS.zhipuReleasesHtml, { fetchFn, headers: { "User-Agent": BROWSER_UA }, retries: 0 }),
    fetchText(URLS.minimaxReleasesHtml, { fetchFn, headers: { "User-Agent": BROWSER_UA }, retries: 0 }),
    fetchText(URLS.seedBlogHtml, { fetchFn, headers: { "User-Agent": BROWSER_UA }, retries: 0 }),
    fetchJson(URLS.openaiCodexReleases, { fetchFn, headers: ghHeaders, retries: 0 }),
    fetchJson(URLS.claudeCodeReleases, { fetchFn, headers: ghHeaders, retries: 0 }),
    ...rssOfficialSpecs.map((spec) => fetchText(spec.url, { fetchFn, retries: 0 })),
    ...HF_OFFICIAL_ORGS.map((org) =>
      fetchJson(`${HF_MODELS_BASE}?author=${encodeURIComponent(org.author)}&sort=createdAt&direction=-1&limit=4`, {
        fetchFn,
        retries: 0,
      }),
    ),
  ]);

  const rssResults = restRes.slice(0, rssOfficialSpecs.length);
  const hfOrgResults = restRes.slice(rssOfficialSpecs.length);

  let antigravity = { surfaces: [], items: [] };
  if (agyRes.status === "fulfilled") {
    antigravity = parseAntigravityChangelogMd(agyRes.value);
    status.antigravity_changelog = { ok: true, count: antigravity.items.length, tab: "official", label: "Antigravity 更新日志" };
  } else {
    status.antigravity_changelog = { ok: false, tab: "official", label: "Antigravity 更新日志", error: agyRes.reason?.message || "Failed to fetch Antigravity changelog" };
  }

  let geminiApi = [];
  if (apiRes.status === "fulfilled") {
    geminiApi = parseGeminiApiChangelogMd(apiRes.value);
    status.gemini_api_changelog = { ok: true, count: geminiApi.length, tab: "official", label: "Gemini API 更新日志" };
  } else {
    status.gemini_api_changelog = { ok: false, tab: "official", label: "Gemini API 更新日志", error: apiRes.reason?.message || "Failed to fetch Gemini API changelog" };
  }

  let geminiApp = [];
  if (appRes.status === "fulfilled") {
    geminiApp = parseGeminiAppReleaseNotesHtml(appRes.value);
    status.gemini_app_releases = { ok: true, count: geminiApp.length, tab: "official", label: "Gemini App 版本说明" };
  } else {
    status.gemini_app_releases = { ok: false, tab: "official", label: "Gemini App 版本说明", error: appRes.reason?.message || "Failed to fetch Gemini App release notes" };
  }

  const blogs = [];
  if (gBlogRes.status === "fulfilled") {
    const parsed = parseRssXml(gBlogRes.value, "Google AI Blog", { maxItems: 8 });
    blogs.push(...parsed);
    status.google_ai_blog = { ok: true, count: parsed.length, tab: "official", label: "Google AI 官方博客" };
  } else {
    status.google_ai_blog = { ok: false, tab: "official", label: "Google AI 官方博客", error: gBlogRes.reason?.message || "Failed to fetch Google AI Blog RSS" };
  }

  if (dmBlogRes.status === "fulfilled") {
    const parsed = parseRssXml(dmBlogRes.value, "Google DeepMind", { maxItems: 8 });
    blogs.push(...parsed);
    status.deepmind_blog = { ok: true, count: parsed.length, tab: "official", label: "Google DeepMind 博客" };
  } else {
    status.deepmind_blog = { ok: false, tab: "official", label: "Google DeepMind 博客", error: dmBlogRes.reason?.message || "Failed to fetch DeepMind Blog RSS" };
  }

  let openaiBlog = [];
  if (openaiRes.status === "fulfilled") {
    openaiBlog = parseRssXml(openaiRes.value, "OpenAI News", { maxItems: 10 });
    status.openai_news = { ok: true, count: openaiBlog.length, tab: "official", label: "OpenAI 官方动态" };
  } else {
    status.openai_news = { ok: false, tab: "official", label: "OpenAI 官方动态", error: openaiRes.reason?.message || "Failed to fetch OpenAI News RSS" };
  }

  let hfBlog = [];
  if (hfBlogRes.status === "fulfilled") {
    hfBlog = parseRssXml(hfBlogRes.value, "Hugging Face Blog", { maxItems: 8 });
    status.hf_blog = { ok: true, count: hfBlog.length, tab: "official", label: "Hugging Face 官方博客" };
  } else {
    status.hf_blog = { ok: false, tab: "official", label: "Hugging Face 官方博客", error: hfBlogRes.reason?.message || "Failed to fetch Hugging Face Blog RSS" };
  }

  const officialFeeds = [];

  if (deepseekRes.status === "fulfilled") {
    const dsItems = parseDeepSeekUpdatesHtml(deepseekRes.value, { maxItems: 10 });
    for (const it of dsItems) {
      officialFeeds.push({ ...it, sub_group: "deepseek" });
    }
    status.deepseek_updates = { ok: true, count: dsItems.length, tab: "official", label: "DeepSeek 官方更新" };
  } else {
    status.deepseek_updates = { ok: false, tab: "official", label: "DeepSeek 官方更新", error: deepseekRes.reason?.message || "Failed to fetch DeepSeek updates" };
  }

  if (kimiBlogRes.status === "fulfilled") {
    const kItems = parseKimiBlogHtml(kimiBlogRes.value, { maxItems: 10 });
    for (const it of kItems) officialFeeds.push({ ...it, sub_group: "kimi" });
    status.kimi_official_blog = { ok: true, count: kItems.length, tab: "official", label: "Kimi 官方博客" };
  } else {
    status.kimi_official_blog = { ok: false, tab: "official", label: "Kimi 官方博客", error: kimiBlogRes.reason?.message || "Failed to fetch Kimi blog" };
  }

  if (zhipuRelRes.status === "fulfilled") {
    const zItems = parseZhipuReleasesHtml(zhipuRelRes.value, { maxItems: 10 });
    for (const it of zItems) officialFeeds.push({ ...it, sub_group: "glm" });
    status.zhipu_official_releases = { ok: true, count: zItems.length, tab: "official", label: "智谱 GLM 官方更新" };
  } else {
    status.zhipu_official_releases = { ok: false, tab: "official", label: "智谱 GLM 官方更新", error: zhipuRelRes.reason?.message || "Failed to fetch Zhipu releases" };
  }

  if (minimaxRelRes.status === "fulfilled") {
    const mItems = parseMiniMaxReleasesHtml(minimaxRelRes.value, { maxItems: 10 });
    for (const it of mItems) officialFeeds.push({ ...it, sub_group: "minimax" });
    status.minimax_official_releases = { ok: true, count: mItems.length, tab: "official", label: "MiniMax 官方发布" };
  } else {
    status.minimax_official_releases = { ok: false, tab: "official", label: "MiniMax 官方发布", error: minimaxRelRes.reason?.message || "Failed to fetch MiniMax releases" };
  }

  if (seedBlogRes.status === "fulfilled") {
    const sItems = parseSeedBlogHtml(seedBlogRes.value, { maxItems: 10 });
    for (const it of sItems) officialFeeds.push({ ...it, sub_group: "seed" });
    status.seed_official_blog = { ok: true, count: sItems.length, tab: "official", label: "豆包 Seed 官方博客" };
  } else {
    status.seed_official_blog = { ok: false, tab: "official", label: "豆包 Seed 官方博客", error: seedBlogRes.reason?.message || "Failed to fetch Seed blog" };
  }

  if (codexRelRes.status === "fulfilled") {
    const parsed = parseGithubReleasesJson(codexRelRes.value, {
      sourceName: "OpenAI Codex CLI",
      subGroup: "openai",
      maxItems: 4,
    });
    officialFeeds.push(...parsed);
    status.openai_codex_releases = { ok: true, count: parsed.length, tab: "official", label: "OpenAI Codex Releases" };
  } else {
    status.openai_codex_releases = { ok: false, tab: "official", label: "OpenAI Codex Releases", error: codexRelRes.reason?.message || "Failed to fetch Codex releases" };
  }

  if (claudeCodeRelRes.status === "fulfilled") {
    const parsed = parseGithubReleasesJson(claudeCodeRelRes.value, {
      sourceName: "Claude Code CLI",
      subGroup: "anthropic",
      maxItems: 4,
    });
    officialFeeds.push(...parsed);
    status.claude_code_releases = { ok: true, count: parsed.length, tab: "official", label: "Claude Code Releases" };
  } else {
    status.claude_code_releases = { ok: false, tab: "official", label: "Claude Code Releases", error: claudeCodeRelRes.reason?.message || "Failed to fetch Claude Code releases" };
  }

  rssOfficialSpecs.forEach((spec, idx) => {
    const r = rssResults[idx];
    if (r?.status === "fulfilled") {
      const parsed = parseRssXml(r.value, spec.sourceName, { maxItems: spec.maxItems });
      for (const it of parsed) {
        officialFeeds.push({ ...it, sub_group: spec.subGroup });
      }
      status[spec.key] = { ok: true, count: parsed.length, tab: "official", label: spec.label };
    } else {
      status[spec.key] = { ok: false, tab: "official", label: spec.label, error: r?.reason?.message || `Failed to fetch ${spec.label}` };
    }
  });

  const hfOrgModels = [];
  HF_OFFICIAL_ORGS.forEach((org, idx) => {
    const r = hfOrgResults[idx];
    if (r?.status === "fulfilled") {
      const parsed = parseHfOrgModelsJson(r.value, org, { maxItems: 4 });
      hfOrgModels.push(...parsed);
      status[org.key] = { ok: true, count: parsed.length, tab: "official", label: org.label };
    } else {
      status[org.key] = { ok: false, tab: "official", label: org.label, error: r?.reason?.message || `Failed to fetch ${org.label}` };
    }
  });

  blogs.sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0));

  return {
    data: {
      antigravity,
      gemini_app: geminiApp,
      gemini_api: geminiApi,
      google_blogs: blogs.slice(0, 14),
      openai_blog: openaiBlog,
      hf_blog: hfBlog,
      official_feeds: officialFeeds,
      hf_org_models: hfOrgModels,
      links: {
        antigravity: "https://antigravity.google/docs/changelog",
        gemini_app: "https://gemini.google/us/release-notes/?hl=en",
        gemini_api: "https://aistudio.google.com/docs/changelog",
        google_ai_blog: "https://blog.google/innovation-and-ai/technology/ai/",
        deepmind_blog: "https://deepmind.google/blog/",
        openai_news: "https://openai.com/news/",
        hf_blog: "https://huggingface.co/blog",
      },
    },
    status,
  };
}

async function fetchMetricsSection({ fetchFn }) {
  const status = {};
  const since7dSec = Math.floor((Date.now() - 7 * 86400_000) / 1000);
  const since14dDate = new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10);

  const hnUrl = `${URLS.hnSearchBase}?query=AI&tags=story&numericFilters=${encodeURIComponent(
    `created_at_i>${since7dSec},points>45`,
  )}&hitsPerPage=12`;
  const showHnUrl = `${URLS.hnSearchBase}?query=AI%20OR%20LLM%20OR%20Agent%20OR%20MCP&tags=show_hn&numericFilters=${encodeURIComponent(
    `created_at_i>${since7dSec},points>20`,
  )}&hitsPerPage=10`;
  const ghUrl = `${URLS.githubSearchBase}?q=${encodeURIComponent(
    `topic:ai created:>${since14dDate}`,
  )}&sort=stars&order=desc&per_page=15`;
  const ghToolsUrl = `${URLS.githubSearchBase}?q=${encodeURIComponent(
    `(mcp OR agent OR llm) created:>${since14dDate} stars:>40`,
  )}&sort=stars&order=desc&per_page=10`;

  const ghHeaders = getGithubAuthHeaders();

  const [hfRes, hnRes, ghRes, showHnRes, ghToolsRes, lobstersRes, simonRes] = await Promise.allSettled([
    fetchJson(URLS.hfDailyPapers, { fetchFn }),
    fetchJson(hnUrl, { fetchFn, retries: 2 }),
    fetchJson(ghUrl, { fetchFn, headers: ghHeaders }),
    fetchJson(showHnUrl, { fetchFn, retries: 0 }),
    fetchJson(ghToolsUrl, { fetchFn, headers: ghHeaders, retries: 0 }),
    fetchText(URLS.lobstersAiRss, { fetchFn, retries: 0 }),
    fetchText(URLS.simonWillisonAtom, { fetchFn, retries: 0 }),
  ]);

  let hfPapers = [];
  if (hfRes.status === "fulfilled" && Array.isArray(hfRes.value)) {
    hfPapers = hfRes.value.slice(0, 12).map((row) => {
      const p = row.paper || row;
      const id = String(p.id || "");
      const authors = Array.isArray(p.authors)
        ? p.authors.slice(0, 3).map((a) => a?.name || a?.user?.fullname || "").filter(Boolean)
        : [];
      return {
        id,
        title: String(row.title || p.title || "").trim(),
        summary: truncate(String(row.summary || p.summary || "").trim(), 200),
        upvotes: Number(p.upvotes || 0),
        comments: Number(row.numComments || 0),
        github_repo: String(p.githubRepo || ""),
        github_stars: Number(p.githubStars || 0),
        organization: String(row.organization?.fullname || p.organization?.fullname || ""),
        authors,
        published_at: String(row.publishedAt || p.publishedAt || ""),
        url: id ? `https://huggingface.co/papers/${id}` : "https://huggingface.co/papers",
      };
    }).filter((x) => x.title);
    hfPapers.sort((a, b) => (b.upvotes - a.upvotes) || (b.comments - a.comments));
    status.hf_papers = { ok: true, count: hfPapers.length, tab: "github", label: "HuggingFace 每日论文" };
  } else {
    status.hf_papers = { ok: false, tab: "github", label: "HuggingFace 每日论文", error: hfRes.reason?.message || "Failed to fetch HuggingFace Daily Papers" };
  }

  let hnStories = [];
  if (hnRes.status === "fulfilled" && Array.isArray(hnRes.value?.hits)) {
    hnStories = hnRes.value.hits.slice(0, 12).map((hit) => {
      const objectId = String(hit.objectID || "");
      const hnLink = objectId ? `https://news.ycombinator.com/item?id=${objectId}` : "https://news.ycombinator.com";
      return {
        id: objectId,
        title: String(hit.title || "").trim(),
        points: Number(hit.points || 0),
        comments: Number(hit.num_comments || 0),
        author: String(hit.author || ""),
        published_at: String(hit.created_at || ""),
        url: String(hit.url || hnLink),
        hn_url: hnLink,
      };
    }).filter((x) => x.title);
    hnStories.sort((a, b) => b.points - a.points);
    status.hn_ai = { ok: true, count: hnStories.length, tab: "forum", label: "Hacker News AI 热议" };
  } else {
    status.hn_ai = { ok: false, tab: "forum", label: "Hacker News AI 热议", error: hnRes.reason?.message || "Failed to fetch Hacker News AI stories" };
  }

  let showHnStories = [];
  if (showHnRes.status === "fulfilled" && Array.isArray(showHnRes.value?.hits)) {
    showHnStories = showHnRes.value.hits.slice(0, 10).map((hit) => {
      const objectId = String(hit.objectID || "");
      const hnLink = objectId ? `https://news.ycombinator.com/item?id=${objectId}` : "https://news.ycombinator.com";
      return {
        id: objectId,
        title: String(hit.title || "").trim(),
        points: Number(hit.points || 0),
        comments: Number(hit.num_comments || 0),
        author: String(hit.author || ""),
        published_at: String(hit.created_at || ""),
        url: String(hit.url || hnLink),
        hn_url: hnLink,
      };
    }).filter((x) => x.title);
    status.hn_show = { ok: true, count: showHnStories.length, tab: "forum", label: "Hacker News Show HN" };
  } else {
    status.hn_show = { ok: false, tab: "forum", label: "Hacker News Show HN", error: showHnRes.reason?.message || "Failed to fetch Show HN stories" };
  }

  const repoMap = new Map();
  const pushRepo = (repo) => {
    const fullName = String(repo?.full_name || "").trim();
    if (!fullName) return;
    const key = fullName.toLowerCase();
    if (repoMap.has(key)) return;
    repoMap.set(key, {
      id: String(repo.id || ""),
      full_name: fullName,
      description: truncate(String(repo.description || "").trim(), 200),
      stars: Number(repo.stargazers_count || 0),
      forks: Number(repo.forks_count || 0),
      language: String(repo.language || ""),
      created_at: String(repo.created_at || ""),
      pushed_at: String(repo.pushed_at || ""),
      url: String(repo.html_url || ""),
    });
  };

  if (ghRes.status === "fulfilled" && Array.isArray(ghRes.value?.items)) {
    for (const repo of ghRes.value.items.slice(0, 15)) pushRepo(repo);
    status.github_ai = { ok: true, count: ghRes.value.items.length, tab: "github", label: "GitHub AI 飙升项目" };
  } else {
    status.github_ai = { ok: false, tab: "github", label: "GitHub AI 飙升项目", error: ghRes.reason?.message || "Failed to fetch GitHub trending AI repos" };
  }

  if (ghToolsRes.status === "fulfilled" && Array.isArray(ghToolsRes.value?.items)) {
    for (const repo of ghToolsRes.value.items.slice(0, 10)) pushRepo(repo);
    status.github_tools = { ok: true, count: ghToolsRes.value.items.length, tab: "github", label: "GitHub Agent/MCP 工具" };
  } else {
    status.github_tools = { ok: false, tab: "github", label: "GitHub Agent/MCP 工具", error: ghToolsRes.reason?.message || "Failed to fetch GitHub Agent/MCP repos" };
  }

  const githubRepos = [...repoMap.values()].sort((a, b) => b.stars - a.stars);

  let lobstersPosts = [];
  if (lobstersRes.status === "fulfilled") {
    lobstersPosts = parseRssXml(lobstersRes.value, "Lobsters · AI", { maxItems: 10 });
    status.lobsters_ai = { ok: true, count: lobstersPosts.length, tab: "forum", label: "Lobsters AI 社区" };
  } else {
    status.lobsters_ai = { ok: false, tab: "forum", label: "Lobsters AI 社区", error: lobstersRes.reason?.message || "Failed to fetch Lobsters AI RSS" };
  }

  let techBlogs = [];
  if (simonRes.status === "fulfilled") {
    techBlogs = parseRssXml(simonRes.value, "Simon Willison", { maxItems: 8 });
    status.simon_willison = { ok: true, count: techBlogs.length, tab: "forum", label: "Simon Willison 博客" };
  } else {
    status.simon_willison = { ok: false, tab: "forum", label: "Simon Willison 博客", error: simonRes.reason?.message || "Failed to fetch Simon Willison Atom" };
  }

  return {
    data: {
      hf_papers: hfPapers,
      hn_stories: hnStories,
      show_hn_stories: showHnStories,
      github_repos: githubRepos,
      lobsters_posts: lobstersPosts,
      tech_blogs: techBlogs,
    },
    status,
  };
}

const SECTION_FETCHERS = {
  aihot: fetchAihotSection,
  resets: fetchResetsSection,
  releases: fetchReleasesSection,
  metrics: fetchMetricsSection,
};

function hasAnySourceOk(statusObj) {
  return Object.values(statusObj || {}).some((s) => s && s.ok);
}

/**
 * Normalize all section payloads into unified intel_items and persist them in SQLite.
 * Preserves existing read/kept/deleted user states (deleted items never resurrect).
 */
export function syncNewsPayloadToDb(payload) {
  if (!payload || typeof payload !== "object") return { inserted: 0, updated: 0, skipped_deleted: 0 };
  const batch = [];
  const nowMs = Date.now();

  // 1. AIHOT Hot Topics & Selected Items -> tab_group: "hot"
  const aihot = payload.aihot;
  if (aihot) {
    if (aihot.daily && (aihot.daily.lead_title || aihot.daily.lead_paragraph)) {
      upsertIntelDailyBrief({
        day_key: toLocalDayKey(aihot.daily.date || new Date(nowMs).toISOString()),
        headline: aihot.daily.lead_title || "今日 AI 行业日报",
        lead_paragraph: aihot.daily.lead_paragraph || "",
        sections: aihot.daily.sections || [],
        url: aihot.daily.url || "https://aihot.news",
        source: "aihot",
      });
    }

    const hotTopics = Array.isArray(aihot.hot_topics) ? aihot.hot_topics : [];
    hotTopics.forEach((it, idx) => {
      const fallbackIso = new Date(nowMs - idx * 1000).toISOString();
      const publishedAt = parsePublishedIso(it.published_at, fallbackIso);
      const url = it.url || it.story_url || it.aihot_url;
      const canonical = normalizeCanonicalUrl(url, `aihot-hot-${it.id || idx}`);
      if (!canonical || !it.title) return;
      batch.push({
        tab_group: "hot",
        sub_group: "aihot_hot",
        origin_channel: "aihot",
        source_label: it.source || "AIHOT 热榜",
        source_kind: "media",
        canonical_url: canonical,
        url,
        context_url: it.story_url || it.aihot_url || "",
        title: it.title,
        summary: Array.isArray(it.source_names) && it.source_names.length
          ? `聚合信源：${it.source_names.join(" · ")}`
          : "",
        rank_num: Number(it.rank || idx + 1),
        metrics: {
          source_count: Number(it.source_count || 0),
          signal_count: Number(it.signal_count || 0),
          participant_count: Number(it.participant_count || 0),
        },
        cross_source_count: Math.max(1, Number(it.source_count || 1)),
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const aihotItems = Array.isArray(aihot.items) ? aihot.items : [];
    aihotItems.forEach((it, idx) => {
      const fallbackIso = new Date(nowMs - (hotTopics.length + idx + 1) * 1000).toISOString();
      const publishedAt = parsePublishedIso(it.published_at, fallbackIso);
      const url = it.url || it.aihot_url;
      const canonical = normalizeCanonicalUrl(url, `aihot-item-${it.id || idx}`);
      if (!canonical || !it.title) return;
      batch.push({
        tab_group: "hot",
        sub_group: "aihot_item",
        origin_channel: "aihot",
        source_label: it.source || "AIHOT 精选",
        source_kind: "media",
        canonical_url: canonical,
        url,
        context_url: it.aihot_url || "",
        title: it.title,
        summary: it.summary || "",
        metrics: it.category ? { category: it.category } : {},
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });
  }

  // 2. Official Releases & Company Blogs -> tab_group: "official"
  const rel = payload.releases;
  if (rel) {
    const agyItems = Array.isArray(rel.antigravity?.items) ? rel.antigravity.items : [];
    agyItems.forEach((it, idx) => {
      const publishedAt = parsePublishedIso(it.date, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(
        `${it.url}${it.url.includes("?") ? "&" : "?"}_v=${encodeURIComponent(it.version || it.title)}`,
        `agy-${it.surface}-${it.version}`,
      );
      batch.push({
        tab_group: "official",
        sub_group: "antigravity",
        origin_channel: "direct",
        source_label: it.surface || "Antigravity 官网",
        source_kind: "official",
        canonical_url: canonical,
        url: it.url,
        title: it.title,
        summary: it.summary || "",
        version: it.version || "",
        metrics: { product: "antigravity", date_label: it.date || "" },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const gemApp = Array.isArray(rel.gemini_app) ? rel.gemini_app : [];
    gemApp.forEach((it, idx) => {
      const publishedAt = parsePublishedIso(it.date, new Date(nowMs - idx * 1000).toISOString());
      const canonical = `urn:official:gemini_app:${toLocalDayKey(publishedAt)}:${String(it.title || "").toLowerCase().slice(0, 64)}`;
      batch.push({
        tab_group: "official",
        sub_group: "gemini_app",
        origin_channel: "direct",
        source_label: "Gemini App 官网",
        source_kind: "official",
        canonical_url: canonical,
        url: it.url,
        title: it.title,
        summary: it.summary || "",
        metrics: { product: "gemini_app", date_label: it.date || "" },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const gemApi = Array.isArray(rel.gemini_api) ? rel.gemini_api : [];
    gemApi.forEach((it, idx) => {
      const publishedAt = parsePublishedIso(it.date, new Date(nowMs - idx * 1000).toISOString());
      const canonical = `urn:official:gemini_api:${toLocalDayKey(publishedAt)}:${String(it.title || "").toLowerCase().slice(0, 64)}`;
      batch.push({
        tab_group: "official",
        sub_group: "gemini_api",
        origin_channel: "direct",
        source_label: "Gemini API / AI Studio",
        source_kind: "official",
        canonical_url: canonical,
        url: it.url,
        title: it.title,
        summary: it.summary || "",
        metrics: { product: "gemini_api", date_label: it.date || "" },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const googleBlogs = Array.isArray(rel.google_blogs) ? rel.google_blogs : [];
    googleBlogs.forEach((b, idx) => {
      const publishedAt = parsePublishedIso(b.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(b.url, `gblog-${idx}`);
      batch.push({
        tab_group: "official",
        sub_group: "google_blog",
        origin_channel: "direct",
        source_label: b.source || "Google AI Blog",
        source_kind: "official",
        canonical_url: canonical,
        url: b.url,
        title: b.title,
        summary: b.summary || "",
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const openaiBlog = Array.isArray(rel.openai_blog) ? rel.openai_blog : [];
    openaiBlog.forEach((b, idx) => {
      const publishedAt = parsePublishedIso(b.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(b.url, `openai-${idx}`);
      batch.push({
        tab_group: "official",
        sub_group: "openai",
        origin_channel: "direct",
        source_label: "OpenAI 官网",
        source_kind: "official",
        canonical_url: canonical,
        url: b.url,
        title: b.title,
        summary: b.summary || "",
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const hfBlog = Array.isArray(rel.hf_blog) ? rel.hf_blog : [];
    hfBlog.forEach((b, idx) => {
      const publishedAt = parsePublishedIso(b.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(b.url, `hfblog-${idx}`);
      batch.push({
        tab_group: "official",
        sub_group: "hf_blog",
        origin_channel: "direct",
        source_label: "Hugging Face Blog",
        source_kind: "official",
        canonical_url: canonical,
        url: b.url,
        title: b.title,
        summary: b.summary || "",
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const officialFeeds = Array.isArray(rel.official_feeds) ? rel.official_feeds : [];
    officialFeeds.forEach((it, idx) => {
      const publishedAt = parsePublishedIso(it.published_at || it.date, new Date(nowMs - idx * 1000).toISOString());
      const canonical = (it.sub_group === "deepseek" || it.sub_group === "glm" || it.sub_group === "minimax" || it.sub_group === "seed")
        ? `urn:official:${it.sub_group}:${toLocalDayKey(publishedAt)}:${String(it.title || "").toLowerCase().slice(0, 64)}`
        : normalizeCanonicalUrl(it.url, `off-${it.sub_group || "lab"}-${idx}`);
      if (!canonical || !it.title) return;
      batch.push({
        tab_group: "official",
        sub_group: it.sub_group || "ecosystem",
        origin_channel: "direct",
        source_label: it.source || "AI 官方动态",
        source_kind: "official",
        canonical_url: canonical,
        url: it.url,
        title: it.title,
        summary: it.summary || "",
        version: it.version || "",
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const hfOrgModels = Array.isArray(rel.hf_org_models) ? rel.hf_org_models : [];
    hfOrgModels.forEach((m, idx) => {
      const publishedAt = parsePublishedIso(m.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(m.url, `hf-org-${m.model_id || idx}`);
      if (!canonical || !m.title) return;
      batch.push({
        tab_group: "official",
        sub_group: m.sub_group || "cn_models",
        origin_channel: "direct",
        source_label: m.source || "Hugging Face 模型首发",
        source_kind: "official",
        canonical_url: canonical,
        url: m.url,
        title: m.title,
        summary: m.summary || "",
        metrics: {
          likes: Number(m.likes || 0),
          downloads: Number(m.downloads || 0),
          pipeline_tag: m.pipeline_tag || "",
          model_id: m.model_id || "",
        },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });
  }

  // 3. GitHub Repos & Hugging Face Papers -> tab_group: "github"
  const metrics = payload.metrics;
  if (metrics) {
    const ghRepos = Array.isArray(metrics.github_repos) ? metrics.github_repos : [];
    ghRepos.forEach((r, idx) => {
      const publishedAt = parsePublishedIso(r.pushed_at || r.created_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(r.url, `gh-${r.full_name}`);
      batch.push({
        tab_group: "github",
        sub_group: "github_repo",
        origin_channel: "direct",
        source_label: r.language ? `GitHub · ${r.language}` : "GitHub 开源",
        source_kind: "github",
        canonical_url: canonical,
        url: r.url,
        title: r.full_name,
        summary: r.description || "",
        language: r.language || "",
        metrics: {
          stars: Number(r.stars || 0),
          forks: Number(r.forks || 0),
          full_name: r.full_name,
        },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const hfPapers = Array.isArray(metrics.hf_papers) ? metrics.hf_papers : [];
    hfPapers.forEach((p, idx) => {
      const publishedAt = parsePublishedIso(p.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(p.url, `hf-paper-${p.id || idx}`);
      batch.push({
        tab_group: "github",
        sub_group: "hf_paper",
        origin_channel: "direct",
        source_label: p.organization ? `HF Papers · ${p.organization}` : "HuggingFace 论文",
        source_kind: "paper",
        canonical_url: canonical,
        url: p.url,
        context_url: p.github_repo || "",
        title: p.title,
        summary: p.summary || "",
        metrics: {
          upvotes: Number(p.upvotes || 0),
          comments: Number(p.comments || 0),
          github_stars: Number(p.github_stars || 0),
          github_repo: p.github_repo || "",
        },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    // 4. Developer Forums (Hacker News, Show HN, Lobsters AI, Simon Willison) -> tab_group: "forum"
    const hnStories = Array.isArray(metrics.hn_stories) ? metrics.hn_stories : [];
    hnStories.forEach((h, idx) => {
      const publishedAt = parsePublishedIso(h.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(h.url || h.hn_url, `hn-${h.id || idx}`);
      batch.push({
        tab_group: "forum",
        sub_group: "hackernews",
        origin_channel: "direct",
        source_label: "Hacker News",
        source_kind: "forum",
        canonical_url: canonical,
        url: h.url || h.hn_url,
        context_url: h.hn_url || "",
        title: h.title,
        summary: h.author ? `作者 @${h.author}` : "",
        metrics: {
          points: Number(h.points || 0),
          comments: Number(h.comments || 0),
        },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const showHn = Array.isArray(metrics.show_hn_stories) ? metrics.show_hn_stories : [];
    showHn.forEach((h, idx) => {
      const publishedAt = parsePublishedIso(h.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(h.url || h.hn_url, `showhn-${h.id || idx}`);
      batch.push({
        tab_group: "forum",
        sub_group: "show_hn",
        origin_channel: "direct",
        source_label: "Hacker News · Show HN",
        source_kind: "forum",
        canonical_url: canonical,
        url: h.url || h.hn_url,
        context_url: h.hn_url || "",
        title: h.title,
        summary: h.author ? `Show HN by @${h.author}` : "",
        metrics: {
          points: Number(h.points || 0),
          comments: Number(h.comments || 0),
        },
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const lobstersPosts = Array.isArray(metrics.lobsters_posts) ? metrics.lobsters_posts : [];
    lobstersPosts.forEach((r, idx) => {
      const publishedAt = parsePublishedIso(r.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(r.url, `lobsters-${idx}`);
      batch.push({
        tab_group: "forum",
        sub_group: "lobsters",
        origin_channel: "direct",
        source_label: "Lobsters · AI",
        source_kind: "forum",
        canonical_url: canonical,
        url: r.url,
        context_url: r.comments_url || "",
        title: r.title,
        summary: r.summary || "",
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });

    const techBlogs = Array.isArray(metrics.tech_blogs) ? metrics.tech_blogs : [];
    techBlogs.forEach((b, idx) => {
      const publishedAt = parsePublishedIso(b.published_at, new Date(nowMs - idx * 1000).toISOString());
      const canonical = normalizeCanonicalUrl(b.url, `blog-${idx}`);
      batch.push({
        tab_group: "forum",
        sub_group: "blog",
        origin_channel: "direct",
        source_label: b.source || "技术博客",
        source_kind: "forum",
        canonical_url: canonical,
        url: b.url,
        title: b.title,
        summary: b.summary || "",
        day_key: toLocalDayKey(publishedAt),
        published_at: publishedAt,
      });
    });
  }

  let result = { inserted: 0, updated: 0, skipped_deleted: 0 };
  if (batch.length > 0) {
    result = upsertIntelItems(batch);
  }

  // Best-effort periodic lifecycle cleanup (once per 12h)
  if (nowMs - lastPruneAt > 12 * 3600_000) {
    lastPruneAt = nowMs;
    try {
      pruneOldIntelItems({ readDays: 90, deletedDays: 180 });
    } catch {
      // ignore cleanup errors
    }
  }
  return result;
}

async function resolveSection(key, { force = false, fetchFn = fetch } = {}) {
  const cache = loadDiskCache();
  const entry = cache.sections[key];
  const ttl = SECTION_TTL_MS[key] || 10 * 60_000;
  const now = Date.now();

  if (!force && entry && entry.data && Number.isFinite(entry.fetched_at) && now - entry.fetched_at < ttl) {
    return {
      data: entry.data,
      status: entry.status || {},
      fetched_at: entry.fetched_at,
      cached: true,
      stale: false,
    };
  }

  try {
    const fresh = await SECTION_FETCHERS[key]({ fetchFn });
    if (!hasAnySourceOk(fresh.status) && entry?.data) {
      return {
        data: entry.data,
        status: fresh.status,
        fetched_at: entry.fetched_at,
        cached: true,
        stale: true,
      };
    }
    const saved = {
      data: fresh.data,
      status: fresh.status,
      fetched_at: now,
    };
    cache.sections[key] = saved;
    await saveDiskCache(cache);
    return {
      ...saved,
      cached: false,
      stale: false,
    };
  } catch (err) {
    if (entry?.data) {
      return {
        data: entry.data,
        status: { [key]: { ok: false, error: err?.message || String(err) } },
        fetched_at: entry.fetched_at,
        cached: true,
        stale: true,
      };
    }
    return {
      data: null,
      status: { [key]: { ok: false, error: err?.message || String(err) } },
      fetched_at: now,
      cached: false,
      stale: true,
    };
  }
}

/**
 * Fetch aggregated AI Hot News, Official Releases, Quota Reset Monitor, and GitHub/Forum Metrics.
 * Also syncs all fetched entries into local SQLite intel_items (deduplicated & anti-resurrection).
 */
export async function getCooperationNews({ section = "all", force = false, fetchFn = fetch, syncDb = true, includeMetrics = true } = {}) {
  const normalized = String(section || "all").trim().toLowerCase();
  const defaultKeys = includeMetrics ? ["aihot", "resets", "releases", "metrics"] : ["aihot", "resets", "releases"];
  const keys =
    normalized === "all"
      ? defaultKeys
      : Object.prototype.hasOwnProperty.call(SECTION_FETCHERS, normalized)
        ? [normalized]
        : defaultKeys;

  const entries = await Promise.all(
    keys.map(async (k) => [k, await resolveSection(k, { force, fetchFn })]),
  );

  const sourceStatus = {};
  const sectionMeta = {};
  const payload = {
    ok: true,
    fetched_at: new Date().toISOString(),
  };

  for (const [k, res] of entries) {
    payload[k] = res.data;
    Object.assign(sourceStatus, res.status || {});
    sectionMeta[k] = {
      fetched_at: res.fetched_at ? new Date(res.fetched_at).toISOString() : null,
      cached: Boolean(res.cached),
      stale: Boolean(res.stale),
    };
  }

  payload.source_status = sourceStatus;
  payload.meta = sectionMeta;

  if (syncDb) {
    try {
      payload.db_sync = syncNewsPayloadToDb(payload);
    } catch {
      // non-fatal for raw cache callers
    }
  }

  return payload;
}

/**
 * Unified 5-Tab daily timeline view backed by SQLite (day_key DESC, published_at DESC),
 * with unread yellow markers, source labels, kept/deleted state machine, daily briefing, and source health.
 */
function buildCachedRawPayload(includeMetrics = true) {
  const cacheObj = loadDiskCache();
  const keys = includeMetrics ? ["aihot", "resets", "releases", "metrics"] : ["aihot", "resets", "releases"];
  const now = Date.now();
  const sourceStatus = {};
  const sectionMeta = {};
  let anyMissingOrStale = false;
  let latestFetchedMs = 0;
  const payload = { ok: true, fetched_at: new Date(now).toISOString() };
  for (const k of keys) {
    const rec = cacheObj.sections?.[k];
    const ttl = SECTION_TTL_MS[k] || 10 * 60_000;
    const fresh = Boolean(rec && rec.data && now - Number(rec.fetched_at || 0) < ttl);
    if (!fresh) anyMissingOrStale = true;
    if (rec?.fetched_at && Number(rec.fetched_at) > latestFetchedMs) {
      latestFetchedMs = Number(rec.fetched_at);
    }
    payload[k] = rec?.data || null;
    Object.assign(sourceStatus, rec?.status || {});
    sectionMeta[k] = {
      fetched_at: rec?.fetched_at ? new Date(rec.fetched_at).toISOString() : null,
      cached: Boolean(rec?.data),
      stale: !fresh,
    };
  }
  if (latestFetchedMs > 0) payload.fetched_at = new Date(latestFetchedMs).toISOString();
  payload.source_status = sourceStatus;
  payload.meta = sectionMeta;
  return { payload, anyMissingOrStale };
}

export async function getIntelFeedView({
  tab = "hot",
  onlyUnread = false,
  subGroup = "",
  language = "",
  query = "",
  force = false,
  fetchFn = fetch,
  onSummarized = null,
  autoSummarize = true,
  includeExtraSources = true,
} = {}) {
  const existingCount = countIntelItems();
  let raw;
  if (!force && existingCount > 0) {
    // Stale-while-revalidate: serve SQLite feed immediately (<1ms) on tab/filter switches
    // without blocking on external RSS/GitHub/AIHOT fetches; refresh in background if stale.
    const cachedSnap = buildCachedRawPayload(Boolean(includeExtraSources));
    raw = cachedSnap.payload;
    if (cachedSnap.anyMissingOrStale && !bgNewsSyncInFlight) {
      bgNewsSyncInFlight = getCooperationNews({
        section: "all",
        force: false,
        fetchFn,
        syncDb: true,
        includeMetrics: Boolean(includeExtraSources),
      })
        .catch(() => {})
        .finally(() => {
          bgNewsSyncInFlight = null;
        });
    }
  } else {
    raw = await getCooperationNews({
      section: "all",
      force: Boolean(force),
      fetchFn,
      syncDb: true,
      includeMetrics: Boolean(includeExtraSources),
    });
  }

  if (autoSummarize && ["official", "github", "forum"].includes(tab)) {
    triggerBackgroundSummarize({
      tab,
      maxItems: 30,
      fetchFn,
      onDone: onSummarized,
    });
  } else if (autoSummarize && (force || raw?.db_sync?.inserted > 0)) {
    triggerBackgroundSummarize({
      tab: includeExtraSources ? "" : "official",
      maxItems: 30,
      fetchFn,
      onDone: onSummarized,
    });
  }

  const feed = listIntelFeed({
    tab,
    onlyUnread: Boolean(onlyUnread),
    subGroup,
    language,
    query,
  });

  if (!includeExtraSources && feed?.tab_counts) {
    feed.total_unread = Number(feed.tab_counts.hot?.unread || 0) + Number(feed.tab_counts.official?.unread || 0);
  }

  const daily = raw?.aihot?.daily || getLatestIntelDailyBrief();
  const summarizer = await getSummarizerStatus();

  return {
    ok: true,
    fetched_at: raw.fetched_at,
    ...feed,
    daily,
    summarizer,
    antigravity_surfaces: raw?.releases?.antigravity?.surfaces || [],
    resets: raw?.resets || { platforms: [], recent_events: [] },
    source_status: raw?.source_status || {},
    meta: raw?.meta || {},
  };
}

function extractGithubRepoFromUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.hostname !== "github.com" && u.hostname !== "www.github.com") return "";
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return "";
    return `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`;
  } catch {
    return "";
  }
}

/**
 * Fetch and cache (24h) a GitHub repository's README.md on demand for "问 Gemini" deep analysis.
 */
export async function fetchGithubReadme(repoFullName, { fetchFn = fetch } = {}) {
  const repo = String(repoFullName || "").trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return "";

  const cacheKey = repo.toLowerCase();
  const cached = readmeCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < README_CACHE_TTL_MS) {
    return cached.text;
  }

  const headers = {
    ...getGithubAuthHeaders(),
    Accept: "application/vnd.github.raw+json",
  };
  let text = "";
  try {
    text = await fetchText(`https://api.github.com/repos/${repo}/readme`, {
      fetchFn,
      headers,
      retries: 0,
      timeoutMs: 8000,
    });
  } catch {
    try {
      text = await fetchText(`https://raw.githubusercontent.com/${repo}/HEAD/README.md`, {
        fetchFn,
        retries: 0,
        timeoutMs: 8000,
      });
    } catch {
      text = "";
    }
  }

  if (text) {
    readmeCache.set(cacheKey, { text, fetchedAt: Date.now() });
  }
  return text;
}

/**
 * Build a prompt-injection-hardened Gemini analysis prompt for an intel item,
 * enriching GitHub items with their README.md and marking the item as read.
 */
export async function buildAskPromptForIntelItem(id, { fetchFn = fetch } = {}) {
  const item = getIntelItemById(id);
  if (!item) {
    return { ok: false, error: "Intel item not found" };
  }

  let readmeText = "";
  const repoFromItem =
    item.metrics?.full_name ||
    extractGithubRepoFromUrl(item.url) ||
    extractGithubRepoFromUrl(item.context_url);
  if (repoFromItem && (item.tab_group === "github" || item.source_kind === "github")) {
    readmeText = await fetchGithubReadme(repoFromItem, { fetchFn });
  }

  const extraParts = [];
  if (item.version) extraParts.push(`版本 ${item.version}`);
  if (item.language) extraParts.push(`语言 ${item.language}`);
  if (item.metrics?.stars) extraParts.push(`★ ${item.metrics.stars}`);
  if (item.metrics?.source_count) extraParts.push(`${item.metrics.source_count} 信源`);
  if (item.metrics?.points) extraParts.push(`${item.metrics.points} pts`);
  if (item.metrics?.upvotes) extraParts.push(`▲ ${item.metrics.upvotes}`);

  const prompt = buildSafeAskPrompt({
    title: item.title,
    source: item.origin_channel === "aihot" ? `${item.source_label} (via AIHOT)` : item.source_label,
    summary: item.summary,
    url: item.url,
    extra: extraParts.join(" · "),
    readmeText,
    tabGroup: item.tab_group,
  });

  // Automatically clear unread yellow marker when the user sends to Gemini (preserve kept state)
  let stateResult = null;
  if (item.user_state === "unread") {
    stateResult = updateIntelItemState(item.id, "read");
  }

  return {
    ok: true,
    prompt,
    has_readme: Boolean(readmeText),
    item: stateResult?.item || item,
    tab_counts: stateResult?.tab_counts || null,
    total_unread: stateResult?.total_unread ?? null,
  };
}

/**
 * Lightweight helper for the Quota tab to fetch only AIHOT Antigravity/Codex/Claude reset alerts.
 */
export async function getCooperationResetAlerts({ force = false, fetchFn = fetch } = {}) {
  const res = await resolveSection("resets", { force, fetchFn });
  return {
    ok: true,
    ...(res.data || { platforms: [], recent_events: [] }),
    source_status: res.status || {},
    fetched_at: res.fetched_at ? new Date(res.fetched_at).toISOString() : new Date().toISOString(),
    cached: Boolean(res.cached),
    stale: Boolean(res.stale),
  };
}
