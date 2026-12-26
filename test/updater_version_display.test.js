import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkForUpdates, checkForHotUpdate, getCachedUpdateStatus } from "../src/cooperation/updater.js";
import { renderCooperationHtml } from "../src/cooperation/web_html.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gc-upd-ver-"));
const hotMetaPath = path.join(tmpDir, ".hot-meta.json");

const savedEnv = {
  GEMINI_COOPERATION_HOT_ACTIVE: process.env.GEMINI_COOPERATION_HOT_ACTIVE,
  GEMINI_COOPERATION_SHELL_VERSION: process.env.GEMINI_COOPERATION_SHELL_VERSION,
  GEMINI_COOPERATION_HOT_BUILD: process.env.GEMINI_COOPERATION_HOT_BUILD,
  GEMINI_COOPERATION_BUNDLED_BUILD: process.env.GEMINI_COOPERATION_BUNDLED_BUILD,
  GEMINI_COOPERATION_HOT_META_PATH: process.env.GEMINI_COOPERATION_HOT_META_PATH,
};
const origFetch = globalThis.fetch;

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  globalThis.fetch = origFetch;
}

function mockNetwork({ releaseTag = "1.5.18", hotVersion = "1.5.19", hotBuild = "20261226000002-def67890", hotNotes = "### 问题修复\n- 修复弹窗编辑 API Key 输入框过窄" } = {}) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("releases/latest")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: `v${releaseTag}`,
          html_url: `https://github.com/test/repo/releases/tag/v${releaseTag}`,
          body: "### 新增功能\n- 示例更新说明",
          published_at: "2026-12-26T00:00:00Z",
          assets: [
            {
              name: `Gemini-Cooperation-${releaseTag}-arm64.dmg`,
              browser_download_url: `https://github.com/test/repo/releases/download/v${releaseTag}/Gemini-Cooperation-${releaseTag}-arm64.dmg`,
              size: 12345678,
            },
          ],
        }),
      };
    }
    if (u.includes("hot-manifest.json")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: hotVersion,
          build: hotBuild,
          min_shell_version: "1.5.1",
          bundle_url: "https://example.invalid/hot.tar.gz",
          sha256: "c".repeat(64),
          size_bytes: 204800,
          notes: hotNotes,
        }),
      };
    }
    return { ok: false, status: 404, text: async () => "" };
  };
}

try {
  // Case 1: Hot bundle v1.5.19 active on shell v1.5.18, remote release still v1.5.18
  // User-facing badge, checkForUpdates message, and checkForHotUpdate message MUST NOT show hot version 1.5.19!
  fs.writeFileSync(
    hotMetaPath,
    JSON.stringify({ version: "1.5.19", build: "20261226000001-abc12345", sha256: "a".repeat(64) }),
  );
  process.env.GEMINI_COOPERATION_HOT_ACTIVE = "1";
  process.env.GEMINI_COOPERATION_SHELL_VERSION = "1.5.18";
  process.env.GEMINI_COOPERATION_HOT_BUILD = "20261226000001-abc12345";
  process.env.GEMINI_COOPERATION_BUNDLED_BUILD = "20261225000000-00000000";
  process.env.GEMINI_COOPERATION_HOT_META_PATH = hotMetaPath;
  mockNetwork({ releaseTag: "1.5.18", hotVersion: "1.5.19", hotBuild: "20261226000002-def67890" });

  const r1 = await checkForUpdates({ repo: "test/repo" });
  assert.equal(r1.ok, true);
  assert.equal(r1.has_update, false);
  assert.equal(r1.shell_version, "1.5.18");
  assert.equal(r1.current_version, "1.5.18");
  assert.equal(r1.message, "当前已是最新版本（v1.5.18）");
  assert.equal(r1.message.includes("1.5.19"), false, "Hot version must never appear in checkForUpdates message");

  const h1 = await checkForHotUpdate({ repo: "test/repo", hotMetaPath });
  assert.equal(h1.ok, true);
  assert.equal(h1.has_hot_update, true);
  assert.equal(h1.message.includes("1.5.19"), false, "Hot version must never appear in pending checkForHotUpdate message");
  assert.ok(h1.message.includes("发现可用热更新"));

  const html1 = renderCooperationHtml("tok");
  assert.ok(
    html1.includes('id="appVersionBadge" class="tag-quiet" title="当前版本 v1.5.18">当前 v1.5.18</span>'),
    "SSR #appVersionBadge must show ONLY shell version v1.5.18",
  );
  assert.equal(html1.includes("热更新版本 v1.5.19"), false, "Hot version must not appear in SSR badge tooltip");

  // Case 2: Hot bundle already up to date -> message says "已是最新热更新" with no version
  mockNetwork({ releaseTag: "1.5.18", hotVersion: "1.5.19", hotBuild: "20261226000001-abc12345" });
  const h2 = await checkForHotUpdate({ repo: "test/repo", hotMetaPath });
  assert.equal(h2.has_hot_update, false);
  assert.equal(h2.message, "已是最新热更新");

  // Case 3: Newer shell installer v1.5.20 available while shell is v1.5.18 and hot is v1.5.19
  mockNetwork({ releaseTag: "1.5.20", hotVersion: "1.5.19", hotBuild: "20261226000001-abc12345" });
  const r2 = await checkForUpdates({ repo: "test/repo" });
  assert.equal(r2.ok, true);
  assert.equal(r2.has_update, true);
  assert.equal(r2.shell_behind, true);
  assert.equal(r2.latest_version, "1.5.20");
  assert.equal(r2.shell_version, "1.5.18");
  assert.ok(r2.message.includes("发现新版本 v1.5.20（当前壳 v1.5.18）"));
  assert.equal(r2.message.includes("1.5.19"), false);

  // Case 4: Client dot visibility & dismiss logic
  assert.ok(html1.includes('const HOT_NOTES_SEEN_KEY = "gc_hot_notes_seen_sig_v1";'));
  assert.ok(html1.includes('if (gearDot) gearDot.style.display = (!suppressDots && (hasShell || hasHot)) ? "inline-block" : "none";'));
  assert.ok(html1.includes('if (settingsDot) settingsDot.style.display = (!suppressDots && (hasShell || hasHot)) ? "inline-block" : "none";'));
  assert.ok(html1.includes('suppressDots: bothUpdating'), "Simultaneous hot + shell update must suppress redundant dots");
  assert.ok(html1.includes('if (target === "about" && availableUpdateState?.kind === "hot")'), "Clicking About & Updates tab once must clear hot-update dot");
  assert.ok(html1.includes('if (hasShell && !dismissed && !capsuleActive)'), "Home banner must ONLY appear for shell updates, never hot updates");
  assert.ok(html1.includes("markHotNotesSeen(getHotSig(hotRes))"), "Viewing hot notes must mark them seen and clear indicator dots");
  assert.ok(html1.includes('title: "发现可用热更新"'), "Hot update dialog title must not include a version number");

  // Case 5: Top-bar update button, fast hot-update SSE/focus sync, cached status, and menubar popover update button
  assert.ok(html1.includes('id="btnHeaderCheckUpdate"'), "Main top header must include #btnHeaderCheckUpdate button");
  assert.ok(html1.includes('id="headerUpdateDot"'), "Main top header update button must include #headerUpdateDot");
  assert.ok(html1.includes('es.addEventListener("update_available"'), "Client SSE must listen for server update_available pushes");
  assert.ok(html1.includes("async function checkHotUpdateFast("), "Client must expose fast hot-update checker");
  assert.ok(html1.includes('window.addEventListener("focus", onPageWakeCheckUpdates)'), "Window focus must trigger fast hot-update check");

  // Verify getCachedUpdateStatus reflects latest check & clears hot update immediately once disk meta matches
  const cachedAfterShell = getCachedUpdateStatus({ hotMetaPath });
  assert.equal(cachedAfterShell.has_update, true);
  assert.equal(cachedAfterShell.kind, "shell");
  assert.equal(cachedAfterShell.latest_version, "1.5.20");

  mockNetwork({ releaseTag: "1.5.18", hotVersion: "1.5.19", hotBuild: "20261226000009-fff99999" });
  await checkForUpdates({ repo: "test/repo" });
  await checkForHotUpdate({ repo: "test/repo", hotMetaPath });
  const cachedHotPending = getCachedUpdateStatus({ hotMetaPath });
  assert.equal(cachedHotPending.has_update, true);
  assert.equal(cachedHotPending.has_hot_update, true);
  assert.equal(cachedHotPending.kind, "hot");
  // Simulate hot update applied on disk -> cached status immediately clears stale hot flag
  fs.writeFileSync(
    hotMetaPath,
    JSON.stringify({ version: "1.5.19", build: "20261226000009-fff99999", sha256: "c".repeat(64) }),
  );
  const cachedHotApplied = getCachedUpdateStatus({ hotMetaPath });
  assert.equal(cachedHotApplied.has_hot_update, false);
  assert.equal(cachedHotApplied.has_update, false);

  const popoverSwift = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../apps/gemini-cooperation-menubar/status_popover.swift"),
    "utf8",
  );
  assert.ok(popoverSwift.includes('symbol: "arrow.down.circle"'), "Menubar popover header must include update icon button");
  assert.ok(popoverSwift.includes("/api/cooperation/updates/status"), "Menubar popover must read cached update status");
  assert.ok(popoverSwift.includes("onCheckUpdates"), "Menubar popover must expose onCheckUpdates callback");

  console.log("updater_version_display.test.js PASS (5/5 checks)");
} finally {
  restoreEnv();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
