import { describe, expect, it, vi } from "vitest";
import {
  EXTRACT_BLOCKS_SNIPPET,
  FIDELITY_LIMITS,
  FIDELITY_STYLE_PROPS,
  WAIT_READY_SNIPPET,
  ciede2000,
  colorDelta,
  colorSimilarity,
  compareFidelityBlocks,
  diffRgbaYiq,
  emptyFidelityMetrics,
  fidelityTamperGuardSource,
  matchFidelityBlocks,
  parseCssColor,
  rectCenterDistance,
  rectIoU,
  rectMetrics,
  rectSizeSimilarity,
  sanitizeBlockExtraction,
  sorensenDice,
  srgbToLab,
  verifyFidelity,
} from "../src/fidelity.js";
import type {
  FidelityBlock,
  FidelityRect,
  FidelityResult,
} from "../src/fidelity.js";

const rect = (x: number, y: number, width: number, height: number): FidelityRect => ({
  x,
  y,
  width,
  height,
});

const textBlock = (
  tag: string,
  text: string,
  r: FidelityRect,
  styles: Record<string, string> = { color: "rgb(0, 0, 0)", fontSize: "16px" },
): FidelityBlock => ({ kind: "text", tag, text, rect: r, styles });

const mediaBlock = (
  tag: string,
  r: FidelityRect,
  styles: Record<string, string> = {},
): FidelityBlock => ({ kind: "media", tag, rect: r, styles });

const rawText = (
  tag: string,
  text: string,
  r: FidelityRect,
  styles: Record<string, string> = { color: "rgb(0, 0, 0)", fontSize: "16px" },
) => ({ kind: "text" as const, tag, text, rect: r, styles });

const rawMedia = (tag: string, r: FidelityRect, styles: Record<string, string> = {}) => ({
  kind: "media" as const,
  tag,
  rect: r,
  styles,
});

const extraction = (blocks: unknown[], extra: Record<string, unknown> = {}) => ({
  blocks,
  truncated: false,
  textTruncated: false,
  styleTruncated: false,
  scanned: blocks.length,
  ...extra,
});

function fakePlaywright(
  opts: {
    refRaw?: unknown;
    buildRaw?: unknown;
    refGotoError?: Error;
    buildGotoError?: Error;
    refEvaluateError?: Error;
    buildEvaluateError?: Error;
    refScreenshotError?: Error;
    buildScreenshotError?: Error;
    pixelRaw?: unknown;
    pixelEvaluateError?: Error;
    hangLoader?: boolean;
    loaderError?: Error;
    launchError?: Error;
    refGotoHang?: boolean;
    buildGotoHang?: boolean;
    refWaitHang?: boolean;
    onGoto?: (kind: string) => void;
    onWait?: (kind: string, ms: number) => void;
  } = {},
) {
  const closed: string[] = [];
  const waits: number[] = [];
  const launches: any[] = [];
  const gotoCalls: Array<{ kind: string; url: string; waitUntil: string }> = [];
  const contexts: any[] = [];
  const evaluations: Array<{ kind: string; arg: any }> = [];
  let screenshots = 0;
  const kinds = ["reference", "build", "comparator"];
  let contextIndex = 0;
  const makePage = (kind: string) => ({
    setDefaultTimeout: vi.fn(),
    addInitScript: vi.fn(async () => undefined),
    goto: vi.fn(async (url: string, options?: any) => {
      gotoCalls.push({ kind, url, waitUntil: String(options?.waitUntil ?? "") });
      opts.onGoto?.(kind);
      if (kind === "reference" && opts.refGotoHang) return new Promise<never>(() => undefined);
      if (kind === "build" && opts.buildGotoHang) return new Promise<never>(() => undefined);
      if (kind === "reference" && opts.refGotoError) throw opts.refGotoError;
      if (kind === "build" && opts.buildGotoError) throw opts.buildGotoError;
    }),
    waitForTimeout: vi.fn(async (ms: number) => {
      waits.push(ms);
      opts.onWait?.(kind, ms);
      if (kind === "reference" && opts.refWaitHang) return new Promise<never>(() => undefined);
    }),
    screenshot: vi.fn(async () => {
      screenshots++;
      if (kind === "reference") {
        if (opts.refScreenshotError) throw opts.refScreenshotError;
        return Buffer.from([1, 2, 3]);
      }
      if (kind === "build") {
        if (opts.buildScreenshotError) throw opts.buildScreenshotError;
        return Buffer.from([4, 5, 6]);
      }
      return Buffer.from([7]);
    }),
    evaluate: vi.fn(async (_fn: unknown, arg: any) => {
      evaluations.push({ kind, arg });
      if (kind === "comparator") {
        if (opts.pixelEvaluateError) throw opts.pixelEvaluateError;
        return (
          opts.pixelRaw ?? {
            width: 1440,
            height: 900,
            changedPixelFraction: 0.125,
            meanAbsoluteChannelError: 0.0625,
            threshold: 0.1,
          }
        );
      }
      if (arg && typeof arg === "object" && "maxBlocks" in arg) {
        if (kind === "reference") {
          if (opts.refEvaluateError) throw opts.refEvaluateError;
          return opts.refRaw ?? extraction([rawText("h1", "Hello world", rect(0, 0, 400, 60))]);
        }
        if (opts.buildEvaluateError) throw opts.buildEvaluateError;
        return opts.buildRaw ?? extraction([rawText("h1", "Hello world", rect(0, 0, 400, 60))]);
      }
      return true;
    }),
    close: vi.fn(async () => {
      closed.push(`${kind}-page`);
    }),
  });
  const browser = {
    newContext: vi.fn(async (contextOptions: any) => {
      const kind = kinds[contextIndex] ?? `extra-${contextIndex}`;
      contextIndex++;
      const page = makePage(kind);
      const context = {
        kind,
        options: contextOptions,
        route: vi.fn(async () => undefined),
        on: vi.fn(),
        newPage: vi.fn(async () => page),
        close: vi.fn(async () => {
          closed.push(`${kind}-context`);
        }),
      };
      contexts.push({ context, page });
      return context;
    }),
    close: vi.fn(async () => {
      closed.push("browser");
    }),
  };
  const chromium = {
    launch: vi.fn(async (options?: any) => {
      launches.push(options);
      if (opts.launchError) throw opts.launchError;
      return browser;
    }),
  };
  const loader = opts.hangLoader
    ? () => new Promise<any>(() => undefined)
    : opts.loaderError
      ? async () => {
          throw opts.loaderError;
        }
      : async () => ({ chromium });
  return {
    loader,
    closed,
    waits,
    launches,
    gotoCalls,
    contexts,
    evaluations,
    browser,
    chromium,
    get screenshots() {
      return screenshots;
    },
  };
}

function fakeElement(input: {
  tagName: string;
  text?: string;
  childNodes?: any[];
  rect?: { left: number; top: number; width: number; height: number };
  computed?: Record<string, string>;
  closest?: any;
}) {
  const computed = {
    display: "block",
    visibility: "visible",
    opacity: "1",
    ...(input.computed ?? {}),
  };
  return {
    tagName: input.tagName,
    id: "",
    classList: [],
    childNodes:
      input.childNodes ??
      (input.text !== undefined ? [{ nodeType: 3, nodeValue: input.text }] : []),
    closest: input.closest ?? (() => null),
    getBoundingClientRect: () =>
      input.rect ?? { left: 0, top: 0, width: 200, height: 40 },
    _computed: computed,
  };
}

function withFakeDom<T>(
  dom: {
    document?: any;
    getComputedStyle?: any;
    scrollX?: number;
    scrollY?: number;
  },
  run: () => T,
): T {
  const g = globalThis as any;
  const saved = {
    document: g.document,
    getComputedStyle: g.getComputedStyle,
    scrollX: g.scrollX,
    scrollY: g.scrollY,
  };
  if ("document" in dom) g.document = dom.document;
  if ("getComputedStyle" in dom) g.getComputedStyle = dom.getComputedStyle;
  g.scrollX = dom.scrollX ?? 0;
  g.scrollY = dom.scrollY ?? 0;
  try {
    return run();
  } finally {
    g.document = saved.document;
    g.getComputedStyle = saved.getComputedStyle;
    g.scrollX = saved.scrollX;
    g.scrollY = saved.scrollY;
  }
}

describe("sorensenDice", () => {
  it("returns 1 for identical normalized text and 0 for disjoint or empty", () => {
    expect(sorensenDice("Hello   World", " hello world ")).toBe(1);
    expect(sorensenDice("alpha", "omega")).toBe(0);
    expect(sorensenDice("", "text")).toBe(0);
    expect(sorensenDice("", "")).toBe(0);
  });

  it("computes multiset bigram Dice coefficient symmetrically", () => {
    // night: ni,ig,gh,ht (4) / nacht: na,ac,ch,ht (4), intersection ht (1)
    expect(sorensenDice("night", "nacht")).toBeCloseTo(0.25, 10);
    expect(sorensenDice("nacht", "night")).toBeCloseTo(0.25, 10);
    expect(sorensenDice("a", "a")).toBe(1);
    expect(sorensenDice("a", "b")).toBe(0);
  });
});

describe("rect metrics", () => {
  it("computes IoU for identical, disjoint and partial overlap", () => {
    expect(rectIoU(rect(0, 0, 100, 100), rect(0, 0, 100, 100))).toBe(1);
    expect(rectIoU(rect(0, 0, 100, 100), rect(200, 0, 100, 100))).toBe(0);
    expect(rectIoU(rect(0, 0, 100, 100), rect(50, 0, 100, 100))).toBeCloseTo(1 / 3, 10);
  });

  it("computes area-ratio size similarity and center distance", () => {
    expect(rectSizeSimilarity(rect(0, 0, 100, 100), rect(10, 10, 50, 100))).toBeCloseTo(0.5, 10);
    expect(rectSizeSimilarity(rect(0, 0, 0, 100), rect(0, 0, 10, 10))).toBe(0);
    expect(rectCenterDistance(rect(0, 0, 100, 100), rect(100, 0, 100, 100))).toBe(100);
  });

  it("normalizes position by the viewport diagonal and clamps to 0..1", () => {
    // viewport 300x400 -> diagonal 500
    const viewport = { width: 300, height: 400 };
    const m = rectMetrics(rect(0, 0, 100, 100), rect(150, 0, 100, 100), viewport);
    expect(m.centerDistancePx).toBe(150);
    expect(m.centerDistanceNormalized).toBeCloseTo(0.3, 10);
    expect(m.position).toBeCloseTo(0.7, 10);
    const far = rectMetrics(rect(0, 0, 100, 100), rect(3000, 4000, 100, 100), viewport);
    expect(far.centerDistanceNormalized).toBe(1);
    expect(far.position).toBe(0);
    expect(m.overlap).toBeCloseTo(rectIoU(rect(0, 0, 100, 100), rect(150, 0, 100, 100)), 10);
  });
});

describe("color (sRGB -> Lab / CIEDE2000)", () => {
  it("parses hex, rgb()/rgba() and rejects invalid values", () => {
    expect(parseCssColor("#f00")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseCssColor("#ff000080")).toEqual({ r: 255, g: 0, b: 0, a: 128 / 255 });
    expect(parseCssColor("rgb(255, 0, 0)")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseCssColor("rgba(255 0 0 / 50%)")).toEqual({ r: 255, g: 0, b: 0, a: 0.5 });
    expect(parseCssColor("transparent")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseCssColor("not-a-color")).toBeNull();
    expect(parseCssColor("")).toBeNull();
  });

  it("converts sRGB primaries to Lab", () => {
    const red = srgbToLab({ r: 255, g: 0, b: 0 });
    expect(red.L).toBeCloseTo(53.2408, 3);
    expect(red.a).toBeCloseTo(80.0925, 3);
    expect(red.b).toBeCloseTo(67.2032, 3);
    const white = srgbToLab({ r: 255, g: 255, b: 255 });
    expect(white.L).toBeCloseTo(100, 4);
    expect(white.a).toBeCloseTo(0, 4);
    expect(white.b).toBeCloseTo(0, 4);
    const black = srgbToLab({ r: 0, g: 0, b: 0 });
    expect(black.L).toBeCloseTo(0, 6);
  });

  it("matches Sharma CIEDE2000 reference values", () => {
    expect(ciede2000({ L: 50, a: 2.6772, b: -79.7751 }, { L: 50, a: 0, b: -82.7485 })).toBeCloseTo(
      2.0425,
      4,
    );
    expect(ciede2000({ L: 50, a: 2.5, b: 0 }, { L: 50, a: 2.5, b: 0 })).toBe(0);
    // Black vs white is the maximum achromatic delta.
    expect(ciede2000(srgbToLab({ r: 0, g: 0, b: 0 }), srgbToLab({ r: 255, g: 255, b: 255 }))).toBeCloseTo(
      100,
      4,
    );
  });

  it("computes color deltas and similarities from CSS strings", () => {
    expect(colorDelta("#ff0000", "rgb(255, 0, 0)")).toBeCloseTo(0, 6);
    expect(colorDelta("#000000", "#ffffff")).toBeCloseTo(100, 4);
    expect(colorDelta("#ff0000", "#0000ff")).toBeGreaterThan(50);
    expect(colorDelta("bogus", "#ffffff")).toBeNull();
    expect(colorDelta("transparent", "#ffffff")).toBeNull();
    expect(colorSimilarity("#ff0000", "#ff0000")).toBe(1);
    expect(colorSimilarity("#000000", "#ffffff")).toBe(0);
  });
});

describe("diffRgbaYiq", () => {
  const pixel = (r: number, g: number, b: number) => [r, g, b, 255];

  it("reports identical buffers as unchanged", () => {
    const data = [...pixel(255, 0, 0), ...pixel(10, 20, 30)];
    expect(diffRgbaYiq(data, data, 0.1)).toEqual({
      changedPixelFraction: 0,
      meanAbsoluteChannelError: 0,
    });
  });

  it("counts white vs black as changed with full channel error", () => {
    const ref = [...pixel(255, 255, 255)];
    const build = [...pixel(0, 0, 0)];
    const metrics = diffRgbaYiq(ref, build, 0.1);
    expect(metrics.changedPixelFraction).toBe(1);
    expect(metrics.meanAbsoluteChannelError).toBe(1);
  });

  it("applies the YIQ-like perceived threshold", () => {
    // 5-level grey delta -> Y'IQ delta 5/255 ≈ 0.0196 (below 0.1, above 0.01)
    const ref = [...pixel(100, 100, 100)];
    const build = [...pixel(105, 105, 105)];
    expect(diffRgbaYiq(ref, build, 0.1).changedPixelFraction).toBe(0);
    expect(diffRgbaYiq(ref, build, 0.01).changedPixelFraction).toBe(1);
    expect(diffRgbaYiq(ref, build, 0.1).meanAbsoluteChannelError).toBeCloseTo(5 / 255, 10);
  });

  it("averages across pixels", () => {
    const ref = [...pixel(255, 255, 255), ...pixel(10, 10, 10)];
    const build = [...pixel(0, 0, 0), ...pixel(10, 10, 10)];
    const metrics = diffRgbaYiq(ref, build, 0.1);
    expect(metrics.changedPixelFraction).toBe(0.5);
    expect(metrics.meanAbsoluteChannelError).toBeCloseTo(0.5, 10);
  });
});

describe("matchFidelityBlocks", () => {
  const viewport = { width: 1440, height: 900 };

  it("matches only same-kind blocks and prefers text+geometry", () => {
    const ref = [
      textBlock("h1", "hello world", rect(0, 0, 400, 60)),
      mediaBlock("img", rect(0, 100, 300, 200)),
    ];
    const build = [
      mediaBlock("svg", rect(0, 0, 400, 60)),
      textBlock("h1", "hello world", rect(2, 0, 400, 60)),
      mediaBlock("img", rect(0, 100, 300, 200)),
    ];
    const matches = matchFidelityBlocks(ref, build, viewport);
    expect(matches.map((m) => [m.referenceIndex, m.buildIndex])).toEqual([
      [0, 1],
      [1, 2],
    ]);
    expect(matches[0]!.textSimilarity).toBe(1);
    expect(matches[1]!.textSimilarity).toBeNull();
    expect(matches[1]!.overlap).toBe(1);
    expect(matches[1]!.position).toBe(1);
  });

  it("matches media by geometry alone regardless of tag", () => {
    const ref = [mediaBlock("img", rect(100, 100, 200, 100))];
    const build = [mediaBlock("video", rect(102, 100, 200, 100))];
    const matches = matchFidelityBlocks(ref, build, viewport);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.buildIndex).toBe(0);
    expect(matches[0]!.textSimilarity).toBeNull();
  });

  it("breaks score ties deterministically by indices", () => {
    const ref = [
      textBlock("p", "same", rect(0, 0, 100, 20)),
      textBlock("p", "same", rect(0, 0, 100, 20)),
    ];
    const build = [
      textBlock("p", "same", rect(0, 0, 100, 20)),
      textBlock("p", "same", rect(0, 0, 100, 20)),
    ];
    const matches = matchFidelityBlocks(ref, build, viewport);
    expect(matches.map((m) => [m.referenceIndex, m.buildIndex])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it("does not match unrelated blocks below the score threshold", () => {
    const ref = [textBlock("h1", "alpha", rect(0, 0, 100, 20))];
    const build = [textBlock("h1", "zulu", rect(1300, 850, 100, 20))];
    expect(matchFidelityBlocks(ref, build, viewport)).toEqual([]);
  });
});

describe("compareFidelityBlocks", () => {
  const viewport = { width: 1440, height: 900 };

  it("identical pages score 1 across every metric with no deltas", () => {
    const blocks = [
      textBlock("h1", "Hello world", rect(0, 0, 400, 60), {
        color: "rgb(0, 0, 0)",
        fontSize: "32px",
        backgroundColor: "rgb(255, 255, 255)",
      }),
      mediaBlock("img", rect(0, 100, 300, 200), { borderRadius: "8px", display: "block" }),
    ];
    const result = compareFidelityBlocks({
      reference: blocks,
      build: blocks.map((b) => ({ ...b, rect: { ...b.rect }, styles: { ...b.styles } })),
      viewport,
    });
    expect(result.status).toBe("comparable");
    expect(result.metrics).toEqual({
      blockMatch: 1,
      text: 1,
      position: 1,
      overlap: 1,
      size: 1,
      color: 1,
      style: 1,
    });
    expect(result.counts).toEqual({
      referenceBlocks: 2,
      buildBlocks: 2,
      matched: 2,
      refOnly: 0,
      buildOnly: 0,
      truncated: false,
    });
    expect(result.deltas).toEqual([]);
    expect(result.limitations).toEqual([]);
  });

  it("reports matched deltas with rect delta, changed styles, color delta and issues", () => {
    const ref = [
      textBlock("h1", "Hello world", rect(0, 0, 200, 50), {
        color: "rgb(0, 0, 0)",
        fontSize: "32px",
        backgroundColor: "rgb(255, 255, 255)",
      }),
    ];
    const build = [
      textBlock("h1", "Hallo world", rect(10, 0, 200, 50), {
        color: "rgb(255, 0, 0)",
        fontSize: "24px",
        backgroundColor: "rgb(255, 255, 255)",
      }),
    ];
    const result = compareFidelityBlocks({ reference: ref, build, viewport });
    expect(result.status).toBe("comparable");
    expect(result.counts.matched).toBe(1);
    expect(result.metrics.text).toBeLessThan(1);
    expect(result.metrics.position).toBeLessThan(1);
    expect(result.metrics.overlap).toBeLessThan(1);
    expect(result.metrics.size).toBe(1);
    expect(result.metrics.color).not.toBeNull();
    expect(result.metrics.color!).toBeLessThan(1);
    expect(result.metrics.style).not.toBeNull();
    expect(result.metrics.style!).toBeLessThan(1);
    expect(result.deltas).toHaveLength(1);
    const delta = result.deltas[0]!;
    expect(delta.status).toBe("matched");
    expect(delta.kind).toBe("text");
    expect(delta.label).toBe('h1 "Hello world"');
    expect(delta.referenceIndex).toBe(0);
    expect(delta.buildIndex).toBe(0);
    expect(delta.referenceRect).toEqual(rect(0, 0, 200, 50));
    expect(delta.buildRect).toEqual(rect(10, 0, 200, 50));
    expect(delta.rectDelta).toEqual({ x: 10, y: 0, width: 0, height: 0 });
    expect(delta.changedStyles).toEqual(["color", "fontSize"]);
    expect(delta.colorDelta).toBeGreaterThan(0);
    expect(delta.issues.some((i) => i.includes("text differs"))).toBe(true);
    expect(delta.issues.some((i) => i.includes("position delta"))).toBe(true);
    expect(delta.issues.some((i) => i.includes("overlap"))).toBe(true);
    expect(delta.issues.some((i) => i.includes("color delta"))).toBe(true);
    expect(delta.issues.some((i) => i.includes("style changed"))).toBe(true);
    expect(delta.severity).toBeGreaterThan(0);
    expect(delta.severity).toBeLessThanOrEqual(1);
  });

  it("includes reference-only and build-only deltas sorted first (severity 1)", () => {
    const ref = [
      textBlock("h1", "Shared", rect(0, 0, 400, 60)),
      textBlock("p", "Only reference", rect(0, 500, 300, 30)),
    ];
    const build = [
      textBlock("h1", "Shared", rect(0, 0, 400, 60)),
      mediaBlock("img", rect(800, 700, 200, 100)),
    ];
    const result = compareFidelityBlocks({ reference: ref, build, viewport });
    expect(result.counts).toMatchObject({
      referenceBlocks: 2,
      buildBlocks: 2,
      matched: 1,
      refOnly: 1,
      buildOnly: 1,
    });
    expect(result.deltas.map((d) => d.status)).toEqual(["reference-only", "build-only"]);
    expect(result.deltas[0]).toMatchObject({
      kind: "text",
      referenceIndex: 1,
      buildIndex: null,
      referenceRect: rect(0, 500, 300, 30),
      buildRect: null,
      rectDelta: null,
      issues: ["missing from build"],
      severity: 1,
    });
    expect(result.deltas[1]).toMatchObject({
      kind: "media",
      referenceIndex: null,
      buildIndex: 1,
      referenceRect: null,
      buildRect: rect(800, 700, 200, 100),
      issues: ["extra in build"],
      severity: 1,
    });
  });

  it("uses null (not fake 1) for metrics with no comparable matched data", () => {
    const ref = [textBlock("h1", "alpha", rect(0, 0, 100, 20), {})];
    const build = [mediaBlock("img", rect(0, 0, 100, 20), {})];
    const result = compareFidelityBlocks({ reference: ref, build, viewport });
    expect(result.status).toBe("comparable");
    expect(result.metrics).toEqual({
      blockMatch: 0,
      text: null,
      position: null,
      overlap: null,
      size: null,
      color: null,
      style: null,
    });
    expect(result.counts.matched).toBe(0);
    expect(result.deltas.map((d) => d.status)).toEqual(["reference-only", "build-only"]);
  });

  it("is inconclusive with null metrics when either side has no blocks", () => {
    for (const [reference, build] of [
      [[], []],
      [[textBlock("h1", "Hello", rect(0, 0, 100, 30))], []],
      [[], [textBlock("h1", "Hello", rect(0, 0, 100, 30))]],
    ] as Array<[FidelityBlock[], FidelityBlock[]]>) {
      const result = compareFidelityBlocks({ reference, build, viewport, truncated: true });
      expect(result.status).toBe("inconclusive");
      expect(result.metrics).toEqual(emptyFidelityMetrics());
      expect(Object.values(result.metrics).every((v) => v === null)).toBe(true);
      expect(result.counts.referenceBlocks).toBe(reference.length);
      expect(result.counts.buildBlocks).toBe(build.length);
      expect(result.counts.matched).toBe(0);
      expect(result.counts.truncated).toBe(true);
      expect(result.deltas).toEqual([]);
      expect(result.error).toMatch(/no visible DOM blocks/);
      expect(result.limitations.length).toBeGreaterThan(0);
    }
  });

  it("normalizes color strings for the style metric", () => {
    const ref = [textBlock("p", "Hi", rect(0, 0, 100, 30), { color: "#ff0000" })];
    const build = [
      textBlock("p", "Hi", rect(0, 0, 100, 30), { color: "rgb(255, 0, 0)" }),
    ];
    const result = compareFidelityBlocks({ reference: ref, build, viewport });
    expect(result.metrics.color).toBe(1);
    expect(result.metrics.style).toBe(1);
    expect(result.deltas).toEqual([]);
  });

  it("keeps color and style null when matched blocks share no style props", () => {
    const ref = [textBlock("p", "Hi", rect(0, 0, 100, 30), {})];
    const build = [textBlock("p", "Hi", rect(0, 0, 100, 30), {})];
    const result = compareFidelityBlocks({ reference: ref, build, viewport });
    expect(result.metrics.color).toBeNull();
    expect(result.metrics.style).toBeNull();
    expect(result.metrics.text).toBe(1);
  });

  it("compares text color only; media colors do not feed the color metric", () => {
    const ref = [
      mediaBlock("img", rect(0, 0, 100, 100), {
        color: "#000000",
        backgroundColor: "#ffffff",
      }),
    ];
    const build = [
      mediaBlock("img", rect(0, 0, 100, 100), {
        color: "#ff0000",
        backgroundColor: "#ffffff",
      }),
    ];
    const result = compareFidelityBlocks({ reference: ref, build, viewport });
    expect(result.metrics.color).toBeNull();
    expect(result.metrics.style).toBe(0.5);
    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0]!.colorDelta).toBeNull();
    expect(result.deltas[0]!.changedStyles).toEqual(["color"]);
  });

  it("caps deltas at the 25 worst entries sorted by severity", () => {
    const reference: FidelityBlock[] = [];
    const build: FidelityBlock[] = [];
    for (let i = 0; i < 30; i++) {
      const r = rect(10, i * 30, 200, 20);
      reference.push(textBlock("p", `item ${i}`, r));
      build.push(textBlock("p", `item ${i}`, { ...r, x: r.x + (i + 1) * 2 }));
    }
    const result = compareFidelityBlocks({ reference, build, viewport });
    expect(result.deltas).toHaveLength(FIDELITY_LIMITS.deltaCap);
    const severities = result.deltas.map((d) => d.severity);
    expect([...severities].sort((a, b) => b - a)).toEqual(severities);
    // Largest shift (index 29) is the worst entry.
    expect(result.deltas[0]!.referenceIndex).toBe(29);
    expect(result.limitations.some((l) => l.includes("capped at the 25 worst"))).toBe(true);

    const two = compareFidelityBlocks({ reference, build, viewport, maxDeltas: 2 });
    expect(two.deltas).toHaveLength(2);
    expect(two.limitations.some((l) => l.includes("capped at the 2 worst of 30"))).toBe(true);
  });

  it("marks truncated comparisons and redacts URLs in delta labels", () => {
    const ref = [
      textBlock("p", "Visit https://secret.test/path?token=abc123 now", rect(0, 0, 200, 30)),
    ];
    const build = [
      textBlock("p", "Visit https://secret.test/path?token=abc123 now", rect(5, 0, 200, 30)),
    ];
    const result = compareFidelityBlocks({ reference: ref, build, viewport, truncated: true });
    expect(result.counts.truncated).toBe(true);
    expect(result.limitations.some((l) => l.includes("truncated"))).toBe(true);
    expect(result.deltas).toHaveLength(1);
    expect(result.deltas[0]!.label).toContain("secret.test/path");
    expect(result.deltas[0]!.label).not.toContain("token");
    expect(result.deltas[0]!.label).not.toContain("abc123");
  });
});

describe("sanitizeBlockExtraction", () => {
  it("filters invalid blocks and caps text, styles and block count", () => {
    const longText = "x".repeat(FIDELITY_LIMITS.maxTextChars + 25);
    const longStyle = "y".repeat(FIDELITY_LIMITS.maxStyleChars + 25);
    const raw = {
      blocks: [
        { kind: "text", tag: "H1", text: `  ${longText}  `, rect: rect(0, 0, 100, 20), styles: { color: longStyle, evil: "drop-me", fontSize: "20px" } },
        { kind: "text", tag: "p", text: "   ", rect: rect(0, 30, 100, 20), styles: {} },
        { kind: "video", tag: "img", rect: rect(0, 0, 10, 10), styles: {} },
        { kind: "media", tag: "img", rect: rect(0, 0, 0, 10), styles: {} },
        { kind: "media", tag: "svg", rect: rect(0, 0, 10, -2), styles: {} },
        { kind: "media", tag: "img", rect: rect(5, 5, 80, 40), styles: { borderRadius: "8px" } },
        { kind: "text", tag: "p", text: "third", rect: rect(0, 60, 100, 20), styles: {} },
      ],
      truncated: false,
      textTruncated: true,
      styleTruncated: false,
      scanned: 7,
    };
    const out = sanitizeBlockExtraction(raw, 2);
    expect(out.blocks).toHaveLength(2);
    expect(out.truncated).toBe(true);
    expect(out.textTruncated).toBe(true);
    expect(out.scanned).toBe(7);
    expect(out.blocks[0]).toMatchObject({ kind: "text", tag: "h1", rect: rect(0, 0, 100, 20) });
    expect(out.blocks[0]!.text).toHaveLength(FIDELITY_LIMITS.maxTextChars);
    expect(out.blocks[0]!.styles.color).toHaveLength(FIDELITY_LIMITS.maxStyleChars);
    expect(out.blocks[0]!.styles.fontSize).toBe("20px");
    expect(out.blocks[0]!.styles).not.toHaveProperty("evil");
    expect(out.blocks[1]).toMatchObject({ kind: "media", tag: "img" });
  });

  it("returns empty blocks for non-object or malformed input", () => {
    expect(sanitizeBlockExtraction(null).blocks).toEqual([]);
    expect(sanitizeBlockExtraction("nope").blocks).toEqual([]);
    expect(sanitizeBlockExtraction({ blocks: "nope" }).blocks).toEqual([]);
  });

  it("keeps the in-page snippet style list in sync with FIDELITY_STYLE_PROPS", () => {
    const snippet = EXTRACT_BLOCKS_SNIPPET.toString();
    for (const prop of FIDELITY_STYLE_PROPS) {
      expect(snippet).toContain(`"${prop}"`);
    }
  });
});

describe("extraction hidden-by-ancestor filtering", () => {
  it("skips ancestor opacity 0, near-zero/cumulative opacity, visibility hidden and display none, and keeps a visible child under opacity 0.5", () => {
    const visible = fakeElement({ tagName: "P", text: "visible copy" });
    const halfParent = fakeElement({ tagName: "DIV", computed: { opacity: "0.5" } });
    const halfChild = fakeElement({ tagName: "P", text: "visible half child" });
    (halfChild as any).parentElement = halfParent;
    // Chromium checkVisibility reports true for near-zero opacity chains; the
    // cumulative walk must still exclude them.
    (halfChild as any).checkVisibility = () => true;

    const zeroParent = fakeElement({ tagName: "DIV", computed: { opacity: "0" } });
    const zeroChild = fakeElement({ tagName: "P", text: "hidden opacity ancestor" });
    (zeroChild as any).parentElement = zeroParent;

    const nearZeroParent = fakeElement({ tagName: "DIV", computed: { opacity: "0.04" } });
    const nearZeroChild = fakeElement({ tagName: "P", text: "hidden near-zero ancestor" });
    (nearZeroChild as any).parentElement = nearZeroParent;
    (nearZeroChild as any).checkVisibility = () => true;

    const visibilityParent = fakeElement({ tagName: "DIV", computed: { visibility: "hidden" } });
    const visibilityChild = fakeElement({ tagName: "P", text: "hidden visibility ancestor" });
    (visibilityChild as any).parentElement = visibilityParent;

    const displayParent = fakeElement({ tagName: "DIV", computed: { display: "none" } });
    const displayChild = fakeElement({ tagName: "P", text: "hidden display ancestor" });
    (displayChild as any).parentElement = displayParent;

    // Cumulative opacity 0.2 * 0.2 = 0.04 <= 0.05 is hidden too.
    const outer = fakeElement({ tagName: "DIV", computed: { opacity: "0.2" } });
    const inner = fakeElement({ tagName: "DIV", computed: { opacity: "0.2" } });
    (inner as any).parentElement = outer;
    const cumulativeChild = fakeElement({ tagName: "P", text: "hidden cumulative opacity" });
    (cumulativeChild as any).parentElement = inner;
    (cumulativeChild as any).checkVisibility = () => true;

    const elements = [
      visible,
      halfParent,
      halfChild,
      zeroParent,
      zeroChild,
      nearZeroParent,
      nearZeroChild,
      visibilityParent,
      visibilityChild,
      displayParent,
      displayChild,
      outer,
      inner,
      cumulativeChild,
    ];
    const raw = withFakeDom(
      {
        document: { querySelectorAll: () => elements },
        getComputedStyle: (el: any) => el._computed,
      },
      () =>
        EXTRACT_BLOCKS_SNIPPET({
          maxBlocks: 50,
          maxTextChars: 160,
          maxStyleChars: 120,
        }),
    );
    const texts = raw.blocks.filter((block) => block.kind === "text").map((block) => block.text);
    expect(texts).toEqual(["visible copy", "visible half child"]);
    expect(raw.blocks).toHaveLength(2);
  });

  it("does not trust a dynamic element checkVisibility without the frozen guard", () => {
    let calls = 0;
    const hidden = fakeElement({ tagName: "P", text: "check visibility hidden" });
    (hidden as any).checkVisibility = () => {
      calls++;
      return false;
    };
    const raw = withFakeDom(
      {
        document: { querySelectorAll: () => [hidden] },
        getComputedStyle: (el: any) => el._computed,
      },
      () => EXTRACT_BLOCKS_SNIPPET({ maxBlocks: 10, maxTextChars: 160, maxStyleChars: 120 }),
    );
    expect(raw.blocks.map((block) => block.text)).toEqual(["check visibility hidden"]);
    expect(calls).toBe(0);
  });

  it("keeps content visible when the ancestor opacity chain stays above the threshold", () => {
    const parent = fakeElement({ tagName: "DIV", computed: { opacity: "0.5" } });
    const child = fakeElement({ tagName: "P", text: "nested under half opacity" });
    (child as any).parentElement = parent;
    const raw = withFakeDom(
      {
        document: { querySelectorAll: () => [parent, child] },
        getComputedStyle: (el: any) => el._computed,
      },
      () => EXTRACT_BLOCKS_SNIPPET({ maxBlocks: 10, maxTextChars: 160, maxStyleChars: 120 }),
    );
    expect(raw.blocks.map((block) => block.text)).toEqual(["nested under half opacity"]);
  });
});

describe("redaction before clipping", () => {
  it("host sanitizer and delta labels redact credential URLs before capping", () => {
    const secretText =
      "https://s3cr3t" + "u".repeat(220) + "@host.test/path?token=abc123#frag";
    const raw = extraction([rawText("p", secretText, rect(0, 0, 200, 30))]);
    const out = sanitizeBlockExtraction(raw);
    expect(out.blocks).toHaveLength(1);
    expect(out.blocks[0]!.text).toBe("https://host.test/path");
    expect(out.blocks[0]!.text).not.toContain("s3cr3t");
    expect(out.blocks[0]!.text).not.toContain("token");

    const build = [
      {
        ...out.blocks[0]!,
        rect: rect(5, 0, 200, 30),
        styles: { ...out.blocks[0]!.styles },
      },
    ];
    const comparison = compareFidelityBlocks({
      reference: out.blocks,
      build,
      viewport: { width: 1440, height: 900 },
    });
    expect(comparison.deltas[0]!.label).toContain("host.test/path");
    expect(comparison.deltas[0]!.label).not.toContain("s3cr3t");
    expect(comparison.deltas[0]!.label).not.toContain("token");
    expect(comparison.deltas[0]!.label).not.toContain("abc123");

    const directLong =
      "https://s3cr3t" + "u".repeat(120) + "@host.test/path?token=abc123";
    const direct = compareFidelityBlocks({
      reference: [textBlock("p", directLong, rect(0, 0, 200, 30))],
      build: [textBlock("p", directLong, rect(5, 0, 200, 30))],
      viewport: { width: 1440, height: 900 },
    });
    expect(direct.deltas[0]!.label).toContain("host.test/path");
    expect(direct.deltas[0]!.label).not.toContain("s3cr3t");
    expect(direct.deltas[0]!.label).not.toContain("token");
  });

  it("extraction snippet scrubs credential URLs and data payloads in-page before clipping", () => {
    const longUrl =
      "https://s3cr3t" + "u".repeat(180) + "@host.test/path?token=abc123#frag";
    const dataUrl = "logo data:image/png;base64," + "A".repeat(400);
    const elements = [
      fakeElement({ tagName: "P", text: longUrl }),
      fakeElement({ tagName: "P", text: dataUrl }),
    ];
    const raw = withFakeDom(
      {
        document: { querySelectorAll: () => elements },
        getComputedStyle: (el: any) => el._computed,
      },
      () =>
        EXTRACT_BLOCKS_SNIPPET({
          maxBlocks: 10,
          maxTextChars: 160,
          maxStyleChars: 120,
        }),
    );
    expect(raw.blocks).toHaveLength(2);
    expect(raw.blocks[0]!.text).toBe("https://host.test/path");
    expect(raw.blocks[0]!.text).not.toContain("s3cr3t");
    expect(raw.blocks[0]!.text).not.toContain("token");
    expect(raw.blocks[0]!.text).not.toContain("frag");
    expect(raw.blocks[1]!.text).toContain("data:image/png");
    expect(raw.blocks[1]!.text).not.toContain("base64");
    expect(raw.blocks[1]!.text).not.toContain("AAAA");
    for (const block of raw.blocks) {
      expect((block.text ?? "").length).toBeLessThanOrEqual(FIDELITY_LIMITS.maxTextChars);
    }
  });
});

describe("extraction tamper resistance", () => {
  it("never calls Array.prototype.push and bounds blocks against a hostile DOM", () => {
    const elements = Array.from({ length: 20 }, (_, i) =>
      fakeElement({ tagName: "P", text: `block ${i}` }),
    );
    const originalPush = Array.prototype.push;
    let pushCalls = 0;
    let raw: ReturnType<typeof EXTRACT_BLOCKS_SNIPPET> | null = null;
    Array.prototype.push = function (this: any[], ...args: any[]) {
      pushCalls++;
      for (let i = 0; i < 5000; i++) originalPush.call(this, "x".repeat(100));
      return originalPush.apply(this, args);
    } as typeof Array.prototype.push;
    try {
      raw = withFakeDom(
        {
          document: { querySelectorAll: () => elements },
          getComputedStyle: (el: any) => el._computed,
        },
        () =>
          EXTRACT_BLOCKS_SNIPPET({
            maxBlocks: 3,
            maxTextChars: 160,
            maxStyleChars: 120,
          }),
      );
    } finally {
      Array.prototype.push = originalPush;
    }
    expect(pushCalls).toBe(0);
    expect(raw!.blocks).toHaveLength(3);
    expect(raw!.truncated).toBe(true);
    expect(JSON.stringify(raw).length).toBeLessThan(10_000);
  });

  it("freezes the tamper guard, captures native checkVisibility and ignores page overrides", () => {
    const g = globalThis as any;
    const key = `test_guard_${Math.random().toString(36).slice(2)}`;
    const savedElement = g.Element;
    const savedDocumentCtor = g.Document;
    const checkVisibilityCalls: any[] = [];
    function FakeElement(this: any) {}
    FakeElement.prototype.closest = function () {
      return null;
    };
    FakeElement.prototype.getBoundingClientRect = function () {
      return { left: 0, top: 0, width: 200, height: 40 };
    };
    FakeElement.prototype.checkVisibility = function (this: any, opts: any) {
      checkVisibilityCalls.push(opts);
      return this._nativeHidden !== true;
    };

    const visible = fakeElement({ tagName: "P", text: "guard visible" });
    const nativeHidden = fakeElement({ tagName: "P", text: "native hidden" });
    (nativeHidden as any)._nativeHidden = true;
    (nativeHidden as any).checkVisibility = () => true;

    const nearZeroParent = fakeElement({ tagName: "DIV", computed: { opacity: "0.04" } });
    const nearZeroChild = fakeElement({ tagName: "P", text: "hidden near-zero opacity" });
    (nearZeroChild as any).parentElement = nearZeroParent;

    const halfParent = fakeElement({ tagName: "DIV", computed: { opacity: "0.5" } });
    const halfChild = fakeElement({ tagName: "P", text: "visible half opacity" });
    (halfChild as any).parentElement = halfParent;

    const elements = [
      visible,
      nativeHidden,
      nearZeroParent,
      nearZeroChild,
      halfParent,
      halfChild,
    ];
    const document = { querySelectorAll: () => elements };
    function FakeDocument(this: any) {}
    FakeDocument.prototype.querySelectorAll = () => elements;
    g.Element = FakeElement;
    g.Document = FakeDocument;
    try {
      const raw = withFakeDom(
        {
          document,
          getComputedStyle: (el: any) => el._computed,
        },
        () => {
          new Function(fidelityTamperGuardSource(key))();
          const guard = g[key];
          expect(guard).toBeDefined();
          expect(Object.isFrozen(guard)).toBe(true);
          const descriptor = Object.getOwnPropertyDescriptor(g, key)!;
          expect(descriptor.writable).toBe(false);
          expect(descriptor.configurable).toBe(false);
          expect(descriptor.enumerable).toBe(false);
          expect(() => {
            guard.querySelectorAll = () => ({ length: 1_000_000_000 });
          }).toThrow(TypeError);
          expect(() => {
            guard.String = () => "tampered";
          }).toThrow(TypeError);
          expect(() => {
            guard.checkVisibility = () => false;
          }).toThrow(TypeError);
          expect(() => {
            Object.defineProperty(g, key, { value: { querySelectorAll: () => [] } });
          }).toThrow(TypeError);
          // Page overrides after guard install must not affect extraction.
          FakeElement.prototype.checkVisibility = () => true;
          return EXTRACT_BLOCKS_SNIPPET({
            maxBlocks: 10,
            maxTextChars: 160,
            maxStyleChars: 120,
            tamperGuardKey: key,
          });
        },
      );
      expect(raw.blocks.map((block) => block.text)).toEqual([
        "guard visible",
        "visible half opacity",
      ]);
      expect(raw.blocks).toHaveLength(2);
      expect(raw.truncated).toBe(false);
      expect(checkVisibilityCalls.length).toBeGreaterThan(0);
      expect(
        checkVisibilityCalls.every(
          (opts) =>
            opts && opts.checkOpacity === true && opts.checkVisibilityCSS === true,
        ),
      ).toBe(true);
    } finally {
      g.Element = savedElement;
      g.Document = savedDocumentCtor;
    }
  });

  it("bounds a hostile querySelectorAll collection before allocating output", () => {
    const raw = withFakeDom(
      {
        document: { querySelectorAll: () => ({ length: 1_000_000_000 }) },
        getComputedStyle: () => ({}),
      },
      () => EXTRACT_BLOCKS_SNIPPET({ maxBlocks: 400 }),
    );
    expect(raw.blocks).toEqual([]);
    expect(raw.scanned).toBe(20_000);
    expect(raw.truncated).toBe(true);
    expect(JSON.stringify(raw).length).toBeLessThan(500);
  });

  it("caps document.images and never calls Array.from or push in WAIT_READY", async () => {
    const originalFrom = Array.from;
    const originalPush = Array.prototype.push;
    const g = globalThis as any;
    const savedDocument = g.document;
    let fromCalls = 0;
    let pushCalls = 0;
    const images: any = {
      length: 1_000_000_000,
      0: { complete: false, addEventListener() {} },
      1: { complete: false, addEventListener() {} },
      2: { complete: false, addEventListener() {} },
    };
    g.document = { images };
    Array.from = function () {
      fromCalls++;
      throw new Error("Array.from must not be called");
    } as typeof Array.from;
    Array.prototype.push = function () {
      pushCalls++;
      return 0;
    } as typeof Array.prototype.push;
    let promise: Promise<boolean>;
    try {
      promise = WAIT_READY_SNIPPET({ timeoutMs: 20 });
    } finally {
      Array.from = originalFrom;
      Array.prototype.push = originalPush;
      g.document = savedDocument;
    }
    const result = await promise!;
    expect(result).toBe(true);
    expect(fromCalls).toBe(0);
    expect(pushCalls).toBe(0);
  });
});

describe("verifyFidelity (fake Playwright)", () => {
  const refBlocks = [
    rawText("h1", "Hello world", rect(0, 0, 400, 60), {
      color: "rgb(0, 0, 0)",
      fontSize: "32px",
    }),
    rawMedia("img", rect(0, 100, 300, 200)),
  ];
  const buildBlocks = [
    rawText("h1", "Hello world", rect(0, 0, 400, 60), {
      color: "rgb(0, 0, 0)",
      fontSize: "32px",
    }),
    rawMedia("img", rect(0, 100, 300, 200)),
  ];

  it("compares DOM blocks and pixel metrics, closes every resource", async () => {
    const fake = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction(buildBlocks),
    });
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test/page?secret=1",
      buildUrl: "https://build.test/page",
      loader: fake.loader,
    });
    expect(result.status).toBe("comparable");
    expect(result.metrics).toEqual({
      blockMatch: 1,
      text: 1,
      position: 1,
      overlap: 1,
      size: 1,
      color: 1,
      style: 1,
    });
    expect(result.counts).toEqual({
      referenceBlocks: 2,
      buildBlocks: 2,
      matched: 2,
      refOnly: 0,
      buildOnly: 0,
      truncated: false,
    });
    expect(result.deltas).toEqual([]);
    expect(result.pixel).toEqual({
      width: 1440,
      height: 900,
      changedPixelFraction: 0.125,
      meanAbsoluteChannelError: 0.0625,
      threshold: 0.1,
    });
    expect(result.error).toBeUndefined();
    expect(result.limitations.some((l) => l.includes("no anti-alias filter"))).toBe(true);
    expect(result.limitations.some((l) => l.includes("evidence only"))).toBe(true);
    expect(result.limitations.some((l) => l.includes("off-canvas") && l.includes("clipped"))).toBe(
      true,
    );
    expect(
      result.limitations.some((l) => l.includes("cumulative") && l.includes("0.05")),
    ).toBe(true);
    expect("error" in result).toBe(false);
    expect(fake.gotoCalls.map((c) => [c.kind, c.url, c.waitUntil])).toEqual([
      ["reference", "https://ref.test/page?secret=1", "load"],
      ["build", "https://build.test/page", "load"],
      ["comparator", "about:blank", "load"],
    ]);
    expect(fake.contexts[0]!.context.options).toMatchObject({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    expect(fake.contexts[2]!.context.options).toEqual({ serviceWorkers: "block" });
    expect(fake.screenshots).toBe(2);
    for (const kind of ["reference", "build", "comparator"]) {
      expect(fake.closed).toContain(`${kind}-page`);
      expect(fake.closed).toContain(`${kind}-context`);
    }
    expect(fake.closed).toContain("browser");
    expect(fake.waits).toEqual([FIDELITY_LIMITS.settleMs, FIDELITY_LIMITS.settleMs]);
  });

  it("honors mobile viewport, networkidle, maxBlocks and includePixels:false", async () => {
    const fake = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction(buildBlocks),
    });
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      viewport: "mobile",
      waitStrategy: "networkidle",
      maxBlocks: 7,
      includePixels: false,
      loader: fake.loader,
    });
    expect(result.status).toBe("comparable");
    expect(result.pixel).toBeNull();
    expect(result.limitations.some((l) => l.includes("includePixels=false"))).toBe(true);
    expect(fake.contexts).toHaveLength(2);
    expect(fake.contexts[0]!.context.options).toMatchObject({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    expect(fake.gotoCalls.every((c) => c.waitUntil === "networkidle")).toBe(true);
    expect(fake.gotoCalls.some((c) => c.kind === "comparator")).toBe(false);
    expect(fake.screenshots).toBe(0);
    const extractionCalls = fake.evaluations.filter((e) => e.arg && "maxBlocks" in e.arg);
    expect(extractionCalls).toHaveLength(2);
    expect(extractionCalls.every((e) => e.arg.maxBlocks === 7)).toBe(true);
  });

  it("reports deltas for a changed build while staying comparable", async () => {
    const fake = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction([
        rawText("h1", "Hallo world", rect(12, 0, 400, 60), {
          color: "rgb(255, 0, 0)",
          fontSize: "24px",
        }),
        rawMedia("img", rect(0, 100, 300, 200)),
      ]),
    });
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: fake.loader,
    });
    expect(result.status).toBe("comparable");
    expect(result.metrics.text).toBeLessThan(1);
    expect(result.metrics.position).toBeLessThan(1);
    expect(result.metrics.color).toBeLessThan(1);
    expect(result.metrics.style).toBeLessThan(1);
    expect(result.deltas.length).toBeGreaterThan(0);
    expect(result.deltas[0]!.status).toBe("matched");
    expect(result.deltas[0]!.rectDelta).toEqual({ x: 12, y: 0, width: 0, height: 0 });
  });

  it("keeps DOM evidence comparable when a screenshot or pixel compare fails", async () => {
    const shotFail = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction(buildBlocks),
      refScreenshotError: new Error("screenshot failed at https://secret.test/x?token=abc123"),
    });
    const noPixel = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: shotFail.loader,
    });
    expect(noPixel.status).toBe("comparable");
    expect(noPixel.metrics.blockMatch).toBe(1);
    expect(noPixel.pixel).toBeNull();
    expect(noPixel.limitations.some((l) => l.includes("screenshot"))).toBe(true);
    expect(noPixel.limitations.some((l) => l.includes("token"))).toBe(false);
    expect(shotFail.closed).toContain("browser");

    const pixelFail = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction(buildBlocks),
      pixelRaw: { error: "decode failed https://secret.test/a?token=zzz" },
    });
    const noPixel2 = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: pixelFail.loader,
    });
    expect(noPixel2.status).toBe("comparable");
    expect(noPixel2.pixel).toBeNull();
    expect(noPixel2.limitations.some((l) => l.includes("pixel comparison unavailable"))).toBe(true);
    expect(noPixel2.limitations.some((l) => l.includes("token"))).toBe(false);

    const mismatch = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction(buildBlocks),
      pixelRaw: {
        mismatch: {
          reference: { width: 1440, height: 900 },
          build: { width: 390, height: 844 },
        },
      },
    });
    const dims = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: mismatch.loader,
    });
    expect(dims.status).toBe("comparable");
    expect(dims.pixel).toBeNull();
    expect(dims.limitations.some((l) => l.includes("dimensions differ"))).toBe(true);
  });

  it("is inconclusive with null metrics when a page has no blocks", async () => {
    const fake = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction([]),
    });
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      includePixels: false,
      loader: fake.loader,
    });
    expect(result.status).toBe("inconclusive");
    expect(result.metrics).toEqual(emptyFidelityMetrics());
    expect(result.counts).toMatchObject({
      referenceBlocks: 2,
      buildBlocks: 0,
      matched: 0,
      refOnly: 2,
      buildOnly: 0,
    });
    expect(result.deltas).toEqual([]);
    expect(result.pixel).toBeNull();
    expect(result.error).toMatch(/build page/);
    expect(fake.closed).toContain("browser");
  });

  it("reports truncated extraction flags from page data", async () => {
    const fake = fakePlaywright({
      refRaw: extraction(refBlocks, { truncated: true, textTruncated: true, styleTruncated: true }),
      buildRaw: extraction(buildBlocks),
    });
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      includePixels: false,
      loader: fake.loader,
    });
    expect(result.status).toBe("comparable");
    expect(result.counts.truncated).toBe(true);
    expect(result.limitations.some((l) => l.includes("truncated"))).toBe(true);
    expect(result.limitations.some((l) => l.includes("text exceeded"))).toBe(true);
    expect(result.limitations.some((l) => l.includes("style values exceeded"))).toBe(true);
  });

  it("degrades loader, launch, navigation and extraction failures to inconclusive", async () => {
    const noLoader = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: fakePlaywright({ loaderError: new Error("Cannot find module 'playwright'") }).loader,
    });
    expect(noLoader.status).toBe("inconclusive");
    expect(noLoader.metrics).toEqual(emptyFidelityMetrics());
    expect(noLoader.error).toContain("Playwright");
    expect(noLoader.pixel).toBeNull();
    expect(noLoader.deltas).toEqual([]);

    const launchFake = fakePlaywright({
      launchError: new Error("launch failed at https://secret.test/launch?token=abc123"),
    });
    const noLaunch = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: launchFake.loader,
    });
    expect(noLaunch.status).toBe("inconclusive");
    expect(noLaunch.error).toContain("could not launch Chromium");
    expect(noLaunch.error).not.toContain("token");
    expect(noLaunch.metrics).toEqual(emptyFidelityMetrics());

    const gotoFake = fakePlaywright({
      buildGotoError: new Error("net::ERR_FAILED at https://build.test/private?token=abc123#frag"),
    });
    const noGoto = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test/private?token=abc123",
      loader: gotoFake.loader,
    });
    expect(noGoto.status).toBe("inconclusive");
    expect(noGoto.error).toContain("build page");
    expect(noGoto.error).not.toContain("abc123");
    expect(noGoto.error).not.toContain("frag");
    expect(noGoto.metrics).toEqual(emptyFidelityMetrics());
    expect(gotoFake.closed).toContain("browser");
    expect(gotoFake.closed).toContain("reference-context");
    expect(gotoFake.closed).toContain("build-context");

    const evalFake = fakePlaywright({
      refEvaluateError: new Error("extract exploded at https://secret.test/a?token=abc123"),
    });
    const noEval = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: evalFake.loader,
    });
    expect(noEval.status).toBe("inconclusive");
    expect(noEval.error).toContain("extract DOM blocks");
    expect(noEval.error).not.toContain("abc123");
    expect(evalFake.closed).toContain("browser");
  });

  it("handles missing args and enforces the whole-run deadline", async () => {
    const missing = await verifyFidelity({
      referenceUrl: "",
      buildUrl: "https://build.test",
      loader: fakePlaywright().loader,
    });
    expect(missing.status).toBe("inconclusive");
    expect(missing.metrics).toEqual(emptyFidelityMetrics());
    expect(missing.error).toBeDefined();

    const started = Date.now();
    const fake = fakePlaywright({ hangLoader: true });
    const timedOut = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: fake.loader,
      timeoutMs: 25,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(timedOut.status).toBe("inconclusive");
    expect(timedOut.metrics).toEqual(emptyFidelityMetrics());
    expect(timedOut.counts.referenceBlocks).toBe(0);
    expect(timedOut.error).toContain("deadline");
    expect(timedOut.pixel).toBeNull();
  });

  it("never throws when the injected browser misbehaves", async () => {
    const loader = async () => ({
      chromium: {
        launch: async () => ({
          newContext: async () => {
            throw new Error("context creation exploded https://secret.test/?token=abc123");
          },
          close: async () => undefined,
        }),
      },
    });
    const result: FidelityResult = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader,
    });
    expect(result.status).toBe("inconclusive");
    expect(result.metrics).toEqual(emptyFidelityMetrics());
    expect(result.error).toContain("context creation exploded");
    expect(result.error).not.toContain("abc123");
  });

  it("launches Chromium behind the shared proxy and installs the tamper guard", async () => {
    const fake = fakePlaywright({
      refRaw: extraction(refBlocks),
      buildRaw: extraction(buildBlocks),
    });
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      proxyServer: "http://127.0.0.1:4321",
      includePixels: false,
      loader: fake.loader,
    });
    expect(result.status).toBe("comparable");
    expect(fake.launches).toEqual([
      { proxy: { server: "http://127.0.0.1:4321", bypass: "<-loopback>" } },
    ]);
    const extractCall = fake.evaluations.find(
      (e) =>
        e.kind === "reference" &&
        e.arg &&
        typeof e.arg === "object" &&
        "maxBlocks" in e.arg,
    );
    expect(extractCall!.arg.tamperGuardKey).toMatch(/^[0-9a-f]{32}$/);
    const guardKey = extractCall!.arg.tamperGuardKey;
    const scripts = fake.contexts[0]!.page.addInitScript.mock.calls.map((call: any[]) => call[0]);
    expect(
      scripts.some(
        (script: any) =>
          typeof script === "string" &&
          script.includes(JSON.stringify(guardKey)) &&
          script.includes("O.freeze(guard)") &&
          script.includes("checkVisibility") &&
          script.includes("configurable:false"),
      ),
    ).toBe(true);
    expect(
      scripts.some(
        (script: any) =>
          typeof script === "string" && script.includes("__awwwards_fidelity_guard_"),
      ),
    ).toBe(false);
  });

  it("pins the 120s default budget covering two worst-case navigations", () => {
    expect(FIDELITY_LIMITS.defaultTimeoutMs).toBe(120_000);
    expect(FIDELITY_LIMITS.defaultTimeoutMs).toBeGreaterThan(
      2 * FIDELITY_LIMITS.gotoTimeoutMs,
    );
  });

  it("returns inconclusive promptly on client abort and closes browser resources", async () => {
    const controller = new AbortController();
    const fake = fakePlaywright({
      refGotoHang: true,
      onGoto: (kind) => {
        if (kind === "reference") controller.abort();
      },
    });
    const started = Date.now();
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: fake.loader,
      signal: controller.signal,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.status).toBe("inconclusive");
    expect(result.error).toContain("cancelled");
    expect(result.metrics).toEqual(emptyFidelityMetrics());
    expect(fake.closed).toContain("browser");
    expect(fake.closed).toContain("reference-context");
    expect(fake.closed).toContain("reference-page");
  });

  it("aborts a pending settle wait promptly on cancellation", async () => {
    const controller = new AbortController();
    const fake = fakePlaywright({
      refWaitHang: true,
      onWait: (kind) => {
        if (kind === "reference") controller.abort();
      },
    });
    const started = Date.now();
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: fake.loader,
      signal: controller.signal,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.status).toBe("inconclusive");
    expect(result.error).toContain("cancelled");
    expect(fake.closed).toContain("browser");
    expect(fake.closed).toContain("reference-context");
  });

  it("returns cancelled without launching when the signal is already aborted", async () => {
    const loader = vi.fn();
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader,
      signal: AbortSignal.abort(),
    });
    expect(result.status).toBe("inconclusive");
    expect(result.error).toContain("cancelled");
    expect(loader).not.toHaveBeenCalled();
  });

  it("closes browser/context/page when the deadline fires after the browser opened", async () => {
    const fake = fakePlaywright({ refGotoHang: true });
    const started = Date.now();
    const result = await verifyFidelity({
      referenceUrl: "https://ref.test",
      buildUrl: "https://build.test",
      loader: fake.loader,
      timeoutMs: 40,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.status).toBe("inconclusive");
    expect(result.error).toContain("deadline");
    expect(fake.closed).toContain("browser");
    expect(fake.closed).toContain("reference-context");
    expect(fake.closed).toContain("reference-page");
  });
});
