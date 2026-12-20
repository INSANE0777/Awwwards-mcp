import {
  MOTION_EVIDENCE_LIMITS,
  redactMotionStyle,
  type MotionCurveKeyframe,
  type MotionEasingEvidence,
  type MotionProvenance,
} from "./motion-evidence.js";
import { stylesToGsapVars } from "./motion-synthesis.js";

export const MOTION_CURVE_LIMITS = {
  maxKeyframes: 16,
  errorTolerance: 0.01,
  maxEasingFitRms: 0.04,
  easingSamples: 33,
} as const;

export interface NumericSample {
  offset: number;
  value: number;
}

// ---------------------------------------------------------------------------
// Adaptive numeric channel keyframes
// ---------------------------------------------------------------------------

const VALUE_LIMIT = 1e9;
const STEP_EPS = 1e-4;
const MAX_INPUT_SAMPLES = 4096;

const clamp = (value: number, lo: number, hi: number): number =>
  value < lo ? lo : value > hi ? hi : value;

const roundTo = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
};

interface CurvePoint {
  offset: number;
  value: number;
}

export function simplifyChannelSamples(
  samples: NumericSample[],
  opts?: { maxKeyframes?: number; errorTolerance?: number },
): { keyframes: MotionCurveKeyframe[]; maxError: number; truncated: boolean } {
  const empty = { keyframes: [] as MotionCurveKeyframe[], maxError: 0, truncated: false };
  if (!Array.isArray(samples)) return empty;

  const maxKeyframes =
    typeof opts?.maxKeyframes === "number" && Number.isFinite(opts.maxKeyframes)
      ? Math.max(2, Math.min(MAX_INPUT_SAMPLES, Math.floor(opts.maxKeyframes)))
      : MOTION_CURVE_LIMITS.maxKeyframes;
  const errorTolerance =
    typeof opts?.errorTolerance === "number" && Number.isFinite(opts.errorTolerance) && opts.errorTolerance >= 0
      ? opts.errorTolerance
      : MOTION_CURVE_LIMITS.errorTolerance;

  const rawPoints: CurvePoint[] = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== "object") continue;
    const offset = sample.offset;
    const value = sample.value;
    if (typeof offset !== "number" || !Number.isFinite(offset)) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    rawPoints.push({
      offset: roundTo(clamp(offset, 0, 1), 6),
      value: clamp(value, -VALUE_LIMIT, VALUE_LIMIT),
    });
  }
  if (rawPoints.length === 0) return empty;
  rawPoints.sort((a, b) => a.offset - b.offset);

  // Collapse equal offsets: last wins, except distinct values become a step
  // discontinuity by nudging the earlier value just before the later one.
  const pts: CurvePoint[] = [];
  for (let i = 0; i < rawPoints.length; ) {
    const offset = rawPoints[i]!.offset;
    let j = i + 1;
    while (j < rawPoints.length && rawPoints[j]!.offset === offset) j++;
    const last = rawPoints[j - 1]!;
    let prevIdx = j - 2;
    while (prevIdx >= i && rawPoints[prevIdx]!.value === last.value) prevIdx--;
    if (prevIdx >= i) {
      const nudged = roundTo(offset - STEP_EPS, 6);
      const prevOffset = pts.at(-1)?.offset ?? -1;
      if (offset > STEP_EPS && nudged >= 0 && nudged > prevOffset && nudged < offset) {
        pts.push({ offset: nudged, value: rawPoints[prevIdx]!.value });
      }
    }
    pts.push({ offset: last.offset, value: last.value });
    i = j;
  }

  let capHit = false;
  if (pts.length > MAX_INPUT_SAMPLES) {
    capHit = true;
    const capped: CurvePoint[] = [];
    for (let k = 0; k < MAX_INPUT_SAMPLES; k++) {
      const idx = Math.round((k * (pts.length - 1)) / (MAX_INPUT_SAMPLES - 1));
      capped.push(pts[idx]!);
    }
    pts.length = 0;
    pts.push(...capped);
  }

  if (pts.length === 1) {
    const only = pts[0]!;
    return {
      keyframes: [{ offset: only.offset, value: only.value }],
      maxError: 0,
      truncated: capHit,
    };
  }

  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of pts) {
    if (p.value < minV) minV = p.value;
    if (p.value > maxV) maxV = p.value;
  }
  const valueSpan = maxV - minV;
  const normVals = valueSpan > 0 ? pts.map((p) => (p.value - minV) / valueSpan) : pts.map(() => 0);

  const lineError = (idx: number, a: number, b: number): number => {
    const oa = pts[a]!.offset;
    const ob = pts[b]!.offset;
    const t = ob > oa ? (pts[idx]!.offset - oa) / (ob - oa) : 0;
    const expected = normVals[a]! + (normVals[b]! - normVals[a]!) * t;
    return Math.abs(normVals[idx]! - expected);
  };

  // Ramer-Douglas-Peucker keeping both endpoints until error <= tolerance.
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = true;
  keep[pts.length - 1] = true;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    let maxErr = -1;
    let maxIdx = -1;
    for (let idx = start + 1; idx < end; idx++) {
      const err = lineError(idx, start, end);
      if (err > maxErr) {
        maxErr = err;
        maxIdx = idx;
      }
    }
    if (maxIdx >= 0 && maxErr > errorTolerance) {
      keep[maxIdx] = true;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const kept: number[] = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) kept.push(i);

  // Enforce the keyframe budget by greedily dropping the interior keyframe
  // whose removal introduces the smallest reconstruction error.
  const removalError = (pos: number): number => {
    const a = kept[pos - 1]!;
    const b = kept[pos + 1]!;
    let worst = 0;
    for (let idx = a + 1; idx < b; idx++) {
      const err = lineError(idx, a, b);
      if (err > worst) worst = err;
    }
    return worst;
  };
  while (kept.length > maxKeyframes && kept.length > 2) {
    let dropPos = -1;
    let dropErr = Infinity;
    for (let pos = 1; pos < kept.length - 1; pos++) {
      const err = removalError(pos);
      if (err < dropErr) {
        dropErr = err;
        dropPos = pos;
      }
    }
    if (dropPos < 0) break;
    kept.splice(dropPos, 1);
  }

  const keyframes: MotionCurveKeyframe[] = kept.map((idx) => ({
    offset: pts[idx]!.offset,
    value: pts[idx]!.value,
  }));

  const reconstruct = (offset: number): number => {
    if (offset <= keyframes[0]!.offset) return keyframes[0]!.value as number;
    const last = keyframes.at(-1)!;
    if (offset >= last.offset) return last.value as number;
    for (let i = 0; i < keyframes.length - 1; i++) {
      const a = keyframes[i]!;
      const b = keyframes[i + 1]!;
      if (offset <= b.offset) {
        const span = b.offset - a.offset;
        if (span <= 0) return b.value as number;
        const f = (offset - a.offset) / span;
        return (a.value as number) + ((b.value as number) - (a.value as number)) * f;
      }
    }
    return last.value as number;
  };

  let maxError = 0;
  if (valueSpan > 0) {
    for (const p of pts) {
      const expected = reconstruct(p.offset);
      const err = Math.abs((p.value - minV) / valueSpan - (expected - minV) / valueSpan);
      if (err > maxError) maxError = err;
    }
  }
  const truncated = capHit || maxError > errorTolerance;
  return { keyframes, maxError, truncated };
}

// ---------------------------------------------------------------------------
// Transform decomposition
// ---------------------------------------------------------------------------

export function decomposeTransformChannels(raw: string): Record<string, number | string> | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const vars = stylesToGsapVars({ transform: trimmed });
  const scalarKeys = ["x", "y", "scaleX", "scaleY", "rotation"] as const;
  const numeric = scalarKeys.every((key) => typeof vars[key] === "number" && Number.isFinite(vars[key] as number));
  if (!numeric) return { transform: raw };
  const skew = vars.skewX;
  return {
    "transform.x": vars.x as number,
    "transform.y": vars.y as number,
    "transform.scaleX": vars.scaleX as number,
    "transform.scaleY": vars.scaleY as number,
    "transform.rotate": vars.rotation as number,
    "transform.skewX": typeof skew === "number" && Number.isFinite(skew) ? skew : 0,
  };
}

// ---------------------------------------------------------------------------
// Easing parsing, sampling and adaptive fitting
// ---------------------------------------------------------------------------

type EasingFn = (t: number) => number;

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const PERCENT_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)%$/i;
const EASING_PARAM_LIMIT = 100;
const EASING_OUTPUT_LIMIT = 100;

const parseNumberToken = (token: string): number | null => {
  const s = token.trim();
  if (!NUMBER_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

const fmtNum = (value: number, digits: number): string => {
  const rounded = roundTo(value, digits);
  return String(rounded);
};

const bezierPoint = (u: number, p1: number, p2: number): number => {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
};

const bezierDerivative = (u: number, p1: number, p2: number): number => {
  const inv = 1 - u;
  return 3 * inv * inv * p1 + 6 * inv * u * (p2 - p1) + 3 * u * u * (1 - p2);
};

const solveBezierX = (x1: number, x2: number, target: number): number => {
  if (target <= 0) return 0;
  if (target >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let u = target;
  for (let i = 0; i < 20; i++) {
    const x = bezierPoint(u, x1, x2);
    const err = x - target;
    if (Math.abs(err) < 1e-9) return u;
    if (err < 0) lo = u;
    else hi = u;
    const dx = bezierDerivative(u, x1, x2);
    let next = dx > 1e-8 ? u - err / dx : (lo + hi) / 2;
    if (!(next > lo && next < hi)) next = (lo + hi) / 2;
    u = next;
  }
  return u;
};

const cubicBezierFn = (x1: number, y1: number, x2: number, y2: number): EasingFn => (t) => {
  const x = clamp(t, 0, 1);
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const u = solveBezierX(x1, x2, x);
  return bezierPoint(u, y1, y2);
};

const parseCubicBezierArgs = (args: string): [number, number, number, number] | null => {
  const tokens = args.split(",").map((s) => s.trim());
  if (tokens.length !== 4 || tokens.some((tok) => !tok)) return null;
  const nums = tokens.map(parseNumberToken);
  if (nums.some((n) => n === null)) return null;
  const [x1, y1, x2, y2] = nums as [number, number, number, number];
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return null;
  if (Math.abs(y1) > EASING_PARAM_LIMIT || Math.abs(y2) > EASING_PARAM_LIMIT) return null;
  return [x1, y1, x2, y2];
};

const stepsFn = (n: number, jump: "start" | "end" | "none" | "both"): EasingFn => (t) => {
  const x = clamp(t, 0, 1);
  if (jump === "end") return clamp(Math.floor(x * n) / n, 0, 1);
  if (jump === "start") return clamp(Math.floor(x * n + 1) / n, 0, 1);
  if (jump === "none") return clamp(Math.floor(x * n) / (n - 1), 0, 1);
  return clamp((Math.floor(x * n) + 1) / (n + 1), 0, 1);
};

const parseStepsArgs = (args: string): { n: number; jump: "start" | "end" | "none" | "both" } | null => {
  const parts = args.split(",").map((s) => s.trim());
  if (parts.length < 1 || parts.length > 2) return null;
  const nToken = parts[0]!;
  if (!/^\d+$/.test(nToken)) return null;
  const n = Number(nToken);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100_000) return null;
  let jump: "start" | "end" | "none" | "both" = "end";
  if (parts.length === 2) {
    const rawJump = parts[1]!.toLowerCase();
    const mapped = new Map<string, "start" | "end" | "none" | "both">([
      ["jump-end", "end"],
      ["end", "end"],
      ["jump-start", "start"],
      ["start", "start"],
      ["jump-none", "none"],
      ["none", "none"],
      ["jump-both", "both"],
      ["both", "both"],
    ]);
    const value = mapped.get(rawJump);
    if (!value) return null;
    jump = value;
  }
  if (jump === "none" && n < 2) return null;
  return { n, jump };
};

const parseLinearStopsArgs = (args: string): { values: number[]; positions: number[] } | null => {
  type Stop = { value: number; pos: number | null };
  const stops: Stop[] = [];
  for (const part of args.split(",")) {
    const tokens = part.trim().split(/\s+/);
    if (tokens.length < 1 || tokens.length > 2) return null;
    const value = parseNumberToken(tokens[0]!);
    if (value === null || Math.abs(value) > EASING_PARAM_LIMIT) return null;
    let pos: number | null = null;
    if (tokens.length === 2) {
      const match = PERCENT_RE.exec(tokens[1]!);
      if (!match) return null;
      const p = Number(match[1]);
      if (!Number.isFinite(p) || p < 0 || p > 100) return null;
      pos = p;
    }
    stops.push({ value, pos });
  }
  if (stops.length < 1 || stops.length > 256) return null;
  let prevKnown = -Infinity;
  for (const stop of stops) {
    if (stop.pos !== null) {
      if (stop.pos < prevKnown) return null;
      prevKnown = stop.pos;
    }
  }
  if (stops.length === 1) {
    stops[0]!.pos = stops[0]!.pos ?? 0;
  } else {
    if (stops[0]!.pos === null) stops[0]!.pos = 0;
    if (stops[stops.length - 1]!.pos === null) stops[stops.length - 1]!.pos = 100;
    for (let i = 1; i < stops.length - 1; i++) {
      if (stops[i]!.pos !== null) continue;
      let left = i - 1;
      while (left >= 0 && stops[left]!.pos === null) left--;
      let right = i + 1;
      while (right < stops.length && stops[right]!.pos === null) right++;
      const lp = stops[left]!.pos!;
      const rp = stops[right]!.pos!;
      stops[i]!.pos = lp + ((rp - lp) * (i - left)) / (right - left);
    }
  }
  return {
    values: stops.map((s) => s.value),
    positions: stops.map((s) => s.pos! / 100),
  };
};

const linearStopsFn = (values: number[], positions: number[]): EasingFn => (t) => {
  const x = clamp(t, 0, 1);
  if (positions.length === 1) return values[0]!;
  if (x <= positions[0]!) return values[0]!;
  if (x >= positions[positions.length - 1]!) return values[values.length - 1]!;
  for (let i = 0; i < positions.length - 1; i++) {
    const a = positions[i]!;
    const b = positions[i + 1]!;
    if (x <= b) {
      if (b <= a) return values[i + 1]!;
      const f = (x - a) / (b - a);
      return values[i]! + (values[i + 1]! - values[i]!) * f;
    }
  }
  return values[values.length - 1]!;
};

const parseSpringArgs = (args: string): { k: number; w: number } | null => {
  const tokens = args.split(",").map((s) => s.trim());
  if (tokens.length !== 2 || tokens.some((tok) => !tok)) return null;
  const k = parseNumberToken(tokens[0]!);
  const w = parseNumberToken(tokens[1]!);
  if (k === null || w === null || k < 0 || w < 0) return null;
  if (k > EASING_PARAM_LIMIT || w > EASING_PARAM_LIMIT) return null;
  return { k, w };
};

const springFn = (k: number, w: number): EasingFn => (t) => {
  const x = clamp(t, 0, 1);
  return 1 - Math.exp(-k * x) * Math.cos(w * x);
};

const inOutFrom = (inFn: EasingFn): EasingFn => (t) =>
  t < 0.5 ? inFn(t * 2) / 2 : 1 - inFn(2 - t * 2) / 2;

const bounceOutFn: EasingFn = (t) => {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) return n1 * t * t;
  if (t < 2 / d1) {
    const x = t - 1.5 / d1;
    return n1 * x * x + 0.75;
  }
  if (t < 2.5 / d1) {
    const x = t - 2.25 / d1;
    return n1 * x * x + 0.9375;
  }
  const x = t - 2.625 / d1;
  return n1 * x * x + 0.984375;
};

interface ParsedGsapToken {
  family: string;
  dir: "in" | "out" | "inOut";
  exponent: number;
  params: number[];
  canonical: string;
  fn: EasingFn;
}

const buildGsapFn = (
  base: string,
  exponent: number,
  dir: "in" | "out" | "inOut",
  params: number[],
): EasingFn => {
  if (base === "power") {
    // GSAP Power0..4 map to linear, Quad(2), Cubic(3), Quart(4), Quint(5).
    const p = exponent + 1;
    const inFn: EasingFn = (t) => Math.pow(t, p);
    if (dir === "in") return inFn;
    if (dir === "out") return (t) => 1 - Math.pow(1 - t, p);
    return inOutFrom(inFn);
  }
  if (base === "sine") {
    if (dir === "in") return (t) => 1 - Math.cos((t * Math.PI) / 2);
    if (dir === "out") return (t) => Math.sin((t * Math.PI) / 2);
    return (t) => -(Math.cos(Math.PI * t) - 1) / 2;
  }
  if (base === "expo") {
    const inFn: EasingFn = (t) => (t <= 0 ? 0 : Math.pow(2, 10 * t - 10));
    if (dir === "in") return inFn;
    if (dir === "out") return (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
    return inOutFrom(inFn);
  }
  if (base === "circ") {
    const inFn: EasingFn = (t) => 1 - Math.sqrt(Math.max(0, 1 - t * t));
    if (dir === "in") return inFn;
    if (dir === "out") return (t) => Math.sqrt(Math.max(0, 1 - (t - 1) * (t - 1)));
    return inOutFrom(inFn);
  }
  if (base === "back") {
    const s = params[0] ?? 1.70158;
    const outFn: EasingFn = (t) => {
      if (t === 0) return 0;
      const x = t - 1;
      return x * x * ((s + 1) * x + s) + 1;
    };
    const inFn: EasingFn = (t) => 1 - outFn(1 - t);
    if (dir === "in") return inFn;
    if (dir === "out") return outFn;
    return inOutFrom(inFn);
  }
  if (base === "elastic") {
    const hasAmplitude = params.length >= 1;
    const hasPeriod = params.length >= 2;
    const amplitudeArg = hasAmplitude ? params[0]! : undefined;
    const periodArg = hasPeriod ? params[1]! : undefined;
    // Mirrors GSAP _configElastic: inOut has a 0.45 default period, and
    // amplitudes below 1 normalize p1 to 1 while scaling the period.
    const p1 = amplitudeArg !== undefined && amplitudeArg >= 1 ? amplitudeArg : 1;
    const defaultPeriod = dir === "inOut" ? 0.45 : 0.3;
    const periodInput = periodArg || defaultPeriod;
    const amplitudeDivisor = amplitudeArg !== undefined && amplitudeArg < 1 ? amplitudeArg : 1;
    const periodBase = periodInput / amplitudeDivisor;
    const p3 = (periodBase / (2 * Math.PI)) * (Math.asin(1 / p1) || 0);
    // GSAP computes p3 from periodBase, then uses 2PI / periodBase as frequency.
    const frequency = (2 * Math.PI) / periodBase;
    const outFn: EasingFn = (t) => {
      if (t === 1) return 1;
      return p1 * Math.pow(2, -10 * t) * Math.sin((t - p3) * frequency) + 1;
    };
    const inFn: EasingFn = (t) => 1 - outFn(1 - t);
    if (dir === "in") return inFn;
    if (dir === "out") return outFn;
    return inOutFrom(inFn);
  }
  if (base === "bounce") {
    const inFn: EasingFn = (t) => 1 - bounceOutFn(1 - t);
    if (dir === "in") return inFn;
    if (dir === "out") return bounceOutFn;
    return inOutFrom(inFn);
  }
  return (t) => clamp(t, 0, 1);
};

const parseGsapToken = (raw: string): ParsedGsapToken | null => {
  const match =
    /^(power([1-4])|sine|expo|circ|back|elastic|bounce)\.(inout|in|out)(?:\(([^)]*)\))?$/i.exec(raw.trim());
  if (!match) return null;
  const family = match[1]!.toLowerCase();
  const base = family.startsWith("power") ? "power" : family;
  const exponent = match[2] ? Number(match[2]) : 0;
  const dirToken = match[3]!.toLowerCase();
  const dir: "in" | "out" | "inOut" = dirToken === "inout" ? "inOut" : (dirToken as "in" | "out");
  const params: number[] = [];
  if (match[4] !== undefined) {
    const argText = match[4].trim();
    if (!argText) return null;
    const tokens = argText.split(",");
    if (tokens.length > 2) return null;
    for (const token of tokens) {
      const num = parseNumberToken(token);
      if (num === null || Math.abs(num) > EASING_PARAM_LIMIT) return null;
      params.push(num);
    }
    if (base === "back" && params.length > 1) return null;
    if (base === "elastic") {
      if (params.length >= 1 && params[0]! <= 0) return null;
      if (params.length === 2 && params[1]! <= 0) return null;
    }
    if (base !== "back" && base !== "elastic" && params.length > 0) return null;
  }
  const canonical = `${family}.${dir}${params.length ? `(${params.map((n) => fmtNum(n, 6)).join(", ")})` : ""}`;
  const fn = buildGsapFn(base, exponent, dir, params);
  return { family, dir, exponent, params, canonical, fn };
};

const CSS_KEYWORD_BEZIER = new Map<string, [number, number, number, number]>([
  ["ease", [0.25, 0.1, 0.25, 1]],
  ["ease-in", [0.42, 0, 1, 1]],
  ["ease-out", [0, 0, 0.58, 1]],
  ["ease-in-out", [0.42, 0, 0.58, 1]],
]);

interface ParsedEasing {
  fn: EasingFn;
  gsap: ParsedGsapToken | null;
}

const buildEasing = (spec: string): ParsedEasing | null => {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "linear") return { fn: (t) => clamp(t, 0, 1), gsap: null };
  if (lower === "step-start") return { fn: stepsFn(1, "start"), gsap: null };
  if (lower === "step-end") return { fn: stepsFn(1, "end"), gsap: null };
  const keyword = CSS_KEYWORD_BEZIER.get(lower);
  if (keyword) return { fn: cubicBezierFn(...keyword), gsap: null };

  const cbMatch = /^cubic-bezier\(\s*([^)]*)\)$/i.exec(trimmed);
  if (cbMatch) {
    const args = parseCubicBezierArgs(cbMatch[1]!);
    if (!args) return null;
    return { fn: cubicBezierFn(...args), gsap: null };
  }
  const stepsMatch = /^steps\(\s*([^)]*)\)$/i.exec(trimmed);
  if (stepsMatch) {
    const parsed = parseStepsArgs(stepsMatch[1]!);
    if (!parsed) return null;
    return { fn: stepsFn(parsed.n, parsed.jump), gsap: null };
  }
  const linearMatch = /^linear\(\s*([^)]*)\)$/i.exec(trimmed);
  if (linearMatch) {
    const parsed = parseLinearStopsArgs(linearMatch[1]!);
    if (!parsed) return null;
    return { fn: linearStopsFn(parsed.values, parsed.positions), gsap: null };
  }
  const springMatch = /^spring\(\s*([^)]*)\)$/i.exec(trimmed);
  if (springMatch) {
    const parsed = parseSpringArgs(springMatch[1]!);
    if (!parsed) return null;
    return { fn: springFn(parsed.k, parsed.w), gsap: null };
  }
  const gsap = parseGsapToken(trimmed);
  if (gsap) return { fn: gsap.fn, gsap };
  return null;
};

export function sampleEasing(spec: string, count: number = MOTION_CURVE_LIMITS.easingSamples): number[] | null {
  if (typeof spec !== "string") return null;
  const parsed = buildEasing(spec);
  if (!parsed) return null;
  const n =
    typeof count === "number" && Number.isFinite(count)
      ? Math.max(1, Math.min(1024, Math.floor(count)))
      : MOTION_CURVE_LIMITS.easingSamples;
  const sampleAt = (t: number): number | null => {
    const value = parsed.fn(t);
    if (!Number.isFinite(value)) return null;
    const bounded = clamp(value, -EASING_OUTPUT_LIMIT, EASING_OUTPUT_LIMIT);
    return Object.is(bounded, -0) ? 0 : bounded;
  };
  if (n === 1) {
    const single = sampleAt(0);
    return single === null ? null : [single];
  }
  const out: number[] = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const value = sampleAt(i / (n - 1));
    if (value === null) return null;
    out[i] = value;
  }
  return out;
}

const CSS_EASING_RE =
  /^(?:linear|ease|ease-in|ease-out|ease-in-out|step-start|step-end|cubic-bezier\([^)]*\)|steps\([^)]*\)|linear\([^)]*\))$/i;

const EXACT_PROVENANCE = new Set<MotionProvenance>(["runtime-api", "cdp", "gsap-registry"]);

export function normalizeEasingEvidence(raw: unknown, provenance: MotionProvenance): MotionEasingEvidence {
  const fallback: MotionEasingEvidence = { raw: null, normalized: null, source: "default", fitError: 0 };
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const clean = redactMotionStyle(trimmed, MOTION_EVIDENCE_LIMITS.maxValueChars).trim();
  if (!clean) return fallback;
  const lower = clean.toLowerCase();
  if (lower === "none") {
    return { raw: clean, normalized: "none", source: "none", fitError: 0 };
  }
  if (!EXACT_PROVENANCE.has(provenance)) {
    return { raw: clean, normalized: null, source: "unknown", fitError: null };
  }
  const gsap = parseGsapToken(clean);
  if (gsap) {
    return { raw: clean, normalized: gsap.canonical, source: "exact", fitError: 0 };
  }
  if (CSS_EASING_RE.test(clean) && buildEasing(clean)) {
    return { raw: clean, normalized: clean, source: "exact", fitError: 0 };
  }
  return { raw: clean, normalized: null, source: "unknown", fitError: null };
}

// ---------------------------------------------------------------------------
// Easing curve fitting
// ---------------------------------------------------------------------------

// Control points mirror the public easing presets in motion-synthesis.ts plus
// a few extra common curves. Order is fixed for deterministic tie-breaking.
const CUBIC_SEEDS: [number, number, number, number][] = [
  [0.25, 0.1, 0.25, 1],
  [0.42, 0, 1, 1],
  [0, 0, 0.58, 1],
  [0.42, 0, 0.58, 1],
  [0, 0, 0.2, 1],
  [0.4, 0, 0.2, 1],
  [0.2, 0, 0, 1],
  [0.55, 0.06, 0.68, 0.19],
  [0.55, 0, 1, 0.45],
  [0.32, 0, 0.67, 0],
  [0.17, 0.67, 0.12, 0.99],
  [0.83, 0, 0.17, 1],
  [0.16, 1, 0.3, 1],
  [0.33, 0, 0.2, 1],
  [0.33, 1, 0.68, 1],
  [0.65, 0, 0.35, 1],
  [0.11, 0, 0.5, 0],
  [0.39, 0.58, 0.57, 1],
  [0.95, 0.05, 0.795, 0.035],
  [0.45, 0, 0.55, 1],
  [0.25, 0, 0.25, 1],
  [0.2, 0.8, 0.2, 1],
  [0.6, 0, 0.4, 1],
  [0.4, 0, 0.6, 1],
  [0.87, 0, 0.13, 1],
  [0.34, 1.56, 0.64, 1],
];

const formatBezier = (b: [number, number, number, number]): string =>
  `cubic-bezier(${b.map((n) => fmtNum(n, 3)).join(", ")})`;

const GSAP_FIT_TOKENS: string[] = (() => {
  const out: string[] = [];
  for (const family of ["power1", "power2", "power3", "power4"]) {
    for (const dir of ["in", "out", "inOut"]) out.push(`${family}.${dir}`);
  }
  for (const family of ["sine", "expo", "circ", "back", "elastic", "bounce"]) {
    for (const dir of ["in", "out", "inOut"]) out.push(`${family}.${dir}`);
  }
  return out;
})();

const interpolateSamples = (points: { offset: number; value: number }[], x: number): number => {
  if (x <= points[0]!.offset) return points[0]!.value;
  const last = points[points.length - 1]!;
  if (x >= last.offset) return last.value;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (x <= b.offset) {
      const span = b.offset - a.offset;
      if (span <= 0) return b.value;
      const f = (x - a.offset) / span;
      return a.value + (b.value - a.value) * f;
    }
  }
  return last.value;
};

export function fitEasing(
  samples: NumericSample[],
  opts?: { maxRms?: number },
): MotionEasingEvidence {
  const unknown: MotionEasingEvidence = {
    raw: null,
    normalized: null,
    source: "unknown",
    fitError: null,
  };
  const maxRms =
    typeof opts?.maxRms === "number" && Number.isFinite(opts.maxRms) && opts.maxRms >= 0
      ? opts.maxRms
      : MOTION_CURVE_LIMITS.maxEasingFitRms;
  if (!Array.isArray(samples)) return unknown;

  const rawPoints: { offset: number; value: number }[] = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== "object") continue;
    const offset = sample.offset;
    const value = sample.value;
    if (typeof offset !== "number" || !Number.isFinite(offset)) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (Math.abs(offset) > 1e12 || Math.abs(value) > 1e12) continue;
    rawPoints.push({ offset, value });
  }
  if (rawPoints.length < 2) return unknown;
  rawPoints.sort((a, b) => a.offset - b.offset);

  const deduped: { offset: number; value: number }[] = [];
  for (const point of rawPoints) {
    const last = deduped.at(-1);
    if (last && last.offset === point.offset) {
      last.value = point.value;
    } else {
      deduped.push({ offset: point.offset, value: point.value });
    }
  }
  if (deduped.length < 2) return unknown;

  const minOffset = deduped[0]!.offset;
  const maxOffset = deduped[deduped.length - 1]!.offset;
  if (!(maxOffset > minOffset)) return unknown;
  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const point of deduped) {
    if (point.value < minValue) minValue = point.value;
    if (point.value > maxValue) maxValue = point.value;
  }
  const valueSpan = maxValue - minValue;
  if (!(valueSpan > 0)) return unknown;
  // Map progress onto 0..1 using the endpoints when they carry the curve, so
  // overshoot curves (back/elastic/spring) and decreasing channels keep their
  // shape; fall back to min/max when endpoints coincide.
  const endDiff = deduped[deduped.length - 1]!.value - deduped[0]!.value;
  const useEndpoints = Math.abs(endDiff) > valueSpan * 0.1;
  const valueBase = useEndpoints ? deduped[0]!.value : minValue;
  const valueScale = useEndpoints ? endDiff : valueSpan;

  const normalized = deduped.map((point) => ({
    offset: clamp((point.offset - minOffset) / (maxOffset - minOffset), 0, 1),
    value: (point.value - valueBase) / valueScale,
  }));

  const maxSamples = MOTION_CURVE_LIMITS.easingSamples;
  let evalPoints: { offset: number; value: number }[];
  if (normalized.length <= maxSamples) {
    evalPoints = normalized;
  } else {
    evalPoints = Array.from({ length: maxSamples }, (_, i) => {
      const t = i / (maxSamples - 1);
      return { offset: t, value: interpolateSamples(normalized, t) };
    });
  }

  const rmsOf = (fn: EasingFn): number => {
    let sum = 0;
    for (const point of evalPoints) {
      const diff = fn(point.offset) - point.value;
      sum += diff * diff;
    }
    return Math.sqrt(sum / evalPoints.length);
  };

  let bestRms = Infinity;
  let bestSpec: string | null = null;
  const isDone = (): boolean => bestSpec !== null && bestRms <= maxRms && bestRms <= 1e-12;
  const consider = (spec: string, fn: EasingFn): void => {
    const rms = rmsOf(fn);
    if (Number.isFinite(rms) && rms < bestRms) {
      bestRms = rms;
      bestSpec = spec;
    }
  };
  const fittedResult = (): MotionEasingEvidence => ({
    raw: null,
    normalized: bestSpec,
    source: "fitted",
    fitError: roundTo(bestRms, 6),
  });

  consider("none", (t) => clamp(t, 0, 1));
  if (isDone()) return fittedResult();

  const seenSeeds = new Set<string>();
  for (const seed of CUBIC_SEEDS) {
    const key = seed.join(",");
    if (seenSeeds.has(key)) continue;
    seenSeeds.add(key);
    let cur: [number, number, number, number] = [seed[0], seed[1], seed[2], seed[3]];
    let curFn = cubicBezierFn(cur[0], cur[1], cur[2], cur[3]);
    let curRms = rmsOf(curFn);
    consider(formatBezier(cur), curFn);
    if (isDone()) return fittedResult();

    for (let pass = 0; pass < 8; pass++) {
      let improved = false;
      for (let idx = 0; idx < 4; idx++) {
        for (const delta of [0.05, -0.05]) {
          const next: [number, number, number, number] = [cur[0], cur[1], cur[2], cur[3]];
          next[idx] = next[idx]! + delta;
          if (idx === 0 || idx === 2) next[idx] = clamp(next[idx]!, 0, 1);
          else next[idx] = clamp(next[idx]!, -2, 3);
          if (next[idx] === cur[idx]) continue;
          const nextFn = cubicBezierFn(next[0], next[1], next[2], next[3]);
          const nextRms = rmsOf(nextFn);
          if (nextRms < curRms) {
            cur = next;
            curFn = nextFn;
            curRms = nextRms;
            improved = true;
            consider(formatBezier(cur), curFn);
            if (isDone()) return fittedResult();
            break;
          }
        }
      }
      if (!improved) break;
    }
  }

  for (const token of GSAP_FIT_TOKENS) {
    const parsed = parseGsapToken(token);
    if (!parsed) continue;
    consider(parsed.canonical, parsed.fn);
    if (isDone()) return fittedResult();
  }

  const stopValues: number[] = [];
  for (let i = 0; i < 8; i++) stopValues.push(interpolateSamples(normalized, i / 7));
  const linearSpec = `linear(${stopValues.map((v) => fmtNum(v, 4)).join(", ")})`;
  const linearParsed = buildEasing(linearSpec);
  if (linearParsed) {
    consider(linearSpec, linearParsed.fn);
    if (isDone()) return fittedResult();
  }

  for (const k of [2, 4, 6, 8, 10]) {
    for (const w of [2, 4, 6, 8, 10]) {
      const spec = `spring(${fmtNum(k, 2)}, ${fmtNum(w, 2)})`;
      consider(spec, springFn(k, w));
      if (isDone()) return fittedResult();
    }
  }

  if (bestSpec !== null && Number.isFinite(bestRms) && bestRms <= maxRms) {
    return fittedResult();
  }
  return unknown;
}
