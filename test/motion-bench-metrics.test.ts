import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MOTION_BENCH_THRESHOLDS,
  aggregateDenominators,
  aggregateFixtureResults,
  aggregateSampleCounts,
  compareToBaseline,
  emptyBenchMetrics,
  evaluateBaselineIntegrity,
  evaluateBenchThresholds,
  formatSummary,
  gateBenchMetrics,
  validateBaselineWorktree,
  validateCliOptions,
  type BenchMetrics,
} from "../scripts/motion-bench/metrics.js";
import { MOTION_FIXTURE_CORPUS } from "../scripts/motion-bench/corpus.js";
import {
  TRIGGER_RANGE_MISSING_ERROR_PX,
  captureLiveUrl,
  computeFixtureCorpusHash,
  computeNewMetrics,
  enforceFixtureBudgets,
  evaluateFilmstripAgainstReference,
  findOffendingFixtureIds,
  matchesExpectedSnapMetadata,
  mergeMotionEvidenceGraphs,
  retainCleanupLimitation,
  runToolPathObservation,
  sanitizeLiveError,
  validateReducedMotionVariant,
  validateSmoothScrollFixture,
  validateTriggerGroundTruth,
} from "../scripts/motion-bench/runner.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

const passing: BenchMetrics = {
  fixtures: 18,
  triggerStartMeanErrorPx: 3,
  triggerEndMeanErrorPx: 4,
  triggerP95ErrorPx: 10,
  scrubEnterAccuracy: 1,
  pinRecall: 1,
  pinPrecision: 1,
  snapRecall: 1,
  snapPrecision: 1,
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
      snapPrecision: 0.95,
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
    const fixtureFailure = { fixture: "micro-hover", message: "missing interaction" };
    const text = formatSummary({
      mode: "new",
      ref: "abc123",
      generatedAt: "2026-01-01T00:00:00.000Z",
      fixtures: [
        {
          fixture: "css-scroll-translation",
          mode: "new",
          runtimeMs: 1000,
          payloadBytes: 100,
          longTaskMs: 0,
          truncated: false,
          failures: [],
          gaps: [],
          denominators: { trackRecall: 2 },
        },
      ],
      metrics: { ...passing, trackRecall: 0.5 },
      denominators: { trackRecall: 2 },
      thresholds: {
        ...failed,
        passed: false,
        failures: failed.failures.map((failure) => ({ ...failure, fixtures: ["css-scroll-translation"] })),
        fixtureFailures: [fixtureFailure],
      },
      baseline: { ...passing, trackRecall: 0.4 },
    });
    expect(text).toContain("# Motion Benchmark Summary");
    expect(text).toContain("Thresholds: FAIL (1 threshold failure, 1 fixture/tool failure)");
    expect(text).toContain("trackRecall");
    expect(text).toContain("fixtures=css-scroll-translation");
    expect(text).toContain("fixture micro-hover: missing interaction");
    expect(text).toContain("css-scroll-translation");
    expect(text).toContain("Improved: trackRecall");
    expect(text).toContain("Denominators");
    expect(text).toContain("trackRecall=2");
  });

  it("formats sample counts and separate tool-path observations without mixing them into library metrics", () => {
    const text = formatSummary({
      mode: "new",
      ref: "abc123",
      fixtures: [
        {
          fixture: "css-scroll-translation",
          mode: "new",
          workload: "library",
          runtimeMs: 1000,
          payloadBytes: 100,
          longTaskMs: 0,
          longTaskSamples: 0,
          truncated: false,
          failures: [],
          gaps: [],
        },
      ],
      metrics: passing,
      denominators: { runtimeMsP95: 1, payloadBytesP95: 1, inPageLongTaskMsP95: 1 },
      sampleCounts: { inPageLongTaskMsP95: 3 },
      thresholds: { passed: true, failures: [], fixtureFailures: [] },
      baselineIntegrity: { ok: true, baselineCorpusHash: "sha256:abc" },
      toolObservations: [
        {
          fixture: "css-scroll-translation",
          tool: "analyze_scroll_map",
          workload: "tool",
          runtimeMs: 4321,
          responseBytes: 9876,
          ok: true,
          failures: [],
          evidence: { triggers: 2, tracks: 2, valid: true },
        },
      ],
    });
    expect(text).toContain("Baseline integrity: OK");
    expect(text).toContain("raw long-task samples: 3");
    expect(text).toContain(
      "Thresholds: PASS (0 threshold failures, 0 fixture/tool failures)",
    );
    expect(text).toContain(
      "Tool-path observations (runtime/bytes not thresholded or compared; contract failures fail gate)",
    );
    expect(text).toContain(
      "tool validity/contract failures are included in fixture/tool failures and fail the gate",
    );
    expect(text).toContain("| css-scroll-translation | analyze_scroll_map | tool | 4321 | 9876 | yes | 0 |");
  });

  it("reports fixture/tool failures in the FAIL status count when numeric thresholds all pass", () => {
    const text = formatSummary({
      mode: "new",
      fixtures: [],
      metrics: passing,
      thresholds: {
        passed: false,
        failures: [],
        fixtureFailures: [
          { fixture: "tool:micro-hover", message: "interactions payload invalid: interactions[] missing" },
        ],
      },
      toolObservations: [
        {
          fixture: "micro-hover",
          tool: "analyze_hover_census",
          workload: "tool",
          runtimeMs: 100,
          responseBytes: 200,
          ok: false,
          failures: ["interactions payload invalid: interactions[] missing"],
          evidence: { interactions: 0, valid: false },
        },
      ],
    });
    expect(text).toContain("Thresholds: FAIL (0 threshold failures, 1 fixture/tool failure)");
    expect(text).toContain("fixture tool:micro-hover: interactions payload invalid");
    expect(text).toContain("tool failure micro-hover (analyze_hover_census)");
  });

  it("serializes denominators and treats applicable null fixture metrics as failures, not skipped", () => {
    const fixtureA = {
      fixture: "a",
      metrics: { triggerStartMeanErrorPx: 4, inPageLongTaskMsP95: null as number | null },
      denominators: { triggerStartMeanErrorPx: 2, inPageLongTaskMsP95: 1 },
    };
    const fixtureB = {
      fixture: "b",
      metrics: { triggerStartMeanErrorPx: 10 },
      denominators: { triggerStartMeanErrorPx: 1 },
    };
    const roundTrip = JSON.parse(JSON.stringify([fixtureA, fixtureB]));
    expect(roundTrip[0].denominators).toEqual({ triggerStartMeanErrorPx: 2, inPageLongTaskMsP95: 1 });
    const aggregated = aggregateFixtureResults(roundTrip);
    expect(aggregated.triggerStartMeanErrorPx).toBeCloseTo(6, 5);
    expect(aggregated.inPageLongTaskMsP95).toBeNull();
    expect(aggregateDenominators(roundTrip)).toMatchObject({
      triggerStartMeanErrorPx: 3,
      inPageLongTaskMsP95: 1,
    });
  });

  it("fails the gate on per-fixture failures even when aggregate thresholds pass", () => {
    expect(gateBenchMetrics(passing, []).passed).toBe(true);
    const gated = gateBenchMetrics(passing, [{ fixture: "text-counter-scramble", message: "missing text animation" }]);
    expect(gated.passed).toBe(false);
    expect(gated.failures).toEqual([]);
    expect(gated.fixtureFailures).toEqual([
      { fixture: "text-counter-scramble", message: "missing text animation" },
    ]);
  });

  it("rejects partial baseline writes and non-legacy baseline writes", () => {
    expect(validateCliOptions({ legacy: true, writeBaseline: true })).toBeNull();
    expect(validateCliOptions({ legacy: true, writeBaseline: true, fixture: "css-scroll-translation" })).toMatch(/--fixture/);
    expect(validateCliOptions({ legacy: false, writeBaseline: true })).toMatch(/--legacy/);
    expect(validateCliOptions({ legacy: false, writeBaseline: false, fixture: "x" })).toBeNull();
  });

  it("derives offending fixture ids for threshold failures", () => {
    const results = [
      { fixture: "a", metrics: { triggerStartMeanErrorPx: 20 } },
      { fixture: "b", metrics: { triggerStartMeanErrorPx: 2, inPageLongTaskMsP95: null } },
    ];
    expect(
      findOffendingFixtureIds(results, {
        metric: "triggerStartMeanErrorPx",
        actual: 20,
        threshold: 8,
        direction: "max",
      }),
    ).toEqual(["a"]);
    expect(
      findOffendingFixtureIds(results, {
        metric: "inPageLongTaskMsP95",
        actual: null,
        threshold: 200,
        direction: "max",
      }),
    ).toEqual(["b"]);
  });

  it("redacts credentials and query tokens from live-mode errors", () => {
    const sanitized = sanitizeLiveError(
      new Error("page.goto failed at https://user:secret@example.com/path?token=abc123 for page"),
    );
    expect(sanitized).not.toContain("user:secret");
    expect(sanitized).not.toContain("token=abc123");
  });

  it("redacts long headers and secret patterns before the 500-char live-error cap", () => {
    const longToken = "T".repeat(120) + "LIVE_TOKEN_TAIL";
    const error =
      "e".repeat(420) +
      ` Authorization: Bearer ${longToken}` +
      ` private_key=${"P".repeat(100)}PRIVATE_LIVE_TAIL` +
      ` accessKey=${"K".repeat(100)}ACCESS_LIVE_TAIL` +
      ` {"token":"${"J".repeat(90)}JSON_LIVE_TAIL"} Bearer short9 Basic YQ==`;
    const sanitized = sanitizeLiveError(new Error(error));
    expect(sanitized.length).toBeLessThanOrEqual(500);
    for (const secret of [
      "LIVE_TOKEN_TAIL",
      "TTTTTTTTTTTTTTTT",
      "PRIVATE_LIVE_TAIL",
      "ACCESS_LIVE_TAIL",
      "JSON_LIVE_TAIL",
      "JJJJJJJJJJ",
      "short9",
      "YQ==",
    ]) {
      expect(sanitized, secret).not.toContain(secret);
    }
  });

  it("redacts secrets spanning the 300/500-char live-error boundaries before clipping", () => {
    const user = "u".repeat(70);
    const pass = "p".repeat(70);
    const urlCase = new Error(
      "x".repeat(280) +
        ` https://${user}:${pass}@host.test/path?token=${"q".repeat(70)}QTAIL#frag` +
        " y".repeat(180),
    );
    const urls = sanitizeLiveError(urlCase);
    expect(urls.length).toBeLessThanOrEqual(500);
    for (const secret of ["uuuuuuuuuu", "pppppppppp", "qqqqqqqqqq", "QTAIL", "@host.test", "#frag"]) {
      expect(urls, secret).not.toContain(secret);
    }
    const protocolRelative = sanitizeLiveError(
      new Error("z".repeat(285) + ` //${user}:${pass}@host.test/a?token=${"r".repeat(60)}RTAIL`),
    );
    expect(protocolRelative).not.toContain("pppppppppp");
    expect(protocolRelative).not.toContain("RTAIL");
    expect(protocolRelative).not.toContain("@host.test");
    const quotedBearer = sanitizeLiveError(
      new Error(
        "a".repeat(295) +
          ` Authorization: Bearer "${"S".repeat(160)}QUOTED_TAIL" ` +
          `accessKey=${"K".repeat(160)}ACCESS_TAIL` +
          " " +
          "b".repeat(200),
      ),
    );
    expect(quotedBearer.length).toBeLessThanOrEqual(500);
    for (const secret of [
      "SSSSSSSSSS",
      "QUOTED_TAIL",
      "KKKKKKKKKK",
      "ACCESS_TAIL",
    ]) {
      expect(quotedBearer, secret).not.toContain(secret);
    }
    const beyondCap = sanitizeLiveError(
      new Error("c".repeat(470) + ` Bearer ${"B".repeat(90)}BEYOND_TAIL`),
    );
    expect(beyondCap.length).toBeLessThanOrEqual(500);
    expect(beyondCap).not.toContain("BBBBBBBBBB");
    expect(beyondCap).not.toContain("BEYOND_TAIL");
  });

  it("retains the cleanup-timeout limitation when the limitation list is full", () => {
    const full = Array.from({ length: 10 }, (_, i) => `limitation ${i}`);
    const kept = retainCleanupLimitation(full, "cleanup timed out; resources closed best-effort", 10);
    expect(kept).toHaveLength(10);
    expect(kept[9]).toBe("cleanup timed out; resources closed best-effort");
    expect(kept[8]).toBe("limitation 8");
    expect(kept).not.toContain("limitation 9");
    const short = retainCleanupLimitation(["one"], "cleanup timed out", 10);
    expect(short).toEqual(["one", "cleanup timed out"]);
  });

  it("closes late-resolving guard and browser resources after live stage timeouts", async () => {
    let guardClosed = 0;
    let browserClosed = 0;
    const guard = {
      proxyUrl: "http://127.0.0.1:1",
      blocked: () => 0,
      close: async () => {
        guardClosed++;
      },
    };
    const fakePlaywright = {
      chromium: {
        launch: () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  newContext: async () => ({ close: async () => undefined }),
                  close: async () => {
                    browserClosed++;
                  },
                }),
              1300,
            ),
          ),
      },
    };
    const started = Date.now();
    const result = await captureLiveUrl("https://example.test/", {
      timeoutMs: 1000,
      deps: {
        startGuard: async () => guard as any,
        loadPlaywright: async () => fakePlaywright,
      },
    });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/timed out|cancel/i);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(browserClosed).toBe(1);
    expect(guardClosed).toBe(1);
  }, 10_000);

  it("closes late-resolving context and page resources after live stage timeouts", async () => {
    let contextClosed = 0;
    let browserClosed = 0;
    const fakePlaywright = {
      chromium: {
        launch: async () => ({
          newContext: () =>
            new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    newPage: async () => ({ close: async () => undefined }),
                    close: async () => {
                      contextClosed++;
                    },
                  }),
                1300,
              ),
            ),
          close: async () => {
            browserClosed++;
          },
        }),
      },
    };
    const result = await captureLiveUrl("https://example.test/", {
      timeoutMs: 1000,
      deps: {
        startGuard: async () =>
          ({ proxyUrl: "http://127.0.0.1:1", blocked: () => 0, close: async () => undefined }) as any,
        loadPlaywright: async () => fakePlaywright,
      },
    });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/timed out|cancel/i);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(contextClosed).toBe(1);
    expect(browserClosed).toBe(1);
  }, 10_000);

  it("redacts long headers, tokens and secret pairs from live-mode errors before the 500-char cap", () => {
    const error = new Error(
      "e".repeat(440) +
        " Authorization: Bearer " +
        "A".repeat(160) +
        "AUTH_TAIL private_key=" +
        "P".repeat(120) +
        "PRIVATE_TAIL accessKey=" +
        "K".repeat(120) +
        "ACCESS_TAIL {\"token\":\"" +
        "J".repeat(120) +
        "JSON_TAIL\"} Bearer short1 Basic YQ==",
    );
    const sanitized = sanitizeLiveError(error);
    expect(sanitized.length).toBeLessThanOrEqual(500);
    for (const secret of [
      "AAAAAAAAAAAAAAAAAAAA",
      "AUTH_TAIL",
      "PPPPPPPPPPPPPPPPPPPP",
      "PRIVATE_TAIL",
      "KKKKKKKKKKKKKKKKKKKK",
      "ACCESS_TAIL",
      "JJJJJJJJJJJJJJJJJJJJ",
      "JSON_TAIL",
      "short1",
      "YQ==",
    ]) {
      expect(sanitized, secret).not.toContain(secret);
    }
  });

  it("validates filmstrip against deterministic reference frame data (never self-comparison)", () => {
    const reference = {
      durationMs: 1000,
      frames: [
        { fraction: 0, signature: new Array(64).fill(0.2), rects: [{ selector: "x", x: 0, y: 0, width: 10, height: 10 }] },
        { fraction: 1, signature: new Array(64).fill(0.8), rects: [{ selector: "x", x: 0, y: 0, width: 10, height: 10 }] },
      ],
    };
    const good = evaluateFilmstripAgainstReference(
      reference,
      [
        { atMs: 0, signature: new Array(64).fill(0.2), rects: [{ selector: "x", x: 0, y: 0, width: 10, height: 10 }] },
        { atMs: 1000, signature: new Array(64).fill(0.8), rects: [{ selector: "x", x: 0, y: 0, width: 10, height: 10 }] },
      ],
      1000,
    );
    expect(good.failures).toEqual([]);
    expect(good.frameSimilarity).toBe(1);
    expect(good.componentDeltaPx).toBe(0);

    const partial = evaluateFilmstripAgainstReference(
      reference,
      [
        { atMs: 0, signature: new Array(64).fill(0.2), rects: [{ selector: "x", x: 3, y: 0, width: 10, height: 10 }] },
        { atMs: 1000, signature: new Array(64).fill(0.2), rects: [{ selector: "x", x: 3, y: 0, width: 10, height: 10 }] },
      ],
      1000,
    );
    expect(partial.failures.some((f) => /temporal change/i.test(f))).toBe(true);
    expect(partial.componentDeltaPx).toBe(3);

    const blank = evaluateFilmstripAgainstReference(
      reference,
      [
        { atMs: 0, signature: new Array(64).fill(0) },
        { atMs: 1000, signature: new Array(64).fill(0) },
      ],
      1000,
    );
    expect(blank.failures.some((f) => /blank frame/i.test(f))).toBe(true);

    const wrongOrder = evaluateFilmstripAgainstReference(
      reference,
      [
        { atMs: 0, signature: new Array(64).fill(0.8) },
        { atMs: 1000, signature: new Array(64).fill(0.2) },
      ],
      1000,
    );
    expect(wrongOrder.frameSimilarity).toBeLessThan(0.5);

    const missingReference = evaluateFilmstripAgainstReference(undefined, [], 1000);
    expect(missingReference.frameSimilarity).toBeNull();
    expect(missingReference.failures.some((f) => /reference/i.test(f))).toBe(true);
  });

  it("keeps the lenis fixture at 3 shake cycles and the committed filmstrip reference deterministic", () => {
    const fixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "lenis-like-smooth-scroll")!;
    const html = readFileSync(join(process.cwd(), "scripts/motion-bench/fixtures", fixture.file), "utf8");
    expect(html).toContain("Math.sin(p * Math.PI * 6) * 8");
    const rotate = fixture.expected.triggers![0]!.channels!.find((c) => c.property === "transform.rotate")!;
    const quarter = rotate.samples.find((s) => Math.abs(s.offset - 0.25) < 1e-9)!;
    expect(quarter.value).toBeCloseTo(-8, 3);
    const reference = JSON.parse(
      readFileSync(join(process.cwd(), "scripts/motion-bench/filmstrip-reference.json"), "utf8"),
    );
    for (const filmstripFixture of MOTION_FIXTURE_CORPUS.filter((f) => f.expected.filmstrip)) {
      const entry = reference.fixtures?.[filmstripFixture.id];
      expect(entry, filmstripFixture.id).toBeTruthy();
      expect(entry.frames.length, filmstripFixture.id).toBeGreaterThanOrEqual(2);
      expect(entry.generator).toBeUndefined();
    }
    expect(reference.generator).not.toMatch(/captureMacroMotion/);
  });

  it("records the measured legacy baseline with denominators, corpus hash and legacy text/visual failures", () => {
    const baseline = JSON.parse(
      readFileSync(join(process.cwd(), "scripts/motion-bench/baseline.json"), "utf8"),
    );
    expect(baseline.schemaVersion).toBe(1);
    expect(baseline.mode).toBe("legacy");
    expect(baseline.fixtures).toHaveLength(18);
    expect(baseline.denominators).toBeTruthy();
    expect(baseline.fixtures.every((f: any) => f.denominators && typeof f.denominators === "object")).toBe(true);
    expect(baseline.fixtures.every((f: any) => f.workload === "library")).toBe(true);
    expect(baseline.metrics.snapPrecision).toBe(0);
    expect(baseline.denominators.snapPrecision).toBeGreaterThan(0);
    expect(baseline.corpusHash).toBe(computeFixtureCorpusHash());
    expect(baseline.sampleCounts.inPageLongTaskMsP95).toBeGreaterThanOrEqual(0);
    expect(evaluateBaselineIntegrity(baseline, computeFixtureCorpusHash()).ok).toBe(true);
    expect(evaluateBaselineIntegrity(baseline, "sha256:other").ok).toBe(false);
    const text = baseline.fixtures.find((f: any) => f.fixture === "text-counter-scramble");
    const canvas = baseline.fixtures.find((f: any) => f.fixture === "canvas-visual-fallback");
    expect(text.failures.some((m: string) => /text animation/i.test(m))).toBe(true);
    expect(canvas.failures.some((m: string) => /visual track/i.test(m))).toBe(true);
  });

  it("aggregates inPageLongTaskMsP95 from raw long-task samples across all fixtures", () => {
    const results = Array.from({ length: 18 }, (_, index) => ({
      fixture: `f${index}`,
      metrics: { inPageLongTaskMsP95: index === 0 ? 500 : 0 },
      denominators: { inPageLongTaskMsP95: 1 },
      longTaskSamples: index === 0 ? 1 : 0,
      __aggregation: {
        weights: { inPageLongTaskMsP95: 1 },
        samples: { inPageLongTaskMsP95: index === 0 ? [500] : [] },
      },
    }));
    const aggregated = aggregateFixtureResults(results);
    // p95 over 18 fixture maxima would be ~75 and slip under the 200ms ceiling.
    expect(aggregated.inPageLongTaskMsP95).toBe(500);
    expect(aggregateSampleCounts(results)).toEqual({ inPageLongTaskMsP95: 1 });

    const manySamples = [
      {
        fixture: "a",
        metrics: { inPageLongTaskMsP95: 100 },
        denominators: { inPageLongTaskMsP95: 1 },
        longTaskSamples: 20,
        __aggregation: {
          weights: { inPageLongTaskMsP95: 1 },
          samples: { inPageLongTaskMsP95: Array.from({ length: 20 }, () => 100) },
        },
      },
      {
        fixture: "b",
        metrics: { inPageLongTaskMsP95: 150 },
        denominators: { inPageLongTaskMsP95: 1 },
        longTaskSamples: 1,
        __aggregation: {
          weights: { inPageLongTaskMsP95: 1 },
          samples: { inPageLongTaskMsP95: [150] },
        },
      },
    ];
    expect(aggregateFixtureResults(manySamples).inPageLongTaskMsP95).toBe(100);
    expect(aggregateSampleCounts(manySamples)).toEqual({ inPageLongTaskMsP95: 21 });
  });

  it("keeps no-long-task runs honestly at 0 and instrumentation failures null", () => {
    const clean = [
      {
        fixture: "a",
        metrics: { inPageLongTaskMsP95: 0 },
        denominators: { inPageLongTaskMsP95: 1 },
        longTaskSamples: 0,
        __aggregation: {
          weights: { inPageLongTaskMsP95: 1 },
          samples: { inPageLongTaskMsP95: [] as number[] },
        },
      },
      {
        fixture: "b",
        metrics: { inPageLongTaskMsP95: 0 },
        denominators: { inPageLongTaskMsP95: 1 },
        longTaskSamples: 0,
        __aggregation: {
          weights: { inPageLongTaskMsP95: 1 },
          samples: { inPageLongTaskMsP95: [] as number[] },
        },
      },
    ];
    const zero = aggregateFixtureResults(clean);
    expect(zero.inPageLongTaskMsP95).toBe(0);
    expect(aggregateSampleCounts(clean)).toEqual({ inPageLongTaskMsP95: 0 });

    const failed = aggregateFixtureResults([
      ...clean,
      {
        fixture: "c",
        metrics: { inPageLongTaskMsP95: null },
        denominators: { inPageLongTaskMsP95: 1 },
        longTaskSamples: 0,
      },
    ]);
    expect(failed.inPageLongTaskMsP95).toBeNull();
    const serialized = JSON.parse(
      JSON.stringify([
        { fixture: "a", metrics: { inPageLongTaskMsP95: 0 }, denominators: { inPageLongTaskMsP95: 1 }, longTaskSamples: 2 },
      ]),
    );
    expect(aggregateSampleCounts(serialized)).toEqual({ inPageLongTaskMsP95: 2 });
  });

  it("enforces per-fixture runtime and long-task ceilings with clear fixture/metric/value/ceiling text", () => {
    const failures: string[] = [];
    enforceFixtureBudgets(
      "slow-fixture",
      { runtimeMs: 45_001, longTaskMs: 201, longTaskMeasured: true },
      failures,
    );
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatch(/fixture slow-fixture/);
    expect(failures[0]).toMatch(/runtimeMs/);
    expect(failures[0]).toMatch(/45001/);
    expect(failures[0]).toMatch(/ceiling 45000/);
    expect(failures[1]).toMatch(/fixture slow-fixture/);
    expect(failures[1]).toMatch(/inPageLongTaskMsP95/);
    expect(failures[1]).toMatch(/201/);
    expect(failures[1]).toMatch(/ceiling 200/);

    const atCeiling: string[] = [];
    enforceFixtureBudgets(
      "edge-fixture",
      { runtimeMs: 45_000, longTaskMs: 200, longTaskMeasured: true },
      atCeiling,
    );
    expect(atCeiling).toEqual([]);
    const unmeasured: string[] = [];
    enforceFixtureBudgets(
      "unmeasured",
      { runtimeMs: 1000, longTaskMs: 500, longTaskMeasured: false },
      unmeasured,
    );
    expect(unmeasured).toEqual([]);
  });

  it("refuses dirty-worktree baseline writes via an injectable git status probe", () => {
    expect(
      validateBaselineWorktree({ writeBaseline: true }, () => " M scripts/motion-bench/runner.ts\n"),
    ).toMatch(/clean worktree/i);
    expect(
      validateBaselineWorktree({ writeBaseline: true }, () => " M scripts/motion-bench/runner.ts\n"),
    ).toContain("runner.ts");
    expect(validateBaselineWorktree({ writeBaseline: true }, () => "")).toBeNull();
    expect(validateBaselineWorktree({ writeBaseline: false }, () => " M dirty\n")).toBeNull();
    expect(
      validateBaselineWorktree({ writeBaseline: true }, () => {
        throw new Error("git missing");
      }),
    ).toMatch(/could not verify a clean worktree/i);
  });

  it("flags missing or mismatched baseline corpus hashes as stale", () => {
    expect(evaluateBaselineIntegrity(null, "sha256:x")).toEqual({
      ok: true,
      baselineCorpusHash: null,
    });
    expect(evaluateBaselineIntegrity({}, "sha256:x")).toMatchObject({
      ok: false,
      baselineCorpusHash: null,
    });
    expect(evaluateBaselineIntegrity({ corpusHash: "sha256:x" }, "sha256:x")).toEqual({
      ok: true,
      baselineCorpusHash: "sha256:x",
    });
    const stale = evaluateBaselineIntegrity({ corpusHash: "sha256:old" }, "sha256:new");
    expect(stale.ok).toBe(false);
    expect(stale.message).toMatch(/stale baseline/i);
    expect(stale.message).toContain("sha256:old");
    expect(stale.message).toContain("sha256:new");
  });
});

describe("motion benchmark ground-truth enforcement", () => {
  const triggerWithRange = (range: Record<string, unknown>) =>
    ({
      range: {
        startPx: 500,
        endPx: 1200,
        scrollMode: "document",
        pin: false,
        pinSpacingPx: null,
        scrub: true,
        snap: null,
        ...range,
      },
    }) as any;

  it("fails per-trigger range errors above tolerancePx and passes within it", () => {
    const bad: string[] = [];
    validateTriggerGroundTruth(
      { query: "#x", kind: "scrub", startPx: 500, endPx: 1200, tolerancePx: 16 },
      triggerWithRange({ startPx: 517, endPx: 1200 }),
      (q) => q,
      bad,
    );
    expect(bad.join(" ")).toMatch(/start range error 17px > tolerancePx 16/);

    const tolerated: string[] = [];
    validateTriggerGroundTruth(
      { query: "#lenis", kind: "scrub", startPx: 500, endPx: 1200, tolerancePx: 64 },
      triggerWithRange({ startPx: 490, endPx: 1205 }),
      (q) => q,
      tolerated,
    );
    expect(tolerated).toEqual([]);

    const lenisOver: string[] = [];
    validateTriggerGroundTruth(
      { query: "#lenis", kind: "scrub", startPx: 500, endPx: 1200, tolerancePx: 64 },
      triggerWithRange({ startPx: 565, endPx: 1200 }),
      (q) => q,
      lenisOver,
    );
    expect(lenisOver.join(" ")).toMatch(/start range error 65px > tolerancePx 64/);
  });

  it("fails missing or null captured ranges and feeds a finite sentinel error", () => {
    for (const trigger of [{ range: null } as any, triggerWithRange({ startPx: null, endPx: null })]) {
      const failures: string[] = [];
      const checked = validateTriggerGroundTruth(
        { query: "#x", kind: "scrub", startPx: 500, endPx: 1200, tolerancePx: 16 },
        trigger,
        (q) => q,
        failures,
      );
      expect(failures).toEqual(["trigger #x range missing"]);
      expect(checked.startError).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);
      expect(checked.endError).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);
      expect(Number.isFinite(checked.startError)).toBe(true);
      expect(Number.isFinite(checked.endError)).toBe(true);
    }

    const enterFailures: string[] = [];
    validateTriggerGroundTruth(
      { query: "#enter", kind: "enter", startPx: 360, endPx: 900, tolerancePx: 16 },
      { range: null } as any,
      (q) => q,
      enterFailures,
    );
    expect(enterFailures.join(" ")).toMatch(/trigger #enter range missing/);

    const nullEndpoints: string[] = [];
    const enterChecked = validateTriggerGroundTruth(
      { query: "#enter", kind: "enter", startPx: 0, endPx: 700 },
      triggerWithRange({ startPx: null, endPx: null }),
      (q) => q,
      nullEndpoints,
    );
    expect(nullEndpoints.join(" ")).toMatch(/trigger #enter range missing/);
    expect(enterChecked.startError).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);
    expect(enterChecked.endError).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);

    // Load/animation enter triggers with 0/0 and no tolerance legitimately omit range.
    const allowed: string[] = [];
    expect(
      validateTriggerGroundTruth(
        { query: "#load", kind: "enter", startPx: 0, endPx: 0 },
        { range: null } as any,
        (q) => q,
        allowed,
      ),
    ).toEqual({ startError: null, endError: null });
    expect(allowed).toEqual([]);
  });

  it("keeps range denominators and fails the aggregate when captured range is missing", () => {
    const graph = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
    const selector = graph.triggers[0]!.selector;
    const trigger = graph.triggers[0]!;
    const rawRange = trigger.range!;
    const fixture = {
      id: "missing-range",
      file: "missing-range.html",
      animwebTypes: [],
      mechanisms: ["js-raf"],
      expected: {
        triggers: [{ query: "#box", kind: "scrub", startPx: 100, endPx: 900, tolerancePx: 16 }],
      },
    } as any;
    for (const range of [null, { ...rawRange, startPx: null, endPx: null }]) {
      trigger.range = range;
      const failures: string[] = [];
      const bag = computeNewMetrics(
        fixture,
        graph,
        { "#box": selector },
        { macroFrames: [] },
        failures,
        [],
      );
      expect(failures).toContain("trigger #box range missing");
      expect(bag.weights.triggerStartMeanErrorPx).toBe(1);
      expect(bag.weights.triggerEndMeanErrorPx).toBe(1);
      expect(bag.weights.triggerP95ErrorPx).toBe(2);
      expect(bag.metrics.triggerStartMeanErrorPx).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);
      expect(bag.metrics.triggerEndMeanErrorPx).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);
      expect(bag.metrics.triggerP95ErrorPx).toBe(TRIGGER_RANGE_MISSING_ERROR_PX);
      expect(Number.isFinite(bag.metrics.triggerStartMeanErrorPx)).toBe(true);
      expect(bag.samples.triggerP95ErrorPx).toEqual([
        TRIGGER_RANGE_MISSING_ERROR_PX,
        TRIGGER_RANGE_MISSING_ERROR_PX,
      ]);
      const aggregate = aggregateFixtureResults([
        {
          fixture: "clean",
          metrics: { triggerStartMeanErrorPx: 0, triggerEndMeanErrorPx: 0, triggerP95ErrorPx: 0 },
          denominators: { triggerStartMeanErrorPx: 1, triggerEndMeanErrorPx: 1, triggerP95ErrorPx: 2 },
        },
        {
          fixture: "missing-range",
          metrics: bag.metrics,
          denominators: bag.weights,
          __aggregation: { weights: bag.weights, samples: bag.samples },
        },
      ] as any);
      expect(aggregate.triggerStartMeanErrorPx).toBeGreaterThan(
        MOTION_BENCH_THRESHOLDS.triggerStartMeanErrorPx,
      );
      expect(aggregate.triggerEndMeanErrorPx).toBeGreaterThan(
        MOTION_BENCH_THRESHOLDS.triggerEndMeanErrorPx,
      );
      expect(aggregate.triggerP95ErrorPx).toBeGreaterThan(
        MOTION_BENCH_THRESHOLDS.triggerP95ErrorPx,
      );
    }
  });

  it("asserts captured scrollMode and resolved scrollRoot against expectations", () => {
    const documentOk: string[] = [];
    validateTriggerGroundTruth(
      { query: "#box", kind: "scrub", startPx: 500, endPx: 700, tolerancePx: 16 },
      triggerWithRange({ endPx: 700 }),
      (q) => q,
      documentOk,
    );
    expect(documentOk).toEqual([]);

    const wrongMode: string[] = [];
    validateTriggerGroundTruth(
      { query: "#box", kind: "scrub", startPx: 500, endPx: 700, tolerancePx: 16 },
      triggerWithRange({ endPx: 700, scrollMode: "element", scrollRoot: "html>body>div" }),
      (q) => q,
      wrongMode,
    );
    expect(wrongMode.join(" ")).toMatch(/scrollMode expected document got element/);

    const elementOk: string[] = [];
    validateTriggerGroundTruth(
      {
        query: "#inner-card",
        kind: "scrub",
        startPx: 0,
        endPx: 1200,
        tolerancePx: 24,
        scrollMode: "element",
        scrollRootQuery: "#scroller",
      },
      triggerWithRange({ startPx: 0, endPx: 1200, scrollMode: "element", scrollRoot: "html>body>div" }),
      (query) => (query === "#scroller" ? "html>body>div" : query),
      elementOk,
    );
    expect(elementOk).toEqual([]);

    const wrongRoot: string[] = [];
    validateTriggerGroundTruth(
      {
        query: "#inner-card",
        kind: "scrub",
        startPx: 0,
        endPx: 1200,
        tolerancePx: 24,
        scrollMode: "element",
        scrollRootQuery: "#scroller",
      },
      triggerWithRange({ startPx: 0, endPx: 1200, scrollMode: "element", scrollRoot: "html>body>main" }),
      (query) => (query === "#scroller" ? "html>body>div" : query),
      wrongRoot,
    );
    expect(wrongRoot.join(" ")).toMatch(/scrollRoot expected html>body>div got html>body>main/);
  });

  it("validates smoothScroll expectations and lag threshold", () => {
    const ok: string[] = [];
    validateSmoothScrollFixture(true, { detected: true, lagPx: 53 }, ok);
    expect(ok).toEqual([]);
    const lowLag: string[] = [];
    validateSmoothScrollFixture(true, { detected: true, lagPx: 24 }, lowLag);
    expect(lowLag.join(" ")).toMatch(/lagPx 24 <= 24/);
    const undetected: string[] = [];
    validateSmoothScrollFixture(true, { detected: false, lagPx: 0 }, undetected);
    expect(undetected.join(" ")).toMatch(/detected false/);
    const missing: string[] = [];
    validateSmoothScrollFixture(true, null, missing);
    expect(missing.join(" ")).toMatch(/no smoothScroll summary/);
    const falsePositive: string[] = [];
    validateSmoothScrollFixture(false, { detected: true, lagPx: 30 }, falsePositive);
    expect(falsePositive.join(" ")).toMatch(/detected true.*expected false/);
    const nonSmooth: string[] = [];
    validateSmoothScrollFixture(false, { detected: false, lagPx: 0 }, nonSmooth);
    expect(nonSmooth).toEqual([]);
  });

  it("computes snapRecall/snapPrecision and fails unexpected snap metadata", () => {
    const graphWithSnap = (points: number[] | null) => {
      const raw = scrollRaw();
      raw.tracks[0]!.snap = points ? { points, direction: null, delayMs: null } : null;
      return buildMotionEvidenceGraph({ scroll: raw }).graph;
    };
    const triggerSelector = scrollRaw().tracks[0]!.selector;
    const fixture = (snap: boolean, snapPoints?: number[]) =>
      ({
        id: "snap-check",
        file: "snap-check.html",
        animwebTypes: [],
        mechanisms: ["gsap"],
        expected: {
          triggers: [
            {
              query: "#box",
              kind: "scrub" as const,
              startPx: 100,
              endPx: 900,
              tolerancePx: 16,
              ...(snap ? { snap: true, snapPoints: snapPoints ?? [0, 0.5, 1] } : {}),
            },
          ],
        },
      }) as any;

    expect(
      matchesExpectedSnapMetadata(
        { snap: true, snapPoints: [0, 0.5, 1] },
        { points: [0, 0.5, 1] },
      ),
    ).toBe(true);
    expect(
      matchesExpectedSnapMetadata({ snap: true, snapPoints: [0, 0.5, 1] }, { points: [0, 1] }),
    ).toBe(false);

    const matchedFailures: string[] = [];
    const matched = computeNewMetrics(
      fixture(true),
      graphWithSnap([0, 0.5, 1]),
      { "#box": triggerSelector },
      { macroFrames: [] },
      matchedFailures,
      [],
    );
    expect(matched.metrics.snapRecall).toBe(1);
    expect(matched.metrics.snapPrecision).toBe(1);
    expect(matchedFailures).toEqual([]);

    const mismatchFailures: string[] = [];
    const mismatched = computeNewMetrics(
      fixture(true),
      graphWithSnap([0, 0.25, 1]),
      { "#box": triggerSelector },
      { macroFrames: [] },
      mismatchFailures,
      [],
    );
    expect(mismatched.metrics.snapRecall).toBe(0);
    expect(mismatched.metrics.snapPrecision).toBe(0);
    expect(mismatchFailures.join(" ")).toMatch(/snap points missing or mismatch/);

    const unexpectedFailures: string[] = [];
    const unexpected = computeNewMetrics(
      fixture(false),
      graphWithSnap([0, 0.5, 1]),
      { "#box": triggerSelector },
      { macroFrames: [] },
      unexpectedFailures,
      [],
    );
    expect(unexpectedFailures.join(" ")).toMatch(/unexpected snap metadata/);
    expect(unexpected.metrics.snapPrecision).toBe(0);
  });
});

describe("motion benchmark tool-path observation validation", () => {
  const scrollFixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "css-scroll-translation")!;
  const scrollSelectorMap = {
    "#box": "html>body>main>div:nth-of-type(1)",
    "#scroll-track": "html>body>main>div:nth-of-type(2)",
  };
  const scrollEvidence = (overrides: Record<string, unknown> = {}) => ({
    version: 1,
    scenes: [],
    triggers: [
      { selector: scrollSelectorMap["#box"] },
      { selector: scrollSelectorMap["#scroll-track"] },
    ],
    tracks: [
      { selector: scrollSelectorMap["#box"] },
      { selector: scrollSelectorMap["#scroll-track"] },
    ],
    variants: [
      {
        kind: "reducedMotion",
        value: "prefers-reduced-motion: reduce",
        motion: "same",
        trackCount: 2,
        triggerCount: 2,
        interactionCount: 0,
        gaps: [],
      },
    ],
    truncated: false,
    gaps: [],
    limitations: [],
    ...overrides,
  });
  const jsonResponse = (body: unknown) => ({
    content: [{ type: "text", text: JSON.stringify(body) }],
  });
  const scrollObservation = (
    evidenceOverrides: Record<string, unknown> = {},
    bodyOverrides: Record<string, unknown> = {},
  ) =>
    runToolPathObservation(scrollFixture, {
      selectorMap: scrollSelectorMap,
      handlers: {
        analyzeScrollMap: (async () =>
          jsonResponse({
            evidence: scrollEvidence(evidenceOverrides),
            choreography: { hints: [], groups: [] },
            ...bodyOverrides,
          })) as any,
      },
    });

  it("accepts complete scroll evidence and rejects truncated or partial evidence", async () => {
    const ok = await scrollObservation();
    expect(ok?.ok, ok?.failures.join("; ")).toBe(true);
    expect(ok?.failures).toEqual([]);
    expect(ok?.evidence).toEqual({ triggers: 2, tracks: 2, valid: true });

    const truncated = await scrollObservation({ truncated: true });
    expect(truncated?.ok).toBe(false);
    expect(truncated?.failures.join(" ")).toMatch(/truncated/);
    expect(truncated?.evidence?.valid).toBe(false);

    const missingTrigger = await scrollObservation({
      triggers: [{ selector: scrollSelectorMap["#scroll-track"] }],
    });
    expect(missingTrigger?.ok).toBe(false);
    expect(missingTrigger?.failures.join(" ")).toMatch(/missing trigger selector #box/);

    const missingTrack = await scrollObservation({
      tracks: [{ selector: scrollSelectorMap["#box"] }],
    });
    expect(missingTrack?.ok).toBe(false);
    expect(missingTrack?.failures.join(" ")).toMatch(/missing track selector #scroll-track/);

    const missingVariant = await scrollObservation({ variants: [] });
    expect(missingVariant?.ok).toBe(false);
    expect(missingVariant?.failures.join(" ")).toMatch(/missing reduced-motion variant/);

    const unknownVariant = await scrollObservation({
      variants: [
        { kind: "reducedMotion", value: "prefers-reduced-motion: reduce", motion: "unknown" },
      ],
    });
    expect(unknownVariant?.ok).toBe(false);
    expect(unknownVariant?.failures.join(" ")).toMatch(/reduced-motion variant motion unknown/);
  });

  const hoverFixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "micro-hover")!;
  const hoverSelectorMap = {
    "#hover-card": "html>body>main>div",
    "#hover-card span": "html>body>main>div>span",
  };
  const hoverRows = () =>
    (hoverFixture.expected.interactions ?? []).map((exp) => ({
      action: exp.action,
      triggerSelector: exp.triggerQuery ?? exp.query,
      targetSelector: exp.query,
      pseudo: exp.pseudo,
      reverse: exp.reverse,
      states: [],
      channels: exp.props.map((property) => ({ property, keyframes: [] })),
    }));
  const hoverObservation = (body: unknown) =>
    runToolPathObservation(hoverFixture, {
      selectorMap: hoverSelectorMap,
      handlers: {
        analyzeHoverCensus: (async () => jsonResponse(body)) as any,
      },
    });

  it("accepts complete hover interactions and rejects truncated or partial output", async () => {
    const ok = await hoverObservation({
      interactions: hoverRows(),
      interactionTruncated: false,
    });
    expect(ok?.ok, ok?.failures.join("; ")).toBe(true);
    expect(ok?.failures).toEqual([]);
    expect(ok?.evidence).toEqual({ interactions: 4, valid: true });

    const truncated = await hoverObservation({
      interactions: hoverRows(),
      interactionTruncated: true,
    });
    expect(truncated?.ok).toBe(false);
    expect(truncated?.failures.join(" ")).toMatch(/truncated/);
    expect(truncated?.evidence?.valid).toBe(false);

    const missingAction = hoverRows();
    missingAction[0]!.action = "click";
    const actionObservation = await hoverObservation({ interactions: missingAction });
    expect(actionObservation?.ok).toBe(false);
    expect(actionObservation?.failures.join(" ")).toMatch(/missing interaction hover #hover-card/);

    const missingTarget = hoverRows();
    missingTarget[0]!.targetSelector = "#other";
    const targetObservation = await hoverObservation({ interactions: missingTarget });
    expect(targetObservation?.ok).toBe(false);
    expect(targetObservation?.failures.join(" ")).toMatch(/missing interaction hover #hover-card/);

    const missingTrigger = hoverRows();
    missingTrigger[0]!.triggerSelector = "#other";
    const triggerObservation = await hoverObservation({ interactions: missingTrigger });
    expect(triggerObservation?.ok).toBe(false);
    expect(triggerObservation?.failures.join(" ")).toMatch(/missing interaction hover #hover-card/);

    const missingProp = hoverRows();
    missingProp[0]!.channels = missingProp[0]!.channels.filter(
      (channel) => channel.property !== "boxShadow",
    );
    const propObservation = await hoverObservation({ interactions: missingProp });
    expect(propObservation?.ok).toBe(false);
    expect(propObservation?.failures.join(" ")).toMatch(/missing props boxShadow/);

    const partial = await hoverObservation({
      interactions: hoverRows().slice(0, 1),
      interactionTruncated: false,
    });
    expect(partial?.ok).toBe(false);
    expect(partial?.failures.join(" ")).toMatch(/interactions < expected 4/);
    expect(partial?.failures.join(" ")).toMatch(/missing interaction hover/);
  });
});

describe("mergeMotionEvidenceGraphs", () => {
  it("preserves scroll evidence and merges macro scenes/text/visual with dedupe and remapped ids", () => {
    const scroll = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
    scroll.gaps = ["unmeasured-easing"];
    scroll.limitations = ["scroll limitation", "shared limitation"];
    const macro = buildMotionEvidenceGraph({
      macro: {
        scenes: [{
          id: "scene-1",
          label: "load",
          startPx: 0,
          endPx: 0,
          startMs: 0,
          endMs: 500,
          triggerIds: ["trigger-1"],
          trackIds: ["track-1"],
        }],
        textAnimations: [{
          id: "text-1",
          selector: "#counter",
          kind: "counter",
          samples: [{ offset: 0, text: "0" }, { offset: 1, text: "100" }],
          finalText: "100",
          provenance: "observed-time-series",
          confidence: 0.7,
          gaps: [],
        }],
        visualTracks: [{
          id: "visual-1",
          selector: "#fx",
          renderer: "canvas-2d",
          opaque: true,
          roi: { x: 0, y: 0, width: 100, height: 80 },
          frames: [{ atMs: 0, shotHash: "h0", meanDelta: 0 }],
          provenance: "visual-inference",
          confidence: 0.5,
          gaps: ["opaque-renderer"],
        }],
      },
      cdp: [{
        id: "c1",
        kind: "started",
        type: "WebAnimation",
        name: null,
        playState: "running",
        currentTimeMs: 0,
        durationMs: 500,
        easing: "linear",
        targetSelector: "#macro-only",
      }],
    } as any).graph;
    macro.gaps = ["opaque-renderer"];
    macro.limitations = ["shared limitation", "macro limitation"];
    macro.truncated = true;
    // Give the macro graph a track id that collides with a scroll track id.
    const scrollTrackId = scroll.tracks[0]!.id;
    const scrollSelector = scroll.tracks[0]!.selector;
    macro.tracks.push({
      ...macro.tracks[0]!,
      id: scrollTrackId,
      selector: scrollSelector,
    });
    const merged = mergeMotionEvidenceGraphs(scroll, macro);
    expect(merged.triggers.some((t) => t.selector === scroll.triggers[0]!.selector)).toBe(true);
    expect(merged.tracks.some((t) => t.selector === scrollSelector && t.channels.length > 0)).toBe(true);
    expect(merged.tracks.filter((t) => t.selector === scrollSelector)).toHaveLength(1);
    expect(merged.tracks.some((t) => t.selector === "#macro-only" && t.provenance === "cdp")).toBe(true);
    expect(merged.scenes.some((s) => s.id === "scene-scroll")).toBe(true);
    expect(merged.scenes.some((s) => s.id === "scene-1")).toBe(true);
    expect(merged.textAnimations.some((t) => t.selector === "#counter")).toBe(true);
    expect(merged.visualTracks.some((t) => t.selector === "#fx" && t.frames.length === 1)).toBe(true);
    expect(merged.gaps).toEqual(expect.arrayContaining(["unmeasured-easing", "opaque-renderer"]));
    expect(merged.limitations).toEqual(expect.arrayContaining(["scroll limitation", "macro limitation"]));
    expect(new Set(merged.limitations).size).toBe(merged.limitations.length);
    expect(merged.truncated).toBe(true);
    // Remapped track ids are referenced by remapped trigger/scene entries.
    const triggerIds = new Set(merged.triggers.map((t) => t.id));
    const trackIds = new Set(merged.tracks.map((t) => t.id));
    for (const scene of merged.scenes) {
      for (const id of scene.triggerIds) expect(triggerIds.has(id)).toBe(true);
      for (const id of scene.trackIds) expect(trackIds.has(id)).toBe(true);
    }
  });

  it("handles empty/null graphs and keeps base evidence when overlay is empty", () => {
    const scroll = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
    const merged = mergeMotionEvidenceGraphs(scroll, buildMotionEvidenceGraph({}).graph);
    expect(merged.tracks).toHaveLength(scroll.tracks.length);
    expect(merged.triggers).toHaveLength(scroll.triggers.length);
    expect(mergeMotionEvidenceGraphs(null, scroll).tracks).toHaveLength(scroll.tracks.length);
    expect(mergeMotionEvidenceGraphs(scroll, null).tracks).toHaveLength(scroll.tracks.length);
    expect(mergeMotionEvidenceGraphs(null, null).tracks).toEqual([]);
  });

  it("rewrites timelineId references on colliding timeline ids and merges deduped trigger trackIds/gaps", () => {
    const scroll = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
    const baseTrigger = scroll.triggers[0]!;
    const baseTrack = scroll.tracks[0]!;
    scroll.timelines = [{ id: "timeline-1", triggerIds: [baseTrigger.id], positionMs: 0, staggerMs: null }];
    baseTrack.timelineId = "timeline-1";
    baseTrigger.timelineId = "timeline-1";

    const raw = scrollRaw();
    raw.tracks.push({
      ...raw.tracks[0]!,
      selector: "html>body>aside:nth-of-type(1)",
      startPx: 0,
      endPx: 200,
      channels: [{ property: "opacity", samples: [{ y: 0, value: "1" }, { y: 200, value: "0" }] }],
    });
    const overlay = buildMotionEvidenceGraph({ scroll: raw }).graph;
    const overlayBaseTrack = overlay.tracks.find((t) => t.selector === baseTrack.selector)!;
    const overlayExtraTrack = overlay.tracks.find((t) => t.selector === "html>body>aside:nth-of-type(1)")!;
    const overlayBaseTrigger = overlay.triggers.find((t) => t.selector === baseTrigger.selector)!;
    const overlayExtraTrigger = overlay.triggers.find((t) => t.selector === "html>body>aside:nth-of-type(1)")!;
    // Real id collision on a different selector exercises the track id remap branch.
    overlayExtraTrack.id = baseTrack.id;
    overlayExtraTrack.timelineId = "timeline-1";
    overlayExtraTrigger.id = "trigger-extra";
    overlayExtraTrigger.timelineId = "timeline-1";
    overlayExtraTrigger.trackIds = [baseTrack.id];
    overlay.timelines = [{ id: "timeline-1", triggerIds: ["trigger-extra"], positionMs: 50, staggerMs: null }];
    // Deduped trigger (same key as base trigger) contributes an extra trackId and gap.
    overlayBaseTrigger.trackIds = [baseTrack.id];
    overlayBaseTrigger.gaps = ["unmeasured-duration"];

    const merged = mergeMotionEvidenceGraphs(scroll, overlay);
    const baseTimeline = merged.timelines.find((t) => t.id === "timeline-1")!;
    const renamedTimeline = merged.timelines.find((t) => t.id === "timeline-1-m2")!;
    expect(baseTimeline).toBeTruthy();
    expect(renamedTimeline).toBeTruthy();
    expect(renamedTimeline.triggerIds).toEqual(["trigger-extra"]);
    const remappedId = `${baseTrack.id}-m2`;
    const mergedExtraTrack = merged.tracks.find((t) => t.id === remappedId)!;
    const mergedExtraTrigger = merged.triggers.find((t) => t.id === "trigger-extra")!;
    expect(mergedExtraTrack.selector).toBe("html>body>aside:nth-of-type(1)");
    expect(mergedExtraTrack.timelineId).toBe("timeline-1-m2");
    expect(mergedExtraTrigger.timelineId).toBe("timeline-1-m2");
    expect(mergedExtraTrigger.trackIds).toEqual([remappedId]);
    expect(merged.tracks.find((t) => t.selector === baseTrack.selector)!.timelineId).toBe("timeline-1");
    // Deduped trigger keeps the base track and gains the overlay trackId + gap.
    const mergedBaseTrigger = merged.triggers.find((t) => t.selector === baseTrigger.selector && t.id === baseTrigger.id)!;
    expect(mergedBaseTrigger.trackIds).toEqual(expect.arrayContaining([baseTrack.id, remappedId]));
    expect(mergedBaseTrigger.gaps).toContain("unmeasured-duration");
  });

  it("prunes dangling graph references and timelineIds after normalization caps", () => {
    const raw = scrollRaw();
    raw.tracks = Array.from({ length: 60 }, (_, i) => ({
      ...raw.tracks[0]!,
      selector: `html>body>section:nth-of-type(${i + 1})`,
      startPx: i * 10,
      endPx: i * 10 + 50,
    }));
    const base = buildMotionEvidenceGraph({ scroll: raw }).graph;
    base.timelines = [{ id: "timeline-keep", triggerIds: [base.triggers[0]!.id], positionMs: 0, staggerMs: null }];
    base.tracks.forEach((track, i) => {
      if (i === 0) track.timelineId = "timeline-keep";
      if (i === 1) track.timelineId = "timeline-ghost";
    });
    const extraRaw = scrollRaw();
    extraRaw.tracks = Array.from({ length: 5 }, (_, i) => ({
      ...extraRaw.tracks[0]!,
      selector: `html>body>article:nth-of-type(${i + 1})`,
      startPx: 0,
      endPx: 50,
    }));
    const overlay = buildMotionEvidenceGraph({ scroll: extraRaw }).graph;
    const merged = mergeMotionEvidenceGraphs(base, overlay);
    expect(merged.tracks.length).toBeLessThanOrEqual(60);
    const triggerIds = new Set(merged.triggers.map((t) => t.id));
    const trackIds = new Set(merged.tracks.map((t) => t.id));
    const timelineIds = new Set(merged.timelines.map((t) => t.id));
    for (const scene of merged.scenes) {
      for (const id of scene.triggerIds) expect(triggerIds.has(id)).toBe(true);
      for (const id of scene.trackIds) expect(trackIds.has(id)).toBe(true);
    }
    for (const timeline of merged.timelines) {
      for (const id of timeline.triggerIds) expect(triggerIds.has(id)).toBe(true);
    }
    for (const track of merged.tracks) {
      if (track.timelineId) expect(timelineIds.has(track.timelineId)).toBe(true);
    }
    for (const trigger of merged.triggers) {
      if (trigger.timelineId) expect(timelineIds.has(trigger.timelineId)).toBe(true);
    }
    expect(merged.tracks.find((t) => t.timelineId === "timeline-ghost")).toBeUndefined();
  });

  it("uniques overlay visual/text/interaction ids and keeps references valid", () => {
    const interaction = (id: string, selector: string) => ({
      id,
      triggerSelector: selector,
      action: "click",
      targetSelector: selector,
      mechanism: "css-transition",
      states: [{
        name: "rest", styles: { opacity: "1" }, attrs: {}, timestampMs: 0,
      }],
      channels: [],
      timing: {
        durationMs: 200, delayMs: 0, staggerMs: null, iterations: null, direction: null, fill: null,
        easing: { raw: "ease-out", normalized: "ease-out", source: "exact", fitError: 0 },
      },
      reverse: false,
      provenance: "runtime-api",
      confidence: 1,
      gaps: [],
    });
    const textAnimation = (id: string, selector: string) => ({
      id, selector, kind: "counter",
      samples: [{ offset: 0, text: "0" }, { offset: 1, text: "1" }],
      provenance: "observed-time-series", confidence: 0.7, gaps: [],
    });
    const visualTrack = (id: string, selector: string) => ({
      id, selector, renderer: "canvas-2d", opaque: true,
      roi: { x: 0, y: 0, width: 10, height: 10 },
      frames: [{ atMs: 0, shotHash: "h", meanDelta: 0 }],
      provenance: "visual-inference", confidence: 0.5, gaps: ["opaque-renderer"],
    });
    const base = buildMotionEvidenceGraph({
      scroll: scrollRaw(),
      interactions: [interaction("i-1", "#base-btn")],
      macro: {
        textAnimations: [textAnimation("t-1", "#base-counter")],
        visualTracks: [visualTrack("visual-1", "#base-canvas")],
      },
    } as any).graph;
    const overlay = buildMotionEvidenceGraph({
      interactions: [interaction("i-1", "#other-btn")],
      macro: {
        textAnimations: [textAnimation("t-1", "#other-counter")],
        visualTracks: [visualTrack("visual-1", "#other-canvas")],
      },
    } as any).graph;
    const merged = mergeMotionEvidenceGraphs(base, overlay);
    for (const collection of [
      merged.interactions.map((item) => item.id),
      merged.textAnimations.map((item) => item.id),
      merged.visualTracks.map((item) => item.id),
    ]) {
      expect(collection).toHaveLength(2);
      expect(new Set(collection).size).toBe(2);
    }
    expect(merged.interactions.map((item) => item.id)).toEqual(
      expect.arrayContaining(["i-1", "i-1-m2"]),
    );
    expect(merged.textAnimations.map((item) => item.id)).toEqual(
      expect.arrayContaining(["t-1", "t-1-m2"]),
    );
    expect(merged.visualTracks.map((item) => item.id)).toEqual(
      expect.arrayContaining(["visual-1", "visual-1-m2"]),
    );
    const triggerIds = new Set(merged.triggers.map((item) => item.id));
    const trackIds = new Set(merged.tracks.map((item) => item.id));
    const timelineIds = new Set(merged.timelines.map((item) => item.id));
    for (const scene of merged.scenes) {
      for (const id of scene.triggerIds) expect(triggerIds.has(id)).toBe(true);
      for (const id of scene.trackIds) expect(trackIds.has(id)).toBe(true);
    }
    for (const trigger of merged.triggers) {
      for (const id of trigger.trackIds) expect(trackIds.has(id)).toBe(true);
      if (trigger.timelineId) expect(timelineIds.has(trigger.timelineId)).toBe(true);
    }
    for (const track of merged.tracks) {
      if (track.timelineId) expect(timelineIds.has(track.timelineId)).toBe(true);
    }
    for (const timeline of merged.timelines) {
      for (const id of timeline.triggerIds) expect(triggerIds.has(id)).toBe(true);
    }
  });

  it("merges micro interactions into a scroll graph without dropping either side", () => {
    const scroll = buildMotionEvidenceGraph({ scroll: scrollRaw() }).graph;
    const micro = buildMotionEvidenceGraph({
      interactions: [{
        id: "i1",
        triggerSelector: "#btn",
        action: "click",
        targetSelector: "#btn",
        mechanism: "css-transition",
        states: [
          { name: "rest", styles: { opacity: "1" }, attrs: {}, timestampMs: 0 },
          { name: "settled", styles: { opacity: "0.5" }, attrs: {}, timestampMs: 200 },
        ],
        channels: [],
        timing: { durationMs: 200, delayMs: 0, staggerMs: null, iterations: null, direction: null, fill: null, easing: { raw: "ease-out", normalized: "ease-out", source: "exact", fitError: 0 } },
        reverse: true,
        provenance: "runtime-api",
        confidence: 1,
        gaps: [],
      }],
    }).graph;
    const merged = mergeMotionEvidenceGraphs(scroll, micro);
    expect(merged.tracks).toHaveLength(scroll.tracks.length);
    expect(merged.triggers).toHaveLength(scroll.triggers.length);
    expect(merged.interactions).toHaveLength(1);
    expect(merged.interactions[0]!.triggerSelector).toBe("#btn");
  });

  it("validates expected reduced-motion variants and fails mismatches", () => {
    const failures: string[] = [];
    validateReducedMotionVariant(
      "none",
      {
        kind: "reducedMotion",
        value: "prefers-reduced-motion: reduce",
        motion: "same",
        trackCount: 1,
        triggerCount: 1,
        interactionCount: 0,
        gaps: ["reduced-motion-absent"],
      },
      failures,
    );
    expect(failures.join(" ")).toMatch(/same != expected none/);

    const ok: string[] = [];
    validateReducedMotionVariant(
      "none",
      {
        kind: "reducedMotion",
        value: "prefers-reduced-motion: reduce",
        motion: "none",
        trackCount: 0,
        triggerCount: 0,
        interactionCount: 0,
        gaps: [],
      },
      ok,
    );
    expect(ok).toEqual([]);

    const missing: string[] = [];
    validateReducedMotionVariant("reduced", null, missing);
    expect(missing.join(" ")).toMatch(/missing/i);
  });
});
