import { describe, expect, it } from "vitest";
import {
  ALIGNED_SWEEP_SNIPPET,
  CHECKPOINT_SNIPPET,
  INTERACTIVE_DISCOVERY_SNIPPET,
  alignedSweepToScrollRaw,
  compareFilmstripFrames,
  compareMotionEvidence,
  compareMotionEvidenceDetailed,
  INTERACTION_SNAPSHOT_SNIPPET,
  sanitizeAlignedSweep,
  verifyMotionFidelity,
  withStepTimeout,
} from "../src/motion-fidelity.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import type { MotionEvidenceGraph } from "../src/motion-evidence.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

it("scores identical graphs as matches and reports ranked range/trajectory deltas", () => {
  const ref = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
  const same = compareMotionEvidence(ref, ref);
  expect(same.metrics.placement).toMatchObject({ precision: 1, recall: 1, missing: 0, extra: 0 });
  expect(same.metrics.triggerRange.meanPx).toBe(0);
  expect(same.metrics.trajectory.rms).toBe(0);
  expect(same.deltas).toHaveLength(0);

  const shiftedGraph = structuredClone(ref);
  shiftedGraph.triggers[0]!.range!.startPx = 260;
  shiftedGraph.triggers[0]!.range!.endPx = 1120;
  shiftedGraph.tracks[0]!.channels[0]!.keyframes = [{ offset: 0, value: "1" }, { offset: 1, value: "0" }];
  const bad = compareMotionEvidence(ref, shiftedGraph, { maxDeltas: 25 });
  expect(bad.metrics.triggerRange.maxPx).toBeGreaterThan(100);
  expect(bad.deltas.map((d) => d.kind)).toEqual(expect.arrayContaining(["trigger-range", "trajectory"]));
  expect(bad.deltas.length).toBeLessThanOrEqual(25);
  expect(bad.deltas[0]!.severity).toBeGreaterThanOrEqual(bad.deltas[bad.deltas.length - 1]!.severity);

  const missing = structuredClone(ref);
  missing.tracks = [];
  missing.triggers = [];
  expect(compareMotionEvidence(ref, missing).metrics.placement).toMatchObject({ recall: 0, missing: 1 });
});

it("compares filmstrip signatures and optional rect drift", () => {
  const frame = { atMs: 0, scrollY: 0, shotHash: "a", signature: [0, 0.5, 1], changedFraction: 0, rects: [{ selector: "div:nth-of-type(1)", x: 0, y: 0, width: 10, height: 10 }] };
  expect(compareFilmstripFrames([frame], [frame]).frameSimilarity).toBeCloseTo(1, 5);
  const moved = { ...frame, signature: [1, 0, 1], rects: [{ ...frame.rects[0]!, x: 20 }] };
  expect(compareFilmstripFrames([frame], [moved]).frameSimilarity).toBeLessThan(1);
  expect(compareFilmstripFrames([frame], [moved]).componentDeltaPx).toBeGreaterThan(0);
});

const emptyGraph = (): MotionEvidenceGraph => ({
  version: 1,
  scenes: [],
  triggers: [],
  tracks: [],
  timelines: [],
  interactions: [],
  textAnimations: [],
  visualTracks: [],
  variants: [],
  truncated: false,
  gaps: [],
  limitations: [],
});

const timing = (
  over: Partial<MotionEvidenceGraph["tracks"][number]["timing"]> = {},
): MotionEvidenceGraph["tracks"][number]["timing"] => ({
  durationMs: 300,
  delayMs: 0,
  staggerMs: 0,
  iterations: 1,
  direction: null,
  fill: null,
  easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
  ...over,
});

const track = (
  selector = "#box",
  over: Partial<MotionEvidenceGraph["tracks"][number]> = {},
): MotionEvidenceGraph["tracks"][number] => ({
  id: "track-1",
  selector,
  channels: [
    {
      property: "opacity",
      keyframes: [
        { offset: 0, value: 0 },
        { offset: 1, value: 1 },
      ],
      provenance: "observed-time-series",
      confidence: 0.8,
      gaps: [],
    },
  ],
  timing: timing(),
  provenance: "observed-time-series",
  confidence: 0.8,
  gaps: [],
  ...over,
});

const trigger = (
  selector = "#box",
  over: Partial<MotionEvidenceGraph["triggers"][number]> = {},
): MotionEvidenceGraph["triggers"][number] => ({
  id: "trigger-1",
  sceneId: "scene-1",
  selector,
  trackIds: ["track-1"],
  mechanism: "gsap-scrolltrigger",
  kind: "scroll-scrub",
  range: {
    startPx: 100,
    endPx: 900,
    scrollMode: "document",
    pin: true,
    pinSpacingPx: null,
    scrub: true,
    snap: { points: [0, 0.5, 1], direction: null, delayMs: null },
  },
  timing: timing(),
  provenance: "gsap-registry",
  confidence: 0.95,
  gaps: [],
  ...over,
});

describe("compareMotionEvidence edge cases", () => {
  it("never throws on malformed graphs and treats missing arrays as empty", () => {
    expect(() => compareMotionEvidence(null as any, undefined as any)).not.toThrow();
    const both = compareMotionEvidence(null as any, undefined as any);
    expect(both.metrics.placement).toMatchObject({
      precision: 1,
      recall: 1,
      missing: 0,
      extra: 0,
    });
    const malformed = compareMotionEvidence(
      { tracks: "bad", triggers: [{ selector: 7 }], interactions: null } as any,
      { tracks: [null], triggers: "nope", interactions: 12 } as any,
    );
    expect(malformed.metrics.placement.missing).toBe(0);
    expect(Array.isArray(malformed.deltas)).toBe(true);
  });

  it("reports duration, easing, pin and snap differences", () => {
    const ref = emptyGraph();
    ref.tracks = [track("#box")];
    ref.triggers = [trigger("#box")];
    const build = structuredClone(ref);
    build.tracks[0]!.timing = timing({
      durationMs: 500,
      easing: { raw: "linear", normalized: "linear", source: "exact", fitError: 0 },
    });
    build.triggers[0]!.timing = timing({
      durationMs: 500,
      easing: { raw: "linear", normalized: "linear", source: "exact", fitError: 0 },
    });
    build.triggers[0]!.range = { ...build.triggers[0]!.range!, pin: false, snap: null };
    const diff = compareMotionEvidence(ref, build);
    expect(diff.metrics.timing.durationMs).toBe(200);
    expect(diff.metrics.timing.easingRms).toBeGreaterThan(0);
    expect(diff.metrics.placement.pinMatches).toBe(false);
    expect(diff.metrics.placement.snapMatches).toBe(false);
    expect(diff.deltas.map((d) => d.kind)).toEqual(
      expect.arrayContaining(["duration", "easing", "pin", "snap"]),
    );
  });

  it("differs on settled values, zero-scores missing interactions, and compares timing/easing", () => {
    const makeInteraction = (
      id: string,
      triggerSelector: string,
      action: "hover" | "click",
      opacity: string,
      interactionTiming = timing(),
    ): MotionEvidenceGraph["interactions"][number] => ({
      id,
      triggerSelector,
      action,
      targetSelector: triggerSelector,
      states: [
        { name: "rest", styles: { opacity: "1" }, attrs: {}, timestampMs: 0 },
        { name: "settled", styles: { opacity }, attrs: {}, timestampMs: 10 },
      ],
      channels: [],
      timing: interactionTiming,
      reverse: false,
      provenance: "observed-time-series",
      confidence: 0.8,
      gaps: [],
    });

    const valueRef = emptyGraph();
    valueRef.interactions = [makeInteraction("i1", "#btn", "hover", "0.5")];
    const valueBuild = structuredClone(valueRef);
    valueBuild.interactions[0]!.states[1]!.styles.opacity = "0.9";
    const valueDiff = compareMotionEvidence(valueRef, valueBuild);
    expect(valueDiff.metrics.interactions.stateScore).not.toBeNull();
    expect(valueDiff.metrics.interactions.stateScore!).toBeLessThan(1);
    expect(valueDiff.deltas.some((d) => d.kind === "interaction-state")).toBe(true);

    const missingRef = emptyGraph();
    missingRef.interactions = [
      makeInteraction("i1", "#a", "hover", "0.5"),
      makeInteraction("i2", "#b", "click", "0.5"),
    ];
    const missingBuild = structuredClone(missingRef);
    missingBuild.interactions = [missingBuild.interactions[0]!];
    const missingDiff = compareMotionEvidence(missingRef, missingBuild);
    expect(missingDiff.metrics.interactions.stateScore).toBeCloseTo(0.5, 5);
    expect(missingDiff.deltas.some((d) => d.kind === "interaction-state")).toBe(true);

    const timingRef = emptyGraph();
    timingRef.interactions = [makeInteraction("i1", "#btn", "hover", "0.5")];
    const timingBuild = structuredClone(timingRef);
    timingBuild.interactions[0]!.timing = timing({
      durationMs: 500,
      easing: { raw: "linear", normalized: "linear", source: "exact", fitError: 0 },
    });
    timingBuild.interactions[0]!.states[1]!.styles.opacity = "0.5";
    const timingDiff = compareMotionEvidence(timingRef, timingBuild);
    expect(timingDiff.metrics.timing.durationMs).toBe(200);
    expect(timingDiff.metrics.timing.easingRms).toBeGreaterThan(0);
    expect(timingDiff.deltas.map((d) => d.kind)).toEqual(
      expect.arrayContaining(["duration", "easing"]),
    );
  });

  it("keeps signed velocity correlation for opposite-direction motion", () => {
    const ref = emptyGraph();
    ref.tracks = [track("#opposite")];
    ref.tracks[0]!.channels[0]!.keyframes = [
      { offset: 0, value: 0 },
      { offset: 1, value: 1 },
    ];
    const build = structuredClone(ref);
    build.tracks[0]!.channels[0]!.keyframes = [
      { offset: 0, value: 1 },
      { offset: 1, value: 0 },
    ];
    const diff = compareMotionEvidence(ref, build);
    expect(diff.metrics.trajectory.velocityCorrelation).not.toBeNull();
    expect(diff.metrics.trajectory.velocityCorrelation!).toBeCloseTo(-1, 5);
    expect(diff.metrics.trajectory.velocityCorrelation!).toBeGreaterThanOrEqual(-1);
  });

  it("keeps every metric and delta finite for extreme finite inputs", () => {
    const ref = emptyGraph();
    ref.tracks = [
      track("#extreme", {
        timing: timing({ durationMs: 1e308 }),
        channels: [
          {
            property: "opacity",
            keyframes: [
              { offset: 0, value: 0 },
              { offset: 1, value: 1e308 },
            ],
            provenance: "observed-time-series",
            confidence: 0.8,
            gaps: [],
          },
        ],
      }),
    ];
    ref.triggers = [
      trigger("#extreme", {
        timing: timing({ durationMs: 1e308 }),
        range: {
          startPx: 0,
          endPx: 1e308,
          scrollMode: "document",
          pin: true,
          pinSpacingPx: null,
          scrub: true,
          snap: null,
        },
      }),
    ];
    const build = structuredClone(ref);
    build.tracks[0]!.channels[0]!.keyframes = [
      { offset: 0, value: 0 },
      { offset: 1, value: -1e308 },
    ];
    build.tracks[0]!.timing = timing({ durationMs: -1e308 });
    build.triggers[0]!.timing = timing({ durationMs: -1e308 });
    build.triggers[0]!.range = {
      ...build.triggers[0]!.range!,
      startPx: 1e308,
      endPx: -1e308,
    };
    const diff = compareMotionEvidence(ref, build);
    const assertFinite = (value: unknown): void => {
      if (typeof value === "number") {
        expect(Number.isFinite(value)).toBe(true);
      } else if (Array.isArray(value)) {
        for (const item of value) assertFinite(item);
      } else if (value && typeof value === "object") {
        for (const item of Object.values(value as Record<string, unknown>)) {
          assertFinite(item);
        }
      }
    };
    assertFinite(diff.metrics);
    assertFinite(diff.deltas);
    expect(diff.metrics.trajectory.rms).not.toBeNull();
    expect(Number.isFinite(diff.metrics.trajectory.rms!)).toBe(true);
    expect(Number.isFinite(diff.metrics.timing.durationMs!)).toBe(true);
    expect(Number.isFinite(diff.metrics.triggerRange.maxPx!)).toBe(true);
    expect(diff.metrics.trajectory.score).toBeGreaterThanOrEqual(0);
    expect(diff.metrics.trajectory.score).toBeLessThanOrEqual(1);
  });

  it("exposes uncapped delta counts for truncation limitation wiring", () => {
    const ref = emptyGraph();
    ref.tracks = Array.from({ length: 30 }, (_, i) => track(`#cap-${i}`));
    const detailed = compareMotionEvidenceDetailed(ref, emptyGraph());
    expect(detailed.rawDeltaCount).toBeGreaterThan(25);
    expect(detailed.deltaTruncated).toBe(true);
    expect(detailed.deltas).toHaveLength(25);
    expect(detailed.allDeltas.length).toBeGreaterThan(25);
  });

  it("flags aligned sweep truncation and propagates budget-truncated into the graph", () => {
    const rawTrack = (selector: string, channelCount: number) => ({
      selector,
      tag: "div",
      kind: "scrub",
      startPx: 0,
      endPx: 100,
      pin: false,
      pinSpacingPx: null,
      snap: null,
      scrollMode: "document",
      channels: Array.from({ length: channelCount }, (_, i) => ({
        property: `prop-${i}`,
        samples: [
          { y: 0, value: "0" },
          { y: 100, value: "1" },
        ],
      })),
      mechanism: "unknown",
      provenance: "observed-time-series",
      confidence: 0.7,
      gaps: [],
    });
    const raw = {
      maxScrollPx: 100,
      fractions: [0, 1],
      scrollYs: [0, 100],
      tracks: [
        rawTrack("#channels", 17),
        ...Array.from({ length: 60 }, (_, i) => rawTrack(`#track-${i}`, 1)),
      ],
      truncated: false,
      limitations: [],
    };
    const sweep = sanitizeAlignedSweep(raw);
    expect(sweep.truncated).toBe(true);
    expect(sweep.tracks).toHaveLength(60);
    expect(sweep.tracks[0]!.channels).toHaveLength(16);
    expect(sweep.limitations.join(" ")).toMatch(/channels capped at 16/);
    expect(sweep.limitations.join(" ")).toMatch(/tracks capped at 60/);
    const scroll = alignedSweepToScrollRaw(sweep);
    expect(scroll.truncated).toBe(true);
    const graph = buildMotionEvidenceGraph({ scroll }).graph;
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });

  it("scores interaction state overlap and reverse recall", () => {
    const ref = emptyGraph();
    ref.interactions = [
      {
        id: "i1",
        triggerSelector: "#btn",
        action: "hover",
        targetSelector: "#btn",
        states: [
          { name: "rest", styles: { opacity: "1" }, attrs: {}, timestampMs: 0 },
          { name: "hover", styles: { opacity: "0.5" }, attrs: {}, timestampMs: 10 },
        ],
        channels: [],
        timing: timing(),
        reverse: true,
        provenance: "observed-time-series",
        confidence: 0.8,
        gaps: [],
      },
    ];
    const build = structuredClone(ref);
    build.interactions[0]!.reverse = false;
    build.interactions[0]!.states[1]!.styles.opacity = "1";
    const diff = compareMotionEvidence(ref, build);
    expect(diff.metrics.interactions.reverseRecall).toBe(0);
    expect(diff.metrics.interactions.stateScore).not.toBeNull();
    expect(diff.metrics.interactions.stateScore!).toBeLessThan(1);
    expect(diff.deltas.some((d) => d.kind === "interaction-state")).toBe(true);
  });

  it("treats constant/string channels honestly", () => {
    const ref = emptyGraph();
    ref.tracks = [track("#const")];
    ref.tracks[0]!.channels = [
      {
        property: "opacity",
        keyframes: [
          { offset: 0, value: 0 },
          { offset: 1, value: 0 },
        ],
        provenance: "observed-time-series",
        confidence: 0.8,
        gaps: [],
      },
    ];
    const build = structuredClone(ref);
    build.tracks[0]!.channels[0]!.keyframes = [
      { offset: 0, value: 1 },
      { offset: 1, value: 1 },
    ];
    const constantDiff = compareMotionEvidence(ref, build);
    expect(constantDiff.metrics.trajectory.rms).toBeCloseTo(1, 5);

    const refString = emptyGraph();
    refString.tracks = [track("#str")];
    refString.tracks[0]!.channels = [
      {
        property: "color",
        keyframes: [
          { offset: 0, value: "red" },
          { offset: 1, value: "blue" },
        ],
        provenance: "observed-time-series",
        confidence: 0.8,
        gaps: [],
      },
    ];
    const buildString = structuredClone(refString);
    buildString.tracks[0]!.channels[0]!.keyframes = [
      { offset: 0, value: "green" },
      { offset: 1, value: "blue" },
    ];
    const stringDiff = compareMotionEvidence(refString, buildString);
    expect(stringDiff.metrics.trajectory.rms).toBeGreaterThan(0);
    expect(stringDiff.deltas.some((d) => d.kind === "trajectory")).toBe(true);
  });

  it("caps and ranks deltas deterministically while redacting secrets", () => {
    const ref = emptyGraph();
    ref.tracks = Array.from({ length: 30 }, (_, i) =>
      track(`https://user:s3cr3t@host.test/sec${i}?token=abc123#frag`),
    );
    const missing = compareMotionEvidence(ref, emptyGraph());
    expect(missing.deltas).toHaveLength(25);
    for (const delta of missing.deltas) {
      expect(delta.detail.length).toBeLessThanOrEqual(300);
    }
    for (let i = 1; i < missing.deltas.length; i++) {
      expect(missing.deltas[i - 1]!.severity).toBeGreaterThanOrEqual(
        missing.deltas[i]!.severity,
      );
    }
    const blob = JSON.stringify(missing);
    for (const secret of ["s3cr3t", "abc123", "frag", "user:"]) {
      expect(blob).not.toContain(secret);
    }
    expect(compareMotionEvidence(ref, emptyGraph())).toEqual(missing);
  });
});

it("compareFilmstripFrames returns nulls for empty input and caps frames", () => {
  expect(compareFilmstripFrames([], [])).toEqual({
    frameSimilarity: null,
    componentDeltaPx: null,
  });
  const frames = Array.from({ length: 40 }, (_, i) => ({
    atMs: i * 10,
    scrollY: i * 4,
    shotHash: `h${i}`,
    signature: [i / 40, 0.5, 1 - i / 40],
    changedFraction: 0,
    rects: [{ selector: "#box", x: i, y: 0, width: 10, height: 10 }],
  }));
  const capped = compareFilmstripFrames(frames, frames, { maxFrames: 4 });
  expect(capped.frameSimilarity).toBeCloseTo(1, 5);
  expect(capped.componentDeltaPx).toBe(0);
});

describe("withStepTimeout", () => {
  it("rejects hung steps, honors abort, and resolves fast work", async () => {
    await expect(
      withStepTimeout(new Promise(() => {}), 20, undefined, "hung step"),
    ).rejects.toThrow(/timed out/);
    const ac = new AbortController();
    ac.abort();
    await expect(
      withStepTimeout(new Promise(() => {}), 1000, ac.signal, "aborted step"),
    ).rejects.toThrow(/cancel/i);
    await expect(withStepTimeout(Promise.resolve(7), 100, undefined, "fast step")).resolves.toBe(7);
  });
});

describe("INTERACTION_SNAPSHOT_SNIPPET redaction and bounds", () => {
  it("scrubs short and >160-char protocol-relative userinfo before capping", () => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      getComputedStyle: g.getComputedStyle,
      __name: g.__name,
    };
    const shortProtocolRelative =
      "//user:secret@host.test/short.png?token=abc123#frag";
    const longProtocolRelative =
      "//" +
      "u".repeat(300) +
      ":secret@host.test/long.png?token=abc123#frag " +
      "z".repeat(300);
    const styles: Record<string, string> = {
      "background-image": `url("${shortProtocolRelative}")`,
      "box-shadow": `0 0 1px ${longProtocolRelative}`,
      color: "red",
    };
    const attrs: Record<string, string> = {
      class: longProtocolRelative,
      "data-state": shortProtocolRelative,
    };
    try {
      g.__name =
        typeof g.__name === "function"
          ? g.__name
          : (target: any) => target;
      g.document = {
        querySelector: (selector: string) =>
          selector === "html>body>button"
            ? {
                getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
              }
            : null,
      };
      g.getComputedStyle = () => ({
        getPropertyValue: (prop: string) => styles[prop] ?? "",
      });
      const snap = (INTERACTION_SNAPSHOT_SNIPPET as any)({
        selector: "html>body>button",
      }) as {
        styles: Record<string, string>;
        attrs: Record<string, string>;
      };
      const blob = JSON.stringify(snap);
      for (const secret of ["secret", "abc123", "frag", "@", "uuuuuuuuuuuuuu"]) {
        expect(blob).not.toContain(secret);
      }
      expect(snap.styles["background-image"]).toContain("//host.test/short.png");
      expect(snap.attrs["data-state"]).toContain("//host.test/short.png");
      expect(snap.styles["box-shadow"]).toContain("//host.test/long.png");
      expect(snap.attrs.class).toContain("//host.test/long.png");
      for (const value of Object.values(snap.styles)) {
        expect(value.length).toBeLessThanOrEqual(160);
      }
      for (const value of Object.values(snap.attrs)) {
        expect(value.length).toBeLessThanOrEqual(160);
      }
      expect(snap.attrs.class!.length).toBe(160);
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("scrubs URLs/CSS/secrets before capping styles and attrs", () => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      getComputedStyle: g.getComputedStyle,
      __name: g.__name,
    };
    const secretStyle =
      'url("https://user:s3cr3t@host.test/bg.png?token=abc123#frag") 0 0 no-repeat ' +
      "A".repeat(220) +
      " Bearer TOKEN_SECRET apiKey=API_SECRET";
    const longAttr =
      "cls-" +
      "B".repeat(220) +
      " https://user:s3cr3t@host.test/a?token=abc123#frag Bearer TOKEN_SECRET apiKey=API_SECRET";
    const styles: Record<string, string> = {
      "background-image": secretStyle,
      "box-shadow": "0 0 1px data:image/png;base64,AAAA1234",
      color: "rgb(1, 2, 3)",
      opacity: "0.5",
    };
    const attrs: Record<string, string> = { class: longAttr, "aria-expanded": "true" };
    try {
      g.__name =
        typeof g.__name === "function"
          ? g.__name
          : (target: any) => target;
      g.document = {
        querySelector: (selector: string) =>
          selector === "html>body>button"
            ? {
                getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
              }
            : null,
      };
      g.getComputedStyle = () => ({
        getPropertyValue: (prop: string) => styles[prop] ?? "",
      });
      const snap = (INTERACTION_SNAPSHOT_SNIPPET as any)({
        selector: "html>body>button",
      }) as {
        styles: Record<string, string>;
        attrs: Record<string, string>;
      };
      expect(snap).toBeTruthy();
      const blob = JSON.stringify(snap);
      for (const secret of [
        "s3cr3t",
        "abc123",
        "frag",
        "TOKEN_SECRET",
        "API_SECRET",
        "AAAA1234",
        "user:",
      ]) {
        expect(blob).not.toContain(secret);
      }
      for (const value of Object.values(snap.styles)) {
        expect(value.length).toBeLessThanOrEqual(160);
      }
      expect(snap.attrs.class!.length).toBeLessThanOrEqual(160);
      expect(snap.attrs["aria-expanded"]).toBe("true");
      expect(snap.styles["background-image"]).toContain("url(");
      expect(snap.styles["background-image"]).toContain("host.test/bg.png");
      expect(snap.styles["box-shadow"]).toContain("data:image/png");
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("scrubs WHATWG backslash URLs and Basic token punctuation before capping", () => {
    const g = globalThis as any;
    const saved = { document: g.document, getComputedStyle: g.getComputedStyle, __name: g.__name };
    const styles: Record<string, string> = {
      "background-image": 'url("\\\\user:pass@host.test/bg.png?token=ABC")',
      color: `Basic abc_def== https://host.test/a\\\\b ${"x".repeat(200)}`,
      filter: 'javascript:alert("SECRET")',
    };
    const attrs: Record<string, string> = {
      class: "\\\\user:pass@host.test/x?token=ABC",
    };
    try {
      g.__name = typeof g.__name === "function" ? g.__name : (target: any) => target;
      g.document = {
        querySelector: () => ({ getAttribute: (name: string) => attrs[name] ?? null }),
      };
      g.getComputedStyle = () => ({ getPropertyValue: (prop: string) => styles[prop] ?? "" });
      const snap = (INTERACTION_SNAPSHOT_SNIPPET as any)({ selector: "button" });
      const blob = JSON.stringify(snap);
      for (const secret of ["user:pass", "token=ABC", "ABC", "SECRET", "abc_def"]) {
        expect(blob, secret).not.toContain(secret);
      }
      expect(blob).toContain("Basic [redacted]");
      expect(blob).toContain("\\\\host.test/x");
      expect(snap.styles.filter).toContain("javascript:");
      for (const value of Object.values(snap.styles) as string[]) {
        expect(value.length).toBeLessThanOrEqual(160);
      }
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("scrubs mixed-slash, slashless authority and nested container secrets before capping", () => {
    const g = globalThis as any;
    const saved = { document: g.document, getComputedStyle: g.getComputedStyle, __name: g.__name };
    const long1 = "Z".repeat(120) + "NEST_TAIL_1";
    const long2 = "Q".repeat(120) + "NEST_TAIL_2";
    const styles: Record<string, string> = {
      "background-image": 'url("http:user:pass@host.test/a?token=SECRET")',
      "background-color": "background:url(https://user:pass@host.test/bgc.png?token=BGC)",
      "box-shadow": `0 0 1px ${String.raw`\/user:pass@host.test/b?token=SECRET`}`,
      color: `{"token":${"[".repeat(10)}"${long1}"${"]".repeat(10)}}`,
      filter: `{"password":${"{".repeat(10)}"${long2}"${"}".repeat(10)}}`,
      "border-radius": `{"token":[{"a":"}]MIXED_CONTAINER_ONE","b":['[}MIXED_CONTAINER_TWO']}]}`,
      "outline-color": `{"password":${"[".repeat(1000)}"UNBALANCED_CONTAINER"`,
    };
    const attrs: Record<string, string> = {
      class: String.raw`/\user:pass@host.test/c?token=SECRET`,
      "data-state": "https:user:pass@host.test/d?token=SECRET",
    };
    try {
      g.__name = typeof g.__name === "function" ? g.__name : (target: any) => target;
      g.document = {
        querySelector: () => ({ getAttribute: (name: string) => attrs[name] ?? null }),
      };
      g.getComputedStyle = () => ({ getPropertyValue: (prop: string) => styles[prop] ?? "" });
      const snap = (INTERACTION_SNAPSHOT_SNIPPET as any)({ selector: "button" });
      const blob = JSON.stringify(snap);
      for (const secret of [
        "user:pass",
        "SECRET",
        "token=",
        "BGC",
        "NEST_TAIL",
        "ZZZZZZZZZZ",
        "QQQQQQQQQQ",
        "MIXED_CONTAINER_ONE",
        "MIXED_CONTAINER_TWO",
        "UNBALANCED_CONTAINER",
      ]) {
        expect(blob, secret).not.toContain(secret);
      }
      expect(blob).toContain("[redacted]");
      expect(snap.styles["background-image"]).toContain("host.test/a");
      expect(snap.styles["background-color"]).toContain("background:url(https://host.test/bgc.png)");
      expect(snap.styles["background-color"]).not.toContain("background:)");
      expect(snap.attrs.class).toContain("host.test/c");
      for (const value of Object.values(snap.styles) as string[]) {
        expect(value.length).toBeLessThanOrEqual(160);
      }
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("scrubs headers, compound keys, JSON secrets and opaque schemes before the 160-char cap", () => {
    const g = globalThis as any;
    const saved = { document: g.document, getComputedStyle: g.getComputedStyle, __name: g.__name };
    const longToken = "T".repeat(180) + "SNAP_TAIL";
    const secretStyle =
      `Authorization: Bearer ${longToken} private_key=${"P".repeat(100)}PRIVATE_TAIL ` +
      `encryptionKey=${"E".repeat(100)}ENC_TAIL {"token":"${"J".repeat(100)}JSON_TAIL"} ` +
      `Basic ${"Q".repeat(80)}BASIC_TAIL javascript:alert(${"Z".repeat(200)})`;
    const styles: Record<string, string> = {
      "background-image": `url("blob:https://user:${"u".repeat(180)}:secret@host.test/a.png?token=TOK")`,
      filter: `view-source:https://user:${"v".repeat(180)}@host.test/x?token=VS`,
      "box-shadow": `0 0 1px data:image/png;base64,${"D".repeat(200)}`,
      color: secretStyle,
    };
    const attrs: Record<string, string> = {
      class: `c-${"A".repeat(180)} Authorization: Bearer ${longToken}`,
      "aria-expanded": "true",
    };
    try {
      g.__name = typeof g.__name === "function" ? g.__name : (target: any) => target;
      g.document = {
        querySelector: (selector: string) =>
          selector === "html>body>button" ? { getAttribute: (name: string) => attrs[name] ?? null } : null,
      };
      g.getComputedStyle = () => ({ getPropertyValue: (prop: string) => styles[prop] ?? "" });
      const snap = (INTERACTION_SNAPSHOT_SNIPPET as any)({ selector: "html>body>button" });
      const blob = JSON.stringify(snap);
      for (const secret of [
        "SNAP_TAIL",
        "TTTTTTTTTTTTTTTT",
        "PRIVATE_TAIL",
        "ENC_TAIL",
        "JSON_TAIL",
        "BASIC_TAIL",
        "secret@",
        "vvvvvvvvvvvvvvvv",
        "DDDDDDDDDDDDDDDD",
        "ZZZZZZZZZZZZZZZZ",
        "TOK",
        "VS",
      ]) {
        expect(blob, secret).not.toContain(secret);
      }
      expect(blob).toContain("data:image/png");
      expect(blob).toContain("blob:");
      expect(blob).toContain("view-source:");
      expect(blob).toContain("javascript:");
      for (const value of Object.values(snap.styles)) expect(value.length).toBeLessThanOrEqual(160);
      expect(snap.attrs.class.length).toBeLessThanOrEqual(160);
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });
});

describe("ALIGNED_SWEEP_SNIPPET redaction and bounds", () => {
  it("scrubs and caps computed style values before storing samples", async () => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      getComputedStyle: g.getComputedStyle,
      setTimeout: g.setTimeout,
      clearTimeout: g.clearTimeout,
      requestAnimationFrame: g.requestAnimationFrame,
      innerHeight: g.innerHeight,
      scrollY: g.scrollY,
      scrollTo: g.scrollTo,
      __name: g.__name,
    };
    const shortProtocolRelative =
      "//user:secret@host.test/short.png?token=abc123#frag";
    const longProtocolRelative =
      "//" +
      "u".repeat(300) +
      ":secret@host.test/long.png?token=abc123#frag " +
      "z".repeat(300);
    try {
      g.__name =
        typeof g.__name === "function"
          ? g.__name
          : (target: any) => target;
      const scrollEl = { scrollHeight: 1000, scrollTop: 0 };
      g.innerHeight = 500;
      g.scrollY = 0;
      g.scrollTo = (_x: number, y: number) => {
        g.scrollY = y;
        scrollEl.scrollTop = y;
      };
      g.setTimeout = (fn: () => void) => {
        fn();
        return 1;
      };
      g.clearTimeout = () => {};
      g.requestAnimationFrame = (cb: () => void) => {
        cb();
        return 1;
      };
      const el = { tagName: "DIV", parentElement: null };
      g.document = {
        scrollingElement: scrollEl,
        documentElement: scrollEl,
        body: scrollEl,
        querySelectorAll: () => [el],
      };
      const stylesAt = (y: number): Record<string, string> =>
        y > 0
          ? {
              opacity: "0.5",
              "box-shadow": `0 0 2px ${longProtocolRelative}`,
              "clip-path": `url("${shortProtocolRelative}")`,
              filter: `blur(2px) ${shortProtocolRelative} Bearer TOKEN_SECRET apiKey=API_SECRET`,
            }
          : {
              opacity: "1",
              "box-shadow": `0 0 1px ${shortProtocolRelative}`,
              "clip-path": `url("${longProtocolRelative}")`,
              filter: `blur(1px) ${longProtocolRelative}`,
            };
      g.getComputedStyle = () => ({
        getPropertyValue: (prop: string) => stylesAt(g.scrollY)[prop] ?? "",
      });
      const raw = await (ALIGNED_SWEEP_SNIPPET as any)({
        fractions: [0, 1],
        settleMs: 0,
        maxElements: 10,
        maxTracks: 10,
      });
      expect(raw.tracks.length).toBeGreaterThan(0);
      const values: string[] = [];
      for (const track of raw.tracks) {
        for (const channel of track.channels) {
          for (const sample of channel.samples) values.push(sample.value);
        }
      }
      expect(values.length).toBeGreaterThan(0);
      for (const value of values) {
        expect(value.length).toBeLessThanOrEqual(160);
      }
      const blob = JSON.stringify(raw);
      for (const secret of [
        "secret",
        "abc123",
        "frag",
        "@",
        "TOKEN_SECRET",
        "API_SECRET",
        "uuuuuuuuuuuuuu",
      ]) {
        expect(blob).not.toContain(secret);
      }
      expect(values.some((v) => v.includes("//host.test/short.png"))).toBe(true);
      expect(values.some((v) => v.includes("//host.test/long.png"))).toBe(true);
      expect(values.some((v) => v.includes("url(//host.test/"))).toBe(true);
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.setTimeout === undefined) delete g.setTimeout;
      else g.setTimeout = saved.setTimeout;
      if (saved.clearTimeout === undefined) delete g.clearTimeout;
      else g.clearTimeout = saved.clearTimeout;
      if (saved.requestAnimationFrame === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = saved.requestAnimationFrame;
      if (saved.innerHeight === undefined) delete g.innerHeight;
      else g.innerHeight = saved.innerHeight;
      if (saved.scrollY === undefined) delete g.scrollY;
      else g.scrollY = saved.scrollY;
      if (saved.scrollTo === undefined) delete g.scrollTo;
      else g.scrollTo = saved.scrollTo;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("redacts quoted JSON secrets before the 160-char cap and re-redacts sanitized sweeps", async () => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      getComputedStyle: g.getComputedStyle,
      setTimeout: g.setTimeout,
      clearTimeout: g.clearTimeout,
      requestAnimationFrame: g.requestAnimationFrame,
      innerHeight: g.innerHeight,
      scrollY: g.scrollY,
      scrollTo: g.scrollTo,
      __name: g.__name,
    };
    try {
      g.__name = typeof g.__name === "function" ? g.__name : (target: any) => target;
      const scrollEl = { scrollHeight: 1000, scrollTop: 0 };
      g.innerHeight = 500;
      g.scrollY = 0;
      g.scrollTo = (_x: number, y: number) => {
        g.scrollY = y;
        scrollEl.scrollTop = y;
      };
      g.setTimeout = (fn: () => void) => {
        fn();
        return 1;
      };
      g.clearTimeout = () => {};
      g.requestAnimationFrame = (cb: () => void) => {
        cb();
        return 1;
      };
      const el = { tagName: "DIV", parentElement: null };
      g.document = {
        scrollingElement: scrollEl,
        documentElement: scrollEl,
        body: scrollEl,
        querySelectorAll: () => [el],
      };
      g.getComputedStyle = () => ({
        getPropertyValue: (prop: string) => {
          const suffix = g.scrollY > 0 ? "b" : "a";
          if (prop === "color") {
            return `{"token":${"[".repeat(10)}"${"Z".repeat(220)}TAIL_SECRET"${"]".repeat(10)},"v":"${suffix}"}`;
          }
          if (prop === "filter") {
            return `{"password":${"{".repeat(10)}"${"W".repeat(220)}W_TAIL"${"}".repeat(10)},"v":"${suffix}"}`;
          }
          if (prop === "clip-path") {
            return `{"token":[{"a":"}]MIXED_SWEEP_ONE","b":['[}MIXED_SWEEP_TWO']}],"v":"${suffix}"}`;
          }
          if (prop === "box-shadow") {
            return `{"password":${"[".repeat(1000)}"UNBALANCED_SWEEP","v":"${suffix}"}`;
          }
          return "";
        },
      });
      const raw = await (ALIGNED_SWEEP_SNIPPET as any)({
        fractions: [0, 1],
        settleMs: 0,
        maxElements: 10,
        maxTracks: 10,
      });
      const values: string[] = [];
      for (const track of raw.tracks) {
        for (const channel of track.channels) {
          for (const sample of channel.samples) values.push(sample.value);
        }
      }
      expect(values.length).toBeGreaterThan(0);
      const rawBlob = JSON.stringify(raw);
      expect(rawBlob).not.toMatch(
        /Z{20}|TAIL_SECRET|W{20}|W_TAIL|MIXED_SWEEP_|UNBALANCED_SWEEP/,
      );
      expect(values.every((v) => v.length <= 160)).toBe(true);
      expect(values.some((v) => v.includes('"token":[redacted]'))).toBe(true);
      expect(values.some((v) => v.includes('"password":[redacted]'))).toBe(true);
      expect(values.some((v) => v.includes("MIXED_SWEEP") || v.includes("UNBALANCED_SWEEP"))).toBe(
        false,
      );

      const sweep = sanitizeAlignedSweep({
        maxScrollPx: 100,
        fractions: [0, 1],
        scrollYs: [0, 100],
        tracks: [
          {
            selector: String.raw`\/user:SECRETPW@host.test/a?token=SECRET`,
            tag: "div",
            kind: "scrub",
            startPx: 0,
            endPx: 100,
            channels: [
              {
                property: "color",
                samples: [
                  { y: 0, value: '{"token":' + "[".repeat(10) + '"' + "Q".repeat(220) + 'SANITIZE_TAIL"' + "]".repeat(10) + "}" },
                  { y: 1, value: '{"password":' + "{".repeat(10) + '"' + "R".repeat(220) + 'NEST_OBJ_TAIL"' + "}".repeat(10) + "}" },
                  { y: 2, value: 'url("http:user:pass@host.test/b?token=SECRET")' },
                  {
                    y: 3,
                    value: String.raw`url("\/user:pass@host.test/m?token=SECRET")`,
                  },
                  {
                    y: 4,
                    value: `{"password":[{"a":"}]MIXED_SANITIZE_ONE","b":['[}MIXED_SANITIZE_TWO']}]}`,
                  },
                  {
                    y: 5,
                    value: `{"token":${"[".repeat(1500)}"UNBALANCED_SANITIZE"`,
                  },
                ],
              },
            ],
          },
        ],
        truncated: false,
        limitations: [],
      });
      expect(sweep.tracks).toHaveLength(1);
      expect(sweep.tracks[0]!.selector).not.toMatch(/SECRETPW|user:pass|token=SECRET/);
      expect(sweep.tracks[0]!.selector).toContain("host.test/a");
      const cleanedBlob = JSON.stringify(sweep);
      expect(cleanedBlob).not.toMatch(
        /SECRETPW|SANITIZE_TAIL|NEST_OBJ_TAIL|MIXED_SANITIZE_|UNBALANCED_SANITIZE|Q{20}|R{20}|token=SECRET|user:pass/,
      );
      for (const channel of sweep.tracks[0]!.channels) {
        for (const sample of channel.samples) expect(sample.value.length).toBeLessThanOrEqual(160);
      }
      const cleanedValues = sweep.tracks[0]!.channels[0]!.samples.map((sample) => sample.value);
      expect(cleanedValues[0]).toContain("[redacted]");
      expect(cleanedValues[1]).toContain("[redacted]");
      expect(cleanedValues[2]).toBe('url("http://host.test/b")');
      expect(cleanedValues[3]).toContain("host.test/m");
      expect(cleanedValues[3]).not.toContain("token=SECRET");
      expect(cleanedValues[4]).toBe('{"password":[redacted]}');
      expect(cleanedValues[5]).toContain("[redacted]");
      expect(cleanedValues[5]).not.toContain("UNBALANCED");
      const resanitized = sanitizeAlignedSweep(sweep);
      expect(JSON.stringify(resanitized)).toBe(JSON.stringify(sweep));
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.setTimeout === undefined) delete g.setTimeout;
      else g.setTimeout = saved.setTimeout;
      if (saved.clearTimeout === undefined) delete g.clearTimeout;
      else g.clearTimeout = saved.clearTimeout;
      if (saved.requestAnimationFrame === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = saved.requestAnimationFrame;
      if (saved.innerHeight === undefined) delete g.innerHeight;
      else g.innerHeight = saved.innerHeight;
      if (saved.scrollY === undefined) delete g.scrollY;
      else g.scrollY = saved.scrollY;
      if (saved.scrollTo === undefined) delete g.scrollTo;
      else g.scrollTo = saved.scrollTo;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("drops 65+ deep short-tag chains from aligned sweep candidates instead of partial selectors", async () => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      getComputedStyle: g.getComputedStyle,
      setTimeout: g.setTimeout,
      clearTimeout: g.clearTimeout,
      requestAnimationFrame: g.requestAnimationFrame,
      innerHeight: g.innerHeight,
      scrollY: g.scrollY,
      scrollTo: g.scrollTo,
      __name: g.__name,
    };
    const makeChain = (depth: number, leafTag: string) => {
      const root: any = {
        tagName: "DIV",
        parentElement: null,
        children: [],
      };
      let cursor = root;
      for (let i = 0; i < depth; i++) {
        const next: any = {
          tagName: "A",
          parentElement: cursor,
          children: [],
        };
        cursor.children.push(next);
        cursor = next;
      }
      const leaf: any = {
        tagName: leafTag,
        parentElement: cursor,
        children: [],
      };
      cursor.children.push(leaf);
      return leaf;
    };
    try {
      g.__name = typeof g.__name === "function" ? g.__name : (target: any) => target;
      const scrollEl = { scrollHeight: 1000, scrollTop: 0 };
      g.innerHeight = 500;
      g.scrollY = 0;
      g.scrollTo = (_x: number, y: number) => {
        g.scrollY = y;
        scrollEl.scrollTop = y;
      };
      g.setTimeout = (fn: () => void) => {
        fn();
        return 1;
      };
      g.clearTimeout = () => {};
      g.requestAnimationFrame = (cb: () => void) => {
        cb();
        return 1;
      };
      const shallow = makeChain(1, "DIV");
      const deep = makeChain(65, "DIV");
      g.document = {
        scrollingElement: scrollEl,
        documentElement: scrollEl,
        body: scrollEl,
        querySelectorAll: () => [shallow, deep],
      };
      g.getComputedStyle = () => ({
        getPropertyValue: (prop: string) => (prop === "opacity" ? (g.scrollY > 0 ? "0.5" : "1") : ""),
      });
      const raw = await (ALIGNED_SWEEP_SNIPPET as any)({
        fractions: [0, 1],
        settleMs: 0,
        maxElements: 10,
        maxTracks: 10,
      });
      expect(raw.tracks.length).toBeGreaterThan(0);
      const blob = JSON.stringify(raw);
      expect(blob).not.toMatch(/(?:>?a){12,}>?/i);
      for (const track of raw.tracks) {
        expect(track.selector.split(">").length).toBeLessThanOrEqual(64);
      }
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.getComputedStyle === undefined) delete g.getComputedStyle;
      else g.getComputedStyle = saved.getComputedStyle;
      if (saved.setTimeout === undefined) delete g.setTimeout;
      else g.setTimeout = saved.setTimeout;
      if (saved.clearTimeout === undefined) delete g.clearTimeout;
      else g.clearTimeout = saved.clearTimeout;
      if (saved.requestAnimationFrame === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = saved.requestAnimationFrame;
      if (saved.innerHeight === undefined) delete g.innerHeight;
      else g.innerHeight = saved.innerHeight;
      if (saved.scrollY === undefined) delete g.scrollY;
      else g.scrollY = saved.scrollY;
      if (saved.scrollTo === undefined) delete g.scrollTo;
      else g.scrollTo = saved.scrollTo;
      if (saved.__name === undefined) delete g.__name;
      else g.__name = saved.__name;
    }
  });

  it("omits deep checkbox/checkpoint selectors and interactive discovery candidates over 64 levels", async () => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      setTimeout: g.setTimeout,
      clearTimeout: g.clearTimeout,
      requestAnimationFrame: g.requestAnimationFrame,
      innerHeight: g.innerHeight,
      scrollY: g.scrollY,
      scrollTo: g.scrollTo,
    };
    const makeChain = (depth: number, leafTag: string) => {
      const root: any = { tagName: "DIV", parentElement: null, children: [] };
      let cursor = root;
      for (let i = 0; i < depth; i++) {
        const next: any = { tagName: "A", parentElement: cursor, children: [] };
        cursor.children.push(next);
        cursor = next;
      }
      const leaf: any = {
        tagName: leafTag,
        parentElement: cursor,
        children: [],
        getBoundingClientRect: () => ({ left: 1, top: 2, width: 10, height: 10 }),
        getAttribute: () => "",
        hasAttribute: () => false,
      };
      cursor.children.push(leaf);
      return leaf;
    };
    try {
      const shallow = makeChain(1, "BUTTON");
      const deep = makeChain(65, "BUTTON");
      g.setTimeout = (fn: () => void) => {
        fn();
        return 1;
      };
      g.clearTimeout = () => {};
      g.requestAnimationFrame = (cb: () => void) => {
        cb();
        return 1;
      };
      g.innerHeight = 500;
      g.scrollY = 0;
      g.scrollTo = (_x: number, y: number) => {
        g.scrollY = y;
      };
      const scrollEl = { scrollHeight: 1000, scrollTop: 0 };
      g.document = {
        scrollingElement: scrollEl,
        documentElement: scrollEl,
        body: scrollEl,
        querySelectorAll: (selector?: string) =>
          selector === "*" ? [shallow, deep] : [shallow, deep],
      };
      const checkpoint = await (CHECKPOINT_SNIPPET as any)({ fraction: 1 });
      expect(checkpoint.rects).toHaveLength(1);
      expect(checkpoint.rects[0].selector.split(">").length).toBeLessThanOrEqual(64);
      expect(JSON.stringify(checkpoint)).not.toMatch(/(?:>?a){12,}>?/i);

      const discovered = (INTERACTIVE_DISCOVERY_SNIPPET as any)({ maxCandidates: 6 });
      expect(discovered.candidates).toHaveLength(1);
      expect(discovered.candidates[0].selector.split(">").length).toBeLessThanOrEqual(64);
      expect(JSON.stringify(discovered)).not.toMatch(/(?:>?a){12,}>?/i);
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
      if (saved.setTimeout === undefined) delete g.setTimeout;
      else g.setTimeout = saved.setTimeout;
      if (saved.clearTimeout === undefined) delete g.clearTimeout;
      else g.clearTimeout = saved.clearTimeout;
      if (saved.requestAnimationFrame === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = saved.requestAnimationFrame;
      if (saved.innerHeight === undefined) delete g.innerHeight;
      else g.innerHeight = saved.innerHeight;
      if (saved.scrollY === undefined) delete g.scrollY;
      else g.scrollY = saved.scrollY;
      if (saved.scrollTo === undefined) delete g.scrollTo;
      else g.scrollTo = saved.scrollTo;
    }
  });
});

describe("verifyMotionFidelity validation and failure handling", () => {
  it("validates URLs and honors an aborted signal without loading Playwright", async () => {
    let loads = 0;
    const bad = await verifyMotionFidelity({
      referenceUrl: "",
      buildUrl: "https://b.test",
      loader: async () => {
        loads++;
        return {};
      },
    });
    expect(bad.status).toBe("inconclusive");
    expect(bad.error).toContain("referenceUrl");
    expect(bad.limitations.length).toBeGreaterThan(0);
    expect(typeof bad.aligned.viewport).toBe("string");
    expect(bad.metrics.placement.missing).toBe(0);

    const ac = new AbortController();
    ac.abort();
    const cancelled = await verifyMotionFidelity({
      referenceUrl: "https://r.test",
      buildUrl: "https://b.test",
      signal: ac.signal,
      loader: async () => {
        loads++;
        return {};
      },
    });
    expect(loads).toBe(0);
    expect(cancelled.status).toBe("inconclusive");
    expect(cancelled.error).toMatch(/cancel/i);
  });

  it("redacts failures and returns inconclusive when the deadline expires", async () => {
    const failed = await verifyMotionFidelity({
      referenceUrl: "https://r.test",
      buildUrl: "https://b.test",
      loader: async () => ({
        chromium: {
          launch: async () => {
            throw new Error(
              "launch failed https://user:s3cr3t@host.test/path?token=abc123#frag",
            );
          },
        },
      }),
    });
    expect(failed.status).toBe("inconclusive");
    expect(failed.error).toContain("https://host.test/path");
    expect(failed.limitations.length).toBeGreaterThan(0);
    const blob = JSON.stringify(failed);
    for (const secret of ["s3cr3t", "abc123", "frag", "user:"]) {
      expect(blob).not.toContain(secret);
    }

    const longToken = "M".repeat(140) + "MOTION_FID_TAIL";
    const longFailed = await verifyMotionFidelity({
      referenceUrl: "https://r.test",
      buildUrl: "https://b.test",
      loader: async () => ({
        chromium: {
          launch: async () => {
            throw new Error(
              "x".repeat(430) +
                ` Authorization: Bearer ${longToken}` +
                ` private_key=${"P".repeat(100)}PRIVATE_FID_TAIL` +
                ` {"token":"${"J".repeat(90)}JSON_FID_TAIL"} Basic YQ==`,
            );
          },
        },
      }),
    });
    expect(longFailed.status).toBe("inconclusive");
    expect(longFailed.error!.length).toBeLessThanOrEqual(500);
    for (const secret of [
      "MOTION_FID_TAIL",
      "MMMMMMMMMMMMMM",
      "PRIVATE_FID_TAIL",
      "JSON_FID_TAIL",
      "YQ==",
    ]) {
      expect(JSON.stringify(longFailed), secret).not.toContain(secret);
    }

    const timed = await verifyMotionFidelity({
      referenceUrl: "https://r.test",
      buildUrl: "https://b.test",
      timeoutMs: 25,
      loader: async () => ({ chromium: { launch: () => new Promise(() => {}) } }),
    });
    expect(timed.status).toBe("inconclusive");
    expect(timed.error).toMatch(/deadline|exceeded/i);
  });
});

describe("compareMotionEvidence visual tracks, text animations, scenes and CDP", () => {
  const signature16 = (a: number, b: number, c: number): number[] =>
    Array.from({ length: 16 }, (_, i) => (i === 0 ? a : i === 1 ? b : i === 2 ? c : 0));
  const visualTrack = (over: Record<string, unknown> = {}) => ({
    id: "vt1",
    selector: "#fx",
    renderer: "canvas-2d",
    opaque: true,
    roi: { x: 10, y: 20, width: 120, height: 80 },
    frames: [
      { atMs: 0, shotHash: "h0", meanDelta: 0, signature: signature16(0.1, 0.2, 0.3) },
      { atMs: 500, shotHash: "h1", meanDelta: 0.2, signature: signature16(0.3, 0.4, 0.5) },
    ],
    provenance: "visual-inference",
    confidence: 0.8,
    gaps: [],
    ...over,
  });
  const textAnimation = (over: Record<string, unknown> = {}) => ({
    id: "t1",
    selector: "#counter",
    kind: "counter",
    samples: [
      { offset: 0, text: "0" },
      { offset: 0.5, text: "50" },
      { offset: 1, text: "100" },
    ],
    finalText: "100",
    provenance: "observed-time-series",
    confidence: 0.7,
    gaps: [],
    ...over,
  });
  const scene = (over: Record<string, unknown> = {}) => ({
    id: "scene-load",
    label: "load",
    startPx: 0,
    endPx: 0,
    startMs: 0,
    endMs: 500,
    triggerIds: [],
    trackIds: [],
    ...over,
  });

  it("compares visual track selector/renderer and frame signatures or hashes", () => {
    const ref = emptyGraph();
    ref.visualTracks = [visualTrack() as any];
    const same = compareMotionEvidenceDetailed(ref, structuredClone(ref));
    expect(same.metrics.visualTracks).toMatchObject({
      matched: 1,
      missing: 0,
      extra: 0,
      rendererMatches: 1,
      maxFrameDelta: 0,
    });
    expect(same.metrics.visualTracks!.frameSimilarity).toBeCloseTo(1, 5);
    expect(same.deltas.some((d) => d.kind === "visual-track")).toBe(false);

    const changed = structuredClone(ref);
    const changedTrack = visualTrack({
      renderer: "webgl",
      frames: [
        { atMs: 0, shotHash: "x0", meanDelta: 0, signature: signature16(0.9, 0.2, 0.3) },
        { atMs: 500, shotHash: "x1", meanDelta: 0.45, signature: signature16(0.9, 0.4, 0.5) },
      ],
    }) as any;
    changed.visualTracks = [changedTrack];
    const diff = compareMotionEvidenceDetailed(ref, changed);
    expect(diff.metrics.visualTracks!.rendererMatches).toBe(0);
    expect(diff.metrics.visualTracks!.frameSimilarity!).toBeLessThan(1);
    expect(diff.metrics.visualTracks!.maxFrameDelta).toBeGreaterThan(0.2);
    expect(diff.deltas.filter((d) => d.kind === "visual-track").length).toBeGreaterThanOrEqual(3);

    const missing = structuredClone(ref);
    missing.visualTracks = [];
    const missingDiff = compareMotionEvidence(ref, missing);
    expect(missingDiff.metrics.visualTracks).toMatchObject({ matched: 0, missing: 1, extra: 0 });
    expect(missingDiff.deltas.some((d) => d.kind === "visual-track" && /missing/i.test(d.detail))).toBe(true);

    const hashOnly = structuredClone(ref);
    hashOnly.visualTracks = [visualTrack({
      frames: [
        { atMs: 0, shotHash: "aa", meanDelta: 0 },
        { atMs: 500, shotHash: "bb", meanDelta: 0.2 },
      ],
    }) as any];
    const hashChanged = structuredClone(hashOnly);
    hashChanged.visualTracks[0]!.frames = [
      { atMs: 0, shotHash: "zz", meanDelta: 0 },
      { atMs: 500, shotHash: "bb", meanDelta: 0.2 },
    ];
    const hashDiff = compareMotionEvidence(hashOnly, hashChanged);
    expect(hashDiff.metrics.visualTracks!.frameSimilarity).toBeCloseTo(0.5, 5);
    expect(hashDiff.deltas.some((d) => /shot hash/i.test(d.detail))).toBe(true);

    const noFrames = structuredClone(ref);
    noFrames.visualTracks = [visualTrack({ frames: [] }) as any];
    const noFramesDiff = compareMotionEvidenceDetailed(noFrames, structuredClone(noFrames));
    expect(noFramesDiff.metrics.visualTracks!.frameSimilarity).toBeNull();
    expect(noFramesDiff.metrics.visualTracks!.maxFrameDelta).toBeNull();
    expect(noFramesDiff.limitations.some((line) => /no captured frames/i.test(line))).toBe(true);
  });

  it("drops short visual signatures and caps long ones for direct callers", () => {
    const graphWithSignature = (signature: number[], shotHash = "same") => {
      const graph = emptyGraph();
      graph.visualTracks = [visualTrack({
        frames: [{ atMs: 0, shotHash, meanDelta: 0, signature }],
      }) as any];
      return graph;
    };
    const similarityFor = (refSignature: number[], buildSignature: number[]) =>
      compareMotionEvidenceDetailed(
        graphWithSignature(refSignature),
        graphWithSignature(buildSignature),
      ).metrics.visualTracks!.frameSimilarity!;
    for (const length of [1, 15]) {
      const refSignature = Array.from({ length }, () => 0.1);
      const buildSignature = Array.from({ length }, () => 0.9);
      expect(similarityFor(refSignature, buildSignature)).toBeCloseTo(1, 5);
    }
    for (const length of [16, 64]) {
      const refSignature = Array.from({ length }, () => 0.1);
      const buildSignature = Array.from({ length }, () => 0.9);
      expect(similarityFor(refSignature, buildSignature)).toBeLessThan(1);
    }
    const ref65 = Array.from({ length: 65 }, () => 0.1);
    const build65 = [...Array.from({ length: 64 }, () => 0.1), 0.9];
    expect(similarityFor(ref65, build65)).toBeCloseTo(1, 5);
  });

  it("compares text animations by selector, kind, final text and sample sequence", () => {
    const ref = emptyGraph();
    ref.textAnimations = [textAnimation() as any];
    const same = compareMotionEvidenceDetailed(ref, structuredClone(ref));
    expect(same.metrics.textAnimations).toMatchObject({
      matched: 1,
      missing: 0,
      extra: 0,
      kindMatches: 1,
      finalMatches: 1,
    });
    expect(same.metrics.textAnimations!.sequenceSimilarity).toBeCloseTo(1, 5);
    expect(same.deltas.some((d) => d.kind === "text-animation")).toBe(false);

    const changed = structuredClone(ref);
    changed.textAnimations = [textAnimation({
      kind: "scramble",
      finalText: "999",
      samples: [
        { offset: 0, text: "0" },
        { offset: 0.5, text: "25" },
        { offset: 1, text: "999" },
      ],
    }) as any];
    const diff = compareMotionEvidence(ref, changed);
    expect(diff.metrics.textAnimations).toMatchObject({ kindMatches: 0, finalMatches: 0 });
    expect(diff.metrics.textAnimations!.sequenceSimilarity!).toBeLessThan(1);
    expect(diff.deltas.some((d) => /kind differs/i.test(d.detail))).toBe(true);
    expect(diff.deltas.some((d) => /final text differs/i.test(d.detail))).toBe(true);
    expect(diff.deltas.some((d) => /sample sequence differs/i.test(d.detail))).toBe(true);

    const extra = structuredClone(ref);
    extra.textAnimations.push(textAnimation({ id: "t2", selector: "#scramble" }) as any);
    const extraDiff = compareMotionEvidence(ref, extra);
    expect(extraDiff.metrics.textAnimations).toMatchObject({ matched: 1, missing: 0, extra: 1 });
    expect(extraDiff.deltas.some((d) => d.kind === "text-animation" && /extra/i.test(d.detail))).toBe(true);

    const noSamples = structuredClone(ref);
    noSamples.textAnimations = [textAnimation({ samples: [] }) as any];
    const noSamplesDiff = compareMotionEvidenceDetailed(noSamples, structuredClone(noSamples));
    expect(noSamplesDiff.metrics.textAnimations!.sequenceSimilarity).toBeNull();
    expect(noSamplesDiff.limitations.some((line) => /no sampled text/i.test(line))).toBe(true);
  });

  it("compares scene counts, labels and timings", () => {
    const ref = emptyGraph();
    ref.scenes = [
      scene() as any,
      scene({ id: "scene-scroll", label: "scroll", startPx: 0, endPx: 900, startMs: null, endMs: null }) as any,
    ];
    const same = compareMotionEvidenceDetailed(ref, structuredClone(ref));
    expect(same.metrics.scenes).toMatchObject({
      matched: 2,
      missing: 0,
      extra: 0,
      labelMatches: 2,
      timingDeltaMs: 0,
      timingDeltaPx: 0,
    });
    expect(same.deltas.some((d) => d.kind === "scene")).toBe(false);

    const changed = structuredClone(ref);
    changed.scenes[0]!.label = "route-transition";
    changed.scenes[0]!.endMs = 900;
    changed.scenes[1]!.endPx = 1200;
    const diff = compareMotionEvidence(ref, changed);
    expect(diff.deltas.some((d) => d.kind === "scene" && /label differs/i.test(d.detail))).toBe(true);
    expect(diff.deltas.some((d) => d.kind === "scene" && /endMs differs/i.test(d.detail))).toBe(true);
    expect(diff.deltas.some((d) => d.kind === "scene" && /endPx differs/i.test(d.detail))).toBe(true);
    expect(diff.metrics.scenes!.timingDeltaMs).toBeGreaterThan(0);
    expect(diff.metrics.scenes!.timingDeltaPx).toBeGreaterThan(0);

    const missing = structuredClone(ref);
    missing.scenes = [ref.scenes[0] as any];
    const missingDiff = compareMotionEvidence(ref, missing);
    expect(missingDiff.metrics.scenes).toMatchObject({ matched: 1, missing: 1, extra: 0 });
    expect(missingDiff.deltas.some((d) => d.kind === "scene" && /missing/i.test(d.detail))).toBe(true);

    const noTiming = emptyGraph();
    noTiming.scenes = [scene({ startMs: null, endMs: null, startPx: null, endPx: null }) as any];
    const noTimingDiff = compareMotionEvidenceDetailed(noTiming, structuredClone(noTiming));
    expect(noTimingDiff.metrics.scenes!.timingDeltaMs).toBeNull();
    expect(noTimingDiff.limitations.some((line) => /timing metadata unavailable on both sides/i.test(line))).toBe(true);
    expect(noTimingDiff.limitations.some((line) => /reference side|build side/i.test(line))).toBe(false);

    const timedRef = emptyGraph();
    timedRef.scenes = [scene() as any];
    const untimedBuild = emptyGraph();
    untimedBuild.scenes = [scene({ startMs: null, endMs: null, startPx: null, endPx: null }) as any];
    const buildMissing = compareMotionEvidenceDetailed(timedRef, untimedBuild);
    expect(buildMissing.metrics.scenes!.timingDeltaMs).toBeNull();
    expect(buildMissing.limitations.some((line) => /unavailable on the build side/i.test(line))).toBe(true);
    expect(buildMissing.limitations.some((line) => /both sides/i.test(line))).toBe(false);
    expect(buildMissing.limitations.some((line) => /skipped for 4 field/i.test(line))).toBe(true);

    const refMissing = compareMotionEvidenceDetailed(untimedBuild, timedRef);
    expect(refMissing.limitations.some((line) => /unavailable on the reference side/i.test(line))).toBe(true);
    expect(refMissing.limitations.some((line) => /both sides/i.test(line))).toBe(false);

    const timeOnlyRef = emptyGraph();
    timeOnlyRef.scenes = [scene({ startPx: null, endPx: null }) as any];
    const partialBuild = emptyGraph();
    partialBuild.scenes = [scene({ startMs: 0, endMs: null, startPx: null, endPx: null }) as any];
    const partialDiff = compareMotionEvidenceDetailed(timeOnlyRef, partialBuild);
    expect(partialDiff.limitations.some((line) => /unavailable on the build side/i.test(line))).toBe(true);
    expect(partialDiff.limitations.some((line) => /unavailable on both sides/i.test(line))).toBe(true);
    expect(partialDiff.limitations.some((line) => /skipped for 3 field/i.test(line))).toBe(true);
  });

  it("redacts direct-API selector credentials in limitations and finalText before clipping", () => {
    const visualRef = emptyGraph();
    visualRef.visualTracks = [
      visualTrack({
        selector: "https://user:SECRETPW@host.test/track?token=SECRET_TOKEN",
        frames: [],
      }) as any,
    ];
    const noFrames = compareMotionEvidenceDetailed(visualRef, structuredClone(visualRef));
    expect(noFrames.limitations.some((line) => /no captured frames/i.test(line))).toBe(true);
    expect(JSON.stringify(noFrames)).not.toMatch(/SECRETPW|SECRET_TOKEN|user:/);
    expect(noFrames.limitations.join(" ")).toContain("https://host.test/track");

    const withFrames = structuredClone(visualRef);
    withFrames.visualTracks[0]!.frames = [
      { atMs: 0, shotHash: "h0", meanDelta: 0 },
    ] as any;
    const oneSide = compareMotionEvidenceDetailed(visualRef, withFrames);
    expect(oneSide.limitations.some((line) => /frames unavailable on the reference/i.test(line))).toBe(
      true,
    );
    expect(JSON.stringify(oneSide)).not.toMatch(/SECRETPW|SECRET_TOKEN|user:/);

    const unsignedRef = emptyGraph();
    unsignedRef.visualTracks = [
      visualTrack({
        selector: "https://user:SECRETPW@host.test/t2?token=TOK2",
        frames: [{ atMs: 0, shotHash: "", meanDelta: 0 }],
      }) as any,
    ];
    const unsigned = compareMotionEvidenceDetailed(unsignedRef, structuredClone(unsignedRef));
    expect(unsigned.limitations.some((line) => /lack signatures/i.test(line))).toBe(true);
    expect(JSON.stringify(unsigned)).not.toMatch(/SECRETPW|TOK2|user:/);

    const longFinal = '{"token":"' + "J".repeat(200) + 'FINAL_TAIL"}';
    const textRef = emptyGraph();
    textRef.textAnimations = [
      textAnimation({
        selector: "https://user:SECRETPW@host.test/txt?token=TXT",
        finalText: longFinal,
        samples: [],
      }) as any,
    ];
    const textBuild = emptyGraph();
    textBuild.textAnimations = [
      textAnimation({
        selector: "https://user:SECRETPW@host.test/txt?token=TXT",
        finalText: "different",
        samples: [],
      }) as any,
    ];
    const textDiff = compareMotionEvidenceDetailed(textRef, textBuild);
    expect(textDiff.limitations.some((line) => /no sampled text/i.test(line))).toBe(true);
    const blob = JSON.stringify(textDiff);
    expect(blob).not.toMatch(/J{20}|FINAL_TAIL|SECRETPW|user:|\?token=/);
    const finalDelta = textDiff.deltas.find(
      (delta) => delta.kind === "text-animation" && /final text/i.test(delta.detail),
    );
    expect(finalDelta).toBeTruthy();
    expect(String(finalDelta!.reference)).toContain("[redacted]");

    const mixedRef = emptyGraph();
    mixedRef.visualTracks = [
      visualTrack({
        selector: String.raw`\/user:SECRETPW@host.test/mix?token=MIX_SECRET`,
        frames: [],
      }) as any,
    ];
    const mixedDiff = compareMotionEvidenceDetailed(mixedRef, structuredClone(mixedRef));
    expect(JSON.stringify(mixedDiff)).not.toMatch(/SECRETPW|MIX_SECRET|user:/);
    expect(mixedDiff.limitations.join(" ")).toContain("host.test/mix");

    const slashlessRef = emptyGraph();
    slashlessRef.visualTracks = [
      visualTrack({
        selector: "http:user:SECRETPW@host.test/slashless?token=SL_SECRET",
        frames: [],
      }) as any,
    ];
    const slashlessDiff = compareMotionEvidenceDetailed(
      slashlessRef,
      structuredClone(slashlessRef),
    );
    expect(JSON.stringify(slashlessDiff)).not.toMatch(/SECRETPW|SL_SECRET|user:/);
    expect(slashlessDiff.limitations.join(" ")).toContain("host.test/slashless");

    const nestedFinal = '{"token":["' + "N".repeat(200) + 'NESTED_FINAL_TAIL"]}';
    const nestedTextRef = emptyGraph();
    nestedTextRef.textAnimations = [
      textAnimation({
        selector: String.raw`\/user:SECRETPW@host.test/txt?token=TXT`,
        finalText: nestedFinal,
        samples: [],
      }) as any,
    ];
    const nestedTextBuild = emptyGraph();
    nestedTextBuild.textAnimations = [
      textAnimation({
        selector: String.raw`\/user:SECRETPW@host.test/txt?token=TXT`,
        finalText: "different",
        samples: [],
      }) as any,
    ];
    const nestedTextDiff = compareMotionEvidenceDetailed(nestedTextRef, nestedTextBuild);
    const nestedBlob = JSON.stringify(nestedTextDiff);
    expect(nestedBlob).not.toMatch(/NESTED_FINAL_TAIL|N{20}|SECRETPW|user:|\?token=/);
    expect(nestedBlob).toContain("[redacted]");
  });

  it("compares CDP-only animation evidence from graph build through comparison", () => {
    const cdp = buildMotionEvidenceGraph({
      cdp: [{
        id: "cdp-1",
        kind: "started",
        type: "WebAnimation",
        name: null,
        playState: "running",
        currentTimeMs: 0,
        durationMs: 640,
        easing: "linear",
        targetSelector: "html>body>div:nth-of-type(1)",
      }],
    }).graph;
    expect(cdp.tracks).toHaveLength(1);
    expect(cdp.tracks[0]!.provenance).toBe("cdp");
    expect(cdp.tracks[0]!.timing.durationMs).toBe(640);
    const same = compareMotionEvidence(cdp, structuredClone(cdp));
    expect(same.metrics.placement).toMatchObject({ missing: 0, extra: 0 });
    expect(same.deltas.some((d) => d.kind === "missing-track")).toBe(false);
    const missing = compareMotionEvidence(cdp, emptyGraph());
    expect(missing.metrics.placement.missing).toBe(1);
    expect(missing.deltas.some((d) => d.kind === "missing-track")).toBe(true);
  });
});
