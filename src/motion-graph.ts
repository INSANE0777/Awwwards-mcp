import {
  MOTION_EVIDENCE_LIMITS,
  normalizeMotionEvidence,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
  sampleEndpointPreserving,
  type MotionCurveKeyframe,
  type MotionEasingEvidence,
  type MotionEvidenceGraph,
  type MotionGapCode,
  type MotionInteraction,
  type MotionMechanism,
  type MotionPropertyChannel,
  type MotionProvenance,
  type MotionScene,
  type MotionSnap,
  type MotionTextAnimation,
  type MotionTimelineGroup,
  type MotionTiming,
  type MotionTrackEvidence,
  type MotionTriggerEvidence,
  type MotionVariant,
  type MotionVisualTrack,
} from "./motion-evidence.js";
import type { ScrollEvidenceRaw, ScrollTrackEvidenceRaw } from "./motion-scroll.js";
import type { RawGsapTrigger, RawRuntimeCapture, RawWaapiRecord } from "./motion-recorder.js";
import type { CdpAnimationEvent } from "./motion-cdp.js";
import {
  decomposeTransformChannels,
  fitEasing,
  normalizeEasingEvidence,
  simplifyChannelSamples,
  type NumericSample,
} from "./motion-curves.js";

export interface MotionGraphInput {
  scroll?: ScrollEvidenceRaw;
  runtime?: RawRuntimeCapture;
  cdp?: CdpAnimationEvent[];
  interactions?: MotionInteraction[];
  macro?: {
    scenes?: MotionScene[];
    textAnimations?: MotionTextAnimation[];
    visualTracks?: MotionVisualTrack[];
  };
  variants?: MotionVariant[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const nonNeg = (value: unknown): number | null => {
  const n = finiteNumber(value);
  return n === null ? null : Math.max(0, n);
};
const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
const round = (value: number, digits = 6): number => {
  const factor = 10 ** digits;
  const out = Math.round(value * factor) / factor;
  return Object.is(out, -0) ? 0 : out;
};
const formatNumber = (value: number): string => String(round(value, 6));

const SAFE_CHANNEL_PROP_RE = /^(?:--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const SAFE_CSS_PROP_RE = /^(?:--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const VALUE_LIMIT = 1e9;

const EXACT_PROVENANCE = new Set<MotionProvenance>(["runtime-api", "cdp", "gsap-registry"]);
const PRIORITY: Record<MotionProvenance, number> = {
  "runtime-api": 4,
  "gsap-registry": 4,
  cdp: 3,
  "observed-time-series": 2,
  "visual-inference": 1,
};

const unknownEasing = (): MotionEasingEvidence => ({
  raw: null,
  normalized: null,
  source: "unknown",
  fitError: null,
});

function safeSelector(value: unknown): string {
  if (typeof value !== "string") return "";
  return redactMotionLabel(value, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
}

function makeTiming(raw: {
  durationMs?: unknown;
  delayMs?: unknown;
  staggerMs?: unknown;
  iterations?: unknown;
  direction?: unknown;
  fill?: unknown;
  easing?: MotionEasingEvidence | null;
}): MotionTiming {
  const iterations = finiteNumber(raw.iterations);
  return {
    durationMs: nonNeg(raw.durationMs),
    delayMs: nonNeg(raw.delayMs),
    staggerMs: nonNeg(raw.staggerMs),
    iterations: iterations === null ? null : Math.max(0, iterations),
    direction: typeof raw.direction === "string" && raw.direction.trim()
      ? redactMotionLabel(raw.direction, MOTION_EVIDENCE_LIMITS.maxLabelChars)
      : null,
    fill: typeof raw.fill === "string" && raw.fill.trim()
      ? redactMotionLabel(raw.fill, MOTION_EVIDENCE_LIMITS.maxLabelChars)
      : null,
    easing: raw.easing && raw.easing.source !== "default" ? raw.easing : unknownEasing(),
  };
}

function timingGaps(timing: MotionTiming): MotionGapCode[] {
  const gaps: MotionGapCode[] = [];
  if (timing.durationMs === null) gaps.push("unmeasured-duration");
  if (timing.easing.source === "unknown") gaps.push("unmeasured-easing");
  return gaps;
}

function withoutTimingGaps(gaps: MotionGapCode[]): MotionGapCode[] {
  return gaps.filter((g) => g !== "unmeasured-duration" && g !== "unmeasured-easing");
}

function withTimingGaps(gaps: MotionGapCode[], timing: MotionTiming): MotionGapCode[] {
  const out: MotionGapCode[] = [];
  const seen = new Set<MotionGapCode>();
  for (const gap of [...withoutTimingGaps(gaps), ...timingGaps(timing)]) {
    if (!seen.has(gap)) {
      seen.add(gap);
      out.push(gap);
    }
  }
  return out;
}

function uniqueGaps(...lists: (MotionGapCode[] | undefined)[]): MotionGapCode[] {
  const out: MotionGapCode[] = [];
  const seen = new Set<MotionGapCode>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const gap of list) {
      if (typeof gap !== "string" || seen.has(gap as MotionGapCode)) continue;
      seen.add(gap as MotionGapCode);
      out.push(gap as MotionGapCode);
    }
  }
  return out;
}

function mergeTiming(high: MotionTiming, low: MotionTiming): MotionTiming {
  const easing =
    high.easing.source !== "unknown" && high.easing.source !== "default"
      ? high.easing
      : low.easing.source !== "unknown" && low.easing.source !== "default"
        ? low.easing
        : unknownEasing();
  return {
    durationMs: high.durationMs ?? low.durationMs,
    delayMs: high.delayMs ?? low.delayMs,
    staggerMs: high.staggerMs ?? low.staggerMs,
    iterations: high.iterations ?? low.iterations,
    direction: high.direction ?? low.direction,
    fill: high.fill ?? low.fill,
    easing,
  };
}

function exactEasingOrUnknown(raw: unknown, provenance: MotionProvenance): MotionEasingEvidence {
  if (typeof raw !== "string" || !raw.trim() || !EXACT_PROVENANCE.has(provenance)) {
    return unknownEasing();
  }
  try {
    const result = normalizeEasingEvidence(raw, provenance);
    if (result.source === "default") return unknownEasing();
    return result;
  } catch {
    return unknownEasing();
  }
}

// ---------------------------------------------------------------------------
// Channel construction

interface SampleInput {
  offset: number;
  value: string | number;
  easing?: string;
}

function cleanSamples(rawSamples: unknown): SampleInput[] {
  if (!Array.isArray(rawSamples)) return [];
  const out: SampleInput[] = [];
  for (const raw of rawSamples) {
    if (!isObject(raw)) continue;
    const offset = finiteNumber(raw.offset);
    if (offset === null) continue;
    let value: string | number;
    if (typeof raw.value === "number" && Number.isFinite(raw.value)) {
      value = Math.max(-VALUE_LIMIT, Math.min(VALUE_LIMIT, raw.value));
    } else if (typeof raw.value === "string") {
      const cleaned = redactMotionStyle(raw.value, MOTION_EVIDENCE_LIMITS.maxValueChars);
      if (!cleaned && raw.value !== "") continue;
      if (!cleaned) continue;
      value = cleaned;
    } else {
      continue;
    }
    const sample: SampleInput = { offset: round(clamp01(offset)), value };
    if (typeof raw.easing === "string" && raw.easing.trim()) {
      const easing = redactMotionStyle(raw.easing, MOTION_EVIDENCE_LIMITS.maxValueChars);
      if (easing) sample.easing = easing;
    }
    out.push(sample);
  }
  out.sort((a, b) => a.offset - b.offset);
  return out;
}

function numericValue(value: string | number): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function makeChannel(
  property: string,
  keyframes: MotionCurveKeyframe[],
  provenance: MotionProvenance,
  confidence: number,
  gaps: MotionGapCode[],
): MotionPropertyChannel {
  return { property, keyframes, provenance, confidence, gaps: gaps.slice() };
}

function stringKeyframes(
  samples: SampleInput[],
  maxKeyframes: number,
): { keyframes: MotionCurveKeyframe[]; capped: boolean } {
  const byOffset = new Map<number, MotionCurveKeyframe>();
  for (const sample of samples) {
    let value: string | number = sample.value;
    if (typeof value === "string") {
      const cleaned = redactMotionStyle(value, MOTION_EVIDENCE_LIMITS.maxValueChars);
      if (!cleaned && value !== "") continue;
      value = cleaned;
    }
    const kf: MotionCurveKeyframe = { offset: sample.offset, value };
    if (sample.easing) kf.easing = sample.easing;
    byOffset.set(sample.offset, kf);
  }
  let keyframes = Array.from(byOffset.values()).sort((a, b) => a.offset - b.offset);
  let capped = false;
  if (keyframes.length > maxKeyframes) {
    capped = true;
    const selected: MotionCurveKeyframe[] = [];
    const last = keyframes.length - 1;
    for (let i = 0; i < maxKeyframes; i++) {
      selected.push(keyframes[Math.round((i * last) / (maxKeyframes - 1))]!);
    }
    keyframes = selected;
  }
  return { keyframes, capped };
}

function numericChannel(
  property: string,
  samples: SampleInput[],
  provenance: MotionProvenance,
  confidence: number,
  gaps: MotionGapCode[],
  opts?: { keepNumbers?: boolean },
): MotionPropertyChannel {
  const numeric: NumericSample[] = [];
  const rawByOffset = new Map<number, string | number>();
  const easingByOffset = new Map<number, string>();
  for (const sample of samples) {
    const n = numericValue(sample.value);
    if (n === null) continue;
    numeric.push({ offset: sample.offset, value: n });
    rawByOffset.set(sample.offset, sample.value);
    if (sample.easing) easingByOffset.set(sample.offset, sample.easing);
  }
  const simplified = simplifyChannelSamples(numeric);
  const allNumericValues = samples.length > 0 && samples.every((s) => typeof s.value === "number");
  const keyframes: MotionCurveKeyframe[] = simplified.keyframes.map((kf) => {
    let value: string | number;
    if (opts?.keepNumbers || allNumericValues) {
      value = round(typeof kf.value === "number" ? kf.value : Number(kf.value));
    } else {
      const raw = rawByOffset.get(kf.offset);
      value = raw !== undefined ? raw : formatNumber(typeof kf.value === "number" ? kf.value : Number(kf.value));
      if (typeof value === "string") value = redactMotionStyle(value, MOTION_EVIDENCE_LIMITS.maxValueChars);
    }
    const out: MotionCurveKeyframe = { offset: kf.offset, value };
    const easing = easingByOffset.get(kf.offset);
    if (easing) out.easing = easing;
    return out;
  });
  const channelGaps = gaps.slice();
  if (simplified.truncated && !channelGaps.includes("budget-truncated")) {
    channelGaps.push("budget-truncated");
  }
  return makeChannel(property, keyframes, provenance, confidence, channelGaps);
}

function channelsFromPropertySamples(
  property: string,
  rawSamples: SampleInput[],
  provenance: MotionProvenance,
  confidence: number,
  gaps: MotionGapCode[],
): MotionPropertyChannel[] {
  if (!SAFE_CHANNEL_PROP_RE.test(property) && property !== "transform") return [];
  const samples = rawSamples
    .filter((s) => typeof s.offset === "number" && Number.isFinite(s.offset))
    .map((s) => ({ ...s, offset: round(clamp01(s.offset)) }))
    .sort((a, b) => a.offset - b.offset);
  if (samples.length === 0) return [];

  if (property === "transform") {
    const decomposed = samples.map((sample) => ({
      sample,
      map: decomposeTransformChannels(
        typeof sample.value === "number" ? String(sample.value) : sample.value,
      ),
    }));
    const rawTransform = decomposed.some((row) => row.map && "transform" in row.map);
    if (rawTransform || decomposed.every((row) => row.map === null)) {
      const stringSamples = samples.map((s) => ({
        ...s,
        value: typeof s.value === "number" ? String(s.value) : s.value,
      }));
      const built = stringKeyframes(stringSamples, MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel);
      const channelGaps = gaps.slice();
      if (built.capped && !channelGaps.includes("budget-truncated")) channelGaps.push("budget-truncated");
      return [makeChannel("transform", built.keyframes, provenance, confidence, channelGaps)];
    }
    const scalarKeys: string[] = [];
    for (const row of decomposed) {
      if (!row.map) continue;
      for (const key of Object.keys(row.map)) {
        if (key === "transform") continue;
        if (!scalarKeys.includes(key)) scalarKeys.push(key);
      }
    }
    const channels: MotionPropertyChannel[] = [];
    for (const key of scalarKeys) {
      const scalarSamples: SampleInput[] = [];
      for (const row of decomposed) {
        const value = row.map ? row.map[key] : undefined;
        if (typeof value !== "number" || !Number.isFinite(value)) continue;
        scalarSamples.push({
          offset: row.sample.offset,
          value,
          ...(row.sample.easing ? { easing: row.sample.easing } : {}),
        });
      }
      if (scalarSamples.length === 0) continue;
      channels.push(numericChannel(key, scalarSamples, provenance, confidence, gaps, { keepNumbers: true }));
    }
    return channels;
  }

  const allNumeric = samples.length > 0 && samples.every((s) => numericValue(s.value) !== null);
  if (allNumeric) {
    const allNumbers = samples.every((s) => typeof s.value === "number");
    return [numericChannel(property, samples, provenance, confidence, gaps, { keepNumbers: allNumbers })];
  }
  const built = stringKeyframes(samples, MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel);
  const channelGaps = gaps.slice();
  if (built.capped && !channelGaps.includes("budget-truncated")) channelGaps.push("budget-truncated");
  return [makeChannel(property, built.keyframes, provenance, confidence, channelGaps)];
}

// ---------------------------------------------------------------------------
// Graph merge helpers

interface BuildState {
  tracks: MotionTrackEvidence[];
  triggers: MotionTriggerEvidence[];
  trackBySelector: Map<string, MotionTrackEvidence>;
  trackByKey: Map<string, MotionTrackEvidence>;
  triggerBySelector: Map<string, MotionTriggerEvidence>;
  limitations: string[];
  conflictKeys: Set<string>;
  nextId: (prefix: string) => string;
  markTruncated: (message: string) => void;
}

function noteConflict(
  state: BuildState,
  selector: string,
  kept: MotionProvenance,
  other: MotionProvenance,
): void {
  if (kept === other) return;
  const key = `${selector}|${kept}|${other}`;
  if (state.conflictKeys.has(key)) return;
  state.conflictKeys.add(key);
  state.limitations.push(
    `motion evidence source conflict for ${redactMotionLabel(selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)}; kept ${kept} over ${other}`,
  );
}

function upsertTrack(
  state: BuildState,
  candidate: MotionTrackEvidence,
  mergeKey: string = candidate.selector,
): MotionTrackEvidence {
  const existing = state.trackByKey.get(mergeKey);
  if (!existing) {
    state.tracks.push(candidate);
    state.trackByKey.set(mergeKey, candidate);
    if (!state.trackBySelector.has(candidate.selector)) {
      state.trackBySelector.set(candidate.selector, candidate);
    }
    return candidate;
  }
  if (!state.trackBySelector.has(existing.selector)) {
    state.trackBySelector.set(existing.selector, existing);
  }
  const candRank = PRIORITY[candidate.provenance] ?? 0;
  const existRank = PRIORITY[existing.provenance] ?? 0;
  if (candidate.provenance !== existing.provenance) {
    noteConflict(
      state,
      candidate.selector,
      candRank > existRank ? candidate.provenance : existing.provenance,
      candRank > existRank ? existing.provenance : candidate.provenance,
    );
  }

  const existingChannels = new Map<string, MotionPropertyChannel>();
  for (const channel of existing.channels) existingChannels.set(channel.property, channel);
  for (const channel of candidate.channels) {
    const prior = existingChannels.get(channel.property);
    if (!prior) {
      existing.channels.push(channel);
      existingChannels.set(channel.property, channel);
      continue;
    }
    const priorRank = PRIORITY[prior.provenance] ?? 0;
    const nextRank = PRIORITY[channel.provenance] ?? 0;
    const candidatePreferred =
      nextRank > priorRank || (nextRank === priorRank && channel.confidence > prior.confidence);
    const winner = candidatePreferred ? channel : prior;
    const loser = candidatePreferred ? prior : channel;
    // A higher-provenance registry row (e.g. GSAP child) carries timing but no
    // sampled keyframes. Never let it clobber populated trajectory keyframes
    // from the lower-provenance scroll/observation channel.
    const merged: MotionPropertyChannel =
      winner.keyframes.length > 0
        ? winner
        : loser.keyframes.length > 0
          ? { ...loser, gaps: uniqueGaps(loser.gaps, winner.gaps) }
          : { ...winner, gaps: uniqueGaps(winner.gaps, loser.gaps) };
    const idx = existing.channels.indexOf(prior);
    if (idx !== -1) existing.channels[idx] = merged;
    existingChannels.set(channel.property, merged);
  }
  if (existing.channels.length > MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack) {
    existing.channels = sampleEndpointPreserving(
      existing.channels,
      MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack,
    );
  }

  const candidateIsHigher =
    candRank > existRank || (candRank === existRank && candidate.confidence > existing.confidence);
  const high = candidateIsHigher ? candidate : existing;
  const low = candidateIsHigher ? existing : candidate;
  existing.provenance = high.provenance;
  existing.confidence = high.confidence;
  existing.timing = mergeTiming(high.timing, low.timing);
  existing.gaps = withTimingGaps(uniqueGaps(existing.gaps, candidate.gaps), existing.timing);
  existing.staggerGroup = high.staggerGroup ?? low.staggerGroup;
  existing.staggerIndex = high.staggerIndex ?? low.staggerIndex;
  existing.timelineId = high.timelineId ?? low.timelineId;
  existing.timelinePositionMs = high.timelinePositionMs ?? low.timelinePositionMs;
  return existing;
}

function mergeRanges(
  high: MotionTriggerEvidence["range"],
  low: MotionTriggerEvidence["range"],
): MotionTriggerEvidence["range"] {
  if (!high) return low;
  if (!low) return high;
  const highStart = high.startPx;
  const highEnd = high.endPx;
  const lowNonZero =
    typeof low.startPx === "number" && typeof low.endPx === "number" && low.endPx > low.startPx;
  const highCollapsed =
    typeof highStart === "number" && typeof highEnd === "number" && highEnd <= highStart;
  const useLowRange = highCollapsed && lowNonZero;
  const startPx = useLowRange ? low.startPx : highStart ?? low.startPx;
  const endPx = useLowRange ? low.endPx : highEnd ?? low.endPx;
  const scrollMode = high.scrollMode;
  const scrollRoot =
    scrollMode === "element"
      ? high.scrollRoot ?? (low.scrollMode === "element" ? low.scrollRoot : undefined)
      : undefined;
  return {
    startPx,
    endPx,
    scrollMode,
    ...(scrollRoot ? { scrollRoot } : {}),
    pin: high.pin || low.pin,
    pinSpacingPx: high.pinSpacingPx ?? low.pinSpacingPx,
    scrub: high.scrub || low.scrub,
    snap: high.snap ?? low.snap,
  };
}

function upsertTrigger(state: BuildState, candidate: MotionTriggerEvidence): MotionTriggerEvidence {
  const existing = state.triggerBySelector.get(candidate.selector);
  if (!existing) {
    state.triggers.push(candidate);
    state.triggerBySelector.set(candidate.selector, candidate);
    return candidate;
  }
  const candRank = PRIORITY[candidate.provenance] ?? 0;
  const existRank = PRIORITY[existing.provenance] ?? 0;
  if (candidate.provenance !== existing.provenance) {
    noteConflict(
      state,
      candidate.selector,
      candRank > existRank ? candidate.provenance : existing.provenance,
      candRank > existRank ? existing.provenance : candidate.provenance,
    );
  }
  const candidateIsHigher =
    candRank > existRank || (candRank === existRank && candidate.confidence > existing.confidence);
  const high = candidateIsHigher ? candidate : existing;
  const low = candidateIsHigher ? existing : candidate;
  existing.provenance = high.provenance;
  existing.confidence = high.confidence;
  existing.mechanism = high.mechanism !== "unknown" ? high.mechanism : low.mechanism;
  existing.range = mergeRanges(high.range, low.range);
  const scrollKind = [high.kind, low.kind].find(
    (kind) => kind === "scroll-scrub" || kind === "scroll-enter",
  );
  existing.kind =
    existing.range && scrollKind && (existing.range.scrub || existing.range.pin)
      ? scrollKind
      : high.kind;
  existing.timing = mergeTiming(high.timing, low.timing);
  existing.trackIds = Array.from(new Set([...existing.trackIds, ...candidate.trackIds]));
  existing.staggerGroup = high.staggerGroup ?? low.staggerGroup;
  existing.timelineId = high.timelineId ?? low.timelineId;
  existing.timelinePositionMs = high.timelinePositionMs ?? low.timelinePositionMs;
  existing.sceneId = existing.sceneId || candidate.sceneId;
  existing.gaps = withTimingGaps(uniqueGaps(existing.gaps, candidate.gaps), existing.timing);
  return existing;
}

// ---------------------------------------------------------------------------
// Source mappers

function scrollOffsetFn(track: ScrollTrackEvidenceRaw): (y: number) => number {
  const ys: number[] = [];
  for (const channel of Array.isArray(track.channels) ? track.channels : []) {
    if (!isObject(channel) || !Array.isArray(channel.samples)) continue;
    for (const sample of channel.samples) {
      if (!isObject(sample)) continue;
      const y = finiteNumber(sample.y);
      if (y !== null) ys.push(y);
    }
  }
  const start = finiteNumber(track.startPx);
  const end = finiteNumber(track.endPx);
  if (track.kind === "scrub" && start !== null && end !== null && end > start) {
    return (y) => clamp01((y - start) / (end - start));
  }
  if (ys.length > 1) {
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    if (maxY > minY) return (y) => clamp01((y - minY) / (maxY - minY));
  }
  return () => 0;
}

function fitScrollEasing(track: ScrollTrackEvidenceRaw, offsetForY: (y: number) => number): MotionEasingEvidence {
  const candidates: NumericSample[][] = [];
  for (const channel of Array.isArray(track.channels) ? track.channels : []) {
    if (!isObject(channel) || !Array.isArray(channel.samples)) continue;
    const property = typeof channel.property === "string" ? channel.property : "";
    if (property === "transform") {
      const scalarSeries = new Map<string, NumericSample[]>();
      for (const sample of channel.samples) {
        if (!isObject(sample) || typeof sample.value !== "string") continue;
        const y = finiteNumber(sample.y);
        if (y === null) continue;
        const offset = round(offsetForY(y));
        const decomposed = decomposeTransformChannels(sample.value);
        if (!decomposed) continue;
        for (const [key, value] of Object.entries(decomposed)) {
          if (key === "transform" || typeof value !== "number" || !Number.isFinite(value)) continue;
          const list = scalarSeries.get(key) ?? [];
          list.push({ offset, value });
          scalarSeries.set(key, list);
        }
      }
      for (const series of scalarSeries.values()) candidates.push(series);
    } else {
      const series: NumericSample[] = [];
      for (const sample of channel.samples) {
        if (!isObject(sample)) continue;
        const y = finiteNumber(sample.y);
        if (y === null) continue;
        const value =
          typeof sample.value === "number"
            ? finiteNumber(sample.value)
            : typeof sample.value === "string"
              ? numericValue(sample.value)
              : null;
        if (value === null) continue;
        series.push({ offset: round(offsetForY(y)), value });
      }
      if (series.length > 0) candidates.push(series);
    }
  }
  for (const series of candidates) {
    const distinct = new Set(series.map((s) => s.value));
    if (series.length < 2 || distinct.size < 2) continue;
    const fitted = fitEasing(series);
    if (fitted.source !== "unknown" && fitted.source !== "default") return fitted;
  }
  return unknownEasing();
}

function mapTrackAndTriggerFromScroll(
  state: BuildState,
  scroll: ScrollEvidenceRaw,
  scrollScene: { triggerIds: string[]; trackIds: string[] },
): void {
  const rawTracks = Array.isArray(scroll.tracks) ? scroll.tracks : [];
  for (const rawTrack of rawTracks) {
    if (!isObject(rawTrack)) continue;
    const selector = safeSelector(rawTrack.selector);
    if (!selector) continue;
    const provenance: MotionProvenance =
      rawTrack.provenance === "runtime-api" ||
      rawTrack.provenance === "cdp" ||
      rawTrack.provenance === "gsap-registry" ||
      rawTrack.provenance === "observed-time-series" ||
      rawTrack.provenance === "visual-inference"
        ? rawTrack.provenance
        : "observed-time-series";
    const confidence =
      finiteNumber(rawTrack.confidence) === null
        ? 0.6
        : clamp01(rawTrack.confidence as number);
    const rawGaps = Array.isArray(rawTrack.gaps)
      ? (rawTrack.gaps.filter((g) => typeof g === "string") as MotionGapCode[])
      : [];
    const offsetForY = scrollOffsetFn(rawTrack as ScrollTrackEvidenceRaw);
    const channels: MotionPropertyChannel[] = [];
    for (const rawChannel of Array.isArray(rawTrack.channels) ? rawTrack.channels : []) {
      if (!isObject(rawChannel) || typeof rawChannel.property !== "string") continue;
      const samples: SampleInput[] = [];
      for (const sample of Array.isArray(rawChannel.samples) ? rawChannel.samples : []) {
        if (!isObject(sample)) continue;
        const y = finiteNumber(sample.y);
        if (y === null) continue;
        if (typeof sample.value !== "string" && typeof sample.value !== "number") continue;
        samples.push({ offset: round(offsetForY(y)), value: sample.value });
      }
      channels.push(
        ...channelsFromPropertySamples(
          rawChannel.property,
          samples,
          provenance,
          confidence,
          rawGaps,
        ),
      );
    }
    channels.splice(MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack);

    const easing = fitScrollEasing(rawTrack as ScrollTrackEvidenceRaw, offsetForY);
    const timing = makeTiming({ easing });
    const gaps = withTimingGaps(rawGaps, timing);
    const trackId = state.nextId("track");
    const triggerId = state.nextId("trigger");
    const staggerGroup = typeof rawTrack.staggerGroup === "string" && rawTrack.staggerGroup.trim()
      ? redactMotionLabel(rawTrack.staggerGroup, MOTION_EVIDENCE_LIMITS.maxLabelChars)
      : undefined;
    const track: MotionTrackEvidence = {
      id: trackId,
      selector,
      channels,
      timing,
      ...(staggerGroup ? { staggerGroup } : {}),
      provenance,
      confidence,
      gaps: gaps.slice(),
    };
    const mergedTrack = upsertTrack(state, track);
    scrollScene.trackIds.push(mergedTrack.id);

    const mechanism: MotionMechanism =
      rawTrack.mechanism === "css-scroll-timeline" ||
      rawTrack.mechanism === "css-view-timeline" ||
      rawTrack.mechanism === "css-animation" ||
      rawTrack.mechanism === "css-transition" ||
      rawTrack.mechanism === "gsap-scrolltrigger" ||
      rawTrack.mechanism === "gsap-tween" ||
      rawTrack.mechanism === "waapi" ||
      rawTrack.mechanism === "js-raf" ||
      rawTrack.mechanism === "intersection-observer" ||
      rawTrack.mechanism === "view-transition" ||
      rawTrack.mechanism === "unknown"
        ? rawTrack.mechanism
        : "unknown";
    const scrollMode = rawTrack.scrollMode === "element" || scroll?.scrollMode === "element" ? "element" : "document";
    const rawRoot =
      scrollMode === "element"
        ? typeof rawTrack.scrollRoot === "string" && rawTrack.scrollRoot.trim()
          ? redactMotionLabel(rawTrack.scrollRoot, MOTION_EVIDENCE_LIMITS.maxSelectorChars)
          : typeof scroll.scrollRoot === "string" && scroll.scrollRoot.trim()
            ? redactMotionLabel(scroll.scrollRoot, MOTION_EVIDENCE_LIMITS.maxSelectorChars)
            : undefined
        : undefined;
    const rawSnap = isObject(rawTrack.snap) ? rawTrack.snap : null;
    const snap: MotionSnap | null = rawSnap
      ? {
          points: Array.isArray(rawSnap.points)
            ? rawSnap.points.filter((p): p is number => typeof p === "number" && Number.isFinite(p))
            : [],
          direction: typeof rawSnap.direction === "string" ? rawSnap.direction : null,
          delayMs: nonNeg(rawSnap.delayMs),
        }
      : null;
    const trigger: MotionTriggerEvidence = {
      id: triggerId,
      sceneId: "scene-scroll",
      selector,
      trackIds: [mergedTrack.id],
      mechanism,
      kind: rawTrack.kind === "scrub" ? "scroll-scrub" : "scroll-enter",
      range: {
        startPx: nonNeg(rawTrack.startPx),
        endPx: nonNeg(rawTrack.endPx),
        scrollMode,
        ...(rawRoot ? { scrollRoot: rawRoot } : {}),
        pin: rawTrack.pin === true,
        pinSpacingPx: nonNeg(rawTrack.pinSpacingPx),
        scrub: rawTrack.kind === "scrub",
        snap,
      },
      timing,
      ...(staggerGroup ? { staggerGroup } : {}),
      provenance,
      confidence,
      gaps: gaps.slice(),
    };
    const mergedTrigger = upsertTrigger(state, trigger);
    scrollScene.triggerIds.push(mergedTrigger.id);
  }
}

function waapiMechanism(record: RawWaapiRecord): MotionMechanism {
  if (record.timeline === "scroll") return "css-scroll-timeline";
  if (record.timeline === "view") return "css-view-timeline";
  return "waapi";
}

function mapRuntimeWaapi(
  state: BuildState,
  record: RawWaapiRecord,
  recordIndex: number,
  runtimeScene: { triggerIds: string[]; trackIds: string[] },
): void {
  if (!isObject(record)) return;
  const selector = safeSelector(record.selector);
  if (!selector) return;
  const keyframes = Array.isArray(record.keyframes) ? record.keyframes : [];
  const propertySamples = new Map<string, SampleInput[]>();
  for (const rawKf of keyframes) {
    if (!isObject(rawKf)) continue;
    const offset = finiteNumber(rawKf.offset);
    if (offset === null) continue;
    const easing =
      typeof rawKf.easing === "string" && rawKf.easing.trim()
        ? redactMotionStyle(rawKf.easing, MOTION_EVIDENCE_LIMITS.maxValueChars)
        : undefined;
    const props = isObject(rawKf.props) ? rawKf.props : {};
    for (const [property, value] of Object.entries(props)) {
      if (!SAFE_CHANNEL_PROP_RE.test(property)) continue;
      if (typeof value !== "string" && typeof value !== "number") continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      const list = propertySamples.get(property) ?? [];
      list.push({
        offset: round(clamp01(offset)),
        value:
          typeof value === "string"
            ? redactMotionStyle(value, MOTION_EVIDENCE_LIMITS.maxValueChars)
            : Math.max(-VALUE_LIMIT, Math.min(VALUE_LIMIT, value)),
        ...(easing ? { easing } : {}),
      });
      propertySamples.set(property, list);
    }
  }
  const channels: MotionPropertyChannel[] = [];
  for (const [property, samples] of propertySamples) {
    channels.push(...channelsFromPropertySamples(property, samples, "runtime-api", 1, []));
  }
  if (channels.length > MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack) {
    channels.splice(
      0,
      channels.length,
      ...sampleEndpointPreserving(channels, MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack),
    );
  }

  const rawTiming: Record<string, unknown> = isObject(record.timing) ? record.timing : {};
  let effectiveEasingRaw: unknown = rawTiming.easing;
  const rawTimingEasing =
    typeof rawTiming.easing === "string" && rawTiming.easing.trim() ? rawTiming.easing.trim() : null;
  const keyframeEasings = new Set<string>();
  for (const rawKf of Array.isArray(record.keyframes) ? record.keyframes : []) {
    if (!isObject(rawKf)) continue;
    const kfEase = typeof rawKf.easing === "string" ? rawKf.easing.trim() : "";
    if (kfEase) keyframeEasings.add(kfEase);
  }
  // CSS animations often put ease-out on each keyframe while the effect's
  // timing.easing reports linear; promote a uniform keyframe easing so timing
  // metrics see the curve the fixture authored.
  if (
    (!rawTimingEasing || /^(?:linear|none)$/i.test(rawTimingEasing)) &&
    keyframeEasings.size === 1
  ) {
    const only = Array.from(keyframeEasings)[0]!;
    if (!/^(?:linear|none)$/i.test(only)) effectiveEasingRaw = only;
  }
  const easing = exactEasingOrUnknown(effectiveEasingRaw, "runtime-api");
  const timing = makeTiming({
    durationMs: rawTiming.durationMs,
    delayMs: rawTiming.delayMs,
    iterations: rawTiming.iterations,
    direction: rawTiming.direction,
    fill: rawTiming.fill,
    easing,
  });
  const gaps = withTimingGaps([], timing);
  const mechanism = waapiMechanism(record);
  const kind: MotionTriggerEvidence["kind"] =
    record.timeline === "scroll"
      ? "scroll-scrub"
      : record.timeline === "view"
        ? "scroll-enter"
        : "animation";
  const trackId = state.nextId("track");
  const track: MotionTrackEvidence = {
    id: trackId,
    selector,
    channels,
    timing,
    provenance: "runtime-api",
    confidence: 1,
    gaps: gaps.slice(),
  };
  // Distinct WAAPI animations on one element carry their own timing and
  // keyframes; keep one track per recorded animation instead of merging by
  // selector alone.
  const mergedTrack = upsertTrack(state, track, `waapi:${recordIndex}`);
  runtimeScene.trackIds.push(mergedTrack.id);

  const trigger: MotionTriggerEvidence = {
    id: state.nextId("trigger"),
    sceneId: "scene-runtime",
    selector,
    trackIds: [mergedTrack.id],
    mechanism,
    kind,
    range:
      record.timeline === "scroll" || record.timeline === "view"
        ? {
            startPx: null,
            endPx: null,
            scrollMode: "document",
            pin: false,
            pinSpacingPx: null,
            scrub: record.timeline === "scroll",
            snap: null,
          }
        : null,
    timing,
    provenance: "runtime-api",
    confidence: 1,
    gaps: gaps.slice(),
  };
  const mergedTrigger = upsertTrigger(state, trigger);
  runtimeScene.triggerIds.push(mergedTrigger.id);
}

const GSAP_META_KEYS = new Set([
  "scrub", "pin", "snap", "duration", "delay", "ease", "stagger", "repeat", "yoyo", "yoyoEase",
  "repeatDelay", "start", "end", "trigger", "scroller", "horizontal", "markers", "once",
  "toggleActions", "invalidateOnRefresh", "anticipatePin", "pinSpacing", "pinSpacer", "endTrigger",
  "id", "paused", "overwrite", "immediateRender", "lazy", "defaults", "scrollTrigger", "onComplete",
  "onStart", "onUpdate", "onToggle", "onEnter", "onLeave", "onEnterBack", "onLeaveBack", "onRefresh",
  "callbackScope", "data", "inherit", "keyframes", "runBackwards", "startAt",
]);

function gsapPropsToChannelProps(props: unknown): string[] {
  if (!Array.isArray(props)) return [];
  const out: string[] = [];
  for (const raw of props) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const prop = raw.trim();
    let mapped: string[];
    if (prop === "x" || prop === "y" || prop === "z") mapped = [`transform.${prop}`];
    else if (prop === "rotate" || prop === "rotation") mapped = ["transform.rotate"];
    else if (prop === "scaleX") mapped = ["transform.scaleX"];
    else if (prop === "scaleY") mapped = ["transform.scaleY"];
    else if (prop === "scale") mapped = ["transform.scaleX", "transform.scaleY"];
    else if (prop === "skewX") mapped = ["transform.skewX"];
    else if (prop === "skewY") mapped = ["transform.skewY"];
    else if (prop === "autoAlpha") mapped = ["opacity"];
    else {
      const kebab = prop.startsWith("--")
        ? prop
        : prop.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
      if (!SAFE_CHANNEL_PROP_RE.test(kebab)) continue;
      mapped = [kebab];
    }
    for (const key of mapped) if (!out.includes(key)) out.push(key);
  }
  return out.slice(0, MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack);
}

function gsapChannels(props: unknown, provenance: MotionProvenance, confidence: number): MotionPropertyChannel[] {
  return gsapPropsToChannelProps(props).map((property) =>
    makeChannel(property, [], provenance, confidence, []),
  );
}

function secondsToMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, round(value * 1000, 2));
  if (typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.max(0, round(n * 1000, 2));
  }
  return null;
}

function gsapSiblingPattern(
  selector: string,
): { prefix: string; tag: string; nth: number } | null {
  const match = /^(.*>)?([a-z][a-z0-9-]*):nth-of-type\((\d+)\)$/i.exec(selector);
  if (!match) return null;
  const nth = Number(match[3]);
  if (!Number.isFinite(nth) || nth < 1) return null;
  return { prefix: match[1] ?? "", tag: match[2]!.toLowerCase(), nth };
}

function mapRuntimeGsap(
  state: BuildState,
  record: RawGsapTrigger,
  index: number,
  runtimeScene: { triggerIds: string[]; trackIds: string[] },
  timelines: Map<string, MotionTimelineGroup>,
): void {
  if (!isObject(record)) return;
  const selector = safeSelector(record.selector);
  if (!selector) return;
  const vars = isObject(record.vars) ? record.vars : {};
  const rawChildren = Array.isArray(record.children) ? record.children : [];
  const children = rawChildren.filter(
    (child): child is RawGsapTrigger["children"][number] =>
      isObject(child) && safeSelector(child.selector) !== "",
  );
  const easeChild = children.find((c) => typeof c.ease === "string" && c.ease.trim());
  const rawEase =
    (easeChild && typeof easeChild.ease === "string" && easeChild.ease) ||
    (typeof vars.ease === "string" && vars.ease) ||
    null;
  const easing = exactEasingOrUnknown(rawEase, "gsap-registry");
  const staggerFromChild = children.find((c) => nonNeg(c.staggerMs) !== null);
  const staggerMs =
    staggerFromChild !== undefined
      ? nonNeg(staggerFromChild.staggerMs)
      : secondsToMs(vars.stagger);
  const durationChild = children.find((c) => nonNeg(c.durationMs) !== null);
  const durationMs =
    (durationChild ? nonNeg(durationChild.durationMs) : null) ??
    secondsToMs(vars.duration);
  const timing = makeTiming({
    durationMs,
    delayMs: secondsToMs(vars.delay),
    staggerMs,
    easing,
  });
  const gaps = withTimingGaps([], timing);
  const timelineId =
    typeof record.timelineId === "string" && record.timelineId.trim()
      ? redactMotionLabel(record.timelineId, MOTION_EVIDENCE_LIMITS.maxLabelChars)
      : undefined;
  const fallbackGroupId = `gsap-timeline-${index + 1}`;
  const siblingGroup = children.length > 1 ? timelineId ?? fallbackGroupId : undefined;
  const groupId = timelineId ?? siblingGroup;
  const rootStartMs = nonNeg(record.timelinePositionMs) ?? 0;
  const triggerId = state.nextId("trigger");
  const childStartRaw = children.map((child) => nonNeg(child.startTimeMs) ?? 0);
  // The recorder explicitly marks children as timeline-local ("relative");
  // child.startTime is local to the parent timeline while timelinePositionMs
  // is the timeline's global start. Legacy/unmarked captures may carry
  // absolute child times, which are only recognizable when the first child
  // starts at the timeline root.
  const recordedBase = record.childrenTimeBase;
  const subtractRootStart =
    recordedBase === "absolute" ||
    (recordedBase !== "relative" &&
      rootStartMs > 0 &&
      childStartRaw.length > 0 &&
      childStartRaw.every((start) => start >= rootStartMs - 0.5) &&
      Math.min(...childStartRaw) - rootStartMs <= 2);
  const snap =
    isObject(record.snap) && Array.isArray(record.snap.points)
      ? {
          points: record.snap.points.filter(
            (p): p is number => typeof p === "number" && Number.isFinite(p),
          ),
          direction: typeof record.snap.direction === "string" ? record.snap.direction : null,
          delayMs: nonNeg(record.snap.delayMs),
        }
      : null;
  const makeRange = (): NonNullable<MotionTriggerEvidence["range"]> => ({
    startPx: nonNeg(record.startPx),
    endPx: nonNeg(record.endPx),
    scrollMode: "document",
    pin: record.pin === true,
    pinSpacingPx: nonNeg(record.pinSpacingPx),
    scrub: record.scrub === true,
    snap: snap ? { ...snap, points: snap.points.slice() } : null,
  });

  interface ChildPlan {
    child: RawGsapTrigger["children"][number];
    selector: string;
    targetSelectors: string[] | null;
    order: number;
    relMs: number;
    baseMs: number;
    ownStaggerMs: number | null;
    childEasing: ReturnType<typeof exactEasingOrUnknown>;
    childTiming: MotionTiming;
    childGaps: MotionGapCode[];
    staggerGroup?: string;
    staggerIndex?: number;
  }
  interface StaggerGroupInfo {
    id: string;
    key: string;
    baseMs: number;
    staggerMs: number;
    durationMs: number | null;
    easeRaw: string | null;
    childEasing: ReturnType<typeof exactEasingOrUnknown>;
    primarySelector: string;
    members: ChildPlan[];
  }

  const recordedTargetSelectors = (
    child: RawGsapTrigger["children"][number],
    fallbackSelector: string,
  ): string[] | null => {
    if (!Array.isArray(child.targetSelectors)) return null;
    const out: string[] = [];
    for (const raw of child.targetSelectors) {
      const selectorValue = safeSelector(raw);
      if (selectorValue && !out.includes(selectorValue) && out.length < 40) {
        out.push(selectorValue);
      }
    }
    if (out.length === 0) return null;
    if (!out.includes(fallbackSelector)) {
      out.unshift(fallbackSelector);
      if (out.length > 40) out.length = 40;
    }
    const targetCount = finiteNumber(child.targetCount);
    const declaredCount = Math.max(
      Array.isArray(child.targetSelectors) ? child.targetSelectors.length : 0,
      targetCount === null ? 0 : Math.floor(targetCount),
    );
    if (declaredCount > out.length) {
      state.markTruncated(
        `GSAP child targets truncated to ${out.length} of ${declaredCount}`,
      );
    }
    return out;
  };

  const plans: ChildPlan[] = children
    .map((child, order) => ({ child, order, selector: safeSelector(child.selector) }))
    .filter((entry) => entry.selector !== "")
    .map(({ child, order, selector: childSelector }) => {
      const childEase = (typeof child.ease === "string" && child.ease) || rawEase || null;
      const childEasing = exactEasingOrUnknown(childEase, "gsap-registry");
      const startMs = nonNeg(child.startTimeMs) ?? 0;
      const relMs = Math.max(
        0,
        round(subtractRootStart ? startMs - rootStartMs : startMs, 2),
      );
      return {
        child,
        selector: childSelector,
        targetSelectors: recordedTargetSelectors(child, childSelector),
        relMs,
        baseMs: relMs,
        ownStaggerMs: nonNeg(child.staggerMs),
        childEasing,
        childTiming: makeTiming({
          durationMs: child.durationMs,
          staggerMs: nonNeg(child.staggerMs),
          easing: childEasing,
        }),
        childGaps: [] as MotionGapCode[],
        order,
      };
    });
  for (const plan of plans) {
    plan.childGaps = withTimingGaps([], plan.childTiming);
  }

  const staggerGroups: StaggerGroupInfo[] = [];
  let staggerGroupSeq = 0;
  const sortedForStagger = plans.slice().sort((a, b) => a.relMs - b.relMs || a.order - b.order);
  for (const plan of sortedForStagger) {
    const own = plan.ownStaggerMs;
    if (own === null || !(own > 0)) continue;
    const childEase = (typeof plan.child.ease === "string" && plan.child.ease) || rawEase || null;
    const key = `${own}|${plan.child.durationMs ?? "null"}|${childEase ?? ""}`;
    let group = staggerGroups.find((candidate) => {
      if (candidate.key !== key) return false;
      const diff = plan.relMs - candidate.baseMs;
      if (diff < -0.01) return false;
      const ratio = diff / own;
      return Math.abs(ratio - Math.round(ratio)) <= 0.05;
    });
    if (!group) {
      group = {
        id: `${groupId ?? fallbackGroupId}-stagger-${++staggerGroupSeq}`,
        key,
        baseMs: plan.relMs,
        staggerMs: own,
        durationMs: plan.child.durationMs,
        easeRaw: childEase,
        childEasing: plan.childEasing,
        primarySelector: plan.selector,
        members: [],
      };
      staggerGroups.push(group);
    }
    const ratio = (plan.relMs - group.baseMs) / own;
    plan.staggerGroup = group.id;
    plan.staggerIndex = Math.max(0, Math.round(ratio));
    plan.baseMs = group.baseMs;
    group.members.push(plan);
  }

  const triggerStaggerGroup = plans.find(
    (plan) => plan.selector === selector && plan.staggerGroup,
  )?.staggerGroup;
  const trigger: MotionTriggerEvidence = {
    id: triggerId,
    sceneId: "scene-runtime",
    selector,
    trackIds: [],
    mechanism: "gsap-scrolltrigger",
    kind: record.scrub === true ? "scroll-scrub" : "scroll-enter",
    range: makeRange(),
    timing,
    ...(triggerStaggerGroup ? { staggerGroup: triggerStaggerGroup } : {}),
    ...(groupId ? { timelineId: groupId } : {}),
    timelinePositionMs: children.length > 0 ? 0 : nonNeg(record.timelinePositionMs),
    provenance: "gsap-registry",
    confidence: 0.95,
    gaps: gaps.slice(),
  };

  const updateExistingTrigger = (
    target: MotionTriggerEvidence,
    childTiming: MotionTiming,
    childGaps: MotionGapCode[],
    positionMs: number,
    staggerGroup?: string,
  ): void => {
    target.mechanism = "gsap-scrolltrigger";
    target.kind = record.scrub === true ? "scroll-scrub" : "scroll-enter";
    const range = makeRange();
    // Snap is ScrollTrigger-level primary metadata; non-primary child triggers
    // keep snap null like observed scroll triggers.
    range.snap = null;
    target.range = range;
    target.provenance = "gsap-registry";
    target.confidence = Math.max(target.confidence, 0.95);
    target.timing = makeTiming({
      durationMs: childTiming.durationMs,
      delayMs: childTiming.delayMs,
      staggerMs: childTiming.staggerMs,
      iterations: childTiming.iterations,
      direction: childTiming.direction,
      fill: childTiming.fill,
      easing: childTiming.easing,
    });
    const residualGaps = target.gaps.filter(
      (gap) => gap !== "unmeasured-duration" && gap !== "unmeasured-easing",
    );
    target.gaps = withTimingGaps(uniqueGaps(residualGaps, childGaps), target.timing);
    if (groupId) target.timelineId = groupId;
    target.timelinePositionMs = positionMs;
    if (staggerGroup) target.staggerGroup = staggerGroup;
  };

  const planBySelector = new Map<string, ChildPlan>();
  for (const plan of plans) {
    if (!planBySelector.has(plan.selector)) planBySelector.set(plan.selector, plan);
  }

  const childTracks: MotionTrackEvidence[] = [];
  if (plans.length > 0) {
    for (const plan of plans) {
      const track: MotionTrackEvidence = {
        id: state.nextId("track"),
        selector: plan.selector,
        channels: gsapChannels(plan.child.props, "gsap-registry", 0.95),
        timing: plan.childTiming,
        ...(plan.staggerGroup
          ? { staggerGroup: plan.staggerGroup, staggerIndex: plan.staggerIndex ?? 0 }
          : {}),
        ...(groupId ? { timelineId: groupId } : {}),
        timelinePositionMs: plan.baseMs,
        provenance: "gsap-registry",
        confidence: 0.95,
        gaps: plan.childGaps.slice(),
      };
      const mergedTrack = upsertTrack(state, track);
      childTracks.push(mergedTrack);
      runtimeScene.trackIds.push(mergedTrack.id);
    }
  } else {
    const varsProps = gsapPropsToChannelProps(
      Object.keys(vars).filter((key) => !GSAP_META_KEYS.has(key)),
    );
    const track: MotionTrackEvidence = {
      id: state.nextId("track"),
      selector,
      channels: varsProps.map((property) => makeChannel(property, [], "gsap-registry", 0.95, [])),
      timing,
      ...(groupId ? { timelineId: groupId } : {}),
      timelinePositionMs: nonNeg(record.timelinePositionMs),
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: gaps.slice(),
    };
    const mergedTrack = upsertTrack(state, track);
    childTracks.push(mergedTrack);
    runtimeScene.trackIds.push(mergedTrack.id);
  }
  trigger.trackIds = childTracks.map((t) => t.id);
  const mergedTrigger = upsertTrigger(state, trigger);
  runtimeScene.triggerIds.push(mergedTrigger.id);

  for (const plan of plans) {
    const existingTrigger = state.triggerBySelector.get(plan.selector);
    if (!existingTrigger || existingTrigger === mergedTrigger) continue;
    updateExistingTrigger(
      existingTrigger,
      plan.childTiming,
      plan.childGaps,
      plan.baseMs,
      plan.staggerGroup,
    );
  }

  // A captured stagger tween records its bounded actual target list; only
  // those targets join the group. Legacy rows without targetSelectors fall
  // back to same-parent structural siblings, but never overwrite another
  // child's own plan.
  const createChildTrigger = (
    selectorValue: string,
    plan: ChildPlan,
    positionMs: number,
    staggerGroupId: string,
  ): MotionTriggerEvidence => {
    const range = makeRange();
    range.snap = null;
    return {
      id: state.nextId("trigger"),
      sceneId: "scene-runtime",
      selector: selectorValue,
      trackIds: [],
      mechanism: "gsap-scrolltrigger",
      kind: record.scrub === true ? "scroll-scrub" : "scroll-enter",
      range,
      timing: makeTiming({
        durationMs: plan.childTiming.durationMs,
        delayMs: plan.childTiming.delayMs,
        staggerMs: plan.childTiming.staggerMs,
        iterations: plan.childTiming.iterations,
        direction: plan.childTiming.direction,
        fill: plan.childTiming.fill,
        easing: plan.childTiming.easing,
      }),
      ...(groupId ? { timelineId: groupId } : {}),
      timelinePositionMs: positionMs,
      staggerGroup: staggerGroupId,
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps: plan.childGaps.slice(),
    };
  };

  for (const group of staggerGroups) {
    const siblingTiming = makeTiming({
      durationMs: group.durationMs,
      staggerMs: group.staggerMs,
      easing: group.childEasing,
    });
    const siblingGaps = withTimingGaps([], siblingTiming);
    const hasExplicitTargets = group.members.some((member) => member.targetSelectors !== null);
    const entries: { selector: string; plan: ChildPlan; index: number }[] = [];
    if (hasExplicitTargets) {
      const seenTargets = new Set<string>();
      for (const plan of group.members.slice().sort((a, b) => a.relMs - b.relMs || a.order - b.order)) {
        const targets = plan.targetSelectors ?? [plan.selector];
        for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
          const targetSelector = targets[targetIndex]!;
          if (seenTargets.has(targetSelector)) continue;
          seenTargets.add(targetSelector);
          const index = Math.max(0, plan.staggerIndex ?? 0) + targetIndex;
          entries.push({ selector: targetSelector, plan, index });
        }
      }
    } else {
      const primaryPattern = gsapSiblingPattern(group.primarySelector);
      if (!primaryPattern) continue;
      const matched = state.tracks
        .map((track) => ({ track, pattern: gsapSiblingPattern(track.selector) }))
        .filter(
          (entry): entry is { track: MotionTrackEvidence; pattern: { prefix: string; tag: string; nth: number } } =>
            entry.pattern !== null &&
            entry.pattern.prefix === primaryPattern.prefix &&
            entry.pattern.tag === primaryPattern.tag,
        )
        .sort((a, b) => a.pattern.nth - b.pattern.nth);
      const matchedEntries: typeof entries = [];
      for (const { track } of matched) {
        const owner = planBySelector.get(track.selector);
        if (owner && owner.staggerGroup !== group.id) continue;
        matchedEntries.push({
          selector: track.selector,
          plan: owner ?? group.members[0]!,
          index: matchedEntries.length,
        });
      }
      entries.push(...matchedEntries);
    }
    for (const entry of entries) {
      const owner = planBySelector.get(entry.selector);
      if (owner && owner.staggerGroup !== group.id) continue;
      const plan = owner ?? entry.plan;
      const timingToUse = plan?.childTiming ?? siblingTiming;
      const gapsToUse = plan?.childGaps ?? siblingGaps;
      let track = state.trackBySelector.get(entry.selector);
      if (!track) {
        if (!hasExplicitTargets) continue;
        track = {
          id: state.nextId("track"),
          selector: entry.selector,
          channels: gsapChannels(
            plan?.child.props ?? group.members[0]?.child.props,
            "gsap-registry",
            0.95,
          ),
          timing: timingToUse,
          staggerGroup: group.id,
          staggerIndex: entry.index,
          ...(groupId ? { timelineId: groupId } : {}),
          timelinePositionMs: group.baseMs,
          provenance: "gsap-registry",
          confidence: 0.95,
          gaps: gapsToUse.slice(),
        };
        state.tracks.push(track);
        state.trackBySelector.set(track.selector, track);
        state.trackByKey.set(track.selector, track);
        runtimeScene.trackIds.push(track.id);
      } else {
        track.staggerGroup = group.id;
        track.staggerIndex = entry.index;
        if (groupId) track.timelineId = groupId;
        track.timelinePositionMs = group.baseMs;
        track.timing = timingToUse;
        track.provenance = "gsap-registry";
        track.confidence = Math.max(track.confidence, 0.95);
        const residualGaps = track.gaps.filter(
          (gap) => gap !== "unmeasured-duration" && gap !== "unmeasured-easing",
        );
        track.gaps = withTimingGaps(uniqueGaps(residualGaps, gapsToUse), timingToUse);
      }
      const existingTrigger = state.triggerBySelector.get(track.selector);
      if (existingTrigger && existingTrigger !== mergedTrigger) {
        updateExistingTrigger(
          existingTrigger,
          timingToUse,
          gapsToUse,
          group.baseMs,
          group.id,
        );
      } else if (!existingTrigger && hasExplicitTargets) {
        const newTrigger = createChildTrigger(
          track.selector,
          plan ?? group.members[0]!,
          group.baseMs,
          group.id,
        );
        newTrigger.trackIds = [track.id];
        const mergedNewTrigger = upsertTrigger(state, newTrigger);
        runtimeScene.triggerIds.push(mergedNewTrigger.id);
      }
    }
  }

  if (groupId) {
    const existing = timelines.get(groupId);
    if (existing) {
      if (!existing.triggerIds.includes(mergedTrigger.id)) existing.triggerIds.push(mergedTrigger.id);
      existing.positionMs ??= trigger.timelinePositionMs ?? null;
      existing.staggerMs ??= staggerMs ?? null;
    } else {
      timelines.set(groupId, {
        id: groupId,
        triggerIds: [mergedTrigger.id],
        positionMs: trigger.timelinePositionMs ?? null,
        staggerMs: staggerMs ?? null,
      });
    }
  }
}

function aggregateCdpEvents(rawEvents: CdpAnimationEvent[]): CdpAnimationEvent[] {
  if (!Array.isArray(rawEvents)) return [];
  const byId = new Map<string, CdpAnimationEvent>();
  const order: string[] = [];
  for (const raw of rawEvents) {
    if (!isObject(raw)) continue;
    const rawId = typeof raw.id === "string" ? raw.id : typeof raw.id === "number" ? String(raw.id) : "";
    const id = redactMotionLabel(rawId, MOTION_EVIDENCE_LIMITS.maxLabelChars);
    if (!id) continue;
    let agg = byId.get(id);
    if (!agg) {
      agg = {
        id,
        kind: "created",
        type: null,
        name: null,
        playState: null,
        currentTimeMs: null,
        durationMs: null,
        easing: null,
        targetSelector: null,
      };
      byId.set(id, agg);
      order.push(id);
    }
    if (raw.kind === "created" || raw.kind === "started" || raw.kind === "updated" || raw.kind === "canceled") {
      agg.kind = raw.kind;
    }
    if (typeof raw.type === "string" && raw.type.trim()) agg.type = redactMotionLabel(raw.type, 120) || null;
    if (typeof raw.name === "string" && raw.name.trim()) agg.name = redactMotionLabel(raw.name, 120) || null;
    if (typeof raw.playState === "string" && raw.playState.trim()) agg.playState = redactMotionLabel(raw.playState, 40) || null;
    if (finiteNumber(raw.currentTimeMs) !== null) agg.currentTimeMs = nonNeg(raw.currentTimeMs);
    if (finiteNumber(raw.durationMs) !== null) agg.durationMs = nonNeg(raw.durationMs);
    if (typeof raw.easing === "string" && raw.easing.trim()) {
      agg.easing = redactMotionStyle(raw.easing, MOTION_EVIDENCE_LIMITS.maxValueChars) || null;
    }
    const selector = safeSelector(raw.targetSelector);
    if (selector) agg.targetSelector = selector;
  }
  return order.map((id) => byId.get(id)!).filter((event) => event.targetSelector !== null);
}

function cdpMechanism(event: CdpAnimationEvent): MotionMechanism {
  const text = `${event.type ?? ""} ${event.name ?? ""}`.toLowerCase();
  if (text.includes("csstransition") || /\btransition\b/.test(text)) return "css-transition";
  if (text.includes("cssanimation")) return "css-animation";
  if (text.includes("webanimation") || text.includes("web-animation")) return "waapi";
  if (text.includes("animation")) return "css-animation";
  return "unknown";
}

function applyCdpEnrichment(
  state: BuildState,
  existing: MotionTrackEvidence | MotionTriggerEvidence,
  eventTiming: MotionTiming,
  eventMechanism: MotionMechanism,
  eventGaps: MotionGapCode[],
): void {
  const exact = existing.provenance === "runtime-api" || existing.provenance === "gsap-registry";
  const existingDuration = existing.timing.durationMs;
  if (exact) {
    let changed = false;
    if (existing.timing.durationMs === null && eventTiming.durationMs !== null) {
      existing.timing.durationMs = eventTiming.durationMs;
      changed = true;
    } else if (
      existing.timing.durationMs !== null &&
      eventTiming.durationMs !== null &&
      existing.timing.durationMs !== eventTiming.durationMs
    ) {
      noteConflict(state, existing.selector, existing.provenance, "cdp");
    }
    if (existing.timing.easing.source === "unknown" && eventTiming.easing.source !== "unknown") {
      existing.timing.easing = eventTiming.easing;
      changed = true;
    }
    if (changed || existingDuration === null) {
      existing.gaps = withTimingGaps(uniqueGaps(existing.gaps, eventGaps), existing.timing);
    }
    return;
  }
  const priorProvenance = existing.provenance;
  if ((PRIORITY[priorProvenance] ?? 0) <= PRIORITY.cdp) {
    if (priorProvenance !== "cdp") {
      noteConflict(state, existing.selector, "cdp", priorProvenance);
    }
    existing.provenance = "cdp";
    existing.confidence = Math.max(existing.confidence, 0.9);
  }
  if (eventTiming.durationMs !== null && existing.timing.durationMs !== eventTiming.durationMs) {
    existing.timing.durationMs = eventTiming.durationMs;
  }
  if (eventTiming.easing.source !== "unknown" && existing.timing.easing.source === "unknown") {
    existing.timing.easing = eventTiming.easing;
  }
  if ("mechanism" in existing && existing.mechanism === "unknown" && eventMechanism !== "unknown") {
    existing.mechanism = eventMechanism;
  }
  existing.gaps = withTimingGaps(uniqueGaps(existing.gaps, eventGaps), existing.timing);
}

function mapCdp(
  state: BuildState,
  events: CdpAnimationEvent[],
  cdpScene: { triggerIds: string[]; trackIds: string[] },
): void {
  for (const event of aggregateCdpEvents(events)) {
    const selector = event.targetSelector;
    if (!selector) continue;
    const mechanism = cdpMechanism(event);
    const easing =
      event.easing && event.easing.trim()
        ? exactEasingOrUnknown(event.easing, "cdp")
        : unknownEasing();
    const timing = makeTiming({
      durationMs: event.durationMs,
      easing,
    });
    const gaps = withTimingGaps([], timing);
    const existingTrack = state.trackBySelector.get(selector);
    const existingTrigger = state.triggerBySelector.get(selector);
    if (existingTrack || existingTrigger) {
      if (existingTrack) applyCdpEnrichment(state, existingTrack, timing, mechanism, gaps);
      if (existingTrigger) applyCdpEnrichment(state, existingTrigger, timing, mechanism, gaps);
      continue;
    }
    const kind: MotionTriggerEvidence["kind"] =
      mechanism === "css-transition" ? "transition" : "animation";
    const track: MotionTrackEvidence = {
      id: state.nextId("track"),
      selector,
      channels: [],
      timing,
      provenance: "cdp",
      confidence: 0.9,
      gaps: gaps.slice(),
    };
    const mergedTrack = upsertTrack(state, track);
    cdpScene.trackIds.push(mergedTrack.id);
    const trigger: MotionTriggerEvidence = {
      id: state.nextId("trigger"),
      sceneId: "scene-cdp",
      selector,
      trackIds: [mergedTrack.id],
      mechanism,
      kind,
      range: null,
      timing,
      provenance: "cdp",
      confidence: 0.9,
      gaps: gaps.slice(),
    };
    const mergedTrigger = upsertTrigger(state, trigger);
    cdpScene.triggerIds.push(mergedTrigger.id);
  }
}

// ---------------------------------------------------------------------------
// Graph builder

export function buildMotionEvidenceGraph(input: MotionGraphInput): {
  graph: MotionEvidenceGraph;
  warnings: string[];
} {
  const source = isObject(input) ? (input as MotionGraphInput) : ({} as MotionGraphInput);
  const warnings: string[] = [];
  try {
    let seq = 0;
    const graphGaps = new Set<MotionGapCode>();
    const addGraphGap = (gap: MotionGapCode): void => {
      graphGaps.add(gap);
    };
    let truncated = false;
    const stateLimitations: string[] = [];
    const markGraphTruncated = (message: string): void => {
      truncated = true;
      addGraphGap("budget-truncated");
      if (message && !stateLimitations.includes(message)) stateLimitations.push(message);
    };
    const state: BuildState = {
      tracks: [],
      triggers: [],
      trackBySelector: new Map(),
      trackByKey: new Map(),
      triggerBySelector: new Map(),
      limitations: stateLimitations,
      conflictKeys: new Set(),
      nextId: (prefix) => `${prefix}-${++seq}`,
      markTruncated: markGraphTruncated,
    };
    const scrollScene = { triggerIds: [] as string[], trackIds: [] as string[] };
    const runtimeScene = { triggerIds: [] as string[], trackIds: [] as string[] };
    const cdpScene = { triggerIds: [] as string[], trackIds: [] as string[] };
    const timelines = new Map<string, MotionTimelineGroup>();

    const scroll = source.scroll;
    if (isObject(scroll)) {
      try {
        truncated = truncated || scroll.truncated === true;
        if (Array.isArray(scroll.limitations)) {
          for (const item of scroll.limitations) {
            if (typeof item === "string") state.limitations.push(item);
          }
        }
        if (scroll.truncated === true) addGraphGap("budget-truncated");
        mapTrackAndTriggerFromScroll(state, scroll, scrollScene);
      } catch {
        truncated = true;
        addGraphGap("verification-partial");
        state.limitations.push("scroll evidence mapping failed; partial graph preserved");
        warnings.push("scroll evidence mapping failed; partial graph preserved");
      }
    }

    const runtime = source.runtime;
    if (isObject(runtime)) {
      try {
        truncated = truncated || runtime.truncated === true;
        if (Array.isArray(runtime.limitations)) {
          for (const item of runtime.limitations) {
            if (typeof item === "string") state.limitations.push(item);
          }
        }
        if (runtime.truncated === true) addGraphGap("budget-truncated");
        if (Array.isArray(runtime.waapi)) {
          runtime.waapi.forEach((record, index) =>
            mapRuntimeWaapi(state, record, index, runtimeScene),
          );
        }
        if (Array.isArray(runtime.gsap)) {
          runtime.gsap.forEach((record, index) =>
            mapRuntimeGsap(state, record, index, runtimeScene, timelines),
          );
        }
        const opaque: Record<string, unknown> = isObject(runtime.opaque) ? runtime.opaque : {};
        const crossOrigin = finiteNumber(opaque.crossOriginIframes) ?? 0;
        const workers = finiteNumber(opaque.workers) ?? 0;
        const offscreen = finiteNumber(opaque.offscreenCanvases) ?? 0;
        if (crossOrigin > 0) {
          addGraphGap("cross-origin-frame");
          state.limitations.push(`cross-origin frames present (${crossOrigin}); inner motion is opaque`);
        }
        if (workers > 0 || offscreen > 0) {
          addGraphGap("worker-canvas");
          state.limitations.push(
            `worker/offscreen canvas usage present (workers ${workers}, offscreen ${offscreen}); motion may be opaque`,
          );
        }
      } catch {
        truncated = true;
        addGraphGap("verification-partial");
        state.limitations.push("runtime evidence mapping failed; partial graph preserved");
        warnings.push("runtime evidence mapping failed; partial graph preserved");
      }
    }

    const cdpEvents = Array.isArray(source.cdp) ? source.cdp : [];
    if (cdpEvents.length > 0) {
      try {
        mapCdp(state, cdpEvents, cdpScene);
      } catch {
        truncated = true;
        addGraphGap("verification-partial");
        state.limitations.push("CDP evidence mapping failed; partial graph preserved");
        warnings.push("CDP evidence mapping failed; partial graph preserved");
      }
    }

    const visualTracks: MotionVisualTrack[] = [];
    const visualBySelector = new Map<string, MotionVisualTrack>();
    const usedVisualIds = new Set<string>();
    let visualIdSeq = 0;
    const claimVisualId = (preferred?: unknown): string => {
      if (
        typeof preferred === "string" &&
        preferred.trim() &&
        !usedVisualIds.has(preferred)
      ) {
        usedVisualIds.add(preferred);
        return preferred;
      }
      let id = "";
      do {
        visualIdSeq++;
        id = `visual-${visualIdSeq}`;
      } while (usedVisualIds.has(id));
      usedVisualIds.add(id);
      return id;
    };
    const upsertVisualTrack = (candidate: MotionVisualTrack): void => {
      const selector = safeSelector(candidate.selector);
      if (!selector) return;
      const existing = visualBySelector.get(selector);
      if (existing) {
        if (candidate.frames.length > existing.frames.length) {
          existing.frames = candidate.frames.slice();
        }
        if (existing.renderer === "unknown" && candidate.renderer !== "unknown") {
          existing.renderer = candidate.renderer;
        }
        const existingArea = existing.roi.width * existing.roi.height;
        const candidateArea = candidate.roi.width * candidate.roi.height;
        if (existingArea === 0 && candidateArea > 0) {
          existing.roi = { ...candidate.roi };
        }
        existing.confidence = Math.max(existing.confidence, candidate.confidence);
        existing.gaps = uniqueGaps(existing.gaps, candidate.gaps);
        return;
      }
      if (visualTracks.length >= MOTION_EVIDENCE_LIMITS.maxVisualTracks) {
        truncated = true;
        addGraphGap("budget-truncated");
        const capMessage = `visual tracks capped at ${MOTION_EVIDENCE_LIMITS.maxVisualTracks}`;
        if (!state.limitations.includes(capMessage)) state.limitations.push(capMessage);
        return;
      }
      const track: MotionVisualTrack = {
        ...candidate,
        id: claimVisualId(candidate.id),
        selector,
        opaque: true,
        roi: { ...candidate.roi },
        frames: candidate.frames.slice(),
        provenance: "visual-inference",
        gaps: candidate.gaps.slice(),
      };
      visualTracks.push(track);
      visualBySelector.set(selector, track);
    };
    if (isObject(runtime) && Array.isArray(runtime.renderers)) {
      let visualIndex = 0;
      for (const raw of runtime.renderers) {
        if (!isObject(raw)) continue;
        const selector = safeSelector(raw.selector);
        if (!selector) continue;
        const renderer =
          raw.renderer === "canvas-2d" ||
          raw.renderer === "webgl" ||
          raw.renderer === "lottie" ||
          raw.renderer === "rive" ||
          raw.renderer === "video"
            ? raw.renderer
            : "unknown";
        const roi: Record<string, unknown> = isObject(raw.roi) ? raw.roi : {};
        visualIndex++;
        upsertVisualTrack({
          id: `visual-${visualIndex}`,
          selector,
          renderer,
          opaque: true,
          roi: {
            x: finiteNumber(roi.x) ?? 0,
            y: finiteNumber(roi.y) ?? 0,
            width: nonNeg(roi.width) ?? 0,
            height: nonNeg(roi.height) ?? 0,
          },
          frames: [],
          provenance: "visual-inference",
          confidence: 0.3,
          gaps: ["opaque-renderer"],
        });
        addGraphGap("opaque-renderer");
      }
    }
    if (isObject(source.macro) && Array.isArray(source.macro.visualTracks)) {
      for (const track of source.macro.visualTracks) {
        if (!isObject(track)) continue;
        const rawTrack = track as unknown as MotionVisualTrack;
        const candidate: MotionVisualTrack = {
          ...rawTrack,
          frames: Array.isArray(rawTrack.frames) ? rawTrack.frames : [],
          roi: isObject(rawTrack.roi)
            ? rawTrack.roi
            : { x: 0, y: 0, width: 0, height: 0 },
          gaps: Array.isArray(rawTrack.gaps) ? rawTrack.gaps : [],
          confidence: typeof rawTrack.confidence === "number" ? rawTrack.confidence : 0.3,
          renderer: rawTrack.renderer ?? "unknown",
        };
        upsertVisualTrack(candidate);
      }
    }

    const scenes: MotionScene[] = [];
    if (scrollScene.triggerIds.length > 0 || scrollScene.trackIds.length > 0) {
      scenes.push({
        id: "scene-scroll",
        label: "scroll",
        startPx: 0,
        endPx: isObject(scroll) ? nonNeg(scroll.maxScrollPx) : null,
        triggerIds: Array.from(new Set(scrollScene.triggerIds)),
        trackIds: Array.from(new Set(scrollScene.trackIds)),
      });
    }
    if (runtimeScene.triggerIds.length > 0 || runtimeScene.trackIds.length > 0) {
      scenes.push({
        id: "scene-runtime",
        label: "runtime",
        startPx: null,
        endPx: null,
        triggerIds: Array.from(new Set(runtimeScene.triggerIds)),
        trackIds: Array.from(new Set(runtimeScene.trackIds)),
      });
    }
    if (cdpScene.triggerIds.length > 0 || cdpScene.trackIds.length > 0) {
      const cdpTriggerIds = Array.from(new Set(cdpScene.triggerIds));
      const cdpTrackIds = Array.from(new Set(cdpScene.trackIds));
      scenes.push({
        id: "scene-cdp",
        label: "runtime",
        startPx: null,
        endPx: null,
        triggerIds: cdpTriggerIds,
        trackIds: cdpTrackIds,
      });
    }
    if (isObject(source.macro) && Array.isArray(source.macro.scenes)) {
      scenes.push(...source.macro.scenes);
    }

    for (const track of state.tracks) {
      for (const gap of track.gaps) addGraphGap(gap);
      for (const channel of track.channels) {
        for (const gap of channel.gaps) addGraphGap(gap);
      }
    }
    for (const trigger of state.triggers) {
      for (const gap of trigger.gaps) addGraphGap(gap);
    }
    for (const track of visualTracks) {
      for (const gap of track.gaps) addGraphGap(gap);
    }

    const rawGraph: MotionEvidenceGraph = {
      version: 1,
      scenes,
      triggers: state.triggers,
      tracks: state.tracks,
      timelines: Array.from(timelines.values()),
      interactions: Array.isArray(source.interactions) ? source.interactions : [],
      textAnimations:
        isObject(source.macro) && Array.isArray(source.macro.textAnimations)
          ? source.macro.textAnimations
          : [],
      visualTracks,
      variants: Array.isArray(source.variants) ? source.variants : [],
      truncated,
      gaps: Array.from(graphGaps),
      limitations: state.limitations,
    };
    const normalized = normalizeMotionEvidence(rawGraph);
    const mergedWarnings: string[] = [];
    const seenWarnings = new Set<string>();
    for (const rawWarning of [...warnings, ...normalized.warnings]) {
      const clean = redactMotionText(rawWarning, MOTION_EVIDENCE_LIMITS.maxFreeTextChars);
      if (!clean || seenWarnings.has(clean) || mergedWarnings.length >= MOTION_EVIDENCE_LIMITS.maxLimitations) {
        continue;
      }
      seenWarnings.add(clean);
      mergedWarnings.push(clean);
    }
    return { graph: normalized.graph, warnings: mergedWarnings };
  } catch {
    const message = "motion evidence graph build failed; using empty graph";
    const normalized = normalizeMotionEvidence({
      version: 1,
      truncated: true,
      gaps: ["verification-partial"],
      limitations: [message],
    });
    return { graph: normalized.graph, warnings: [message] };
  }
}

// ---------------------------------------------------------------------------
// Legacy keyframe projection

function evaluateChannelValue(channel: MotionPropertyChannel, progress: number): string | number | null {
  const keyframes = (Array.isArray(channel.keyframes) ? channel.keyframes : [])
    .filter((kf) => isObject(kf) && finiteNumber(kf.offset) !== null)
    .map((kf) => ({
      offset: clamp01(kf.offset as number),
      value: kf.value,
    }))
    .filter((kf) => typeof kf.value === "string" || (typeof kf.value === "number" && Number.isFinite(kf.value)))
    .sort((a, b) => a.offset - b.offset);
  if (keyframes.length === 0) return null;
  const first = keyframes[0]!;
  if (progress <= first.offset) return first.value;
  const last = keyframes[keyframes.length - 1]!;
  if (progress >= last.offset) return last.value;
  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i]!;
    const b = keyframes[i + 1]!;
    if (progress > b.offset) continue;
    if (typeof a.value === "number" && typeof b.value === "number") {
      const span = b.offset - a.offset;
      if (span <= 0) return b.value;
      const t = (progress - a.offset) / span;
      const value = a.value + (b.value - a.value) * t;
      if (!Number.isFinite(value)) return a.value;
      return Math.max(-VALUE_LIMIT, Math.min(VALUE_LIMIT, round(value, 6)));
    }
    return a.value;
  }
  return last.value;
}

function formatStyleValue(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return formatNumber(Math.max(-VALUE_LIMIT, Math.min(VALUE_LIMIT, value)));
  }
  return redactMotionStyle(value, MOTION_EVIDENCE_LIMITS.maxValueChars);
}

const TRANSFORM_SCALAR_KEYS = new Set([
  "transform.x",
  "transform.y",
  "transform.scaleX",
  "transform.scaleY",
  "transform.rotate",
  "transform.skewX",
]);

export function legacyKeyframesFromTrack(
  track: MotionTrackEvidence,
  maxKeyframes: number = 6,
): { progress: number; styles: Record<string, string> }[] {
  if (!isObject(track) || !Array.isArray(track.channels) || track.channels.length === 0) return [];
  const limit =
    typeof maxKeyframes === "number" && Number.isFinite(maxKeyframes)
      ? Math.max(0, Math.min(120, Math.floor(maxKeyframes)))
      : 6;
  if (limit === 0) return [];

  const offsets = new Set<number>([0, 1]);
  let hasUsableChannel = false;
  for (const channel of track.channels) {
    if (!isObject(channel) || !Array.isArray(channel.keyframes)) continue;
    for (const kf of channel.keyframes) {
      if (!isObject(kf)) continue;
      const offset = finiteNumber(kf.offset);
      if (offset === null) continue;
      offsets.add(round(clamp01(offset)));
      hasUsableChannel = true;
    }
  }
  if (!hasUsableChannel) return [];
  const sortedOffsets = Array.from(offsets).sort((a, b) => a - b);
  let selectedOffsets: number[];
  if (limit === 1) {
    selectedOffsets = [0];
  } else if (sortedOffsets.length <= limit) {
    selectedOffsets = sortedOffsets;
  } else {
    selectedOffsets = [];
    const last = sortedOffsets.length - 1;
    for (let i = 0; i < limit; i++) {
      selectedOffsets.push(sortedOffsets[Math.round((i * last) / (limit - 1))]!);
    }
  }

  const frames: { progress: number; styles: Record<string, string> }[] = [];
  for (const offset of selectedOffsets) {
    const styles: Record<string, string> = {};
    const transformParts: Record<string, string | number | null> = {};
    let rawTransform: string | null = null;

    for (const channel of track.channels) {
      if (!isObject(channel) || typeof channel.property !== "string") continue;
      const property = channel.property;
      const value = evaluateChannelValue(channel, offset);
      if (value === null) continue;
      if (property === "transform") {
        const formatted = formatStyleValue(value);
        if (formatted) rawTransform = formatted;
        continue;
      }
      if (TRANSFORM_SCALAR_KEYS.has(property)) {
        transformParts[property] = value;
        continue;
      }
      if (!SAFE_CSS_PROP_RE.test(property)) continue;
      const formatted = formatStyleValue(value);
      if (formatted) styles[property] = formatted;
    }

    if (rawTransform !== null) {
      styles.transform = rawTransform;
    } else if (Object.keys(transformParts).length > 0) {
      const num = (key: string): number | null => {
        const value = transformParts[key];
        const n =
          typeof value === "number" && Number.isFinite(value)
            ? value
            : typeof value === "string"
              ? numericValue(value)
              : null;
        return n === null ? null : Math.max(-VALUE_LIMIT, Math.min(VALUE_LIMIT, n));
      };
      const hasX = "transform.x" in transformParts;
      const hasY = "transform.y" in transformParts;
      const x = num("transform.x");
      const y = num("transform.y");
      const scaleX = num("transform.scaleX");
      const scaleY = num("transform.scaleY");
      const rotateValue = num("transform.rotate");
      const skewX = num("transform.skewX");
      const parts: string[] = [];
      if (hasX || hasY) {
        parts.push(`translate(${formatNumber(x ?? 0)}px, ${formatNumber(y ?? 0)}px)`);
      }
      if ("transform.rotate" in transformParts && rotateValue !== null) {
        parts.push(`rotate(${formatNumber(rotateValue)}deg)`);
      }
      if ("transform.skewX" in transformParts && skewX !== null && skewX !== 0) {
        parts.push(`skewX(${formatNumber(skewX)}deg)`);
      }
      if ("transform.scaleX" in transformParts || "transform.scaleY" in transformParts) {
        if (scaleX !== null && scaleY !== null) {
          parts.push(`scale(${formatNumber(scaleX)}, ${formatNumber(scaleY)})`);
        } else if (scaleX !== null) {
          parts.push(`scaleX(${formatNumber(scaleX)})`);
        } else if (scaleY !== null) {
          parts.push(`scaleY(${formatNumber(scaleY)})`);
        }
      }
      if (parts.length > 0) {
        styles.transform = redactMotionStyle(
          parts.join(" "),
          MOTION_EVIDENCE_LIMITS.maxValueChars,
        );
      }
    }

    if (Object.keys(styles).length > 0) {
      frames.push({ progress: round(offset), styles });
    }
  }
  return frames.slice(0, limit);
}
