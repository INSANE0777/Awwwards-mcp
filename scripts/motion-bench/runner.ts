// Motion benchmark runner (spec §15.1-15.3, plan Task 12).
// New path exercises the Task 1-10 capture pipeline; legacy path uses only
// the pre-existing PR #121 captureObservedMotion/captureHoverCensus paths.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MOTION_BENCH_VIEWPORT,
  MOTION_FIXTURE_CORPUS,
  type MotionFixtureSpec,
} from "./corpus.js";
import { structuralSelectorPath } from "./selectors.js";
import {
  MOTION_BENCH_THRESHOLDS,
  aggregateFixtureResults,
  evaluateBenchThresholds,
  p95,
  type BenchMetricKey,
  type BenchMetrics,
  type ThresholdFailure,
} from "./metrics.js";
import { captureScrollEvidence } from "../../src/motion-scroll.js";
import { installMotionRecorder } from "../../src/motion-recorder.js";
import { buildMotionEvidenceGraph } from "../../src/motion-graph.js";
import { captureMacroMotion } from "../../src/motion-macro.js";
import { captureMicroInteractions } from "../../src/micro-interactions.js";
import { captureObservedMotion, type ObservedMotionTrack } from "../../src/observed-motion.js";
import { captureHoverCensus } from "../../src/hover-census.js";
import { sampleEasing, fitEasing } from "../../src/motion-curves.js";
import { compareFilmstripFrames } from "../../src/motion-fidelity.js";
import { redactUrl, startPublicNetworkGuard } from "../../src/public-net.js";
import type {
  MotionEvidenceGraph,
  MotionPropertyChannel,
  MotionTrackEvidence,
  MotionTriggerEvidence,
} from "../../src/motion-evidence.js";

export interface BenchFixtureResult {
  fixture: string;
  mode: "new" | "legacy";
  runtimeMs: number;
  payloadBytes: number;
  longTaskMs: number;
  metrics: Partial<BenchMetrics>;
  failures: string[];
  gaps: string[];
  truncated: boolean;
}

export interface MotionBenchReport {
  schemaVersion: 1;
  mode: "new" | "legacy";
  generatedAt: string;
  ref: string;
  fixtures: BenchFixtureResult[];
  metrics: BenchMetrics;
  thresholds: { passed: boolean; failures: ThresholdFailure[] };
  baseline?: Partial<BenchMetrics>;
  live?: unknown[];
}

const ROOT = process.cwd();
const FIXTURE_DIR = join(ROOT, "scripts/motion-bench/fixtures");
const BASELINE_PATH = join(ROOT, "scripts/motion-bench/baseline.json");
const GSAP_PATH = join(ROOT, "node_modules/gsap/dist/gsap.min.js");
const SCROLL_TRIGGER_PATH = join(ROOT, "node_modules/gsap/dist/ScrollTrigger.min.js");
const PATH_FN_SOURCE = structuralSelectorPath.toString();

const LONG_TASK_SNIPPET = `(() => {
  try {
    if (typeof PerformanceObserver !== "function") return;
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const duration = Number(entry.duration) || 0;
        if (duration > 0 && typeof window.__benchReportLongTask === "function") {
          try { Promise.resolve(window.__benchReportLongTask(duration)).catch(() => {}); } catch {}
        }
      }
    });
    obs.observe({ entryTypes: ["longtask"] });
  } catch {}
})();`;

type MetricBag = {
  metrics: Partial<BenchMetrics>;
  weights: Partial<Record<BenchMetricKey, number>>;
  samples: Partial<Record<BenchMetricKey, number[]>>;
};

const errorText = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw.replace(/\s+/g, " ").trim().slice(0, 300);
};

const round6 = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
};

const mean = (values: number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

const uniqueStrings = (values: Iterable<string>): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
};

function attachAggregation(
  result: BenchFixtureResult,
  weights: Partial<Record<BenchMetricKey, number>>,
  samples: Partial<Record<BenchMetricKey, number[]>>,
): void {
  Object.defineProperty(result, "__aggregation", {
    value: { weights, samples },
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

function hasGsap(fixture: MotionFixtureSpec): boolean {
  return fixture.mechanisms.includes("gsap");
}

function hasMacroExpected(fixture: MotionFixtureSpec): boolean {
  return (
    fixture.mechanisms.includes("macro") ||
    fixture.mechanisms.includes("canvas") ||
    fixture.mechanisms.includes("view-transition") ||
    fixture.expected.filmstrip !== undefined ||
    (fixture.expected.textAnimations?.length ?? 0) > 0 ||
    (fixture.expected.visualTracks?.length ?? 0) > 0
  );
}

function needsScrollCapture(fixture: MotionFixtureSpec): boolean {
  const scrollMechanisms = [
    "css-scroll",
    "gsap",
    "js-raf",
    "intersection-observer",
    "inner-scroller",
    "smooth-scroll",
  ];
  if (!fixture.mechanisms.some((m) => scrollMechanisms.includes(m))) return false;
  return (fixture.expected.triggers ?? []).some(
    (trigger) =>
      trigger.kind === "scrub" ||
      (trigger.startPx ?? 0) > 0 ||
      (trigger.endPx ?? 0) > 0,
  );
}

function needsMacroCapture(fixture: MotionFixtureSpec): boolean {
  return hasMacroExpected(fixture);
}

function expectedQueryList(fixture: MotionFixtureSpec): string[] {
  const out: string[] = [];
  for (const trigger of fixture.expected.triggers ?? []) {
    out.push(trigger.query);
    if (trigger.scrollRootQuery) out.push(trigger.scrollRootQuery);
  }
  for (const track of fixture.expected.tracks ?? []) out.push(track.query);
  for (const interaction of fixture.expected.interactions ?? []) {
    out.push(interaction.query);
    if (interaction.triggerQuery) out.push(interaction.triggerQuery);
  }
  for (const text of fixture.expected.textAnimations ?? []) out.push(text.query);
  for (const visual of fixture.expected.visualTracks ?? []) out.push(visual.query);
  return uniqueStrings(out);
}

function instrumentedChromium(chromium: any, longTasks: number[]): any {
  return {
    async launch(launchOptions?: any) {
      const browser = await chromium.launch(launchOptions);
      return {
        async newPage(pageOptions?: any) {
          const context = await browser.newContext(pageOptions);
          try {
            await context.exposeFunction("__benchReportLongTask", (ms: number) => {
              if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) longTasks.push(ms);
            });
          } catch {}
          try {
            await context.addInitScript(LONG_TASK_SNIPPET);
          } catch {}
          return context.newPage();
        },
        async close() {
          try {
            await browser.close();
          } catch {}
        },
      };
    },
  };
}

async function resolveQueriesInPage(
  page: any,
  queries: string[],
): Promise<Record<string, string>> {
  const unique = uniqueStrings(queries);
  if (unique.length === 0) return {};
  try {
    return await page.evaluate(
      ({ queries: list, pathFn }: { queries: string[]; pathFn: string }) => {
        const g = globalThis as any;
        if (typeof g.__name !== "function") g.__name = (fn: any) => fn;
        let resolve: ((el: any) => string) | null = null;
        try {
          resolve = new Function("el", `return (${pathFn})(el)`) as (el: any) => string;
        } catch {
          resolve = null;
        }
        const out: Record<string, string> = {};
        for (const q of list) {
          let el: any = null;
          try {
            el = document.querySelector(q);
          } catch {
            el = null;
          }
          if (!el) {
            out[q] = q;
            continue;
          }
          let selected = q;
          try {
            const structural = resolve ? resolve(el) : "";
            if (structural) selected = structural;
          } catch {}
          out[q] = selected || q;
        }
        return out;
      },
      { queries: unique, pathFn: PATH_FN_SOURCE },
    );
  } catch {
    const fallback: Record<string, string> = {};
    for (const query of unique) fallback[query] = query;
    return fallback;
  }
}

function parseNumericValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (Number.isFinite(n)) return n;
  const m = /-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(trimmed);
  if (!m) return null;
  const parsed = Number(m[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

type Point = { offset: number; value: number };

function normalizePoints(points: Point[]): Point[] {
  const sorted = points
    .filter((p) => Number.isFinite(p.offset) && Number.isFinite(p.value))
    .map((p) => ({ offset: Math.min(1, Math.max(0, p.offset)), value: p.value }))
    .sort((a, b) => a.offset - b.offset);
  if (sorted.length === 0) return [];
  const deduped: Point[] = [];
  for (const point of sorted) {
    const last = deduped[deduped.length - 1];
    if (last && last.offset === point.offset) last.value = point.value;
    else deduped.push({ ...point });
  }
  return deduped;
}

function interpolatePoints(points: Point[], offset: number): number {
  if (points.length === 0) return 0;
  if (offset <= points[0]!.offset) return points[0]!.value;
  const last = points[points.length - 1]!;
  if (offset >= last.offset) return last.value;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (offset <= b.offset) {
      const span = b.offset - a.offset;
      if (span <= 0) return b.value;
      return a.value + (b.value - a.value) * ((offset - a.offset) / span);
    }
  }
  return last.value;
}

function sampleExpectedChannel(
  samples: { offset: number; value: number }[],
  count = 33,
): number[] | null {
  const points = normalizePoints(
    (samples ?? []).map((sample) => ({ offset: sample.offset, value: sample.value })),
  );
  if (points.length < 2) return null;
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(interpolatePoints(points, i / (count - 1)));
  return out;
}

function evaluateCapturedChannel(
  channel: MotionPropertyChannel,
  trigger: MotionTriggerEvidence | undefined,
  count = 33,
): number[] | null {
  const points = normalizePoints(
    (channel.keyframes ?? []).map((kf) => ({
      offset: Number(kf.offset),
      value: parseNumericValue(kf.value) ?? Number.NaN,
    })),
  );
  if (points.length === 0) return null;
  if (points.length === 1) return new Array<number>(count).fill(points[0]!.value);
  let easing: number[] | null = null;
  if (channel.provenance !== "observed-time-series") {
    const spec = trigger?.timing?.easing?.normalized;
    if (spec) easing = sampleEasing(spec, count);
  }
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    const offset = easing && easing.length === count ? easing[i]! : t;
    out.push(interpolatePoints(points, offset));
  }
  return out;
}

function deriveEasingFromTriggerTrack(
  graph: MotionEvidenceGraph,
  trigger: MotionTriggerEvidence,
): { normalized: string | null; curve: number[] } | null {
  const track = graph.tracks.find((candidate) => candidate.selector === trigger.selector);
  if (!track) return null;
  for (const channel of track.channels) {
    const points = normalizePoints(
      (channel.keyframes ?? []).map((kf) => ({
        offset: Number(kf.offset),
        value: parseNumericValue(kf.value) ?? Number.NaN,
      })),
    );
    if (points.length < 2) continue;
    const values: number[] = [];
    for (let i = 0; i < 33; i++) values.push(interpolatePoints(points, i / 32));
    const start = values[0]!;
    const end = values[values.length - 1]!;
    const span = end - start;
    if (Math.abs(span) < 1e-9) continue;
    const progress = values.map((value) => (value - start) / span);
    const samples = progress.map((value, i) => ({ offset: i / 32, value }));
    const fitted = fitEasing(samples);
    const curve = fitted.normalized ? sampleEasing(fitted.normalized, 33) : null;
    return { normalized: fitted.normalized, curve: curve ?? progress };
  }
  return null;
}

function rmsArrays(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  if (length === 0) return 1;
  let sum = 0;
  for (let i = 0; i < length; i++) {
    const diff = a[i]! - b[i]!;
    sum += diff * diff;
  }
  return Math.sqrt(sum / length);
}

function pearsonVelocity(expected: number[], captured: number[]): number {
  const n = Math.min(expected.length, captured.length);
  if (n < 3) return 0;
  const ev: number[] = [];
  const cv: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    ev.push(expected[i + 1]! - expected[i]!);
    cv.push(captured[i + 1]! - captured[i]!);
  }
  const meanE = mean(ev);
  const meanC = mean(cv);
  let cov = 0;
  let varE = 0;
  let varC = 0;
  for (let i = 0; i < ev.length; i++) {
    const de = ev[i]! - meanE;
    const dc = cv[i]! - meanC;
    cov += de * dc;
    varE += de * de;
    varC += dc * dc;
  }
  const stdE = Math.sqrt(varE / Math.max(1, ev.length));
  const stdC = Math.sqrt(varC / Math.max(1, cv.length));
  // Linear trajectories have a constant velocity; Pearson is undefined there.
  // Treat near-constant velocity on both sides as agreement by mean speed.
  const tolerance = (meanValue: number): number =>
    Math.max(2e-4, 0.05 * Math.abs(meanValue));
  const constE = stdE <= tolerance(meanE);
  const constC = stdC <= tolerance(meanC);
  if (constE) {
    const scale = Math.max(Math.abs(meanE), 1e-9);
    return Math.max(0, 1 - Math.min(1, Math.abs(meanC - meanE) / scale));
  }
  if (constC) return 0;
  const corr = cov / Math.sqrt(varE * varC);
  if (!Number.isFinite(corr)) return 0;
  return Math.max(-1, Math.min(1, corr));
}

type VisualRect = { x: number; y: number; width: number; height: number };

interface NewExtras {
  filmstripCompare: { frameSimilarity: number | null; componentDeltaPx: number | null } | null;
  visualRects: Record<string, VisualRect>;
}

function computeNewMetrics(
  fixture: MotionFixtureSpec,
  graph: MotionEvidenceGraph,
  selectorMap: Record<string, string>,
  extras: NewExtras,
  failures: string[],
  gaps: string[],
): MetricBag {
  const metrics: Partial<BenchMetrics> = {};
  const weights: Partial<Record<BenchMetricKey, number>> = {};
  const samples: Partial<Record<BenchMetricKey, number[]>> = {};
  const resolve = (query: string): string => selectorMap[query] ?? query;
  const triggerBySelector = new Map<string, MotionTriggerEvidence>();
  for (const trigger of graph.triggers) triggerBySelector.set(trigger.selector, trigger);
  const trackBySelector = new Map<string, MotionTrackEvidence>();
  for (const track of graph.tracks) trackBySelector.set(track.selector, track);

  const expectedTriggers = fixture.expected.triggers ?? [];
  const startErrors: number[] = [];
  const endErrors: number[] = [];
  const durationErrors: number[] = [];
  const easingErrors: number[] = [];
  let kindTotal = 0;
  let kindCorrect = 0;
  let pinExpectedPositive = 0;
  let pinCapturedPositive = 0;
  let pinTruePositive = 0;
  let snapExpected = 0;
  let snapMatched = 0;

  for (const exp of expectedTriggers) {
    const selector = resolve(exp.query);
    const trigger = triggerBySelector.get(selector);
    if (!trigger) failures.push(`missing trigger ${exp.query} (${selector})`);
    kindTotal++;
    let capturedKind: "scrub" | "enter" | null = null;
    if (trigger) {
      if (trigger.range) {
        capturedKind = trigger.range.scrub || trigger.kind === "scroll-scrub" ? "scrub" : "enter";
      } else {
        capturedKind = trigger.kind === "scroll-scrub" ? "scrub" : "enter";
      }
    }
    if (capturedKind === exp.kind) kindCorrect++;
    else failures.push(`trigger ${exp.query} kind expected ${exp.kind} got ${capturedKind ?? "missing"}`);

    if (
      trigger?.range &&
      typeof trigger.range.startPx === "number" &&
      Number.isFinite(trigger.range.startPx) &&
      typeof trigger.range.endPx === "number" &&
      Number.isFinite(trigger.range.endPx)
    ) {
      if (typeof exp.startPx === "number") startErrors.push(Math.abs(trigger.range.startPx - exp.startPx));
      if (typeof exp.endPx === "number") endErrors.push(Math.abs(trigger.range.endPx - exp.endPx));
    }

    const expectedPin = exp.pin === true;
    const capturedPin = trigger?.range?.pin === true;
    if (expectedPin) pinExpectedPositive++;
    if (capturedPin) pinCapturedPositive++;
    if (expectedPin && capturedPin) pinTruePositive++;
    if (expectedPin && !capturedPin) failures.push(`trigger ${exp.query} pin expected true got false`);
    if (!expectedPin && capturedPin) failures.push(`trigger ${exp.query} pin expected false got true`);

    if (exp.snap === true) {
      snapExpected++;
      const expectedPoints = exp.snapPoints ?? [];
      const capturedPoints = trigger?.range?.snap?.points;
      const ok =
        Array.isArray(capturedPoints) &&
        expectedPoints.length > 0 &&
        expectedPoints.every((point) =>
          capturedPoints.some((captured) => Math.abs(captured - point) <= 0.05 + 1e-9),
        );
      if (ok) snapMatched++;
      else failures.push(`trigger ${exp.query} snap points missing or mismatch`);
    }

    if (typeof exp.durationMs === "number") {
      const capturedDuration = trigger?.timing?.durationMs;
      if (typeof capturedDuration === "number" && Number.isFinite(capturedDuration)) {
        durationErrors.push(Math.abs(capturedDuration - exp.durationMs));
      } else {
        durationErrors.push(Math.max(1000, exp.durationMs));
        failures.push(`trigger ${exp.query} duration missing`);
      }
    }

    if (typeof exp.easing === "string" && exp.easing.length > 0) {
      const expectedCurve = sampleEasing(exp.easing);
      let capturedCurve: number[] | null = null;
      const spec = trigger?.timing?.easing?.normalized ?? null;
      if (spec) capturedCurve = sampleEasing(spec);
      if (!capturedCurve && trigger) {
        const promoted = deriveEasingFromTriggerTrack(graph, trigger);
        if (promoted) capturedCurve = promoted.curve;
      }
      if (expectedCurve && capturedCurve && expectedCurve.length === capturedCurve.length) {
        easingErrors.push(rmsArrays(expectedCurve, capturedCurve));
      } else {
        easingErrors.push(1);
        failures.push(`trigger ${exp.query} easing unavailable`);
      }
    }
  }

  if (startErrors.length > 0) {
    metrics.triggerStartMeanErrorPx = round6(mean(startErrors));
    weights.triggerStartMeanErrorPx = startErrors.length;
  }
  if (endErrors.length > 0) {
    metrics.triggerEndMeanErrorPx = round6(mean(endErrors));
    weights.triggerEndMeanErrorPx = endErrors.length;
  }
  if (startErrors.length > 0 || endErrors.length > 0) {
    const all = [...startErrors, ...endErrors];
    const value = p95(all);
    if (value !== null) {
      metrics.triggerP95ErrorPx = round6(value);
      weights.triggerP95ErrorPx = all.length;
      samples.triggerP95ErrorPx = all;
    }
  }
  if (kindTotal > 0) {
    metrics.scrubEnterAccuracy = round6(kindCorrect / kindTotal);
    weights.scrubEnterAccuracy = kindTotal;
  }
  if (pinExpectedPositive > 0 || pinCapturedPositive > 0) {
    if (pinExpectedPositive > 0) {
      metrics.pinRecall = round6(pinTruePositive / pinExpectedPositive);
      weights.pinRecall = pinExpectedPositive;
    }
    if (pinCapturedPositive > 0) {
      metrics.pinPrecision = round6(pinTruePositive / pinCapturedPositive);
      weights.pinPrecision = pinCapturedPositive;
    } else if (pinExpectedPositive > 0) {
      metrics.pinPrecision = 0;
      weights.pinPrecision = pinExpectedPositive;
    }
  }
  if (snapExpected > 0) {
    metrics.snapRecall = round6(snapMatched / snapExpected);
    weights.snapRecall = snapExpected;
  }
  if (durationErrors.length > 0) {
    metrics.durationMeanErrorMs = round6(mean(durationErrors));
    weights.durationMeanErrorMs = durationErrors.length;
    const value = p95(durationErrors);
    if (value !== null) {
      metrics.durationP95ErrorMs = round6(value);
      weights.durationP95ErrorMs = durationErrors.length;
      samples.durationP95ErrorMs = durationErrors;
    }
  }
  if (easingErrors.length > 0) {
    metrics.easingCurveRms = round6(mean(easingErrors));
    weights.easingCurveRms = easingErrors.length;
  }

  const rmsValues: number[] = [];
  const velocityValues: number[] = [];
  for (const source of [...expectedTriggers, ...(fixture.expected.tracks ?? [])]) {
    const channels = source.channels ?? [];
    if (channels.length === 0) continue;
    const selector = resolve(source.query);
    const track = trackBySelector.get(selector);
    const trigger = triggerBySelector.get(selector);
    for (const expectedChannel of channels) {
      const capturedChannel = track?.channels.find(
        (channel) => channel.property === expectedChannel.property,
      );
      const expectedValues = sampleExpectedChannel(expectedChannel.samples, 33);
      const capturedValues = capturedChannel
        ? evaluateCapturedChannel(capturedChannel, trigger, 33)
        : null;
      if (!expectedValues || !capturedValues) {
        rmsValues.push(1);
        velocityValues.push(0);
        failures.push(`missing channel ${source.query} ${expectedChannel.property}`);
        continue;
      }
      const span =
        Math.max(...expectedValues) - Math.min(...expectedValues);
      const scale = span > 1e-9 ? span : 1;
      let sum = 0;
      for (let i = 0; i < expectedValues.length; i++) {
        const diff = (capturedValues[i]! - expectedValues[i]!) / scale;
        sum += diff * diff;
      }
      const rms = Math.sqrt(sum / expectedValues.length);
      rmsValues.push(rms);
      velocityValues.push(pearsonVelocity(expectedValues, capturedValues));
      if (rms > MOTION_BENCH_THRESHOLDS.trajectoryRmsP95) {
        failures.push(
          `channel ${source.query} ${expectedChannel.property} rms ${round6(rms)} > ${MOTION_BENCH_THRESHOLDS.trajectoryRmsP95}`,
        );
      }
    }
  }
  if (rmsValues.length > 0) {
    metrics.trajectoryRmsMean = round6(mean(rmsValues));
    weights.trajectoryRmsMean = rmsValues.length;
    const value = p95(rmsValues);
    if (value !== null) {
      metrics.trajectoryRmsP95 = round6(value);
      weights.trajectoryRmsP95 = rmsValues.length;
      samples.trajectoryRmsP95 = rmsValues.slice();
    }
    metrics.velocityCorrelationMean = round6(mean(velocityValues));
    weights.velocityCorrelationMean = velocityValues.length;
  }

  const declaredTrackSelectors = new Set<string>();
  for (const trigger of expectedTriggers) declaredTrackSelectors.add(resolve(trigger.query));
  for (const track of fixture.expected.tracks ?? []) declaredTrackSelectors.add(resolve(track.query));
  const capturedTrackSelectors = new Set<string>();
  for (const track of graph.tracks) capturedTrackSelectors.add(track.selector);
  let matchedTracks = 0;
  for (const selector of declaredTrackSelectors) {
    if (capturedTrackSelectors.has(selector)) matchedTracks++;
    else failures.push(`missing track ${selector}`);
  }
  const extraTracks = Math.max(0, capturedTrackSelectors.size - matchedTracks);
  metrics.extraTracksPerFixture = extraTracks;
  weights.extraTracksPerFixture = 1;
  if (extraTracks > MOTION_BENCH_THRESHOLDS.extraTracksPerFixture) {
    failures.push(
      `extra tracks ${extraTracks} > ${MOTION_BENCH_THRESHOLDS.extraTracksPerFixture}`,
    );
  }
  if (declaredTrackSelectors.size > 0) {
    metrics.trackRecall = round6(matchedTracks / declaredTrackSelectors.size);
    weights.trackRecall = declaredTrackSelectors.size;
    metrics.trackPrecision = round6(
      capturedTrackSelectors.size > 0 ? matchedTracks / capturedTrackSelectors.size : 0,
    );
    weights.trackPrecision = capturedTrackSelectors.size > 0 ? capturedTrackSelectors.size : 1;
  }

  const expectedInteractions = fixture.expected.interactions ?? [];
  if (expectedInteractions.length > 0) {
    const capturedInteractions = graph.interactions.filter(
      (interaction) => Array.isArray(interaction.channels) && interaction.channels.length > 0,
    );
    const canonicalSelector = (value: string): string => {
      const raw = String(value ?? "");
      const clean = raw.replace(/::(?:before|after)$/i, "");
      return selectorMap[clean] ?? selectorMap[raw] ?? clean;
    };
    const normalizeAction = (action: string): string => (action === "press" ? "active" : action);
    let propertyTotal = 0;
    let propertyMatched = 0;
    let reverseTotal = 0;
    let reverseMatched = 0;
    for (const exp of expectedInteractions) {
      const target = resolve(exp.query);
      const trigger = resolve(exp.triggerQuery ?? exp.query);
      const matched = capturedInteractions.find(
        (interaction) =>
          normalizeAction(interaction.action) === exp.action &&
          canonicalSelector(interaction.targetSelector) === target &&
          canonicalSelector(interaction.triggerSelector) === trigger &&
          (interaction.pseudo ?? undefined) === (exp.pseudo ?? undefined),
      );
      if (!matched) failures.push(`missing interaction ${exp.action} ${exp.query}${exp.pseudo ?? ""}`);
      const capturedProps = matched
        ? uniqueStrings(matched.channels.map((channel) => channel.property))
        : [];
      let hits = 0;
      for (const prop of exp.props) if (capturedProps.includes(prop)) hits++;
      propertyTotal += exp.props.length;
      propertyMatched += hits;
      if (matched && hits < exp.props.length) {
        failures.push(
          `interaction ${exp.action} ${exp.query}${exp.pseudo ?? ""} missing props ${exp.props
            .filter((prop) => !capturedProps.includes(prop))
            .join(",")}`,
        );
      }
      if (exp.reverse === true) {
        reverseTotal++;
        if (matched?.reverse === true) reverseMatched++;
        else failures.push(`interaction ${exp.action} ${exp.query}${exp.pseudo ?? ""} reverse not captured`);
      }
    }
    if (propertyTotal > 0) {
      metrics.microPropertyRecall = round6(propertyMatched / propertyTotal);
      weights.microPropertyRecall = propertyTotal;
    }
    if (reverseTotal > 0) {
      metrics.microReverseRecall = round6(reverseMatched / reverseTotal);
      weights.microReverseRecall = reverseTotal;
    }
  }

  if (fixture.expected.filmstrip && extras.filmstripCompare?.frameSimilarity != null) {
    metrics.filmstripFrameSimilarity = round6(extras.filmstripCompare.frameSimilarity);
    weights.filmstripFrameSimilarity = 1;
  }

  if ((fixture.expected.visualTracks?.length ?? 0) > 0) {
    const deltas: number[] = [];
    for (const exp of fixture.expected.visualTracks ?? []) {
      const selector = resolve(exp.query);
      const visual = graph.visualTracks.find((track) => track.selector === selector);
      const rect = extras.visualRects[selector];
      if (!visual) {
        failures.push(`missing visual track ${exp.query}`);
        continue;
      }
      if (visual.renderer !== exp.renderer) {
        failures.push(`visual renderer ${exp.query} expected ${exp.renderer} got ${visual.renderer}`);
      }
      if (!rect) {
        failures.push(`missing DOM rect for visual track ${exp.query}`);
        continue;
      }
      deltas.push(
        Math.max(
          Math.abs(visual.roi.x - rect.x),
          Math.abs(visual.roi.y - rect.y),
          Math.abs(visual.roi.width - rect.width),
          Math.abs(visual.roi.height - rect.height),
        ),
      );
    }
    if (deltas.length > 0) {
      metrics.visualComponentDeltaPx = round6(mean(deltas));
      weights.visualComponentDeltaPx = deltas.length;
    }
  }

  for (const exp of fixture.expected.textAnimations ?? []) {
    const selector = resolve(exp.query);
    const found = graph.textAnimations.find((text) => text.selector === selector);
    if (!found) failures.push(`missing text animation ${exp.query}`);
    else if (found.kind !== exp.kind) {
      failures.push(`text animation ${exp.query} kind expected ${exp.kind} got ${found.kind}`);
    }
  }
  for (const exp of fixture.expected.visualTracks ?? []) {
    const selector = resolve(exp.query);
    if (!graph.visualTracks.some((track) => track.selector === selector)) {
      failures.push(`missing visual track ${exp.query}`);
    }
  }
  for (const gap of graph.gaps ?? []) gaps.push(`graph gap: ${gap}`);

  return { metrics, weights, samples };
}

function computeLegacyScrollMetrics(
  fixture: MotionFixtureSpec,
  tracks: ObservedMotionTrack[],
  selectorMap: Record<string, string>,
  failures: string[],
  gaps: string[],
  weights: Partial<Record<BenchMetricKey, number>>,
  samples: Partial<Record<BenchMetricKey, number[]>>,
): Partial<BenchMetrics> {
  const metrics: Partial<BenchMetrics> = {};
  const resolve = (query: string): string => selectorMap[query] ?? query;
  const trackBySelector = new Map<string, ObservedMotionTrack>();
  for (const track of tracks) trackBySelector.set(track.selector, track);

  const expectedTriggers = fixture.expected.triggers ?? [];
  const startErrors: number[] = [];
  const endErrors: number[] = [];
  let kindTotal = 0;
  let kindCorrect = 0;
  let pinExpectedPositive = 0;
  let pinCapturedPositive = 0;
  let pinTruePositive = 0;
  let snapExpected = 0;

  for (const exp of expectedTriggers) {
    const selector = resolve(exp.query);
    const track = trackBySelector.get(selector);
    if (!track) failures.push(`legacy missing trigger ${exp.query}`);
    kindTotal++;
    const capturedKind = track ? (track.scrub ? "scrub" : "enter") : null;
    if (capturedKind === exp.kind) kindCorrect++;
    else failures.push(`legacy trigger ${exp.query} kind expected ${exp.kind} got ${capturedKind ?? "missing"}`);
    if (track) {
      if (typeof exp.startPx === "number") startErrors.push(Math.abs(track.startPx - exp.startPx));
      if (typeof exp.endPx === "number") endErrors.push(Math.abs(track.endPx - exp.endPx));
    }
    const expectedPin = exp.pin === true;
    const capturedPin = track?.pin === true;
    if (expectedPin) pinExpectedPositive++;
    if (capturedPin) pinCapturedPositive++;
    if (expectedPin && capturedPin) pinTruePositive++;
    if (exp.snap === true) {
      snapExpected++;
      failures.push(`legacy trigger ${exp.query} snap unavailable`);
    }
  }

  if (startErrors.length > 0) {
    metrics.triggerStartMeanErrorPx = round6(mean(startErrors));
    weights.triggerStartMeanErrorPx = startErrors.length;
  }
  if (endErrors.length > 0) {
    metrics.triggerEndMeanErrorPx = round6(mean(endErrors));
    weights.triggerEndMeanErrorPx = endErrors.length;
  }
  if (startErrors.length > 0 || endErrors.length > 0) {
    const all = [...startErrors, ...endErrors];
    const value = p95(all);
    if (value !== null) {
      metrics.triggerP95ErrorPx = round6(value);
      weights.triggerP95ErrorPx = all.length;
      samples.triggerP95ErrorPx = all;
    }
  }
  if (kindTotal > 0) {
    metrics.scrubEnterAccuracy = round6(kindCorrect / kindTotal);
    weights.scrubEnterAccuracy = kindTotal;
  }
  if (pinExpectedPositive > 0 || pinCapturedPositive > 0) {
    if (pinExpectedPositive > 0) {
      metrics.pinRecall = round6(pinTruePositive / pinExpectedPositive);
      weights.pinRecall = pinExpectedPositive;
    }
    if (pinCapturedPositive > 0) {
      metrics.pinPrecision = round6(pinTruePositive / pinCapturedPositive);
      weights.pinPrecision = pinCapturedPositive;
    } else if (pinExpectedPositive > 0) {
      metrics.pinPrecision = 0;
      weights.pinPrecision = pinExpectedPositive;
    }
  }
  if (snapExpected > 0) {
    metrics.snapRecall = 0;
    weights.snapRecall = snapExpected;
  }

  const macroFixture = hasMacroExpected(fixture);
  const declaredTrackSelectors = new Set<string>();
  for (const trigger of expectedTriggers) declaredTrackSelectors.add(resolve(trigger.query));
  for (const track of fixture.expected.tracks ?? []) declaredTrackSelectors.add(resolve(track.query));
  const capturedTrackSelectors = new Set<string>();
  for (const track of tracks) capturedTrackSelectors.add(track.selector);
  let matchedTracks = 0;
  if (!macroFixture) {
    for (const selector of declaredTrackSelectors) {
      if (capturedTrackSelectors.has(selector)) matchedTracks++;
      else failures.push(`legacy missing track ${selector}`);
    }
  } else if (declaredTrackSelectors.size > 0) {
    failures.push("legacy macro tracks unavailable and counted as missing");
  }
  const extraTracks = Math.max(0, capturedTrackSelectors.size - matchedTracks);
  metrics.extraTracksPerFixture = extraTracks;
  weights.extraTracksPerFixture = 1;
  if (declaredTrackSelectors.size > 0) {
    metrics.trackRecall = round6(matchedTracks / declaredTrackSelectors.size);
    weights.trackRecall = declaredTrackSelectors.size;
    metrics.trackPrecision = round6(
      capturedTrackSelectors.size > 0 ? matchedTracks / capturedTrackSelectors.size : 0,
    );
    weights.trackPrecision = capturedTrackSelectors.size > 0 ? capturedTrackSelectors.size : 1;
  }

  gaps.push("legacy path: timing, easing, dense trajectory channels and snap metadata unavailable");
  if (macroFixture) gaps.push("legacy path: macro/text/visual capture unavailable");
  return metrics;
}

async function runNewFixture(fixture: MotionFixtureSpec): Promise<BenchFixtureResult> {
  const t0 = performance.now();
  const { chromium } = await import("playwright" as string);
  const url = pathToFileURL(join(FIXTURE_DIR, fixture.file)).href;
  const failures: string[] = [];
  const gaps: string[] = [];
  const longTasks: number[] = [];
  let truncated = false;
  let graph: MotionEvidenceGraph | null = null;
  let selectorMap: Record<string, string> = {};
  let visualRects: Record<string, VisualRect> = {};
  let filmstripCompare: { frameSimilarity: number | null; componentDeltaPx: number | null } | null = null;
  let macroScenesCount = 0;
  const addGap = (message: unknown): void => {
    const clean = String(message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (clean && !gaps.includes(clean) && gaps.length < 40) gaps.push(clean);
  };
  const needsScroll = needsScrollCapture(fixture);
  const needsMacro = needsMacroCapture(fixture);
  const needsMicro = fixture.mechanisms.includes("micro");

  if (needsScroll) {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: MOTION_BENCH_VIEWPORT.width, height: MOTION_BENCH_VIEWPORT.height },
      });
      try {
        await context.exposeFunction("__benchReportLongTask", (ms: number) => {
          if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) longTasks.push(ms);
        });
      } catch {}
      try {
        await context.addInitScript(LONG_TASK_SNIPPET);
      } catch {}
      const page = await context.newPage();
      if (hasGsap(fixture)) {
        await page.addInitScript({ path: GSAP_PATH });
        await page.addInitScript({ path: SCROLL_TRIGGER_PATH });
      }
      const session = await installMotionRecorder(page, { cdp: true });
      try {
        await page.goto(url, { waitUntil: "load", timeout: 30000 });
        await page.waitForTimeout(120);
        selectorMap = {
          ...selectorMap,
          ...(await resolveQueriesInPage(page, expectedQueryList(fixture))),
        };
        const scroll = await captureScrollEvidence(page, { recorder: session, denseMs: 180 });
        const runtime = await session.read();
        const cdpEvents = session.cdp?.events ?? [];
        const built = buildMotionEvidenceGraph({ scroll, runtime, cdp: cdpEvents });
        graph = built.graph;
        truncated = truncated || scroll.truncated || runtime.truncated || built.graph.truncated;
        for (const limitation of scroll.limitations ?? []) addGap(limitation);
        for (const limitation of runtime.limitations ?? []) addGap(limitation);
        for (const warning of built.warnings ?? []) addGap(warning);
      } finally {
        try {
          await session.dispose();
        } catch {}
        try {
          await context.close();
        } catch {}
      }
    } catch (err) {
      addGap(`scroll capture failed: ${errorText(err)}`);
      truncated = true;
    } finally {
      try {
        await browser.close();
      } catch {}
    }
  }

  if (needsMacro) {
    const duration = fixture.expected.filmstrip?.maxDurationMs ?? 1500;
    try {
      const loader = async () => ({ chromium: instrumentedChromium(chromium, longTasks) });
      const primary = await captureMacroMotion(url, { durationMs: duration, loader });
      graph = primary.graph;
      macroScenesCount = primary.macro.scenes.length;
      truncated = truncated || primary.macro.truncated || primary.graph.truncated;
      for (const limitation of primary.macro.limitations ?? []) addGap(limitation);
      for (const limitation of primary.graph.limitations ?? []) addGap(limitation);
      try {
        const reference = await captureMacroMotion(url, { durationMs: duration, loader });
        filmstripCompare = compareFilmstripFrames(
          reference.macro.frames,
          primary.macro.frames,
        );
        for (const limitation of reference.macro.limitations ?? []) addGap(limitation);
      } catch (err) {
        addGap(`filmstrip reference capture failed: ${errorText(err)}`);
      }
    } catch (err) {
      addGap(`macro capture failed: ${errorText(err)}`);
      truncated = true;
    }
  }

  let microResult: Awaited<ReturnType<typeof captureMicroInteractions>> | null = null;
  if (needsMicro) {
    try {
      const loader = async () => ({ chromium: instrumentedChromium(chromium, longTasks) });
      microResult = await captureMicroInteractions(url, { loader });
      truncated = truncated || microResult.truncated;
      for (const limitation of microResult.limitations ?? []) addGap(limitation);
      for (const gap of microResult.gaps ?? []) addGap(`micro gap: ${gap}`);
      if (!graph) {
        const built = buildMotionEvidenceGraph({ interactions: microResult.interactions });
        graph = built.graph;
        graph.gaps = Array.from(new Set([...graph.gaps, ...microResult.gaps]));
        graph.truncated = graph.truncated || microResult.truncated;
      } else {
        graph = {
          ...graph,
          interactions: [...graph.interactions, ...microResult.interactions],
          gaps: Array.from(new Set([...graph.gaps, ...microResult.gaps])),
          limitations: Array.from(
            new Set([...graph.limitations, ...microResult.limitations]),
          ).slice(0, 40),
          truncated: graph.truncated || microResult.truncated,
        };
      }
    } catch (err) {
      addGap(`micro capture failed: ${errorText(err)}`);
      truncated = true;
    }
  }

  if (!graph) graph = buildMotionEvidenceGraph({}).graph;
  truncated = truncated || graph.truncated;

  const microSelectors = microResult
    ? uniqueStrings(
        microResult.interactions.flatMap((interaction) => [
          interaction.targetSelector,
          interaction.triggerSelector,
        ]),
      )
    : [];
  const expectedQueries = expectedQueryList(fixture);
  const needsResolutionPage =
    !needsScroll ||
    microSelectors.some((selector) => !(selector in selectorMap)) ||
    (fixture.expected.visualTracks?.length ?? 0) > 0;
  if (needsResolutionPage) {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: MOTION_BENCH_VIEWPORT.width, height: MOTION_BENCH_VIEWPORT.height },
      });
      const page = await context.newPage();
      if (hasGsap(fixture)) {
        await page.addInitScript({ path: GSAP_PATH });
        await page.addInitScript({ path: SCROLL_TRIGGER_PATH });
      }
      await page.goto(url, { waitUntil: "load", timeout: 30000 });
      await page.waitForTimeout(100);
      const queries = uniqueStrings([...expectedQueries, ...microSelectors]);
      selectorMap = { ...selectorMap, ...(await resolveQueriesInPage(page, queries)) };
      if ((fixture.expected.visualTracks?.length ?? 0) > 0) {
        visualRects = await page.evaluate(
          ({ list, pathFn }: { list: string[]; pathFn: string }) => {
            const g = globalThis as any;
            if (typeof g.__name !== "function") g.__name = (fn: any) => fn;
            let resolve: ((el: any) => string) | null = null;
            try {
              resolve = new Function("el", `return (${pathFn})(el)`) as (el: any) => string;
            } catch {
              resolve = null;
            }
            const out: Record<string, { x: number; y: number; width: number; height: number }> = {};
            for (const query of list) {
              let el: any = null;
              try {
                el = document.querySelector(query);
              } catch {
                el = null;
              }
              if (!el) continue;
              let selector = query;
              try {
                const structural = resolve ? resolve(el) : "";
                if (structural) selector = structural;
              } catch {}
              const rect = el.getBoundingClientRect();
              out[selector] = {
                x: Number(rect.x) || 0,
                y: Number(rect.y) || 0,
                width: Number(rect.width) || 0,
                height: Number(rect.height) || 0,
              };
            }
            return out;
          },
          {
            list: (fixture.expected.visualTracks ?? []).map((visual) => visual.query),
            pathFn: PATH_FN_SOURCE,
          },
        );
      }
      await context.close();
    } catch (err) {
      addGap(`selector resolution failed: ${errorText(err)}`);
    } finally {
      try {
        await browser.close();
      } catch {}
    }
  }

  if (fixture.expected.filmstrip && needsMacro && macroScenesCount > 0) {
    if (macroScenesCount < fixture.expected.filmstrip.minScenes) {
      addGap(
        `filmstrip scenes ${macroScenesCount} < expected minScenes ${fixture.expected.filmstrip.minScenes}`,
      );
    }
  }

  const bag = computeNewMetrics(
    fixture,
    graph,
    selectorMap,
    { filmstripCompare, visualRects },
    failures,
    gaps,
  );
  const runtimeMs = Math.max(1, Math.round(performance.now() - t0));
  const longTaskMs = longTasks.length > 0 ? round6(Math.max(...longTasks)) : 0;
  const payloadBytes = Buffer.byteLength(JSON.stringify(graph), "utf8");
  bag.metrics.payloadBytesP95 = payloadBytes;
  bag.weights.payloadBytesP95 = 1;
  bag.metrics.runtimeMsP95 = runtimeMs;
  bag.weights.runtimeMsP95 = 1;
  bag.metrics.inPageLongTaskMsP95 = longTaskMs;
  bag.weights.inPageLongTaskMsP95 = 1;

  const result: BenchFixtureResult = {
    fixture: fixture.id,
    mode: "new",
    runtimeMs,
    payloadBytes,
    longTaskMs,
    metrics: bag.metrics,
    failures: uniqueStrings(failures),
    gaps: uniqueStrings(gaps),
    truncated,
  };
  attachAggregation(result, bag.weights, bag.samples);
  return result;
}

async function runLegacyFixture(fixture: MotionFixtureSpec): Promise<BenchFixtureResult> {
  const t0 = performance.now();
  const { chromium } = await import("playwright" as string);
  const url = pathToFileURL(join(FIXTURE_DIR, fixture.file)).href;
  const failures: string[] = [];
  const gaps: string[] = [];
  const longTasks: number[] = [];
  const weights: Partial<Record<BenchMetricKey, number>> = {};
  const samples: Partial<Record<BenchMetricKey, number[]>> = {};
  let metrics: Partial<BenchMetrics> = {};
  let payloadBytes = 0;
  let truncated = false;
  const isMicro = fixture.mechanisms.includes("micro");

  if (isMicro) {
    const expectedInteractions = fixture.expected.interactions ?? [];
    const propertyTotal = expectedInteractions.reduce(
      (total, interaction) => total + interaction.props.length,
      0,
    );
    const reverseTotal = expectedInteractions.filter(
      (interaction) => interaction.reverse === true,
    ).length;
    let census: any = null;
    try {
      const loader = async () => ({ chromium: instrumentedChromium(chromium, longTasks) });
      census = await captureHoverCensus(url, { loader });
    } catch (err) {
      failures.push(`legacy hover census failed: ${errorText(err)}`);
    }
    if (census && !("error" in census)) {
      payloadBytes = Buffer.byteLength(JSON.stringify(census), "utf8");
      const capturedProps = new Set<string>();
      for (const sample of census.samples ?? []) {
        for (const prop of sample?.changedProps ?? []) capturedProps.add(String(prop));
        for (const target of sample?.targets ?? []) {
          for (const prop of target?.changedProps ?? []) capturedProps.add(String(prop));
        }
      }
      const normalizeProp = (prop: string): string => prop.replace(/-/g, "").toLowerCase();
      const normalized = new Set([...capturedProps].map(normalizeProp));
      let matched = 0;
      for (const interaction of expectedInteractions) {
        for (const prop of interaction.props) {
          const exact = normalized.has(normalizeProp(prop));
          const umbrella = prop.startsWith("transform.") && normalized.has("transform");
          if (exact || umbrella) matched++;
        }
      }
      if (propertyTotal > 0) {
        metrics.microPropertyRecall = round6(matched / propertyTotal);
        weights.microPropertyRecall = propertyTotal;
      }
      if (reverseTotal > 0) {
        metrics.microReverseRecall = 0;
        weights.microReverseRecall = reverseTotal;
      }
      if (propertyTotal > 0 && capturedProps.size === 0) {
        failures.push("legacy hover census found no hover-reactive candidates");
      }
      gaps.push(
        "legacy path: hover census before/after styles only; no reverse, dense channels or timing/easing",
      );
    } else {
      const message =
        census && typeof census === "object" && "error" in census
          ? String(census.error)
          : "legacy hover census unavailable";
      failures.push(message);
      payloadBytes = Buffer.byteLength(JSON.stringify(census ?? {}), "utf8");
      if (propertyTotal > 0) {
        metrics.microPropertyRecall = 0;
        weights.microPropertyRecall = propertyTotal;
      }
      if (reverseTotal > 0) {
        metrics.microReverseRecall = 0;
        weights.microReverseRecall = reverseTotal;
      }
    }
    metrics.extraTracksPerFixture = 0;
    weights.extraTracksPerFixture = 1;
    if (hasMacroExpected(fixture)) {
      gaps.push("legacy path: macro/text/visual capture unavailable");
    }
  } else {
    let observed: Awaited<ReturnType<typeof captureObservedMotion>> | null = null;
    let selectorMap: Record<string, string> = {};
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        viewport: { width: MOTION_BENCH_VIEWPORT.width, height: MOTION_BENCH_VIEWPORT.height },
      });
      try {
        await context.exposeFunction("__benchReportLongTask", (ms: number) => {
          if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) longTasks.push(ms);
        });
      } catch {}
      try {
        await context.addInitScript(LONG_TASK_SNIPPET);
      } catch {}
      const page = await context.newPage();
      if (hasGsap(fixture)) {
        await page.addInitScript({ path: GSAP_PATH });
        await page.addInitScript({ path: SCROLL_TRIGGER_PATH });
      }
      try {
        await page.goto(url, { waitUntil: "load", timeout: 30000 });
        selectorMap = await resolveQueriesInPage(page, expectedQueryList(fixture));
        if (fixture.mechanisms.includes("waapi")) await page.waitForTimeout(1200);
        observed = await captureObservedMotion(page, { steps: 15 });
        payloadBytes = Buffer.byteLength(JSON.stringify(observed), "utf8");
        truncated = observed.truncated === true;
        for (const limitation of observed.limitations ?? []) gaps.push(limitation);
      } finally {
        try {
          await context.close();
        } catch {}
      }
    } catch (err) {
      failures.push(`legacy observed motion failed: ${errorText(err)}`);
      truncated = true;
    } finally {
      try {
        await browser.close();
      } catch {}
    }
    metrics = computeLegacyScrollMetrics(
      fixture,
      observed?.tracks ?? [],
      selectorMap,
      failures,
      gaps,
      weights,
      samples,
    );
    if (observed?.truncated) truncated = true;
  }

  const runtimeMs = Math.max(1, Math.round(performance.now() - t0));
  const longTaskMs = longTasks.length > 0 ? round6(Math.max(...longTasks)) : 0;
  metrics.payloadBytesP95 = payloadBytes;
  weights.payloadBytesP95 = 1;
  metrics.runtimeMsP95 = runtimeMs;
  weights.runtimeMsP95 = 1;
  metrics.inPageLongTaskMsP95 = longTaskMs;
  weights.inPageLongTaskMsP95 = 1;

  const result: BenchFixtureResult = {
    fixture: fixture.id,
    mode: "legacy",
    runtimeMs,
    payloadBytes,
    longTaskMs,
    metrics,
    failures: uniqueStrings(failures),
    gaps: uniqueStrings(gaps),
    truncated,
  };
  attachAggregation(result, weights, samples);
  return result;
}

export async function runBenchFixture(
  fixture: MotionFixtureSpec,
  opts?: { mode?: "new" | "legacy" },
): Promise<BenchFixtureResult> {
  const mode = opts?.mode === "legacy" ? "legacy" : "new";
  return mode === "legacy" ? runLegacyFixture(fixture) : runNewFixture(fixture);
}

function resolveRef(): string {
  const env = process.env.GITHUB_SHA || process.env.GITHUB_REF;
  if (env && env.trim()) return env.trim();
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || "unknown";
  } catch {
    return "unknown";
  }
}

function readBaselineMetrics(): Partial<BenchMetrics> | undefined {
  try {
    if (!existsSync(BASELINE_PATH)) return undefined;
    const parsed = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as {
      metrics?: Partial<BenchMetrics>;
    };
    return parsed && parsed.metrics && typeof parsed.metrics === "object"
      ? parsed.metrics
      : undefined;
  } catch {
    return undefined;
  }
}

async function captureLiveUrl(url: string): Promise<Record<string, unknown>> {
  let guard: Awaited<ReturnType<typeof startPublicNetworkGuard>> | null = null;
  let browser: any = null;
  try {
    guard = await startPublicNetworkGuard(url);
    if ("error" in guard) {
      return { url: redactUrl(url), ok: false, error: guard.error };
    }
    const { chromium } = await import("playwright" as string);
    browser = await chromium.launch({
      headless: true,
      proxy: { server: guard.proxyUrl, bypass: "<-loopback>" },
    });
    const context = await browser.newContext({
      viewport: { width: MOTION_BENCH_VIEWPORT.width, height: MOTION_BENCH_VIEWPORT.height },
    });
    const page = await context.newPage();
    const session = await installMotionRecorder(page, { cdp: true });
    try {
      await page.goto(url, { waitUntil: "load", timeout: 30000 });
      await page.waitForTimeout(500);
      const scroll = await captureScrollEvidence(page, { recorder: session });
      const runtime = await session.read();
      const built = buildMotionEvidenceGraph({
        scroll,
        runtime,
        cdp: session.cdp?.events ?? [],
      });
      return {
        url: redactUrl(url),
        ok: true,
        triggers: built.graph.triggers.length,
        tracks: built.graph.tracks.length,
        scenes: built.graph.scenes.length,
        truncated: built.graph.truncated || scroll.truncated,
        limitations: uniqueStrings([
          ...(scroll.limitations ?? []),
          ...(runtime.limitations ?? []),
          ...(built.graph.limitations ?? []),
        ]).slice(0, 10),
        payloadBytes: Buffer.byteLength(JSON.stringify(built.graph), "utf8"),
        blockedRequests: typeof guard.blocked === "function" ? guard.blocked() : 0,
      };
    } finally {
      try {
        await session.dispose();
      } catch {}
      try {
        await context.close();
      } catch {}
    }
  } catch (err) {
    return { url: redactUrl(url), ok: false, error: errorText(err) };
  } finally {
    try {
      if (browser) await browser.close();
    } catch {}
    try {
      if (guard && !("error" in guard) && typeof guard.close === "function") await guard.close();
    } catch {}
  }
}

export async function runMotionBench(opts?: {
  mode?: "new" | "legacy";
  fixture?: string;
  liveUrls?: string[];
  signal?: AbortSignal;
}): Promise<MotionBenchReport> {
  const mode = opts?.mode === "legacy" ? "legacy" : "new";
  const fixtures = opts?.fixture
    ? MOTION_FIXTURE_CORPUS.filter((fixture) => fixture.id === opts.fixture)
    : [...MOTION_FIXTURE_CORPUS];
  if (opts?.fixture && fixtures.length === 0) {
    throw new Error(`unknown motion benchmark fixture: ${opts.fixture}`);
  }
  const results: BenchFixtureResult[] = [];
  for (const fixture of fixtures) {
    if (opts?.signal?.aborted) throw new Error("motion benchmark aborted");
    results.push(await runBenchFixture(fixture, { mode }));
  }
  const metrics = aggregateFixtureResults(results);
  const thresholds = evaluateBenchThresholds(metrics);
  const baseline = readBaselineMetrics();
  let live: unknown[] | undefined;
  if (opts?.liveUrls && opts.liveUrls.length > 0) {
    live = [];
    for (const url of opts.liveUrls) {
      if (opts?.signal?.aborted) throw new Error("motion benchmark aborted");
      live.push(await captureLiveUrl(url));
    }
  }
  return {
    schemaVersion: 1,
    mode,
    generatedAt: new Date().toISOString(),
    ref: resolveRef(),
    fixtures: results,
    metrics,
    thresholds,
    ...(baseline ? { baseline } : {}),
    ...(live ? { live } : {}),
  };
}
