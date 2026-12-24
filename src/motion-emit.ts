// Pure, deterministic CSS emitters for captured motion evidence: scroll-driven
// CSS targeting, initial-state CSS, and reduced-motion resets. Captured labels
// and style values are untrusted; redact first, then validate/escape.

import type { MotionManifest, MotionTrigger } from "./motion-manifest.js";
import type { MotionPropertyChannel } from "./motion-evidence.js";
import { MOTION_EVIDENCE_LIMITS, redactMotionLabel, redactMotionStyle } from "./motion-evidence.js";
import { gsapEaseFromEvidence } from "./motion-synthesis.js";

const MAX_CSS_SELECTOR_CHARS = 200;
const MAX_CSS_VALUE_CHARS = 160;
const MAX_CSS_DECLS = 16;
const MAX_CSS_RULES = 200;
const MAX_CSS_PROP_CHARS = 80;
const MAX_CSS_CHANNELS = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
const MAX_CSS_KEYFRAMES = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
const MAX_CSS_LEGACY_KEYFRAMES = 64;
const MAX_CSS_FRAMES = 64;
const MAX_CSS_SOURCE_ENTRIES = 64;
const MAX_CSS_GAP_WARNINGS = 30;
const SAFE_CSS_PROP_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const PX_LIMIT = 1e9;

const roundNumber = (value: number, digits = 4): number => {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
};

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const clampPx = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value)
    ? roundNumber(Math.max(0, Math.min(PX_LIMIT, value)), 2)
    : null;

const escapeCssText = (value: string): string =>
  value
    .replace(/\u0000/g, "")
    .replace(/[\u2028\u2029\r\n\f\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/</g, "\\3c ");

const hasBalancedCssSyntax = (value: string): boolean => {
  let quote = "";
  const stack: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\") {
      if (i + 1 >= value.length) return false;
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[") {
      stack.push(ch);
      continue;
    }
    if (ch === ")" || ch === "]") {
      const expected = ch === ")" ? "(" : "[";
      if (stack.pop() !== expected) return false;
    }
  }
  return quote === "" && stack.length === 0;
};

const sanitizeCssSelector = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const cleaned = redactMotionLabel(raw.trim(), MAX_CSS_SELECTOR_CHARS);
  if (!cleaned) return null;
  if (/[{};@]/.test(cleaned)) return null;
  if (/\/\*|\*\//.test(cleaned)) return null;
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  if (!hasBalancedCssSyntax(cleaned)) return null;
  const escaped = escapeCssText(cleaned.replace(/\s+/g, " ").trim());
  return escaped || null;
};

const normalizeCssProp = (rawKey: unknown): string | null => {
  if (typeof rawKey !== "string") return null;
  let key = rawKey.trim();
  if (!key) return null;
  if (/^[a-z][A-Za-z0-9]*$/.test(key) && /[A-Z]/.test(key)) {
    key = key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  }
  if (key.length > MAX_CSS_PROP_CHARS || !SAFE_CSS_PROP_RE.test(key)) return null;
  return key;
};

const sanitizeCssValue = (raw: unknown): string | null => {
  const rawText =
    typeof raw === "number"
      ? Number.isFinite(raw)
        ? String(raw)
        : ""
      : typeof raw === "string"
        ? raw
        : "";
  if (!rawText.trim()) return null;
  let value = redactMotionStyle(rawText, MAX_CSS_VALUE_CHARS);
  value = value
    .replace(/\u0000/g, "")
    .replace(/[\u2028\u2029\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!value) return null;
  if (value.length > MAX_CSS_VALUE_CHARS) value = value.slice(0, MAX_CSS_VALUE_CHARS).trim();
  if (!value) return null;
  if (/[;{}]/.test(value)) return null;
  if (/\/\*|\*\//.test(value)) return null;
  if (/(?:expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|@import)/i.test(value)) return null;
  if (!hasBalancedCssSyntax(value)) return null;
  return escapeCssText(value);
};

interface CssDeclaration {
  prop: string;
  value: string;
}

interface ExtractedDeclarations {
  declarations: CssDeclaration[];
  skipped: number;
}

interface DeclAccumulator {
  map: Map<string, string>;
  transformParts: Map<string, string>;
  skipped: number;
}

const createAcc = (): DeclAccumulator => ({
  map: new Map(),
  transformParts: new Map(),
  skipped: 0,
});

const TRANSFORM_PART_ORDER = ["x", "y", "z", "scaleX", "scaleY", "scale", "rotate", "skewX", "skewY"];

const TRANSFORM_PART_SPEC: Record<string, { key: string; fn: string; unit: string }> = {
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

const numericValue = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
};

const addTransformScalar = (acc: DeclAccumulator, property: string, value: unknown): boolean => {
  const spec = TRANSFORM_PART_SPEC[property];
  if (!spec) return false;
  const n = numericValue(value);
  if (n === null) {
    acc.skipped += 1;
    return true;
  }
  if (!acc.transformParts.has(spec.key)) {
    acc.transformParts.set(spec.key, `${spec.fn}(${roundNumber(n, 4)}${spec.unit})`);
  }
  return true;
};

const addChannelEntry = (acc: DeclAccumulator, property: string, value: unknown): void => {
  const prop = property.trim();
  if (!prop) {
    acc.skipped += 1;
    return;
  }
  if (addTransformScalar(acc, prop, value)) return;
  const cssProp = normalizeCssProp(prop);
  if (!cssProp) {
    acc.skipped += 1;
    return;
  }
  const cssValue = sanitizeCssValue(value);
  if (!cssValue) {
    acc.skipped += 1;
    return;
  }
  if (!acc.map.has(cssProp) && acc.map.size < MAX_CSS_DECLS) acc.map.set(cssProp, cssValue);
};

const addStyleEntry = (acc: DeclAccumulator, rawKey: string, rawValue: unknown): void => {
  const key = rawKey.trim();
  if (!key) return;
  if (addTransformScalar(acc, key, rawValue)) return;
  const cssProp = normalizeCssProp(key);
  if (!cssProp) {
    acc.skipped += 1;
    return;
  }
  const cssValue = sanitizeCssValue(rawValue);
  if (!cssValue) {
    acc.skipped += 1;
    return;
  }
  if (!acc.map.has(cssProp) && acc.map.size < MAX_CSS_DECLS) acc.map.set(cssProp, cssValue);
};

const finalizeAcc = (acc: DeclAccumulator): ExtractedDeclarations => {
  if (acc.transformParts.size > 0 && !acc.map.has("transform") && acc.map.size < MAX_CSS_DECLS) {
    const parts = TRANSFORM_PART_ORDER.flatMap((key) => {
      const part = acc.transformParts.get(key);
      return part ? [part] : [];
    });
    if (parts.length > 0) acc.map.set("transform", parts.join(" "));
  }
  return {
    declarations: Array.from(acc.map, ([prop, value]) => ({ prop, value })),
    skipped: acc.skipped,
  };
};

const buildStylesDeclarations = (styles: unknown): ExtractedDeclarations => {
  const acc = createAcc();
  if (!styles || typeof styles !== "object" || Array.isArray(styles)) {
    return { declarations: [], skipped: 0 };
  }
  const entries = Object.entries(styles as Record<string, unknown>).slice(0, MAX_CSS_SOURCE_ENTRIES);
  for (const [key, value] of entries) {
    addStyleEntry(acc, key, value);
  }
  return finalizeAcc(acc);
};

const mergeDeclarations = (...lists: CssDeclaration[][]): CssDeclaration[] => {
  const merged: CssDeclaration[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const decl of list) {
      if (merged.length >= MAX_CSS_DECLS) return merged;
      if (seen.has(decl.prop)) continue;
      seen.add(decl.prop);
      merged.push(decl);
    }
  }
  return merged;
};

const channelFirstFrame = (
  channel: MotionPropertyChannel,
): { offset: number; value: unknown; easing?: string } | null => {
  const keyframes = Array.isArray(channel.keyframes) ? channel.keyframes.slice(0, MAX_CSS_KEYFRAMES) : [];
  for (const kf of keyframes) {
    if (!kf || typeof kf.offset !== "number" || !Number.isFinite(kf.offset)) continue;
    if (clamp01(kf.offset) === 0) {
      return {
        offset: 0,
        value: kf.value,
        ...(typeof kf.easing === "string" && kf.easing.trim() ? { easing: kf.easing.trim() } : {}),
      };
    }
  }
  return null;
};

const channelLastFrame = (
  channel: MotionPropertyChannel,
): { offset: number; value: unknown; easing?: string } | null => {
  const keyframes = Array.isArray(channel.keyframes) ? channel.keyframes.slice(0, MAX_CSS_KEYFRAMES) : [];
  let best: { offset: number; value: unknown; easing?: string } | null = null;
  const distinctOffsets = new Set<number>();
  for (const kf of keyframes) {
    if (!kf || typeof kf.offset !== "number" || !Number.isFinite(kf.offset)) continue;
    if (typeof channel.property !== "string" || !channelEntryAccepted(channel.property, kf.value)) continue;
    const offset = clamp01(kf.offset);
    distinctOffsets.add(offset);
    if (!best || offset >= best.offset) {
      best = {
        offset,
        value: kf.value,
        ...(typeof kf.easing === "string" && kf.easing.trim() ? { easing: kf.easing.trim() } : {}),
      };
    }
  }
  return distinctOffsets.size >= 2 ? best : null;
};

const channelFrameDeclarations = (
  channels: unknown,
  which: "first" | "last",
): ExtractedDeclarations => {
  if (!Array.isArray(channels) || channels.length === 0) return { declarations: [], skipped: 0 };
  const acc = createAcc();
  for (const rawChannel of channels.slice(0, MAX_CSS_CHANNELS)) {
    if (!rawChannel || typeof rawChannel !== "object") continue;
    const channel = rawChannel as MotionPropertyChannel;
    if (typeof channel.property !== "string") {
      acc.skipped += 1;
      continue;
    }
    const frame = which === "first" ? channelFirstFrame(channel) : channelLastFrame(channel);
    if (!frame) continue;
    addChannelEntry(acc, channel.property, frame.value);
  }
  return finalizeAcc(acc);
};

const legacyKeyframe = (trigger: MotionTrigger, which: "first" | "last"): ExtractedDeclarations => {
  const keyframes = Array.isArray(trigger.keyframes) ? trigger.keyframes.slice(0, MAX_CSS_LEGACY_KEYFRAMES) : [];
  let selected: { progress: number; styles: Record<string, string> } | null = null;
  for (const kf of keyframes) {
    if (!kf || typeof kf.progress !== "number" || !Number.isFinite(kf.progress)) continue;
    const progress = clamp01(kf.progress);
    if (which === "first") {
      if (progress === 0 && !selected) selected = { progress, styles: kf.styles };
    } else if (!selected || progress >= selected.progress) {
      selected = { progress, styles: kf.styles };
    }
  }
  if (!selected) return { declarations: [], skipped: 0 };
  return buildStylesDeclarations(selected.styles);
};

const channelsHaveFinalFrame = (channels: unknown): boolean => {
  if (!Array.isArray(channels)) return false;
  for (const rawChannel of channels.slice(0, MAX_CSS_CHANNELS)) {
    if (!rawChannel || typeof rawChannel !== "object") continue;
    const channel = rawChannel as MotionPropertyChannel;
    const offsets: number[] = [];
    for (const kf of (Array.isArray(channel.keyframes) ? channel.keyframes : []).slice(0, MAX_CSS_KEYFRAMES)) {
      if (!kf || typeof kf.offset !== "number" || !Number.isFinite(kf.offset)) continue;
      offsets.push(clamp01(kf.offset));
    }
    if (offsets.length >= 2 && Math.max(...offsets) > Math.min(...offsets)) return true;
  }
  return false;
};

const legacyHasFinalFrame = (trigger: MotionTrigger): boolean => {
  const offsets: number[] = [];
  for (const kf of (Array.isArray(trigger.keyframes) ? trigger.keyframes : []).slice(0, MAX_CSS_LEGACY_KEYFRAMES)) {
    if (!kf || typeof kf.progress !== "number" || !Number.isFinite(kf.progress)) continue;
    offsets.push(clamp01(kf.progress));
  }
  return offsets.length >= 2 && Math.max(...offsets) > Math.min(...offsets);
};

const hasCapturedFinalFrame = (trigger: MotionTrigger): boolean =>
  channelsHaveFinalFrame(trigger.channels) || legacyHasFinalFrame(trigger);

const firstFrameDeclarations = (trigger: MotionTrigger): ExtractedDeclarations => {
  const channelResult = channelFrameDeclarations(trigger.channels, "first");
  const legacyResult = legacyKeyframe(trigger, "first");
  const declarations = mergeDeclarations(channelResult.declarations, legacyResult.declarations);
  return { declarations, skipped: channelResult.skipped + legacyResult.skipped };
};

const finalFrameDeclarations = (trigger: MotionTrigger): ExtractedDeclarations => {
  if (!hasCapturedFinalFrame(trigger)) return { declarations: [], skipped: 0 };
  const channelResult = channelsHaveFinalFrame(trigger.channels)
    ? channelFrameDeclarations(trigger.channels, "last")
    : { declarations: [], skipped: 0 };
  const legacyResult = legacyHasFinalFrame(trigger)
    ? legacyKeyframe(trigger, "last")
    : { declarations: [], skipped: 0 };
  const declarations = mergeDeclarations(channelResult.declarations, legacyResult.declarations);
  return { declarations, skipped: channelResult.skipped + legacyResult.skipped };
};

// ---------------------------------------------------------------------------
// CSS easing validation / approximation
// ---------------------------------------------------------------------------

interface CssEase {
  css: string;
  approximate: boolean;
  raw: string;
}

const GSAP_TOKEN_CSS_EASE: Record<string, string> = {
  "power1.in": "cubic-bezier(0.55, 0.085, 0.68, 0.53)",
  "power1.out": "cubic-bezier(0.25, 0.46, 0.45, 0.94)",
  "power1.inOut": "cubic-bezier(0.455, 0.03, 0.515, 0.955)",
  "power2.in": "cubic-bezier(0.55, 0.055, 0.675, 0.19)",
  "power2.out": "cubic-bezier(0.215, 0.61, 0.355, 1)",
  "power2.inOut": "cubic-bezier(0.645, 0.045, 0.355, 1)",
  "power3.in": "cubic-bezier(0.895, 0.03, 0.685, 0.22)",
  "power3.out": "cubic-bezier(0.165, 0.84, 0.44, 1)",
  "power3.inOut": "cubic-bezier(0.77, 0, 0.175, 1)",
  "power4.in": "cubic-bezier(0.755, 0.05, 0.855, 0.06)",
  "power4.out": "cubic-bezier(0.23, 1, 0.32, 1)",
  "power4.inOut": "cubic-bezier(0.86, 0, 0.07, 1)",
  "sine.in": "cubic-bezier(0.47, 0, 0.745, 0.715)",
  "sine.out": "cubic-bezier(0.39, 0.575, 0.565, 1)",
  "sine.inOut": "cubic-bezier(0.445, 0.05, 0.55, 0.95)",
  "expo.in": "cubic-bezier(0.95, 0.05, 0.795, 0.035)",
  "expo.out": "cubic-bezier(0.19, 1, 0.22, 1)",
  "expo.inOut": "cubic-bezier(1, 0, 0, 1)",
  "circ.in": "cubic-bezier(0.6, 0.04, 0.98, 0.335)",
  "circ.out": "cubic-bezier(0.075, 0.82, 0.165, 1)",
  "circ.inOut": "cubic-bezier(0.785, 0.135, 0.15, 0.86)",
  "back.in": "cubic-bezier(0.6, -0.28, 0.735, 0.045)",
  "back.out": "cubic-bezier(0.175, 0.885, 0.32, 1.275)",
  "back.inOut": "cubic-bezier(0.68, -0.55, 0.265, 1.55)",
  "elastic.in": "cubic-bezier(0.5, -0.5, 0.8, 1.5)",
  "elastic.out": "cubic-bezier(0.2, 1.5, 0.5, 0.5)",
  "elastic.inOut": "cubic-bezier(0.5, -0.5, 0.5, 1.5)",
  "bounce.in": "cubic-bezier(0.5, 0.05, 0.75, 0.5)",
  "bounce.out": "cubic-bezier(0.25, 0.5, 0.5, 0.95)",
  "bounce.inOut": "cubic-bezier(0.75, 0.05, 0.25, 0.95)",
};
const FALLBACK_CSS_EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

const parseNumberToken = (token: string): number | null => {
  const trimmed = token.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
};

const validateCubicBezierCss = (raw: string): string | null => {
  const match = /^cubic-bezier\(\s*([^)]*)\)$/i.exec(raw);
  if (!match) return null;
  const parts = match[1]!.split(",").map((part) => part.trim());
  if (parts.length !== 4) return null;
  const nums = parts.map(parseNumberToken);
  if (nums.some((n) => n === null)) return null;
  const [x1, , x2] = nums as [number, number, number, number];
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) return null;
  return raw.trim();
};

const validateStepsCss = (raw: string): string | null => {
  const match = /^steps\(\s*([^)]*)\)$/i.exec(raw);
  if (!match) return null;
  const parts = match[1]!.split(",").map((part) => part.trim());
  if (parts.length < 1 || parts.length > 2) return null;
  if (!/^\d+$/.test(parts[0]!)) return null;
  const n = Number(parts[0]);
  if (!Number.isSafeInteger(n) || n < 1 || n > 100_000) return null;
  if (parts.length === 2) {
    const jump = parts[1]!.toLowerCase();
    if (
      !["jump-start", "jump-end", "jump-none", "jump-both", "start", "end", "none", "both"].includes(jump)
    ) {
      return null;
    }
  }
  return raw.trim();
};

const validateLinearCss = (raw: string): string | null => {
  const match = /^linear\(\s*([^)]*)\)$/i.exec(raw);
  if (!match) return null;
  if (!/^[-+0-9.eE%,\s]+$/.test(match[1]!)) return null;
  const stops = match[1]!.split(",").map((part) => part.trim());
  if (stops.length < 1 || stops.length > 256) return null;
  for (const stop of stops) {
    const tokens = stop.split(/\s+/).filter(Boolean);
    if (tokens.length < 1 || tokens.length > 2) return null;
    if (parseNumberToken(tokens[0]!) === null) return null;
    if (tokens[1] !== undefined) {
      const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(tokens[1]!);
      if (!pct) return null;
      const p = Number(pct[1]);
      if (!Number.isFinite(p) || p < 0 || p > 100) return null;
    }
  }
  return raw.trim();
};

const parseCssEasing = (raw: unknown): CssEase | null => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[;{}<>]/.test(trimmed) || /[\r\n\u2028\u2029]/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "linear") return { css: "linear", approximate: false, raw: trimmed };
  if (["ease", "ease-in", "ease-out", "ease-in-out", "step-start", "step-end"].includes(lower)) {
    return { css: lower, approximate: false, raw: trimmed };
  }
  const cubic = validateCubicBezierCss(trimmed);
  if (cubic) return { css: cubic, approximate: false, raw: trimmed };
  const steps = validateStepsCss(trimmed);
  if (steps) return { css: steps, approximate: false, raw: trimmed };
  const linear = validateLinearCss(trimmed);
  if (linear) return { css: linear, approximate: false, raw: trimmed };
  const gsap = gsapEaseFromEvidence({ raw: trimmed, normalized: trimmed, source: "exact", fitError: 0 });
  if (gsap.approximate || gsap.ease === "none") return null;
  const base = gsap.ease.replace(/\([^)]*\)$/, "");
  const mapped = GSAP_TOKEN_CSS_EASE[base];
  return {
    css: mapped ?? FALLBACK_CSS_EASE,
    approximate: true,
    raw: trimmed,
  };
};

const triggerEasingCandidates = (trigger: MotionTrigger): string[] => {
  const values: string[] = [];
  if (trigger.easeEvidence && typeof trigger.easeEvidence === "object") {
    const ev = trigger.easeEvidence;
    const value =
      (typeof ev.normalized === "string" && ev.normalized.trim()) ||
      (typeof ev.raw === "string" && ev.raw.trim()) ||
      "";
    if (value) values.push(value);
  }
  if (typeof trigger.ease === "string" && trigger.ease.trim()) values.push(trigger.ease.trim());
  if (Array.isArray(trigger.channels)) {
    for (const channel of trigger.channels.slice(0, MAX_CSS_CHANNELS)) {
      if (!channel || !Array.isArray(channel.keyframes)) continue;
      for (const kf of channel.keyframes.slice(0, MAX_CSS_KEYFRAMES)) {
        if (kf && typeof kf.easing === "string" && kf.easing.trim()) values.push(kf.easing.trim());
      }
    }
  }
  return values;
};

const triggerHasNonExactEasing = (trigger: MotionTrigger): boolean => {
  const hasEvidence = Boolean(trigger.easeEvidence && typeof trigger.easeEvidence === "object");
  if (hasEvidence) {
    const ev = trigger.easeEvidence!;
    if (ev.source === "unknown" || ev.source === "default") return true;
    const value =
      (typeof ev.normalized === "string" && ev.normalized.trim()) ||
      (typeof ev.raw === "string" && ev.raw.trim()) ||
      "";
    const parsed = parseCssEasing(value);
    if (!parsed || parsed.approximate) return true;
  }
  const hasTriggerEase = typeof trigger.ease === "string" && Boolean(trigger.ease.trim());
  if (!hasEvidence && hasTriggerEase) {
    const parsed = parseCssEasing(trigger.ease);
    if (!parsed || parsed.approximate) return true;
  }
  let sawChannelEasing = false;
  if (Array.isArray(trigger.channels)) {
    for (const channel of trigger.channels.slice(0, MAX_CSS_CHANNELS)) {
      if (!channel || !Array.isArray(channel.keyframes)) continue;
      for (const kf of channel.keyframes.slice(0, MAX_CSS_KEYFRAMES)) {
        if (!kf || typeof kf.easing !== "string" || !kf.easing.trim()) continue;
        if (typeof kf.offset !== "number" || !Number.isFinite(kf.offset) || clamp01(kf.offset) >= 1) {
          continue;
        }
        sawChannelEasing = true;
        const parsed = parseCssEasing(kf.easing.trim());
        if (!parsed || parsed.approximate) return true;
      }
    }
  }
  if (!hasEvidence && !hasTriggerEase && !sawChannelEasing) return true;
  return false;
};

const resolveTriggerCssEasing = (trigger: MotionTrigger): CssEase | null => {
  if (trigger.easeEvidence && typeof trigger.easeEvidence === "object") {
    const ev = trigger.easeEvidence;
    if (ev.source === "unknown" || ev.source === "default") return null;
    const value =
      (typeof ev.normalized === "string" && ev.normalized.trim()) ||
      (typeof ev.raw === "string" && ev.raw.trim()) ||
      "";
    const parsed = parseCssEasing(value);
    if (!parsed) return null;
    const fittedApprox =
      ev.source === "fitted" &&
      !(typeof ev.fitError === "number" && Number.isFinite(ev.fitError) && ev.fitError <= 0.01);
    return { ...parsed, approximate: parsed.approximate || fittedApprox };
  }
  if (typeof trigger.ease === "string" && trigger.ease.trim()) {
    const parsed = parseCssEasing(trigger.ease.trim());
    if (!parsed) return null;
    return parsed;
  }
  if (Array.isArray(trigger.channels)) {
    for (const channel of trigger.channels.slice(0, MAX_CSS_CHANNELS)) {
      if (!channel || !Array.isArray(channel.keyframes)) continue;
      for (const kf of channel.keyframes.slice(0, MAX_CSS_KEYFRAMES)) {
        if (kf && typeof kf.easing === "string" && kf.easing.trim()) {
          const parsed = parseCssEasing(kf.easing.trim());
          if (parsed) return parsed;
        }
      }
    }
  }
  return null;
};

// ---------------------------------------------------------------------------
// Target selection and CSS scroll animation
// ---------------------------------------------------------------------------

interface CssKeyframeFrame {
  offset: number;
  declarations: CssDeclaration[];
  easing?: string;
}

interface CssKeyframeCollection {
  frames: CssKeyframeFrame[];
  skipped: number;
  conflict: boolean;
  warnings: string[];
}

const sampleFrames = (frames: CssKeyframeFrame[], max: number): CssKeyframeFrame[] => {
  if (frames.length <= max) return frames;
  const sampled: CssKeyframeFrame[] = [];
  for (let i = 0; i < max; i++) {
    const index = Math.round((i * (frames.length - 1)) / (max - 1));
    const frame = frames[index];
    if (frame) sampled.push(frame);
  }
  return sampled;
};

const cssEasingKey = (css: string): string => css.replace(/\s+/g, "").toLowerCase();

const channelEntryAccepted = (property: string, value: unknown): boolean => {
  const prop = property.trim();
  if (!prop) return false;
  if (TRANSFORM_PART_SPEC[prop]) return numericValue(value) !== null;
  const cssProp = normalizeCssProp(prop);
  if (!cssProp) return false;
  return sanitizeCssValue(value) !== null;
};

const collectCssKeyframes = (
  trigger: MotionTrigger,
  fallbackEasing?: CssEase | null,
): CssKeyframeCollection => {
  let skipped = 0;
  let truncated = false;
  let conflict = false;
  const warnings: string[] = [];
  const channelAccs = new Map<number, DeclAccumulator>();
  const channelEasings = new Map<number, string>();
  const easingSets = new Map<number, Set<string>>();
  const channelMetas: { offset: number; explicit: string | null }[][] = [];
  const allChannels = Array.isArray(trigger.channels) ? trigger.channels : [];
  if (allChannels.length > MAX_CSS_CHANNELS) truncated = true;
  for (const rawChannel of allChannels.slice(0, MAX_CSS_CHANNELS)) {
    if (!rawChannel || typeof rawChannel !== "object") {
      skipped += 1;
      continue;
    }
    const channel = rawChannel as MotionPropertyChannel;
    if (typeof channel.property !== "string" || !Array.isArray(channel.keyframes)) {
      skipped += 1;
      continue;
    }
    if (channel.keyframes.length > MAX_CSS_KEYFRAMES) truncated = true;
    const metaByOffset = new Map<number, { offset: number; explicit: string | null }>();
    for (const kf of channel.keyframes.slice(0, MAX_CSS_KEYFRAMES)) {
      if (!kf || typeof kf.offset !== "number" || !Number.isFinite(kf.offset)) {
        skipped += 1;
        continue;
      }
      const offset = clamp01(kf.offset);
      const acc = channelAccs.get(offset) ?? createAcc();
      addChannelEntry(acc, channel.property, kf.value);
      channelAccs.set(offset, acc);
      const accepted = channelEntryAccepted(channel.property, kf.value);
      const explicit =
        typeof kf.easing === "string" && kf.easing.trim() ? kf.easing.trim() : null;
      if (accepted) metaByOffset.set(offset, { offset, explicit });
      if (explicit) {
        const seen = easingSets.get(offset) ?? new Set<string>();
        const key = explicit.toLowerCase();
        if (!easingSets.has(offset)) {
          channelEasings.set(offset, explicit);
        } else if (!seen.has(key)) {
          conflict = true;
        }
        seen.add(key);
        easingSets.set(offset, seen);
      }
    }
    if (metaByOffset.size > 0) {
      channelMetas.push(
        Array.from(metaByOffset.values()).sort((a, b) => a.offset - b.offset),
      );
    }
  }
  if (channelMetas.length >= 2) {
    const fallback =
      fallbackEasing === undefined ? resolveTriggerCssEasing(trigger) : fallbackEasing;
    const fallbackKey = fallback ? cssEasingKey(fallback.css) : "__unmeasured__";
    const explicitByOffset = new Map<number, { explicit: boolean; omitted: boolean }>();
    for (const meta of channelMetas) {
      for (const frame of meta) {
        if (frame.offset >= 1) continue;
        const entry = explicitByOffset.get(frame.offset) ?? { explicit: false, omitted: false };
        if (frame.explicit) entry.explicit = true;
        else entry.omitted = true;
        explicitByOffset.set(frame.offset, entry);
      }
    }
    for (const entry of explicitByOffset.values()) {
      if (entry.explicit && entry.omitted) conflict = true;
    }
    const boundaries = Array.from(
      new Set(
        channelMetas.flatMap((meta) => meta.map((frame) => frame.offset)),
      ),
    ).sort((a, b) => a - b);
    for (let i = 0; i < boundaries.length - 1; i++) {
      const start = boundaries[i]!;
      const end = boundaries[i + 1]!;
      if (!(end > start)) continue;
      const keys = new Set<string>();
      for (const meta of channelMetas) {
        const beforeIndex = meta.findIndex((frame) => frame.offset > start);
        const before = beforeIndex === -1 ? meta[meta.length - 1] : meta[beforeIndex - 1];
        if (!before || before.offset > start) continue;
        const nextIndex = meta.findIndex((frame) => frame.offset > start);
        if (nextIndex === -1 || meta[nextIndex]!.offset < end) continue;
        const explicit = before.explicit;
        if (!explicit) {
          keys.add(fallbackKey);
        } else {
          const parsed = parseCssEasing(explicit);
          keys.add(cssEasingKey(parsed ? parsed.css : explicit));
        }
      }
      if (keys.size > 1) conflict = true;
    }
  }
  let channelFrames: CssKeyframeFrame[] = [];
  for (const [offset, acc] of Array.from(channelAccs.entries()).sort((a, b) => a[0] - b[0])) {
    const result = finalizeAcc(acc);
    skipped += result.skipped;
    if (result.declarations.length === 0) continue;
    const easing = channelEasings.get(offset);
    channelFrames.push({ offset, declarations: result.declarations, ...(easing ? { easing } : {}) });
  }
  if (channelFrames.length > MAX_CSS_FRAMES) {
    truncated = true;
    channelFrames = sampleFrames(channelFrames, MAX_CSS_FRAMES);
  }

  const legacyMap = new Map<number, CssKeyframeFrame>();
  const allLegacy = Array.isArray(trigger.keyframes) ? trigger.keyframes : [];
  if (allLegacy.length > MAX_CSS_LEGACY_KEYFRAMES) truncated = true;
  for (const kf of allLegacy.slice(0, MAX_CSS_LEGACY_KEYFRAMES)) {
    if (!kf || typeof kf.progress !== "number" || !Number.isFinite(kf.progress)) continue;
    const offset = clamp01(kf.progress);
    const result = buildStylesDeclarations(kf.styles);
    skipped += result.skipped;
    if (result.declarations.length === 0) continue;
    legacyMap.set(offset, { offset, declarations: result.declarations });
  }
  let legacyFrames = Array.from(legacyMap.values()).sort((a, b) => a.offset - b.offset);
  if (legacyFrames.length > MAX_CSS_FRAMES) {
    truncated = true;
    legacyFrames = sampleFrames(legacyFrames, MAX_CSS_FRAMES);
  }

  if (truncated) warnings.push("css-scroll: truncated channels/keyframes at evidence limits (budget-truncated)");
  if (conflict) warnings.push("css-scroll: conflicting channel keyframe easings");

  if (channelFrames.length >= 2) {
    for (const frame of channelFrames) {
      const match = legacyFrames.find((candidate) => Math.abs(candidate.offset - frame.offset) < 1e-6);
      if (!match) continue;
      const existing = new Set(frame.declarations.map((decl) => decl.prop));
      for (const decl of match.declarations) {
        if (frame.declarations.length >= MAX_CSS_DECLS || existing.has(decl.prop)) continue;
        frame.declarations.push(decl);
        existing.add(decl.prop);
      }
    }
    return { frames: channelFrames, skipped, conflict, warnings };
  }
  if (legacyFrames.length >= 2) return { frames: legacyFrames, skipped, conflict, warnings };
  return {
    frames: channelFrames.length >= legacyFrames.length ? channelFrames : legacyFrames,
    skipped,
    conflict,
    warnings,
  };
};

interface CssScrollCandidate {
  selector: string;
  start: number;
  end: number;
  easing: CssEase;
  frames: CssKeyframeFrame[];
  collected: CssKeyframeCollection;
}

const resolveCssScrollCandidate = (trigger: MotionTrigger): CssScrollCandidate | null => {
  if (!trigger || typeof trigger !== "object") return null;
  // view() timelines need named view-range offsets tied to the subject's
  // geometry; captured start/end are document scroll px, so route them to
  // GSAP instead of emitting a wrong view() animation-range.
  if (trigger.mechanism !== "css-scroll-timeline") {
    return null;
  }
  const selector = sanitizeCssSelector(trigger.selector);
  if (!selector) return null;
  if (trigger.scrub !== true) return null;
  if (trigger.pin === true) return null;
  if (trigger.snap !== undefined && trigger.snap !== null) return null;
  if (trigger.motionKind === "enter") return null;
  if (typeof trigger.staggerGroup === "string" && trigger.staggerGroup.trim()) return null;
  if (typeof trigger.timelineId === "string" && trigger.timelineId.trim()) return null;
  if (typeof trigger.staggerMs === "number" && Number.isFinite(trigger.staggerMs)) return null;
  if (typeof trigger.staggerIndex === "number" && Number.isFinite(trigger.staggerIndex)) return null;
  if (
    typeof trigger.timelinePositionMs === "number" &&
    Number.isFinite(trigger.timelinePositionMs) &&
    trigger.timelinePositionMs !== 0
  ) {
    return null;
  }
  if (trigger.scrollMode === "element") return null;
  if (typeof trigger.scrollRoot === "string" && trigger.scrollRoot.trim()) return null;
  if (
    Array.isArray(trigger.gaps) &&
    (trigger.gaps.includes("unmeasured-easing") || trigger.gaps.includes("unsupported-css"))
  ) {
    return null;
  }
  const start = clampPx(trigger.start);
  const end = clampPx(trigger.end);
  if (start === null || end === null || end <= start) return null;
  if (triggerHasNonExactEasing(trigger)) return null;
  const easing = resolveTriggerCssEasing(trigger);
  if (!easing || easing.approximate) return null;
  const collected = collectCssKeyframes(trigger, easing);
  if (collected.conflict) return null;
  const frames = collected.frames.filter((frame) => frame.declarations.length > 0);
  if (frames.length < 2) return null;
  return { selector, start, end, easing, frames, collected };
};

export function chooseScrollSynthesisTarget(trigger: MotionTrigger): "css-scroll" | "gsap" {
  return resolveCssScrollCandidate(trigger) ? "css-scroll" : "gsap";
}

const hashCssName = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const formatPx = (value: number): string => String(roundNumber(value, 2));

const formatOffset = (offset: number): string => `${roundNumber(clamp01(offset) * 100, 4)}%`;

export function renderCssScrollAnimation(
  trigger: MotionTrigger,
): { css: string; warnings: string[] } | null {
  const candidate = resolveCssScrollCandidate(trigger);
  if (!candidate) return null;
  const { selector, start, end, easing, frames, collected } = candidate;

  const warnings: string[] = [];
  const warn = (message: string): void => {
    if (!warnings.includes(message)) warnings.push(message);
  };
  for (const warning of collected.warnings) warn(warning);
  if (Array.isArray(trigger.gaps)) {
    const uniqueGaps: string[] = [];
    const seenGaps = new Set<string>();
    for (const gap of trigger.gaps) {
      if (typeof gap !== "string" || !gap || seenGaps.has(gap)) continue;
      seenGaps.add(gap);
      uniqueGaps.push(gap);
    }
    for (const gap of uniqueGaps.slice(0, MAX_CSS_GAP_WARNINGS)) {
      warn(`css-scroll: evidence gap ${gap}`);
    }
    if (uniqueGaps.length > MAX_CSS_GAP_WARNINGS) {
      warn(`css-scroll: ${uniqueGaps.length - MAX_CSS_GAP_WARNINGS} more gap(s) omitted`);
    }
  }
  if (collected.skipped > 0) {
    warn(`css-scroll: skipped ${collected.skipped} unsafe declaration(s)`);
  }
  if (easing.approximate) {
    warn(`css-scroll: approximated easing ${easing.raw.replace(/[<>]/g, "")} -> ${easing.css}`);
  }

  const mechanism = trigger.mechanism === "css-view-timeline" ? "view" : "scroll";
  const nameHash = hashCssName(`${selector}|${mechanism}|${formatPx(start)}|${formatPx(end)}`);
  const animationName = `aww-scroll-${nameHash}`;
  const timelineValue = mechanism === "view" ? "view()" : "scroll(root block)";

  const keyframeBlocks: string[] = [];
  for (const frame of frames) {
    const block: string[] = [];
    block.push(`    ${formatOffset(frame.offset)} {`);
    if (frame.easing && frame.offset < 1) {
      const keyframeEase = parseCssEasing(frame.easing);
      if (keyframeEase) {
        if (keyframeEase.approximate) {
          warn(
            `css-scroll: approximated keyframe easing ${keyframeEase.raw.replace(/[<>]/g, "")} -> ${keyframeEase.css}`,
          );
        }
        block.push(`      animation-timing-function: ${keyframeEase.css};`);
      } else {
        warn("css-scroll: skipped unsupported keyframe easing");
      }
    }
    for (const decl of frame.declarations.slice(0, MAX_CSS_DECLS)) {
      block.push(`      ${decl.prop}: ${decl.value};`);
    }
    block.push("    }");
    keyframeBlocks.push(block.join("\n"));
  }

  const initialDeclarations = firstFrameDeclarations(trigger).declarations;
  const finalDeclarations = finalFrameDeclarations(trigger).declarations;
  const reducedDecls = mergeReducedDeclarations(initialDeclarations, finalDeclarations).filter(
    (decl) => decl.prop !== "animation" && decl.prop !== "transition",
  );

  const lines: string[] = [
    "@media (prefers-reduced-motion: no-preference) {",
    `  ${selector} {`,
    `    animation: ${animationName} linear both;`,
    `    animation-timing-function: ${easing.css};`,
    `    animation-timeline: ${timelineValue};`,
    `    animation-range: ${formatPx(start)}px ${formatPx(end)}px;`,
    "  }",
    `  @keyframes ${animationName} {`,
    ...keyframeBlocks,
    "  }",
    "}",
    "@media (prefers-reduced-motion: reduce) {",
    `  ${selector} {`,
    "    animation: none !important;",
    "    transition: none !important;",
    ...reducedDecls.map((decl) => `    ${decl.prop}: ${decl.value};`),
    "  }",
    "}",
  ];
  return { css: lines.join("\n"), warnings };
}

// ---------------------------------------------------------------------------
// Initial-state and reduced-motion CSS
// ---------------------------------------------------------------------------

const addSelectorDeclarations = (
  rules: Map<string, Map<string, string>>,
  selector: string,
  declarations: CssDeclaration[],
  skipProps?: Set<string>,
): void => {
  let props = rules.get(selector);
  if (!props) {
    if (rules.size >= MAX_CSS_RULES) return;
    props = new Map();
    rules.set(selector, props);
  }
  for (const decl of declarations) {
    if (props.size >= MAX_CSS_DECLS) break;
    if (skipProps?.has(decl.prop)) continue;
    if (!props.has(decl.prop)) props.set(decl.prop, decl.value);
  }
};

const triggerLists = (manifest: MotionManifest): MotionTrigger[] => {
  const triggers: MotionTrigger[] = [];
  if (Array.isArray(manifest.sections)) {
    for (const section of manifest.sections) {
      if (section && Array.isArray(section.triggers)) triggers.push(...section.triggers);
    }
  }
  if (Array.isArray(manifest.pageTriggers)) triggers.push(...manifest.pageTriggers);
  return triggers;
};

export function renderInitialStateCss(manifest: MotionManifest): string {
  if (!manifest || typeof manifest !== "object") return "";
  const rules = new Map<string, Map<string, string>>();
  for (const trigger of triggerLists(manifest)) {
    if (!trigger || typeof trigger !== "object") continue;
    const selector = sanitizeCssSelector(trigger.selector);
    if (!selector) continue;
    const { declarations } = firstFrameDeclarations(trigger);
    if (declarations.length === 0) continue;
    addSelectorDeclarations(rules, selector, declarations);
  }
  const evidenceTracks = manifest.evidence?.tracks;
  if (Array.isArray(evidenceTracks)) {
    for (const track of evidenceTracks) {
      if (!track || typeof track !== "object") continue;
      const selector = sanitizeCssSelector(track.selector);
      if (!selector) continue;
      const { declarations } = channelFrameDeclarations(track.channels, "first");
      if (declarations.length === 0) continue;
      addSelectorDeclarations(rules, selector, declarations);
    }
  }
  const lines: string[] = [];
  for (const [selector, props] of rules) {
    if (props.size === 0) continue;
    lines.push(`${selector} {`);
    for (const [prop, value] of props) lines.push(`  ${prop}: ${value};`);
    lines.push("}");
  }
  return lines.join("\n");
}

const neutralForDeclaration = (decl: CssDeclaration): CssDeclaration | null => {
  if (decl.prop === "opacity") {
    return decl.value.trim() !== "1" ? { prop: "opacity", value: "1" } : null;
  }
  if (decl.prop === "visibility") {
    return decl.value.trim().toLowerCase() !== "visible"
      ? { prop: "visibility", value: "visible" }
      : null;
  }
  if (
    decl.prop === "transform" ||
    decl.prop === "translate" ||
    decl.prop === "rotate" ||
    decl.prop === "scale" ||
    decl.prop === "clip-path" ||
    decl.prop === "filter" ||
    decl.prop === "mask" ||
    decl.prop === "mask-image"
  ) {
    return { prop: decl.prop, value: "none" };
  }
  return null;
};

const mergeReducedDeclarations = (
  initial: CssDeclaration[],
  finalDeclarations: CssDeclaration[],
): CssDeclaration[] => {
  const out: CssDeclaration[] = [];
  const seen = new Set<string>();
  const add = (decl: CssDeclaration): void => {
    if (out.length >= MAX_CSS_DECLS || seen.has(decl.prop)) return;
    seen.add(decl.prop);
    out.push(decl);
  };
  for (const decl of finalDeclarations) add(decl);
  for (const decl of initial) {
    if (seen.has(decl.prop)) continue;
    const neutral = neutralForDeclaration(decl);
    if (neutral) add(neutral);
  }
  return out;
};

export function renderReducedMotionCss(manifest: MotionManifest): string {
  if (!manifest || typeof manifest !== "object") return "";
  const rules = new Map<string, Map<string, string>>();
  const resetSkip = new Set(["animation", "transition"]);
  const ensureSelector = (rawSelector: unknown): string | null => {
    const selector = sanitizeCssSelector(rawSelector);
    if (!selector) return null;
    if (!rules.has(selector) && rules.size < MAX_CSS_RULES) rules.set(selector, new Map());
    return rules.has(selector) ? selector : null;
  };
  for (const trigger of triggerLists(manifest)) {
    if (!trigger || typeof trigger !== "object") continue;
    const selector = ensureSelector(trigger.selector);
    if (!selector) continue;
    const initial = firstFrameDeclarations(trigger).declarations;
    const finalDeclarations = finalFrameDeclarations(trigger).declarations;
    const declarations = mergeReducedDeclarations(initial, finalDeclarations);
    if (declarations.length > 0) addSelectorDeclarations(rules, selector, declarations, resetSkip);
  }
  if (Array.isArray(manifest.pageAnimatedSelectors)) {
    for (const selector of manifest.pageAnimatedSelectors) ensureSelector(selector);
  }
  if (Array.isArray(manifest.sections)) {
    for (const section of manifest.sections) {
      if (!section || !Array.isArray(section.animatedSelectors)) continue;
      for (const selector of section.animatedSelectors) ensureSelector(selector);
    }
  }
  const evidenceTracks = manifest.evidence?.tracks;
  if (Array.isArray(evidenceTracks)) {
    for (const track of evidenceTracks) {
      if (!track || typeof track !== "object") continue;
      const selector = ensureSelector(track.selector);
      if (!selector) continue;
      const hasFinal = channelsHaveFinalFrame(track.channels);
      const extracted: ExtractedDeclarations = hasFinal
        ? channelFrameDeclarations(track.channels, "last")
        : { declarations: [], skipped: 0 };
      const initial = channelFrameDeclarations(track.channels, "first").declarations;
      const declarations = mergeReducedDeclarations(initial, extracted.declarations);
      if (declarations.length > 0) addSelectorDeclarations(rules, selector, declarations, resetSkip);
    }
  }
  const reducedVariants = Array.isArray(manifest.variants)
    ? manifest.variants.filter((variant) => variant && variant.kind === "reducedMotion")
    : [];
  const missingReduced =
    reducedVariants.some(
      (variant) =>
        (Array.isArray(variant.gaps) && variant.gaps.includes("reduced-motion-absent")) ||
        variant.motion === "same",
    ) ||
    (Array.isArray(manifest.evidence?.gaps) &&
      manifest.evidence!.gaps.includes("reduced-motion-absent")) ||
    triggerLists(manifest).some(
      (trigger) =>
        trigger &&
        Array.isArray(trigger.gaps) &&
        trigger.gaps.includes("reduced-motion-absent"),
    );
  const missingComment =
    "/* reduced-motion-absent: source variant reported missing reduced-motion behavior */";
  if (rules.size === 0) return missingReduced ? missingComment : "";
  const lines: string[] = [];
  if (missingReduced) lines.push(missingComment);
  lines.push("@media (prefers-reduced-motion: reduce) {");
  for (const [selector, props] of rules) {
    lines.push(`  ${selector} {`);
    lines.push("    animation: none !important;");
    lines.push("    transition: none !important;");
    for (const [prop, value] of props) lines.push(`    ${prop}: ${value};`);
    lines.push("  }");
  }
  lines.push("}");
  return lines.join("\n");
}
