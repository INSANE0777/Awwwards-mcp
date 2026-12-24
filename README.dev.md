# awwwards-mcp — project & architecture guide

Developer-facing guide to this repository. The [main README](README.md) covers
installation and user-facing features; this file explains how the codebase is
structured, how the data flows, and how to work on it without breaking it.

## What this is

A free, open-source MCP server that gives AI agents design inspiration from
[Awwwards](https://www.awwwards.com/). No API key, no account: it politely
scrapes public pages (1 request/second, robots.txt-compliant paths), caches
them in local SQLite, and serves them through 45 MCP tools — screenshots,
design DNA, band maps and motion recordings included.

```
                    ┌─────────────────────────────────────────────┐
 awwwards.com ─────►│ src/awwwards.ts  HTTP client (1 req/s,      │
                    │                  BlockedError on 403/429)   │
                    └───────────────┬─────────────────────────────┘
                                    │ HTML
                    ┌───────────────▼───────────────┐
                    │ src/parsers.ts  regex parsers │
                    │  parseListing / parseDetail / │
                    │  parseJuryDimensions /        │
                    │  parseCategories / parseElements
                    └───────────────┬───────────────┘
                                    │ rows
        ┌───────────────────────────▼───────────────────────────┐
        │ src/cache.ts  SQLite (node:sqlite) at ~/.awwwards-mcp │
        │  sites table + FTS5 (probe-guarded, derived) + asset  │
        │  image cache (sha1 of CDN path, no TTL)               │
        └───────────────────────────┬───────────────────────────┘
                                    │
        ┌───────────────────────────▼───────────────────────────┐
        │ src/server/  45 MCP tools over createHandlers(deps)   │
        └───────────────────────────┬───────────────────────────┘
                                    │
                    src/cli.ts ── serveStdio entry (awwwards-mcp)
                    src/index-cli.ts ── crawl CLI (awwwards-index)
```

`awwwards-verify` (`src/verify-cli.ts` → `dist/verify-cli.js`): verify_build as a
CLI — `awwwards-verify <buildUrl> <referenceUrl> [--viewport desktop|mobile]`
prints one JSON verdict line (exit 0 pass / 1 warn / 2 fail / 3 error / 4 usage).
Note: it spawns a real browser.

**Install layout.** Bins are thin wrappers (`src/cli-entry.ts` decides whether
they are the entry). Browser features import `playwright` / `ffmpeg-static` as
bare optional deps and resolve them from the package's own install location.
The supported browser-enabled layout is a global side-by-side install
(`npm install -g awwwards-mcp playwright ffmpeg-static`, MCP command
`awwwards-mcp`); `npx -y awwwards-mcp` is core-tools-only because its cache has
no sibling packages. `scripts/pack-smoke.mjs` installs the packed tarball into a
throwaway global prefix to prove the installed-bin aliases and that layout,
including a synthetic side-by-side `playwright` / `ffmpeg-static` import.

## Module map (`src/`)

| Module | Lines | Role |
|---|---|---|
| `awwwards.ts` | ~441 | HTTP client. `BASE_URL` / `ASSETS_URL`, `AWARD_FILTERS`, `buildFilterUrl`, `RateLimiter` (promise-chained), `AwwwardsClient` with one retry on transient failures — **never** retries 403/429 (throws `BlockedError`). All binary CDN assets flow through one `getAsset` path. |
| `parsers.ts` | ~385 | Dependency-free regex parsers. See [parsers & drift](#parsers--drift-the-safety-net) below. |
| `cache.ts` | ~1083 | SQLite storage. FTS5 layer is **derived and probe-guarded**: if the Node build lacks FTS5, `searchSites` returns null and callers fall back to substring search. Per-operation DB open/close (an open handle makes cache files undeletable on Windows). Batched-transaction upserts (per-insert autocommit pays ~4 ms disk sync on Windows). Opt-in `AWWWARDS_MCP_IMAGE_RETENTION_DAYS=N` (legacy `AWARDS_MCP_*` accepted) prunes `images/` files older than N days once at construction (best-effort, default off). |
| `annual.ts` | ~648 | Official Awwwards Annual Awards API client (JSON:API): categories plus per-nominee hydration through the shared 1 req/s limiter and house UA/retry/`BlockedError` semantics. Caches under `meta` keys `annual:categories` / `annual:nominee:<kind>:<id>` (7-day TTL), serves stale cache with an explicit `stale: true` on request failure, stops all further requests on a block, clamps list hydration to 10 default / 20 max, and resolves a UUID or full `/api/annual/nominees/...` path. Additive — daily listings keep their scrape path; media is never downloaded. |
| `collections.ts` | ~414 | Awwwards collections. Parses the `/collections/` index (HTML-escaped `data-model` blobs, curated + member hrefs, `owner`/`ref` round-trip fields, `?page=N`) and collection pages via `parseListing`. Pages carry both site and element cards: live brutalism page 1 has 10 site cards of 83 collectable items, talks has 19 element items and zero site cards (returned as empty `sites`, not drift). Curated pages live at `/awwwards/collections/<slug>/`; member pages at `/<owner>/collections/<slug>/` — the short `/collections/<slug>/` form 404s. Cache keys `collections:list:v2:<page>` / `collections:item:<owner>/<slug>:<page>` (7-day TTL, stale fallback). |
| `directory.ts` | ~492 | Awwwards directory. Parses ordinary `card-directory` cards (the `card-directory-sp` promo grid is skipped), path filters (`/directory/<country|category|budget>/`, verified live 2026-10-25), pagination and HM/SOTD/SOTM/SOTY counts. Country names are validated against the 82-name canonical sidebar list (case-sensitive: the lowercase path returns 200 with wrong-country cards). One path filter per request — results carry machine-readable `applied`/`ignored` arrays; `query` filters client-side because `/directory/search/?` is robots-disallowed. Explicit email/phone stripping (separator-aware) before output. Cache key `directory:<filter>:<page>` (7-day TTL, stale fallback). |
| `indexer.ts` | ~165 | `runIndexer`: meta-keyed lock (`index:lock`, 30 min stale), incremental crawl via `index:progress`, abort-safe status writes. `isIndexStale` gates the 7-day background re-index. |
| `index-stats.ts` | ~316 | `getIndexStats`: SQL aggregates over the local cache only (zero network). All-time: sites, elements and site-tag technology frequency (`items[].tag`). Windowed (`windowDays`, default 90): `detail:%` meta rows (≤500 most recently fetched, `detailParseCap`) for palettes/scores, plus Motion DNA rows. Windowed metrics repeat `detailsCached`/`windowDays`/`detailParseCap` coverage; all-time metrics carry only `sitesTotal`. Every metric is labelled `locally cached subset`; aggregates only, no slugs or titles. Reads through `Cache.withReadDb`. Powers `get_index_stats`. |
| `server.ts` | ~4 | Thin facade: re-exports the public types and `createHandlers` so existing `src/server.js` imports keep working. |
| `server/types.ts` | ~817 | Public types (`Handlers`, `CreateHandlersDeps`, capture/probe Fns), `text`/`errorResponse`, the `compact*` token diets and slug/tokenize/suggest helpers. |
| `server/context.ts` | ~271 | `HandlerContext` / `createHandlerContext`: client + cache + deps + clock plus the shared private helpers (`matchesFilters`, `loadDetail(s)`, `siteImage`, `compactContent`, `orderByScore`). |
| `server/handlers/*.ts` | ~3,533 | Domain handler modules - `awards` (search/detail/brief/elements/categories), `data` (index/annual/collections/directory/monitoring), `capture` (screenshots/structure/hover/component/pose/scene/tokens/images), `motion` (record/DNA/scroll census), `audit` (audit/a11y/bundle/HAR/verify), `build` (project/stubs/manifest/stack), `shortlist` (discovery/evidence/dossier), `atlas` (ingest/collector/search/components/states/evidence packs), `probe` (declarative page probe, computed dump, WebGL program capture). |
| `server/create-handlers.ts` | ~121 | Composes the 50-method `Handlers` object (45 base + 4 Atlas + `download_scene_assets`) from the domain modules over one context. |
| `tools/shared.ts` | ~29 | `ToolContext`, `asMcpResult` and the shared wait-strategy / viewport zod schemas. |
| `tools/{awards,capture,audit,build,scene}.ts` | ~1,157 | The 41 historical `tool()` / `registerTool()` registrations, annotations and schemas, grouped by domain; `tools/shortlist.ts` is the 42nd registration, and `tools/probe.ts` adds the 43rd–45th (`probe_page`, `dump_computed`, `capture_webgl_program`). |
| `tools/shortlist.ts` | ~20 | `shortlist_references` registration: shared input schema, write-safe annotations and the handler pass-through. |
| `tools/probe.ts` | ~139 | Registrations, schemas and annotations for the v1-only full-profile rebuild probes `probe_page`, `dump_computed` and `capture_webgl_program`. |
| `tools/index.ts` | ~124 | `registerAllTools`: calls the per-tool registrars in the historical 1.x registration order (legacy `full`/`legacy` and `core` profiles). |
| `shortlist/` | ~1,269 | Reference-shortlist core: the bounded input schema (1–6 unique criteria, limit 3–5), evidence-to-label decision rules, and the markdown/offline-HTML/JSON dossier renderers. Live discovery, probing and artifact writes live in `server/handlers/shortlist.ts`. |
| `page-probe.ts` | ~3133 | Declarative rebuild probes: `probePage` (bounded selector computed styles/rects at scroll samples on the detected document/inner scroller with `scrollMode`/`scrollRoot`, growth re-measurement with `warning` and 4M-character sample budget, one-time sticky discovery with max 20 tracked and per-sample offsets, bounded hover before/after diffs with per-sample errors, first-200-response metadata of all resource types - bodies never read or returned - plus bounded DOM media inventory with max 100 elements/10 sources and `domError`/`mediaTruncated`) and `dumpComputed` (bounded document-order subtree nodes across all matched roots with computed styles, `rootsDumped`, redacted bounded `outerHTML`-like `html`, truncation flags and 4M-character node budget). Includes `publicOnly` proxy plumbing, output URL/error/media/style/html/text redaction (credentials/query/hash stripped; `data:<mime>`), overlay-dismiss wiring (`"keep"` skips clicks but `probePage` still scrolls/hovers/writes markers; `dumpComputed` only reads/styles) and Playwright install hints. No arbitrary JavaScript; powers `probe_page` and `dump_computed`. |
| `overlays.ts` | ~853 | Bounded overlay/consent dismissal helper: `isSafeDismissLabel` (strict whole-label allowlist rejecting accept/agree/allow/ok/yes/continue shopping), `DISMISS_OVERLAYS_SNIPPET` (roots: `dialog[open]`/`[role=dialog]`/`[aria-modal=true]`, known consent containers `#onetrust-banner-sdk`/`#onetrust-consent-sdk`/`#onetrust-pc-sdk`/`#CybotCookiebotDialog`/`#didomi-host`/`#didomi-notice`/`#truste-consent-track`, and fixed/absolute/sticky nodes within the first 2500 with a bounded id/class/aria-label/title cue matching a cookie/consent/gdpr/privacy/banner/modal/dialog/overlay/popup/notice regex or fixed/absolute z-index ≥100 covering ≥50% of viewport width and height - sticky never takes the large-z branch; safe activation rejects `AREA`/`LABEL` and any `href`/`xlink:href`, known selectors require button/`input type=button`/`role=button`, hidden/`display:none`/`visibility:hidden`/near-zero-opacity ancestors are rejected via a bounded 24-level walk; default 6 / max 10 clicks, Escape once, bounded settle) and `dismissOverlays` (returns `dismissed`, `attempted` and `urlChanged`; page handlers may still navigate or change state). |
| `webgl-program.ts` | ~1013 | Main-thread WebGL1/2 hook installed before page scripts (`shaderSource`/`attachShader`/`detachShader`/`linkProgram`/`useProgram` plus supporting query hooks) capturing bounded shader sources deduped by full-source hash, program→shader links (detached shaders excluded), snapshot-time uniform names/types/values, `linked`/`used` flags, canvas labels/sizes and `canvasesTruncated` (>32 canvases). Workers, OffscreenCanvas, iframe realms, WebGPU and hostile tampering are out of scope; returns the Playwright install hint when the default browser is missing; powers `capture_webgl_program`. |
| `motion.ts` | ~543 | `recordSiteMotion`: webm recording + ffmpeg filmstrip under a strict 30 s budget (documented timing table at the top of the file). Virtual SVG cursor, per-call `mkdtemp` isolation, 10-min stale-tmp sweep, 60 s ffmpeg deadline. |
| `motion-sheet.ts` | ~401 | `buildMotionSheet`: Motion Evidence Sheet from a recording + timeline — keyframes at phase-kind transitions (≤9), pairwise difference masks, onion composite, `motion-sheet.md` + static `sheet.html` with a pure-CSS timeline strip. All ffmpeg injectable; throws so the caller can degrade to the filmstrip. Wired via `recordSiteMotion`'s injectable `sheetFn`. |
| `structure.ts` | ~1830 | Band map. `SCAN_SNIPPET` runs in-page via `page.evaluate` (self-contained, reaches DOM through `globalThis` — the Node tsconfig has no DOM lib). Detects the real scroll root when `body` is pinned and an inner element (`overflow-y: auto/scroll`, `scrollHeight > clientHeight+100`, largest visible) actually scrolls; reports it as `scrollRoot` and measures candidates, landmarks and responsive y's in scroller coordinates (`coordinateY`: rect top − scroller top + scrollTop). `collapseBands` is pure: 8 px sweep, smallest-covering candidate wins, sliver absorb, max-40 cap. `diffBands` is the pure label-matched desktop→mobile diff behind `compare:"mobile"` (`heightDelta`, added/removed/reordered). Owns the ONE `preScroll` shared with capture; it returns `{ scrollRoot, scrollHeight, clientHeight }`, scrolls the detected container (else window) and resets it, with both walks capped at 80 × 450px steps / 8 s (growing `scrollHeight` cannot stall it). `analyzePageStructure` also has an attach path (`cdpEndpoint`, gated by `AWWWARDS_MCP_ATTACH=1`) that scans an already-open page without goto/preScroll, installing the one-shot `__name` shim for tsx runs. |
| `browser.ts` | ~208 | Loopback CDP attach (design §4.4), never navigates, scrolls, clicks or creates tabs: `validateCdpEndpoint` accepts only `http://127.0.0.1:<port>` / `http://[::1]:<port>` and `ws://…/devtools/browser/<id>`; an http endpoint is resolved via `/json/version` (5 s timeout) and the returned `webSocketDebuggerUrl` is re-validated as loopback ws before Playwright sees it; `attachPage` returns the existing page whose normalized href matches exactly (no launch, goto or new page; no-match errors list origins only); `closeAttached` disconnects without closing pages. |
| `capture.ts` | ~335 | Full-page screenshot. Intentionally circular import with `structure.ts` (call-time-only bindings; ESM resolves it). `CaptureOpts.inline: false` omits the base64 preview; previews over `maxInlineBytes` (default 2.5 MB) are detected from the raw buffer (`4*ceil(n/3)`) and saved with `inlineOmitted: true` instead. After `preScroll`, `waitForOverlays` polls `OVERLAY_SNIPPET` every 250 ms (10 s cap, timeout swallowed) and applies the pure `isBlockingOverlay` (fixed, ≥90% viewport both axes, z-index ≥100, opacity >0.05, visible) — preloaders otherwise fill the screenshot; `waitForOverlay: false` skips it, and pages without `evaluate` are treated as overlay-free. When `preScroll` reports a `scrollRoot`, it re-queries exactly one match and returns the `CaptureResult` union: `mode:"anchors"` (six ordered viewport screenshots at `round(i*(scrollHeight-clientHeight)/5)`, JSON paths only; the walk pins inline `scroll-behavior:auto` on the scroller — restored in `finally` — polls each jump until `scrollTop` reaches the target (1.5 s cap) before the shot, and reports each anchor's observed `scrollTop` — the last observed position on timeout, never the requested target), `mode:"viewport"` for one explicit viewport shot, or `{error}` on 0/>1 matches. Document-scroller payload is unchanged. |
| `a11y.ts` | ~650 | Evidence-only accessibility census. `A11Y_SNIPPET` (function declarations + `globalThis`, no arrows, re-serializable) samples ≤200 visible text nodes with computed colour + the element-first background stack (backgroundColor + computed opacity per ancestor, ≤20 layers), images (≤300), heading ladder, focusables + stylesheet `outline:none` rules (≤5000 rules, cross-origin sheets counted blocked), unlabeled controls (≤200) and lang/title. `reduceA11y` is pure: samples under any ancestor opacity group (<0.999) are skipped and counted in `coverage.skippedOpacityGroups` — never approximated, because opacity applies to text as well as backgrounds. Fully opaque chains composite bottom-up over the white canvas (`compositeBackground`/`contrastRatioOverLayers`/`contrastRatio` exported; `hasOpacityGroup` rejects opacity groups) before computing WCAG ratios; background images, gradients and pseudo-elements are not modelled, so contrast stays heuristic there. `analyzeAccessibility` accepts http(s) only, uses the lazy playwright loader (45 s goto + 3 s settle, desktop 1440×900 profile by default (mobile 390×844 with viewport: "mobile")) and always stamps `heuristic: true` + "Evidence only — not a WCAG pass/fail". Powers `analyze_accessibility`. |
| `census.ts` | ~1328 | per-element scroll/SVG motion census (snippet + reducer + capture) plus the opt-in `observedMotion` phase (runs before `preScroll` inside the same browser session so one-shot reveals are still live; compact drops observed and adds `observedNote`) and opt-in `motionEvidence` graph (adaptive scroll evidence, runtime recorder, paired reduced-motion variant). Motion-evidence stages share one 35s deadline from call start so launch/navigation/settle, a normal adaptive scroll sweep and the paired reduced observation fit under load; explicit `timeoutMs` is honored (small values keep an 8s floor, larger values opt in above 35s, capped 45s), and the reduced pass is not a separate budget. Powers `analyze_scroll_map`. |
| `motion-reduced.ts` | ~408 | Paired `prefers-reduced-motion: reduce` observation for motion evidence (`captureReducedMotionVariant`, `summarizeReducedMotionVariant`): bounded new-page capture with matching wait strategy/settle, counts-only `MotionVariant` (`same`/`reduced`/`none`/`unknown`, no fabricated tracks), truncated/failed/incomplete observations degrade to `unknown` + `verification-partial`, parallel cleanup under one remaining-bound timeout. |
| `motion-skeletons.ts` | ~718 | Manifest-to-skeleton emitter (Vite/Astro modules, Next hooks/MotionRoot) with synthesized timelines, micro-interaction CSS/JS modules (`motion.initial.css`, `motion.interactions.js`/`.ts`) wired for authored builds, deduped reduced-motion blocks, and exact legacy output when no interactions/evidence are present. |
| `observed-motion.ts` | ~1755 | Generic scroll-motion observer (structural census-identical selectors, in-page/host URL+data redaction, bounded node scan + host caps for tampered page arrays, anchor-aligned scrub startPx, partial-sweep endPx kept at the last change, full ancestor-chain (64-level bound) structural selectors with 4096-bound sibling indexing (overlong paths skipped + flagged), full-input redaction before clipping, document/inner-scroller modes): bounded scroll sweep over document/body/inner scrollers sampling 14 computed style props for up to 800 candidates; init/step/cleanup page snippets, change-only step payloads, pure `reduceObservedMotion` (tracks, compressed keyframes, scrub/enter heuristic, stagger/shared-range groups, caps/limitations), `captureObservedMotion` orchestration with scroll/marker cleanup. |
| `motion-manifest.ts` | ~1362 | Motion manifest core (includes bounded observed scroll tracks/groups normalization, scrollMode/scrollRoot propagation, full-input tail-redacting normalization with safe CSS prop/style keys, duplicate-preserving pin/scrub merge and trigger synthesis fields): `normalizeScrollCensus` validates/normalizes an `analyze_scroll_map` payload (bounded rows, skipped-row warnings, accepts a `{scrollCensus}` dump) and `buildMotionManifest` attributes census triggers to split sections by unique id/class tokens (structural `section:nth-of-type` fallback, page-level when ambiguous). It also normalizes the optional motion-evidence graph (in `scrollCensus.evidence` or top-level `evidence`), redacts/clamps it, maps triggers to `channels`/`keyframes`/`snap`/`easeEvidence`/`provenance`/`confidence`/`gaps`, and attaches `manifest.evidence`/`variants`; legacy manifests without evidence stay unchanged. `scaffoldMotionManifest` is the pure `build_motion_manifest` tool core: bands (+ optional section overrides) become tag/id/class-only skeleton sections — no markup, so DOM initial-state hints are empty — and returns `{manifest, measured:false, note}` or `{error}`, never throws. |
| `motion-synthesis.ts` | ~1461 | Pure GSAP synthesis: computed-style snapshots to GSAP vars (identity `transform:none`, determinant-signed negative scale, skewX, planar `matrix()`/`matrix3d()` decomposition, genuine 3D `matrix3d()` preserved verbatim, kebab->camelCase), `synthesizeTimelineCode` runnable scrub/enter timelines with scrollTrigger start/end/scrub/pin, progress-proportional fromTo/to segments, zero-range fallback, guarded element-mode `scroller` runtime lookup (window fallback), and `<`-safe literals; guarded element-mode `scroller` is emitted only by build_project motion-skeletons; gsap-stub maps inner-scroller captures to window scroll (uses synthesis without scroller). |
| `motion-evidence.ts` | ~2275 | Bounded `motion-evidence-v1` graph types + normalization/redaction: `MOTION_EVIDENCE_LIMITS` (40 scenes, 120 triggers, 60 tracks, 16 channels/track, 24 keyframes/channel, 60 interactions, 40 text animations, 20 visual tracks/24 frames, 40 timelines, 2M payload chars, 200/160/120/300-char text bounds, 30 limitations), provenance/gap/mechanism enums, full-input URL/opaque-scheme/secret/relative-tail redaction before clipping, `trimGraphPayload` budget trimming, and lenient `normalizeMotionEvidence` with warnings (never throws). |
| `motion-recorder.ts` | ~3999 | In-page runtime recorder installed before navigation: WAAPI/GSAP registry hooks, runtime snapshot reads, CDP Animation session bridge, and sanitize/dedupe/caps for WAAPI and GSAP records; cleanup and session read/dispose. Pairs with `motion-cdp.ts`. |
| `motion-cdp.ts` | ~475 | CDP Animation domain session: enables events, captures bounded created/started/updated/canceled rows with redacted labels/styles, and exposes bounded seek/pause plus idempotent dispose. |
| `motion-scroll.ts` | ~2512 | Adaptive scroll evidence sampler: 12-step coarse sweep with midpoint refinement (up to 32 probes/40 positions), dense rAF settle sampling (180 ms), reverse hysteresis pass, pure scrub/enter, pin detection (scroll evidence leaves `pinSpacingPx` null with an `unmeasured-pin` gap; only the GSAP registry supplies measured pin spacing), snap and smooth-scroll lag summaries (`smoothScroll: {detected, lagPx}`) with bounds reconciliation (`reconcileScrollBounds`); caps 60 tracks/16 channels, 1.5× scroll growth guard; document/inner-scroller modes and cleanup. |
| `motion-curves.ts` | ~909 | Pure curve helpers: adaptive numeric channel keyframes (≤16 keyframes, 0.01 error tolerance), cubic-bezier/easing fitting and recovery (≤0.04 RMS over 33 samples), and transform matrix decomposition into property channels; never throws. |
| `motion-graph.ts` | ~1857 | Pure evidence-graph builder: merges scroll, runtime/GSAP, CDP, micro-interaction and macro inputs into one normalized v1 graph (scenes, triggers, tracks/channels, timelines, interactions, text animations, visual tracks, variants, gaps, limitations), computes provenance/confidence, dedupes attributes, preserves measured `pinSpacingPx` only from GSAP registry records (scroll-only pins keep null with `unmeasured-pin`), and projects legacy keyframes (`legacyKeyframesFromTrack`). |
| `micro-interactions.ts` | ~6871 | Real-input micro-interaction capture for `analyze_hover_census { interactions: true }`: candidate discovery from CSS pseudo rules + interactive controls, bounded probes for hover (pointer path), focus-visible, active/press, click, toggle and pointer-path with rest/acting/settled/leaving/reverse states, descendants, `::before`/`::after`, CSS/WAAPI/GSAP/js-raf mechanisms, reverse timing and View Transition detection; caps 24 candidates/24 descendants/90 samples/1200 ms/60 interactions; in-page/host redaction and cleanup. |
| `micro-synthesis.ts` | ~2745 | Pure deterministic micro-interaction synthesis: chooses CSS, WAAPI or GSAP, renders runnable snippets + reduced-motion CSS from captured interactions with validated/escaped untrusted selectors and styles; no DOM. |
| `motion-macro.ts` | ~3295 | Library/benchmark macro timeline capture (`captureMacroMotion`): bounded filmstrip frames in memory (30/60 fps, default 8 s/max 15 s, max 240 frames/24 MB), scene segmentation (min 120 ms, max 40), text animation classification (counter/scramble/typewriter/substitution/fragmentation), SVG stroke samples, and opaque visual-track inference (canvas-2d/webgl/lottie/rive/video) with redaction; not a new MCP tool. |
| `motion-fidelity.ts` | ~4240 | Pure comparator + aligned `verify_build` motion gate (`motionFidelity`): matched viewport/scroll (12 fractions)/time (4 filmstrip frames)/bounded macro capture (filmstrip/scenes/text/opaque visual tracks, 1500ms capture) plus CDP-only animation events and interaction checkpoints; `metrics` with nullable metric values (`triggerRange`, `trajectory`, `timing`, `placement`, `interactions`, `visual`, additive `visualTracks`, `textAnimations`, `scenes`), `deltas` (incl. `visual-track`, `text-animation`, `scene`), `aligned`/`limitations`; per-scene timing availability limitations with skipped-field counts; 120 s default deadline (600 s max), 3 s close grace and cancellation; failures degrade to `inconclusive`. |
| `motion-emit.ts` | ~1147 | Deterministic CSS emitter for evidence trigger/channel rows (first/final keyframes, easing evidence → CSS timing functions, reduced-motion helpers) used by motion skeletons. |
| `hover-census.ts` | ~1103 | `:hover` rule extraction + computed-style diff sampling; derives each rule's trigger selector (part before `:hover`), dedupes triggers and queries matching DOM elements across the page (caps 120 triggers / 120 scanned nodes / 4 per trigger per turn), filters triggers to visible, non-zero-rect and non-near-zero-opacity elements (own/ancestor opacity ≤0.05 skipped, ancestor walk bounded at 16), labels up to 20 candidates round-robin, samples before/after diffs for 13 watched props + transition timing, captures additive descendant `targets` (≤40 rows per candidate, hidden/display:none/visibility-hidden/zero-rect baselines included and count toward the cap, pure visibility reveals report all `HOVER_PROPS`, label mismatches never fall back to index), unions descendant changes into `changedProps`, records `activeAnims`/`styleTrail`, skips hover on touch with a note, and reports `skippedSheets`. Powers `analyze_hover_census`. |
| `bundle-forensics.ts` | ~991 | Bundle forensics: bounded chunk fetch (`<script src>` + inline `<script>` + modulepreload/preload-as-script hints; ≤40 chunks, 10MB, 1 req/s rate limit, 15 s AbortController timeout on page + chunk fetches), save + sha1 hash, keyword grep, optional lazy webcrack unpack (per-chunk degrade); powers `analyze_bundle`. The opt-in import graph is a one-pass statement scanner (declarations up to 8 KB, `;`/quotes/parens end a pending declaration) instead of lazy cross-statement regexes, so long binding lists resolve and adversarial bundles cannot backtrack. |
| `verify-build.ts` | ~1845 | Motion fingerprint + band-map compare + verdict; powers `verify_build`. The aegon-port build-side evidence pass fetches the build page's raw HTML once (polite UA, 15 s abort) and appends two trailing evidence lines — `perf: fps=… dropped=… longTasks=… thrash=… (measured)` (6 s live measurement via `perf-live.ts`) and `anti-patterns: <n> (worst: <rule>)` (`scanAntiPatterns` on `{html}`). Evidence only: any failure degrades to one line and never gates score or verdict; DI knobs `perfFn`/`rulesFn`/`fetchFn` keep offline tests Chrome-free. When `scene3d` is requested it first creates one shared DNS/private-IP guard and loopback proxy and preflights both URLs; a private/loopback, non-http(s) or unverifiable URL returns an unavailable report with no request, and the same proxy covers every legacy acquisition plus the static HTML read. It then forwards the pack id, build selector and tolerances to `scene-verify.ts` after the legacy score is final; a gate error becomes an inconclusive `scene3d` block and never changes `overall`/`verdict`. Optional `fidelity: true` runs `verifyFidelity` (`fidelity.ts`) after the legacy score and appends a separate `fidelity` evidence block/line (matched visible text/media blocks, blockMatch/text/position/overlap/size/color/style metrics, deltas, viewport pixel diff); gate errors become `inconclusive` and never change `overall`/`verdict`. |
| `fidelity.ts` | ~2090 | Opt-in `verify_build` DOM+visual fidelity gate (`fidelity`): combines Playwright captures of reference and build with pure exported helpers for bounded visible text/media block extraction, deterministic block matching (Sorensen-Dice text + geometry), nullable 0..1 blockMatch/text/position/overlap/size/color(CIEDE2000)/style metrics, up to 25 worst deltas and viewport-top screenshot pixel diff (browser-side PNG decode, YIQ threshold 0.1). Evidence only, no fake metrics; errors degrade to inconclusive with redacted reasons; no full-page scroll anchors, responsive sweep or anti-alias filter (surfaced as limitations). |
| `perf-live.ts` | ~622 | Aegon port (MIT, `A:\Motion` `src/cdp.ts` + `src/live.ts`, merged). Raw-CDP runtime measurement through an installed headless Chrome/Edge — zero deps, no playwright. `measureRuntime(url, {seconds?, viewport?})` registers the collector at document-start (frame sampling, long tasks / long animation frames, measured layout thrashing) and returns `PerfMeasurement | { error }` — nothing throws, the spawned browser always cleans up. DI: `spawnFn`/`fetchFn`/`connectFn`/`findBrowserFn`; `AEGON_BROWSER` env override. |
| `audit-rules.ts` | ~380 | Aegon port (MIT, `A:\Motion` `src/rules.ts` + the scan core of `src/audit.ts`). Pure synchronous anti-pattern scanner: `scanAntiPatterns({ css?, html?, js? })` → `AntiPatternFinding[]` (`ruleId`, `severity`/`tier`, `source`, `line`; `SEVERITY_WEIGHTS` exported). Aegon's rule table verbatim (blur-heavy, scroll-nonpassive, will-change-overuse, …) plus animated-property tier findings (S/A/B/C/D/F); never throws, deterministic order. |
| `audit-url.ts` | ~442 | `auditUrl`: composes `measureRuntime` (installed Chrome/Edge, viewport-aware, no dep) with `scanAntiPatterns` over the page HTML + ≤8 same-origin CSS/JS assets (≤2MB per body via a streamed byte cap, one shared 1 req/s limiter, 10 s default per-request timeout). Asset refs resolve against the final post-redirect page URL; an asset redirect leaving that origin is rejected and counted failed. Runtime and static acquisition run in parallel and degrade independently (`perf: { error }`, `antiPatterns.error` + note); findings are severity-sorted before the 50 cap, so `worst` is always present. Evidence only. Powers `audit_url`. |
| `component.ts` | ~606 | component capture: bounded DOM walk (snippet + pure reducer) serializing one component's structure, 45 computed-style props, fonts/colors and element animations into `component-pack-v1`; pure `summarizeTypography` (top 12 families/sizes/weights/line-heights/letter-spacings + sampled nodes) and `summarizePalette` (node colours + pack colours, junk filtered, top 24) feed the full response. `compact: true` keeps only `{tag, classes, rect}` per node + top-level fonts/colors (styles, text, svg, pseudos and anims are dropped; summaries omitted). Powers `capture_component`. |
| `tokens.ts` | ~419 | Pure token reducer for `export_design_tokens`: walks a `component-pack-v1` root without mutating it, derives colors/typography/spacing/radii/shadows/borders only from captured keys, rejects junk colours, and reads colours only from `color`/`backgroundColor` — the composite `background` shorthand is ignored, so any `url(...)` inside it never reaches the output. Ranks by count then code point (never `localeCompare`), caps each category, and emits ordinal CSS variables plus a Tailwind theme map. Deterministic (no timestamps); a category cap or node truncation sets `truncated` + `notes`. |
| `images.ts` | ~385 | Image-delivery census for `analyze_images`: in-page `IMAGE_SCAN_SNIPPET` (self-contained, caps 500 rows) reads `document.images` after the shared `preScroll`, reducing data URIs in `currentSrc`/`src` to `data:<mime>` and clipping `srcset`/`sizes` at 200 chars (presence evidence only). Pure `summarizeImages` aggregates the scanned rows (loaded/notLoaded/broken disjoint, zero-rect excluded), strips query/hash and URL userinfo (data URI → `data:<mime>`), applies the presentational-alt policy and issue precedence, and caps 20 samples. The page loads its own assets — no tool-initiated fetches. |
| `pose3d.ts` | ~361 | Pose capture core. `POSE_SNIPPET` mirrors the census/structure in-page snippets (self-contained, `globalThis`, every probe try/caught); `reducePose` is pure; `capturePose3d` orchestrates step capture and stamps the `pose-grid-v1` grid. Powers `capture_pose_3d`. |
| `pose-stub.ts` | ~208 | Pure + synchronous `buildPoseStubHtml`: renders a PoseGrid as a standalone scroll-scrubbed three.js stub page (frames inline, synthesized camera path interpolated between snapshot scroll ratios — guidance, not recovered camera data; calls `renderer.render` after texture load, camera updates and resize; same-index frame loads are deduped and stale texture completions discarded; reduced-motion static frame; disposes on pagehide; no eval, no `Date.now` - byte-identical output for identical grids). Powers `build_pose_stub`. |
| `scene-capture.ts` | ~5004 | Scene evidence (`scene-evidence-v1`), passive by default: DNS/private-IP gate plus a loopback HTTP proxy set on the browser before any page exists, so every connection (redirect hops and popups included) is validated and dialed at the resolved address; Playwright routing is defense in depth only; service workers blocked; largest-visible or selector canvas pick (per-run random marker attribute, refused when not unique; no `getContext`); checkpoint loop records scroll/canvas/DPR/pointer and writes PNG frames + `evidence.json` under `<cache>/scene-captures/<captureId>/` (2 MiB metadata, 8 MiB per image, 32 MiB total); each checkpoint also records `stable`/`stabilityReason` from a post-screenshot re-probe, and reference-side WebGL context loss is not detected; ≤200 response resources redacted to origin+pathname, each with an `assetId` and a download status (fetchable URL only for query/hash/credential-free observations, otherwise a skip reason); passive THREE/BABYLON/pc hints; optional adapters (max 2, no duplicates): `three` reads only reachable `window.THREE`, `window.scene`/`camera`/`renderer`/`controls` and `window.app`/`experience`/`viewer`/`world` objects (no heap crawl, hooks or network) into `evidence.three` (`three-adapter-v1`): ≤500 nodes at depth 20, ≤8 cameras, ≤8 lights, ≤32 materials and ≤200 redacted texture refs that can link to an inventory `assetId`, plus controls and coverage; `spector` reads the optional spectorjs 0.9.33 bundle from disk (~1.19 MB), injects it before load (bundle read locally; no UI or worker capture) and captures one WebGL frame into `evidence.spector` (`spector-adapter-v1`) with context attributes, command names/counts/statuses, analyses, ≤8 programs, ≤16 shaders and shader source (untrusted page text, stored as data) capped at 64 Ki characters each / 256 Ki total, never command arguments, results, state, stack traces, memory or the raw capture. A missing package, timeout or error degrades only that adapter (install hint recorded); requested-but-absent leaves capabilities unknown; shaders are available only when at least one shader was captured, and passive capture without an adapter marks scene/camera/controls/shaders/geometry unavailable. Powers `capture_scene_3d` `op:"capture"`. |
| `scene-assets.ts` | ~979 | Selected asset acquisition for one capture: resolves `captureId` inside `scene-captures` (pattern + realpath containment, symlinks refused), reads only that capture's `evidence.json` inventory, requires a rights basis/evidence and writes `provenance.json` with a timestamp. Direct Node http(s) with manual redirects (≤5), per-hop DNS lookup + private/reserved-address gate, connection pinned through the `lookup` option, one request per second process-wide and one at a time, 15s body / 120s overall deadlines, 16 MiB per file / 64 MiB per run, atomic temp-then-rename writes, SHA-256, magic-then-MIME extension validation (unknown types only with `allowUnknown` as `.bin`). No crawling, URL guessing or credentials. Powers `capture_scene_3d` `op:"download_assets"`. |
| `scene-stub.ts` | ~1296 | Offline scaffold builder (`build_scene_stub`): reads one `scene-evidence-v1` pack (regular file ≤2 MiB, inside `scene-captures` or a pack with top-level `"exported": true`), lstat-only validation of ≤32 local `assetBindings` (observed non-script/shader `resourceId`, non-symlink regular file ≤64 MiB, allowed extension, no traversal or duplicates) and returns a deterministic file list — Vite + Three.js (`package.json` with pinned three 0.160.0/vite, `index.html`, `src/main.js` with resize/reduced-motion/GLTFLoader/textures/pagehide disposal, `scene.json` (frame basenames extracted from Windows or POSIX paths), provenance README) plus `assetCopies` to `public/assets/<assetId>.<ext>`, `unresolved` and `authoredDefaults`. When `evidence.three` is usable it re-validates the adapter block and reconstructs only Box/Plane/Sphere/Cylinder meshes with captured numeric dimensions (missing/out-of-range dimensions fall back to an authored `1` and are listed), MeshStandard/MeshBasic materials (other types fall back and are listed; multi-material keeps the first) and a validated perspective camera applied from its exact `matrixWorld` (static, no idle orbit); captured controls are never recreated (OrbitControls would decompose the matrix) and are listed in `unresolved`. Unsupported geometry/materials/cameras are listed in `unresolved` rather than guessed. Captured lights are recorded but not applied, the scaffold never reads or executes shader source/`userData`, texture maps bind only to bound local images, and parent transforms are lost because meshes are flattened at the root. `mode` is `reconstructed-subset` with a glb/gltf model or a supported adapter mesh, else `placeholder`. The idle orbit is used only when the pack has no usable adapter scene. Never fetches, installs, writes or executes captured code. |
| `scene-verify.ts` | ~1345 | Opt-in `verify_build` 3D gate (`scene3d`): resolves the reference pack inside `scene-captures` (pattern + realpath containment, `scene-evidence-v1` id check), validates its viewport/checkpoint geometry and required scroll fields, then replays every checkpoint against the build page in a fresh Chromium behind the same DNS/private-IP gate and loopback proxy. Each checkpoint reuses the reference viewport, canvas backing size/DPR, measured scroll position, pointer and settle wait. The build canvas is tagged with a per-run random marker, and duplicate or pre-marked decoys are refused. Before the shot it requires the build to hold the reference actual position within 2 px and match DPR/backing; after the shot it re-probes and requires the position to stay within 2 px of both the pre-shot position and the reference `actualScrollTop`, and the canvas rect/backing/DPR to be exactly unchanged, with no WebGL context loss at either probe. Reference checkpoints with `stable:false` are rejected with their `stabilityReason`; packs without `stable` remain accepted. Both PNGs are decoded on a blank comparator page to compute `changedPixelFraction` / `meanAbsoluteChannelError` plus a diff PNG; matching decoded dimensions are required and blank frames (≤4 sampled colours) are rejected. Writes `<referenceCaptureId>/verify/<run>/frame-NN-build.png` and `-diff.png` (red changed, dimmed grey unchanged). A verdict needs both `pixelThreshold` and `maxChangedFraction`; every incomparability is a per-checkpoint reason forcing `inconclusive`, never a pass. The whole-run deadline is dynamic: the sum of replayed checkpoint waits plus 10 s of acquisition/comparison headroom, floored at 15 s and capped at 45 s (10 x 2000 ms waits => 30 s). It is armed before pack resolution and covers pack read, DNS, artifact prep, frame reads, Playwright import/loader, launch and comparison. Cleanup closes tracked resources concurrently under one shared 3 s grace, so the result returns within the deadline plus roughly 3 s; hung closes are abandoned (underlying teardown may linger), and late-resolving resources get an unawaited closure attempt. An artifact write failure is surfaced in `limitations` and blocks the verdict; an uncreatable or symlinked verify path aborts the gate. `cameraAngleDeg` stays `null` because the pack carries no comparable camera angle (the three adapter stores one camera pose, not an angle; spector stores none); capture does not detect reference-side context loss. Build URLs must resolve publicly; the exact-origin loopback allowance is an internal test seam, not a tool input. |
| `stack.ts` | ~192 | Marker-based stack fingerprint: `detectFramework` (8-framework table-order precedence), `detectCss` (class-attr-scoped Tailwind density vs Bootstrap markers, arbitration ladder), `collectLibs`, deterministic `buildStack` (`stack-fingerprint-v1`, no timestamps), and `analyzeStack` (one polite fetch, neutral UA, AbortController timeout; never throws — returns `{ error }`). Powers `analyze_stack`. |
| `gsap-stub.ts` | ~562 | Pure + synchronous `buildGsapStub` + `normalizeEase`: one GSAP timeline per scroll-census anim plus synthesized observed keyframe tracks that supersede overlapping census/measured timelines and inherit their pin/scrub flags (inner-scroller captures mapped to window scroll; no scroller/querySelector emitted) (trigger, `start: "top 80%"`, scrub/pin, `durationMs` → seconds, cubic-bezier → nearest GSAP token via a 20-row bezier table with 1-decimal rounding), optional scroll-driven camera module with anchors synthesized from pose-grid scroll ratios (y=r·2.5, z=12−r·4, gated on `canvasW>0` + ≥2 snapshots; guidance, not recovered camera data), unconditional reduced-motion guard, `<` neutralized for script safety, no `eval`, byte-deterministic, never throws. Powers `build_gsap_stub`. |
| `build-project.ts` | ~3138 | build_project core: rebuild-shape section split (top-level roots keyed on the `c-N` class + generic fallback), single source-ordered stylesheet split (site.css; :root, nested @layer order statements and anonymous @layer blocks stay in place, no tokens.css/shared.css/section-N.css; local imports/link media fold via parse5-based HTML parsing with redacted warnings, srcset/imagesrcset/poster/image-set assets copied with target-specific rebasing; pinned inline head styles before kept links stay in place without a warning; JSON-LD/data scripts preserved in head/body/sections), timeline extraction (quote-aware balanced-paren `.from(` scan so `;`-bearing callbacks never drop a block), vite/astro/next emit dispatch + the `buildProject` orchestration the bin and MCP tool share (rebuild output emits one source-ordered site.css / Next globals.css instead of per-section/token buckets so cascade cannot invert). Emitters are pure files arrays (byte-deterministic tests); CLI arg model maps exits 0/2/3 in `build-project-cli.ts`. |
| `build-project-cli.ts` / `emit-next.ts` | ~52 / ~1,735 | Thin `awwwards-build-project` bin: one JSON line, exit 0/2/3, verify-cli's DI + main-guard shape. `emit-next.ts`: kit `jsx.mjs` port (`htmlToJsx`: class→className, for→htmlFor, style string→object with kebab→camel + `!important` strip, SVG camelCase element/attr mapping, unquoted/mixed-case attributes normalized, strict tag-name validation (invalid tags escaped, never JSX expressions), unquoted section script src/type=module parsed, inline on* handlers/srcdoc dropped with redacted warnings in JSX and opaque HTML (opaque Next innerHTML parsed/re-serialized with parse5; foreign SVG/MathML script/style never raw-emitted), JSON-LD/raw scripts preserved, pre/textarea/nested white-space:pre text kept as JS strings, literal < escaped, text-brace entity escaping) + the Next App Router tree — `package.json`/`next.config.mjs`/tsconfig, `app/layout.tsx` (metadata + font links), `app/globals.css` (single source-ordered stylesheet), `app/page.tsx` and per-section components with kit-verbatim `useEffect` + `gsap.context` + `ctx.revert()` wiring; gsap dep and imports gated on the source's CDN tags. |
| `cli.ts` | ~8 | Startup only: cache/client/handlers, background auto-reindex, daily version/env checks, then `serveStdio` with a per-connection factory - stdout stays clean for JSON-RPC. |
| `server-instance.ts` | ~88 | `createServer({handlers,version})`: a fresh v2 `McpServer` with the profile-selected surface (default `v2` 15, legacy `full` / `legacy` 45, `core` 14; mapping in `test/fixtures/v2-routing.md` and the awwwards-skills repository). `serveStdio` calls it once per connection; the modern-probe -> legacy fallback discards the first instance and builds a second. |
| `version-check.ts` | ~394 | Daily npm-registry check, stderr-only, 3 s timeout, all failures swallowed. Self-update is opt-in via `AWWWARDS_AUTO_UPDATE=1`. |
| `viewport.ts` | ~18 | Desktop (1440×900) / mobile (390×844, DPR 3, touch) profiles. Width/height go in playwright's `viewport` key; mobile flags spread as sibling context options. |
| `types.ts`, `index-cli.ts` | — | Shared types (`SiteSummary`, `SiteDetails`, `ElementMedia`); thin crawl-CLI entry. |

The `pose3d.ts` / `pose-stub.ts` pair (added with the `capture_pose_3d` /
`build_pose_stub` tools) follows the census module conventions: self-contained
in-page snippet, pure reducer/renderer, injectable loader, DI-fakes-only tests.

## Motion learning, fidelity verification and benchmark

Render-feedback workflow (all new options are opt-in and additive; legacy
payloads/verdicts stay unchanged):

1. Capture evidence. `analyze_scroll_map { url, motionEvidence: true }` runs
   the adaptive scroll sweep (coarse sweep + midpoint refinement, dense settle
   sampling, reverse hysteresis; scrub/enter, pin detection, snap and
   smooth-scroll lag; scroll evidence itself leaves `pinSpacingPx` null with an
   `unmeasured-pin` gap, while the GSAP registry supplies measured pin spacing)
   plus a runtime recorder installed before navigation (WAAPI, GSAP registry,
   CDP Animation events), returning an additive `evidence` v1 graph
   (`scenes`, `triggers`, `tracks`/`channels`/`keyframes`, `timelines`,
   `interactions`, `textAnimations`, `visualTracks`, `variants`, `gaps`,
   `limitations`). Use `analyze_hover_census { url, interactions: true,
   actions? }` for real-input micro interactions (hover pointer path,
   focus-visible, active/press, click, toggle, pointer-path) with
   rest/acting/settled/leaving/reverse states, descendants, `::before`/`::after`,
   CSS/WAAPI/GSAP/js-raf mechanisms, reverse timing and View Transition
   detection. `motionEvidence: true` also runs a bounded paired reduced-motion
   observation and adds a `reducedMotion` variant (`same`/`reduced`/`none`/
   `unknown`); truncated or failed sides report `unknown` with
   `verification-partial` rather than claiming `none`. All evidence stages
   share one 35s default deadline from call start so launch/navigation/settle
   plus a normal adaptive scroll sweep and the paired reduced observation fit
   under load (explicit `timeoutMs` is honored; small values keep an 8s floor,
   larger values opt in above 35s, capped 45s), and the reduced pass uses the
   baseline wait strategy/settle. Macro filmstrip/text/opaque visual tracks
   (`motion-macro.ts`) and micro synthesis (`micro-synthesis.ts`) are
   library/benchmark paths, not new MCP tools; `build_project --authored`
   emits synthesized micro CSS/JS (`motion.initial.css` +
   `motion.interactions.js`/`.ts`) when `manifest.evidence.interactions` is
   present, with GSAP declared only when a trigger or synthesized interaction
   needs it. Triggers, tracks, channels, interactions, textAnimations and
   visualTracks carry provenance (`runtime-api` / `cdp` / `gsap-registry` /
   `observed-time-series` / `visual-inference`), bounded confidence and
   explicit gaps; variants carry gaps; scenes/timelines are structural; the
   top-level graph carries gaps/limitations; unmeasured values stay
   null/gapped, never fabricated. Cross-origin frames, workers, OffscreenCanvas/WebGL, closed
   shadow roots, video and Lottie/Rive internal trees are not instrumentable
   and surface as gaps or visual tracks.
2. Manifest/synthesis. `build_motion_manifest` consumes the census plus its
   optional `evidence` graph (`scrollCensus.evidence` or top-level `evidence`)
   and emits `motion.manifest.json` with `manifest.evidence`, `variants`, and
   trigger `channels`/`keyframes`/`snap`/`easeEvidence`/`provenance`/
   `confidence`/`gaps`; `build_gsap_stub` and `build_project --motion
   --authored` synthesize runnable GSAP/ScrollTrigger timelines (plus reduced-
   motion CSS where the evidence carries it). Legacy manifest output without
   evidence stays unchanged.
3. Verify. `verify_build { buildUrl, referenceUrl, motionFidelity: true }`
   runs the aligned motion gate (12 scroll fractions, 4 filmstrip frames,
   matched time/interaction samples, up to 6 interaction candidates, 500
   elements, 60 tracks; 120 s default budget, 600 s max) and appends a separate
   evidence-only `motionFidelity` block + evidence line: `status`, `metrics`
   with nullable metric values (`triggerRange`, `trajectory`, `timing`,
   `placement` including pin/snap matches, `interactions`, `visual` which may
   be null, plus additive `visualTracks` frames/renderer/opaque metrics,
   `textAnimations` kind/final/sequence metrics and `scenes` count/label/
   timing metrics), CDP-only animations, bounded macro capture for visual/text
   evidence, up to 25 ranked redacted `deltas` (incl. `visual-track`,
   `text-animation`, `scene`) and `aligned` counts/viewport/limitations.
   Scene timing availability is reported per side with skipped-field counts
   (only both-null fields say both sides unavailable). Failures, cancellation
   and deadlines return `inconclusive`; legacy `overall`/`verdict`/`bands`/
   `motion` fingerprints never change. `compact=true` keeps legacy keys and
   summarizes `motionFidelity` to `{status, trajectoryRms, missing, extra}`.
   Warning: `verify_build` advertises `readOnlyHint: false` on v1 and v2
   conservatively because `motionFidelity=true` performs real Playwright
   hover/focus/click input (no force) and can mutate DOM state, fire handlers,
   submit forms or navigate; use it only on URLs you are authorized to inspect.
   `verify_build` has no `publicOnly` option: the shared DNS/private-IP guard
   and loopback proxy are active only when `scene3d` is also requested
   (`motionFidelity` captures then use that proxy), and clicks remain real input
   regardless. The default `motionFidelity=false` flow stays legacy
   read-only-like.
4. Fix and re-verify high-severity deltas. `compact=false` returns the full
   block (up to 25 ranked redacted deltas) and evidence lines; use `compact=true`
   for loop summaries.
5. Benchmark gate. `npm run motion:bench -- --check` runs 18 deterministic
   local Chromium fixtures at 1440×900, writes ignored reports under
   `.motion-bench/` (`summary.md`, `latest.json`), and evaluates thresholds in
   `scripts/motion-bench/metrics.ts`: trigger start/end mean and p95 error px,
   scrub/enter accuracy, pin recall/precision, snap recall/precision (new
   `snapPrecision` >= 0.95 counts captured snap positives; unexpected snap
   metadata on a non-snap trigger fails the fixture, as do wrong/missing snap
   points; the legacy baseline records 0), duration/easing errors, trajectory
   RMS/velocity correlation, track recall/precision/extra tracks, filmstrip
   frame similarity/component delta px, micro property/reverse recall, payload
   bytes p95, runtime ms p95, in-page long-task ms p95, plus per-fixture
   failures. Ground truth is enforced per fixture: each trigger's start/end
   range error must be within its declared `tolerancePx`, and a trigger that
   expects `tolerancePx`, scrub behavior, or a non-zero range but has a
   missing range or null range endpoint fails with `trigger ... range missing`
   and contributes a finite sentinel error to the start/end denominators so
   the aggregate cannot pass by shrinking denominators; captured
   `range.scrollMode` and resolved `range.scrollRoot` must match the declared
   document/element root (e.g. inner-scroller `#scroller` structural path);
   `smoothScroll` fixtures require `detected` with `lagPx > 24` while declared
   non-smooth fixtures require detection false; the reduced-motion fixture
   runs the paired `prefers-reduced-motion: reduce` observation, records the
   variant summary on the fixture result, and fails on expected/reduced
   mismatch. Per-fixture budgets fail any fixture with `runtimeMs` > 45,000 or
   any in-page long-task > 200 ms (clear fixture/metric/value/ceiling failure
   text). `inPageLongTaskMsP95` is the true p95 of raw in-page long-task task
   entries across all fixtures (not a p95 of per-fixture maxima); the raw
   sample count is serialized in `sampleCounts`, no long tasks yields an honest
   0 for clean fixtures, and instrumentation failures stay null.
   Library fixture results carry `workload: "library"`. Separate tool-path
   observations call the real `analyze_scroll_map` / `analyze_hover_census`
   handlers with injected loader/deps and validate the handler output: truncated
   evidence/interactions, a missing or `unknown` reduced-motion variant, missing
   expected trigger/track selectors, and missing expected hover
   actions/targets/properties all fail the observation. They report
   `workload: "tool"` `runtimeMs`/`responseBytes` in their own report section,
   excluded from library runtime/payload p95 thresholds and baseline comparison
   (tool runtime/bytes are not thresholded; tool validity/contract failures
   count as fixture/tool failures and fail the gate). Thresholds must not be
   lowered. The measured legacy baseline is
   `scripts/motion-bench/baseline.json` (committed, includes `corpusHash` and
   the new `snapPrecision` key; regenerate only on a clean worktree with
   `npm run motion:bench -- --legacy --write-baseline` — dirty worktrees are
   refused — never hand-edit; `--check` flags a missing/mismatched fixture
   corpus hash as stale baseline). `--legacy` runs the pre-existing
   observed-motion/hover path; `--live [urls]` (or `AWWWARDS_MOTION_LIVE_URLS`)
   adds unthresholded, redacted live-page evidence and is never part of CI. CI
   runs the full `motion:bench -- --check` gate on one representative Linux row
   (Namespace runner, Node 22); the other matrix rows keep browser smoke and
   Chromium suites without the full benchmark.

## Search semantics (read before touching `src/server/handlers/awards.ts`)

`search_sites` invariants, each pinned by tests in `test/server.test.ts`:

- **One filter per URL.** Combined filter URLs return 404 on awwwards.com, so
  `buildFilterUrl` picks the highest-priority filter (color > award >
  technology > first tag) and the rest are verified client-side by
  `matchesFilters`. `honorUrlSource` skips re-checking the URL filter for
  freshly scraped rows only.
- **FTS skip-query-check.** FTS matches prefix+porter-stem; re-checking the
  query with substring semantics would wrongly drop stem matches
  ("magazines" → Magazine). FTS-sourced rows skip the query check.
- **Scrapes re-run FTS.** After `upsertSites`, both the empty-window and
  partial-top-up paths re-run the query over the full fresh cache, so a row
  that just arrived is judged exactly like a warm row (cold "magazines" finds
  Magazine on the first call). Rows scraped from a **color** or
  **winner-category** page are pinned to that page's slugs: those URL filters
  have no client-checkable marker, so the re-run must not add cached rows from
  other pages. Substring matching remains only the FTS-unavailable fallback.
- **Facets are exact.** Requested tags/technology and stored display tags both
  run through `canonicalFacet` (trim → `slugifyTag` → display-slug alias →
  technology alias) and compare with equality: `react` no longer matches
  `React Native`, while `nextjs` / `Next.js` / `next-js` all resolve to
  `next-js`, and display names meet their URL slugs (`Adobe Illustrator` ↔
  `illustrator`, `SEO` ↔ `seo-1`). `buildFilterUrl` uses the same path.
- **Query tokenization.** Punctuation is a token boundary (`next.js` →
  `next` + `js`); punctuation splits before alias expansion, so `nextjs,` /
  `(nextjs)` resolve to the same tokens.
- **Color is never served from cache.** Site rows carry no colors, so a color
  search always scrapes its filter page.
- **Page-window scrape.** An empty requested window → scrape and serve the
  re-queried fresh cache. A *partially* filled window → best-effort top-up
  scrape, then the same global re-rank (bm25 order preserved). A failed top-up
  keeps the cached page window.
- **Top-up scrapes are best-effort.** A failed fetch must not escape to the
  stale-fallback catch, which would silently discard the cached page window.
- **Never cache an all-empty parse.** `get_site_details` /
  `get_site_elements` treat an all-empty detail as layout drift and leave it
  uncached so the mismatch keeps surfacing. One fetch feeds both caches.
- **Zero results get hints, not live fetches.** Loose-match OR hint (up to 3
  slugs) + taxonomy suggestions computed from cached categories only.
- **Stale fallback.** On live-request failure, serve stale cache — and the
  cache lookup itself is guarded (the store may be the failure source).

## Parsers & drift: the safety net

awwwards.com is a moving target, so the parsers follow strict conventions:

- Every regex / `split` / `indexOf` anchor carries a date-stamped
  verification note ("verified live 2026-09-XX").
- **`parseJuryDimensions` refuses to guess**: if the chartbar labels are not
  exactly Design/Usability/Creativity/Content, it returns undefined instead
  of mapping by position.
- `parseElements`: `null` = no Elements section (legitimate); empty array =
  markup drift (never cached).
- Description: curated `>Description</h2>` section primary (~16 % coverage),
  `og:description` meta fallback (~50 %).
- Elements media paths come in two schemes — modern `element/YYYY/MM/…` and
  2018-era `external/YYYY/MM/…` — both with `_static.jpeg` posters on the CDN.

Three layers guard these anchors:

1. **Fixtures** — real saved awwwards pages in `test/fixtures/` (listing +
   four detail variants, 300–600 KB each). All parser tests are offline.
2. **Drift probe** — `scripts/parser-drift-probe.mjs` (`npm run drift`)
   checks every parser anchor against the live listing and detail pages
   (2 fetches at 1 req/s) and against the committed fixtures
   (`npm run drift -- --fixture`, offline). Writes `.drift/status.json`.
3. **CI** — a daily GitHub Action (`.github/workflows/parser-drift.yml`)
   runs the live probe and opens/updates a single tracking issue on drift
   (auto-closes when green).

When a drift issue lands, the fresh HTML snapshot becomes the new fixture.

## Tests

```bash
npm run build   # once before npm test: protocol-catalog spawns dist/cli.js
npm test        # offline, vitest, fixtures only — no network
npm run smoke   # manual live smoke test (test/live-smoke.ts)
npm run protocol:smoke  # needs Chromium: core validates one real verify_build
npm run motion:bench -- --check  # needs Chromium: deterministic motion benchmark + thresholds
```

`protocol:smoke` accepts an explicit candidate CLI (`node scripts/protocol-smoke.mjs dist/cli.js`)
and compares both protocol eras for all profiles with Atlas off and on. Its pinned baseline
catalog is `scripts/fixtures/protocol-catalog.json`. Regenerate it from **this checkout's**
`npm run build` after **any** surface change (add, remove or rename a tool, or change a
profile), using **this checkout's** script:

```bash
node scripts/protocol-smoke.mjs dist/cli.js \
  --dump-catalog scripts/fixtures/protocol-catalog.json
```

Run it once with and once without `AWWWARDS_MCP_ATLAS=1`; each run replaces one state and
keeps the other. Dumps merge the requested state, are written atomically and record the
candidate's package identity. A stale fixture fails `test/protocol-catalog.test.ts`, so
regenerate it in the same change as the surface edit.

Run via `npm run build` + `node dist/cli.js`, not tsx: tsx's esbuild
`keepNames` injects `__name` into page.evaluate-serialized snippets, which
throws `ReferenceError` in the page; and always rebuild `dist` after pulling,
or the motion evidence sheet silently degrades to `null`.

Suites: `parsers` (fixtures pin every anchor), `cache` (FTS on/off, TTLs),
`server` (the merge semantics above — the largest suite), `indexer` (lock,
resume, abort), `motion` / `capture` / `structure` (fake playwright +
injectable ffmpeg — nothing launches a browser), `awwwards` (fetch fake),
`version-check`. `vitest.config.ts` raises the timeout to 30 s for the
multi-page indexer crawls.

Dependency injection is the pattern everywhere a hard dependency exists:
`AwwwardsClient.fetchFn`, `Cache` paths + clock, playwright loaders,
`ffmpegFn`. Write new tests against fakes, not networks.

## Resource limits & diagnostics

Read once at startup; `src/tool-profile.ts` owns the registration guard and its
tests import it directly (cli.ts connects to stdio on import). The guard is
called from `server-instance.ts`, once per `serveStdio` factory invocation.

- `AWWWARDS_MCP_PROFILE=v2|full|legacy|core` (default `v2`) - `v2` is the
  default and registers the 15-tool consolidated surface (16 with Atlas)
  instead of the 1.x list; `full` (alias `legacy`) restores the complete 45-tool
  1.x surface (49 with `AWWWARDS_MCP_ATLAS=1`; 41 historical +
  `shortlist_references` + 3 rebuild probes); `core` registers only the 14
  legacy build-loop tools, brief to verify and discovery included (including
  `get_annual_categories` and `shortlist_references`). The profile is read once
  at startup, so changing it needs a restart.
  The complete 1.x → v2 mapping for all 36 replaced names lives in
  `test/fixtures/v2-routing.md` (a copy of the doc owned by the
  [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills));
  the full surface has 40 legacy names because `shortlist_references` and the
  three full-only rebuild probes (`probe_page`, `dump_computed`,
  `capture_webgl_program`) are v1-only and have no v2 branch. The skills carry
  matching profile notes so an agent never calls a 1.x name in a v2 session.
- `AWWWARDS_MCP_MAX_RESPONSE_BYTES` (default `32000000`) - full serialized
  result bytes (text, inline images, `structuredContent`, `_meta`). Every
  over-budget result is replaced by `isError: true` with only the
  `{truncated:true,tool,bytes,limit,note}` text notice; no
  `structuredContent`, payload or `_meta` survives. The notice is a fixed
  recovery envelope (about 200 bytes; at most 1 KiB for every registered tool
  name), so a configured limit below it still returns a slightly larger error
  envelope.
- `AWWWARDS_MCP_DEBUG_MEMORY=1` - one JSON line per tool call (duration +
  `process.memoryUsage()`) on stderr; stdout stays JSON-RPC-only.
- `AWWWARDS_MCP_IMAGE_RETENTION_DAYS=N` - prune cached images older than N days
  at `Cache` construction; 0/unset keeps them.
- `AWWWARDS_MCP_IMAGE_MAX_BYTES` (default `26214400`, 25 MB) - cap for one CDN
  image/asset download; a declared or streamed oversize body is aborted and
  never fully buffered. Cache dirs are created 0700 and the database is 0600
  on POSIX; newly written images use 0600 and atomic rename. Existing cache
  dirs are repaired on open; existing image files are not chmod-repaired.
  Windows ignores the modes.
- Screenshots: 2.5 MB base64 inline budget (`maxInlineBytes` overrides it),
  estimated from the raw buffer (`4*ceil(n/3)`) before conversion;
  `inline:false` omits the preview. Pose and component inline images count
  toward the response budget too.
- HAR: 20 MB cap, checked before and after `readFile`; 2000 entries.
- Bundle edges: import/reexport declarations up to 8 KB each; a longer
  declaration sets `truncated:true` instead of disappearing silently.

The legacy `AWARDS_MCP_*` names (one fewer W, v1.14.0) are accepted as a
one-release fallback; the canonical `AWWWARDS_MCP_*` value wins.

## Scripts & tooling

| Script | Purpose |
|---|---|
| `scripts/doctor.mjs` | `npm run doctor` — checks network, drift, deps, cache, boot; applies fixes. |
| `scripts/parser-drift-probe.mjs` | `npm run drift` — live + fixture anchor probe (see above). |
| `scripts/enrich-styles.mjs` | Phase-1 style-classification experiment via a self-hosted simple-jev classifier (spec: `docs/superpowers/specs/2026-09-20-jev-style-enrichment-design.md`). |
| `scripts/make-demo.mjs` | Builds the README demo assets. |
| `scripts/record-scrollthrough.mjs` | The validated recording script `motion.ts` was ported from. |
| `scripts/motion-bench.ts` + `scripts/motion-bench/*` | `npm run motion:bench -- [--legacy] [--check] [--fixture <id>] [--live [urls]] [--json <path>] [--write-baseline]` — 18 deterministic Chromium fixtures at 1440×900, metrics/thresholds (`metrics.ts`), per-trigger tolerance/scroll-mode/root/snap/smooth-scroll/reduced-motion ground-truth enforcement, per-fixture runtime/long-task ceilings, true raw long-task p95 with serialized sample counts, separate tool-path observations (real handlers, `workload: "tool"`), measured legacy baseline (`baseline.json` with `corpusHash`; `--write-baseline` refuses dirty worktrees), ignored `.motion-bench/` reports; CI runs `--check` on the Namespace Linux Node 22 row only. |
| `scripts/v2-live-parity.mjs` | `npm run parity:live` — manual live parity check (not CI): starts real stdio servers for legacy `full` and default v2 against copied cache snapshots plus a loopback browser fixture, runs equivalent calls across every mapped operation (cached Awwwards data, browser/network tools, offline builders, retained flat tools) and compares normalized results, ignoring timestamps, temp paths and measured perf lines. |
| `scripts/pack-smoke.mjs` | `npm run pack:smoke` — packs, installs into a temp global prefix, runs all four bins and the side-by-side browser layout (CI, after build). |

## Skills & showcase

- Agent skills live in the separate
  [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills),
  which is their source of truth: edit, test, and review them there. This MCP
  repository does not carry skill copies and does not ship them in the npm
  package. `test/fixtures/v2-routing.md` is a copy of the routing doc kept only
  so the MCP test suite can validate the v2 mapping against the registered
  schemas; update it when that doc changes.
- `showcase/` holds real sites built through the loop (`ridge`,
  `afjal-portfolio`, `fallow-press`, `neutomni`, `nio`, `two26`), each with `_qa/` capture evidence. They
  double as regression demos for the capture/structure/motion tools.

## Conventions worth preserving

These are hard-won; check for them before "simplifying":

- `page.evaluate` snippets are self-contained and reach browser globals via
  `globalThis` (no DOM lib in tsconfig).
- Per-operation SQLite open/close; batched transaction upserts.
- Optional heavy deps (playwright, ffmpeg-static) stay unresolved at compile
  time and resolve lazily at runtime. Capture/structure/a11y/motion/browser
  failures return in-band install hints; component/images/tokens pass the raw
  loader/module error through.
- Bin wrappers use `isCliEntry` (`src/cli-entry.ts`) — realpath plus the
  advertised aliases — because npm runs a bin through an extensionless
  `.bin` symlink. Never go back to a compiled-filename suffix check: it misses
  the alias and exits 0 silently.
- stdout is the MCP JSON-RPC channel — every log/notice goes to stderr.
- New crawler code must keep the politeness contract: `/websites/…` paths
  only, 1 req/s, no query-string pagination (`/tag/`, `/search-websites`,
  `/elements/*` etc. are robots-disallowed and have not been fetched since v1.16.0).

## Contributing

PRs welcome — parser-drift fixes especially (a fresh HTML snapshot attached
to a drift issue is the fastest merged PR). See [CONTRIBUTING.md](CONTRIBUTING.md)
for branch naming, the PR template and the politeness constraints. Security
issues go privately via [SECURITY.md](SECURITY.md).

MIT — see [LICENSE](LICENSE).
