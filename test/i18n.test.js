import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { renderCooperationHtml } from "../src/cooperation/web_html.js";

const hasCJK = (s) => /[\u4e00-\u9fff]/.test(String(s || ""));

function loadI18nApi() {
  const src = fs.readFileSync("src/cooperation/hud/i18n.js", "utf8");
  const sandbox = {
    window: { addEventListener() {}, dispatchEvent() {} },
    document: {
      documentElement: { getAttribute() { return null; }, setAttribute() {}, dataset: {}, lang: "zh-CN" },
      readyState: "complete",
      body: null,
      getElementById() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
    },
    localStorage: { getItem() { return "zh"; }, setItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class {},
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    fetch: async () => ({ ok: true }),
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);
  return sandbox.window.__COOPERATION_I18N__;
}

function extractHtmlStrings(html) {
  const texts = new Set();
  const attrs = new Set();
  const clean = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "");
  for (const m of clean.matchAll(/\b(?:placeholder|title|aria-label)="([^"]+)"/g)) {
    const v = m[1].replace(/\s+/g, " ").trim();
    if (hasCJK(v)) attrs.add(v);
  }
  for (const m of clean.matchAll(/>([^<>]+)</g)) {
    const v = m[1]
      .replace(/&middot;/g, "·")
      .replace(/&bull;/g, "•")
      .replace(/&times;/g, "×")
      .replace(/&rarr;/g, "→")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\s+/g, " ")
      .trim();
    if (hasCJK(v)) texts.add(v);
  }
  return { texts: [...texts], attrs: [...attrs] };
}

const api = loadI18nApi();
const html = renderCooperationHtml("test-token");

// 1. Settings dialog (#syncDialog) must have 100% coverage (only literal "中文" toggle stays Chinese)
const syncMatch = html.match(/<dialog id="syncDialog"[\s\S]*?<\/dialog>/);
assert.ok(syncMatch, "#syncDialog must exist in rendered HTML");
const syncRes = extractHtmlStrings(syncMatch[0]);
const syncMissText = syncRes.texts.filter((s) => s !== "中文" && hasCJK(api.translateText(s)));
const syncMissAttr = syncRes.attrs.filter((s) => hasCJK(api.translateText(s)));
assert.deepEqual(syncMissText, [], `#syncDialog untranslated text: ${syncMissText.join(" | ")}`);
assert.deepEqual(syncMissAttr, [], `#syncDialog untranslated attrs: ${syncMissAttr.join(" | ")}`);

// 2. Entire rendered HTML (all tabs + all dialogs + onboarding + audit + MCP + hosts) must have 0 untranslated strings
const allRes = extractHtmlStrings(html);
const allMissText = allRes.texts.filter((s) => s !== "中文" && hasCJK(api.translateText(s)));
const allMissAttr = allRes.attrs.filter((s) => hasCJK(api.translateText(s)));
assert.deepEqual(allMissText, [], `HTML untranslated text: ${allMissText.join(" | ")}`);
assert.deepEqual(allMissAttr, [], `HTML untranslated attrs: ${allMissAttr.join(" | ")}`);

// 3. Dynamic UI strings across Settings, Quota, Providers, MCP, Hosts, News
const dynamicSamples = [
  ["当前 v1.5.15", "Current v1.5.15"],
  ["当前版本 v1.5.15（底层壳 v1.5.14）", "Version v1.5.15 (Shell v1.5.14)"],
  ["已开启 · 全部模型 · 20%", "Enabled · All Pools · 20%"],
  ["当前：素宣描金（切至玄金暗卷）", "Light · Switch to Dark"],
  ["当前：已开启（点击关闭）", "On (click to hide)"],
  ["当前：卡片模式（切为紧凑）", "Cards (switch to Compact)"],
  ["Google 生态余额与福利（当前：Google AI Pro）", "Google Ecosystem Credits & Perks (Google AI Pro)"],
  ["已勾选 2 个模型 · 本机检测到 5 个软件/配置", "2 selected · 5 detected locally"],
  ["本地 MCP 服务 (127.0.0.1:3847) · 在线", "Local MCP (127.0.0.1:3847) · Online"],
  ["检查时间 01:37:04 · 密钥 已填私钥", "Checked 01:37:04 · Auth: Inline Key"],
  ["0/1 在线 · 01:37:08", "0/1 online · 01:37:08"],
  ["• Key 已连通", "• Key Connected"],
  ["★ 星标置顶", "★ Starred"],
  ["未归类", "Uncategorized"],
  ["✦ 跟随当前：热点标签层级展示", "✦ Follow Active: 热点标签层级展示"],
  ["$10 赠金/月 · Key 已连通（50 模型）", "$10 credit/mo · Key Connected (50 models)"],
  ["套餐参考：1,000 积分 / 月", "Plan Ref: 1,000 credits / mo"],
  ["套餐参考：200 单元 / 月", "Plan Ref: 200 units / mo"],
  ["套餐参考：5 TB 云存储", "Plan Ref: 5 TB Cloud Storage"],
  ["周限额重置时间：12月23日", "Weekly reset: Dec 23"],
  ["本地 :3847 与公网隧道（ngrok）均已连通", "Local :3847 & Public Tunnel (ngrok) connected"],
  ["Claude Opus 5.5, Claude Sonnet 5.5（Antigravity 内置额度，非 Claude 官网订阅；独立 5h + 1周双池，与 Gemini 互不占用）", "Claude Opus 5.5, Claude Sonnet 5.5 (Antigravity built-in pool, not Claude.ai; independent 5h + weekly windows)"],
  ["无感通道待就绪（优先 A: Chrome 扩展 / 备选 B: ⌘M 最小化 Gemini 用量窗） · 11:14:29", "Auto-sync idle (Channel A: Chrome ext / Channel B: ⌘M minimized Gemini Usage) · 11:14:29"],
  ["全量未提交 (12 文件 · +192 −29)", "All Uncommitted (12 files · +192 −29)"],
  ["全部 (0)", "All (0)"],
  ["只读 (42)", "Read-only (42)"],
  ["写/执行 (32)", "Write/Exec (32)"],
  ["5h: 5h 滚动周期（满额） · 周: 7天滚动周期（满额） · Claude Opus 5.5, Claude Sonnet 5.5（Antigravity 内置额度，非 Claude 官网订阅；独立 5h + 1周双池，与 Gemini 互不占用）", "5h: 5h rolling window (full) · Weekly: 7d rolling window (full) · Claude Opus 5.5, Claude Sonnet 5.5 (Antigravity built-in pool, not Claude.ai; independent 5h + weekly windows)"],
  ["提示词已保存", "Prompt saved"],
  ["已填入队列（↵ 发送）", "Inserted into Queue (↵ to send)"],
  ["共 74 个工具 · 远程冻结 15 核心门面 · 点击卡片仅看对应工具", "74 tools total · 15 core facade frozen remotely · Click a card to filter"],
  ["编程研发", "Coding"],
  ["读文件与检索", "File Read & Search"],
  ["63/63 源在线 ▾", "63/63 sources online ▾"],
  ["行业精华速览 · 11 条", "Industry Highlights · 11 items"],
  ["13 条", "13 items"],
  ["12 条未读", "12 unread"],
  ["仅看未读", "Unread Only"],
  ["额度重置 · Claude", "Quota Reset · Claude"],
  ["重置卡已发放", "Reset pass issued"],
  ["缓存快照（A/B 未在线）", "Cached Snapshot"],
  ["官网可看已用", "Check Usage Online"],
  ["重置时间：12:58", "Resets: 12:58"],
  ["重置时间：Dec 30 at 18:58", "Resets: Dec 30 at 18:58"],
  ["已勾选", "Showing"],
  ["个模型 · 本机检测到", "models · Found"],
  ["个软件/配置", "local apps/configs"],
  ["允许并更新", "Allow & Update"],
  ["暂不更新", "Not Now"],
  ["连接失败：fetch failed", "Connection failed: fetch failed"],
  ["自动复用 gemini-api 钥匙串 Key（AQ.A…xNlQ）· 点「配置」重新检查", "Reusing gemini-api keyring Key (AQ.A…xNlQ) · Click Configure to re-check"],
  ["Tailscale (未装)", "Tailscale (Not installed)"],
  ["✓ 固定地址 · 重启自恢复 · 已授权 3 个客户端", "✓ Static URL · Auto-restores · 3 client(s) authorized"],
  ["未开启 · 写工具目前仅受 OAuth 2.1 与 /audit 紧急暂停开关保护", "Off · Write tools are protected only by OAuth 2.1 & Audit E-Stop"],
  ["4 项可查余额 · 6 项其他福利", "4 tracked credits · 6 perks"],
  ["昨天 21:48", "Yesterday 21:48"],
  ["今天 14:20", "Today 14:20"],
  ["Gemini Cooperation v1.5.15 已是最新版本，无需更新。", "Gemini Cooperation v1.5.15 is already the latest version."],
  ["当前版本 v1.5.15，检测到新版本 v1.6.0。是否允许下载并安装此次更新？", "Current v1.5.15 → New version v1.6.0 is available. Allow downloading and installing this update?"],
  ["中文", "中文"],
];
for (const [zh, expected] of dynamicSamples) {
  assert.equal(api.translateText(zh), expected, `translateText(${zh})`);
}

// 4. Strict DOM round-trip test (catches DOMStringMap hyphen errors like dataset["i18nOrig_aria-label"])
function makeStrictDataset() {
  return new Proxy({}, {
    set(target, prop, value) {
      if (typeof prop === "string" && /-[a-z]/.test(prop)) {
        throw new SyntaxError(`Invalid DOMStringMap key: ${prop}`);
      }
      target[prop] = String(value);
      return true;
    },
  });
}

function makeEl(tag, attrs = {}, children = []) {
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    dataset: makeStrictDataset(),
    getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    children,
  };
  for (const c of children) c.parentElement = el;
  return el;
}

function makeText(val) {
  return { nodeType: 3, nodeValue: val, parentElement: null };
}

{
  const navText = makeText("额度");
  const navEl = makeEl("nav", { "aria-label": "功能分区", title: "设置与同步" }, [navText]);
  const settingsTitle = makeText("设置与同步");
  const langBtnZhText = makeText("中文");
  const inputEl = makeEl("input", { placeholder: "搜索会话…" });
  const textareaUserText = makeText("用户输入不翻译");
  const textareaEl = makeEl("textarea", {
    placeholder: "输入消息，输入 & 续接历史会话，@ 提及扩展/MCP，/ 调用模板或 /handoff，⌘V 粘贴图片…（↵ 发送，⇧↵ 换行）",
  }, [textareaUserText]);
  const syncDialog = makeEl("dialog", { id: "syncDialog", "aria-label": "设置与同步" }, [settingsTitle, langBtnZhText, inputEl, textareaEl]);
  const bodyEl = makeEl("body", {}, [navEl, syncDialog]);

  const allNodes = [];
  (function flatten(n) {
    for (const c of n.children || []) {
      allNodes.push(c);
      if (c.nodeType === 1) flatten(c);
    }
  })(bodyEl);

  const src = fs.readFileSync("src/cooperation/hud/i18n.js", "utf8");
  let persistedLang = null;
  const domSandbox = {
    window: { addEventListener() {}, dispatchEvent() {} },
    document: {
      title: "Gemini Cooperation · 本地协作面板",
      documentElement: { getAttribute() { return null; }, setAttribute() {}, dataset: makeStrictDataset(), lang: "zh-CN" },
      readyState: "complete",
      body: bodyEl,
      getElementById() { return null; },
      querySelectorAll(sel) { return sel === "dialog" ? [syncDialog] : []; },
      addEventListener() {},
      createTreeWalker(root) {
        const list = [];
        (function walk(n) {
          for (const c of n.children || []) {
            list.push(c);
            if (c.nodeType === 1) walk(c);
          }
        })(root);
        let idx = 0;
        return { nextNode: () => (idx < list.length ? list[idx++] : null) };
      },
    },
    localStorage: { getItem() { return "zh"; }, setItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    CustomEvent: class {},
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    fetch: async (_url, init) => { persistedLang = JSON.parse(init.body).ui_language; return { ok: true }; },
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
    console,
  };
  domSandbox.globalThis = domSandbox;
  vm.runInNewContext(src, domSandbox);

  domSandbox.window.__COOPERATION_I18N__.setLang("en", { persistLocal: true, persistServer: true });
  assert.equal(domSandbox.document.title, "Gemini Cooperation · Local Workspace");
  assert.equal(navEl.getAttribute("aria-label"), "Navigation");
  assert.equal(navEl.getAttribute("title"), "Settings & Sync");
  assert.equal(navText.nodeValue, "Quota");
  assert.equal(settingsTitle.nodeValue, "Settings & Sync");
  assert.equal(langBtnZhText.nodeValue, "中文");
  assert.equal(inputEl.getAttribute("placeholder"), "Search chats…");
  assert.equal(textareaEl.getAttribute("placeholder"), "Message Gemini… (& resume chat, @ mention, / templates or /handoff, ⌘V paste image)");
  assert.equal(textareaUserText.nodeValue, "用户输入不翻译");
  assert.equal(syncDialog.getAttribute("aria-label"), "Settings & Sync");
  assert.equal(persistedLang, "en");

  // Toggle back to Chinese — must restore losslessly
  domSandbox.window.__COOPERATION_I18N__.setLang("zh", { persistLocal: true, persistServer: true });
  assert.equal(domSandbox.document.title, "Gemini Cooperation · 本地协作面板");
  assert.equal(navEl.getAttribute("aria-label"), "功能分区");
  assert.equal(navText.nodeValue, "额度");
  assert.equal(settingsTitle.nodeValue, "设置与同步");
  assert.equal(inputEl.getAttribute("placeholder"), "搜索会话…");
  assert.equal(persistedLang, "zh");
}

// 5. Dynamic JS UI guard: static Chinese text & attr literals rendered by JS UI files must all translate cleanly
const jsUiFiles = [
  "src/cooperation/web_client_providers.js",
  "src/cooperation/hud/ops.js",
  "src/cooperation/hud/hud.js",
  "src/cooperation/web_client_core.js",
  "src/cooperation/web_client_send.js",
  "src/cooperation/web_client_settings.js",
];
const jsUntranslated = [];
for (const filePath of jsUiFiles) {
  const code = fs.readFileSync(filePath, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
  for (const m of code.matchAll(/>([^<>`"\x27${}\n]{1,120})</g)) {
    const t = m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
    if (t !== "中文" && hasCJK(t) && hasCJK(api.translateText(t))) {
      jsUntranslated.push(`${filePath}: ${t}`);
    }
  }
}
assert.deepEqual(jsUntranslated, [], `Dynamic JS UI untranslated text: ${jsUntranslated.join(" | ")}`);

// 6. Compound & recently added UI strings (drawer, table, MCP probe errors, desktop labels)
for (const item of [
  ["管理模型", "Manage Models"],
  ["本机已检测到 · 7", "Detected Locally · 7"],
  ["本机未检测到 · 13", "Not Detected Locally · 13"],
  ["完成（已选 2）", "Done (2 selected)"],
  ["扫描完成 · 本机检出 7 个已安装工具（18:11:22）", "Scan complete · 7 local tools found (18:11:22)"],
  ["已装 13 · 可派活 4", "13 installed · 4 ready"],
  ["另有 9 个已关闭 / 不支持派单的已折叠 ▾", "9 disabled / non-dispatchable folded ▾"],
  ["失败 0.3s", "Failed 0.3s"],
  ["仅检测 · 免费版 · 周限额 已用 5% · 无公开派单通道，仅检测安装", undefined],
  ["登录 Token 已过期（401），请在终端执行 `codex login` 重新登录", undefined],
  ["尚未登录或缺少凭证，请先在终端执行 cursor-agent login（或配置 CURSOR_API_KEY）", undefined],
  ["Node 运行时版本过低（需 Node 20+），请切换默认 nvm 版本或升级 Node", undefined],
  ["Agy 额度 · Gemini App · DeepSeek · Muse（共 4 项）", undefined],
  ["今日 14 · 5h 3 · 7天 360 · 30天 751 · AI 点数", "Today 14 · 5h 3 · 7d 360 · 30d 751 · AI Credits"],
  ["今日 14 · 5h 3 · 7天 360 · 30天 751 · AI 点数 1000", "Today 14 · 5h 3 · 7d 360 · 30d 751 · AI Credits 1000"],
  ["今日 14 · 5h 3 · 7天 360 · 30天 751", "Today 14 · 5h 3 · 7d 360 · 30d 751"],
  ["Muse.app 同步 · ", "Muse.app Sync · "],
  ["手动校准 · ", "Manual Calibration · "],
  ["官方余额 API · ", "Official Balance API · "],
  ["Gemini.app 同步", "Gemini.app Sync"],
  ["macOS 钥匙串", "macOS Keychain"],
  ["按量余额 · 21:08", "Pay-as-you-go · 21:08"],
  ["额度页 · 管理模型", "Quota Page · Manage Models"],
  ["MCP · 多智能体协同", "MCP · Multi-Agent Orchestration"],
  ["生成报告失败：报告为空", "Generate report failed: Report is empty"],
  ["＋ 添加 / 管理账号", "+ Add / Manage Accounts"],
  ["本地已登录", "Local Signed In"],
  ["未登录", "Not Signed In"],
  ["已同步", "Synced"],
  ["每个账号独立保存 API Key，切换账号即自动查询对应余额。", "Each account stores its own API Key independently; switching accounts fetches that account's balance."],
  ["支持多账号档案与独立校准；本地 Claude Code 实时会话请在终端运行 claude login 切换。", "Supports multiple account profiles & independent calibration; to switch live Claude Code CLI login, run claude login in Terminal."],
  ["新增功能", "New Features"],
  ["体验优化", "Improvements"],
  ["问题修复", "Bug Fixes"],
  ["本次更新内容", "What's New"],
  ["本次更新包含功能改进与体验优化，详细变更可前往发布页查看。", "This update includes feature improvements and experience enhancements. See the release page for full details."],
  ["派单给本机 AI（任意端 Agent → 本机干活 AI）", "Dispatch to Local AI (Any-Device Agent → Local Worker AI)"],
  [
    "手机 / 平板 / 网页 / 桌面端 / CLI 等任意接入本 MCP 的 Agent 均可指挥派单（指挥端本身无需 CLI/CDP）；下方列表是这台电脑上负责干活的本机 AI（需具备 CLI 或桌面 CDP 可控通道），开关仅控制其能否被派活（查看额度请在「额度 → 管理模型」勾选）。",
    "Any agent connected to this MCP (phone, tablet, web, desktop, or CLI) can orchestrate tasks without needing CLI/CDP itself. The list below shows local worker AIs on this computer (requiring a CLI or desktop CDP channel); switches control dispatch eligibility only (manage quota cards in Quota → Manage Models).",
  ],
  ["同步全部", "Sync All"],
  ["1. 选择告警模型（同步自额度页 · 未选则监控全部）", "1. Select Models (Synced from Quota · Empty = All)"],
  ["3. 剩余额度 / 余额告警阈值（各池独立设置）", "3. Remaining Quota / Balance Thresholds (Per Pool)"],
  ["未配置 Key / 暂无余额数据", "No API Key / No balance data"],
  ["未同步或未校准 / 暂无额度数据", "Not synced or calibrated / No quota data"],
  ["已用完 (0%)", "Depleted (0%)"],
  ["配置 API Key", "Configure API Key"],
  ["可填独立 API Key 查余额/套餐窗口，或在下方手动校准订阅额度", "Add an API Key for balance/plan lookup, or calibrate your subscription below."],
  ["粘贴 DeepSeek API Key 查询余额", "Paste DeepSeek API Key to check balance"],
]) {
  const [sample, expected] = item;
  const actual = api.translateText(sample);
  assert.ok(!hasCJK(actual), `Untranslated dynamic sample: ${sample} => ${actual}`);
  if (expected !== undefined) {
    assert.equal(actual, expected, `translateText(${JSON.stringify(sample)})`);
  }
}

console.log(`i18n.test.js passed (${allRes.texts.length} HTML texts + ${allRes.attrs.length} HTML attrs + ${jsUiFiles.length} dynamic JS UI files + strict DOM round-trip verified 100%)`);
