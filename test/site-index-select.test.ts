import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache } from "../src/cache.js";
import {
  databaseHostFromUrl,
  redactDatabaseUrl,
  selectSiteIndex,
} from "../src/site-index-select.js";

const dirs: string[] = [];
const tmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), "awwwards-mcp-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("redactDatabaseUrl", () => {
  it("replaces credentials and never returns the password", () => {
    const redacted = redactDatabaseUrl("postgres://user:secret@db.example:5432/x");
    expect(redacted).toBe("postgres://***@db.example:5432/x");
    expect(redacted).not.toContain("secret");
  });

  it("collapses malformed URLs that would echo credentials from the path", () => {
    for (const url of [
      "postgres:user:secret@host/db",
      "postgres:///user:secret@host",
      "mysql://user:secret@db.example/x",
    ]) {
      const redacted = redactDatabaseUrl(url);
      expect(redacted).toBe("postgres://***");
      expect(redacted).not.toContain("secret");
    }
  });

  it("drops a pathname that looks like it carries credentials", () => {
    for (const url of [
      "postgres://h/user:secret@host/db",
      "postgres://h/db%40user:secret@host",
    ]) {
      const redacted = redactDatabaseUrl(url);
      expect(redacted).toBe("postgres://h");
      expect(redacted).not.toContain("secret");
    }
  });
});

describe("databaseHostFromUrl", () => {
  it("is re-exported", () => {
    expect(databaseHostFromUrl("postgres://user:secret@db.example:5432/x")).toBe(
      "db.example:5432",
    );
  });
});

describe("selectSiteIndex", () => {
  it("defaults to sqlite when the variable is unset or blank", () => {
    expect(selectSiteIndex(new Cache(tmpDir()), {}).backend).toBe("sqlite");
    expect(
      selectSiteIndex(new Cache(tmpDir()), { AWWWARDS_MCP_DATABASE_URL: "   " }).backend,
    ).toBe("sqlite");
  });

  it("rejects non-postgres schemes and host-less values without echoing them", () => {
    for (const value of ["mysql://x", "postgres://", "postgres:foo", "postgres:user:secret@host/db"]) {
      let message = "";
      try {
        selectSiteIndex(new Cache(tmpDir()), { AWWWARDS_MCP_DATABASE_URL: value });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("postgres:// or postgresql://");
      expect(message).not.toContain("mysql");
      expect(message).not.toContain("secret");
    }
  });

  it("builds a lazy read-only postgres index", () => {
    const index = selectSiteIndex(new Cache(tmpDir()), {
      AWWWARDS_MCP_DATABASE_URL: "postgres://u:p@db.example:5432/x",
    });
    expect(index.backend).toBe("postgres");
    expect(index.databaseHost).toBe("db.example:5432");
    expect(index.writable).toBe(false);
  });
});
