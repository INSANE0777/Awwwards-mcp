// Pure benchmark metrics/threshold helpers (spec §15.2). No browser imports.

export const MOTION_BENCH_THRESHOLDS = {
  triggerStartMeanErrorPx: 8,
  triggerEndMeanErrorPx: 10,
  triggerP95ErrorPx: 24,
  scrubEnterAccuracy: 0.98,
  pinRecall: 0.95,
  pinPrecision: 0.95,
  snapRecall: 0.90,
  snapPrecision: 0.95,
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
  snapPrecision: number | null;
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
  /** Offending fixture ids derived from per-fixture metrics/samples. */
  fixtures?: string[];
}

export interface FixtureFailure {
  fixture: string;
  message: string;
}

export const BENCH_METRIC_DIRECTIONS: Record<BenchMetricKey, BenchMetricDirection> = {
  triggerStartMeanErrorPx: "max",
  triggerEndMeanErrorPx: "max",
  triggerP95ErrorPx: "max",
  scrubEnterAccuracy: "min",
  pinRecall: "min",
  pinPrecision: "min",
  snapRecall: "min",
  snapPrecision: "min",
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
  "snapPrecision",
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
  denominators?: Partial<Record<BenchMetricKey, number>>;
  longTaskSamples?: number;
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

function fixtureDenominator(
  result: FixtureResultLike,
  key: BenchMetricKey,
  requireSerialized: boolean,
): number | null {
  const serialized = result?.denominators?.[key];
  if (requireSerialized) {
    return typeof serialized === "number" && Number.isFinite(serialized) && serialized > 0
      ? serialized
      : null;
  }
  if (typeof serialized === "number" && Number.isFinite(serialized) && serialized > 0) {
    return serialized;
  }
  const weight = result?.__aggregation?.weights?.[key];
  if (typeof weight === "number" && Number.isFinite(weight) && weight > 0) return weight;
  return null;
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
    let applicableMissing = false;
    for (const result of list) {
      const denominator = fixtureDenominator(result, key, false);
      const raw = result?.metrics?.[key];
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        if (
          denominator !== null &&
          result?.metrics &&
          Object.prototype.hasOwnProperty.call(result.metrics, key)
        ) {
          applicableMissing = true;
        }
        continue;
      }
      const w = denominator ?? 1;
      weightedSum += raw * w;
      weightSum += w;
    }
    out[key] = applicableMissing || weightSum <= 0 ? null : weightedSum / weightSum;
  }

  for (const key of P95_METRICS) {
    if (key === "inPageLongTaskMsP95") {
      out[key] = aggregateRawLongTaskP95(list);
      continue;
    }
    const values: number[] = [];
    let applicableMissing = false;
    for (const result of list) {
      const denominator = fixtureDenominator(result, key, false);
      const raw = result?.metrics?.[key];
      const samples = result?.__aggregation?.samples?.[key];
      if (typeof raw !== "number" || !Number.isFinite(raw)) {
        if (
          denominator !== null ||
          (result?.metrics &&
            Object.prototype.hasOwnProperty.call(result.metrics, key))
        ) {
          applicableMissing = true;
        }
        continue;
      }
      if (Array.isArray(samples) && samples.length > 0) {
        for (const sample of samples) {
          if (typeof sample === "number" && Number.isFinite(sample)) values.push(sample);
        }
        continue;
      }
      values.push(raw);
    }
    out[key] = applicableMissing ? null : percentile(values, 0.95);
  }

  return out;
}

// inPageLongTaskMsP95 is a true p95 over raw in-page long-task entries across
// all fixtures, not a p95 over per-fixture maxima. Fixtures with zero entries
// contribute no synthetic zero sample once any task exists; an all-clean run
// with no long tasks is honestly 0, while missing instrumentation stays null.
function aggregateRawLongTaskP95(list: FixtureResultLike[]): number | null {
  const rawSamples: number[] = [];
  let observedFixtures = 0;
  let applicableMissing = false;
  for (const result of list) {
    const denominator = fixtureDenominator(result, "inPageLongTaskMsP95", false);
    const raw = result?.metrics?.inPageLongTaskMsP95;
    const hasKey = Boolean(
      result?.metrics &&
        Object.prototype.hasOwnProperty.call(result.metrics, "inPageLongTaskMsP95"),
    );
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      if (denominator !== null || hasKey) applicableMissing = true;
      continue;
    }
    observedFixtures++;
    const samples = result?.__aggregation?.samples?.inPageLongTaskMsP95;
    if (Array.isArray(samples)) {
      for (const sample of samples) {
        if (typeof sample === "number" && Number.isFinite(sample) && sample > 0) {
          rawSamples.push(sample);
        }
      }
    } else if (raw > 0) {
      rawSamples.push(raw);
    }
  }
  if (applicableMissing) return null;
  if (rawSamples.length > 0) return percentile(rawSamples, 0.95);
  return observedFixtures > 0 ? 0 : null;
}

export function aggregateDenominators(
  results: (FixtureResultLike & { fixture?: string })[],
): Partial<Record<BenchMetricKey, number>> {
  const out: Partial<Record<BenchMetricKey, number>> = {};
  const list = Array.isArray(results) ? results : [];
  for (const key of [...MEAN_METRICS, ...P95_METRICS]) {
    let total = 0;
    for (const result of list) {
      const raw = result?.metrics?.[key];
      let denominator = fixtureDenominator(result, key, false);
      if (denominator === null) {
        if (typeof raw === "number" && Number.isFinite(raw)) denominator = 1;
        else if (
          result?.metrics &&
          Object.prototype.hasOwnProperty.call(result.metrics, key)
        ) {
          denominator = 0;
        }
      }
      if (denominator !== null && denominator > 0) total += denominator;
    }
    if (total > 0) out[key] = total;
  }
  return out;
}

export function aggregateSampleCounts(
  results: (FixtureResultLike & { fixture?: string })[],
): Partial<Record<BenchMetricKey, number>> {
  const out: Partial<Record<BenchMetricKey, number>> = {};
  const list = Array.isArray(results) ? results : [];
  let total = 0;
  let seen = false;
  for (const result of list) {
    const explicit = result?.longTaskSamples;
    const samples = result?.__aggregation?.samples?.inPageLongTaskMsP95;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
      total += Math.floor(explicit);
      seen = true;
    } else if (Array.isArray(samples)) {
      total += samples.filter((sample) => typeof sample === "number" && Number.isFinite(sample)).length;
      seen = true;
    }
  }
  if (seen) out.inPageLongTaskMsP95 = total;
  return out;
}

export function validateCliOptions(opts: {
  legacy: boolean;
  writeBaseline: boolean;
  fixture?: string;
  check?: boolean;
}): string | null {
  if (opts.writeBaseline && !opts.legacy) {
    return "--write-baseline requires --legacy (measured PR #121 baseline path)";
  }
  if (opts.writeBaseline && opts.fixture) {
    return "--write-baseline cannot be combined with --fixture (baseline must cover the full corpus)";
  }
  return null;
}

export function validateBaselineWorktree(
  opts: { writeBaseline: boolean },
  readGitStatus: () => string,
): string | null {
  if (!opts.writeBaseline) return null;
  let status = "";
  try {
    status = String(readGitStatus() ?? "");
  } catch (err) {
    return `--write-baseline could not verify a clean worktree (git status failed: ${
      err instanceof Error ? err.message : String(err)
    })`;
  }
  if (status.trim().length > 0) {
    const preview = status
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .slice(0, 12)
      .join("\n");
    return `--write-baseline requires a clean worktree; commit or stash changes first (git status --porcelain):\n${preview}`;
  }
  return null;
}

export function evaluateBaselineIntegrity(
  baseline: { corpusHash?: unknown } | null | undefined,
  currentCorpusHash: string,
): { ok: boolean; baselineCorpusHash: string | null; message?: string } {
  if (!baseline || typeof baseline !== "object") {
    return { ok: true, baselineCorpusHash: null };
  }
  const baselineCorpusHash =
    typeof baseline.corpusHash === "string" && baseline.corpusHash.trim()
      ? baseline.corpusHash.trim()
      : null;
  if (!baselineCorpusHash) {
    return {
      ok: false,
      baselineCorpusHash: null,
      message: `stale baseline: baseline.json has no corpusHash; current fixture corpus is ${currentCorpusHash}; regenerate with npm run motion:bench -- --legacy --write-baseline on a clean tree`,
    };
  }
  if (baselineCorpusHash !== currentCorpusHash) {
    return {
      ok: false,
      baselineCorpusHash,
      message: `stale baseline: baseline.json corpusHash ${baselineCorpusHash} != current fixture corpus ${currentCorpusHash}; regenerate with npm run motion:bench -- --legacy --write-baseline on a clean tree`,
    };
  }
  return { ok: true, baselineCorpusHash };
}

export function gateBenchMetrics(
  metrics: BenchMetrics,
  fixtureFailures: FixtureFailure[] = [],
): { passed: boolean; failures: ThresholdFailure[]; fixtureFailures: FixtureFailure[] } {
  const evaluated = evaluateBenchThresholds(metrics);
  const clean = Array.isArray(fixtureFailures) ? fixtureFailures : [];
  return {
    passed: evaluated.passed && clean.length === 0,
    failures: evaluated.failures,
    fixtureFailures: clean,
  };
}

export interface SummaryFixture {
  fixture: string;
  mode: string;
  workload?: "library";
  runtimeMs: number;
  payloadBytes: number;
  longTaskMs: number;
  longTaskSamples?: number;
  truncated: boolean;
  failures: string[];
  gaps: string[];
  denominators?: Partial<Record<BenchMetricKey, number>>;
  smoothScroll?: { detected: boolean; lagPx: number | null } | null;
  reducedMotion?: {
    kind: string;
    value: string;
    motion: string;
    trackCount: number;
    triggerCount: number;
    interactionCount: number;
    gaps: string[];
  } | null;
}

export interface ToolObservation {
  fixture: string;
  tool: "analyze_scroll_map" | "analyze_hover_census";
  workload: "tool";
  runtimeMs: number;
  responseBytes: number;
  ok: boolean;
  failures: string[];
  evidence?: {
    triggers?: number;
    tracks?: number;
    interactions?: number;
    valid: boolean;
  };
}

export interface SummaryReport {
  schemaVersion?: number;
  mode: string;
  generatedAt?: string;
  ref?: string;
  corpusHash?: string;
  fixtures: SummaryFixture[];
  metrics: BenchMetrics;
  denominators?: Partial<Record<BenchMetricKey, number>>;
  sampleCounts?: Partial<Record<BenchMetricKey, number>>;
  thresholds: {
    passed: boolean;
    failures: ThresholdFailure[];
    fixtureFailures?: FixtureFailure[];
  };
  baseline?: Partial<BenchMetrics>;
  baselineIntegrity?: { ok: boolean; baselineCorpusHash: string | null; message?: string };
  toolObservations?: ToolObservation[];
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
  if (report.baselineIntegrity) {
    lines.push(
      `- Baseline integrity: ${report.baselineIntegrity.ok ? "OK" : "STALE"}${report.baselineIntegrity.ok ? "" : ` (${report.baselineIntegrity.message ?? "corpus hash mismatch"})`}`,
    );
  }
  const fixtureFailures = report.thresholds.fixtureFailures ?? [];
  const thresholdFailureCount = report.thresholds.failures.length;
  const fixtureFailureCount = fixtureFailures.length;
  lines.push(
    `- Thresholds: ${report.thresholds.passed ? "PASS" : "FAIL"} (${thresholdFailureCount} threshold failure${thresholdFailureCount === 1 ? "" : "s"}, ${fixtureFailureCount} fixture/tool failure${fixtureFailureCount === 1 ? "" : "s"})`,
  );
  lines.push("");

  const comparison = report.baseline ? compareToBaseline(report.metrics, report.baseline) : null;
  if (report.thresholds.failures.length > 0 || fixtureFailures.length > 0) {
    lines.push("## Threshold failures");
    lines.push("");
    for (const failure of report.thresholds.failures) {
      lines.push(
        `- ${failure.metric}: actual=${fmtNumber(failure.actual)} threshold=${failure.threshold} (${failure.direction}) fixtures=${failure.fixtures?.join(",") || "none"}`,
      );
    }
    for (const failure of fixtureFailures) {
      lines.push(`- fixture ${failure.fixture}: ${failure.message}`);
    }
    lines.push("");
  }

  lines.push("## Metrics");
  lines.push("");
  lines.push("| Metric | Actual | Threshold | Direction | Denominator | Status | Baseline |");
  lines.push("| --- | --- | --- | --- | ---: | --- | --- |");
  for (const key of METRIC_KEYS) {
    const actual = report.metrics[key];
    const threshold = MOTION_BENCH_THRESHOLDS[key];
    const direction = BENCH_METRIC_DIRECTIONS[key];
    const ok =
      typeof actual === "number" &&
      Number.isFinite(actual) &&
      (direction === "max" ? actual <= threshold : actual >= threshold);
    const base = report.baseline?.[key];
    const denominator = report.denominators?.[key];
    lines.push(
      `| ${key} | ${fmtNumber(actual)} | ${threshold} | ${direction} | ${fmtNumber(denominator)} | ${ok ? "PASS" : "FAIL"} | ${fmtNumber(base)} |`,
    );
  }
  lines.push("");
  if (report.sampleCounts?.inPageLongTaskMsP95 !== undefined) {
    lines.push(
      `- inPageLongTaskMsP95 raw long-task samples: ${report.sampleCounts.inPageLongTaskMsP95} (true p95 of raw in-page long-task entries across all fixtures; 0 with every fixture clean and no entries)`,
    );
    lines.push("");
  }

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
  if (report.fixtures.some((fixture) => fixture.denominators && Object.keys(fixture.denominators).length > 0)) {
    lines.push("");
    lines.push("## Denominators");
    lines.push("");
    lines.push("| Fixture | Denominators |");
    lines.push("| --- | --- |");
    for (const fixture of report.fixtures) {
      const entries = Object.entries(fixture.denominators ?? {})
        .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
        .map(([key, value]) => `${key}=${value}`);
      lines.push(`| ${fixture.fixture} | ${entries.join("; ") || "none"} |`);
    }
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
  if (report.toolObservations && report.toolObservations.length > 0) {
    lines.push("");
    lines.push(
      "## Tool-path observations (runtime/bytes not thresholded or compared; contract failures fail gate)",
    );
    lines.push("");
    lines.push(
      "Tool runtime and response bytes are excluded from library p95/baseline comparisons; tool validity/contract failures are included in fixture/tool failures and fail the gate.",
    );
    lines.push("");
    lines.push("| Fixture | Tool | Workload | Runtime ms | Response bytes | Valid | Failures |");
    lines.push("| --- | --- | --- | ---: | ---: | --- | --- |");
    for (const observation of report.toolObservations) {
      lines.push(
        `| ${observation.fixture} | ${observation.tool} | ${observation.workload} | ${fmtNumber(observation.runtimeMs)} | ${fmtNumber(observation.responseBytes)} | ${observation.ok ? "yes" : "no"} | ${observation.failures.length} |`,
      );
    }
    for (const observation of report.toolObservations) {
      for (const failure of observation.failures) {
        lines.push(`- tool failure ${observation.fixture} (${observation.tool}): ${failure}`);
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
