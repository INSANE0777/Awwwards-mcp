import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache } from "../src/cache.js";
import type { SiteIndex } from "../src/site-index.js";
import { createPostgresSiteIndex } from "../src/site-index-postgres.js";
import { publishSiteIndex } from "../src/site-index-publish.js";
import { sqliteSiteIndex } from "../src/site-index-sqlite.js";
import type { SiteSummary } from "../src/types.js";

// Live Postgres parity checks are opt-in: without a disposable database URL
// the suite is skipped before any Cache is built or connection is opened.
const url = process.env.AWWWARDS_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

const NOW = 1_780_000_000_000; // fixed cache clock; publish stamps the real fetched_at
const SITE_COUNT = 30;
const NAMED_TITLES: Record<number, string> = {
  1: "Design Studio",
  2: "Designing Studio",
  3: "Alpha Lab",
  4: "Beta Lab",
};

function seedSite(n: number): SiteSummary {
  const slug = `site-${String(n).padStart(2, "0")}`;
  return {
    id: n,
    slug,
    title: NAMED_TITLES[n] ?? `Portfolio ${String(n).padStart(2, "0")}`,
    createdAt: 1_700_000_000 + (SITE_COUNT + 1 - n), // site-01 newest
    tags: n % 2 === 1 ? ["WebGL", "3D"] : ["3D"],
    thumbnailPath: `submissions/2026/08/${n}.jpg`,
    liveUrl: null,
    detailPath: `/sites/${slug}`,
    awards: ["Site of the Day"],
    studio: null,
    nominee: false,
  };
}

const SEED_SITES = Array.from({ length: SITE_COUNT }, (_, i) => seedSite(i + 1));
const ALL_SLUGS = SEED_SITES.map((s) => s.slug);
const WEBGL_SLUGS = SEED_SITES.filter((s) => s.tags.includes("WebGL")).map((s) => s.slug);

function slugSet(sites: SiteSummary[] | null): Set<string> {
  return new Set((sites ?? []).map((s) => s.slug));
}

function fmt(set: Set<string>): string {
  return [...set].sort().join(", ") || "(none)";
}

suite("site index parity: SQLite vs Postgres", () => {
  let cacheDir = "";
  let sqlite!: SiteIndex;
  let postgres!: SiteIndex;
  let published = false;

  beforeAll(async () => {
    if (!url) throw new Error("AWWWARDS_TEST_DATABASE_URL is required");
    cacheDir = mkdtempSync(join(tmpdir(), "awwwards-pg-parity-"));
    const cache = new Cache(cacheDir, () => NOW);
    cache.upsertSites(SEED_SITES);
    cache.setMeta("index:status", {
      finishedAt: NOW,
      pagesDone: SITE_COUNT,
      pagesTotal: SITE_COUNT,
    });
    cache.setMeta("categories", { colors: ["#101010"], filters: ["3d", "webgl"] });

    await publishSiteIndex({ cache, connectionString: url });
    published = true;

    sqlite = sqliteSiteIndex(cache);
    postgres = createPostgresSiteIndex({ connectionString: url });
  });

  afterAll(async () => {
    try {
      if (published && url) {
        const { Client } = await import("pg");
        const client = new Client({ connectionString: url });
        try {
          await client.connect();
          await client.query("DELETE FROM awwwards_sites");
          await client.query("DELETE FROM awwwards_meta");
        } finally {
          await client.end().catch(() => {});
        }
      }
    } finally {
      if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  async function expectSearchParity(term: string): Promise<Set<string>> {
    const [sqliteSites, postgresSites] = await Promise.all([
      sqlite.searchSites(term, Infinity),
      postgres.searchSites(term, Infinity),
    ]);
    const fromSqlite = slugSet(sqliteSites);
    const fromPostgres = slugSet(postgresSites);
    expect(
      fromPostgres,
      `search "${term}" differs\n  sqlite:   ${fmt(fromSqlite)}\n  postgres: ${fmt(fromPostgres)}`,
    ).toEqual(fromSqlite);
    return fromSqlite;
  }

  it("agrees on plain, stemmed, prefix, and tag terms", async () => {
    expect(await expectSearchParity("Studio")).toEqual(new Set(["site-01", "site-02"]));
    expect(await expectSearchParity("design")).toEqual(new Set(["site-01", "site-02"]));
    expect(await expectSearchParity("Alp")).toEqual(new Set(["site-03"]));
    expect(await expectSearchParity("webgl")).toEqual(new Set(WEBGL_SLUGS));
  });

  it("returns the same 30 sites and count", async () => {
    const [sqliteSites, postgresSites, sqliteCount, postgresCount] = await Promise.all([
      sqlite.getSites(Infinity),
      postgres.getSites(Infinity),
      sqlite.countSites(),
      postgres.countSites(),
    ]);
    const fromSqlite = slugSet(sqliteSites);
    const fromPostgres = slugSet(postgresSites);
    expect(
      fromPostgres,
      `getSites(Infinity) differs\n  sqlite:   ${fmt(fromSqlite)}\n  postgres: ${fmt(fromPostgres)}`,
    ).toEqual(fromSqlite);
    expect(fromSqlite).toEqual(new Set(ALL_SLUGS));
    expect(postgresCount, `countSites differs: sqlite=${sqliteCount} postgres=${postgresCount}`).toBe(
      sqliteCount,
    );
    expect(sqliteCount).toBe(SITE_COUNT);
  });

  it("round-trips index:status meta", async () => {
    const [fromSqlite, fromPostgres] = await Promise.all([
      sqlite.getMeta<{ pagesDone: number; pagesTotal: number }>("index:status", Infinity),
      postgres.getMeta<{ pagesDone: number; pagesTotal: number }>("index:status", Infinity),
    ]);
    expect(fromSqlite).toMatchObject({ pagesDone: SITE_COUNT, pagesTotal: SITE_COUNT });
    expect(
      fromPostgres,
      `getMeta("index:status") differs: sqlite=${JSON.stringify(fromSqlite)} postgres=${JSON.stringify(fromPostgres)}`,
    ).toMatchObject({ pagesDone: SITE_COUNT, pagesTotal: SITE_COUNT });
  });
});
