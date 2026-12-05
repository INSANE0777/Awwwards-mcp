import type { Cache } from "./cache.js";
import type { SiteIndex } from "./site-index.js";
import { createPostgresSiteIndex } from "./site-index-postgres.js";
import { sqliteSiteIndex } from "./site-index-sqlite.js";

export { databaseHostFromUrl } from "./site-index-postgres.js";

/** "postgres://***@host:port/path" ΓÇö diagnostics only, never credentials. */
export function redactDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    // A parsed URL can still be useless (opaque path, empty host, wrong scheme);
    // echoing any part of it risks leaking credentials from the path.
    if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.host === "") {
      return "postgres://***";
    }
    const credentials = parsed.username || parsed.password ? "***@" : "";
    // A pathname is only safe when it cannot carry userinfo-shaped text.
    const path = /@|%40/i.test(parsed.pathname) ? "" : parsed.pathname;
    return `${parsed.protocol}//${credentials}${parsed.host}${path}`;
  } catch {
    return "postgres://***";
  }
}

/** Validates a shared-index URL; the message never echoes the value. */
export function assertPostgresUrl(value: string): URL {
  let parsed: URL | null = null;
  try {
    parsed = new URL(value);
  } catch {
    // Unparsable values get the same scheme error; the value is never echoed.
  }
  // A host-less value ("postgres://", "postgres:foo") parses but cannot name a
  // shared index, so it is rejected with the same scheme-only message.
  if (!parsed || (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") || parsed.host === "") {
    throw new Error(
      "AWWWARDS_MCP_DATABASE_URL must be a postgres:// or postgresql:// URL",
    );
  }
  return parsed;
}

export function selectSiteIndex(
  cache: Cache,
  env: NodeJS.ProcessEnv = process.env,
): SiteIndex {
  const connectionString = env.AWWWARDS_MCP_DATABASE_URL?.trim();
  if (!connectionString) return sqliteSiteIndex(cache);
  assertPostgresUrl(connectionString);
  return createPostgresSiteIndex({ connectionString });
}
