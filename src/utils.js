import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendAuditLog, emitToolEvent, emitWorkspaceChange, redactSecrets } from "./audit.js";
import { currentCaller, callerLabel } from "./caller_context.js";
import { expandTilde, homeDir, splitPathList } from "./platform.js";

/**
 * Expand leading ~ to the user's home directory and resolve to an absolute path.
 */
export function resolvePath(inputPath) {
  if (!inputPath || typeof inputPath !== "string") {
    throw new Error("Path must be a non-empty string.");
  }
  return path.resolve(expandTilde(inputPath));
}

/**
 * Resolve symlinks on an existing path, or on its nearest existing ancestor
 * when the target file/directory has not been created yet.
 */
export function resolveRealPathOrAncestor(targetPath) {
  const normalized = path.resolve(targetPath);
  const missingSegments = [];
  let current = normalized;

  while (true) {
    try {
      const real = fs.realpathSync(current);
      return missingSegments.length > 0
        ? path.join(real, ...missingSegments.reverse())
        : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return normalized;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

const SENSITIVE_DIR_RELATIVE = [
  ".ssh",
  ".gnupg",
  path.join("Library", "Keychains"),
  path.join("Library", "Cookies"),
];

const SENSITIVE_FILE_RELATIVE = [
  path.join(".aws", "credentials"),
  path.join(".netrc"),
  path.join(".npmrc"),
];

const WINDOWS_BROWSER_PROFILE_ROOTS = [
  path.join("AppData", "Local", "Google", "Chrome", "User Data"),
  path.join("AppData", "Local", "Google", "Chrome Beta", "User Data"),
  path.join("AppData", "Local", "Chromium", "User Data"),
  path.join("AppData", "Local", "BraveSoftware", "Brave-Browser", "User Data"),
  path.join("AppData", "Local", "Microsoft", "Edge", "User Data"),
  path.join("AppData", "Roaming", "Mozilla", "Firefox"),
];

const BROWSER_PROFILE_ROOTS = [
  path.join("Library", "Application Support", "Google", "Chrome"),
  path.join("Library", "Application Support", "Google", "Chrome Beta"),
  path.join("Library", "Application Support", "Chromium"),
  path.join("Library", "Application Support", "Arc"),
  path.join("Library", "Application Support", "BraveSoftware"),
  path.join("Library", "Application Support", "Microsoft Edge"),
  path.join("Library", "Application Support", "Firefox"),
  path.join("Library", "Safari"),
];

const SENSITIVE_BROWSER_FILENAMES = new Set([
  "cookies",
  "cookies-journal",
  "cookies.binarycookies",
  "login data",
  "login data for account",
  "web data",
  "local state",
  "key4.db",
  "logins.json",
  "cookies.sqlite",
]);

function isUnderPath(target, root) {
  if (process.platform === "win32") {
    const t = target.toLowerCase();
    const r = root.toLowerCase();
    return t === r || t.startsWith(r + path.sep);
  }
  return target === root || target.startsWith(root + path.sep);
}

/**
 * Check whether a resolved real path points into a high-sensitivity local credential/keychain/browser store.
 */
export function getSensitivePathReason(resolvedPath) {
  const realTarget = resolveRealPathOrAncestor(resolvedPath);
  const home = resolveRealPathOrAncestor(homeDir());

  for (const rel of SENSITIVE_DIR_RELATIVE) {
    const abs = path.join(home, rel);
    if (isUnderPath(realTarget, abs)) {
      return `Protected sensitive directory (~/${rel})`;
    }
  }
  for (const rel of SENSITIVE_FILE_RELATIVE) {
    const abs = path.join(home, rel);
    if (realTarget === abs) {
      return `Protected credential file (~/${rel})`;
    }
  }
  const baseLower = path.basename(realTarget).toLowerCase();
  if (SENSITIVE_BROWSER_FILENAMES.has(baseLower)) {
    for (const relRoot of [...BROWSER_PROFILE_ROOTS, ...WINDOWS_BROWSER_PROFILE_ROOTS]) {
      const absRoot = path.join(home, relRoot);
      if (isUnderPath(realTarget, absRoot)) {
        return `Protected browser credential/cookie store (~/${relRoot})`;
      }
    }
  }
  return null;
}

/**
 * Optionally enforce MAC_MCP_ALLOWED_DIRS (path-list separated absolute prefixes:
 * ":" on POSIX, ";" on Windows so drive letters survive),
 * and ALWAYS enforce sensitive-path denylist + dangling-symlink protection
 * (unless MAC_MCP_ALLOW_SENSITIVE_PATHS=1 is explicitly set).
 */
export function assertPathAllowed(resolvedPath) {
  // Detect dangling symlink pointing to a blocked or sensitive target
  let symlinkTarget = null;
  try {
    const lst = fs.lstatSync(resolvedPath);
    if (lst.isSymbolicLink()) {
      try {
        fs.statSync(resolvedPath);
      } catch {
        const rawLink = fs.readlinkSync(resolvedPath);
        symlinkTarget = path.resolve(path.dirname(resolvedPath), rawLink);
        throw new Error(`Access denied: "${resolvedPath}" is a dangling symlink (target: "${symlinkTarget}").`);
      }
    }
  } catch (err) {
    if (err?.message?.startsWith("Access denied:")) throw err;
    // path does not exist yet — normal for write_file
  }

  const allowSensitive = ["1", "true", "yes"].includes(
    (process.env.MAC_MCP_ALLOW_SENSITIVE_PATHS || "").trim().toLowerCase(),
  );
  if (!allowSensitive) {
    const sensitiveReason = getSensitivePathReason(resolvedPath);
    if (sensitiveReason) {
      throw new Error(`Access denied: "${resolvedPath}" blocked by sensitive path shield (${sensitiveReason}).`);
    }
  }

  const raw = process.env.MAC_MCP_ALLOWED_DIRS?.trim();
  if (!raw) return;

  const realTarget = resolveRealPathOrAncestor(resolvedPath);
  const allowedRoots = splitPathList(raw)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolveRealPathOrAncestor(resolvePath(entry)));

  const isAllowed = allowedRoots.some((root) => isUnderPath(realTarget, root));

  if (!isAllowed) {
    throw new Error(
      `Access denied: "${resolvedPath}" (real path: "${realTarget}") is outside MAC_MCP_ALLOWED_DIRS (${allowedRoots.join(", ")}).`,
    );
  }
}

/**
 * Truncate large strings safely so tool responses stay bounded.
 */
export function truncateText(text, maxChars = 100_000) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return text;
  }
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n...[truncated ${omitted} characters]`;
}

/**
 * Standard MCP text result helper with automatic secret redaction.
 */
export function textResult(text, isError = false) {
  const safeText = typeof text === "string" ? redactSecrets(text) : text;
  return {
    content: [{ type: "text", text: safeText }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Wrap a tool handler so every invocation is recorded to the JSONL audit log.
 */
const MUTATING_FILE_TOOLS = new Set(["write_file", "edit_file", "rollback_file", "apply_patch"]);

function measureToolResultChars(result) {
  if (!result || !Array.isArray(result.content)) return 0;
  let total = 0;
  for (const part of result.content) {
    if (typeof part?.text === "string") total += part.text.length;
    else if (typeof part?.data === "string") total += part.data.length;
  }
  return total;
}

function extractToolErrorSummary(result) {
  const raw = result?.content?.find((p) => typeof p?.text === "string" && p.text.trim())?.text || "";
  if (!raw) return "tool returned isError=true";
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const picked =
        parsed?.error ||
        parsed?.message ||
        parsed?.stderr ||
        (Array.isArray(parsed?.steps)
          ? parsed.steps.find((s) => s && (s.ok === false || s.error))?.error
          : "") ||
        "";
      if (picked) {
        const clean = redactSecrets(String(picked)).replace(/\s+/g, " ").trim();
        return clean.slice(0, 260);
      }
    } catch {}
  }
  return redactSecrets(trimmed).replace(/\s+/g, " ").slice(0, 260);
}

export function withAudit(toolName, handler) {
  return async (args, extra) => {
    const start = Date.now();
    const eventId = `${start}-${Math.random().toString(36).slice(2, 7)}`;
    const caller = currentCaller();
    const callerName = callerLabel(caller);
    emitToolEvent({ id: eventId, tool: toolName, args, status: "running", elapsed_ms: 0, caller: callerName, client_id: caller.clientId || null });
    try {
      const result = await handler(args, extra);
      const durationMs = Date.now() - start;
      const responseChars = measureToolResultChars(result);
      const ok = !result?.isError;
      const errorSummary = ok ? undefined : extractToolErrorSummary(result);
      appendAuditLog({
        tool: toolName,
        args,
        ok,
        durationMs,
        response_chars: responseChars,
        caller: callerName,
        caller_detail: caller.detail || null,
        client_id: caller.clientId || null,
        ...(errorSummary ? { error: errorSummary } : {}),
      });
      emitToolEvent({
        id: eventId,
        tool: toolName,
        args,
        caller: callerName,
        caller_detail: caller.detail || null,
        client_id: caller.clientId || null,
        status: ok ? "ok" : "error",
        elapsed_ms: durationMs,
        response_chars: responseChars,
        error: ok ? null : (errorSummary || null),
      });
      if (ok && MUTATING_FILE_TOOLS.has(toolName)) {
        emitWorkspaceChange({ tool: toolName, path: args?.path || "" });
      }
      return result;
    } catch (err) {
      const durationMs = Date.now() - start;
      appendAuditLog({
        tool: toolName,
        args,
        ok: false,
        durationMs,
        caller: callerName,
        caller_detail: caller.detail || null,
        client_id: caller.clientId || null,
        error: err?.message || String(err),
      });
      emitToolEvent({
        id: eventId,
        tool: toolName,
        args,
        caller: callerName,
        caller_detail: caller.detail || null,
        client_id: caller.clientId || null,
        status: "error",
        elapsed_ms: durationMs,
        error: err?.message || String(err),
      });
      throw err;
    }
  };
}
