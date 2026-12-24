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

  it("redacts URL/query/data secrets in observed styles/selectors and bounds huge field arrays", () => {
    const manyStyles: Record<string, string> = {
      filter: 'url("https://user:pw@example.com/f.svg?token=SECRET#frag") blur(2px)',
      "clip-path": 'url("data:image/svg+xml;base64,TOPSECRET")',
    };
    for (let i = 0; i < 80; i++) manyStyles[`--k${i}`] = `v${i}`;
    const parsed = normalizeObservedMotion({
      tracks: [
        {
          selector: "html>body>div#https://user:pw@example.com/card?token=SECRET",
          tag: "div",
          props: [...Array.from({ length: 120 }, (_, i) => `--p${i}`), "filter"],
          startPx: 0,
          endPx: 100,
          scrub: true,
          pin: false,
          keyframes: [{ progress: 0, styles: manyStyles }],
        },
      ],
      groups: [
        {
          id: "g-https://user:pw@example.com/g?token=SECRET",
          startPx: 0,
          endPx: 100,
          selectors: Array.from({ length: 200 }, (_, i) => `.s${i}`),
          kind: "stagger",
        },
      ],
    });
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("TOPSECRET");
    expect(serialized).not.toContain("pw@");
    const styles = parsed.tracks[0]?.keyframes[0]?.styles ?? {};
    expect(styles.filter).toContain("https://example.com/f.svg");
    expect(styles.filter).not.toContain("token=");
    expect(styles["clip-path"]).toBe("url(\"data:image/svg+xml\")");
    expect(Object.keys(styles).length).toBeLessThanOrEqual(32);
    expect((parsed.tracks[0]?.props ?? []).length).toBeLessThanOrEqual(64);
    expect((parsed.groups[0]?.selectors ?? []).length).toBeLessThanOrEqual(64);
  });

  it("strips relative query tails from observed labels while keeping #id selectors", () => {
    const parsed = normalizeObservedMotion({
      scrollMode: "element",
      scrollRoot: "div#root?token=SECRET",
      tracks: [
        observedTrack({
          selector: "#a .title?token=SECRET",
          tag: "div?token=SECRET",
          staggerGroup: "g?token=SECRET",
          scrollRoot: "div#own?token=SECRET",
        }),
      ],
      groups: [
        {
          id: "grp?token=SECRET",
          startPx: 0,
          endPx: 100,
          selectors: [".x?token=SECRET", "g?token=SECRET", "div#root?token=SECRET"],
          kind: "stagger",
        },
      ],
    });
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("token=");
    const track = parsed.tracks[0]!;
    expect(track.selector).toBe("#a .title");
    expect(track.tag).toBe("div");
    expect(track.staggerGroup).toBe("g");
    expect(track.scrollRoot).toBe("div#own");
    const group = parsed.groups[0]!;
    expect(group.id).toBe("grp");
    expect(group.selectors).toEqual([".x", "g", "div#root"]);

    const rootFallback = normalizeObservedMotion({
      scrollMode: "element",
      scrollRoot: "div#root?token=SECRET",
      tracks: [observedTrack()],
    });
    expect(rootFallback.tracks[0]?.scrollRoot).toBe("div#root");
  });

  it("redacts full input before slicing so long URL userinfo cannot leak as host", () => {
    const userinfo = `SECRET-${"a".repeat(3000)}`;
    const selector = `div#https://${userinfo}@example.com/card?token=SECRET`;
    const style = `url("https://${userinfo}@example.com/f.svg?token=SECRET") blur(2px)`;
    const parsed = normalizeObservedMotion({
      tracks: [
        {
          selector,
          startPx: 0,
          endPx: 100,
          keyframes: [{ progress: 0, styles: { filter: style } }],
        },
      ],
    });
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("aaaa");
    const track = parsed.tracks[0]!;
    expect(track.selector).toBe("div#https://example.com/card");
    const filter = track.keyframes[0]?.styles.filter ?? "";
    expect(filter).toBe('url("https://example.com/f.svg") blur(2px)');
    expect(filter.length).toBeLessThanOrEqual(120);
  });

  it("redacts props and style keys and drops unsafe CSS property names", () => {
    const parsed = normalizeObservedMotion({
      tracks: [
        {
          selector: "#a .title",
          props: [
            "opacity",
            "--custom",
            "https://user:pw@host/k?token=SECRET",
            "--bad key",
            "9bad",
          ],
          startPx: 0,
          endPx: 100,
          keyframes: [
            {
              progress: 0,
              styles: {
                "--custom": "4px",
                backgroundColor: "red",
                "background-image: url(https://user:pw@host/k?token=SECRET)": "x",
                "https://user:pw@host/k?token=SECRET": "x",
                "--bad key": "x",
                "9bad": "x",
              },
            },
          ],
        },
      ],
    });
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("pw@");
    const track = parsed.tracks[0]!;
    expect(track.props).toEqual(["opacity", "--custom"]);
    const styles = track.keyframes[0]?.styles ?? {};
    expect(Object.keys(styles).sort()).toEqual(["--custom", "backgroundColor"]);
    expect(styles["--custom"]).toBe("4px");
    expect(styles.backgroundColor).toBe("red");
  });

  it("normalizes scrollMode/scrollRoot onto tracks with per-track overrides and redaction", () => {
    const element = normalizeObservedMotion({
      scrollMode: "element",
      scrollRoot: "div.https://user:pw@example.com/root?token=SECRET",
      tracks: [
        observedTrack(),
        observedTrack({ selector: "#b .grid", scrollMode: "document", scrollRoot: "div#ignored" }),
        observedTrack({ selector: ".override", scrollRoot: "div#own" }),
      ],
    });
    expect(element.tracks[0]).toMatchObject({ scrollMode: "element" });
    expect(element.tracks[0]?.scrollRoot).toContain("https://example.com/root");
    expect(element.tracks[0]?.scrollRoot).not.toContain("SECRET");
    expect(element.tracks[0]?.scrollRoot).not.toContain("pw@");
    expect(element.tracks[1]?.scrollMode).toBe("document");
    expect(element.tracks[1]?.scrollRoot).toBeUndefined();
    expect(element.tracks[2]).toMatchObject({ scrollMode: "element", scrollRoot: "div#own" });

    const documentMode = normalizeObservedMotion({
      scrollMode: "document",
      scrollRoot: "div#ignored",
      tracks: [observedTrack()],
    });
    expect(documentMode.tracks[0]?.scrollMode).toBe("document");
    expect(documentMode.tracks[0]?.scrollRoot).toBeUndefined();

    const invalidMode = normalizeObservedMotion({
      scrollMode: "frame",
      scrollRoot: "div#ignored",
      tracks: [observedTrack()],
    });
    expect(invalidMode.tracks[0]?.scrollMode).toBeUndefined();
    expect(invalidMode.tracks[0]?.scrollRoot).toBeUndefined();
  });

  it("strips path-like relative fragment tails from labels while keeping #id selectors", () => {
    const parsed = normalizeObservedMotion({
      scrollMode: "element",
      scrollRoot: "div/path#FRAGMENT",
      tracks: [observedTrack({ selector: "section/path#FRAGMENT" })],
    });
    expect(parsed.tracks[0]?.selector).toBe("section/path");
    expect(parsed.tracks[0]?.scrollRoot).toBe("div/path");
    const direct = normalizeObservedMotion({
      tracks: [
        {
          selector: "#keep/path#FRAGMENT",
          startPx: 0,
          endPx: 10,
          keyframes: [{ progress: 0, styles: { opacity: "0" } }],
        },
      ],
    });
    expect(direct.tracks[0]?.selector).toBe("#keep/path");
  });

  it("re-sanitizes tampered keyframes/props passed directly to buildMotionManifest", () => {
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [],
      observed: { tracks: [observedTrack({ selector: "#a .title" })] },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const tampered = parsed.census.observedTracks[0]! as any;
    tampered.props = ["opacity", "https://user:pw@host/k?token=SECRET", "--bad key"];
    tampered.keyframes = [
      {
        progress: 0,
        styles: {
          opacity: "0",
          "bad key": "url(https://user:SECRET@host/x)",
          backgroundImage: "url(https://user:SECRET@host/y?token=SECRET)",
          filter: "blob:javascript:alert('SECRET')",
        },
      },
      { progress: 1, styles: { opacity: "1" } },
    ];
    const manifest = buildMotionManifest(splitBuild(sample4()), parsed.census);
    const trigger = manifest.sections[0]?.triggers[0];
    expect(trigger?.props).toEqual(["opacity"]);
    const styles = trigger?.keyframes?.[0]?.styles ?? {};
    expect(Object.keys(styles).sort()).toEqual(["backgroundImage", "filter", "opacity"]);
    expect(styles.backgroundImage).toContain("https://host/y");
    expect(styles.filter).toBe("blob:javascript:");
    expect(JSON.stringify(manifest)).not.toContain("SECRET");
    expect(JSON.stringify(manifest)).not.toContain("token=");
  });

  it("drops overlong structural paths instead of cutting them mid-segment", () => {
    const longPath = Array.from({ length: 30 }, (_, i) => `div:nth-of-type(${i + 1})`).join(">");
    expect(longPath.length).toBeGreaterThan(200);
    const parsed = normalizeObservedMotion({
      scrollMode: "element",
      scrollRoot: longPath,
      tracks: [
        {
          selector: longPath,
          tag: "div",
          props: ["opacity"],
          startPx: 0,
          endPx: 100,
          scrub: true,
          pin: false,
          keyframes: [
            { progress: 0, styles: { opacity: "0" } },
            { progress: 1, styles: { opacity: "1" } },
          ],
        },
      ],
    });
    expect(parsed.tracks).toEqual([]);
    expect(parsed.warnings.join("\n")).toContain("skipped 1 malformed observed row");
    expect(parsed.warnings.join("\n")).toContain("dropped 1 overlong/invalid observed scroll root");
    expect(JSON.stringify(parsed)).not.toContain(":nth-of-type(12345");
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

  it("merge keeps measured pin/scrub when a one-sample observed track reports pin:false scrub:false", () => {
    const split = splitBuild(sample4());
    const parsed = normalizeScrollCensus({
      anims: [
        {
          selector: "#a .title",
          durationMs: 1200,
          easing: "power2.out",
          scrub: true,
          pin: true,
        },
      ],
      gsapTriggers: [
        { selector: "#a .title", scrub: true, pin: true, startPx: 0, endPx: 900, vars: { ease: "power2.out" } },
      ],
      scrubCurves: [],
      observed: {
        scrollMode: "document",
        tracks: [
          observedTrack({
            pin: false,
            scrub: false,
            keyframes: [
              kf(0, { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" }),
              kf(1, { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" }),
            ],
          }),
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const trigger = manifest.sections[0]?.triggers[0];
    expect(trigger).toMatchObject({
      selector: "#a .title",
      pin: true,
      scrub: true,
      motionKind: "scrub",
      durationMs: 1200,
      ease: "power2.out",
    });
    expect(trigger?.keyframes).toHaveLength(2);
    const hook = byPath(emitNext(split, "", "x", { manifest, authored: true }).files)["hooks/useSection01Motion.ts"];
    expect(hook).toContain("scrub: true");
    expect(hook).toContain("pin: true");
    expect(hook).toContain('.fromTo("#a .title"');
  });

  it("carries element scrollMode/scrollRoot into triggers, skeletons and preserves root through merge", () => {
    const split = splitBuild(sample4());
    const root = "div#scroller";
    const parsed = normalizeScrollCensus({
      anims: [
        { selector: "#b .grid", durationMs: 500, easing: "power2.out", scrub: false, pin: false },
      ],
      gsapTriggers: [],
      scrubCurves: [],
      observed: {
        scrollMode: "element",
        scrollRoot: root,
        tracks: [
          observedTrack({ pin: true }),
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
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    // A duplicate legacy observed track without scroll fields must not erase the root.
    const legacy = {
      ...parsed.census.observedTracks[0]!,
      scrub: false,
      pin: false,
      keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
    };
    delete legacy.scrollMode;
    delete legacy.scrollRoot;
    parsed.census.observedTracks.push(legacy);
    const manifest = buildMotionManifest(split, parsed.census);
    for (const trigger of [
      manifest.sections[0]?.triggers[0]!,
      manifest.sections[1]?.triggers[0]!,
      manifest.pageTriggers[0]!,
    ]) {
      expect(trigger.scrollMode).toBe("element");
      expect(trigger.scrollRoot).toBe(root);
    }
    // Merge preserved census pin/scrub and the observed root on the duplicate.
    expect(manifest.sections[0]?.triggers[0]).toMatchObject({
      selector: "#a .title",
      scrollMode: "element",
      scrollRoot: root,
      pin: true,
      scrub: true,
    });

    const files = byPath(emitNext(split, "", "x", { manifest, authored: true }).files);
    for (const key of ["hooks/useSection01Motion.ts", "hooks/useSection02Motion.ts", "hooks/usePageMotion.ts"]) {
      const content = files[key] ?? "";
      expect(content).toContain(`document.querySelector("${root}")`);
      expect(content).toContain("return scroller ? { scroller } : {};");
      expect(content).not.toContain(`scroller: "${root}"`);
    }
    for (const path of [
      "hooks/useSection01Motion.ts",
      "hooks/useSection02Motion.ts",
      "hooks/usePageMotion.ts",
      "components/MotionRoot.tsx",
    ]) {
      expect(diagnostics(path, files[path] ?? ""), path).toEqual([]);
    }
    for (const emitted of [
      emitVite(split, "", "x", { manifest, authored: true }),
      emitAstro(split, "", "x", { manifest, authored: true }),
    ]) {
      const webFiles = byPath(emitted.files);
      for (const path of [
        "src/animations/section01.js",
        "src/animations/section02.js",
        "src/animations/page.js",
      ]) {
        expect(diagnostics(path, webFiles[path] ?? ""), path).toEqual([]);
      }
    }
    const manifestJson = JSON.parse(files["motion.manifest.json"] ?? "{}") as MotionManifest;
    expect(manifestJson.sections[0]?.triggers[0]).toMatchObject({ scrollMode: "element", scrollRoot: root });

    // Placeholder TRIGGERS keep scroll fields when a trigger has no synthesized timeline.
    const placeholderManifest: MotionManifest = {
      ...manifest,
      sections: manifest.sections.map((section, i) =>
        i === 0 ? { ...section, triggers: [{ ...section.triggers[0]!, keyframes: [] }] } : section,
      ),
    };
    const placeholders = byPath(emitNext(split, "", "x", { manifest: placeholderManifest, authored: false }).files);
    const hook = placeholders["hooks/useSection01Motion.ts"] ?? "";
    expect(hook).toContain('"scrollMode":"element"');
    expect(hook).toContain(`"scrollRoot":"${root}"`);
    expect(diagnostics("hooks/useSection01Motion.ts", hook)).toEqual([]);

    // Document mode ignores any stray scrollRoot and emits no scroller.
    const docParsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [],
      observed: {
        scrollMode: "document",
        scrollRoot: root,
        tracks: [observedTrack({ scrollMode: "document" })],
      },
    });
    if ("error" in docParsed) throw new Error(docParsed.error);
    const docManifest = buildMotionManifest(split, docParsed.census);
    expect(docManifest.sections[0]?.triggers[0]?.scrollMode).toBe("document");
    expect(docManifest.sections[0]?.triggers[0]?.scrollRoot).toBeUndefined();
    const docHook = byPath(emitNext(split, "", "x", { manifest: docManifest, authored: true }).files)[
      "hooks/useSection01Motion.ts"
    ];
    expect(docHook).not.toContain("scroller");
  });

  it("redacts raw observed scrollRoot/staggerGroup/selector supplied directly to buildMotionManifest", () => {
    const split = splitBuild(sample4());
    for (const [rawRoot, expectedRoot] of [
      ["div#root?token=SECRET", "div#root"],
      ["div#https://user:pw@example.com/root?token=SECRET", "div#https://example.com/root"],
    ] as const) {
      const parsed = normalizeScrollCensus({
        anims: [],
        gsapTriggers: [],
        observed: {
          scrollMode: "element",
          scrollRoot: "div#safe",
          tracks: [
            observedTrack({
              keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
              staggerGroup: "g",
            }),
          ],
        },
      });
      if ("error" in parsed) throw new Error(parsed.error);
      const rawTrack = parsed.census.observedTracks[0]!;
      rawTrack.selector = "#a .title?token=SECRET";
      rawTrack.scrollRoot = rawRoot;
      rawTrack.staggerGroup = "g?token=SECRET";
      const manifest = buildMotionManifest(split, parsed.census);
      const trigger = manifest.sections[0]?.triggers[0];
      expect(trigger).toMatchObject({
        selector: "#a .title",
        staggerGroup: "g",
        scrollMode: "element",
        scrollRoot: expectedRoot,
      });
      const serialized = JSON.stringify(manifest);
      expect(serialized).not.toContain("SECRET");
      expect(serialized).not.toContain("pw@");
    }
  });

  it("remaps html>body structural selectors and scrollRoot into Next.js <main> rebuilds only", () => {
    const split = splitBuild(readFileSync(join(FIXTURES, "sample.html"), "utf8"));
    expect(split.rehost).toBeNull();
    const selector = "html>body>section:nth-of-type(1)>h2";
    const scrollRoot = "html>body>div:nth-of-type(1)";
    const observed = {
      scrollMode: "element" as const,
      scrollRoot,
      tracks: [
        observedTrack({
          selector,
          tag: "h2",
          props: ["opacity", "transform"],
          scrollMode: "element" as const,
          scrollRoot,
          keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
        }),
      ],
    };
    const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], observed });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const nextFiles = byPath(emitNext(split, "", "x", { manifest, authored: true }).files);
    const nextHooks = Object.entries(nextFiles)
      .filter(([path]) => path.startsWith("hooks/use") && path.endsWith("Motion.ts"))
      .map(([, content]) => content)
      .join("\n");
    expect(nextHooks).toContain("html>body>main>section:nth-of-type(1)>h2");
    expect(nextHooks).toContain('document.querySelector("html>body>main>div:nth-of-type(1)")');
    expect(nextHooks).not.toContain(`"${selector}"`);
    const viteFiles = byPath(emitVite(split, "", "x", { manifest, authored: true }).files);
    const viteAnimations = Object.entries(viteFiles)
      .filter(([path]) => path.startsWith("src/animations/"))
      .map(([, content]) => content)
      .join("\n");
    expect(viteAnimations).toContain(selector);
    expect(viteAnimations).toContain('document.querySelector("html>body>div:nth-of-type(1)")');
    expect(viteAnimations).not.toContain("html>body>main>section");

    // Native rehost pages render a React fragment without <main>: selectors
    // and scrollRoot must stay captured as-is.
    const rehostSplit = splitBuild(sample4());
    expect(rehostSplit.rehost).not.toBeNull();
    const rehostParsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], observed });
    if ("error" in rehostParsed) throw new Error(rehostParsed.error);
    const rehostManifest = buildMotionManifest(rehostSplit, rehostParsed.census);
    const rehostFiles = byPath(emitNext(rehostSplit, "", "x", { manifest: rehostManifest, authored: true }).files);
    const rehostHooks = Object.entries(rehostFiles)
      .filter(([path]) => path.startsWith("hooks/use") && path.endsWith("Motion.ts"))
      .map(([, content]) => content)
      .join("\n");
    expect(rehostHooks).toContain(selector);
    expect(rehostHooks).toContain(`document.querySelector("${scrollRoot}")`);
    expect(rehostHooks).not.toContain("html>body>main>");
  });

  it("remaps Next motion selectors through the full-body fallback div wrapper", () => {
    const html = `<!doctype html><html><head></head><body><h1>Hi</h1><p>Copy</p></body></html>`;
    const split = splitBuild(html);
    expect(split.fullBodyFallback).toBe(true);
    const selector = "html>body>h1";
    const scrollRoot = "html>body>div:nth-of-type(1)";
    const observed = {
      scrollMode: "element" as const,
      scrollRoot,
      tracks: [
        observedTrack({
          selector,
          tag: "h1",
          props: ["opacity", "transform"],
          scrollMode: "element" as const,
          scrollRoot,
          keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
        }),
      ],
    };
    const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], observed });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const nextFiles = byPath(emitNext(split, "", "x", { manifest, authored: true }).files);
    const nextHooks = Object.entries(nextFiles)
      .filter(([path]) => path.startsWith("hooks/use") && path.endsWith("Motion.ts"))
      .map(([, content]) => content)
      .join("\n");
    expect(nextHooks).toContain("html>body>main>div>h1");
    expect(nextHooks).toContain('document.querySelector("html>body>main>div>div:nth-of-type(1)")');
    expect(nextHooks).not.toContain("html>body>main>h1");
  });

  it("keeps measured scrub bounds when the observed range is collapsed", () => {
    const split = splitBuild(sample4());
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [
        { selector: "#a .title", scrub: true, pin: false, startPx: 100, endPx: 800, vars: {} },
      ],
      observed: {
        tracks: [
          observedTrack({
            scrub: false,
            pin: false,
            startPx: 400,
            endPx: 400,
            keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
          }),
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const trigger = manifest.sections[0]?.triggers[0];
    expect(trigger).toMatchObject({
      selector: "#a .title",
      start: 100,
      end: 800,
      scrub: true,
      motionKind: "scrub",
    });
  });

  it("merge ORs pin/scrub across duplicate matching triggers before splicing them", () => {
    const split = splitBuild(sample4());
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [
        { selector: "#a .title", scrub: false, pin: false, startPx: 0, endPx: 400, vars: {} },
        { selector: "#a .title", scrub: true, pin: true, startPx: 0, endPx: 900, vars: {} },
      ],
      observed: {
        tracks: [
          observedTrack({
            scrub: false,
            pin: false,
            keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
          }),
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const triggers = manifest.sections[0]?.triggers ?? [];
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      selector: "#a .title",
      pin: true,
      scrub: true,
      motionKind: "scrub",
    });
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

  it("executes generated Next hook and Vite/Astro module with missing/throwing querySelector", () => {
    const split = splitBuild(sample4());
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [],
      scrubCurves: [],
      observed: {
        scrollMode: "element",
        scrollRoot: "div#scroller",
        tracks: [
          observedTrack({
            scrub: true,
            pin: true,
            keyframes: [kf(0, { opacity: "0" }), kf(1, { opacity: "1" })],
          }),
        ],
      },
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    const hook = byPath(emitNext(split, "", "x", { manifest, authored: true }).files)["hooks/useSection01Motion.ts"] ?? "";
    expect(hook).toContain('document.querySelector("div#scroller")');

    const makeEnv = (documentMock: { querySelector: (selector: string) => unknown }) => {
      const timelineConfigs: Record<string, unknown>[] = [];
      const gsap = {
        registerPlugin() {},
        context(fn: () => void) {
          fn();
          return { revert() {} };
        },
        timeline(config: unknown) {
          timelineConfigs.push(config as Record<string, unknown>);
          const tl = {
            fromTo() {
              return tl;
            },
            to() {
              return tl;
            },
            from() {
              return tl;
            },
          };
          return tl;
        },
      };
      const ScrollTrigger = { refresh() {} };
      const requireMock = (id: string) => {
        if (id === "react") return { useEffect: (fn: () => void) => fn() };
        if (id === "gsap") return gsap;
        if (id === "gsap/ScrollTrigger") return { ScrollTrigger };
        if (id === "./useSectionMotion") return { prefersReducedMotion: () => false };
        throw new Error(`unexpected module ${id}`);
      };
      return { timelineConfigs, requireMock, documentMock };
    };

    const executeHook = (source: string, documentMock: { querySelector: (selector: string) => unknown }) => {
      const js = ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true,
        },
      }).outputText;
      const env = makeEnv(documentMock);
      const exports: Record<string, unknown> = {};
      new Function("require", "exports", "document", js)(env.requireMock, exports, documentMock);
      (exports.useSection01Motion as () => void)();
      return env.timelineConfigs;
    };

    const executeWebModule = (source: string, documentMock: { querySelector: (selector: string) => unknown }) => {
      const js = ts.transpileModule(source, {
        fileName: "section01.js",
        compilerOptions: {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true,
          allowJs: true,
        },
      }).outputText;
      const env = makeEnv(documentMock);
      const exports: Record<string, unknown> = {};
      const windowMock = { matchMedia: () => ({ matches: false }) };
      new Function("require", "exports", "window", "document", js)(
        env.requireMock,
        exports,
        windowMock,
        documentMock,
      );
      (exports.initSection01 as () => () => void)();
      return env.timelineConfigs;
    };

    for (const documentMock of [
      { querySelector: () => null },
      {
        querySelector: () => {
          throw new Error("bad selector");
        },
      },
    ]) {
      const hookConfigs = executeHook(hook, documentMock);
      expect(hookConfigs.length).toBeGreaterThan(0);
      const hookTrigger = (hookConfigs[0] as { scrollTrigger: Record<string, unknown> }).scrollTrigger;
      expect(hookTrigger.trigger).toBe("#a .title");
      expect(hookTrigger).not.toHaveProperty("scroller");

      for (const emitted of [
        emitVite(split, "", "x", { manifest, authored: true }),
        emitAstro(split, "", "x", { manifest, authored: true }),
      ]) {
        const webFiles = byPath(emitted.files);
        const webConfigs = executeWebModule(webFiles["src/animations/section01.js"] ?? "", documentMock);
        expect(webConfigs.length).toBeGreaterThan(0);
        const webTrigger = (webConfigs[0] as { scrollTrigger: Record<string, unknown> }).scrollTrigger;
        expect(webTrigger.trigger).toBe("#a .title");
        expect(webTrigger).not.toHaveProperty("scroller");
      }
    }
  });
});
