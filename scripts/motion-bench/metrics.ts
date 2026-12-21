// Pure benchmark metrics/threshold helpers (spec §15.2). No browser imports.

export const MOTION_BENCH_THRESHOLDS = {
  triggerStartMeanErrorPx: 8,
  triggerEndMeanErrorPx: 10,
  triggerP95ErrorPx: 24,
  scrubEnterAccuracy: 0.98,
  pinRecall: 0.95,
  pinPrecision: 0.95,
  snapRecall: 0.90,
  durationMeanErrorMs: 25,
  durationP95ErrorMs: 50,
  easingCurveRms: 0.06,
  trajectoryRmsMean: 0.06,
  trajectoryRmsP95: 0.12,
  velocityCorrelationMean: 0.90,
  trackRecall: 0.95,
  trackPrecision: 0.95,
  extraTracksPerFixture: 1,
  filmstripFrameSimilarity: 0.90,
  visualComponentDeltaPx: 8,
  microPropertyRecall: 0.95,
  microReverseRecall: 0.90,
  payloadBytesP95: 1_500_000,
  runtimeMsP95: 45_000,
  inPageLongTaskMsP95: 200,
} as const;

export type BenchMetricKey = keyof typeof MOTION_BENCH_THRESHOLDS;
export type BenchMetricDirection = "max" | "min";

export interface BenchMetrics {
  fixtures: number;
  triggerStartMeanErrorPx: number | null;
  triggerEndMeanErrorPx: number | null;
  triggerP95ErrorPx: number | null;
  scrubEnterAccuracy: number | null;
  pinRecall: number | null;
  pinPrecision: number | null;
  snapRecall: number | null;
  durationMeanErrorMs: number | null;
  durationP95ErrorMs: number | null;
  easingCurveRms: number | null;
  trajectoryRmsMean: number | null;
  trajectoryRmsP95: number | null;
  velocityCorrelationMean: number | null;
  trackRecall: number | null;
  trackPrecision: number | null;
  extraTracksPerFixture: number | null;
  filmstripFrameSimilarity: number | null;
  visualComponentDeltaPx: number | null;
  microPropertyRecall: number | null;
  microReverseRecall: number | null;
  payloadBytesP95: number | null;
  runtimeMsP95: number | null;
  inPageLongTaskMsP95: number | null;
}

export interface ThresholdFailure {
  metric: keyof BenchMetrics;
  actual: number | null;
  threshold: number;
  direction: BenchMetricDirection;
}

export const BENCH_METRIC_DIRECTIONS: Record<BenchMetricKey, BenchMetricDirection> = {
  triggerStartMeanErrorPx: "max",
  triggerEndMeanErrorPx: "max",
  triggerP95ErrorPx: "max",
  scrubEnterAccuracy: "min",
  pinRecall: "min",
  pinPrecision: "min",
  snapRecall: "min",
  durationMeanErrorMs: "max",
  durationP95ErrorMs: "max",
  easingCurveRms: "max",
  trajectoryRmsMean: "max",
  trajectoryRmsP95: "max",
  velocityCorrelationMean: "min",
  trackRecall: "min",
  trackPrecision: "min",
  extraTracksPerFixture: "max",
  filmstripFrameSimilarity: "min",
  visualComponentDeltaPx: "max",
  microPropertyRecall: "min",
  microReverseRecall: "min",
  payloadBytesP95: "max",
  runtimeMsP95: "max",
  inPageLongTaskMsP95: "max",
};

const METRIC_KEYS = Object.keys(MOTION_BENCH_THRESHOLDS) as BenchMetricKey[];
const MEAN_METRICS = new Set<BenchMetricKey>([
  "triggerStartMeanErrorPx",
  "triggerEndMeanErrorPx",
  "scrubEnterAccuracy",
  "pinRecall",
  "pinPrecision",
  "snapRecall",
  "durationMeanErrorMs",
  "easingCurveRms",
  "trajectoryRmsMean",
  "velocityCorrelationMean",
  "trackRecall",
  "trackPrecision",
  "extraTracksPerFixture",
  "filmstripFrameSimilarity",
  "visualComponentDeltaPx",
  "microPropertyRecall",
  "microReverseRecall",
]);
const P95_METRICS = new Set<BenchMetricKey>([
  "triggerP95ErrorPx",
  "durationP95ErrorMs",
  "trajectoryRmsP95",
  "payloadBytesP95",
  "runtimeMsP95",
  "inPageLongTaskMsP95",
]);

export function emptyBenchMetrics(): BenchMetrics {
  const metrics: Record<string, number | null> = { fixtures: 0 };
  for (const key of METRIC_KEYS) metrics[key] = null;
  return metrics as unknown as BenchMetrics;
}

export function evaluateBenchThresholds(metrics: BenchMetrics): {
  passed: boolean;
  failures: ThresholdFailure[];
} {
  const failures: ThresholdFailure[] = [];
  for (const key of METRIC_KEYS) {
    const threshold = MOTION_BENCH_THRESHOLDS[key];
    const direction = BENCH_METRIC_DIRECTIONS[key];
    const raw = metrics?.[key];
    const actual = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    const ok =
      actual !== null && (direction === "max" ? actual <= threshold : actual >= threshold);
    if (!ok) failures.push({ metric: key, actual, threshold, direction });
  }
  return { passed: failures.length === 0, failures };
}

export function compareToBaseline(
  current: BenchMetrics,
  baseline: Partial<BenchMetrics>,
): { improved: string[]; regressed: string[]; unchanged: string[] } {
  const improved: string[] = [];
  const regressed: string[] = [];
  const unchanged: string[] = [];
  const eps = 1e-9;
  for (const key of METRIC_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(baseline, key)) continue;
    const rawCurrent = current?.[key];
    const rawBaseline = baseline[key];
    const cur =
      typeof rawCurrent === "number" && Number.isFinite(rawCurrent) ? rawCurrent : null;
    const base =
      typeof rawBaseline === "number" && Number.isFinite(rawBaseline) ? rawBaseline : null;
    if (cur === null && base === null) {
      unchanged.push(key);
      continue;
    }
    if (cur === null) {
      regressed.push(key);
      continue;
    }
    if (base === null) {
      improved.push(key);
      continue;
    }
    if (Math.abs(cur - base) <= eps * Math.max(1, Math.abs(cur), Math.abs(base))) {
      unchanged.push(key);
      continue;
    }
    const direction = BENCH_METRIC_DIRECTIONS[key];
    const better = direction === "max" ? cur < base : cur > base;
    if (better) improved.push(key);
    else regressed.push(key);
  }
  return { improved, regressed, unchanged };
}

interface FixtureAggregation {
  weights?: Partial<Record<BenchMetricKey, number>>;
  samples?: Partial<Record<BenchMetricKey, number[]>>;
}

interface FixtureResultLike {
  metrics?: Partial<BenchMetrics>;
  __aggregation?: FixtureAggregation;
}

function percentile(values: number[], p: number): number | null {
  const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (finite.length === 0) return null;
  const sorted = [...finite].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

export function p95(values: number[]): number | null {
  return percentile(values, 0.95);
}

export function aggregateFixtureResults(
  results: (FixtureResultLike & { fixture?: string })[],
): BenchMetrics {
  const out = emptyBenchMetrics();
  const list = Array.isArray(results) ? results : [];
  out.fixtures = list.length;

  for (const key of MEAN_METRICS) {
    let weightedSum = 0;
    let weightSum = 0;
    for (const result of list) {
      const raw = result?.metrics?.[key];
      if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
      const weight = result?.__aggregation?.weights?.[key];
      const w = typeof weight === "number" && Number.isFinite(weight) ? weight : 1;
      if (w <= 0) continue;
      weightedSum += raw * w;
      weightSum += w;
    }
    out[key] = weightSum > 0 ? weightedSum / weightSum : null;
  }

  for (const key of P95_METRICS) {
    const values: number[] = [];
    for (const result of list) {
      const samples = result?.__aggregation?.samples?.[key];
      if (Array.isArray(samples) && samples.length > 0) {
        for (const sample of samples) {
          if (typeof sample === "number" && Number.isFinite(sample)) values.push(sample);
        }
        continue;
      }
      const raw = result?.metrics?.[key];
      if (typeof raw === "number" && Number.isFinite(raw)) values.push(raw);
    }
    out[key] = percentile(values, 0.95);
  }

  return out;
}

export interface SummaryFixture {
  fixture: string;
  mode: string;
  runtimeMs: number;
  payloadBytes: number;
  longTaskMs: number;
  truncated: boolean;
  failures: string[];
  gaps: string[];
}

export interface SummaryReport {
  schemaVersion?: number;
  mode: string;
  generatedAt?: string;
  ref?: string;
  fixtures: SummaryFixture[];
  metrics: BenchMetrics;
  thresholds: { passed: boolean; failures: ThresholdFailure[] };
  baseline?: Partial<BenchMetrics>;
  live?: unknown[];
}

const fmtNumber = (value: number | null | undefined, digits = 4): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return "null";
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(digits)));
};

export function formatSummary(report: SummaryReport): string {
  const lines: string[] = [];
  lines.push("# Motion Benchmark Summary");
  lines.push("");
  lines.push(`- Mode: ${report.mode}`);
  if (report.ref) lines.push(`- Ref: ${report.ref}`);
  if (report.generatedAt) lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Fixtures: ${report.fixtures.length}`);
  lines.push(
    `- Thresholds: ${report.thresholds.passed ? "PASS" : "FAIL"} (${report.thresholds.failures.length} failures)`,
  );
  lines.push("");

  const comparison = report.baseline ? compareToBaseline(report.metrics, report.baseline) : null;
  if (report.thresholds.failures.length > 0) {
    lines.push("## Threshold failures");
    lines.push("");
    for (const failure of report.thresholds.failures) {
      lines.push(
        `- ${failure.metric}: actual=${fmtNumber(failure.actual)} threshold=${failure.threshold} (${failure.direction})`,
      );
    }
    lines.push("");
  }

  lines.push("## Metrics");
  lines.push("");
  lines.push("| Metric | Actual | Threshold | Direction | Status | Baseline |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const key of METRIC_KEYS) {
    const actual = report.metrics[key];
    const threshold = MOTION_BENCH_THRESHOLDS[key];
    const direction = BENCH_METRIC_DIRECTIONS[key];
    const ok =
      typeof actual === "number" &&
      Number.isFinite(actual) &&
      (direction === "max" ? actual <= threshold : actual >= threshold);
    const base = report.baseline?.[key];
    lines.push(
      `| ${key} | ${fmtNumber(actual)} | ${threshold} | ${direction} | ${ok ? "PASS" : "FAIL"} | ${fmtNumber(base)} |`,
    );
  }
  lines.push("");

  if (comparison) {
    lines.push("## Baseline comparison");
    lines.push("");
    lines.push(`- Improved: ${comparison.improved.join(", ") || "none"}`);
    lines.push(`- Regressed: ${comparison.regressed.join(", ") || "none"}`);
    lines.push(`- Unchanged: ${comparison.unchanged.join(", ") || "none"}`);
    lines.push("");
  }

  lines.push("## Fixtures");
  lines.push("");
  lines.push("| Fixture | Mode | Runtime ms | Payload bytes | Long task ms | Truncated | Failures | Gaps |");
  lines.push("| --- | --- | ---: | ---: | ---: | --- | --- | --- |");
  for (const fixture of report.fixtures) {
    lines.push(
      `| ${fixture.fixture} | ${fixture.mode} | ${fmtNumber(fixture.runtimeMs)} | ${fmtNumber(fixture.payloadBytes)} | ${fmtNumber(fixture.longTaskMs)} | ${fixture.truncated ? "yes" : "no"} | ${fixture.failures.length} | ${fixture.gaps.length} |`,
    );
  }
  if (report.fixtures.some((f) => f.failures.length > 0 || f.gaps.length > 0)) {
    lines.push("");
    for (const fixture of report.fixtures) {
      for (const failure of fixture.failures) {
        lines.push(`- failure ${fixture.fixture}: ${failure}`);
      }
      for (const gap of fixture.gaps) {
        lines.push(`- gap ${fixture.fixture}: ${gap}`);
      }
    }
  }
  if (report.live && report.live.length > 0) {
    lines.push("");
    lines.push("## Live evidence (not thresholded)");
    lines.push("");
    lines.push("```json");
    lines.push(JSON.stringify(report.live, null, 2));
    lines.push("```");
  }
  lines.push("");
  return lines.join("\n");
}
