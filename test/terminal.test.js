import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  TERMINAL_KEY_MAP,
  buildInitialCommand,
  closeTerminalSession,
  extractTailLines,
  formatOsascriptError,
  formatSessionId,
  getKeySequence,
  listTerminalSessions,
  openTerminalSession,
  parseSessionId,
  readTerminalOutput,
  resolvePreferredApp,
  sendTerminalCommand,
  sendTerminalKey,
  shellQuote,
  validateCwd,
} from "../src/tools/terminal.js";

async function testPureHelpers() {
  // 1. parseSessionId / formatSessionId
  assert.deepEqual(parseSessionId("iterm2:ABC-123-UUID"), { app: "iterm2", id: "ABC-123-UUID" });
  assert.deepEqual(parseSessionId("terminal:42:2"), { app: "terminal", windowId: 42, tabIndex: 2 });
  assert.deepEqual(parseSessionId("tmux:%5"), { app: "tmux", id: "%5" });
  assert.deepEqual(parseSessionId("wezterm:12"), { app: "wezterm", id: "12" });
  assert.deepEqual(parseSessionId("kitty:7"), { app: "kitty", id: "7" });
  assert.equal(formatSessionId({ app: "iterm2", id: "XYZ" }), "iterm2:XYZ");
  assert.equal(formatSessionId({ app: "terminal", windowId: 7, tabIndex: 3 }), "terminal:7:3");
  assert.equal(formatSessionId({ app: "tmux", id: "%0" }), "tmux:%0");
  assert.equal(formatSessionId({ app: "wezterm", id: "3" }), "wezterm:3");
  assert.equal(formatSessionId({ app: "kitty", id: "9" }), "kitty:9");

  assert.throws(() => parseSessionId(""), /Invalid session_id/);
  assert.throws(() => parseSessionId("iterm2:   "), /missing session UUID/);
  assert.throws(() => parseSessionId("tmux:   "), /missing pane_id/);
  assert.throws(() => parseSessionId("wezterm:   "), /missing pane_id/);
  assert.throws(() => parseSessionId("kitty:   "), /missing window_id/);
  assert.throws(() => parseSessionId("terminal:12"), /expected "terminal:<window_id>:<tab_index>"/);
  assert.throws(() => parseSessionId("terminal:0:1"), /positive integers/);
  assert.throws(() => parseSessionId("terminal:5:-2"), /positive integers/);
  assert.throws(() => parseSessionId("unknown:123"), /Unsupported session_id/);

  // 2. shellQuote & buildInitialCommand
  assert.equal(shellQuote("/tmp/my folder"), "'/tmp/my folder'");
  assert.equal(shellQuote("it's a $test"), `'it'\\''s a $test'`);
  assert.equal(buildInitialCommand({ cwd: "/tmp/a b", command: "echo hi" }), "cd '/tmp/a b' && echo hi");
  assert.equal(buildInitialCommand({ cwd: "/tmp/a" }), "cd '/tmp/a'");
  assert.equal(buildInitialCommand({ command: "pwd" }), "pwd");
  assert.equal(buildInitialCommand({}), "");

  // 3. getKeySequence & TERMINAL_KEY_MAP
  const expectedKeys = [
    "ctrl_c",
    "ctrl_d",
    "ctrl_z",
    "ctrl_l",
    "enter",
    "escape",
    "tab",
    "up",
    "down",
    "left",
    "right",
  ];
  for (const key of expectedKeys) {
    assert.ok(TERMINAL_KEY_MAP[key], `Missing key definition: ${key}`);
    const seq = getKeySequence(key, 1);
    assert.equal(seq.key, key);
    assert.equal(seq.sequence, TERMINAL_KEY_MAP[key].bytes);
  }
  const repeatedUp = getKeySequence("up", 3);
  assert.equal(repeatedUp.sequence, "\x1b[A\x1b[A\x1b[A");
  assert.equal(repeatedUp.repeat, 3);
  assert.throws(() => getKeySequence("ctrl_x", 1), /Unsupported key/);
  assert.throws(() => getKeySequence("enter", 0), /between 1 and 50/);
  assert.throws(() => getKeySequence("enter", 51), /between 1 and 50/);

  // 4. extractTailLines
  const sample = "line1\r\nline2\r\nline3\nline4\n\n   \n";
  const tailTrimmed = extractTailLines(sample, { lines: 2, trimTrailingBlankLines: true });
  assert.equal(tailTrimmed.text, "line3\nline4");
  assert.equal(tailTrimmed.total_lines, 4);
  assert.equal(tailTrimmed.returned_lines, 2);
  assert.equal(tailTrimmed.truncated, true);

  const tailRaw = extractTailLines("a\nb\n\n", { lines: 10, trimTrailingBlankLines: false });
  assert.equal(tailRaw.total_lines, 4);
  assert.equal(tailRaw.returned_lines, 4);
  assert.equal(tailRaw.truncated, false);

  // 5. resolvePreferredApp (iTerm2 prioritized by default)
  assert.equal(resolvePreferredApp({ app: "auto", itermRunning: true, terminalRunning: true }), "iterm2");
  assert.equal(resolvePreferredApp({ app: "auto", itermRunning: false, itermInstalled: true, terminalRunning: true }), "iterm2");
  assert.equal(resolvePreferredApp({ app: "auto", itermRunning: false, itermInstalled: false, terminalRunning: true }), "terminal");
  assert.equal(resolvePreferredApp({ app: "terminal", itermRunning: true, itermInstalled: true }), "terminal");
  assert.equal(resolvePreferredApp({ app: "iterm2", itermRunning: false, terminalRunning: true }), "iterm2");

  // 6. formatOsascriptError
  assert.ok(formatOsascriptError(new Error("(-1743) Not authorized to send Apple events"), "iTerm2").includes("Automation"));
  assert.ok(formatOsascriptError(new Error("(-1719) not allowed assistive access"), "Terminal").includes("Accessibility"));
  assert.ok(formatOsascriptError(new Error("osascript timed out after 15000ms"), "iTerm2").includes("Allow"));

  // 7. validateCwd (existing dir, non-existent dir, MAC_MCP_ALLOWED_DIRS enforcement)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-term-cwd-"));
  const origAllowed = process.env.MAC_MCP_ALLOWED_DIRS;
  try {
    delete process.env.MAC_MCP_ALLOWED_DIRS;
    const okCwd = await validateCwd(tmpDir);
    assert.equal(okCwd, path.resolve(tmpDir));

    await assert.rejects(() => validateCwd(path.join(tmpDir, "does-not-exist")), /does not exist/);

    process.env.MAC_MCP_ALLOWED_DIRS = path.join(tmpDir, "allowed-only");
    await assert.rejects(() => validateCwd(tmpDir), /Access denied/);
  } finally {
    if (origAllowed === undefined) {
      delete process.env.MAC_MCP_ALLOWED_DIRS;
    } else {
      process.env.MAC_MCP_ALLOWED_DIRS = origAllowed;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  console.log("PASS: pure helper unit tests");
}

async function testValidationAndMockFlow() {
  // Reject Terminal.app split modes
  await assert.rejects(
    () =>
      openTerminalSession(
        { app: "terminal", mode: "split_vertical" },
        { runOsascript: async () => ({ stdout: "{}" }) },
      ),
    /only supported in iTerm2/,
  );

  // Reject conflicting session_id & app
  await assert.rejects(
    () =>
      sendTerminalCommand(
        { text: "echo hi", session_id: "iterm2:abc", app: "terminal" },
        { runOsascript: async () => ({ stdout: "{}" }) },
      ),
    /conflicts with app/,
  );

  // Reject empty text when newline=false
  await assert.rejects(
    () =>
      sendTerminalCommand(
        { text: "", newline: false },
        { runOsascript: async () => ({ stdout: "{}" }) },
      ),
    /cannot be empty/,
  );

  // Mock send_terminal_command with wait_ms > 0 reads back tail output
  const calls = [];
  const mockDeps = {
    sleep: async () => {},
    runOsascript: async (_script, argv) => {
      const payload = JSON.parse(argv[0]);
      calls.push(payload);
      if (payload.text !== undefined) {
        return {
          stdout: JSON.stringify({
            app: "iterm2",
            session_id: "iterm2:mock-1",
            title: "mock",
            tty: "/dev/ttys999",
          }),
        };
      }
      return {
        stdout: JSON.stringify({
          app: "iterm2",
          session_id: "iterm2:mock-1",
          title: "mock",
          tty: "/dev/ttys999",
          is_busy: false,
          rows: 24,
          raw: "line A\nline B\nMOCK_OUTPUT_OK\n\n",
        }),
      };
    },
  };

  const sent = await sendTerminalCommand(
    { text: "echo MOCK_OUTPUT_OK", session_id: "iterm2:mock-1", wait_ms: 100, output_lines: 2 },
    mockDeps,
  );
  assert.equal(sent.session_id, "iterm2:mock-1");
  assert.equal(sent.output, "line B\nMOCK_OUTPUT_OK");
  assert.equal(sent.returned_lines, 2);
  assert.equal(calls.length, 2);

  // Mock tmux, WezTerm, and Kitty CLI adapters
  const cliCalls = [];
  const cliMockDeps = {
    sleep: async () => {},
    runCli: async (bin, args, opts) => {
      cliCalls.push({ bin, args, stdin: opts?.stdin });
      if (bin === "tmux") {
        if (args[0] === "list-panes") {
          return { stdout: "%0\tmain\t0\tzsh\tdev-pane\t/dev/ttys001\t1\tzsh\n" };
        }
        if (args[0] === "new-window" || args[0] === "split-window" || args[0] === "new-session") {
          return { stdout: "%5\n" };
        }
        if (args[0] === "capture-pane") {
          return { stdout: "tmux-line-1\ntmux-ok\n" };
        }
        return { stdout: "" };
      }
      if (bin === "wezterm") {
        if (args[1] === "list") {
          return {
            stdout: JSON.stringify([
              { pane_id: 2, window_id: 0, tab_id: 1, title: "wez", tty_name: "/dev/ttys002", is_active: true },
            ]),
          };
        }
        if (args[1] === "spawn" || args[1] === "split-pane") {
          return { stdout: "9\n" };
        }
        if (args[1] === "get-text") {
          return { stdout: "wez-ok\n" };
        }
        return { stdout: "" };
      }
      if (bin === "kitty") {
        if (args[1] === "ls") {
          return {
            stdout: JSON.stringify([
              {
                is_focused: true,
                tabs: [
                  {
                    is_focused: true,
                    title: "tab1",
                    windows: [{ id: 11, title: "kit", pid: 999, is_focused: true, is_active: true }],
                  },
                ],
              },
            ]),
          };
        }
        if (args[1] === "launch") {
          return { stdout: "15\n" };
        }
        if (args[1] === "get-text") {
          return { stdout: "kitty-ok\n" };
        }
        return { stdout: "" };
      }
      throw new Error(`Unexpected cli bin: ${bin}`);
    },
  };

  // tmux flow
  const tmuxList = await listTerminalSessions({ app: "tmux" }, cliMockDeps);
  assert.equal(tmuxList.running.tmux, true);
  assert.equal(tmuxList.sessions[0].session_id, "tmux:%0");
  const tmuxOpen = await openTerminalSession({ app: "tmux", mode: "split_vertical", target_session_id: "tmux:%0" }, cliMockDeps);
  assert.equal(tmuxOpen.session_id, "tmux:%5");
  const tmuxSent = await sendTerminalCommand({ session_id: "tmux:%5", text: "echo hi", wait_ms: 10 }, cliMockDeps);
  assert.ok(tmuxSent.output.includes("tmux-ok"));
  const tmuxKey = await sendTerminalKey({ session_id: "tmux:%5", key: "ctrl_c" }, cliMockDeps);
  assert.equal(tmuxKey.key, "ctrl_c");
  const tmuxClosed = await closeTerminalSession({ session_id: "tmux:%5" }, cliMockDeps);
  assert.equal(tmuxClosed.closed, true);

  // wezterm flow
  const wezList = await listTerminalSessions({ app: "wezterm" }, cliMockDeps);
  assert.equal(wezList.running.wezterm, true);
  assert.equal(wezList.sessions[0].session_id, "wezterm:2");
  const wezOpen = await openTerminalSession({ app: "wezterm", mode: "tab" }, cliMockDeps);
  assert.equal(wezOpen.session_id, "wezterm:9");
  const wezOut = await readTerminalOutput({ session_id: "wezterm:9" }, cliMockDeps);
  assert.equal(wezOut.output, "wez-ok");
  const wezClosed = await closeTerminalSession({ session_id: "wezterm:9" }, cliMockDeps);
  assert.equal(wezClosed.closed, true);

  // kitty flow
  const kitList = await listTerminalSessions({ app: "kitty" }, cliMockDeps);
  assert.equal(kitList.running.kitty, true);
  assert.equal(kitList.sessions[0].session_id, "kitty:11");
  const kitOpen = await openTerminalSession({ app: "kitty", mode: "window" }, cliMockDeps);
  assert.equal(kitOpen.session_id, "kitty:15");
  const kitOut = await readTerminalOutput({ session_id: "kitty:15" }, cliMockDeps);
  assert.equal(kitOut.output, "kitty-ok");
  const kitClosed = await closeTerminalSession({ session_id: "kitty:15" }, cliMockDeps);
  assert.equal(kitClosed.closed, true);

  console.log("PASS: validation & mock orchestration tests (iTerm2/Terminal/tmux/WezTerm/Kitty)");
}

async function testItermIntegration() {
  let initialList;
  try {
    initialList = await listTerminalSessions({ app: "iterm2" });
  } catch (err) {
    console.log(`SKIP: iTerm2 integration test (${err.message})`);
    return;
  }
  if (!initialList.running?.iterm2) {
    console.log("SKIP: iTerm2 integration test (iTerm2 is not currently running)");
    return;
  }

  const marker = `MAC_MCP_TERM_TEST_${Date.now()}`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mac-mcp-iterm-int-"));
  let createdSessionId = null;

  try {
    // 1. Open temporary iTerm2 tab in tmpDir
    const opened = await openTerminalSession({
      app: "iterm2",
      mode: "tab",
      cwd: tmpDir,
      title: `mac-mcp-test-${marker}`,
      activate: false,
    });
    assert.equal(opened.app, "iterm2");
    assert.ok(opened.session_id.startsWith("iterm2:"), `Unexpected session_id: ${opened.session_id}`);
    assert.ok(opened.tty, "Expected non-empty tty for opened iTerm2 session");
    createdSessionId = opened.session_id;

    // 2. Verify session appears in list_terminal_sessions
    const listed = await listTerminalSessions({ app: "iterm2" });
    assert.ok(
      listed.sessions.some((s) => s.session_id === createdSessionId),
      `Opened session ${createdSessionId} not found in list_terminal_sessions`,
    );

    // 3. Send command with wait_ms and verify echoed marker & cwd
    const cmdRes = await sendTerminalCommand({
      session_id: createdSessionId,
      text: `pwd && echo ${marker}`,
      newline: true,
      wait_ms: 900,
      output_lines: 30,
    });
    assert.equal(cmdRes.session_id, createdSessionId);
    assert.ok(
      cmdRes.output.includes(marker),
      `Expected command output to include ${marker}, got:\n${cmdRes.output}`,
    );

    // 4. Read terminal output explicitly (history & screen)
    const readHistory = await readTerminalOutput({
      session_id: createdSessionId,
      source: "history",
      lines: 30,
    });
    assert.ok(readHistory.output.includes(marker), `History missing marker:\n${readHistory.output}`);
    assert.ok(readHistory.output.includes(path.basename(tmpDir)), `History missing cwd basename:\n${readHistory.output}`);

    const readScreen = await readTerminalOutput({
      session_id: createdSessionId,
      source: "screen",
      lines: 20,
    });
    assert.equal(readScreen.source, "screen");
    assert.ok(readScreen.output.length > 0);

    // 5. Send a blocking command then interrupt it with ctrl_c, then verify shell still responds
    await sendTerminalCommand({
      session_id: createdSessionId,
      text: "sleep 30",
      newline: true,
      wait_ms: 300,
    });

    const keyRes = await sendTerminalKey({
      session_id: createdSessionId,
      key: "ctrl_c",
      repeat: 1,
      wait_ms: 400,
    });
    assert.equal(keyRes.key, "ctrl_c");
    assert.equal(keyRes.repeat, 1);

    const afterCtrlC = `AFTER_CTRLC_${Date.now()}`;
    const verifyRes = await sendTerminalCommand({
      session_id: createdSessionId,
      text: `echo ${afterCtrlC}`,
      newline: true,
      wait_ms: 700,
      output_lines: 20,
    });
    assert.ok(
      verifyRes.output.includes(afterCtrlC),
      `Shell did not respond after ctrl_c; output:\n${verifyRes.output}`,
    );

    // 6. Close temporary tab and verify it disappears
    const closed = await closeTerminalSession({ session_id: createdSessionId });
    assert.equal(closed.closed, true);
    assert.equal(closed.session_id, createdSessionId);
    const closedId = createdSessionId;
    createdSessionId = null;

    await new Promise((r) => setTimeout(r, 400));
    const afterClose = await listTerminalSessions({ app: "iterm2" });
    assert.ok(
      !afterClose.sessions.some((s) => s.session_id === closedId),
      `Closed session ${closedId} is still present in iTerm2`,
    );

    console.log("PASS: iTerm2 end-to-end integration test (open -> list -> command -> read -> key -> close)");
  } finally {
    if (createdSessionId) {
      await closeTerminalSession({ session_id: createdSessionId }).catch(() => {});
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

await testPureHelpers();
await testValidationAndMockFlow();
await testItermIntegration();
console.log("ALL TERMINAL TESTS PASSED!");
