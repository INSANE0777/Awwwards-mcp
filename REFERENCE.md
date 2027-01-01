# awwwards-mcp reference

Long-form reference for [README](./README.md): tools, setup, indexing, Atlas, limits, showcase, credits and ethics.

## Tools

| Tool | What it does |
|------|--------------|
| `search_sites` | Search by color, tags, technology, award type or free-text query; e.g. `award: "soty"`, `award: "nominees"`, `award: "ecommerce"` (winners), or a technology alias like `technology: "nextjs"` which canonicalizes to the live slug. Multi-word queries match against the local FTS5 index and rank BM25 (title hits lead); zero results come with loose-match and taxonomy-tag hints. Default full results include each site's screenshot; use `responseMode: "compact"` for concise cards and inline previews of only the first two results on the requested page. |
| `get_site_details` | Design DNA for one site: palette, technologies, elements, awards, description. Batch (`slugs`, up to 10) is compact enrichment for a shortlist — `compactSiteDetails` per slug (lists as counts, ≤500-char description, awards), cached/fetched/error status, no inline images. |
| `compare_sites` | Compare 2–3 sites' design DNA and jury scores as text-only JSON. Uses cached details or fetches missing detail pages. |
| `create_design_brief` | Turn 2–5 selected site slugs plus a required project goal into a deterministic, cited build brief. Uses cached detail/element evidence and cached Motion DNA first, fetches only missing details, returns Markdown plus versioned JSON, and runs browser band analysis only with `includeStructure: true`. |
| `shortlist_references` | Turn a rebuild brief and 1–6 structured criteria into up to 5 Awwwards references labelled `recommend` or `consider`, with rebuild evidence, explicit unknowns and a local dossier at `outDir`: `shortlist.md`, offline `shortlist.html`, `shortlist.json` and `reference-decision.json`. Candidates that fail a hard constraint are listed separately under `excluded` with a reason and do not count toward the limit. Probes live sites; optional Playwright supplies structure, motion and screenshot evidence, and missing browser evidence is recorded as unknown or partial evidence. `must` criteria are coverage requirements, not per-candidate passes. No taste score, no auto-pick; adoption unproven; no hosting or telemetry; `outDir` must be absolute. |
| `get_index_status` | Read local index count, crawl progress, last success/error, lock state and freshness without network requests. |
| `get_index_stats` | Aggregate metrics over the **local cache only** (zero network). **All-time:** site count, gallery element count (`elements.total`) and technology/tag frequency (`items[].tag`); `elements.corpus` discloses the whole locally cached element set — total, gallery, site, categorized/uncategorized, builtWithKnown and oldest/newest fetch timestamps (aggregates only, no titles or slugs). **Windowed** by `windowDays` (default 90, 1–3650): cached details, palette colour frequency and jury score stats (n/avg/median) from at most the 500 most recently fetched detail rows, plus Motion DNA library frequency. Coverage is labelled `"locally cached subset"` on every metric; `windowDays`/`detailsCached`/`detailParseCap` appear only on the windowed metrics, while sites/elements/technologies are explicitly all-time. `top` caps each frequency list (default 10, 1–50). Aggregates only — no site slugs or titles. Personal, non-commercial use. |
| `get_site_elements` | Component-level visuals for one site: each element's poster image inline (3D models, video content, mobile layouts, microcopy…) + video URLs. |
| `list_categories` | Every filter the agent can search by (200+ tags, 27 colors). A legacy cache without technology facets is refreshed on read; if that refresh fails the response sets `taxonomyStale: true` with a `taxonomyWarning`. |
| `get_collections` | Browse Awwwards' curated and member collections. No slug lists collections (paginated, ~32 per page, `owner`/`ref` on every row); a slug returns one page of that collection's site cards (curated e.g. `brutalism`, or `owner/slug` for member collections; `page` works for collections too). Results expose `siteCards` separately from `items` (all collectables), so element-only collections return empty sites rather than a parser error. 7-day local cache. Personal, non-commercial inspiration use. |
| `search_directory` | Browse the Awwwards directory of agencies, studios and freelancers: name, profile slug, location, website and award counts. Filters are path-based (`country`, `category`, `budget`; one per request — e.g. budget `over_hundred_thousand`). Country must be canonical and case-sensitive (`United States`, not `united states`). Results carry `applied`/`ignored` filter arrays; free-text `query` is matched client-side over the one fetched page. Contact details are stripped. 7-day local cache. Personal, non-commercial inspiration use. |
| `get_annual_categories` | Official Annual Awards categories (Site of the Year, Agency of the Year, …) with nominee counts from Awwwards' public read-only API. Nominee details hydrate on request. Personal, non-commercial inspiration use; media URLs are reference-only. |
| `get_annual_nominees` | Nominees in one Annual Awards category, hydrated on demand at 1 request/second (default 10, max 20). Site summaries include `siteSlug` and `inLocalIndex` so agents can jump to `get_site_details` when the daily index has the site. |
| `get_annual_nominee` | One Annual Awards nominee in full — site: date, description, designBy, country, images/videos; agency: location, avatar, award tag counts, featured projects. Accepts a UUID, a full `/api/annual/nominees/...` path, or category+slug; the slug form may hydrate up to 20 uncached nominees at 1 req/s (~20s worst case), so prefer an id when known. Media URLs are reference-only (`mediaNote: "reference-only"`); nothing is downloaded. |
| `capture_live_site` | Optional: fresh full-page screenshot of any live URL. Waits for `load` + a settle window with a pre-scroll capped at 80 × 450px steps / 8 s (step- and time-capped so a growing page cannot stall it), so heavy sites work (`waitStrategy: "networkidle"` available). After the scroll it waits up to 10 s for a full-screen fixed preloader (≥90% viewport, z-index ≥100) to clear, so the site — not its loader — is captured; `waitForOverlay: false` skips that wait. Pass `viewport: "mobile"` for the 390×844 iPhone-class render (`"desktop"` 1440×900 default). On inner-scroller pages (`body` pinned, an inner container scrolls) it returns `mode: "anchors"` — six ordered viewport screenshots down that container as JSON `anchors[].scrollTop`/`file` paths, with no inline image and no top-level `file`; `scrollCapture: "viewport"` forces one explicit viewport shot instead. Document-scrolling pages keep the single full-page capture. Inline previews are capped at 2.5 MB of base64; `inline: false` keeps only the saved file. (needs [playwright](https://playwright.dev)). |
| `analyze_page_structure` | Section band map of any page (live URL or local file:// build): tag, background, offset, height per band. Detects the real scroll container when the page pins `body` and scrolls an inner element (`overflow-y: auto/scroll`), reports it as `scrollRoot` (`tag#id.class`), and measures every band and landmark in that scroller's coordinates; the pre-scroll drives the same container. Adds a conservative `scrollMode` (always present: `document`/`element`/`virtual`/`canvas`); `virtualRoot` appears only with `virtual`, and `note` only with `canvas`. Virtual inference needs a wide wrapper taller than the viewport plus 100 px with no hidden, fixed/overlay or clipped ancestry; element and virtual modes carry no note. `canvas` needs one visible canvas covering at least 80% of the viewport after its own and ancestor inset/overflow clipping, and no taller supported layout. `virtualRoot` is a label, not a guaranteed selector or replay root, and a canvas note never claims the DOM is empty; scroll-root identity for duplicated roots remains deferred (`SCROLL_ROOT_UNKNOWN` instead of a guess). Compare a reference site's structure against your build. Same heavy-site-friendly wait (`waitStrategy: "networkidle"` available); `viewport: "mobile"` analyzes the phone-class layout (`"desktop"` default). `compare: "mobile"` adds a second 390×844 capture and returns `mobileBands` + `diff: {heightDelta, bandsAdded, bandsRemoved, reordered}` (label-matched); if the mobile capture fails you still get the desktop result plus `mobileError`. Without `compare`, no second capture runs; `scrollMode` is always present on current records, `virtualRoot` and `note` appear only in their modes, and all three are absent from legacy records. `cdpEndpoint` instead attaches to a browser you started (loopback only, requires `AWWWARDS_MCP_ATTACH=1`) and scans the already-open matching page — it never navigates, scrolls, clicks or creates tabs, and disconnects without closing yours. (needs [playwright](https://playwright.dev)). |
| `probe_page` | Declarative page probe for rebuild measurement (full profile, v1-only; no v2 branch): samples up to 20 deduped selectors (up to 10 matches each per sample) with rects and up to 32 computed properties at up to 150 scroll samples on the detected active scroller (`scrollMode` is `document` or `element` with descriptive `scrollRoot`; an inner overflow-y auto/scroll container is found by a bounded 3000-node scan). Scroll height is re-measured during sampling: without `scroll.to`/`scroll.steps`, growth extends the scroll plan up to 150 samples; with explicit `scroll.to`, growth may extend toward the requested `to` (and cap); explicit `scroll.steps` keeps its sample count fixed. Growth sets `warning` and sets `scrollSamplesTruncated` when sampling cannot cover the requested/page endpoint; hitting the 150-sample plan cap or the 4M-character serialized sample budget also sets `warning`. Discovers `position:sticky` elements once (bounded 3000-node scan, max 20 tracked; `stickyCount`/`stickyTruncated`) and re-reads their offsets per sample. Records up to 10 hover before/after style diffs (each selector+index is scrolled into view if needed, hovered one at a time with the pointer reset to (0,0) and a bounded settle; snapshot/selector failures return a per-sample `error` with before styles preserved; never clicks) and optionally the first 200 network responses of all resource types as metadata (bodies are never read or returned; Chromium still downloads resources to render) plus a bounded DOM media inventory (`img`/`video`/`audio`/`sources`; max 100 elements and 10 sources each; a DOM scan failure sets `media.domError` and `mediaTruncated`, and `mediaTruncated` also covers response/element/source overflow). Supports `sticky`, `media` and optional safe overlay dismissal (`overlays: "dismiss"` default / `"keep"`; the shared helper only clicks visible safe-activation controls in dialog/overlay/known-consent roots when every label is an explicit deny/close phrase, never submits forms or natively follows links, presses Escape once when a click was attempted, waits a bounded settle and reports labels, plus `overlaysUrlChanged` when the URL changes; page handlers may still navigate or change state). `"keep"` skips all overlay clicks and leaves overlays untouched, but `probe_page` still scrolls, moves the pointer for hover samples and writes transient internal `data-*` markers for scroll-root/sticky/hover tracking - omit `hover` and use `scroll: { steps: 1 }` for minimal interaction. `probe_page` and `dump_computed` advertise `readOnlyHint: false` because default dismissal can click safe controls; pass `overlays: "keep"` for no overlay clicks. Returned URL/error/media fields and URL-like values in computed styles are redacted (credentials/query/hash stripped; `data:` payloads reduced to `data:<mime>`; `srcset` parsed strictly) while paths remain. No arbitrary JavaScript is accepted; counts/strings/aggregate output are bounded, invalid selectors land in `selectorErrors`, truncation flags disclose caps and `warning` explains unscrollable/growing/capped/budget-truncated sampling. Returns a Playwright install hint when the optional Playwright/Chromium is missing. Accepts `https://`/`file://`, `viewport`, `waitStrategy` and `publicOnly`. Returns measured computed evidence, not authored CSS provenance. (needs [playwright](https://playwright.dev)). |
| `dump_computed` | Bounded computed-style subtree dump over every matched root (full profile, v1-only; no v2 branch): walks all matched roots in document order within `maxNodes` (default 200, max 500), returning `count` (pre-cap root matches), `rootsDumped` (only roots that contributed at least one node to returned nodes after node/aggregate-budget truncation), descendants to `depth` (default 2, max 12) and up to `maxNodes` nodes with `path`, tag, id/classes, rect, bounded text, up to 32 computed properties and optional `html` as a bounded redacted `outerHTML`-like serialization (`includeHtml`, ≤500 chars; comments omitted, max 8 attributes, max 50 children/200 visits; not raw DOM `outerHTML`). `truncated` is true when roots, nodes, depth levels or a node's 300-child cap are skipped, or when the 4M-character aggregate node budget is hit. Uses the same safe overlay dismissal (`overlays: "dismiss"` default / `"keep"`; `"keep"` only reads/styles, with no clicks, scroll or pointer moves), accepts no arbitrary JavaScript, and returns an error for an invalid/missing selector or no match. URL/error fields and URL-like values in styles, text and html are redacted (credentials/query/hash stripped; `data:` to `data:<mime>`; `srcset` strict) while paths remain. Accepts `https://`/`file://`, `viewport`, `waitStrategy` and `publicOnly`, and returns a Playwright install hint when the optional Playwright/Chromium is missing. (needs [playwright](https://playwright.dev)). |
| `capture_webgl_program` | Captures main-thread WebGL1/WebGL2 shader and program metadata (full profile, v1-only; no v2 branch) by hooking `shaderSource`/`attachShader`/`detachShader`/`linkProgram`/`useProgram` (plus supporting shader/program/uniform query hooks) before page scripts run. Returns bounded deduped shader sources keyed by full-source hash (type + full source content, vertex/fragment/unknown, declared length and truncation; default 64 shaders / 32 programs / 20,000 chars per source, hard caps 512 / 256 / 200,000, aggregate source budget), program-shader links (shaders removed with `detachShader` are excluded), snapshot-time uniform names/types/values (≤64 per program), `linked`/`used` flags and canvas labels/sizes (≤32; `canvasesTruncated` is true when the page has more than 32 canvases). `shadersTruncated`/`programsTruncated` report shader/program overflow or source truncation. Main-thread `WebGLRenderingContext`/`WebGL2RenderingContext` only: workers, OffscreenCanvas, iframe realms and WebGPU are not covered; page scripts can detect or replace the hooks, so evidence is best-effort and tamperable. URL and error fields are redacted (credentials/query/hash stripped; `data:` to `data:<mime>`) while paths remain. Accepts `https://`/`file://`, `viewport`, `waitStrategy` and `publicOnly`, and returns a Playwright install hint when the optional Playwright/Chromium is missing. (needs [playwright](https://playwright.dev)). |
| `record_site_motion` | Optional: short motion-through video of a live URL — preloader, scroll-triggered and hover/cursor animations. Returns an inline filmstrip JPEG plus the saved .webm path. `viewport: "mobile"` records at phone size — the filmstrip renders at the selected viewport, no pillarboxing (`"desktop"` default). Every recording also produces a **Motion Evidence Sheet** (`sheet.html` + `motion-sheet.md`): census-directed keyframes, consecutive-frame diff masks, an onion-skin composite, a cursor-trail overlay and a phase timeline — motion video turned into a document a model can actually read. Degrades gracefully: recording never fails because the sheet does. (needs [playwright](https://playwright.dev) + ffmpeg-static). |
| `search_elements` | Search the element corpus (footer, hero, pricing, 404…) by free text: cached `source:"gallery"` records plus `source:"site"` records backfilled from new winners' own Elements sections; ranks BM25 over title/author/category. `category` (exact) and `stack` (case-insensitive substring, all terms AND) are applied across the whole cached corpus before the limit. It does **not** crawl the robots-disallowed `/elements/*` gallery. |
| `get_element` | One element record: title, category, author, built-with stack, related elements and its media URL (image or video) pointing at awwwards' CDN. |
| `get_motion_dna` | Runtime motion fingerprint of a live URL: animation libraries, render engines, ScrollTrigger stats (trigger count, scrub ratio), tween easing/duration vocab and the scroll model. Every response carries `cached` (true when served from the 90-day cache) and `cacheAgeMs` (0 for a fresh capture); cached rows older than 90 days or structurally incomplete/malformed are recaptured instead of served. `recapture` or its alias `forceRefresh` bypasses the cache. (needs [playwright](https://playwright.dev)). |
| `analyze_scroll_map` | Per-element scroll-motion census of any URL: selector path, trigger source (gsap-scrolltrigger / native css scroll & view timelines / data-attr / css-keyframe / SMIL), animated props, duration, easing, scrub/pin flags and SVG stroke draw-ins — the rebuild recipe an agent can wire straight into GSAP timelines. Optional `scrubProbe` re-drives the page through ≤8 scroll steps and samples each scrubbed trigger's real progress curve (`scrubCurves`); every payload ends with a `choreography` block — `hints[]` (selector/value/source) and `groups` read from `gsapTriggers` tween vars and stepped sibling `delayMs`. Opt-in `observedMotion: true` sweeps a bounded scroll range BEFORE `preScroll` (default 15 steps, 5-25; ~200 ms settle) sampling 14 computed style props for up to 800 body candidates across any mechanism (GSAP, WAAPI, CSS scroll/view timelines, IntersectionObserver/custom JS, Motion One, Lenis, inner scrollers) and returns `observed {scrollMode, scrollRoot?, maxScrollPx, steps, candidateCount, changedCount, tracks[{selector, tag, props, startPx, endPx, scrub, pin, keyframes[{progress, styles}], source, staggerGroup?}], groups[{id, startPx, endPx, selectors, kind}], truncated, limitations, note?}` plus `observedNote` when `compact=true` (compact drops observed). Selectors and `scrollRoot` use the same structural tag/`:nth-of-type` paths as the regular census, walking the full ancestor chain (bounded 64 levels) so deep repeated components stay unique (paths are emitted only as complete segments; paths beyond the 200-char cap or elements past the 4096 same-tag sibling bound are skipped and flagged truncated rather than shortened/wrong). Visible inner-scroller ranges are compared against document overflow before choosing the scroll root. Scrub `startPx` is the anchor sample the keyframes progress from, while discrete enter reveals share `startPx === endPx` at the trigger scroll; partial sweeps that stop early keep `endPx` at the last observed change. Computed style values are URL/data-scrubbed in-page before clipping and redacted again host-side on the FULL value before any slicing; selector/tag/root labels strip relative `?` and path-like `#` tails, free-text notes/errors/limitations strip relative `?`/path-`#` tails, and opaque schemes collapse to their prefix. Candidate scanning is bounded (800 candidates, 4000 examined nodes), and huge/tampered page arrays are host-capped with `truncated`/limitations. Slow enter transitions spanning multiple samples may read as `scrub`. Opt-in `motionEvidence: true` (default false) runs the adaptive scroll evidence sweep plus a runtime recorder installed before navigation (WAAPI, GSAP registry, CDP Animation events) and returns an additive `evidence` graph (`version: 1`) with `scenes`, `triggers` (`mechanism`, `kind`, `range` incl. scrub/enter, `pin`, `pinSpacingPx` (measured only from the GSAP registry; scroll-evidence tracks leave it null with an `unmeasured-pin` gap), `snap`, `timing`/easing, `provenance`, `confidence` 0..1, `gaps`), `tracks` with bounded `channels[{property, keyframes[{offset, value, easing?}], provenance, confidence, gaps}]`, `timelines`, `interactions`, `textAnimations`, `visualTracks` (opaque canvas/WebGL/Lottie/Rive/video visual inference), `variants`, `truncated`, `gaps[]` and `limitations[]`; `variants` includes a paired `reducedMotion` summary from a bounded second `prefers-reduced-motion: reduce` observation (counts only, `same`/`reduced`/`none`/`unknown`; truncated/failed/incomplete observations report `unknown` + `verification-partial` instead of claiming `none`). Motion-evidence stages share one 35s deadline from call start so launch/navigation/settle, a normal adaptive scroll sweep and the paired reduced observation fit under load; an explicit `timeoutMs` is honored (small values keep an 8s floor, larger values opt in above 35s, capped at 45s). Provenance values are `runtime-api`, `cdp`, `gsap-registry`, `observed-time-series` and `visual-inference`; explicit gap codes include `unmeasured-easing`, `unmeasured-duration`, `unmeasured-pin`, `unmeasured-text`, `opaque-renderer`, `cross-origin-frame`, `worker-canvas`, `budget-truncated`, `reduced-motion-absent`, `unsupported-css`, `interaction-unreachable`, `snapshot-dynamic` and `verification-partial`. Bounds: 40 scenes, 120 triggers, 60 tracks (16 channels each, ≤24 keyframes per channel), 60 interactions, 40 text animations, 20 visual tracks (≤24 frames), 40 timelines, 2,000,000 payload chars, selectors ≤200 chars, values ≤160 chars, labels ≤120 chars, free text ≤300 chars, 30 limitations. Labels/styles/values are redacted on the full input before clipping and again host-side; cross-origin frames, workers, OffscreenCanvas/WebGL, closed shadow roots, video and Lottie/Rive internal trees are not instrumentable and stay gaps/visual tracks rather than fabricated motion; capture failures degrade to a partial graph (`truncated: true`, `verification-partial`) instead of failing the census. `compact=true` drops `evidence` and adds `evidenceNote` (use `compact=false` for manifest evidence). (needs [playwright](https://playwright.dev)). |
| `analyze_hover_census` | Hover-interaction census: extracts `:hover` rules from readable stylesheets, derives each rule's trigger selector (the part before `:hover`, so `.card:hover .title` hovers `.card`) and queries matching elements across the whole DOM (triggers deduped; caps: 120 triggers, 120 scanned nodes, 4 inspected per trigger per turn). Candidate triggers must be visible (not `display:none`/`visibility:hidden`/`collapse`), non-zero-rect and non-near-zero-opacity (own or ancestor opacity ≤0.05 skipped; ancestor walk bounded at 16 levels); labels up to 20 candidates round-robin and samples before/after hover diffs for 13 watched properties plus transition timing (ms + easing). Descendant changes are reported additively as `targets` and unioned into `changedProps`: hidden/`display:none`/`visibility:hidden`/zero-rect resting baselines are kept and count toward the 40-row cap, and a hidden baseline that becomes visible is diffed against that baseline (a pure visibility/display reveal with identical watched props reports all `HOVER_PROPS`). Label matching never falls back to array index (mismatched targets are skipped). `candidates` is the labeled trigger count (up to 20), not the rule count; `hoverRuleCount` is the capped harvested rule-part count. On touch/mobile the hover loop is skipped with a note. The hover recipe for rebuilds, no video required. Optional `interactions: true` (default false) adds real-input micro-interaction capture with Playwright (no force): bounded candidates/descendants/samples (24 candidates, 24 descendants, 90 samples per probe, ≤1200 ms per probe, 60 interactions) for `hover` (with pointer path), `focus-visible`, `active`, `press`, `click`, `toggle` and `pointer-path`, returning additive `interactions[]` (trigger/target selectors, action, optional pseudo `::before`/`::after`, `states` with rest/acting/settled/leaving/reverse snapshots, `channels`, `timing`, `reverse` and optional `reverseTiming`, mechanism among CSS/WAAPI/GSAP/js-raf/view-transition, provenance/confidence/gaps), `interactionGaps[]`, `interactionTruncated` and `interactionLimitations[]`. View Transition support (`document.startViewTransition`) is detected and reported. `actions[]` restricts probing to a deterministic subset of `hover`, `focus-visible`, `active`, `press`, `click`, `toggle`, `pointer-path`; `press` is the pointer-down label for `active` and when both are requested `active` wins with no duplicate. `compact=true` drops interactions with an `interactionNote`. Warning: `interactions: true` performs real hover/focus/pointer input and can mutate DOM state, fire handlers, submit forms or navigate, so `analyze_hover_census` advertises `readOnlyHint: false`; the default hover census payload and behavior are unchanged. (needs [playwright](https://playwright.dev)). |
| `analyze_bundle` | Bundle forensics for a live page: fetches the page once, downloads its script chunks (script tags, inline scripts, and modulepreload/preload-as-script hints; bounded: ≤40 chunks / 10MB / 1 request/second), saves + hashes them locally, optionally de-obfuscates with webcrack if installed, and greps keywords across the code — chunk paths + match lines so an agent can read the actual animation mechanism instead of guessing. Optional `edges` adds the static import graph over the captured chunks (import/reexport declarations up to 8 KB each). Needs no browser. |
| `analyze_network_capture` | Offline API-surface evidence from a local HAR 1.2 file (a browser DevTools export): requests grouped by method + origin + path template (dates, versions, UUIDs, hex ids and numbers templated; emails, tokens and long high-entropy segments redacted), with counts, statuses, content types and query names only. Reads the file only - never fetches recorded URLs and never returns bodies, headers or query values. 20 MB / 2000-entry caps; `evidenceCoverage` discloses what was excluded. No network. |
| `audit_url` | Runtime + static performance **evidence** for any live URL — never a grade. Runtime: installed Chrome/Edge over raw CDP (no playwright) measures fps, dropped frames, long tasks/animations and layout thrash (`perf: {error}` when no browser exists). Static: fetches the page HTML + up to 8 same-origin CSS/JS assets (≤2MB each, one shared 1 req/s limiter, 10s default timeouts), resolving refs against the final post-redirect page URL; asset redirects leaving that origin are rejected. Scans them for animation anti-patterns, and only declarations an animation or transition actually drives get a property tier and returns severity-sorted findings (`count`, `worst`, ≤50 `findings`, `coverage: {assetsScanned, failed}`) so `worst` is always included. Each half degrades independently. Personal, non-commercial use; audit only URLs you are authorised to inspect. |
| `analyze_accessibility` | Accessibility **evidence** from a live page — explicitly not a WCAG pass/fail. Samples up to `limit` (default 100, max 200) visible text nodes with computed colour and a background **composited bottom-up from the ancestor stack** for fully opaque chains (colour alpha layers; reported as final `rgb()`), then the contrast ratio (worst pairs + selector paths). A sample under any ancestor CSS opacity group (<1) is **excluded from ratios** and counted in `coverage.skippedOpacityGroups` — never approximated. Background images, gradients and pseudo-elements are not composited either, so contrast stays heuristic there. Also: image alt coverage; heading ladder issues; focusable/positive-tabindex counts plus `outline:none` stylesheet rules; unlabeled form controls; document `lang`/title. Returns `coverage`, `heuristic: true` and the note "Evidence only — not a WCAG pass/fail". Accepts http(s) URLs only; degrades to `{error}` when playwright is missing. (needs [playwright](https://playwright.dev)). |
| `build_project` | Convert a single-file exact rebuild (any local `.html`, e.g. the rebuild flow's `full-page-exact.html`) into a runnable **Vite**, **Astro** or **Next.js** project: sections become components, CSS is emitted as one source-ordered stylesheet (`src/styles/site.css` for Vite/Astro, `app/globals.css` for Next rebuild, `styles/site.css` for Next rehost) to preserve the cascade, gsap timelines re-wire in the framework idiom (`useEffect` + `gsap.context` on Next), assets carried. The Next rehost/layout preserves the opening `html` `lang`/`dir`/`class`/`id`/`style`/`data-*` and `body` `lang`/`dir`/`class`/`id`/`style`/`data-*`/`aria-*` attributes (converted to JSX `className`/style objects), while inline `on*` handlers and arbitrary attributes are not copied; an absent `lang` keeps the `en` fallback. An entity `&#13;` reads as LF without JavaScript and is restored by a one-line inline script (first head child for `html`, first body child for `body`), while a literal CR/CRLF is newline-normalized like the browser. Supported `<style media>` blocks keep their media condition and cascade position (rules are wrapped in `@media`), including inline style tags inside Next sections; unsupported media-attribute syntax keeps the unconditional fallback. Rebuild-shape local stylesheets and inline `@import`s fold depth-first (depth <= 3, cycle guard). Missing local imports are dropped with a `CSS @import not found` warning; top-level remote imports are retained at the top with a `remote CSS @import retained` warning, late hoists add `late CSS @import hoisted`, and a conditional folded remote import merges its enclosing condition into the `@import` prelude (`layer()`/`supports()`/media) when representable, otherwise drops the remote import with a `CSS @import condition not representable (remote import dropped)` warning (an `@import` is never nested in conditional CSS). Standard local non-`all` `<link rel="stylesheet" media>` tags fold into conditional `<style media>` blocks; local links whose order against a later kept/non-foldable stylesheet link would be lost stay linked with a `preserve cascade order` warning (pinning inline styles emits no warning; only kept local links warn). Conditioned `:root` rules keep their `@media`/`@supports`/`@layer` wrappers and source order in the single stylesheet (`tokensCss` is an API view only; no `tokens.css`/`shared.css`/`section-N.css` files are emitted). Local `srcset`/`imagesrcset`/`poster`/CSS `image-set()` assets are copied and missing ones warn `asset not found: <candidate>`; refs with `?query`/`#hash` tails copy using the path portion while preserving the original runtime tail, and extension matching uses the path portion. CSS `url()`/`image-set()` refs are rebased per target, Next head tags and sections rewrite local `srcset`/`imagesrcset`/`poster` candidates to root-absolute `/...` (including JSX and opaque HTML; `../` refs stay unchanged, query/hash tails preserved), and Vite/Astro markup keeps its captured relative paths. Build warnings are URL/token-redacted and capped at 500 chars. The Next JSX converter validates tag names against strict HTML/SVG syntax (invalid tags are entity-escaped, never emitted as JSX expressions), parses unquoted/mixed-case attributes including section `<script src>`/`type=module`, drops inline `on*` handlers with a `jsx: dropped inline event handler <name>` warning in both converted JSX and opaque `dangerouslySetInnerHTML` paths (HTML-namespace raw style/script bodies stay verbatim; SVG/MathML foreign-namespace script/style bodies stay markup and are never raw-emitted; non-JS scripts such as JSON-LD stay verbatim across head, loose body and section output in all targets; executable `srcdoc` is dropped with a `jsx: dropped srcdoc attribute` warning), and preserves whitespace in `<pre>`, `<textarea>` and nested inline `white-space: pre*` text. Mixed-case HTML tags lowercase to intrinsic JSX names (SVG camelCase names stay), literal non-tag `<` in text emits `&lt;`, and inline `<style>` blocks before a later non-foldable stylesheet link stay pinned in place (no warning; only kept local links warn `preserve cascade order`). All emitters always emit `motion.manifest.json` plus skeleton modules; optional `motion` (path to an `analyze_scroll_map` census JSON, including `observedMotion` tracks) feeds measured data into that manifest while legacy page scripts stay, and `authored: true` drops legacy page scripts and imports/wires the skeleton modules (passing `motion` alone leaves skeletons inert). Triggers with >=2 observed keyframes synthesize real scrub/enter GSAP timelines in Next hooks and Vite/Astro modules; element-mode captures resolve their structural scroll root at runtime through a guarded `document.querySelector` lookup (missing/invalid root falls back to window scroll instead of throwing); census-only triggers keep inert TODO placeholders. When `manifest.evidence.interactions` is present, `build_project` synthesizes micro interactions into `motion.initial.css` (including one deduped `prefers-reduced-motion: reduce` block) plus `src/animations/motion.interactions.js` (or `components/motion.interactions.ts` for Next) and wires them through authored registries/Astro page scripts/Next MotionRoot; GSAP is declared only when a trigger or synthesized interaction needs it, and legacy no-interaction outputs stay byte-stable. Reads a local file and writes the project dir. One of two local-write tools: `build_project` writes the generated project, and `shortlist_references` writes its dossier to `outDir`. |
| `verify_build` | Score a build against a reference site: band-map compare (Dice score) + motion-fingerprint diff (trigger mix, scrub/pin, easing vocabulary, native scroll timelines) → 0–100 score, pass/warn/fail verdict and evidence lines. `bands` carries one aggregate score plus `matched`/`refOnly`/`buildOnly` labels and a `diagnostics` row per band (reference/build index, match reason, relative-order flag, height delta, background change) — there are no per-band scores. The design-loop gate: build → verify the aggregate band score → fix → re-verify. Optional `domDiff` adds a body-subtree structural diff (missing/extra/reordered/rect drift) between reference and build. Optional `scene3d` adds a separate, opt-in 3D gate that preflights both URLs through one shared DNS/private-IP guard before any legacy scan (a private or loopback URL is refused with no requests, and the legacy acquisitions run behind the same proxy), then replays a `capture_scene_3d` pack on the build canvas and returns its own status/verdict; the legacy verdict never certifies a canvas (see [Opt-in 3D verify gate](#opt-in-3d-verify-gate-stable)). Optional `fidelity: true` adds a separate evidence-only DOM+visual gate under `fidelity`: it matches visible text/media blocks and reports `blockMatch`, `text` (Sorensen-Dice), `position`, `overlap`, `size`, `color` (CIEDE2000), `style` (nullable 0..1 metrics), counts, up to 25 worst `deltas`, and a viewport-top screenshot `pixel` diff (`changedPixelFraction`, `meanAbsoluteChannelError` at YIQ threshold 0.1); it never changes `overall`/`verdict` and reports `inconclusive` instead of inventing metrics. `compact=true` keeps `motion.captureStable` as per-capture stability only (reference/build height or animation-count differences do not make it false). Optional `motionFidelity: true` adds a separate evidence-only aligned motion gate under `motionFidelity`: reference and build are captured with matched viewport/scroll/time checkpoints (12 scroll fractions, 4 filmstrip frames when pixels are included, time samples, up to 6 interaction candidates, 500 elements, 60 tracks) and compared as evidence. It captures CDP-only animation events and bounded macro filmstrip/text/opaque visual evidence per side (1500 ms capture, bounded timeout), and returns `status` (`comparable` | `inconclusive`), `metrics` with nullable metric values (`triggerRange {meanPx, maxPx, score}`, `trajectory {rms, max, velocityCorrelation, score}`, `timing {durationMs, easingRms, score}`, `placement {precision, recall, missing, extra, pinMatches, snapMatches}`, `interactions {stateScore, reverseRecall}`, `visual {frameSimilarity, changedPixelFraction, componentDeltaPx}` which may be null, plus additive `visualTracks {matched, missing, extra, rendererMatches, frameSimilarity, maxFrameDelta}`, `textAnimations {matched, missing, extra, kindMatches, finalMatches, sequenceSimilarity}` and `scenes {matched, missing, extra, labelMatches, timingDeltaMs, timingDeltaPx}` which may be null), up to 25 ranked redacted `deltas` (`missing-track`, `extra-track`, `trigger-range`, `trajectory`, `duration`, `easing`, `keyframe`, `stagger`, `pin`, `snap`, `interaction-state`, `visual-frame`, `visual-track`, `text-animation`, `scene`), `aligned {scrollSamples, timeSamples, interactionSteps, viewport}` and `limitations` (including per-side scene timing availability and skipped-field counts); legacy `overall`/`verdict`/`bands`/`motion` fingerprints are never changed, unmeasured metric values stay null, and failures/cancellation/deadlines (120 s default, 600 s max) degrade to `inconclusive`. `compact=true` keeps the legacy keys and summarizes `fidelity` (metrics/counts/pixel/limitations + `deltaCount`, no `deltas` array) and `motionFidelity` (`{status, trajectoryRms, missing, extra, metrics, deltaCount}`, all metric groups, no `deltas` array). Limits: aligned to one viewport and the sampled scroll/time/interaction plan; opaque visual tracks are filmstrip inference only. (needs [playwright](https://playwright.dev)). |
| `verify_flow` | Step-aligned interaction-flow comparison: runs the same 1-6 scroll/click/wait/hover/focus/type steps on a build and a reference URL (two fresh headless launches, desktop or mobile) and compares path, scroll mode/delta, skeleton hash, text hash and element count after each step. `scroll` drives the detected active scroller (inner element when detected, else window/document; detection is bounded to 3000 nodes, includes body-scroller and hybrid document-footer layouts, and is reported in `scroll.scrollMode`/`scrollRoot`; an inner scroller that disappears after a re-render makes the step `unknown` instead of silently scrolling the window, and a no-op scroll is not reported `same`). `hover` uses Playwright actionability without force, `focus` uses locator focus, and `type` uses `locator.fill` (replaces the value; can enter text into password/sensitive fields, which marks coverage partial, and the typed text is never echoed in the report; reported state paths omit query/hash and all typed text is scrubbed from every report field; typed secrets are never sent into page scripts for scroll-root detection — detection receives only `scanLimit` and host-side scrubbing redacts the returned label before clipping); hover/focus/type/scroll/click each settle 150 ms. `same` only when both sides are complete and untruncated - truncated or failed states are `unknown`. No screenshots; a click or type can still trigger client-side mutations. (needs [playwright](https://playwright.dev)). |
| `capture_component` | Optional: serialize one page component (CSS selector, default `header`) into a portable `component-pack-v1` JSON pack — bounded DOM tree with computed-style tokens (44 keys incl. layout offsets + `::before`/::after pseudo styles, `maxNodes` up to 2000, optional `maxDepth` where values above 12 can exceed Code Mode's depth cap and 12 keeps a capped pack safe), fonts, colors and element animations — for pixel-informed rebuilds. Adds `typography` usage summaries (families/sizes/weights/line-heights/letter-spacings, top 12 each, `sampled` node count) and a deduped `paletteSummary` (colour counts from node styles + pack colors, transparent/rgba(0,0,0,0)/none filtered, top 24). `compact: true` trades detail for tokens: each node keeps only `{tag, classes, rect}` (styles, text, svg, pseudo styles and anims are dropped) plus top-level `fonts`/`colors`; the `typography`/`paletteSummary` summaries are full-mode only. Runs on any URL. (needs [playwright](https://playwright.dev)). |
| `export_design_tokens` | Deterministic design-token export from one computed-style capture: colors, typography, spacing, radii, shadows and borders as ordinal CSS variables (`--color-1`, `--space-1`, …) plus a Tailwind theme map. `selector` defaults to `body`, `maxNodes` to 800 (50–2000); `include` filters categories. Names are ordinals — never semantic guesses — values are deduped, frequency-ranked and capped; a category cap or node truncation sets `truncated` and names the reason in `notes`, and the CSS contains no URLs. Runs on any URL. (needs [playwright](https://playwright.dev)). |
| `analyze_images` | Image-delivery **evidence** for a live page: totals by format, `loading` split (lazy/eager/missing), `srcset`/`sizes` coverage, intrinsic vs rendered dimensions (oversized measured against the capture's `devicePixelRatio`, tiny, zero-rect), broken images and alt coverage; up to 20 issue samples with origin+pathname only (query/hash stripped, data URIs reduced to `data:<mime>`). The page loads its own assets — no tool-initiated fetches, no downloads. `maxImages` defaults to 200 (max 500); `truncated` when the pre-cap total is larger. Not a WCAG grade. (needs [playwright](https://playwright.dev)). |
| `capture_pose_3d` | Hero canvas reference frames → `pose-grid-v1`; runs on any URL. Samples the page's largest canvas at up to 10 scroll steps with per-step scroll ratios (`viewport: "mobile"` supported). Frame evidence only — camera transforms are not recovered. (needs [playwright](https://playwright.dev)). |
| `capture_scene_3d` | Two strict ops. `op:"capture"` writes a `scene-evidence-v1` pack for a WebGL/canvas page (opt-in `emit:"dossier"` writes a `scene-evidence-v2` dossier instead; see [3D rebuild dossier](#3d-rebuild-dossier-opt-in-122)): up to 10 checkpoints (dossier: 2–24 stops via `samplePoints`, or 2–10 via checkpoints; scroll ratio + optional normalized pointer + settle wait), each saving a viewport screenshot and a clipped canvas screenshot (the chosen canvas gets a per-run random marker; duplicate or pre-marked decoys are refused) with requested/actual scroll, scroll range, canvas CSS rect/backing size/DPR and elapsed ms plus a post-screenshot `stable`/`stabilityReason` flag; plus passive framework hints and a redacted inventory of up to 200 of the page's own responses (origin+pathname only, MIME, Content-Length when declared, resource type, texture/model/HDR/shader/script/font/image classification, plus an `assetId` and download status per row). The internal download URL is stored only when the observed URL has no query, fragment or credentials; every other row carries a skip reason. Without adapters, no hooks and no `getContext` are used during capture; the spector adapter injects its own WebGL bundle before load. `op:"download_assets"` fetches up to 32 `assetId`s from one `captureId`: `rights.basis` (`owned`/`licensed`/`permission`) and `rights.evidence` are mandatory because downloading is a licensing decision, are recorded with a timestamp in `provenance.json`, and are not verified by the server. Originals are written to `<cache>/scene-captures/<captureId>/assets` with SHA-256 and an extension validated from MIME/magic (unknown types are skipped unless `allowUnknown` saves them as `.bin`). Caps: 16 MiB/file, 64 MiB/run, 5 manual redirects, 1 request/second, 15s body deadline, 120s overall; every hop is DNS-validated and loopback/private/metadata/reserved addresses are refused. It never crawls, never guesses model or source-map URLs and never uses credentials. **Honest scope:** passive capture (no adapter) recovers no scene graph, camera, controls, shader source or geometry — frames show rendered output only. Two experimental opt-in adapters extend the pack: `adapters:["three"]` adds a bounded `evidence.three` summary from reachable globals (see [Opt-in Three adapter](#opt-in-three-adapter)), and `adapters:["spector"]` captures one WebGL frame into a bounded `evidence.spector` summary with command names/counts, context attributes and capped shader source (see [Opt-in Spector adapter](#opt-in-spector-adapter)). Neither adapter crawls the heap; a requested adapter that finds nothing leaves its capabilities unknown, not available. Capture evidence is written to `<captureId>/evidence.json` + PNG frames (metadata ≤2 MiB, 8 MiB per image, 32 MiB total); responses are compact JSON with paths, hashes, counts, coverage and limitations, never inline bodies. (capture needs [playwright](https://playwright.dev)). |
| `build_pose_stub` | Pose grid → offline three.js+GSAP replay skeleton. Renders a `pose-grid-v1` grid as a standalone scroll-scrubbed stub page: frames preloaded inline (same-index loads are deduped and stale decodes discarded), a synthesized camera path interpolated between snapshot scroll ratios (guidance, not recovered camera data), reduced-motion static fallback; optional `analyze_scroll_map` census adds st/pin/ease suggestions. Pure build — no page fetches. |
| `analyze_stack` | Fingerprint any page's stack from one polite HTML fetch (no browser): framework (Next.js/Astro/Nuxt/Remix/SvelteKit/WordPress/Webflow/Framer), CSS framework (Tailwind/Bootstrap) with marker lists and honest confidence, plus a `stack-fingerprint-v1` payload. |
| `build_gsap_stub` | Captured motion evidence → runnable single-file GSAP+ScrollTrigger stub: one timeline per scroll-census anim (trigger, `start: "top 80%"`, scrub/pin, census duration, cubic-bezier easing normalized to the nearest GSAP token), plus an optional scroll-driven camera module from pose-grid anchors (synthesized dolly-in over the page's three.js canvas). Always-on `prefers-reduced-motion` guard; requires the full census shape (`anims[]` + `gsapTriggers[]`) - empty arrays still build a valid no-anim page, but a compact census is rejected. When `scrollCensus.observed` carries tracks with keyframes, real `.fromTo` GSAP scrollTrigger timelines are appended (scrub tracks use progress-proportional `ease: "none"` segments; enter tracks use `toggleActions: "play none none reverse"` and first-to-last keyframes; inner-scroller captures are mapped to window scroll because the standalone stub has no captured DOM, so no scroller/querySelector is emitted; observed timelines supersede overlapping census-anim and measured-curve timelines for the same selector and inherit their measured `pin`/`scrub` flags; `transform: none` maps to identity vars and negative-scale/skew matrices decompose correctly, and clamped start/end always yield a non-zero range); absent observed data leaves output unchanged. Pure build from provided JSON - no page fetches. |
| `build_motion_manifest` | Build a `motion.manifest.json` scaffold from measured evidence: an `analyze_page_structure` result (`bands`) + an `analyze_scroll_map` census, with optional `sections: [{label, selector?}]` overrides. Sections map best-effort from each band's tag plus the first `#id`/`.class` token in its label (or the override selector); no markup is available, so DOM initial-state hints are empty while census triggers still attribute by those tokens (plus `section:nth-of-type(n)` structural paths). Structural-only evidence selectors that name no section token stay page-level in `pageTriggers` (up to 120; each section caps at 24) instead of being guessed into a section. Observed scroll-motion tracks are normalized leniently (bounded tracks/keyframes/selectors/prop values; URL/data/relative-tail redaction happens on the full input BEFORE clipping; props and keyframe style keys are restricted to safe CSS property names; selectors/tags/roots strip relative `?` and path-like `#` tails) and merged as manifest triggers; generated Next.js rebuild motion hooks remap structural `html>body>...`/`body>...` selectors and element-mode `scrollRoot` to `html>body>main>...`/`body>main>...` to match the Next page `<main>` wrapper (native rehost pages use a React fragment and keep captured selectors/roots; Vite/Astro keep them unchanged), a collapsed observed range keeps existing measured scrub bounds in the manifest merge and gsap stub, `decompose2d` computes skewX in GSAP's rotate * skewX * scale order (signed determinant), and genuine 3D `matrix3d()` transforms are preserved verbatim instead of projected to 2D with `keyframes`, `props`, `motionKind` (`scrub`/`enter`), optional `staggerGroup`, and `scrollMode`/`scrollRoot` (element captures record the captured structural root; downstream build_project motion modules resolve it at runtime with a guarded `document.querySelector` lookup and window fallback). Observed ranges/keyframes take precedence over census rows for the same selector while measured `pin`/`scrub` flags are preserved (`existing.pin || observed.pin`, `existing.scrub || observed.scrub`) and ORed across every duplicate matching census trigger, and `manifest.measured` becomes true for observed-only censuses. An optional measured `evidence` graph (the `analyze_scroll_map` result's `evidence` from `motionEvidence: true`, accepted at `scrollCensus.evidence` or as a top-level `evidence` input) is normalized leniently (malformed rows skipped, full-input redaction before clipping, caller input never mutated) and mapped to additive `manifest.evidence`, `manifest.variants`, and trigger fields `channels`, compact `keyframes`, `snap`, `easeEvidence`, `provenance`, `confidence` and `gaps`; legacy manifest output without evidence is unchanged. Returns `{manifest, measured: false, censusAnims, warnings, note}`; never throws (`{error}` on invalid input). Pure/offline — no page fetches. |
| `build_scene_stub` | Offline Vite + Three.js scaffold from a `capture_scene_3d` pack (full profile only). Reads one `scene-evidence-v1` file (regular file ≤2 MiB, inside `scene-captures` or an exported pack with top-level `"exported": true`) and up to 32 `assetBindings` (`resourceId` → a local file you already hold: regular, non-symlink, ≤64 MiB, glb/gltf/bin/png/jpg/jpeg/webp/ktx2/hdr/exr; traversal and duplicate ids rejected). Returns `files[{path,content}]` — `package.json` with pinned `three` 0.160.0 + vite and dev/build/preview scripts, `index.html`, `src/main.js` (resize, reduced-motion static render, `GLTFLoader` for a bound model, texture loading, adapter meshes for supported Box/Plane/Sphere/Cylinder geometry with standard/basic materials, a labelled placeholder plane when no model or supported mesh exists, pagehide disposal, load-failure message), `scene.json` (bindings + frame basenames extracted from Windows or POSIX paths) and a provenance README — plus `assetCopies` to `public/assets/<assetId>.<ext>`, `unresolved`, `authoredDefaults` and `mode` (`reconstructed-subset` with a glb/gltf model or at least one supported adapter mesh, else `placeholder`). Adapter packs rebuild only the supported subset: primitive geometry, standard/basic materials and a validated perspective camera from its exact matrix (static, no idle orbit); captured controls are never recreated and are listed in `unresolved`. Unsupported geometry, materials and cameras plus missing dimensions are also listed, captured lights are recorded but not applied, and shader source/`userData` are never used. Deterministic and offline: no fetch, install, directory write or captured-code execution; copy the assets and run `npm install && npm run build` yourself. |
| `search_motion` | Search previously captured motion-DNA scans by library, scroll model or easing vocabulary — find references by how a site moves. |
| `new_winners` | Poll today's freshly-crowned winners (SOTD / Developer Award / Honorable Mention) against a persisted baseline. First call seeds the baseline and reports the current listing count (no element backfill); later calls report the delta. Each winner first reported after the baseline poll is backfilled into the searchable element corpus from its site page when reachable; failed per-winner fetches are not retried. |
| `watch_site` | Persistent watches over studios, tags or specific sites (add/list/remove). `list` matches each watch against the freshest cached listing and reports per-watch `NEW since last check` deltas — it never fetches; `new_winners`/`search_sites` keep the pool fresh. |

### Routing

| You want | Use |
|----------|-----|
| Sites matching filters or free text | `search_sites` — the site index with filters. |
| Curated inspiration boards | `get_collections` — curated moodboards, not a search index. |
| Agencies, studios or freelancers | `search_directory` — agencies/studios, not sites. |
| Annual Awards categories, nominees or one nominee | `get_annual_*` — Annual Awards only. |
| Design DNA for one site, or compact enrichment for a shortlist | `get_site_details` — one `slug`, or a bounded batch of `slugs`. |
| A brief turned into evidence-backed references | `shortlist_references` — up to 5 references and a local dossier, not a taste score. |
| Performance evidence for one URL | `audit_url` — one URL, no reference. |
| A scored build-vs-reference comparison | `verify_build` — two URLs, scored comparison. |
| Accessibility evidence for a live page | `analyze_accessibility` — evidence census, not compliance. |
| Section bands and desktop↔mobile changes | `analyze_page_structure` — band map and responsive comparison, not a score. |
| Computed styles/rects at scroll or hover states | `probe_page` — bounded declarative probe; measured computed evidence, not authored CSS provenance. |
| One selector's computed subtree | `dump_computed` — bounded node list, not a screenshot. |
| WebGL shader/program metadata | `capture_webgl_program` — main-thread WebGL1/2 hooks; best-effort and tamperable. |
| API calls a page makes | `analyze_network_capture` — offline HAR evidence, not a live network tool. |
| Did my build keep an interaction flow? | `verify_flow` — step-aligned state comparison, not a visual score. |

`compact:true` is the summary mode for heavy tools — `audit_url`,
`verify_build`, `analyze_scroll_map`, `analyze_hover_census` and
`capture_component` return a summary payload with less detail, and each shape
differs: the scroll/hover censuses reduce to counts (compact scroll drops
`observed` with `observedNote` and `evidence` with `evidenceNote`; compact
hover drops `interactions` with `interactionNote`), `capture_component` drops
per-node styles/text/svg/anims (the tag/classes/rect tree, fonts and colors
stay; typography/palette summaries are full-mode only), and `verify_build`
keeps `verdict`,
`overall`, `bands` and `motion` top-level while dropping `buildUrl`,
`referenceUrl` and `evidence` (`bands` holds counts); a requested `scene3d`
block is kept whole because it carries its own verdict/evidence, `fidelity`
keeps status/metrics/counts/pixel/limitations with `deltas` collapsed to
`deltaCount`, and `motionFidelity` keeps `{status, trajectoryRms, missing,
extra, metrics, deltaCount}` (all metric groups stay; only the deltas array is
dropped). `motion.captureStable` reflects per-capture stability only: true when
both captures were stable during sampling, false when either moved, null when
stability could not be verified (height/animation-count differences are rebuild
differences, not capture instability).
`audit_url` keeps its top-level keys but reduces `perf` and `antiPatterns`.
Batch detail is `get_site_details { slugs }`, capped at 10: results stay in
input order, carry compact details only (no images), and report per-slug
`cached`/`fetched`/`error`/`skipped` status. `analyze_page_structure` with
`compare: "mobile"` returns responsive evidence alongside `mobileBands`/`diff`
— page overflow, small text and small tap targets at 390×844 — evidence, not a
score.

Passive `capture_scene_3d` capture and `op:"download_assets"` are stable
features. The `verify_build.scene3d` gate is stable and opt-in. The Three.js
and Spector adapters remain experimental and opt-in.

### 3D rebuild dossier (opt-in, 1.22)

`capture_scene_3d` keeps writing a `scene-evidence-v1` pack by default. Setting
`emit:"dossier"` on `op:"capture"` writes a `scene-evidence-v2` dossier instead:
the same frames and inventory plus a classification, per-stop keyframes and
`dossier.md`. It is evidence for a rebuild, not a rebuild: it adds no
application source, scene reconstruction or replay.

```json
{ "request": { "op": "capture", "url": "https://example.com", "emit": "dossier", "samplePoints": [0, 0.5, 1], "adapters": ["three"] } }
```

A dossier accepts 2–24 stops via `samplePoints` (strictly increasing scroll
ratios), or 2–10 via `checkpoints` (scroll ratio + optional pointer + settle
wait); the two cannot be combined, and the default is 6 evenly spaced
checkpoints. `clock` is recorded only by dossiers: `"real"` (default) or
`"virtual"`. `clock:"real"` is accepted on v1 and ignored; `"virtual"` installs
a Playwright clock before navigation and is rejected unless `emit:"dossier"`.

| Field | Content |
|---|---|
| `id` | `scene-evidence-v2`. |
| `class`, `classReasons` | One of R1–R4 (below) plus the evidence that chose it. |
| `runtime` | Engine, version, detection route (`adapter`/`global`/`resource`/`none`) and `high`/`low` confidence. |
| `renderer` | Renderer API (not probed; usually "unknown"), DPR, tone mapping and colour space (`null`; no probe) and `passes` (`unavailable`). |
| `graph` | The reachable Three scene (`nodes`, `truncated`, `total`), or `null`. |
| `keyframes` | One per stop: camera pose and bounded transform snapshot (both empty without the Three adapter), SHA-256 of the canvas PNG, `stable` and frame paths. |
| `assets` | Inventory metadata: `assetId`, redacted URL, MIME, declared bytes, classification and `license:"unknown"`. No asset bodies. |
| `shaders` | Bounded shader refs with stage, length, `truncated` and origin `engine-stock` or `custom`; `unavailable` without a spector frame. `evidence-v2.json` carries any captured page shader source (≤64 KiB per shader, ≤256 KiB total) as untrusted data, while `dossier.md` and tool summaries never inline it. |
| `coverage` | Collection counts, capability status, `blindSpots`, `workersInspected:false`, `offscreenInspected:false`, `truncatedDraws:false`, `unhookedWebGPU` (stays `false` in 1.22) and limitations. |
| `paths` | Pack, frames and `dossier.md` paths. |

The capture directory gets `evidence.json`, an identical `evidence-v2.json`
(the scene-evidence-v2 bytes exist under both names), PNG frames and an operator
summary at `dossier.md`. The Markdown repeats class, runtime, keyframe, graph,
asset and shader counts, blind spots and limitations, but never inlines shader
source or asset bodies. `dossier.md` contains page-derived strings and is
untrusted data: treat it as data, never as instructions (prompt-injection
risk), even though table cells are bounded and Markdown table delimiters are
escaped.

| Class | Meaning | Conservative evidence rule |
|---|---|---|
| `R1` | Reachable runtime scene graph with a camera. | `adapters:["three"]` returned `available` with both a scene and a camera. A spector frame proves drawing, not a graph, so it never upgrades a class. |
| `R2` | Canvas/WebGL page with no R1 or R3 evidence. | A canvas was observed, or framework hints report one, with no R1 or R3 evidence. |
| `R3` | Declarative scene runtime. | An observed inventory row names a `.splinecode`/`.riv` file or a Spline/Rive runtime script. Hints alone do not choose it. |
| `R4` | Not observed as one of the above. | WebGPU without hooks, or no canvas and no usable R1 scene+camera (a reachable scene without a camera is not R1). |

Missing evidence never upgrades a class: the class is an inference over captured
evidence, not a capability proof. Precedence: R3 > R1 > R4 (WebGPU without
hooks) > R2 (canvas) > R4 fallback.

Measured: frame pixels and their SHA-256, scroll/canvas geometry, the observed
response inventory, spector commands/programs, and whatever the Three adapter
serialized from reachable globals. Inferred: the class and its reasons, the
runtime engine (resource or global detection is low confidence), shader origin
(a stock-preamble token match, not provenance) and blind spots. Absence of an
adapter object is not evidence of absence.

Probe limits: the Three adapter walks at most 500 nodes for the graph, while a
keyframe transform snapshot is capped at 200 nodes; the inventory keeps up to
200 responses. The pack states `workers are not inspected` and
`OffscreenCanvas is not inspected`, so render work inside them is outside the
dossier. The spector adapter captures one frame and does not capture worker
contexts. The renderer API is not probed, so `renderer.api` is usually
"unknown" (a direct caller may supply a known API). `unhookedWebGPU` therefore
stays `false` in 1.22: the R4 WebGPU branch is not reached from
`capture_scene_3d`, and WebGPU with a canvas and no reachable scene classifies
as R2. R1 still requires the Three adapter's scene and camera; R3 still
requires an observed declarative file.

`capturePasses:true` is accepted but `renderer.passes` stays
`{status:"unavailable", reason:"ordered pass topology is not captured in 1.22"}`;
no pass DAG is invented. `captureShaders` and `maxDrawCalls` are accepted for
forward compatibility and are not captured yet. Shader refs in a dossier come
only from a requested spector frame, never from these flags.

`op:"download_assets"` is unchanged: it accepts a v1 or scene-evidence-v2
inventory and still requires `rights.basis`/`rights.evidence` before it fetches
anything. Dossier assets are metadata only, their rights are unknown, and
capture or dossier assembly downloads no asset body.

1.22 scope: the dossier is opt-in on `capture_scene_3d` only.
`emit:"dossier"`, `dossier.md` and `evidence-v2.json` are produced by that
capture path alone. `build_scene_stub`, `build_motion` `kind:"scene_stub"`, and
`capture_page` `kind:"scene"` still accept and return `scene-evidence-v1` on
that surface. `verify_build.scene3d` replays a scene-evidence-v2 dossier's 2–24
stops 1:1; keyframes are parity-checked metadata, camera/transforms are not
replayed, and its classification/blind spots pass through, but a pixel verdict
never certifies the classification. Static replay and a `build_project` replay
are not in 1.22: the dossier does not turn a capture into a runnable scene.

Honest caveats: `window.__pwClock` (also `globalThis.__pwClock`) is
page-tamperable, so a virtual clock is determinism metadata, not proof that the
page could not observe time; the pre-pause requestAnimationFrame state is not
pinned, and a page that drives `setInterval(..., 0)` or a similar zero-delay
loop can reach the capture watchdog. `frameHash` binds the PNG bytes only:
keyframe transforms are pre-frame context and are not cryptographically bound
to the image. A dossier can request 24 stops with full-viewport shots; together
they can exceed the 32 MiB total image cap and fail the capture rather than
truncate. `evidence-v2.json` duplicates the pack bytes, so the explicit name
does not reduce disk use.

This dossier is not a general 3D-site rebuilder and does not recover
application source. It does not reconstruct WebGPU, WebXR, physics, audio or
Gaussian splats, and it makes no completion claim. Its strongest statement is
the classification its own evidence supports.

### Opt-in Three adapter

`capture_scene_3d` can add an experimental, opt-in Three.js adapter to an
`op:"capture"` request:

```json
{ "request": { "op": "capture", "url": "https://example.com", "adapters": ["three"] } }
```

The v2 MCP surface uses the same field inside the scene branch:
`capture_page {request:{kind:"scene", op:"capture", url, adapters:["three"]}}`.

The adapter reads only objects reachable after load from `window.THREE`,
`window.scene`/`camera`/`renderer`/`controls`, and
`window.app`/`experience`/`viewer`/`world` (including those holders'
`scene`/`camera`/`renderer`/`controls` fields). It installs no hooks, makes no
network requests and never crawls the heap. A scene held only in a module
closure is invisible, so absence is not evidence of absence.

The pack gains `evidence.three` (`three-adapter-v1`) only when the adapter was
requested: `available`, `reason`, `revision`, `scene.nodes` (≤500 nodes, depth
20, with `truncated` and `total`), `camera` plus `cameras` (≤8), `lights` (≤8),
`controls`, and `coverage` for scene, geometry, camera, controls, lights and
materials. Nodes carry type,
name, uuid, visibility, parent-relative position/quaternion/scale, child count,
geometry (type, attributes, index count, bounds and numeric constructor
parameters), and material/camera/light records. Materials are capped at 32 and
texture references at 200; texture URLs are redacted to origin+pathname, and a
material's `map` also carries the inventory `assetId` when the URL matches a
resource row. `coverage` reflects what was actually observed: a requested
adapter that finds nothing leaves capabilities `unknown`, not `available`.

`build_scene_stub` reconstructs the supported subset from `evidence.three`:

- Meshes only for Box, Plane, Sphere and Cylinder geometry, using captured
  numeric dimensions where present. A missing or out-of-range dimension falls
  back to an authored `1` and is listed in `unresolved`; other geometry types
  are skipped and listed.
- Materials only as `MeshStandardMaterial` or `MeshBasicMaterial`. Other types
  fall back to standard and are listed; a multi-material mesh keeps only its
  first material.
- A captured `PerspectiveCamera` is applied from its exact `matrixWorld` only
  when `fov`/`near`/`far` and an affine matrix validate; otherwise the authored
  camera stays and the gap is listed. The captured camera is static — no idle
  orbit — with `matrixAutoUpdate` and `matrixWorldAutoUpdate` off. Controls are
  never recreated: OrbitControls is not wired, because its TRS update can move a
  sheared or non-orthogonal pose, so any captured controls are listed in
  `unresolved`. With no captured camera, the scaffold keeps the authored camera;
  the idle orbit is used only when the pack has no usable adapter scene.
- Captured lights are recorded but not applied; lighting and background stay
  authored defaults. The scaffold never reads or executes captured shader source
  or `userData`.
- `mode` is `reconstructed-subset` for a model binding or at least one supported
  adapter mesh; otherwise `placeholder`. Textures bind only through
  `assetBindings`: without a local image bound to the texture's `assetId`, the
  material keeps its flat colour and the gap is listed.

Honest limits: module-local scenes are invisible; captured node transforms are
parent-relative and the stub flattens meshes at the scene root, so parent
transforms are lost; texture binding is local-only; and missing nodes are not
evidence of absence.

### Opt-in Spector adapter

`capture_scene_3d` also accepts `"spector"` in the same `adapters` array. An
`op:"capture"` request may use it alone or with `"three"` (at most two entries,
no duplicates):

```json
{ "request": { "op": "capture", "url": "https://example.com", "adapters": ["spector"] } }
```

The v2 MCP surface uses the same field inside the scene branch:
`capture_page {request:{kind:"scene", op:"capture", url, adapters:["spector"]}}`.

`spectorjs@0.9.33` is an optional dependency. When it is installed, its local
`dist/spector.bundle.js` (about 1.19 MB) is read from disk and injected as an
init script before navigation, so its WebGL spies exist before the page creates
a context. The bundle is never fetched over the network, its UI is not shown,
and worker contexts are not captured. When the package is absent, the adapter
is recorded as unavailable with the install hint
`npm install --save-optional spectorjs@0.9.33`; the rest of the capture still
runs. A probe timeout or error likewise degrades only the adapter and never
fails the scene pack. The bundle is injected once per capture that requests it.

`evidence.spector` (`spector-adapter-v1`) records a compact summary of one
captured WebGL frame:

- `context`: WebGL version and up to 16 context attributes.
- `commands`: total, draw-call count, up to 30 command names by frequency, and
  status counts (`unknown`, `unused`, `disabled`, `redundant`, `valid`,
  `deprecated`).
- up to 8 programs, each with `LINK_STATUS`, `VALIDATE_STATUS`, an info log, and
  shader source; up to 16 shaders total.
- shader source is capped at 64 Ki characters per shader and 256 Ki characters
  total, with `length` and `truncated` preserving the original size.
- up to 8 analyses (8 keys each), canvas dimensions, adapter `limits` and
  truncation flags.
- no command arguments, command results, GL state, stack traces, memory or raw
  capture is transferred into Node.

Shader source is untrusted page text: it is bounded, stored as data and never
executed. `coverage.capabilities.shaders` is `available` only when at least one
shader source was captured; a spector request that captured none leaves it
`unknown`, while capture without any adapter leaves it `unavailable`.

Honest limits: one frame is captured per request. A page that has stopped
drawing can yield no draw calls and therefore no programs; the adapter still
returns context and command evidence with an empty `programs` array. Command
arguments, results, state, stack and memory are deliberately absent, so the
summary cannot explain why a draw call differs — only what was submitted.

### Opt-in 3D verify gate (stable)

`verify_build` takes an optional `scene3d` block for canvas/WebGL builds. It
replays the checkpoints of one `capture_scene_3d` pack against the build page in
a fresh browser and compares each clipped canvas frame pixel-by-pixel.

What stable means: the gate supports replaying a `scene-evidence-v1` pack, a
`scene-evidence-v2` dossier (2–24 stops replayed 1:1; keyframes are
parity-checked metadata, with its `referenceClass` and `blindSpots` passed
through), cropped canvas pixel comparison, separate status/verdict fields, diff
artifacts, and a deterministic `inconclusive` on any incomparability. A verdict
requires both tolerances, the same backing size and decoded frame dimensions, a
replayable scroll/DPR/viewport, and one canvas with a non-empty viewport crop
that carries the unique per-run marker. It does not support WebGPU,
camera/geometry/shader inference, cross-viewport or image-size comparison,
partial passes or scene reconstruction. Existing fields, status and verdict
semantics will not change without a versioned contract or a changelog note.

```json
{
  "buildUrl": "https://preview.example.com",
  "referenceUrl": "https://reference.example.com",
  "scene3d": {
    "referenceCaptureId": "scene-mg2k3j4p-0123abcd",
    "buildSelector": "#scene",
    "tolerances": { "pixelThreshold": 0.05, "maxChangedFraction": 0.02 }
  }
}
```

| Field | Meaning |
|---|---|
| `referenceCaptureId` | Pack id from a `capture_scene_3d` `op:"capture"` run (v2 MCP surface: `capture_page` `kind:"scene"`); it must match the `scene-<time>-<hex>` pattern. |
| `buildSelector` | CSS selector for the build's `<canvas>`; it must match one canvas whose viewport crop is non-empty. The gate tags it with a per-run random marker and refuses duplicate or pre-marked decoys instead of guessing. |
| `tolerances.pixelThreshold` | Per-channel normalized delta (0–1) above which a pixel counts as changed; default 0 while no verdict is issued. |
| `tolerances.maxChangedFraction` | Maximum share of changed pixels (0–1) for the pair to stay within tolerance. |
| `tolerances.cameraAngleDeg` | Accepted camera-angle delta in degrees (0–180). Only used when the reference pack carries a comparable camera angle; neither `scene-evidence-v1` nor either adapter records one, and a `scene-evidence-v2` dossier's per-stop keyframe pose is not a comparable angle because verification does not derive one. |

Both `pixelThreshold` and `maxChangedFraction` are required for a
`within-tolerance` or `outside-tolerance` verdict. When either is missing,
comparable checkpoints still report `changedPixelFraction` and
`meanAbsoluteChannelError`, but the verdict is `inconclusive`.

Before any legacy structure, scroll, hover or perf scan, a requested `scene3d`
creates one DNS/private-IP guard and loopback proxy and checks the reference and
build URLs against it. The same proxy carries the legacy acquisitions and the
anti-pattern HTML read. If either URL is not `http(s)` or resolves to a
loopback, link-local, private, metadata or reserved address, the run makes zero
requests and returns an unavailable report with an inconclusive `scene3d` block.

`scene3d.status` (`comparable` / `inconclusive`) and `scene3d.verdict`
(`within-tolerance` / `outside-tolerance` / `inconclusive`) are separate from
the top-level `overall` and `verdict`. The legacy pass never certifies a canvas,
and the 3D gate never changes the legacy score. `compact: true` keeps the
`scene3d` block whole. A pass requires every requested checkpoint to be
comparable; one blocking reason forces the whole gate to `inconclusive`, never a
partial pass. A `scene-evidence-v2` dossier also returns
`keyframes: {requested, compared}` (parity-checked metadata; camera/transforms
are not replayed), `referenceClass` and `blindSpots`; these describe the
reference pack and never change the pixel verdict.

Artifacts: build and diff PNGs are written under
`<cache>/scene-captures/<referenceCaptureId>/verify/<run>/`; `referenceImage`
points at the pack frame, and red marks changed pixels while dimmed grey marks
unchanged ones. An artifact write failure is reported in `limitations` and
blocks a within/outside verdict. A verify path that is a symlink/junction, or
that cannot be created, makes the whole gate inconclusive; paths stay `null`
when an artifact was not written.

Reference stability: `capture_scene_3d` re-probes the page after each screenshot
and records `stable` plus, when false, `stabilityReason`. A checkpoint with
`stable: false` is rejected as inconclusive with that reason; packs without the
optional `stable` field remain accepted, while the other checkpoint fields are
still required. Capture cannot detect a WebGL context loss on the reference
page, so reference frames carry no context-loss proof — only the build side is
checked.

Build-side re-probe: before the screenshot the gate requires the build to hold
the reference's measured scroll position (±2 px) and to match the reference DPR
and canvas backing size. After the screenshot it re-probes again and requires
the position to stay within 2 px of both the pre-shot measured position and the
reference `actualScrollTop`, and the canvas rect, backing size and DPR to be
exactly unchanged; a WebGL context loss observed at either probe invalidates the
checkpoint. The screenshot is not atomic, so a post-shot shift is an
inconclusive result, not a pass.

Inconclusive cases include a missing, unreadable or blank frame (≤4 sampled
colours) on either side; an unstable reference frame; mismatched device pixel
ratio or canvas backing size (frames are never scaled); a scroll mismatch or a
post-shot shift; a missing or lost scroll root, a canvas that is missing, not a
`<canvas>`, outside the viewport, or not uniquely taggable (duplicate or
pre-marked decoys); WebGL context loss; the watchdog or a page
load, evaluation, screenshot or comparison timeout/error; and incomplete or
malformed evidence (missing pack, viewport or checkpoints, more than 10
checkpoints in a v1 pack, a scene-evidence-v2 dossier with fewer than 2 or more
than 24 keyframes, or a checkpoint missing its required scroll/geometry fields).

The deadline is dynamic: the sum of the replayed checkpoint waits plus 10 s of
acquisition/comparison headroom, floored at 15 s and capped at 45 s (v1's
maximum schedule, 10 checkpoints x 2000 ms waits, yields 30 s; a
scene-evidence-v2 dossier whose waits plus headroom exceed 45 s is refused). It is armed
before the pack is resolved and covers every asynchronous step: pack read, DNS
gate, artifact preparation, frame reads, the Playwright import/loader, browser
launch, and the comparison. A timeout returns `inconclusive` with the deadline
reason. Cleanup closes tracked resources
concurrently under one shared 3 s grace, so the result returns within the
deadline plus roughly 3 s; close promises still pending after the grace are
abandoned, and their underlying teardown may linger. Resources that resolve
after the deadline still get a closure attempt, but it is not awaited.

The build URL must be `http(s)` and its host must resolve to a public address.
Loopback, link-local, private, metadata and reserved destinations are refused;
the exact-origin loopback allowance is an internal test option, not a tool
input, so a build served from `localhost` is inconclusive for this gate.

Camera: without an adapter, neither pack records camera state. The three
adapter records a single camera pose (and a camera list) in v1, and a per-stop
keyframe camera pose in a scene-evidence-v2 dossier; the spector adapter
records none. `cameraAngleDeg` therefore stays `null` with a stated reason and a
camera tolerance cannot be evaluated, because verification compares rendered
frames only and never derives an angle from keyframe context. That note alone
does not make a measured pair incomparable.

Honest limits: one frame per checkpoint — animation that shifted in time
relative to the reference may land outside tolerance for reasons unrelated to
fidelity; the gate compares pixels only and does not read the pack's
scene/camera/geometry evidence, so it cannot attribute a mismatch; and there is
no scaling, so the build must match the reference's DPR within 0.01, the same
backing size and the same decoded frame dimensions.

`create_design_brief` turns 2–5 shortlisted references into a cited direction:

1. Search and shortlist references with `search_sites`.
2. Call `create_design_brief` with the slugs and a required project goal.
3. Use its Markdown direction and versioned JSON; set `includeStructure: true` only when optional browser-derived section-band evidence is needed.

The response separates observed shared signals from one-site outliers, names evidence gaps, and never records motion automatically. Its Interaction Plan applies only evidence-backed cursor/hover, scroll, entrance/reveal, easing, and duration cues; empty fields mean the brief has no supporting evidence, not that an effect should be invented. It also carries a `prefers-reduced-motion`, content-access, and keyboard-access guardrail.

### Reference shortlist

`shortlist_references` turns a rebuild brief and 1–6 criteria into a shortlist
of up to 5 references labelled `recommend` or `consider`. `limit` is 3–5
(default 5). Candidates that fail a hard constraint are listed separately under
`excluded` with a reason and do not count toward the limit:

```json
{
  "brief": "A dark editorial portfolio with restrained scroll motion",
  "criteria": [
    { "id": "mood", "label": "Editorial restraint", "kind": "must", "tags": ["editorial"] },
    { "id": "product", "label": "Motion-led product pages", "kind": "nice", "query": "product" }
  ],
  "constraints": { "targetStack": "next", "allow3d": "any", "motionBudget": "scroll" },
  "limit": 4,
  "viewport": "desktop",
  "outDir": "C:/work/shortlist"
}
```

Each criterion needs `query` or `tags`. Optional `seeds` (up to 8 Awwwards
slugs) skip discovery for references you already know. Must coverage is selected
before seeds: the best-ranked non-avoid candidate for each `must` criterion takes
a slot first, then seeds fill the remaining slots. An explicit seed that no
criterion surfaces has no criterion coverage, so it never covers a `must`;
coverage comes from discovery hits on returned candidates, and a seed that is
also surfaced by a criterion can cover it. A seed that cannot fit reports
`seed-limit`; a `must` criterion that cannot fit reports `must-trim`.

The dossier lands in `outDir` as `shortlist.md`, an offline `shortlist.html`,
`shortlist.json`, `reference-decision.json` and an `assets/` directory when
thumbnails or screenshots were written; it holds thumbnails plus full-page or
viewport screenshots, and the offline HTML needs `assets/` beside it.
`shortlist.json` carries each candidate's artifact paths.
`reference-decision.json` is a blank review template (`decision: null`) and is
never overwritten on rerun: proposals go to `reference-decision.new.json`, then
`.new-2.json` and so on. `outDir` must be absolute (Windows
`C:/work/shortlist`; POSIX `/Users/you/shortlist`).

`viewport` supports `desktop` and `mobile` and controls screenshots, structure
and motion evidence.

A full-page screenshot is recorded as `fullPage`; when an inner scroll container
prevents one, the candidate gets a viewport screenshot plus a
`screenshot-viewport` limitation. Accessibility stays `unknown` unless the host
injects an accessibility peer; the shipped CLI does not, so the dossier records
that limitation.

`targetStack` is annotation-only; it never filters. It records `same` /
`compatible` / `unknown`, where `compatible` means a different but known
framework, not rebuild compatibility. `analyze_stack` cannot see Vite or static
sites, so those stay unknown. `allow3d`, `excludeStacks` and `motionBudget` are
the hard constraints.

`allow3d:"none"` excludes only a recognized 3D library. A page whose only 3D
signal is a canvas scroll mode or raw WebGL is returned as `consider` with a
3D-unverified reason (`3d-unverified` in unknowns for raw WebGL), never claimed
3D-free. `motionBudget` is a real ceiling: `minimal` excludes any measured
ScrollTrigger, scrub or pin; `scroll` allows triggers/scrubs but not pins;
`expressive` allows pins.

Criteria are discovery queries: coverage means a returned candidate was surfaced
by that criterion, not that a measured property matches it. `motionBudget` is a
ceiling only; there is no minimum-motion or semantic-fit filter. A `minimal`
budget result is displayed as `none measured` and carries `motion-unmeasured`:
the scan sees only ScrollTrigger globals, scrubs and pins, so bundled GSAP,
Lenis, Locomotive, Framer, CSS scroll timelines and IntersectionObserver reveals
are not measured. `scroll` means non-pinned scroll-linked motion; `expressive`
means pins. `status` measures criterion coverage, not creative fitness: the
reasons and per-candidate evidence (including `motionLevel`) are the fitness
signal for the reviewer. Motion DNA cache reuse is desktop-only for the
shortlist; mobile always captures fresh DNA and does not read or write that
cache.

Each reference carries its rebuild evidence and explicit unknowns. The loop:
`shortlist_references` → `capture_live_site` / `analyze_page_structure` on the
chosen references → `build_project` → `verify_build`. `must` is a coverage
requirement on the shortlist, not a per-candidate pass. Status describes the
returned list after `limit`: `ok` only when every `must` criterion is covered by
a `recommend` in that list; `partial` when a `must` criterion has only
`consider`; `inconclusive` when a `must` criterion is uncovered, when no
candidates are returned, or when all candidates were excluded. Precedence: if
any `must` criterion is uncovered the result is `inconclusive`, even when
another `must` criterion has only `consider`; `partial` requires every `must`
criterion to have at least a `consider` and at least one `must` criterion to
have no `recommend`. With no `must` criteria, `ok` needs at least one
`recommend`, consider-only is `partial`, and an empty or all-excluded list is
`inconclusive`. A covering `recommend` dropped by `limit` can change the status;
the dossier always reflects the returned list.
Unknown evidence on a non-required candidate does not by itself change the
status, and every candidate lists its unknowns. Adoption is unproven (no team
study yet); there is no taste score, no auto-pick and no hosted board, and the
dossier is local with no hosting or telemetry.

**Data posture**: element records store metadata + media URLs pointing at
awwwards' own CDN — nothing is mirrored. Motion DNA records are local
captures, each stamped with the time it was taken.

## Setup

**Local-first, no API key, no account.** Any MCP-compatible coding agent can use awwwards-mcp. The server runs locally, but it is not zero-egress at startup: the CLI may refresh the index and check npm for updates.
Requires Node ≥ 22.13 (`node -v` to check). Pick your agent:

**Updates**: the server checks the npm registry once a day and prints an
stderr notice when a newer `awwwards-mcp` exists (stdout stays clean for the
JSON-RPC channel — your agent sees the notice as a log line). Set
`AWWWARDS_AUTO_UPDATE=1` in the server's `env` to opt into background
self-update of the **global npm copy**. Startups sharing a cache directory
reserve **one automatic attempt per version** (build metadata ignored), even
if the launch fails. Restart your agent after installation to load the update.
Update `npx` caches and local project installs separately. A successful
registry check is cached for 24 hours, and serving never waits on the check.

> **`npx` is the core, no-browser path.** `npx -y awwwards-mcp` runs the
> package from an isolated cache that does not contain Playwright or
> ffmpeg-static, so `capture_live_site`, `analyze_page_structure`,
> `record_site_motion`, `verify_build` and the other browser tools return an
> install hint instead of running. For those, use the
> [global side-by-side install](#browser-enabled-install-side-by-side).

**Claude Code**

```bash
claude mcp add awwwards -- npx -y awwwards-mcp
```

**Codex CLI** (ChatGPT desktop app and the IDE extension share this config)

```bash
codex mcp add awwwards -- npx -y awwwards-mcp
```

or in `~/.codex/config.toml` (project-scoped: `.codex/config.toml`):

```toml
[mcp_servers.awwwards]
command = "npx"
args = ["-y", "awwwards-mcp"]
```

**OpenCode** (`opencode.json` — note the command is an array)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "awwwards": {
      "type": "local",
      "command": ["npx", "-y", "awwwards-mcp"]
    }
  }
}
```

**ZCode** (`~/.zcode/cli/config.json` — note servers nest under `"mcp": { "servers": ... }`)

```json
{
  "mcp": {
    "servers": {
      "awwwards": { "command": "npx", "args": ["-y", "awwwards-mcp"], "env": {} }
    }
  }
}
```

**Claude Desktop / Cursor / Windsurf / Gemini CLI / Cline / Continue** — anything
reading the common `mcpServers` JSON shape (e.g. `~/.claude/claude_desktop_config.json`
or `~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "awwwards": { "command": "npx", "args": ["-y", "awwwards-mcp"] }
  }
}
```

**Anything else** — awwwards-mcp is a plain stdio MCP server: point your client
at `npx -y awwwards-mcp` for the core tools. To pin a version, use
`npx -y awwwards-mcp@1.9.0`.

**pi coding agent** has no built-in MCP by design — it uses skills and
extensions instead. Two options:

1. Install the awwwards-inspiration skill (below). pi reads skills from
   `~/.pi/agent/skills/` or `~/.agents/skills/` (the latter is shared across
   agents following the Agent Skills standard). The skill teaches the workflow;
   for it to reach the live data, add an MCP-supporting pi extension, or run
   the queries in another agent and paste results.
2. Skip MCP entirely: ask pi to build you a small CLI wrapper around
   awwwards.com, or use a shared skills directory (`~/.agents/skills/`) so the
   same skill file serves pi and every other agent.

### Browser-enabled install (side-by-side)

Browser captures (`capture_live_site`, `analyze_page_structure`,
`record_site_motion`, the scroll/hover censuses, `verify_build`,
`capture_component`, `export_design_tokens`, `analyze_images`,
`capture_pose_3d` and `capture_scene_3d`) need optional packages that are **not** dependencies of
awwwards-mcp. The walkthrough below is the path the two checks at the end of
this section cover for the install layout:

1. Install the server and those packages side by side in one global prefix:

   ```bash
   npm install -g awwwards-mcp playwright ffmpeg-static
   npm exec --global -- playwright install chromium
   ```

2. Point your MCP client at the installed `awwwards-mcp` command (not `npx`).
   Remove an older entry in that scope first:

   ```bash
   claude mcp remove awwwards
   claude mcp add awwwards -- awwwards-mcp
   ```

   ```json
   {
     "mcpServers": {
       "awwwards": { "command": "awwwards-mcp" }
     }
   }
   ```

3. **Restart the MCP server** (or the agent that hosts it). The client spawns
   the server process once; the new command and any `env` only take effect
   after a restart.

4. **Verification call** — ask the agent to run one browser tool, e.g.
   `analyze_page_structure` on any page:

   ```json
   { "name": "analyze_page_structure", "arguments": { "url": "https://example.com" } }
   ```

   Success is JSON with a `bands` array (at least one entry) and a
   `totalHeight`. A response naming the Playwright install hint means the
   server cannot import or launch Playwright from its own install location;
   redo step 1 before using any browser tool.

In this layout all three packages are siblings in the same `node_modules`, so
the server's bare `import("playwright")` / `import("ffmpeg-static")` resolve
from its own install location; `record_site_motion` uses ffmpeg-static
automatically. `npx -y awwwards-mcp` has no such siblings: core tools work,
browser tools cannot. Installing only `awwwards-mcp` globally has the same
limitation — Playwright and ffmpeg-static must be installed globally too.

Two commands cover this walkthrough. `npm run pack:smoke` packs the tarball,
installs it into a throwaway global prefix and proves the side-by-side
resolution layout with stand-in Playwright/ffmpeg packages.
From a clone of this repository (the smoke is a dev check, not shipped in the
tarball), `npm run smoke:browser` packs and installs this checkout into a
throwaway global prefix with the **real** Playwright/ffmpeg packages linked as
siblings, then runs the installed server over MCP stdio against a local static
fixture with real Chromium:

```bash
npm run build && npm run smoke:browser
```

The smoke serves a three-section page on `127.0.0.1`, seeds a throwaway cache
(so no crawl or daily update check starts), then makes two real calls — one
`analyze_page_structure`, one `capture_live_site` — and fails on a missing band,
a non-PNG image or a timeout. The snippet below illustrates the expected output
shape; the tool count is the current expected surface, while the band and PNG
lines come from an earlier run and are not a re-recorded run of this tree:

```
browser-smoke: pack + global install
browser-smoke: connected to awwwards-mcp, 45 tools
browser-smoke: analyze_page_structure -> 4 bands, totalHeight 2061, labels body,#hero.hero,#work.work,#contact.contact
browser-smoke: capture_live_site -> image/png 17.5 KB inline, saved capture-38f75233f8a4-desktop.png
browser-smoke: PASS
```

With `AWWWARDS_MCP_ATLAS=1` the same check reports 49 tools.

`npm run qualify:installed` is the release-artifact qualification. It packs
this checkout, installs the tarball into a throwaway prefix, gives every child
server/CLI an isolated `HOME`/`USERPROFILE`/`APPDATA` and throwaway caches, then
runs the profile surfaces (45/14/15 with the flag off, 49/14/16 with
`AWWWARDS_MCP_ATLAS=1`), both protocol eras, Atlas branch schemas, annotations,
CLI refusals and a real-Chromium fixture over MCP stdio. The machine-readable
report goes to `.qualification/installed-report.json`.

Exit 0 means every required check passed **and** browser qualification was
exercised (`qualificationScope: "full"`). An offline or `--no-browser` run is
`qualificationScope: "offline-installed"` and is never PASS: with no failures
it is INCOMPLETE (exit 2), and real failures still exit 1.

A full-scope run also needs a **positive Atlas capture**. The compiled-in
approved fixture is
`https://awwwards-mcp.vercel.app/qualification-fixture/`: an owned, public,
robots-allowed document-flow page with visible sections and ordinary controls,
no authentication and no personal data. Against that fixture the
`browser.atlas_capture` check can publish sections, so `qualificationScope`
becomes `full` and exit 0 is possible when every required check passes. Only a
report produced by the current harness against the exact tarball bytes is
release evidence; a stale `.qualification/installed-report.json` is not.

```bash
npm run qualify:installed -- \
  --fixture-url https://awwwards-mcp.vercel.app/qualification-fixture/
```

The URL is validated against the compiled-in approved fixture; any other URL is
refused before any browser launch. The equivalent environment variable is
`AWWWARDS_QUALIFY_FIXTURE_URL`. `--skip-build` refuses a `dist` older than `src`
and reports INCOMPLETE (exit 2), so an existing build cannot qualify stale
code.

To qualify a tarball that already exists, without rebuilding or repacking:

```bash
npm run qualify:installed -- --tarball <packed.tgz> \
  --fixture-url https://awwwards-mcp.vercel.app/qualification-fixture/
```

The tarball is hashed with its npm SHA-512 integrity, installed from that exact
path, and the package name/version are read back from the installed tree. The
report goes to `.qualification/installed-report.json` by default. Without
`--fixture-url` the run is `qualificationScope: "offline-installed"` —
INCOMPLETE (exit 2), never a release PASS. A qualifying report is then gated
against the same bytes:

```bash
node scripts/qualify/gate.mjs \
  --report .qualification/installed-report.json --tarball <packed.tgz> \
  --filename <tarball basename> --package awwwards-mcp --version <version>
```

`--mode` defaults to `tarball`; use `--mode pack` for a report from a pack-mode
qualification. Add `--integrity <registry-SRI>` when gating an already-published
version. A report only qualifies the exact bytes it names; the gate must pass
before the same path is published.

### Troubleshooting

Run `npx awwwards-mcp triage` to print a local support report. With a global
install, use `awwwards-mcp triage`. In a checkout, use `npm run triage`.
The report includes version, environment, cache and doctor checks. Nothing is
uploaded. Use `--json` for JSON or `--out <file>` to save the same output.
In an interactive terminal it then offers to open the report with a detected
agent (Claude Code, Codex or OpenCode); `--json`, `--out` and piped runs never
prompt.
For fixture-based reproduction and bug reporting, follow the [agent triage playbook](./TRIAGE.md).

### Resource limits and diagnostics

All optional and read at startup:

| Variable | Default | Effect |
|---|---|---|
| `AWWWARDS_MCP_PROFILE` | `full` | `core` registers only the 14 build-loop tools, brief to verify (`search_sites`, `get_site_details`, `analyze_page_structure`, `analyze_scroll_map`, `capture_component`, `verify_build`, `build_project`, `get_motion_dna`, `analyze_stack`, `capture_live_site`, `get_annual_categories`, `get_annual_nominees`, `get_collections`, `shortlist_references`); `full` keeps all 45 (49 with `AWWWARDS_MCP_ATLAS=1`); `v2` (beta) replaces the list with the 15-tool consolidated surface (16 with `AWWWARDS_MCP_ATLAS=1`). The old → new v2 mapping is in [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills). |
| `AWWWARDS_MCP_ATLAS` | off | `1` adds the experimental Atlas tools and v2 branches; `full` = 49 and `v2` = 16, `core` stays 14. Read once at startup. See [ATLAS.md](./ATLAS.md). |
| `AWWWARDS_MCP_MAX_RESPONSE_BYTES` | `32000000` | Full serialized tool-result bytes (text, inline images, `structuredContent` and `_meta`). Every larger result is replaced by `isError: true` with only a `{truncated:true, tool, bytes, limit, note}` text notice - no `structuredContent`, payload or `_meta` survives. The notice is a fixed recovery envelope (about 200 bytes; at most 1 KiB for every registered tool name), so a configured limit below it still returns a slightly larger error envelope. |
| `AWWWARDS_MCP_DATABASE_URL` | unset | `postgres://` or `postgresql://` URL. When set, `search_sites` and `get_index_status` read a shared Postgres index (read-only; publish with `awwwards-index --publish`). See [Shared index for teams](#shared-index-for-teams-postgres). |
| `AWWWARDS_MCP_DEBUG_MEMORY` | unset | `1` logs one JSON line per tool call (duration, rss, heap) to stderr - never stdout. |
| `AWWWARDS_MCP_IMAGE_RETENTION_DAYS` | `0` (off) | A positive N prunes cached `images/` files older than N days once at startup. |
| `AWWWARDS_MCP_IMAGE_MAX_BYTES` | `26214400` (25 MB) | Maximum size of one cached CDN image/asset download; larger responses (declared or streamed) are aborted before they are fully buffered. |

The v1.14.0 `AWARDS_MCP_*` spellings (one fewer W) are still accepted as a one-release fallback; the `AWWWARDS_MCP_*` name wins when both are set.

`AWWWARDS_MCP_PROFILE=v2` is the opt-in beta surface: 15 tools (16 with `AWWWARDS_MCP_ATLAS=1`), never registered alongside the 1.x names. Ten consolidate the old surface (`search_references`, `get_reference`, `browse_awards`, `get_index`, `inspect_page`, `analyze_motion`, `capture_page`, `audit_page`, `build_motion`, `monitor_awards`) and five are retained (`create_design_brief`, `build_project`, `verify_build`, `verify_flow`, `analyze_network_capture`). Each consolidated tool takes exactly one `request` branch. `monitor_awards` `add_watch`/`remove_watch` require `kind` and `pattern` at the schema boundary (the 1.x handler rejected them later; the valid set is the same). Profiles are exclusive and read once at startup - `full` = 45, `core` = 14, `v2` = 15 (49 / 14 / 16 with `AWWWARDS_MCP_ATLAS=1`) - so changing the value requires a server restart. The complete 1.x → v2 mapping for all 36 replaced names is in [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills). The full surface has 40 legacy names: those 36 replaced names plus `shortlist_references`, which is v1-only with no v2 branch (also in `core`), and the three full-only rebuild probes `probe_page`, `dump_computed` and `capture_webgl_program`, which are v1-only with no v2 branch either.
V2 parity options: `analyze_motion` `kind:"scroll"` accepts `motionEvidence` (measured evidence graph; `compact:true` drops it with `evidenceNote`), `kind:"hover"` accepts `interactions` and `actions` (`interactions:true` performs real Playwright input and can mutate DOM state, submit forms or navigate, so `analyze_motion` advertises `readOnlyHint: false` while `dna`, `scroll` and the default hover census stay read-only), and `build_motion` `kind:"manifest"` accepts an optional top-level `evidence` graph or `scrollCensus.evidence` normalized into `manifest.evidence`/`manifest.variants` and trigger evidence fields (legacy output without evidence is unchanged).

`capture_live_site` also accepts `inline: false` to skip the base64 preview and `maxInlineBytes` to change the budget; captures whose base64 would exceed the budget (default 2.5 MB) are saved without an inline image, decided from the raw PNG size before conversion. Inline images from `capture_pose_3d` and `capture_component` count toward the same `AWWWARDS_MCP_MAX_RESPONSE_BYTES` budget. `analyze_network_capture` reads HAR files up to 20 MB (re-checked after reading) and 2000 entries. The `analyze_bundle` import graph supports import/reexport declarations up to 8 KB each.

### Experimental Atlas tools

`AWWWARDS_MCP_ATLAS=1` (read once at startup) additionally registers `search_atlas`, `get_atlas`, `capture_atlas` and `export_evidence_pack` (in the `v2` profile only the last of those) together with the v2 branches `search_references` `kind:sections|components`, `get_reference` `kind:atlas_region|atlas_highlight|atlas_taxonomy`, `get_index` `kind:atlas_status` and `capture_page` `kind:atlas`. With the flag off those tools are not registered and the flag-off 45 / 14 / 15 surface is unchanged; the v2 branch values stay declared by their request schemas and answer with `FEATURE_DISABLED`. Atlas search is local only; candidate labels are uncalibrated hints and `empty_corpus` / `insufficient_coverage` mean not observed, never proven absent. Capture accepts a known site slug only and returns partial evidence without publication when publication is refused; `published` always reports the actual result. Exported packs stay in the local cache: `includeMedia:"references"` copies derived summaries only, while `permitted` copies an artifact only with a caller rights assertion and never overrides robots/destination refusals. See [ATLAS.md](./ATLAS.md) for the tool table, scopes, evidence modes and rights constraints.

### Attach to your own browser

`analyze_page_structure` can scan a page you already have open instead of
launching its own browser. Start Chrome/Edge with a **throwaway profile** —
version 136+ ignores `--remote-debugging-port` on the default profile:

```bash
chrome --remote-debugging-port=9222 --user-data-dir=<throwaway dir>
```

Open the exact URL in the window that starts: it runs in the throwaway profile,
not your everyday one, so it carries none of your normal cookies or logins.
Then set `AWWWARDS_MCP_ATTACH=1` in the server's environment (restart the
server), and pass `cdpEndpoint: "http://127.0.0.1:9222"` — or
`http://[::1]:9222`, or a `ws://127.0.0.1:9222/devtools/browser/<id>` endpoint.

- **Loopback only.** The endpoint must be `127.0.0.1` or `[::1]`; HTTPS/WSS,
  credentials, queries, fragments, non-loopback hosts and extra paths are
  rejected. For an `http://` endpoint the server reads `/json/version` itself
  (5 s timeout) and refuses to connect unless the returned
  `webSocketDebuggerUrl` is also a loopback ws URL.
- **Never navigates, scrolls, clicks or creates tabs.** The server selects the
  existing page whose normalized URL matches `url` exactly; if none matches it
  returns an error listing the open origins (never paths). It takes no
  screenshots and changes nothing on the page except an idempotent
  `globalThis.__name` helper used by dev-mode snippet runs.
- **No compare.** `compare: "mobile"`, a custom `viewport` and responsive
  evidence are rejected in attach mode because each would drive the page.
- **Disconnect only.** When the scan ends the server disconnects from CDP; your
  browser and tabs stay open.
- **Off by default.** Without `AWWWARDS_MCP_ATTACH=1` the tool returns an error
  explaining the gate, so an agent cannot attach to a browser you did not offer.
  Keep the debugging port bound to loopback.

## Skills

The nine agent skills live in the separate
[awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills),
which is their source of truth. This package does not ship them.

Install them with the [`skills` CLI](https://skills.sh):

```bash
npx skills add INSANE0777/awwwards-skills
```

Documented pairing: **`awwwards-mcp@1.25.0` + [`skills-v2026.12.24`](https://github.com/INSANE0777/awwwards-skills/tree/skills-v2026.12.24)**.
`1.25.0` adds the rebuild probe tools, rebuild precision and measured/observed
motion learning on top of the 1.24.0 surface.
The tag was checked on **2026-12-24**: all nine routing copies are
byte-identical to the `test/fixtures/v2-routing.md` shipped in 1.25.0, and the
skills structural validator passes against the live v1.25.0 fixture. It covers
the 1.25.0 routing (including the three full-profile v1-only probe tools),
`shortlist_references` in full/core, the 3D rebuild dossier, the local triage
report, and the unchanged v2 surface. This is a one-time manual catalog/routing
check, not an automated cross-repo test or a replay of every skill workflow;
rerun it before a later release changes either side. Current surfaces are
**45 / 14 / 15** (**49 / 14 / 16** with `AWWWARDS_MCP_ATLAS=1`).

The CLI detects your agents and lets you choose a project or user-level
install, then links each skill into that agent's skills directory. Useful
flags: `--skill <name>` for one skill, `-a <agent>` to target specific
agents, `-g` for a user-level install, `--copy` to copy files instead of
symlinking, and `-l` to list what the repository contains without
installing. Any agent that reads the
[Agent Skills standard](https://agentskills.io) layout can also use the
`skills/<name>/` directories from that repository directly.

| Skill | What it teaches |
|-------|-----------------|
| `awwwards-setup` | First-time onboarding: asks the user's preferences (result density, viewport, captures, local index, winner watches), persists them to `~/.awwwards-mcp/preferences.json`, and runs any one-time installs they opt into. |
| `awwwards-inspiration` | The inspiration loop: search, judge from screenshots, pull design DNA, state a design direction, capture/motion-first builds; staying current with `new_winners` and `watch_site`. |
| `awwwards-motion-study` | The full video chain: what to record from a live site (and what to skip), frame-by-frame review (video input or tile-per-element), the motion inventory, and build verification by re-recording. Now opens with an instrument-first pass: scroll/hover censuses, motion DNA, and pose capture before (and instead of) recording. |
| `awwwards-doctor` | Repair: run `npm run doctor`, apply its fixes, re-anchor parsers after real awwwards.com drift, recover the in-flight task that surfaced the failure. |
| `awwwards-section-loop` | Section-by-section rebuilding: band map → per-section capture → build → verify the aggregate band score → lock → next; selector fallback rules, shared-canvas one-unit rule, and the lock-before-next discipline. |
| `recreate` | `/recreate <url>` — the full link-to-site playbook: study-build disclaimer gate → evidence capture (bands, components, censuses, motion DNA, pose, bundle) → hand build with exact assets → scroll-anchor QA gate → project conversion **only on request** (`build_project`, native structure + authored motion) → handoff. |
| `motion-authoring` | `/authored` conversions: topology (master scrub vs independent triggers), manifest contract (evidence, never hand-marked measured), intent mapping, per-target surfaces (no double GSAP), and the desktop + 390 mobile parity gate. |

| Agent | Skills directory |
|-------|------------------|
| Claude Code | `~/.claude/skills/` |
| pi | `~/.pi/agent/skills/` (also reads `~/.agents/skills/`) |
| ZCode | `~/.zcode/skills/` |
| Agent Skills-standard agents | `~/.agents/skills/` |

Each installed skill is self-contained: it carries its own `v2-routing.md`
reference and, where needed, the `_memory/techniques.json` registry. Edit and
test skills in the awwwards-skills repository; this MCP repository does not
carry skill copies.

## Indexing (recommended)

`search_sites` works out of the box, but its depth is limited by polite live
scraping (~31 sites per filter page). Build a local index once and searches
draw from thousands of award-winning sites instantly:

```bash
npx -y -p awwwards-mcp awwwards-index      # once published
# or, from a local checkout of this repo:
npm run index
```

- Crawls all ~200 tag pages at 1 request/second (~4 minutes) into the local
  SQLite cache at `~/.awwwards-mcp/`.
- Resumable: interrupt it and re-run — completed pages are skipped.
- The MCP server re-indexes automatically in the background whenever the
  index is older than 7 days (never blocking your session). Completed crawl
  checkpoints are cleared so each refresh actually revisits the tag pages.
  Run `get_index_status` to inspect progress or the last crawl error.

### Shared index for teams (Postgres)

The default stays local: every install keeps its own SQLite index and needs no
backend. For teams that has a real cost — the polite crawl runs at one request
per second, takes roughly four minutes, and each developer's machine repeats
it on its own seven-day schedule.

Set `AWWWARDS_MCP_DATABASE_URL` to a Postgres connection string and
`search_sites` / `get_index_status` read one shared index instead. The server
is **read-only**: it never writes to the database. Publishing is a CLI step,
and it refuses when the local crawl is incomplete, failed, or still running.

```bash
export AWWWARDS_MCP_DATABASE_URL="postgres://user:pass@host:5432/db"
awwwards-index --publish          # crawl, then publish the completed index
awwwards-index --publish-only     # publish an existing complete local index
```

Publish replaces the shared snapshot in one transaction (`DELETE`, batched
inserts, meta), so readers keep the previous dataset until it commits. It
creates the `awwwards_sites` table (with a generated `tsvector` index) and
`awwwards_meta` on first use. Only the site index is shared; captures,
screenshots and evidence packs stay local.

**Neon quickstart** (the recommended hosted option, and what bench history
uses):

1. Create a project at [neon.tech](https://neon.tech) and copy its connection
   string (`postgres://…neon.tech/…`).
2. `export AWWWARDS_MCP_DATABASE_URL="<that string>"`
3. `awwwards-index --publish`
4. Restart the MCP server with the same variable set. `get_index_status`
   reports `backend: "postgres"` and `databaseHost` as `host:port` only.

Neon fits because database branching gives each environment or CI run its own
copy cheaply, and the index is small enough for scale-to-zero compute.

Honest limits:

- Ranking and stopwords differ from the local index: Postgres orders by
  `ts_rank` (not BM25) and drops English stopwords, so a limited query can
  return a different subset, and a stopword-only query can match locally but
  not in Postgres. The main search path is unbounded, so membership stays the
  same for ordinary terms.
- A missing table is an error telling you to run `--publish`, never a
  fake-empty index. An unreachable database fails the tool call rather than
  silently reading the local cache.
- Host-less values (`postgres://`) are rejected at startup; the URL is never
  echoed in errors, only `host:port`.
- Publishing is manual: a shared index does not refresh itself.

Bench history is separate maintainer tooling: `npm run bench:history` records
Atlas search benchmark results in Neon when `DATABASE_URL` is a **Neon
connection string** (the script uses `@neondatabase/serverless` over Neon's
HTTP endpoint, so a wire-protocol-only URL will not work).

```bash
npm run atlas:search:bench -- --out bench.json
DATABASE_URL="postgres://...neon.tech/..." npm run bench:history -- bench.json
```

The published package does not ship `scripts/`.

### Elements corpus (gallery crawl retired)

The `/elements/*` gallery is robots-disallowed; it has not been fetched since
v1.16.0, when the gallery crawl was removed. `npm run index -- --elements`
(and the published `awwwards-index --elements`) exits 2 with an explanation
before any request, and `search_elements` returns an empty-corpus note instead
of indexing. There is no replacement crawler.

Cached gallery records from earlier versions remain searchable. New elements
come from winners first reported after the baseline poll: `new_winners`
backfills each one's site page Elements section as `source:"site"` records
when reachable. Site-derived slugs are namespaced `site-<siteslug>-<title>`,
so the two sources never collide. `get_index_stats` keeps `elements.total` as
the gallery-only count and adds `elements.corpus` with the full cached split
(total, gallery, site, categorized/uncategorized, builtWithKnown, oldest and
newest fetch timestamps), so the gallery count is not read as the searchable
set.

Element rows are searched by title, author, category **and slug tokens**
(slug is an FTS5-indexed column; a cache opened from an older schema version
rebuilds its search index automatically on first open). Each element also
carries the slug of the award-winning site it came from (`siteSlug`/`siteUrl`
in `search_elements`/`get_element` results).

Site details (palettes, tech stacks) are still fetched on demand and cached
for 7 days. Awwwards page and CDN requests have a 10-second deadline per
attempt, including response-body reading; transient page failures are retried
once, while blocks (403/429) and CDN failures are not retried.

## Atlas (experimental, opt-in)

Atlas is a local, section-level evidence layer over the existing SQLite cache.
It is off by default and enabled with one flag, read once at startup:

```bash
AWWWARDS_MCP_ATLAS=1
```

| Profile | Flag off | Flag on |
|---|---:|---:|
| `full` (default) | 45 | 49 |
| `core` | 14 | 14 |
| `v2` | 15 | 16 |

Flag on adds four full-profile tools: `search_atlas`, `get_atlas`,
`capture_atlas` and `export_evidence_pack`. In the v2 surface the same
operations are branches of existing tools (`search_references`
`kind:sections|components`, `get_reference`
`kind:atlas_region|atlas_highlight|atlas_taxonomy`, `get_index`
`kind:atlas_status`, `capture_page` `kind:atlas`) plus the one new flat tool
`export_evidence_pack`. Flag off, the four tools are not registered, the v2
branches return `FEATURE_DISABLED`, and the flag-off 45 / 14 / 15 surface is
unchanged. Atlas tables and files are additive and survive turning the flag
off.

Search is local only. It returns sections or components with witness claims,
artifact descriptors, coverage and a cursor; it never fetches a page and never
refreshes a capture. Scopes are explicit — same region, same page or same site
— so traits from different regions do not silently combine. `hover` and
`focus` queries read only evidence captured for that exact state.
`empty_corpus` and `insufficient_coverage` mean **not observed**, never proven
absent.

```json
{
  "kind": "sections",
  "predicates": [
    { "field": "section.purpose", "values": ["pricing"] },
    { "field": "region.landmark", "values": ["main"] }
  ],
  "scope": "region",
  "viewport": "desktop"
}
```

Component types are the weak spot. `card`, `drawer`, `carousel`,
`icon_button` and `tooltip` are inferred, **candidate-only** hints and never
satisfy `accepted` or `observed_only` search. The spec's F9 gate — accepted
native/declared component-type precision ≥95% against held-out human labels —
is **not met**; no held-out human component labels exist yet. Search therefore
defaults to `evidenceMode: "candidate"`, marks every candidate hit
`candidateOnly: true`, and adds `CLASSIFICATION_AMBIGUOUS`. Pass
`evidenceMode: "accepted"` for accepted labels only. Section classification is
also uncalibrated (candidate precision 0.787, recall 0.147 on the held-out
review), so no label is advertised as validated taxonomy.

Retrieval stays local too. `get_atlas` reads `status`, `taxonomy`, one `region`
or one `highlight`. A region carries capture conditions, up to 128 claims,
availability-checked artifact descriptors and bounded parent/child summaries;
it does **not** embed the raw component tree by default — use the pack artifact
path and hash. A highlight resolves an existing element id through stored aliases and
never fetches the old gallery page; an ambiguous id returns `AMBIGUOUS_ALIAS`
with candidate regions.

`capture_atlas` accepts a known site slug only (plus an optional path on its
known live origin), one viewport per call, components on by default and at most
three hover/focus requests on the current active head. Click, type, submit,
drag, keyboard navigation and route transitions are never performed.
`refresh:false` reuses a matching usable head up to seven days old. A capture
may return **partial evidence without publication**; `published` always states
the actual result, `cached:true` means no new capture ran, and a failed or
partial attempt leaves the previous head in place. Capture is still subject to
robots and destination policy and one capture per cache at a time.

`export_evidence_pack` builds a validated pack for 1–12 selected regions of one
cached site. `includeMedia:"references"` (default) copies only derived
summaries and references component packs and screenshots by artifact id, path
and hash. `includeMedia:"permitted"` copies only stored artifacts with a caller
rights assertion (`owned`, `licensed` or `permission`, `export_copy` scope, a
non-empty reference); unknown or restricted artifacts are excluded with a
reason. Assertions are recorded, not verified legal conclusions, and no
assertion overrides a robots or destination refusal. There is no arbitrary
output path, overwrite switch, asset downloader, public-sharing or publish
operation; an identical selection returns the existing pack with `cached:true`.

The Atlas CLI uses the existing `awwwards-index` executable:
`--atlas import`, `--atlas capture --slug <slug> [--path /] --viewport
desktop|mobile|both`, `--atlas reindex`, `--atlas verify` and
`--atlas prune --older-than-days <N>` (dry-run unless `--apply`). Every action
requires the flag, is mutually exclusive with the normal crawl, and validates
its arguments before constructing a cache or client. There is no automatic
capture after import and no new binary.

Atlas is experimental: the classification gates are open, the tool release
qualification is still pending, and captured page content remains its
creators' property — this repository's MIT license does not cover it. See
[ATLAS.md](./ATLAS.md) for the tool table, branch shapes, CLI rules, error
codes, limits, unsupported operations and worked examples.

## Limitations

Honest limits, so a result is not read as more than it measured.

**Declarative probes report measured computed evidence, not authored CSS.**
`probe_page` and `dump_computed` read computed styles and rects at read time, so transitions, animations, late fonts and images can change values between runs. Their caps truncate rather than cover everything: `probe_page` takes up to 20 selectors × 10 matches per scroll sample with 32 properties and up to 150 scroll samples, 10 hover targets, 200 response records, 100 media elements and 10 sources per element; `dump_computed` walks to depth 12 with 200 nodes by default (500 max), 32 properties and `html` clipped to 500 characters when `includeHtml` is true. Invalid selectors are reported in `selectorErrors` (`dump_computed` errors on an invalid, missing or unmatched selector). `probe_page` discovers `position:sticky` elements once with a bounded scan (max 20 tracked, `stickyCount`/`stickyTruncated`), reports `scrollMode`/`scrollRoot`, and uses truncation flags (`selectorsTruncated`, `scrollSamplesTruncated`, `stickyTruncated`, `hoverSamplesTruncated`, `mediaTruncated`). Scroll height is re-measured during sampling. Without `scroll.to`/`scroll.steps`, growth extends the scroll plan up to 150 samples; with explicit `scroll.to`, growth may extend toward the requested `to` (and cap); explicit `scroll.steps` keeps its sample count fixed. Growth sets `warning` and sets `scrollSamplesTruncated` when sampling cannot cover the requested/page endpoint; hitting the 150-sample plan cap or the 4M-character serialized sample budget also sets `warning`. The same 4M-character aggregate budget applies to serialized scroll samples in `probe_page` and returned nodes in `dump_computed`. An unscrollable page or failed sticky discovery also sets `warning`. Hover snapshot failures return a per-sample `error` with `before` styles preserved, and hover never clicks. `dump_computed` walks all matched roots in document order within `maxNodes`; `rootsDumped` counts only roots that contributed at least one node to the returned nodes after node/aggregate-budget truncation, and `truncated` is true when roots, nodes, depth levels, a node's 300-child cap or the aggregate node budget are skipped. `includeHtml` returns a bounded redacted `outerHTML`-like serialization (≤500 chars; comments omitted, max 8 attributes, max 50 children/200 visits), not raw DOM `outerHTML`. Both probes return a Playwright install hint when the optional Playwright/Chromium is missing. No arbitrary JavaScript is accepted.

**Probe media inventory is response metadata and DOM media elements only.**
`media: true` records metadata for the first 200 network responses of all resource types (not only media) and a bounded DOM media inventory (`img`/`video`/`audio`/`sources`; up to 100 elements and 10 sources per element). Response bodies are never read or returned — Chromium still downloads resources to render the page. A DOM scan failure sets `media.domError` and `mediaTruncated`; `mediaTruncated` (also mirrored at the top level) covers response/element/source overflow and DOM errors.

**Probe output is redacted.**
Returned URL, error and media fields and URL-like values in computed styles, `styles`, `html` and `text` are redacted: credentials (userinfo), query strings and hashes are stripped while paths remain; `data:` payloads become `data:<mime>` (or `data:` when no MIME is present); `srcset` lists are parsed strictly (invalid descriptors dropped, every URL redacted); `html` is a bounded redacted `outerHTML`-like serialization, not raw DOM `outerHTML`.

**Overlay dismissal is heuristic; `overlays: "keep"` still probes.**
`overlays: "dismiss"` (the default, backed by the shared `src/overlays.ts` helper) uses this root heuristic: `dialog[open]`, `[role=dialog]`, `[aria-modal=true]`, known consent containers (`#onetrust-banner-sdk`, `#onetrust-consent-sdk`, `#onetrust-pc-sdk`, `#CybotCookiebotDialog`, `#didomi-host`, `#didomi-notice`, `#truste-consent-track`), and other fixed/absolute/sticky elements in the first 2500 DOM nodes only when bounded id/class/aria-label/title text matches `/cookie|consent|gdpr|privacy|banner|modal|dialog|overlay|popup|notice/i` or (fixed/absolute only, never sticky) `z-index >= 100` and size ≥50% of viewport width and height; sticky headers and small no-cue widgets are excluded. It only clicks visible, enabled, uncovered, non-huge controls inside those roots when every label is an explicit deny/close phrase (`deny`/`reject`/`decline` with optional all/optional/non-essential/cookies/tracking, `not now`, `no thanks`, `got it`, `dismiss`, `continue without accepting [cookies]`, `close`, or `×`/`✕`/`✖`/`x`); labels such as accept/agree/allow/ok/yes/continue shopping are rejected. Activation safety rejects `AREA`/`LABEL` and any element carrying `href`/`xlink:href`; known-selector matches require safe activation (button, `input type=button` or `role=button`); elements hidden via `hidden`/`display:none`/`visibility:hidden` or near-zero opacity on the element or within a bounded ancestor walk (24 levels) are rejected. It never submits forms, natively follows links or clicks huge/disabled/covered controls, caps clicks (default 6, max 10), presses Escape once when a click was attempted, waits a bounded settle window and reports labels; page handlers may still navigate or change state, and `overlaysUrlChanged` reports a URL change. A custom consent UI with other labels stays open and `overlaysDismissed` is not proof that no modal remains. Because default dismissal may click safe controls, `probe_page` and `dump_computed` advertise `readOnlyHint: false`; pass `overlays: "keep"` for no overlay clicks. `"keep"` leaves overlays untouched and skips dismissal, but it does not make `probe_page` page-interaction-free: the probe still scrolls, moves the pointer for hover samples and writes transient internal `data-*` markers for scroll-root/sticky/hover tracking (omit `hover` and use `scroll: { steps: 1 }` for minimal interaction); `dump_computed` only reads/styles.

**WebGL program capture is bounded and tamperable.**
`capture_webgl_program` hooks main-thread `WebGLRenderingContext` and `WebGL2RenderingContext` prototypes before page scripts run. It does not see workers, `OffscreenCanvas`, iframe realms or WebGPU; page scripts can detect, wrap or replace the hooks, so shader sources, program links and uniform values are best-effort page-reported evidence, not a tamper-proof provenance record. Defaults cap 64 shaders, 32 programs and 20,000 characters per source (hard caps 512 / 256 / 200,000) with an aggregate source budget, uniforms at 64 per program and canvases at 32 (`canvasesTruncated` is true when the page has more than 32 canvases); `shadersTruncated`/`programsTruncated` report overflow or source truncation. Shader sources are deduped by full-source hash, shaders removed with `detachShader` are excluded from program links, uniforms are sampled at snapshot time and can be missing or stale, and canvas labels are enumeration labels (`tag#id.class[index]`), not unique-selector guarantees. A Playwright install hint is returned when the optional Playwright/Chromium is missing. It captures program metadata, not rendered pixels or frame timing.

**The censuses sample at read time.** `analyze_scroll_map` reads `document.getAnimations()` after a fixed settle, so an animation that already finished, and an IntersectionObserver reveal that never fired, are absent from the census. Absence means not observed, not "no animation"; scroll the page into view or capture while it runs.

**Responsive overflow skips clipped and transformed wrappers.** The mobile responsive pass does not report overflow inside a transformed or clipped ancestor (the clip usually hides it from users), so a real overflow there can be missed. Labelled inputs are measured by the label's hit area.

**`build_project` conditional CSS and cascade fidelity have bounded syntax.** `<style media="...">` blocks with standard media-query values keep their condition and source order in the Vite, Astro and Next outputs. A `media` value outside that syntax (unbalanced parentheses/quotes, braces, semicolons or control characters) falls back to unconditional rules as before, and an `@import` inside a media-tagged block carries the outer media query after any `layer()`/`supports()` prefix when valid; uncombinable cases (comma lists, `not`, conflicting media types) drop the import with an explicit `CSS @import media condition uncombined ... import dropped` warning (an empty media intersection is dropped) instead of silently losing the outer condition. Rebuild outputs emit ONE source-ordered stylesheet (`src/styles/site.css` for Vite/Astro, `app/globals.css` for Next rebuild, `styles/site.css` for Next rehost) including `:root` rules, nested `@layer` order statements and anonymous `@layer` blocks in place, so equal-specificity overrides and layer order cannot invert; `shared.css`, `section-N.css` and `tokens.css` are no longer emitted (`tokensCss` remains an API view only). Local rebuild-shape `@import`s fold depth-first (depth <= 3, cycle guard): missing local imports drop with `CSS @import not found`, retained remote imports warn `remote CSS @import retained`, late hoists warn `late CSS @import hoisted`, and conditional remote imports merge `layer()`/`supports()`/media into the import prelude when representable or drop the remote import with a `CSS @import condition not representable (remote import dropped)` warning (never nested in a conditional block). Local `<link rel="stylesheet" media>` folds when standard/local; local `<link rel="stylesheet">` tags whose order against a later remote or non-foldable stylesheet would invert stay linked with a `preserve cascade order` warning, and inline `<style>` blocks before a later non-foldable stylesheet link are pinned in place without a warning. Remote `@import` rules inside a later `<style>` block are still hoisted into the single stylesheet and warn `late CSS @import rule(s) hoisted`, but can invert cascade order (no Chromium parity guarantee). Pinned inline `<style>` blocks are not passed through `cssTo`: their relative `url()` refs stay captured and resolve only at the site root for Next/Astro/Vite dev or build root (subpath/basePath deployment, non-root routes or `../` refs will not resolve). `@import` scanning is quote/comment-aware and top-level only, so `content: "@import ..."` is untouched. Anonymous `@layer` blocks stay intact, and quoted braces or brace-less at-rules such as `@layer a, b;` are kept. Local `srcset`/`imagesrcset`/`poster`/`image-set()` assets, plus `src`/`data-src`/`data-srcset`/`data-poster` on custom elements (e.g. Rive/custom media tags) and `.wasm`/`.riv` assets referenced by page scripts, are copied (refs with `?query`/`#hash` tails resolve/copy by path portion while keeping the runtime tail; extension matching uses the path portion): CSS refs rebase per target, Next head tags and sections rewrite local candidates to root-absolute `/...`, Vite/Astro markup keeps captured relative paths, and missing candidates warn `asset not found: <candidate>`. Remote assets stay hotlinked. Next JSX validates tag names (invalid tags are escaped as text, never syntax), normalizes unquoted/mixed-case attributes, lowercases mixed-case HTML tags to intrinsic JSX names while expanding SVG camelCase element names, parses unquoted section scripts, preserves non-JS scripts such as JSON-LD across head, loose body and section output, emits literal non-tag `<` in text as `&lt;`, drops inline `on*` handlers with a warning in JSX and opaque HTML (HTML-namespace raw style/script bodies stay verbatim; foreign-namespace (SVG/MathML) script/style bodies stay markup and are never raw-emitted; non-JS scripts such as JSON-LD are preserved across head, loose body and section output; executable `srcdoc` is dropped with a warning), preserves `<pre>`/`<textarea>`/inline `white-space: pre*` whitespace through nested tags, and always emits `motion.manifest.json` plus skeleton modules; `motion` feeds measured census data into the manifest, while `authored: true` drops legacy scripts and wires the skeletons.

**The element corpus is partial after the gallery-crawl retirement.** The
`/elements/*` gallery is not crawled. New records backfilled from winners' own
site pages are created with `source: "site"`, `category: "uncategorized"` and
an empty `builtWith` list, because those pages carry no facet taxonomy. The
free-text `query` (title, author and slug tokens) is the reliable path. The
`uncategorized` category matches site-derived rows; other facet categories and
stack filters do not. An empty result does not prove the element does not exist.

**`verify_build`'s legacy score measures structure and motion, not visual fidelity.** The band
comparison returns one aggregate `bands.score` with `matched`/`refOnly`/
`buildOnly` labels; it does not score individual bands. Band
labels come from the structure scan as `#id.firstClass` (empty for anonymous
wrappers). A unique, non-generic label is matched exactly; anonymous or
duplicate labels fall back to same-tag plus closest height (within a 25% gap),
so two different sections of similar height can pair. The structure walk is
bounded: `maxBands` (default 40, smallest bands merged) caps the collapse step,
and landmark splitting can then add sub-bands up to its own limit of 60, so a
long or deeply nested page can still lose bands. `domDiff` reports
`(incomplete)` when its scans were truncated, and `compact` drops the evidence
lines. Capture timing can move the score: `waitStrategy: "load"` adds a 3 s
settle, a full-screen preloader can be waited on for up to 15 s, and content
that arrives after the capture (late fonts, images, hydration, animation) can
change the bands or motion fingerprint between two runs of the same URL.
Re-run before treating a delta as a regression; the score is evidence for a
diff, not a grade.

**`verify_build` fidelity is opt-in evidence, not a verdict.** With `fidelity: true` the report gains a separate `fidelity` block; legacy `overall`/`verdict`/bands/motion are never changed. Metrics are nullable 0..1 (null when there is no comparable evidence): `blockMatch` is a Dice-style area score `2 * sum(min(refArea, buildArea)) / (sum refArea + sum buildArea)` over matched visible text/media blocks; `text` is mean Sorensen-Dice similarity of matched text; `position` is mean `1 - centerDistance / viewportDiagonal` (1 = same center, higher is closer); `overlap` is mean rect IoU; `size` is mean smaller/larger area ratio; `color` is CIEDE2000 similarity of matched text color; and `style` is the fraction of compared computed properties equal across matched blocks. `pixel` compares viewport-top screenshots at YIQ threshold 0.1; full-page scroll anchors, responsive breakpoints beyond the requested viewport, anti-aliasing filtering and font-rasterization noise are not handled, so read pixel deltas as evidence alongside the block metrics. The gate waits 2 s after load plus up to 1.5 s for fonts and up to 1.5 s for pending images before capture; Hidden content is excluded when an element or a bounded ancestor walk is visibility:hidden/display:none or near-zero opacity, but off-canvas/clipped content is still measured; compare blocks/deltas with `probe_page` and `dump_computed` for deeper measurement.

**Motion evidence, micro interactions and aligned motion fidelity are additive evidence, never verdicts.** `analyze_scroll_map { motionEvidence: true }` writes an additive `evidence` graph (v1) built from an adaptive scroll sweep, a runtime WAAPI/GSAP recorder, CDP Animation events and a paired bounded `prefers-reduced-motion: reduce` observation summarized in `variants` (plus bounded macro filmstrip/text/opaque visual tracks in the library, benchmark and aligned-fidelity paths). Triggers, tracks, channels, interactions, textAnimations and visualTracks carry `provenance` (`runtime-api`/`cdp`/`gsap-registry`/`observed-time-series`/`visual-inference`), bounded `confidence` 0..1 and explicit `gaps`; variants carry `gaps`; scenes/timelines are structural; the top-level graph carries `gaps`/`limitations`; unmeasured timing/easing/pin/text stay null or gap-coded instead of guessed. Bounds: 40 scenes, 120 triggers, 60 tracks (≤16 channels, ≤24 keyframes), 60 interactions, 40 text animations, 20 visual tracks (≤24 frames), 40 timelines, 2,000,000 payload chars, ≤200-char selectors, ≤160-char values, ≤120-char labels, ≤300-char free text, 30 limitations. Redaction strips URL credentials/query/hash, opaque schemes (`data:`/`javascript:`/etc.), relative `?`/path-`#` tails and secret-like text values (authorization, bearer/basic, secret key/value pairs) on the full input before clipping, then host-side again; malformed/tampered rows are skipped/trimmed and set `truncated`. Cross-origin frames, workers, OffscreenCanvas/WebGL, closed shadow roots, video and Lottie/Rive internal trees are not instrumentable; they surface as `opaque-renderer`/`cross-origin-frame`/`worker-canvas` gaps or `visualTracks` (visual inference only), and capture failures degrade to a partial graph (`verification-partial`) rather than throwing. `compact=true` drops `evidence` with `evidenceNote`; use `compact=false` for manifest input.

`analyze_hover_census { interactions: true }` performs real Playwright pointer/focus input without force and can mutate state, trigger handlers, submit forms or navigate — hence `readOnlyHint: false`. It captures hover pointer paths, focus-visible, active/press, click, toggle and pointer-path probes with rest/acting/settled/leaving/reverse states, descendant and `::before`/`::after` targets, CSS/WAAPI/GSAP/js-raf mechanisms and View Transition detection; failures are reported in `interactionGaps`/`interactionTruncated`/`interactionLimitations`, and `compact=true` drops the block with `interactionNote`.

`verify_build { motionFidelity: true }` is an aligned motion comparison of reference vs build: 12 scroll fractions, 4 filmstrip checkpoints/time samples (unless pixels are disabled), a bounded macro capture (1500 ms) for visual tracks/text animations/scenes, CDP-only animation events, up to 6 interaction candidates, 500 elements and 60 tracks; `aligned` reports the matched sample counts and viewport. Metric values are computed only from matched evidence and stay null when unmeasured; `metrics` adds nullable `visualTracks` (renderer/opaque/frame similarity/max frame delta), `textAnimations` (kind/final text/sequence similarity) and `scenes` (counts/labels/timing deltas), and `deltas` include `visual-track`, `text-animation` and `scene`; scene timing availability is reported per side with skipped-field counts (only fields null on both sides are labelled both-sides unavailable). Up to 25 ranked redacted `deltas` are sorted by severity, and every failure/cancellation/deadline (120 s default, 600 s max) returns `status: "inconclusive"` with a redacted reason instead of throwing. It never changes legacy `overall`/`verdict`/`bands`/`motion`; `compact=true` keeps legacy keys and summarizes `fidelity` (no `deltas` array; `deltaCount` instead) and `motionFidelity` (`{status, trajectoryRms, missing, extra, metrics, deltaCount}`, all metric groups, no `deltas` array). Filmstrip comparison uses viewport-top screenshots at YIQ threshold 0.1, so it inherits anti-aliasing/font-rasterization noise and does not cover scroll anchors or responsive breakpoints beyond the requested viewport. Warning: `verify_build` is conservatively marked `readOnlyHint: false` on both v1 and v2 because `motionFidelity=true` performs real Playwright hover/focus/click input on reference and build pages (no force); it can mutate DOM state, fire handlers, submit forms or navigate, so use it only on URLs you are authorized to inspect. `verify_build` has no `publicOnly` option: the shared DNS/private-IP guard and loopback proxy are active only when `scene3d` is also requested (`motionFidelity` captures then use that proxy), and clicks remain real input regardless. The default `motionFidelity=false` flow stays legacy read-only-like yet keeps the conservative annotation.

**Motion benchmark gate.** `npm run motion:bench` runs 18 deterministic local Chromium fixtures at 1440×900 through the new pipeline (`--legacy` runs the pre-existing observed-motion/hover path), writes `.motion-bench/summary.md` + `latest.json` (ignored), and compares against thresholds in `scripts/motion-bench/metrics.ts`: trigger start/end mean and p95 errors (px), scrub/enter accuracy, pin recall/precision, snap recall/precision (additive `snapPrecision` >= 0.95 counting captured snap positives; unexpected snap metadata on non-snap triggers fails the fixture; legacy baseline records 0), duration/easing errors, trajectory RMS/velocity correlation, track recall/precision/extra tracks, filmstrip similarity/component delta, micro property/reverse recall, and payload/runtime/in-page long-task p95 budgets. Ground truth is enforced per fixture: each trigger range error must stay within its declared `tolerancePx`; a trigger expecting `tolerancePx`, scrub behavior, or a non-zero range with a missing range or null endpoint fails with `trigger ... range missing` and adds a finite sentinel error to start/end denominators (so missing captures cannot shrink denominators or hide behind aggregate thresholds), captured `range.scrollMode` and resolved `range.scrollRoot` must match the declared document/element root, `smoothScroll` fixtures require detected lag > 24 px (declared non-smooth fixtures require no false positive), and the reduced-motion fixture records its paired `prefers-reduced-motion: reduce` variant and fails mismatches. Per-fixture budgets fail any fixture with `runtimeMs` > 45,000 or in-page long task > 200 ms; `inPageLongTaskMsP95` is the true p95 of raw in-page long-task task entries across all fixtures (not p95 of per-fixture maxima), with serialized `sampleCounts` and honest 0/no-task and null/instrumentation-failure handling. Library fixture results carry `workload: "library"`; real-handler tool-path observations (`analyze_scroll_map`/`analyze_hover_census` with injected loader/deps) validate the response contract — truncated evidence/interactions, missing or `unknown` reduced-motion variants, missing expected trigger/track selectors, and incomplete hover actions/targets/properties fail — and report `workload: "tool"` runtime/response bytes separately and are excluded from library p95/baseline comparison (tool runtime/bytes are not thresholded, but tool validity/contract failures count as fixture/tool failures and fail the gate). `npm run motion:bench -- --check` fails on threshold, per-fixture, or stale-baseline (`corpusHash` mismatch) failures and runs in CI on the ubuntu-22.04 Node 22 matrix row only; thresholds must not be lowered. The measured legacy baseline is committed at `scripts/motion-bench/baseline.json` and regenerated only on a clean worktree with `npm run motion:bench -- --legacy --write-baseline` (dirty worktrees refused; never hand-edited). `pinSpacingPx` is measured only from the GSAP registry; scroll-evidence tracks leave it null with an `unmeasured-pin` gap. `npm run motion:bench -- --live [urls]` (or `AWWWARDS_MOTION_LIVE_URLS`) adds unthresholded, redacted live-page evidence for later analysis and is never part of CI. Render-feedback workflow: `analyze_scroll_map(motionEvidence:true)` (+ `analyze_hover_census(interactions:true)` for micro interactions) → `build_motion_manifest` (with the evidence graph) / `build_gsap_stub` / `build_project --motion --authored` → build → `verify_build(motionFidelity:true)` → fix high-severity deltas → re-verify.

**`v2` is opt-in, not the default and not a 2.0 release.**
`AWWWARDS_MCP_PROFILE=v2` replaces the default 45-tool surface (49 with
`AWWWARDS_MCP_ATLAS=1`) with the 15-tool consolidated surface (16 with
`AWWWARDS_MCP_ATLAS=1`) described in
[awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills). The default stays `full`; there
are no aliases between the surfaces, and switching requires a server restart.

**Third-party MCP directories are refreshed by their operators.** A listing
such as Glama re-inspects this server on its own schedule; re-inspection there
is a manual post-release admin step, not an API call or a code change in this
repository.

## How it works

- Live, polite scraping of awwwards.com public pages (max 1 request/second,
  robots.txt-compliant paths only, cached 7 days in SQLite at `~/.awwwards-mcp/`).
- Screenshots are served from Awwwards' own CDN (880×660), cached on disk.
- No API key, no account, no cost.

## Official Awwwards resources

Awwwards publishes agent-facing, read-only resources:

- [llms.txt](https://www.awwwards.com/llms.txt) — guidance for agents.
- [openapi.json](https://www.awwwards.com/openapi.json) — OpenAPI 3.1 spec.
- Annual Awards API — `https://www.awwwards.com/api/annual/categories`,
  `https://www.awwwards.com/api/annual/nominees/sites/{id}`,
  `https://www.awwwards.com/api/annual/nominees/users/{id}`.

The three `get_annual_*` tools use this official public API (JSON:API) at
1 request/second with a 7-day local cache. Daily listings (SOTD, developer,
honorable mentions, tags, colors) still use polite scraping of public
pages. Media URLs returned by the annual tools are reference-only: full nominee
payloads carry `mediaNote: "reference-only"`, and nothing is downloaded,
mirrored, or redistributed.

awwwards-mcp is an independent open-source project, not affiliated with or
endorsed by Awwwards. Annual data is intended for personal, non-commercial
design-inspiration use; Awwwards' terms and the featured creators' rights still
apply.

## Ethics & terms

This tool fetches publicly available pages for **personal design-inspiration
use**, at human-ish request rates, honoring robots.txt. Awwwards' screenshots
and content remain the property of Awwwards and the credited creators — don't
bulk-scrape, redistribute, or republish them. If you use this commercially,
review awwwards.com's terms yourself.

## Built with awwwards-mcp: nine real sites

Four complete sites were built through the full inspiration loop this MCP
enables, using nothing but the server's tools plus the shipped
`awwwards-inspiration` skill. Each one exercised a different corner of the
loop — and every correction the loop caught on the way became doctrine in the
skill.

> **Built in one shot, by a model that can't watch video.** These sites
> were built in a single prompt run on **GLM 5.3-flash** — which does not
> support video input. The loop's motion study worked entirely from
> frame-tiled filmstrips (ffmpeg, 1–2 fps per element) instead of watching
> the recordings. With a video-native model, those same `get_site_elements`
> videos and `record_site_motion` .webm files could be watched directly —
> timing, easing and overlap read at full fidelity — and the motion-true
> results would be better still. The skill's frame-tile doctrine is what
> closes that gap today.

**Watch the whole loop run (1:50):**

<video src="assets/demo-loop.mp4" controls muted playsinline></video>

*Screen recording of the agent running the `awwwards-inspiration` loop end to
end with the awwwards MCP tools — searching SOTD references with inline
screenshots, pulling design DNA, frame-studying element videos, building, and
verifying with band maps + motion recording. If your client doesn't render
the player, [watch the file directly](assets/demo-loop.mp4).*

**1. [Ridge](showcase/ridge/index.html)**
([source](showcase/ridge/)) — a Swiss-minimal single-page showcase for a fictional engineering-talent studio, direction **Aspen Search** (SOTD + Developer Award, jury 7.48): monochrome `#FAFAF8`/`#1A1A1A` + mint, giant grotesque section markers, halftone grain, asymmetric panel grid, dark discipline panels in an interior **horizontal pin passage**, count-up stats, client rows, theme toggle, cursor-follower. Built with the v1.4.0 toolkit: FTS5-ranked direction search, **both-viewports** reference captures and QA (desktop 7,849px + mobile 390×844), overflow audit (0px both), pin-center shots, film verification — and the findings fed back into the skills. QA evidence: `showcase/ridge/_qa/`.

**The grain-panel hover**, studied from aspensearch.com's recording and rebuilt as a canvas dither-dissolve — dots flip to mint around the mouse, the trail elongates, the boundary dissolves:

![Ridge grain-panel hover — canvas dither-dissolve following the mouse](assets/ridge-dither.gif)

| Panel grid (desktop) | Horizontal discipline passage | Mobile 390×844 |
|---|---|---|
| ![Ridge desktop — Swiss panel grid with mint and grain](assets/ridge-home.jpg) | ![Ridge disciplines — pinned horizontal passage mid-slide](assets/ridge-disciplines.jpg) | ![Ridge mobile — stacked grid, zero overflow](assets/ridge-mobile.jpg) |

**2. [Fallow Press](showcase/fallow-press/index.html)**
([source](showcase/fallow-press/)) — a flat-2D editorial journal, direction
**Emergence Magazine** (SOTD): pink `#FF9398` on cream and black, torn-paper
masthead (pure CSS `clip-path`, zero WebGL), giant grotesque display over
grayscale photography, serif-italic brand, three pages with **separate
horizontal** projects/about pages (GSAP ScrollTrigger pin +
`containerAnimation`).

| Torn-paper masthead (home) | Horizontal gallery (Fields) | Horizontal chapters (Practices) |
|---|---|---|
| ![Fallow Press home — torn-paper masthead over grayscale photography](assets/fallow-home.jpg) | ![Fallow Press Fields — pinned horizontal gallery panel](assets/fallow-fields.jpg) | ![Fallow Press Practices — pink quote chapter](assets/fallow-practices.jpg) |

The loop as it ran:

1. `search_sites` (magazine filters) → shortlist judged from inline
   screenshots → `get_site_details` on Emergence Magazine.
2. **Capture before building**: `capture_live_site` + `record_site_motion`
   on the live site *first*; full-page PNG and motion .webm kept in
   [showcase/fallow-press/ref-motion/](showcase/fallow-press/ref-motion/) as the evidence trail.
3. Build, then verify: full-page capture plus **panel-center pin shots** of
   both horizontal pages (13 stops each, in
   [showcase/fallow-press/_qa/](showcase/fallow-press/_qa/) — `capture-qa.mjs` is reusable).
4. The pin shots caught a real bug: horizontal-panel entrances used
   `toggleActions: "play none none reverse"`, and 100vw panels hide content
   at midpoints on the way back — copy disappeared mid-view. Fix
   (one-shot play entrances) is now doctrine: **full-viewport panels get
   one-shot entrances**; QA pin shots land at panel **centers**, not uniform
   fractions, or you photograph empty transition zones.

**3. Cerebrium recreation** (`C:/Users/Afjal/cerebrium-recreation/`) — a
fidelity-first recreation of cerebrium.ai, pixel-checked against the live
reference: full-page captures of both sides, `analyze_page_structure` band
compare, and SVG icon/legend fixes until the build matched the reference to
within 1px of total page height (10,871px vs 10,870px). This is the
**structure-before-pixels** doctrine at its strictest — band maps compared,
never just totals.

![Cerebrium recreation — full-page build capture](assets/cerebrium-build.jpg)

**4. The Meridian** (`C:/Users/Afjal/editorial-site/`) — an editorial journal
built from ORDR/Hearst references: the first build to run the whole loop
end-to-end. `analyze_page_structure` caught a masthead band bug by comparing
the build's band map against the reference's; the reference captures,
motion film, and the reusable pre-scroll capture script live in
`editorial-site/_qa/`.

![The Meridian editorial journal — full-page build capture](assets/meridian-build.jpg)

![The Meridian — motion filmstrip from record_site_motion](assets/meridian-filmstrip.jpg)

**5. NEUTOMNI one-shot rehost** (`A:/nio/`) — a 1:1 capture-and-rehost of
neutomni.com built in a single MCP pass: the live page was captured with the
toolset and re-served locally with the site's own DOM, stylesheet, and scripts
(relaunched as a standalone static copy — no CMS, no build step). This is the
**migration-recovery** posture: for sites you own or are authorized to
rehost when the original vendor vanishes. Faithful because nothing was
re-derived — geometry, motion, and copy come along exactly.

The full build lives in the repo: [`showcase/neutomni/`](showcase/neutomni/) —
open `index.html` directly, no server or build step needed.

![NEUTOMNI rehost — loader band with the giant wordmark](assets/neutomni-rehost-loader.png)

![NEUTOMNI rehost — nav, hero, and the pharmacy-type band](assets/neutomni-rehost-hero.png)

![NEUTOMNI rehost — the statement section](assets/neutomni-rehost-statement.png)

![NEUTOMNI rehost — the four red process panels](assets/neutomni-rehost-process.png)

![NEUTOMNI rehost — Selected Work with the RSB tablet mockup](assets/neutomni-rehost-work.png)

![NEUTOMNI rehost — focus statement on the blue gradient](assets/neutomni-rehost-focus.png)

![NEUTOMNI rehost — pricing cards, Essentials to Enterprise](assets/neutomni-rehost-pricing.png)

![NEUTOMNI rehost — desktop with the Pricing.html window](assets/neutomni-rehost-desktop-pricing.png)

![NEUTOMNI rehost — Win-95 desktop with the pricing TV](assets/neutomni-rehost-desktop.png)

![NEUTOMNI rehost — red footer with contact and wordmark](assets/neutomni-rehost-footer.png)

**6. NEUTOMNI study recreation** ([`showcase/nio/`](showcase/nio/index.html)) — a hand-built recreation of neutomni.com reconstructed from MCP evidence (band map, component packs, scroll/hover censuses, motion DNA, pose capture) rather than rehosted markup: authored HTML/CSS/JS with GSAP + ScrollTrigger + Lenis, sourced fonts/images/audio vendored locally. Ships with the mandatory study-build disclaimer and a full provenance list in its own README — a private reference build, **not for publication**; replace the borrowed assets before any real use. This is the `recreate` skill's end-to-end artifact.

**7. Two26 Studio study recreation** ([`showcase/two26/`](showcase/two26/index.html)) — a hand-authored recreation of two26.studio built with the 1.14 MCP. The site is an inner-scroller page (`body{position:fixed}` + `.page{overflow-y:auto}`): `analyze_page_structure` now reports `scrollRoot: div.page` and the full 13,103px band map; `capture_live_site` waits out the preloader, then returns `mode:"anchors"` — six ordered viewport shots down that inner scroller (JSON paths, no inline image). Built from eight component packs, scroll/hover censuses + motion DNA, with 13 GSAP triggers (2 scrubs, 1 pin), local fonts/media, QA at five viewports, and a 54-file provenance list in its README. Mandatory study-build disclaimer: **not for publication**; replace borrowed assets before any real use.

![Two26 Studio study recreation — hero](assets/two26-hero.png)

**8. [Loopsii](showcase/loopsii/index.html)** ([source](showcase/loopsii/)) — a hand-built static study recreation of loopsii.com, kept as a private reference study and documented in [its own README](showcase/loopsii/README.md): preloader (lime sheet, crosshair, flying corner dots, `000 %` counter, Lottie mark handoff), a 3×21 hero shape field cropped to 11 columns with shapes shuffling between slots, the hero-to-intro coral logo travel and orbit, a pinned desktop app demo whose title shrinks as the dashboard rises, the ruled stack diagram and tool cards, stacking highlight cards with an income gauge, and 18 inline feature glyphs, each running its own looping timeline. Reduced-motion keeps all content visible and collapses the animated scenes. Reference/build frames, motion GIFs, the QA matrix and the Playwright capture scripts are in [`showcase/loopsii/evidence/`](showcase/loopsii/evidence/), and the README carries the full asset provenance plus the mandatory study-build notice. **Not for publication**: the design, copy, fonts, images, video and Lottie files belong to Loopsii and their creators; the borrowed assets and copy must be replaced and licensed before any real use.

![Loopsii study recreation — desktop hero: "One app for your contracts" over the shape field](assets/loopsii-hero.png)

![Loopsii hero motion — the headline cycling while shapes shuffle between slots](assets/loopsii-motion.gif)

| Stack — ruled grid, tool cards and yearly total | Features — feature cards with inline SVG glyphs |
|---|---|
| ![Loopsii stack — six tool cards in a ruled grid with a $948 yearly total](assets/loopsii-stack.png) | ![Loopsii features — feature cards with inline SVG glyphs](assets/loopsii-features.png) |

![Loopsii mobile 390×844 — compact hero with the shape field](assets/loopsii-mobile.png)

**9. [Pomegranate](showcase/pomegranate/index.html)** ([source](showcase/pomegranate/)) - a hand-built static study recreation of [pomegranate.health](https://pomegranate.health/) (Awwwards Honorable Mention, 26 Jul 2025), reconstructed from live evidence - full-page captures, per-section HTML, computed CSS tokens and the network log - rather than from screenshots. The original Vue 3 + Vite page is reproduced as plain HTML/CSS/JS with hand-written CSS (same token values and class names, code not copied): anime.js v4.0.2 word-by-word elastic heading reveals, six Rive illustrations mounted through `@rive-app/canvas-lite` 2.27.2 with lazy intersection loading, the stacked gradient hero card, and phone media masked by the original SVG mask. The recorded QA run measured **7,415 px** against the reference's **7,367 px** (~0.7% height delta); QA passed at 1440 / 768 / 390 plus a reduced-motion run, with 0 console errors, 0 failed requests and all six Rive canvases mounted at every width. Ships with the mandatory study-build notice and a per-asset provenance table in its own README.

> **Not for publication.** Borrowed fonts, copy, illustrations, video and imagery must be replaced and licensed before any real use - the typefaces (TTCPro, Gliker) and six `.riv` illustrations are the original's. See [`showcase/pomegranate/README.md`](showcase/pomegranate/README.md) for every borrowed asset.

| Desktop hero - elastic headline and three rising phones over the cream card | A Rive feature band - "Always looking ahead" |
|---|---|
| ![Pomegranate study recreation - desktop hero with the elastic Gliker headline and three rising phone mockups over the cream card](assets/pomegranate-hero.png) | ![Pomegranate study recreation - "Always looking ahead" feature with the Rive pomegranate pie illustration and a network of patient cards bleeding off the right edge](assets/pomegranate-sections.png) |

The page in motion - hero reveal, scroll-synced phones and the transition into the first Rive feature:

![Pomegranate study recreation - motion capture: hero heading reveal, parallax phone rise and scroll into the first Rive feature](assets/pomegranate-motion.gif)

| Mobile 390x844 | Menu sheet, 1440 |
|---|---|
| ![Pomegranate study recreation - mobile hero at 390x844 with the gradient band stack, five-line headline and fixed bottom controls](assets/pomegranate-mobile.png) | ![Pomegranate study recreation - open menu sheet with four-column feature cards on the pink background](assets/pomegranate-menu.png) |

## Skills used to build these

| Skill | Role in the builds |
|---|---|
| `awwwards-inspiration` | The 8-step loop itself (from the [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills)): search → judge from screenshots → design DNA → capture/motion study → state direction → build → band-map verify. |
| `awwwards-design-md` | Builds a cited DESIGN.md plus evidence sidecar for one public URL from tokens, structure, screenshot and up to three components. |
| `gsap-scrolltrigger` | The horizontal pin + `containerAnimation` pattern (ease `"none"`, one-shot entrances) driving both Fallow Press horizontal pages. |
| `gsap-core` / `gsap-timeline` | Tween composition and sequenced hero entrances (torn-paper drop, panel copy rises). |
| `frontend-design` | Typography, palette and layout judgment applied when translating reference DNA into original pages. |
| `lenis` (library, via skill guidance) | smooth scrolling synced to ScrollTrigger on the Fallow Press home page. |
| `tailwindcss` / plain CSS | All builds are plain hand-rolled CSS — flat 2D, no frameworks needed. |

**The skills live in the [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills):** that repository is their source of truth, including the `_memory/techniques.json` registry of researched how-tos per domain (video understanding, motion detection, UI structure, micro-interactions, images). Skill changes land there; this MCP repository does not carry skill copies.

Reduced-motion, JS-less visits, and capture tools all get graceful fallbacks
(vertical stacks; progressive-enhancement reveals).

**What the verification loop caught** — proof the structure-before-pixels
doctrine is load-bearing:

- Element **posters lie**: the first showcase build was designed from poster
  frames alone and rendered a spinning 3D ring as *floating static cards*.
  Downloading the element videos (`get_site_elements`) and frame-tiling them
  revealed the motion truth — now the skill mandates studying motion before
  animating.
- Full-page captures of reveal-on-scroll builds showed blank sections: `.reveal`
  animation state vs capture's no-scroll reality. Builds ship
  content-visible-without-JS progressive enhancement.
- Horizontal-panel copy vanished **mid-view** on the Fallow Press pages:
  `toggleActions` reverse reverts entrances while a 100vw panel is still
  holding the viewport (see above).
- Band-map compare kept the references' rhythm instead of drifting on
  section heights (Cerebrium, The Meridian).

Prompt counts: **3** for the original showcase build (the build ask, the
motion correction that exposed the poster-lie, the structure pass) and
**1** for Fallow Press ("create a new website using our MCP and skills… no
3D websites") — its two follow-ups were caught by the QA loop, not by the
user. Each correction became doctrine in the shipped `awwwards-inspiration`
skill: frame-study element videos before animating; judge page architecture
from the studied passages; tile per element, not one giant filmstrip;
capture live sites and animation **before** building.

## Can awwwards-mcp crawl the sitemap? (robots.txt notes)

The awwwards.com `robots.txt` advertises
`Sitemap: https://www.awwwards.com/sitemap.xml` and — verified live
2026-09-18 — **that sitemap URL returns a soft-404 HTML page** (as do common
child names like `/sitemap-websites.xml`). So sitemap discovery isn't
currently a path to more data; the polite crawl surface is exactly what the
indexer uses:

- **Allowed and used**: `/websites/`, `/websites/<filter>/`, `/sites/<slug>`
  (one filter per URL; deep pagination stays un-crawled).
- **Disallowed**: `/tag/`, `/search-websites`,
  `/websites/?` (query-string pagination), `/elements/*` (not fetched since
  v1.16.0; the gallery crawl was removed; the client rejects these paths),
  `/vote/`, favourites/likes/follows, and the rest of the 33 rules.
- Our client (`src/awwwards.ts` `buildFilterUrl`) constructs **only**
  `/websites/…` paths at 1 request/second — the loop stays inside the
  published rules by construction, not by convention.

## Star History

<a href="https://www.star-history.com/?repos=insane0777%2Fawwwards-mcp&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=insane0777/awwwards-mcp&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=insane0777/awwwards-mcp&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=insane0777/awwwards-mcp&type=date&legend=top-left" />
 </picture>
</a>

## Contributing

PRs welcome! The project especially needs **parser-drift fixes** — when live
awwwards.com markup changes, a fresh HTML snapshot attached to an issue often
becomes the new test fixture and the fastest merged PR. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the full guide:

**Parser-drift is monitored automatically.** A probe script
([scripts/parser-drift-probe.mjs](scripts/parser-drift-probe.mjs),
`npm run drift`) checks every markup anchor the parsers depend on — the
`split`/`indexOf`/regex literals in `src/parsers.ts` — against the live
listing and detail pages (2 fetches, 1 request/second, same politeness as
the client). A daily GitHub Action ([.github/workflows/parser-drift.yml](.github/workflows/parser-drift.yml))
runs it and, on drift, opens/updates a single tracking issue with the exact
anchors that changed (and auto-closes it when a later run is green). To run
it yourself: `npm run drift` (live, exit code 0/1/2) or `npm run drift -- --fixture`
(offline, checks the committed fixtures still feed every anchor). Raw HTML
is never diffed or stored — anchors only fire when the parsers actually
break, so there are no false alarms from cosmetic tweaks.

- Development setup & project layout (offline fixture-tested, no network in tests)
- How to create a PR: fork → `fix/`/`feat/`/`docs/` branch → typecheck + tests → PR template
- The politeness constraints new code must keep (1 req/s, robots.txt paths, light runtime deps)

Bugs and feature ideas start as
[issues](https://github.com/INSANE0777/Awwwards-mcp/issues/new/choose) with
templates. Security problems go privately — see
[SECURITY.md](SECURITY.md). By participating you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Development

```bash
npm install
npm test        # offline unit tests against committed HTML fixtures
npm run smoke   # manual live smoke test against awwwards.com
npm run build   # compile to dist/
```

MIT — see [LICENSE](LICENSE).
