import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache } from "../src/cache.js";
import { sqliteSiteIndex } from "../src/site-index-sqlite.js";
import type { SiteSummary } from "../src/types.js";

const dirs: string[] = [];
const tmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), "awwwards-mcp-test-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// Accepts a bare slug or an overrides object (e.g. site({ slug, title, tags })).
const site = (spec: string | Partial<SiteSummary>): SiteSummary => {
  const over: Partial<SiteSummary> = typeof spec === "string" ? { slug: spec } : spec;
  return {
    id: 1,
    slug: over.slug ?? "a",
    title: "Test Site",
    createdAt: 1789516800,
    tags: ["3D", "WebGL"],
    thumbnailPath: "submissions/2026/08/abc.jpg",
    liveUrl: "https://example.com",
    detailPath: `/sites/${over.slug ?? "a"}`,
    awards: ["Site of the Day"],
    ...over,
  };
};

describe("sqliteSiteIndex", () => {
  it("reports the sqlite backend capabilities", () => {
    const index = sqliteSiteIndex(new Cache(tmpDir()));
    expect(index.backend).toBe("sqlite");
    expect(index.databaseHost).toBeNull();
    expect(index.writable).toBe(true);
  });

  it("forwards search, list, count and upsert to the Cache", async () => {
    const cache = new Cache(tmpDir());
    const index = sqliteSiteIndex(cache);
    // Distinct titles so the FTS query "a" (prefix) matches only slug "a";
    // slugs themselves are not indexed by sites_fts.
    cache.upsertSites([
      site({ slug: "a", title: "Alpha Studio" }),
      site({ slug: "b", title: "Beta Studio" }),
    ]);

    const hits = await index.searchSites("a", 10_000);
    expect(hits!.map((s) => s.slug)).toEqual(["a"]);
    // limit and matchMode are forwarded: OR matches both titles, limit keeps one.
    expect((await index.searchSites("alpha beta", 10_000, 1, "OR"))?.length).toBe(1);
    // No usable token keeps the null contract that selects the legacy fallback.
    expect(await index.searchSites("!!!", 10_000)).toBeNull();
    expect(await index.countSites()).toBe(2);
    expect((await index.getSites(10_000)).map((s) => s.slug).sort()).toEqual(["a", "b"]);

    await index.upsertSites([site("c")]);
    expect(await index.countSites()).toBe(3);
  });

  it("forwards meta reads", async () => {
    const cache = new Cache(tmpDir());
    const index = sqliteSiteIndex(cache);
    cache.setMeta("index:meta", { hello: "world" });
    expect(await index.getMeta("index:meta", 10_000)).toEqual({ hello: "world" });
    expect(await index.getMeta("missing", 10_000)).toBeNull();
  });
});
