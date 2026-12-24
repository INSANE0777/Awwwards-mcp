import { describe, expect, it, vi } from "vitest";
import {
  ACQUISITION_HEIGHT,
  captureScrollCensus,
  freshPageSettleMs,
  FRESH_PAGE_CAPTURE_RESERVE_MS,
  SCROLL_CENSUS_SNIPPET,
} from "../src/census.js";
import {
  OBSERVED_MOTION_CLEANUP_SNIPPET,
  OBSERVED_MOTION_INIT_SNIPPET,
  OBSERVED_MOTION_ROOT_SNIPPET,
  OBSERVED_MOTION_STEP_SNIPPET,
} from "../src/observed-motion.js";
import { SCROLL_TO_SNIPPET } from "../src/page-probe.js";

const state = vi.hoisted(() => ({ events: [] as string[], pageLoads: 0 }));

vi.mock("../src/motion-recorder.js", () => ({
  installMotionRecorder: async () => ({
    cdp: { events: [] },
    read: async () => ({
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
    }),
    reset: async () => {
      state.events.push("recorder-reset");
    },
    dispose: async () => {},
  }),
}));

vi.mock("../src/motion-scroll.js", () => ({
  captureScrollEvidence: async () => {
    state.events.push(`evidence-load:${state.pageLoads}`);
    return {
      scrollMode: "document",
      maxScrollPx: 1000,
      steps: 2,
      tracks: [],
      truncated: false,
      limitations: [],
    };
  },
}));

vi.mock("../src/motion-graph.js", () => ({
  buildMotionEvidenceGraph: () => ({
    graph: {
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
    },
  }),
}));

vi.mock("../src/motion-evidence.js", () => ({
  redactMotionText: (text: string) => text,
  normalizeMotionEvidence: (graph: any) => ({ graph }),
}));

vi.mock("../src/motion-reduced.js", () => ({
  captureReducedMotionVariant: async () => ({
    variant: {
      kind: "reducedMotion",
      value: "prefers-reduced-motion: reduce",
      motion: "none",
      trackCount: 0,
      triggerCount: 0,
      interactionCount: 0,
      gaps: [],
    },
    limitations: [],
    truncated: false,
  }),
}));

describe("captureScrollCensus observed + evidence isolation", () => {
  it("caps the fresh-page settle so capture keeps its reserve", () => {
    expect(FRESH_PAGE_CAPTURE_RESERVE_MS).toBeGreaterThanOrEqual(3600);
    expect(freshPageSettleMs(35_000)).toBe(3000);
    expect(freshPageSettleMs(FRESH_PAGE_CAPTURE_RESERVE_MS + 1500)).toBe(1500);
    expect(freshPageSettleMs(FRESH_PAGE_CAPTURE_RESERVE_MS)).toBe(0);
    expect(freshPageSettleMs(500)).toBe(0);
    expect(freshPageSettleMs(-100)).toBe(0);
  });

  it("reloads a fresh page and resets the recorder before the evidence sweep", async () => {
    state.events = [];
    state.pageLoads = 0;
    const scan = {
      anims: [],
      smilSelectors: [],
      nativeTimelines: [],
      gsapTriggers: [],
      gsapRegistryTotal: 0,
      startHeight: 1000,
      documentHeight: 1000,
    };
    let currentY = 0;
    const gotoCalls: string[] = [];
    const fakePage = {
      addInitScript: async () => {},
      goto: async (url: string) => {
        state.pageLoads++;
        gotoCalls.push(url);
        state.events.push(`goto:${state.pageLoads}`);
      },
      waitForTimeout: async (ms: number) => {
        state.events.push(`wait:${ms}`);
      },
      evaluate: async (fn: unknown, arg: any) => {
        const src = String(fn);
        if (fn === SCROLL_CENSUS_SNIPPET) return scan;
        if (src.includes("const step = 450")) {
          return { scrollRoot: null, scrollHeight: 1000, clientHeight: 800 };
        }
        if (fn === ACQUISITION_HEIGHT) return 1000;
        if (fn === OBSERVED_MOTION_ROOT_SNIPPET) return { mode: "document", maxScroll: 1000 };
        if (fn === OBSERVED_MOTION_INIT_SNIPPET) {
          return {
            candidates: [{ selector: "html>body>main>h1", tag: "h1", styles: { opacity: "0" } }],
            truncated: false,
          };
        }
        if (fn === SCROLL_TO_SNIPPET) {
          currentY = Number(arg?.y) || 0;
          return currentY;
        }
        if (fn === OBSERVED_MOTION_STEP_SNIPPET) {
          return { scrollY: currentY, rows: [], truncated: false };
        }
        if (fn === OBSERVED_MOTION_CLEANUP_SNIPPET) return undefined;
        throw new Error("unexpected evaluate: " + src.slice(0, 80));
      },
    };
    const loader = async () => ({
      chromium: {
        launch: async () => ({
          newPage: async () => fakePage,
          close: async () => {},
        }),
      },
    });
    const result = await captureScrollCensus("https://example.com/page", {
      loader,
      observedMotion: true,
      motionEvidence: true,
      observedMotionSteps: 5,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.observed).toBeDefined();
    expect(result.evidence).toBeDefined();
    expect(gotoCalls).toEqual(["https://example.com/page", "https://example.com/page"]);
    const resetIndex = state.events.indexOf("recorder-reset");
    const reloadIndex = state.events.indexOf("goto:2");
    const evidenceIndex = state.events.indexOf("evidence-load:2");
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(reloadIndex).toBeGreaterThan(resetIndex);
    const settleAfterReload = state.events.findIndex(
      (event, index) => index > reloadIndex && index < evidenceIndex && event.startsWith("wait:"),
    );
    expect(settleAfterReload).toBeGreaterThan(reloadIndex);
    expect(evidenceIndex).toBeGreaterThan(settleAfterReload);
  });
});
