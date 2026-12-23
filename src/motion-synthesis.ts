// Pure, deterministic synthesis of captured CSS keyframe snapshots into
// runnable GSAP + ScrollTrigger timelines. Shared by motion-skeletons.ts and
// gsap-stub.ts; never touches the DOM, never throws.

import { sampleEndpointPreserving } from "./motion-evidence.js";
import type {
  MotionEasingEvidence,
  MotionGapCode,
  MotionMechanism,
  MotionPropertyChannel,
  MotionSnap,
  MotionVisualTrack,
} from "./motion-evidence.js";

// ---------------------------------------------------------------------------
// easing normalization (moved from gsap-stub, re-exported there)
// ---------------------------------------------------------------------------

// cubic-bezier(x1,y1,x2,y2) -> nearest gsap token. Values mirror public easings
// docs (css keywords, material curves, common pen presets). Keys are looked up
// after 1-decimal rounding, so float noise like 0.3000000001 still hits.
const BEZIER_TABLE: [number[], string][] = [
  [[0.25, 0.1, 0.25, 1], "power2.out"], // css "ease"
  [[0.42, 0, 1, 1], "power2.in"], // css "ease-in"
  [[0, 0, 0.58, 1], "power2.out"], // css "ease-out"
  [[0.42, 0, 0.58, 1], "power2.inOut"], // css "ease-in-out"
  [[0, 0, 0.2, 1], "power3.out"], // material standard
  [[0.4, 0, 0.2, 1], "power3.out"], // material standard curve
  [[0.2, 0, 0, 1], "power3.out"], // decelerate
  [[0.55, 0.06, 0.68, 0.19], "power2.in"], // cubic ease-in
  [[0.55, 0, 1, 0.45], "power3.inOut"], // cubic ease-in-out
  [[0.32, 0, 0.67, 0], "power2.in"],
  [[0.17, 0.67, 0.12, 0.99], "expo.out"],
  [[0.83, 0, 0.17, 1], "power4.inOut"],
  [[0.16, 1, 0.3, 1], "power4.out"], // modern "easeOutExpo"
  [[0.33, 0, 0.2, 1], "power3.out"],
  [[0.33, 1, 0.68, 1], "power2.out"],
  [[0.65, 0, 0.35, 1], "power3.inOut"],
  [[0.11, 0, 0.5, 0], "power3.in"],
  [[0.39, 0.58, 0.57, 1], "sine.out"],
  [[0.95, 0.05, 0.795, 0.035], "expo.in"],
  [[0.45, 0, 0.55, 1], "power2.inOut"], // symmetric smooth
]; // 20 rows cap

const GSAP_TOKEN_RE = /^(power|back|elastic|bounce|circ|expo|sine)([1-4])?\.(in|out|inout)(\([-\d.]+\))?$/;
const FALLBACK_EASE = "power2.out";

const keyOf = (b: number[]) => b.map((n) => Math.round(n * 10) / 10).join(",");
const BEZIER_MAP = new Map(BEZIER_TABLE.map(([b, token]) => [keyOf(b), token]));

/** Normalize any census easing string to a gsap token (never throws). */
export function normalizeEase(raw: unknown): string {
  const s = String(raw ?? "").replace(/\s+/g, "").toLowerCase();
  if (!s) return FALLBACK_EASE;
  const nums = s.match(/^cubic-bezier\(([^)]+)\)$/);
  if (nums) {
    const b = nums[1].split(",").map(Number);
    if (b.length !== 4 || !b.every(Number.isFinite)) return FALLBACK_EASE;
    const exact = BEZIER_MAP.get(keyOf(b));
    if (exact) return exact;
    // nearest row by squared distance across all four control values
    let best = FALLBACK_EASE;
    let bestD = Infinity;
    for (const [b2, token] of BEZIER_TABLE) {
      const d = (b[0] - b2[0]) ** 2 + (b[1] - b2[1]) ** 2 + (b[2] - b2[2]) ** 2 + (b[3] - b2[3]) ** 2;
      if (d < bestD) {
        bestD = d;
        best = token;
      }
    }
    return best;
  }
  if (GSAP_TOKEN_RE.test(s)) return s.replace(/\.inout$/, ".inOut"); // restore camelCase
  return FALLBACK_EASE;
}

// ---------------------------------------------------------------------------
// CSS style snapshot -> GSAP vars
// ---------------------------------------------------------------------------

export type GsapScalar = string | number;
export type GsapVars = Record<string, GsapScalar | Record<string, GsapScalar>>;

export interface SynthesizeKeyframe {
  progress: number;
  styles: Record<string, string>;
}

export interface SynthesizeTriggerInput {
  selector: string;
  start?: number | null;
  end?: number | null;
  scrub?: boolean;
  pin?: boolean;
  durationMs?: number | null;
  ease?: string | null;
  keyframes?: SynthesizeKeyframe[];
  motionKind?: "scrub" | "enter" | "census";
  scrollMode?: "document" | "element";
  scrollRoot?: string;
  scrollTriggerSelector?: string;
  channels?: MotionPropertyChannel[];
  mechanism?: MotionMechanism;
  timelineId?: string;
  timelinePositionMs?: number | null;
  staggerGroup?: string;
  staggerIndex?: number;
  staggerMs?: number | null;
  snap?: MotionSnap | null;
  pinSpacingPx?: number | null;
  easeEvidence?: MotionEasingEvidence;
  gaps?: MotionGapCode[];
  visualTracks?: MotionVisualTrack[];
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const NUM_LIMIT = 1e9;
const MAX_SCROLL_ROOT_CHARS = 200;

const roundNumber = (v: number, digits = 4): number => {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
};

const safeNumber = (v: number, digits = 4): number =>
  roundNumber(Math.max(-NUM_LIMIT, Math.min(NUM_LIMIT, v)), digits);

/** JSON/JS string literal with "<" and line separators neutralized for inline code. */
export const jsString = (value: unknown): string =>
  JSON.stringify(String(value))
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

const camelCase = (prop: string): string => prop.replace(/-+([A-Za-z0-9])/g, (_, ch: string) => ch.toUpperCase());

const IDENTITY_TRANSFORM: GsapVars = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 };

// 2D matrix -> GSAP's rotate * skewX * scale decomposition. Determinant sign
// picks signed scaleY (so flips stay exact). With scale * skewX order,
// tan(skewX) = (a*c + b*d) / (scaleX * scaleY) = (a*c + b*d) / det; using
// atan (not atan2) keeps the angle range (-90, 90) and avoids a spurious 180°
// skew when scaleY is negative and the shear is zero.
const decompose2d = (a: number, b: number, c: number, d: number, e: number, f: number): GsapVars => {
  const scaleX = Math.hypot(a, b);
  let scaleY: number;
  let skewDeg = 0;
  if (scaleX > 0) {
    const det = a * d - b * c;
    scaleY = det / scaleX;
    if (det !== 0) {
      skewDeg = (Math.atan((a * c + b * d) / det) * 180) / Math.PI;
    }
  } else {
    scaleY = Math.hypot(c, d);
  }
  const vars: GsapVars = {
    x: safeNumber(e),
    y: safeNumber(f),
    scaleX: safeNumber(scaleX),
    scaleY: safeNumber(scaleY),
    rotation: safeNumber((Math.atan2(b, a) * 180) / Math.PI),
  };
  const skewX = safeNumber(skewDeg);
  if (skewX !== 0) vars.skewX = skewX;
  return vars;
};

const parseLengthPx = (raw: string): number | null => {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px)?$/i.exec(raw.trim());
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
};
const parseUnitlessNumber = (raw: string): number | null => {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i.exec(raw.trim());
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
};
const parseAngleDeg = (raw: string): number | null => {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|turn|grad)?$/i.exec(
    raw.trim(),
  );
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return null;
  const unit = (match[2] || "deg").toLowerCase();
  if (unit === "rad") return (n * 180) / Math.PI;
  if (unit === "turn") return n * 360;
  if (unit === "grad") return n * 0.9;
  return n;
};
const multiplyAffine2d = (m: number[], f: number[]): number[] => [
  m[0]! * f[0]! + m[2]! * f[1]!,
  m[1]! * f[0]! + m[3]! * f[1]!,
  m[0]! * f[2]! + m[2]! * f[3]!,
  m[1]! * f[2]! + m[3]! * f[3]!,
  m[0]! * f[4]! + m[2]! * f[5]! + m[4]!,
  m[1]! * f[4]! + m[3]! * f[5]! + m[5]!,
];
// Parses common 2D CSS transform function lists into a single affine matrix,
// then reuses decompose2d so WAAPI string keyframes yield numeric transform
// channels. Unknown/3D functions return null and stay verbatim.
const parseTransformFunctionList = (raw: string): GsapVars | null => {
  const source = raw.trim();
  let composed = [1, 0, 0, 1, 0, 0];
  let index = 0;
  let count = 0;
  while (index < source.length) {
    while (index < source.length && /\s/.test(source.charAt(index))) index++;
    if (index >= source.length) break;
    const nameMatch = /^([A-Za-z][A-Za-z0-9]*)\(/.exec(source.slice(index));
    if (!nameMatch) return null;
    const name = nameMatch[1]!.toLowerCase();
    const open = index + nameMatch[0].length;
    const close = source.indexOf(")", open);
    if (close === -1) return null;
    const argText = source.slice(open, close);
    if (argText.indexOf("(") !== -1) return null;
    const args = argText.trim() === "" ? [] : argText.split(",").map((s) => s.trim());
    if (args.length === 0 || args.some((arg) => !arg)) return null;
    let fn: number[] | null = null;
    if (name === "translate" || name === "translate3d") {
      if (name === "translate" ? args.length > 2 : args.length !== 3) return null;
      const tx = parseLengthPx(args[0]!);
      const ty = args.length > 1 ? parseLengthPx(args[1]!) : 0;
      const tz = args.length > 2 ? parseLengthPx(args[2]!) : 0;
      if (tx === null || ty === null || tz === null || Math.abs(tz) > 1e-9) return null;
      fn = [1, 0, 0, 1, tx, ty];
    } else if (name === "translatex" || name === "translatey") {
      if (args.length !== 1) return null;
      const value = parseLengthPx(args[0]!);
      if (value === null) return null;
      fn = name === "translatex" ? [1, 0, 0, 1, value, 0] : [1, 0, 0, 1, 0, value];
    } else if (name === "scale" || name === "scale3d") {
      if (name === "scale" ? args.length > 2 : args.length !== 3) return null;
      const sx = parseUnitlessNumber(args[0]!);
      const sy = args.length > 1 ? parseUnitlessNumber(args[1]!) : sx;
      const sz = args.length > 2 ? parseUnitlessNumber(args[2]!) : 1;
      if (sx === null || sy === null || sz === null || Math.abs(sz - 1) > 1e-9) return null;
      fn = [sx, 0, 0, sy, 0, 0];
    } else if (name === "scalex" || name === "scaley") {
      if (args.length !== 1) return null;
      const value = parseUnitlessNumber(args[0]!);
      if (value === null) return null;
      fn = name === "scalex" ? [value, 0, 0, 1, 0, 0] : [1, 0, 0, value, 0, 0];
    } else if (name === "rotate" || name === "rotatez") {
      if (args.length !== 1) return null;
      const angle = parseAngleDeg(args[0]!);
      if (angle === null) return null;
      const rad = (angle * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      fn = [cos, sin, -sin, cos, 0, 0];
    } else if (name === "skew" || name === "skewx" || name === "skewy") {
      if (name === "skew" ? args.length > 2 : args.length !== 1) return null;
      const ax = name === "skewy" ? 0 : parseAngleDeg(args[0]!);
      const ay =
        name === "skewy"
          ? parseAngleDeg(args[0]!)
          : args.length > 1
            ? parseAngleDeg(args[1]!)
            : 0;
      if (ax === null || ay === null) return null;
      fn = [
        1,
        Math.tan((ay * Math.PI) / 180),
        Math.tan((ax * Math.PI) / 180),
        1,
        0,
        0,
      ];
    }
    if (!fn) return null;
    composed = multiplyAffine2d(composed, fn);
    count++;
    index = close + 1;
  }
  if (count === 0) return null;
  return decompose2d(composed[0]!, composed[1]!, composed[2]!, composed[3]!, composed[4]!, composed[5]!);
};
const parseTransform = (raw: string): GsapVars | null => {
  const matrix = /^matrix\(([^)]*)\)$/i.exec(raw);
  if (matrix) {
    const n = matrix[1].split(",").map((s) => Number(s.trim()));
    if (n.length !== 6 || !n.every(Number.isFinite)) return null;
    const [a, b, c, d, e, f] = n as [number, number, number, number, number, number];
    return decompose2d(a, b, c, d, e, f);
  }
  const matrix3d = /^matrix3d\(([^)]*)\)$/i.exec(raw);
  if (matrix3d) {
    const n = matrix3d[1].split(",").map((s) => Number(s.trim()));
    if (n.length !== 16 || !n.every(Number.isFinite)) return null;
    // Only planar matrices (z = 0, no perspective/out-of-plane rotation,
    // scaleZ 1) can be projected to 2D without losing motion. Preserve genuine
    // 3D transforms verbatim so keyframes differing only in translateZ or 3D
    // rotation stay distinct instead of collapsing to identical GSAP vars.
    const eps = 1e-6;
    const planar =
      Math.abs(n[2]!) <= eps &&
      Math.abs(n[3]!) <= eps &&
      Math.abs(n[6]!) <= eps &&
      Math.abs(n[7]!) <= eps &&
      Math.abs(n[8]!) <= eps &&
      Math.abs(n[9]!) <= eps &&
      Math.abs(n[10]! - 1) <= eps &&
      Math.abs(n[11]!) <= eps &&
      Math.abs(n[14]!) <= eps &&
      Math.abs(n[15]! - 1) <= eps;
    if (!planar) return { transform: raw };
    return decompose2d(n[0]!, n[1]!, n[4]!, n[5]!, n[12]!, n[13]!);
  }
  return parseTransformFunctionList(raw);
};

/**
 * Convert one computed-style snapshot into GSAP vars. `matrix()`/`matrix3d()`
 * transforms become { x, y, scaleX, scaleY, rotation }; kebab CSS props become
 * camelCase; CSS custom properties go under `css`; empty/invalid entries are
 * dropped. Values stay strings except parsed transform numbers.
 */
export function stylesToGsapVars(styles: unknown): GsapVars {
  const out: GsapVars = {};
  const css: Record<string, GsapScalar> = {};
  let hasCss = false;
  const row = asRecord(styles);
  if (!row) return out;
  for (const [rawKey, rawVal] of Object.entries(row)) {
    const prop = rawKey.trim();
    if (!prop) continue;
    let value: string;
    if (typeof rawVal === "string") value = rawVal.trim();
    else if (typeof rawVal === "number" && Number.isFinite(rawVal)) value = String(rawVal);
    else continue;
    if (!value) continue;
    if (prop.toLowerCase() === "transform") {
      if (value.toLowerCase() === "none") {
        // Identity vars keep reveal reset frames and none->translate tracks usable.
        for (const [k, v] of Object.entries(IDENTITY_TRANSFORM)) out[k] = v;
        continue;
      }
      const parsed = parseTransform(value);
      if (parsed) {
        for (const [k, v] of Object.entries(parsed)) out[k] = v;
        continue;
      }
      if (/^matrix(?:3d)?\(/i.test(value)) continue; // malformed matrix: skip, never emit raw
      out.transform = value;
      continue;
    }
    if (prop.startsWith("--")) {
      css[prop] = value;
      hasCss = true;
      continue;
    }
    const key = camelCase(prop.startsWith("-") ? prop.slice(1) : prop);
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) || key === "css") continue;
    out[key] = value;
  }
  if (hasCss) out.css = css;
  return out;
}

const formatVars = (vars: Record<string, unknown>): string => {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(vars)) {
    const k = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : jsString(key);
    if (typeof value === "number") {
      if (!Number.isFinite(value)) continue;
      parts.push(`${k}: ${safeNumber(value)}`);
    } else if (typeof value === "string") {
      if (!value) continue;
      parts.push(`${k}: ${jsString(value)}`);
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const nested = formatVars(value as Record<string, unknown>);
      if (nested === "{}") continue;
      parts.push(`${k}: ${nested}`);
    }
  }
  return parts.length ? `{ ${parts.join(", ")} }` : "{}";
};

const scrollPosition = (value: number | null | undefined, fallback: string): string => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return String(roundNumber(Math.max(0, Math.min(NUM_LIMIT, value)), 2));
};

const scrollTriggerSelectorOf = (trigger: SynthesizeTriggerInput): string => {
  const raw =
    typeof trigger.scrollTriggerSelector === "string" ? trigger.scrollTriggerSelector.trim() : "";
  return raw || trigger.selector.trim();
};

/**
 * Generate a runnable GSAP timeline for a trigger carrying >=2 usable
 * keyframes. Returns null when there is nothing to synthesize (no keyframes or
 * fewer than two non-empty snapshots), so callers keep their TODO/placeholder.
 */
export function synthesizeTimelineCode(trigger: SynthesizeTriggerInput, indent = ""): string | null {
  if (!trigger || typeof trigger.selector !== "string") return null;
  const selector = trigger.selector.trim();
  if (!selector) return null;
  // Legacy triggers (no channels/timeline/evidence fields) keep byte-identical output.
  if (hasEnrichedTriggerFields(trigger)) {
    return synthesizeEnrichedTimelineCode(trigger, selector, indent);
  }
  const rawKeyframes = Array.isArray(trigger.keyframes) ? trigger.keyframes : [];
  if (rawKeyframes.length < 2) return null;
  const frames = rawKeyframes
    .map((kf, index) => {
      const row = asRecord(kf);
      if (!row) return null;
      const progress =
        typeof row.progress === "number" && Number.isFinite(row.progress)
          ? Math.min(1, Math.max(0, row.progress))
          : null;
      const vars = stylesToGsapVars(row.styles);
      if (progress === null || Object.keys(vars).length === 0) return null;
      return { progress, vars, index };
    })
    .filter((f): f is { progress: number; vars: GsapVars; index: number } => f !== null)
    .sort((a, b) => a.progress - b.progress || a.index - b.index);
  if (frames.length < 2) return null;

  const scrub = trigger.motionKind === "scrub" ? true : trigger.motionKind === "enter" ? false : trigger.scrub === true;
  const pin = trigger.pin === true;
  const sel = jsString(selector);
  const elementMode = trigger.scrollMode === "element" || (trigger.motionKind as unknown) === "element";
  const rawScrollRoot =
    elementMode && typeof trigger.scrollRoot === "string" ? trigger.scrollRoot.trim() : "";
  const rootSegments = rawScrollRoot.split(">");
  const structuralLike =
    rawScrollRoot.includes(">") && rootSegments.every((segment) => /^[a-z][a-z0-9-]*/i.test(segment));
  const scrollRootValid =
    rawScrollRoot.length > 0 &&
    rawScrollRoot.length <= MAX_SCROLL_ROOT_CHARS &&
    (!structuralLike ||
      rootSegments.every((segment) => /^[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?$/i.test(segment)));
  const scrollRoot = scrollRootValid ? rawScrollRoot : "";
  // Clamp to the emitted ScrollTrigger range before comparing, so negative or
  // >NUM_LIMIT bounds cannot collapse into an equal (zero-length) range.
  const clampScroll = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value)
      ? roundNumber(Math.max(0, Math.min(NUM_LIMIT, value)), 2)
      : null;
  const clampedStart = clampScroll(trigger.start);
  const clampedEnd = clampScroll(trigger.end);
  const start = scrollPosition(clampedStart, jsString("top 85%"));
  const end = scrollPosition(clampedEnd, jsString("bottom top"));
  // Observed enter tracks share startPx===endPx at the first changed scroll
  // sample; a zero-length ScrollTrigger range would never fire reliably.
  const endValue =
    clampedStart === null || clampedEnd === null || clampedEnd <= clampedStart
      ? jsString("bottom top")
      : end;
  const st = [
    `trigger: ${jsString(scrollTriggerSelectorOf(trigger))}`,
    `start: ${start}`,
    `end: ${endValue}`,
    ...(scrub ? ["scrub: true"] : [`toggleActions: ${jsString("play none none reverse")}`]),
    ...(pin ? ["pin: true"] : []),
    // Guarded lookup: missing/invalid root falls back to window instead of GSAP throwing.
    ...(scrollRoot
      ? [
          `...(function () { try { const scroller = document.querySelector(${jsString(scrollRoot)}); return scroller ? { scroller } : {}; } catch (e) { return {}; } })()`,
        ]
      : []),
  ];
  const lines: string[] = [`${indent}gsap.timeline({`];
  if (scrub) lines.push(`${indent}  defaults: { ease: "none" },`);
  lines.push(`${indent}  scrollTrigger: {`);
  for (const line of st) lines.push(`${indent}    ${line},`);
  lines.push(`${indent}  },`);
  lines.push(`${indent}})`);

  if (scrub) {
    const count = frames.length;
    const rawDeltas: number[] = [];
    for (let i = 1; i < count; i++) rawDeltas.push((frames[i]?.progress ?? 0) - (frames[i - 1]?.progress ?? 0));
    const equal = !rawDeltas.some((d) => d > 0);
    let at = 0;
    let emitted = 0;
    for (let i = 0; i < count - 1; i++) {
      const delta = equal ? 1 / (count - 1) : (rawDeltas[i] ?? 0);
      if (!(delta > 0)) continue;
      const duration = Math.max(0.0001, roundNumber(delta, 4));
      const toVars = { ...(frames[i + 1]?.vars ?? {}), duration, ease: "none" };
      const fromVars = frames[i]?.vars ?? {};
      const call =
        emitted === 0
          ? `.fromTo(${sel}, ${formatVars(fromVars)}, ${formatVars(toVars)}, ${safeNumber(at)})`
          : `.to(${sel}, ${formatVars(toVars)}, ${safeNumber(at)})`;
      lines.push(`${indent}  ${call}`);
      at = roundNumber(at + duration, 4);
      emitted += 1;
    }
    if (emitted === 0) return null;
  } else {
    const rawMs = trigger.durationMs;
    const duration =
      typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0
        ? roundNumber(Math.min(600, Math.max(0.001, rawMs / 1000)), 3)
        : 0.6;
    const fromVars = frames[0]?.vars ?? {};
    const toVars = { ...(frames[frames.length - 1]?.vars ?? {}), duration, ease: normalizeEase(trigger.ease) };
    lines.push(`${indent}  .fromTo(${sel}, ${formatVars(fromVars)}, ${formatVars(toVars)});`);
  }
  if (lines.length > 0 && !lines[lines.length - 1]?.endsWith(";")) {
    lines[lines.length - 1] = `${lines[lines.length - 1]};`;
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// evidence-backed easing and enriched synthesis
// ---------------------------------------------------------------------------

const GSAP_EASE_TOKEN_RE = /^(power[1-4]?|sine|expo|circ|back|elastic|bounce)\.(in|out|inout)(?:\(([^)]*)\))?$/i;

const normalizeGsapEaseToken = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = GSAP_EASE_TOKEN_RE.exec(trimmed.replace(/\s+/g, ""));
  if (!match) return null;
  const family = match[1]!.toLowerCase();
  const dir = match[2]!.toLowerCase() === "inout" ? "inOut" : match[2]!.toLowerCase();
  let params = "";
  if (match[3] !== undefined) {
    const tokens = match[3].split(",").map((token) => token.trim());
    if (tokens.length === 0 || tokens.length > 2) return null;
    const nums: number[] = [];
    for (const token of tokens) {
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) return null;
      const n = Number(token);
      if (!Number.isFinite(n)) return null;
      nums.push(n);
    }
    params = `(${nums.map((n) => String(roundNumber(n, 6))).join(", ")})`;
  }
  return `${family}.${dir}${params}`;
};

const parseCubicBezier = (raw: string): [number, number, number, number] | null => {
  const match = /^cubic-bezier\(([^)]+)\)$/i.exec(raw.replace(/\s+/g, ""));
  if (!match) return null;
  const parts = match[1]!.split(",");
  if (parts.length !== 4) return null;
  const nums = parts.map((part) =>
    /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(part) ? Number(part) : Number.NaN,
  );
  if (!nums.every((n) => Number.isFinite(n))) return null;
  const [x1, y1, x2, y2] = nums as [number, number, number, number];
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return null;
  return [x1, y1, x2, y2];
};

/**
 * Convert captured easing evidence into a safe GSAP ease token. Unsupported
 * CSS curves (linear(), steps(), spring() or unknown values) fall back to a
 * token with approximate=true rather than fabricating exact evidence.
 */
export function gsapEaseFromEvidence(
  evidence: MotionEasingEvidence | null | undefined,
): { ease: string; approximate: boolean } {
  if (!evidence || typeof evidence !== "object") return { ease: FALLBACK_EASE, approximate: true };
  const source = evidence.source;
  if (source === "none") return { ease: "none", approximate: false };
  const raw = typeof evidence.raw === "string" ? evidence.raw.trim() : "";
  const normalized = typeof evidence.normalized === "string" ? evidence.normalized.trim() : "";
  const value = normalized || raw;
  if (!value) return { ease: FALLBACK_EASE, approximate: true };
  if (source !== "exact" && source !== "fitted") return { ease: FALLBACK_EASE, approximate: true };
  const fittedApprox =
    source === "fitted" &&
    !(typeof evidence.fitError === "number" && Number.isFinite(evidence.fitError) && evidence.fitError <= 0.01);
  const directApprox = source === "fitted" ? fittedApprox : false;
  const compact = value.replace(/\s+/g, "").toLowerCase();
  if (compact === "none" || compact === "linear") return { ease: "none", approximate: directApprox };
  const token = normalizeGsapEaseToken(value);
  if (token) return { ease: token, approximate: directApprox };
  // CSS keywords and cubic-bezier curves are only approximated by a GSAP token.
  if (compact === "ease") return { ease: "power2.out", approximate: true };
  if (compact === "ease-in") return { ease: "power2.in", approximate: true };
  if (compact === "ease-out") return { ease: "power2.out", approximate: true };
  if (compact === "ease-in-out") return { ease: "power2.inOut", approximate: true };
  const bezier = parseCubicBezier(compact);
  if (bezier) {
    let exact: string | null = null;
    for (const [candidate, candidateToken] of BEZIER_TABLE) {
      if (candidate.every((value, index) => Math.abs(value - bezier[index]!) <= 1e-3)) {
        exact = candidateToken;
        break;
      }
    }
    if (exact) return { ease: exact, approximate: true };
    let best = FALLBACK_EASE;
    let bestD = Infinity;
    for (const [candidate, candidateToken] of BEZIER_TABLE) {
      const d =
        (bezier[0] - candidate[0]!) ** 2 +
        (bezier[1] - candidate[1]!) ** 2 +
        (bezier[2] - candidate[2]!) ** 2 +
        (bezier[3] - candidate[3]!) ** 2;
      if (d < bestD) {
        bestD = d;
        best = candidateToken;
      }
    }
    return { ease: best, approximate: true };
  }
  return { ease: FALLBACK_EASE, approximate: true };
}

interface ResolvedEaseInfo {
  ease: string;
  approximate: boolean;
  raw: string | null;
  sourceLabel: string;
}

interface ResolvedChannelFrame {
  offset: number;
  vars: GsapVars;
  easing?: string;
}

interface ResolvedChannel {
  property: string;
  provenance: string;
  frames: ResolvedChannelFrame[];
  segmentEases: ResolvedEaseInfo[];
  groupKey: string;
}

interface TweenChain {
  offsets: number[];
  frames: GsapVars[];
  eases: ResolvedEaseInfo[];
}

interface TweenPlan {
  lines: string[];
  approximateComments: string[];
  headerComments: string[];
  allLinear: boolean;
  hasTweens: boolean;
  scrub: boolean;
}

export const hasEnrichedTriggerFields = (trigger: SynthesizeTriggerInput): boolean => {
  if (Array.isArray(trigger.channels) && trigger.channels.length > 0) return true;
  if (trigger.easeEvidence !== undefined && trigger.easeEvidence !== null) return true;
  if (trigger.mechanism !== undefined && trigger.mechanism !== null) return true;
  if (typeof trigger.timelineId === "string" && trigger.timelineId.trim()) return true;
  if (typeof trigger.timelinePositionMs === "number" && Number.isFinite(trigger.timelinePositionMs)) return true;
  if (typeof trigger.staggerIndex === "number" && Number.isFinite(trigger.staggerIndex)) return true;
  if (typeof trigger.staggerMs === "number" && Number.isFinite(trigger.staggerMs)) return true;
  if (trigger.snap !== undefined && trigger.snap !== null) return true;
  if (typeof trigger.pinSpacingPx === "number" && Number.isFinite(trigger.pinSpacingPx)) return true;
  if (Array.isArray(trigger.gaps) && trigger.gaps.length > 0) return true;
  if (Array.isArray(trigger.visualTracks) && trigger.visualTracks.length > 0) return true;
  return false;
};

const sanitizeCommentText = (value: unknown, max = 80): string =>
  String(typeof value === "string" ? value : "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .slice(0, max);

const easingComment = (info: ResolvedEaseInfo): string | null => {
  if (!info.approximate) return null;
  const raw = info.raw ? sanitizeCommentText(info.raw) : "unmeasured easing";
  return `// unmeasured-easing: ${raw} approximated as ${info.ease}`;
};

const resolveTriggerEase = (trigger: SynthesizeTriggerInput, scrub: boolean): ResolvedEaseInfo => {
  if (trigger.easeEvidence && typeof trigger.easeEvidence === "object") {
    const ev = trigger.easeEvidence;
    const result = gsapEaseFromEvidence(ev);
    const raw =
      (typeof ev.normalized === "string" && ev.normalized.trim()) ||
      (typeof ev.raw === "string" && ev.raw.trim()) ||
      null;
    return { ...result, raw, sourceLabel: `evidence:${typeof ev.source === "string" ? ev.source : "unknown"}` };
  }
  if (typeof trigger.ease === "string" && trigger.ease.trim()) {
    const raw = trigger.ease.trim();
    const result = gsapEaseFromEvidence({ raw, normalized: raw, source: "exact", fitError: 0 });
    return { ...result, raw, sourceLabel: "trigger" };
  }
  if (scrub) return { ease: "none", approximate: false, raw: null, sourceLabel: "default" };
  return { ease: normalizeEase(trigger.ease), approximate: true, raw: null, sourceLabel: "default" };
};

const resolveRawChannelEase = (
  raw: string,
  provenance: string | undefined,
  fallback: ResolvedEaseInfo,
): ResolvedEaseInfo => {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const source =
    provenance === "observed-time-series" || provenance === "visual-inference" ? "fitted" : "exact";
  const result = gsapEaseFromEvidence({ raw: trimmed, normalized: trimmed, source, fitError: 0 });
  return { ...result, raw: trimmed, sourceLabel: `channel:${provenance ?? "unknown"}` };
};

const TRANSFORM_CHANNEL_KEYS: Record<string, string> = {
  "transform.x": "x",
  "transform.y": "y",
  "transform.z": "z",
  "transform.scaleX": "scaleX",
  "transform.scaleY": "scaleY",
  "transform.scale": "scale",
  "transform.rotate": "rotation",
  "transform.rotation": "rotation",
  "transform.skewX": "skewX",
  "transform.skewY": "skewY",
};

const cssChannelToGsapVars = (property: string, value: string | number): GsapVars => {
  const prop = property.trim();
  if (!prop) return {};
  const scalar = TRANSFORM_CHANNEL_KEYS[prop];
  if (scalar) {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return {};
      return { [scalar]: safeNumber(value) };
    }
    const text = value.trim();
    if (!text) return {};
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
      const n = Number(text);
      if (Number.isFinite(n)) return { [scalar]: safeNumber(n) };
    }
    return { [scalar]: text };
  }
  if (prop === "transform") {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return {};
      return stylesToGsapVars({ transform: String(value) });
    }
    return stylesToGsapVars({ transform: value });
  }
  if (typeof value === "number" && !Number.isFinite(value)) return {};
  return stylesToGsapVars({ [prop]: value });
};

const MAX_SYNTH_CHANNELS = 16;
const MAX_SYNTH_KEYFRAMES = 24;
const MAX_SYNTH_LEGACY_KEYFRAMES = 64;

const resolveChannels = (
  trigger: SynthesizeTriggerInput,
  triggerEase: ResolvedEaseInfo,
): { channels: ResolvedChannel[]; truncated: boolean } => {
  const allChannels = Array.isArray(trigger.channels) ? trigger.channels : [];
  let truncated = allChannels.length > MAX_SYNTH_CHANNELS;
  const selectedChannels =
    allChannels.length > MAX_SYNTH_CHANNELS
      ? sampleEndpointPreserving(allChannels, MAX_SYNTH_CHANNELS)
      : allChannels;
  const out: ResolvedChannel[] = [];
  for (const channel of selectedChannels) {
    if (!channel || typeof channel !== "object" || typeof channel.property !== "string") continue;
    const allFrames = Array.isArray(channel.keyframes) ? channel.keyframes : [];
    if (allFrames.length > MAX_SYNTH_KEYFRAMES) truncated = true;
    const rawFrames =
      allFrames.length > MAX_SYNTH_KEYFRAMES
        ? sampleEndpointPreserving(allFrames, MAX_SYNTH_KEYFRAMES)
        : allFrames;
    const byOffset = new Map<number, ResolvedChannelFrame>();
    for (const rawFrame of rawFrames) {
      if (!rawFrame || typeof rawFrame !== "object") continue;
      const offset =
        typeof rawFrame.offset === "number" && Number.isFinite(rawFrame.offset)
          ? Math.min(1, Math.max(0, rawFrame.offset))
          : null;
      if (offset === null) continue;
      const value = rawFrame.value;
      if (typeof value !== "number" && typeof value !== "string") continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      if (typeof value === "string" && !value.trim()) continue;
      const vars = cssChannelToGsapVars(channel.property, value);
      if (Object.keys(vars).length === 0) continue;
      const easing =
        typeof rawFrame.easing === "string" && rawFrame.easing.trim()
          ? rawFrame.easing.trim()
          : undefined;
      byOffset.set(offset, { offset, vars, ...(easing ? { easing } : {}) });
    }
    const frames = Array.from(byOffset.values()).sort((a, b) => a.offset - b.offset);
    if (frames.length < 2) continue;
    if (!((frames[frames.length - 1]?.offset ?? 0) > (frames[0]?.offset ?? 0))) continue;
    const lastEasing =
      frames
        .slice()
        .reverse()
        .find((frame) => frame.easing)?.easing ?? null;
    const provenance = typeof channel.provenance === "string" ? channel.provenance : "unknown";
    const segmentEases: ResolvedEaseInfo[] = [];
    if (lastEasing) {
      // Explicit channel easing governs its segment even when trigger easeEvidence exists.
      for (let i = 0; i < frames.length - 1; i++) {
        const raw = frames[i]?.easing ?? lastEasing;
        segmentEases.push(raw ? resolveRawChannelEase(raw, provenance, triggerEase) : triggerEase);
      }
    } else {
      for (let i = 0; i < frames.length - 1; i++) segmentEases.push(triggerEase);
    }
    const sourceLabel = segmentEases[0]?.sourceLabel ?? triggerEase.sourceLabel;
    const groupKey =
      `${segmentEases.map((info) => `${info.ease}:${info.approximate ? "approx" : "exact"}`).join(">")}|${sourceLabel}`;
    out.push({ property: channel.property, provenance, frames, segmentEases, groupKey });
  }
  return { channels: out, truncated };
};

const mergeVarsList = (list: GsapVars[]): GsapVars => {
  const merged: GsapVars = {};
  for (const vars of list) {
    for (const [key, value] of Object.entries(vars)) {
      if (key === "css" && typeof value === "object" && value !== null && !Array.isArray(value)) {
        const existing = merged.css;
        const existingCss =
          typeof existing === "object" && existing !== null && !Array.isArray(existing)
            ? (existing as Record<string, GsapScalar>)
            : {};
        merged.css = { ...existingCss, ...(value as Record<string, GsapScalar>) };
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
};

const buildChannelChains = (channels: ResolvedChannel[]): TweenChain[] => {
  const groups = new Map<string, ResolvedChannel[]>();
  for (const channel of channels) {
    const bucket = groups.get(channel.groupKey) ?? [];
    bucket.push(channel);
    groups.set(channel.groupKey, bucket);
  }
  const chains: TweenChain[] = [];
  for (const bucket of groups.values()) {
    const byOffsets = new Map<string, ResolvedChannel[]>();
    for (const channel of bucket) {
      const signature = channel.frames.map((frame) => frame.offset).join(",");
      const list = byOffsets.get(signature) ?? [];
      list.push(channel);
      byOffsets.set(signature, list);
    }
    for (const list of byOffsets.values()) {
      const first = list[0];
      if (!first) continue;
      const frames = first.frames.map((_, index) =>
        mergeVarsList(
          list.flatMap((channel) => {
            const frame = channel.frames[index];
            return frame ? [frame.vars] : [];
          }),
        ),
      );
      chains.push({
        offsets: first.frames.map((frame) => frame.offset),
        frames,
        eases: first.segmentEases,
      });
    }
  }
  return chains;
};

const chainFromLegacyKeyframes = (
  trigger: SynthesizeTriggerInput,
  triggerEase: ResolvedEaseInfo,
  scrub: boolean,
): { chain: TweenChain; truncated: boolean } | null => {
  const allKeyframes = Array.isArray(trigger.keyframes) ? trigger.keyframes : [];
  const truncated = allKeyframes.length > MAX_SYNTH_LEGACY_KEYFRAMES;
  const rawKeyframes =
    allKeyframes.length > MAX_SYNTH_LEGACY_KEYFRAMES
      ? sampleEndpointPreserving(allKeyframes, MAX_SYNTH_LEGACY_KEYFRAMES)
      : allKeyframes;
  if (rawKeyframes.length < 2) return null;
  const frames = rawKeyframes
    .map((kf, index) => {
      const row = asRecord(kf);
      if (!row) return null;
      const progress =
        typeof row.progress === "number" && Number.isFinite(row.progress)
          ? Math.min(1, Math.max(0, row.progress))
          : null;
      const vars = stylesToGsapVars(row.styles);
      if (progress === null || Object.keys(vars).length === 0) return null;
      return { progress, vars, index };
    })
    .filter((frame): frame is { progress: number; vars: GsapVars; index: number } => frame !== null)
    .sort((a, b) => a.progress - b.progress || a.index - b.index);
  if (frames.length < 2) return null;
  if (!scrub) {
    const first = frames[0]!;
    const last = frames[frames.length - 1]!;
    if (!(last.progress > first.progress)) return null;
    return {
      chain: {
        offsets: [first.progress, last.progress],
        frames: [first.vars, last.vars],
        eases: [triggerEase],
      },
      truncated,
    };
  }
  const unique = new Map<number, GsapVars>();
  for (const frame of frames) unique.set(frame.progress, frame.vars);
  const sorted = Array.from(unique.entries()).sort((a, b) => a[0] - b[0]);
  if (sorted.length < 2) return null;
  return {
    chain: {
      offsets: sorted.map(([offset]) => offset),
      frames: sorted.map(([, vars]) => vars),
      eases: sorted.slice(0, -1).map(() => triggerEase),
    },
    truncated,
  };
};

const clampNonNegative = (value: unknown, max = NUM_LIMIT): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(max, value);
};

const resolveBaseSeconds = (trigger: SynthesizeTriggerInput): number => {
  let ms = clampNonNegative(trigger.timelinePositionMs);
  const staggerIndex = clampNonNegative(trigger.staggerIndex, 1e6);
  const staggerMs = clampNonNegative(trigger.staggerMs);
  if (staggerIndex > 0 && staggerMs > 0) {
    const product = staggerIndex * staggerMs;
    const bounded = Number.isFinite(product) ? Math.min(NUM_LIMIT, product) : NUM_LIMIT;
    ms = Math.min(NUM_LIMIT, ms + bounded);
  }
  return roundNumber(Math.max(0, Math.min(NUM_LIMIT, ms)) / 1000, 4);
};

const resolveEnterDurationSeconds = (trigger: SynthesizeTriggerInput): number => {
  const rawMs = trigger.durationMs;
  return typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0
    ? roundNumber(Math.min(600, Math.max(0.001, rawMs / 1000)), 3)
    : 0.6;
};

const emitChainTweens = (
  chains: TweenChain[],
  selector: string,
  scrub: boolean,
  durationSec: number,
  baseSec: number,
  indent: string,
  triggerEase: ResolvedEaseInfo,
  scrubTimeScale: number = 1,
  explicitPosition: boolean = false,
): TweenPlan => {
  const lines: string[] = [];
  const commentSet = new Set<string>();
  const addComment = (info: ResolvedEaseInfo | undefined): void => {
    if (!info?.approximate) return;
    const comment = easingComment(info);
    if (comment) commentSet.add(comment);
  };
  addComment(triggerEase);
  let allLinear = true;
  for (const chain of chains) {
    for (const info of chain.eases) {
      if (!(info.ease === "none" && !info.approximate)) allLinear = false;
      addComment(info);
    }
  }
  const sel = jsString(selector);
  const includeEase = !scrub || !allLinear;
  for (const chain of chains) {
    const firstOffset = chain.offsets[0] ?? 0;
    const lastOffset = chain.offsets[chain.offsets.length - 1] ?? 0;
    const span = lastOffset - firstOffset;
    if (!(span > 0)) continue;
    let chainStarted = false;
    for (let i = 0; i < chain.offsets.length - 1; i++) {
      const startOffset = chain.offsets[i] ?? 0;
      const endOffset = chain.offsets[i + 1] ?? 0;
      const delta = endOffset - startOffset;
      if (!(delta > 0)) continue;
      const easeInfo = chain.eases[i] ?? triggerEase;
      let duration: number;
      let position: number;
      if (scrub) {
        duration = Math.max(0.0001, roundNumber(delta * scrubTimeScale, 4));
        position = roundNumber(baseSec + startOffset * scrubTimeScale, 4);
      } else {
        duration = Math.max(0.001, roundNumber(durationSec * delta, 4));
        position = roundNumber(baseSec + startOffset * durationSec, 4);
      }
      const fromVars = chain.frames[i] ?? {};
      const toVars: Record<string, unknown> = { ...(chain.frames[i + 1] ?? {}) };
      toVars.duration = duration;
      if (includeEase) toVars.ease = easeInfo.ease;
      if (!chainStarted) {
        const posArg =
          scrub || position !== 0 || explicitPosition ? `, ${safeNumber(position)}` : "";
        lines.push(
          `${indent}.fromTo(${sel}, ${formatVars(fromVars)}, ${formatVars(toVars)}${posArg})`,
        );
        chainStarted = true;
      } else {
        lines.push(`${indent}.to(${sel}, ${formatVars(toVars)}, ${safeNumber(position)})`);
      }
    }
  }
  if (lines.length > 0) {
    const last = lines[lines.length - 1]!;
    lines[lines.length - 1] = last.endsWith(";") ? last : `${last};`;
  }
  const comments = Array.from(commentSet);
  return {
    lines,
    approximateComments: comments,
    headerComments: comments,
    allLinear,
    hasTweens: lines.length > 0,
    scrub,
  };
};

const formatSnapValue = (
  snap: MotionSnap | null | undefined,
): { value: string | null; comments: string[] } => {
  const comments: string[] = [];
  if (!snap || typeof snap !== "object") return { value: null, comments };
  const points: number[] = [];
  if (Array.isArray(snap.points)) {
    for (const point of snap.points.slice(0, 24)) {
      if (typeof point !== "number" || !Number.isFinite(point)) continue;
      points.push(safeNumber(Math.min(1, Math.max(0, point))));
    }
  }
  const rawDirection = typeof snap.direction === "string" ? snap.direction.trim() : "";
  const directional = rawDirection.toLowerCase() === "directional";
  if (rawDirection && !directional) {
    comments.push(`// snap: unsupported direction label ${sanitizeCommentText(rawDirection, 40)} ignored`);
  }
  const delayMs =
    typeof snap.delayMs === "number" && Number.isFinite(snap.delayMs) && snap.delayMs >= 0
      ? Math.min(NUM_LIMIT, snap.delayMs)
      : null;
  if (points.length === 0) {
    if (rawDirection || delayMs !== null) {
      comments.push("// snap: empty points captured; directional/delay snap omitted");
    }
    return { value: null, comments };
  }
  const pointText = `[${points.join(", ")}]`;
  const delaySec =
    delayMs !== null ? safeNumber(roundNumber(Math.min(1e6, delayMs) / 1000, 4)) : null;
  if (!directional && delaySec === null) return { value: pointText, comments };
  const parts = [`snapTo: ${pointText}`];
  if (directional) parts.push("directional: true");
  if (delaySec !== null) parts.push(`delay: ${delaySec}`);
  return { value: `{ ${parts.join(", ")} }`, comments };
};

const scrollRootOf = (trigger: SynthesizeTriggerInput): string => {
  const elementMode = trigger.scrollMode === "element" || (trigger.motionKind as unknown) === "element";
  const rawScrollRoot =
    elementMode && typeof trigger.scrollRoot === "string" ? trigger.scrollRoot.trim() : "";
  const rootSegments = rawScrollRoot.split(">");
  const structuralLike =
    rawScrollRoot.includes(">") && rootSegments.every((segment) => /^[a-z][a-z0-9-]*/i.test(segment));
  const valid =
    rawScrollRoot.length > 0 &&
    rawScrollRoot.length <= MAX_SCROLL_ROOT_CHARS &&
    (!structuralLike ||
      rootSegments.every((segment) => /^[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?$/i.test(segment)));
  return valid ? rawScrollRoot : "";
};

const buildEnrichedScrollTriggerLines = (
  trigger: SynthesizeTriggerInput,
  selector: string,
): string[] => {
  const scrub =
    trigger.motionKind === "scrub" ? true : trigger.motionKind === "enter" ? false : trigger.scrub === true;
  const pin = trigger.pin === true;
  const scrollRoot = scrollRootOf(trigger);
  const clampScroll = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value)
      ? roundNumber(Math.max(0, Math.min(NUM_LIMIT, value)), 2)
      : null;
  const clampedStart = clampScroll(trigger.start);
  const clampedEnd = clampScroll(trigger.end);
  const start = scrollPosition(clampedStart, jsString("top 85%"));
  const end = scrollPosition(clampedEnd, jsString("bottom top"));
  const endValue =
    clampedStart === null || clampedEnd === null || clampedEnd <= clampedStart
      ? jsString("bottom top")
      : end;
  const snapValue = formatSnapValue(trigger.snap);
  const lines = [
    `trigger: ${jsString(scrollTriggerSelectorOf(trigger) || selector)}`,
    `start: ${start}`,
    `end: ${endValue}`,
    ...(scrub ? ["scrub: true"] : [`toggleActions: ${jsString("play none none reverse")}`]),
    ...(pin ? ["pin: true", trigger.pinSpacingPx === 0 ? "pinSpacing: false" : "pinSpacing: true"] : []),
    ...(snapValue.value ? [`snap: ${snapValue.value}`] : []),
    ...(scrollRoot
      ? [
          `...(function () { try { const scroller = document.querySelector(${jsString(scrollRoot)}); return scroller ? { scroller } : {}; } catch (e) { return {}; } })()`,
        ]
      : []),
  ];
  return lines;
};

const addPlanHeaderComments = (
  trigger: SynthesizeTriggerInput,
  plan: TweenPlan,
  truncated: boolean,
): TweenPlan => {
  const comments = plan.headerComments.slice();
  const add = (line: string | null): void => {
    if (line && !comments.includes(line)) comments.push(line);
  };
  for (const comment of formatSnapValue(trigger.snap).comments) add(comment);
  if (
    !plan.scrub &&
    !(typeof trigger.durationMs === "number" && Number.isFinite(trigger.durationMs) && trigger.durationMs > 0)
  ) {
    add("// unmeasured-duration: enter duration fallback 0.6s");
  }
  if (trigger.pin === true) {
    const pinSpacing = trigger.pinSpacingPx;
    if (typeof pinSpacing === "number" && Number.isFinite(pinSpacing)) {
      add(`// measured pinSpacingPx: ${safeNumber(Math.max(0, pinSpacing))}`);
    } else {
      add("// gap: unmeasured-pin — pinSpacingPx not measured; using GSAP default spacer");
    }
  }
  if (Array.isArray(trigger.gaps)) {
    const validGaps = trigger.gaps.filter(
      (gap) => typeof gap === "string" && Boolean(gap.trim()),
    );
    for (const gap of validGaps.slice(0, 30)) {
      add(`// gap: ${sanitizeCommentText(gap.trim(), 60)}`);
    }
    if (validGaps.length > 30) {
      add(`// gap: ${validGaps.length - 30} more evidence gap(s) omitted`);
    }
  }
  if (truncated) add("// budget-truncated: channel/keyframe cap reached");
  if (Array.isArray(trigger.visualTracks)) {
    for (const raw of trigger.visualTracks.slice(0, 20)) {
      if (!raw || typeof raw !== "object") continue;
      const selector = sanitizeCommentText(
        typeof raw.selector === "string" && raw.selector.trim() ? raw.selector : "visual",
        100,
      );
      const renderer = sanitizeCommentText(
        typeof raw.renderer === "string" && raw.renderer.trim() ? raw.renderer : "unknown",
        24,
      );
      add(`// opaque-renderer: ${selector} (${renderer}) not recreated`);
    }
  }
  plan.headerComments = comments;
  return plan;
};

const hasReliableTimeAxis = (
  trigger: SynthesizeTriggerInput,
  scrub: boolean,
): boolean => {
  if (scrub) return false;
  const rawMs = trigger.durationMs;
  if (!(typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs > 0)) return false;
  if (trigger.easeEvidence && typeof trigger.easeEvidence === "object") {
    const source = trigger.easeEvidence.source;
    if (source === "exact" || source === "fitted" || source === "none") return true;
    if (source === "unknown" || source === "default") return false;
  }
  return typeof trigger.ease === "string" && trigger.ease.trim().length > 0;
};

const collapseObservedEndpoints = (channels: MotionPropertyChannel[]): MotionPropertyChannel[] =>
  channels.map((channel) => {
    if (!channel || typeof channel !== "object") return channel;
    const provenance = typeof channel.provenance === "string" ? channel.provenance : "";
    if (provenance !== "observed-time-series" && provenance !== "visual-inference") return channel;
    const keyframes = Array.isArray(channel.keyframes)
      ? channel.keyframes
          .filter(
            (frame) =>
              frame &&
              typeof frame.offset === "number" &&
              Number.isFinite(frame.offset) &&
              (typeof frame.value === "number" || typeof frame.value === "string"),
          )
          .slice()
          .sort((a, b) => Math.min(1, Math.max(0, a.offset)) - Math.min(1, Math.max(0, b.offset)))
      : [];
    if (keyframes.length < 2) return channel;
    const first = keyframes[0]!;
    const last = keyframes[keyframes.length - 1]!;
    return {
      ...channel,
      keyframes: [
        { offset: 0, value: first.value },
        { offset: 1, value: last.value },
      ],
    };
  });

const prepareTweenPlan = (
  trigger: SynthesizeTriggerInput,
  selector: string,
  indent: string,
  explicitPosition: boolean = false,
): TweenPlan | null => {
  const scrub =
    trigger.motionKind === "scrub" ? true : trigger.motionKind === "enter" ? false : trigger.scrub === true;
  const triggerEase = resolveTriggerEase(trigger, scrub);
  const effectiveTrigger =
    !scrub && hasReliableTimeAxis(trigger, scrub) && Array.isArray(trigger.channels)
      ? { ...trigger, channels: collapseObservedEndpoints(trigger.channels) }
      : trigger;
  const resolved = resolveChannels(effectiveTrigger, triggerEase);
  let chains = buildChannelChains(resolved.channels);
  let truncated = resolved.truncated;
  if (chains.length === 0) {
    const legacy = chainFromLegacyKeyframes(effectiveTrigger, triggerEase, scrub);
    if (!legacy) return null;
    chains = [legacy.chain];
    truncated = truncated || legacy.truncated;
  }
  const baseSec = resolveBaseSeconds(trigger);
  const durationSec = resolveEnterDurationSeconds(trigger);
  const rawDurationMs = trigger.durationMs;
  const scrubTimeScale =
    scrub && typeof rawDurationMs === "number" && Number.isFinite(rawDurationMs) && rawDurationMs > 0
      ? Math.max(0.0001, rawDurationMs / 1000)
      : 1;
  const plan = emitChainTweens(
    chains,
    selector,
    scrub,
    durationSec,
    baseSec,
    indent,
    triggerEase,
    scrubTimeScale,
    explicitPosition,
  );
  if (!plan.hasTweens) return null;
  return addPlanHeaderComments(trigger, plan, truncated);
};

const synthesizeEnrichedTimelineCode = (
  trigger: SynthesizeTriggerInput,
  selector: string,
  indent: string,
): string | null => {
  const plan = prepareTweenPlan(trigger, selector, `${indent}  `);
  if (!plan) return null;
  const scrub = plan.scrub;
  const stLines = buildEnrichedScrollTriggerLines(trigger, selector);
  const header: string[] = [];
  for (const comment of plan.headerComments) header.push(`${indent}${comment}`);
  header.push(`${indent}gsap.timeline({`);
  if (scrub && plan.allLinear) header.push(`${indent}  defaults: { ease: "none" },`);
  header.push(`${indent}  scrollTrigger: {`);
  for (const line of stLines) header.push(`${indent}    ${line},`);
  header.push(`${indent}  },`);
  header.push(`${indent}})`);
  return [...header, ...plan.lines].join("\n");
};

/**
 * Synthesize one GSAP timeline for triggers that share a timelineId or
 * staggerGroup. Falls back to per-trigger timelines for unrelated triggers.
 */
export function synthesizeTimelineGroupCode(
  triggers: SynthesizeTriggerInput[],
  indent = "",
): string | null {
  if (!Array.isArray(triggers) || triggers.length === 0) return null;
  const candidates: { trigger: SynthesizeTriggerInput; selector: string; enriched: boolean }[] = [];
  for (const trigger of triggers) {
    if (!trigger || typeof trigger.selector !== "string") continue;
    const selector = trigger.selector.trim();
    if (!selector) continue;
    candidates.push({ trigger, selector, enriched: hasEnrichedTriggerFields(trigger) });
  }
  if (candidates.length === 0) return null;
  const fallbackPerTrigger = (): string | null => {
    const parts: string[] = [];
    for (const candidate of candidates) {
      const code = synthesizeTimelineCode(candidate.trigger, indent);
      if (code) parts.push(code);
    }
    return parts.length ? parts.join("\n") : null;
  };
  // Legacy triggers are never regrouped: their ranges/placeholders stay untouched.
  if (!candidates.every((candidate) => candidate.enriched)) return fallbackPerTrigger();

  const keys = candidates.map((candidate) => {
    const timelineId =
      typeof candidate.trigger.timelineId === "string" ? candidate.trigger.timelineId.trim() : "";
    const staggerGroup =
      typeof candidate.trigger.staggerGroup === "string" ? candidate.trigger.staggerGroup.trim() : "";
    return timelineId || staggerGroup || "";
  });
  const sharedKey = keys[0] ?? "";
  if (!keys.every((key) => key === sharedKey)) return fallbackPerTrigger();

  const clampScrollSig = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value)
      ? roundNumber(Math.max(0, Math.min(NUM_LIMIT, value)), 2)
      : null;
  const snapSignature = (snap: MotionSnap | null | undefined): unknown => {
    if (!snap || typeof snap !== "object") return null;
    return {
      points: Array.isArray(snap.points)
        ? snap.points
            .slice(0, 24)
            .filter((point): point is number => typeof point === "number" && Number.isFinite(point))
            .map((point) => safeNumber(Math.min(1, Math.max(0, point))))
        : [],
      direction:
        typeof snap.direction === "string"
          ? snap.direction.trim().toLowerCase().slice(0, 80)
          : "",
      delayMs:
        typeof snap.delayMs === "number" && Number.isFinite(snap.delayMs) && snap.delayMs >= 0
          ? roundNumber(Math.min(NUM_LIMIT, snap.delayMs), 2)
          : null,
    };
  };
  const hasExplicitScrollTrigger = candidates.some(
    (candidate) =>
      typeof candidate.trigger.scrollTriggerSelector === "string" &&
      candidate.trigger.scrollTriggerSelector.trim().length > 0,
  );
  const scrollConfigSignature = (trigger: SynthesizeTriggerInput): string => {
    const scrub =
      trigger.motionKind === "scrub" ? true : trigger.motionKind === "enter" ? false : trigger.scrub === true;
    return JSON.stringify({
      scrub,
      pin: trigger.pin === true,
      pinSpacingPx:
        trigger.pin === true &&
        typeof trigger.pinSpacingPx === "number" &&
        Number.isFinite(trigger.pinSpacingPx)
          ? roundNumber(Math.max(0, Math.min(NUM_LIMIT, trigger.pinSpacingPx)), 2)
          : null,
      start: clampScrollSig(trigger.start),
      end: clampScrollSig(trigger.end),
      scrollMode: trigger.scrollMode === "element" ? "element" : "document",
      scrollRoot: scrollRootOf(trigger),
      // When a parent owner is explicit, compare resolved owners so a pinned
      // parent track and its child tracks stay in one shared timeline.
      scrollTrigger: hasExplicitScrollTrigger ? scrollTriggerSelectorOf(trigger) : "",
    });
  };
  const sharedConfig = scrollConfigSignature(candidates[0]!.trigger);
  if (!candidates.every((candidate) => scrollConfigSignature(candidate.trigger) === sharedConfig)) {
    return fallbackPerTrigger();
  }
  const snapSignatures = new Set(
    candidates
      .map((candidate) => {
        const sig = snapSignature(candidate.trigger.snap);
        return sig === null ? null : JSON.stringify(sig);
      })
      .filter((sig): sig is string => sig !== null),
  );
  if (snapSignatures.size > 1) return fallbackPerTrigger();

  const usable: { trigger: SynthesizeTriggerInput; selector: string; plan: TweenPlan }[] = [];
  for (const candidate of candidates) {
    const plan = prepareTweenPlan(candidate.trigger, candidate.selector, `${indent}  `, true);
    if (plan) usable.push({ trigger: candidate.trigger, selector: candidate.selector, plan });
  }
  if (usable.length === 0) return null;
  if (usable.length === 1) {
    return synthesizeTimelineCode(usable[0]!.trigger, indent) ?? usable[0]!.plan.lines.join("\n");
  }
  const ordered = usable.slice();
  if (
    ordered.every(
      (entry) =>
        typeof entry.trigger.staggerIndex === "number" && Number.isFinite(entry.trigger.staggerIndex),
    )
  ) {
    ordered.sort((a, b) => {
      const ai = a.trigger.staggerIndex as number;
      const bi = b.trigger.staggerIndex as number;
      if (ai < bi) return -1;
      if (ai > bi) return 1;
      return a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0;
    });
  }
  const commonStaggerMs =
    ordered
      .map((entry) => entry.trigger.staggerMs)
      .find((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0) ?? null;
  if (
    commonStaggerMs !== null &&
    ordered.some(
      (entry) =>
        typeof entry.trigger.staggerIndex === "number" &&
        Number.isFinite(entry.trigger.staggerIndex) &&
        !(typeof entry.trigger.staggerMs === "number" && Number.isFinite(entry.trigger.staggerMs)),
    )
  ) {
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i]!;
      if (typeof entry.trigger.staggerIndex !== "number" || !Number.isFinite(entry.trigger.staggerIndex)) continue;
      if (typeof entry.trigger.staggerMs === "number" && Number.isFinite(entry.trigger.staggerMs)) continue;
      const adjusted: SynthesizeTriggerInput = { ...entry.trigger, staggerMs: commonStaggerMs };
      ordered[i] = {
        trigger: adjusted,
        selector: entry.selector,
        plan: prepareTweenPlan(adjusted, entry.selector, `${indent}  `, true) ?? entry.plan,
      };
    }
  }
  const first = ordered[0]!;
  const scrub = first.plan.scrub;
  const allLinear = ordered.every((entry) => entry.plan.allLinear);
  const snapOwner = ordered.find((entry) => entry.trigger.snap)?.trigger ?? first.trigger;
  const headerTrigger: SynthesizeTriggerInput =
    first.trigger.snap || !snapOwner.snap
      ? first.trigger
      : { ...first.trigger, snap: snapOwner.snap };
  const stLines = buildEnrichedScrollTriggerLines(headerTrigger, first.selector);
  const header: string[] = [];
  const comments = new Set<string>();
  for (const entry of ordered) for (const comment of entry.plan.headerComments) comments.add(comment);
  const staggerMsValues = ordered
    .map((entry) => entry.trigger.staggerMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  if (
    staggerMsValues.length > 0 &&
    ordered.some((entry) => typeof entry.trigger.staggerIndex === "number" && Number.isFinite(entry.trigger.staggerIndex))
  ) {
    const boundedStagger = clampNonNegative(staggerMsValues[0], NUM_LIMIT);
    comments.add(`// stagger: ${safeNumber(roundNumber(boundedStagger / 1000, 4))}`);
  }
  for (const comment of comments) header.push(`${indent}${comment}`);
  header.push(`${indent}gsap.timeline({`);
  if (scrub && allLinear) header.push(`${indent}  defaults: { ease: "none" },`);
  header.push(`${indent}  scrollTrigger: {`);
  for (const line of stLines) header.push(`${indent}    ${line},`);
  header.push(`${indent}  },`);
  header.push(`${indent}})`);
  const childLines: string[] = [];
  for (const entry of ordered) {
    for (const line of entry.plan.lines) {
      childLines.push(line.endsWith(";") ? line.slice(0, -1) : line);
    }
  }
  if (childLines.length === 0) return null;
  childLines[childLines.length - 1] = `${childLines[childLines.length - 1]};`;
  return [...header, ...childLines].join("\n");
}
