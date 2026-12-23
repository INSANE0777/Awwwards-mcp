import { describe, expect, it } from "vitest";
import {
  MOTION_EVIDENCE_LIMITS,
  type MotionTrackEvidence,
} from "../src/motion-evidence.js";
import {
  buildMotionEvidenceGraph,
  legacyKeyframesFromTrack,
} from "../src/motion-graph.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

describe("buildMotionEvidenceGraph", () => {
  it("maps scroll/runtime evidence to triggers/tracks with exact channels and provenance", () => {
    const { graph } = buildMotionEvidenceGraph({ scroll: scrollRaw(), runtime: {
      waapi: [], gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
      opaque: { crossOriginIframes: 1, workers: 1, offscreenCanvases: 0 }, truncated: false, limitations: ["opaque frame"],
    } });
    expect(graph.triggers[0]).toMatchObject({ kind: "scroll-scrub", mechanism: "gsap-scrolltrigger", provenance: "gsap-registry", confidence: 0.95 });
    expect(graph.triggers[0]!.range).toMatchObject({ startPx: 100, endPx: 900, scrub: true, pin: false });
    expect(graph.triggers[0]!.range?.snap?.points).toEqual([0, 0.5, 1]);
    expect(graph.tracks[0]!.channels[0]).toMatchObject({ property: "opacity", provenance: "gsap-registry" });
    expect(graph.tracks[0]!.channels[0]!.keyframes[0]).toMatchObject({ offset: 0, value: "0" });
    expect(graph.gaps).toEqual(expect.arrayContaining(["cross-origin-frame", "worker-canvas"]));
    expect(legacyKeyframesFromTrack(graph.tracks[0]!, 6).length).toBeLessThanOrEqual(6);
    expect(graph.limitations.join(" ")).toContain("opaque frame");
  });

  it("keeps easing/duration honest and never fabricates default easing", () => {
    const raw = scrollRaw();
    raw.tracks[0]!.provenance = "observed-time-series";
    raw.tracks[0]!.mechanism = "css-scroll-timeline";
    const { graph } = buildMotionEvidenceGraph({ scroll: raw });
    const track = graph.tracks[0]!;
    expect(track.timing.durationMs).toBeNull();
    expect(track.gaps).toContain("unmeasured-duration");
    expect(track.timing.easing.source).not.toBe("exact");
    expect(track.timing.easing.source).not.toBe("default");
    if (track.timing.easing.source === "unknown") {
      expect(track.gaps).toContain("unmeasured-easing");
    }

    const { graph: exact } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [{
          selector: "html>body>div:nth-of-type(1)", tag: "div", animationName: null,
          keyframes: [
            { offset: 0, easing: "ease-out", props: { opacity: "0" } },
            { offset: 1, easing: "ease-out", props: { opacity: "1" } },
          ],
          timing: { durationMs: 400, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "power2.out" },
          timeline: "document", timelineRange: null, pseudoElement: null, playState: "running",
        }],
        gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const waapi = exact.tracks.find((t) => t.provenance === "runtime-api")!;
    expect(waapi.timing.durationMs).toBe(400);
    expect(waapi.timing.easing).toMatchObject({ raw: "power2.out", normalized: "power2.out", source: "exact" });
    expect(waapi.gaps).not.toContain("unmeasured-duration");
    expect(waapi.gaps).not.toContain("unmeasured-easing");

    const { graph: missing } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [{
          selector: "html>body>div:nth-of-type(2)", tag: "div", animationName: null,
          keyframes: [{ offset: 0, easing: null, props: { opacity: "0" } }],
          timing: { durationMs: null, delayMs: null, iterations: null, direction: null, fill: null, easing: null },
          timeline: "document", timelineRange: null, pseudoElement: null, playState: null,
        }],
        gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const blank = missing.tracks.find((t) => t.selector.includes("div:nth-of-type(2)"))!;
    expect(blank.timing.durationMs).toBeNull();
    expect(blank.timing.easing.source).toBe("unknown");
    expect(blank.gaps).toEqual(expect.arrayContaining(["unmeasured-easing", "unmeasured-duration"]));
  });

  it("promotes a uniform non-linear keyframe easing when WAAPI timing easing is linear", () => {
    const base = {
      gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
      opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
    };
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        ...base,
        waapi: [
          {
            selector: "html>body>div:nth-of-type(1)", tag: "div", animationName: "curtain",
            keyframes: [
              { offset: 0, easing: "ease-out", props: { opacity: "1", backgroundColor: "rgb(1, 2, 3)" } },
              { offset: 0.6, easing: "ease-out", props: { opacity: "1" } },
              { offset: 1, easing: "ease-out", props: { opacity: "0", backgroundColor: "rgb(4, 5, 6)" } },
            ],
            timing: { durationMs: 900, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "linear" },
            timeline: "document", timelineRange: null, pseudoElement: null, playState: null,
          },
          {
            selector: "html>body>div:nth-of-type(2)", tag: "div", animationName: "mixed",
            keyframes: [
              { offset: 0, easing: "ease-in", props: { opacity: "0" } },
              { offset: 1, easing: "ease-out", props: { opacity: "1" } },
            ],
            timing: { durationMs: 400, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "linear" },
            timeline: "document", timelineRange: null, pseudoElement: null, playState: null,
          },
        ],
      },
    });
    const curtain = graph.tracks.find((t) => t.selector === "html>body>div:nth-of-type(1)")!;
    expect(curtain.timing.easing).toMatchObject({ normalized: "ease-out", source: "exact" });
    const curtainTrigger = graph.triggers.find((t) => t.selector === "html>body>div:nth-of-type(1)")!;
    expect(curtainTrigger.timing.easing.normalized).toBe("ease-out");
    expect(curtainTrigger.kind).toBe("animation");
    expect(curtainTrigger.range).toBeNull();
    const mixed = graph.tracks.find((t) => t.selector === "html>body>div:nth-of-type(2)")!;
    expect(mixed.timing.easing).toMatchObject({ normalized: "linear", source: "exact" });
  });

  it("preserves populated scroll keyframes when merging empty higher-provenance GSAP channels", () => {
    const scroll = scrollRaw();
    scroll.tracks[0]!.provenance = "observed-time-series";
    scroll.tracks[0]!.mechanism = "css-scroll-timeline";
    scroll.tracks[0]!.channels = [
      { property: "opacity", samples: [{ y: 100, value: "0.2" }, { y: 500, value: "0.8" }, { y: 900, value: "1" }] },
    ];
    const childSelector = scroll.tracks[0]!.selector;
    const { graph } = buildMotionEvidenceGraph({
      scroll,
      runtime: {
        waapi: [],
        gsap: [{
          selector: childSelector, scrub: true, pin: false, startPx: 100, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: null, timelinePositionMs: 0,
          children: [
            { selector: childSelector, startTimeMs: 0, durationMs: 600, ease: "power2.out", staggerMs: null, props: ["opacity", "x"] },
          ],
          vars: { ease: "power2.out" },
        }],
        io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const track = graph.tracks.find((t) => t.selector === childSelector)!;
    const opacity = track.channels.find((c) => c.property === "opacity")!;
    expect(opacity.keyframes.length).toBeGreaterThanOrEqual(2);
    expect(opacity.keyframes[0]).toMatchObject({ offset: 0, value: "0.2" });
    expect(opacity.keyframes[opacity.keyframes.length - 1]).toMatchObject({ offset: 1, value: "1" });
    expect(track.provenance).toBe("gsap-registry");
    expect(track.timing.durationMs).toBe(600);
    expect(track.timing.easing.normalized).toBe("power2.out");
    // Existing empty channel + later lower-provenance populated channel still gains keyframes.
    const { graph: reversed } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [{
          selector: childSelector, tag: "div", animationName: null,
          keyframes: [
            { offset: 0, easing: "linear", props: { opacity: "0" } },
            { offset: 1, easing: "linear", props: { opacity: "1" } },
          ],
          timing: { durationMs: 300, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "linear" },
          timeline: "document", timelineRange: null, pseudoElement: null, playState: "running",
        }],
        gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
      cdp: [{ id: "a1", kind: "started", type: "WebAnimation", name: null, playState: "running", currentTimeMs: 0, durationMs: 500, easing: "linear", targetSelector: childSelector }],
    });
    const reversedTrack = reversed.tracks.find((t) => t.selector === childSelector)!;
    const reversedOpacity = reversedTrack.channels.find((c) => c.property === "opacity")!;
    expect(reversedOpacity.keyframes.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps GSAP child offsets relative to the timeline root and does not leak staggerMs to non-stagger children", () => {
    const emptyRuntime = {
      waapi: [], gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
      opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
    };
    const children = [
      { selector: "html>body>section", startTimeMs: 539, durationMs: 600, ease: "power2.out", staggerMs: null, props: ["opacity"] },
      { selector: "html>body>section>div:nth-of-type(1)", startTimeMs: 589, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["clipPath"] },
      { selector: "html>body>section>div:nth-of-type(2)>div:nth-of-type(1)", startTimeMs: 639, durationMs: 690, ease: "power2.out", staggerMs: 80, props: ["opacity", "y"] },
    ];
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        ...emptyRuntime,
        gsap: [{
          selector: "html>body>section", scrub: false, pin: false, startPx: 360, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: null, timelinePositionMs: 539,
          children, vars: { ease: "power2.out" },
        }],
      },
    });
    const bySelector = (selector: string) => graph.tracks.find((track) => track.selector === selector)!;
    expect(bySelector("html>body>section").timelinePositionMs).toBe(0);
    expect(bySelector("html>body>section>div:nth-of-type(1)").timelinePositionMs).toBe(50);
    const tile = bySelector("html>body>section>div:nth-of-type(2)>div:nth-of-type(1)");
    expect(tile.timelinePositionMs).toBe(100);
    expect(tile.staggerIndex).toBe(0);
    expect(tile.timing.staggerMs).toBe(80);
    for (const selector of ["html>body>section", "html>body>section>div:nth-of-type(1)"]) {
      const track = bySelector(selector);
      expect(track.timing.staggerMs).toBeNull();
      expect(track.staggerGroup).toBeUndefined();
      expect(track.staggerIndex).toBeUndefined();
    }
    const trigger = graph.triggers.find((t) => t.selector === "html>body>section")!;
    expect(trigger.timelinePositionMs).toBe(0);

    // Relative child startTimes (typical live capture) are preserved even when
    // the root record carries a non-zero global startTime.
    const relative = buildMotionEvidenceGraph({
      runtime: {
        ...emptyRuntime,
        gsap: [{
          selector: "html>body>section", scrub: false, pin: false, startPx: 360, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: null, timelinePositionMs: 545,
          children: [
            { selector: "html>body>section", startTimeMs: 0, durationMs: 600, ease: "power2.out", staggerMs: null, props: ["opacity"] },
            { selector: "html>body>section>div:nth-of-type(1)", startTimeMs: 50, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["clipPath"] },
          ],
          vars: { ease: "power2.out" },
        }],
      },
    }).graph;
    const relativeTracks = relative.tracks;
    expect(relativeTracks.find((track) => track.selector === "html>body>section")!.timelinePositionMs).toBe(0);
    expect(relativeTracks.find((track) => track.selector === "html>body>section>div:nth-of-type(1)")!.timelinePositionMs).toBe(50);

    // A relative timeline whose first child starts at/after the root
    // timelinePositionMs must keep its local offsets (not subtract root).
    const lateRelative = buildMotionEvidenceGraph({
      runtime: {
        ...emptyRuntime,
        gsap: [{
          selector: "html>body>section", scrub: false, pin: false, startPx: 360, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: null, timelinePositionMs: 50,
          children: [
            { selector: "html>body>section>div:nth-of-type(1)", startTimeMs: 100, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["clipPath"] },
            { selector: "html>body>section>div:nth-of-type(2)", startTimeMs: 150, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["opacity"] },
          ],
          vars: { ease: "power2.out" },
        }],
      },
    }).graph;
    expect(lateRelative.tracks.find((track) => track.selector.endsWith("div:nth-of-type(1)"))!.timelinePositionMs).toBe(100);
    expect(lateRelative.tracks.find((track) => track.selector.endsWith("div:nth-of-type(2)"))!.timelinePositionMs).toBe(150);

    // The recorder's explicit relative marker wins even when local/global
    // numbers happen to look absolute.
    const markedRelative = buildMotionEvidenceGraph({
      runtime: {
        ...emptyRuntime,
        gsap: [{
          selector: "html>body>section", scrub: false, pin: false, startPx: 360, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: null, timelinePositionMs: 50,
          childrenTimeBase: "relative",
          children: [
            { selector: "html>body>section>div:nth-of-type(1)", startTimeMs: 50, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["clipPath"] },
            { selector: "html>body>section>div:nth-of-type(2)", startTimeMs: 100, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["opacity"] },
          ],
          vars: { ease: "power2.out" },
        }],
      },
    }).graph;
    expect(markedRelative.tracks.find((track) => track.selector.endsWith("div:nth-of-type(1)"))!.timelinePositionMs).toBe(50);
    expect(markedRelative.tracks.find((track) => track.selector.endsWith("div:nth-of-type(2)"))!.timelinePositionMs).toBe(100);

    // Explicitly absolute captures subtract the timeline root even when the
    // first child starts after it.
    const markedAbsolute = buildMotionEvidenceGraph({
      runtime: {
        ...emptyRuntime,
        gsap: [{
          selector: "html>body>section", scrub: false, pin: false, startPx: 360, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: null, timelinePositionMs: 539,
          childrenTimeBase: "absolute",
          children: [
            { selector: "html>body>section>div:nth-of-type(1)", startTimeMs: 589, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["clipPath"] },
            { selector: "html>body>section>div:nth-of-type(2)", startTimeMs: 639, durationMs: 500, ease: "power2.out", staggerMs: null, props: ["opacity"] },
          ],
          vars: { ease: "power2.out" },
        }],
      },
    }).graph;
    expect(markedAbsolute.tracks.find((track) => track.selector.endsWith("div:nth-of-type(1)"))!.timelinePositionMs).toBe(50);
    expect(markedAbsolute.tracks.find((track) => track.selector.endsWith("div:nth-of-type(2)"))!.timelinePositionMs).toBe(100);
  });

  it("recovers only recorded stagger targets and never overwrites another child's plan", () => {
    const section = "html>body>section";
    const own = `${section}>div:nth-of-type(1)`;
    const first = `${section}>div:nth-of-type(2)`;
    const second = `${section}>div:nth-of-type(3)`;
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [], gsap: [{
          selector: section, scrub: false, pin: false, startPx: 0, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: "tl-stagger", timelinePositionMs: 0,
          children: [
            { selector: own, targetSelectors: [own], targetCount: 1, startTimeMs: 0, durationMs: 400, ease: "power1.out", staggerMs: null, props: ["opacity"] },
            { selector: first, targetSelectors: [first, second], targetCount: 2, startTimeMs: 100, durationMs: 600, ease: "power2.out", staggerMs: 100, props: ["opacity", "y"] },
          ],
          vars: { ease: "power2.out" },
        }],
        io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const ownTrack = graph.tracks.find((t) => t.selector === own)!;
    expect(ownTrack.timing.durationMs).toBe(400);
    expect(ownTrack.timing.easing.normalized).toBe("power1.out");
    expect(ownTrack.timing.staggerMs).toBeNull();
    expect(ownTrack.staggerGroup).toBeUndefined();
    expect(ownTrack.staggerIndex).toBeUndefined();
    expect(ownTrack.timelinePositionMs).toBe(0);

    const firstTrack = graph.tracks.find((t) => t.selector === first)!;
    const secondTrack = graph.tracks.find((t) => t.selector === second)!;
    expect(secondTrack).toBeTruthy();
    expect(firstTrack.staggerGroup).toBeTruthy();
    expect(secondTrack.staggerGroup).toBe(firstTrack.staggerGroup);
    expect(firstTrack.staggerIndex).toBe(0);
    expect(secondTrack.staggerIndex).toBe(1);
    for (const track of [firstTrack, secondTrack]) {
      expect(track.timing.durationMs).toBe(600);
      expect(track.timing.staggerMs).toBe(100);
      expect(track.timing.easing.normalized).toBe("power2.out");
      expect(track.timelinePositionMs).toBe(100);
      expect(track.timelineId).toBe("tl-stagger");
      expect(track.channels.map((c) => c.property)).toEqual(expect.arrayContaining(["opacity", "transform.y"]));
    }
    const secondTrigger = graph.triggers.find((t) => t.selector === second);
    expect(secondTrigger).toBeTruthy();
    expect(secondTrigger!.staggerGroup).toBe(firstTrack.staggerGroup);
    expect(secondTrigger!.timing.staggerMs).toBe(100);
    expect(secondTrigger!.timelinePositionMs).toBe(100);
  });

  it("offsets explicit stagger targets by each tween's plan stagger index", () => {
    const section = "html>body>section";
    const targets = [1, 2, 3, 4].map((i) => `${section}>div:nth-of-type(${i})`);
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [], gsap: [{
          selector: section, scrub: false, pin: false, startPx: 0, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: "tl-multi", timelinePositionMs: 0,
          children: [
            { selector: targets[0]!, targetSelectors: [targets[0]!, targets[1]!], targetCount: 2, startTimeMs: 0, durationMs: 600, ease: "power2.out", staggerMs: 100, props: ["opacity"] },
            { selector: targets[2]!, targetSelectors: [targets[2]!, targets[3]!], targetCount: 2, startTimeMs: 100, durationMs: 600, ease: "power2.out", staggerMs: 100, props: ["opacity"] },
          ],
          vars: { ease: "power2.out" },
        }],
        io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const tracks = targets.map((selector) => graph.tracks.find((t) => t.selector === selector)!);
    expect(tracks.map((track) => track.staggerIndex)).toEqual([0, 1, 1, 2]);
    expect(tracks.every((track) => track.staggerGroup && track.timing.staggerMs === 100)).toBe(true);
  });

  it("caps recorded stagger targets after fallback insertion and marks targetCount truncation", () => {
    const section = "html>body>section";
    const fallback = `${section}>div:nth-of-type(1)`;
    const targetSelectors = Array.from(
      { length: 40 },
      (_, i) => `${section}>div:nth-of-type(${i + 2})`,
    );
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [], gsap: [{
          selector: section, scrub: false, pin: false, startPx: 0, endPx: 900,
          pinSpacingPx: null, snap: null, timelineId: "tl-cap", timelinePositionMs: 0,
          children: [{
            selector: fallback, targetSelectors, targetCount: 41, startTimeMs: 0,
            durationMs: 600, ease: "power2.out", staggerMs: 100, props: ["opacity"],
          }],
          vars: { ease: "power2.out" },
        }],
        io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const targetTracks = graph.tracks.filter((track) => track.selector.startsWith(`${section}>div`));
    expect(targetTracks).toHaveLength(40);
    expect(targetTracks.some((track) => track.selector === fallback)).toBe(true);
    expect(targetTracks.some((track) => track.selector.endsWith("div:nth-of-type(41)"))).toBe(false);
    expect(graph.triggers.filter((trigger) => trigger.selector.startsWith(`${section}>div`))).toHaveLength(40);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
    expect(graph.limitations.some((line) => /GSAP child targets truncated to 40 of 41/.test(line))).toBe(true);
  });

  it("decomposes WAAPI transform function lists into numeric transform channels", () => {
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [{
          selector: "html>body>main>div:nth-of-type(1)", tag: "div", animationName: null,
          keyframes: [
            { offset: 0, easing: "linear", props: { opacity: "0", transform: "translateX(-80px) scale(1.2)" } },
            { offset: 1, easing: "linear", props: { opacity: "1", transform: "translateX(0px) scale(0.9)" } },
          ],
          timing: { durationMs: 600, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "linear" },
          timeline: "document", timelineRange: null, pseudoElement: null, playState: "running",
        }],
        gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const track = graph.tracks.find((t) => t.selector === "html>body>main>div:nth-of-type(1)")!;
    const props = track.channels.map((c) => c.property);
    expect(props).toEqual(expect.arrayContaining(["transform.x", "transform.y", "transform.scaleX", "transform.scaleY", "transform.rotate"]));
    expect(track.channels.find((c) => c.property === "transform.x")!.keyframes.map((k) => k.value)).toEqual([-80, 0]);
    expect(track.channels.find((c) => c.property === "transform.scaleX")!.keyframes.map((k) => k.value)).toEqual([1.2, 0.9]);
    expect(track.channels.find((c) => c.property === "transform.scaleY")!.keyframes.map((k) => k.value)).toEqual([1.2, 0.9]);
  });

  it("maps runtime WAAPI/GSAP, timeline stagger grouping, CDP attach/enrich and renderers", () => {
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [{
          selector: "html>body>main>div:nth-of-type(1)", tag: "div", animationName: "fade",
          keyframes: [
            { offset: 0, easing: "ease-out", props: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 20)" } },
            { offset: 1, easing: "ease-out", props: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" } },
          ],
          timing: { durationMs: 300, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "ease-out" },
          timeline: "document", timelineRange: null, pseudoElement: null, playState: "running",
        }],
        gsap: [{
          selector: "html>body>section:nth-of-type(1)", scrub: true, pin: true, startPx: 50, endPx: 650,
          pinSpacingPx: 500, snap: { points: [0, 1], direction: null, delayMs: null },
          timelineId: "tl-hero", timelinePositionMs: 0,
          children: [
            { selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)", startTimeMs: 0, durationMs: 400, ease: "power2.out", staggerMs: 80, props: ["opacity", "y"] },
            { selector: "html>body>section:nth-of-type(1)>div:nth-of-type(2)", startTimeMs: 80, durationMs: 400, ease: "power2.out", staggerMs: 80, props: ["opacity"] },
          ],
          vars: { ease: "power2.out", duration: "0.4" },
        }],
        io: [], mutations: [], viewTransitions: [], routeChanges: [],
        renderers: [{ selector: "html>body>canvas", renderer: "webgl", roi: { x: 0, y: 0, width: 320, height: 180 } }],
        opaque: { crossOriginIframes: 0, workers: 1, offscreenCanvases: 1 }, truncated: false, limitations: [],
      },
      cdp: [
        { id: "a1", kind: "started", type: "CSSTransition", name: "opacity", playState: "running", currentTimeMs: 10, durationMs: 250, easing: "ease-in", targetSelector: "html>body>main>div:nth-of-type(1)" },
        { id: "b1", kind: "updated", type: "WebAnimation", name: null, playState: "running", currentTimeMs: 0, durationMs: 500, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", targetSelector: "html>body>aside" },
      ],
    });

    const gsapTrigger = graph.triggers.find((t) => t.selector === "html>body>section:nth-of-type(1)")!;
    expect(gsapTrigger).toMatchObject({ mechanism: "gsap-scrolltrigger", provenance: "gsap-registry", kind: "scroll-scrub" });
    expect(gsapTrigger.range).toMatchObject({ startPx: 50, endPx: 650, scrub: true, pin: true, pinSpacingPx: 500 });
    expect(gsapTrigger.range?.snap?.points).toEqual([0, 1]);
    expect(gsapTrigger.timelineId).toBe("tl-hero");
    const siblings = graph.tracks.filter((t) => t.selector.includes("section:nth-of-type(1)") && t.selector.includes("div"));
    expect(siblings).toHaveLength(2);
    expect(siblings[0]!.timelineId).toBe("tl-hero");
    expect(siblings[0]!.staggerGroup).toBeTruthy();
    expect(siblings[0]!.staggerGroup).toBe(siblings[1]!.staggerGroup);
    expect(siblings.map((t) => t.staggerIndex)).toEqual([0, 1]);
    expect(siblings[0]!.timing.staggerMs).toBe(80);
    expect(siblings[0]!.timing.easing).toMatchObject({ normalized: "power2.out", source: "exact" });
    expect(siblings[0]!.channels.map((c) => c.property)).toEqual(expect.arrayContaining(["opacity", "transform.y"]));
    expect(graph.timelines.some((t) => t.id === "tl-hero" && t.triggerIds.includes(gsapTrigger.id))).toBe(true);

    const waapi = graph.tracks.find((t) => t.selector === "html>body>main>div:nth-of-type(1)")!;
    expect(waapi.provenance).toBe("runtime-api");
    expect(waapi.channels.map((c) => c.property)).toEqual(expect.arrayContaining(["opacity", "transform.y"]));
    expect(waapi.channels.find((c) => c.property === "transform.y")!.keyframes.map((k) => k.value)).toEqual([20, 0]);

    const cdpAside = graph.tracks.find((t) => t.selector === "html>body>aside")!;
    expect(cdpAside).toMatchObject({ provenance: "cdp", confidence: 0.9 });
    expect(cdpAside.timing.durationMs).toBe(500);
    expect(cdpAside.timing.easing.source).toBe("exact");
    expect(cdpAside.timing.easing.normalized ?? "").toContain("cubic-bezier");
    const cdpTrigger = graph.triggers.find((t) => t.selector === "html>body>aside")!;
    expect(cdpTrigger.provenance).toBe("cdp");
    // CDP enriches the matched WAAPI track without duplicating it or downgrading provenance.
    const matched = graph.tracks.filter((t) => t.selector === "html>body>main>div:nth-of-type(1)");
    expect(matched).toHaveLength(1);
    expect(matched[0]!.provenance).toBe("runtime-api");

    expect(graph.visualTracks).toHaveLength(1);
    expect(graph.visualTracks[0]).toMatchObject({
      selector: "html>body>canvas",
      renderer: "webgl",
      opaque: true,
      provenance: "visual-inference",
      confidence: 0.3,
    });
    expect(graph.visualTracks[0]!.gaps).toContain("opaque-renderer");
    expect(graph.gaps).toEqual(expect.arrayContaining(["worker-canvas", "opaque-renderer"]));
  });

  it("keeps first and last channels when one WAAPI animation exceeds the channel cap", () => {
    const runtimeBase = {
      gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
      opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
    };
    const props = (value: string) =>
      Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`--p${i}`, value]));
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        ...runtimeBase,
        waapi: [{
          selector: "html>body>main>div:nth-of-type(1)", tag: "div", animationName: null,
          keyframes: [
            { offset: 0, easing: "linear", props: props("0") },
            { offset: 1, easing: "linear", props: props("1") },
          ],
          timing: { durationMs: 200, delayMs: 0, iterations: null, direction: null, fill: null, easing: "linear" },
          timeline: "document", timelineRange: null, pseudoElement: null, playState: "running",
        }],
      },
    });
    const track = graph.tracks.find((t) => t.selector === "html>body>main>div:nth-of-type(1)")!;
    expect(track.channels).toHaveLength(MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack);
    expect(track.channels[0]!.property).toBe("--p0");
    expect(track.channels[track.channels.length - 1]!.property).toBe("--p19");
  });

  it("keeps distinct WAAPI animations on the same selector as separate tracks", () => {
    const selector = "html>body>main>div:nth-of-type(1)";
    const record = (durationMs: number, from: string, to: string) => ({
      selector, tag: "div", animationName: null,
      keyframes: [
        { offset: 0, easing: "linear", props: { opacity: from } },
        { offset: 1, easing: "linear", props: { opacity: to } },
      ],
      timing: { durationMs, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "linear" },
      timeline: "document", timelineRange: null, pseudoElement: null, playState: "running",
    });
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [record(300, "0", "1"), record(900, "0.2", "0.8")],
        gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
    });
    const tracks = graph.tracks.filter((t) => t.selector === selector);
    expect(tracks).toHaveLength(2);
    expect(new Set(tracks.map((t) => t.id)).size).toBe(2);
    const fast = tracks.find((t) => t.timing.durationMs === 300)!;
    const slow = tracks.find((t) => t.timing.durationMs === 900)!;
    expect(fast).toBeTruthy();
    expect(slow).toBeTruthy();
    expect(fast.channels.find((c) => c.property === "opacity")!.keyframes.map((k) => k.value)).toEqual(["0", "1"]);
    expect(slow.channels.find((c) => c.property === "opacity")!.keyframes.map((k) => k.value)).toEqual(["0.2", "0.8"]);
    const triggers = graph.triggers.filter((t) => t.selector === selector);
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.trackIds).toEqual(expect.arrayContaining([fast.id, slow.id]));
  });

  it("merges macro visual tracks into matching runtime renderer tracks with unique ids", () => {
    const signature = Array.from({ length: 16 }, (_, i) => i / 100);
    const { graph } = buildMotionEvidenceGraph({
      runtime: {
        waapi: [], gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [],
        renderers: [
          { selector: "html>body>canvas", renderer: "webgl", roi: { x: 1, y: 2, width: 100, height: 50 } },
        ],
        opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
      },
      macro: {
        visualTracks: [
          {
            id: "visual-1", selector: "html>body>canvas", renderer: "unknown", opaque: true,
            roi: { x: 1, y: 2, width: 100, height: 50 },
            frames: [{ atMs: 0, shotHash: "h0", meanDelta: 0, signature }],
            provenance: "visual-inference", confidence: 0.4, gaps: ["opaque-renderer"],
          },
          {
            id: "visual-1", selector: "html>body>video", renderer: "video", opaque: true,
            roi: { x: 0, y: 0, width: 20, height: 20 },
            frames: [{ atMs: 10, shotHash: "v0", meanDelta: 0 }],
            provenance: "visual-inference", confidence: 0.3, gaps: ["opaque-renderer"],
          },
        ],
      },
    });
    expect(graph.visualTracks).toHaveLength(2);
    expect(new Set(graph.visualTracks.map((track) => track.id)).size).toBe(2);
    const canvas = graph.visualTracks.find((track) => track.selector === "html>body>canvas")!;
    expect(canvas.id).toBe("visual-1");
    expect(canvas.renderer).toBe("webgl");
    expect(canvas.frames).toHaveLength(1);
    expect(canvas.frames[0]!.signature).toEqual(signature);
    expect(canvas.gaps.filter((gap) => gap === "opaque-renderer")).toHaveLength(1);
    const video = graph.visualTracks.find((track) => track.selector === "html>body>video")!;
    expect(video.id).not.toBe("visual-1");
    expect(video.frames).toHaveLength(1);
    expect(graph.limitations.filter((line) => /visual tracks capped/.test(line))).toHaveLength(0);
  });
});

describe("legacyKeyframesFromTrack", () => {
  const track = (channels: MotionTrackEvidence["channels"]): MotionTrackEvidence => ({
    id: "t1",
    selector: "html>body>div:nth-of-type(1)",
    channels,
    timing: {
      durationMs: null, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null,
      easing: { raw: null, normalized: null, source: "unknown", fitError: null },
    },
    provenance: "observed-time-series",
    confidence: 0.8,
    gaps: [],
  });

  it("recombines transform.* channels, interpolates numbers, holds strings and bounds output", () => {
    const frames = legacyKeyframesFromTrack(track([
      { property: "transform.x", provenance: "observed-time-series", confidence: 0.8, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 100 }] },
      { property: "transform.y", provenance: "observed-time-series", confidence: 0.8, gaps: [], keyframes: [{ offset: 0, value: 10 }, { offset: 1, value: 30 }] },
      { property: "opacity", provenance: "observed-time-series", confidence: 0.8, gaps: [], keyframes: [{ offset: 0, value: "0" }, { offset: 1, value: "1" }] },
      { property: "color", provenance: "observed-time-series", confidence: 0.8, gaps: [], keyframes: [{ offset: 0, value: "rgb(0, 0, 0)" }, { offset: 1, value: "rgb(255, 0, 0)" }] },
    ]), 4);
    expect(frames.length).toBeLessThanOrEqual(4);
    expect(frames[0]!.progress).toBe(0);
    expect(frames[frames.length - 1]!.progress).toBe(1);
    expect(frames[0]!.styles.opacity).toBe("0");
    expect(frames[frames.length - 1]!.styles.opacity).toBe("1");
    expect(frames[0]!.styles.color).toBe("rgb(0, 0, 0)");
    expect(frames[0]!.styles.transform).toContain("translate");
    expect(frames[0]!.styles.transform).toContain("0px");
    const mid = frames.find((f) => f.progress === 0.5);
    if (mid) {
      expect(mid.styles.transform).toContain("50px");
      expect(mid.styles.transform).toContain("20px");
    }
    for (const frame of frames) {
      for (const value of Object.values(frame.styles)) {
        expect(value.length).toBeLessThanOrEqual(MOTION_EVIDENCE_LIMITS.maxValueChars);
      }
    }
  });

  it("keeps raw transform channels and excludes empty styles", () => {
    const rawFrames = legacyKeyframesFromTrack(track([
      { property: "transform", provenance: "observed-time-series", confidence: 0.8, gaps: [], keyframes: [{ offset: 0, value: "matrix(1, 0, 0, 1, 0, 20)" }, { offset: 1, value: "matrix(1, 0, 0, 1, 0, 0)" }] },
    ]), 6);
    expect(rawFrames).toHaveLength(2);
    expect(rawFrames[0]!.styles.transform).toBe("matrix(1, 0, 0, 1, 0, 20)");
    expect(legacyKeyframesFromTrack(track([]), 6)).toEqual([]);
  });
});
