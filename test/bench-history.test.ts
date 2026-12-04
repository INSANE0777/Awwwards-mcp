import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "bench-history-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const summary = { schemaVersion: 1, p50Ms: 4.2, p95Ms: 9.1, measuredRuns: 100 };
const benchFile = join(dir, "bench.json");
writeFileSync(benchFile, JSON.stringify(summary));

function run(args: string[], env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, ["scripts/bench-history.mjs", ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("bench history", () => {
  it("prints the row in --dry-run without touching a database", () => {
    const result = run([benchFile, "--dry-run"], { DATABASE_URL: "postgres://unreachable.invalid/db" });
    expect(result.status).toBe(0);
    const row = JSON.parse(result.stdout);
    expect(row.summary).toEqual(summary);
    expect(row.package_version).toBe(
      (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string })
        .version,
    );
    expect(typeof row.platform).toBe("string");
  });

  it("refuses to write without DATABASE_URL", () => {
    const result = run([benchFile], { DATABASE_URL: "" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("DATABASE_URL");
  });

  it("treats a blank DATABASE_URL as missing", () => {
    const result = run([benchFile], { DATABASE_URL: "   " });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("DATABASE_URL");
  });

  it("prints usage for -h instead of reading it as a file", () => {
    const result = run(["-h"], {});
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("usage:");
    expect(result.stderr).not.toContain("ENOENT");
  });

  it("rejects a misspelled flag instead of running live", () => {
    const result = run([benchFile, "--dryrun"], { DATABASE_URL: "postgres://unreachable.invalid/db" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("--dryrun");
  });

  it("records an empty GITHUB_SHA as null", () => {
    const result = run([benchFile, "--dry-run"], { GITHUB_SHA: "  " });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).git_sha).toBeNull();
  });

  it("explains its usage when no file is given", () => {
    const result = run([], {});
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage:");
  });
});
