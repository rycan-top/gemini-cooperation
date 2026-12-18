import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TMUX_KEY_MAP = Object.freeze({
  ctrl_c: "C-c",
  ctrl_d: "C-d",
  ctrl_z: "C-z",
  ctrl_l: "C-l",
  enter: "Enter",
  escape: "Escape",
  tab: "Tab",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
});

function buildEnv() {
  const extra = process.platform === "win32"
    ? []
    : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const cur = process.env.PATH || "";
  return {
    ...process.env,
    PATH: [cur, ...extra].filter(Boolean).join(process.platform === "win32" ? ";" : ":"),
  };
}

export async function defaultRunCli(bin, args, { stdin, timeoutMs = 10_000 } = {}) {
  if (stdin !== undefined) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        env: buildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          const msg = stderr.trim() || stdout.trim() || `${bin} exited with code ${code}`;
          const err = new Error(msg);
          err.code = code;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      });

      child.stdin.end(stdin, "utf8");
    });
  }

  const { stdout, stderr } = await execFileAsync(bin, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: buildEnv(),
  });
  return { stdout: stdout || "", stderr: stderr || "" };
}

function getRunner(deps) {
  return deps?.runCli || defaultRunCli;
}

// ---------------------------------------------------------------------------
// tmux adapter
// ---------------------------------------------------------------------------

export async function listTmuxSessions(deps = {}) {
  const runCli = getRunner(deps);
  try {
    const fmt = [
      "#{pane_id}",
      "#{session_name}",
      "#{window_index}",
      "#{window_name}",
      "#{pane_title}",
      "#{pane_tty}",
      "#{pane_active}",
      "#{pane_current_command}",
    ].join("\t");
    const { stdout } = await runCli("tmux", ["list-panes", "-a", "-F", fmt]);
    const lines = stdout.split("\n").map((l) => l.trimEnd()).filter(Boolean);
    const sessions = lines.map((line) => {
      const [paneId, sessionName, winIdx, winName, paneTitle, tty, active, currentCmd] = line.split("\t");
      return {
        app: "tmux",
        session_id: `tmux:${paneId}`,
        pane_id: paneId,
        tmux_session: sessionName || "",
        window_index: Number(winIdx) || 0,
        title: paneTitle || winName || sessionName || paneId,
        tty: tty || "",
        is_active: active === "1",
        is_busy: Boolean(currentCmd && !["zsh", "bash", "sh", "fish"].includes(currentCmd)),
        current_command: currentCmd || "",
      };
    });
    return { running: sessions.length > 0, sessions };
  } catch (err) {
    const msg = String(err?.message || "");
    if (
      err?.code === "ENOENT" ||
      /no server running/i.test(msg) ||
      /failed to connect to server/i.test(msg) ||
      /no such file or directory/i.test(msg)
    ) {
      return { running: false, sessions: [] };
    }
    throw err;
  }
}

export async function openTmuxSession({ mode = "tab", targetId, cwd, command, title } = {}, deps = {}) {
  const runCli = getRunner(deps);
  const existing = await listTmuxSessions(deps).catch(() => ({ running: false, sessions: [] }));

  let args;
  if (!existing.running || mode === "window") {
    args = ["new-session", "-d", "-P", "-F", "#{pane_id}"];
    if (cwd) args.push("-c", cwd);
  } else if (mode === "split_vertical" || mode === "split_horizontal") {
    args = ["split-window", mode === "split_vertical" ? "-h" : "-v", "-P", "-F", "#{pane_id}"];
    if (targetId) args.push("-t", targetId);
    if (cwd) args.push("-c", cwd);
  } else {
    args = ["new-window", "-P", "-F", "#{pane_id}"];
    if (targetId) args.push("-t", targetId);
    if (cwd) args.push("-c", cwd);
    if (title) args.push("-n", title);
  }

  const { stdout } = await runCli("tmux", args);
  const paneId = stdout.trim().split("\n")[0]?.trim();
  if (!paneId) {
    throw new Error("tmux did not return a new pane_id.");
  }

  if (title) {
    await runCli("tmux", ["select-pane", "-t", paneId, "-T", title]).catch(() => {});
  }
  if (command && String(command).trim()) {
    await runCli("tmux", ["send-keys", "-t", paneId, "-l", "--", String(command)]);
    await runCli("tmux", ["send-keys", "-t", paneId, "Enter"]);
  }

  return {
    app: "tmux",
    session_id: `tmux:${paneId}`,
    pane_id: paneId,
    mode,
    title: title || paneId,
  };
}

export async function readTmuxOutput({ targetId, source = "history" } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let paneId = targetId;
  if (!paneId) {
    const listed = await listTmuxSessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running tmux panes found.");
    paneId = active.pane_id;
  }

  const args = ["capture-pane", "-p", "-t", paneId];
  if (source === "history") {
    args.push("-S", "-2000");
  }
  const { stdout } = await runCli("tmux", args);
  return {
    app: "tmux",
    session_id: `tmux:${paneId}`,
    title: paneId,
    tty: "",
    is_busy: false,
    raw: stdout,
  };
}

export async function sendTmuxCommand({ targetId, text, newline = true } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let paneId = targetId;
  if (!paneId) {
    const listed = await listTmuxSessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running tmux panes found.");
    paneId = active.pane_id;
  }

  if (text.length > 0) {
    await runCli("tmux", ["send-keys", "-t", paneId, "-l", "--", text]);
  }
  if (newline) {
    await runCli("tmux", ["send-keys", "-t", paneId, "Enter"]);
  }
  return {
    app: "tmux",
    session_id: `tmux:${paneId}`,
    title: paneId,
    tty: "",
  };
}

export async function sendTmuxKey({ targetId, key, repeat = 1 } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let paneId = targetId;
  if (!paneId) {
    const listed = await listTmuxSessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running tmux panes found.");
    paneId = active.pane_id;
  }

  const tmuxKey = TMUX_KEY_MAP[key];
  if (!tmuxKey) {
    throw new Error(`Unsupported tmux key: ${key}`);
  }
  const keys = Array.from({ length: repeat }, () => tmuxKey);
  await runCli("tmux", ["send-keys", "-t", paneId, ...keys]);
  return {
    app: "tmux",
    session_id: `tmux:${paneId}`,
    title: paneId,
    tty: "",
  };
}

export async function closeTmuxSession({ targetId }, deps = {}) {
  const runCli = getRunner(deps);
  await runCli("tmux", ["kill-pane", "-t", targetId]);
  return {
    app: "tmux",
    session_id: `tmux:${targetId}`,
    closed: true,
  };
}

// ---------------------------------------------------------------------------
// WezTerm CLI adapter
// ---------------------------------------------------------------------------

export async function listWeztermSessions(deps = {}) {
  const runCli = getRunner(deps);
  try {
    const { stdout } = await runCli("wezterm", ["cli", "list", "--format", "json"]);
    const parsed = JSON.parse(stdout || "[]");
    const arr = Array.isArray(parsed) ? parsed : [];
    const sessions = arr.map((item) => ({
      app: "wezterm",
      session_id: `wezterm:${item.pane_id}`,
      pane_id: String(item.pane_id),
      window_id: item.window_id,
      tab_id: item.tab_id,
      title: item.title || item.tab_title || `pane-${item.pane_id}`,
      tty: item.tty_name || "",
      cwd: item.cwd || "",
      is_active: Boolean(item.is_active),
      is_busy: false,
    }));
    return { running: sessions.length > 0, sessions };
  } catch (err) {
    const msg = String(err?.message || "");
    if (
      err?.code === "ENOENT" ||
      /no such file or directory/i.test(msg) ||
      /failed to connect/i.test(msg) ||
      /unable to find/i.test(msg)
    ) {
      return { running: false, sessions: [] };
    }
    throw err;
  }
}

export async function openWeztermSession({ mode = "tab", targetId, cwd, command } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let args;
  if (mode === "split_vertical" || mode === "split_horizontal") {
    args = ["cli", "split-pane", mode === "split_vertical" ? "--right" : "--bottom"];
    if (targetId) args.push("--pane-id", String(targetId));
    if (cwd) args.push("--cwd", cwd);
  } else {
    args = ["cli", "spawn"];
    if (mode === "window") args.push("--new-window");
    if (cwd) args.push("--cwd", cwd);
  }

  const { stdout } = await runCli("wezterm", args);
  const paneId = stdout.trim().split(/\s+/)[0];
  if (!paneId) {
    throw new Error("wezterm cli did not return a pane_id.");
  }

  if (command && String(command).trim()) {
    await runCli("wezterm", ["cli", "send-text", "--pane-id", paneId, "--no-paste"], {
      stdin: `${command}\r`,
    });
  }

  return {
    app: "wezterm",
    session_id: `wezterm:${paneId}`,
    pane_id: paneId,
    mode,
  };
}

export async function readWeztermOutput({ targetId, source = "history" } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let paneId = targetId;
  if (!paneId) {
    const listed = await listWeztermSessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running WezTerm panes found.");
    paneId = active.pane_id;
  }

  const args = ["cli", "get-text", "--pane-id", String(paneId)];
  if (source === "history") {
    args.push("--start-line", "-2000");
  }
  const { stdout } = await runCli("wezterm", args);
  return {
    app: "wezterm",
    session_id: `wezterm:${paneId}`,
    title: `wezterm:${paneId}`,
    tty: "",
    is_busy: false,
    raw: stdout,
  };
}

export async function sendWeztermCommand({ targetId, text, newline = true } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let paneId = targetId;
  if (!paneId) {
    const listed = await listWeztermSessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running WezTerm panes found.");
    paneId = active.pane_id;
  }

  const payload = newline ? `${text}\r` : text;
  await runCli("wezterm", ["cli", "send-text", "--pane-id", String(paneId), "--no-paste"], {
    stdin: payload,
  });
  return {
    app: "wezterm",
    session_id: `wezterm:${paneId}`,
    title: `wezterm:${paneId}`,
    tty: "",
  };
}

export async function sendWeztermKey({ targetId, sequence } = {}, deps = {}) {
  return sendWeztermCommand({ targetId, text: sequence, newline: false }, deps);
}

export async function closeWeztermSession({ targetId }, deps = {}) {
  const runCli = getRunner(deps);
  await runCli("wezterm", ["cli", "kill-pane", "--pane-id", String(targetId)]);
  return {
    app: "wezterm",
    session_id: `wezterm:${targetId}`,
    closed: true,
  };
}

// ---------------------------------------------------------------------------
// Kitty remote-control CLI adapter
// ---------------------------------------------------------------------------

export async function listKittySessions(deps = {}) {
  const runCli = getRunner(deps);
  try {
    const { stdout } = await runCli("kitty", ["@", "ls"]);
    const osWindows = JSON.parse(stdout || "[]");
    const sessions = [];
    for (const osWin of Array.isArray(osWindows) ? osWindows : []) {
      for (const tab of Array.isArray(osWin.tabs) ? osWin.tabs : []) {
        for (const win of Array.isArray(tab.windows) ? tab.windows : []) {
          sessions.push({
            app: "kitty",
            session_id: `kitty:${win.id}`,
            window_id: String(win.id),
            title: win.title || tab.title || `kitty-${win.id}`,
            tty: win.pid ? `pid:${win.pid}` : "",
            cwd: win.cwd || "",
            is_active: Boolean(win.is_focused || (osWin.is_focused && tab.is_focused && win.is_active)),
            is_busy: Array.isArray(win.foreground_processes) && win.foreground_processes.length > 1,
          });
        }
      }
    }
    return { running: sessions.length > 0, sessions };
  } catch (err) {
    const msg = String(err?.message || "");
    if (
      err?.code === "ENOENT" ||
      /no such file or directory/i.test(msg) ||
      /remote control is disabled/i.test(msg) ||
      /failed to connect/i.test(msg) ||
      /not running inside kitty/i.test(msg)
    ) {
      return { running: false, sessions: [] };
    }
    throw err;
  }
}

export async function openKittySession({ mode = "tab", cwd, command, title } = {}, deps = {}) {
  const runCli = getRunner(deps);
  const typeArg = mode === "window" ? "os-window" : mode === "tab" ? "tab" : "window";
  const args = ["@", "launch", `--type=${typeArg}`];
  if (cwd) args.push("--cwd", cwd);
  if (title) args.push("--title", title);

  const { stdout } = await runCli("kitty", args);
  const winId = stdout.trim().split(/\s+/)[0];
  if (!winId) {
    throw new Error("kitty @ launch did not return a window id.");
  }

  if (command && String(command).trim()) {
    await runCli("kitty", ["@", "send-text", "--match", `id:${winId}`, "--stdin"], {
      stdin: `${command}\r`,
    });
  }

  return {
    app: "kitty",
    session_id: `kitty:${winId}`,
    window_id: winId,
    mode,
    title: title || `kitty:${winId}`,
  };
}

export async function readKittyOutput({ targetId, source = "history" } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let winId = targetId;
  if (!winId) {
    const listed = await listKittySessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running Kitty windows found.");
    winId = active.window_id;
  }

  const extent = source === "screen" ? "screen" : "all";
  const { stdout } = await runCli("kitty", ["@", "get-text", "--match", `id:${winId}`, "--extent", extent]);
  return {
    app: "kitty",
    session_id: `kitty:${winId}`,
    title: `kitty:${winId}`,
    tty: "",
    is_busy: false,
    raw: stdout,
  };
}

export async function sendKittyCommand({ targetId, text, newline = true } = {}, deps = {}) {
  const runCli = getRunner(deps);
  let winId = targetId;
  if (!winId) {
    const listed = await listKittySessions(deps);
    const active = listed.sessions.find((s) => s.is_active) || listed.sessions[0];
    if (!active) throw new Error("No running Kitty windows found.");
    winId = active.window_id;
  }

  const payload = newline ? `${text}\r` : text;
  await runCli("kitty", ["@", "send-text", "--match", `id:${winId}`, "--stdin"], {
    stdin: payload,
  });
  return {
    app: "kitty",
    session_id: `kitty:${winId}`,
    title: `kitty:${winId}`,
    tty: "",
  };
}

export async function sendKittyKey({ targetId, sequence } = {}, deps = {}) {
  return sendKittyCommand({ targetId, text: sequence, newline: false }, deps);
}

export async function closeKittySession({ targetId }, deps = {}) {
  const runCli = getRunner(deps);
  await runCli("kitty", ["@", "close-window", "--match", `id:${targetId}`]);
  return {
    app: "kitty",
    session_id: `kitty:${targetId}`,
    closed: true,
  };
}
