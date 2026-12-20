import { describe, expect, it } from "vitest";
import { buildMotionManifest, normalizeScrollCensus, scaffoldMotionManifest } from "../src/motion-manifest.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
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
  const bad = buildMotionManifest(split, {
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    observedTracks: [],
    evidence: { version: 1, triggers: [null, { selector: 5 }], tracks: "bad" } as any,
  });
  expect(bad.evidence).toBeTruthy();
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
  ]) {
    const result = scaffoldMotionManifest(input);
    if ("error" in result) throw new Error(result.error);
    expect(result.manifest.evidence).toBeTruthy();
    expect(result.manifest.variants).toHaveLength(1);
    expect(result.manifest.sections[0]!.triggers).toHaveLength(1);
    expect(result.warnings.join(" ")).not.toContain("no anims or gsapTriggers");
  }
});
