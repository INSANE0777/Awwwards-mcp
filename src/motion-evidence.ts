import { redactCssUrls, redactUrlsInText } from "./public-net.js";

export const MOTION_EVIDENCE_VERSION = 1 as const;
export const MOTION_VISUAL_SIGNATURE_MIN_VALUES = 16;
export const MOTION_VISUAL_SIGNATURE_MAX_VALUES = 64;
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
  reverseTiming?: MotionTiming;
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
  frames: { atMs: number; shotHash: string; meanDelta: number; signature?: number[] }[];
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
const FILE_LIKE_RE = /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/;

const MAX_WARNINGS = MOTION_EVIDENCE_LIMITS.maxLimitations;
const MAX_INTERACTION_STATES = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
const MAX_TIMELINE_LABELS = MOTION_EVIDENCE_LIMITS.maxScenes;
const MAX_SNAP_POINTS = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
const MAX_STATE_KEYS = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
const MAX_VARIANTS = MOTION_EVIDENCE_LIMITS.maxTimelines;
const MAX_KEYFRAME_SCAN = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel * 16;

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

function isPathLikePrefix(prefix: string, token: string): boolean {
  return (
    prefix.includes("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    FILE_LIKE_RE.test(prefix)
  );
}

function scrubRelativeContent(content: string): string {
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (ch === "?") return content.slice(0, i);
    if (ch === "#" && i > 0) {
      const prefix = content.slice(0, i);
      if (isPathLikePrefix(prefix, content)) return content.slice(0, i);
    }
  }
  return content;
}

// Cut a relative URL tail through the rest of its unquoted span, including
// punctuation such as (, ), , and ; that may be part of the URL suffix.
function skipUnquotedSuffix(value: string, start: number): number {
  let i = start;
  let depth = 0;
  let quote = "";
  while (i < value.length) {
    const ch = value[i]!;
    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) break;
    i++;
  }
  return i;
}

function scrubStyleRelative(value: string): string {
  let out = "";
  let i = 0;
  let segmentStart = 0;
  while (i < value.length) {
    const ch = value[i]!;
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let inner = "";
      let closed = false;
      while (j < value.length) {
        const c = value[j]!;
        if (c === "\\") {
          inner += c;
          if (j + 1 < value.length) {
            inner += value[j + 1]!;
            j += 2;
          } else {
            j++;
          }
          continue;
        }
        if (c === ch) {
          closed = true;
          break;
        }
        inner += c;
        j++;
      }
      out += ch + scrubRelativeContent(inner) + (closed ? ch : "");
      i = closed ? j + 1 : value.length;
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      segmentStart = i;
      continue;
    }
    if (ch === "?") {
      i = skipUnquotedSuffix(value, i);
      continue;
    }
    if (ch === "#") {
      const prefix = value.slice(segmentStart, i);
      const token = value.slice(segmentStart);
      if (i > segmentStart && isPathLikePrefix(prefix, token)) {
        i = skipUnquotedSuffix(value, i);
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    if (ch === ";") segmentStart = i + 1;
    i++;
  }
  return out;
}

function scrubTextRelative(value: string): string {
  let out = "";
  let i = 0;
  let spanStart = 0;
  while (i < value.length) {
    const ch = value[i]!;
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      spanStart = i;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      let inner = "";
      let closed = false;
      while (j < value.length) {
        const c = value[j]!;
        if (c === "\\") {
          inner += c;
          if (j + 1 < value.length) {
            inner += value[j + 1]!;
            j += 2;
          } else {
            j++;
          }
          continue;
        }
        if (/\s/.test(c)) break;
        if (c === ch) {
          closed = true;
          break;
        }
        inner += c;
        j++;
      }
      if (closed) {
        out += ch + scrubRelativeContent(inner) + ch;
        i = j + 1;
        continue;
      }
    }
    if (ch === "?") {
      i = skipUnquotedSuffix(value, i);
      continue;
    }
    if (ch === "#") {
      const prefix = value.slice(spanStart, i);
      const token = value.slice(spanStart);
      if (i > spanStart && isPathLikePrefix(prefix, token)) {
        i = skipUnquotedSuffix(value, i);
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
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

function scanSecretValue(text: string, start: number): number {
  const len = text.length;
  const first = text.charAt(start);
  if (first === '"' || first === "'") {
    let i = start + 1;
    let escaped = false;
    while (i < len) {
      const c = text.charAt(i);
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
      const c = text.charAt(i);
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
  while (end < len && !/[\s,;}\]<>"']/.test(text.charAt(end))) end++;
  return end;
}

function redactSecretAssignments(
  text: string,
  pattern: RegExp,
  redactValue: (value: string) => string,
): string {
  let out = "";
  let cursor = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const prefixEnd = match.index + match[0].length;
    if (prefixEnd >= text.length) {
      pattern.lastIndex = prefixEnd + 1;
      continue;
    }
    const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(text, prefixEnd));
    out += text.slice(cursor, prefixEnd) + redactValue(text.slice(prefixEnd, valueEnd));
    cursor = valueEnd;
    pattern.lastIndex = valueEnd;
  }
  return out + text.slice(cursor);
}

function redactSecretValueToken(value: string): string {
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

function scrubSecretPatterns(value: string): string {
  let text = value;
  try {
    text = text.replace(AUTHORIZATION_RE, (_match, key: string, sep: string) => `${key}${sep}[redacted]`);
  } catch {}
  try {
    text = text.replace(BEARER_RE, (_match, scheme: string) => `${scheme} [redacted]`);
  } catch {}
  try {
    text = text.replace(BASIC_RE, (_match, scheme: string) => `${scheme} [redacted]`);
  } catch {}
  try {
    text = redactSecretAssignments(text, SECRET_PROSE_PREFIX_RE, redactSecretValueToken);
  } catch {}
  try {
    text = redactSecretAssignments(text, SECRET_KV_PREFIX_RE, redactSecretValueToken);
  } catch {}
  return text;
}

function scrubOpaqueSchemes(value: string): string {
  let text = value;
  try {
    text = text.replace(
      /\bdata:([^;,\s"'<>`?#]*)[^\s"'<>`]*/gi,
      (_match, mime: string) => {
        const clean = String(mime ?? "")
          .trim()
          .toLowerCase()
          .replace(/[\s\u0000-\u001f\u007f]/g, "")
          .slice(0, 120);
        return clean ? `data:${clean}` : "data:";
      },
    );
  } catch {}
  try {
    text = text.replace(
      /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):[^\s"'<>`]*/gi,
      (_match, scheme: string) => `${String(scheme).toLowerCase()}:`,
    );
  } catch {}
  return text;
}

function redactTextInternal(value: unknown, max: number, onCut?: () => void): string {
  const scrubbed = scrubSecretPatterns(
    scrubOpaqueSchemes(redactUrlsInText(toText(value))),
  );
  const text = scrubTextRelative(scrubbed).trim();
  if (text.length <= max) return text;
  onCut?.();
  return text.slice(0, max);
}

function stripLabelTails(value: string): string {
  let out = value;
  const q = out.indexOf("?");
  if (q !== -1) out = out.slice(0, q);
  let hashAt = out.indexOf("#");
  while (hashAt !== -1) {
    const prefix = out.slice(0, hashAt);
    if (
      hashAt > 0 &&
      (prefix.includes("/") || out.startsWith("./") || out.startsWith("../"))
    ) {
      out = prefix;
      break;
    }
    hashAt = out.indexOf("#", hashAt + 1);
  }
  return out;
}

function selectorBalanced(selector: string): boolean {
  let quote = "";
  let bracket = 0;
  let paren = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector.charAt(i);
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") bracket++;
    else if (ch === "]") {
      if (bracket <= 0) return false;
      bracket--;
    } else if (ch === "(") paren++;
    else if (ch === ")") {
      if (paren <= 0) return false;
      paren--;
    }
  }
  return quote === "" && bracket === 0 && paren === 0;
}

function looksLikeSelector(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (
    /^[a-z][a-z0-9+.-]*:(?:\/\/|[\\/]|(?=[^\s"'<>`()[\]]*[@?#/\\]))/i.test(trimmed)
  ) {
    return false;
  }
  if (/\burl\(/i.test(trimmed) && !trimmed.includes("[")) return false;
  if (/^[\\/]{2}/.test(trimmed) && !trimmed.includes("[")) return false;
  return (
    /[\[\]>+~]/.test(trimmed) ||
    /^[.#]/.test(trimmed) ||
    /(?:^|[\s>+~,])[a-z][a-z0-9-]*(?:[.#:][a-z0-9_-]|\[)/i.test(trimmed)
  );
}

// Strip query/path-hash tails inside attribute values before any secret
// scrub or cap, so quoted attribute selectors stay syntactically complete.
function stripSelectorTails(selector: string): string {
  let out = "";
  let i = 0;
  let bracket = 0;
  while (i < selector.length) {
    const ch = selector.charAt(i);
    if (ch === "[") {
      bracket++;
      out += ch;
      i++;
      continue;
    }
    if (ch === "]") {
      if (bracket > 0) bracket--;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let inner = "";
      let j = i + 1;
      let closed = false;
      while (j < selector.length) {
        const c = selector.charAt(j);
        if (c === "\\") {
          inner += c;
          if (j + 1 < selector.length) {
            inner += selector.charAt(j + 1);
            j += 2;
          } else {
            j++;
          }
          continue;
        }
        if (c === quote) {
          closed = true;
          j++;
          break;
        }
        inner += c;
        j++;
      }
      if (bracket > 0) {
        out += quote + stripLabelTails(inner) + (closed ? quote : "");
      } else {
        out += quote + inner + (closed ? quote : "");
      }
      i = j;
      continue;
    }
    if (bracket > 0 && ch === "=") {
      out += ch;
      i++;
      while (i < selector.length && (selector.charAt(i) === " " || selector.charAt(i) === "\t")) {
        out += selector.charAt(i);
        i++;
      }
      if (i < selector.length && selector.charAt(i) !== '"' && selector.charAt(i) !== "'") {
        const start = i;
        while (
          i < selector.length &&
          selector.charAt(i) !== "]" &&
          !/[\s]/.test(selector.charAt(i))
        ) {
          i++;
        }
        out += stripLabelTails(selector.slice(start, i));
      }
      continue;
    }
    if (bracket === 0 && ch === "?") break;
    if (bracket === 0 && ch === "#") {
      const prefix = out;
      if (
        prefix.length > 0 &&
        (prefix.includes("/") || selector.startsWith("./") || selector.startsWith("../"))
      ) {
        break;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function redactLabelInternal(
  value: unknown,
  max: number,
  onCut?: (dropped: boolean, reason?: "overlong" | "redacted") => void,
): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const isSelector = looksLikeSelector(trimmed);
  let cleaned: string;
  if (isSelector) {
    const afterTails = stripSelectorTails(trimmed).trim();
    const scrubbed = scrubSecretPatterns(
      scrubOpaqueSchemes(redactUrlsInText(afterTails)),
    );
    if (scrubbed !== afterTails) {
      onCut?.(true, "redacted");
      return "";
    }
    cleaned = scrubbed;
  } else {
    cleaned = stripLabelTails(
      scrubSecretPatterns(scrubOpaqueSchemes(redactUrlsInText(trimmed))).trim(),
    );
  }
  if (!cleaned) return "";
  if (isSelector && !selectorBalanced(cleaned)) {
    onCut?.(true, "redacted");
    return "";
  }
  if (cleaned.length <= max) return cleaned;
  if (isSelector || cleaned.includes(">")) {
    onCut?.(true);
    return "";
  }
  onCut?.(false);
  return cleaned.slice(0, max);
}

function redactStyleInternal(value: unknown, max: number, onCut?: () => void): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
  else return "";
  const out = scrubStyleRelative(
    scrubSecretPatterns(scrubOpaqueSchemes(redactCssUrls(text))),
  );
  if (out.length <= max) return out;
  onCut?.();
  return out.slice(0, max);
}

export function redactMotionText(value: unknown, max?: number): string {
  return redactTextInternal(
    value,
    safeLimit(max, MOTION_EVIDENCE_LIMITS.maxFreeTextChars),
  );
}

export function redactMotionLabel(value: unknown, max?: number): string {
  return redactLabelInternal(
    value,
    safeLimit(max, MOTION_EVIDENCE_LIMITS.maxSelectorChars),
  );
}

export function redactMotionStyle(value: unknown, max?: number): string {
  return redactStyleInternal(
    value,
    safeLimit(max, MOTION_EVIDENCE_LIMITS.maxValueChars),
  );
}

export function redactMotionSecrets(value: unknown): string {
  return scrubSecretPatterns(scrubOpaqueSchemes(redactUrlsInText(toText(value))));
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Keep both endpoints (offset 0 / offset 1, first / last frame) and evenly
// space interior entries when a bounded list exceeds its cap.
export function sampleEndpointPreserving<T>(items: T[], max: number): T[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const cap = Math.max(0, Math.floor(Number.isFinite(max) ? max : 0));
  if (cap === 0) return [];
  if (items.length <= cap) return items.slice();
  if (cap === 1) return [items[0]!];
  const out: T[] = [];
  const last = items.length - 1;
  for (let i = 0; i < cap; i++) {
    out.push(items[Math.round((i * last) / (cap - 1))]!);
  }
  return out;
}

// Visit either every entry or an endpoint-preserving sample of at most
// scanLimit entries so malformed/huge raw lists stay bounded before normalize.
function scanBoundedArray(
  raw: unknown[],
  scanLimit: number,
  visit: (item: unknown) => void,
): boolean {
  const length = raw.length;
  if (length <= scanLimit) {
    for (let i = 0; i < length; i++) visit(raw[i]);
    return false;
  }
  if (scanLimit <= 0) return true;
  if (scanLimit === 1) {
    visit(raw[0]);
    return true;
  }
  const last = length - 1;
  for (let i = 0; i < scanLimit; i++) {
    visit(raw[Math.round((i * last) / (scanLimit - 1))]);
  }
  return true;
}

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

interface NormCtx {
  addWarning(message: string): void;
  markTruncated(message: string): void;
}

function redactLabelField(value: unknown, max: number, what: string, ctx: NormCtx): string {
  return redactLabelInternal(value, max, (dropped, reason) => {
    ctx.markTruncated(
      reason === "redacted"
        ? `${what} was altered by redaction and dropped`
        : dropped
          ? `${what} exceeded ${max} chars and was dropped`
          : `${what} exceeded ${max} chars and was truncated`,
    );
  });
}

function redactTextField(value: unknown, max: number, what: string, ctx: NormCtx): string {
  return redactTextInternal(value, max, () => {
    ctx.markTruncated(`${what} exceeded ${max} chars and was truncated`);
  });
}

function redactStyleField(value: unknown, max: number, what: string, ctx: NormCtx): string {
  return redactStyleInternal(value, max, () => {
    ctx.markTruncated(`${what} exceeded ${max} chars and was truncated`);
  });
}

function requiredLabelField(
  value: unknown,
  max: number,
  what: string,
  ctx: NormCtx,
): string {
  if (typeof value !== "string") {
    if (value !== undefined && value !== null && value !== "") {
      ctx.addWarning(`motion evidence ${what} invalid; ignored`);
    }
    return "";
  }
  return redactLabelField(value, max, what, ctx);
}

function optionalLabelField(
  value: unknown,
  max: number,
  what: string,
  ctx: NormCtx,
): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") {
    ctx.addWarning(`motion evidence ${what} invalid; ignored`);
    return "";
  }
  return redactLabelField(value, max, what, ctx);
}

function booleanField(
  value: unknown,
  fallback: boolean,
  what: string,
  ctx: NormCtx,
): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  ctx.addWarning(`motion evidence ${what} invalid; using ${fallback}`);
  return fallback;
}

function normalizeGaps(raw: unknown, ctx: NormCtx): MotionGapCode[] {
  if (!Array.isArray(raw)) return [];
  const out: MotionGapCode[] = [];
  const seen = new Set<MotionGapCode>();
  for (const item of raw) {
    if (typeof item !== "string" || !GAP_SET.has(item as MotionGapCode)) {
      ctx.addWarning("motion evidence gaps: ignored invalid gap code");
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
  ctx: NormCtx,
  fallback: MotionProvenance = "observed-time-series",
): MotionProvenance {
  if (typeof raw === "string" && PROVENANCE_SET.has(raw as MotionProvenance)) {
    return raw as MotionProvenance;
  }
  ctx.addWarning(`motion evidence provenance invalid; using ${fallback}`);
  return fallback;
}

function normalizeMechanism(raw: unknown, ctx: NormCtx): MotionMechanism {
  if (typeof raw === "string" && MECHANISM_SET.has(raw as MotionMechanism)) {
    return raw as MotionMechanism;
  }
  ctx.addWarning("motion evidence mechanism invalid; using unknown");
  return "unknown";
}

function emptyEasing(): MotionEasingEvidence {
  return { raw: null, normalized: null, source: "unknown", fitError: null };
}

function normalizeEasing(raw: unknown, ctx: NormCtx): MotionEasingEvidence {
  if (!isObject(raw)) return emptyEasing();
  const sourceRaw = raw.source;
  let source: MotionEasingEvidence["source"] = "unknown";
  if (typeof sourceRaw === "string" && EASING_SOURCE_SET.has(sourceRaw as MotionEasingEvidence["source"])) {
    source = sourceRaw as MotionEasingEvidence["source"];
  } else if (sourceRaw !== undefined && sourceRaw !== null && sourceRaw !== "") {
    ctx.addWarning("motion evidence easing source invalid; using unknown");
  }
  let rawValue: string | null = null;
  if (typeof raw.raw === "string") {
    rawValue = redactStyleField(raw.raw, MOTION_EVIDENCE_LIMITS.maxValueChars, "easing value", ctx);
  } else if (raw.raw !== undefined && raw.raw !== null) {
    ctx.addWarning("motion evidence easing raw invalid; using null");
  }
  let normalizedValue: string | null = null;
  if (typeof raw.normalized === "string") {
    normalizedValue = redactStyleField(
      raw.normalized,
      MOTION_EVIDENCE_LIMITS.maxValueChars,
      "easing value",
      ctx,
    );
  } else if (raw.normalized !== undefined && raw.normalized !== null) {
    ctx.addWarning("motion evidence easing normalized invalid; using null");
  }
  const fitError = finiteNumber(raw.fitError);
  return {
    raw: rawValue && rawValue.trim() ? rawValue : null,
    normalized: normalizedValue && normalizedValue.trim() ? normalizedValue : null,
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

function normalizeTiming(raw: unknown, ctx: NormCtx): MotionTiming {
  if (!isObject(raw)) return emptyTiming();
  const iterations = finiteNumber(raw.iterations);
  const direction = optionalLabelField(
    raw.direction,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "timing direction",
    ctx,
  );
  const fill = optionalLabelField(
    raw.fill,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "timing fill",
    ctx,
  );
  return {
    durationMs: nonNegNumber(raw.durationMs),
    delayMs: nonNegNumber(raw.delayMs),
    staggerMs: nonNegNumber(raw.staggerMs),
    iterations: iterations === null ? null : Math.max(0, iterations),
    direction: direction || null,
    fill: fill || null,
    easing: normalizeEasing(raw.easing, ctx),
  };
}

function normalizeSnap(raw: unknown, ctx: NormCtx): MotionSnap | null {
  if (!isObject(raw)) return null;
  const points: number[] = [];
  let capped = false;
  if (Array.isArray(raw.points)) {
    for (const point of raw.points) {
      if (points.length >= MAX_SNAP_POINTS) {
        capped = true;
        break;
      }
      const n = finiteNumber(point);
      if (n !== null) points.push(n);
    }
  }
  if (capped) ctx.markTruncated(`snap points capped at ${MAX_SNAP_POINTS}`);
  const direction = optionalLabelField(
    raw.direction,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "snap direction",
    ctx,
  );
  let delayMs: number | null = null;
  if (raw.delayMs !== undefined && raw.delayMs !== null) {
    const delay = finiteNumber(raw.delayMs);
    if (delay === null) {
      ctx.addWarning("motion evidence snap delayMs invalid; using null");
    } else {
      delayMs = Math.max(0, delay);
    }
  }
  if (points.length === 0 && !direction && delayMs === null) return null;
  return { points, direction: direction || null, delayMs };
}

function normalizeRange(raw: unknown, ctx: NormCtx): MotionScrollRange | null {
  if (!isObject(raw)) return null;
  let scrollMode: MotionScrollRange["scrollMode"] = "document";
  if (raw.scrollMode === "element") scrollMode = "element";
  else if (raw.scrollMode === "document") scrollMode = "document";
  else if (
    raw.scrollMode !== undefined &&
    raw.scrollMode !== null &&
    raw.scrollMode !== ""
  ) {
    ctx.addWarning("motion evidence range scrollMode invalid; using document");
  }
  const scrollRoot =
    scrollMode === "element" && typeof raw.scrollRoot === "string"
      ? redactLabelField(
          raw.scrollRoot,
          MOTION_EVIDENCE_LIMITS.maxSelectorChars,
          "scrollRoot",
          ctx,
        )
      : "";
  return {
    startPx: nonNegNumber(raw.startPx),
    endPx: nonNegNumber(raw.endPx),
    scrollMode,
    ...(scrollRoot ? { scrollRoot } : {}),
    pin: booleanField(raw.pin, false, "range pin", ctx),
    pinSpacingPx: nonNegNumber(raw.pinSpacingPx),
    scrub: booleanField(raw.scrub, false, "range scrub", ctx),
    snap: normalizeSnap(raw.snap, ctx),
  };
}

function normalizeKeyframes(
  raw: unknown,
  ctx: NormCtx,
): { keyframes: MotionCurveKeyframe[]; truncated: boolean } {
  if (!Array.isArray(raw)) return { keyframes: [], truncated: false };
  const limit = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
  const scanLimit = MAX_KEYFRAME_SCAN;
  const byOffset = new Map<number, MotionCurveKeyframe>();
  const visit = (item: unknown): void => {
    if (!isObject(item)) return;
    const offset = finiteNumber(item.offset);
    if (offset === null) return;
    let value: string | number;
    if (typeof item.value === "number") {
      if (!Number.isFinite(item.value)) return;
      value = item.value;
    } else if (typeof item.value === "string") {
      value = redactStyleField(
        item.value,
        MOTION_EVIDENCE_LIMITS.maxValueChars,
        "keyframe value",
        ctx,
      );
    } else {
      return;
    }
    const keyframe: MotionCurveKeyframe = {
      offset: Math.min(1, Math.max(0, offset)),
      value,
    };
    if (typeof item.easing === "string") {
      const easing = redactStyleField(
        item.easing,
        MOTION_EVIDENCE_LIMITS.maxValueChars,
        "easing value",
        ctx,
      );
      if (easing) keyframe.easing = easing;
    }
    byOffset.set(keyframe.offset, keyframe);
  };

  const rawLength = raw.length;
  let scanCapped = false;
  if (rawLength <= scanLimit) {
    for (let i = 0; i < rawLength; i++) visit(raw[i]);
  } else {
    scanCapped = true;
    for (let k = 0; k < scanLimit; k++) {
      const idx = Math.floor((k * (rawLength - 1)) / (scanLimit - 1));
      visit(raw[idx]);
    }
  }
  if (scanCapped) ctx.markTruncated(`keyframes scan capped at ${scanLimit} entries`);

  const sorted = Array.from(byOffset.values()).sort((a, b) => a.offset - b.offset);
  if (sorted.length <= limit) {
    return { keyframes: sorted, truncated: scanCapped };
  }
  ctx.markTruncated(`keyframes capped at ${limit}`);
  const selected: MotionCurveKeyframe[] = [];
  if (limit <= 1) {
    selected.push(sorted[0]!);
  } else {
    const lastIndex = sorted.length - 1;
    for (let i = 0; i < limit; i++) {
      const idx = Math.round((i * lastIndex) / (limit - 1));
      selected.push(sorted[idx]!);
    }
  }
  return { keyframes: selected, truncated: true };
}

function normalizeChannel(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionPropertyChannel | null {
  if (typeof raw.property !== "string") return null;
  let property = raw.property.trim();
  if (!property || !SAFE_CHANNEL_PROPERTY_RE.test(property)) return null;
  if (property.length > MOTION_EVIDENCE_LIMITS.maxLabelChars) {
    property = property.slice(0, MOTION_EVIDENCE_LIMITS.maxLabelChars);
    ctx.markTruncated(
      `channel property exceeded ${MOTION_EVIDENCE_LIMITS.maxLabelChars} chars and was truncated`,
    );
    if (!property || !SAFE_CHANNEL_PROPERTY_RE.test(property)) return null;
  }
  const keyframes = normalizeKeyframes(raw.keyframes, ctx);
  const gaps = normalizeGaps(raw.gaps, ctx);
  if (keyframes.truncated && !gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  return {
    property,
    keyframes: keyframes.keyframes,
    provenance: normalizeProvenance(raw.provenance, ctx),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeChannels(
  raw: unknown,
  ctx: NormCtx,
  rowGaps: MotionGapCode[],
): MotionPropertyChannel[] {
  if (!Array.isArray(raw)) return [];
  const limit = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
  const scanLimit = limit * 16;
  const collected: MotionPropertyChannel[] = [];
  const scanCapped = scanBoundedArray(raw, scanLimit, (item) => {
    if (!isObject(item)) return;
    const channel = normalizeChannel(item, ctx);
    if (channel) collected.push(channel);
  });
  let capped = scanCapped;
  if (scanCapped) ctx.markTruncated(`channels scan capped at ${scanLimit} entries`);
  if (collected.length > limit) {
    capped = true;
    ctx.markTruncated(`channels capped at ${limit}`);
  }
  if (capped && !rowGaps.includes("budget-truncated")) rowGaps.push("budget-truncated");
  return collected.length > limit ? sampleEndpointPreserving(collected, limit) : collected;
}

function normalizeStringList(
  raw: unknown,
  maxItems: number,
  what: string,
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
    const redacted = redactLabelField(item, MOTION_EVIDENCE_LIMITS.maxLabelChars, what, ctx);
    if (redacted) out.push(redacted);
  }
  if (capped) ctx.markTruncated(`${what} capped at ${maxItems}`);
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
  let length = 0;
  try {
    length = raw.length;
  } catch {
    ctx.markTruncated("dropped a motion evidence collection that threw during normalization");
    return out;
  }
  for (let i = 0; i < length; i++) {
    if (out.length >= limit) {
      capped = true;
      break;
    }
    try {
      const row = raw[i];
      if (!isObject(row)) continue;
      const item = normalizeRow(row, out.length);
      if (item !== null) out.push(item);
    } catch {
      ctx.markTruncated("dropped a motion evidence row that threw during normalization");
    }
  }
  if (capped) ctx.markTruncated(`${name} capped at ${limit}`);
  return out;
}

function normalizeScene(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionScene | null {
  const id = requiredLabelField(
    raw.id,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "scene id",
    ctx,
  );
  const sceneLabel = redactLabelField(
    raw.label,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "scene label",
    ctx,
  );
  const startPx = nonNegNumber(raw.startPx);
  const endPx = nonNegNumber(raw.endPx);
  const startMs = nonNegNumber(raw.startMs);
  const endMs = nonNegNumber(raw.endMs);
  const hasSceneData =
    Boolean(id) ||
    Boolean(sceneLabel) ||
    startPx !== null ||
    endPx !== null ||
    startMs !== null ||
    endMs !== null ||
    (Array.isArray(raw.triggerIds) && raw.triggerIds.length > 0) ||
    (Array.isArray(raw.trackIds) && raw.trackIds.length > 0);
  if (!hasSceneData) return null;
  return {
    id,
    label: sceneLabel,
    startPx,
    endPx,
    startMs,
    endMs,
    triggerIds: normalizeStringList(
      raw.triggerIds,
      MOTION_EVIDENCE_LIMITS.maxTriggers,
      "scene triggerIds",
      ctx,
    ),
    trackIds: normalizeStringList(
      raw.trackIds,
      MOTION_EVIDENCE_LIMITS.maxTracks,
      "scene trackIds",
      ctx,
    ),
    routeTransition: booleanField(
      raw.routeTransition,
      false,
      "scene routeTransition",
      ctx,
    ),
  };
}

function normalizeTimeline(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionTimelineGroup | null {
  const id = requiredLabelField(
    raw.id,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "timeline id",
    ctx,
  );
  const hasTimelineData =
    Boolean(id) ||
    "triggerIds" in raw ||
    "positionMs" in raw ||
    "staggerMs" in raw ||
    "labels" in raw;
  if (!hasTimelineData) return null;
  let labels: string[] | undefined;
  if (Array.isArray(raw.labels)) {
    const out: string[] = [];
    let capped = false;
    for (const item of raw.labels) {
      if (out.length >= MAX_TIMELINE_LABELS) {
        capped = true;
        break;
      }
      if (typeof item !== "string") continue;
      const cleaned = redactLabelField(
        item,
        MOTION_EVIDENCE_LIMITS.maxLabelChars,
        "timeline label",
        ctx,
      );
      if (cleaned) out.push(cleaned);
    }
    if (capped) ctx.markTruncated(`timeline labels capped at ${MAX_TIMELINE_LABELS}`);
    if (out.length > 0) labels = out;
  }
  return {
    id,
    triggerIds: normalizeStringList(
      raw.triggerIds,
      MOTION_EVIDENCE_LIMITS.maxTriggers,
      "timeline triggerIds",
      ctx,
    ),
    positionMs: nonNegNumber(raw.positionMs),
    staggerMs: nonNegNumber(raw.staggerMs),
    ...(labels ? { labels } : {}),
  };
}

function normalizeTrack(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionTrackEvidence | null {
  const selector = redactLabelField(
    raw.selector,
    MOTION_EVIDENCE_LIMITS.maxSelectorChars,
    "selector",
    ctx,
  );
  if (!selector) return null;
  const gaps = normalizeGaps(raw.gaps, ctx);
  const channels = normalizeChannels(raw.channels, ctx, gaps);
  const staggerGroup = optionalLabelField(
    raw.staggerGroup,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "staggerGroup",
    ctx,
  );
  const timelineId = optionalLabelField(
    raw.timelineId,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "timeline id reference",
    ctx,
  );
  const staggerIndex = finiteNumber(raw.staggerIndex);
  return {
    id: requiredLabelField(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars, "track id", ctx),
    selector,
    channels,
    timing: normalizeTiming(raw.timing, ctx),
    ...(staggerGroup ? { staggerGroup } : {}),
    ...(staggerIndex !== null ? { staggerIndex } : {}),
    ...(timelineId ? { timelineId } : {}),
    timelinePositionMs: nonNegNumber(raw.timelinePositionMs),
    provenance: normalizeProvenance(raw.provenance, ctx),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeTrigger(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionTriggerEvidence | null {
  const selector = redactLabelField(
    raw.selector,
    MOTION_EVIDENCE_LIMITS.maxSelectorChars,
    "selector",
    ctx,
  );
  if (!selector) return null;
  const gaps = normalizeGaps(raw.gaps, ctx);
  const kindRaw = raw.kind;
  let kind: MotionTriggerEvidence["kind"] = "animation";
  if (typeof kindRaw === "string" && TRIGGER_KIND_SET.has(kindRaw as MotionTriggerEvidence["kind"])) {
    kind = kindRaw as MotionTriggerEvidence["kind"];
  } else {
    ctx.addWarning("motion evidence trigger kind invalid; using animation");
  }
  const staggerGroup = optionalLabelField(
    raw.staggerGroup,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "staggerGroup",
    ctx,
  );
  const timelineId = optionalLabelField(
    raw.timelineId,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "timeline id reference",
    ctx,
  );
  return {
    id: requiredLabelField(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars, "trigger id", ctx),
    sceneId: requiredLabelField(
      raw.sceneId,
      MOTION_EVIDENCE_LIMITS.maxLabelChars,
      "scene id reference",
      ctx,
    ),
    selector,
    trackIds: normalizeStringList(
      raw.trackIds,
      MOTION_EVIDENCE_LIMITS.maxTracks,
      "trigger trackIds",
      ctx,
    ),
    mechanism: normalizeMechanism(raw.mechanism, ctx),
    kind,
    range: normalizeRange(raw.range, ctx),
    timing: normalizeTiming(raw.timing, ctx),
    ...(staggerGroup ? { staggerGroup } : {}),
    ...(timelineId ? { timelineId } : {}),
    timelinePositionMs: nonNegNumber(raw.timelinePositionMs),
    provenance: normalizeProvenance(raw.provenance, ctx),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeStyleRecord(
  raw: unknown,
  ctx: NormCtx,
): { record: Record<string, string>; capped: boolean } {
  const record: Record<string, string> = {};
  if (!isObject(raw)) return { record, capped: false };
  let capped = false;
  let count = 0;
  for (const originalKey of Object.keys(raw)) {
    if (count >= MAX_STATE_KEYS) {
      ctx.markTruncated(`interaction state styles capped at ${MAX_STATE_KEYS} keys`);
      capped = true;
      break;
    }
    const key = originalKey;
    if (key.length > MOTION_EVIDENCE_LIMITS.maxLabelChars) {
      ctx.markTruncated(
        `style key exceeded ${MOTION_EVIDENCE_LIMITS.maxLabelChars} chars and was dropped`,
      );
      capped = true;
      continue;
    }
    if (!SAFE_CSS_KEY_RE.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(record, key)) continue;
    const value = raw[originalKey];
    if (typeof value !== "string" && typeof value !== "number") continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    record[key] = redactStyleField(
      value,
      MOTION_EVIDENCE_LIMITS.maxValueChars,
      "style value",
      ctx,
    );
    count++;
  }
  return { record, capped };
}

function normalizeAttrRecord(
  raw: unknown,
  ctx: NormCtx,
): { record: Record<string, string>; capped: boolean } {
  const record: Record<string, string> = {};
  if (!isObject(raw)) return { record, capped: false };
  let capped = false;
  let count = 0;
  for (const originalKey of Object.keys(raw)) {
    if (count >= MAX_STATE_KEYS) {
      ctx.markTruncated(`interaction state attrs capped at ${MAX_STATE_KEYS} keys`);
      capped = true;
      break;
    }
    const key = originalKey;
    if (key.length > MOTION_EVIDENCE_LIMITS.maxLabelChars) {
      ctx.markTruncated(
        `attribute key exceeded ${MOTION_EVIDENCE_LIMITS.maxLabelChars} chars and was dropped`,
      );
      capped = true;
      continue;
    }
    if (!SAFE_ATTR_KEY_RE.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(record, key)) continue;
    const value = raw[originalKey];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      continue;
    }
    record[key] = redactTextField(
      value,
      MOTION_EVIDENCE_LIMITS.maxValueChars,
      "attribute value",
      ctx,
    );
    count++;
  }
  return { record, capped };
}

function normalizeInteractionState(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): { state: MotionInteractionState; capped: boolean } | null {
  const name = requiredLabelField(
    raw.name,
    MOTION_EVIDENCE_LIMITS.maxLabelChars,
    "interaction state name",
    ctx,
  );
  if (!name) return null;
  const timestamp = finiteNumber(raw.timestampMs);
  let timestampMs = 0;
  if (timestamp === null || timestamp < 0) {
    ctx.addWarning("motion evidence interaction state timestampMs missing or invalid; using 0");
  } else {
    timestampMs = timestamp;
  }
  const stylesResult = normalizeStyleRecord(raw.styles, ctx);
  const attrsResult = normalizeAttrRecord(raw.attrs, ctx);
  return {
    state: {
      name,
      styles: stylesResult.record,
      attrs: attrsResult.record,
      timestampMs,
    },
    capped: stylesResult.capped || attrsResult.capped,
  };
}

function normalizeInteraction(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionInteraction | null {
  const triggerSelector = redactLabelField(
    raw.triggerSelector,
    MOTION_EVIDENCE_LIMITS.maxSelectorChars,
    "interaction triggerSelector",
    ctx,
  );
  if (!triggerSelector) return null;
  const targetSelector = redactLabelField(
    raw.targetSelector,
    MOTION_EVIDENCE_LIMITS.maxSelectorChars,
    "interaction targetSelector",
    ctx,
  );
  const actionRaw = raw.action;
  let action: MotionInteraction["action"] = "hover";
  if (typeof actionRaw === "string" && INTERACTION_ACTION_SET.has(actionRaw as MotionInteraction["action"])) {
    action = actionRaw as MotionInteraction["action"];
  } else {
    ctx.addWarning("motion evidence interaction action invalid; using hover");
  }
  let pseudo: "::before" | "::after" | undefined;
  if (raw.pseudo === "::before" || raw.pseudo === "::after") {
    pseudo = raw.pseudo;
  } else if (
    raw.pseudo !== undefined &&
    raw.pseudo !== null &&
    raw.pseudo !== ""
  ) {
    ctx.addWarning("motion evidence pseudo invalid; ignored");
  }
  let mechanism: MotionMechanism | undefined;
  if (raw.mechanism !== undefined && raw.mechanism !== null && raw.mechanism !== "") {
    mechanism = normalizeMechanism(raw.mechanism, ctx);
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
    ctx.addWarning("motion evidence synthesizedWith invalid; ignored");
  }
  const gaps = normalizeGaps(raw.gaps, ctx);
  const channels = normalizeChannels(raw.channels, ctx, gaps);
  let nestedCapped = false;
  let states: MotionInteractionState[] = [];
  if (Array.isArray(raw.states)) {
    const collected: MotionInteractionState[] = [];
    const scanLimit = MAX_INTERACTION_STATES * 16;
    const count = raw.states.length;
    const indexes =
      count <= scanLimit
        ? Array.from({ length: count }, (_, i) => i)
        : sampleEndpointPreserving(
            Array.from({ length: count }, (_, i) => i),
            scanLimit,
          );
    for (const idx of indexes) {
      const item = raw.states[idx];
      if (!isObject(item)) continue;
      const result = normalizeInteractionState(item, ctx);
      if (result) {
        collected.push(result.state);
        if (result.capped) nestedCapped = true;
      }
    }
    if (collected.length > MAX_INTERACTION_STATES) {
      ctx.markTruncated(`interaction states capped at ${MAX_INTERACTION_STATES}`);
      nestedCapped = true;
      states = sampleEndpointPreserving(collected, MAX_INTERACTION_STATES);
    } else {
      states = collected;
    }
  }
  if (nestedCapped && !gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  return {
    id: requiredLabelField(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars, "interaction id", ctx),
    triggerSelector,
    action,
    targetSelector,
    ...(pseudo ? { pseudo } : {}),
    ...(mechanism ? { mechanism } : {}),
    states,
    channels,
    timing: normalizeTiming(raw.timing, ctx),
    reverse: booleanField(raw.reverse, false, "interaction reverse", ctx),
    ...(isObject(raw.reverseTiming)
      ? { reverseTiming: normalizeTiming(raw.reverseTiming, ctx) }
      : raw.reverseTiming !== undefined && raw.reverseTiming !== null
        ? (ctx.addWarning("motion evidence interaction reverseTiming invalid; ignored"), {})
        : {}),
    ...(synthesizedWith ? { synthesizedWith } : {}),
    provenance: normalizeProvenance(raw.provenance, ctx),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeTextAnimation(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionTextAnimation | null {
  const selector = redactLabelField(
    raw.selector,
    MOTION_EVIDENCE_LIMITS.maxSelectorChars,
    "selector",
    ctx,
  );
  if (!selector) return null;
  const kindRaw = raw.kind;
  let kind: MotionTextAnimation["kind"] = "substitution";
  if (typeof kindRaw === "string" && TEXT_KIND_SET.has(kindRaw as MotionTextAnimation["kind"])) {
    kind = kindRaw as MotionTextAnimation["kind"];
  } else {
    ctx.addWarning("motion evidence text animation kind invalid; using substitution");
  }
  const gaps = normalizeGaps(raw.gaps, ctx);
  let samples: { offset: number; text: string }[] = [];
  const maxSamples = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
  let capped = false;
  if (Array.isArray(raw.samples)) {
    const scanLimit = maxSamples * 16;
    const collected: { offset: number; text: string }[] = [];
    const scanCapped = scanBoundedArray(raw.samples, scanLimit, (item) => {
      if (!isObject(item)) return;
      const offset = finiteNumber(item.offset);
      if (offset === null) return;
      if (typeof item.text !== "string") return;
      collected.push({
        offset: Math.min(1, Math.max(0, offset)),
        text: redactTextField(
          item.text,
          MOTION_EVIDENCE_LIMITS.maxLabelChars,
          "text sample",
          ctx,
        ),
      });
    });
    if (scanCapped) {
      capped = true;
      ctx.markTruncated(`text samples scan capped at ${scanLimit} entries`);
    }
    if (collected.length > maxSamples) {
      capped = true;
      samples = sampleEndpointPreserving(collected, maxSamples);
    } else {
      samples = collected;
    }
  }
  if (capped) {
    ctx.markTruncated(`text samples capped at ${maxSamples}`);
    if (!gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  }
  const finalText =
    typeof raw.finalText === "string"
      ? redactTextField(
          raw.finalText,
          MOTION_EVIDENCE_LIMITS.maxLabelChars,
          "final text",
          ctx,
        )
      : undefined;
  return {
    id: requiredLabelField(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars, "text animation id", ctx),
    selector,
    kind,
    samples,
    ...(finalText !== undefined ? { finalText } : {}),
    provenance: normalizeProvenance(raw.provenance, ctx),
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeVisualTrack(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionVisualTrack | null {
  const selector = redactLabelField(
    raw.selector,
    MOTION_EVIDENCE_LIMITS.maxSelectorChars,
    "selector",
    ctx,
  );
  if (!selector) return null;
  const rendererRaw = raw.renderer;
  let renderer: MotionVisualTrack["renderer"] = "unknown";
  if (typeof rendererRaw === "string" && RENDERER_SET.has(rendererRaw as MotionVisualTrack["renderer"])) {
    renderer = rendererRaw as MotionVisualTrack["renderer"];
  } else {
    ctx.addWarning("motion evidence renderer invalid; using unknown");
  }
  if (raw.provenance !== "visual-inference") {
    ctx.addWarning("motion evidence provenance invalid; using visual-inference");
  }
  if (raw.opaque !== undefined && raw.opaque !== null && raw.opaque !== true) {
    ctx.addWarning("motion evidence visual track opaque invalid; using true");
  }
  const gaps = normalizeGaps(raw.gaps, ctx);
  const roiRaw = isObject(raw.roi) ? raw.roi : null;
  let roiValid = roiRaw !== null;
  let roiX = 0;
  let roiY = 0;
  let roiWidth = 0;
  let roiHeight = 0;
  if (roiRaw) {
    const x = finiteNumber(roiRaw.x);
    const y = finiteNumber(roiRaw.y);
    const width = finiteNumber(roiRaw.width);
    const height = finiteNumber(roiRaw.height);
    if (x === null || y === null || width === null || height === null || width < 0 || height < 0) {
      roiValid = false;
    }
    roiX = x ?? 0;
    roiY = y ?? 0;
    roiWidth = width === null ? 0 : Math.max(0, width);
    roiHeight = height === null ? 0 : Math.max(0, height);
  }
  if (!roiValid) {
    ctx.addWarning("motion evidence visual track ROI missing or invalid; using default bounds");
  }
  let frames: {
    atMs: number;
    shotHash: string;
    meanDelta: number;
    signature?: number[];
  }[] = [];
  const maxFrames = MOTION_EVIDENCE_LIMITS.maxVisualFrames;
  let capped = false;
  let signatureTruncated = false;
  if (Array.isArray(raw.frames)) {
    const scanLimit = maxFrames * 16;
    const collected: {
      atMs: number;
      shotHash: string;
      meanDelta: number;
      signature?: number[];
    }[] = [];
    const scanCapped = scanBoundedArray(raw.frames, scanLimit, (item) => {
      if (!isObject(item)) return;
      const atMs = nonNegNumber(item.atMs);
      if (atMs === null) {
        ctx.addWarning("motion evidence visual frame atMs missing or invalid; frame dropped");
        return;
      }
      const shotHash =
        typeof item.shotHash === "string"
          ? redactLabelField(
              item.shotHash,
              MOTION_EVIDENCE_LIMITS.maxValueChars,
              "shotHash",
              ctx,
            )
          : "";
      const meanDeltaRaw = finiteNumber(item.meanDelta);
      let meanDelta = 0;
      if (meanDeltaRaw === null || meanDeltaRaw < 0) {
        ctx.addWarning("motion evidence visual frame meanDelta missing or invalid; using 0");
      } else {
        meanDelta = meanDeltaRaw;
      }
      let signature: number[] | undefined;
      const rawSignature = Array.isArray(item.signature)
        ? item.signature
        : Array.isArray(item.frameSignature)
          ? item.frameSignature
          : null;
      if (rawSignature && rawSignature.length >= MOTION_VISUAL_SIGNATURE_MIN_VALUES) {
        const bounded: number[] = [];
        const limit = Math.min(rawSignature.length, MOTION_VISUAL_SIGNATURE_MAX_VALUES);
        for (let k = 0; k < limit; k++) {
          const value = finiteNumber(rawSignature[k]);
          const clamped = value === null ? 0 : Math.min(1, Math.max(0, value));
          bounded.push(Math.round(clamped * 10000) / 10000);
        }
        if (rawSignature.length > MOTION_VISUAL_SIGNATURE_MAX_VALUES) {
          signatureTruncated = true;
        }
        if (bounded.length >= MOTION_VISUAL_SIGNATURE_MIN_VALUES) signature = bounded;
      }
      collected.push({
        atMs,
        shotHash,
        meanDelta,
        ...(signature ? { signature } : {}),
      });
    });
    if (scanCapped) {
      capped = true;
      ctx.markTruncated(`visual frames scan capped at ${scanLimit} entries`);
    }
    if (collected.length > maxFrames) {
      capped = true;
      frames = sampleEndpointPreserving(collected, maxFrames);
    } else {
      frames = collected;
    }
  }
  if (capped) {
    ctx.markTruncated(`visual frames capped at ${maxFrames}`);
    if (!gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  }
  if (signatureTruncated) {
    ctx.markTruncated("visual frame signatures capped at 64 values");
    if (!gaps.includes("budget-truncated")) gaps.push("budget-truncated");
  }
  return {
    id: requiredLabelField(raw.id, MOTION_EVIDENCE_LIMITS.maxLabelChars, "visual track id", ctx),
    selector,
    renderer,
    opaque: true,
    roi: { x: roiX, y: roiY, width: roiWidth, height: roiHeight },
    frames,
    provenance: "visual-inference",
    confidence: clamp01(raw.confidence),
    gaps,
  };
}

function normalizeVariant(
  raw: Record<string, unknown>,
  ctx: NormCtx,
): MotionVariant | null {
  const kind =
    raw.kind === "viewport" || raw.kind === "reducedMotion" ? raw.kind : null;
  if (!kind) {
    ctx.addWarning("motion evidence variant kind invalid; row dropped");
    return null;
  }
  const motionRaw = raw.motion;
  let motion: MotionVariant["motion"] = "unknown";
  if (typeof motionRaw === "string" && VARIANT_MOTION_SET.has(motionRaw as MotionVariant["motion"])) {
    motion = motionRaw as MotionVariant["motion"];
  } else {
    ctx.addWarning("motion evidence variant motion invalid; using unknown");
  }
  return {
    kind,
    value: optionalLabelField(
      raw.value,
      MOTION_EVIDENCE_LIMITS.maxLabelChars,
      "variant value",
      ctx,
    ),
    motion,
    trackCount: nonNegativeCount(raw.trackCount),
    triggerCount: nonNegativeCount(raw.triggerCount),
    interactionCount: nonNegativeCount(raw.interactionCount),
    gaps: normalizeGaps(raw.gaps, ctx),
  };
}

function serializedLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

export function pruneGraphReferences(graph: MotionEvidenceGraph): void {
  const trackIds = new Set(graph.tracks.map((track) => track.id));
  const sceneIds = new Set(graph.scenes.map((scene) => scene.id));
  for (let i = graph.triggers.length - 1; i >= 0; i--) {
    const trigger = graph.triggers[i]!;
    if (!sceneIds.has(trigger.sceneId)) {
      graph.triggers.splice(i, 1);
      continue;
    }
    trigger.trackIds = trigger.trackIds.filter((id) => trackIds.has(id));
  }
  const triggerIds = new Set(graph.triggers.map((trigger) => trigger.id));
  for (const scene of graph.scenes) {
    scene.triggerIds = scene.triggerIds.filter((id) => triggerIds.has(id));
    scene.trackIds = scene.trackIds.filter((id) => trackIds.has(id));
  }
  for (const timeline of graph.timelines) {
    timeline.triggerIds = timeline.triggerIds.filter((id) => triggerIds.has(id));
  }
  for (let i = graph.timelines.length - 1; i >= 0; i--) {
    if (graph.timelines[i]!.triggerIds.length === 0) graph.timelines.splice(i, 1);
  }
  const timelineIds = new Set(graph.timelines.map((timeline) => timeline.id));
  for (const track of graph.tracks) {
    if (track.timelineId && !timelineIds.has(track.timelineId)) delete track.timelineId;
  }
  for (const trigger of graph.triggers) {
    if (trigger.timelineId && !timelineIds.has(trigger.timelineId)) delete trigger.timelineId;
  }
}

export function trimGraphPayload(graph: MotionEvidenceGraph, maxPayload: number): void {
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
  const originalKeyframes = new Map(
    channels.map((channel) => [channel, channel.keyframes.slice()] as const),
  );
  while (keyframeCap > 0 && over()) {
    keyframeCap--;
    for (const channel of channels) {
      if (channel.keyframes.length > keyframeCap) {
        channel.keyframes = sampleEndpointPreserving(
          originalKeyframes.get(channel) ?? channel.keyframes,
          keyframeCap,
        );
      }
    }
  }

  let channelCap = 0;
  for (const track of graph.tracks) channelCap = Math.max(channelCap, track.channels.length);
  for (const interaction of graph.interactions) {
    channelCap = Math.max(channelCap, interaction.channels.length);
  }
  const originalTrackChannels = new Map(
    graph.tracks.map((track) => [track, track.channels.slice()] as const),
  );
  const originalInteractionChannels = new Map(
    graph.interactions.map((interaction) => [interaction, interaction.channels.slice()] as const),
  );
  while (channelCap > 0 && over()) {
    channelCap--;
    for (const track of graph.tracks) {
      if (track.channels.length > channelCap) {
        track.channels = sampleEndpointPreserving(
          originalTrackChannels.get(track) ?? track.channels,
          channelCap,
        );
      }
    }
    for (const interaction of graph.interactions) {
      if (interaction.channels.length > channelCap) {
        interaction.channels = sampleEndpointPreserving(
          originalInteractionChannels.get(interaction) ?? interaction.channels,
          channelCap,
        );
      }
    }
  }

  let frameCap = 0;
  for (const visualTrack of graph.visualTracks) {
    frameCap = Math.max(frameCap, visualTrack.frames.length);
  }
  const originalFrames = new Map(
    graph.visualTracks.map((track) => [track, track.frames.slice()] as const),
  );
  while (frameCap > 0 && over()) {
    frameCap--;
    for (const visualTrack of graph.visualTracks) {
      if (visualTrack.frames.length > frameCap) {
        visualTrack.frames = sampleEndpointPreserving(
          originalFrames.get(visualTrack) ?? visualTrack.frames,
          frameCap,
        );
      }
    }
  }

  let sampleCap = 0;
  for (const textAnimation of graph.textAnimations) {
    sampleCap = Math.max(sampleCap, textAnimation.samples.length);
  }
  const originalSamples = new Map(
    graph.textAnimations.map((animation) => [animation, animation.samples.slice()] as const),
  );
  while (sampleCap > 0 && over()) {
    sampleCap--;
    for (const textAnimation of graph.textAnimations) {
      if (textAnimation.samples.length > sampleCap) {
        textAnimation.samples = sampleEndpointPreserving(
          originalSamples.get(textAnimation) ?? textAnimation.samples,
          sampleCap,
        );
      }
    }
  }

  let stateCap = 0;
  for (const interaction of graph.interactions) {
    stateCap = Math.max(stateCap, interaction.states.length);
  }
  const originalStates = new Map(
    graph.interactions.map((interaction) => [interaction, interaction.states.slice()] as const),
  );
  while (stateCap > 0 && over()) {
    stateCap--;
    for (const interaction of graph.interactions) {
      if (interaction.states.length > stateCap) {
        interaction.states = sampleEndpointPreserving(
          originalStates.get(interaction) ?? interaction.states,
          stateCap,
        );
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
  const originalSnapPoints = new Map(
    snaps.map((snap) => [snap, snap.points.slice()] as const),
  );
  while (snapCap > 0 && over()) {
    snapCap = Math.floor(snapCap / 2);
    for (const snap of snaps) {
      if (snap.points.length > snapCap) {
        snap.points = sampleEndpointPreserving(
          originalSnapPoints.get(snap) ?? snap.points,
          snapCap,
        );
      }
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

  const collectionEntries: { get: () => unknown[]; set: (value: unknown[]) => void }[] = [
    { get: () => graph.variants, set: (value) => { graph.variants = value as MotionVariant[]; } },
    { get: () => graph.visualTracks, set: (value) => { graph.visualTracks = value as MotionVisualTrack[]; } },
    { get: () => graph.textAnimations, set: (value) => { graph.textAnimations = value as MotionTextAnimation[]; } },
    { get: () => graph.interactions, set: (value) => { graph.interactions = value as MotionInteraction[]; } },
    { get: () => graph.timelines, set: (value) => { graph.timelines = value as MotionTimelineGroup[]; } },
    { get: () => graph.tracks, set: (value) => { graph.tracks = value as MotionTrackEvidence[]; } },
    { get: () => graph.triggers, set: (value) => { graph.triggers = value as MotionTriggerEvidence[]; } },
    { get: () => graph.scenes, set: (value) => { graph.scenes = value as MotionScene[]; } },
  ];
  let guard = 0;
  while (over() && guard++ < 500) {
    const anyAboveTwo = collectionEntries.some((entry) => entry.get().length > 2);
    const threshold = anyAboveTwo ? 2 : 1;
    let changed = false;
    for (const entry of collectionEntries) {
      const items = entry.get();
      if (items.length > threshold) {
        const length = items.length;
        const cap = Math.min(length - 1, Math.max(2, Math.floor(length / 2)));
        entry.set(sampleEndpointPreserving(items, cap));
        changed = true;
      }
    }
    if (changed) {
      pruneGraphReferences(graph);
      continue;
    }
    // Last resort for oversized single entries: drop trailing collections.
    for (const entry of collectionEntries) {
      const items = entry.get();
      if (items.length > 0) {
        items.pop();
        changed = true;
        pruneGraphReferences(graph);
        break;
      }
    }
    if (!changed) break;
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
  const warningSet = new Set<string>();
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
  const addWarning = (message: string): void => {
    const clean = redactMotionText(message, MOTION_EVIDENCE_LIMITS.maxFreeTextChars);
    if (!clean || warningSet.has(clean) || warnings.length >= MAX_WARNINGS) return;
    warningSet.add(clean);
    warnings.push(clean);
  };
  const addLimitation = (message: string): void => {
    const clean = redactMotionText(message, MOTION_EVIDENCE_LIMITS.maxFreeTextChars);
    if (clean && !limitations.includes(clean)) limitations.push(clean);
  };
  const markTruncated = (message: string): void => {
    truncated = true;
    addGap("budget-truncated");
    const clean = redactMotionText(message, MOTION_EVIDENCE_LIMITS.maxFreeTextChars);
    if (clean && !limitations.includes(clean)) limitations.push(clean);
    addWarning(clean);
  };
  const ctx: NormCtx = { addWarning, markTruncated };

  if (!isObject(raw)) {
    addWarning("motion evidence input is not an object; using empty graph");
  } else if (source.version !== MOTION_EVIDENCE_VERSION) {
    const versionText = redactMotionLabel(source.version, 20) || "unknown";
    addWarning(
      `motion evidence version ${versionText} is unsupported; using version ${MOTION_EVIDENCE_VERSION}`,
    );
  }

  for (const code of normalizeGaps(source.gaps, ctx)) addGap(code);

  const maxLimitations = MOTION_EVIDENCE_LIMITS.maxLimitations;
  const rawLimitations = Array.isArray(source.limitations) ? source.limitations : [];
  for (let i = 0; i < rawLimitations.length && i < maxLimitations; i++) {
    const item = rawLimitations[i];
    if (typeof item !== "string") continue;
    const clean = redactTextField(
      item,
      MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
      "limitation",
      ctx,
    );
    if (clean) addLimitation(clean);
  }
  if (rawLimitations.length > maxLimitations) {
    markTruncated(`limitations capped at ${maxLimitations}`);
  }
  if (source.truncated === true) {
    truncated = true;
    addGap("budget-truncated");
    if (limitations.length === 0) {
      const marker = redactMotionText(
        "motion evidence input was marked truncated",
        MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
      );
      if (marker) {
        addLimitation(marker);
        addWarning(marker);
      }
    }
  }

  const scenes = normalizeCollection(
    source.scenes,
    MOTION_EVIDENCE_LIMITS.maxScenes,
    "scenes",
    ctx,
    (row) => normalizeScene(row, ctx),
  );
  const triggers = normalizeCollection(
    source.triggers,
    MOTION_EVIDENCE_LIMITS.maxTriggers,
    "triggers",
    ctx,
    (row) => normalizeTrigger(row, ctx),
  );
  const tracks = normalizeCollection(
    source.tracks,
    MOTION_EVIDENCE_LIMITS.maxTracks,
    "tracks",
    ctx,
    (row) => normalizeTrack(row, ctx),
  );
  const timelines = normalizeCollection(
    source.timelines,
    MOTION_EVIDENCE_LIMITS.maxTimelines,
    "timelines",
    ctx,
    (row) => normalizeTimeline(row, ctx),
  );
  const interactions = normalizeCollection(
    source.interactions,
    MOTION_EVIDENCE_LIMITS.maxInteractions,
    "interactions",
    ctx,
    (row) => normalizeInteraction(row, ctx),
  );
  const textAnimations = normalizeCollection(
    source.textAnimations,
    MOTION_EVIDENCE_LIMITS.maxTextAnimations,
    "textAnimations",
    ctx,
    (row) => normalizeTextAnimation(row, ctx),
  );
  const visualTracks = normalizeCollection(
    source.visualTracks,
    MOTION_EVIDENCE_LIMITS.maxVisualTracks,
    "visualTracks",
    ctx,
    (row) => normalizeVisualTrack(row, ctx),
  );
  const variants = normalizeCollection(
    source.variants,
    MAX_VARIANTS,
    "variants",
    ctx,
    (row) => normalizeVariant(row, ctx),
  );

  if (truncated) addGap("budget-truncated");
  let finalLimitations = limitations;
  if (finalLimitations.length > maxLimitations) {
    truncated = true;
    addGap("budget-truncated");
    const capMessage = redactMotionText(
      `motion evidence limitations capped at ${maxLimitations}; additional entries omitted`,
      MOTION_EVIDENCE_LIMITS.maxFreeTextChars,
    );
    if (capMessage) addWarning(capMessage);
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
    if (payloadMessage) addWarning(payloadMessage);
    trimGraphPayload(graph, maxPayload);
  }

  return { graph, warnings };
}
