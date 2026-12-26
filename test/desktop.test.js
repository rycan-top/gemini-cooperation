import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isEligibleDesktopTarget,
  parseTranscriptSummary,
  pickDesktopTarget,
  readDevToolsPort,
  runGetDesktopTaskStatus,
  runStartDesktopTask,
} from "../src/tools/desktop.js";

async function testDiscoveryAndFiltering() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-desktop-port-"));
  try {
    const portFile = path.join(tmpDir, "DevToolsActivePort");
    await fs.writeFile(portFile, "49455\n/devtools/browser/abc\n", "utf8");
    assert.equal(readDevToolsPort(portFile), 49455);
    assert.equal(readDevToolsPort(path.join(tmpDir, "missing")), null);

    assert.equal(
      isEligibleDesktopTarget({
        type: "page",
        url: "https://127.0.0.1:49459/c/a8155c63-64ff-4564-9506-22ec44aefe78",
        title: "demo-app - Antigravity",
        webSocketDebuggerUrl: "ws://127.0.0.1:49455/devtools/page/1",
      }),
      true,
    );
    assert.equal(
      isEligibleDesktopTarget({
        type: "page",
        url: "devtools://devtools/bundled/inspector.html",
        title: "DevTools",
        webSocketDebuggerUrl: "ws://127.0.0.1:49455/devtools/page/2",
      }),
      false,
    );
    assert.equal(
      isEligibleDesktopTarget({
        type: "page",
        url: "https://127.0.0.1:49459/viewer/doc.pdf",
        title: "Antigravity Viewer",
        webSocketDebuggerUrl: "ws://127.0.0.1:49455/devtools/page/3",
      }),
      false,
    );

    const pages = [
      { id: "p1", title: "Other - Antigravity", url: "https://127.0.0.1:49459/", webSocketDebuggerUrl: "ws://1" },
      {
        id: "p2",
        title: "demo-app - Antigravity",
        url: "https://127.0.0.1:49459/c/11111111-2222-4333-8444-555555555555",
        webSocketDebuggerUrl: "ws://2",
      },
    ];
    assert.equal(pickDesktopTarget(pages, { workspaceDir: "/tmp/example-workspace/demo-app" }).id, "p2");
    assert.equal(pickDesktopTarget(pages, { conversationId: "11111111-2222-4333-8444-555555555555" }).id, "p2");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
  console.log("PASS: discovery & target filtering");
}

async function testTranscriptAndLifecycle() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-desktop-flow-"));
  const tasksRoot = path.join(tmpDir, "desktop-tasks");
  const brainRoot = path.join(tmpDir, "brain");
  const cid = "22222222-3333-4444-8555-666666666666";

  try {
    // Prepare mock CDP session
    const insertedTexts = [];
    let isGenerating = true;
    let submitted = false;
    const mockSession = {
      async evalJson(expr) {
        if (expr.includes("new-conversation-button")) return { clicked: false, alreadyHome: true };
        if (expr.includes("response_count") && expr.includes("ready: true")) {
          return { ready: true, tag: "DIV", pathname: "/", conversation_id: null, response_count: 0 };
        }
        if (expr.includes("selectNodeContents")) return { ok: true };
        if (expr.includes("send-button")) {
          submitted = true;
          return { ok: true, via: "send-button" };
        }
        if (expr.includes("activeRow")) return { cid: submitted ? cid : null };
        if (expr.includes("cancelVisible")) {
          return {
            pathname: `/c/${cid}`,
            active_conversation_id: cid,
            on_target: true,
            is_generating: isGenerating,
            cancel_visible: isGenerating,
            row_running: isGenerating,
            response_count: isGenerating ? 0 : 1,
            last_response_preview: isGenerating ? null : "Task completed cleanly.",
            title: "demo-app - Antigravity",
          };
        }
        return null;
      },
      async send(method, params) {
        if (method === "Input.insertText") insertedTexts.push(params.text);
        return {};
      },
      close() {},
    };

    const deps = {
      tasksRoot,
      brainRoot,
      readDevToolsPort: () => 49455,
      listDesktopPages: async () => [
        {
          id: "p1",
          type: "page",
          title: "demo-app - Antigravity",
          url: "https://127.0.0.1:49459/",
          webSocketDebuggerUrl: "ws://mock",
        },
      ],
      connectCdp: async () => mockSession,
    };

    const startRes = await runStartDesktopTask(
      { prompt: "Run tests and summarize", workspace_dir: "/tmp/example-workspace/demo-app", notify: false },
      deps,
    );
    assert.equal(startRes.status, "running");
    assert.equal(startRes.conversation_id, cid);
    assert.equal(insertedTexts.length, 1);
    assert.ok(insertedTexts[0].startsWith("Run tests and summarize"), "prompt sent verbatim first");
    assert.ok(insertedTexts[0].includes("[固定约束]"), "fixed constraints injected");

    // Write running transcript (pending tool call)
    const logDir = path.join(brainRoot, cid, ".system_generated", "logs");
    await fs.mkdir(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, "transcript.jsonl");
    await fs.writeFile(
      transcriptPath,
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        input_tokens: 1200,
        cache_read_tokens: 8000,
        output_tokens: 120,
        tool_calls: [{ name: "run_command" }],
      }) + "\n",
      "utf8",
    );

    const runningStatus = await runGetDesktopTaskStatus({ task_id: startRes.task_id }, deps);
    assert.equal(runningStatus.status, "running");
    assert.equal(runningStatus.is_generating, true);
    assert.deepEqual(runningStatus.recent_tools, ["run_command"]);

    // Append final completed planner response and stop generating
    isGenerating = false;
    await fs.appendFile(
      transcriptPath,
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        input_tokens: 600,
        cache_read_tokens: 9000,
        output_tokens: 240,
        content: "All tests passed (10/10).",
      }) + "\n",
      "utf8",
    );

    const doneStatus = await runGetDesktopTaskStatus({ task_id: startRes.task_id }, deps);
    assert.equal(doneStatus.status, "completed");
    assert.equal(doneStatus.is_generating, false);
    assert.equal(doneStatus.response, "All tests passed (10/10).");
    assert.equal(doneStatus.usage.input_tokens, 1800);
    assert.equal(doneStatus.usage.output_tokens, 360);

    const summary = await parseTranscriptSummary(cid, { brainRoot });
    assert.equal(summary.has_new_final, true);
    assert.equal(summary.quota_exhausted, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
  console.log("PASS: desktop task start/status lifecycle & transcript parsing");
}

await testDiscoveryAndFiltering();
await testTranscriptAndLifecycle();
console.log("ALL DESKTOP TESTS PASSED!");
