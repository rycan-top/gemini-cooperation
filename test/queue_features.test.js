import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-queue-features-test-"));
process.env.GEMINI_COOPERATION_DB_PATH = path.join(tmpRoot, "cooperation.db");
process.env.GEMINI_COOPERATION_EXPORT_DIR = path.join(tmpRoot, "exports");
process.env.GEMINI_COOPERATION_SYNC_PATH = path.join(tmpRoot, "sync", "backup.json");

const {
  addQueueItem,
  cleanupQueueItemAttachments,
  composeQueueItemSendText,
  deleteQueueItem,
  getQueueItemById,
  listQueueItems,
  claimQueueItemForDispatch,
  settleQueueItemClaim,
  updateQueueItem,
} = await import("../src/cooperation/db.js");
const {
  isSupportedQueueFileName,
  normalizeQueueFileAttachments,
  MAX_QUEUE_FILE_BYTES,
} = await import("../src/cooperation/queue_attachments.js");
const { getCooperationToken, handleCooperationRequest } = await import("../src/cooperation/web.js");

// --- Attachment type policy ---
assert.equal(isSupportedQueueFileName("notes.md"), true);
assert.equal(isSupportedQueueFileName("data.csv"), true);
assert.equal(isSupportedQueueFileName("main.swift"), true);
assert.equal(isSupportedQueueFileName("Dockerfile"), true);
assert.equal(isSupportedQueueFileName("report.pdf"), false);
assert.equal(isSupportedQueueFileName("deck.pptx"), false);
assert.equal(isSupportedQueueFileName("archive.zip"), false);
assert.throws(
  () => normalizeQueueFileAttachments([{ name: "report.pdf", text: "%PDF-1.4" }]),
  /暂不支持附件/,
);
assert.throws(
  () => normalizeQueueFileAttachments([{ name: "big.txt", text: "x".repeat(MAX_QUEUE_FILE_BYTES + 1) }]),
  /超过 512 KB 上限/,
);
assert.throws(
  () => normalizeQueueFileAttachments([{ name: "bin.txt", base64: Buffer.from([0x41, 0x00, 0x42]).toString("base64") }]),
  /二进制/,
);
assert.throws(
  () => normalizeQueueFileAttachments(Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, text: "hi" }))),
  /最多附带 5 个/,
);

// --- Queue item with file attachment: stored, composed, cleaned after send ---
const withFile = addQueueItem({
  content: "请分析附件",
  session_key: "sess_b",
  session_title: "会话 B",
  attachments: [{ name: "notes.md", text: "# 标题\n正文 ``` 内含代码围栏\n" }],
});
assert.equal(withFile.attachment_count, 1);
assert.equal(withFile.attachments[0].name, "notes.md");
assert.equal(withFile.attachments[0].cleaned, false);
const sendText = composeQueueItemSendText(withFile);
assert.ok(sendText.startsWith("请分析附件"));
assert.ok(sendText.includes("### File: `notes.md`"));
assert.ok(sendText.includes("正文 ``` 内含代码围栏"));
assert.ok(sendText.includes("````md"), "fence must widen when content contains ```");

const cleaned = cleanupQueueItemAttachments(withFile.id);
assert.equal(cleaned.cleaned, 1);
const afterClean = getQueueItemById(withFile.id);
assert.equal(afterClean.attachments[0].cleaned, true);
assert.equal(afterClean.attachments[0].name, "notes.md", "metadata survives cleanup");
assert.equal(composeQueueItemSendText(afterClean), "请分析附件");

// Attachment-only item (no text) is allowed
const onlyFile = addQueueItem({ content: "", attachments: [{ name: "a.txt", text: "hello" }] });
assert.equal(onlyFile.attachment_count, 1);
assert.ok(composeQueueItemSendText(onlyFile).includes("hello"));

// Edit: remove existing attachment, add a new one
const edited = updateQueueItem(onlyFile.id, {
  content: "改后",
  keep_attachment_indices: [],
  attachments: [{ name: "b.json", text: "{\"k\":1}" }],
});
assert.equal(edited.attachment_count, 1);
assert.equal(edited.attachments[0].name, "b.json");
assert.ok(composeQueueItemSendText(edited).includes("{\"k\":1}"));

// Unsupported attachment via addQueueItem throws and creates nothing
const beforeCount = listQueueItems().length;
assert.throws(
  () => addQueueItem({ content: "x", attachments: [{ name: "a.pdf", text: "pdf" }] }),
  /暂不支持附件/,
);
assert.equal(listQueueItems().length, beforeCount);

// Delete removes stored attachment files
const filesDir = path.join(tmpRoot, "queue-files");
assert.ok(fs.readdirSync(filesDir).some((f) => f.startsWith(edited.id)));
deleteQueueItem(edited.id);
assert.ok(!fs.readdirSync(filesDir).some((f) => f.startsWith(edited.id)));

// --- HTTP surface: sub-tabs, attachment composer, cross-session dispatch ---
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
const authHeaders = {
  "Content-Type": "application/json",
  Origin: baseUrl,
  "X-Cooperation-Token": token,
};

try {
  const html = await fetch(`${baseUrl}/cooperation`).then((r) => r.text());
  // #6 sub-tabs + collapse persistence
  assert.ok(html.includes('id="queueTabPending"'), "queue pending sub-tab exists");
  assert.ok(html.includes('id="queueTabDone"'), "queue done sub-tab exists");
  assert.ok(html.includes("待发送") && html.includes("已完成"));
  assert.ok(html.includes("cooperation_queue_subtab_v1"), "sub-tab choice persists");
  assert.ok(html.includes("cooperation_queue_collapsed_v1"), "collapse state persists");
  assert.ok(html.includes("data-q-group-toggle"), "session groups are collapsible");
  // #7 attachment composer
  assert.ok(html.includes("+ 附件"), "composer offers file attachments, not only images");
  assert.ok(html.includes("appendQueueFileAttachment"));
  assert.ok(html.includes("暂不支持"), "unsupported types get a clear message");
  // #5 cross-session auto-dispatch decoupled from viewed session
  assert.ok(html.includes("isCrossSession"), "cross-session dispatch exists");
  assert.ok(html.includes("restoreViewedSession"), "switches back to viewed session after cross send");
  assert.ok(html.includes("awaiting_approval: Boolean(s?.awaiting_approval)"), "approval state is preserved from native probe");
  assert.ok(!html.includes("Auto-drain only dispatches when the item's bound session is CURRENTLY OPEN"),
    "old open-window-only gate is gone");

  // Enqueue with attachment over HTTP, then skip_paste prep inlines the file
  const createRes = await fetch(`${baseUrl}/api/cooperation/queue`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      content: "看附件",
      session_key: "sess_b",
      session_title: "会话 B",
      attachments: [{ name: "data.csv", text: "a,b\n1,2\n" }],
    }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()).item;
  assert.equal(created.attachment_count, 1);

  const prepRes = await fetch(`${baseUrl}/api/cooperation/queue/send-to-gemini`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ id: created.id, skip_paste: true, auto_send: true }),
  });
  assert.equal(prepRes.status, 200);
  const prep = await prepRes.json();
  assert.ok(prep.text.includes("### File: `data.csv`"), "send prep inlines attachment content");
  assert.ok(prep.text.includes("a,b"));

  // Unsupported type over HTTP is a clean 400 with guidance
  const badRes = await fetch(`${baseUrl}/api/cooperation/queue`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ content: "x", attachments: [{ name: "a.pdf", text: "pdf" }] }),
  });
  assert.equal(badRes.status, 400);
  assert.match((await badRes.json()).error, /暂不支持附件/);

  // Session sync auto-track: duplicate titles with distinct conv_ids + nested status/pin quotes
  const trackRes = await fetch(`${baseUrl}/api/cooperation/conversations/auto-track`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      sidebar_conversations: [
        { conv_id: "c_dup_1", title: "Test Message" },
        { conv_id: "c_dup_2", title: "Test Message" },
        { conv_id: "c_pinned_ready", title: "“下拉选择框统一优化方案，已固定”，准备就绪" },
      ],
    }),
  });
  assert.equal(trackRes.status, 200);
  const trackBody = await trackRes.json();
  assert.equal(trackBody.ok, true);
  assert.equal(trackBody.error_count, 0);
  assert.equal(trackBody.created_count, 3, "duplicate-title chats with distinct conv_ids both persist");
  const stateAfterTrack = await (await fetch(`${baseUrl}/api/cooperation/state`)).json();
  const dupConvs = stateAfterTrack.conversations.filter((c) => c.title === "Test Message");
  assert.equal(dupConvs.length, 2, "both duplicate-title conversations kept separately");
  const cleanedPinned = stateAfterTrack.conversations.find((c) => c.gemini_conv_id === "c_pinned_ready");
  assert.equal(cleanedPinned?.title, "下拉选择框统一优化方案");
  assert.equal(cleanedPinned?.is_starred, true);
} finally {
  server.close();
}


// --- Atomic dispatch claim: no duplicate sends ---
{
  const item = addQueueItem({ content: "只发一次", session_key: "sess_claim", session_title: "领取" });
  const first = claimQueueItemForDispatch(item.id, "tok1");
  assert.equal(first.status, "in_progress");
  assert.equal(claimQueueItemForDispatch(item.id, "tok2"), null, "second dispatcher cannot claim same item");
  assert.equal(settleQueueItemClaim(item.id, "tok2", "release"), null, "wrong token cannot release");
  assert.equal(getQueueItemById(item.id).status, "in_progress", "ambiguous outcome stays in_progress, not re-queued");
  const released = settleQueueItemClaim(item.id, "tok1", "release");
  assert.equal(released.status, "pending");
  assert.ok(claimQueueItemForDispatch(item.id, "tok3"));
  assert.equal(settleQueueItemClaim(item.id, "tok3", "sent").status, "sent");
  assert.equal(claimQueueItemForDispatch(item.id, "tok4"), null, "sent item cannot be claimed again");
}

// --- Silent background + per-session scheduling guards ---
{
  const client = fs.readFileSync(new URL("../src/cooperation/web_client_send.js", import.meta.url), "utf8");
  assert.ok(!client.includes("anySessionBusy"), "other sessions generating must not block idle target");
  assert.ok(client.includes("silentBackground: true"), "auto-drain sends silently");
  assert.ok(client.includes("silentBackground: canSilentBg"), "manual text sends use silent background without stealing focus");
  assert.ok(client.includes("focusedHasDraft"), "cross-session dispatch never switches away when viewed composer has draft text");
  assert.ok(client.includes("lastDispatchedSessionKey"), "round-robin prevents one session from starving others");
  assert.ok(client.includes("ambiguous: true"), "native timeout is ambiguous, not blind re-queue");
  assert.ok(!client.includes('refreshLiveGeminiMentions("", false)'), "app load/refresh must not inject @ into Gemini.app");
  const bridge = fs.readFileSync(new URL("../apps/gemini-cooperation-menubar/bridge.swift", import.meta.url), "utf8");
  assert.ok(bridge.includes("background_deferred"), "silent mode defers instead of activating Gemini");
  assert.ok(bridge.includes("sendBtnDelays"), "direct AX polls briefly for background send_button readiness");
  assert.ok(bridge.includes("verifyDelays"), "direct AX polls composer clear before deciding failure");
  const ax = fs.readFileSync(new URL("../apps/gemini-cooperation-menubar/gemini_ax.swift", import.meta.url), "utf8");
  assert.ok(ax.includes("silentBackground: Bool = false"), "switch supports silent background");
  assert.ok(ax.includes("hasIdentityHint"), "waitForWindowMatch never falsely matches previous session when convId is set");
}

console.log("queue_features.test.js passed");
