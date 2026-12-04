import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache } from "../src/cache.js";
import { publishSiteIndex } from "../src/site-index-publish.js";
import type { Queryable } from "../src/site-index-postgres.js";
import type { SiteSummary } from "../src/types.js";

const CONNECTION = "postgres://user:secret@db.example:5432/x";
const NOW = 1_780_000_000_000;

interface Call {
  sql: string;
  params?: unknown[];
}

function fakeQuery(options: { failOn?: RegExp; error?: Error } = {}): Queryable & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (options.failOn?.test(sql)) {
        throw options.error ?? new Error("insert failed");
      }
      return { rows: [] };
    },
  };
}

function site(n: number, overrides: Partial<SiteSummary> = {}): SiteSummary {
  return {
    id: n,
    slug: `site-${n}`,
    title: `Site ${n}`,
    createdAt: 1_700_000_000 + n,
    tags: ["3D", "WebGL"],
    thumbnailPath: `submissions/2026/08/${n}.jpg`,
    liveUrl: null,
    detailPath: `/sites/site-${n}`,
    awards: ["Site of the Day"],
    studio: null,
    nominee: false,
    ...overrides,
  };
}

function withCache(fn: (cache: Cache) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "awwwards-publish-"));
  return fn(new Cache(dir, () => NOW)).finally(() =>
    rmSync(dir, { recursive: true, force: true }),
  );
}

const insertCalls = (query: Queryable & { calls: Call[] }) =>
  query.calls.filter((c) => c.sql.includes("INSERT INTO awwwards_sites"));

describe("publishSiteIndex", () => {
  it("refuses without a completed index and issues zero queries", async () => {
    await withCache(async (cache) => {
      const query = fakeQuery();
      await expect(
        publishSiteIndex({ cache, connectionString: CONNECTION, query }),
      ).rejects.toThrow("no completed local index to publish; run awwwards-index first");
      expect(query.calls).toEqual([]);
    });
  });

  it("refuses a status with lastError so a failed crawl is never published", async () => {
    await withCache(async (cache) => {
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 40, pagesTotal: 200, lastError: "blocked" });
      const query = fakeQuery();
      await expect(
        publishSiteIndex({ cache, connectionString: CONNECTION, query }),
      ).rejects.toThrow("no completed local index to publish");
      expect(query.calls).toEqual([]);
    });
  });

  it("refuses while a live index lock is held", async () => {
    await withCache(async (cache) => {
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 2, pagesTotal: 2 });
      cache.setMeta("index:lock", { startedAt: Date.now() });
      const query = fakeQuery();
      await expect(
        publishSiteIndex({ cache, connectionString: CONNECTION, query }),
      ).rejects.toThrow("an index run is in progress");
      expect(query.calls).toEqual([]);
    });
  });

  it("replaces sites and meta inside one transaction", async () => {
    await withCache(async (cache) => {
      cache.upsertSites([site(1, { nominee: true }), site(2)]);
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 2, pagesTotal: 2 });
      cache.setMeta("categories", { colors: ["#000000"], filters: ["3d"] });
      const query = fakeQuery();

      const result = await publishSiteIndex({
        cache,
        connectionString: CONNECTION,
        query,
      });

      expect(result).toEqual({ rows: 2, durationMs: expect.any(Number), host: "db.example:5432" });
      const sqls = query.calls.map((c) => c.sql);
      expect(sqls).toHaveLength(7);
      expect(sqls[0]).toContain("CREATE TABLE IF NOT EXISTS awwwards_sites");
      expect(sqls[1]).toBe("BEGIN");
      expect(sqls[2]).toBe("DELETE FROM awwwards_sites");
      expect(sqls[3]).toMatch(/^INSERT INTO awwwards_sites/);
      expect(sqls[3]).toContain("($1, $2,");
      expect(sqls[3]).toContain("$24)");
      expect(sqls[4]).toContain("INSERT INTO awwwards_meta");
      expect(sqls[4]).toContain("ON CONFLICT (key) DO UPDATE");
      expect(sqls[5]).toContain("INSERT INTO awwwards_meta");
      expect(sqls[6]).toBe("COMMIT");

      const insert = query.calls[3].params!;
      expect(insert).toHaveLength(24);
      const at = insert.indexOf("site-1");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(insert.slice(at, at + 12)).toEqual([
        "site-1",
        1,
        "Site 1",
        1_700_000_001,
        '["3D","WebGL"]',
        "submissions/2026/08/1.jpg",
        null,
        "/sites/site-1",
        '["Site of the Day"]',
        null,
        1,
        expect.any(Number),
      ]);
      const other = insert.indexOf("site-2");
      expect(insert[other + 10]).toBe(0); // nominee false -> 0

      expect(query.calls[4].params?.[0]).toBe("index:status");
      expect(JSON.parse(String(query.calls[4].params?.[1]))).toMatchObject({
        pagesDone: 2,
        pagesTotal: 2,
      });
      expect(query.calls[5].params?.[0]).toBe("categories");
    });
  });

  it("splits 501 rows into inserts of 500 and 1", async () => {
    await withCache(async (cache) => {
      cache.upsertSites(Array.from({ length: 501 }, (_, i) => site(i)));
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 1, pagesTotal: 1 });
      const query = fakeQuery();

      const result = await publishSiteIndex({
        cache,
        connectionString: CONNECTION,
        query,
      });

      expect(result.rows).toBe(501);
      const inserts = insertCalls(query);
      expect(inserts).toHaveLength(2);
      expect(inserts[0].params).toHaveLength(500 * 12);
      expect(inserts[1].params).toHaveLength(12);
    });
  });

  it("rolls back and sanitizes an insert failure", async () => {
    await withCache(async (cache) => {
      cache.upsertSites([site(1)]);
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 1, pagesTotal: 1 });
      const query = fakeQuery({
        failOn: /^INSERT INTO awwwards_sites/,
        error: new Error(`driver failed for ${CONNECTION}`),
      });

      const error = await publishSiteIndex({
        cache,
        connectionString: CONNECTION,
        query,
      }).then(
        () => null,
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("publish failed on db.example:5432:");
      expect((error as Error).message).not.toContain("secret");
      const sqls = query.calls.map((c) => c.sql);
      expect(sqls).toContain("ROLLBACK");
      expect(sqls).not.toContain("COMMIT");
      expect(sqls.indexOf("ROLLBACK")).toBeGreaterThan(sqls.indexOf("BEGIN"));
    });
  });

  it("redacts the percent-encoded password form a driver may echo", async () => {
    const encoded = "postgres://user:p%24%2A%5Bx%5D%2By@db.example:5432/x";
    await withCache(async (cache) => {
      cache.upsertSites([site(1)]);
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 1, pagesTotal: 1 });
      const query = fakeQuery({
        failOn: /^INSERT INTO awwwards_sites/,
        error: new Error("driver said p%24%2A%5Bx%5D%2By and p$*[x]+y"),
      });

      const error = await publishSiteIndex({
        cache,
        connectionString: encoded,
        query,
      }).then(
        () => null,
        (e: unknown) => e,
      );

      const message = (error as Error).message;
      expect(message).toContain("publish failed on db.example:5432:");
      expect(message).not.toContain("p%24%2A%5Bx%5D%2By");
      expect(message).not.toContain("p$*[x]+y");
    });
  });

  it("redacts a password with a literal percent that cannot be decoded", async () => {    const literal = "postgres://user:p%ssword@db.example:5432/x";
    await withCache(async (cache) => {
      cache.upsertSites([site(1)]);
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 1, pagesTotal: 1 });
      const query = fakeQuery({
        failOn: /^INSERT INTO awwwards_sites/,
        error: new Error("driver said p%ssword"),
      });

      const error = await publishSiteIndex({
        cache,
        connectionString: literal,
        query,
      }).then(
        () => null,
        (e: unknown) => e,
      );

      expect((error as Error).message).not.toContain("p%ssword");
    });
  });

  it("reports a nested cause when an AggregateError has no message", async () => {
    await withCache(async (cache) => {
      cache.upsertSites([site(1)]);
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 1, pagesTotal: 1 });
      const query = fakeQuery({
        failOn: /^INSERT INTO awwwards_sites/,
        error: new AggregateError([new Error("connect ECONNREFUSED 127.0.0.1:5432")], ""),
      });

      const error = await publishSiteIndex({
        cache,
        connectionString: CONNECTION,
        query,
      }).then(
        () => null,
        (e: unknown) => e,
      );

      const message = (error as Error).message;
      expect(message).toContain("connect ECONNREFUSED");
      expect(message).not.toMatch(/:\s*$/);
    });
  });

  it("publishes an empty completed index as DELETE plus meta", async () => {
    await withCache(async (cache) => {
      cache.setMeta("index:status", { finishedAt: NOW, pagesDone: 0, pagesTotal: 0 });
      const query = fakeQuery();

      const result = await publishSiteIndex({
        cache,
        connectionString: CONNECTION,
        query,
      });

      expect(result.rows).toBe(0);
      const sqls = query.calls.map((c) => c.sql);
      expect(sqls).toContain("DELETE FROM awwwards_sites");
      expect(insertCalls(query)).toHaveLength(0);
      expect(sqls.filter((sql) => sql.includes("INSERT INTO awwwards_meta"))).toHaveLength(1);
      expect(sqls.at(-1)).toBe("COMMIT");
    });
  });
});
