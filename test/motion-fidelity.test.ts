import { describe, expect, it } from "vitest";
import {
  compareFilmstripFrames,
  compareMotionEvidence,
  verifyMotionFidelity,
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
