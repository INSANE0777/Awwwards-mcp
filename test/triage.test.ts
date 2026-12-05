import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installKind } from "../src/triage.js";
import { liveDoctorChecks } from "../src/doctor-local.mjs";
import { Cache } from "../src/cache.js";

const cli = join(import.meta.dirname, "../dist/cli.js");
const token = "triage-private-token-491";
const password = "db-private-password";
const privateUrl = "https://private.example/secret";
const databaseUrl = `postgres://private-user:${password}@db.example:5544/private-db?token=${token}`;
let dir: string;
let cacheRoot: string;
let guard: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "awwwards-triage-"));
  cacheRoot = join(dir, token);
  guard = join(dir, "offline.cjs");
  // Exit immediately so a caught exception cannot turn a forbidden operation
  // into an apparently successful check. Exercise the actual shipped dispatcher.
  writeFileSync(guard, `
    const forbid = () => process.exit(91);
    globalThis.fetch = forbid;
    require("node:net").Socket.prototype.connect = forbid;
    require("node:net").Server.prototype.listen = forbid;
    require("node:dns").lookup = forbid;
    require("node:child_process").spawn = forbid;
    require("node:child_process").spawnSync = forbid;
    require("node:module").syncBuiltinESMExports();
    require("node:module").register("data:text/javascript," + encodeURIComponent(
      'export function resolve(id, ctx, next) { if (id === "./stdio.js" || id === "@modelcontextprotocol/server/stdio") throw new Error("unexpected stdio startup"); return next(id, ctx); }'
    ));
  `);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], dbUrl = databaseUrl) {
  const result = spawnSync(process.execPath, ["--require", guard, cli, "triage", ...args], {
    env: {
      ...process.env, AWWWARDS_CACHE_DIR: cacheRoot, TRIAGE_TEST_TOKEN: token,
      AWWWARDS_MCP_DATABASE_URL: dbUrl, AWWWARDS_MCP_PROFILE: token,
      AWWWARDS_MCP_ATLAS: "1", AWWWARDS_AUTO_UPDATE: "1",
    },
    timeout: 10_000, encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  for (const secret of [token, password, privateUrl, "private-db", "private-user", "private page text"]) {
    expect(result.stdout + result.stderr).not.toContain(secret);
  }
  return result;
}

describe("awwwards-mcp triage", () => {
  it("reads a seeded cache offline, redacts both formats and writes stdout byte-for-byte", () => {
    const cache = new Cache(cacheRoot);
    cache.withReadDb(db => db.prepare("INSERT INTO sites (slug, liveUrl) VALUES (?, ?)").run(token, privateUrl));
    cache.setMeta(`detail:${token}`, { page: "private page text", args: { url: privateUrl } });
    const finishedAt = Date.now();
    cache.setMeta("index:status", { finishedAt, lastError: `fetch failed ${databaseUrl}` });
    cache.setMeta("index:lock", { startedAt: finishedAt, token });
    writeFileSync(join(cacheRoot, "stderr.log"), `ERROR request timed out ${privateUrl}\nERROR ${databaseUrl} private page text\n`);
    const before = readdirSync(cacheRoot);
    for (const json of [true, false]) {
      const file = join(dir, "report");
      const result = run([...(json ? ["--json"] : []), "--out", file]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(file)).toEqual(Buffer.from(result.stdout));
      if (json) {
        const report = JSON.parse(result.stdout);
        expect(report).toMatchObject({
          version: expect.any(String), node: process.version, os: process.platform, arch: process.arch,
          cache: { fts5Available: expect.any(Boolean) },
          environment: {
            AWWWARDS_MCP_PROFILE: "unrecognized", AWWWARDS_MCP_ATLAS: "1",
            AWWWARDS_MCP_DATABASE_URL: { present: true, host: "db.example:5544" },
          },
          index: { sitesCount: 1, detailsCount: 1, lastSuccessfulFinishAt: finishedAt, lastError: "fetch failed", lock: "active", freshness: "fresh" },
          recentErrors: ["request timed out", "error (unrecognized message redacted)"],
        });
        expect(report.checks).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "boot", status: "skipped" }),
          expect.objectContaining({ name: "network", status: "skipped" }),
          expect.objectContaining({ name: "cache", status: "pass" }),
          expect.objectContaining({ name: "index", status: "fail" }),
        ]));
      } else {
        expect(result.stdout).toContain("db.example:5544");
        expect(result.stdout).toContain("Sites: 1 · Cached details: 1");
        expect(result.stdout).toContain("fetch failed");
        expect(result.stdout).toContain("TRIAGE.md");
      }
    }
    expect(readdirSync(cacheRoot)).toEqual(before);
  });

  it.skipIf(process.platform === "win32")("restricts an existing report to its owner on overwrite", () => {
    const file = join(dir, "report.md");
    writeFileSync(file, "previous report");
    chmodSync(file, 0o644);

    const result = run(["--out", file]);
    expect(result.status, result.stderr).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe(result.stdout);
  });

  it("emits a minimal report in both formats when collection throws", () => {
    const manifest = join(import.meta.dirname, "../package.json");
    appendFileSync(guard, `
      const fs = require("node:fs");
      const read = fs.readFileSync;
      fs.readFileSync = function (path, ...args) {
        if (path === ${JSON.stringify(manifest)}) throw new Error(process.env.TRIAGE_TEST_TOKEN);
        return read.call(this, path, ...args);
      };
      require("node:module").syncBuiltinESMExports();
    `);

    const file = join(dir, "report");
    for (const json of [true, false]) {
      const result = run([...(json ? ["--json"] : []), "--out", file]);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(result.stdout);
      if (json) {
        expect(JSON.parse(result.stdout)).toEqual({
          checks: [{ name: "report", status: "fail", detail: expect.any(String) }],
          playbook: expect.stringContaining("TRIAGE.md"),
        });
      } else {
        expect(result.stdout).toContain("- [fail] report:");
        expect(result.stdout).toContain("TRIAGE.md");
      }
    }
  });

  it("covers doctor’s emitted checks while skipping every live probe", () => {
    const stubs = join(dir, "doctor-stubs.cjs");
    writeFileSync(stubs, `
      globalThis.fetch = async () => new Response("", { status: 403 });
      require("node:child_process").spawnSync = () => ({ status: 0, stdout: "", stderr: "" });
      require("node:module").syncBuiltinESMExports();
    `);
    const doctor = spawnSync(process.execPath, [
      "--require", guard, "--require", stubs, join(import.meta.dirname, "../scripts/doctor.mjs"), "--json",
    ], { env: { ...process.env, AWWWARDS_CACHE_DIR: cacheRoot }, encoding: "utf8", timeout: 10_000 });
    expect(doctor.status, doctor.stderr).toBe(1); // simulated blocked request
    const triage = run(["--json"]);
    expect(triage.status).toBe(0);
    const { checks } = JSON.parse(triage.stdout);
    const names = checks.map((check: { name: string }) => check.name);
    for (const check of JSON.parse(doctor.stdout).checks) expect(names).toContain(check.name);
    for (const { name, reason } of Object.values(liveDoctorChecks)) {
      expect(checks).toContainEqual({ name, detail: reason, status: "skipped" });
    }
  });

  it("reports a corrupt index and exits successfully", () => {
    cacheRoot = dir;
    writeFileSync(join(dir, "cache.db"), token.repeat(50));
    const result = run(["--json"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).checks).toContainEqual({
      name: "cache", status: "fail", detail: "invalid or corrupt SQLite database",
    });
  });

  it("leaves a missing cache absent and omits missing logs", () => {
    const result = run(["--json"], `postgres:${password}@host/db`);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.environment.AWWWARDS_MCP_DATABASE_URL).toEqual({ present: true, host: null });
    expect(report.cache.state).toBe("missing");
    expect(report).not.toHaveProperty("recentErrors");
    expect(existsSync(cacheRoot)).toBe(false);
  });

  it("reports a cache path pointing to a file and withholds encoded userinfo in an opaque host", () => {
    writeFileSync(cacheRoot, "");
    const result = run(["--json"], `postgres://user%3A${password}%40db.example/db`);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.environment.AWWWARDS_MCP_DATABASE_URL).toEqual({ present: true, host: null });
    expect(report.checks).toContainEqual({
      name: "cache", status: "fail", detail: "cache path is not a directory",
    });
  });

  it.each([["--fix"], ["--out"], ["extra"]])("rejects unsupported arguments (%s)", (...args) => {
    expect(run(args).status).toBe(2);
    expect(existsSync(cacheRoot)).toBe(false);
  });
});

describe("install kind", () => {
  it.each([
    ["npm/_npx/123/node_modules/awwwards-mcp", "npx"],
    ["prefix/lib/node_modules/awwwards-mcp", "unknown"],
    ["Library/pnpm/global/5/node_modules/.pnpm/awwwards-mcp@1/node_modules/awwwards-mcp", "global"],
    [".config/yarn/global/node_modules/awwwards-mcp", "global"],
    [".bun/install/global/node_modules/awwwards-mcp", "global"],
    [".yarn/cache/awwwards-mcp", "unknown"],
    ["custom-prefix/node_modules/awwwards-mcp", "unknown"],
  ])("classifies %s as %s", (layout, expected) => {
    expect(installKind(join(dir, layout), dir)).toBe(expected);
  });

  it("recognizes a Unix npm prefix by its bin directory and shim", () => {
    const root = join(dir, "lib", "node_modules", "awwwards-mcp");
    mkdirSync(root, { recursive: true });
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "awwwards-mcp"), "");
    expect(installKind(root, dir, "linux")).toBe("global");
  });

  it("recognizes a Windows npm prefix by its shim", () => {
    const root = join(dir, "node_modules", "awwwards-mcp");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(dir, "awwwards-mcp.cmd"), "");
    expect(installKind(root, dir, "win32")).toBe("global");
  });

  it("recognizes this checkout and a dependency of the working project", () => {
    expect(installKind(join(import.meta.dirname, ".."), dir)).toBe("local");
    const dependency = join(dir, "node_modules", "awwwards-mcp");
    mkdirSync(dependency, { recursive: true });
    expect(installKind(dependency, dir)).toBe("unknown");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "awwwards-mcp": "*" } }));
    expect(installKind(dependency, join(dir, "app"))).toBe("local");
  });
});
