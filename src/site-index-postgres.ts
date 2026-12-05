import { canonicalizeTechnology } from "./awwwards.js";
import { IndexBackendError, type SiteIndex } from "./site-index.js";
import type { SiteSummary } from "./types.js";

/** Minimal pg-compatible query surface; tests inject a fake. */
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const SITE_COLUMNS =
  "slug, id, title, created_at, tags, thumbnail_path, live_url, detail_path, awards, studio, nominee";

const SHARED_SCHEMA = `
  CREATE TABLE IF NOT EXISTS awwwards_sites (
    slug text PRIMARY KEY, id bigint, title text, created_at bigint,
    tags text, thumbnail_path text, live_url text, detail_path text,
    awards text, studio text, nominee integer, fetched_at bigint
  );
  ALTER TABLE awwwards_sites ADD COLUMN IF NOT EXISTS search tsvector
    GENERATED ALWAYS AS (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(tags,'') || ' ' || coalesce(awards,''))) STORED;
  CREATE INDEX IF NOT EXISTS awwwards_sites_search_idx ON awwwards_sites USING gin (search);
  CREATE TABLE IF NOT EXISTS awwwards_meta (key text PRIMARY KEY, value text, fetched_at bigint);
`;

export async function ensureSharedSchema(query: Queryable): Promise<void> {
  await query.query(SHARED_SCHEMA);
}

/**
 * Turns free text into a tsquery of prefix terms. Only letters/digits survive,
 * so the result can never carry tsquery syntax from the input. Tokens go
 * through the same technology aliases as the SQLite FTS path, and each is
 * capped so a pasted hash cannot trip Postgres's word-length limit.
 */
export function toTsQuery(input: string, matchMode: "AND" | "OR" = "AND"): string | null {
  const tokens = input
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.flatMap((t) => canonicalizeTechnology(t).match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((t) => t.slice(0, 128));
  if (!tokens?.length) return null;
  return tokens.map((t) => `${t}:*`).join(matchMode === "OR" ? " | " : " & ");
}

/** "host:port" for diagnostics and error messages — never credentials. */
export function databaseHostFromUrl(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    if (!url.hostname) return "unknown";
    return `${url.hostname}:${url.port || "5432"}`;
  } catch {
    return "unknown";
  }
}

function mapError(error: unknown, host: string): IndexBackendError {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  // Driver messages can echo connection details, so only the host is surfaced.
  if (code === "57014" || /timeout/i.test(message)) {
    return new IndexBackendError("INDEX_BACKEND_TIMEOUT", `shared index query timed out on ${host}`);
  }
  if (code === "42P01") {
    return new IndexBackendError(
      "INDEX_BACKEND_UNAVAILABLE",
      `shared index schema not found on ${host}; run awwwards-index --publish`,
    );
  }
  return new IndexBackendError("INDEX_BACKEND_UNAVAILABLE", `shared index unavailable on ${host}`);
}

function invalidRow(slug: string, detail: string): IndexBackendError {
  return new IndexBackendError(
    "INDEX_BACKEND_UNAVAILABLE",
    `shared index row ${slug} has ${detail}`,
  );
}

function requireNumber(value: unknown, slug: string, field: string): number {
  if (value === null || value === undefined) throw invalidRow(slug, `invalid ${field}`);
  const n = Number(value);
  if (!Number.isFinite(n)) throw invalidRow(slug, `invalid ${field}`);
  return n;
}

function parseList(value: unknown, slug: string): string[] {
  if (value === null || value === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw invalidRow(slug, "invalid tags/awards JSON");
  }
  return Array.isArray(parsed) ? (parsed as string[]) : [];
}

function rowToSite(r: Record<string, unknown>): SiteSummary {
  const slug = String(r.slug);
  const text = (value: unknown): string => (value === null || value === undefined ? "" : String(value));
  return {
    slug,
    id: requireNumber(r.id, slug, "id"),
    title: text(r.title),
    createdAt: requireNumber(r.created_at, slug, "created_at"),
    tags: parseList(r.tags, slug),
    thumbnailPath: text(r.thumbnail_path),
    liveUrl: (r.live_url as string | null) ?? null,
    detailPath: text(r.detail_path),
    awards: parseList(r.awards, slug),
    studio: (r.studio as string | null) ?? null,
    nominee: Number(r.nominee) === 1 ? true : undefined,
  };
}

export function createPostgresSiteIndex(options: {
  connectionString: string;
  query?: Queryable;
  now?: () => number;
}): SiteIndex {
  const { connectionString, query, now = Date.now } = options;
  const host = databaseHostFromUrl(connectionString);
  // Shared by concurrent first queries; `pg` is only loaded when no query seam
  // is injected (tests, and any future pool reuse).
  let poolPromise: Promise<Queryable> | null = null;
  const resolveQuery = (): Promise<Queryable> => {
    if (query) return Promise.resolve(query);
    if (!poolPromise) {
      poolPromise = import("pg")
        .then(({ Pool }) => {
          const pool = new Pool({
            connectionString,
            max: 2,
            allowExitOnIdle: true,
            connectionTimeoutMillis: 5_000,
            statement_timeout: 10_000,
            query_timeout: 10_000,
          });
          // pg-pool re-emits idle-client errors; without a listener Node exits
          // on an unhandled 'error' event. The pool already dropped the client.
          pool.on("error", () => {});
          return pool as Queryable;
        })
        .catch((error: unknown) => {
          // A failed import/construction must not be memoised: the next
          // query gets a fresh chance to connect.
          poolPromise = null;
          throw error;
        });
    }
    return poolPromise;
  };
  const run = async (
    sql: string,
    params: unknown[],
  ): Promise<Record<string, unknown>[]> => {
    try {
      const q = await resolveQuery();
      return (await q.query(sql, params)).rows;
    } catch (error) {
      throw mapError(error, host);
    }
  };

  return {
    backend: "postgres",
    databaseHost: host,
    writable: false,
    async searchSites(text, maxAgeMs, limit, matchMode) {
      const tsquery = toTsQuery(text, matchMode);
      if (!tsquery) return null;
      const params: unknown[] = [tsquery];
      const conditions = ["search @@ to_tsquery('english', $1)"];
      if (Number.isFinite(maxAgeMs)) {
        params.push(now() - maxAgeMs);
        conditions.push(`fetched_at > $${params.length}`);
      }
      let sql = `select ${SITE_COLUMNS} from awwwards_sites
        where ${conditions.join(" and ")}
        order by ts_rank(search, to_tsquery('english', $1)) desc`;
      if (limit !== undefined) {
        params.push(limit);
        sql += ` limit $${params.length}`;
      }
      return (await run(sql, params)).map(rowToSite);
    },
    async getSites(maxAgeMs) {
      const params: unknown[] = [];
      let sql = `select ${SITE_COLUMNS} from awwwards_sites`;
      // getSites(Infinity) requests the stale fallback; "-Infinity" would
      // fail the bigint comparison, so the predicate is omitted instead.
      if (Number.isFinite(maxAgeMs)) {
        params.push(now() - maxAgeMs);
        sql += " where fetched_at > $1";
      }
      sql += " order by created_at desc";
      const rows = await run(sql, params);
      return rows.map(rowToSite);
    },
    async countSites() {
      const rows = await run("select count(*)::int as count from awwwards_sites", []);
      return Number(rows[0]?.count ?? 0);
    },
    async getMeta<T>(key: string, maxAgeMs: number) {
      const rows = await run(
        "select value, fetched_at from awwwards_meta where key = $1",
        [key],
      );
      const row = rows[0];
      if (!row) return null;
      // A NULL timestamp cannot prove freshness; Number(null) would read as 0.
      if (row.fetched_at === null || row.fetched_at === undefined) return null;
      const fetchedAt = Number(row.fetched_at);
      // A nonnumeric timestamp cannot prove freshness; treat it as stale.
      if (!Number.isFinite(fetchedAt) || fetchedAt <= now() - maxAgeMs) return null;
      try {
        return JSON.parse(String(row.value)) as T;
      } catch {
        throw new IndexBackendError(
          "INDEX_BACKEND_UNAVAILABLE",
          `shared index meta ${key} is not valid JSON`,
        );
      }
    },
    async upsertSites() {
      throw new IndexBackendError(
        "INDEX_READ_ONLY",
        "the shared index is read-only; run awwwards-index --publish",
      );
    },
  };
}
