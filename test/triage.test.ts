import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
