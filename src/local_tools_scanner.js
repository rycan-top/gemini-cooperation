// Single source of truth for scanning locally installed AI CLIs and desktop apps.
// Shared by both the Quota panel (src/cooperation/providers.js) and the MCP
// Multi-Agent Dispatch panel (src/tools/local_agents.js) so both surfaces always
// observe the exact same installed tools regardless of whether the server was
// started from an interactive shell or a macOS .app / LaunchAgent.
import fs from "node:fs";
import path from "node:path";
import { homeDir } from "./platform.js";

export function pathExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p);
  } catch {
    return false;
  }
}

// Candidate binary names filtered by platform: never surface Windows
// .cmd/.exe names on macOS/Linux, and never bare `cmd` on Windows (which
// would collide with C:\Windows\System32\cmd.exe).
export function platformBinNames(binNamesOrPreset, platform = process.platform) {
  const rawNames = Array.isArray(binNamesOrPreset)
    ? binNamesOrPreset
    : (binNamesOrPreset?.binNames || []);
  const unixOnly = Array.isArray(binNamesOrPreset)
    ? []
    : (binNamesOrPreset?.unixOnlyBinNames || []);
  if (platform === "win32") {
    const names = rawNames.filter((n) => String(n).toLowerCase() !== "cmd");
    return names.flatMap((n) => [`${n}.cmd`, `${n}.exe`, n]);
  }
  const combined = [...rawNames, ...unixOnly];
  return combined.filter((n) => !/\.(cmd|exe|bat)$/i.test(n));
}

export function getPrimaryBinaryDirs(
  home,
  { envPath = process.env.PATH, systemDirs = null, platform = process.platform, env = process.env } = {},
) {
  const isWin = platform === "win32";
  const delim = isWin ? ";" : ":";
  const effSystemDirs = systemDirs !== null
    ? systemDirs
    : (isWin
        ? [
            env?.APPDATA ? path.join(env.APPDATA, "npm") : path.join(home, "AppData", "Roaming", "npm"),
            env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links") : path.join(home, "AppData", "Local", "Microsoft", "WinGet", "Links"),
          ]
        : ["/opt/homebrew/bin", "/usr/local/bin"]);

  const userToolDirs = isWin
    ? [
        path.join(home, ".local", "bin"),
        path.join(home, ".opencode", "bin"),
        path.join(home, ".npm-global", "bin"),
        path.join(home, ".bun", "bin"),
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".opencode", "bin"),
        path.join(home, ".npm-global", "bin"),
        path.join(home, ".bun", "bin"),
        path.join(home, ".volta", "bin"),
        path.join(home, ".cargo", "bin"),
        path.join(home, ".grok", "bin"),
        path.join(home, "bin"),
        ...(platform === "darwin"
          ? [path.join(home, "Library", "pnpm")]
          : [path.join(home, ".local", "share", "pnpm")]),
      ];

  const rawPath = envPath !== undefined && envPath !== null
    ? envPath
    : (env?.PATH || env?.Path || "");
  const dirs = [
    ...userToolDirs,
    ...effSystemDirs,
    ...String(rawPath || "").split(delim).filter(Boolean),
  ];
  return [...new Set(dirs)];
}

export function getNvmFallbackDirs(home, excludeSet = new Set()) {
  const dirs = [];
  try {
    const nvmRoot = path.join(home, ".nvm", "versions", "node");
    const versions = fs.readdirSync(nvmRoot).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }),
    );
    for (const v of versions) {
      const binDir = path.join(nvmRoot, v, "bin");
      if (!excludeSet.has(binDir)) dirs.push(binDir);
    }
  } catch {}
  return dirs;
}

export function findCliBinary(
  binNamesOrPreset,
  { home = homeDir(), platform = process.platform, envPath, systemDirs = null, env = process.env } = {},
) {
  const resolvedEnvPath = envPath !== undefined ? envPath : (env?.PATH || env?.Path || "");
  const primary = getPrimaryBinaryDirs(home, { envPath: resolvedEnvPath, systemDirs, platform, env });
  const primarySet = new Set(primary);
  const fallback = platform === "win32" ? [] : getNvmFallbackDirs(home, primarySet);
  const names = platformBinNames(binNamesOrPreset, platform);
  const accessMode = platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK;

  for (const name of names) {
    if (path.isAbsolute(name)) {
      try {
        fs.accessSync(name, accessMode);
        return { binary: name, source: "path" };
      } catch {
        continue;
      }
    }
    for (const dir of primary) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, accessMode);
        return { binary: full, source: "path" };
      } catch {}
    }
  }

  for (const name of names) {
    if (path.isAbsolute(name)) continue;
    for (const dir of fallback) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, accessMode);
        return { binary: full, source: "nvm_fallback" };
      } catch {}
    }
  }
  return null;
}

export function findDesktopBundle(
  { bundleNames = [], winExePaths = [] } = {},
  { home = homeDir(), appRoots = null, platform = process.platform, env = process.env } = {},
) {
  if (platform === "win32") {
    const roots = appRoots || [
      path.join(home, "AppData", "Local", "Programs"),
      path.join(home, "AppData", "Local"),
      env?.ProgramFiles || process.env.ProgramFiles || "C:\\Program Files",
    ];
    for (const rel of winExePaths) {
      for (const root of roots) {
        const full = path.join(root, ...rel.split("/"));
        try {
          if (fs.statSync(full).isFile()) return full;
        } catch {}
      }
    }
    return null;
  }
  const roots = appRoots || ["/Applications", path.join(home, "Applications")];
  for (const name of bundleNames) {
    for (const root of roots) {
      const full = path.join(root, name);
      try {
        if (fs.statSync(full).isDirectory()) return full;
      } catch {}
    }
  }
  return null;
}
