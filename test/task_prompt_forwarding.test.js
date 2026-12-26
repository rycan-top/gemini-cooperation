import assert from "node:assert/strict";
import fs from "node:fs";
import { composeTaskPrompt, buildFixedConstraintsBlock } from "../src/tools/task_attachments.js";

// 1. Verbatim-only direct forwarding (no fixed constraints): exact raw text, zero header, zero summary
assert.equal(
  composeTaskPrompt({ prompt: "", userVerbatim: "把这个按钮颜色改成深灰" }),
  "把这个按钮颜色改成深灰",
);
assert.equal(
  composeTaskPrompt({ prompt: "   ", userVerbatim: "直接转交用户原话" }).includes("[用户原话]"),
  false,
);

// 2. Verbatim + supplementary prompt: NO [用户原话] header, clear [补充说明] section
const both = composeTaskPrompt({
  userVerbatim: "修复版本不一致显示",
  prompt: "线索：src/cooperation/updater.js:330",
});
assert.equal(both.includes("[用户原话]"), false, "Must NOT wrap verbatim in [用户原话]");
assert.equal(both, "修复版本不一致显示\n\n[补充说明]\n线索：src/cooperation/updater.js:330");

// 3. Fixed constraints block injection (desktop/agy server-side template)
const withConstraints = composeTaskPrompt({
  userVerbatim: "修复卡片高度",
  workspaceDir: "/tmp/demo-repo",
  includeFixedConstraints: true,
});
assert.equal(withConstraints.includes("[用户原话]"), false);
assert.ok(withConstraints.startsWith("修复卡片高度\n\n[固定约束]\n"));
assert.ok(withConstraints.includes("- 工作区：/tmp/demo-repo"));
assert.ok(withConstraints.includes("不要回退或覆盖既有未提交改动"));
assert.ok(withConstraints.includes("不要提交、推送、打标、发布或改版本号"));
assert.ok(withConstraints.includes("不要重启或杀掉正在承载 MCP 的已安装 App"));

// 4. buildFixedConstraintsBlock omits workspace line when empty
const noWs = buildFixedConstraintsBlock({ workspaceDir: "", includeConstraints: true });
assert.equal(noWs.includes("工作区："), false);
assert.ok(noWs.includes("[固定约束]"));

// 5. Verbatim + prompt + images + fixed constraints preserve clean section ordering
const full = composeTaskPrompt({
  userVerbatim: "看图修弹窗",
  prompt: "排查 .prov-edit-key-row",
  fallbackImagePaths: ["/tmp/shot-1.png"],
  workspaceDir: "/tmp/demo-repo",
  includeFixedConstraints: true,
});
const iVerb = full.indexOf("看图修弹窗");
const iSupp = full.indexOf("[补充说明]");
const iImg = full.indexOf("[附件原图");
const iFix = full.indexOf("[固定约束]");
assert.ok(iVerb === 0 && iSupp > iVerb && iImg > iSupp && iFix > iImg, "Section order must be verbatim -> [补充说明] -> [附件原图] -> [固定约束]");

// 6. Verify start_desktop_task / start_antigravity_task wire includeFixedConstraints: true and require prompt || user_verbatim
const desktopSrc = fs.readFileSync(new URL("../src/tools/desktop.js", import.meta.url), "utf8");
const agySrc = fs.readFileSync(new URL("../src/tools/antigravity.js", import.meta.url), "utf8");
assert.ok(desktopSrc.includes("includeFixedConstraints: true"));
assert.ok(agySrc.includes("includeFixedConstraints: true"));
assert.ok(desktopSrc.includes("prompt or user_verbatim is required."));
assert.ok(agySrc.includes("prompt or user_verbatim is required."));

console.log("task_prompt_forwarding.test.js PASS (6/6 checks)");
