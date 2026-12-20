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
const MAX_INDENT = 40;
const SAFE_CSS_PROP_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const SAFE_ATTR_RE = /^[A-Za-z][A-Za-z0-9_.:-]*$/;
const SAFE_JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SAFE_WAAPI_KEY_RE = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|--[A-Za-z0-9_-]+)$/;
const NUM_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const CSS_EASE_KEYWORD_RE = /^(?:linear|ease|ease-in|ease-out|ease-in-out|step-start|step-end)$/i;
const CSS_EASE_FN_RE = /^(cubic-bezier|steps|linear)\(([^()]*)\)$/i;
const GSAP_EASE_RE = /^(?:power[1-4]?|sine|expo|circ|back|elastic|bounce)\.(?:in|out|inOut)(?:\([^()]*\))?$/;

const roundNumber = (value: number, digits = 4): number => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
};

const clampMs = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return roundNumber(Math.min(value, MAX_DURATION_MS), 2);
};

const clampDelayMs = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return roundNumber(Math.min(value, MAX_DELAY_MS), 2);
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

// ---------------------------------------------------------------------------
// Selectors and state helpers
// ---------------------------------------------------------------------------

const hasBalancedSyntax = (value: string, allowAttributeQuotes: boolean): boolean => {
  let quote = "";
  let bracketDepth = 0;
  const stack: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value.charAt(i);
    if (ch === "\\") return false;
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
  const cleaned = redacted
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > max) return null;
  if (/[{};@\\<!]/.test(cleaned)) return null;
  if (/\/\*|\*\//.test(cleaned)) return null;
  if (/url\s*\(/i.test(cleaned)) return null;
  if (!hasBalancedSyntax(cleaned, true)) return null;
  return cleaned;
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
    if (entry.settledValue !== undefined) settledDecls.push({ prop: entry.prop, value: entry.settledValue });
    if (
      entry.settledValue !== undefined &&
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
    if (typeof rawSettled === "string" && rawSettled.trim()) return true;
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
    evidence.fitError > 0.01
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
  const result = gsapEaseFromEvidence({
    raw: info.value,
    normalized: cssSafe ?? info.value,
    source: info.source === "fitted" ? "fitted" : "exact",
    fitError: typeof evidence?.fitError === "number" && Number.isFinite(evidence.fitError) ? evidence.fitError : 0,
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
  const durationMs = clampMs(timing?.durationMs);
  const durationUnmeasured = durationMs === null;
  if (durationUnmeasured) {
    col.addGap("unmeasured-duration");
    col.warn("duration unmeasured; emitting an instant state change");
  }
  const delayMs = clampDelayMs(timing?.delayMs);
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
  const iterations =
    typeof rawIterations === "number" && Number.isFinite(rawIterations) && rawIterations > 0
      ? roundNumber(Math.min(rawIterations, 1_000_000), 4)
      : null;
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
    if (keyframes.length > 2) return true;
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
  if (!ex.isSimpleTwoState) return false;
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

const formatGsapVars = (vars: GsapVars): string => {
  const parts: string[] = [];
  for (const key of Object.keys(vars)) {
    const rawValue = vars[key];
    if (rawValue === undefined) continue;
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

const buildSetStateLines = (switches: StateSwitch[]): string[] => {
  if (switches.length === 0) return [];
  const lines: string[] = ["const setState = (on) => {"];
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
  return lines;
};

// ---------------------------------------------------------------------------
// CSS synthesis
// ---------------------------------------------------------------------------

const synthesizeCssOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const diff = buildStyleDiff(ex.rest, ex.settled, col);
  const forward = resolveTiming(interaction.timing, col, "css");
  const reverse = resolveReverseTiming(interaction, forward, col, "css");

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

  const canAnimate = diff.animatableProps.length > 0;
  const forwardTransition =
    canAnimate && forward.durationMs !== null
      ? formatTransition(diff.animatableProps, forward.durationMs, forward.easing, forward.delayMs)
      : null;
  const reverseTransition =
    reverse !== null && canAnimate && reverse.durationMs !== null
      ? formatTransition(diff.animatableProps, reverse.durationMs, reverse.easing, reverse.delayMs)
      : null;

  const mediaBody: string[] = [];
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

  const lines: string[] = buildGapComments(diff, forward, reverse, selectorRejected, "/*");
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

const synthesizeWaapiOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const css = renderMicroReducedMotionCss([interaction]);
  const diff = buildStyleDiff(ex.rest, ex.settled, col);
  const forward = resolveTiming(interaction.timing, col, "waapi");
  const reverse = resolveReverseTiming(interaction, forward, col, "waapi");
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const comments = buildGapComments(diff, forward, reverse, false, "//");
  if (!targetSelector) {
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

  const fromFrame: Record<string, string> = {};
  const toFrame: Record<string, string> = {};
  for (const entry of diff.props) {
    if (entry.prop === "display" || entry.prop === "visibility") continue;
    const key = entry.prop.startsWith("--")
      ? entry.prop
      : entry.prop.replace(/-+([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
    if (!SAFE_WAAPI_KEY_RE.test(key)) continue;
    if (entry.restValue !== undefined) fromFrame[key] = entry.restValue;
    if (entry.settledValue !== undefined) toFrame[key] = entry.settledValue;
  }
  if (Object.keys(fromFrame).length === 0 && Object.keys(toFrame).length === 0) {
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
  body.push(
    'if (!el || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push("const frames = [");
  body.push(`  ${formatStringObject(fromFrame)},`);
  body.push(`  ${formatStringObject(toFrame)}`);
  body.push("];");
  body.push(`const timing = ${formatWaapiTiming(forward)};`);
  body.push(`const reverseTiming = ${formatWaapiTiming(reverse ?? forward)};`);
  body.push("let anim = null;");
  body.push("let active = false;");
  const setStateLines = buildSetStateLines(switches);
  body.push(...setStateLines);
  body.push("const playForward = () => {");
  if (switches.length > 0) body.push("  setState(true);");
  body.push("  active = true;");
  body.push("  if (anim) anim.cancel();");
  body.push("  anim = el.animate(frames, timing);");
  body.push("};");
  body.push("const playBackward = () => {");
  if (switches.length > 0) body.push("  setState(false);");
  body.push("  active = false;");
  body.push("  if (anim) anim.cancel();");
  if (interaction.reverse === true) {
    body.push("  anim = el.animate([frames[1], frames[0]], reverseTiming);");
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
    listeners.push({ event: "focus", handler: "playForward" });
    listeners.push({ event: "blur", handler: "playBackward" });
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
    body.push(`el.addEventListener(${jsString(entry.event)}, ${entry.handler});`);
  }
  body.push("const cleanup = () => {");
  for (const entry of listeners) {
    body.push(`  el.removeEventListener(${jsString(entry.event)}, ${entry.handler});`);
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

const buildGsapVarsFromDiff = (diff: StyleDiff): { fromVars: GsapVars; toVars: GsapVars } => {
  const restStyles: Record<string, string> = {};
  const settledStyles: Record<string, string> = {};
  for (const entry of diff.props) {
    if (entry.prop === "display" || entry.prop === "visibility") continue;
    if (entry.restValue !== undefined) restStyles[entry.prop] = entry.restValue;
    if (entry.settledValue !== undefined) settledStyles[entry.prop] = entry.settledValue;
  }
  return { fromVars: stylesToGsapVars(restStyles), toVars: stylesToGsapVars(settledStyles) };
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
  forward: TimingPlan,
  reverse: TimingPlan | null,
  targetSelector: string,
  css: string,
  indent: string,
  col: SynthesisCollector,
  comments: string[],
): MicroSynthesisOutput => {
  const { fromVars } = buildGsapVarsFromDiff(diff);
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

  const body: string[] = [...comments];
  body.push(`const el = document.querySelector(${jsString(targetSelector)});`);
  body.push(
    'if (!el || typeof gsap === "undefined" || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push("let raf = 0;");
  body.push("let tx = 0;");
  body.push("let ty = 0;");
  body.push(`const restX = ${restX};`);
  body.push(`const restY = ${restY};`);
  if (canTween) {
    body.push(
      `const xTo = gsap.quickTo(el, "x", { duration: ${forwardDuration}, ease: ${jsString(forwardEase)} });`,
    );
    body.push(
      `const yTo = gsap.quickTo(el, "y", { duration: ${forwardDuration}, ease: ${jsString(forwardEase)} });`,
    );
  } else {
    body.push("const xTo = null;");
    body.push("const yTo = null;");
  }
  body.push("const move = (event) => {");
  body.push("  const rect = el.getBoundingClientRect();");
  body.push("  tx = event.clientX - (rect.left + rect.width / 2);");
  body.push("  ty = event.clientY - (rect.top + rect.height / 2);");
  body.push("  if (raf) return;");
  body.push("  raf = window.requestAnimationFrame(() => {");
  body.push("    raf = 0;");
  body.push("    if (xTo && yTo) { xTo(tx); yTo(ty); }");
  body.push("    else { gsap.set(el, { x: tx, y: ty }); }");
  body.push("  });");
  body.push("};");
  body.push("const leave = () => {");
  body.push("  if (raf) { window.cancelAnimationFrame(raf); raf = 0; }");
  if (canReverseTween) {
    body.push(
      `  gsap.to(el, { x: restX, y: restY, duration: ${reverseDuration}, ease: ${jsString(reverseEase)} });`,
    );
  } else {
    body.push("  gsap.set(el, { x: restX, y: restY });");
  }
  body.push("};");
  body.push('el.addEventListener("pointermove", move);');
  body.push('el.addEventListener("pointerleave", leave);');
  body.push("const cleanup = () => {");
  body.push('  el.removeEventListener("pointermove", move);');
  body.push('  el.removeEventListener("pointerleave", leave);');
  body.push('  window.removeEventListener("pagehide", cleanup);');
  body.push("  if (raf) { window.cancelAnimationFrame(raf); raf = 0; }");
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
  forward: TimingPlan,
  reverse: TimingPlan | null,
  targetSelector: string,
  css: string,
  indent: string,
  col: SynthesisCollector,
  comments: string[],
): MicroSynthesisOutput => {
  const { fromVars, toVars } = buildGsapVarsFromDiff(diff);
  const forwardVars: GsapVars = {
    ...toVars,
    duration: seconds(forward.durationMs),
    delay: seconds(forward.delayMs),
    ease: forward.easing,
  };
  const backwardVars: GsapVars = reverse
    ? {
        ...fromVars,
        duration: seconds(reverse.durationMs),
        delay: seconds(reverse.delayMs),
        ease: reverse.easing,
      }
    : { ...fromVars };
  const switches = displaySwitches(diff);

  const body: string[] = [...comments];
  body.push(`const el = document.querySelector(${jsString(targetSelector)});`);
  body.push(
    'if (!el || typeof gsap === "undefined" || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push(`const fromVars = ${formatGsapVars(fromVars)};`);
  body.push(`const toVars = ${formatGsapVars(forwardVars)};`);
  body.push(`const backVars = ${formatGsapVars(backwardVars)};`);
  body.push("let active = false;");
  body.push(...buildSetStateLines(switches));
  body.push("const playForward = () => {");
  if (switches.length > 0) body.push("  setState(true);");
  body.push("  active = true;");
  body.push("  gsap.fromTo(el, fromVars, toVars);");
  body.push("};");
  body.push("const playBackward = () => {");
  if (switches.length > 0) body.push("  setState(false);");
  body.push("  active = false;");
  if (interaction.reverse === true) {
    body.push("  gsap.to(el, backVars);");
  } else {
    body.push("  gsap.set(el, fromVars);");
  }
  body.push("};");

  const listeners: { event: string; handler: string }[] = [];
  const action = interaction.action;
  if (action === "hover") {
    listeners.push({ event: "mouseenter", handler: "playForward" });
    listeners.push({ event: "mouseleave", handler: "playBackward" });
  } else if (action === "focus-visible") {
    listeners.push({ event: "focus", handler: "playForward" });
    listeners.push({ event: "blur", handler: "playBackward" });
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
    body.push(`el.addEventListener(${jsString(entry.event)}, ${entry.handler});`);
  }
  body.push("const cleanup = () => {");
  for (const entry of listeners) {
    body.push(`  el.removeEventListener(${jsString(entry.event)}, ${entry.handler});`);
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

const sanitizeAttrValue = (raw: string): string =>
  redactMotionText(raw, MAX_VALUE)
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();

const synthesizeViewTransitionOutput = (
  interaction: MotionInteraction,
  ex: ExtractedInteraction,
  diff: StyleDiff,
  css: string,
  indent: string,
  col: SynthesisCollector,
): MicroSynthesisOutput => {
  const forward = resolveTiming(interaction.timing, col, "css");
  const reverse = resolveReverseTiming(interaction, forward, col, "css");
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const triggerSelector = sanitizeSelector(interaction.triggerSelector) ?? targetSelector;
  const comments = buildGapComments(diff, forward, reverse, false, "//");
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

  const restStyles: Record<string, string | null> = {};
  const settledStyles: Record<string, string | null> = {};
  for (const entry of diff.props) {
    restStyles[entry.prop] = entry.restValue ?? null;
    settledStyles[entry.prop] = entry.settledValue ?? null;
  }
  const restAttrs: Record<string, string | null> = {};
  const settledAttrs: Record<string, string | null> = {};
  const attrKeys = Array.from(
    new Set([...Object.keys(ex.rest.attrs), ...Object.keys(ex.settled.attrs)]),
  ).sort();
  let attrTruncated = attrKeys.length > MAX_PROPS;
  let usedAttrs = 0;
  for (const key of attrKeys) {
    if (ex.rest.attrs[key] === ex.settled.attrs[key]) continue;
    if (!SAFE_ATTR_RE.test(key) || key.length > MAX_LABEL) continue;
    if (usedAttrs >= MAX_PROPS) {
      attrTruncated = true;
      break;
    }
    const restRaw = ex.rest.attrs[key];
    const settledRaw = ex.settled.attrs[key];
    restAttrs[key] = restRaw === undefined ? null : sanitizeAttrValue(restRaw);
    settledAttrs[key] = settledRaw === undefined ? null : sanitizeAttrValue(settledRaw);
    usedAttrs++;
  }
  if (attrTruncated) {
    col.addGap("budget-truncated");
    col.warn("attribute state cap reached; extra attributes dropped");
  }

  const body: string[] = [...comments];
  body.push(`const el = document.querySelector(${jsString(targetSelector)});`);
  body.push(`const trigger = document.querySelector(${jsString(triggerSelector)});`);
  body.push(
    'if (!el || !trigger || (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) return;',
  );
  body.push(
    `const rest = { styles: ${formatNullableStringObject(restStyles)}, attrs: ${formatNullableStringObject(restAttrs)} };`,
  );
  body.push(
    `const settled = { styles: ${formatNullableStringObject(settledStyles)}, attrs: ${formatNullableStringObject(settledAttrs)} };`,
  );
  body.push("const apply = (state) => {");
  body.push("  for (const key of Object.keys(state.styles)) {");
  body.push("    const value = state.styles[key];");
  body.push("    if (value === null) el.style.removeProperty(key);");
  body.push("    else el.style.setProperty(key, value);");
  body.push("  }");
  body.push("  for (const key of Object.keys(state.attrs)) {");
  body.push("    const value = state.attrs[key];");
  body.push("    if (value === null) el.removeAttribute(key);");
  body.push("    else el.setAttribute(key, value);");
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
  body.push(`trigger.addEventListener(${jsString(eventName)}, run);`);
  body.push("const cleanup = () => {");
  body.push(`  trigger.removeEventListener(${jsString(eventName)}, run);`);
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
  const forward = resolveTiming(interaction.timing, col, "gsap");
  const reverse = resolveReverseTiming(interaction, forward, col, "gsap");
  const targetSelector = sanitizeSelector(interaction.targetSelector);
  const comments = buildGapComments(diff, forward, reverse, false, "//");
  if (!targetSelector) {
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
  if (interaction.action === "pointer-path") {
    return synthesizePointerPathOutput(
      interaction,
      diff,
      forward,
      reverse,
      targetSelector,
      css,
      indent,
      col,
      comments,
    );
  }
  return synthesizeGsapEventsOutput(
    interaction,
    diff,
    forward,
    reverse,
    targetSelector,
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
