// Deterministic offline benchmark corpus for motion learning (spec §15.1).
// GSAP fixtures expect the runner to inject local
// node_modules/gsap/dist/gsap.min.js + ScrollTrigger.min.js via addInitScript
// before navigation; the fixture HTML itself has no external script tags.
// Channel names follow motion evidence channels: transform.x/y/scaleX/scaleY/
// rotate, opacity, width, fontWeight, stroke-dashoffset. Samples are 33 linear
// offsets 0..1 (i / 32), matching the runner's aligned trajectory sampling.

export const ANIMWEB_TYPES = ["Translation","Background Transition","Appearance","Masking","Fade In","Text Animation","Scale Up","Color Transition","Line Growth","Fade Out","Rotation","Numeric Counter Animation","Scale Down","Text Substitution","Image Stack Animation","Typewriter Animation","Vertical Stripe Reveal","Appearance & Opacity Changes","Blur Transition","Icon State Animation","Shake","3D Depth Motion","Grid Tile Transition","Icon State Transition","Text Scramble","Twinkling","Card Flip","Font Weight Animation","Horizontal Image Slide","Vertical Image Slide","Logo Morphing","Radial Expansion Animation","Text Fragmentation"] as const;
export type AnimWebType = (typeof ANIMWEB_TYPES)[number];
export interface FixtureExpectedTrigger {
  query: string; kind: "scrub" | "enter"; startPx?: number; endPx?: number; tolerancePx?: number;
  pin?: boolean; snap?: boolean; durationMs?: number; easing?: string;
  channels?: { property: string; samples: { offset: number; value: number }[] }[];
}
export interface MotionFixtureSpec {
  id: string; file: string; animwebTypes: AnimWebType[]; mechanisms: string[];
  expected: {
    triggers?: FixtureExpectedTrigger[];
    interactions?: { query: string; action: "hover" | "focus-visible" | "active" | "click" | "toggle" | "pointer-path"; props: string[]; reverse?: boolean; pseudo?: string }[];
    textAnimations?: { query: string; kind: "counter" | "scramble" | "typewriter" | "substitution" | "fragmentation" }[];
    visualTracks?: { query: string; renderer: "canvas-2d" | "webgl" | "lottie" | "rive" | "video" | "unknown" }[];
    filmstrip?: { minScenes: number; maxDurationMs: number };
  };
  notes?: string;
}

type ChannelSpec = { property: string; samples: { offset: number; value: number }[] };
const SAMPLE_COUNT = 33;
const WAAPI_EASING = "linear(0, 0.35 30%, 0.78 70%, 1)";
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
    notes: "view() entry 0%..entry 100% for #box (top 1400, height 200, viewport 900) and scroll(root block) for #scroll-track over maxScroll 2300.",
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
          easing: "none",
          channels: [lerpChannel("opacity", 0.35, 1)],
        },
      ],
    },
    notes: "Runner injects local gsap.min.js + ScrollTrigger.min.js via addInitScript before goto. ScrollTrigger trigger #pin-stage start top top (top 700) end +=900, pin true, scrub true, snapTo [0,0.25,0.5,0.75,1]; timeline total duration 1s ease none.",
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
    },
    notes: "Runner injects local gsap.min.js + ScrollTrigger.min.js via addInitScript before goto. #reveal-stage top 1080; start top 80% => 360, end top 20% => 900; one-shot timeline 0.6s power2.out. GSAP registry reports range 360..900; observed scroll-enter collapses to first-change point (~363).",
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
    },
    notes: "Initial-load: 300ms initial hold, then WAAPI card animation 600ms custom linear() easing (browser canonicalizes easing to linear(0 0%, 0.35 30%, 0.78 70%, 1 100%)) + rAF spring chip 800ms.",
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
    notes: "Scroll handler queues rAF; progress = clamp((scrollY - 400) / 600, 0, 1).",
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
    notes: "#io-card top 1200 height 220, viewport 900, IntersectionObserver threshold 0.5 => 50% visible at scrollY 410; card opacity and image slide transitions 450ms ease-out.",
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
          channels: [
            lerpChannel("transform.x", -100, 100),
            lerpChannel("opacity", 1, 0),
          ],
        },
      ],
    },
    notes: "Document does not scroll; #scroller clientHeight 400, scrollHeight 1600 => element scroll range 0..1200; #inner-card is position:sticky so scroll evidence classifies pin true.",
  },
  {
    id: "lenis-like-smooth-scroll",
    file: "lenis-like-smooth-scroll.html",
    animwebTypes: ["Translation", "Scale Up", "Shake"],
    mechanisms: ["smooth-scroll", "js-raf"],
    expected: {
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
    notes: "window.scrollTo lerps actual scrollY toward target (factor 0.15/frame) so commanded vs actual scroll lags; #smooth-panel progress = clamp((scrollY - 500) / 700, 0, 1); tolerancePx covers lag.",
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
    notes: "300ms initial hold then finite rAF text loops: counter 0..1000/1200ms, scramble 1000ms, typewriter 1200ms, substitution 4 steps/1200ms, fragmentation text phases FRAG (0-450ms) -> MENT (450-900ms) -> FRAGMENT (900-1450ms).",
  },
  {
    id: "svg-line-morph",
    file: "svg-line-morph.html",
    animwebTypes: ["Line Growth", "Logo Morphing", "Radial Expansion Animation"],
    mechanisms: ["js-raf", "macro"],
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
    notes: "stroke-dashoffset scroll scrub progress = clamp((scrollY - 500) / 500, 0, 1); #logo-path and #radial-dot use SMIL 1.6s repeatCount indefinite.",
  },
  {
    id: "canvas-visual-fallback",
    file: "canvas-visual-fallback.html",
    animwebTypes: ["Twinkling", "Masking", "Text Animation"],
    mechanisms: ["canvas", "macro"],
    expected: {
      visualTracks: [{ query: "#fx-canvas", renderer: "canvas-2d" }],
      filmstrip: { minScenes: 2, maxDurationMs: 3200 },
    },
    notes: "Opaque full-viewport 1440x900 2D canvas shapes (twinkling dots, clipped masking sweep, alpha text) with dark-to-blue background progress drawn by finite rAF loop after 300ms hold for 2400ms, plus subtle ambient brightness animation.",
  },
  {
    id: "micro-hover",
    file: "micro-hover.html",
    animwebTypes: ["Icon State Animation", "Color Transition", "Scale Up", "Masking"],
    mechanisms: ["micro"],
    expected: {
      interactions: [
        { query: "#hover-card", action: "hover", props: ["transform.y", "transform.scaleX", "transform.scaleY", "color", "backgroundColor", "boxShadow"], reverse: true },
        { query: "#hover-card span", action: "hover", props: ["transform.x", "color"], reverse: true },
        { query: "#hover-card", action: "hover", props: ["clipPath", "color"], reverse: true, pseudo: "::before" },
        { query: "#hover-card", action: "hover", props: ["transform.x", "transform.rotate", "color"], reverse: true, pseudo: "::after" },
      ],
    },
    notes: "Hover card with descendant label, ::before clip-path mask reveal, ::after arrow rotation; all transitions reverse on leave.",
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
        { query: "#toggle-button", action: "toggle", props: ["opacity", "transform.y", "clipPath"], reverse: true },
        { query: "#toggle-button", action: "toggle", props: ["transform.rotate"], reverse: true, pseudo: "::before" },
      ],
    },
    notes: "focus-visible ring/translate, :active press scale down, click accordion toggle with ::before icon rotation and panel transition.",
  },
  {
    id: "micro-pointer-ripple",
    file: "micro-pointer-ripple.html",
    animwebTypes: ["Translation", "Scale Up", "Radial Expansion Animation"],
    mechanisms: ["micro"],
    expected: {
      interactions: [
        { query: "#magnet-knob", action: "pointer-path", props: ["transform.x", "transform.y", "transform.scaleX", "transform.scaleY"], reverse: true },
        { query: "#magnet-knob", action: "click", props: ["transform.scaleX", "transform.scaleY", "opacity"], reverse: false },
      ],
    },
    notes: "data-motion-pointer on #magnet-knob; pointermove magnetically translates/scales knob, pointerleave reverses; pointerdown re-triggers #ripple-ring rippleExpand 480ms.",
  },
  {
    id: "view-transition",
    file: "view-transition.html",
    animwebTypes: ["Background Transition", "Masking", "Text Substitution", "Horizontal Image Slide"],
    mechanisms: ["view-transition", "micro", "macro"],
    expected: {
      interactions: [
        { query: "#vt-card", action: "click", props: ["backgroundColor", "clipPath", "color"], reverse: true },
      ],
      textAnimations: [{ query: "#vt-title", kind: "substitution" }],
      filmstrip: { minScenes: 2, maxDurationMs: 1000 },
    },
    notes: "300ms hold then an initial route transition via document.startViewTransition; clicking #vt-card toggles route back/forth; card background/clip-path/color swap, title text substitution, ::view-transition image slide 320ms.",
  },
  {
    id: "reduced-motion",
    file: "reduced-motion.html",
    animwebTypes: ["Appearance", "Fade In"],
    mechanisms: ["css-scroll"],
    expected: {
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
    notes: "Same scroll-driven reveal as normal; @media (prefers-reduced-motion: reduce) sets animation none, opacity 1, transform none (static variant).",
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
    },
    notes: "Scroll progress = clamp((scrollY - 500) / 600, 0, 1) drives grid depth/scale and staggered tile flip/translateZ (rotateY 0..180, translateZ -180..0) plus image stack and finite twinkle keyframes.",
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
      textAnimations: [{ query: "#pre-title", kind: "fragmentation" }],
      filmstrip: { minScenes: 2, maxDurationMs: 1600 },
    },
    notes: "Initial-load curtain: 300ms hold then adds .run; 5 vertical stripes stagger 80ms/420ms, split title text fragments MOT (0-500ms) -> ION (500-800ms) -> MOTION (800ms+) with letter transitions, mask bar 500ms, image stack 400ms, background fade 900ms; hidden at 1350ms.",
  },
];
