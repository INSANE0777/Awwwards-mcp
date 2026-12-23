import {
  MOTION_EVIDENCE_LIMITS,
  normalizeMotionEvidence,
  pruneGraphReferences,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
  sampleEndpointPreserving,
  type MotionEvidenceGraph,
  type MotionGapCode,
  type MotionPropertyChannel,
  type MotionScene,
  type MotionTextAnimation,
  type MotionTiming,
  type MotionTrackEvidence,
  type MotionVisualTrack,
} from "./motion-evidence.js";
import { buildMotionEvidenceGraph } from "./motion-graph.js";
import type { CdpAnimationEvent } from "./motion-cdp.js";
import {
  installMotionRecorder,
  type MotionRecorderSession,
  type RawRuntimeCapture,
} from "./motion-recorder.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

export const MACRO_LIMITS = {
  maxFrames: 240,
  defaultDurationMs: 8000,
  maxDurationMs: 15000,
  maxBytes: 24_000_000,
  maxScenes: 40,
  maxTextSamples: 24,
  maxTextChars: 120,
  minSceneMs: 120,
} as const;

export interface FilmstripFrame {
  atMs: number;
  scrollY: number;
  shotHash: string;
  signature: number[];
  changedFraction: number;
  rects?: { selector: string; x: number; y: number; width: number; height: number }[];
  viewport?: { width: number; height: number };
}

export interface MacroRawCapture {
  durationMs: number;
  frames: FilmstripFrame[];
  textSamples: { selector: string; atMs: number; text: string }[];
  svgSamples: {
    selector: string;
    atMs: number;
    strokeDashoffset: string | null;
    strokeDasharray?: string | null;
    dHash: string | null;
    dTruncated?: boolean;
  }[];
  scenes: MotionScene[];
  textAnimations: MotionTextAnimation[];
  visualTracks: MotionVisualTrack[];
  truncated: boolean;
  limitations: string[];
}

export interface MacroCaptureOptions {
  fps?: 30 | 60;
  durationMs?: number;
  viewport?: ViewportName;
  reducedMotion?: boolean;
  loader?: () => Promise<any>;
  proxyServer?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  registerCleanup?: (close: () => unknown) => void;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const clampNumber = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = finiteNumber(value);
  if (n === null) return fallback;
  return Math.min(max, Math.max(min, n));
};
const roundTo = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  const out = Math.round(value * factor) / factor;
  return Object.is(out, -0) ? 0 : out;
};
const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

function sanitizeSignature(raw: unknown): number[] {
  const out = new Array<number>(64).fill(0);
  if (!Array.isArray(raw)) return out;
  const len = Math.min(64, raw.length);
  for (let i = 0; i < len; i++) {
    const n = finiteNumber(raw[i]);
    out[i] = n === null ? 0 : n;
  }
  return out;
}

function meanAbsDiff(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const av = finiteNumber(a[i]) ?? 0;
    const bv = finiteNumber(b[i]) ?? 0;
    sum += Math.abs(av - bv);
  }
  return sum / len;
}

function hashSignature(signature: number[], cells?: number[] | null): string {
  let h = 2166136261;
  const indices = cells && cells.length > 0 ? cells : null;
  if (indices) {
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k]!;
      const value = Math.round(clamp01(finiteNumber(signature[idx]) ?? 0) * 255) & 255;
      h ^= value;
      h = Math.imul(h, 16777619) >>> 0;
    }
  } else if (cells && cells.length === 0) {
    // ROI exists but intersects no grid cell; keep a stable empty hash.
  } else {
    for (let i = 0; i < signature.length; i++) {
      const value = Math.round(clamp01(finiteNumber(signature[i]) ?? 0) * 255) & 255;
      h ^= value;
      h = Math.imul(h, 16777619) >>> 0;
    }
  }
  return h.toString(16).padStart(8, "0");
}

function meanAbsDiffCells(a: number[], b: number[], cells: number[] | null): number {
  if (cells && cells.length === 0) return 0;
  if (!cells) return meanAbsDiff(a, b);
  let sum = 0;
  for (let k = 0; k < cells.length; k++) {
    const idx = cells[k]!;
    const av = finiteNumber(a[idx]) ?? 0;
    const bv = finiteNumber(b[idx]) ?? 0;
    sum += Math.abs(av - bv);
  }
  return cells.length > 0 ? sum / cells.length : 0;
}

function boundarySignatureDiff(
  frames: { atMs: number; signature: number[] }[],
  boundaryMs: number,
): number {
  if (frames.length === 0) return 0;
  if (frames.length === 1) return 0;
  let leftIdx = 0;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]!.atMs < boundaryMs) leftIdx = i;
    else break;
  }
  let rightIdx = leftIdx + 1;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i]!.atMs >= boundaryMs) {
      rightIdx = i;
      break;
    }
  }
  if (rightIdx <= leftIdx) rightIdx = Math.min(frames.length - 1, leftIdx + 1);
  if (rightIdx === leftIdx) rightIdx = Math.max(0, leftIdx - 1);
  if (rightIdx === leftIdx) return 0;
  return meanAbsDiff(frames[leftIdx]!.signature, frames[rightIdx]!.signature);
}

function segmentScenesInternal(
  frames: FilmstripFrame[],
  opts?: { windowMs?: number; settleDelta?: number; minSceneMs?: number },
): { scenes: MotionScene[]; truncated: boolean } {
  try {
    if (!Array.isArray(frames) || frames.length === 0) return { scenes: [], truncated: false };
    const windowMs = clampNumber(opts?.windowMs, 0, 60_000, 200);
    const settleDelta = clampNumber(opts?.settleDelta, 0, 1, 0.02);
    const minSceneMs = clampNumber(opts?.minSceneMs, 0, 600_000, MACRO_LIMITS.minSceneMs);
    const NEAR_IDENTICAL = 0.015;
    const list: { atMs: number; signature: number[]; order: number }[] = [];
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      if (!isObject(frame)) continue;
      const atMs = finiteNumber(frame.atMs);
      if (atMs === null) continue;
      list.push({
        atMs: Math.max(0, atMs),
        signature: sanitizeSignature(frame.signature),
        order: i,
      });
    }
    if (list.length === 0) return { scenes: [], truncated: false };
    list.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
    const lastAt = Math.max(0, list[list.length - 1]!.atMs);
    const n = list.length;

    const makeScene = (startMs: number, endMs: number, index: number): MotionScene => ({
      id: `scene-${index + 1}`,
      label: "load",
      startPx: 0,
      endPx: 0,
      startMs: Math.max(0, Math.round(startMs)),
      endMs: Math.max(0, Math.round(endMs)),
      triggerIds: [],
      trackIds: [],
      routeTransition: false,
    });

    const buildScenes = (boundaries: number[]): MotionScene[] => {
      const count = boundaries.length + 1;
      const out: MotionScene[] = [];
      for (let k = 0; k < count; k++) {
        const startMs = k === 0 ? 0 : boundaries[k - 1]!;
        const endMs = k === count - 1 ? lastAt : boundaries[k]!;
        out.push(makeScene(startMs, Math.max(startMs, endMs), k));
      }
      return out;
    };

    let boundaries: number[] = [];
    let truncated = false;

    if (n > 1) {
      // Window similarity: 1 - mean(abs diff) over frames within +/- windowMs.
      const motionFlags: boolean[] = new Array(n).fill(false);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        let count = 0;
        const ti = list[i]!.atMs;
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          if (Math.abs(list[j]!.atMs - ti) <= windowMs) {
            sum += meanAbsDiff(list[i]!.signature, list[j]!.signature);
            count++;
          }
        }
        const meanDiff = count > 0 ? sum / count : 0;
        motionFlags[i] = meanDiff > settleDelta;
      }

      // Stable plateaus are the scenes; motion valleys separate them.
      const stableRuns: { startIdx: number; endIdx: number }[] = [];
      for (let i = 0; i < n; i++) {
        if (motionFlags[i]) continue;
        const last = stableRuns[stableRuns.length - 1];
        // A capture gap longer than the similarity window separates distinct plateaus.
        if (last && last.endIdx === i - 1 && list[i]!.atMs - list[i - 1]!.atMs <= windowMs) {
          last.endIdx = i;
        } else {
          stableRuns.push({ startIdx: i, endIdx: i });
        }
      }
      if (stableRuns.length >= 2) {
        for (let k = 0; k < stableRuns.length - 1; k++) {
          const left = list[stableRuns[k]!.endIdx]!;
          const right = list[stableRuns[k + 1]!.startIdx]!;
          let boundary = Math.round((left.atMs + right.atMs) / 2);
          if (!Number.isFinite(boundary)) boundary = right.atMs;
          if (boundaries.length > 0 && boundary < boundaries[boundaries.length - 1]!) {
            boundary = boundaries[boundaries.length - 1]!;
          }
          boundary = Math.min(lastAt, Math.max(0, boundary));
          boundaries.push(boundary);
        }
      }

      let guard = 0;
      // Merge scenes shorter than minSceneMs.
      while (boundaries.length > 0 && guard++ < 100_000) {
        const scenesNow = buildScenes(boundaries);
        let shortIdx = -1;
        for (let k = 0; k < scenesNow.length; k++) {
          if ((scenesNow[k]!.endMs ?? 0) - (scenesNow[k]!.startMs ?? 0) < minSceneMs) {
            shortIdx = k;
            break;
          }
        }
        if (shortIdx === -1) break;
        const removeBoundary = shortIdx > 0 ? shortIdx - 1 : 0;
        boundaries.splice(removeBoundary, 1);
      }

      // Merge adjacent states only when their boundary frame signatures are near-identical.
      guard = 0;
      while (boundaries.length > 0 && guard++ < 100_000) {
        let merged = false;
        for (let k = 0; k < boundaries.length; k++) {
          const diff = boundarySignatureDiff(list, boundaries[k]!);
          if (diff <= NEAR_IDENTICAL) {
            boundaries.splice(k, 1);
            merged = true;
            break;
          }
        }
        if (!merged) break;
      }

      // Cap scenes at MACRO_LIMITS.maxScenes by merging the closest boundary pair.
      while (boundaries.length + 1 > MACRO_LIMITS.maxScenes) {
        let bestIdx = 0;
        let bestDiff = Number.POSITIVE_INFINITY;
        for (let k = 0; k < boundaries.length; k++) {
          const diff = boundarySignatureDiff(list, boundaries[k]!);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = k;
          }
        }
        boundaries.splice(bestIdx, 1);
        truncated = true;
      }
    }

    const scenes = buildScenes(boundaries);
    if (scenes.length === 0) return { scenes: [makeScene(0, lastAt, 0)], truncated };
    return { scenes, truncated };
  } catch {
    return { scenes: [], truncated: false };
  }
}

export function segmentScenes(
  frames: FilmstripFrame[],
  opts?: { windowMs?: number; settleDelta?: number; minSceneMs?: number },
): MotionScene[] {
  return segmentScenesInternal(frames, opts).scenes;
}

const PRE_PAINT_GRACE_MS = 15;

export function trimLeadingPrePaintFrames<T extends { atMs: number; signature: number[] }>(
  frames: T[],
  navigatedAtMs: number | null,
  decoded?: boolean[],
): { frames: T[]; dropped: number } {
  if (!Array.isArray(frames) || frames.length === 0) return { frames: [], dropped: 0 };
  if (navigatedAtMs === null || !Number.isFinite(navigatedAtMs)) return { frames, dropped: 0 };
  const isUniformBlank = (signature: number[]): boolean => {
    if (signature.length === 0) return true;
    let sum = 0;
    let min = 1;
    let max = 0;
    for (const value of signature) {
      const clamped = clamp01(finiteNumber(value) ?? 0);
      sum += clamped;
      if (clamped < min) min = clamped;
      if (clamped > max) max = clamped;
    }
    const mean = sum / signature.length;
    const spread = max - min;
    return (mean <= 0.01 && spread <= 0.01) || (mean >= 0.99 && spread <= 0.01);
  };
  let firstKept = 0;
  while (
    firstKept < frames.length - 1 &&
    decoded?.[firstKept] !== false &&
    frames[firstKept]!.atMs < navigatedAtMs + PRE_PAINT_GRACE_MS &&
    isUniformBlank(frames[firstKept]!.signature)
  ) {
    firstKept++;
  }
  if (firstKept === 0) return { frames, dropped: 0 };
  return { frames: frames.slice(firstKept), dropped: firstKept };
}

function parseCounterNumber(text: string): number | null {
  const raw = text.trim();
  if (!raw || /\s/.test(raw)) return null;
  const cleaned = raw.replace(/[$€£¥₹,%]/g, "");
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function isCounterTexts(texts: string[]): boolean {
  const nums: number[] = [];
  for (const text of texts) {
    const n = parseCounterNumber(text);
    if (n === null) return false;
    nums.push(n);
  }
  if (new Set(nums.map((n) => n.toString())).size < 2) return false;
  let nonDecreasing = true;
  let nonIncreasing = true;
  for (let i = 1; i < nums.length; i++) {
    if (nums[i]! < nums[i - 1]! - 1e-9) nonDecreasing = false;
    if (nums[i]! > nums[i - 1]! + 1e-9) nonIncreasing = false;
  }
  return nonDecreasing || nonIncreasing;
}

function isTypewriterTexts(texts: string[]): boolean {
  const finalText = texts[texts.length - 1] ?? "";
  if (!finalText) return false;
  if (new Set(texts.map((t) => t.length)).size < 2) return false;
  let prevLen = -1;
  for (const text of texts) {
    if (!finalText.startsWith(text)) return false;
    if (text.length < prevLen) return false;
    prevLen = text.length;
  }
  return (texts[0]?.length ?? 0) < finalText.length;
}

function isScrambleTexts(texts: string[]): boolean {
  const finalText = texts[texts.length - 1] ?? "";
  if (!finalText) return false;
  if (new Set(texts).size < 3) return false;
  if (texts[0] === finalText) return false;
  let prevLen = -1;
  for (const text of texts) {
    if (text.length > finalText.length) return false;
    if (text.length < prevLen) return false;
    prevLen = text.length;
  }
  let prevMatches = -1;
  let partialSeen = false;
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!;
    let matches = 0;
    const len = Math.min(text.length, finalText.length);
    for (let j = 0; j < len; j++) {
      if (text[j] === finalText[j]) matches++;
    }
    if (prevMatches !== -1 && matches < prevMatches) return false;
    if (i < texts.length - 1 && matches > 0 && matches < finalText.length) partialSeen = true;
    prevMatches = matches;
  }
  return partialSeen;
}

function isFragmentationTexts(texts: string[]): boolean {
  const finalText = texts[texts.length - 1] ?? "";
  if (!finalText || finalText.length < 2) return false;
  if (new Set(texts).size < 2) return false;
  const tokenRows = texts.map((t) => t.trim().split(/\s+/).filter(Boolean));
  const counts = new Set(tokenRows.map((row) => row.length));
  const countVaries = counts.size > 1;
  const allTokensInFinal = tokenRows.every((row) => row.every((token) => finalText.includes(token)));
  const properSubstring = texts.some((t) => t.length > 0 && t !== finalText && finalText.includes(t));
  const nonFinalDistinct = Array.from(new Set(texts.slice(0, -1))).filter((t) => t && t !== finalText);
  const concatMatches = nonFinalDistinct.length >= 2 && nonFinalDistinct.join("") === finalText;
  const repeated = nonFinalDistinct.some(
    (fragment) =>
      fragment.length > 0 &&
      finalText.length > fragment.length &&
      finalText.length % fragment.length === 0 &&
      finalText === fragment.repeat(finalText.length / fragment.length),
  );
  const fragmentedTokens =
    countVaries &&
    allTokensInFinal &&
    properSubstring &&
    tokenRows.some((row) => row.length >= 2);
  return concatMatches || repeated || fragmentedTokens;
}

function classifyTextAnimation(texts: string[]): MotionTextAnimation["kind"] {
  if (isCounterTexts(texts)) return "counter";
  if (isTypewriterTexts(texts)) return "typewriter";
  if (isFragmentationTexts(texts)) return "fragmentation";
  if (isScrambleTexts(texts)) return "scramble";
  return "substitution";
}

export function inferTextAnimations(
  samples: { selector: string; atMs: number; text: string }[],
): MotionTextAnimation[] {
  try {
    if (!Array.isArray(samples) || samples.length === 0) return [];
    const groups = new Map<string, { selector: string; atMs: number; text: string; order: number }[]>();
    let order = 0;
    let globalTruncated = false;
    for (const raw of samples) {
      if (!isObject(raw)) continue;
      const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars).trim();
      if (!selector) continue;
      const atMs = finiteNumber(raw.atMs);
      if (atMs === null) continue;
      if (typeof raw.text !== "string") continue;
      const text = redactMotionText(raw.text, MACRO_LIMITS.maxTextChars);
      let rows = groups.get(selector);
      if (!rows) {
        if (groups.size >= MOTION_EVIDENCE_LIMITS.maxTextAnimations) {
          globalTruncated = true;
          continue;
        }
        rows = [];
        groups.set(selector, rows);
      }
      rows.push({ selector, atMs: Math.max(0, atMs), text, order: order++ });
    }
    const out: MotionTextAnimation[] = [];
    for (const [selector, rows] of groups) {
      if (out.length >= MOTION_EVIDENCE_LIMITS.maxTextAnimations) {
        globalTruncated = true;
        break;
      }
      rows.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
      let sampled = rows;
      let samplesTruncated = false;
      if (rows.length > MACRO_LIMITS.maxTextSamples) {
        samplesTruncated = true;
        const picked: typeof rows = [];
        const seen = new Set<number>();
        for (let i = 0; i < MACRO_LIMITS.maxTextSamples; i++) {
          const idx =
            MACRO_LIMITS.maxTextSamples <= 1
              ? 0
              : Math.round((i * (rows.length - 1)) / (MACRO_LIMITS.maxTextSamples - 1));
          if (seen.has(idx)) continue;
          seen.add(idx);
          picked.push(rows[idx]!);
        }
        sampled = picked;
      }
      const texts = sampled.map((row) => row.text);
      if (new Set(texts).size < 2) continue;
      const kind = classifyTextAnimation(texts);
      const firstAt = sampled[0]!.atMs;
      const lastAt = sampled[sampled.length - 1]!.atMs;
      const span = lastAt - firstAt;
      const outSamples = sampled.map((row) => ({
        offset: span > 0 ? roundTo(clamp01((row.atMs - firstAt) / span), 6) : 0,
        text: row.text,
      }));
      const gaps: MotionGapCode[] = [];
      if (sampled.length <= 3 || kind === "fragmentation") gaps.push("unmeasured-text");
      if (samplesTruncated || globalTruncated) gaps.push("budget-truncated");
      const confidence = sampled.length <= 3 ? 0.6 : 0.7;
      out.push({
        id: `text-${out.length + 1}`,
        selector,
        kind,
        samples: outSamples,
        finalText: texts[texts.length - 1]!,
        provenance: "observed-time-series",
        confidence,
        gaps,
      });
    }
    return out;
  } catch {
    return [];
  }
}

const RENDERER_SET = new Set<MotionVisualTrack["renderer"]>([
  "canvas-2d",
  "webgl",
  "lottie",
  "rive",
  "video",
  "unknown",
]);

interface FrameGeometry {
  atMs: number;
  signature: number[];
  rects: { selector: string; x: number; y: number; width: number; height: number }[];
  viewport: { width: number; height: number } | null;
}

function sanitizeViewport(raw: unknown): { width: number; height: number } | null {
  if (!isObject(raw)) return null;
  const width = finiteNumber(raw.width);
  const height = finiteNumber(raw.height);
  if (width === null || height === null || width <= 0 || height <= 0) return null;
  return { width, height };
}

function roiCellIndices(
  frame: FrameGeometry,
  selector: string,
  fallbackRoi: { x: number; y: number; width: number; height: number },
  globalViewport: { width: number; height: number } | null,
): number[] | null {
  const viewport = frame.viewport ?? globalViewport;
  if (!viewport) return null;
  let roi: { x: number; y: number; width: number; height: number } | null = null;
  for (const rect of frame.rects) {
    if (rect.selector === selector && rect.width > 0 && rect.height > 0) {
      roi = rect;
      break;
    }
  }
  if (!roi && fallbackRoi.width > 0 && fallbackRoi.height > 0) roi = fallbackRoi;
  if (!roi) return null;
  const cells: number[] = [];
  const cw = viewport.width / 8;
  const ch = viewport.height / 8;
  const rx0 = roi.x;
  const ry0 = roi.y;
  const rx1 = roi.x + roi.width;
  const ry1 = roi.y + roi.height;
  for (let row = 0; row < 8; row++) {
    const y0 = row * ch;
    const y1 = (row + 1) * ch;
    if (!(y0 < ry1 && y1 > ry0)) continue;
    for (let col = 0; col < 8; col++) {
      const x0 = col * cw;
      const x1 = (col + 1) * cw;
      if (x0 < rx1 && x1 > rx0) cells.push(row * 8 + col);
    }
  }
  return cells;
}

function deriveViewportFromRects(frames: FrameGeometry[]): { width: number; height: number } | null {
  let maxRight = 0;
  let maxBottom = 0;
  for (const frame of frames) {
    for (const rect of frame.rects) {
      if (rect.width > 0 && rect.x + rect.width > maxRight) maxRight = rect.x + rect.width;
      if (rect.height > 0 && rect.y + rect.height > maxBottom) maxBottom = rect.y + rect.height;
    }
  }
  if (maxRight > 0 && maxBottom > 0) return { width: maxRight, height: maxBottom };
  return null;
}

export function inferVisualTracks(
  frames: FilmstripFrame[],
  renderers: { selector: string; renderer: MotionVisualTrack["renderer"]; roi: { x: number; y: number; width: number; height: number } }[],
): MotionVisualTrack[] {
  try {
    if (!Array.isArray(renderers) || renderers.length === 0) return [];
    const geometry: FrameGeometry[] = [];
    if (Array.isArray(frames)) {
      for (let i = 0; i < frames.length; i++) {
        const frame = frames[i];
        if (!isObject(frame)) continue;
        const atMs = finiteNumber(frame.atMs);
        if (atMs === null) continue;
        const rects: FrameGeometry["rects"] = [];
        if (Array.isArray(frame.rects)) {
          for (const rawRect of frame.rects) {
            if (!isObject(rawRect)) continue;
            const selector = typeof rawRect.selector === "string" ? rawRect.selector : "";
            const x = finiteNumber(rawRect.x);
            const y = finiteNumber(rawRect.y);
            const width = finiteNumber(rawRect.width);
            const height = finiteNumber(rawRect.height);
            if (!selector || x === null || y === null || width === null || height === null) continue;
            rects.push({ selector, x, y, width: Math.max(0, width), height: Math.max(0, height) });
          }
        }
        geometry.push({
          atMs: Math.max(0, atMs),
          signature: sanitizeSignature(frame.signature),
          rects,
          viewport: sanitizeViewport(frame.viewport),
        });
      }
    }
    geometry.sort((a, b) => a.atMs - b.atMs);
    let globalViewport: { width: number; height: number } | null = null;
    for (const frame of geometry) {
      if (frame.viewport) {
        globalViewport = frame.viewport;
        break;
      }
    }
    if (!globalViewport) globalViewport = deriveViewportFromRects(geometry);
    const maxFrames = MOTION_EVIDENCE_LIMITS.maxVisualFrames;
    let sampled = geometry;
    if (geometry.length > maxFrames) {
      const picked: FrameGeometry[] = [];
      const seen = new Set<number>();
      for (let i = 0; i < maxFrames; i++) {
        const idx = maxFrames <= 1 ? 0 : Math.round((i * (geometry.length - 1)) / (maxFrames - 1));
        if (seen.has(idx)) continue;
        seen.add(idx);
        picked.push(geometry[idx]!);
      }
      sampled = picked;
    }
    const out: MotionVisualTrack[] = [];
    const seenSelectors = new Set<string>();
    const framesTruncated = geometry.length > maxFrames;
    const uniqueValidSelectors = new Set<string>();
    for (const raw of renderers) {
      if (!isObject(raw)) continue;
      const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars).trim();
      if (selector) uniqueValidSelectors.add(selector);
    }
    const renderersTruncated =
      uniqueValidSelectors.size > MOTION_EVIDENCE_LIMITS.maxVisualTracks;
    for (const raw of renderers) {
      if (out.length >= MOTION_EVIDENCE_LIMITS.maxVisualTracks) break;
      if (!isObject(raw)) continue;
      const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars).trim();
      if (!selector || seenSelectors.has(selector)) continue;
      const rendererRaw = raw.renderer;
      const renderer =
        typeof rendererRaw === "string" && RENDERER_SET.has(rendererRaw as MotionVisualTrack["renderer"])
          ? (rendererRaw as MotionVisualTrack["renderer"])
          : "unknown";
      const roiRaw: Record<string, unknown> = isObject(raw.roi) ? raw.roi : {};
      const roi = {
        x: finiteNumber(roiRaw.x) ?? 0,
        y: finiteNumber(roiRaw.y) ?? 0,
        width: Math.max(0, finiteNumber(roiRaw.width) ?? 0),
        height: Math.max(0, finiteNumber(roiRaw.height) ?? 0),
      };
      const trackFrames: MotionVisualTrack["frames"] = [];
      let prevSig: number[] | null = null;
      for (const frame of sampled) {
        const cells = roiCellIndices(frame, selector, roi, globalViewport);
        const hash = hashSignature(frame.signature, cells);
        const delta = prevSig ? meanAbsDiffCells(prevSig, frame.signature, cells) : 0;
        const signature = frame.signature
          .slice(0, 64)
          .map((value) => roundTo(clamp01(finiteNumber(value) ?? 0), 4));
        trackFrames.push({
          atMs: Math.max(0, roundTo(frame.atMs, 2)),
          shotHash: hash,
          meanDelta: roundTo(Math.max(0, delta), 6),
          ...(signature.length > 0 ? { signature } : {}),
        });
        prevSig = frame.signature;
      }
      const gaps: MotionGapCode[] = ["opaque-renderer"];
      if (framesTruncated || renderersTruncated) gaps.push("budget-truncated");
      out.push({
        id: `visual-${out.length + 1}`,
        selector,
        renderer,
        opaque: true,
        roi,
        frames: trackFrames.slice(0, maxFrames),
        provenance: "visual-inference",
        confidence: 0.3,
        gaps,
      });
      seenSelectors.add(selector);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// In-page snippets (self-contained, globalThis-only, try/caught)

const MACRO_SAMPLER_INIT = function macroSamplerInit(arg: {
  key: string;
  t0Wall: number;
  durationMs: number;
  maxTextChars: number;
  maxCandidates: number;
  maxTextSamples: number;
  maxSvgSamples: number;
}): void {
  const g = globalThis as any;
  try {
    const source = String(macroSamplerInit);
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
  try {
    const doc = g.document;
    const key = arg && typeof arg.key === "string" ? arg.key : "";
    if (!doc || !key) return;
    try {
      if (g[key]) return;
    } catch {
      return;
    }
    const dateNowFn = typeof Date.now === "function" ? Date.now.bind(Date) : null;
    const perf = g.performance;
    const perfNowFn = perf && typeof perf.now === "function" ? perf.now.bind(perf) : null;
    let perfOrigin: number | null =
      perf && typeof perf.timeOrigin === "number" && isFinite(perf.timeOrigin) && perf.timeOrigin > 0
        ? perf.timeOrigin
        : null;
    if (perfOrigin === null) {
      try {
        perfOrigin = dateNowFn ? Number(dateNowFn()) : 0;
      } catch {
        perfOrigin = 0;
      }
    }
    const t0Arg = Number(arg.t0Wall);
    const t0Wall = isFinite(t0Arg) && t0Arg > 0 ? t0Arg : perfOrigin;
    const durationMs = Math.max(0, Number(arg.durationMs) || 0);
    const maxTextChars = Math.max(16, Math.min(120, Number(arg.maxTextChars) || 120));
    const maxCandidates = Math.max(1, Math.min(40, Number(arg.maxCandidates) || 40));
    const maxPerSelector = Math.max(2, Math.min(24, Number(arg.maxTextSamples) || 24));
    const maxSvgPer = Math.max(2, Math.min(24, Number(arg.maxSvgSamples) || 24));
    const maxTextSelectors = 40;
    const maxSvgSelectors = 40;
    const maxSnapshots = 480;
    const SAMPLE_INTERVAL_MS = 33;
    const state: any = {
      t0Wall: t0Wall,
      timeOrigin: perfOrigin,
      stopAtWall: t0Wall + durationMs + 50,
      stopped: false,
      text: [],
      svg: [],
      snapshots: [],
      candidates: [],
      svgFallbacks: [],
      truncated: false,
      limitations: [],
      _textEls: [],
      _textSels: [],
      _textCounts: [],
      _textLastKeys: [],
      _svgEls: [],
      _svgSels: [],
      _svgCounts: [],
      _svgLastKeys: [],
      _svgLastRawD: [],
      _svgDHash: [],
      _svgDTruncated: [],
      _rectEls: [],
      _rectSels: [],
      _textCapHit: false,
      _svgCapHit: false,
      _rectCapHit: false,
      _scanned: false,
      _mo: null,
      _mutationQueue: [],
    };
    try {
      Object.defineProperty(g, key, {
        value: state,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      g[key] = state;
    }

    function nowEpoch(): number {
      try {
        if (perfNowFn) {
          const n = Number(perfNowFn());
          if (isFinite(n)) return (perfOrigin as number) + n;
        }
      } catch {}
      try {
        if (dateNowFn) {
          const n = Number(dateNowFn());
          if (isFinite(n)) return n;
        }
      } catch {}
      return perfOrigin as number;
    }

    function markTruncatedLocal(message: string): void {
      try {
        state.truncated = true;
        if (state.limitations.indexOf(message) !== -1) return;
        if (state.limitations.length >= 30) return;
        state.limitations.push(message);
      } catch {}
    }

    function selPath(el: any, maxChars: number): string {
      try {
        const parts: string[] = [];
        let node = el;
        for (let depth = 0; node && depth < 64; depth++) {
          const tag = String(node.tagName || "").toLowerCase();
          if (!/^[a-z][a-z0-9-]*$/.test(tag)) return "";
          let suffix = "";
          let parent: any = null;
          try {
            parent = node.parentElement;
          } catch {
            parent = null;
          }
          if (parent && parent.children) {
            let index = 0;
            let count = 0;
            const kids = parent.children;
            const total = Math.min(4096, Number(kids.length) || 0);
            for (let i = 0; i < total; i++) {
              const kid = kids[i];
              if (kid && String(kid.tagName || "").toLowerCase() === tag) {
                count++;
                if (kid === node) index = count;
              }
            }
            if (count > 1 && index > 0) suffix = ":nth-of-type(" + index + ")";
          }
          parts.unshift(tag + suffix);
          node = parent;
        }
        if (node) return "";
        const path = parts.join(">");
        return path.length > maxChars ? "" : path;
      } catch {
        return "";
      }
    }

    const SECRET_KEY_SOURCE =
      "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
    const AUTHORIZATION_RE =
      /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
    const BEARER_RE =
      /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
    const BASIC_RE =
      /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
    const SECRET_PROSE_PREFIX_RE = new RegExp(
      "(^|[^A-Za-z0-9_$])([\"']?)(" +
        SECRET_KEY_SOURCE +
        ")\\2(\\s+(?:is|are|was|were)\\s+)",
      "gi",
    );
    const SECRET_KV_PREFIX_RE = new RegExp(
      "(^|[^A-Za-z0-9_$])([\"']?)(" +
        SECRET_KEY_SOURCE +
        ")\\2(\\s*[:=]\\s*)",
      "gi",
    );

    function redactSecretValueTokenLocal(value: string): string {
      if (!value) return value;
      const first = value.charAt(0);
      if (first === '"' || first === "'") {
        if (value.length >= 2 && value.charAt(value.length - 1) === first) {
          return first + "[redacted]" + first;
        }
        return "[redacted]";
      }
      let end = value.length;
      while (end > 0 && /[.,:;!?]/.test(value.charAt(end - 1))) end--;
      return "[redacted]" + value.slice(end);
    }

    function scanSecretValueLocal(input: string, start: number): number {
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
    }

    function redactSecretAssignmentsLocal(input: string, re: RegExp): string {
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
        const valueEnd = Math.max(prefixEnd + 1, scanSecretValueLocal(input, prefixEnd));
        out +=
          input.slice(cursor, prefixEnd) +
          redactSecretValueTokenLocal(input.slice(prefixEnd, valueEnd));
        cursor = valueEnd;
        re.lastIndex = valueEnd;
      }
      return out + input.slice(cursor);
    }

    function scrubSecretPatternsLocal(value: string): string {
      let text = value;
      try {
        text = text.replace(AUTHORIZATION_RE, function (_m: string, k: string, sep: string) {
          return k + sep + "[redacted]";
        });
      } catch {}
      try {
        text = text.replace(BEARER_RE, function (_m: string, scheme: string) {
          return scheme + " [redacted]";
        });
      } catch {}
      try {
        text = text.replace(BASIC_RE, function (_m: string, scheme: string) {
          return scheme + " [redacted]";
        });
      } catch {}
      try {
        text = redactSecretAssignmentsLocal(text, SECRET_PROSE_PREFIX_RE);
      } catch {}
      try {
        text = redactSecretAssignmentsLocal(text, SECRET_KV_PREFIX_RE);
      } catch {}
      return text;
    }

    function redactSampleText(value: any): string {
      let text = "";
      try {
        text = String(value === undefined || value === null ? "" : value);
      } catch {
        text = "";
      }
      try {
        text = text.replace(
          /\bdata:([^;,\s"'<>`?#]*)[^\s"'<>`]*/gi,
          function (_match: string, mime: string) {
            const clean = String(mime || "")
              .trim()
              .toLowerCase()
              .replace(/[\s\u0000-\u001f\u007f]/g, "")
              .slice(0, 120);
            return clean ? "data:" + clean : "data:";
          },
        );
      } catch {}
      try {
        text = text.replace(
          /\b(https?|wss?|ftp|file):(\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*[@?#/\\]))[^\s"'<>`]+/gi,
          function (match: string, scheme: string, sep: string) {
            let host = match.slice(scheme.length + 1 + sep.length);
            const at = host.lastIndexOf("@");
            if (at !== -1) host = host.slice(at + 1);
            const slash = host.search(/[\/\\?#]/);
            if (slash !== -1) host = host.slice(0, slash);
            return scheme + ":" + sep + host;
          },
        );
      } catch {}
      try {
        text = text.replace(
          /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
          function (_match: string, scheme: string) {
            return String(scheme).toLowerCase() + ":";
          },
        );
      } catch {}
      try {
        text = text.replace(/(?:[\\/]{2})[^\s"'<>`]+/g, function (match: string) {
          const prefix = match.slice(0, 2);
          let rest = match.slice(2);
          const at = rest.lastIndexOf("@");
          if (at !== -1) rest = rest.slice(at + 1);
          const slash = rest.search(/[\/\\?#]/);
          if (slash !== -1) rest = rest.slice(0, slash);
          return prefix + rest;
        });
      } catch {}
      try {
        text = text.replace(/(\S+)\?[^\s]*/g, function (match: string, prefix: string) {
          if (prefix.indexOf("/") !== -1 || prefix.indexOf("=") !== -1) return prefix;
          return match;
        });
      } catch {}
      try {
        text = scrubSecretPatternsLocal(text);
      } catch {}
      try {
        text = text.replace(/\s+/g, " ").trim();
      } catch {}
      return text.length > maxTextChars ? text.slice(0, maxTextChars) : text;
    }

    const SENSITIVE_TAGS: Record<string, number> = {
      INPUT: 1,
      TEXTAREA: 1,
      SELECT: 1,
      OPTION: 1,
      SCRIPT: 1,
      STYLE: 1,
      NOSCRIPT: 1,
      TEMPLATE: 1,
    };
    const SENSITIVE_QUERY =
      "input, textarea, select, option, script, style, noscript, template, [contenteditable]";

    function isSensitiveNode(el: any): boolean {
      try {
        if (!el || el.nodeType !== 1) return false;
        const tag = String(el.tagName || "").toUpperCase();
        if (SENSITIVE_TAGS[tag]) return true;
        if (el.isContentEditable === true) return true;
        if (typeof el.getAttribute === "function") {
          const ce = el.getAttribute("contenteditable");
          if (ce !== null && String(ce).toLowerCase() !== "false") return true;
          const type = String(el.getAttribute("type") || "").toLowerCase();
          if (tag === "INPUT" && type === "password") return true;
        }
      } catch {}
      return false;
    }

    function containsSensitive(el: any): boolean {
      try {
        if (!el || el.nodeType !== 1) return false;
        if (isSensitiveNode(el)) return true;
        if (typeof el.querySelector === "function" && el.querySelector(SENSITIVE_QUERY)) return true;
        return false;
      } catch {
        return true;
      }
    }

    function extractAllowedText(el: any): { text: string; truncated: boolean } {
      try {
        if (!el || el.nodeType !== 1) return { text: "", truncated: false };
        if (isSensitiveNode(el)) return { text: "", truncated: false };
        if (el.isContentEditable === true) return { text: "", truncated: false };
        const MAX_EXTRACT_CHARS = 1024;
        const MAX_EXTRACT_NODES = 256;
        const stack: any[] = [el];
        let nodes = 0;
        let out = "";
        let truncated = false;
        while (stack.length > 0) {
          if (nodes >= MAX_EXTRACT_NODES) {
            truncated = true;
            break;
          }
          if (out.length >= MAX_EXTRACT_CHARS) {
            if (stack.length > 0) truncated = true;
            break;
          }
          const node = stack.pop();
          nodes++;
          if (!node) continue;
          if (node.nodeType === 3) {
            const value = String(node.nodeValue || "");
            if (value) {
              const remaining = MAX_EXTRACT_CHARS - out.length;
              if (remaining <= 0) {
                truncated = true;
                break;
              }
              if (value.length > remaining) {
                out += value.slice(0, remaining);
                truncated = true;
                break;
              }
              out += value;
            }
            continue;
          }
          if (node.nodeType !== 1) continue;
          if (node !== el && isSensitiveNode(node)) continue;
          const children = node.childNodes;
          if (!children) continue;
          const rawLength = Number(children.length) || 0;
          const total = Math.min(128, rawLength);
          if (rawLength > 128) truncated = true;
          for (let i = total - 1; i >= 0; i--) stack.push(children[i]);
        }
        return { text: out, truncated: truncated };
      } catch {
        return { text: "", truncated: false };
      }
    }

    function installObserver(): void {
      try {
        if (state._mo) return;
        const MO = g.MutationObserver;
        if (typeof MO !== "function" || !doc.documentElement) return;
        const mo = new MO(function (records: any) {
          try {
            const list = Array.isArray(records) ? records : [];
            const limit = Math.min(list.length, 200);
            for (let i = 0; i < limit; i++) {
              const rec = list[i];
              if (!rec) continue;
              if (rec.type !== "childList" && rec.type !== "characterData") continue;
              const targets: any[] = [];
              if (rec.type === "characterData") {
                let t = rec.target && rec.target.nodeType === 3 ? rec.target.parentElement : rec.target;
                if (t) targets.push(t);
              } else {
                if (rec.addedNodes && rec.addedNodes.length) {
                  const addedLimit = Math.min(rec.addedNodes.length, 20);
                  for (let j = 0; j < addedLimit; j++) {
                    const n = rec.addedNodes[j];
                    if (n && n.nodeType === 1) targets.push(n);
                  }
                }
                let t = rec.target && rec.target.nodeType === 1 ? rec.target : rec.target && rec.target.parentElement;
                if (t) targets.push(t);
              }
              for (let t = 0; t < targets.length; t++) {
                const target = targets[t];
                if (!target) continue;
                if (state._mutationQueue.indexOf(target) !== -1) continue;
                if (state._mutationQueue.length >= 100) {
                  markTruncatedLocal("mutation queue capped at 100");
                  break;
                }
                state._mutationQueue.push(target);
              }
            }
          } catch {}
        });
        mo.observe(doc.documentElement, { childList: true, characterData: true, subtree: true });
        state._mo = mo;
      } catch {
        try {
          if (state.limitations.indexOf("mutation observer unavailable") === -1) {
            state.limitations.push("mutation observer unavailable");
          }
        } catch {}
      }
    }

    function addRectEl(el: any, rectEls: any[], rectSels: string[]): void {
      if (state._rectCapHit) return;
      if (!el || el.nodeType !== 1) return;
      const sel = selPath(el, 200);
      if (!sel || rectSels.indexOf(sel) !== -1) return;
      if (rectEls.length >= maxCandidates) {
        state._rectCapHit = true;
        markTruncatedLocal("dom candidates capped at 40");
        return;
      }
      rectEls.push(el);
      rectSels.push(sel);
    }

    function isLeafTextElement(el: any): boolean {
      try {
        if (typeof el.childElementCount === "number") return el.childElementCount <= 0;
        const kids = el.children;
        return !kids || Number(kids.length) === 0;
      } catch {
        return false;
      }
    }

    function addTextEl(el: any): boolean {
      if (state._textCapHit) return false;
      if (!el || el.nodeType !== 1) return false;
      // Only leaf text nodes are text-animation targets; ancestor containers
      // are skipped so they never duplicate descendant changes as extra tracks.
      if (!isLeafTextElement(el)) return false;
      if (containsSensitive(el)) return false;
      const tag = String(el.tagName || "").toLowerCase();
      if (tag === "html" || tag === "body" || tag === "head" || tag === "svg" || tag === "path") return false;
      const extracted = extractAllowedText(el);
      if (extracted.truncated) {
        markTruncatedLocal("text candidate exceeded 1024 char bound; truncated");
        return false;
      }
      const raw = extracted.text;
      if (!raw.replace(/\s+/g, " ").trim()) return false;
      const text = redactSampleText(raw);
      if (!text) return false;
      const sel = selPath(el, 200);
      if (!sel || state._textSels.indexOf(sel) !== -1) return false;
      if (state._textEls.length >= maxTextSelectors) {
        state._textCapHit = true;
        markTruncatedLocal("text candidates capped at 40");
        return false;
      }
      state._textEls.push(el);
      state._textSels.push(sel);
      state._textCounts.push(0);
      state._textLastKeys.push("");
      return true;
    }

    function addSvgEl(el: any): boolean {
      if (state._svgCapHit) return false;
      if (!el || el.nodeType !== 1) return false;
      const sel = selPath(el, 200);
      if (!sel || state._svgSels.indexOf(sel) !== -1) return false;
      if (state._svgEls.length >= maxSvgSelectors) {
        state._svgCapHit = true;
        markTruncatedLocal("svg candidates capped at 40");
        return false;
      }
      state._svgEls.push(el);
      state._svgSels.push(sel);
      state._svgCounts.push(0);
      state._svgLastKeys.push("");
      state._svgLastRawD.push(undefined);
      state._svgDHash.push(null);
      state._svgDTruncated.push(false);
      return true;
    }

    function addSvgFallback(sel: string): void {
      if (!sel) return;
      if (state.svgFallbacks.indexOf(sel) !== -1) return;
      if (state.svgFallbacks.length >= 40) {
        markTruncatedLocal("svg fallback selectors capped at 40");
        return;
      }
      state.svgFallbacks.push(sel);
    }

    function scanSmil(): void {
      try {
        const nodes = doc.querySelectorAll("svg animate, svg animateTransform, svg animateMotion, svg set");
        const total = Math.min(40, Number(nodes.length) || 0);
        for (let i = 0; i < total; i++) {
          const el = nodes[i];
          if (!el) continue;
          let host: any = null;
          try {
            host = typeof el.closest === "function" ? el.closest("svg") : null;
          } catch {
            host = null;
          }
          const sel = selPath(host || el, 200);
          if (sel) addSvgFallback(sel);
        }
      } catch {}
    }

    function scanDom(): void {
      try {
        if (!doc) return;
        const body = doc.body;
        if (!body) return;
        if (doc.readyState === "loading" && body.children && body.children.length === 0) return;
        if (state._scanned) return;
        state._scanned = true;
        installObserver();
        const rectEls: any[] = [];
        const rectSels: string[] = [];

        let idNodes: any = null;
        try {
          idNodes = doc.querySelectorAll("[id]");
        } catch {
          idNodes = null;
        }
        if (idNodes) {
          const total = Math.min(4096, Number(idNodes.length) || 0);
          for (let i = 0; i < total && !state._rectCapHit; i++) addRectEl(idNodes[i], rectEls, rectSels);
          for (let i = 0; i < total && !state._textCapHit; i++) addTextEl(idNodes[i]);
        }
        let all: any = null;
        try {
          all = doc.getElementsByTagName("*");
        } catch {
          all = null;
        }
        if (all) {
          const total = Math.min(4000, Number(all.length) || 0);
          if (!state._textCapHit) {
            for (let i = 0; i < total && !state._textCapHit; i++) {
              const el = all[i];
              if (!el || el.nodeType !== 1) continue;
              try {
                if (el.childElementCount > 0) {
                  let hasDirectText = false;
                  const kids = el.childNodes;
                  const kt = Math.min(64, Number(kids.length) || 0);
                  for (let j = 0; j < kt; j++) {
                    const child = kids[j];
                    if (child && child.nodeType === 3 && String(child.nodeValue || "").trim()) {
                      hasDirectText = true;
                      break;
                    }
                  }
                  if (!hasDirectText) continue;
                }
              } catch {}
              addTextEl(el);
            }
            for (let i = 0; i < total && !state._textCapHit; i++) {
              addTextEl(all[i]);
            }
          }
          if (!state._rectCapHit) {
            for (let i = 0; i < total && !state._rectCapHit; i++) {
              const el = all[i];
              if (!el || el.nodeType !== 1) continue;
              const tag = String(el.tagName || "").toLowerCase();
              if (
                tag === "script" ||
                tag === "style" ||
                tag === "head" ||
                tag === "html" ||
                tag === "body" ||
                tag === "meta" ||
                tag === "link" ||
                tag === "title"
              ) {
                continue;
              }
              addRectEl(el, rectEls, rectSels);
            }
          }
        }

        let svgNodes: any = null;
        try {
          svgNodes = doc.querySelectorAll(
            "svg, svg path, svg circle, svg ellipse, svg line, svg polyline, svg polygon, svg rect",
          );
        } catch {
          svgNodes = null;
        }
        if (svgNodes) {
          const total = Math.min(4000, Number(svgNodes.length) || 0);
          for (let i = 0; i < total && !state._svgCapHit; i++) {
            addSvgEl(svgNodes[i]);
          }
        }
        scanSmil();
        state._rectEls = rectEls;
        state._rectSels = rectSels;
        state.candidates = rectSels.slice();
      } catch {
        try {
          if (state.limitations.indexOf("dom scan failed") === -1) {
            state.limitations.push("dom scan failed");
          }
        } catch {}
      }
    }

    function drainMutations(): void {
      try {
        if (!state._mutationQueue.length) return;
        const batch = state._mutationQueue.splice(0, 100);
        for (let i = 0; i < batch.length; i++) {
          const el = batch[i];
          if (!el || el.nodeType !== 1) continue;
          if (containsSensitive(el)) continue;
          if (!state._textCapHit) addTextEl(el);
          if (!state._svgCapHit) {
            try {
              const tag = String(el.tagName || "").toLowerCase();
              if (tag === "svg" || tag === "path" || tag === "circle" || tag === "line" || tag === "rect") {
                addSvgEl(el);
              }
            } catch {}
          }
          try {
            if (typeof el.querySelector === "function") {
              const smil = el.querySelector("animate, animateTransform, animateMotion, set");
              if (smil) {
                let host: any = null;
                try {
                  host = typeof smil.closest === "function" ? smil.closest("svg") : null;
                } catch {
                  host = null;
                }
                const sel = selPath(host || el, 200);
                if (sel) addSvgFallback(sel);
              }
            }
          } catch {}
        }
      } catch {}
    }

    function sample(): void {
      try {
        if (!state._scanned) scanDom();
        drainMutations();
        const atMs = Math.max(0, Math.round(nowEpoch() - t0Wall));

        for (let i = 0; i < state._textEls.length; i++) {
          const el = state._textEls[i];
          if (!el || el.nodeType !== 1 || isSensitiveNode(el)) continue;
          let text = "";
          try {
            const extracted = extractAllowedText(el);
            if (extracted.truncated) {
              markTruncatedLocal("text candidate exceeded 1024 char bound; truncated");
              continue;
            }
            text = redactSampleText(extracted.text);
          } catch {
            text = "";
          }
          if (!text) continue;
          if (text === state._textLastKeys[i]) continue;
          state._textLastKeys[i] = text;
          const sel = state._textSels[i];
          const count = state._textCounts[i] || 0;
          if (count < maxPerSelector) {
            state.text.push({ selector: sel, atMs: atMs, text: text });
            state._textCounts[i] = count + 1;
          } else {
            markTruncatedLocal("text samples capped at " + maxPerSelector + " per selector");
            for (let k = state.text.length - 1; k >= 0; k--) {
              const row = state.text[k];
              if (row && row.selector === sel) {
                row.atMs = atMs;
                row.text = text;
                break;
              }
            }
          }
        }

        for (let i = 0; i < state._svgEls.length; i++) {
          const el = state._svgEls[i];
          let dash: string | null = null;
          let dashArray: string | null = null;
          let dHash: string | null = null;
          let dTruncated = false;
          try {
            let cs: any = null;
            try {
              cs = g.getComputedStyle(el);
            } catch {
              cs = null;
            }
            let rawDash = "";
            let rawDashArray = "";
            if (cs && typeof cs.getPropertyValue === "function") {
              try {
                rawDash = String(cs.getPropertyValue("stroke-dashoffset") || "");
              } catch {
                rawDash = "";
              }
              try {
                rawDashArray = String(cs.getPropertyValue("stroke-dasharray") || "");
              } catch {
                rawDashArray = "";
              }
            }
            if (!rawDash && typeof el.getAttribute === "function") {
              try {
                rawDash = String(el.getAttribute("stroke-dashoffset") || "");
              } catch {
                rawDash = "";
              }
            }
            if (!rawDashArray && typeof el.getAttribute === "function") {
              try {
                rawDashArray = String(el.getAttribute("stroke-dasharray") || "");
              } catch {
                rawDashArray = "";
              }
            }
            rawDash = rawDash.trim();
            if (rawDash) {
              try {
                rawDash = rawDash.replace(/[?#][^\s]*/g, "");
              } catch {}
              try {
                rawDash = scrubSecretPatternsLocal(rawDash);
              } catch {}
              dash = rawDash.slice(0, 120) || null;
            }
            rawDashArray = rawDashArray.trim();
            if (rawDashArray && rawDashArray !== "none") {
              try {
                rawDashArray = rawDashArray.replace(/[?#][^\s]*/g, "");
              } catch {}
              try {
                rawDashArray = scrubSecretPatternsLocal(rawDashArray);
              } catch {}
              dashArray = rawDashArray.slice(0, 120) || null;
            }
          } catch {
            dash = null;
            dashArray = null;
          }
          try {
            const tag = String(el.tagName || "").toLowerCase();
            if (tag === "path" && typeof el.getAttribute === "function") {
              let rawD = "";
              try {
                rawD = String(el.getAttribute("d") || "");
              } catch {
                rawD = "";
              }
              if (state._svgLastRawD[i] !== rawD) {
                state._svgLastRawD[i] = rawD;
                if (!rawD) {
                  dHash = null;
                  dTruncated = false;
                } else {
                  const truncated = rawD.length > 20000;
                  if (truncated) markTruncatedLocal("svg path data truncated at 20000 chars");
                  let h = 2166136261;
                  const limit = Math.min(rawD.length, 20000);
                  for (let k = 0; k < limit; k++) {
                    h ^= rawD.charCodeAt(k);
                    h = Math.imul(h, 16777619) >>> 0;
                  }
                  dHash = h.toString(16).padStart(8, "0");
                  dTruncated = truncated;
                }
                state._svgDHash[i] = dHash;
                state._svgDTruncated[i] = dTruncated;
              } else {
                dHash = state._svgDHash[i] || null;
                dTruncated = state._svgDTruncated[i] === true;
              }
            }
          } catch {
            dHash = null;
            dTruncated = false;
          }
          const key = String(dash) + "|" + String(dashArray) + "|" + String(dHash) + "|" + String(dTruncated);
          if (key === state._svgLastKeys[i]) continue;
          state._svgLastKeys[i] = key;
          const sel = state._svgSels[i];
          const count = state._svgCounts[i] || 0;
          if (count < maxSvgPer) {
            state.svg.push({
              selector: sel,
              atMs: atMs,
              strokeDashoffset: dash,
              strokeDasharray: dashArray,
              dHash: dHash,
              dTruncated: dTruncated,
            });
            state._svgCounts[i] = count + 1;
          } else {
            markTruncatedLocal("svg samples capped at " + maxSvgPer + " per selector");
            for (let k = state.svg.length - 1; k >= 0; k--) {
              const row = state.svg[k];
              if (row && row.selector === sel) {
                row.atMs = atMs;
                row.strokeDashoffset = dash;
                row.strokeDasharray = dashArray;
                row.dHash = dHash;
                row.dTruncated = dTruncated;
                break;
              }
            }
          }
        }

        if (state.snapshots.length < maxSnapshots) {
          const rects: number[] = [];
          for (let i = 0; i < state._rectEls.length; i++) {
            const el = state._rectEls[i];
            let x = 0;
            let y = 0;
            let w = 0;
            let h = 0;
            try {
              const r = el.getBoundingClientRect();
              if (r) {
                const rx = typeof r.left === "number" ? r.left : typeof r.x === "number" ? r.x : 0;
                const ry = typeof r.top === "number" ? r.top : typeof r.y === "number" ? r.y : 0;
                x = Math.round(Number(rx) * 100) / 100;
                y = Math.round(Number(ry) * 100) / 100;
                w = Math.round(Math.max(0, Number(r.width) || 0) * 100) / 100;
                h = Math.round(Math.max(0, Number(r.height) || 0) * 100) / 100;
              }
            } catch {}
            if (!isFinite(x)) x = 0;
            if (!isFinite(y)) y = 0;
            if (!isFinite(w)) w = 0;
            if (!isFinite(h)) h = 0;
            rects.push(x, y, w, h);
          }
          let scrollY = 0;
          try {
            scrollY = Math.max(0, Math.round(Number(g.scrollY || 0) * 100) / 100);
          } catch {
            scrollY = 0;
          }
          if (!isFinite(scrollY)) scrollY = 0;
          state.snapshots.push({ atMs: atMs, scrollY: scrollY, rects: rects });
        } else {
          markTruncatedLocal("dom snapshot cap reached");
        }
      } catch {}
    }

    let lastSampleRaf = -1e9;
    function loop(rafTs?: number): void {
      try {
        if (state.stopped) return;
        if (nowEpoch() >= state.stopAtWall) {
          state.stopped = true;
          return;
        }
        let ts = typeof rafTs === "number" && isFinite(rafTs) ? rafTs : NaN;
        if (!isFinite(ts)) {
          try {
            ts = perfNowFn ? Number(perfNowFn()) : 0;
          } catch {
            ts = 0;
          }
        }
        if (ts - lastSampleRaf >= SAMPLE_INTERVAL_MS) {
          lastSampleRaf = ts;
          sample();
        }
        if (typeof g.requestAnimationFrame === "function") {
          g.requestAnimationFrame(loop);
        } else {
          g.setTimeout(function () {
            loop(ts + 34);
          }, 34);
        }
      } catch {}
    }
    try {
      installObserver();
      if (typeof g.requestAnimationFrame === "function") g.requestAnimationFrame(loop);
      else g.setTimeout(function () { loop(0); }, 34);
    } catch {}
  } catch {}
};

const MACRO_SAMPLER_READ = function macroSamplerRead(arg: { key: string }): any {
  const g = globalThis as any;
  try {
    const source = String(macroSamplerRead);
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
  const out: any = {
    textSamples: [],
    svgSamples: [],
    snapshots: [],
    candidates: [],
    svgFallbacks: [],
    timeOrigin: null,
    truncated: false,
    limitations: [],
  };
  try {
    const key = arg && typeof arg.key === "string" ? arg.key : "";
    const state = key ? g[key] : null;
    if (!state) return out;
    try {
      state.stopped = true;
    } catch {}
    try {
      if (state._mo && typeof state._mo.disconnect === "function") state._mo.disconnect();
    } catch {}
    out.truncated = state.truncated === true;
    if (typeof state.timeOrigin === "number" && isFinite(state.timeOrigin)) out.timeOrigin = state.timeOrigin;
    if (Array.isArray(state.limitations)) {
      for (let i = 0; i < state.limitations.length && out.limitations.length < 30; i++) {
        const item = state.limitations[i];
        if (typeof item === "string") out.limitations.push(item.slice(0, 300));
      }
    }
    if (Array.isArray(state.candidates)) {
      for (let i = 0; i < state.candidates.length && out.candidates.length < 40; i++) {
        const item = state.candidates[i];
        if (typeof item === "string") out.candidates.push(item.slice(0, 200));
      }
    }
    if (Array.isArray(state.svgFallbacks)) {
      for (let i = 0; i < state.svgFallbacks.length && out.svgFallbacks.length < 40; i++) {
        const item = state.svgFallbacks[i];
        if (typeof item === "string") out.svgFallbacks.push(item.slice(0, 200));
      }
    }
    if (Array.isArray(state.text)) {
      for (let i = 0; i < state.text.length; i++) {
        const row = state.text[i];
        if (!row || typeof row.selector !== "string" || typeof row.atMs !== "number" || typeof row.text !== "string") {
          continue;
        }
        if (out.textSamples.length >= 960) {
          out.truncated = true;
          break;
        }
        out.textSamples.push({
          selector: row.selector.slice(0, 200),
          atMs: Math.max(0, Math.round(row.atMs)),
          text: row.text.slice(0, 120),
        });
      }
    }
    if (Array.isArray(state.svg)) {
      for (let i = 0; i < state.svg.length; i++) {
        const row = state.svg[i];
        if (!row || typeof row.selector !== "string" || typeof row.atMs !== "number") continue;
        if (out.svgSamples.length >= 960) {
          out.truncated = true;
          break;
        }
        out.svgSamples.push({
          selector: row.selector.slice(0, 200),
          atMs: Math.max(0, Math.round(row.atMs)),
          strokeDashoffset:
            typeof row.strokeDashoffset === "string" ? row.strokeDashoffset.slice(0, 120) : null,
          strokeDasharray:
            typeof row.strokeDasharray === "string" ? row.strokeDasharray.slice(0, 120) : null,
          dHash: typeof row.dHash === "string" ? row.dHash.slice(0, 64) : null,
          dTruncated: row.dTruncated === true,
        });
      }
    }
    if (Array.isArray(state.snapshots)) {
      for (let i = 0; i < state.snapshots.length; i++) {
        const snap = state.snapshots[i];
        if (!snap || typeof snap.atMs !== "number" || !Array.isArray(snap.rects)) continue;
        if (out.snapshots.length >= 480) {
          out.truncated = true;
          break;
        }
        const rects: number[] = [];
        const limit = Math.min(snap.rects.length, 40 * 4);
        for (let j = 0; j < limit; j++) {
          const n = Number(snap.rects[j]);
          rects.push(isFinite(n) ? n : 0);
        }
        out.snapshots.push({
          atMs: Math.max(0, Math.round(snap.atMs)),
          scrollY:
            typeof snap.scrollY === "number" && isFinite(snap.scrollY)
              ? Math.max(0, Math.round(snap.scrollY * 100) / 100)
              : 0,
          rects: rects,
        });
      }
    }
    try {
      delete g[key];
    } catch {}
  } catch {}
  return out;
};

const MACRO_DECODE_SNIPPET = async function macroDecode(arg: {
  frames: { index: number; data: string }[];
}): Promise<any> {
  const g = globalThis as any;
  try {
    const source = String(macroDecode);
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
  const out: any = { results: [], truncated: false, limitations: [] };
  try {
    const list = arg && Array.isArray(arg.frames) ? arg.frames : [];
    const cap = Math.min(list.length, 240);
    if (list.length > 240) {
      out.truncated = true;
      out.limitations.push("frame decode capped at 240 frames");
    }
    const createBitmap = g.createImageBitmap;
    const Offscreen = g.OffscreenCanvas;
    if (typeof createBitmap !== "function") {
      out.limitations.push("createImageBitmap unavailable");
      return out;
    }
    let canvas: any = null;
    let ctx2d: any = null;
    const ensureCanvas = function () {
      if (ctx2d) return ctx2d;
      try {
        if (typeof Offscreen === "function") {
          canvas = new Offscreen(8, 8);
          ctx2d = canvas.getContext("2d", { willReadFrequently: true });
        } else if (g.document && typeof g.document.createElement === "function") {
          canvas = g.document.createElement("canvas");
          canvas.width = 8;
          canvas.height = 8;
          ctx2d = canvas.getContext("2d", { willReadFrequently: true });
        }
      } catch {
        ctx2d = null;
      }
      return ctx2d;
    };
    let prevSig: number[] | null = null;
    let failed = 0;
    for (let i = 0; i < cap; i++) {
      const item = list[i];
      const index = item && typeof item.index === "number" ? item.index : i;
      let signature = new Array(64).fill(0);
      let changedFraction = 0;
      try {
        const data = item && typeof item.data === "string" ? item.data : "";
        const bin = g.atob(data);
        const bytes = new Uint8Array(bin.length);
        for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
        const blob = new g.Blob([bytes], { type: "image/jpeg" });
        const bitmap = await createBitmap(blob);
        let width = 0;
        let height = 0;
        try {
          width = Number(bitmap.width) || 0;
          height = Number(bitmap.height) || 0;
          const ctx = ensureCanvas();
          if (!ctx) throw new Error("2d context unavailable");
          ctx.imageSmoothingEnabled = true;
          try {
            ctx.imageSmoothingQuality = "medium";
          } catch {}
          ctx.clearRect(0, 0, 8, 8);
          ctx.drawImage(bitmap, 0, 0, 8, 8);
          const pixels = ctx.getImageData(0, 0, 8, 8).data;
          const nextSig: number[] = [];
          for (let p = 0; p < 64; p++) {
            const r = pixels[p * 4] || 0;
            const gr = pixels[p * 4 + 1] || 0;
            const b = pixels[p * 4 + 2] || 0;
            const lum = (0.299 * r + 0.587 * gr + 0.114 * b) / 255;
            const rounded = Math.round(Math.min(1, Math.max(0, lum)) * 10000) / 10000;
            nextSig.push(rounded);
          }
          if (prevSig) {
            let changed = 0;
            for (let p = 0; p < 64; p++) {
              if (Math.abs(nextSig[p] - prevSig[p]) > 0.04) changed++;
            }
            changedFraction = Math.round((changed / 64) * 10000) / 10000;
          }
          signature = nextSig;
          prevSig = nextSig;
          out.results.push({
            index: index,
            signature: signature,
            changedFraction: changedFraction,
            width: width,
            height: height,
          });
        } finally {
          try {
            if (bitmap && typeof bitmap.close === "function") bitmap.close();
          } catch {}
        }
      } catch {
        failed++;
        out.results.push({
          index: index,
          signature: signature,
          changedFraction: changedFraction,
          failed: true,
        });
      }
    }
    if (failed > 0) {
      out.limitations.push("frame decode failed for " + failed + " frames");
    }
  } catch {
    out.limitations.push("frame decode snippet failed");
  }
  return out;
};

// ---------------------------------------------------------------------------
// Node helpers

function sleepMs(ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      Promise.resolve(promise).catch(() => {});
      reject(new Error("macro motion capture cancelled"));
      return;
    }
    let settled = false;
    const cleanups: Array<() => void> = [];
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      for (const cleanup of cleanups) cleanup();
      cb();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(label + " timed out")));
    }, Math.max(1, ms));
    cleanups.push(() => clearTimeout(timer));
    if (signal) {
      const onAbort = () => finish(() => reject(new Error("macro motion capture cancelled")));
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    }
    Promise.resolve(promise).then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

const STRUCTURAL_SELECTOR_RE =
  /^[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?(?:>[a-z][a-z0-9-]*(?::nth-of-type\(\d+\))?)*$/;

function sanitizeStructuralSelector(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxChars) return "";
  return STRUCTURAL_SELECTOR_RE.test(trimmed) ? trimmed : "";
}

function errorText(err: unknown): string {
  try {
    if (err instanceof Error) return err.message || String(err);
    return String(err);
  } catch {
    return "unknown error";
  }
}

interface SamplerSnapshot {
  atMs: number;
  scrollY: number;
  rects: { selector: string; x: number; y: number; width: number; height: number }[];
}

interface SanitizedSvgSample {
  selector: string;
  atMs: number;
  strokeDashoffset: string | null;
  strokeDasharray: string | null;
  dHash: string | null;
  dTruncated: boolean;
}

function sanitizeSamplerOutput(raw: unknown): {
  textSamples: { selector: string; atMs: number; text: string }[];
  svgSamples: SanitizedSvgSample[];
  snapshots: SamplerSnapshot[];
  svgFallbacks: string[];
  timeOrigin: number | null;
  truncated: boolean;
  limitations: string[];
} {
  const out = {
    textSamples: [] as { selector: string; atMs: number; text: string }[],
    svgSamples: [] as SanitizedSvgSample[],
    snapshots: [] as SamplerSnapshot[],
    svgFallbacks: [] as string[],
    timeOrigin: null as number | null,
    truncated: false,
    limitations: [] as string[],
  };
  try {
    if (!isObject(raw)) return out;
    out.truncated = raw.truncated === true;
    const rawOrigin = finiteNumber(raw.timeOrigin);
    if (rawOrigin !== null && rawOrigin > 0) out.timeOrigin = rawOrigin;
    if (Array.isArray(raw.svgFallbacks)) {
      for (const item of raw.svgFallbacks) {
        if (out.svgFallbacks.length >= 40) {
          out.truncated = true;
          break;
        }
        const sel = sanitizeStructuralSelector(item, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
        if (sel && !out.svgFallbacks.includes(sel)) out.svgFallbacks.push(sel);
      }
    }
    if (Array.isArray(raw.limitations)) {
      for (const item of raw.limitations) {
        if (typeof item !== "string") continue;
        const clean = redactMotionText(item, MOTION_EVIDENCE_LIMITS.maxFreeTextChars).trim();
        if (!clean || out.limitations.includes(clean)) continue;
        if (out.limitations.length >= MOTION_EVIDENCE_LIMITS.maxLimitations) {
          out.truncated = true;
          break;
        }
        out.limitations.push(clean);
      }
    }
    const candidates: string[] = [];
    if (Array.isArray(raw.candidates)) {
      for (let i = 0; i < raw.candidates.length && candidates.length < 40; i++) {
        const sel = sanitizeStructuralSelector(raw.candidates[i], MOTION_EVIDENCE_LIMITS.maxSelectorChars);
        candidates.push(sel);
      }
    }
    if (Array.isArray(raw.textSamples)) {
      for (const row of raw.textSamples) {
        if (!isObject(row)) continue;
        const selector = redactMotionLabel(row.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars).trim();
        const atMs = finiteNumber(row.atMs);
        if (!selector || atMs === null || typeof row.text !== "string") continue;
        if (out.textSamples.length >= 960) {
          out.truncated = true;
          break;
        }
        const text = redactMotionText(row.text, MACRO_LIMITS.maxTextChars);
        if (!text) continue;
        out.textSamples.push({ selector, atMs: Math.max(0, atMs), text });
      }
    }
    if (Array.isArray(raw.svgSamples)) {
      for (const row of raw.svgSamples) {
        if (!isObject(row)) continue;
        const selector = redactMotionLabel(row.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars).trim();
        const atMs = finiteNumber(row.atMs);
        if (!selector || atMs === null) continue;
        if (out.svgSamples.length >= 960) {
          out.truncated = true;
          break;
        }
        let strokeDashoffset: string | null = null;
        if (typeof row.strokeDashoffset === "string" && row.strokeDashoffset.trim()) {
          const cleaned = redactMotionStyle(row.strokeDashoffset, 120);
          strokeDashoffset = cleaned || null;
        }
        let strokeDasharray: string | null = null;
        if (typeof row.strokeDasharray === "string" && row.strokeDasharray.trim()) {
          const cleaned = redactMotionStyle(row.strokeDasharray, 120);
          strokeDasharray = cleaned || null;
        }
        let dHash: string | null = null;
        if (typeof row.dHash === "string" && /^[a-f0-9]{1,64}$/i.test(row.dHash)) {
          dHash = row.dHash.toLowerCase();
        }
        out.svgSamples.push({
          selector,
          atMs: Math.max(0, atMs),
          strokeDashoffset,
          strokeDasharray,
          dHash,
          dTruncated: row.dTruncated === true,
        });
      }
    }
    if (Array.isArray(raw.snapshots)) {
      for (const row of raw.snapshots) {
        if (!isObject(row)) continue;
        const atMs = finiteNumber(row.atMs);
        if (atMs === null) continue;
        if (out.snapshots.length >= 480) {
          out.truncated = true;
          break;
        }
        const rects: SamplerSnapshot["rects"] = [];
        if (Array.isArray(row.rects)) {
          const rectValues = row.rects;
          const count = Math.min(candidates.length, 40, Math.floor(rectValues.length / 4));
          for (let i = 0; i < count; i++) {
            const selector = candidates[i];
            if (!selector) continue;
            const x = finiteNumber(rectValues[i * 4]) ?? 0;
            const y = finiteNumber(rectValues[i * 4 + 1]) ?? 0;
            const width = Math.max(0, finiteNumber(rectValues[i * 4 + 2]) ?? 0);
            const height = Math.max(0, finiteNumber(rectValues[i * 4 + 3]) ?? 0);
            rects.push({ selector, x: roundTo(x, 2), y: roundTo(y, 2), width: roundTo(width, 2), height: roundTo(height, 2) });
          }
        }
        const scrollY = Math.max(0, finiteNumber(row.scrollY) ?? 0);
        out.snapshots.push({ atMs: Math.max(0, atMs), scrollY, rects });
      }
    }
  } catch {}
  return out;
}

function emptyRuntimeCapture(): RawRuntimeCapture {
  return {
    waapi: [],
    gsap: [],
    io: [],
    mutations: [],
    viewTransitions: [],
    routeChanges: [],
    renderers: [],
    opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 },
    truncated: false,
    limitations: [],
  };
}

function emptyGraph(): MotionEvidenceGraph {
  try {
    return normalizeMotionEvidence({ version: 1 }).graph;
  } catch {
    return {
      version: 1,
      scenes: [],
      triggers: [],
      tracks: [],
      timelines: [],
      interactions: [],
      textAnimations: [],
      visualTracks: [],
      variants: [],
      truncated: false,
      gaps: [],
      limitations: [],
    };
  }
}

interface MacroRouteEvent {
  atMs: number;
  kind: "route-change" | "view-transition";
  label: string;
  detail: string;
}

function extractRouteEvents(runtime: RawRuntimeCapture | null, offsetMs: number): MacroRouteEvent[] {
  const events: MacroRouteEvent[] = [];
  try {
    if (!runtime) return events;
    const offset = Number.isFinite(offsetMs) ? offsetMs : 0;
    if (Array.isArray(runtime.routeChanges)) {
      for (const row of runtime.routeChanges.slice(0, 40)) {
        if (!isObject(row)) continue;
        const atMs = finiteNumber(row.atMs);
        if (atMs === null) continue;
        const from = redactMotionText(typeof row.from === "string" ? row.from : "", 200);
        const to = redactMotionText(typeof row.to === "string" ? row.to : "", 200);
        events.push({
          atMs: Math.max(0, Math.round(atMs + offset)),
          kind: "route-change",
          label: "route-transition",
          detail: `route change from ${from || "unknown"} to ${to || "unknown"}; old/new state metadata captured without screenshots`,
        });
      }
    }
    if (Array.isArray(runtime.viewTransitions)) {
      for (const row of runtime.viewTransitions.slice(0, 40)) {
        if (!isObject(row)) continue;
        const atMs = finiteNumber(row.atMs);
        if (atMs === null) continue;
        const kind = redactMotionLabel(typeof row.kind === "string" ? row.kind : "view-transition", 60) || "view-transition";
        const selector = redactMotionLabel(typeof row.selector === "string" ? row.selector : "", 200);
        events.push({
          atMs: Math.max(0, Math.round(atMs + offset)),
          kind: "view-transition",
          label: "view-transition",
          detail: `view transition ${kind}${selector ? " on " + selector : ""}; old/new state metadata captured without screenshots`,
        });
      }
    }
  } catch {}
  events.sort((a, b) => a.atMs - b.atMs);
  return events;
}

function applyRouteTransitions(
  inputScenes: MotionScene[],
  events: MacroRouteEvent[],
  opts: { minSceneMs: number; maxScenes: number },
): { scenes: MotionScene[]; truncated: boolean } {
  try {
    let list = Array.isArray(inputScenes) ? inputScenes.map((scene) => ({ ...scene })) : [];
    if (!Array.isArray(events) || events.length === 0) return { scenes: list, truncated: false };
    let truncated = false;
    const minMs = Math.max(0, finiteNumber(opts.minSceneMs) ?? 0);
    let lastEnd = 0;
    for (const scene of list) {
      const end = finiteNumber(scene.endMs);
      if (end !== null && end > lastEnd) lastEnd = end;
    }
    if (lastEnd <= 0) {
      for (const ev of events) lastEnd = Math.max(lastEnd, ev.atMs);
    }
    const sorted = events.slice().sort((a, b) => a.atMs - b.atMs);
    for (const ev of sorted) {
      if (list.length === 0) {
        const t = Math.max(0, Math.min(lastEnd, Math.round(ev.atMs)));
        list.push({
          id: "scene-1",
          label: ev.label,
          startPx: 0,
          endPx: 0,
          startMs: 0,
          endMs: t,
          triggerIds: [],
          trackIds: [],
          routeTransition: true,
        });
        continue;
      }
      const t = Math.max(0, Math.min(lastEnd, Math.round(ev.atMs)));
      let idx = list.length - 1;
      for (let i = 0; i < list.length; i++) {
        const start = finiteNumber(list[i]!.startMs) ?? 0;
        const end = finiteNumber(list[i]!.endMs) ?? lastEnd;
        if (t >= start && (t < end || i === list.length - 1)) {
          idx = i;
          break;
        }
      }
      const scene = list[idx]!;
      const start = finiteNumber(scene.startMs) ?? 0;
      const end = finiteNumber(scene.endMs) ?? lastEnd;
      if (t > start && t < end && t - start >= minMs && end - t >= minMs) {
        const pre: MotionScene = {
          ...scene,
          endMs: t,
        };
        const post: MotionScene = {
          ...scene,
          startMs: t,
          label: ev.label,
          routeTransition: true,
        };
        list.splice(idx, 1, pre, post);
      } else {
        list[idx] = { ...scene, label: ev.label, routeTransition: true };
      }
    }
    while (list.length > opts.maxScenes) {
      let bestIdx = 0;
      let bestDur = Number.POSITIVE_INFINITY;
      for (let i = 0; i < list.length - 1; i++) {
        const start = finiteNumber(list[i]!.startMs) ?? 0;
        const end = finiteNumber(list[i + 1]!.endMs) ?? lastEnd;
        const dur = end - start;
        if (dur < bestDur) {
          bestDur = dur;
          bestIdx = i;
        }
      }
      const a = list[bestIdx]!;
      const b = list[bestIdx + 1]!;
      const merged: MotionScene = {
        ...a,
        endMs: b.endMs ?? lastEnd,
        ...(a.routeTransition || b.routeTransition
          ? { routeTransition: true, label: a.routeTransition ? a.label : b.label }
          : {}),
      };
      list.splice(bestIdx, 2, merged);
      truncated = true;
    }
    const totalEnd = lastEnd > 0 ? lastEnd : (finiteNumber(list[list.length - 1]!.endMs) ?? 0);
    list = list.map((scene, i) => ({
      ...scene,
      id: `scene-${i + 1}`,
      startMs: Math.max(0, Math.round(i === 0 ? 0 : finiteNumber(scene.startMs) ?? 0)),
      endMs: Math.max(0, Math.round(i === list.length - 1 ? totalEnd : finiteNumber(scene.endMs) ?? totalEnd)),
    }));
    return { scenes: list, truncated };
  } catch {
    return { scenes: inputScenes, truncated: false };
  }
}

function parseSvgNumber(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i.exec(value);
  if (!match) return null;
  const n = Number(match[0]);
  return Number.isFinite(n) ? n : null;
}

function normalizeSvgDasharray(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "none") return "none";
  const matches = trimmed.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi);
  if (!matches || matches.length === 0) return null;
  const numbers: number[] = [];
  for (const match of matches) {
    const n = Number(match);
    if (!Number.isFinite(n)) return null;
    numbers.push(n);
  }
  return numbers.map((n) => String(roundTo(n, 4))).join(" ");
}

function svgSamplesToTracks(samples: SanitizedSvgSample[]): {
  tracks: MotionTrackEvidence[];
  morphSelectors: string[];
  truncated: boolean;
} {
  const tracks: MotionTrackEvidence[] = [];
  const morphSelectors: string[] = [];
  let truncated = false;
  try {
    if (!Array.isArray(samples) || samples.length === 0) return { tracks, morphSelectors, truncated };
    const groups = new Map<string, SanitizedSvgSample[]>();
    for (const row of samples) {
      if (!isObject(row) || typeof row.selector !== "string" || !row.selector) continue;
      const list = groups.get(row.selector);
      if (list) list.push(row);
      else groups.set(row.selector, [row]);
    }
    const maxKeyframes = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
    for (const [selector, rows] of groups) {
      if (rows.length === 0) continue;
      rows.sort((a, b) => a.atMs - b.atMs);
      const dHashes = new Set<string>();
      for (const row of rows) {
        if (row.dHash) dHashes.add(row.dHash);
      }
      if (dHashes.size >= 2) morphSelectors.push(selector);
      const channels: MotionPropertyChannel[] = [];
      let trackTruncated = false;
      const buildSeries = (property: string, pick: (row: SanitizedSvgSample) => string | null): void => {
        const points: { atMs: number; value: number }[] = [];
        for (const row of rows) {
          const value = parseSvgNumber(pick(row));
          if (value === null) continue;
          points.push({ atMs: row.atMs, value });
        }
        if (points.length < 2) return;
        const distinct = new Set(points.map((p) => Math.round(p.value * 1e6) / 1e6));
        if (distinct.size < 2) return;
        let capped = false;
        let selected = points;
        if (points.length > maxKeyframes) {
          capped = true;
          selected = [];
          const seen = new Set<number>();
          for (let i = 0; i < maxKeyframes; i++) {
            const idx = maxKeyframes <= 1 ? 0 : Math.round((i * (points.length - 1)) / (maxKeyframes - 1));
            if (seen.has(idx)) continue;
            seen.add(idx);
            selected.push(points[idx]!);
          }
          trackTruncated = true;
          truncated = true;
        }
        const firstAt = selected[0]!.atMs;
        const lastAt = selected[selected.length - 1]!.atMs;
        const span = lastAt - firstAt;
        const keyframes = selected.map((point) => ({
          offset: span > 0 ? roundTo(clamp01((point.atMs - firstAt) / span), 6) : 0,
          value: roundTo(point.value, 4),
        }));
        const gaps: MotionGapCode[] = ["unmeasured-easing"];
        if (capped) gaps.push("budget-truncated");
        channels.push({
          property,
          keyframes,
          provenance: "observed-time-series",
          confidence: 0.6,
          gaps,
        });
      };
      const buildStringSeries = (
        property: string,
        pick: (row: SanitizedSvgSample) => string | null,
      ): void => {
        const points: { atMs: number; value: string }[] = [];
        for (const row of rows) {
          const value = normalizeSvgDasharray(pick(row));
          if (value === null) continue;
          points.push({ atMs: row.atMs, value });
        }
        if (points.length < 2) return;
        if (new Set(points.map((point) => point.value)).size < 2) return;
        let capped = false;
        let selected = points;
        if (points.length > maxKeyframes) {
          capped = true;
          selected = [];
          const seen = new Set<number>();
          for (let i = 0; i < maxKeyframes; i++) {
            const idx = maxKeyframes <= 1 ? 0 : Math.round((i * (points.length - 1)) / (maxKeyframes - 1));
            if (seen.has(idx)) continue;
            seen.add(idx);
            selected.push(points[idx]!);
          }
          trackTruncated = true;
          truncated = true;
        }
        const firstAt = selected[0]!.atMs;
        const lastAt = selected[selected.length - 1]!.atMs;
        const span = lastAt - firstAt;
        const keyframes = selected.map((point) => ({
          offset: span > 0 ? roundTo(clamp01((point.atMs - firstAt) / span), 6) : 0,
          value: point.value,
        }));
        const gaps: MotionGapCode[] = ["unmeasured-easing"];
        if (capped) gaps.push("budget-truncated");
        channels.push({
          property,
          keyframes,
          provenance: "observed-time-series",
          confidence: 0.6,
          gaps,
        });
      };
      buildSeries("stroke-dashoffset", (row) => row.strokeDashoffset);
      buildStringSeries("stroke-dasharray", (row) => row.strokeDasharray);
      if (channels.length === 0) continue;
      if (tracks.length >= MOTION_EVIDENCE_LIMITS.maxTracks) {
        truncated = true;
        break;
      }
      const firstAt = rows[0]!.atMs;
      const lastAt = rows[rows.length - 1]!.atMs;
      const span = lastAt - firstAt;
      const timing: MotionTiming = {
        durationMs: span > 0 ? Math.round(span) : null,
        delayMs: null,
        staggerMs: null,
        iterations: null,
        direction: null,
        fill: null,
        easing: { raw: null, normalized: null, source: "unknown", fitError: null },
      };
      const trackGaps: MotionGapCode[] = ["unmeasured-easing"];
      if (trackTruncated) trackGaps.push("budget-truncated");
      tracks.push({
        id: `svg-${tracks.length + 1}`,
        selector,
        channels: channels.slice(0, MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack),
        timing,
        provenance: "observed-time-series",
        confidence: 0.6,
        gaps: trackGaps,
      });
    }
  } catch {}
  return { tracks, morphSelectors, truncated };
}

function runBoundedCleanup(fn: () => any, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), ms);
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

const nextTrimCap = (length: number): number =>
  Math.min(length - 1, Math.max(2, Math.floor(length / 2)));

export function trimMacroPayload(
  macro: MacroRawCapture,
  graph: MotionEvidenceGraph,
  limit: number = MOTION_EVIDENCE_LIMITS.maxPayloadChars,
): boolean {
  const size = (): number => {
    try {
      return JSON.stringify({ macro, graph }).length;
    } catch {
      return 0;
    }
  };
  let trimmed = false;
  let guard = 0;
  while (size() > limit && guard++ < 400) {
    let graphCollectionsTouched = false;
    const entries: { len: () => number; trim: () => void; graphCollection?: boolean }[] = [
      ...graph.visualTracks.map((track) => ({
        len: () => track.frames.length,
        trim: () => {
          track.frames = sampleEndpointPreserving(track.frames, nextTrimCap(track.frames.length));
        },
      })),
      ...macro.visualTracks.map((track) => ({
        len: () => track.frames.length,
        trim: () => {
          track.frames = sampleEndpointPreserving(track.frames, nextTrimCap(track.frames.length));
        },
      })),
      ...graph.textAnimations.map((animation) => ({
        len: () => animation.samples.length,
        trim: () => {
          animation.samples = sampleEndpointPreserving(
            animation.samples,
            nextTrimCap(animation.samples.length),
          );
        },
      })),
      ...macro.textAnimations.map((animation) => ({
        len: () => animation.samples.length,
        trim: () => {
          animation.samples = sampleEndpointPreserving(
            animation.samples,
            nextTrimCap(animation.samples.length),
          );
        },
      })),
      {
        len: () => macro.frames.length,
        trim: () => {
          macro.frames = sampleEndpointPreserving(macro.frames, nextTrimCap(macro.frames.length));
        },
      },
      {
        len: () => macro.textSamples.length,
        trim: () => {
          macro.textSamples = sampleEndpointPreserving(
            macro.textSamples,
            nextTrimCap(macro.textSamples.length),
          );
        },
      },
      {
        len: () => macro.svgSamples.length,
        trim: () => {
          macro.svgSamples = sampleEndpointPreserving(
            macro.svgSamples,
            nextTrimCap(macro.svgSamples.length),
          );
        },
      },
      {
        len: () => graph.tracks.length,
        graphCollection: true,
        trim: () => {
          graph.tracks = sampleEndpointPreserving(graph.tracks, nextTrimCap(graph.tracks.length));
        },
      },
      {
        len: () => graph.triggers.length,
        graphCollection: true,
        trim: () => {
          graph.triggers = sampleEndpointPreserving(graph.triggers, nextTrimCap(graph.triggers.length));
        },
      },
      {
        len: () => graph.scenes.length,
        graphCollection: true,
        trim: () => {
          graph.scenes = sampleEndpointPreserving(graph.scenes, nextTrimCap(graph.scenes.length));
        },
      },
      {
        len: () => graph.textAnimations.length,
        trim: () => {
          graph.textAnimations = sampleEndpointPreserving(
            graph.textAnimations,
            nextTrimCap(graph.textAnimations.length),
          );
        },
      },
      {
        len: () => graph.visualTracks.length,
        trim: () => {
          graph.visualTracks = sampleEndpointPreserving(
            graph.visualTracks,
            nextTrimCap(graph.visualTracks.length),
          );
        },
      },
    ];
    // First pass keeps two endpoints for every >=3-entry list; only once no
    // list is above two entries do we reduce 2 -> 1.
    const anyAboveTwo = entries.some((entry) => entry.len() > 2);
    const threshold = anyAboveTwo ? 2 : 1;
    let progress = false;
    for (const entry of entries) {
      if (entry.len() > threshold) {
        entry.trim();
        if (entry.graphCollection) graphCollectionsTouched = true;
        progress = true;
      }
    }
    if (graphCollectionsTouched) pruneGraphReferences(graph);
    if (!progress) {
      graph.tracks = [];
      graph.triggers = [];
      graph.interactions = [];
      graph.timelines = [];
      graph.textAnimations = [];
      graph.visualTracks = [];
      graph.scenes = [];
      macro.frames = [];
      macro.textSamples = [];
      macro.svgSamples = [];
      macro.scenes = [];
      macro.textAnimations = [];
      macro.visualTracks = [];
      trimmed = true;
      break;
    }
    trimmed = true;
  }
  return trimmed;
}

export async function captureMacroMotion(
  url: string,
  opts?: MacroCaptureOptions,
): Promise<{ macro: MacroRawCapture; graph: MotionEvidenceGraph }> {
  const durationMs = clampNumber(opts?.durationMs, 0, MACRO_LIMITS.maxDurationMs, MACRO_LIMITS.defaultDurationMs);
  const fps: 30 | 60 = opts?.fps === 60 ? 60 : 30;
  const timeoutMs = clampNumber(opts?.timeoutMs, 1_000, 300_000, 45_000);
  const signal = opts?.signal;
  const setupDeadline = Date.now() + timeoutMs;
  const setupLimit = (): number => Math.max(1, setupDeadline - Date.now());
  const checkAborted = (): void => {
    if (signal?.aborted) throw new Error("macro motion capture cancelled");
  };
  const boundedSetup = <T>(promise: Promise<T>, label: string): Promise<T> =>
    withTimeout(promise, setupLimit(), label, signal);
  const viewportProfile = resolveViewport(opts?.viewport ?? "desktop");
  const macro: MacroRawCapture = {
    durationMs,
    frames: [],
    textSamples: [],
    svgSamples: [],
    scenes: [],
    textAnimations: [],
    visualTracks: [],
    truncated: false,
    limitations: [],
  };
  let runtime: RawRuntimeCapture | null = null;
  let cdpEvents: CdpAnimationEvent[] = [];
  let recorder: MotionRecorderSession | null = null;
  let browser: any = null;
  let cdp: any = null;
  let page: any = null;
  let screencastStarted = false;
  let rawFrames: { atMs: number; data: string; bytes: number }[] = [];
  let samplerRaw: unknown = null;
  let decodeRaw: unknown = null;
  let t0Wall = 0;
  let navigatedAtWall = 0;
  let frameEventHandler: ((params: any) => void) | null = null;
  let svgTracks: MotionTrackEvidence[] = [];
  let svgFallbackGapNeeded = false;

  const addLimitation = (message: unknown): void => {
    try {
      const clean = redactMotionText(message, MOTION_EVIDENCE_LIMITS.maxFreeTextChars).trim();
      if (!clean || macro.limitations.includes(clean)) return;
      if (macro.limitations.length >= MOTION_EVIDENCE_LIMITS.maxLimitations) {
        macro.truncated = true;
        return;
      }
      macro.limitations.push(clean);
    } catch {}
  };
  const markTruncated = (message: unknown): void => {
    macro.truncated = true;
    addLimitation(message);
  };
  const copyCdpEvents = (): void => {
    try {
      const events = recorder && recorder.cdp ? recorder.cdp.events : [];
      if (Array.isArray(events)) cdpEvents = events.map((event) => ({ ...event }));
    } catch {}
  };
  const runCleanup = async (): Promise<void> => {
    const tasks: Promise<boolean>[] = [];
    let timedOut = false;
    try {
      if (screencastStarted && cdp && typeof cdp.send === "function") {
        screencastStarted = false;
        tasks.push(runBoundedCleanup(() => cdp.send("Page.stopScreencast"), 1500));
      }
      if (cdp && typeof cdp.detach === "function") {
        tasks.push(runBoundedCleanup(() => cdp.detach(), 1500));
      }
      if (recorder && typeof recorder.dispose === "function") {
        tasks.push(runBoundedCleanup(() => recorder!.dispose(), 1500));
      }
    } catch {}
    try {
      const results = await Promise.all(tasks);
      if (results.some((ok) => !ok)) timedOut = true;
    } catch {
    } finally {
      try {
        if (cdp && typeof cdp.off === "function" && frameEventHandler) {
          cdp.off("Page.screencastFrame", frameEventHandler);
        }
      } catch {}
      try {
        if (page && typeof page.close === "function") {
          const ok = await runBoundedCleanup(() => page.close(), 1500);
          if (!ok) timedOut = true;
        }
      } catch {}
      try {
        if (browser && typeof browser.close === "function") {
          const ok = await runBoundedCleanup(() => browser.close(), 2000);
          if (!ok) timedOut = true;
        }
      } catch {}
    }
    if (timedOut) markTruncated("cleanup timed out; resources closed best-effort");
  };
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) cleanupPromise = runCleanup();
    return cleanupPromise;
  };
  try {
    opts?.registerCleanup?.(cleanup);
  } catch {}

  // Collection phase.
  try {
    checkAborted();
    const loader = opts?.loader ?? (() => import("playwright" as string));
    let chromium: any;
    try {
      ({ chromium } = await boundedSetup(
        Promise.resolve().then(() => loader()),
        "playwright loader",
      ));
    } catch (err) {
      markTruncated("playwright unavailable: " + errorText(err));
      throw err;
    }
    checkAborted();
    let launchPromise: Promise<any> | null = null;
    try {
      launchPromise = Promise.resolve().then(() =>
        chromium.launch(
          opts?.proxyServer
            ? {
                headless: true,
                proxy: { server: opts.proxyServer, bypass: "<-loopback>" },
                args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
              }
            : { headless: true },
        ),
      );
      browser = await boundedSetup(launchPromise, "browser launch");
    } catch (err) {
      if (launchPromise) {
        launchPromise.then(
          (lateBrowser) => {
            if (lateBrowser && typeof lateBrowser.close === "function") {
              void runBoundedCleanup(() => lateBrowser.close(), 2000);
            }
          },
          () => {},
        );
      }
      markTruncated("browser launch failed: " + errorText(err));
      throw err;
    }
    checkAborted();

    let navError: string | null = null;
    let lastAcceptedAtMs: number | null = null;
    let totalBytes = 0;
    let collecting = false;
    let navigated = false;
    let capReached = false;
    const appendRawFrame = (frame: { atMs: number; data: string; bytes: number }): void => {
      rawFrames.push(frame);
      totalBytes += frame.bytes;
    };
    const samplerKey = "__aww_macro_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const minFrameIntervalMs = Math.ceil(1000 / fps);

    try {
      const { width, height, ...contextOpts } = viewportProfile;
      const pagePromise = Promise.resolve().then(() =>
        browser.newPage({
          viewport: { width, height },
          ...contextOpts,
          ...(opts?.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
        }),
      );
      try {
        page = await boundedSetup(pagePromise, "new page");
      } catch (err) {
        pagePromise.then(
          (latePage) => {
            if (latePage && typeof latePage.close === "function") {
              void runBoundedCleanup(() => latePage.close(), 1500);
            }
          },
          () => {},
        );
        throw err;
      }
      try {
        // Ignore screencast frames from the previous document before navigation commits.
        page.on("framenavigated", (frame: any) => {
          try {
            if (frame === page.mainFrame()) {
              navigated = true;
              navigatedAtWall = Date.now();
            }
          } catch {}
        });
      } catch {}

      try {
        recorder = await boundedSetup(
          Promise.resolve(installMotionRecorder(page, { cdp: true, clock: false })),
          "motion recorder",
        );
      } catch (err) {
        checkAborted();
        if (/timed out/i.test(errorText(err))) throw err;
        markTruncated("motion recorder unavailable: " + errorText(err));
        recorder = null;
      }

      try {
        const context = page.context();
        cdp = await boundedSetup(
          Promise.resolve().then(() => context.newCDPSession(page)),
          "CDP session",
        );
        frameEventHandler = (params: any) => {
          try {
            const sid = params && params.sessionId;
            if (sid !== undefined && cdp) {
              try {
                Promise.resolve(cdp.send("Page.screencastFrameAck", { sessionId: sid })).catch(() => {});
              } catch {}
            }
            if (!collecting || !navigated || capReached) return;
            const data = params && typeof params.data === "string" ? params.data : "";
            if (!data) return;
            const nowWall = Date.now();
            let atMs = nowWall - t0Wall;
            try {
              const metaTs = params && params.metadata ? Number(params.metadata.timestamp) : NaN;
              if (Number.isFinite(metaTs) && metaTs > 0) {
                const metaMs = metaTs * 1000;
                if (Math.abs(metaMs - nowWall) <= 5000) atMs = metaMs - t0Wall;
              }
            } catch {}
            if (!Number.isFinite(atMs) || atMs < 0) atMs = Math.max(0, nowWall - t0Wall);
            atMs = Math.round(atMs);
            if (lastAcceptedAtMs !== null && atMs - lastAcceptedAtMs < minFrameIntervalMs) return;
            const bytes = Math.floor((data.length * 3) / 4);
            if (totalBytes + bytes > MACRO_LIMITS.maxBytes) {
              capReached = true;
              collecting = false;
              markTruncated(`filmstrip byte cap reached (${MACRO_LIMITS.maxBytes})`);
              return;
            }
            appendRawFrame({ atMs, data, bytes });
            lastAcceptedAtMs = atMs;
          } catch {}
        };
        cdp.on("Page.screencastFrame", frameEventHandler);
        try {
          await boundedSetup(Promise.resolve(cdp.send("Page.enable")), "CDP enable");
        } catch (err) {
          checkAborted();
          if (/timed out/i.test(errorText(err))) throw err;
        }
        await boundedSetup(
          Promise.resolve(
            cdp.send("Page.startScreencast", {
              format: "jpeg",
              quality: 55,
              maxWidth: 960,
              maxHeight: 600,
              everyNthFrame: 1,
            }),
          ),
          "start screencast",
        );
        screencastStarted = true;
      } catch (err) {
        checkAborted();
        if (/timed out/i.test(errorText(err))) throw err;
        addLimitation("screencast unavailable: " + errorText(err));
      }

      // Start the shared clock immediately before navigation, after all setup.
      navigated = false;
      navigatedAtWall = 0;
      t0Wall = Date.now();
      checkAborted();
      try {
        await boundedSetup(
          Promise.resolve(
            page.addInitScript(MACRO_SAMPLER_INIT, {
              key: samplerKey,
              t0Wall,
              durationMs,
              maxTextChars: MACRO_LIMITS.maxTextChars,
              maxCandidates: 40,
              maxTextSamples: MACRO_LIMITS.maxTextSamples,
              maxSvgSamples: MACRO_LIMITS.maxTextSamples,
            }),
          ),
          "sampler init script",
        );
      } catch (err) {
        checkAborted();
        if (/timed out/i.test(errorText(err))) throw err;
        markTruncated("dom sampler install failed: " + errorText(err));
      }

      collecting = true;
      const gotoPromise = withTimeout(
        Promise.resolve(page.goto(url, { waitUntil: "load", timeout: timeoutMs })),
        timeoutMs,
        "navigation",
        signal,
      ).then(
        () => null,
        (err: unknown) => errorText(err),
      );
      const deadline = t0Wall + durationMs;
      while (Date.now() < deadline && !capReached) {
        if (signal?.aborted) break;
        await sleepMs(20);
      }
      collecting = false;
      checkAborted();
      if (screencastStarted && cdp) {
        try {
          await withTimeout(
            Promise.resolve(cdp.send("Page.stopScreencast")),
            1500,
            "stop screencast",
            signal,
          );
        } catch {}
        screencastStarted = false;
      }
      checkAborted();
      if (!capReached && page && typeof page.screenshot === "function") {
        try {
          const shotPromise = Promise.resolve(
            page.screenshot({ type: "jpeg", quality: 55 }),
          ).catch(() => null);
          const shot = await Promise.race([
            shotPromise,
            sleepMs(800).then(() => null),
            signal
              ? new Promise<null>((resolve) => {
                  if (signal.aborted) resolve(null);
                  else signal.addEventListener("abort", () => resolve(null), { once: true });
                })
              : new Promise<null>(() => {}),
          ]);
          if (signal?.aborted) throw new Error("macro motion capture cancelled");
          if (shot && typeof shot.length === "number" && shot.length > 0) {
            const data = Buffer.from(shot).toString("base64");
            const bytes = shot.length;
            if (totalBytes + bytes <= MACRO_LIMITS.maxBytes) {
              const atMs = Math.max(durationMs, lastAcceptedAtMs ?? 0);
              appendRawFrame({ atMs, data, bytes });
              lastAcceptedAtMs = atMs;
            }
          } else {
            addLimitation("final screenshot unavailable");
          }
        } catch (err) {
          checkAborted();
          addLimitation("final screenshot unavailable");
        }
      }
      if (rawFrames.length > MACRO_LIMITS.maxFrames) {
        markTruncated(`filmstrip frame cap reached (${MACRO_LIMITS.maxFrames})`);
        rawFrames = sampleEndpointPreserving(rawFrames, MACRO_LIMITS.maxFrames);
      }
      const navResult = await Promise.race([
        gotoPromise,
        sleepMs(200).then(() => "__timeout__"),
      ]);
      checkAborted();
      if (typeof navResult === "string" && navResult !== "__timeout__") navError = navResult;
      if (navError) markTruncated("navigation failed: " + navError);

      let pageUnresponsive = false;
      if (page && typeof page.evaluate === "function") {
        try {
          samplerRaw = await withTimeout(
            Promise.resolve(page.evaluate(MACRO_SAMPLER_READ, { key: samplerKey })),
            2000,
            "dom sampler read",
            signal,
          );
        } catch (err) {
          checkAborted();
          const msg = errorText(err);
          markTruncated("dom sampler read failed: " + msg);
          if (/timed out/i.test(msg)) pageUnresponsive = true;
        }
      }

      if (recorder) {
        copyCdpEvents();
        if (pageUnresponsive) {
          markTruncated("recorder read skipped: page unresponsive");
        } else {
          try {
            const capture = await withTimeout(
              Promise.resolve(recorder.read()),
              2500,
              "recorder read",
              signal,
            );
            if (isObject(capture)) runtime = capture as unknown as RawRuntimeCapture;
          } catch (err) {
            checkAborted();
            markTruncated("recorder read failed: " + errorText(err));
          }
          copyCdpEvents();
        }
      }
      if (!runtime) runtime = emptyRuntimeCapture();

      if (!pageUnresponsive && rawFrames.length > 0 && page && typeof page.evaluate === "function") {
        try {
          decodeRaw = await withTimeout(
            Promise.resolve(
              page.evaluate(MACRO_DECODE_SNIPPET, {
                frames: rawFrames.map((frame, index) => ({ index, data: frame.data })),
              }),
            ),
            5000,
            "frame decode",
            signal,
          );
        } catch (err) {
          checkAborted();
          markTruncated("frame decode failed: " + errorText(err));
        }
      }
    } finally {
      copyCdpEvents();
      await cleanup();
    }
  } catch (err) {
    markTruncated("macro capture failed: " + errorText(err));
  } finally {
    copyCdpEvents();
    await cleanup();
  }

  // Analysis phase: always process whatever was collected.
  const sampler = sanitizeSamplerOutput(samplerRaw);
  macro.textSamples = sampler.textSamples;
  macro.svgSamples = sampler.svgSamples;
  if (sampler.truncated) markTruncated("dom sampler truncated");
  for (const item of sampler.limitations) addLimitation(item);

  try {
    const decodedByIndex = new Map<number, { signature: number[]; changedFraction: number }>();
    if (isObject(decodeRaw)) {
      if (decodeRaw.truncated === true) markTruncated("frame decode truncated");
      if (Array.isArray(decodeRaw.limitations)) {
        for (const item of decodeRaw.limitations) {
          if (typeof item === "string" && item) markTruncated(item);
        }
      }
      if (Array.isArray(decodeRaw.results)) {
        for (const row of decodeRaw.results) {
          if (!isObject(row)) continue;
          const idx = finiteNumber(row.index);
          if (idx === null || !Number.isInteger(idx) || idx < 0 || idx >= rawFrames.length) continue;
          const signature = sanitizeSignature(row.signature);
          const changedFraction = clamp01(finiteNumber(row.changedFraction) ?? 0);
          decodedByIndex.set(idx, { signature, changedFraction });
        }
      }
    }
    const nearestSnapshot = (atMs: number): SamplerSnapshot | null => {
      if (sampler.snapshots.length === 0) return null;
      let best = sampler.snapshots[0]!;
      let bestDiff = Math.abs(best.atMs - atMs);
      for (let i = 1; i < sampler.snapshots.length; i++) {
        const snap = sampler.snapshots[i]!;
        const diff = Math.abs(snap.atMs - atMs);
        if (diff < bestDiff) {
          best = snap;
          bestDiff = diff;
        }
      }
      return best;
    };
    const frames: FilmstripFrame[] = rawFrames.map((raw, index) => {
      const decoded = decodedByIndex.get(index);
      const signature = decoded ? decoded.signature : new Array<number>(64).fill(0);
      const changedFraction = decoded ? decoded.changedFraction : 0;
      const snap = nearestSnapshot(raw.atMs);
      const frame: FilmstripFrame = {
        atMs: raw.atMs,
        scrollY: snap ? roundTo(snap.scrollY, 2) : 0,
        shotHash: hashSignature(signature),
        signature,
        changedFraction,
        viewport: { width: viewportProfile.width, height: viewportProfile.height },
      };
      if (snap && snap.rects.length > 0) frame.rects = snap.rects;
      return frame;
    });
    const navAtMs = navigatedAtWall > 0 && t0Wall > 0 ? navigatedAtWall - t0Wall : null;
    const trimmed = trimLeadingPrePaintFrames(
      frames,
      navAtMs,
      frames.map((_, index) => decodedByIndex.has(index)),
    );
    if (trimmed.dropped > 0) {
      addLimitation(
        `dropped ${trimmed.dropped} leading pre-paint uniform filmstrip frame${trimmed.dropped === 1 ? "" : "s"}`,
      );
    }
    const visibleFrames = trimmed.frames.slice();
    visibleFrames.sort((a, b) => a.atMs - b.atMs);
    macro.frames = visibleFrames;
  } catch (err) {
    markTruncated("frame analysis failed: " + errorText(err));
  }

  try {
    const segResult = segmentScenesInternal(macro.frames, {
      windowMs: 200,
      settleDelta: 0.02,
      minSceneMs: MACRO_LIMITS.minSceneMs,
    });
    let scenes = segResult.scenes;
    if (segResult.truncated) markTruncated(`scenes capped at ${MACRO_LIMITS.maxScenes}`);
    const routeOffset =
      sampler.timeOrigin !== null && sampler.timeOrigin > 0 && t0Wall > 0
        ? Math.max(0, sampler.timeOrigin - t0Wall)
        : 0;
    const routeEvents = extractRouteEvents(runtime, routeOffset);
    if (routeEvents.length > 0) {
      const applied = applyRouteTransitions(scenes, routeEvents, {
        minSceneMs: MACRO_LIMITS.minSceneMs,
        maxScenes: MACRO_LIMITS.maxScenes,
      });
      scenes = applied.scenes;
      if (applied.truncated) markTruncated(`scenes capped at ${MACRO_LIMITS.maxScenes}`);
      for (const ev of routeEvents) {
        addLimitation(`${ev.detail} (${Math.round(ev.atMs)}ms)`);
      }
    }
    macro.scenes = scenes;
  } catch (err) {
    markTruncated("scene analysis failed: " + errorText(err));
  }

  try {
    macro.textAnimations = inferTextAnimations(sampler.textSamples.map((row) => ({ ...row })));
    const textSampleCapHit = sampler.limitations.some((item) => /text samples capped at/i.test(item));
    if (textSampleCapHit) {
      for (const anim of macro.textAnimations) {
        let count = 0;
        for (const sample of macro.textSamples) {
          if (sample.selector === anim.selector) count++;
        }
        if (count >= MACRO_LIMITS.maxTextSamples && !anim.gaps.includes("budget-truncated")) {
          anim.gaps.push("budget-truncated");
        }
      }
    }
    if (macro.textAnimations.some((anim) => anim.gaps.includes("budget-truncated"))) {
      markTruncated("text animations capped");
    }
  } catch (err) {
    markTruncated("text analysis failed: " + errorText(err));
  }

  try {
    const renderers = runtime && Array.isArray(runtime.renderers) ? runtime.renderers : [];
    macro.visualTracks = inferVisualTracks(macro.frames, renderers);
    const uniqueRendererSelectors = new Set<string>();
    for (const raw of renderers) {
      if (!isObject(raw)) continue;
      const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars).trim();
      if (selector) uniqueRendererSelectors.add(selector);
    }
    if (uniqueRendererSelectors.size > MOTION_EVIDENCE_LIMITS.maxVisualTracks) {
      markTruncated(`visual tracks capped at ${MOTION_EVIDENCE_LIMITS.maxVisualTracks} renderers`);
    }
    if (macro.visualTracks.some((track) => track.gaps.includes("budget-truncated"))) {
      markTruncated("visual tracks truncated");
    }
    if (
      macro.visualTracks.length > 0 &&
      macro.frames.length > MOTION_EVIDENCE_LIMITS.maxVisualFrames
    ) {
      markTruncated(`visual frames capped at ${MOTION_EVIDENCE_LIMITS.maxVisualFrames} per track`);
    }
    for (const track of macro.visualTracks) {
      if (track.renderer === "webgl") {
        addLimitation(`webgl renderer ${track.selector} is opaque; motion inferred from filmstrip only`);
      }
    }
    const svgResult = svgSamplesToTracks(sampler.svgSamples);
    svgTracks = svgResult.tracks;
    const svgSampleCapHit = sampler.limitations.some((item) => /svg samples capped at/i.test(item));
    if (svgSampleCapHit) {
      for (const track of svgTracks) {
        let count = 0;
        for (const sample of sampler.svgSamples) {
          if (sample.selector === track.selector) count++;
        }
        if (count >= MACRO_LIMITS.maxTextSamples && !track.gaps.includes("budget-truncated")) {
          track.gaps.push("budget-truncated");
        }
      }
    }
    if (svgResult.truncated) markTruncated("svg stroke samples truncated");
    for (const row of sampler.svgSamples) {
      if (row.dTruncated) {
        markTruncated("svg path data truncated at 20000 chars");
        break;
      }
    }
    const fallbackSelectors: string[] = [];
    for (const sel of [...svgResult.morphSelectors, ...sampler.svgFallbacks]) {
      if (sel && !fallbackSelectors.includes(sel)) fallbackSelectors.push(sel);
    }
    for (const sel of fallbackSelectors) {
      addLimitation(`unparseable svg morph/smil animation on ${sel}; using visual fallback`);
      svgFallbackGapNeeded = true;
      if (macro.visualTracks.some((track) => track.selector === sel)) continue;
      if (macro.visualTracks.length >= MOTION_EVIDENCE_LIMITS.maxVisualTracks) {
        markTruncated(`visual tracks capped at ${MOTION_EVIDENCE_LIMITS.maxVisualTracks} renderers`);
        continue;
      }
      let roi = { x: 0, y: 0, width: 0, height: 0 };
      for (const frame of macro.frames) {
        const rect = frame.rects ? frame.rects.find((item) => item.selector === sel) : undefined;
        if (rect) {
          roi = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
          break;
        }
      }
      const fallback = inferVisualTracks(macro.frames, [{ selector: sel, renderer: "unknown", roi }]);
      if (fallback[0]) macro.visualTracks.push(fallback[0]);
    }
    macro.visualTracks = macro.visualTracks.map((track, index) => ({
      ...track,
      id: `visual-${index + 1}`,
    }));
    if (macro.visualTracks.some((track) => track.gaps.includes("budget-truncated"))) {
      markTruncated("visual tracks truncated");
    }
    if (runtime && runtime.truncated) {
      markTruncated("runtime recorder truncated");
    }
  } catch (err) {
    markTruncated("visual analysis failed: " + errorText(err));
  }

  let graph: MotionEvidenceGraph;
  try {
    const graphRuntime: RawRuntimeCapture | undefined = runtime
      ? { ...runtime, renderers: [] }
      : undefined;
    const built = buildMotionEvidenceGraph({
      macro: {
        scenes: macro.scenes,
        textAnimations: macro.textAnimations,
        visualTracks: macro.visualTracks,
      },
      ...(graphRuntime ? { runtime: graphRuntime } : {}),
      cdp: cdpEvents,
    });
    graph = built.graph;
    if (Array.isArray(built.warnings)) {
      for (const warning of built.warnings.slice(0, 5)) addLimitation(warning);
    }
    for (const track of svgTracks) {
      if (graph.tracks.length >= MOTION_EVIDENCE_LIMITS.maxTracks) {
        markTruncated(`motion tracks capped at ${MOTION_EVIDENCE_LIMITS.maxTracks}`);
        break;
      }
      graph.tracks.push(track);
    }
  } catch (err) {
    markTruncated("motion evidence graph build failed: " + errorText(err));
    graph = emptyGraph();
  }

  const syncMacroToGraph = (): void => {
    try {
      const addGraphGap = (gap: MotionGapCode): void => {
        if (!graph.gaps.includes(gap)) graph.gaps.push(gap);
      };
      for (const anim of macro.textAnimations) {
        for (const gap of anim.gaps) addGraphGap(gap);
      }
      for (const track of macro.visualTracks) {
        for (const gap of track.gaps) addGraphGap(gap);
      }
      for (const track of svgTracks) {
        for (const gap of track.gaps) addGraphGap(gap);
        for (const channel of track.channels) {
          for (const gap of channel.gaps) addGraphGap(gap);
        }
      }
      if (svgFallbackGapNeeded) addGraphGap("opaque-renderer");
      if (macro.truncated) {
        graph.truncated = true;
        addGraphGap("budget-truncated");
      }
      for (const limitation of macro.limitations) {
        const clean = redactMotionText(limitation, MOTION_EVIDENCE_LIMITS.maxFreeTextChars).trim();
        if (!clean || graph.limitations.includes(clean)) continue;
        if (graph.limitations.length >= MOTION_EVIDENCE_LIMITS.maxLimitations) {
          graph.truncated = true;
          addGraphGap("budget-truncated");
          break;
        }
        graph.limitations.push(clean);
      }
    } catch {}
  };
  syncMacroToGraph();

  // Bound the combined serialized payload.
  try {
    const limit = MOTION_EVIDENCE_LIMITS.maxPayloadChars;
    if (trimMacroPayload(macro, graph, limit)) {
      macro.truncated = true;
      graph.truncated = true;
      if (!graph.gaps.includes("budget-truncated")) graph.gaps.push("budget-truncated");
      addLimitation(`macro payload capped at ${limit} serialized chars`);
    }
  } catch {}

  syncMacroToGraph();
  return { macro, graph };
}
