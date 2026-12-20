// Pure, deterministic synthesis of captured CSS keyframe snapshots into
// runnable GSAP + ScrollTrigger timelines. Shared by motion-skeletons.ts and
// gsap-stub.ts; never touches the DOM, never throws.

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
  return null;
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

/**
 * Generate a runnable GSAP timeline for a trigger carrying >=2 usable
 * keyframes. Returns null when there is nothing to synthesize (no keyframes or
 * fewer than two non-empty snapshots), so callers keep their TODO/placeholder.
 */
export function synthesizeTimelineCode(trigger: SynthesizeTriggerInput, indent = ""): string | null {
  if (!trigger || typeof trigger.selector !== "string") return null;
  const selector = trigger.selector.trim();
  if (!selector) return null;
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
    `trigger: ${sel}`,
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
