import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwwwardsClient } from "../src/awwwards.js";
import { Cache } from "../src/cache.js";
import { createHandlers } from "../src/server.js";
import type { SiteIndex } from "../src/site-index.js";
import type { SiteSummary } from "../src/types.js";

const dirs: string[] = [];
const tmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), "awwwards-index-handlers-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function site(overrides: Partial<SiteSummary> = {}): SiteSummary {
  return {
    id: 1, slug: "s1", title: "Cool Studio", createdAt: 1789516800,
    tags: ["WebGL", "3D"], thumbnailPath: "submissions/2026/08/abc.jpg",
    liveUrl: "https://example.com", detailPath: "/sites/s1",
    awards: ["Site of the Day"], ...overrides,
  };
}

// One parseable site card per entry: parseListing reads the
// data-collectable-model-value JSON blob and the card's /sites/ href.
function listingPage(cards: Array<{ slug: string; title: string; tags?: string[] }>): string {
  return cards.map(({ slug, title, tags = [] }) => {
    const blob = JSON.stringify({
      collectableIdentifier: slug,
      collectableImage: `submissions/${slug}.jpg`,
      collectableTitle: title,
      id: 1,
      images: { thumbnail: `submissions/${slug}.jpg` },
      slug,
      title,
      createdAt: 1789516800,
      tags,
      type: "submission",
    }).replace(/\//g, "\\/").replace(/"/g, "&quot;");
    return `<li class="col-3 js-collectable" data-controller="collectable" data-collectable-model-value="${blob}">` +
      `<a href="/sites/${slug}"><span class="figure-rollover__bt" href="https://example.com/${slug}"></span></a></li>`;
  }).join("\n");
}

function clientFor(html: string) {
  const fetchFn = vi.fn(async () => new Response(html, { status: 200 }));
  const client = new AwwwardsClient({ fetchFn: fetchFn as unknown as typeof fetch });
  vi.spyOn(client, "getThumbnail").mockResolvedValue(Buffer.from("jpeg"));
  return { client, fetchFn };
}

describe("search_sites via SiteIndex", () => {
  it("serves hits from the injected index without reading cache.searchSites", async () => {
    const cache = new Cache(tmpDir());
    const searchSites = vi.fn(async () => [site({ slug: "indexed", title: "Indexed Studio" })]);
    const index: SiteIndex = {
      backend: "sqlite",
      databaseHost: null,
      writable: true,
      searchSites,
      getSites: vi.fn(async () => []),
      countSites: vi.fn(async () => 1),
      getMeta: async () => null,
      upsertSites: vi.fn(async () => {}),
    };
    const cacheSearch = vi.spyOn(cache, "searchSites");
    const { client, fetchFn } = clientFor(listingPage([]));

    const res = await createHandlers({ client, cache, siteIndex: index })
      .search_sites({ query: "indexed", count: 1 });

    const body = (res.content[0] as { type: "text"; text: string }).text;
    expect(body).toContain("Indexed Studio");
    expect(body).toContain("slug: indexed");
    expect(searchSites).toHaveBeenCalledTimes(1);
    expect(cacheSearch).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("get_index_status via SiteIndex", () => {
  it("reads status and counts from the injected index", async () => {
    const cache = new Cache(tmpDir());
    const finishedAt = Date.now() - 1000;
    const getMeta = vi.fn(async <T,>(key: string): Promise<T | null> =>
      (key === "index:status"
        ? { finishedAt, pagesDone: 2, pagesTotal: 5, lastError: "blocked" }
        : null) as T | null,
    );
    const index: SiteIndex = {
      backend: "postgres",
      databaseHost: "injected.example:6543",
      writable: false,
      searchSites: vi.fn(async () => null),
      getSites: vi.fn(async () => []),
      countSites: vi.fn(async () => 42),
      getMeta,
      upsertSites: vi.fn(async () => {}),
    };
    const { client } = clientFor(listingPage([]));

    const res = await createHandlers({ client, cache, siteIndex: index }).get_index_status();

    const body = JSON.parse((res.content[0] as { type: "text"; text: string }).text);
    expect(body).toMatchObject({
      sitesCount: 42,
      backend: "postgres",
      databaseHost: "injected.example:6543",
      progress: { pagesDone: 2, pagesTotal: 5 },
      lastSuccessfulFinishAt: finishedAt,
      lastError: "blocked",
    });
    // Host:port only — a userinfo separator would mean credentials leaked.
    expect(JSON.stringify(body)).not.toContain("@");
    expect(getMeta).toHaveBeenCalledWith("categories", expect.any(Number));
  });
});

describe("read-only SiteIndex", () => {
  it("serves freshly scraped rows without calling upsertSites", async () => {
    const cache = new Cache(tmpDir());
    const upsertSites = vi.fn(async () => {});
    const searchSites = vi.fn(async () => [] as SiteSummary[] | null);
    const index: SiteIndex = {
      backend: "postgres",
      databaseHost: "db.example:5432",
      writable: false,
      searchSites,
      getSites: vi.fn(async () => []),
      countSites: vi.fn(async () => 0),
      getMeta: async () => null,
      upsertSites,
    };
    const cacheUpsert = vi.spyOn(cache, "upsertSites");
    const { client, fetchFn } = clientFor(listingPage([
      { slug: "fresh-1", title: "Fresh One", tags: ["WebGL"] },
      { slug: "fresh-2", title: "Fresh Two", tags: ["3D"] },
    ]));

    const res = await createHandlers({ client, cache, siteIndex: index })
      .search_sites({ query: "fresh", count: 2 });

    const body = (res.content[0] as { type: "text"; text: string }).text;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(searchSites).toHaveBeenCalledTimes(1);
    expect(body).toContain("Fresh One");
    expect(body).toContain("Fresh Two");
    expect(upsertSites).not.toHaveBeenCalled();
    expect(cacheUpsert).not.toHaveBeenCalled();
    expect(cache.countSites()).toBe(0);
  });

  it("tops up a partial window without writing to a read-only index", async () => {
    const cache = new Cache(tmpDir());
    const upsertSites = vi.fn(async () => {});
    const cached = site({ slug: "cached-1", title: "Cached One", createdAt: 1789516700 });
    const index: SiteIndex = {
      backend: "postgres",
      databaseHost: "db.example:5432",
      writable: false,
      searchSites: vi.fn(async () => [cached]),
      getSites: vi.fn(async () => []),
      countSites: vi.fn(async () => 1),
      getMeta: async () => null,
      upsertSites,
    };
    const cacheUpsert = vi.spyOn(cache, "upsertSites");
    const { client, fetchFn } = clientFor(listingPage([
      { slug: "fresh-1", title: "Fresh One", tags: ["WebGL"] },
    ]));

    // One cached hit with count 2 makes the window partial, which takes the
    // top-up branch — the second upsert guard.
    const res = await createHandlers({ client, cache, siteIndex: index })
      .search_sites({ query: "fresh", count: 2 });

    const body = (res.content[0] as { type: "text"; text: string }).text;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(body).toContain("Fresh One");
    expect(body).toContain("Cached One");
    expect(upsertSites).not.toHaveBeenCalled();
    expect(cacheUpsert).not.toHaveBeenCalled();
  });
});
