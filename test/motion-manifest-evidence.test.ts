import { describe, expect, it } from "vitest";
import { buildMotionManifest, normalizeScrollCensus, scaffoldMotionManifest } from "../src/motion-manifest.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import { synthesizeTimelineCode } from "../src/motion-synthesis.js";
import { MOTION_EVIDENCE_LIMITS } from "../src/motion-evidence.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

const split = {
  html: "",
  sections: { detected: "generic", sections: [{ tag: "section", id: "hero", className: "hero", startTag: "<section id=\"hero\" class=\"hero\">", innerHtml: "<div class=\"card\">x</div>", closeTag: "</section>", text: "x" }] },
  styles: { tokensCss: "", headLinks: [], perSection: new Map(), sharedCss: "", siteCss: "", hoistedImports: [] },
  scripts: { cdns: [], externals: [], inlineJs: "", inlineBlocks: [], headInlineJs: [], headExternal: [], bodyScripts: [], timelineBlocks: [] },
  headTags: [], warnings: [], assetRefs: [], rehost: null,
} as any;

it("keeps legacy manifest shape unchanged without evidence", () => {
  const legacy = buildMotionManifest(split, { anims: [{ selector: "#hero .a", durationMs: 400, easing: "ease-out", scrub: true, pin: false }], gsapTriggers: [], scrubCurves: [], observedTracks: [] });
  expect("evidence" in legacy).toBe(false);
  expect(Object.keys(legacy).sort()).toEqual(["measured", "pageAnimatedSelectors", "pageTriggers", "sections", "version"]);
});

it("maps evidence channels into additive trigger fields and legacy projection", () => {
  const graph = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence: graph });
  expect("error" in parsed).toBe(false);
  const manifest = buildMotionManifest(split, (parsed as any).census);
  const trigger = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)].find((t) => t.selector.includes("div:nth-of-type(1)"));
  expect(trigger).toMatchObject({ start: 100, end: 900, scrub: true, pin: false, motionKind: "scrub", scrollMode: "document" });
  expect(trigger!.channels?.length).toBe(1);
  expect(trigger!.keyframes!.length).toBeLessThanOrEqual(6);
  expect(trigger!.snap?.points).toEqual([0, 0.5, 1]);
  expect(trigger!.easeEvidence).toBeDefined();
  expect(trigger!.provenance).toBe("gsap-registry");
  expect(manifest.evidence).toBeTruthy();
});

it("preserves a pinned parent ScrollTrigger selector when mapping child tracks", () => {
  const evidence = {
    version: 1,
    scenes: [],
    triggers: [{
      id: "trg-1",
      sceneId: "scene-1",
      selector: "#hero",
      trackIds: ["trk-1"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-scrub",
      range: {
        startPx: 100,
        endPx: 900,
        scrollMode: "document",
        pin: true,
        pinSpacingPx: 500,
        scrub: true,
        snap: { points: [0, 0.5, 1], direction: "directional", delayMs: 50 },
      },
      timing: {
        durationMs: 600,
        delayMs: 0,
        staggerMs: null,
        iterations: 1,
        direction: "normal",
        fill: "both",
        easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
      },
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }, {
      id: "trg-child",
      sceneId: "scene-2",
      selector: "#hero .card",
      trackIds: ["trk-1"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-enter",
      range: {
        startPx: 300,
        endPx: 700,
        scrollMode: "document",
        pin: false,
        pinSpacingPx: null,
        scrub: false,
        snap: null,
      },
      timing: {
        durationMs: 123,
        delayMs: 0,
        staggerMs: null,
        iterations: 1,
        direction: "normal",
        fill: "both",
        easing: { raw: null, normalized: null, source: "unknown", fitError: null },
      },
      provenance: "gsap-registry",
      confidence: 0.8,
      gaps: [],
    }],
    tracks: [{
      id: "trk-1",
      selector: "#hero .card",
      channels: [{
        property: "opacity",
        keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      }],
      timing: {
        durationMs: 600,
        delayMs: 0,
        staggerMs: null,
        iterations: 1,
        direction: "normal",
        fill: "both",
        easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
      },
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    timelines: [],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const matching = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)].filter(
    (t) => t.selector === "#hero .card",
  );
  expect(matching).toHaveLength(1);
  const trigger = matching[0]!;
  expect(trigger.start).toBe(100);
  expect(trigger.end).toBe(900);
  expect(trigger.pin).toBe(true);
  expect(trigger.scrollTriggerSelector).toBe("#hero");
  expect(trigger.snap?.points).toEqual([0, 0.5, 1]);
  expect(trigger.pinSpacingPx).toBe(500);
  const code = synthesizeTimelineCode(trigger)!;
  expect(code).toContain('trigger: "#hero"');
  expect(code).not.toContain('trigger: "#hero .card"');

  const nullBounds = JSON.parse(JSON.stringify(evidence));
  nullBounds.triggers[0].range.startPx = null;
  nullBounds.triggers[0].range.endPx = null;
  const parsedNull = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence: nullBounds });
  if ("error" in parsedNull) throw new Error(parsedNull.error);
  const nullManifest = buildMotionManifest(split, parsedNull.census);
  const nullTrigger = [...nullManifest.pageTriggers, ...nullManifest.sections.flatMap((s) => s.triggers)].find(
    (t) => t.selector === "#hero .card",
  )!;
  expect(nullTrigger.start).toBe(300);
  expect(nullTrigger.end).toBe(700);
  expect(nullTrigger.pin).toBe(true);
  expect(nullTrigger.snap?.points).toEqual([0, 0.5, 1]);
  expect(nullTrigger.scrollTriggerSelector).toBe("#hero");

  const differentScroller = JSON.parse(JSON.stringify(evidence));
  differentScroller.triggers[0].range.startPx = null;
  differentScroller.triggers[0].range.endPx = null;
  differentScroller.triggers[1].range.scrollMode = "element";
  differentScroller.triggers[1].range.scrollRoot = "#hero";
  const parsedDifferent = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    evidence: differentScroller,
  });
  if ("error" in parsedDifferent) throw new Error(parsedDifferent.error);
  const differentManifest = buildMotionManifest(split, parsedDifferent.census);
  const differentTrigger = [
    ...differentManifest.pageTriggers,
    ...differentManifest.sections.flatMap((s) => s.triggers),
  ].find((t) => t.selector === "#hero .card")!;
  expect(differentTrigger.start).toBeNull();
  expect(differentTrigger.end).toBeNull();
  expect(differentTrigger.scrollMode).toBe("document");
  expect(differentTrigger.snap?.points).toEqual([0, 0.5, 1]);
});

it("propagates timeline parent ownership to sibling triggers sharing a timelineId", () => {
  const timing = {
    durationMs: 600,
    delayMs: 0,
    staggerMs: null,
    iterations: 1,
    direction: "normal",
    fill: "both",
    easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
  };
  const range = {
    startPx: 100,
    endPx: 900,
    scrollMode: "document",
    pin: false,
    pinSpacingPx: null,
    scrub: false,
    snap: null,
  };
  const track = (id: string, selector: string) => ({
    id,
    selector,
    channels: [{
      property: "opacity",
      keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    timing,
    timelineId: "tl-parent",
    provenance: "gsap-registry",
    confidence: 0.95,
    gaps: [],
  });
  const evidence = {
    version: 1,
    scenes: [],
    triggers: [{
      id: "trg-parent",
      sceneId: "scene-1",
      selector: "#stage",
      trackIds: ["trk-stage", "trk-mask"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-enter",
      range,
      timing,
      timelineId: "tl-parent",
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }, {
      id: "trg-sibling",
      sceneId: "scene-1",
      selector: "#stage .tile-2",
      trackIds: ["trk-tile-2"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-enter",
      range,
      timing,
      timelineId: "tl-parent",
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    tracks: [
      track("trk-stage", "#stage"),
      track("trk-mask", "#stage .mask"),
      track("trk-tile-2", "#stage .tile-2"),
    ],
    timelines: [],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const all = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)];
  for (const selector of ["#stage .mask", "#stage .tile-2"]) {
    const trigger = all.find((t) => t.selector === selector)!;
    expect(trigger.scrollTriggerSelector).toBe("#stage");
  }
});

it("uses timeline triggerIds owner when a pinned stagger sibling appears first", () => {
  const timing = {
    durationMs: 600,
    delayMs: 0,
    staggerMs: 80,
    iterations: 1,
    direction: "normal",
    fill: "both",
    easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
  };
  const range = {
    startPx: 100,
    endPx: 900,
    scrollMode: "document",
    pin: true,
    pinSpacingPx: null,
    scrub: true,
    snap: null,
  };
  const ownerTrack = {
    id: "trk-owner",
    selector: "#stage",
    channels: [{
      property: "opacity",
      keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    timing,
    timelineId: "tl-pinned",
    provenance: "gsap-registry",
    confidence: 0.95,
    gaps: [],
  };
  const siblingTrack = {
    ...ownerTrack,
    id: "trk-sibling",
    selector: "#s",
    staggerGroup: "tl-pinned-stagger-1",
    staggerIndex: 1,
  };
  const evidence = {
    version: 1,
    scenes: [],
    timelines: [{
      id: "tl-pinned",
      triggerIds: ["trg-owner", "trg-sibling"],
      positionMs: 0,
      staggerMs: 80,
    }],
    triggers: [{
      id: "trg-sibling",
      sceneId: "scene-1",
      selector: "#s",
      trackIds: ["trk-sibling"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-scrub",
      range,
      timing,
      timelineId: "tl-pinned",
      staggerGroup: "tl-pinned-stagger-1",
      staggerIndex: 1,
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }, {
      id: "trg-owner",
      sceneId: "scene-1",
      selector: "#stage",
      trackIds: ["trk-owner"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-scrub",
      range,
      timing,
      timelineId: "tl-pinned",
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    tracks: [siblingTrack, ownerTrack],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const all = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)];
  const sibling = all.find((t) => t.selector === "#s")!;
  const owner = all.find((t) => t.selector === "#stage")!;
  expect(all[0]?.selector).toBe("#stage");
  expect(sibling.scrollTriggerSelector).toBe("#stage");
  expect(owner.scrollTriggerSelector).toBeUndefined();

  const noTimelines = JSON.parse(JSON.stringify(evidence));
  noTimelines.timelines = [];
  noTimelines.tracks.find((track: any) => track.id === "trk-owner").staggerIndex = 0;
  const parsedNoTimelines = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    evidence: noTimelines,
  });
  if ("error" in parsedNoTimelines) throw new Error(parsedNoTimelines.error);
  const noTimelineManifest = buildMotionManifest(split, parsedNoTimelines.census);
  const noTimelineAll = [
    ...noTimelineManifest.pageTriggers,
    ...noTimelineManifest.sections.flatMap((s) => s.triggers),
  ];
  expect(noTimelineAll.find((t) => t.selector === "#s")!.scrollTriggerSelector).toBe("#stage");
});

it("orders same-timeline primary owner transitively past unrelated higher-rank triggers", () => {
  const timing = {
    durationMs: 600,
    delayMs: 0,
    staggerMs: null,
    iterations: 1,
    direction: "normal",
    fill: "both",
    easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
  };
  const track = (id: string, selector: string) => ({
    id,
    selector,
    channels: [{
      property: "opacity",
      keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    timing,
    provenance: "gsap-registry",
    confidence: 0.95,
    gaps: [],
  });
  const evidence = {
    version: 1,
    scenes: [],
    timelines: [{
      id: "tl-owner",
      triggerIds: ["trg-owner"],
      positionMs: 0,
      staggerMs: null,
    }],
    triggers: [
      {
        id: "trg-sibling",
        sceneId: "scene-1",
        selector: "#sibling",
        trackIds: ["trk-shared"],
        mechanism: "gsap-scrolltrigger",
        kind: "scroll-scrub",
        range: {
          startPx: 200,
          endPx: 800,
          scrollMode: "document",
          pin: true,
          pinSpacingPx: 100,
          scrub: true,
          snap: null,
        },
        timing,
        timelineId: "tl-owner",
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      },
      {
        id: "trg-unrelated",
        sceneId: "scene-1",
        selector: "#other",
        trackIds: ["trk-other"],
        mechanism: "gsap-scrolltrigger",
        kind: "scroll-scrub",
        range: {
          startPx: 300,
          endPx: 700,
          scrollMode: "document",
          pin: true,
          pinSpacingPx: null,
          scrub: true,
          snap: null,
        },
        timing,
        timelineId: "tl-other",
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      },
      {
        id: "trg-owner",
        sceneId: "scene-1",
        selector: "#owner",
        trackIds: ["trk-shared"],
        mechanism: "gsap-scrolltrigger",
        kind: "scroll-enter",
        range: {
          startPx: 10,
          endPx: 900,
          scrollMode: "document",
          pin: false,
          pinSpacingPx: null,
          scrub: false,
          snap: null,
        },
        timing,
        timelineId: "tl-owner",
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      },
    ],
    tracks: [track("trk-shared", "#shared"), track("trk-other", "#other")],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const all = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)];
  const sharedTrigger = all.find((t) => t.selector === "#shared")!;
  expect(sharedTrigger.scrollTriggerSelector).toBe("#owner");
  expect(sharedTrigger.start).toBe(10);
  expect(sharedTrigger.end).toBe(900);
});

it("does not let another timeline's primary owner outrank a pinned parent sharing a track", () => {
  const timing = {
    durationMs: 600,
    delayMs: 0,
    staggerMs: null,
    iterations: 1,
    direction: "normal",
    fill: "both",
    easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
  };
  const evidence = {
    version: 1,
    scenes: [],
    timelines: [{
      id: "tl-named",
      triggerIds: ["trg-named"],
      positionMs: 0,
      staggerMs: null,
    }],
    triggers: [
      {
        id: "trg-named",
        sceneId: "scene-1",
        selector: "#child",
        trackIds: ["trk-child"],
        mechanism: "gsap-scrolltrigger",
        kind: "scroll-enter",
        range: {
          startPx: 100,
          endPx: 500,
          scrollMode: "document",
          pin: false,
          pinSpacingPx: null,
          scrub: false,
          snap: null,
        },
        timing,
        timelineId: "tl-named",
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      },
      {
        id: "trg-parent",
        sceneId: "scene-1",
        selector: "#parent",
        trackIds: ["trk-child"],
        mechanism: "gsap-scrolltrigger",
        kind: "scroll-scrub",
        range: {
          startPx: 50,
          endPx: 900,
          scrollMode: "document",
          pin: true,
          pinSpacingPx: 400,
          scrub: true,
          snap: { points: [0, 1], direction: null, delayMs: null },
        },
        timing,
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      },
    ],
    tracks: [{
      id: "trk-child",
      selector: "#child",
      channels: [{
        property: "opacity",
        keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      }],
      timing,
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const all = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)];
  const child = all.find((t) => t.selector === "#child")!;
  expect(child).toMatchObject({
    start: 50,
    end: 900,
    pin: true,
    pinSpacingPx: 400,
    scrollTriggerSelector: "#parent",
  });
  expect(child.snap?.points).toEqual([0, 1]);
});

it("prefers the GSAP parent trigger when a child trigger references the shared track first", () => {
  const timing = {
    durationMs: 600,
    delayMs: 0,
    staggerMs: null,
    iterations: 1,
    direction: "normal",
    fill: "both",
    easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 },
  };
  const evidence = {
    version: 1,
    scenes: [],
    triggers: [{
      id: "trg-child",
      sceneId: "scene-2",
      selector: "#hero .card",
      trackIds: ["trk-1"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-enter",
      range: {
        startPx: 300,
        endPx: 700,
        scrollMode: "document",
        pin: false,
        pinSpacingPx: null,
        scrub: false,
        snap: null,
      },
      timing,
      provenance: "observed-time-series",
      confidence: 0.6,
      gaps: [],
    }, {
      id: "trg-parent",
      sceneId: "scene-1",
      selector: "#hero",
      trackIds: ["trk-1"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-scrub",
      range: {
        startPx: 100,
        endPx: 900,
        scrollMode: "document",
        pin: true,
        pinSpacingPx: 500,
        scrub: true,
        snap: { points: [0, 1], direction: null, delayMs: null },
      },
      timing,
      timelineId: "tl-parent",
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    tracks: [{
      id: "trk-1",
      selector: "#hero .card",
      channels: [{
        property: "opacity",
        keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      }],
      timing,
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    timelines: [],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const all = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)];
  const matching = all.filter((t) => t.selector === "#hero .card");
  expect(matching).toHaveLength(1);
  expect(matching[0]).toMatchObject({
    start: 100,
    end: 900,
    pin: true,
    scrollTriggerSelector: "#hero",
    timelineId: "tl-parent",
  });
  expect(matching[0]!.snap?.points).toEqual([0, 1]);
  expect(all.some((t) => t.selector === "#hero")).toBe(false);
});

it("keeps distinct ScrollTriggers sharing a track id separate", () => {
  const timing = (durationMs: number, ease: string) => ({
    durationMs,
    delayMs: 0,
    staggerMs: null,
    iterations: 1,
    direction: "normal",
    fill: "both",
    easing: { raw: ease, normalized: ease, source: "exact", fitError: 0 },
  });
  const evidence = {
    version: 1,
    scenes: [],
    triggers: [{
      id: "trg-a",
      sceneId: "scene-1",
      selector: "#hero",
      trackIds: ["trk-shared"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-scrub",
      range: {
        startPx: 100,
        endPx: 900,
        scrollMode: "document",
        pin: true,
        pinSpacingPx: 500,
        scrub: true,
        snap: { points: [0, 1], direction: null, delayMs: null },
      },
      timing: timing(600, "power2.out"),
      timelineId: "tl-a",
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }, {
      id: "trg-b",
      sceneId: "scene-2",
      selector: "#other",
      trackIds: ["trk-shared"],
      mechanism: "gsap-scrolltrigger",
      kind: "scroll-enter",
      range: {
        startPx: 200,
        endPx: 600,
        scrollMode: "document",
        pin: false,
        pinSpacingPx: null,
        scrub: false,
        snap: null,
      },
      timing: timing(400, "power1.out"),
      timelineId: "tl-b",
      provenance: "gsap-registry",
      confidence: 0.9,
      gaps: [],
    }],
    tracks: [{
      id: "trk-shared",
      selector: "#hero .card",
      channels: [{
        property: "opacity",
        keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: [],
      }],
      timing: timing(600, "power2.out"),
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: [],
    }],
    timelines: [],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  } as any;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const first = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)].find(
    (t) => t.selector === "#hero .card",
  )!;
  expect(first).toBeTruthy();
  expect(first.start).toBe(100);
  expect(first.end).toBe(900);
  expect(first.timelineId).toBe("tl-a");
  expect(first.scrollTriggerSelector).toBe("#hero");
  const second = manifest.pageTriggers.find((t) => t.selector === "#other")!;
  expect(second).toBeTruthy();
  expect(second.start).toBe(200);
  expect(second.end).toBe(600);
  expect(second.timelineId).toBe("tl-b");
  expect(second.scrollTriggerSelector).toBeUndefined();
});

it("keeps distinct evidence tracks on the same selector as separate triggers", () => {
  const selector = "#hero .card";
  const record = (durationMs: number, property: string, from: string, to: string) => ({
    selector,
    tag: "div",
    animationName: null,
    keyframes: [
      { offset: 0, easing: "linear", props: { [property]: from } },
      { offset: 1, easing: "linear", props: { [property]: to } },
    ],
    timing: { durationMs, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "linear" },
    timeline: "document",
    timelineRange: null,
    pseudoElement: null,
    playState: "running",
  });
  const graph = buildMotionEvidenceGraph({
    runtime: {
      waapi: [record(300, "opacity", "0", "1"), record(900, "transform", "translateX(0px)", "translateX(100px)")],
      gsap: [], io: [], mutations: [], viewTransitions: [], routeChanges: [], renderers: [],
      opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 }, truncated: false, limitations: [],
    },
  }).graph;
  const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence: graph });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const triggers = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)].filter(
    (t) => t.selector === selector,
  );
  expect(triggers).toHaveLength(2);
  const opacity = triggers.find((t) => t.channels?.some((c) => c.property === "opacity"))!;
  const transform = triggers.find((t) => t.channels?.some((c) => c.property === "transform.x"))!;
  expect(opacity).toBeTruthy();
  expect(transform).toBeTruthy();
  expect(opacity.durationMs).toBe(300);
  expect(transform.durationMs).toBe(900);
  expect(opacity.channels?.find((c) => c.property === "opacity")?.keyframes.map((k) => k.value)).toEqual(["0", "1"]);
  expect(transform.channels?.find((c) => c.property === "transform.x")?.keyframes.map((k) => k.value)).toEqual([0, 100]);
});

it("preserves measured pin/scrub and non-zero range when merging with observed/census", () => {
  const raw = scrollRaw();
  raw.tracks[0]!.pin = true;
  const graph = buildMotionEvidenceGraph({ scroll: raw }).graph;
  const parsed = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [{ selector: raw.tracks[0]!.selector, scrub: false, pin: false, startPx: 0, endPx: 500, progress: 0, vars: {} }],
    scrubCurves: [],
    observed: {
      tracks: [{
        selector: raw.tracks[0]!.selector, tag: "div", props: ["opacity"], startPx: 0, endPx: 500,
        scrub: false, pin: false, source: "observed",
        keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
      }],
    },
    evidence: graph,
  });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const trigger = [...manifest.pageTriggers, ...manifest.sections.flatMap((s) => s.triggers)].find((t) => t.selector === raw.tracks[0]!.selector)!;
  expect(trigger.scrub).toBe(true);
  expect(trigger.pin).toBe(true);
  expect(trigger.start).toBe(100);
  expect(trigger.end).toBe(900);

  // A zero-range observed track must not collapse a measured census range.
  const parsedObserved = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [{ selector: "#hero .a", scrub: true, pin: true, startPx: 100, endPx: 900, progress: 0, vars: {} }],
    scrubCurves: [],
    observed: {
      tracks: [{
        selector: "#hero .a", tag: "div", props: ["opacity"], startPx: 0, endPx: 0,
        scrub: false, pin: false, source: "observed",
        keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
      }],
    },
  });
  if ("error" in parsedObserved) throw new Error(parsedObserved.error);
  const obsManifest = buildMotionManifest(split, parsedObserved.census);
  const obsTrigger = obsManifest.sections[0]!.triggers[0]!;
  expect(obsTrigger.start).toBe(100);
  expect(obsTrigger.end).toBe(900);
  expect(obsTrigger.scrub).toBe(true);
  expect(obsTrigger.pin).toBe(true);
});

it("normalizes malformed evidence leniently and never throws in manifest build", () => {
  const parsed = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [],
    evidence: { version: 99, triggers: "bad", tracks: [null, { selector: "x", channels: "bad", provenance: "nope" }] } as any,
  });
  if ("error" in parsed) throw new Error(parsed.error);
  expect(parsed.census.evidence).toBeDefined();
  expect(parsed.warnings.length).toBeGreaterThan(0);
  expect(parsed.census.evidence!.version).toBe(1);
  expect(parsed.census.evidence!.tracks[0]!.provenance).toBe("observed-time-series");
  const bad = buildMotionManifest(split, {
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    observedTracks: [],
    evidence: { version: 1, triggers: [null, { selector: 5 }], tracks: "bad" } as any,
  });
  expect(bad.evidence).toBeTruthy();
  expect(bad.evidence!.version).toBe(1);
});

it("normalizes direct hand-built evidence, redacts secrets, clamps invalid fields and copies it", () => {
  const secretSelector =
    "https://user:pw@example.com/" + "a".repeat(400) + "?token=TOPSECRET";
  const secretStyle = 'url("https://user:pw@example.com/' + "b".repeat(300) + '.png?token=TOPSECRET")';
  const handBuiltEvidence: any = {
    version: 99,
    scenes: [],
    triggers: [{
      id: "trg-1",
      sceneId: "scene-1",
      selector: secretSelector,
      trackIds: ["trk-1"],
      mechanism: "bogus-mechanism",
      kind: "bogus-kind",
      range: {
        startPx: 20, endPx: 10, scrollMode: "document", pin: true, pinSpacingPx: null,
        scrub: true, snap: null,
      },
      timing: {
        durationMs: 100, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null,
        easing: { raw: "ease-out", normalized: null, source: "unknown", fitError: null },
      },
      provenance: "bogus-provenance",
      confidence: 9,
      gaps: ["not-a-gap"],
    }],
    tracks: [{
      id: "trk-1",
      selector: secretSelector,
      channels: [{
        property: "opacity",
        provenance: "bogus-provenance",
        confidence: 9,
        gaps: ["not-a-gap"],
        keyframes: [{ offset: 5, value: secretStyle }],
      }],
      timing: {
        durationMs: 100, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null,
        easing: { raw: null, normalized: null, source: "unknown", fitError: null },
      },
      provenance: "bogus-provenance",
      confidence: 9,
      gaps: ["not-a-gap"],
    }],
    timelines: [],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: ["not-a-gap"],
    limitations: ["see https://user:pw@example.com/l?token=TOPSECRET " + "x".repeat(400)],
  };
  const handBuiltCensus = {
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    observedTracks: [],
    evidence: handBuiltEvidence,
  };
  const manifest = buildMotionManifest(split, handBuiltCensus as any);
  expect(manifest.evidence).toBeTruthy();
  expect(manifest.evidence).not.toBe(handBuiltEvidence);
  expect(manifest.evidence!.triggers[0]).not.toBe(handBuiltEvidence.triggers[0]);
  // Caller input is not mutated.
  expect(handBuiltEvidence.tracks[0].channels[0].keyframes[0].offset).toBe(5);

  const serialized = JSON.stringify(manifest);
  expect(serialized).not.toMatch(/TOPSECRET|user:pw@|token=/);
  expect(manifest.evidence!.version).toBe(1);
  const trigger = manifest.evidence!.triggers[0]!;
  const track = manifest.evidence!.tracks[0]!;
  const channel = track.channels[0]!;
  const keyframe = channel.keyframes[0]!;
  const validProvenance = new Set([
    "runtime-api", "cdp", "gsap-registry", "observed-time-series", "visual-inference",
  ]);
  expect(validProvenance.has(trigger.provenance)).toBe(true);
  expect(trigger.provenance).toBe("observed-time-series");
  expect(validProvenance.has(track.provenance)).toBe(true);
  expect(track.provenance).toBe("observed-time-series");
  expect(trigger.confidence).toBeLessThanOrEqual(1);
  expect(track.confidence).toBeLessThanOrEqual(1);
  expect(channel.confidence).toBeLessThanOrEqual(1);
  expect(keyframe.offset).toBeGreaterThanOrEqual(0);
  expect(keyframe.offset).toBeLessThanOrEqual(1);
  expect(String(keyframe.value).length).toBeLessThanOrEqual(MOTION_EVIDENCE_LIMITS.maxValueChars);
  expect(trigger.selector.length).toBeGreaterThan(0);
  expect(trigger.selector.length).toBeLessThanOrEqual(MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  expect(track.selector.length).toBeLessThanOrEqual(MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  expect(trigger.mechanism).toBe("unknown");
  expect(trigger.kind).toBe("animation");
  expect(trigger.gaps).toEqual([]);
  expect(track.gaps).toEqual([]);
  expect(manifest.evidence!.limitations.every((l) => l.length <= MOTION_EVIDENCE_LIMITS.maxFreeTextChars)).toBe(true);
});

it("retains observed keyframes/props when a CDP-only evidence trigger has empty projected channels", () => {
  const selector = "#hero .title";
  const graph = buildMotionEvidenceGraph({
    cdp: [{
      id: "cdp-1", kind: "started", type: "CSSTransition", name: "opacity",
      playState: "running", currentTimeMs: 10, durationMs: 250, easing: "ease-out",
      targetSelector: selector,
    }],
  }).graph;
  expect(graph.tracks[0]!.channels).toEqual([]);
  const parsed = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    observed: {
      tracks: [{
        selector, tag: "h1", props: ["opacity", "transform"], startPx: 0, endPx: 900,
        scrub: true, pin: false, source: "observed",
        keyframes: [
          { progress: 0, styles: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" } },
          { progress: 1, styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" } },
        ],
      }],
    },
    evidence: graph,
  });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  const trigger = manifest.sections[0]!.triggers.find((t) => t.selector === selector)!;
  expect(trigger).toBeTruthy();
  expect(trigger.props).toEqual(["opacity", "transform"]);
  expect(trigger.keyframes).toEqual([
    { progress: 0, styles: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" } },
    { progress: 1, styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" } },
  ]);
});

it("scaffolds evidence from root or scrollCensus and attaches variants", () => {
  const graph = buildMotionEvidenceGraph({
    scroll: scrollRaw(),
    variants: [{ kind: "reducedMotion", value: "reduce", motion: "none", trackCount: 0, triggerCount: 0, interactionCount: 0, gaps: [] }],
  }).graph;
  const bands = {
    url: "https://example.test", title: "x", totalHeight: 2000,
    bands: [{ index: 0, tag: "section", label: "#hero", background: "", offsetTop: 0, height: 1000, textStart: "" }],
  };
  for (const input of [
    { bands, scrollCensus: { anims: [], gsapTriggers: [], scrubCurves: [], evidence: graph } },
    { bands, scrollCensus: { anims: [], gsapTriggers: [], scrubCurves: [] }, evidence: graph },
    { bands, evidence: graph },
  ]) {
    const result = scaffoldMotionManifest(input);
    if ("error" in result) throw new Error(result.error);
    expect(result.manifest.evidence).toBeTruthy();
    expect(result.manifest.variants).toHaveLength(1);
    expect(result.manifest.sections[0]!.triggers).toHaveLength(1);
    expect(result.warnings.join(" ")).not.toContain("no anims or gsapTriggers");
  }
  // Neither census nor root evidence keeps the legacy error contract.
  const missing = scaffoldMotionManifest({ bands });
  expect("error" in missing).toBe(true);
});
