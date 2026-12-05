import type { Cache } from "./cache.js";
import { INDEX_LOCK_STALE_MS, INDEX_STALE_MS } from "./indexer.js";
import type { Categories } from "./types.js";

export function readIndexStatus(cache: Cache) {
  const status = cache.getMeta<{
    finishedAt?: number; pagesDone: number; pagesTotal: number; lastError?: string;
  }>("index:status", Number.POSITIVE_INFINITY);
  const progress = cache.getMeta<string[]>("index:progress", Number.POSITIVE_INFINITY);
  const lock = cache.getMeta<{ startedAt: number }>("index:lock", Number.POSITIVE_INFINITY);
  const now = Date.now();
  const finishedAt = status?.finishedAt ?? null;
  const lockAge = lock ? now - lock.startedAt : null;
  const indexAge = finishedAt === null ? null : Math.max(0, now - finishedAt);
  const active = lockAge !== null && lockAge < INDEX_LOCK_STALE_MS;
  const categoryTotal = cache.getMeta<Categories>("categories", Number.POSITIVE_INFINITY)?.filters.length;
  return {
    sitesCount: cache.countSites(),
    progress: {
      pagesDone: progress?.length ?? (active ? 0 : status?.pagesDone ?? 0),
      pagesTotal: active ? categoryTotal ?? status?.pagesTotal ?? 0 : status?.pagesTotal ?? categoryTotal ?? 0,
    },
    lastSuccessfulFinishAt: finishedAt,
    lastError: status?.lastError ?? null,
    lock: {
      startedAt: lock?.startedAt ?? null,
      active,
      stale: lockAge !== null && lockAge >= INDEX_LOCK_STALE_MS,
    },
    indexFreshness: {
      stale: indexAge === null || indexAge >= INDEX_STALE_MS,
      ageMs: indexAge,
      staleAfterMs: INDEX_STALE_MS,
    },
  };
}
