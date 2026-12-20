// Queue automation (Phase 4): decide when RepoMap / HANDOFF context chips
// attach automatically and which Verify Gate command a coding task gets.
//
// Design rules (user request 2026-12-20):
// - RepoMap: first message of a new session, or first message after the
//   workspace changes; never repeated in the same session unless the
//   workspace changed or git HEAD moved (map is stale).
// - HANDOFF: same triggers, only when HANDOFF.md exists and this session
//   has not already received the current content (hash compared).
// - Verify Gate: only for obviously-coding tasks; command inferred from
//   the task text, then PLAN.md, then project manifests. Chat / Q&A tasks
//   are never bound and never forced into the queue.
// Everything here is pure or filesystem-read-only so it is unit-testable;
// persistence of "already attached" records lives in the route layer.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveGit } from "../platform.js";

const execFileAsync = promisify(execFile);

export const AUTO_CONTEXT_STATE_KEY = "queue_auto_context_state_v1";
export const DEFAULT_VERIFY_MAX_RETRIES = 3;

export function autoSettingsFromMap(map = {}) {
  return {
    auto_enabled: map.queue_automation_enabled !== "0",
    auto_repo_map: map.auto_repo_map === "1",
    auto_handoff: map.auto_handoff === "1",
    auto_verify_gate: map.auto_verify_gate !== "0",
    verify_max_retries: Math.max(0, Math.min(10, Number(map.verify_max_retries ?? DEFAULT_VERIFY_MAX_RETRIES) || 0)),
  };
}

export const VERIFY_BY_PROJECT_KEY = "queue_verify_by_project_v1";

export function hashText(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Coding-task detection (conservative: obvious coding only)
// ---------------------------------------------------------------------------

const CHAT_ONLY_PATTERNS = [
  /^(你好|hi|hello|hey|早上好|晚上好|谢谢|感谢|再见|拜拜)[\s!！。.~]*$/i,
  /(写|作|来)(一首|首|个)?(诗|歌|故事|小说|笑话|对联|散文)/,
  /(翻译|translate).{0,40}(成|为|to)\s*(英文|中文|日文|韩文|法文|english|chinese)/i,
  /^(什么是|什么叫|解释一下|解释下|介绍一下|介绍下|讲讲|说说|聊聊|为什么|为何|怎么理解|如何理解)/,
  /(今天|明天|昨天).{0,12}(天气|新闻|热点|吃什么|去哪)/,
  /^(帮我)?(总结|概括|归纳|润色|改写|扩写|缩写)(一下|下)?(这|上|下|下面|上面|这段|这篇)/,
];

const CODING_VERB_PATTERNS = [
  /(实现|开发|编写|写|加|新增|添加|补上|做)(一个|个|一下|下)?[^，。；\n]{0,24}(功能|模块|组件|页面|接口|api|函数|方法|类|脚本|工具|命令|按钮|开关|逻辑|算法|测试|用例|hook|中间件|插件|服务|页面|弹窗|队列|胶囊)/i,
  /(修复|修好|修|解决|排查|定位|debug|fix|修复一下)[^，。；\n]{0,30}(bug|报错|错误|异常|崩溃|失败|问题|闪退|卡死|死循环|内存泄漏|竞态|回归|error|exception|crash|fail)/i,
  /(重构|优化|改造|拆分|合并|迁移|升级|降级|refactor)[^，。；\n]{0,40}(代码|模块|函数|组件|架构|逻辑|文件|项目|依赖|接口|api|类|方法|路由|队列)/i,
  /(改|修改|调整|更新|编辑|删除|移除|去掉|换成|替换)[^，。；\n]{0,24}(代码|逻辑|函数|组件|样式|布局|配置|文件|接口|按钮|文案|参数|变量|字段|路由|页面)/i,
  /\b(implement|add|create|build|fix|refactor|debug|patch|update|change|remove|delete|rename|migrate|optimize)\b[^.\n]{0,60}\b(function|component|module|feature|bug|error|test|api|endpoint|class|method|file|code|script|button|queue|handler|route|logic|ui|page)\b/i,
  /(跑|运行|执行)(一下|下)?[^，。；\n]{0,16}(测试|test|构建|build|typecheck|lint|ci)/i,
  /(测试|验证|验收)(一下|下)?[^，。；\n]{0,20}(功能|代码|改动|修复|实现|这个|刚才|上面)/i,
  /(提交|推送|commit|push|合并|merge|rebase|cherry-pick)/i,
  /(部署|发布|打包|构建)(一下|下)?[^，。；\n]{0,16}(应用|app|版本|包|项目|服务|网站|dmg|release)/i,
];

const CODE_SIGNAL_PATTERNS = [
  /```[\s\S]*```/, // fenced code block
  /\b[\w./-]+\.(js|mjs|cjs|ts|tsx|jsx|swift|py|go|rs|java|kt|c|cpp|h|hpp|rb|php|cs|css|html|json|ya?ml|toml|sh|sql|vue|svelte)\b/i,
  /(^|\n)\s*(at\s+\S+\s*\(|Traceback|TypeError|ReferenceError|SyntaxError|NullPointerException|panic:|error\[E\d+\]|npm ERR!|FAIL\s+\S+\.test\.)/m,
  /\b(npm|pnpm|yarn|bun|pytest|cargo|go test|make|swift build|xcodebuild|gradle|mvn|dotnet)\b[^\n]{0,40}\b(test|build|run|check|lint)\b/i,
  /(函数|变量|参数|返回值|接口|组件|模块|类|方法|路由|中间件|数据库|schema|sql|api|sdk|cli|git|ci|类型检查|单元测试|集成测试|端到端|e2e)/i,
];

/**
 * True only when the text is obviously a coding task. Chat, Q&A,
 * translation and creative writing return false so they are never bound
 * to a Verify Gate or forced into the queue.
 */
export function isCodingTask(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return false;
  // Strip auto/manual context prefixes so a RepoMap chip alone never
  // turns a chat message into a "coding task".
  const body = text
    .replace(/### (?:RepoMap|HANDOFF\.md|PLAN\.md|RESEARCH_NOTE\.md)[\s\S]*?(?=\n\n(?![#\-*])|$)/g, "")
    .trim();
  const probe = body || text;
  const hasVerb = CODING_VERB_PATTERNS.some((re) => re.test(probe));
  const hasCodeSignal = CODE_SIGNAL_PATTERNS.some((re) => re.test(probe));
  if (CHAT_ONLY_PATTERNS.some((re) => re.test(probe)) && !hasVerb) return false;
  if (hasVerb) return true;
  // Action verb + concrete file path is coding even without an object noun.
  if (/(实现|修复|重构|优化|改造|修改|添加|新增|删除|移除|fix|refactor|implement|patch)/i.test(probe)
    && /\b[\w./-]+\.(js|mjs|cjs|ts|tsx|jsx|swift|py|go|rs|java|kt|c|cpp|h|rb|php|cs|css|html|json|ya?ml|toml|sh|sql)\b/i.test(probe)) {
    return true;
  }
  // A file path / stack trace plus an imperative-ish length is coding;
  // a bare mention ("什么是 app.js？") is not.
  if (hasCodeSignal && probe.length >= 12 && !/^(什么是|什么叫|解释|介绍|为什么|为何|how does|what is|why)/i.test(probe)) {
    return /(帮我|请|麻烦|需要|想要|能不能|可以|直接|继续|接着|然后|并且|同时|把|将|让|给)/.test(probe) || probe.length >= 40;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Verify command extraction / inference
// ---------------------------------------------------------------------------

const KNOWN_RUNNER_RE =
  /^(npm|pnpm|yarn|bun|npx|node|pytest|python3?|cargo|go|make|swift|xcodebuild|gradle|\.\/gradlew|mvn|dotnet|composer|php|ruby|bundle|deno|tsc|eslint|vitest|jest|playwright)\b/;

export function sanitizeVerifyCommand(raw) {
  let cmd = String(raw || "").trim().replace(/^`+|`+$/g, "").trim();
  cmd = cmd.replace(/^(?:\$|>|PS>)\s*/, "").trim();
  if (!cmd || cmd.length > 240) return "";
  if (/[\n\r;|<>`$\\]/.test(cmd)) return "";
  // Allow a single && chain of known runners (e.g. typecheck && test).
  const parts = cmd.split(/\s*&&\s*/);
  if (parts.length > 3) return "";
  if (!parts.every((p) => KNOWN_RUNNER_RE.test(p.trim()))) return "";
  return parts.map((p) => p.trim()).join(" && ");
}

function extractBacktickCommands(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/`([^`\n]{2,240})`/g)) {
    const cmd = sanitizeVerifyCommand(m[1]);
    if (cmd) out.push(cmd);
  }
  return out;
}

/** Explicit verify command written in the task text itself. */
export function extractVerifyCommandFromText(rawText) {
  const text = String(rawText || "");
  if (!text.trim()) return "";
  const labeled = text.match(
    /(?:验证命令|验收命令|verify(?:\s*gate)?(?:\s*command)?|test command)\s*[:：]?\s*`?([^\n`；;]+)`?/i,
  );
  if (labeled) {
    const cmd = sanitizeVerifyCommand(labeled[1]);
    if (cmd) return cmd;
  }
  const runIt = text.match(/(?:运行|执行|跑|run)\s*`([^`\n]+)`/i);
  if (runIt) {
    const cmd = sanitizeVerifyCommand(runIt[1]);
    if (cmd && /(test|check|build|lint|typecheck)/.test(cmd)) return cmd;
  }
  // Bare command line, e.g. a line that is exactly `npm run test:core`.
  for (const line of text.split("\n")) {
    const cmd = sanitizeVerifyCommand(line.trim());
    if (cmd && /(test|check|build|lint|typecheck|verify)/.test(cmd)) return cmd;
  }
  return "";
}

/** Verify command declared in PLAN.md (labeled line first, then backticks). */
export function extractVerifyCommandFromPlan(planMarkdown) {
  const text = String(planMarkdown || "");
  if (!text.trim()) return "";
  const fromLabel = extractVerifyCommandFromText(text);
  if (fromLabel) return fromLabel;
  for (const cmd of extractBacktickCommands(text)) {
    if (/(test|check|build|lint|typecheck|verify)/.test(cmd)) return cmd;
  }
  return "";
}

function readJsonIfExists(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function exists(file) {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

function packageManagerFor(ws) {
  if (exists(path.join(ws, "pnpm-lock.yaml"))) return "pnpm";
  if (exists(path.join(ws, "yarn.lock"))) return "yarn";
  if (exists(path.join(ws, "bun.lockb")) || exists(path.join(ws, "bun.lock"))) return "bun";
  return "npm";
}

function scriptCommand(pm, script) {
  if (script === "test" && pm === "npm") return "npm test";
  if (pm === "yarn") return `yarn ${script}`;
  if (pm === "bun") return `bun run ${script}`;
  return `${pm} run ${script}`;
}

/** Infer from package.json scripts: typecheck + test (+ build if no test). */
export function inferFromPackageJson(ws) {
  const pkg = readJsonIfExists(path.join(ws, "package.json"));
  const scripts = pkg && typeof pkg.scripts === "object" && pkg.scripts ? pkg.scripts : null;
  if (!scripts) return "";
  const usable = (name) => {
    const v = String(scripts[name] || "").trim();
    return v && !/no test specified/i.test(v) && !/^echo\b/i.test(v);
  };
  const pm = packageManagerFor(ws);
  const parts = [];
  if (usable("typecheck")) parts.push(scriptCommand(pm, "typecheck"));
  const testScript = usable("test:core") ? "test:core" : usable("test") ? "test" : "";
  if (testScript) parts.push(scriptCommand(pm, testScript));
  if (!testScript && usable("build")) parts.push(scriptCommand(pm, "build"));
  return parts.join(" && ");
}

export function inferFromWorkspaceManifests(ws) {
  const fromPkg = inferFromPackageJson(ws);
  if (fromPkg) return { cmd: fromPkg, source: "package.json" };

  const pyproject = path.join(ws, "pyproject.toml");
  if (exists(pyproject)) {
    let raw = "";
    try { raw = fs.readFileSync(pyproject, "utf8"); } catch {}
    if (/pytest/.test(raw) || exists(path.join(ws, "tests")) || exists(path.join(ws, "test"))) {
      return { cmd: "pytest", source: "pyproject.toml" };
    }
  }
  if (exists(path.join(ws, "pytest.ini")) || exists(path.join(ws, "setup.cfg"))) {
    return { cmd: "pytest", source: "pytest.ini" };
  }
  const makefile = ["Makefile", "makefile", "GNUmakefile"].map((n) => path.join(ws, n)).find(exists);
  if (makefile) {
    let raw = "";
    try { raw = fs.readFileSync(makefile, "utf8"); } catch {}
    if (/^test\s*:/m.test(raw)) return { cmd: "make test", source: "Makefile" };
    if (/^check\s*:/m.test(raw)) return { cmd: "make check", source: "Makefile" };
  }
  if (exists(path.join(ws, "Cargo.toml"))) return { cmd: "cargo test", source: "Cargo.toml" };
  if (exists(path.join(ws, "go.mod"))) return { cmd: "go test ./...", source: "go.mod" };
  if (exists(path.join(ws, "Package.swift"))) {
    return exists(path.join(ws, "Tests"))
      ? { cmd: "swift test", source: "Package.swift" }
      : { cmd: "swift build", source: "Package.swift" };
  }
  if (exists(path.join(ws, "pom.xml"))) return { cmd: "mvn test", source: "pom.xml" };
  if (exists(path.join(ws, "build.gradle")) || exists(path.join(ws, "build.gradle.kts"))) {
    return exists(path.join(ws, "gradlew"))
      ? { cmd: "./gradlew test", source: "build.gradle" }
      : { cmd: "gradle test", source: "build.gradle" };
  }
  const composer = readJsonIfExists(path.join(ws, "composer.json"));
  if (composer?.scripts?.test) return { cmd: "composer test", source: "composer.json" };
  return { cmd: "", source: "" };
}

/**
 * Full inference chain. Returns { cmd, source } or null when nothing can
 * be inferred (caller must not bind or bother the user then).
 */
export function inferVerifyCommand({ taskText = "", planText = "", folderVerifyCmd = "", workspaceDir = "", savedVerifyCmd = "" } = {}) {
  const inlineTag = extractInlineVerifyTag(taskText) || extractInlineVerifyTag(planText);
  if (inlineTag) return { cmd: inlineTag, source: "PLAN.md" };
  const fromTask = extractVerifyCommandFromText(taskText);
  if (fromTask) return { cmd: fromTask, source: "task" };
  const fromPlan = extractVerifyCommandFromPlan(planText);
  if (fromPlan) return { cmd: fromPlan, source: "PLAN.md" };
  const fromConfig = readCooperationConfigVerify(workspaceDir);
  if (fromConfig) return { cmd: fromConfig, source: ".cooperation.json" };
  const fromSaved = sanitizeVerifyCommand(savedVerifyCmd) || String(savedVerifyCmd || "").trim();
  if (fromSaved) return { cmd: fromSaved, source: "project_saved" };
  const fromFolder = sanitizeVerifyCommand(folderVerifyCmd) || String(folderVerifyCmd || "").trim();
  if (fromFolder) return { cmd: fromFolder, source: "project" };
  if (workspaceDir) {
    const inferred = inferFromWorkspaceManifests(workspaceDir);
    if (inferred.cmd) return inferred;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Auto-chip decision (RepoMap / HANDOFF dedupe)
// ---------------------------------------------------------------------------

/**
 * Decide which auto chips to attach for one prepare call.
 *
 * record: previous per-session record or null:
 *   { workspace, repo_head, handoff_hash, handoff_workspace }
 * Returns { attachRepoMap, attachHandoff, reasons, nextRecord }.
 * nextRecord is what the caller persists after attaching (so a repeat
 * call for the same session/workspace/HEAD/HANDOFF attaches nothing,
 * and removing a chip in the UI is respected — it is not re-added).
 */
export function decideAutoChips({
  settings,
  record = null,
  workspace = "",
  gitHead = "",
  handoffHash = "",
  isNewSession = false,
  workspaceChanged = false,
  sessionHasHistory = false,
  forceHandoff = false,
} = {}) {
  const reasons = {};
  const ws = String(workspace || "");
  const head = String(gitHead || "");
  const prev = record && typeof record === "object" ? record : null;
  const sameWorkspace = Boolean(prev && ws && prev.workspace === ws);
  const workspaceSwitched = Boolean(ws && (workspaceChanged || (prev && prev.workspace && prev.workspace !== ws)));
  // First contact with a session that already has history and no record:
  // establish a baseline silently instead of injecting mid-conversation.
  const baselineOnly = Boolean(!prev && !isNewSession && !workspaceSwitched && sessionHasHistory);

  let attachRepoMap = false;
  if (settings?.auto_enabled === false || !settings?.auto_repo_map) reasons.repo_map = "disabled";
  else if (!ws) reasons.repo_map = "no_workspace";
  else if (baselineOnly) reasons.repo_map = "existing_session_baseline";
  else if (isNewSession || workspaceSwitched || !prev) {
    attachRepoMap = true;
    reasons.repo_map = isNewSession ? "new_session" : workspaceSwitched ? "workspace_switch" : "first_message";
  } else if (sameWorkspace && head && prev.repo_head && prev.repo_head !== head) {
    attachRepoMap = true;
    reasons.repo_map = "head_changed";
  } else {
    reasons.repo_map = "already_attached";
  }

  let attachHandoff = false;
  if (settings?.auto_enabled === false || !settings?.auto_handoff) reasons.handoff = "disabled";
  else if (!ws) reasons.handoff = "no_workspace";
  else if (!handoffHash) reasons.handoff = "no_handoff";
  else if (forceHandoff) {
    // Checkpoint rollback: always re-surface HANDOFF for the fresh context.
    attachHandoff = true;
    reasons.handoff = "checkpoint_rollback";
  }
  else if (baselineOnly) reasons.handoff = "existing_session_baseline";
  else if (isNewSession || workspaceSwitched || !prev) {
    attachHandoff = true;
    reasons.handoff = isNewSession ? "new_session" : workspaceSwitched ? "workspace_switch" : "first_message";
  } else if (prev.handoff_hash !== handoffHash || prev.handoff_workspace !== ws) {
    attachHandoff = true;
    reasons.handoff = "handoff_updated";
  } else {
    reasons.handoff = "already_attached";
  }

  const nextRecord = {
    workspace: ws || prev?.workspace || "",
    // Only consume HEAD/HANDOFF state when actually attaching (or taking
    // a baseline): a disabled toggle must not eat the one-shot attach.
    repo_head: attachRepoMap || baselineOnly ? head : prev?.repo_head || "",
    handoff_hash: attachHandoff || baselineOnly ? handoffHash : prev?.handoff_hash || "",
    handoff_workspace: attachHandoff || baselineOnly ? ws : prev?.handoff_workspace || "",
    updated_at: new Date().toISOString(),
  };
  return { attachRepoMap, attachHandoff, reasons, nextRecord };
}

/** Parse/prune the persisted per-session record map. */
export function parseAutoContextState(raw, { maxSessions = 100 } = {}) {
  let parsed = {};
  try {
    parsed = JSON.parse(String(raw || "{}")) || {};
  } catch {
    parsed = {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) parsed = {};
  const entries = Object.entries(parsed)
    .filter(([, v]) => v && typeof v === "object")
    .sort((a, b) => String(b[1].updated_at || "").localeCompare(String(a[1].updated_at || "")))
    .slice(0, maxSessions);
  return Object.fromEntries(entries);
}

// ---------------------------------------------------------------------------
// Refined rules: short confirmations / chat, RepoMap structure, HANDOFF
// downgrade, verify whitelist, error fingerprint, git snapshot
// ---------------------------------------------------------------------------

const SHORT_CONFIRM_RE = /^(好|好的|可以|行|嗯|嗯嗯|对|是|是的|没问题|继续|接着|ok|okay|yes|yep|sure|go|来吧|开始吧|就这样|同意|确认)[\s!！。.~]*$/i;

export function isShortConfirm(rawText) {
  const text = String(rawText || "").trim();
  return text.length > 0 && text.length < 8 && SHORT_CONFIRM_RE.test(text);
}

/** Chat / small-talk that must never receive auto context injection. */
export function isChatMessage(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return false;
  if (isShortConfirm(text)) return true;
  if (isCodingTask(text)) return false;
  return CHAT_ONLY_PATTERNS.some((re) => re.test(text))
    || /^(你好|hi|hello|hey|谢谢|感谢|再见|拜拜|早上好|晚上好)/i.test(text);
}

/**
 * Whether auto chips may attach for this draft text. Empty text (proactive
 * attach before typing) is eligible; short confirmations and chat are not
 * (client withdraws already-attached auto chips for those drafts).
 */
export function contextEligible(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return true;
  if (isShortConfirm(text)) return false;
  if (isChatMessage(text)) return false;
  return true;
}

/** File paths shown in a rendered RepoMap, for structure comparison. */
export function repoMapStructure(mapText) {
  const files = [];
  let dir = "";
  for (const line of String(mapText || "").split("\n")) {
    if (/^\S.*\/$/.test(line) && !line.startsWith(" ")) {
      dir = line.trim();
      continue;
    }
    const m = line.match(/^\s{2}(\S+?)(?:\s+—|$)/);
    if (m) files.push(dir + m[1]);
  }
  return files;
}

export function structureSimilarity(a = [], b = []) {
  const setA = new Set(a);
  const setB = new Set(b);
  if (!setA.size && !setB.size) return 1;
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter += 1;
  return inter / (setA.size + setB.size - inter);
}

/**
 * RepoMap resend rule: only when the structure changed materially
 * (Jaccard similarity of shown files below 0.85), not on every HEAD move.
 */
export function shouldResendRepoMap(prevFiles, nextFiles) {
  if (!Array.isArray(prevFiles) || !prevFiles.length) return true;
  return structureSimilarity(prevFiles, nextFiles) < 0.85;
}

export function parseHandoffBranch(markdown) {
  const m = String(markdown || "").match(/(?:分支|branch)\s*[:：]\s*`?([\w./-]+)`?/i);
  return m ? m[1].trim() : "";
}

/**
 * HANDOFF downgrade: stale (>72h) or branch-mismatched HANDOFF becomes a
 * lightweight pointer instead of injecting the full summary.
 */
export function handoffDowngrade({ mtimeMs = 0, handoffBranch = "", currentBranch = "", nowMs = Date.now() } = {}) {
  if (handoffBranch && currentBranch && handoffBranch !== currentBranch) {
    return { downgrade: true, reason: "branch_mismatch" };
  }
  if (mtimeMs && nowMs - mtimeMs > 72 * 3600 * 1000) {
    return { downgrade: true, reason: "stale_72h" };
  }
  return { downgrade: false, reason: "" };
}

/** PLAN inline [verify: cmd] — highest-priority declared command. */
export function extractInlineVerifyTag(text) {
  const m = String(text || "").match(/\[verify:\s*([^\]]+)\]/i);
  return m ? sanitizeVerifyCommand(m[1]) : "";
}

/** .cooperation.json project config: { verify_cmd } or { verify: { cmd } }. */
export function readCooperationConfigVerify(ws) {
  if (!ws) return "";
  const cfg = readJsonIfExists(path.join(ws, ".cooperation.json"));
  if (!cfg) return "";
  const raw = cfg.verify_cmd || cfg.verifyCmd || cfg.verify?.cmd || cfg.verify?.command || "";
  return sanitizeVerifyCommand(raw) || String(raw || "").trim();
}

const WHITELIST_VERIFY_RE =
  /^(npm (test|run (test[\w:.-]*|typecheck|lint|check))|pnpm (test|run (test[\w:.-]*|typecheck|lint|check))|yarn (test|typecheck|lint|check)|bun (test|run (test[\w:.-]*|typecheck|lint|check))|pytest\b|python3? -m pytest\b|cargo test\b|go test\b|make (test|check)\b|swift test\b|mvn test\b|(\.\/)?gradlew test\b|gradle test\b|composer test\b|npx (vitest|jest|playwright test)\b|vitest\b|jest\b|tsc --noEmit\b)/;

/** Test-class commands safe to auto-run without first-time confirmation. */
export function isWhitelistedVerifyCommand(cmd) {
  const parts = String(cmd || "").split(/\s*&&\s*/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => WHITELIST_VERIFY_RE.test(p));
}

/**
 * First-time inferred commands from project manifests (scripts a repo
 * could weaponize) need confirmation unless they are whitelist test-class.
 * User-authored sources (task / PLAN / .cooperation.json / saved) do not.
 */
export function verifyNeedsConfirm({ cmd = "", source = "", confirmed = false } = {}) {
  if (!cmd || confirmed) return false;
  if (["task", "PLAN.md", ".cooperation.json", "project", "project_saved"].includes(source)) return false;
  return !isWhitelistedVerifyCommand(cmd);
}

/** Normalized error fingerprint for early circuit-breaking. */
export function errorFingerprint(output) {
  const normalized = String(output || "")
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(:\d{2})?/g, "<ts>")
    .replace(/(?:\/[\w.-]+)+/g, "<path>")
    .replace(/\b\d+(\.\d+)?(ms|s|m)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2000);
  return normalized ? hashText(normalized) : "";
}

/**
 * Change-aware Verify Gate snapshot: hash of git status + staged/unstaged
 * diff. Equal snapshot before send and after generation = no code change.
 * Returns "" for non-git workspaces (gate then always runs).
 */
export async function computeGitSnapshot(ws) {
  if (!ws) return "";
  try {
    const git = resolveGit();
    const opts = { timeout: 8000, maxBuffer: 16 * 1024 * 1024 };
    const [status, diff, staged] = await Promise.all([
      execFileAsync(git, ["-C", ws, "status", "--porcelain"], opts),
      execFileAsync(git, ["-C", ws, "diff", "--", ".", ":(exclude)HANDOFF.md"], opts).catch(() => ({ stdout: "" })),
      execFileAsync(git, ["-C", ws, "diff", "--cached", "--", ".", ":(exclude)HANDOFF.md"], opts).catch(() => ({ stdout: "" })),
    ]);
    const filteredStatus = status.stdout
      .split("\n")
      .filter((line) => {
        const p = line.slice(3).trim().replace(/^"|"$/g, "");
        return p && p !== "HANDOFF.md" && !p.endsWith(" -> HANDOFF.md");
      })
      .join("\n");
    return hashText([filteredStatus, diff.stdout, staged.stdout].join("\n--\n"));
  } catch {
    return "";
  }
}

export const AUTO_HANDOFF_START = "<!-- COOPERATION_AUTO_HANDOFF_START -->";
export const AUTO_HANDOFF_END = "<!-- COOPERATION_AUTO_HANDOFF_END -->";
export const AUTO_HANDOFF_MAX_ENTRIES = 5;

function filterNonHandoffFiles(changedFiles = []) {
  return (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => String(f || "").trim().replace(/^"|"$/g, ""))
    .filter((f) => f && f !== "HANDOFF.md" && !f.endsWith(" -> HANDOFF.md"));
}

// Auto-write handoff progress: maintain a bounded rolling window (default 5 entries)
// inside fenced markers at the bottom of HANDOFF.md. Never overwrites manual content;
// no real code changes -> no write. Returns true when written.
export function buildHandoffSection({ task = "", sessionTitle = "", branch = "", changedFiles = [], verifyResult = "", now = new Date() } = {}) {
  const ts = now.toISOString().replace("T", " ").slice(0, 16);
  const files = filterNonHandoffFiles(changedFiles).slice(0, 30);
  const headerSuffix = [ts, sessionTitle ? String(sessionTitle).trim().slice(0, 48) : "", branch ? `branch:${branch}` : ""]
    .filter(Boolean)
    .join(" · ");
  return [
    `### ${headerSuffix}`,
    `- 任务：${String(task || "(未记录)").replace(/\s+/g, " ").trim().slice(0, 240)}`,
    files.length ? `- 改动文件：${files.join("、")}` : "- 改动文件：(无)",
    verifyResult ? `- 验证：${verifyResult}` : "- 验证：(未记录)",
  ].join("\n");
}

function parseAutoHandoffEntries(blockBody) {
  const normalized = String(blockBody || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  const parts = normalized.split(/(?=^###\s+)/m).map((s) => s.trim()).filter((s) => s.startsWith("### "));
  return parts;
}

function entryDedupeFingerprint(entry) {
  // Strip timestamp line prefix (`### YYYY-MM-DD HH:MM`) so identical consecutive records dedupe cleanly.
  return String(entry || "")
    .replace(/^###\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/, "### <ts>")
    .trim();
}

export async function appendHandoffProgress(workspaceDir, opts = {}) {
  const files = filterNonHandoffFiles(opts.changedFiles);
  if (!workspaceDir || !files.length) return false;
  const maxEntries = Math.max(1, Math.min(20, Number(opts.maxEntries) || AUTO_HANDOFF_MAX_ENTRIES));
  const { default: fsp } = await import("node:fs/promises");
  const { default: path } = await import("node:path");
  const file = path.join(workspaceDir, "HANDOFF.md");
  let existing = "";
  try { existing = await fsp.readFile(file, "utf8"); } catch { existing = "# 交接进度\n"; }

  const newEntry = buildHandoffSection({ ...opts, changedFiles: files });
  const startIdx = existing.indexOf(AUTO_HANDOFF_START);
  const endIdx = startIdx >= 0 ? existing.indexOf(AUTO_HANDOFF_END, startIdx + AUTO_HANDOFF_START.length) : -1;

  let manualBefore = existing;
  let manualAfter = "";
  let prevEntries = [];
  if (startIdx >= 0 && endIdx > startIdx) {
    manualBefore = existing.slice(0, startIdx);
    manualAfter = existing.slice(endIdx + AUTO_HANDOFF_END.length);
    const inner = existing.slice(startIdx + AUTO_HANDOFF_START.length, endIdx);
    prevEntries = parseAutoHandoffEntries(inner);
  }

  // Dedupe consecutive identical record (ignoring timestamp)
  if (prevEntries.length && entryDedupeFingerprint(prevEntries[0]) === entryDedupeFingerprint(newEntry)) {
    return false;
  }

  const nextEntries = [newEntry, ...prevEntries].slice(0, maxEntries);
  const fencedBlock = [
    AUTO_HANDOFF_START,
    `## 自动进度记录（滚动保留最近 ${maxEntries} 条）`,
    "",
    nextEntries.join("\n\n"),
    AUTO_HANDOFF_END,
  ].join("\n");

  const beforeTrimmed = manualBefore.replace(/\s*$/, "");
  const afterTrimmed = manualAfter.replace(/^\s*/, "");
  const finalContent = [
    beforeTrimmed || "# 交接进度",
    "",
    fencedBlock,
    afterTrimmed ? `\n${afterTrimmed}` : "",
  ].join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n");

  await fsp.writeFile(file, finalContent, "utf8");
  return true;
}
