import { describe, expect, it } from "vitest";
import {
  MOTION_BENCH_THRESHOLDS,
  aggregateFixtureResults,
  compareToBaseline,
  emptyBenchMetrics,
  evaluateBenchThresholds,
  formatSummary,
  type BenchMetrics,
} from "../scripts/motion-bench/metrics.js";

const passing: BenchMetrics = {
  fixtures: 18,
  triggerStartMeanErrorPx: 3,
  triggerEndMeanErrorPx: 4,
  triggerP95ErrorPx: 10,
  scrubEnterAccuracy: 1,
  pinRecall: 1,
  pinPrecision: 1,
  snapRecall: 1,
  durationMeanErrorMs: 5,
  durationP95ErrorMs: 12,
  easingCurveRms: 0.02,
  trajectoryRmsMean: 0.02,
  trajectoryRmsP95: 0.05,
  velocityCorrelationMean: 0.98,
  trackRecall: 1,
  trackPrecision: 1,
  extraTracksPerFixture: 0,
  filmstripFrameSimilarity: 0.97,
  visualComponentDeltaPx: 2,
  microPropertyRecall: 1,
  microReverseRecall: 1,
  payloadBytesP95: 500_000,
  runtimeMsP95: 20_000,
  inPageLongTaskMsP95: 50,
};

describe("motion benchmark metrics", () => {
  it("applies explicit max/min thresholds and reports metric/actual/threshold", () => {
    expect(evaluateBenchThresholds(passing).passed).toBe(true);
    const failed = evaluateBenchThresholds({
      ...passing,
      triggerStartMeanErrorPx: MOTION_BENCH_THRESHOLDS.triggerStartMeanErrorPx + 1,
      trackRecall: 0.5,
      velocityCorrelationMean: null,
    });
    expect(failed.passed).toBe(false);
    expect(failed.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ metric: "triggerStartMeanErrorPx", direction: "max" }),
        expect.objectContaining({ metric: "trackRecall", direction: "min" }),
        expect.objectContaining({ metric: "velocityCorrelationMean", actual: null }),
      ]),
    );
    expect(
      compareToBaseline(passing, { ...passing, triggerStartMeanErrorPx: 120, trackRecall: 0.4 }),
    ).toMatchObject({ regressed: [] });
    expect(
      compareToBaseline(
        { ...passing, triggerStartMeanErrorPx: 120 },
        { ...passing, triggerStartMeanErrorPx: 40 },
      ).regressed,
    ).toContain("triggerStartMeanErrorPx");
  });

  it("keeps the exact spec §15.2 threshold values", () => {
    expect(MOTION_BENCH_THRESHOLDS).toEqual({
      triggerStartMeanErrorPx: 8,
      triggerEndMeanErrorPx: 10,
      triggerP95ErrorPx: 24,
      scrubEnterAccuracy: 0.98,
      pinRecall: 0.95,
      pinPrecision: 0.95,
      snapRecall: 0.9,
      durationMeanErrorMs: 25,
      durationP95ErrorMs: 50,
      easingCurveRms: 0.06,
      trajectoryRmsMean: 0.06,
      trajectoryRmsP95: 0.12,
      velocityCorrelationMean: 0.9,
      trackRecall: 0.95,
      trackPrecision: 0.95,
      extraTracksPerFixture: 1,
      filmstripFrameSimilarity: 0.9,
      visualComponentDeltaPx: 8,
      microPropertyRecall: 0.95,
      microReverseRecall: 0.9,
      payloadBytesP95: 1_500_000,
      runtimeMsP95: 45_000,
      inPageLongTaskMsP95: 200,
    });
  });

  it("treats null metrics as failures in the declared direction", () => {
    const empty = emptyBenchMetrics();
    expect(empty.fixtures).toBe(0);
    const result = evaluateBenchThresholds(empty);
    expect(result.passed).toBe(false);
    expect(result.failures).toHaveLength(Object.keys(MOTION_BENCH_THRESHOLDS).length);
    const start = result.failures.find((f) => f.metric === "triggerStartMeanErrorPx")!;
    expect(start).toMatchObject({ actual: null, direction: "max", threshold: 8 });
    const recall = result.failures.find((f) => f.metric === "trackRecall")!;
    expect(recall).toMatchObject({ actual: null, direction: "min", threshold: 0.95 });
  });

  it("compares direction-aware improvements and regressions including null transitions", () => {
    const baseline = { ...passing, durationMeanErrorMs: null, trackRecall: 0.5 };
    const cmp = compareToBaseline(
      { ...passing, durationMeanErrorMs: 5, trackRecall: 0.5 },
      baseline,
    );
    expect(cmp.improved).toContain("durationMeanErrorMs");
    expect(cmp.unchanged).toContain("trackRecall");
    const regressed = compareToBaseline(
      { ...passing, easingCurveRms: null, microReverseRecall: 0.5 },
      { ...passing, easingCurveRms: 0.02, microReverseRecall: 0.9 },
    );
    expect(regressed.regressed).toEqual(
      expect.arrayContaining(["easingCurveRms", "microReverseRecall"]),
    );
  });

  it("aggregates weighted means and p95 samples, ignoring inapplicable fixtures", () => {
    const result = aggregateFixtureResults([
      { metrics: { triggerStartMeanErrorPx: 4, payloadBytesP95: 10 }, __aggregation: { weights: { triggerStartMeanErrorPx: 2 }, samples: { payloadBytesP95: [10, 20] } } },
      { metrics: { triggerStartMeanErrorPx: 10, payloadBytesP95: 30 }, __aggregation: { weights: { triggerStartMeanErrorPx: 1 }, samples: { payloadBytesP95: [30] } } },
      { metrics: { triggerStartMeanErrorPx: null } },
    ]);
    expect(result.fixtures).toBe(3);
    expect(result.triggerStartMeanErrorPx).toBeCloseTo(6, 5);
    expect(result.payloadBytesP95).toBeGreaterThan(20);
    expect(result.trackRecall).toBeNull();
  });

  it("formats a markdown summary with failures, baseline comparison and fixture table", () => {
    const failed = evaluateBenchThresholds({ ...passing, trackRecall: 0.5 });
    const text = formatSummary({
      mode: "new",
      ref: "abc123",
      generatedAt: "2026-01-01T00:00:00.000Z",
      fixtures: [
        { fixture: "css-scroll-translation", mode: "new", runtimeMs: 1000, payloadBytes: 100, longTaskMs: 0, truncated: false, failures: [], gaps: [] },
      ],
      metrics: { ...passing, trackRecall: 0.5 },
      thresholds: failed,
      baseline: { ...passing, trackRecall: 0.4 },
    });
    expect(text).toContain("# Motion Benchmark Summary");
    expect(text).toContain("Thresholds: FAIL");
    expect(text).toContain("trackRecall");
    expect(text).toContain("css-scroll-translation");
    expect(text).toContain("Improved: trackRecall");
  });
});
