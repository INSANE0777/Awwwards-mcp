import type { Cache } from "./cache.js";
import type { SiteIndex } from "./site-index.js";

export function sqliteSiteIndex(cache: Cache): SiteIndex {
  return {
    backend: "sqlite",
    databaseHost: null,
    writable: true,
    async searchSites(query, maxAgeMs, limit, matchMode) {
      return cache.searchSites(query, maxAgeMs, limit, matchMode);
    },
    async getSites(maxAgeMs) {
      return cache.getSites(maxAgeMs);
    },
    async countSites() {
      return cache.countSites();
    },
    async getMeta<T>(key: string, maxAgeMs: number) {
      return cache.getMeta<T>(key, maxAgeMs);
    },
    async upsertSites(sites) {
      cache.upsertSites(sites);
    },
  };
}
