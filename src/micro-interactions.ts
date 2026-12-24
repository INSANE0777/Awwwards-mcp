import {
  MOTION_EVIDENCE_LIMITS,
  redactMotionLabel,
  redactMotionSecrets,
  redactMotionStyle,
  redactMotionText,
  type MotionCurveKeyframe,
  type MotionEasingEvidence,
  type MotionGapCode,
  type MotionInteraction,
  type MotionInteractionState,
  type MotionMechanism,
  type MotionPropertyChannel,
  type MotionProvenance,
  type MotionTiming,
} from "./motion-evidence.js";
import {
  decomposeTransformChannels,
  fitEasing,
  normalizeEasingEvidence,
  simplifyChannelSamples,
  type NumericSample,
} from "./motion-curves.js";
import {
  installMotionRecorder,
  type MotionRecorderSession,
  type RawGsapTrigger,
  type RawRuntimeCapture,
  type RawWaapiRecord,
} from "./motion-recorder.js";
import type { CdpAnimationEvent } from "./motion-cdp.js";
import { installSnippetShims } from "./structure.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

export type MicroAction = MotionInteraction["action"];

export const MICRO_LIMITS = {
  maxCandidates: 24,
  maxDescendants: 24,
  maxSamples: 90,
  maxDurationMs: 1200,
  maxInteractions: 60,
} as const;

export interface MicroProbeCandidate {
  triggerSelector: string;
  action: MicroAction;
}

export interface MicroCaptureOptions {
  actions?: MicroAction[];
  maxCandidates?: number;
  timeoutMs?: number;
  waitStrategy?: "load" | "domcontentloaded" | "networkidle";
  viewport?: ViewportName;
  reducedMotion?: boolean;
  loader?: () => Promise<any>;
  proxyServer?: string;
}

export interface MicroCaptureResult {
  interactions: MotionInteraction[];
  gaps: MotionGapCode[];
  truncated: boolean;
  limitations: string[];
}

const ACTION_SET = new Set<MicroAction>([
  "hover",
  "focus-visible",
  "active",
  "press",
  "click",
  "toggle",
  "pointer-path",
]);

export const MICRO_WATCH_PROPS = [
  "transform",
  "opacity",
  "color",
  "backgroundColor",
  "backgroundPosition",
  "backgroundSize",
  "filter",
  "boxShadow",
  "letterSpacing",
  "borderRadius",
  "borderColor",
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
  "clipPath",
  "scale",
  "translate",
  "rotate",
  "fill",
  "stroke",
  "strokeDashoffset",
  "strokeDasharray",
  "maskPosition",
  "maskSize",
  "textShadow",
  "fontWeight",
  "fontVariationSettings",
  "width",
  "height",
  "display",
  "visibility",
  "outlineColor",
  "outlineWidth",
] as const;

const WATCH_PROPS_ALL = [...MICRO_WATCH_PROPS, "content"];
const MAX_STATE_KEYS = MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack;
const MAX_SELECTOR = MOTION_EVIDENCE_LIMITS.maxSelectorChars;
const MAX_LABEL = MOTION_EVIDENCE_LIMITS.maxLabelChars;
const MAX_VALUE = MOTION_EVIDENCE_LIMITS.maxValueChars;
const MAX_FREE_TEXT = MOTION_EVIDENCE_LIMITS.maxFreeTextChars;
const MAX_LIMITATIONS = MOTION_EVIDENCE_LIMITS.maxLimitations;
const MAX_KEYFRAMES = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
const ACTION_TIMEOUT_MS = 2000;

function scrubSelectorAttrValue(value: string): string {
  let out = value;
  try {
    const q = out.indexOf("?");
    if (q !== -1) out = out.slice(0, q);
    let hashAt = out.indexOf("#");
    while (hashAt !== -1) {
      const prefix = out.slice(0, hashAt);
      if (
        hashAt > 0 &&
        (prefix.includes("/") ||
          out.startsWith("./") ||
          out.startsWith("../") ||
          /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(prefix))
      ) {
        out = prefix;
        break;
      }
      hashAt = out.indexOf("#", hashAt + 1);
    }
  } catch {}
  return out;
}

function sanitizeSelectorAttrValues(selector: string): string {
  let out = "";
  let i = 0;
  let bracket = 0;
  while (i < selector.length) {
    const ch = selector.charAt(i);
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let inner = "";
      i++;
      let closed = false;
      while (i < selector.length) {
        const c = selector.charAt(i);
        if (c === "\\") {
          inner += c;
          if (i + 1 < selector.length) inner += selector.charAt(i + 1);
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        inner += c;
        i++;
      }
      out += quote + scrubSelectorAttrValue(inner) + (closed ? quote : "");
      continue;
    }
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
    if (bracket > 0 && ch === "=") {
      out += ch;
      i++;
      while (i < selector.length && selector.charAt(i) === " ") {
        out += " ";
        i++;
      }
      if (i < selector.length && selector.charAt(i) !== '"' && selector.charAt(i) !== "'") {
        const start = i;
        while (
          i < selector.length &&
          selector.charAt(i) !== "]" &&
          selector.charAt(i) !== " " &&
          selector.charAt(i) !== "\t"
        ) {
          i++;
        }
        out += scrubSelectorAttrValue(selector.slice(start, i));
      }
      continue;
    }
    out += ch;
    i++;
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

function safeSliceSelector(selector: string, max: number): string {
  if (selector.length <= max) return selector;
  let quote = "";
  let bracket = 0;
  let paren = 0;
  let boundary = -1;
  for (let i = 0; i < selector.length && i < max; i++) {
    const ch = selector.charAt(i);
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
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (bracket === 0 && paren === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      if (i > 0) boundary = i;
    }
  }
  if (boundary > 0) {
    const cut = selector.slice(0, boundary).trim();
    if (cut && selectorBalanced(cut)) return cut;
  }
  // No top-level combinator: only slice when the prefix is structurally complete.
  if (quote === "" && bracket === 0 && paren === 0) {
    let end = max;
    while (end > 0 && selector.charAt(end - 1) === "\\") end--;
    const cut = selector.slice(0, end).trim();
    if (cut && selectorBalanced(cut)) {
      const last = cut.charAt(cut.length - 1);
      if (last !== ">" && last !== "+" && last !== "~" && last !== " ") return cut;
    }
  }
  return "";
}

// Redacts secret-bearing selector values while keeping the selector syntactically
// complete (attribute quotes/brackets stay closed) before any length cap.
function redactSelector(value: unknown, max: number = MAX_SELECTOR): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const sanitized = sanitizeSelectorAttrValues(trimmed).trim();
  if (!sanitized) return "";
  const scrubbed = redactMotionSecrets(sanitized);
  if (scrubbed !== sanitized) return "";
  if (!selectorBalanced(scrubbed)) return "";
  let capped = scrubbed;
  if (capped.length > max) capped = safeSliceSelector(capped, max);
  if (!capped) return "";
  const redacted = redactMotionLabel(capped, max);
  if (!redacted) return "";
  if (!selectorBalanced(redacted)) return "";
  return redacted;
}

function normalizePropKey(prop: string): string {
  return prop.replace(/-/g, "").toLowerCase();
}

function errorClass(err: unknown): "timeout" | "unreachable" {
  try {
    if (err instanceof Error) {
      if (err.name === "TimeoutError" || err.message.startsWith("timeout:")) return "timeout";
    }
  } catch {}
  return "unreachable";
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const limit = Math.max(10, Math.floor(ms));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timeout:" + label));
    }, limit);
    timer.unref?.();
    Promise.resolve(promise).then(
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

const MICRO_CLEANUP_GRACE_MS = 1200;

function runBoundedMicroCleanup(fn: () => any, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), Math.max(10, ms));
    timer.unref?.();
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

// ---------------------------------------------------------------------------
// Pure selector parsing / candidate extraction
// ---------------------------------------------------------------------------

function splitSelectorList(selector: string): string[] {
  const out: string[] = [];
  let start = 0;
  let bracket = 0;
  let paren = 0;
  let quote = "";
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
    if (bracket > 0) {
      if (ch === "[") bracket++;
      else if (ch === "]") bracket--;
      continue;
    }
    if (paren > 0) {
      if (ch === "(") paren++;
      else if (ch === ")") paren--;
      continue;
    }
    if (ch === "[") bracket = 1;
    else if (ch === "(") paren = 1;
    else if (ch === ",") {
      out.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = selector.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function isPseudoNameBoundary(selector: string, index: number): boolean {
  if (index >= selector.length) return true;
  return !/[a-z0-9_-]/i.test(selector.charAt(index));
}

interface TriggerPseudoHit {
  index: number;
  length: number;
  action: MicroAction;
}

function findTriggerPseudos(part: string): TriggerPseudoHit[] {
  const hits: TriggerPseudoHit[] = [];
  let quote = "";
  let bracket = 0;
  let paren = 0;
  for (let i = 0; i < part.length; i++) {
    const ch = part.charAt(i);
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (bracket > 0) {
      if (ch === "[") bracket++;
      else if (ch === "]") bracket--;
      continue;
    }
    if (paren > 0) {
      if (ch === "(") paren++;
      else if (ch === ")") paren--;
      continue;
    }
    if (ch === "[") {
      bracket = 1;
      continue;
    }
    if (ch === "(") {
      paren = 1;
      continue;
    }
    if (ch !== ":") continue;
    const lower = part.slice(i).toLowerCase();
    if (lower.startsWith(":focus-visible") && isPseudoNameBoundary(part, i + 14)) {
      hits.push({ index: i, length: 14, action: "focus-visible" });
      i += 13;
      continue;
    }
    if (lower.startsWith(":hover") && isPseudoNameBoundary(part, i + 6)) {
      hits.push({ index: i, length: 6, action: "hover" });
      i += 5;
      continue;
    }
    if (lower.startsWith(":focus") && isPseudoNameBoundary(part, i + 6)) {
      hits.push({ index: i, length: 6, action: "focus-visible" });
      i += 5;
      continue;
    }
    if (lower.startsWith(":active") && isPseudoNameBoundary(part, i + 7)) {
      hits.push({ index: i, length: 7, action: "active" });
      i += 6;
      continue;
    }
  }
  return hits;
}

function triggerFromSelectorPart(
  part: string,
): { triggerSelector: string; actions: MicroAction[] } | null {
  const hits = findTriggerPseudos(part);
  const hit = hits.length > 0 ? hits[0]! : null;
  if (!hit || hit.index <= 0) return null;
  const prefix = part.slice(0, hit.index).trim();
  let suffix = "";
  let i = hit.index + hit.length;
  let bracket = 0;
  let paren = 0;
  let quote = "";
  while (i < part.length) {
    const ch = part.charAt(i);
    if (quote) {
      suffix += ch;
      if (ch === quote && part.charAt(i - 1) !== "\\") quote = "";
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      suffix += ch;
      i++;
      continue;
    }
    if (bracket > 0) {
      if (ch === "[") bracket++;
      else if (ch === "]") bracket--;
      suffix += ch;
      i++;
      continue;
    }
    if (paren > 0) {
      if (ch === "(") paren++;
      else if (ch === ")") paren--;
      suffix += ch;
      i++;
      continue;
    }
    if (ch === "[") {
      bracket = 1;
      suffix += ch;
      i++;
      continue;
    }
    if (ch === "(") {
      paren = 1;
      suffix += ch;
      i++;
      continue;
    }
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\f" ||
      ch === ">" ||
      ch === "+" ||
      ch === "~"
    ) {
      break;
    }
    if (ch === ":") {
      if (part.charAt(i + 1) === ":") break; // pseudo-element
      const lower = part.slice(i).toLowerCase();
      if (lower.startsWith(":focus-visible") && isPseudoNameBoundary(part, i + 14)) {
        i += 14;
        continue;
      }
      if (lower.startsWith(":hover") && isPseudoNameBoundary(part, i + 6)) {
        i += 6;
        continue;
      }
      if (lower.startsWith(":focus") && isPseudoNameBoundary(part, i + 6)) {
        i += 6;
        continue;
      }
      if (lower.startsWith(":active") && isPseudoNameBoundary(part, i + 7)) {
        i += 7;
        continue;
      }
      const after = part.slice(i + 1).toLowerCase();
      const legacy = ["before", "after", "first-line", "first-letter"];
      let isLegacy = false;
      for (const name of legacy) {
        if (after.startsWith(name)) {
          const next = after.charAt(name.length);
          if (!next || !/[a-z0-9_-]/.test(next)) {
            isLegacy = true;
            break;
          }
        }
      }
      if (isLegacy) break;
      suffix += ch;
      i++;
      continue;
    }
    suffix += ch;
    i++;
  }
  let trigger = (prefix + suffix).trim();
  if (!trigger) return null;
  const last = trigger.charAt(trigger.length - 1);
  if (last === ">" || last === "+" || last === "~") trigger += " *";
  const actions: MicroAction[] = [];
  for (const h of hits) {
    if (actions.indexOf(h.action) === -1) actions.push(h.action);
  }
  return { triggerSelector: trigger, actions };
}

export function extractInteractionCandidates(
  rules: string[],
): { triggerSelector: string; actions: MicroAction[] }[] {
  const out: { triggerSelector: string; actions: MicroAction[] }[] = [];
  const byTrigger = new Map<string, { triggerSelector: string; actions: MicroAction[] }>();
  if (!Array.isArray(rules)) return out;
  for (let r = 0; r < rules.length; r++) {
    const raw = rules[r];
    if (typeof raw !== "string") continue;
    const parts = splitSelectorList(raw);
    for (const part of parts) {
      const hit = triggerFromSelectorPart(part);
      if (!hit) continue;
      const triggerSelector = redactSelector(hit.triggerSelector, MAX_SELECTOR);
      if (!triggerSelector) continue;
      let entry = byTrigger.get(triggerSelector);
      if (!entry) {
        if (out.length >= MICRO_LIMITS.maxCandidates) continue;
        entry = { triggerSelector, actions: [] };
        byTrigger.set(triggerSelector, entry);
        out.push(entry);
      }
      for (const action of hit.actions) {
        if (entry.actions.indexOf(action) === -1) entry.actions.push(action);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// In-page snippets (self-contained plain functions; no outer references)
// ---------------------------------------------------------------------------

export const MICRO_DISCOVERY_SNIPPET = function (arg?: {
  actions?: string[];
  maxCandidates?: number;
}): {
  skippedSheets: number;
  candidates: { triggerSelector: string; action: string; index: number }[];
  truncated: boolean;
  caps: string[];
  viewTransitionSupported: boolean;
} {
  const g = globalThis as any;
  const doc = g.document;
  const out = {
    skippedSheets: 0,
    candidates: [] as { triggerSelector: string; action: string; index: number }[],
    truncated: false,
    caps: [] as string[],
    viewTransitionSupported: false,
  };
  function addCap(name: string): void {
    out.truncated = true;
    if (out.caps.indexOf(name) === -1) out.caps.push(name);
  }
  try {
    out.viewTransitionSupported = !!(doc && typeof doc.startViewTransition === "function");
  } catch {}
  if (!doc) return out;
  const maxCandidates = Math.max(
    1,
    Math.min(24, Math.floor(Number(arg && arg.maxCandidates) || 24)),
  );
  const wanted: Record<string, boolean> = {};
  let hasWanted = false;
  try {
    if (arg && Array.isArray(arg.actions)) {
      hasWanted = true;
      for (let i = 0; i < arg.actions.length; i++) {
        const a = String(arg.actions[i] || "");
        if (
          a === "hover" ||
          a === "focus-visible" ||
          a === "active" ||
          a === "press" ||
          a === "click" ||
          a === "toggle" ||
          a === "pointer-path"
        ) {
          wanted[a] = true;
        }
      }
    }
  } catch {
    hasWanted = false;
  }
  function allows(action: string): boolean {
    return !hasWanted || wanted[action] === true;
  }
  const pressExplicit = hasWanted && wanted["press"] === true;
  function scrub(value: any, max: number): string {
    let s = "";
    try {
      s = String(value == null ? "" : value);
      const SECRET_KEY_SOURCE =
        "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
      const AUTH_RE =
        /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BEARER_RE =
        /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BASIC_RE =
        /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
      const redactValueToken = function (v: string): string {
        if (!v) return v;
        const first = v.charAt(0);
        if (first === '"' || first === "'") {
          return v.length >= 2 && v.charAt(v.length - 1) === first
            ? first + "[redacted]" + first
            : "[redacted]";
        }
        let end = v.length;
        while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
        return "[redacted]" + v.slice(end);
      };
      const PROSE_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s+(?:is|are|was|were)\\s+)",
        "gi",
      );
      const KV_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s*[:=]\\s*)",
        "gi",
      );
      const scanSecretValue = function (input: string, start: number): number {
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
      };
      const redactAssignments = function (input: string, re: RegExp): string {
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
          const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
          out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
          cursor = valueEnd;
          re.lastIndex = valueEnd;
        }
        return out + input.slice(cursor);
      };
      const stripTail = function (v: string): string {
        let out = v;
        const q = out.indexOf("?");
        if (q !== -1) out = out.slice(0, q);
        out = out.replace(/([^\s"'<>`]*)#[^\s"'<>`]*/g, function (m: string, p: string): string {
          return p &&
            (/[\/]/.test(p) || /^\.{1,2}\//.test(p) || /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(p))
            ? p
            : m;
        });
        return out;
      };
      const redactUrlToken = function (raw: string): string {
        const text = String(raw || "");
        if (/^data:/i.test(text)) {
          const m = /^data:([^;,?#\s]*)/i.exec(text);
          const mime =
            m && m[1] ? String(m[1]).trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "") : "";
          return mime ? "data:" + mime : "data:";
        }
        const opaque = /^(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):/i.exec(text);
        if (opaque) return opaque[1].toLowerCase() + ":";
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
        if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
          return scheme[1].toLowerCase() + ":";
        }
        let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
        const cut = out.search(/[?#]/);
        if (cut !== -1) out = out.slice(0, cut);
        return out;
      };
      const redactRef = function (raw: string): string {
        const v = String(raw || "").trim();
        if (!v || v.charAt(0) === "#") return v;
        if (/^([a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(v)) return redactUrlToken(v);
        return stripTail(v);
      };
      s = s.replace(/\bdata:[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
        function (_m: string, dq: string, sq: string, bare: string, closer: string): string {
          const inner = dq !== undefined ? dq : sq !== undefined ? sq : bare;
          const trimmed = String(inner == null ? "" : inner).trim();
          if (!trimmed || trimmed.charAt(0) === "#") return _m;
          const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
          return "url(" + quote + redactRef(trimmed) + quote + (closer === ")" ? ")" : "");
        },
      );
      s = s.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`)]*[@?#/\\]))[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
        function (_m: string, scheme: string): string {
          return String(scheme).toLowerCase() + ":";
        },
      );
      s = s.replace(
        /(^|[\s"'(=,;])((?:[\\/]{2})[^\s"'<>`)]*)/g,
        function (_m: string, lead: string, url: string): string {
          return lead + redactUrlToken(url);
        },
      );
      s = s.replace(/[^\s"'<>`]*\?[^\s"'<>`]*/g, function (m: string): string {
        const q = m.indexOf("?");
        return /[\/=.:]/.test(m.slice(0, q)) ? stripTail(m) : m;
      });
      s = s.replace(/[^\s"'<>`]*#[^\s"'<>`]*/g, function (m: string): string {
        const h = m.indexOf("#");
        const prefix = m.slice(0, h);
        if (
          prefix &&
          (/[\/]/.test(prefix) ||
            /^\.{1,2}\//.test(m) ||
            /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(prefix))
        ) {
          return prefix;
        }
        return m;
      });
      s = s.replace(AUTH_RE, function (_m: string, k: string, sep: string): string {
        return k + sep + "[redacted]";
      });
      s = s.replace(BEARER_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = s.replace(BASIC_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = redactAssignments(s, PROSE_PREFIX_RE);
      s = redactAssignments(s, KV_PREFIX_RE);
    } catch {}
    if (s.length > max) s = s.slice(0, max);
    return s.trim();
  }
  function splitList(selectorText: string): string[] {
    const parts: string[] = [];
    let start = 0;
    let bracket = 0;
    let paren = 0;
    let quote = "";
    for (let i = 0; i < selectorText.length; i++) {
      const ch = selectorText.charAt(i);
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (bracket > 0) {
        if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        continue;
      }
      if (paren > 0) {
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        continue;
      }
      if (ch === "[") bracket = 1;
      else if (ch === "(") paren = 1;
      else if (ch === ",") {
        parts.push(selectorText.slice(start, i).trim());
        start = i + 1;
      }
    }
    const tail = selectorText.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  }
  function boundary(s: string, index: number): boolean {
    if (index >= s.length) return true;
    return !/[a-z0-9_-]/i.test(s.charAt(index));
  }
  function findPseudos(
    part: string,
  ): { index: number; length: number; action: string }[] {
    const hits: { index: number; length: number; action: string }[] = [];
    let quote = "";
    let bracket = 0;
    let paren = 0;
    for (let i = 0; i < part.length; i++) {
      const ch = part.charAt(i);
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (bracket > 0) {
        if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        continue;
      }
      if (paren > 0) {
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        continue;
      }
      if (ch === "[") {
        bracket = 1;
        continue;
      }
      if (ch === "(") {
        paren = 1;
        continue;
      }
      if (ch !== ":") continue;
      const lower = part.slice(i).toLowerCase();
      if (lower.indexOf(":focus-visible") === 0 && boundary(part, i + 14)) {
        hits.push({ index: i, length: 14, action: "focus-visible" });
        i += 13;
        continue;
      }
      if (lower.indexOf(":hover") === 0 && boundary(part, i + 6)) {
        hits.push({ index: i, length: 6, action: "hover" });
        i += 5;
        continue;
      }
      if (lower.indexOf(":focus") === 0 && boundary(part, i + 6)) {
        hits.push({ index: i, length: 6, action: "focus-visible" });
        i += 5;
        continue;
      }
      if (lower.indexOf(":active") === 0 && boundary(part, i + 7)) {
        hits.push({ index: i, length: 7, action: "active" });
        i += 6;
        continue;
      }
    }
    return hits;
  }
  function triggerFor(part: string): { triggerSelector: string; actions: string[] } | null {
    const hits = findPseudos(part);
    const hit = hits.length > 0 ? hits[0]! : null;
    if (!hit || hit.index <= 0) return null;
    const prefix = part.slice(0, hit.index).trim();
    let suffix = "";
    let i = hit.index + hit.length;
    let bracket = 0;
    let paren = 0;
    let quote = "";
    while (i < part.length) {
      const ch = part.charAt(i);
      if (quote) {
        suffix += ch;
        if (ch === quote && part.charAt(i - 1) !== "\\") quote = "";
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        suffix += ch;
        i++;
        continue;
      }
      if (bracket > 0) {
        if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        suffix += ch;
        i++;
        continue;
      }
      if (paren > 0) {
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        suffix += ch;
        i++;
        continue;
      }
      if (ch === "[") {
        bracket = 1;
        suffix += ch;
        i++;
        continue;
      }
      if (ch === "(") {
        paren = 1;
        suffix += ch;
        i++;
        continue;
      }
      if (
        ch === " " ||
        ch === "\t" ||
        ch === "\n" ||
        ch === "\r" ||
        ch === "\f" ||
        ch === ">" ||
        ch === "+" ||
        ch === "~"
      ) {
        break;
      }
      if (ch === ":") {
        if (part.charAt(i + 1) === ":") break;
        const lower = part.slice(i).toLowerCase();
        if (lower.indexOf(":focus-visible") === 0 && boundary(part, i + 14)) {
          i += 14;
          continue;
        }
        if (lower.indexOf(":hover") === 0 && boundary(part, i + 6)) {
          i += 6;
          continue;
        }
        if (lower.indexOf(":focus") === 0 && boundary(part, i + 6)) {
          i += 6;
          continue;
        }
        if (lower.indexOf(":active") === 0 && boundary(part, i + 7)) {
          i += 7;
          continue;
        }
        const after = part.slice(i + 1).toLowerCase();
        const legacy = ["before", "after", "first-line", "first-letter"];
        let isLegacy = false;
        for (let n = 0; n < legacy.length; n++) {
          const name = legacy[n];
          if (after.indexOf(name) === 0) {
            const next = after.charAt(name.length);
            if (!next || !/[a-z0-9_-]/.test(next)) {
              isLegacy = true;
              break;
            }
          }
        }
        if (isLegacy) break;
        suffix += ch;
        i++;
        continue;
      }
      suffix += ch;
      i++;
    }
    let trig = (prefix + suffix).trim();
    if (!trig) return null;
    const last = trig.charAt(trig.length - 1);
    if (last === ">" || last === "+" || last === "~") trig += " *";
    const actions: string[] = [];
    for (let h = 0; h < hits.length; h++) {
      if (actions.indexOf(hits[h].action) === -1) actions.push(hits[h].action);
    }
    return { triggerSelector: trig, actions: actions };
  }
  function cssEscapeIdent(value: string): string {
    const str = String(value == null ? "" : value);
    let out = "";
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      const ch = str.charAt(i);
      if (code === 0) out += "\\ufffd";
      else if (
        (code >= 0x1 && code <= 0x1f) ||
        code === 0x7f ||
        (i === 0 && code >= 0x30 && code <= 0x39) ||
        (i === 1 && code >= 0x30 && code <= 0x39 && str.charCodeAt(0) === 0x2d) ||
        (i === 0 && code === 0x2d && str.length === 1)
      ) {
        out += "\\" + code.toString(16) + " ";
      } else if (code >= 0x80 || ch === "-" || ch === "_" || /[A-Za-z0-9]/.test(ch)) {
        out += ch;
      } else {
        out += "\\" + ch;
      }
    }
    return out;
  }

  // Bounded CSSOM walk (<=200 sheets, <=800 rules/level, <=12 levels,
  // <=2000 total rules, <=400 selector parts).
  const rawRules: string[] = [];
  let visitedRules = 0;
  const MAX_CSS_DEPTH = 12;
  const MAX_CSS_TOTAL = 2000;
  function collect(ruleList: any, depth: number): void {
    if (depth > MAX_CSS_DEPTH) {
      addCap("cssom-depth");
      return;
    }
    let all: any[] = [];
    try {
      all = Array.from(ruleList ?? []);
    } catch {
      return;
    }
    if (all.length > 800) addCap("cssom-rules-per-level");
    const arr = all.slice(0, 800);
    for (let i = 0; i < arr.length; i++) {
      if (rawRules.length >= 400) {
        addCap("cssom-selector-parts");
        return;
      }
      if (visitedRules >= MAX_CSS_TOTAL) {
        addCap("cssom-total");
        return;
      }
      visitedRules++;
      try {
        const r = arr[i];
        const sel = r && r.selectorText;
        if (typeof sel === "string") {
          const lower = sel.toLowerCase();
          if (
            lower.indexOf(":hover") !== -1 ||
            lower.indexOf(":focus") !== -1 ||
            lower.indexOf(":active") !== -1
          ) {
            const parts = splitList(sel);
            for (let p = 0; p < parts.length; p++) {
              const pl = parts[p].toLowerCase();
              if (
                pl.indexOf(":hover") !== -1 ||
                pl.indexOf(":focus") !== -1 ||
                pl.indexOf(":active") !== -1
              ) {
                rawRules.push(parts[p]);
                if (rawRules.length >= 400) {
                  addCap("cssom-selector-parts");
                  return;
                }
              }
            }
          }
        }
        if (r && r.cssRules && r.cssRules.length) collect(r.cssRules, depth + 1);
        if (rawRules.length >= 400) {
          addCap("cssom-selector-parts");
          return;
        }
      } catch {
        // one hostile rule must not end the walk
      }
    }
  }
  let sheets: any[] = [];
  try {
    const allSheets = Array.from(doc.styleSheets ?? []);
    if (allSheets.length > 200) addCap("cssom-sheets");
    sheets = allSheets.slice(0, 200);
  } catch {
    sheets = [];
  }
  for (let s = 0; s < sheets.length; s++) {
    try {
      collect(sheets[s].cssRules, 0);
    } catch {
      out.skippedSheets++;
    }
    if (rawRules.length >= 400) break;
  }

  function measurable(el: any): boolean {
    try {
      if (!el) return false;
      const rectFn = el["getBounding" + "ClientRect"];
      if (typeof rectFn === "function") {
        const r = rectFn.call(el);
        if (r && (Number(r.width) <= 0 || Number(r.height) <= 0)) return false;
      }
      if (typeof el.getClientRects === "function") {
        const rects = el.getClientRects();
        if (rects && typeof rects.length === "number" && rects.length === 0) return false;
      }
      const csFn = g["getComputed" + "Style"];
      if (typeof csFn === "function") {
        let cs: any = null;
        try {
          cs = csFn.call(g, el);
        } catch {
          cs = null;
        }
        if (cs) {
          const display = String(cs.display ?? "");
          const visibility = String(cs.visibility ?? "");
          if (display === "none" || visibility === "hidden" || visibility === "collapse") {
            return false;
          }
          const opacity = parseFloat(String(cs.opacity ?? ""));
          if (!Number.isNaN(opacity) && opacity <= 0.05) return false;
        }
        let parent: any = el.parentElement;
        let depth = 0;
        while (parent && depth < 16) {
          try {
            const pcs = csFn.call(g, parent);
            if (pcs) {
              const opacity = parseFloat(String(pcs.opacity ?? ""));
              if (!Number.isNaN(opacity) && opacity <= 0.05) return false;
            }
          } catch {}
          parent = parent.parentElement;
          depth++;
        }
      }
    } catch {}
    return true;
  }
  function attr(el: any, name: string): string | null {
    try {
      if (typeof el.getAttribute === "function") {
        const v = el.getAttribute(name);
        return v === null || v === undefined ? null : String(v);
      }
    } catch {}
    return null;
  }
  function tagOf(el: any): string {
    return String((el && el.tagName) || "").toLowerCase();
  }
  const labeledEls: any[] = [];
  function labelElement(el: any): number {
    let existing = labeledEls.indexOf(el);
    if (existing !== -1) return existing;
    existing = labeledEls.length;
    labeledEls.push(el);
    try {
      if (typeof el.setAttribute === "function") el.setAttribute("data-__midx", String(existing));
    } catch {}
    return existing;
  }
  function hasCandidate(el: any, action: string): boolean {
    const idx = labeledEls.indexOf(el);
    if (idx === -1) return false;
    for (let i = 0; i < out.candidates.length; i++) {
      if (out.candidates[i].index === idx && out.candidates[i].action === action) return true;
    }
    return false;
  }
  function addCandidate(el: any, triggerSelector: string, action: string): boolean {
    if (out.candidates.length >= maxCandidates) {
      addCap("candidates-" + maxCandidates);
      return false;
    }
    if (hasCandidate(el, action)) return false;
    const index = labelElement(el);
    const rawSel = String(triggerSelector == null ? "" : triggerSelector).trim();
    const fullSel = rawSel ? scrub(rawSel, 1000000) : "";
    const safeSel =
      rawSel && fullSel === rawSel && rawSel.length <= 200 ? rawSel : "el-" + index;
    out.candidates.push({
      triggerSelector: safeSel,
      action: action,
      index: index,
    });
    return true;
  }
  function describeElement(el: any): string {
    const tag = cssEscapeIdent(tagOf(el) || "*");
    const id = attr(el, "id");
    if (id) {
      const cleanId = scrub(id, 1000000);
      return cleanId === id && id.length <= 80 ? "#" + cssEscapeIdent(id) : tag;
    }
    const cls = attr(el, "class");
    if (cls) {
      const parts = cls.trim().split(/\s+/);
      const first = parts[0] || "";
      if (first) {
        const cleanCls = scrub(first, 1000000);
        if (cleanCls === first && first.length <= 80) {
          return tag + "." + cssEscapeIdent(first);
        }
      }
    }
    const flags = ["data-motion-pointer", "data-magnetic", "data-ripple", "aria-expanded", "data-state"];
    for (let i = 0; i < flags.length; i++) {
      if (attr(el, flags[i]) !== null) return tag + "[" + flags[i] + "]";
    }
    return tag;
  }
  function addRuleEntry(triggerSelector: string, action: string): void {
    if (!allows(action)) return;
    for (let i = 0; i < ruleEntries.length; i++) {
      if (ruleEntries[i].triggerSelector === triggerSelector && ruleEntries[i].action === action) {
        return;
      }
    }
    if (ruleEntries.length >= 120) {
      addCap("triggers-120");
      return;
    }
    ruleEntries.push({ triggerSelector: triggerSelector, action: action });
  }

  // Rule-derived trigger/action entries (dedupe, deterministic CSSOM order).
  const ruleEntries: { triggerSelector: string; action: string }[] = [];
  try {
    for (let r = 0; r < rawRules.length; r++) {
      const hit = triggerFor(rawRules[r]);
      if (!hit) continue;
      for (let a = 0; a < hit.actions.length; a++) {
        const action = hit.actions[a];
        if (action === "active") {
          if (allows("active")) addRuleEntry(hit.triggerSelector, "active");
          else if (pressExplicit) addRuleEntry(hit.triggerSelector, "press");
        } else {
          addRuleEntry(hit.triggerSelector, action);
        }
      }
    }
  } catch {}

  // Phase A: CSSOM rule triggers, round-robin across pools.
  const rulePools: { rawSelector: string; action: string; pool: any }[] = [];
  for (let i = 0; i < ruleEntries.length; i++) {
    try {
      const pool = doc.querySelectorAll(ruleEntries[i].triggerSelector);
      if (pool) {
        rulePools.push({
          rawSelector: ruleEntries[i].triggerSelector,
          action: ruleEntries[i].action,
          pool: pool,
        });
      }
    } catch {}
  }
  const rulePos: number[] = [];
  for (let i = 0; i < rulePools.length; i++) rulePos.push(0);
  let scanned = 0;
  let moreRules = rulePools.length > 0;
  while (moreRules && out.candidates.length < maxCandidates && scanned < 160) {
    moreRules = false;
    for (let p = 0; p < rulePools.length; p++) {
      if (out.candidates.length >= maxCandidates || scanned >= 160) break;
      const rp = rulePools[p];
      const len = typeof rp.pool.length === "number" ? rp.pool.length : 0;
      let inspected = 0;
      let added = false;
      while (
        rulePos[p] < len &&
        !added &&
        inspected < 4 &&
        scanned < 160 &&
        out.candidates.length < maxCandidates
      ) {
        const el = rp.pool[rulePos[p]];
        rulePos[p]++;
        inspected++;
        scanned++;
        if (!el || !measurable(el)) continue;
        if (hasCandidate(el, rp.action)) continue;
        if (addCandidate(el, rp.rawSelector, rp.action)) added = true;
      }
      if (rulePos[p] < len) moreRules = true;
    }
  }
  if (scanned >= 160 && moreRules) addCap("rule-scan-160");

  // Phase B: interactive element candidates, round-robin across elements.
  const interactiveSelectors = [
    "button",
    "a[href]",
    'input:not([type="password"])',
    "select",
    "textarea",
    "details > summary",
    "label[for]",
    '[role="button"]',
    "[aria-expanded]",
    "[data-state]",
    "[data-motion-pointer]",
    "[data-magnetic]",
    "[data-ripple]",
  ];
  const interactiveEls: any[] = [];
  const interactiveActions: string[][] = [];
  let interactiveScanned = 0;
  let interactiveCapHit = false;
  let interactiveScanHit = false;
  let interactiveNodeCapHit = false;
  for (let s = 0; s < interactiveSelectors.length; s++) {
    if (interactiveEls.length >= 32) {
      interactiveCapHit = true;
      break;
    }
    let nodes: any = null;
    try {
      nodes = doc.querySelectorAll(interactiveSelectors[s]);
    } catch {
      nodes = null;
    }
    if (!nodes) continue;
    const totalNodes = Number(nodes.length) || 0;
    if (totalNodes > 80) interactiveNodeCapHit = true;
    const len = Math.min(totalNodes, 80);
    let stoppedEarly = false;
    for (let n = 0; n < len; n++) {
      if (interactiveScanned >= 160) {
        interactiveScanHit = true;
        stoppedEarly = true;
        break;
      }
      if (interactiveEls.length >= 32) {
        interactiveCapHit = true;
        stoppedEarly = true;
        break;
      }
      const el = nodes[n];
      interactiveScanned++;
      if (!el) continue;
      if (interactiveEls.indexOf(el) !== -1) continue;
      const tag = tagOf(el);
      if (tag === "input" && String(attr(el, "type") || "").toLowerCase() === "password") continue;
      if (!measurable(el)) continue;
      const hasPointer =
        attr(el, "data-motion-pointer") !== null ||
        attr(el, "data-magnetic") !== null ||
        attr(el, "data-ripple") !== null;
      const toggleCapable =
        attr(el, "aria-expanded") !== null ||
        attr(el, "data-state") !== null ||
        tag === "summary";
      const clickable =
        tag === "button" ||
        tag === "a" ||
        tag === "input" ||
        tag === "select" ||
        tag === "textarea" ||
        tag === "summary" ||
        tag === "label" ||
        String(attr(el, "role") || "").toLowerCase() === "button" ||
        attr(el, "aria-expanded") !== null ||
        attr(el, "data-state") !== null;
      const focusable =
        clickable ||
        attr(el, "tabindex") !== null ||
        String(attr(el, "role") || "").toLowerCase() === "button";
      const actions: string[] = [];
      function addAction(name: string): void {
        if (!allows(name)) return;
        if (actions.indexOf(name) !== -1) return;
        actions.push(name);
      }
      if (hasPointer) addAction("pointer-path");
      addAction("hover");
      if (focusable) addAction("focus-visible");
      if (clickable) addAction("click");
      if (clickable) {
        if (allows("active")) addAction("active");
        else if (pressExplicit) addAction("press");
      }
      if (toggleCapable) addAction("toggle");
      if (actions.length === 0) continue;
      interactiveEls.push(el);
      interactiveActions.push(actions);
    }
    if (stoppedEarly) {
      if (interactiveEls.length >= 32) interactiveCapHit = true;
      if (interactiveScanned >= 160) interactiveScanHit = true;
      break;
    }
  }
  if (interactiveEls.length >= 32) interactiveCapHit = true;
  if (interactiveCapHit) addCap("interactive-elements-32");
  if (interactiveScanHit) addCap("interactive-scan-160");
  if (interactiveNodeCapHit) addCap("interactive-selector-80");
  const priorityActions = ["pointer-path", "hover", "focus-visible"];
  const secondaryActions = ["click", "active", "press", "toggle"];
  const buckets: Record<string, any[]> = {};
  for (let i = 0; i < priorityActions.length; i++) buckets[priorityActions[i]!] = [];
  for (let i = 0; i < secondaryActions.length; i++) buckets[secondaryActions[i]!] = [];
  for (let e = 0; e < interactiveEls.length; e++) {
    const el = interactiveEls[e];
    const actions = interactiveActions[e]!;
    for (let a = 0; a < actions.length; a++) {
      const bucket = buckets[actions[a]!];
      if (bucket) bucket.push(el);
    }
  }
  let interactiveRemaining = false;
  let priorityProcessed = 0;
  let priorityTotal = 0;
  for (let p = 0; p < priorityActions.length; p++) {
    priorityTotal += buckets[priorityActions[p]!]!.length;
  }
  let priorityDone = false;
  for (let p = 0; p < priorityActions.length && !priorityDone; p++) {
    const action = priorityActions[p]!;
    const bucket = buckets[action]!;
    for (let i = 0; i < bucket.length; i++) {
      if (out.candidates.length >= maxCandidates) {
        if (priorityProcessed < priorityTotal) interactiveRemaining = true;
        priorityDone = true;
        break;
      }
      const el = bucket[i];
      priorityProcessed++;
      if (hasCandidate(el, action)) continue;
      addCandidate(el, describeElement(el), action);
    }
  }
  const bucketPos: Record<string, number> = {};
  for (let i = 0; i < secondaryActions.length; i++) bucketPos[secondaryActions[i]!] = 0;
  let secondaryProgress = true;
  while (out.candidates.length < maxCandidates && secondaryProgress) {
    secondaryProgress = false;
    for (let a = 0; a < secondaryActions.length; a++) {
      if (out.candidates.length >= maxCandidates) {
        secondaryProgress = false;
        break;
      }
      const action = secondaryActions[a]!;
      const bucket = buckets[action]!;
      let pos = bucketPos[action]!;
      let added = false;
      while (pos < bucket.length && !added && out.candidates.length < maxCandidates) {
        const el = bucket[pos]!;
        pos++;
        if (hasCandidate(el, action)) continue;
        if (addCandidate(el, describeElement(el), action)) added = true;
      }
      bucketPos[action] = pos;
      if (added) secondaryProgress = true;
      if (pos < bucket.length) secondaryProgress = true;
    }
  }
  if (out.candidates.length >= maxCandidates) {
    let hadMore = interactiveRemaining;
    for (let p = 0; p < rulePools.length; p++) {
      const len = typeof rulePools[p].pool.length === "number" ? rulePools[p].pool.length : 0;
      if (rulePos[p] < len) hadMore = true;
    }
    for (let a = 0; a < secondaryActions.length; a++) {
      const action = secondaryActions[a]!;
      if (bucketPos[action]! < buckets[action]!.length) hadMore = true;
    }
    if (hadMore) addCap("candidates-" + maxCandidates);
  }
  return out;
};

export const MICRO_SNAPSHOT_SNIPPET = function (arg: {
  index: number;
  maxDescendants?: number;
}): any {
  const g = globalThis as any;
  const doc = g.document;
  const WATCH = [
    "transform",
    "opacity",
    "color",
    "backgroundColor",
    "backgroundPosition",
    "backgroundSize",
    "filter",
    "boxShadow",
    "letterSpacing",
    "borderRadius",
    "borderColor",
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "clipPath",
    "scale",
    "translate",
    "rotate",
    "fill",
    "stroke",
    "strokeDashoffset",
    "strokeDasharray",
    "maskPosition",
    "maskSize",
    "textShadow",
    "fontWeight",
    "fontVariationSettings",
    "width",
    "height",
    "display",
    "visibility",
    "outlineColor",
    "outlineWidth",
  ];
  const ATTRS = [
    "aria-expanded",
    "aria-pressed",
    "aria-checked",
    "aria-selected",
    "data-state",
    "class",
    "hidden",
  ];
  const KEY_ATTR = "data-__mkey";
  const maxDesc = Math.max(0, Math.min(24, Math.floor(Number(arg && arg.maxDescendants) || 24)));
  const MAX_SCAN = 120;
  function scrub(value: any, max: number): string {
    let s = "";
    try {
      s = String(value == null ? "" : value);
      const SECRET_KEY_SOURCE =
        "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
      const AUTH_RE =
        /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BEARER_RE =
        /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BASIC_RE =
        /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
      const redactValueToken = function (v: string): string {
        if (!v) return v;
        const first = v.charAt(0);
        if (first === '"' || first === "'") {
          return v.length >= 2 && v.charAt(v.length - 1) === first
            ? first + "[redacted]" + first
            : "[redacted]";
        }
        let end = v.length;
        while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
        return "[redacted]" + v.slice(end);
      };
      const PROSE_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s+(?:is|are|was|were)\\s+)",
        "gi",
      );
      const KV_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s*[:=]\\s*)",
        "gi",
      );
      const scanSecretValue = function (input: string, start: number): number {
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
      };
      const redactAssignments = function (input: string, re: RegExp): string {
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
          const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
          out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
          cursor = valueEnd;
          re.lastIndex = valueEnd;
        }
        return out + input.slice(cursor);
      };
      const stripTail = function (v: string): string {
        let out = v;
        const q = out.indexOf("?");
        if (q !== -1) out = out.slice(0, q);
        out = out.replace(/([^\s"'<>`]*)#[^\s"'<>`]*/g, function (m: string, p: string): string {
          return p &&
            (/[\/]/.test(p) || /^\.{1,2}\//.test(p) || /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(p))
            ? p
            : m;
        });
        return out;
      };
      const redactUrlToken = function (raw: string): string {
        const text = String(raw || "");
        if (/^data:/i.test(text)) {
          const m = /^data:([^;,?#\s]*)/i.exec(text);
          const mime =
            m && m[1] ? String(m[1]).trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "") : "";
          return mime ? "data:" + mime : "data:";
        }
        const opaque = /^(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):/i.exec(text);
        if (opaque) return opaque[1].toLowerCase() + ":";
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
        if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
          return scheme[1].toLowerCase() + ":";
        }
        let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
        const cut = out.search(/[?#]/);
        if (cut !== -1) out = out.slice(0, cut);
        return out;
      };
      const redactRef = function (raw: string): string {
        const v = String(raw || "").trim();
        if (!v || v.charAt(0) === "#") return v;
        if (/^([a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(v)) return redactUrlToken(v);
        return stripTail(v);
      };
      s = s.replace(/\bdata:[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
        function (_m: string, dq: string, sq: string, bare: string, closer: string): string {
          const inner = dq !== undefined ? dq : sq !== undefined ? sq : bare;
          const trimmed = String(inner == null ? "" : inner).trim();
          if (!trimmed || trimmed.charAt(0) === "#") return _m;
          const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
          return "url(" + quote + redactRef(trimmed) + quote + (closer === ")" ? ")" : "");
        },
      );
      s = s.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`)]*[@?#/\\]))[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
        function (_m: string, scheme: string): string {
          return String(scheme).toLowerCase() + ":";
        },
      );
      s = s.replace(
        /(^|[\s"'(=,;])((?:[\\/]{2})[^\s"'<>`)]*)/g,
        function (_m: string, lead: string, url: string): string {
          return lead + redactUrlToken(url);
        },
      );
      s = s.replace(/[^\s"'<>`]*\?[^\s"'<>`]*/g, function (m: string): string {
        const q = m.indexOf("?");
        return /[\/=.:]/.test(m.slice(0, q)) ? stripTail(m) : m;
      });
      s = s.replace(/[^\s"'<>`]*#[^\s"'<>`]*/g, function (m: string): string {
        const h = m.indexOf("#");
        const prefix = m.slice(0, h);
        if (
          prefix &&
          (/[\/]/.test(prefix) ||
            /^\.{1,2}\//.test(m) ||
            /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(prefix))
        ) {
          return prefix;
        }
        return m;
      });
      s = s.replace(AUTH_RE, function (_m: string, k: string, sep: string): string {
        return k + sep + "[redacted]";
      });
      s = s.replace(BEARER_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = s.replace(BASIC_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = redactAssignments(s, PROSE_PREFIX_RE);
      s = redactAssignments(s, KV_PREFIX_RE);
    } catch {}
    if (s.length > max) s = s.slice(0, max);
    return s;
  }
  function nowSafe(): number {
    try {
      if (g.performance && typeof g.performance.now === "function") return Number(g.performance.now());
    } catch {}
    return Date.now();
  }
  function readMeta(cs: any): any {
    const meta: any = {
      transitionDuration: "",
      transitionTimingFunction: "",
      transitionProperty: "",
      transitionDelay: "",
      animationName: "",
      animationDuration: "",
      animationDelay: "",
      animationTimingFunction: "",
      animationIterationCount: "",
      animationDirection: "",
      animationFillMode: "",
    };
    if (!cs) return meta;
    try {
      meta.transitionDuration = scrub(cs.transitionDuration || "", 160);
      meta.transitionTimingFunction = scrub(cs.transitionTimingFunction || "", 160);
      meta.transitionProperty = scrub(cs.transitionProperty || "", 160);
      meta.transitionDelay = scrub(cs.transitionDelay || "", 160);
      meta.animationName = scrub(cs.animationName || "", 160);
      meta.animationDuration = scrub(cs.animationDuration || "", 160);
      meta.animationDelay = scrub(cs.animationDelay || "", 160);
      meta.animationTimingFunction = scrub(cs.animationTimingFunction || "", 160);
      meta.animationIterationCount = scrub(cs.animationIterationCount || "", 160);
      meta.animationDirection = scrub(cs.animationDirection || "", 160);
      meta.animationFillMode = scrub(cs.animationFillMode || "", 160);
    } catch {}
    return meta;
  }
  function readTarget(el: any, pseudo: string | null): any {
    let cs: any = null;
    try {
      cs = pseudo ? g.getComputedStyle(el, pseudo) : g.getComputedStyle(el);
    } catch {
      cs = null;
    }
    const styles: any = {};
    for (let p = 0; p < WATCH.length; p++) {
      const prop = WATCH[p];
      let value = "";
      try {
        if (cs) {
          const raw = cs[prop];
          value = raw === undefined || raw === null ? String(cs.getPropertyValue(prop) || "") : String(raw);
        }
      } catch {
        value = "";
      }
      styles[prop] = scrub(value, 160);
    }
    if (pseudo) {
      try {
        styles.content = cs ? scrub(String(cs.content || ""), 160) : "";
      } catch {
        styles.content = "";
      }
    }
    return { styles: styles, meta: readMeta(cs) };
  }
  function readAttrs(el: any): any {
    const attrs: any = {};
    for (let i = 0; i < ATTRS.length; i++) {
      try {
        if (typeof el.getAttribute === "function") {
          const v = el.getAttribute(ATTRS[i]);
          if (v !== null && v !== undefined && String(v) !== "") {
            attrs[ATTRS[i]] = scrub(String(v), 160);
          }
        }
      } catch {}
    }
    return attrs;
  }
  function readRect(el: any): any {
    try {
      if (typeof el.getBoundingClientRect === "function") {
        const r = el.getBoundingClientRect();
        return {
          x: Math.round(Number(r.x) * 100) / 100 || 0,
          y: Math.round(Number(r.y) * 100) / 100 || 0,
          width: Math.round(Number(r.width) * 100) / 100 || 0,
          height: Math.round(Number(r.height) * 100) / 100 || 0,
        };
      }
    } catch {}
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    try {
      let prev: any = node.previousElementSibling;
      let steps = 0;
      while (prev) {
        if (steps >= 4096) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        prev = prev.previousElementSibling;
        steps++;
      }
      if (!hasSibling) {
        let next: any = node.nextElementSibling;
        steps = 0;
        while (next) {
          if (steps >= 4096) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          next = next.nextElementSibling;
          steps++;
        }
      }
    } catch {
      return "";
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  function selPath(el: any): string {
    const parts: string[] = [];
    let node: any = el;
    let depth = 0;
    while (node) {
      if (depth >= 64) return "";
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      parts.unshift(String(node.tagName || "*").toLowerCase() + suffix);
      node = node.parentElement;
      depth++;
    }
    const path = parts.join(">");
    return scrub(path, 200);
  }
  function keyFor(el: any, n: number): string {
    try {
      if (typeof el.getAttribute === "function") {
        const existing = el.getAttribute(KEY_ATTR);
        if (existing) return String(existing).slice(0, 64);
      }
    } catch {}
    let key = "";
    try {
      let seq = Number(g.__awwMicroKeySeq) || 0;
      seq++;
      g.__awwMicroKeySeq = seq;
      key = "m" + seq + "_" + n;
    } catch {
      key = "m_" + nowSafe().toFixed(0) + "_" + n;
    }
    try {
      if (typeof el.setAttribute === "function") el.setAttribute(KEY_ATTR, key);
    } catch {}
    return key;
  }
  function cssEscapeIdent(value: string): string {
    const str = String(value == null ? "" : value);
    let out = "";
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      const ch = str.charAt(i);
      if (code === 0) out += "\\ufffd";
      else if (
        (code >= 0x1 && code <= 0x1f) ||
        code === 0x7f ||
        (i === 0 && code >= 0x30 && code <= 0x39) ||
        (i === 1 && code >= 0x30 && code <= 0x39 && str.charCodeAt(0) === 0x2d) ||
        (i === 0 && code === 0x2d && str.length === 1)
      ) {
        out += "\\" + code.toString(16) + " ";
      } else if (code >= 0x80 || ch === "-" || ch === "_" || /[A-Za-z0-9]/.test(ch)) {
        out += ch;
      } else {
        out += "\\" + ch;
      }
    }
    return out;
  }
  function selectorFor(el: any, index: number): string {
    const tag = cssEscapeIdent(String(el.tagName || "*").toLowerCase().slice(0, 24) || "*");
    let out = tag;
    try {
      const id = el.id ? String(el.id) : "";
      if (id) out += "#" + cssEscapeIdent(scrub(id, 60));
      else if (typeof el.getAttribute === "function") {
        const cls = el.getAttribute("class");
        if (cls) {
          const parts = String(cls).trim().split(/\s+/);
          if (parts[0]) out += "." + cssEscapeIdent(scrub(parts[0], 60));
        }
      }
    } catch {}
    return scrub(out, 120) + "";
  }
  function isHidden(el: any, cs: any): boolean {
    try {
      if (cs) {
        const display = String(cs.display ?? "");
        const visibility = String(cs.visibility ?? "");
        if (display === "none" || visibility === "hidden" || visibility === "collapse") return true;
      }
    } catch {}
    try {
      if (typeof el.getBoundingClientRect === "function") {
        const r = el.getBoundingClientRect();
        if (r && (Number(r.width) <= 0 || Number(r.height) <= 0)) return true;
      }
    } catch {}
    return false;
  }
  try {
    const trigger = doc.querySelector("[data-__midx='" + Number(arg && arg.index) + "']");
    if (!trigger) return null;
    const triggerPath = selPath(trigger);
    const elements: any[] = [trigger];
    let nodes: any = null;
    let descendantsCapped = false;
    let scanCapped = false;
    try {
      if (typeof trigger.getElementsByTagName === "function") nodes = trigger.getElementsByTagName("*");
      else if (typeof trigger.querySelectorAll === "function") nodes = trigger.querySelectorAll("*");
    } catch {
      nodes = null;
    }
    if (nodes) {
      const total = Number(nodes.length) || 0;
      if (total > maxDesc || total > MAX_SCAN) {
        if (total > maxDesc) descendantsCapped = true;
        if (total > MAX_SCAN) scanCapped = true;
      }
      const len = Math.min(total, MAX_SCAN);
      for (let n = 0; n < len && elements.length <= maxDesc; n++) {
        try {
          if (nodes[n]) elements.push(nodes[n]);
        } catch {}
      }
    } else {
      const queue: any[] = [];
      try {
        const kids = trigger.children;
        const count = Math.min(Number(kids ? kids.length : 0) || 0, MAX_SCAN);
        for (let c = 0; c < count; c++) queue.push(kids[c]);
      } catch {}
      let head = 0;
      let scanned = 0;
      while (head < queue.length && scanned < MAX_SCAN && elements.length <= maxDesc) {
        const el = queue[head++];
        scanned++;
        if (!el) continue;
        elements.push(el);
        try {
          const kids = el.children;
          const count = Math.min(Number(kids ? kids.length : 0) || 0, MAX_SCAN);
          for (let c = 0; c < count; c++) queue.push(kids[c]);
        } catch {}
      }
      if (elements.length > maxDesc) descendantsCapped = true;
      if (head < queue.length || scanned >= MAX_SCAN) scanCapped = true;
    }
    const out: any[] = [];
    for (let i = 0; i < elements.length; i++) {
      try {
        const el = elements[i];
        const fullPath = selPath(el);
        let relativePath = "";
        if (i > 0) {
          if (triggerPath && fullPath && fullPath.indexOf(triggerPath + ">") === 0) {
            relativePath = fullPath.slice(triggerPath.length + 1);
          } else {
            relativePath = selectorFor(el, i);
          }
        }
        let cs: any = null;
        try {
          cs = g.getComputedStyle(el);
        } catch {
          cs = null;
        }
        const main = readTarget(el, null);
        let before: any = null;
        let after: any = null;
        try {
          before = readTarget(el, "::before");
        } catch {
          before = { styles: {}, meta: readMeta(null) };
        }
        try {
          after = readTarget(el, "::after");
        } catch {
          after = { styles: {}, meta: readMeta(null) };
        }
        const selector = selectorFor(el, i);
        out.push({
          key: keyFor(el, i),
          label: selector + "[" + i + "]",
          selector: selector,
          relativePath: relativePath,
          path: fullPath,
          tag: String(el.tagName || "*").toLowerCase().slice(0, 24) || "*",
          styles: main.styles,
          attrs: readAttrs(el),
          rect: readRect(el),
          hidden: isHidden(el, cs),
          meta: main.meta,
          pseudo: {
            "::before": before,
            "::after": after,
          },
        });
      } catch {}
    }
    return {
      elements: out,
      truncated: descendantsCapped || scanCapped,
      descendantsCapped: descendantsCapped,
      scanCapped: scanCapped,
    };
  } catch {
    return null;
  }
};

export const MICRO_SAMPLER_START_SNIPPET = function (arg: {
  index: number;
  maxSamples?: number;
  maxDurationMs?: number;
  maxDescendants?: number;
  pseudoKeys?: string[];
}): boolean {
  const g = globalThis as any;
  const doc = g.document;
  const WATCH = [
    "transform",
    "opacity",
    "color",
    "backgroundColor",
    "backgroundPosition",
    "backgroundSize",
    "filter",
    "boxShadow",
    "letterSpacing",
    "borderRadius",
    "borderColor",
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "clipPath",
    "scale",
    "translate",
    "rotate",
    "fill",
    "stroke",
    "strokeDashoffset",
    "strokeDasharray",
    "maskPosition",
    "maskSize",
    "textShadow",
    "fontWeight",
    "fontVariationSettings",
    "width",
    "height",
    "display",
    "visibility",
    "outlineColor",
    "outlineWidth",
  ];
  const PSEUDO_WATCH = [
    "transform",
    "opacity",
    "color",
    "backgroundColor",
    "borderColor",
    "filter",
    "boxShadow",
    "borderRadius",
    "clipPath",
    "scale",
    "translate",
    "fill",
    "stroke",
    "strokeDashoffset",
    "display",
    "visibility",
    "content",
  ];
  const ATTRS = ["aria-expanded", "aria-pressed", "aria-checked", "data-state", "class"];
  const KEY_ATTR = "data-__mkey";
  const maxSamples = Math.max(2, Math.min(90, Math.floor(Number(arg && arg.maxSamples) || 90)));
  const maxDurationMs = Math.max(
    100,
    Math.min(1200, Math.floor(Number(arg && arg.maxDurationMs) || 1200)),
  );
  const maxDesc = Math.max(0, Math.min(24, Math.floor(Number(arg && arg.maxDescendants) || 24)));
  function scrub(value: any, max: number): string {
    let s = "";
    try {
      s = String(value == null ? "" : value);
      const SECRET_KEY_SOURCE =
        "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
      const AUTH_RE =
        /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BEARER_RE =
        /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BASIC_RE =
        /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
      const redactValueToken = function (v: string): string {
        if (!v) return v;
        const first = v.charAt(0);
        if (first === '"' || first === "'") {
          return v.length >= 2 && v.charAt(v.length - 1) === first
            ? first + "[redacted]" + first
            : "[redacted]";
        }
        let end = v.length;
        while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
        return "[redacted]" + v.slice(end);
      };
      const PROSE_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s+(?:is|are|was|were)\\s+)",
        "gi",
      );
      const KV_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s*[:=]\\s*)",
        "gi",
      );
      const scanSecretValue = function (input: string, start: number): number {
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
      };
      const redactAssignments = function (input: string, re: RegExp): string {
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
          const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
          out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
          cursor = valueEnd;
          re.lastIndex = valueEnd;
        }
        return out + input.slice(cursor);
      };
      const stripTail = function (v: string): string {
        let out = v;
        const q = out.indexOf("?");
        if (q !== -1) out = out.slice(0, q);
        out = out.replace(/([^\s"'<>`]*)#[^\s"'<>`]*/g, function (m: string, p: string): string {
          return p &&
            (/[\/]/.test(p) || /^\.{1,2}\//.test(p) || /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(p))
            ? p
            : m;
        });
        return out;
      };
      const redactUrlToken = function (raw: string): string {
        const text = String(raw || "");
        if (/^data:/i.test(text)) {
          const m = /^data:([^;,?#\s]*)/i.exec(text);
          const mime =
            m && m[1] ? String(m[1]).trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "") : "";
          return mime ? "data:" + mime : "data:";
        }
        const opaque = /^(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):/i.exec(text);
        if (opaque) return opaque[1].toLowerCase() + ":";
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
        if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
          return scheme[1].toLowerCase() + ":";
        }
        let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
        const cut = out.search(/[?#]/);
        if (cut !== -1) out = out.slice(0, cut);
        return out;
      };
      const redactRef = function (raw: string): string {
        const v = String(raw || "").trim();
        if (!v || v.charAt(0) === "#") return v;
        if (/^([a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(v)) return redactUrlToken(v);
        return stripTail(v);
      };
      s = s.replace(/\bdata:[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
        function (_m: string, dq: string, sq: string, bare: string, closer: string): string {
          const inner = dq !== undefined ? dq : sq !== undefined ? sq : bare;
          const trimmed = String(inner == null ? "" : inner).trim();
          if (!trimmed || trimmed.charAt(0) === "#") return _m;
          const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
          return "url(" + quote + redactRef(trimmed) + quote + (closer === ")" ? ")" : "");
        },
      );
      s = s.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`)]*[@?#/\\]))[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
        function (_m: string, scheme: string): string {
          return String(scheme).toLowerCase() + ":";
        },
      );
      s = s.replace(
        /(^|[\s"'(=,;])((?:[\\/]{2})[^\s"'<>`)]*)/g,
        function (_m: string, lead: string, url: string): string {
          return lead + redactUrlToken(url);
        },
      );
      s = s.replace(/[^\s"'<>`]*\?[^\s"'<>`]*/g, function (m: string): string {
        const q = m.indexOf("?");
        return /[\/=.:]/.test(m.slice(0, q)) ? stripTail(m) : m;
      });
      s = s.replace(/[^\s"'<>`]*#[^\s"'<>`]*/g, function (m: string): string {
        const h = m.indexOf("#");
        const prefix = m.slice(0, h);
        if (
          prefix &&
          (/[\/]/.test(prefix) ||
            /^\.{1,2}\//.test(m) ||
            /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(prefix))
        ) {
          return prefix;
        }
        return m;
      });
      s = s.replace(AUTH_RE, function (_m: string, k: string, sep: string): string {
        return k + sep + "[redacted]";
      });
      s = s.replace(BEARER_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = s.replace(BASIC_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = redactAssignments(s, PROSE_PREFIX_RE);
      s = redactAssignments(s, KV_PREFIX_RE);
    } catch {}
    if (s.length > max) s = s.slice(0, max);
    return s;
  }
  function perfNow(): number {
    try {
      if (g.performance && typeof g.performance.now === "function") return Number(g.performance.now());
    } catch {}
    return Date.now();
  }
  function keyFor(el: any, n: number): string {
    try {
      if (typeof el.getAttribute === "function") {
        const existing = el.getAttribute(KEY_ATTR);
        if (existing) return String(existing).slice(0, 64);
      }
    } catch {}
    let key = "";
    try {
      let seq = Number(g.__awwMicroKeySeq) || 0;
      seq++;
      g.__awwMicroKeySeq = seq;
      key = "m" + seq + "_s" + n;
    } catch {
      key = "ms_" + n;
    }
    try {
      if (typeof el.setAttribute === "function") el.setAttribute(KEY_ATTR, key);
    } catch {}
    return key;
  }
  try {
    const trigger = doc.querySelector("[data-__midx='" + Number(arg && arg.index) + "']");
    if (!trigger) return false;
    const elements: any[] = [trigger];
    const keys: string[] = [keyFor(trigger, 0)];
    const caps: string[] = [];
    let nodes: any = null;
    try {
      if (typeof trigger.getElementsByTagName === "function") nodes = trigger.getElementsByTagName("*");
      else if (typeof trigger.querySelectorAll === "function") nodes = trigger.querySelectorAll("*");
    } catch {
      nodes = null;
    }
    if (nodes) {
      const total = Number(nodes.length) || 0;
      if (total > maxDesc) caps.push("sampler-descendants-" + maxDesc);
      if (total > 120) caps.push("sampler-scan-120");
      const len = Math.min(total, 120);
      for (let n = 0; n < len && elements.length <= maxDesc; n++) {
        try {
          const el = nodes[n];
          if (!el) continue;
          elements.push(el);
          keys.push(keyFor(el, elements.length - 1));
        } catch {}
      }
    } else {
      const queue: any[] = [];
      try {
        const kids = trigger.children;
        const count = Math.min(Number(kids ? kids.length : 0) || 0, 120);
        for (let c = 0; c < count; c++) queue.push(kids[c]);
      } catch {}
      let head = 0;
      let scanned = 0;
      while (head < queue.length && scanned < 120 && elements.length <= maxDesc) {
        const el = queue[head++];
        scanned++;
        if (!el) continue;
        elements.push(el);
        keys.push(keyFor(el, elements.length - 1));
        try {
          const kids = el.children;
          const count = Math.min(Number(kids ? kids.length : 0) || 0, 120);
          for (let c = 0; c < count; c++) queue.push(kids[c]);
        } catch {}
      }
      if (elements.length > maxDesc) caps.push("sampler-descendants-" + maxDesc);
      if (head < queue.length || scanned >= 120) caps.push("sampler-scan-120");
    }
    const pseudoMap: Record<string, boolean> = {};
    try {
      if (arg && Array.isArray(arg.pseudoKeys)) {
        for (let i = 0; i < arg.pseudoKeys.length; i++) {
          pseudoMap[String(arg.pseudoKeys[i])] = true;
        }
      }
    } catch {}
    if (keys[0]) pseudoMap[keys[0]] = true;
    function readAttrs(el: any): any {
      const attrs: any = {};
      for (let i = 0; i < ATTRS.length; i++) {
        try {
          if (typeof el.getAttribute === "function") {
            const v = el.getAttribute(ATTRS[i]);
            if (v !== null && v !== undefined && String(v) !== "") {
              attrs[ATTRS[i]] = scrub(String(v), 160);
            }
          }
        } catch {}
      }
      return attrs;
    }
    function readStyles(el: any, cs: any, pseudo: boolean): any {
      const styles: any = {};
      const list = pseudo ? PSEUDO_WATCH : WATCH;
      let pcs = cs;
      for (let p = 0; p < list.length; p++) {
        const prop = list[p];
        if (pseudo && prop !== "content") {
          // pseudo uses its own computed style object passed via cs
        }
        let value = "";
        try {
          if (pcs) {
            const raw = pcs[prop];
            value = raw === undefined || raw === null ? String(pcs.getPropertyValue(prop) || "") : String(raw);
          }
        } catch {
          value = "";
        }
        styles[prop] = scrub(value, 160);
      }
      return styles;
    }
    function readFrame(t: number): any {
      const els: any[] = [];
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i];
        const key = keys[i];
        let cs: any = null;
        try {
          cs = g.getComputedStyle(el);
        } catch {
          cs = null;
        }
        const entry: any = {
          key: key,
          styles: readStyles(el, cs, false),
          attrs: readAttrs(el),
        };
        if (pseudoMap[key]) {
          const pseudo: any = {};
          try {
            const bcs = g.getComputedStyle(el, "::before");
            pseudo["::before"] = readStyles(el, bcs, true);
          } catch {}
          try {
            const acs = g.getComputedStyle(el, "::after");
            pseudo["::after"] = readStyles(el, acs, true);
          } catch {}
          entry.pseudo = pseudo;
        }
        els.push(entry);
      }
      return { t: Math.round(t * 100) / 100, els: els };
    }
    try {
      if (g.__aww_micro_sampler && typeof g.__aww_micro_sampler === "object") {
        g.__aww_micro_sampler.active = false;
        g.__aww_micro_sampler.done = true;
      }
    } catch {}
    const start = perfNow();
    const state: any = {
      active: true,
      done: false,
      armed: false,
      armedAt: 0,
      start: start,
      lastChangeAt: 0,
      lastSig: "",
      samples: [] as any[],
      maxSamples: maxSamples,
      maxDurationMs: maxDurationMs,
      truncated: false,
      stopReason: "",
      caps: caps,
      marks: {} as Record<string, number>,
    };
    try {
      g.__aww_micro_sampler = state;
    } catch {
      return false;
    }
    function schedule(): void {
      try {
        if (typeof g.requestAnimationFrame === "function") g.requestAnimationFrame(tick);
        else if (typeof g.setTimeout === "function") g.setTimeout(tick, 16);
      } catch {}
    }
    function tick(): void {
      try {
        if (!state.active || state.done) return;
        const now = perfNow();
        const elapsed = now - state.start;
        const frame = readFrame(elapsed);
        let sig = "";
        try {
          sig = JSON.stringify(frame.els);
        } catch {
          sig = String(elapsed);
        }
        if (state.lastSig && sig !== state.lastSig) state.lastChangeAt = now;
        state.lastSig = sig;
        state.samples.push(frame);
        if (state.samples.length >= state.maxSamples) {
          state.done = true;
          state.truncated = true;
          state.stopReason = "max-samples";
          return;
        }
        if (elapsed >= state.maxDurationMs) {
          state.done = true;
          state.truncated = true;
          state.stopReason = "max-duration";
          return;
        }
        if (state.armed) {
          const lastActivity = Math.max(state.lastChangeAt || 0, state.armedAt || 0);
          if (now - lastActivity >= 100) {
            state.done = true;
            state.stopReason = "stable";
            return;
          }
        }
        schedule();
      } catch {
        try {
          state.done = true;
          state.stopReason = "error";
        } catch {}
      }
    }
    tick();
    return true;
  } catch {
    return false;
  }
};

export const MICRO_SAMPLER_FINISH_SNIPPET = async function (arg?: {
  maxWaitMs?: number;
}): Promise<any> {
  const g = globalThis as any;
  function perfNow(): number {
    try {
      if (g.performance && typeof g.performance.now === "function") return Number(g.performance.now());
    } catch {}
    return Date.now();
  }
  const state = g.__aww_micro_sampler;
  if (!state) return null;
  try {
    if (state.active && !state.done) {
      state.armed = true;
      state.armedAt = perfNow();
    }
  } catch {}
  const maxWait =
    Math.max(100, Math.min(1500, Math.floor(Number(arg && arg.maxWaitMs) || 1500)));
  return new Promise(function (resolve: any) {
    const started = perfNow();
    let resolved = false;
    function finish(): void {
      if (resolved) return;
      resolved = true;
      try {
        if (state.active) state.active = false;
        if (!state.done) state.done = true;
      } catch {}
      let payload: any = null;
      try {
        const caps: string[] = [];
        try {
          if (Array.isArray(state.caps)) {
            for (let i = 0; i < state.caps.length && i < 8; i++) caps.push(String(state.caps[i]));
          }
        } catch {}
        if (Array.isArray(state.samples) && state.samples.length >= Number(state.maxSamples || 90)) {
          if (caps.indexOf("sampler-max-samples") === -1) caps.push("sampler-max-samples");
        }
        if (state.stopReason === "max-duration") {
          if (caps.indexOf("sampler-max-duration") === -1) caps.push("sampler-max-duration");
        }
        const marks: Record<string, number> = {};
        try {
          if (state.marks && typeof state.marks === "object") {
            for (const key of Object.keys(state.marks)) {
              if (Object.keys(marks).length >= 8) break;
              const value = Number(state.marks[key]);
              if (isFinite(value) && value >= 0) marks[key] = Math.round(value * 100) / 100;
            }
          }
        } catch {}
        payload = {
          samples: Array.isArray(state.samples) ? state.samples : [],
          elapsedMs: Math.max(0, Math.round(perfNow() - Number(state.start || started))),
          truncated: !!state.truncated,
          stopReason: String(state.stopReason || "stable"),
          caps: caps,
          marks: marks,
          count: Array.isArray(state.samples) ? state.samples.length : 0,
        };
      } catch {
        payload = { samples: [], elapsedMs: 0, truncated: true, stopReason: "error", caps: [], count: 0 };
      }
      try {
        delete g.__aww_micro_sampler;
      } catch {
        try {
          g.__aww_micro_sampler = null;
        } catch {}
      }
      resolve(payload);
    }
    function poll(): void {
      try {
        if (!state || state.done) {
          finish();
          return;
        }
        if (perfNow() - started >= maxWait) {
          try {
            state.done = true;
            state.truncated = true;
            state.stopReason = state.stopReason || "timeout";
          } catch {}
          finish();
          return;
        }
      } catch {}
      try {
        if (typeof g.setTimeout === "function") g.setTimeout(poll, 16);
        else finish();
      } catch {
        finish();
      }
    }
    poll();
  });
};

export const MICRO_STABILITY_SNIPPET = function (arg: {
  index: number;
  maxDescendants?: number;
}): { running: number; signature: string; maxTransitionMs: number } | null {
  const g = globalThis as any;
  const doc = g.document;
  const WATCH = [
    "transform",
    "opacity",
    "color",
    "backgroundColor",
    "backgroundPosition",
    "backgroundSize",
    "filter",
    "boxShadow",
    "letterSpacing",
    "borderRadius",
    "borderColor",
    "borderTopColor",
    "borderRightColor",
    "borderBottomColor",
    "borderLeftColor",
    "clipPath",
    "scale",
    "translate",
    "rotate",
    "fill",
    "stroke",
    "strokeDashoffset",
    "strokeDasharray",
    "maskPosition",
    "maskSize",
    "textShadow",
    "fontWeight",
    "fontVariationSettings",
    "width",
    "height",
    "display",
    "visibility",
    "outlineColor",
    "outlineWidth",
  ];
  const maxDesc = Math.max(0, Math.min(24, Math.floor(Number(arg && arg.maxDescendants) || 24)));
  function parseTimes(raw: any): number[] {
    const out: number[] = [];
    let s = "";
    try {
      s = String(raw == null ? "" : raw);
    } catch {
      s = "";
    }
    const parts = s.split(",");
    for (let i = 0; i < parts.length && out.length < 16; i++) {
      const token = parts[i].trim().toLowerCase();
      if (!token) continue;
      const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(ms|s)?$/.exec(token);
      if (!m) continue;
      const n = Number(m[1]);
      if (!isFinite(n)) continue;
      out.push(m[2] === "s" ? n * 1000 : n);
    }
    return out;
  }
  function transitionMax(cs: any): number {
    if (!cs) return 0;
    let durations: number[] = [];
    let delays: number[] = [];
    try {
      durations = parseTimes(cs.transitionDuration);
      delays = parseTimes(cs.transitionDelay);
    } catch {
      return 0;
    }
    let best = 0;
    for (let i = 0; i < durations.length && i < 16; i++) {
      const delay = delays.length > 0 ? delays[i % delays.length]! : 0;
      const total = Math.max(0, durations[i]! + delay);
      if (total > best) best = total;
    }
    return best;
  }
  try {
    const trigger = doc.querySelector("[data-__midx='" + Number(arg && arg.index) + "']");
    if (!trigger) return null;
    const elements: any[] = [trigger];
    let nodes: any = null;
    try {
      if (typeof trigger.getElementsByTagName === "function") nodes = trigger.getElementsByTagName("*");
      else if (typeof trigger.querySelectorAll === "function") nodes = trigger.querySelectorAll("*");
    } catch {
      nodes = null;
    }
    if (nodes) {
      const len = Math.min(Number(nodes.length) || 0, 120);
      for (let n = 0; n < len && elements.length <= maxDesc; n++) {
        try {
          if (nodes[n]) elements.push(nodes[n]);
        } catch {}
      }
    }
    let maxTransitionMs = 0;
    let hash = 5381;
    let sigLen = 0;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      let cs: any = null;
      try {
        cs = g.getComputedStyle(el);
      } catch {
        cs = null;
      }
      if (cs) {
        const tmax = transitionMax(cs);
        if (tmax > maxTransitionMs) maxTransitionMs = tmax;
      }
      for (let p = 0; p < WATCH.length; p++) {
        let value = "";
        try {
          if (cs) {
            const raw = cs[WATCH[p]];
            value = raw === undefined || raw === null ? String(cs.getPropertyValue(WATCH[p]) || "") : String(raw);
          }
        } catch {
          value = "";
        }
        if (value.length > 100) value = value.slice(0, 100);
        const text = i + ":" + WATCH[p] + "=" + value + ";";
        sigLen += text.length;
        for (let k = 0; k < text.length; k++) {
          hash = ((hash * 33) ^ text.charCodeAt(k)) >>> 0;
        }
      }
      if (i === 0) {
        for (let pi = 0; pi < 2; pi++) {
          try {
            const pcs = g.getComputedStyle(el, pi === 0 ? "::before" : "::after");
            const pMax = transitionMax(pcs);
            if (pMax > maxTransitionMs) maxTransitionMs = pMax;
            for (const prop of ["opacity", "transform", "content"]) {
              const raw = pcs ? pcs[prop] : "";
              const text = "p" + pi + ":" + prop + "=" + String(raw || "").slice(0, 100) + ";";
              sigLen += text.length;
              for (let k = 0; k < text.length; k++) {
                hash = ((hash * 33) ^ text.charCodeAt(k)) >>> 0;
              }
            }
          } catch {}
        }
      }
    }
    let running = 0;
    try {
      let anims: any = null;
      try {
        if (typeof trigger.getAnimations === "function") {
          anims = trigger.getAnimations({ subtree: true });
        }
      } catch {
        anims = null;
      }
      if (!anims) {
        try {
          anims = typeof doc.getAnimations === "function" ? doc.getAnimations() : [];
        } catch {
          anims = [];
        }
      }
      const len = Math.min(typeof anims?.length === "number" ? anims.length : 0, 400);
      for (let i = 0; i < len; i++) {
        try {
          const an = anims[i];
          if (!an || an.playState !== "running") continue;
          let isTransition = false;
          try {
            const ctorName = an.constructor && an.constructor.name ? String(an.constructor.name) : "";
            if (ctorName === "CSSTransition" || typeof an.transitionProperty === "string") {
              isTransition = true;
            }
          } catch {}
          if (!isTransition) continue;
          const target = an.effect && an.effect.target ? an.effect.target : null;
          if (
            target &&
            (target === trigger ||
              (typeof trigger.contains === "function" && trigger.contains(target)))
          ) {
            running++;
          }
        } catch {}
      }
    } catch {}
    return {
      running: running,
      signature: hash.toString(16) + ":" + sigLen,
      maxTransitionMs: Math.round(maxTransitionMs * 100) / 100,
    };
  } catch {
    return null;
  }
};

export const MICRO_SAMPLER_MARK_SNIPPET = function (arg?: {
  phase?: string;
}): boolean {
  const g = globalThis as any;
  const state = g.__aww_micro_sampler;
  if (!state || typeof state !== "object") return false;
  const phase = String(arg && arg.phase ? arg.phase : "").slice(0, 24);
  if (!phase) return false;
  try {
    let now = 0;
    if (g.performance && typeof g.performance.now === "function") now = Number(g.performance.now());
    else now = Date.now();
    const elapsed = Math.max(0, now - Number(state.start || now));
    if (!state.marks || typeof state.marks !== "object") state.marks = {};
    state.marks[phase] = Math.round(elapsed * 100) / 100;
    return true;
  } catch {
    return false;
  }
};

export const MICRO_CLEANUP_SNIPPET = function (arg?: {
  index?: number;
  maxIndex?: number;
}): boolean {
  const g = globalThis as any;
  const doc = g.document;
  const KEY_ATTR = "data-__mkey";
  try {
    if (!doc) return false;
    if (arg && typeof arg.index === "number") {
      try {
        const trigger = doc.querySelector("[data-__midx='" + arg.index + "']");
        if (trigger) {
          function clearKey(el: any): void {
            try {
              if (el && typeof el.removeAttribute === "function") el.removeAttribute(KEY_ATTR);
            } catch {}
          }
          clearKey(trigger);
          let nodes: any = null;
          try {
            if (typeof trigger.getElementsByTagName === "function") nodes = trigger.getElementsByTagName("*");
            else if (typeof trigger.querySelectorAll === "function") nodes = trigger.querySelectorAll("*");
          } catch {
            nodes = null;
          }
          if (nodes) {
            const len = Math.min(Number(nodes.length) || 0, 120);
            for (let i = 0; i < len; i++) clearKey(nodes[i]);
          }
        }
      } catch {}
    }
    if (arg && typeof arg.maxIndex === "number") {
      const max = Math.min(Math.floor(arg.maxIndex), 64);
      for (let i = 0; i <= max; i++) {
        try {
          const el = doc.querySelector("[data-__midx='" + i + "']");
          if (el && typeof el.removeAttribute === "function") el.removeAttribute("data-__midx");
        } catch {}
      }
    }
    return true;
  } catch {
    return false;
  }
};

export const MICRO_ANIMATION_SNAPSHOT_SNIPPET = function (): {
  animations: any[];
  truncated: boolean;
} {
  const g = globalThis as any;
  const doc = g.document;
  const out: any[] = [];
  let truncated = false;
  function scrub(value: any, max: number): string {
    let s = "";
    try {
      s = String(value == null ? "" : value);
      const SECRET_KEY_SOURCE =
        "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
      const AUTH_RE =
        /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BEARER_RE =
        /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BASIC_RE =
        /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
      const redactValueToken = function (v: string): string {
        if (!v) return v;
        const first = v.charAt(0);
        if (first === '"' || first === "'") {
          return v.length >= 2 && v.charAt(v.length - 1) === first
            ? first + "[redacted]" + first
            : "[redacted]";
        }
        let end = v.length;
        while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
        return "[redacted]" + v.slice(end);
      };
      const PROSE_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s+(?:is|are|was|were)\\s+)",
        "gi",
      );
      const KV_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s*[:=]\\s*)",
        "gi",
      );
      const scanSecretValue = function (input: string, start: number): number {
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
      };
      const redactAssignments = function (input: string, re: RegExp): string {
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
          const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
          out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
          cursor = valueEnd;
          re.lastIndex = valueEnd;
        }
        return out + input.slice(cursor);
      };
      const stripTail = function (v: string): string {
        let out = v;
        const q = out.indexOf("?");
        if (q !== -1) out = out.slice(0, q);
        out = out.replace(/([^\s"'<>`]*)#[^\s"'<>`]*/g, function (m: string, p: string): string {
          return p &&
            (/[\/]/.test(p) || /^\.{1,2}\//.test(p) || /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(p))
            ? p
            : m;
        });
        return out;
      };
      const redactUrlToken = function (raw: string): string {
        const text = String(raw || "");
        if (/^data:/i.test(text)) {
          const m = /^data:([^;,?#\s]*)/i.exec(text);
          const mime =
            m && m[1] ? String(m[1]).trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "") : "";
          return mime ? "data:" + mime : "data:";
        }
        const opaque = /^(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):/i.exec(text);
        if (opaque) return opaque[1].toLowerCase() + ":";
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
        if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
          return scheme[1].toLowerCase() + ":";
        }
        let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
        const cut = out.search(/[?#]/);
        if (cut !== -1) out = out.slice(0, cut);
        return out;
      };
      const redactRef = function (raw: string): string {
        const v = String(raw || "").trim();
        if (!v || v.charAt(0) === "#") return v;
        if (/^([a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(v)) return redactUrlToken(v);
        return stripTail(v);
      };
      s = s.replace(/\bdata:[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
        function (_m: string, dq: string, sq: string, bare: string, closer: string): string {
          const inner = dq !== undefined ? dq : sq !== undefined ? sq : bare;
          const trimmed = String(inner == null ? "" : inner).trim();
          if (!trimmed || trimmed.charAt(0) === "#") return _m;
          const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
          return "url(" + quote + redactRef(trimmed) + quote + (closer === ")" ? ")" : "");
        },
      );
      s = s.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`)]*[@?#/\\]))[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
        function (_m: string, scheme: string): string {
          return String(scheme).toLowerCase() + ":";
        },
      );
      s = s.replace(
        /(^|[\s"'(=,;])((?:[\\/]{2})[^\s"'<>`)]*)/g,
        function (_m: string, lead: string, url: string): string {
          return lead + redactUrlToken(url);
        },
      );
      s = s.replace(/[^\s"'<>`]*\?[^\s"'<>`]*/g, function (m: string): string {
        const q = m.indexOf("?");
        return /[\/=.:]/.test(m.slice(0, q)) ? stripTail(m) : m;
      });
      s = s.replace(/[^\s"'<>`]*#[^\s"'<>`]*/g, function (m: string): string {
        const h = m.indexOf("#");
        const prefix = m.slice(0, h);
        if (
          prefix &&
          (/[\/]/.test(prefix) ||
            /^\.{1,2}\//.test(m) ||
            /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(prefix))
        ) {
          return prefix;
        }
        return m;
      });
      s = s.replace(AUTH_RE, function (_m: string, k: string, sep: string): string {
        return k + sep + "[redacted]";
      });
      s = s.replace(BEARER_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = s.replace(BASIC_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = redactAssignments(s, PROSE_PREFIX_RE);
      s = redactAssignments(s, KV_PREFIX_RE);
    } catch {}
    if (s.length > max) s = s.slice(0, max);
    return s;
  }
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    try {
      let prev: any = node.previousElementSibling;
      let steps = 0;
      while (prev) {
        if (steps >= 4096) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        prev = prev.previousElementSibling;
        steps++;
      }
      if (!hasSibling) {
        let next: any = node.nextElementSibling;
        steps = 0;
        while (next) {
          if (steps >= 4096) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          next = next.nextElementSibling;
          steps++;
        }
      }
    } catch {
      return "";
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  function selPath(el: any): string {
    const parts: string[] = [];
    let node: any = el;
    let depth = 0;
    while (node) {
      if (depth >= 64) return "";
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      parts.unshift(String(node.tagName || "*").toLowerCase() + suffix);
      node = node.parentElement;
      depth++;
    }
    return scrub(parts.join(">"), 200);
  }
  try {
    let list: any = null;
    try {
      const root = doc && doc.documentElement ? doc.documentElement : null;
      if (root && typeof root.getAnimations === "function") {
        list = root.getAnimations({ subtree: true });
      }
    } catch {
      list = null;
    }
    if (!list) {
      try {
        if (typeof doc.getAnimations === "function") list = doc.getAnimations();
      } catch {
        list = null;
      }
    }
    const total = typeof list?.length === "number" ? list.length : 0;
    if (total > 400) truncated = true;
    const len = Math.min(total, 400);
    for (let i = 0; i < len && out.length < 200; i++) {
      try {
        const an = list[i];
        if (!an) continue;
        const effect = an.effect || null;
        const target = effect && effect.target ? effect.target : null;
        if (!target || target.nodeType !== 1) continue;
        const targetPath = selPath(target);
        if (!targetPath) continue;
        const pseudoElement =
          effect && typeof effect.pseudoElement === "string" && effect.pseudoElement
            ? effect.pseudoElement
            : null;
        let timing: any = null;
        try {
          if (effect && typeof effect.getTiming === "function") timing = effect.getTiming();
        } catch {}
        let durationMs: number | null = null;
        let iterations: number | null = null;
        try {
          if (timing && typeof timing.duration === "number" && isFinite(timing.duration)) {
            durationMs = Math.max(0, timing.duration);
          }
          if (timing && typeof timing.iterations === "number" && isFinite(timing.iterations)) {
            iterations = timing.iterations;
          }
        } catch {}
        const easing =
          timing && typeof timing.easing === "string" ? scrub(timing.easing, 120) : "";
        let name = "";
        try {
          if (typeof an.animationName === "string" && an.animationName) name = an.animationName;
          else if (typeof an.id === "string" && an.id) name = an.id;
        } catch {}
        const props: string[] = [];
        try {
          if (effect && typeof effect.getKeyframes === "function") {
            const kfs = effect.getKeyframes();
            if (Array.isArray(kfs)) {
              for (let k = 0; k < kfs.length && k < 24; k++) {
                const kf = kfs[k];
                if (!kf || typeof kf !== "object") continue;
                const keys = Object.keys(kf);
                for (let q = 0; q < keys.length && props.length < 24; q++) {
                  const key = keys[q];
                  if (
                    key === "offset" ||
                    key === "computedOffset" ||
                    key === "easing" ||
                    key === "composite"
                  ) {
                    continue;
                  }
                  if (props.indexOf(key) === -1) props.push(key);
                }
              }
            }
          }
        } catch {}
        out.push({
          targetPath: targetPath,
          pseudoElement: pseudoElement,
          name: scrub(name, 120),
          durationMs: durationMs,
          iterations: iterations,
          easing: easing,
          props: props,
        });
      } catch {}
    }
    if (total > 200) truncated = true;
  } catch {}
  return { animations: out, truncated: truncated };
};

export const MICRO_DOC_STATE_SNIPPET = function (): {
  body: Record<string, string>;
  html: Record<string, string>;
} {
  const g = globalThis as any;
  const doc = g.document;
  const out: { body: Record<string, string>; html: Record<string, string> } = {
    body: {},
    html: {},
  };
  const ATTRS = ["class", "data-state", "aria-expanded", "aria-hidden", "style"];
  function scrub(value: any, max: number): string {
    let s = "";
    try {
      s = String(value == null ? "" : value);
      const SECRET_KEY_SOURCE =
        "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
      const AUTH_RE =
        /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BEARER_RE =
        /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
      const BASIC_RE =
        /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
      const redactValueToken = function (v: string): string {
        if (!v) return v;
        const first = v.charAt(0);
        if (first === '"' || first === "'") {
          return v.length >= 2 && v.charAt(v.length - 1) === first
            ? first + "[redacted]" + first
            : "[redacted]";
        }
        let end = v.length;
        while (end > 0 && /[.,:;!?]/.test(v.charAt(end - 1))) end--;
        return "[redacted]" + v.slice(end);
      };
      const PROSE_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s+(?:is|are|was|were)\\s+)",
        "gi",
      );
      const KV_PREFIX_RE = new RegExp(
        "(^|[^A-Za-z0-9_$])([\"']?)(" +
          SECRET_KEY_SOURCE +
          ")\\2(\\s*[:=]\\s*)",
        "gi",
      );
      const scanSecretValue = function (input: string, start: number): number {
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
      };
      const redactAssignments = function (input: string, re: RegExp): string {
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
          const valueEnd = Math.max(prefixEnd + 1, scanSecretValue(input, prefixEnd));
          out += input.slice(cursor, prefixEnd) + redactValueToken(input.slice(prefixEnd, valueEnd));
          cursor = valueEnd;
          re.lastIndex = valueEnd;
        }
        return out + input.slice(cursor);
      };
      const stripTail = function (v: string): string {
        let out = v;
        const q = out.indexOf("?");
        if (q !== -1) out = out.slice(0, q);
        out = out.replace(/([^\s"'<>`]*)#[^\s"'<>`]*/g, function (m: string, p: string): string {
          return p &&
            (/[\/]/.test(p) || /^\.{1,2}\//.test(p) || /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(p))
            ? p
            : m;
        });
        return out;
      };
      const redactUrlToken = function (raw: string): string {
        const text = String(raw || "");
        if (/^data:/i.test(text)) {
          const m = /^data:([^;,?#\s]*)/i.exec(text);
          const mime =
            m && m[1] ? String(m[1]).trim().toLowerCase().replace(/[\s\u0000-\u001f\u007f]/g, "") : "";
          return mime ? "data:" + mime : "data:";
        }
        const opaque = /^(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):/i.exec(text);
        if (opaque) return opaque[1].toLowerCase() + ":";
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
        if (scheme && !/^(https?|wss?|ftp|file)$/i.test(scheme[1])) {
          return scheme[1].toLowerCase() + ":";
        }
        let out = text.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
        const cut = out.search(/[?#]/);
        if (cut !== -1) out = out.slice(0, cut);
        return out;
      };
      const redactRef = function (raw: string): string {
        const v = String(raw || "").trim();
        if (!v || v.charAt(0) === "#") return v;
        if (/^([a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(v)) return redactUrlToken(v);
        return stripTail(v);
      };
      s = s.replace(/\bdata:[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
        function (_m: string, dq: string, sq: string, bare: string, closer: string): string {
          const inner = dq !== undefined ? dq : sq !== undefined ? sq : bare;
          const trimmed = String(inner == null ? "" : inner).trim();
          if (!trimmed || trimmed.charAt(0) === "#") return _m;
          const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : "";
          return "url(" + quote + redactRef(trimmed) + quote + (closer === ")" ? ")" : "");
        },
      );
      s = s.replace(/\b(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`)]*[@?#/\\]))[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(/\b[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2})[^\s"'<>`)]*/gi, function (m: string): string {
        return redactUrlToken(m);
      });
      s = s.replace(
        /\b(blob|filesystem|view-source|javascript|vbscript|mailto|tel|urn):(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[^\s"'<>`])*/gi,
        function (_m: string, scheme: string): string {
          return String(scheme).toLowerCase() + ":";
        },
      );
      s = s.replace(
        /(^|[\s"'(=,;])((?:[\\/]{2})[^\s"'<>`)]*)/g,
        function (_m: string, lead: string, url: string): string {
          return lead + redactUrlToken(url);
        },
      );
      s = s.replace(/[^\s"'<>`]*\?[^\s"'<>`]*/g, function (m: string): string {
        const q = m.indexOf("?");
        return /[\/=.:]/.test(m.slice(0, q)) ? stripTail(m) : m;
      });
      s = s.replace(/[^\s"'<>`]*#[^\s"'<>`]*/g, function (m: string): string {
        const h = m.indexOf("#");
        const prefix = m.slice(0, h);
        if (
          prefix &&
          (/[\/]/.test(prefix) ||
            /^\.{1,2}\//.test(m) ||
            /[A-Za-z0-9_-]\.[A-Za-z0-9]+$/.test(prefix))
        ) {
          return prefix;
        }
        return m;
      });
      s = s.replace(AUTH_RE, function (_m: string, k: string, sep: string): string {
        return k + sep + "[redacted]";
      });
      s = s.replace(BEARER_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = s.replace(BASIC_RE, function (_m: string, scheme: string): string {
        return scheme + " [redacted]";
      });
      s = redactAssignments(s, PROSE_PREFIX_RE);
      s = redactAssignments(s, KV_PREFIX_RE);
    } catch {}
    if (s.length > max) s = s.slice(0, max);
    return s;
  }
  function read(el: any): Record<string, string> {
    const attrs: Record<string, string> = {};
    if (!el) return attrs;
    for (let i = 0; i < ATTRS.length; i++) {
      try {
        if (typeof el.getAttribute === "function") {
          const v = el.getAttribute(ATTRS[i]);
          if (v !== null && v !== undefined && String(v) !== "") {
            attrs[ATTRS[i]] = scrub(v, 160);
          }
        }
      } catch {}
    }
    return attrs;
  }
  try {
    out.body = read(doc.body);
    out.html = read(doc.documentElement);
  } catch {}
  return out;
};

// ---------------------------------------------------------------------------
// Node-side types / sanitizers
// ---------------------------------------------------------------------------

interface SnapMeta {
  transitionDuration: string;
  transitionTimingFunction: string;
  transitionProperty: string;
  transitionDelay: string;
  animationName: string;
  animationDuration: string;
  animationDelay: string;
  animationTimingFunction: string;
  animationIterationCount: string;
  animationDirection: string;
  animationFillMode: string;
}

interface SnapStyleTarget {
  styles: Record<string, string>;
  meta: SnapMeta;
}

interface SnapElement {
  key: string;
  label: string;
  selector: string;
  relativePath: string;
  path: string;
  tag: string;
  styles: Record<string, string>;
  attrs: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
  hidden: boolean;
  meta: SnapMeta;
  pseudo: { "::before": SnapStyleTarget; "::after": SnapStyleTarget };
}

interface SnapshotData {
  elements: SnapElement[];
  truncated: boolean;
  descendantsCapped: boolean;
  scanCapped: boolean;
}

interface SampleElement {
  key: string;
  styles: Record<string, string>;
  attrs: Record<string, string>;
  pseudo?: { "::before"?: Record<string, string>; "::after"?: Record<string, string> };
}

interface SampleFrame {
  t: number;
  els: SampleElement[];
}

interface SamplerData {
  samples: SampleFrame[];
  elapsedMs: number;
  truncated: boolean;
  stopReason: string;
  caps: string[];
  marks: Record<string, number>;
}

interface DiscoveryCandidate {
  triggerSelector: string;
  action: MicroAction;
  index: number;
}

interface DiscoveryData {
  skippedSheets: number;
  candidates: DiscoveryCandidate[];
  truncated: boolean;
  caps: string[];
  viewTransitionSupported: boolean;
}

interface PreAnimation {
  targetPath: string;
  pseudo: string;
  name: string;
  durationMs: number | null;
  iterations: number | null;
  easing: string;
  props: string[];
}

interface DocState {
  body: Record<string, string>;
  html: Record<string, string>;
}

const SAFE_STYLE_KEY_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const SAFE_ATTR_KEY_RE = /^[A-Za-z][A-Za-z0-9_.:-]*$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function safeText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}

function safeNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function redactStyleRecord(raw: unknown, maxKeys = 40): Record<string, string> {
  const out: Record<string, string> = {};
  const record = asRecord(raw);
  if (!record) return out;
  let count = 0;
  for (const key of Object.keys(record)) {
    if (count >= maxKeys) break;
    if (!SAFE_STYLE_KEY_RE.test(key)) continue;
    const value = record[key];
    if (typeof value !== "string" && typeof value !== "number") continue;
    out[key] = redactMotionStyle(value, MAX_VALUE);
    count++;
  }
  return out;
}

function redactAttrRecord(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const record = asRecord(raw);
  if (!record) return out;
  let count = 0;
  for (const key of Object.keys(record)) {
    if (count >= 16) break;
    if (!SAFE_ATTR_KEY_RE.test(key)) continue;
    const value = record[key];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      continue;
    }
    out[key] = redactMotionText(value, MAX_VALUE);
    count++;
  }
  return out;
}

function emptyMeta(): SnapMeta {
  return {
    transitionDuration: "",
    transitionTimingFunction: "",
    transitionProperty: "",
    transitionDelay: "",
    animationName: "",
    animationDuration: "",
    animationDelay: "",
    animationTimingFunction: "",
    animationIterationCount: "",
    animationDirection: "",
    animationFillMode: "",
  };
}

function sanitizeMeta(raw: unknown): SnapMeta {
  const meta = emptyMeta();
  const record = asRecord(raw);
  if (!record) return meta;
  meta.transitionDuration = redactMotionStyle(safeText(record.transitionDuration), MAX_VALUE);
  meta.transitionTimingFunction = redactMotionStyle(
    safeText(record.transitionTimingFunction),
    MAX_VALUE,
  );
  meta.transitionProperty = redactMotionStyle(safeText(record.transitionProperty), MAX_VALUE);
  meta.transitionDelay = redactMotionStyle(safeText(record.transitionDelay), MAX_VALUE);
  meta.animationName = redactMotionStyle(safeText(record.animationName), MAX_VALUE);
  meta.animationDuration = redactMotionStyle(safeText(record.animationDuration), MAX_VALUE);
  meta.animationDelay = redactMotionStyle(safeText(record.animationDelay), MAX_VALUE);
  meta.animationTimingFunction = redactMotionStyle(
    safeText(record.animationTimingFunction),
    MAX_VALUE,
  );
  meta.animationIterationCount = redactMotionStyle(
    safeText(record.animationIterationCount),
    MAX_VALUE,
  );
  meta.animationDirection = redactMotionStyle(safeText(record.animationDirection), MAX_VALUE);
  meta.animationFillMode = redactMotionStyle(safeText(record.animationFillMode), MAX_VALUE);
  return meta;
}

function sanitizePseudo(raw: unknown): SnapStyleTarget {
  const record = asRecord(raw);
  return {
    styles: redactStyleRecord(record?.styles),
    meta: sanitizeMeta(record?.meta),
  };
}

function sanitizeSnapshot(raw: unknown, maxDescendants: number): SnapshotData | null {
  let rawElements: unknown = raw;
  let rawTruncated = false;
  let descendantsCapped = false;
  let scanCapped = false;
  const wrapper = asRecord(raw);
  if (
    wrapper &&
    Array.isArray(wrapper.elements) &&
    (typeof wrapper.truncated === "boolean" ||
      typeof wrapper.descendantsCapped === "boolean" ||
      typeof wrapper.scanCapped === "boolean")
  ) {
    rawElements = wrapper.elements;
    rawTruncated = wrapper.truncated === true;
    descendantsCapped = wrapper.descendantsCapped === true;
    scanCapped = wrapper.scanCapped === true;
  }
  if (!Array.isArray(rawElements)) return null;
  const out: SnapElement[] = [];
  const limit = Math.max(1, Math.min(MICRO_LIMITS.maxDescendants, maxDescendants) + 1);
  for (let i = 0; i < rawElements.length && out.length < limit; i++) {
    try {
      const row = asRecord(rawElements[i]);
      if (!row) continue;
      const keyRaw = safeText(row.key).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
      const key = keyRaw || "k" + i;
      const selector = redactSelector(safeText(row.selector), MAX_LABEL) || "*";
      const label = redactMotionLabel(safeText(row.label), MAX_LABEL) || selector;
      const relativePath = redactSelector(safeText(row.relativePath), MAX_SELECTOR);
      const path = redactSelector(safeText(row.path), MAX_SELECTOR);
      const tag = (safeText(row.tag) || "*").toLowerCase().slice(0, 24) || "*";
      const rectRecord = asRecord(row.rect);
      const rect = {
        x: safeNumber(rectRecord?.x),
        y: safeNumber(rectRecord?.y),
        width: Math.max(0, safeNumber(rectRecord?.width)),
        height: Math.max(0, safeNumber(rectRecord?.height)),
      };
      const pseudoRecord = asRecord(row.pseudo);
      out.push({
        key,
        label,
        selector,
        relativePath,
        path,
        tag,
        styles: redactStyleRecord(row.styles),
        attrs: redactAttrRecord(row.attrs),
        rect,
        hidden: row.hidden === true,
        meta: sanitizeMeta(row.meta),
        pseudo: {
          "::before": sanitizePseudo(pseudoRecord?.["::before"]),
          "::after": sanitizePseudo(pseudoRecord?.["::after"]),
        },
      });
    } catch {}
  }
  if (out.length === 0) return null;
  if (rawElements.length > limit) descendantsCapped = true;
  return {
    elements: out,
    truncated: rawTruncated || descendantsCapped || scanCapped,
    descendantsCapped,
    scanCapped,
  };
}

const KNOWN_CAP_RE =
  /^(?:cssom-sheets|cssom-rules-per-level|cssom-depth|cssom-total|cssom-selector-parts|triggers-120|rule-scan-160|interactive-elements-32|interactive-scan-160|interactive-selector-80|candidates-\d+)$/;

function sanitizeDiscovery(raw: unknown, maxCandidates: number): DiscoveryData {
  const out: DiscoveryData = {
    skippedSheets: 0,
    candidates: [],
    truncated: false,
    caps: [],
    viewTransitionSupported: false,
  };
  const record = asRecord(raw);
  if (!record) return out;
  out.skippedSheets = Math.max(0, Math.floor(safeNumber(record.skippedSheets)));
  out.truncated = record.truncated === true;
  out.viewTransitionSupported = record.viewTransitionSupported === true;
  if (Array.isArray(record.caps)) {
    for (let i = 0; i < record.caps.length && out.caps.length < 16; i++) {
      try {
        const cap = safeText(record.caps[i]).slice(0, 60);
        if (KNOWN_CAP_RE.test(cap) && out.caps.indexOf(cap) === -1) out.caps.push(cap);
      } catch {}
    }
  }
  if (Array.isArray(record.candidates)) {
    for (let i = 0; i < record.candidates.length && out.candidates.length < maxCandidates; i++) {
      try {
        const row = asRecord(record.candidates[i]);
        if (!row) continue;
        const actionRaw = safeText(row.action);
        if (!ACTION_SET.has(actionRaw as MicroAction)) continue;
        const triggerSelector = redactSelector(safeText(row.triggerSelector), MAX_SELECTOR);
        if (!triggerSelector) continue;
        const index = Math.max(0, Math.min(255, Math.floor(safeNumber(row.index))));
        out.candidates.push({ triggerSelector, action: actionRaw as MicroAction, index });
      } catch {}
    }
    if (record.candidates.length > maxCandidates && out.caps.indexOf(`candidates-${maxCandidates}`) === -1) {
      out.caps.push(`candidates-${maxCandidates}`);
      out.truncated = true;
    }
  }
  if (out.truncated && out.caps.length === 0) out.caps.push("discovery-truncated");
  return out;
}

function sanitizeSampler(raw: unknown): SamplerData {
  const out: SamplerData = {
    samples: [],
    elapsedMs: 0,
    truncated: false,
    stopReason: "",
    caps: [],
    marks: {},
  };
  const record = asRecord(raw);
  if (!record) return out;
  out.elapsedMs = Math.max(0, safeNumber(record.elapsedMs));
  out.truncated = record.truncated === true;
  out.stopReason = safeText(record.stopReason).slice(0, 60);
  const marksRecord = asRecord(record.marks);
  if (marksRecord) {
    let markCount = 0;
    for (const key of Object.keys(marksRecord)) {
      if (markCount >= 8) break;
      if (!/^[a-z][a-z0-9-]*$/i.test(key)) continue;
      const value = marksRecord[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
      out.marks[key] = value;
      markCount++;
    }
  }
  if (Array.isArray(record.caps)) {
    for (let i = 0; i < record.caps.length && out.caps.length < 12; i++) {
      try {
        const cap = safeText(record.caps[i]).slice(0, 60);
        if (
          /^(?:sampler-descendants-\d+|sampler-scan-120|sampler-max-samples|sampler-max-duration)$/.test(
            cap,
          ) &&
          out.caps.indexOf(cap) === -1
        ) {
          out.caps.push(cap);
        }
      } catch {}
    }
  }
  if (!Array.isArray(record.samples)) return out;
  for (let i = 0; i < record.samples.length && out.samples.length < MICRO_LIMITS.maxSamples; i++) {
    try {
      const frameRecord = asRecord(record.samples[i]);
      if (!frameRecord) continue;
      const t = Math.max(0, safeNumber(frameRecord.t));
      const els: SampleElement[] = [];
      const rawEls = Array.isArray(frameRecord.els) ? frameRecord.els : [];
      for (let e = 0; e < rawEls.length && els.length < MICRO_LIMITS.maxDescendants + 1; e++) {
        try {
          const elRecord = asRecord(rawEls[e]);
          if (!elRecord) continue;
          const key = safeText(elRecord.key).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
          if (!key) continue;
          const entry: SampleElement = {
            key,
            styles: redactStyleRecord(elRecord.styles),
            attrs: redactAttrRecord(elRecord.attrs),
          };
          const pseudoRecord = asRecord(elRecord.pseudo);
          if (pseudoRecord) {
            const pseudo: {
              "::before"?: Record<string, string>;
              "::after"?: Record<string, string>;
            } = {};
            if (pseudoRecord["::before"] !== undefined) {
              pseudo["::before"] = redactStyleRecord(pseudoRecord["::before"]);
            }
            if (pseudoRecord["::after"] !== undefined) {
              pseudo["::after"] = redactStyleRecord(pseudoRecord["::after"]);
            }
            entry.pseudo = pseudo;
          }
          els.push(entry);
        } catch {}
      }
      out.samples.push({ t, els });
    } catch {}
  }
  if (raw && Array.isArray(record.samples) && record.samples.length > MICRO_LIMITS.maxSamples) {
    out.truncated = true;
    if (out.caps.indexOf("sampler-max-samples") === -1) out.caps.push("sampler-max-samples");
  }
  return out;
}

function sanitizePreAnimations(raw: unknown): { animations: PreAnimation[]; truncated: boolean } {
  const out: PreAnimation[] = [];
  let list: unknown = raw;
  let truncated = false;
  const wrapper = asRecord(raw);
  if (
    wrapper &&
    Array.isArray(wrapper.animations) &&
    typeof wrapper.truncated === "boolean"
  ) {
    list = wrapper.animations;
    truncated = wrapper.truncated === true;
  }
  if (!Array.isArray(list)) return { animations: out, truncated };
  if (list.length > 200) truncated = true;
  for (let i = 0; i < list.length && out.length < 200; i++) {
    try {
      const row = asRecord(list[i]);
      if (!row) continue;
      const targetPath = redactSelector(safeText(row.targetPath), MAX_SELECTOR);
      if (!targetPath) continue;
      const pseudo =
        row.pseudoElement === "::before" || row.pseudoElement === "::after"
          ? row.pseudoElement
          : "";
      const props: string[] = [];
      if (Array.isArray(row.props)) {
        for (let p = 0; p < row.props.length && props.length < 24; p++) {
          const prop = safeText(row.props[p]).slice(0, 80);
          if (SAFE_STYLE_KEY_RE.test(prop) && props.indexOf(prop) === -1) props.push(prop);
        }
      }
      const duration =
        typeof row.durationMs === "number" && Number.isFinite(row.durationMs)
          ? Math.max(0, row.durationMs)
          : null;
      const iterations =
        typeof row.iterations === "number" && Number.isFinite(row.iterations)
          ? Math.max(0, row.iterations)
          : null;
      out.push({
        targetPath,
        pseudo,
        name: redactMotionLabel(safeText(row.name), MAX_LABEL),
        durationMs: duration,
        iterations,
        easing: redactMotionStyle(safeText(row.easing), MAX_VALUE),
        props,
      });
    } catch {}
  }
  return { animations: out, truncated };
}

function sanitizeDocState(raw: unknown): DocState {
  const out: DocState = { body: {}, html: {} };
  const record = asRecord(raw);
  if (!record) return out;
  out.body = redactAttrRecord(record.body);
  out.html = redactAttrRecord(record.html);
  return out;
}

// ---------------------------------------------------------------------------
// Node-side analysis helpers
// ---------------------------------------------------------------------------

function emptyEasing(): MotionEasingEvidence {
  return { raw: null, normalized: null, source: "unknown", fitError: null };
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

function splitCssValueList(raw: string): string[] {
  const out: string[] = [];
  if (!raw) return out;
  let start = 0;
  let quote = "";
  let paren = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      paren++;
      continue;
    }
    if (ch === ")" && paren > 0) {
      paren--;
      continue;
    }
    if (ch === "," && paren === 0) {
      out.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) out.push(tail);
  return out.filter((part) => part.length > 0);
}

function parseCssTimeList(raw: string): number[] {
  const out: number[] = [];
  if (!raw) return out;
  for (const part of splitCssValueList(raw)) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(ms|s)?$/.exec(token);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    out.push(m[2] === "s" ? n * 1000 : n);
  }
  return out;
}

function parseCssStringList(raw: string): string[] {
  return splitCssValueList(raw);
}

function camelToKebab(value: string): string {
  return value.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
}

interface CssTimingInfo {
  mechanism: "css-transition" | "css-animation";
  durationMs: number;
  delayMs: number | null;
  easingRaw: string | null;
  iterations: number | null;
  direction: string | null;
  fill: string | null;
}

function cssTransitionTiming(
  meta: SnapMeta,
  changedProps: string[],
): CssTimingInfo | null {
  const durations = parseCssTimeList(meta.transitionDuration);
  if (durations.length === 0) return null;
  const properties = parseCssStringList(meta.transitionProperty);
  const easings = parseCssStringList(meta.transitionTimingFunction);
  const delays = parseCssTimeList(meta.transitionDelay);
  let best: CssTimingInfo | null = null;
  for (let i = 0; i < durations.length; i++) {
    const dur = durations[i]!;
    if (!(dur > 0)) continue;
    const propName = (properties[i % Math.max(1, properties.length)] || "all").toLowerCase();
    const matches =
      changedProps.length === 0 ||
      propName === "all" ||
      changedProps.some(
        (p) => camelToKebab(p).toLowerCase() === propName || p.toLowerCase() === propName,
      );
    if (!matches) continue;
    const easingRaw = easings.length > 0 ? easings[i % easings.length]! : null;
    const delay = delays.length > 0 ? delays[i % delays.length]! : 0;
    if (!best || dur > best.durationMs) {
      best = {
        mechanism: "css-transition",
        durationMs: dur,
        delayMs: delay,
        easingRaw,
        iterations: null,
        direction: null,
        fill: null,
      };
    }
  }
  return best;
}

function cssAnimationTiming(
  meta: SnapMeta,
  restMeta?: SnapMeta,
): CssTimingInfo | null {
  const names = parseCssStringList(meta.animationName).filter(
    (name) => name && name.toLowerCase() !== "none",
  );
  if (names.length === 0) return null;
  const durations = parseCssTimeList(meta.animationDuration);
  if (durations.length === 0) return null;
  const easings = parseCssStringList(meta.animationTimingFunction);
  const delays = parseCssTimeList(meta.animationDelay);
  const iterRaw = parseCssStringList(meta.animationIterationCount);
  const directions = parseCssStringList(meta.animationDirection);
  const fills = parseCssStringList(meta.animationFillMode);
  const restNames = restMeta ? parseCssStringList(restMeta.animationName) : [];
  const restDurations = restMeta ? parseCssTimeList(restMeta.animationDuration) : [];
  const restRunning = new Set<string>();
  for (let j = 0; j < restNames.length; j++) {
    const rn = restNames[j]!.toLowerCase();
    if (!rn || rn === "none") continue;
    const rd = restDurations.length > 0 ? restDurations[j % restDurations.length]! : 0;
    if (rd > 0) restRunning.add(rn);
  }
  let best: CssTimingInfo | null = null;
  for (let i = 0; i < durations.length; i++) {
    const dur = durations[i]!;
    if (!(dur > 0)) continue;
    const name = names[i % names.length]!.toLowerCase();
    if (name && restRunning.has(name)) continue; // preexisting animation
    let iterations: number | null = null;
    if (iterRaw.length > 0) {
      const token = iterRaw[i % iterRaw.length]!.toLowerCase();
      if (token === "infinite") iterations = null;
      else {
        const n = Number(token);
        if (Number.isFinite(n)) iterations = n;
      }
    }
    const easingRaw = easings.length > 0 ? easings[i % easings.length]! : null;
    const delay = delays.length > 0 ? delays[i % delays.length]! : 0;
    const direction = directions.length > 0 ? directions[i % directions.length]! : null;
    const fill = fills.length > 0 ? fills[i % fills.length]! : null;
    if (!best || dur > best.durationMs) {
      best = {
        mechanism: "css-animation",
        durationMs: dur,
        delayMs: delay,
        easingRaw,
        iterations,
        direction,
        fill,
      };
    }
  }
  return best;
}

function targetStyles(el: SnapElement, pseudo?: "::before" | "::after"): Record<string, string> {
  return pseudo ? el.pseudo[pseudo].styles : el.styles;
}

function targetMeta(el: SnapElement, pseudo?: "::before" | "::after"): SnapMeta {
  return pseudo ? el.pseudo[pseudo].meta : el.meta;
}

const BORDER_SIDES = [
  "borderTopColor",
  "borderRightColor",
  "borderBottomColor",
  "borderLeftColor",
] as const;

function collapseAliasProps(
  props: string[],
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  const set = new Set(props);
  const canMirror = (prop: string, base: string): boolean =>
    before[prop] !== undefined &&
    before[base] !== undefined &&
    after[prop] !== undefined &&
    after[base] !== undefined &&
    before[prop] === before[base] &&
    after[prop] === after[base] &&
    before[base] !== after[base];
  if (set.has("color")) {
    if (set.has("outlineColor") && canMirror("outlineColor", "color")) set.delete("outlineColor");
    if (set.has("borderColor") && canMirror("borderColor", "color")) set.delete("borderColor");
  }
  for (const side of BORDER_SIDES) {
    if (!set.has(side)) continue;
    if (canMirror(side, "borderColor") || canMirror(side, "color")) set.delete(side);
  }
  const result: string[] = [];
  const list = WATCH_PROPS_ALL;
  for (const prop of list) {
    if (set.has(prop)) result.push(prop);
  }
  for (const prop of props) {
    if (set.has(prop) && result.indexOf(prop) === -1) result.push(prop);
  }
  return result;
}

function changedPropsBetween(
  before: Record<string, string>,
  after: Record<string, string>,
  pseudo: boolean,
): string[] {
  const raw: string[] = [];
  const list = pseudo ? WATCH_PROPS_ALL : MICRO_WATCH_PROPS;
  for (const prop of list) {
    const hasA = Object.prototype.hasOwnProperty.call(before, prop);
    const hasB = Object.prototype.hasOwnProperty.call(after, prop);
    if (!hasA && !hasB) continue;
    if (before[prop] !== after[prop]) raw.push(prop);
  }
  return collapseAliasProps(raw, before, after);
}

function changedAttrsBetween(
  before: Record<string, string>,
  after: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (before[key] !== after[key]) out[key] = after[key] ?? "";
  }
  return out;
}

function pickStateStyles(
  styles: Record<string, string>,
  props: string[],
): { styles: Record<string, string>; truncated: boolean; total: number } {
  const out: Record<string, string> = {};
  let count = 0;
  let total = 0;
  let truncated = false;
  for (const prop of props) {
    if (!Object.prototype.hasOwnProperty.call(styles, prop)) continue;
    total++;
    if (count >= MAX_STATE_KEYS) {
      truncated = true;
      continue;
    }
    out[prop] = redactMotionStyle(styles[prop], MAX_VALUE);
    count++;
  }
  return { styles: out, truncated, total };
}

function parseNumeric(value: string | undefined): number | null {
  if (typeof value !== "string") return null;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/i.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

const NUMERIC_PROPS = new Set([
  "opacity",
  "scale",
  "fontWeight",
  "strokeDashoffset",
  "outlineWidth",
  "letterSpacing",
  "borderRadius",
]);

function sampleStylesFor(
  frame: SampleFrame,
  key: string,
  pseudo?: "::before" | "::after",
): Record<string, string> | null {
  let el: SampleElement | undefined;
  for (const candidate of frame.els) {
    if (candidate.key === key) {
      el = candidate;
      break;
    }
  }
  if (!el) return null;
  if (!pseudo) return el.styles;
  const pseudoStyles = el.pseudo?.[pseudo];
  return pseudoStyles ?? null;
}

interface ChangeWindow {
  startMs: number;
  endMs: number;
}

function windowOffset(t: number, window: ChangeWindow): number | null {
  const span = window.endMs - window.startMs;
  if (!(span > 0)) return null;
  if (t < window.startMs - 0.001 || t > window.endMs + 0.001) return null;
  const raw = (t - window.startMs) / span;
  return Math.min(1, Math.max(0, raw));
}

function buildStringChannel(
  prop: string,
  series: Array<{ t: number; value: string }>,
  restValue: string | undefined,
  settledValue: string | undefined,
  window?: ChangeWindow,
): { channel: MotionPropertyChannel | null; truncated: boolean } {
  const entries: Array<{ offset: number; value: string }> = [];
  if (restValue !== undefined) {
    entries.push({ offset: 0, value: redactMotionStyle(restValue, MAX_VALUE) });
  }
  if (window) {
    for (const p of series) {
      const offset = windowOffset(p.t, window);
      if (offset === null) continue;
      entries.push({
        offset: offset <= 0 ? 0.0001 : offset >= 1 ? 0.9999 : offset,
        value: redactMotionStyle(p.value, MAX_VALUE),
      });
    }
  }
  if (settledValue !== undefined) {
    entries.push({ offset: 1, value: redactMotionStyle(settledValue, MAX_VALUE) });
  }
  if (entries.length < 2) return { channel: null, truncated: false };
  entries.sort((a, b) => a.offset - b.offset);
  const merged: Array<{ offset: number; value: string }> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const isLast = i === entries.length - 1;
    const prev = merged[merged.length - 1];
    if (prev && prev.value === entry.value) {
      if (isLast && entry.offset === 1) merged.push(entry);
      continue;
    }
    if (prev && prev.offset === entry.offset) {
      merged[merged.length - 1] = entry;
      continue;
    }
    merged.push(entry);
  }
  if (merged.length < 2) return { channel: null, truncated: false };
  merged[0] = { offset: 0, value: merged[0]!.value };
  const last = merged[merged.length - 1]!;
  if (last.offset !== 1 && settledValue !== undefined) {
    merged.push({ offset: 1, value: last.value });
  } else {
    merged[merged.length - 1] = { offset: 1, value: last.value };
  }
  if (merged.length === 2 && merged[0]!.value === merged[1]!.value) {
    return { channel: null, truncated: false };
  }
  let keyframes = merged;
  let truncated = false;
  if (keyframes.length > MAX_KEYFRAMES) {
    truncated = true;
    const selected: Array<{ offset: number; value: string }> = [];
    const lastIndex = keyframes.length - 1;
    selected.push(keyframes[0]!);
    for (let k = 1; k < MAX_KEYFRAMES - 1; k++) {
      const idx = Math.round((k * lastIndex) / (MAX_KEYFRAMES - 1));
      if (idx <= 0 || idx >= lastIndex) continue;
      const candidate = keyframes[idx]!;
      if (selected.some((s) => s.offset === candidate.offset)) continue;
      selected.push(candidate);
    }
    selected.push(keyframes[lastIndex]!);
    keyframes = selected.slice(0, MAX_KEYFRAMES);
    if (keyframes[keyframes.length - 1]!.offset !== 1) {
      keyframes[keyframes.length - 1] = { offset: 1, value: merged[merged.length - 1]!.value };
    }
  }
  const rounded = keyframes.map((k) => ({
    offset: Math.round(k.offset * 10000) / 10000,
    value: k.value,
  }));
  rounded[0] = { offset: 0, value: rounded[0]!.value };
  rounded[rounded.length - 1] = { offset: 1, value: rounded[rounded.length - 1]!.value };
  return {
    channel: {
      property: prop,
      keyframes: rounded,
      provenance: "observed-time-series",
      confidence: 0.75,
      gaps: truncated ? ["budget-truncated"] : [],
    },
    truncated,
  };
}

function buildNumericChannel(
  prop: string,
  samples: NumericSample[],
): { channel: MotionPropertyChannel | null; truncated: boolean } {
  if (samples.length < 2) return { channel: null, truncated: false };
  const sorted = samples.slice().sort((a, b) => a.offset - b.offset);
  const simplified = simplifyChannelSamples(sorted, { maxKeyframes: MAX_KEYFRAMES });
  if (simplified.keyframes.length < 2) return { channel: null, truncated: false };
  const first = simplified.keyframes[0]!;
  const last = simplified.keyframes[simplified.keyframes.length - 1]!;
  if (simplified.keyframes.length === 2 && first.value === last.value) {
    return { channel: null, truncated: false };
  }
  const gaps: MotionGapCode[] = simplified.truncated ? ["budget-truncated"] : [];
  return {
    channel: {
      property: prop,
      keyframes: simplified.keyframes,
      provenance: "observed-time-series",
      confidence: 0.8,
      gaps,
    },
    truncated: simplified.truncated,
  };
}

function applyWaapiKeyframeEasings(
  channels: MotionPropertyChannel[],
  waapiRows?: RawWaapiRecord[],
): void {
  if (!Array.isArray(waapiRows) || waapiRows.length === 0) return;
  for (const channel of channels) {
    const baseProp = normalizePropKey(channel.property.split(".")[0] ?? channel.property);
    for (const row of waapiRows) {
      for (const kf of row.keyframes) {
        if (!kf.easing || kf.offset >= 0.9999) continue;
        const eased = redactMotionStyle(kf.easing, MAX_VALUE);
        if (!eased) continue;
        for (const prop of Object.keys(kf.props)) {
          if (normalizePropKey(prop) !== baseProp) continue;
          let best: { offset: number; keyframe: MotionCurveKeyframe } | null = null;
          for (const target of channel.keyframes) {
            const distance = Math.abs(target.offset - kf.offset);
            if (!best || distance < best.offset) best = { offset: distance, keyframe: target };
          }
          if (best) best.keyframe.easing = eased;
        }
      }
    }
  }
}

function buildChannels(args: {
  restEl: SnapElement;
  settledEl: SnapElement;
  targetKey: string;
  pseudo?: "::before" | "::after";
  changedProps: string[];
  samples: SampleFrame[];
  window?: ChangeWindow;
  waapiRows?: RawWaapiRecord[];
}): {
  channels: MotionPropertyChannel[];
  gaps: MotionGapCode[];
  truncated: boolean;
  limitations: string[];
} {
  const channels: MotionPropertyChannel[] = [];
  const gaps: MotionGapCode[] = [];
  const limitations: string[] = [];
  let truncated = false;
  const restStyles = targetStyles(args.restEl, args.pseudo);
  const settledStyles = targetStyles(args.settledEl, args.pseudo);
  const props = args.changedProps;
  const addGap = (code: MotionGapCode): void => {
    if (!gaps.includes(code)) gaps.push(code);
  };
  for (const prop of props) {
    if (channels.length >= MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack) {
      truncated = true;
      addGap("budget-truncated");
      limitations.push(
        `interaction channels capped at ${MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack}`,
      );
      break;
    }
    try {
      if (prop === "transform") {
        const restDecomposed = decomposeTransformChannels(restStyles.transform ?? "");
        const settledDecomposed = decomposeTransformChannels(settledStyles.transform ?? "");
        const restNumeric =
          !!restDecomposed &&
          Object.keys(restDecomposed).every((k) => typeof restDecomposed[k] === "number");
        const settledNumeric =
          !!settledDecomposed &&
          Object.keys(settledDecomposed).every((k) => typeof settledDecomposed[k] === "number");
        if (restDecomposed && settledDecomposed && restNumeric && settledNumeric) {
          const keys = new Set([
            ...Object.keys(restDecomposed),
            ...Object.keys(settledDecomposed),
          ]);
          let made = false;
          for (const key of keys) {
            const samples: NumericSample[] = [];
            const rv = Number(restDecomposed[key] ?? 0);
            const sv = Number(settledDecomposed[key] ?? 0);
            if (!Number.isFinite(rv) || !Number.isFinite(sv)) continue;
            samples.push({ offset: 0, value: rv });
            if (args.window) {
              for (const frame of args.samples) {
                const styles = sampleStylesFor(frame, args.targetKey, args.pseudo);
                if (!styles || typeof styles.transform !== "string") continue;
                const offset = windowOffset(frame.t, args.window);
                if (offset === null || offset <= 0 || offset >= 1) continue;
                const decomposed = decomposeTransformChannels(styles.transform);
                if (!decomposed || typeof decomposed[key] !== "number") continue;
                samples.push({ offset, value: decomposed[key] as number });
              }
            }
            samples.push({ offset: 1, value: sv });
            if (samples.length === 2 && rv === sv) continue;
            const result = buildNumericChannel(key, samples);
            if (result.channel) {
              channels.push(result.channel);
              made = true;
              if (result.truncated) {
                truncated = true;
                addGap("budget-truncated");
                limitations.push(`channel keyframes truncated to ${MAX_KEYFRAMES}`);
              }
            }
          }
          if (made) continue;
        }
        const rawSeries: Array<{ t: number; value: string }> = [];
        for (const frame of args.samples) {
          const styles = sampleStylesFor(frame, args.targetKey, args.pseudo);
          if (!styles || typeof styles.transform !== "string") continue;
          rawSeries.push({ t: frame.t, value: styles.transform });
        }
        const result = buildStringChannel(
          "transform",
          rawSeries,
          restStyles.transform,
          settledStyles.transform,
          args.window,
        );
        if (result.channel) {
          channels.push(result.channel);
          if (result.truncated) {
            truncated = true;
            addGap("budget-truncated");
            limitations.push(`channel keyframes truncated to ${MAX_KEYFRAMES}`);
          }
        }
        continue;
      }
      const seriesValues: Array<{ t: number; value: string }> = [];
      for (const frame of args.samples) {
        const styles = sampleStylesFor(frame, args.targetKey, args.pseudo);
        if (!styles) continue;
        const value = styles[prop];
        if (typeof value === "string") seriesValues.push({ t: frame.t, value });
      }
      if (NUMERIC_PROPS.has(prop)) {
        const rv = parseNumeric(restStyles[prop]);
        const sv = parseNumeric(settledStyles[prop]);
        if (rv !== null && sv !== null) {
          const samples: NumericSample[] = [{ offset: 0, value: rv }];
          if (args.window) {
            for (const s of seriesValues) {
              const offset = windowOffset(s.t, args.window);
              if (offset === null || offset <= 0 || offset >= 1) continue;
              const n = parseNumeric(s.value);
              if (n !== null) samples.push({ offset, value: n });
            }
          }
          samples.push({ offset: 1, value: sv });
          if (samples.length > 2 || rv !== sv) {
            const result = buildNumericChannel(prop, samples);
            if (result.channel) {
              channels.push(result.channel);
              if (result.truncated) {
                truncated = true;
                addGap("budget-truncated");
                limitations.push(`channel keyframes truncated to ${MAX_KEYFRAMES}`);
              }
              continue;
            }
          }
        }
      }
      const result = buildStringChannel(
        prop,
        seriesValues,
        restStyles[prop],
        settledStyles[prop],
        args.window,
      );
      if (result.channel) {
        channels.push(result.channel);
        if (result.truncated) {
          truncated = true;
          addGap("budget-truncated");
          limitations.push(`channel keyframes truncated to ${MAX_KEYFRAMES}`);
        }
      }
    } catch {}
  }
  if (channels.length === 0 && args.waapiRows && args.waapiRows.length > 0) {
    for (const row of args.waapiRows) {
      for (const prop of Object.keys(row.keyframes[0]?.props ?? {})) {
        if (channels.length >= MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack) {
          truncated = true;
          addGap("budget-truncated");
          limitations.push(
            `interaction channels capped at ${MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack}`,
          );
          break;
        }
        if (!SAFE_STYLE_KEY_RE.test(prop)) continue;
        const keyframes: MotionCurveKeyframe[] = [];
        const allNumeric = row.keyframes.every((x) =>
          x.props[prop] === undefined ? true : parseNumeric(x.props[prop]) !== null,
        );
        for (const f of row.keyframes) {
          const rawValue = f.props[prop];
          if (rawValue === undefined) continue;
          const numeric = parseNumeric(rawValue);
          const kf: MotionCurveKeyframe = {
            offset: Math.min(1, Math.max(0, f.offset)),
            value: allNumeric && numeric !== null ? numeric : redactMotionStyle(rawValue, MAX_VALUE),
          };
          if (f.easing) kf.easing = redactMotionStyle(f.easing, MAX_VALUE);
          keyframes.push(kf);
        }
        if (keyframes.length < 2) continue;
        channels.push({
          property: prop,
          keyframes,
          provenance: "runtime-api",
          confidence: 0.95,
          gaps: [],
        });
      }
    }
  } else {
    applyWaapiKeyframeEasings(channels, args.waapiRows);
  }
  return { channels, gaps, truncated, limitations };
}

function selectorMatchesTarget(
  selector: string,
  el: SnapElement,
  sourceSelector: string,
): boolean {
  if (!selector) return false;
  const clean = selector.trim();
  if (clean === el.path || clean === el.selector) return true;
  if (sourceSelector && clean === sourceSelector) return true;
  if (el.path && (clean === "html>" + el.path || clean.endsWith(">" + el.path))) return true;
  return false;
}

interface GsapMatch {
  durationMs: number | null;
  ease: string | null;
  staggerMs: number | null;
  props: string[];
}

function gsapChildKey(
  row: RawGsapTrigger,
  child: RawGsapTrigger["children"][number],
): string {
  const props = Array.isArray(child.props) ? child.props.slice().sort().join(",") : "";
  return [
    row.selector,
    child.selector,
    String(child.durationMs ?? ""),
    child.ease ?? "",
    String(child.staggerMs ?? ""),
    String(child.startTimeMs ?? ""),
    props,
  ].join("|");
}

function findGsapMatch(
  rows: RawGsapTrigger[] | undefined,
  el: SnapElement,
  sourceSelector: string,
  changedProps: string[],
  preGsap: RawGsapTrigger[],
): GsapMatch | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const preKeys = new Set<string>();
  for (const preRow of preGsap ?? []) {
    try {
      for (const preChild of preRow.children) preKeys.add(gsapChildKey(preRow, preChild));
    } catch {}
  }
  const changedKeys = new Set(changedProps.map(normalizePropKey));
  for (const row of rows) {
    try {
      const rowMatches = selectorMatchesTarget(row.selector, el, sourceSelector);
      let matchedChild: RawGsapTrigger["children"][number] | null = null;
      for (const child of row.children) {
        if (preKeys.has(gsapChildKey(row, child))) continue;
        const childMatches = selectorMatchesTarget(child.selector, el, sourceSelector);
        const childProps = Array.isArray(child.props) ? child.props : [];
        const propsMatch =
          changedKeys.size === 0 ||
          childProps.some((p) => changedKeys.has(normalizePropKey(p)));
        if (!propsMatch) continue;
        if (childMatches) {
          matchedChild = child;
          break;
        }
        if (!matchedChild && rowMatches) matchedChild = child;
      }
      if (!matchedChild) continue;
      return {
        durationMs:
          typeof matchedChild.durationMs === "number" && Number.isFinite(matchedChild.durationMs)
            ? Math.max(0, matchedChild.durationMs)
            : null,
        ease: matchedChild.ease,
        staggerMs:
          typeof matchedChild.staggerMs === "number" && Number.isFinite(matchedChild.staggerMs)
            ? Math.max(0, matchedChild.staggerMs)
            : null,
        props: Array.isArray(matchedChild.props) ? matchedChild.props : [],
      };
    } catch {}
  }
  return null;
}

function preGsapTargetsElement(
  preGsap: RawGsapTrigger[],
  el: SnapElement,
  sourceSelector: string,
): boolean {
  for (const row of preGsap ?? []) {
    try {
      if (selectorMatchesTarget(row.selector, el, sourceSelector)) return true;
      for (const child of row.children) {
        if (selectorMatchesTarget(child.selector, el, sourceSelector)) return true;
      }
    } catch {}
  }
  return false;
}

function waapiProps(row: RawWaapiRecord): string[] {
  const props: string[] = [];
  try {
    for (const kf of row.keyframes) {
      for (const prop of Object.keys(kf.props)) {
        if (!props.includes(prop)) props.push(prop);
      }
    }
  } catch {}
  return props;
}

function isPreexistingAnimation(args: {
  path: string;
  pseudo?: string;
  name?: string | null;
  durationMs?: number | null;
  easing?: string | null;
  props?: string[];
  preAnims: PreAnimation[];
}): boolean {
  const path = args.path;
  const pseudo = args.pseudo ?? "";
  const name = (args.name ?? "").toLowerCase();
  const easing = (args.easing ?? "").toLowerCase();
  const duration = args.durationMs ?? null;
  const props = (args.props ?? []).map(normalizePropKey);
  for (const pre of args.preAnims) {
    if (pre.targetPath !== path) continue;
    if (pseudo) {
      if (pre.pseudo && pre.pseudo !== pseudo) continue;
    } else if (pre.pseudo) {
      continue;
    }
    const nameMatch = !!name && !!pre.name && name === pre.name.toLowerCase();
    const durationMatch =
      pre.durationMs !== null && duration !== null && Math.abs(pre.durationMs - duration) < 1;
    const easeMatch = !!easing && !!pre.easing && easing === pre.easing.toLowerCase();
    const preProps = pre.props.map(normalizePropKey);
    const propsOverlap = props.length > 0 && preProps.some((p) => props.includes(p));
    if (nameMatch && (pre.durationMs === null || durationMatch || pre.iterations === Infinity)) {
      return true;
    }
    if (durationMatch && (easeMatch || propsOverlap)) return true;
  }
  return false;
}

function preAnimatedPropsFor(
  preAnims: PreAnimation[],
  el: SnapElement,
  pseudo?: "::before" | "::after",
): Set<string> {
  const out = new Set<string>();
  const wantedPseudo = pseudo ?? "";
  for (const pre of preAnims) {
    if (pre.targetPath !== el.path) continue;
    if (wantedPseudo) {
      if (pre.pseudo && pre.pseudo !== wantedPseudo) continue;
    } else if (pre.pseudo) {
      continue;
    }
    for (const prop of pre.props) out.add(normalizePropKey(prop));
  }
  return out;
}

function findWaapiMatches(
  rows: RawWaapiRecord[] | undefined,
  el: SnapElement,
  pseudo: "::before" | "::after" | undefined,
  changedProps: string[],
  preAnims: PreAnimation[],
): RawWaapiRecord[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const out: RawWaapiRecord[] = [];
  const changedKeys = new Set(changedProps.map(normalizePropKey));
  for (const row of rows) {
    try {
      if (row.selector !== el.path && row.selector !== el.selector) continue;
      if (pseudo) {
        if (row.pseudoElement && row.pseudoElement !== pseudo) continue;
      } else if (row.pseudoElement) {
        continue;
      }
      const props = waapiProps(row);
      if (
        isPreexistingAnimation({
          path: row.selector,
          pseudo: row.pseudoElement ?? undefined,
          name: row.animationName,
          durationMs: row.timing.durationMs,
          easing: row.timing.easing,
          props,
          preAnims,
        })
      ) {
        continue;
      }
      if (
        changedKeys.size > 0 &&
        props.length > 0 &&
        !props.some((p) => changedKeys.has(normalizePropKey(p)))
      ) {
        continue;
      }
      out.push(row);
    } catch {}
  }
  return out;
}

function matchCdpEvent(
  events: CdpAnimationEvent[],
  el: SnapElement,
  preAnims: PreAnimation[],
): CdpAnimationEvent | null {
  if (!Array.isArray(events) || events.length === 0) return null;
  let best: CdpAnimationEvent | null = null;
  for (const ev of events) {
    try {
      if (!ev || !ev.targetSelector) continue;
      if (ev.targetSelector !== el.path && ev.targetSelector !== el.selector) continue;
      if (
        isPreexistingAnimation({
          path: ev.targetSelector,
          name: ev.name,
          durationMs: ev.durationMs,
          easing: ev.easing,
          preAnims,
        })
      ) {
        continue;
      }
      if (!best) best = ev;
      else if (best.durationMs === null && ev.durationMs !== null) best = ev;
    } catch {}
  }
  return best;
}

function waapiEffectiveEasing(rows: RawWaapiRecord[]): {
  easing: MotionEasingEvidence;
  conflict: boolean;
  limitation?: string;
} {
  if (rows.length === 0) return { easing: emptyEasing(), conflict: false };
  const effectEasing = rows[0]!.timing.easing ?? "";
  const keyframeEasings: string[] = [];
  for (const row of rows) {
    for (const kf of row.keyframes) {
      if (!kf.easing) continue;
      if (kf.offset >= 0.9999) continue; // final keyframe easing has no effect
      const e = kf.easing.trim();
      if (!e) continue;
      if (!keyframeEasings.some((x) => x.toLowerCase() === e.toLowerCase())) {
        keyframeEasings.push(e);
      }
    }
  }
  if (keyframeEasings.length === 0) {
    if (!effectEasing) return { easing: emptyEasing(), conflict: false };
    return {
      easing: normalizeEasingEvidence(effectEasing, "runtime-api"),
      conflict: false,
    };
  }
  if (keyframeEasings.length === 1) {
    const kfEasing = keyframeEasings[0]!;
    const effectLower = effectEasing.toLowerCase();
    const kfLower = kfEasing.toLowerCase();
    if (effectLower && effectLower !== "linear" && effectLower !== kfLower) {
      return {
        easing: { raw: effectEasing, normalized: null, source: "unknown", fitError: null },
        conflict: true,
        limitation: "WAAPI effect easing and keyframe easing conflict; easing unverified",
      };
    }
    const normalized = normalizeEasingEvidence(kfEasing, "runtime-api");
    if (normalized.source === "exact") {
      return { easing: normalized, conflict: false };
    }
    return {
      easing: { raw: kfEasing, normalized: null, source: "unknown", fitError: null },
      conflict: false,
    };
  }
  if (
    effectEasing &&
    keyframeEasings.every((e) => e.toLowerCase() === effectEasing.toLowerCase())
  ) {
    return {
      easing: normalizeEasingEvidence(effectEasing, "runtime-api"),
      conflict: false,
    };
  }
  return {
    easing: { raw: keyframeEasings[0]!, normalized: null, source: "unknown", fitError: null },
    conflict: true,
    limitation: "WAAPI keyframe easings differ; effective easing unverified",
  };
}

interface SampleChange {
  firstChangeMs: number | null;
  lastChangeMs: number | null;
  durationMs: number | null;
  frames: Array<{ t: number; styles: Record<string, string> }>;
}

function sampleChangeInfo(
  samples: SampleFrame[],
  key: string,
  pseudo: "::before" | "::after" | undefined,
  changedProps: string[],
  restStyles: Record<string, string>,
): SampleChange {
  const frames: Array<{ t: number; styles: Record<string, string> }> = [];
  let firstChange: number | null = null;
  let lastChange: number | null = null;
  let prev: Record<string, string> | null = null;
  for (const frame of samples) {
    const styles = sampleStylesFor(frame, key, pseudo);
    if (!styles) continue;
    let differs = false;
    for (const prop of changedProps) {
      const baseline = prev ? prev[prop] : restStyles[prop];
      if (styles[prop] !== baseline) {
        differs = true;
        break;
      }
    }
    if (differs) {
      if (firstChange === null) firstChange = frame.t;
      lastChange = frame.t;
    }
    frames.push({ t: frame.t, styles });
    prev = styles;
  }
  let durationMs: number | null = null;
  if (firstChange !== null && lastChange !== null && lastChange > firstChange) {
    durationMs = lastChange - firstChange;
  }
  return { firstChangeMs: firstChange, lastChangeMs: lastChange, durationMs, frames };
}

function fitEasingFromSampleFrames(args: {
  change: SampleChange;
  pseudo?: "::before" | "::after";
  changedProps: string[];
  restStyles: Record<string, string>;
}): MotionEasingEvidence {
  const { change } = args;
  if (change.firstChangeMs === null || change.lastChangeMs === null) return emptyEasing();
  const span = change.lastChangeMs - change.firstChangeMs;
  if (!(span > 0)) return emptyEasing();
  for (const prop of args.changedProps) {
    const points: NumericSample[] = [];
    const restValue = parseNumeric(args.restStyles[prop]);
    if (restValue !== null) points.push({ offset: 0, value: restValue });
    else if (prop === "transform") {
      const decomp = decomposeTransformChannels(args.restStyles.transform ?? "");
      const key = decomp && typeof decomp["transform.x"] === "number" ? "transform.x" : null;
      if (key && decomp) points.push({ offset: 0, value: decomp[key] as number });
    }
    for (const frame of change.frames) {
      if (frame.t < change.firstChangeMs || frame.t > change.lastChangeMs) continue;
      const offset = (frame.t - change.firstChangeMs) / span;
      if (prop === "transform") {
        const decomp = decomposeTransformChannels(frame.styles.transform ?? "");
        if (!decomp) continue;
        const numericKey =
          typeof decomp["transform.y"] === "number"
            ? "transform.y"
            : typeof decomp["transform.x"] === "number"
              ? "transform.x"
              : Object.keys(decomp).find((k) => typeof decomp[k] === "number");
        if (!numericKey) continue;
        points.push({ offset, value: decomp[numericKey] as number });
      } else {
        const value = parseNumeric(frame.styles[prop]);
        if (value === null) continue;
        points.push({ offset, value });
      }
    }
    const numericOnly = points.filter(
      (p) => p.offset >= 0 && p.offset <= 1 && Number.isFinite(p.value),
    );
    if (numericOnly.length >= 2) {
      if (!numericOnly.some((p) => p.offset === 0)) {
        numericOnly.unshift({ offset: 0, value: numericOnly[0]!.value });
      }
      if (!numericOnly.some((p) => p.offset === 1)) {
        numericOnly.push({ offset: 1, value: numericOnly[numericOnly.length - 1]!.value });
      }
      const fit = fitEasing(numericOnly);
      if (fit.source === "fitted" || fit.source === "exact") return fit;
    }
  }
  return emptyEasing();
}

interface ResolvedMotion {
  mechanism?: MotionMechanism;
  timing: MotionTiming;
  provenance: MotionProvenance;
  confidence: number;
  gaps: MotionGapCode[];
  waapiRows: RawWaapiRecord[];
  limitations: string[];
  dynamic: boolean;
}

function resolveTargetMotion(args: {
  restEl: SnapElement;
  settledEl: SnapElement;
  pseudo?: "::before" | "::after";
  changedProps: string[];
  restStyles: Record<string, string>;
  samples: SampleFrame[];
  runtime: RawRuntimeCapture | null;
  cdpEvents: CdpAnimationEvent[];
  sourceSelector: string;
  viewTransition: boolean;
  preAnims: PreAnimation[];
  preGsap: RawGsapTrigger[];
}): ResolvedMotion {
  const timing = emptyTiming();
  const gaps: MotionGapCode[] = [];
  const limitations: string[] = [];
  let dynamic = false;
  const addGap = (code: MotionGapCode): void => {
    if (!gaps.includes(code)) gaps.push(code);
  };
  const restMeta = targetMeta(args.restEl, args.pseudo);
  const settledMeta = targetMeta(args.settledEl, args.pseudo);
  const cssTransition = cssTransitionTiming(settledMeta, args.changedProps);
  let cssAnimation = cssAnimationTiming(settledMeta, restMeta);
  if (cssTransition && cssAnimation) {
    limitations.push("CSS animation and transition both active; using transition timing");
    dynamic = true;
    addGap("snapshot-dynamic");
    cssAnimation = null;
  }
  let cssInfo: CssTimingInfo | null = cssTransition ?? cssAnimation;
  const restAnimations = parseCssStringList(restMeta.animationName).filter(
    (n) => n && n.toLowerCase() !== "none",
  );
  const restDurations = parseCssTimeList(restMeta.animationDuration).some((d) => d > 0);
  const hasAmbientCss = restAnimations.length > 0 && restDurations;
  const ambientTarget = args.preAnims.some((pre) => {
    if (pre.targetPath !== args.settledEl.path) return false;
    if (args.pseudo) return !pre.pseudo || pre.pseudo === args.pseudo;
    return !pre.pseudo;
  });
  if (hasAmbientCss || ambientTarget) {
    limitations.push("preexisting animation on target ignored");
    dynamic = true;
    addGap("snapshot-dynamic");
  }

  if (preGsapTargetsElement(args.preGsap, args.settledEl, args.sourceSelector)) {
    limitations.push("preexisting GSAP registry entry ignored");
    dynamic = true;
    addGap("snapshot-dynamic");
  }
  const gsap = findGsapMatch(
    args.runtime?.gsap,
    args.settledEl,
    args.sourceSelector,
    args.changedProps,
    args.preGsap,
  );
  const waapiRows = findWaapiMatches(
    args.runtime?.waapi,
    args.settledEl,
    args.pseudo,
    args.changedProps,
    args.preAnims,
  );
  const cdpEvent = matchCdpEvent(args.cdpEvents, args.settledEl, args.preAnims);
  if (gsap && (waapiRows.length > 0 || cssInfo)) {
    limitations.push("GSAP registry conflicts with CSS/WAAPI evidence; CSS/WAAPI timing preferred");
    dynamic = true;
    addGap("snapshot-dynamic");
  }
  const gsapAllowed = !!gsap && !(waapiRows.length > 0 || cssInfo);

  if (gsap && gsapAllowed) {
    timing.durationMs = gsap.durationMs;
    timing.staggerMs = gsap.staggerMs;
    timing.easing = gsap.ease
      ? normalizeEasingEvidence(gsap.ease, "gsap-registry")
      : emptyEasing();
    if (timing.durationMs === null && args.changedProps.length > 0) addGap("unmeasured-duration");
    if (timing.easing.source === "unknown" && args.changedProps.length > 0) addGap("unmeasured-easing");
    return {
      mechanism: "gsap-tween",
      timing,
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps,
      waapiRows,
      limitations,
      dynamic,
    };
  }

  if (waapiRows.length > 0) {
    const row = waapiRows[0]!;
    timing.durationMs = row.timing.durationMs;
    timing.delayMs = row.timing.delayMs;
    timing.iterations = row.timing.iterations;
    timing.direction = row.timing.direction;
    timing.fill = row.timing.fill;
    const easingInfo = waapiEffectiveEasing(waapiRows);
    timing.easing = easingInfo.easing;
    if (easingInfo.limitation) limitations.push(easingInfo.limitation);
    if (timing.durationMs === null && args.changedProps.length > 0) addGap("unmeasured-duration");
    if (timing.easing.source === "unknown" && args.changedProps.length > 0) addGap("unmeasured-easing");
    return {
      mechanism: "waapi",
      timing,
      provenance: "runtime-api",
      confidence: easingInfo.conflict ? 0.75 : 0.95,
      gaps,
      waapiRows,
      limitations,
      dynamic,
    };
  }

  if (args.viewTransition) {
    addGap("unsupported-css");
    return {
      mechanism: "view-transition",
      timing,
      provenance: "runtime-api",
      confidence: 0.9,
      gaps,
      waapiRows,
      limitations,
      dynamic,
    };
  }

  if (cdpEvent) {
    const type = (cdpEvent.type || "").toLowerCase();
    let cdpMech: MotionMechanism | null = null;
    if (type.includes("transition")) cdpMech = "css-transition";
    else if (type.includes("animation")) cdpMech = "css-animation";
    else if (type.includes("web")) cdpMech = "waapi";
    if (cdpMech || cssInfo) {
      const mechanism = cdpMech ?? cssInfo?.mechanism ?? "css-transition";
      timing.durationMs =
        cssInfo?.durationMs ?? (cdpEvent.durationMs !== null ? cdpEvent.durationMs : null);
      timing.delayMs = cssInfo?.delayMs ?? null;
      timing.iterations = cssInfo?.iterations ?? null;
      timing.direction = cssInfo?.direction ?? null;
      timing.fill = cssInfo?.fill ?? null;
      const easingRaw = cssInfo?.easingRaw ?? cdpEvent.easing ?? null;
      timing.easing = easingRaw
        ? normalizeEasingEvidence(easingRaw, "cdp")
        : emptyEasing();
      if (timing.durationMs === null && args.changedProps.length > 0) addGap("unmeasured-duration");
      if (timing.easing.source === "unknown" && args.changedProps.length > 0) addGap("unmeasured-easing");
      return {
        mechanism,
        timing,
        provenance: "cdp",
        confidence: 0.9,
        gaps,
        waapiRows,
        limitations,
        dynamic,
      };
    }
  }

  if (cssInfo) {
    timing.durationMs = cssInfo.durationMs;
    timing.delayMs = cssInfo.delayMs;
    timing.iterations = cssInfo.iterations;
    timing.direction = cssInfo.direction;
    timing.fill = cssInfo.fill;
    timing.easing = cssInfo.easingRaw
      ? normalizeEasingEvidence(cssInfo.easingRaw, "runtime-api")
      : emptyEasing();
    if (timing.easing.source === "unknown" && args.changedProps.length > 0) addGap("unmeasured-easing");
    return {
      mechanism: cssInfo.mechanism,
      timing,
      provenance: "runtime-api",
      confidence: 0.9,
      gaps,
      waapiRows,
      limitations,
      dynamic,
    };
  }

  const hasStyleChanges = args.changedProps.length > 0;
  if (hasStyleChanges) {
    const change = sampleChangeInfo(
      args.samples,
      args.settledEl.key,
      args.pseudo,
      args.changedProps,
      args.restStyles,
    );
    timing.durationMs = change.durationMs;
    if (change.durationMs !== null && change.durationMs > 0) {
      const easing = fitEasingFromSampleFrames({
        change,
        pseudo: args.pseudo,
        changedProps: args.changedProps,
        restStyles: args.restStyles,
      });
      timing.easing = easing;
      if (timing.easing.source === "unknown") addGap("unmeasured-easing");
      return {
        mechanism: "js-raf",
        timing,
        provenance: "observed-time-series",
        confidence: timing.easing.source === "fitted" ? 0.75 : 0.65,
        gaps,
        waapiRows,
        limitations,
        dynamic,
      };
    }
    addGap("unmeasured-duration");
    addGap("unmeasured-easing");
    return {
      timing,
      provenance: "observed-time-series",
      confidence: 0.65,
      gaps,
      waapiRows,
      limitations,
      dynamic,
    };
  }

  return {
    timing,
    provenance: "observed-time-series",
    confidence: 0.8,
    gaps,
    waapiRows,
    limitations,
    dynamic,
  };
}

function extractNumbers(value: string): number[] | null {
  const matches = value.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi);
  if (!matches || matches.length === 0) return null;
  const out: number[] = [];
  for (const m of matches) {
    const n = Number(m);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

function styleValuesClose(prop: string, a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (prop === "transform") {
    const da = decomposeTransformChannels(a);
    const db = decomposeTransformChannels(b);
    if (da && db) {
      const keysA = Object.keys(da);
      const keysB = Object.keys(db);
      const numericA = keysA.every((k) => typeof da[k] === "number");
      const numericB = keysB.every((k) => typeof db[k] === "number");
      if (numericA && numericB) {
        const union = new Set([...keysA, ...keysB]);
        for (const key of union) {
          const na = da[key] === undefined ? 0 : Number(da[key]);
          const nb = db[key] === undefined ? 0 : Number(db[key]);
          if (!Number.isFinite(na) || !Number.isFinite(nb) || Math.abs(na - nb) > 0.05) {
            return false;
          }
        }
        return true;
      }
    }
  }
  const na = extractNumbers(a);
  const nb = extractNumbers(b);
  if (na && nb && na.length === nb.length) {
    const colorLike = /^(rgb|rgba|hsl|hsla)/i.test(a.trim());
    const tol = colorLike ? 1.5 : 0.05;
    for (let i = 0; i < na.length; i++) {
      if (Math.abs(na[i]! - nb[i]!) > tol) return false;
    }
    return true;
  }
  return false;
}

function attrsEquivalent(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
}

function targetReturnedToRest(
  restSnap: SnapElement[] | null,
  finalSnap: SnapElement[] | null,
  key: string,
  pseudo?: "::before" | "::after",
): boolean {
  if (!restSnap || !finalSnap) return false;
  let restEl: SnapElement | undefined;
  let finalEl: SnapElement | undefined;
  for (const el of restSnap) {
    if (el.key === key) {
      restEl = el;
      break;
    }
  }
  for (const el of finalSnap) {
    if (el.key === key) {
      finalEl = el;
      break;
    }
  }
  if (!restEl || !finalEl) return false;
  if (restEl.hidden !== finalEl.hidden) return false;
  if (pseudo) {
    const restStyles = restEl.pseudo[pseudo].styles;
    const finalStyles = finalEl.pseudo[pseudo].styles;
    for (const prop of WATCH_PROPS_ALL) {
      if (!styleValuesClose(prop, restStyles[prop], finalStyles[prop])) return false;
    }
    return true;
  }
  if (!attrsEquivalent(restEl.attrs, finalEl.attrs)) return false;
  for (const prop of MICRO_WATCH_PROPS) {
    if (!styleValuesClose(prop, restEl.styles[prop], finalEl.styles[prop])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Playwright orchestrator
// ---------------------------------------------------------------------------

interface Collector {
  gaps: Set<MotionGapCode>;
  limitations: string[];
  truncated: boolean;
  seenInteractions: Set<string>;
}

function makeCollector(): Collector {
  return {
    gaps: new Set<MotionGapCode>(),
    limitations: [],
    truncated: false,
    seenInteractions: new Set<string>(),
  };
}

function addLimitation(col: Collector, message: string, preserve = false): void {
  const clean = redactMotionText(message, MAX_FREE_TEXT).trim();
  if (!clean) return;
  if (col.limitations.includes(clean)) return;
  if (col.limitations.length >= MAX_LIMITATIONS) {
    if (!col.truncated) {
      col.truncated = true;
      col.gaps.add("budget-truncated");
    }
    if (preserve && col.limitations.length > 0) {
      col.limitations[col.limitations.length - 1] = clean;
    }
    return;
  }
  col.limitations.push(clean);
}

function markTruncated(col: Collector, message: string): void {
  col.truncated = true;
  col.gaps.add("budget-truncated");
  addLimitation(col, message);
}

function addInteractionGap(gaps: MotionGapCode[], code: MotionGapCode): void {
  if (!gaps.includes(code)) gaps.push(code);
}

function normalizeActions(actions?: MicroAction[]): MicroAction[] | undefined {
  if (actions === undefined) return undefined;
  if (!Array.isArray(actions)) return undefined;
  const out: MicroAction[] = [];
  for (const a of actions) {
    if (typeof a === "string" && ACTION_SET.has(a as MicroAction) && !out.includes(a as MicroAction)) {
      out.push(a as MicroAction);
    }
  }
  return out;
}

function clampCandidates(n: unknown): number {
  const value = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : MICRO_LIMITS.maxCandidates;
  return Math.max(1, Math.min(MICRO_LIMITS.maxCandidates, value));
}

async function boxFor(
  locator: any,
  fallback: { x: number; y: number; width: number; height: number },
): Promise<{ x: number; y: number; width: number; height: number }> {
  try {
    if (locator && typeof locator.boundingBox === "function") {
      const box = await locator.boundingBox();
      if (box && Number.isFinite(box.width) && Number.isFinite(box.height) && box.width > 0 && box.height > 0) {
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      }
    }
  } catch {}
  return fallback;
}

interface PointerState {
  down: boolean;
}

async function performAction(args: {
  page: any;
  locator: any;
  action: MicroAction;
  timeout: number;
  rect: { x: number; y: number; width: number; height: number };
  pointer: PointerState;
}): Promise<void> {
  const { page, locator, action, timeout, rect, pointer } = args;
  if (action === "hover") {
    await locator.hover({ timeout });
    const box = await boxFor(locator, rect);
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.5);
    await page.waitForTimeout(25);
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.5);
    await page.waitForTimeout(25);
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.waitForTimeout(25);
    return;
  }
  if (action === "focus-visible") {
    await locator.focus({ timeout });
    return;
  }
  if (action === "active" || action === "press") {
    await locator.hover({ timeout });
    const box = await boxFor(locator, rect);
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.mouse.down();
    pointer.down = true;
    return;
  }
  if (action === "click" || action === "toggle") {
    // Hover precondition and settle already ran before the click window opened.
    await locator.click({ timeout });
    return;
  }
  if (action === "pointer-path") {
    const box = await boxFor(locator, rect);
    if (!(box.width > 0 && box.height > 0)) throw new Error("pointer target has no box");
    const points: [number, number][] = [
      [0.2, 0.3],
      [0.8, 0.3],
      [0.8, 0.7],
      [0.5, 0.5],
    ];
    for (const [fx, fy] of points) {
      await page.mouse.move(box.x + box.width * fx, box.y + box.height * fy);
      await page.waitForTimeout(30);
    }
    return;
  }
  throw new Error("unsupported action");
}

async function reverseAction(args: {
  page: any;
  locator: any;
  action: MicroAction;
  timeout: number;
  index: number;
  pointer: PointerState;
}): Promise<void> {
  const { page, locator, action, timeout, index, pointer } = args;
  if (action === "hover" || action === "pointer-path") {
    await page.mouse.move(0, 0);
    return;
  }
  if (action === "focus-visible") {
    try {
      await locator.blur({ timeout });
    } catch {
      try {
        await withTimeout(
          Promise.resolve(
            page.evaluate(function (selector: string) {
              const g = globalThis as any;
              const doc = g.document;
              try {
                const el = doc.querySelector(selector);
                if (el && typeof el.blur === "function") el.blur();
              } catch {}
            }, "[data-__midx='" + index + "']"),
          ),
          1000,
          "reverse-blur",
        );
      } catch {}
    }
    return;
  }
  if (action === "active" || action === "press") {
    try {
      await page.mouse.move(0, 0);
    } catch {}
    try {
      await page.mouse.up();
      pointer.down = false;
    } catch {}
    return;
  }
  if (action === "click" || action === "toggle") {
    await locator.click({ timeout });
    try {
      await page.mouse.move(0, 0);
    } catch {}
    return;
  }
}

interface DocInteractionState {
  targetSelector: "body" | "html";
  restAttrs: Record<string, string>;
  settledAttrs: Record<string, string>;
  finalAttrs: Record<string, string> | null;
  changedKeys: string[];
}

interface TargetChange {
  restEl: SnapElement;
  settledEl: SnapElement;
  pseudo?: "::before" | "::after";
  changedProps: string[];
  changedAttrs: Record<string, string>;
  isTrigger: boolean;
  docState?: DocInteractionState;
}

async function captureMicroInteractionsInternal(
  url: string,
  opts: MicroCaptureOptions | undefined,
  col: Collector,
): Promise<{ interactions: MotionInteraction[]; candidateCount: number; hasTouch: boolean }> {
  const interactions: MotionInteraction[] = [];
  let candidateCount = 0;
  let hasTouch = false;
  let session: MotionRecorderSession | null = null;
  let browser: any = null;
  let page: any = null;
  const maxCandidates = clampCandidates(opts?.maxCandidates);
  const requestedActions = normalizeActions(opts?.actions);

  const evalTimeout = Math.max(20, Math.min(5000, opts?.timeoutMs ?? 5000));
  const gotoLimit = opts?.timeoutMs ?? 45_000;
  {
    const loader = opts?.loader ?? (() => import("playwright" as string));
    const setupTimeout = Math.max(1000, Math.min(gotoLimit, 15000));
    const loaded = await withTimeout(Promise.resolve().then(() => loader()), setupTimeout, "loader");
    const chrome = loaded?.chromium ?? loaded?.default?.chromium;
    if (!chrome) throw new Error("playwright chromium unavailable");
    const launchPromise = Promise.resolve().then(() =>
      chrome.launch(
        opts?.proxyServer
          ? { proxy: { server: opts.proxyServer, bypass: "<-loopback>" } }
          : {},
      ),
    );
    try {
      browser = await withTimeout(launchPromise, setupTimeout, "browser-launch");
    } catch (err) {
      void launchPromise.then(
        (late: any) => {
          try {
            const pending = late?.close?.();
            if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
          } catch {}
        },
        () => undefined,
      );
      throw err;
    }
    try {
      const { width, height, ...contextOpts } = resolveViewport(opts?.viewport ?? "desktop");
      hasTouch = !!contextOpts.hasTouch;
      const pagePromise = Promise.resolve().then(() =>
        browser.newPage({
          viewport: { width, height },
          ...contextOpts,
          ...(opts?.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
        }),
      );
      try {
        page = await withTimeout(pagePromise, setupTimeout, "browser-page");
      } catch (err) {
        void pagePromise.then(
          (late: any) => {
            try {
              const pending = late?.close?.();
              if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
            } catch {}
          },
          () => undefined,
        );
        throw err;
      }
      try {
        await withTimeout(Promise.resolve(installSnippetShims(page)), evalTimeout, "shims");
      } catch {}
      const installPromise = Promise.resolve().then(() =>
        installMotionRecorder(page, { cdp: true }),
      );
      try {
        session = await withTimeout(installPromise, evalTimeout, "recorder-init");
      } catch {
        void installPromise.then(
          (late: any) => {
            try {
              const pending = late?.dispose?.();
              if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
            } catch {}
          },
          () => undefined,
        );
        session = null;
        addLimitation(col, "motion recorder unavailable");
      }
      await withTimeout(
        page.goto(url, {
          waitUntil: opts?.waitStrategy ?? "networkidle",
          timeout: gotoLimit,
        }),
        gotoLimit + 500,
        "goto",
      );
      try {
        await withTimeout(page.waitForTimeout(1500), 4000, "settle");
      } catch {}

      if (requestedActions !== undefined && requestedActions.length === 0) {
        return { interactions, candidateCount: 0, hasTouch };
      }

      const rawDiscovery = await withTimeout(
        page.evaluate(MICRO_DISCOVERY_SNIPPET, {
          ...(requestedActions !== undefined ? { actions: requestedActions } : {}),
          maxCandidates,
        }),
        evalTimeout,
        "discovery",
      );
      const discovery = sanitizeDiscovery(rawDiscovery, maxCandidates);
      if (discovery.skippedSheets > 0) {
        addLimitation(col, `skipped ${discovery.skippedSheets} cross-origin stylesheet(s)`);
      }
      const capMessage = (cap: string): string => {
        if (cap.startsWith("candidates-")) {
          return `micro interaction candidates capped at ${cap.slice("candidates-".length)}`;
        }
        const messages: Record<string, string> = {
          "cssom-sheets": "CSSOM walk capped at 200 stylesheets",
          "cssom-rules-per-level": "CSSOM walk capped at 800 rules per level",
          "cssom-depth": "CSSOM walk capped at 12 nesting levels",
          "cssom-total": "CSSOM walk capped at 2000 rules",
          "cssom-selector-parts": "CSSOM selector harvest capped at 400 parts",
          "triggers-120": "CSS rule triggers capped at 120",
          "rule-scan-160": "rule candidate scan capped at 160 DOM nodes",
          "interactive-elements-32": "interactive candidate elements capped at 32",
          "interactive-scan-160": "interactive scan capped at 160 DOM nodes",
          "interactive-selector-80": "interactive selector matches capped at 80 nodes",
          "discovery-truncated": "micro interaction discovery truncated",
        };
        return messages[cap] ?? "micro interaction discovery capped";
      };
      for (const cap of discovery.caps) markTruncated(col, capMessage(cap));
      if (discovery.truncated && discovery.caps.length === 0) {
        markTruncated(col, "micro interaction discovery capped");
      }
      if (!discovery.viewTransitionSupported) {
        col.gaps.add("unsupported-css");
        addLimitation(
          col,
          "document.startViewTransition unsupported; view transitions could not be captured",
        );
      }
      candidateCount = discovery.candidates.length;
      const timeout = ACTION_TIMEOUT_MS;
      const actionCount = Math.min(discovery.candidates.length, maxCandidates);
      for (let ci = 0; ci < actionCount; ci++) {
        if (interactions.length >= MICRO_LIMITS.maxInteractions) {
          markTruncated(col, `micro interactions capped at ${MICRO_LIMITS.maxInteractions}`);
          break;
        }
        const candidate = discovery.candidates[ci]!;
        if (hasTouch && (candidate.action === "hover" || candidate.action === "pointer-path")) {
          addLimitation(col, "touch-only context — hover interactions skipped");
          continue;
        }
        try {
          const added = await probeCandidate({
            page,
            session,
            candidate,
            discovery,
            interactions,
            col,
            timeout,
            evalTimeout,
          });
          if (added >= 0 && interactions.length >= MICRO_LIMITS.maxInteractions) {
            markTruncated(col, `micro interactions capped at ${MICRO_LIMITS.maxInteractions}`);
            break;
          }
        } catch (err) {
          col.gaps.add("interaction-unreachable");
          addLimitation(
            col,
            `action ${candidate.action} failed (${errorClass(err)}) on ${candidate.triggerSelector}`,
          );
        } finally {
          try {
            await withTimeout(
              Promise.resolve(page.evaluate(MICRO_CLEANUP_SNIPPET, { index: candidate.index })),
              Math.min(evalTimeout, 1000),
              "cleanup",
            );
          } catch {}
        }
      }
      try {
        await withTimeout(
          Promise.resolve(
            page.evaluate(MICRO_CLEANUP_SNIPPET, { maxIndex: Math.max(0, candidateCount) }),
          ),
          Math.min(evalTimeout, 1000),
          "cleanup-all",
        );
      } catch {}
    } finally {
      let cleanupTimedOut = false;
      if (session) {
        try {
          const ok = await runBoundedMicroCleanup(() => session!.dispose(), MICRO_CLEANUP_GRACE_MS);
          if (!ok) cleanupTimedOut = true;
        } catch {}
      }
      try {
        if (page && typeof page.close === "function") {
          const ok = await runBoundedMicroCleanup(() => page.close(), MICRO_CLEANUP_GRACE_MS);
          if (!ok) cleanupTimedOut = true;
        }
      } catch {}
      if (browser) {
        try {
          const ok = await runBoundedMicroCleanup(() => browser.close(), 2000);
          if (!ok) cleanupTimedOut = true;
        } catch {}
      }
      if (cleanupTimedOut) {
        col.truncated = true;
        addLimitation(col, "cleanup timed out; resources closed best-effort", true);
      }
    }
  }
  return { interactions, candidateCount, hasTouch };
}

function emptySampler(): SamplerData {
  return { samples: [], elapsedMs: 0, truncated: false, stopReason: "", caps: [], marks: {} };
}

function applySamplerCaps(col: Collector, sampler: SamplerData): void {
  for (const cap of sampler.caps) {
    if (cap.startsWith("sampler-descendants-")) {
      markTruncated(col, `sampler descendants capped at ${cap.slice("sampler-descendants-".length)}`);
    } else if (cap === "sampler-scan-120") {
      markTruncated(col, "sampler scan capped at 120 nodes");
    } else if (cap === "sampler-max-samples") {
      markTruncated(col, `sampler capped at ${MICRO_LIMITS.maxSamples} samples`);
    } else if (cap === "sampler-max-duration") {
      markTruncated(col, `sampler capped at ${MICRO_LIMITS.maxDurationMs}ms`);
    }
  }
  if (sampler.truncated && sampler.caps.length === 0) {
    markTruncated(
      col,
      `micro interaction sampling capped at ${MICRO_LIMITS.maxSamples} samples / ${MICRO_LIMITS.maxDurationMs}ms`,
    );
  }
}

function interactionsEquivalent(a: MotionInteraction, b: MotionInteraction): boolean {
  try {
    if ((a.pseudo ?? "") !== (b.pseudo ?? "")) return false;
    if ((a.mechanism ?? "") !== (b.mechanism ?? "")) return false;
    if (a.reverse !== b.reverse) return false;
    if (a.timing.durationMs !== b.timing.durationMs) return false;
    if (a.timing.delayMs !== b.timing.delayMs) return false;
    if ((a.timing.easing.normalized ?? a.timing.easing.raw ?? "") !== (b.timing.easing.normalized ?? b.timing.easing.raw ?? "")) {
      return false;
    }
    if (a.states.length !== b.states.length) return false;
    const stateKind = (name: string): string =>
      name === "rest" || name === "settled" || name === "leaving" || name === "reverse"
        ? name
        : "action";
    for (let i = 0; i < a.states.length; i++) {
      const sa = a.states[i]!;
      const sb = b.states[i]!;
      if (stateKind(sa.name) !== stateKind(sb.name)) return false;
      if (JSON.stringify(sa.styles) !== JSON.stringify(sb.styles)) return false;
      if (JSON.stringify(sa.attrs) !== JSON.stringify(sb.attrs)) return false;
    }
    if (a.channels.length !== b.channels.length) return false;
    for (let i = 0; i < a.channels.length; i++) {
      const ca = a.channels[i]!;
      const cb = b.channels[i]!;
      if (ca.property !== cb.property) return false;
      const aKeys = ca.keyframes;
      const bKeys = cb.keyframes;
      if (aKeys.length !== bKeys.length) return false;
      if (aKeys.length > 0) {
        if (JSON.stringify(aKeys[0]!.value) !== JSON.stringify(bKeys[0]!.value)) return false;
        if (
          JSON.stringify(aKeys[aKeys.length - 1]!.value) !==
          JSON.stringify(bKeys[bKeys.length - 1]!.value)
        ) {
          return false;
        }
      }
    }
    const rtA = a.reverseTiming;
    const rtB = b.reverseTiming;
    if (!!rtA !== !!rtB) return false;
    if (rtA && rtB) {
      if (rtA.durationMs !== rtB.durationMs) return false;
      if (rtA.delayMs !== rtB.delayMs) return false;
      if (rtA.iterations !== rtB.iterations) return false;
      if (rtA.direction !== rtB.direction) return false;
      if (rtA.fill !== rtB.fill) return false;
      const easeA = rtA.easing.normalized ?? rtA.easing.raw ?? "";
      const easeB = rtB.easing.normalized ?? rtB.easing.raw ?? "";
      if (easeA !== easeB) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function probeCandidate(args: {
  page: any;
  session: MotionRecorderSession | null;
  candidate: DiscoveryCandidate;
  discovery: DiscoveryData;
  interactions: MotionInteraction[];
  col: Collector;
  timeout: number;
  evalTimeout: number;
}): Promise<number> {
  const { page, session, candidate, discovery, interactions, col, timeout, evalTimeout } = args;
  const action = candidate.action;
  const triggerSelector = redactSelector(candidate.triggerSelector, MAX_SELECTOR) || "*";
  const pointer: PointerState = { down: false };
  const evalSafe = <T>(promise: Promise<T>, label: string, ms = evalTimeout): Promise<T> =>
    withTimeout(promise, ms, label);
  let samplerStarted = false;
  const startSampler = async (): Promise<void> => {
    try {
      const ok = await evalSafe(
        page.evaluate(MICRO_SAMPLER_START_SNIPPET, {
          index: candidate.index,
          maxSamples: MICRO_LIMITS.maxSamples,
          maxDurationMs: MICRO_LIMITS.maxDurationMs,
          maxDescendants: MICRO_LIMITS.maxDescendants,
          pseudoKeys,
        }),
        "sampler-start",
      );
      samplerStarted = ok === true;
    } catch {
      samplerStarted = false;
    }
  };
  const finishSampler = async (): Promise<SamplerData> => {
    if (!samplerStarted) return emptySampler();
    samplerStarted = false;
    try {
      const raw = await evalSafe(
        page.evaluate(MICRO_SAMPLER_FINISH_SNIPPET, {
          maxWaitMs: MICRO_LIMITS.maxDurationMs + 200,
        }),
        "sampler-finish",
        Math.max(evalTimeout, 200),
      );
      return sanitizeSampler(raw);
    } catch {
      return emptySampler();
    }
  };
  let pseudoKeys: string[] = [];
  let addedCount = 0;
  const markSampler = async (phase: string): Promise<void> => {
    try {
      await evalSafe(
        page.evaluate(MICRO_SAMPLER_MARK_SNIPPET, { phase }),
        "sampler-mark",
        Math.min(evalTimeout, 500),
      );
    } catch {}
  };
  const pointerRelease = async (): Promise<void> => {
    const pointerTimeout = Math.max(50, Math.min(evalTimeout, 1000));
    let releaseTimedOut = false;
    const release = async (fn: () => unknown, label: string): Promise<void> => {
      try {
        await withTimeout(Promise.resolve(fn()), pointerTimeout, label);
      } catch (err) {
        if (errorClass(err) === "timeout") releaseTimedOut = true;
      }
    };
    if (pointer.down) {
      await release(() => page.mouse.move(0, 0), "pointer-release-move");
      await release(() => page.mouse.up(), "pointer-release-up");
      pointer.down = false;
    } else {
      await release(() => page.mouse.move(0, 0), "pointer-release-move");
    }
    if (releaseTimedOut) {
      col.truncated = true;
      addLimitation(col, "pointer release timed out");
    }
  };
  const waitForTransitionsSettled = async (
    label: string,
  ): Promise<{ settled: boolean; elapsedMs: number; maxTransitionMs: number }> => {
    const started = Date.now();
    let prevSig = "";
    let stable = 0;
    let lastMax = 0;
    while (Date.now() - started < MICRO_LIMITS.maxDurationMs) {
      let snap: any = null;
      try {
        snap = await evalSafe(
          page.evaluate(MICRO_STABILITY_SNIPPET, {
            index: candidate.index,
            maxDescendants: MICRO_LIMITS.maxDescendants,
          }),
          "stability-" + label,
          Math.min(evalTimeout, 1000),
        );
      } catch {
        snap = null;
      }
      if (snap) {
        lastMax = Math.max(lastMax, Math.max(0, safeNumber(snap.maxTransitionMs)));
        const running = Math.max(0, Math.floor(safeNumber(snap.running)));
        const sig = safeText(snap.signature);
        if (running === 0 && sig && sig === prevSig) {
          stable++;
          if (stable >= 2) {
            return { settled: true, elapsedMs: Date.now() - started, maxTransitionMs: lastMax };
          }
        } else {
          stable = 0;
        }
        prevSig = sig;
      }
      try {
        await evalSafe(page.waitForTimeout(30), "stability-wait", 500);
      } catch {}
    }
    return { settled: false, elapsedMs: Date.now() - started, maxTransitionMs: lastMax };
  };

  try {
    const selector = "[data-__midx='" + candidate.index + "']";
    let locator: any = null;
    try {
      locator = page.locator(selector);
    } catch {
      locator = null;
    }
    const rawRest = await evalSafe(
      page.evaluate(MICRO_SNAPSHOT_SNIPPET, {
        index: candidate.index,
        maxDescendants: MICRO_LIMITS.maxDescendants,
      }),
      "snapshot-rest",
    );
    const restData = sanitizeSnapshot(rawRest, MICRO_LIMITS.maxDescendants);
    if (!restData || !locator) {
      col.gaps.add("interaction-unreachable");
      addLimitation(col, `candidate unreachable: ${triggerSelector}`);
      return 0;
    }
    const restSnap = restData.elements;
    let snapshotTruncated = false;
    const noteSnapshotTruncation = (data: SnapshotData, phase: string): void => {
      if (!data.truncated) return;
      snapshotTruncated = true;
      if (data.descendantsCapped) {
        markTruncated(col, `snapshot ${phase} descendants capped at ${MICRO_LIMITS.maxDescendants}`);
      }
      if (data.scanCapped) markTruncated(col, `snapshot ${phase} scan capped at 120 nodes`);
      if (!data.descendantsCapped && !data.scanCapped) {
        markTruncated(col, `snapshot ${phase} truncated`);
      }
    };
    noteSnapshotTruncation(restData, "rest");
    const triggerRest = restSnap[0]!;
    pseudoKeys = [triggerRest.key];
    for (let i = 1; i < restSnap.length; i++) {
      const el = restSnap[i]!;
      const b = el.pseudo["::before"].styles.content;
      const a = el.pseudo["::after"].styles.content;
      if (
        (b && b !== "none" && b !== "normal" && b !== '""') ||
        (a && a !== "none" && a !== "normal" && a !== '""')
      ) {
        pseudoKeys.push(el.key);
      }
    }

    let preAnims: PreAnimation[] = [];
    let preGsap: RawGsapTrigger[] = [];
    let preDoc: DocState = { body: {}, html: {} };
    let settleTruncated = false;
    const capturePreState = async (): Promise<void> => {
      try {
        const rawAnims = await evalSafe(
          page.evaluate(MICRO_ANIMATION_SNAPSHOT_SNIPPET),
          "animations",
        );
        const preAnimData = sanitizePreAnimations(rawAnims);
        preAnims = preAnimData.animations;
        if (preAnimData.truncated) markTruncated(col, "pre-animation snapshot capped at 200");
      } catch {
        preAnims = [];
      }
      if (session) {
        try {
          const preRuntime = await evalSafe(session.read(), "recorder-pre");
          preGsap = Array.isArray(preRuntime?.gsap) ? preRuntime.gsap : [];
        } catch {
          preGsap = [];
          addLimitation(col, "preexisting GSAP snapshot unavailable");
        }
      }
      try {
        const rawDoc = await evalSafe(page.evaluate(MICRO_DOC_STATE_SNIPPET), "doc-pre");
        preDoc = sanitizeDocState(rawDoc);
      } catch {
        preDoc = { body: {}, html: {} };
      }
    };

    let actionOk = false;
    let actionError: unknown = null;
    let midSnap: SnapElement[] | null = null;
    let settledSnap: SnapElement[] | null = null;
    let sampler: SamplerData = emptySampler();
    let runtime: RawRuntimeCapture | null = null;
    let cdpEvents: CdpAnimationEvent[] = [];

    const readSnapshot = async (phase: string): Promise<SnapshotData | null> => {
      try {
        const raw = await evalSafe(
          page.evaluate(MICRO_SNAPSHOT_SNIPPET, {
            index: candidate.index,
            maxDescendants: MICRO_LIMITS.maxDescendants,
          }),
          "snapshot-" + phase,
        );
        const data = sanitizeSnapshot(raw, MICRO_LIMITS.maxDescendants);
        if (data) noteSnapshotTruncation(data, phase);
        return data;
      } catch {
        return null;
      }
    };

    const clickLike = action === "click" || action === "toggle";
    if (clickLike) {
      try {
        await evalSafe(locator.hover({ timeout }), "hover-precondition", timeout + 1000);
        const preHover = await waitForTransitionsSettled("hover");
        if (!preHover.settled) {
          settleTruncated = true;
          markTruncated(col, `hover precondition settle capped at ${MICRO_LIMITS.maxDurationMs}ms`);
        }
      } catch (err) {
        col.gaps.add("interaction-unreachable");
        addLimitation(
          col,
          `action ${action} hover precondition failed (${errorClass(err)}) on ${triggerSelector}`,
        );
        return 0;
      }
    }
    await capturePreState();
    if (clickLike && session) {
      try {
        await evalSafe(session.reset(), "recorder-reset");
      } catch {}
    }
    await startSampler();
    await markSampler("action");
    if (clickLike) await markSampler("click");
    try {
      if (session && !clickLike) {
        try {
          await evalSafe(session.reset(), "recorder-reset");
        } catch {}
      }
      await evalSafe(
        performAction({
          page,
          locator,
          action,
          timeout,
          rect: triggerRest.rect,
          pointer,
        }),
        "action",
        timeout + 1000,
      );
      actionOk = true;
      await markSampler("actionEnd");
    } catch (err) {
      actionError = err;
    }
    try {
      if (actionOk) {
        const midData = await readSnapshot("acting");
        midSnap = midData ? midData.elements : null;
      }

      sampler = await finishSampler();
      applySamplerCaps(col, sampler);
      if (actionOk) {
        // Read runtime evidence before moving the pointer off for click/toggle
        // so hover-leave transitions stay outside click evidence.
        if (session) {
          try {
            runtime = await evalSafe(session.read(), "recorder-read");
          } catch {
            runtime = null;
          }
          try {
            cdpEvents = session.cdp?.events ? [...session.cdp.events] : [];
          } catch {
            cdpEvents = [];
          }
        }
        if (clickLike) {
          await pointerRelease();
          const leave = await waitForTransitionsSettled("leave");
          if (!leave.settled) {
            settleTruncated = true;
            markTruncated(col, `hover leave settle capped at ${MICRO_LIMITS.maxDurationMs}ms`);
          }
        }
        const settledData = await readSnapshot("settled");
        settledSnap = settledData ? settledData.elements : null;
      }
    } finally {
      if (samplerStarted) sampler = await finishSampler();
    }

    if (!actionOk) {
      col.gaps.add("interaction-unreachable");
      addLimitation(col, `action ${action} failed (${errorClass(actionError)}) on ${triggerSelector}`);
      return 0;
    }
    if (!settledSnap) {
      col.gaps.add("interaction-unreachable");
      addLimitation(col, `settled snapshot unavailable: ${triggerSelector}`);
      return 0;
    }
    const samplingTruncated =
      sampler.truncated ||
      sampler.caps.length > 0 ||
      snapshotTruncated ||
      settleTruncated;
    const triggerSettled = settledSnap[0]!;
    const viewTransition = !!(runtime && runtime.viewTransitions.length > 0);
    let postDoc: DocState = preDoc;
    if (viewTransition) {
      try {
        const rawPostDoc = await evalSafe(page.evaluate(MICRO_DOC_STATE_SNIPPET), "doc-post");
        postDoc = sanitizeDocState(rawPostDoc);
      } catch {
        postDoc = preDoc;
      }
    }
    const targets: TargetChange[] = [];
    const clickMark =
      action === "click" || action === "toggle" ? sampler.marks["click"] : undefined;
    const analysisSamples =
      clickMark !== undefined
        ? sampler.samples.filter((frame) => frame.t >= clickMark - 0.5)
        : sampler.samples;
    let clickBaseline: SampleFrame | null = null;
    if (clickMark !== undefined) {
      for (const frame of sampler.samples) {
        if (frame.t <= clickMark + 0.5) clickBaseline = frame;
      }
    }
    const samplerDivergence = (
      restEl: SnapElement,
      pseudo?: "::before" | "::after",
    ): {
      props: string[];
      attrs: Record<string, string>;
      lastValues: Record<string, string>;
    } => {
      const restStyles = targetStyles(restEl, pseudo);
      const baselineStyles =
        clickBaseline && clickMark !== undefined
          ? sampleStylesFor(clickBaseline, restEl.key, pseudo) ?? restStyles
          : restStyles;
      const baselineAttrs =
        clickBaseline && clickMark !== undefined && !pseudo
          ? clickBaseline.els.find((e) => e.key === restEl.key)?.attrs ?? restEl.attrs
          : restEl.attrs;
      const propSet = new Set<string>();
      const attrDiff: Record<string, string> = {};
      const lastValues: Record<string, string> = {};
      const list = pseudo ? WATCH_PROPS_ALL : MICRO_WATCH_PROPS;
      for (const frame of analysisSamples) {
        const styles = sampleStylesFor(frame, restEl.key, pseudo);
        if (styles) {
          for (const prop of list) {
            if (styles[prop] === undefined || baselineStyles[prop] === undefined) continue;
            if (styles[prop] !== baselineStyles[prop]) {
              propSet.add(prop);
              lastValues[prop] = styles[prop]!;
            }
          }
        }
        if (!pseudo) {
          const frameEl = frame.els.find((e) => e.key === restEl.key);
          if (frameEl) {
            const diff = changedAttrsBetween(baselineAttrs, frameEl.attrs);
            for (const key of Object.keys(diff)) attrDiff[key] = diff[key]!;
          }
        }
      }
      return { props: Array.from(propSet), attrs: attrDiff, lastValues };
    };
    const runtimeMatches = (
      el: SnapElement,
      pseudo?: "::before" | "::after",
      changedProps: string[] = [],
    ): { hasMatch: boolean; props: string[] } => {
      if (!runtime) return { hasMatch: false, props: [] };
      const waapi = findWaapiMatches(runtime.waapi, el, pseudo, changedProps, preAnims);
      const gsap = findGsapMatch(
        runtime.gsap,
        el,
        candidate.triggerSelector,
        changedProps,
        preGsap,
      );
      const cdp =
        (action === "click" || action === "toggle") && changedProps.length === 0
          ? null
          : matchCdpEvent(cdpEvents, el, preAnims);
      const props: string[] = [];
      const addRuntimeProp = (p: string): void => {
        const norm = normalizePropKey(p);
        for (const wp of MICRO_WATCH_PROPS) {
          if (normalizePropKey(wp) === norm && !props.includes(wp)) props.push(wp);
        }
      };
      for (const row of waapi) {
        for (const p of waapiProps(row)) addRuntimeProp(p);
      }
      if (gsap) {
        for (const p of gsap.props) addRuntimeProp(p);
      }
      return { hasMatch: waapi.length > 0 || !!gsap || !!cdp, props };
    };
    const pushTarget = (
      restEl: SnapElement,
      settledEl: SnapElement,
      isTrigger: boolean,
      pseudo?: "::before" | "::after",
    ): void => {
      const restStyles = targetStyles(restEl, pseudo);
      const settledStyles = targetStyles(settledEl, pseudo);
      const preSet = preAnimatedPropsFor(preAnims, settledEl, pseudo);
      const snapshotProps = changedPropsBetween(restStyles, settledStyles, !!pseudo);
      const divergence = samplerDivergence(restEl, pseudo);
      const snapshotAttrs = pseudo ? {} : changedAttrsBetween(restEl.attrs, settledEl.attrs);
      const newCssAnimation =
        cssAnimationTiming(
          targetMeta(settledEl, pseudo),
          targetMeta(restEl, pseudo),
        ) !== null;
      const runtimeInfo = runtimeMatches(
        settledEl,
        pseudo,
        snapshotProps.filter((p) => !preSet.has(normalizePropKey(p))),
      );
      const clickDiverged =
        divergence.props.length > 0 || Object.keys(divergence.attrs).length > 0;
      const allowSamplerDivergence =
        action !== "click" && action !== "toggle"
          ? true
          : newCssAnimation || runtimeInfo.hasMatch || clickDiverged;
      const union = new Set<string>(snapshotProps);
      if (allowSamplerDivergence) {
        for (const p of divergence.props) union.add(p);
      }
      if (runtimeInfo.hasMatch && runtimeInfo.props.length > 0) {
        for (const p of runtimeInfo.props) union.add(p);
      }
      const filteredProps = Array.from(union).filter(
        (p) => !preSet.has(normalizePropKey(p)),
      );
      const afterForAlias: Record<string, string> = { ...settledStyles };
      for (const key of Object.keys(divergence.lastValues)) {
        if (afterForAlias[key] === restStyles[key]) {
          afterForAlias[key] = divergence.lastValues[key]!;
        }
      }
      const changedProps = collapseAliasProps(filteredProps, restStyles, afterForAlias);
      const changedAttrs = pseudo
        ? {}
        : {
            ...(action === "click" || action === "toggle" ? {} : divergence.attrs),
            ...snapshotAttrs,
          };
      if (
        changedProps.length === 0 &&
        Object.keys(changedAttrs).length === 0 &&
        !runtimeInfo.hasMatch &&
        !newCssAnimation
      ) {
        return;
      }
      targets.push({
        restEl,
        settledEl,
        ...(pseudo ? { pseudo } : {}),
        changedProps,
        changedAttrs,
        isTrigger,
      });
    };

    const pseudoGenerated = (el: SnapElement, pseudo: "::before" | "::after"): boolean => {
      const content = (el.pseudo[pseudo].styles.content ?? "").trim();
      return (
        content !== "" &&
        content !== "none" &&
        content !== "normal" &&
        content !== '""' &&
        content !== "''"
      );
    };
    const hasPseudoChange = (
      restEl: SnapElement,
      settledEl: SnapElement,
      pseudo: "::before" | "::after",
    ): boolean => {
      if (!pseudoGenerated(restEl, pseudo) && !pseudoGenerated(settledEl, pseudo)) return false;
      if (
        changedPropsBetween(
          restEl.pseudo[pseudo].styles,
          settledEl.pseudo[pseudo].styles,
          true,
        ).length > 0
      ) {
        return true;
      }
      return samplerDivergence(restEl, pseudo).props.length > 0;
    };

    pushTarget(triggerRest, triggerSettled, true);
    if (hasPseudoChange(triggerRest, triggerSettled, "::before")) {
      pushTarget(triggerRest, triggerSettled, true, "::before");
    }
    if (hasPseudoChange(triggerRest, triggerSettled, "::after")) {
      pushTarget(triggerRest, triggerSettled, true, "::after");
    }
    const restByKey = new Map<string, SnapElement>();
    for (const el of restSnap) restByKey.set(el.key, el);
    for (let i = 1; i < settledSnap.length; i++) {
      const settledEl = settledSnap[i]!;
      const restEl = restByKey.get(settledEl.key);
      if (!restEl) continue;
      pushTarget(restEl, settledEl, false);
      if (hasPseudoChange(restEl, settledEl, "::before")) {
        pushTarget(restEl, settledEl, false, "::before");
      }
      if (hasPseudoChange(restEl, settledEl, "::after")) {
        pushTarget(restEl, settledEl, false, "::after");
      }
    }

    const hasChanges = targets.length > 0 || viewTransition;
    if (!hasChanges) return 0;

    // Reverse action + bounded reverse sampler (kept for leaving/reverse states).
    let reversePerformed = false;
    let finalSnap: SnapElement[] | null = null;
    let reverseSampler: SamplerData = emptySampler();
    let finalDoc: DocState | null = null;
    await startSampler();
    try {
      await markSampler("reverse");
      await evalSafe(
        reverseAction({
          page,
          locator,
          action,
          timeout,
          index: candidate.index,
          pointer,
        }),
        "reverse-action",
        timeout + 1000,
      );
      reversePerformed = true;
    } catch (err) {
      reversePerformed = false;
      addLimitation(
        col,
        `reverse action ${action} failed (${errorClass(err)}) on ${triggerSelector}`,
      );
    }
    try {
      reverseSampler = await finishSampler();
      applySamplerCaps(col, reverseSampler);
      if (reversePerformed || reverseSampler.samples.length > 0) {
        const finalData = await readSnapshot("reverse");
        finalSnap = finalData ? finalData.elements : null;
        if (viewTransition) {
          try {
            const rawFinalDoc = await evalSafe(
              page.evaluate(MICRO_DOC_STATE_SNIPPET),
              "doc-final",
            );
            finalDoc = sanitizeDocState(rawFinalDoc);
          } catch {
            finalDoc = null;
          }
        }
      }
    } finally {
      if (samplerStarted) reverseSampler = await finishSampler();
    }
    const reverseSamplingTruncated =
      samplingTruncated || reverseSampler.truncated || reverseSampler.caps.length > 0;

    const settledTimestamp = Math.max(1, Math.round(sampler.elapsedMs || 1));
    const actionEndMark = sampler.marks["actionEnd"] ?? sampler.marks["action"];
    const midTimestamp = Math.min(
      settledTimestamp,
      Math.max(0, Math.round(actionEndMark !== undefined ? actionEndMark : settledTimestamp / 2)),
    );
    const reverseElapsed = Math.max(
      0,
      Math.round(
        reverseSampler.elapsedMs ||
          (reverseSampler.samples.length > 0
            ? reverseSampler.samples[reverseSampler.samples.length - 1]!.t
            : 0),
      ),
    );
    const reverseTimestamp = settledTimestamp + 1 + reverseElapsed;
    const maxToAdd = MICRO_LIMITS.maxInteractions - interactions.length;

    const candidateTargets: TargetChange[] = [];
    if (viewTransition) {
      const docTargets: TargetChange[] = [];
      for (const rootName of ["body", "html"] as const) {
        const restAttrs = preDoc[rootName];
        const settledAttrs = postDoc[rootName];
        const diff = changedAttrsBetween(restAttrs, settledAttrs);
        const changedKeys = Object.keys(diff);
        if (changedKeys.length === 0) continue;
        addLimitation(
          col,
          `view transition document state changed (${rootName}: ${changedKeys.join(", ")})`,
        );
        docTargets.push({
          restEl: triggerRest,
          settledEl: triggerSettled,
          changedProps: [],
          changedAttrs: diff,
          isTrigger: false,
          docState: {
            targetSelector: rootName,
            restAttrs,
            settledAttrs,
            finalAttrs: finalDoc ? finalDoc[rootName] : null,
            changedKeys,
          },
        });
      }
      candidateTargets.push(...docTargets);
    }
    candidateTargets.push(...targets);
    if (viewTransition && !candidateTargets.some((t) => t.isTrigger && !t.pseudo && !t.docState)) {
      candidateTargets.push({
        restEl: triggerRest,
        settledEl: triggerSettled,
        changedProps: [],
        changedAttrs: {},
        isTrigger: true,
      });
    }

    for (const target of candidateTargets) {
      if (addedCount >= maxToAdd) {
        markTruncated(col, `micro interactions capped at ${MICRO_LIMITS.maxInteractions}`);
        break;
      }
      try {
        const restStyles = targetStyles(target.restEl, target.pseudo);
        const settledStyles = targetStyles(target.settledEl, target.pseudo);
        const gaps: MotionGapCode[] = [];
        const states: MotionInteractionState[] = [];
        let targetSelector = triggerSelector;
        let mechanism: MotionMechanism | undefined;
        let channels: MotionPropertyChannel[] = [];
        let timing: MotionTiming = emptyTiming();
        let provenance: MotionProvenance = "observed-time-series";
        let confidence = 0.8;
        let returned = false;
        let reverseTiming: MotionTiming | undefined;
        let midStyles: Record<string, string> = {};
        let midAttrs: Record<string, string> = {};
        let restAttrs: Record<string, string> = {};
        let settledAttrs: Record<string, string> = {};
        let stateKeysTruncated = false;
        const pickState = (styles: Record<string, string>): Record<string, string> => {
          const picked = pickStateStyles(styles, target.changedProps);
          if (picked.truncated) stateKeysTruncated = true;
          return picked.styles;
        };

        if (target.docState) {
          targetSelector = target.docState.targetSelector;
          mechanism = "view-transition";
          provenance = "runtime-api";
          confidence = 0.9;
          addInteractionGap(gaps, "unsupported-css");
          const docRest = redactAttrRecord(target.docState.restAttrs);
          const docSettled = redactAttrRecord(target.docState.settledAttrs);
          states.push({ name: "rest", styles: {}, attrs: docRest, timestampMs: 0 });
          states.push({ name: action, styles: {}, attrs: docSettled, timestampMs: midTimestamp });
          states.push({ name: "settled", styles: {}, attrs: docSettled, timestampMs: settledTimestamp });
          if (reversePerformed && target.docState.finalAttrs !== null) {
            const docFinal = redactAttrRecord(target.docState.finalAttrs);
            returned = attrsEquivalent(docRest, docFinal);
            const leavingTimestamp = Math.min(reverseTimestamp - 1, settledTimestamp + 1);
            states.push({ name: "leaving", styles: {}, attrs: docSettled, timestampMs: leavingTimestamp });
            states.push({ name: "reverse", styles: {}, attrs: docFinal, timestampMs: reverseTimestamp });
          }
        } else {
          if (!target.isTrigger) {
            const rel =
              redactSelector(
                target.settledEl.relativePath || target.settledEl.selector,
                MAX_SELECTOR,
              ) || "*";
            targetSelector =
              redactSelector(triggerSelector + " " + rel, MAX_SELECTOR) ||
              redactSelector(rel, MAX_SELECTOR) ||
              triggerSelector;
          }
          const changeInfo = sampleChangeInfo(
            analysisSamples,
            target.settledEl.key,
            target.pseudo,
            target.changedProps,
            restStyles,
          );
          const changeWindow: ChangeWindow | undefined =
            changeInfo.firstChangeMs !== null &&
            changeInfo.lastChangeMs !== null &&
            changeInfo.lastChangeMs > changeInfo.firstChangeMs
              ? { startMs: changeInfo.firstChangeMs, endMs: changeInfo.lastChangeMs }
              : undefined;
          const resolved = resolveTargetMotion({
            restEl: target.restEl,
            settledEl: target.settledEl,
            ...(target.pseudo ? { pseudo: target.pseudo } : {}),
            changedProps: target.changedProps,
            restStyles,
            samples: analysisSamples,
            runtime,
            cdpEvents,
            sourceSelector: candidate.triggerSelector,
            viewTransition: viewTransition && target.isTrigger && !target.pseudo,
            preAnims,
            preGsap,
          });
          mechanism = resolved.mechanism;
          timing = resolved.timing;
          provenance = resolved.provenance;
          confidence = resolved.confidence;
          for (const g of resolved.gaps) addInteractionGap(gaps, g);
          if (resolved.dynamic) addInteractionGap(gaps, "snapshot-dynamic");
          for (const lim of resolved.limitations) addLimitation(col, lim);
          const channelResult = buildChannels({
            restEl: target.restEl,
            settledEl: target.settledEl,
            targetKey: target.settledEl.key,
            ...(target.pseudo ? { pseudo: target.pseudo } : {}),
            changedProps: target.changedProps,
            samples: analysisSamples,
            ...(changeWindow ? { window: changeWindow } : {}),
            waapiRows: resolved.waapiRows,
          });
          channels = channelResult.channels;
          for (const g of channelResult.gaps) addInteractionGap(gaps, g);
          if (channelResult.truncated) {
            if (channelResult.limitations.length > 0) {
              for (const msg of channelResult.limitations) markTruncated(col, msg);
            } else {
              markTruncated(col, "micro interaction channels truncated");
            }
            addInteractionGap(gaps, "budget-truncated");
          }
          if (reverseSamplingTruncated) addInteractionGap(gaps, "budget-truncated");
          if (!discovery.viewTransitionSupported && (action === "click" || action === "toggle")) {
            addInteractionGap(gaps, "unsupported-css");
          }
          if (resolved.mechanism === "view-transition") {
            addInteractionGap(gaps, "unsupported-css");
            addLimitation(col, "view transition pseudo-element trees are not inspectable");
          }

          const restStateStyles = pickState(restStyles);
          const settledStateStyles = pickState(settledStyles);
          const midEl = midSnap
            ? midSnap.find((el) => el.key === target.settledEl.key)
            : undefined;
          midStyles = midEl
            ? pickState(targetStyles(midEl, target.pseudo))
            : settledStateStyles;
          midAttrs = redactAttrRecord(midEl ? midEl.attrs : target.settledEl.attrs);
          if (stateKeysTruncated) {
            markTruncated(col, `interaction state keys capped at ${MAX_STATE_KEYS}`);
            addInteractionGap(gaps, "budget-truncated");
          }
          const unionAttrKeys = new Set([
            ...Object.keys(target.restEl.attrs),
            ...Object.keys(target.settledEl.attrs),
          ]);
          for (const key of unionAttrKeys) {
            const value = target.pseudo
              ? (target.settledEl.attrs[key] ?? "")
              : (target.restEl.attrs[key] ?? "");
            if (value !== undefined) restAttrs[key] = redactMotionText(value, MAX_VALUE);
          }
          for (const key of unionAttrKeys) {
            const value = target.settledEl.attrs[key] ?? "";
            if (value !== undefined) settledAttrs[key] = redactMotionText(value, MAX_VALUE);
          }
          states.push({ name: "rest", styles: restStateStyles, attrs: restAttrs, timestampMs: 0 });
          states.push({ name: action, styles: midStyles, attrs: midAttrs, timestampMs: midTimestamp });
          states.push({
            name: "settled",
            styles: settledStateStyles,
            attrs: settledAttrs,
            timestampMs: settledTimestamp,
          });

          returned = reversePerformed
            ? targetReturnedToRest(restSnap, finalSnap, target.settledEl.key, target.pseudo)
            : false;
          if (reversePerformed) {
            const reverseChange = sampleChangeInfo(
              reverseSampler.samples,
              target.settledEl.key,
              target.pseudo,
              target.changedProps,
              settledStyles,
            );
            const settledDiffersRest = target.changedProps.some(
              (p) => settledStyles[p] !== restStyles[p],
            );
            const reverseMotion =
              target.changedProps.length > 0 &&
              (reverseChange.firstChangeMs !== null || settledDiffersRest);
            if (reverseMotion) {
              const restMeta = targetMeta(target.restEl, target.pseudo);
              const settledMeta = targetMeta(target.settledEl, target.pseudo);
              const reverseCss =
                cssTransitionTiming(restMeta, target.changedProps) ??
                cssAnimationTiming(restMeta, settledMeta);
              const reverseSampledDuration =
                reverseChange.durationMs !== null && reverseChange.durationMs > 0
                  ? reverseChange.durationMs
                  : null;
              let reverseDuration: number | null =
                reverseCss?.durationMs ?? reverseSampledDuration;
              let reverseEasing: MotionEasingEvidence = emptyEasing();
              if (reverseCss?.easingRaw) {
                reverseEasing = normalizeEasingEvidence(reverseCss.easingRaw, "runtime-api");
              } else if (reverseSampledDuration !== null) {
                reverseEasing = fitEasingFromSampleFrames({
                  change: reverseChange,
                  pseudo: target.pseudo,
                  changedProps: target.changedProps,
                  restStyles: settledStyles,
                });
              }
              if (reverseDuration === null) {
                const change = sampleChangeInfo(
                  reverseSampler.samples,
                  target.settledEl.key,
                  target.pseudo,
                  target.changedProps,
                  settledStyles,
                );
                reverseDuration = change.durationMs;
              }
              reverseTiming = {
                durationMs: reverseDuration,
                delayMs: reverseCss?.delayMs ?? null,
                staggerMs: null,
                iterations: reverseCss?.iterations ?? null,
                direction: reverseCss?.direction ?? null,
                fill: reverseCss?.fill ?? null,
                easing: reverseEasing,
              };
              const reverseActuallyAnimated =
                reverseSampledDuration !== null ||
                (!!reverseCss &&
                  reverseCss.durationMs > 0 &&
                  (reverseChange.firstChangeMs !== null || settledDiffersRest));
              if (reverseActuallyAnimated && reverseDuration === null) {
                addInteractionGap(gaps, "unmeasured-duration");
              }
              if (reverseActuallyAnimated && reverseEasing.source === "unknown") {
                addInteractionGap(gaps, "unmeasured-easing");
              }
            }
            let leavingStyles = settledStateStyles;
            let leavingAttrsMap = target.settledEl.attrs;
            let leavingFrameT = 0;
            if (reverseSampler.samples.length > 0) {
              let chosen = reverseSampler.samples[0]!;
              if (
                reverseChange.firstChangeMs !== null &&
                reverseChange.lastChangeMs !== null
              ) {
                const midMs =
                  (reverseChange.firstChangeMs + reverseChange.lastChangeMs) / 2;
                let bestDistance = Infinity;
                for (const frame of reverseSampler.samples) {
                  const dist = Math.abs(frame.t - midMs);
                  if (dist < bestDistance) {
                    bestDistance = dist;
                    chosen = frame;
                  }
                }
              }
              leavingFrameT = chosen.t;
              const frameEl = chosen.els.find((e) => e.key === target.settledEl.key);
              if (frameEl) {
                leavingAttrsMap = frameEl.attrs;
                const frameStyles = target.pseudo
                  ? frameEl.pseudo?.[target.pseudo] ?? null
                  : frameEl.styles;
                if (frameStyles) {
                  leavingStyles = pickState(frameStyles);
                }
              }
            }
            const leavingTimestamp = Math.max(
              settledTimestamp,
              Math.min(reverseTimestamp - 1, settledTimestamp + Math.round(leavingFrameT)),
            );
            states.push({
              name: "leaving",
              styles: leavingStyles,
              attrs: redactAttrRecord(leavingAttrsMap),
              timestampMs: leavingTimestamp,
            });
            if (finalSnap) {
              const finalEl = finalSnap.find((el) => el.key === target.settledEl.key);
              if (finalEl) {
                states.push({
                  name: "reverse",
                  styles: pickState(targetStyles(finalEl, target.pseudo)),
                  attrs: redactAttrRecord(finalEl.attrs),
                  timestampMs: reverseTimestamp,
                });
                if (stateKeysTruncated) {
                  markTruncated(col, `interaction state keys capped at ${MAX_STATE_KEYS}`);
                  addInteractionGap(gaps, "budget-truncated");
                }
              }
            }
          }
        }

        const dedupeKey = [
          triggerSelector,
          action,
          targetSelector,
          target.pseudo ?? "",
        ].join("|");
        if (col.seenInteractions.has(dedupeKey)) continue;

        const interaction: MotionInteraction = {
          id: `micro-${interactions.length + 1}`,
          triggerSelector,
          action,
          targetSelector,
          ...(target.pseudo ? { pseudo: target.pseudo } : {}),
          ...(mechanism ? { mechanism } : {}),
          states,
          channels,
          timing: {
            ...timing,
            easing: timing.easing ?? emptyEasing(),
          },
          reverse: returned,
          ...(reverseTiming ? { reverseTiming } : {}),
          provenance,
          confidence,
          gaps,
        };
        const equivalentIndex = interactions.findIndex(
          (other) =>
            other.triggerSelector === triggerSelector &&
            other.targetSelector === targetSelector &&
            (other.pseudo ?? "") === (target.pseudo ?? "") &&
            ((other.action === "click" && action === "toggle") ||
              (other.action === "toggle" && action === "click") ||
              (other.action === "active" && action === "press") ||
              (other.action === "press" && action === "active")) &&
            interactionsEquivalent(other, interaction),
        );
        if (equivalentIndex !== -1) {
          const other = interactions[equivalentIndex]!;
          const preferNew =
            (other.action === "toggle" && action === "click") ||
            (other.action === "press" && action === "active");
          if (preferNew) {
            interactions[equivalentIndex] = { ...interaction, id: other.id };
            col.seenInteractions.add(dedupeKey);
          }
          continue;
        }

        col.seenInteractions.add(dedupeKey);
        interactions.push(interaction);
        addedCount++;
        for (const g of gaps) col.gaps.add(g);
      } catch {
        col.gaps.add("interaction-unreachable");
        addLimitation(col, `interaction build failed on ${triggerSelector}`);
      }
    }
    if (viewTransition) {
      try {
        // A live view-transition pseudo tree can swallow pointer input for the
        // next candidate; give it time to settle before probing onward.
        await evalSafe(page.waitForTimeout(500), "vt-settle");
      } catch {}
    }
    return addedCount;
  } finally {
    try {
      await pointerRelease();
    } catch {}
    if (samplerStarted) {
      try {
        await finishSampler();
      } catch {}
    }
  }
}

export async function captureMicroInteractions(
  url: string,
  opts?: MicroCaptureOptions,
): Promise<MicroCaptureResult> {
  const col = makeCollector();
  let interactions: MotionInteraction[] = [];
  try {
    const result = await captureMicroInteractionsInternal(url, opts, col);
    interactions = result.interactions;
  } catch (err) {
    col.gaps.add("interaction-unreachable");
    col.truncated = true;
    addLimitation(col, `micro interaction capture failed (${errorClass(err)})`);
  }
  let finalInteractions = interactions.slice(0, MICRO_LIMITS.maxInteractions);
  if (interactions.length > finalInteractions.length) {
    markTruncated(col, `micro interactions capped at ${MICRO_LIMITS.maxInteractions}`);
  }
  // Cap serialized payload at 2M chars by dropping trailing interactions.
  const serialized = (list: MotionInteraction[]): number => {
    try {
      return JSON.stringify(list).length;
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  };
  while (
    finalInteractions.length > 0 &&
    serialized(finalInteractions) > MOTION_EVIDENCE_LIMITS.maxPayloadChars
  ) {
    finalInteractions = finalInteractions.slice(0, -1);
    markTruncated(
      col,
      `micro interaction payload capped at ${MOTION_EVIDENCE_LIMITS.maxPayloadChars} chars`,
    );
  }
  return {
    interactions: finalInteractions,
    gaps: Array.from(col.gaps),
    truncated: col.truncated,
    limitations: col.limitations.slice(0, MAX_LIMITATIONS),
  };
}
