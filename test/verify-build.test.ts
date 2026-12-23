import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  motionFingerprint,
  motionDiffScore,
  compareBands,
  verdictFrom,
  verifyBuild,
  diffComponentTrees,
  compactScrollCensus,
  compactHoverCensus,
  fidelityEvidenceLine,
  motionFidelityEvidenceLine,
} from "../src/verify-build.js";
import type { BandRow, MotionCensusInput, DomDiffResult } from "../src/verify-build.js";
import type { FidelityResult } from "../src/fidelity.js";
import type { MotionFidelityResult } from "../src/motion-fidelity.js";
import type { PageStructure } from "../src/structure.js";
import type { CensusAcquisition, ScrollCensus } from "../src/census.js";
import type { HoverCensus } from "../src/hover-census.js";
import type { ComponentPack, ComponentNode } from "../src/component.js";
import { createSceneNetworkGuard, fetchSceneHtml } from "../src/scene-capture.js";
import { verifyScene3d } from "../src/scene-verify.js";

const base = (p: Partial<MotionCensusInput>): MotionCensusInput => ({
  counts: {
    "gsap-scrolltrigger": 3,
    "css-scroll-timeline": 0,
    "css-view-timeline": 0,
    "data-attr": 0,
    "css-keyframe": 2,
    smil: 0,
  },
  anims: [
    { easing: "power2.out", scrub: true, pin: false },
    { easing: "power2.out", scrub: true, pin: false },
    { easing: "power1.in", scrub: false, pin: true },
  ],
  nativeScrollTimelines: 1,
  ...p,
});

describe("motionFingerprint", () => {
  it("is order-independent (key order + easing token order)", () => {
    const a = motionFingerprint({
      counts: {
        "gsap-scrolltrigger": 3,
        "css-scroll-timeline": 0,
        "css-view-timeline": 1,
        "data-attr": 0,
        "css-keyframe": 2,
        smil: 0,
      },
      anims: [{ easing: "power2.out", scrub: false, pin: false }],
      nativeScrollTimelines: 1,
      easingTokens: ["power2.out", "linear"],
    });
    const b = motionFingerprint({
      counts: {
        smil: 0,
        "css-keyframe": 2,
        "data-attr": 0,
        "css-view-timeline": 1,
        "css-scroll-timeline": 0,
        "gsap-scrolltrigger": 3,
      },
      anims: [{ easing: "power2.out", scrub: false, pin: false }],
      nativeScrollTimelines: 1,
      easingTokens: ["linear", "power2.out"],
    });
    expect(a).toBe(b);
    expect(a.split("|").length).toBeGreaterThan(2);
  });

  it("reflects scrub/pin counts and an easing token", () => {
    const fp = motionFingerprint(base({}));
    // Exact format pin: positional trigger tokens in TRIGGER_KEYS order, then
    // nat/sc/pin, then the sorted easing list (duplicates preserved).
    expect(fp).toBe("k1|tr:g3,c0,v0,d0,k2,s0|nat:1|sc:2|pin:1|e:power1.in,power2.out,power2.out");
    expect(fp).toContain("sc:2");
    expect(fp).toContain("pin:1");
    expect(fp).toContain("power1.in");
  });
});

describe("motionDiffScore", () => {
  it("identical fingerprints → 100", () => {
    const fp = motionFingerprint(base({}));
    expect(motionDiffScore(fp, fp)).toBe(100);
  });

  it("disjoint motion (triggers, easings linear vs power2.out, native 0 vs 4) → < 50", () => {
    const ref = motionFingerprint({
      counts: {
        "gsap-scrolltrigger": 2,
        "css-scroll-timeline": 0,
        "css-view-timeline": 0,
        "data-attr": 0,
        "css-keyframe": 0,
        smil: 0,
      },
      anims: [{ easing: "linear", scrub: false, pin: false }],
      nativeScrollTimelines: 0,
    });
    const build = motionFingerprint({
      counts: {
        "gsap-scrolltrigger": 0,
        "css-scroll-timeline": 0,
        "css-view-timeline": 0,
        "data-attr": 0,
        "css-keyframe": 3,
        smil: 0,
      },
      anims: [{ easing: "power2.out", scrub: false, pin: false }],
      nativeScrollTimelines: 4,
    });
    expect(motionDiffScore(ref, build)).toBeLessThan(50);
  });
});

describe("compareBands", () => {
  const ref: BandRow[] = [
    { label: "hero", bg: "#111111", tag: "h1" },
    { label: "Feature grid", bg: "#222222", tag: "section" },
    { label: "footer", bg: "#333333", tag: "footer" },
  ];
  const build: BandRow[] = [
    { label: "  HERO  ", bg: "#111111", tag: "h1" },
    { label: "feature-grid", bg: "#222222", tag: "section" },
  ];

  it("matches 3 ref vs 2 build, flags refOnly, scores > 50", () => {
    const r = compareBands(ref, build);
    expect(r.matched).toHaveLength(2);
    expect(r.refOnly).toEqual(["footer"]);
    expect(r.buildOnly).toEqual([]);
    expect(r.score).toBeGreaterThan(50);
    // Golden: score and label arrays are unchanged by diagnostics.
    expect({ score: r.score, matched: r.matched, refOnly: r.refOnly, buildOnly: r.buildOnly }).toEqual({
      score: 80,
      matched: ["hero", "Feature grid"],
      refOnly: ["footer"],
      buildOnly: [],
    });
    expect(r.diagnostics).toEqual([
      {
        referenceIndex: 0,
        buildIndex: 0,
        status: "matched",
        matchReason: "label",
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: false,
      },
      {
        referenceIndex: 1,
        buildIndex: 1,
        status: "matched",
        matchReason: "background",
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: false,
      },
      {
        referenceIndex: 2,
        buildIndex: null,
        status: "reference-only",
        matchReason: null,
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: null,
      },
    ]);
  });

  it("emits matched diagnostics with the consumed build index and match reason", () => {
    const r = compareBands(
      [
        { label: "body", bg: null, tag: "section", height: 900 },
        { label: "body", bg: "#abcdef", tag: "section", height: 1600 },
      ],
      [
        { label: "section", bg: "#abcdef", tag: "section", height: 1600 },
        { label: "section", bg: null, tag: "section", height: 900 },
      ]
    );
    // Same greedy result as before: heights pair row 0 with build 1, bg+tag
    // pairs row 1 with build 0.
    expect(r.matched).toEqual(["body", "body"]);
    expect(r.score).toBe(100);
    expect(r.diagnostics).toEqual([
      {
        referenceIndex: 0,
        buildIndex: 1,
        status: "matched",
        matchReason: "height",
        orderChanged: false,
        heightDeltaRatio: 0,
        backgroundChanged: null,
      },
      {
        referenceIndex: 1,
        buildIndex: 0,
        status: "matched",
        matchReason: "background",
        orderChanged: true,
        heightDeltaRatio: 0,
        backgroundChanged: false,
      },
    ]);
  });

  it("flags relative order changes for matched bands", () => {
    const r = compareBands(
      [
        { label: "hero", bg: null, tag: "section" },
        { label: "pricing", bg: null, tag: "div" },
      ],
      [
        { label: "pricing", bg: null, tag: "div" },
        { label: "hero", bg: null, tag: "section" },
      ]
    );
    expect(r.score).toBe(100);
    expect(r.matched).toEqual(["hero", "pricing"]);
    expect(r.diagnostics.map((d) => [d.buildIndex, d.orderChanged, d.matchReason])).toEqual([
      [1, false, "label"],
      [0, true, "label"],
    ]);
  });

  it("reports height/background deltas even when the label matched", () => {
    const r = compareBands(
      [{ label: "hero", bg: "#ABCDEF", tag: "section", height: 1000 }],
      [{ label: "hero", bg: "#abcdef", tag: "section", height: 800 }]
    );
    expect(r.matched).toEqual(["hero"]);
    expect(r.diagnostics[0]).toMatchObject({
      referenceIndex: 0,
      buildIndex: 0,
      status: "matched",
      matchReason: "label",
      orderChanged: false,
      heightDeltaRatio: 0.2,
      backgroundChanged: false,
    });
    const changed = compareBands(
      [{ label: "hero", bg: "#111111", tag: "section", height: 1000 }],
      [{ label: "hero", bg: "#222222", tag: "section", height: 1000 }]
    );
    expect(changed.diagnostics[0]?.backgroundChanged).toBe(true);
    expect(changed.diagnostics[0]?.heightDeltaRatio).toBe(0);
  });

  it("emits reference-only rows before build-only rows, with null sides", () => {
    const r = compareBands(
      [
        { label: "hero", bg: null, tag: "header" },
        { label: "footer", bg: null, tag: "footer" },
      ],
      [
        { label: "hero", bg: null, tag: "header" },
        { label: "pricing", bg: null, tag: "section" },
      ]
    );
    expect(r.score).toBe(50);
    expect(r.matched).toEqual(["hero"]);
    expect(r.refOnly).toEqual(["footer"]);
    expect(r.buildOnly).toEqual(["pricing"]);
    expect(r.diagnostics).toEqual([
      {
        referenceIndex: 0,
        buildIndex: 0,
        status: "matched",
        matchReason: "label",
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: null,
      },
      {
        referenceIndex: 1,
        buildIndex: null,
        status: "reference-only",
        matchReason: null,
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: null,
      },
      {
        referenceIndex: null,
        buildIndex: 1,
        status: "build-only",
        matchReason: null,
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: null,
      },
    ]);
  });

  it("leaves unmeasured heights and absent backgrounds null", () => {
    const missing = compareBands(
      [{ label: "hero", bg: null, tag: "section", height: 0 }],
      [{ label: "hero", bg: null, tag: "section" }]
    );
    expect(missing.diagnostics[0]?.heightDeltaRatio).toBeNull();
    expect(missing.diagnostics[0]?.backgroundChanged).toBeNull();
  });

  it("falls back to bg+tag match when labels differ", () => {
    const r = compareBands(
      [{ label: "pricing card", bg: "#fafafa", tag: "div" }],
      [{ label: "totally different", bg: "#fafafa", tag: "div" }]
    );
    expect(r.matched).toHaveLength(1);
    expect(r.refOnly).toEqual([]);
    expect(r.buildOnly).toEqual([]);
  });

  it("matches duplicate/generic labels by tag+height despite reversed order", () => {
    // Both ref rows are labelled "body" (generic + duplicate), so the label
    // carries no identity. The build rows are reversed and only heights pair
    // them; a bg+tag row proves the closest height was consumed, not the first.
    const r = compareBands(
      [
        { label: "body", bg: null, tag: "section", height: 900 },
        { label: "body", bg: "#abcdef", tag: "section", height: 1600 },
      ],
      [
        { label: "section", bg: "#abcdef", tag: "section", height: 1600 },
        { label: "section", bg: null, tag: "section", height: 900 },
      ]
    );
    expect(r.matched).toHaveLength(2);
    expect(r.refOnly).toEqual([]);
    expect(r.buildOnly).toEqual([]);
  });

  it("does not use the height fallback for non-duplicate, non-generic labels", () => {
    const r = compareBands(
      [{ label: "hero", bg: null, tag: "section", height: 900 }],
      [{ label: "intro", bg: null, tag: "section", height: 900 }]
    );
    expect(r.matched).toEqual([]);
    expect(r.refOnly).toEqual(["hero"]);
    expect(r.buildOnly).toEqual(["intro"]);
  });

  it("does not match anonymous labels when both explicit backgrounds differ", () => {
    const r = compareBands(
      [{ label: "", bg: "#111111", tag: "div", height: 900 }],
      [{ label: "", bg: "#222222", tag: "div", height: 900 }]
    );
    expect(r.matched).toEqual([]);
    expect(r.refOnly).toEqual(["(unlabeled)"]);
    expect(r.buildOnly).toEqual([""]);
  });

  it("picks the closest generic build height, not the first candidate", () => {
    const r = compareBands(
      [{ label: "", bg: null, tag: "div", height: 900 }],
      [
        { label: "", bg: null, tag: "div", height: 100 },
        { label: "body", bg: null, tag: "div", height: 900 },
      ]
    );
    expect(r.matched).toHaveLength(1);
    expect(r.buildOnly).toEqual([""]); // the 100px candidate stayed unused
  });

  it("honours the 25% height boundary for generic labels", () => {
    const within = compareBands(
      [{ label: "", bg: null, tag: "div", height: 1000 }],
      [{ label: "body", bg: null, tag: "div", height: 1250 }]
    );
    expect(within.matched).toHaveLength(1);
    const outside = compareBands(
      [{ label: "", bg: null, tag: "div", height: 1000 }],
      [{ label: "body", bg: null, tag: "div", height: 1400 }]
    );
    expect(outside.matched).toEqual([]);
  });

  it("does not pair a generic ref band with a named, differently-coloured build band", () => {
    const r = compareBands(
      [{ label: "", bg: "#111111", tag: "div", height: 900 }],
      [{ label: "#footer", bg: "#222222", tag: "div", height: 950 }]
    );
    expect(r.matched).toEqual([]);
    expect(r.refOnly).toEqual(["(unlabeled)"]);
    expect(r.buildOnly).toEqual(["#footer"]);
  });

  it("matches a named ref band to an anonymous rebuild band by tag+height", () => {
    const r = compareBands(
      [{ label: "#hero", bg: "#111111", tag: "section", height: 900 }],
      [{ label: "", bg: "#111111", tag: "section", height: 920 }]
    );
    expect(r.matched).toHaveLength(1);
    expect(r.refOnly).toEqual([]);
    expect(r.buildOnly).toEqual([]);
  });

  it("matches identical >24-char labels and returns the full label", () => {
    const label = `${"a".repeat(30)}-hero`;
    const r = compareBands(
      [{ label, bg: null, tag: "section" }],
      [{ label, bg: null, tag: "section" }]
    );
    expect(r.matched).toEqual([label]);
    expect(r.refOnly).toEqual([]);
    expect(r.buildOnly).toEqual([]);
    expect(r.score).toBe(100);
  });

  it("does not match distinct labels sharing a >24-char prefix (full labels returned)", () => {
    const prefix = "a".repeat(30);
    const refLabel = `${prefix}-hero`;
    const buildLabel = `${prefix}-footer`;
    const r = compareBands(
      [{ label: refLabel, bg: null, tag: "section" }],
      [{ label: buildLabel, bg: null, tag: "section" }]
    );
    expect(r.matched).toEqual([]);
    expect(r.refOnly).toEqual([refLabel]);
    expect(r.buildOnly).toEqual([buildLabel]);
    expect(r.score).toBeLessThan(100);
  });

  it("does not let a generic band steal a named build band", () => {
    const r = compareBands(
      [
        { label: "", bg: null, tag: "div", height: 900 },
        { label: "#pricing", bg: null, tag: "div", height: 1000 },
      ],
      [{ label: "#pricing", bg: null, tag: "div", height: 1000 }]
    );
    expect(r.matched).toEqual(["#pricing"]);
    expect(r.refOnly).toEqual(["(unlabeled)"]);
    expect(r.buildOnly).toEqual([]);
  });
});

describe("verdictFrom", () => {
  it("thresholds: 90/80→pass, 70/60→warn, 40/30→fail", () => {
    expect(verdictFrom(90, 80).verdict).toBe("pass");
    expect(verdictFrom(70, 60).verdict).toBe("warn");
    expect(verdictFrom(40, 30).verdict).toBe("fail");
  });

  it("returns a 3-line human-readable evidence trail", () => {
    const r = verdictFrom(90, 80);
    expect(r.evidence.length).toBe(3);
    expect(r.overall).toBe(86);
    expect(r.evidence[2]).toContain("86");
  });
});

describe("verifyBuild orchestrator", () => {
  const refStruct = (): PageStructure => ({
    url: "https://ref.test",
    title: "Reference",
    totalHeight: 2000,
    bands: [
      { index: 0, tag: "h1", label: "hero", background: "#000000", offsetTop: 0, height: 900, textStart: "" },
      { index: 1, tag: "footer", label: "footer", background: "#000000", offsetTop: 900, height: 1100, textStart: "" },
    ],
  });
  const scrollCensus = (): ScrollCensus => ({
    url: "https://x.test",
    capturedAt: 0,
    counts: {
      "gsap-scrolltrigger": 1,
      "css-scroll-timeline": 0,
      "css-view-timeline": 0,
      "data-attr": 0,
      "css-keyframe": 0,
      smil: 0,
      unknown: 0,
    },
    anims: [{ selector: "section", tag: "section", props: ["transform"], durationMs: null, delayMs: null, easing: "power2.out", trigger: "gsap-scrolltrigger", scrub: true, pin: false, svgStroke: false }],
    svgStrokes: [],
    nativeScrollTimelines: 0,
    reducedMotion: false,
  });
  const hoverCensus = (): HoverCensus => ({
    url: "https://x.test",
    capturedAt: 0,
    hoverRuleCount: 0,
    candidates: 0,
    samples: [],
    reducedMotion: false,
  });

  // The aegon evidence-pass defaults would fetch the build URL and launch
  // Chrome, so every verifyBuild call here opts into offline fakes.
  const okFetch =
    (body: string): typeof fetch =>
    (async () => ({ ok: true, status: 200, text: async () => body })) as unknown as typeof fetch;
  const offlineEvidence = {
    perfFn: async () => ({ error: "skipped in fixture" }),
    rulesFn: () => [],
    fetchFn: okFetch(""),
  };
  const perfMeasurement = () => ({
    seconds: 6,
    frames: 360,
    fps: 58,
    droppedFrames: 4,
    worstFrameMs: 41,
    longTaskCount: 2,
    longTaskMaxMs: 64,
    longAnimationFrameCount: 1,
    longAnimationFrameMaxBlockingMs: 33,
    layoutThrashCount: 3,
    measureBeforeCompositeCount: 5,
    layoutReads: 40,
    styleWrites: 12,
    scrollListeners: [] as Array<{ type: string; passive: boolean }>,
    animationsAtEnd: 0,
    chromePath: "fake-chrome",
  });

  it("scores an identical build: bands matched, verdict in pass/warn/fail, evidence, fingerprints", async () => {
    let hoverCalls = 0;
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => ({ ...scrollCensus() }),
      hoverFn: async () => {
        hoverCalls++;
        return hoverCensus();
      },
      ...offlineEvidence,
    });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    expect(report.bands.matched).toContain("hero");
    expect(report.verdict).toMatch(/pass|warn|fail/);
    expect(report.evidence.length).toBeGreaterThan(2);
    expect(report.motion.refFingerprint).toContain("k1");
    // Presence-only: hover censuses ran for both pages but don't gate the score.
    expect(hoverCalls).toBe(2);
  });

  it("structure-scan error short-circuits before scroll/hover run", async () => {
    const scrollFn = async (): Promise<ScrollCensus> => {
      throw new Error("scrollFn must not be called");
    };
    const hoverFn = async (): Promise<HoverCensus> => {
      throw new Error("hoverFn must not be called");
    };
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => ({ error: "nope" }),
      scrollFn,
      hoverFn,
      ...offlineEvidence,
    });
    expect("error" in report).toBe(true);
    if (!("error" in report)) return;
    expect(report.error).toContain("nope");
    expect(report.error.toLowerCase()).toContain("reference");
  });

  it("scroll-census error mentions headless browser required", async () => {
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => ({ error: "playwright missing" }),
      hoverFn: async () => hoverCensus(),
      ...offlineEvidence,
    });
    expect("error" in report).toBe(true);
    if (!("error" in report)) return;
    expect(report.error).toContain("headless browser required");
  });

  it("maps structure bands (incl. PageBand.background) into BandRow labels", async () => {
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
      ...offlineEvidence,
    });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    // hero matched by label; footer matched too; nothing lost in refOnly.
    expect(report.bands.matched).toEqual(["hero", "footer"]);
    expect(report.bands.refOnly).toEqual([]);
  });

  // Motion-repeatability evidence: two censuses saved from the local fixture
  // (one sampled before the async section landed, one after). Re-scoring the
  // SAME saved inputs must reproduce the SAME fingerprint and score; the 91
  // seen in the field is exactly one keyframe-class difference, not noise in
  // motionDiffScore.
  describe("saved census evidence (motion repeatability)", () => {
    const saved = (name: string): ScrollCensus =>
      JSON.parse(readFileSync(join(__dirname, "fixtures", "motion-variance", name), "utf8")) as ScrollCensus;
    const early = saved("census-early.json");
    const late = saved("census-late.json");

    it("pins the fingerprints and the 100/91 scores for identical saved inputs", () => {
      const earlyFp = motionFingerprint(early);
      const lateFp = motionFingerprint(late);
      expect(earlyFp).toBe("k1|tr:g1,c0,v0,d0,k0,s0|nat:0|sc:1|pin:0|e:linear");
      expect(lateFp).toBe("k1|tr:g1,c0,v0,d0,k3,s0|nat:0|sc:1|pin:0|e:linear,linear,linear,linear");
      expect(motionDiffScore(earlyFp, earlyFp)).toBe(100);
      expect(motionDiffScore(lateFp, lateFp)).toBe(100);
      // One extra css-keyframe animation class → trigger-set Jaccard 5/7.
      expect(motionDiffScore(earlyFp, lateFp)).toBe(91);
      // Repeated calls over the same saved inputs never drift.
      expect(motionFingerprint(early)).toBe(earlyFp);
      expect(motionFingerprint(late)).toBe(lateFp);
      expect(motionDiffScore(earlyFp, lateFp)).toBe(91);
    });

    it("verifyBuild re-scores saved inputs identically and invents no acquisition context", async () => {
      const run = () =>
        verifyBuild({
          buildUrl: "https://build.test",
          referenceUrl: "https://ref.test",
          structureFn: async () => refStruct(),
          scrollFn: async (url) => (url === "https://ref.test" ? early : late),
          hoverFn: async () => hoverCensus(),
          ...offlineEvidence,
        });
      const a = await run();
      const b = await run();
      expect("error" in a || "error" in b).toBe(false);
      if ("error" in a || "error" in b) return;
      expect(a.motion.score).toBe(91);
      expect(a.motion.refFingerprint).toBe(b.motion.refFingerprint);
      expect(a.motion.buildFingerprint).toBe(b.motion.buildFingerprint);
      expect(a.overall).toBe(b.overall);
      // Saved evidence carries no acquisition state: no fabricated block/line.
      expect(a.motion.acquisition).toBeUndefined();
      expect(a.evidence.some((l) => l.startsWith("capture:"))).toBe(false);
    });

    const acquisition = (over: Partial<CensusAcquisition> = {}): CensusAcquisition => ({
      waitStrategy: "networkidle",
      settleMs: 3000,
      postScrollMs: 500,
      capturedAt: 1_793_537_000_000,
      documentHeight: 5000,
      animationCount: 1,
      gsapRegistryCount: 1,
      stable: true,
      ...over,
    });
    const withAcq = (c: ScrollCensus, over: Partial<CensusAcquisition>) => ({
      ...c,
      acquisition: acquisition(over),
    });

    it("discloses acquisition state beside the score when live censuses carry it", async () => {
      const report = await verifyBuild({
        buildUrl: "https://build.test",
        referenceUrl: "https://ref.test",
        structureFn: async () => refStruct(),
        scrollFn: async (url) =>
          url === "https://ref.test" ? withAcq(early, {}) : withAcq(early, { documentHeight: 5600 }),
        hoverFn: async () => hoverCensus(),
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.motion.score).toBe(100);
      expect(report.motion.acquisition).toEqual({
        reference: acquisition({}),
        build: acquisition({ documentHeight: 5600 }),
      });
      expect(report.evidence.at(-1)).toBe(
        "capture: reference h=5000 anims=1 gsap=1 stable; build h=5600 anims=1 gsap=1 stable (wait=networkidle/networkidle, settle=3000+500ms)",
      );
      // Stable heights never touch the score-derived motion line.
      expect(report.evidence[1]).toBe("Motion: 100/100 fingerprint similarity");
    });

    it("marks a mid-capture mutation on the motion line and the capture line", async () => {
      const report = await verifyBuild({
        buildUrl: "https://build.test",
        referenceUrl: "https://ref.test",
        structureFn: async () => refStruct(),
        scrollFn: async (url) =>
          url === "https://ref.test" ? withAcq(early, {}) : withAcq(early, { stable: false }),
        hoverFn: async () => hoverCensus(),
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.evidence[1]).toBe(
        "Motion: 100/100 fingerprint similarity (capture unstable: page changed during sampling)",
      );
      expect(report.evidence.at(-1)).toContain("build h=5000 anims=1 gsap=1 MUTATED");
    });

    it("says stability-unknown when the probe could not verify the bracket", async () => {
      const report = await verifyBuild({
        buildUrl: "https://build.test",
        referenceUrl: "https://ref.test",
        structureFn: async () => refStruct(),
        scrollFn: async (url) =>
          url === "https://ref.test" ? withAcq(early, { stable: null }) : withAcq(early, { stable: null }),
        hoverFn: async () => hoverCensus(),
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.evidence[1]).toBe("Motion: 100/100 fingerprint similarity");
      expect(report.evidence.at(-1)).toContain("reference h=5000 anims=1 gsap=1 stability-unknown");
    });
  });

  it("appends measured perf + anti-pattern evidence after the score-derived lines", async () => {
    const rulesFn = () => [
      { ruleId: "blur-heavy", severity: "HIGH" as const, message: "Heavy blur", why: "w", improvements: "i", source: "css" as const },
      { ruleId: "transition-all", severity: "MEDIUM" as const, message: "all", why: "w", improvements: "i", source: "html" as const },
    ];
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
      perfFn: async () => perfMeasurement(),
      rulesFn,
      fetchFn: okFetch("<html><body>build</body></html>"),
    });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    expect(report.evidence).toHaveLength(6);
    expect(report.evidence.slice(0, 4)).toEqual([
      "Bands: 100/100 similarity",
      "Motion: 100/100 fingerprint similarity",
      "Overall: 100/100 → PASS",
      "Hover: reference 0 samples, build 0 samples (presence only)",
    ]);
    // Field mapping (perf-live renames): fps→fps, droppedFrames→dropped,
    // longTaskCount→longTasks, layoutThrashCount→thrash.
    expect(report.evidence[4]).toBe("perf: fps=58 dropped=4 longTasks=2 thrash=3 (measured)");
    // HIGH (12) outranks MEDIUM (5) → worst rule id wins.
    expect(report.evidence[5]).toBe("anti-patterns: 2 (worst: blur-heavy)");
  });

  it("evidence failures degrade to notes; score/verdict/prior evidence byte-identical", async () => {
    const common = {
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
    };
    const control = await verifyBuild({ ...common, ...offlineEvidence });
    const degraded = await verifyBuild({
      ...common,
      perfFn: async () => ({ error: "no chrome" }),
      rulesFn: () => {
        throw new Error("rules blew up");
      },
      fetchFn: okFetch("<html></html>"),
    });
    expect("error" in control).toBe(false);
    expect("error" in degraded).toBe(false);
    if ("error" in control || "error" in degraded) return;
    // Control equality: the pre-existing score/verdict/evidence is untouched.
    expect(degraded.overall).toBe(control.overall);
    expect(degraded.verdict).toBe(control.verdict);
    expect(degraded.evidence.slice(0, 4)).toEqual(control.evidence.slice(0, 4));
    // Hard-pinned literal = the pre-change values for this fixture.
    expect(degraded.evidence.slice(0, 4)).toEqual([
      "Bands: 100/100 similarity",
      "Motion: 100/100 fingerprint similarity",
      "Overall: 100/100 → PASS",
      "Hover: reference 0 samples, build 0 samples (presence only)",
    ]);
    // Both degrade lines replace the success lines, in the same slots.
    expect(degraded.evidence[4]).toBe("perf: not measured (no chrome)");
    expect(degraded.evidence[5]).toBe("anti-patterns: not scanned (rules blew up)");
  });

  it("a failed build-page fetch degrades only the anti-patterns line", async () => {
    const statusFetch =
      (status: number): typeof fetch =>
      (async () => ({ ok: status < 400, status, text: async () => "" })) as unknown as typeof fetch;
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
      perfFn: async () => perfMeasurement(),
      rulesFn: () => {
        throw new Error("rulesFn must not be called — fetch failed first");
      },
      fetchFn: statusFetch(503),
    });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    expect(report.evidence[4]).toBe("perf: fps=58 dropped=4 longTasks=2 thrash=3 (measured)");
    expect(report.evidence[5]).toBe("anti-patterns: not scanned (HTTP 503 fetching https://build.test)");
  });

  it("early structural error short-circuits before the evidence pass runs", async () => {
    let perfCalls = 0;
    let rulesCalls = 0;
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => ({ error: "nope" }),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
      perfFn: async () => {
        perfCalls++;
        return { error: "must not run" };
      },
      rulesFn: () => {
        rulesCalls++;
        return [];
      },
      fetchFn: okFetch(""),
    });
    expect("error" in report).toBe(true);
    expect(perfCalls).toBe(0);
    expect(rulesCalls).toBe(0);
  });

  it("bounds the fps probe to a fixed 6s window (C1: perfFn receives seconds: 6)", async () => {
    const seen: Array<{ seconds?: number } | undefined> = [];
    const report = await verifyBuild({
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
      perfFn: async (_url, opts) => {
        seen.push(opts);
        return perfMeasurement();
      },
      rulesFn: () => [],
      fetchFn: okFetch(""),
    });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    expect(seen).toEqual([{ seconds: 6 }]);
    expect(report.evidence[4]).toContain("fps=58");
  });

  it("records the #15997 idle-tail pitfall beside the perf window (C1 audit, no-op branch)", () => {
    // Audit conclusion (plan Task C1): the perf-live collector is registered
    // pre-navigation via Page.addScriptToEvaluateOnNewDocument, so the rAF
    // window always covers the busy load/init work — the comfyui #15997
    // failure mode (sampling AFTER the workload → the idle tail dominates)
    // cannot occur; source-locked here so a future refactor that replaces
    // the pre-navigation injection re-opens the audit consciously.
    const src = readFileSync(join(__dirname, "..", "src", "verify-build.ts"), "utf8");
    expect(src).toContain("15997");
    expect(src).toContain("addScriptToEvaluateOnNewDocument");
  });

  // D2: opt-in domDiff. The component scans (selector "body", maxNodes 1200)
  // run on both urls; the evidence line is appended only when on.
  describe("domDiff (D2, opt-in)", () => {
    const domNode = (
      tag: string,
      children: ComponentNode[] = [],
      rect = { x: 0, y: 0, w: 100, h: 50 },
    ): ComponentNode => ({ tag, classes: [], rect, styles: {}, children });
    const refTree = (): ComponentNode =>
      domNode("body", [domNode("header"), domNode("section", [domNode("p")])]);
    const domPack = (root: ComponentNode, over: Partial<ComponentPack> = {}): ComponentPack => ({
      id: "component-pack-v1",
      url: "https://x.test",
      selector: "body",
      capturedAt: 0,
      viewport: { width: 1440, height: 900 },
      nodeCount: 4,
      root,
      fonts: [],
      colors: [],
      ...over,
    });

    it("runs the body scan on both urls, appends the dom evidence line and the domDiff key", async () => {
      const seen: string[] = [];
      const report = await verifyBuild({
        buildUrl: "https://build.test",
        referenceUrl: "https://ref.test",
        structureFn: async () => refStruct(),
        scrollFn: async () => scrollCensus(),
        hoverFn: async () => hoverCensus(),
        componentFn: async (url) => {
          seen.push(url);
          // build drops the giant section → one missing skeleton path
          if (url === "https://build.test") return domPack(domNode("body", [domNode("header")]));
          return domPack(refTree());
        },
        domDiff: true,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(seen).toEqual(["https://ref.test", "https://build.test"]);
      // Sixth evidence slot stays untouched; the dom line is appended last.
      expect(report.evidence).toHaveLength(7);
      // build drops the section AND its child p → both skeleton paths missing.
      expect(report.evidence[6]).toBe("dom: 2 missing, 0 extra, 0 rectDrift (body)");
      expect(report.domDiff).toBeDefined();
      expect(report.domDiff!.missing).toEqual(["body/section[0]", "body/section[0]/p[0]"]);
      expect(report.domDiff!.incomplete).toBe(false);
      expect(report.evidence[0]).toBe("Bands: 100/100 similarity");
    });

    it("default run never scans components and never carries the domDiff key (byte-identical)", async () => {
      const componentFn = async (): Promise<ComponentPack> => {
        throw new Error("componentFn must not be called without domDiff");
      };
      const report = await verifyBuild({
        buildUrl: "https://build.test",
        referenceUrl: "https://ref.test",
        structureFn: async () => refStruct(),
        scrollFn: async () => scrollCensus(),
        hoverFn: async () => hoverCensus(),
        componentFn,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.evidence).toHaveLength(6);
      expect(Object.keys(report)).not.toContain("domDiff");
      expect(report.evidence.some((l) => l.startsWith("dom:"))).toBe(false);
    });

    it("errored/truncated scans keep the dom line but mark it (incomplete)", async () => {
      const report = await verifyBuild({
        buildUrl: "https://build.test",
        referenceUrl: "https://ref.test",
        structureFn: async () => refStruct(),
        scrollFn: async () => scrollCensus(),
        hoverFn: async () => hoverCensus(),
        componentFn: async () => domPack(refTree(), { nodeCount: 1200 }), // cap hit ⇒ truncated
        domDiff: true,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.evidence).toHaveLength(7);
      expect(report.evidence[6]).toBe("dom: 0 missing, 0 extra, 0 rectDrift (body) (incomplete)");
      expect(report.domDiff!.incomplete).toBe(true);
    });
  });

  describe("fidelity (opt-in)", () => {
    const fakeFidelity = (): FidelityResult => ({
      status: "comparable",
      metrics: {
        blockMatch: 0.9,
        text: 1,
        position: 0.95,
        overlap: 0.92,
        size: 1,
        color: 1,
        style: 0.8,
      },
      counts: {
        referenceBlocks: 2,
        buildBlocks: 2,
        matched: 2,
        refOnly: 0,
        buildOnly: 0,
        truncated: false,
      },
      deltas: [],
      pixel: {
        width: 1440,
        height: 900,
        changedPixelFraction: 0.01,
        meanAbsoluteChannelError: 0.002,
        threshold: 0.1,
      },
      limitations: ["DOM+visual evidence only"],
    });
    const common = {
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
    };

    it("default run never calls fidelityFn and never carries the fidelity key", async () => {
      const fidelityFn = async (): Promise<FidelityResult> => {
        throw new Error("fidelityFn must not be called without fidelity");
      };
      const report = await verifyBuild({ ...common, fidelityFn, ...offlineEvidence });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(Object.keys(report)).not.toContain("fidelity");
      expect(report.evidence).toHaveLength(6);
      expect(report.evidence.some((line) => line.startsWith("fidelity:"))).toBe(false);
    });

    it("runs fidelityFn, appends one evidence line and keeps legacy score/verdict/evidence intact", async () => {
      const control = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in control).toBe(false);
      if ("error" in control) return;

      const seen: Array<Record<string, unknown>> = [];
      const fake = fakeFidelity();
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async (args) => {
          seen.push({ ...args });
          return fake;
        },
        viewport: "mobile",
        waitStrategy: "networkidle",
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(seen).toEqual([
        {
          referenceUrl: "https://ref.test",
          buildUrl: "https://build.test",
          viewport: "mobile",
          waitStrategy: "networkidle",
        },
      ]);
      expect(report.fidelity).toEqual(fake);
      expect(report.evidence).toHaveLength(control.evidence.length + 1);
      expect(report.evidence.slice(0, control.evidence.length)).toEqual(control.evidence);
      expect(report.evidence.at(-1)).toBe(fidelityEvidenceLine(fake));
      expect(report.evidence.at(-1)).toContain("fidelity: comparable");
      expect(report.evidence.at(-1)).toContain("blockMatch=0.90");
      expect(report.evidence.at(-1)).toContain("changed=0.0100");
      // Legacy scores/verdict/fingerprints stay structure+motion only.
      expect(report.overall).toBe(control.overall);
      expect(report.verdict).toBe(control.verdict);
      expect(report.bands).toEqual(control.bands);
      expect(report.motion).toEqual(control.motion);
    });

    it("degrades fidelity failures to an inconclusive block with redacted URLs", async () => {
      const control = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in control).toBe(false);
      if ("error" in control) return;

      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => {
          throw new Error("boom at https://secret.test/path?token=abc123#frag");
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.overall).toBe(control.overall);
      expect(report.verdict).toBe(control.verdict);
      expect(report.evidence.slice(0, control.evidence.length)).toEqual(control.evidence);
      expect(report.evidence.at(-1)).toMatch(/^fidelity: inconclusive \(/);
      expect(report.fidelity).toBeDefined();
      const f = report.fidelity!;
      expect(f.status).toBe("inconclusive");
      expect(Object.values(f.metrics).every((v) => v === null)).toBe(true);
      expect(f.counts).toEqual({
        referenceBlocks: 0,
        buildBlocks: 0,
        matched: 0,
        refOnly: 0,
        buildOnly: 0,
        truncated: false,
      });
      expect(f.deltas).toEqual([]);
      expect(f.pixel).toBeNull();
      expect(f.error).toContain("boom at https://secret.test/path");
      expect(f.error).not.toContain("abc123");
      expect(f.error).not.toContain("frag");
      expect(report.evidence.at(-1)).not.toContain("abc123");
    });

    it("keeps an injected inconclusive fidelity result and formats null metrics as n/a", async () => {
      const inconclusive: FidelityResult = {
        status: "inconclusive",
        metrics: {
          blockMatch: null,
          text: null,
          position: null,
          overlap: null,
          size: null,
          color: null,
          style: null,
        },
        counts: {
          referenceBlocks: 3,
          buildBlocks: 0,
          matched: 0,
          refOnly: 3,
          buildOnly: 0,
          truncated: false,
        },
        deltas: [],
        pixel: null,
        limitations: ["no visible DOM blocks were extracted from the build page"],
        error: "no visible DOM blocks were extracted from the build page",
      };
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => inconclusive,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.fidelity).toEqual(inconclusive);
      expect(report.evidence.at(-1)).toBe(
        "fidelity: inconclusive (no visible DOM blocks were extracted from the build page)",
      );

      const nulls: FidelityResult = {
        ...fakeFidelity(),
        metrics: {
          blockMatch: 0,
          text: null,
          position: null,
          overlap: null,
          size: null,
          color: null,
          style: null,
        },
        counts: {
          referenceBlocks: 1,
          buildBlocks: 1,
          matched: 0,
          refOnly: 1,
          buildOnly: 1,
          truncated: true,
        },
        pixel: null,
      };
      const line = fidelityEvidenceLine(nulls);
      expect(line).toContain("blockMatch=0.00");
      expect(line).toContain("text=n/a");
      expect(line).toContain("style=n/a");
      expect(line).toContain("pixel n/a");
      expect(line).toContain("truncated");
    });

    it("degrades malformed injected fidelity results to inconclusive without failing the report", async () => {
      const control = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in control).toBe(false);
      if ("error" in control) return;
      const throwing = {};
      Object.defineProperty(throwing, "status", {
        enumerable: true,
        get() {
          throw new Error("getter boom https://user:pass@secret.test/x?token=abc123");
        },
      });
      const malformedCases: Array<[string, unknown]> = [
        ["null", null],
        ["missing fields", { status: "comparable" }],
        ["bad status", { status: "weird" }],
        ["bad metrics", { ...fakeFidelity(), metrics: null }],
        ["bad deltas", { ...fakeFidelity(), deltas: "nope" }],
        ["missing pixel", { ...fakeFidelity(), pixel: undefined }],
        ["bad pixel", { ...fakeFidelity(), pixel: { width: 1440 } }],
        ["getter throw", throwing],
      ];
      for (const [label, bad] of malformedCases) {
        const report = await verifyBuild({
          ...common,
          fidelity: true,
          fidelityFn: async () => bad as FidelityResult,
          ...offlineEvidence,
        });
        expect("error" in report, label).toBe(false);
        if ("error" in report) continue;
        expect(report.overall, label).toBe(control.overall);
        expect(report.verdict, label).toBe(control.verdict);
        expect(report.bands, label).toEqual(control.bands);
        expect(report.motion, label).toEqual(control.motion);
        expect(report.evidence.slice(0, control.evidence.length), label).toEqual(
          control.evidence,
        );
        expect(report.evidence.at(-1), label).toMatch(/^fidelity: inconclusive \(/);
        const f = report.fidelity!;
        expect(f.status, label).toBe("inconclusive");
        expect(Object.values(f.metrics).every((v) => v === null), label).toBe(true);
        expect(f.counts, label).toEqual({
          referenceBlocks: 0,
          buildBlocks: 0,
          matched: 0,
          refOnly: 0,
          buildOnly: 0,
          truncated: false,
        });
        expect(f.deltas, label).toEqual([]);
        expect(f.pixel, label).toBeNull();
        expect(JSON.stringify(report), label).not.toContain("user:pass");
        expect(JSON.stringify(report), label).not.toContain("abc123");
      }
    });

    it("redacts long secrets and headers before clipping in fidelity errors, limitations and lines", async () => {
      const longToken = "A".repeat(120) + "TOKEN_TAIL_SECRET";
      const secretLine =
        "x".repeat(430) +
        ` Authorization: Bearer ${longToken}` +
        ` private_key=${"P".repeat(90)}PRIVATE_TAIL accessKey=${"K".repeat(90)}ACCESS_TAIL encryptionKey=ENC_SECRET_BODY {"token":"${"J".repeat(80)}JSON_TAIL"} Basic ${"Q".repeat(60)}`;
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => {
          throw new Error(secretLine);
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of [
        "TOKEN_TAIL_SECRET",
        "AAAAAAAAAAAAAAAA",
        "PRIVATE_TAIL",
        "ACCESS_TAIL",
        "ENC_SECRET_BODY",
        "JSON_TAIL",
        "JJJJJJJJJJ",
        "QQQQQQQQQQ",
      ]) {
        expect(serialized, secret).not.toContain(secret);
      }
      expect(report.fidelity!.error!.length).toBeLessThanOrEqual(500);
      expect(report.evidence.at(-1)).not.toContain("TOKEN_TAIL_SECRET");

      const line = fidelityEvidenceLine({
        ...fakeFidelity(),
        status: "inconclusive",
        error:
          "y".repeat(160) +
          ` Authorization: Bearer ${longToken}` +
          ` private_key=${"P".repeat(90)}PRIVATE_TAIL` +
          ` Bearer short7 Basic YQ==` +
          ` https://user:${"u".repeat(160)}:${"p".repeat(160)}@host.test/a?token=URLSECRET`,
        limitations: [`Bearer ${longToken}`],
      });
      for (const secret of [
        "AAAAAAAAAAAAAAAA",
        "TOKEN_TAIL_SECRET",
        "PRIVATE_TAIL",
        "short7",
        "YQ==",
        "URLSECRET",
        "pppppppppp",
      ]) {
        expect(line, secret).not.toContain(secret);
      }
    });

    it("redacts long credential URLs before the 500-char cap and in fidelityEvidenceLine", async () => {
      const error =
        "p".repeat(450) +
        " https://user:s3cr3t" +
        "u".repeat(80) +
        "@host.test/path?token=abc123#frag";
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => {
          throw new Error(error);
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of ["s3cr3t", "token", "abc123", "frag", "user:"]) {
        expect(serialized).not.toContain(secret);
      }
      expect(report.fidelity!.error).toContain("https://host.test/path");
      expect(report.evidence.at(-1)).not.toContain("s3cr3t");

      const direct = fidelityEvidenceLine({
        ...fakeFidelity(),
        status: "inconclusive",
        error:
          "x".repeat(180) +
          " https://user:s3cr3t" +
          "u".repeat(40) +
          "@host.test/path?token=abc123#frag",
        limitations: ["leaked"],
      });
      expect(direct).toMatch(/^fidelity: inconclusive \(/);
      for (const secret of ["s3cr3t", "token", "abc123", "frag", "user:"]) {
        expect(direct).not.toContain(secret);
      }

      const dataLine = fidelityEvidenceLine({
        ...fakeFidelity(),
        status: "inconclusive",
        error:
          "failed at data:image/png;base64,AAAA1234 and https://user:pass@host.test/p?token=abc",
        limitations: [],
      });
      expect(dataLine).toContain("data:image/png");
      expect(dataLine).not.toContain("AAAA1234");
      expect(dataLine).not.toContain("base64");
      expect(dataLine).not.toContain("user:pass");
      expect(dataLine).not.toContain("token");
    });

    it("redacts headers, bearer/basic tokens and secret key-value pairs before clipping", async () => {
      const longToken = "Bearer " + "T".repeat(180) + "TOKEN_TAIL";
      const header = "Authorization: Bearer " + "H".repeat(140) + "AUTH_TAIL";
      const json = '{"accessKey":"' + "K".repeat(120) + 'KEY_TAIL"}';
      const error = "e".repeat(430) + " " + longToken + " " + header + " " + json;
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => {
          throw new Error(error);
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of [
        "TTTTTTTTTTTTTTTTTTTT",
        "TOKEN_TAIL",
        "HHHHHHHHHHHHHHHHHHHH",
        "AUTH_TAIL",
        "KKKKKKKKKKKKKKKKKKKK",
        "KEY_TAIL",
      ]) {
        expect(serialized, secret).not.toContain(secret);
      }
      expect(report.fidelity!.error!.length).toBeLessThanOrEqual(500);
      const line = fidelityEvidenceLine({
        ...fakeFidelity(),
        status: "inconclusive",
        error: "x".repeat(180) + " " + longToken + " " + header + " " + json,
        limitations: [],
      });
      for (const secret of [
        "TTTTTTTTTTTTTTTTTTTT",
        "TOKEN_TAIL",
        "HHHHHHHHHHHHHHHHHHHH",
        "AUTH_TAIL",
        "KKKKKKKKKKKKKKKKKKKK",
        "KEY_TAIL",
      ]) {
        expect(line, secret).not.toContain(secret);
      }
    });

    it("redacts protocol-relative, backslash and opaque-scheme payloads across fidelity fields", async () => {
      const raw = {
        ...fakeFidelity(),
        status: "comparable",
        deltas: [
          {
            status: "matched",
            kind: "text",
            label: "//user:pass@host/x?token=SECRET",
            referenceIndex: 0,
            buildIndex: 0,
            referenceRect: { x: 0, y: 0, width: 10, height: 10 },
            buildRect: { x: 0, y: 0, width: 10, height: 10 },
            rectDelta: { x: 0, y: 0, width: 0, height: 0 },
            textSimilarity: 1,
            overlap: 1,
            colorDelta: 0,
            changedStyles: ["javascript:alert(1)", "\\\\user:pass@host/x?token=SECRET"],
            issues: ["mailto:a@b.test?subject=SECRET", "vbscript:msgbox(SECRET)"],
            severity: 0.5,
          },
        ],
        limitations: [
          "lim //user:pass@host/l?token=SECRET javascript:alert(1)",
          "lim2 \\\\user:pass@host/l2?token=SECRET",
        ],
        error: "err //user:pass@host/e?token=SECRET mailto:a@b.test?subject=SECRET",
      };
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => raw as unknown as FidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of ["user:pass", "SECRET", "subject=", "alert(1)", "msgbox("]) {
        expect(serialized, secret).not.toContain(secret);
      }
      expect(report.fidelity!.deltas[0]!.label).toBe("//host/x");
      expect(report.fidelity!.deltas[0]!.changedStyles[0]).toBe("javascript:");
      expect(report.fidelity!.deltas[0]!.issues[0]).toBe("mailto:");
      expect(report.fidelity!.deltas[0]!.changedStyles[1]).toContain("host/x");
      expect(report.fidelity!.error).toContain("//host/e");

      const thrown = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => {
          throw new Error(
            "boom //user:pass@host/x?token=SECRET mailto:a@b.test?subject=SECRET javascript:alert(1) \\\\user:pass@host/y?token=SECRET",
          );
        },
        ...offlineEvidence,
      });
      expect("error" in thrown).toBe(false);
      if ("error" in thrown) return;
      const thrownText = JSON.stringify(thrown);
      for (const secret of ["user:pass", "SECRET", "subject=", "alert(1)"]) {
        expect(thrownText, secret).not.toContain(secret);
      }
      const line = fidelityEvidenceLine({
        ...raw as unknown as FidelityResult,
        status: "inconclusive",
        error:
          "failed javascript:alert(1) //user:pass@host/x?token=SECRET mailto:a@b.test?subject=SECRET \\\\user:pass@host/y?token=SECRET",
      });
      for (const secret of ["user:pass", "SECRET", "subject=", "alert(1)"]) {
        expect(line, secret).not.toContain(secret);
      }
      expect(line).toContain("javascript:");
      expect(line).toContain("mailto:");
    });

    it("redacts mixed-slash, slashless-scheme and nested-container secrets in fidelity paths", async () => {
      const long = "Z".repeat(100) + "NEST_TAIL";
      const raw = {
        ...fakeFidelity(),
        status: "comparable",
        deltas: [
          {
            status: "matched",
            kind: "text",
            label: "\\/user:pass@host/x?token=SECRET",
            referenceIndex: 0,
            buildIndex: 0,
            referenceRect: { x: 0, y: 0, width: 10, height: 10 },
            buildRect: { x: 0, y: 0, width: 10, height: 10 },
            rectDelta: { x: 0, y: 0, width: 0, height: 0 },
            textSimilarity: 1,
            overlap: 1,
            colorDelta: 0,
            changedStyles: [
              "http:user:pass@host/y?token=SECRET",
              `{"password":{"value":"${long}"}}`,
            ],
            issues: ["/\\user:pass@host/z?token=SECRET"],
            severity: 0.5,
          },
        ],
        limitations: [`lim {"token":["${long}"]}`],
        error: "err wss:user:pass@host/w?token=SECRET",
      };
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        fidelityFn: async () => raw as unknown as FidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of ["user:pass", "SECRET", "NEST_TAIL", "ZZZZZZZZZZ", "token="]) {
        expect(serialized, secret).not.toContain(secret);
      }
      expect(report.fidelity!.deltas[0]!.label).toContain("host/x");
      expect(report.fidelity!.deltas[0]!.changedStyles[0]).toContain("host/y");
      expect(report.fidelity!.deltas[0]!.changedStyles[1]).toContain("[redacted]");
      expect(report.evidence.at(-1)).not.toMatch(/user:pass|SECRET|NEST_TAIL|token=/);

      const line = fidelityEvidenceLine({
        ...raw as unknown as FidelityResult,
        status: "inconclusive",
        error:
          `failed \\/user:pass@host/x?token=SECRET http:user:pass@host/y?token=SECRET /\\user:pass@host/z?token=SECRET {"password":{"value":"${long}"}}`,
      });
      expect(line).not.toMatch(/user:pass|SECRET|NEST_TAIL|ZZZZZZZZZZ|token=/);
    });

    it("redacts deep nested containers, quoted delimiters and unbalanced input across evidence lines", async () => {
      const payloads: string[] = [];
      for (const depth of [5, 6, 10]) {
        payloads.push(
          `{"password":${"[".repeat(depth)}"DEEP_ARR_${depth}"${"]".repeat(depth)}}`,
          `{"token":${"{".repeat(depth)}"DEEP_OBJ_${depth}"${"}".repeat(depth)}}`,
        );
      }
      payloads.push(`{"password":[{"a":"}]MIXED_ONE","b":['[}MIXED_TWO']}]}`);
      payloads.push(`{"password":${"[".repeat(4000)}"UNBALANCED_DEEP"`);
      const error = `failed ${payloads.join(" ")}`;
      const line = fidelityEvidenceLine({
        ...fakeFidelity(),
        status: "inconclusive",
        error,
      });
      expect(line).not.toMatch(/DEEP_ARR_|DEEP_OBJ_|MIXED_|UNBALANCED_DEEP/);

      const raw = {
        ...fakeFidelity(),
        status: "comparable",
        limitations: [payloads.join(" ")],
        error,
      };
      const run = () =>
        verifyBuild({
          ...common,
          fidelity: true,
          fidelityFn: async () => raw as unknown as FidelityResult,
          ...offlineEvidence,
        });
      const first = await run();
      const second = await run();
      expect("error" in first).toBe(false);
      if ("error" in first) return;
      expect(JSON.stringify(first)).not.toMatch(/DEEP_ARR_|DEEP_OBJ_|MIXED_|UNBALANCED_DEEP/);
      expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    });

    it("preserves CSS declaration prefixes while redacting style URLs in evidence lines", () => {
      const line = fidelityEvidenceLine({
        ...fakeFidelity(),
        status: "inconclusive",
        error:
          "failed background-image:url(https://user:pass@cdn.example/bg.png?token=bg#f) " +
          "background:url(\\/user:pass@cdn.example/bg2.png?token=bg2#f) " +
          "custom://user:pass@host.test/x?token=SECRET",
      });
      expect(line).toContain("background-image:url(https://cdn.example/bg.png)");
      expect(line).toContain("background:url(\\/cdn.example/bg2.png)");
      expect(line).not.toMatch(/background-image:\)|background:\)|user:pass|token=bg|token=SECRET/);
      expect(line).toContain("custom:");
    });

    it("forwards the client signal to fidelityFn and marks a post-scan abort inconclusive", async () => {
      const controller = new AbortController();
      let seen: AbortSignal | undefined;
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        signal: controller.signal,
        fidelityFn: async (args) => {
          seen = args.signal;
          return fakeFidelity();
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(seen).toBe(controller.signal);
      expect(report.fidelity!.status).toBe("comparable");

      const aborted = new AbortController();
      let fidelityCalls = 0;
      const cancelled = await verifyBuild({
        ...common,
        fidelity: true,
        signal: aborted.signal,
        scrollFn: async () => {
          aborted.abort();
          return scrollCensus();
        },
        fidelityFn: async () => {
          fidelityCalls++;
          return fakeFidelity();
        },
        ...offlineEvidence,
      });
      expect("error" in cancelled).toBe(false);
      if ("error" in cancelled) return;
      expect(fidelityCalls).toBe(0);
      expect(cancelled.fidelity!.status).toBe("inconclusive");
      expect(cancelled.fidelity!.error).toContain("cancelled by the client");
      expect(cancelled.verdict).toMatch(/pass|warn|fail/);
    });

    it("passes the scene3d guard proxy to the default fidelity browser launch", async () => {
      const launches: Array<{ proxy?: { server?: string; bypass?: string } } | undefined> = [];
      let sceneProxyUrl = "";
      let contextIndex = 0;
      const fakePage = (kind: string) => ({
        setDefaultTimeout() {},
        addInitScript: async () => undefined,
        goto: async () => undefined,
        waitForTimeout: async () => undefined,
        screenshot: async () => Buffer.from([1, 2, 3]),
        evaluate: async (_fn: unknown, arg: any) => {
          if (kind === "comparator") {
            return {
              width: 1440,
              height: 900,
              changedPixelFraction: 0,
              meanAbsoluteChannelError: 0,
              threshold: 0.1,
            };
          }
          if (arg && typeof arg === "object" && "maxBlocks" in arg) {
            return {
              blocks: [
                {
                  kind: "text",
                  tag: "h1",
                  text: "Fixture",
                  rect: { x: 0, y: 0, width: 200, height: 40 },
                  styles: { color: "rgb(0, 0, 0)" },
                },
              ],
              truncated: false,
              textTruncated: false,
              styleTruncated: false,
              scanned: 1,
            };
          }
          return true;
        },
        close: async () => undefined,
      });
      const browser = {
        newContext: async () => {
          const index = contextIndex++;
          const kind = index === 0 ? "reference" : index === 1 ? "build" : "comparator";
          return {
            newPage: async () => fakePage(kind),
            close: async () => undefined,
            route: async () => undefined,
            on() {},
          };
        },
        close: async () => undefined,
      };
      const report = await verifyBuild({
        ...common,
        fidelity: true,
        scene3d: {
          referenceCaptureId: "scene-mg2k3j4p-0123abcd",
          buildSelector: "#scene",
        },
        resolveHost: async () => ["93.184.216.34"],
        loader: async () => ({
          chromium: {
            launch: async (options?: { proxy?: { server?: string; bypass?: string } }) => {
              launches.push(options);
              return browser;
            },
          },
        }),
        sceneFn: async (sceneArgs) => {
          sceneProxyUrl = sceneArgs.networkGuard?.proxy.url ?? "";
          return {
            status: "comparable" as const,
            verdict: "within-tolerance" as const,
            requested: 1,
            compared: 1,
            checkpoints: [],
            coverage: { status: "complete" as const, collected: 1, excluded: 0, limitations: [] },
            limitations: [],
          };
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(sceneProxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(launches).toHaveLength(1);
      expect(launches[0]?.proxy).toEqual({
        server: sceneProxyUrl,
        bypass: "<-loopback>",
      });
      expect(report.scene3d?.status).toBe("comparable");
      expect(report.fidelity?.status).toBe("comparable");
    });
  });

  describe("motionFidelity (opt-in)", () => {
    const fakeMotionFidelity = (): MotionFidelityResult => ({
      status: "comparable",
      metrics: {
        triggerRange: { meanPx: 0, maxPx: 0, score: 1 },
        trajectory: { rms: 0, max: 0, velocityCorrelation: 1, score: 1 },
        timing: { durationMs: null, easingRms: null, score: null },
        placement: {
          precision: 1,
          recall: 1,
          missing: 0,
          extra: 0,
          pinMatches: true,
          snapMatches: true,
        },
        interactions: { stateScore: null, reverseRecall: null },
        visual: { frameSimilarity: 0.99, changedPixelFraction: 0.01, componentDeltaPx: 0 },
      },
      deltas: [],
      aligned: { scrollSamples: 12, timeSamples: 4, interactionSteps: 0, viewport: "desktop 1440x900" },
      limitations: ["Motion fidelity evidence only"],
    });
    const common = {
      buildUrl: "https://build.test",
      referenceUrl: "https://ref.test",
      structureFn: async () => refStruct(),
      scrollFn: async () => scrollCensus(),
      hoverFn: async () => hoverCensus(),
    };

    it("motionFidelity is additive and never changes legacy score/verdict", async () => {
      const control = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in control).toBe(false);
      if ("error" in control) return;

      let motionFidelityCalls = 0;
      const seen: Array<Record<string, unknown>> = [];
      const fake = fakeMotionFidelity();
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async (args) => {
          motionFidelityCalls++;
          seen.push({ ...args });
          return fake;
        },
        viewport: "mobile",
        waitStrategy: "networkidle",
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(motionFidelityCalls).toBe(1);
      expect(seen).toEqual([
        {
          referenceUrl: "https://ref.test",
          buildUrl: "https://build.test",
          viewport: "mobile",
          waitStrategy: "networkidle",
        },
      ]);
      expect(report.motionFidelity).toEqual(fake);
      expect(report.evidence).toHaveLength(control.evidence.length + 1);
      expect(report.evidence.slice(0, control.evidence.length)).toEqual(control.evidence);
      expect(report.evidence.at(-1)).toMatch(/^motion fidelity: comparable/);
      expect(report.overall).toBe(control.overall);
      expect(report.verdict).toBe(control.verdict);
      expect(report.motion).toEqual(control.motion);
      expect(report.bands).toEqual(control.bands);
    });

    it("a failing motionFidelity check degrades to inconclusive and keeps legacy verdict", async () => {
      const control = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in control).toBe(false);
      if ("error" in control) return;

      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => {
          throw new Error("boom at https://secret.test/path?token=abc123#frag");
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.overall).toBe(control.overall);
      expect(report.verdict).toBe(control.verdict);
      expect(report.bands).toEqual(control.bands);
      expect(report.motion).toEqual(control.motion);
      expect(report.evidence.slice(0, control.evidence.length)).toEqual(control.evidence);
      expect(report.evidence.at(-1)).toMatch(/^motion fidelity: inconclusive \(/);
      expect(report.motionFidelity).toBeDefined();
      const mf = report.motionFidelity!;
      expect(mf.status).toBe("inconclusive");
      expect(mf.deltas).toEqual([]);
      expect(mf.metrics.triggerRange).toEqual({ meanPx: null, maxPx: null, score: null });
      expect(mf.metrics.trajectory).toEqual({
        rms: null,
        max: null,
        velocityCorrelation: null,
        score: null,
      });
      expect(mf.metrics.placement).toMatchObject({ missing: 0, extra: 0 });
      expect(mf.metrics.visual).toBeNull();
      expect(mf.error).toContain("boom at https://secret.test/path");
      expect(mf.error).not.toContain("abc123");
      expect(mf.error).not.toContain("frag");
      expect(report.evidence.at(-1)).not.toContain("abc123");
    });

    it("preserves visual-track, text-animation and scene metrics/deltas through normalization", async () => {
      const raw: MotionFidelityResult = {
        ...fakeMotionFidelity(),
        metrics: {
          ...fakeMotionFidelity().metrics,
          visualTracks: {
            matched: 1,
            missing: 1,
            extra: 0,
            rendererMatches: 1,
            frameSimilarity: 0.75,
            maxFrameDelta: 0.1,
          },
          textAnimations: {
            matched: 1,
            missing: 0,
            extra: 1,
            kindMatches: 1,
            finalMatches: 0,
            sequenceSimilarity: 0.5,
          },
          scenes: {
            matched: 1,
            missing: 1,
            extra: 0,
            labelMatches: 1,
            timingDeltaMs: 40,
            timingDeltaPx: 0,
          },
        },
        deltas: [
          { kind: "visual-track", selector: "#fx", severity: 0.9, reference: 1, build: 0, detail: "visual track missing from build" },
          { kind: "text-animation", selector: "#counter", severity: 0.5, reference: "counter", build: "scramble", detail: "text animation kind differs" },
          { kind: "scene", selector: null, severity: 0.4, reference: "load", build: "route-transition", detail: "scene label differs" },
        ],
      };
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => raw,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const mf = report.motionFidelity!;
      expect(mf.metrics.visualTracks).toEqual(raw.metrics.visualTracks);
      expect(mf.metrics.textAnimations).toEqual(raw.metrics.textAnimations);
      expect(mf.metrics.scenes).toEqual(raw.metrics.scenes);
      expect(mf.deltas.map((d) => d.kind)).toEqual(["visual-track", "text-animation", "scene"]);
      expect(report.overall).toBe((await verifyBuild({ ...common, ...offlineEvidence }) as any).overall);
    });

    it("malformed injected motionFidelity results degrade to a well-formed inconclusive block", async () => {
      const control = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in control).toBe(false);
      if ("error" in control) return;
      const malformed: unknown[] = [
        null,
        { status: "great" },
        { ...fakeMotionFidelity(), metrics: null },
        { ...fakeMotionFidelity(), deltas: "nope" },
        { ...fakeMotionFidelity(), aligned: { scrollSamples: 1 } },
        { ...fakeMotionFidelity(), limitations: "nope" },
      ];
      for (const bad of malformed) {
        const report = await verifyBuild({
          ...common,
          motionFidelity: true,
          motionFidelityFn: async () => bad as MotionFidelityResult,
          ...offlineEvidence,
        });
        expect("error" in report).toBe(false);
        if ("error" in report) return;
        expect(report.overall).toBe(control.overall);
        expect(report.verdict).toBe(control.verdict);
        expect(report.evidence.slice(0, control.evidence.length)).toEqual(control.evidence);
        expect(report.evidence.at(-1)).toMatch(/^motion fidelity: inconclusive \(/);
        const mf = report.motionFidelity!;
        expect(mf.status).toBe("inconclusive");
        expect(mf.deltas).toEqual([]);
        expect(mf.limitations.length).toBeGreaterThan(0);
        expect(mf.aligned).toEqual({
          scrollSamples: 0,
          timeSamples: 0,
          interactionSteps: 0,
          viewport: "unknown",
        });
      }
    });

    it("bounds injected motionFidelity fields, clamps severity and truncates counts", async () => {
      const longCredential = (path: string) =>
        `https://user:s3cr3t@host.test/${path}?token=abc123#frag${"x".repeat(400)}`;
      const raw = {
        ...fakeMotionFidelity(),
        status: "comparable",
        deltas: [
          {
            kind: "trajectory",
            selector: longCredential("selector"),
            severity: 9,
            reference: longCredential("reference"),
            build: longCredential("build"),
            detail: `detail ${longCredential("detail")} ${"d".repeat(400)}`,
          },
          {
            kind: "trigger-range",
            selector: "#short",
            severity: -3,
            reference: "0..1",
            build: "0..2",
            detail: "short detail",
          },
        ],
        aligned: {
          scrollSamples: 3.7,
          timeSamples: 2.2,
          interactionSteps: 1.9,
          viewport: longCredential("viewport"),
        },
        limitations: Array.from({ length: 40 }, (_, i) =>
          i % 2 === 0 ? `limitation ${i} ${longCredential("lim")}` : "",
        ),
      };
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => raw as unknown as MotionFidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const mf = report.motionFidelity!;
      expect(mf.deltas).toHaveLength(2);
      expect(mf.deltas.map((d) => d.severity)).toEqual([1, 0]);
      for (const delta of mf.deltas) {
        if (delta.selector !== null) expect(delta.selector.length).toBeLessThanOrEqual(200);
        if (typeof delta.reference === "string") {
          expect(delta.reference.length).toBeLessThanOrEqual(160);
        }
        if (typeof delta.build === "string") {
          expect(delta.build.length).toBeLessThanOrEqual(160);
        }
        expect(delta.detail.length).toBeLessThanOrEqual(300);
      }
      expect(mf.aligned).toMatchObject({
        scrollSamples: 3,
        timeSamples: 2,
        interactionSteps: 1,
      });
      expect(Number.isInteger(mf.aligned.scrollSamples)).toBe(true);
      expect(Number.isInteger(mf.aligned.timeSamples)).toBe(true);
      expect(Number.isInteger(mf.aligned.interactionSteps)).toBe(true);
      expect(mf.aligned.viewport.length).toBeLessThanOrEqual(120);
      expect(mf.limitations.length).toBeLessThanOrEqual(30);
      expect(mf.limitations.length).toBeGreaterThan(0);
      for (const limitation of mf.limitations) {
        expect(limitation.length).toBeGreaterThan(0);
        expect(limitation.length).toBeLessThanOrEqual(300);
      }
      const serialized = JSON.stringify(report);
      for (const secret of ["s3cr3t", "abc123", "frag", "user:"]) {
        expect(serialized).not.toContain(secret);
      }
    });

    it("redacts long secrets in motionFidelity deltas and limitations before clipping", async () => {
      const secret = (tag: string) => "Authorization: Bearer " + tag.repeat(60) + tag + "_TAIL";
      const raw = {
        ...fakeMotionFidelity(),
        status: "inconclusive",
        error: "f".repeat(430) + " Basic " + "B".repeat(120) + "BASIC_TAIL",
        deltas: [
          {
            kind: "trajectory",
            selector: "#ok",
            severity: 2,
            reference: secret("R"),
            build: secret("U"),
            detail: "d".repeat(250) + " " + secret("D") + " private_key=" + "K".repeat(100) + "PRIVATE_TAIL",
          },
        ],
        limitations: Array.from({ length: 6 }, (_, i) => `lim ${i} ${secret(String.fromCharCode(65 + i))}`),
      };
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => raw as unknown as MotionFidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const mf = report.motionFidelity!;
      const serialized = JSON.stringify(mf);
      for (const secretFragment of [
        "BBBBBBBBBBBBBBBBBBBB",
        "BASIC_TAIL",
        "RRRRRRRRRRRRRRRRRRRR",
        "R_TAIL",
        "UUUUUUUUUUUUUUUUUUUU",
        "U_TAIL",
        "DDDDDDDDDDDDDDDDDDDD",
        "D_TAIL",
        "KKKKKKKKKKKKKKKKKKKK",
        "PRIVATE_TAIL",
        "AAAAAAA_TAIL",
        "FFFFFF_TAIL",
      ]) {
        expect(serialized, secretFragment).not.toContain(secretFragment);
      }
      expect(mf.error!.length).toBeLessThanOrEqual(500);
      for (const limitation of mf.limitations) expect(limitation.length).toBeLessThanOrEqual(300);
      for (const delta of mf.deltas) {
        if (typeof delta.reference === "string") expect(delta.reference.length).toBeLessThanOrEqual(160);
        if (typeof delta.build === "string") expect(delta.build.length).toBeLessThanOrEqual(160);
        expect(delta.detail.length).toBeLessThanOrEqual(300);
      }
    });

    it("redacts long secrets, headers and JSON pairs in motionFidelity errors, deltas and limitations before clipping", async () => {
      const longToken = "B".repeat(140) + "MOTION_TOKEN_TAIL";
      const raw = {
        ...fakeMotionFidelity(),
        status: "comparable",
        deltas: [
          {
            kind: "trajectory",
            selector: "#short",
            severity: 2,
            reference: `z`.repeat(120) + ` Authorization: Bearer ${longToken}`,
            build: `encryptionKey=${"E".repeat(120)}ENC_TAIL`,
            detail:
              "d".repeat(230) +
              ` private_key=${"P".repeat(100)}PRIVATE_TAIL {"token":"${"J".repeat(90)}JSON_TAIL"} Bearer short8 Basic YQ==`,
          },
        ],
        limitations: [
          `l`.repeat(240) + ` Authorization: Bearer ${longToken} accessKey=${"K".repeat(120)}ACCESS_TAIL`,
        ],
      };
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => raw as unknown as MotionFidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of [
        "MOTION_TOKEN_TAIL",
        "BBBBBBBBBBBBBBBBBBBB",
        "ENC_TAIL",
        "PRIVATE_TAIL",
        "JSON_TAIL",
        "JJJJJJJJJJ",
        "short8",
        "YQ==",
        "ACCESS_TAIL",
        "KKKKKKKKKKKK",
      ]) {
        expect(serialized, secret).not.toContain(secret);
      }
      const errorReport = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => {
          throw new Error("f".repeat(450) + ` Authorization: Bearer ${longToken}`);
        },
        ...offlineEvidence,
      });
      expect("error" in errorReport).toBe(false);
      if ("error" in errorReport) return;
      expect(errorReport.motionFidelity!.status).toBe("inconclusive");
      expect(errorReport.motionFidelity!.error!.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(errorReport)).not.toContain("MOTION_TOKEN_TAIL");
      expect(JSON.stringify(errorReport)).not.toContain("BBBBBBBBBB");
    });

    it("redacts protocol-relative, backslash and opaque-scheme payloads across motionFidelity fields and evidence", async () => {
      const raw = {
        ...fakeMotionFidelity(),
        status: "comparable",
        deltas: [
          {
            kind: "trajectory",
            selector: "//user:pass@host/x?token=SECRET",
            severity: 1,
            reference: "javascript:alert(1)",
            build: "mailto:a@b.test?subject=SECRET",
            detail:
              "detail //user:pass@host/y?token=SECRET mailto:a@b.test?subject=SECRET javascript:alert(1) \\\\user:pass@host/y2?token=SECRET",
          },
        ],
        aligned: {
          scrollSamples: 1,
          timeSamples: 1,
          interactionSteps: 0,
          viewport: "//user:pass@host/v?token=SECRET",
        },
        limitations: [
          "lim //user:pass@host/l?token=SECRET javascript:alert(1) mailto:a@b.test?subject=SECRET",
          "lim2 \\\\user:pass@host/l2?token=SECRET",
        ],
        error: "err //user:pass@host/e?token=SECRET mailto:a@b.test?subject=SECRET",
      };
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => raw as unknown as MotionFidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of ["user:pass", "SECRET", "subject=", "alert(1)"]) {
        expect(serialized, secret).not.toContain(secret);
      }
      const mf = report.motionFidelity!;
      expect(mf.deltas[0]!.selector).toBe("//host/x");
      expect(mf.deltas[0]!.reference).toBe("javascript:");
      expect(mf.deltas[0]!.build).toBe("mailto:");
      expect(mf.deltas[0]!.detail).toContain("//host/y");
      expect(mf.deltas[0]!.detail).toContain("mailto:");
      expect(mf.deltas[0]!.detail).toContain("javascript:");
      expect(mf.aligned.viewport).toBe("//host/v");
      expect(mf.error).toContain("//host/e");
      expect(report.evidence.at(-1)).not.toMatch(/user:pass|SECRET|alert\(1\)|subject=/);

      const thrown = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => {
          throw new Error(
            "boom //user:pass@host/x?token=SECRET mailto:a@b.test?subject=SECRET javascript:alert(1) \\\\user:pass@host/y?token=SECRET",
          );
        },
        ...offlineEvidence,
      });
      expect("error" in thrown).toBe(false);
      if ("error" in thrown) return;
      for (const secret of ["user:pass", "SECRET", "subject=", "alert(1)"]) {
        expect(JSON.stringify(thrown), secret).not.toContain(secret);
      }
      expect(thrown.evidence.at(-1)).not.toMatch(/user:pass|SECRET|alert\(1\)|subject=/);
    });

    it("redacts mixed-slash, slashless-scheme and nested-container secrets in motionFidelity paths", async () => {
      const long = "Q".repeat(100) + "MF_NEST_TAIL";
      const raw = {
        ...fakeMotionFidelity(),
        status: "comparable",
        deltas: [
          {
            kind: "trajectory",
            selector: "\\/user:pass@host/x?token=SECRET",
            severity: 1,
            reference: "http:user:pass@host/y?token=SECRET",
            build: "ftp:user:pass@host/z?token=SECRET",
            detail: `detail /\\user:pass@host/d?token=SECRET {"token":["${long}"]}`,
          },
        ],
        aligned: {
          scrollSamples: 1,
          timeSamples: 1,
          interactionSteps: 0,
          viewport: "https:user:pass@host/v?token=SECRET",
        },
        limitations: [`lim {"password":{"value":"${long}"}}`],
        error: "err wss:user:pass@host/e?token=SECRET",
      };
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        motionFidelityFn: async () => raw as unknown as MotionFidelityResult,
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      const serialized = JSON.stringify(report);
      for (const secret of ["user:pass", "SECRET", "MF_NEST_TAIL", "QQQQQQQQQQ", "token="]) {
        expect(serialized, secret).not.toContain(secret);
      }
      const mf = report.motionFidelity!;
      expect(mf.deltas[0]!.selector).toContain("host/x");
      expect(mf.deltas[0]!.reference).toBe("http://host/y");
      expect(mf.deltas[0]!.build).toContain("host/z");
      expect(mf.deltas[0]!.detail).toContain("[redacted]");
      expect(mf.limitations[0]).toContain("[redacted]");
      expect(report.evidence.at(-1)).not.toMatch(/user:pass|SECRET|MF_NEST_TAIL|token=/);

      const payloads: string[] = [];
      for (const depth of [5, 6, 10]) {
        payloads.push(
          `{"password":${"[".repeat(depth)}"MF_DEEP_ARR_${depth}"${"]".repeat(depth)}}`,
          `{"token":${"{".repeat(depth)}"MF_DEEP_OBJ_${depth}"${"}".repeat(depth)}}`,
        );
      }
      payloads.push(`{"password":[{"a":"}]MF_MIXED_ONE","b":['[}MF_MIXED_TWO']}]}`);
      payloads.push(`{"password":${"[".repeat(4000)}"MF_UNBALANCED_DEEP"`);
      const deepError = `failed ${payloads.join(" ")}`;
      const mfLine = motionFidelityEvidenceLine({
        ...fakeMotionFidelity(),
        status: "inconclusive",
        error: deepError,
      });
      expect(mfLine).not.toMatch(/MF_DEEP_|MF_MIXED_|MF_UNBALANCED_DEEP/);
      const mfRaw = {
        ...fakeMotionFidelity(),
        status: "comparable",
        limitations: [payloads.join(" ")],
        error: deepError,
      };
      const mfRun = () =>
        verifyBuild({
          ...common,
          motionFidelity: true,
          motionFidelityFn: async () => mfRaw as unknown as MotionFidelityResult,
          ...offlineEvidence,
        });
      const mfFirst = await mfRun();
      const mfSecond = await mfRun();
      expect("error" in mfFirst).toBe(false);
      if ("error" in mfFirst) return;
      expect(JSON.stringify(mfFirst)).not.toMatch(/MF_DEEP_|MF_MIXED_|MF_UNBALANCED_DEEP/);
      expect(JSON.stringify(mfFirst)).toBe(JSON.stringify(mfSecond));
    });

    it("omitting motionFidelity keeps the report byte-identical and never calls motionFidelityFn", async () => {
      const base = await verifyBuild({ ...common, ...offlineEvidence });
      expect("error" in base).toBe(false);
      if ("error" in base) return;
      let motionFidelityCalls = 0;
      const report = await verifyBuild({
        ...common,
        motionFidelityFn: async () => {
          motionFidelityCalls++;
          return fakeMotionFidelity();
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(motionFidelityCalls).toBe(0);
      expect("motionFidelity" in report).toBe(false);
      expect(JSON.stringify(report)).toBe(JSON.stringify(base));
      expect(Object.keys(report)).toEqual([
        "buildUrl",
        "referenceUrl",
        "bands",
        "motion",
        "overall",
        "verdict",
        "evidence",
      ]);
      expect(report.evidence.some((line) => line.startsWith("motion fidelity:"))).toBe(false);
    });

    it("forwards the client signal and marks a post-scan abort inconclusive", async () => {
      const controller = new AbortController();
      let seen: AbortSignal | undefined;
      const report = await verifyBuild({
        ...common,
        motionFidelity: true,
        signal: controller.signal,
        motionFidelityFn: async (args) => {
          seen = args.signal;
          return fakeMotionFidelity();
        },
        ...offlineEvidence,
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(seen).toBe(controller.signal);
      expect(report.motionFidelity!.status).toBe("comparable");

      const aborted = new AbortController();
      let calls = 0;
      const cancelled = await verifyBuild({
        ...common,
        motionFidelity: true,
        signal: aborted.signal,
        scrollFn: async () => {
          aborted.abort();
          return scrollCensus();
        },
        motionFidelityFn: async () => {
          calls++;
          return fakeMotionFidelity();
        },
        ...offlineEvidence,
      });
      expect("error" in cancelled).toBe(false);
      if ("error" in cancelled) return;
      expect(calls).toBe(0);
      expect(cancelled.motionFidelity!.status).toBe("inconclusive");
      expect(cancelled.motionFidelity!.error).toContain("cancelled by the client");
      expect(cancelled.verdict).toMatch(/pass|warn|fail/);
      expect(cancelled.evidence.at(-1)).toMatch(/^motion fidelity: inconclusive \(/);
    });
  });
});

describe("diffComponentTrees (D2)", () => {
  const node = (
    tag: string,
    children: ComponentNode[] = [],
    rect = { x: 0, y: 0, w: 100, h: 50 },
  ): ComponentNode => ({ tag, classes: [], rect, styles: {}, children });
  const pack = (root: ComponentNode, over: Partial<ComponentPack> = {}): ComponentPack => ({
    id: "component-pack-v1",
    url: "https://x.test",
    selector: "body",
    capturedAt: 0,
    viewport: { width: 1440, height: 900 },
    nodeCount: 0,
    root,
    fonts: [],
    colors: [],
    ...over,
  });
  const errPack = { error: "selector not found: body" };

  it("identical trees: every list empty, not incomplete", () => {
    const t = () => node("body", [node("header", [node("h1")]), node("section", [node("p")])]);
    const d = diffComponentTrees(pack(t()), pack(t()));
    expect(d.missing).toEqual([]);
    expect(d.extra).toEqual([]);
    expect(d.reordered).toEqual([]);
    expect(d.rectDrift).toEqual([]);
    expect(d.incomplete).toBe(false);
  });

  it("missing = ref-only paths, extra = build-only paths (tag+index chains)", () => {
    const ref = pack(node("body", [node("header"), node("footer")]));
    const build = pack(node("body", [node("header"), node("nav")]));
    const d = diffComponentTrees(ref, build);
    expect(d.missing).toEqual(["body/footer[0]"]);
    expect(d.extra).toEqual(["body/nav[0]"]);
    expect(d.incomplete).toBe(false);
  });

  it("same-tag sibling indices keep the chain stable across different-tag inserts", () => {
    // build inserts a div BEFORE the h1: h1 keeps its h1[0] key, only the
    // insert itself shows up as extra.
    const ref = pack(node("body", [node("h1")]));
    const build = pack(node("body", [node("div"), node("h1")]));
    const d = diffComponentTrees(ref, build);
    expect(d.missing).toEqual([]);
    expect(d.extra).toEqual(["body/div[0]"]);
    expect(d.reordered).toEqual([]);
    expect(d.rectDrift).toEqual([]);
  });

  it("reordered flags common siblings whose relative order differs", () => {
    const ref = pack(node("body", [node("header"), node("section"), node("footer")]));
    const build = pack(node("body", [node("section"), node("header"), node("footer")]));
    const d = diffComponentTrees(ref, build);
    expect(d.missing).toEqual([]);
    expect(d.extra).toEqual([]);
    // header and section swapped; footer keeps its rank
    expect(d.reordered.sort()).toEqual(["body/header[0]", "body/section[0]"]);
  });

  it("rectDrift above the floor only, dPx = L∞ of the four deltas (default floor 8)", () => {
    const ref = pack(node("body", [node("h1", [], { x: 0, y: 0, w: 600, h: 80 })]));
    const still = pack(node("body", [node("h1", [], { x: 2, y: 3, w: 604, h: 84 })]));
    expect(diffComponentTrees(ref, still).rectDrift).toEqual([]); // max 4 ≤ 8
    const moved = pack(node("body", [node("h1", [], { x: 0, y: 20.04, w: 600, h: 80 })]));
    expect(diffComponentTrees(ref, moved).rectDrift).toEqual([{ path: "body/h1[0]", dPx: 20 }]);
    // explicit floor raises the bar over the default
    expect(diffComponentTrees(ref, moved, { rectDriftPx: 25 }).rectDrift).toEqual([]);
  });

  it("bounds every list at 40 first-wins and marks the truncation incomplete", () => {
    const ref = pack(node("body", Array.from({ length: 45 }, (_, i) => node(`h${(i % 6) + 1}`))));
    const build = pack(node("body"));
    const d = diffComponentTrees(ref, build);
    expect(d.missing).toHaveLength(40);
    expect(d.missing[0]).toBe("body/h1[0]");
    expect(d.incomplete).toBe(true);
  });

  it("incomplete on errored or truncated (nodeCount ≥ maxNodes) scans", () => {
    const t = pack(node("body", [node("header")]));
    expect(diffComponentTrees(errPack, t).incomplete).toBe(true);
    expect(diffComponentTrees(t, errPack).incomplete).toBe(true);
    // the errored side yields an empty skeleton → the healthy side's nodes
    // show up there: errored build ⇒ everything missing, errored ref ⇒ extra
    expect(diffComponentTrees(t, errPack).missing).toEqual(["body", "body/header[0]"]);
    expect(diffComponentTrees(errPack, t).extra).toEqual(["body", "body/header[0]"]);
    const truncated = pack(node("body"), { nodeCount: 1200 });
    expect(diffComponentTrees(truncated, t, { maxNodes: 1200 }).incomplete).toBe(true);
    // exactly one under the cap is NOT truncation
    expect(diffComponentTrees(pack(node("body"), { nodeCount: 1199 }), t, { maxNodes: 1200 }).incomplete).toBe(false);
  });
});

describe("compact census helpers (C3)", () => {
  const census = (): ScrollCensus => ({
    url: "https://x.test",
    capturedAt: 1700000000000,
    counts: {
      "gsap-scrolltrigger": 1,
      "css-scroll-timeline": 0,
      "css-view-timeline": 0,
      "data-attr": 0,
      "css-keyframe": 1,
      smil: 1,
      unknown: 0,
    },
    anims: [
      {
        selector: "a", tag: "a", props: ["transform", "opacity"], durationMs: 400,
        delayMs: null, easing: "power2.out", trigger: "gsap-scrolltrigger",
        scrub: true, pin: false, svgStroke: false,
        keyframes: [{ offset: 0, props: { transform: "none" } }],
      },
      {
        selector: "b", tag: "b", props: ["opacity"], durationMs: null,
        delayMs: null, easing: null, trigger: "css-keyframe",
        scrub: false, pin: true, svgStroke: false,
      },
    ],
    svgStrokes: ["#pulse"],
    nativeScrollTimelines: 2,
    gsapTriggers: [
      { selector: "a", scrub: true, pin: false, startPx: 0, endPx: 800, progress: 0.25, vars: { stagger: "0.09" } },
    ],
    gsapRegistryCount: 1,
    scrubCurves: [{ selector: "a", startPx: 0, endPx: 800, steps: [{ scrollY: 0, progress: 0, transform: null }] }],
    reducedMotion: false,
  });

  it("scroll diet: numerics/counts/svg strokes/trigger numerics stay, detail drops", () => {
    const c = compactScrollCensus(census());
    expect(c.counts["gsap-scrolltrigger"]).toBe(1);
    expect(c.gsapRegistryCount).toBe(1);
    expect(c.nativeScrollTimelines).toBe(2);
    expect(c.svgStrokes).toEqual(["#pulse"]);
    expect(c.gsapTriggers).toEqual([
      { selector: "a", scrub: true, pin: false, startPx: 0, endPx: 800, progress: 0.25 },
    ]);
    expect(c.animCount).toBe(2);
    expect(c.scrubCount).toBe(1);
    expect(c.pinCount).toBe(1);
    expect(c.scrubCurveCount).toBe(1);
    expect(c.reducedMotion).toBe(false);
    // Purity + no heavy payloads leak through.
    expect(c as unknown as Record<string, unknown>).not.toHaveProperty("anims");
    expect(c as unknown as Record<string, unknown>).not.toHaveProperty("scrubCurves");
    expect(c.gsapTriggers[0]).not.toHaveProperty("vars");
    expect(compactScrollCensus(census())).toEqual(c);
  });

  it("scroll diet keeps the acquisition disclosure when present", () => {
    const withAcq = {
      ...census(),
      acquisition: {
        waitStrategy: "networkidle" as const,
        settleMs: 3000,
        postScrollMs: 500,
        capturedAt: 1_793_537_000_000,
        documentHeight: 5000,
        animationCount: 2,
        gsapRegistryCount: 1,
        stable: false,
      },
    };
    const c = compactScrollCensus(withAcq);
    expect(c.acquisition).toEqual(withAcq.acquisition);
    expect(compactScrollCensus(census())).not.toHaveProperty("acquisition");
  });

  it("scroll diet is total: drops keyframes, scrubCurves, per-anim props", () => {
    const c = compactScrollCensus(census()) as unknown as Record<string, unknown>;
    expect(JSON.stringify(c)).not.toContain("keyframes");
    expect(JSON.stringify(c)).not.toContain('"steps"');
    expect(JSON.stringify(c)).not.toContain("power2.out");
  });

  it("hover diet: counts + selectors stay, sample bodies drop, note passes through", () => {
    const hover = (): HoverCensus => ({
      url: "https://x.test",
      capturedAt: 0,
      hoverRuleCount: 7,
      candidates: 3,
      samples: [
        { selector: "a.cta", changedProps: ["transform"], transitionMs: 150, easing: "cubic-bezier(0, 0, 0.2, 1)" },
        { selector: "nav li", changedProps: ["color"], transitionMs: 200, easing: "linear" },
      ],
      note: "touch-only context — hover interactions skipped",
      reducedMotion: false,
    });
    const c = compactHoverCensus(hover());
    expect(c.hoverRuleCount).toBe(7);
    expect(c.candidates).toBe(3);
    expect(c.sampleCount).toBe(2);
    expect(c.sampleSelectors).toEqual(["a.cta", "nav li"]);
    expect(c.note).toBe("touch-only context — hover interactions skipped");
    expect(c as unknown as Record<string, unknown>).not.toHaveProperty("samples");
    expect(compactHoverCensus(hover())).toEqual(c);
    // Purity: the input census is not mutated.
    expect(hover().samples).toHaveLength(2);
  });
});

describe("verifyBuild scene3d network guard", () => {
  const scene3d = {
    referenceCaptureId: "scene-mg2k3j4p-0123abcd",
    buildSelector: "#scene",
  };
  const sceneResult = () => ({
    status: "comparable" as const,
    verdict: "within-tolerance" as const,
    requested: 1,
    compared: 1,
    checkpoints: [],
    coverage: { status: "complete" as const, collected: 1, excluded: 0, limitations: [] },
    limitations: [],
  });

  const fixtureStructure = (): PageStructure => ({
    url: "https://fixture.test",
    title: "Fixture",
    totalHeight: 1000,
    bands: [
      { index: 0, tag: "section", label: "hero", background: "#000000", offsetTop: 0, height: 1000, textStart: "" },
    ],
  });
  const fixtureCensus = (): ScrollCensus => ({
    url: "https://fixture.test",
    capturedAt: 0,
    counts: {
      "gsap-scrolltrigger": 0,
      "css-scroll-timeline": 0,
      "css-view-timeline": 0,
      "data-attr": 0,
      "css-keyframe": 0,
      smil: 0,
      unknown: 0,
    },
    anims: [],
    svgStrokes: [],
    nativeScrollTimelines: 0,
    reducedMotion: false,
  });
  const fixtureHover = (): HoverCensus => ({
    url: "https://fixture.test",
    capturedAt: 0,
    hoverRuleCount: 0,
    candidates: 0,
    samples: [],
    reducedMotion: false,
  });

  const listen = async (
    handler: Parameters<typeof createServer>[0],
  ): Promise<{ server: ReturnType<typeof createServer>; origin: string }> => {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no fixture port");
    return { server, origin: `http://127.0.0.1:${address.port}` };
  };
  const close = (server: ReturnType<typeof createServer>) =>
    new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );

  it("makes zero requests to a loopback reference/build and still returns a report", async () => {
    let httpRequests = 0;
    const { server, origin } = await listen((_req, res) => {
      httpRequests++;
      res.end("<!doctype html><title>fixture</title>");
    });
    try {
      const calls = { dns: 0, browser: 0, fetch: 0, perf: 0, rules: 0, scene: 0 };
      const report = await verifyBuild({
        buildUrl: `${origin}/build`,
        referenceUrl: `${origin}/reference`,
        domDiff: true,
        scene3d,
        resolveHost: async () => {
          calls.dns++;
          return ["127.0.0.1"];
        },
        // The defaults are used on purpose: any browser acquisition asks this
        // loader first, so a zero counter proves none was attempted.
        loader: async () => {
          calls.browser++;
          throw new Error("browser must not launch");
        },
        fetchFn: (async () => {
          calls.fetch++;
          return { ok: true, status: 200, text: async () => "" };
        }) as unknown as typeof fetch,
        perfFn: async () => {
          calls.perf++;
          return { error: "must not run" };
        },
        rulesFn: () => {
          calls.rules++;
          return [];
        },
        sceneFn: async () => {
          calls.scene++;
          return sceneResult();
        },
      });

      expect(httpRequests).toBe(0);
      expect(calls).toEqual({ dns: 1, browser: 0, fetch: 0, perf: 0, rules: 0, scene: 0 });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      // The legacy-shaped report still returns, but certifies nothing.
      expect(report.bands.score).toBe(0);
      expect(report.motion.score).toBe(0);
      expect(report.verdict).toBe("fail");
      expect(report.evidence.join(" ")).toContain("not acquired");
      expect(report.scene3d?.status).toBe("inconclusive");
      expect(report.scene3d?.limitations.join(" ")).toMatch(/public addresses|loopback|private|reserved/);
      expect(Object.keys(report)).not.toContain("fidelity");
    } finally {
      await close(server);
    }
  });

  it("includes an inconclusive fidelity block when the scene guard refuses a private URL", async () => {
    const { server, origin } = await listen((_req, res) => {
      res.end("must not be reached");
    });
    try {
      let fidelityCalls = 0;
      const report = await verifyBuild({
        buildUrl: `${origin}/build`,
        referenceUrl: `${origin}/reference`,
        scene3d,
        fidelity: true,
        fidelityFn: async () => {
          fidelityCalls++;
          throw new Error("fidelityFn must not run after guard refusal");
        },
        resolveHost: async () => ["127.0.0.1"],
      });
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(fidelityCalls).toBe(0);
      expect(report.scene3d?.status).toBe("inconclusive");
      expect(report.fidelity).toBeDefined();
      const f = report.fidelity!;
      expect(f.status).toBe("inconclusive");
      expect(Object.values(f.metrics).every((v) => v === null)).toBe(true);
      expect(f.counts).toEqual({
        referenceBlocks: 0,
        buildBlocks: 0,
        matched: 0,
        refOnly: 0,
        buildOnly: 0,
        truncated: false,
      });
      expect(f.deltas).toEqual([]);
      expect(f.pixel).toBeNull();
      expect(f.error).toMatch(/public addresses|not http/);
      expect(f.limitations[0]).toBe(f.error);
      const line = report.evidence.at(-1)!;
      expect(line).toBe(fidelityEvidenceLine(f));
      expect(line).toMatch(/^fidelity: inconclusive \(/);
      expect(line).toContain("public addresses");
    } finally {
      await close(server);
    }
  });

  it("keeps the fixture path working through the same guard with a test-only origin allowance", async () => {
    let httpRequests = 0;
    let servedHtml = "";
    const { server, origin } = await listen((_req, res) => {
      httpRequests++;
      servedHtml = "<!doctype html><html><body>fixture page</body></html>";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(servedHtml);
    });
    try {
      let rulesHtml = "";
      let sceneGuardSeen = false;
      const calls = { structure: 0, scroll: 0, hover: 0, perf: 0, rules: 0, scene: 0 };
      const report = await verifyBuild({
        buildUrl: `${origin}/build`,
        referenceUrl: `${origin}/reference`,
        domDiff: true,
        scene3d,
        allowPrivateOrigins: [origin],
        resolveHost: async () => ["127.0.0.1"],
        structureFn: async () => {
          calls.structure++;
          return fixtureStructure();
        },
        scrollFn: async () => {
          calls.scroll++;
          return fixtureCensus();
        },
        hoverFn: async () => {
          calls.hover++;
          return fixtureHover();
        },
        // The domDiff pair is evidence-only and skipped here to keep the
        // fixture assertion to the guarded raw-HTML GET.
        componentFn: async () => ({ error: "not needed for this fixture" }),
        perfFn: async () => {
          calls.perf++;
          return {
            seconds: 6,
            frames: 360,
            fps: 58,
            droppedFrames: 0,
            worstFrameMs: 16,
            longTaskCount: 0,
            longTaskMaxMs: 0,
            longAnimationFrameCount: 0,
            longAnimationFrameMaxBlockingMs: 0,
            layoutThrashCount: 0,
            measureBeforeCompositeCount: 0,
            layoutReads: 0,
            styleWrites: 0,
            scrollListeners: [],
            animationsAtEnd: 0,
            chromePath: "fake-chrome",
          };
        },
        rulesFn: ({ html }) => {
          calls.rules++;
          rulesHtml = html;
          return [];
        },
        sceneFn: async (sceneArgs) => {
          calls.scene++;
          sceneGuardSeen = Boolean(sceneArgs.networkGuard);
          return sceneResult();
        },
      });

      expect(httpRequests).toBe(1);
      expect(servedHtml).toContain("fixture page");
      expect(rulesHtml).toBe(servedHtml);
      expect(calls.structure).toBe(2);
      expect(calls.scroll).toBe(2);
      expect(calls.hover).toBe(2);
      expect(calls.perf).toBe(1);
      expect(calls.rules).toBe(1);
      expect(calls.scene).toBe(1);
      expect(sceneGuardSeen).toBe(true);
      expect("error" in report).toBe(false);
      if ("error" in report) return;
      expect(report.evidence).toContain("anti-patterns: 0");
      expect(report.scene3d?.status).toBe("comparable");
      expect(report.verdict).toMatch(/pass|warn|fail/);
    } finally {
      await close(server);
    }
  });

  it("launches default browser acquisitions behind the shared guard proxy", async () => {
    const launches: Array<{ proxy?: { server?: string; bypass?: string } }> = [];
    const report = await verifyBuild({
      buildUrl: "https://build.test/",
      referenceUrl: "https://ref.test/",
      scene3d,
      resolveHost: async () => ["93.184.216.34"],
      // Structure scans are the first acquisition; recording the launch and
      // failing there keeps this test to the wiring claim.
      loader: async () => ({
        chromium: {
          launch: async (options: { proxy?: { server?: string; bypass?: string } }) => {
            launches.push(options);
            throw new Error("stop after recording the launch");
          },
        },
      }),
      fetchFn: (async () => ({ ok: true, status: 200, text: async () => "" })) as unknown as typeof fetch,
      perfFn: async () => ({ error: "not reached" }),
      rulesFn: () => [],
    });

    expect("error" in report).toBe(true);
    expect(launches.length).toBeGreaterThan(0);
    for (const options of launches) {
      expect(options.proxy?.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(options.proxy?.bypass).toBe("<-loopback>");
    }
  });

  it("refuses a redirect hop to a loopback origin outside the allowance", async () => {
    let blockedRequests = 0;
    const blocked = await listen((_req, res) => {
      blockedRequests++;
      res.end("must not be reached");
    });
    let redirectRequests = 0;
    const source = await listen((_req, res) => {
      redirectRequests++;
      res.writeHead(302, { location: `${blocked.origin}/private` });
      res.end();
    });
    try {
      const guard = await createSceneNetworkGuard({
        allowPrivateOrigins: [source.origin],
        resolveHost: async () => ["127.0.0.1"],
      });
      if ("error" in guard) throw new Error(guard.error);
      try {
        const result = await fetchSceneHtml(guard.gate, `${source.origin}/start`);
        expect(typeof result).not.toBe("string");
        if (typeof result !== "string") {
          expect(result.error).toMatch(/loopback|private|reserved|refusing/);
        }
        expect(redirectRequests).toBe(1);
        expect(blockedRequests).toBe(0);
      } finally {
        await guard.close();
      }
    } finally {
      await close(source.server);
      await close(blocked.server);
    }
  });

  it("aborts a trickled HTML response at the absolute deadline", async () => {
    let writes = 0;
    const { server, origin } = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      // One byte every 40ms: each gap is below the inactivity timeout, but the
      // full body takes ~320ms, far past the 60ms budget.
      const timer = setInterval(() => {
        writes++;
        res.write("x");
        if (writes >= 8) {
          clearInterval(timer);
          res.end();
        }
      }, 40);
      res.on("close", () => clearInterval(timer));
    });
    try {
      const guard = await createSceneNetworkGuard({
        allowPrivateOrigins: [origin],
        resolveHost: async () => ["127.0.0.1"],
      });
      if ("error" in guard) throw new Error(guard.error);
      try {
        const started = Date.now();
        const result = await fetchSceneHtml(guard.gate, `${origin}/trickle`, {
          timeoutMs: 60,
        });
        const elapsed = Date.now() - started;
        expect(typeof result).not.toBe("string");
        if (typeof result !== "string") expect(result.error).toMatch(/timed out|deadline/);
        // A successful read would take ~320ms and return "xxxxxxxx".
        expect(elapsed).toBeLessThan(300);
        expect(writes).toBeLessThan(8);
      } finally {
        await guard.close();
      }
    } finally {
      await close(server);
    }
  });

  it("returns the cancellation error before any acquisition when already aborted", async () => {
    const calls = { structure: 0, dns: 0, scene: 0 };
    const report = await verifyBuild({
      buildUrl: "https://build.test/",
      referenceUrl: "https://ref.test/",
      scene3d,
      signal: AbortSignal.abort(),
      resolveHost: async () => {
        calls.dns += 1;
        return ["93.184.216.34"];
      },
      structureFn: async () => {
        calls.structure += 1;
        return fixtureStructure();
      },
      sceneFn: async () => {
        calls.scene += 1;
        return sceneResult();
      },
    });
    expect(report).toEqual({ error: "Verification cancelled by the client." });
    expect(calls).toEqual({ structure: 0, dns: 0, scene: 0 });
  });

  it("forwards the signal so a post-scan abort leaves only the scene gate inconclusive", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const report = await verifyBuild({
      buildUrl: "https://build.test/",
      referenceUrl: "https://ref.test/",
      scene3d,
      signal: controller.signal,
      resolveHost: async () => ["93.184.216.34"],
      // Reaching the loader would mean an acquisition outlived the abort.
      loader: async () => {
        throw new Error("browser must not launch after cancellation");
      },
      structureFn: async () => fixtureStructure(),
      scrollFn: async () => {
        controller.abort();
        return fixtureCensus();
      },
      hoverFn: async () => fixtureHover(),
      fetchFn: (async () => ({ ok: true, status: 200, text: async () => "" })) as unknown as typeof fetch,
      perfFn: async () => ({ error: "not measured" }),
      rulesFn: () => [],
      sceneFn: (sceneArgs) => {
        seen = sceneArgs.signal;
        return verifyScene3d(sceneArgs);
      },
    });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    expect(seen).toBe(controller.signal);
    // The legacy score stays a score; only the 3D gate reports the cancel.
    expect(report.verdict).toMatch(/pass|warn|fail/);
    expect(report.scene3d?.status).toBe("inconclusive");
    expect(report.scene3d?.limitations.join(" ")).toContain("cancelled by the client");
  });
});
