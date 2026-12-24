// Adaptive scroll evidence sampler: bounded coarse sweep + midpoint
// refinement, dense rAF settle sampling, reverse hysteresis pass, and pure
// helpers for scrub/enter, pin, snap and smooth-scroll lag classification.

import {
  redactMotionStyle,
  redactMotionText,
  type MotionGapCode,
  type MotionMechanism,
  type MotionProvenance,
  type MotionSnap,
} from "./motion-evidence.js";
import {
  OBSERVED_MOTION_CLEANUP_SNIPPET,
  OBSERVED_MOTION_ROOT_SNIPPET,
} from "./observed-motion.js";
import { SCROLL_TO_SNIPPET } from "./page-probe.js";
import type { MotionRecorderSession } from "./motion-recorder.js";

export const SCROLL_EVIDENCE_PROPS = ["transform","opacity","filter","clip-path","translate","rotate","scale","color","background-color","background-position","background-size","width","height","border-radius","letter-spacing","stroke-dashoffset","stroke-dasharray","font-weight","font-variation-settings","mask-position","mask-size","box-shadow","text-shadow"] as const;
export const SCROLL_EVIDENCE_LIMITS = { coarseSteps: 12, tolerancePx: 12, maxProbes: 32, maxPositions: 40, settleMs: 150, denseMs: 180, maxTracks: 60, maxChannelsPerTrack: 16, maxScrollGrowthFactor: 1.5 } as const;
export interface ScrollObservation { y: number; scrollY: number; styles: Record<string, string>; rectTop: number; rectHeight: number; position?: string; scrollHeightGrew?: boolean; }
export interface ScrollTrackEvidenceRaw {
  selector: string; tag: string; kind: "scrub" | "enter"; startPx: number; endPx: number;
  pin: boolean; pinSpacingPx: number | null; snap: MotionSnap | null;
  scrollMode: "document" | "element"; scrollRoot?: string;
  channels: { property: string; samples: { y: number; value: string }[] }[];
  mechanism: MotionMechanism; provenance: MotionProvenance; confidence: number; gaps: MotionGapCode[];
  staggerGroup?: string;
}
export interface ScrollEvidenceRaw {
  scrollMode: "document" | "element"; scrollRoot?: string; maxScrollPx: number; steps: number;
  tracks: ScrollTrackEvidenceRaw[]; truncated: boolean; limitations: string[];
  smoothScroll?: { detected: boolean; lagPx: number | null };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = finiteNumber(value);
  if (n === null) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

function normalizedStyleText(value: unknown): string {
  if (typeof value === "string") return value.trim().toLowerCase();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function singleNumber(text: string): number | null {
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

// Tight equality used to detect that a computed style actually changed.
function styleValuesEqual(a: unknown, b: unknown): boolean {
  const sa = normalizedStyleText(a);
  const sb = normalizedStyleText(b);
  if (sa === sb) return true;
  const na = singleNumber(sa);
  const nb = singleNumber(sb);
  if (na !== null && nb !== null) {
    return Math.abs(na - nb) <= 1e-4 * Math.max(1, Math.abs(na), Math.abs(nb));
  }
  return false;
}

// Slightly wider equality for matching a reverse pass value to its forward
// counterpart ("within tolerance").
function styleValuesClose(a: unknown, b: unknown): boolean {
  const sa = normalizedStyleText(a);
  const sb = normalizedStyleText(b);
  if (styleValuesEqual(sa, sb)) return true;
  const numsA = sa.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi);
  const numsB = sb.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi);
  if (!numsA || !numsB || numsA.length !== numsB.length || numsA.length === 0) return false;
  for (let i = 0; i < numsA.length; i++) {
    const na = Number(numsA[i]);
    const nb = Number(numsB[i]);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
    if (Math.abs(na - nb) > 0.05 * Math.max(1, Math.abs(na), Math.abs(nb))) return false;
  }
  return true;
}

function styleMapsDiffer(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set<string>(Object.keys(a));
  for (const key of Object.keys(b)) keys.add(key);
  for (const key of keys) {
    if (!styleValuesEqual(a[key] ?? "", b[key] ?? "")) return true;
  }
  return false;
}

function styleMapsClose(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set<string>(Object.keys(a));
  for (const key of Object.keys(b)) keys.add(key);
  for (const key of keys) {
    if (!styleValuesClose(a[key] ?? "", b[key] ?? "")) return false;
  }
  return true;
}

function styleMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  return !styleMapsDiffer(a, b);
}

function isPinnedPosition(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const pos = value.trim().toLowerCase();
  return pos === "fixed" || pos === "sticky";
}

export function nextRefinementProbes(
  points: { y: number; changed: boolean }[],
  tolerancePx: number = SCROLL_EVIDENCE_LIMITS.tolerancePx,
  maxProbes: number = SCROLL_EVIDENCE_LIMITS.maxProbes,
): number[] {
  if (!Array.isArray(points)) return [];
  const tolerance = Math.max(0, finiteNumber(tolerancePx) ?? SCROLL_EVIDENCE_LIMITS.tolerancePx);
  const cap = Math.max(0, Math.floor(finiteNumber(maxProbes) ?? SCROLL_EVIDENCE_LIMITS.maxProbes));
  if (cap === 0) return [];
  const merged = new Map<number, boolean>();
  for (const point of points) {
    if (!isObject(point)) continue;
    const y = finiteNumber(point.y);
    if (y === null) continue;
    const changed = point.changed === true;
    const prior = merged.get(y);
    merged.set(y, prior === undefined ? changed : prior || changed);
  }
  const cleaned = Array.from(merged.entries())
    .map(([y, changed]) => ({ y, changed }))
    .sort((a, b) => a.y - b.y);
  const seen = new Set<number>(cleaned.map((point) => point.y));
  const probes: number[] = [];
  for (let i = 1; i < cleaned.length && probes.length < cap; i++) {
    const left = cleaned[i - 1]!;
    const right = cleaned[i]!;
    if (left.changed === right.changed) continue;
    if (right.y - left.y <= tolerance) continue;
    let mid = Math.round((left.y + right.y) / 2);
    if (mid <= left.y || mid >= right.y) {
      mid = Math.floor((left.y + right.y) / 2);
      if (mid <= left.y || mid >= right.y) mid = Math.ceil((left.y + right.y) / 2);
      if (mid <= left.y || mid >= right.y) continue;
    }
    if (seen.has(mid)) continue;
    seen.add(mid);
    probes.push(mid);
  }
  return probes;
}

function numericComponents(value: string): number[] {
  const out: number[] = [];
  const re = /-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi;
  let match: RegExpExecArray | null = null;
  while ((match = re.exec(value)) !== null) {
    const n = Number(match[0]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

// Adaptive interior probes for oscillatory channels (e.g. multi-cycle scroll
// shakes): coarse boundary refinement alone aliases periodic values. Detect
// direction reversals across numeric components, then bisect wide gaps inside
// the dynamic range until they reach the requested gap budget.
export function nextOscillationProbes(
  entries: { y: number; value: string }[],
  opts?: { tolerancePx?: number; maxGapPx?: number; maxProbes?: number },
): number[] {
  if (!Array.isArray(entries) || entries.length < 3) return [];
  const tolerance = Math.max(0, finiteNumber(opts?.tolerancePx) ?? SCROLL_EVIDENCE_LIMITS.tolerancePx);
  const targetGap = Math.max(
    tolerance * 2,
    finiteNumber(opts?.maxGapPx) ?? tolerance * 4,
  );
  const cap = Math.max(
    0,
    Math.floor(
      finiteNumber(opts?.maxProbes) ?? SCROLL_EVIDENCE_LIMITS.maxProbes,
    ),
  );
  if (cap === 0) return [];
  const sorted = entries
    .map((entry) => ({ y: finiteNumber(entry?.y), value: String(entry?.value ?? "") }))
    .filter((entry): entry is { y: number; value: string } => entry.y !== null)
    .sort((a, b) => a.y - b.y);
  if (sorted.length < 3) return [];
  const components = sorted.map((entry) => numericComponents(entry.value));
  const width = components[0]!.length;
  if (width === 0 || components.some((list) => list.length !== width)) return [];

  const eps = (span: number): number => Math.max(1e-9, span * 0.02);
  let reversals = 0;
  let firstChange = sorted.length;
  let lastChange = -1;
  for (let c = 0; c < width; c++) {
    const values = components.map((list) => list[c]!);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min;
    if (span <= 1e-9) continue;
    const threshold = eps(span);
    let lastSign = 0;
    let localReversals = 0;
    for (let i = 1; i < values.length; i++) {
      const diff = values[i]! - values[i - 1]!;
      if (Math.abs(diff) > threshold) {
        if (i < firstChange) firstChange = i;
        if (i > lastChange) lastChange = i;
      }
      if (Math.abs(diff) <= threshold) continue;
      const sign = diff > 0 ? 1 : -1;
      if (lastSign !== 0 && sign !== lastSign) localReversals++;
      lastSign = sign;
    }
    if (localReversals > reversals) reversals = localReversals;
  }
  if (reversals < 2 || lastChange < firstChange) return [];
  const startIdx = Math.max(0, firstChange - 1);
  const endIdx = Math.min(sorted.length - 1, lastChange);
  const existing = new Set(sorted.map((entry) => entry.y));
  const probes: number[] = [];
  for (let i = startIdx; i < endIdx && probes.length < cap; i++) {
    const left = sorted[i]!;
    const right = sorted[i + 1]!;
    const gap = right.y - left.y;
    if (gap <= targetGap) continue;
    let mid = Math.round((left.y + right.y) / 2);
    if (mid <= left.y || mid >= right.y) {
      mid = Math.floor((left.y + right.y) / 2);
      if (mid <= left.y || mid >= right.y) mid = Math.ceil((left.y + right.y) / 2);
      if (mid <= left.y || mid >= right.y) continue;
    }
    if (existing.has(mid)) continue;
    existing.add(mid);
    probes.push(mid);
  }
  return probes;
}

export function reconcileScrollBounds(
  initialMaxPx: number,
  observedMaxPx: number,
  scrollerLost: boolean = false,
): { maxScrollPx: number; grew: boolean; truncated: boolean; gaps: MotionGapCode[] } {
  const initial = Math.max(0, finiteNumber(initialMaxPx) ?? 0);
  const observed = Math.max(0, finiteNumber(observedMaxPx) ?? 0);
  if (scrollerLost === true) {
    return {
      maxScrollPx: Math.round(initial),
      grew: false,
      truncated: true,
      gaps: ["snapshot-dynamic"],
    };
  }
  if (observed > initial * SCROLL_EVIDENCE_LIMITS.maxScrollGrowthFactor) {
    return {
      maxScrollPx: Math.round(initial * SCROLL_EVIDENCE_LIMITS.maxScrollGrowthFactor),
      grew: true,
      truncated: true,
      gaps: ["snapshot-dynamic"],
    };
  }
  return {
    maxScrollPx: Math.round(observed),
    grew: false,
    truncated: false,
    gaps: [],
  };
}

export function detectSmoothScrollLag(
  samples: { commandedY: number; actualY: number }[],
): { detected: boolean; lagPx: number | null } {
  if (!Array.isArray(samples)) return { detected: false, lagPx: null };
  let maxLag = 0;
  let valid = 0;
  let lagSamples = 0;
  for (const sample of samples) {
    if (!isObject(sample)) continue;
    const commanded = finiteNumber(sample.commandedY);
    const actual = finiteNumber(sample.actualY);
    if (commanded === null || actual === null) continue;
    valid++;
    const lag = Math.abs(actual - commanded);
    if (lag > maxLag) maxLag = lag;
    if (lag > 24) lagSamples++;
  }
  if (valid === 0) return { detected: false, lagPx: null };
  return {
    detected: maxLag > 24 && lagSamples >= 2,
    lagPx: round2(maxLag),
  };
}

function observationPosition(obs: ScrollObservation): number {
  const actual = finiteNumber(obs.scrollY);
  if (actual !== null) return actual;
  return finiteNumber(obs.y) ?? 0;
}

function observationKey(obs: ScrollObservation): number {
  return finiteNumber(obs.y) ?? observationPosition(obs);
}

function cleanObservation(value: unknown): ScrollObservation | null {
  if (!isObject(value)) return null;
  const y = finiteNumber(value.y) ?? finiteNumber(value.scrollY);
  if (y === null) return null;
  const scrollY = finiteNumber(value.scrollY) ?? y;
  const stylesIn = isObject(value.styles) ? value.styles : {};
  const styles: Record<string, string> = {};
  for (const key of Object.keys(stylesIn)) {
    const raw = stylesIn[key];
    if (typeof raw === "string" || (typeof raw === "number" && Number.isFinite(raw))) {
      styles[key] = String(raw);
    }
  }
  const obs: ScrollObservation = {
    y: Math.max(0, y),
    scrollY: Math.max(0, scrollY),
    styles,
    rectTop: finiteNumber(value.rectTop) ?? 0,
    rectHeight: finiteNumber(value.rectHeight) ?? 0,
  };
  if (typeof value.position === "string") obs.position = value.position;
  if (typeof value.scrollHeightGrew === "boolean") obs.scrollHeightGrew = value.scrollHeightGrew;
  return obs;
}

export function classifyScrollTrack(input: {
  forward: ScrollObservation[];
  reverse: ScrollObservation[];
  scrollHeightGrew?: boolean;
}): { kind: "scrub" | "enter"; startPx: number; endPx: number; pin: boolean } {
  const rawForward = Array.isArray(input?.forward) ? input.forward : [];
  const rawReverse = Array.isArray(input?.reverse) ? input.reverse : [];
  const forward = rawForward
    .map(cleanObservation)
    .filter((obs): obs is ScrollObservation => obs !== null)
    .sort((a, b) => observationKey(a) - observationKey(b));
  const reverse = rawReverse
    .map(cleanObservation)
    .filter((obs): obs is ScrollObservation => obs !== null);
  if (forward.length === 0) {
    return { kind: "enter", startPx: 0, endPx: 0, pin: false };
  }

  const changedIndices: number[] = [];
  for (let i = 1; i < forward.length; i++) {
    if (styleMapsDiffer(forward[i - 1]!.styles, forward[i]!.styles)) changedIndices.push(i);
  }

  let pin = false;
  if (changedIndices.length >= 2) {
    const changed = changedIndices.map((index) => forward[index]!);
    const tops: number[] = [];
    let topsValid = true;
    for (const obs of changed) {
      const top = finiteNumber(obs.rectTop);
      if (top === null) {
        topsValid = false;
        break;
      }
      tops.push(top);
    }
    if (topsValid) {
      const topDrift = Math.max(...tops) - Math.min(...tops);
      const scrollYs = changed.map((obs) => observationPosition(obs));
      const scrollSpan = Math.max(...scrollYs) - Math.min(...scrollYs);
      const positionEvidence =
        input?.scrollHeightGrew === true ||
        changed.some(
          (obs) =>
            obs.scrollHeightGrew === true ||
            isPinnedPosition(obs.position) ||
            isPinnedPosition(obs.styles.position),
        );
      if (topDrift <= 2 && scrollSpan >= 24 && positionEvidence) pin = true;
    }
  }

  let scrub = false;
  if (changedIndices.length >= 2) {
    const distinctForwardPositions = new Set(
      changedIndices.map((index) => round2(observationPosition(forward[index]!))),
    );
    if (distinctForwardPositions.size >= 2 && reverse.length > 0) {
      const finalStyles = forward[forward.length - 1]!.styles;
      // A scrub must show position-correlated progress on the reverse pass,
      // not just one intermediate sample (which reverse-on-leave enter tweens
      // can produce while their time-based animation plays backwards).
      const matches = new Map<
        number,
        { key: number; forwardIndex: number; styles: Record<string, string> }
      >();
      for (const rev of reverse) {
        const key = observationKey(rev);
        let matchedIndex = -1;
        let bestDistance = Infinity;
        for (let fi = 0; fi < forward.length; fi++) {
          const distance = Math.abs(observationKey(forward[fi]!) - key);
          if (distance <= 1 && distance < bestDistance) {
            bestDistance = distance;
            matchedIndex = fi;
          }
        }
        if (matchedIndex === -1) continue;
        const matched = forward[matchedIndex]!;
        if (!styleMapsClose(rev.styles, matched.styles)) continue;
        if (styleMapsClose(rev.styles, finalStyles)) continue;
        matches.set(round2(key), {
          key,
          forwardIndex: matchedIndex,
          styles: matched.styles,
        });
      }
      const ordered = Array.from(matches.values()).sort((a, b) => a.key - b.key);
      if (ordered.length >= 2) {
        let monotonic = true;
        let distinctStates = false;
        let lastIndex = -1;
        let firstStyles: Record<string, string> | null = null;
        for (const entry of ordered) {
          if (entry.forwardIndex < lastIndex) monotonic = false;
          lastIndex = entry.forwardIndex;
          if (firstStyles === null) firstStyles = entry.styles;
          else if (!styleMapsClose(firstStyles, entry.styles)) distinctStates = true;
        }
        scrub = monotonic && distinctStates;
      }
    }
  }

  if (scrub) {
    const firstChangeIndex = changedIndices[0]!;
    const lastChangeIndex = changedIndices[changedIndices.length - 1]!;
    const anchor = forward[Math.max(0, firstChangeIndex - 1)]!;
    return {
      kind: "scrub",
      startPx: round2(observationPosition(anchor)),
      endPx: round2(observationPosition(forward[lastChangeIndex]!)),
      pin,
    };
  }

  const firstChange = changedIndices.length > 0 ? forward[changedIndices[0]!]! : forward[0]!;
  const at = round2(observationPosition(firstChange));
  return { kind: "enter", startPx: at, endPx: at, pin };
}

export function detectSnap(
  settledYs: number[],
  maxScrollPx: number,
  tolerancePx: number = SCROLL_EVIDENCE_LIMITS.tolerancePx,
): MotionSnap | null {
  if (!Array.isArray(settledYs)) return null;
  const tolerance = Math.max(0, finiteNumber(tolerancePx) ?? SCROLL_EVIDENCE_LIMITS.tolerancePx);
  const rawMax = finiteNumber(maxScrollPx);
  const maxScroll = rawMax === null ? null : Math.max(0, rawMax);
  const values: number[] = [];
  for (const raw of settledYs) {
    const y = finiteNumber(raw);
    if (y === null || y < -1e-6) continue;
    if (maxScroll !== null && y > maxScroll + tolerance) continue;
    values.push(maxScroll === null ? Math.max(0, y) : Math.max(0, Math.min(maxScroll, y)));
  }
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const y of values) {
    const current = clusters[clusters.length - 1];
    if (current && y - current[current.length - 1]! <= tolerance) current.push(y);
    else clusters.push([y]);
  }
  if (clusters.length < 3) return null;
  const points = clusters.map((cluster) => {
    let sum = 0;
    for (const y of cluster) sum += y;
    return Math.round(sum / cluster.length);
  });
  for (let i = 1; i < points.length; i++) {
    if (points[i]! - points[i - 1]! <= tolerance) return null;
  }
  const hasRepeat = clusters.some((cluster) => cluster.length >= 2);
  if (!(hasRepeat || clusters.length >= 4)) return null;
  return { points, direction: null, delayMs: null };
}

// ---------------------------------------------------------------------------
// In-page snippets (plain functions, globalThis-only, try/caught, bounded).

const SCROLL_INIT_SNIPPET = function motionScrollInit(arg: {
  key: string;
  props: string[];
  maxCandidates: number;
  mode?: string;
}): {
  candidates: { selector: string; tag: string }[];
  truncated: boolean;
  scanCapped?: boolean;
  selectorCapped?: boolean;
  candidateCapped?: boolean;
  error?: string;
} {
  const g = globalThis as any;
  try {
    const source = String(motionScrollInit);
    if (
      source.indexOf(String.fromCharCode(95, 95) + "name(") !== -1 &&
      typeof g.__name !== "function" &&
      typeof g.Object === "function"
    ) {
      Object.defineProperty(g, "__name", {
        value: g.Object,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {}
  const out: {
    candidates: { selector: string; tag: string }[];
    truncated: boolean;
    scanCapped?: boolean;
    selectorCapped?: boolean;
    candidateCapped?: boolean;
    error?: string;
  } = { candidates: [], truncated: false };
  const doc = g.document;
  if (!doc) {
    out.error = "document-unavailable";
    return out;
  }
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  const propsRaw: string[] = Array.isArray(arg && arg.props) ? arg.props.slice(0, 32) : [];
  const props: string[] = [];
  for (let i = 0; i < propsRaw.length; i++) {
    if (typeof propsRaw[i] === "string") props.push(propsRaw[i]!);
  }
  const limit = Math.max(1, Math.min(800, Math.floor(Number(arg && arg.maxCandidates) || 800)));
  const skipTags: Record<string, boolean> = {
    SCRIPT: true, STYLE: true, NOSCRIPT: true, TEMPLATE: true, META: true,
    LINK: true, TITLE: true, BASE: true, HEAD: true, SOURCE: true,
    TRACK: true, PARAM: true, BR: true, WBR: true,
  };

  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime.replace(/[\s\u0000-\u001f\u007f]/g, "").replace(/[@:].*$/, "").slice(0, 120);
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1]!.toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const prefix = scheme[1] + ":";
      let rest = raw.slice(prefix.length);
      if (rest.slice(0, 2) === "//") rest = rest.replace(/^\/\/[^\s/]*@/, "//");
      else rest = rest.replace(/^[^/@\s]+@/, "");
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBareUrl(raw);
  }
  function scrubCssValue(value: any): string {
    let valueOut = String(value == null ? "" : value).replace(
      /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
      function (
        match: string,
        doubleQuoted: string | undefined,
        singleQuoted: string | undefined,
        bare: string | undefined,
        closer: string | undefined,
      ): string {
        const inner =
          doubleQuoted !== undefined ? doubleQuoted : singleQuoted !== undefined ? singleQuoted : bare;
        const trimmed = String(inner == null ? "" : inner).trim();
        if (!trimmed || trimmed.charAt(0) === "#") return match;
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return "url(" + quote + scrubUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    valueOut = valueOut.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem):|data:|\/\/)[^\s"'`<>)]*/gi,
      function (match: string): string {
        return scrubUrlValue(match);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        valueOut,
      )
    ) {
      valueOut = valueOut
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return valueOut;
  }

  const MAX_SIBLING_STEPS = 4096;
  const MAX_SELECTOR_CHARS = 200;
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    let hasSiblingApi = false;
    try {
      hasSiblingApi =
        node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      let prev: any = null;
      try {
        prev = node.previousElementSibling;
      } catch {
        prev = null;
      }
      let steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        try {
          prev = prev.previousElementSibling;
        } catch {
          prev = null;
        }
        steps++;
      }
      if (!hasSibling) {
        let next: any = null;
        try {
          next = node.nextElementSibling;
        } catch {
          next = null;
        }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          try {
            next = next.nextElementSibling;
          } catch {
            next = null;
          }
          steps++;
        }
      }
    } else {
      let found = false;
      let sameBefore = 0;
      let steps = 0;
      try {
        const parent = node.parentElement;
        if (parent) {
          const kids = parent.children;
          const total = kids ? Number(kids.length) || 0 : 0;
          for (let i = 0; i < total; i++) {
            if (steps >= MAX_SIBLING_STEPS) return null;
            const kid = kids[i];
            if (kid === node) {
              found = true;
              index = sameBefore + 1;
              if (hasSibling) break;
            } else if (kid && String(kid.tagName || "") === tagName) {
              if (!found) {
                sameBefore++;
                index = sameBefore + 1;
                hasSibling = true;
              } else {
                hasSibling = true;
                break;
              }
            }
            steps++;
          }
          if (!found) return null;
        }
      } catch {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  function selPath(el: any, maxChars: number): string {
    const parts: string[] = [];
    let node = el;
    for (let depth = 0; node && depth < 64; depth++) {
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      const tag = String(node.tagName || "*").toLowerCase();
      parts.unshift(tag + suffix);
      let parent: any = null;
      try {
        parent = node.parentElement;
      } catch {
        parent = null;
      }
      node = parent;
    }
    if (node) return "";
    const path = parts.join(">");
    return path.length > maxChars ? "" : path;
  }
  function snapshotStyles(el: any): Record<string, string> | null {
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {
      return null;
    }
    if (!cs) return null;
    const styles: Record<string, string> = {};
    for (let i = 0; i < props.length; i++) {
      const prop = props[i]!;
      try {
        const raw = cs.getPropertyValue(prop);
        styles[prop] = scrubCssValue(String(raw === undefined || raw === null ? "" : raw)).slice(0, 160);
      } catch {
        styles[prop] = "";
      }
    }
    return styles;
  }
  function rectOf(el: any): { top: number; height: number } | null {
    try {
      const r = el.getBoundingClientRect();
      if (!r) return null;
      const top = Number(r.top);
      const height = Number(r.height);
      if (!Number.isFinite(top) || !Number.isFinite(height)) return null;
      return { top: top, height: height };
    } catch {
      return null;
    }
  }

  let all: any = null;
  let queryFailed = false;
  try {
    const rootEl = doc.body || doc.documentElement;
    all = rootEl && rootEl.querySelectorAll ? rootEl.querySelectorAll("*") : null;
    if (!all) queryFailed = true;
  } catch {
    all = null;
    queryFailed = true;
  }
  const MAX_EXAMINED_NODES = 4000;
  let total = 0;
  try {
    total = Math.max(0, Math.floor(Number(all && all.length) || 0));
  } catch {
    total = 0;
  }
  const scanCount = Math.min(total, MAX_EXAMINED_NODES);
  const stateCands: any[] = [];
  const seenEls: any[] = [];
  let snapshotErrors = 0;
  for (let i = 0; i < scanCount; i++) {
    if (stateCands.length >= limit) {
      out.truncated = true;
      out.candidateCapped = true;
      break;
    }
    let el: any = null;
    try {
      el = all[i];
    } catch {
      continue;
    }
    if (!el || el.nodeType !== 1) continue;
    if (el === doc.body || el === doc.documentElement) continue;
    const up = String(el.tagName || "").toUpperCase();
    if (skipTags[up]) continue;
    let dup = false;
    for (let s = 0; s < seenEls.length; s++) {
      if (seenEls[s] === el) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    let rects = 1;
    try {
      if (typeof el.getClientRects === "function") rects = el.getClientRects().length;
    } catch {}
    if (!rects) continue;
    const selector = selPath(el, MAX_SELECTOR_CHARS);
    if (!selector) {
      out.truncated = true;
      out.selectorCapped = true;
      continue;
    }
    const styles = snapshotStyles(el);
    if (!styles) {
      snapshotErrors++;
      continue;
    }
    const rect = rectOf(el) || { top: 0, height: 0 };
    seenEls.push(el);
    const tag = String(el.tagName || "*").toLowerCase().slice(0, 40) || "element";
    stateCands.push({
      el: el,
      selector: selector,
      tag: tag,
      initial: styles,
      last: Object.assign({}, styles),
      initialRect: rect,
      lastRect: rect,
      active: false,
      justActivated: false,
    });
    out.candidates.push({ selector: selector, tag: tag });
  }
  if (total > scanCount) {
    out.truncated = true;
    out.scanCapped = true;
  }
  if (queryFailed) out.error = "dom-query-failed";
  else if (snapshotErrors > 0) out.error = "snapshot-unavailable";
  const state = {
    props: props,
    mode: arg && arg.mode === "element" ? "element" : "document",
    candidates: stateCands,
    activeIndices: [] as number[],
    activeCapHit: false,
    maxTracks: 60,
  };
  let stored = false;
  if (key) {
    try {
      Object.defineProperty(g, key, {
        value: state,
        writable: false,
        configurable: true,
        enumerable: false,
      });
      stored = true;
    } catch {}
    if (!stored) {
      try {
        g[key] = state;
        stored = true;
      } catch {}
    }
  }
  if (!stored) out.error = out.error || "state-store-failed";
  return out;
};

const SCROLL_SAMPLE_SNIPPET = async function motionScrollSample(arg: {
  key: string;
  denseMs: number;
  activeOnly?: boolean;
  maxDenseCandidates?: number;
  maxDenseFrames?: number;
}): Promise<{
  scrollY: number;
  maxScroll: number;
  scrollHeight: number;
  clientHeight: number;
  rows: {
    index: number;
    styles: Record<string, string>;
    baseline?: Record<string, string>;
    position?: string;
  }[];
  dense?: { index: number; styles: Record<string, string> }[];
  rects: number[];
  scrollerLost?: boolean;
  error?: string;
  activeCapHit?: boolean;
  denseCapHit?: boolean;
  denseTicks?: number;
}> {
  const g = globalThis as any;
  try {
    const source = String(motionScrollSample);
    if (
      source.indexOf(String.fromCharCode(95, 95) + "name(") !== -1 &&
      typeof g.__name !== "function" &&
      typeof g.Object === "function"
    ) {
      Object.defineProperty(g, "__name", {
        value: g.Object,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {}
  const empty = {
    scrollY: 0,
    maxScroll: 0,
    scrollHeight: 0,
    clientHeight: 0,
    rows: [] as {
      index: number;
      styles: Record<string, string>;
      baseline?: Record<string, string>;
      position?: string;
    }[],
    dense: [] as { index: number; styles: Record<string, string> }[],
    rects: [] as number[],
    denseTicks: 0,
  };
  const doc = g.document;
  if (!doc) return Object.assign({}, empty, { error: "document-unavailable" });
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  let state: any = null;
  try {
    state = g[key];
  } catch {}
  if (!state || !Array.isArray(state.candidates)) {
    return Object.assign({}, empty, { error: "sampler-state-missing" });
  }
  const props: string[] = Array.isArray(state.props) ? state.props : [];
  const round2 = function (value: number): number {
    return Math.round(value * 100) / 100;
  };

  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime.replace(/[\s\u0000-\u001f\u007f]/g, "").replace(/[@:].*$/, "").slice(0, 120);
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1]!.toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const prefix = scheme[1] + ":";
      let rest = raw.slice(prefix.length);
      if (rest.slice(0, 2) === "//") rest = rest.replace(/^\/\/[^\s/]*@/, "//");
      else rest = rest.replace(/^[^/@\s]+@/, "");
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBareUrl(raw);
  }
  function scrubCssValue(value: any): string {
    let valueOut = String(value == null ? "" : value).replace(
      /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
      function (
        match: string,
        doubleQuoted: string | undefined,
        singleQuoted: string | undefined,
        bare: string | undefined,
        closer: string | undefined,
      ): string {
        const inner =
          doubleQuoted !== undefined ? doubleQuoted : singleQuoted !== undefined ? singleQuoted : bare;
        const trimmed = String(inner == null ? "" : inner).trim();
        if (!trimmed || trimmed.charAt(0) === "#") return match;
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return "url(" + quote + scrubUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    valueOut = valueOut.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem):|data:|\/\/)[^\s"'`<>)]*/gi,
      function (match: string): string {
        return scrubUrlValue(match);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        valueOut,
      )
    ) {
      valueOut = valueOut
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return valueOut;
  }
  function snapshotStyles(el: any): Record<string, string> | null {
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {
      return null;
    }
    if (!cs) return null;
    const styles: Record<string, string> = {};
    for (let i = 0; i < props.length; i++) {
      const prop = props[i]!;
      try {
        const raw = cs.getPropertyValue(prop);
        styles[prop] = scrubCssValue(String(raw === undefined || raw === null ? "" : raw)).slice(0, 160);
      } catch {
        styles[prop] = "";
      }
    }
    return styles;
  }
  function stylesDiffer(a: Record<string, string> | null | undefined, b: Record<string, string> | null | undefined): boolean {
    const left = a || {};
    const right = b || {};
    for (let i = 0; i < props.length; i++) {
      const prop = props[i]!;
      if (String(left[prop] ?? "") !== String(right[prop] ?? "")) return true;
    }
    return false;
  }
  function rectOf(el: any): { top: number; height: number } | null {
    try {
      const r = el.getBoundingClientRect();
      if (!r) return null;
      const top = Number(r.top);
      const height = Number(r.height);
      if (!Number.isFinite(top) || !Number.isFinite(height)) return null;
      return { top: top, height: height };
    } catch {
      return null;
    }
  }
  function readMetrics(): {
    scrollY: number;
    maxScroll: number;
    scrollHeight: number;
    clientHeight: number;
    lost: boolean;
  } {
    if (state.mode === "element") {
      let sc: any = null;
      try {
        sc = doc.querySelector("[data-__probe_scrollroot]");
      } catch {
        sc = null;
      }
      if (!sc || sc.isConnected === false) {
        return { scrollY: 0, maxScroll: 0, scrollHeight: 0, clientHeight: 0, lost: true };
      }
      let top = 0;
      let sh = 0;
      let ch = 0;
      try {
        top = Number(sc.scrollTop) || 0;
      } catch {}
      try {
        sh = Number(sc.scrollHeight) || 0;
        ch = Number(sc.clientHeight) || 0;
      } catch {}
      return {
        scrollY: Math.max(0, round2(Number.isFinite(top) ? top : 0)),
        maxScroll: Math.max(0, Math.round(sh - ch)),
        scrollHeight: Math.round(sh),
        clientHeight: Math.round(ch),
        lost: false,
      };
    }
    let sy = 0;
    try {
      sy = Number(g.scrollY);
      if (!Number.isFinite(sy)) sy = Number(g.pageYOffset) || 0;
    } catch {
      sy = 0;
    }
    let vh = 0;
    try {
      vh = Number(g.innerHeight) || 0;
    } catch {}
    const de = doc.documentElement;
    const body = doc.body;
    if (!vh) {
      try {
        vh = Number(de && de.clientHeight) || 0;
      } catch {}
    }
    let deSh = 0;
    let bodySh = 0;
    try {
      deSh = Number(de && de.scrollHeight) || 0;
    } catch {}
    try {
      bodySh = Number(body && body.scrollHeight) || 0;
    } catch {}
    const docHeight = Math.max(deSh, bodySh, vh);
    return {
      scrollY: Math.max(0, round2(Number.isFinite(sy) ? sy : 0)),
      maxScroll: Math.max(0, Math.round(docHeight - vh)),
      scrollHeight: Math.round(docHeight),
      clientHeight: Math.round(vh),
      lost: false,
    };
  }

  const initialMetrics = readMetrics();
  if (initialMetrics.lost) {
    return Object.assign({}, empty, { scrollerLost: true });
  }

  const denseMs = Math.max(0, Math.min(1000, Math.round(Number(arg && arg.denseMs) || 0)));
  const maxDenseCandidates = Math.max(
    1,
    Math.min(800, Math.floor(Number(arg && arg.maxDenseCandidates) || 120)),
  );
  const maxDenseFrames = Math.max(1, Math.min(60, Math.floor(Number(arg && arg.maxDenseFrames) || 60)));
  const cands = state.candidates;
  const candCount = Math.min(cands.length, 800);
  const denseIndices: number[] = [];
  const denseSeen: Record<number, boolean> = {};
  try {
    for (let i = 0; i < candCount && denseIndices.length < maxDenseCandidates; i++) {
      denseIndices.push(i);
      denseSeen[i] = true;
    }
    for (let a = 0; a < state.activeIndices.length; a++) {
      const idx = state.activeIndices[a];
      if (typeof idx === "number" && idx >= 0 && idx < candCount && !denseSeen[idx]) {
        denseSeen[idx] = true;
        denseIndices.push(idx);
      }
    }
  } catch {}
  for (let d = 0; d < denseIndices.length; d++) {
    const cand = cands[denseIndices[d]!];
    if (cand) cand.denseTransient = null;
  }
  let denseTicks = 0;

  function denseTick(): void {
    try {
      for (let d = 0; d < denseIndices.length; d++) {
        const idx = denseIndices[d]!;
        const cand = cands[idx];
        if (!cand || !cand.el || cand.el.isConnected === false) continue;
        let styles: Record<string, string> | null = null;
        try {
          styles = snapshotStyles(cand.el);
        } catch {
          styles = null;
        }
        if (!styles) continue;
        if (!stylesDiffer(styles, cand.last)) continue;
        cand.denseTransient = styles;
        if (!cand.active) {
          const maxTracks = Math.max(1, Math.min(60, Math.floor(Number(state.maxTracks) || 60)));
          if (state.activeIndices.length < maxTracks) {
            cand.active = true;
            cand.justActivated = true;
            state.activeIndices.push(idx);
          } else {
            state.activeCapHit = true;
          }
        }
      }
    } catch {}
  }

  if (denseMs > 0) {
    await new Promise<void>(function (resolve) {
      let done = false;
      let ticks = 0;
      let watchdog: any = 0;
      let pendingCancel: (() => void) | null = null;
      let start = 0;
      try {
        start = Date.now();
      } catch {
        start = 0;
      }
      function finish(): void {
        if (done) return;
        done = true;
        try {
          if (pendingCancel) pendingCancel();
        } catch {}
        pendingCancel = null;
        try {
          if (watchdog && typeof g.clearTimeout === "function") g.clearTimeout(watchdog);
        } catch {}
        resolve();
      }
      function schedule(): void {
        let fired = false;
        let localRaf: any = 0;
        let localTimer: any = 0;
        function cancelPending(): void {
          try {
            if (localTimer && typeof g.clearTimeout === "function") g.clearTimeout(localTimer);
          } catch {}
          try {
            if (localRaf && typeof g.cancelAnimationFrame === "function") g.cancelAnimationFrame(localRaf);
          } catch {}
          localTimer = 0;
          localRaf = 0;
        }
        pendingCancel = cancelPending;
        function nextTick(): void {
          if (done || fired) return;
          fired = true;
          cancelPending();
          pendingCancel = null;
          step();
        }
        let hasRaf = false;
        try {
          if (typeof g.requestAnimationFrame === "function") {
            localRaf = g.requestAnimationFrame(function () {
              localRaf = 0;
              nextTick();
            });
            hasRaf = true;
          }
        } catch {
          localRaf = 0;
          hasRaf = false;
        }
        try {
          if (typeof g.setTimeout === "function") {
            localTimer = g.setTimeout(function () {
              localTimer = 0;
              nextTick();
            }, hasRaf ? 34 : 16);
          } else if (!hasRaf) {
            finish();
            return;
          }
        } catch {
          if (!hasRaf) {
            finish();
            return;
          }
        }
        if (!hasRaf && !localTimer) finish();
      }
      function step(): void {
        if (done) return;
        ticks++;
        denseTicks = ticks;
        try {
          denseTick();
        } catch {}
        let elapsed = denseMs;
        try {
          if (start > 0) elapsed = Date.now() - start;
        } catch {
          elapsed = denseMs;
        }
        if (ticks >= 90 || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= denseMs) {
          finish();
          return;
        }
        schedule();
      }
      try {
        if (typeof g.setTimeout === "function") {
          watchdog = g.setTimeout(finish, denseMs + 250);
        }
      } catch {}
      schedule();
    });
  }

  const metrics = readMetrics();
  if (metrics.lost) {
    return Object.assign({}, empty, { scrollerLost: true, denseTicks: denseTicks });
  }
  const rects: number[] = [];
  const activeOnly = arg && arg.activeOnly === true;
  const activeSet = new Set<number>();
  try {
    for (const idx of state.activeIndices) activeSet.add(idx);
  } catch {}
  for (let i = 0; i < candCount; i++) {
    const cand = cands[i];
    let rect: { top: number; height: number } | null = null;
    if (cand && cand.el && cand.el.isConnected !== false) {
      rect = rectOf(cand.el);
      if (rect) cand.lastRect = rect;
    }
    const useRect = rect || (cand && cand.lastRect) || { top: 0, height: 0 };
    rects.push(round2(Number(useRect.top) || 0), round2(Number(useRect.height) || 0));
    if (!cand || !cand.el || cand.el.isConnected === false) continue;
    if (activeOnly && !activeSet.has(i)) continue;
    const styles = snapshotStyles(cand.el);
    if (!styles) continue;
    const changed = stylesDiffer(styles, cand.last);
    cand.last = styles;
    if (changed && !cand.active) {
      const maxTracks = Math.max(1, Math.min(60, Math.floor(Number(state.maxTracks) || 60)));
      if (state.activeIndices.length < maxTracks) {
        cand.active = true;
        cand.justActivated = true;
        state.activeIndices.push(i);
      } else {
        state.activeCapHit = true;
      }
    }
  }
  const rows: {
    index: number;
    styles: Record<string, string>;
    baseline?: Record<string, string>;
    position?: string;
  }[] = [];
  for (let a = 0; a < state.activeIndices.length; a++) {
    const idx = state.activeIndices[a];
    const cand = cands[idx];
    if (!cand) continue;
    const styles = cand.last || cand.initial || {};
    let position = "";
    try {
      const cs = g.getComputedStyle(cand.el);
      if (cs) position = String(cs.getPropertyValue("position") || "").trim().toLowerCase().slice(0, 20);
    } catch {}
    const row: {
      index: number;
      styles: Record<string, string>;
      baseline?: Record<string, string>;
      position?: string;
    } = {
      index: idx,
      styles: styles,
      position: position,
    };
    if (cand.justActivated) {
      row.baseline = cand.initial || {};
      cand.justActivated = false;
    }
    rows.push(row);
  }
  const denseOut: { index: number; styles: Record<string, string> }[] = [];
  let denseCapHit = false;
  for (let d = 0; d < denseIndices.length; d++) {
    const idx = denseIndices[d]!;
    const cand = cands[idx];
    if (!cand || !cand.denseTransient) continue;
    const transient = cand.denseTransient;
    cand.denseTransient = null;
    if (!stylesDiffer(transient, cand.last)) continue;
    if (denseOut.length < maxDenseFrames) denseOut.push({ index: idx, styles: transient });
    else denseCapHit = true;
  }
  return {
    scrollY: metrics.scrollY,
    maxScroll: metrics.maxScroll,
    scrollHeight: metrics.scrollHeight,
    clientHeight: metrics.clientHeight,
    rows: rows,
    dense: denseOut,
    rects: rects,
    activeCapHit: state.activeCapHit === true,
    denseCapHit: denseCapHit,
    denseTicks: denseTicks,
  };
};

// ---------------------------------------------------------------------------
// Node-side helpers.

let scrollSessionCounter = 0;
function makeScrollSessionKey(): string {
  scrollSessionCounter = (scrollSessionCounter + 1) % 1_000_000;
  return (
    "__aww_scroll_" +
    scrollSessionCounter.toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 10)
  );
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactMotionText(message, 200) || "unknown error";
}

function sanitizeLimitation(message: string): string {
  return redactMotionText(String(message ?? ""), 300).trim();
}

function structuralSelector(value: unknown, maxChars: number): { value: string; dropped: boolean } {
  if (typeof value !== "string") return { value: "", dropped: false };
  const trimmed = value.trim();
  if (!trimmed) return { value: "", dropped: false };
  if (trimmed.length > maxChars) return { value: "", dropped: true };
  if (!/^[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?(?:>[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?)*$/.test(trimmed)) {
    return { value: "", dropped: true };
  }
  return { value: trimmed, dropped: false };
}

function sanitizeTag(value: unknown): string {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z][a-z0-9-]{0,39}$/.test(text) ? text : "element";
}

function sanitizeStylesInput(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const source = isObject(value) ? value : {};
  for (const prop of SCROLL_EVIDENCE_PROPS) {
    if (!Object.prototype.hasOwnProperty.call(source, prop)) continue;
    const raw = source[prop];
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    out[prop] = redactMotionStyle(raw, 160);
  }
  for (const prop of SCROLL_EVIDENCE_PROPS) {
    if (!(prop in out)) out[prop] = "";
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(label + " timed out"));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const SCROLL_PAGE_OP_TIMEOUT_MS = 2500;
const SCROLL_PAGE_CLEANUP_TIMEOUT_MS = 1000;

function sleep(page: any, ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  if (page && typeof page.waitForTimeout === "function") {
    return withTimeout(Promise.resolve(page.waitForTimeout(ms)), ms + 1000, "scroll settle").then(
      () => {},
      () => {},
    );
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RawCandidateMeta {
  selector: string;
  tag: string;
}

interface StoredSample {
  y: number;
  scrollY: number;
  scrollHeight: number;
  rows: Map<number, Record<string, string>>;
  dense: Map<number, Record<string, string>>;
  positions: Map<number, string>;
  rects: number[];
}

interface StoredEntry {
  sample: StoredSample;
  styles: Record<string, string>;
  position: string;
}

const SCROLL_SHIM_SNIPPET = function motionScrollEnsureNameShim(): void {
  const g = globalThis as any;
  try {
    if (typeof g.__name !== "function" && typeof g.Object === "function") {
      Object.defineProperty(g, "__name", {
        value: g.Object,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {}
};

export async function captureScrollEvidence(
  page: any,
  opts?: {
    recorder?: MotionRecorderSession | null;
    settleMs?: number;
    denseMs?: number;
    maxPositions?: number;
    /** Optional absolute epoch-ms deadline; the sweep stops early and keeps partial evidence. */
    deadlineAt?: number;
  },
): Promise<ScrollEvidenceRaw> {
  let settleMs = clampInt(opts?.settleMs, 60, 300, SCROLL_EVIDENCE_LIMITS.settleMs);
  let denseMs = clampInt(opts?.denseMs, 0, 180, SCROLL_EVIDENCE_LIMITS.denseMs);
  let maxPositions = clampInt(opts?.maxPositions, 2, SCROLL_EVIDENCE_LIMITS.maxPositions, SCROLL_EVIDENCE_LIMITS.maxPositions);
  const tolerancePx = SCROLL_EVIDENCE_LIMITS.tolerancePx;
  const maxProbes = SCROLL_EVIDENCE_LIMITS.maxProbes;
  const maxTracks = SCROLL_EVIDENCE_LIMITS.maxTracks;
  const maxChannels = SCROLL_EVIDENCE_LIMITS.maxChannelsPerTrack;
  const deadlineAt = finiteNumber(opts?.deadlineAt);
  let skipSweepForBudget = false;
  const initialBudgetMs = deadlineAt === null ? null : deadlineAt - Date.now();
  if (initialBudgetMs !== null && initialBudgetMs > 0 && initialBudgetMs < 12_000) {
    // Size a sweep near the deadline so it can finish instead of being cut off.
    const perSampleCost = Math.max(300, settleMs + denseMs + 120);
    const affordable = Math.floor(initialBudgetMs / (2 * perSampleCost));
    if (affordable < 2) skipSweepForBudget = true;
    else maxPositions = Math.max(2, Math.min(maxPositions, affordable));
  }

  const key = makeScrollSessionKey();
  let mode: "document" | "element" = "document";
  let scrollRoot: string | undefined;
  let initialMaxPx = 0;
  let initialScrollHeight = 0;
  let effectiveMaxPx = 0;
  let truncated = false;
  let globalBudgetTruncated = false;
  let dynamicTruncated = false;
  let stopSweep = false;
  let denseUnavailableMarked = false;
  let denseCapMarked = false;
  const limitations: string[] = [];
  const candidates: (RawCandidateMeta | null)[] = [];
  const nodeBaselines = new Map<number, Record<string, string>>();
  const forwardSamples = new Map<number, StoredSample>();
  const reverseSamples = new Map<number, StoredSample>();
  const coarseYs = new Set<number>();
  const probeYs = new Set<number>();
  const smoothSamples: { commandedY: number; actualY: number }[] = [];
  let probesUsed = 0;
  let smoothScroll: { detected: boolean; lagPx: number | null } | undefined;
  let finalized = false;
  let result: ScrollEvidenceRaw | null = null;
  const done = (value: ScrollEvidenceRaw): ScrollEvidenceRaw => {
    result = value;
    return value;
  };

  const addLimitation = (message: string): void => {
    const clean = sanitizeLimitation(message);
    if (!clean) return;
    if (limitations.includes(clean)) return;
    if (limitations.length >= 30) {
      truncated = true;
      globalBudgetTruncated = true;
      return;
    }
    limitations.push(clean);
  };

  const markGlobalBudget = (message: string): void => {
    truncated = true;
    globalBudgetTruncated = true;
    addLimitation(message);
  };

  const markDynamic = (message: string): void => {
    truncated = true;
    dynamicTruncated = true;
    addLimitation(message);
  };

  const deadlineExpired = (): boolean => deadlineAt !== null && Date.now() >= deadlineAt;
  const markDeadline = (): void => {
    truncated = true;
    stopSweep = true;
    addLimitation("scroll evidence deadline exceeded; sweep cut short");
  };

  const sortedForwardSamples = (): StoredSample[] =>
    Array.from(forwardSamples.values()).sort((a, b) => a.y - b.y);

  const sortedReverseSamples = (): StoredSample[] =>
    Array.from(reverseSamples.values()).sort((a, b) => a.y - b.y);

  const runSample = async (y: number, activeOnly: boolean): Promise<StoredSample | null> => {
    if (deadlineExpired()) {
      markDeadline();
      return null;
    }
    if (typeof page?.evaluate !== "function") {
      addLimitation("scroll sampling unavailable: page.evaluate missing");
      truncated = true;
      stopSweep = true;
      return null;
    }
    try {
      await withTimeout(
        Promise.resolve(page.evaluate(SCROLL_TO_SNIPPET, { y, mode })),
        SCROLL_PAGE_CLEANUP_TIMEOUT_MS,
        "scroll command",
      );
    } catch (err) {
      addLimitation("scroll command failed: " + errorText(err));
      truncated = true;
      stopSweep = true;
      return null;
    }
    await sleep(
      page,
      deadlineAt === null ? settleMs : Math.max(0, Math.min(settleMs, deadlineAt - Date.now())),
    );
    if (deadlineExpired()) {
      markDeadline();
      return null;
    }
    let raw: any = null;
    try {
      raw = await withTimeout(
        Promise.resolve(
          page.evaluate(SCROLL_SAMPLE_SNIPPET, {
            key,
            denseMs,
            activeOnly,
            maxDenseCandidates: 120,
            maxDenseFrames: maxTracks,
          }),
        ),
        Math.max(2000, denseMs + 1200),
        "scroll sample",
      );
    } catch (err) {
      addLimitation("scroll sample failed: " + errorText(err));
      truncated = true;
      stopSweep = true;
      return null;
    }
    if (!isObject(raw)) {
      addLimitation("scroll sample returned no data");
      truncated = true;
      stopSweep = true;
      return null;
    }
    if (typeof raw.error === "string" && raw.error) {
      addLimitation("scroll sampler error: " + errorText(raw.error));
      truncated = true;
      stopSweep = true;
      return null;
    }
    if (raw.scrollerLost === true) {
      const bounds = reconcileScrollBounds(initialMaxPx, 0, true);
      effectiveMaxPx = bounds.maxScrollPx;
      markDynamic("snapshot-dynamic: inner scroll root disappeared mid-sweep; partial evidence preserved");
      stopSweep = true;
      return null;
    }
    if (raw.activeCapHit === true) {
      markGlobalBudget(`active scroll tracks capped at ${maxTracks}; additional changing elements were ignored`);
    }
    if (raw.denseCapHit === true && !denseCapMarked) {
      denseCapMarked = true;
      markGlobalBudget(`dense transient evidence capped at ${maxTracks} candidates`);
    }
    if (raw.denseTicks === 0 && denseMs > 0) {
      if (!denseUnavailableMarked) {
        denseUnavailableMarked = true;
        truncated = true;
        addLimitation("dense rAF sampling unavailable on page; settled snapshots only");
      }
    }
    const actualY = finiteNumber(raw.scrollY);
    const sampleActualY = actualY === null ? y : Math.max(0, actualY);
    const runtimeMaxRaw = finiteNumber(raw.maxScroll);
    const runtimeMax = runtimeMaxRaw === null ? effectiveMaxPx : Math.max(0, runtimeMaxRaw);
    const bounds = reconcileScrollBounds(initialMaxPx, runtimeMax, false);
    if (bounds.truncated) {
      effectiveMaxPx = bounds.maxScrollPx;
      markDynamic(
        `snapshot-dynamic: page scroll range grew to ${Math.round(runtimeMax)}px from ${initialMaxPx}px (>${SCROLL_EVIDENCE_LIMITS.maxScrollGrowthFactor}x); sweep truncated`,
      );
      stopSweep = true;
    } else if (bounds.maxScrollPx > effectiveMaxPx) {
      effectiveMaxPx = bounds.maxScrollPx;
    }

    const rowMap = new Map<number, Record<string, string>>();
    const positionMap = new Map<number, string>();
    if (Array.isArray(raw.rows)) {
      const rowLimit = Math.min(raw.rows.length, Math.max(0, candidates.length || 800));
      for (let i = 0; i < rowLimit; i++) {
        const rawRow = raw.rows[i];
        if (!isObject(rawRow)) continue;
        const index = rawRow.index;
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0 ||
          (candidates.length > 0 && index >= candidates.length) ||
          index >= 800
        ) {
          continue;
        }
        const styles = sanitizeStylesInput(rawRow.styles);
        rowMap.set(index, styles);
        if (!nodeBaselines.has(index) && isObject(rawRow.baseline)) {
          nodeBaselines.set(index, sanitizeStylesInput(rawRow.baseline));
        }
        if (typeof rawRow.position === "string") {
          const pos = rawRow.position.trim().toLowerCase();
          if (/^[a-z-]{0,20}$/.test(pos)) positionMap.set(index, pos);
        }
      }
    }
    const denseMap = new Map<number, Record<string, string>>();
    if (Array.isArray(raw.dense)) {
      const denseLimit = Math.min(raw.dense.length, maxTracks);
      for (let i = 0; i < denseLimit; i++) {
        const rawFrame = raw.dense[i];
        if (!isObject(rawFrame)) continue;
        const index = rawFrame.index;
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0 ||
          (candidates.length > 0 && index >= candidates.length) ||
          index >= 800
        ) {
          continue;
        }
        if (!denseMap.has(index)) denseMap.set(index, sanitizeStylesInput(rawFrame.styles));
      }
    }
    const rects: number[] = [];
    const expectedRects = Math.max(0, candidates.length) * 2;
    const rawRects = Array.isArray(raw.rects) ? raw.rects : [];
    for (let i = 0; i < expectedRects; i++) {
      const value = finiteNumber(rawRects[i]);
      rects.push(value === null ? 0 : round2(value));
    }
    const scrollHeightRaw = finiteNumber(raw.scrollHeight);
    const sampleScrollHeight = scrollHeightRaw === null ? initialScrollHeight : Math.max(0, Math.round(scrollHeightRaw));
    const sample: StoredSample = {
      y: Math.round(y),
      scrollY: round2(sampleActualY),
      scrollHeight: sampleScrollHeight,
      rows: rowMap,
      dense: denseMap,
      positions: positionMap,
      rects,
    };
    smoothSamples.push({ commandedY: y, actualY: sampleActualY });
    return sample;
  };

  const reconstructSeries = (
    idx: number,
    samples: StoredSample[],
    base: Record<string, string>,
  ): StoredEntry[] => {
    let current = base;
    let currentPosition = "";
    const out: StoredEntry[] = [];
    for (const sample of samples) {
      const row = sample.rows.get(idx);
      const dense = sample.dense.get(idx);
      if (row) {
        if (dense && styleMapsDiffer(dense, row) && styleMapsEqual(row, current)) {
          current = dense;
        } else {
          current = row;
        }
        const pos = sample.positions.get(idx);
        if (pos) currentPosition = pos;
      } else if (dense && styleMapsDiffer(dense, current)) {
        current = dense;
      }
      out.push({ sample, styles: current, position: currentPosition });
    }
    return out;
  };

  const reconstructForward = (
    idx: number,
    samples: StoredSample[],
    base: Record<string, string>,
  ): StoredEntry[] => reconstructSeries(idx, samples, base);

  const reconstructReverse = (
    idx: number,
    samples: StoredSample[],
    base: Record<string, string>,
  ): StoredEntry[] => reconstructSeries(idx, samples, base);

  const computeRefinementProbes = (): number[] => {
    const samples = sortedForwardSamples();
    if (samples.length < 2) return [];
    const activeIdx = new Set<number>();
    for (const sample of samples) {
      for (const idx of sample.rows.keys()) activeIdx.add(idx);
    }
    const probes = new Set<number>();
    for (const idx of Array.from(activeIdx).sort((a, b) => a - b)) {
      if (!candidates[idx]) continue;
      const base = nodeBaselines.get(idx);
      if (!base) continue;
      const entries = reconstructForward(idx, samples, base);
      if (entries.length === 0) continue;
      for (const prop of SCROLL_EVIDENCE_PROPS) {
        const baselineValue = base[prop] ?? "";
        const values = entries.map((entry) => entry.styles[prop] ?? "");
        let changedFromBaseline = false;
        for (const value of values) {
          if (!styleValuesEqual(value, baselineValue)) {
            changedFromBaseline = true;
            break;
          }
        }
        if (!changedFromBaseline) continue;
        const pointsInitial = entries.map((entry, i) => ({
          y: entry.sample.y,
          changed: !styleValuesEqual(values[i] ?? "", baselineValue),
        }));
        for (const probe of nextRefinementProbes(pointsInitial, tolerancePx, maxProbes)) {
          probes.add(probe);
        }
        const finalValue = values[values.length - 1] ?? "";
        if (!styleValuesEqual(finalValue, baselineValue)) {
          const pointsFinal = entries.map((entry, i) => ({
            y: entry.sample.y,
            changed: !styleValuesEqual(values[i] ?? "", finalValue),
          }));
          for (const probe of nextRefinementProbes(pointsFinal, tolerancePx, maxProbes)) {
            probes.add(probe);
          }
        }
      }
    }
    const maxY = Math.max(0, effectiveMaxPx || initialMaxPx);
    return Array.from(probes)
      .filter(
        (probe) =>
          Number.isFinite(probe) &&
          probe >= 0 &&
          probe <= maxY &&
          !forwardSamples.has(probe),
      )
      .sort((a, b) => a - b);
  };

  const computeOscillationProbes = (): number[] => {
    const samples = sortedForwardSamples();
    if (samples.length < 3) return [];
    const activeIdx = new Set<number>();
    for (const sample of samples) {
      for (const idx of sample.rows.keys()) activeIdx.add(idx);
    }
    const probes = new Set<number>();
    for (const idx of Array.from(activeIdx).sort((a, b) => a - b)) {
      if (!candidates[idx]) continue;
      const base = nodeBaselines.get(idx);
      if (!base) continue;
      const entries = reconstructForward(idx, samples, base);
      if (entries.length < 3) continue;
      for (const prop of SCROLL_EVIDENCE_PROPS) {
        const baselineValue = base[prop] ?? "";
        let changed = false;
        for (const entry of entries) {
          if (!styleValuesEqual(entry.styles[prop] ?? "", baselineValue)) {
            changed = true;
            break;
          }
        }
        if (!changed) continue;
        const series = entries.map((entry) => ({
          y: entry.sample.y,
          value: entry.styles[prop] ?? "",
        }));
        for (const probe of nextOscillationProbes(series, {
          tolerancePx,
          maxProbes: maxProbes,
        })) {
          probes.add(probe);
        }
      }
    }
    const maxY = Math.max(0, effectiveMaxPx || initialMaxPx);
    return Array.from(probes)
      .filter(
        (probe) =>
          Number.isFinite(probe) &&
          probe >= 0 &&
          probe <= maxY &&
          !forwardSamples.has(probe),
      )
      .sort((a, b) => a - b);
  };

  const appendRangeExtension = async (): Promise<void> => {
    if (stopSweep) return;
    const samples = sortedForwardSamples();
    if (samples.length === 0) return;
    const lastMeasuredY = samples[samples.length - 1]!.y;
    if (!(effectiveMaxPx > lastMeasuredY + 1)) return;
    const coarseStep = Math.max(
      tolerancePx,
      Math.ceil(initialMaxPx / Math.max(1, SCROLL_EVIDENCE_LIMITS.coarseSteps - 1)),
    );
    const positions: number[] = [];
    let nextY = lastMeasuredY + coarseStep;
    while (
      nextY < effectiveMaxPx - tolerancePx &&
      positions.length < SCROLL_EVIDENCE_LIMITS.coarseSteps
    ) {
      const rounded = Math.round(nextY);
      if (rounded > lastMeasuredY && rounded < effectiveMaxPx - 1 && !forwardSamples.has(rounded)) {
        positions.push(rounded);
      }
      nextY += coarseStep;
    }
    const targetMax = Math.round(effectiveMaxPx);
    if (targetMax > lastMeasuredY && !forwardSamples.has(targetMax)) positions.push(targetMax);
    const wanted = Array.from(new Set(positions))
      .filter((y) => y > lastMeasuredY && y <= effectiveMaxPx && !forwardSamples.has(y))
      .sort((a, b) => a - b);
    if (wanted.length === 0) return;
    const positionBudget = Math.max(0, maxPositions - forwardSamples.size);
    const probeBudget = Math.max(0, maxProbes - probesUsed);
    const budget = Math.max(0, Math.min(positionBudget, probeBudget));
    if (budget < wanted.length) {
      markGlobalBudget(
        `budget-truncated: scroll range grew to ${Math.round(effectiveMaxPx)}px but position/probe budget prevented full extended sampling`,
      );
    }
    if (budget <= 0) return;
    let toSample: number[];
    if (wanted.length <= budget) {
      toSample = wanted;
    } else if (budget === 1) {
      toSample = [wanted[wanted.length - 1]!];
    } else {
      const picked = new Set<number>();
      for (let i = 0; i < budget; i++) {
        picked.add(wanted[Math.round((i * (wanted.length - 1)) / (budget - 1))]!);
      }
      toSample = Array.from(picked).sort((a, b) => a - b);
    }
    for (const y of toSample) {
      const sample = await runSample(y, false);
      if (!sample) break;
      forwardSamples.set(sample.y, sample);
      probesUsed++;
      if (stopSweep) break;
    }
  };

  const trackGaps = (extraBudget: boolean, pin: boolean): MotionGapCode[] => {
    const gaps: MotionGapCode[] = [];
    if (dynamicTruncated) gaps.push("snapshot-dynamic");
    if (globalBudgetTruncated || extraBudget) gaps.push("budget-truncated");
    if (pin) gaps.push("unmeasured-pin");
    return Array.from(new Set(gaps));
  };

  const mechanismFor = (
    selector: string,
    kind: "scrub" | "enter",
    recorderCapture: unknown,
  ): MotionMechanism => {
    let waapiTimeline: string | null = null;
    let gsapMatch = false;
    if (isObject(recorderCapture)) {
      const waapi = Array.isArray(recorderCapture.waapi) ? recorderCapture.waapi : [];
      for (let i = 0; i < waapi.length && i < 800; i++) {
        const record = waapi[i];
        if (!isObject(record) || record.selector !== selector) continue;
        const timeline = typeof record.timeline === "string" ? record.timeline : "";
        if (timeline === "scroll") {
          waapiTimeline = "scroll";
          break;
        }
        if (timeline === "view" && waapiTimeline === null) waapiTimeline = "view";
      }
      const gsap = Array.isArray(recorderCapture.gsap) ? recorderCapture.gsap : [];
      for (let i = 0; i < gsap.length && i < 120; i++) {
        const trigger = gsap[i];
        if (!isObject(trigger)) continue;
        let matched = trigger.selector === selector;
        if (!matched && Array.isArray(trigger.children)) {
          for (let c = 0; c < trigger.children.length && c < 40; c++) {
            const child = trigger.children[c];
            if (isObject(child) && child.selector === selector) {
              matched = true;
              break;
            }
          }
        }
        if (matched) {
          gsapMatch = true;
          break;
        }
      }
    }
    if (gsapMatch) return "gsap-scrolltrigger";
    if (waapiTimeline === "scroll") return "css-scroll-timeline";
    if (waapiTimeline === "view") return "css-view-timeline";
    return kind === "scrub" ? "js-raf" : "unknown";
  };

  const finalize = (recorderCapture?: unknown): ScrollEvidenceRaw => {
    finalized = true;
    const samples = sortedForwardSamples();
    const reverseOrdered = sortedReverseSamples();
    const tracks: ScrollTrackEvidenceRaw[] = [];

    const coarseSamples = samples.filter((sample) => coarseYs.has(sample.y));
    let coarseDuplicateEvidence = false;
    for (let i = 0; i < coarseSamples.length && !coarseDuplicateEvidence; i++) {
      for (let j = i + 1; j < coarseSamples.length; j++) {
        if (
          Math.abs(coarseSamples[i]!.y - coarseSamples[j]!.y) > tolerancePx &&
          Math.abs(coarseSamples[i]!.scrollY - coarseSamples[j]!.scrollY) <= tolerancePx
        ) {
          coarseDuplicateEvidence = true;
          break;
        }
      }
    }
    let maxObservedScrollHeight = initialScrollHeight;
    for (const sample of samples) {
      if (sample.scrollHeight > maxObservedScrollHeight) maxObservedScrollHeight = sample.scrollHeight;
    }
    for (const sample of reverseOrdered) {
      if (sample.scrollHeight > maxObservedScrollHeight) maxObservedScrollHeight = sample.scrollHeight;
    }
    const scrollHeightGrew =
      initialScrollHeight > 0 && maxObservedScrollHeight > initialScrollHeight + 4;

    if (smoothSamples.length > 0) {
      smoothScroll = detectSmoothScrollLag(smoothSamples);
      if (smoothScroll.detected) {
        addLimitation(
          `smooth-scroll lag detected (max ${smoothScroll.lagPx ?? "unknown"}px); actual scroll positions recorded for ranges`,
        );
      }
    }

    let detectedSnap: MotionSnap | null = null;
    if (coarseDuplicateEvidence && coarseSamples.length > 0) {
      const coarseActualYs = coarseSamples.map((sample) => sample.scrollY);
      detectedSnap = detectSnap(coarseActualYs, effectiveMaxPx, tolerancePx);
    }

    const activeIdx = new Set<number>();
    for (const sample of samples) {
      for (const idx of sample.rows.keys()) activeIdx.add(idx);
    }
    const activeList = Array.from(activeIdx).sort((a, b) => a - b);

    for (const idx of activeList) {
      if (tracks.length >= maxTracks) {
        markGlobalBudget(`scroll tracks capped at ${maxTracks}; some changing elements were omitted`);
        break;
      }
      const meta = candidates[idx];
      if (!meta) continue;
      const base = nodeBaselines.get(idx) || sanitizeStylesInput({});
      let forwardEntries = reconstructForward(idx, samples, base);
      if (forwardEntries.length === 0) continue;
      const changedProps: string[] = [];
      for (const prop of SCROLL_EVIDENCE_PROPS) {
        const baselineValue = base[prop] ?? "";
        let changed = false;
        for (const entry of forwardEntries) {
          if (!styleValuesEqual(entry.styles[prop] ?? "", baselineValue)) {
            changed = true;
            break;
          }
        }
        if (changed) changedProps.push(prop);
      }
      if (changedProps.length === 0) continue;
      let trackBudget = false;
      let chosenProps = changedProps;
      if (changedProps.length > maxChannels) {
        chosenProps = changedProps.slice(0, maxChannels);
        trackBudget = true;
        markGlobalBudget(`scroll channels capped at ${maxChannels} for ${meta.selector}`);
      }
      forwardEntries = forwardEntries.map((entry) => ({
        sample: entry.sample,
        styles: entry.styles,
        position: entry.position,
      }));
      const reverseEntries = reconstructReverse(idx, reverseOrdered, base);
      const forwardObs: ScrollObservation[] = forwardEntries.map((entry) => {
        const styles: Record<string, string> = {};
        for (const prop of chosenProps) styles[prop] = entry.styles[prop] ?? "";
        const top = finiteNumber(entry.sample.rects[idx * 2]);
        const height = finiteNumber(entry.sample.rects[idx * 2 + 1]);
        return {
          y: entry.sample.y,
          scrollY: entry.sample.scrollY,
          styles,
          rectTop: top === null ? 0 : top,
          rectHeight: height === null ? 0 : height,
          ...(entry.position ? { position: entry.position } : {}),
          scrollHeightGrew:
            initialScrollHeight > 0 && entry.sample.scrollHeight > initialScrollHeight + 4,
        };
      });
      const reverseObs: ScrollObservation[] = reverseEntries.map((entry) => {
        const styles: Record<string, string> = {};
        for (const prop of chosenProps) styles[prop] = entry.styles[prop] ?? "";
        const top = finiteNumber(entry.sample.rects[idx * 2]);
        const height = finiteNumber(entry.sample.rects[idx * 2 + 1]);
        return {
          y: entry.sample.y,
          scrollY: entry.sample.scrollY,
          styles,
          rectTop: top === null ? 0 : top,
          rectHeight: height === null ? 0 : height,
          ...(entry.position ? { position: entry.position } : {}),
          scrollHeightGrew:
            initialScrollHeight > 0 && entry.sample.scrollHeight > initialScrollHeight + 4,
        };
      });
      const classified = classifyScrollTrack({
        forward: forwardObs,
        reverse: reverseObs,
        scrollHeightGrew,
      });
      let startPx = classified.startPx;
      let endPx = classified.endPx;
      if (classified.kind === "scrub" && !stopSweep) {
        const lastSample = samples[samples.length - 1];
        if (lastSample && lastSample.y >= effectiveMaxPx - 1) {
          const lastFwd = forwardObs[forwardObs.length - 1];
          const prevFwd = forwardObs[forwardObs.length - 2];
          if (lastFwd && prevFwd && styleMapsDiffer(prevFwd.styles, lastFwd.styles)) {
            endPx = Math.max(endPx, effectiveMaxPx);
          }
        }
      }
      const channels = chosenProps.map((prop) => ({
        property: prop,
        samples: forwardEntries.map((entry) => ({
          y: round2(entry.sample.scrollY),
          value: redactMotionStyle(entry.styles[prop] ?? "", 160),
        })),
      }));
      const mechanism = mechanismFor(meta.selector, classified.kind, recorderCapture);
      let confidence = 0.6;
      if (classified.kind === "scrub") confidence += 0.2;
      const refinedForTrack = Array.from(probeYs).some(
        (probe) =>
          Math.abs(probe - startPx) <= tolerancePx ||
          Math.abs(probe - endPx) <= tolerancePx ||
          (probe > startPx && probe < endPx),
      );
      if (refinedForTrack) confidence += 0.15;
      confidence = Math.max(0.6, Math.min(0.95, round2(confidence)));
      const gaps = trackGaps(trackBudget, classified.pin);
      tracks.push({
        selector: meta.selector,
        tag: meta.tag,
        kind: classified.kind,
        startPx: Math.max(0, startPx),
        endPx: Math.max(0, endPx),
        pin: classified.pin,
        pinSpacingPx: null,
        snap: detectedSnap,
        scrollMode: mode,
        ...(mode === "element" && scrollRoot ? { scrollRoot } : {}),
        channels,
        mechanism,
        provenance: "observed-time-series",
        confidence,
        gaps,
      });
    }

    const assembleResult = (): ScrollEvidenceRaw => ({
      scrollMode: mode,
      ...(mode === "element" && scrollRoot ? { scrollRoot } : {}),
      maxScrollPx: Math.max(0, Math.round(effectiveMaxPx)),
      steps: samples.length,
      tracks,
      truncated,
      limitations: limitations.slice(0, 30).map(sanitizeLimitation).filter(Boolean),
      ...(smoothScroll ? { smoothScroll } : {}),
    });
    let result = assembleResult();
    const MAX_PAYLOAD_CHARS = 2_000_000;
    if (JSON.stringify(result).length > MAX_PAYLOAD_CHARS) {
      markGlobalBudget(
        "budget-truncated: raw scroll evidence exceeded 2000000-char payload cap; trailing tracks omitted",
      );
      for (const track of tracks) {
        if (!track.gaps.includes("budget-truncated")) track.gaps.push("budget-truncated");
      }
      result = assembleResult();
      while (result.tracks.length > 0 && JSON.stringify(result).length > MAX_PAYLOAD_CHARS) {
        result.tracks.pop();
      }
      if (JSON.stringify(result).length > MAX_PAYLOAD_CHARS) {
        result.limitations = result.limitations.slice(0, 1);
      }
    }
    return result;
  };

  const fallbackResult = (): ScrollEvidenceRaw => ({
    scrollMode: mode,
    ...(mode === "element" && scrollRoot ? { scrollRoot } : {}),
    maxScrollPx: Math.max(0, Math.round(effectiveMaxPx || initialMaxPx)),
    steps: forwardSamples.size,
    tracks: [],
    truncated: true,
    limitations: ["scroll evidence capture failed; partial result unavailable"].map(sanitizeLimitation),
  });

  try {
    if (!page || typeof page.evaluate !== "function") {
      addLimitation("scroll evidence capture unavailable: page.evaluate missing");
      truncated = true;
      return done(finalize());
    }
    if (skipSweepForBudget) {
      truncated = true;
      addLimitation("scroll evidence deadline too short for a sweep; skipped");
      return done(finalize());
    }
    if (deadlineExpired()) {
      markDeadline();
      return done(finalize());
    }

    try {
      await withTimeout(
        Promise.resolve(page.evaluate(SCROLL_SHIM_SNIPPET)),
        SCROLL_PAGE_CLEANUP_TIMEOUT_MS,
        "scroll shim",
      );
    } catch {}
    let rootRaw: any = null;
    try {
      rootRaw = await withTimeout(
        Promise.resolve(page.evaluate(OBSERVED_MOTION_ROOT_SNIPPET)),
        SCROLL_PAGE_OP_TIMEOUT_MS,
        "scroll root detection",
      );
    } catch (err) {
      addLimitation("scroll root detection failed: " + errorText(err));
      truncated = true;
      return done(finalize());
    }
    if (!isObject(rootRaw)) {
      addLimitation("scroll root detection returned no data");
      truncated = true;
      return done(finalize());
    }
    mode = rootRaw.mode === "element" ? "element" : "document";
    if (mode === "element" && typeof rootRaw.scrollRoot === "string") {
      const rootResult = structuralSelector(rootRaw.scrollRoot, 200);
      if (rootResult.value) scrollRoot = rootResult.value;
      if (rootResult.dropped) {
        markGlobalBudget("scroll root structural selector exceeded bounds and was omitted");
      }
    }
    if (rootRaw.selectorCapped === true || rootRaw.truncated === true) {
      markGlobalBudget("scroll root structural selector omitted: path could not be represented within bounds");
    }
    const rootMax = finiteNumber(rootRaw.maxScroll);
    initialMaxPx = rootMax === null ? 0 : Math.max(0, Math.round(rootMax));
    initialScrollHeight = Math.max(0, Math.round(finiteNumber(rootRaw.scrollHeight) ?? 0));
    effectiveMaxPx = initialMaxPx;
    if (!(initialMaxPx > 0)) {
      addLimitation("page does not scroll (max scroll 0px); no scroll motion sampled");
      return done(finalize());
    }
    if (initialMaxPx < 24) {
      addLimitation(`scroll range too small (${initialMaxPx}px); no scroll motion sampled`);
      return done(finalize());
    }

    try {
      await withTimeout(
        Promise.resolve(page.evaluate(SCROLL_TO_SNIPPET, { y: 0, mode })),
        SCROLL_PAGE_CLEANUP_TIMEOUT_MS,
        "scroll reset",
      );
    } catch {}
    await sleep(page, Math.min(60, settleMs));

    let initRaw: any = null;
    try {
      initRaw = await withTimeout(
        Promise.resolve(
          page.evaluate(SCROLL_INIT_SNIPPET, {
            key,
            maxCandidates: 800,
            props: SCROLL_EVIDENCE_PROPS.slice(),
            mode,
          }),
        ),
        Math.max(2500, Math.max(settleMs, denseMs) + 2000),
        "scroll candidate init",
      );
    } catch (err) {
      addLimitation("scroll candidate init failed: " + errorText(err));
      truncated = true;
      return done(finalize());
    }
    if (!isObject(initRaw)) {
      addLimitation("scroll candidate init returned no data");
      truncated = true;
      return done(finalize());
    }
    if (typeof initRaw.error === "string" && initRaw.error) {
      addLimitation("scroll candidate init error: " + errorText(initRaw.error));
      truncated = true;
    }
    if (initRaw.selectorCapped === true) {
      markGlobalBudget("scroll structural selector exceeded length limit and was omitted");
    }
    if (initRaw.scanCapped === true) {
      markGlobalBudget("scroll DOM scan capped at 4000 examined elements; some elements were not sampled");
    }
    if (initRaw.candidateCapped === true) {
      markGlobalBudget("scroll candidate cap reached (800): some DOM elements were not sampled");
    } else if (initRaw.truncated === true && initRaw.selectorCapped !== true && initRaw.scanCapped !== true) {
      markGlobalBudget("scroll candidate cap reached (800): some DOM elements were not sampled");
    }
    const rawCandidatesAll = Array.isArray(initRaw.candidates) ? initRaw.candidates : [];
    if (rawCandidatesAll.length > 800) {
      markGlobalBudget("scroll candidate cap reached (800): some DOM elements were not sampled");
    }
    const rawCandidates = rawCandidatesAll.slice(0, 800);
    for (let i = 0; i < rawCandidates.length; i++) {
      const rawCand = rawCandidates[i];
      if (!isObject(rawCand)) {
        candidates[i] = null;
        continue;
      }
      const selectorResult = structuralSelector(rawCand.selector, 200);
      if (!selectorResult.value) {
        if (selectorResult.dropped) {
          markGlobalBudget("scroll structural selector exceeded length limit and was omitted");
        }
        candidates[i] = null;
        continue;
      }
      candidates[i] = {
        selector: selectorResult.value,
        tag: sanitizeTag(rawCand.tag),
      };
    }
    if (candidates.every((candidate) => candidate === null)) {
      addLimitation("no sampleable DOM elements found in body");
      return done(finalize());
    }

    if (deadlineExpired()) {
      markDeadline();
      return done(finalize());
    }
    const coarseCount = Math.max(1, Math.min(SCROLL_EVIDENCE_LIMITS.coarseSteps, maxPositions));
    const coarsePositions: number[] = [];
    for (let i = 0; i < coarseCount; i++) {
      const y = coarseCount === 1 ? 0 : Math.round((initialMaxPx * i) / (coarseCount - 1));
      if (coarsePositions[coarsePositions.length - 1] !== y) coarsePositions.push(y);
    }
    for (const y of coarsePositions) {
      const sample = await runSample(y, false);
      if (!sample) break;
      forwardSamples.set(sample.y, sample);
      coarseYs.add(sample.y);
      if (stopSweep) break;
    }
    if (!stopSweep) await appendRangeExtension();

    let refinementIterations = 0;
    while (!stopSweep && refinementIterations < 80) {
      refinementIterations++;
      const latestSamples = sortedForwardSamples();
      const latestMaxY = latestSamples.length ? latestSamples[latestSamples.length - 1]!.y : 0;
      if (effectiveMaxPx > latestMaxY + 1) await appendRangeExtension();
      if (stopSweep) break;
      const requested = computeRefinementProbes();
      const requestedOscillation = computeOscillationProbes();
      if (requested.length === 0 && requestedOscillation.length === 0) break;
      let positionBudget = Math.max(0, maxPositions - forwardSamples.size);
      let probeBudget = Math.max(0, maxProbes - probesUsed);
      let budget = Math.max(0, Math.min(positionBudget, probeBudget));
      if (budget <= 0) {
        markGlobalBudget(
          `scroll refinement capped at ${maxPositions} positions / ${maxProbes} probes; sweep incomplete`,
        );
        break;
      }
      const boundaryToSample = requested.slice(0, budget);
      if (requested.length > budget) {
        markGlobalBudget(
          `scroll refinement capped at ${maxPositions} positions / ${maxProbes} probes; sweep incomplete`,
        );
      }
      let sampledAny = false;
      for (const probeY of boundaryToSample) {
        const sample = await runSample(probeY, false);
        if (!sample) break;
        forwardSamples.set(sample.y, sample);
        probeYs.add(sample.y);
        probesUsed++;
        sampledAny = true;
        if (stopSweep) break;
      }
      if (!stopSweep && requestedOscillation.length > 0) {
        positionBudget = Math.max(0, maxPositions - forwardSamples.size);
        probeBudget = Math.max(0, maxProbes - probesUsed);
        const remaining = Math.max(0, Math.min(positionBudget, probeBudget));
        if (remaining > 0) {
          const oscillationToSample = requestedOscillation.slice(0, remaining);
          if (requestedOscillation.length > remaining) {
            markGlobalBudget(
              `scroll oscillation refinement capped at ${maxPositions} positions / ${maxProbes} probes; sweep incomplete`,
            );
          }
          for (const probeY of oscillationToSample) {
            const sample = await runSample(probeY, false);
            if (!sample) break;
            forwardSamples.set(sample.y, sample);
            probeYs.add(sample.y);
            probesUsed++;
            sampledAny = true;
            if (stopSweep) break;
          }
        } else if (requested.length === 0 || sampledAny) {
          markGlobalBudget(
            `scroll oscillation refinement capped at ${maxPositions} positions / ${maxProbes} probes; sweep incomplete`,
          );
        }
      }
      if (!sampledAny) break;
    }
    if (!stopSweep) await appendRangeExtension();

    if (!stopSweep && forwardSamples.size > 0) {
      const reversePositions = sortedForwardSamples()
        .map((sample) => sample.y)
        .sort((a, b) => b - a);
      for (const y of reversePositions) {
        const sample = await runSample(y, true);
        if (!sample) break;
        reverseSamples.set(sample.y, sample);
        if (stopSweep) break;
      }
    }

    let recorderCapture: unknown = null;
    if (opts?.recorder) {
      try {
        recorderCapture = await withTimeout(
          Promise.resolve(opts.recorder.read()),
          SCROLL_PAGE_OP_TIMEOUT_MS,
          "recorder read",
        );
      } catch (err) {
        truncated = true;
        addLimitation("recorder read failed: " + errorText(err));
      }
    }
    return done(finalize(recorderCapture));
  } catch (err) {
    addLimitation("scroll evidence capture failed: " + errorText(err));
    truncated = true;
    try {
      if (!finalized) return done(finalize());
      return done(fallbackResult());
    } catch {
      return done(fallbackResult());
    }
  } finally {
    let cleanupTimedOut = false;
    const runCleanup = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
      try {
        await withTimeout(Promise.resolve().then(fn), SCROLL_PAGE_CLEANUP_TIMEOUT_MS, label);
      } catch {
        cleanupTimedOut = true;
      }
    };
    const tasks: Promise<void>[] = [];
    if (page && typeof page.evaluate === "function") {
      tasks.push(runCleanup("scroll shim", () => page.evaluate(SCROLL_SHIM_SNIPPET)));
      tasks.push(runCleanup("restore scroll", () => page.evaluate(SCROLL_TO_SNIPPET, { y: 0, mode })));
      tasks.push(runCleanup("scroll cleanup", () => page.evaluate(OBSERVED_MOTION_CLEANUP_SNIPPET, { key })));
    }
    try {
      await Promise.all(tasks);
    } catch {}
    if (cleanupTimedOut && result) {
      const value = result as ScrollEvidenceRaw;
      value.truncated = true;
      const message = "cleanup timed out; scroll cleanup best-effort";
      value.limitations = [
        ...value.limitations.filter((item) => item !== message),
        sanitizeLimitation(message),
      ]
        .filter(Boolean)
        .slice(-30);
    }
  }
}
