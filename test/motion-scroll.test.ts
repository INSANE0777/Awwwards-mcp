import { describe, expect, it } from "vitest";
import {
  SCROLL_EVIDENCE_PROPS,
  captureScrollEvidence,
  classifyScrollTrack,
  detectSmoothScrollLag,
  detectSnap,
  nextOscillationProbes,
  nextRefinementProbes,
  reconcileScrollBounds,
} from "../src/motion-scroll.js";

const obs = (
  y: number,
  opacity: string,
  rectTop = y,
  rectHeight = 100,
  extra: Record<string, unknown> = {},
) => ({ y, scrollY: y, styles: { opacity }, rectTop, rectHeight, ...extra });

it("bisects change brackets down to the px tolerance and stops", () => {
  expect(nextRefinementProbes([{ y: 0, changed: false }, { y: 400, changed: true }], 12)).toEqual([200]);
  expect(nextRefinementProbes([{ y: 0, changed: false }, { y: 8, changed: true }], 12)).toEqual([]);
});

it("proposes interior oscillation probes for multi-cycle channels without aliasing", () => {
  const ys = [0,185,376,456,478,490,531,566,757,948,1139,1205,1329,1520,1711,1902,2093];
  const entries = ys.map((y) => {
    const p = Math.min(1, Math.max(0, (y - 500) / 700));
    const angle = Math.sin(p * Math.PI * 6) * 8;
    return { y, value: `matrix(1, 0, 0, 1, 0, 0) rotate(${angle.toFixed(3)}deg)` };
  });
  const probes = nextOscillationProbes(entries, { tolerancePx: 12, maxGapPx: 48 });
  expect(probes.length).toBeGreaterThan(0);
  expect(probes.every((probe) => probe > 490 && probe < 1205)).toBe(true);
  expect(probes.every((probe) => Number.isInteger(probe))).toBe(true);
  expect(probes.some((probe) => probe >= 700 && probe <= 1000)).toBe(true);
  expect(
    nextOscillationProbes(
      [0, 500, 1000, 1500].map((y) => ({ y, value: `matrix(1, 0, 0, 1, ${y}, 0)` })),
      { tolerancePx: 12, maxGapPx: 48 },
    ),
  ).toEqual([]);
});

it("classifies reverse-scroll hysteresis as scrub vs one-shot enter and detects pin", () => {
  const scrub = classifyScrollTrack({
    forward: [obs(0, "0"), obs(200, "0.5"), obs(400, "1")],
    reverse: [obs(400, "1"), obs(200, "0.5"), obs(0, "0")],
  });
  expect(scrub).toMatchObject({ kind: "scrub", startPx: 0, endPx: 400, pin: false });
  const enter = classifyScrollTrack({
    forward: [obs(0, "0"), obs(400, "1"), obs(800, "1")],
    reverse: [obs(800, "1"), obs(400, "1"), obs(0, "1")],
  });
  expect(enter).toMatchObject({ kind: "enter", pin: false });
  expect(enter.startPx).toBe(enter.endPx);
  const pinned = classifyScrollTrack({
    forward: [obs(200, "0", 0, 100, { position: "fixed" }), obs(400, "0.5", 0, 100, { position: "fixed" }), obs(600, "1", 0, 100, { position: "fixed" })],
    reverse: [obs(600, "1", 0, 100, { position: "fixed" }), obs(400, "0.5", 0, 100, { position: "fixed" }), obs(200, "0", 0, 100, { position: "fixed" })],
  });
  expect(pinned.pin).toBe(true);
});

it("requires reverse samples to show position-correlated progress instead of one intermediate value", () => {
  // A reverse-on-leave enter tween reverses over time; a lone near-initial
  // value at a matching scroll position must not classify it as scrub.
  const loneIntermediate = classifyScrollTrack({
    forward: [obs(0, "0"), obs(200, "0.5"), obs(400, "1")],
    reverse: [obs(400, "1"), obs(200, "1"), obs(0, "0.03")],
  });
  expect(loneIntermediate.kind).toBe("enter");
  expect(loneIntermediate.startPx).toBe(loneIntermediate.endPx);

  // Two reverse samples that collapse to the same near-initial state do not
  // demonstrate scroll-linked progress either.
  const plateau = classifyScrollTrack({
    forward: [obs(0, "0"), obs(100, "0"), obs(200, "0.5"), obs(400, "1")],
    reverse: [obs(400, "1"), obs(200, "1"), obs(100, "0.04"), obs(0, "0.02")],
  });
  expect(plateau.kind).toBe("enter");

  // Genuine scrub reproduces multiple distinct non-final states across
  // matching forward/reverse scroll positions.
  const genuine = classifyScrollTrack({
    forward: [obs(0, "0"), obs(100, "0.25"), obs(200, "0.5"), obs(300, "0.75"), obs(400, "1")],
    reverse: [obs(400, "1"), obs(300, "0.75"), obs(200, "0.5"), obs(100, "0.25"), obs(0, "0")],
  });
  expect(genuine).toMatchObject({ kind: "scrub", startPx: 0, endPx: 400 });
});

it("requires fixed/sticky position or scroll-height growth evidence for pin", () => {
  const forward = [obs(200, "0", 20), obs(400, "0.5", 20), obs(600, "1", 20)];
  const reverse = [obs(600, "1", 20), obs(400, "0.5", 20), obs(200, "0", 20)];
  expect(classifyScrollTrack({ forward, reverse }).pin).toBe(false);
  expect(
    classifyScrollTrack({
      forward: forward.map((o) => ({ ...o, position: "sticky" })),
      reverse: reverse.map((o) => ({ ...o, position: "sticky" })),
    }).pin,
  ).toBe(true);
  expect(classifyScrollTrack({ forward, reverse, scrollHeightGrew: true }).pin).toBe(true);
});

it("flags layout growth above 1.5x or scroller loss as snapshot-dynamic and detects snap clusters", () => {
  expect(reconcileScrollBounds(1000, 1700)).toMatchObject({ truncated: true, grew: true, gaps: ["snapshot-dynamic"] });
  expect(reconcileScrollBounds(1000, 1200)).toMatchObject({ truncated: false, grew: false });
  expect(reconcileScrollBounds(1000, 0, true)).toMatchObject({ truncated: true, gaps: ["snapshot-dynamic"] });
  expect(detectSnap([104, 396, 800, 802], 1000, 12)?.points).toHaveLength(3);
  expect(detectSmoothScrollLag([{ commandedY: 0, actualY: 0 }, { commandedY: 400, actualY: 120 }, { commandedY: 800, actualY: 300 }])).toMatchObject({ detected: true });
  expect(detectSmoothScrollLag([{ commandedY: 0, actualY: 0 }, { commandedY: 400, actualY: 400 }])).toMatchObject({ detected: false, lagPx: 0 });
});

function makeFakePage(handlers: {
  root: () => any;
  init: () => any;
  sample: (commandedY: number, activeOnly: boolean) => any;
}) {
  let noArgCalls = 0;
  let currentY = 0;
  return {
    async waitForTimeout() {},
    async evaluate(_fn: unknown, arg?: any) {
      if (arg === undefined) {
        noArgCalls++;
        if (noArgCalls === 1) return undefined;
        return handlers.root();
      }
      if (arg && typeof arg === "object" && "props" in arg && "maxCandidates" in arg) {
        return handlers.init();
      }
      if (arg && typeof arg === "object" && "denseMs" in arg && "activeOnly" in arg) {
        return handlers.sample(currentY, arg.activeOnly === true);
      }
      if (arg && typeof arg === "object" && "y" in arg) {
        currentY = Number(arg.y) || 0;
        return currentY;
      }
      return undefined;
    },
  };
}

function fakeSample(
  y: number,
  opts?: {
    actualY?: number;
    rows?: any[];
    rects?: number[];
    maxScroll?: number;
    scrollHeight?: number;
  },
) {
  const actualY = opts?.actualY ?? y;
  return {
    scrollY: actualY,
    maxScroll: opts?.maxScroll ?? 2600,
    scrollHeight: opts?.scrollHeight ?? 3200,
    clientHeight: 600,
    rows: opts?.rows || [],
    dense: [],
    rects: opts?.rects || [],
    denseTicks: 1,
  };
}

describe("captureScrollEvidence bounded guards", () => {
  it("stops before sampling when deadlineAt has expired", async () => {
    let samples = 0;
    const page = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 3200, clientHeight: 600, maxScroll: 2600 }),
      init: () => ({ candidates: [{ selector: "html>body>div", tag: "div" }], truncated: false }),
      sample: (y) => {
        samples++;
        return fakeSample(y);
      },
    });
    const raw = await captureScrollEvidence(page, {
      settleMs: 60,
      denseMs: 0,
      deadlineAt: Date.now() - 1,
    });
    expect(raw.truncated).toBe(true);
    expect(raw.limitations.some((l) => /deadline exceeded/i.test(l))).toBe(true);
    expect(samples).toBe(0);
  });

  it("sizes the sweep to fit a tight deadline budget", async () => {
    const sampled: number[] = [];
    const page = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 3200, clientHeight: 600, maxScroll: 2600 }),
      init: () => ({ candidates: [{ selector: "html>body>div", tag: "div" }], truncated: false }),
      sample: (y) => {
        sampled.push(y);
        return fakeSample(y);
      },
    });
    const raw = await captureScrollEvidence(page, {
      settleMs: 150,
      denseMs: 180,
      deadlineAt: Date.now() + 3000,
    });
    expect(sampled.length).toBeLessThanOrEqual(6);
    expect(raw.truncated).toBe(false);
  });

  it("skips the sweep when less than two positions fit the deadline", async () => {
    let samples = 0;
    const page = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 3200, clientHeight: 600, maxScroll: 2600 }),
      init: () => ({ candidates: [{ selector: "html>body>div", tag: "div" }], truncated: false }),
      sample: (y) => {
        samples++;
        return fakeSample(y);
      },
    });
    const raw = await captureScrollEvidence(page, {
      settleMs: 150,
      denseMs: 180,
      deadlineAt: Date.now() + 900,
    });
    expect(samples).toBe(0);
    expect(raw.truncated).toBe(true);
    expect(raw.limitations.some((l) => /deadline too short.*skipped/i.test(l))).toBe(true);
  });

  it("flags pre-slice candidate lists above 800 as capped", async () => {
    const candidates = Array.from({ length: 801 }, (_, i) => ({
      selector: `html>body>div:nth-of-type(${i + 1})`,
      tag: "div",
    }));
    const page = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 3200, clientHeight: 600, maxScroll: 2600 }),
      init: () => ({ candidates, truncated: false }),
      sample: (y) => fakeSample(y),
    });
    const raw = await captureScrollEvidence(page, { settleMs: 60, denseMs: 0 });
    expect(raw.truncated).toBe(true);
    expect(raw.limitations.some((l) => /candidate cap|800/i.test(l))).toBe(true);
  });

  it("keeps smooth-scroll detection when coarse positions repeat and gates snap independently", async () => {
    const prop = SCROLL_EVIDENCE_PROPS[1];
    const rowsFor = (actualY: number) => [
      {
        index: 0,
        styles: { [prop]: String(actualY / 1000) },
        baseline: { [prop]: "0" },
        position: "static",
      },
    ];
    const repeatPage = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 1600, clientHeight: 600, maxScroll: 1000 }),
      init: () => ({ candidates: [{ selector: "html>body>div", tag: "div" }], truncated: false }),
      sample: (y) => {
        const actualY = Math.min(1000, Math.max(0, Math.round(y / 200) * 200));
        return fakeSample(y, {
          actualY,
          rows: rowsFor(actualY),
          rects: [0, 100],
          maxScroll: 1000,
          scrollHeight: 1600,
        });
      },
    });
    const repeated = await captureScrollEvidence(repeatPage, { settleMs: 60, denseMs: 0, maxPositions: 20 });
    expect(repeated.smoothScroll?.detected).toBe(true);
    expect(repeated.limitations.some((l) => /smooth-scroll/.test(l))).toBe(true);
    expect(repeated.tracks[0]?.snap?.points.length).toBeGreaterThanOrEqual(3);

    const lagPage = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 1600, clientHeight: 600, maxScroll: 1000 }),
      init: () => ({ candidates: [{ selector: "html>body>div", tag: "div" }], truncated: false }),
      sample: (y) => {
        const actualY = Math.floor(y * 0.5);
        return fakeSample(y, {
          actualY,
          rows: rowsFor(actualY),
          rects: [0, 100],
          maxScroll: 1000,
          scrollHeight: 1600,
        });
      },
    });
    const lagged = await captureScrollEvidence(lagPage, { settleMs: 60, denseMs: 0, maxPositions: 20 });
    expect(lagged.smoothScroll?.detected).toBe(true);
    expect(lagged.tracks[0]?.snap).toBeNull();
  });

  it("marks budget-truncated and avoids unmeasured end extension when growth cannot be sampled", async () => {
    const page = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 1600, clientHeight: 600, maxScroll: 1000 }),
      init: () => ({ candidates: [{ selector: "html>body>div", tag: "div" }], truncated: false }),
      sample: (y) =>
        fakeSample(y, {
          maxScroll: 1400,
          scrollHeight: 2000,
          rows: [
            {
              index: 0,
              styles: { opacity: String(y / 1000) },
              baseline: { opacity: "0" },
              position: "static",
            },
          ],
          rects: [0, 100],
        }),
    });
    const raw = await captureScrollEvidence(page, { settleMs: 60, denseMs: 0, maxPositions: 2 });
    expect(raw.maxScrollPx).toBe(1400);
    expect(raw.truncated).toBe(true);
    expect(raw.limitations.some((l) => /budget/i.test(l))).toBe(true);
    expect(raw.tracks[0]?.gaps).toContain("budget-truncated");
    expect(raw.tracks[0]!.endPx).toBeLessThanOrEqual(1012);
  });

  it("caps serialized raw payload under 2,000,000 chars with budget-truncated", async () => {
    const props = SCROLL_EVIDENCE_PROPS.slice(0, 16);
    const makeStyles = (y: number, idx: number) => {
      const styles: Record<string, string> = {};
      for (const prop of props) styles[prop] = `${prop}:${idx}:${y}:`.padEnd(160, "x");
      return styles;
    };
    const candidates = Array.from({ length: 60 }, (_, i) => ({
      selector: `html>body>div:nth-of-type(${i + 1})`,
      tag: "div",
    }));
    const page = makeFakePage({
      root: () => ({ mode: "document", scrollHeight: 3200, clientHeight: 600, maxScroll: 2600 }),
      init: () => ({ candidates, truncated: false }),
      sample: (y) => {
        const rows = candidates.map((_, idx) => ({
          index: idx,
          styles: makeStyles(y, idx),
          baseline: makeStyles(0, idx),
          position: "static",
        }));
        const rects: number[] = [];
        for (let i = 0; i < candidates.length; i++) rects.push(0, 100);
        return fakeSample(y, { rows, rects });
      },
    });
    const raw = await captureScrollEvidence(page, { settleMs: 60, denseMs: 0, maxPositions: 16 });
    expect(JSON.stringify(raw).length).toBeLessThanOrEqual(2_000_000);
    expect(raw.truncated).toBe(true);
    expect(raw.limitations.some((l) => /payload|2000000|budget/i.test(l))).toBe(true);
    expect(raw.tracks.length).toBeLessThan(60);
    expect(raw.tracks.length).toBeGreaterThan(0);
    expect(raw.tracks.every((t) => t.gaps.includes("budget-truncated"))).toBe(true);
  });
});
