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
// TRACK CONTRACT: expected.triggers declares the primary trigger target(s);
// expected.tracks declares every remaining expected captured animated target
// (child tiles/letters/cards/stack/twinkle/CSS-transition targets), disjoint
// from triggers so the union is the complete expected track set. For initial-
// load / CSS-transition / WAAPI triggers the corpus kind is "enter" and
// startPx/endPx are 0/0: captured kind "animation"/"transition" and range null
// map to that tuple. easing strings are canonical measured values (CSS linear()
// is canonicalized by the browser to "linear(0 0%, 0.35 30%, 0.78 70%, 1 100%)").
// Channel names follow motion evidence channels: transform.x/y/scaleX/scaleY/
// rotate, opacity, width, fontWeight, stroke-dashoffset. Samples are 33 linear
// offsets 0..1 (i / 32), matching the runner's aligned trajectory sampling.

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
    tracks?: FixtureExpectedTrigger[];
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
const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);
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
const gsapPinTileOpacity = (index: number): ChannelSpec =>
  channelFn("opacity", (t) =>
    0.25 + 0.75 * clamp01((t - (0.2 + 0.1 * index)) / 0.4),
  );
const gsapPinTileTrack = (index: number, durationMs?: number): FixtureExpectedTrigger => ({
  query: `#tile-${index + 1}`,
  kind: "scrub",
  startPx: 700,
  endPx: 1600,
  tolerancePx: 16,
  snap: true,
  snapPoints: GSAP_PIN_SNAP_POINTS,
  ...(durationMs !== undefined ? { durationMs } : {}),
  easing: "none",
  channels: [gsapPinTileOpacity(index)],
});
const gsapEnterTileTrack = (index: number, durationMs?: number): FixtureExpectedTrigger => ({
  query: `#reveal-tile-${index + 1}`,
  kind: "enter",
  startPx: 360,
  endPx: 900,
  tolerancePx: 16,
  ...(durationMs !== undefined ? { durationMs } : {}),
  easing: "power2.out",
});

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
          kind: "scrub",
          startPx: 0,
          endPx: 2300,
          tolerancePx: 24,
          easing: "linear",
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
        {
          query: "#pin-title",
          kind: "scrub",
          startPx: 700,
          endPx: 1600,
          tolerancePx: 16,
          snap: true,
          snapPoints: GSAP_PIN_SNAP_POINTS,
          durationMs: 1000,
          easing: "none",
          channels: [lerpChannel("transform.x", -160, 160)],
        },
        {
          query: "#pin-mask",
          kind: "scrub",
          startPx: 700,
          endPx: 1600,
          tolerancePx: 16,
          snap: true,
          snapPoints: GSAP_PIN_SNAP_POINTS,
          durationMs: 800,
          easing: "none",
        },
        {
          query: "#pin-blur",
          kind: "scrub",
          startPx: 700,
          endPx: 1600,
          tolerancePx: 16,
          snap: true,
          snapPoints: GSAP_PIN_SNAP_POINTS,
          durationMs: 800,
          easing: "none",
        },
        {
          query: "#pin-depth",
          kind: "scrub",
          startPx: 700,
          endPx: 1600,
          tolerancePx: 16,
          snap: true,
          snapPoints: GSAP_PIN_SNAP_POINTS,
          durationMs: 1000,
          easing: "none",
        },
        gsapPinTileTrack(0, 700),
        gsapPinTileTrack(1),
        gsapPinTileTrack(2),
        gsapPinTileTrack(3),
      ],
    },
    notes: "Viewport 1440x900 desktop. Runner injects local gsap.min.js + ScrollTrigger.min.js via addInitScript before goto. #pin-stage top 700, ScrollTrigger start top top (700) end +=900 (1600), pin true, scrub true, snap snapTo [0,0.25,0.5,0.75,1] delay 0.02 => delayMs 20. 9 captured scroll tracks (#pin-stage + 5 stage children + #tile-1..4); GSAP timeline reports 6 children (stage 1000ms none, title 1000, mask 800, blur 800, depth 1000, first stagger target #tile-1 with child.duration 700ms none); readGsapChild records only the first target of the multi-target stagger tween, so #tile-2..4 have no GSAP durationMs and remain scroll-evidence tracks. Queries resolve live AFTER GSAP pin wraps #pin-stage in .pin-spacer (structural path html>body>div:nth-of-type(2)>section). Tile opacity channels: 0.25->1 linear, tile i starts at timeline 0.2+0.1*i over 0.4s, timeline total 1s.",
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
          channels: [lerpChannel("opacity", 0, 1, "power2.out")],
        },
      ],
      tracks: [
        {
          query: "#reveal-mask",
          kind: "enter",
          startPx: 360,
          endPx: 900,
          tolerancePx: 16,
          durationMs: 500,
          easing: "power2.out",
        },
        gsapEnterTileTrack(0, 690),
        gsapEnterTileTrack(1),
        gsapEnterTileTrack(2),
        gsapEnterTileTrack(3),
      ],
    },
    notes: "Viewport 1440x900 desktop. Runner injects local gsap.min.js + ScrollTrigger.min.js via addInitScript before goto. #reveal-stage top 1080; start top 80% => 360, end top 20% => 900; one-shot timeline stage 600ms power2.out, mask 500ms power2.out at +50ms, tiles 450ms power2.out at +100ms stagger 80ms. 6 captured scroll tracks (#reveal-stage, #reveal-mask, #reveal-tile-1..4); GSAP reports 3 children (stage 600 power2.out, mask 500 power2.out, first stagger target #reveal-tile-1 child.duration 690ms power2.out); #reveal-tile-2..4 have no GSAP durationMs for the same first-target recorder reason. GSAP registry range is 360..900; observed scroll-enter collapses to first-change point (~363), within tolerance 16. Queries resolve live after GSAP init.",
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
    notes: "Viewport 1440x900 desktop. Initial-load macro: 300ms hold then WAAPI card animation 600ms custom linear() easing (browser/capture canonicalizes to linear(0 0%, 0.35 30%, 0.78 70%, 1 100%)) + rAF spring chip 800ms. Captured trigger is kind animation with range null; corpus convention maps load/animation/transition => kind enter, 0/0 range, startPx=endPx=0. The transform function list translateX(...) scale(...) is decomposed into numeric transform.x/y/scaleX/scaleY/rotate/skewX channels by motion-curves. No ambient/infinite animation; macro captures 1 scene, no truncation at 1200ms.",
  },
  {
    id: "js-raf-scroll",
    file: "js-raf-scroll.html",
    animwebTypes: ["Translation", "Rotation", "Scale Up", "Background Transition"],
    mechanisms: ["js-raf"],
    expected: {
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
    notes: "Viewport 1440x900 desktop. Scroll handler queues rAF; progress = clamp((scrollY - 400) / 600, 0, 1). Captured scroll evidence: 1 track (#raf-panel), color/background color nonnumeric channels omitted from numeric ground truth.",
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
          channels: [lerpChannel("opacity", 0, 1, "ease-out")],
        },
      ],
      tracks: [
        {
          query: "#io-image",
          kind: "enter",
          startPx: 410,
          endPx: 410,
          tolerancePx: 16,
          durationMs: 450,
          easing: "ease-out",
          channels: [
            lerpChannel("opacity", 0.2, 1, "ease-out"),
            lerpChannel("transform.y", 80, 0, "ease-out"),
          ],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. #io-card top 1200 height 220, body 1800px, viewport 900, IntersectionObserver threshold 0.5 => 50% visible at scrollY 410; scroll sampling quantizes to 420, tolerance 16 covers it. Card opacity + image opacity/translate transitions 450ms ease-out. 2 captured scroll tracks, no truncation.",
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
    notes: "Viewport 1440x900 desktop. Opaque full-viewport 1440x900 2D canvas shapes (twinkling dots, clipped masking sweep, alpha text) with dark-to-blue background progress drawn by finite rAF loop after 200ms hold for 500ms, then stops. No ambient/infinite animations; captured visual track selector html>body>main>canvas, 16-17 frames (<24 cap), 1 scene, no truncation at 900ms.",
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
        {
          query: "#image-stack",
          kind: "scrub",
          startPx: 500,
          endPx: 1100,
          tolerancePx: 16,
          easing: "linear",
          channels: [
            lerpChannel("transform.y", 60, 0),
            ...scaleChannels(0.9, 1),
            lerpChannel("opacity", 0.2, 1),
          ],
        },
        {
          query: "#twinkle-layer",
          kind: "scrub",
          startPx: 500,
          endPx: 1100,
          tolerancePx: 16,
          easing: "linear",
          channels: [lerpChannel("opacity", 0.2, 1)],
        },
      ],
    },
    notes: "Viewport 1440x900 desktop. Scroll progress = clamp((scrollY - 500) / 600, 0, 1) drives #tile-grid depth/scale, #image-stack depth/scale/opacity and #twinkle-layer opacity only; no per-tile/per-card/per-twinkle JS or infinite CSS animations (removed nonessential child loops). Captured scroll evidence: exactly 3 tracks (#tile-grid, #image-stack, #twinkle-layer), no truncation limits.",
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
        { query: "#pre-title", kind: "enter", startPx: 0, endPx: 0, durationMs: 350, easing: "ease-out" },
        { query: "#pre-stripes", kind: "enter", startPx: 0, endPx: 0, durationMs: 420, easing: "ease-out" },
        { query: "#pre-mask-line", kind: "enter", startPx: 0, endPx: 0, durationMs: 500, easing: "ease-out" },
        { query: "#pre-image-stack", kind: "enter", startPx: 0, endPx: 0, durationMs: 400, easing: "ease-out" },
      ],
      textAnimations: [{ query: "#pre-title", kind: "fragmentation" }],
      filmstrip: { minScenes: 2, maxDurationMs: 1500 },
    },
    notes: "Viewport 1440x900 desktop. Initial-load curtain: 300ms hold then adds .run; WAAPI/CSS animation on #preloader 900ms ease-out (trigger kind animation, range null => expected enter 0/0; recorder timing easing is linear while all keyframes carry ease-out, promoted to measured ease-out by motion-graph); CSS transitions on #pre-stripes 420ms ease-out (translateY -100%), #pre-title 350ms ease-out, #pre-mask-line 500ms ease-out, #pre-image-stack 400ms ease-out (opacity+translate+scale). Split title text fragments MOT (0-500ms) -> ION (500-800ms) -> MOTION (800ms+); leaf-only macro text emits only #pre-title (html>body>div>h1), not the container. Hidden at 1350ms. Captured graph: 5 tracks total (#preloader trigger + 4 transition tracks), 2 filmstrip scenes at 1500ms, no truncation.",
  },
];
