import { describe, expect, it, vi } from "vitest";
import {
  createPostgresSiteIndex,
  databaseHostFromUrl,
  ensureSharedSchema,
  toTsQuery,
  type Queryable,
} from "../src/site-index-postgres.js";
import { IndexBackendError } from "../src/site-index.js";

const CONNECTION = "postgres://user:secret@db.example:5432/x";

// Lazy-pool seam: the real `pg` module is never loaded, but the production
// dynamic import still runs through this fake so pool wiring is observable.
const pgMock = vi.hoisted(() => ({
  pools: [] as { listeners: string[]; config: Record<string, unknown> }[],
  failNextPool: false,
}));
vi.mock("pg", () => ({
  Pool: class {
    readonly listeners: string[] = [];
    constructor(readonly config: Record<string, unknown>) {
      if (pgMock.failNextPool) {
        pgMock.failNextPool = false;
        throw Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
      }
      pgMock.pools.push(this);
    }
    on(event: string) {
      this.listeners.push(event);
      return this;
    }
    async query() {
      return { rows: [] };
    }
  },
}));

interface Call {
  sql: string;
  params?: unknown[];
}

function fakeQuery(rows: Record<string, unknown>[] = []): Queryable & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows };
    },
  };
}

function failingQuery(error: unknown): Queryable {
  return {
    async query() {
      throw error;
    },
  };
}

const row = {
  id: "42",
  slug: "l-i-s-a",
  title: "LISA",
  created_at: "1789516800",
  tags: '["3D","WebGL"]',
  thumbnail_path: "submissions/2026/08/abc.jpg",
  live_url: null,
  detail_path: "/sites/l-i-s-a",
  awards: '["Site of the Day"]',
  studio: null,
  nominee: 1,
};

describe("toTsQuery", () => {
  it("builds AND prefix terms from lowercase alnum tokens", () => {
    expect(toTsQuery("Bold, WebGL!")).toBe("bold:* & webgl:*");
  });

  it("builds OR prefix terms when asked", () => {
    expect(toTsQuery("alpha beta", "OR")).toBe("alpha:* | beta:*");
  });

  it("returns null when no token survives", () => {
    expect(toTsQuery("  -- ; ' ")).toBeNull();
  });

  it("tokenizes an injection attempt into inert terms", () => {
    const out = toTsQuery("a' or 1=1 --");
    expect(out).toBe("a:* & or:* & 1:* & 1:*");
    expect(out).not.toMatch(/[';]/);
  });

  it("caps each token at 128 characters", () => {
    const out = toTsQuery("x".repeat(5_000));
    expect(out).toBe(`${"x".repeat(128)}:*`);
  });

  it("applies the SQLite technology aliases for parity", () => {
    expect(toTsQuery("nextjs")).toBe("next:* & js:*");
    expect(toTsQuery("next.js")).toBe(toTsQuery("nextjs"));
    expect(toTsQuery("greensock")).toBe("gsap:*");
  });
});

describe("databaseHostFromUrl", () => {
  it("returns host:port and no credentials", () => {
    const host = databaseHostFromUrl(CONNECTION);
    expect(host).toBe("db.example:5432");
    expect(host).not.toContain("secret");
  });

  it("returns unknown for a hostless URL", () => {
    expect(databaseHostFromUrl("postgres://")).toBe("unknown");
    expect(databaseHostFromUrl("not a url")).toBe("unknown");
  });

  it("defaults the port when the URL omits it", () => {
    expect(databaseHostFromUrl("postgres://user:secret@db.example/x")).toBe("db.example:5432");
  });
});

describe("createPostgresSiteIndex", () => {
  it("reports the postgres backend capabilities", () => {
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query: fakeQuery() });
    expect(index.backend).toBe("postgres");
    expect(index.databaseHost).toBe("db.example:5432");
    expect(index.writable).toBe(false);
  });

  it("searches with tsquery, ttl and limit params in order, and maps rows", async () => {
    const query = fakeQuery([row]);
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query,
      now: () => 1_000,
    });

    const hits = await index.searchSites("Bold, WebGL!", 100, 5);
    expect(query.calls).toHaveLength(1);
    const { sql, params } = query.calls[0];
    expect(sql).toContain("from awwwards_sites");
    expect(sql).toContain("search @@ to_tsquery('english', $1)");
    expect(sql).toContain("fetched_at > $2");
    expect(sql).toContain("order by ts_rank(search, to_tsquery('english', $1)) desc");
    expect(sql.toLowerCase()).toContain("limit $3");
    expect(params).toEqual(["bold:* & webgl:*", 900, 5]);

    expect(hits).toEqual([
      {
        id: 42,
        slug: "l-i-s-a",
        title: "LISA",
        createdAt: 1789516800,
        tags: ["3D", "WebGL"],
        thumbnailPath: "submissions/2026/08/abc.jpg",
        liveUrl: null,
        detailPath: "/sites/l-i-s-a",
        awards: ["Site of the Day"],
        studio: null,
        nominee: true,
      },
    ]);
  });

  it("omits the limit clause when no limit is passed", async () => {
    const query = fakeQuery();
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query, now: () => 1_000 });
    await index.searchSites("alpha", 100);
    expect(query.calls[0].sql).not.toContain("limit");
    expect(query.calls[0].params).toEqual(["alpha:*", 900]);
  });

  it("omits the freshness predicate for an infinite TTL", async () => {
    const query = fakeQuery();
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query, now: () => 1_000 });
    await index.getSites(Infinity);
    expect(query.calls[0].sql).not.toContain("fetched_at");
    expect(query.calls[0].params).toEqual([]);

    await index.searchSites("alpha", Infinity);
    expect(query.calls[1].sql).not.toContain("fetched_at");
    expect(query.calls[1].params).toEqual(["alpha:*"]);

    await index.searchSites("alpha", Infinity, 3);
    expect(query.calls[2].params).toEqual(["alpha:*", 3]);
    expect(query.calls[2].sql).toContain("limit $2");
  });

  it("maps malformed meta JSON to a backend error naming the key", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ value: "{not json", fetched_at: 950 }]),
      now: () => 1_000,
    });
    await expect(index.getMeta("index:status", 100)).rejects.toMatchObject({
      name: "IndexBackendError",
      code: "INDEX_BACKEND_UNAVAILABLE",
      message: expect.stringContaining("index:status"),
    });
  });

  it("returns null for a query with no tokens without hitting the database", async () => {
    const query = fakeQuery();
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query });
    expect(await index.searchSites("!!!", 100)).toBeNull();
    expect(query.calls).toHaveLength(0);
  });

  it("lists fresh sites newest first", async () => {
    const query = fakeQuery([row]);
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query, now: () => 1_000 });
    const sites = await index.getSites(100);
    const { sql, params } = query.calls[0];
    expect(sql).toContain("fetched_at > $1");
    expect(sql).toContain("order by created_at desc");
    expect(params).toEqual([900]);
    expect(sites.map((s) => s.slug)).toEqual(["l-i-s-a"]);
  });

  it("counts sites as a number", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ count: 7 }]),
    });
    expect(await index.countSites()).toBe(7);
  });

  it("parses fresh meta and ignores expired or missing rows", async () => {
    const fresh = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ value: '{"hello":"world"}', fetched_at: 950 }]),
      now: () => 1_000,
    });
    expect(await fresh.getMeta("index:meta", 100)).toEqual({ hello: "world" });

    const expired = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ value: '{"hello":"world"}', fetched_at: 800 }]),
      now: () => 1_000,
    });
    expect(await expired.getMeta("index:meta", 100)).toBeNull();

    const missing = createPostgresSiteIndex({ connectionString: CONNECTION, query: fakeQuery() });
    expect(await missing.getMeta("index:meta", 100)).toBeNull();
  });

  it("maps NULL tags and awards to empty arrays", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, tags: null, awards: null }]),
    });
    const [site] = await index.getSites(100);
    expect(site.tags).toEqual([]);
    expect(site.awards).toEqual([]);
  });

  it("maps NULL text columns to empty strings, not the word null", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, title: null, thumbnail_path: null, detail_path: null }]),
    });
    const [site] = await index.getSites(100);
    expect(site.title).toBe("");
    expect(site.thumbnailPath).toBe("");
    expect(site.detailPath).toBe("");
  });

  it("treats a nonnumeric meta timestamp as stale", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ value: '{"hello":"world"}', fetched_at: "not-a-number" }]),
      now: () => 1_000,
    });
    expect(await index.getMeta("index:meta", 100)).toBeNull();
  });

  it("treats a NULL meta timestamp as stale even with no age limit", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ value: '{"hello":"world"}', fetched_at: null }]),
      now: () => 1_000,
    });
    expect(await index.getMeta("index:meta", Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("maps malformed tags JSON to an error naming the slug", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, tags: "{not json" }]),
    });
    const error = await index.getSites(100).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(IndexBackendError);
    expect((error as IndexBackendError).code).toBe("INDEX_BACKEND_UNAVAILABLE");
    expect((error as IndexBackendError).message).toContain("l-i-s-a");
    expect((error as IndexBackendError).message).not.toContain("secret");
  });

  it("maps non-array tags and awards JSON to empty arrays", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, tags: '{"a":1}', awards: '"x"' }]),
    });
    const [site] = await index.getSites(100);
    expect(site.tags).toEqual([]);
    expect(site.awards).toEqual([]);
  });

  it("rejects rows with a missing id or created_at instead of mapping them to 0", async () => {
    const missingId = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, id: undefined }]),
    });
    await expect(missingId.getSites(100)).rejects.toMatchObject({
      code: "INDEX_BACKEND_UNAVAILABLE",
      message: expect.stringContaining("l-i-s-a"),
    });

    const missingCreatedAt = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, created_at: undefined }]),
    });
    await expect(missingCreatedAt.getSites(100)).rejects.toMatchObject({
      code: "INDEX_BACKEND_UNAVAILABLE",
      message: expect.stringContaining("created_at"),
    });
  });

  it("rejects rows with a null created_at instead of mapping them to 0", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, created_at: null }]),
    });
    const error = await index.getSites(100).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(IndexBackendError);
    expect((error as IndexBackendError).code).toBe("INDEX_BACKEND_UNAVAILABLE");
    expect((error as IndexBackendError).message).toContain("l-i-s-a");
    expect((error as IndexBackendError).message).toContain("created_at");
  });

  it("rejects rows with a null id instead of mapping them to 0", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: fakeQuery([{ ...row, id: null }]),
    });
    await expect(index.getSites(100)).rejects.toMatchObject({
      code: "INDEX_BACKEND_UNAVAILABLE",
      message: expect.stringContaining("l-i-s-a"),
    });
  });

  it("rejects writes with INDEX_READ_ONLY", async () => {
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query: fakeQuery() });
    await expect(index.upsertSites([])).rejects.toMatchObject({
      name: "IndexBackendError",
      code: "INDEX_READ_ONLY",
      message: "the shared index is read-only; run awwwards-index --publish",
    });
  });
});

describe("lazy pg pool", () => {
  it("registers an error listener so idle-client errors cannot crash the server", async () => {
    pgMock.pools.length = 0;
    const index = createPostgresSiteIndex({ connectionString: CONNECTION });
    expect(await index.countSites()).toBe(0);
    expect(pgMock.pools).toHaveLength(1);
    expect(pgMock.pools[0].listeners).toContain("error");
    expect(pgMock.pools[0].config).toMatchObject({ max: 2, allowExitOnIdle: true });
  });

  it("resets a failed memoised pool so the next query retries", async () => {
    pgMock.pools.length = 0;
    pgMock.failNextPool = true;
    const index = createPostgresSiteIndex({ connectionString: CONNECTION });
    await expect(index.countSites()).rejects.toMatchObject({ code: "INDEX_BACKEND_UNAVAILABLE" });
    expect(await index.countSites()).toBe(0);
    expect(pgMock.pools).toHaveLength(1);
  });
});

describe("error mapping", () => {
  const cases = [
    { code: "57014", expected: "INDEX_BACKEND_TIMEOUT" },
    { code: "42P01", expected: "INDEX_BACKEND_UNAVAILABLE" },
    { code: "57P01", expected: "INDEX_BACKEND_UNAVAILABLE" },
    { code: "57P03", expected: "INDEX_BACKEND_UNAVAILABLE" },
    { code: "ECONNREFUSED", expected: "INDEX_BACKEND_UNAVAILABLE" },
    { code: "ENOTFOUND", expected: "INDEX_BACKEND_UNAVAILABLE" },
    { code: "28P01", expected: "INDEX_BACKEND_UNAVAILABLE" },
    { code: "3D000", expected: "INDEX_BACKEND_UNAVAILABLE" },
  ] as const;

  for (const { code, expected } of cases) {
    it(`maps ${code} to ${expected} without leaking credentials`, async () => {
      const index = createPostgresSiteIndex({
        connectionString: CONNECTION,
        query: failingQuery(Object.assign(new Error("driver detail"), { code })),
      });
      const error = await index.countSites().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(IndexBackendError);
      expect((error as IndexBackendError).code).toBe(expected);
      const message = (error as IndexBackendError).message;
      expect(message).not.toContain("secret");
      expect(message).not.toContain(CONNECTION);
      if (code === "42P01") expect(message).toContain("awwwards-index --publish");
    });
  }

  it("maps a message containing timeout to INDEX_BACKEND_TIMEOUT", async () => {
    const index = createPostgresSiteIndex({
      connectionString: CONNECTION,
      query: failingQuery(new Error("connection timeout exceeded")),
    });
    await expect(index.getSites(100)).rejects.toMatchObject({ code: "INDEX_BACKEND_TIMEOUT" });
  });

  it("maps an injected query failure and succeeds on retry", async () => {
    let calls = 0;
    const flaky: Queryable = {
      async query() {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("Cannot find module 'pg'"), { code: "ERR_MODULE_NOT_FOUND" });
        }
        return { rows: [{ count: 3 }] };
      },
    };
    const index = createPostgresSiteIndex({ connectionString: CONNECTION, query: flaky });
    await expect(index.countSites()).rejects.toMatchObject({ code: "INDEX_BACKEND_UNAVAILABLE" });
    expect(await index.countSites()).toBe(3);
  });
});

describe("ensureSharedSchema", () => {
  it("issues the shared schema DDL in one simple-protocol query", async () => {
    const query = fakeQuery();
    await ensureSharedSchema(query);
    expect(query.calls).toHaveLength(1);
    expect(query.calls[0].sql).toContain("CREATE TABLE IF NOT EXISTS awwwards_sites");
    expect(query.calls[0].sql).toContain("GENERATED ALWAYS");
    expect(query.calls[0].sql).toContain("to_tsvector('english'");
    expect(query.calls[0].sql).toContain("awwwards_sites_search_idx");
    expect(query.calls[0].sql).toContain("CREATE TABLE IF NOT EXISTS awwwards_meta");
    expect(query.calls[0].params).toBeUndefined();
  });
});
