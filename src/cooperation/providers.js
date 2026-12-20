// Multi-provider quota/account panel: Provider Registry + Account Vault + Quota Adapter.
// Config (non-secret) lives in ~/.gemini-cooperation/providers.json (user data dir, not repo).
// Secrets live in ~/.gemini-cooperation/provider-secrets.json (0600), referenced by authRef
// (keychain:quota:<accountId>); never returned to UI, never logged.
import fs from "node:fs";
import path from "node:path";
import { homeDir } from "../platform.js";

export const PRESET_PROVIDERS = [
  { id: "gemini", name: "Gemini", adapter: "gemini_existing", baseUrl: "" },
  { id: "openai", name: "GPT", adapter: "balance_api", baseUrl: "https://api.openai.com" },
  { id: "anthropic", name: "Claude", adapter: "manual", baseUrl: "https://api.anthropic.com" },
  { id: "xai", name: "Grok", adapter: "balance_api", baseUrl: "https://api.x.ai" },
  { id: "moonshot", name: "Kimi", adapter: "balance_api", baseUrl: "https://api.moonshot.cn" },
  { id: "deepseek", name: "DeepSeek", adapter: "balance_api", baseUrl: "https://api.deepseek.com" },
  { id: "zhipu", name: "GLM", adapter: "balance_api", baseUrl: "https://open.bigmodel.cn" },
  { id: "muse", name: "Muse", adapter: "manual", baseUrl: "" },
];

function dataDir() {
  return process.env.GC_PROVIDERS_DIR || path.join(homeDir(), ".gemini-cooperation");
}
export function providersConfigPath() { return path.join(dataDir(), "providers.json"); }
function secretsPath() { return path.join(dataDir(), "provider-secrets.json"); }

function defaultConfig() {
  return {
    version: 1,
    activeProviderId: "gemini",
    providers: PRESET_PROVIDERS.map((p, i) => ({
      ...p,
      enabled: p.id === "gemini" || p.id === "muse",
      order: i + 1,
      activeAccountId: `${p.id}-main`,
      accounts: [{ id: `${p.id}-main`, label: p.id === "muse" ? "免费版" : "主账号", plan: p.id === "muse" ? "free" : "", authRef: `keychain:quota:${p.id}-main` }],
    })),
  };
}

export function sanitizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.providers)) return base;
  const seen = new Set();
  const providers = [];
  for (const p of raw.providers) {
    const id = String(p?.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const accounts = (Array.isArray(p.accounts) ? p.accounts : []).map((a) => ({
      id: String(a?.id || `${id}-main`).trim(),
      label: String(a?.label || "主账号").slice(0, 40),
      plan: String(a?.plan || "").slice(0, 20),
      authRef: String(a?.authRef || `keychain:quota:${a?.id || id + "-main"}`),
      ...(a?.calibration ? { calibration: { usedPercent: clampPct(a.calibration.usedPercent), resetAt: String(a.calibration.resetAt || ""), syncedAt: String(a.calibration.syncedAt || "") } } : {}),
    })).filter((a) => a.id);
    if (!accounts.length) accounts.push({ id: `${id}-main`, label: "主账号", plan: "", authRef: `keychain:quota:${id}-main` });
    providers.push({
      id, name: String(p.name || id).slice(0, 30),
      adapter: ["gemini_existing", "balance_api", "manual"].includes(p.adapter) ? p.adapter : "manual",
      baseUrl: String(p.baseUrl || "").slice(0, 200),
      enabled: p.enabled !== false,
      order: Number(p.order) || providers.length + 1,
      activeAccountId: accounts.some((a) => a.id === p.activeAccountId) ? p.activeAccountId : accounts[0].id,
      accounts,
    });
  }
  if (!providers.length) return base;
  providers.sort((a, b) => a.order - b.order);
  return { version: 1, activeProviderId: providers.some((p) => p.id === raw.activeProviderId) ? raw.activeProviderId : providers[0].id, providers };
}
function clampPct(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0; }

export function loadProvidersConfig() {
  try { return sanitizeConfig(JSON.parse(fs.readFileSync(providersConfigPath(), "utf8"))); }
  catch { return defaultConfig(); }
}
export function saveProvidersConfig(cfg) {
  const clean = sanitizeConfig(cfg);
  fs.mkdirSync(dataDir(), { recursive: true });
  const tmp = providersConfigPath() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(clean, null, 2));
  fs.renameSync(tmp, providersConfigPath());
  return clean;
}

// --- Account Vault (secrets, 0600, never exposed) ---
function loadSecrets() { try { return JSON.parse(fs.readFileSync(secretsPath(), "utf8")); } catch { return {}; } }
export function setAccountSecret(authRef, secret) {
  const all = loadSecrets();
  if (secret) all[authRef] = String(secret); else delete all[authRef];
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(secretsPath(), JSON.stringify(all), { mode: 0o600 });
  try { fs.chmodSync(secretsPath(), 0o600); } catch {}
}
export function hasAccountSecret(authRef) { return Boolean(loadSecrets()[authRef]); }
function getAccountSecret(authRef) { return loadSecrets()[authRef] || ""; }

// Public view: config + hasKey flags, no secrets.
export function publicProvidersView() {
  const cfg = loadProvidersConfig();
  return { ...cfg, providers: cfg.providers.map((p) => ({ ...p, accounts: p.accounts.map((a) => ({ ...a, hasKey: hasAccountSecret(a.authRef) })) })) };
}

// --- Quota Adapters: fetchQuota(provider, account) -> QuotaSnapshot ---
// Snapshot: { providerId, accountId, plan, windows:[{label,usedPercent,resetAt}], balance, updatedAt, source, note }
export async function fetchQuota(provider, account, fetchImpl = fetch) {
  const base = { providerId: provider.id, accountId: account.id, plan: account.plan || "", windows: [], balance: null, updatedAt: new Date().toISOString() };
  if (provider.adapter === "gemini_existing") {
    return { ...base, source: "gemini_existing", note: "Gemini 额度见下方现有面板" };
  }
  if (provider.adapter === "manual") {
    const c = account.calibration;
    if (!c) return { ...base, source: "manual", note: "无官方额度接口：在卡片底部校准一次（填已用百分比+重置时间）" };
    return { ...base, source: "manual_sync", windows: [{ label: "周限额", usedPercent: clampPct(c.usedPercent), resetAt: c.resetAt || "" }], note: c.syncedAt ? `手动校准于 ${c.syncedAt.slice(0, 16).replace("T", " ")}` : "手动校准" };
  }
  // balance_api
  const key = getAccountSecret(account.authRef);
  if (!key) return { ...base, source: "balance_api", note: "未填 API Key：在账号行填 Key 后可查余额" };
  const url = balanceUrl(provider);
  try {
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ...base, source: "balance_api", note: `查询失败 HTTP ${res.status}` };
    const data = await res.json();
    return { ...base, source: "balance_api", balance: parseBalance(provider.id, data), note: "官方余额接口" };
  } catch (e) {
    return { ...base, source: "balance_api", note: `查询失败：${String(e?.message || e).slice(0, 80)}` };
  }
}
function balanceUrl(p) {
  const b = (p.baseUrl || "").replace(/\/+$/, "");
  if (p.id === "deepseek") return `${b}/user/balance`;
  if (p.id === "moonshot") return `${b}/v1/users/me/balance`;
  return `${b}/v1/models`; // connectivity check for others; balance may be unavailable
}
function parseBalance(id, data) {
  if (id === "deepseek" && Array.isArray(data?.balance_infos)) {
    const i = data.balance_infos[0] || {};
    return { amount: i.total_balance ?? null, currency: i.currency || "CNY" };
  }
  if (id === "moonshot" && data?.data) return { amount: data.data.available_balance ?? null, currency: "CNY" };
  return { amount: null, currency: "", raw: "接口可达，该厂商无公开余额字段" };
}
