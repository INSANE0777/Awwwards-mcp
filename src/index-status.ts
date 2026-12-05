import { INDEX_LOCK_STALE_MS, INDEX_STALE_MS } from "./indexer.js";
import type { Categories } from "./types.js";

// The local cache answers synchronously and the shared Postgres index answers
// asynchronously; awaiting both keeps one status shape.
export type IndexStatusReader = {
  getMeta<T>(key: string, maxAgeMs: number): T | null | Promise<T | null>;
  countSites(): number | Promise<number>;
};

export async function readIndexStatus(index: IndexStatusReader) {
  const status = await index.getMeta<{
    finishedAt?: number; pagesDone: number; pagesTotal: number; lastError?: string;
  }>("index:status", Number.POSITIVE_INFINITY);
  const progress = await index.getMeta<string[]>("index:progress", Number.POSITIVE_INFINITY);
  const lock = await index.getMeta<{ startedAt: number }>("index:lock", Number.POSITIVE_INFINITY);
  const now = Date.now();
  const finishedAt = status?.finishedAt ?? null;
  const lockAge = lock ? now - lock.startedAt : null;
  const indexAge = finishedAt === null ? null : Math.max(0, now - finishedAt);
  const active = lockAge !== null && lockAge < INDEX_LOCK_STALE_MS;
  const categoryTotal = (await index.getMeta<Categories>("categories", Number.POSITIVE_INFINITY))?.filters.length;
  return {
    sitesCount: await index.countSites(),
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
