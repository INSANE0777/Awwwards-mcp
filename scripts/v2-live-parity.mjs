#!/usr/bin/env node
// Manual live parity check: starts two real MCP stdio servers, one legacy full
// (AWWWARDS_MCP_PROFILE=full) and one default v2 (AWWWARDS_MCP_PROFILE unset),
// then runs equivalent calls for every mapped v2 operation and compares the
// normalized results. Cached cases copy the local cache snapshot (override with
// AWWWARDS_MCP_PARITY_CACHE_DB); browser/network cases use a loopback fixture.
// Volatile fields (timestamps, temp paths, measured perf samples) are ignored.
// Not part of CI: needs dist/, Chromium and (for cached cases) a cache snapshot.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startMcpClient } from "./qualify/mcp-client.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const cli = join(repo, "dist", "cli.js");
const realCache = process.env.AWWWARDS_MCP_PARITY_CACHE_DB ?? join(homedir(), ".awwwards-mcp", "cache.db");
const hasSourceCache = existsSync(realCache);
if (!hasSourceCache) {
  console.log(`SKIP cached-data cases: no cache snapshot at ${realCache}`);
}
const root = mkdtempSync(join(tmpdir(), "aww-v2-live-parity-"));
const caches = {
  legacy: join(root, "cache-legacy"),
  v2: join(root, "cache-v2"),
};
const { Cache } = await import(pathToFileURL(join(repo, "dist", "cache.js")).href);
const lockStartedAt = Date.now();
for (const dir of Object.values(caches)) {
  mkdirSync(dir, { recursive: true });
  if (hasSourceCache) copyFileSync(realCache, join(dir, "cache.db"));
  const now = Date.now();
  writeFileSync(join(dir, "version-check.json"), JSON.stringify({ checkedAt: now, latest: pkg.version }));
  writeFileSync(join(dir, "env-check.json"), JSON.stringify({ checkedAt: now }));
  // No cache snapshot (or a stale one) would make both children start live
  // background crawls and diverge; a fresh lock disables auto-indexing.
  const cache = new Cache(dir);
  const status = cache.getMeta("index:status", Number.POSITIVE_INFINITY);
  const stale = !status?.finishedAt || Date.now() - Number(status.finishedAt) >= 7 * 24 * 60 * 60 * 1000;
  if (stale) cache.setMeta("index:lock", { startedAt: lockStartedAt });
}

const fixtures = new Map();
const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
  `<style>html,body{margin:0}header{height:80px;background:#333}#hero{height:500px;background:#111;color:#fff}` +
  `#hero h1{margin:0;padding:40px;font-size:40px}.card{padding:20px;background:#222;color:#fff}` +
  `.card:hover .title{color:#c00}.fade{height:100px;background:#444}` +
  `.anim{height:100px;background:#555}</style></head><body>` +
  `${body}</body></html>`;
const body = `<header></header><section id="hero"><h1>Live parity fixture</h1>` +
  `<div class="card"><h2 class="title">Card</h2></div></section>` +
  `<section id="work"><div class="anim">Moving</div><img src="/pixel.png" width="200" height="120" alt="pixel"></section>` +
  `<section id="contact"><p>Contact</p></section><footer>Footer</footer><script src="/app.js"></script>`;
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/pixel.png") {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(pixel);
    return;
  }
  if (url === "/app.js") {
    res.writeHead(200, { "content-type": "application/javascript" });
    res.end("window.__liveParity = true;\n");
    return;
  }
  if (url === "/reference.html" || url === "/build.html" || url === "/flow-a.html" || url === "/flow-b.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page(`fixture ${url}`, body.replace("Live parity fixture", `Live parity ${url}`)));
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(page("Live parity fixture", body));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;

function envFor(profile) {
  const env = {
    ...process.env,
    AWWWARDS_CACHE_DIR: caches[profile],
    AWWWARDS_AUTO_UPDATE: "0",
    AWWWARDS_MCP_DEBUG_MEMORY: "0",
  };
  delete env.AWARDS_MCP_PROFILE;
  delete env.AWARDS_MCP_ATLAS;
  delete env.AWWWARDS_MCP_ATLAS;
  if (profile === "legacy") env.AWWWARDS_MCP_PROFILE = "full";
  else delete env.AWWWARDS_MCP_PROFILE;
  return env;
}

async function start(profile) {
  const client = await startMcpClient({
    command: process.execPath,
    args: [cli],
    cwd: repo,
    env: envFor(profile),
    label: profile,
    requestTimeoutMs: 120_000,
  });
  await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "v2-live-parity", version: "1" },
  });
  client.notify("notifications/initialized");
  return client;
}

const clients = { legacy: await start("legacy"), v2: await start("v2") };

function normalizeValue(value, profile, extraReplace = []) {
  if (typeof value === "string") {
    let out = value;
    out = out.replaceAll(caches.legacy, "<CACHE>").replaceAll(caches.v2, "<CACHE>");
    out = out.replaceAll(caches.legacy.replaceAll("\\", "/"), "<CACHE>");
    out = out.replaceAll(caches.v2.replaceAll("\\", "/"), "<CACHE>");
    for (const [a, b] of extraReplace) out = out.split(a).join(b);
    out = out.replace(/awwwards-chunks-[A-Za-z0-9]+/g, "<CHUNKS>");
    out = out.replace(/file:\/\/\/[^"\s]*<CACHE>/g, "<CACHE>");
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, profile, extraReplace));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeValue(v, profile, extraReplace);
    return out;
  }
  return value;
}

function normalizeResult(result, profile, options = {}) {
  if (!result) return result;
  const copy = structuredClone(result);
  if (copy.content) {
    for (const block of copy.content) {
      if (block.type === "image" && typeof block.data === "string") {
        block.dataHash = createHash("sha256").update(block.data).digest("hex");
        block.data = "<IMAGE>";
      }
      if (block.type === "text" && typeof block.text === "string") {
        try {
          const parsed = JSON.parse(block.text);
          block.json = parsed;
          block.text = "<JSON>";
        } catch {
          // keep text
        }
      }
    }
  }
  if (copy.structuredContent) copy.structured = copy.structuredContent;
  delete copy.structuredContent;
  const normalized = normalizeValue(copy, profile, options.replace ?? []);
  const drop = [
    "capturedAt",
    "fetchedAt",
    "ageMs",
    "fetchedNewestAt",
    "fetchedOldestAt",
    ...(options.drop ?? []),
  ];
  const dropKeys = (v) => {
    if (Array.isArray(v)) return v.map(dropKeys);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (drop.includes(k)) continue;
        out[k] = dropKeys(val);
      }
      return out;
    }
    if (typeof v === "string") {
      return v.includes("perf: fps=") ? "<MEASURED_PERF_LINE>" : v;
    }
    return v;
  };
  return dropKeys(normalized);
}

function firstDiff(a, b, path = "$") {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return `${path}: legacy=${JSON.stringify(a)?.slice(0, 240)} v2=${JSON.stringify(b)?.slice(0, 240)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array/object mismatch`;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${path}.length: legacy=${a.length} v2=${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  for (const k of new Set([...ka, ...kb])) {
    if (!(k in a) || !(k in b)) return `${path}.${k}: missing in ${k in a ? "v2" : "legacy"}`;
    const d = firstDiff(a[k], b[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

const results = [];
async function callOne(profile, tool, args) {
  const message = await clients[profile].callTool(tool, args);
  if (message.error) return { rpcError: message.error };
  return message.result;
}

async function parity(id, legacy, v2, options = {}) {
  const started = Date.now();
  try {
    const a = await callOne("legacy", legacy.tool, legacy.args);
    const b = await callOne("v2", v2.tool, v2.args);
    const na = normalizeResult(a, "legacy", options);
    const nb = normalizeResult(b, "v2", options);
    const diff = firstDiff(na, nb);
    const toolError = a.isError === true || b.isError === true;
    const rpcError = a.rpcError !== undefined || b.rpcError !== undefined;
    const ok = diff === null && !rpcError && !toolError;
    const reason = diff ?? (rpcError ? `rpcError legacy=${JSON.stringify(a.rpcError)} v2=${JSON.stringify(b.rpcError)}` : toolError ? `isError legacy=${a.isError} v2=${b.isError}` : null);
    results.push({ id, ok, ms: Date.now() - started, diff: reason });
    console.log(`${ok ? "PASS" : "FAIL"} ${id} (${Date.now() - started}ms)${reason ? ` ${reason}` : ""}`);
  } catch (error) {
    results.push({ id, ok: false, ms: Date.now() - started, diff: error instanceof Error ? error.message : String(error) });
    console.log(`FAIL ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let cachedSlug = null;
let cachedSlug2 = null;
let elementId = null;
const stats = { sites: 0, elements: 0, motion: 0, categories: false, annualCategories: false };
const SITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // matches src/server/types.ts
if (hasSourceCache) {
  const db = new DatabaseSync(join(caches.v2, "cache.db"), { readOnly: true });
  try {
    const freshCutoff = Date.now() - SITE_TTL_MS;
    // Cache.getMeta rejects rows with fetchedAt <= now - SITE_TTL_MS, so only
    // pick detail rows that loadDetail will serve from cache without a fetch.
    const detailKeys = db
      .prepare(
        "select key from meta where key like 'detail:%' and fetchedAt is not null and fetchedAt > ? order by key limit 2",
      )
      .all(freshCutoff);
    const slugs = detailKeys.map((row) => row.key.slice("detail:".length));
    cachedSlug = slugs[0] ?? null;
    cachedSlug2 = slugs[1] ?? null;
    elementId = db.prepare("select slug from elements order by slug limit 1").get()?.slug ?? null;
    stats.sites = Number(db.prepare("select count(*) c from sites").get().c);
    stats.elements = Number(db.prepare("select count(*) c from elements").get().c);
    stats.motion = Number(db.prepare("select count(*) c from motion_dna").get().c);
    stats.categories = Boolean(db.prepare("select 1 from meta where key='categories'").get());
    stats.annualCategories = Boolean(db.prepare("select 1 from meta where key='annual:categories'").get());
  } finally {
    db.close();
  }
}

// Cached real Awwwards data (from the local cache snapshot).
if (hasSourceCache) {
if (stats.sites > 0) {
await parity("search sites (cached real data)",
  { tool: "search_sites", args: { query: "portfolio", count: 3, responseMode: "compact" } },
  { tool: "search_references", args: { request: { kind: "sites", query: "portfolio", count: 3, responseMode: "compact" } } });
} else console.log("SKIP search sites (cached real data): no cached sites");
if (stats.elements > 0) {
await parity("search elements (cached)",
  { tool: "search_elements", args: { query: "project", limit: 3 } },
  { tool: "search_references", args: { request: { kind: "elements", query: "project", limit: 3 } } });
} else console.log("SKIP search elements (cached): no cached elements");
if (stats.motion > 0) {
await parity("search motion (cached)",
  { tool: "search_motion", args: { limit: 5 } },
  { tool: "search_references", args: { request: { kind: "motion", limit: 5 } } });
} else console.log("SKIP search motion (cached): no cached motion rows");
if (cachedSlug) {
await parity("site details (cached)",
  { tool: "get_site_details", args: { slug: cachedSlug } },
  { tool: "get_reference", args: { request: { kind: "site_details", slug: cachedSlug } } });
} else console.log("SKIP site details (cached): no cached detail slug");
if (cachedSlug && cachedSlug2) {
await parity("site details batch compact (cached)",
  { tool: "get_site_details", args: { slugs: [cachedSlug, cachedSlug2], compact: true } },
  { tool: "get_reference", args: { request: { kind: "site_details", slugs: [cachedSlug, cachedSlug2], compact: true } } });
await parity("compare sites (cached)",
  { tool: "compare_sites", args: { slugs: [cachedSlug, cachedSlug2] } },
  { tool: "get_reference", args: { request: { kind: "comparison", slugs: [cachedSlug, cachedSlug2] } } });
} else console.log("SKIP batch/compare (cached): fewer than 2 cached detail slugs");
if (elementId) {
await parity("get element (cached)",
  { tool: "get_element", args: { id: elementId } },
  { tool: "get_reference", args: { request: { kind: "element", id: elementId } } });
} else console.log("SKIP get element (cached): no cached element");
await parity("get index status",
  { tool: "get_index_status", args: {} },
  { tool: "get_index", args: { request: { kind: "status" } } });
await parity("get index stats",
  { tool: "get_index_stats", args: {} },
  { tool: "get_index", args: { request: { kind: "stats" } } });
if (stats.categories) {
await parity("list categories",
  { tool: "list_categories", args: {} },
  { tool: "browse_awards", args: { request: { kind: "filters" } } });
} else console.log("SKIP list categories: no cached categories");
if (stats.annualCategories) {
await parity("annual categories",
  { tool: "get_annual_categories", args: {} },
  { tool: "browse_awards", args: { request: { kind: "annual_categories" } } });
} else console.log("SKIP annual categories: no cached annual categories");
await parity("list watches",
  { tool: "watch_site", args: { action: "list" } },
  { tool: "monitor_awards", args: { request: { action: "list_watches" } } });
}

// Local live fixture via real browser/network handlers.
const url = `${base}/`;
await parity("page structure",
  { tool: "analyze_page_structure", args: { url } },
  { tool: "inspect_page", args: { request: { kind: "structure", url } } });
await parity("stack",
  { tool: "analyze_stack", args: { url } },
  { tool: "inspect_page", args: { request: { kind: "stack", url } } });
await parity("accessibility",
  { tool: "analyze_accessibility", args: { url } },
  { tool: "audit_page", args: { request: { kind: "accessibility", url } } });
await parity("images",
  { tool: "analyze_images", args: { url } },
  { tool: "audit_page", args: { request: { kind: "images", url } } });
await parity("bundle",
  { tool: "analyze_bundle", args: { url } },
  { tool: "audit_page", args: { request: { kind: "bundle", url } } });
await parity("hover census",
  { tool: "analyze_hover_census", args: { url } },
  { tool: "analyze_motion", args: { request: { kind: "hover", url } } });
await parity("scroll census",
  { tool: "analyze_scroll_map", args: { url } },
  { tool: "analyze_motion", args: { request: { kind: "scroll", url } } });
await parity("component capture",
  { tool: "capture_component", args: { url, selector: "#hero" } },
  { tool: "capture_page", args: { request: { kind: "component", url, selector: "#hero" } } });
await parity("screenshot capture",
  { tool: "capture_live_site", args: { url, inline: true } },
  { tool: "capture_page", args: { request: { kind: "screenshot", url, inline: true } } });
await parity("design tokens",
  { tool: "export_design_tokens", args: { url, selector: "#hero" } },
  { tool: "inspect_page", args: { request: { kind: "tokens", url, selector: "#hero" } } });
await parity("motion dna",
  { tool: "get_motion_dna", args: { url } },
  { tool: "analyze_motion", args: { request: { kind: "dna", url } } },
  { drop: ["capturedAt"] });

// Offline builders.
await parity("build gsap stub",
  { tool: "build_gsap_stub", args: { scrollCensus: { anims: [], gsapTriggers: [] } } },
  { tool: "build_motion", args: { request: { kind: "gsap_stub", scrollCensus: { anims: [], gsapTriggers: [] } } } });
await parity("build motion manifest",
  {
    tool: "build_motion_manifest",
    args: {
      bands: { bands: [{ label: "body", tag: "body" }, { label: "#hero", tag: "section" }] },
      scrollCensus: { anims: [], gsapTriggers: [] },
    },
  },
  {
    tool: "build_motion",
    args: {
      request: {
        kind: "manifest",
        bands: { bands: [{ label: "body", tag: "body" }, { label: "#hero", tag: "section" }] },
        scrollCensus: { anims: [], gsapTriggers: [] },
      },
    },
  });
await parity("build pose stub",
  {
    tool: "build_pose_stub",
    args: {
      poseGrid: {
        id: "pose-grid-v1",
        url,
        capturedAt: 0,
        steps: 1,
        canvasSelector: "canvas",
        canvasW: 1,
        canvasH: 1,
        snapshots: [{ step: 0, scrollY: 0, scrollRatio: 0, frames: [{ label: "canvas", dataUrlPng: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }] }],
        viewport: { width: 1440, height: 900 },
      },
    },
  },
  {
    tool: "build_motion",
    args: {
      request: {
        kind: "pose_stub",
        poseGrid: {
          id: "pose-grid-v1",
          url,
          capturedAt: 0,
          steps: 1,
          canvasSelector: "canvas",
          canvasW: 1,
          canvasH: 1,
          snapshots: [{ step: 0, scrollY: 0, scrollRatio: 0, frames: [{ label: "canvas", dataUrlPng: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }] }],
          viewport: { width: 1440, height: 900 },
        },
      },
    },
  });

// Retained flat tools.
if (cachedSlug && cachedSlug2) {
await parity("create_design_brief",
  { tool: "create_design_brief", args: { slugs: [cachedSlug, cachedSlug2], goal: "a portfolio for a type foundry" } },
  { tool: "create_design_brief", args: { slugs: [cachedSlug, cachedSlug2], goal: "a portfolio for a type foundry" } });
} else console.log("SKIP create_design_brief: fewer than 2 cached detail slugs");
await parity("verify_build",
  { tool: "verify_build", args: { buildUrl: `${base}/build.html`, referenceUrl: `${base}/reference.html` } },
  { tool: "verify_build", args: { buildUrl: `${base}/build.html`, referenceUrl: `${base}/reference.html` } },
  { drop: ["acquisition"] });
await parity("verify_flow",
  { tool: "verify_flow", args: { buildUrl: `${base}/flow-b.html`, referenceUrl: `${base}/flow-a.html`, steps: [{ action: "scroll", y: 100 }] } },
  { tool: "verify_flow", args: { buildUrl: `${base}/flow-b.html`, referenceUrl: `${base}/flow-a.html`, steps: [{ action: "scroll", y: 100 }] } },
  { drop: ["limitations"] });
const buildHtml = join(root, "build.html");
writeFileSync(buildHtml, page("build", body));
// build_project writes separate output dirs; compare normalized result.
{
  const legacyOut = join(root, "out-legacy");
  const v2Out = join(root, "out-v2");
  try {
    const a = await callOne("legacy", "build_project", { htmlPath: buildHtml, target: "vite", out: legacyOut, name: "parity-build" });
    const b = await callOne("v2", "build_project", { htmlPath: buildHtml, target: "vite", out: v2Out, name: "parity-build" });
    const na = normalizeResult(a, "legacy", { replace: [[legacyOut, "<OUT>"]] });
    const nb = normalizeResult(b, "v2", { replace: [[v2Out, "<OUT>"]] });
    const diff = firstDiff(na, nb);
    const toolError = a.isError === true || b.isError === true;
    const rpcError = a.rpcError !== undefined || b.rpcError !== undefined;
    const ok = diff === null && !rpcError && !toolError;
    const reason = diff ?? (rpcError ? `rpcError legacy=${JSON.stringify(a.rpcError)} v2=${JSON.stringify(b.rpcError)}` : toolError ? `isError legacy=${a.isError} v2=${b.isError}` : null);
    results.push({ id: "build_project", ok, diff: reason, ms: 0 });
    console.log(`${ok ? "PASS" : "FAIL"} build_project${reason ? ` ${reason}` : ""}`);
  } catch (error) {
    results.push({ id: "build_project", ok: false, diff: String(error) });
    console.log(`FAIL build_project: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// analyze_network_capture retained (local HAR).
const harPath = join(root, "fixture.har");
writeFileSync(harPath, JSON.stringify({
  log: {
    version: "1.2",
    creator: { name: "live-parity", version: "1" },
    entries: [
      { request: { method: "GET", url: "https://api.example.com/v1/items?token=SECRET&page=2" }, response: { status: 200, content: { mimeType: "application/json" } } },
      { request: { method: "POST", url: "https://api.example.com/v1/items" }, response: { status: 201, content: { mimeType: "application/json" } } },
    ],
  },
}));
await parity("analyze_network_capture",
  { tool: "analyze_network_capture", args: { path: harPath } },
  { tool: "analyze_network_capture", args: { path: harPath } });

for (const profile of ["legacy", "v2"]) {
  const audit = await clients[profile].stop();
  if (!audit.ok) console.log(`AUDIT ${profile}: ${audit.problems.join("; ")} noise=${audit.noise.length}`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed; ${failed.length} failed`);
if (failed.length) for (const f of failed) console.log(`  FAIL ${f.id}: ${f.diff}`);
await new Promise((done) => server.close(done));
rmSync(root, { recursive: true, force: true });
process.exitCode = failed.length ? 1 : 0;
