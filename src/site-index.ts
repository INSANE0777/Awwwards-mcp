import type { SiteSummary } from "./types.js";

export type SiteIndexBackend = "sqlite" | "postgres";

export class IndexBackendError extends Error {
  constructor(
    readonly code: "INDEX_BACKEND_UNAVAILABLE" | "INDEX_BACKEND_TIMEOUT" | "INDEX_READ_ONLY",
    message: string,
  ) {
    super(message);
    this.name = "IndexBackendError";
  }
}

export interface SiteIndex {
  readonly backend: SiteIndexBackend;
  readonly databaseHost: string | null;
  readonly writable: boolean;
  searchSites(query: string, maxAgeMs: number, limit?: number, matchMode?: "AND" | "OR"): Promise<SiteSummary[] | null>;
  getSites(maxAgeMs: number): Promise<SiteSummary[]>;
  countSites(): Promise<number>;
  getMeta<T>(key: string, maxAgeMs: number): Promise<T | null>;
  upsertSites(sites: SiteSummary[]): Promise<void>;
}
