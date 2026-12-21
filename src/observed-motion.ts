// Generic observed-motion sampler: scrolls a live page through a bounded
// sweep and records computed-style changes, regardless of the animation
// mechanism (GSAP, WAAPI, CSS scroll/view timelines, IntersectionObserver /
// custom JS, Motion One, Lenis, inner scrollers). The reducer is pure so the
// page-side samples can be tested offline.

import { SCROLL_TO_SNIPPET } from "./page-probe.js";
import { redactCssUrls, redactUrlsInText } from "./public-net.js";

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
  /** True only when the sweep reached the final planned step (default true for legacy raw captures). */
  sweepCompleted?: boolean;
  limitations?: string[];
  note?: string;
}

export interface ObservedMotionRawInit {
  candidates: ObservedMotionRawCandidate[];
  truncated: boolean;
  /** True when the in-page DOM scan stopped at the examined-node cap. */
  scanCapped?: boolean;
  /** True when one or more structural selector paths were skipped for exceeding bounds. */
  selectorCapped?: boolean;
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
export const OBSERVED_MOTION_MAX_EXAMINED_NODES = 4000;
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
  truncated?: boolean;
  selectorCapped?: boolean;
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
  const MAX_SIBLING_STEPS = 4096;
  const MAX_SELECTOR_CHARS = 200;
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    let hasSiblingApi = false;
    try {
      hasSiblingApi =
        node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      let prev: any = null;
      try {
        prev = node.previousElementSibling;
      } catch {
        prev = null;
      }
      let steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        try {
          prev = prev.previousElementSibling;
        } catch {
          prev = null;
        }
        steps++;
      }
      if (!hasSibling) {
        let next: any = null;
        try {
          next = node.nextElementSibling;
        } catch {
          next = null;
        }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          try {
            next = next.nextElementSibling;
          } catch {
            next = null;
          }
          steps++;
        }
      }
    } else {
      let found = false;
      let sameBefore = 0;
      let steps = 0;
      try {
        const parent = node.parentElement;
        if (parent) {
          const kids = parent.children;
          const total = kids ? Number(kids.length) || 0 : 0;
          for (let i = 0; i < total; i++) {
            if (steps >= MAX_SIBLING_STEPS) return null;
            const kid = kids[i];
            if (kid === node) {
              found = true;
              index = sameBefore + 1;
              if (hasSibling) break;
            } else if (kid && String(kid.tagName || "") === tagName) {
              if (!found) {
                sameBefore++;
                index = sameBefore + 1;
                hasSibling = true;
              } else {
                hasSibling = true;
                break;
              }
            }
            steps++;
          }
          if (!found) return null;
        }
      } catch {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  // Structural selector path matching census selPath (tag lowercase +
  // :nth-of-type only when same-tag siblings exist) walking the full ancestor
  // chain (bounded 64 levels) so deep repeated components stay unique; drop
  // the path when the sibling walk cap or length bound is exceeded.
  function selPath(el: any, maxChars: number): string {
    const parts: string[] = [];
    let node = el;
    for (let depth = 0; node && depth < 64; depth++) {
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      const tag = String(node.tagName || "*").toLowerCase();
      parts.unshift(tag + suffix);
      node = node.parentElement;
    }
    if (node) return "";
    const path = parts.join(">");
    return path.length > maxChars ? "" : path;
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
  // Always evaluate visible inner scrollers (not only when the document has no
  // overflow): a primary inner scroller on a page with a few px of document
  // overflow must still win when its scroll range exceeds the document's.
  let bestCandidate: any = null;
  let bestArea = 0;
  let bestRange = 0;
  try {
    const all = doc.querySelectorAll("*");
    const total = Number(all && all.length) || 0;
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
      const area = Math.max(0, visibleW) * Math.max(0, visibleH);
      if (area > bestArea) {
        bestArea = area;
        bestCandidate = el;
        bestRange = Math.max(0, sh - ch);
      }
    }
  } catch {}
  let scroller: any = null;
  const docRange = htmlClipped && !bodyScrollable ? 0 : Math.max(0, docHeight - vh);
  if (bodyScrollable && htmlClipped) {
    scroller = body;
  } else if (bestCandidate && bestRange > docRange) {
    scroller = bestCandidate;
  } else if (bodyScrollable && !(docHeight > vh + 4)) {
    scroller = body;
  }
  if (scroller) {
    try {
      scroller.setAttribute("data-__probe_scrollroot", "1");
    } catch {}
    const sh = Number(scroller.scrollHeight) || 0;
    const ch = Number(scroller.clientHeight) || 0;
    const rootPath = selPath(scroller, MAX_SELECTOR_CHARS);
    if (!rootPath) {
      return {
        mode: "element",
        truncated: true,
        selectorCapped: true,
        scrollHeight: Math.round(sh),
        clientHeight: Math.round(ch),
        maxScroll: Math.max(0, Math.round(sh - ch)),
      };
    }
    return {
      mode: "element",
      scrollRoot: rootPath,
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
  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime
        .replace(/[\s\u0000-\u001f\u007f]/g, "")
        .replace(/[@:].*$/, "")
        .slice(0, 120);
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1].toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const prefix = scheme[1] + ":";
      let rest = raw.slice(prefix.length);
      if (rest.slice(0, 2) === "//") {
        rest = rest.replace(/^\/\/[^\s/]*@/, "//");
      } else {
        rest = rest.replace(/^[^/@\s]+@/, "");
      }
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBareUrl(raw);
  }
  function scrubCssValue(value: any): string {
    let out = String(value == null ? "" : value).replace(
      /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
      function (
        match: string,
        doubleQuoted: string | undefined,
        singleQuoted: string | undefined,
        bare: string | undefined,
        closer: string | undefined,
      ): string {
        const inner =
          doubleQuoted !== undefined
            ? doubleQuoted
            : singleQuoted !== undefined
              ? singleQuoted
              : bare;
        const trimmed = String(inner == null ? "" : inner).trim();
        if (!trimmed || trimmed.charAt(0) === "#") return match;
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return "url(" + quote + scrubUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    out = out.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem):|data:|\/\/)[^\s"'`<>)]*/gi,
      function (match: string): string {
        return scrubUrlValue(match);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        out,
      )
    ) {
      out = out
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return out;
  }
  const MAX_SIBLING_STEPS = 4096;
  const MAX_SELECTOR_CHARS = 200;
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    let hasSiblingApi = false;
    try {
      hasSiblingApi =
        node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      let prev: any = null;
      try {
        prev = node.previousElementSibling;
      } catch {
        prev = null;
      }
      let steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        try {
          prev = prev.previousElementSibling;
        } catch {
          prev = null;
        }
        steps++;
      }
      if (!hasSibling) {
        let next: any = null;
        try {
          next = node.nextElementSibling;
        } catch {
          next = null;
        }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          try {
            next = next.nextElementSibling;
          } catch {
            next = null;
          }
          steps++;
        }
      }
    } else {
      let found = false;
      let sameBefore = 0;
      let steps = 0;
      try {
        const parent = node.parentElement;
        if (parent) {
          const kids = parent.children;
          const total = kids ? Number(kids.length) || 0 : 0;
          for (let i = 0; i < total; i++) {
            if (steps >= MAX_SIBLING_STEPS) return null;
            const kid = kids[i];
            if (kid === node) {
              found = true;
              index = sameBefore + 1;
              if (hasSibling) break;
            } else if (kid && String(kid.tagName || "") === tagName) {
              if (!found) {
                sameBefore++;
                index = sameBefore + 1;
                hasSibling = true;
              } else {
                hasSibling = true;
                break;
              }
            }
            steps++;
          }
          if (!found) return null;
        }
      } catch {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  // Structural selector path matching census selPath (tag lowercase +
  // :nth-of-type only when same-tag siblings exist) walking the full ancestor
  // chain (bounded 64 levels) so deep repeated components stay unique; no
  // id/class labels; drop the path when the sibling walk cap or length bound
  // is exceeded.
  function selPath(el: any, maxChars: number): string {
    const parts: string[] = [];
    let node = el;
    for (let depth = 0; node && depth < 64; depth++) {
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      const tag = String(node.tagName || "*").toLowerCase();
      parts.unshift(tag + suffix);
      node = node.parentElement;
    }
    if (node) return "";
    const path = parts.join(">");
    return path.length > maxChars ? "" : path;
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
        // Scrub before slicing so a long credential/data URL is never clipped mid-secret.
        styles[prop] = scrubCssValue(String(v === undefined || v === null ? "" : v)).slice(0, 120);
      } catch {}
    }
    return styles;
  }
  let all: any = null;
  try {
    const rootEl = doc.body || doc.documentElement;
    all = rootEl && rootEl.querySelectorAll ? rootEl.querySelectorAll("*") : null;
  } catch {
    all = null;
  }
  const MAX_EXAMINED_NODES = 4000;
  let total = 0;
  try {
    total = Math.max(0, Math.floor(Number(all && all.length) || 0));
  } catch {
    total = 0;
  }
  const scanCount = Math.min(total, MAX_EXAMINED_NODES);
  const stateCands: { el: any; selector: string; tag: string; last: Record<string, string> }[] = [];
  const seenEls: any[] = [];
  let hitCandidateCap = false;
  for (let i = 0; i < scanCount; i++) {
    if (stateCands.length >= limit) {
      hitCandidateCap = true;
      break;
    }
    let el: any = null;
    try {
      el = all[i];
    } catch {
      continue;
    }
    if (!el || el.nodeType !== 1) continue;
    if (el === doc.body || el === doc.documentElement) continue;
    const up = String(el.tagName || "").toUpperCase();
    if (skipTags[up]) continue;
    let dup = false;
    for (let s = 0; s < seenEls.length; s++) {
      if (seenEls[s] === el) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    let rects = 1;
    try {
      if (typeof el.getClientRects === "function") rects = el.getClientRects().length;
    } catch {}
    if (!rects) continue;
    const selector = selPath(el, MAX_SELECTOR_CHARS);
    if (!selector) {
      out.truncated = true;
      out.selectorCapped = true;
      continue;
    }
    seenEls.push(el);
    const tag = String(el.tagName || "*").toLowerCase().slice(0, 40);
    const styles = snapshot(el);
    stateCands.push({ el: el, selector: selector, tag: tag, last: Object.assign({}, styles) });
    out.candidates.push({ selector: selector, tag: tag, styles: styles });
  }
  if (hitCandidateCap) out.truncated = true;
  if (total > scanCount) {
    out.truncated = true;
    if (!hitCandidateCap) out.scanCapped = true;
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
  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime
        .replace(/[\s\u0000-\u001f\u007f]/g, "")
        .replace(/[@:].*$/, "")
        .slice(0, 120);
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1].toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const prefix = scheme[1] + ":";
      let rest = raw.slice(prefix.length);
      if (rest.slice(0, 2) === "//") {
        rest = rest.replace(/^\/\/[^\s/]*@/, "//");
      } else {
        rest = rest.replace(/^[^/@\s]+@/, "");
      }
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBareUrl(raw);
  }
  function scrubCssValue(value: any): string {
    let out = String(value == null ? "" : value).replace(
      /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
      function (
        match: string,
        doubleQuoted: string | undefined,
        singleQuoted: string | undefined,
        bare: string | undefined,
        closer: string | undefined,
      ): string {
        const inner =
          doubleQuoted !== undefined
            ? doubleQuoted
            : singleQuoted !== undefined
              ? singleQuoted
              : bare;
        const trimmed = String(inner == null ? "" : inner).trim();
        if (!trimmed || trimmed.charAt(0) === "#") return match;
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return "url(" + quote + scrubUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    out = out.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem):|data:|\/\/)[^\s"'`<>)]*/gi,
      function (match: string): string {
        return scrubUrlValue(match);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        out,
      )
    ) {
      out = out
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return out;
  }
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
  const propCount = Math.min(props.length, 32);
  const candTotalRaw = Math.max(0, Math.floor(Number(state.candidates.length) || 0));
  const candTotal = Math.min(candTotalRaw, 1000);
  const rows: { index: number; props: Record<string, string> }[] = [];
  let truncated = candTotalRaw > 1000 || props.length > 32;
  for (let i = 0; i < candTotal; i++) {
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
    for (let p = 0; p < propCount; p++) {
      const prop = props[p];
      let value = "";
      try {
        const raw = cs.getPropertyValue(prop);
        // Scrub before slicing so a long credential/data URL is never clipped mid-secret.
        value = scrubCssValue(String(raw === undefined || raw === null ? "" : raw)).slice(0, 120);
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
// Free-text notes/errors/limitations scrub embedded absolute URLs on the full
// string (never pre-clipped, so long userinfo keeps its `@` delimiter), then
// strip relative query tails and path-like relative fragment tails per token.
function scrubFreeTextToken(token: string): string {
  let out = token;
  const query = out.indexOf("?");
  if (query !== -1) out = out.slice(0, query);
  let hashAt = out.indexOf("#");
  while (hashAt !== -1) {
    const prefix = out.slice(0, hashAt);
    if (prefix.indexOf("/") !== -1 || out.startsWith("./") || out.startsWith("../")) {
      out = prefix;
      break;
    }
    hashAt = out.indexOf("#", hashAt + 1);
  }
  return out;
}
export function redactObservedFreeText(value: string): string {
  return redactUrlsInText(String(value ?? "")).replace(/\S+/g, scrubFreeTextToken);
}
const redactLabel = (v: unknown, max: number): string => {
  if (typeof v !== "string") return "";
  return redactObservedFreeText(v).trim().slice(0, max);
};
// Observed selector/tag/root labels never carry queries; drop tampered relative queries too.
// Structural `>` paths are never sliced mid-segment (that can leave an invalid
// `:nth-of-type(` token): an oversized path is dropped entirely instead.
const redactSelectorValue = (
  v: unknown,
  max: number,
): { value: string; dropped: boolean } => {
  if (typeof v !== "string") return { value: "", dropped: false };
  let cleaned = redactUrlsInText(v)
    .trim()
    .replace(/\?[\s\S]*$/, "");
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
  if (cleaned.length <= max) return { value: cleaned, dropped: false };
  if (cleaned.indexOf(">") !== -1) return { value: "", dropped: true };
  return { value: cleaned.slice(0, max), dropped: false };
};
const redactSelectorLabel = (v: unknown, max: number): string =>
  redactSelectorValue(v, max).value;
const redactStyle = (v: unknown): string => {
  if (typeof v !== "string" && typeof v !== "number") return "";
  return redactCssUrls(String(v)).slice(0, OBSERVED_MOTION_MAX_VALUE_CHARS);
};
const redactErrorText = (v: unknown, max: number): string => {
  const message = v instanceof Error ? v.message : String(v);
  return redactObservedFreeText(message).slice(0, max);
};
const redactLimitationText = (message: string): string =>
  redactObservedFreeText(message).trim().slice(0, 300);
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

function sanitizeRawRows(rows: unknown, maxRows: number): ObservedMotionRawStepRow[] {
  if (!Array.isArray(rows)) return [];
  const out: ObservedMotionRawStepRow[] = [];
  const cap = Number.isFinite(maxRows) ? Math.max(0, Math.floor(maxRows)) : 0;
  const limit = Math.min(rows.length, cap);
  for (let i = 0; i < limit; i++) {
    const rawRow = rows[i];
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
      props[prop] = redactStyle(value);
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
    const clean = redactLimitationText(message);
    if (clean && !limitations.includes(clean)) limitations.push(clean);
  };
  addLimitation(OBSERVED_MOTION_BASE_LIMITATION);
  for (const lim of rawLimitations.slice(0, 20)) {
    if (typeof lim === "string") addLimitation(lim);
  }
  let truncated = rawTruncated;
  let selectorDropped = false;

  interface Candidate {
    selector: string;
    tag: string;
    initial: Record<string, string>;
  }
  const candidates: (Candidate | null)[] = [];
  let candidateCount = 0;
  const rawCandidatesLen = rawCandidates.length;
  const candidateLimit = Math.min(rawCandidatesLen, OBSERVED_MOTION_MAX_CANDIDATES);
  for (let i = 0; i < candidateLimit; i++) {
    const row = rawCandidates[i];
    if (!isObject(row)) {
      candidates.push(null);
      continue;
    }
    const selectorResult = redactSelectorValue(
      row.selector,
      OBSERVED_MOTION_MAX_SELECTOR_CHARS,
    );
    if (selectorResult.dropped) selectorDropped = true;
    const selector = selectorResult.value;
    if (!selector) {
      candidates.push(null);
      continue;
    }
    const tag =
      redactSelectorLabel(row.tag, OBSERVED_MOTION_MAX_TAG_CHARS).toLowerCase() || "element";
    const stylesIn = isObject(row.styles) ? row.styles : {};
    const initial: Record<string, string> = {};
    for (const prop of WATCHED) {
      initial[prop] = redactStyle(stylesIn[prop]);
    }
    candidates.push({ selector, tag, initial });
    candidateCount++;
  }
  if (rawCandidatesLen > OBSERVED_MOTION_MAX_CANDIDATES) {
    truncated = true;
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
  const rawStepsLen = rawSteps.length;
  const stepLimit = Math.min(rawStepsLen, OBSERVED_MOTION_MAX_STEPS);
  if (rawStepsLen > OBSERVED_MOTION_MAX_STEPS) {
    truncated = true;
    addLimitation(`observed scroll samples capped at ${OBSERVED_MOTION_MAX_STEPS}`);
  }
  let processedRows = 0;
  let hitPerStepRowCap = false;
  let hitTotalRowCap = false;
  for (let s = 0; s < stepLimit; s++) {
    const rawSample = rawSteps[s];
    const sample = isObject(rawSample) ? (rawSample as Record<string, unknown>) : {};
    const rawY = finiteNumber(sample.y);
    const y = round2(Math.max(0, rawY === null ? lastY : rawY));
    lastY = y;
    positions.push(y);
    const rows = Array.isArray(sample.rows) ? sample.rows : [];
    const rowsLen = rows.length;
    const remainingTotal = Math.max(0, OBSERVED_MOTION_MAX_TOTAL_ROWS - processedRows);
    const rowBudget = Math.min(rowsLen, OBSERVED_MOTION_MAX_ROWS_PER_STEP, remainingTotal);
    if (rowsLen > OBSERVED_MOTION_MAX_ROWS_PER_STEP) hitPerStepRowCap = true;
    if (rowsLen > remainingTotal) hitTotalRowCap = true;
    if (rowsLen > rowBudget) truncated = true;
    const diffs = new Map<number, Record<string, string>>();
    for (let r = 0; r < rowBudget; r++) {
      const rawRow = rows[r];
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
        const value = redactStyle(rawValue);
        if (current[idx][prop] === value) continue;
        current[idx][prop] = value;
        if (!diff) {
          diff = {};
          diffs.set(idx, diff);
        }
        diff[prop] = value;
      }
    }
    processedRows += rowBudget;
    const ordered = Array.from(diffs.entries()).sort(function (a, b) {
      return a[0] - b[0];
    });
    for (const entry of ordered) {
      const idx = entry[0];
      events[idx].push({ sampleIndex: s, y, diff: entry[1] });
    }
  }
  if (hitPerStepRowCap) {
    addLimitation(
      `changed rows per step capped at ${OBSERVED_MOTION_MAX_ROWS_PER_STEP}; some elements may be missing`,
    );
  }
  if (hitTotalRowCap) {
    addLimitation(`observed changed rows capped at ${OBSERVED_MOTION_MAX_TOTAL_ROWS}`);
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
    const scrub = evs.length >= 2;
    // Keyframe progress is measured from the sample before the first change
    // (or the first sample when it changes at y=0), so scrub tracks start there
    // to keep progress 0 aligned with startPx. Enter tracks keep the event y
    // (startPx === endPx) so synthesis can apply its zero-range fallback.
    const anchorY =
      firstChangeSample > 0
        ? positions[firstChangeSample - 1] ?? 0
        : positions[firstChangeSample] ?? evs[0].y;
    const startPx = round2(scrub ? anchorY : evs[0].y);
    const lastChangeY = evs[evs.length - 1].y;
    // Only extend endPx to maxScrollPx when the sweep actually completed: a
    // sweep that stopped early on a row cap or step error must not replay its
    // last observed change across the unsampled remainder of the page.
    const sweepCompleted = source.sweepCompleted !== false && source.truncated !== true;
    const endPx =
      sweepCompleted && positions.length > 0 && lastChangeSample === positions.length - 1
        ? Math.max(maxScrollPx, round2(lastChangeY))
        : round2(lastChangeY);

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
        cleaned[prop] = redactStyle(styles[prop] ?? "");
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
  if (rawStepsCount !== null && rawStepsCount > OBSERVED_MOTION_MAX_STEPS) {
    truncated = true;
    addLimitation(`observed scroll samples capped at ${OBSERVED_MOTION_MAX_STEPS}`);
  }
  const steps =
    rawStepsCount === null
      ? positions.length
      : Math.max(0, Math.min(OBSERVED_MOTION_MAX_STEPS, Math.round(rawStepsCount)));
  let rawScrollRoot = "";
  if (mode === "element" && typeof source.scrollRoot === "string") {
    const rootResult = redactSelectorValue(source.scrollRoot, OBSERVED_MOTION_MAX_SELECTOR_CHARS);
    if (rootResult.dropped) selectorDropped = true;
    rawScrollRoot = rootResult.value;
  }
  if (selectorDropped) {
    truncated = true;
    addLimitation("observed structural selector exceeded length limit and was omitted");
  }
  const rawNote =
    typeof source.note === "string" ? redactLabel(source.note, 300) : "";
  const note = rawNote ? rawNote : undefined;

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
  return redactErrorText(err, 200);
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
  let sweepCompleted = true;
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
        sweepCompleted,
        limitations,
        ...(note ? { note } : {}),
      };
      return reduceObservedMotion(raw);
    } catch {
      const fallbackScrollRoot =
        mode === "element" && scrollRoot
          ? redactSelectorLabel(scrollRoot, OBSERVED_MOTION_MAX_SELECTOR_CHARS)
          : "";
      const fallbackNote = note ? redactLabel(note, 300) : "";
      const fallbackLimitations = [
        OBSERVED_MOTION_BASE_LIMITATION,
        ...limitations,
      ].map(redactLimitationText);
      return {
        scrollMode: mode,
        ...(fallbackScrollRoot ? { scrollRoot: fallbackScrollRoot } : {}),
        maxScrollPx,
        steps: Math.min(stepSamples.length, OBSERVED_MOTION_MAX_STEPS),
        candidateCount: Math.min(candidates.length, OBSERVED_MOTION_MAX_CANDIDATES),
        changedCount: 0,
        tracks: [],
        groups: [],
        truncated: true,
        limitations: fallbackLimitations,
        ...(fallbackNote ? { note: fallbackNote } : {}),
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
    if (mode === "element" && typeof root.scrollRoot === "string") {
      const rootResult = redactSelectorValue(root.scrollRoot, OBSERVED_MOTION_MAX_SELECTOR_CHARS);
      scrollRoot = rootResult.value ? rootResult.value : undefined;
      if (rootResult.dropped) {
        truncated = true;
        limitations.push(
          "observed scroll root selector exceeded length limit and was omitted",
        );
      }
    } else {
      scrollRoot = undefined;
    }
    if (root.selectorCapped === true || root.truncated === true) {
      truncated = true;
      limitations.push(
        "observed scroll root selector omitted: path could not be represented within bounds",
      );
    }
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
      limitations.push("observed candidate init error: " + redactErrorText(initRaw.error, 120));
      truncated = true;
    }
    if (Array.isArray(initRaw.candidates)) {
      const initCandidatesRaw = initRaw.candidates;
      const initCandidates = initCandidatesRaw.slice(0, maxCandidates);
      if (initCandidatesRaw.length > maxCandidates) {
        truncated = true;
        limitations.push(
          `candidate cap reached (${maxCandidates}): some DOM elements were not sampled`,
        );
      }
      for (const rawCand of initCandidates) {
        if (!isObject(rawCand)) continue;
        const selectorResult = redactSelectorValue(
          typeof rawCand.selector === "string" ? rawCand.selector : "",
          OBSERVED_MOTION_MAX_SELECTOR_CHARS,
        );
        if (selectorResult.dropped) {
          truncated = true;
          limitations.push(
            "observed structural selector exceeded length limit; affected elements were skipped",
          );
        }
        const selector = selectorResult.value;
        if (!selector) continue;
        const tag =
          redactSelectorLabel(
            typeof rawCand.tag === "string" ? rawCand.tag : "",
            OBSERVED_MOTION_MAX_TAG_CHARS,
          ).toLowerCase() || "element";
        const stylesIn = isObject(rawCand.styles) ? rawCand.styles : {};
        const styles: Record<string, string> = {};
        for (const prop of WATCHED) {
          const value = stylesIn[prop];
          if (typeof value === "string" || typeof value === "number") {
            styles[prop] = redactStyle(value);
          }
        }
        candidates.push({ selector, tag, styles });
      }
    }
    if (initRaw.truncated === true) {
      truncated = true;
      if (initRaw.scanCapped === true) {
        limitations.push(
          `DOM scan capped at ${OBSERVED_MOTION_MAX_EXAMINED_NODES} examined elements; some DOM elements were not sampled`,
        );
      }
      if (initRaw.selectorCapped === true) {
        limitations.push(
          "observed structural selector omitted: path could not be represented within bounds",
        );
      }
      if (
        candidates.length >= maxCandidates ||
        (initRaw.scanCapped !== true && initRaw.selectorCapped !== true)
      ) {
        limitations.push(
          `candidate cap reached (${maxCandidates}): some DOM elements were not sampled`,
        );
      }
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
          sweepCompleted = false;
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
        sweepCompleted = false;
        break;
      }
      if (!rawStep || typeof rawStep !== "object") {
        limitations.push("observed sample step " + i + "/" + steps + " returned no data");
        truncated = true;
        sweepCompleted = false;
        break;
      }
      if (rawStep.error) {
        limitations.push(
          "observed sampler state unavailable: " + redactErrorText(rawStep.error, 120),
        );
        truncated = true;
        sweepCompleted = false;
        break;
      }
      const stepY = finiteNumber(rawStep.scrollY);
      const sampleY = stepY === null ? y : Math.max(0, round2(stepY));
      const rawRows = rawStep.rows;
      const rawRowsLen = Array.isArray(rawRows) ? rawRows.length : 0;
      const remainingTotal = Math.max(0, maxTotalRows - totalRows);
      const rowBudget = Math.min(maxRowsPerStep, remainingTotal);
      const rows = sanitizeRawRows(rawRows, rowBudget);
      stepSamples.push({ y: sampleY, rows });
      totalRows += rows.length;
      if (rawRowsLen > rowBudget) {
        truncated = true;
        if (remainingTotal <= maxRowsPerStep) {
          limitations.push(`observed changed rows capped at ${maxTotalRows}`);
        } else {
          limitations.push(
            `changed rows per step capped at ${maxRowsPerStep}; some elements may be missing`,
          );
        }
      }
      if (rawStep.truncated === true) {
        truncated = true;
        limitations.push(
          `changed rows per step capped at ${maxRowsPerStep}; some elements may be missing`,
        );
      }
      if (totalRows >= maxTotalRows) {
        truncated = true;
        sweepCompleted = false;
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
