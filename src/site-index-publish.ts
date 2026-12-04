import type { Cache } from "./cache.js";
import { INDEX_LOCK_STALE_MS } from "./indexer.js";
import {
  databaseHostFromUrl,
  ensureSharedSchema,
  type Queryable,
} from "./site-index-postgres.js";

const SITE_COLUMNS =
  "slug, id, title, created_at, tags, thumbnail_path, live_url, detail_path, awards, studio, nominee, fetched_at";
const COLUMN_COUNT = 12;
const BATCH_SIZE = 500;

export class PublishRefusedError extends Error {
  constructor(message = "no completed local index to publish; run awwwards-index first") {
    super(message);
    this.name = "PublishRefusedError";
  }
}

/** Driver messages can echo the URL, so drop the URL and password before use. */
function redact(text: string, connectionString: string): string {
  let out = connectionString ? text.split(connectionString).join("[redacted]") : text;
  try {
    const parsed = new URL(connectionString);
    // Replace the serialized form first: decoding can throw for passwords with
    // a literal "%", and that must not skip the encoded replacement.
    if (parsed.password) out = out.split(parsed.password).join("[redacted]");
    try {
      const decoded = decodeURIComponent(parsed.password);
      if (decoded) out = out.split(decoded).join("[redacted]");
    } catch {
      /* malformed escape: the serialized form is already replaced */
    }
    for (const key of ["password", "sslpassword"]) {
      const value = parsed.searchParams.get(key);
      if (value) out = out.split(value).join("[redacted]");
    }
  } catch {
    /* not a URL: the full-string replacement is all we can do */
  }
  return out;
}

function publishError(error: unknown, connectionString: string, host: string): Error {
  const code = (error as { code?: unknown } | null)?.code;
  const raw = errorMessage(error);
  // A blank driver message must not leave a dangling colon in the CLI output.
  const message = redact(raw || "connection failed", connectionString);
  // Keep the driver's explanation: a bare code like 28P01 does not tell an
  // operator what to fix, and `message` is already sanitized.
  const detail =
    code === undefined || code === null || code === "" ? message : `${String(code)}: ${message}`;
  return new Error(`publish failed on ${host}: ${detail}`);
}

function errorMessage(error: unknown): string {
  if (error instanceof AggregateError) {
    const nested = error.errors.map((inner) => errorMessage(inner)).filter((line) => line !== "");
    if (nested.length > 0) return nested.join("; ");
  }
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  const fallback = String(error).trim();
  return fallback === "[object Object]" ? "" : fallback;
}

export async function publishSiteIndex(options: {
  cache: Cache;
  connectionString: string;
  query?: Queryable;
  log?: (line: string) => void;
}): Promise<{ rows: number; durationMs: number; host: string }> {
  const { cache, connectionString, query, log } = options;
  const host = databaseHostFromUrl(connectionString);
  const startedAt = Date.now();

  const status = cache.getMeta<{ finishedAt?: number; lastError?: string }>(
    "index:status",
    Number.POSITIVE_INFINITY,
  );
  if (
    typeof status?.finishedAt !== "number" ||
    !Number.isFinite(status.finishedAt) ||
    status.lastError
  ) {
    throw new PublishRefusedError();
  }
  // A live lock means a crawl is running (or just crashed); its partial rows
  // must not overwrite a good shared snapshot.
  const lock = cache.getMeta<{ startedAt?: number }>("index:lock", Number.POSITIVE_INFINITY);
  if (lock && typeof lock.startedAt === "number" && Date.now() - lock.startedAt < INDEX_LOCK_STALE_MS) {
    throw new PublishRefusedError("an index run is in progress; wait for it to finish before publishing");
  }

  const sites = cache.getSites(Number.MAX_SAFE_INTEGER);
  const categories = cache.getMeta<unknown>("categories", Number.POSITIVE_INFINITY);
  const fetchedAt = Date.now();
  const metas = [
    { key: "index:status", value: JSON.stringify(status) },
    ...(categories === null
      ? []
      : [{ key: "categories", value: JSON.stringify(categories) }]),
  ];

  log?.(`awwwards-index: publishing ${sites.length} sites to ${host}`);

  const publish = async (db: Queryable) => {
    let began = false;
    try {
      await ensureSharedSchema(db);
      await db.query("BEGIN");
      began = true;
      await db.query("DELETE FROM awwwards_sites");
      for (let i = 0; i < sites.length; i += BATCH_SIZE) {
        const params: unknown[] = [];
        const tuples = sites.slice(i, i + BATCH_SIZE).map((site, row) => {
          params.push(
            site.slug,
            site.id,
            site.title,
            site.createdAt,
            JSON.stringify(site.tags),
            site.thumbnailPath,
            site.liveUrl,
            site.detailPath,
            JSON.stringify(site.awards),
            site.studio ?? null,
            site.nominee === true ? 1 : 0,
            fetchedAt,
          );
          const placeholders = Array.from(
            { length: COLUMN_COUNT },
            (_, column) => `$${row * COLUMN_COUNT + column + 1}`,
          );
          return `(${placeholders.join(", ")})`;
        });
        await db.query(
          `INSERT INTO awwwards_sites (${SITE_COLUMNS}) VALUES ${tuples.join(", ")}`,
          params,
        );
      }
      for (const meta of metas) {
        await db.query(
          "INSERT INTO awwwards_meta (key, value, fetched_at) VALUES ($1, $2, $3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, fetched_at = EXCLUDED.fetched_at",
          [meta.key, meta.value, fetchedAt],
        );
      }
      await db.query("COMMIT");
    } catch (error) {
      if (began) {
        try {
          await db.query("ROLLBACK");
        } catch {
          /* connection already gone; nothing left to roll back */
        }
      }
      throw publishError(error, connectionString, host);
    }
    return { rows: sites.length, durationMs: Date.now() - startedAt, host };
  };

  if (query) return publish(query);

  const { Client } = await import("pg");
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 10_000,
    query_timeout: 10_000,
  });
  // pg emits idle/socket failures on the client; without a listener Node
  // throws ERR_UNHANDLED_ERROR and the process dies before the finally runs.
  // connect()/query() still reject with the same failure.
  client.on("error", () => {});
  try {
    try {
      await client.connect();
    } catch (error) {
      throw publishError(error, connectionString, host);
    }
    return await publish({ query: (sql, params) => client.query(sql, params) });
  } finally {
    try {
      await client.end();
    } catch {
      /* connect may have failed before a session existed */
    }
  }
}
