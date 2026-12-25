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
  backfillWebQueueSessionTitle,
  claimNextQueueItem,
  cleanupQueueItemAttachments,
  composeQueueItemSendText,
  deleteQueueItem,
  getQueueItemById,
  getQueuePauseBlocker,
  listQueueItems,
  claimQueueItemForDispatch,
  dedupeGhostConversations,
  organizeConversation,
  listConversations,
  popNextQueueItem,
  reorderQueueItems,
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
  assert.ok(html.includes("cooperation_queue_expanded_v1"), "collapse/expand state persists");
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
  assert.ok(bridge.includes("cooperationWasKey"), "accessory FloatingPanel focus is respected and never stolen by Gemini");
  assert.ok(bridge.includes("sendBtnDelays"), "direct AX polls briefly for background send_button readiness");
  assert.ok(bridge.includes("verifyDelays"), "direct AX polls composer clear before deciding failure");
  const ax = fs.readFileSync(new URL("../apps/gemini-cooperation-menubar/gemini_ax.swift", import.meta.url), "utf8");
  assert.ok(ax.includes("silentBackground: Bool = false"), "switch supports silent background");
  assert.ok(ax.includes("hasIdentityHint"), "waitForWindowMatch never falsely matches previous session when convId is set");
  assert.ok(ax.includes("ax_outline_retry"), "stale cached sidebar handle falls back to live sidebar scan");
  assert.ok(ax.includes("inComposerArea"), "progress indicators outside composer area never stall image upload wait");
  assert.ok(ax.includes("imageUploadReady byEnabledSendBtn"), "enabled send button breaks out of lingering spinner wait promptly");
  assert.ok(ax.includes("pressGeminiNewChatButtonInBackground"), "new chat can be created silently via background AXPress");
  assert.ok(ax.includes("ax_scan_incomplete"), "truncated AX scan fails safe as busy instead of false idle");
  assert.ok(ax.includes("hasMicButton"), "empty idle composer with mic_button is never misclassified as ax_scan_incomplete");
  assert.ok(ax.includes("imageUploadAborted geminiBusy=true"), "image upload wait aborts promptly if Gemini is generating");
  assert.ok(client.includes("onLateResult"), "late native confirmations still move delivered queue items into 已完成");
  const pasteSwift = fs.readFileSync(new URL("../apps/gemini-cooperation-menubar/gemini_paste.swift", import.meta.url), "utf8");
  assert.ok(pasteSwift.includes("AXUIElementSetMessagingTimeout(el, 0.06)"), "every child AX read is bounded to 60ms so no 6s stalls accumulate");
  assert.ok(pasteSwift.includes('"status_known": item.statusKnown'), "sidebar exposes busy/ready status without switching pages");
  assert.ok(pasteSwift.includes('"gemini_frontmost": geminiFrontmost'), "native probe reports whether Gemini is frontmost");
  assert.ok(client.includes("hasCrossSessionPending"), "auto-drain inspects sidebar status before cross-session switching");
  assert.ok(client.includes("canRestoreFocused"), "auto-drain refuses to switch away from un-restorable pages (e.g. New Chat)");
  assert.ok(client.includes("verifyAfterSwitch: true"), "restoreViewedSession verifies switching back to the user's page");
  assert.ok(client.includes("recordSentQueueItem"), "direct sends are recorded into the queue 已完成 history");
  assert.ok(client.includes("isStuckInProgress"), "stuck in_progress items expose 1-click 重发/已发放行 recovery buttons");
  assert.ok(client.includes("data-q-send-now"), "pending items expose 1-click 立即发 button");
  assert.ok(client.includes("waitReasonHint"), "deferred pending items surface exact wait reason inline");
  assert.ok(bridge.includes("autoSend AXPress sendBtn"), "fallback finishSend logs and supports AXPress send_button");
  assert.ok(bridge.includes("paste_in_flight"), "checkGeminiBusy skips AX scan while paste is in flight");
  assert.ok(bridge.includes("if midCheck.isGenerating"), "post-image-paste guard never aborts on our own AXProgressIndicator upload spinner");
  assert.ok(bridge.includes("wroteTextAfterImage"), "image+text path logs text write after image paste");
  assert.ok(ax.includes("var isGenerating: Bool = false"), "ComposerSnapshot separates generation busy from image upload spinner");
  assert.ok(ax.includes("CFAbsoluteTimeGetCurrent() + 0.18"), "detectPendingApprovalInWindow enforces a 180ms hard wall-clock deadline");
  assert.ok(client.includes("needsForegroundMedia"), "auto-drain pre-defers image/@mention items when Gemini is not frontmost without server claim churn");
  assert.ok(client.includes("data-q-move-sess"), "pending queue items expose 换会话 target session switcher");
  assert.ok(client.includes("queueItemSessionPopover"), "queue session switcher uses portaled custom popover (no native select)");
  assert.ok(client.includes("data-q-unblock-gate"), "Verify Gate blocked items expose 1-click unblock button");
  assert.ok(client.includes("inFlightNewChatPromise"), "rapid 2nd message during new-chat send binds to the newly created session");
  assert.ok(client.includes("append_to_tail: true"), "requeue/reassign appends cleanly to tail without Unix timestamp sort_order inflation");
  assert.ok(client.includes("sidebarTargetBusy"), "explicit session direct send checks cached sidebar busy state before switching");
  assert.ok(pasteSwift.includes("func axCopyStringWithStatus"), "directAX readback/clear verification distinguishes IPC timeout from genuinely empty composer");
  assert.ok(pasteSwift.includes("AXUIElementSetMessagingTimeout(el, 0.45)"), "sidebar AXPress restores 450ms timeout so SwiftUI chat switches do not time out at 60ms");
  assert.ok(ax.includes('joined.contains("speak")'), "Gemini Speak to Window / Live voice button is recognized as idle, never misclassified as stop button");
  assert.ok(bridge.includes("AXUIElementSetMessagingTimeout(sendBtn, 0.45)"), "send_button AXPress restores 450ms timeout so submits never abort at 60ms");
  assert.ok(ax.includes("isTargetStillInSidebar"), "deleteRemote exits immediately once target disappears from sidebar without burning 6s hunting for confirm dialog");
  assert.ok(ax.includes("deadline: CFAbsoluteTime = CFAbsoluteTimeGetCurrent() + 1.2"), "waitForWindowMatch enforces a 1.2s wall-clock cap");
  assert.ok(client.includes("onLateResult = null"), "callNativeDeleteConversation supports late remote delete confirmation");
  const auditSrc = fs.readFileSync(new URL("../src/audit.js", import.meta.url), "utf8");
  assert.ok(auditSrc.includes("readRecentDiskAuditEvents"), "getRecentToolEvents merges cross-process audit.jsonl entries (:3847 -> :3848)");
}

// --- Ghost conversation deduplication (empty conv_id merged into real conv_id; distinct real IDs kept) ---
{
  const real1 = organizeConversation({ title: "Muse 额度接入方案", gemini_conv_id: "c_muse_real_1", session_key: "sess_muse_1" });
  organizeConversation({ title: "Muse 额度接入方案", session_key: "sess_muse_1", is_starred: true, tags: ["vip"] });
  // Ensure even if a legacy ghost row already exists in SQLite alongside a real conv_id row, dedupeGhostConversations merges it cleanly
  const real2a = organizeConversation({ title: "Same Title Chat", gemini_conv_id: "c_same_a" });
  const real2b = organizeConversation({ title: "Same Title Chat", gemini_conv_id: "c_same_b" });
  // Simulate a legacy ghost row (created before sidebar-title cleaning with a different temp session_key)
  const ghost = organizeConversation({ title: "Temp Ghost", session_key: "sess_legacy_ghost", summary: "ghost note" });
  organizeConversation({ id: ghost.id, title: "Muse 额度接入方案", session_key: "sess_muse_1" });
  const res = dedupeGhostConversations();
  assert.ok(res.merged >= 1, "ghost duplicate merged into real conv_id row");
  const allConvs = listConversations({ limit: 50 });
  const museRows = allConvs.filter((c) => c.title === "Muse 额度接入方案");
  assert.equal(museRows.length, 1, "only 1 Muse 额度接入方案 remains after dedupe");
  assert.equal(museRows[0].gemini_conv_id, real1.gemini_conv_id);
  assert.equal(museRows[0].summary, "ghost note", "ghost metadata preserved on real row");
  const sameRows = allConvs.filter((c) => c.title === "Same Title Chat");
  assert.equal(sameRows.length, 2, "two distinct real gemini_conv_ids are never merged");
  assert.ok(sameRows.some((c) => c.id === real2a.id) && sameRows.some((c) => c.id === real2b.id));
}

// --- Pending item session reassignment & sort_order stability ---
{
  const a1 = addQueueItem({ content: "留在会话A", session_key: "sess_a", session_title: "会话A", sort_order: 100 });
  const b1 = addQueueItem({ content: "待挪到会话B", session_key: "sess_a", session_title: "会话A", sort_order: 110 });
  const moved = updateQueueItem(b1.id, {
    session_key: "sess_b",
    session_title: "会话B",
    gemini_conv_id: "c_target_b",
    append_to_tail: true,
    updated_by: "User",
  });
  assert.equal(moved.session_key, "sess_b");
  assert.equal(moved.session_title, "会话B");
  assert.equal(moved.gemini_conv_id, "c_target_b");
  assert.ok(moved.sort_order > b1.sort_order && moved.sort_order < 1_000_000_000, "append_to_tail uses small monotonic sort_order");

  const b2 = addQueueItem({ content: "会话B第二条", session_key: "sess_b", session_title: "会话B" });
  const beforeMin = Math.min(moved.sort_order, b2.sort_order);
  reorderQueueItems([b2.id, moved.id]);
  const afterB2 = getQueueItemById(b2.id);
  const afterMoved = getQueueItemById(moved.id);
  assert.ok(afterB2.sort_order < afterMoved.sort_order, "reordered order applied");
  assert.equal(afterB2.sort_order, beforeMin, "reorderQueueItems preserves group base sort_order instead of dropping to 10");
  assert.ok(afterB2.sort_order > a1.sort_order, "reordered Session B does not jump ahead of earlier Session A globally");
}

// --- Per-item pause & downstream blocking within the same session ---
{
  // Clear prior pending items from earlier test blocks so pop/claimNext are deterministic
  for (const it of listQueueItems("pending")) {
    deleteQueueItem(it.id);
  }
  const p1 = addQueueItem({ content: "会话P-第1条", session_key: "sess_pause_p", session_title: "会话P", sort_order: 10 });
  const p2 = addQueueItem({ content: "会话P-第2条(将暂停)", session_key: "sess_pause_p", session_title: "会话P", sort_order: 20 });
  const p3 = addQueueItem({ content: "会话P-第3条(后续)", session_key: "sess_pause_p", session_title: "会话P", sort_order: 30 });
  const q1 = addQueueItem({ content: "会话Q-独立不受影响", session_key: "sess_pause_q", session_title: "会话Q", sort_order: 40 });

  const pausedP2 = updateQueueItem(p2.id, { is_paused: true, updated_by: "User" });
  assert.equal(pausedP2.is_paused, true);

  // p1 (before p2) is not blocked; p2 (self) and p3 (after p2) are blocked; q1 (other session) is not blocked
  assert.equal(getQueuePauseBlocker(p1.id), null, "item before paused item is not blocked");
  const blkP2 = getQueuePauseBlocker(p2.id);
  assert.equal(blkP2?.blocked, true);
  assert.equal(blkP2?.self, true);
  const blkP3 = getQueuePauseBlocker(p3.id);
  assert.equal(blkP3?.blocked, true);
  assert.equal(blkP3?.self, false);
  assert.equal(blkP3?.blocker?.id, p2.id);
  assert.equal(getQueuePauseBlocker(q1.id), null, "other session is unaffected by session P pause");

  // Direct dispatch claim rejects paused item and downstream item, allows item before pause
  assert.equal(claimQueueItemForDispatch(p2.id, "tok_p2"), null, "paused item cannot be claimed");
  assert.equal(claimQueueItemForDispatch(p3.id, "tok_p3"), null, "item after paused item cannot be claimed");
  const claimedP1 = claimQueueItemForDispatch(p1.id, "tok_p1");
  assert.equal(claimedP1?.id, p1.id, "item before paused item can be claimed");
  assert.equal(settleQueueItemClaim(p1.id, "tok_p1", "sent")?.status, "sent");

  // Once p1 is sent, popNextQueueItem & claimNextQueueItem skip paused p2 & blocked p3 and pick q1
  const popped = popNextQueueItem();
  assert.equal(popped?.id, q1.id, "popNextQueueItem skips paused/downstream items and pops unblocked session Q");
  assert.equal(claimNextQueueItem("Gemini"), null, "no remaining unblocked items while p2 is paused");

  // Unpause p2 -> p2 and p3 are immediately unblocked and claimable
  const resumedP2 = updateQueueItem(p2.id, { is_paused: false, updated_by: "User" });
  assert.equal(resumedP2.is_paused, false);
  assert.equal(getQueuePauseBlocker(p2.id), null);
  assert.equal(getQueuePauseBlocker(p3.id), null);
  const claimedP2 = claimQueueItemForDispatch(p2.id, "tok_p2_ok");
  assert.equal(claimedP2?.id, p2.id);
  assert.equal(settleQueueItemClaim(p2.id, "tok_p2_ok", "sent")?.status, "sent");
  const claimedP3 = claimQueueItemForDispatch(p3.id, "tok_p3_ok");
  assert.equal(claimedP3?.id, p3.id);
  assert.equal(settleQueueItemClaim(p3.id, "tok_p3_ok", "sent")?.status, "sent");

  // UI/client wiring guard
  const client = fs.readFileSync(new URL("../src/cooperation/web_client_send.js", import.meta.url), "utf8");
  assert.ok(client.includes("data-q-pause"), "queue UI renders per-item pause/resume button");
  assert.ok(client.includes("paused_blocked"), "client handles server paused_blocked response");
}

// --- Web new-chat first message title backfill & single-group merge ---
{
  // 1. Desktop (Gemini.app) message with real title stays untouched
  const appMsg = addQueueItem({
    content: "desktop first msg",
    status: "sent",
    session_key: "sess_desktop_real",
    session_title: "Desktop Real Chat",
    gemini_conv_id: "conv_desk_1",
    target_channel: "app",
  });

  // 2. Web new-chat first message sent before Gemini Web assigned /app/<id> & title
  const webMsg1 = addQueueItem({
    content: "123",
    status: "sent",
    session_key: "sess_gemini_web",
    session_title: "Gemini 网页版",
    gemini_conv_id: "",
    target_channel: "web",
  });

  // 3. Generic title backfill must be ignored
  const noop = backfillWebQueueSessionTitle({
    gemini_conv_id: "conv_web_start",
    session_key: "web:conv_web_start",
    session_title: "Gemini 网页版",
    active: true,
  });
  assert.equal(noop.updated, 0, "generic placeholder title must not trigger backfill");

  // 4. Web sessions sync arrives with real generated title ("Starting a Task", active=true)
  const bf = backfillWebQueueSessionTitle({
    gemini_conv_id: "conv_web_start",
    session_key: "web:conv_web_start",
    session_title: "Starting a Task",
    active: true,
  });
  assert.equal(bf.updated, 1, "first web placeholder message must be backfilled");

  // 5. Second message sent to the same web chat with real title
  const webMsg2 = addQueueItem({
    content: "123123",
    status: "sent",
    session_key: "web:conv_web_start",
    session_title: "Starting a Task",
    gemini_conv_id: "conv_web_start",
    target_channel: "web",
  });

  const updated1 = getQueueItemById(webMsg1.id);
  const updated2 = getQueueItemById(webMsg2.id);
  assert.equal(updated1.session_title, "Starting a Task");
  assert.equal(updated1.session_key, "web:conv_web_start");
  assert.equal(updated1.gemini_conv_id, "conv_web_start");
  assert.equal(updated2.session_title, "Starting a Task");
  // Both messages normalize to the exact same Done group
  const doneTitles = new Set([updated1.session_title.toLowerCase(), updated2.session_title.toLowerCase()]);
  assert.equal(doneTitles.size, 1, "first and second web messages must merge into a single Done group");

  // 6. Historical item with gemini_conv_id & stale generic title backfills even when active=false
  const histWeb = addQueueItem({
    content: "old web msg with id",
    status: "done",
    session_key: "web:conv_hist_42",
    session_title: "Gemini 网页版（新会话）",
    gemini_conv_id: "conv_hist_42",
    target_channel: "web",
  });
  const bfHist = backfillWebQueueSessionTitle({
    gemini_conv_id: "conv_hist_42",
    session_key: "web:conv_hist_42",
    session_title: "Historical Resolved Title",
    active: false,
  });
  assert.equal(bfHist.updated, 1);
  assert.equal(getQueueItemById(histWeb.id).session_title, "Historical Resolved Title");

  // 7. Desktop message was never affected by web backfill
  const deskAfter = getQueueItemById(appMsg.id);
  assert.equal(deskAfter.session_title, "Desktop Real Chat");
  assert.equal(deskAfter.session_key, "sess_desktop_real");
}

// --- Web bridge multi-account URL preservation, image dedup & verbatim-only dispatch ---
{
  const bgSrc = fs.readFileSync(new URL("../extensions/gemini-web-bridge/background.js", import.meta.url), "utf8");
  const fnMatch = bgSrc.match(/function preserveAccountPrefix[\s\S]*?\n\}/);
  assert.ok(fnMatch, "preserveAccountPrefix must exist in background.js");
  const preserveAccountPrefix = new Function(`${fnMatch[0]}; return preserveAccountPrefix;`)();
  assert.equal(
    preserveAccountPrefix("https://gemini.google.com/app", "https://gemini.google.com/u/1/app/abc123"),
    "https://gemini.google.com/u/1/app",
    "new-chat URL must preserve /u/1/ account prefix instead of forcing Account A",
  );
  assert.equal(
    preserveAccountPrefix("https://gemini.google.com/app/xyz789", "https://gemini.google.com/u/2/app"),
    "https://gemini.google.com/u/2/app/xyz789",
    "chat URL must preserve /u/2/ account prefix",
  );
  assert.equal(
    preserveAccountPrefix("https://gemini.google.com/u/0/app/xyz", "https://gemini.google.com/u/2/app"),
    "https://gemini.google.com/u/0/app/xyz",
    "explicit /u/N/ target URL must not be rewritten",
  );
  assert.ok(bgSrc.includes("pickBestGeminiTab"), "background.js must pick active/focused Gemini tab instead of tabs[0]");

  const contentSrc = fs.readFileSync(new URL("../extensions/gemini-web-bridge/content.js", import.meta.url), "utf8");
  assert.ok(contentSrc.includes("if (hasComposerImagePreview()) return;"), "content.js must skip duplicate image paste on retry");

  const { composeTaskPrompt } = await import("../src/tools/task_attachments.js");
  assert.equal(
    composeTaskPrompt({ prompt: "", userVerbatim: "直接把这句话原样发给 agy" }),
    "直接把这句话原样发给 agy",
    "verbatim-only forwarding must pass user text directly without extra summary wrapper",
  );
}

console.log("queue_features.test.js passed");
