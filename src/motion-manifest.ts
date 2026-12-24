// N2 motion manifest: per-section measured triggers from analyze_scroll_map
// plus the DOM initial-state scan that is always available. Pure data in/out —
// emitters and the CLI never interpret vendor bundle internals here.

import type { RebuildSection, Split } from "./build-project.js";
import { redactCssUrls, redactUrlsInText } from "./public-net.js";
import { legacyKeyframesFromTrack } from "./motion-graph.js";
import {
  normalizeMotionEvidence,
  type MotionEasingEvidence,
  type MotionEvidenceGraph,
  type MotionGapCode,
  type MotionMechanism,
  type MotionPropertyChannel,
  type MotionProvenance,
  type MotionSnap,
  type MotionTrackEvidence,
  type MotionTriggerEvidence,
  type MotionVariant,
} from "./motion-evidence.js";

export interface MotionKeyframe {
  progress: number;
  styles: Record<string, string>;
}

export interface MotionTrigger {
  selector: string;
  start: number | null; // viewport px from gsapTriggers/scrubCurves, null when unmeasured
  end: number | null;
  scrub: boolean;
  pin: boolean;
  durationMs: number | null;
  ease: string | null;
  keyframes?: MotionKeyframe[];
  props?: string[];
  motionKind?: "scrub" | "enter" | "census";
  staggerGroup?: string;
  scrollMode?: "document" | "element";
  scrollRoot?: string;
  /** Parent ScrollTrigger owner when the tween target selector differs (e.g. pinned parent with child tracks). */
  scrollTriggerSelector?: string;
  channels?: MotionPropertyChannel[];
  mechanism?: MotionMechanism;
  timelineId?: string;
  timelinePositionMs?: number | null;
  staggerIndex?: number;
  staggerMs?: number | null;
  snap?: MotionSnap | null;
  pinSpacingPx?: number | null;
  easeEvidence?: MotionEasingEvidence;
  provenance?: MotionProvenance;
  confidence?: number;
  gaps?: MotionGapCode[];
}

export interface HiddenHint {
  selector: string;
  hint: string; // "opacity:0" | "visibility:hidden" | "transform:translate"
}

export interface SectionMotion {
  id: string;
  component: string; // SectionNN — the emitted skeleton's owner
  measured: boolean;
  triggers: MotionTrigger[];
  initialHidden: HiddenHint[];
  animatedSelectors: string[];
}

export interface MotionManifest {
  version: 1;
  measured: boolean;
  sections: SectionMotion[];
  pageTriggers: MotionTrigger[]; // measured triggers whose selector owned no section
  pageAnimatedSelectors: string[];
  evidence?: MotionEvidenceGraph;
  variants?: MotionVariant[];
}

export interface MotionEmitOptions {
  manifest: MotionManifest;
  authored: boolean;
}

interface CensusAnim {
  selector: string;
  durationMs: number | null;
  easing: string | null;
  scrub: boolean;
  pin: boolean;
}

interface CensusTrigger {
  selector: string;
  scrub: boolean;
  pin: boolean;
  startPx: number | null;
  endPx: number | null;
  durationMs: number | null;
  easing: string | null;
}

interface CensusCurve {
  selector: string;
  startPx: number | null;
  endPx: number | null;
}

export interface ObservedTrackNormalized {
  selector: string;
  tag: string;
  props: string[];
  startPx: number;
  endPx: number;
  scrub: boolean;
  pin: boolean;
  keyframes: MotionKeyframe[];
  source: "observed";
  staggerGroup?: string;
  scrollMode?: "document" | "element";
  scrollRoot?: string;
}

export interface ObservedGroupNormalized {
  id: string;
  startPx: number;
  endPx: number;
  selectors: string[];
  kind: "stagger" | "shared-range";
}

export interface NormalizedCensus {
  anims: CensusAnim[];
  gsapTriggers: CensusTrigger[];
  scrubCurves: CensusCurve[];
  observedTracks: ObservedTrackNormalized[];
  observedGroups?: ObservedGroupNormalized[];
  evidence?: MotionEvidenceGraph;
}

export interface CensusParse {
  census: NormalizedCensus;
  warnings: string[];
}

// Bounded reads: a pathological census must never balloon the manifest.
const MAX_ANIMS = 300;
const MAX_TRIGGERS = 120;
const MAX_CURVES = 60;
const MAX_SECTION_TRIGGERS = 24;
const MAX_PAGE_TRIGGERS = 120;
const MAX_HIDDEN = 24;
const MAX_SELECTORS = 32;
const MAX_ELEMENTS = 400;
const MAX_SELECTOR_CHARS = 200;
const MAX_OBSERVED_TRACKS = 60;
const MAX_OBSERVED_KEYFRAMES = 6;
const MAX_OBSERVED_GROUPS = 60;
const MAX_OBSERVED_PROPS = 32;
const MAX_OBSERVED_GROUP_SELECTORS = 64;
const MAX_OBSERVED_VALUE_CHARS = 120;
const MAX_OBSERVED_RAW_ROWS = 600;
const SAFE_CSS_PROP_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const finite = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const text = (v: unknown, max = MAX_SELECTOR_CHARS): string =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

// Manifest selector/root labels never carry queries. Redact URLs on the full
// input before trimming/slicing (pre-clipping can cut userinfo before '@' and
// leak it as a host), then drop relative query tails while keeping #id selectors.
const manifestLabel = (v: unknown, max = MAX_SELECTOR_CHARS): string => {
  const raw =
    typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
  let cleaned = redactUrlsInText(raw).replace(/\?[\s\S]*$/, "").trim();
  // Strip path-like relative fragment tails while preserving #id selectors.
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
  // Structural > paths are positional; slicing one mid-segment yields an
  // invalid selector (e.g. a half-written :nth-of-type(). Drop overlong paths
  // instead (callers skip the row / root and report it via warnings).
  if (cleaned.includes(">") && cleaned.length > max) return "";
  return cleaned.slice(0, max);
};

const manifestStyleValue = (v: unknown): string => {
  const raw =
    typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
  return redactCssUrls(raw).trim().slice(0, MAX_OBSERVED_VALUE_CHARS);
};

// Defense in depth for direct NormalizedCensus callers: re-sanitize raw
// observed keyframes/props in buildMotionManifest (public JSON paths already
// normalize, but a hand-built census must not smuggle secrets or bad keys).
const sanitizeObservedKeyframes = (raw: unknown): MotionKeyframe[] => {
  if (!Array.isArray(raw)) return [];
  const frames = raw
    .slice(0, MAX_OBSERVED_RAW_ROWS)
    .map((frame) => {
      const row = asRecord(frame);
      if (!row) return null;
      const progress = finite(row.progress);
      if (progress === null) return null;
      const stylesRow = asRecord(row.styles);
      const styles: Record<string, string> = {};
      let count = 0;
      if (stylesRow) {
        for (const rawKey in stylesRow) {
          if (!Object.prototype.hasOwnProperty.call(stylesRow, rawKey)) continue;
          if (count >= MAX_OBSERVED_PROPS) break;
          const key = manifestLabel(rawKey, MAX_OBSERVED_VALUE_CHARS);
          if (key === "" || !SAFE_CSS_PROP_RE.test(key)) continue;
          const value = manifestStyleValue(stylesRow[rawKey]);
          if (value === "") continue;
          styles[key] = value;
          count += 1;
        }
      }
      return { progress: Math.min(1, Math.max(0, progress)), styles };
    })
    .filter((frame): frame is MotionKeyframe => frame !== null)
    .sort((a, b) => a.progress - b.progress);
  if (frames.length <= MAX_OBSERVED_KEYFRAMES) return frames;
  const sampled: MotionKeyframe[] = [];
  for (let i = 0; i < MAX_OBSERVED_KEYFRAMES; i++) {
    const at = Math.round((i * (frames.length - 1)) / (MAX_OBSERVED_KEYFRAMES - 1));
    const frame = frames[at];
    if (frame) sampled.push(frame);
  }
  return sampled;
};

const sanitizeObservedProps = (raw: unknown): string[] => {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const rawProp of raw.slice(0, MAX_OBSERVED_RAW_ROWS)) {
    const prop = manifestLabel(rawProp, MAX_OBSERVED_VALUE_CHARS);
    if (prop === "" || !SAFE_CSS_PROP_RE.test(prop) || out.includes(prop)) continue;
    if (out.length >= MAX_OBSERVED_PROPS) break;
    out.push(prop);
  }
  return out;
};

const bool = (v: unknown): boolean => v === true;

const durationMs = (v: unknown): number | null => {
  const n = finite(v);
  return n === null || n < 0 ? null : n;
};

// GSAP vars carry seconds; a bare numeric duration is the only form we read.
const gsapDurationMs = (vars: Record<string, unknown> | null): number | null => {
  const raw = vars?.duration;
  const n = typeof raw === "string" ? Number(raw) : finite(raw);
  return n === null || !Number.isFinite(n) || n < 0 ? null : Math.round(n * 1000);
};

const unquote = (v: string): string => v.replace(/^["']|["']$/g, "").trim();

const normalizeRows = <T extends { selector: string }>(
  rows: unknown[],
  max: number,
  parse: (row: Record<string, unknown>, selector: string) => T,
): { rows: T[]; skipped: number } => {
  const out: T[] = [];
  let skipped = 0;
  for (const raw of rows) {
    if (out.length >= max) break;
    const row = asRecord(raw);
    const selector = manifestLabel(row?.selector);
    if (!row || selector === "") {
      skipped += 1;
      continue;
    }
    out.push(parse(row, selector));
  }
  return { rows: out, skipped };
};

const COMPACT_CENSUS_ERROR =
  "scrollCensus is a compact summary (missing anims[]); rerun the scroll census with compact=false before building motion";

/**
 * Validates the shape a builder needs: a JSON object carrying anims[] and
 * gsapTriggers[]. Returns the user-facing error, or null when usable. Compact
 * census output (counts/animCount, no anims) gets an explicit rerun hint.
 */
export function censusInputError(raw: unknown): string | null {
  const root = asRecord(raw);
  if (!root) return "scrollCensus: expected a JSON object";
  const source = asRecord(root.scrollCensus) ?? root;
  const compact = !Array.isArray(source.anims) && (source.animCount !== undefined || source.counts !== undefined);
  if (!Array.isArray(source.anims)) {
    return compact ? COMPACT_CENSUS_ERROR : "motion census: anims[] is missing";
  }
  if (!Array.isArray(source.gsapTriggers)) {
    return compact ? COMPACT_CENSUS_ERROR : "motion census: gsapTriggers[] is missing";
  }
  return null;
}

/** Unwraps a verify_build dump that nests the census under `scrollCensus`. */
export function unwrapScrollCensus(raw: unknown): unknown {
  const root = asRecord(raw);
  return (root ? asRecord(root.scrollCensus) : null) ?? raw;
}

/**
 * Pose-stub suggestions need the full census AS WELL AS `counts[]` (the
 * builder indexes it directly). Compact output has counts but no anims; a
 * hand-written full census may lack counts. gsapTriggers is not required here.
 */
export function poseCensusError(raw: unknown): string | null {
  const root = asRecord(raw);
  if (!root) return "scrollCensus: expected a JSON object";
  const source = asRecord(root.scrollCensus) ?? root;
  if (!Array.isArray(source.anims)) {
    const compact = source.animCount !== undefined || source.counts !== undefined;
    return compact ? COMPACT_CENSUS_ERROR : "motion census: anims[] is missing";
  }
  if (!asRecord(source.counts)) {
    return "scrollCensus.counts is missing; use the full scroll census result (compact=false)";
  }
  return null;
}

export interface ObservedMotionParse {
  tracks: ObservedTrackNormalized[];
  groups: ObservedGroupNormalized[];
  warnings: string[];
}

/**
 * Lenient normalization of a raw `observed` scroll-motion block. Invalid
 * blocks are ignored without throwing; malformed rows and caps are reported
 * through warnings so the manifest stays bounded and honest.
 */
export function normalizeObservedMotion(rawObserved: unknown): ObservedMotionParse {
  const observed = asRecord(rawObserved);
  const warnings: string[] = [];
  if (!observed) return { tracks: [], groups: [], warnings };
  const tracksRaw = Array.isArray(observed.tracks) ? observed.tracks : [];
  const groupsRaw = Array.isArray(observed.groups) ? observed.groups : [];
  // Bound every raw input scan; redact the full input before slicing so a long
  // URL userinfo cannot be truncated before '@' and leaked as the host.
  const INPUT_FIELD_CAP = 64;
  const STYLE_FIELD_CAP = 32;
  const observedText = (v: unknown, max = MAX_SELECTOR_CHARS): string => manifestLabel(v, max);
  const observedStyle = (v: unknown): string => {
    const raw =
      typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v : "";
    return redactCssUrls(raw).trim().slice(0, MAX_OBSERVED_VALUE_CHARS);
  };
  const scrollModeOf = (v: unknown): "document" | "element" | null =>
    v === "document" || v === "element" ? v : null;
  const rootScrollMode = scrollModeOf(observed.scrollMode);
  const rootScrollRoot = observedText(observed.scrollRoot);
  let droppedRoots = 0;
  const rawRootText = typeof observed.scrollRoot === "string" ? observed.scrollRoot.trim() : "";
  if (rawRootText !== "" && rootScrollRoot === "") droppedRoots += 1;
  let skippedRows = 0;
  let skippedKeyframes = 0;
  let cappedTracks = false;
  let cappedKeyframes = false;
  let cappedGroups = false;

  const tracks: ObservedTrackNormalized[] = [];
  for (const raw of tracksRaw.slice(0, MAX_OBSERVED_RAW_ROWS)) {
    const row = asRecord(raw);
    const selector = observedText(row?.selector);
    if (!row || selector === "") {
      skippedRows += 1;
      continue;
    }
    if (tracks.length >= MAX_OBSERVED_TRACKS) {
      cappedTracks = true;
      break;
    }
    let keyframes: MotionKeyframe[] = [];
    if (Array.isArray(row.keyframes)) {
      for (const rawKf of row.keyframes.slice(0, MAX_OBSERVED_RAW_ROWS)) {
        const kf = asRecord(rawKf);
        if (!kf) {
          skippedKeyframes += 1;
          continue;
        }
        const progress = finite(kf.progress);
        if (progress === null) {
          skippedKeyframes += 1;
          continue;
        }
        const stylesRow = asRecord(kf.styles);
        const styles: Record<string, string> = {};
        if (stylesRow) {
          let styleCount = 0;
          for (const rawKey in stylesRow) {
            if (!Object.prototype.hasOwnProperty.call(stylesRow, rawKey)) continue;
            if (styleCount >= STYLE_FIELD_CAP) {
              cappedKeyframes = true;
              break;
            }
            const key = observedText(rawKey, MAX_OBSERVED_VALUE_CHARS);
            if (key === "" || !SAFE_CSS_PROP_RE.test(key)) continue;
            const value = observedStyle(stylesRow[rawKey]);
            if (value === "") continue;
            styles[key] = value;
            styleCount += 1;
          }
        }
        keyframes.push({ progress: Math.min(1, Math.max(0, progress)), styles });
      }
      keyframes.sort((a, b) => a.progress - b.progress);
      if (keyframes.length > MAX_OBSERVED_KEYFRAMES) {
        cappedKeyframes = true;
        // Keep both endpoints (first/last frame) and evenly sample the middle.
        const sampled: MotionKeyframe[] = [];
        for (let i = 0; i < MAX_OBSERVED_KEYFRAMES; i++) {
          const at = Math.round((i * (keyframes.length - 1)) / (MAX_OBSERVED_KEYFRAMES - 1));
          const frame = keyframes[at];
          if (frame) sampled.push(frame);
        }
        keyframes = sampled;
      }
    }
    if (Array.isArray(row.keyframes) && row.keyframes.length > MAX_OBSERVED_RAW_ROWS) cappedKeyframes = true;
    const props: string[] = [];
    if (Array.isArray(row.props)) {
      for (const rawProp of row.props.slice(0, INPUT_FIELD_CAP)) {
        const prop = observedText(rawProp, MAX_OBSERVED_VALUE_CHARS);
        if (prop === "" || !SAFE_CSS_PROP_RE.test(prop) || props.includes(prop)) continue;
        if (props.length >= MAX_OBSERVED_PROPS) break;
        props.push(prop);
      }
    }
    const staggerGroup = observedText(row.staggerGroup, MAX_OBSERVED_VALUE_CHARS);
    const scrollMode = scrollModeOf(row.scrollMode) ?? rootScrollMode;
    const rowRootText = typeof row.scrollRoot === "string" ? row.scrollRoot.trim() : "";
    const rowRoot = scrollMode === "element" ? observedText(row.scrollRoot) : "";
    if (scrollMode === "element" && rowRootText !== "" && rowRoot === "" && !rootScrollRoot) {
      droppedRoots += 1;
    }
    const scrollRoot = scrollMode === "element" ? rowRoot || rootScrollRoot : "";
    tracks.push({
      selector,
      tag: observedText(row.tag, 40),
      props,
      startPx: finite(row.startPx) ?? 0,
      endPx: finite(row.endPx) ?? 0,
      scrub: bool(row.scrub),
      pin: bool(row.pin),
      keyframes,
      source: "observed",
      ...(staggerGroup ? { staggerGroup } : {}),
      ...(scrollMode ? { scrollMode } : {}),
      ...(scrollRoot ? { scrollRoot } : {}),
    });
  }
  if (tracksRaw.length > MAX_OBSERVED_RAW_ROWS) cappedTracks = true;

  const groups: ObservedGroupNormalized[] = [];
  for (const raw of groupsRaw.slice(0, MAX_OBSERVED_RAW_ROWS)) {
    const row = asRecord(raw);
    const id = observedText(row?.id, MAX_OBSERVED_VALUE_CHARS);
    if (!row || id === "") {
      skippedRows += 1;
      continue;
    }
    if (groups.length >= MAX_OBSERVED_GROUPS) {
      cappedGroups = true;
      break;
    }
    const selectors: string[] = [];
    if (Array.isArray(row.selectors)) {
      for (const rawSel of row.selectors.slice(0, INPUT_FIELD_CAP)) {
        const selector = observedText(rawSel);
        if (selector === "" || selectors.includes(selector)) continue;
        if (selectors.length >= MAX_OBSERVED_GROUP_SELECTORS) break;
        selectors.push(selector);
      }
    }
    groups.push({
      id,
      startPx: finite(row.startPx) ?? 0,
      endPx: finite(row.endPx) ?? 0,
      selectors,
      kind: row.kind === "stagger" ? "stagger" : "shared-range",
    });
  }
  if (groupsRaw.length > MAX_OBSERVED_RAW_ROWS) cappedGroups = true;

  if (droppedRoots > 0) warnings.push(`motion census: dropped ${droppedRoots} overlong/invalid observed scroll root(s)`);
  if (skippedRows > 0) warnings.push(`motion census: skipped ${skippedRows} malformed observed row(s)`);
  if (skippedKeyframes > 0) warnings.push(`motion census: skipped ${skippedKeyframes} malformed observed keyframe(s)`);
  if (cappedTracks) warnings.push(`motion census: observed tracks capped at ${MAX_OBSERVED_TRACKS}`);
  if (cappedKeyframes) warnings.push(`motion census: observed keyframes capped at ${MAX_OBSERVED_KEYFRAMES}`);
  if (cappedGroups) warnings.push(`motion census: observed groups capped at ${MAX_OBSERVED_GROUPS}`);
  return { tracks, groups, warnings };
}

/**
 * Validates and normalizes an analyze_scroll_map payload. Missing required
 * arrays are errors; malformed rows are skipped with a warning. A verify_build
 * dump that nests the census under `scrollCensus` is accepted too.
 */
export function normalizeScrollCensus(raw: unknown): CensusParse | { error: string } {
  const error = censusInputError(raw);
  if (error) return { error };
  const root = asRecord(raw) as Record<string, unknown>;
  const source = asRecord(root.scrollCensus) ?? root;
  // censusInputError already proved both are arrays.
  const animsRaw = source.anims as unknown[];
  const triggersRaw = source.gsapTriggers as unknown[];
  const curvesRaw = Array.isArray(source.scrubCurves) ? source.scrubCurves : [];
  const observed = normalizeObservedMotion(source.observed);
  let evidence: MotionEvidenceGraph | undefined;
  let evidenceWarnings: string[] = [];
  if (source.evidence !== undefined && source.evidence !== null) {
    const parsedEvidence = normalizeMotionEvidence(source.evidence);
    evidence = parsedEvidence.graph;
    evidenceWarnings = parsedEvidence.warnings;
  }

  const anims = normalizeRows(animsRaw, MAX_ANIMS, (row, selector) => ({
    selector,
    durationMs: durationMs(row.durationMs),
    easing: unquote(text(row.easing, 80)) || null,
    scrub: bool(row.scrub),
    pin: bool(row.pin),
  }));
  const triggers = normalizeRows(triggersRaw, MAX_TRIGGERS, (row, selector) => {
    const vars = asRecord(row.vars);
    return {
      selector,
      scrub: bool(row.scrub),
      pin: bool(row.pin),
      startPx: finite(row.startPx),
      endPx: finite(row.endPx),
      durationMs: gsapDurationMs(vars),
      easing: unquote(text(vars?.ease, 80)) || null,
    };
  });
  const curves = normalizeRows(curvesRaw, MAX_CURVES, (row, selector) => ({
    selector,
    startPx: finite(row.startPx),
    endPx: finite(row.endPx),
  }));

  const skipped = anims.skipped + triggers.skipped + curves.skipped;
  const warnings: string[] = [];
  if (skipped > 0) warnings.push(`motion census: skipped ${skipped} malformed row(s)`);
  warnings.push(...observed.warnings);
  warnings.push(...evidenceWarnings);
  const evidenceHasContent =
    evidence !== undefined &&
    (evidence.triggers.length > 0 ||
      evidence.tracks.length > 0 ||
      evidence.visualTracks.length > 0 ||
      evidence.interactions.length > 0 ||
      evidence.textAnimations.length > 0);
  if (anims.rows.length === 0 && triggers.rows.length === 0 && observed.tracks.length === 0 && !evidenceHasContent) {
    warnings.push("motion census: no anims or gsapTriggers — manifest has no measured triggers");
  }
  return {
    census: {
      anims: anims.rows,
      gsapTriggers: triggers.rows,
      scrubCurves: curves.rows,
      observedTracks: observed.tracks,
      observedGroups: observed.groups,
      ...(evidence !== undefined ? { evidence } : {}),
    },
    warnings,
  };
}

const attr = (tag: string, name: string): string => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
};

const cssIdent = (v: string): string => v.replace(/[^A-Za-z0-9_-]/g, (c) => `\\${c}`);

interface ScannedElement {
  tag: string;
  id: string;
  classes: string[];
  style: string;
}

const stripComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, "");

const scanElements = (section: RebuildSection): ScannedElement[] => {
  const elements: ScannedElement[] = [];
  const push = (tag: string, attrs: string) => {
    if (elements.length >= MAX_ELEMENTS) return;
    elements.push({
      tag,
      id: attr(attrs, "id"),
      classes: attr(attrs, "class").trim().split(/\s+/).filter(Boolean),
      style: attr(attrs, "style"),
    });
  };
  const rootTag = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(section.startTag)?.[1] ?? section.tag;
  push(rootTag.toLowerCase(), section.startTag);
  for (const m of stripComments(section.innerHtml).matchAll(/<([a-zA-Z][a-zA-Z0-9:-]*)\b([^>]*)>/g)) {
    push((m[1] ?? "").toLowerCase(), m[2] ?? "");
  }
  return elements;
};

const SCOPE = (section: RebuildSection): string =>
  section.id ? `#${cssIdent(section.id)}` : section.className ? `.${cssIdent(section.className)}` : "";

const elementSelector = (el: ScannedElement, scope: string): string => {
  if (el.id) return `#${cssIdent(el.id)}`;
  const base = el.classes[0] ? `.${cssIdent(el.classes[0])}` : el.tag;
  return scope ? `${scope} ${base}` : base;
};

// Likely motion class names only — this is a hint list, not a classifier.
const MOTION_CLASS = /(?:^|[-_])(?:anim|animate|animated|reveal|fade|slide|zoom|parallax|stagger|marquee)(?:[-_]|$)/i;

interface DomScan {
  initialHidden: HiddenHint[];
  animatedSelectors: string[];
  tokens: Set<string>; // ids + classes, for census-selector attribution
  ids: Set<string>; // explicit #id ownership checks
}

const scanSectionDom = (section: RebuildSection): DomScan => {
  const elements = scanElements(section);
  const scope = SCOPE(section);
  const hidden: HiddenHint[] = [];
  const animated: string[] = [];
  const tokens = new Set<string>();
  const ids = new Set<string>();
  const hiddenSeen = new Set<string>();
  const animatedSeen = new Set<string>();
  const addHidden = (selector: string, hint: string) => {
    const key = `${selector}::${hint}`;
    if (hidden.length >= MAX_HIDDEN || hiddenSeen.has(key)) return;
    hiddenSeen.add(key);
    hidden.push({ selector, hint });
  };
  const addAnimated = (selector: string) => {
    if (animated.length >= MAX_SELECTORS || animatedSeen.has(selector)) return;
    animatedSeen.add(selector);
    animated.push(selector);
  };
  for (const el of elements) {
    if (el.id) {
      tokens.add(el.id);
      ids.add(el.id);
    }
    for (const cls of el.classes) tokens.add(cls);
    const selector = elementSelector(el, scope);
    if (/opacity\s*:\s*0(?:[;\s!]|$)/i.test(el.style)) addHidden(selector, "opacity:0");
    if (/visibility\s*:\s*hidden/i.test(el.style)) addHidden(selector, "visibility:hidden");
    if (/transform\s*:\s*[^;]*\btranslate/i.test(el.style)) addHidden(selector, "transform:translate");
    if (/animation\s*:\s*(?!none\b)[^;]+/i.test(el.style)) addAnimated(selector);
    if (/transition\s*:\s*(?!none\b)[^;]+/i.test(el.style)) addAnimated(selector);
    if (el.classes.some((cls) => MOTION_CLASS.test(cls))) addAnimated(selector);
  }
  return { initialHidden: hidden, animatedSelectors: animated, tokens, ids };
};

const selectorTokens = (selector: string): string[] => {
  const out: string[] = [];
  for (const m of selector.matchAll(/[#.]([A-Za-z_][\w-]*)/g)) {
    const token = m[1];
    if (token && !out.includes(token)) out.push(token);
  }
  return out;
};

// analyze_scroll_map often emits structural paths (`main>section:nth-of-type(2)>h2`)
// with no id/class tokens. The outermost section index is real ownership evidence,
// not a guess; out-of-range and nested-only paths stay unattributed.
const STRUCTURAL_SECTION = /(?:^|[>\s])section:nth-of-type\(\s*(\d+)\s*\)/i;

const structuralOwner = (selector: string, sectionCount: number): number => {
  const n = Number(STRUCTURAL_SECTION.exec(selector)?.[1]);
  return Number.isInteger(n) && n >= 1 && n <= sectionCount ? n - 1 : -1;
};

const sectionId = (section: RebuildSection, i: number): string =>
  section.id || section.className || `section-${i + 1}`;

const pushTrigger = (
  list: MotionTrigger[],
  trigger: MotionTrigger,
  allowSameRange = false,
  limit = MAX_SECTION_TRIGGERS,
): void => {
  if (list.length >= limit) return;
  if (allowSameRange) {
    list.push(trigger);
    return;
  }
  const key = `${trigger.selector}|${trigger.start}|${trigger.end}`;
  const found = list.find((t) => `${t.selector}|${t.start}|${t.end}` === key);
  if (!found) {
    list.push(trigger);
    return;
  }
  // Same target/range measured twice (anim + gsap row): fill gaps, never duplicate.
  if (found.scrub !== trigger.scrub || found.pin !== trigger.pin) return;
  found.durationMs ??= trigger.durationMs;
  found.ease ??= trigger.ease;
};

/**
 * Builds the per-section manifest. Census absent → DOM-only hints and
 * `measured:false`; census present → census triggers attributed to the one
 * section whose id/class tokens the selector names.
 */
export function buildMotionManifest(split: Split, census?: NormalizedCensus): MotionManifest {
  const sections = split.sections.sections ?? [];
  const scans = sections.map(scanSectionDom);
  const measured = census !== undefined;
  const result: SectionMotion[] = sections.map((section, i) => ({
    id: sectionId(section, i),
    component: `Section${String(i + 1).padStart(2, "0")}`,
    measured,
    triggers: [],
    initialHidden: scans[i]?.initialHidden ?? [],
    animatedSelectors: census ? [] : scans[i]?.animatedSelectors ?? [],
  }));

  if (!census) return { version: 1, measured: false, sections: result, pageTriggers: [], pageAnimatedSelectors: [] };

  const explicitIds = (selector: string): string[] =>
    [...selector.matchAll(/#([A-Za-z_][\w-]*)/g)].flatMap((m) => (m[1] ? [m[1]] : []));

  const owner = (selector: string): number => {
    const tokens = selectorTokens(selector);
    if (tokens.length === 0) return structuralOwner(selector, scans.length);
    // Unique ownership only: any token shared with another section makes the
    // selector ambiguous, even when one section contains more of its tokens.
    const hits = scans.flatMap((found, i) => (found && tokens.some((t) => found.tokens.has(t)) ? [i] : []));
    if (hits.length !== 1) return -1;
    const hit = hits[0] ?? -1;
    // An explicit #id owned by another section contradicts the winning tokens
    // (e.g. #a .grid .cell with .grid/.cell in #b): page-level, never guess.
    for (const id of explicitIds(selector)) {
      if (scans.some((found, i) => i !== hit && found?.ids.has(id))) return -1;
    }
    return hit;
  };

  const pageTriggers: MotionTrigger[] = [];
  const pageAnimatedSelectors: string[] = [];
  const pageAnimatedSeen = new Set<string>();
  const animatedSeen = new Set<string>();
  const addAnimated = (section: SectionMotion, selector: string) => {
    if (section.animatedSelectors.length >= MAX_SELECTORS || animatedSeen.has(`${section.id}::${selector}`)) return;
    animatedSeen.add(`${section.id}::${selector}`);
    section.animatedSelectors.push(selector);
  };
  const add = (index: number, trigger: MotionTrigger, allowSameRange = false) => {
    if (index === -1) {
      pushTrigger(pageTriggers, trigger, allowSameRange, MAX_PAGE_TRIGGERS);
      if (pageAnimatedSelectors.length < MAX_SELECTORS && !pageAnimatedSeen.has(trigger.selector)) {
        pageAnimatedSeen.add(trigger.selector);
        pageAnimatedSelectors.push(trigger.selector);
      }
      return;
    }
    const section = result[index];
    if (!section) return;
    pushTrigger(section.triggers, trigger, allowSameRange);
    addAnimated(section, trigger.selector);
  };

  const usedTriggers = new Set<number>();
  const usedCurves = new Set<number>();
  const seenSelectors = new Set<string>();

  for (const anim of census.anims) {
    seenSelectors.add(anim.selector);
    const triggerIndex = census.gsapTriggers.findIndex((t, i) => !usedTriggers.has(i) && t.selector === anim.selector);
    const trigger = triggerIndex === -1 ? null : census.gsapTriggers[triggerIndex];
    if (triggerIndex !== -1) usedTriggers.add(triggerIndex);
    const curveIndex = census.scrubCurves.findIndex((c, i) => !usedCurves.has(i) && c.selector === anim.selector);
    const curve = curveIndex === -1 ? null : census.scrubCurves[curveIndex];
    if (curveIndex !== -1) usedCurves.add(curveIndex);
    add(owner(anim.selector), {
      selector: anim.selector,
      start: trigger?.startPx ?? curve?.startPx ?? null,
      end: trigger?.endPx ?? curve?.endPx ?? null,
      scrub: trigger?.scrub ?? anim.scrub,
      pin: trigger?.pin ?? anim.pin,
      durationMs: anim.durationMs ?? trigger?.durationMs ?? null,
      ease: anim.easing ?? trigger?.easing ?? null,
    });
  }

  census.gsapTriggers.forEach((trigger, i) => {
    if (usedTriggers.has(i)) return;
    seenSelectors.add(trigger.selector);
    const curveIndex = census.scrubCurves.findIndex((c, ci) => !usedCurves.has(ci) && c.selector === trigger.selector);
    const curve = curveIndex === -1 ? null : census.scrubCurves[curveIndex];
    if (curveIndex !== -1) usedCurves.add(curveIndex);
    add(owner(trigger.selector), {
      selector: trigger.selector,
      start: trigger.startPx ?? curve?.startPx ?? null,
      end: trigger.endPx ?? curve?.endPx ?? null,
      scrub: trigger.scrub,
      pin: trigger.pin,
      durationMs: trigger.durationMs,
      ease: trigger.easing,
    });
  });

  census.scrubCurves.forEach((curve, i) => {
    if (usedCurves.has(i) || seenSelectors.has(curve.selector)) return;
    add(owner(curve.selector), {
      selector: curve.selector,
      start: curve.startPx,
      end: curve.endPx,
      scrub: true,
      pin: false,
      durationMs: null,
      ease: null,
    });
  });

  const easeFromEvidence = (easing: MotionEasingEvidence | null | undefined): string | null => {
    if (!easing || typeof easing !== "object") return null;
    if (easing.source === "exact" || easing.source === "fitted" || easing.source === "none") {
      if (typeof easing.normalized === "string" && easing.normalized.trim()) {
        return manifestLabel(easing.normalized, 80) || null;
      }
      if (typeof easing.raw === "string" && easing.raw.trim()) {
        return manifestLabel(easing.raw, 80) || null;
      }
    }
    return null;
  };
  const legacyPropsFromChannels = (channels: MotionPropertyChannel[]): string[] => {
    const out: string[] = [];
    for (const channel of channels) {
      if (!channel || typeof channel.property !== "string") continue;
      const prop = channel.property.startsWith("transform.") ? "transform" : channel.property;
      if (!SAFE_CSS_PROP_RE.test(prop) || out.includes(prop)) continue;
      if (out.length >= MAX_OBSERVED_PROPS) break;
      out.push(prop);
    }
    return out;
  };
  const mergeGapLists = (...lists: unknown[]): MotionGapCode[] => {
    const out: MotionGapCode[] = [];
    const seen = new Set<string>();
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const gap of list) {
        if (typeof gap !== "string" || seen.has(gap)) continue;
        seen.add(gap);
        out.push(gap as MotionGapCode);
      }
    }
    return out;
  };

  // Observed motion is measured directly, so it wins over census guesses for
  // the same selector: merge keyframes + range into the existing trigger when
  // present (keeping census duration/ease), otherwise add a new trigger.
  const markAnimated = (index: number, selector: string) => {
    if (index === -1) {
      if (pageAnimatedSelectors.length < MAX_SELECTORS && !pageAnimatedSeen.has(selector)) {
        pageAnimatedSeen.add(selector);
        pageAnimatedSelectors.push(selector);
      }
      return;
    }
    const section = result[index];
    if (section) addAnimated(section, selector);
  };
  const observedTracks = Array.isArray(census.observedTracks) ? census.observedTracks : [];
  for (const track of observedTracks) {
    if (!track || typeof track.selector !== "string" || track.selector === "") continue;
    const trackSelector = manifestLabel(track.selector);
    if (trackSelector === "") continue;
    const index = owner(trackSelector);
    const list = index === -1 ? pageTriggers : result[index]?.triggers;
    if (!list) continue;
    const keyframes = sanitizeObservedKeyframes(track.keyframes);
    const props = sanitizeObservedProps(track.props);
    const scrollMode: MotionTrigger["scrollMode"] =
      track.scrollMode === "element" ? "element" : track.scrollMode === "document" ? "document" : undefined;
    const rawScrollRoot = scrollMode === "element" ? manifestLabel(track.scrollRoot) : "";
    const staggerGroup = track.staggerGroup
      ? manifestLabel(track.staggerGroup, MAX_OBSERVED_VALUE_CHARS)
      : "";
    const matches = list.filter((t) => t.selector === trackSelector);
    const existing = matches[0];
    if (existing) {
      existing.durationMs ??= matches.find((t) => t.durationMs !== null)?.durationMs ?? null;
      existing.ease ??= matches.find((t) => t.ease !== null)?.ease ?? null;
      // Observed one-sample captures report scrub:false/pin:false; never erase
      // pin/scrub the census actually measured on the same trigger. A collapsed
      // observed range (start === end) must not overwrite measured scrub bounds
      // with a zero-length range that synthesis would replace with "bottom top".
      const effectiveScrub = existing.scrub || matches.some((t) => t.scrub) || track.scrub;
      const collapsedObserved = track.endPx <= track.startPx;
      if (!(effectiveScrub && collapsedObserved)) {
        existing.start = track.startPx;
        existing.end = track.endPx;
      }
      existing.scrub = effectiveScrub;
      existing.pin = existing.pin || matches.some((t) => t.pin) || track.pin;
      existing.keyframes = keyframes;
      existing.props = props;
      existing.motionKind = existing.scrub ? "scrub" : "enter";
      if (scrollMode === "element") {
        existing.scrollMode = "element";
        if (rawScrollRoot) existing.scrollRoot = rawScrollRoot;
      } else if (scrollMode === "document") {
        existing.scrollMode = "document";
        delete existing.scrollRoot;
      }
      if (staggerGroup) existing.staggerGroup = staggerGroup;
      else delete existing.staggerGroup;
      for (const duplicate of matches.slice(1)) {
        const at = list.indexOf(duplicate);
        if (at !== -1) list.splice(at, 1);
      }
      markAnimated(index, trackSelector);
      continue;
    }
    add(index, {
      selector: trackSelector,
      start: track.startPx,
      end: track.endPx,
      scrub: track.scrub,
      pin: track.pin,
      durationMs: null,
      ease: null,
      keyframes,
      props,
      motionKind: track.scrub ? "scrub" : "enter",
      ...(staggerGroup ? { staggerGroup } : {}),
      ...(scrollMode ? { scrollMode } : {}),
      ...(rawScrollRoot ? { scrollRoot: rawScrollRoot } : {}),
    });
  }

  let manifestEvidence: MotionEvidenceGraph | undefined;
  if (census.evidence !== undefined && census.evidence !== null) {
    try {
      const evidence = normalizeMotionEvidence(census.evidence).graph;
      manifestEvidence = evidence;
      const evidenceTriggersRaw = Array.isArray(evidence.triggers) ? evidence.triggers : [];
      const evidenceTracksRaw = Array.isArray(evidence.tracks) ? evidence.tracks : [];
      const validTracks: MotionTrackEvidence[] = [];
      const trackById = new Map<string, MotionTrackEvidence>();
      for (const rawTrack of evidenceTracksRaw) {
        if (!rawTrack || typeof rawTrack !== "object") continue;
        if (typeof rawTrack.selector !== "string" || rawTrack.selector === "") continue;
        validTracks.push(rawTrack);
        if (typeof rawTrack.id === "string" && rawTrack.id) trackById.set(rawTrack.id, rawTrack);
      }
      const validTriggers: MotionTriggerEvidence[] = [];
      for (const rawTrigger of evidenceTriggersRaw) {
        if (!rawTrigger || typeof rawTrigger !== "object") continue;
        if (typeof rawTrigger.selector !== "string" || rawTrigger.selector === "") continue;
        validTriggers.push(rawTrigger);
      }
      const triggerById = new Map<string, MotionTriggerEvidence>();
      for (const trigger of validTriggers) {
        if (typeof trigger.id === "string" && trigger.id) triggerById.set(trigger.id, trigger);
      }
      const timelineGroups = Array.isArray(evidence.timelines) ? evidence.timelines : [];
      const primaryTimelineTriggerIds = new Set<string>();
      for (const rawTimeline of timelineGroups) {
        if (!rawTimeline || typeof rawTimeline !== "object") continue;
        const triggerIds = Array.isArray(rawTimeline.triggerIds) ? rawTimeline.triggerIds : [];
        const primaryTriggerId = triggerIds.find(
          (id): id is string => typeof id === "string" && id.trim() !== "",
        );
        if (primaryTriggerId) primaryTimelineTriggerIds.add(primaryTriggerId);
      }
      const minStaggerIndexForTrigger = (trigger: MotionTriggerEvidence): number => {
        const trackIds = Array.isArray(trigger.trackIds) ? trigger.trackIds : [];
        let min = Number.POSITIVE_INFINITY;
        for (const id of trackIds) {
          const track = typeof id === "string" ? trackById.get(id) : undefined;
          if (typeof track?.staggerIndex === "number" && Number.isFinite(track.staggerIndex)) {
            min = Math.min(min, track.staggerIndex);
          }
        }
        return min;
      };
      const triggerParentRank = (trigger: MotionTriggerEvidence): number => {
        let score = 0;
        const trackIds = Array.isArray(trigger.trackIds) ? trigger.trackIds : [];
        if (trackIds.length > 1) score += 4;
        if (
          trackIds.some((id) => {
            const track = typeof id === "string" ? trackById.get(id) : undefined;
            return track !== undefined && track.selector !== trigger.selector;
          })
        ) {
          score += 10;
        }
        // A pinned stagger that begins on the ScrollTrigger element owns the
        // group; its track carries staggerIndex 0 when siblings tie on metadata.
        if (minStaggerIndexForTrigger(trigger) === 0) score += 1;
        if (trigger.mechanism === "gsap-scrolltrigger") score += 2;
        if (trigger.range?.snap) score += 6;
        if (trigger.range?.pin) score += 5;
        if (
          typeof trigger.range?.pinSpacingPx === "number" &&
          Number.isFinite(trigger.range.pinSpacingPx)
        ) {
          score += 3;
        }
        if (typeof trigger.timelineId === "string" && trigger.timelineId.trim()) score += 2;
        return score;
      };
      // A GSAP parent ScrollTrigger targeting child tracks must claim shared
      // tracks before child/scroll triggers so parent range/snap stay attached.
      const triggerScore = new Map<MotionTriggerEvidence, number>();
      const timelineGroupMaxScore = new Map<string, number>();
      for (const trigger of validTriggers) {
        const score = triggerParentRank(trigger);
        triggerScore.set(trigger, score);
        const timelineId = typeof trigger.timelineId === "string" ? trigger.timelineId.trim() : "";
        if (timelineId) {
          timelineGroupMaxScore.set(
            timelineId,
            Math.max(timelineGroupMaxScore.get(timelineId) ?? Number.NEGATIVE_INFINITY, score),
          );
        }
      }
      // Transitive sort key: the primary timeline trigger inherits its group's
      // peak precedence (so siblings in the same timeline cannot win ties by
      // score), while groups still compete by their real parent precedence.
      const orderedTriggers = validTriggers
        .map((trigger, index) => {
          const baseScore = triggerScore.get(trigger) ?? 0;
          const timelineId = typeof trigger.timelineId === "string" ? trigger.timelineId.trim() : "";
          const primary =
            typeof trigger.id === "string" && primaryTimelineTriggerIds.has(trigger.id);
          const score =
            primary && timelineId
              ? Math.max(baseScore, timelineGroupMaxScore.get(timelineId) ?? baseScore)
              : baseScore;
          return { trigger, index, score, primary };
        })
        .sort(
          (a, b) =>
            b.score - a.score ||
            Number(b.primary) - Number(a.primary) ||
            a.index - b.index,
        )
        .map((entry) => entry.trigger);
      const timelineParentSelector = new Map<string, string>();
      // evidence.timelines[].triggerIds names the primary owner trigger first
      // even when stagger siblings tie on rank and appear earlier in triggers.
      for (const rawTimeline of timelineGroups) {
        if (!rawTimeline || typeof rawTimeline !== "object") continue;
        const timelineId = typeof rawTimeline.id === "string" ? rawTimeline.id.trim() : "";
        if (!timelineId || timelineParentSelector.has(timelineId)) continue;
        const triggerIds = Array.isArray(rawTimeline.triggerIds) ? rawTimeline.triggerIds : [];
        for (const triggerId of triggerIds) {
          const owner = typeof triggerId === "string" ? triggerById.get(triggerId) : undefined;
          if (!owner) continue;
          const ownerSelector = manifestLabel(owner.selector);
          if (ownerSelector) {
            timelineParentSelector.set(timelineId, ownerSelector);
            break;
          }
        }
      }
      for (const trigger of orderedTriggers) {
        const timelineId =
          typeof trigger.timelineId === "string" ? trigger.timelineId.trim() : "";
        if (!timelineId || timelineParentSelector.has(timelineId)) continue;
        const trackIds = Array.isArray(trigger.trackIds) ? trigger.trackIds : [];
        const parentOfTrack = trackIds.some((id) => {
          const track = typeof id === "string" ? trackById.get(id) : undefined;
          return track !== undefined && track.selector !== trigger.selector;
        });
        const hasParentMetadata =
          (trigger.range?.snap !== null && trigger.range?.snap !== undefined) ||
          trigger.range?.pin === true ||
          (typeof trigger.range?.pinSpacingPx === "number" &&
            Number.isFinite(trigger.range.pinSpacingPx));
        if (!parentOfTrack && !hasParentMetadata) continue;
        if (!timelineParentSelector.has(timelineId)) {
          const ownerSelector = manifestLabel(trigger.selector);
          if (ownerSelector) timelineParentSelector.set(timelineId, ownerSelector);
        }
      }
      const usedTracks = new Set<MotionTrackEvidence>();
      const candidates: { trigger: MotionTriggerEvidence | null; track: MotionTrackEvidence | null }[] = [];
      for (const trigger of orderedTriggers) {
        const attached: MotionTrackEvidence[] = [];
        if (Array.isArray(trigger.trackIds)) {
          for (const id of trigger.trackIds) {
            const track = typeof id === "string" ? trackById.get(id) : undefined;
            if (!track || usedTracks.has(track)) continue;
            attached.push(track);
            usedTracks.add(track);
          }
        }
        if (attached.length === 0) {
          for (const track of validTracks) {
            if (usedTracks.has(track) || track.selector !== trigger.selector) continue;
            attached.push(track);
            usedTracks.add(track);
          }
        }
        if (attached.length === 0) candidates.push({ trigger, track: null });
        else for (const track of attached) candidates.push({ trigger, track });
      }
      for (const track of validTracks) {
        if (usedTracks.has(track)) continue;
        usedTracks.add(track);
        candidates.push({ trigger: null, track });
      }

      const evidenceOwners = new WeakMap<MotionTrigger, string>();
      const trackOwnerByTrackId = new Map<string, MotionTrigger>();
      const triggerOwnerByTriggerId = new Map<string, MotionTrigger>();
      for (const candidate of candidates) {
        try {
          const trigger = candidate.trigger;
          const track = candidate.track;
          if (!track && !trigger) continue;
          const rawSelector = track?.selector ?? trigger?.selector;
          const selector = manifestLabel(rawSelector);
          if (!selector) continue;
          const triggerSelector = trigger?.selector ? manifestLabel(trigger.selector) : "";
          const timelineIdForOwner =
            (typeof trigger?.timelineId === "string" && trigger.timelineId.trim()) ||
            (typeof track?.timelineId === "string" && track.timelineId.trim()) ||
            "";
          const timelineOwnerSelector = timelineIdForOwner
            ? timelineParentSelector.get(timelineIdForOwner)
            : undefined;
          const scrollTriggerSelector =
            triggerSelector && triggerSelector !== selector
              ? triggerSelector
              : timelineOwnerSelector && timelineOwnerSelector !== selector
                ? timelineOwnerSelector
                : "";
          const range = trigger?.range ?? null;
          const channels =
            track && Array.isArray(track.channels)
              ? track.channels.filter((c): c is MotionPropertyChannel => Boolean(c && typeof c === "object"))
              : [];
          const keyframes = track && Array.isArray(track.channels)
            ? legacyKeyframesFromTrack(track, 6)
            : [];
          const props = legacyPropsFromChannels(channels);
          const timing =
            (track && track.timing && typeof track.timing === "object" ? track.timing : null) ??
            (trigger && trigger.timing && typeof trigger.timing === "object" ? trigger.timing : null);
          const easing = timing?.easing ?? null;
          const candScrub = Boolean(range?.scrub) || trigger?.kind === "scroll-scrub";
          const candPin = Boolean(range?.pin);
          const candDuration =
            timing && typeof timing.durationMs === "number" && Number.isFinite(timing.durationMs)
              ? Math.max(0, timing.durationMs)
              : null;
          const candEase = easeFromEvidence(easing);
          const candSnap = range?.snap ?? null;
          const candPinSpacing =
            range && typeof range.pinSpacingPx === "number" && Number.isFinite(range.pinSpacingPx)
              ? Math.max(0, range.pinSpacingPx)
              : null;
          const candScrollMode: MotionTrigger["scrollMode"] | undefined =
            range?.scrollMode === "element" || range?.scrollMode === "document"
              ? range.scrollMode
              : undefined;
          const candScrollRoot =
            candScrollMode === "element" && typeof range?.scrollRoot === "string"
              ? manifestLabel(range.scrollRoot)
              : "";
          const rawStaggerGroup =
            typeof track?.staggerGroup === "string" && track.staggerGroup
              ? track.staggerGroup
              : typeof trigger?.staggerGroup === "string" && trigger.staggerGroup
                ? trigger.staggerGroup
                : "";
          const candStaggerGroup = rawStaggerGroup
            ? manifestLabel(rawStaggerGroup, MAX_OBSERVED_VALUE_CHARS)
            : "";
          const candTimelineId =
            (typeof track?.timelineId === "string" && track.timelineId) ||
            (typeof trigger?.timelineId === "string" && trigger.timelineId) ||
            "";
          const candTimelinePos =
            track?.timelinePositionMs ?? trigger?.timelinePositionMs ?? null;
          const candStaggerIndex =
            typeof track?.staggerIndex === "number" && Number.isFinite(track.staggerIndex)
              ? track.staggerIndex
              : undefined;
          const candStaggerMs =
            track?.timing !== undefined
              ? track.timing.staggerMs ?? null
              : trigger?.timing?.staggerMs ?? null;
          const candMechanism = trigger?.mechanism;
          const candProvenance = trigger?.provenance ?? track?.provenance;
          const candConfidence =
            typeof trigger?.confidence === "number" && Number.isFinite(trigger.confidence)
              ? Math.min(1, Math.max(0, trigger.confidence))
              : typeof track?.confidence === "number" && Number.isFinite(track.confidence)
                ? Math.min(1, Math.max(0, track.confidence))
                : undefined;
          const candGaps = mergeGapLists(
            trigger?.gaps,
            track?.gaps,
            ...channels.map((channel) => channel.gaps),
          );

          const index = owner(selector);
          const list = index === -1 ? pageTriggers : result[index]?.triggers;
          if (!list) continue;
          const matches = list.filter((t) => t.selector === selector);
          const evidenceIdentity =
            track && typeof track.id === "string" && track.id
              ? `track:${track.id}`
              : trigger && typeof trigger.id === "string" && trigger.id
                ? `trigger:${trigger.id}`
                : `candidate:${candidates.indexOf(candidate)}`;
          // A metadata-only child trigger can reference a track already claimed
          // by a parent trigger; merge into that owner only when it also matches
          // the owner's selector/trigger identity, not by shared trackId alone.
          const triggerIdentity =
            trigger && typeof trigger.id === "string" && trigger.id ? trigger.id : "";
          const triggerOwnedOwner = triggerIdentity
            ? triggerOwnerByTriggerId.get(triggerIdentity)
            : undefined;
          const referencedOwner =
            !track && trigger
              ? triggerOwnedOwner ??
                (Array.isArray(trigger.trackIds)
                  ? trigger.trackIds
                      .map((id) => (typeof id === "string" ? trackOwnerByTrackId.get(id) : undefined))
                      .find(
                        (owner): owner is MotionTrigger =>
                          owner !== undefined &&
                          (owner.selector === selector ||
                            (owner.scrollTriggerSelector ?? "") === triggerSelector),
                      )
                  : undefined)
              : undefined;
          const base =
            referencedOwner ??
            matches.find((m) => evidenceOwners.get(m) === evidenceIdentity) ??
            matches.find((m) => !evidenceOwners.has(m));
          if (!base) {
            const next: MotionTrigger = {
              selector,
              start: range?.startPx ?? null,
              end: range?.endPx ?? null,
              scrub: candScrub,
              pin: candPin,
              durationMs: candDuration,
              ease: candEase,
              ...(track || keyframes.length > 0 ? { keyframes } : {}),
              ...(track || props.length > 0 ? { props } : {}),
              motionKind: candScrub ? "scrub" : "enter",
              ...(candStaggerGroup ? { staggerGroup: candStaggerGroup } : {}),
              ...(candScrollMode ? { scrollMode: candScrollMode } : {}),
              ...(candScrollMode === "element" && candScrollRoot ? { scrollRoot: candScrollRoot } : {}),
              ...(scrollTriggerSelector ? { scrollTriggerSelector } : {}),
              ...(track ? { channels } : {}),
              ...(candMechanism ? { mechanism: candMechanism } : {}),
              ...(candTimelineId ? { timelineId: manifestLabel(candTimelineId, MAX_OBSERVED_VALUE_CHARS) } : {}),
              timelinePositionMs: candTimelinePos,
              ...(candStaggerIndex !== undefined ? { staggerIndex: candStaggerIndex } : {}),
              staggerMs: candStaggerMs,
              snap: candSnap,
              pinSpacingPx: candPinSpacing,
              ...(easing ? { easeEvidence: easing } : {}),
              ...(candProvenance ? { provenance: candProvenance } : {}),
              ...(candConfidence !== undefined ? { confidence: candConfidence } : {}),
              gaps: candGaps,
            };
            add(index, next, true);
            evidenceOwners.set(next, evidenceIdentity);
            if (track && typeof track.id === "string" && track.id) {
              trackOwnerByTrackId.set(track.id, next);
            }
            if (triggerIdentity) triggerOwnerByTriggerId.set(triggerIdentity, next);
            continue;
          }
          if (!evidenceOwners.has(base)) evidenceOwners.set(base, evidenceIdentity);
          if (track && typeof track.id === "string" && track.id) {
            trackOwnerByTrackId.set(track.id, base);
          }
          if (triggerIdentity && !triggerOwnerByTriggerId.has(triggerIdentity)) {
            triggerOwnerByTriggerId.set(triggerIdentity, base);
          }
          // Merge legacy duplicates for this selector, but keep other distinct
          // evidence tracks on the same element as separate MotionTriggers.
          const relatedMatches = [
            base,
            ...matches.filter(
              (m) =>
                m !== base &&
                (!evidenceOwners.has(m) || evidenceOwners.get(m) === evidenceIdentity),
            ),
          ];
          const existingRanges = relatedMatches.filter(
            (m) => typeof m.start === "number" && typeof m.end === "number",
          );
          const existingNonZeroMatch = existingRanges.find(
            (m) => (m.end as number) > (m.start as number),
          );
          const existingMeasuredRange = existingNonZeroMatch ?? existingRanges[0] ?? null;
          const existingStart =
            existingMeasuredRange?.start ?? relatedMatches.find((m) => m.start !== null)?.start ?? null;
          const existingEnd =
            existingMeasuredRange?.end ?? relatedMatches.find((m) => m.end !== null)?.end ?? null;
          const existingNonZero =
            typeof existingStart === "number" &&
            typeof existingEnd === "number" &&
            existingEnd > existingStart;
          const candStart = range?.startPx ?? null;
          const candEnd = range?.endPx ?? null;
          const candHasRange = candStart !== null || candEnd !== null;
          const candCollapsed =
            typeof candStart === "number" && typeof candEnd === "number" && candEnd <= candStart;
          // Metadata-only child triggers merge into the parent-owned trigger;
          // keep the parent's ScrollTrigger range/snap/spacing/owner intact.
          const preserveParentScrollConfig =
            referencedOwner !== undefined &&
            (Boolean(referencedOwner.scrollTriggerSelector) ||
              referencedOwner.pin === true ||
              (referencedOwner.snap !== null && referencedOwner.snap !== undefined) ||
              (typeof referencedOwner.pinSpacingPx === "number" &&
                Number.isFinite(referencedOwner.pinSpacingPx)));
          const parentScrollMode = base.scrollMode === "element" ? "element" : "document";
          const candEffectiveScrollMode =
            candScrollMode === "element" ? "element" : "document";
          const sameScroller =
            parentScrollMode === candEffectiveScrollMode &&
            (parentScrollMode !== "element" ||
              (base.scrollRoot ?? "") === (candScrollRoot ?? ""));
          let finalStart = existingStart;
          let finalEnd = existingEnd;
          if (preserveParentScrollConfig) {
            // Keep measured parent bounds, but fill null parent bounds from the
            // metadata-only child trigger only when both use the same scroller.
            const fallbackStart = sameScroller ? candStart : null;
            const fallbackEnd = sameScroller ? candEnd : null;
            finalStart = existingStart ?? fallbackStart ?? null;
            finalEnd = existingEnd ?? fallbackEnd ?? null;
          } else if (candHasRange && !(candCollapsed && existingNonZero)) {
            finalStart = candStart ?? existingStart;
            finalEnd = candEnd ?? existingEnd;
          }
          const finalScrub = base.scrub || relatedMatches.some((m) => m.scrub) || candScrub;
          const finalPin = base.pin || relatedMatches.some((m) => m.pin) || candPin;
          const existingDuration = relatedMatches.find((m) => m.durationMs !== null)?.durationMs ?? null;
          const finalDuration = candDuration !== null ? candDuration : existingDuration;
          const existingEase = relatedMatches.find((m) => m.ease !== null)?.ease ?? null;
          const finalEase = candEase ?? existingEase;
          const existingKeyframes = relatedMatches.find((m) => Array.isArray(m.keyframes))?.keyframes;
          const finalKeyframes = keyframes.length > 0 ? keyframes : existingKeyframes;
          const existingProps = relatedMatches.find((m) => Array.isArray(m.props))?.props;
          const finalProps = props.length > 0 ? props : existingProps;

          base.start = finalStart;
          base.end = finalEnd;
          base.scrub = finalScrub;
          base.pin = finalPin;
          base.durationMs = finalDuration;
          base.ease = finalEase;
          if (finalKeyframes !== undefined) base.keyframes = finalKeyframes;
          if (finalProps !== undefined) base.props = finalProps;
          base.motionKind = finalScrub ? "scrub" : "enter";
          if (candStaggerGroup) base.staggerGroup = candStaggerGroup;
          if (!preserveParentScrollConfig) {
            if (candScrollMode === "element") {
              base.scrollMode = "element";
              if (candScrollRoot) base.scrollRoot = candScrollRoot;
            } else if (candScrollMode === "document") {
              base.scrollMode = "document";
              delete base.scrollRoot;
            }
            if (scrollTriggerSelector) base.scrollTriggerSelector = scrollTriggerSelector;
          }
          if (
            track &&
            (channels.length > 0 ||
              !Array.isArray(base.channels) ||
              base.channels.length === 0)
          ) {
            base.channels = channels;
          }
          if (candMechanism) base.mechanism = candMechanism;
          if (candTimelineId) base.timelineId = manifestLabel(candTimelineId, MAX_OBSERVED_VALUE_CHARS);
          if (candTimelinePos !== null) base.timelinePositionMs = candTimelinePos;
          else if (base.timelinePositionMs === undefined) base.timelinePositionMs = null;
          if (candStaggerIndex !== undefined) base.staggerIndex = candStaggerIndex;
          if (candStaggerMs !== null) base.staggerMs = candStaggerMs;
          else if (base.staggerMs === undefined) base.staggerMs = null;
          if (!preserveParentScrollConfig) {
            if (candSnap !== null || base.snap === undefined) base.snap = candSnap;
            if (candPinSpacing !== null || base.pinSpacingPx === undefined) {
              base.pinSpacingPx = candPinSpacing;
            }
          }
          if (easing) base.easeEvidence = easing;
          if (candProvenance) base.provenance = candProvenance;
          if (candConfidence !== undefined) base.confidence = candConfidence;
          base.gaps = mergeGapLists(base.gaps, candGaps);

          for (const duplicate of relatedMatches) {
            if (duplicate === base) continue;
            const at = list.indexOf(duplicate);
            if (at !== -1) list.splice(at, 1);
          }
          markAnimated(index, selector);
        } catch {
          // Malformed evidence rows are skipped; the manifest build never throws.
        }
      }
    } catch {
      // Malformed evidence blocks are ignored; the manifest build never throws.
    }
  }

  const manifest: MotionManifest = {
    version: 1,
    measured: true,
    sections: result,
    pageTriggers,
    pageAnimatedSelectors,
  };
  if (manifestEvidence) {
    manifest.evidence = manifestEvidence;
    manifest.variants = Array.isArray(manifestEvidence.variants) ? manifestEvidence.variants : [];
  }
  return manifest;
}

export const motionManifestJson = (manifest: MotionManifest): string =>
  `${JSON.stringify(manifest, null, 2)}\n`;

/** Envelope returned by the build_motion_manifest tool. */
export interface MotionManifestScaffold {
  manifest: MotionManifest;
  measured: false;
  note: string;
  censusAnims: number;
  warnings: string[];
}

const SCAFFOLD_NOTE = "Scaffold from measured census; author motion before shipping.";

const tokenAfter = (selector: string, sigil: "#" | "."): string => {
  const m = new RegExp(`\\${sigil}([A-Za-z_][\\w-]*)`).exec(selector);
  return m?.[1] ?? "";
};

// The manifest only needs section identity + tag; a band label ("#hero.hero",
// ".pricing") or an explicit section selector supplies the id/class tokens the
// census attribution matches on. Markup is never available here, so DOM
// initial-state scanning has nothing to read — census triggers still attribute.
function scaffoldSection(label: string, selector: string | undefined, tag: string): RebuildSection {
  const source = selector ?? label;
  const id = tokenAfter(source, "#");
  const className = tokenAfter(source, ".");
  const safeTag = /^[A-Za-z][A-Za-z0-9-]*$/.test(tag) ? tag.toLowerCase() : "section";
  const attrs = `${id ? ` id="${id}"` : ""}${className ? ` class="${className}"` : ""}`;
  return {
    tag: safeTag,
    id,
    className,
    startTag: `<${safeTag}${attrs}>`,
    innerHtml: "",
    closeTag: `</${safeTag}>`,
    text: "",
  };
}

/**
 * Pure build_motion_manifest core: an analyze_page_structure result + an
 * analyze_scroll_map payload → motion.manifest.json scaffold. Never throws;
 * invalid input returns { error }. Best-effort sections use only a tag plus
 * the first #id/.class token from each band label (or `sections[].selector`).
 */
export function scaffoldMotionManifest(input: unknown): MotionManifestScaffold | { error: string } {
  try {
    const root = asRecord(input);
    const bandsRoot = asRecord(root?.bands);
    if (!bandsRoot || !Array.isArray(bandsRoot.bands)) {
      return { error: "bands: expected the structure inspector result object with bands[]" };
    }
    const explicit = root?.sections;
    if (explicit !== undefined && explicit !== null && !Array.isArray(explicit)) {
      return { error: "sections: expected an array of { label, selector? }" };
    }
    const sections: RebuildSection[] = [];
    if (Array.isArray(explicit) && explicit.length > 0) {
      for (const raw of explicit) {
        const row = asRecord(raw);
        const label = text(row?.label);
        if (!row || label === "") {
          return { error: "sections: each entry needs a non-empty label" };
        }
        sections.push(scaffoldSection(label, text(row.selector) || undefined, "section"));
      }
    } else {
      for (const raw of bandsRoot.bands) {
        const row = asRecord(raw);
        if (!row) continue;
        sections.push(scaffoldSection(text(row.label), undefined, text(row.tag) || "section"));
      }
    }
    if (sections.length === 0) return { error: "bands: no bands to scaffold from" };

    let censusRaw = root?.scrollCensus;
    const censusRecord = asRecord(censusRaw);
    if (root && root.evidence !== undefined && root.evidence !== null) {
      if (censusRecord) {
        if (censusRecord.evidence === undefined) {
          censusRaw = { ...censusRecord, evidence: root.evidence };
        }
      } else {
        censusRaw = { anims: [], gsapTriggers: [], evidence: root.evidence };
      }
    }
    const parsed = normalizeScrollCensus(censusRaw);
    if ("error" in parsed) return { error: parsed.error };

    const split: Split = {
      html: "",
      sections: { sections, detected: "generic" },
      styles: {
        tokensCss: "",
        headLinks: [],
        perSection: new Map(),
        sharedCss: "",
        siteCss: "",
        hoistedImports: [],
      },
      scripts: {
        cdns: [],
        externals: [],
        inlineJs: "",
        inlineBlocks: [],
        headInlineJs: [],
        headExternal: [],
        bodyScripts: [],
        timelineBlocks: [],
      },
      headTags: [],
      warnings: [],
      assetRefs: [],
      rehost: null,
    };
    const censusAnims = parsed.census.anims.length;
    const evidence = parsed.census.evidence;
    const hasMeasurement =
      censusAnims > 0 ||
      parsed.census.gsapTriggers.length > 0 ||
      parsed.census.scrubCurves.length > 0 ||
      parsed.census.observedTracks.length > 0 ||
      (evidence !== undefined && (evidence.triggers.length > 0 || evidence.tracks.length > 0));
    const warnings = [...parsed.warnings];
    if (!hasMeasurement) warnings.push("census has no anims or gsapTriggers: manifest.measured stays false");
    const manifest = buildMotionManifest(split, parsed.census);
    if (!hasMeasurement) {
      manifest.measured = false;
      for (const section of manifest.sections) section.measured = false;
    }
    return {
      manifest,
      measured: false,
      note: SCAFFOLD_NOTE,
      censusAnims,
      warnings,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
