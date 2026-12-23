import { describe, expect, it } from "vitest";
import type { HandlerContext } from "../src/server/context.js";
import { analyze_scroll_map } from "../src/server/handlers/motion.js";
import { captureScrollCensus } from "../src/census.js";
import type { ScrollCensus, ScrollScan } from "../src/census.js";
import type { MotionEvidenceGraph } from "../src/motion-evidence.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

const graph = () => buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;

const fakeCensus = (evidence: MotionEvidenceGraph): ScrollCensus => ({
  url: "https://example.com",
  capturedAt: 1700000000000,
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
  gsapTriggers: [],
  gsapRegistryCount: 0,
  reducedMotion: false,
  evidence,
});

const ctxWith = (scrollMapFn: HandlerContext["deps"]["scrollMapFn"]): HandlerContext =>
  ({ deps: { scrollMapFn } } as unknown as HandlerContext);

const bodyOf = (res: { content: unknown[] }): any => JSON.parse((res.content[0] as { text: string }).text);

describe("analyze_scroll_map motionEvidence wiring", () => {
  it("forwards motionEvidence and returns additive evidence", async () => {
    const seen: unknown[] = [];
    const evidence = graph();
    const h = analyze_scroll_map(ctxWith(async (_url, opts) => {
      seen.push(opts);
      return { ...fakeCensus(evidence), _opts: opts } as any;
    }), { url: "https://example.com", motionEvidence: true });
    const res = await h;
    expect(res.isError).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ motionEvidence: true });
    const body = bodyOf(res as any);
    expect(body.evidence).toBeTruthy();
    expect(body.evidence.triggers[0].selector).toContain("div:nth-of-type(1)");
  });

  it("omits evidence in compact mode and adds an evidenceNote mentioning compact mode", async () => {
    const evidence = graph();
    const res = await analyze_scroll_map(ctxWith(async () => fakeCensus(evidence)), {
      url: "https://example.com",
      motionEvidence: true,
      compact: true,
    });
    expect(res.isError).toBeUndefined();
    const body = bodyOf(res as any);
    expect(body.evidence).toBeUndefined();
    expect(body.evidenceNote).toContain("compact");
    expect(body.evidenceNote).toBe("motion evidence is omitted in compact mode; rerun with compact=false");
    expect(body.anims).toBeUndefined();
    expect(body.animCount).toBe(0);
  });

  it("omits evidenceNote in full mode", async () => {
    const evidence = graph();
    const res = await analyze_scroll_map(ctxWith(async () => fakeCensus(evidence)), {
      url: "https://example.com",
      motionEvidence: true,
    });
    const body = bodyOf(res as any);
    expect(body.evidence).toBeTruthy();
    expect(body.evidenceNote).toBeUndefined();
  });
});

describe("captureScrollCensus motionEvidence wiring", () => {
  const currentScan: ScrollScan = {
    anims: [],
    smilSelectors: [],
    nativeTimelines: [],
    gsapTriggers: [],
    gsapRegistryTotal: 0,
    startHeight: 5000,
    documentHeight: 5000,
  };

  function censusHarness() {
    const calls: string[] = [];
    const fakePage = {
      addInitScript: async () => {
        calls.push("init-script");
      },
      goto: async () => {
        calls.push("goto");
      },
      waitForTimeout: async () => {},
      evaluate: async (fn: unknown) => {
        const src = String(fn);
        if (src.includes("delete g.__aww_rec_states")) {
          calls.push("recorder-cleanup");
          return undefined;
        }
        if (src.includes("getAnimations")) {
          calls.push("census");
          return currentScan;
        }
        if (src.includes("const step = 450")) {
          calls.push("prescroll");
          return { scrollRoot: null, scrollHeight: 5000, clientHeight: 1000 };
        }
        if (src.includes("removeMarkers") && src.includes("MAX_SIBLING_STEPS")) {
          calls.push("evidence-root");
          return 5000; // invalid root => evidence capture fails partially
        }
        if (src.includes("documentElement")) return 5000;
        calls.push("eval");
        return undefined;
      },
    };
    const loader = async () => ({
      chromium: { launch: async () => ({ newPage: async () => fakePage, close: async () => {} }) },
    });
    return { loader, calls };
  }

  it("leaves payloads lean when motionEvidence is off", async () => {
    const harness = censusHarness();
    const result = await captureScrollCensus("https://example.com", { loader: harness.loader });
    if ("error" in result) throw new Error(result.error);
    expect("evidence" in result).toBe(false);
    expect(harness.calls.filter((c) => c === "init-script")).toHaveLength(1);
  });

  it("installs the recorder before goto and attaches partial evidence on capture failure instead of failing the census", async () => {
    const harness = censusHarness();
    const result = await captureScrollCensus("https://example.com", {
      loader: harness.loader,
      motionEvidence: true,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.evidence).toBeDefined();
    expect(result.evidence!.truncated).toBe(true);
    expect(result.evidence!.limitations.length).toBeGreaterThan(0);
    expect(result.evidence!.gaps.length).toBeGreaterThan(0);
    expect(result.acquisition).toBeDefined();
    const firstGoto = harness.calls.indexOf("goto");
    expect(firstGoto).toBeGreaterThan(0);
    const primaryInitCount = harness.calls
      .slice(0, firstGoto)
      .filter((c) => c === "init-script").length;
    expect(primaryInitCount).toBeGreaterThanOrEqual(2);
    const evidenceIndex = harness.calls.indexOf("evidence-root");
    const prescrollIndex = harness.calls.indexOf("prescroll");
    expect(evidenceIndex).toBeGreaterThanOrEqual(0);
    expect(prescrollIndex).toBeGreaterThan(evidenceIndex);
    expect(harness.calls).toContain("recorder-cleanup");
  });
});
