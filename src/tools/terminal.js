import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveOsascript, homeDir } from "../platform.js";
import { z } from "zod";
import { assertPathAllowed, resolvePath, textResult, truncateText } from "../utils.js";
import {
  closeKittySession,
  closeTmuxSession,
  closeWeztermSession,
  listKittySessions,
  listTmuxSessions,
  listWeztermSessions,
  openKittySession,
  openTmuxSession,
  openWeztermSession,
  readKittyOutput,
  readTmuxOutput,
  readWeztermOutput,
  sendKittyCommand,
  sendKittyKey,
  sendTmuxCommand,
  sendTmuxKey,
  sendWeztermCommand,
  sendWeztermKey,
} from "./terminal_cli.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const OPEN_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const COMMAND_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const CLOSE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export const TERMINAL_KEY_MAP = Object.freeze({
  ctrl_c: {
    description: "Interrupt (Ctrl+C / SIGINT)",
    bytes: "\x03",
    appleKey: { type: "keystroke", value: "c", modifiers: ["control down"] },
  },
  ctrl_d: {
    description: "End of file (Ctrl+D / EOF)",
    bytes: "\x04",
    appleKey: { type: "keystroke", value: "d", modifiers: ["control down"] },
  },
  ctrl_z: {
    description: "Suspend foreground job (Ctrl+Z / SIGTSTP)",
    bytes: "\x1a",
    appleKey: { type: "keystroke", value: "z", modifiers: ["control down"] },
  },
  ctrl_l: {
    description: "Clear screen (Ctrl+L)",
    bytes: "\x0c",
    appleKey: { type: "keystroke", value: "l", modifiers: ["control down"] },
  },
  enter: {
    description: "Return / Enter",
    bytes: "\r",
    appleKey: { type: "keycode", value: 36, modifiers: [] },
  },
  escape: {
    description: "Escape",
    bytes: "\x1b",
    appleKey: { type: "keycode", value: 53, modifiers: [] },
  },
  tab: {
    description: "Tab",
    bytes: "\t",
    appleKey: { type: "keycode", value: 48, modifiers: [] },
  },
  up: {
    description: "Up arrow",
    bytes: "\x1b[A",
    appleKey: { type: "keycode", value: 126, modifiers: [] },
  },
  down: {
    description: "Down arrow",
    bytes: "\x1b[B",
    appleKey: { type: "keycode", value: 125, modifiers: [] },
  },
  left: {
    description: "Left arrow",
    bytes: "\x1b[D",
    appleKey: { type: "keycode", value: 123, modifiers: [] },
  },
  right: {
    description: "Right arrow",
    bytes: "\x1b[C",
    appleKey: { type: "keycode", value: 124, modifiers: [] },
  },
});

export const TERMINAL_KEY_NAMES = Object.freeze(Object.keys(TERMINAL_KEY_MAP));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isItermInstalled() {
  if (process.platform !== "darwin") return false;
  return (
    fs.existsSync("/Applications/iTerm.app") ||
    fs.existsSync(path.join(homeDir(), "Applications", "iTerm.app"))
  );
}

/**
 * Safely single-quote a string for POSIX/zsh shell arguments.
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the initial shell command combining optional cwd and command.
 */
export function buildInitialCommand({ cwd, command } = {}) {
  const parts = [];
  if (cwd && String(cwd).trim()) {
    parts.push(`cd ${shellQuote(String(cwd))}`);
  }
  if (command && String(command).trim()) {
    parts.push(String(command));
  }
  return parts.join(" && ");
}

/**
 * Parse a canonical session_id string into its structured target descriptor.
 * Supported formats:
 *   - "iterm2:<session_guid>"
 *   - "terminal:<window_id>:<tab_index>"
 *   - "tmux:<pane_id>"
 *   - "wezterm:<pane_id>"
 *   - "kitty:<window_id>"
 */
export function parseSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw new Error(
      'Invalid session_id: must be a non-empty string ("iterm2:<id>", "terminal:<window_id>:<tab_index>", "tmux:<pane_id>", "wezterm:<pane_id>", or "kitty:<window_id>").',
    );
  }
  const trimmed = sessionId.trim();
  if (trimmed.startsWith("iterm2:")) {
    const id = trimmed.slice("iterm2:".length).trim();
    if (!id) {
      throw new Error('Invalid iTerm2 session_id: missing session UUID after "iterm2:".');
    }
    return { app: "iterm2", id };
  }
  if (trimmed.startsWith("terminal:")) {
    const parts = trimmed.slice("terminal:".length).split(":");
    if (parts.length !== 2) {
      throw new Error('Invalid Terminal.app session_id: expected "terminal:<window_id>:<tab_index>".');
    }
    const windowId = Number(parts[0]);
    const tabIndex = Number(parts[1]);
    if (!Number.isInteger(windowId) || windowId <= 0 || !Number.isInteger(tabIndex) || tabIndex <= 0) {
      throw new Error('Invalid Terminal.app session_id: window_id and tab_index must be positive integers.');
    }
    return { app: "terminal", windowId, tabIndex };
  }
  if (trimmed.startsWith("tmux:")) {
    const id = trimmed.slice("tmux:".length).trim();
    if (!id) {
      throw new Error('Invalid tmux session_id: missing pane_id after "tmux:".');
    }
    return { app: "tmux", id };
  }
  if (trimmed.startsWith("wezterm:")) {
    const id = trimmed.slice("wezterm:".length).trim();
    if (!id) {
      throw new Error('Invalid WezTerm session_id: missing pane_id after "wezterm:".');
    }
    return { app: "wezterm", id };
  }
  if (trimmed.startsWith("kitty:")) {
    const id = trimmed.slice("kitty:".length).trim();
    if (!id) {
      throw new Error('Invalid Kitty session_id: missing window_id after "kitty:".');
    }
    return { app: "kitty", id };
  }
  throw new Error(
    `Unsupported session_id "${trimmed}". Expected "iterm2:<id>", "terminal:<window_id>:<tab_index>", "tmux:<pane_id>", "wezterm:<pane_id>", or "kitty:<window_id>".`,
  );
}

/**
 * Format a structured session descriptor back into a canonical session_id.
 */
export function formatSessionId({ app, id, windowId, tabIndex }) {
  if (app === "iterm2" || app === "tmux" || app === "wezterm" || app === "kitty") {
    if (!id) throw new Error(`Missing ${app} session id.`);
    return `${app}:${id}`;
  }
  if (app === "terminal") {
    if (!Number.isInteger(windowId) || windowId <= 0 || !Number.isInteger(tabIndex) || tabIndex <= 0) {
      throw new Error("Invalid Terminal.app windowId or tabIndex.");
    }
    return `terminal:${windowId}:${tabIndex}`;
  }
  throw new Error(`Unsupported terminal app: ${app}`);
}

/**
 * Resolve a named control/navigation key and repeat count into raw PTY bytes and AppleScript key metadata.
 */
export function getKeySequence(key, repeat = 1) {
  const entry = TERMINAL_KEY_MAP[key];
  if (!entry) {
    throw new Error(`Unsupported key "${key}". Supported keys: ${TERMINAL_KEY_NAMES.join(", ")}.`);
  }
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 50) {
    throw new Error("repeat must be an integer between 1 and 50.");
  }
  return {
    key,
    description: entry.description,
    bytes: entry.bytes,
    sequence: entry.bytes.repeat(repeat),
    repeat,
    appleKey: entry.appleKey,
  };
}

/**
 * Extract the tail N lines from terminal screen/history text.
 */
export function extractTailLines(rawText, { lines = 80, trimTrailingBlankLines = true } = {}) {
  const normalized = String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const split = normalized.length === 0 ? [] : normalized.split("\n");

  if (trimTrailingBlankLines) {
    while (split.length > 0 && split[split.length - 1].trim() === "") {
      split.pop();
    }
  }

  const totalLines = split.length;
  const maxLines = Math.max(1, Number.isInteger(lines) ? lines : 80);
  const sliced = totalLines > maxLines ? split.slice(-maxLines) : split;

  return {
    text: sliced.join("\n"),
    total_lines: totalLines,
    returned_lines: sliced.length,
    truncated: totalLines > sliced.length,
  };
}

/**
 * Determine which terminal app to use based on user preference and host state (iTerm2 prioritized by default).
 */
export function resolvePreferredApp({
  app = "auto",
  itermRunning = false,
  itermInstalled = false,
  terminalRunning = false,
} = {}) {
  if (app === "iterm2" || app === "terminal") {
    return app;
  }
  if (itermRunning) return "iterm2";
  if (itermInstalled) return "iterm2";
  if (terminalRunning) return "terminal";
  return "terminal";
}

/**
 * Validate and resolve a working directory path against MAC_MCP_ALLOWED_DIRS and verify it is an existing directory.
 */
export async function validateCwd(cwd) {
  const resolved = resolvePath(cwd);
  assertPathAllowed(resolved);
  const stat = await fsp.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${resolved}`);
  }
  return resolved;
}

/**
 * Produce actionable error messages for macOS Automation / Accessibility failures.
 */
export function formatOsascriptError(err, context = "terminal") {
  const raw = String(err?.message || err || "Unknown osascript error").trim();
  if (raw.includes("-1743") || /not authorized to send apple events/i.test(raw)) {
    return `${raw} (Grant Automation permission in macOS System Settings > Privacy & Security > Automation for ${context}.)`;
  }
  if (raw.includes("-1719") || /not allowed assistive access/i.test(raw) || /assistive/i.test(raw)) {
    return `${raw} (Grant Accessibility permission in macOS System Settings > Privacy & Security > Accessibility, or use iTerm2 which does not require Accessibility.)`;
  }
  if (/timed out/i.test(raw)) {
    return `${raw} (If a macOS Automation permission prompt appeared on screen for ${context}, click Allow and retry.)`;
  }
  return raw;
}

/**
 * Execute a JXA or AppleScript program via stdin with safe argv parameter passing (never interpolates user input into code).
 */
export function runOsascript(script, argv = [], { language = "javascript", timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const args = language === "javascript" ? ["-l", "JavaScript", "-", ...argv] : ["-", ...argv];
    const osaBin = resolveOsascript();
    if (!osaBin) {
      reject(new Error("osascript is only supported on macOS"));
      return;
    }
    const child = spawn(osaBin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`osascript timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(stderr.trim() || stdout.trim() || `osascript exited with code ${code}`));
        }
      }
    });

    child.stdin.write(script);
    child.stdin.end();
  });
}

async function runJxaJson(script, payload = {}, deps = {}, timeoutMs = 15_000) {
  const runner = deps.runOsascript || runOsascript;
  const { stdout } = await runner(script, [JSON.stringify(payload)], {
    language: "javascript",
    timeoutMs,
  });
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("osascript returned empty output.");
  }
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Failed to parse osascript JSON response: ${err.message} (raw: ${trimmed.slice(0, 200)})`);
  }
}

// ---------------------------------------------------------------------------
// JXA Scripts (all dynamic inputs come exclusively from JSON.parse(argv[0]))
// ---------------------------------------------------------------------------

const JXA_LIST_SESSIONS = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");
  const want = opts.app || "all";
  const sessions = [];
  const warnings = [];
  const running = { iterm2: false, terminal: false };

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  const iterm =
    safe(() => Application("com.googlecode.iterm2"), null) ||
    safe(() => Application("iTerm2"), null) ||
    safe(() => Application("iTerm"), null);
  running.iterm2 = iterm ? safe(() => Boolean(iterm.running()), false) : false;
  const term = safe(() => Application("Terminal"), null);
  running.terminal = term ? safe(() => Boolean(term.running()), false) : false;

  if ((want === "all" || want === "iterm2") && running.iterm2) {
    try {
      const wins = iterm.windows();
      const curWinId = wins.length > 0 ? safe(() => Number(iterm.currentWindow().id()), null) : null;
      for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const wid = Number(w.id());
        const wName = safe(() => String(w.name() || ""), "");
        const isFrontWin = curWinId !== null ? wid === curWinId : wi === 0;
        const winCurSessId = safe(() => String(w.currentSession().id()), null);
        const tabs = w.tabs();
        for (let ti = 0; ti < tabs.length; ti++) {
          const t = tabs[ti];
          const tabCurSessId = safe(() => String(t.currentSession().id()), null);
          const sessList = t.sessions();
          for (let si = 0; si < sessList.length; si++) {
            const s = sessList[si];
            const sid = String(s.id());
            const isSelectedInTab = sid === tabCurSessId;
            const isWinCurrent = sid === winCurSessId;
            sessions.push({
              app: "iterm2",
              session_id: "iterm2:" + sid,
              window_id: wid,
              window_index: wi + 1,
              tab_index: ti + 1,
              session_index: si + 1,
              title: safe(() => String(s.name() || wName || ""), wName),
              tty: safe(() => String(s.tty() || ""), ""),
              is_busy: safe(() => Boolean(s.isProcessing()), false),
              is_at_shell_prompt: safe(() => Boolean(s.isAtShellPrompt()), null),
              is_active: Boolean(isFrontWin && isWinCurrent),
              is_selected_in_tab: Boolean(isSelectedInTab),
              is_frontmost_window: Boolean(isFrontWin),
              rows: safe(() => Number(s.rows()), null),
              columns: safe(() => Number(s.columns()), null),
            });
          }
        }
      }
    } catch (err) {
      warnings.push("iTerm2: " + String(err.message || err));
    }
  }

  if ((want === "all" || want === "terminal") && running.terminal) {
    try {
      const wins = term.windows();
      for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const wid = Number(w.id());
        const wName = safe(() => String(w.name() || ""), "");
        const isFrontWin = safe(() => Boolean(w.frontmost()), wi === 0);
        const tabs = w.tabs();
        for (let ti = 0; ti < tabs.length; ti++) {
          const t = tabs[ti];
          const isSelected = safe(() => Boolean(t.selected()), false);
          const customTitle = safe(() => String(t.customTitle() || ""), "");
          sessions.push({
            app: "terminal",
            session_id: "terminal:" + wid + ":" + (ti + 1),
            window_id: wid,
            window_index: wi + 1,
            tab_index: ti + 1,
            session_index: 1,
            title: customTitle || wName,
            tty: safe(() => String(t.tty() || ""), ""),
            is_busy: safe(() => Boolean(t.busy()), false),
            processes: safe(() => {
              const p = t.processes();
              return Array.isArray(p) ? p.map(String) : [];
            }, []),
            is_active: Boolean(isFrontWin && isSelected),
            is_selected_in_tab: Boolean(isSelected),
            is_frontmost_window: Boolean(isFrontWin),
            rows: safe(() => Number(t.numberOfRows()), null),
            columns: safe(() => Number(t.numberOfColumns()), null),
          });
        }
      }
    } catch (err) {
      warnings.push("Terminal.app: " + String(err.message || err));
    }
  }

  return JSON.stringify({ running, count: sessions.length, sessions, warnings });
}
`;

const JXA_RUNNING_STATE = `
function run() {
  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }
  const iterm = Application("iTerm2");
  const term = Application("Terminal");
  return JSON.stringify({
    itermRunning: safe(() => Boolean(iterm.running()), false),
    terminalRunning: safe(() => Boolean(term.running()), false),
  });
}
`;

const JXA_OPEN_ITERM = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");
  const iterm = Application("iTerm2");
  iterm.includeStandardAdditions = true;

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function findById(targetId) {
    const wins = iterm.windows();
    for (let wi = 0; wi < wins.length; wi++) {
      const w = wins[wi];
      const tabs = w.tabs();
      for (let ti = 0; ti < tabs.length; ti++) {
        const t = tabs[ti];
        const sessList = t.sessions();
        for (let si = 0; si < sessList.length; si++) {
          const s = sessList[si];
          if (String(s.id()) === targetId) {
            return { win: w, tab: t, session: s, wi, ti, si };
          }
        }
      }
    }
    return null;
  }

  const mode = opts.mode || "tab";
  const wins = iterm.windows();
  let newSession = null;
  let targetWin = null;

  if (mode === "window" || wins.length === 0) {
    targetWin = iterm.createWindowWithDefaultProfile();
    newSession = targetWin.currentSession();
  } else if (mode === "tab") {
    if (opts.targetId) {
      const found = findById(opts.targetId);
      if (!found) throw new Error("Target iTerm2 session not found: iterm2:" + opts.targetId);
      targetWin = found.win;
    } else {
      targetWin = safe(() => iterm.currentWindow(), null) || wins[0];
    }
    const newTab = targetWin.createTabWithDefaultProfile();
    newSession = newTab.currentSession();
  } else if (mode === "split_vertical" || mode === "split_horizontal") {
    let baseSession = null;
    if (opts.targetId) {
      const found = findById(opts.targetId);
      if (!found) throw new Error("Target iTerm2 session not found: iterm2:" + opts.targetId);
      targetWin = found.win;
      baseSession = found.session;
    } else {
      targetWin = safe(() => iterm.currentWindow(), null) || wins[0];
      baseSession = targetWin.currentSession();
    }
    if (!baseSession) {
      throw new Error("No active iTerm2 session available to split.");
    }
    newSession =
      mode === "split_vertical"
        ? baseSession.splitVerticallyWithDefaultProfile()
        : baseSession.splitHorizontallyWithDefaultProfile();
  } else {
    throw new Error("Unsupported mode: " + mode);
  }

  if (opts.title) {
    safe(() => { newSession.name = String(opts.title); }, null);
  }

  if (opts.initialCommand) {
    newSession.write({ text: String(opts.initialCommand), newline: true });
  }

  if (opts.activate) {
    iterm.activate();
    if (targetWin) safe(() => targetWin.select(), null);
    safe(() => newSession.select(), null);
  }

  const newId = String(newSession.id());
  const located = findById(newId);
  return JSON.stringify({
    app: "iterm2",
    mode,
    session_id: "iterm2:" + newId,
    window_id: located ? Number(located.win.id()) : safe(() => Number(targetWin.id()), null),
    window_index: located ? located.wi + 1 : 1,
    tab_index: located ? located.ti + 1 : 1,
    session_index: located ? located.si + 1 : 1,
    title: safe(() => String(newSession.name() || ""), ""),
    tty: safe(() => String(newSession.tty() || ""), ""),
    is_busy: safe(() => Boolean(newSession.isProcessing()), false),
    activated: Boolean(opts.activate),
  });
}
`;

const JXA_OPEN_TERMINAL = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");
  const cur = Application.currentApplication();
  cur.includeStandardAdditions = true;
  const term = Application("Terminal");

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function findWindowById(windowId) {
    const wins = term.windows();
    for (let wi = 0; wi < wins.length; wi++) {
      if (Number(wins[wi].id()) === Number(windowId)) {
        return { win: wins[wi], wi };
      }
    }
    return null;
  }

  const mode = opts.mode || "tab";
  const wins = term.windows();
  let newTab = null;
  let targetWin = null;
  let tabIndex = 1;
  let winIndex = 1;

  if (mode === "window" || wins.length === 0) {
    newTab = term.doScript(opts.initialCommand ? String(opts.initialCommand) : "");
    const updatedWins = term.windows();
    targetWin = updatedWins[0];
    winIndex = 1;
    tabIndex = 1;
    if (targetWin) {
      const tabs = targetWin.tabs();
      const targetTty = safe(() => String(newTab.tty() || ""), "");
      for (let ti = 0; ti < tabs.length; ti++) {
        if (targetTty && safe(() => String(tabs[ti].tty() || ""), "") === targetTty) {
          tabIndex = ti + 1;
          break;
        }
      }
    }
  } else if (mode === "tab") {
    if (opts.targetWindowId) {
      const found = findWindowById(opts.targetWindowId);
      if (!found) throw new Error("Target Terminal.app window not found: " + opts.targetWindowId);
      targetWin = found.win;
      winIndex = found.wi + 1;
    } else {
      targetWin = wins[0];
      winIndex = 1;
    }
    const beforeCount = targetWin.tabs().length;
    term.activate();
    safe(() => { targetWin.frontmost = true; }, null);
    const se = Application("System Events");
    se.processes.byName("Terminal").frontmost = true;
    se.keystroke("t", { using: "command down" });

    for (let i = 0; i < 20; i++) {
      cur.delay(0.1);
      if (targetWin.tabs().length > beforeCount) break;
    }
    const afterTabs = targetWin.tabs();
    if (afterTabs.length <= beforeCount) {
      throw new Error("Failed to open a new Terminal.app tab via Cmd+T (check Accessibility permission or use mode='window').");
    }
    tabIndex = afterTabs.length;
    newTab = afterTabs[afterTabs.length - 1];
    if (opts.initialCommand) {
      term.doScript(String(opts.initialCommand), { in: newTab });
    }
  } else {
    throw new Error("Unsupported mode for Terminal.app: " + mode);
  }

  if (opts.title && newTab) {
    safe(() => {
      newTab.titleDisplaysCustomTitle = true;
      newTab.customTitle = String(opts.title);
    }, null);
  }

  if (opts.activate) {
    term.activate();
    if (targetWin) safe(() => { targetWin.frontmost = true; }, null);
    if (newTab) safe(() => { newTab.selected = true; }, null);
  }

  const wid = targetWin ? Number(targetWin.id()) : 1;
  return JSON.stringify({
    app: "terminal",
    mode,
    session_id: "terminal:" + wid + ":" + tabIndex,
    window_id: wid,
    window_index: winIndex,
    tab_index: tabIndex,
    session_index: 1,
    title: safe(() => String(newTab.customTitle() || (targetWin ? targetWin.name() : "") || ""), ""),
    tty: safe(() => String(newTab.tty() || ""), ""),
    is_busy: safe(() => Boolean(newTab.busy()), false),
    activated: Boolean(opts.activate),
  });
}
`;

const JXA_SEND_COMMAND = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");
  const text = String(opts.text ?? "");
  const newline = Boolean(opts.newline);
  const activate = Boolean(opts.activate);

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function resolveTarget() {
    if (opts.targetApp === "iterm2") return "iterm2";
    if (opts.targetApp === "terminal") return "terminal";
    const iterm = Application("iTerm2");
    if (safe(() => Boolean(iterm.running()) && iterm.windows().length > 0, false)) return "iterm2";
    const term = Application("Terminal");
    if (safe(() => Boolean(term.running()) && term.windows().length > 0, false)) return "terminal";
    throw new Error("No running terminal session found in iTerm2 or Terminal.app.");
  }

  const appName = resolveTarget();

  if (appName === "iterm2") {
    const iterm = Application("iTerm2");
    if (!safe(() => Boolean(iterm.running()), false)) {
      throw new Error("iTerm2 is not running.");
    }
    const wins = iterm.windows();
    if (wins.length === 0) throw new Error("iTerm2 has no open windows.");

    let targetWin = null;
    let targetSession = null;
    if (opts.targetId) {
      outer: for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const tabs = w.tabs();
        for (let ti = 0; ti < tabs.length; ti++) {
          const sessList = tabs[ti].sessions();
          for (let si = 0; si < sessList.length; si++) {
            if (String(sessList[si].id()) === opts.targetId) {
              targetWin = w;
              targetSession = sessList[si];
              break outer;
            }
          }
        }
      }
      if (!targetSession) throw new Error("iTerm2 session not found: iterm2:" + opts.targetId);
    } else {
      targetWin = safe(() => iterm.currentWindow(), null) || wins[0];
      targetSession = targetWin.currentSession();
      if (!targetSession) throw new Error("No active iTerm2 session found.");
    }

    targetSession.write({ text, newline });

    if (activate) {
      iterm.activate();
      safe(() => targetWin.select(), null);
      safe(() => targetSession.select(), null);
    }

    return JSON.stringify({
      app: "iterm2",
      session_id: "iterm2:" + String(targetSession.id()),
      title: safe(() => String(targetSession.name() || ""), ""),
      tty: safe(() => String(targetSession.tty() || ""), ""),
    });
  }

  const term = Application("Terminal");
  if (!safe(() => Boolean(term.running()), false)) {
    throw new Error("Terminal.app is not running.");
  }
  const wins = term.windows();
  if (wins.length === 0) throw new Error("Terminal.app has no open windows.");

  let targetWin = null;
  let targetTab = null;
  let tabIndex = 1;
  if (opts.targetWindowId) {
    for (let wi = 0; wi < wins.length; wi++) {
      if (Number(wins[wi].id()) === Number(opts.targetWindowId)) {
        targetWin = wins[wi];
        break;
      }
    }
    if (!targetWin) throw new Error("Terminal.app window not found: " + opts.targetWindowId);
    const tabs = targetWin.tabs();
    tabIndex = Number(opts.targetTabIndex || 1);
    if (tabIndex < 1 || tabIndex > tabs.length) {
      throw new Error("Terminal.app tab not found: terminal:" + opts.targetWindowId + ":" + tabIndex);
    }
    targetTab = tabs[tabIndex - 1];
  } else {
    targetWin = wins[0];
    const tabs = targetWin.tabs();
    tabIndex = 1;
    for (let ti = 0; ti < tabs.length; ti++) {
      if (safe(() => Boolean(tabs[ti].selected()), false)) {
        tabIndex = ti + 1;
        targetTab = tabs[ti];
        break;
      }
    }
    if (!targetTab) targetTab = tabs[0];
  }

  if (newline) {
    term.doScript(text, { in: targetTab });
    if (activate) {
      term.activate();
      safe(() => { targetWin.frontmost = true; }, null);
      safe(() => { targetTab.selected = true; }, null);
    }
  } else {
    const cur = Application.currentApplication();
    cur.includeStandardAdditions = true;
    term.activate();
    safe(() => { targetWin.frontmost = true; }, null);
    safe(() => { targetTab.selected = true; }, null);
    cur.delay(0.05);
    const se = Application("System Events");
    se.keystroke(text);
  }

  const wid = Number(targetWin.id());
  return JSON.stringify({
    app: "terminal",
    session_id: "terminal:" + wid + ":" + tabIndex,
    title: safe(() => String(targetTab.customTitle() || targetWin.name() || ""), ""),
    tty: safe(() => String(targetTab.tty() || ""), ""),
  });
}
`;

const JXA_SEND_KEY = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");
  const activate = Boolean(opts.activate);
  const repeat = Number(opts.repeat || 1);
  const sequence = String(opts.sequence || "");
  const appleKey = opts.appleKey || {};

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function resolveTarget() {
    if (opts.targetApp === "iterm2") return "iterm2";
    if (opts.targetApp === "terminal") return "terminal";
    const iterm = Application("iTerm2");
    if (safe(() => Boolean(iterm.running()) && iterm.windows().length > 0, false)) return "iterm2";
    const term = Application("Terminal");
    if (safe(() => Boolean(term.running()) && term.windows().length > 0, false)) return "terminal";
    throw new Error("No running terminal session found in iTerm2 or Terminal.app.");
  }

  const appName = resolveTarget();

  if (appName === "iterm2") {
    const iterm = Application("iTerm2");
    if (!safe(() => Boolean(iterm.running()), false)) {
      throw new Error("iTerm2 is not running.");
    }
    const wins = iterm.windows();
    if (wins.length === 0) throw new Error("iTerm2 has no open windows.");

    let targetWin = null;
    let targetSession = null;
    if (opts.targetId) {
      outer: for (let wi = 0; wi < wins.length; wi++) {
        const w = wins[wi];
        const tabs = w.tabs();
        for (let ti = 0; ti < tabs.length; ti++) {
          const sessList = tabs[ti].sessions();
          for (let si = 0; si < sessList.length; si++) {
            if (String(sessList[si].id()) === opts.targetId) {
              targetWin = w;
              targetSession = sessList[si];
              break outer;
            }
          }
        }
      }
      if (!targetSession) throw new Error("iTerm2 session not found: iterm2:" + opts.targetId);
    } else {
      targetWin = safe(() => iterm.currentWindow(), null) || wins[0];
      targetSession = targetWin.currentSession();
      if (!targetSession) throw new Error("No active iTerm2 session found.");
    }

    targetSession.write({ text: sequence, newline: false });

    if (activate) {
      iterm.activate();
      safe(() => targetWin.select(), null);
      safe(() => targetSession.select(), null);
    }

    return JSON.stringify({
      app: "iterm2",
      session_id: "iterm2:" + String(targetSession.id()),
      title: safe(() => String(targetSession.name() || ""), ""),
      tty: safe(() => String(targetSession.tty() || ""), ""),
    });
  }

  const term = Application("Terminal");
  if (!safe(() => Boolean(term.running()), false)) {
    throw new Error("Terminal.app is not running.");
  }
  const wins = term.windows();
  if (wins.length === 0) throw new Error("Terminal.app has no open windows.");

  let targetWin = null;
  let targetTab = null;
  let tabIndex = 1;
  if (opts.targetWindowId) {
    for (let wi = 0; wi < wins.length; wi++) {
      if (Number(wins[wi].id()) === Number(opts.targetWindowId)) {
        targetWin = wins[wi];
        break;
      }
    }
    if (!targetWin) throw new Error("Terminal.app window not found: " + opts.targetWindowId);
    const tabs = targetWin.tabs();
    tabIndex = Number(opts.targetTabIndex || 1);
    if (tabIndex < 1 || tabIndex > tabs.length) {
      throw new Error("Terminal.app tab not found: terminal:" + opts.targetWindowId + ":" + tabIndex);
    }
    targetTab = tabs[tabIndex - 1];
  } else {
    targetWin = wins[0];
    const tabs = targetWin.tabs();
    tabIndex = 1;
    for (let ti = 0; ti < tabs.length; ti++) {
      if (safe(() => Boolean(tabs[ti].selected()), false)) {
        tabIndex = ti + 1;
        targetTab = tabs[ti];
        break;
      }
    }
    if (!targetTab) targetTab = tabs[0];
  }

  if (opts.key === "enter") {
    for (let i = 0; i < repeat; i++) {
      term.doScript("", { in: targetTab });
    }
    if (activate) {
      term.activate();
      safe(() => { targetWin.frontmost = true; }, null);
      safe(() => { targetTab.selected = true; }, null);
    }
  } else {
    const cur = Application.currentApplication();
    cur.includeStandardAdditions = true;
    term.activate();
    safe(() => { targetWin.frontmost = true; }, null);
    safe(() => { targetTab.selected = true; }, null);
    cur.delay(0.05);
    const se = Application("System Events");
    const mods = Array.isArray(appleKey.modifiers) && appleKey.modifiers.length > 0 ? { using: appleKey.modifiers } : {};
    for (let i = 0; i < repeat; i++) {
      if (appleKey.type === "keystroke") {
        se.keystroke(String(appleKey.value), mods);
      } else {
        se.keyCode(Number(appleKey.value), mods);
      }
      if (i + 1 < repeat) cur.delay(0.02);
    }
  }

  const wid = Number(targetWin.id());
  return JSON.stringify({
    app: "terminal",
    session_id: "terminal:" + wid + ":" + tabIndex,
    title: safe(() => String(targetTab.customTitle() || targetWin.name() || ""), ""),
    tty: safe(() => String(targetTab.tty() || ""), ""),
  });
}
`;

const JXA_READ_OUTPUT = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");
  const source = opts.source || "history";

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  function resolveTarget() {
    if (opts.targetApp === "iterm2") return "iterm2";
    if (opts.targetApp === "terminal") return "terminal";
    const iterm = Application("iTerm2");
    if (safe(() => Boolean(iterm.running()) && iterm.windows().length > 0, false)) return "iterm2";
    const term = Application("Terminal");
    if (safe(() => Boolean(term.running()) && term.windows().length > 0, false)) return "terminal";
    throw new Error("No running terminal session found in iTerm2 or Terminal.app.");
  }

  const appName = resolveTarget();

  if (appName === "iterm2") {
    const iterm = Application("iTerm2");
    if (!safe(() => Boolean(iterm.running()), false)) {
      throw new Error("iTerm2 is not running.");
    }
    const wins = iterm.windows();
    if (wins.length === 0) throw new Error("iTerm2 has no open windows.");

    let targetSession = null;
    if (opts.targetId) {
      outer: for (let wi = 0; wi < wins.length; wi++) {
        const tabs = wins[wi].tabs();
        for (let ti = 0; ti < tabs.length; ti++) {
          const sessList = tabs[ti].sessions();
          for (let si = 0; si < sessList.length; si++) {
            if (String(sessList[si].id()) === opts.targetId) {
              targetSession = sessList[si];
              break outer;
            }
          }
        }
      }
      if (!targetSession) throw new Error("iTerm2 session not found: iterm2:" + opts.targetId);
    } else {
      const targetWin = safe(() => iterm.currentWindow(), null) || wins[0];
      targetSession = targetWin.currentSession();
      if (!targetSession) throw new Error("No active iTerm2 session found.");
    }

    const raw = safe(() => String(targetSession.contents() || ""), "");
    const rows = safe(() => Number(targetSession.rows()), null);
    return JSON.stringify({
      app: "iterm2",
      session_id: "iterm2:" + String(targetSession.id()),
      title: safe(() => String(targetSession.name() || ""), ""),
      tty: safe(() => String(targetSession.tty() || ""), ""),
      is_busy: safe(() => Boolean(targetSession.isProcessing()), false),
      rows,
      raw,
    });
  }

  const term = Application("Terminal");
  if (!safe(() => Boolean(term.running()), false)) {
    throw new Error("Terminal.app is not running.");
  }
  const wins = term.windows();
  if (wins.length === 0) throw new Error("Terminal.app has no open windows.");

  let targetWin = null;
  let targetTab = null;
  let tabIndex = 1;
  if (opts.targetWindowId) {
    for (let wi = 0; wi < wins.length; wi++) {
      if (Number(wins[wi].id()) === Number(opts.targetWindowId)) {
        targetWin = wins[wi];
        break;
      }
    }
    if (!targetWin) throw new Error("Terminal.app window not found: " + opts.targetWindowId);
    const tabs = targetWin.tabs();
    tabIndex = Number(opts.targetTabIndex || 1);
    if (tabIndex < 1 || tabIndex > tabs.length) {
      throw new Error("Terminal.app tab not found: terminal:" + opts.targetWindowId + ":" + tabIndex);
    }
    targetTab = tabs[tabIndex - 1];
  } else {
    targetWin = wins[0];
    const tabs = targetWin.tabs();
    tabIndex = 1;
    for (let ti = 0; ti < tabs.length; ti++) {
      if (safe(() => Boolean(tabs[ti].selected()), false)) {
        tabIndex = ti + 1;
        targetTab = tabs[ti];
        break;
      }
    }
    if (!targetTab) targetTab = tabs[0];
  }

  const raw =
    source === "screen"
      ? safe(() => String(targetTab.contents() || ""), "")
      : safe(() => String(targetTab.history() || ""), "");
  const rows = safe(() => Number(targetTab.numberOfRows()), null);
  const wid = Number(targetWin.id());

  return JSON.stringify({
    app: "terminal",
    session_id: "terminal:" + wid + ":" + tabIndex,
    title: safe(() => String(targetTab.customTitle() || targetWin.name() || ""), ""),
    tty: safe(() => String(targetTab.tty() || ""), ""),
    is_busy: safe(() => Boolean(targetTab.busy()), false),
    rows,
    raw,
  });
}
`;

const JXA_CLOSE_SESSION = `
function run(argv) {
  const opts = JSON.parse(argv[0] || "{}");

  function safe(fn, fallback) {
    try { return fn(); } catch (e) { return fallback; }
  }

  if (opts.targetApp === "iterm2") {
    const iterm = Application("iTerm2");
    if (!safe(() => Boolean(iterm.running()), false)) {
      throw new Error("iTerm2 is not running.");
    }
    const wins = iterm.windows();
    let targetSession = null;
    outer: for (let wi = 0; wi < wins.length; wi++) {
      const tabs = wins[wi].tabs();
      for (let ti = 0; ti < tabs.length; ti++) {
        const sessList = tabs[ti].sessions();
        for (let si = 0; si < sessList.length; si++) {
          if (String(sessList[si].id()) === opts.targetId) {
            targetSession = sessList[si];
            break outer;
          }
        }
      }
    }
    if (!targetSession) {
      throw new Error("iTerm2 session not found: iterm2:" + opts.targetId);
    }
    const title = safe(() => String(targetSession.name() || ""), "");
    const tty = safe(() => String(targetSession.tty() || ""), "");
    targetSession.close();
    return JSON.stringify({
      closed: true,
      app: "iterm2",
      session_id: "iterm2:" + opts.targetId,
      title,
      tty,
    });
  }

  const term = Application("Terminal");
  if (!safe(() => Boolean(term.running()), false)) {
    throw new Error("Terminal.app is not running.");
  }
  const wins = term.windows();
  let targetWin = null;
  for (let wi = 0; wi < wins.length; wi++) {
    if (Number(wins[wi].id()) === Number(opts.targetWindowId)) {
      targetWin = wins[wi];
      break;
    }
  }
  if (!targetWin) {
    throw new Error("Terminal.app window not found: " + opts.targetWindowId);
  }
  const tabs = targetWin.tabs();
  const tabIndex = Number(opts.targetTabIndex || 1);
  if (tabIndex < 1 || tabIndex > tabs.length) {
    throw new Error("Terminal.app tab not found: terminal:" + opts.targetWindowId + ":" + tabIndex);
  }
  const targetTab = tabs[tabIndex - 1];
  const title = safe(() => String(targetTab.customTitle() || targetWin.name() || ""), "");
  const tty = safe(() => String(targetTab.tty() || ""), "");

  if (tabs.length === 1) {
    targetWin.close({ saving: "no" });
  } else {
    const cur = Application.currentApplication();
    cur.includeStandardAdditions = true;
    term.activate();
    safe(() => { targetWin.frontmost = true; }, null);
    safe(() => { targetTab.selected = true; }, null);
    cur.delay(0.05);
    const se = Application("System Events");
    se.keystroke("w", { using: "command down" });
  }

  return JSON.stringify({
    closed: true,
    app: "terminal",
    session_id: "terminal:" + opts.targetWindowId + ":" + tabIndex,
    title,
    tty,
  });
}
`;

// ---------------------------------------------------------------------------
// Core Operations (exported for direct unit / integration testing)
// ---------------------------------------------------------------------------

const CLI_TERMINAL_APPS = new Set(["tmux", "wezterm", "kitty"]);

function resolveTargetDescriptor(sessionId, app = "auto") {
  if (sessionId) {
    const parsed = parseSessionId(sessionId);
    if (app && app !== "auto" && app !== parsed.app) {
      throw new Error(`session_id "${sessionId}" belongs to "${parsed.app}", which conflicts with app="${app}".`);
    }
    return parsed;
  }
  if (app === "iterm2" || app === "terminal" || CLI_TERMINAL_APPS.has(app)) {
    return { app };
  }
  return { app: "auto" };
}

export async function listTerminalSessions({ app = "all" } = {}, deps = {}) {
  const wantJxa = app === "all" || app === "iterm2" || app === "terminal";
  const wantTmux = app === "all" || app === "tmux";
  const wantWezterm = app === "all" || app === "wezterm";
  const wantKitty = app === "all" || app === "kitty";

  const warnings = [];
  const running = {
    iterm2: false,
    terminal: false,
    tmux: false,
    wezterm: false,
    kitty: false,
  };
  let sessions = [];

  if (wantJxa) {
    const jxaFilter = app === "iterm2" || app === "terminal" ? app : "all";
    const data = await runJxaJson(JXA_LIST_SESSIONS, { app: jxaFilter }, deps);
    if (Array.isArray(data.warnings)) warnings.push(...data.warnings);
    running.iterm2 = Boolean(data.running?.iterm2);
    running.terminal = Boolean(data.running?.terminal);
    if (Array.isArray(data.sessions)) sessions.push(...data.sessions);
  }

  const cliPromises = [];
  if (wantTmux) {
    cliPromises.push(
      listTmuxSessions(deps)
        .then((r) => {
          running.tmux = Boolean(r.running);
          sessions.push(...r.sessions);
        })
        .catch((err) => {
          if (app === "tmux") throw err;
          warnings.push(`tmux: ${err.message}`);
        }),
    );
  }
  if (wantWezterm) {
    cliPromises.push(
      listWeztermSessions(deps)
        .then((r) => {
          running.wezterm = Boolean(r.running);
          sessions.push(...r.sessions);
        })
        .catch((err) => {
          if (app === "wezterm") throw err;
          warnings.push(`wezterm: ${err.message}`);
        }),
    );
  }
  if (wantKitty) {
    cliPromises.push(
      listKittySessions(deps)
        .then((r) => {
          running.kitty = Boolean(r.running);
          sessions.push(...r.sessions);
        })
        .catch((err) => {
          if (app === "kitty") throw err;
          warnings.push(`kitty: ${err.message}`);
        }),
    );
  }

  await Promise.all(cliPromises);

  if (warnings.length > 0 && sessions.length === 0) {
    const requestedRunning =
      (app === "all" && (running.iterm2 || running.terminal)) ||
      (app === "iterm2" && running.iterm2) ||
      (app === "terminal" && running.terminal);
    if (requestedRunning) {
      throw new Error(warnings.join("; "));
    }
  }
  return {
    running,
    count: sessions.length,
    sessions,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function openTerminalSession(
  {
    app = "auto",
    mode = "tab",
    target_session_id,
    cwd,
    command,
    title,
    activate = false,
  } = {},
  deps = {},
) {
  let resolvedCwd = null;
  if (cwd !== undefined && cwd !== "") {
    resolvedCwd = await validateCwd(cwd);
  }

  let parsedTarget = null;
  let targetApp = app;
  if (target_session_id) {
    parsedTarget = parseSessionId(target_session_id);
    if (app !== "auto" && app !== parsedTarget.app) {
      throw new Error(
        `target_session_id "${target_session_id}" belongs to "${parsedTarget.app}", which conflicts with app="${app}".`,
      );
    }
    targetApp = parsedTarget.app;
  } else if (app === "auto") {
    const state = await runJxaJson(JXA_RUNNING_STATE, {}, deps);
    const checkInstalled = deps.isItermInstalled || isItermInstalled;
    targetApp = resolvePreferredApp({
      app: "auto",
      itermRunning: Boolean(state.itermRunning),
      itermInstalled: Boolean(checkInstalled()),
      terminalRunning: Boolean(state.terminalRunning),
    });
  }

  if (targetApp === "terminal" && (mode === "split_vertical" || mode === "split_horizontal")) {
    throw new Error(
      `Mode "${mode}" is only supported in iTerm2, tmux, WezTerm, or Kitty — not macOS Terminal.app. Use mode="tab" or mode="window", or switch to app="iterm2" / "tmux".`,
    );
  }

  if (targetApp === "tmux") {
    const res = await openTmuxSession(
      { mode, targetId: parsedTarget?.id || null, cwd: resolvedCwd, command, title },
      deps,
    );
    return { ...res, ...(resolvedCwd ? { cwd: resolvedCwd } : {}) };
  }
  if (targetApp === "wezterm") {
    const res = await openWeztermSession(
      { mode, targetId: parsedTarget?.id || null, cwd: resolvedCwd, command },
      deps,
    );
    return { ...res, ...(resolvedCwd ? { cwd: resolvedCwd } : {}) };
  }
  if (targetApp === "kitty") {
    const res = await openKittySession({ mode, cwd: resolvedCwd, command, title }, deps);
    return { ...res, ...(resolvedCwd ? { cwd: resolvedCwd } : {}) };
  }

  const initialCommand = buildInitialCommand({ cwd: resolvedCwd, command });

  if (targetApp === "iterm2") {
    const result = await runJxaJson(
      JXA_OPEN_ITERM,
      {
        mode,
        targetId: parsedTarget?.id || null,
        initialCommand: initialCommand || null,
        title: title || null,
        activate: Boolean(activate),
      },
      deps,
    );
    return {
      ...result,
      ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      ...(initialCommand ? { initial_command: initialCommand } : {}),
    };
  }

  const result = await runJxaJson(
    JXA_OPEN_TERMINAL,
    {
      mode,
      targetWindowId: parsedTarget?.windowId || null,
      initialCommand: initialCommand || null,
      title: title || null,
      activate: Boolean(activate),
    },
    deps,
  );
  return {
    ...result,
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    ...(initialCommand ? { initial_command: initialCommand } : {}),
  };
}

export async function readTerminalOutput(
  {
    session_id,
    app = "auto",
    source = "history",
    lines = 80,
    trim_trailing_blank_lines = true,
  } = {},
  deps = {},
) {
  const target = resolveTargetDescriptor(session_id, app);
  let data;
  if (target.app === "tmux") {
    data = await readTmuxOutput({ targetId: target.id || null, source }, deps);
  } else if (target.app === "wezterm") {
    data = await readWeztermOutput({ targetId: target.id || null, source }, deps);
  } else if (target.app === "kitty") {
    data = await readKittyOutput({ targetId: target.id || null, source }, deps);
  } else {
    data = await runJxaJson(
      JXA_READ_OUTPUT,
      {
        targetApp: target.app,
        targetId: target.id || null,
        targetWindowId: target.windowId || null,
        targetTabIndex: target.tabIndex || null,
        source,
      },
      deps,
    );
  }

  let rawForSlice = data.raw ?? "";
  if (data.app === "iterm2" && source === "screen" && Number.isInteger(data.rows) && data.rows > 0) {
    const screenSlice = extractTailLines(rawForSlice, {
      lines: data.rows,
      trimTrailingBlankLines: trim_trailing_blank_lines,
    });
    rawForSlice = screenSlice.text;
  }

  const extracted = extractTailLines(rawForSlice, {
    lines,
    trimTrailingBlankLines: trim_trailing_blank_lines,
  });

  return {
    app: data.app,
    session_id: data.session_id,
    title: data.title,
    tty: data.tty,
    is_busy: data.is_busy,
    source,
    total_lines: extracted.total_lines,
    returned_lines: extracted.returned_lines,
    truncated: extracted.truncated,
    output: truncateText(extracted.text),
  };
}

export async function sendTerminalCommand(
  {
    text,
    session_id,
    app = "auto",
    newline = true,
    activate = false,
    wait_ms = 0,
    output_lines = 40,
  } = {},
  deps = {},
) {
  if (typeof text !== "string") {
    throw new Error("text must be a string.");
  }
  if (text.length === 0 && !newline) {
    throw new Error("text cannot be empty when newline is false.");
  }

  const target = resolveTargetDescriptor(session_id, app);
  let sent;
  if (target.app === "tmux") {
    sent = await sendTmuxCommand({ targetId: target.id || null, text, newline: Boolean(newline) }, deps);
  } else if (target.app === "wezterm") {
    sent = await sendWeztermCommand({ targetId: target.id || null, text, newline: Boolean(newline) }, deps);
  } else if (target.app === "kitty") {
    sent = await sendKittyCommand({ targetId: target.id || null, text, newline: Boolean(newline) }, deps);
  } else {
    sent = await runJxaJson(
      JXA_SEND_COMMAND,
      {
        targetApp: target.app,
        targetId: target.id || null,
        targetWindowId: target.windowId || null,
        targetTabIndex: target.tabIndex || null,
        text,
        newline: Boolean(newline),
        activate: Boolean(activate),
      },
      deps,
    );
  }

  const response = {
    app: sent.app,
    session_id: sent.session_id,
    title: sent.title,
    tty: sent.tty,
    sent_bytes: Buffer.byteLength(text, "utf8"),
    newline: Boolean(newline),
    waited_ms: wait_ms,
  };

  if (wait_ms > 0) {
    const sleeper = deps.sleep || sleep;
    await sleeper(wait_ms);
    const readBack = await readTerminalOutput(
      {
        session_id: sent.session_id,
        source: "history",
        lines: output_lines,
        trim_trailing_blank_lines: true,
      },
      deps,
    );
    response.output = readBack.output;
    response.returned_lines = readBack.returned_lines;
    response.total_lines = readBack.total_lines;
    response.is_busy = readBack.is_busy;
  }

  return response;
}

export async function sendTerminalKey(
  {
    key,
    repeat = 1,
    session_id,
    app = "auto",
    activate = false,
    wait_ms = 0,
    output_lines = 40,
  } = {},
  deps = {},
) {
  const seq = getKeySequence(key, repeat);
  const target = resolveTargetDescriptor(session_id, app);
  let sent;
  if (target.app === "tmux") {
    sent = await sendTmuxKey({ targetId: target.id || null, key: seq.key, repeat: seq.repeat }, deps);
  } else if (target.app === "wezterm") {
    sent = await sendWeztermKey({ targetId: target.id || null, sequence: seq.sequence }, deps);
  } else if (target.app === "kitty") {
    sent = await sendKittyKey({ targetId: target.id || null, sequence: seq.sequence }, deps);
  } else {
    sent = await runJxaJson(
      JXA_SEND_KEY,
      {
        targetApp: target.app,
        targetId: target.id || null,
        targetWindowId: target.windowId || null,
        targetTabIndex: target.tabIndex || null,
        key: seq.key,
        repeat: seq.repeat,
        sequence: seq.sequence,
        appleKey: seq.appleKey,
        activate: Boolean(activate),
      },
      deps,
    );
  }

  const response = {
    app: sent.app,
    session_id: sent.session_id,
    title: sent.title,
    tty: sent.tty,
    key: seq.key,
    description: seq.description,
    repeat: seq.repeat,
    waited_ms: wait_ms,
  };

  if (wait_ms > 0) {
    const sleeper = deps.sleep || sleep;
    await sleeper(wait_ms);
    const readBack = await readTerminalOutput(
      {
        session_id: sent.session_id,
        source: "history",
        lines: output_lines,
        trim_trailing_blank_lines: true,
      },
      deps,
    );
    response.output = readBack.output;
    response.returned_lines = readBack.returned_lines;
    response.total_lines = readBack.total_lines;
    response.is_busy = readBack.is_busy;
  }

  return response;
}

export async function closeTerminalSession({ session_id } = {}, deps = {}) {
  const parsed = parseSessionId(session_id);
  if (parsed.app === "tmux") {
    return closeTmuxSession({ targetId: parsed.id }, deps);
  }
  if (parsed.app === "wezterm") {
    return closeWeztermSession({ targetId: parsed.id }, deps);
  }
  if (parsed.app === "kitty") {
    return closeKittySession({ targetId: parsed.id }, deps);
  }
  return runJxaJson(
    JXA_CLOSE_SESSION,
    {
      targetApp: parsed.app,
      targetId: parsed.id || null,
      targetWindowId: parsed.windowId || null,
      targetTabIndex: parsed.tabIndex || null,
    },
    deps,
  );
}

// ---------------------------------------------------------------------------
// MCP Tool Registration
// ---------------------------------------------------------------------------

const TERMINAL_APP_LIST_ENUM = ["all", "iterm2", "terminal", "tmux", "wezterm", "kitty"];
const TERMINAL_APP_TARGET_ENUM = ["auto", "iterm2", "terminal", "tmux", "wezterm", "kitty"];

export function registerTerminalTools(server) {
  server.tool(
    "list_terminal_sessions",
    "List all open windows, tabs, and sessions across running iTerm2, macOS Terminal.app, tmux (universal for Ghostty/Warp/Alacritty/etc.), WezTerm, and Kitty instances (including session_id, title, tty, busy state, and active state).",
    {
      app: z
        .enum(TERMINAL_APP_LIST_ENUM)
        .optional()
        .default("all")
        .describe("Terminal backend filter: 'all' (default), 'iterm2', 'terminal', 'tmux', 'wezterm', or 'kitty'"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ app }) => {
      try {
        const res = await listTerminalSessions({ app });
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error listing terminal sessions: ${formatOsascriptError(err, app)}`, true);
      }
    },
  );

  server.tool(
    "open_terminal_session",
    "Open a new terminal window, tab, or split pane (split_vertical / split_horizontal) in iTerm2, macOS Terminal.app, tmux, WezTerm, or Kitty, with optional working directory, initial command, custom title, and foreground activation. Defaults to iTerm2 (priority) or macOS Terminal.app.",
    {
      app: z
        .enum(TERMINAL_APP_TARGET_ENUM)
        .optional()
        .default("auto")
        .describe("Terminal backend: 'auto' (default, prefers iTerm2), 'iterm2', 'terminal', 'tmux', 'wezterm', or 'kitty'"),
      mode: z
        .enum(["tab", "window", "split_vertical", "split_horizontal"])
        .optional()
        .default("tab")
        .describe("Creation mode: 'tab' (default), 'window', or 'split_vertical' / 'split_horizontal' (iTerm2/tmux/WezTerm/Kitty)"),
      target_session_id: z
        .string()
        .optional()
        .describe("Optional existing session_id to open a tab in its window or split from"),
      cwd: z
        .string()
        .optional()
        .describe("Optional initial working directory (must exist and satisfy MAC_MCP_ALLOWED_DIRS)"),
      command: z
        .string()
        .optional()
        .describe("Optional initial shell command to run inside the opened interactive session"),
      title: z.string().optional().describe("Optional custom title for the new session/tab"),
      activate: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, bring the terminal app and new session to the foreground (default: false)"),
    },
    OPEN_ANNOTATIONS,
    async ({ app, mode, target_session_id, cwd, command, title, activate }) => {
      try {
        const res = await openTerminalSession({
          app,
          mode,
          target_session_id,
          cwd,
          command,
          title,
          activate,
        });
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error opening terminal session: ${formatOsascriptError(err, app)}`, true);
      }
    },
  );

  server.tool(
    "send_terminal_command",
    "Send a command or text into a specific terminal session (by session_id) or the currently active terminal session across iTerm2, Terminal.app, tmux, WezTerm, or Kitty. Supports controlling Enter/newline and optionally waiting to return the latest tail output.",
    {
      text: z.string().describe("Command or text to write to the terminal session"),
      session_id: z
        .string()
        .optional()
        .describe("Target session_id (e.g. 'iterm2:<uuid>', 'terminal:<win>:<tab>', 'tmux:%0', 'wezterm:0', or 'kitty:1'). Omit for active session."),
      app: z
        .enum(TERMINAL_APP_TARGET_ENUM)
        .optional()
        .default("auto")
        .describe("Terminal backend when session_id is omitted ('auto' prefers running iTerm2, then Terminal.app)"),
      newline: z
        .boolean()
        .optional()
        .default(true)
        .describe("Whether to append Enter/newline after text (default: true)"),
      activate: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, activate and focus the target terminal session (default: false)"),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(30_000)
        .optional()
        .default(0)
        .describe("Optional milliseconds to wait after sending before returning tail output (0-30000, default: 0)"),
      output_lines: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .default(40)
        .describe("Number of tail output lines to include when wait_ms > 0 (default: 40)"),
    },
    COMMAND_ANNOTATIONS,
    async ({ text, session_id, app, newline, activate, wait_ms, output_lines }) => {
      try {
        const res = await sendTerminalCommand({
          text,
          session_id,
          app,
          newline,
          activate,
          wait_ms,
          output_lines,
        });
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error sending terminal command: ${formatOsascriptError(err, session_id || app)}`, true);
      }
    },
  );

  server.tool(
    "send_terminal_key",
    "Send a common control key or arrow key (ctrl_c, ctrl_d, ctrl_z, ctrl_l, enter, escape, tab, up, down, left, right) to a specific or active terminal session across iTerm2, Terminal.app, tmux, WezTerm, or Kitty.",
    {
      key: z
        .enum(["ctrl_c", "ctrl_d", "ctrl_z", "ctrl_l", "enter", "escape", "tab", "up", "down", "left", "right"])
        .describe("Control or navigation key to send"),
      repeat: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .default(1)
        .describe("Number of times to send the key (1-50, default: 1)"),
      session_id: z
        .string()
        .optional()
        .describe("Target session_id. Omit for the currently active terminal session."),
      app: z
        .enum(TERMINAL_APP_TARGET_ENUM)
        .optional()
        .default("auto")
        .describe("Terminal backend when session_id is omitted ('auto' prefers running iTerm2, then Terminal.app)"),
      activate: z
        .boolean()
        .optional()
        .default(false)
        .describe("If true, activate and focus the target terminal session (default: false)"),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(15_000)
        .optional()
        .default(0)
        .describe("Optional milliseconds to wait after sending key before returning tail output (0-15000, default: 0)"),
      output_lines: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .default(40)
        .describe("Number of tail output lines to include when wait_ms > 0 (default: 40)"),
    },
    COMMAND_ANNOTATIONS,
    async ({ key, repeat, session_id, app, activate, wait_ms, output_lines }) => {
      try {
        const res = await sendTerminalKey({
          key,
          repeat,
          session_id,
          app,
          activate,
          wait_ms,
          output_lines,
        });
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error sending terminal key: ${formatOsascriptError(err, session_id || app)}`, true);
      }
    },
  );

  server.tool(
    "read_terminal_output",
    "Read visible screen contents or scrollback history (tail N lines) from a specific or currently active terminal session across iTerm2, Terminal.app, tmux, WezTerm, or Kitty.",
    {
      session_id: z
        .string()
        .optional()
        .describe("Target session_id. Omit to read from the currently active terminal session."),
      app: z
        .enum(TERMINAL_APP_TARGET_ENUM)
        .optional()
        .default("auto")
        .describe("Terminal backend when session_id is omitted ('auto' prefers running iTerm2, then Terminal.app)"),
      source: z
        .enum(["history", "screen"])
        .optional()
        .default("history")
        .describe("Read 'history' (scrollback + visible screen, default) or 'screen' (visible viewport)"),
      lines: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .default(80)
        .describe("Number of tail lines to return (1-2000, default: 80)"),
      trim_trailing_blank_lines: z
        .boolean()
        .optional()
        .default(true)
        .describe("Strip trailing empty padding rows from terminal output (default: true)"),
    },
    READ_ONLY_ANNOTATIONS,
    async ({ session_id, app, source, lines, trim_trailing_blank_lines }) => {
      try {
        const res = await readTerminalOutput({
          session_id,
          app,
          source,
          lines,
          trim_trailing_blank_lines,
        });
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error reading terminal output: ${formatOsascriptError(err, session_id || app)}`, true);
      }
    },
  );

  server.tool(
    "close_terminal_session",
    "Close a specific terminal session, tab, or pane by its session_id (supports iTerm2, Terminal.app, tmux, WezTerm, and Kitty).",
    {
      session_id: z
        .string()
        .min(1)
        .describe("Required session_id to close (e.g. 'iterm2:<uuid>', 'terminal:<win>:<tab>', 'tmux:%0', 'wezterm:0', or 'kitty:1')"),
    },
    CLOSE_ANNOTATIONS,
    async ({ session_id }) => {
      try {
        const res = await closeTerminalSession({ session_id });
        return textResult(JSON.stringify(res, null, 2));
      } catch (err) {
        return textResult(`Error closing terminal session: ${formatOsascriptError(err, session_id)}`, true);
      }
    },
  );
}
