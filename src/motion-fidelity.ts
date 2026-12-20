// Motion-fidelity comparator and aligned verify_build runner.
// Pure comparison functions never throw and keep unmeasured evidence null.
// The runner is evidence-only: it captures reference/build with matched
// viewport/scroll/time checkpoints, compares the resulting evidence graphs and
// bounded filmstrip frames, and degrades every failure to an inconclusive
// result instead of throwing. Playwright stays a lazily-imported dependency.
import { createHash } from "node:crypto";
import { CAPTURE_INSTALL_HINT } from "./capture.js";
import { diffRgbaYiq } from "./fidelity.js";
import {
  MOTION_EVIDENCE_LIMITS,
  redactMotionLabel,
  redactMotionText,
  type MotionEvidenceGraph,
  type MotionInteraction,
} from "./motion-evidence.js";
import { buildMotionEvidenceGraph } from "./motion-graph.js";
import type { FilmstripFrame } from "./motion-macro.js";
import { installMotionRecorder } from "./motion-recorder.js";
import type { ScrollEvidenceRaw } from "./motion-scroll.js";
import { sampleEasing } from "./motion-curves.js";
import { redactUrlsInText } from "./public-net.js";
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
  | "visual-frame";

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
const roundTo = (n: number, digits = 4): number => {
  const f = 10 ** digits;
  const out = Math.round((Number.isFinite(n) ? n : 0) * f) / f;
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
const mean = (values: number[]): number | null =>
  values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;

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
});

export function sanitizeMotionFidelityReason(value: unknown): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return redactUrlsInText(text).slice(0, 500);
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

function finalizeDeltas(raw: RawDelta[], maxDeltas?: unknown): MotionFidelityDelta[] {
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
  return clean.slice(0, cap);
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
      return at(a) + (at(b) - at(a)) * u;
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
  const va: number[] = [];
  const vb: number[] = [];
  const n = Math.min(a.length, b.length);
  for (let i = 1; i < n; i++) {
    va.push(a[i]! - a[i - 1]!);
    vb.push(b[i]! - b[i - 1]!);
  }
  if (va.length < 2) return null;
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
    const tol = Math.max(eps, 1e-6 * Math.max(1, Math.abs(a0), Math.abs(b0)));
    return Math.abs(a0 - b0) <= tol ? 1 : 0;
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
  return clamp01(cov / Math.sqrt(varA * varB));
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
  const refSpan = refMax - refMin;
  const scale = refSpan > 1e-12 ? refSpan : 1;
  let sqSum = 0;
  let maxAbs = 0;
  for (let i = 0; i < offsets.length; i++) {
    const diff = (refValues[i]! - buildValues[i]!) / scale;
    sqSum += diff * diff;
    if (Math.abs(diff) > maxAbs) maxAbs = Math.abs(diff);
  }
  let rms = Math.sqrt(sqSum / offsets.length);
  if (rms < 1e-9) rms = 0;
  if (maxAbs < 1e-9) maxAbs = 0;
  return {
    rms,
    max: maxAbs,
    velocityCorrelation: velocityCorrelation(refValues, buildValues),
    refSpan,
    buildSpan: buildMax - buildMin,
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
    sum += diff * diff;
  }
  return Math.sqrt(sum / n);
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
    const diff = Math.abs(refDuration - buildDuration);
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
    const diff = Math.abs(refMs - buildMs);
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

function interactionChangeSet(interaction: any): Set<string> {
  const set = new Set<string>();
  const states = listOf(interaction?.states)
    .map(obj)
    .filter((s): s is Record<string, any> => s !== null);
  if (states.length > 0) {
    const base = states[0]!;
    const baseStyles = obj(base.styles) ?? {};
    const baseAttrs = obj(base.attrs) ?? {};
    for (let i = 1; i < states.length; i++) {
      const state = states[i]!;
      const name =
        typeof state.name === "string" && state.name.trim()
          ? state.name.trim()
          : `state-${i}`;
      set.add(`state:${name}`);
      const styles = obj(state.styles) ?? {};
      const styleKeys = new Set([...Object.keys(baseStyles), ...Object.keys(styles)]);
      for (const key of styleKeys) {
        if (String(styles[key] ?? "") !== String(baseStyles[key] ?? "")) {
          set.add(`style:${key}`);
        }
      }
      const attrs = obj(state.attrs) ?? {};
      const attrKeys = new Set([...Object.keys(baseAttrs), ...Object.keys(attrs)]);
      for (const key of attrKeys) {
        if (String(attrs[key] ?? "") !== String(baseAttrs[key] ?? "")) {
          set.add(`attr:${key}`);
        }
      }
    }
  }
  for (const rawChannel of listOf(interaction?.channels)) {
    const channel = obj(rawChannel);
    if (channel && typeof channel.property === "string" && channel.property.trim()) {
      set.add(`channel:${channel.property}`);
    }
  }
  return set;
}

const setJaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter++;
  return inter / (a.size + b.size - inter);
};

// ---- core comparator -------------------------------------------------------

function compareMotionEvidenceInner(
  refInput: MotionEvidenceGraph,
  buildInput: MotionEvidenceGraph,
  opts?: { maxDeltas?: number },
): { metrics: MotionFidelityMetrics; deltas: MotionFidelityDelta[] } {
  const rawDeltas: RawDelta[] = [];
  const metrics = emptyMetrics();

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
  metrics.trajectory.max =
    trajectoryMaxValues.length === 0 ? null : Math.max(...trajectoryMaxValues);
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
    return Math.abs(ra.start - rb.start) + Math.abs(ra.end - rb.end);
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
      const startDiff = Math.abs(refRange.start - buildRange.start);
      const endDiff = Math.abs(refRange.end - buildRange.end);
      rangeErrors.push(startDiff, endDiff);
      refRangeSpans.push(Math.abs(refRange.end - refRange.start));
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
  metrics.triggerRange.maxPx = rangeErrors.length === 0 ? null : Math.max(...rangeErrors);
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

  metrics.timing.durationMs = mean(durationErrors);
  metrics.timing.easingRms = mean(easingErrors);
  if (metrics.timing.durationMs !== null || metrics.timing.easingRms !== null) {
    const durationPart =
      metrics.timing.durationMs === null ? 0 : Math.min(1, metrics.timing.durationMs / 1000);
    metrics.timing.score = clamp01(
      1 - Math.min(1, durationPart + (metrics.timing.easingRms ?? 0)),
    );
  }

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
      if (refInteraction.reverse === true) refReverseTotal++;
      continue;
    }
    usedBuildInteractions.add(matchIndex);
    const buildInteraction = buildInteractions[matchIndex]!;
    const selector = safeLabel(refInteraction.triggerSelector);
    const refSet = interactionChangeSet(refInteraction);
    const buildSet = interactionChangeSet(buildInteraction);
    const jaccard = setJaccard(refSet, buildSet);
    stateScores.push(jaccard);
    if (jaccard < 0.999) {
      rawDeltas.push({
        kind: "interaction-state",
        selector,
        severity: clamp01(1 - jaccard),
        reference: refSet.size,
        build: buildSet.size,
        detail: `interaction state props differ (Jaccard ${roundTo(jaccard, 4)})`,
      });
    }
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
    metrics.interactions.stateScore = stateScores.length === 0 ? 0 : mean(stateScores);
  }
  if (refReverseTotal > 0) {
    metrics.interactions.reverseRecall = clamp01(buildReverseMatched / refReverseTotal);
  }

  return { metrics, deltas: finalizeDeltas(rawDeltas, opts?.maxDeltas) };
}

export function compareMotionEvidence(
  ref: MotionEvidenceGraph,
  build: MotionEvidenceGraph,
  opts?: { maxDeltas?: number },
): { metrics: MotionFidelityMetrics; deltas: MotionFidelityDelta[] } {
  try {
    return compareMotionEvidenceInner(ref, build, opts);
  } catch {
    return { metrics: emptyMetrics(), deltas: [] };
  }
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
    out.push(raw[lo]! + (raw[hi]! - raw[lo]!) * frac);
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
        let absSum = 0;
        for (let i = 0; i < length; i++) absSum += Math.abs(a[i]! - b[i]!);
        const meanAbsDiff = length === 0 ? 0 : absSum / length;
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
          Math.abs((finiteOrNull(refRect.x) ?? 0) - (finiteOrNull(buildRect.x) ?? 0)),
          Math.abs((finiteOrNull(refRect.y) ?? 0) - (finiteOrNull(buildRect.y) ?? 0)),
          Math.abs((finiteOrNull(refRect.width) ?? 0) - (finiteOrNull(buildRect.width) ?? 0)),
          Math.abs((finiteOrNull(refRect.height) ?? 0) - (finiteOrNull(buildRect.height) ?? 0)),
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
  pixelThreshold: 0.1,
  maxErrorChars: 500,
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

const ALIGNED_SWEEP_SNIPPET = async function (arg: {
  fractions?: number[];
  settleMs?: number;
  maxElements?: number;
  maxTracks?: number;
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
          const timer = g.setTimeout(finish, 250);
          g.requestAnimationFrame(function () {
            g.requestAnimationFrame(function () {
              try {
                g.clearTimeout(timer);
              } catch {}
              finish();
            });
          });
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
          g.setTimeout(resolve, ms);
        } catch {
          resolve();
        }
      });
    };
    const maxElements = Math.max(1, Math.min(1500, Number(arg && arg.maxElements) || 500));
    const all = doc.querySelectorAll ? doc.querySelectorAll("*") : [];
    const candidates: Array<{ el: any; selector: string; tag: string }> = [];
    const total = Math.min(Number(all.length) || 0, 4000);
    for (let i = 0; i < total && candidates.length < maxElements; i++) {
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
      candidates.push({ el: el, selector: selector, tag: tag });
    }
    if (candidates.length === 0) {
      return { ...empty(), maxScrollPx: maxScrollPx };
    }
    const rawFractions =
      arg && Array.isArray(arg.fractions) ? arg.fractions : [];
    const fractions = (rawFractions.length > 0 ? rawFractions.slice(0, 12) : [0])
      .map(function (f: any) {
        const n = Number(f);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
      });
    const settleMs = Math.max(0, Math.min(300, Number(arg && arg.settleMs) || 60));
    const readRow = function (cs: any): string[] {
      const row: string[] = [];
      for (let p = 0; p < props.length; p++) {
        let value = "";
        try {
          value = String(cs.getPropertyValue(props[p]) || "").trim();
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
    let truncated = false;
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
        break;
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
    const limitations: string[] = [];
    if (truncated) limitations.push("aligned scroll tracks capped at " + maxTracks);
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

const CHECKPOINT_SNIPPET = async function (arg: {
  fraction?: number;
}): Promise<{
  scrollY: number;
  rects: Array<{ selector: string; x: number; y: number; width: number; height: number }>;
}> {
  const g = globalThis as any;
  try {
    const doc = g.document;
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
        const timer = g.setTimeout(finish, 250);
        g.requestAnimationFrame(function () {
          g.requestAnimationFrame(function () {
            try {
              g.clearTimeout(timer);
            } catch {}
            finish();
          });
        });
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

const INTERACTIVE_DISCOVERY_SNIPPET = function (arg: {
  maxCandidates?: number;
}): Array<{ selector: string; tag: string; action: string }> {
  const g = globalThis as any;
  const out: Array<{ selector: string; tag: string; action: string }> = [];
  try {
    const doc = g.document;
    if (!doc) return out;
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
      const path = parts.join(">");
      return path.length > 200 ? "" : path;
    };
    let nodes: any = [];
    try {
      nodes = doc.querySelectorAll(
        "button, a[href], input, select, textarea, summary, [role='button'], [aria-expanded], [data-state]",
      );
    } catch {
      return out;
    }
    const total = Math.min(Number(nodes && nodes.length) || 0, 200);
    for (let i = 0; i < total && out.length < max; i++) {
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
      const action =
        tag === "input" || tag === "select" || tag === "textarea"
          ? "focus-visible"
          : "hover";
      out.push({ selector: selector, tag: tag, action: action });
    }
  } catch {}
  return out;
};

const INTERACTION_SNAPSHOT_SNIPPET = function (arg: {
  selector?: string;
}): { styles: Record<string, string>; attrs: Record<string, string> } | null {
  const g = globalThis as any;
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
        if (value) styles[props[i]] = value;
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
        attrs[name] = String(value).slice(0, 120);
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

function sanitizeCandidates(
  value: unknown,
): Array<{ selector: string; tag: string; action: "hover" | "focus-visible" }> {
  const out: Array<{ selector: string; tag: string; action: "hover" | "focus-visible" }> = [];
  for (const raw of listOf(value)) {
    const rec = obj(raw);
    if (!rec || typeof rec.selector !== "string" || !rec.selector) continue;
    const action = rec.action === "focus-visible" ? "focus-visible" : "hover";
    out.push({
      selector: rec.selector,
      tag: typeof rec.tag === "string" ? rec.tag : "",
      action,
    });
    if (out.length >= MOTION_FIDELITY_LIMITS.maxInteractionCandidates) break;
  }
  return out;
}

function sanitizeSweep(raw: unknown): AlignedSweepRaw {
  const rec = obj(raw);
  const fractions = listOf(rec?.fractions)
    .map((f) => finiteOrNull(f))
    .filter((f): f is number => f !== null)
    .slice(0, 12);
  const scrollYs = listOf(rec?.scrollYs)
    .map((y) => finiteOrNull(y) ?? 0)
    .slice(0, 12);
  const rawTracks = listOf(rec?.tracks);
  const tracks: AlignedSweepRaw["tracks"] = [];
  for (const rawTrack of rawTracks) {
    const track = obj(rawTrack);
    if (!track || typeof track.selector !== "string" || !track.selector) continue;
    const channels: AlignedSweepRaw["tracks"][number]["channels"] = [];
    for (const rawChannel of listOf(track.channels)) {
      const channel = obj(rawChannel);
      if (!channel || typeof channel.property !== "string" || !channel.property) continue;
      const samples: Array<{ y: number; value: string }> = [];
      for (const rawSample of listOf(channel.samples)) {
        const sample = obj(rawSample);
        if (!sample) continue;
        const y = finiteOrNull(sample.y);
        if (y === null) continue;
        samples.push({
          y,
          value: typeof sample.value === "string" ? sample.value : String(sample.value ?? ""),
        });
      }
      if (samples.length === 0) continue;
      channels.push({ property: channel.property, samples });
      if (channels.length >= 16) break;
    }
    if (channels.length === 0) continue;
    tracks.push({
      selector: track.selector,
      tag: typeof track.tag === "string" ? track.tag : "",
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
    if (tracks.length >= MOTION_FIDELITY_LIMITS.maxTracks) break;
  }
  return {
    maxScrollPx: finiteOrNull(rec?.maxScrollPx) ?? 0,
    fractions,
    scrollYs,
    tracks,
    truncated: rec?.truncated === true,
    limitations: listOf(rec?.limitations)
      .filter((x): x is string => typeof x === "string")
      .map((x) => sanitizeMotionFidelityReason(x))
      .filter(Boolean)
      .slice(0, 10),
  };
}

function sweepToScrollRaw(sweep: AlignedSweepRaw): ScrollEvidenceRaw {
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

interface ProbeCandidate {
  selector: string;
  tag: string;
  action: "hover" | "focus-visible";
}

const stylesEqual = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
};

function interactionSnapshot(value: unknown): {
  styles: Record<string, string>;
  attrs: Record<string, string>;
} | null {
  const rec = obj(value);
  if (!rec) return null;
  const styles: Record<string, string> = {};
  const attrs: Record<string, string> = {};
  for (const [key, raw] of Object.entries(obj(rec.styles) ?? {})) {
    if (typeof raw === "string") styles[key] = raw;
  }
  for (const [key, raw] of Object.entries(obj(rec.attrs) ?? {})) {
    if (typeof raw === "string") attrs[key] = raw;
  }
  return { styles, attrs };
}

async function probeInteractions(
  page: any,
  candidates: ProbeCandidate[],
  signal: AbortSignal,
  stopped: () => boolean,
): Promise<{ interactions: MotionInteraction[]; steps: number }> {
  const interactions: MotionInteraction[] = [];
  let steps = 0;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (stopped() || signal.aborted) break;
    const selector = redactMotionLabel(candidate.selector, MAX_SELECTOR_CHARS);
    if (!selector) continue;
    try {
      const restRaw = await page.evaluate(INTERACTION_SNAPSHOT_SNIPPET, { selector: candidate.selector });
      const rest = interactionSnapshot(restRaw);
      if (!rest) continue;
      let locator: any = null;
      try {
        locator = page.locator(candidate.selector).first();
        const count = typeof locator.count === "function" ? await locator.count() : 0;
        if (!count) continue;
      } catch {
        continue;
      }
      if (stopped() || signal.aborted) break;
      steps++;
      if (candidate.action === "focus-visible") {
        await locator.focus({ timeout: 1500 });
      } else {
        await locator.hover({ timeout: 1500 });
      }
      await settle(page, MOTION_FIDELITY_LIMITS.interactionSettleMs, signal);
      if (stopped() || signal.aborted) break;
      const acting = interactionSnapshot(
        await page.evaluate(INTERACTION_SNAPSHOT_SNIPPET, { selector: candidate.selector }),
      );
      if (!acting) continue;
      let left: { styles: Record<string, string>; attrs: Record<string, string> } | null = null;
      try {
        if (candidate.action === "focus-visible") {
          await page.evaluate(function (sel: string) {
            const doc = (globalThis as any).document;
            const el = doc && doc.querySelector ? doc.querySelector(sel) : null;
            if (el && typeof el.blur === "function") el.blur();
          }, candidate.selector);
        } else if (typeof page.mouse?.move === "function") {
          await page.mouse.move(0, 0);
        }
      } catch {}
      await settle(page, MOTION_FIDELITY_LIMITS.interactionSettleMs, signal);
      if (stopped() || signal.aborted) break;
      left = interactionSnapshot(
        await page.evaluate(INTERACTION_SNAPSHOT_SNIPPET, { selector: candidate.selector }),
      );
      const reverse = Boolean(
        left &&
          stylesEqual(rest.styles, left.styles) &&
          stylesEqual(rest.attrs, left.attrs),
      );
      const states: MotionInteraction["states"] = [
        { name: "rest", styles: rest.styles, attrs: rest.attrs, timestampMs: 0 },
        {
          name: candidate.action === "focus-visible" ? "focus" : "hover",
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
      /* unreachable interaction candidate is skipped, never fatal */
    }
  }
  return { interactions, steps };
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
            runtime = await recorder.read();
          } catch {
            runtime = null;
          }
        }
        if (stopped()) throw abortError();
        let sweepRaw: unknown;
        try {
          sweepRaw = await page.evaluate(ALIGNED_SWEEP_SNIPPET, {
            fractions: SCROLL_FRACTIONS,
            settleMs: 60,
            maxElements: MOTION_FIDELITY_LIMITS.maxElements,
            maxTracks: MOTION_FIDELITY_LIMITS.maxTracks,
          });
        } catch (err) {
          if (stopped()) throw abortError();
          throw new Error(`aligned scroll sweep failed on the ${side} page: ${messageOf(err)}`);
        }
        if (stopped()) throw abortError();
        const sweep = sanitizeSweep(sweepRaw);
        const frames: FilmstripFrame[] = [];
        const shots: Array<Buffer | null> = [];
        if (includePixels) {
          for (const fraction of FILMSTRIP_FRACTIONS) {
            if (stopped()) throw abortError();
            let checkpoint: any = null;
            try {
              checkpoint = await page.evaluate(CHECKPOINT_SNIPPET, { fraction });
            } catch {
              checkpoint = null;
            }
            if (stopped()) throw abortError();
            let shot: Buffer | null = null;
            try {
              const rawShot = await page.screenshot({ fullPage: false });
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
            candidates = sanitizeCandidates(
              await page.evaluate(INTERACTIVE_DISCOVERY_SNIPPET, {
                maxCandidates: MOTION_FIDELITY_LIMITS.maxInteractionCandidates,
              }),
            );
          } catch {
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
        }
        if (stopped()) throw abortError();
        const graph = buildMotionEvidenceGraph({
          scroll: sweepToScrollRaw(sweep),
          ...(runtime ? { runtime } : {}),
          interactions,
        }).graph;
        return {
          graph,
          frames,
          shots,
          candidates,
          interactionSteps,
          sweep,
          limitations: sweep.limitations.slice(),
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
                const rawCompare = await comparatorPage.evaluate(compareFn, {
                  reference: `data:image/png;base64,${refShot.toString("base64")}`,
                  build: `data:image/png;base64,${buildShot.toString("base64")}`,
                  threshold: MOTION_FIDELITY_LIMITS.pixelThreshold,
                });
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
      const comparison = compareMotionEvidence(refCapture.graph, buildCapture.graph);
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

      const rawDeltas: RawDelta[] = comparison.deltas.map((delta) => ({ ...delta }));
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
      const deltas = finalizeDeltas(rawDeltas);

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
      if (comparison.deltas.length >= MAX_DELTAS && rawDeltas.length > MAX_DELTAS) {
        limitations.push(
          `Deltas were capped at the ${MAX_DELTAS} worst entries.`,
        );
      }
      for (const item of [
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
