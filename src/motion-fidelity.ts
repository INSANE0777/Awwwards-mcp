// Motion-fidelity comparator and aligned verify_build runner.
// Pure comparison functions never throw and keep unmeasured evidence null.
// The runner is evidence-only: it captures reference/build with matched
// viewport/scroll/time checkpoints, compares the resulting evidence graphs and
// bounded filmstrip frames, and degrades every failure to an inconclusive
// result instead of throwing. Playwright stays a lazily-imported dependency.
import { createHash, randomUUID } from "node:crypto";
import { CAPTURE_INSTALL_HINT } from "./capture.js";
import { diffRgbaYiq } from "./fidelity.js";
import {
  MOTION_EVIDENCE_LIMITS,
  MOTION_VISUAL_SIGNATURE_MAX_VALUES,
  MOTION_VISUAL_SIGNATURE_MIN_VALUES,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
  type MotionEvidenceGraph,
  type MotionInteraction,
} from "./motion-evidence.js";
import { buildMotionEvidenceGraph } from "./motion-graph.js";
import { captureMacroMotion, type FilmstripFrame } from "./motion-macro.js";
import { installMotionRecorder } from "./motion-recorder.js";
import type { ScrollEvidenceRaw } from "./motion-scroll.js";
import { sampleEasing } from "./motion-curves.js";
import { installSnippetShims, type WaitStrategy } from "./structure.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

export interface MotionFidelityOptions {
  referenceUrl: string;
  buildUrl: string;
  viewport?: ViewportName;
  waitStrategy?: WaitStrategy;
  loader?: () => Promise<any>;
  proxyServer?: string;
  timeoutMs?: number;
  includePixels?: boolean;
  signal?: AbortSignal;
}

export interface MotionFidelityTrajectory {
  rms: number | null;
  max: number | null;
  velocityCorrelation: number | null;
  score: number | null;
}

export interface MotionFidelityVisualTrackMetrics {
  matched: number;
  missing: number;
  extra: number;
  rendererMatches: number | null;
  frameSimilarity: number | null;
  maxFrameDelta: number | null;
}

export interface MotionFidelityTextAnimationMetrics {
  matched: number;
  missing: number;
  extra: number;
  kindMatches: number | null;
  finalMatches: number | null;
  sequenceSimilarity: number | null;
}

export interface MotionFidelitySceneMetrics {
  matched: number;
  missing: number;
  extra: number;
  labelMatches: number | null;
  timingDeltaMs: number | null;
  timingDeltaPx: number | null;
}

export interface MotionFidelityMetrics {
  triggerRange: { meanPx: number | null; maxPx: number | null; score: number | null };
  trajectory: MotionFidelityTrajectory;
  timing: { durationMs: number | null; easingRms: number | null; score: number | null };
  placement: {
    precision: number | null;
    recall: number | null;
    missing: number;
    extra: number;
    pinMatches: boolean | null;
    snapMatches: boolean | null;
  };
  interactions: { stateScore: number | null; reverseRecall: number | null };
  visual: {
    frameSimilarity: number | null;
    changedPixelFraction: number | null;
    componentDeltaPx: number | null;
  } | null;
  visualTracks?: MotionFidelityVisualTrackMetrics | null;
  textAnimations?: MotionFidelityTextAnimationMetrics | null;
  scenes?: MotionFidelitySceneMetrics | null;
}

export type MotionFidelityDeltaKind =
  | "missing-track"
  | "extra-track"
  | "trigger-range"
  | "trajectory"
  | "duration"
  | "easing"
  | "keyframe"
  | "stagger"
  | "pin"
  | "snap"
  | "interaction-state"
  | "visual-frame"
  | "visual-track"
  | "text-animation"
  | "scene";

export interface MotionFidelityDelta {
  kind: MotionFidelityDeltaKind;
  selector: string | null;
  severity: number;
  reference: string | number | null;
  build: string | number | null;
  detail: string;
}

export interface MotionFidelityResult {
  status: "comparable" | "inconclusive";
  metrics: MotionFidelityMetrics;
  deltas: MotionFidelityDelta[];
  aligned: {
    scrollSamples: number;
    timeSamples: number;
    interactionSteps: number;
    viewport: string;
  };
  limitations: string[];
  error?: string;
}

export type VerifyMotionFidelityFn = (args: MotionFidelityOptions) => Promise<MotionFidelityResult>;

const MAX_DELTAS = 25;
const TRAJECTORY_SAMPLES = 33;
const DETAIL_LIMIT = 300;
const MAX_LIMITATIONS = MOTION_EVIDENCE_LIMITS.maxLimitations;
const MAX_SELECTOR_CHARS = MOTION_EVIDENCE_LIMITS.maxSelectorChars;

const clamp01 = (n: number): number => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
const clampSigned01 = (n: number): number => {
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(1, n));
};
const MAX_NORMALIZED_ERROR = 1e6;
const clampFinite = (n: number, min: number, max: number): number => {
  if (Number.isNaN(n)) return 0;
  if (n === Infinity) return max;
  if (n === -Infinity) return min;
  return Math.min(max, Math.max(min, n));
};
// Finite abs difference: overflow to Infinity is clamped to a finite cap so
// public metrics/scores stay finite for extreme-but-finite inputs.
const boundedDiff = (a: number, b: number, cap = MAX_NORMALIZED_ERROR): number => {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const diff = a - b;
  if (!Number.isFinite(diff)) return cap;
  const abs = Math.abs(diff);
  return abs > cap ? cap : abs;
};
const safeSubtract = (a: number, b: number): number => {
  const diff = a - b;
  if (Number.isFinite(diff)) return diff;
  if (a === b) return 0;
  return a > b ? Number.MAX_VALUE : -Number.MAX_VALUE;
};
const roundTo = (n: number, digits = 4): number => {
  const f = 10 ** digits;
  const finite = Number.isFinite(n) ? n : 0;
  if (Math.abs(finite) > 1e15) return Object.is(finite, -0) ? 0 : finite;
  const out = Math.round(finite * f) / f;
  return Object.is(out, -0) ? 0 : out;
};
const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};
const finiteOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const obj = (value: unknown): Record<string, any> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const mean = (values: number[]): number | null => {
  let count = 0;
  let avg = 0;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    count++;
    avg += (value - avg) / count;
  }
  return count > 0 && Number.isFinite(avg) ? avg : null;
};
const maxFinite = (values: number[]): number | null => {
  let max: number | null = null;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (max === null || value > max) max = value;
  }
  return max;
};

const emptyMetrics = (): MotionFidelityMetrics => ({
  triggerRange: { meanPx: null, maxPx: null, score: null },
  trajectory: { rms: null, max: null, velocityCorrelation: null, score: null },
  timing: { durationMs: null, easingRms: null, score: null },
  placement: {
    precision: null,
    recall: null,
    missing: 0,
    extra: 0,
    pinMatches: null,
    snapMatches: null,
  },
  interactions: { stateScore: null, reverseRecall: null },
  visual: null,
  visualTracks: null,
  textAnimations: null,
  scenes: null,
});

export function sanitizeMotionFidelityReason(value: unknown): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return redactMotionText(text, 500);
}

const safeLabel = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const out = redactMotionLabel(value, MAX_SELECTOR_CHARS).trim();
  return out ? out : null;
};

const safeDetail = (value: unknown): string =>
  redactMotionText(value, DETAIL_LIMIT) || "difference detected";

// ---- delta normalization / ordering ---------------------------------------

interface RawDelta {
  kind: MotionFidelityDeltaKind;
  selector: string | null;
  severity: number;
  reference: string | number | null;
  build: string | number | null;
  detail: string;
}

const normalizeDeltaValue = (value: unknown): string | number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? roundTo(value, 4) : null;
  const text = redactMotionText(String(value), 160);
  return text ? text : null;
};

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface FinalizedDeltas {
  deltas: MotionFidelityDelta[];
  allDeltas: MotionFidelityDelta[];
  cap: number;
  total: number;
  truncated: boolean;
}

function finalizeDeltasDetailed(raw: RawDelta[], maxDeltas?: unknown): FinalizedDeltas {
  const cap = clampInt(maxDeltas, 1, MAX_DELTAS, MAX_DELTAS);
  const clean: MotionFidelityDelta[] = [];
  for (const delta of raw) {
    const selector = safeLabel(delta.selector);
    clean.push({
      kind: delta.kind,
      selector,
      severity: roundTo(clamp01(delta.severity), 6),
      reference: normalizeDeltaValue(delta.reference),
      build: normalizeDeltaValue(delta.build),
      detail: safeDetail(delta.detail),
    });
  }
  clean.sort((a, b) => {
    if (b.severity !== a.severity) return b.severity - a.severity;
    const kind = cmpStr(a.kind, b.kind);
    if (kind !== 0) return kind;
    const sel = cmpStr(a.selector ?? "", b.selector ?? "");
    if (sel !== 0) return sel;
    const ref = cmpStr(String(a.reference ?? ""), String(b.reference ?? ""));
    if (ref !== 0) return ref;
    const build = cmpStr(String(a.build ?? ""), String(b.build ?? ""));
    if (build !== 0) return build;
    return cmpStr(a.detail, b.detail);
  });
  return {
    deltas: clean.slice(0, cap),
    allDeltas: clean,
    cap,
    total: clean.length,
    truncated: clean.length > cap,
  };
}

// ---- channel resampling + trajectory --------------------------------------

interface CurveKeyframe {
  offset: number;
  value: number | string;
}

const numericValue = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
};

function channelKeyframes(channel: unknown): CurveKeyframe[] {
  const rec = obj(channel);
  const frames = listOf(rec?.keyframes);
  const out: CurveKeyframe[] = [];
  for (const raw of frames) {
    const kf = obj(raw);
    if (!kf) continue;
    const offset = finiteOrNull(kf.offset);
    if (offset === null) continue;
    if (typeof kf.value === "number" && Number.isFinite(kf.value)) {
      out.push({ offset: clamp01(offset), value: kf.value });
    } else if (typeof kf.value === "string") {
      out.push({ offset: clamp01(offset), value: kf.value });
    }
  }
  out.sort((a, b) => a.offset - b.offset);
  return out;
}

function sampleNumericCurve(keyframes: CurveKeyframe[], t: number): number {
  if (keyframes.length === 0) return 0;
  const at = (kf: CurveKeyframe): number => numericValue(kf.value) ?? 0;
  if (t <= keyframes[0]!.offset) return at(keyframes[0]!);
  const last = keyframes[keyframes.length - 1]!;
  if (t >= last.offset) return at(last);
  for (let i = 1; i < keyframes.length; i++) {
    const a = keyframes[i - 1]!;
    const b = keyframes[i]!;
    if (t <= b.offset) {
      const span = b.offset - a.offset;
      if (span <= 1e-12) return at(b);
      const u = (t - a.offset) / span;
      // Weighted sum avoids overflow when values are opposite extreme finite numbers.
      return at(a) * (1 - u) + at(b) * u;
    }
  }
  return at(last);
}

function sampleNearestCurve(keyframes: CurveKeyframe[], t: number): string {
  if (keyframes.length === 0) return "";
  let best = keyframes[0]!;
  let bestDist = Math.abs(best.offset - t);
  for (let i = 1; i < keyframes.length; i++) {
    const kf = keyframes[i]!;
    const dist = Math.abs(kf.offset - t);
    if (dist < bestDist) {
      best = kf;
      bestDist = dist;
    }
  }
  return String(best.value);
}

function velocityCorrelation(a: number[], b: number[]): number | null {
  if (a.length < 3 || b.length < 3) return null;
  const rawA: number[] = [];
  const rawB: number[] = [];
  const n = Math.min(a.length, b.length);
  for (let i = 1; i < n; i++) {
    rawA.push(safeSubtract(a[i]!, a[i - 1]!));
    rawB.push(safeSubtract(b[i]!, b[i - 1]!));
  }
  if (rawA.length < 2) return null;
  let maxMag = 0;
  for (let i = 0; i < rawA.length; i++) {
    const ma = Math.abs(rawA[i]!);
    const mb = Math.abs(rawB[i]!);
    if (Number.isFinite(ma) && ma > maxMag) maxMag = ma;
    if (Number.isFinite(mb) && mb > maxMag) maxMag = mb;
  }
  const scale = maxMag > 0 && Number.isFinite(maxMag) ? maxMag : 1;
  const va = rawA.map((v) => (Number.isFinite(v) ? v / scale : v > 0 ? 1 : -1));
  const vb = rawB.map((v) => (Number.isFinite(v) ? v / scale : v > 0 ? 1 : -1));
  const eps = 1e-9;
  const constant = (arr: number[]): boolean => {
    const first = arr[0]!;
    return arr.every((v) => Math.abs(v - first) <= eps);
  };
  const ca = constant(va);
  const cb = constant(vb);
  if (ca && cb) {
    const a0 = va[0]!;
    const b0 = vb[0]!;
    const zeroA = Math.abs(a0) <= eps;
    const zeroB = Math.abs(b0) <= eps;
    if (zeroA && zeroB) return 1;
    if (zeroA || zeroB) return 0;
    const sameSign = Math.sign(a0) === Math.sign(b0);
    const tol = Math.max(eps, 1e-6 * Math.max(1, Math.abs(a0), Math.abs(b0)));
    if (Math.abs(Math.abs(a0) - Math.abs(b0)) <= tol) return sameSign ? 1 : -1;
    return 0;
  }
  if (ca || cb) return 0;
  let nonzero = 0;
  for (let i = 0; i < va.length; i++) {
    if (Math.abs(va[i]!) > eps || Math.abs(vb[i]!) > eps) nonzero++;
  }
  if (nonzero < 2) return null;
  const meanA = va.reduce((s, v) => s + v, 0) / va.length;
  const meanB = vb.reduce((s, v) => s + v, 0) / vb.length;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < va.length; i++) {
    const da = va[i]! - meanA;
    const db = vb[i]! - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA <= eps || varB <= eps) return 0;
  const corr = cov / Math.sqrt(varA * varB);
  return Number.isFinite(corr) ? clampSigned01(corr) : 0;
}

interface TrajectoryDelta {
  rms: number;
  max: number;
  velocityCorrelation: number | null;
  refSpan: number;
  buildSpan: number;
}

function compareChannelTrajectory(
  refKeyframes: CurveKeyframe[],
  buildKeyframes: CurveKeyframe[],
): TrajectoryDelta | null {
  if (refKeyframes.length === 0 || buildKeyframes.length === 0) return null;
  const numeric =
    refKeyframes.every((kf) => numericValue(kf.value) !== null) &&
    buildKeyframes.every((kf) => numericValue(kf.value) !== null);
  const offsets = Array.from({ length: TRAJECTORY_SAMPLES }, (_, i) => i / (TRAJECTORY_SAMPLES - 1));
  if (!numeric) {
    let mismatches = 0;
    for (const t of offsets) {
      if (sampleNearestCurve(refKeyframes, t) !== sampleNearestCurve(buildKeyframes, t)) {
        mismatches++;
      }
    }
    const rms = Math.sqrt(mismatches / offsets.length);
    return {
      rms: rms < 1e-9 ? 0 : rms,
      max: mismatches > 0 ? 1 : 0,
      velocityCorrelation: null,
      refSpan: 1,
      buildSpan: 1,
    };
  }
  const refValues = offsets.map((t) => sampleNumericCurve(refKeyframes, t));
  const buildValues = offsets.map((t) => sampleNumericCurve(buildKeyframes, t));
  const refMin = Math.min(...refValues);
  const refMax = Math.max(...refValues);
  const buildMin = Math.min(...buildValues);
  const buildMax = Math.max(...buildValues);
  const rawRefSpan = refMax - refMin;
  const scale = Number.isFinite(rawRefSpan) && rawRefSpan > 1e-12 ? rawRefSpan : 1;
  let sqSum = 0;
  let maxAbs = 0;
  for (let i = 0; i < offsets.length; i++) {
    const r = refValues[i]! / scale;
    const b = buildValues[i]! / scale;
    const diff = clampFinite(
      Number.isFinite(r) && Number.isFinite(b) ? r - b : r > b ? Infinity : -Infinity,
      -MAX_NORMALIZED_ERROR,
      MAX_NORMALIZED_ERROR,
    );
    sqSum += diff * diff;
    const abs = Math.abs(diff);
    if (abs > maxAbs) maxAbs = abs;
  }
  let rms = Math.sqrt(sqSum / offsets.length);
  if (!Number.isFinite(rms)) rms = MAX_NORMALIZED_ERROR;
  if (rms < 1e-9) rms = 0;
  if (!Number.isFinite(maxAbs)) maxAbs = MAX_NORMALIZED_ERROR;
  if (maxAbs < 1e-9) maxAbs = 0;
  return {
    rms,
    max: maxAbs,
    velocityCorrelation: velocityCorrelation(refValues, buildValues),
    refSpan: boundedDiff(refMax, refMin),
    buildSpan: boundedDiff(buildMax, buildMin),
  };
}

// ---- timing / easing -------------------------------------------------------

const easingSpec = (timing: unknown): string | null => {
  const rec = obj(timing);
  const easing = obj(rec?.easing);
  if (!easing) return null;
  if (easing.source === "unknown" || easing.source === "default") return null;
  if (typeof easing.normalized === "string" && easing.normalized.trim()) {
    return easing.normalized.trim();
  }
  if (typeof easing.raw === "string" && easing.raw.trim()) return easing.raw.trim();
  return null;
};

const easingRms = (refSpec: string, buildSpec: string): number | null => {
  if (refSpec === buildSpec) return 0;
  const a = sampleEasing(refSpec, TRAJECTORY_SAMPLES);
  const b = sampleEasing(buildSpec, TRAJECTORY_SAMPLES);
  if (!a || !b) return null;
  let sum = 0;
  const n = Math.min(a.length, b.length);
  if (n === 0) return null;
  for (let i = 0; i < n; i++) {
    const diff = a[i]! - b[i]!;
    if (Number.isFinite(diff)) sum += diff * diff;
  }
  const out = Math.sqrt(sum / n);
  return Number.isFinite(out) ? out : null;
};

function compareTiming(
  refTiming: unknown,
  buildTiming: unknown,
  selector: string | null,
  durationErrors: number[],
  easingErrors: number[],
  rawDeltas: RawDelta[],
): void {
  const refRec = obj(refTiming);
  const buildRec = obj(buildTiming);
  const refDuration = finiteOrNull(refRec?.durationMs);
  const buildDuration = finiteOrNull(buildRec?.durationMs);
  if (refDuration !== null && buildDuration !== null) {
    const diff = boundedDiff(refDuration, buildDuration, 1e6);
    durationErrors.push(diff);
    if (diff > 0.5) {
      rawDeltas.push({
        kind: "duration",
        selector,
        severity: clamp01(diff / 500),
        reference: refDuration,
        build: buildDuration,
        detail: `duration differs by ${roundTo(diff, 2)}ms (reference ${roundTo(refDuration, 2)}ms, build ${roundTo(buildDuration, 2)}ms)`,
      });
    }
  } else if (refDuration !== null || buildDuration !== null) {
    rawDeltas.push({
      kind: "duration",
      selector,
      severity: 0.4,
      reference: refDuration,
      build: buildDuration,
      detail:
        buildDuration === null
          ? "duration unmeasured on the build side"
          : "duration unmeasured on the reference side",
    });
  }

  const refEasing = easingSpec(refRec);
  const buildEasing = easingSpec(buildRec);
  if (refEasing !== null && buildEasing !== null) {
    const rms = easingRms(refEasing, buildEasing);
    if (rms !== null) {
      easingErrors.push(rms);
      if (rms > 1e-6) {
        rawDeltas.push({
          kind: "easing",
          selector,
          severity: clamp01(rms * 5),
          reference: refEasing,
          build: buildEasing,
          detail: `easing curves differ (normalized RMS ${roundTo(rms, 4)})`,
        });
      }
    }
  } else if (refEasing !== null || buildEasing !== null) {
    rawDeltas.push({
      kind: "easing",
      selector,
      severity: 0.4,
      reference: refEasing,
      build: buildEasing,
      detail:
        buildEasing === null
          ? "easing unmeasured on the build side"
          : "easing unmeasured on the reference side",
    });
  }
}

function compareStagger(
  refItem: any,
  buildItem: any,
  selector: string | null,
  rawDeltas: RawDelta[],
): void {
  const groupOf = (item: any): string | null => {
    const g = obj(item)?.staggerGroup;
    return typeof g === "string" && g.trim() ? g : null;
  };
  const refGroup = groupOf(refItem);
  const buildGroup = groupOf(buildItem);
  if (refGroup !== buildGroup) {
    rawDeltas.push({
      kind: "stagger",
      selector,
      severity: 0.5,
      reference: refGroup,
      build: buildGroup,
      detail: `stagger group differs (reference ${refGroup ?? "none"}, build ${buildGroup ?? "none"})`,
    });
  }
  const refMs = finiteOrNull(obj(obj(refItem)?.timing)?.staggerMs);
  const buildMs = finiteOrNull(obj(obj(buildItem)?.timing)?.staggerMs);
  if (refMs !== null && buildMs !== null) {
    const diff = boundedDiff(refMs, buildMs, 1e6);
    if (diff > 0.5) {
      rawDeltas.push({
        kind: "stagger",
        selector,
        severity: clamp01(diff / 100),
        reference: refMs,
        build: buildMs,
        detail: `stagger timing differs by ${roundTo(diff, 2)}ms`,
      });
    }
  } else if ((refMs !== null) !== (buildMs !== null)) {
    rawDeltas.push({
      kind: "stagger",
      selector,
      severity: 0.3,
      reference: refMs,
      build: buildMs,
      detail: "stagger timing unmeasured on one side",
    });
  }
  const refIndex = finiteOrNull(obj(refItem)?.staggerIndex);
  const buildIndex = finiteOrNull(obj(buildItem)?.staggerIndex);
  if (refIndex !== null && buildIndex !== null && refIndex !== buildIndex) {
    rawDeltas.push({
      kind: "stagger",
      selector,
      severity: 0.4,
      reference: refIndex,
      build: buildIndex,
      detail: `stagger index differs (${refIndex} vs ${buildIndex})`,
    });
  }
}

// ---- pin / snap ------------------------------------------------------------

const snapOf = (range: any): { points: number[]; direction: string | null; delayMs: number | null } | null => {
  const snap = obj(range?.snap);
  if (!snap) return null;
  const points = listOf(snap.points).filter(
    (p): p is number => typeof p === "number" && Number.isFinite(p),
  );
  return {
    points,
    direction: typeof snap.direction === "string" ? snap.direction : null,
    delayMs: finiteOrNull(snap.delayMs),
  };
};

function snapMatches(refSnap: any, buildSnap: any): boolean {
  const a = obj(refSnap);
  const b = obj(buildSnap);
  if (!a && !b) return true;
  if (!a || !b) return false;
  const pa = listOf(a.points).filter(
    (p): p is number => typeof p === "number" && Number.isFinite(p),
  );
  const pb = listOf(b.points).filter(
    (p): p is number => typeof p === "number" && Number.isFinite(p),
  );
  if (pa.length !== pb.length) return false;
  for (let i = 0; i < pa.length; i++) {
    const tol = Math.max(1e-6, 0.05 * Math.max(1, Math.abs(pa[i]!), Math.abs(pb[i]!)));
    if (Math.abs(pa[i]! - pb[i]!) > tol) return false;
  }
  const dirA = typeof a.direction === "string" ? a.direction : null;
  const dirB = typeof b.direction === "string" ? b.direction : null;
  if (dirA !== null && dirB !== null && dirA !== dirB) return false;
  const delayA = finiteOrNull(a.delayMs);
  const delayB = finiteOrNull(b.delayMs);
  if (delayA !== null && delayB !== null && Math.abs(delayA - delayB) > 50) return false;
  return true;
}

const snapSummary = (snap: any): string | null => {
  const s = snapOf({ snap });
  if (!s) return null;
  return s.points.length > 0 ? s.points.join(",") : "snap";
};

// ---- interaction comparison -----------------------------------------------

const interactionKey = (interaction: any): string =>
  [
    typeof interaction?.triggerSelector === "string" ? interaction.triggerSelector : "",
    typeof interaction?.action === "string" ? interaction.action : "",
    typeof interaction?.targetSelector === "string" ? interaction.targetSelector : "",
    typeof interaction?.pseudo === "string" ? interaction.pseudo : "",
  ].join("|");

const normalizeTokenValue = (value: unknown): string => {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return text.length > 160 ? text.slice(0, 160) : text;
};

// Value-level state signature: includes every state's style/attr values (so
// settled values such as opacity 0.5 vs 0.9 differ) plus channel summaries.
function interactionStateTokens(interaction: any): Set<string> {
  const set = new Set<string>();
  const states = listOf(interaction?.states)
    .map(obj)
    .filter((s): s is Record<string, any> => s !== null);
  for (let i = 0; i < states.length; i++) {
    const state = states[i]!;
    const name =
      typeof state.name === "string" && state.name.trim()
        ? state.name.trim()
        : `state-${i}`;
    set.add(`state:${name}`);
    const styles = obj(state.styles) ?? {};
    for (const key of Object.keys(styles).sort()) {
      set.add(`style:${name}:${key}=${normalizeTokenValue(styles[key])}`);
    }
    const attrs = obj(state.attrs) ?? {};
    for (const key of Object.keys(attrs).sort()) {
      set.add(`attr:${name}:${key}=${normalizeTokenValue(attrs[key])}`);
    }
  }
  for (const rawChannel of listOf(interaction?.channels)) {
    const channel = obj(rawChannel);
    if (!channel || typeof channel.property !== "string" || !channel.property.trim()) {
      continue;
    }
    const kfs = channelKeyframes(channel);
    const last = kfs.length > 0 ? kfs[kfs.length - 1]! : null;
    const tail = last ? `${last.offset}:${normalizeTokenValue(last.value)}` : "";
    set.add(`channel:${channel.property}:${kfs.length}:${tail}`);
  }
  return set;
}

const setJaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter++;
  return inter / (a.size + b.size - inter);
};

const normTextToken = (value: unknown): string =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();

const lcsLength = (a: string[], b: string[]): number => {
  if (a.length === 0 || b.length === 0) return 0;
  const width = b.length;
  let prev = new Array<number>(width + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(width + 1).fill(0);
    for (let j = 1; j <= width; j++) {
      cur[j] =
        a[i - 1] === b[j - 1]
          ? prev[j - 1]! + 1
          : Math.max(prev[j]!, cur[j - 1]!);
    }
    prev = cur;
  }
  return prev[width]!;
};

const textSequenceSimilarity = (refRaw: unknown, buildRaw: unknown): number | null => {
  const collect = (raw: unknown): string[] =>
    listOf(raw)
      .map(obj)
      .filter((s): s is Record<string, any> => s !== null)
      .map((s) => normTextToken(s.text));
  const refSeq = collect(refRaw);
  const buildSeq = collect(buildRaw);
  if (refSeq.length === 0 && buildSeq.length === 0) return null;
  if (refSeq.length === 0 || buildSeq.length === 0) return 0;
  const maxLen = Math.max(refSeq.length, buildSeq.length);
  return clamp01(lcsLength(refSeq, buildSeq) / Math.max(1, maxLen));
};

const visualFrameSignature = (frame: Record<string, any>): number[] | null => {
  const raw = Array.isArray(frame.signature)
    ? frame.signature
    : Array.isArray(frame.frameSignature)
      ? frame.frameSignature
      : [];
  if (raw.length < MOTION_VISUAL_SIGNATURE_MIN_VALUES) return null;
  const out = raw
    .slice(0, MOTION_VISUAL_SIGNATURE_MAX_VALUES)
    .map((v) => {
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    });
  return out.length >= MOTION_VISUAL_SIGNATURE_MIN_VALUES ? out : null;
};

function compareVisualTrackFrames(
  refRaw: unknown,
  buildRaw: unknown,
  selector: string,
  rawDeltas: RawDelta[],
  limitations: string[],
): { similarity: number | null; maxMeanDelta: number | null } {
  const refFrames = capFrameList(listOf(refRaw), MOTION_EVIDENCE_LIMITS.maxVisualFrames).filter(
    (f) => finiteOrNull(f.atMs) !== null,
  );
  const buildFrames = capFrameList(listOf(buildRaw), MOTION_EVIDENCE_LIMITS.maxVisualFrames).filter(
    (f) => finiteOrNull(f.atMs) !== null,
  );
  const limitationLabel = safeLabel(selector) ?? "(selector)";
  if (refFrames.length === 0 && buildFrames.length === 0) {
    limitations.push(
      redactMotionText(
        `Visual track ${limitationLabel} has no captured frames on either side; frame deltas were not compared.`,
        MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
      ),
    );
    return { similarity: null, maxMeanDelta: null };
  }
  if (refFrames.length === 0 || buildFrames.length === 0) {
    rawDeltas.push({
      kind: "visual-track",
      selector: safeLabel(selector),
      severity: 0.6,
      reference: refFrames.length,
      build: buildFrames.length,
      detail: `visual track frames unavailable on the ${refFrames.length === 0 ? "reference" : "build"} side`,
    });
    limitations.push(
      redactMotionText(
        `Visual track ${limitationLabel} frames unavailable on the ${refFrames.length === 0 ? "reference" : "build"} side; frame deltas were not compared.`,
        MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
      ),
    );
    return { similarity: null, maxMeanDelta: null };
  }
  if (refFrames.length !== buildFrames.length) {
    rawDeltas.push({
      kind: "visual-track",
      selector: safeLabel(selector),
      severity: clamp01(Math.abs(refFrames.length - buildFrames.length) / Math.max(1, refFrames.length)),
      reference: refFrames.length,
      build: buildFrames.length,
      detail: `visual track frame count differs (${refFrames.length} vs ${buildFrames.length})`,
    });
  }
  const fractionOf = (frames: Record<string, any>[]): number[] => {
    const times = frames.map((f) => finiteOrNull(f.atMs) ?? 0);
    const min = Math.min(...times);
    const max = Math.max(...times);
    return times.map((t) => (max > min ? (t - min) / (max - min) : 0));
  };
  const refFractions = fractionOf(refFrames);
  const buildFractions = fractionOf(buildFrames);
  const usedBuild = new Set<number>();
  const similarities: number[] = [];
  let maxMeanDelta: number | null = null;
  let comparableFrames = 0;
  let hashComparable = 0;
  for (let i = 0; i < refFrames.length; i++) {
    let best = -1;
    let bestDist = Infinity;
    for (let j = 0; j < buildFrames.length; j++) {
      if (usedBuild.has(j)) continue;
      const dist = Math.abs(refFractions[i]! - buildFractions[j]!);
      if (best === -1 || dist < bestDist) {
        best = j;
        bestDist = dist;
      }
    }
    if (best === -1) continue;
    usedBuild.add(best);
    const refFrame = refFrames[i]!;
    const buildFrame = buildFrames[best]!;
    const refSig = visualFrameSignature(refFrame);
    const buildSig = visualFrameSignature(buildFrame);
    if (refSig && buildSig) {
      const length = Math.min(64, Math.max(refSig.length, buildSig.length));
      const a = resampleSignature(refSig, length);
      const b = resampleSignature(buildSig, length);
      let meanAbsDiff = 0;
      for (let k = 0; k < length; k++) {
        const diff = Math.abs(a[k]! - b[k]!);
        const bounded = Number.isFinite(diff) ? Math.min(diff, MAX_NORMALIZED_ERROR) : MAX_NORMALIZED_ERROR;
        meanAbsDiff += (bounded - meanAbsDiff) / (k + 1);
      }
      const sim = clamp01(1 - Math.min(1, Math.max(0, meanAbsDiff)));
      similarities.push(sim);
      comparableFrames++;
      if (sim < 0.999) {
        rawDeltas.push({
          kind: "visual-track",
          selector: safeLabel(selector),
          severity: clamp01(1 - sim),
          reference: roundTo(sim, 4),
          build: roundTo(1 - sim, 4),
          detail: `visual frame ${i} signature similarity ${roundTo(sim, 4)}`,
        });
      }
    } else {
      const refHash = typeof refFrame.shotHash === "string" ? refFrame.shotHash : "";
      const buildHash = typeof buildFrame.shotHash === "string" ? buildFrame.shotHash : "";
      if (refHash && buildHash) {
        hashComparable++;
        const same = refHash === buildHash;
        similarities.push(same ? 1 : 0);
        comparableFrames++;
        if (!same) {
          rawDeltas.push({
            kind: "visual-track",
            selector: safeLabel(selector),
            severity: 0.7,
            reference: refHash.slice(0, 64),
            build: buildHash.slice(0, 64),
            detail: `visual frame ${i} shot hash differs`,
          });
        }
      }
    }
    const refDelta = Math.max(0, finiteOrNull(refFrame.meanDelta) ?? 0);
    const buildDelta = Math.max(0, finiteOrNull(buildFrame.meanDelta) ?? 0);
    const deltaDiff = boundedDiff(refDelta, buildDelta, 1e6);
    if (maxMeanDelta === null || deltaDiff > maxMeanDelta) maxMeanDelta = deltaDiff;
    if (deltaDiff > 0.02) {
      rawDeltas.push({
        kind: "visual-track",
        selector: safeLabel(selector),
        severity: clamp01(deltaDiff * 5),
        reference: roundTo(refDelta, 4),
        build: roundTo(buildDelta, 4),
        detail: `visual frame ${i} mean delta differs (${roundTo(deltaDiff, 4)})`,
      });
    }
  }
  if (comparableFrames === 0) {
    limitations.push(
      redactMotionText(
        hashComparable === 0
          ? `Visual track ${limitationLabel} frames lack signatures and shot hashes; only meanDelta was compared.`
          : `Visual track ${limitationLabel} frames were not comparable.`,
        MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
      ),
    );
  }
  const similarity = mean(similarities);
  return {
    similarity: similarity === null ? null : roundTo(clamp01(similarity), 6),
    maxMeanDelta: maxMeanDelta === null ? null : roundTo(maxMeanDelta, 6),
  };
}

// ---- core comparator -------------------------------------------------------

function compareMotionEvidenceInner(
  refInput: MotionEvidenceGraph,
  buildInput: MotionEvidenceGraph,
  opts?: { maxDeltas?: number },
): MotionEvidenceComparisonDetail {
  const rawDeltas: RawDelta[] = [];
  const metrics = emptyMetrics();
  const limitations: string[] = [];

  const refTracks = listOf(obj(refInput)?.tracks)
    .map(obj)
    .filter((t): t is Record<string, any> => t !== null && typeof t.selector === "string");
  const buildTracks = listOf(obj(buildInput)?.tracks)
    .map(obj)
    .filter((t): t is Record<string, any> => t !== null && typeof t.selector === "string");
  const usedBuildTracks = new Set<number>();
  const matchedTracks: Array<{ ref: Record<string, any>; build: Record<string, any>; selector: string }> = [];

  for (const refTrack of refTracks) {
    const selector = refTrack.selector as string;
    let matchIndex = -1;
    for (let j = 0; j < buildTracks.length; j++) {
      if (!usedBuildTracks.has(j) && buildTracks[j]!.selector === selector) {
        matchIndex = j;
        break;
      }
    }
    if (matchIndex >= 0) {
      usedBuildTracks.add(matchIndex);
      matchedTracks.push({ ref: refTrack, build: buildTracks[matchIndex]!, selector });
    } else {
      const safe = safeLabel(selector);
      rawDeltas.push({
        kind: "missing-track",
        selector: safe,
        severity: 1,
        reference: safe ?? "track",
        build: null,
        detail: `track missing from build: ${safe ?? "(selector)"}`,
      });
    }
  }
  for (let j = 0; j < buildTracks.length; j++) {
    if (usedBuildTracks.has(j)) continue;
    const buildTrack = buildTracks[j]!;
    const safe = safeLabel(buildTrack.selector);
    rawDeltas.push({
      kind: "extra-track",
      selector: safe,
      severity: 0.6,
      reference: null,
      build: safe ?? "track",
      detail: `extra track in build: ${safe ?? "(selector)"}`,
    });
  }
  const missingTracks = refTracks.length - matchedTracks.length;
  const extraTracks = buildTracks.length - matchedTracks.length;
  metrics.placement.missing = missingTracks;
  metrics.placement.extra = extraTracks;
  if (refTracks.length === 0 && buildTracks.length === 0) {
    metrics.placement.precision = 1;
    metrics.placement.recall = 1;
  } else {
    metrics.placement.precision =
      buildTracks.length === 0 ? 0 : clamp01(matchedTracks.length / buildTracks.length);
    metrics.placement.recall =
      refTracks.length === 0 ? 1 : clamp01(matchedTracks.length / refTracks.length);
  }

  const durationErrors: number[] = [];
  const easingErrors: number[] = [];
  const trajectoryRmsValues: number[] = [];
  const trajectoryMaxValues: number[] = [];
  const velocityValues: number[] = [];

  for (const pair of matchedTracks) {
    const selector = pair.selector;
    const safe = safeLabel(selector);
    const refChannels = new Map<string, any>();
    const buildChannels = new Map<string, any>();
    for (const ch of listOf(pair.ref.channels)) {
      const rec = obj(ch);
      if (!rec || typeof rec.property !== "string" || !rec.property.trim()) continue;
      if (!refChannels.has(rec.property)) refChannels.set(rec.property, rec);
    }
    for (const ch of listOf(pair.build.channels)) {
      const rec = obj(ch);
      if (!rec || typeof rec.property !== "string" || !rec.property.trim()) continue;
      if (!buildChannels.has(rec.property)) buildChannels.set(rec.property, rec);
    }
    const properties = Array.from(new Set([...refChannels.keys(), ...buildChannels.keys()]));
    for (const property of properties) {
      const refCh = refChannels.get(property);
      const buildCh = buildChannels.get(property);
      if (refCh && !buildCh) {
        rawDeltas.push({
          kind: "trajectory",
          selector: safe,
          severity: 0.5,
          reference: property,
          build: null,
          detail: `channel ${property} missing from build on ${safe ?? "(selector)"}`,
        });
        continue;
      }
      if (!refCh && buildCh) {
        rawDeltas.push({
          kind: "trajectory",
          selector: safe,
          severity: 0.3,
          reference: null,
          build: property,
          detail: `extra channel ${property} in build on ${safe ?? "(selector)"}`,
        });
        continue;
      }
      const refKfs = channelKeyframes(refCh);
      const buildKfs = channelKeyframes(buildCh);
      if (refKfs.length !== buildKfs.length) {
        rawDeltas.push({
          kind: "keyframe",
          selector: safe,
          severity: clamp01(Math.abs(refKfs.length - buildKfs.length) / Math.max(1, refKfs.length)),
          reference: refKfs.length,
          build: buildKfs.length,
          detail: `${property} keyframe count differs (${refKfs.length} vs ${buildKfs.length})`,
        });
      } else if (refKfs.length > 0) {
        let offsetDiff = 0;
        for (let i = 0; i < refKfs.length; i++) {
          offsetDiff += Math.abs(refKfs[i]!.offset - buildKfs[i]!.offset);
        }
        offsetDiff /= refKfs.length;
        if (offsetDiff > 0.02) {
          const refMean = mean(refKfs.map((kf) => kf.offset)) ?? 0;
          const buildMean = mean(buildKfs.map((kf) => kf.offset)) ?? 0;
          rawDeltas.push({
            kind: "keyframe",
            selector: safe,
            severity: clamp01(offsetDiff * 5),
            reference: roundTo(refMean, 4),
            build: roundTo(buildMean, 4),
            detail: `${property} keyframe offsets differ (mean ${roundTo(offsetDiff, 4)})`,
          });
        }
      }
      const trajectory = compareChannelTrajectory(refKfs, buildKfs);
      if (!trajectory) continue;
      trajectoryRmsValues.push(trajectory.rms);
      trajectoryMaxValues.push(trajectory.max);
      if (trajectory.velocityCorrelation !== null) {
        velocityValues.push(trajectory.velocityCorrelation);
      }
      if (trajectory.rms > 1e-6) {
        rawDeltas.push({
          kind: "trajectory",
          selector: safe,
          severity: clamp01(trajectory.rms * 5),
          reference: roundTo(trajectory.refSpan, 4),
          build: roundTo(trajectory.buildSpan, 4),
          detail: `${property} trajectory differs (normalized RMS ${roundTo(trajectory.rms, 4)}, max ${roundTo(trajectory.max, 4)})`,
        });
      }
    }
    compareTiming(pair.ref.timing, pair.build.timing, safe, durationErrors, easingErrors, rawDeltas);
    compareStagger(pair.ref, pair.build, safe, rawDeltas);
  }

  metrics.trajectory.rms = mean(trajectoryRmsValues);
  metrics.trajectory.max = maxFinite(trajectoryMaxValues);
  metrics.trajectory.velocityCorrelation = mean(velocityValues);
  metrics.trajectory.score =
    metrics.trajectory.rms === null ? null : clamp01(1 - Math.min(1, metrics.trajectory.rms));

  // Triggers: pair by selector first, then range overlap; nearest pair wins.
  const refTriggers = listOf(obj(refInput)?.triggers)
    .map(obj)
    .filter((t): t is Record<string, any> => t !== null && typeof t.selector === "string");
  const buildTriggers = listOf(obj(buildInput)?.triggers)
    .map(obj)
    .filter((t): t is Record<string, any> => t !== null && typeof t.selector === "string");
  const rangeOf = (trigger: any): {
    start: number | null;
    end: number | null;
    pin: boolean;
    snap: any;
  } | null => {
    const range = obj(trigger?.range);
    if (!range) return null;
    return {
      start: finiteOrNull(range.startPx),
      end: finiteOrNull(range.endPx),
      pin: range.pin === true,
      snap: range.snap,
    };
  };
  const rangeDistance = (a: any, b: any): number => {
    const ra = rangeOf(a);
    const rb = rangeOf(b);
    if (!ra || !rb || ra.start === null || ra.end === null || rb.start === null || rb.end === null) {
      return 0;
    }
    return (
      boundedDiff(ra.start, rb.start, 1e6) +
      boundedDiff(ra.end, rb.end, 1e6)
    );
  };
  const usedBuildTriggers = new Set<number>();
  const matchedTriggers: Array<{ ref: Record<string, any>; build: Record<string, any>; selector: string }> = [];
  const rangeErrors: number[] = [];
  const refRangeSpans: number[] = [];
  let pinComparable = false;
  let pinAllMatch = true;
  let snapComparable = false;
  let snapAllMatch = true;

  for (const refTrigger of refTriggers) {
    const selector = refTrigger.selector as string;
    const candidates: number[] = [];
    for (let j = 0; j < buildTriggers.length; j++) {
      if (usedBuildTriggers.has(j)) continue;
      if (buildTriggers[j]!.selector === selector) candidates.push(j);
    }
    if (candidates.length === 0) {
      const refRange = rangeOf(refTrigger);
      if (refRange && refRange.start !== null && refRange.end !== null) {
        for (let j = 0; j < buildTriggers.length; j++) {
          if (usedBuildTriggers.has(j)) continue;
          const bRange = rangeOf(buildTriggers[j]!);
          if (!bRange || bRange.start === null || bRange.end === null) continue;
          const overlaps =
            Math.max(refRange.start, bRange.start) <= Math.min(refRange.end, bRange.end);
          if (overlaps) candidates.push(j);
        }
      }
    }
    let matchIndex = -1;
    let bestDistance = Infinity;
    for (const j of candidates) {
      const dist = rangeDistance(refTrigger, buildTriggers[j]!);
      if (matchIndex === -1 || dist < bestDistance) {
        matchIndex = j;
        bestDistance = dist;
      }
    }
    if (matchIndex === -1) {
      const safe = safeLabel(selector);
      const refRange = rangeOf(refTrigger);
      const refText =
        refRange && refRange.start !== null && refRange.end !== null
          ? `${roundTo(refRange.start, 2)}..${roundTo(refRange.end, 2)}`
          : refRange
            ? "unmeasured"
            : null;
      rawDeltas.push({
        kind: "trigger-range",
        selector: safe,
        severity: 0.8,
        reference: refText,
        build: null,
        detail: `trigger missing from build: ${safe ?? "(selector)"}`,
      });
      continue;
    }
    usedBuildTriggers.add(matchIndex);
    const buildTrigger = buildTriggers[matchIndex]!;
    matchedTriggers.push({ ref: refTrigger, build: buildTrigger, selector });
    const safe = safeLabel(selector);
    const refRange = rangeOf(refTrigger);
    const buildRange = rangeOf(buildTrigger);
    if (
      refRange &&
      buildRange &&
      refRange.start !== null &&
      refRange.end !== null &&
      buildRange.start !== null &&
      buildRange.end !== null
    ) {
      const startDiff = boundedDiff(refRange.start, buildRange.start, 1e6);
      const endDiff = boundedDiff(refRange.end, buildRange.end, 1e6);
      rangeErrors.push(startDiff, endDiff);
      refRangeSpans.push(boundedDiff(refRange.end, refRange.start, 1e6));
      if (startDiff > 0.5 || endDiff > 0.5) {
        rawDeltas.push({
          kind: "trigger-range",
          selector: safe,
          severity: clamp01(Math.max(startDiff, endDiff) / 500),
          reference: `${roundTo(refRange.start, 2)}..${roundTo(refRange.end, 2)}`,
          build: `${roundTo(buildRange.start, 2)}..${roundTo(buildRange.end, 2)}`,
          detail: `trigger range differs (start ${roundTo(startDiff, 2)}px, end ${roundTo(endDiff, 2)}px)`,
        });
      }
    } else if (
      (refRange && refRange.start !== null && refRange.end !== null) ||
      (buildRange && buildRange.start !== null && buildRange.end !== null)
    ) {
      const refText =
        refRange && refRange.start !== null && refRange.end !== null
          ? `${roundTo(refRange.start, 2)}..${roundTo(refRange.end, 2)}`
          : null;
      const buildText =
        buildRange && buildRange.start !== null && buildRange.end !== null
          ? `${roundTo(buildRange.start, 2)}..${roundTo(buildRange.end, 2)}`
          : null;
      rawDeltas.push({
        kind: "trigger-range",
        selector: safe,
        severity: 0.5,
        reference: refText,
        build: buildText,
        detail:
          buildText === null
            ? "trigger range unmeasured on the build side"
            : "trigger range unmeasured on the reference side",
      });
    }
    if (refRange && buildRange) {
      pinComparable = true;
      if (refRange.pin !== buildRange.pin) {
        pinAllMatch = false;
        rawDeltas.push({
          kind: "pin",
          selector: safe,
          severity: 0.8,
          reference: refRange.pin ? "pinned" : "not-pinned",
          build: buildRange.pin ? "pinned" : "not-pinned",
          detail: `pin classification differs (reference ${refRange.pin ? "pinned" : "not-pinned"}, build ${buildRange.pin ? "pinned" : "not-pinned"})`,
        });
      }
      snapComparable = true;
      if (!snapMatches(refRange.snap, buildRange.snap)) {
        snapAllMatch = false;
        rawDeltas.push({
          kind: "snap",
          selector: safe,
          severity: 0.8,
          reference: snapSummary(refRange.snap),
          build: snapSummary(buildRange.snap),
          detail: "snap classification differs",
        });
      }
    }
    compareTiming(refTrigger.timing, buildTrigger.timing, safe, durationErrors, easingErrors, rawDeltas);
    compareStagger(refTrigger, buildTrigger, safe, rawDeltas);
  }
  for (let j = 0; j < buildTriggers.length; j++) {
    if (usedBuildTriggers.has(j)) continue;
    const buildTrigger = buildTriggers[j]!;
    const safe = safeLabel(buildTrigger.selector);
    const range = rangeOf(buildTrigger);
    const text =
      range && range.start !== null && range.end !== null
        ? `${roundTo(range.start, 2)}..${roundTo(range.end, 2)}`
        : range
          ? "unmeasured"
          : null;
    rawDeltas.push({
      kind: "trigger-range",
      selector: safe,
      severity: 0.4,
      reference: null,
      build: text,
      detail: `extra trigger in build: ${safe ?? "(selector)"}`,
    });
  }

  metrics.triggerRange.meanPx = mean(rangeErrors);
  metrics.triggerRange.maxPx = maxFinite(rangeErrors);
  if (metrics.triggerRange.meanPx === null) {
    metrics.triggerRange.score = null;
  } else {
    const avgRange = mean(refRangeSpans) ?? 0;
    metrics.triggerRange.score = clamp01(
      1 - Math.min(1, metrics.triggerRange.meanPx / Math.max(100, avgRange)),
    );
  }
  metrics.placement.pinMatches = pinComparable ? pinAllMatch : null;
  metrics.placement.snapMatches = snapComparable ? snapAllMatch : null;

  // Interactions.
  const refInteractions = listOf(obj(refInput)?.interactions)
    .map(obj)
    .filter(
      (i): i is Record<string, any> =>
        i !== null &&
        typeof i.triggerSelector === "string" &&
        typeof i.action === "string" &&
        typeof i.targetSelector === "string",
    );
  const buildInteractions = listOf(obj(buildInput)?.interactions)
    .map(obj)
    .filter(
      (i): i is Record<string, any> =>
        i !== null &&
        typeof i.triggerSelector === "string" &&
        typeof i.action === "string" &&
        typeof i.targetSelector === "string",
    );
  const usedBuildInteractions = new Set<number>();
  const stateScores: number[] = [];
  let refReverseTotal = 0;
  let buildReverseMatched = 0;
  for (const refInteraction of refInteractions) {
    const key = interactionKey(refInteraction);
    let matchIndex = -1;
    for (let j = 0; j < buildInteractions.length; j++) {
      if (!usedBuildInteractions.has(j) && interactionKey(buildInteractions[j]!) === key) {
        matchIndex = j;
        break;
      }
    }
    if (matchIndex === -1) {
      const selector = safeLabel(refInteraction.triggerSelector);
      rawDeltas.push({
        kind: "interaction-state",
        selector,
        severity: 0.8,
        reference: "present",
        build: null,
        detail: `interaction missing from build: ${refInteraction.action} on ${selector ?? "(trigger)"} -> ${safeLabel(refInteraction.targetSelector) ?? "(target)"}`,
      });
      // A missing reference interaction contributes a zero match to stateScore.
      stateScores.push(0);
      if (refInteraction.reverse === true) refReverseTotal++;
      continue;
    }
    usedBuildInteractions.add(matchIndex);
    const buildInteraction = buildInteractions[matchIndex]!;
    const selector = safeLabel(refInteraction.triggerSelector);
    const refSet = interactionStateTokens(refInteraction);
    const buildSet = interactionStateTokens(buildInteraction);
    const jaccard = setJaccard(refSet, buildSet);
    stateScores.push(jaccard);
    if (jaccard < 0.999) {
      rawDeltas.push({
        kind: "interaction-state",
        selector,
        severity: clamp01(1 - jaccard),
        reference: refSet.size,
        build: buildSet.size,
        detail: `interaction state values differ (Jaccard ${roundTo(jaccard, 4)})`,
      });
    }
    compareTiming(
      refInteraction.timing,
      buildInteraction.timing,
      selector,
      durationErrors,
      easingErrors,
      rawDeltas,
    );
    if (refInteraction.reverse === true) {
      refReverseTotal++;
      if (buildInteraction.reverse === true) {
        buildReverseMatched++;
      } else {
        rawDeltas.push({
          kind: "interaction-state",
          selector,
          severity: 0.6,
          reference: "reverse",
          build: null,
          detail: "reverse behavior missing from build",
        });
      }
    }
  }
  for (let j = 0; j < buildInteractions.length; j++) {
    if (usedBuildInteractions.has(j)) continue;
    const buildInteraction = buildInteractions[j]!;
    const selector = safeLabel(buildInteraction.triggerSelector);
    rawDeltas.push({
      kind: "interaction-state",
      selector,
      severity: 0.4,
      reference: null,
      build: "present",
      detail: `extra interaction in build: ${buildInteraction.action} on ${selector ?? "(trigger)"} -> ${safeLabel(buildInteraction.targetSelector) ?? "(target)"}`,
    });
  }
  if (refInteractions.length > 0) {
    metrics.interactions.stateScore = mean(stateScores) ?? 0;
  }
  if (refReverseTotal > 0) {
    metrics.interactions.reverseRecall = clamp01(buildReverseMatched / refReverseTotal);
  }

  // Timing aggregates run after interactions so interaction timing/easing feed them.
  metrics.timing.durationMs = mean(durationErrors);
  metrics.timing.easingRms = mean(easingErrors);
  if (metrics.timing.durationMs !== null || metrics.timing.easingRms !== null) {
    const durationPart =
      metrics.timing.durationMs === null ? 0 : Math.min(1, metrics.timing.durationMs / 1000);
    metrics.timing.score = clamp01(
      1 - Math.min(1, durationPart + (metrics.timing.easingRms ?? 0)),
    );
  }

  // Visual tracks: selector, renderer/opaque, and frame signatures/mean deltas.
  const refVisualTracks = listOf(obj(refInput)?.visualTracks)
    .map(obj)
    .filter((track): track is Record<string, any> => track !== null && typeof track.selector === "string");
  const buildVisualTracks = listOf(obj(buildInput)?.visualTracks)
    .map(obj)
    .filter((track): track is Record<string, any> => track !== null && typeof track.selector === "string");
  if (refVisualTracks.length > 0 || buildVisualTracks.length > 0) {
    const usedBuildVisual = new Set<number>();
    let matchedVisual = 0;
    let rendererMatches = 0;
    const frameSimilarities: number[] = [];
    const frameDeltaValues: number[] = [];
    for (const refVisual of refVisualTracks) {
      const selector = refVisual.selector as string;
      const safe = safeLabel(selector);
      let matchIndex = -1;
      for (let j = 0; j < buildVisualTracks.length; j++) {
        if (!usedBuildVisual.has(j) && buildVisualTracks[j]!.selector === selector) {
          matchIndex = j;
          break;
        }
      }
      if (matchIndex === -1) {
        rawDeltas.push({
          kind: "visual-track",
          selector: safe,
          severity: 1,
          reference: safe ?? "visual-track",
          build: null,
          detail: `visual track missing from build: ${safe ?? "(selector)"}`,
        });
        continue;
      }
      usedBuildVisual.add(matchIndex);
      matchedVisual++;
      const buildVisual = buildVisualTracks[matchIndex]!;
      const refRenderer = typeof refVisual.renderer === "string" ? refVisual.renderer : "unknown";
      const buildRenderer = typeof buildVisual.renderer === "string" ? buildVisual.renderer : "unknown";
      if (refRenderer !== buildRenderer) {
        rawDeltas.push({
          kind: "visual-track",
          selector: safe,
          severity: 0.6,
          reference: refRenderer,
          build: buildRenderer,
          detail: `visual track renderer differs (reference ${refRenderer}, build ${buildRenderer})`,
        });
      } else {
        rendererMatches++;
      }
      if (refVisual.opaque !== buildVisual.opaque) {
        rawDeltas.push({
          kind: "visual-track",
          selector: safe,
          severity: 0.5,
          reference: refVisual.opaque === true ? "opaque" : "measured",
          build: buildVisual.opaque === true ? "opaque" : "measured",
          detail: "visual track opacity classification differs",
        });
      }
      const frameResult = compareVisualTrackFrames(
        refVisual.frames,
        buildVisual.frames,
        selector,
        rawDeltas,
        limitations,
      );
      if (frameResult.similarity !== null) frameSimilarities.push(frameResult.similarity);
      if (frameResult.maxMeanDelta !== null) frameDeltaValues.push(frameResult.maxMeanDelta);
    }
    for (let j = 0; j < buildVisualTracks.length; j++) {
      if (usedBuildVisual.has(j)) continue;
      const buildVisual = buildVisualTracks[j]!;
      const safe = safeLabel(buildVisual.selector);
      rawDeltas.push({
        kind: "visual-track",
        selector: safe,
        severity: 0.4,
        reference: null,
        build: safe ?? "visual-track",
        detail: `extra visual track in build: ${safe ?? "(selector)"}`,
      });
    }
    const meanSim = mean(frameSimilarities);
    metrics.visualTracks = {
      matched: matchedVisual,
      missing: refVisualTracks.length - matchedVisual,
      extra: buildVisualTracks.length - matchedVisual,
      rendererMatches: matchedVisual > 0 ? rendererMatches : null,
      frameSimilarity: meanSim === null ? null : roundTo(clamp01(meanSim), 6),
      maxFrameDelta: maxFinite(frameDeltaValues),
    };
  }

  // Text animations: selector, kind, final text and sample sequence similarity.
  const refTexts = listOf(obj(refInput)?.textAnimations)
    .map(obj)
    .filter((text): text is Record<string, any> => text !== null && typeof text.selector === "string");
  const buildTexts = listOf(obj(buildInput)?.textAnimations)
    .map(obj)
    .filter((text): text is Record<string, any> => text !== null && typeof text.selector === "string");
  if (refTexts.length > 0 || buildTexts.length > 0) {
    const usedBuildTexts = new Set<number>();
    let matchedTexts = 0;
    let kindMatches = 0;
    let finalTotal = 0;
    let finalMatches = 0;
    const sequenceScores: number[] = [];
    for (const refText of refTexts) {
      const selector = refText.selector as string;
      const safe = safeLabel(selector);
      let matchIndex = -1;
      // Prefer same selector + kind, then same selector.
      for (let pass = 0; pass < 2 && matchIndex === -1; pass++) {
        for (let j = 0; j < buildTexts.length; j++) {
          if (usedBuildTexts.has(j)) continue;
          if (buildTexts[j]!.selector !== selector) continue;
          if (pass === 0 && buildTexts[j]!.kind !== refText.kind) continue;
          matchIndex = j;
          break;
        }
      }
      if (matchIndex === -1) {
        rawDeltas.push({
          kind: "text-animation",
          selector: safe,
          severity: 0.8,
          reference: typeof refText.kind === "string" ? refText.kind : "text",
          build: null,
          detail: `text animation missing from build: ${safe ?? "(selector)"}`,
        });
        continue;
      }
      usedBuildTexts.add(matchIndex);
      matchedTexts++;
      const buildText = buildTexts[matchIndex]!;
      const refKind = typeof refText.kind === "string" ? refText.kind : "unknown";
      const buildKind = typeof buildText.kind === "string" ? buildText.kind : "unknown";
      if (refKind !== buildKind) {
        rawDeltas.push({
          kind: "text-animation",
          selector: safe,
          severity: 0.7,
          reference: refKind,
          build: buildKind,
          detail: `text animation kind differs (reference ${refKind}, build ${buildKind})`,
        });
      } else {
        kindMatches++;
      }
      if (typeof refText.finalText === "string" && refText.finalText.length > 0) {
        finalTotal++;
        const buildFinal = typeof buildText.finalText === "string" ? buildText.finalText : null;
        if (buildFinal !== null && buildFinal === refText.finalText) {
          finalMatches++;
        } else {
          rawDeltas.push({
            kind: "text-animation",
            selector: safe,
            severity: 0.5,
            reference: redactMotionText(refText.finalText).slice(0, 80),
            build: buildFinal === null ? null : redactMotionText(buildFinal).slice(0, 80),
            detail: "text animation final text differs",
          });
        }
      }
      const sequenceSimilarity = textSequenceSimilarity(refText.samples, buildText.samples);
      if (sequenceSimilarity === null) {
        limitations.push(
          redactMotionText(
            `Text animation ${safe ?? "(selector)"} has no sampled text on either side; sequence similarity was not compared.`,
            MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
          ),
        );
      } else {
        sequenceScores.push(sequenceSimilarity);
        if (sequenceSimilarity < 0.999) {
          rawDeltas.push({
            kind: "text-animation",
            selector: safe,
            severity: clamp01(1 - sequenceSimilarity),
            reference: Array.isArray(refText.samples) ? refText.samples.length : 0,
            build: Array.isArray(buildText.samples) ? buildText.samples.length : 0,
            detail: `text animation sample sequence differs (similarity ${roundTo(sequenceSimilarity, 4)})`,
          });
        }
      }
    }
    for (let j = 0; j < buildTexts.length; j++) {
      if (usedBuildTexts.has(j)) continue;
      const buildText = buildTexts[j]!;
      const safe = safeLabel(buildText.selector);
      rawDeltas.push({
        kind: "text-animation",
        selector: safe,
        severity: 0.4,
        reference: null,
        build: typeof buildText.kind === "string" ? buildText.kind : "text",
        detail: `extra text animation in build: ${safe ?? "(selector)"}`,
      });
    }
    const meanSequence = mean(sequenceScores);
    metrics.textAnimations = {
      matched: matchedTexts,
      missing: refTexts.length - matchedTexts,
      extra: buildTexts.length - matchedTexts,
      kindMatches: matchedTexts > 0 ? kindMatches : null,
      finalMatches: finalTotal > 0 ? finalMatches : null,
      sequenceSimilarity: meanSequence === null ? null : roundTo(clamp01(meanSequence), 6),
    };
  }

  // Scenes: count, labels and timing metadata.
  const refScenes = listOf(obj(refInput)?.scenes)
    .map(obj)
    .filter((scene): scene is Record<string, any> => scene !== null);
  const buildScenes = listOf(obj(buildInput)?.scenes)
    .map(obj)
    .filter((scene): scene is Record<string, any> => scene !== null);
  if (refScenes.length > 0 || buildScenes.length > 0) {
    const usedBuildScenes = new Set<number>();
    let matchedScenes = 0;
    let labelMatches = 0;
    const msDiffs: number[] = [];
    const pxDiffs: number[] = [];
    let refTimingUnavailable = 0;
    let buildTimingUnavailable = 0;
    let bothTimingUnavailable = 0;
    let skippedTimingFields = 0;
    const sceneTiming = (scene: Record<string, any>) => ({
      startMs: finiteOrNull(scene.startMs),
      endMs: finiteOrNull(scene.endMs),
      startPx: finiteOrNull(scene.startPx),
      endPx: finiteOrNull(scene.endPx),
    });
    const timingDistance = (a: Record<string, any>, b: Record<string, any>): number => {
      const ta = sceneTiming(a);
      const tb = sceneTiming(b);
      let dist = 0;
      for (const key of ["startMs", "endMs", "startPx", "endPx"] as const) {
        if (ta[key] !== null && tb[key] !== null) dist += boundedDiff(ta[key]!, tb[key]!, 1e6);
      }
      return dist;
    };
    const pickScene = (
      refScene: Record<string, any>,
      predicate: (buildScene: Record<string, any>) => boolean,
    ): number => {
      let best = -1;
      let bestDist = Infinity;
      for (let j = 0; j < buildScenes.length; j++) {
        if (usedBuildScenes.has(j)) continue;
        const buildScene = buildScenes[j]!;
        if (!predicate(buildScene)) continue;
        const dist = timingDistance(refScene, buildScene);
        if (best === -1 || dist < bestDist) {
          best = j;
          bestDist = dist;
        }
      }
      return best;
    };
    for (const refScene of refScenes) {
      const refId = typeof refScene.id === "string" ? refScene.id : "";
      const refLabel = typeof refScene.label === "string" ? refScene.label : "";
      let matchIndex = refId
        ? pickScene(refScene, (b) => b.id === refId)
        : -1;
      if (matchIndex === -1 && refLabel) {
        matchIndex = pickScene(refScene, (b) => b.label === refLabel);
      }
      if (matchIndex === -1) {
        matchIndex = pickScene(refScene, () => true);
      }
      if (matchIndex === -1) {
        rawDeltas.push({
          kind: "scene",
          selector: null,
          severity: 0.8,
          reference: refLabel || refId || "scene",
          build: null,
          detail: `scene missing from build: ${refLabel || refId || "(scene)"}`,
        });
        continue;
      }
      usedBuildScenes.add(matchIndex);
      matchedScenes++;
      const buildScene = buildScenes[matchIndex]!;
      const buildLabel = typeof buildScene.label === "string" ? buildScene.label : "";
      if (refLabel !== buildLabel) {
        rawDeltas.push({
          kind: "scene",
          selector: null,
          severity: 0.5,
          reference: refLabel || refId || null,
          build: buildLabel || (typeof buildScene.id === "string" ? buildScene.id : null),
          detail: `scene label differs (reference ${refLabel || "none"}, build ${buildLabel || "none"})`,
        });
      } else {
        labelMatches++;
      }
      const ta = sceneTiming(refScene);
      const tb = sceneTiming(buildScene);
      const recordSkipped = (refValue: number | null, buildValue: number | null): void => {
        skippedTimingFields++;
        if (refValue === null && buildValue === null) bothTimingUnavailable++;
        else if (refValue === null) refTimingUnavailable++;
        else buildTimingUnavailable++;
      };
      for (const key of ["startMs", "endMs"] as const) {
        if (ta[key] !== null && tb[key] !== null) {
          const diff = boundedDiff(ta[key]!, tb[key]!, 1e6);
          msDiffs.push(diff);
          if (diff > 1) {
            rawDeltas.push({
              kind: "scene",
              selector: null,
              severity: clamp01(diff / 500),
              reference: roundTo(ta[key]!, 2),
              build: roundTo(tb[key]!, 2),
              detail: `scene ${refLabel || refId || "(scene)"} ${key} differs by ${roundTo(diff, 2)}ms`,
            });
          }
        } else {
          recordSkipped(ta[key], tb[key]);
        }
      }
      for (const key of ["startPx", "endPx"] as const) {
        if (ta[key] !== null && tb[key] !== null) {
          const diff = boundedDiff(ta[key]!, tb[key]!, 1e6);
          pxDiffs.push(diff);
          if (diff > 2) {
            rawDeltas.push({
              kind: "scene",
              selector: null,
              severity: clamp01(diff / 500),
              reference: roundTo(ta[key]!, 2),
              build: roundTo(tb[key]!, 2),
              detail: `scene ${refLabel || refId || "(scene)"} ${key} differs by ${roundTo(diff, 2)}px`,
            });
          }
        } else {
          recordSkipped(ta[key], tb[key]);
        }
      }
    }
    for (let j = 0; j < buildScenes.length; j++) {
      if (usedBuildScenes.has(j)) continue;
      const buildScene = buildScenes[j]!;
      const label = typeof buildScene.label === "string" ? buildScene.label : "";
      rawDeltas.push({
        kind: "scene",
        selector: null,
        severity: 0.4,
        reference: null,
        build: label || (typeof buildScene.id === "string" ? buildScene.id : "scene"),
        detail: `extra scene in build: ${label || "(scene)"}`,
      });
    }
    if (refTimingUnavailable > 0) {
      limitations.push(
        `Scene timing metadata unavailable on the reference side for ${refTimingUnavailable} field(s); comparison skipped for those fields.`,
      );
    }
    if (buildTimingUnavailable > 0) {
      limitations.push(
        `Scene timing metadata unavailable on the build side for ${buildTimingUnavailable} field(s); comparison skipped for those fields.`,
      );
    }
    if (bothTimingUnavailable > 0) {
      limitations.push(
        `Scene timing metadata unavailable on both sides for ${bothTimingUnavailable} field(s); only counts and labels were compared for those fields.`,
      );
    }
    if (skippedTimingFields > 0) {
      limitations.push(
        `Scene timing metadata skipped for ${skippedTimingFields} field(s) with missing reference or build values.`,
      );
    }
    const meanMs = mean(msDiffs);
    const meanPx = mean(pxDiffs);
    metrics.scenes = {
      matched: matchedScenes,
      missing: refScenes.length - matchedScenes,
      extra: buildScenes.length - matchedScenes,
      labelMatches: matchedScenes > 0 ? labelMatches : null,
      timingDeltaMs: meanMs === null ? null : roundTo(meanMs, 4),
      timingDeltaPx: meanPx === null ? null : roundTo(meanPx, 4),
    };
  }

  const finalized = finalizeDeltasDetailed(rawDeltas, opts?.maxDeltas);
  return {
    metrics,
    deltas: finalized.deltas,
    allDeltas: finalized.allDeltas,
    deltaCap: finalized.cap,
    rawDeltaCount: finalized.total,
    deltaTruncated: finalized.truncated,
    limitations,
  };
}

export interface MotionEvidenceComparisonDetail {
  metrics: MotionFidelityMetrics;
  deltas: MotionFidelityDelta[];
  allDeltas: MotionFidelityDelta[];
  deltaCap: number;
  rawDeltaCount: number;
  deltaTruncated: boolean;
  limitations: string[];
}

function sanitizeComparisonGraph(input: MotionEvidenceGraph): MotionEvidenceGraph {
  const rec = obj(input);
  if (!rec) return input;
  const scrubSelector = (value: unknown): unknown =>
    typeof value === "string" ? (safeLabel(value) ?? "") : value;
  const scrubRows = (
    value: unknown,
    scrub: (row: Record<string, any>) => Record<string, any>,
  ): unknown =>
    Array.isArray(value)
      ? value.map((item) => {
          const row = obj(item);
          return row ? scrub(row) : item;
        })
      : value;
  return {
    ...input,
    tracks: scrubRows(rec.tracks, (row) => ({
      ...row,
      selector: scrubSelector(row.selector),
    })) as MotionEvidenceGraph["tracks"],
    triggers: scrubRows(rec.triggers, (row) => ({
      ...row,
      selector: scrubSelector(row.selector),
    })) as MotionEvidenceGraph["triggers"],
    interactions: scrubRows(rec.interactions, (row) => ({
      ...row,
      triggerSelector: scrubSelector(row.triggerSelector),
      targetSelector: scrubSelector(row.targetSelector),
    })) as MotionEvidenceGraph["interactions"],
    textAnimations: scrubRows(rec.textAnimations, (row) => ({
      ...row,
      selector: scrubSelector(row.selector),
      ...(typeof row.finalText === "string"
        ? { finalText: redactMotionText(row.finalText) }
        : {}),
    })) as MotionEvidenceGraph["textAnimations"],
    visualTracks: scrubRows(rec.visualTracks, (row) => ({
      ...row,
      selector: scrubSelector(row.selector),
    })) as MotionEvidenceGraph["visualTracks"],
    scenes: scrubRows(rec.scenes, (row) => ({
      ...row,
      ...(typeof row.label === "string"
        ? { label: redactMotionText(row.label) }
        : {}),
    })) as MotionEvidenceGraph["scenes"],
  };
}

export function compareMotionEvidenceDetailed(
  ref: MotionEvidenceGraph,
  build: MotionEvidenceGraph,
  opts?: { maxDeltas?: number },
): MotionEvidenceComparisonDetail {
  try {
    return compareMotionEvidenceInner(
      sanitizeComparisonGraph(ref),
      sanitizeComparisonGraph(build),
      opts,
    );
  } catch {
    return {
      metrics: emptyMetrics(),
      deltas: [],
      allDeltas: [],
      deltaCap: clampInt(opts?.maxDeltas, 1, MAX_DELTAS, MAX_DELTAS),
      rawDeltaCount: 0,
      deltaTruncated: false,
      limitations: [],
    };
  }
}

export function compareMotionEvidence(
  ref: MotionEvidenceGraph,
  build: MotionEvidenceGraph,
  opts?: { maxDeltas?: number },
): { metrics: MotionFidelityMetrics; deltas: MotionFidelityDelta[] } {
  const detailed = compareMotionEvidenceDetailed(ref, build, opts);
  return { metrics: detailed.metrics, deltas: detailed.deltas };
}

// ---- filmstrip comparison --------------------------------------------------

function resampleSignature(signature: unknown, length: number): number[] {
  const raw = listOf(signature).map((v) => {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : 0;
  });
  if (raw.length === 0 || length <= 0) return [];
  if (raw.length === 1) return new Array(length).fill(raw[0]!);
  if (raw.length === length) return raw.slice();
  const out: number[] = [];
  for (let i = 0; i < length; i++) {
    const t = length === 1 ? 0 : i / (length - 1);
    const pos = t * (raw.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(raw.length - 1, lo + 1);
    const frac = pos - lo;
    const value = raw[lo]! * (1 - frac) + raw[hi]! * frac;
    out.push(Number.isFinite(value) ? value : 0);
  }
  return out;
}

function capFrameList(frames: unknown[], maxFrames: number): Record<string, any>[] {
  const clean = frames
    .map(obj)
    .filter((f): f is Record<string, any> => f !== null);
  if (clean.length <= maxFrames) return clean;
  if (maxFrames <= 1) return [clean[0]!];
  const out: Record<string, any>[] = [];
  for (let i = 0; i < maxFrames; i++) {
    const idx = Math.round((i * (clean.length - 1)) / (maxFrames - 1));
    out.push(clean[idx]!);
  }
  return out;
}

export function compareFilmstripFrames(
  ref: FilmstripFrame[],
  build: FilmstripFrame[],
  opts?: { maxFrames?: number },
): { frameSimilarity: number | null; componentDeltaPx: number | null } {
  try {
    const maxFrames = clampInt(opts?.maxFrames, 1, MOTION_EVIDENCE_LIMITS.maxVisualFrames, 24);
    const refFrames = capFrameList(listOf(ref), maxFrames);
    const buildFrames = capFrameList(listOf(build), maxFrames);
    if (refFrames.length === 0 || buildFrames.length === 0) {
      return { frameSimilarity: null, componentDeltaPx: null };
    }
    const fractionOf = (frames: Record<string, any>[]): number[] => {
      const times = frames.map((f) => finiteOrNull(f.atMs) ?? 0);
      const min = Math.min(...times);
      const max = Math.max(...times);
      return times.map((t) => (max > min ? (t - min) / (max - min) : 0));
    };
    const refFractions = fractionOf(refFrames);
    const buildFractions = fractionOf(buildFrames);
    const pairs: Array<{ r: number; b: number; dist: number }> = [];
    for (let r = 0; r < refFrames.length; r++) {
      for (let b = 0; b < buildFrames.length; b++) {
        pairs.push({ r, b, dist: Math.abs(refFractions[r]! - buildFractions[b]!) });
      }
    }
    pairs.sort((a, b) => a.dist - b.dist || a.r - b.r || a.b - b.b);
    const usedRef = new Set<number>();
    const usedBuild = new Set<number>();
    const matched: Array<{ ref: Record<string, any>; build: Record<string, any> }> = [];
    for (const pair of pairs) {
      if (usedRef.has(pair.r) || usedBuild.has(pair.b)) continue;
      usedRef.add(pair.r);
      usedBuild.add(pair.b);
      matched.push({ ref: refFrames[pair.r]!, build: buildFrames[pair.b]! });
    }
    if (matched.length === 0) return { frameSimilarity: null, componentDeltaPx: null };

    const similarities: number[] = [];
    const rectDeltas: number[] = [];
    for (const pair of matched) {
      const refSig = listOf(pair.ref.signature);
      const buildSig = listOf(pair.build.signature);
      if (refSig.length > 0 && buildSig.length > 0) {
        const length = Math.min(
          256,
          Math.max(1, Math.max(refSig.length, buildSig.length)),
        );
        const a = resampleSignature(refSig, length);
        const b = resampleSignature(buildSig, length);
        let meanAbsDiff = 0;
        for (let i = 0; i < length; i++) {
          const diff = Math.abs(a[i]! - b[i]!);
          const bounded = Number.isFinite(diff) ? Math.min(diff, MAX_NORMALIZED_ERROR) : MAX_NORMALIZED_ERROR;
          meanAbsDiff += (bounded - meanAbsDiff) / (i + 1);
        }
        similarities.push(clamp01(1 - Math.min(1, Math.max(0, meanAbsDiff))));
      }
      const refRects = listOf(pair.ref.rects)
        .map(obj)
        .filter((r): r is Record<string, any> => r !== null && typeof r.selector === "string");
      const buildRects = listOf(pair.build.rects)
        .map(obj)
        .filter((r): r is Record<string, any> => r !== null && typeof r.selector === "string");
      const buildBySelector = new Map<string, Record<string, any>>();
      for (const rect of buildRects) {
        if (!buildBySelector.has(rect.selector)) buildBySelector.set(rect.selector, rect);
      }
      for (const refRect of refRects) {
        const buildRect = buildBySelector.get(refRect.selector);
        if (!buildRect) continue;
        const delta = Math.max(
          boundedDiff(finiteOrNull(refRect.x) ?? 0, finiteOrNull(buildRect.x) ?? 0),
          boundedDiff(finiteOrNull(refRect.y) ?? 0, finiteOrNull(buildRect.y) ?? 0),
          boundedDiff(finiteOrNull(refRect.width) ?? 0, finiteOrNull(buildRect.width) ?? 0),
          boundedDiff(finiteOrNull(refRect.height) ?? 0, finiteOrNull(buildRect.height) ?? 0),
        );
        rectDeltas.push(delta);
      }
    }
    const sim = mean(similarities);
    const rect = mean(rectDeltas);
    return {
      frameSimilarity: sim === null ? null : roundTo(clamp01(sim), 6),
      componentDeltaPx: rect === null ? null : roundTo(rect, 6),
    };
  } catch {
    return { frameSimilarity: null, componentDeltaPx: null };
  }
}

// ---- aligned browser runner ------------------------------------------------

const MOTION_FIDELITY_LIMITS = {
  defaultTimeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  closeGraceMs: 3_000,
  gotoTimeoutMs: 45_000,
  settleMs: 800,
  interactionSettleMs: 150,
  maxInteractionCandidates: 6,
  maxElements: 500,
  maxTracks: 60,
  macroDurationMs: 1500,
  macroTimeoutMs: 6000,
  macroStepTimeoutMs: 8000,
  pixelThreshold: 0.1,
  maxErrorChars: 500,
  stepEvaluateTimeoutMs: 10_000,
  sweepEvaluateTimeoutMs: 15_000,
  screenshotTimeoutMs: 10_000,
} as const;

const SCROLL_FRACTIONS = Array.from({ length: 12 }, (_, i) => i / 11);
const FILMSTRIP_FRACTIONS = [0, 1 / 3, 2 / 3, 1];

interface AlignedSweepRaw {
  maxScrollPx: number;
  fractions: number[];
  scrollYs: number[];
  tracks: Array<{
    selector: string;
    tag: string;
    kind: "scrub" | "enter";
    startPx: number;
    endPx: number;
    pin: boolean;
    pinSpacingPx: number | null;
    snap: null;
    scrollMode: "document";
    channels: Array<{ property: string; samples: Array<{ y: number; value: string }> }>;
    mechanism: "unknown";
    provenance: "observed-time-series";
    confidence: number;
    gaps: [];
  }>;
  truncated: boolean;
  limitations: string[];
}

export const ALIGNED_SWEEP_SNIPPET = async function (arg: {
  fractions?: number[];
  settleMs?: number;
  maxElements?: number;
  maxTracks?: number;
  nativeKey?: string;
}): Promise<AlignedSweepRaw> {
  const g = globalThis as any;
  const empty = (): AlignedSweepRaw => ({
    maxScrollPx: 0,
    fractions: [],
    scrollYs: [],
    tracks: [],
    truncated: false,
    limitations: [],
  });
  try {
    const doc = g.document;
    if (!doc) return empty();
    const native =
      arg && typeof arg.nativeKey === "string" && arg.nativeKey && g[arg.nativeKey]
        ? g[arg.nativeKey]
        : null;
    const setT =
      native && typeof native.setTimeout === "function" ? native.setTimeout : g.setTimeout;
    const clearT =
      native && typeof native.clearTimeout === "function" ? native.clearTimeout : g.clearTimeout;
    const raf =
      native && typeof native.requestAnimationFrame === "function"
        ? native.requestAnimationFrame
        : g.requestAnimationFrame;
    const callSet = function (fn: () => void, ms: number): any {
      try {
        return setT ? setT.call(g, fn, ms) : g.setTimeout(fn, ms);
      } catch {
        return g.setTimeout(fn, ms);
      }
    };
    const callClear = function (id: any): void {
      try {
        if (clearT) clearT.call(g, id);
        else g.clearTimeout(id);
      } catch {}
    };
    const scrollEl = doc.scrollingElement || doc.documentElement || doc.body;
    const maxScrollPx = Math.max(
      0,
      Math.round((Number(scrollEl && scrollEl.scrollHeight) || 0) - (Number(g.innerHeight) || 0)),
    );
    const props = [
      "transform",
      "opacity",
      "filter",
      "clip-path",
      "translate",
      "rotate",
      "scale",
      "color",
      "background-color",
      "background-position",
      "background-size",
      "width",
      "height",
      "border-radius",
      "letter-spacing",
      "box-shadow",
    ];
    const skip: Record<string, number> = {
      script: 1,
      style: 1,
      head: 1,
      meta: 1,
      link: 1,
      title: 1,
      noscript: 1,
      template: 1,
      br: 1,
      wbr: 1,
      base: 1,
    };
    const nthSuffix = function (el: any): string {
      try {
        const parent = el && el.parentElement;
        if (!parent) return "";
        const tagName = String(el.tagName || "");
        let index = 0;
        let sameBefore = 0;
        let hasSibling = false;
        let found = false;
        const kids = parent.children || [];
        const total = Math.min(Number(kids.length) || 0, 1000);
        for (let i = 0; i < total; i++) {
          const kid = kids[i];
          if (!kid) continue;
          if (kid === el) {
            found = true;
            index = sameBefore + 1;
          } else if (String(kid.tagName || "") === tagName) {
            if (!found) {
              sameBefore++;
              index = sameBefore + 1;
              hasSibling = true;
            } else {
              hasSibling = true;
              break;
            }
          }
        }
        return hasSibling ? ":nth-of-type(" + index + ")" : "";
      } catch {
        return "";
      }
    };
    const selPath = function (el: any): string {
      const parts: string[] = [];
      let node = el;
      for (let depth = 0; node && depth < 64; depth++) {
        const suffix = nthSuffix(node);
        const tag = String(node.tagName || "*").toLowerCase();
        parts.unshift(tag + suffix);
        node = node.parentElement;
      }
      if (node) return "";
      const path = parts.join(">");
      return path.length > 200 ? "" : path;
    };
    const waitFrames = function (): Promise<void> {
      return new Promise<void>(function (resolve) {
        let done = false;
        const finish = function (): void {
          if (done) return;
          done = true;
          resolve();
        };
        try {
          const timer = callSet(finish, 250);
          if (typeof raf === "function") {
            raf.call(g, function () {
              try {
                raf.call(g, function () {
                  callClear(timer);
                  finish();
                });
              } catch {
                callClear(timer);
                finish();
              }
            });
          } else {
            callSet(function () {
              callClear(timer);
              finish();
            }, 16);
          }
        } catch {
          finish();
        }
      });
    };
    const wait = function (ms: number): Promise<void> {
      return new Promise<void>(function (resolve) {
        if (!(ms > 0)) {
          resolve();
          return;
        }
        try {
          callSet(resolve, ms);
        } catch {
          resolve();
        }
      });
    };
    let truncated = false;
    const limitations: string[] = [];
    const addLim = function (message: string): void {
      if (limitations.indexOf(message) === -1 && limitations.length < 10) {
        limitations.push(message);
      }
    };
    const maxElements = Math.max(1, Math.min(1500, Number(arg && arg.maxElements) || 500));
    const all = doc.querySelectorAll ? doc.querySelectorAll("*") : [];
    const candidates: Array<{ el: any; selector: string; tag: string }> = [];
    const total = Math.min(Number(all.length) || 0, 4000);
    if (Number(all && all.length) > 4000) {
      truncated = true;
      addLim("aligned scroll element scan capped at 4000");
    }
    for (let i = 0; i < total; i++) {
      let el: any = null;
      try {
        el = all[i];
      } catch {
        continue;
      }
      if (!el) continue;
      const tag = String(el.tagName || "").toLowerCase();
      if (!tag || skip[tag] === 1) continue;
      const selector = selPath(el);
      if (!selector) continue;
      if (candidates.length >= maxElements) {
        truncated = true;
        addLim("aligned scroll candidate scan capped at " + maxElements);
        break;
      }
      candidates.push({ el: el, selector: selector, tag: tag });
    }
    if (candidates.length === 0) {
      return {
        ...empty(),
        maxScrollPx: maxScrollPx,
        truncated: truncated,
        limitations: limitations,
      };
    }
    const rawFractions =
      arg && Array.isArray(arg.fractions) ? arg.fractions : [];
    if (rawFractions.length > 12) {
      truncated = true;
      addLim("aligned scroll fractions capped at 12");
    }
    const fractions = (rawFractions.length > 0 ? rawFractions.slice(0, 12) : [0])
      .map(function (f: any) {
        const n = Number(f);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
      });
    const settleMs = Math.max(0, Math.min(300, Number(arg && arg.settleMs) || 60));
    const scrubUrlToken = function (raw: string): string {
      let text = String(raw || "").trim();
      if (/^data:/i.test(text)) {
        const m = /^data:([^;,#?\s]*)/i.exec(text);
        const mime = m && m[1] ? m[1].trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "").slice(0, 120) : "";
        return mime ? "data:" + mime : "data:";
      }
      const opaque = /^(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):/i.exec(text);
      if (opaque) return opaque[1].toLowerCase() + ":";
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
      if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
        return scheme[1].toLowerCase() + ":";
      }
      let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
      out = out.replace(/[?#][\s\S]*$/, "");
      return out;
    };
    const scrubValue = function (value: any): string {
      let text = String(value == null ? "" : value);
      const SECRET_KEY_SOURCE =
        "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
      const AUTH_RE =
        /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BEARER_RE =
        /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BASIC_RE =
        /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
      const redactValueToken = function (v: string): string {
        if (!v) return v;
        const first = v.charAt(0);
        if (first === '"' || first === "'") {
          return v.length >= 2 && v.charAt(v.length - 1) === first
            ? first + "[redacted]" + first
            : "[redacted]";
        }
        let end = v.length;
        while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
        return "[redacted]" + v.slice(end);
      };
      const PROSE_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s+(?:is|are|was|were)\\s+)",
        "gi",
      );
      const KV_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s*[:=]\\s*)",
        "gi",
      );
      const scanSecretValue = function (input: string, start: number): number {
        const len = input.length;
        const first = input.charAt(start);
        if (first === '"' || first === "'") {
          let i = start + 1;
          let escaped = false;
          while (i < len) {
            const c = input.charAt(i);
            if (escaped) escaped = false;
            else if (c === "\\") escaped = true;
            else if (c === first) {
              i++;
              break;
            }
            i++;
          }
          return i;
        }
        if (first === "{" || first === "[") {
          let depth = 0;
          let quote = "";
          let escaped = false;
          let i = start;
          while (i < len) {
            const c = input.charAt(i);
            if (quote) {
              if (escaped) escaped = false;
              else if (c === "\\") escaped = true;
              else if (c === quote) quote = "";
              i++;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") {
              quote = c;
              i++;
              continue;
            }
            if (c === "{" || c === "[") depth++;
            else if (c === "}" || c === "]") {
              depth--;
              if (depth <= 0) {
                i++;
                break;
              }
            }
            i++;
          }
          return i;
        }
        let end = start;
        while (end < len && !/[\s,;}\]<>"']/.test(input.charAt(end))) end++;
        return end;
      };
      const redactAssignments = function (input: string, re: RegExp): string {
        let out = "";
        let cursor = 0;
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(input)) !== null) {
          const prefixEnd = match.index + match[0].length;
          if (prefixEnd >= input.length) {
            re.lastIndex = prefixEnd + 1;
            continue;
          }
          const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
          out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
          cursor = valueEnd;
          re.lastIndex = valueEnd;
        }
        return out + input.slice(cursor);
      };
      text = text.replace(/data:[^\s"'<>)]*/gi, function (m: string): string {
        return scrubUrlToken(m);
      });
      text = text.replace(/url\(\s*(['"]?)([^)]*?)\1\s*\)/gi, function (
        _m: string,
        _q: string,
        inner: string,
      ): string {
        return "url(" + scrubUrlToken(inner) + ")";
      });
      text = text.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>)]*[@?#/\\]))[^\s"'<>)]*/gi, function (
        m: string,
      ): string {
        return scrubUrlToken(m);
      });
      text = text.replace(
        /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
        function (_m: string, scheme: string): string {
          return String(scheme).toLowerCase() + ":";
        },
      );
      text = text.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>)]*/gi, function (m: string): string {
        return scrubUrlToken(m);
      });
      text = text.replace(/(^|[\s"'(=,])((?:[\\/]{2})[^\s"'<>)]*)/g, function (
        _m: string,
        lead: string,
        url: string,
      ): string {
        return lead + scrubUrlToken(url);
      });
      text = text.replace(AUTH_RE, function (_m: string, key: string, sep: string): string {
        return key + sep + "[redacted]";
      });
      text = text.replace(BEARER_RE, function (_m: string, prefix: string): string {
        return prefix + " [redacted]";
      });
      text = text.replace(BASIC_RE, function (_m: string, prefix: string): string {
        return prefix + " [redacted]";
      });
      text = redactAssignments(text, PROSE_PREFIX_RE);
      text = redactAssignments(text, KV_PREFIX_RE);
      text = text.replace(
        /(^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s"'<>)]*[?#][^\s"'<>)]*/g,
        function (_m: string, lead: string): string {
          return lead + "[redacted]";
        },
      );
      text = text.replace(/\s+/g, " ").trim();
      return text.length > 160 ? text.slice(0, 160) : text;
    };
    const readRow = function (cs: any): string[] {
      const row: string[] = [];
      for (let p = 0; p < props.length; p++) {
        let value = "";
        try {
          const rawValue = String(cs.getPropertyValue(props[p]) || "").trim();
          value = rawValue ? scrubValue(rawValue) : "";
        } catch {
          value = "";
        }
        row.push(value);
      }
      return row;
    };
    const positions: string[][][] = [];
    const scrollYs: number[] = [];
    for (let fi = 0; fi < fractions.length; fi++) {
      const y = Math.round(fractions[fi] * maxScrollPx);
      try {
        if (typeof g.scrollTo === "function") g.scrollTo(0, y);
        else if (scrollEl) scrollEl.scrollTop = y;
      } catch {}
      await waitFrames();
      await wait(settleMs);
      let actualY = 0;
      try {
        actualY = Number(g.scrollY);
        if (!Number.isFinite(actualY) && scrollEl) actualY = Number(scrollEl.scrollTop);
      } catch {
        actualY = y;
      }
      scrollYs.push(Math.max(0, Number.isFinite(actualY) ? actualY : y));
      const rowSet: string[][] = [];
      for (let c = 0; c < candidates.length; c++) {
        let cs: any = null;
        try {
          cs = g.getComputedStyle(candidates[c].el);
        } catch {
          cs = null;
        }
        rowSet.push(cs ? readRow(cs) : props.map(function () { return ""; }));
      }
      positions.push(rowSet);
    }
    const maxTracks = Math.max(1, Math.min(60, Number(arg && arg.maxTracks) || 60));
    const tracks: AlignedSweepRaw["tracks"] = [];
    for (let c = 0; c < candidates.length; c++) {
      const changed: Array<{ p: number; values: string[] }> = [];
      for (let p = 0; p < props.length; p++) {
        const values = positions.map(function (pos) {
          return pos[c] && pos[c][p] !== undefined ? pos[c][p] : "";
        });
        let changedAny = false;
        for (let i = 1; i < values.length; i++) {
          if (values[i] !== values[i - 1]) {
            changedAny = true;
            break;
          }
        }
        if (changedAny) changed.push({ p: p, values: values });
      }
      if (changed.length === 0) continue;
      if (tracks.length >= maxTracks) {
        truncated = true;
        addLim("aligned scroll tracks capped at " + maxTracks);
        break;
      }
      if (changed.length > 16) {
        truncated = true;
        addLim("aligned scroll channels capped at 16");
      }
      let firstChange = positions.length;
      let lastChange = -1;
      let changedSteps = 0;
      for (let i = 1; i < positions.length; i++) {
        let any = false;
        for (const entry of changed) {
          if (entry.values[i] !== entry.values[i - 1]) {
            any = true;
            break;
          }
        }
        if (any) {
          changedSteps++;
          if (firstChange > i) firstChange = i;
          if (i > lastChange) lastChange = i;
        }
      }
      if (lastChange < 0) continue;
      const kind: "scrub" | "enter" = changedSteps >= 2 ? "scrub" : "enter";
      let startPx: number;
      let endPx: number;
      if (kind === "scrub") {
        startPx = scrollYs[Math.max(0, firstChange - 1)] || 0;
        endPx = scrollYs[lastChange] || startPx;
        if (endPx <= startPx) {
          startPx = scrollYs[0] || 0;
          endPx = scrollYs[lastChange] || startPx;
        }
      } else {
        startPx = scrollYs[firstChange] || 0;
        endPx = startPx;
      }
      const channels = changed.slice(0, 16).map(function (entry) {
        return {
          property: props[entry.p]!,
          samples: scrollYs.map(function (y, i) {
            return { y: y, value: entry.values[i] || "" };
          }),
        };
      });
      tracks.push({
        selector: candidates[c].selector,
        tag: candidates[c].tag,
        kind: kind,
        startPx: startPx,
        endPx: endPx,
        pin: false,
        pinSpacingPx: null,
        snap: null,
        scrollMode: "document",
        channels: channels,
        mechanism: "unknown",
        provenance: "observed-time-series",
        confidence: 0.7,
        gaps: [],
      });
    }
    return {
      maxScrollPx: maxScrollPx,
      fractions: fractions,
      scrollYs: scrollYs,
      tracks: tracks,
      truncated: truncated,
      limitations: limitations,
    };
  } catch {
    return empty();
  }
};

export const CHECKPOINT_SNIPPET = async function (arg: {
  fraction?: number;
  nativeKey?: string;
}): Promise<{
  scrollY: number;
  rects: Array<{ selector: string; x: number; y: number; width: number; height: number }>;
}> {
  const g = globalThis as any;
  try {
    const doc = g.document;
    const native =
      arg && typeof arg.nativeKey === "string" && arg.nativeKey && g[arg.nativeKey]
        ? g[arg.nativeKey]
        : null;
    const setT =
      native && typeof native.setTimeout === "function" ? native.setTimeout : g.setTimeout;
    const clearT =
      native && typeof native.clearTimeout === "function" ? native.clearTimeout : g.clearTimeout;
    const raf =
      native && typeof native.requestAnimationFrame === "function"
        ? native.requestAnimationFrame
        : g.requestAnimationFrame;
    const callSet = function (fn: () => void, ms: number): any {
      try {
        return setT ? setT.call(g, fn, ms) : g.setTimeout(fn, ms);
      } catch {
        return g.setTimeout(fn, ms);
      }
    };
    const callClear = function (id: any): void {
      try {
        if (clearT) clearT.call(g, id);
        else g.clearTimeout(id);
      } catch {}
    };
    const scrollEl = doc.scrollingElement || doc.documentElement || doc.body;
    const maxScroll = Math.max(
      0,
      Math.round((Number(scrollEl && scrollEl.scrollHeight) || 0) - (Number(g.innerHeight) || 0)),
    );
    const fraction = Math.max(0, Math.min(1, Number(arg && arg.fraction) || 0));
    const y = Math.round(fraction * maxScroll);
    try {
      g.scrollTo(0, y);
    } catch {}
    await new Promise<void>(function (resolve) {
      let done = false;
      const finish = function (): void {
        if (done) return;
        done = true;
        resolve();
      };
      try {
        const timer = callSet(finish, 250);
        if (typeof raf === "function") {
          raf.call(g, function () {
            try {
              raf.call(g, function () {
                callClear(timer);
                finish();
              });
            } catch {
              callClear(timer);
              finish();
            }
          });
        } else {
          callSet(function () {
            callClear(timer);
            finish();
          }, 16);
        }
      } catch {
        finish();
      }
    });
    let scrollY = 0;
    try {
      scrollY = Number(g.scrollY);
      if (!Number.isFinite(scrollY) && scrollEl) scrollY = Number(scrollEl.scrollTop);
    } catch {
      scrollY = y;
    }
    const skip: Record<string, number> = {
      script: 1,
      style: 1,
      head: 1,
      meta: 1,
      link: 1,
      title: 1,
      noscript: 1,
      template: 1,
      br: 1,
      wbr: 1,
      base: 1,
    };
    const nthSuffix = function (el: any): string {
      try {
        const parent = el && el.parentElement;
        if (!parent) return "";
        const tagName = String(el.tagName || "");
        let index = 0;
        let sameBefore = 0;
        let hasSibling = false;
        let found = false;
        const kids = parent.children || [];
        const total = Math.min(Number(kids.length) || 0, 1000);
        for (let i = 0; i < total; i++) {
          const kid = kids[i];
          if (!kid) continue;
          if (kid === el) {
            found = true;
            index = sameBefore + 1;
          } else if (String(kid.tagName || "") === tagName) {
            if (!found) {
              sameBefore++;
              index = sameBefore + 1;
              hasSibling = true;
            } else {
              hasSibling = true;
              break;
            }
          }
        }
        return hasSibling ? ":nth-of-type(" + index + ")" : "";
      } catch {
        return "";
      }
    };
    const selPath = function (el: any): string {
      const parts: string[] = [];
      let node = el;
      for (let depth = 0; node && depth < 64; depth++) {
        const suffix = nthSuffix(node);
        const tag = String(node.tagName || "*").toLowerCase();
        parts.unshift(tag + suffix);
        node = node.parentElement;
      }
      if (node) return "";
      const path = parts.join(">");
      return path.length > 200 ? "" : path;
    };
    const rects: Array<{ selector: string; x: number; y: number; width: number; height: number }> = [];
    let all: any = null;
    try {
      all = doc.querySelectorAll ? doc.querySelectorAll("*") : [];
    } catch {
      all = [];
    }
    const total = Math.min(Number(all && all.length) || 0, 1000);
    for (let i = 0; i < total && rects.length < 24; i++) {
      let el: any = null;
      try {
        el = all[i];
      } catch {
        continue;
      }
      if (!el) continue;
      const tag = String(el.tagName || "").toLowerCase();
      if (!tag || skip[tag] === 1) continue;
      const selector = selPath(el);
      if (!selector) continue;
      let rect: any = null;
      try {
        rect = el.getBoundingClientRect();
      } catch {
        continue;
      }
      if (!rect || !(Number(rect.width) > 0 && Number(rect.height) > 0)) continue;
      rects.push({
        selector: selector,
        x: Math.round((Number(rect.left) || 0) * 100) / 100,
        y: Math.round((Number(rect.top) || 0) * 100) / 100,
        width: Math.round((Number(rect.width) || 0) * 100) / 100,
        height: Math.round((Number(rect.height) || 0) * 100) / 100,
      });
    }
    return { scrollY: Math.max(0, Number.isFinite(scrollY) ? scrollY : y), rects: rects };
  } catch {
    return { scrollY: 0, rects: [] };
  }
};

export const INTERACTIVE_DISCOVERY_SNIPPET = function (arg: {
  maxCandidates?: number;
}): {
  candidates: Array<{ selector: string; tag: string; action: string }>;
  truncated: boolean;
} {
  const g = globalThis as any;
  const out: Array<{ selector: string; tag: string; action: string }> = [];
  let truncated = false;
  try {
    const doc = g.document;
    if (!doc) return { candidates: out, truncated: truncated };
    const max = Math.max(1, Math.min(6, Number(arg && arg.maxCandidates) || 6));
    const nthSuffix = function (el: any): string {
      try {
        const parent = el && el.parentElement;
        if (!parent) return "";
        const tagName = String(el.tagName || "");
        let index = 0;
        let sameBefore = 0;
        let hasSibling = false;
        let found = false;
        const kids = parent.children || [];
        const total = Math.min(Number(kids.length) || 0, 1000);
        for (let i = 0; i < total; i++) {
          const kid = kids[i];
          if (!kid) continue;
          if (kid === el) {
            found = true;
            index = sameBefore + 1;
          } else if (String(kid.tagName || "") === tagName) {
            if (!found) {
              sameBefore++;
              index = sameBefore + 1;
              hasSibling = true;
            } else {
              hasSibling = true;
              break;
            }
          }
        }
        return hasSibling ? ":nth-of-type(" + index + ")" : "";
      } catch {
        return "";
      }
    };
    const selPath = function (el: any): string {
      const parts: string[] = [];
      let node = el;
      for (let depth = 0; node && depth < 64; depth++) {
        const suffix = nthSuffix(node);
        const tag = String(node.tagName || "*").toLowerCase();
        parts.unshift(tag + suffix);
        node = node.parentElement;
      }
      if (node) return "";
      const path = parts.join(">");
      return path.length > 200 ? "" : path;
    };
    let nodes: any = [];
    try {
      nodes = doc.querySelectorAll(
        "button, a[href], input, select, textarea, summary, details, [role='button'], [aria-expanded], [data-state]",
      );
    } catch {
      return { candidates: out, truncated: truncated };
    }
    const total = Math.min(Number(nodes && nodes.length) || 0, 200);
    for (let i = 0; i < total; i++) {
      let el: any = null;
      try {
        el = nodes[i];
      } catch {
        continue;
      }
      if (!el) continue;
      let rect: any = null;
      try {
        rect = el.getBoundingClientRect();
      } catch {
        continue;
      }
      if (!rect || !(Number(rect.width) > 0 && Number(rect.height) > 0)) continue;
      const tag = String(el.tagName || "").toLowerCase();
      const selector = selPath(el);
      if (!tag || !selector) continue;
      if (out.length >= max) {
        truncated = true;
        break;
      }
      let role = "";
      let hasExpanded = false;
      try {
        role = String(el.getAttribute && el.getAttribute("role") || "").toLowerCase();
        hasExpanded = Boolean(el.hasAttribute && el.hasAttribute("aria-expanded"));
      } catch {
        role = "";
        hasExpanded = false;
      }
      const isForm = tag === "input" || tag === "select" || tag === "textarea";
      const isClick =
        tag === "button" ||
        tag === "a" ||
        tag === "summary" ||
        tag === "details" ||
        role === "button" ||
        hasExpanded;
      const action = isForm ? "focus-visible" : isClick ? "click" : "hover";
      out.push({ selector: selector, tag: tag, action: action });
    }
  } catch {}
  return { candidates: out, truncated: truncated };
};

export const INTERACTION_SNAPSHOT_SNIPPET = function (arg: {
  selector?: string;
}): { styles: Record<string, string>; attrs: Record<string, string> } | null {
  const g = globalThis as any;
  const scrubUrlToken = function (raw: string): string {
    let text = String(raw || "").trim();
    if (/^data:/i.test(text)) {
      const m = /^data:([^;,#?\s]*)/i.exec(text);
      const mime = m && m[1] ? m[1].trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "").slice(0, 120) : "";
      return mime ? "data:" + mime : "data:";
    }
    if (/^(blob|filesystem|view-source):/i.test(text)) {
      const colon = text.indexOf(":");
      const scheme = colon > 0 ? text.slice(0, colon).toLowerCase() : text.toLowerCase();
      const rest = colon > 0 ? text.slice(colon + 1) : "";
      if (/^(?:blob|filesystem|view-source|data):/i.test(rest.trim())) {
        return scheme + ":" + scrubUrlToken(rest.trim());
      }
      const httpIdx = rest.search(
        /(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*[@?#/\\]))/i,
      );
      const inner = httpIdx >= 0 ? rest.slice(httpIdx) : rest;
      return scheme + ":" + inner.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1").replace(/[?#][\s\S]*$/, "");
    }
    if (/^(javascript|vbscript|mailto|tel|urn):/i.test(text)) {
      return text.slice(0, text.indexOf(":")).toLowerCase() + ":";
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
    if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
      return scheme[1].toLowerCase() + ":";
    }
    let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
    out = out.replace(/[?#][\s\S]*$/, "");
    return out;
  };
  const scrubValue = function (value: any): string {
    let text = String(value == null ? "" : value);
    const SECRET_KEY_SOURCE =
      "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
    const AUTH_RE =
      /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
    const BEARER_RE =
      /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
    const BASIC_RE =
      /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
    const redactValueToken = function (v: string): string {
      if (!v) return v;
      const first = v.charAt(0);
      if (first === '"' || first === "'") {
        return v.length >= 2 && v.charAt(v.length - 1) === first
          ? first + "[redacted]" + first
          : "[redacted]";
      }
      let end = v.length;
      while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
      return "[redacted]" + v.slice(end);
    };
    const PROSE_PREFIX_RE = new RegExp(
      "(^|[^A-Za-z0-9_$])([\"']?)(" +
        SECRET_KEY_SOURCE +
        ")\\2(\\s+(?:is|are|was|were)\\s+)",
      "gi",
    );
    const KV_PREFIX_RE = new RegExp(
      "(^|[^A-Za-z0-9_$])([\"']?)(" +
        SECRET_KEY_SOURCE +
        ")\\2(\\s*[:=]\\s*)",
      "gi",
    );
    const scanSecretValue = function (input: string, start: number): number {
      const len = input.length;
      const first = input.charAt(start);
      if (first === '"' || first === "'") {
        let i = start + 1;
        let escaped = false;
        while (i < len) {
          const c = input.charAt(i);
          if (escaped) escaped = false;
          else if (c === "\\") escaped = true;
          else if (c === first) {
            i++;
            break;
          }
          i++;
        }
        return i;
      }
      if (first === "{" || first === "[") {
        let depth = 0;
        let quote = "";
        let escaped = false;
        let i = start;
        while (i < len) {
          const c = input.charAt(i);
          if (quote) {
            if (escaped) escaped = false;
            else if (c === "\\") escaped = true;
            else if (c === quote) quote = "";
            i++;
            continue;
          }
          if (c === '"' || c === "'" || c === "`") {
            quote = c;
            i++;
            continue;
          }
          if (c === "{" || c === "[") depth++;
          else if (c === "}" || c === "]") {
            depth--;
            if (depth <= 0) {
              i++;
              break;
            }
          }
          i++;
        }
        return i;
      }
      let end = start;
      while (end < len && !/[\s,;}\]<>"']/.test(input.charAt(end))) end++;
      return end;
    };
    const redactAssignments = function (input: string, re: RegExp): string {
      let out = "";
      let cursor = 0;
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(input)) !== null) {
        const prefixEnd = match.index + match[0].length;
        if (prefixEnd >= input.length) {
          re.lastIndex = prefixEnd + 1;
          continue;
        }
        const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
        out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
        cursor = valueEnd;
        re.lastIndex = valueEnd;
      }
      return out + input.slice(cursor);
    };
    text = text.replace(/data:[^\s"'<>)]*/gi, function (m: string): string {
      return scrubUrlToken(m);
    });
    text = text.replace(/url\(\s*(['"]?)([^)]*?)\1\s*\)/gi, function (
      _m: string,
      _q: string,
      inner: string,
    ): string {
      return "url(" + scrubUrlToken(inner) + ")";
    });
    text = text.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>)]*[@?#/\\]))[^\s"'<>)]*/gi, function (
      m: string,
    ): string {
      return scrubUrlToken(m);
    });
    text = text.replace(
      /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
      function (_m: string, scheme: string): string {
        return String(scheme).toLowerCase() + ":";
      },
    );
    text = text.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>)]*/gi, function (m: string): string {
      return scrubUrlToken(m);
    });
    text = text.replace(/(^|[\s"'(=,])((?:[\\/]{2})[^\s"'<>)]*)/g, function (
      _m: string,
      lead: string,
      url: string,
    ): string {
      return lead + scrubUrlToken(url);
    });
    text = text.replace(AUTH_RE, function (_m: string, key: string, sep: string): string {
      return key + sep + "[redacted]";
    });
    text = text.replace(BEARER_RE, function (_m: string, prefix: string): string {
      return prefix + " [redacted]";
    });
    text = text.replace(BASIC_RE, function (_m: string, prefix: string): string {
      return prefix + " [redacted]";
    });
    text = redactAssignments(text, PROSE_PREFIX_RE);
    text = redactAssignments(text, KV_PREFIX_RE);
    text = text.replace(
      /(^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s"'<>)]*[?#][^\s"'<>)]*/g,
      function (_m: string, lead: string): string {
        return lead + "[redacted]";
      },
    );
    text = text.replace(/\s+/g, " ").trim();
    return text.length > 160 ? text.slice(0, 160) : text;
  };
  try {
    const doc = g.document;
    const selector = arg && typeof arg.selector === "string" ? arg.selector : "";
    if (!doc || !selector) return null;
    let el: any = null;
    try {
      el = doc.querySelector(selector);
    } catch {
      return null;
    }
    if (!el) return null;
    const props = [
      "opacity",
      "transform",
      "color",
      "background-color",
      "background-image",
      "background-position",
      "background-size",
      "filter",
      "box-shadow",
      "border-radius",
      "letter-spacing",
      "font-weight",
      "width",
      "height",
      "translate",
      "rotate",
      "scale",
      "outline-color",
      "outline-width",
    ];
    const styles: Record<string, string> = {};
    try {
      const cs = g.getComputedStyle(el);
      for (let i = 0; i < props.length; i++) {
        let value = "";
        try {
          value = String(cs.getPropertyValue(props[i]) || "").trim();
        } catch {
          value = "";
        }
        if (!value) continue;
        const cleaned = scrubValue(value);
        if (cleaned) styles[props[i]] = cleaned;
      }
    } catch {}
    const attrs: Record<string, string> = {};
    const attrNames = [
      "class",
      "aria-expanded",
      "aria-pressed",
      "aria-hidden",
      "data-state",
      "open",
      "disabled",
    ];
    for (let i = 0; i < attrNames.length; i++) {
      const name = attrNames[i];
      let value: any = null;
      try {
        value = el.getAttribute ? el.getAttribute(name) : null;
      } catch {
        value = null;
      }
      if (value !== null && value !== undefined && String(value) !== "") {
        const cleaned = scrubValue(value);
        if (cleaned) attrs[name] = cleaned;
      }
    }
    return { styles: styles, attrs: attrs };
  } catch {
    return null;
  }
};

function frameComparatorSource(): string {
  return `async (arg) => {
    const decode = async (url) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error("PNG data URL could not be read");
      const bitmap = await createImageBitmap(await response.blob());
      const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = surface.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("2D canvas unavailable for image decoding");
      ctx.drawImage(bitmap, 0, 0);
      return {
        bitmap: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data,
      };
    };
    const signatureOf = (bitmap) => {
      const size = 8;
      const surface = new OffscreenCanvas(size, size);
      const ctx = surface.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("2D canvas unavailable for signature");
      ctx.drawImage(bitmap, 0, 0, size, size);
      const px = ctx.getImageData(0, 0, size, size).data;
      const signature = [];
      for (let i = 0; i < px.length; i += 4) {
        const lum = (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
        signature.push(Math.round(Math.max(0, Math.min(1, lum)) * 1000) / 1000);
      }
      return signature;
    };
    try {
      const ref = await decode(arg.reference);
      const build = await decode(arg.build);
      const referenceSignature = signatureOf(ref.bitmap);
      const buildSignature = signatureOf(build.bitmap);
      if (ref.width !== build.width || ref.height !== build.height) {
        return {
          referenceSignature: referenceSignature,
          buildSignature: buildSignature,
          changedPixelFraction: null,
          widthMismatch: true,
        };
      }
      const threshold = Math.max(0, Math.min(1, Number(arg.threshold) || 0));
      const metrics = (${diffRgbaYiq.toString()})(ref.data, build.data, threshold);
      return {
        referenceSignature: referenceSignature,
        buildSignature: buildSignature,
        changedPixelFraction: metrics.changedPixelFraction,
        widthMismatch: false,
      };
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  }`;
}

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message.replace(/\s+/g, " ").trim() : String(err);

export function withStepTimeout<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      for (const cleanup of cleanups) cleanup();
      cb();
    };
    if (signal?.aborted) {
      Promise.resolve(promise).catch(() => {});
      finish(() => reject(new Error("motion fidelity verification cancelled")));
      return;
    }
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`${label} timed out after ${ms}ms`)));
    }, ms);
    timer.unref?.();
    cleanups.push(() => clearTimeout(timer));
    if (signal) {
      const onAbort = () => {
        finish(() => reject(new Error("motion fidelity verification cancelled")));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    }
    Promise.resolve(promise).then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

const settle = async (page: any, ms: number, signal?: AbortSignal): Promise<void> => {
  if (ms <= 0 || signal?.aborted) return;
  const operation =
    typeof page?.waitForTimeout === "function"
      ? Promise.resolve().then(() => page.waitForTimeout(ms))
      : new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
        });
  if (!signal) {
    await operation.catch(() => undefined);
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      operation.catch(() => undefined),
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
};

function normalizeTimeoutMs(value: unknown): number {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) {
    return Math.min(
      MOTION_FIDELITY_LIMITS.maxTimeoutMs,
      Math.max(1, Math.round(n)),
    );
  }
  return MOTION_FIDELITY_LIMITS.defaultTimeoutMs;
}

const closeWithinGrace = async (target: { close(): unknown } | undefined): Promise<void> => {
  if (!target) return;
  await Promise.race([
    Promise.resolve()
      .then(() => target.close())
      .catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, MOTION_FIDELITY_LIMITS.closeGraceMs);
      timer.unref?.();
    }),
  ]);
};

function sanitizeSignature(value: unknown): number[] {
  return listOf(value)
    .slice(0, 256)
    .map((v) => {
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    });
}

function sanitizeRects(value: unknown): FilmstripFrame["rects"] {
  const out: Array<{ selector: string; x: number; y: number; width: number; height: number }> = [];
  for (const raw of listOf(value)) {
    const rec = obj(raw);
    if (!rec || typeof rec.selector !== "string" || !rec.selector) continue;
    out.push({
      selector: rec.selector,
      x: finiteOrNull(rec.x) ?? 0,
      y: finiteOrNull(rec.y) ?? 0,
      width: finiteOrNull(rec.width) ?? 0,
      height: finiteOrNull(rec.height) ?? 0,
    });
    if (out.length >= 32) break;
  }
  return out;
}

interface ProbeCandidate {
  selector: string;
  tag: string;
  action: "hover" | "focus-visible" | "click";
}

function sanitizeInteractionDiscovery(value: unknown): {
  candidates: ProbeCandidate[];
  truncated: boolean;
} {
  const rec = obj(value);
  const rawCandidates = Array.isArray(value) ? value : listOf(rec?.candidates);
  let truncated = rec?.truncated === true;
  const out: ProbeCandidate[] = [];
  for (const raw of rawCandidates) {
    const item = obj(raw);
    if (!item || typeof item.selector !== "string" || !item.selector) continue;
    const action: ProbeCandidate["action"] =
      item.action === "focus-visible"
        ? "focus-visible"
        : item.action === "click"
          ? "click"
          : "hover";
    if (out.length >= MOTION_FIDELITY_LIMITS.maxInteractionCandidates) {
      truncated = true;
      continue;
    }
    out.push({
      selector: item.selector,
      tag: typeof item.tag === "string" ? item.tag : "",
      action,
    });
  }
  return { candidates: out, truncated };
}

export function sanitizeAlignedSweep(raw: unknown): AlignedSweepRaw {
  const rec = obj(raw);
  let truncated = rec?.truncated === true;
  const limitations: string[] = [];
  const addLim = (message: string): void => {
    const clean = sanitizeMotionFidelityReason(message);
    if (!clean || limitations.includes(clean) || limitations.length >= 10) return;
    limitations.push(clean);
  };
  const rawFractions = listOf(rec?.fractions);
  if (rawFractions.length > 12) {
    truncated = true;
    addLim("aligned scroll fractions capped at 12");
  }
  const fractions = rawFractions
    .map((f) => finiteOrNull(f))
    .filter((f): f is number => f !== null)
    .slice(0, 12);
  const rawScrollYs = listOf(rec?.scrollYs);
  if (rawScrollYs.length > 12) {
    truncated = true;
    addLim("aligned scroll positions capped at 12");
  }
  const scrollYs = rawScrollYs
    .map((y) => finiteOrNull(y) ?? 0)
    .slice(0, 12);
  const rawTracks = listOf(rec?.tracks);
  const tracks: AlignedSweepRaw["tracks"] = [];
  for (const rawTrack of rawTracks) {
    const track = obj(rawTrack);
    if (!track || typeof track.selector !== "string" || !track.selector) continue;
    const selector = redactMotionLabel(track.selector, MAX_SELECTOR_CHARS);
    if (!selector) continue;
    const channels: AlignedSweepRaw["tracks"][number]["channels"] = [];
    for (const rawChannel of listOf(track.channels)) {
      const channel = obj(rawChannel);
      if (!channel || typeof channel.property !== "string" || !channel.property) continue;
      if (channels.length >= 16) {
        truncated = true;
        addLim("aligned scroll channels capped at 16");
        break;
      }
      const rawSamples = listOf(channel.samples);
      if (rawSamples.length > 12) {
        truncated = true;
        addLim("aligned scroll channel samples capped at 12");
      }
      const samples: Array<{ y: number; value: string }> = [];
      for (const rawSample of rawSamples) {
        const sample = obj(rawSample);
        if (!sample) continue;
        const y = finiteOrNull(sample.y);
        if (y === null) continue;
        samples.push({
          y,
          value: redactMotionStyle(
            typeof sample.value === "string" ? sample.value : String(sample.value ?? ""),
            MOTION_EVIDENCE_LIMITS.maxValueChars,
          ),
        });
        if (samples.length >= 12) break;
      }
      if (samples.length === 0) continue;
      channels.push({ property: channel.property, samples });
    }
    if (channels.length === 0) continue;
    if (tracks.length >= MOTION_FIDELITY_LIMITS.maxTracks) {
      truncated = true;
      addLim(`aligned scroll tracks capped at ${MOTION_FIDELITY_LIMITS.maxTracks}`);
      break;
    }
    tracks.push({
      selector,
      tag: typeof track.tag === "string" ? redactMotionLabel(track.tag, 120) : "",
      kind: track.kind === "enter" ? "enter" : "scrub",
      startPx: finiteOrNull(track.startPx) ?? 0,
      endPx: finiteOrNull(track.endPx) ?? 0,
      pin: track.pin === true,
      pinSpacingPx: finiteOrNull(track.pinSpacingPx),
      snap: null,
      scrollMode: "document",
      channels,
      mechanism: "unknown",
      provenance: "observed-time-series",
      confidence: finiteOrNull(track.confidence) ?? 0.7,
      gaps: [],
    });
  }
  for (const rawLimitation of listOf(rec?.limitations)) {
    if (typeof rawLimitation === "string") addLim(rawLimitation);
  }
  if (truncated && limitations.length === 0) {
    addLim("aligned scroll evidence was truncated");
  }
  return {
    maxScrollPx: finiteOrNull(rec?.maxScrollPx) ?? 0,
    fractions,
    scrollYs,
    tracks,
    truncated,
    limitations,
  };
}

export function alignedSweepToScrollRaw(sweep: AlignedSweepRaw): ScrollEvidenceRaw {
  const limitations = sweep.truncated
    ? Array.from(new Set([...sweep.limitations, "aligned scroll evidence was truncated"]))
    : sweep.limitations.slice();
  return {
    scrollMode: "document",
    maxScrollPx: sweep.maxScrollPx,
    steps: sweep.fractions.length,
    tracks: sweep.tracks.map((track) => ({ ...track, channels: track.channels.slice() })),
    truncated: sweep.truncated,
    limitations,
  };
}

const stylesEqual = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
};

// Host-side defense in depth: re-redact (before cap) and bound keys/entries.
function interactionSnapshot(value: unknown): {
  styles: Record<string, string>;
  attrs: Record<string, string>;
} | null {
  const rec = obj(value);
  if (!rec) return null;
  const styles: Record<string, string> = {};
  const attrs: Record<string, string> = {};
  for (const [key, raw] of Object.entries(obj(rec.styles) ?? {}).slice(0, 32)) {
    if (typeof raw !== "string") continue;
    const safeKey = key.trim().slice(0, 64);
    if (!safeKey) continue;
    const clean = redactMotionText(raw, 160);
    if (clean) styles[safeKey] = clean;
  }
  for (const [key, raw] of Object.entries(obj(rec.attrs) ?? {}).slice(0, 16)) {
    if (typeof raw !== "string") continue;
    const safeKey = key.trim().slice(0, 64);
    if (!safeKey) continue;
    const clean = redactMotionText(raw, 160);
    if (clean) attrs[safeKey] = clean;
  }
  return { styles, attrs };
}

const INTERACTION_STEP_TIMEOUT_MS = 10_000;

async function probeInteractions(
  page: any,
  candidates: ProbeCandidate[],
  signal: AbortSignal,
  stopped: () => boolean,
): Promise<{ interactions: MotionInteraction[]; steps: number; skipped: number }> {
  const interactions: MotionInteraction[] = [];
  let steps = 0;
  let skipped = 0;
  const step = <T>(promise: Promise<T>, label: string): Promise<T> =>
    withStepTimeout(promise, INTERACTION_STEP_TIMEOUT_MS, signal, label);
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (stopped() || signal.aborted) break;
    const selector = redactMotionLabel(candidate.selector, MAX_SELECTOR_CHARS);
    if (!selector) continue;
    try {
      const restRaw = await step(
        page.evaluate(INTERACTION_SNAPSHOT_SNIPPET, { selector: candidate.selector }),
        "interaction snapshot",
      );
      const rest = interactionSnapshot(restRaw);
      if (!rest) {
        skipped++;
        continue;
      }
      let locator: any = null;
      try {
        locator = page.locator(candidate.selector).first();
        const count =
          typeof locator.count === "function"
            ? await step(Promise.resolve(locator.count()), "interaction count")
            : 0;
        if (!count) {
          skipped++;
          continue;
        }
      } catch {
        skipped++;
        continue;
      }
      if (stopped() || signal.aborted) break;
      steps++;
      if (candidate.action === "focus-visible") {
        await step(Promise.resolve(locator.focus({ timeout: 1500 })), "interaction action");
      } else if (candidate.action === "click") {
        await step(Promise.resolve(locator.click({ timeout: 1500 })), "interaction action");
      } else {
        await step(Promise.resolve(locator.hover({ timeout: 1500 })), "interaction action");
      }
      await settle(page, MOTION_FIDELITY_LIMITS.interactionSettleMs, signal);
      if (stopped() || signal.aborted) break;
      const acting = interactionSnapshot(
        await step(
          page.evaluate(INTERACTION_SNAPSHOT_SNIPPET, { selector: candidate.selector }),
          "interaction snapshot",
        ),
      );
      if (!acting) {
        skipped++;
        continue;
      }
      let left: { styles: Record<string, string>; attrs: Record<string, string> } | null = null;
      try {
        if (candidate.action === "focus-visible") {
          await step(
            page.evaluate(function (sel: string) {
              const doc = (globalThis as any).document;
              const el = doc && doc.querySelector ? doc.querySelector(sel) : null;
              if (el && typeof el.blur === "function") el.blur();
            }, candidate.selector),
            "interaction reverse action",
          );
        } else if (candidate.action === "click") {
          const reverseLocator = page.locator(candidate.selector).first();
          await step(
            Promise.resolve(reverseLocator.click({ timeout: 1500 })),
            "interaction reverse action",
          );
        } else if (typeof page.mouse?.move === "function") {
          await step(
            Promise.resolve(page.mouse.move(0, 0)),
            "interaction reverse action",
          );
        }
      } catch {
        if (stopped() || signal.aborted) break;
      }
      await settle(page, MOTION_FIDELITY_LIMITS.interactionSettleMs, signal);
      if (stopped() || signal.aborted) break;
      left = interactionSnapshot(
        await step(
          page.evaluate(INTERACTION_SNAPSHOT_SNIPPET, { selector: candidate.selector }),
          "interaction snapshot",
        ),
      );
      const reverse = Boolean(
        left &&
          stylesEqual(rest.styles, left.styles) &&
          stylesEqual(rest.attrs, left.attrs),
      );
      const actingName =
        candidate.action === "click"
          ? "click"
          : candidate.action === "focus-visible"
            ? "focus"
            : "hover";
      const states: MotionInteraction["states"] = [
        { name: "rest", styles: rest.styles, attrs: rest.attrs, timestampMs: 0 },
        {
          name: actingName,
          styles: acting.styles,
          attrs: acting.attrs,
          timestampMs: MOTION_FIDELITY_LIMITS.interactionSettleMs,
        },
      ];
      if (left) {
        states.push({
          name: "reverse",
          styles: left.styles,
          attrs: left.attrs,
          timestampMs: MOTION_FIDELITY_LIMITS.interactionSettleMs * 2,
        });
      }
      interactions.push({
        id: `mfid-interaction-${interactions.length + 1}`,
        triggerSelector: selector,
        action: candidate.action,
        targetSelector: selector,
        states,
        channels: [],
        timing: {
          durationMs: null,
          delayMs: null,
          staggerMs: null,
          iterations: null,
          direction: null,
          fill: null,
          easing: { raw: null, normalized: null, source: "unknown", fitError: null },
        },
        reverse,
        provenance: "observed-time-series",
        confidence: 0.6,
        gaps: [],
      });
    } catch {
      if (stopped() || signal.aborted) break;
      skipped++;
      /* unreachable interaction candidate is skipped, never fatal */
    }
  }
  return { interactions, steps, skipped };
}

export async function verifyMotionFidelity(
  args: MotionFidelityOptions,
): Promise<MotionFidelityResult> {
  const inconclusive = (
    reason: string,
    extraLimitations: string[] = [],
  ): MotionFidelityResult => {
    const safe = sanitizeMotionFidelityReason(reason) || "motion fidelity verification failed";
    const limitations = [safe, ...extraLimitations]
      .map((item) => sanitizeMotionFidelityReason(item))
      .filter(Boolean)
      .slice(0, MAX_LIMITATIONS);
    return {
      status: "inconclusive",
      metrics: emptyMetrics(),
      deltas: [],
      aligned: { scrollSamples: 0, timeSamples: 0, interactionSteps: 0, viewport: "unknown" },
      limitations,
      error: safe,
    };
  };
  if (
    typeof args?.referenceUrl !== "string" ||
    !args.referenceUrl.trim() ||
    typeof args?.buildUrl !== "string" ||
    !args.buildUrl.trim()
  ) {
    return inconclusive("motion fidelity verification requires referenceUrl and buildUrl.");
  }
  const cancelReason = "motion fidelity verification was cancelled by the client.";
  if (args.signal?.aborted) return inconclusive(cancelReason);

  const budget = normalizeTimeoutMs(args.timeoutMs);
  const stopController = new AbortController();
  const closers: Array<{ close(): unknown }> = [];
  let disposed = false;
  let disposedReason = "";
  const own = <T extends { close?: () => unknown }>(target: T): T => {
    if (!target || typeof target.close !== "function") return target;
    if (disposed) {
      void closeWithinGrace(target as { close(): unknown });
      return target;
    }
    closers.push(target as { close(): unknown });
    return target;
  };
  const closeAll = async (): Promise<void> => {
    const targets = closers.splice(0).reverse();
    if (targets.length === 0) return;
    await Promise.race([
      Promise.allSettled(
        targets.map((target) =>
          Promise.resolve()
            .then(() => target.close())
            .catch(() => undefined),
        ),
      ),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, MOTION_FIDELITY_LIMITS.closeGraceMs);
        timer.unref?.();
      }),
    ]);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDeadline!: (result: MotionFidelityResult) => void;
  const deadlineHit = new Promise<MotionFidelityResult>((resolve) => {
    resolveDeadline = resolve;
  });
  timer = setTimeout(() => {
    if (disposed) return;
    disposed = true;
    disposedReason = `motion fidelity verification exceeded its ${budget}ms deadline; the run was abandoned and its browser resources were closed.`;
    stopController.abort();
    resolveDeadline(inconclusive(disposedReason));
  }, budget);
  timer.unref?.();

  let resolveCancelled!: (result: MotionFidelityResult) => void;
  const cancelledHit = new Promise<MotionFidelityResult>((resolve) => {
    resolveCancelled = resolve;
  });
  let onClientAbort: (() => void) | undefined;
  if (args.signal) {
    onClientAbort = () => {
      if (disposed) return;
      disposed = true;
      disposedReason = cancelReason;
      stopController.abort();
      resolveCancelled(inconclusive(disposedReason));
    };
    args.signal.addEventListener("abort", onClientAbort, { once: true });
  }
  const stopped = (): boolean =>
    disposed || stopController.signal.aborted || args.signal?.aborted === true;
  const stopReason = (): string => disposedReason || cancelReason;
  const abortError = (): Error => new Error(stopReason());

  const work = (async (): Promise<MotionFidelityResult> => {
    try {
      const loader = args.loader ?? (() => import("playwright" as string));
      let chromium: any;
      try {
        ({ chromium } = await loader());
      } catch {
        return inconclusive(CAPTURE_INSTALL_HINT);
      }
      if (stopped()) return inconclusive(stopReason());

      let browser: any;
      try {
        browser = own(
          await (args.proxyServer
            ? chromium.launch({ proxy: { server: args.proxyServer, bypass: "<-loopback>" } })
            : chromium.launch()),
        );
      } catch (err) {
        return inconclusive(
          `could not launch Chromium for motion fidelity verification: ${messageOf(err)}`,
        );
      }
      if (stopped()) return inconclusive(stopReason());

      const viewportName: ViewportName = args.viewport === "mobile" ? "mobile" : "desktop";
      const profile = resolveViewport(viewportName);
      const { width, height, ...contextOpts } = profile;
      const viewport = { width, height };
      const waitStrategy: WaitStrategy = args.waitStrategy ?? "load";
      const includePixels = args.includePixels !== false;
      const alignedViewport = `${viewportName} ${width}x${height}`;

      const captureSide = async (
        side: "reference" | "build",
        url: string,
        sharedCandidates?: ProbeCandidate[],
      ): Promise<{
        graph: MotionEvidenceGraph;
        frames: FilmstripFrame[];
        shots: Array<Buffer | null>;
        candidates: ProbeCandidate[];
        interactionSteps: number;
        sweep: AlignedSweepRaw;
        limitations: string[];
      }> => {
        if (stopped()) throw abortError();
        const captureLimitations: string[] = [];
        const context = own(
          await browser.newContext({
            viewport,
            ...contextOpts,
            serviceWorkers: "block",
          }),
        );
        if (stopped()) throw abortError();
        const page = own(await context.newPage());
        if (typeof page?.setDefaultTimeout === "function") {
          page.setDefaultTimeout(15_000);
        }
        await installSnippetShims(page);
        const nativeKey = "__mfid_native_" + randomUUID().replace(/-/g, "");
        try {
          await withStepTimeout(
            Promise.resolve(
              page.addInitScript(function (key: string) {
                const g = globalThis as any;
                try {
                  const snapshot = {
                    setTimeout: typeof g.setTimeout === "function" ? g.setTimeout : null,
                    clearTimeout: typeof g.clearTimeout === "function" ? g.clearTimeout : null,
                    requestAnimationFrame:
                      typeof g.requestAnimationFrame === "function"
                        ? g.requestAnimationFrame
                        : null,
                  };
                  Object.defineProperty(g, key, {
                    value: snapshot,
                    writable: false,
                    configurable: false,
                    enumerable: false,
                  });
                } catch {}
              }, nativeKey),
            ),
            MOTION_FIDELITY_LIMITS.stepEvaluateTimeoutMs,
            stopController.signal,
            "native timer snapshot",
          );
        } catch {
          /* native snapshot is best-effort; snippets fall back to page globals */
        }
        let recorder: any = null;
        try {
          recorder = await installMotionRecorder(page, { cdp: true });
          own({ close: () => recorder?.dispose?.() });
        } catch {
          recorder = null;
        }
        if (stopped()) throw abortError();
        try {
          await page.goto(url, {
            waitUntil: waitStrategy,
            timeout: MOTION_FIDELITY_LIMITS.gotoTimeoutMs,
          });
        } catch (err) {
          throw new Error(`could not load the ${side} page: ${messageOf(err)}`);
        }
        if (stopped()) throw abortError();
        await settle(page, MOTION_FIDELITY_LIMITS.settleMs, stopController.signal);
        if (stopped()) throw abortError();
        let runtime: any = null;
        if (recorder) {
          try {
            runtime = await withStepTimeout(
              Promise.resolve(recorder.read()),
              MOTION_FIDELITY_LIMITS.stepEvaluateTimeoutMs,
              stopController.signal,
              "motion recorder read",
            );
          } catch {
            runtime = null;
            captureLimitations.push("motion recorder read failed; runtime evidence unavailable on this side");
          }
        } else {
          captureLimitations.push("motion recorder unavailable; runtime and CDP evidence unavailable on this side");
        }
        if (stopped()) throw abortError();
        let sweepRaw: unknown;
        try {
          sweepRaw = await withStepTimeout(
            Promise.resolve(
              page.evaluate(ALIGNED_SWEEP_SNIPPET, {
                fractions: SCROLL_FRACTIONS,
                settleMs: 60,
                maxElements: MOTION_FIDELITY_LIMITS.maxElements,
                maxTracks: MOTION_FIDELITY_LIMITS.maxTracks,
                nativeKey,
              }),
            ),
            MOTION_FIDELITY_LIMITS.sweepEvaluateTimeoutMs,
            stopController.signal,
            "aligned scroll sweep",
          );
        } catch (err) {
          if (stopped()) throw abortError();
          throw new Error(`aligned scroll sweep failed on the ${side} page: ${messageOf(err)}`);
        }
        if (stopped()) throw abortError();
        const sweep = sanitizeAlignedSweep(sweepRaw);
        captureLimitations.push(...sweep.limitations);
        const frames: FilmstripFrame[] = [];
        const shots: Array<Buffer | null> = [];
        if (includePixels) {
          for (const fraction of FILMSTRIP_FRACTIONS) {
            if (stopped()) throw abortError();
            let checkpoint: any = null;
            try {
              checkpoint = await withStepTimeout(
                Promise.resolve(
                  page.evaluate(CHECKPOINT_SNIPPET, { fraction, nativeKey }),
                ),
                MOTION_FIDELITY_LIMITS.stepEvaluateTimeoutMs,
                stopController.signal,
                "viewport checkpoint",
              );
            } catch {
              checkpoint = null;
            }
            if (stopped()) throw abortError();
            let shot: Buffer | null = null;
            try {
              const rawShot = await withStepTimeout(
                Promise.resolve(page.screenshot({ fullPage: false })),
                MOTION_FIDELITY_LIMITS.screenshotTimeoutMs,
                stopController.signal,
                "viewport screenshot",
              );
              shot = Buffer.isBuffer(rawShot) ? rawShot : Buffer.from(rawShot || []);
              if (shot.length === 0) shot = null;
            } catch {
              shot = null;
            }
            const rects = sanitizeRects(checkpoint?.rects);
            frames.push({
              atMs: Math.round(fraction * 1000),
              scrollY: finiteOrNull(checkpoint?.scrollY) ?? 0,
              shotHash: shot
                ? createHash("sha256").update(shot).digest("hex").slice(0, 16)
                : "",
              signature: [],
              changedFraction: 0,
              rects,
              viewport: { width, height },
            });
            shots.push(shot);
          }
        }
        let candidates: ProbeCandidate[];
        if (sharedCandidates) {
          candidates = sharedCandidates;
        } else {
          try {
            const discoveryRaw = await withStepTimeout(
              Promise.resolve(
                page.evaluate(INTERACTIVE_DISCOVERY_SNIPPET, {
                  maxCandidates: MOTION_FIDELITY_LIMITS.maxInteractionCandidates,
                }),
              ),
              MOTION_FIDELITY_LIMITS.stepEvaluateTimeoutMs,
              stopController.signal,
              "interaction discovery",
            );
            const discovery = sanitizeInteractionDiscovery(discoveryRaw);
            candidates = discovery.candidates;
            if (discovery.truncated) {
              captureLimitations.push(
                `Aligned interaction candidates capped at ${MOTION_FIDELITY_LIMITS.maxInteractionCandidates}.`,
              );
            }
          } catch {
            if (stopped()) throw abortError();
            candidates = [];
          }
        }
        let interactions: MotionInteraction[] = [];
        let interactionSteps = 0;
        if (candidates.length > 0) {
          const probe = await probeInteractions(
            page,
            candidates,
            stopController.signal,
            stopped,
          );
          interactions = probe.interactions;
          interactionSteps = probe.steps;
          if (probe.skipped > 0) {
            captureLimitations.push(
              `Aligned interactions: ${probe.skipped} candidate(s) were unreachable or skipped.`,
            );
          }
        }
        if (stopped()) throw abortError();
        if (recorder?.cdp) {
          try {
            // Flush pending CDP animation events collected during the scroll/interaction sweep.
            await withStepTimeout(
              Promise.resolve(recorder.read()),
              MOTION_FIDELITY_LIMITS.stepEvaluateTimeoutMs,
              stopController.signal,
              "motion recorder cdp flush",
            );
          } catch {
            captureLimitations.push("motion recorder CDP flush failed; late CDP animations may be missing on this side");
          }
        }
        let cdpEvents: import("./motion-cdp.js").CdpAnimationEvent[] = [];
        if (recorder?.cdp) {
          try {
            cdpEvents = Array.isArray(recorder.cdp.events) ? recorder.cdp.events.slice() : [];
          } catch {
            cdpEvents = [];
          }
        } else if (recorder) {
          captureLimitations.push("CDP animation session unavailable; CDP-only animations may be missing on this side");
        }
        let macroFields:
          | {
              scenes?: MotionEvidenceGraph["scenes"];
              textAnimations?: MotionEvidenceGraph["textAnimations"];
              visualTracks?: MotionEvidenceGraph["visualTracks"];
            }
          | undefined;
        try {
          const macroPromise = captureMacroMotion(url, {
            durationMs: MOTION_FIDELITY_LIMITS.macroDurationMs,
            timeoutMs: MOTION_FIDELITY_LIMITS.macroTimeoutMs,
            signal: stopController.signal,
            registerCleanup: (close) => {
              own({ close });
            },
            ...(args.viewport ? { viewport: args.viewport } : {}),
            ...(args.proxyServer ? { proxyServer: args.proxyServer } : {}),
            ...(args.loader ? { loader: args.loader } : {}),
          });
          const primary = await withStepTimeout(
            Promise.resolve(macroPromise),
            MOTION_FIDELITY_LIMITS.macroStepTimeoutMs,
            stopController.signal,
            "macro motion capture",
          );
          if (primary && primary.macro) {
            macroFields = {
              scenes: primary.macro.scenes,
              textAnimations: primary.macro.textAnimations,
              visualTracks: primary.macro.visualTracks,
            };
            for (const limitation of primary.macro.limitations ?? []) {
              captureLimitations.push(limitation);
            }
            if (primary.macro.truncated) {
              captureLimitations.push(
                "Macro filmstrip/text capture was truncated; visual and text comparisons may be partial.",
              );
            }
          } else {
            captureLimitations.push(
              "Macro capture returned no filmstrip evidence; visual tracks and text animations were not captured.",
            );
          }
        } catch (err) {
          if (stopped()) throw abortError();
          captureLimitations.push(
            "Macro capture unavailable; visual tracks and text animations were not captured: " +
              sanitizeMotionFidelityReason(messageOf(err)),
          );
        }
        const built = buildMotionEvidenceGraph({
          scroll: alignedSweepToScrollRaw(sweep),
          ...(runtime ? { runtime } : {}),
          cdp: cdpEvents,
          interactions,
          ...(macroFields ? { macro: macroFields } : {}),
        });
        const graph = built.graph;
        for (const warning of built.warnings ?? []) captureLimitations.push(warning);
        return {
          graph,
          frames,
          shots,
          candidates,
          interactionSteps,
          sweep,
          limitations: captureLimitations,
        };
      };

      const refCapture = await captureSide("reference", args.referenceUrl);
      if (stopped()) return inconclusive(stopReason());
      const buildCapture = await captureSide(
        "build",
        args.buildUrl,
        refCapture.candidates,
      );
      if (stopped()) return inconclusive(stopReason());

      const visualLimitations: string[] = [];
      const pixelDiffs: number[] = [];
      const refFrames = refCapture.frames.map((frame) => ({ ...frame, rects: frame.rects?.slice() }));
      const buildFrames = buildCapture.frames.map((frame) => ({ ...frame, rects: frame.rects?.slice() }));
      if (includePixels) {
        const pairCount = Math.min(refCapture.shots.length, buildCapture.shots.length);
        let comparatorReady = false;
        let comparatorPage: any = null;
        try {
          const comparatorContext = own(
            await browser.newContext({ serviceWorkers: "block" }),
          );
          if (stopped()) return inconclusive(stopReason());
          comparatorPage = own(await comparatorContext.newPage());
          if (typeof comparatorPage?.setDefaultTimeout === "function") {
            comparatorPage.setDefaultTimeout(15_000);
          }
          await comparatorPage.goto("about:blank", { waitUntil: "load", timeout: 10_000 });
          comparatorReady = true;
        } catch (err) {
          visualLimitations.push(
            `Filmstrip comparison page unavailable: ${sanitizeMotionFidelityReason(messageOf(err))}.`,
          );
        }
        if (comparatorReady && pairCount > 0) {
          let compareFn: ((arg: unknown) => Promise<unknown>) | null = null;
          try {
            compareFn = new Function(`return (${frameComparatorSource()});`)() as (
              arg: unknown,
            ) => Promise<unknown>;
          } catch (err) {
            visualLimitations.push(
              `Filmstrip comparator unavailable: ${sanitizeMotionFidelityReason(messageOf(err))}.`,
            );
          }
          if (compareFn) {
            for (let i = 0; i < pairCount; i++) {
              const refShot = refCapture.shots[i];
              const buildShot = buildCapture.shots[i];
              if (!refShot || !buildShot) {
                visualLimitations.push(
                  `Viewport screenshot unavailable at checkpoint ${i} on one side.`,
                );
                continue;
              }
              if (stopped()) return inconclusive(stopReason());
              try {
                const rawCompare = await withStepTimeout(
                  Promise.resolve(
                    comparatorPage.evaluate(compareFn, {
                      reference: `data:image/png;base64,${refShot.toString("base64")}`,
                      build: `data:image/png;base64,${buildShot.toString("base64")}`,
                      threshold: MOTION_FIDELITY_LIMITS.pixelThreshold,
                    }),
                  ),
                  MOTION_FIDELITY_LIMITS.stepEvaluateTimeoutMs,
                  stopController.signal,
                  "filmstrip comparison",
                );
                const rec = obj(rawCompare);
                if (rec && typeof rec.error === "string") {
                  visualLimitations.push(
                    `Filmstrip comparison failed at checkpoint ${i}: ${sanitizeMotionFidelityReason(rec.error)}.`,
                  );
                  continue;
                }
                if (rec && Array.isArray(rec.referenceSignature)) {
                  refFrames[i]!.signature = sanitizeSignature(rec.referenceSignature);
                }
                if (rec && Array.isArray(rec.buildSignature)) {
                  buildFrames[i]!.signature = sanitizeSignature(rec.buildSignature);
                }
                const changed = finiteOrNull(rec?.changedPixelFraction);
                if (changed !== null) {
                  const safeChanged = clamp01(changed);
                  pixelDiffs.push(safeChanged);
                  refFrames[i]!.changedFraction = safeChanged;
                  buildFrames[i]!.changedFraction = safeChanged;
                } else if (rec && rec.widthMismatch === true) {
                  visualLimitations.push(
                    `Visual pixel comparison skipped at checkpoint ${i}: screenshot dimensions differ.`,
                  );
                }
              } catch (err) {
                visualLimitations.push(
                  `Filmstrip comparison failed at checkpoint ${i}: ${sanitizeMotionFidelityReason(messageOf(err))}.`,
                );
              }
            }
          }
        }
        if (pairCount === 0) {
          visualLimitations.push("Visual filmstrip comparison skipped: no viewport screenshots were captured.");
        }
      } else {
        visualLimitations.push("Visual filmstrip comparison skipped (includePixels=false).");
      }

      const filmstrip = compareFilmstripFrames(refFrames, buildFrames, {
        maxFrames: FILMSTRIP_FRACTIONS.length,
      });
      const comparison = compareMotionEvidenceDetailed(
        refCapture.graph,
        buildCapture.graph,
      );
      const changedPixelFraction = mean(pixelDiffs);
      const visualPresent =
        includePixels &&
        (filmstrip.frameSimilarity !== null ||
          filmstrip.componentDeltaPx !== null ||
          changedPixelFraction !== null);
      const metrics: MotionFidelityMetrics = {
        ...comparison.metrics,
        visual: visualPresent
          ? {
              frameSimilarity: filmstrip.frameSimilarity,
              changedPixelFraction:
                changedPixelFraction === null ? null : roundTo(changedPixelFraction, 6),
              componentDeltaPx: filmstrip.componentDeltaPx,
            }
          : null,
      };

      const rawDeltas: RawDelta[] = comparison.allDeltas.map((delta) => ({ ...delta }));
      if (metrics.visual) {
        const sim = metrics.visual.frameSimilarity;
        const changed = metrics.visual.changedPixelFraction;
        const rectDelta = metrics.visual.componentDeltaPx;
        if (sim !== null && sim < 0.999) {
          rawDeltas.push({
            kind: "visual-frame",
            selector: null,
            severity: clamp01(1 - sim),
            reference: roundTo(sim, 4),
            build: changed === null ? null : roundTo(changed, 4),
            detail: `filmstrip frame similarity ${roundTo(sim, 4)} differs from 1`,
          });
        } else if (changed !== null && changed > 0.01) {
          rawDeltas.push({
            kind: "visual-frame",
            selector: null,
            severity: clamp01(changed),
            reference: sim === null ? null : roundTo(sim, 4),
            build: roundTo(changed, 4),
            detail: `aligned viewport changed pixel fraction ${roundTo(changed, 4)}`,
          });
        }
        if (rectDelta !== null && rectDelta > 8) {
          rawDeltas.push({
            kind: "visual-frame",
            selector: null,
            severity: clamp01(rectDelta / 50),
            reference: 8,
            build: roundTo(rectDelta, 3),
            detail: `matched element rect drift ${roundTo(rectDelta, 3)}px exceeds 8px`,
          });
        }
      }
      const finalizedDeltas = finalizeDeltasDetailed(rawDeltas);
      const deltas = finalizedDeltas.deltas;

      const limitations: string[] = [
        "Motion fidelity evidence only: metrics and deltas never change verify_build's legacy overall score or verdict.",
        "Unmeasured channels, timing, easing, pin/snap or interactions remain null; absent evidence is never counted as a match.",
        "Visual comparison covers aligned viewport screenshots only; opaque renderers (canvas/WebGL/workers/cross-origin frames), off-checkpoint states and non-scroll timelines are not fully verified.",
      ];
      if (refCapture.sweep.maxScrollPx !== buildCapture.sweep.maxScrollPx) {
        limitations.push(
          `Aligned scroll range differed (reference ${refCapture.sweep.maxScrollPx}px, build ${buildCapture.sweep.maxScrollPx}px); positions were matched by scroll fraction.`,
        );
      }
      if (refCapture.graph.truncated || buildCapture.graph.truncated) {
        limitations.push(
          "Motion evidence graphs were truncated by capture budgets; metrics cover only the collected evidence.",
        );
      }
      if (refCapture.graph.tracks.length === 0 && buildCapture.graph.tracks.length === 0) {
        limitations.push("No scroll/runtime motion tracks were observed on either page.");
      }
      if (finalizedDeltas.truncated) {
        limitations.push(
          `Deltas were capped at the ${finalizedDeltas.cap} worst of ${finalizedDeltas.total} entries.`,
        );
      }
      for (const item of [
        ...comparison.limitations,
        ...refCapture.limitations,
        ...buildCapture.limitations,
        ...visualLimitations,
        ...refCapture.graph.limitations,
        ...buildCapture.graph.limitations,
      ]) {
        limitations.push(item);
      }
      const uniqueLimitations: string[] = [];
      for (const item of limitations) {
        const clean = redactMotionText(item, DETAIL_LIMIT);
        if (!clean || uniqueLimitations.includes(clean)) continue;
        if (uniqueLimitations.length >= MAX_LIMITATIONS) break;
        uniqueLimitations.push(clean);
      }

      return {
        status: "comparable",
        metrics,
        deltas,
        aligned: {
          scrollSamples: Math.min(refCapture.sweep.fractions.length, buildCapture.sweep.fractions.length),
          timeSamples: includePixels
            ? Math.min(refCapture.frames.length, buildCapture.frames.length)
            : 0,
          interactionSteps: Math.min(
            refCapture.interactionSteps,
            buildCapture.interactionSteps,
          ),
          viewport: alignedViewport,
        },
        limitations: uniqueLimitations,
      };
    } catch (err) {
      if (stopped()) return inconclusive(stopReason());
      return inconclusive(`motion fidelity verification failed: ${messageOf(err)}`);
    }
  })();

  try {
    return await Promise.race([work, deadlineHit, cancelledHit]);
  } finally {
    if (timer) clearTimeout(timer);
    if (args.signal && onClientAbort) {
      args.signal.removeEventListener("abort", onClientAbort);
    }
    disposed = true;
    stopController.abort();
    await closeAll();
  }
}
