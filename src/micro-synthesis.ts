// Pure, deterministic synthesis of captured micro-interaction evidence into
// runnable CSS, WAAPI or GSAP snippets. Captured selectors/styles are
// untrusted; redact first, then validate/escape. Never touches the DOM.

import {
  MOTION_EVIDENCE_LIMITS,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
  type MotionEasingEvidence,
  type MotionGapCode,
  type MotionInteraction,
  type MotionTiming,
} from "./motion-evidence.js";
import {
  gsapEaseFromEvidence,
  jsString,
  stylesToGsapVars,
  type GsapScalar,
  type GsapVars,
} from "./motion-synthesis.js";
import { MOTION_CURVE_LIMITS } from "./motion-curves.js";

export type MicroSynthesisTarget = "css" | "waapi" | "gsap";

export interface MicroSynthesisOutput {
  target: MicroSynthesisTarget;
  css: string;
  js: string;
  warnings: string[];
  gaps: MotionGapCode[];
}

const MAX_SELECTOR = MOTION_EVIDENCE_LIMITS.maxSelectorChars;
const MAX_VALUE = MOTION_EVIDENCE_LIMITS.maxValueChars;
const MAX_LABEL = MOTION_EVIDENCE_LIMITS.maxLabelChars;
const MAX_WARNINGS = MOTION_EVIDENCE_LIMITS.maxLimitations;
const MAX_PROPS = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
const MAX_STATE_SCAN = MAX_PROPS * 4;
const MAX_INPUT_STATES = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
const MAX_CHANNELS_SCAN = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
const MAX_REDUCED_SELECTORS = MOTION_EVIDENCE_LIMITS.maxInteractions * 2;
const MAX_DURATION_MS = 1_000_000;
const MAX_DELAY_MS = 1_000_000;
const MAX_ITERATIONS = 1_000_000;
const MAX_INDENT = 40;
const SAFE_CSS_PROP_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const SAFE_ATTR_RE = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const SAFE_MUTABLE_ATTR_RE = /^(?:class|hidden|open|disabled|checked|selected|readonly|required|multiple|role|tabindex|inert|aria-[a-z0-9-]+|data-[a-z0-9-]+)$/;
const SAFE_JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SAFE_WAAPI_KEY_RE = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|--[A-Za-z0-9_-]+)$/;
const SAFE_VIEW_TRANSITION_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const NUM_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const CSS_EASE_KEYWORD_RE = /^(?:linear|ease|ease-in|ease-out|ease-in-out|step-start|step-end)$/i;
const CSS_EASE_FN_RE = /^(cubic-bezier|steps|linear)\(([^()]*)\)$/i;
const GSAP_EASE_RE = /^(?:power[1-4]?|sine|expo|circ|back|elastic|bounce)\.(?:in|out|inOut)(?:\([^()]*\))?$/;
const GSAP_RESERVED_EXACT = new Set([
  "ease",
  "duration",
  "delay",
  "stagger",
  "immediaterender",
  "callbackscope",
  "overwrite",
  "paused",
  "reversed",
  "data",
  "defaults",
  "inherit",
  "keyframes",
  "timeline",
  "scrolltrigger",
  "runbackwards",
  "startat",
  "lazy",
  "scrub",
  "snap",
  "repeat",
  "repeatdelay",
  "repeatrefresh",
  "yoyo",
  "yoyoease",
]);
const TRANSFORM_SUBPROP: Record<string, { key: string; fn: string; unit: string }> = {
  "transform.x": { key: "x", fn: "translateX", unit: "px" },
  "transform.y": { key: "y", fn: "translateY", unit: "px" },
  "transform.z": { key: "z", fn: "translateZ", unit: "px" },
  "transform.scaleX": { key: "scaleX", fn: "scaleX", unit: "" },
  "transform.scaleY": { key: "scaleY", fn: "scaleY", unit: "" },
  "transform.scale": { key: "scale", fn: "scale", unit: "" },
  "transform.rotate": { key: "rotate", fn: "rotate", unit: "deg" },
  "transform.rotation": { key: "rotate", fn: "rotate", unit: "deg" },
  "transform.skewX": { key: "skewX", fn: "skewX", unit: "deg" },
  "transform.skewY": { key: "skewY", fn: "skewY", unit: "deg" },
};
const TRANSFORM_PART_ORDER = ["x", "y", "z", "scaleX", "scaleY", "scale", "rotate", "skewX", "skewY"];
const GSAP_TRANSFORM_KEYS: Record<string, string> = {
  x: "x",
  y: "y",
  z: "z",
  scaleX: "scaleX",
  scaleY: "scaleY",
  scale: "scale",
  rotate: "rotation",
  skewX: "skewX",
  skewY: "skewY",
};

const roundNumber = (value: number, digits = 4): number => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
};

const clampMs = (value: unknown, col?: SynthesisCollector): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (value > MAX_DURATION_MS) {
    col?.addGap("budget-truncated");
    col?.warn("duration exceeded cap; clamped");
    return MAX_DURATION_MS;
  }
  return roundNumber(value, 2);
};

const clampDelayMs = (value: unknown, col?: SynthesisCollector): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  if (value > MAX_DELAY_MS) {
    col?.addGap("budget-truncated");
    col?.warn("delay exceeded cap; clamped");
    return MAX_DELAY_MS;
  }
  return roundNumber(value, 2);
};

const clampStaggerMs = (value: unknown, col?: SynthesisCollector): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  if (value > MAX_DURATION_MS) {
    col?.addGap("budget-truncated");
    col?.warn("stagger exceeded cap; clamped");
    return MAX_DURATION_MS;
  }
  return roundNumber(value, 2);
};

const formatMs = (ms: number): string => `${roundNumber(ms, 2)}ms`;
const seconds = (ms: number | null): number => (ms === null ? 0 : roundNumber(ms / 1000, 4));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface SynthesisCollector {
  warnings: string[];
  gaps: MotionGapCode[];
  addGap(code: MotionGapCode): void;
  warn(message: string): void;
}

const createCollector = (): SynthesisCollector => {
  const warnings: string[] = [];
  const gaps: MotionGapCode[] = [];
  return {
    warnings,
    gaps,
    addGap(code) {
      if (!gaps.includes(code)) gaps.push(code);
    },
    warn(message) {
      if (warnings.length >= MAX_WARNINGS) return;
      if (typeof message === "string" && message && !warnings.includes(message)) warnings.push(message);
    },
  };
};

const isReservedGsapKey = (key: string): boolean => {
  if (typeof key !== "string" || !key) return false;
  if (/^on[A-Z]/.test(key) || key.toLowerCase() === "on") return true;
  const lower = key.toLowerCase();
  if (GSAP_RESERVED_EXACT.has(lower)) return true;
  return (
    lower.startsWith("repeat") ||
    lower.startsWith("yoyo") ||
    lower.startsWith("stagger")
  );
};

const parseNumericValue = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (NUM_TOKEN_RE.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
  }
  return null;
};

const MAX_GSAP_NUMERIC = 1e9;

const hasOutOfRangeNumeric = (raw: unknown): boolean => {
  if (typeof raw !== "string") return false;
  const matches = raw.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi);
  if (!matches) return false;
  for (const token of matches) {
    const value = Number(token);
    if (Number.isFinite(value) && Math.abs(value) > MAX_GSAP_NUMERIC) return true;
  }
  return false;
};

// ---------------------------------------------------------------------------
// Selectors and state helpers
// ---------------------------------------------------------------------------

const consumeCssEscape = (value: string, start: number): { next: number } | null => {
  if (start + 1 >= value.length) return null;
  let i = start + 1;
  const first = value.charAt(i);
  if (first === "\n" || first === "\r" || first === "\f") return null;
  if (/^[0-9a-fA-F]$/.test(first)) {
    let hex = "";
    while (i < value.length && hex.length < 6 && /^[0-9a-fA-F]$/.test(value.charAt(i))) {
      hex += value.charAt(i);
      i++;
    }
    if (i < value.length && /\s/.test(value.charAt(i))) i++;
    const code = parseInt(hex, 16);
    if (!Number.isFinite(code) || code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      return null;
    }
    const decoded = String.fromCodePoint(code);
    if (/[{;}@<>\\"'`\u0000-\u001f\u007f\u2028\u2029]/.test(decoded)) return null;
    return { next: i };
  }
  const code = first.codePointAt(0) ?? 0;
  if (code < 0x20 || code === 0x7f || /\s/.test(first)) return null;
  if (/[{;}@<>\\"']/.test(first)) return null;
  return { next: i + 1 };
};

const hasBalancedSyntax = (
  value: string,
  allowAttributeQuotes: boolean,
  allowEscapes = false,
): boolean => {
  let quote = "";
  let bracketDepth = 0;
  const stack: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch === "\\") {
      if (!allowEscapes) return false;
      const escaped = consumeCssEscape(value, i);
      if (!escaped) return false;
      i = escaped.next - 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (!allowAttributeQuotes || bracketDepth <= 0) return false;
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[") {
      if (ch === "[") bracketDepth++;
      stack.push(ch);
      continue;
    }
    if (ch === ")" || ch === "]") {
      const expected = ch === ")" ? "(" : "[";
      if (stack.pop() !== expected) return false;
      if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
  }
  return quote === "" && stack.length === 0 && bracketDepth === 0;
};

const sanitizeSelector = (raw: unknown, max: number = MAX_SELECTOR): string | null => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const redacted = redactMotionLabel(trimmed, max);
  if (!redacted) return null;
  if (/[\u2028\u2029\r\n\f]/.test(redacted)) return null;
  const cleaned = redacted
    .replace(/[\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > max) return null;
  if (/[{};@<!]/.test(cleaned)) return null;
  if (/\/\*|\*\//.test(cleaned)) return null;
  if (/url\s*\(/i.test(cleaned)) return null;
  if (!hasBalancedSyntax(cleaned, true, true)) return null;
  return cleaned;
};

const isSafeMutableAttr = (name: unknown): name is string => {
  if (typeof name !== "string") return false;
  if (!name || name.length > MAX_LABEL) return false;
  const lower = name.toLowerCase();
  if (lower.includes(":") || lower.includes(".")) return false;
  if (lower.startsWith("on")) return false;
  return SAFE_MUTABLE_ATTR_RE.test(lower);
};

const sanitizeAttrValue = (raw: string): string =>
  redactMotionText(raw, MAX_VALUE)
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();

interface AttrChange {
  name: string;
  rest: string | undefined;
  settled: string | undefined;
}

interface AttrDiff {
  changes: AttrChange[];
  dropped: number;
  truncated: boolean;
}

const buildAttrDiff = (
  restAttrs: Record<string, string>,
  settledAttrs: Record<string, string>,
  col: SynthesisCollector,
): AttrDiff => {
  const keys = Array.from(new Set([...Object.keys(restAttrs), ...Object.keys(settledAttrs)])).sort();
  const changes: AttrChange[] = [];
  let dropped = 0;
  let truncated = keys.length > MAX_STATE_SCAN;
  for (const key of keys.slice(0, MAX_STATE_SCAN)) {
    const rawRest = restAttrs[key];
    const rawSettled = settledAttrs[key];
    if (rawRest === rawSettled) continue;
    if (rawRest === undefined && rawSettled === undefined) continue;
    if (!isSafeMutableAttr(key)) {
      dropped++;
      continue;
    }
    const name = key.toLowerCase();
    const restValue = rawRest === undefined ? undefined : sanitizeAttrValue(rawRest);
    const settledValue = rawSettled === undefined ? undefined : sanitizeAttrValue(rawSettled);
    if (restValue === settledValue) continue;
    if (changes.some((entry) => entry.name === name)) continue;
    if (changes.length >= MAX_PROPS) {
      truncated = true;
      continue;
    }
    changes.push({ name, rest: restValue, settled: settledValue });
  }
  if (dropped > 0) {
    col.addGap("unsupported-css");
    col.warn("unsafe DOM attribute dropped");
  }
  if (truncated) {
    col.addGap("budget-truncated");
    col.warn("attribute state cap reached; extra attributes dropped");
  }
  return { changes, dropped, truncated };
};

const sanitizePseudo = (raw: unknown): string => (raw === "::before" || raw === "::after" ? raw : "");

const selectorListLength = (raw: unknown): number => {
  if (typeof raw !== "string") return 0;
  const selector = raw.trim();
  if (!selector) return 0;
  let count = 1;
  let quote = "";
  let bracket = 0;
  let paren = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector.charAt(i);
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "," && bracket === 0 && paren === 0) count++;
  }
  return count;
};

const normalizeCssProp = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  let key = raw.trim();
  if (!key || key.length > 80) return null;
  if (/^[A-Za-z][A-Za-z0-9]*$/.test(key) && /[A-Z]/.test(key)) {
    key = key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  }
  if (!SAFE_CSS_PROP_RE.test(key)) return null;
  return key;
};

const sanitizeCssValue = (raw: unknown, max: number = MAX_VALUE): string | null => {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (typeof raw === "number" && Number.isFinite(raw)) text = String(raw);
  else return null;
  if (!text.trim()) return null;
  let value = redactMotionStyle(text, max);
  value = value
    .replace(/\u0000/g, "")
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  if (!value) return null;
  if (value.length > max) value = value.slice(0, max).trim();
  if (!value) return null;
  if (/url\s*\(/i.test(value)) return null;
  if (/[;{}!]/.test(value)) return null;
  if (/[\\"'<>]/.test(value)) return null;
  if (/(?:expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import)/i.test(value)) return null;
  if (!hasBalancedSyntax(value, false)) return null;
  return value;
};

const sanitizeToggleAttrValue = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const redacted = redactMotionText(raw, MAX_LABEL)
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  if (!redacted || redacted.length > 64) return null;
  if (!/^[A-Za-z0-9_ -]+$/.test(redacted)) return null;
  return redacted;
};

const sanitizeClassToken = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const redacted = redactMotionText(raw, MAX_LABEL).trim();
  if (!redacted || redacted.length > 64) return null;
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(redacted)) return null;
  return redacted;
};

const classTokens = (raw: unknown): string[] => {
  if (typeof raw !== "string") return [];
  return raw
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
};

const detectToggleSelector = (
  restAttrs: Record<string, string>,
  settledAttrs: Record<string, string>,
): string | null => {
  const flagAttrs = ["aria-expanded", "aria-pressed", "aria-checked", "aria-selected"];
  for (const name of flagAttrs) {
    const settled = typeof settledAttrs[name] === "string" ? settledAttrs[name]!.trim().toLowerCase() : "";
    const rest = typeof restAttrs[name] === "string" ? restAttrs[name]!.trim().toLowerCase() : "";
    if (settled === "true" && rest !== "true") return `[${name}="true"]`;
  }
  const settledState = settledAttrs["data-state"];
  const restState = restAttrs["data-state"];
  if (typeof settledState === "string" && settledState !== restState && settledState.trim()) {
    const value = sanitizeToggleAttrValue(settledState);
    if (value) return `[data-state="${value}"]`;
  }
  const restHidden = restAttrs["hidden"];
  const settledHidden = settledAttrs["hidden"];
  const hasSettledHidden = typeof settledHidden === "string" && settledHidden.toLowerCase() !== "false";
  const hadRestHidden = typeof restHidden === "string" && restHidden.toLowerCase() !== "false";
  if (hasSettledHidden && !hadRestHidden) return "[hidden]";
  const restClasses = new Set(classTokens(restAttrs["class"]));
  const added = classTokens(settledAttrs["class"]).filter((token) => !restClasses.has(token));
  for (const token of added) {
    const safe = sanitizeClassToken(token);
    if (safe) return `.${safe}`;
  }
  return null;
};

const buildStateSelector = (
  triggerSelector: string,
  targetSelector: string,
  suffix: string,
  pseudo: string,
): string => {
  if (targetSelector === triggerSelector) return `${triggerSelector}${suffix}${pseudo}`;
  for (const combinator of [" ", ">", "+", "~"]) {
    if (targetSelector.startsWith(triggerSelector + combinator)) {
      return `${triggerSelector}${suffix}${targetSelector.slice(triggerSelector.length)}${pseudo}`;
    }
  }
  return `${triggerSelector}${suffix} ${targetSelector}${pseudo}`;
};

// ---------------------------------------------------------------------------
// State parsing and style diffing
// ---------------------------------------------------------------------------

interface NormalizedState {
  name: string;
  styles: Record<string, string>;
  attrs: Record<string, string>;
}

const normalizeStateRecord = (raw: unknown): { record: Record<string, string>; truncated: boolean } => {
  const record: Record<string, string> = {};
  let truncated = false;
  if (!isRecord(raw)) return { record, truncated };
  const keys = Object.keys(raw);
  if (keys.length > MAX_STATE_SCAN) truncated = true;
  for (const key of keys.slice(0, MAX_STATE_SCAN)) {
    if (!key) continue;
    const value = raw[key];
    if (typeof value === "string") record[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) record[key] = String(value);
  }
  return { record, truncated };
};

const stateSignature = (state: NormalizedState): string => {
  const styles = Object.keys(state.styles)
    .sort()
    .map((key) => `${key}\u0002${state.styles[key] ?? ""}`)
    .join("\u0001");
  const attrs = Object.keys(state.attrs)
    .sort()
    .map((key) => `${key}\u0002${state.attrs[key] ?? ""}`)
    .join("\u0001");
  return `${styles}\u0003${attrs}`;
};

interface ExtractedInteraction {
  rest: NormalizedState;
  settled: NormalizedState;
  distinctStates: number;
  isSimpleTwoState: boolean;
  sourceTruncated: boolean;
}

const extractInteraction = (interaction: MotionInteraction): ExtractedInteraction | null => {
  if (!interaction || typeof interaction !== "object") return null;
  const rawStates = (interaction as unknown as { states?: unknown }).states;
  if (!Array.isArray(rawStates) || rawStates.length < 2) return null;
  const states: NormalizedState[] = [];
  let sourceTruncated = rawStates.length > MAX_INPUT_STATES;
  for (const raw of rawStates.slice(0, MAX_INPUT_STATES)) {
    if (!isRecord(raw)) continue;
    const hasStyles = isRecord(raw.styles);
    const hasAttrs = isRecord(raw.attrs);
    if (!hasStyles && !hasAttrs) continue;
    const styles = normalizeStateRecord(raw.styles);
    const attrs = normalizeStateRecord(raw.attrs);
    if (styles.truncated || attrs.truncated) sourceTruncated = true;
    states.push({
      name: typeof raw.name === "string" ? raw.name : "",
      styles: styles.record,
      attrs: attrs.record,
    });
  }
  if (states.length < 2) return null;
  const rest = states.find((state) => state.name === "rest") ?? states[0]!;
  let settled: NormalizedState | undefined;
  for (let i = states.length - 1; i >= 0; i--) {
    if (states[i]!.name === "settled") {
      settled = states[i];
      break;
    }
  }
  if (!settled) settled = states[states.length - 1]!;
  const restSig = stateSignature(rest);
  const settledSig = stateSignature(settled);
  if (restSig === settledSig) return null;
  const signatures = new Set<string>();
  for (const state of states) signatures.add(stateSignature(state));
  if (signatures.size < 2) return null;
  const isSimpleTwoState = Array.from(signatures).every((sig) => sig === restSig || sig === settledSig);
  return {
    rest,
    settled,
    distinctStates: signatures.size,
    isSimpleTwoState,
    sourceTruncated,
  };
};

interface CssDecl {
  prop: string;
  value: string;
}

interface DiffProp {
  prop: string;
  restValue: string | undefined;
  settledValue: string | undefined;
}

interface StyleDiff {
  props: DiffProp[];
  restDecls: CssDecl[];
  settledDecls: CssDecl[];
  animatableProps: string[];
  dropped: number;
  truncated: boolean;
}

const buildStyleDiff = (
  rest: NormalizedState,
  settled: NormalizedState,
  col: SynthesisCollector,
): StyleDiff => {
  const keys = Array.from(new Set([...Object.keys(rest.styles), ...Object.keys(settled.styles)])).sort();
  const byProp = new Map<string, DiffProp>();
  let dropped = 0;
  let truncated = keys.length > MAX_STATE_SCAN;
  for (const key of keys.slice(0, MAX_STATE_SCAN)) {
    const rawRest = rest.styles[key];
    const rawSettled = settled.styles[key];
    if (rawRest === rawSettled) continue;
    if (rawRest === undefined && rawSettled === undefined) continue;
    const prop = normalizeCssProp(key);
    if (!prop) {
      dropped++;
      continue;
    }
    let restValue: string | undefined;
    let settledValue: string | undefined;
    if (typeof rawRest === "string" && rawRest.trim()) {
      const safe = sanitizeCssValue(rawRest);
      if (safe === null) dropped++;
      else restValue = safe;
    }
    if (typeof rawSettled === "string" && rawSettled.trim()) {
      const safe = sanitizeCssValue(rawSettled);
      if (safe === null) dropped++;
      else settledValue = safe;
    }
    if (restValue === undefined && settledValue === undefined) continue;
    if (restValue === settledValue) continue;
    if (byProp.has(prop)) continue;
    if (byProp.size >= MAX_PROPS) {
      truncated = true;
      continue;
    }
    byProp.set(prop, { prop, restValue, settledValue });
  }
  const props = Array.from(byProp.values());
  const restDecls: CssDecl[] = [];
  const settledDecls: CssDecl[] = [];
  const animatableProps: string[] = [];
  for (const entry of props) {
    if (entry.restValue !== undefined) restDecls.push({ prop: entry.prop, value: entry.restValue });
    if (entry.settledValue !== undefined) {
      settledDecls.push({ prop: entry.prop, value: entry.settledValue });
    } else if (entry.restValue !== undefined) {
      settledDecls.push({ prop: entry.prop, value: "revert" });
    }
    if (
      (entry.settledValue !== undefined || entry.restValue !== undefined) &&
      entry.prop !== "display" &&
      entry.prop !== "visibility"
    ) {
      animatableProps.push(entry.prop);
    }
  }
  if (dropped > 0) {
    col.addGap("unsupported-css");
    col.warn("unsupported CSS property/value dropped");
  }
  if (truncated) {
    col.addGap("budget-truncated");
    col.warn("style declaration cap reached; extra properties dropped");
  }
  return { props, restDecls, settledDecls, animatableProps, dropped, truncated };
};

const hasAnimatableStyleDiff = (rest: NormalizedState, settled: NormalizedState): boolean => {
  const keys = new Set([...Object.keys(rest.styles), ...Object.keys(settled.styles)]);
  for (const key of keys) {
    const rawRest = rest.styles[key];
    const rawSettled = settled.styles[key];
    if (rawRest === rawSettled) continue;
    const prop = normalizeCssProp(key);
    if (!prop || prop === "display" || prop === "visibility") continue;
    const restValue = typeof rawRest === "string" && rawRest.trim() ? sanitizeCssValue(rawRest) : undefined;
    const settledValue =
      typeof rawSettled === "string" && rawSettled.trim() ? sanitizeCssValue(rawSettled) : undefined;
    if (restValue === undefined && settledValue === undefined) continue;
    if (restValue === settledValue) continue;
    return true;
  }
  return false;
};

// ---------------------------------------------------------------------------
// Easing / timing resolution
// ---------------------------------------------------------------------------

const sanitizeCssEasing = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const cleaned = redactMotionStyle(raw, MAX_LABEL)
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 120) return null;
  if (/[;{}!\\"'<>]/.test(cleaned)) return null;
  if (/url\s*\(/i.test(cleaned)) return null;
  const compact = cleaned.replace(/\s+/g, " ");
  if (CSS_EASE_KEYWORD_RE.test(compact)) return compact.toLowerCase();
  const match = CSS_EASE_FN_RE.exec(compact);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const args = match[2]!.trim();
  if (!args || /[()]/.test(args)) return null;
  if (name === "cubic-bezier") {
    const parts = args.split(",").map((part) => part.trim());
    if (parts.length !== 4) return null;
    const nums = parts.map((part) => (NUM_TOKEN_RE.test(part) ? Number(part) : Number.NaN));
    if (!nums.every((num) => Number.isFinite(num))) return null;
    const x1 = nums[0]!;
    const x2 = nums[2]!;
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return null;
    return `cubic-bezier(${nums.map((num) => String(roundNumber(num, 4))).join(", ")})`;
  }
  if (name === "steps") {
    const parts = args.split(",").map((part) => part.trim());
    if (parts.length < 1 || parts.length > 2) return null;
    if (!/^[1-9]\d*$/.test(parts[0]!)) return null;
    if (parts.length === 2) {
      if (!/^(?:jump-start|jump-end|jump-none|jump-both|start|end)$/i.test(parts[1]!)) return null;
      return `steps(${parts[0]}, ${parts[1]!.toLowerCase()})`;
    }
    return `steps(${parts[0]})`;
  }
  // linear() easing: numeric/percentage stops only.
  const tokens = args.replace(/,/g, " ").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  for (const token of tokens) {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?$/i.test(token)) return null;
  }
  return `linear(${args.replace(/\s+/g, " ").trim()})`;
};

interface ResolvedEasing {
  value: string;
  unmeasured: boolean;
  approximated: boolean;
}

const easingText = (
  evidence: MotionEasingEvidence | null | undefined,
): { source: string; value: string } | null => {
  if (!evidence || typeof evidence !== "object") return null;
  const source = typeof evidence.source === "string" ? evidence.source : "unknown";
  if (source === "none") return { source, value: "none" };
  if (source !== "exact" && source !== "fitted") return null;
  const value =
    (typeof evidence.normalized === "string" && evidence.normalized.trim()) ||
    (typeof evidence.raw === "string" && evidence.raw.trim()) ||
    "";
  if (!value) return null;
  return { source, value };
};

const resolveCssEasing = (evidence: MotionEasingEvidence | null | undefined): ResolvedEasing => {
  const info = easingText(evidence);
  if (info && info.source === "none") return { value: "linear", unmeasured: false, approximated: false };
  if (!info) return { value: "linear", unmeasured: true, approximated: false };
  if (
    info.source === "fitted" &&
    typeof evidence?.fitError === "number" &&
    Number.isFinite(evidence.fitError) &&
    evidence.fitError > MOTION_CURVE_LIMITS.maxEasingFitRms
  ) {
    return { value: "linear", unmeasured: true, approximated: false };
  }
  const safe = sanitizeCssEasing(info.value);
  if (safe) return { value: safe, unmeasured: false, approximated: false };
  return { value: "linear", unmeasured: true, approximated: false };
};

const resolveGsapEasing = (evidence: MotionEasingEvidence | null | undefined): ResolvedEasing => {
  const info = easingText(evidence);
  if (!info) return { value: "none", unmeasured: true, approximated: false };
  if (info.source === "none") return { value: "none", unmeasured: false, approximated: false };
  const cssSafe = sanitizeCssEasing(info.value);
  const gsapToken = GSAP_EASE_RE.test(info.value.replace(/\s+/g, ""));
  if (!cssSafe && !gsapToken) return { value: "none", unmeasured: true, approximated: false };
  const rawFitError =
    typeof evidence?.fitError === "number" && Number.isFinite(evidence.fitError) ? evidence.fitError : 0;
  const fittedWithin = info.source !== "fitted" || rawFitError <= MOTION_CURVE_LIMITS.maxEasingFitRms;
  const result = gsapEaseFromEvidence({
    raw: info.value,
    normalized: cssSafe ?? info.value,
    source: info.source === "fitted" ? "fitted" : "exact",
    fitError: fittedWithin ? 0 : rawFitError,
  });
  const ease = typeof result?.ease === "string" && result.ease ? result.ease : "none";
  if (result.approximate) return { value: ease, unmeasured: true, approximated: true };
  return { value: ease, unmeasured: false, approximated: false };
};

interface TimingPlan {
  durationMs: number | null;
  delayMs: number;
  iterations: number | null;
  direction: string | null;
  fill: string;
  easing: string;
  durationUnmeasured: boolean;
  easingUnmeasured: boolean;
  easingApproximated: boolean;
}

const resolveTiming = (
  rawTiming: MotionTiming | null | undefined,
  col: SynthesisCollector,
  mode: "css" | "waapi" | "gsap",
): TimingPlan => {
  const timing = isRecord(rawTiming) ? (rawTiming as unknown as MotionTiming) : null;
  const durationMs = clampMs(timing?.durationMs, col);
  const durationUnmeasured = durationMs === null;
  if (durationUnmeasured) {
    col.addGap("unmeasured-duration");
    col.warn("duration unmeasured; emitting an instant state change");
  }
  const delayMs = clampDelayMs(timing?.delayMs, col);
  const easingEvidence = isRecord(timing?.easing) ? (timing.easing as unknown as MotionEasingEvidence) : null;
  const easing = mode === "gsap" ? resolveGsapEasing(easingEvidence) : resolveCssEasing(easingEvidence);
  if (easing.unmeasured) {
    col.addGap("unmeasured-easing");
    if (mode === "gsap" && easing.approximated) {
      col.warn(`easing approximated as ${easing.value}`);
    } else {
      col.warn("easing is uncertain or unsupported; using linear fallback");
    }
  }
  const rawIterations = timing?.iterations;
  let iterations: number | null = null;
  if (typeof rawIterations === "number" && Number.isFinite(rawIterations) && rawIterations > 0) {
    if (rawIterations > MAX_ITERATIONS) {
      col.addGap("budget-truncated");
      col.warn("iterations exceeded cap; clamped");
      iterations = MAX_ITERATIONS;
    } else {
      iterations = roundNumber(rawIterations, 4);
    }
  }
  const rawDirection = timing?.direction;
  const direction =
    typeof rawDirection === "string" &&
    /^(?:normal|reverse|alternate|alternate-reverse)$/i.test(rawDirection.trim())
      ? rawDirection.trim().toLowerCase()
      : null;
  const rawFill = timing?.fill;
  const fill =
    typeof rawFill === "string" && /^(?:none|forwards|backwards|both)$/i.test(rawFill.trim())
      ? rawFill.trim().toLowerCase()
      : "both";
  return {
    durationMs,
    delayMs,
    iterations,
    direction,
    fill,
    easing: easing.value,
    durationUnmeasured,
    easingUnmeasured: easing.unmeasured,
    easingApproximated: easing.approximated,
  };
};

const resolveReverseTiming = (
  interaction: MotionInteraction,
  forward: TimingPlan,
  col: SynthesisCollector,
  mode: "css" | "waapi" | "gsap",
): TimingPlan | null => {
  if (interaction.reverse !== true) return null;
  const raw = (interaction as unknown as { reverseTiming?: unknown }).reverseTiming;
  if (!isRecord(raw)) {
    if (raw !== undefined && raw !== null) {
      col.warn("reverse timing invalid; using forward timing");
    }
    return forward;
  }
  return resolveTiming(raw as unknown as MotionTiming, col, mode);
};

// ---------------------------------------------------------------------------
// Target selection
// ---------------------------------------------------------------------------

const hasComplexChannels = (interaction: MotionInteraction): boolean => {
  if (!Array.isArray(interaction.channels)) return false;
  for (const channel of interaction.channels.slice(0, MAX_CHANNELS_SCAN)) {
    if (!isRecord(channel)) continue;
    const property = typeof channel.property === "string" ? channel.property : "";
    if (/spring|elastic|bounce|oscillat|sequence/i.test(property)) return true;
    const keyframes = Array.isArray(channel.keyframes) ? channel.keyframes : [];
    let previousSign = 0;
    let previousValue: number | null = null;
    for (const kf of keyframes.slice(0, MAX_INPUT_STATES)) {
      if (!isRecord(kf)) continue;
      const value = parseNumericValue(kf.value);
      if (value === null) continue;
      if (previousValue !== null) {
        const delta = value - previousValue;
        if (delta !== 0) {
          const sign = delta > 0 ? 1 : -1;
          if (previousSign !== 0 && sign !== previousSign) return true;
          previousSign = sign;
        }
      }
      previousValue = value;
    }
  }
  return false;
};

const hasPositiveStagger = (timing: MotionTiming | null | undefined): boolean => {
  if (!isRecord(timing)) return false;
  const stagger = timing.staggerMs;
  return typeof stagger === "number" && Number.isFinite(stagger) && stagger > 0;
};

const cssStateRepresentable = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
): boolean => {
  const action = interaction.action;
  if (
    action === "hover" ||
    action === "focus-visible" ||
    action === "active" ||
    action === "press"
  ) {
    return true;
  }
  if (action === "click" || action === "toggle") {
    return detectToggleSelector(ex.rest.attrs, ex.settled.attrs) !== null;
  }
  return false;
};

const isWaapiEligible = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
): boolean => {
  const mechanism = interaction.mechanism;
  if (mechanism !== "waapi" && mechanism !== "js-raf" && mechanism !== "gsap-tween") return false;
  if (hasComplexChannels(interaction)) return false;
  if (!hasAnimatableStyleDiff(ex.rest, ex.settled)) return false;
  return true;
};

export function chooseMicroSynthesisTarget(interaction: MotionInteraction): MicroSynthesisTarget {
  try {
    const ex = extractInteraction(interaction);
    if (!ex) return "gsap";
    const mechanism = interaction.mechanism;
    if (mechanism === "view-transition") return "gsap";
    if (interaction.action === "pointer-path") return "gsap";
    if (
      selectorListLength(interaction.triggerSelector) > 1 ||
      selectorListLength(interaction.targetSelector) > 1
    ) {
      return "gsap";
    }
    if (hasPositiveStagger(interaction.timing)) return "gsap";
    const isCssMechanism = mechanism === "css-transition" || mechanism === "css-animation";
    if (!isCssMechanism && hasComplexChannels(interaction)) return "gsap";
    if (isCssMechanism) {
      if (hasAnimatableStyleDiff(ex.rest, ex.settled) && cssStateRepresentable(interaction, ex)) {
        return "css";
      }
      return "gsap";
    }
    if (isWaapiEligible(interaction, ex)) return "waapi";
    return "gsap";
  } catch {
    return "gsap";
  }
}

// ---------------------------------------------------------------------------
// Reduced motion CSS
// ---------------------------------------------------------------------------

export function renderMicroReducedMotionCss(interactions: MotionInteraction[]): string {
  try {
    if (!Array.isArray(interactions) || interactions.length === 0) return "";
    const selectors: string[] = [];
    const seen = new Set<string>();
    const add = (raw: unknown, pseudo = ""): void => {
      if (selectors.length >= MAX_REDUCED_SELECTORS) return;
      const safe = sanitizeSelector(raw);
      if (!safe) return;
      const full = pseudo ? `${safe}${pseudo}` : safe;
      if (seen.has(full)) return;
      seen.add(full);
      selectors.push(full);
    };
    for (const interaction of interactions.slice(0, MOTION_EVIDENCE_LIMITS.maxInteractions)) {
      if (!interaction || typeof interaction !== "object") continue;
      const pseudo = sanitizePseudo((interaction as { pseudo?: unknown }).pseudo);
      add((interaction as { triggerSelector?: unknown }).triggerSelector);
      add((interaction as { targetSelector?: unknown }).targetSelector, pseudo);
      if (selectors.length >= MAX_REDUCED_SELECTORS) break;
    }
    if (selectors.length === 0) return "";
    const lines: string[] = ["@media (prefers-reduced-motion: reduce) {"];
    for (const selector of selectors) {
      lines.push(`  ${selector} {`);
      lines.push("    transition: none !important;");
      lines.push("    animation: none !important;");
      lines.push("  }");
    }
    lines.push("}");
    return lines.join("\n");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Shared output formatting
// ---------------------------------------------------------------------------

const applyIndent = (text: string, indent: string): string => {
  if (!indent || !text) return text;
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? indent + line : line))
    .join("\n");
};

const resolveIndent = (raw: unknown): string => {
  if (typeof raw !== "string" || !raw || raw.length > MAX_INDENT) return "";
  return /^[ \t]+$/.test(raw) ? raw : "";
};

const formatTransition = (
  props: string[],
  durationMs: number,
  easing: string,
  delayMs: number,
): string => {
  const value = props
    .map((prop) => `${prop} ${formatMs(durationMs)} ${easing} ${formatMs(delayMs)}`)
    .join(", ");
  return `transition: ${value};`;
};

const buildGapComments = (
  diff: StyleDiff,
  forward: TimingPlan,
  reverse: TimingPlan | null,
  selectorRejected: boolean,
  prefix: "/*" | "//",
  extraNotes: string[] = [],
): string[] => {
  const out: string[] = [];
  const suffix = prefix === "/*" ? " */" : "";
  const add = (body: string): void => {
    const line = `${prefix} ${body}${suffix}`;
    if (!out.includes(line)) out.push(line);
  };
  if (diff.dropped > 0) add(`unsupported-css: ${diff.dropped} unsafe declaration(s) dropped`);
  if (diff.truncated) add("budget-truncated: declaration cap reached");
  if (forward.durationUnmeasured || reverse?.durationUnmeasured) {
    add("unmeasured-duration: instant state change; no duration fabricated");
  }
  if (forward.easingUnmeasured) {
    add(
      forward.easingApproximated
        ? `unmeasured-easing: approximated as ${forward.easing}`
        : "unmeasured-easing: linear fallback",
    );
  }
  if (reverse && reverse !== forward && reverse.easingUnmeasured) {
    add(
      reverse.easingApproximated
        ? `unmeasured-easing: reverse approximated as ${reverse.easing}`
        : "unmeasured-easing: reverse linear fallback",
    );
  }
  if (selectorRejected) add("interaction-unreachable: unsafe or non-representable selector rejected");
  for (const note of extraNotes) {
    if (typeof note === "string" && note) add(note);
  }
  return out;
};

const wrapIife = (indent: string, bodyLines: string[]): string => {
  const lines: string[] = ["(() => {", "  try {"];
  for (const line of bodyLines) lines.push(line.length > 0 ? `    ${line}` : "");
  lines.push("  } catch (e) {}");
  lines.push("})();");
  return applyIndent(lines.join("\n"), indent);
};

const noopJs = (indent: string, comments: string[]): string =>
  wrapIife(indent, comments.length > 0 ? comments : ["// nothing to synthesize"]);

const formatStringObject = (obj: Record<string, string>): string => {
  const keys = Object.keys(obj);
  if (keys.length === 0) return "{}";
  return `{ ${keys.map((key) => `${jsString(key)}: ${jsString(obj[key] as string)}`).join(", ")} }`;
};

const formatNullableStringObject = (obj: Record<string, string | null>): string => {
  const keys = Object.keys(obj);
  if (keys.length === 0) return "{}";
  return `{ ${keys
    .map((key) => `${jsString(key)}: ${obj[key] === null ? "null" : jsString(obj[key] as string)}`)
    .join(", ")} }`;
};

const formatScalar = (value: GsapScalar): string => {
  if (typeof value === "number") {
    return String(roundNumber(Math.max(-1e9, Math.min(1e9, value)), 4));
  }
  return jsString(value);
};

const formatGsapVarsParts = (vars: GsapVars, allowControlKeys = false): string[] => {
  const parts: string[] = [];
  for (const key of Object.keys(vars)) {
    const rawValue = vars[key];
    if (rawValue === undefined) continue;
    if (!allowControlKeys && isReservedGsapKey(key)) continue;
    const formattedKey = SAFE_JS_IDENT_RE.test(key) ? key : jsString(key);
    if (typeof rawValue === "number" || typeof rawValue === "string") {
      if (typeof rawValue === "number" && !Number.isFinite(rawValue)) continue;
      parts.push(`${formattedKey}: ${formatScalar(rawValue)}`);
    } else if (isRecord(rawValue)) {
      const nested: string[] = [];
      for (const nestedKey of Object.keys(rawValue)) {
        const nestedValue = rawValue[nestedKey];
        if (typeof nestedValue === "number" && !Number.isFinite(nestedValue)) continue;
        if (typeof nestedValue === "number" || typeof nestedValue === "string") {
          const keyText = SAFE_JS_IDENT_RE.test(nestedKey) ? nestedKey : jsString(nestedKey);
          nested.push(`${keyText}: ${formatScalar(nestedValue)}`);
        }
      }
      if (nested.length > 0) parts.push(`${formattedKey}: { ${nested.join(", ")} }`);
    }
  }
  return parts;
};

const formatGsapVars = (vars: GsapVars): string => {
  const parts = formatGsapVarsParts(vars, false);
  return parts.length > 0 ? `{ ${parts.join(", ")} }` : "{}";
};

interface GsapTweenOptions {
  duration?: number;
  delay?: number;
  ease?: string;
  stagger?: number;
}

const formatGsapTweenVars = (vars: GsapVars, opts: GsapTweenOptions): string => {
  const parts = formatGsapVarsParts(vars, false);
  if (opts.duration !== undefined) parts.push(`duration: ${roundNumber(opts.duration, 4)}`);
  if (opts.delay !== undefined) parts.push(`delay: ${roundNumber(opts.delay, 4)}`);
  if (opts.ease !== undefined) parts.push(`ease: ${jsString(opts.ease)}`);
  if (opts.stagger !== undefined) parts.push(`stagger: ${roundNumber(opts.stagger, 4)}`);
  return parts.length > 0 ? `{ ${parts.join(", ")} }` : "{}";
};

interface StateSwitch {
  prop: string;
  restValue: string | undefined;
  settledValue: string | undefined;
}

const displaySwitches = (diff: StyleDiff): StateSwitch[] =>
  diff.props
    .filter((entry) => entry.prop === "display" || entry.prop === "visibility")
    .map((entry) => ({
      prop: entry.prop,
      restValue: entry.restValue,
      settledValue: entry.settledValue,
    }));

const buildDomMutatorLines = (switches: StateSwitch[], attrChanges: AttrChange[]): string[] => {
  const lines: string[] = [];
  if (switches.length > 0) {
    lines.push("const setState = (el, on) => {");
    for (const sw of switches) {
      const prop = jsString(sw.prop);
      lines.push("  if (on) {");
      lines.push(
        sw.settledValue !== undefined
          ? `    el.style.setProperty(${prop}, ${jsString(sw.settledValue)});`
          : `    el.style.removeProperty(${prop});`,
      );
      lines.push("  } else {");
      lines.push(
        sw.restValue !== undefined
          ? `    el.style.setProperty(${prop}, ${jsString(sw.restValue)});`
          : `    el.style.removeProperty(${prop});`,
      );
      lines.push("  }");
    }
    lines.push("};");
  }
  if (attrChanges.length > 0) {
    lines.push("const setAttrs = (el, on) => {");
    for (const change of attrChanges) {
      const name = jsString(change.name);
      lines.push("  if (on) {");
      lines.push(
        change.settled !== undefined
          ? `    el.setAttribute(${name}, ${jsString(change.settled)});`
          : `    el.removeAttribute(${name});`,
      );
      lines.push("  } else {");
      lines.push(
        change.rest !== undefined
          ? `    el.setAttribute(${name}, ${jsString(change.rest)});`
          : `    el.removeAttribute(${name});`,
      );
      lines.push("  }");
    }
    lines.push("};");
  }
  return lines;
};

// ---------------------------------------------------------------------------
// CSS synthesis
// ---------------------------------------------------------------------------

const hashCssName = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

interface CssKeyframe {
  offset: number;
  decls: CssDecl[];
}

const buildCssAnimationFrames = (
  interaction: MotionInteraction,
  diff: StyleDiff,
  col: SynthesisCollector,
): CssKeyframe[] | null => {
  const channels = Array.isArray(interaction.channels)
    ? interaction.channels.slice(0, MAX_CHANNELS_SCAN)
    : [];
  const rawFrames = new Map<
    number,
    { decls: Map<string, string>; transformParts: Map<string, string> }
  >();
  let dropped = 0;
  const getFrame = (offset: number) => {
    let entry = rawFrames.get(offset);
    if (!entry) {
      entry = { decls: new Map(), transformParts: new Map() };
      rawFrames.set(offset, entry);
    }
    return entry;
  };
  for (const channel of channels) {
    if (!isRecord(channel)) continue;
    const rawProp = typeof channel.property === "string" ? channel.property.trim() : "";
    if (!rawProp) continue;
    const keyframes = Array.isArray(channel.keyframes)
      ? channel.keyframes.slice(0, MAX_INPUT_STATES)
      : [];
    const sub = TRANSFORM_SUBPROP[rawProp];
    for (const kf of keyframes) {
      if (!isRecord(kf)) continue;
      const offsetRaw =
        typeof kf.offset === "number" && Number.isFinite(kf.offset)
          ? Math.min(1, Math.max(0, kf.offset))
          : null;
      if (offsetRaw === null) continue;
      const offset = roundNumber(offsetRaw, 4);
      if (sub) {
        const num = parseNumericValue(kf.value);
        if (num === null) {
          dropped++;
          continue;
        }
        getFrame(offset).transformParts.set(sub.key, `${sub.fn}(${roundNumber(num, 4)}${sub.unit})`);
        continue;
      }
      if (rawProp === "transform") {
        const raw =
          typeof kf.value === "string"
            ? kf.value
            : typeof kf.value === "number" && Number.isFinite(kf.value)
              ? String(kf.value)
              : null;
        const safe = raw === null ? null : sanitizeCssValue(raw);
        if (!safe) {
          dropped++;
          continue;
        }
        getFrame(offset).decls.set("transform", safe);
        continue;
      }
      const prop = normalizeCssProp(rawProp);
      if (!prop) {
        dropped++;
        continue;
      }
      if (prop === "display" || prop === "visibility") continue;
      let safe: string | null = null;
      if (typeof kf.value === "number" && Number.isFinite(kf.value)) {
        safe = String(roundNumber(kf.value, 4));
      } else if (typeof kf.value === "string") {
        safe = sanitizeCssValue(kf.value);
      }
      if (!safe) {
        dropped++;
        continue;
      }
      getFrame(offset).decls.set(prop, safe);
    }
  }
  if (dropped > 0) {
    col.addGap("unsupported-css");
    col.warn("unsupported channel keyframe value dropped");
  }
  const restMap = new Map(diff.restDecls.map((decl) => [decl.prop, decl.value]));
  const settledMap = new Map(diff.settledDecls.map((decl) => [decl.prop, decl.value]));
  if (rawFrames.size > 0) {
    if (!rawFrames.has(0) && restMap.size > 0) getFrame(0);
    if (!rawFrames.has(1) && settledMap.size > 0) getFrame(1);
  }
  const frames: CssKeyframe[] = [];
  for (const offset of Array.from(rawFrames.keys()).sort((a, b) => a - b)) {
    const entry = rawFrames.get(offset)!;
    const decls = new Map(entry.decls);
    if (entry.transformParts.size > 0) {
      const parts = TRANSFORM_PART_ORDER.flatMap((key) => {
        const part = entry.transformParts.get(key);
        return part ? [part] : [];
      });
      if (parts.length > 0) {
        const existing = decls.get("transform");
        decls.set("transform", existing ? `${existing} ${parts.join(" ")}` : parts.join(" "));
      }
    }
    if (offset === 0) {
      for (const [prop, value] of restMap) if (!decls.has(prop)) decls.set(prop, value);
    }
    if (offset === 1) {
      for (const [prop, value] of settledMap) if (!decls.has(prop)) decls.set(prop, value);
    }
    if (decls.size === 0) continue;
    frames.push({
      offset,
      decls: Array.from(decls, ([prop, value]) => ({ prop, value })),
    });
  }
  if (frames.length >= 2 && frames[0]!.offset < frames[frames.length - 1]!.offset) {
    return frames;
  }
  const fallback: CssKeyframe[] = [];
  if (diff.restDecls.length > 0) fallback.push({ offset: 0, decls: diff.restDecls });
  if (diff.settledDecls.length > 0) fallback.push({ offset: 1, decls: diff.settledDecls });
  if (fallback.length > 0) return fallback;
  return null;
};

const formatKeyframePercent = (offset: number): string =>
  `${roundNumber(Math.min(1, Math.max(0, offset)) * 100, 4)}%`;

const synthesizeCssOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const diff = buildStyleDiff(ex.rest, ex.settled, col);
  const forward = resolveTiming(interaction.timing, col, "css");
  const isAnimation = interaction.mechanism === "css-animation";
  const reverse = resolveReverseTiming(interaction, forward, col, "css");
  const rawReverseTiming = (interaction as unknown as { reverseTiming?: unknown }).reverseTiming;
  const hasCapturedReverseTiming =
    interaction.reverse === true && rawReverseTiming !== undefined && rawReverseTiming !== null;

  const triggerSelector = sanitizeSelector(interaction.triggerSelector);
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const pseudo = sanitizePseudo(interaction.pseudo);
  let stateSuffix: string | null = null;
  const action = interaction.action;
  if (action === "hover") stateSuffix = ":hover";
  else if (action === "focus-visible") stateSuffix = ":focus-visible";
  else if (action === "active" || action === "press") stateSuffix = ":active";
  else if (action === "click" || action === "toggle") {
    stateSuffix = detectToggleSelector(ex.rest.attrs, ex.settled.attrs);
  }

  let selectorRejected = false;
  const restSelector = targetSelector ? `${targetSelector}${pseudo}` : null;
  let stateSelector: string | null = null;
  if (triggerSelector && targetSelector && stateSuffix) {
    stateSelector = sanitizeSelector(
      buildStateSelector(triggerSelector, targetSelector, stateSuffix, pseudo),
    );
    if (!stateSelector) selectorRejected = true;
  } else {
    selectorRejected = true;
  }
  if (!targetSelector) selectorRejected = true;
  if (selectorRejected) {
    col.addGap("interaction-unreachable");
    col.warn("interaction selector rejected or not representable in CSS");
  }

  const extraNotes: string[] = [];
  const mediaBody: string[] = [];
  if (isAnimation) {
    if (hasCapturedReverseTiming) {
      col.addGap("unsupported-css");
      col.warn("css-animation cannot express reverse timing; reverse timing omitted");
      extraNotes.push("unsupported-css: reverse timing not representable by css-animation");
    }
    const frames = forward.durationMs !== null ? buildCssAnimationFrames(interaction, diff, col) : null;
    let animationLine: string | null = null;
    if (forward.durationMs !== null && frames && frames.length > 0) {
      const name = `aww-micro-${hashCssName(
        `${interaction.id}|${interaction.triggerSelector}|${interaction.targetSelector}|${diff.animatableProps.join(",")}`,
      )}`;
      animationLine = `animation: ${name} ${formatMs(forward.durationMs)} ${forward.easing} ${formatMs(forward.delayMs)} ${forward.iterations ?? 1} ${forward.direction ?? "normal"} ${forward.fill};`;
      if (restSelector) {
        mediaBody.push(`  ${restSelector} {`);
        for (const decl of diff.restDecls) mediaBody.push(`    ${decl.prop}: ${decl.value};`);
        mediaBody.push("  }");
      }
      if (stateSelector) {
        mediaBody.push(`  ${stateSelector} {`);
        for (const decl of diff.settledDecls) mediaBody.push(`    ${decl.prop}: ${decl.value};`);
        mediaBody.push(`    ${animationLine}`);
        mediaBody.push("  }");
      }
      mediaBody.push(`  @keyframes ${name} {`);
      for (const frame of frames) {
        mediaBody.push(`    ${formatKeyframePercent(frame.offset)} {`);
        for (const decl of frame.decls) mediaBody.push(`      ${decl.prop}: ${decl.value};`);
        mediaBody.push("    }");
      }
      mediaBody.push("  }");
    } else {
      if (forward.durationMs === null) {
        extraNotes.push("unmeasured-duration: css-animation timing omitted");
      } else {
        col.addGap("unsupported-css");
        col.warn("css animation frames unavailable; emitted state switch");
        extraNotes.push("unsupported-css: animation frames unavailable");
      }
      if (restSelector) {
        mediaBody.push(`  ${restSelector} {`);
        for (const decl of diff.restDecls) mediaBody.push(`    ${decl.prop}: ${decl.value};`);
        mediaBody.push("  }");
      }
      if (stateSelector) {
        mediaBody.push(`  ${stateSelector} {`);
        for (const decl of diff.settledDecls) mediaBody.push(`    ${decl.prop}: ${decl.value};`);
        mediaBody.push("  }");
      }
    }
    void animationLine;
  } else {
    if (forward.iterations !== null && forward.iterations !== 1) {
      col.addGap("unsupported-css");
      col.warn("css-transition cannot represent looping iterations; emitted single transition");
      extraNotes.push("unsupported-css: looping iterations not representable by css-transition");
    }
    if (forward.direction !== null && forward.direction !== "normal") {
      col.addGap("unsupported-css");
      col.warn("css-transition cannot represent animation direction; emitted single transition");
      extraNotes.push("unsupported-css: animation direction not representable by css-transition");
    }
    const canAnimate = diff.animatableProps.length > 0;
    const forwardTransition =
      canAnimate && forward.durationMs !== null
        ? formatTransition(diff.animatableProps, forward.durationMs, forward.easing, forward.delayMs)
        : null;
    const reverseTransition =
      reverse !== null && canAnimate && reverse.durationMs !== null
        ? formatTransition(diff.animatableProps, reverse.durationMs, reverse.easing, reverse.delayMs)
        : null;
    if (restSelector) {
      mediaBody.push(`  ${restSelector} {`);
      for (const decl of diff.restDecls) mediaBody.push(`    ${decl.prop}: ${decl.value};`);
      if (reverseTransition) mediaBody.push(`    ${reverseTransition}`);
      mediaBody.push("  }");
    }
    if (stateSelector) {
      mediaBody.push(`  ${stateSelector} {`);
      for (const decl of diff.settledDecls) mediaBody.push(`    ${decl.prop}: ${decl.value};`);
      if (forwardTransition) mediaBody.push(`    ${forwardTransition}`);
      mediaBody.push("  }");
    }
  }

  const lines: string[] = buildGapComments(diff, forward, reverse, selectorRejected, "/*", extraNotes);
  if (mediaBody.length > 0) {
    lines.push("@media (prefers-reduced-motion: no-preference) {");
    lines.push(...mediaBody);
    lines.push("}");
  }
  const reduced = renderMicroReducedMotionCss([interaction]);
  if (reduced) lines.push(reduced);

  return {
    target: "css",
    css: applyIndent(lines.join("\n"), indent),
    js: "",
    warnings: col.warnings.slice(),
    gaps: col.gaps.slice(),
  };
};

// ---------------------------------------------------------------------------
// WAAPI synthesis
// ---------------------------------------------------------------------------

const formatWaapiTiming = (plan: TimingPlan): string => {
  const parts: string[] = [
    `duration: ${plan.durationMs ?? 0}`,
    `delay: ${plan.delayMs}`,
    `easing: ${jsString(plan.easing)}`,
    `fill: ${jsString(plan.fill)}`,
  ];
  if (plan.iterations !== null) parts.push(`iterations: ${plan.iterations}`);
  if (plan.direction !== null) parts.push(`direction: ${jsString(plan.direction)}`);
  return `{ ${parts.join(", ")} }`;
};

interface WaapiFrame {
  offset: number;
  props: Record<string, string>;
  easing?: string;
}

const waapiKeyForProp = (prop: string): string | null => {
  const key = prop.startsWith("--")
    ? prop
    : prop.replace(/-+([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return SAFE_WAAPI_KEY_RE.test(key) ? key : null;
};

const buildWaapiFallbackFrames = (diff: StyleDiff): WaapiFrame[] => {
  const fromFrame: Record<string, string> = {};
  const toFrame: Record<string, string> = {};
  for (const entry of diff.props) {
    if (entry.prop === "display" || entry.prop === "visibility") continue;
    const key = waapiKeyForProp(entry.prop);
    if (!key) continue;
    if (entry.restValue !== undefined) fromFrame[key] = entry.restValue;
    const settled = entry.settledValue ?? (entry.restValue !== undefined ? "revert" : undefined);
    if (settled !== undefined) toFrame[key] = settled;
  }
  const frames: WaapiFrame[] = [];
  if (Object.keys(fromFrame).length > 0) frames.push({ offset: 0, props: fromFrame });
  if (Object.keys(toFrame).length > 0) frames.push({ offset: 1, props: toFrame });
  return frames;
};

const buildWaapiChannelFrames = (
  interaction: MotionInteraction,
  diff: StyleDiff,
  col: SynthesisCollector,
  fromFrame: Record<string, string>,
  toFrame: Record<string, string>,
): WaapiFrame[] | null => {
  const channels = Array.isArray(interaction.channels)
    ? interaction.channels.slice(0, MAX_CHANNELS_SCAN)
    : [];
  if (channels.length === 0) return null;
  const rawFrames = new Map<
    number,
    { props: Record<string, string>; transformParts: Map<string, string>; easing?: string }
  >();
  let dropped = 0;
  let usable = false;
  const getFrame = (offset: number) => {
    let entry = rawFrames.get(offset);
    if (!entry) {
      entry = { props: {}, transformParts: new Map() };
      rawFrames.set(offset, entry);
    }
    return entry;
  };
  for (const channel of channels) {
    if (!isRecord(channel)) continue;
    const rawProp = typeof channel.property === "string" ? channel.property.trim() : "";
    if (!rawProp) continue;
    const keyframes = Array.isArray(channel.keyframes)
      ? channel.keyframes.slice(0, MAX_INPUT_STATES)
      : [];
    const sub = TRANSFORM_SUBPROP[rawProp];
    for (const kf of keyframes) {
      if (!isRecord(kf)) continue;
      const offsetRaw =
        typeof kf.offset === "number" && Number.isFinite(kf.offset)
          ? Math.min(1, Math.max(0, kf.offset))
          : null;
      if (offsetRaw === null) continue;
      const offset = roundNumber(offsetRaw, 4);
      const easing = typeof kf.easing === "string" ? sanitizeCssEasing(kf.easing) : null;
      if (sub) {
        const num = parseNumericValue(kf.value);
        if (num === null) {
          dropped++;
          continue;
        }
        const entry = getFrame(offset);
        entry.transformParts.set(sub.key, `${sub.fn}(${roundNumber(num, 4)}${sub.unit})`);
        if (easing && !entry.easing) entry.easing = easing;
        usable = true;
        continue;
      }
      if (rawProp === "transform") {
        const raw =
          typeof kf.value === "string"
            ? kf.value
            : typeof kf.value === "number" && Number.isFinite(kf.value)
              ? String(kf.value)
              : null;
        const safe = raw === null ? null : sanitizeCssValue(raw);
        if (!safe) {
          dropped++;
          continue;
        }
        const entry = getFrame(offset);
        entry.props["transform"] = safe;
        if (easing && !entry.easing) entry.easing = easing;
        usable = true;
        continue;
      }
      const prop = normalizeCssProp(rawProp);
      if (!prop) {
        dropped++;
        continue;
      }
      if (prop === "display" || prop === "visibility") continue;
      const key = waapiKeyForProp(prop);
      if (!key) {
        dropped++;
        continue;
      }
      let safe: string | null = null;
      if (typeof kf.value === "number" && Number.isFinite(kf.value)) {
        safe = String(roundNumber(kf.value, 4));
      } else if (typeof kf.value === "string") {
        safe = sanitizeCssValue(kf.value);
      }
      if (!safe) {
        dropped++;
        continue;
      }
      const entry = getFrame(offset);
      entry.props[key] = safe;
      if (easing && !entry.easing) entry.easing = easing;
      usable = true;
    }
  }
  if (dropped > 0) {
    col.addGap("unsupported-css");
    col.warn("unsupported channel keyframe value dropped");
  }
  if (!usable || rawFrames.size === 0) return null;
  if (!rawFrames.has(0) && Object.keys(fromFrame).length > 0) getFrame(0);
  if (!rawFrames.has(1) && Object.keys(toFrame).length > 0) getFrame(1);
  const frames: WaapiFrame[] = [];
  for (const offset of Array.from(rawFrames.keys()).sort((a, b) => a - b)) {
    const entry = rawFrames.get(offset)!;
    const props: Record<string, string> = { ...entry.props };
    if (entry.transformParts.size > 0) {
      const parts = TRANSFORM_PART_ORDER.flatMap((key) => {
        const part = entry.transformParts.get(key);
        return part ? [part] : [];
      });
      if (parts.length > 0) {
        const existing = props["transform"];
        props["transform"] = existing ? `${existing} ${parts.join(" ")}` : parts.join(" ");
      }
    }
    if (offset === 0) {
      for (const [key, value] of Object.entries(fromFrame)) {
        if (!(key in props)) props[key] = value;
      }
    }
    if (offset === 1) {
      for (const [key, value] of Object.entries(toFrame)) {
        if (!(key in props)) props[key] = value;
      }
    }
    if (Object.keys(props).length === 0) continue;
    frames.push({
      offset,
      props,
      ...(entry.easing ? { easing: entry.easing } : {}),
    });
  }
  if (frames.length < 2 || frames[0]!.offset >= frames[frames.length - 1]!.offset) return null;
  void diff;
  return frames;
};

const formatWaapiFrames = (frames: WaapiFrame[]): string[] => {
  const lines: string[] = [];
  for (const frame of frames) {
    const parts: string[] = [`offset: ${frame.offset}`];
    for (const key of Object.keys(frame.props)) {
      parts.push(`${jsString(key)}: ${jsString(frame.props[key] as string)}`);
    }
    if (frame.easing) parts.push(`easing: ${jsString(frame.easing)}`);
    lines.push(`  { ${parts.join(", ")} },`);
  }
  lines[lines.length - 1] = lines[lines.length - 1]!.replace(/,$/, "");
  return lines;
};

const synthesizeWaapiOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const css = renderMicroReducedMotionCss([interaction]);
  const diff = buildStyleDiff(ex.rest, ex.settled, col);
  const attrDiff = buildAttrDiff(ex.rest.attrs, ex.settled.attrs, col);
  const forward = resolveTiming(interaction.timing, col, "waapi");
  const reverse = resolveReverseTiming(interaction, forward, col, "waapi");
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const triggerSelector = sanitizeSelector(interaction.triggerSelector) ?? targetSelector;
  const extraNotes: string[] = [];
  if (attrDiff.dropped > 0) extraNotes.push("unsupported-css: unsafe DOM attribute dropped");
  if (attrDiff.truncated) extraNotes.push("budget-truncated: attribute state cap reached");
  const comments = buildGapComments(diff, forward, reverse, false, "//", extraNotes);
  if (!targetSelector || !triggerSelector) {
    col.addGap("interaction-unreachable");
    col.warn("interaction selector rejected");
    return {
      target: "waapi",
      css,
      js: noopJs(indent, [...comments, "// interaction-unreachable: unsafe selector rejected"]),
      warnings: col.warnings.slice(),
      gaps: col.gaps.slice(),
    };
  }

  const fallbackFrames = buildWaapiFallbackFrames(diff);
  const fromFrame: Record<string, string> = {};
  const toFrame: Record<string, string> = {};
  for (const frame of fallbackFrames) {
    if (frame.offset === 0) Object.assign(fromFrame, frame.props);
    if (frame.offset === 1) Object.assign(toFrame, frame.props);
  }
  const channelFrames = buildWaapiChannelFrames(interaction, diff, col, fromFrame, toFrame);
  const frames = channelFrames ?? fallbackFrames;
  if (frames.length < 2) {
    col.addGap("unsupported-css");
    col.warn("no animatable CSS declarations available");
    return {
      target: "waapi",
      css,
      js: noopJs(indent, [...comments, "// unsupported-css: no animatable declarations"]),
      warnings: col.warnings.slice(),
      gaps: col.gaps.slice(),
    };
  }

  const switches = displaySwitches(diff);
  const body: string[] = [...comments];
  body.push(`const el = document.querySelector(${jsString(targetSelector)});`);
  body.push(`const triggers = Array.from(document.querySelectorAll(${jsString(triggerSelector)}));`);
  body.push(
    'if (!el || !triggers.length || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push("const frames = [");
  body.push(...formatWaapiFrames(frames));
  body.push("];");
  body.push(`const timing = ${formatWaapiTiming(forward)};`);
  body.push(`const reverseTiming = ${formatWaapiTiming(reverse ?? forward)};`);
  body.push('const reverseOptions = { ...reverseTiming, direction: "reverse" };');
  body.push("let anim = null;");
  body.push("let active = false;");
  body.push(...buildDomMutatorLines(switches, attrDiff.changes));
  const hasSwitches = switches.length > 0;
  const hasAttrs = attrDiff.changes.length > 0;
  body.push("const playForward = () => {");
  if (hasSwitches) body.push("  setState(el, true);");
  if (hasAttrs) body.push("  setAttrs(el, true);");
  body.push("  active = true;");
  body.push("  if (anim) anim.cancel();");
  body.push("  anim = el.animate(frames, timing);");
  body.push("};");
  body.push("const playBackward = () => {");
  if (hasSwitches) body.push("  setState(el, false);");
  if (hasAttrs) body.push("  setAttrs(el, false);");
  body.push("  active = false;");
  body.push("  if (anim) anim.cancel();");
  if (interaction.reverse === true) {
    body.push("  anim = el.animate(frames, reverseOptions);");
  } else {
    body.push("  anim = null;");
  }
  body.push("};");

  const listeners: { event: string; handler: string }[] = [];
  const action = interaction.action;
  if (action === "hover") {
    listeners.push({ event: "mouseenter", handler: "playForward" });
    listeners.push({ event: "mouseleave", handler: "playBackward" });
  } else if (action === "focus-visible") {
    body.push("let visibleFocus = false;");
    body.push("const onFocus = (event) => {");
    body.push('  const node = event && event.currentTarget;');
    body.push(
      '  if (node && typeof node.matches === "function" && !node.matches(":focus-visible")) return;',
    );
    body.push("  visibleFocus = true;");
    body.push("  playForward();");
    body.push("};");
    body.push("const onBlur = () => {");
    body.push("  if (!visibleFocus) return;");
    body.push("  visibleFocus = false;");
    body.push("  playBackward();");
    body.push("};");
    listeners.push({ event: "focus", handler: "onFocus" });
    listeners.push({ event: "blur", handler: "onBlur" });
  } else if (action === "active" || action === "press") {
    listeners.push({ event: "pointerdown", handler: "playForward" });
    listeners.push({ event: "pointerup", handler: "playBackward" });
    listeners.push({ event: "pointercancel", handler: "playBackward" });
    listeners.push({ event: "pointerleave", handler: "playBackward" });
  } else {
    body.push("const onClick = () => {");
    body.push("  if (active) playBackward(); else playForward();");
    body.push("};");
    listeners.push({ event: "click", handler: "onClick" });
  }
  for (const entry of listeners) {
    body.push(
      `for (const trig of triggers) trig.addEventListener(${jsString(entry.event)}, ${entry.handler});`,
    );
  }
  body.push("const cleanup = () => {");
  for (const entry of listeners) {
    body.push(
      `  for (const trig of triggers) trig.removeEventListener(${jsString(entry.event)}, ${entry.handler});`,
    );
  }
  body.push('  window.removeEventListener("pagehide", cleanup);');
  body.push("};");
  body.push('window.addEventListener("pagehide", cleanup, { once: true });');

  return {
    target: "waapi",
    css,
    js: wrapIife(indent, body),
    warnings: col.warnings.slice(),
    gaps: col.gaps.slice(),
  };
};

// ---------------------------------------------------------------------------
// GSAP synthesis
// ---------------------------------------------------------------------------

const gsapKeyForCssProp = (prop: string): string | null => {
  if (prop.startsWith("--")) return null;
  return prop.replace(/-+([A-Za-z0-9])/g, (_, ch: string) => ch.toUpperCase());
};

const buildGsapVarsFromDiff = (
  diff: StyleDiff,
  col: SynthesisCollector,
): { fromVars: GsapVars; toVars: GsapVars; droppedReserved: number; droppedOutOfRange: number } => {
  const restStyles: Record<string, string> = {};
  const settledStyles: Record<string, string> = {};
  let droppedReserved = 0;
  let droppedOutOfRange = 0;
  for (const entry of diff.props) {
    if (entry.prop === "display" || entry.prop === "visibility") continue;
    if (!entry.prop.startsWith("--")) {
      const key = gsapKeyForCssProp(entry.prop);
      if (!key || isReservedGsapKey(key) || isReservedGsapKey(entry.prop)) {
        droppedReserved++;
        continue;
      }
    }
    if (hasOutOfRangeNumeric(entry.restValue) || hasOutOfRangeNumeric(entry.settledValue)) {
      droppedOutOfRange++;
      continue;
    }
    if (entry.restValue !== undefined) restStyles[entry.prop] = entry.restValue;
    const settled = entry.settledValue ?? (entry.restValue !== undefined ? "revert" : undefined);
    if (settled !== undefined) settledStyles[entry.prop] = settled;
  }
  if (droppedReserved > 0) {
    col.addGap("unsupported-css");
    col.warn("reserved GSAP option key dropped");
  }
  if (droppedOutOfRange > 0) {
    col.addGap("unsupported-css");
    col.warn("numeric GSAP value out of range; dropped");
  }
  const filterVars = (vars: GsapVars): GsapVars => {
    const out: GsapVars = {};
    for (const [key, value] of Object.entries(vars)) {
      if (isReservedGsapKey(key)) continue;
      out[key] = value;
    }
    return out;
  };
  return {
    fromVars: filterVars(stylesToGsapVars(restStyles)),
    toVars: filterVars(stylesToGsapVars(settledStyles)),
    droppedReserved,
    droppedOutOfRange,
  };
};

const buildChannelKeyframeVars = (
  rawProp: string,
  rawValue: unknown,
  col: SynthesisCollector,
): GsapVars | null => {
  const sub = TRANSFORM_SUBPROP[rawProp];
  if (sub) {
    const num = parseNumericValue(rawValue);
    if (num === null) return null;
    if (Math.abs(num) > MAX_GSAP_NUMERIC) {
      col.addGap("unsupported-css");
      col.warn("numeric transform value out of range; dropped");
      return null;
    }
    return { [GSAP_TRANSFORM_KEYS[sub.key] ?? sub.key]: roundNumber(num, 4) };
  }
  if (rawProp === "transform") {
    const raw =
      typeof rawValue === "string"
        ? rawValue
        : typeof rawValue === "number" && Number.isFinite(rawValue)
          ? String(rawValue)
          : null;
    if (raw !== null && hasOutOfRangeNumeric(raw)) {
      col.addGap("unsupported-css");
      col.warn("numeric transform value out of range; dropped");
      return null;
    }
    const safe = raw === null ? null : sanitizeCssValue(raw);
    if (!safe) return null;
    const vars = stylesToGsapVars({ transform: safe });
    const out: GsapVars = {};
    for (const [key, value] of Object.entries(vars)) {
      if (!isReservedGsapKey(key)) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  }
  const prop = normalizeCssProp(rawProp);
  if (!prop || prop === "display" || prop === "visibility") return null;
  if (!prop.startsWith("--")) {
    const key = gsapKeyForCssProp(prop);
    if (!key || isReservedGsapKey(key) || isReservedGsapKey(prop)) return null;
  }
  let valueText: string | null = null;
  if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
    if (Math.abs(rawValue) > MAX_GSAP_NUMERIC) {
      col.addGap("unsupported-css");
      col.warn("numeric GSAP value out of range; dropped");
      return null;
    }
    valueText = String(roundNumber(rawValue, 4));
  } else if (typeof rawValue === "string") {
    if (hasOutOfRangeNumeric(rawValue)) {
      col.addGap("unsupported-css");
      col.warn("numeric GSAP value out of range; dropped");
      return null;
    }
    valueText = sanitizeCssValue(rawValue);
  }
  if (valueText === null) return null;
  const vars = stylesToGsapVars({ [prop]: valueText });
  const out: GsapVars = {};
  for (const [key, value] of Object.entries(vars)) {
    if (!isReservedGsapKey(key)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
};

const resolveChannelSegmentEase = (
  rawEase: unknown,
  fallback: TimingPlan,
  col: SynthesisCollector,
): string => {
  if (typeof rawEase !== "string" || !rawEase.trim()) return fallback.easing;
  const info = resolveGsapEasing({ raw: rawEase, normalized: rawEase, source: "exact", fitError: 0 });
  if (info.unmeasured) {
    col.addGap("unmeasured-easing");
    col.warn(
      info.approximated
        ? `easing approximated as ${info.value}`
        : "easing is uncertain or unsupported; using linear fallback",
    );
    return info.approximated ? info.value : fallback.easing;
  }
  return info.value;
};

interface GsapChannelSegment {
  fromVars: GsapVars;
  toVars: GsapVars;
  duration: number;
  ease: string;
  position: number;
  first: boolean;
}

const buildGsapChannelSegments = (
  interaction: MotionInteraction,
  forward: TimingPlan,
  col: SynthesisCollector,
): GsapChannelSegment[] | null => {
  const channels = Array.isArray(interaction.channels)
    ? interaction.channels.slice(0, MAX_CHANNELS_SCAN)
    : [];
  if (channels.length === 0) return null;
  const totalDuration = seconds(forward.durationMs);
  const segments: GsapChannelSegment[] = [];
  let dropped = 0;
  for (const channel of channels) {
    if (!isRecord(channel)) continue;
    const rawProp = typeof channel.property === "string" ? channel.property.trim() : "";
    if (!rawProp) continue;
    const keyframes = Array.isArray(channel.keyframes)
      ? channel.keyframes.slice(0, MAX_INPUT_STATES)
      : [];
    const byOffset = new Map<number, { offset: number; vars: GsapVars; easing?: string }>();
    for (const kf of keyframes) {
      if (!isRecord(kf)) continue;
      const offsetRaw =
        typeof kf.offset === "number" && Number.isFinite(kf.offset)
          ? Math.min(1, Math.max(0, kf.offset))
          : null;
      if (offsetRaw === null) continue;
      const vars = buildChannelKeyframeVars(rawProp, kf.value, col);
      if (!vars) {
        dropped++;
        continue;
      }
      const offset = roundNumber(offsetRaw, 4);
      const easing =
        typeof kf.easing === "string" && kf.easing.trim() ? kf.easing.trim() : undefined;
      byOffset.set(offset, { offset, vars, ...(easing ? { easing } : {}) });
    }
    const frames = Array.from(byOffset.values()).sort((a, b) => a.offset - b.offset);
    if (frames.length < 2) continue;
    for (let i = 0; i < frames.length - 1; i++) {
      const a = frames[i]!;
      const b = frames[i + 1]!;
      const span = b.offset - a.offset;
      if (!(span > 0)) continue;
      segments.push({
        fromVars: a.vars,
        toVars: b.vars,
        duration: roundNumber(totalDuration * span, 4),
        ease: resolveChannelSegmentEase(a.easing, forward, col),
        position: roundNumber(totalDuration * a.offset, 4),
        first: i === 0,
      });
    }
  }
  if (dropped > 0) {
    col.addGap("unsupported-css");
    col.warn("unsupported channel keyframe value dropped");
  }
  return segments.length > 0 ? segments : null;
};

const buildGsapLoop = (
  plan: TimingPlan,
  col: SynthesisCollector,
  extraNotes: string[],
): string[] => {
  const parts: string[] = [];
  if (plan.iterations !== null && plan.iterations > 1) {
    parts.push(`repeat: ${roundNumber(plan.iterations - 1, 4)}`);
  }
  if (plan.direction === "alternate") {
    parts.push("yoyo: true");
  } else if (plan.direction === "alternate-reverse") {
    parts.push("yoyo: true");
    col.addGap("unsupported-css");
    col.warn("alternate-reverse direction approximated with yoyo in GSAP timeline");
    extraNotes.push("unsupported-css: alternate-reverse direction approximated with yoyo");
  } else if (plan.direction === "reverse") {
    col.addGap("unsupported-css");
    col.warn("reverse animation direction not exactly representable in GSAP timeline");
    extraNotes.push("unsupported-css: reverse animation direction approximated");
  }
  return parts;
};

const actionEventName = (action: MotionInteraction["action"]): string => {
  switch (action) {
    case "hover":
      return "mouseenter";
    case "focus-visible":
      return "focus";
    case "active":
    case "press":
      return "pointerdown";
    default:
      return "click";
  }
};

const synthesizePointerPathOutput = (
  interaction: MotionInteraction,
  diff: StyleDiff,
  attrDiff: AttrDiff,
  fromVars: GsapVars,
  forward: TimingPlan,
  reverse: TimingPlan | null,
  targetSelector: string,
  css: string,
  indent: string,
  col: SynthesisCollector,
  comments: string[],
): MicroSynthesisOutput => {
  const restX =
    typeof fromVars.x === "number" && Number.isFinite(fromVars.x) ? roundNumber(fromVars.x, 4) : 0;
  const restY =
    typeof fromVars.y === "number" && Number.isFinite(fromVars.y) ? roundNumber(fromVars.y, 4) : 0;
  const forwardDuration = seconds(forward.durationMs);
  const forwardEase = forward.easing;
  const canTween = forward.durationMs !== null && forward.durationMs > 0;
  const reverseDuration = reverse ? seconds(reverse.durationMs) : 0;
  const reverseEase = reverse ? reverse.easing : "none";
  const canReverseTween =
    interaction.reverse === true &&
    reverse !== null &&
    reverse.durationMs !== null &&
    reverse.durationMs > 0;
  const switches = displaySwitches(diff);
  const attrChanges = attrDiff.changes;
  const hasSwitches = switches.length > 0;
  const hasAttrs = attrChanges.length > 0;

  const body: string[] = [...comments];
  body.push(`const els = Array.from(document.querySelectorAll(${jsString(targetSelector)}));`);
  body.push(
    'if (!els.length || typeof gsap === "undefined" || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push(`const restX = ${restX};`);
  body.push(`const restY = ${restY};`);
  body.push(...buildDomMutatorLines(switches, attrChanges));
  body.push("const cleanups = [];");
  body.push("for (const el of els) {");
  body.push("  let raf = 0;");
  body.push("  let tx = 0;");
  body.push("  let ty = 0;");
  body.push("  let active = false;");
  if (canTween) {
    body.push(
      `  const xTo = gsap.quickTo(el, "x", { duration: ${forwardDuration}, ease: ${jsString(forwardEase)} });`,
    );
    body.push(
      `  const yTo = gsap.quickTo(el, "y", { duration: ${forwardDuration}, ease: ${jsString(forwardEase)} });`,
    );
  } else {
    body.push("  const xTo = null;");
    body.push("  const yTo = null;");
  }
  body.push("  const move = (event) => {");
  body.push("    if (!active) {");
  body.push("      active = true;");
  if (hasSwitches) body.push("      setState(el, true);");
  if (hasAttrs) body.push("      setAttrs(el, true);");
  body.push("    }");
  body.push("    const rect = el.getBoundingClientRect();");
  body.push("    tx = event.clientX - (rect.left + rect.width / 2);");
  body.push("    ty = event.clientY - (rect.top + rect.height / 2);");
  body.push("    if (raf) return;");
  body.push("    raf = window.requestAnimationFrame(() => {");
  body.push("      raf = 0;");
  body.push("      if (xTo && yTo) { xTo(tx); yTo(ty); }");
  body.push("      else { gsap.set(el, { x: tx, y: ty }); }");
  body.push("    });");
  body.push("  };");
  body.push("  const leave = () => {");
  body.push("    active = false;");
  if (hasSwitches) body.push("    setState(el, false);");
  if (hasAttrs) body.push("    setAttrs(el, false);");
  body.push("    if (raf) { window.cancelAnimationFrame(raf); raf = 0; }");
  if (canReverseTween) {
    body.push(
      `    gsap.to(el, { x: restX, y: restY, duration: ${reverseDuration}, ease: ${jsString(reverseEase)} });`,
    );
  } else {
    body.push("    gsap.set(el, { x: restX, y: restY });");
  }
  body.push("  };");
  body.push('  el.addEventListener("pointermove", move);');
  body.push('  el.addEventListener("pointerleave", leave);');
  body.push("  cleanups.push(() => {");
  body.push('    el.removeEventListener("pointermove", move);');
  body.push('    el.removeEventListener("pointerleave", leave);');
  body.push("    if (raf) { window.cancelAnimationFrame(raf); raf = 0; }");
  body.push("  });");
  body.push("}");
  body.push("const cleanup = () => {");
  body.push("  for (const fn of cleanups) fn();");
  body.push('  window.removeEventListener("pagehide", cleanup);');
  body.push("};");
  body.push('window.addEventListener("pagehide", cleanup);');

  return {
    target: "gsap",
    css,
    js: wrapIife(indent, body),
    warnings: col.warnings.slice(),
    gaps: col.gaps.slice(),
  };
};

const synthesizeGsapEventsOutput = (
  interaction: MotionInteraction,
  diff: StyleDiff,
  attrDiff: AttrDiff,
  fromVars: GsapVars,
  toVars: GsapVars,
  segments: GsapChannelSegment[] | null,
  forward: TimingPlan,
  reverse: TimingPlan | null,
  forwardLoopParts: string[],
  reverseLoopParts: string[],
  staggerSec: number | undefined,
  targetSelector: string,
  triggerSelector: string,
  css: string,
  indent: string,
  col: SynthesisCollector,
  comments: string[],
): MicroSynthesisOutput => {
  const switches = displaySwitches(diff);
  const attrChanges = attrDiff.changes;
  const hasSwitches = switches.length > 0;
  const hasAttrs = attrChanges.length > 0;
  const forwardCfgParts = [...forwardLoopParts];
  if (forward.delayMs > 0) forwardCfgParts.push(`delay: ${seconds(forward.delayMs)}`);
  const forwardCfg = forwardCfgParts.length > 0 ? `{ ${forwardCfgParts.join(", ")} }` : "{}";
  const reverseCfgParts = [...reverseLoopParts];
  if (reverse && reverse.delayMs > 0) reverseCfgParts.push(`delay: ${seconds(reverse.delayMs)}`);
  const reverseCfg = reverseCfgParts.length > 0 ? `{ ${reverseCfgParts.join(", ")} }` : "{}";
  const staggerOpt = staggerSec !== undefined ? { stagger: staggerSec } : {};

  const body: string[] = [...comments];
  body.push(`const els = Array.from(document.querySelectorAll(${jsString(targetSelector)}));`);
  body.push(`const triggers = Array.from(document.querySelectorAll(${jsString(triggerSelector)}));`);
  body.push(
    'if (!els.length || !triggers.length || typeof gsap === "undefined" || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push(`const fromVars = ${formatGsapVars(fromVars)};`);
  body.push(...buildDomMutatorLines(switches, attrChanges));
  body.push("let active = false;");
  body.push("let activeTl = null;");
  body.push("const playForward = () => {");
  body.push("  active = true;");
  body.push("  for (const el of els) {");
  if (hasSwitches) body.push("    setState(el, true);");
  if (hasAttrs) body.push("    setAttrs(el, true);");
  body.push("  }");
  body.push("  if (activeTl) activeTl.kill();");
  body.push(`  activeTl = gsap.timeline(${forwardCfg});`);
  if (segments && segments.length > 0) {
    for (const segment of segments) {
      const tweenVars = formatGsapTweenVars(segment.toVars, {
        duration: segment.duration,
        ease: segment.ease,
        ...staggerOpt,
      });
      if (segment.first) {
        body.push(
          `  activeTl.fromTo(els, ${formatGsapVars(segment.fromVars)}, ${tweenVars}, ${segment.position});`,
        );
      } else {
        body.push(`  activeTl.to(els, ${tweenVars}, ${segment.position});`);
      }
    }
  } else {
    const tweenVars = formatGsapTweenVars(toVars, {
      duration: seconds(forward.durationMs),
      ease: forward.easing,
      ...staggerOpt,
    });
    body.push(`  activeTl.fromTo(els, ${formatGsapVars(fromVars)}, ${tweenVars}, 0);`);
  }
  body.push("};");
  body.push("const playBackward = () => {");
  body.push("  active = false;");
  body.push("  for (const el of els) {");
  if (hasSwitches) body.push("    setState(el, false);");
  if (hasAttrs) body.push("    setAttrs(el, false);");
  body.push("  }");
  body.push("  if (activeTl) activeTl.kill();");
  if (interaction.reverse === true && reverse) {
    body.push(`  activeTl = gsap.timeline(${reverseCfg});`);
    const backTweenVars = formatGsapTweenVars(fromVars, {
      duration: seconds(reverse.durationMs),
      ease: reverse.easing,
      ...staggerOpt,
    });
    body.push(`  activeTl.to(els, ${backTweenVars}, 0);`);
  } else {
    body.push("  gsap.set(els, fromVars);");
    body.push("  activeTl = null;");
  }
  body.push("};");

  const listeners: { event: string; handler: string }[] = [];
  const action = interaction.action;
  if (action === "hover") {
    listeners.push({ event: "mouseenter", handler: "playForward" });
    listeners.push({ event: "mouseleave", handler: "playBackward" });
  } else if (action === "focus-visible") {
    body.push("let visibleFocus = false;");
    body.push("const onFocus = (event) => {");
    body.push("  const node = event && event.currentTarget;");
    body.push(
      '  if (node && typeof node.matches === "function" && !node.matches(":focus-visible")) return;',
    );
    body.push("  visibleFocus = true;");
    body.push("  playForward();");
    body.push("};");
    body.push("const onBlur = () => {");
    body.push("  if (!visibleFocus) return;");
    body.push("  visibleFocus = false;");
    body.push("  playBackward();");
    body.push("};");
    listeners.push({ event: "focus", handler: "onFocus" });
    listeners.push({ event: "blur", handler: "onBlur" });
  } else if (action === "active" || action === "press") {
    listeners.push({ event: "pointerdown", handler: "playForward" });
    listeners.push({ event: "pointerup", handler: "playBackward" });
    listeners.push({ event: "pointercancel", handler: "playBackward" });
    listeners.push({ event: "pointerleave", handler: "playBackward" });
  } else {
    body.push("const onClick = () => {");
    body.push("  if (active) playBackward(); else playForward();");
    body.push("};");
    listeners.push({ event: "click", handler: "onClick" });
  }
  for (const entry of listeners) {
    body.push(
      `for (const trig of triggers) trig.addEventListener(${jsString(entry.event)}, ${entry.handler});`,
    );
  }
  body.push("const cleanup = () => {");
  for (const entry of listeners) {
    body.push(
      `  for (const trig of triggers) trig.removeEventListener(${jsString(entry.event)}, ${entry.handler});`,
    );
  }
  body.push("  if (activeTl) activeTl.kill();");
  body.push('  window.removeEventListener("pagehide", cleanup);');
  body.push("};");
  body.push('window.addEventListener("pagehide", cleanup, { once: true });');

  return {
    target: "gsap",
    css,
    js: wrapIife(indent, body),
    warnings: col.warnings.slice(),
    gaps: col.gaps.slice(),
  };
};

const buildViewTransitionCss = (
  forward: TimingPlan,
  reverse: TimingPlan | null,
  name: string,
  comments: string[],
): string => {
  const lines: string[] = [...comments];
  const rulesFor = (selector: string, plan: TimingPlan): string[] => {
    if (plan.durationMs === null) return [];
    const rule: string[] = [`  ${selector} {`];
    rule.push(`    animation-duration: ${formatMs(plan.durationMs)};`);
    rule.push(`    animation-timing-function: ${plan.easing};`);
    rule.push(`    animation-delay: ${formatMs(plan.delayMs)};`);
    rule.push(`    animation-fill-mode: ${plan.fill};`);
    if (plan.iterations !== null) rule.push(`    animation-iteration-count: ${plan.iterations};`);
    if (plan.direction !== null) rule.push(`    animation-direction: ${plan.direction};`);
    rule.push("  }");
    return rule;
  };
  const forwardRules = [
    ...rulesFor(`::view-transition-group(${name})`, forward),
    ...rulesFor(`::view-transition-new(${name})`, forward),
  ];
  const oldPlan = reverse ?? forward;
  const reverseRules = rulesFor(`::view-transition-old(${name})`, oldPlan);
  if (forwardRules.length + reverseRules.length > 0) {
    lines.push("@media (prefers-reduced-motion: no-preference) {");
    lines.push(...forwardRules, ...reverseRules);
    lines.push("}");
  }
  lines.push("@media (prefers-reduced-motion: reduce) {");
  lines.push(`  ::view-transition-group(${name}),`);
  lines.push(`  ::view-transition-old(${name}),`);
  lines.push(`  ::view-transition-new(${name}) {`);
  lines.push("    animation: none !important;");
  lines.push("    animation-duration: 0s !important;");
  lines.push("    animation-delay: 0s !important;");
  lines.push("  }");
  lines.push("}");
  return lines.join("\n");
};

const synthesizeViewTransitionOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  diff: StyleDiff,
  baseCss: string,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const forward = resolveTiming(interaction.timing, col, "css");
  const reverse = resolveReverseTiming(interaction, forward, col, "css");
  const attrDiff = buildAttrDiff(ex.rest.attrs, ex.settled.attrs, col);
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const triggerSelector = sanitizeSelector(interaction.triggerSelector) ?? targetSelector;
  const extraNotes: string[] = [];
  if (attrDiff.dropped > 0) extraNotes.push("unsupported-css: unsafe DOM attribute dropped");
  if (attrDiff.truncated) extraNotes.push("budget-truncated: attribute state cap reached");
  if (forward.durationMs === null) {
    extraNotes.push("unmeasured-duration: view transition timing css omitted");
  }
  if (reverse && reverse !== forward && reverse.durationMs === null) {
    extraNotes.push("unmeasured-duration: reverse view transition timing css omitted");
  }
  const hasSelector = Boolean(targetSelector && triggerSelector);
  const cssComments = buildGapComments(diff, forward, reverse, !hasSelector, "/*", extraNotes);
  const jsComments = buildGapComments(diff, forward, reverse, false, "//", extraNotes);
  const rawName = (interaction as unknown as { viewTransitionName?: unknown }).viewTransitionName;
  const vtName =
    typeof rawName === "string" && SAFE_VIEW_TRANSITION_NAME_RE.test(rawName.trim())
      ? rawName.trim()
      : "root";
  const vtCss = buildViewTransitionCss(forward, reverse, vtName, cssComments);
  const css = applyIndent([vtCss, baseCss].filter(Boolean).join("\n"), indent);
  if (!hasSelector) {
    col.addGap("interaction-unreachable");
    col.warn("interaction selector rejected");
    return {
      target: "gsap",
      css,
      js: noopJs(indent, [...jsComments, "// interaction-unreachable: unsafe selector rejected"]),
      warnings: col.warnings.slice(),
      gaps: col.gaps.slice(),
    };
  }

  const restStyles: Record<string, string | null> = {};
  const settledStyles: Record<string, string | null> = {};
  for (const entry of diff.props) {
    restStyles[entry.prop] = entry.restValue ?? "revert";
    settledStyles[entry.prop] = entry.settledValue ?? "revert";
  }
  const restAttrs: Record<string, string | null> = {};
  const settledAttrs: Record<string, string | null> = {};
  for (const change of attrDiff.changes) {
    restAttrs[change.name] = change.rest ?? null;
    settledAttrs[change.name] = change.settled ?? null;
  }

  const body: string[] = [...jsComments];
  body.push(`const els = Array.from(document.querySelectorAll(${jsString(targetSelector!)}));`);
  body.push(
    `const triggers = Array.from(document.querySelectorAll(${jsString(triggerSelector!)}));`,
  );
  body.push(
    'if (!els.length || !triggers.length || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push(
    `const rest = { styles: ${formatNullableStringObject(restStyles)}, attrs: ${formatNullableStringObject(restAttrs)} };`,
  );
  body.push(
    `const settled = { styles: ${formatNullableStringObject(settledStyles)}, attrs: ${formatNullableStringObject(settledAttrs)} };`,
  );
  body.push("const apply = (state) => {");
  body.push("  for (const el of els) {");
  body.push("    for (const key of Object.keys(state.styles)) {");
  body.push("      const value = state.styles[key];");
  body.push("      if (value === null) el.style.removeProperty(key);");
  body.push("      else el.style.setProperty(key, value);");
  body.push("    }");
  body.push("    for (const key of Object.keys(state.attrs)) {");
  body.push("      const value = state.attrs[key];");
  body.push("      if (value === null) el.removeAttribute(key);");
  body.push("      else el.setAttribute(key, value);");
  body.push("    }");
  body.push("  }");
  body.push("};");
  body.push("let active = false;");
  body.push("const run = () => {");
  body.push(`  if (active && !${interaction.reverse === true ? "true" : "false"}) return;`);
  body.push("  const next = active ? rest : settled;");
  body.push("  active = !active;");
  body.push('  if (typeof document.startViewTransition === "function") {');
  body.push("    document.startViewTransition(() => { apply(next); });");
  body.push("  } else {");
  body.push("    apply(next);");
  body.push("  }");
  body.push("};");
  const eventName = actionEventName(interaction.action);
  if (interaction.action === "focus-visible") {
    body.push("let visibleFocus = false;");
    body.push("const onFocus = (event) => {");
    body.push("  const node = event && event.currentTarget;");
    body.push(
      '  if (node && typeof node.matches === "function" && !node.matches(":focus-visible")) return;',
    );
    body.push("  visibleFocus = true;");
    body.push("  run();");
    body.push("};");
    body.push("const onBlur = () => {");
    body.push("  if (!visibleFocus) return;");
    body.push("  visibleFocus = false;");
    body.push("  run();");
    body.push("};");
    body.push(`for (const trig of triggers) trig.addEventListener(${jsString(eventName)}, onFocus);`);
    body.push('for (const trig of triggers) trig.addEventListener("blur", onBlur);');
    body.push("const cleanup = () => {");
    body.push(
      `  for (const trig of triggers) trig.removeEventListener(${jsString(eventName)}, onFocus);`,
    );
    body.push('  for (const trig of triggers) trig.removeEventListener("blur", onBlur);');
  } else {
    body.push(`for (const trig of triggers) trig.addEventListener(${jsString(eventName)}, run);`);
    body.push("const cleanup = () => {");
    body.push(
      `  for (const trig of triggers) trig.removeEventListener(${jsString(eventName)}, run);`,
    );
  }
  body.push('  window.removeEventListener("pagehide", cleanup);');
  body.push("};");
  body.push('window.addEventListener("pagehide", cleanup, { once: true });');

  return {
    target: "gsap",
    css,
    js: wrapIife(indent, body),
    warnings: col.warnings.slice(),
    gaps: col.gaps.slice(),
  };
};

const synthesizeGsapOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const css = renderMicroReducedMotionCss([interaction]);
  const diff = buildStyleDiff(ex.rest, ex.settled, col);
  if (interaction.mechanism === "view-transition") {
    return synthesizeViewTransitionOutput(interaction, ex, diff, css, indent, col);
  }
  const attrDiff = buildAttrDiff(ex.rest.attrs, ex.settled.attrs, col);
  const forward = resolveTiming(interaction.timing, col, "gsap");
  const reverse = resolveReverseTiming(interaction, forward, col, "gsap");
  const vars = buildGsapVarsFromDiff(diff, col);
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const triggerSelector = sanitizeSelector(interaction.triggerSelector) ?? targetSelector;
  const extraNotes: string[] = [];
  if (attrDiff.dropped > 0) extraNotes.push("unsupported-css: unsafe DOM attribute dropped");
  if (attrDiff.truncated) extraNotes.push("budget-truncated: attribute state cap reached");
  if (vars.droppedReserved > 0) extraNotes.push("unsupported-css: reserved GSAP option key dropped");
  if (vars.droppedOutOfRange > 0) {
    extraNotes.push("unsupported-css: numeric GSAP value out of range dropped");
  }

  if (interaction.action === "pointer-path") {
    const pointerTiming = isRecord(interaction.timing)
      ? (interaction.timing as unknown as MotionTiming)
      : null;
    if (clampStaggerMs(pointerTiming?.staggerMs, col) !== null) {
      col.addGap("unsupported-css");
      col.warn("pointer-path stagger is not representable; ignored");
      extraNotes.push("unsupported-css: pointer-path stagger ignored");
    }
    if (forward.iterations !== null && forward.iterations !== 1) {
      col.addGap("unsupported-css");
      col.warn("pointer-path iterations are not representable; ignored");
      extraNotes.push("unsupported-css: pointer-path iterations ignored");
    }
    if (forward.direction !== null && forward.direction !== "normal") {
      col.addGap("unsupported-css");
      col.warn("pointer-path animation direction is not representable; ignored");
      extraNotes.push("unsupported-css: pointer-path animation direction ignored");
    }
    const comments = buildGapComments(diff, forward, reverse, false, "//", extraNotes);
    if (!targetSelector || !triggerSelector) {
      col.addGap("interaction-unreachable");
      col.warn("interaction selector rejected");
      return {
        target: "gsap",
        css,
        js: noopJs(indent, [...comments, "// interaction-unreachable: unsafe selector rejected"]),
        warnings: col.warnings.slice(),
        gaps: col.gaps.slice(),
      };
    }
    return synthesizePointerPathOutput(
      interaction,
      diff,
      attrDiff,
      vars.fromVars,
      forward,
      reverse,
      targetSelector,
      css,
      indent,
      col,
      comments,
    );
  }

  const forwardLoopParts = buildGsapLoop(forward, col, extraNotes);
  const reverseLoopParts =
    reverse && reverse !== forward ? buildGsapLoop(reverse, col, extraNotes) : forwardLoopParts;
  const timing = isRecord(interaction.timing)
    ? (interaction.timing as unknown as MotionTiming)
    : null;
  const staggerMs = clampStaggerMs(timing?.staggerMs, col);
  const staggerSec = staggerMs !== null ? seconds(staggerMs) : undefined;
  const segments = buildGsapChannelSegments(interaction, forward, col);
  let mergedSegments = segments;
  if (segments && segments.length > 0) {
    const covered = new Set<string>();
    for (const segment of segments) {
      for (const key of Object.keys(segment.fromVars)) covered.add(key);
      for (const key of Object.keys(segment.toVars)) covered.add(key);
    }
    const missingFrom: GsapVars = {};
    const missingTo: GsapVars = {};
    for (const key of Object.keys(vars.fromVars)) {
      const value = vars.fromVars[key];
      if (value !== undefined && !covered.has(key)) missingFrom[key] = value;
    }
    for (const key of Object.keys(vars.toVars)) {
      const value = vars.toVars[key];
      if (value !== undefined && !covered.has(key)) missingTo[key] = value;
    }
    if (Object.keys(missingFrom).length > 0 || Object.keys(missingTo).length > 0) {
      mergedSegments = segments.map((segment, index) =>
        index === 0
          ? {
              ...segment,
              fromVars: { ...missingFrom, ...segment.fromVars },
              toVars: { ...segment.toVars, ...missingTo },
            }
          : segment,
      );
    }
  }
  const comments = buildGapComments(diff, forward, reverse, false, "//", extraNotes);
  if (!targetSelector || !triggerSelector) {
    col.addGap("interaction-unreachable");
    col.warn("interaction selector rejected");
    return {
      target: "gsap",
      css,
      js: noopJs(indent, [...comments, "// interaction-unreachable: unsafe selector rejected"]),
      warnings: col.warnings.slice(),
      gaps: col.gaps.slice(),
    };
  }
  return synthesizeGsapEventsOutput(
    interaction,
    diff,
    attrDiff,
    vars.fromVars,
    vars.toVars,
    mergedSegments,
    forward,
    reverse,
    forwardLoopParts,
    reverseLoopParts,
    staggerSec,
    targetSelector,
    triggerSelector,
    css,
    indent,
    col,
    comments,
  );
};

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function synthesizeMicroInteraction(
  interaction: MotionInteraction,
  opts?: { indent?: string },
): MicroSynthesisOutput | null {
  try {
    const ex = extractInteraction(interaction);
    if (!ex) return null;
    const indent = resolveIndent(opts?.indent);
    const col = createCollector();
    if (ex.sourceTruncated) {
      col.addGap("budget-truncated");
      col.warn("input state/style data truncated");
    }
    const target = chooseMicroSynthesisTarget(interaction);
    if (target === "css") return synthesizeCssOutput(interaction, ex, indent, col);
    if (target === "waapi") return synthesizeWaapiOutput(interaction, ex, indent, col);
    return synthesizeGsapOutput(interaction, ex, indent, col);
  } catch {
    return null;
  }
}
