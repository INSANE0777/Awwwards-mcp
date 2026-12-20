// Opt-in DOM + visual fidelity evidence for verify_build (inspired by
// Design2Code: block matching, text similarity, geometry, CIEDE2000 color).
// Evidence only: there is no grade or verdict here and verify_build's legacy
// overall/verdict stay structure+motion. Every failure degrades to an
// inconclusive result instead of throwing; Playwright stays an optional
// lazily-imported dependency and URLs/errors are redacted before returning.
import { randomUUID } from "node:crypto";
import { CAPTURE_INSTALL_HINT } from "./capture.js";
import { redactCssUrls, redactUrlsInText } from "./public-net.js";
import { installSnippetShims, type WaitStrategy } from "./structure.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

export type FidelityBlockKind = "text" | "media";

export interface FidelityRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FidelityBlock {
  kind: FidelityBlockKind;
  tag: string;
  text?: string;
  rect: FidelityRect;
  styles: Record<string, string>;
}

export interface FidelityMetrics {
  blockMatch: number | null;
  text: number | null;
  position: number | null;
  overlap: number | null;
  size: number | null;
  color: number | null;
  style: number | null;
}

export interface FidelityCounts {
  referenceBlocks: number;
  buildBlocks: number;
  matched: number;
  refOnly: number;
  buildOnly: number;
  truncated: boolean;
}

export interface FidelityDelta {
  status: "matched" | "reference-only" | "build-only";
  kind: FidelityBlockKind;
  label: string;
  referenceIndex: number | null;
  buildIndex: number | null;
  referenceRect: FidelityRect | null;
  buildRect: FidelityRect | null;
  /** build - reference per axis, in px (null for unmatched blocks). */
  rectDelta: FidelityRect | null;
  textSimilarity: number | null;
  overlap: number | null;
  colorDelta: number | null;
  changedStyles: string[];
  issues: string[];
  /** 0..1 worst-aspect sort key; unmatched blocks score 1. */
  severity: number;
}

export interface FidelityPixelResult {
  width: number;
  height: number;
  changedPixelFraction: number;
  meanAbsoluteChannelError: number;
  threshold: number;
}

export interface FidelityResult {
  status: "comparable" | "inconclusive";
  metrics: FidelityMetrics;
  counts: FidelityCounts;
  deltas: FidelityDelta[];
  pixel: FidelityPixelResult | null;
  limitations: string[];
  error?: string;
}

export interface VerifyFidelityOptions {
  referenceUrl: string;
  buildUrl: string;
  viewport?: ViewportName;
  waitStrategy?: WaitStrategy;
  loader?: () => Promise<any>;
  timeoutMs?: number;
  maxBlocks?: number;
  includePixels?: boolean;
  /** Shared scene3d guard loopback proxy; all fidelity browser traffic uses it. */
  proxyServer?: string;
  /** Client cancellation; an abort closes browser resources and returns inconclusive. */
  signal?: AbortSignal;
}

export type VerifyFidelityFn = (args: VerifyFidelityOptions) => Promise<FidelityResult>;

export const FIDELITY_LIMITS = {
  // Covers two worst-case 45s navigations plus settles, readiness waits and
  // screenshots while staying well inside the hard maxTimeoutMs bound.
  defaultTimeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  closeGraceMs: 3_000,
  defaultMaxBlocks: 400,
  maxBlocks: 1_000,
  scanLimit: 20_000,
  maxTextChars: 160,
  maxStyleChars: 120,
  // Keep in sync with the in-page maxPayload literal in EXTRACT_BLOCKS_SNIPPET.
  maxPayloadChars: 2_000_000,
  settleMs: 2_000,
  readyWaitMs: 1_500,
  gotoTimeoutMs: 45_000,
  deltaCap: 25,
  pixelThreshold: 0.1,
  maxErrorChars: 500,
} as const;

// Bounded style set extracted per block and compared for the style metric.
export const FIDELITY_STYLE_PROPS = [
  "color",
  "backgroundColor",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "lineHeight",
  "letterSpacing",
  "textAlign",
  "textTransform",
  "opacity",
  "display",
  "position",
  "borderRadius",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "boxShadow",
  "marginTop",
  "marginRight",
  "marginBottom",
  "marginLeft",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
] as const;

const LIMITATIONS = {
  evidenceOnly:
    "DOM+visual evidence only: fidelity metrics and deltas never change verify_build's legacy overall score or verdict.",
  blocks:
    "Blocks are visible text-bearing elements and media elements capped at maxBlocks; text and style values are truncated; elements hidden by display/visibility or opacity (own <= 0.05 or cumulative up to 16 ancestors <= 0.05) and zero-size elements are skipped.",
  offscreen:
    "Elements hidden only by clipping/off-canvas positioning or occlusion by other elements are not filtered out: clipped and off-canvas content is still measured.",
  noAntiAlias:
    "Pixel diff has no anti-alias filter: text and shape anti-aliasing differences count as changed pixels.",
  fixedViewport:
    "Viewport screenshots are captured at the fixed viewport's top scroll position; below-fold and scroll-triggered states are not pixel-compared.",
} as const;

const clamp01 = (n: number): number => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

const finite = (n: unknown): number =>
  typeof n === "number" && Number.isFinite(n) ? n : 0;

const roundTo = (n: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round((Number.isFinite(n) ? n : 0) * f) / f;
};

const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

export function emptyFidelityMetrics(): FidelityMetrics {
  return { blockMatch: null, text: null, position: null, overlap: null, size: null, color: null, style: null };
}

const emptyCounts = (): FidelityCounts => ({
  referenceBlocks: 0,
  buildBlocks: 0,
  matched: 0,
  refOnly: 0,
  buildOnly: 0,
  truncated: false,
});

/** Collapse whitespace, redact embedded URLs and cap length for error text. */
export function sanitizeFidelityReason(value: unknown): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return redactUrlsInText(text).slice(0, FIDELITY_LIMITS.maxErrorChars);
}

// ---- text similarity ------------------------------------------------------

export function normalizeFidelityText(value: string): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

interface TextHistogram {
  normalized: string;
  counts: Map<string, number>;
  total: number;
}

const buildTextHistogram = (value: string): TextHistogram => {
  const normalized = normalizeFidelityText(value);
  const counts = new Map<string, number>();
  if (!normalized) return { normalized, counts, total: 0 };
  if (normalized.length === 1) {
    counts.set(normalized, 1);
    return { normalized, counts, total: 1 };
  }
  for (let i = 0; i < normalized.length - 1; i++) {
    const gram = normalized.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return { normalized, counts, total: normalized.length - 1 };
};

const diceFromHistograms = (ha: TextHistogram, hb: TextHistogram): number => {
  if (!ha.normalized || !hb.normalized) return 0;
  if (ha.normalized === hb.normalized) return 1;
  const smaller = ha.counts.size <= hb.counts.size ? ha : hb;
  const larger = smaller === ha ? hb : ha;
  let inter = 0;
  for (const [gram, count] of smaller.counts) {
    const other = larger.counts.get(gram);
    if (other) inter += Math.min(count, other);
  }
  if (ha.total + hb.total === 0) return 0;
  return clamp01((2 * inter) / (ha.total + hb.total));
};

/** Sørensen–Dice coefficient over character bigrams (multiset), 0..1. */
export function sorensenDice(a: string, b: string): number {
  return diceFromHistograms(buildTextHistogram(a), buildTextHistogram(b));
}

// ---- rectangle metrics ----------------------------------------------------

export function rectArea(rect: FidelityRect): number {
  return Math.max(0, finite(rect?.width)) * Math.max(0, finite(rect?.height));
}

export function rectCenter(rect: FidelityRect): { x: number; y: number } {
  return {
    x: finite(rect?.x) + Math.max(0, finite(rect?.width)) / 2,
    y: finite(rect?.y) + Math.max(0, finite(rect?.height)) / 2,
  };
}

export function rectIoU(a: FidelityRect, b: FidelityRect): number {
  const ax1 = finite(a?.x);
  const ay1 = finite(a?.y);
  const aw = Math.max(0, finite(a?.width));
  const ah = Math.max(0, finite(a?.height));
  const bx1 = finite(b?.x);
  const by1 = finite(b?.y);
  const bw = Math.max(0, finite(b?.width));
  const bh = Math.max(0, finite(b?.height));
  const ix = Math.max(0, Math.min(ax1 + aw, bx1 + bw) - Math.max(ax1, bx1));
  const iy = Math.max(0, Math.min(ay1 + ah, by1 + bh) - Math.max(ay1, by1));
  const inter = ix * iy;
  const union = aw * ah + bw * bh - inter;
  return union > 0 ? clamp01(inter / union) : 0;
}

export function rectCenterDistance(a: FidelityRect, b: FidelityRect): number {
  const ca = rectCenter(a);
  const cb = rectCenter(b);
  return Math.hypot(ca.x - cb.x, ca.y - cb.y);
}

/** min(areaA, areaB) / max(areaA, areaB); 0 when either is empty. */
export function rectSizeSimilarity(a: FidelityRect, b: FidelityRect): number {
  const aa = rectArea(a);
  const ab = rectArea(b);
  if (aa <= 0 || ab <= 0) return 0;
  return clamp01(Math.min(aa, ab) / Math.max(aa, ab));
}

export interface RectMetrics {
  iou: number;
  overlap: number;
  size: number;
  centerDistancePx: number;
  centerDistanceNormalized: number;
  position: number;
}

export function viewportDiagonal(viewport: { width: number; height: number }): number {
  const w = Math.max(1, finite(viewport?.width));
  const h = Math.max(1, finite(viewport?.height));
  return Math.hypot(w, h);
}

export function rectMetrics(
  a: FidelityRect,
  b: FidelityRect,
  viewport: { width: number; height: number },
): RectMetrics {
  const iou = rectIoU(a, b);
  const centerDistancePx = rectCenterDistance(a, b);
  const diagonal = viewportDiagonal(viewport);
  const centerDistanceNormalized = clamp01(centerDistancePx / diagonal);
  return {
    iou,
    overlap: iou,
    size: rectSizeSimilarity(a, b),
    centerDistancePx,
    centerDistanceNormalized,
    position: clamp01(1 - centerDistanceNormalized),
  };
}

// ---- color: sRGB -> Lab / CIEDE2000 ---------------------------------------

export interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface LabColor {
  L: number;
  a: number;
  b: number;
}

const NAMED_COLORS: Record<string, string> = {
  transparent: "rgba(0, 0, 0, 0)",
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  green: "#008000",
  blue: "#0000ff",
  gray: "#808080",
  grey: "#808080",
};

export function parseCssColor(value: string): RgbColor | null {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return null;
  const named = NAMED_COLORS[raw];
  if (named) return parseCssColor(named);
  const hex = /^#([0-9a-f]+)$/.exec(raw);
  if (hex) {
    const digits = hex[1]!;
    const expand = (c: string): number => parseInt(c + c, 16);
    if (digits.length === 3 || digits.length === 4) {
      return {
        r: expand(digits[0]!),
        g: expand(digits[1]!),
        b: expand(digits[2]!),
        a: digits.length === 4 ? expand(digits[3]!) / 255 : 1,
      };
    }
    if (digits.length === 6 || digits.length === 8) {
      return {
        r: parseInt(digits.slice(0, 2), 16),
        g: parseInt(digits.slice(2, 4), 16),
        b: parseInt(digits.slice(4, 6), 16),
        a: digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }
  const fn = /^rgba?\(\s*([^)]+)\)$/.exec(raw);
  if (!fn) return null;
  const parts = fn[1]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const channel = (part: string): number | null => {
    const pct = part.endsWith("%");
    const n = parseFloat(part);
    if (!Number.isFinite(n)) return null;
    const v = pct ? (n / 100) * 255 : n;
    return Math.min(255, Math.max(0, v));
  };
  const r = channel(parts[0]!);
  const g = channel(parts[1]!);
  const b = channel(parts[2]!);
  if (r === null || g === null || b === null) return null;
  let a = 1;
  if (parts.length >= 4) {
    const part = parts[3]!;
    const n = parseFloat(part);
    if (!Number.isFinite(n)) return null;
    a = clamp01(part.endsWith("%") ? n / 100 : n);
  }
  return { r, g, b, a };
}

export function srgbToLab(color: { r: number; g: number; b: number }): LabColor {
  const linear = (channel: number): number => {
    const v = Math.min(255, Math.max(0, finite(channel))) / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const r = linear(color.r);
  const g = linear(color.g);
  const b = linear(color.b);
  const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
  const f = (t: number): number =>
    t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29;
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/** CIEDE2000 color difference (kL = kC = kH = 1). */
export function ciede2000(lab1: LabColor, lab2: LabColor): number {
  const rad = (deg: number): number => (deg * Math.PI) / 180;
  const deg = (r: number): number => (r * 180) / Math.PI;
  const L1 = finite(lab1?.L);
  const a1 = finite(lab1?.a);
  const b1 = finite(lab1?.b);
  const L2 = finite(lab2?.L);
  const a2 = finite(lab2?.a);
  const b2 = finite(lab2?.b);
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const pow25_7 = Math.pow(25, 7);
  const G = 0.5 * (1 - Math.sqrt(Math.pow(Cbar, 7) / (Math.pow(Cbar, 7) + pow25_7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const hue = (b: number, a: number, C: number): number =>
    C === 0 ? 0 : (deg(Math.atan2(b, a)) + 360) % 360;
  const h1p = hue(b1, a1p, C1p);
  const h2p = hue(b2, a2p, C2p);
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    let diff = h2p - h1p;
    if (diff > 180) diff -= 360;
    else if (diff < -180) diff += 360;
    dhp = diff;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));
  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbarp = (h1p + h2p) / 2;
    else if (h1p + h2p < 360) hbarp = (h1p + h2p + 360) / 2;
    else hbarp = (h1p + h2p - 360) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos(rad(hbarp - 30)) +
    0.24 * Math.cos(rad(2 * hbarp)) +
    0.32 * Math.cos(rad(3 * hbarp + 6)) -
    0.2 * Math.cos(rad(4 * hbarp - 63));
  const dTheta = 30 * Math.exp(-Math.pow((hbarp - 275) / 25, 2));
  const Cbarp7 = Math.pow(Cbarp, 7);
  const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + pow25_7));
  const SL = 1 + (0.015 * Math.pow(Lbarp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbarp - 50, 2));
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(rad(2 * dTheta)) * RC;
  const dL = dLp / SL;
  const dC = dCp / SC;
  const dH = dHp / SH;
  return Math.sqrt(Math.max(0, dL * dL + dC * dC + dH * dH + RT * dC * dH));
}

/** CIEDE2000 delta between two CSS colors; null when either is unparsable or transparent. */
export function colorDelta(referenceColor: string, buildColor: string): number | null {
  const a = parseCssColor(referenceColor);
  const b = parseCssColor(buildColor);
  if (!a || !b || a.a <= 0 || b.a <= 0) return null;
  return ciede2000(srgbToLab(a), srgbToLab(b));
}

/** 1 - min(1, CIEDE2000 / 100), or null when color is not comparable. */
export function colorSimilarity(referenceColor: string, buildColor: string): number | null {
  const delta = colorDelta(referenceColor, buildColor);
  return delta === null ? null : clamp01(1 - Math.min(1, delta / 100));
}

// ---- pixel diff (YIQ-like perceived distance) -----------------------------

export interface FidelityPixelMetrics {
  changedPixelFraction: number;
  meanAbsoluteChannelError: number;
}

/**
 * Shared by Node tests and serialized into the comparator page by
 * pixelComparatorSource(). Keep self-contained: no imports, closures or
 * module constants.
 */
export function diffRgbaYiq(
  reference: ArrayLike<number>,
  build: ArrayLike<number>,
  threshold: number,
): FidelityPixelMetrics {
  const cut = Math.min(1, Math.max(0, Number.isFinite(threshold) ? threshold : 0));
  const pixels = Math.min(reference.length, build.length) >> 2;
  let changed = 0;
  let absSum = 0;
  for (let p = 0; p < pixels; p++) {
    const i = p << 2;
    const dr = reference[i]! - build[i]!;
    const dg = reference[i + 1]! - build[i + 1]!;
    const db = reference[i + 2]! - build[i + 2]!;
    absSum += Math.abs(dr) + Math.abs(dg) + Math.abs(db);
    const dy = 0.299 * dr + 0.587 * dg + 0.114 * db;
    const di = 0.596 * dr - 0.274 * dg - 0.322 * db;
    const dq = 0.211 * dr - 0.523 * dg + 0.312 * db;
    const perceived = Math.sqrt(dy * dy + di * di + dq * dq) / 255;
    if (perceived > cut) changed++;
  }
  return {
    changedPixelFraction: pixels > 0 ? changed / pixels : 0,
    meanAbsoluteChannelError: pixels > 0 ? absSum / (pixels * 3) / 255 : 0,
  };
}

// ---- block matching + aggregation -----------------------------------------

export const FIDELITY_MATCH_THRESHOLD = 0.2;

export interface FidelityBlockMatch {
  referenceIndex: number;
  buildIndex: number;
  score: number;
  textSimilarity: number | null;
  overlap: number;
  position: number;
  size: number;
}

/**
 * Deterministic bounded greedy matching over same-kind pairs. Text pairs use
 * 0.6 * Sørensen–Dice + 0.4 * geometry; media pairs use geometry alone
 * (0.5 * IoU + 0.5 * center-position score). No cross-kind matches.
 */
interface PreppedFidelityBlock {
  block: FidelityBlock;
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
  cx: number;
  cy: number;
  histogram: TextHistogram | null;
}

const prepFidelityBlock = (block: FidelityBlock): PreppedFidelityBlock => {
  const x = finite(block.rect?.x);
  const y = finite(block.rect?.y);
  const width = Math.max(0, finite(block.rect?.width));
  const height = Math.max(0, finite(block.rect?.height));
  return {
    block,
    x,
    y,
    width,
    height,
    area: width * height,
    cx: x + width / 2,
    cy: y + height / 2,
    histogram: block.kind === "text" ? buildTextHistogram(block.text ?? "") : null,
  };
};

export function matchFidelityBlocks(
  reference: FidelityBlock[],
  build: FidelityBlock[],
  viewport: { width: number; height: number },
): FidelityBlockMatch[] {
  const candidates: FidelityBlockMatch[] = [];
  // Precompute each block's geometry lookup values and normalized bigram
  // histogram once: the nested pair scan must not rebuild histograms per pair
  // or stall the event loop on text-heavy pages.
  const refPrep = reference.map(prepFidelityBlock);
  const buildPrep = build.map(prepFidelityBlock);
  const diagonal = viewportDiagonal(viewport);
  for (let i = 0; i < refPrep.length; i++) {
    const rp = refPrep[i]!;
    const r = rp.block;
    for (let j = 0; j < buildPrep.length; j++) {
      const bp = buildPrep[j]!;
      const b = bp.block;
      if (r.kind !== b.kind) continue;
      const ix = Math.max(0, Math.min(rp.x + rp.width, bp.x + bp.width) - Math.max(rp.x, bp.x));
      const iy = Math.max(0, Math.min(rp.y + rp.height, bp.y + bp.height) - Math.max(rp.y, bp.y));
      const inter = ix * iy;
      const union = rp.area + bp.area - inter;
      const iou = union > 0 ? clamp01(inter / union) : 0;
      const centerDistancePx = Math.hypot(rp.cx - bp.cx, rp.cy - bp.cy);
      const position = clamp01(1 - clamp01(centerDistancePx / diagonal));
      const size =
        rp.area <= 0 || bp.area <= 0
          ? 0
          : clamp01(Math.min(rp.area, bp.area) / Math.max(rp.area, bp.area));
      const overlap = iou;
      const geometry = 0.5 * overlap + 0.5 * position;
      let textSimilarity: number | null = null;
      let score: number;
      if (r.kind === "text") {
        textSimilarity = diceFromHistograms(rp.histogram!, bp.histogram!);
        score = 0.6 * textSimilarity + 0.4 * geometry;
      } else {
        score = geometry;
      }
      if (score < FIDELITY_MATCH_THRESHOLD) continue;
      candidates.push({
        referenceIndex: i,
        buildIndex: j,
        score,
        textSimilarity,
        overlap,
        position,
        size,
      });
    }
  }
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const at = a.textSimilarity ?? -1;
    const bt = b.textSimilarity ?? -1;
    if (bt !== at) return bt - at;
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (a.referenceIndex !== b.referenceIndex) return a.referenceIndex - b.referenceIndex;
    return a.buildIndex - b.buildIndex;
  });
  const usedRef = new Set<number>();
  const usedBuild = new Set<number>();
  const matches: FidelityBlockMatch[] = [];
  const maxMatches = Math.min(reference.length, build.length);
  for (const candidate of candidates) {
    if (usedRef.has(candidate.referenceIndex) || usedBuild.has(candidate.buildIndex)) continue;
    usedRef.add(candidate.referenceIndex);
    usedBuild.add(candidate.buildIndex);
    matches.push({ ...candidate });
    if (matches.length >= maxMatches) break;
  }
  matches.sort((a, b) => a.referenceIndex - b.referenceIndex || a.buildIndex - b.buildIndex);
  return matches;
}

const STYLE_COLOR_PROPS = new Set([
  "color",
  "backgroundColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
]);

function normalizeStyleValue(prop: string, value: string): string {
  const v = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (STYLE_COLOR_PROPS.has(prop)) {
    const parsed = parseCssColor(v);
    if (parsed) {
      const ch = (n: number): number => roundTo(n, 2);
      return `rgba(${ch(parsed.r)},${ch(parsed.g)},${ch(parsed.b)},${ch(parsed.a)})`;
    }
  }
  return v;
}

function compareStyles(
  reference: Record<string, string>,
  build: Record<string, string>,
): { compared: number; equal: number; changed: string[] } {
  let compared = 0;
  let equal = 0;
  const changed: string[] = [];
  for (const prop of FIDELITY_STYLE_PROPS) {
    const a = reference?.[prop];
    const b = build?.[prop];
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) continue;
    compared++;
    if (normalizeStyleValue(prop, a) === normalizeStyleValue(prop, b)) equal++;
    else changed.push(prop);
  }
  return { compared, equal, changed };
}

function blockLabel(block: FidelityBlock): string {
  const tag = redactUrlsInText(String(block.tag || "node")).toLowerCase().slice(0, 24) || "node";
  if (block.kind === "text" && block.text) {
    // Redact the full text first, then cap: clipping before redaction can cut
    // a credential URL before its '@' and leak the userinfo prefix.
    const redacted = redactUrlsInText(block.text);
    const text = redacted.length > 48 ? `${redacted.slice(0, 47)}…` : redacted;
    return `${tag} "${text}"`;
  }
  return tag;
}

function rectDelta(reference: FidelityRect, build: FidelityRect): FidelityRect {
  return {
    x: roundTo(finite(build.x) - finite(reference.x), 2),
    y: roundTo(finite(build.y) - finite(reference.y), 2),
    width: roundTo(finite(build.width) - finite(reference.width), 2),
    height: roundTo(finite(build.height) - finite(reference.height), 2),
  };
}

export interface FidelityCompareOptions {
  reference: FidelityBlock[];
  build: FidelityBlock[];
  viewport: { width: number; height: number };
  truncated?: boolean;
  maxDeltas?: number;
}

export interface FidelityComparison {
  status: "comparable" | "inconclusive";
  metrics: FidelityMetrics;
  counts: FidelityCounts;
  deltas: FidelityDelta[];
  limitations: string[];
  error?: string;
}

export function compareFidelityBlocks(opts: FidelityCompareOptions): FidelityComparison {
  const reference = Array.isArray(opts?.reference) ? opts.reference : [];
  const build = Array.isArray(opts?.build) ? opts.build : [];
  const truncated = opts?.truncated === true;
  const countsBase = (matched: number): FidelityCounts => ({
    referenceBlocks: reference.length,
    buildBlocks: build.length,
    matched,
    refOnly: reference.length - matched,
    buildOnly: build.length - matched,
    truncated,
  });
  if (reference.length === 0 || build.length === 0) {
    const which =
      reference.length === 0 && build.length === 0
        ? "both pages"
        : reference.length === 0
          ? "the reference page"
          : "the build page";
    const reason = `no visible DOM blocks were extracted from ${which}; fidelity comparison is inconclusive.`;
    return {
      status: "inconclusive",
      metrics: emptyFidelityMetrics(),
      counts: countsBase(0),
      deltas: [],
      limitations: [reason],
      error: reason,
    };
  }

  const viewport = {
    width: finite(opts.viewport?.width),
    height: finite(opts.viewport?.height),
  };
  const diagonal = viewportDiagonal(viewport);
  const matches = matchFidelityBlocks(reference, build, viewport);
  const matchedRef = new Set<number>();
  const matchedBuild = new Set<number>();

  let matchedArea = 0;
  let totalArea = 0;
  for (const block of reference) totalArea += rectArea(block.rect);
  for (const block of build) totalArea += rectArea(block.rect);

  const textScores: number[] = [];
  const positionScores: number[] = [];
  const overlapScores: number[] = [];
  const sizeScores: number[] = [];
  const colorScores: number[] = [];
  let styleCompared = 0;
  let styleEqual = 0;

  const rawDeltas: FidelityDelta[] = [];
  for (const match of matches) {
    matchedRef.add(match.referenceIndex);
    matchedBuild.add(match.buildIndex);
    const refBlock = reference[match.referenceIndex]!;
    const buildBlock = build[match.buildIndex]!;
    matchedArea += Math.min(rectArea(refBlock.rect), rectArea(buildBlock.rect));

    positionScores.push(match.position);
    overlapScores.push(match.overlap);
    sizeScores.push(match.size);
    if (match.textSimilarity !== null) textScores.push(match.textSimilarity);

    // Color compares text color only: media blocks have no visible text color.
    const deltaColor =
      refBlock.kind === "text"
        ? colorDelta(refBlock.styles?.color ?? "", buildBlock.styles?.color ?? "")
        : null;
    if (deltaColor !== null) colorScores.push(clamp01(1 - Math.min(1, deltaColor / 100)));
    const styleCmp = compareStyles(refBlock.styles ?? {}, buildBlock.styles ?? {});
    styleCompared += styleCmp.compared;
    styleEqual += styleCmp.equal;

    const centerPx = rectCenterDistance(refBlock.rect, buildBlock.rect);
    const centerNorm = clamp01(centerPx / diagonal);
    const issues: string[] = [];
    if (match.textSimilarity !== null && match.textSimilarity < 0.999) {
      issues.push(`text differs (Dice ${roundTo(match.textSimilarity, 2)})`);
    }
    if (centerPx > 0.5) issues.push(`position delta ${roundTo(centerPx, 1)}px`);
    if (match.overlap < 0.99) issues.push(`overlap ${roundTo(match.overlap, 2)}`);
    if (match.size < 0.99) issues.push(`size ratio ${roundTo(match.size, 2)}`);
    if (deltaColor !== null && deltaColor >= 0.5) {
      issues.push(`color delta ${roundTo(deltaColor, 1)} (CIEDE2000)`);
    }
    if (styleCmp.changed.length > 0) issues.push(`style changed: ${styleCmp.changed.join(", ")}`);
    if (issues.length === 0) continue;

    const severityParts: number[] = [];
    if (match.textSimilarity !== null) severityParts.push(clamp01(1 - match.textSimilarity));
    severityParts.push(clamp01(1 - match.overlap), centerNorm, clamp01(1 - match.size));
    if (deltaColor !== null) severityParts.push(clamp01(deltaColor / 100));
    if (styleCmp.compared > 0) {
      severityParts.push(clamp01((styleCmp.compared - styleCmp.equal) / styleCmp.compared));
    }
    rawDeltas.push({
      status: "matched",
      kind: refBlock.kind,
      label: blockLabel(refBlock),
      referenceIndex: match.referenceIndex,
      buildIndex: match.buildIndex,
      referenceRect: refBlock.rect,
      buildRect: buildBlock.rect,
      rectDelta: rectDelta(refBlock.rect, buildBlock.rect),
      textSimilarity: match.textSimilarity,
      overlap: match.overlap,
      colorDelta: deltaColor,
      changedStyles: styleCmp.changed,
      issues,
      severity: clamp01(Math.max(0, ...severityParts)),
    });
  }

  for (let i = 0; i < reference.length; i++) {
    if (matchedRef.has(i)) continue;
    const block = reference[i]!;
    rawDeltas.push({
      status: "reference-only",
      kind: block.kind,
      label: blockLabel(block),
      referenceIndex: i,
      buildIndex: null,
      referenceRect: block.rect,
      buildRect: null,
      rectDelta: null,
      textSimilarity: null,
      overlap: null,
      colorDelta: null,
      changedStyles: [],
      issues: ["missing from build"],
      severity: 1,
    });
  }
  for (let j = 0; j < build.length; j++) {
    if (matchedBuild.has(j)) continue;
    const block = build[j]!;
    rawDeltas.push({
      status: "build-only",
      kind: block.kind,
      label: blockLabel(block),
      referenceIndex: null,
      buildIndex: j,
      referenceRect: null,
      buildRect: block.rect,
      rectDelta: null,
      textSimilarity: null,
      overlap: null,
      colorDelta: null,
      changedStyles: [],
      issues: ["extra in build"],
      severity: 1,
    });
  }

  rawDeltas.sort((a, b) => {
    if (b.severity !== a.severity) return b.severity - a.severity;
    const ar = a.referenceIndex ?? Number.MAX_SAFE_INTEGER;
    const br = b.referenceIndex ?? Number.MAX_SAFE_INTEGER;
    if (ar !== br) return ar - br;
    const ab = a.buildIndex ?? Number.MAX_SAFE_INTEGER;
    const bb = b.buildIndex ?? Number.MAX_SAFE_INTEGER;
    if (ab !== bb) return ab - bb;
    return a.label.localeCompare(b.label);
  });

  const cap = clampInt(opts.maxDeltas, 1, FIDELITY_LIMITS.deltaCap, FIDELITY_LIMITS.deltaCap);
  const deltas = rawDeltas.slice(0, cap);

  const mean = (values: number[]): number | null =>
    values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;

  const metrics: FidelityMetrics = {
    blockMatch: totalArea > 0 ? clamp01((2 * matchedArea) / totalArea) : null,
    text: mean(textScores),
    position: mean(positionScores),
    overlap: mean(overlapScores),
    size: mean(sizeScores),
    color: mean(colorScores),
    style: styleCompared > 0 ? clamp01(styleEqual / styleCompared) : null,
  };

  const limitations: string[] = [];
  if (truncated) {
    limitations.push(
      "Block extraction was truncated (maxBlocks/scan cap or text/style limits); metrics cover only the collected blocks.",
    );
  }
  if (rawDeltas.length > deltas.length) {
    limitations.push(
      `Deltas were capped at the ${deltas.length} worst of ${rawDeltas.length} entries.`,
    );
  }

  return {
    status: "comparable",
    metrics,
    counts: countsBase(matches.length),
    deltas,
    limitations,
  };
}

// ---- extraction (page-side snippet + Node-side sanitizer) -----------------

export interface RawBlockExtraction {
  blocks: Array<{
    kind: "text" | "media";
    tag: string;
    text?: string;
    rect: { x: number; y: number; width: number; height: number };
    styles: Record<string, string>;
  }>;
  truncated: boolean;
  textTruncated: boolean;
  styleTruncated: boolean;
  scanned: number;
}

export interface FidelityExtraction {
  blocks: FidelityBlock[];
  truncated: boolean;
  textTruncated: boolean;
  styleTruncated: boolean;
  scanned: number;
}

/**
 * Init script registered before any page script runs. Captures pristine
 * intrinsics into a frozen object installed under a random non-enumerable,
 * non-writable, non-configurable global key so a hostile page cannot find and
 * overwrite the DOM probes or String/Number helpers used by the extraction and
 * wait snippets.
 */
export function fidelityTamperGuardSource(key: string): string {
  return `(function(key){try{var g=globalThis;var O=g.Object;var R=g.Reflect;var dp=g.Document&&g.Document.prototype;var ep=g.Element&&g.Element.prototype;var et=g.EventTarget&&g.EventTarget.prototype;var sp=g.String&&g.String.prototype;var guard={defineProperty:O.defineProperty,apply:R&&R.apply,querySelectorAll:(dp&&dp.querySelectorAll)||(ep&&ep.querySelectorAll)||null,closest:(ep&&ep.closest)||null,getBoundingClientRect:(ep&&ep.getBoundingClientRect)||null,checkVisibility:(ep&&ep.checkVisibility)||null,getComputedStyle:g.getComputedStyle||null,setTimeout:g.setTimeout||null,addEventListener:(et&&et.addEventListener)||null,String:g.String,Number:g.Number,parseFloat:g.parseFloat,stringReplace:sp&&sp.replace,stringSlice:sp&&sp.slice,stringTrim:sp&&sp.trim,stringToLowerCase:sp&&sp.toLowerCase,stringSearch:sp&&sp.search,numberIsFinite:g.Number&&g.Number.isFinite,mathRound:g.Math&&g.Math.round,mathMin:g.Math&&g.Math.min,mathMax:g.Math&&g.Math.max,mathFloor:g.Math&&g.Math.floor};O.freeze(guard);O.defineProperty(g,key,{value:guard,writable:false,configurable:false,enumerable:false});}catch(e){}})(${JSON.stringify(key)});`;
}

/**
 * Runs IN THE PAGE via page.evaluate(EXTRACT_BLOCKS_SNIPPET, {...}).
 * Self-contained (plain function + globalThis, no outer references); every
 * per-element probe is try/caught so a hostile page degrades to fewer blocks.
 * Uses the tamper guard when present and never calls Array.prototype.push;
 * output size is bounded by maxBlocks, text/style caps and a payload budget.
 */
export const EXTRACT_BLOCKS_SNIPPET = function (arg: {
  maxBlocks?: number;
  maxTextChars?: number;
  maxStyleChars?: number;
  tamperGuardKey?: string;
}): RawBlockExtraction {
  const g = globalThis as any;
  const guard =
    arg && typeof arg.tamperGuardKey === "string" && arg.tamperGuardKey
      ? g[arg.tamperGuardKey]
      : null;
  const gApply = guard && typeof guard.apply === "function" ? guard.apply : null;
  const call = function (fn: any, self: any, args: any[]): any {
    if (typeof fn !== "function") return undefined;
    if (gApply) return gApply(fn, self, args);
    return fn.apply(self, args);
  };
  const Str: any = guard && typeof guard.String === "function" ? guard.String : String;
  const Num: any = guard && typeof guard.Number === "function" ? guard.Number : Number;
  const parseFloatFn: any =
    guard && typeof guard.parseFloat === "function" ? guard.parseFloat : parseFloat;
  const roundFn: any =
    guard && typeof guard.mathRound === "function" ? guard.mathRound : Math.round;
  const minFn: any = guard && typeof guard.mathMin === "function" ? guard.mathMin : Math.min;
  const maxFn: any = guard && typeof guard.mathMax === "function" ? guard.mathMax : Math.max;
  const finiteFn: any =
    guard && typeof guard.numberIsFinite === "function" ? guard.numberIsFinite : Number.isFinite;
  const sReplace = function (value: string, re: any, repl: any): string {
    if (guard && typeof guard.stringReplace === "function") {
      return call(guard.stringReplace, value, [re, repl]);
    }
    return value.replace(re, repl);
  };
  const sSlice = function (value: string, start: number, end?: number): string {
    if (guard && typeof guard.stringSlice === "function") {
      return call(guard.stringSlice, value, end === undefined ? [start] : [start, end]);
    }
    return end === undefined ? value.slice(start) : value.slice(start, end);
  };
  const sTrim = function (value: string): string {
    if (guard && typeof guard.stringTrim === "function") return call(guard.stringTrim, value, []);
    return value.trim();
  };
  const sLower = function (value: string): string {
    if (guard && typeof guard.stringToLower === "function") {
      return call(guard.stringToLower, value, []);
    }
    return value.toLowerCase();
  };
  const sSearch = function (value: string, re: any): number {
    if (guard && typeof guard.stringSearch === "function") {
      return call(guard.stringSearch, value, [re]);
    }
    return value.search(re);
  };
  const setItem = function (target: any, idx: number, value: any): void {
    if (guard && typeof guard.defineProperty === "function" && gApply) {
      gApply(guard.defineProperty, null, [
        target,
        Str(idx),
        { value: value, writable: true, enumerable: true, configurable: true },
      ]);
      return;
    }
    target[idx] = value;
  };
  const scrubBare = function (value: string): string {
    return sReplace(sReplace(value, /\/\/[^\s/]*@/g, "//"), /[?#][\s\S]*$/, "");
  };
  // Port of page-probe's scrubUrlValue: strip userinfo, query, hash and data
  // payloads before any clipping so a truncated credential URL cannot leak.
  const scrubUrlValue = function (value: any): string {
    const raw = sTrim(
      sReplace(
        sReplace(Str(value == null ? "" : value), /^[\s\u0000-\u001f\u007f-\u009f"'`]+/, ""),
        /[\s\u0000-\u001f\u007f-\u009f"'`]+$/,
        "",
      ),
    );
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? sTrim(sLower(Str(match[1]))) : "";
      mime = sSlice(
        sReplace(sReplace(mime, /[\s\u0000-\u001f\u007f]/g, ""), /[@:].*$/, ""),
        0,
        120,
      );
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = sLower(Str(opaque[1]));
      const body = sReplace(Str(opaque[2] || ""), /^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = sSearch(body, /https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(sSlice(body, httpIndex));
      return scheme + ":" + sReplace(scrubBare(body), /^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const prefix = scheme[1] + ":";
      let rest = sSlice(raw, prefix.length);
      if (sSlice(rest, 0, 2) === "//") {
        rest = sReplace(rest, /^\/\/[^\s/]*@/, "//");
      } else {
        rest = sReplace(rest, /^[^/@\s]+@/, "");
      }
      rest = sReplace(rest, /[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBare(raw);
  };
  const scrubText = function (value: any): string {
    let out = Str(value == null ? "" : value);
    out = sReplace(out, /data:[^\s"'`<>)]*/gi, function (m: string): string {
      return scrubUrlValue(m);
    });
    out = sReplace(
      out,
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem):|\/\/)[^\s"'`<>)]*/gi,
      function (m: string): string {
        return scrubUrlValue(m);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        out,
      )
    ) {
      out = sReplace(
        sReplace(
          sReplace(out, /([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//"),
          /(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g,
          "$1",
        ),
        /[?#][\s\S]*$/,
        "",
      );
    }
    return out;
  };
  const out: RawBlockExtraction = {
    blocks: [],
    truncated: false,
    textTruncated: false,
    styleTruncated: false,
    scanned: 0,
  };
  try {
    const doc = g.document;
    if (!doc) return out;
    const maxBlocks = minFn(1000, maxFn(1, Num(arg && arg.maxBlocks) || 400));
    const maxText = minFn(400, maxFn(16, Num(arg && arg.maxTextChars) || 160));
    const maxStyle = minFn(300, maxFn(16, Num(arg && arg.maxStyleChars) || 120));
    const maxPayload = 2_000_000;
    // Keep in sync with FIDELITY_STYLE_PROPS (pinned by tests).
    const styleKeys = [
      "color",
      "backgroundColor",
      "fontFamily",
      "fontSize",
      "fontWeight",
      "lineHeight",
      "letterSpacing",
      "textAlign",
      "textTransform",
      "opacity",
      "display",
      "position",
      "borderRadius",
      "borderTopWidth",
      "borderRightWidth",
      "borderBottomWidth",
      "borderLeftWidth",
      "borderTopColor",
      "borderRightColor",
      "borderBottomColor",
      "borderLeftColor",
      "boxShadow",
      "marginTop",
      "marginRight",
      "marginBottom",
      "marginLeft",
      "paddingTop",
      "paddingRight",
      "paddingBottom",
      "paddingLeft",
    ];
    const skipTags: Record<string, number> = {
      script: 1,
      style: 1,
      noscript: 1,
      template: 1,
      head: 1,
      meta: 1,
      link: 1,
      title: 1,
    };
    const mediaTags: Record<string, number> = { img: 1, svg: 1, canvas: 1, video: 1 };
    const scanLimit = 20000;
    const scrollX = Num(g.scrollX) || 0;
    const scrollY = Num(g.scrollY) || 0;
    const round2 = function (n: number): number {
      const value = Num(n);
      return roundFn((finiteFn(value) ? value : 0) * 100) / 100;
    };
    const queryAll = function (root: any, selector: string): any {
      if (guard && typeof guard.querySelectorAll === "function") {
        return call(guard.querySelectorAll, root, [selector]);
      }
      return root.querySelectorAll(selector);
    };
    const computedStyleOf = function (el: any): any {
      if (guard && typeof guard.getComputedStyle === "function") {
        return call(guard.getComputedStyle, g, [el]);
      }
      return g.getComputedStyle(el);
    };
    const rectOf = function (el: any): any {
      if (guard && typeof guard.getBoundingClientRect === "function") {
        return call(guard.getBoundingClientRect, el, []);
      }
      return el.getBoundingClientRect();
    };
    const closestOf = function (el: any, selector: string): any {
      if (guard && typeof guard.closest === "function") {
        return call(guard.closest, el, [selector]);
      }
      return el.closest(selector);
    };
    // Element.checkVisibility is called through the guard's captured native
    // reference (page overrides cannot reach it) and trusted only when it
    // returns false: Chromium reports near-zero opacity chains as visible, so
    // the bounded ancestor walk (up to 16 ancestors, cumulative opacity <= 0.05
    // counts as hidden) always runs before a block is kept.
    const isHidden = function (el: any, ownOpacity: number): boolean {
      try {
        if (guard && typeof guard.checkVisibility === "function") {
          const visible = call(guard.checkVisibility, el, [
            { checkOpacity: true, checkVisibilityCSS: true },
          ]);
          if (visible === false) return true;
        }
      } catch {
        /* fall through to the bounded ancestor walk */
      }
      let cumulative = ownOpacity;
      let parent: any = null;
      try {
        parent = el ? el.parentElement : null;
      } catch {
        parent = null;
      }
      let depth = 0;
      while (parent && depth < 16) {
        try {
          const pcs = computedStyleOf(parent);
          if (pcs) {
            const pdisplay = Str(pcs.display || "");
            if (pdisplay === "none") return true;
            const pvisibility = Str(pcs.visibility || "");
            if (pvisibility === "hidden" || pvisibility === "collapse") return true;
            const popacity = parseFloatFn(Str(pcs.opacity || "1"));
            if (finiteFn(popacity)) cumulative *= popacity;
            if (cumulative <= 0.05) return true;
          }
        } catch {
          /* unreadable ancestor style: keep walking */
        }
        try {
          parent = parent.parentElement;
        } catch {
          parent = null;
        }
        depth++;
      }
      return cumulative <= 0.05;
    };
    const readStyles = function (cs: any): Record<string, string> {
      const styles: Record<string, string> = {};
      for (let s = 0; s < styleKeys.length; s++) {
        const key = styleKeys[s]!;
        let value = "";
        try {
          const raw = cs ? cs[key] : "";
          const text = Str(raw == null ? "" : raw);
          if (text.length > 200_000) {
            out.styleTruncated = true;
            continue;
          }
          value = sTrim(sReplace(text, /\s+/g, " "));
        } catch {
          value = "";
        }
        if (!value) continue;
        value = sTrim(scrubText(value));
        if (value.length > maxStyle) {
          out.styleTruncated = true;
          value = sSlice(value, 0, maxStyle);
        }
        if (value) styles[key] = value;
      }
      return styles;
    };

    let all: any = null;
    try {
      all = queryAll(doc, "*");
    } catch {
      return out;
    }
    const rawTotal = Num(all && all.length) || 0;
    if (rawTotal > scanLimit) out.truncated = true;
    const total = minFn(rawTotal, scanLimit);
    let blockCount = 0;
    let payloadChars = 0;
    for (let index = 0; index < total; index++) {
      let el: any = null;
      try {
        el = all[index];
      } catch {
        continue;
      }
      if (!el) continue;
      let tag = "";
      try {
        tag = sSlice(sLower(Str(el.tagName || "")), 0, 24);
      } catch {
        continue;
      }
      if (!tag || skipTags[tag] === 1) continue;
      const isMedia = mediaTags[tag] === 1;
      let text = "";
      if (!isMedia) {
        let parts = "";
        let overflow = false;
        try {
          const nodes = el.childNodes || [];
          const nodeTotal = minFn(Num(nodes.length) || 0, 2000);
          for (let k = 0; k < nodeTotal; k++) {
            const node = nodes[k];
            if (node && node.nodeType === 3) {
              parts += Str(node.nodeValue || "") + " ";
              if (parts.length > 200_000) {
                overflow = true;
                break;
              }
            }
          }
        } catch {
          parts = "";
          overflow = false;
        }
        if (overflow) {
          out.textTruncated = true;
          continue;
        }
        text = sTrim(sReplace(scrubText(parts), /\s+/g, " "));
        if (!text) continue;
        try {
          if (closestOf(el, "svg")) continue;
        } catch {
          /* closest unavailable: keep the block */
        }
      }
      let cs: any = null;
      let rect: any = null;
      try {
        cs = computedStyleOf(el);
        if (!cs) continue;
        const display = Str(cs.display || "");
        const visibility = Str(cs.visibility || "");
        if (display === "none" || visibility === "hidden" || visibility === "collapse") continue;
        const opacity = parseFloatFn(Str(cs.opacity || "1"));
        if (finiteFn(opacity) && opacity <= 0.05) continue;
        if (isHidden(el, finiteFn(opacity) ? opacity : 1)) continue;
        rect = rectOf(el);
      } catch {
        continue;
      }
      if (!rect || !(Num(rect.width) > 0.5 && Num(rect.height) > 0.5)) continue;
      if (blockCount >= maxBlocks) {
        out.truncated = true;
        break;
      }
      if (text.length > maxText) {
        out.textTruncated = true;
        text = sSlice(text, 0, maxText);
      }
      const styles = readStyles(cs);
      let styleChars = 0;
      for (let si = 0; si < styleKeys.length; si++) {
        const styleKey = styleKeys[si]!;
        const styleValue = styles[styleKey];
        if (typeof styleValue === "string") styleChars += styleKey.length + styleValue.length + 4;
      }
      const blockChars = tag.length + text.length + styleChars + 96;
      if (payloadChars + blockChars > maxPayload) {
        out.truncated = true;
        break;
      }
      payloadChars += blockChars;
      const block: RawBlockExtraction["blocks"][number] = {
        kind: isMedia ? "media" : "text",
        tag,
        rect: {
          x: round2((Num(rect.left) || 0) + scrollX),
          y: round2((Num(rect.top) || 0) + scrollY),
          width: round2(Num(rect.width) || 0),
          height: round2(Num(rect.height) || 0),
        },
        styles,
      };
      if (!isMedia) block.text = text;
      setItem(out.blocks, blockCount, block);
      blockCount++;
    }
    out.scanned = total;
  } catch {
    return out;
  }
  return out;
};

/** Runs IN THE PAGE to wait (bounded) for fonts and incomplete images. */
export const WAIT_READY_SNIPPET = async function (arg: {
  timeoutMs?: number;
  tamperGuardKey?: string;
}): Promise<boolean> {
  const g = globalThis as any;
  const doc = g.document;
  const guard =
    arg && typeof arg.tamperGuardKey === "string" && arg.tamperGuardKey
      ? g[arg.tamperGuardKey]
      : null;
  const gApply = guard && typeof guard.apply === "function" ? guard.apply : null;
  const call = function (fn: any, self: any, args: any[]): any {
    if (typeof fn !== "function") return undefined;
    if (gApply) return gApply(fn, self, args);
    return fn.apply(self, args);
  };
  const Str: any = guard && typeof guard.String === "function" ? guard.String : String;
  const Num: any = guard && typeof guard.Number === "function" ? guard.Number : Number;
  const finiteFn: any =
    guard && typeof guard.numberIsFinite === "function" ? guard.numberIsFinite : Number.isFinite;
  const minFn: any = guard && typeof guard.mathMin === "function" ? guard.mathMin : Math.min;
  const maxFn: any = guard && typeof guard.mathMax === "function" ? guard.mathMax : Math.max;
  const floorFn: any = guard && typeof guard.mathFloor === "function" ? guard.mathFloor : Math.floor;
  const timeoutMs = minFn(5000, maxFn(0, Num(arg && arg.timeoutMs) || 1500));
  const schedule = function (fn: () => void, ms: number): void {
    if (guard && typeof guard.setTimeout === "function" && gApply) {
      gApply(guard.setTimeout, g, [fn, ms]);
      return;
    }
    g.setTimeout(fn, ms);
  };
  const wait = function (ms: number): Promise<boolean> {
    return new Promise<boolean>(function (resolve) {
      try {
        schedule(function () {
          resolve(false);
        }, ms);
      } catch {
        resolve(false);
      }
    });
  };
  const pushSafe = function (target: any[], value: any): void {
    const idx = target.length;
    if (guard && typeof guard.defineProperty === "function" && gApply) {
      gApply(guard.defineProperty, null, [
        target,
        Str(idx),
        { value: value, writable: true, enumerable: true, configurable: true },
      ]);
      return;
    }
    target[idx] = value;
  };
  try {
    if (doc && doc.fonts && doc.fonts.ready) {
      await Promise.race([
        doc.fonts.ready.then(function () {
          return true;
        }),
        wait(timeoutMs),
      ]);
    }
    // Cap the image count BEFORE indexing; never Array.from() a hostile
    // document.images collection.
    let images: any = null;
    try {
      images = doc && doc.images ? doc.images : null;
    } catch {
      images = null;
    }
    let imageCount = 0;
    try {
      const rawCount = Num(images && images.length);
      imageCount = finiteFn(rawCount)
        ? minFn(100, maxFn(0, floorFn(rawCount)))
        : 0;
    } catch {
      imageCount = 0;
    }
    const pending: any[] = [];
    for (let i = 0; i < imageCount; i++) {
      let img: any = null;
      try {
        img = images[i];
      } catch {
        img = null;
      }
      if (!img) continue;
      let complete = true;
      try {
        complete = !!img.complete;
      } catch {
        complete = true;
      }
      if (!complete) pushSafe(pending, img);
    }
    if (pending.length > 0) {
      const waits: Array<Promise<void>> = [];
      for (let i = 0; i < pending.length; i++) {
        const img = pending[i];
        const p = new Promise<void>(function (resolve) {
          let done = false;
          const finish = function (): void {
            if (done) return;
            done = true;
            resolve();
          };
          try {
            if (guard && typeof guard.addEventListener === "function" && gApply) {
              gApply(guard.addEventListener, img, ["load", finish, { once: true }]);
              gApply(guard.addEventListener, img, ["error", finish, { once: true }]);
            } else if (typeof img.addEventListener === "function") {
              img.addEventListener("load", finish, { once: true });
              img.addEventListener("error", finish, { once: true });
            } else {
              finish();
            }
          } catch {
            finish();
          }
        });
        pushSafe(waits as any, p);
      }
      await Promise.race([Promise.all(waits), wait(timeoutMs)]);
    }
  } catch {
    /* readiness wait is best-effort */
  }
  return true;
};

/** Node-side trust boundary for page-extracted data (bounded + allowlisted). */
export function sanitizeBlockExtraction(
  raw: unknown,
  maxBlocks?: number,
): FidelityExtraction {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const list = Array.isArray(source.blocks) ? source.blocks : [];
  const limit = clampInt(
    maxBlocks,
    1,
    FIDELITY_LIMITS.maxBlocks,
    FIDELITY_LIMITS.defaultMaxBlocks,
  );
  const blocks: FidelityBlock[] = [];
  let capHit = false;
  for (const item of list) {
    if (blocks.length >= limit) {
      capHit = true;
      break;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind === "text" || rec.kind === "media" ? rec.kind : null;
    if (!kind) continue;
    const rectRaw = rec.rect && typeof rec.rect === "object" ? (rec.rect as Record<string, unknown>) : null;
    if (!rectRaw) continue;
    const x = finite(rectRaw.x);
    const y = finite(rectRaw.y);
    const width = finite(rectRaw.width);
    const height = finite(rectRaw.height);
    if (!(width > 0 && height > 0)) continue;
    const tagRaw =
      typeof rec.tag === "string" && rec.tag.trim() ? rec.tag.trim() : "node";
    const tag =
      redactUrlsInText(tagRaw).toLowerCase().slice(0, 24) || "node";
    const styles: Record<string, string> = {};
    if (rec.styles && typeof rec.styles === "object") {
      const styleSource = rec.styles as Record<string, unknown>;
      for (const prop of FIDELITY_STYLE_PROPS) {
        const value = styleSource[prop];
        if (typeof value !== "string") continue;
        // Redact before clipping to keep truncated url(...) credentials out.
        const trimmed = redactCssUrls(value.trim()).slice(0, FIDELITY_LIMITS.maxStyleChars);
        if (trimmed) styles[prop] = trimmed;
      }
    }
    const block: FidelityBlock = { kind, tag, rect: { x, y, width, height }, styles };
    if (kind === "text") {
      const rawText = typeof rec.text === "string" ? rec.text : "";
      const normalized = rawText.replace(/\s+/g, " ").trim();
      const text = redactUrlsInText(normalized).slice(0, FIDELITY_LIMITS.maxTextChars);
      if (!text) continue;
      block.text = text;
    }
    blocks.push(block);
  }
  return {
    blocks,
    truncated: source.truncated === true || capHit,
    textTruncated: source.textTruncated === true,
    styleTruncated: source.styleTruncated === true,
    scanned:
      typeof source.scanned === "number" && Number.isFinite(source.scanned)
        ? Math.max(0, Math.floor(source.scanned))
        : 0,
  };
}

// ---- browser comparator ---------------------------------------------------

// Decodes both PNGs with the browser's own canvas on a blank comparator page
// (never the build page, so page scripts cannot shadow the decoding APIs).
function pixelComparatorSource(): string {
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
        width: bitmap.width,
        height: bitmap.height,
        data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data,
      };
    };
    try {
      const ref = await decode(arg.reference);
      const build = await decode(arg.build);
      if (ref.width !== build.width || ref.height !== build.height) {
        return {
          mismatch: {
            reference: { width: ref.width, height: ref.height },
            build: { width: build.width, height: build.height },
          },
        };
      }
      const threshold = Math.max(0, Math.min(1, Number(arg.threshold) || 0));
      const metrics = (${diffRgbaYiq.toString()})(ref.data, build.data, threshold);
      return {
        width: ref.width,
        height: ref.height,
        changedPixelFraction: metrics.changedPixelFraction,
        meanAbsoluteChannelError: metrics.meanAbsoluteChannelError,
        threshold,
      };
    } catch (err) {
      return { error: String(err && err.message ? err.message : err) };
    }
  }`;
}

function parsePixelResult(
  raw: unknown,
  threshold: number,
): { pixel: FidelityPixelResult | null; limitation: string | null } {
  if (!raw || typeof raw !== "object") {
    return { pixel: null, limitation: "Visual pixel comparison returned no data." };
  }
  const rec = raw as Record<string, unknown>;
  if (rec.mismatch && typeof rec.mismatch === "object") {
    const mismatch = rec.mismatch as Record<string, any>;
    const refW = Math.round(Number(mismatch?.reference?.width) || 0);
    const refH = Math.round(Number(mismatch?.reference?.height) || 0);
    const buildW = Math.round(Number(mismatch?.build?.width) || 0);
    const buildH = Math.round(Number(mismatch?.build?.height) || 0);
    return {
      pixel: null,
      limitation: `Visual pixel comparison skipped: screenshot dimensions differ (reference ${refW}x${refH}, build ${buildW}x${buildH}).`,
    };
  }
  if (rec.error) {
    return {
      pixel: null,
      limitation: `Visual pixel comparison unavailable: ${sanitizeFidelityReason(String(rec.error))}.`,
    };
  }
  const width = Math.round(Number(rec.width));
  const height = Math.round(Number(rec.height));
  const changedPixelFraction = Number(rec.changedPixelFraction);
  const meanAbsoluteChannelError = Number(rec.meanAbsoluteChannelError);
  if (
    !(width > 0) ||
    !(height > 0) ||
    !Number.isFinite(changedPixelFraction) ||
    !Number.isFinite(meanAbsoluteChannelError)
  ) {
    return {
      pixel: null,
      limitation: "Visual pixel comparison returned incomplete metrics.",
    };
  }
  return {
    pixel: {
      width,
      height,
      changedPixelFraction: clamp01(changedPixelFraction),
      meanAbsoluteChannelError: clamp01(meanAbsoluteChannelError),
      threshold,
    },
    limitation: null,
  };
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
    return Math.min(FIDELITY_LIMITS.maxTimeoutMs, Math.max(1, Math.round(n)));
  }
  return FIDELITY_LIMITS.defaultTimeoutMs;
}

const closeWithinGrace = async (target: { close(): unknown } | undefined): Promise<void> => {
  if (!target) return;
  await Promise.race([
    Promise.resolve()
      .then(() => target.close())
      .catch(() => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FIDELITY_LIMITS.closeGraceMs);
      timer.unref?.();
    }),
  ]);
};

// ---- orchestrator ---------------------------------------------------------

export async function verifyFidelity(args: VerifyFidelityOptions): Promise<FidelityResult> {
  const inconclusive = (
    reason: string,
    extraLimitations: string[] = [],
  ): FidelityResult => {
    const safe = sanitizeFidelityReason(reason) || "fidelity verification failed";
    return {
      status: "inconclusive",
      metrics: emptyFidelityMetrics(),
      counts: emptyCounts(),
      deltas: [],
      pixel: null,
      limitations: [safe, ...extraLimitations],
      error: safe,
    };
  };
  if (
    typeof args?.referenceUrl !== "string" ||
    !args.referenceUrl.trim() ||
    typeof args?.buildUrl !== "string" ||
    !args.buildUrl.trim()
  ) {
    return inconclusive("fidelity verification requires referenceUrl and buildUrl.");
  }

  const cancelReason = "fidelity verification was cancelled by the client.";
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
        const timer = setTimeout(resolve, FIDELITY_LIMITS.closeGraceMs);
        timer.unref?.();
      }),
    ]);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDeadline!: (result: FidelityResult) => void;
  const deadlineHit = new Promise<FidelityResult>((resolve) => {
    resolveDeadline = resolve;
  });
  timer = setTimeout(() => {
    if (disposed) return;
    disposed = true;
    disposedReason = `fidelity verification exceeded its ${budget}ms deadline; the run was abandoned and its browser resources were closed.`;
    stopController.abort();
    resolveDeadline(inconclusive(disposedReason));
  }, budget);
  timer.unref?.();

  // A client abort races like the deadline; the finally still owns closing
  // the browser/contexts and the abort wakes any settle wait promptly.
  let resolveCancelled!: (result: FidelityResult) => void;
  const cancelledHit = new Promise<FidelityResult>((resolve) => {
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

  const work = (async (): Promise<FidelityResult> => {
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
          `could not launch Chromium for fidelity verification: ${messageOf(err)}`,
        );
      }
      if (stopped()) return inconclusive(stopReason());

      const profile = resolveViewport(args.viewport);
      const { width, height, ...contextOpts } = profile;
      const viewport = { width, height };
      const waitStrategy: WaitStrategy = args.waitStrategy ?? "load";
      const maxBlocks = clampInt(
        args.maxBlocks,
        1,
        FIDELITY_LIMITS.maxBlocks,
        FIDELITY_LIMITS.defaultMaxBlocks,
      );
      const includePixels = args.includePixels !== false;
      // Opaque random key: no predictable prefix for page scripts to scan for.
      const tamperGuardKey = randomUUID().replace(/-/g, "");

      const capture = async (
        url: string,
        side: "reference" | "build",
      ): Promise<{
        raw: unknown;
        shot: any;
        shotError: string | null;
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
        if (typeof page?.addInitScript === "function") {
          await page.addInitScript(fidelityTamperGuardSource(tamperGuardKey));
        }
        if (stopped()) throw abortError();
        try {
          await page.goto(url, {
            waitUntil: waitStrategy,
            timeout: FIDELITY_LIMITS.gotoTimeoutMs,
          });
        } catch (err) {
          throw new Error(`could not load the ${side} page: ${messageOf(err)}`);
        }
        if (stopped()) throw abortError();
        await settle(page, FIDELITY_LIMITS.settleMs, stopController.signal);
        if (stopped()) throw abortError();
        try {
          await page.evaluate(WAIT_READY_SNIPPET, {
            timeoutMs: FIDELITY_LIMITS.readyWaitMs,
            tamperGuardKey,
          });
        } catch {
          /* readiness wait is best-effort */
        }
        if (stopped()) throw abortError();
        let shot: any = null;
        let shotError: string | null = null;
        if (includePixels) {
          try {
            shot = await page.screenshot({ fullPage: false });
          } catch (err) {
            shotError = sanitizeFidelityReason(messageOf(err));
          }
        }
        if (stopped()) throw abortError();
        let raw: unknown;
        try {
          raw = await page.evaluate(EXTRACT_BLOCKS_SNIPPET, {
            maxBlocks,
            maxTextChars: FIDELITY_LIMITS.maxTextChars,
            maxStyleChars: FIDELITY_LIMITS.maxStyleChars,
            tamperGuardKey,
          });
        } catch (err) {
          if (stopped()) throw abortError();
          throw new Error(
            `could not extract DOM blocks from the ${side} page: ${messageOf(err)}`,
          );
        }
        if (stopped()) throw abortError();
        return { raw, shot, shotError };
      };

      const refCapture = await capture(args.referenceUrl, "reference");
      if (stopped()) return inconclusive(stopReason());
      const buildCapture = await capture(args.buildUrl, "build");
      if (stopped()) return inconclusive(stopReason());

      const refExt = sanitizeBlockExtraction(refCapture.raw, maxBlocks);
      const buildExt = sanitizeBlockExtraction(buildCapture.raw, maxBlocks);
      const truncated =
        refExt.truncated ||
        buildExt.truncated ||
        refExt.textTruncated ||
        buildExt.textTruncated ||
        refExt.styleTruncated ||
        buildExt.styleTruncated;
      const comparison = compareFidelityBlocks({
        reference: refExt.blocks,
        build: buildExt.blocks,
        viewport,
        truncated,
      });

      const limitations = [
        LIMITATIONS.evidenceOnly,
        LIMITATIONS.blocks,
        LIMITATIONS.offscreen,
        ...comparison.limitations,
      ];
      if (refExt.textTruncated || buildExt.textTruncated) {
        limitations.push(
          `Some block text exceeded ${FIDELITY_LIMITS.maxTextChars} characters and was truncated.`,
        );
      }
      if (refExt.styleTruncated || buildExt.styleTruncated) {
        limitations.push(
          `Some style values exceeded ${FIDELITY_LIMITS.maxStyleChars} characters and were truncated.`,
        );
      }

      let pixel: FidelityPixelResult | null = null;
      if (!includePixels) {
        limitations.push("Visual pixel comparison skipped (includePixels=false).");
      } else if (!refCapture.shot || !buildCapture.shot) {
        const detail =
          refCapture.shotError || buildCapture.shotError || "viewport screenshot unavailable";
        limitations.push(
          `Visual pixel comparison skipped: a viewport screenshot could not be captured (${detail}).`,
        );
      } else {
        try {
          if (stopped()) return inconclusive(stopReason());
          const comparatorContext = own(
            await browser.newContext({ serviceWorkers: "block" }),
          );
          if (stopped()) return inconclusive(stopReason());
          const comparatorPage = own(await comparatorContext.newPage());
          if (typeof comparatorPage?.setDefaultTimeout === "function") {
            comparatorPage.setDefaultTimeout(15_000);
          }
          await comparatorPage.goto("about:blank", { waitUntil: "load", timeout: 10_000 });
          if (stopped()) return inconclusive(stopReason());
          const compareFn = new Function(`return (${pixelComparatorSource()});`)() as (
            arg: unknown,
          ) => unknown;
          const rawPixel = await comparatorPage.evaluate(compareFn, {
            reference: `data:image/png;base64,${Buffer.from(refCapture.shot).toString("base64")}`,
            build: `data:image/png;base64,${Buffer.from(buildCapture.shot).toString("base64")}`,
            threshold: FIDELITY_LIMITS.pixelThreshold,
          });
          if (stopped()) return inconclusive(stopReason());
          const parsed = parsePixelResult(rawPixel, FIDELITY_LIMITS.pixelThreshold);
          if (parsed.pixel) {
            pixel = parsed.pixel;
            limitations.push(LIMITATIONS.noAntiAlias, LIMITATIONS.fixedViewport);
          } else if (parsed.limitation) {
            limitations.push(parsed.limitation);
          }
        } catch (err) {
          limitations.push(
            `Visual pixel comparison unavailable: ${sanitizeFidelityReason(messageOf(err))}.`,
          );
        }
      }

      return {
        status: comparison.status,
        metrics: comparison.metrics,
        counts: comparison.counts,
        deltas: comparison.deltas,
        pixel,
        limitations,
        ...(comparison.error ? { error: comparison.error } : {}),
      };
    } catch (err) {
      if (stopped()) return inconclusive(stopReason());
      return inconclusive(`fidelity verification failed: ${messageOf(err)}`);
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
