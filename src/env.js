import { homeDir } from "./platform.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ENV_PATH = path.resolve(__dirname, "..", ".env");
const USER_ENV_PATH = path.join(homeDir(), ".gemini-cooperation", ".env");

/**
 * Load key=value pairs from a `.env` file into `process.env`
 * without overwriting variables already provided by the parent environment.
 */
export function loadDotEnv(envPath = REPO_ENV_PATH) {
  try {
    if (!fs.existsSync(envPath)) return { loaded: false, count: 0 };
    const raw = fs.readFileSync(envPath, "utf8");
    let count = 0;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const cleaned = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
      const eqIdx = cleaned.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = cleaned.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (Object.prototype.hasOwnProperty.call(process.env, key) && process.env[key] !== "") {
        continue;
      }
      let val = cleaned.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      } else {
        // Strip unquoted trailing inline comments (" # ...")
        const hashIdx = val.indexOf(" #");
        if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
      }
      process.env[key] = val;
      count += 1;
    }
    return { loaded: true, count, path: envPath };
  } catch {
    return { loaded: false, count: 0 };
  }
}

if (process.env.GEMINI_COOPERATION_ENV_FILE) {
  loadDotEnv(process.env.GEMINI_COOPERATION_ENV_FILE);
} else {
  loadDotEnv(USER_ENV_PATH);
  loadDotEnv(REPO_ENV_PATH);
}
