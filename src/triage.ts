import { closeSync, constants, existsSync, fchmodSync, fstatSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkCacheFile, checkOptionalModule, diagnosticError, doctorModules, liveDoctorChecks } from "./doctor-local.mjs";
import { redactDatabaseUrl } from "./site-index-select.js";
import { findTriageAgents, pickTriageAgent, spawnTriageAgent, triagePrompt, writeTriageSession } from "./triage-agents.js";
import { envValue } from "./tool-profile.js";
import type { Cache } from "./cache.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const playbook = "See TRIAGE.md in the installed awwwards-mcp package.";
type Check = { name: string; status: "pass" | "fail" | "skipped"; detail: string };

export function installKind(packageRoot: string, cwd = process.cwd(), platform = process.platform) {
  const path = packageRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  if (/\/_npx\/[^/]+\/node_modules\/awwwards-mcp$/.test(path)) return "npx";

  // Recognize package-manager global layouts, including pnpm's virtual store.
  if (/\/(?:yarn\/global|\.bun\/install\/global)\/node_modules\/awwwards-mcp$/i.test(path) ||
      /\/pnpm\/global\/[^/]+\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?awwwards-mcp$/i.test(path)) return "global";
  // The Unix npm shim distinguishes a global prefix from a project named lib.
  if (path.endsWith("/lib/node_modules/awwwards-mcp") &&
      existsSync(join(packageRoot, "../../../bin/awwwards-mcp"))) return "global";
  if (platform === "win32" && path.endsWith("/node_modules/awwwards-mcp") &&
      existsSync(join(packageRoot, "../../awwwards-mcp.cmd"))) return "global";

  // The published tarball excludes the checkout's source. For installed
  // dependencies, follow project symlinks (including pnpm workspace layouts).
  if (existsSync(join(packageRoot, "src/cli.ts"))) return "local";
  for (let project = resolve(cwd); ; project = dirname(project)) {
    if (existsSync(join(project, "package.json"))) {
      try {
        const dependency = join(project, "node_modules", "awwwards-mcp");
        if (realpathSync(dependency) === realpathSync(packageRoot)) return "local";
      } catch {
        // This project may not depend on the running package.
      }
    }
    if (dirname(project) === project) break;
  }
  return "unknown";
}

function databaseConfig(raw: string | undefined) {
  if (!raw?.trim()) return { present: false, host: null };
  const redacted = redactDatabaseUrl(raw);
  if (redacted === "postgres://***") return { present: true, host: null };
  const url = new URL(redacted);
  // PostgreSQL is a non-special URL scheme in WHATWG URL. Its opaque host
  // may contain encoded userinfo or a socket path. Only publish host literals.
  if (!/^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])$/i.test(url.hostname)) return { present: true, host: null };
  return { present: true, host: `${url.hostname}:${url.port || "5432"}` };
}

function profileFlags(env: NodeJS.ProcessEnv) {
  const profile = envValue(env, "PROFILE");
  const flag = (raw: string | undefined) => raw === undefined ? "unset" : raw === "1" ? "1" : "off";
  return {
    AWWWARDS_MCP_PROFILE: profile === undefined ? "unset" :
      ["full", "legacy", "core", "v2"].includes(profile) ? profile : "unrecognized",
    AWWWARDS_MCP_ATLAS: flag(env.AWWWARDS_MCP_ATLAS),
    AWWWARDS_MCP_ATTACH: flag(env.AWWWARDS_MCP_ATTACH),
    AWWWARDS_AUTO_UPDATE: flag(env.AWWWARDS_AUTO_UPDATE),
    AWWWARDS_MCP_DATABASE_URL: databaseConfig(env.AWWWARDS_MCP_DATABASE_URL),
  };
}

// Only inspect the tail of conventional stderr/error logs. Never walk captures,
// read tool inputs or return a raw log line (even an unrecognised error).
function recentErrors(cacheRoot: string) {
  const entries: { modified: number; lines: string[] }[] = [];
  for (const dir of [cacheRoot, join(cacheRoot, "logs")]) {
    for (const name of ["stderr.log", "server.log", "error.log", "awwwards-mcp.log"]) {
      let fd: number | undefined;
      try {
        fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
        const stat = fstatSync(fd);
        if (!stat.isFile()) continue;
        const length = Math.min(stat.size, 16_384);
        const tail = Buffer.alloc(length);
        const bytes = readSync(fd, tail, 0, length, stat.size - length);
        const lines = tail.toString("utf8", 0, bytes).split(/\r?\n/);
        if (stat.size > length) lines.shift(); // first line may be partial
        const errors = lines.filter(line => /error|fail|blocked|timeout|locked/i.test(line))
          .slice(-5)
          .map(diagnosticError);
        entries.push({ modified: stat.mtimeMs, lines: errors });
      } catch {
        // Optional local logs may be missing or inaccessible.
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  }
  return entries.sort((a, b) => a.modified - b.modified).flatMap(entry => entry.lines).slice(-5);
}

async function fts5Available() {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE probe USING fts5(value)");
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function inspectCache(cacheRoot: string) {
  let cache: Cache | undefined;
  try {
    const { Cache } = await import("./cache.js");
    cache = new Cache(cacheRoot, Date.now, { readOnly: true });
  } catch {
    // An unavailable SQLite driver should still yield a usable report.
  }
  const cacheCheck = checkCacheFile(join(cacheRoot, "cache.db"), () => {
    if (!cache) throw new Error("SQLite driver unavailable");
    cache.countSites();
  });
  const checks: Check[] = [{
    name: "cache", status: cacheCheck.ok ? "pass" : "fail", detail: cacheCheck.detail,
  }];
  let index = null;
  if (cacheCheck.state === "readable" && cache) {
    try {
      const { readIndexStatus } = await import("./index-status.js");
      const status = await readIndexStatus(cache);
      const finished = status.lastSuccessfulFinishAt;
      if ((finished !== null && !Number.isSafeInteger(finished)) ||
          (status.lock.startedAt !== null && !Number.isSafeInteger(status.lock.startedAt))) {
        throw new Error("invalid index timestamps");
      }
      index = {
        sitesCount: status.sitesCount,
        detailsCount: cache.withReadDb(db => {
          const row = db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'detail:%'").get();
          return Number(row!.n);
        }),
        lastSuccessfulFinishAt: finished,
        lastError: status.lastError == null ? null : diagnosticError(status.lastError),
        lock: status.lock.active ? "active" : status.lock.stale ? "stale" : "none",
        freshness: status.indexFreshness.stale ? "stale" : "fresh",
      };
      if (index.lastError) checks.push({ name: "index", status: "fail", detail: index.lastError });
    } catch (error) {
      checks.push({ name: "index", status: "fail", detail: diagnosticError(error) });
    }
  }
  return { state: cacheCheck.state, index, checks };
}

async function collectReport() {
  const cacheRoot = process.env.AWWWARDS_CACHE_DIR ?? join(homedir(), ".awwwards-mcp");
  const checks: Check[] = Object.values(liveDoctorChecks).map(({ name, reason }) => ({
    name, status: "skipped", detail: reason,
  }));
  for (const name of Object.values(doctorModules)) {
    const result = checkOptionalModule(name);
    checks.push({ name: result.name, status: result.ok ? "pass" : "fail", detail: result.detail });
  }

  const { state, index, checks: cacheChecks } = await inspectCache(cacheRoot);
  checks.push(...cacheChecks);
  const errors = recentErrors(cacheRoot);
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  return {
    version, node: process.version, os: process.platform, arch: process.arch, installKind: installKind(root),
    environment: profileFlags(process.env),
    cache: {
      // A custom path can itself contain a token or a private URL.
      state,
      location: process.env.AWWWARDS_CACHE_DIR === undefined ? "~/.awwwards-mcp/cache.db" : "$AWWWARDS_CACHE_DIR/cache.db",
      fts5Available: await fts5Available(),
    },
    index, checks, ...(errors.length ? { recentErrors: errors } : {}), playbook,
  };
}

type FullReport = Awaited<ReturnType<typeof collectReport>>;
type MinimalReport = Pick<FullReport, "checks" | "playbook">;

function markdownSummary(report: FullReport) {
  const { environment, index, cache } = report;
  const { AWWWARDS_MCP_DATABASE_URL: db, ...flags } = environment;
  return [
    `Version ${report.version} · Node ${report.node} · ${report.os}/${report.arch} · ${report.installKind} install`,
    "", "## Environment", "",
    ...Object.entries(flags).map(([name, value]) => `- ${name}: ${value}`),
    `- AWWWARDS_MCP_DATABASE_URL: ${db.present ? db.host ?? "present (host unavailable)" : "absent"}`,
    "", "## Local index", "",
    `- Cache: ${cache.location}`, `- FTS5 available: ${cache.fts5Available}`,
    ...(index ? [
      `- Sites: ${index.sitesCount} · Cached details: ${index.detailsCount}`,
      `- Last successful finish (Unix ms): ${index.lastSuccessfulFinishAt ?? "none"}`,
      `- Last error: ${index.lastError ?? "none"}`, `- Lock: ${index.lock} · Freshness: ${index.freshness}`,
    ] : ["- Index status unavailable (see cache and index checks below)."]),
    "",
  ];
}

function markdown(report: FullReport | MinimalReport) {
  return [
    "# awwwards-mcp triage", "",
    ...("environment" in report ? markdownSummary(report) : []),
    "## Doctor checks", "", ...report.checks.map(c => `- [${c.status}] ${c.name}: ${c.detail}`),
    ...("recentErrors" in report && report.recentErrors ? ["", "## Recent errors", "", ...report.recentErrors.map(line => `- ${line}`)] : []),
    "", report.playbook,
  ].join("\n");
}

export async function runTriage(args: string[]) {
  let options;
  try {
    options = parseArgs({ args, options: { json: { type: "boolean" }, out: { type: "string" } } }).values;
    if (options.out === "") throw new Error();
  } catch {
    console.error("Usage: awwwards-mcp triage [--json] [--out <file>]");
    return 2;
  }
  const report = await collectReport().catch((): MinimalReport => ({
    checks: [{ name: "report", status: "fail", detail: "Could not collect local diagnostics." }],
    playbook,
  }));
  const output = (options.json ? JSON.stringify(report, null, 2) : markdown(report)) + "\n";
  process.stdout.write(output);
  if (options.out) {
    try {
      const fd = openSync(options.out, "w", 0o600);
      try {
        // Creation mode does not restrict an existing report.
        if (process.platform !== "win32" && fstatSync(fd).isFile()) fchmodSync(fd, 0o600);
        writeFileSync(fd, output);
      } finally {
        closeSync(fd);
      }
    } catch {
      console.error("awwwards-mcp triage could not write the output file");
      return 1;
    }
  }
  // The picker only exists for a human at a terminal; --json/--out and pipes
  // keep the command non-interactive. AWWWARDS_TRIAGE_MENU forces it for tests.
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  if (!options.json && !options.out && (interactive || process.env.AWWWARDS_TRIAGE_MENU === "1")) {
    const agents = findTriageAgents();
    if (agents.length === 0) {
      console.error(
        "awwwards-mcp triage: no supported coding agent found on PATH (claude, codex, opencode)",
      );
      return 0;
    }
    const agent = await pickTriageAgent(agents);
    if (!agent) return 0;
    const sessionDir = join(tmpdir(), `awwwards-mcp-triage-${process.pid}-${Date.now()}`);
    let playbook = "See TRIAGE.md in the installed awwwards-mcp package.";
    try {
      playbook = readFileSync(join(root, "TRIAGE.md"), "utf8");
    } catch {
      // A missing playbook is survivable; the prompt still names the package.
    }
    let files;
    try {
      files = writeTriageSession(sessionDir, output, playbook);
    } catch {
      console.error("awwwards-mcp triage could not write the session files");
      return 1;
    }
    const result = spawnTriageAgent(agent, triagePrompt(files.reportPath, files.playbookPath));
    if (result.error) {
      console.error(`awwwards-mcp triage: could not start ${agent.label}: ${result.error.message}`);
      return 1;
    }
    return result.status === 0 ? 0 : 1;
  }
  return 0;
}
