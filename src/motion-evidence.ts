import { redactCssUrls, redactUrlsInText } from "./public-net.js";

export const MOTION_EVIDENCE_VERSION = 1 as const;
export const MOTION_EVIDENCE_LIMITS = {
  maxScenes: 40, maxTriggers: 120, maxTracks: 60, maxChannelsPerTrack: 16,
  maxKeyframesPerChannel: 24, maxInteractions: 60, maxTextAnimations: 40,
  maxVisualTracks: 20, maxTimelines: 40, maxVisualFrames: 24,
  maxPayloadChars: 2_000_000, maxSelectorChars: 200, maxValueChars: 160,
  maxLabelChars: 120, maxLimitations: 30, maxFreeTextChars: 300,
} as const;
export type MotionProvenance = "runtime-api" | "cdp" | "gsap-registry" | "observed-time-series" | "visual-inference";
export type MotionGapCode = "unmeasured-easing" | "unmeasured-duration" | "unmeasured-pin" | "unmeasured-text"
  | "opaque-renderer" | "cross-origin-frame" | "worker-canvas" | "budget-truncated" | "reduced-motion-absent"
  | "unsupported-css" | "interaction-unreachable" | "snapshot-dynamic" | "verification-partial";
export type MotionMechanism = "css-scroll-timeline" | "css-view-timeline" | "css-animation" | "css-transition"
  | "gsap-scrolltrigger" | "gsap-tween" | "waapi" | "js-raf" | "intersection-observer" | "view-transition" | "unknown";
export interface MotionCurveKeyframe { offset: number; value: string | number; easing?: string; }
export interface MotionPropertyChannel {
  property: string; keyframes: MotionCurveKeyframe[]; provenance: MotionProvenance; confidence: number; gaps: MotionGapCode[];
}
export interface MotionEasingEvidence {
  raw: string | null; normalized: string | null;
  source: "exact" | "fitted" | "default" | "none" | "unknown"; fitError: number | null;
}
export interface MotionTiming {
  durationMs: number | null; delayMs: number | null; staggerMs: number | null;
  iterations: number | null; direction: string | null; fill: string | null; easing: MotionEasingEvidence;
}
export type MotionSnap = { points: number[]; direction: string | null; delayMs: number | null };
export interface MotionScrollRange {
  startPx: number | null; endPx: number | null; scrollMode: "document" | "element"; scrollRoot?: string;
  pin: boolean; pinSpacingPx: number | null; scrub: boolean; snap: MotionSnap | null;
}
export interface MotionTimelineGroup { id: string; triggerIds: string[]; positionMs: number | null; staggerMs: number | null; labels?: string[]; }
export interface MotionScene {
  id: string; label: string; startPx: number | null; endPx: number | null; startMs?: number | null; endMs?: number | null;
  triggerIds: string[]; trackIds: string[]; routeTransition?: boolean;
}
export interface MotionTrackEvidence {
  id: string; selector: string; channels: MotionPropertyChannel[]; timing: MotionTiming;
  staggerGroup?: string; staggerIndex?: number; timelineId?: string; timelinePositionMs?: number | null;
  provenance: MotionProvenance; confidence: number; gaps: MotionGapCode[];
}
export interface MotionTriggerEvidence {
  id: string; sceneId: string; selector: string; trackIds: string[]; mechanism: MotionMechanism;
  kind: "scroll-scrub" | "scroll-enter" | "load" | "animation" | "transition" | "api";
  range: MotionScrollRange | null; timing: MotionTiming;
  staggerGroup?: string; timelineId?: string; timelinePositionMs?: number | null;
  provenance: MotionProvenance; confidence: number; gaps: MotionGapCode[];
}
export interface MotionInteractionState { name: string; styles: Record<string, string>; attrs: Record<string, string>; timestampMs: number; }
export interface MotionInteraction {
  id: string; triggerSelector: string;
  action: "hover" | "focus-visible" | "active" | "press" | "click" | "toggle" | "pointer-path";
  targetSelector: string; pseudo?: "::before" | "::after"; mechanism?: MotionMechanism;
  states: MotionInteractionState[]; channels: MotionPropertyChannel[]; timing: MotionTiming; reverse: boolean;
  synthesizedWith?: "css-transition" | "css-animation" | "waapi" | "gsap";
  provenance: MotionProvenance; confidence: number; gaps: MotionGapCode[];
}
export interface MotionTextAnimation {
  id: string; selector: string; kind: "counter" | "scramble" | "typewriter" | "substitution" | "fragmentation";
  samples: { offset: number; text: string }[]; finalText?: string;
  provenance: MotionProvenance; confidence: number; gaps: MotionGapCode[];
}
export interface MotionVisualTrack {
  id: string; selector: string; renderer: "canvas-2d" | "webgl" | "lottie" | "rive" | "video" | "unknown";
  opaque: true; roi: { x: number; y: number; width: number; height: number };
  frames: { atMs: number; shotHash: string; meanDelta: number }[];
  provenance: "visual-inference"; confidence: number; gaps: MotionGapCode[];
}
export interface MotionVariant {
  kind: "viewport" | "reducedMotion"; value: string; motion: "same" | "reduced" | "none" | "unknown";
  trackCount: number; triggerCount: number; interactionCount: number; gaps: MotionGapCode[];
}
export interface MotionEvidenceGraph {
  version: typeof MOTION_EVIDENCE_VERSION; scenes: MotionScene[]; triggers: MotionTriggerEvidence[]; tracks: MotionTrackEvidence[];
  timelines: MotionTimelineGroup[]; interactions: MotionInteraction[]; textAnimations: MotionTextAnimation[];
  visualTracks: MotionVisualTrack[]; variants: MotionVariant[]; truncated: boolean; gaps: MotionGapCode[]; limitations: string[];
}

const SAFE_CSS_KEY_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const SAFE_CHANNEL_PROPERTY_RE =
  /^(?:--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*|transform\.[A-Za-z][A-Za-z0-9]*)$/;
const SAFE_ATTR_KEY_RE = /^[A-Za-z][A-Za-z0-9_.:-]*$/;

const PROVENANCE_SET = new Set<MotionProvenance>([
  "runtime-api",
  "cdp",
  "gsap-registry",
  "observed-time-series",
  "visual-inference",
]);
const MECHANISM_SET = new Set<MotionMechanism>([
  "css-scroll-timeline",
  "css-view-timeline",
  "css-animation",
  "css-transition",
  "gsap-scrolltrigger",
  "gsap-tween",
  "waapi",
  "js-raf",
  "intersection-observer",
  "view-transition",
  "unknown",
]);
const GAP_SET = new Set<MotionGapCode>([
  "unmeasured-easing",
  "unmeasured-duration",
  "unmeasured-pin",
  "unmeasured-text",
  "opaque-renderer",
  "cross-origin-frame",
  "worker-canvas",
  "budget-truncated",
  "reduced-motion-absent",
  "unsupported-css",
  "interaction-unreachable",
  "snapshot-dynamic",
  "verification-partial",
]);
const EASING_SOURCE_SET = new Set<MotionEasingEvidence["source"]>([
  "exact",
  "fitted",
  "default",
  "none",
  "unknown",
]);
const TRIGGER_KIND_SET = new Set<MotionTriggerEvidence["kind"]>([
  "scroll-scrub",
  "scroll-enter",
  "load",
  "animation",
  "transition",
  "api",
]);
const INTERACTION_ACTION_SET = new Set<MotionInteraction["action"]>([
  "hover",
  "focus-visible",
  "active",
  "press",
  "click",
  "toggle",
  "pointer-path",
]);
const SYNTHESIZED_WITH_SET = new Set<NonNullable<MotionInteraction["synthesizedWith"]>>([
  "css-transition",
  "css-animation",
  "waapi",
  "gsap",
]);
const TEXT_KIND_SET = new Set<MotionTextAnimation["kind"]>([
  "counter",
  "scramble",
  "typewriter",
  "substitution",
  "fragmentation",
]);
const RENDERER_SET = new Set<MotionVisualTrack["renderer"]>([
  "canvas-2d",
  "webgl",
  "lottie",
  "rive",
  "video",
  "unknown",
]);
const VARIANT_MOTION_SET = new Set<MotionVariant["motion"]>(["same", "reduced", "none", "unknown"]);

function safeLimit(max: number | undefined, fallback: number): number {
  if (typeof max !== "number" || !Number.isFinite(max)) return fallback;
  return Math.max(0, Math.floor(max));
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}

function scrubMotionToken(token: string): string {
  let out = token;
  const query = out.indexOf("?");
  if (query !== -1) out = out.slice(0, query);
  let hashAt = out.indexOf("#");
  while (hashAt !== -1) {
    const prefix = out.slice(0, hashAt);
    if (prefix.includes("/") || out.startsWith("./") || out.startsWith("../")) {
      out = prefix;
      break;
    }
    hashAt = out.indexOf("#", hashAt + 1);
  }
  return out;
}

export function redactMotionText(value: unknown, max?: number): string {
  const text = redactUrlsInText(toText(value)).replace(/\S+/g, scrubMotionToken);
  return text.trim().slice(0, safeLimit(max, MOTION_EVIDENCE_LIMITS.maxFreeTextChars));
}

export function redactMotionLabel(value: unknown, max?: number): string {
  if (typeof value !== "string") return "";
  let cleaned = redactUrlsInText(value).trim().replace(/\?[\s\S]*$/, "");
  let hashAt = cleaned.indexOf("#");
  while (hashAt !== -1) {
    const prefix = cleaned.slice(0, hashAt);
    if (
      hashAt > 0 &&
      (prefix.includes("/") || cleaned.startsWith("./") || cleaned.startsWith("../"))
    ) {
      cleaned = prefix;
      break;
    }
    hashAt = cleaned.indexOf("#", hashAt + 1);
  }
  const limit = safeLimit(max, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (cleaned.length <= limit) return cleaned;
  return cleaned.includes(">") ? "" : cleaned.slice(0, limit);
}

export function redactMotionStyle(value: unknown, max?: number): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
  else return "";
  let out = redactCssUrls(text);
  if (
    /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(out)
  ) {
    out = out
      .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
      .replace(/[?#][\s\S]*$/, "");
  }
  return out.slice(0, safeLimit(max, MOTION_EVIDENCE_LIMITS.maxValueChars));
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const nonNegNumber = (value: unknown): number | null => {
  const n = finiteNumber(value);
  return n === null ? null : Math.max(0, n);
};

const nonNegativeCount = (value: unknown): number => {
  const n = finiteNumber(value);
  return n === null ? 0 : Math.max(0, Math.floor(n));
};

const clamp01 = (value: unknown, fallback = 0): number => {
  const n = finiteNumber(value);
  if (n === null) return fallback;
  return Math.min(1, Math.max(0, n));
};

const shortLabel = (value: unknown, max = MOTION_EVIDENCE_LIMITS.maxLabelChars): string =>
  typeof value === "string" ? redactMotionLabel(value, max) : "";

function structuralLabelDropped(value: unknown, max: number): boolean {
  return (
    typeof value === "string" &&
    value.length > max &&
    value.includes(">") &&
    redactMotionLabel(value, max) === ""
  );
}

interface NormCtx {
  warnings: string[];
  markTruncated(message: string): void;
}

function normalizeGaps(raw: unknown, ctxLabel: string, warnings: string[]): MotionGapCode[] {
  if (!Array.isArray(raw)) return [];
  const out: MotionGapCode[] = [];
  const seen = new Set<MotionGapCode>();
  let warned = false;
  for (const item of raw) {
    if (typeof item !== "string" || !GAP_SET.has(item as MotionGapCode)) {
      if (!warned) {
        warnings.push(`${ctxLabel}: ignored invalid gap code`);
        warned = true;
      }
      continue;
    }
    const code = item as MotionGapCode;
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

function normalizeProvenance(
  raw: unknown,
  ctxLabel: string,
  warnings: string[],
  fallback: MotionProvenance = "observed-time-series",
): MotionProvenance {
  if (typeof raw === "string" && PROVENANCE_SET.has(raw as MotionProvenance)) {
    return raw as MotionProvenance;
  }
  warnings.push(`${ctxLabel}: invalid provenance; using ${fallback}`);
  return fallback;
}

function normalizeMechanism(raw: unknown, ctxLabel: string, warnings: string[]): MotionMechanism {
  if (typeof raw === "string" && MECHANISM_SET.has(raw as MotionMechanism)) {
    return raw as MotionMechanism;
  }
  warnings.push(`${ctxLabel}: invalid mechanism; using unknown`);
  return "unknown";
}

function emptyEasing(): MotionEasingEvidence {
  return { raw: null, normalized: null, source: "unknown", fitError: null };
}

function normalizeEasing(raw: unknown, ctxLabel: string, warnings: string[]): MotionEasingEvidence {
  if (!isObject(raw)) return emptyEasing();
  const sourceRaw = raw.source;
  let source: MotionEasingEvidence["source"] = "unknown";
  if (typeof sourceRaw === "string" && EASING_SOURCE_SET.has(sourceRaw as MotionEasingEvidence["source"])) {
    source = sourceRaw as MotionEasingEvidence["source"];
  } else if (sourceRaw !== undefined && sourceRaw !== null && sourceRaw !== "") {
    warnings.push(`${ctxLabel}: invalid easing source; using unknown`);
  }
  const rawText =
    typeof raw.raw === "string"
      ? redactMotionStyle(raw.raw, MOTION_EVIDENCE_LIMITS.maxValueChars)
      : null;
  const normalizedText =
    typeof raw.normalized === "string"
      ? redactMotionStyle(raw.normalized, MOTION_EVIDENCE_LIMITS.maxValueChars)
      : null;
  const fitError = finiteNumber(raw.fitError);
  return {
    raw: rawText && rawText.trim() ? rawText : null,
    normalized: normalizedText && normalizedText.trim() ? normalizedText : null,
    source,
    fitError: fitError === null ? null : Math.max(0, fitError),
  };
}

function emptyTiming(): MotionTiming {
  return {
    durationMs: null,
    delayMs: null,
    staggerMs: null,
    iterations: null,
    direction: null,
    fill: null,
    easing: emptyEasing(),
  };
}

function normalizeTiming(raw: unknown, ctxLabel: string, warnings: string[]): MotionTiming {
  if (!isObject(raw)) return emptyTiming();
  const iterations = finiteNumber(raw.iterations);
  const direction = shortLabel(raw.direction);
  const fill = shortLabel(raw.fill);
  return {
    durationMs: nonNegNumber(raw.durationMs),
    delayMs: nonNegNumber(raw.delayMs),
    staggerMs: nonNegNumber(raw.staggerMs),
    iterations: iterations === null ? null : Math.max(0, iterations),
    direction: direction || null,
    fill: fill || null,
    easing: normalizeEasing(raw.easing, `${ctxLabel}.easing`, warnings),
  };
}

function normalizeSnap(raw: unknown): MotionSnap | null {
  if (!isObject(raw)) return null;
  const points: number[] = [];
  if (Array.isArray(raw.points)) {
    for (const point of raw.points) {
      const n = finiteNumber(point);
      if (n !== null) points.push(n);
    }
  }
  const direction = shortLabel(raw.direction);
  return { points, direction: direction || null, delayMs: nonNegNumber(raw.delayMs) };
}

function normalizeRange(raw: unknown): MotionScrollRange | null {
  if (!isObject(raw)) return null;
  const scrollMode: MotionScrollRange["scrollMode"] = raw.scrollMode === "element" ? "element" : "document";
  const scrollRoot =
    scrollMode === "element" && typeof raw.scrollRoot === "string"
      ? redactMotionLabel(raw.scrollRoot, MOTION_EVIDENCE_LIMITS.maxSelectorChars)
      : "";
  return {
    startPx: nonNegNumber(raw.startPx),
    endPx: nonNegNumber(raw.endPx),
    scrollMode,
    ...(scrollRoot ? { scrollRoot } : {}),
    pin: raw.pin === true,
    pinSpacingPx: nonNegNumber(raw.pinSpacingPx),
    scrub: raw.scrub === true,
    snap: normalizeSnap(raw.snap),
  };
}

function normalizeKeyframes(
  raw: unknown,
  ctx: NormCtx,
  ctxLabel: string,
): { keyframes: MotionCurveKeyframe[]; truncated: boolean } {
  if (!Array.isArray(raw)) return { keyframes: [], truncated: false };
  const list: MotionCurveKeyframe[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const offset = finiteNumber(item.offset);
    if (offset === null) continue;
    let value: string | number;
    if (typeof item.value === "number") {
      if (!Number.isFinite(item.value)) continue;
      value = item.value;
    } else if (typeof item.value === "string") {
      value = redactMotionStyle(item.value, MOTION_EVIDENCE_LIMITS.maxValueChars);
    } else {
      continue;
    }
    const keyframe: MotionCurveKeyframe = {
      offset: Math.min(1, Math.max(0, offset)),
      value,
    };
    if (typeof item.easing === "string") {
      const easing = redactMotionStyle(item.easing, MOTION_EVIDENCE_LIMITS.maxValueChars);
      if (easing) keyframe.easing = easing;
    }
    list.push(keyframe);
  }
  list.sort((a, b) => a.offset - b.offset);
  const deduped: MotionCurveKeyframe[] = [];
  for (const keyframe of list) {
    if (deduped.length > 0 && deduped[deduped.length - 1]!.offset === keyframe.offset) {
      deduped[deduped.length - 1] = keyframe;
    } else {
      deduped.push(keyframe);
    }
  }
  const limit = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
  if (deduped.length > limit) {
    ctx.markTruncated(`${ctxLabel}: keyframes capped at ${limit}`);
    return { keyframes: deduped.slice(0, limit), truncated: true };
  }
  return { keyframes: deduped, truncated: false };
}

function normalizeChannel(
  raw: Record<string, unknown>,
  ctx: NormCtx,
  ctxLabel: string,
): MotionPropertyChannel | null {
  if (typeof raw.property !== "string") return null;
  const property = raw.property.trim();
  if (!property || !SAFE_CHANNEL_PROPERTY_RE.test(property)) return null;
  const keyframes = normalizeKeyframes(raw.keyframes, ctx, ctxLabel);
  const gaps = normalizeGaps(raw.gaps, `${ctxLabel}.gaps`, ctx.warnings);
  if (keyframes.truncated && !gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  return {
    property,
    keyframes: keyframes.keyframes,
    provenance: normalizeProvenance(raw.provenance, `${ctxLabel}.provenance`, ctx.warnings),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeChannels(
  raw: unknown,
  ctx: NormCtx,
  ctxLabel: string,
  rowGaps: MotionGapCode[],
): MotionPropertyChannel[] {
  if (!Array.isArray(raw)) return [];
  const limit = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
  const out: MotionPropertyChannel[] = [];
  let capped = false;
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= limit) {
      capped = true;
      break;
    }
    const item = raw[i];
    if (!isObject(item)) continue;
    const channel = normalizeChannel(item, ctx, `${ctxLabel}.channels[${out.length}]`);
    if (channel) out.push(channel);
  }
  if (capped) {
    ctx.markTruncated(`${ctxLabel}: channels capped at ${limit}`);
    if (!rowGaps.includes("budget-truncated")) rowGaps.push("budget-truncated");
  }
  return out;
}

function normalizeStringList(
  raw: unknown,
  maxItems: number,
  ctxLabel: string,
  ctx: NormCtx,
): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  let capped = false;
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= maxItems) {
      capped = true;
      break;
    }
    const item = raw[i];
    if (typeof item !== "string") continue;
    const redacted = redactMotionLabel(item, MOTION_EVIDENCE_LIMITS.maxLabelChars);
    if (redacted) out.push(redacted);
  }
  if (capped) ctx.markTruncated(`${ctxLabel} capped at ${maxItems}`);
  return out;
}

function normalizeCollection<T>(
  raw: unknown,
  limit: number,
  name: string,
  ctx: NormCtx,
  normalizeRow: (row: Record<string, unknown>, index: number) => T | null,
): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  let capped = false;
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= limit) {
      capped = true;
      break;
    }
    const row = raw[i];
    if (!isObject(row)) continue;
    const item = normalizeRow(row, out.length);
    if (item !== null) out.push(item);
  }
  if (capped) ctx.markTruncated(`${name} capped at ${limit}`);
  return out;
}

function normalizeScene(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionScene | null {
  const label = `scenes[${index}]`;
  const id = redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars);
  const sceneLabel = redactMotionLabel(raw.label, MOTION_EVIDENCE_LIMITS.maxLabelChars);
  const hasSceneData =
    Boolean(id) ||
    Boolean(sceneLabel) ||
    finiteNumber(raw.startPx) !== null ||
    finiteNumber(raw.endPx) !== null ||
    finiteNumber(raw.startMs) !== null ||
    finiteNumber(raw.endMs) !== null ||
    (Array.isArray(raw.triggerIds) && raw.triggerIds.length > 0) ||
    (Array.isArray(raw.trackIds) && raw.trackIds.length > 0);
  if (!hasSceneData) return null;
  return {
    id,
    label: sceneLabel,
    startPx: nonNegNumber(raw.startPx),
    endPx: nonNegNumber(raw.endPx),
    startMs: nonNegNumber(raw.startMs),
    endMs: nonNegNumber(raw.endMs),
    triggerIds: normalizeStringList(
      raw.triggerIds,
      MOTION_EVIDENCE_LIMITS.maxTriggers,
      `${label}.triggerIds`,
      ctx,
    ),
    trackIds: normalizeStringList(
      raw.trackIds,
      MOTION_EVIDENCE_LIMITS.maxTracks,
      `${label}.trackIds`,
      ctx,
    ),
    routeTransition: raw.routeTransition === true,
  };
}

function normalizeTimeline(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionTimelineGroup | null {
  const label = `timelines[${index}]`;
  const id = redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars);
  const hasTimelineData =
    Boolean(id) ||
    "triggerIds" in raw ||
    "positionMs" in raw ||
    "staggerMs" in raw ||
    "labels" in raw;
  if (!hasTimelineData) return null;
  if (!id && structuralLabelDropped(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars)) {
    ctx.markTruncated(`${label}: id exceeded length limit and was dropped`);
  }
  let labels: string[] | undefined;
  if (Array.isArray(raw.labels)) {
    const out: string[] = [];
    for (const item of raw.labels) {
      if (typeof item !== "string") continue;
      const cleaned = redactMotionLabel(item, MOTION_EVIDENCE_LIMITS.maxLabelChars);
      if (cleaned) out.push(cleaned);
    }
    if (out.length > 0) labels = out;
  }
  return {
    id,
    triggerIds: normalizeStringList(
      raw.triggerIds,
      MOTION_EVIDENCE_LIMITS.maxTriggers,
      `${label}.triggerIds`,
      ctx,
    ),
    positionMs: nonNegNumber(raw.positionMs),
    staggerMs: nonNegNumber(raw.staggerMs),
    ...(labels ? { labels } : {}),
  };
}

function normalizeTrack(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionTrackEvidence | null {
  const label = `tracks[${index}]`;
  const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (!selector) {
    if (structuralLabelDropped(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)) {
      ctx.markTruncated(`${label}: selector exceeded length limit and was dropped`);
    }
    return null;
  }
  const gaps = normalizeGaps(raw.gaps, `${label}.gaps`, ctx.warnings);
  const channels = normalizeChannels(raw.channels, ctx, label, gaps);
  const staggerGroup = shortLabel(raw.staggerGroup);
  const timelineId = shortLabel(raw.timelineId);
  const staggerIndex = finiteNumber(raw.staggerIndex);
  return {
    id: redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    selector,
    channels,
    timing: normalizeTiming(raw.timing, `${label}.timing`, ctx.warnings),
    ...(staggerGroup ? { staggerGroup } : {}),
    ...(staggerIndex !== null ? { staggerIndex } : {}),
    ...(timelineId ? { timelineId } : {}),
    timelinePositionMs: nonNegNumber(raw.timelinePositionMs),
    provenance: normalizeProvenance(raw.provenance, `${label}.provenance`, ctx.warnings),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeTrigger(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionTriggerEvidence | null {
  const label = `triggers[${index}]`;
  const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (!selector) {
    if (structuralLabelDropped(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)) {
      ctx.markTruncated(`${label}: selector exceeded length limit and was dropped`);
    }
    return null;
  }
  const gaps = normalizeGaps(raw.gaps, `${label}.gaps`, ctx.warnings);
  const kindRaw = raw.kind;
  let kind: MotionTriggerEvidence["kind"] = "animation";
  if (typeof kindRaw === "string" && TRIGGER_KIND_SET.has(kindRaw as MotionTriggerEvidence["kind"])) {
    kind = kindRaw as MotionTriggerEvidence["kind"];
  } else {
    ctx.warnings.push(`${label}: invalid trigger kind; using animation`);
  }
  const staggerGroup = shortLabel(raw.staggerGroup);
  const timelineId = shortLabel(raw.timelineId);
  return {
    id: redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    sceneId: redactMotionLabel(raw.sceneId, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    selector,
    trackIds: normalizeStringList(
      raw.trackIds,
      MOTION_EVIDENCE_LIMITS.maxTracks,
      `${label}.trackIds`,
      ctx,
    ),
    mechanism: normalizeMechanism(raw.mechanism, `${label}.mechanism`, ctx.warnings),
    kind,
    range: normalizeRange(raw.range),
    timing: normalizeTiming(raw.timing, `${label}.timing`, ctx.warnings),
    ...(staggerGroup ? { staggerGroup } : {}),
    ...(timelineId ? { timelineId } : {}),
    timelinePositionMs: nonNegNumber(raw.timelinePositionMs),
    provenance: normalizeProvenance(raw.provenance, `${label}.provenance`, ctx.warnings),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeStyleRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(raw)) return out;
  for (const key of Object.keys(raw)) {
    if (!SAFE_CSS_KEY_RE.test(key)) continue;
    const value = raw[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    out[key] = redactMotionStyle(value, MOTION_EVIDENCE_LIMITS.maxValueChars);
  }
  return out;
}

function normalizeAttrRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(raw)) return out;
  for (const key of Object.keys(raw)) {
    if (!SAFE_ATTR_KEY_RE.test(key)) continue;
    const value = raw[key];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      continue;
    }
    out[key] = redactMotionText(value, MOTION_EVIDENCE_LIMITS.maxValueChars);
  }
  return out;
}

function normalizeInteractionState(raw: Record<string, unknown>): MotionInteractionState | null {
  const name = redactMotionLabel(raw.name, MOTION_EVIDENCE_LIMITS.maxLabelChars);
  if (!name) return null;
  return {
    name,
    styles: normalizeStyleRecord(raw.styles),
    attrs: normalizeAttrRecord(raw.attrs),
    timestampMs: nonNegNumber(raw.timestampMs) ?? 0,
  };
}

function normalizeInteraction(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionInteraction | null {
  const label = `interactions[${index}]`;
  const triggerSelector = redactMotionLabel(raw.triggerSelector, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (!triggerSelector) {
    if (structuralLabelDropped(raw.triggerSelector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)) {
      ctx.markTruncated(`${label}: triggerSelector exceeded length limit and was dropped`);
    }
    return null;
  }
  const targetSelector = redactMotionLabel(raw.targetSelector, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (!targetSelector && structuralLabelDropped(raw.targetSelector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)) {
    ctx.markTruncated(`${label}: targetSelector exceeded length limit and was dropped`);
  }
  const actionRaw = raw.action;
  let action: MotionInteraction["action"] = "hover";
  if (typeof actionRaw === "string" && INTERACTION_ACTION_SET.has(actionRaw as MotionInteraction["action"])) {
    action = actionRaw as MotionInteraction["action"];
  } else {
    ctx.warnings.push(`${label}: invalid action; using hover`);
  }
  const pseudo =
    raw.pseudo === "::before" || raw.pseudo === "::after" ? (raw.pseudo as "::before" | "::after") : undefined;
  let mechanism: MotionMechanism | undefined;
  if (raw.mechanism !== undefined && raw.mechanism !== null && raw.mechanism !== "") {
    mechanism = normalizeMechanism(raw.mechanism, `${label}.mechanism`, ctx.warnings);
  }
  let synthesizedWith: MotionInteraction["synthesizedWith"];
  if (
    typeof raw.synthesizedWith === "string" &&
    SYNTHESIZED_WITH_SET.has(raw.synthesizedWith as NonNullable<MotionInteraction["synthesizedWith"]>)
  ) {
    synthesizedWith = raw.synthesizedWith as NonNullable<MotionInteraction["synthesizedWith"]>;
  } else if (
    raw.synthesizedWith !== undefined &&
    raw.synthesizedWith !== null &&
    raw.synthesizedWith !== ""
  ) {
    ctx.warnings.push(`${label}: ignored invalid synthesizedWith`);
  }
  const gaps = normalizeGaps(raw.gaps, `${label}.gaps`, ctx.warnings);
  const channels = normalizeChannels(raw.channels, ctx, label, gaps);
  const states: MotionInteractionState[] = [];
  if (Array.isArray(raw.states)) {
    for (const item of raw.states) {
      if (!isObject(item)) continue;
      const state = normalizeInteractionState(item);
      if (state) states.push(state);
    }
  }
  return {
    id: redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    triggerSelector,
    action,
    targetSelector,
    ...(pseudo ? { pseudo } : {}),
    ...(mechanism ? { mechanism } : {}),
    states,
    channels,
    timing: normalizeTiming(raw.timing, `${label}.timing`, ctx.warnings),
    reverse: raw.reverse === true,
    ...(synthesizedWith ? { synthesizedWith } : {}),
    provenance: normalizeProvenance(raw.provenance, `${label}.provenance`, ctx.warnings),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeTextAnimation(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionTextAnimation | null {
  const label = `textAnimations[${index}]`;
  const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (!selector) {
    if (structuralLabelDropped(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)) {
      ctx.markTruncated(`${label}: selector exceeded length limit and was dropped`);
    }
    return null;
  }
  const kindRaw = raw.kind;
  let kind: MotionTextAnimation["kind"] = "substitution";
  if (typeof kindRaw === "string" && TEXT_KIND_SET.has(kindRaw as MotionTextAnimation["kind"])) {
    kind = kindRaw as MotionTextAnimation["kind"];
  } else {
    ctx.warnings.push(`${label}: invalid text animation kind; using substitution`);
  }
  const gaps = normalizeGaps(raw.gaps, `${label}.gaps`, ctx.warnings);
  const samples: { offset: number; text: string }[] = [];
  const maxSamples = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
  let capped = false;
  if (Array.isArray(raw.samples)) {
    for (const item of raw.samples) {
      if (samples.length >= maxSamples) {
        capped = true;
        break;
      }
      if (!isObject(item)) continue;
      const offset = finiteNumber(item.offset);
      if (offset === null) continue;
      if (typeof item.text !== "string") continue;
      samples.push({
        offset: Math.min(1, Math.max(0, offset)),
        text: redactMotionText(item.text, MOTION_EVIDENCE_LIMITS.maxLabelChars),
      });
    }
  }
  if (capped) {
    ctx.markTruncated(`${label}: samples capped at ${maxSamples}`);
    if (!gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  }
  const finalText =
    typeof raw.finalText === "string"
      ? redactMotionText(raw.finalText, MOTION_EVIDENCE_LIMITS.maxLabelChars)
      : undefined;
  return {
    id: redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    selector,
    kind,
    samples,
    ...(finalText !== undefined ? { finalText } : {}),
    provenance: normalizeProvenance(raw.provenance, `${label}.provenance`, ctx.warnings),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeVisualTrack(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionVisualTrack | null {
  const label = `visualTracks[${index}]`;
  const selector = redactMotionLabel(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars);
  if (!selector) {
    if (structuralLabelDropped(raw.selector, MOTION_EVIDENCE_LIMITS.maxSelectorChars)) {
      ctx.markTruncated(`${label}: selector exceeded length limit and was dropped`);
    }
    return null;
  }
  const rendererRaw = raw.renderer;
  let renderer: MotionVisualTrack["renderer"] = "unknown";
  if (typeof rendererRaw === "string" && RENDERER_SET.has(rendererRaw as MotionVisualTrack["renderer"])) {
    renderer = rendererRaw as MotionVisualTrack["renderer"];
  } else {
    ctx.warnings.push(`${label}: invalid renderer; using unknown`);
  }
  if (raw.provenance !== "visual-inference") {
    ctx.warnings.push(`${label}: invalid provenance; using visual-inference`);
  }
  const gaps = normalizeGaps(raw.gaps, `${label}.gaps`, ctx.warnings);
  const roiRaw = isObject(raw.roi) ? raw.roi : {};
  const roi = {
    x: finiteNumber(roiRaw.x) ?? 0,
    y: finiteNumber(roiRaw.y) ?? 0,
    width: Math.max(0, finiteNumber(roiRaw.width) ?? 0),
    height: Math.max(0, finiteNumber(roiRaw.height) ?? 0),
  };
  const frames: { atMs: number; shotHash: string; meanDelta: number }[] = [];
  const maxFrames = MOTION_EVIDENCE_LIMITS.maxVisualFrames;
  let capped = false;
  if (Array.isArray(raw.frames)) {
    for (const item of raw.frames) {
      if (frames.length >= maxFrames) {
        capped = true;
        break;
      }
      if (!isObject(item)) continue;
      const atMs = nonNegNumber(item.atMs);
      if (atMs === null) continue;
      const shotHash =
        typeof item.shotHash === "string"
          ? redactMotionLabel(item.shotHash, MOTION_EVIDENCE_LIMITS.maxValueChars)
          : "";
      const meanDeltaRaw = finiteNumber(item.meanDelta);
      const meanDelta = meanDeltaRaw === null ? 0 : Math.max(0, meanDeltaRaw);
      frames.push({ atMs, shotHash, meanDelta });
    }
  }
  if (capped) {
    ctx.markTruncated(`${label}: frames capped at ${maxFrames}`);
    if (!gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  }
  return {
    id: redactMotionLabel(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    selector,
    renderer,
    opaque: true,
    roi,
    frames,
    provenance: "visual-inference",
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeVariant(
  raw: Record<string, unknown>,
  index: number,
  ctx: NormCtx,
): MotionVariant | null {
  const label = `variants[${index}]`;
  const kind =
    raw.kind === "viewport" || raw.kind === "reducedMotion" ? raw.kind : null;
  if (!kind) {
    ctx.warnings.push(`${label}: invalid variant kind; dropped`);
    return null;
  }
  const motionRaw = raw.motion;
  let motion: MotionVariant["motion"] = "unknown";
  if (typeof motionRaw === "string" && VARIANT_MOTION_SET.has(motionRaw as MotionVariant["motion"])) {
    motion = motionRaw as MotionVariant["motion"];
  } else {
    ctx.warnings.push(`${label}: invalid motion; using unknown`);
  }
  return {
    kind,
    value: redactMotionLabel(raw.value, MOTION_EVIDENCE_LIMITS.maxLabelChars),
    motion,
    trackCount: nonNegativeCount(raw.trackCount),
    triggerCount: nonNegativeCount(raw.triggerCount),
    interactionCount: nonNegativeCount(raw.interactionCount),
    gaps: normalizeGaps(raw.gaps, `${label}.gaps`, ctx.warnings),
  };
}

function serializedLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function trimGraphPayload(graph: MotionEvidenceGraph, maxPayload: number): void {
  const over = (): boolean => serializedLength(graph) > maxPayload;
  if (!over()) return;

  const channels: MotionPropertyChannel[] = [];
  let keyframeCap = 0;
  for (const track of graph.tracks) {
    for (const channel of track.channels) {
      channels.push(channel);
      keyframeCap = Math.max(keyframeCap, channel.keyframes.length);
    }
  }
  for (const interaction of graph.interactions) {
    for (const channel of interaction.channels) {
      channels.push(channel);
      keyframeCap = Math.max(keyframeCap, channel.keyframes.length);
    }
  }
  while (keyframeCap > 0 && over()) {
    keyframeCap--;
    for (const channel of channels) {
      if (channel.keyframes.length > keyframeCap) {
        channel.keyframes = channel.keyframes.slice(0, keyframeCap);
      }
    }
  }

  let channelCap = 0;
  for (const track of graph.tracks) channelCap = Math.max(channelCap, track.channels.length);
  for (const interaction of graph.interactions) {
    channelCap = Math.max(channelCap, interaction.channels.length);
  }
  while (channelCap > 0 && over()) {
    channelCap--;
    for (const track of graph.tracks) {
      if (track.channels.length > channelCap) track.channels = track.channels.slice(0, channelCap);
    }
    for (const interaction of graph.interactions) {
      if (interaction.channels.length > channelCap) {
        interaction.channels = interaction.channels.slice(0, channelCap);
      }
    }
  }

  let frameCap = 0;
  for (const visualTrack of graph.visualTracks) {
    frameCap = Math.max(frameCap, visualTrack.frames.length);
  }
  while (frameCap > 0 && over()) {
    frameCap--;
    for (const visualTrack of graph.visualTracks) {
      if (visualTrack.frames.length > frameCap) {
        visualTrack.frames = visualTrack.frames.slice(0, frameCap);
      }
    }
  }

  let sampleCap = 0;
  for (const textAnimation of graph.textAnimations) {
    sampleCap = Math.max(sampleCap, textAnimation.samples.length);
  }
  while (sampleCap > 0 && over()) {
    sampleCap--;
    for (const textAnimation of graph.textAnimations) {
      if (textAnimation.samples.length > sampleCap) {
        textAnimation.samples = textAnimation.samples.slice(0, sampleCap);
      }
    }
  }

  let stateCap = 0;
  for (const interaction of graph.interactions) {
    stateCap = Math.max(stateCap, interaction.states.length);
  }
  while (stateCap > 0 && over()) {
    stateCap--;
    for (const interaction of graph.interactions) {
      if (interaction.states.length > stateCap) {
        interaction.states = interaction.states.slice(0, stateCap);
      }
    }
  }

  const snaps: MotionSnap[] = [];
  let snapCap = 0;
  for (const trigger of graph.triggers) {
    if (trigger.range?.snap) {
      snaps.push(trigger.range.snap);
      snapCap = Math.max(snapCap, trigger.range.snap.points.length);
    }
  }
  while (snapCap > 0 && over()) {
    snapCap = Math.floor(snapCap / 2);
    for (const snap of snaps) {
      if (snap.points.length > snapCap) snap.points = snap.points.slice(0, snapCap);
    }
  }

  const records: Record<string, string>[] = [];
  let keyCap = 0;
  for (const interaction of graph.interactions) {
    for (const state of interaction.states) {
      records.push(state.styles, state.attrs);
      keyCap = Math.max(keyCap, Object.keys(state.styles).length, Object.keys(state.attrs).length);
    }
  }
  while (keyCap > 0 && over()) {
    keyCap = Math.floor(keyCap / 2);
    for (const record of records) {
      const keys = Object.keys(record);
      if (keys.length > keyCap) {
        for (const key of keys.slice(keyCap)) delete record[key];
      }
    }
  }

  const collections: unknown[][] = [
    graph.variants,
    graph.visualTracks,
    graph.textAnimations,
    graph.interactions,
    graph.timelines,
    graph.tracks,
    graph.triggers,
    graph.scenes,
  ];
  while (over()) {
    let dropped = false;
    for (const collection of collections) {
      if (collection.length > 0) {
        collection.pop();
        dropped = true;
        break;
      }
    }
    if (!dropped) break;
  }
}

export function normalizeMotionEvidence(raw: unknown): { graph: MotionEvidenceGraph; warnings: string[] } {
  try {
    return normalizeMotionEvidenceInner(raw);
  } catch {
    const message = "motion evidence normalization failed; using empty graph";
    return {
      graph: {
        version: MOTION_EVIDENCE_VERSION,
        scenes: [],
        triggers: [],
        tracks: [],
        timelines: [],
        interactions: [],
        textAnimations: [],
        visualTracks: [],
        variants: [],
        truncated: true,
        gaps: ["budget-truncated"],
        limitations: [message],
      },
      warnings: [message],
    };
  }
}

function normalizeMotionEvidenceInner(raw: unknown): { graph: MotionEvidenceGraph; warnings: string[] } {
  const warnings: string[] = [];
  const source: Record<string, unknown> = isObject(raw) ? raw : {};

  const gaps: MotionGapCode[] = [];
  const gapSet = new Set<MotionGapCode>();
  const addGap = (code: MotionGapCode): void => {
    if (!gapSet.has(code)) {
      gapSet.add(code);
      gaps.push(code);
    }
  };
  const limitations: string[] = [];
  let truncated = false;
  const addLimitation = (message: string): void => {
    const clean = redactMotionText(message, MOTION_EVIDENCE_LIMITS.maxFreeTextChars);
    if (clean && !limitations.includes(clean)) limitations.push(clean);
  };
  const markTruncated = (message: string): void => {
    truncated = true;
    addGap("budget-truncated");
    const clean = redactMotionText(message, MOTION_EVIDENCE_LIMITS.maxFreeTextChars);
    if (clean && !limitations.includes(clean)) limitations.push(clean);
    if (clean) warnings.push(clean);
  };
  const ctx: NormCtx = { warnings, markTruncated };

  if (!isObject(raw)) {
    warnings.push("motion evidence input is not an object; using empty graph");
  } else if (source.version !== MOTION_EVIDENCE_VERSION) {
    const versionText = redactMotionLabel(source.version, 20) || "unknown";
    warnings.push(
      `motion evidence version ${versionText} is unsupported; using version ${MOTION_EVIDENCE_VERSION}`,
    );
  }

  for (const code of normalizeGaps(source.gaps, "graph.gaps", warnings)) addGap(code);

  const maxLimitations = MOTION_EVIDENCE_LIMITS.maxLimitations;
  const rawLimitations = Array.isArray(source.limitations) ? source.limitations : [];
  for (let i = 0; i < rawLimitations.length && i < maxLimitations; i++) {
    const item = rawLimitations[i];
    if (typeof item === "string") addLimitation(item);
  }
  if (rawLimitations.length > maxLimitations) {
    markTruncated(`limitations capped at ${maxLimitations}`);
  }
  if (source.truncated === true) {
    markTruncated("motion evidence input was marked truncated");
  }

  const scenes = normalizeCollection(
    source.scenes,
    MOTION_EVIDENCE_LIMITS.maxScenes,
    "scenes",
    ctx,
    (row, index) => normalizeScene(row, index, ctx),
  );
  const triggers = normalizeCollection(
    source.triggers,
    MOTION_EVIDENCE_LIMITS.maxTriggers,
    "triggers",
    ctx,
    (row, index) => normalizeTrigger(row, index, ctx),
  );
  const tracks = normalizeCollection(
    source.tracks,
    MOTION_EVIDENCE_LIMITS.maxTracks,
    "tracks",
    ctx,
    (row, index) => normalizeTrack(row, index, ctx),
  );
  const timelines = normalizeCollection(
    source.timelines,
    MOTION_EVIDENCE_LIMITS.maxTimelines,
    "timelines",
    ctx,
    (row, index) => normalizeTimeline(row, index, ctx),
  );
  const interactions = normalizeCollection(
    source.interactions,
    MOTION_EVIDENCE_LIMITS.maxInteractions,
    "interactions",
    ctx,
    (row, index) => normalizeInteraction(row, index, ctx),
  );
  const textAnimations = normalizeCollection(
    source.textAnimations,
    MOTION_EVIDENCE_LIMITS.maxTextAnimations,
    "textAnimations",
    ctx,
    (row, index) => normalizeTextAnimation(row, index, ctx),
  );
  const visualTracks = normalizeCollection(
    source.visualTracks,
    MOTION_EVIDENCE_LIMITS.maxVisualTracks,
    "visualTracks",
    ctx,
    (row, index) => normalizeVisualTrack(row, index, ctx),
  );
  const variants: MotionVariant[] = [];
  if (Array.isArray(source.variants)) {
    for (const row of source.variants) {
      if (!isObject(row)) continue;
      const variant = normalizeVariant(row, variants.length, ctx);
      if (variant) variants.push(variant);
    }
  }

  if (truncated) addGap("budget-truncated");
  let finalLimitations = limitations;
  if (finalLimitations.length > maxLimitations) {
    truncated = true;
    addGap("budget-truncated");
    const capMessage = redactMotionText(
      `motion evidence limitations capped at ${maxLimitations}; additional entries omitted`,
      MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
    );
    if (capMessage) warnings.push(capMessage);
    finalLimitations = finalLimitations.slice(0, Math.max(0, maxLimitations - 1));
    if (capMessage && maxLimitations > 0 && !finalLimitations.includes(capMessage)) {
      finalLimitations.push(capMessage);
    }
  }

  const graph: MotionEvidenceGraph = {
    version: MOTION_EVIDENCE_VERSION,
    scenes,
    triggers,
    tracks,
    timelines,
    interactions,
    textAnimations,
    visualTracks,
    variants,
    truncated,
    gaps: gaps.slice(),
    limitations: finalLimitations.slice(),
  };

  const maxPayload = MOTION_EVIDENCE_LIMITS.maxPayloadChars;
  if (serializedLength(graph) > maxPayload) {
    const payloadMessage = redactMotionText(
      `motion evidence payload exceeded ${maxPayload} chars and was truncated`,
      MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
    );
    graph.truncated = true;
    if (!graph.gaps.includes("budget-truncated")) graph.gaps.push("budget-truncated");
    if (payloadMessage && !graph.limitations.includes(payloadMessage)) {
      if (graph.limitations.length >= maxLimitations) {
        graph.limitations[maxLimitations - 1] = payloadMessage;
      } else {
        graph.limitations.push(payloadMessage);
      }
    }
    if (payloadMessage) warnings.push(payloadMessage);
    trimGraphPayload(graph, maxPayload);
  }

  return { graph, warnings };
}
