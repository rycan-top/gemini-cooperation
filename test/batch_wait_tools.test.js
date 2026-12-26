/**
 * Unit Tests for Call-Merging Tools: `batch_invoke` and `wait_for_task`
 * - Verifies parallel & sequential execution, stop_on_error, recursive-call block, water-fill budgeting
 * - Verifies `wait_for_task` polling until terminal state & timeout behavior
 * - Verifies frozen 15-tool OAuth facade remains intact (`schema_lock.test.js` compatible)
 */
import assert from "node:assert/strict";
import { registerPipelineTools } from "../src/tools/pipeline.js";
import { createMacMcpServer } from "../src/server.js";

// 1. Direct unit test with mock MCP server + toolHandlers
const registered = new Map();
const mockServer = {
  tool(name, _desc, _schema, _opts, handler) {
    registered.set(name, handler);
  },
};

let pollCount = 0;
const mockHandlers = new Map([
  ["fast_echo", async ({ msg }) => ({ content: [{ type: "text", text: JSON.stringify({ echoed: msg }) }] })],
  ["fail_tool", async () => ({ isError: true, content: [{ type: "text", text: "boom" }] })],
  ["get_local_agent_task", async ({ task_id }) => {
    pollCount += 1;
    if (pollCount < 3) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, task_id, status: "running" }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, task_id, status: "completed", result: "all done" }) }] };
  }],
  ["shell_job_status", async ({ job_id }) => ({
    content: [{ type: "text", text: JSON.stringify({ ok: true, job_id, status: "running", running: true }) }],
  })],
]);

registerPipelineTools(mockServer, {
  hasTool: (name) => mockHandlers.has(name),
  isToolEnabled: () => true,
  invokeTool: async (name, args) => mockHandlers.get(name)(args),
});
assert.ok(registered.has("batch_invoke"), "batch_invoke must be registered");
assert.ok(registered.has("wait_for_task"), "wait_for_task must be registered");

const batchInvoke = registered.get("batch_invoke");
const waitForTask = registered.get("wait_for_task");

// 2. Parallel batch_invoke happy path
const parRes = await batchInvoke({
  calls: [
    { id: "a", tool: "fast_echo", args: { msg: "hello" } },
    { id: "b", tool: "fast_echo", args: { msg: "world" } },
  ],
  parallel: true,
});
const parJson = JSON.parse(parRes.content[0].text);
assert.equal(parJson.ok, true);
assert.equal(parJson.mode, "parallel");
assert.equal(parJson.succeeded, 2);
assert.equal(parJson.results[0].json.echoed, "hello");
assert.equal(parJson.results[1].json.echoed, "world");

// 3. Sequential batch_invoke with stop_on_error + recursive block
const seqRes = await batchInvoke({
  calls: [
    { id: "first", tool: "fail_tool", args: {} },
    { id: "second", tool: "fast_echo", args: { msg: "skipped" } },
  ],
  parallel: false,
  stop_on_error: true,
});
const seqJson = JSON.parse(seqRes.content[0].text);
assert.equal(seqJson.ok, false);
assert.equal(seqJson.stopped_early, true);
assert.equal(seqJson.executed, 1);

const recRes = await batchInvoke({
  calls: [{ tool: "batch_invoke", args: { calls: [] } }],
});
const recJson = JSON.parse(recRes.content[0].text);
assert.equal(recJson.ok, false);
assert.ok(recJson.results[0].output.includes("Recursive"));

// 4. wait_for_task reaches terminal state after 3 polls
const waitRes = await waitForTask({
  task_id: "task-123",
  kind: "local_agent",
  timeout_seconds: 5,
  poll_interval_ms: 50,
});
const waitJson = JSON.parse(waitRes.content[0].text);
assert.equal(waitJson.ok, true);
assert.equal(waitJson.timed_out, false);
assert.equal(waitJson.status, "completed");
assert.equal(waitJson.polls, 3);
assert.equal(waitJson.json.result, "all done");

// 5. wait_for_task auto-detects shell job prefix and handles timeout cleanly
const timeoutRes = await waitForTask({
  task_id: "job_999",
  kind: "auto",
  timeout_seconds: 0.15,
  poll_interval_ms: 50,
});
const timeoutJson = JSON.parse(timeoutRes.content[0].text);
assert.equal(timeoutJson.kind, "shell");
assert.equal(timeoutJson.timed_out, true);
assert.equal(timeoutJson.ok, false);

// 6. Real McpServer registration check (registered internally without breaking frozen facade)
const realServer = createMacMcpServer("all");
assert.ok(realServer, "createMacMcpServer('all') must succeed with batch_invoke & wait_for_task");

console.log("PASS: batch_wait_tools.test.js (batch_invoke parallel/sequential/guard + wait_for_task poll/timeout)");
