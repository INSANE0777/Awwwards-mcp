import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { emitAstro, emitVite, splitBuild, type ScaffoldFile } from "../src/build-project.js";
import { emitNext } from "../src/emit-next.js";
import {
  buildMotionManifest,
  normalizeObservedMotion,
  normalizeScrollCensus,
  type MotionManifest,
} from "../src/motion-manifest.js";

const FIXTURES = join(__dirname, "fixtures", "build-project");
const sample4 = () => readFileSync(join(FIXTURES, "sample4.html"), "utf8");
const byPath = (files: ScaffoldFile[]) => Object.fromEntries(files.map((f) => [f.path, f.content]));

const kf = (progress: number, styles: Record<string, string>) => ({ progress, styles });

const observedTrack = (over: Record<string, unknown> = {}) => ({
  selector: "#a .title",
  tag: "h1",
  props: ["opacity", "transform"],
  startPx: 0,
  endPx: 900,
  scrub: true,
  pin: false,
  source: "observed",
  keyframes: [
    kf(0, { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" }),
    kf(0.5, { opacity: "0.5", transform: "matrix(1, 0, 0, 1, 0, 20)" }),
    kf(1, { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" }),
  ],
  ...over,
});

const observedCensus = () => ({
  anims: [
    {
      selector: "#a .title",
      tag: "h1",
      props: ["opacity", "transform"],
      durationMs: 1200,
      delayMs: 0,
      easing: "power2.out",
      trigger: "gsap-scrolltrigger",
      scrub: true,
      pin: false,
      svgStroke: false,
    },
  ],
  gsapTriggers: [
    { selector: "#a .title", scrub: true, pin: false, startPx: 0, endPx: 900, progress: 0.5, vars: { ease: "power2.out" } },
  ],
  scrubCurves: [],
  observed: {
    scrollMode: "document",
    maxScrollPx: 3000,
    steps: 21,
    candidateCount: 3,
    changedCount: 3,
    truncated: false,
    limitations: ["sampled every 150px"],
    tracks: [
      observedTrack({ pin: true, staggerGroup: "g1" }),
      observedTrack({
        selector: "#b .grid",
        tag: "div",
        props: ["opacity"],
        startPx: 400,
        endPx: 1200,
        scrub: false,
        pin: false,
        keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
      }),
      observedTrack({
        selector: ".floating-badge",
        tag: "div",
        props: ["opacity"],
        startPx: 0,
        endPx: 500,
        scrub: false,
        pin: false,
        keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
      }),
    ],
    groups: [{ id: "g1", startPx: 0, endPx: 900, selectors: ["#a .title"], kind: "stagger" }],
  },
});

const parsedObservedCensus = () => {
  const parsed = normalizeScrollCensus(observedCensus());
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed.census;
};

const observedManifest = (): MotionManifest =>
  buildMotionManifest(splitBuild(sample4()), parsedObservedCensus());

describe("observed motion normalization", () => {
  it("normalizes tracks/groups leniently with truncation, clamping, sorting and warnings", () => {
    const longSelector = "s".repeat(250);
    const longValue = "v".repeat(150);
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [],
      observed: {
        tracks: [
          {
            selector: longSelector,
            tag: "div",
            props: ["opacity", longValue, "", "opacity"],
            startPx: 10,
            endPx: Number.NaN,
            scrub: 1,
            pin: true,
            source: "observed-motion",
            staggerGroup: "g".repeat(150),
            keyframes: [
              { progress: 1.5, styles: { opacity: "1", color: longValue, "": "x" } },
              { progress: -0.5, styles: { transform: "matrix(1,0,0,1,0,20)" } },
              { progress: "bad", styles: { opacity: "x" } },
            ],
          },
          { selector: "", tag: "div", keyframes: [] },
          "not-an-object",
        ],
        groups: [
          {
            id: "grp".repeat(40),
            startPx: 5,
            endPx: 25,
            selectors: ["#a .title", "", "#a .title", "x".repeat(250)],
            kind: "stagger",
          },
          { id: "", startPx: 0, endPx: 0, selectors: [] },
          { id: "g-other", startPx: 1, endPx: 2, selectors: [], kind: "weird" },
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.census.observedTracks).toHaveLength(1);
    const track = parsed.census.observedTracks[0]!;
    expect(track.selector).toHaveLength(200);
    expect(track.tag).toBe("div");
    expect(track.props).toEqual(["opacity", "v".repeat(120)]);
    expect(track.startPx).toBe(10);
    expect(track.endPx).toBe(0);
    expect(track.scrub).toBe(false);
    expect(track.pin).toBe(true);
    expect(track.source).toBe("observed");
    expect(track.staggerGroup).toHaveLength(120);
    expect(track.keyframes.map((k) => k.progress)).toEqual([0, 1]);
    expect(track.keyframes[0]?.styles).toEqual({ transform: "matrix(1,0,0,1,0,20)" });
    expect(track.keyframes[1]?.styles).toEqual({ opacity: "1", color: "v".repeat(120) });
    expect(track.keyframes[1]?.styles[""]).toBeUndefined();

    const groups = parsed.census.observedGroups ?? [];
    expect(groups).toHaveLength(2);
    expect(groups[0]?.id).toHaveLength(120);
    expect(groups[0]?.kind).toBe("stagger");
    expect(groups[0]?.selectors).toEqual(["#a .title", "x".repeat(200)]);
    expect(groups[1]?.kind).toBe("shared-range");

    expect(parsed.warnings.join("\n")).toContain("skipped 3 malformed observed row(s)");
    expect(parsed.warnings.join("\n")).toContain("skipped 1 malformed observed keyframe(s)");
    // observed tracks exist, so the "no measured triggers" warning must not fire
    expect(parsed.warnings.join("\n")).not.toContain("no anims or gsapTriggers");
  });

  it("ignores invalid observed blocks without throwing", () => {
    for (const observed of ["nope", 42, null, [], { tracks: "nope" }]) {
      expect(() => normalizeObservedMotion(observed)).not.toThrow();
      expect(normalizeObservedMotion(observed).tracks).toEqual([]);
      const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], observed });
      expect("error" in parsed).toBe(false);
      if ("error" in parsed) continue;
      expect(parsed.census.observedTracks).toEqual([]);
      expect(parsed.census.observedGroups).toEqual([]);
    }
  });

  it("caps tracks at 60, keyframes at 6, and groups at 60 with warnings", () => {
    const manyTracks = Array.from({ length: 62 }, (_, i) =>
      observedTrack({
        selector: `.track-${i}`,
        keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
      }),
    );
    const parsedTracks = normalizeScrollCensus({ anims: [], gsapTriggers: [], observed: { tracks: manyTracks } });
    if ("error" in parsedTracks) throw new Error(parsedTracks.error);
    expect(parsedTracks.census.observedTracks).toHaveLength(60);
    expect(parsedTracks.warnings.join("\n")).toContain("observed tracks capped at 60");

    const eightFrames = [
      kf(0, { opacity: "0" }),
      kf(1, { opacity: "1" }),
      kf(0.1, { opacity: "0.1" }),
      kf(0.9, { opacity: "0.9" }),
      kf(0.2, { opacity: "0.2" }),
      kf(0.8, { opacity: "0.8" }),
      kf(0.3, { opacity: "0.3" }),
      kf(0.7, { opacity: "0.7" }),
    ];
    const parsedFrames = normalizeObservedMotion({ tracks: [observedTrack({ keyframes: eightFrames })] });
    expect(parsedFrames.tracks[0]?.keyframes).toHaveLength(6);
    const progresses = parsedFrames.tracks[0]!.keyframes.map((k) => k.progress);
    expect(progresses).toEqual([...progresses].sort((a, b) => a - b));
    expect(progresses[0]).toBe(0);
    expect(progresses[5]).toBe(1);
    expect(parsedFrames.warnings.join("\n")).toContain("observed keyframes capped at 6");

    const manyGroups = Array.from({ length: 62 }, (_, i) => ({
      id: `g${i}`,
      startPx: 0,
      endPx: 100,
      selectors: [`.t${i}`],
      kind: "shared-range",
    }));
    const parsedGroups = normalizeObservedMotion({ tracks: [], groups: manyGroups });
    expect(parsedGroups.groups).toHaveLength(60);
    expect(parsedGroups.warnings.join("\n")).toContain("observed groups capped at 60");
  });
});

describe("observed tracks in motion.manifest.json", () => {
  it("merges observed keyframes/range into a census trigger and adds new section/page triggers", () => {
    const manifest = observedManifest();
    expect(manifest.measured).toBe(true);
    expect(manifest.sections).toHaveLength(3);
    expect(manifest.sections.every((s) => s.measured)).toBe(true);

    const a = manifest.sections[0]!;
    expect(a.triggers).toHaveLength(1);
    const title = a.triggers[0]!;
    expect(title.selector).toBe("#a .title");
    expect(title.start).toBe(0);
    expect(title.end).toBe(900);
    expect(title.scrub).toBe(true);
    expect(title.pin).toBe(true); // observed wins over census pin:false
    expect(title.durationMs).toBe(1200); // census duration/ease kept
    expect(title.ease).toBe("power2.out");
    expect(title.motionKind).toBe("scrub");
    expect(title.staggerGroup).toBe("g1");
    expect(title.props).toEqual(["opacity", "transform"]);
    expect(title.keyframes).toEqual([
      kf(0, { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" }),
      kf(0.5, { opacity: "0.5", transform: "matrix(1, 0, 0, 1, 0, 20)" }),
      kf(1, { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" }),
    ]);
    expect(a.animatedSelectors).toEqual(["#a .title"]);

    const b = manifest.sections[1]!;
    expect(b.triggers).toHaveLength(1);
    expect(b.triggers[0]).toMatchObject({
      selector: "#b .grid",
      start: 400,
      end: 1200,
      scrub: false,
      pin: false,
      durationMs: null,
      ease: null,
      motionKind: "enter",
      props: ["opacity"],
      keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
    });
    expect(b.animatedSelectors).toEqual(["#b .grid"]);

    expect(manifest.pageTriggers).toHaveLength(1);
    expect(manifest.pageTriggers[0]).toMatchObject({
      selector: ".floating-badge",
      start: 0,
      end: 500,
      scrub: false,
      pin: false,
      motionKind: "enter",
    });
    expect(manifest.pageAnimatedSelectors).toEqual([".floating-badge"]);
  });

  it("includes observed motion when anims/gsapTriggers are empty and keeps measured true", () => {
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [],
      scrubCurves: [],
      observed: {
        tracks: [
          observedTrack({
            keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
          }),
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.warnings).toEqual([]);
    const manifest = buildMotionManifest(splitBuild(sample4()), parsed.census);
    expect(manifest.measured).toBe(true);
    expect(manifest.sections[0]?.measured).toBe(true);
    expect(manifest.sections[0]?.triggers).toHaveLength(1);
    expect(manifest.sections[0]?.triggers[0]).toMatchObject({
      selector: "#a .title",
      start: 0,
      end: 900,
      scrub: true,
      motionKind: "scrub",
    });
    expect(manifest.sections[0]?.triggers[0]?.keyframes).toHaveLength(2);
  });
});

const diagnostics = (fileName: string, content: string) => {
  const result = ts.transpileModule(content, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.Preserve,
      allowJs: true,
    },
  });
  return (result.diagnostics ?? [])
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
};

describe("observed motion skeletons", () => {
  const split = splitBuild(sample4());
  const manifest = observedManifest();

  it("next hooks emit real GSAP timelines for synthesized triggers and keep the reduced-motion guard", () => {
    const f = byPath(emitNext(split, "", "x", { manifest, authored: true }).files);
    const section1 = f["hooks/useSection01Motion.ts"] ?? "";
    expect(section1).toContain("prefersReducedMotion()");
    expect(section1).toContain("prefers-reduced-motion");
    expect(section1).toContain("gsap.registerPlugin(ScrollTrigger)");
    expect(section1).toContain("gsap.timeline");
    expect(section1).toContain(".fromTo(\"#a .title\"");
    expect(section1).toContain("y: 40");
    expect(section1).toContain("y: 0");
    expect(section1).toContain('opacity: "0"');
    expect(section1).toContain('opacity: "1"');
    expect(section1).toContain('trigger: "#a .title"');
    expect(section1).toContain("start: 0");
    expect(section1).toContain("end: 900");
    expect(section1).toContain("scrub: true");
    expect(section1).toContain("pin: true");
    expect(section1).toContain("ctx.revert()");
    expect(section1).not.toContain("TODO");

    const section2 = f["hooks/useSection02Motion.ts"] ?? "";
    expect(section2).toContain('toggleActions: "play none none reverse"');
    expect(section2).toContain("start: 400");
    expect(section2).toContain("end: 1200");
    expect(section2).not.toContain("scrub: true");
    expect(section2).not.toContain("TODO");
    expect(section2).toContain("prefers-reduced-motion");

    const page = f["hooks/usePageMotion.ts"] ?? "";
    expect(page).toContain(".floating-badge");
    expect(page).toContain("gsap.timeline");
    expect(page).toContain(".fromTo(\".floating-badge\"");
    expect(page).toContain("prefersReducedMotion()");
    expect(page).not.toContain("TODO");
    expect(page).toContain("ScrollTrigger.refresh()");

    const root = f["components/MotionRoot.tsx"] ?? "";
    expect(root.indexOf("usePageMotion();")).toBeLessThan(root.indexOf("useSection01Motion();"));
    expect(root.indexOf("useSection01Motion();")).toBeLessThan(root.indexOf("useSection02Motion();"));

    const manifestJson = JSON.parse(f["motion.manifest.json"] ?? "{}") as MotionManifest;
    expect(manifestJson.sections[0]?.triggers[0]?.keyframes).toHaveLength(3);

    for (const path of ["hooks/useSection01Motion.ts", "hooks/useSection02Motion.ts", "hooks/usePageMotion.ts", "components/MotionRoot.tsx"]) {
      expect(diagnostics(path, f[path] ?? ""), path).toEqual([]);
    }
  });

  it("vite/astro modules emit real GSAP timelines with reduced-motion guards and parse as JS", () => {
    for (const emitted of [
      emitVite(split, "", "x", { manifest, authored: true }),
      emitAstro(split, "", "x", { manifest, authored: true }),
    ]) {
      const f = byPath(emitted.files);
      const section1 = f["src/animations/section01.js"] ?? "";
      expect(section1).toContain("export function initSection01()");
      expect(section1).toContain("prefers-reduced-motion: reduce");
      expect(section1).toContain("gsap.registerPlugin(ScrollTrigger)");
      expect(section1).toContain("gsap.timeline");
      expect(section1).toContain('.fromTo("#a .title"');
      expect(section1).toContain("start: 0");
      expect(section1).toContain("end: 900");
      expect(section1).toContain("scrub: true");
      expect(section1).toContain("ctx.revert()");
      expect(section1).not.toContain("TODO");
      const section2 = f["src/animations/section02.js"] ?? "";
      expect(section2).toContain('toggleActions: "play none none reverse"');
      expect(section2).not.toContain("TODO");
      const page = f["src/animations/page.js"] ?? "";
      expect(page).toContain(".floating-badge");
      expect(page).toContain("gsap.timeline");
      expect(page).not.toContain("TODO");
      const registry = f["src/animations/registry.js"] ?? "";
      expect(registry.indexOf("./page.js")).toBeLessThan(registry.indexOf("./section01.js"));

      for (const path of [
        "src/animations/section01.js",
        "src/animations/section02.js",
        "src/animations/section03.js",
        "src/animations/page.js",
        "src/animations/registry.js",
      ]) {
        expect(diagnostics(path, f[path] ?? ""), path).toEqual([]);
      }
    }
  });

  it("mixed triggers keep TODO placeholders for census-only entries alongside synthesized timelines", () => {
    const split = splitBuild(sample4());
    const parsed = normalizeScrollCensus({
      anims: [
        {
          selector: "#a .subtitle",
          durationMs: 300,
          easing: "power1.out",
          scrub: false,
          pin: false,
        },
      ],
      gsapTriggers: [],
      observed: {
        tracks: [
          observedTrack({
            keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
          }),
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const f = byPath(emitNext(split, "", "x", { manifest, authored: false }).files);
    const hook = f["hooks/useSection01Motion.ts"] ?? "";
    expect(hook).toContain('const TRIGGERS = [');
    expect(hook).toContain('"#a .subtitle"');
    expect(hook).toContain("TODO: author steps");
    expect(hook).toContain("void TRIGGERS");
    expect(hook).toContain('.fromTo("#a .title"');
    expect(hook).not.toContain(".fromTo(\"#a .subtitle\"");
    expect(hook).toContain("gsap.registerPlugin(ScrollTrigger)");
    expect(hook).toContain("prefersReducedMotion()");
    expect(diagnostics("useSection01Motion.ts", hook)).toEqual([]);

    const web = byPath(emitVite(split, "", "x", { manifest, authored: false }).files);
    const module = web["src/animations/section01.js"] ?? "";
    expect(module).toContain("TODO: author steps — one timeline per remaining TRIGGERS entry");
    expect(module).toContain('"#a .subtitle"');
    expect(module).toContain('.fromTo("#a .title"');
  });
});
