// Generic observed-motion sampler: scrolls a live page through a bounded
// sweep and records computed-style changes, regardless of the animation
// mechanism (GSAP, WAAPI, CSS scroll/view timelines, IntersectionObserver /
// custom JS, Motion One, Lenis, inner scrollers). The reducer is pure so the
// page-side samples can be tested offline.

import { SCROLL_TO_SNIPPET } from "./page-probe.js";

export interface ObservedMotionKeyframe {
  progress: number;
  styles: Record<string, string>;
}

export interface ObservedMotionTrack {
  selector: string;
  tag: string;
  props: string[];
  startPx: number;
  endPx: number;
  scrub: boolean;
  pin: boolean;
  keyframes: ObservedMotionKeyframe[];
  source: "observed";
  staggerGroup?: string;
}

export interface ObservedMotionGroup {
  id: string;
  startPx: number;
  endPx: number;
  selectors: string[];
  kind: "stagger" | "shared-range";
}

export interface ObservedMotion {
  scrollMode: "document" | "element";
  scrollRoot?: string;
  maxScrollPx: number;
  steps: number;
  candidateCount: number;
  changedCount: number;
  tracks: ObservedMotionTrack[];
  groups: ObservedMotionGroup[];
  truncated: boolean;
  limitations: string[];
  note?: string;
}

export interface ObservedMotionRawCandidate {
  selector: string;
  tag: string;
  styles: Record<string, string>;
}

export interface ObservedMotionRawStepRow {
  index: number;
  props: Record<string, string>;
}

export interface ObservedMotionRawStep {
  y: number;
  rows: ObservedMotionRawStepRow[];
  truncated?: boolean;
  error?: string;
}

export interface ObservedMotionRawCapture {
  scrollMode: "document" | "element";
  scrollRoot?: string;
  maxScrollPx: number;
  steps?: number;
  candidates: ObservedMotionRawCandidate[];
  stepSamples: ObservedMotionRawStep[];
  truncated?: boolean;
  limitations?: string[];
  note?: string;
}

export interface ObservedMotionRawInit {
  candidates: ObservedMotionRawCandidate[];
  truncated: boolean;
  error?: string;
}

export interface ObservedMotionRawStepResult {
  scrollY: number;
  rows: ObservedMotionRawStepRow[];
  truncated: boolean;
  error?: string;
}

// 14 watched computed properties (order is part of the deterministic output:
// track.props and keyframe style keys follow this order).
export const OBSERVED_PROPS = [
  "transform",
  "opacity",
  "filter",
  "clip-path",
  "translate",
  "rotate",
  "scale",
  "color",
  "background-color",
  "width",
  "height",
  "border-radius",
  "letter-spacing",
  "stroke-dashoffset",
] as const;

export type ObservedProp = (typeof OBSERVED_PROPS)[number];

export const OBSERVED_MOTION_DEFAULT_STEPS = 15;
export const OBSERVED_MOTION_MIN_STEPS = 5;
export const OBSERVED_MOTION_MAX_STEPS = 25;
export const OBSERVED_MOTION_SETTLE_MS = 200;
export const OBSERVED_MOTION_MAX_CANDIDATES = 800;
export const OBSERVED_MOTION_MAX_ROWS_PER_STEP = 120;
export const OBSERVED_MOTION_MAX_TOTAL_ROWS = 1800;
export const OBSERVED_MOTION_MAX_TRACKS = 60;
export const OBSERVED_MOTION_MAX_GROUPS = 20;
export const OBSERVED_MOTION_MAX_KEYFRAMES = 6;
export const OBSERVED_MOTION_MAX_VALUE_CHARS = 120;
export const OBSERVED_MOTION_MAX_SELECTOR_CHARS = 200;
export const OBSERVED_MOTION_MAX_TAG_CHARS = 40;
export const OBSERVED_MOTION_BASE_LIMITATION =
  "computed styles sampled only at bounded scroll positions; canvas/WebGL internals, easing, duration and pinning are not measured";

// Runs IN THE PAGE via page.evaluate. Active-scroller detection for the
// observed sweep: document, body-scroller (html clipped + body overflow) and
// inner element scrollers. Sets data-__probe_scrollroot on the element root so
// SCROLL_TO_SNIPPET can drive it; OBSERVED_MOTION_CLEANUP_SNIPPET removes the
// marker in finally. Plain function expression, no arrows, zero outer refs.
export const OBSERVED_MOTION_ROOT_SNIPPET = function (): {
  mode: "document" | "element";
  scrollRoot?: string;
  scrollHeight: number;
  clientHeight: number;
  maxScroll: number;
} {
  const g = globalThis as any;
  const doc = g.document;
  const de = doc && doc.documentElement ? doc.documentElement : null;
  const body = doc && doc.body ? doc.body : null;
  const vh = Number(g.innerHeight || (de && de.clientHeight) || 0);
  const vw = Number(g.innerWidth || (de && de.clientWidth) || 0);
  function removeMarkers(): void {
    try {
      const stale = doc.querySelectorAll("[data-__probe_scrollroot]");
      for (let i = 0; i < stale.length && i < 10; i++) {
        try {
          stale[i].removeAttribute("data-__probe_scrollroot");
        } catch {}
      }
    } catch {}
  }
  removeMarkers();
  function labelOf(el: any): string {
    let label = String((el && el.tagName) || "").toLowerCase() || "element";
    if (el && el.id) label += "#" + String(el.id).slice(0, 60);
    try {
      const cl = el && el.classList;
      if (cl && cl.length) label += "." + String(cl[0]).slice(0, 60);
    } catch {}
    return label.slice(0, 120);
  }
  let htmlOy = "";
  try {
    const hs = g.getComputedStyle(de);
    htmlOy = String((hs && hs.overflowY) || "");
  } catch {}
  let bodyOy = "";
  try {
    const bs = body ? g.getComputedStyle(body) : null;
    bodyOy = String((bs && bs.overflowY) || "");
  } catch {}
  const deSh = Number(de && de.scrollHeight) || 0;
  const bodySh = Number(body && body.scrollHeight) || 0;
  const bodyCh = Number(body && body.clientHeight) || 0;
  const docHeight = Math.max(deSh, bodySh, vh);
  const htmlClipped = htmlOy === "hidden" || htmlOy === "clip";
  const bodyScrollable =
    !!body &&
    (bodyOy === "auto" || bodyOy === "scroll") &&
    bodyCh > 0 &&
    bodySh > bodyCh + 4;
  let scroller: any = null;
  if (bodyScrollable && htmlClipped) {
    scroller = body;
  } else if (!(docHeight > vh + 4) && bodyScrollable) {
    scroller = body;
  } else if (!(docHeight > vh + 4)) {
    try {
      const all = doc.querySelectorAll("*");
      const total = Number(all && all.length) || 0;
      let bestArea = 0;
      for (let i = 0; i < total && i < 4000; i++) {
        const el = all[i];
        if (!el || el === body || el === de) continue;
        let sh = 0;
        let ch = 0;
        try {
          sh = Number(el.scrollHeight) || 0;
          ch = Number(el.clientHeight) || 0;
        } catch {
          continue;
        }
        if (!(sh > ch + 4)) continue;
        let s: any = null;
        try {
          s = g.getComputedStyle(el);
        } catch {
          continue;
        }
        if (!s) continue;
        const oy = String(s.overflowY);
        if (oy !== "auto" && oy !== "scroll") continue;
        if (String(s.display) === "none" || String(s.visibility) === "hidden") continue;
        let r: any = null;
        try {
          r = el.getBoundingClientRect();
        } catch {
          continue;
        }
        const w = Number(r && r.width) || 0;
        const h = Number(r && r.height) || 0;
        if (w <= 0 || h <= 0) continue;
        const left = Number(r && (r.left !== undefined ? r.left : r.x)) || 0;
        const top = Number(r && (r.top !== undefined ? r.top : r.y)) || 0;
        const visibleW = Math.max(0, Math.min(left + w, vw) - Math.max(left, 0));
        const visibleH = Math.max(0, Math.min(top + h, vh) - Math.max(top, 0));
        if (visibleW <= 0 || visibleH <= 0) continue;
        const area = visibleW * visibleH;
        if (area > bestArea) {
          bestArea = area;
          scroller = el;
        }
      }
    } catch {}
  }
  if (scroller) {
    try {
      scroller.setAttribute("data-__probe_scrollroot", "1");
    } catch {}
    const sh = Number(scroller.scrollHeight) || 0;
    const ch = Number(scroller.clientHeight) || 0;
    return {
      mode: "element",
      scrollRoot: labelOf(scroller),
      scrollHeight: Math.round(sh),
      clientHeight: Math.round(ch),
      maxScroll: Math.max(0, Math.round(sh - ch)),
    };
  }
  return {
    mode: "document",
    scrollHeight: Math.round(docHeight),
    clientHeight: Math.round(vh),
    maxScroll: Math.max(0, Math.round(docHeight - vh)),
  };
};

// Runs IN THE PAGE once at the top of the page: collects up to maxCandidates
// visible/layout elements in DOM order with stable selector paths and stores
// their baseline computed styles in a random non-writable global key. Returns
// only candidate metadata + baseline values so every later step is change-only.
export const OBSERVED_MOTION_INIT_SNIPPET = function (arg: {
  key: string;
  maxCandidates: number;
  props: string[];
  mode?: string;
}): ObservedMotionRawInit {
  const g = globalThis as any;
  const doc = g.document;
  const out: ObservedMotionRawInit = { candidates: [], truncated: false };
  if (!doc) return out;
  const props: string[] = Array.isArray(arg && arg.props) ? arg.props.slice(0, 32) : [];
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  const limit = Math.max(1, Math.min(1000, Math.floor(Number(arg && arg.maxCandidates) || 800)));
  const skipTags: Record<string, boolean> = {
    SCRIPT: true,
    STYLE: true,
    NOSCRIPT: true,
    TEMPLATE: true,
    META: true,
    LINK: true,
    TITLE: true,
    BASE: true,
    HEAD: true,
    SOURCE: true,
    TRACK: true,
    PARAM: true,
    BR: true,
    WBR: true,
  };
  function escapeIdent(v: any): string {
    try {
      if (g.CSS && typeof g.CSS.escape === "function") return String(g.CSS.escape(String(v)));
    } catch {}
    return String(v).replace(/[^A-Za-z0-9_-]/g, function (c: string) {
      return "\\" + c;
    });
  }
  function selPath(el: any): string {
    const parts: string[] = [];
    let node = el;
    for (let depth = 0; node && depth < 6; depth++) {
      const tag = String(node.tagName || "*").toLowerCase();
      let part = tag;
      let id = "";
      try {
        id = node.id ? String(node.id).trim() : "";
      } catch {}
      if (id) {
        part += "#" + escapeIdent(id.slice(0, 60));
      } else {
        try {
          const cl = node.classList;
          if (cl && cl.length > 0) {
            const cls = String(cl[0] || "").trim();
            if (cls) part += "." + escapeIdent(cls.slice(0, 60));
          }
        } catch {}
        try {
          const parent = node.parentElement;
          if (parent) {
            const kids = parent.children;
            const same: any[] = [];
            for (let i = 0; kids && i < kids.length; i++) {
              if (String(kids[i].tagName) === String(node.tagName)) same.push(kids[i]);
            }
            if (same.length > 1) {
              const idx = same.indexOf(node);
              part += ":nth-of-type(" + (idx >= 0 ? idx + 1 : 1) + ")";
            }
          }
        } catch {}
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(">").slice(0, 200);
  }
  function snapshot(el: any): Record<string, string> {
    const styles: Record<string, string> = {};
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {
      return styles;
    }
    if (!cs) return styles;
    for (let i = 0; i < props.length; i++) {
      const prop = props[i];
      try {
        const v = cs.getPropertyValue(prop);
        styles[prop] = String(v === undefined || v === null ? "" : v).slice(0, 120);
      } catch {}
    }
    return styles;
  }
  let all: any[] = [];
  try {
    const rootEl = doc.body || doc.documentElement;
    all = rootEl && rootEl.querySelectorAll ? Array.from(rootEl.querySelectorAll("*")) : [];
  } catch {
    all = [];
  }
  const stateCands: { el: any; selector: string; tag: string; last: Record<string, string> }[] = [];
  const seen: Record<string, boolean> = {};
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if (!el || el.nodeType !== 1) continue;
    if (el === doc.body || el === doc.documentElement) continue;
    const up = String(el.tagName || "").toUpperCase();
    if (skipTags[up]) continue;
    let rects = 1;
    try {
      if (typeof el.getClientRects === "function") rects = el.getClientRects().length;
    } catch {}
    if (!rects) continue;
    const selector = selPath(el);
    if (!selector || seen[selector]) continue;
    if (stateCands.length >= limit) {
      out.truncated = true;
      continue;
    }
    seen[selector] = true;
    const tag = String(el.tagName || "*").toLowerCase().slice(0, 40);
    const styles = snapshot(el);
    stateCands.push({ el: el, selector: selector, tag: tag, last: Object.assign({}, styles) });
    out.candidates.push({ selector: selector, tag: tag, styles: styles });
  }
  const state = {
    props: props,
    mode: arg && arg.mode === "element" ? "element" : "document",
    candidates: stateCands,
  };
  let stored = false;
  if (key) {
    try {
      Object.defineProperty(g, key, {
        value: state,
        writable: false,
        configurable: true,
        enumerable: false,
      });
      stored = true;
    } catch {}
    if (!stored) {
      try {
        g[key] = state;
      } catch {}
    }
  }
  return out;
};

// Runs IN THE PAGE once per scroll position: compares every stored candidate's
// 14 watched computed properties against its last snapshot and returns only
// the elements that changed (changed props only). Rows are capped at maxRows,
// but `last` keeps updating for every candidate so the next step stays honest;
// hitting the cap sets truncated. Plain function, no arrows, no outer refs.
export const OBSERVED_MOTION_STEP_SNIPPET = function (arg: {
  key: string;
  maxRows: number;
}): ObservedMotionRawStepResult {
  const g = globalThis as any;
  const doc = g.document;
  const empty: ObservedMotionRawStepResult = { scrollY: 0, rows: [], truncated: false };
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  let state: any = null;
  try {
    state = g[key];
  } catch {}
  if (!state || !Array.isArray(state.candidates)) {
    return { scrollY: 0, rows: [], truncated: false, error: "sampler-state-missing" };
  }
  const maxRows = Math.max(1, Math.min(500, Math.floor(Number(arg && arg.maxRows) || 120)));
  let scrollY = 0;
  try {
    if (state.mode === "element") {
      const scroller = doc ? doc.querySelector("[data-__probe_scrollroot]") : null;
      scrollY = scroller ? Number(scroller.scrollTop) || 0 : 0;
    } else {
      scrollY = Number(g.scrollY) || Number(g.pageYOffset) || 0;
    }
  } catch {
    scrollY = 0;
  }
  const props: string[] = Array.isArray(state.props) ? state.props : [];
  const rows: { index: number; props: Record<string, string> }[] = [];
  let truncated = false;
  for (let i = 0; i < state.candidates.length; i++) {
    const cand = state.candidates[i];
    if (!cand || !cand.el || cand.el.isConnected === false) continue;
    let cs: any = null;
    try {
      cs = g.getComputedStyle(cand.el);
    } catch {
      continue;
    }
    if (!cs) continue;
    const last = cand.last || (cand.last = {});
    const diff: Record<string, string> = {};
    let any = false;
    for (let p = 0; p < props.length; p++) {
      const prop = props[p];
      let value = "";
      try {
        const raw = cs.getPropertyValue(prop);
        value = String(raw === undefined || raw === null ? "" : raw).slice(0, 120);
      } catch {
        continue;
      }
      if (last[prop] !== value) {
        last[prop] = value;
        diff[prop] = value;
        any = true;
      }
    }
    if (!any) continue;
    if (rows.length < maxRows) rows.push({ index: i, props: diff });
    else truncated = true;
  }
  return {
    scrollY: Number.isFinite(scrollY) ? Math.round(scrollY * 100) / 100 : 0,
    rows: rows,
    truncated: truncated,
  };
};

// Runs IN THE PAGE in finally: deletes the random sampler key and removes the
// scroll-root marker set by OBSERVED_MOTION_ROOT_SNIPPET.
export const OBSERVED_MOTION_CLEANUP_SNIPPET = function (arg: { key: string }): void {
  const g = globalThis as any;
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  try {
    if (key) delete g[key];
  } catch {}
  try {
    const doc = g.document;
    if (doc) {
      const stale = doc.querySelectorAll("[data-__probe_scrollroot]");
      for (let i = 0; i < stale.length && i < 10; i++) {
        try {
          stale[i].removeAttribute("data-__probe_scrollroot");
        } catch {}
      }
    }
  } catch {}
};

const WATCHED = OBSERVED_PROPS;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const finiteNumber = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const clipText = (v: unknown, max: number): string =>
  typeof v === "string" ? v.slice(0, max) : "";
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

function clampSteps(value: unknown): number {
  const n = finiteNumber(value);
  if (n === null) return OBSERVED_MOTION_DEFAULT_STEPS;
  return Math.max(
    OBSERVED_MOTION_MIN_STEPS,
    Math.min(OBSERVED_MOTION_MAX_STEPS, Math.round(n)),
  );
}

function sanitizeRawRows(rows: unknown): ObservedMotionRawStepRow[] {
  if (!Array.isArray(rows)) return [];
  const out: ObservedMotionRawStepRow[] = [];
  for (const rawRow of rows) {
    if (!isObject(rawRow)) continue;
    const index = rawRow.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) continue;
    const rawProps = rawRow.props;
    if (!isObject(rawProps)) continue;
    const props: Record<string, string> = {};
    let any = false;
    for (const prop of WATCHED) {
      if (!Object.prototype.hasOwnProperty.call(rawProps, prop)) continue;
      const value = rawProps[prop];
      if (typeof value !== "string" && typeof value !== "number") continue;
      props[prop] = String(value).slice(0, OBSERVED_MOTION_MAX_VALUE_CHARS);
      any = true;
    }
    if (any) out.push({ index, props });
  }
  return out;
}

// PURE reducer: raw per-step samples + metadata -> ObservedMotion. Never
// throws; malformed rows are skipped, caps set truncated + limitations, and
// track order follows DOM candidate order.
export function reduceObservedMotion(raw: ObservedMotionRawCapture): ObservedMotion {
  const source: Record<string, unknown> = isObject(raw) ? (raw as unknown as Record<string, unknown>) : {};
  const mode: "document" | "element" = source.scrollMode === "element" ? "element" : "document";
  const rawCandidates = Array.isArray(source.candidates) ? source.candidates : [];
  const rawSteps = Array.isArray(source.stepSamples) ? source.stepSamples : [];
  const rawLimitations = Array.isArray(source.limitations) ? source.limitations : [];
  const rawTruncated = source.truncated === true;
  const rawMaxScroll = Math.max(0, Math.round(finiteNumber(source.maxScrollPx) ?? 0));

  const limitations: string[] = [];
  const addLimitation = (message: string): void => {
    const clean = message.trim().slice(0, 300);
    if (clean && !limitations.includes(clean)) limitations.push(clean);
  };
  addLimitation(OBSERVED_MOTION_BASE_LIMITATION);
  for (const lim of rawLimitations.slice(0, 20)) {
    if (typeof lim === "string") addLimitation(lim);
  }
  let truncated = rawTruncated;

  interface Candidate {
    selector: string;
    tag: string;
    initial: Record<string, string>;
  }
  const candidates: (Candidate | null)[] = [];
  let candidateCount = 0;
  for (let i = 0; i < rawCandidates.length; i++) {
    if (i >= OBSERVED_MOTION_MAX_CANDIDATES) {
      truncated = true;
      continue;
    }
    const row = rawCandidates[i];
    if (!isObject(row)) {
      candidates.push(null);
      continue;
    }
    const selector = clipText(
      typeof row.selector === "string" ? row.selector.trim() : "",
      OBSERVED_MOTION_MAX_SELECTOR_CHARS,
    );
    if (!selector) {
      candidates.push(null);
      continue;
    }
    const tag =
      clipText(
        typeof row.tag === "string" ? row.tag.trim().toLowerCase() : "",
        OBSERVED_MOTION_MAX_TAG_CHARS,
      ) || "element";
    const stylesIn = isObject(row.styles) ? row.styles : {};
    const initial: Record<string, string> = {};
    for (const prop of WATCHED) {
      const value = stylesIn[prop];
      initial[prop] =
        typeof value === "string" || typeof value === "number"
          ? String(value).slice(0, OBSERVED_MOTION_MAX_VALUE_CHARS)
          : "";
    }
    candidates.push({ selector, tag, initial });
    candidateCount++;
  }
  if (rawCandidates.length > OBSERVED_MOTION_MAX_CANDIDATES) {
    addLimitation(
      `observed candidate cap reached (${OBSERVED_MOTION_MAX_CANDIDATES}); later DOM elements were not sampled`,
    );
  }

  interface EventRow {
    sampleIndex: number;
    y: number;
    diff: Record<string, string>;
  }
  const positions: number[] = [];
  const events: EventRow[][] = candidates.map(function () {
    return [];
  });
  const current: Record<string, string>[] = candidates.map(function (c) {
    return c ? Object.assign({}, c.initial) : {};
  });
  let lastY = 0;
  for (let s = 0; s < rawSteps.length; s++) {
    const sample = isObject(rawSteps[s]) ? (rawSteps[s] as Record<string, unknown>) : {};
    const rawY = finiteNumber(sample.y);
    const y = round2(Math.max(0, rawY === null ? lastY : rawY));
    lastY = y;
    positions.push(y);
    const rows = Array.isArray(sample.rows) ? sample.rows : [];
    const diffs = new Map<number, Record<string, string>>();
    for (const rawRow of rows) {
      if (!isObject(rawRow)) continue;
      const idx = rawRow.index;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) continue;
      if (idx >= candidates.length) continue;
      const cand = candidates[idx];
      if (!cand) continue;
      const rawProps = rawRow.props;
      if (!isObject(rawProps)) continue;
      let diff: Record<string, string> | null = diffs.get(idx) ?? null;
      for (const prop of WATCHED) {
        if (!Object.prototype.hasOwnProperty.call(rawProps, prop)) continue;
        const rawValue = rawProps[prop];
        if (typeof rawValue !== "string" && typeof rawValue !== "number") continue;
        const value = String(rawValue).slice(0, OBSERVED_MOTION_MAX_VALUE_CHARS);
        if (current[idx][prop] === value) continue;
        current[idx][prop] = value;
        if (!diff) {
          diff = {};
          diffs.set(idx, diff);
        }
        diff[prop] = value;
      }
    }
    const ordered = Array.from(diffs.entries()).sort(function (a, b) {
      return a[0] - b[0];
    });
    for (const entry of ordered) {
      const idx = entry[0];
      events[idx].push({ sampleIndex: s, y, diff: entry[1] });
    }
  }
  const maxScrollPx =
    rawMaxScroll > 0
      ? rawMaxScroll
      : round2(positions.length > 0 ? positions[positions.length - 1] ?? 0 : 0);

  const changedIndices: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (events[i].length > 0) changedIndices.push(i);
  }
  const changedCount = changedIndices.length;
  if (changedCount > OBSERVED_MOTION_MAX_TRACKS) {
    truncated = true;
    addLimitation(
      `observed tracks capped at ${OBSERVED_MOTION_MAX_TRACKS} (${changedCount} changed elements)`,
    );
  }

  const tracks: ObservedMotionTrack[] = [];
  let compressedKeyframes = false;
  for (const idx of changedIndices.slice(0, OBSERVED_MOTION_MAX_TRACKS)) {
    const cand = candidates[idx];
    if (!cand) continue;
    const evs = events[idx];
    const changedSet = new Set<string>();
    for (const ev of evs) {
      for (const prop of WATCHED) {
        if (Object.prototype.hasOwnProperty.call(ev.diff, prop)) changedSet.add(prop);
      }
    }
    const trackProps = WATCHED.filter(function (prop) {
      return changedSet.has(prop);
    });
    if (trackProps.length === 0) continue;

    const firstChangeSample = evs[0].sampleIndex;
    const lastChangeSample = evs[evs.length - 1].sampleIndex;
    const startPx = round2(evs[0].y);
    const lastChangeY = evs[evs.length - 1].y;
    const endPx =
      positions.length > 0 && lastChangeSample === positions.length - 1
        ? Math.max(maxScrollPx, round2(lastChangeY))
        : round2(lastChangeY);
    const scrub = evs.length >= 2;

    // Keyframe states: baseline initial state at progress 0, then the state
    // after each sampled change. Only changed props appear in each frame.
    const state: Record<string, string> = {};
    for (const prop of trackProps) state[prop] = cand.initial[prop] ?? "";
    const frameStyles: Record<string, string>[] = [
      Object.assign({}, state),
    ];
    const frameYs: number[] = [];
    for (const ev of evs) {
      for (const prop of trackProps) {
        if (Object.prototype.hasOwnProperty.call(ev.diff, prop)) {
          state[prop] = ev.diff[prop] ?? "";
        }
      }
      frameStyles.push(Object.assign({}, state));
      frameYs.push(ev.y);
    }
    const anchorY =
      firstChangeSample > 0
        ? positions[firstChangeSample - 1] ?? 0
        : positions[firstChangeSample] ?? evs[0].y;
    const progressEndY = evs[evs.length - 1].y;
    let progresses: number[] = [0];
    if (progressEndY > anchorY) {
      for (const ev of evs) {
        const p = Math.min(1, Math.max(0, (ev.y - anchorY) / (progressEndY - anchorY)));
        progresses.push(round4(p));
      }
      progresses[progresses.length - 1] = 1;
    } else {
      progresses = frameStyles.map(function (_v, i) {
        return round4(i / (frameStyles.length - 1));
      });
    }
    let increasing = true;
    for (let i = 1; i < progresses.length; i++) {
      if (!(progresses[i]! > progresses[i - 1]!)) {
        increasing = false;
        break;
      }
    }
    if (!increasing) {
      progresses = frameStyles.map(function (_v, i) {
        return round4(i / (frameStyles.length - 1));
      });
    }
    progresses[0] = 0;
    progresses[progresses.length - 1] = 1;

    let frames: ObservedMotionKeyframe[] = frameStyles.map(function (styles, i) {
      const cleaned: Record<string, string> = {};
      for (const prop of trackProps) {
        cleaned[prop] = (styles[prop] ?? "").slice(0, OBSERVED_MOTION_MAX_VALUE_CHARS);
      }
      return { progress: progresses[i] ?? 0, styles: cleaned };
    });
    if (frames.length > OBSERVED_MOTION_MAX_KEYFRAMES) {
      compressedKeyframes = true;
      const lastIndex = frames.length - 1;
      const picks: number[] = [0];
      for (let k = 1; k < OBSERVED_MOTION_MAX_KEYFRAMES - 1; k++) {
        picks.push(Math.round((lastIndex * k) / (OBSERVED_MOTION_MAX_KEYFRAMES - 1)));
      }
      picks.push(lastIndex);
      const unique = Array.from(new Set(picks)).sort(function (a, b) {
        return a - b;
      });
      frames = unique.map(function (i) {
        return frames[i]!;
      });
    }
    tracks.push({
      selector: cand.selector,
      tag: cand.tag,
      props: trackProps.slice(),
      startPx,
      endPx,
      scrub,
      pin: false,
      keyframes: frames,
      source: "observed",
    });
  }
  if (compressedKeyframes) {
    addLimitation(
      `observed keyframes compressed to at most ${OBSERVED_MOTION_MAX_KEYFRAMES} per track`,
    );
  }

  // Group detection: tracks with the same props signature and similar start/end
  // range (within max(24px, 5% maxScroll)) form stagger groups (>=3); remaining
  // tracks sharing a similar range regardless of props form shared-range groups.
  const tolerance = Math.max(24, Math.round(maxScrollPx * 0.05));
  const rangeNear = function (a: ObservedMotionTrack, b: ObservedMotionTrack): boolean {
    return (
      Math.abs(a.startPx - b.startPx) <= tolerance &&
      Math.abs(a.endPx - b.endPx) <= tolerance
    );
  };
  const signature = function (track: ObservedMotionTrack): string {
    return track.props.slice().sort().join(",");
  };
  const groups: ObservedMotionGroup[] = [];
  const assigned: boolean[] = tracks.map(function () {
    return false;
  });
  let staggerCount = 0;
  let sharedCount = 0;
  let groupCapHit = false;
  for (let i = 0; i < tracks.length; i++) {
    if (assigned[i]) continue;
    const base = tracks[i]!;
    const sig = signature(base);
    const members: number[] = [i];
    for (let j = i + 1; j < tracks.length; j++) {
      if (assigned[j]) continue;
      const other = tracks[j]!;
      if (signature(other) !== sig) continue;
      if (!rangeNear(base, other)) continue;
      members.push(j);
    }
    if (members.length < 3) continue;
    if (groups.length >= OBSERVED_MOTION_MAX_GROUPS) {
      groupCapHit = true;
      break;
    }
    const id = "stagger-" + ++staggerCount;
    let startPx = tracks[members[0]!]!.startPx;
    let endPx = tracks[members[0]!]!.endPx;
    const selectors: string[] = [];
    for (const m of members) {
      const track = tracks[m]!;
      assigned[m] = true;
      track.staggerGroup = id;
      selectors.push(track.selector);
      startPx = Math.min(startPx, track.startPx);
      endPx = Math.max(endPx, track.endPx);
    }
    groups.push({ id, startPx, endPx, selectors, kind: "stagger" });
  }
  if (!groupCapHit) {
    for (let i = 0; i < tracks.length; i++) {
      if (assigned[i]) continue;
      const base = tracks[i]!;
      const members: number[] = [i];
      for (let j = i + 1; j < tracks.length; j++) {
        if (assigned[j]) continue;
        if (!rangeNear(base, tracks[j]!)) continue;
        members.push(j);
      }
      if (members.length < 3) continue;
      if (groups.length >= OBSERVED_MOTION_MAX_GROUPS) {
        groupCapHit = true;
        break;
      }
      const id = "shared-" + ++sharedCount;
      let startPx = tracks[members[0]!]!.startPx;
      let endPx = tracks[members[0]!]!.endPx;
      const selectors: string[] = [];
      for (const m of members) {
        const track = tracks[m]!;
        assigned[m] = true;
        selectors.push(track.selector);
        startPx = Math.min(startPx, track.startPx);
        endPx = Math.max(endPx, track.endPx);
      }
      groups.push({ id, startPx, endPx, selectors, kind: "shared-range" });
    }
  }
  if (groupCapHit) {
    truncated = true;
    addLimitation(`observed groups capped at ${OBSERVED_MOTION_MAX_GROUPS}`);
  }

  const rawStepsCount = finiteNumber(source.steps);
  const steps =
    rawStepsCount === null
      ? rawSteps.length
      : Math.max(0, Math.min(10000, Math.round(rawStepsCount)));
  const rawScrollRoot =
    mode === "element" && typeof source.scrollRoot === "string"
      ? source.scrollRoot.trim().slice(0, 120)
      : "";
  const note =
    typeof source.note === "string" && source.note.trim()
      ? source.note.trim().slice(0, 300)
      : undefined;

  return {
    scrollMode: mode,
    ...(rawScrollRoot ? { scrollRoot: rawScrollRoot } : {}),
    maxScrollPx,
    steps,
    candidateCount,
    changedCount,
    tracks,
    groups,
    truncated,
    limitations,
    ...(note ? { note } : {}),
  };
}

let sessionCounter = 0;
function makeSessionKey(): string {
  sessionCounter = (sessionCounter + 1) % 1_000_000;
  return (
    "__aww_observed_" +
    sessionCounter.toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 10)
  );
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 200);
}

function sleep(page: any, ms: number): Promise<void> {
  if (!(ms > 0)) return Promise.resolve();
  if (page && typeof page.waitForTimeout === "function") {
    return Promise.resolve(page.waitForTimeout(ms)).then(
      function () {},
      function () {},
    );
  }
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

export interface CaptureObservedMotionOptions {
  steps?: number;
  maxCandidates?: number;
  maxRowsPerStep?: number;
  maxTotalRows?: number;
  settleMs?: number;
}

// Node side orchestrator for the observed sweep. Never throws: any failure
// returns partial observed data with truncated:true and limitations, and the
// finally block restores scroll to the top and runs the cleanup snippet.
export async function captureObservedMotion(
  page: any,
  opts?: CaptureObservedMotionOptions,
): Promise<ObservedMotion> {
  const steps = clampSteps(opts?.steps);
  const maxCandidates = Math.max(
    1,
    Math.min(1000, Math.round(opts?.maxCandidates ?? OBSERVED_MOTION_MAX_CANDIDATES)),
  );
  const maxRowsPerStep = Math.max(
    1,
    Math.min(500, Math.round(opts?.maxRowsPerStep ?? OBSERVED_MOTION_MAX_ROWS_PER_STEP)),
  );
  const maxTotalRows = Math.max(
    1,
    Math.round(opts?.maxTotalRows ?? OBSERVED_MOTION_MAX_TOTAL_ROWS),
  );
  const settleMs = Math.max(0, Math.round(opts?.settleMs ?? OBSERVED_MOTION_SETTLE_MS));
  const key = makeSessionKey();
  let mode: "document" | "element" = "document";
  let scrollRoot: string | undefined;
  let maxScrollPx = 0;
  let candidates: ObservedMotionRawCandidate[] = [];
  const stepSamples: ObservedMotionRawStep[] = [];
  const limitations: string[] = [];
  let truncated = false;
  let note: string | undefined;

  const partial = (): ObservedMotion => {
    try {
      const raw: ObservedMotionRawCapture = {
        scrollMode: mode,
        ...(scrollRoot ? { scrollRoot } : {}),
        maxScrollPx,
        steps: stepSamples.length,
        candidates,
        stepSamples,
        truncated,
        limitations,
        ...(note ? { note } : {}),
      };
      return reduceObservedMotion(raw);
    } catch {
      return {
        scrollMode: mode,
        ...(mode === "element" && scrollRoot ? { scrollRoot } : {}),
        maxScrollPx,
        steps: stepSamples.length,
        candidateCount: candidates.length,
        changedCount: 0,
        tracks: [],
        groups: [],
        truncated: true,
        limitations: [OBSERVED_MOTION_BASE_LIMITATION, ...limitations],
        ...(note ? { note } : {}),
      };
    }
  };

  try {
    let root: any = null;
    try {
      root = await page.evaluate(OBSERVED_MOTION_ROOT_SNIPPET);
    } catch (err) {
      limitations.push("observed scroll root detection failed: " + errorText(err));
      truncated = true;
      return partial();
    }
    if (!root || typeof root !== "object") {
      limitations.push("observed scroll root detection returned no data");
      truncated = true;
      return partial();
    }
    mode = root.mode === "element" ? "element" : "document";
    scrollRoot =
      mode === "element" && typeof root.scrollRoot === "string" && root.scrollRoot.trim()
        ? root.scrollRoot.trim().slice(0, 120)
        : undefined;
    const rootMax = finiteNumber(root.maxScroll);
    maxScrollPx = rootMax === null ? 0 : Math.max(0, Math.round(rootMax));
    if (!(maxScrollPx > 0)) {
      note = "page does not scroll (max scroll 0px); no observed motion sampled";
      return partial();
    }
    if (maxScrollPx < 24) {
      note = `scroll range too small (${maxScrollPx}px); no observed motion sampled`;
      return partial();
    }

    let initRaw: any = null;
    try {
      initRaw = await page.evaluate(OBSERVED_MOTION_INIT_SNIPPET, {
        key,
        maxCandidates,
        props: OBSERVED_PROPS.slice(),
        mode,
      });
    } catch (err) {
      limitations.push("observed candidate init failed: " + errorText(err));
      truncated = true;
      return partial();
    }
    if (!initRaw || typeof initRaw !== "object") {
      limitations.push("observed candidate init returned no data");
      truncated = true;
      return partial();
    }
    if (initRaw.error) {
      limitations.push("observed candidate init error: " + String(initRaw.error).slice(0, 120));
      truncated = true;
    }
    if (Array.isArray(initRaw.candidates)) {
      for (const rawCand of initRaw.candidates) {
        if (!isObject(rawCand)) continue;
        const selector = clipText(
          typeof rawCand.selector === "string" ? rawCand.selector : "",
          OBSERVED_MOTION_MAX_SELECTOR_CHARS,
        );
        if (!selector) continue;
        const tag =
          clipText(
            typeof rawCand.tag === "string" ? rawCand.tag.toLowerCase() : "",
            OBSERVED_MOTION_MAX_TAG_CHARS,
          ) || "element";
        const stylesIn = isObject(rawCand.styles) ? rawCand.styles : {};
        const styles: Record<string, string> = {};
        for (const prop of WATCHED) {
          const value = stylesIn[prop];
          if (typeof value === "string" || typeof value === "number") {
            styles[prop] = String(value).slice(0, OBSERVED_MOTION_MAX_VALUE_CHARS);
          }
        }
        candidates.push({ selector, tag, styles });
      }
    }
    if (initRaw.truncated === true) {
      truncated = true;
      limitations.push(
        `candidate cap reached (${maxCandidates}): some DOM elements were not sampled`,
      );
    }
    if (candidates.length === 0) {
      note = "no sampleable DOM elements found in body";
      return partial();
    }

    let totalRows = 0;
    let lastY: number | null = null;
    for (let i = 0; i < steps; i++) {
      const y = steps > 1 ? Math.round((maxScrollPx * i) / (steps - 1)) : 0;
      if (lastY === null || y !== lastY) {
        lastY = y;
        try {
          await page.evaluate(SCROLL_TO_SNIPPET, { y, mode });
        } catch (err) {
          limitations.push("observed scroll step " + i + " failed: " + errorText(err));
          truncated = true;
        }
        await sleep(page, settleMs);
      }
      let rawStep: any = null;
      try {
        rawStep = await page.evaluate(OBSERVED_MOTION_STEP_SNIPPET, {
          key,
          maxRows: Math.max(1, Math.min(maxRowsPerStep, maxTotalRows - totalRows)),
        });
      } catch (err) {
        limitations.push("observed sample step " + i + "/" + steps + " failed: " + errorText(err));
        truncated = true;
        break;
      }
      if (!rawStep || typeof rawStep !== "object") {
        limitations.push("observed sample step " + i + "/" + steps + " returned no data");
        truncated = true;
        break;
      }
      if (rawStep.error) {
        limitations.push(
          "observed sampler state unavailable: " + String(rawStep.error).slice(0, 120),
        );
        truncated = true;
        break;
      }
      const stepY = finiteNumber(rawStep.scrollY);
      const sampleY = stepY === null ? y : Math.max(0, round2(stepY));
      const rows = sanitizeRawRows(rawStep.rows);
      stepSamples.push({ y: sampleY, rows });
      totalRows += rows.length;
      if (rawStep.truncated === true) {
        truncated = true;
        limitations.push(
          `changed rows per step capped at ${maxRowsPerStep}; some elements may be missing`,
        );
      }
      if (totalRows >= maxTotalRows) {
        truncated = true;
        limitations.push(`observed changed rows capped at ${maxTotalRows}`);
        break;
      }
    }
    return partial();
  } catch (err) {
    limitations.push("observed motion capture failed: " + errorText(err));
    truncated = true;
    return partial();
  } finally {
    try {
      await page.evaluate(SCROLL_TO_SNIPPET, { y: 0, mode });
    } catch {}
    try {
      await page.evaluate(OBSERVED_MOTION_CLEANUP_SNIPPET, { key });
    } catch {}
  }
}
