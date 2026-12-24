import { beforeEach, describe, expect, it, vi } from "vitest";

const mockState: {
  scroll: any;
  runtime: any;
  goto: any;
  waitForTimeout: any;
  pageClose: any;
  recorderDispose: any;
  newPageOptions: any[];
} = {
  scroll: {},
  runtime: {},
  goto: null,
  waitForTimeout: null,
  pageClose: null,
  recorderDispose: null,
  newPageOptions: [],
};

vi.mock("../src/motion-scroll.js", () => ({
  captureScrollEvidence: vi.fn(async () => mockState.scroll),
}));
vi.mock("../src/motion-recorder.js", () => ({
  installMotionRecorder: vi.fn(async () => ({
    cdp: { events: [] },
    read: async () => mockState.runtime,
    dispose: async () => {
      if (mockState.recorderDispose) await mockState.recorderDispose();
    },
  })),
}));
vi.mock("../src/structure.js", () => ({
  installSnippetShims: vi.fn(async () => {}),
}));

import { captureReducedMotionVariant, summarizeReducedMotionVariant } from "../src/motion-reduced.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

const baseline = { trackCount: 1, triggerCount: 1, interactionCount: 0 };

const emptyScroll = (over: Record<string, unknown> = {}) => ({
  scrollMode: "document",
  maxScrollPx: 1000,
  fractions: [0, 1],
  scrollYs: [0, 1000],
  tracks: [],
  truncated: false,
  limitations: [],
  ...over,
});

const emptyRuntime = (over: Record<string, unknown> = {}) => ({
  waapi: [],
  gsap: [],
  io: [],
  mutations: [],
  viewTransitions: [],
  routeChanges: [],
  renderers: [],
  opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 },
  truncated: false,
  limitations: [],
  ...over,
});

function fakeBrowser(pageOver: Record<string, unknown> = {}) {
  return {
    newPage: async (opts: any) => {
      mockState.newPageOptions.push(opts);
      return {
        goto: async (url: string, gotoOpts: any) => {
          if (mockState.goto) return mockState.goto(url, gotoOpts);
        },
        waitForTimeout: async (ms: number) => {
          if (mockState.waitForTimeout) return mockState.waitForTimeout(ms);
        },
        addInitScript: async () => {},
        evaluate: async () => undefined,
        close: async () => {
          if (mockState.pageClose) await mockState.pageClose();
        },
        ...pageOver,
      };
    },
  };
}

describe("captureReducedMotionVariant failure and budget handling", () => {
  beforeEach(() => {
    mockState.scroll = emptyScroll();
    mockState.runtime = emptyRuntime();
    mockState.goto = null;
    mockState.waitForTimeout = null;
    mockState.pageClose = null;
    mockState.recorderDispose = null;
    mockState.newPageOptions = [];
  });

  it("degrades a truncated scroll sweep to unknown with verification-partial and truncated result", async () => {
    mockState.scroll = emptyScroll({
      truncated: true,
      limitations: ["scroll sample failed: timeout"],
    });
    const result = await captureReducedMotionVariant({
      url: "https://example.test/",
      browser: fakeBrowser(),
      baseline,
      timeoutMs: 2000,
      settleMs: 0,
    });
    expect(result.variant.motion).toBe("unknown");
    expect(result.variant.gaps).toContain("verification-partial");
    expect(result.truncated).toBe(true);
    expect(result.limitations.join(" ")).toMatch(/incomplete|truncated|failed/i);
  });

  it("degrades recorder failure limitations to unknown even when the scroll raw is untruncated", async () => {
    mockState.runtime = emptyRuntime({
      limitations: ["recorder init script failed"],
    });
    const result = await captureReducedMotionVariant({
      url: "https://example.test/",
      browser: fakeBrowser(),
      baseline,
      timeoutMs: 2000,
      settleMs: 0,
    });
    expect(result.variant.motion).toBe("unknown");
    expect(result.variant.gaps).toContain("verification-partial");
    expect(result.truncated).toBe(true);
  });

  it("does not mark a runtime mutation cap incomplete when scroll evidence observed motion", async () => {
    mockState.scroll = scrollRaw();
    mockState.runtime = emptyRuntime({
      truncated: true,
      limitations: ["mutation events capped at 200"],
    });
    const result = await captureReducedMotionVariant({
      url: "https://example.test/",
      browser: fakeBrowser(),
      baseline,
      timeoutMs: 2000,
      settleMs: 0,
    });
    expect(result.variant.motion).toBe("same");
    expect(result.variant.gaps).toContain("reduced-motion-absent");
    expect(result.truncated).toBe(false);
  });

  it("treats a truncated runtime with zero observed motion as unknown instead of none", async () => {
    mockState.runtime = emptyRuntime({ truncated: true });
    const result = await captureReducedMotionVariant({
      url: "https://example.test/",
      browser: fakeBrowser(),
      baseline,
      timeoutMs: 2000,
      settleMs: 0,
    });
    expect(result.variant.motion).toBe("unknown");
    expect(result.variant.gaps).toContain("verification-partial");
    expect(result.truncated).toBe(true);
  });

  it("reports none honestly when the observation is complete and untruncated", async () => {
    const result = await captureReducedMotionVariant({
      url: "https://example.test/",
      browser: fakeBrowser(),
      baseline,
      timeoutMs: 2000,
      settleMs: 0,
      waitStrategy: "networkidle",
    });
    expect(result.variant.motion).toBe("none");
    expect(result.truncated).toBe(false);
    expect(mockState.newPageOptions[0]).toMatchObject({ reducedMotion: "reduce" });
  });

  it("does not start stages after the deadline and bounds cleanup in parallel", async () => {
    mockState.goto = () => new Promise(() => {});
    let clicks = 0;
    const cleanup = () => {
      clicks++;
      return new Promise(() => {});
    };
    mockState.pageClose = cleanup;
    mockState.recorderDispose = cleanup;
    const started = Date.now();
    const result = await captureReducedMotionVariant({
      url: "https://example.test/",
      browser: fakeBrowser(),
      baseline,
      timeoutMs: 1000,
      settleMs: 3000,
    });
    const elapsed = Date.now() - started;
    expect(result.variant.motion).toBe("unknown");
    expect(result.variant.gaps).toContain("verification-partial");
    expect(result.truncated).toBe(true);
    expect(result.limitations.join(" ")).toMatch(/navigation.*timed out|budget exhausted/i);
    // Budget 1000ms plus one bounded (parallel) cleanup grace, not three sequential 1s awaits.
    expect(elapsed).toBeLessThan(2200);
  });

  it("summarize rejects incomplete observations without claiming none", () => {
    const variant = summarizeReducedMotionVariant(baseline, baseline, { incomplete: true });
    expect(variant.motion).toBe("unknown");
    expect(variant.gaps).toContain("verification-partial");
  });
});
