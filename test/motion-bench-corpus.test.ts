import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANIMWEB_TYPES, MOTION_FIXTURE_CORPUS } from "../scripts/motion-bench/corpus.js";
import { structuralSelectorPath } from "../scripts/motion-bench/selectors.js";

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

  it("declares resolvable ground truth with concrete ranges, timings, channels, actions and renderers", () => {
    for (const fixture of MOTION_FIXTURE_CORPUS) {
      const html = readFixture(fixture.file);
      const queries = [
        ...(fixture.expected.triggers ?? []).map((t) => t.query),
        ...(fixture.expected.interactions ?? []).map((i) => i.query),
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
          fixture.expected.interactions !== undefined ||
          fixture.expected.textAnimations !== undefined ||
          fixture.expected.visualTracks !== undefined,
        fixture.id,
      ).toBe(true);
      for (const trigger of fixture.expected.triggers ?? []) {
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
        for (const channel of trigger.channels ?? []) {
          expect(channel.property.length, fixture.id).toBeGreaterThan(0);
          expect(channel.samples.length, fixture.id).toBeGreaterThanOrEqual(2);
          let previous = -1;
          for (const sample of channel.samples) {
            expect(sample.offset, fixture.id).toBeGreaterThanOrEqual(0);
            expect(sample.offset, fixture.id).toBeLessThanOrEqual(1);
            expect(sample.offset, fixture.id).toBeGreaterThan(previous);
            expect(Number.isFinite(sample.value), fixture.id).toBe(true);
            previous = sample.offset;
          }
        }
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

    const pointer = fixtures.find((f) => f.id === "micro-pointer-ripple");
    expect(pointer).toBeTruthy();
    expect(readFixture(pointer!.file)).toContain("data-motion-pointer");

    const reduced = readFixture("reduced-motion.html");
    expect(reduced).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
    expect(reduced).toMatch(/animation\s*:\s*none|transform\s*:\s*none|opacity\s*:\s*1/);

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
    expect(readFixture("canvas-visual-fallback.html")).toContain("getContext(\"2d\")");
    expect(readFixture("micro-hover.html")).toMatch(/:hover/);
    expect(readFixture("micro-hover.html")).toMatch(/::before|::after/);
    expect(readFixture("micro-focus-active.html")).toContain(":focus-visible");
    expect(readFixture("micro-focus-active.html")).toContain(":active");
    expect(readFixture("view-transition.html")).toContain("startViewTransition");
    expect(readFixture("preloader-initial-load.html")).toContain("preloader");
    expect(readFixture("inner-scroller.html")).toContain("overflow-y: auto");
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
});
