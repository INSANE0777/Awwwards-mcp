import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ANIMWEB_TYPES,
  MOTION_BENCH_VIEWPORT,
  MOTION_FIXTURE_CORPUS,
} from "../scripts/motion-bench/corpus.js";
import { structuralSelectorPath } from "../scripts/motion-bench/selectors.js";
import { VIEWPORT_PROFILES } from "../src/viewport.js";

const EXPECTED_ANIMWEB_TYPES = [
  "Translation",
  "Background Transition",
  "Appearance",
  "Masking",
  "Fade In",
  "Text Animation",
  "Scale Up",
  "Color Transition",
  "Line Growth",
  "Fade Out",
  "Rotation",
  "Numeric Counter Animation",
  "Scale Down",
  "Text Substitution",
  "Image Stack Animation",
  "Typewriter Animation",
  "Vertical Stripe Reveal",
  "Appearance & Opacity Changes",
  "Blur Transition",
  "Icon State Animation",
  "Shake",
  "3D Depth Motion",
  "Grid Tile Transition",
  "Icon State Transition",
  "Text Scramble",
  "Twinkling",
  "Card Flip",
  "Font Weight Animation",
  "Horizontal Image Slide",
  "Vertical Image Slide",
  "Logo Morphing",
  "Radial Expansion Animation",
  "Text Fragmentation",
] as const;

const FIXTURE_ROOT = join(process.cwd(), "scripts/motion-bench/fixtures");
const readFixture = (file: string): string => readFileSync(join(FIXTURE_ROOT, file), "utf8");
const fixtureById = (id: string) => MOTION_FIXTURE_CORPUS.find((f) => f.id === id)!;

describe("motion benchmark corpus", () => {
  it("is self-contained, mapped to all 33 AnimWeb-Bench types, and covers mechanisms", () => {
    expect(MOTION_FIXTURE_CORPUS.length).toBeGreaterThanOrEqual(16);
    const covered = new Set(MOTION_FIXTURE_CORPUS.flatMap((f) => f.animwebTypes));
    expect([...covered].sort()).toEqual([...ANIMWEB_TYPES].sort());
    expect(new Set(MOTION_FIXTURE_CORPUS.map((f) => f.id)).size).toBe(MOTION_FIXTURE_CORPUS.length);
    const root = join(process.cwd(), "scripts/motion-bench/fixtures");
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      const file = join(root, fixture.file);
      expect(existsSync(file), fixture.file).toBe(true);
      const html = readFileSync(file, "utf8");
      expect(html, fixture.file).not.toMatch(/(?:src|href)\s*=\s*["']https?:\/\//i);
      expect(html, fixture.file).not.toMatch(/fetch\s*\(|XMLHttpRequest|WebSocket/);
      expect(fixture.expected.triggers || fixture.expected.interactions || fixture.expected.textAnimations || fixture.expected.visualTracks).toBeTruthy();
    }
    const mechanisms = new Set(MOTION_FIXTURE_CORPUS.flatMap((f) => f.mechanisms));
    for (const m of ["css-scroll", "gsap", "waapi", "js-raf", "intersection-observer", "inner-scroller", "smooth-scroll", "micro", "macro", "canvas", "view-transition"]) expect(mechanisms.has(m), m).toBe(true);
  });

  it("defines the exact AnimWeb-Bench taxonomy and the 18 deterministic fixture pages", () => {
    expect(ANIMWEB_TYPES).toEqual(EXPECTED_ANIMWEB_TYPES);
    expect(new Set(ANIMWEB_TYPES).size).toBe(33);
    expect(MOTION_FIXTURE_CORPUS).toHaveLength(18);
    expect(new Set(MOTION_FIXTURE_CORPUS.map((f) => f.file)).size).toBe(18);
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      expect(fixture.file).toBe(`${fixture.id}.html`);
      expect(fixture.mechanisms.length, fixture.id).toBeGreaterThan(0);
      expect(fixture.animwebTypes.length, fixture.id).toBeGreaterThan(0);
      for (const type of fixture.animwebTypes) expect(ANIMWEB_TYPES, fixture.id).toContain(type);
    }
  });

  it("encodes the desktop viewport and documents it in every fixture note", () => {
    expect(MOTION_BENCH_VIEWPORT).toEqual({ width: 1440, height: 900 });
    expect(MOTION_BENCH_VIEWPORT).toEqual({
      width: VIEWPORT_PROFILES.desktop.width,
      height: VIEWPORT_PROFILES.desktop.height,
    });
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      expect(fixture.file, fixture.id).toBe(`${fixture.id}.html`);
      expect(fixture.notes, fixture.id).toContain("Viewport 1440x900 desktop.");
      expect(fixture.notes, fixture.id).toContain("1440x900");
    }
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      if ((fixture.expected.triggers ?? []).length === 0 && (fixture.expected.tracks ?? []).length === 0) continue;
      expect(fixture.notes, fixture.id).toMatch(/px range|range|scroll|viewport/i);
    }
  });

  it("keeps every fixture offline and free of remote resources or network APIs", () => {
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      const html = readFixture(fixture.file);
      expect(html, fixture.file).not.toMatch(/https?:\/\//i);
      expect(html, fixture.file).not.toMatch(/<script[^>]+\bsrc\s*=/i);
      expect(html, fixture.file).not.toMatch(/<link[^>]+\bhref\s*=/i);
      expect(html, fixture.file).not.toMatch(/@import\s/i);
      expect(html, fixture.file).not.toMatch(/url\(\s*["']?https?:/i);
      expect(html, fixture.file).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/);
    }
  });

  it("has no infinite or indefinite animations left in any fixture", () => {
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      const html = readFixture(fixture.file);
      expect(html, fixture.file).not.toMatch(/\binfinite\b/i);
      expect(html, fixture.file).not.toMatch(/\bindefinite\b/i);
      expect(html, fixture.file).not.toMatch(/repeatCount\s*=\s*["']indefinite/i);
      expect(html, fixture.file).not.toMatch(/animation-iteration-count\s*:\s*infinite/i);
      if (/repeatCount\s*=/.test(html)) {
        expect(html, fixture.file).toMatch(/repeatCount\s*=\s*["'](?:1|\d+)["']/);
      }
    }
  });

  it("declares every expected captured track with concrete ground truth", () => {
    const expectedTrackTargets: Record<string, number> = {
      "css-scroll-translation": 2,
      "gsap-pin-snap-stagger": 4,
      "gsap-enter-reveal": 6,
      "waapi-hybrid": 1,
      "js-raf-scroll": 1,
      "intersection-enter": 2,
      "inner-scroller": 1,
      "lenis-like-smooth-scroll": 1,
      "text-counter-scramble": 0,
      "svg-line-morph": 1,
      "canvas-visual-fallback": 0,
      "micro-hover": 0,
      "micro-focus-active": 0,
      "micro-pointer-ripple": 0,
      "view-transition": 0,
      "reduced-motion": 1,
      "grid-tile-3d": 7,
      "preloader-initial-load": 5,
    };
    expect(Object.keys(expectedTrackTargets)).toHaveLength(18);
    for (const [id, count] of Object.entries(expectedTrackTargets)) {
      const fixture = fixtureById(id);
      expect(fixture, id).toBeTruthy();
      const declared = (fixture.expected.triggers ?? []).length + (fixture.expected.tracks ?? []).length;
      expect(declared, id).toBe(count);
      const queries = [
        ...(fixture.expected.triggers ?? []),
        ...(fixture.expected.tracks ?? []),
      ].map((t) => t.query);
      expect(new Set(queries).size, `${id} duplicate track/trigger query`).toBe(queries.length);
      for (const track of fixture.expected.tracks ?? []) {
        const keys = Object.keys(track).sort();
        expect(keys, `${id} ${track.query} track keys`).toEqual(
          keys.includes("channels") ? ["channels", "query"] : ["query"],
        );
      }
    }
    const pin = fixtureById("gsap-pin-snap-stagger");
    expect(pin.expected.triggers).toHaveLength(1);
    expect(pin.expected.triggers![0]).toMatchObject({
      query: "#pin-stage",
      kind: "scrub",
      startPx: 700,
      endPx: 1600,
      pin: true,
      snap: true,
      snapPoints: [0, 0.25, 0.5, 0.75, 1],
      durationMs: 1000,
      easing: "none",
    });
    expect(pin.expected.tracks!.map((t) => t.query)).toEqual([
      "#pin-title",
      "#tile-1",
      "#tile-2",
    ]);
    expect(pin.expected.tracks![0]!.channels!.map((c) => c.property)).toEqual(["transform.x"]);
    expect(pin.expected.tracks!.slice(1).every((t) => t.channels === undefined)).toBe(true);
    expect(pin.notes).toMatch(/pin-spacer/);
    expect(pin.notes).toMatch(/real GSAP snap object with snapTo array/);
    expect(pin.notes).toMatch(/truncated=false/);
    const pinHtml = readFixture(pin.file);
    expect(pinHtml).toContain("snapTo: [0, 0.25, 0.5, 0.75, 1]");
    expect(pinHtml).not.toMatch(/\bpoints\s*:/);
    expect(pinHtml).not.toMatch(/snapTo\s*:\s*function/);

    const snapTriggers = MOTION_FIXTURE_CORPUS.flatMap((f) =>
      (f.expected.triggers ?? []).filter((t) => t.snap === true || t.snapPoints !== undefined).map((t) => `${f.id}:${t.query}`),
    );
    expect(snapTriggers).toEqual(["gsap-pin-snap-stagger:#pin-stage"]);
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      expect((fixture.expected.tracks ?? []).some((t) => "snap" in t || "snapPoints" in t), fixture.id).toBe(false);
    }

    const enter = fixtureById("gsap-enter-reveal");
    expect(enter.expected.triggers![0]).toMatchObject({
      query: "#reveal-stage",
      kind: "enter",
      startPx: 360,
      endPx: 900,
      durationMs: 600,
      easing: "power2.out",
    });
    expect(enter.expected.triggers![0]!.channels).toBeUndefined();
    expect(enter.expected.tracks!.map((t) => t.query)).toEqual([
      "#reveal-mask",
      "#reveal-tile-1",
      "#reveal-tile-2",
      "#reveal-tile-3",
      "#reveal-tile-4",
    ]);
    expect(enter.expected.tracks!.every((t) => t.channels === undefined)).toBe(true);
    expect(enter.notes).toMatch(/363/);
    // Enter/CSS-transition triggers omit trajectory channels; WAAPI card keeps them.
    expect(fixtureById("intersection-enter").expected.triggers![0]!.channels).toBeUndefined();
    expect(fixtureById("intersection-enter").expected.tracks!.every((t) => t.channels === undefined)).toBe(true);
    expect(fixtureById("preloader-initial-load").expected.triggers![0]!.channels).toBeUndefined();
    expect(fixtureById("waapi-hybrid").expected.triggers![0]!.channels!.map((c) => c.property)).toEqual([
      "opacity",
      "transform.x",
      "transform.scaleX",
      "transform.scaleY",
      "fontWeight",
    ]);

    for (const id of ["waapi-hybrid", "preloader-initial-load"]) {
      const loadTrigger = fixtureById(id).expected.triggers![0]!;
      expect(loadTrigger.kind, id).toBe("enter");
      expect(loadTrigger.startPx, id).toBe(0);
      expect(loadTrigger.endPx, id).toBe(0);
      expect(loadTrigger.easing, id).toBeTruthy();
      expect(loadTrigger.durationMs, id).toBeGreaterThan(0);
    }
    expect(fixtureById("preloader-initial-load").expected.tracks).toHaveLength(4);
    expect(fixtureById("preloader-initial-load").expected.tracks!.map((t) => t.query)).toEqual([
      "#pre-title",
      "#pre-stripes",
      "#pre-mask-line",
      "#pre-image-stack",
    ]);
    const grid = fixtureById("grid-tile-3d");
    expect(grid.expected.tracks!.map((t) => t.query)).toEqual([
      "#tile-1",
      "#tile-2",
      "#tile-3",
      "#tile-4",
      "#image-stack",
      "#twinkle-layer",
    ]);
    expect(grid.expected.triggers![0]!.channels!.map((c) => c.property)).toEqual([
      "transform.y",
      "transform.scaleX",
      "transform.scaleY",
    ]);
    expect(grid.expected.tracks!.find((t) => t.query === "#twinkle-layer")!.channels!.map((c) => c.property)).toEqual([
      "transform.scaleX",
      "transform.scaleY",
      "opacity",
    ]);
    expect(grid.notes).toMatch(/7 tracks/);
    const inner = fixtureById("inner-scroller").expected.triggers![0]!;
    expect(inner).toMatchObject({
      query: "#inner-card",
      startPx: 0,
      endPx: 1200,
      pin: true,
      scrollMode: "element",
      scrollRootQuery: "#scroller",
    });
    expect(readFixture("inner-scroller.html")).toContain('id="scroller"');
    expect(fixtureById("lenis-like-smooth-scroll").expected.smoothScroll).toBe(true);
    expect(fixtureById("js-raf-scroll").expected.smoothScroll).toBe(false);
    expect(fixtureById("reduced-motion").expected.reducedMotion).toBe("none");
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      for (const trigger of fixture.expected.triggers ?? []) {
        if (trigger.kind === "scrub") {
          expect(trigger.tolerancePx, `${fixture.id} ${trigger.query} tolerancePx`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("declares resolvable ground truth with concrete ranges, timings, channels, actions and renderers", () => {
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      const html = readFixture(fixture.file);
      const triggers = fixture.expected.triggers ?? [];
      const tracks = fixture.expected.tracks ?? [];
      const scrollRoots = triggers.flatMap((t) => (t.scrollRootQuery ? [t.scrollRootQuery] : []));
      const queries = [
        ...triggers.map((t) => t.query),
        ...tracks.map((t) => t.query),
        ...scrollRoots,
        ...(fixture.expected.interactions ?? []).map((i) => i.query),
        ...(fixture.expected.interactions ?? []).flatMap((i) => (i.triggerQuery ? [i.triggerQuery] : [])),
        ...(fixture.expected.textAnimations ?? []).map((t) => t.query),
        ...(fixture.expected.visualTracks ?? []).map((v) => v.query),
      ];
      expect(queries.length, fixture.id).toBeGreaterThan(0);
      for (const query of queries) {
        expect(query, fixture.id).toMatch(/^#[A-Za-z][A-Za-z0-9_-]*(?:\s+[a-z][a-z0-9-]*)?$/);
        const id = /^#([A-Za-z][A-Za-z0-9_-]*)/.exec(query)![1]!;
        expect(html, `${fixture.id} ${query}`).toContain(`id="${id}"`);
      }
      expect(
        fixture.expected.triggers !== undefined ||
          fixture.expected.tracks !== undefined ||
          fixture.expected.interactions !== undefined ||
          fixture.expected.textAnimations !== undefined ||
          fixture.expected.visualTracks !== undefined,
        fixture.id,
      ).toBe(true);
      const assertChannels = (channels: { property: string; samples: { offset: number; value: number }[] }[] | undefined, label: string) => {
        for (const channel of channels ?? []) {
          expect(channel.property.length, label).toBeGreaterThan(0);
          expect(channel.samples.length, label).toBeGreaterThanOrEqual(2);
          let previous = -1;
          for (const sample of channel.samples) {
            expect(sample.offset, label).toBeGreaterThanOrEqual(0);
            expect(sample.offset, label).toBeLessThanOrEqual(1);
            expect(sample.offset, label).toBeGreaterThan(previous);
            expect(Number.isFinite(sample.value), label).toBe(true);
            previous = sample.offset;
          }
        }
      };
      for (const trigger of triggers) {
        expect(["scrub", "enter"], fixture.id).toContain(trigger.kind);
        expect(typeof trigger.startPx, fixture.id).toBe("number");
        expect(typeof trigger.endPx, fixture.id).toBe("number");
        expect(Number.isFinite(trigger.startPx), fixture.id).toBe(true);
        expect(Number.isFinite(trigger.endPx), fixture.id).toBe(true);
        expect(trigger.startPx!, fixture.id).toBeGreaterThanOrEqual(0);
        expect(trigger.endPx!, fixture.id).toBeGreaterThanOrEqual(trigger.startPx!);
        if (trigger.kind === "scrub") expect(trigger.startPx!, fixture.id).toBeLessThan(trigger.endPx!);
        if (trigger.tolerancePx !== undefined) expect(trigger.tolerancePx, fixture.id).toBeGreaterThan(0);
        if (trigger.durationMs !== undefined) expect(trigger.durationMs, fixture.id).toBeGreaterThan(0);
        if (trigger.easing !== undefined) expect(trigger.easing.length, fixture.id).toBeGreaterThan(0);
        if (trigger.scrollRootQuery !== undefined) expect(trigger.scrollMode, `${fixture.id} ${trigger.query}`).toBe("element");
        if (trigger.snap === true) {
          expect(Array.isArray(trigger.snapPoints), `${fixture.id} ${trigger.query}`).toBe(true);
          const points = trigger.snapPoints!;
          expect(points.length, fixture.id).toBeGreaterThanOrEqual(2);
          expect(points, fixture.id).toEqual([...points].sort((a, b) => a - b));
          expect(points[0], fixture.id).toBeGreaterThanOrEqual(0);
          expect(points[points.length - 1], fixture.id).toBeLessThanOrEqual(1);
        } else if (trigger.snapPoints !== undefined) {
          throw new Error(`${fixture.id} ${trigger.query} has snapPoints without snap:true`);
        }
        assertChannels(trigger.channels, `${fixture.id} ${trigger.query}`);
      }
      for (const track of tracks) {
        for (const forbidden of ["kind", "startPx", "endPx", "tolerancePx", "pin", "snap", "snapPoints", "durationMs", "easing", "scrollMode", "scrollRootQuery"]) {
          expect(forbidden in track, `${fixture.id} ${track.query} track declares ${forbidden}`).toBe(false);
        }
        assertChannels(track.channels, `${fixture.id} ${track.query}`);
      }
      for (const interaction of fixture.expected.interactions ?? []) {
        expect(
          ["hover", "focus-visible", "active", "click", "toggle", "pointer-path"],
          fixture.id,
        ).toContain(interaction.action);
        expect(interaction.props.length, fixture.id).toBeGreaterThan(0);
        if (interaction.pseudo !== undefined) {
          expect(["::before", "::after"], fixture.id).toContain(interaction.pseudo);
        }
      }
      for (const text of fixture.expected.textAnimations ?? []) {
        expect(
          ["counter", "scramble", "typewriter", "substitution", "fragmentation"],
          fixture.id,
        ).toContain(text.kind);
      }
      for (const visual of fixture.expected.visualTracks ?? []) {
        expect(
          ["canvas-2d", "webgl", "lottie", "rive", "video", "unknown"],
          fixture.id,
        ).toContain(visual.renderer);
      }
      if (fixture.expected.filmstrip) {
        expect(fixture.expected.filmstrip.minScenes, fixture.id).toBeGreaterThan(0);
        expect(fixture.expected.filmstrip.maxDurationMs, fixture.id).toBeGreaterThan(0);
      }
    }
  });

  it("keeps micro queries on the changed target with explicit triggerQuery and no duplicate interactions", () => {
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      const interactions = fixture.expected.interactions ?? [];
      const keys = interactions.map((i) => `${i.action}|${i.query}|${i.pseudo ?? ""}`);
      expect(new Set(keys).size, fixture.id).toBe(keys.length);
      for (const interaction of interactions) {
        expect(interaction.props.length, `${fixture.id} ${interaction.query}`).toBeGreaterThan(0);
        if (interaction.query.includes(" ")) {
          expect(interaction.triggerQuery, `${fixture.id} ${interaction.query}`).toBeTruthy();
          expect(interaction.triggerQuery!.includes(" "), `${fixture.id} ${interaction.query}`).toBe(false);
        }
      }
    }
    const hover = fixtureById("micro-hover").expected.interactions!;
    expect(hover.map((i) => `${i.action}:${i.query}:${i.pseudo ?? ""}`)).toEqual([
      "hover:#hover-card:",
      "hover:#hover-card:::before",
      "hover:#hover-card:::after",
      "hover:#hover-card span:",
    ]);
    const focus = fixtureById("micro-focus-active").expected.interactions!;
    expect(focus.some((i) => i.query === "#toggle-button span" && i.triggerQuery === "#toggle-button" && i.action === "toggle")).toBe(true);
    expect(focus.some((i) => i.query === "#toggle-button span" && i.triggerQuery === "#toggle-button" && i.action === "click")).toBe(true);
    expect(focus.some((i) => i.action === "toggle" && i.query === "#toggle-button" && !i.pseudo)).toBe(false);
    const pointer = fixtureById("micro-pointer-ripple").expected.interactions!;
    expect(pointer.some((i) => i.action === "pointer-path" && i.query === "#magnet-knob span" && i.triggerQuery === "#magnet-knob")).toBe(true);
    expect(pointer.some((i) => i.action === "click")).toBe(false);
    const vt = fixtureById("view-transition").expected.interactions!;
    expect(vt.map((i) => `${i.action}:${i.query}`)).toEqual([
      "focus-visible:#vt-card",
      "click:#vt-card",
    ]);
  });

  it("covers all ground-truth feature categories and fixture-specific hooks", () => {
    const fixtures = MOTION_FIXTURE_CORPUS;
    const textKinds = new Set(fixtures.flatMap((f) => (f.expected.textAnimations ?? []).map((t) => t.kind)));
    expect([...textKinds].sort()).toEqual([
      "counter",
      "fragmentation",
      "scramble",
      "substitution",
      "typewriter",
    ]);
    const renderers = new Set(fixtures.flatMap((f) => (f.expected.visualTracks ?? []).map((v) => v.renderer)));
    expect(renderers.has("canvas-2d")).toBe(true);
    expect(fixtures.filter((f) => f.expected.filmstrip !== undefined).length).toBeGreaterThanOrEqual(3);
    expect(
      fixtures.some((f) => f.expected.interactions?.some((i) => i.pseudo !== undefined)),
    ).toBe(true);
    expect(
      fixtures.some((f) => f.expected.interactions?.some((i) => i.reverse === true)),
    ).toBe(true);
    expect(
      fixtures.some((f) => f.expected.interactions?.some((i) => i.action === "pointer-path")),
    ).toBe(true);
    expect(
      fixtures.some((f) => f.expected.triggers?.some((t) => t.pin === true)),
    ).toBe(true);
    expect(
      fixtures.some((f) => f.expected.triggers?.some((t) => t.snap === true)),
    ).toBe(true);
    expect(
      fixtures.some((f) => f.expected.triggers?.some((t) => t.easing !== undefined && t.durationMs !== undefined)),
    ).toBe(true);

    const textQueries = fixtureById("text-counter-scramble").expected.textAnimations!.map((t) => t.query);
    expect(new Set(textQueries).size).toBe(textQueries.length);
    expect(textQueries).toEqual(["#counter", "#scramble", "#typewriter", "#substitution", "#fragmentation"]);

    const pointer = fixtureById("micro-pointer-ripple");
    expect(readFixture(pointer.file)).toContain("data-motion-pointer");

    const reduced = readFixture("reduced-motion.html");
    expect(reduced).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
    expect(reduced).toMatch(/animation\s*:\s*none|transform\s*:\s*none|opacity\s*:\s*1/);
    expect(fixtureById("reduced-motion").notes).toMatch(/static variant/i);

    for (const fixture of fixtures.filter((f) => f.mechanisms.includes("gsap"))) {
      const html = readFixture(fixture.file);
      expect(html, fixture.id).toContain("window.gsap");
      expect(html, fixture.id).toContain("ScrollTrigger");
      expect(html, fixture.id).not.toMatch(/<script[^>]+\bsrc\s*=/i);
    }
    const textFixture = readFixture("text-counter-scramble.html");
    for (const id of ["counter", "scramble", "typewriter", "substitution", "fragmentation"]) {
      expect(textFixture).toContain(`id="${id}"`);
    }
    const canvasFixture = readFixture("canvas-visual-fallback.html");
    expect(canvasFixture).toContain("getContext(\"2d\")");
    expect(canvasFixture).toContain("var DURATION = 500");
    expect(readFixture("micro-hover.html")).toMatch(/:hover/);
    expect(readFixture("micro-hover.html")).toMatch(/::before|::after/);
    expect(readFixture("micro-focus-active.html")).toContain(":focus-visible");
    expect(readFixture("micro-focus-active.html")).toContain(":active");
    expect(readFixture("view-transition.html")).toContain("startViewTransition");
    const preloaderFixture = readFixture("preloader-initial-load.html");
    expect(preloaderFixture).toContain("preloader");
    expect(preloaderFixture).not.toMatch(/ambient/);
    const gridFixture = readFixture("grid-tile-3d.html");
    for (const id of ["tile-grid", "tile-1", "tile-2", "tile-3", "tile-4", "image-stack", "twinkle-layer"]) {
      expect(gridFixture, id).toContain(`id="${id}"`);
    }
    expect(gridFixture).toContain("STAGGER");
    expect(gridFixture).toContain("rotateX(");
    expect(gridFixture).toContain("rotateY(");
    expect(gridFixture).toContain("translateZ(");
    expect(gridFixture).toContain("twinkleWave");
    expect(gridFixture).not.toMatch(/@keyframes twinkle|\binfinite\b/);
    const svgFixture = readFixture("svg-line-morph.html");
    expect(svgFixture).not.toMatch(/repeatCount="indefinite"/);
    expect(readFixture("inner-scroller.html")).toContain("overflow-y: auto");
    expect(readFixture("waapi-hybrid.html")).not.toMatch(/ambient/);

    // Enter/CSS-transition triggers rely on duration/easing; channels are only
    // declared for scrub or WAAPI time-curve triggers.
    const enterIds = ["gsap-enter-reveal", "intersection-enter", "preloader-initial-load"];
    for (const id of enterIds) {
      const fixture = fixtureById(id);
      expect(fixture.expected.triggers!.every((t) => t.kind === "enter"), id).toBe(true);
      expect(fixture.expected.triggers!.every((t) => t.durationMs !== undefined && t.easing !== undefined), id).toBe(true);
      expect(fixture.expected.triggers!.every((t) => t.channels === undefined), id).toBe(true);
    }
    expect(fixtureById("waapi-hybrid").expected.triggers![0]!.channels!.length).toBeGreaterThan(0);
    const pinSnapshot = fixtureById("gsap-pin-snap-stagger").expected.tracks!.map((t) => ({
      query: t.query,
      channels: (t.channels ?? []).map((c) => c.property),
    }));
    expect(pinSnapshot).toEqual([
      { query: "#pin-title", channels: ["transform.x"] },
      { query: "#tile-1", channels: [] },
      { query: "#tile-2", channels: [] },
    ]);
  });
});

type FakeNode = {
  tagName: string;
  parentElement: FakeNode | null;
  children: FakeNode[];
  previousElementSibling: FakeNode | null;
  nextElementSibling: FakeNode | null;
};

const fakeNode = (tag: string): FakeNode => ({
  tagName: tag.toUpperCase(),
  parentElement: null,
  children: [],
  previousElementSibling: null,
  nextElementSibling: null,
});

const appendChild = (parent: FakeNode, child: FakeNode): FakeNode => {
  const previous = parent.children[parent.children.length - 1] ?? null;
  child.parentElement = parent;
  child.previousElementSibling = previous;
  if (previous) previous.nextElementSibling = child;
  parent.children.push(child);
  return child;
};

describe("motion benchmark structural selectors", () => {
  it("matches observed-motion/census structural selector convention", () => {
    const html = fakeNode("html");
    const body = appendChild(html, fakeNode("body"));
    const main = appendChild(body, fakeNode("main"));
    const heading = appendChild(main, fakeNode("h1"));
    const first = appendChild(main, fakeNode("div"));
    const second = appendChild(main, fakeNode("div"));
    const span = appendChild(first, fakeNode("span"));
    const paragraph = appendChild(second, fakeNode("p"));

    expect(structuralSelectorPath(html)).toBe("html");
    expect(structuralSelectorPath(body)).toBe("html>body");
    expect(structuralSelectorPath(heading)).toBe("html>body>main>h1");
    expect(structuralSelectorPath(span)).toBe("html>body>main>div:nth-of-type(1)>span");
    expect(structuralSelectorPath(paragraph)).toBe("html>body>main>div:nth-of-type(2)>p");
  });

  it("is self-contained for page.evaluate serialization and drops overlong or partial paths", () => {
    const evaluate = new Function(`return (${structuralSelectorPath.toString()});`)() as (
      el: unknown,
    ) => string;
    const html = fakeNode("html");
    const body = appendChild(html, fakeNode("body"));
    const section = appendChild(body, fakeNode("section"));
    const item = appendChild(section, fakeNode("div"));
    appendChild(section, fakeNode("div"));
    expect(evaluate(item)).toBe("html>body>section>div:nth-of-type(1)");

    let deep = fakeNode("html");
    let cursor = deep;
    for (let i = 0; i < 70; i++) cursor = appendChild(cursor, fakeNode("section"));
    expect(structuralSelectorPath(cursor)).toBe("");

    const parent = fakeNode("section");
    const kidsWithoutSiblingApi = Array.from({ length: 4097 }, () => ({
      tagName: "SPAN",
      parentElement: parent,
      children: [],
      previousElementSibling: undefined,
      nextElementSibling: undefined,
    }));
    parent.children = kidsWithoutSiblingApi as unknown as FakeNode[];
    const last = kidsWithoutSiblingApi[kidsWithoutSiblingApi.length - 1]!;
    expect(structuralSelectorPath(last)).toBe("");
  });

  it("returns empty when a short-tag chain exceeds 64 levels instead of a partial path", () => {
    const buildChain = (count: number) => {
      let cursor = fakeNode("html");
      for (let i = 1; i < count; i++) cursor = appendChild(cursor, fakeNode("a"));
      return cursor;
    };
    const atCap = structuralSelectorPath(buildChain(64));
    expect(atCap).not.toBe("");
    expect(atCap.split(">")).toHaveLength(64);
    expect(structuralSelectorPath(buildChain(65))).toBe("");
    expect(structuralSelectorPath(buildChain(66))).toBe("");
  });
});
