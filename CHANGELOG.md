# Changelog

> **Versioning note:** every release through v1.6.0 was an **alpha**;
> `v1.0.0-beta.1` was the beta. `v1.0.0` is the first **stable** release.

## Unreleased

### v2 is now the default surface

- With `AWWWARDS_MCP_PROFILE` unset (or `v2`), the server registers the 15-tool consolidated v2 surface (16 with `AWWWARDS_MCP_ATLAS=1`) instead of every 1.x tool. The smaller default is deliberate: too many tool names slow coding agents before they act.
- The legacy 1.x full surface remains available as an opt-in rollback: `AWWWARDS_MCP_PROFILE=full` (alias `legacy`) restores all 45 tools (49 with Atlas; 41 historical + `shortlist_references` + the three rebuild probes), and `core` keeps the 14-tool legacy loop. Profiles remain exclusive and are read at startup.
- `v2` and `core`/`full` surfaces are unchanged individually; only the default selection and the profile documentation/qualification expectations changed.
- Added `npm run parity:live` (`scripts/v2-live-parity.mjs`), a manual live parity check that starts a legacy `full` server and a default v2 server over stdio and compares 31 equivalent calls across cached Awwwards data, a loopback browser fixture, offline builders and retained flat tools (volatile timestamps, temp paths and measured perf lines ignored). Not part of CI.

## v1.25.0 - 2026-12-24

### Animation learning and rebuilding

- `analyze_scroll_map` gains opt-in `observedMotion: true`: a bounded scroll sweep (default 15 steps, 5-25; ~200 ms settle; up to 800 body candidates, 14 watched computed style props) runs BEFORE `preScroll` (so one-shot reveals such as IntersectionObserver `once` triggers are still observable), records changed elements from any animation mechanism (GSAP, WAAPI, CSS scroll/view timelines, IntersectionObserver/custom JS, Motion One, Lenis, document/inner scrollers), compares visible inner-scroller ranges against document overflow before choosing the scroll root, and walks the full ancestor chain (bounded 64 levels; overlong paths skipped/flagged) so deep repeated components get unique selectors. Returns `observed {scrollMode, scrollRoot?, maxScrollPx, steps, candidateCount, changedCount, tracks, groups, truncated, limitations, note?}`: tracks carry selector/tag/props, observed startPx/endPx range, scrub vs enter classification, compressed keyframes (0..1 progress, changed props only) and staggerGroup; groups cluster same-range/stagger candidates. `compact=true` drops observed and adds `observedNote`; v2 `analyze_motion kind:"scroll"` forwards `observedMotion`. Limits: sampled computed states, so slow enter transitions spanning samples can read as scrub and discrete reveals share startPx===endPx.
- New `motion-synthesis` module turns observed keyframe tracks into runnable GSAP ScrollTrigger code: transforms (`matrix()`/`matrix3d()` -> x/y/scaleX/scaleY/rotation; genuine 3D `matrix3d()` values such as translateZ/rotateX are preserved verbatim rather than projected to 2D), kebab CSS -> camelCase vars, scrub timelines with progress-proportional `fromTo`/`to` segments and `ease: "none"`, enter timelines with `toggleActions: "play none none reverse"` and first-to-last keyframes, safe `<` escaping, zero-range end fallback. Motion manifest normalization carries bounded observed tracks/groups, merges them into section/page triggers (observed range/keyframes take precedence over census rows for the same selector; observed-only censuses count as measured), and `build_motion_manifest` surfaces them. `motion-skeletons.ts` now emits REAL timelines for triggers with >=2 keyframes in Next hooks and Vite/Astro modules; Next rebuild pages (which wrap sections in `<main>`) remap structural `html>body>...`/`body>...` selectors AND element-mode `scrollRoot` to `html>body>main>...`/`body>main>...`, while native rehost pages (React fragment, no `<main>`) and Vite/Astro keep captured selectors/roots unchanged (census-only triggers keep their inert TODO placeholders, reduced-motion guards and cleanup); `build_gsap_stub` appends synthesized observed timelines; `build_project --motion --authored` wires the synthesized hooks through the existing registry.

- Observed scroll-motion fidelity and hardening: selectors and `scrollRoot` use census-identical structural tag/`:nth-of-type` paths with exact sibling indexing up to 4096 same-tag siblings (paths are emitted only as complete segments; overlong paths or cap-exceeding elements/roots are skipped and flagged truncated); scrub `startPx` is the anchor sample keyframe progress 0 starts from (enter reveals keep `startPx === endPx`); partial sweeps that stop early on a row cap or step error keep `endPx` at the last observed change instead of stretching to `maxScrollPx`; inner-scroller `scrollMode: "element"`/`scrollRoot` propagate into manifest triggers; downstream build_project motion modules emit a guarded runtime `document.querySelector` scroller lookup (missing/invalid root falls back to window scroll instead of throwing) while `build_gsap_stub` maps inner-scroller captures to window scroll and emits no scroller; observed timelines supersede duplicate census/measured timelines and inherit their measured `pin`/`scrub` flags; manifest merge preserves pin/scrub and ORs them across every duplicate matching trigger, and a collapsed observed range (`endPx <= startPx`) keeps the existing measured scrub bounds in both `buildMotionManifest` and `build_gsap_stub`; `decompose2d` derives skewX in GSAP's rotate * skewX * scale order (using the signed determinant) so skewed unequal-scale transforms recompose correctly; observed props and keyframe style keys are redacted/restricted to safe CSS property names; all observed labels/roots/notes/errors/limitations are redacted on the full input before clipping (long URL userinfo cannot leak past the clip, protocol-relative credentials and relative `?`/path-`#` tails are stripped, opaque `javascript:`/`vbscript:`/`mailto:`/`tel:`/`urn:` payloads collapse to their scheme prefix), overlong structural paths are dropped rather than cut mid-segment, huge/tampered page arrays are host-capped, probe_page/dump_computed/capture_webgl_program outputs redact full URLs/errors/HTML before slicing, style values `transform: "none"` map to identity vars, negative-scale/skew matrices decompose correctly, clamped start/end zero-range fallback applies; authored motion-library `src` validation reads parse5-decoded head-tag attrs (legacy tags without the decoded field fail closed; never a raw regex scan that an earlier attribute value can spoof), decodes entities and applies WHATWG C0 preprocessing so entity/control-obfuscated CDN or attacker URLs cannot bypass the allowlist, and warnings use the same decoded value with `tel:`/`urn:`/protocol-relative scrubbing; `srcset` candidates redact the full URL before capping; opaque-scheme scanners respect quotes/backticks/nested parentheses and wrapped `blob:`/`view-source:`/`filesystem:` payloads, apply WHATWG tab/newline preprocessing in every scanner (including in-page probe scrubbers and warnings), and free-text/label fragment stripping handles repeated `#` while preserving `#id`; direct `buildMotionManifest` callers get keyframes/props re-sanitized; tests include mock-GSAP runtime assertions, missing/throwing scroller runtime checks, and real-Chromium document, 300-sibling and inner-scroller capture/parity tests.

### Motion evidence, micro interactions, aligned fidelity and benchmark

- `analyze_scroll_map` gains opt-in `motionEvidence: true` (default false, additive; legacy payloads unchanged): runs an adaptive scroll evidence sampler (12-step coarse sweep with midpoint refinement, dense rAF settle sampling, reverse hysteresis, scrub/enter, pin detection — scroll evidence leaves `pinSpacingPx` null with an `unmeasured-pin` gap; measured `pinSpacingPx` comes only from the GSAP registry — snap and smooth-scroll lag classification) plus a runtime recorder installed before navigation (WAAPI, GSAP registry, CDP Animation events) and a bounded paired `prefers-reduced-motion: reduce` observation, and returns an additive `evidence` `motion-evidence-v1` graph: `scenes`, `triggers` (`mechanism`, `kind`, `range`, `timing`/easing, `provenance`, `confidence` 0..1, `gaps`), `tracks` with bounded `channels[{property, keyframes}]`, `timelines`, `interactions`, `textAnimations`, `visualTracks`, `variants` (including a `reducedMotion` summary with `same`/`reduced`/`none`/`unknown`; truncated/failed/incomplete observations report `unknown` + `verification-partial` rather than claiming `none`, and counts only - no fabricated tracks), `truncated`, `gaps` and `limitations`. Motion-evidence stages (scroll, reduced, runtime) share one 35s deadline from call start so launch/navigation/settle, a normal adaptive scroll sweep and the paired reduced observation fit under load; an explicit `timeoutMs` is honored (small values keep an 8s floor, larger values opt in above 35s, capped 45s), and the reduced pass matches the baseline wait strategy/settle with cleanup parallel under one remaining-bound timeout. Triggers, tracks, channels, interactions, textAnimations and visualTracks carry provenance (`runtime-api`/`cdp`/`gsap-registry`/`observed-time-series`/`visual-inference`) and explicit gaps (`unmeasured-easing`/`unmeasured-duration`/`unmeasured-pin`/`unmeasured-text`, `opaque-renderer`, `cross-origin-frame`, `worker-canvas`, `budget-truncated`, `reduced-motion-absent`, `unsupported-css`, `interaction-unreachable`, `snapshot-dynamic`, `verification-partial`) instead of fabricated motion; variants carry gaps; scenes/timelines are structural; the top-level graph carries `gaps`/`limitations`. Bounds: 40 scenes, 120 triggers, 60 tracks (16 channels each, ≤24 keyframes per channel), 60 interactions, 40 text animations, 20 visual tracks (≤24 frames), 40 timelines, 2M payload chars, selectors ≤200 chars, values ≤160 chars, labels ≤120 chars, free text ≤300 chars, 30 limitations. Redaction (URL credentials/query/hash, opaque schemes, relative `?`/path-`#` tails, secret-like text values) runs on the full input before clipping and host-side again; malformed/tampered rows are skipped/trimmed with truncation notes. Cross-origin frames, workers, OffscreenCanvas/WebGL, closed shadow roots, video and Lottie/Rive internals are not instrumentable and stay gaps/visual tracks; capture failures degrade to a partial graph (`truncated: true`, `verification-partial`) instead of failing the census. `compact=true` drops `evidence` and adds `evidenceNote`.
- `analyze_hover_census` gains opt-in `interactions: true` (default false) and optional `actions`: real Playwright input without force probes micro-interactions — `hover` (pointer path), `focus-visible`, `active`/`press`, `click`, `toggle`, `pointer-path` — recording rest/acting/settled/leaving/reverse states, descendant targets, `::before`/`::after`, CSS/WAAPI/GSAP/js-raf mechanisms, reverse timing, and View Transition support detection. Adds `interactions`, `interactionGaps`, `interactionTruncated`, `interactionLimitations`; `compact=true` drops them with `interactionNote`. `actions` restricts probing in deterministic order (`press` is the pointer-down label for `active`; when both are requested `active` wins and `press` is not duplicated). Warning: real input can mutate DOM state, fire handlers, submit forms or navigate; the tool advertises `readOnlyHint: false` for that reason while the default hover census payload/behavior stays unchanged.
- `verify_build` gains opt-in `motionFidelity: true` (default false): a separate evidence-only aligned motion gate under `motionFidelity` that never changes legacy `overall`/`verdict`/`bands`/`motion` fingerprints. `motionFidelity=true` performs real Playwright hover/focus/click input on reference and build pages (no force), so it can mutate DOM state, fire handlers, submit forms or navigate; use it only on URLs you are authorized to inspect. `verify_build` has no `publicOnly` option; the shared DNS/private-IP guard and loopback proxy are active only when `scene3d` is also requested (`motionFidelity` captures then use that proxy), and clicks remain real input regardless. `verify_build` advertises `readOnlyHint: false` on v1 and v2 conservatively while the default `motionFidelity=false` flow stays legacy read-only-like. It captures reference and build with matched viewport/scroll/time checkpoints (12 scroll fractions, 4 filmstrip frames, time samples, bounded 1500 ms macro capture for visual/text/scene evidence, CDP-only animation events, up to 6 interaction candidates, 500 elements, 60 tracks), compares evidence graphs and bounded filmstrip frames, and returns `status` (`comparable`/`inconclusive`), `metrics` with nullable metric values (`triggerRange`, `trajectory`, `timing`, `placement` incl. `pinMatches`/`snapMatches`, `interactions`, `visual` filmstrip similarity/pixel/component delta which may be null, plus additive `visualTracks` renderer/opaque/frame-similarity/max-frame-delta, `textAnimations` kind/final/sequence metrics and `scenes` count/label/timing metrics), up to 25 ranked redacted `deltas` (`missing-track`, `extra-track`, `trigger-range`, `trajectory`, `duration`, `easing`, `keyframe`, `stagger`, `pin`, `snap`, `interaction-state`, `visual-frame`, `visual-track`, `text-animation`, `scene`), `aligned` counts/viewport and `limitations` (including per-side scene timing availability and skipped-field counts). Failures, cancellation and deadlines (120 s default, 600 s max) return `inconclusive` with a redacted reason; unmeasured metric values stay null; `compact=true` preserves legacy keys and summarizes `motionFidelity` to `{status, trajectoryRms, missing, extra}`.
- `build_motion_manifest` accepts the optional measured evidence graph — inside `scrollCensus.evidence` from `analyze_scroll_map motionEvidence=true` or as an optional top-level `evidence` input (additive, non-breaking) — normalizes/redacts it leniently and maps it to `manifest.evidence`, `manifest.variants`, and additive trigger fields `channels`, compact `keyframes`, `snap`, `easeEvidence`, `provenance`, `confidence` and `gaps`; legacy manifest output without evidence is byte-unchanged. New library modules carry the rest of the pipeline: `motion-recorder.ts` + `motion-cdp.ts` (WAAPI/GSAP/CDP capture), `motion-scroll.ts` + `motion-curves.ts` (adaptive scroll/curve classification and easing fitting), `motion-graph.ts` (graph synthesis), `motion-evidence.ts` (bounded types/normalization/redaction), `motion-emit.ts` (CSS emission), `micro-interactions.ts` + `micro-synthesis.ts` (micro capture and deterministic CSS/WAAPI/GSAP synthesis with reduced-motion CSS), `motion-reduced.ts` (paired reduced-motion observation), `motion-macro.ts` (bounded filmstrip/scenes/text/opaque visual tracks, library/benchmark/verify_build path) and `motion-fidelity.ts` (comparator + aligned runner). `build_project --authored` now wires captured interactions end-to-end: `webMotionSkeletons`/`nextMotionSkeletons` emit synthesized CSS into `motion.initial.css` (one deduped reduced-motion block per selector) and JS into `motion.interactions.js`/`.ts`, imported and initialized by Vite/Astro registries and Next MotionRoot, and GSAP is declared only when scroll triggers or a synthesized interaction need it; legacy no-interaction skeleton output stays byte-stable.
- Motion benchmark gate: `npm run motion:bench` runs 18 deterministic local Chromium fixtures at 1440×900 (new pipeline; `--legacy` for the pre-existing observed-motion/hover path), writes ignored `.motion-bench/` reports (`summary.md`, `latest.json`), and checks thresholds in `scripts/motion-bench/metrics.ts` (trigger start/end mean and p95 px errors, scrub/enter accuracy, pin recall/precision, snap recall/precision with new `snapPrecision` >= 0.95, duration/easing errors, trajectory RMS/velocity correlation, track recall/precision/extra tracks, filmstrip similarity/component delta px, micro property/reverse recall, payload bytes/runtime/in-page long-task p95). Ground truth is enforced per fixture: each trigger's range error must stay within its declared `tolerancePx`; a trigger that expects `tolerancePx`, scrub behavior, or a non-zero range but has a missing range or null range endpoint fails with `trigger ... range missing` and contributes a finite sentinel error to the start/end denominators so the aggregate cannot pass by shrinking denominators, captured `range.scrollMode` and resolved `range.scrollRoot` must match the declared document/element root, expected snap points must match and unexpected snap metadata fails the fixture (legacy baseline reports `snapPrecision: 0`), `smoothScroll` fixtures assert detected lag > 24 px while declared non-smooth fixtures assert no false positive, and the reduced-motion fixture records its paired `prefers-reduced-motion: reduce` variant summary and fails on mismatch. Per-fixture ceilings fail any fixture with `runtimeMs` > 45,000 or in-page long task > 200 ms; `inPageLongTaskMsP95` is the true p95 of raw in-page long-task task samples across all fixtures (not a p95 of per-fixture maxima), with serialized `sampleCounts` and honest 0/null handling (no tasks = 0, instrumentation failure = null). Library fixture results carry `workload: "library"`; separate tool-path observations invoke the real `analyze_scroll_map`/`analyze_hover_census` handlers with injected loader/deps, validate the payload contract (rejecting truncated evidence/interactions, missing/unknown reduced-motion variants, missing expected trigger/track selectors, and incomplete hover actions/targets/properties), and report `workload: "tool"` runtime/response bytes separately (excluded from library p95/baseline comparison; tool runtime/bytes are not thresholded, while tool validity/contract failures count as fixture/tool failures and fail the gate). The measured legacy baseline is committed at `scripts/motion-bench/baseline.json` with a fixture `corpusHash` and regenerated only on a clean worktree with `npm run motion:bench -- --legacy --write-baseline` (dirty worktrees refused, stale corpus hashes flagged by `--check`, never hand-edited, thresholds never lowered). `--live [urls]` (`AWWWARDS_MOTION_LIVE_URLS`) adds unthresholded redacted live evidence and is never part of CI. CI runs the full `--check` gate on the ubuntu-22.04 Node 22 matrix row only; other rows keep the browser smoke and Chromium suites.

### Rebuild precision

- `verify_build` gains an opt-in `fidelity: true` evidence gate, reported under a separate `fidelity` block without changing the legacy `overall`/`verdict`/bands/motion: matched visible text/media blocks (hidden content excluded when display/visibility/near-zero ancestor opacity hides it; clipped/off-canvas content is still measured) with nullable 0..1 `blockMatch` (Dice-style area), `text` (Sorensen-Dice), `position` (1 - normalized center distance), `overlap` (IoU), `size` (smaller/larger area ratio), `color` (CIEDE2000) and `style` metrics, block counts, up to 25 worst per-block `deltas` and a viewport-top screenshot pixel diff (`changedPixelFraction`, `meanAbsoluteChannelError`, YIQ threshold 0.1). Errors degrade to `inconclusive`; URLs are redacted before clipping; client cancellation closes the run promptly; with `scene3d` enabled fidelity uses the same shared network guard/proxy. Default run budget 120 s. Limits: viewport-top only, no anti-aliasing filter or scroll-anchor/responsive sweep, 2 s settle plus up to 1.5 s each for fonts and pending images.
- `build_project` conversion fidelity: raw style/script round-trip validation normalizes CRLF/CR bodies to LF before comparison so valid multiline scripts/styles in CRLF-formatted files are kept in Next output; rebuild outputs emit ONE source-ordered stylesheet (`src/styles/site.css` for Vite/Astro, `app/globals.css` for Next rebuild, `styles/site.css` for Next rehost) instead of per-section or separate token buckets, so `:root` rules, nested `@layer` order statements and anonymous `@layer` blocks stay in place and equal-specificity overrides cannot invert (`tokensCss` remains an API view; `tokens.css`/`shared.css`/`section-N.css` are no longer emitted). Rebuild-shape local `@import`/`<link media>` fold depth-first (depth <= 3, cycle guard): missing local imports drop with a `CSS @import not found` warning, retained top-level remote imports warn `remote CSS @import retained`, late hoists warn `late CSS @import hoisted`, conditional remote imports merge `layer()`/`supports()`/media into the import prelude when representable or drop the remote import with a `CSS @import condition not representable (remote import dropped)` warning (never nested in conditional CSS), `@import` scanning is quote/comment-aware and top-level only, media-tagged `<style>` imports keep their outer condition after `layer()`/`supports()` or drop with an explicit `uncombined`/`import dropped` warning (empty intersections are dropped), local `<link rel="stylesheet">` links whose order against a later stylesheet would invert stay linked with a `preserve cascade order` warning, inline `<style>` blocks before a later non-foldable stylesheet link are pinned in place without a warning, and remote imports in a later `<style>` block hoist with a `late CSS @import rule(s) hoisted` warning (cascade can invert). Local `srcset`, `imagesrcset`, `poster` and CSS `image-set()` assets are copied (query/hash tails resolve by path portion while preserving the runtime tail; extension matching uses the path portion); CSS refs rebase per target, Next head tags and sections rewrite local candidates to root-absolute `/...` (query/hash preserved, `../` untouched), Vite/Astro markup keeps captured relative paths; warnings are URL/token-redacted and capped at 500 chars. Pinned inline `<style>` blocks before a later non-foldable stylesheet stay in place and are not passed through `cssTo`, so their relative `url()` refs resolve only at the site root (subpath/basePath/non-root/`../` refs may break). Next JSX validates tag names against strict HTML/SVG syntax (invalid tags are entity-escaped, never JSX expressions), handles unquoted/mixed-case attributes and section `<script src>`/`type=module`, lowercases mixed-case HTML tags to intrinsic JSX names (SVG camelCase element names expanded), emits literal non-tag `<` as `&lt;`, preserves non-JS scripts such as JSON-LD across head, loose body and section output in all targets, drops inline `on*` handlers with a warning in both JSX and opaque `dangerouslySetInnerHTML` paths (HTML-namespace raw-text script/style bodies stay verbatim; SVG/MathML foreign-namespace script/style bodies stay markup and are never raw-emitted; executable `srcdoc` is dropped with a warning), and preserves `<pre>`/`<textarea>`/nested `white-space: pre*` whitespace. Opaque Next innerHTML is parsed and re-serialized with `parse5` (new exact-pinned runtime dependency `parse5@8.1.1`; uses the existing `entities` ^9). The MCP `build_project` tool now exposes the CLI's `motion` (census path) and `authored` options; all emitters always emit `motion.manifest.json` plus skeleton modules, `motion` feeds measured census data into the manifest while legacy scripts remain, and `authored: true` drops legacy scripts and wires the skeleton modules.
- `verify_flow` now drives the detected active scroller (inner element over a short document for body-scroller and hybrid document-footer layouts, detection bounded to 3000 nodes and reported in `scroll.scrollMode`/`scrollRoot`; typed secrets are never sent into page scripts or scroll-root detection — `SCROLL_ROOT_SNIPPET` receives only `scanLimit` and host-side scrubbing runs on its result), marks no-op scrolls and an inner scroller that disappears after a re-render `unknown` instead of reporting `same` or silently falling back to the window, restores scroll-behavior and removes temporary markers, and adds `hover`, `focus` and `type` actions (`locator.fill` replaces values; all typed text is scrubbed from every report field, reported state paths omit query/hash while raw query differences still affect comparison status, and `type` marks coverage partial because it can target password fields); 150 ms settle per action, failures remain `unknown`.

### Rebuild probe tools (full profile, v1-only)

- New full-profile v1-only tools `probe_page`, `dump_computed` and `capture_webgl_program`, registered after `shortlist_references` and before the Atlas tools, with no v2 branches. Surfaces move to **45 full / 14 core / 15 v2** with the flag off and **49 / 14 / 16** with `AWWWARDS_MCP_ATLAS=1`; core and v2 counts are unchanged. All three are non-destructive, non-idempotent and open-world; `capture_webgl_program` is read-only, while `probe_page` and `dump_computed` advertise `readOnlyHint: false` because default overlay dismissal clicks safe close/deny controls (pass `overlays: "keep"` to skip all overlay clicks).
- `probe_page` samples up to 20 deduped selectors (10 matches each) with up to 32 computed properties and rects for up to 150 scroll samples on the detected active scroller (`scrollMode`/`scrollRoot`; an inner overflow-y auto/scroll container is found by a bounded 3000-node scan). Scroll height is re-measured during sampling: without `scroll.to`/`scroll.steps`, growth extends the scroll plan up to 150 samples; with explicit `scroll.to`, growth may extend toward the requested `to` (and cap); explicit `scroll.steps` keeps its sample count fixed. Growth sets `warning` and sets `scrollSamplesTruncated` when sampling cannot cover the requested/page endpoint; hitting the 150-sample plan cap or the 4M-character serialized sample budget also sets `warning`. `position:sticky` elements are discovered once (bounded 3000-node scan, max 20 tracked, `stickyCount`/`stickyTruncated`) and re-read per sample. Up to 10 hover requests record before/after style diffs (each target is scrolled into view if needed, the pointer resets to (0,0) with a bounded settle; failures return a per-sample `error` with before styles preserved; never clicks; `hoverSamplesTruncated` reports overflow). Optional `media` records metadata for the first 200 network responses of all resource types plus a bounded DOM media inventory (`img`/`video`/`audio`/`sources`; max 100 elements, 10 sources each): response bodies are never read or returned (Chromium still downloads resources to render), and DOM scan failures set `media.domError` and `mediaTruncated` (`mediaTruncated`, also mirrored at top level, covers response/element/source overflow). No arbitrary JavaScript is accepted; invalid selectors land in `selectorErrors` and overflow sets truncation flags (`selectorsTruncated`, `scrollSamplesTruncated`, `stickyTruncated`, `hoverSamplesTruncated`, `mediaTruncated`). Returned URL/error/media fields and URL-like values in computed styles are redacted (credentials/query/hash stripped, paths remain; `data:` reduced to `data:<mime>`; `srcset` parsed strictly). Safe overlay dismissal (`overlays: "dismiss"` default; `"keep"` skips overlay clicks and leaves overlays untouched, but `probe_page` still scrolls, moves the pointer for hover samples and writes transient internal `data-*` markers for scroll-root/sticky/hover tracking - omit `hover` and use `scroll: { steps: 1 }` for minimal interaction) may run page handlers, so it reports `overlaysUrlChanged` when the URL changes. Returned styles/rects are measured computed evidence, not authored CSS provenance; a Playwright install hint is returned when the default Playwright/Chromium is missing.
- `dump_computed` walks all matched roots in document order within `maxNodes` (depth 0-12, default 2; 1-500 nodes, default 200), returning `count` (pre-cap root matches), `rootsDumped` (only roots that contributed at least one node to returned nodes after node/aggregate-budget truncation), bounded paths/tags/classes/rects/text, up to 32 computed properties and optional `html` as a bounded redacted `outerHTML`-like serialization (≤500 chars; comments omitted, max 8 attributes, max 50 children/200 visits; not raw DOM `outerHTML`); `truncated` is set when roots, nodes, depth levels, a node's 300-child cap or the 4M-character aggregate node budget are skipped. Invalid/missing/unmatched selectors are errors; URL/error fields and URL-like values in styles/text/html are redacted, paths remain. Default overlay dismissal is the same `"dismiss"` / `"keep"` contract as `probe_page` (`"keep"` only reads/styles). A Playwright install hint is returned when the default Playwright/Chromium is missing.
- Overlay dismissal uses the new shared `src/overlays.ts` helper. Roots are `dialog[open]`, `[role=dialog]`, `[aria-modal=true]`, known consent containers (`#onetrust-banner-sdk`, `#onetrust-consent-sdk`, `#onetrust-pc-sdk`, `#CybotCookiebotDialog`, `#didomi-host`, `#didomi-notice`, `#truste-consent-track`), and other fixed/absolute/sticky elements in the first 2500 DOM nodes only with bounded id/class/aria-label/title matching `/cookie|consent|gdpr|privacy|banner|modal|dialog|overlay|popup|notice/i` or (fixed/absolute only, never sticky) `z-index >= 100` covering ≥50% of viewport width and height. It only clicks visible controls inside those roots when every label is an explicit deny/close phrase (`deny`/`reject`/`decline` with optional all/optional/non-essential/cookies/tracking, `not now`, `no thanks`, `got it`, `dismiss`, `continue without accepting [cookies]`, `close`, or `×`/`✕`/`✖`/`x`). Labels such as accept/agree/allow/ok/yes/continue shopping are rejected. Activation safety rejects `AREA`/`LABEL` and any element carrying `href`/`xlink:href`, requires safe activation for known-selector matches (button, `input type=button` or `role=button`), and rejects elements hidden via `hidden`/`display:none`/`visibility:hidden` or near-zero opacity on the element or a bounded ancestor walk (24 levels). It never submits forms, natively follows links or clicks huge/disabled/covered controls, caps clicks (default 6, max 10), presses Escape once when a click was attempted, waits a bounded settle window and reports labels; page handlers may still navigate or change state, and `overlaysUrlChanged` reports a URL change. Custom consent UI with other labels stays open.
- `capture_webgl_program` hooks `shaderSource`/`attachShader`/`detachShader`/`linkProgram`/`useProgram` (plus supporting shader/program/uniform query hooks) on main-thread `WebGLRenderingContext`/`WebGL2RenderingContext` before page scripts run and returns bounded shader sources deduped by full-source hash (defaults 64 shaders / 32 programs / 20,000 chars per source; hard caps 512 / 256 / 200,000; hook-time memory and aggregate source budgets), program-shader links (detached shaders excluded), snapshot-time uniform names/types/values (≤64 per program), `linked`/`used` flags and canvas labels/sizes. `shadersTruncated`/`programsTruncated` report overflow or source truncation, and `canvasesTruncated` is true when the page has more than 32 canvases. Workers, OffscreenCanvas, iframe realms and WebGPU are not covered; page scripts can detect or replace hooks, so evidence is best-effort and tamperable.
- `probe_page`, `dump_computed` and `capture_webgl_program` accept `publicOnly` to refuse private/loopback/metadata destinations and fail closed if the guard blocks any request; all three require the optional Playwright dependency and return its install hint when the default Playwright/Chromium is missing. Returned URL/error/media fields and URL-like values in computed styles/styles/html/text are redacted (credentials/query/hash stripped and paths remain; `data:` reduced to `data:<mime>`; `srcset` parsed strictly); `includeHtml` returns a bounded redacted `outerHTML`-like serialization.

### Motion cache and hover-census fixes

- `get_motion_dna` now accepts `forceRefresh` as an alias of `recapture` and returns `cached` and `cacheAgeMs` on every response (0 for a fresh capture). Cached rows older than the 90-day TTL or structurally incomplete/malformed (including rows without `censusSummary.gsapRegistryCount`) count as misses and recapture; a malformed cache row no longer fails the lookup.
- `analyze_hover_census` now derives each `:hover` rule's trigger selector (the part before `:hover`) and queries all matching DOM elements instead of only interactive controls, so descendant rules such as `.card:hover .title` hover `.card`. Triggers are deduped and sampled round-robin up to 20 candidates (caps: 120 triggers, 120 scanned nodes, 4 inspected per trigger per turn); candidates are skipped unless visible, non-zero-rect and non-near-zero-opacity (own or ancestor opacity ≤0.05 skipped; ancestor walk bounded at 16 levels). Descendant changes are captured additively as `targets` (≤40 rows per candidate, including hidden/`display:none`/`visibility:hidden`/zero-rect resting baselines that count toward the 40-row cap and are diffed when they become visible; a pure visibility reveal with identical watched props reports all `HOVER_PROPS`); label mismatches never fall back to array index and are skipped, and descendant changes are unioned into `changedProps`. `candidates` reports the labeled trigger count.

### Maintenance

- MCP URL input schemas now use Zod 4's top-level `z.url()` format schema instead of the legacy-style `z.string().url()` chain (identical validation and JSON Schema output, aligned with current Zod docs).

## v1.24.0 - 2026-12-17

### Triage opens with a coding agent

- `awwwards-mcp triage` now offers an arrow-key menu in an interactive terminal — ↑/↓ then Enter, Esc to cancel — with Print only plus each detected Claude Code, Codex or OpenCode on `PATH`. The chosen agent starts with the report path and the `TRIAGE.md` playbook in its first message. The report and a copy of the playbook are written to a timestamped session folder so the exact files handed over stay inspectable.
- Only those three binaries are launched, by absolute path; Windows `.cmd`/`.bat` shims go through `cmd.exe` with quoted arguments, and PowerShell-only shims are ignored. `--json`, `--out` and non-interactive runs never prompt.

### Conditional `<style media>` fidelity (S1)

- `build_project` keeps supported `<style media="…">` conditions through the split: each rule is wrapped in its `@media` query and stays in source order within its shared or per-section bucket, so a conditional override lands after its unconditional base rule in Vite, Astro and Next output.
- Next section markup preserves a `<style>` tag's `media` attribute (other style attributes such as `on*` are still dropped). Nested conditional at-rules keep their combined conditions; `media="all"` and empty values stay unconditional.
- Limits: unsupported unbalanced media-attribute syntax falls back to the legacy unconditional rules; `@import` inside a media-tagged block keeps its own condition when that condition uses `layer()`, `supports()`, `not`/`only`, a comma list or a conflicting media type; stylesheet `<link media>` tags are not folded; anonymous `@layer` blocks stay intact and brace-less at-rules (`@layer a, b;`) or quoted braces are preserved. New fixture `test/fixtures/build-project/media-rebuild.html` / `media-rehost.html` with Vite rendered parity on both sides of a 700px breakpoint.

### Parser-drift probe stops reporting false health

- `scripts/parser-drift-probe.mjs` and `scripts/doctor.mjs` now send the same identifying `awwwards-mcp/<version> (+repo)` User-Agent as the runtime client instead of the legacy browser-impersonating header that Awwwards answers with 403.
- An inconclusive blocked fetch exits 2 (not 0). The workflow summary states OK / DRIFT / FETCH-FAIL (INCONCLUSIVE), fails the job when anchors were not verified, opens the tracking issue only on real drift, keeps an open issue open on a blocked run, and closes it only on a verified healthy run.

### Evidence-tool fixes

- `analyze_accessibility` reads a style rule's own declarations even when Chrome exposes `cssRules` on it (CSS nesting), so `outlineRuleCount` is no longer always 0. `headings.multipleH1` keeps its numeric h1 count for compatibility, the count is also available as `headings.h1Count`, and the new boolean `headings.hasMultipleH1` reports the finding.
- `analyze_hover_census` guards each stylesheet, so one cross-origin sheet no longer ends the hover-rule walk; `skippedSheets` reports how many were unreadable.
- `analyze_images` measures `oversized` against the capture's `devicePixelRatio`, so a correct 3x asset on a phone is no longer flagged.
- `analyze_page_structure`'s mobile responsive pass measures a control inside a label by the label's hit area, not the 16px input box.
- `audit_url`'s animated-property rule reports only properties an animation or transition actually drives; static declarations no longer produce tier findings.

### Fixes and maintenance

- Added `funding.json` at the repository root for FLOSS/fund (schema-valid v1.1.0 manifest with five funding plans; 10 tags).
- Updated the dev dependency `vite` from 8.3.5 to 8.4.4 to clear the critical development-server RCE advisory (published runtime is unaffected).
- README skills pairing updated to `1.24.0` + `skills-v2026.12.05`, noting no MCP surface change.

The MCP surface is unchanged: **42 full / 14 core / 15 v2** (**46 / 14 / 16** with `AWWWARDS_MCP_ATLAS=1`). No tool names or inputs change; `analyze_accessibility` adds `headings.h1Count` and boolean `headings.hasMultipleH1` while `headings.multipleH1` keeps its numeric count, and `analyze_hover_census` adds `skippedSheets`.

## v1.23.0 - 2026-12-05

### Local triage report

- New `awwwards-mcp triage` (and `npm run triage` in a checkout) prints a local support report and exits without starting the stdio server: package version, Node/OS/arch, install kind (npx, global, local, unknown), profile flags, cache location and FTS5 availability, site and cached-detail counts, index success/error/lock/freshness, the doctor checks and recent redacted error lines when logs exist.
- `--json` emits the same report for machines and `--out <file>` writes exactly the bytes printed, with owner-only permissions on POSIX when it overwrites an existing file. Unsupported arguments print usage and exit 2.
- Local only: nothing is uploaded and no live probe runs. Network, parser-drift, Chromium and boot checks are reported as `skipped` with the reason. `AWWWARDS_MCP_DATABASE_URL` is reduced to `host:port` (or `present (host unavailable)`); unrecognised error text is replaced by a fixed label rather than echoed.
- A failed collection still produces a minimal report with a failing `report` check and exits 0. `TRIAGE.md` ships as an agent playbook, the bug report form requires reviewed triage output (or "unavailable"), and the README links both.

### Shared index for teams on Postgres

- New `AWWWARDS_MCP_DATABASE_URL` (`postgres://` or `postgresql://`) makes `search_sites` and `get_index_status` read one shared Postgres index. Invalid, host-less or credential-bearing values are rejected at startup without echoing them, the local auto-crawl is skipped, and there is no silent fallback to SQLite.
- `awwwards-index --publish` and `--publish-only` copy a completed local index in one transaction (500-row batches), refuse a partial, failed or locked crawl with exit 2, and create the read-only schema first. Publish diagnostics name the host only.
- `get_index_status` gains `backend` (`sqlite`/`postgres`) and `databaseHost` (`host:port` or `null`); every other field keeps its order and meaning. The 1.x schema treats both as optional, the v2 status branch requires them.
- Adapter hardening: idle pool errors are handled instead of killing the stdio server, a missing table points at `--publish`, a NULL or nonnumeric `fetched_at` is treated as stale, malformed metadata JSON maps to `INDEX_BACKEND_UNAVAILABLE`, and nullable text/array columns map to empty values.
- Documented limits: Postgres `english` drops stopwords that FTS5 indexes and ranks with `ts_rank` rather than BM25, so a limit-bounded query can return a different subset; freshness boundaries match SQLite. A parity suite runs only when `AWWWARDS_TEST_DATABASE_URL` points at a disposable database.
- `pg` is the only new runtime dependency. It is imported lazily, so a default install never loads it.

### Benchmark history

- `npm run bench:history` records Atlas search benchmark summaries in Postgres (Neon's serverless driver) when `DATABASE_URL` is set, and validates its flags before touching the database.

### Fixes and maintenance

- `pack:smoke` spawns absolute executables directly on Windows; a Node install under `C:\Program Files` no longer breaks the layout probe.
- CI classifies documentation-only pull requests against the fetched base ref, fails closed on a failed or empty diff, treats renames and `.gitattributes` as code, and allows only documentation that does not ship. `test (22)` and `test (24)` still report on every pull request.
- README credits past.dev with a local icon, and CONTRIBUTING documents issue triage states, Agent Briefs and out-of-scope decisions.

The MCP surface is unchanged: **42 full / 14 core / 15 v2** (**46 / 14 / 16** with `AWWWARDS_MCP_ATLAS=1`). No tool names, inputs or outputs change apart from the two additive `get_index_status` fields.

## v1.22.1 - 2026-11-28

### Requests identify as Awwwards MCP

- Every outgoing request now sends `awwwards-mcp/<version> (+https://github.com/INSANE0777/Awwwards-mcp)` instead of the browser-masquerading User-Agent, and the version comes from the installed `package.json`. Awwwards answered HTTP 403 for the old header on the website listing and Annual Awards pages, so those requests failed on 1.22.0.
- No tool names, schemas, inputs or outputs change; this is a request-identity hotfix only.

## v1.22.0 - 2026-11-23

### Reference shortlist

- New `shortlist_references` (full and core, never v2): turns a rebuild brief and 1-6 structured criteria into up to 5 Awwwards references labelled `recommend` or `consider` (`limit` 3-5). Candidates that fail a hard constraint are listed separately under `excluded` with a reason and do not count toward the limit. Each criterion needs `query` or `tags`; `targetStack` is an annotation (`same`/`compatible`/`unknown`), not a filter. An explicit seed with no criterion surfacers never covers a `must`; coverage comes from discovery hits, and a seed also surfaced by a criterion can cover it. `must` criteria are coverage requirements, not a per-candidate pass. Status describes the returned list after `limit`: `ok` only when every `must` criterion is covered by a `recommend` in that list; `partial` when a `must` criterion has only `consider`; `inconclusive` when a `must` criterion is uncovered, when no candidates are returned, or when all candidates were excluded. Precedence: if any `must` criterion is uncovered the result is `inconclusive`, even when another `must` criterion has only `consider`; `partial` requires every `must` criterion to have at least a `consider` and at least one `must` criterion to have no `recommend`. With no `must` criteria, `ok` needs at least one `recommend`, consider-only is `partial`, and an empty or all-excluded list is `inconclusive`. A covering `recommend` dropped by `limit` can change the status; the dossier reflects the returned list. Unknown evidence on a non-required candidate does not by itself change the status and stays listed per candidate.
- Honesty limits: criteria are discovery queries - coverage means a returned candidate was surfaced by that criterion, not that a measured property matches it. `motionBudget` is a ceiling only; there is no minimum-motion or semantic-fit filter, and `targetStack` is annotation-only; it never filters (`compatible` means a different but known framework, not rebuild compatibility). A `minimal` motion result is displayed as `none measured` and carries `motion-unmeasured`: only ScrollTrigger globals, scrubs and pins are scanned. `status` measures criterion coverage, not creative fitness; the reasons and per-candidate evidence (including `motionLevel`) are the fitness signal for the reviewer. Motion DNA cache reuse is desktop-only for the shortlist; mobile always captures fresh DNA and does not read or write that cache.
- The dossier is local: `shortlist.md`, an offline `shortlist.html`, `shortlist.json`, `reference-decision.json` and an `assets/` directory when thumbnails or screenshots were written (thumbnails plus full-page or viewport shots), under an absolute `outDir`. `shortlist.json` carries artifact paths; `reference-decision.json` is a blank review template (`decision: null`), never overwritten on rerun, with proposals at `reference-decision.new.json` / `.new-N.json`. A viewport-only shot is recorded with a `screenshot-viewport` limitation, and accessibility stays `unknown` unless the host injects an accessibility peer (the shipped CLI does not). The tool probes live Awwwards sites and optionally uses Playwright for structure, motion and screenshot evidence. There is no taste score, no auto-pick, no hosted board and no telemetry.
- Constraint semantics: `allow3d:"none"` excludes only a recognized 3D library; a page whose only 3D signal is a canvas scroll mode or raw WebGL comes back as `consider` with a 3D-unverified reason (`3d-unverified` in unknowns for raw WebGL), never claimed 3D-free. `motionBudget` is a real ceiling: `minimal` excludes any measured ScrollTrigger, scrub or pin; `scroll` allows triggers/scrubs but not pins; `expressive` allows pins.
- v1-only: v2 stays at 15 tools (16 with Atlas) and has no shortlist branch. Surfaces move to **42 full / 14 core / 15 v2** with the flag off and **46 / 14 / 16** with `AWWWARDS_MCP_ATLAS=1`. `build_project` is no longer the only local-write tool: it writes the generated project, and `shortlist_references` writes its dossier to `outDir`.
- Explicit limits: adoption unproven (no team study yet), browser evidence is optional and stays unknown/partial when Playwright is absent, and Atlas, F9 and W2 are unchanged.
### 3D rebuild dossier (opt-in)

- `capture_scene_3d` `op:"capture"` gains opt-in `emit:"dossier"`. It writes a `scene-evidence-v2` dossier (also copied to `evidence-v2.json`) with a conservative R1-R4 classification and reasons, runtime/renderer evidence, the reachable Three graph, per-stop keyframes (camera, bounded transforms, SHA-256 of the canvas PNG), a metadata-only asset inventory with `license:"unknown"`, bounded shader refs with `engine-stock`/`custom` origin, coverage/blind spots and a `dossier.md` operator summary. A dossier takes 2-24 stops from `samplePoints`, or 2-10 from `checkpoints`; `clock` is recorded only by dossiers (`"real"` is accepted and ignored on v1), and `virtual` requires the dossier.
- `verify_build.scene3d` accepts a scene-evidence-v2 dossier, replays its 2-24 stops 1:1 and passes through `referenceClass`/`blindSpots`; keyframes are parity-checked metadata (`{requested, compared}`), not replayed camera/transforms, and the pixel verdict still never certifies the classification. `capture_scene_3d` `op:"download_assets"` (and `capture_page` `kind:"scene"`) reads a scene-evidence-v2 inventory unchanged. Typed guards accept both pack ids while validating keyframe/checkpoint parity and the scene-evidence-v2 coverage block before any browser work.
- Evidence only: `capturePasses` still returns `passes: unavailable` in 1.22 (no fake pass DAG); `captureShaders`/`maxDrawCalls` are accepted for forward compatibility and not captured yet; workers are not inspected, `OffscreenCanvas` is not inspected; the renderer API is not probed, so `renderer.api` is usually unknown; static replay and `build_project` replay are not included.
- This feature adds no tools, dependencies or counts. The combined surface is 42/14/15 (46/14/16 with Atlas).

## v1.21.1 - 2026-11-20

### Auto-update actually runs

- Windows background self-update now passes `windowsVerbatimArguments: true`, so `cmd.exe` reaches `npm.cmd` instead of exiting 1 before npm runs. The old spawn failed silently while the notice claimed an install was in progress.
- The launch notice appears after the child spawns. Startup failures and non-zero exits report the manual `npm install -g` fallback.
- macOS and Linux prefer the `npm` next to the running `node` and put that directory first on the child's `PATH`, keeping the system default when `PATH` is unset; this covers GUI-launched agents with a minimal PATH and npm's `#!/usr/bin/env node` shebang.
- Concurrent startups reserve one opt-in attempt per canonical version through an exclusive claim file, so a midnight boundary or a paused process cannot launch the same npm target twice. Build metadata does not create a second claim. Claims survive registry-cache refreshes, including opt-out refreshes, and subsequent startups report an existing reservation or an unavailable cache. A failed launch consumes that version's reservation.
- Successful registry refreshes renew the 24-hour cache independently of the launch outcome, with a bounded retry when Windows briefly blocks replacing the state file; the previous valid state is kept if the block persists. Fresh and cached versions must be valid SemVer before they can appear in a notice or install command. A sibling `npm` is used only when it is a regular executable file; on Windows the fallback is an `npm.cmd` resolved from absolute `PATH` entries only, never the working directory, and no launch is attempted when none exists.
- Background self-update still updates the global npm copy only; `npx` and local project installs must be updated themselves.

## v1.21.0 - 2026-11-18

### Discarded output is a tool error

- Every tool result whose full serialized size (text, inline images, `structuredContent` and `_meta`) exceeds `AWWWARDS_MCP_MAX_RESPONSE_BYTES` is now replaced by `isError: true` with only the fixed `{truncated:true, tool, bytes, limit, note}` text notice. No `structuredContent`, image, arbitrary payload key or original `_meta` survives, including for otherwise successful unstructured results that previously looked like a success.
- Serialization failures (circular references, `BigInt`, unrepresentable values) now throw `Tool result could not be serialized.` instead of being measured as zero bytes; payload contents are not embedded in the error.
- The default 32,000,000-byte limit is unchanged, and under-budget successes keep their exact value; only discarded output becomes an error. The recovery notice is a fixed envelope of about 200 bytes (at most 1 KiB for every registered tool name), so a deliberately tiny configured limit can still return a slightly larger error result. Consumers that previously treated `truncated:true` as a successful partial answer must now handle a tool error.

### Conservative structure diagnosis

- `analyze_page_structure` and the shared scan/pre-scroll path add optional `scrollMode` (`document`, `element`, `virtual` or `canvas`), `virtualRoot` and `note` fields. Document scrolling takes priority, then a real overflow root, then a bounded virtual-layout inference: a wide wrapper at least 0.6 of body width and taller than the viewport plus 100 px, with hidden, fixed/overlay and clipped candidates rejected. `virtualRoot` is a diagnostic label, never a replay selector, and is not written into `scrollRoot`.
- Virtual content offsets are zero-based by subtracting the translated wrapper's top for its own subtree; fixed chrome and siblings outside it stay viewport-anchored. A visible canvas covering at least 80% of the viewport is reported as `canvas` only when no taller supported layout exists; the note says DOM bands cannot describe the canvas and points to the motion/scene tools. A hidden, transparent or small clipped canvas does not qualify, and a mixed DOM/canvas page makes no "no DOM content" claim.
- Attach mode remains read-only: it receives the same additive diagnosis and never navigates, scrolls, clicks or creates tabs. Existing scans without the new fields remain readable. The virtual height (`virtualHeight`) is an internal diagnostic on the pre-scroll helper, not a field in public tool output, and does not promise full-page screenshots, census replay, Atlas checkpoint coverage or scene scroll fidelity. Atlas does not scroll a transform-virtual wrapper: it still captures one viewport on such pages and adds no checkpoints for the virtual content. A capture that reports `complete` means every requested viewport completed, not that the full virtual canvas was covered. Deterministic scroll-root identity for duplicated or changed `tag.class` roots remains deferred, and an ambiguous root still refuses screenshot binding instead of guessing.

### Safe document attributes during conversion

- Next rehost and reconstructed layout output now preserves the opening `html` attributes `lang`, `dir`, `class`, `id`, `style` and `data-*`, and the opening `body` attributes `lang`, `dir`, `class`, `id`, `style`, `data-*` and `aria-*`. Existing Vite/Astro native rehost preservation is unchanged, and an absent `lang` still falls back to `en`.
- The allowlist is intentional: inline `on*` handlers, executable expressions and arbitrary document attributes are not copied or turned into React callbacks. Inline styles are converted to JSX style objects and `class` to `className`; conditional `<style media>` fidelity (S1) and `base`/`noscript` replay remain out of scope.
- CR fidelity: an entity `&#13;` reads as LF without JavaScript and the generated Next layout restores it from a one-line inline script (first head child for `html` attributes, first body child for `body` attributes), while a literal CR/CRLF is newline-normalized like the browser and stays LF.
- One runtime dependency is added for browser-faithful attribute values: `entities@9.0.0`, exact-pinned, with no transitive dependencies, used only for HTML attribute entity decoding. No other dependency is added.

### Atlas: proven nonvisual sections are excluded

- Fresh Atlas sections are marked nonvisual in supported cases where an ancestor proves they cannot paint: a hidden ancestor, zero-opacity chain, empty legacy `clip`/`clip-path` or ancestor overflow clipped to zero area, instead of relying only on a positive bounding rectangle. This is not a universal non-paint proof; the clip/transform residual below still applies. Normal below-fold sections still survive initial discovery and become observable at a checkpoint; the initial viewport is never a requirement. Fixed-overlay exclusion, scroll-root labels, checkpoint matching, screenshot validation and classification rules are unchanged. Fixed-overlay exclusion stays strict: a page whose visible sections all sit under fixed ancestors (a desktop-window app shell) has no document-flow region, so its capture ends in `NO_SECTION_REGIONS` with component evidence and no published sections. The fixed-shell landing page is such a page. Qualification uses the separate owned document-flow fixture at `https://awwwards-mcp.vercel.app/qualification-fixture/`, which is public, robots-allowed and built for a positive capture.
- The decision affects fresh scans only. Existing stored captures and packs remain readable as historical evidence with their original identities; no bulk recapture or rewrite is performed. Because `scan.ts` is fingerprinted by F9, the classifier fingerprint changes and a future qualifying corpus must use fresh provenance.

### Protocol, distribution and documentation

- `npm run protocol:smoke` now compares both eras (`2025-06-18` initialize and `2026-07-28` discover) against a pinned 1.20 compatibility catalog for `full`, `core` and `v2` with Atlas off and on: exact counts 41/13/15 and 45/13/16, unique names, deterministic ordering, annotation hints and advertised output-schema presence. Modern `server/discover` must carry `resultType: "complete"` and the cacheable fields `ttlMs`/`cacheScope`; modern tool results must carry `resultType: "complete"`, and legacy responses must not carry these modern-only fields.
- The smoke exercises M1 through actual stdio: a seeded over-budget call per era returns `isError` with the fixed notice and no structured content, a schema-bearing success must satisfy its advertised JSON schema subset (type, properties, required, items, enum, `anyOf`/`oneOf`/`allOf`, local `$ref`) and match its text fallback (core drives one real `verify_build` pair, so `protocol:smoke` requires Chromium), tool errors carry no structured success, and missing or truncated content cannot pass as success. A non-default candidate CLI path is honoured; a missing or failing candidate fails the run instead of silently testing `dist/cli.js`. Cancellation still waits beyond the cancelled operation's own deadline and proves a later call works. Tasks and progress notifications are not advertised.
- CI and the release workflow build once before `npm test` (the protocol-catalog tests spawn `dist/cli.js`), every matrix row including Ubuntu 22.04/Node 22 installs Chromium and proves it launches before any test, both `AWWWARDS_CHROMIUM_SMOKE=1` and `AWWARDS_CHROMIUM_SMOKE=1` are set, and both the `*.chromium.test.ts` suites inside `npm test` and the separate `*.smoke.ts` suite via `npm run test:browser` run. CI runs the protocol smoke with Atlas off; the release workflow runs it with Atlas off and on, after the build. Same-tarball qualification and the evidence gate are unchanged; qualification targets the owned document-flow fixture described below. A missing Chromium fails the required suites; a genuinely unsupported WebGL comparison remains inconclusive rather than a fabricated pass.
- The approved qualification fixture is the owned, public, robots-allowed document-flow page at `https://awwwards-mcp.vercel.app/qualification-fixture/`, with visible sections, ordinary controls and no authentication or personal data. The compiled-in URL, release workflow and docs all point at it; the fixed-shell landing page is retained only as a negative capture case.
- README pairing is pinned to `awwwards-mcp@1.21.0` + [`skills-v2026.11.16`](https://github.com/INSANE0777/awwwards-skills/tree/skills-v2026.11.16). The tag exists independently. A manual check on 2026-11-18 confirmed the nine routing copies are byte-identical to this package's `test/fixtures/v2-routing.md`, the skills structural validator passes, and the 1.21 tool catalog is unchanged from 1.20. This is not an automated cross-repo test. No external skills repository or website was edited, tagged or deployed.

### Known limitations

- F9 held-out component precision remains **UNMET**; no qualifying human-labeled corpus exists and `--require-pass` has not passed. Candidate and inferred labels remain candidate-only.
- W2 remains **INCOMPLETE / PENDING**; the live visual-usefulness and human rights review has not been performed.
- Full installed qualification requires the owned document-flow fixture at `https://awwwards-mcp.vercel.app/qualification-fixture/`. The fixed-shell landing page remains a useful negative case: its capture correctly ends in `NO_SECTION_REGIONS` with component evidence and no published sections. INCOMPLETE (exit 2) applies only to offline or `--no-browser` runs. Do not use a stale `.qualification/installed-report.json` from an earlier run as release evidence; only a report from the current harness against the exact tarball bytes counts.
- Atlas remains experimental and off by default (`AWWWARDS_MCP_ATLAS=1`). The Three.js and Spector adapters remain experimental; `verify_build.scene3d` stays stable with its cropped-canvas-only contract.
- S1 conditional CSS fidelity and S2 Atlas capture progress are not included. No MCP Tasks, durable jobs or progress notifications are advertised.
- The virtual-scroll diagnosis is bounded heuristic evidence, not a working-controller proof; the historical ambiguous scroll root still yields `SCROLL_ROOT_UNKNOWN` with no screenshot invented.
- Section visibility follows the final M4 proof set: transform, scale, rotate, translate and zoom anywhere in the ancestor chain are resolved before any client-space intersection; rect-only inset/overflow clipping uses fractional layout boxes, never integer-rounded offsets; an `overflow:hidden` box whose content actually overflows is treated as scroll-reachable and retained; a section that a nearer scroll container can move through a clip box is retained; exhausting the 400-descendant visibility budget retains the section as unknown; `overflow:clip` honors `overflow-clip-margin` only when unscaled, and a scaled margin is retained; and canvas dominance needs a visible canvas covering at least 80% of the viewport after its own and ancestor inset/overflow clipping. Ancestor inspection is capped at 64 ancestors in the Atlas section scan and 100 in the structure/canvas path; beyond the cap no deeper ancestor is inspected. Transformed geometry is only decided by scale-invariant proofs (zero-radius shapes and percentage insets that already consume the box); other transformed insets are retained. Under no transform the exact fractional box decides, so over-retention is the common failure mode but not an absolute one. Polygon/path/url clip shapes are never proofs of emptiness. A zero-area verdict remains evidence from these supported rules, not a universal non-paint proof.

## v1.20.0 - 2026-11-16

### Artifact-bound release qualification

- `npm run qualify:installed` accepts `--tarball <packed.tgz>`: the supplied tarball is hashed (SHA-256 and npm SHA-512 integrity), installed from that exact path without rebuilding or repacking, and the reported package name/version are read back from the installed tree instead of checkout metadata.
- Added `scripts/qualify/gate.mjs`, which refuses a qualification report unless it is a full-scope run against the approved fixture, was produced by the current harness version and is bound to the exact tarball bytes — including the registry integrity when gating an already-published version. Its required-check inventory is compiled in, so a report cannot shrink its own gate by omitting checks.
- The release workflow now packs once and carries that artifact through verification, installed qualification, the evidence gate and `npm publish`; a qualification gate must pass against the same path before publication, and qualification evidence is uploaded on every outcome.

### Evidence-pack exporter compatibility

- Exporter version 2 adds the missing-motion omission (`motion: NOT_CAPTURED`), which v1 packs never recorded. Packs are now validated and re-rendered with the rules of the exporter that produced them: `atlas-exporter-1` packs from 1.19.0 keep their pack identity and stay adoptable, while unsupported exporter versions fail closed instead of being guessed.

### F9 provenance controls (experimental)

- `atlas-heldout-review attest-components` writes a versioned `provenance.json` binding each page's full review, blind review and labels, the corpus hash, declared type population, dataset split, reviewer/controller attestations and human-vs-model provenance. It also pins the classifier fingerprint recorded at collection and the current classifier source hashes (`components`, `vocabulary`, `collector`, `scan`), so recapture, relabeling, a changed page set, a changed classifier, blind-file tampering or a blind file exposing predictions invalidates the attestation.
- `score-components` and `score-components-corpus` gained `--provenance` and `--require-pass`, with pinned exits: 3 for a numerical `fail`/`insufficient` with qualifying evidence, 4 for absent/stale/non-human provenance, 1 for invalid input, 2 for usage. `report.gate` (numerical) and `report.provenance.qualifying` (human evidence) remain separate facts; a strict pass needs both. Score-only behavior is unchanged.

### Protocol and distribution checks

- The protocol smoke now covers both MCP eras (`2025-06-18` initialize and `2026-07-28` discover) across every profile (`full`, `core`, `v2`, Atlas on and off), asserting negotiated versions, per-profile surface counts, branch and output-schema behavior, `structuredContent`, and typed failures against an isolated seeded cache.
- Install/distribution audit and doc corrections: the release documentation no longer claims zero egress at startup (the CLI may refresh the index and check npm for updates), and it now documents tarball qualification, `--mode pack`, `--integrity` and the INCOMPLETE `offline-installed` scope.

### Scene verify gate promoted to stable

- `verify_build.scene3d` is stable and opt-in. New regression evidence covers a style-only page shell (canvas comparison ignores surrounding HTML/CSS), three consecutive runs of one build (all comparable, zero changed pixels), and a real WebGL pair (identical build within tolerance, perturbed fragment colour outside tolerance). No thresholds, fields, tool surface or default behavior changed; the Three.js and Spector adapters remain experimental.

### Known limitations

- The W2 live pilot is **INCOMPLETE**: component-only coverage, 1x1 sr-only sections, and human review still pending.
- F9 held-out component precision remains **UNMET** pending a qualifying human corpus that passes `--require-pass`.
- Atlas remains experimental and off by default (`AWWWARDS_MCP_ATLAS=1` to enable).
- The Three.js and Spector adapters remain experimental; `verify_build.scene3d` is stable as of this release.
- The last full test run excluded the Chromium browser tests (`*.chromium.test.ts`).

## v1.19.0 - 2026-11-11

### Atlas Phase 6 (experimental, opt-in)

- Added four opt-in MCP tools behind `AWWWARDS_MCP_ATLAS=1`: `search_atlas`, `get_atlas`, `capture_atlas` and `export_evidence_pack`, plus v2 branches `search_references: sections/components`, `get_reference: atlas_region/atlas_highlight/atlas_taxonomy`, `get_index: atlas_status`, `capture_page: atlas` and the 16th v2 tool `export_evidence_pack`.
- Flag off remains **41 full / 13 core / 15 v2**; flag on is **45 full / 13 core / 16 v2**. Core stays 13 and no tool is registered twice.
- Added `awwwards-index --atlas import|capture|reindex|verify|prune`. Argument and flag checks run before cache construction; prune is dry-run by default and protects active, pinned, running, young and unsafe evidence. `verify` is read-only and creates no cache, database or WAL/SHM sidecar.
- Added the operator guide in `ATLAS.md` and Atlas sections in `README.md`: scopes, evidence modes, rights, unknowns, CLI, error codes and limitations.
- Added a packed-install qualification harness (`npm run qualify:installed`) covering surfaces, protocol discovery, branch schemas, annotations, CLI behavior, packaging, real Chromium and isolated temp caches.
- Atlas remains off by default. The held-out component precision gate (F9) is still unmet, and offline qualification reports INCOMPLETE because a positive Atlas capture requires a permitted public fixture.
- Hardened Atlas capture reuse, read-only verify, artifact provenance, robots unavailability versus denial, deadline propagation, cancellation and evidence-pack publication.

### Scene capture promoted to stable

- Passive `capture_scene_3d` capture and `download_assets` are now stable features rather than experimental. The Three.js and Spector adapters and the `verify_build.scene3d` gate remain experimental and opt-in.

## v1.18.0 - 2026-11-04

### DESIGN.md skill and guarded public capture

- Added `publicOnly` to `capture_live_site`, `capture_component`, `export_design_tokens` and `analyze_page_structure` (and their v2 branches). It refuses private/loopback/metadata/reserved IPv4 and IPv6 destinations before launch and routes every browser request through the existing pinned public-address proxy.
- `publicOnly` also refuses CDP attachment and blocks non-proxied WebRTC UDP; a blocked redirect or subresource fails the call instead of returning evidence from a half-loaded page.
- Token, structure and component outputs now include bounded capture provenance: requested-URL hash, redacted actual final URL, capture time, viewport, settle policy and extractor version. Existing result fields stay compatible.
- New `awwwards-design-md` skill in **https://github.com/INSANE0777/awwwards-skills** builds a cited DESIGN.md plus `design-evidence.json` for one public URL. It composes existing tools; it is not a new MCP tool and does not claim official brand systems or recovered source tokens.

### Element search and corpus disclosure

- `search_elements` applies category and stack filters **before** the limit in both FTS and recent paths, so matches beyond the old 100/200 candidate windows are returned.
- Stack filters match decoded `builtWith` names (not JSON text), preserve BM25 ordering, treat `%`, `_` and `\` literally, and keep an empty term matching-all.
- `get_index_status`/`get_index_stats` expose `elements.corpus`: gallery vs site records, categorized/uncategorized, stack evidence, oldest/newest capture times and a local-subset note.
- Element timestamps are normalized to milliseconds; new site-derived records write milliseconds.

### Verification diagnostics and typed outputs

- `verify_build` reports `bands.diagnostics`: matched pairs, reference-only, build-only, match reason, indices, order changes, height delta and background changes. Score, weights, verdict and existing label arrays are unchanged.
- Full and compact `verify_build` output schemas; successful calls return the unchanged JSON text plus `structuredContent`. Errors and truncation carry no structured success.
- `create_design_brief` gained a strict output schema, byte-identical Markdown text and matching `structuredContent`.

### Scene cancellation

- MCP cancellation now reaches scene capture, asset download and scene verification on 1.x and v2.
- Cancelled captures remove late published packs, restore previously saved assets, close browser/proxy resources, abort queued downloads and stop verification replay from resuming after disposal.

### Distribution and release evidence

- Added `server.json` and `mcpName` for the official MCP registry, with a release gate for name, version, package and schema URL.
- Added a protocol smoke covering legacy `2025-06-18` and modern `2026-07-28` initialization on every CI platform.
- Added a provisional 10k-site benchmark baseline and a documented p90 comparison rule.

## v1.17.1 - 2026-11-03

### Skills now install separately

- The bundled `skills/` tree, its `_memory` registry and `scripts/skill-memory.mjs` have moved to **https://github.com/INSANE0777/awwwards-skills**. They are no longer part of this repository or its npm tarball.
- The old `node_modules/awwwards-mcp/skills` copy workflow is gone. Install with:
  ```bash
  npx skills add INSANE0777/awwwards-skills
  ```
- MCP surfaces are unchanged: **41 full / 13 core / 15 v2**; tools, schemas, executable names and dependencies are unchanged.

### Tooling

- Fixed the packaged browser smoke to expect the current 41-tool default surface.

## v1.17.0 - 2026-11-03

### Index output contracts

- `get_index_status`, `get_index_stats` and the v2 `get_index` status/stats branches now advertise output schemas and return matching `structuredContent` while keeping their text output unchanged. Only these pilot tools advertise schemas; the rest of the surface does not.
- The response byte budget now counts the full serialized result, including `structuredContent`; truncation drops the structured payload instead of letting it bypass the limit.

### Search and taxonomy

- Cached and freshly fetched site searches now use the same FTS query, including after partial top-ups; punctuation is tokenized (`next.js` -> `next` + `js`) rather than joined.
- Tag and technology facets use canonical equality after one normalization path, so `react` no longer matches React Native.
- Legacy taxonomy caches without technologies refresh once on read, with a one-hour backoff and coalesced concurrent reads; a partial parse keeps cached filters/colors and reports `taxonomyStale`.
- Verification keeps full band labels and aligns motion-registry discovery with the census.

### Maintenance and tooling

- Parser-drift CI no longer commits, rebases or pushes to `main`; it keeps artifacts and issue reporting with read-only contents.
- CI covers Ubuntu Node 22/24, Windows 24 and macOS 15 (arm64), plus an isolated real-Chromium smoke. Windows runs with bounded workers.
- Added local-only v2 adoption and performance benchmarks (`scripts/v2-eval.mjs`, `npm run perf:bench`) with fail-closed egress guards.
- `spectorjs@0.9.33` is an optional dependency for the opt-in scene capture adapter.

### Scene3d hardening (review fixes)

- The scene3d verification deadline is now computed from the schedule it replays: sum of checkpoint waits + 10 s acquisition/comparison headroom, floored at 15 s and capped at 45 s (10 x 2000 ms waits => 30 s). It is raised once the pack is read and still measured from run start; a test-only explicit override is never extended or capped.
- A requested `scene3d` preflights the reference and build URLs on one shared DNS/private-IP guard before any legacy structure/scroll/hover scan, and the legacy acquisitions plus the static HTML read run behind its loopback proxy. A private, loopback or non-http(s) URL is refused with zero requests and an unavailable report; the legacy `overall`/`verdict` never change.
- `capture_scene_3d` and `verify_build` tag the chosen canvas with a per-run random marker and refuse duplicate or pre-marked decoys instead of guessing which canvas was selected (`marker-not-unique`).
- `build_pose_stub` dedupes same-index frame requests and discards stale texture completions, so a scrub tick cannot overwrite the newest frame with an older decode.
- `build_scene_stub` extracts frame basenames across both Windows `\` and POSIX `/` separators, so an exported pack builds the same scene.json on either host.

### Pose viewer fix (phase 0)

- `build_pose_stub` now calls `renderer.render` after texture load, camera updates and resize, so the generated viewer shows its first frame without waiting for a scroll event; `pagehide` disposes geometry, material, texture and renderer. Generated comments label the camera anchors as synthesized guidance: `pose-grid-v1` carries frames and scroll ratios, not camera transforms.

### Passive scene evidence (phase 1, full profile 39 → 40)

- New `capture_scene_3d` (full profile only) writes a `scene-evidence-v1` pack under `<cache>/scene-captures/<captureId>/`: up to 10 checkpoint viewport + clipped-canvas PNG frames, scroll/canvas/DPR/pointer measurements, each checkpoint's post-screenshot `stable`/`stabilityReason` flag, passive framework hints and up to 200 redacted response resources. It downloads no assets during capture; without adapters it recovers no scene graph, camera, controls, shaders or geometry, and `coverage.capabilities` says so explicitly. It cannot detect a WebGL context loss on the reference page. Loopback/link-local/private/metadata/reserved hosts are refused; a loopback proxy set on the browser before any page exists validates every connection, including redirect hops and popup requests, and dials only the resolved address. It is not a general firewall for Chromium's own traffic. Service workers are blocked.
- `capture_scene_3d` is a strict discriminated request: `{request:{op:"capture",...}}` or `{request:{op:"download_assets",...}}`. Each inventory row stores an `assetId` and either a fetchable internal URL (only when the observed URL has no query, fragment or credentials) or a skip reason.
- v2 `capture_page` gains `kind:"scene"` with `op:"capture"` / `op:"download_assets"` dispatching to the same handlers; the v2 surface stays at 15 tools and the full profile stays at 40.

### Licensed asset downloads and offline scene stub (phase 2, full profile 40 → 41)

- `capture_scene_3d` `op:"download_assets"` fetches up to 32 `assetId`s from one capture. `rights.basis` (`owned`/`licensed`/`permission`) and `rights.evidence` are mandatory because downloading is a licensing decision, are recorded with a timestamp in `provenance.json`, and are not verified by the server. It reads only that capture's evidence inventory, fetches with direct Node http(s) at 1 request/s (concurrency 1, manual redirects ≤5, every hop DNS-validated and private/reserved addresses refused, connection pinned to the validated address), caps at 16 MiB/file and 64 MiB/run with 15s body and 120s overall deadlines, writes original bytes atomically with SHA-256 and a MIME/magic-validated extension, and returns a compact `scene-assets-v1` summary (no inline bodies). No crawling, URL guessing, source maps or credentials.
- New `build_scene_stub` (full profile only) turns one `scene-evidence-v1` pack plus up to 32 local `assetBindings` into a deterministic Vite + Three.js project: `package.json` (pinned three 0.160.0 + vite), `index.html`, `src/main.js` (resize, reduced-motion static render, `GLTFLoader` for a bound glb/gltf, texture loading, a labelled placeholder plane when no model or supported adapter mesh exists, pagehide disposal, load-failure message), `scene.json` (bindings + frame references) and a provenance README. It validates the pack (regular file ≤2 MiB, inside `scene-captures` or explicitly exported) and every binding (observed non-script/shader `resourceId`, regular non-symlink file ≤64 MiB, allowed extension, no traversal or duplicates), then returns `files`, `assetCopies` to `public/assets/<assetId>.<ext>`, `unresolved`, `authoredDefaults` and `mode` (`reconstructed-subset` with a model binding or a supported adapter mesh, else `placeholder`). Strictly offline: no fetch, install, directory write or captured-code execution.
- v2 `build_motion` gains `kind:"scene_stub"` dispatching to the same handler; the v2 surface stays at 15 tools and the core profile stays at 13.

### Opt-in scene3d verification (phase 3, no new tool; full stays 41, core 13, v2 15)

- `verify_build` accepts optional `scene3d: {referenceCaptureId, buildSelector, tolerances?}`. It replays the reference `capture_scene_3d` pack's checkpoints against the build's `<canvas>` in a fresh browser: same viewport, canvas backing size/DPR, measured scroll position, optional pointer and settle wait. Reference checkpoints must be stable: `capture_scene_3d` records `stable`/`stabilityReason` from a post-screenshot re-probe, `stable:false` is rejected with that reason, and legacy packs without `stable` remain accepted. Capture cannot detect a reference-side WebGL context loss. It compares the clipped canvas PNGs pixel-by-pixel and returns a separate `scene3d` block with `status` (`comparable`/`inconclusive`), `verdict` (`within-tolerance`/`outside-tolerance`/`inconclusive`), per-checkpoint metrics/reasons, `coverage` and `limitations`. The legacy `overall`/`verdict` are unchanged and never certify a canvas; a gate failure degrades to an inconclusive block.
- Both `tolerances.pixelThreshold` and `tolerances.maxChangedFraction` are required for a within/outside verdict. With either absent the gate still reports `changedPixelFraction` and `meanAbsoluteChannelError` but returns `inconclusive`. `tolerances.cameraAngleDeg` is accepted but has no effect with `scene-evidence-v1`, which carries no comparable camera angle (the three adapter stores one camera pose, not an angle; spector stores none): `cameraAngleDeg` stays `null` with a stated reason, and that note alone does not make a measured pair incomparable.
- Any blocking checkpoint reason makes the whole gate `inconclusive` — never a partial pass: a missing, unreadable or blank frame; an unstable reference frame; mismatched DPR or canvas backing size (never rescaled); a scroll mismatch before the screenshot or a post-shot drift beyond ±2 px from either the pre-shot position or the reference `actualScrollTop`; a canvas rect/backing/DPR change during the screenshot; a WebGL context loss; a missing/lost scroll root, a missing canvas or invalid selector; the dynamic watchdog or a failed capture. Build and diff PNGs (red changed, dimmed grey unchanged) are written under `<cache>/scene-captures/<referenceCaptureId>/verify/<run>/`; an artifact write failure is reported in `limitations` and blocks a within/outside verdict, and an uncreatable or symlinked verify path makes the whole gate inconclusive.
- The watchdog (dynamic: replayed checkpoint waits + 10 s headroom, floor 15 s, cap 45 s) is armed before the pack is resolved and covers pack read, DNS gate, artifact preparation, frame reads, the Playwright import/loader, browser launch and comparison. A timeout returns `inconclusive` with the deadline reason.
- Cleanup closes tracked scene3d resources concurrently under one shared 3 s grace, so the result returns within the deadline plus roughly 3 s. Close promises still pending after the grace are abandoned and their underlying teardown may linger; resources that resolve late still get a closure attempt, but it is not awaited.
- Build URLs must be http(s) on a host that resolves to a public address; loopback/link-local/private/metadata/reserved destinations are refused. The exact-origin loopback allowance is an internal test seam, not a tool input, so a localhost build is inconclusive for this gate.
- `compact:true` keeps the `scene3d` block whole. Honest limits: one frame per checkpoint (time-shifted animation can read outside tolerance), the gate compares pixels only and does not read the pack's scene/camera/geometry evidence, and there is no rescaling (matching DPR and backing size required).

### Opt-in three adapter (phase 4, no new tool; full 41, core 13, v2 15)

- `capture_scene_3d` `op:"capture"` accepts `adapters:["three"]`; v2 `capture_page` `kind:"scene"` carries the same optional field. It reads only objects reachable after load from `window.THREE`, `window.scene`/`camera`/`renderer`/`controls` and `window.app`/`experience`/`viewer`/`world` (including those holders' `scene`/`camera`/`renderer`/`controls` fields), with no heap crawl, hooks or network. A module-local scene is invisible, so absence is not evidence of absence.
- The pack gains `evidence.three` (`three-adapter-v1`): `available`, `reason`, `revision`, scene nodes (≤500, depth 20, with `truncated`/`total`), cameras (≤8), lights (≤8), controls, materials (≤32) and redacted texture references (≤200) that link to an inventory `assetId` when the observed URL matches. `coverage` reports what the adapter actually observed; a requested adapter that finds nothing leaves capabilities unknown, not available. The three adapter never reads shader source.
- `build_scene_stub` reconstructs only Box/Plane/Sphere/Cylinder geometry (captured numeric dimensions where present; missing or out-of-range dimensions fall back to an authored `1` and are listed in `unresolved`), MeshStandard/MeshBasic materials (other types fall back and are listed; multi-material keeps the first), and a validated `PerspectiveCamera` applied from its exact `matrixWorld` with matrix auto-update off. The captured camera is static (no idle orbit). Controls are never recreated: OrbitControls is not wired because its TRS update can move a sheared or non-orthogonal pose, so any captured controls are listed in `unresolved`. Unsupported geometry, materials and cameras are also listed, never guessed. Captured lights are recorded but not applied; lighting and background remain authored. Shader source and `userData` are never read or executed by the scaffold. The idle orbit is used only when the pack has no usable adapter scene. `mode` is `reconstructed-subset` with a model binding or at least one supported adapter mesh, else `placeholder`.
- Honest limits: module-local scenes are invisible; captured node transforms are parent-relative and meshes are flattened at the scene root, so parent transforms are lost; texture maps bind only when `assetBindings` supplies a local image for the texture's `assetId` (otherwise the flat colour stays and the gap is listed).

### Opt-in spector adapter (phase 5, no new tool; full 41, core 13, v2 15)

- `capture_scene_3d` `op:"capture"` also accepts `"spector"` in `adapters`; v2 `capture_page` `kind:"scene"` carries the same optional field. The array takes at most two entries, with no duplicates, so `["three", "spector"]` is valid. Capture still writes the same `scene-evidence-v1` pack.
- `spectorjs@0.9.33` is an optional dependency. When installed, its local `dist/spector.bundle.js` (about 1.19 MB) is read from disk and injected as an init script before navigation, so its WebGL spies exist before the page creates a context. The bundle is read locally and not fetched over the network; the Spector UI is not shown, worker contexts are not captured, and one WebGL frame is captured per request. A missing package records the install hint `npm install --save-optional spectorjs@0.9.33`; a probe timeout or error records a reason. None of these failures fail the scene pack or block checkpoint frames.
- `evidence.spector` (`spector-adapter-v1`) records the WebGL context version and up to 16 context attributes, command total/draw-call count/top 30 names/status counts (`unknown`, `unused`, `disabled`, `redundant`, `valid`, `deprecated`), up to 8 programs with link/validate status and info logs, up to 16 shaders total, shader source capped at 64 Ki characters per shader and 256 Ki characters total (with original `length` and `truncated` flags), up to 8 analyses (8 keys each), canvas dimensions, limits and truncation flags. It never transfers command arguments, command results, GL state, stack traces, memory or the raw capture.
- Shader source is untrusted page text: it is bounded, stored as data and never executed. `coverage.capabilities.shaders` is `available` only when at least one shader source was captured; a spector request that captured none leaves it `unknown`, and capture without any adapter leaves it `unavailable`.
- Honest limits: one frame per request. A page that has stopped drawing can yield no draw calls and therefore no programs; the adapter still returns context and command evidence with an empty `programs` array. The summary cannot explain why a draw call differs because arguments, results, state, stack and memory are deliberately absent.

## v1.16.1 - 2026-11-01

Security and correctness hotfix for the published 1.16.0.

- `build_gsap_stub` no longer interpolates census text into generated JavaScript
  comments without escaping: newlines cannot end the comment, and angle brackets
  cannot close the surrounding `<script>` tag.
- The opt-in bundle walk rejects a discovered chunk whose redirect leaves the
  page origin; every walk redirect hop is validated before the request.
- Motion recording is now annotated non-read-only and destructive in both
  profiles (`record_site_motion` and v2 `capture_page`) and its description
  discloses that it can click interactive elements and submit their forms.
- The motion-study skill marks `scripts/skill-memory.mjs` as checkout-only, and
  the README skill-copy commands include `skills/_memory`.

## v1.16.0 - 2026-10-31

Robots compliance, an opt-in consolidated v2 surface, and correctness fixes
across search, motion evidence and verification. The default surface is
unchanged: `full` still registers all 39 tools.

### Robots compliance: elements gallery retired

- Deleted the gallery indexer; `awwwards-index --elements` now exits 2 with an explanation before any request, and `AwwwardsClient.getHtml` rejects `/elements` and `/elements/*` paths before any request.
- `search_elements` returns a no-network empty-corpus note instead of indexing; cached gallery records and `source:"site"` records remain searchable. `new_winners` backfills each winner first reported after its baseline poll from that winner's site page when reachable (the seed poll backfills nothing; failed per-winner fetches are not retried).
- Docs updated: tool table, elements section and robots notes. The `search_elements` description was updated to match.

### Opt-in v2 surface (15 tools)

- `AWWWARDS_MCP_PROFILE=v2` registers 15 tools instead of the 1.x list: ten consolidated tools (`search_references`, `get_reference`, `browse_awards`, `get_index`, `inspect_page`, `analyze_motion`, `capture_page`, `audit_page`, `build_motion`, `monitor_awards`) plus five retained flat tools (`create_design_brief`, `build_project`, `verify_build`, `verify_flow`, `analyze_network_capture`). Profiles are exclusive and read once at startup, so the 1.x names are not registered at all in a v2 session; set the variable and restart the server.
- Every consolidated tool accepts exactly one `request` object with one branch (`kind` or `action`). There is no all-mode and no cross-branch mixing; branch objects are strict. `monitor_awards` is keyed on `action` (`poll_winners`, `add_watch`, `list_watches`, `remove_watch`).
- `full` remains the default with all 39 tools; `core` registers 13; `v2` registers 15.
- `skills/v2-routing.md` maps all 34 replaced 1.x names to their v2 calls, lists the five retained flat tools, and records the v2-only rules. The skills carry matching profile notes so an agent does not call 1.x names in a v2 session.

### v2 contract fixes

- Legacy `capture_component` gains `maxDepth` (root = 0, clamped 0-64; 0 or absent means unlimited) and sets `depthCapped: true` when the limit omitted children. The v2 `capture_page` component branch fixes the cap at 12 so packs stay inside Code Mode's depth limit; it is not configurable on that surface.
- `build_motion` `gsap_stub` and `manifest` reject a compact scroll census (it omits `anims[]` and replaces keyframes/props/durations with counts) with an explicit "rerun with compact=false" error. `pose_stub` validates its optional census the same way and rejects an empty pose grid (no captured frames) instead of rendering a frameless stub.
- `build_project` docs state that its output is source, not a servable site: run `npm install && npm run build`, then serve the generated output (Vite/Astro `dist/`, Next `.next` with `next start`).
- The v2 server instructions advertised `AWWARDS_MCP_PROFILE` (two W), one W short of the accepted `AWWWARDS_MCP_PROFILE` (three W); `AWARDS_MCP_PROFILE` (one W) remains the one-release legacy fallback. They now advertise `AWWWARDS_MCP_PROFILE`, and a test extracts the advertised name and switches profiles with it.

### Search and taxonomy

- The FTS index is re-run after a scrape upsert, so a cold search and a warm one return the same rows.
- Color and winner-category filters stay bound to the fetched filter page: color rows carry no colors and winner cards carry no award marker, so a fresh page is the only membership evidence. A failed top-up preserves the requested cached page window; a successful top-up still scrapes.
- Facets go through one normalization path (`canonicalFacet`: trim, slugify, display-slug alias, technology alias) and compare exactly. Eleven display/URL aliases (`adobe-illustrator` → `illustrator`, `adobe-photoshop` → `photoshop`, `angular` → `angularjs`, `css` → `css3`, `p5-js` → `p5js`, `sketch` → `sketchapp`, `swiper-js` → `swiper`, `curtains-js` → `curtains`, `matter-js` → `matterjs`, `navigation-menu` → `navigation`, `seo` → `seo-1`) meet their live URL slugs, and `react` no longer matches `react-native`.
- Free-text tokenization splits punctuation into token boundaries before alias expansion, so `next.js` searches as `next` + `js` rather than a glued `nextjs` that matches nothing; wrapped aliases such as `nextjs,` still canonicalize.
- The winner-category award set is derived from `AWARD_FILTERS`, so a newly added winner category cannot drift out of the set.

### Verification evidence

- Band labels are compared at full length (the 24-character truncation is gone); `verify_build` reports the original display labels for matched and leftover bands. Anonymous or duplicate rebuild labels (empty/body, or repeated labels) now fall back to same-tag + closest-height matching (≤25% gap), so a rebuild without stable ids/classes still scores.
- Motion DNA and the scroll census resolve the ScrollTrigger registry the same way (window global first, gsap plugin registry as fallback), so the fingerprint and census cannot read different registries.
- `ScrollCensus` gains `gsapRegistryCount`, the full pre-cap registry size (detail rows stay capped at 20), and compact output keeps it. `get_motion_dna` reports it in `censusSummary`, separate from `counts["gsap-scrolltrigger"]`, which tallies element animations classified onto a trigger.
- Motion DNA cache rows without `gsapRegistryCount` are treated as misses and recaptured once.

### Core profile

- `core` now registers 13 tools, adding `get_annual_categories`: annual nominees are unusable without category discovery. `full` (39) remains the default.

### Dependencies

- Vitest 4.1.12 and `@vitest/mocker` 4.1.12 (dev only), clearing the two moderate advisories; no runtime dependency change.

### Review hardening

- `build_project` now enforces canonical source/output containment for asset, stylesheet, script and generated-file reads/writes, rejecting symlink and junction escapes.
- Pose evidence is validated as PNG data URLs with frame/total byte and count caps; finite numeric fields are required, and embedded JSON escapes `<`, preventing `</script>` breakout in generated stubs.
- `audit_url` validates protocol and origin before every asset redirect hop (max 5); CDP discovery refuses redirects instead of following them.
- Bundle acquisition counts attempted initial and walk fetches against their caps, keeps deadlines through body consumption, and streams HTML/chunk bodies against byte limits.
- Browser launch subscribes to child `error` and bounds CDP discovery/WebSocket/command waits, returning an error instead of crashing.
- Advertised Unix bins have shebangs and alias-safe entry guards; `npm run pack:smoke` installs the tarball and exercises every bin on CI.
- Browser-enabled installs are documented as a global side-by-side layout (`awwwards-mcp`, `playwright`, `ffmpeg-static`); `npx` is core-only.
- Score sorting batches metadata reads instead of reopening SQLite per candidate. Cache locks are atomic and owner-scoped; SQLite uses a busy timeout and transactional migrations.
- Cache directories/database and newly written images use private POSIX modes, image writes are atomic, image downloads are capped, non-rendered (hidden/display:none/visibility:hidden) page text is omitted from component evidence, and page-derived text is labeled untrusted.
- npm publication requests provenance.
- README logo and icon use repository-relative assets so GitHub renders them on the branch and after merge.

## v1.15.1 - 2026-10-30

Tool-definition clarity: descriptions, parameter semantics and published server
instructions. No handler, type, default, annotation or profile changes.

### Tool metadata

- `search_sites` documents AND filters, `count` (6, max 12), one-based `page` over the local matched set (upstream query-string pagination is not crawled), live color requests, routing to directory/elements/collections/winners/details, and both fallback paths: a failed top-up keeps the cached page window; an outer failure serves stale page 1 with color unchecked.
- `create_design_brief` documents the cited Markdown + versioned JSON output, cache-first detail/element/Motion DNA evidence, missing-detail fetches, the optional browser structure pass, all eight parameters, and that `audience` is carried into the summary rather than filtering evidence.
- `verify_flow` documents top-level and per-action fields (`y` is an absolute window position), the 150 ms settle, `load` + 3 s vs `networkidle`, the Playwright dependency, and routing to `verify_build`/`build_project`.
- `verify_build.waitStrategy`, `analyze_bundle.url`, `analyze_scroll_map`/`analyze_hover_census` `waitStrategy` (both default `networkidle`), `search_motion.limit`, `search_elements.limit` and `watch_site.action` are documented; `search_elements` no longer claims category and stack are mutually exclusive.
- Published `SERVER_INSTRUCTIONS`: full-profile loop, routing groups, evidence-not-grade policy, core/full profile, CDP vs Playwright, and the ffmpeg requirement.
- New `test/tool-descriptions.test.ts` pins the published schema text, defaults and optionality through `createServer`.

## v1.15.0 - 2026-10-30

Token export, image-delivery evidence, honest inner-scroll capture, and the MCP
TypeScript SDK v2 migration with the internal refactor.

### SDK v2 and internal refactor

- Migrated to MCP TypeScript SDK v2 (`@modelcontextprotocol/server`): registrations go through `registerTool` with a `z.object` input schema, and `serveStdio` builds a fresh server per connection (the modern-probe → legacy fallback discards the first instance and builds a second).
- Split the monolithic `src/cli.ts` / `src/server.ts` into `src/tools/*` registrations and `src/server/handlers/*` over one handler context. Tool names, annotations and payloads are unchanged.

### New tools (2) - 37 → 39

- `export_design_tokens` - deterministic design tokens from one `capture_component` style pack: colors, typography, spacing, radii, shadows and borders as ordinal CSS variables (`--color-1`, `--space-1`, …) plus a Tailwind theme map. `selector` defaults to `body`, `maxNodes` to 800 (50-2000); `include` filters categories. Values are deduped and frequency-ranked (count then code point, never `localeCompare`), cap hits or node truncation set `truncated` + `notes`, and the CSS contains no URLs. No semantic names. (playwright)
- `analyze_images` - image-delivery evidence from one live page: totals by format, `loading` split (lazy/eager/missing), `srcset`/`sizes` coverage, intrinsic vs rendered dimensions (oversized/tiny/zero-rect), broken images and alt coverage, with ≤20 issue samples (origin+pathname only, query/hash stripped, data URI reduced to `data:<mime>`). The page loads its own assets — no tool-initiated fetches or downloads. `maxImages` default 200 (max 500); evidence, not a WCAG grade. (playwright)
- Core profile keeps the same 12 build-loop tools; `full` exposes all 39.

### Inner-scroll capture honesty

- `capture_live_site` gains `scrollCapture: "auto" | "anchors" | "viewport"` (default `"auto"`). On inner-scroller pages (`preScroll` reports a `scrollRoot`) it re-queries exactly one match and returns `mode:"anchors"` — six ordered viewport screenshots at `round(i*(scrollHeight-clientHeight)/5)`, JSON `anchors[].scrollTop`/`file` paths, no top-level `file`, and scrollTop restored in `finally`. `scrollCapture:"viewport"` returns one explicit viewport shot with `mode`/`scrollRoot`; 0 or >1 re-query matches returns an `{error}` naming the label and count. Document-scroller payloads are unchanged.
- `preScroll` now returns `{ scrollRoot, scrollHeight, clientHeight }`; handlers branch on the `CaptureResult` union, so anchors are reported as text JSON and never as a single full-page image.
- README/README.dev tool tables and counts (37 → 39), module map and capture docs; recreate Phase 1/3 guidance, doctor capture troubleshooting and setup tool list updated.

## v1.14.0 - 2026-10-28

Coverage honesty, output economy and responsive evidence.

### Hardening

- `capture_live_site` waits for full-screen preloaders before shooting: after the pre-scroll it polls every 250 ms (10 s cap, timeout swallowed) until no visible fixed element covers ≥90% of the viewport in both axes with z-index ≥100. `waitForOverlay: false` skips the wait, and pages without `evaluate` (or fake pages) are treated as overlay-free, so an overlay that never leaves cannot fail a capture. The predicate is the exported pure `isBlockingOverlay`; the in-page snippet only collects fixed candidates.
- `preScroll` (capture + structure) is hard-capped at 80 × 450px steps and 8 s per walk, re-reading `scrollHeight` but stopping at either cap and always returning to the top — a page whose height grows on every scroll can no longer stall a capture.
- `analyze_page_structure` detects the real scroll container on body-pinned sites (`body{position:fixed}` + an inner `overflow-y:auto/scroll` element): `totalHeight` comes from that element's `scrollHeight`, candidates/landmarks/responsive y's are mapped into scroller coordinates, and the container is reported as `scrollRoot` (`tag#id.class`, absent for document-root scrolling). `preScroll` drives and resets the same container, so a 900px one-band result becomes the real band map.
- `capture_component compact:true` semantics documented: nodes keep only `{tag, classes, rect}` (styles, text, svg, pseudos, anims dropped) plus top-level fonts/colors; typography/palette summaries are full-mode only. The reported `analyze_hover_census compact:false` TypeError was not reproducible — `compact` only shapes the response after capture, and explicit `compact:false`/`true` handler tests now both pass.
- Bundle import-graph extraction replaces its lazy cross-statement ESM/reexport regexes with a one-pass statement scanner: declarations up to 8 KB (long binding lists included), same `raw`/`kind` values and dedupe/cap semantics; a declaration past the cap sets `truncated:true` instead of disappearing silently. A 1 MB `import ` flood yields no edges in milliseconds instead of backtracking.
- `analyze_network_capture` HAR cap lowered from 50 MB to 20 MB, re-checked after `readFile` so a file that grows mid-read is rejected with the same error; the 2000-entry cap is unchanged.
- `capture_live_site` inline previews are capped at 2.5 MB of base64 (override with `maxInlineBytes`), decided from the raw PNG size before conversion; `inline: false` keeps the saved file and returns text-only, and an omission points at the saved file and the budget instead of suggesting an impossible inline:true. `CaptureResult` now carries optional `base64` + `inlineOmitted`.
- `AWWWARDS_MCP_PROFILE=core|full` (default full) can expose only the 12 build-loop tools; `AWWWARDS_MCP_MAX_RESPONSE_BYTES` (default 32 MB) replaces oversized `content` with a `{truncated:true,...}` JSON block while preserving `isError` and other result fields; `AWWWARDS_MCP_DEBUG_MEMORY=1` logs one JSON line per call on stderr. The v1.14.0 `AWARDS_MCP_*` spellings are accepted as a one-release fallback.
- `AWWWARDS_MCP_IMAGE_RETENTION_DAYS=N` (default 0 = off; legacy `AWARDS_MCP_*` accepted) prunes cached screenshots older than N days once at startup, best-effort.
- README/README.dev resource-limit docs (32 MB default, canonical env names, long imports, pose/component inline budget); hardening tests for the scanner (646/1411-char declarations, 1 MB flood), post-read HAR race, default screenshot budget, tool profile subset, response budget preservation, stderr logging and image retention.

- `get_site_details { slugs }` batch enrichment (1-10, ordered, cached/fetched/error/skipped, stops on block, compact details, no images).
- `get_index_stats` reports per-metric `sample` and `insufficient`; below 30 parsed rows it suppresses colour/motion lists and score averages instead of publishing misleading numbers. This is a deliberate behaviour change for small caches.
- `audit_url` gains `compact: true` (reduced perf + pre-cap severity counts + nextActions + coverage) and always-present ranked `nextActions`; `verify_build` gains `compact: true` (verdict, scores, band counts).
- `analyze_page_structure compare:"mobile"` returns element-level `responsive` evidence: page overflow, overflow offenders, small text, small tap targets, document rects and selectors, per-kind caps. No screenshots, no hidden-band or wide-fixed checks.
- README routing table, compact guidance, and skill notes.

### Web reverse-engineering extension (P1-P5)

- `analyze_network_capture(path, top?)` - offline HAR 1.2 API-surface evidence: requests grouped by method + origin + templated path (dates, versions, UUIDs, hex ids and numbers templated; emails, tokens and high-entropy segments redacted), with counts, statuses, content types and query names only. 20 MB / 2000-entry caps; `evidenceCoverage` discloses exclusions; bodies, headers and query values are never returned.
- `analyze_bundle bundleIntel: true` - opt-in quoted routes, vendor signatures, source-map presence (never fetched) and module graph; default output keys are unchanged without the flag.
- `verify_flow` - step-aligned interaction comparison: the same 1-6 scroll/click/wait steps on a build and a reference, then path, scroll delta, skeleton hash, text hash and element count per step. `same` only when both sides are complete and untruncated; truncated or failed states are `unknown`. Two fresh launches, never attach, no screenshots.
- `analyze_page_structure cdpEndpoint` - loopback CDP attach to a browser the user started: requires `AWWWARDS_MCP_ATTACH=1`, selects an already-open page whose normalized href matches exactly, never navigates, scrolls, clicks or creates tabs, and disconnects without closing anything. An `http://` endpoint is resolved via `/json/version` and the returned ws URL is re-validated before connecting. Rejects `compare: "mobile"`, a custom viewport and responsive evidence; the result carries `attached: true` additively.
- `evidenceCoverage` on the new surfaces (HAR, flow, opt-in bundle intel); tool count 37; README tool/routing rows and attach setup section, README.dev counts, skill pointers, annotation hints.

## v1.13.0 - 2026-10-25

Discovery, sources, and inspection: 35 tools, with award data from Awwwards' official API,
curated collections and the agency directory, plus evidence-only audit surfaces.

### New tools (9) - 26 → 35

- `get_annual_categories`, `get_annual_nominees`, `get_annual_nominee` - Annual Awards
  via the official public read-only API (`llms.txt` / `openapi.json`): 6 categories,
  bounded nominee hydration (default 10, max 20 at 1 req/s), site/user detail with
  country/date/designBy/images/videos. 7-day cache, stale-on-failure marked, 403/429
  stop all further requests. Media URLs are reference-only (never downloaded).
- `get_collections`, plus collection detail by slug/page - curated and member collections
  (`/awwwards/collections/<slug>/`, `/<owner>/collections/<slug>/`), element-only
  collections reported instead of false parser drift.
- `search_directory` - agency/studio directory with path filters (82 canonical countries,
  categories, budgets), client-side free-text query, `applied`/`ignored` arrays,
  contact PII stripped.
- `audit_url` - runtime evidence (fps, dropped frames, long tasks, layout thrash) via an
  installed Chrome/Edge, plus an anti-pattern scan over bounded same-origin CSS/JS.
  Runtime and static halves degrade independently; evidence only.
- `analyze_accessibility` - composited contrast (opacity groups skipped and counted, never
  approximated), alt coverage, heading ladder, focus/tabindex, form labels, lang/title.
  `heuristic: true`, never a WCAG pass/fail.
- `get_index_stats` - aggregates over the local cache only: all-time sites/elements/tags
  vs windowed details/palettes/scores/motion DNA, every metric coverage-disclosed.
- `build_motion_manifest` - census + band map → `motion.manifest.json` scaffold;
  `measured` stays false when the census has no animations.

### Extended

- `capture_component` gains `typography` (families/sizes/weights/line-heights/tracking,
  top 12) and `paletteSummary` (strict colour grammar; background shorthands, gradients,
  images and alpha-0 values rejected and counted) summaries; inert in compact mode.
- `analyze_page_structure` gains `compare: "mobile"` (390×844 second pass) returning
  `mobileBands` + label-matched band diff; a failed mobile pass keeps the desktop result
  with `mobileError`.
- Award discovery: 9 new cuts (`sotm`, `soty`, `nominees`, six `winner_category_*`),
  persisted nominee flag, `list_categories` v2 (12 award filters + technology slugs),
  15 live-verified technology aliases applied in URLs and client-side filters.
- Skills and docs: collections/directory discovery, mobile compare in the section loop,
  motion-manifest hand-off; README "Official Awwwards resources" + non-affiliation note.

### Fixes

- Palette correctness: strict colour parsing, alpha-0 forms rejected, dead style keys removed.
- Accessibility: ancestor opacity groups excluded from ratios rather than faked.
- Mobile compare: desktop result preserved when the mobile capture fails.
- Collections: page-1 404 wording, page-N notes, `owner`/`ref` round-trip, v2 list cache.
- Directory: canonical-country validation blocks Awwwards' wrong-country 200 fallback.
- Bundle/index stats: honest all-time vs windowed semantics, severity-sorted findings.

## v1.12.0 - 2026-10-23

From capture to an owned project: conversion, authored motion, and a sharper audit layer.

### New tool (26 total) — `build_project` + `awwwards-build-project` bin

- Exact rebuild HTML or a real-site rehost → a runnable **Vite**, **Astro**, or **Next.js** project.
- Native structure: sections become real components (JSX for Next/Astro), shell chrome kept once, CSS split into tokens + site, ordered script loader, head metadata / JSON-LD / pre-paint boot replayed in captured order.
- Carries local external CSS/JS, inline scripts, and CDN libraries; StrictMode-safe loader; explicit warnings whenever content cannot be split safely (never silent loss).
- `--authored --motion <census.json>`: drops site logic (head boot and animation libs stay), emits `motion.manifest.json` (measured per-section triggers + `pageTriggers` for unattributed rows) and inert per-section/page motion hooks/modules to author against.
- Proven on a real hand-built GSAP site: all three targets build; desktop 1440×900 (8 anchors) and mobile 390×844 (5 anchors) parity exact — scrollHeight 25,650 identical, zero console errors/404s, reduced-motion clean.

### Audit wave

- Band-split v2: landmark subdivision + residual second pass kill mega-bands (a 20,631 px giant became 10 bands).
- `build_gsap_stub` consumes measured scrub curves (real progress values, not guessed timelines).
- Design briefs carry choreography hints (stagger / delay deltas from measured tween data).
- `get_motion_dna` runs a single browser launch and adds `censusSummary`.
- Compact response modes (`compact`) on the heaviest tools — measured ~38 % token cut.
- `awwwards-verify` bin: CI-grade verdict with exit codes (0 pass … 4 missing tool).
- `analyze_stack`: Webflow/Tailwind arbitration (no more Tailwind false positives on Webflow classes).
- `analyze_bundle`: opt-in chunk-graph walk, static import edges, JSON-LD/importmap filtering, pretty-code keyword scan, 4-char regex floor.
- `verify_build`: opt-in DOM-structure diff (missing/extra/rect-drift evidence, `incomplete` honesty flag); measured fps window audited and documented.
- Mobile hover census skips the hover loop with an explanatory note instead of pretending.

### Skills (seven)

- `recreate` — link-to-site playbook: Awwwards lookup first, evidence capture on any URL, study-build terms, exact assets, scroll-anchor QA, conversion **only on request**.
- `motion-authoring` — converting manifest + inert skeletons into real motion (topology, intent map, per-target surfaces, parity gate).
- `awwwards-section-loop` gains the convert-and-author close-out; `awwwards-motion-study` teaches the manifest hand-off and bundle forensics; `awwwards-setup` mentions optional webcrack.

### Fixes

- Issue #23: viewport-qualified screenshot/motion filenames, per-recording sheet directory, no screenshot read-back race.
- gsap stub keeps `pin` on superseded scrub rows; compact site details restore descriptions; daily env hint for optional webcrack; README tool/skill counts.

## v1.11.0 - 2026-10-20

The precision ladder completed: scrub curves, choreography, and polish.

- `analyze_scroll_map` gains an opt-in `scrubProbe`: the tool drives the page
  through up to 8 scroll steps and samples each scrubbed trigger's real
  progress curve (scrollY -> progress -> transform), so scrub behavior is
  measured, not inferred from declared start/end.
- `analyze_scroll_map` now also returns `choreography` hints: stagger values
  detected from captured tween vars and delay-step groups - rebuilds get
  entrance ordering, not just per-element timing.
- Bundle forensics polish: inline `ld+json`/`importmap`/`speculationrules`
  blocks are no longer captured as chunks; keyword search now also scans
  webcrack-de-obfuscated output (matches carry `source: "raw" | "pretty"`);
  the unpack cap counts only qualifying chunks (an oversized or failing
  chunk no longer consumes one of the 10 slots); distinct hint when webcrack
  is installed but nothing was unpacked.
- Motion Evidence Sheet: the first keyframe no longer wastes its slot on the
  pre-paint frame (guarded to 600ms); the cursor-trail overlay scales with
  the actual viewport instead of assuming 1440x900.
- Fixed a fetch-order race in search previews that intermittently reordered
  thumbnails when serving from cache (deterministic preview fetch + slug
  tie-break; the long-standing ~10% suite-order flake is gone).

## v1.10.0 - 2026-10-20

Motion precision, bundle forensics, and a measured verify loop. Now 25 tools.

- New `analyze_stack` tool: framework and CSS fingerprint (Next, Astro,
  Nuxt, Remix, SvelteKit, WordPress, Webflow, Framer; Tailwind/Bootstrap
  density) from one polite HTML fetch - no browser, no new dependencies.
- New `build_gsap_stub` tool:turns captured motion censuses into a runnable
  GSAP + ScrollTrigger stub (durations, easings, scrub/pin, reduced-motion
  guard).
- New `analyze_bundle` tool: bundle forensics for a live page - fetches its
  script chunks (bounded: 40 chunks, 10 MB, 1 request/second; script tags,
  inline scripts, and modulepreload/preload hints), saves them locally, and
  greps keywords so agents can read the actual animation mechanism instead
  of guessing. Optional webcrack de-obfuscation/unpack if installed (lazy,
  degrades to raw chunks + hint). Runs on URLs you are authorized to
  analyze.
- `analyze_scroll_map` now returns value-precise motion: per-animation
  keyframe matrices (real from/to values like `translateY(56px) -> 0`,
  bounded to 4 frames x 4 props/row) and a site-level `gsapTriggers` array
  with compiled pixel `startPx`/`endPx`, live `progress`, and tween vars
  (e.g. `stagger: 0.09`).
- `analyze_hover_census` now samples animations DURING hover (`activeAnims`
  + in-flight transform trail), catching event-driven tweens that do not
  exist at rest - the on-hover letter-swap class of effects is now
  recoverable without reading source.
- `verify_build` is instrumented: beyond band/motion scoring it runs a
  real-browser perf probe on the build (fps, dropped frames, long tasks,
  layout thrash) plus an anti-pattern scan (transitioning blur, animated
  layout properties, `transition:all`) and names the worst offender in the
  evidence.
- Existing installs: the daily environment notice now hints the optional
  `webcrack` install for bundle de-obfuscation (hint only - environment
  health is unchanged without it).
- CI: parser-drift probes treat network blocks as inconclusive instead of
  filing false drift issues.
- Docs/skills: NEUTOMNI one-shot rehost showcase, any-URL recreation
  positioning, and all five skills updated for the new tools.

## v1.9.0 - 2026-10-17

Motion Evidence, fidelity capture, and the recreation pipeline.

- New `capture_component` tool: serialize any page component (structure,
  computed-style tokens, animations, pseudo-elements) into a portable
  component pack for rebuild tooling. Runs on any URL. New `maxNodes`
  option (50–2000, default 400) for large sections.
- New `capture_pose_3d` tool: hero-canvas reference frames across a scroll
  journey → camera pose grid.
- New `build_pose_stub` tool: pose grid → offline three.js + GSAP replay
  skeleton (reduced-motion guarded, deterministic).
- `record_site_motion` now emits a Motion Evidence Sheet beside the filmstrip:
  census-timed keyframe grid, consecutive-frame difference masks, onion-skin
  composite, cursor-trail overlay, inspector-style timeline strip, and
  `motion-sheet.md` (video→document captions stamped with t / phase / scrollY).
  Degrades gracefully — the recording never fails because the sheet does.
- Fidelity capture: `capture_component` now records 44 computed-style keys
  (layout offsets, background image/size/position, flex/grid alignment,
  aspect-ratio, filters) plus `::before`/`::after` pseudo-elements —
  pixel-adjacent rebuilds, not just structure.
- New `analyze_hover_census` refinements: real-page hover semantics
  (IDL camelCase access, :hover-stripped candidate matching).
- Fixed a tsx-only snippet-injection failure in the hover census
  (`installSnippetShims` now applied everywhere snippets are evaluated).

## v1.8.0 - 2026-10-12

Deterministic design briefs and evidence-backed interaction guidance.

- Added the `create_design_brief` MCP tool for cited, versioned briefs from
  shortlisted Awwwards references.
- Reused cached site details, element metadata, and Motion DNA; optional
  structure analysis runs only when requested.
- Added an Interaction Plan for observed cursor/hover, scroll, entrance/reveal,
  easing, and duration signals, with reduced-motion and keyboard-access
  guidance. Missing evidence is reported rather than inferred.
- Documented the design-brief workflow in the `awwwards-inspiration` skill and
  README.

## v1.7.2 — 2026-09-29

Reliability & housekeeping. No runtime tool changes.

- **Parser-drift probe: network rejections no longer masquerade as parser
  drift.** A raw `fetch()` crash (DNS/reset/classifier network errors)
  killed the live probe with exit 1, which the workflow reported as
  "markup changed — parsers need updating" even though zero anchors had
  been probed. Rejected fetches are now recorded as failed pages and the
  verdict logic emits its existing honest `fetch-fail` (exit 2) state.
  This was the root cause of issue #6 (false alarm — the 9/19 committed
  status was `ok 0/59`, and awwwards.com fetches fine).
- **Dependency alerts cleared**: vitest + @vitest/mocker bumped to 4.1.11
  (dev-only; full suite 251/251 green on vitest 4). Supersedes the two
  Dependabot PRs, which were merged into one local commit.
- **CI updated** to `actions/checkout@v5` / `actions/setup-node@v5` in all
  three workflows (fixes the Node 20 deprecation annotation).
- Removed the stale `elements-motion-dna` worktree (fully merged).

## v1.7.1 — 2026-09-29

Daily environment self-check + corrected optional-dependency install hints.

- **Daily env check**: at server startup (once per day, stderr-only, never
  blocks serving) the server probes playwright with a real chromium launch
  and resolves ffmpeg-static from its own install location. When captures
  or motion recordings later fail, the cause was warned about up to a day
  earlier — and the fix hint prints once, not on every failed capture.
- **Corrected install hints**: capture/motion hints now say
  `npm install -g playwright && npx playwright install chromium` /
  `npm install -g ffmpeg-static` — the server resolves optional deps from
  its own install location, so a `-D` install in whichever project the
  agent happens to sit in does not fix a globally-installed server.
- Failure-tolerant by design: a flaky probe (first-run policy, AV scan)
  records nothing, so the next start re-checks; every failure is swallowed
  and stdout is never touched.

## v1.7.0 — 2026-09-28

> First stable-minor release. npm versions 1.1.0–1.6.0 were the retired
> alpha line, so the stable line jumps to 1.7.0 — semver forbids reusing a
> published version number.

Winner feed (`new_winners` + `watch_site`), `awwwards-setup` skill, repo
renamed to the correct spelling.

- **`new_winners`** polls today's freshly-crowned winners (SOTD /
  Developer Award / Honorable Mention) against a persisted UTC-day
  baseline: the first call seeds silently and dumps the listing; later
  calls report only the delta. Each first-seen winner's site page is
  fetched once and its Elements section is backfilled into the searchable
  element corpus as `source:"site"` records (slugs namespaced
  `site-<siteslug>-<title>` so they never collide with gallery records) —
  new winners are element-searchable immediately, no gallery indexing
  needed. Per-winner fetch failures never abort the loop.
- **`watch_site`** adds persistent watches (studio / tag / url, optional
  `award` + `note`). `list` matches each watch against the freshest cached
  listing and reports per-watch `NEW since last check` deltas; it never
  fetches — `new_winners` / `search_sites` keep the pool fresh. First
  `list` seeds the baseline silently; url watches take the site slug;
  studio matching is a case-insensitive substring.
- **New skill `awwwards-setup`** — first-invocation onboarding: wires the
  MCP server when it isn't connected yet (Claude Code, Codex, OpenCode,
  mcpServers-standard clients, pi), asks the user's preferences once
  (result density full/compact, default viewport, live-capture opt-in
  with playwright install, local-index opt-in, winner watches to register)
  and persists them to `~/.awwwards-mcp/preferences.json`. Later runs
  apply silently and only ask about missing fields. Shipped in the npm
  package; `awwwards-inspiration` hands off to it on first run.
- **Docs**: README documents both new tools and the two-source element
  corpus; `awwwards-inspiration` gains the tool-table rows, a "staying
  current" section, and the first-run setup handoff.
- **Repo renamed** `Awwards-mcp` → `Awwwards-mcp` (three w's, matching the
  npm package and awwwards.com). Old GitHub links redirect automatically;
  `package.json` and issue-template URLs updated.

## v1.0.1 — 2026-09-28

Element↔site pairing (Task 5), element category taxonomy, elements-index docs.

- **Pairing**: gallery elements now link to their owning site. Item-page
  attribution anchors (`/sites/<slug>`) are parsed into a new
  `elements.siteSlug` column (lazy ALTER TABLE migration — existing caches
  upgrade in place). At read time, rows crawled before this change fall back
  to an exact author→site-title match, filled only when the title is unique
  across the sites index (wrong pairing is worse than none). `search_elements`
  and `get_element` payloads carry `siteSlug` + `siteUrl`; the next elements
  re-index stamps `siteSlug` authoritatively.
- **Taxonomy**: `search_elements`'s `category` filter works for real. A
  taxonomy pass (opt-in, any `--elements` crawl beyond page 1) fetches each
  facet page (`/elements/footer/`, `/elements/cta/`, … 46 categories) once
  and stamps every element under it with that category id — element pages
  carry no breadcrumb, so the listing side is the only category source. The
  1-page bootstrap auto-index stays cheap; dead facet pages are skipped;
  a frozen 46-category list covers facet-nav drift. Elements seen on no
  facet page stay `unsorted`. Completes the "Task 5 fills the taxonomy" stub.
- **Docs**: README documents the optional full elements index
  (`--elements all|N`), slug-FTS search, the 7-day freshness gate, and the
  taxonomy pass.

## v1.0.0 — 2026-09-19

First **stable** release. Supersedes the alpha 1.x line and the beta — the
complete feature set: 6 tools, local index, three skills (including the
self-improving skill-memory flywheel), self-heal doctor, parser-drift
monitor, dual-viewport capture, FTS5 search. Ships with the layered-analysis
+ superprompt hand-off upgrade to the motion-study skill.

## v1.0.0-beta.1 — 2026-09-19

First **beta**. Supersedes the alpha 1.x line — the full v1.6.0 feature set
(6 tools, local index, three skills incl. the self-improving memory flywheel,
self-heal doctor, drift monitor, dual-viewport capture) now carries a beta
label while it takes public hardening. Alphas remain on the registry for
reproducibility.

## v1.6.0 — 2026-09-19

Skill-memory flywheel (reviewed and approved for ship):

- `scripts/skill-memory.mjs` (record/recall/distill/stats): the skills
  self-improve from what their verification loops catch. Findings journal
  (episodic, per-machine) + deterministic distiller folding rules seen 2+
  times into installed skill copies (machine-managed section, LRU-capped).
- `promote` + `sync` commands: promote prints folded rules cleaned for the
  shipped-copy PR (machine-local evidence paths stripped); sync copies repo
  skill updates into installed copies WITHOUT wiping learned rules.
- `skills/_memory/techniques.json`: techniques registry seeded from
  researched video-understanding, motion-detection, UI-structure,
  micro-interaction and image-analysis methods; grows via the flywheel.
## v1.4.0 — 2026-09-19

Search intelligence (FTS5 — no new dependencies):

- Porter-stem + prefix matching with BM25 ranking: "magazines" now finds
  Magazine-tagged sites (68 on the live index), best matches first — the old
  substring path returned zero. "edito" finds "editorial"; multi-word queries
  keep AND semantics (every token must hit the same site).
- Zero-result queries gain loose OR-matched hints alongside the taxonomy
  suggestions. Live top-up merge and client-side filters unchanged.

## v1.3.0 — 2026-09-19

Mobile viewports:

- `capture_live_site`, `analyze_page_structure` and `record_site_motion`
  accept `viewport: "desktop" | "mobile"` (mobile = 390×844 @3x with
  isMobile + hasTouch; desktop 1440×900 default, byte-identical).
- Motion recordings render at the selected viewport — no more pillarboxed
  mobile filmstrips.

## v1.2.0 — 2026-09-19

Adoption kit:

- **Demo GIF** at the top of the README — real tool output (search results,
  design DNA, a motion filmstrip of our own build, a band map), generated by
  `scripts/make-demo.mjs`.
- **Release automation**: pushing a `v*` tag now gates on the CHANGELOG
  section + npm-absence, runs typecheck/tests/build, publishes to npm with
  `NPM_TOKEN`, and creates the GitHub Release from the CHANGELOG section.
- **Package metadata**: keywords, repository, bugs, homepage for registry
  discovery.

## v1.1.0 — 2026-09-18

Self-repair + observability release (all shipped in repo 2026-09-18):

- **Parser-drift monitor**: `npm run drift` probes every markup anchor the
  parsers depend on (hybrid pinned + date-sampled detail URLs, section-scoped
  element anchors); daily GitHub Action opens/updates a tracking issue and
  commits probe state for was-ok→DRIFT diffs.
- **Doctor**: `npm run doctor [-- --fix]` diagnoses network blocks, parser
  drift, playwright/ffmpeg deps, corrupt/stale SQLite cache, and server boot —
  and applies the mechanical fixes.
- **Update notification**: once-daily npm registry check at startup with a
  stderr notice on older versions; `AWWWARDS_AUTO_UPDATE=1` opts into
  background self-update.
- **New skills**: `awwwards-doctor` (repair) and `awwwards-motion-study`
  (capture → review → build), alongside `awwwards-inspiration`.
- **Fix**: `parseElements` re-anchored after live awwwards.com element-blob
  markup change (broke `get_site_elements` on 2026-09-18); new offline
  fixture covers the broken shape.

## v1.0.0 — 2026-09-18

First public release: search_sites / get_site_details / get_site_elements /
list_categories / capture_live_site / analyze_page_structure /
record_site_motion, local index (`awwwards-index`), awwwards-inspiration skill.
