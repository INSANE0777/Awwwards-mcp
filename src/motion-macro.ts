import {
  MOTION_EVIDENCE_LIMITS,
  normalizeMotionEvidence,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
  type MotionEvidenceGraph,
  type MotionGapCode,
  type MotionScene,
  type MotionTextAnimation,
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
}

export interface MacroRawCapture {
  durationMs: number;
  frames: FilmstripFrame[];
  textSamples: { selector: string; atMs: number; text: string }[];
  svgSamples: { selector: string; atMs: number; strokeDashoffset: string | null; dHash: string | null }[];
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

function hashSignature(signature: number[]): string {
  let h = 2166136261;
  for (let i = 0; i < signature.length; i++) {
    const value = Math.round(clamp01(finiteNumber(signature[i]) ?? 0) * 255) & 255;
    h ^= value;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function meanSignature(
  frames: { atMs: number; signature: number[] }[],
  startIdx: number,
  endIdx: number,
): number[] {
  const len = 64;
  const out = new Array<number>(len).fill(0);
  let count = 0;
  for (let i = startIdx; i <= endIdx; i++) {
    const sig = frames[i]?.signature;
    if (!Array.isArray(sig)) continue;
    const n = Math.min(len, sig.length);
    for (let j = 0; j < n; j++) out[j] = (out[j] ?? 0) + (finiteNumber(sig[j]) ?? 0);
    count++;
  }
  if (count > 0) {
    for (let j = 0; j < len; j++) out[j] = (out[j] ?? 0) / count;
  }
  return out;
}

export function segmentScenes(
  frames: FilmstripFrame[],
  opts?: { windowMs?: number; settleDelta?: number; minSceneMs?: number },
): MotionScene[] {
  try {
    if (!Array.isArray(frames) || frames.length === 0) return [];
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
    if (list.length === 0) return [];
    list.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
    const lastAt = list[list.length - 1]!.atMs;
    const n = list.length;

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

    interface Seg {
      startIdx: number;
      endIdx: number;
    }
    const segs: Seg[] = [];
    for (let i = 0; i < n; i++) {
      const last = segs[segs.length - 1];
      if (last && motionFlags[last.endIdx] === motionFlags[i]) {
        last.endIdx = i;
      } else {
        segs.push({ startIdx: i, endIdx: i });
      }
    }

    const computeTimes = (ranges: Seg[]): { startMs: number; endMs: number }[] => {
      const boundaries: number[] = [];
      for (let k = 0; k < ranges.length - 1; k++) {
        const left = list[ranges[k]!.endIdx]!;
        const right = list[ranges[k + 1]!.startIdx]!;
        let boundary = Math.round((left.atMs + right.atMs) / 2);
        if (!Number.isFinite(boundary)) boundary = right.atMs;
        if (boundaries.length > 0 && boundary < boundaries[boundaries.length - 1]!) {
          boundary = boundaries[boundaries.length - 1]!;
        }
        boundary = Math.min(lastAt, Math.max(0, boundary));
        boundaries.push(boundary);
      }
      return ranges.map((_, k) => ({
        startMs: k === 0 ? 0 : boundaries[k - 1]!,
        endMs: k === ranges.length - 1 ? lastAt : boundaries[k]!,
      }));
    };

    // Drop/merge scenes shorter than minSceneMs.
    let guard = 0;
    while (segs.length > 1 && guard++ < 10_000) {
      const times = computeTimes(segs);
      let shortIdx = -1;
      for (let k = 0; k < segs.length; k++) {
        if (times[k]!.endMs - times[k]!.startMs < minSceneMs) {
          shortIdx = k;
          break;
        }
      }
      if (shortIdx === -1) break;
      const mergeIdx = shortIdx > 0 ? shortIdx - 1 : 0;
      const a = segs[mergeIdx]!;
      const b = segs[mergeIdx + 1]!;
      segs.splice(mergeIdx, 2, { startIdx: a.startIdx, endIdx: b.endIdx });
    }

    // Merge adjacent near-identical states.
    guard = 0;
    while (segs.length > 1 && guard++ < 10_000) {
      let merged = false;
      for (let k = 0; k < segs.length - 1; k++) {
        const leftSig = meanSignature(list, segs[k]!.startIdx, segs[k]!.endIdx);
        const rightSig = meanSignature(list, segs[k + 1]!.startIdx, segs[k + 1]!.endIdx);
        if (meanAbsDiff(leftSig, rightSig) <= NEAR_IDENTICAL) {
          const a = segs[k]!;
          const b = segs[k + 1]!;
          segs.splice(k, 2, { startIdx: a.startIdx, endIdx: b.endIdx });
          merged = true;
          break;
        }
      }
      if (!merged) break;
    }

    // Cap scenes at MACRO_LIMITS.maxScenes by merging the closest adjacent pair.
    while (segs.length > MACRO_LIMITS.maxScenes) {
      let bestIdx = 0;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (let k = 0; k < segs.length - 1; k++) {
        const leftSig = meanSignature(list, segs[k]!.startIdx, segs[k]!.endIdx);
        const rightSig = meanSignature(list, segs[k + 1]!.startIdx, segs[k + 1]!.endIdx);
        const diff = meanAbsDiff(leftSig, rightSig);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = k;
        }
      }
      const a = segs[bestIdx]!;
      const b = segs[bestIdx + 1]!;
      segs.splice(bestIdx, 2, { startIdx: a.startIdx, endIdx: b.endIdx });
    }

    const times = computeTimes(segs);
    return segs.map((_, k) => {
      const startMs = k === 0 ? 0 : Math.max(0, Math.round(times[k]!.startMs));
      const endMs =
        k === segs.length - 1 ? Math.max(startMs, Math.round(lastAt)) : Math.max(startMs, Math.round(times[k]!.endMs));
      return {
        id: `scene-${k + 1}`,
        label: "load",
        startPx: 0,
        endPx: 0,
        startMs,
        endMs,
        triggerIds: [],
        trackIds: [],
        routeTransition: false,
      } satisfies MotionScene;
    });
  } catch {
    return [];
  }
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
  if (isScrambleTexts(texts)) return "scramble";
  if (isFragmentationTexts(texts)) return "fragmentation";
  return "substitution";
}

export function inferTextAnimations(
  samples: { selector: string; atMs: number; text: string }[],
): MotionTextAnimation[] {
  try {
    if (!Array.isArray(samples) || samples.length === 0) return [];
    const groups = new Map<string, { selector: string; atMs: number; text: string; order: number }[]>();
    let order = 0;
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
        if (groups.size >= MOTION_EVIDENCE_LIMITS.maxTextAnimations) continue;
        rows = [];
        groups.set(selector, rows);
      }
      rows.push({ selector, atMs: Math.max(0, atMs), text, order: order++ });
    }
    const out: MotionTextAnimation[] = [];
    for (const [selector, rows] of groups) {
      if (out.length >= MOTION_EVIDENCE_LIMITS.maxTextAnimations) break;
      rows.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
      let sampled = rows;
      if (rows.length > MACRO_LIMITS.maxTextSamples) {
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

export function inferVisualTracks(
  frames: FilmstripFrame[],
  renderers: { selector: string; renderer: MotionVisualTrack["renderer"]; roi: { x: number; y: number; width: number; height: number } }[],
): MotionVisualTrack[] {
  try {
    if (!Array.isArray(renderers) || renderers.length === 0) return [];
    const list: { atMs: number; shotHash: string; signature: number[]; order: number }[] = [];
    if (Array.isArray(frames)) {
      for (let i = 0; i < frames.length; i++) {
        const frame = frames[i];
        if (!isObject(frame)) continue;
        const atMs = finiteNumber(frame.atMs);
        if (atMs === null) continue;
        list.push({
          atMs: Math.max(0, atMs),
          shotHash: typeof frame.shotHash === "string" ? frame.shotHash : "",
          signature: sanitizeSignature(frame.signature),
          order: i,
        });
      }
    }
    list.sort((a, b) => a.atMs - b.atMs || a.order - b.order);
    const maxFrames = MOTION_EVIDENCE_LIMITS.maxVisualFrames;
    let sampled = list;
    if (list.length > maxFrames) {
      const picked: typeof list = [];
      const seen = new Set<number>();
      for (let i = 0; i < maxFrames; i++) {
        const idx = maxFrames <= 1 ? 0 : Math.round((i * (list.length - 1)) / (maxFrames - 1));
        if (seen.has(idx)) continue;
        seen.add(idx);
        picked.push(list[idx]!);
      }
      sampled = picked;
    }
    const out: MotionVisualTrack[] = [];
    const seenSelectors = new Set<string>();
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
        const hash = frame.shotHash.trim()
          ? redactMotionLabel(frame.shotHash, MOTION_EVIDENCE_LIMITS.maxValueChars)
          : hashSignature(frame.signature);
        const delta = prevSig ? meanAbsDiff(prevSig, frame.signature) : 0;
        trackFrames.push({
          atMs: Math.max(0, roundTo(frame.atMs, 2)),
          shotHash: hash || hashSignature(frame.signature),
          meanDelta: roundTo(Math.max(0, delta), 6),
        });
        prevSig = frame.signature;
      }
      out.push({
        id: `visual-${out.length + 1}`,
        selector,
        renderer,
        opaque: true,
        roi,
        frames: trackFrames.slice(0, maxFrames),
        provenance: "visual-inference",
        confidence: 0.3,
        gaps: ["opaque-renderer"],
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
    const t0Wall = Number(arg.t0Wall) || Date.now();
    const durationMs = Math.max(0, Number(arg.durationMs) || 0);
    const maxTextChars = Math.max(16, Math.min(120, Number(arg.maxTextChars) || 120));
    const maxCandidates = Math.max(1, Math.min(40, Number(arg.maxCandidates) || 40));
    const maxPerSelector = Math.max(2, Math.min(24, Number(arg.maxTextSamples) || 24));
    const maxSvgPer = Math.max(2, Math.min(24, Number(arg.maxSvgSamples) || 24));
    const maxTextSelectors = 40;
    const maxSvgSelectors = 40;
    const maxSnapshots = 480;
    const state: any = {
      t0Wall: t0Wall,
      stopAtWall: t0Wall + durationMs + 2000,
      stopped: false,
      text: [],
      svg: [],
      snapshots: [],
      candidates: [],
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
      _rectEls: [],
      _rectSels: [],
      _scanned: false,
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
        const path = parts.join(">");
        return path.length > maxChars ? "" : path;
      } catch {
        return "";
      }
    }

    function redactSampleText(value: any): string {
      let text = "";
      try {
        text = String(value === undefined || value === null ? "" : value);
      } catch {
        text = "";
      }
      try {
        text = text.replace(/\b(https?):\/\/[^\s"'<>`]+/gi, function (match: string, scheme: string) {
          let host = match.slice(scheme.length + 3);
          const at = host.lastIndexOf("@");
          if (at !== -1) host = host.slice(at + 1);
          const slash = host.search(/[\/?#]/);
          if (slash !== -1) host = host.slice(0, slash);
          return scheme + "://" + host;
        });
      } catch {}
      try {
        text = text.replace(
          /\b(?:blob|filesystem|view-source|data|javascript|vbscript|mailto|tel|urn):[^\s"'<>`]*/gi,
          function (match: string) {
            const idx = match.indexOf(":");
            return idx >= 0 ? match.slice(0, idx + 1) : match;
          },
        );
      } catch {}
      try {
        text = text.replace(/\/\/[^\s"'<>`]+/g, function (match: string) {
          let rest = match.slice(2);
          const at = rest.lastIndexOf("@");
          if (at !== -1) rest = rest.slice(at + 1);
          const slash = rest.search(/[\/?#]/);
          if (slash !== -1) rest = rest.slice(0, slash);
          return "//" + rest;
        });
      } catch {}
      try {
        text = text.replace(/(\S+)\?[^\s]*/g, function (match: string, prefix: string) {
          if (prefix.indexOf("/") !== -1 || prefix.indexOf("=") !== -1) return prefix;
          return match;
        });
      } catch {}
      try {
        text = text.replace(
          /\b(token|secret|password|passwd|pwd|api[_-]?key|access[_-]?token|authorization|bearer|key)\s*[=:]\s*[^\s]+/gi,
          function (_match: string, keyName: string) {
            return keyName + "=[redacted]";
          },
        );
      } catch {}
      try {
        text = text.replace(/\s+/g, " ").trim();
      } catch {}
      return text.length > maxTextChars ? text.slice(0, maxTextChars) : text;
    }

    function isSensitiveElement(el: any): boolean {
      try {
        const tag = String(el.tagName || "").toLowerCase();
        if (
          tag === "input" ||
          tag === "textarea" ||
          tag === "select" ||
          tag === "option" ||
          tag === "script" ||
          tag === "style" ||
          tag === "noscript" ||
          tag === "template"
        ) {
          return true;
        }
        if (el.isContentEditable === true) return true;
        if (typeof el.closest === "function") {
          if (el.closest("[contenteditable]:not([contenteditable='false'])")) return true;
        }
        if (typeof el.getAttribute === "function") {
          const type = String(el.getAttribute("type") || "").toLowerCase();
          if (type === "password") return true;
        }
      } catch {}
      return false;
    }

    function scanDom(): void {
      try {
        if (!doc) return;
        const body = doc.body;
        if (!body) return;
        if (doc.readyState === "loading" && body.children && body.children.length === 0) return;
        if (state._scanned) return;
        state._scanned = true;
        const rectEls: any[] = [];
        const rectSels: string[] = [];
        const addRect = function (el: any) {
          if (rectEls.length >= maxCandidates) return;
          if (!el || el.nodeType !== 1) return;
          const sel = selPath(el, 200);
          if (!sel || rectSels.indexOf(sel) !== -1) return;
          rectEls.push(el);
          rectSels.push(sel);
        };
        const addText = function (el: any) {
          if (state._textEls.length >= maxTextSelectors) return;
          if (!el || el.nodeType !== 1) return;
          if (isSensitiveElement(el)) return;
          const tag = String(el.tagName || "").toLowerCase();
          if (tag === "html" || tag === "body" || tag === "head" || tag === "svg" || tag === "path") return;
          let text = "";
          try {
            text = String(el.textContent || "");
          } catch {
            text = "";
          }
          text = text.replace(/\s+/g, " ").trim();
          if (!text || text.length > 500) return;
          const sel = selPath(el, 200);
          if (!sel || state._textSels.indexOf(sel) !== -1) return;
          state._textEls.push(el);
          state._textSels.push(sel);
          state._textCounts.push(0);
          state._textLastKeys.push("");
        };

        let idNodes: any = null;
        try {
          idNodes = doc.querySelectorAll("[id]");
        } catch {
          idNodes = null;
        }
        if (idNodes) {
          const total = Math.min(4096, Number(idNodes.length) || 0);
          for (let i = 0; i < total && rectEls.length < maxCandidates; i++) addRect(idNodes[i]);
          for (let i = 0; i < total && state._textEls.length < maxTextSelectors; i++) addText(idNodes[i]);
        }
        let all: any = null;
        try {
          all = doc.getElementsByTagName("*");
        } catch {
          all = null;
        }
        if (all) {
          const total = Math.min(4000, Number(all.length) || 0);
          if (state._textEls.length < maxTextSelectors) {
            for (let i = 0; i < total && state._textEls.length < maxTextSelectors; i++) {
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
              addText(el);
            }
            for (let i = 0; i < total && state._textEls.length < maxTextSelectors; i++) {
              addText(all[i]);
            }
          }
          if (rectEls.length < maxCandidates) {
            for (let i = 0; i < total && rectEls.length < maxCandidates; i++) {
              const el = all[i];
              if (!el || el.nodeType !== 1) continue;
              const tag = String(el.tagName || "").toLowerCase();
              if (
                tag === "script" ||
                tag === "style" ||
                tag === "head" ||
                tag === "meta" ||
                tag === "link" ||
                tag === "title"
              ) {
                continue;
              }
              addRect(el);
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
          for (let i = 0; i < total && state._svgEls.length < maxSvgSelectors; i++) {
            const el = svgNodes[i];
            if (!el || el.nodeType !== 1) continue;
            const sel = selPath(el, 200);
            if (!sel || state._svgSels.indexOf(sel) !== -1) continue;
            state._svgEls.push(el);
            state._svgSels.push(sel);
            state._svgCounts.push(0);
            state._svgLastKeys.push("");
          }
        }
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

    function sample(): void {
      try {
        if (!state._scanned) scanDom();
        const atMs = Math.max(0, Math.round(Date.now() - t0Wall));

        for (let i = 0; i < state._textEls.length; i++) {
          const el = state._textEls[i];
          let text = "";
          try {
            text = redactSampleText(el.textContent || "");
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
          let dHash: string | null = null;
          try {
            let cs: any = null;
            try {
              cs = g.getComputedStyle(el);
            } catch {
              cs = null;
            }
            let val = "";
            if (cs && typeof cs.getPropertyValue === "function") {
              try {
                val = String(cs.getPropertyValue("stroke-dashoffset") || "");
              } catch {
                val = "";
              }
            }
            if (!val && typeof el.getAttribute === "function") {
              try {
                val = String(el.getAttribute("stroke-dashoffset") || "");
              } catch {
                val = "";
              }
            }
            val = val.trim();
            if (val) {
              try {
                val = val.replace(/\?[^\s]*/g, "");
              } catch {}
              dash = val.slice(0, 120);
            }
          } catch {
            dash = null;
          }
          try {
            const tag = String(el.tagName || "").toLowerCase();
            if (tag === "path" && typeof el.getAttribute === "function") {
              const d = String(el.getAttribute("d") || "");
              if (d) {
                let h = 2166136261;
                const limit = Math.min(d.length, 20000);
                for (let k = 0; k < limit; k++) {
                  h ^= d.charCodeAt(k);
                  h = Math.imul(h, 16777619) >>> 0;
                }
                dHash = h.toString(16).padStart(8, "0");
              }
            }
          } catch {
            dHash = null;
          }
          const key = String(dash) + "|" + String(dHash);
          if (key === state._svgLastKeys[i]) continue;
          state._svgLastKeys[i] = key;
          const sel = state._svgSels[i];
          const count = state._svgCounts[i] || 0;
          if (count < maxSvgPer) {
            state.svg.push({ selector: sel, atMs: atMs, strokeDashoffset: dash, dHash: dHash });
            state._svgCounts[i] = count + 1;
          } else {
            for (let k = state.svg.length - 1; k >= 0; k--) {
              const row = state.svg[k];
              if (row && row.selector === sel) {
                row.atMs = atMs;
                row.strokeDashoffset = dash;
                row.dHash = dHash;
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
          state.truncated = true;
          if (state.limitations.indexOf("dom snapshot cap reached") === -1) {
            state.limitations.push("dom snapshot cap reached");
          }
        }
      } catch {}
    }

    let lastSampleWall = 0;
    function loop(): void {
      try {
        if (state.stopped) return;
        const wall = Date.now();
        if (wall >= state.stopAtWall) {
          state.stopped = true;
          return;
        }
        if (wall - lastSampleWall >= 30) {
          lastSampleWall = wall;
          sample();
        }
        if (typeof g.requestAnimationFrame === "function") {
          g.requestAnimationFrame(loop);
        } else {
          g.setTimeout(loop, 33);
        }
      } catch {}
    }
    try {
      if (typeof g.requestAnimationFrame === "function") g.requestAnimationFrame(loop);
      else g.setTimeout(loop, 33);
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
    out.truncated = state.truncated === true;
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
          dHash: typeof row.dHash === "string" ? row.dHash.slice(0, 64) : null,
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

function sanitizeSamplerOutput(raw: unknown): {
  textSamples: { selector: string; atMs: number; text: string }[];
  svgSamples: { selector: string; atMs: number; strokeDashoffset: string | null; dHash: string | null }[];
  snapshots: SamplerSnapshot[];
  truncated: boolean;
  limitations: string[];
} {
  const out = {
    textSamples: [] as { selector: string; atMs: number; text: string }[],
    svgSamples: [] as {
      selector: string;
      atMs: number;
      strokeDashoffset: string | null;
      dHash: string | null;
    }[],
    snapshots: [] as SamplerSnapshot[],
    truncated: false,
    limitations: [] as string[],
  };
  try {
    if (!isObject(raw)) return out;
    out.truncated = raw.truncated === true;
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
        let dHash: string | null = null;
        if (typeof row.dHash === "string" && /^[a-f0-9]{1,64}$/i.test(row.dHash)) {
          dHash = row.dHash.toLowerCase();
        }
        out.svgSamples.push({ selector, atMs: Math.max(0, atMs), strokeDashoffset, dHash });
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

export async function captureMacroMotion(
  url: string,
  opts?: MacroCaptureOptions,
): Promise<{ macro: MacroRawCapture; graph: MotionEvidenceGraph }> {
  const durationMs = clampNumber(opts?.durationMs, 0, MACRO_LIMITS.maxDurationMs, MACRO_LIMITS.defaultDurationMs);
  const fps: 30 | 60 = opts?.fps === 60 ? 60 : 30;
  const timeoutMs = clampNumber(opts?.timeoutMs, 1_000, 300_000, 45_000);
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
  let screencastStarted = false;
  let page: any = null;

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

  try {
    const loader = opts?.loader ?? (() => import("playwright" as string));
    let chromium: any;
    try {
      ({ chromium } = await loader());
    } catch (err) {
      markTruncated("playwright unavailable: " + errorText(err));
      throw err;
    }
    try {
      browser = await chromium.launch(
        opts?.proxyServer
          ? {
              headless: true,
              proxy: { server: opts.proxyServer, bypass: "<-loopback>" },
              args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            }
          : { headless: true },
      );
    } catch (err) {
      markTruncated("browser launch failed: " + errorText(err));
      throw err;
    }

    let navError: string | null = null;
    let rawFrames: { atMs: number; data: string; bytes: number }[] = [];
    let samplerRaw: unknown = null;
    let decodeRaw: unknown = null;
    let lastAcceptedAtMs: number | null = null;
    let totalBytes = 0;
    let collecting = false;
    let capReached = false;
    const t0Wall = Date.now();
    const samplerKey = "__aww_macro_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const minFrameIntervalMs = Math.max(0, Math.floor(1000 / fps) - 5);

    try {
      const viewport = resolveViewport(opts?.viewport ?? "desktop");
      const { width, height, ...contextOpts } = viewport;
      page = await browser.newPage({
        viewport: { width, height },
        ...contextOpts,
        ...(opts?.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
      });

      try {
        recorder = await installMotionRecorder(page, { cdp: true, clock: false });
      } catch (err) {
        markTruncated("motion recorder unavailable: " + errorText(err));
        recorder = null;
      }

      try {
        const context = page.context();
        cdp = await context.newCDPSession(page);
        cdp.on("Page.screencastFrame", (params: any) => {
          try {
            const sid = params && params.sessionId;
            if (sid !== undefined && cdp) {
              try {
                Promise.resolve(
                  cdp.send("Page.screencastFrameAck", { sessionId: sid }),
                ).catch(() => {});
              } catch {}
            }
            if (!collecting || capReached) return;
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
            if (rawFrames.length >= MACRO_LIMITS.maxFrames) {
              capReached = true;
              collecting = false;
              markTruncated(`filmstrip frame cap reached (${MACRO_LIMITS.maxFrames})`);
              return;
            }
            if (totalBytes + bytes > MACRO_LIMITS.maxBytes) {
              capReached = true;
              collecting = false;
              markTruncated(`filmstrip byte cap reached (${MACRO_LIMITS.maxBytes})`);
              return;
            }
            rawFrames.push({ atMs, data, bytes });
            totalBytes += bytes;
            lastAcceptedAtMs = atMs;
          } catch {}
        });
        try {
          await cdp.send("Page.enable");
        } catch {}
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: 55,
          maxWidth: 960,
          maxHeight: 600,
          everyNthFrame: 1,
        });
        screencastStarted = true;
      } catch (err) {
        addLimitation("screencast unavailable: " + errorText(err));
        cdp = cdp ?? null;
      }

      try {
        await page.addInitScript(MACRO_SAMPLER_INIT, {
          key: samplerKey,
          t0Wall,
          durationMs,
          maxTextChars: MACRO_LIMITS.maxTextChars,
          maxCandidates: 40,
          maxTextSamples: MACRO_LIMITS.maxTextSamples,
          maxSvgSamples: MACRO_LIMITS.maxTextSamples,
        });
      } catch (err) {
        markTruncated("dom sampler install failed: " + errorText(err));
      }

      collecting = true;
      const gotoPromise = Promise.resolve(page.goto(url, { waitUntil: "load", timeout: timeoutMs })).then(
        () => null,
        (err: unknown) => errorText(err),
      );
      const deadline = t0Wall + durationMs;
      while (Date.now() < deadline && !capReached) {
        await sleepMs(25);
      }
      collecting = false;
      if (screencastStarted && cdp) {
        try {
          await cdp.send("Page.stopScreencast");
        } catch {}
        screencastStarted = false;
      }
      const navResult = await Promise.race([gotoPromise, sleepMs(200).then(() => "__timeout__" )]);
      if (typeof navResult === "string" && navResult !== "__timeout__") navError = navResult;
      if (navError) addLimitation("navigation failed: " + navError);

      if (page && typeof page.evaluate === "function") {
        try {
          const raw = await withTimeout(
            Promise.resolve(page.evaluate(MACRO_SAMPLER_READ, { key: samplerKey })),
            5000,
            "dom sampler read",
          );
          samplerRaw = raw;
        } catch (err) {
          markTruncated("dom sampler read failed: " + errorText(err));
        }
      }

      if (recorder) {
        try {
          const capture = await withTimeout(Promise.resolve(recorder.read()), 8000, "recorder read");
          if (isObject(capture)) runtime = capture as unknown as RawRuntimeCapture;
        } catch (err) {
          markTruncated("recorder read failed: " + errorText(err));
        }
        try {
          const events = recorder.cdp ? recorder.cdp.events : [];
          if (Array.isArray(events)) cdpEvents = events.map((event) => ({ ...event }));
        } catch {
          cdpEvents = [];
        }
      }
      if (!runtime) runtime = emptyRuntimeCapture();

      if (rawFrames.length > 0 && page && typeof page.evaluate === "function") {
        try {
          const decoded = await withTimeout(
            Promise.resolve(
              page.evaluate(MACRO_DECODE_SNIPPET, {
                frames: rawFrames.map((frame, index) => ({ index, data: frame.data })),
              }),
            ),
            9000,
            "frame decode",
          );
          decodeRaw = decoded;
        } catch (err) {
          markTruncated("frame decode failed: " + errorText(err));
        }
      }
    } finally {
      try {
        if (screencastStarted && cdp) await cdp.send("Page.stopScreencast");
      } catch {}
      try {
        if (cdp && typeof cdp.detach === "function") await cdp.detach();
      } catch {}
      try {
        if (recorder) await recorder.dispose();
      } catch {}
      try {
        if (page && typeof page.close === "function") await page.close();
      } catch {}
      try {
        if (browser && typeof browser.close === "function") await browser.close();
      } catch {}
    }

    // Decode results -> filmstrip frames.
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
    const sampler = sanitizeSamplerOutput(samplerRaw);
    macro.textSamples = sampler.textSamples;
    macro.svgSamples = sampler.svgSamples;
    if (sampler.truncated) markTruncated("dom sampler truncated");
    for (const item of sampler.limitations) addLimitation(item);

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
      };
      if (snap && snap.rects.length > 0) frame.rects = snap.rects;
      return frame;
    });
    frames.sort((a, b) => a.atMs - b.atMs);
    macro.frames = frames;
    macro.scenes = segmentScenes(frames, {
      windowMs: 200,
      settleDelta: 0.02,
      minSceneMs: MACRO_LIMITS.minSceneMs,
    });
    macro.textAnimations = inferTextAnimations(sampler.textSamples.map((row) => ({ ...row })));
    const renderers = runtime.renderers ?? [];
    macro.visualTracks = inferVisualTracks(frames, renderers);
    for (const track of macro.visualTracks) {
      if (track.renderer === "webgl") {
        addLimitation(
          `webgl renderer ${track.selector} is opaque; motion inferred from filmstrip only`,
        );
      }
    }
    if (runtime.truncated) {
      markTruncated("runtime recorder truncated");
    }
  } catch {
    // capture failures return partial evidence; never throw
  }

  let graph: MotionEvidenceGraph;
  try {
    const built = buildMotionEvidenceGraph({
      macro: {
        scenes: macro.scenes,
        textAnimations: macro.textAnimations,
        visualTracks: macro.visualTracks,
      },
      ...(runtime ? { runtime } : {}),
      cdp: cdpEvents,
    });
    graph = built.graph;
    if (Array.isArray(built.warnings)) {
      for (const warning of built.warnings.slice(0, 5)) addLimitation(warning);
    }
  } catch {
    markTruncated("motion evidence graph build failed; partial graph preserved");
    graph = emptyGraph();
  }

  // Bound the combined serialized payload.
  try {
    const limit = MOTION_EVIDENCE_LIMITS.maxPayloadChars;
    const size = (): number => {
      try {
        return JSON.stringify({ macro, graph }).length;
      } catch {
        return 0;
      }
    };
    let trimmed = false;
    let guard = 0;
    while (size() > limit && guard++ < 200) {
      let progress = false;
      for (const track of graph.visualTracks) {
        if (track.frames.length > 1) {
          track.frames = track.frames.slice(0, Math.max(1, Math.floor(track.frames.length / 2)));
          progress = true;
        }
      }
      if (!progress && macro.frames.length > 1) {
        macro.frames = macro.frames.slice(0, Math.max(1, Math.floor(macro.frames.length / 2)));
        progress = true;
      }
      if (!progress && macro.textSamples.length > 1) {
        macro.textSamples = macro.textSamples.slice(0, Math.max(1, Math.floor(macro.textSamples.length / 2)));
        progress = true;
      }
      if (!progress && macro.svgSamples.length > 1) {
        macro.svgSamples = macro.svgSamples.slice(0, Math.max(1, Math.floor(macro.svgSamples.length / 2)));
        progress = true;
      }
      if (!progress && graph.tracks.length > 1) {
        graph.tracks = graph.tracks.slice(0, Math.max(1, Math.floor(graph.tracks.length / 2)));
        progress = true;
      }
      if (!progress && graph.triggers.length > 1) {
        graph.triggers = graph.triggers.slice(0, Math.max(1, Math.floor(graph.triggers.length / 2)));
        progress = true;
      }
      if (!progress && graph.scenes.length > 1) {
        graph.scenes = graph.scenes.slice(0, Math.max(1, Math.floor(graph.scenes.length / 2)));
        progress = true;
      }
      if (!progress && graph.textAnimations.length > 1) {
        graph.textAnimations = graph.textAnimations.slice(0, Math.max(1, Math.floor(graph.textAnimations.length / 2)));
        progress = true;
      }
      if (!progress && graph.visualTracks.length > 1) {
        graph.visualTracks = graph.visualTracks.slice(0, Math.max(1, Math.floor(graph.visualTracks.length / 2)));
        progress = true;
      }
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
        if (size() <= limit) {
          trimmed = true;
          break;
        }
        break;
      }
      trimmed = true;
    }
    if (trimmed) {
      macro.truncated = true;
      graph.truncated = true;
      if (!graph.gaps.includes("budget-truncated")) graph.gaps.push("budget-truncated");
      addLimitation(`macro payload capped at ${limit} serialized chars`);
    }
  } catch {}

  return { macro, graph };
}
