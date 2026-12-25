import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeAccountFingerprint,
  getDiscoverySettings,
  updateDiscoverySettings,
  discoverLocalAccounts,
  confirmDiscoveredAccounts,
  discoverImportableKeyConfigs,
  importDiscoveredKeyConfigs,
} from "../src/cooperation/account_discovery.js";
import { loadProvidersConfig, saveProvidersConfig, hasAccountSecret } from "../src/cooperation/providers.js";

function makeFakeJwt(payloadObj) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  return `${h}.${p}.FAKE_SIGNATURE_SECRET_9999`;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gc-disc-test-"));
const prevDataDir = process.env.GC_PROVIDERS_DIR;
process.env.GC_PROVIDERS_DIR = path.join(tmpRoot, "gc-data");

const fakeHome = path.join(tmpRoot, "home");
fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".gemini"), { recursive: true });
fs.mkdirSync(path.join(fakeHome, ".local", "share", "opencode"), { recursive: true });

// Fake secrets that MUST NEVER appear in any discovery/import response!
const SECRET_CODEX_ACCESS = "sk-codex-super-secret-access-token-XYZ123";
const SECRET_CODEX_REFRESH = "rt-codex-super-secret-refresh-token-XYZ456";
const SECRET_CODEX_APIKEY = "sk-openai-api-key-super-secret-9876";
const SECRET_CLAUDE_OAUTH = "sk-ant-oat01-super-secret-claude-token-ABC789";
const SECRET_CLAUDE_PROXY = "sk-deepseek-proxy-secret-token-7788";
const SECRET_GEMINI_ACCESS = "ya29.super-secret-gemini-access-token-DEF000";
const SECRET_OPENCODE_KEY = "oc-go-super-secret-key-GHI321";

// 1) Codex auth.json
const codexJwt = makeFakeJwt({
  email: "codex-user@example.com",
  exp: Math.floor(Date.now() / 1000) + 3600,
  "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
});
fs.writeFileSync(
  path.join(fakeHome, ".codex", "auth.json"),
  JSON.stringify({
    OPENAI_API_KEY: SECRET_CODEX_APIKEY,
    tokens: {
      id_token: codexJwt,
      access_token: SECRET_CODEX_ACCESS,
      refresh_token: SECRET_CODEX_REFRESH,
    },
  }),
);

// 2) Claude .credentials.json + .claude.json + proxy settings.json
fs.writeFileSync(
  path.join(fakeHome, ".claude", ".credentials.json"),
  JSON.stringify({
    claudeAiOauth: {
      accessToken: SECRET_CLAUDE_OAUTH,
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_5x",
      expiresAt: Date.now() - 60_000, // expired without refreshToken -> status = expired
    },
  }),
);
fs.writeFileSync(
  path.join(fakeHome, ".claude.json"),
  JSON.stringify({ oauthAccount: { emailAddress: "claude-max@example.com" } }),
);
fs.writeFileSync(
  path.join(fakeHome, ".claude", "settings.json"),
  JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
      ANTHROPIC_AUTH_TOKEN: SECRET_CLAUDE_PROXY,
      ANTHROPIC_MODEL: "deepseek-chat",
    },
  }),
);

// 3) Gemini CLI personal Gmail account
fs.writeFileSync(
  path.join(fakeHome, ".gemini", "google_accounts.json"),
  JSON.stringify({ active: "personal-dev@gmail.com" }),
);
fs.writeFileSync(
  path.join(fakeHome, ".gemini", "oauth_creds.json"),
  JSON.stringify({ access_token: SECRET_GEMINI_ACCESS }),
);

// 4) OpenCode auth.json
fs.writeFileSync(
  path.join(fakeHome, ".local", "share", "opencode", "auth.json"),
  JSON.stringify({
    "opencode-go": { key: SECRET_OPENCODE_KEY, email: "oc@example.com" },
  }),
);

// In-memory settings store for testing consent & ignore list
const memSettings = new Map();
const getSettingFn = (k, def = "") => (memSettings.has(k) ? memSettings.get(k) : def);
const setSettingFn = (k, v) => memSettings.set(k, String(v));

try {
  // Test 1: Default posture is auto-discovery ON out of the box (no manual consent/checkbox wall)
  const defaultDisc = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome },
    installedItems: [{ id: "openai", detected: true }],
    allowKeychain: false,
    getSettingFn,
  });
  assert.equal(defaultDisc.enabled, true);
  assert.equal(defaultDisc.needsConsent, false);
  assert.equal(defaultDisc.candidates.length, 4);

  // Test 2: Explicitly disabled consent MUST NOT read any auth files
  updateDiscoverySettings({ enabled: false }, { getSettingFn, setSettingFn });
  const denied = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome },
    installedItems: [{ id: "openai", detected: true }],
    allowKeychain: false,
    getSettingFn,
  });
  assert.equal(denied.enabled, false);
  assert.equal(denied.needsConsent, false);
  assert.equal(denied.candidates.length, 0);

  // Test 3: Enable discovery -> discovers Codex, Claude (expired), Gemini CLI (discontinued), OpenCode (ok)
  updateDiscoverySettings({ enabled: true }, { getSettingFn, setSettingFn });
  const disc = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome },
    installedItems: [
      { id: "openai", detected: true },
      { id: "anthropic", detected: true },
      { id: "opencode", detected: true },
      { id: "muse", detected: true },
      { id: "cursor", detected: false },
    ],
    allowKeychain: false,
    getSettingFn,
  });
  assert.equal(disc.enabled, true);
  assert.equal(disc.candidates.length, 4);

  // Zero secret leakage check across entire serialized response!
  const discText = JSON.stringify(disc);
  for (const sec of [
    SECRET_CODEX_ACCESS,
    SECRET_CODEX_REFRESH,
    SECRET_CODEX_APIKEY,
    SECRET_CLAUDE_OAUTH,
    SECRET_CLAUDE_PROXY,
    SECRET_GEMINI_ACCESS,
    SECRET_OPENCODE_KEY,
    "FAKE_SIGNATURE_SECRET_9999",
  ]) {
    assert.equal(discText.includes(sec), false, `Secret leaked in discovery output: ${sec}`);
  }

  const codexCand = disc.candidates.find((c) => c.providerId === "openai");
  assert.equal(codexCand.identityLabel, "codex-user@example.com");
  assert.equal(codexCand.plan, "Codex plus");
  assert.equal(codexCand.status, "ok");

  const claudeCand = disc.candidates.find((c) => c.providerId === "anthropic");
  assert.equal(claudeCand.identityLabel, "claude-max@example.com");
  assert.equal(claudeCand.status, "expired");

  const gemCand = disc.candidates.find((c) => c.providerId === "gemini");
  assert.equal(gemCand.identityLabel, "personal-dev@gmail.com");
  assert.equal(gemCand.status, "discontinued");

  const ocCand = disc.candidates.find((c) => c.providerId === "opencode");
  assert.equal(ocCand.identityLabel, "oc@example.com");
  assert.equal(ocCand.plan, "Go");
  assert.equal(ocCand.status, "ok");

  // Installed-but-not-logged-in guidance includes Muse (installed, no login) and NEVER includes Cursor (uninstalled)
  assert.equal(disc.notLoggedInTools.some((t) => t.providerId === "muse"), true);
  assert.equal(disc.notLoggedInTools.some((t) => t.providerId === "cursor"), false);

  // Test 4: Confirm Codex candidate -> adds account with fingerprint, subsequent scan deduplicates!
  const fakeFetch = async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => "" });
  const confirmed = await confirmDiscoveredAccounts(
    { candidateIds: [codexCand.candidateId], mode: "add" },
    { homeOverride: fakeHome, envOverride: { HOME: fakeHome }, fetchImpl: fakeFetch, getSettingFn },
  );
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.addedCount, 1);

  const cfgAfter = loadProvidersConfig();
  const openaiProv = cfgAfter.providers.find((p) => p.id === "openai");
  assert.equal(openaiProv.enabled, true);
  assert.equal(openaiProv.accounts[0].label, "codex-user@example.com");
  assert.equal(openaiProv.accounts[0].fingerprint, codexCand.candidateId);

  const rescan = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome },
    installedItems: [],
    allowKeychain: false,
    getSettingFn,
  });
  assert.equal(rescan.candidates.some((c) => c.providerId === "openai"), false, "Already-added account must be deduplicated");
  assert.equal(rescan.alreadyAddedCount, 1);

  // Test 5: Ignore fingerprint -> hidden until resetIgnored
  updateDiscoverySettings({ ignoreFingerprint: gemCand.candidateId }, { getSettingFn, setSettingFn });
  const afterIgnore = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome },
    installedItems: [],
    allowKeychain: false,
    getSettingFn,
  });
  assert.equal(afterIgnore.candidates.some((c) => c.providerId === "gemini"), false);
  assert.equal(afterIgnore.ignoredCount, 1);

  updateDiscoverySettings({ resetIgnored: true }, { getSettingFn, setSettingFn });
  assert.equal(getDiscoverySettings({ getSettingFn }).ignoredFingerprints.length, 0);

  // Test 6: Account switched in CLI (same slotRef, new email) -> detected as status="changed"
  const newCodexJwt = makeFakeJwt({
    email: "codex-work@example.com",
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
  });
  fs.writeFileSync(
    path.join(fakeHome, ".codex", "auth.json"),
    JSON.stringify({ tokens: { id_token: newCodexJwt, access_token: "new-tok", refresh_token: "new-rt" } }),
  );
  const afterSwitch = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome },
    installedItems: [],
    allowKeychain: false,
    getSettingFn,
  });
  const changedCodex = afterSwitch.candidates.find((c) => c.providerId === "openai");
  assert.equal(changedCodex.status, "changed");
  assert.equal(changedCodex.changedFromLabel, "codex-user@example.com");
  assert.equal(changedCodex.identityLabel, "codex-work@example.com");

  // Test 7: Importable Key configs (Claude settings.json DeepSeek proxy) -> zero raw key leakage & imports to vault!
  const importable = discoverImportableKeyConfigs({ homeOverride: fakeHome, envOverride: { HOME: fakeHome } });
  const impText = JSON.stringify(importable);
  assert.equal(impText.includes(SECRET_CLAUDE_PROXY), false, "Raw proxy key must NEVER appear in importable preview");
  const dsImp = importable.find((x) => x.providerId === "deepseek");
  assert.ok(dsImp, "Should discover DeepSeek key from ~/.claude/settings.json");
  assert.equal(dsImp.keyLast4, "7788");

  const impRes = await importDiscoveredKeyConfigs(
    { importIds: [dsImp.importId] },
    { homeOverride: fakeHome, envOverride: { HOME: fakeHome }, fetchImpl: fakeFetch },
  );
  assert.equal(impRes.ok, true);
  assert.equal(impRes.importedCount, 1);
  const cfgImp = loadProvidersConfig();
  const dsProv = cfgImp.providers.find((p) => p.id === "deepseek");
  assert.equal(dsProv.enabled, true);
  assert.equal(hasAccountSecret(dsProv.accounts.find((a) => a.id === dsProv.activeAccountId).authRef), true);

  // Test 8: Fingerprint determinism
  assert.equal(
    computeAccountFingerprint("openai", "~/.codex/auth.json", "A@B.com"),
    computeAccountFingerprint("openai", "~/.codex/auth.json", "a@b.com"),
  );

  // Test 9: Expanded drawer discovery (GitHub Copilot hosts.json, Grok CLI, shell env keys) with ZERO secret leak
  const SECRET_COPILOT_OAUTH = "ghu_super_secret_copilot_token_5555";
  const SECRET_GROK_KEY = "xai-super-secret-grok-key-4444";
  const SECRET_ENV_OR = "sk-or-v1-super-secret-openrouter-3333";
  fs.mkdirSync(path.join(fakeHome, ".config", "github-copilot"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".config", "github-copilot", "hosts.json"),
    JSON.stringify({ "github.com": { user: "octocat-dev", oauth_token: SECRET_COPILOT_OAUTH } }),
  );
  fs.mkdirSync(path.join(fakeHome, ".grok"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".grok", "user-settings.json"),
    JSON.stringify({ apiKey: SECRET_GROK_KEY, defaultModel: "grok-3" }),
  );
  const discExpanded = discoverLocalAccounts({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome, OPENROUTER_API_KEY: SECRET_ENV_OR },
    installedItems: [],
    allowKeychain: false,
    getSettingFn,
  });
  assert.equal(JSON.stringify(discExpanded).includes(SECRET_COPILOT_OAUTH), false, "Copilot oauth_token must never leak");
  const copilotCand = discExpanded.candidates.find((c) => c.providerId === "github-copilot");
  assert.ok(copilotCand, "Should discover GitHub Copilot username from hosts.json");
  assert.equal(copilotCand.identityLabel, "octocat-dev");

  const impExpanded = discoverImportableKeyConfigs({
    homeOverride: fakeHome,
    envOverride: { HOME: fakeHome, OPENROUTER_API_KEY: SECRET_ENV_OR },
    getSettingFn,
  });
  const impExpText = JSON.stringify(impExpanded);
  assert.equal(impExpText.includes(SECRET_GROK_KEY), false, "Grok API key must never leak");
  assert.equal(impExpText.includes(SECRET_ENV_OR), false, "Env OPENROUTER_API_KEY must never leak");
  assert.ok(impExpanded.some((x) => x.providerId === "xai" && x.keyLast4 === "4444"), "Should discover Grok CLI key");
  assert.ok(impExpanded.some((x) => x.providerId === "openrouter" && x.keyLast4 === "3333"), "Should discover OPENROUTER_API_KEY env var");

  console.log("account_discovery.test.js PASS (9/9 checks)");
} finally {
  if (prevDataDir === undefined) delete process.env.GC_PROVIDERS_DIR;
  else process.env.GC_PROVIDERS_DIR = prevDataDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
