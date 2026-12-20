import {
  MOTION_EVIDENCE_LIMITS,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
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

function findTriggerPseudo(part: string): TriggerPseudoHit | null {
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
      return { index: i, length: 14, action: "focus-visible" };
    }
    if (lower.startsWith(":hover") && isPseudoNameBoundary(part, i + 6)) {
      return { index: i, length: 6, action: "hover" };
    }
    if (lower.startsWith(":focus") && isPseudoNameBoundary(part, i + 6)) {
      return { index: i, length: 6, action: "focus-visible" };
    }
    if (lower.startsWith(":active") && isPseudoNameBoundary(part, i + 7)) {
      return { index: i, length: 7, action: "active" };
    }
  }
  return null;
}

function triggerFromSelectorPart(part: string): { triggerSelector: string; action: MicroAction } | null {
  const hit = findTriggerPseudo(part);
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
  return { triggerSelector: trigger, action: hit.action };
}

export function extractInteractionCandidates(
  rules: string[],
): { triggerSelector: string; actions: MicroAction[] }[] {
  const out: { triggerSelector: string; actions: MicroAction[] }[] = [];
  const byTrigger = new Map<string, { triggerSelector: string; actions: MicroAction[] }>();
  if (!Array.isArray(rules)) return out;
  const scanLimit = Math.min(rules.length, 800);
  for (let r = 0; r < scanLimit; r++) {
    const raw = rules[r];
    if (typeof raw !== "string") continue;
    const parts = splitSelectorList(raw);
    for (const part of parts) {
      const hit = triggerFromSelectorPart(part);
      if (!hit) continue;
      const triggerSelector = redactMotionLabel(hit.triggerSelector, MAX_SELECTOR);
      if (!triggerSelector) continue;
      let entry = byTrigger.get(triggerSelector);
      if (!entry) {
        if (out.length >= MICRO_LIMITS.maxCandidates) continue;
        entry = { triggerSelector, actions: [] };
        byTrigger.set(triggerSelector, entry);
        out.push(entry);
      }
      if (entry.actions.indexOf(hit.action) === -1) entry.actions.push(hit.action);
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
  rules: string[];
  skippedSheets: number;
  candidates: { triggerSelector: string; action: string; index: number }[];
  truncated: boolean;
  viewTransitionSupported: boolean;
} {
  const g = globalThis as any;
  const doc = g.document;
  const out = {
    rules: [] as string[],
    skippedSheets: 0,
    candidates: [] as { triggerSelector: string; action: string; index: number }[],
    truncated: false,
    viewTransitionSupported: false,
  };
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
  function scrub(value: any, max: number): string {
    let s = "";
    try {
      s = String(value == null ? "" : value);
      s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]*@/gi, "$1");
      s = s.replace(/(https?:\/\/[^\s"'`]+)[?#][^\s"'`]*/gi, "$1");
      s = s.replace(
        /url\(\s*(['"]?)([^)'\"]*)\1\s*\)/gi,
        function (_m: string, q: string, inner: string) {
          let v = String(inner || "").trim();
          v = v.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]*@/gi, "$1");
          v = v.replace(/(https?:\/\/[^\s"'`]+)[?#][^\s"'`]*/gi, "$1");
          return "url(" + (q || "") + v + (q || "") + ")";
        },
      );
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
  function findPseudo(
    part: string,
  ): { index: number; length: number; action: string } | null {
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
        return { index: i, length: 14, action: "focus-visible" };
      }
      if (lower.indexOf(":hover") === 0 && boundary(part, i + 6)) {
        return { index: i, length: 6, action: "hover" };
      }
      if (lower.indexOf(":focus") === 0 && boundary(part, i + 6)) {
        return { index: i, length: 6, action: "focus-visible" };
      }
      if (lower.indexOf(":active") === 0 && boundary(part, i + 7)) {
        return { index: i, length: 7, action: "active" };
      }
    }
    return null;
  }
  function triggerFor(part: string): { triggerSelector: string; action: string } | null {
    const hit = findPseudo(part);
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
    return { triggerSelector: trig, action: hit.action };
  }

  // Bounded CSSOM walk (<=200 sheets, <=800 rules/level, <=400 selector parts).
  const rawRules: string[] = [];
  function collect(ruleList: any): void {
    let arr: any[] = [];
    try {
      arr = Array.from(ruleList ?? []).slice(0, 800);
    } catch {
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      if (rawRules.length >= 400) {
        out.truncated = true;
        return;
      }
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
                out.rules.push(scrub(parts[p], 200));
                if (out.rules.length >= 400) {
                  out.truncated = true;
                  return;
                }
              }
            }
          }
        }
        if (r && r.cssRules && r.cssRules.length) collect(r.cssRules);
        if (rawRules.length >= 400) {
          out.truncated = true;
          return;
        }
      } catch {
        // one hostile rule must not end the walk
      }
    }
  }
  let sheets: any[] = [];
  try {
    sheets = Array.from(doc.styleSheets ?? []).slice(0, 200);
  } catch {
    sheets = [];
  }
  for (let s = 0; s < sheets.length; s++) {
    try {
      collect(sheets[s].cssRules);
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
    if (out.candidates.length >= maxCandidates) return false;
    if (hasCandidate(el, action)) return false;
    const index = labelElement(el);
    out.candidates.push({
      triggerSelector: scrub(triggerSelector, 200) || ("el-" + index),
      action: action,
      index: index,
    });
    return true;
  }
  function describeElement(el: any): string {
    const tag = tagOf(el) || "*";
    const id = attr(el, "id");
    if (id) return "#" + scrub(id, 80);
    const cls = attr(el, "class");
    if (cls) {
      const parts = cls.trim().split(/\s+/);
      if (parts[0]) return tag + "." + scrub(parts[0], 80);
    }
    const flags = ["data-motion-pointer", "data-magnetic", "data-ripple", "aria-expanded", "data-state"];
    for (let i = 0; i < flags.length; i++) {
      if (attr(el, flags[i]) !== null) return tag + "[" + flags[i] + "]";
    }
    return tag;
  }

  // Rule-derived trigger/action entries (dedupe, deterministic CSSOM order).
  const ruleEntries: { triggerSelector: string; action: string }[] = [];
  try {
    for (let r = 0; r < rawRules.length && ruleEntries.length < 120; r++) {
      const hit = triggerFor(rawRules[r]);
      if (!hit || !allows(hit.action)) continue;
      let dup = false;
      for (let i = 0; i < ruleEntries.length; i++) {
        if (
          ruleEntries[i].triggerSelector === hit.triggerSelector &&
          ruleEntries[i].action === hit.action
        ) {
          dup = true;
          break;
        }
      }
      if (!dup) ruleEntries.push({ triggerSelector: hit.triggerSelector, action: hit.action });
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

  // Phase B: interactive element candidates, round-robin across elements.
  const interactiveSelectors = [
    "button",
    "a[href]",
    'input:not([type="password"])',
    "select",
    "textarea",
    "summary",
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
  for (let s = 0; s < interactiveSelectors.length && interactiveEls.length < 32; s++) {
    let nodes: any = null;
    try {
      nodes = doc.querySelectorAll(interactiveSelectors[s]);
    } catch {
      nodes = null;
    }
    if (!nodes) continue;
    const len = Math.min(Number(nodes.length) || 0, 80);
    for (let n = 0; n < len && interactiveScanned < 160 && interactiveEls.length < 32; n++) {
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
      if (clickable) addAction("click");
      if (toggleCapable) addAction("toggle");
      addAction("hover");
      if (focusable) addAction("focus-visible");
      if (actions.length === 0) continue;
      interactiveEls.push(el);
      interactiveActions.push(actions);
    }
  }
  const interactivePos: number[] = [];
  for (let i = 0; i < interactiveEls.length; i++) interactivePos.push(0);
  let moreInteractive = interactiveEls.length > 0;
  while (moreInteractive && out.candidates.length < maxCandidates) {
    moreInteractive = false;
    for (let e = 0; e < interactiveEls.length; e++) {
      if (out.candidates.length >= maxCandidates) break;
      const el = interactiveEls[e];
      const actions = interactiveActions[e];
      let added = false;
      while (interactivePos[e] < actions.length && !added && out.candidates.length < maxCandidates) {
        const action = actions[interactivePos[e]];
        interactivePos[e]++;
        if (hasCandidate(el, action)) continue;
        if (addCandidate(el, describeElement(el), action)) added = true;
      }
      if (interactivePos[e] < actions.length) moreInteractive = true;
    }
  }
  if (out.candidates.length >= maxCandidates) {
    let hadMore = false;
    for (let p = 0; p < rulePools.length; p++) {
      const len = typeof rulePools[p].pool.length === "number" ? rulePools[p].pool.length : 0;
      if (rulePos[p] < len) hadMore = true;
    }
    for (let e = 0; e < interactiveEls.length; e++) {
      if (interactivePos[e] < interactiveActions[e].length) hadMore = true;
    }
    if (hadMore) out.truncated = true;
  }
  return out;
};

export const MICRO_SNAPSHOT_SNIPPET = function (arg: {
  index: number;
  maxDescendants?: number;
}): any[] | null {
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
      s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]*@/gi, "$1");
      s = s.replace(/(https?:\/\/[^\s"'`]+)[?#][^\s"'`]*/gi, "$1");
      s = s.replace(
        /url\(\s*(['"]?)([^)'\"]*)\1\s*\)/gi,
        function (_m: string, q: string, inner: string) {
          let v = String(inner || "").trim();
          v = v.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]*@/gi, "$1");
          v = v.replace(/(https?:\/\/[^\s"'`]+)[?#][^\s"'`]*/gi, "$1");
          return "url(" + (q || "") + v + (q || "") + ")";
        },
      );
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
  function selectorFor(el: any, index: number): string {
    const tag = String(el.tagName || "*").toLowerCase().slice(0, 24) || "*";
    let out = tag;
    try {
      const id = el.id ? String(el.id) : "";
      if (id) out += "#" + scrub(id, 60);
      else if (typeof el.getAttribute === "function") {
        const cls = el.getAttribute("class");
        if (cls) {
          const parts = String(cls).trim().split(/\s+/);
          if (parts[0]) out += "." + scrub(parts[0], 60);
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
    const elements: any[] = [trigger];
    let nodes: any = null;
    try {
      if (typeof trigger.getElementsByTagName === "function") nodes = trigger.getElementsByTagName("*");
      else if (typeof trigger.querySelectorAll === "function") nodes = trigger.querySelectorAll("*");
    } catch {
      nodes = null;
    }
    if (nodes) {
      const len = Math.min(Number(nodes.length) || 0, MAX_SCAN);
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
    }
    const out: any[] = [];
    for (let i = 0; i < elements.length; i++) {
      try {
        const el = elements[i];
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
          path: selPath(el),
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
    return out.length > 0 ? out : null;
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
      s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s@]*@/gi, "$1");
      s = s.replace(/(https?:\/\/[^\s"'`]+)[?#][^\s"'`]*/gi, "$1");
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
        payload = {
          samples: Array.isArray(state.samples) ? state.samples : [],
          elapsedMs: Math.max(0, Math.round(perfNow() - Number(state.start || started))),
          truncated: !!state.truncated,
          stopReason: String(state.stopReason || "stable"),
          count: Array.isArray(state.samples) ? state.samples.length : 0,
        };
      } catch {
        payload = { samples: [], elapsedMs: 0, truncated: true, stopReason: "error", count: 0 };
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
  path: string;
  tag: string;
  styles: Record<string, string>;
  attrs: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
  hidden: boolean;
  meta: SnapMeta;
  pseudo: { "::before": SnapStyleTarget; "::after": SnapStyleTarget };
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
}

interface DiscoveryCandidate {
  triggerSelector: string;
  action: MicroAction;
  index: number;
}

interface DiscoveryData {
  rules: string[];
  skippedSheets: number;
  candidates: DiscoveryCandidate[];
  truncated: boolean;
  viewTransitionSupported: boolean;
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

function sanitizeSnapshot(raw: unknown, maxDescendants: number): SnapElement[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SnapElement[] = [];
  const limit = Math.max(1, Math.min(MICRO_LIMITS.maxDescendants, maxDescendants) + 1);
  for (let i = 0; i < raw.length && out.length < limit; i++) {
    try {
      const row = asRecord(raw[i]);
      if (!row) continue;
      const keyRaw = safeText(row.key).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
      const key = keyRaw || "k" + i;
      const selector = redactMotionLabel(safeText(row.selector), MAX_LABEL) || "*";
      const label = redactMotionLabel(safeText(row.label), MAX_LABEL) || selector;
      const path = redactMotionLabel(safeText(row.path), MAX_SELECTOR);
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
  return out.length > 0 ? out : null;
}

function sanitizeDiscovery(raw: unknown, maxCandidates: number): DiscoveryData {
  const out: DiscoveryData = {
    rules: [],
    skippedSheets: 0,
    candidates: [],
    truncated: false,
    viewTransitionSupported: false,
  };
  const record = asRecord(raw);
  if (!record) return out;
  out.skippedSheets = Math.max(0, Math.floor(safeNumber(record.skippedSheets)));
  out.truncated = record.truncated === true;
  out.viewTransitionSupported = record.viewTransitionSupported === true;
  if (Array.isArray(record.rules)) {
    for (let i = 0; i < record.rules.length && out.rules.length < 400; i++) {
      try {
        if (typeof record.rules[i] === "string") out.rules.push(record.rules[i] as string);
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
        const triggerSelector = redactMotionLabel(safeText(row.triggerSelector), MAX_SELECTOR);
        if (!triggerSelector) continue;
        const index = Math.max(0, Math.min(255, Math.floor(safeNumber(row.index))));
        out.candidates.push({ triggerSelector, action: actionRaw as MicroAction, index });
      } catch {}
    }
  }
  return out;
}

function sanitizeSampler(raw: unknown): SamplerData {
  const out: SamplerData = { samples: [], elapsedMs: 0, truncated: false, stopReason: "" };
  const record = asRecord(raw);
  if (!record) return out;
  out.elapsedMs = Math.max(0, safeNumber(record.elapsedMs));
  out.truncated = record.truncated === true;
  out.stopReason = safeText(record.stopReason).slice(0, 60);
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
  }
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

function parseCssTimeList(raw: string): number[] {
  const out: number[] = [];
  if (!raw) return out;
  for (const part of raw.split(",")) {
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
  if (!raw) return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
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

function cssAnimationTiming(meta: SnapMeta): CssTimingInfo | null {
  const names = parseCssStringList(meta.animationName).filter(
    (name) => name && name.toLowerCase() !== "none",
  );
  if (names.length === 0) return null;
  const durations = parseCssTimeList(meta.animationDuration);
  if (durations.length === 0) return null;
  const easings = parseCssStringList(meta.animationTimingFunction);
  const delays = parseCssTimeList(meta.transitionDelay);
  const iterRaw = parseCssStringList(meta.animationIterationCount);
  const directions = parseCssStringList(meta.animationDirection);
  const fills = parseCssStringList(meta.animationFillMode);
  let best: CssTimingInfo | null = null;
  for (let i = 0; i < durations.length; i++) {
    const dur = durations[i]!;
    if (!(dur > 0)) continue;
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

function changedPropsBetween(
  before: Record<string, string>,
  after: Record<string, string>,
  pseudo: boolean,
): string[] {
  const out: string[] = [];
  const list = pseudo ? WATCH_PROPS_ALL : MICRO_WATCH_PROPS;
  for (const prop of list) {
    const hasA = Object.prototype.hasOwnProperty.call(before, prop);
    const hasB = Object.prototype.hasOwnProperty.call(after, prop);
    if (!hasA && !hasB) continue;
    if (before[prop] !== after[prop]) out.push(prop);
  }
  return out;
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
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const prop of props) {
    if (count >= MAX_STATE_KEYS) break;
    if (!Object.prototype.hasOwnProperty.call(styles, prop)) continue;
    out[prop] = redactMotionStyle(styles[prop], MAX_VALUE);
    count++;
  }
  return out;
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

function buildStringChannel(
  prop: string,
  series: Array<{ t: number; value: string }>,
  restValue: string | undefined,
  settledValue: string | undefined,
): MotionPropertyChannel | null {
  const points: Array<{ t: number; value: string }> = [];
  if (restValue !== undefined) points.push({ t: 0, value: restValue });
  for (const p of series) points.push(p);
  if (settledValue !== undefined) points.push({ t: 1, value: settledValue });
  let firstT = Infinity;
  let lastT = -Infinity;
  for (const p of points) {
    if (p.t < firstT) firstT = p.t;
    if (p.t > lastT) lastT = p.t;
  }
  if (!Number.isFinite(firstT) || !Number.isFinite(lastT)) return null;
  const span = lastT - firstT;
  const keyframes: { offset: number; value: string }[] = [];
  for (const p of points) {
    const offset = span > 0 ? Math.min(1, Math.max(0, (p.t - firstT) / span)) : 0;
    const value = redactMotionStyle(p.value, MAX_VALUE);
    const prev = keyframes[keyframes.length - 1];
    if (prev && prev.value === value) {
      prev.offset = offset;
      continue;
    }
    if (keyframes.length >= MAX_KEYFRAMES) continue;
    keyframes.push({ offset: Math.round(offset * 10000) / 10000, value });
  }
  if (keyframes.length < 2) return null;
  const first = keyframes[0]!;
  const last = keyframes[keyframes.length - 1]!;
  if (keyframes.length === 2 && first.value === last.value) return null;
  keyframes[0] = { offset: 0, value: first.value };
  keyframes[keyframes.length - 1] = { offset: 1, value: last.value };
  return {
    property: prop,
    keyframes,
    provenance: "observed-time-series",
    confidence: 0.75,
    gaps: [],
  };
}

function buildNumericChannel(
  prop: string,
  samples: NumericSample[],
): MotionPropertyChannel | null {
  if (samples.length < 2) return null;
  const simplified = simplifyChannelSamples(samples, { maxKeyframes: MAX_KEYFRAMES });
  if (simplified.keyframes.length < 2) return null;
  const first = simplified.keyframes[0]!;
  const last = simplified.keyframes[simplified.keyframes.length - 1]!;
  if (simplified.keyframes.length === 2 && first.value === last.value) return null;
  const gaps: MotionGapCode[] = simplified.truncated ? ["budget-truncated"] : [];
  return {
    property: prop,
    keyframes: simplified.keyframes,
    provenance: "observed-time-series",
    confidence: 0.8,
    gaps,
  };
}

function buildChannels(args: {
  restEl: SnapElement;
  settledEl: SnapElement;
  targetKey: string;
  pseudo?: "::before" | "::after";
  changedProps: string[];
  samples: SampleFrame[];
  waapiRows?: RawWaapiRecord[];
}): { channels: MotionPropertyChannel[]; gaps: MotionGapCode[]; truncated: boolean } {
  const channels: MotionPropertyChannel[] = [];
  const gaps: MotionGapCode[] = [];
  let truncated = false;
  const restStyles = targetStyles(args.restEl, args.pseudo);
  const settledStyles = targetStyles(args.settledEl, args.pseudo);
  const props = args.changedProps;
  for (const prop of props) {
    if (channels.length >= MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack) {
      truncated = true;
      if (!gaps.includes("budget-truncated")) gaps.push("budget-truncated");
      break;
    }
    try {
      if (prop === "transform") {
        const scalarKeys = new Map<string, NumericSample[]>();
        const order: string[] = [];
        const rawSeries: Array<{ t: number; value: string }> = [];
        for (const frame of args.samples) {
          const styles = sampleStylesFor(frame, args.targetKey, args.pseudo);
          if (!styles) continue;
          const value = styles.transform;
          if (typeof value !== "string") continue;
          rawSeries.push({ t: frame.t, value });
          const decomposed = decomposeTransformChannels(value);
          if (decomposed) {
            const keys = Object.keys(decomposed);
            const numeric = keys.every((k) => typeof decomposed[k] === "number");
            if (numeric && keys.length > 0) {
              for (const key of keys) {
                if (!scalarKeys.has(key)) {
                  scalarKeys.set(key, []);
                  order.push(key);
                }
                scalarKeys.get(key)!.push({ offset: frame.t, value: decomposed[key] as number });
              }
              continue;
            }
            const raw = typeof decomposed.transform === "string" ? decomposed.transform : value;
            if (!scalarKeys.has("transform")) {
              scalarKeys.set("transform", []);
              order.push("transform");
            }
            const n = parseNumeric(raw);
            if (n !== null) scalarKeys.get("transform")!.push({ offset: frame.t, value: n });
          }
        }
        let made = false;
        const restDecomposed = decomposeTransformChannels(restStyles.transform ?? "");
        const settledDecomposed = decomposeTransformChannels(settledStyles.transform ?? "");
        if (restDecomposed && settledDecomposed) {
          const restNumeric = Object.keys(restDecomposed).every(
            (k) => typeof restDecomposed[k] === "number",
          );
          const settledNumeric = Object.keys(settledDecomposed).every(
            (k) => typeof settledDecomposed[k] === "number",
          );
          if (restNumeric && settledNumeric) {
            const keys = new Set([
              ...Object.keys(restDecomposed),
              ...Object.keys(settledDecomposed),
            ]);
            for (const key of keys) {
              const series = scalarKeys.get(key) ?? [];
              const numericSamples: NumericSample[] = [];
              for (const s of series) numericSamples.push({ offset: s.offset, value: s.value });
              if (numericSamples.length < 2) {
                const rv = Number(restDecomposed[key] ?? 0);
                const sv = Number(settledDecomposed[key] ?? 0);
                if (Number.isFinite(rv) && Number.isFinite(sv) && rv !== sv) {
                  numericSamples.push({ offset: 0, value: rv });
                  numericSamples.push({ offset: 1, value: sv });
                }
              }
              if (numericSamples.length < 2) continue;
              const minT = Math.min(...numericSamples.map((s) => s.offset));
              const maxT = Math.max(...numericSamples.map((s) => s.offset));
              const span = maxT - minT;
              const normalized = numericSamples.map((s) => ({
                offset: span > 0 ? (s.offset - minT) / span : 0,
                value: s.value,
              }));
              // Include explicit endpoints if the sampler did not cover them.
              const has0 = normalized.some((s) => s.offset === 0);
              const has1 = normalized.some((s) => s.offset === 1);
              if (!has0) normalized.unshift({ offset: 0, value: Number(restDecomposed[key] ?? series[0]?.value ?? 0) });
              if (!has1) normalized.push({ offset: 1, value: Number(settledDecomposed[key] ?? series[series.length - 1]?.value ?? 0) });
              const channel = buildNumericChannel(key, normalized);
              if (channel) {
                channels.push(channel);
                made = true;
              }
            }
          }
        }
        if (!made) {
          const channel = buildStringChannel(
            "transform",
            rawSeries,
            restStyles.transform,
            settledStyles.transform,
          );
          if (channel) channels.push(channel);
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
        const numeric: NumericSample[] = [];
        for (const s of seriesValues) {
          const n = parseNumeric(s.value);
          if (n !== null) numeric.push({ offset: s.t, value: n });
        }
        if (numeric.length < 2) {
          const rv = parseNumeric(restStyles[prop]);
          const sv = parseNumeric(settledStyles[prop]);
          if (rv !== null && sv !== null && rv !== sv) {
            numeric.push({ offset: 0, value: rv });
            numeric.push({ offset: 1, value: sv });
          }
        }
        if (numeric.length >= 2) {
          const minT = Math.min(...numeric.map((s) => s.offset));
          const maxT = Math.max(...numeric.map((s) => s.offset));
          const span = maxT - minT;
          const normalized = numeric.map((s) => ({
            offset: span > 0 ? (s.offset - minT) / span : 0,
            value: s.value,
          }));
          const rv = parseNumeric(restStyles[prop]);
          const sv = parseNumeric(settledStyles[prop]);
          if (rv !== null && !normalized.some((s) => s.offset === 0)) {
            normalized.unshift({ offset: 0, value: rv });
          }
          if (sv !== null && !normalized.some((s) => s.offset === 1)) {
            normalized.push({ offset: 1, value: sv });
          }
          const channel = buildNumericChannel(prop, normalized);
          if (channel) {
            channels.push(channel);
            continue;
          }
        }
      }
      const channel = buildStringChannel(prop, seriesValues, restStyles[prop], settledStyles[prop]);
      if (channel) channels.push(channel);
    } catch {}
  }
  if (channels.length === 0 && args.waapiRows && args.waapiRows.length > 0) {
    for (const row of args.waapiRows) {
      for (const kf of row.keyframes) {
        for (const prop of Object.keys(kf.props)) {
          if (channels.length >= MOTION_EVIDENCE_LIMITS.maxChannelsPerTrack) break;
          if (!SAFE_STYLE_KEY_RE.test(prop)) continue;
          const keyframes: { offset: number; value: string | number }[] = [];
          for (const f of row.keyframes) {
            const rawValue = f.props[prop];
            if (rawValue === undefined) continue;
            const numeric = parseNumeric(rawValue);
            const allNumeric = row.keyframes.every((x) =>
              x.props[prop] === undefined ? true : parseNumeric(x.props[prop]) !== null,
            );
            keyframes.push({
              offset: Math.min(1, Math.max(0, f.offset)),
              value: allNumeric && numeric !== null ? numeric : redactMotionStyle(rawValue, MAX_VALUE),
            });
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
    }
  }
  return { channels, gaps, truncated };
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
}

function findGsapMatch(
  rows: RawGsapTrigger[] | undefined,
  el: SnapElement,
  sourceSelector: string,
): GsapMatch | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  for (const row of rows) {
    try {
      const rowMatches = selectorMatchesTarget(row.selector, el, sourceSelector);
      let matchedChild: RawGsapTrigger["children"][number] | null = null;
      for (const child of row.children) {
        if (selectorMatchesTarget(child.selector, el, sourceSelector)) {
          matchedChild = child;
          break;
        }
      }
      if (!matchedChild && rowMatches && row.children.length > 0) matchedChild = row.children[0]!;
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
      };
    } catch {}
  }
  return null;
}

function findWaapiMatches(
  rows: RawWaapiRecord[] | undefined,
  el: SnapElement,
  pseudo?: "::before" | "::after",
): RawWaapiRecord[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const out: RawWaapiRecord[] = [];
  for (const row of rows) {
    try {
      if (row.selector !== el.path && row.selector !== el.selector) continue;
      if (pseudo) {
        if (row.pseudoElement && row.pseudoElement !== pseudo) continue;
      } else if (row.pseudoElement) {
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
): CdpAnimationEvent | null {
  if (!Array.isArray(events) || events.length === 0) return null;
  let best: CdpAnimationEvent | null = null;
  for (const ev of events) {
    try {
      if (!ev || !ev.targetSelector) continue;
      if (ev.targetSelector !== el.path && ev.targetSelector !== el.selector) continue;
      if (!best) best = ev;
      else if (best.durationMs === null && ev.durationMs !== null) best = ev;
    } catch {}
  }
  return best;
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
  key: string;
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
  isTrigger: boolean;
  action: MicroAction;
  viewTransition: boolean;
}): ResolvedMotion {
  const timing = emptyTiming();
  const gaps: MotionGapCode[] = [];
  const meta = targetMeta(args.settledEl, args.pseudo);
  const cssTransition = cssTransitionTiming(meta, args.changedProps);
  const cssAnimation = cssAnimationTiming(meta);
  let cssInfo: CssTimingInfo | null = cssTransition;
  if (!cssInfo && cssAnimation) cssInfo = cssAnimation;
  if (cssInfo && cssTransition && cssAnimation && cssAnimation.durationMs > cssTransition.durationMs) {
    cssInfo = cssAnimation;
  }

  const gsap = findGsapMatch(args.runtime?.gsap, args.settledEl, args.sourceSelector);
  const waapiRows = findWaapiMatches(args.runtime?.waapi, args.settledEl, args.pseudo);
  const cdpEvent = matchCdpEvent(args.cdpEvents, args.settledEl);

  if (gsap) {
    timing.durationMs = gsap.durationMs;
    timing.staggerMs = gsap.staggerMs;
    timing.easing = gsap.ease
      ? normalizeEasingEvidence(gsap.ease, "gsap-registry")
      : emptyEasing();
    if (timing.durationMs === null && args.changedProps.length > 0) gaps.push("unmeasured-duration");
    if (timing.easing.source === "unknown" && args.changedProps.length > 0) gaps.push("unmeasured-easing");
    return {
      mechanism: "gsap-tween",
      timing,
      provenance: "gsap-registry",
      confidence: 0.95,
      gaps,
      waapiRows,
    };
  }

  if (waapiRows.length > 0) {
    const row = waapiRows[0]!;
    timing.durationMs = row.timing.durationMs;
    timing.delayMs = row.timing.delayMs;
    timing.iterations = row.timing.iterations;
    timing.direction = row.timing.direction;
    timing.fill = row.timing.fill;
    timing.easing = row.timing.easing
      ? normalizeEasingEvidence(row.timing.easing, "runtime-api")
      : emptyEasing();
    if (timing.durationMs === null && args.changedProps.length > 0) gaps.push("unmeasured-duration");
    if (timing.easing.source === "unknown" && args.changedProps.length > 0) gaps.push("unmeasured-easing");
    return {
      mechanism: "waapi",
      timing,
      provenance: "runtime-api",
      confidence: 0.95,
      gaps,
      waapiRows,
    };
  }

  if (args.viewTransition) {
    gaps.push("unsupported-css");
    return {
      mechanism: "view-transition",
      timing,
      provenance: "runtime-api",
      confidence: 0.9,
      gaps,
      waapiRows,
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
        cdpEvent.durationMs !== null ? cdpEvent.durationMs : (cssInfo?.durationMs ?? null);
      timing.delayMs = cssInfo?.delayMs ?? null;
      timing.iterations = cssInfo?.iterations ?? null;
      timing.direction = cssInfo?.direction ?? null;
      timing.fill = cssInfo?.fill ?? null;
      const easingRaw = cdpEvent.easing ?? cssInfo?.easingRaw ?? null;
      timing.easing = easingRaw
        ? normalizeEasingEvidence(easingRaw, "cdp")
        : emptyEasing();
      if (timing.durationMs === null && args.changedProps.length > 0) gaps.push("unmeasured-duration");
      if (timing.easing.source === "unknown" && args.changedProps.length > 0) gaps.push("unmeasured-easing");
      return {
        mechanism,
        timing,
        provenance: "cdp",
        confidence: 0.9,
        gaps,
        waapiRows,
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
    if (timing.easing.source === "unknown" && args.changedProps.length > 0) gaps.push("unmeasured-easing");
    return {
      mechanism: cssInfo.mechanism,
      timing,
      provenance: "runtime-api",
      confidence: 0.9,
      gaps,
      waapiRows,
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
        key: args.settledEl.key,
        pseudo: args.pseudo,
        changedProps: args.changedProps,
        restStyles: args.restStyles,
      });
      timing.easing = easing;
      if (timing.easing.source === "unknown") gaps.push("unmeasured-easing");
      return {
        mechanism: "js-raf",
        timing,
        provenance: "observed-time-series",
        confidence: timing.easing.source === "fitted" ? 0.75 : 0.65,
        gaps,
        waapiRows,
      };
    }
    gaps.push("unmeasured-duration");
    gaps.push("unmeasured-easing");
    return {
      timing,
      provenance: "observed-time-series",
      confidence: 0.65,
      gaps,
      waapiRows,
    };
  }

  return {
    timing,
    provenance: "observed-time-series",
    confidence: 0.8,
    gaps,
    waapiRows,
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
}

function makeCollector(): Collector {
  return { gaps: new Set<MotionGapCode>(), limitations: [], truncated: false };
}

function addLimitation(col: Collector, message: string): void {
  const clean = redactMotionText(message, MAX_FREE_TEXT).trim();
  if (!clean) return;
  if (col.limitations.includes(clean)) return;
  if (col.limitations.length >= MAX_LIMITATIONS) {
    if (!col.truncated) {
      col.truncated = true;
      col.gaps.add("budget-truncated");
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

async function performAction(args: {
  page: any;
  locator: any;
  action: MicroAction;
  timeout: number;
  rect: { x: number; y: number; width: number; height: number };
}): Promise<void> {
  const { page, locator, action, timeout, rect } = args;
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
    return;
  }
  if (action === "click" || action === "toggle") {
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
  rect: { x: number; y: number; width: number; height: number };
  index: number;
}): Promise<void> {
  const { page, locator, action, timeout, index } = args;
  if (action === "hover" || action === "pointer-path") {
    await page.mouse.move(0, 0);
    return;
  }
  if (action === "focus-visible") {
    try {
      await locator.blur({ timeout });
    } catch {
      await page.evaluate(function (selector: string) {
        const g = globalThis as any;
        const doc = g.document;
        try {
          const el = doc.querySelector(selector);
          if (el && typeof el.blur === "function") el.blur();
        } catch {}
      }, "[data-__midx='" + index + "']");
    }
    return;
  }
  if (action === "active" || action === "press") {
    try {
      await page.mouse.move(0, 0);
    } catch {}
    try {
      await page.mouse.up();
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

interface TargetChange {
  restEl: SnapElement;
  settledEl: SnapElement;
  pseudo?: "::before" | "::after";
  changedProps: string[];
  changedAttrs: Record<string, string>;
  isTrigger: boolean;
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

  try {
    const loader = opts?.loader ?? (() => import("playwright" as string));
    const loaded = await loader();
    const chrome = loaded?.chromium ?? loaded?.default?.chromium;
    if (!chrome) throw new Error("playwright chromium unavailable");
    browser = await chrome.launch(
      opts?.proxyServer
        ? { proxy: { server: opts.proxyServer, bypass: "<-loopback>" } }
        : {},
    );
    try {
      const { width, height, ...contextOpts } = resolveViewport(opts?.viewport ?? "desktop");
      hasTouch = !!contextOpts.hasTouch;
      page = await browser.newPage({
        viewport: { width, height },
        ...contextOpts,
        ...(opts?.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
      });
      await installSnippetShims(page);
      try {
        session = await installMotionRecorder(page, { cdp: true });
      } catch (err) {
        session = null;
        addLimitation(
          col,
          "motion recorder unavailable: " + (err instanceof Error ? err.message : String(err)),
        );
      }
      await page.goto(url, {
        waitUntil: opts?.waitStrategy ?? "networkidle",
        timeout: opts?.timeoutMs ?? 45_000,
      });
      await page.waitForTimeout(1500);

      if (requestedActions !== undefined && requestedActions.length === 0) {
        return { interactions, candidateCount: 0, hasTouch };
      }

      const rawDiscovery = await page.evaluate(MICRO_DISCOVERY_SNIPPET, {
        ...(requestedActions !== undefined ? { actions: requestedActions } : {}),
        maxCandidates,
      });
      const discovery = sanitizeDiscovery(rawDiscovery, maxCandidates);
      if (discovery.skippedSheets > 0) {
        addLimitation(col, `skipped ${discovery.skippedSheets} cross-origin stylesheet(s)`);
      }
      if (discovery.truncated) {
        markTruncated(col, `micro interaction candidates capped at ${maxCandidates}`);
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
          });
          if (added >= 0 && interactions.length >= MICRO_LIMITS.maxInteractions) {
            markTruncated(col, `micro interactions capped at ${MICRO_LIMITS.maxInteractions}`);
            break;
          }
        } catch (err) {
          col.gaps.add("interaction-unreachable");
          const message = err instanceof Error ? err.message : String(err);
          addLimitation(
            col,
            `action ${candidate.action} failed on ${candidate.triggerSelector}: ${message}`,
          );
        } finally {
          try {
            await page.evaluate(MICRO_CLEANUP_SNIPPET, { index: candidate.index });
          } catch {}
        }
      }
      try {
        await page.evaluate(MICRO_CLEANUP_SNIPPET, { maxIndex: Math.max(0, candidateCount) });
      } catch {}
    } finally {
      if (session) {
        try {
          await session.dispose();
        } catch {}
      }
      if (browser) {
        try {
          await browser.close();
        } catch {}
      }
    }
  } finally {
    // session/browser are closed above; keep outer catch minimal.
  }
  return { interactions, candidateCount, hasTouch };
}

async function probeCandidate(args: {
  page: any;
  session: MotionRecorderSession | null;
  candidate: DiscoveryCandidate;
  discovery: DiscoveryData;
  interactions: MotionInteraction[];
  col: Collector;
  timeout: number;
}): Promise<number> {
  const { page, session, candidate, discovery, interactions, col, timeout } = args;
  const action = candidate.action;
  const actionStart = Date.now();
  const selector = "[data-__midx='" + candidate.index + "']";
  let locator: any = null;
  try {
    locator = page.locator(selector);
  } catch {
    locator = null;
  }
  const rawRest = await page.evaluate(MICRO_SNAPSHOT_SNIPPET, {
    index: candidate.index,
    maxDescendants: MICRO_LIMITS.maxDescendants,
  });
  const restSnap = sanitizeSnapshot(rawRest, MICRO_LIMITS.maxDescendants);
  if (!restSnap || !locator) {
    col.gaps.add("interaction-unreachable");
    addLimitation(col, `candidate unreachable: ${candidate.triggerSelector}`);
    return 0;
  }
  const triggerRest = restSnap[0]!;
  const pseudoKeys: string[] = [triggerRest.key];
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

  let samplerStarted = false;
  const startSampler = async (): Promise<void> => {
    try {
      const ok = await page.evaluate(MICRO_SAMPLER_START_SNIPPET, {
        index: candidate.index,
        maxSamples: MICRO_LIMITS.maxSamples,
        maxDurationMs: MICRO_LIMITS.maxDurationMs,
        maxDescendants: MICRO_LIMITS.maxDescendants,
        pseudoKeys,
      });
      samplerStarted = ok === true;
    } catch {
      samplerStarted = false;
    }
  };
  const finishSampler = async (): Promise<SamplerData> => {
    if (!samplerStarted) return { samples: [], elapsedMs: 0, truncated: false, stopReason: "" };
    samplerStarted = false;
    try {
      const raw = await page.evaluate(MICRO_SAMPLER_FINISH_SNIPPET, {
        maxWaitMs: MICRO_LIMITS.maxDurationMs + 200,
      });
      return sanitizeSampler(raw);
    } catch {
      return { samples: [], elapsedMs: 0, truncated: false, stopReason: "" };
    }
  };

  let actionOk = false;
  let actionError: unknown = null;
  let midSnap: SnapElement[] | null = null;
  let settledSnap: SnapElement[] | null = null;
  let sampler: SamplerData = { samples: [], elapsedMs: 0, truncated: false, stopReason: "" };
  let runtime: RawRuntimeCapture | null = null;
  let cdpEvents: CdpAnimationEvent[] = [];

  await startSampler();
  try {
    if (session) {
      try {
        await session.reset();
      } catch {}
    }
    await performAction({
      page,
      locator,
      action,
      timeout,
      rect: triggerRest.rect,
    });
    actionOk = true;
  } catch (err) {
    actionError = err;
  }
  try {
    if (actionOk) {
      try {
        const rawMid = await page.evaluate(MICRO_SNAPSHOT_SNIPPET, {
          index: candidate.index,
          maxDescendants: MICRO_LIMITS.maxDescendants,
        });
        midSnap = sanitizeSnapshot(rawMid, MICRO_LIMITS.maxDescendants);
      } catch {
        midSnap = null;
      }
    }
    sampler = await finishSampler();
    if (sampler.truncated) {
      markTruncated(col, `micro interaction sampling capped at ${MICRO_LIMITS.maxDurationMs}ms`);
    }
    if (actionOk) {
      try {
        const rawSettled = await page.evaluate(MICRO_SNAPSHOT_SNIPPET, {
          index: candidate.index,
          maxDescendants: MICRO_LIMITS.maxDescendants,
        });
        settledSnap = sanitizeSnapshot(rawSettled, MICRO_LIMITS.maxDescendants);
      } catch {
        settledSnap = null;
      }
      if (session) {
        try {
          runtime = await session.read();
        } catch {
          runtime = null;
        }
        try {
          cdpEvents = session.cdp?.events ? [...session.cdp.events] : [];
        } catch {
          cdpEvents = [];
        }
      }
    }
  } finally {
    if (samplerStarted) await finishSampler();
  }

  if (!actionOk) {
    col.gaps.add("interaction-unreachable");
    const message = actionError instanceof Error ? actionError.message : String(actionError);
    addLimitation(
      col,
      `action ${action} failed on ${candidate.triggerSelector}: ${message}`,
    );
    return 0;
  }
  if (!settledSnap) {
    col.gaps.add("interaction-unreachable");
    addLimitation(col, `settled snapshot unavailable: ${candidate.triggerSelector}`);
    return 0;
  }

  const triggerSettled = settledSnap[0]!;
  const viewTransition = !!(runtime && runtime.viewTransitions.length > 0);
  const targets: TargetChange[] = [];

  const pushTarget = (
    restEl: SnapElement,
    settledEl: SnapElement,
    isTrigger: boolean,
    pseudo?: "::before" | "::after",
  ): void => {
    const restStyles = targetStyles(restEl, pseudo);
    const settledStyles = targetStyles(settledEl, pseudo);
    const changedProps = changedPropsBetween(restStyles, settledStyles, !!pseudo);
    const changedAttrs = pseudo ? {} : changedAttrsBetween(restEl.attrs, settledEl.attrs);
    if (changedProps.length === 0 && Object.keys(changedAttrs).length === 0) return;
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
    return (
      changedPropsBetween(
        restEl.pseudo[pseudo].styles,
        settledEl.pseudo[pseudo].styles,
        true,
      ).length > 0
    );
  };

  // Trigger itself + pseudo-elements.
  pushTarget(triggerRest, triggerSettled, true);
  if (hasPseudoChange(triggerRest, triggerSettled, "::before")) {
    pushTarget(triggerRest, triggerSettled, true, "::before");
  }
  if (hasPseudoChange(triggerRest, triggerSettled, "::after")) {
    pushTarget(triggerRest, triggerSettled, true, "::after");
  }
  // Descendants (matched by stable key).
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

  // Reverse action + bounded reverse sampler.
  let reversePerformed = false;
  let finalSnap: SnapElement[] | null = null;
  const reverseStart = Date.now();
  await startSampler();
  try {
    await reverseAction({
      page,
      locator,
      action,
      timeout,
      rect: triggerSettled.rect,
      index: candidate.index,
    });
    reversePerformed = true;
  } catch (err) {
    reversePerformed = false;
    addLimitation(
      col,
      `reverse action ${action} failed on ${candidate.triggerSelector}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  try {
    await finishSampler();
    try {
      const rawFinal = await page.evaluate(MICRO_SNAPSHOT_SNIPPET, {
        index: candidate.index,
        maxDescendants: MICRO_LIMITS.maxDescendants,
      });
      finalSnap = sanitizeSnapshot(rawFinal, MICRO_LIMITS.maxDescendants);
    } catch {
      finalSnap = null;
    }
  } finally {
    if (samplerStarted) await finishSampler();
  }
  const reverseAt = Date.now();

  const triggerSelector = redactMotionLabel(candidate.triggerSelector, MAX_SELECTOR) || "*";
  const actionElapsed = Math.max(0, reverseStart - actionStart);
  const settledTimestamp = Math.max(1, sampler.elapsedMs || reverseStart - actionStart);
  const midTimestamp = Math.min(settledTimestamp, Math.max(0, Math.round(actionElapsed / 2)));
  const reverseTimestamp = Math.max(settledTimestamp + 1, reverseAt - actionStart);

  let addedCount = 0;
  const maxToAdd = MICRO_LIMITS.maxInteractions - interactions.length;
  const candidateTargets: TargetChange[] = [...targets];
  if (viewTransition && !candidateTargets.some((t) => t.isTrigger && !t.pseudo)) {
    // View transition may toggle page state without changing trigger styles.
    candidateTargets.unshift({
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
      let targetSelector = triggerSelector;
      if (!target.isTrigger) {
        const desc = redactMotionLabel(target.settledEl.selector, MAX_SELECTOR) || "*";
        const combined = triggerSelector + " " + desc;
        targetSelector = redactMotionLabel(combined, MAX_SELECTOR) || triggerSelector;
      }
      const resolved = resolveTargetMotion({
        restEl: target.restEl,
        settledEl: target.settledEl,
        ...(target.pseudo ? { pseudo: target.pseudo } : {}),
        changedProps: target.changedProps,
        restStyles,
        samples: sampler.samples,
        runtime,
        cdpEvents,
        sourceSelector: candidate.triggerSelector,
        isTrigger: target.isTrigger,
        action,
        viewTransition: viewTransition && target.isTrigger && !target.pseudo,
      });
      const channelResult = buildChannels({
        restEl: target.restEl,
        settledEl: target.settledEl,
        targetKey: target.settledEl.key,
        ...(target.pseudo ? { pseudo: target.pseudo } : {}),
        changedProps: target.changedProps,
        samples: sampler.samples,
        waapiRows: resolved.waapiRows,
      });
      if (channelResult.truncated) {
        markTruncated(col, "micro interaction channels capped");
      }
      const gaps: MotionGapCode[] = [...resolved.gaps];
      for (const g of channelResult.gaps) addInteractionGap(gaps, g);
      if (!discovery.viewTransitionSupported && (action === "click" || action === "toggle")) {
        addInteractionGap(gaps, "unsupported-css");
      }
      if (resolved.mechanism === "view-transition") {
        addInteractionGap(gaps, "unsupported-css");
        addLimitation(col, "view transition pseudo-element trees are not inspectable");
      }

      const states: MotionInteractionState[] = [];
      const restStateStyles = pickStateStyles(restStyles, target.changedProps);
      const settledStateStyles = pickStateStyles(settledStyles, target.changedProps);
      const midEl = midSnap ? midSnap.find((el) => el.key === target.settledEl.key) : undefined;
      const midStyles = midEl
        ? pickStateStyles(targetStyles(midEl, target.pseudo), target.changedProps)
        : settledStateStyles;
      const midAttrs = midEl ? midEl.attrs : target.settledEl.attrs;
      const restAttrs: Record<string, string> = {};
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
      const settledAttrs: Record<string, string> = {};
      for (const key of unionAttrKeys) {
        const value = target.pseudo
          ? (target.settledEl.attrs[key] ?? "")
          : (target.settledEl.attrs[key] ?? "");
        if (value !== undefined) settledAttrs[key] = redactMotionText(value, MAX_VALUE);
      }
      states.push({
        name: "rest",
        styles: restStateStyles,
        attrs: restAttrs,
        timestampMs: 0,
      });
      states.push({
        name: action,
        styles: midStyles,
        attrs: redactAttrRecord(midAttrs),
        timestampMs: midTimestamp,
      });
      states.push({
        name: "settled",
        styles: settledStateStyles,
        attrs: settledAttrs,
        timestampMs: settledTimestamp,
      });

      const returned = reversePerformed
        ? targetReturnedToRest(restSnap, finalSnap, target.settledEl.key, target.pseudo)
        : false;
      if (reversePerformed && finalSnap) {
        const finalEl = finalSnap.find((el) => el.key === target.settledEl.key);
        if (finalEl) {
          states.push({
            name: "reverse",
            styles: pickStateStyles(targetStyles(finalEl, target.pseudo), target.changedProps),
            attrs: redactAttrRecord(finalEl.attrs),
            timestampMs: reverseTimestamp,
          });
        }
      }

      const id = `micro-${interactions.length + 1}`;
      const interaction: MotionInteraction = {
        id,
        triggerSelector,
        action,
        targetSelector,
        ...(target.pseudo ? { pseudo: target.pseudo } : {}),
        ...(resolved.mechanism ? { mechanism: resolved.mechanism } : {}),
        states,
        channels: channelResult.channels,
        timing: {
          ...resolved.timing,
          easing: resolved.timing.easing ?? emptyEasing(),
        },
        reverse: returned,
        provenance: resolved.provenance,
        confidence: resolved.confidence,
        gaps,
      };
      interactions.push(interaction);
      addedCount++;
      for (const g of gaps) col.gaps.add(g);
    } catch (err) {
      col.gaps.add("interaction-unreachable");
      addLimitation(
        col,
        `interaction build failed for ${candidate.triggerSelector}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  if (viewTransition) {
    try {
      // A live view-transition pseudo tree can swallow pointer input for the
      // next candidate; give it time to settle before probing onward.
      await page.waitForTimeout(500);
    } catch {}
  }
  return addedCount;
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
    addLimitation(
      col,
      `micro interaction capture failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const finalInteractions = interactions.slice(0, MICRO_LIMITS.maxInteractions);
  if (interactions.length > finalInteractions.length) {
    markTruncated(col, `micro interactions capped at ${MICRO_LIMITS.maxInteractions}`);
  }
  return {
    interactions: finalInteractions,
    gaps: Array.from(col.gaps),
    truncated: col.truncated,
    limitations: col.limitations.slice(0, MAX_LIMITATIONS),
  };
}
