// Deterministic offline benchmark corpus for motion learning (spec §15.1).
//
// VIEWPORT: every fixture is captured at the repo desktop profile, 1440×900
// (see MOTION_BENCH_VIEWPORT / resolveViewport("desktop")). All px ground
// truth below assumes that viewport; fixtures with scroll/enter ranges are
// viewport-dependent and carry the same note in their metadata.
//
// GSAP fixtures expect the runner to inject local
// node_modules/gsap/dist/gsap.min.js + node_modules/gsap/dist/ScrollTrigger.min.js
// via addInitScript before goto. Fixture HTML has no external script tags; inline
// code expects window.gsap + window.ScrollTrigger.
//
// SELECTOR CONTRACT: every `query` is a CSS selector resolved live inside the
// fixture page (after GSAP init/refresh; e.g. ScrollTrigger pin wraps #pin-stage
// in a .pin-spacer, so its structural path is html>body>div:nth-of-type(2)>section
// while query "#pin-stage" still resolves to the same element). Resolve queries
// with document.querySelector(query) and map the element with
// structuralSelectorPath from scripts/motion-bench/selectors.ts. For micro
// interactions `query` is the element that OWNS the changed style (changed
// target; e.g. "#toggle-button span"), and `triggerQuery` is the interactive
// trigger that receives the action when it differs (e.g. "#toggle-button").
// Pseudo interactions use the trigger element as `query` plus `pseudo`.
// Captured micro interactions with an empty changed-property list are probe
// artifacts (e.g. a click probe on a button whose props live on a descendant)
// and are ignored by the bench contract.
//
// TRACK CONTRACT: expected.triggers declares the primary trigger target(s) and
// owns ALL trigger metrics (kind, range/startPx/endPx, pin, snap/snapPoints,
// durationMs, easing). expected.tracks declares every remaining expected
// captured animated target (child tiles/letters/cards/stack/twinkle/CSS-
// transition targets) and is a selector recall/precision list plus optional
// reproducible track-local numeric channels ONLY — tracks never declare range,
// timing, easing, pin or snap (non-primary captures often have null/fitted
// timing or null snap; see notes). Triggers and tracks are disjoint queries so
// their union is the complete expected track set.
//
// For initial-load / CSS-transition / WAAPI triggers the corpus kind is "enter"
// and startPx/endPx are 0/0: captured kind "animation"/"transition" and range
// null map to that tuple. easing strings are canonical measured values (CSS
// linear() is canonicalized by the browser to
// "linear(0 0%, 0.35 30%, 0.78 70%, 1 100%)").
//
// TRAJECTORY CONTRACT: channel samples are ground truth for scrub-backed
// scroll triggers and the time-backed WAAPI card animation only (33 linear
// offsets 0..1, i / 32). Enter/CSS-transition triggers deliberately omit
// channels because their capture path is a time curve (GSAP/CDP duration +
// easing), not a scroll-position trajectory; Task 12 compares duration/easing
// for those triggers instead. Channel names follow motion evidence channels:
// transform.x/y/scaleX/scaleY/rotate, opacity, width, fontWeight,
// stroke-dashoffset.

export const ANIMWEB_TYPES = ["Translation","Background Transition","Appearance","Masking","Fade In","Text Animation","Scale Up","Color Transition","Line Growth","Fade Out","Rotation","Numeric Counter Animation","Scale Down","Text Substitution","Image Stack Animation","Typewriter Animation","Vertical Stripe Reveal","Appearance & Opacity Changes","Blur Transition","Icon State Animation","Shake","3D Depth Motion","Grid Tile Transition","Icon State Transition","Text Scramble","Twinkling","Card Flip","Font Weight Animation","Horizontal Image Slide","Vertical Image Slide","Logo Morphing","Radial Expansion Animation","Text Fragmentation"] as const;
export type AnimWebType = (typeof ANIMWEB_TYPES)[number];

export const MOTION_BENCH_VIEWPORT = { width: 1440, height: 900 } as const;

export interface FixtureExpectedTrigger {
  query: string;
  kind: "scrub" | "enter";
  startPx?: number;
  endPx?: number;
  tolerancePx?: number;
  pin?: boolean;
  snap?: boolean;
  snapPoints?: number[];
  durationMs?: number;
  easing?: string;
  scrollMode?: "document" | "element";
  scrollRootQuery?: string;
  channels?: { property: string; samples: { offset: number; value: number }[] }[];
}
export interface FixtureExpectedTrack {
  query: string;
  channels?: { property: string; samples: { offset: number; value: number }[] }[];
}
export interface FixtureExpectedInteraction {
  query: string;
  triggerQuery?: string;
  action: "hover" | "focus-visible" | "active" | "click" | "toggle" | "pointer-path";
  props: string[];
  reverse?: boolean;
  pseudo?: "::before" | "::after";
}
export interface MotionFixtureSpec {
  id: string;
  file: string;
  animwebTypes: AnimWebType[];
  mechanisms: string[];
  expected: {
    triggers?: FixtureExpectedTrigger[];
    tracks?: FixtureExpectedTrack[];
    interactions?: FixtureExpectedInteraction[];
    textAnimations?: { query: string; kind: "counter" | "scramble" | "typewriter" | "substitution" | "fragmentation" }[];
    visualTracks?: { query: string; renderer: "canvas-2d" | "webgl" | "lottie" | "rive" | "video" | "unknown" }[];
    filmstrip?: { minScenes: number; maxDurationMs: number };
    smoothScroll?: boolean;
    reducedMotion?: "none" | "reduced" | "same";
  };
  notes?: string;
}

type ChannelSpec = { property: string; samples: { offset: number; value: number }[] };
const SAMPLE_COUNT = 33;
const WAAPI_EASING = "linear(0 0%, 0.35 30%, 0.78 70%, 1 100%)";
const round4 = (value: number): number => {
  const rounded = Math.round(value * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
};
const cubicBezierAt = (x1: number, y1: number, x2: number, y2: number, t: number): number => {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let u = t;
  for (let i = 0; i < 28; i++) {
    const inv = 1 - u;
    const x = 3 * inv * inv * u * x1 + 3 * inv * u * u * x2 + u * u * u;
    if (Math.abs(x - t) < 1e-8) break;
    if (x < t) lo = u;
    else hi = u;
    u = (lo + hi) / 2;
  }
  const inv = 1 - u;
  return 3 * inv * inv * u * y1 + 3 * inv * u * u * y2 + u * u * u;
};
const piecewiseLinear = (stops: [number, number][], t: number): number => {
  if (t <= stops[0]![0]) return stops[0]![1];
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1]!;
    const next = stops[i]!;
    if (t <= next[0]) {
      const span = next[0] - prev[0];
      const u = span > 0 ? (t - prev[0]) / span : 1;
      return prev[1] + (next[1] - prev[1]) * u;
    }
  }
  return stops[stops.length - 1]![1];
};
const easingFn = (name: string): ((t: number) => number) => {
  if (name === WAAPI_EASING) {
    return (t) => piecewiseLinear([[0, 0], [0.3, 0.35], [0.7, 0.78], [1, 1]], t);
  }
  if (name === "linear" || name === "none") return (t) => t;
  if (name === "ease-out") return (t) => cubicBezierAt(0, 0, 0.58, 1, t);
  if (name === "power2.out") return (t) => 1 - Math.pow(1 - t, 3);
  throw new Error(`unsupported corpus easing: ${name}`);
};
const channelFn = (property: string, fn: (t: number) => number): ChannelSpec => ({
  property,
  samples: Array.from({ length: SAMPLE_COUNT }, (_, i) => {
    const offset = i / (SAMPLE_COUNT - 1);
    return { offset, value: round4(fn(offset)) };
  }),
});
const lerpChannel = (property: string, from: number, to: number, easing = "linear"): ChannelSpec => {
  const ease = easingFn(easing);
  return channelFn(property, (t) => from + (to - from) * ease(t));
};
const scaleChannels = (from: number, to: number, easing = "linear"): ChannelSpec[] => [
  lerpChannel("transform.scaleX", from, to, easing),
  lerpChannel("transform.scaleY", from, to, easing),
];
const GSAP_PIN_SNAP_POINTS = [0, 0.25, 0.5, 0.75, 1];
const TWINKLE_OPACITY = (t: number): number =>
  0.2 + 0.8 * t * (0.55 + 0.45 * Math.abs(Math.sin(t * Math.PI * 4)));

export const MOTION_FIXTURE_CORPUS: readonly MotionFixtureSpec[] = [
  {
    id: "css-scroll-translation",
    file: "css-scroll-translation.html",
    animwebTypes: ["Translation", "Fade In", "Scale Up", "Rotation", "Color Transition", "Background Transition"],
    mechanisms: ["css-scroll"],
    expected: {
      triggers: [
        {
          query: "#box",
          kind: "scrub",
          startPx: 500,
          endPx: 700,
          tolerancePx: 16,
          easing: "linear",
          channels: [
            lerpChannel("transform.x", -120, 120),
            ...scaleChannels(0.6, 1),
            lerpChannel("transform.rotate", 0, 90),
            lerpChannel("opacity", 0.2, 1),
          ],
        },
      ],
      tracks: [
        {
          query: "#scroll-track",
          channels: [
            lerpChannel("transform.x", 0, 300),
            lerpChannel("width", 40, 200),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. #box view() entry 0%..entry 100% (top 1400, height 200, viewport 900) => start 500, end 700; #scroll-track scroll(root block) covers doc scroll range 0..2300. 2 captured scroll tracks.",
  },
  {
    id: "gsap-pin-snap-stagger",
    file: "gsap-pin-snap-stagger.html",
    animwebTypes: ["Translation", "Masking", "Blur Transition", "Grid Tile Transition", "Card Flip", "3D Depth Motion"],
    mechanisms: ["gsap"],
    expected: {
      triggers: [
        {
          query: "#pin-stage",
          kind: "scrub",
          startPx: 700,
          endPx: 1600,
          tolerancePx: 16,
          pin: true,
          snap: true,
          snapPoints: GSAP_PIN_SNAP_POINTS,
          durationMs: 1000,
          easing: "none",
          channels: [lerpChannel("opacity", 0.35, 1)],
        },
      ],
      tracks: [
        { query: "#pin-title", channels: [lerpChannel("transform.x", -160, 160)] },
        { query: "#tile-1" },
        { query: "#tile-2" },
      ],
    },
    notes: "Viewport 1440x900 desktop. Runner injects local gsap.min.js + ScrollTrigger.min.js via addInitScript before goto. #pin-stage top 700, ScrollTrigger start top top (700) end +=900 (1600), pin true, scrub true. Snap ground truth lives ONLY on this primary trigger: real GSAP snap object with snapTo array [0,0.25,0.5,0.75,1] (GSAP accepts the array as directional snap points; recorder extracts those points plus delayMs 100000; no identity callback or nonstandard points key). delay 100 defers the real snap tween beyond the capture window so programmatic scroll samples stay monotonic, styles match scrollY, and captureScrollEvidence returns truncated=false with zero limitations. 4 captured scroll tracks (#pin-stage, #pin-title, #tile-1, #tile-2); captured scroll ranges are ~694..1604 for stage/title (tolerance 16 covers pin offset) and track-local ~873..1248 / ~966..1332 for tiles (no channels declared for tiles). GSAP timeline reports 3 children: #pin-stage 1000ms none (opacity+clipPath+filter), #pin-title 1000ms none (x), and the first stagger target #tile-1 with child.duration 500ms none, start 200ms, stagger 100ms (y+z+rotateY+opacity); #tile-2 has no GSAP durationMs because the recorder records only the first target of a multi-target stagger tween. Non-primary triggers have snap null and null/fitted timing; per the track contract expected.tracks declare selector recall/precision + reproducible channels only (tracks have no range/timing/easing/snap fields). Queries resolve live AFTER GSAP pin wraps #pin-stage in .pin-spacer (structural path html+body wrapper: html>body>div:nth-of-type(2)>section). #pin-title transform.x channel is -160->160 linear over the scrub range; #pin-stage opacity 0.35->1.",
  },
  {
    id: "gsap-enter-reveal",
    file: "gsap-enter-reveal.html",
    animwebTypes: ["Appearance", "Fade In", "Masking", "Scale Up", "Grid Tile Transition"],
    mechanisms: ["gsap"],
    expected: {
      triggers: [
        {
          query: "#reveal-stage",
          kind: "enter",
          startPx: 360,
          endPx: 900,
          tolerancePx: 16,
          durationMs: 600,
          easing: "power2.out",
        },
      ],
      tracks: [
        { query: "#reveal-mask" },
        { query: "#reveal-tile-1" },
        { query: "#reveal-tile-2" },
        { query: "#reveal-tile-3" },
        { query: "#reveal-tile-4" },
      ],
    },
    notes: "Viewport 1440x900 desktop. Runner injects local gsap.min.js + ScrollTrigger.min.js via addInitScript before goto. #reveal-stage top 1080; start top 80% => 360, end top 20% => 900; one-shot timeline stage 600ms power2.out, mask 500ms power2.out at +50ms, tiles 450ms power2.out at +100ms stagger 80ms. 6 captured scroll tracks (#reveal-stage, #reveal-mask, #reveal-tile-1..4); GSAP reports 3 children (stage 600ms power2.out, mask 500ms power2.out, first stagger target #reveal-tile-1 child.duration 690ms power2.out, start 100ms, stagger 80ms). Non-primary triggers are observed scroll-enter with collapsed range 363..363 and null duration/easing; #reveal-tile-2..4 have no GSAP timing for the same first-target recorder reason. Per the trigger/track contract, trigger metrics (range 360..900, durationMs 600, easing power2.out) are declared ONLY on expected.triggers; expected.tracks are selector-only and enter triggers omit trajectory channels (time-curve timing is checked via duration/easing, not scroll-snapshot channels). The observed collapsed ~363 start is within tolerance 16 of 360. Queries resolve live after GSAP init.",
  },
  {
    id: "waapi-hybrid",
    file: "waapi-hybrid.html",
    animwebTypes: ["Translation", "Scale Down", "Appearance & Opacity Changes", "Font Weight Animation"],
    mechanisms: ["waapi", "js-raf", "macro"],
    expected: {
      triggers: [
        {
          query: "#waapi-card",
          kind: "enter",
          startPx: 0,
          endPx: 0,
          durationMs: 600,
          easing: WAAPI_EASING,
          channels: [
            lerpChannel("opacity", 0, 1, WAAPI_EASING),
            lerpChannel("transform.x", -80, 0, WAAPI_EASING),
            ...scaleChannels(1.2, 0.9, WAAPI_EASING),
            lerpChannel("fontWeight", 400, 700, WAAPI_EASING),
          ],
        },
      ],
      filmstrip: { minScenes: 1, maxDurationMs: 1200 },
    },
    notes: "Viewport 1440x900 desktop. Initial-load macro: 300ms hold then WAAPI card animation 600ms custom linear() easing (browser/capture canonicalizes to linear(0 0%, 0.35 30%, 0.78 70%, 1 100%)) + rAF spring chip 800ms. Captured trigger is kind animation with range null; corpus convention maps load/animation/transition => kind enter, 0/0 range, startPx=endPx=0. The transform function list translateX(...) scale(...) is decomposed into numeric transform.x/y/scaleX/scaleY/rotate/skewX channels by motion-curves. WAAPI card channels are the time-curve trajectory ground truth (all 33 offsets with 600ms custom easing; kept per trajectory contract). No ambient/infinite animation; macro captures 1 scene, no truncation at 1200ms; captured track count 1 (same selector as trigger).",
  },
  {
    id: "js-raf-scroll",
    file: "js-raf-scroll.html",
    animwebTypes: ["Translation", "Rotation", "Scale Up", "Background Transition"],
    mechanisms: ["js-raf"],
    expected: {
      smoothScroll: false,
      triggers: [
        {
          query: "#raf-panel",
          kind: "scrub",
          startPx: 400,
          endPx: 1000,
          tolerancePx: 16,
          easing: "linear",
          channels: [
            lerpChannel("transform.x", -100, 200),
            lerpChannel("transform.rotate", 0, 45),
            ...scaleChannels(0.8, 1.25),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. Scroll handler queues rAF; progress = clamp((scrollY - 400) / 600, 0, 1). Captured scroll evidence: 1 track (#raf-panel), color/background color nonnumeric channels omitted from numeric ground truth. Native scroll has no smoothing (smoothScroll false expected; no lag false positive).",
  },
  {
    id: "intersection-enter",
    file: "intersection-enter.html",
    animwebTypes: ["Fade In", "Appearance", "Vertical Image Slide"],
    mechanisms: ["intersection-observer"],
    expected: {
      triggers: [
        {
          query: "#io-card",
          kind: "enter",
          startPx: 410,
          endPx: 410,
          tolerancePx: 16,
          durationMs: 450,
          easing: "ease-out",
        },
      ],
      tracks: [{ query: "#io-image" }],
    },
    notes: "Viewport 1440x900 desktop. #io-card top 1200 height 220, body 1800px, viewport 900, IntersectionObserver threshold 0.5 => 50% visible at scrollY 410; scroll sampling quantizes to 420, tolerance 16 covers it. Card opacity + image opacity/translate transitions 450ms ease-out. 2 captured scroll tracks, no truncation. Enter triggers are time-curve CSS transitions, so channels are omitted from both the #io-card trigger and #io-image track (timing/easing are the ground truth; scroll-position channel snapshots are not evaluated for enter/CSS-transition entries).",
  },
  {
    id: "inner-scroller",
    file: "inner-scroller.html",
    animwebTypes: ["Translation", "Fade Out", "Masking"],
    mechanisms: ["inner-scroller"],
    expected: {
      triggers: [
        {
          query: "#inner-card",
          kind: "scrub",
          startPx: 0,
          endPx: 1200,
          tolerancePx: 24,
          pin: true,
          easing: "linear",
          scrollMode: "element",
          scrollRootQuery: "#scroller",
          channels: [
            lerpChannel("transform.x", -100, 100),
            lerpChannel("opacity", 1, 0),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. Document does not scroll; #scroller is the element scroll root (captured selector html>body>div, query #scroller), clientHeight 400, scrollHeight 1600 => element scroll range 0..1200. #inner-card is position:sticky so scroll evidence classifies pin true; 1 captured track with scrollMode element and clip-path (nonnumeric) omitted from numeric channels.",
  },
  {
    id: "lenis-like-smooth-scroll",
    file: "lenis-like-smooth-scroll.html",
    animwebTypes: ["Translation", "Scale Up", "Shake"],
    mechanisms: ["smooth-scroll", "js-raf"],
    expected: {
      smoothScroll: true,
      triggers: [
        {
          query: "#smooth-panel",
          kind: "scrub",
          startPx: 500,
          endPx: 1200,
          tolerancePx: 64,
          easing: "linear",
          channels: [
            lerpChannel("transform.x", -100, 200),
            ...scaleChannels(0.8, 1.2),
            channelFn("transform.rotate", (t) => Math.sin(t * Math.PI * 6) * 8),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. window.scrollTo lerps actual scrollY toward target (factor 0.15/frame) so commanded vs actual scroll lags; scroll evidence detects smoothScroll (lag ~53px > 24) and records observed range ~490..1205 vs formula 500..1200, tolerancePx 64 covers lag. #smooth-panel progress = clamp((scrollY - 500) / 700, 0, 1). 1 captured track.",
  },
  {
    id: "text-counter-scramble",
    file: "text-counter-scramble.html",
    animwebTypes: ["Numeric Counter Animation", "Text Scramble", "Typewriter Animation", "Text Substitution", "Text Fragmentation", "Text Animation"],
    mechanisms: ["js-raf", "macro"],
    expected: {
      textAnimations: [
        { query: "#counter", kind: "counter" },
        { query: "#scramble", kind: "scramble" },
        { query: "#typewriter", kind: "typewriter" },
        { query: "#substitution", kind: "substitution" },
        { query: "#fragmentation", kind: "fragmentation" },
      ],
    },
    notes: "Viewport 1440x900 desktop. 300ms initial hold then finite rAF quantized to 100ms steps: counter 0..1000/1200ms, scramble 1000ms, typewriter 1200ms, substitution 4 steps/1200ms, fragmentation text phases FRAG (0-450ms) -> MENT (450-900ms) -> FRAGMENT (900-1450ms). All 5 are leaf text elements; macro text detection skips ancestor containers (html>body>main no longer emitted). Bounded updates keep text samples <24/selector and runtime mutations <200 => no truncation.",
  },
  {
    id: "svg-line-morph",
    file: "svg-line-morph.html",
    animwebTypes: ["Line Growth", "Logo Morphing", "Radial Expansion Animation"],
    mechanisms: ["js-raf"],
    expected: {
      triggers: [
        {
          query: "#line-path",
          kind: "scrub",
          startPx: 500,
          endPx: 1000,
          tolerancePx: 16,
          easing: "linear",
          channels: [lerpChannel("stroke-dashoffset", 700, 0)],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. #line-path stroke-dashoffset scroll scrub progress = clamp((scrollY - 500) / 500, 0, 1); captured scroll evidence selector html>body>main>svg>path:nth-of-type(1), 1 track, no truncation. #logo-path and #radial-dot use one-shot SMIL (repeatCount 1, fill freeze) instead of indefinite loops; this fixture is scroll-evidence only (no macro pass; SMIL morph is intentionally not declared as a captured text/visual track).",
  },
  {
    id: "canvas-visual-fallback",
    file: "canvas-visual-fallback.html",
    animwebTypes: ["Twinkling", "Masking", "Text Animation"],
    mechanisms: ["canvas", "macro"],
    expected: {
      visualTracks: [{ query: "#fx-canvas", renderer: "canvas-2d" }],
      filmstrip: { minScenes: 1, maxDurationMs: 900 },
    },
    notes: "Viewport 1440x900 desktop. Opaque full-viewport 1440x900 2D canvas shapes (twinkling dots, clipped masking sweep, alpha text) with dark-to-blue background progress drawn by finite rAF loop after 200ms hold for 500ms, then stops. No ambient/infinite animations; captured visual track selector html>body>main>canvas, 16-17 frames (<24 cap), 1 scene, no truncation at 900ms. This fixture intentionally keeps a single scene/finite visual track under the 24-frame cap; multi-scene filmstrip coverage lives in preloader-initial-load and view-transition.",
  },
  {
    id: "micro-hover",
    file: "micro-hover.html",
    animwebTypes: ["Icon State Animation", "Color Transition", "Scale Up", "Masking"],
    mechanisms: ["micro"],
    expected: {
      interactions: [
        { query: "#hover-card", action: "hover", props: ["transform.y", "transform.scaleX", "transform.scaleY", "color", "backgroundColor", "boxShadow"], reverse: true },
        { query: "#hover-card", action: "hover", props: ["color", "clipPath"], reverse: true, pseudo: "::before" },
        { query: "#hover-card", action: "hover", props: ["transform.x", "transform.rotate", "color"], reverse: true, pseudo: "::after" },
        { query: "#hover-card span", triggerQuery: "#hover-card", action: "hover", props: ["transform.x", "color"], reverse: true },
      ],
    },
    notes: "Viewport 1440x900 desktop. #hover-card is a non-focusable div so hover is the only micro action (no UA focus/active noise); descendant label is queried as #hover-card span with triggerQuery #hover-card; ::before mask and ::after arrow pseudo interactions declared. All 4 captured interactions reverse on leave; no empty-prop interactions.",
  },
  {
    id: "micro-focus-active",
    file: "micro-focus-active.html",
    animwebTypes: ["Appearance", "Icon State Transition", "Scale Down", "Translation"],
    mechanisms: ["micro"],
    expected: {
      interactions: [
        { query: "#focus-button", action: "focus-visible", props: ["transform.y", "boxShadow", "outlineColor", "outlineWidth"], reverse: true },
        { query: "#press-button", action: "active", props: ["transform.y", "transform.scaleX", "transform.scaleY", "backgroundColor"], reverse: true },
        { query: "#toggle-button", action: "focus-visible", props: ["outlineColor", "outlineWidth"], reverse: true },
        { query: "#toggle-button", action: "click", props: ["transform.rotate"], reverse: true, pseudo: "::before" },
        { query: "#toggle-button span", triggerQuery: "#toggle-button", action: "click", props: ["transform.y", "opacity", "clipPath"], reverse: true },
        { query: "#toggle-button", action: "toggle", props: ["transform.rotate"], reverse: true, pseudo: "::before" },
        { query: "#toggle-button span", triggerQuery: "#toggle-button", action: "toggle", props: ["transform.y", "opacity", "clipPath"], reverse: true },
      ],
    },
    notes: "Viewport 1440x900 desktop. #focus-button (tabindex=0 div) yields authored focus-visible ring/translate; #press-button (div) yields authored :active press; #toggle-button (button aria-expanded) yields toggle/click on its ::before arrow and descendant #toggle-button span panel, plus the automatic focus-visible ring from the candidate walker (declared). Captured click on #toggle-button with empty changed props is a probe artifact and is ignored per the empty-prop contract. Descendant queries use triggerQuery #toggle-button.",
  },
  {
    id: "micro-pointer-ripple",
    file: "micro-pointer-ripple.html",
    animwebTypes: ["Translation", "Scale Up", "Radial Expansion Animation"],
    mechanisms: ["micro"],
    expected: {
      interactions: [
        { query: "#magnet-knob", action: "pointer-path", props: ["transform.x", "transform.y", "transform.scaleX", "transform.scaleY"], reverse: true },
        { query: "#magnet-knob span", triggerQuery: "#magnet-knob", action: "pointer-path", props: ["transform.scaleX", "transform.scaleY", "opacity"], reverse: true },
        { query: "#magnet-knob", action: "hover", props: ["transform.x", "transform.scaleX", "transform.scaleY"], reverse: true },
        { query: "#magnet-knob span", triggerQuery: "#magnet-knob", action: "hover", props: ["transform.scaleX", "transform.scaleY", "opacity"], reverse: true },
      ],
    },
    notes: "Viewport 1440x900 desktop. data-motion-pointer on #magnet-knob (non-focusable div); pointermove magnetically translates/scales knob and restarts #ripple-ring rippleExpand 480ms (span target), pointerleave resets both => reverse true. The candidate walker also probes these pointer elements with hover (declared; same computed changes). No click/focus/active actions on non-focusable divs. Descendant span queries use triggerQuery #magnet-knob.",
  },
  {
    id: "view-transition",
    file: "view-transition.html",
    animwebTypes: ["Background Transition", "Masking", "Text Substitution", "Horizontal Image Slide"],
    mechanisms: ["view-transition", "micro", "macro"],
    expected: {
      interactions: [
        { query: "#vt-card", action: "focus-visible", props: ["outlineColor", "outlineWidth"], reverse: true },
        { query: "#vt-card", action: "click", props: ["color", "backgroundColor", "clipPath"], reverse: true },
      ],
      textAnimations: [{ query: "#vt-title", kind: "substitution" }],
      filmstrip: { minScenes: 2, maxDurationMs: 1000 },
    },
    notes: "Viewport 1440x900 desktop. 300ms hold then initial route transition via document.startViewTransition; clicking #vt-card toggles route back/forth. Card background/clip-path/color swap (children #vt-image/#vt-title keep fixed light text color so no descendant color interactions), title text substitution Route Alpha -> Route Beta, ::view-transition image slide 320ms. Captured macro text only #vt-title (leaf); 2 scenes at 1000ms, no truncation. Captured graph also has 1 runtime track with selector * from the view-transition pseudo-tree (within the <=1 extra-track allowance) and no declared track. #vt-card anchor focus-visible ring from candidate walker is declared.",
  },
  {
    id: "reduced-motion",
    file: "reduced-motion.html",
    animwebTypes: ["Appearance", "Fade In"],
    mechanisms: ["css-scroll"],
    expected: {
      reducedMotion: "none",
      triggers: [
        {
          query: "#rm-card",
          kind: "scrub",
          startPx: 300,
          endPx: 500,
          tolerancePx: 16,
          easing: "linear",
          channels: [
            lerpChannel("opacity", 0.2, 1),
            lerpChannel("transform.y", 24, 0),
            ...scaleChannels(0.96, 1),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. #rm-card top 1200 height 200, viewport 900 => view() entry 0%..100% range 300..500; 1 captured scroll track. @media (prefers-reduced-motion: reduce) variant sets animation none, opacity 1, transform none (static variant, expected reducedMotion none).",
  },
  {
    id: "grid-tile-3d",
    file: "grid-tile-3d.html",
    animwebTypes: ["Grid Tile Transition", "Card Flip", "3D Depth Motion", "Twinkling", "Image Stack Animation"],
    mechanisms: ["js-raf"],
    expected: {
      triggers: [
        {
          query: "#tile-grid",
          kind: "scrub",
          startPx: 500,
          endPx: 1100,
          tolerancePx: 16,
          easing: "linear",
          channels: [
            lerpChannel("transform.y", 80, 0),
            ...scaleChannels(0.9, 1),
          ],
        },
      ],
      tracks: [
        { query: "#tile-1", channels: [lerpChannel("opacity", 0.35, 1)] },
        { query: "#tile-2", channels: [lerpChannel("opacity", 0.35, 1)] },
        { query: "#tile-3", channels: [lerpChannel("opacity", 0.35, 1)] },
        { query: "#tile-4", channels: [lerpChannel("opacity", 0.35, 1)] },
        {
          query: "#image-stack",
          channels: [
            lerpChannel("transform.y", 60, 0),
            ...scaleChannels(0.9, 1),
            lerpChannel("opacity", 0.2, 1),
          ],
        },
        {
          query: "#twinkle-layer",
          channels: [
            ...scaleChannels(0.9, 1),
            channelFn("opacity", TWINKLE_OPACITY),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. Scroll progress p = clamp((scrollY - 500) / 600, 0, 1) drives: #tile-grid depth/scale (translateY 80->0, scale 0.9->1); #tile-1..4 staggered 3D flip/depth (STAGGER 0.01 progress = 9px within the 12px refinement tolerance; translateZ -180->0, translateY 40->0, rotateX 30->0, rotateY 0->180, opacity 0.35->1 linear over each tile's track-local range); #image-stack depth/scale/opacity; #twinkle-layer finite scroll-driven twinkle (scale 0.9->1, pulsing opacity 0.2 + 0.8*p*(0.55+0.45*|sin(4*pi*p)|), ends 0.64) with no infinite CSS animation. Captured scroll evidence: exactly 7 tracks (#tile-grid trigger + #tile-1..4 + #image-stack + #twinkle-layer), truncated=false, zero limitations (track ranges ~497..1102; tiles track-local; transform channels for tiles are non-planar matrix3d strings so only opacity is declared as numeric track channel). All animated selectors are declared exactly once (trigger + 6 tracks).",
  },
  {
    id: "preloader-initial-load",
    file: "preloader-initial-load.html",
    animwebTypes: ["Background Transition", "Vertical Stripe Reveal", "Masking", "Text Fragmentation", "Image Stack Animation", "Appearance"],
    mechanisms: ["macro"],
    expected: {
      triggers: [
        {
          query: "#preloader",
          kind: "enter",
          startPx: 0,
          endPx: 0,
          durationMs: 900,
          easing: "ease-out",
        },
      ],
      tracks: [
        { query: "#pre-title" },
        { query: "#pre-stripes" },
        { query: "#pre-mask-line" },
        { query: "#pre-image-stack" },
      ],
      textAnimations: [{ query: "#pre-title", kind: "fragmentation" }],
      filmstrip: { minScenes: 2, maxDurationMs: 3000 },
    },
    notes: "Viewport 1440x900 desktop. Initial-load curtain: near-white stripe cover (matches the initial blank paint so the first scene stays stable) holds 300ms then adds .run and slides up in 700ms linear to reveal the dark #preloader; WAAPI/CSS animation on #preloader 900ms ease-out transitions background/opacity from 25% to 78% and holds opacity 0.02 through 100% (trigger kind animation, range null => expected enter 0/0; recorder timing easing is linear while all keyframes carry ease-out, promoted to measured ease-out by motion-graph); CSS transitions on #pre-title 350ms ease-out, #pre-mask-line 500ms ease-out, #pre-image-stack 400ms ease-out (opacity+translate+scale). Progressive title text fragments MOT (0-900ms) -> MOTION (900-1400ms) -> IN MOTION (1400ms+; any observed pair ending in the final phrase classifies as fragmentation); leaf-only macro text emits only #pre-title (html>body>div>h1), not the container. Hidden at 1650ms. Captured graph: 5 tracks total (#preloader trigger + 4 transition targets). Transition targets are declared as selector-only expected.tracks (non-primary transition triggers have null duration/easing and empty channels, so tracks carry no timing/range/easing); the primary #preloader trigger carries the 900ms ease-out load metrics. 2-3 filmstrip scenes at 3000ms (initial cover when captured, dark settled hold, hidden page tail separated by a >200ms capture gap), no truncation.",
  },
];
