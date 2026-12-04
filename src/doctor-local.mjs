// Shared by the standalone checkout doctor and the installed triage command.
// Checking resolution does not execute optional third-party packages.
import { statSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// Both commands use these probes. Triage renders the live probes as skipped
// and can run the module-resolution and read-only cache checks locally.
export const liveDoctorChecks = {
  network: { name: "network", reason: "requires a live request" },
  listingDrift: { name: "parser-drift", reason: "requires a live request" },
  elementsDrift: { name: "parser-drift-elements", reason: "requires a live request" },
  chromium: { name: "playwright-chromium", reason: "requires launching Chromium" },
  boot: { name: "boot", reason: "requires starting the stdio server" },
};

export const doctorModules = { playwright: "playwright", ffmpeg: "ffmpeg-static" };

export function checkOptionalModule(name) {
  try {
    require.resolve(name);
    return { name, ok: true, detail: "module resolvable" };
  } catch {
    return { name, ok: false, detail: "module not resolvable" };
  }
}

// A missing DB is normal on a new install. A failed read or old mtime is evidence.
export function checkCacheFile(path, readSites) {
  try {
    if (!statSync(dirname(path)).isDirectory()) {
      return { name: "cache", ok: false, detail: "cache path is not a directory", state: "unreadable" };
    }
    const stat = statSync(path);
    if (!stat.isFile()) return { name: "cache", ok: false, detail: "cache DB is not a regular file", state: "unreadable" };
    readSites();
    const days = Math.floor((Date.now() - stat.mtimeMs) / 86_400_000);
    return {
      name: "cache", ok: days < 30, state: "readable",
      detail: days < 30 ? `cache DB alive (modified ${days}d ago)` : `cache DB stale (${days}d old)`,
    };
  } catch (error) {
    if (error.code === "ENOENT") {
      return { name: "cache", ok: true, detail: "no cache DB yet", state: "missing" };
    }
    return { name: "cache", ok: false, detail: diagnosticError(error), state: "unreadable" };
  }
}

// Error messages can embed page text, URLs, SQLite identifiers and credentials.
// Copy only known diagnostic phrases, never arbitrary substrings from the message.
export function diagnosticError(error) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  /** @type {Array<[RegExp, string]>} */
  const known = [
    [/file is not a database|database disk image is malformed/i, "invalid or corrupt SQLite database"],
    [/database.*locked|SQLITE_BUSY/i, "SQLite database is locked"],
    [/no such table|no such column/i, "cache schema is incomplete"],
    [/ENOTDIR/i, "cache path is not a directory"],
    [/unable to open database file/i, "unable to open database file"],
    [/EACCES|EPERM|permission denied/i, "permission denied"],
    [/read-only cache has an uncheckpointed WAL/i, "read-only cache has an uncheckpointed WAL"],
    [/parsed 0 categories/i, "parsed 0 categories"],
    [/parsed 0 site cards/i, "parsed 0 site cards"],
    [/timeout|timed out/i, "request timed out"],
    [/blocked|challenge/i, "request blocked"],
    [/fetch failed/i, "fetch failed"],
    [/invalid index timestamps|JSON at position|in JSON|Unexpected token/i, "invalid index metadata"],
    [/SQLite driver unavailable/i, "SQLite driver unavailable"],
  ];
  for (const [pattern, label] of known) {
    if (pattern.test(message)) return label;
  }
  return "error (unrecognized message redacted)";
}
