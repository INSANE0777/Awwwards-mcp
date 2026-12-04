// Records Atlas search benchmark results in Postgres so p50/p95 can be
// compared across releases instead of living in committed JSON files.
//
// Optional: only runs when DATABASE_URL is a Neon connection string, because
// the script queries through @neondatabase/serverless over Neon's HTTP
// endpoint. A wire-protocol-only Postgres URL will not work here. The
// published package does not ship scripts/, so this is maintainer tooling.
//
// Usage:
//   npm run atlas:search:bench -- --out bench.json
//   DATABASE_URL=postgres://...neon.tech/... npm run bench:history -- bench.json
//   npm run bench:history -- bench.json --dry-run   # print the row, no network
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const KNOWN_FLAGS = new Set(["--dry-run", "--help", "-h"]);
const flags = args.filter((arg) => arg.startsWith("-"));
const unknown = flags.filter((flag) => !KNOWN_FLAGS.has(flag));
const positional = args.filter((arg) => !arg.startsWith("-"));
const usage = () => {
  console.error("usage: npm run bench:history -- <bench.json> [--dry-run]");
  console.error("       create <bench.json> with: npm run atlas:search:bench -- --out bench.json");
};

if (unknown.length > 0) {
  console.error(`bench:history: unknown flag ${unknown.join(", ")}`);
  usage();
  process.exit(2);
}
if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}
if (positional.length !== 1) {
  usage();
  process.exit(2);
}

const dryRun = args.includes("--dry-run");
const [file] = positional;
const summary = JSON.parse(readFileSync(file, "utf8"));
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const sha = (process.env.GITHUB_SHA ?? "").trim();
const row = {
  package_version: version,
  git_sha: sha === "" ? null : sha,
  node_version: process.version,
  platform: `${process.platform}/${process.arch}`,
  summary,
};

if (dryRun) {
  console.log(JSON.stringify(row, null, 2));
  process.exit(0);
}

const url = (process.env.DATABASE_URL ?? "").trim();
if (!url) {
  console.error("bench:history: set DATABASE_URL (Neon dashboard -> Connect) or pass --dry-run");
  process.exit(2);
}

const { neon } = await import("@neondatabase/serverless");
const sql = neon(url);

await sql`create table if not exists atlas_search_bench (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  package_version text not null,
  git_sha text,
  node_version text not null,
  platform text not null,
  summary jsonb not null
)`;

const inserted = await sql`insert into atlas_search_bench (package_version, git_sha, node_version, platform, summary)
  values (${row.package_version}, ${row.git_sha}, ${row.node_version}, ${row.platform}, ${JSON.stringify(row.summary)}::jsonb)
  returning id, created_at`;
console.log(`bench:history: recorded run ${inserted[0]?.id} (${String(inserted[0]?.created_at)})`);

const recent = await sql`select package_version, created_at from atlas_search_bench order by created_at desc limit 5`;
for (const entry of recent) console.log(`  ${entry.package_version}  ${String(entry.created_at)}`);
