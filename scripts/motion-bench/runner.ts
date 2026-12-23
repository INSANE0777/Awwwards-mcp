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
  aggregateDenominators,
  aggregateFixtureResults,
  gateBenchMetrics,
  p95,
  type BenchMetricKey,
  type BenchMetrics,
  type FixtureFailure,
  type ThresholdFailure,
} from "./metrics.js";
import { captureScrollEvidence } from "../../src/motion-scroll.js";
import { installMotionRecorder } from "../../src/motion-recorder.js";
import { buildMotionEvidenceGraph } from "../../src/motion-graph.js";
import { captureMacroMotion, type FilmstripFrame } from "../../src/motion-macro.js";
import { captureMicroInteractions } from "../../src/micro-interactions.js";
import { captureReducedMotionVariant } from "../../src/motion-reduced.js";
import { captureObservedMotion, type ObservedMotionTrack } from "../../src/observed-motion.js";
import { captureHoverCensus } from "../../src/hover-census.js";
import { sampleEasing, fitEasing } from "../../src/motion-curves.js";
import { compareFilmstripFrames } from "../../src/motion-fidelity.js";
import {
  redactUrl,
  startPublicNetworkGuard,
} from "../../src/public-net.js";
import {
  normalizeMotionEvidence,
  pruneGraphReferences,
  redactMotionText,
} from "../../src/motion-evidence.js";
import type {
  MotionEvidenceGraph,
  MotionInteraction,
  MotionPropertyChannel,
  MotionScene,
  MotionTextAnimation,
  MotionTimelineGroup,
  MotionTrackEvidence,
  MotionTriggerEvidence,
  MotionVariant,
  MotionVisualTrack,
} from "../../src/motion-evidence.js";

export interface BenchFixtureResult {
  fixture: string;
  mode: "new" | "legacy";
  runtimeMs: number;
  payloadBytes: number;
  longTaskMs: number;
  metrics: Partial<BenchMetrics>;
  denominators: Partial<Record<BenchMetricKey, number>>;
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
  denominators: Partial<Record<BenchMetricKey, number>>;
  thresholds: {
    passed: boolean;
    failures: ThresholdFailure[];
    fixtureFailures: FixtureFailure[];
  };
  baseline?: Partial<BenchMetrics>;
  live?: unknown[];
}

const ROOT = process.cwd();
const FIXTURE_DIR = join(ROOT, "scripts/motion-bench/fixtures");
const BASELINE_PATH = join(ROOT, "scripts/motion-bench/baseline.json");
const FILMSTRIP_REFERENCE_PATH = join(ROOT, "scripts/motion-bench/filmstrip-reference.json");
const GSAP_PATH = join(ROOT, "node_modules/gsap/dist/gsap.min.js");
const SCROLL_TRIGGER_PATH = join(ROOT, "node_modules/gsap/dist/ScrollTrigger.min.js");
const PATH_FN_SOURCE = structuralSelectorPath.toString();

const LONG_TASK_SNIPPET = `(() => {
  const g = globalThis;
  const fail = (message) => {
    try {
      if (typeof g.__benchReportLongTaskError === "function") {
        Promise.resolve(g.__benchReportLongTaskError(String(message))).catch(() => {});
      }
    } catch {}
  };
  try {
    if (
      typeof g.PerformanceObserver !== "function" ||
      !Array.isArray(g.PerformanceObserver.supportedEntryTypes) ||
      g.PerformanceObserver.supportedEntryTypes.indexOf("longtask") === -1
    ) {
      g.__benchLongTaskSupported = false;
      fail("PerformanceObserver longtask entry type unsupported");
      return;
    }
    g.__benchLongTaskSupported = true;
    const obs = new g.PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const duration = Number(entry.duration) || 0;
        if (duration > 0 && typeof g.__benchReportLongTask === "function") {
          try {
            Promise.resolve(g.__benchReportLongTask(duration)).catch((err) => {
              fail("long-task report failed: " + String(err));
            });
          } catch (err) {
            fail("long-task report threw: " + String(err));
          }
        }
      }
    });
    obs.observe({ entryTypes: ["longtask"] });
  } catch (err) {
    try { g.__benchLongTaskSupported = false; } catch {}
    fail("long-task observer setup failed: " + String(err));
  }
})();`;

export interface LongTaskTracker {
  tasks: number[];
  issues: string[];
  probe: { exercised: boolean };
}

export function createLongTaskTracker(): LongTaskTracker {
  return { tasks: [], issues: [], probe: { exercised: false } };
}

function addLongTaskIssue(tracker: LongTaskTracker, message: unknown): void {
  const clean = String(message ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
  if (clean && !tracker.issues.includes(clean)) tracker.issues.push(clean);
}

export async function instrumentContextForLongTasks(
  context: any,
  tracker: LongTaskTracker,
): Promise<void> {
  try {
    await context.exposeFunction("__benchReportLongTask", (ms: number) => {
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) tracker.tasks.push(ms);
    });
  } catch (err) {
    addLongTaskIssue(tracker, "exposeFunction __benchReportLongTask failed: " + errorText(err));
  }
  try {
    await context.exposeFunction("__benchReportLongTaskError", (message: string) => {
      addLongTaskIssue(tracker, message);
    });
  } catch (err) {
    addLongTaskIssue(tracker, "exposeFunction __benchReportLongTaskError failed: " + errorText(err));
  }
  try {
    await context.exposeFunction("__benchProbeLongTask", () => {
      tracker.probe.exercised = true;
    });
  } catch (err) {
    addLongTaskIssue(tracker, "exposeFunction __benchProbeLongTask failed: " + errorText(err));
  }
  try {
    await context.addInitScript(LONG_TASK_SNIPPET);
  } catch (err) {
    addLongTaskIssue(tracker, "long-task init script install failed: " + errorText(err));
  }
}

export async function verifyLongTaskInstrumentation(
  page: any,
  tracker: LongTaskTracker,
): Promise<void> {
  try {
    const status = await page.evaluate(async () => {
      const g = globalThis as any;
      const supportedEntry =
        typeof PerformanceObserver === "function" &&
        Array.isArray((PerformanceObserver as any).supportedEntryTypes) &&
        (PerformanceObserver as any).supportedEntryTypes.includes("longtask");
      const binding = typeof g.__benchReportLongTask === "function";
      const errorBinding = typeof g.__benchReportLongTaskError === "function";
      const probeBinding = typeof g.__benchProbeLongTask === "function";
      let probed = false;
      if (probeBinding) {
        try {
          await g.__benchProbeLongTask();
          probed = true;
        } catch {
          probed = false;
        }
      }
      return {
        supportedEntry,
        observerReady: g.__benchLongTaskSupported === true,
        binding,
        errorBinding,
        probeBinding,
        probed,
      };
    });
    if (!status.supportedEntry) {
      addLongTaskIssue(tracker, "PerformanceObserver longtask entry type unsupported");
    }
    if (!status.observerReady) {
      addLongTaskIssue(tracker, "long-task observer did not initialise");
    }
    if (!status.binding) addLongTaskIssue(tracker, "long-task report binding missing");
    if (!status.errorBinding) addLongTaskIssue(tracker, "long-task error binding missing");
    if (!status.probeBinding || !status.probed) {
      addLongTaskIssue(tracker, "long-task binding probe failed");
    }
  } catch (err) {
    addLongTaskIssue(tracker, "long-task verification failed: " + errorText(err));
  }
}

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

export interface FilmstripReferenceFrame {
  fraction: number;
  atMs?: number;
  signature: number[];
  rects?: { selector: string; x: number; y: number; width: number; height: number }[];
}

export interface FilmstripReferenceFixture {
  durationMs?: number;
  frames?: FilmstripReferenceFrame[];
}

interface FilmstripReferenceFile {
  schemaVersion?: number;
  generator?: string;
  fixtures?: Record<string, FilmstripReferenceFixture>;
}

let filmstripReferenceCache: FilmstripReferenceFile | null | undefined;

function loadFilmstripReference(): FilmstripReferenceFile | null {
  if (filmstripReferenceCache !== undefined) return filmstripReferenceCache;
  try {
    filmstripReferenceCache = JSON.parse(
      readFileSync(FILMSTRIP_REFERENCE_PATH, "utf8"),
    ) as FilmstripReferenceFile;
  } catch {
    filmstripReferenceCache = null;
  }
  return filmstripReferenceCache;
}

function signatureMeanAbsDiff(a: number[], b: number[]): number {
  const n = Math.min(64, a.length, b.length);
  if (n <= 0) return 1;
  let diff = 0;
  for (let i = 0; i < n; i++) {
    diff += Math.abs((Number(a[i]) || 0) - (Number(b[i]) || 0));
  }
  return diff / n;
}

function signatureStats(signature: number[]): { mean: number; spread: number } {
  const values = signature.slice(0, 64).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  if (values.length === 0) return { mean: 0, spread: 0 };
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { mean: sum / values.length, spread: max - min };
}

function isBlankSignature(signature: number[]): boolean {
  const { mean, spread } = signatureStats(signature);
  return (mean <= 0.01 && spread <= 0.01) || (mean >= 0.99 && spread <= 0.01);
}

function maxFrameSignatureChange(frames: { signature: number[] }[]): number {
  let maxChange = 0;
  for (let i = 0; i < frames.length; i++) {
    for (let j = i + 1; j < frames.length; j++) {
      const change = signatureMeanAbsDiff(frames[i]!.signature, frames[j]!.signature);
      if (change > maxChange) maxChange = change;
    }
  }
  return maxChange;
}

export function evaluateFilmstripAgainstReference(
  reference: FilmstripReferenceFixture | undefined | null,
  capturedFrames: FilmstripFrame[] | { atMs: number; signature: number[]; rects?: any[] }[],
  durationMs: number,
): {
  frameSimilarity: number | null;
  componentDeltaPx: number | null;
  failures: string[];
  maxReferenceChange: number | null;
  maxCapturedChange: number | null;
  nonBlank: boolean;
} {
  const failures: string[] = [];
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 1;
  const rawRef = Array.isArray(reference?.frames) ? reference!.frames! : [];
  const refFrames = rawRef
    .filter((frame) => Array.isArray(frame.signature) && frame.signature.length > 0)
    .map((frame) => ({
      ...frame,
      fraction: Number.isFinite(frame.fraction)
        ? Math.min(1, Math.max(0, frame.fraction))
        : Math.min(1, Math.max(0, (Number(frame.atMs) || 0) / duration)),
    }))
    .sort((a, b) => a.fraction - b.fraction);
  if (refFrames.length < 2) {
    failures.push("filmstrip reference data missing or empty");
    return {
      frameSimilarity: null,
      componentDeltaPx: null,
      failures,
      maxReferenceChange: null,
      maxCapturedChange: null,
      nonBlank: false,
    };
  }
  const maxReferenceChange = maxFrameSignatureChange(refFrames);
  const caps = (Array.isArray(capturedFrames) ? capturedFrames : [])
    .filter((frame) => Array.isArray(frame.signature) && frame.signature.length > 0)
    .map((frame) => ({
      atMs: Number(frame.atMs) || 0,
      fraction: Math.min(1, Math.max(0, (Number(frame.atMs) || 0) / duration)),
      signature: frame.signature,
      rects: Array.isArray((frame as any).rects) ? (frame as any).rects : [],
    }));
  if (caps.length === 0) {
    failures.push("filmstrip capture returned no frames");
    return {
      frameSimilarity: null,
      componentDeltaPx: null,
      failures,
      maxReferenceChange,
      maxCapturedChange: null,
      nonBlank: false,
    };
  }
  const maxCapturedChange = maxFrameSignatureChange(caps);
  let blankReference = false;
  for (const frame of refFrames) if (isBlankSignature(frame.signature)) blankReference = true;
  let blankCaptured = false;
  for (const frame of caps) if (isBlankSignature(frame.signature)) blankCaptured = true;
  if (blankReference) failures.push("filmstrip reference contains a blank frame");
  if (blankCaptured) failures.push("filmstrip capture contains a blank frame");
  if (maxReferenceChange < 0.005) {
    failures.push("filmstrip reference has no expected temporal change");
  }
  const requiredChange = Math.min(0.01, Math.max(0.002, maxReferenceChange * 0.5));
  if (maxCapturedChange < requiredChange) {
    failures.push(
      `filmstrip temporal change missing (max ${maxCapturedChange.toFixed(4)} < ${requiredChange.toFixed(4)})`,
    );
  }
  const pairedRef: any[] = [];
  const pairedCap: any[] = [];
  for (const refFrame of refFrames) {
    let best = caps[0]!;
    let bestDistance = Infinity;
    for (const capFrame of caps) {
      const distance = Math.abs(capFrame.fraction - refFrame.fraction);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = capFrame;
      }
    }
    const index = pairedRef.length;
    pairedRef.push({ ...refFrame, atMs: index });
    pairedCap.push({ ...best, atMs: index });
  }
  const comparison = compareFilmstripFrames(pairedRef, pairedCap, { maxFrames: 32 });
  return {
    frameSimilarity: comparison.frameSimilarity,
    componentDeltaPx: comparison.componentDeltaPx,
    failures,
    maxReferenceChange,
    maxCapturedChange,
    nonBlank: !blankReference && !blankCaptured,
  };
}

export function sanitizeLiveError(err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err ?? "")).replace(/\s+/g, " ").trim();
  return redactMotionText(raw, 500);
}

export function retainCleanupLimitation(
  existing: unknown,
  message: string,
  max = 10,
): string[] {
  const limit = Math.max(1, Math.floor(max));
  const list = (Array.isArray(existing) ? existing : []).filter(
    (item): item is string => typeof item === "string" && item.length > 0 && item !== message,
  );
  if (list.length >= limit) list[limit - 1] = message;
  else list.push(message);
  return list.slice(0, limit);
}

function appendCleanupMessage(text: string, message: string, max = 500): string {
  const base = String(text ?? "");
  if (base.includes(message)) return base.slice(0, max);
  if (!base) return message.slice(0, max);
  const sep = "; ";
  const room = max - message.length - sep.length;
  if (room <= 0) return message.slice(0, max);
  if (base.length <= room) return (base + sep + message).slice(0, max);
  return (base.slice(0, room).trimEnd() + sep + message).slice(0, max);
}

const LIVE_CAPTURE_TIMEOUT_MS = 60_000;
const LIVE_CLEANUP_TIMEOUT_MS = 1_000;

function withLiveTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  const limit = Math.max(10, Math.floor(ms));
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("live benchmark capture cancelled"));
      return;
    }
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = (): void => finish(() => reject(new Error("live benchmark capture cancelled")));
    const timer = setTimeout(
      () => finish(() => reject(new Error(label + " timed out after " + limit + "ms"))),
      limit,
    );
    timer.unref?.();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

function runBoundedLiveCleanup(fn: () => any, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), Math.max(10, Math.floor(ms)));
    timer.unref?.();
    try {
      Promise.resolve()
        .then(fn)
        .then(
          () => done(true),
          () => done(true),
        );
    } catch {
      done(true);
    }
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

/** Validate the paired reduced-motion variant against fixture ground truth. */
export function validateReducedMotionVariant(
  expected: MotionFixtureSpec["expected"]["reducedMotion"],
  variant: MotionVariant | null | undefined,
  failures: string[],
): void {
  if (!variant) {
    failures.push(
      expected
        ? `reduced-motion variant missing (expected ${expected})`
        : "reduced-motion variant missing",
    );
    return;
  }
  if (expected && variant.motion !== expected) {
    failures.push(`reduced-motion variant ${variant.motion} != expected ${expected}`);
  }
}

const emptyEvidenceGraph = (): MotionEvidenceGraph =>
  normalizeMotionEvidence({ version: 1 }).graph;

/**
 * Merge two evidence graphs without replacing earlier evidence. Base scroll/
 * runtime entries are preserved; overlay collections are deduped and any
 * colliding ids are remapped (with scene/timeline/trigger references updated)
 * before normalization applies schema limits again.
 */
export function mergeMotionEvidenceGraphs(
  baseInput: MotionEvidenceGraph | null | undefined,
  overlayInput: MotionEvidenceGraph | null | undefined,
): MotionEvidenceGraph {
  const base = baseInput && typeof baseInput === "object" ? baseInput : emptyEvidenceGraph();
  const finalize = (graph: MotionEvidenceGraph): MotionEvidenceGraph => {
    const normalized = normalizeMotionEvidence(graph).graph;
    pruneGraphReferences(normalized);
    const timelineIds = new Set(normalized.timelines.map((timeline) => timeline.id));
    for (const track of normalized.tracks) {
      if (track.timelineId && !timelineIds.has(track.timelineId)) delete track.timelineId;
    }
    for (const trigger of normalized.triggers) {
      if (trigger.timelineId && !timelineIds.has(trigger.timelineId)) delete trigger.timelineId;
    }
    return normalized;
  };
  if (!overlayInput || typeof overlayInput !== "object") {
    return finalize(base);
  }
  const merged: MotionEvidenceGraph = {
    version: 1,
    scenes: base.scenes.map((scene) => ({
      ...scene,
      triggerIds: scene.triggerIds.slice(),
      trackIds: scene.trackIds.slice(),
    })),
    triggers: base.triggers.map((trigger) => ({
      ...trigger,
      trackIds: trigger.trackIds.slice(),
      timing: { ...trigger.timing, easing: { ...trigger.timing.easing } },
      range: trigger.range ? { ...trigger.range, snap: trigger.range.snap ? { ...trigger.range.snap, points: trigger.range.snap.points.slice() } : null } : null,
      gaps: trigger.gaps.slice(),
    })),
    tracks: base.tracks.map((track) => ({
      ...track,
      channels: track.channels.map((channel) => ({
        ...channel,
        keyframes: channel.keyframes.map((kf) => ({ ...kf })),
        gaps: channel.gaps.slice(),
      })),
      timing: { ...track.timing, easing: { ...track.timing.easing } },
      gaps: track.gaps.slice(),
    })),
    timelines: base.timelines.map((timeline) => ({
      ...timeline,
      triggerIds: timeline.triggerIds.slice(),
      labels: timeline.labels ? timeline.labels.slice() : undefined,
    })),
    interactions: base.interactions.map((interaction) => ({ ...interaction })),
    textAnimations: base.textAnimations.map((text) => ({ ...text, samples: text.samples.slice(), gaps: text.gaps.slice() })),
    visualTracks: base.visualTracks.map((track) => ({ ...track, frames: track.frames.slice(), gaps: track.gaps.slice() })),
    variants: base.variants.map((variant) => ({ ...variant, gaps: variant.gaps.slice() })),
    truncated: base.truncated === true,
    gaps: base.gaps.slice(),
    limitations: base.limitations.slice(),
  };

  // Map overlay timeline ids first so tracks/triggers copied below never keep a stale id.
  const usedTimelineIds = new Set(merged.timelines.map((timeline) => timeline.id));
  const timelineIdMap = new Map<string, string>();
  for (const timeline of overlayInput.timelines ?? []) {
    let id = timeline.id;
    if (usedTimelineIds.has(id)) {
      let n = 2;
      while (usedTimelineIds.has(`${id}-m${n}`)) n++;
      id = `${id}-m${n}`;
    }
    usedTimelineIds.add(id);
    timelineIdMap.set(timeline.id, id);
  }
  const mapTimelineId = (value: string | undefined): string | undefined =>
    value ? timelineIdMap.get(value) ?? value : value;

  const usedTrackIds = new Set(merged.tracks.map((track) => track.id));
  const trackIdMap = new Map<string, string>();
  const baseTrackBySelector = new Map<string, string>();
  for (const track of merged.tracks) {
    if (!baseTrackBySelector.has(track.selector)) baseTrackBySelector.set(track.selector, track.id);
  }
  for (const track of overlayInput.tracks ?? []) {
    const existing = baseTrackBySelector.get(track.selector);
    if (existing) {
      trackIdMap.set(track.id, existing);
      continue;
    }
    let id = track.id;
    if (usedTrackIds.has(id)) {
      let n = 2;
      while (usedTrackIds.has(`${id}-m${n}`)) n++;
      id = `${id}-m${n}`;
    }
    usedTrackIds.add(id);
    trackIdMap.set(track.id, id);
    baseTrackBySelector.set(track.selector, id);
    const mappedTimelineId = mapTimelineId(track.timelineId);
    merged.tracks.push({
      ...track,
      id,
      ...(mappedTimelineId ? { timelineId: mappedTimelineId } : {}),
      channels: track.channels.map((channel) => ({
        ...channel,
        keyframes: channel.keyframes.map((kf) => ({ ...kf })),
        gaps: channel.gaps.slice(),
      })),
      timing: { ...track.timing, easing: { ...track.timing.easing } },
      gaps: track.gaps.slice(),
    });
  }

  const triggerKey = (trigger: MotionTriggerEvidence): string =>
    [
      trigger.selector,
      trigger.mechanism,
      trigger.kind,
      trigger.range ? `${trigger.range.startPx}:${trigger.range.endPx}:${trigger.range.scrub}:${trigger.range.pin}` : "",
    ].join("|");
  const usedTriggerIds = new Set(merged.triggers.map((trigger) => trigger.id));
  const triggerIdMap = new Map<string, string>();
  const baseTriggerByKey = new Map<string, string>();
  for (const trigger of merged.triggers) {
    const key = triggerKey(trigger);
    if (!baseTriggerByKey.has(key)) baseTriggerByKey.set(key, trigger.id);
  }
  for (const trigger of overlayInput.triggers ?? []) {
    const mappedTrackIds = trigger.trackIds
      .map((id) => trackIdMap.get(id) ?? id)
      .filter((id) => usedTrackIds.has(id));
    const key = triggerKey(trigger);
    const existingId = baseTriggerByKey.get(key);
    if (existingId) {
      triggerIdMap.set(trigger.id, existingId);
      const existingTrigger = merged.triggers.find((item) => item.id === existingId);
      if (existingTrigger) {
        existingTrigger.trackIds = Array.from(new Set([...existingTrigger.trackIds, ...mappedTrackIds]));
        existingTrigger.gaps = Array.from(new Set([...existingTrigger.gaps, ...trigger.gaps]));
      }
      continue;
    }
    let id = trigger.id;
    if (usedTriggerIds.has(id)) {
      let n = 2;
      while (usedTriggerIds.has(`${id}-m${n}`)) n++;
      id = `${id}-m${n}`;
    }
    usedTriggerIds.add(id);
    triggerIdMap.set(trigger.id, id);
    baseTriggerByKey.set(key, id);
    const mappedTimelineId = mapTimelineId(trigger.timelineId);
    merged.triggers.push({
      ...trigger,
      id,
      ...(mappedTimelineId ? { timelineId: mappedTimelineId } : {}),
      trackIds: mappedTrackIds,
      timing: { ...trigger.timing, easing: { ...trigger.timing.easing } },
      range: trigger.range
        ? {
            ...trigger.range,
            snap: trigger.range.snap ? { ...trigger.range.snap, points: trigger.range.snap.points.slice() } : null,
          }
        : null,
      gaps: trigger.gaps.slice(),
    });
  }

  const usedSceneIds = new Set(merged.scenes.map((scene) => scene.id));
  const sceneIdMap = new Map<string, string>();
  for (const scene of overlayInput.scenes ?? []) {
    const mappedTriggerIds = Array.from(
      new Set(scene.triggerIds.map((id) => triggerIdMap.get(id) ?? id).filter((id) => usedTriggerIds.has(id))),
    );
    const mappedTrackIds = Array.from(
      new Set(scene.trackIds.map((id) => trackIdMap.get(id) ?? id).filter((id) => usedTrackIds.has(id))),
    );
    if (usedSceneIds.has(scene.id)) {
      const existing = merged.scenes.find((item) => item.id === scene.id);
      if (existing) {
        existing.triggerIds = Array.from(new Set([...existing.triggerIds, ...mappedTriggerIds]));
        existing.trackIds = Array.from(new Set([...existing.trackIds, ...mappedTrackIds]));
      }
      sceneIdMap.set(scene.id, scene.id);
      continue;
    }
    const mappedScene: MotionScene = {
      ...scene,
      triggerIds: mappedTriggerIds,
      trackIds: mappedTrackIds,
    };
    usedSceneIds.add(mappedScene.id);
    sceneIdMap.set(scene.id, mappedScene.id);
    merged.scenes.push(mappedScene);
  }

  for (const timeline of overlayInput.timelines ?? []) {
    const mapped: MotionTimelineGroup = {
      ...timeline,
      id: timelineIdMap.get(timeline.id) ?? timeline.id,
      triggerIds: Array.from(
        new Set(timeline.triggerIds.map((tid) => triggerIdMap.get(tid) ?? tid).filter((tid) => usedTriggerIds.has(tid))),
      ),
    };
    merged.timelines.push(mapped);
  }

  const interactionKey = (interaction: MotionInteraction): string =>
    [
      interaction.triggerSelector,
      interaction.action,
      interaction.targetSelector,
      interaction.pseudo ?? "",
    ].join("|");
  const seenInteractions = new Set(merged.interactions.map(interactionKey));
  for (const interaction of overlayInput.interactions ?? []) {
    const key = interactionKey(interaction);
    if (seenInteractions.has(key)) continue;
    seenInteractions.add(key);
    merged.interactions.push({
      ...interaction,
      states: interaction.states.map((state) => ({
        ...state,
        styles: { ...state.styles },
        attrs: { ...state.attrs },
      })),
      channels: interaction.channels.map((channel) => ({
        ...channel,
        keyframes: channel.keyframes.map((kf) => ({ ...kf })),
        gaps: channel.gaps.slice(),
      })),
      timing: { ...interaction.timing, easing: { ...interaction.timing.easing } },
      gaps: interaction.gaps.slice(),
    });
  }

  const textKey = (text: MotionTextAnimation): string => `${text.selector}|${text.kind}`;
  const textBySelector = new Map<string, number>();
  merged.textAnimations.forEach((text, index) => {
    if (!textBySelector.has(text.selector)) textBySelector.set(text.selector, index);
  });
  const seenTextKeys = new Set(merged.textAnimations.map(textKey));
  for (const text of overlayInput.textAnimations ?? []) {
    const key = textKey(text);
    const existingIndex = textBySelector.get(text.selector);
    if (seenTextKeys.has(key)) continue;
    if (existingIndex !== undefined) {
      // Same selector with a different kind: keep both only when distinct,
      // but never replace an existing entry wholesale without dedupe.
      const existing = merged.textAnimations[existingIndex]!;
      if (text.samples.length > existing.samples.length) {
        merged.textAnimations[existingIndex] = {
          ...text,
          samples: text.samples.slice(),
          gaps: text.gaps.slice(),
        };
      }
      seenTextKeys.add(key);
      continue;
    }
    seenTextKeys.add(key);
    textBySelector.set(text.selector, merged.textAnimations.length);
    merged.textAnimations.push({ ...text, samples: text.samples.slice(), gaps: text.gaps.slice() });
  }

  const seenVisualSelectors = new Map<string, number>();
  merged.visualTracks.forEach((track, index) => {
    if (!seenVisualSelectors.has(track.selector)) seenVisualSelectors.set(track.selector, index);
  });
  for (const track of overlayInput.visualTracks ?? []) {
    const existingIndex = seenVisualSelectors.get(track.selector);
    const copy: MotionVisualTrack = {
      ...track,
      roi: { ...track.roi },
      frames: track.frames.map((frame) => ({ ...frame })),
      gaps: track.gaps.slice(),
    };
    if (existingIndex !== undefined) {
      const existing = merged.visualTracks[existingIndex]!;
      if (copy.frames.length > existing.frames.length) {
        merged.visualTracks[existingIndex] = copy;
      }
      continue;
    }
    seenVisualSelectors.set(track.selector, merged.visualTracks.length);
    merged.visualTracks.push(copy);
  }

  const variantKey = (variant: MotionVariant): string => `${variant.kind}|${variant.value}`;
  const seenVariants = new Set(merged.variants.map(variantKey));
  for (const variant of overlayInput.variants ?? []) {
    const key = variantKey(variant);
    if (seenVariants.has(key)) continue;
    seenVariants.add(key);
    merged.variants.push({ ...variant, gaps: variant.gaps.slice() });
  }

  merged.truncated = base.truncated === true || overlayInput.truncated === true;
  merged.gaps = Array.from(new Set([...(base.gaps ?? []), ...(overlayInput.gaps ?? [])]));
  merged.limitations = Array.from(
    new Set([...(base.limitations ?? []), ...(overlayInput.limitations ?? [])]),
  ).slice(0, 30);

  return finalize(merged);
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

function instrumentedChromium(chromium: any, tracker: LongTaskTracker): any {
  return {
    async launch(launchOptions?: any) {
      const browser = await chromium.launch(launchOptions);
      return {
        async newPage(pageOptions?: any) {
          const context = await browser.newContext(pageOptions);
          await instrumentContextForLongTasks(context, tracker);
          const page = await context.newPage();
          try {
            const originalGoto = page.goto.bind(page);
            page.goto = async (...args: any[]) => {
              const result = await originalGoto(...args);
              await verifyLongTaskInstrumentation(page, tracker);
              return result;
            };
          } catch (err) {
            addLongTaskIssue(tracker, "long-task goto hook install failed: " + errorText(err));
          }
          return page;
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

interface NewExtras {
  filmstripReference?: FilmstripReferenceFixture | null;
  macroFrames: FilmstripFrame[];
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

  let filmstripEvaluation: ReturnType<typeof evaluateFilmstripAgainstReference> | null = null;
  if (fixture.expected.filmstrip) {
    filmstripEvaluation = evaluateFilmstripAgainstReference(
      extras.filmstripReference,
      extras.macroFrames,
      fixture.expected.filmstrip.maxDurationMs,
    );
    for (const failure of filmstripEvaluation.failures) failures.push(failure);
    weights.filmstripFrameSimilarity = 1;
    metrics.filmstripFrameSimilarity =
      filmstripEvaluation.frameSimilarity === null
        ? null
        : round6(filmstripEvaluation.frameSimilarity);
  }

  if ((fixture.expected.visualTracks?.length ?? 0) > 0) {
    const deltas: number[] = [];
    let visualFailure = false;
    if (filmstripEvaluation && filmstripEvaluation.componentDeltaPx !== null) {
      deltas.push(filmstripEvaluation.componentDeltaPx);
    } else {
      visualFailure = true;
      failures.push("filmstrip component geometry missing");
    }
    const referenceFrames = Array.isArray(extras.filmstripReference?.frames)
      ? extras.filmstripReference!.frames!
      : [];
    for (const exp of fixture.expected.visualTracks ?? []) {
      const selector = resolve(exp.query);
      const visual = graph.visualTracks.find((track) => track.selector === selector);
      if (!visual) {
        visualFailure = true;
        failures.push(`missing visual track ${exp.query}`);
        continue;
      }
      if (visual.renderer !== exp.renderer) {
        visualFailure = true;
        failures.push(`visual renderer ${exp.query} expected ${exp.renderer} got ${visual.renderer}`);
      }
      let refRect: { x: number; y: number; width: number; height: number } | null = null;
      for (const frame of referenceFrames) {
        const rect = (frame.rects ?? []).find((candidate) => candidate.selector === selector);
        if (rect) {
          refRect = rect;
          break;
        }
      }
      if (!refRect) {
        visualFailure = true;
        failures.push(`missing reference component geometry for visual track ${exp.query}`);
        continue;
      }
      deltas.push(
        Math.max(
          Math.abs(visual.roi.x - refRect.x),
          Math.abs(visual.roi.y - refRect.y),
          Math.abs(visual.roi.width - refRect.width),
          Math.abs(visual.roi.height - refRect.height),
        ),
      );
    }
    weights.visualComponentDeltaPx = 1;
    metrics.visualComponentDeltaPx =
      visualFailure || deltas.length === 0 ? null : round6(mean(deltas));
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

async function runNewFixture(
  fixture: MotionFixtureSpec,
  opts?: { onGraph?: (graph: MotionEvidenceGraph) => void },
): Promise<BenchFixtureResult> {
  const t0 = performance.now();
  const { chromium } = await import("playwright" as string);
  const url = pathToFileURL(join(FIXTURE_DIR, fixture.file)).href;
  const failures: string[] = [];
  const gaps: string[] = [];
  const tracker = createLongTaskTracker();
  let truncated = false;
  let graph: MotionEvidenceGraph | null = null;
  let selectorMap: Record<string, string> = {};
  let macroFrames: FilmstripFrame[] = [];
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
      await instrumentContextForLongTasks(context, tracker);
      const page = await context.newPage();
      if (hasGsap(fixture)) {
        await page.addInitScript({ path: GSAP_PATH });
        await page.addInitScript({ path: SCROLL_TRIGGER_PATH });
      }
      const session = await installMotionRecorder(page, {
        cdp: true,
        maxMutations: 5000,
      });
      try {
        await page.goto(url, { waitUntil: "load", timeout: 30000 });
        await verifyLongTaskInstrumentation(page, tracker);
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
      const loader = async () => ({ chromium: instrumentedChromium(chromium, tracker) });
      const primary = await captureMacroMotion(url, { durationMs: duration, loader });
      graph = graph
        ? mergeMotionEvidenceGraphs(graph, primary.graph)
        : primary.graph;
      macroFrames = Array.isArray(primary.macro.frames) ? primary.macro.frames.slice() : [];
      macroScenesCount = primary.macro.scenes.length;
      truncated = truncated || primary.macro.truncated || primary.graph.truncated;
      for (const limitation of primary.macro.limitations ?? []) addGap(limitation);
      for (const limitation of primary.graph.limitations ?? []) addGap(limitation);
    } catch (err) {
      addGap(`macro capture failed: ${errorText(err)}`);
      truncated = true;
    }
  }

  let microResult: Awaited<ReturnType<typeof captureMicroInteractions>> | null = null;
  if (needsMicro) {
    try {
      const loader = async () => ({ chromium: instrumentedChromium(chromium, tracker) });
      microResult = await captureMicroInteractions(url, { loader });
      truncated = truncated || microResult.truncated;
      for (const limitation of microResult.limitations ?? []) addGap(limitation);
      for (const gap of microResult.gaps ?? []) addGap(`micro gap: ${gap}`);
      const microGraph = buildMotionEvidenceGraph({ interactions: microResult.interactions }).graph;
      microGraph.gaps = Array.from(new Set([...microGraph.gaps, ...microResult.gaps]));
      microGraph.limitations = Array.from(
        new Set([...microGraph.limitations, ...microResult.limitations]),
      ).slice(0, 30);
      microGraph.truncated = microGraph.truncated || microResult.truncated;
      graph = graph ? mergeMotionEvidenceGraphs(graph, microGraph) : microGraph;
    } catch (err) {
      addGap(`micro capture failed: ${errorText(err)}`);
      truncated = true;
    }
  }

  if (!graph) graph = buildMotionEvidenceGraph({}).graph;
  truncated = truncated || graph.truncated;

  // Paired reduced-motion observation runs once on the final merged graph
  // counts for every fixture (scroll, macro and micro alike).
  let reducedBrowser: any = null;
  try {
    reducedBrowser = await chromium.launch({ headless: true });
    const reduced = await captureReducedMotionVariant({
      url,
      browser: reducedBrowser,
      baseline: {
        trackCount: graph.tracks.length,
        triggerCount: graph.triggers.length,
        interactionCount: graph.interactions.length,
      },
      viewport: "desktop",
      waitStrategy: "load",
      settleMs: 120,
      timeoutMs: 10_000,
      initScriptPaths: hasGsap(fixture) ? [GSAP_PATH, SCROLL_TRIGGER_PATH] : [],
    });
    graph.variants = [reduced.variant];
    // Reduced-observation incompleteness is reported through variant/graph/result
    // gaps and expected.reducedMotion validation rather than flipping the whole
    // fixture's primary capture truncation flag (which covers scroll/macro/micro).
    for (const gap of reduced.variant.gaps) {
      if (!graph.gaps.includes(gap)) graph.gaps.push(gap);
      addGap(`reduced-motion variant gap: ${gap}`);
    }
    for (const limitation of reduced.limitations) addGap(limitation);
    validateReducedMotionVariant(fixture.expected.reducedMotion, reduced.variant, failures);
  } catch (err) {
    const missingVariant: MotionVariant = {
      kind: "reducedMotion",
      value: "prefers-reduced-motion: reduce",
      motion: "unknown",
      trackCount: 0,
      triggerCount: 0,
      interactionCount: 0,
      gaps: ["verification-partial"],
    };
    graph.variants = [missingVariant];
    graph.gaps = Array.from(new Set([...graph.gaps, "verification-partial"]));
    addGap(`reduced-motion benchmark observation failed: ${errorText(err)}`);
    addGap("reduced-motion variant gap: verification-partial");
    validateReducedMotionVariant(fixture.expected.reducedMotion, missingVariant, failures);
  } finally {
    if (reducedBrowser) {
      try {
        await reducedBrowser.close();
      } catch {}
    }
  }
  opts?.onGraph?.(graph);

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
    !needsScroll || microSelectors.some((selector) => !(selector in selectorMap));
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
      await context.close();
    } catch (err) {
      addGap(`selector resolution failed: ${errorText(err)}`);
    } finally {
      try {
        await browser.close();
      } catch {}
    }
  }

  if (fixture.expected.filmstrip) {
    if (needsMacro && macroScenesCount < fixture.expected.filmstrip.minScenes) {
      failures.push(
        `filmstrip scenes ${macroScenesCount} < expected minScenes ${fixture.expected.filmstrip.minScenes}`,
      );
      addGap(
        `filmstrip scenes ${macroScenesCount} < expected minScenes ${fixture.expected.filmstrip.minScenes}`,
      );
    }
  }

  const bag = computeNewMetrics(
    fixture,
    graph,
    selectorMap,
    {
      filmstripReference: fixture.expected.filmstrip
        ? loadFilmstripReference()?.fixtures?.[fixture.id] ?? null
        : null,
      macroFrames,
    },
    failures,
    gaps,
  );
  // Capture-level truncation flags fail the fixture. Downstream channel keyframe
  // caps still surface as graph gaps (budget-truncated) without hiding capture.
  if (truncated) failures.push("evidence capture marked truncated");
  if (!tracker.probe.exercised && tracker.issues.length === 0) {
    addLongTaskIssue(tracker, "long-task instrumentation probe was not exercised");
  }
  let longTaskMs = 0;
  bag.weights.inPageLongTaskMsP95 = 1;
  if (tracker.issues.length > 0) {
    for (const issue of tracker.issues) {
      addGap(`long-task instrumentation: ${issue}`);
      failures.push(`long-task instrumentation: ${issue}`);
    }
    bag.metrics.inPageLongTaskMsP95 = null;
  } else {
    longTaskMs = tracker.tasks.length > 0 ? round6(Math.max(...tracker.tasks)) : 0;
    bag.metrics.inPageLongTaskMsP95 = longTaskMs;
  }
  const runtimeMs = Math.max(1, Math.round(performance.now() - t0));
  const payloadBytes = Buffer.byteLength(JSON.stringify(graph), "utf8");
  bag.metrics.payloadBytesP95 = payloadBytes;
  bag.weights.payloadBytesP95 = 1;
  bag.metrics.runtimeMsP95 = runtimeMs;
  bag.weights.runtimeMsP95 = 1;

  const result: BenchFixtureResult = {
    fixture: fixture.id,
    mode: "new",
    runtimeMs,
    payloadBytes,
    longTaskMs,
    metrics: bag.metrics,
    denominators: { ...bag.weights },
    failures: uniqueStrings(failures),
    gaps: uniqueStrings(gaps),
    truncated,
  };
  attachAggregation(result, bag.weights, bag.samples);
  return result;
}

function addLegacyStudioFailures(
  fixture: MotionFixtureSpec,
  failures: string[],
): void {
  for (const text of fixture.expected.textAnimations ?? []) {
    failures.push(`legacy missing text animation ${text.query} (${text.kind})`);
  }
  for (const visual of fixture.expected.visualTracks ?? []) {
    failures.push(`legacy missing visual track ${visual.query} (${visual.renderer})`);
  }
  if (fixture.expected.filmstrip) {
    failures.push(
      `legacy missing filmstrip (minScenes ${fixture.expected.filmstrip.minScenes})`,
    );
  }
}

async function runLegacyFixture(fixture: MotionFixtureSpec): Promise<BenchFixtureResult> {
  const t0 = performance.now();
  const { chromium } = await import("playwright" as string);
  const url = pathToFileURL(join(FIXTURE_DIR, fixture.file)).href;
  const failures: string[] = [];
  const gaps: string[] = [];
  const tracker = createLongTaskTracker();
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
      const loader = async () => ({ chromium: instrumentedChromium(chromium, tracker) });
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
      await instrumentContextForLongTasks(context, tracker);
      const page = await context.newPage();
      if (hasGsap(fixture)) {
        await page.addInitScript({ path: GSAP_PATH });
        await page.addInitScript({ path: SCROLL_TRIGGER_PATH });
      }
      try {
        await page.goto(url, { waitUntil: "load", timeout: 30000 });
        await verifyLongTaskInstrumentation(page, tracker);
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

  addLegacyStudioFailures(fixture, failures);
  if (truncated) failures.push("legacy evidence capture marked truncated");
  if (!tracker.probe.exercised && tracker.issues.length === 0) {
    addLongTaskIssue(tracker, "long-task instrumentation probe was not exercised");
  }
  let longTaskMs = 0;
  weights.inPageLongTaskMsP95 = 1;
  if (tracker.issues.length > 0) {
    for (const issue of tracker.issues) {
      gaps.push(`long-task instrumentation: ${issue}`);
      failures.push(`long-task instrumentation: ${issue}`);
    }
    metrics.inPageLongTaskMsP95 = null;
  } else {
    longTaskMs = tracker.tasks.length > 0 ? round6(Math.max(...tracker.tasks)) : 0;
    metrics.inPageLongTaskMsP95 = longTaskMs;
  }
  const runtimeMs = Math.max(1, Math.round(performance.now() - t0));
  metrics.payloadBytesP95 = payloadBytes;
  weights.payloadBytesP95 = 1;
  metrics.runtimeMsP95 = runtimeMs;
  weights.runtimeMsP95 = 1;

  const result: BenchFixtureResult = {
    fixture: fixture.id,
    mode: "legacy",
    runtimeMs,
    payloadBytes,
    longTaskMs,
    metrics,
    denominators: { ...weights },
    failures: uniqueStrings(failures),
    gaps: uniqueStrings(gaps),
    truncated,
  };
  attachAggregation(result, weights, samples);
  return result;
}

export async function runBenchFixture(
  fixture: MotionFixtureSpec,
  opts?: { mode?: "new" | "legacy"; onGraph?: (graph: MotionEvidenceGraph) => void },
): Promise<BenchFixtureResult> {
  const mode = opts?.mode === "legacy" ? "legacy" : "new";
  return mode === "legacy" ? runLegacyFixture(fixture) : runNewFixture(fixture, opts);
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

export interface LiveCaptureDeps {
  startGuard?: typeof startPublicNetworkGuard;
  loadPlaywright?: () => Promise<any>;
}

export async function captureLiveUrl(
  url: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal; deps?: LiveCaptureDeps },
): Promise<Record<string, unknown>> {
  let guard: Awaited<ReturnType<typeof startPublicNetworkGuard>> | null = null;
  let browser: any = null;
  let context: any = null;
  let page: any = null;
  let session: { dispose?: () => unknown } | null = null;
  let result: Record<string, unknown> | null = null;
  let cleanupTimedOut = false;
  const timeoutMs = Math.max(1000, Math.min(opts?.timeoutMs ?? LIVE_CAPTURE_TIMEOUT_MS, 120_000));
  const controller = new AbortController();
  const parentSignal = opts?.signal;
  const onParentAbort = (): void => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  deadline.unref?.();
  const stage = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
    withLiveTimeout(promise, Math.min(ms, timeoutMs), label, controller.signal);
  const lateCleanup = (promise: Promise<any>, cleanup: (value: any) => unknown): void => {
    void promise.then(
      (value) => {
        try {
          const pending = cleanup(value);
          if (pending && typeof (pending as Promise<unknown>).catch === "function") {
            (pending as Promise<unknown>).catch(() => undefined);
          }
        } catch {}
      },
      () => undefined,
    );
  };
  const stageWithLateCleanup = async <T>(
    promise: Promise<T>,
    ms: number,
    label: string,
    cleanup: (value: T) => unknown,
  ): Promise<T> => {
    try {
      return await stage(promise, ms, label);
    } catch (err) {
      lateCleanup(promise, cleanup);
      throw err;
    }
  };
  try {
    const startGuard = opts?.deps?.startGuard ?? startPublicNetworkGuard;
    const guardPromise = Promise.resolve().then(() => startGuard(url));
    guard = await stageWithLateCleanup(guardPromise, 10_000, "network guard", (lateGuard: any) => {
      if (lateGuard && !("error" in lateGuard) && typeof lateGuard.close === "function") {
        return lateGuard.close();
      }
      return undefined;
    });
    if ("error" in guard) {
      result = { url: redactUrl(url), ok: false, error: sanitizeLiveError(guard.error) };
      return result;
    }
    const loadPlaywright = opts?.deps?.loadPlaywright ?? (() => import("playwright" as string));
    const playwrightPromise = Promise.resolve().then(() => loadPlaywright());
    const loaded = await stageWithLateCleanup(playwrightPromise, 10_000, "playwright import", () => undefined);
    const chromium = loaded?.chromium ?? loaded?.default?.chromium;
    if (!chromium) throw new Error("playwright chromium unavailable");
    const launchPromise = Promise.resolve().then(() =>
      chromium.launch({
        headless: true,
        proxy: { server: guard!.proxyUrl, bypass: "<-loopback>" },
      }),
    );
    browser = await stageWithLateCleanup(launchPromise, 15_000, "browser launch", (lateBrowser: any) =>
      lateBrowser?.close?.(),
    );
    const contextPromise = Promise.resolve().then(() =>
      browser.newContext({
        viewport: { width: MOTION_BENCH_VIEWPORT.width, height: MOTION_BENCH_VIEWPORT.height },
      }),
    );
    context = await stageWithLateCleanup(contextPromise, 10_000, "browser context", (lateContext: any) =>
      lateContext?.close?.(),
    );
    const pagePromise = Promise.resolve().then(() => context.newPage());
    page = await stageWithLateCleanup(pagePromise, 10_000, "page", (latePage: any) => latePage?.close?.());
    const sessionPromise = Promise.resolve().then(() => installMotionRecorder(page, { cdp: true }));
    session = await stageWithLateCleanup(
      sessionPromise,
      10_000,
      "recorder install",
      (lateSession: any) => lateSession?.dispose?.(),
    );
    const activeSession = session as any;
    await stage(
      Promise.resolve().then(() => page.goto(url, { waitUntil: "load", timeout: 30_000 })),
      31_000,
      "navigation",
    );
    await stage(Promise.resolve().then(() => page.waitForTimeout(500)), 2000, "settle");
    const scroll = await stage(
      Promise.resolve().then(() => captureScrollEvidence(page, { recorder: activeSession })),
      20_000,
      "scroll evidence",
    );
    const runtime = await stage(
      Promise.resolve().then(() => activeSession.read()),
      5000,
      "recorder read",
    );
    const built = buildMotionEvidenceGraph({
      scroll,
      runtime,
      cdp: activeSession.cdp?.events ?? [],
    });
    result = {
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
    return result;
  } catch (err) {
    result = { url: redactUrl(url), ok: false, error: sanitizeLiveError(err) };
    return result;
  } finally {
    clearTimeout(deadline);
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    const cleanup = async (fn: () => any, ms = LIVE_CLEANUP_TIMEOUT_MS): Promise<void> => {
      const ok = await runBoundedLiveCleanup(fn, ms);
      if (!ok) cleanupTimedOut = true;
    };
    try {
      if (session && typeof session.dispose === "function") {
        await cleanup(() => session!.dispose!(), 1200);
      }
    } catch {}
    try {
      if (page && typeof page.close === "function") {
        await cleanup(() => page.close());
      }
    } catch {}
    try {
      if (context && typeof context.close === "function") {
        await cleanup(() => context.close());
      }
    } catch {}
    try {
      if (browser && typeof browser.close === "function") {
        await cleanup(() => browser.close(), 2000);
      }
    } catch {}
    try {
      if (guard && !("error" in guard) && typeof guard.close === "function") {
        await cleanup(() => guard!.close());
      }
    } catch {}
    if (cleanupTimedOut && result) {
      const message = "cleanup timed out; resources closed best-effort";
      if (result.ok === true) {
        result.limitations = retainCleanupLimitation(result.limitations, message, 10);
        result.truncated = true;
      } else if (typeof result.error === "string") {
        result.error = appendCleanupMessage(sanitizeLiveError(result.error), message, 500);
      }
    }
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
  const denominators = aggregateDenominators(results);
  const fixtureFailures: FixtureFailure[] = results.flatMap((result) =>
    result.failures.map((message) => ({ fixture: result.fixture, message })),
  );
  const gate = gateBenchMetrics(metrics, fixtureFailures);
  const thresholds = {
    passed: gate.passed,
    failures: gate.failures.map((failure) => ({
      ...failure,
      fixtures: findOffendingFixtureIds(results, failure),
    })),
    fixtureFailures: gate.fixtureFailures,
  };
  const baseline = readBaselineMetrics();
  let live: unknown[] | undefined;
  if (opts?.liveUrls && opts.liveUrls.length > 0) {
    live = [];
    for (const url of opts.liveUrls) {
      if (opts?.signal?.aborted) throw new Error("motion benchmark aborted");
      live.push(
        await captureLiveUrl(url, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
        }),
      );
    }
  }
  return {
    schemaVersion: 1,
    mode,
    generatedAt: new Date().toISOString(),
    ref: resolveRef(),
    fixtures: results,
    metrics,
    denominators,
    thresholds,
    ...(baseline ? { baseline } : {}),
    ...(live ? { live } : {}),
  };
}

export function findOffendingFixtureIds(
  results: Pick<BenchFixtureResult, "fixture" | "metrics">[],
  failure: ThresholdFailure,
): string[] {
  const ids: string[] = [];
  for (const result of results) {
    const raw = result.metrics[failure.metric];
    const hasKey = Object.prototype.hasOwnProperty.call(result.metrics, failure.metric);
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      if (hasKey && failure.actual === null) ids.push(result.fixture);
      continue;
    }
    if (failure.direction === "max") {
      if (raw > failure.threshold) ids.push(result.fixture);
      continue;
    }
    if (raw < failure.threshold) {
      ids.push(result.fixture);
      continue;
    }
    const samples = (result as any).__aggregation?.samples?.[failure.metric];
    if (
      Array.isArray(samples) &&
      failure.actual === null &&
      samples.some((sample: unknown) =>
        typeof sample === "number" && Number.isFinite(sample) && sample < failure.threshold,
      )
    ) {
      ids.push(result.fixture);
    }
  }
  return uniqueStrings(ids);
}
