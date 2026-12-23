import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-cooperation-test-"));
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpRoot, "cooperation.db");
process.env.GEMINI_COOPERATION_EXPORT_DIR = path.join(tmpRoot, "exports");
process.env.GEMINI_COOPERATION_SYNC_PATH = path.join(tmpRoot, "sync", "backup.json");
process.env.FLEET_SECRETS_PATH = path.join(tmpRoot, "secrets.env");

const {
  addQueueItem,
  claimNextQueueItem,
  clearQueueItems,
  completeQueueItem,
  deleteConversation,
  deleteFolder,
  deletePrompt,
  exportBundle,
  exportConversationFile,
  extractGeminiConvId,
  getAllSettings,
  importBundle,
  importTakeoutHistory,
  incrementPromptUsage,
  listConversations,
  listFolders,
  listPrompts,
  listQueueItems,
  moveConversationToFolder,
  organizeConversation,
  popNextQueueItem,
  rebuildSearchIndex,
  searchConversationsFullText,
  setSetting,
  syncPull,
  syncPush,
  upsertFolder,
  upsertPrompt,
} = await import("../src/cooperation/db.js");

const { buildConversationUrls, validateConversationId } = await import("../src/cooperation/launcher.js");
const { buildQuotaAdvisor } = await import("../src/cooperation/agy_probe.js");
const { getCooperationToken, handleCooperationRequest } = await import("../src/cooperation/web.js");
const { createMacMcpServer } = await import("../src/server.js");

async function runTests() {
  // 1. URL ID extraction + Prompts CRUD + usage_count
  const sampleWebUrl = ["https:", "", "gemini.google.com", "app", "c_9876543210"].join("/") + "?hl=zh-CN";
  assert.equal(extractGeminiConvId(sampleWebUrl), "c_9876543210");
  assert.equal(extractGeminiConvId("googlegemini://conversation/c_11223344"), "c_11223344");

  const p1 = upsertPrompt({
    title: "架构评审模板",
    content: "请用 {{语言:TypeScript}} 评审以下代码：\n{{代码}}",
    category: "开发",
    tags: ["架构", "评审"],
  });
  assert.ok(p1.id.startsWith("prm_"));
  assert.equal(p1.usage_count, 0);

  const p1Used = incrementPromptUsage(p1.id);
  assert.equal(p1Used.usage_count, 1);

  const foundPrompts = listPrompts({ query: "评审", category: "开发" });
  assert.equal(foundPrompts.length, 1);
  assert.equal(foundPrompts[0].id, p1.id);

  // 2. Nested Folders + Cycle Detection + Conversations organize + Drag/Move + Export + FTS5
  const rootFolder = upsertFolder({ name: "AI 工具研发" });
  const subFolder = upsertFolder({ name: "MCP 协作", parent_id: rootFolder.id });
  assert.equal(subFolder.parent_id, rootFolder.id);
  assert.throws(
    () => upsertFolder({ id: rootFolder.id, name: "AI 工具研发", parent_id: subFolder.id }),
    /Cannot set folder parent/,
  );

  const conv1 = organizeConversation({
    title: "Mac MCP 协作面板架构设计",
    gemini_conv_id: ["https:", "", "gemini.google.com", "app", "c_abc1234567"].join("/"),
    folder_name: "AI 工具研发",
    tags: ["MCP", "SQLite"],
    is_starred: true,
    summary: "本地 SQLite + Web 协作面板落地",
  });
  assert.equal(conv1.gemini_conv_id, "c_abc1234567");
  assert.equal(conv1.folder_name, "AI 工具研发");
  assert.equal(conv1.is_starred, true);
  assert.equal(listFolders().length, 2);

  const movedConv = moveConversationToFolder(conv1.id, subFolder.id);
  assert.equal(movedConv.folder_id, subFolder.id);
  assert.equal(movedConv.folder_name, "MCP 协作");

  const exportedMd = await exportConversationFile({
    id: conv1.id,
    title: conv1.title,
    gemini_conv_id: conv1.gemini_conv_id,
    folder_name: "MCP 协作",
    tags: ["MCP", "导出"],
    content_markdown: "## 结论\n\n已通过本地 SQLite FTS5 与 SSE 同步验证，关键词 UniqueNeedleToken9988。",
    format: "md",
  });
  assert.ok(fs.existsSync(exportedMd.export_path));

  const ftsHits = searchConversationsFullText("UniqueNeedleToken9988");
  assert.equal(ftsHits.length, 1);
  assert.equal(ftsHits[0].id, conv1.id);
  assert.ok(ftsHits[0].match_snippet.includes("UniqueNeedleToken9988"));

  const rebuilt = rebuildSearchIndex();
  assert.ok(rebuilt.indexed >= 1);

  // 3. Prompt Queue / MCP Bidirectional Task Board lifecycle
  const q1 = addQueueItem({ content: "第一步：分析架构瓶颈" });
  const q2 = addQueueItem({ content: "第二步：编写单元测试", updated_by: "Gemini" });
  assert.equal(listQueueItems().length, 2);

  // MCP claim & complete flow
  const claimed = claimNextQueueItem("Gemini");
  assert.equal(claimed.id, q1.id);
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.updated_by, "Gemini");

  const completed = completeQueueItem(q1.id, {
    status: "done",
    result_summary: "已完成瓶颈分析，定位到 2 处锁竞争",
    updated_by: "Gemini",
  });
  assert.equal(completed.status, "done");
  assert.ok(completed.result_summary.includes("锁竞争"));

  const clearedSent = clearQueueItems("sent");
  assert.equal(clearedSent.cleared, 1);
  assert.equal(listQueueItems().length, 1);
  assert.equal(listQueueItems()[0].id, q2.id);

  // 4. Settings (custom export dir) & Google Takeout import
  const customOutDir = path.join(tmpRoot, "obsidian-gemini");
  setSetting("export_dir", customOutDir);
  assert.equal(getAllSettings().export_dir, customOutDir);

  const takeoutSample = JSON.stringify([
    {
      title: "Prompted 帮我设计高并发限流器",
      time: "2026-12-05T10:00:00Z",
      safeHtmlItem: [{ html: "<p>建议使用令牌桶算法与 Redis Lua 脚本。</p>" }],
    },
  ]);
  const takeoutRes = await importTakeoutHistory({
    content: takeoutSample,
    filename: "MyActivity.json",
    folder_name: "Takeout 测试",
    export_files: true,
  });
  assert.equal(takeoutRes.imported, 1);
  const takeoutHits = searchConversationsFullText("令牌桶算法");
  assert.ok(takeoutHits.length >= 1);

  // 5. Bundle export/import & Sync Push/Pull
  const bundle = exportBundle();
  assert.equal(bundle.version, 1);
  const pushRes = await syncPush();
  assert.equal(pushRes.ok, true);
  assert.ok(fs.existsSync(pushRes.path));
  const pullRes = await syncPull();
  assert.equal(pullRes.ok, true);

  // 6. Launcher validation & injection defense
  assert.equal(validateConversationId("c_abc1234567"), "c_abc1234567");
  assert.throws(() => validateConversationId("bad; rm -rf /"), /Invalid gemini_conv_id/);
  assert.throws(() => validateConversationId("../etc/passwd"), /Invalid gemini_conv_id/);
  const urls = buildConversationUrls("c_abc1234567");
  assert.equal(urls.nativeUrl, "googlegemini://conversation/c_abc1234567");
  assert.equal(urls.webUrl, ["https:", "", "gemini.google.com", "app", "c_abc1234567"].join("/"));
  assert.ok(urls.shortcutUrl.startsWith("shortcuts://run-shortcut?"));

  // 6b. Pure-JS Antigravity quota advisor rules (zero external CLI dependency)
  assert.deepEqual(buildQuotaAdvisor([]), []);
  const advProtectClaude = buildQuotaAdvisor([
    {
      pool: "agy_gemini_weekly",
      pct: 62.5,
      pct_5h: 100,
      pct_weekly: 62.5,
      meta: { window_5h: { remaining_pct: 100, reset_text: "5h 后重置", idle_unstarted: false }, window_weekly: { remaining_pct: 62.5 } },
    },
    {
      pool: "agy_claude_5h",
      pct: 0,
      pct_5h: 100,
      pct_weekly: 0,
      meta: { window_5h: { remaining_pct: 100, reset_text: "待唤醒（首请求启动 5h 计时）", idle_unstarted: true }, window_weekly: { remaining_pct: 0 } },
    },
  ]);
  assert.equal(advProtectClaude.length, 1, "depleted Claude weekly pool should not emit a wakeup tip");
  assert.equal(advProtectClaude[0].severity, "critical");
  assert.equal(advProtectClaude[0].pool, "Claude 5.5 周池保卫");
  assert.ok(advProtectClaude[0].title.includes("0.0%"));

  const advProtectGemini = buildQuotaAdvisor([
    {
      pool: "agy_gemini_weekly",
      pct: 18,
      pct_5h: 80,
      pct_weekly: 18,
      meta: { window_5h: { remaining_pct: 80 }, window_weekly: { remaining_pct: 18 } },
    },
    {
      pool: "agy_claude_5h",
      pct: 70,
      pct_5h: 90,
      pct_weekly: 70,
      meta: { window_5h: { remaining_pct: 90 }, window_weekly: { remaining_pct: 70 } },
    },
  ]);
  assert.equal(advProtectGemini[0].severity, "warn");
  assert.equal(advProtectGemini[0].pool, "Gemini 4 周池保卫");

  const advBothLow = buildQuotaAdvisor([
    { pool: "agy_gemini_weekly", pct: 12, pct_5h: 12, pct_weekly: 20, meta: {} },
    { pool: "agy_claude_5h", pct: 8, pct_5h: 8, pct_weekly: 15, meta: {} },
  ]);
  assert.equal(advBothLow[0].severity, "critical");
  assert.equal(advBothLow[0].pool, "Antigravity 双池警戒");

  const advHarvest5h = buildQuotaAdvisor([
    { pool: "agy_gemini_weekly", pct: 30, pct_5h: 60, pct_weekly: 30, meta: {} },
    { pool: "agy_claude_5h", pct: 65, pct_5h: 100, pct_weekly: 65, meta: { window_5h: { remaining_pct: 100, reset_text: "待唤醒（首请求启动 5h 计时）", idle_unstarted: true }, window_weekly: { remaining_pct: 65 } } },
  ]);
  assert.equal(advHarvest5h[0].severity, "warn");
  assert.equal(advHarvest5h[0].pool, "Claude 5.5 5h 滚动池");
  assert.equal(advHarvest5h.length, 1, "AGY Claude pool should not emit a one-click wakeup tip");

  const advGeminiIdle = buildQuotaAdvisor([
    { pool: "agy_gemini_weekly", pct: 70, pct_5h: 100, pct_weekly: 70, meta: { window_5h: { remaining_pct: 100, reset_text: "待唤醒（首请求启动 5h 计时）", idle_unstarted: true }, window_weekly: { remaining_pct: 70 } } },
    { pool: "agy_claude_5h", pct: 75, pct_5h: 95, pct_weekly: 75, meta: {} },
  ]);
  assert.equal(advGeminiIdle.some((a) => a.pool === "5h 滚动池待唤醒" && a.title.includes("Gemini 4")), true);

  const advBalanced = buildQuotaAdvisor([
    { pool: "agy_gemini_weekly", pct: 80, pct_5h: 100, pct_weekly: 80, meta: {} },
    { pool: "agy_claude_5h", pct: 75, pct_5h: 95, pct_weekly: 75, meta: {} },
  ]);
  assert.equal(advBalanced.length, 1);
  assert.equal(advBalanced[0].severity, "info");
  assert.equal(advBalanced[0].pool, "Antigravity 双池充沛");

  // 7. MCP Server dynamic registration check
  const mcpServer = createMacMcpServer();
  assert.ok(mcpServer);

  // 8. Cooperation Local HTTP Server + Security Guard + New Endpoints
  const server = http.createServer(async (req, res) => {
    const hostHeader = req.headers.host || "localhost";
    const url = new URL(req.url || "/", `http://${hostHeader}`);
    const handled = await handleCooperationRequest(req, res, url.pathname, url);
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = ["http:", "", `localhost:${port}`].join("/");
  const token = getCooperationToken();

  try {
    const htmlRes = await fetch(`${baseUrl}/cooperation`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(token));
    assert.ok(html.includes("Gemini 协作"));
    assert.ok(html.includes("view-queue"));
    assert.ok(html.includes("btnReadClipboard"));
    assert.ok(html.includes("convFtsToggle"));
    assert.ok(html.includes("importTakeoutFile"));
    assert.ok(html.includes("btnToggleCompact"));
    assert.ok(html.includes("btnToggleTheme"));
    assert.ok(html.includes("btnVarPushQueue"));
    assert.ok(html.includes("btnAddQueueSingle"));
    assert.ok(!html.includes("btnEnqueueOnly"));
    assert.ok(!html.includes("queueTargetSession"));
    assert.ok(!html.includes('data-q-send="'), "Legacy manual data-q-send button should stay removed");
    assert.ok(!html.includes("⌘↵"), "Queue send shortcut should use plain Enter instead of Cmd+Enter");
    assert.ok(html.includes("发送到 Gemini · ↵"), "Queue send button should advertise plain Enter");
    assert.ok(html.includes('data-q-edit="'), "Unsent queued items should expose direct inline edit action");
    assert.ok(html.includes('data-q-del="'), "Unsent queued items should expose direct delete action");
    assert.ok(html.includes("queueImagePreviewBar"));
    assert.ok(html.includes("queueTargetSelect"));
    assert.ok(html.includes('id="btnQueueNewChat"'), "Queue target bar should expose one-click new chat button");
    assert.ok(!html.includes('id="dispatchModeStatus"'), "Redundant idle status badge should be removed from Queue target bar");
    assert.ok(!html.includes("+ 新建独立 Gemini 会话"), "Bottom new-chat option should be removed from Queue target select");
    assert.ok(html.includes("unifiedComposerBox"));
    assert.ok(html.includes("btnAddQueueImages"));
    assert.ok(html.includes("btnSyncGeminiConvs"));
    assert.ok(html.includes("axWarningBanner"));
    assert.ok(!html.includes("verifyGateDetails"), "Verify Gate should be removed from Queue UI");
    assert.ok(!html.includes("btnGateBadge"), "Verify Gate badge should not be shown to users");
    assert.ok(!html.includes("queueVerifyCmd"), "Verify Gate command input should not be shown in Queue UI");
    assert.ok(!html.includes("data-q-edit-verify"), "Verify Gate input should not be shown in queue item inline editor");
    assert.ok(!html.includes("ffVerifyCmd"), "Verify Gate input should not be shown in folder dialog");
    assert.ok(!html.includes("btnChipRepoMap"), "Manual RepoMap button should not clutter Queue composer");
    assert.ok(!html.includes("btnChipHandoff2"), "Manual HANDOFF button should not clutter Queue composer");
    assert.ok(!html.includes("btnChipDiff"), "Manual context quick-bar buttons should be removed from Queue UI");
    assert.ok(!html.includes("btnWsInitGit"), "Init Git button should not clutter top workspace bar");
    assert.ok(html.includes('<button class="tab-btn active" data-tab="quota"'), "Quota tab should be the default active launch tab");
    assert.ok(html.includes('<section id="view-quota" class="view active">'), "Quota view should be active by default");
    assert.ok(html.includes("quotaDashboardRoot"));
    assert.ok(html.includes('<button class="tab-btn" data-tab="preview"'), "Preview tab should be retained in top navigation");
    assert.ok(!html.includes("data-preview-conv"), "Conversation rows should not show redundant preview buttons");
    assert.ok(html.includes("btnCleanMd"));
    assert.ok(html.includes("btnCopyWordMath"));
    assert.ok(html.includes("btnDeepResearch"));
    assert.ok(html.includes("btnExportBundle"));
    assert.ok(html.includes("deepResearchPanel"));
    assert.ok(!html.includes('id="quotaPill"'), "Header should not show redundant quota pill when Quota tab is the default landing panel");
    assert.ok(html.includes('id="view-quota" class="view active"'), "Quota tab should be the default landing panel");
    assert.ok(html.includes("previewOutline"));
    assert.ok(html.includes("__injectQuoteToQueue"));
    assert.ok(!html.includes("btnPickImage"));
    assert.ok(!html.includes("cdn.jsdelivr.net"), "Must serve local vendor assets without external CDN");

    // Verify all inline <script> blocks are valid JavaScript (catches unescaped template literals)
    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(inlineScripts.length >= 2, "Expected inline cooperation scripts");
    for (let i = 0; i < inlineScripts.length; i += 1) {
      assert.doesNotThrow(() => new Function(inlineScripts[i][1]), `Inline script #${i} must be valid JS`);
    }

    // Local offline vendor static routes + path traversal guard
    for (const asset of [
      "/cooperation/vendor/marked.min.js",
      "/cooperation/vendor/katex.min.css",
      "/cooperation/vendor/fonts/KaTeX_Main-Regular.woff2",
    ]) {
      const aRes = await fetch(`${baseUrl}${asset}`);
      assert.equal(aRes.status, 200, `Expected 200 for ${asset}`);
    }
    const travRes = await fetch(`${baseUrl}/cooperation/vendor/%2e%2e/db.js`);
    assert.equal(travRes.status, 404);

    // Prompt pin toggle endpoint
    const pinRes = await fetch(`${baseUrl}/api/cooperation/prompts/${encodeURIComponent(p1.id)}/pin`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        "X-Cooperation-Token": token,
      },
      body: JSON.stringify({ is_pinned: true }),
    });
    assert.equal(pinRes.status, 200);
    const pinData = await pinRes.json();
    assert.equal(pinData.prompt.is_pinned, true);

    const searchRes = await fetch(`${baseUrl}/api/cooperation/search?q=UniqueNeedleToken9988`);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assert.equal(searchData.count, 1);

    const queueRes = await fetch(`${baseUrl}/api/cooperation/queue`);
    assert.equal(queueRes.status, 200);
    const queueData = await queueRes.json();
    assert.equal(queueData.items.length, 1);

    // Queue session binding + in-place edit preserving exact relative order
    const authHeaders = {
      "Content-Type": "application/json",
      Origin: baseUrl,
      "X-Cooperation-Token": token,
    };
    const qA1 = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "A-step-1", session_key: "sess_alpha", session_title: "会话 A" }),
    }).then((r) => r.json());
    const qA2 = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "A-step-2", session_key: "sess_alpha", session_title: "会话 A" }),
    }).then((r) => r.json());
    const qA3 = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "A-step-3", session_key: "sess_alpha", session_title: "会话 A" }),
    }).then((r) => r.json());

    const editRes = await fetch(`${baseUrl}/api/cooperation/queue/${encodeURIComponent(qA2.item.id)}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ content: "A-step-2-edited", sort_order: null }),
    });
    assert.equal(editRes.status, 200);
    const editData = await editRes.json();
    assert.equal(editData.item.content, "A-step-2-edited");
    assert.equal(editData.item.sort_order, qA2.item.sort_order, "sort_order must remain unchanged on edit");
    assert.equal(editData.item.session_key, "sess_alpha", "session_key must remain bound to original session");

    const afterEditQueue = await fetch(`${baseUrl}/api/cooperation/queue`).then((r) => r.json());
    const alphaItems = afterEditQueue.items.filter((x) => x.session_key === "sess_alpha");
    assert.deepEqual(
      alphaItems.map((x) => x.id),
      [qA1.item.id, qA2.item.id, qA3.item.id],
      "Relative order in session queue must stay unchanged after editing middle item",
    );
    assert.equal(alphaItems[1].content, "A-step-2-edited");

    // Reorder queue item up (move 3rd item up to 2nd position)
    const reorderRes = await fetch(`${baseUrl}/api/cooperation/queue/${encodeURIComponent(qA3.item.id)}/reorder`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ direction: "up" }),
    });
    assert.equal(reorderRes.status, 200);
    const reorderData = await reorderRes.json();
    assert.equal(reorderData.moved, true);
    const afterReorder = await fetch(`${baseUrl}/api/cooperation/queue`).then((r) => r.json());
    const alphaAfterReorder = afterReorder.items.filter((x) => x.session_key === "sess_alpha");
    assert.deepEqual(
      alphaAfterReorder.map((x) => x.id),
      [qA1.item.id, qA3.item.id, qA2.item.id],
      "Reordering 3rd item up should swap it with 2nd item",
    );

    // Queue item with persisted image attachment + image GET + skip_paste image_base64
    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const qImg = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        content: "请看这张截图",
        session_key: "sess_alpha",
        session_title: "会话 A",
        image_base64: tinyPngB64,
        image_name: "shot.png",
      }),
    }).then((r) => r.json());
    assert.equal(qImg.ok, true);
    assert.equal(qImg.item.has_image, true);
    const imgGetRes = await fetch(`${baseUrl}/api/cooperation/queue/${encodeURIComponent(qImg.item.id)}/image`);
    assert.equal(imgGetRes.status, 200);
    assert.equal(imgGetRes.headers.get("content-type"), "image/png");

    const prepSendRes = await fetch(`${baseUrl}/api/cooperation/queue/send-to-gemini`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: qImg.item.id, skip_paste: true }),
    });
    assert.equal(prepSendRes.status, 200);
    const prepSendData = await prepSendRes.json();
    assert.equal(prepSendData.text, "请看这张截图");
    assert.equal(prepSendData.image_base64, tinyPngB64);
    assert.deepEqual(prepSendData.images_base64, [tinyPngB64]);

    // Multi-image queue persistence, per-index serving, skip_paste array, and cleanup on delete
    const qMulti = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        content: "请对比这两张截图",
        session_key: "sess_multi",
        session_title: "多图测试会话",
        gemini_conv_id: "c_multi00112233",
        images: [
          { base64: tinyPngB64, name: "first.png" },
          { base64: tinyPngB64, name: "second.png" },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(qMulti.ok, true);
    assert.equal(qMulti.item.image_count, 2);
    assert.equal(qMulti.item.images.length, 2);
    assert.equal(qMulti.item.gemini_conv_id, "c_multi00112233");
    for (const idx of [0, 1]) {
      const mImgRes = await fetch(`${baseUrl}/api/cooperation/queue/${encodeURIComponent(qMulti.item.id)}/images/${idx}`);
      assert.equal(mImgRes.status, 200);
      const buf = Buffer.from(await mImgRes.arrayBuffer());
      assert.equal(buf.toString("base64"), tinyPngB64);
    }
    const prepMultiRes = await fetch(`${baseUrl}/api/cooperation/queue/send-to-gemini`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: qMulti.item.id, skip_paste: true }),
    }).then((r) => r.json());
    assert.equal(prepMultiRes.images_base64.length, 2);
    // Inline edit: remove 1st image, keep 2nd, and append a newly pasted 3rd image
    const patchImgRes = await fetch(`${baseUrl}/api/cooperation/queue/${encodeURIComponent(qMulti.item.id)}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        content: "已补充新截图",
        keep_image_indices: [1],
        images: [{ base64: tinyPngB64, name: "pasted.png" }],
      }),
    }).then((r) => r.json());
    assert.equal(patchImgRes.ok, true);
    assert.equal(patchImgRes.item.content, "已补充新截图");
    assert.equal(patchImgRes.item.image_count, 2);
    assert.equal(patchImgRes.item.images[0].name, "second.png");
    assert.equal(patchImgRes.item.images[1].name, "pasted.png");
    const delMultiRes = await fetch(`${baseUrl}/api/cooperation/queue/${encodeURIComponent(qMulti.item.id)}`, {
      method: "DELETE",
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(delMultiRes.deleted, true);

    // Local Gemini ChatInfo2.store metadata + auto-track with sidebar_titles deduplication
    const localSessRes = await fetch(`${baseUrl}/api/cooperation/gemini-local-sessions`);
    assert.equal(localSessRes.status, 200);
    const localSessData = await localSessRes.json();
    assert.equal(localSessData.ok, true);
    assert.ok(Array.isArray(localSessData.sessions));

    const autoTrack1 = await fetch(`${baseUrl}/api/cooperation/conversations/auto-track`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "实时调试会话 A",
        session_key: "sess_live_a",
        sidebar_titles: ["侧栏历史会话 1", "侧栏历史会话 2"],
      }),
    }).then((r) => r.json());
    assert.equal(autoTrack1.ok, true);
    assert.equal(autoTrack1.created_count, 3);

    const autoTrack2 = await fetch(`${baseUrl}/api/cooperation/conversations/auto-track`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "实时调试会话 A",
        session_key: "sess_live_a",
        sidebar_titles: ["侧栏历史会话 1", "侧栏历史会话 2"],
      }),
    }).then((r) => r.json());
    assert.equal(autoTrack2.ok, true);
    assert.equal(autoTrack2.created_count, 0);

    // Quota status endpoint returns 200 JSON with Antigravity pools, Gemini App stats, and all Pro entitlements
    const quotaRes = await fetch(`${baseUrl}/api/cooperation/quota`);
    assert.equal(quotaRes.status, 200);
    const quotaData = await quotaRes.json();
    assert.equal(quotaData.ok, true);
    assert.ok(Array.isArray(quotaData.pools));
    assert.ok(quotaData.gemini_app && typeof quotaData.gemini_app.turns_today === "number");
    assert.ok(Array.isArray(quotaData.entitlements) && quotaData.entitlements.length >= 7);
    assert.ok(Array.isArray(quotaData.exclusive_entitlements) && quotaData.exclusive_entitlements.length === 3);

    // Tier override switches concrete caps dynamically (Pro -> Ultra -> auto)
    const ultraRes = await fetch(`${baseUrl}/api/cooperation/quota/track`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ tier_override: "ultra" }),
    }).then((r) => r.json());
    assert.equal(ultraRes.quota.account.is_ultra, true);
    assert.equal(ultraRes.quota.entitlements.find((e) => e.key === "flow_credits").cap, 25000);
    assert.equal(ultraRes.quota.exclusive_entitlements.every((e) => e.included), true);
    await fetch(`${baseUrl}/api/cooperation/quota/track`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ tier_override: "auto" }),
    });

    // Manual Pro entitlement usage tracking persists and updates quota snapshot
    const trackRes = await fetch(`${baseUrl}/api/cooperation/quota/track`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ key: "flow_credits", used: 250, period: "month" }),
    });
    assert.equal(trackRes.status, 200);
    const trackData = await trackRes.json();
    assert.equal(trackData.ok, true);
    const trackedFlow = trackData.quota.pro_entitlements.find((e) => e.key === "flow_credits");
    assert.equal(trackedFlow.used, 250);

    // Official Gemini.app dual-window quota sync persists current/weekly used% and reset strings
    const gemSyncRes = await fetch(`${baseUrl}/api/cooperation/quota/gemini-app`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        current_used_pct: 12,
        current_reset: "21:58",
        weekly_used_pct: 5,
        weekly_reset: "12月 16 18:58",
      }),
    });
    assert.equal(gemSyncRes.status, 200);
    const gemSyncData = await gemSyncRes.json();
    assert.equal(gemSyncData.ok, true);
    assert.equal(gemSyncData.quota.gemini_app.official_synced, true);
    assert.equal(gemSyncData.quota.gemini_app.current_used_pct, 12);
    assert.equal(gemSyncData.quota.gemini_app.current_remaining_pct, 88);
    assert.equal(gemSyncData.quota.gemini_app.current_reset, "21:58");
    assert.equal(gemSyncData.quota.gemini_app.weekly_used_pct, 5);
    assert.equal(gemSyncData.quota.gemini_app.weekly_remaining_pct, 95);
    assert.equal(gemSyncData.quota.gemini_app.weekly_reset, "12月 16 18:58");

    // Multi-account add, switch, isolated Gemini.app/manual tracking, comparison summary, and delete
    const primaryId = gemSyncData.quota.account.id;
    const addAltRes = await fetch(`${baseUrl}/api/cooperation/quota/accounts`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        email: "alt-ultra@example.com",
        label: "Ultra 副号",
        tier_override: "ultra",
        switch_to: true,
      }),
    });
    assert.equal(addAltRes.status, 200);
    const addAltData = await addAltRes.json();
    assert.equal(addAltData.ok, true);
    assert.equal(addAltData.quota.account.id, "alt-ultra@example.com");
    assert.equal(addAltData.quota.account.is_ultra, true);
    assert.equal(addAltData.quota.account.is_live, false);
    assert.equal(addAltData.quota.gemini_app.official_synced, false, "Alt account must not inherit primary account's Gemini.app sync");
    assert.ok(Array.isArray(addAltData.quota.accounts_summary) && addAltData.quota.accounts_summary.length >= 2);

    // Sync alt account's own Gemini.app usage independently
    const altGemRes = await fetch(`${baseUrl}/api/cooperation/quota/gemini-app`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        account_id: "alt-ultra@example.com",
        current_used_pct: 2,
        current_reset: "23:00",
        weekly_used_pct: 1,
        weekly_reset: "12月 19 10:00",
      }),
    }).then((r) => r.json());
    assert.equal(altGemRes.quota.gemini_app.current_used_pct, 2);

    // Switch back to primary account and verify its original 12% / 5% data remained untouched
    const swBackRes = await fetch(`${baseUrl}/api/cooperation/quota/accounts/switch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ account_id: primaryId }),
    }).then((r) => r.json());
    assert.equal(swBackRes.quota.account.id, primaryId);
    assert.equal(swBackRes.quota.gemini_app.current_used_pct, 12);
    assert.equal(swBackRes.quota.gemini_app.weekly_used_pct, 5);

    // Delete alt account cleanly
    const delAltRes = await fetch(`${baseUrl}/api/cooperation/quota/accounts/${encodeURIComponent("alt-ultra@example.com")}`, {
      method: "DELETE",
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(delAltRes.deleted, true);
    assert.equal(delAltRes.quota.accounts_summary.some((a) => a.id === "alt-ultra@example.com"), false);

    // Quota config endpoint persists DeepSeek API key, queries /user/balance for real money balance, and never leaks raw key
    const mockDsServer = http.createServer((req, res) => {
      if (req.url === "/user/balance" && req.headers.authorization === "Bearer sk-test-secret-do-not-leak") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              { currency: "CNY", total_balance: "50.00", topped_up_balance: "40.00", granted_balance: "10.00" },
            ],
          }),
        );
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise((resolve) => mockDsServer.listen(0, "127.0.0.1", resolve));
    const mockDsPort = mockDsServer.address().port;
    try {
      const cfgRes = await fetch(`${baseUrl}/api/cooperation/quota/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          deepseek_api_key: "sk-test-secret-do-not-leak",
          deepseek_base_url: `http://127.0.0.1:${mockDsPort}`,
          paid_api_monthly_usd: 40,
          paid_api_external_used_usd: 5.5,
          low_quota_notify_enabled: true,
          low_quota_threshold_pct: 25,
        }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgData = await cfgRes.json();
      assert.equal(cfgData.ok, true);
      assert.equal(cfgData.config.deepseek_key_configured, true);
      assert.equal(cfgData.config.paid_api_monthly_usd, 40);
      assert.equal(cfgData.config.paid_api_external_used_usd, 5.5);
      assert.equal(cfgData.config.notify.threshold_pct, 25);
      assert.equal(JSON.stringify(cfgData).includes("sk-test-secret-do-not-leak"), false, "Raw API key must never be leaked in response");
      assert.equal(cfgData.quota.deepseek.has_balance, true);
      assert.equal(cfgData.quota.deepseek.total_display, "¥50.00");
      assert.equal(cfgData.quota.deepseek.topped_up_display, "¥40.00");
      assert.equal(cfgData.quota.deepseek.granted_display, "¥10.00");
      assert.ok(cfgData.quota.gcp_credits && cfgData.quota.gcp_credits.budget_usd === 40);
    } finally {
      await new Promise((resolve) => mockDsServer.close(resolve));
    }

    // Deep Research export-bundle endpoint archives markdown, sources, Mermaid SVG, and data-URI images
    const bundleRes = await fetch(`${baseUrl}/api/cooperation/preview/export-bundle`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "Deep Research 测试报告",
        markdown: `# 研究结论\n\n![示例图](data:image/png;base64,${tinyPngB64})\n\n参考 [Example](https://example.com/doc)`,
        sources: [{ label: "Example", url: "https://example.com/doc", host: "example.com" }],
        thoughts: [{ title: "思考过程", body: "第一步分析需求" }],
        mermaid_svgs: ["<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"10\" height=\"10\"/></svg>"],
      }),
    });
    assert.equal(bundleRes.status, 200);
    const bundleData = await bundleRes.json();
    assert.equal(bundleData.ok, true);
    assert.equal(bundleData.asset_count, 2);
    assert.ok(fs.existsSync(bundleData.index_md_path));
    assert.ok(fs.existsSync(bundleData.meta_path));
    const archivedMd = fs.readFileSync(bundleData.index_md_path, "utf8");
    assert.ok(archivedMd.includes("./assets/image-1.png"));
    assert.ok(archivedMd.includes("## 参考来源"));

    const noTokenRes = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "unauthorized" }),
    });
    assert.equal(noTokenRes.status, 403);

    const badOriginRes = await fetch(`${baseUrl}/api/cooperation/queue`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ["https:", "", "evil.example.com"].join("/"),
        "X-Cooperation-Token": token,
      },
      body: JSON.stringify({ content: "csrf" }),
    });
    assert.equal(badOriginRes.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  assert.equal(deletePrompt(p1.id).deleted, true);
  assert.equal(deleteConversation(conv1.id).deleted, true);
  assert.equal(deleteFolder("AI 工具研发").deleted, true);
  assert.equal(deleteFolder("Takeout 测试").deleted, true);

  try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { if (!["EBUSY","EPERM"].includes(e.code)) throw e; console.log("cleanup deferred (locked temp files):", e.code); }
  console.log("cooperation.test.js PASSED");
}

runTests().catch((err) => {
  console.error("cooperation.test.js FAILED:", err);
  process.exit(1);
});
