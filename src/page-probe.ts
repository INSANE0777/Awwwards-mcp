import { CAPTURE_INSTALL_HINT } from "./capture.js";
import { dismissOverlays } from "./overlays.js";
import {
  redactCssUrls,
  redactHtmlUrls,
  redactSrcset,
  redactUrl,
  redactUrlsInText,
} from "./public-net.js";
import { installSnippetShims, type WaitStrategy } from "./structure.js";
import { resolveViewport, type ViewportName, type ViewportProfile } from "./viewport.js";

/** Post-navigation settle window before probing (ms). */
const DEFAULT_SETTLE_MS = 2000;
/** Pause between a scroll assignment and its measurement (ms). */
const SCROLL_SETTLE_MS = 50;
/** Pause after moving the pointer onto a hover target (ms). */
const HOVER_SETTLE_MS = 350;
/** Pause after resetting the pointer to (0, 0) before the next hover target (ms). */
const HOVER_RESET_SETTLE_MS = 150;
const MAX_SELECTORS = 20;
const MAX_MATCHES_PER_SELECTOR = 10;
const MAX_SCROLL_SAMPLES = 150;
const MAX_HOVER_SAMPLES = 10;
const MAX_PROPS = 32;
const MAX_RESPONSES = 200;
const MAX_MEDIA_ELEMENTS = 100;
const MAX_MEDIA_SOURCES = 10;
const MAX_SELECTOR_LENGTH = 512;
const MAX_ERROR_CHARS = 500;
const SCROLL_SAMPLES_CHAR_BUDGET = 4_000_000;
const DUMP_NODES_CHAR_BUDGET = 4_000_000;
const DEFAULT_PROPS = [
  "opacity",
  "transform",
  "position",
  "top",
  "fontSize",
  "color",
  "backgroundColor",
  "zIndex",
];
const PROP_NAME_RE = /^-?[a-zA-Z][a-zA-Z0-9-]{0,63}$/;

export type ProbeWaitStrategy = WaitStrategy | "domcontentloaded";

export interface ProbeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ProbeScrollSticky {
  selector: string;
  tag: string;
  rect: ProbeRect;
  /** Computed CSS `top` value. */
  top: string;
  /** Viewport-edge distances in px (top/right/bottom/left). */
  offsets: { top: number; right: number; bottom: number; left: number };
}

export interface ProbeSelectorMatch {
  rect: ProbeRect;
  styles: Record<string, string>;
}

export interface ProbeScrollSample {
  scrollY: number;
  /** Present only when `sticky: true` was requested. */
  sticky?: ProbeScrollSticky[];
  selectors: Record<string, ProbeSelectorMatch[]>;
}

export interface ProbeHoverSample {
  selector: string;
  index: number;
  rect: ProbeRect | null;
  changedProps: string[];
  before: Record<string, string> | null;
  after: Record<string, string> | null;
  error?: string;
}

export interface ProbeResponseRecord {
  url: string;
  resourceType: string;
  status: number;
  contentType: string | null;
  contentLength: number | null;
}

export interface ProbeMediaSource {
  selector: string;
  src?: string;
  srcset?: string;
  type?: string;
  media?: string;
}

export interface ProbeMediaElement {
  selector: string;
  tag: string;
  currentSrc?: string;
  src?: string;
  srcset?: string;
  poster?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  duration?: number | null;
  videoWidth?: number;
  videoHeight?: number;
  sources?: ProbeMediaSource[];
}

export interface ProbeMediaInventory {
  responses: ProbeResponseRecord[];
  elements: ProbeMediaElement[];
  mediaTruncated: boolean;
  /** Present when the in-page DOM media scan threw; elements is incomplete. */
  domError?: string;
}

export interface ProbeSelectorError {
  selector: string;
  error: string;
}

export interface ProbePageOptions {
  selectors?: string[];
  props?: string[];
  scroll?: { from?: number; to?: number; step?: number; steps?: number };
  hover?: Array<{ selector: string; index?: number }>;
  media?: boolean;
  sticky?: boolean;
  overlays?: "dismiss" | "keep";
  viewport?: ViewportName;
  waitStrategy?: WaitStrategy | "domcontentloaded";
  timeoutMs?: number;
  loader?: () => Promise<any>;
  proxyServer?: string;
  settleMs?: number;
}

export interface ProbePageResult {
  url: string;
  finalUrl?: string;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  scrollWidth: number;
  scrollHeight: number;
  /** Whether scroll sampling drove the window/document or an inner scroll container. */
  scrollMode: "document" | "element";
  /** Descriptive label of the detected inner scroller (present only in element mode). */
  scrollRoot?: string;
  overlaysDismissed: string[];
  /** Present and true when overlay dismissal changed the page URL. */
  overlaysUrlChanged?: boolean;
  selectorErrors: ProbeSelectorError[];
  selectorsTruncated: boolean;
  scrollSamples: ProbeScrollSample[];
  scrollSamplesTruncated: boolean;
  /** Sticky elements discovered once and tracked per sample (max 20). */
  stickyCount: number;
  /** True when sticky discovery hit the element/sticky scan caps. */
  stickyTruncated: boolean;
  hoverSamples: ProbeHoverSample[];
  hoverSamplesTruncated: boolean;
  media?: ProbeMediaInventory;
  /** Present only when `media: true`; alias of `media.mediaTruncated`. */
  mediaTruncated?: boolean;
  /** Bounded diagnostic when sampling could not cover the page (unscrollable, growing, capped). */
  warning?: string;
}

export interface DumpComputedOptions {
  selector: string;
  depth?: number;
  maxNodes?: number;
  props?: string[];
  includeHtml?: boolean;
  overlays?: "dismiss" | "keep";
  viewport?: ViewportName;
  waitStrategy?: WaitStrategy | "domcontentloaded";
  timeoutMs?: number;
  loader?: () => Promise<any>;
  proxyServer?: string;
  settleMs?: number;
}

export interface DumpComputedNode {
  path: string;
  tag: string;
  id?: string;
  classes: string[];
  rect: ProbeRect;
  text?: string;
  html?: string;
  styles: Record<string, string>;
}

export interface DumpComputedResult {
  url: string;
  finalUrl?: string;
  selector: string;
  /** Number of elements matching `selector` (pre-cap root count). */
  count: number;
  /** Number of matched roots that produced at least one node (all roots walked within maxNodes). */
  rootsDumped: number;
  truncated: boolean;
  overlaysDismissed: string[];
  /** Present and true when overlay dismissal changed the page URL. */
  overlaysUrlChanged?: boolean;
  nodes: DumpComputedNode[];
  error?: string;
}

interface RunPageOptions {
  viewport?: ViewportName;
  waitStrategy?: ProbeWaitStrategy;
  timeoutMs?: number;
  loader?: () => Promise<any>;
  proxyServer?: string;
  settleMs?: number;
}

// ---------------------------------------------------------------------------
// In-page snippets. Every snippet is a self-contained `function` expression:
// no outer references, browser globals via globalThis, no DOM lib types, and
// no arrow functions. installSnippetShims(page) runs before goto so tsx's
// __name() helper injection does not break page.evaluate serialization.
// ---------------------------------------------------------------------------

export const PAGE_INFO_SNIPPET = function (): {
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  scrollWidth: number;
  scrollHeight: number;
} {
  const g = globalThis as any;
  const doc = g.document;
  const de = doc && doc.documentElement ? doc.documentElement : null;
  const body = doc && doc.body ? doc.body : null;
  const width = Number(g.innerWidth || (de && de.clientWidth) || 0);
  const height = Number(g.innerHeight || (de && de.clientHeight) || 0);
  const dpr = Number(g.devicePixelRatio) || 1;
  const scrollWidth = Math.max(
    Number(de && de.scrollWidth) || 0,
    Number(body && body.scrollWidth) || 0,
    width,
  );
  const scrollHeight = Math.max(
    Number(de && de.scrollHeight) || 0,
    Number(body && body.scrollHeight) || 0,
    height,
  );
  return {
    viewport: { width: width, height: height },
    devicePixelRatio: dpr,
    scrollWidth: scrollWidth,
    scrollHeight: scrollHeight,
  };
};

export const VALIDATE_SELECTORS_SNIPPET = function (arg: {
  selectors: string[];
}): { errors: Array<{ selector: string; error: string }> } {
  const g = globalThis as any;
  const doc = g.document;
  const errors: Array<{ selector: string; error: string }> = [];
  const list = arg && Array.isArray(arg.selectors) ? arg.selectors : [];
  for (let i = 0; i < list.length && i < 20; i++) {
    const sel = String(list[i] || "").slice(0, 512);
    try {
      doc.querySelectorAll(sel);
    } catch (err) {
      const msg = err && (err as any).message ? String((err as any).message) : String(err);
      errors.push({ selector: sel, error: msg.slice(0, 200) });
    }
  }
  return { errors: errors };
};

export const SCROLL_ROOT_SNIPPET = function (): {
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
  const vw = Number(g.innerWidth || (de && de.clientWidth) || 0);
  const vh = Number(g.innerHeight || (de && de.clientHeight) || 0);
  const docHeight = Math.max(
    Number(de && de.scrollHeight) || 0,
    Number(body && body.scrollHeight) || 0,
    vh,
  );
  let scroller: any = null;
  let bestArea = 0;
  try {
    const bodyHeight = body ? Number(body.scrollHeight || 0) : 0;
    if (!(Math.max(Number(de && de.scrollHeight) || 0, bodyHeight) > vh + 100)) {
      const all = doc.querySelectorAll("*");
      const total = Number(all && all.length) || 0;
      for (let i = 0; i < total && i < 3000; i++) {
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
        if (!(sh > ch + 100)) continue;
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
    }
  } catch {}
  try {
    const stale = doc.querySelectorAll("[data-__probe_scrollroot]");
    for (let i = 0; i < stale.length && i < 5; i++) {
      try {
        stale[i].removeAttribute("data-__probe_scrollroot");
      } catch {}
    }
  } catch {}
  if (scroller) {
    try {
      scroller.setAttribute("data-__probe_scrollroot", "1");
    } catch {}
    let label = String(scroller.tagName || "").toLowerCase() || "element";
    if (scroller.id) label += "#" + String(scroller.id).slice(0, 60);
    try {
      const cl = scroller.classList;
      if (cl && cl.length) label += "." + String(cl[0]).slice(0, 60);
    } catch {}
    const sh = Number(scroller.scrollHeight) || 0;
    const ch = Number(scroller.clientHeight) || 0;
    return {
      mode: "element",
      scrollRoot: label.slice(0, 120),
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

export const STICKY_DISCOVER_SNIPPET = function (): {
  count: number;
  truncated: boolean;
} {
  const g = globalThis as any;
  const doc = g.document;
  let count = 0;
  let truncated = false;
  try {
    const stale = doc.querySelectorAll("[data-__probe_sticky]");
    for (let i = 0; i < stale.length && i < 25; i++) {
      try {
        stale[i].removeAttribute("data-__probe_sticky");
      } catch {}
    }
  } catch {}
  try {
    const all = doc.querySelectorAll("*");
    const total = Number(all && all.length) || 0;
    if (total > 3000) truncated = true;
    for (let i = 0; i < total && i < 3000; i++) {
      const el = all[i];
      if (!el) continue;
      let s: any = null;
      try {
        s = g.getComputedStyle(el);
      } catch {
        continue;
      }
      if (!s || String(s.position) !== "sticky") continue;
      if (count >= 20) {
        truncated = true;
        break;
      }
      try {
        el.setAttribute("data-__probe_sticky", String(count));
      } catch {}
      count++;
    }
  } catch {
    truncated = true;
  }
  return { count: count, truncated: truncated };
};

export const SCROLL_SIZE_SNIPPET = function (arg: { mode?: string }): {
  scrollHeight: number;
  clientHeight: number;
  maxScroll: number;
  scrollTop: number;
} {
  const g = globalThis as any;
  const doc = g.document;
  const de = doc && doc.documentElement ? doc.documentElement : null;
  const body = doc && doc.body ? doc.body : null;
  const vh = Number(g.innerHeight || (de && de.clientHeight) || 0);
  let scroller: any = null;
  if (arg && arg.mode === "element") {
    try {
      scroller = doc.querySelector("[data-__probe_scrollroot]");
    } catch {}
  }
  if (scroller) {
    const sh = Number(scroller.scrollHeight) || 0;
    const ch = Number(scroller.clientHeight) || 0;
    const top = Number(scroller.scrollTop) || 0;
    return {
      scrollHeight: Math.round(sh),
      clientHeight: Math.round(ch),
      maxScroll: Math.max(0, Math.round(sh - ch)),
      scrollTop: Math.round(top * 100) / 100,
    };
  }
  const sh = Math.max(
    Number(de && de.scrollHeight) || 0,
    Number(body && body.scrollHeight) || 0,
    vh,
  );
  const top = Number(g.scrollY) || Number(g.pageYOffset) || 0;
  return {
    scrollHeight: Math.round(sh),
    clientHeight: Math.round(vh),
    maxScroll: Math.max(0, Math.round(sh - vh)),
    scrollTop: Math.round(top * 100) / 100,
  };
};

export const SCROLL_TO_SNIPPET = function (arg: { y: number; mode?: string }): number {
  const g = globalThis as any;
  const y = Math.max(0, Number(arg && arg.y) || 0);
  let scroller: any = null;
  if (arg && arg.mode === "element") {
    try {
      const doc = g.document;
      scroller = doc ? doc.querySelector("[data-__probe_scrollroot]") : null;
    } catch {}
  }
  if (arg && arg.mode === "element" && scroller) {
    let style: any = null;
    let prevBehavior = "";
    let prevPriority = "";
    try {
      style = scroller.style;
      if (
        style &&
        typeof style.getPropertyValue === "function" &&
        typeof style.setProperty === "function"
      ) {
        prevBehavior = String(style.getPropertyValue("scroll-behavior") || "");
        prevPriority =
          typeof style.getPropertyPriority === "function"
            ? String(style.getPropertyPriority("scroll-behavior") || "")
            : "";
        style.setProperty("scroll-behavior", "auto", "important");
      }
    } catch {
      style = null;
    }
    try {
      if (typeof scroller.scrollTo === "function") {
        try {
          scroller.scrollTo({ left: 0, top: y, behavior: "instant" });
        } catch {
          try {
            scroller.scrollTo(0, y);
          } catch {
            scroller.scrollTop = y;
          }
        }
      } else {
        scroller.scrollTop = y;
      }
    } catch {}
    try {
      if (style && typeof style.setProperty === "function") {
        if (prevBehavior) style.setProperty("scroll-behavior", prevBehavior, prevPriority);
        else if (typeof style.removeProperty === "function") {
          style.removeProperty("scroll-behavior");
        }
      }
    } catch {}
    try {
      const top = Number(scroller.scrollTop);
      return Number.isFinite(top) ? top : y;
    } catch {
      return y;
    }
  }
  try {
    if (typeof g.scrollTo === "function") {
      g.scrollTo({ left: 0, top: y, behavior: "instant" });
    }
  } catch {
    try {
      if (typeof g.scrollTo === "function") g.scrollTo(0, y);
    } catch {}
  }
  try {
    return Number(g.scrollY) || Number(g.pageYOffset) || 0;
  } catch {
    return y;
  }
};

export const SCROLL_SAMPLE_SNIPPET = function (arg: {
  selectors: string[];
  props: string[];
  sticky?: boolean;
  mode?: string;
}): {
  scrollY: number;
  scrollHeight: number;
  clientHeight: number;
  sticky?: ProbeScrollSticky[];
  selectors: Record<string, ProbeSelectorMatch[]>;
} {
  const g = globalThis as any;
  const doc = g.document;
  const vw = Number(g.innerWidth || 0);
  const vh = Number(g.innerHeight || 0);

  function tagOf(el: any): string {
    return String(el && el.tagName ? el.tagName : "").toLowerCase() || "unknown";
  }
  function classListOf(el: any): string[] {
    const out: string[] = [];
    try {
      const cl = el && el.classList;
      if (cl && typeof cl.length === "number") {
        for (let i = 0; i < cl.length && i < 20; i++) out.push(String(cl[i]).slice(0, 60));
      }
    } catch {}
    return out;
  }
  function roundRect(r: any): ProbeRect {
    function r2(v: any): number {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
    }
    const x = r ? (typeof r.x === "number" ? r.x : r.left) : 0;
    const y = r ? (typeof r.y === "number" ? r.y : r.top) : 0;
    return { x: r2(x), y: r2(y), width: r2(r && r.width), height: r2(r && r.height) };
  }
  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/[\t\n\r]/g, "")
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'\u0060]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'\u0060]+$/, "");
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
      const credentialLike = /^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body);
      if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !credentialLike) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const name = scheme[1].toLowerCase();
      if (name !== "http" && name !== "https" && name !== "ftp" && name !== "ws" && name !== "wss" && name !== "file") {
        return name + ":";
      }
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
    let out = String(value == null ? "" : value).replace(/[\t\n\r]/g, "");
    out = out.replace(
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
      /(?:[a-z][a-z0-9+-]*:\/\/|(?:blob|view-source|filesystem|data|javascript|vbscript|mailto|tel|urn):|\/\/)[^\s"'\u0060<>)]*/gi,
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
  function readStyle(cs: any, p: string): string {
    let value = "";
    try {
      const camel = String(p).replace(/-([a-z])/g, function (_m: string, c: string): string {
        return c.toUpperCase();
      });
      const kebab = String(p).replace(/[A-Z]/g, function (m: string): string {
        return "-" + m.toLowerCase();
      });
      try {
        const idl = cs ? cs[camel] : undefined;
        if (typeof idl === "string" && idl !== "") value = idl;
      } catch {}
      if (value === "" && cs && typeof cs.getPropertyValue === "function") {
        try {
          const v1 = cs.getPropertyValue(kebab);
          if (v1 !== undefined && v1 !== null && String(v1) !== "") value = String(v1);
        } catch {}
        if (value === "" && kebab !== p) {
          try {
            const v2 = cs.getPropertyValue(String(p));
            if (v2 !== undefined && v2 !== null && String(v2) !== "") value = String(v2);
          } catch {}
        }
      }
    } catch {}
    return scrubCssValue(String(value)).slice(0, 240);
  }
  function readStyles(el: any, props: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {}
    if (!cs) return out;
    const list = Array.isArray(props) ? props : [];
    for (let i = 0; i < list.length && i < 32; i++) {
      const p = String(list[i]);
      if (!p || p === "__proto__" || p === "prototype" || p === "constructor") continue;
      out[p] = readStyle(cs, p);
    }
    return out;
  }

  let scroller: any = null;
  if (arg && arg.mode === "element") {
    try {
      scroller = doc.querySelector("[data-__probe_scrollroot]");
    } catch {}
  }
  const de = doc && doc.documentElement ? doc.documentElement : null;
  const body = doc && doc.body ? doc.body : null;
  const rawScrollY = scroller
    ? Number(scroller.scrollTop)
    : Number(g.scrollY) || Number(g.pageYOffset) || 0;
  const scrollY =
    Math.round((Number.isFinite(rawScrollY) ? rawScrollY : 0) * 100) / 100;
  const docScrollHeight = Math.max(
    Number(de && de.scrollHeight) || 0,
    Number(body && body.scrollHeight) || 0,
    vh,
  );
  const contentScrollHeight = scroller ? Number(scroller.scrollHeight) || 0 : docScrollHeight;
  const contentClientHeight = scroller ? Number(scroller.clientHeight) || 0 : vh;
  const out: {
    scrollY: number;
    scrollHeight: number;
    clientHeight: number;
    sticky?: ProbeScrollSticky[];
    selectors: Record<string, ProbeSelectorMatch[]>;
  } = {
    scrollY: scrollY,
    scrollHeight: Math.round(contentScrollHeight),
    clientHeight: Math.round(contentClientHeight),
    selectors: {},
  };

  if (arg && arg.sticky === true) {
    const sticky: ProbeScrollSticky[] = [];
    try {
      const marked = doc.querySelectorAll("[data-__probe_sticky]");
      const items: Array<{ el: any; order: number }> = [];
      for (let i = 0; i < marked.length && i < 20; i++) {
        const el = marked[i];
        if (!el) continue;
        let order = i;
        try {
          const attr = el.getAttribute ? el.getAttribute("data-__probe_sticky") : null;
          if (attr !== null && attr !== undefined && attr !== "") {
            const parsed = Number(attr);
            if (Number.isFinite(parsed)) order = parsed;
          }
        } catch {}
        items.push({ el: el, order: order });
      }
      items.sort(function (a: any, b: any): number {
        return a.order - b.order;
      });
      for (let i = 0; i < items.length && i < 20 && sticky.length < 20; i++) {
        const el = items[i].el;
        try {
          let s: any = null;
          try {
            s = g.getComputedStyle(el);
          } catch {}
          const r = el.getBoundingClientRect();
          let label = tagOf(el);
          if (el.id) label += "#" + String(el.id).slice(0, 60);
          else {
            const cls = classListOf(el);
            if (cls.length > 0) label += "." + cls[0];
          }
          const r2 = function (v: any): number {
            const n = Number(v);
            return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
          };
          sticky.push({
            selector: label.slice(0, 120),
            tag: tagOf(el),
            rect: roundRect(r),
            top: String(s && s.top !== undefined && s.top !== null ? s.top : "").slice(0, 60),
            offsets: {
              top: r2(r && r.top !== undefined ? r.top : r && r.y),
              right: r2(
                vw -
                  Number(
                    r && r.right !== undefined
                      ? r.right
                      : (Number(r && r.x) || 0) + (Number(r && r.width) || 0),
                  ),
              ),
              bottom: r2(
                vh -
                  Number(
                    r && r.bottom !== undefined
                      ? r.bottom
                      : (Number(r && r.y) || 0) + (Number(r && r.height) || 0),
                  ),
              ),
              left: r2(r && r.left !== undefined ? r.left : r && r.x),
            },
          });
        } catch {}
      }
    } catch {}
    out.sticky = sticky;
  }

  const selectors = arg && Array.isArray(arg.selectors) ? arg.selectors.slice(0, 20) : [];
  const props = arg && Array.isArray(arg.props) ? arg.props.slice(0, 32) : [];
  for (let i = 0; i < selectors.length; i++) {
    const sel = String(selectors[i]);
    const matches: ProbeSelectorMatch[] = [];
    try {
      const list = doc.querySelectorAll(sel);
      for (let j = 0; j < list.length && j < 10; j++) {
        const el = list[j];
        matches.push({
          rect: roundRect(el.getBoundingClientRect()),
          styles: readStyles(el, props),
        });
      }
    } catch {}
    Object.defineProperty(out.selectors, sel, {
      value: matches,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
};

export const HOVER_PREPARE_SNIPPET = function (arg: {
  selector: string;
  index: number;
  props: string[];
}): { rect?: ProbeRect; styles?: Record<string, string>; visible?: boolean; error?: string } {
  const g = globalThis as any;
  const doc = g.document;

  function roundRect(r: any): ProbeRect {
    function r2(v: any): number {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
    }
    const x = r ? (typeof r.x === "number" ? r.x : r.left) : 0;
    const y = r ? (typeof r.y === "number" ? r.y : r.top) : 0;
    return { x: r2(x), y: r2(y), width: r2(r && r.width), height: r2(r && r.height) };
  }
  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/[\t\n\r]/g, "")
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'\u0060]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'\u0060]+$/, "");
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
      const credentialLike = /^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body);
      if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !credentialLike) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const name = scheme[1].toLowerCase();
      if (name !== "http" && name !== "https" && name !== "ftp" && name !== "ws" && name !== "wss" && name !== "file") {
        return name + ":";
      }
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
    let out = String(value == null ? "" : value).replace(/[\t\n\r]/g, "");
    out = out.replace(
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
      /(?:[a-z][a-z0-9+-]*:\/\/|(?:blob|view-source|filesystem|data|javascript|vbscript|mailto|tel|urn):|\/\/)[^\s"'\u0060<>)]*/gi,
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
  function readStyle(cs: any, p: string): string {
    let value = "";
    try {
      const camel = String(p).replace(/-([a-z])/g, function (_m: string, c: string): string {
        return c.toUpperCase();
      });
      const kebab = String(p).replace(/[A-Z]/g, function (m: string): string {
        return "-" + m.toLowerCase();
      });
      try {
        const idl = cs ? cs[camel] : undefined;
        if (typeof idl === "string" && idl !== "") value = idl;
      } catch {}
      if (value === "" && cs && typeof cs.getPropertyValue === "function") {
        try {
          const v1 = cs.getPropertyValue(kebab);
          if (v1 !== undefined && v1 !== null && String(v1) !== "") value = String(v1);
        } catch {}
        if (value === "" && kebab !== p) {
          try {
            const v2 = cs.getPropertyValue(String(p));
            if (v2 !== undefined && v2 !== null && String(v2) !== "") value = String(v2);
          } catch {}
        }
      }
    } catch {}
    return scrubCssValue(String(value)).slice(0, 240);
  }
  function readStyles(el: any, props: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {}
    if (!cs) return out;
    const list = Array.isArray(props) ? props : [];
    for (let i = 0; i < list.length && i < 32; i++) {
      const p = String(list[i]);
      if (!p || p === "__proto__" || p === "prototype" || p === "constructor") continue;
      out[p] = readStyle(cs, p);
    }
    return out;
  }

  try {
    const stale = doc.querySelectorAll("[data-__probe_hover]");
    for (let i = 0; i < stale.length && i < 5; i++) {
      try {
        stale[i].removeAttribute("data-__probe_hover");
      } catch {}
    }
  } catch {}

  const selector = String((arg && arg.selector) || "").slice(0, 512);
  const index = Math.max(0, Math.floor(Number(arg && arg.index) || 0));
  let list: any;
  try {
    list = doc.querySelectorAll(selector);
  } catch (err) {
    const msg = err && (err as any).message ? String((err as any).message) : String(err);
    return {
      error: 'Invalid selector "' + selector.slice(0, 120) + '": ' + msg.slice(0, 200),
    };
  }
  if (!list || list.length <= index || !list[index]) {
    return {
      error:
        'No element matched selector "' + selector.slice(0, 120) + '" at index ' + index,
    };
  }
  const el = list[index];
  try {
    el.setAttribute("data-__probe_hover", "1");
  } catch {}
  let r: any = null;
  try {
    r = el.getBoundingClientRect();
  } catch {
    r = null;
  }
  const vw = Number(g.innerWidth || 0);
  const vh = Number(g.innerHeight || 0);
  const rx = r ? (typeof r.x === "number" ? r.x : Number(r.left) || 0) : 0;
  const ry = r ? (typeof r.y === "number" ? r.y : Number(r.top) || 0) : 0;
  const rw = r ? Number(r.width) || 0 : 0;
  const rh = r ? Number(r.height) || 0 : 0;
  if (r && (rx < 0 || ry < 0 || rx + rw > vw || ry + rh > vh)) {
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {
      try {
        el.scrollIntoView();
      } catch {}
    }
    try {
      r = el.getBoundingClientRect();
    } catch {}
  }
  let visible = true;
  try {
    const cs = g.getComputedStyle(el);
    if (cs) {
      const display = String(cs.display || "");
      const visibility = String(cs.visibility || "");
      if (display === "none" || visibility === "hidden" || visibility === "collapse") {
        visible = false;
      }
    }
  } catch {}
  return {
    rect: roundRect(r),
    styles: readStyles(el, arg && Array.isArray(arg.props) ? arg.props.slice(0, 32) : []),
    visible: visible,
  };
};

export const HOVER_SNAPSHOT_SNIPPET = function (arg: {
  props: string[];
}): {
  styles: Record<string, string>;
  hovered: boolean;
  occluded: boolean;
} | null {
  const g = globalThis as any;
  const doc = g.document;

  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/[\t\n\r]/g, "")
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'\u0060]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'\u0060]+$/, "");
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
      const credentialLike = /^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body);
      if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !credentialLike) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const name = scheme[1].toLowerCase();
      if (name !== "http" && name !== "https" && name !== "ftp" && name !== "ws" && name !== "wss" && name !== "file") {
        return name + ":";
      }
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
    let out = String(value == null ? "" : value).replace(/[\t\n\r]/g, "");
    out = out.replace(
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
      /(?:[a-z][a-z0-9+-]*:\/\/|(?:blob|view-source|filesystem|data|javascript|vbscript|mailto|tel|urn):|\/\/)[^\s"'\u0060<>)]*/gi,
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
  function readStyle(cs: any, p: string): string {
    let value = "";
    try {
      const camel = String(p).replace(/-([a-z])/g, function (_m: string, c: string): string {
        return c.toUpperCase();
      });
      const kebab = String(p).replace(/[A-Z]/g, function (m: string): string {
        return "-" + m.toLowerCase();
      });
      try {
        const idl = cs ? cs[camel] : undefined;
        if (typeof idl === "string" && idl !== "") value = idl;
      } catch {}
      if (value === "" && cs && typeof cs.getPropertyValue === "function") {
        try {
          const v1 = cs.getPropertyValue(kebab);
          if (v1 !== undefined && v1 !== null && String(v1) !== "") value = String(v1);
        } catch {}
        if (value === "" && kebab !== p) {
          try {
            const v2 = cs.getPropertyValue(String(p));
            if (v2 !== undefined && v2 !== null && String(v2) !== "") value = String(v2);
          } catch {}
        }
      }
    } catch {}
    return scrubCssValue(String(value)).slice(0, 240);
  }
  function readStyles(el: any, props: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {}
    if (!cs) return out;
    const list = Array.isArray(props) ? props : [];
    for (let i = 0; i < list.length && i < 32; i++) {
      const p = String(list[i]);
      if (!p || p === "__proto__" || p === "prototype" || p === "constructor") continue;
      out[p] = readStyle(cs, p);
    }
    return out;
  }

  let el: any = null;
  try {
    el = doc.querySelector("[data-__probe_hover]");
  } catch {}
  if (!el) return null;
  const styles = readStyles(
    el,
    arg && Array.isArray(arg.props) ? arg.props.slice(0, 32) : [],
  );
  let hovered = true;
  try {
    if (el && typeof el.matches === "function") {
      hovered = !!el.matches(":hover");
    }
  } catch {
    hovered = true;
  }
  let occluded = false;
  try {
    if (doc && typeof doc.elementFromPoint === "function") {
      const r = el.getBoundingClientRect();
      const left = Number(r && (r.left !== undefined ? r.left : r.x)) || 0;
      const top = Number(r && (r.top !== undefined ? r.top : r.y)) || 0;
      const cx = left + (Number(r && r.width) || 0) / 2;
      const cy = top + (Number(r && r.height) || 0) / 2;
      const hit = doc.elementFromPoint(cx, cy);
      if (hit) {
        let related = hit === el;
        if (!related && typeof el.contains === "function") {
          try {
            related = !!el.contains(hit);
          } catch {}
        }
        if (!related && typeof hit.contains === "function") {
          try {
            related = !!hit.contains(el);
          } catch {}
        }
        if (!related) occluded = true;
      }
    }
  } catch {}
  try {
    el.removeAttribute("data-__probe_hover");
  } catch {}
  return { styles: styles, hovered: hovered, occluded: occluded };
};

export const MEDIA_DOM_SNIPPET = function (): {
  elements: ProbeMediaElement[];
  truncated: boolean;
} {
  const g = globalThis as any;
  const doc = g.document;
  const elements: ProbeMediaElement[] = [];
  let truncated = false;

  function tagOf(el: any): string {
    return String(el && el.tagName ? el.tagName : "").toLowerCase() || "unknown";
  }
  function sameTagSiblings(el: any): number {
    let n = 0;
    try {
      const parent = el && el.parentElement;
      if (!parent || !parent.children || typeof parent.children.length !== "number") return 1;
      const tag = tagOf(el);
      for (let i = 0; i < parent.children.length && i < 300; i++) {
        if (tagOf(parent.children[i]) === tag) n++;
      }
    } catch {}
    return n || 1;
  }
  function nthOfType(el: any): number {
    try {
      const parent = el && el.parentElement;
      if (!parent || !parent.children || typeof parent.children.length !== "number") return 1;
      const tag = tagOf(el);
      let n = 0;
      for (let i = 0; i < parent.children.length && i < 300; i++) {
        if (tagOf(parent.children[i]) === tag) {
          n++;
          if (parent.children[i] === el) return n;
        }
      }
    } catch {}
    return 1;
  }
  function selectorPath(el: any): string {
    const parts: string[] = [];
    let cur: any = el;
    let depth = 0;
    while (cur && depth < 5) {
      const tag = tagOf(cur);
      const id = cur.id ? String(cur.id).slice(0, 60) : "";
      let seg = tag + (id ? "#" + id : "");
      if (!id && sameTagSiblings(cur) > 1) seg += ":nth-of-type(" + nthOfType(cur) + ")";
      parts.unshift(seg);
      if (cur === doc.body || cur === doc.documentElement) break;
      cur = cur.parentElement || null;
      depth++;
    }
    return parts.join(" > ").slice(0, 240);
  }
  function scrubBareUrl(value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/[\t\n\r]/g, "")
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'\u0060]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'\u0060]+$/, "");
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
      const credentialLike = /^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body);
      if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !credentialLike) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const name = scheme[1].toLowerCase();
      if (name !== "http" && name !== "https" && name !== "ftp" && name !== "ws" && name !== "wss" && name !== "file") {
        return name + ":";
      }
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
  function mediaUrl(value: any): string {
    const s = String(value || "")
      .replace(/^[\s\u0000-\u001f\u007f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f"'`]+$/, "");
    if (!s) return "";
    return scrubUrlValue(s).slice(0, 500);
  }
  function scrubSrcsetValue(value: any): string {
    let s = String(value == null ? "" : value).replace(/[\t\n\r]/g, "");
    s = s.replace(/data:[^\s]+/gi, function (m: string): string {
      const match = /^data:([^;,#?]*)/i.exec(m);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime
        .replace(/[\s\u0000-\u001f\u007f]/g, "")
        .replace(/[@:].*$/, "")
        .slice(0, 120);
      return mime ? "data:" + mime : "data:";
    });
    s = s.replace(
      /(?:blob|view-source|filesystem|javascript|vbscript|mailto|tel|urn):[^\s,]*/gi,
      function (m: string): string {
        return scrubUrlValue(m);
      },
    );
    s = s.replace(
      /([a-z][a-z0-9+-]*:\/\/|\/\/)([^\s,/?#]+)/gi,
      function (_m: string, pre: string, authority: string): string {
        const at = authority.lastIndexOf("@");
        return pre + (at >= 0 ? authority.slice(at + 1) : authority);
      },
    );
    s = s.replace(/((?:[a-z][a-z0-9+-]*:)?\/\/[^\s,]*)[?#][^\s,]*/gi, "$1");
    s = s.replace(/(^|,)\s*([^\s,]+)[?#][^\s,]*/g, "$1 $2");
    return s.slice(0, 2000);
  }
  function attr(el: any, name: string): string {
    try {
      const v = el.getAttribute ? el.getAttribute(name) : null;
      return v === null || v === undefined ? "" : String(v);
    } catch {
      return "";
    }
  }

  let nodes: any[] = [];
  try {
    nodes = Array.from(doc.querySelectorAll("img, video, audio") || []);
  } catch {
    nodes = [];
  }
  if (nodes.length > 100) truncated = true;
  for (let i = 0; i < nodes.length && i < 100; i++) {
    const el = nodes[i];
    const tag = tagOf(el);
    const row: ProbeMediaElement = { selector: selectorPath(el), tag: tag };
    if (tag === "img") {
      row.currentSrc = mediaUrl(el.currentSrc || attr(el, "src"));
      row.src = mediaUrl(el.src || attr(el, "src"));
      const imgSrcset = attr(el, "srcset");
      if (imgSrcset) row.srcset = scrubSrcsetValue(imgSrcset);
      row.naturalWidth = Number(el.naturalWidth) || 0;
      row.naturalHeight = Number(el.naturalHeight) || 0;
    } else {
      row.currentSrc = mediaUrl(el.currentSrc || el.src || attr(el, "src"));
      const poster = attr(el, "poster");
      if (poster) row.poster = mediaUrl(poster);
      const duration = Number(el.duration);
      row.duration = Number.isFinite(duration) ? duration : null;
      if (tag === "video") {
        row.videoWidth = Number(el.videoWidth) || 0;
        row.videoHeight = Number(el.videoHeight) || 0;
      }
    }
    let sourceParent: any = null;
    if (tag === "video" || tag === "audio") sourceParent = el;
    else if (tag === "img" && el.parentElement && tagOf(el.parentElement) === "picture") {
      sourceParent = el.parentElement;
    }
    if (sourceParent) {
      let srcList: any[] = [];
      try {
        srcList = Array.from(sourceParent.querySelectorAll("source") || []);
      } catch {
        srcList = [];
      }
      if (srcList.length > 10) truncated = true;
      const sources: ProbeMediaSource[] = [];
      for (let j = 0; j < srcList.length && j < 10; j++) {
        const sEl = srcList[j];
        const item: ProbeMediaSource = { selector: selectorPath(sEl) };
        const sv = attr(sEl, "src");
        if (sv) item.src = mediaUrl(sv);
        const ss = attr(sEl, "srcset");
        if (ss) item.srcset = scrubSrcsetValue(ss);
        const st = attr(sEl, "type");
        if (st) item.type = st.slice(0, 60);
        const sm = attr(sEl, "media");
        if (sm) item.media = sm.slice(0, 100);
        sources.push(item);
      }
      if (sources.length > 0) row.sources = sources;
    }
    elements.push(row);
  }
  return { elements: elements, truncated: truncated };
};

export const DUMP_COMPUTED_SNIPPET = function (arg: {
  selector: string;
  depth: number;
  maxNodes: number;
  props: string[];
  includeHtml?: boolean;
}): {
  count: number;
  truncated: boolean;
  rootsDumped: number;
  nodes: Array<DumpComputedNode & { rootIndex: number }>;
  error?: string;
} {
  const g = globalThis as any;
  const doc = g.document;

  function tagOf(el: any): string {
    return String(el && el.tagName ? el.tagName : "").toLowerCase() || "unknown";
  }
  function classListOf(el: any): string[] {
    const out: string[] = [];
    try {
      const cl = el && el.classList;
      if (cl && typeof cl.length === "number") {
        for (let i = 0; i < cl.length && i < 20; i++) out.push(String(cl[i]).slice(0, 60));
      }
    } catch {}
    return out;
  }
  function roundRect(r: any): ProbeRect {
    function r2(v: any): number {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
    }
    const x = r ? (typeof r.x === "number" ? r.x : r.left) : 0;
    const y = r ? (typeof r.y === "number" ? r.y : r.top) : 0;
    return { x: r2(x), y: r2(y), width: r2(r && r.width), height: r2(r && r.height) };
  }
  function safeRect(el: any): any {
    try {
      return el.getBoundingClientRect();
    } catch {
      return null;
    }
  }
  function sameTagSiblings(el: any): number {
    let n = 0;
    try {
      const parent = el && el.parentElement;
      if (!parent || !parent.children || typeof parent.children.length !== "number") return 1;
      const tag = tagOf(el);
      for (let i = 0; i < parent.children.length && i < 300; i++) {
        if (tagOf(parent.children[i]) === tag) n++;
      }
    } catch {}
    return n || 1;
  }
  function nthOfType(el: any): number {
    try {
      const parent = el && el.parentElement;
      if (!parent || !parent.children || typeof parent.children.length !== "number") return 1;
      const tag = tagOf(el);
      let n = 0;
      for (let i = 0; i < parent.children.length && i < 300; i++) {
        if (tagOf(parent.children[i]) === tag) {
          n++;
          if (parent.children[i] === el) return n;
        }
      }
    } catch {}
    return 1;
  }
  function readStyle(cs: any, p: string): string {
    let value = "";
    try {
      const camel = String(p).replace(/-([a-z])/g, function (_m: string, c: string): string {
        return c.toUpperCase();
      });
      const kebab = String(p).replace(/[A-Z]/g, function (m: string): string {
        return "-" + m.toLowerCase();
      });
      try {
        const idl = cs ? cs[camel] : undefined;
        if (typeof idl === "string" && idl !== "") value = idl;
      } catch {}
      if (value === "" && cs && typeof cs.getPropertyValue === "function") {
        try {
          const v1 = cs.getPropertyValue(kebab);
          if (v1 !== undefined && v1 !== null && String(v1) !== "") value = String(v1);
        } catch {}
        if (value === "" && kebab !== p) {
          try {
            const v2 = cs.getPropertyValue(String(p));
            if (v2 !== undefined && v2 !== null && String(v2) !== "") value = String(v2);
          } catch {}
        }
      }
    } catch {}
    return scrubStyleAttr(String(value)).slice(0, 240);
  }
  function readStyles(el: any, props: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    let cs: any = null;
    try {
      cs = g.getComputedStyle(el);
    } catch {}
    if (!cs) return out;
    const list = Array.isArray(props) ? props : [];
    for (let i = 0; i < list.length && i < 32; i++) {
      const p = String(list[i]);
      if (!p || p === "__proto__" || p === "prototype" || p === "constructor") continue;
      out[p] = readStyle(cs, p);
    }
    return out;
  }

  const TEXT_CHAR_CAP = 4000;
  function boundedText(root: any): string {
    try {
      if (!root) return "";
      const kids = root.childNodes;
      if (kids === undefined || kids === null || typeof kids.length !== "number") {
        // Non-DOM test doubles only; browser Nodes always expose childNodes.
        return String(root.textContent == null ? "" : root.textContent).slice(0, TEXT_CHAR_CAP);
      }
      let out = "";
      const stack: any[] = [root];
      let visited = 0;
      while (stack.length > 0 && visited < 3000 && out.length < TEXT_CHAR_CAP) {
        const node = stack.pop();
        visited++;
        if (!node) continue;
        const nt = Number(node.nodeType);
        if (nt === 3 || nt === 4) {
          let chunk = node.nodeValue;
          if (chunk === undefined || chunk === null) chunk = node.textContent;
          out += String(chunk == null ? "" : chunk);
          continue;
        }
        if (nt !== 1 && nt !== 9 && nt !== 11) continue;
        const children = node.childNodes;
        if (!children || typeof children.length !== "number") continue;
        const n = Math.min(Number(children.length) || 0, 500);
        for (let i = n - 1; i >= 0; i--) stack.push(children[i]);
      }
      return out.slice(0, TEXT_CHAR_CAP);
    } catch {
      return "";
    }
  }
  function escapeHtmlText(value: any): string {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }
  function trimUrlText(value: any): string {
    return String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
  }
  function dataUrlMimeOnly(value: string): string {
    const match = /^data:([^;,#?]*)/i.exec(String(value == null ? "" : value).trim());
    let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
    mime = mime.replace(/[\s\u0000-\u001f\u007f]/g, "").replace(/[@:].*$/, "").slice(0, 120);
    return mime ? "data:" + mime : "data:";
  }
  function findDataUrlIndex(text: string): number {
    const match = /(?:^|[^a-z0-9+.-/:@_~%])data:/i.exec(text);
    return match ? match.index + match[0].length - 5 : -1;
  }
  function redactBareUrlValue(value: string): string {
    let out = String(value == null ? "" : value).replace(/\/\/[^\s/]*@/g, "//");
    out = out.replace(/[?#][\s\S]*$/, "");
    return out;
  }
  function redactUrlValue(value: any): string {
    const raw = trimUrlText(value).replace(/[\t\n\r]/g, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) return dataUrlMimeOnly(raw);
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1].toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      const credentialLike = /^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body);
      if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !credentialLike) {
        return scheme + ":" + redactUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + redactUrlValue(body.slice(httpIndex));
      return scheme + ":" + redactBareUrlValue(body).replace(/^[^/@\s]+@/, "");
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      const name = scheme[1].toLowerCase();
      if (name !== "http" && name !== "https" && name !== "ftp" && name !== "ws" && name !== "wss" && name !== "file") {
        return name + ":";
      }
      const prefix = scheme[1] + ":";
      let rest = raw.slice(prefix.length);
      if (rest.slice(0, 2) === "//") {
        rest = rest.replace(/^\/\/[^\s/]*@/, "//");
        rest = rest.replace(/[?#][\s\S]*$/, "");
        return prefix + rest;
      }
      rest = rest.replace(/^[^/@\s]+@/, "");
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return redactBareUrlValue(raw);
  }
  function looksSensitiveValue(value: string): boolean {
    const s = String(value == null ? "" : value);
    if (!s) return false;
    if (/(?:^|[^a-z0-9+.-/:@_~%])(?:blob|view-source|filesystem|data|javascript|vbscript|mailto|tel|urn):/i.test(s)) return true;
    if (/\/\/[^\s/]*@/.test(s)) return true;
    if (/(?:^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/.test(s)) return true;
    if (/[?&][^=\s&#]+=/.test(s)) return true;
    if (/(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#]/.test(s)) return true;
    if (/(?:^|[\s"'(=,])[^\s]*\.(?:html?|php|aspx?|jsp)[?#]/i.test(s)) return true;
    return false;
  }
  function scrubSensitiveValue(value: string): string {
    let out = String(value == null ? "" : value);
    const dataAt = findDataUrlIndex(out);
    if (dataAt !== -1) {
      out = out.slice(0, dataAt) + dataUrlMimeOnly(out.slice(dataAt));
    }
    out = out.replace(
      /(?:[a-z][a-z0-9+-]*:\/\/|(?:blob|view-source|filesystem|data|javascript|vbscript|mailto|tel|urn):|\/\/)[^\s"'`<>)]*/gi,
      function (match: string): string {
        return redactUrlValue(match);
      },
    );
    if (looksSensitiveValue(out)) {
      out = out.replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//");
      out = out.replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1");
      out = out.replace(/[?#][\s\S]*$/, "");
    }
    return out;
  }
  function scrubStyleAttr(value: string): string {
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
        return "url(" + quote + redactUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    if (looksSensitiveValue(out)) out = scrubSensitiveValue(out);
    return out;
  }
  function resolveUrlAttrKind(name: any): string {
    const n = String(name == null ? "" : name).toLowerCase();
    if (!n) return "";
    if (n === "style") return "style";
    if (n === "srcset") return "srcset";
    const urlAttrs: any = {
      href: 1,
      src: 1,
      poster: 1,
      action: 1,
      formaction: 1,
      data: 1,
      cite: 1,
      background: 1,
      "xlink:href": 1,
      longdesc: 1,
      usemap: 1,
      manifest: 1,
      icon: 1,
      codebase: 1,
      profile: 1,
      classid: 1,
    };
    if (urlAttrs[n]) return "url";
    const sep = Math.max(n.lastIndexOf("-"), n.lastIndexOf(":"));
    if (sep !== -1) {
      const suffix = n.slice(sep + 1);
      if (suffix === "style") return "style";
      if (suffix === "srcset") return "srcset";
      if (urlAttrs[suffix]) return "url";
    }
    return "";
  }
  function sanitizeAttrValue(value: any, name?: any): string {
    const raw = String(value == null ? "" : value);
    if (!raw) return raw;
    const kind = resolveUrlAttrKind(name);
    if (kind === "style") return scrubStyleAttr(raw);
    if (kind === "srcset") return scrubSensitiveValue(raw);
    const trimmed = trimUrlText(raw);
    const urlLike =
      !!trimmed &&
      (/^data:/i.test(trimmed) ||
        /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
        trimmed.slice(0, 2) === "//");
    if (kind === "url" || urlLike) return redactUrlValue(raw);
    if (looksSensitiveValue(raw)) return scrubSensitiveValue(raw);
    return raw;
  }
  function escapeAttr(value: any, name?: any): string {
    const raw = String(value == null ? "" : value);
    const escaped = escapeHtmlText(raw).replace(/"/g, "&quot;");
    const needsRedaction =
      escaped.length > 80 ||
      (resolveUrlAttrKind(name) === "" && looksSensitiveValue(raw));
    if (!needsRedaction) return escaped;
    // Redact before clipping so long URL credentials keep their @ delimiter.
    return escapeHtmlText(sanitizeAttrValue(raw, name)).replace(/"/g, "&quot;").slice(0, 80);
  }
  function boundedHtml(root: any, limit: number): string {
    try {
      if (!root) return "";
      if (typeof root.nodeType !== "number") {
        // Non-DOM test doubles only; real DOM elements use the bounded walk below.
        const raw = scrubSensitiveValue(String(root.outerHTML == null ? "" : root.outerHTML));
        if (raw.length <= limit) return raw;
        const sliced = raw.slice(0, limit);
        const lastLt = sliced.lastIndexOf("<");
        const lastGt = sliced.lastIndexOf(">");
        return lastLt > lastGt ? sliced.slice(0, lastLt) : sliced;
      }
      const out: string[] = [];
      let len = 0;
      let visited = 0;
      const stack: any[] = [{ node: root, close: false }];
      const voidTags: any = {
        area: 1,
        base: 1,
        br: 1,
        col: 1,
        embed: 1,
        hr: 1,
        img: 1,
        input: 1,
        link: 1,
        meta: 1,
        param: 1,
        source: 1,
        track: 1,
        wbr: 1,
      };
      function append(part: string): boolean {
        if (len >= limit) return false;
        const room = limit - len;
        const piece = part.length > room ? part.slice(0, room) : part;
        if (piece) {
          out.push(piece);
          len += piece.length;
        }
        return len < limit;
      }
      while (stack.length > 0 && len < limit && visited < 200) {
        const item = stack.pop();
        if (!item) continue;
        const node = item.node;
        if (item.close) {
          const tag = String(node && node.tagName ? node.tagName : "div").toLowerCase();
          if (!append("</" + tag + ">")) break;
          continue;
        }
        visited++;
        const nt = Number(node && node.nodeType);
        if (nt === 3 || nt === 4) {
          let text = node.nodeValue;
          if (text === undefined || text === null) text = node.textContent;
          if (!append(escapeHtmlText(scrubSensitiveValue(text)))) break;
          continue;
        }
        if (nt !== 1) continue;
        const tag = String(node.tagName || "div").toLowerCase();
        let open = "<" + tag;
        const attrs = node.attributes;
        if (attrs && typeof attrs.length === "number") {
          const an = Math.min(Number(attrs.length) || 0, 8);
          for (let i = 0; i < an; i++) {
            const a = attrs[i];
            if (!a) continue;
            const name = String(a.name || "")
              .replace(/[^a-zA-Z0-9_:-]/g, "")
              .slice(0, 32);
            if (!name) continue;
            open += ' ' + name + '="' + escapeAttr(a.value, name) + '"';
            if (open.length > 300) break;
          }
        }
        open += ">";
        // Never emit a truncated opening tag mid-attribute; drop it if it does not fit.
        if (open.length > limit - len) break;
        if (!append(open)) break;
        if (voidTags[tag]) continue;
        stack.push({ node: node, close: true });
        const kids = node.childNodes;
        if (kids && typeof kids.length === "number") {
          const kn = Math.min(Number(kids.length) || 0, 50);
          for (let i = kn - 1; i >= 0 && stack.length < 300; i--) {
            stack.push({ node: kids[i], close: false });
          }
        }
      }
      return out.join("").slice(0, limit);
    } catch {
      return "";
    }
  }

  const selector = String((arg && arg.selector) || "").slice(0, 512);
  let list: any;
  try {
    list = doc.querySelectorAll(selector);
  } catch (err) {
    const msg = err && (err as any).message ? String((err as any).message) : String(err);
    return {
      count: 0,
      truncated: false,
      rootsDumped: 0,
      nodes: [],
      error: 'Invalid selector "' + selector.slice(0, 120) + '": ' + msg.slice(0, 200),
    };
  }
  const count = list ? Number(list.length) || 0 : 0;
  if (count === 0 || !list[0]) {
    return { count: count, truncated: count > 0, rootsDumped: 0, nodes: [] };
  }

  const rawDepth = Number(arg && arg.depth);
  const maxDepth = Number.isFinite(rawDepth)
    ? Math.max(0, Math.min(12, Math.floor(rawDepth)))
    : 2;
  const rawMax = Number(arg && arg.maxNodes);
  const maxNodes = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(500, Math.floor(rawMax)))
    : 200;
  const props = arg && Array.isArray(arg.props) ? arg.props.slice(0, 32) : [];
  const includeHtml = !!(arg && arg.includeHtml);
  const nodes: Array<DumpComputedNode & { rootIndex: number }> = [];
  let truncated = false;

  function visit(el: any, depth: number, parentPath: string, rootIndex: number): void {
    if (!el || nodes.length >= maxNodes) {
      truncated = true;
      return;
    }
    let seg = tagOf(el);
    if (el.id) seg += "#" + String(el.id).slice(0, 60);
    else if (sameTagSiblings(el) > 1) seg += ":nth-of-type(" + nthOfType(el) + ")";
    const path = (parentPath ? parentPath + " > " + seg : seg).slice(0, 240);
    const node: DumpComputedNode & { rootIndex: number } = {
      path: path,
      tag: tagOf(el),
      classes: classListOf(el),
      rect: roundRect(safeRect(el)),
      styles: readStyles(el, props),
      rootIndex: rootIndex,
    };
    if (el.id) node.id = String(el.id).slice(0, 60);
    try {
      const rawText = boundedText(el);
      const text = rawText.replace(/\s+/g, " ").trim().slice(0, 200);
      if (text) node.text = text;
    } catch {}
    if (includeHtml) {
      try {
        node.html = boundedHtml(el, 500);
      } catch {
        node.html = "";
      }
    }
    nodes.push(node);
    const kids: any[] = [];
    let childCount = 0;
    try {
      const children = el.children;
      if (children && typeof children.length === "number") {
        childCount = Math.max(0, Math.floor(Number(children.length) || 0));
        for (let i = 0; i < childCount && i < 300; i++) kids.push(children[i]);
      }
    } catch {}
    if (childCount > kids.length) truncated = true;
    if (kids.length === 0) return;
    if (depth >= maxDepth) {
      truncated = true;
      return;
    }
    for (let i = 0; i < kids.length; i++) {
      if (nodes.length >= maxNodes) {
        truncated = true;
        break;
      }
      visit(kids[i], depth + 1, path, rootIndex);
    }
  }

  let rootsDumped = 0;
  for (let r = 0; r < count; r++) {
    if (nodes.length >= maxNodes) {
      truncated = true;
      break;
    }
    const rootEl = list[r];
    if (!rootEl) {
      truncated = true;
      continue;
    }
    const before = nodes.length;
    visit(rootEl, 0, "", r);
    if (nodes.length > before) rootsDumped++;
  }
  if (rootsDumped < count) truncated = true;
  return {
    count: count,
    truncated: truncated,
    rootsDumped: rootsDumped,
    nodes: nodes,
  };
};

// ---------------------------------------------------------------------------
// Node-side normalization and orchestration helpers.
// ---------------------------------------------------------------------------

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function normalizeProps(input?: string[]): string[] {
  const source = Array.isArray(input) ? input : DEFAULT_PROPS;
  const out: string[] = [];
  for (const raw of source) {
    if (typeof raw !== "string") continue;
    const p = raw.trim();
    if (!PROP_NAME_RE.test(p)) continue;
    if (p === "__proto__" || p === "prototype" || p === "constructor") continue;
    if (out.indexOf(p) !== -1) continue;
    out.push(p);
    if (out.length >= MAX_PROPS) break;
  }
  return out.length > 0 ? out : DEFAULT_PROPS.slice();
}

function clipStr(value: unknown, max: number): string {
  return String(value ?? "").slice(0, max);
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : fallback;
}

function positiveNum(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function normalizeRect(raw: any): ProbeRect {
  return {
    x: num(raw && raw.x),
    y: num(raw && raw.y),
    width: num(raw && raw.width),
    height: num(raw && raw.height),
  };
}

function normalizeStyles(raw: any, props: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of props) {
    let value = "";
    try {
      const v = raw && typeof raw === "object" ? raw[p] : undefined;
      if (v !== undefined && v !== null) {
        value = redactCssUrls(String(v)).slice(0, 240);
      }
    } catch {}
    out[p] = value;
  }
  return out;
}

function normalizeError(err: unknown): string {
  let msg = "";
  try {
    msg = err instanceof Error ? err.message : String(err);
  } catch {
    msg = "Unknown error";
  }
  msg = redactUrlsInText(String(msg || "Unknown error"));
  msg = msg.slice(0, MAX_ERROR_CHARS);
  return msg || "Unknown error";
}

function redactUrlField(value: unknown, max = 1000): string {
  return clipStr(redactUrl(String(value ?? "")), max);
}

function redactSrcsetField(value: unknown, max = 500): string {
  return clipStr(redactSrcset(String(value ?? "")), max);
}

function redactErrorField(value: unknown, fallback: string): string {
  let raw = "";
  try {
    raw = String(value ?? "");
  } catch {
    raw = "";
  }
  return redactUrlsInText(raw || fallback).slice(0, MAX_ERROR_CHARS) || fallback;
}

async function pause(page: any, ms: number): Promise<void> {
  if (!(ms > 0)) return;
  try {
    if (typeof page?.waitForTimeout === "function") {
      await page.waitForTimeout(ms);
      return;
    }
  } catch {
    return;
  }
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 1000)));
  } catch {}
}

function finalUrlOf(page: any, fallback: string): string {
  try {
    return typeof page?.url === "function" ? String(page.url()) : fallback;
  } catch {
    return fallback;
  }
}

function headerValue(headers: Record<string, unknown>, name: string): string | null {
  const target = name.toLowerCase();
  try {
    for (const key of Object.keys(headers || {})) {
      if (key.toLowerCase() === target) {
        const v = (headers as any)[key];
        if (v === undefined || v === null) return null;
        return String(v);
      }
    }
  } catch {}
  return null;
}

async function runWithPage<T>(
  url: string,
  opts: RunPageOptions | undefined,
  run: (page: any) => Promise<T>,
  beforeGoto?: (page: any) => void | (() => void),
): Promise<T | { error: string }> {
  let browser: any = null;
  let cleanup: void | (() => void) = undefined;
  try {
    // Lazy default: playwright is only touched when the tool actually runs.
    const injectedLoader = typeof opts?.loader === "function";
    const loader = opts?.loader ?? (() => import("playwright" as string));
    let loaded: any;
    try {
      loaded = await loader();
    } catch (err) {
      if (!injectedLoader) return { error: CAPTURE_INSTALL_HINT };
      throw err;
    }
    const chrome = loaded?.chromium;
    if (!chrome || typeof chrome.launch !== "function") {
      if (!injectedLoader) return { error: CAPTURE_INSTALL_HINT };
      throw new Error("Playwright chromium launcher is unavailable");
    }
    try {
      browser = await chrome.launch({
        args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        ...(opts?.proxyServer
          ? { proxy: { server: opts.proxyServer, bypass: "<-loopback>" } }
          : {}),
      });
    } catch (err) {
      if (!injectedLoader) return { error: CAPTURE_INSTALL_HINT };
      throw err;
    }
    const { width, height, ...contextOpts } = resolveViewport(opts?.viewport ?? "desktop");
    const page = await browser.newPage({
      viewport: { width, height },
      ...contextOpts,
      serviceWorkers: "block",
    });
    await installSnippetShims(page);
    if (beforeGoto) cleanup = beforeGoto(page);
    const rawTimeout = Number(opts?.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(Math.floor(rawTimeout), 300_000)
        : 45_000;
    await page.goto(url, {
      waitUntil: opts?.waitStrategy ?? "load",
      timeout: timeoutMs,
    });
    const rawSettle = opts?.settleMs;
    const parsedSettle = Number(rawSettle);
    const settleMs =
      rawSettle === undefined
        ? DEFAULT_SETTLE_MS
        : Math.min(Math.max(0, Number.isFinite(parsedSettle) ? parsedSettle : 0), 30_000);
    if (settleMs > 0) await pause(page, settleMs);
    return await run(page);
  } catch (err) {
    return { error: normalizeError(err) };
  } finally {
    try {
      if (typeof cleanup === "function") cleanup();
    } catch {}
    try {
      if (browser && typeof browser.close === "function") await browser.close();
    } catch {
      /* keep the primary error */
    }
  }
}

function scrollStepFor(stepInput: unknown): number {
  const step =
    Number.isFinite(Number(stepInput)) && Number(stepInput) > 0
      ? Math.floor(Number(stepInput))
      : 150;
  return step < 1 ? 1 : step;
}

function buildScrollPositions(
  fromInput: number | undefined,
  toInput: number | undefined,
  stepInput: number | undefined,
  stepsInput: number | undefined,
  maxScroll: number,
): { positions: number[]; truncated: boolean } {
  const max = Math.max(0, num(maxScroll));
  let from = Number.isFinite(Number(fromInput)) ? num(fromInput) : 0;
  let to = Number.isFinite(Number(toInput)) ? num(toInput) : max;
  from = Math.max(0, Math.min(max, from));
  to = Math.max(0, Math.min(max, to));
  if (to < from) {
    const tmp = from;
    from = to;
    to = tmp;
  }
  function even(count: number): number[] {
    if (count <= 1) return [Math.round(from)];
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const y = i === count - 1 ? to : from + ((to - from) * i) / (count - 1);
      out.push(Math.round(y));
    }
    return out;
  }
  const rawSteps = Number(stepsInput);
  if (Number.isFinite(rawSteps) && rawSteps >= 1) {
    let count = Math.floor(rawSteps);
    let truncated = false;
    if (count > MAX_SCROLL_SAMPLES) {
      count = MAX_SCROLL_SAMPLES;
      truncated = true;
    }
    return { positions: even(count), truncated };
  }
  const step = scrollStepFor(stepInput);
  const positions: number[] = [];
  let truncated = false;
  for (let k = 0; k < 1000; k++) {
    const y = from + k * step;
    if (y > to + 1e-6) break;
    positions.push(Math.round(y));
    if (positions.length > MAX_SCROLL_SAMPLES) {
      truncated = true;
      break;
    }
  }
  if (!truncated && positions[positions.length - 1] !== Math.round(to)) {
    positions.push(Math.round(to));
    if (positions.length > MAX_SCROLL_SAMPLES) {
      truncated = true;
      positions.pop();
    }
  }
  if (truncated) return { positions: even(MAX_SCROLL_SAMPLES), truncated: true };
  return { positions: positions.length > 0 ? positions : [Math.round(from)], truncated: false };
}

function normalizeInfo(
  raw: any,
  profile: ViewportProfile,
): {
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  scrollWidth: number;
  scrollHeight: number;
} {
  const width = positiveNum(raw?.viewport?.width, profile.width);
  const height = positiveNum(raw?.viewport?.height, profile.height);
  const dpr = positiveNum(raw?.devicePixelRatio, profile.deviceScaleFactor ?? 1);
  const scrollWidth = Math.max(width, num(raw?.scrollWidth, width));
  const scrollHeight = Math.max(height, num(raw?.scrollHeight, height));
  return {
    viewport: { width, height },
    devicePixelRatio: dpr,
    scrollWidth,
    scrollHeight,
  };
}

function normalizeScrollSample(
  raw: any,
  fallbackY: number,
  selectors: string[],
  props: string[],
  sticky: boolean,
): ProbeScrollSample {
  const sample: ProbeScrollSample = {
    scrollY: num(raw?.scrollY, fallbackY),
    selectors: {},
  };
  const rawSelectors =
    raw && raw.selectors && typeof raw.selectors === "object" ? raw.selectors : {};
  for (const sel of selectors) {
    let rawMatches: any[] = [];
    try {
      if (Object.prototype.hasOwnProperty.call(rawSelectors, sel)) {
        const candidate = (rawSelectors as any)[sel];
        if (Array.isArray(candidate)) rawMatches = candidate;
      }
    } catch {}
    const matches: ProbeSelectorMatch[] = [];
    for (const item of rawMatches.slice(0, MAX_MATCHES_PER_SELECTOR)) {
      matches.push({
        rect: normalizeRect(item && item.rect),
        styles: normalizeStyles(item && item.styles, props),
      });
    }
    Object.defineProperty(sample.selectors, sel, {
      value: matches,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (sticky) {
    const rawSticky = Array.isArray(raw?.sticky) ? raw.sticky : [];
    const stickyOut: ProbeScrollSticky[] = [];
    for (const s of rawSticky.slice(0, 20)) {
      const off = (s && s.offsets) || {};
      stickyOut.push({
        selector: clipStr(s && s.selector, 120),
        tag: clipStr(s && s.tag, 40),
        rect: normalizeRect(s && s.rect),
        top: clipStr(s && s.top, 60),
        offsets: {
          top: num(off.top),
          right: num(off.right),
          bottom: num(off.bottom),
          left: num(off.left),
        },
      });
    }
    sample.sticky = stickyOut;
  }
  return sample;
}

function normalizeMediaElement(raw: any): ProbeMediaElement {
  const tag = clipStr(raw && raw.tag, 20).toLowerCase();
  const out: ProbeMediaElement = {
    selector: clipStr(raw && raw.selector, 240),
    tag,
  };
  if (raw && raw.currentSrc !== undefined) out.currentSrc = redactUrlField(raw.currentSrc, 500);
  if (raw && raw.src !== undefined) out.src = redactUrlField(raw.src, 500);
  if (raw && raw.srcset !== undefined) out.srcset = redactSrcsetField(raw.srcset, 300);
  if (raw && raw.poster !== undefined) out.poster = redactUrlField(raw.poster, 500);
  if (raw && raw.naturalWidth !== undefined) out.naturalWidth = num(raw.naturalWidth);
  if (raw && raw.naturalHeight !== undefined) out.naturalHeight = num(raw.naturalHeight);
  if (raw && raw.duration !== undefined) {
    out.duration =
      typeof raw.duration === "number" && Number.isFinite(raw.duration) ? raw.duration : null;
  }
  if (raw && raw.videoWidth !== undefined) out.videoWidth = num(raw.videoWidth);
  if (raw && raw.videoHeight !== undefined) out.videoHeight = num(raw.videoHeight);
  if (raw && Array.isArray(raw.sources)) {
    const sources: ProbeMediaSource[] = [];
    for (const s of raw.sources.slice(0, MAX_MEDIA_SOURCES)) {
      const item: ProbeMediaSource = { selector: clipStr(s && s.selector, 240) };
      if (s && s.src !== undefined) item.src = redactUrlField(s.src, 500);
      if (s && s.srcset !== undefined) item.srcset = redactSrcsetField(s.srcset, 300);
      if (s && s.type !== undefined) item.type = clipStr(s.type, 60);
      if (s && s.media !== undefined) item.media = clipStr(s.media, 100);
      sources.push(item);
    }
    if (sources.length > 0) out.sources = sources;
  }
  return out;
}

function normalizeDumpNode(raw: any, props: string[], includeHtml: boolean): DumpComputedNode {
  const node: DumpComputedNode = {
    path: clipStr(raw && raw.path, 240),
    tag: clipStr(raw && raw.tag, 40).toLowerCase(),
    classes: Array.isArray(raw && raw.classes)
      ? raw.classes.slice(0, 20).map((c: any) => clipStr(c, 60))
      : [],
    rect: normalizeRect(raw && raw.rect),
    styles: normalizeStyles(raw && raw.styles, props),
  };
  const id = clipStr(raw && raw.id, 60);
  if (id) node.id = id;
  const text = clipStr(redactUrlsInText(String(raw && raw.text != null ? raw.text : "")), 200);
  if (text) node.text = text;
  if (includeHtml && raw && raw.html !== undefined && raw.html !== null) {
    node.html = clipStr(redactHtmlUrls(String(raw.html)), 500);
  }
  return node;
}

// ---------------------------------------------------------------------------
// Public APIs.
// ---------------------------------------------------------------------------

export async function probePage(
  url: string,
  opts?: ProbePageOptions,
): Promise<ProbePageResult | { error: string }> {
  const props = normalizeProps(opts?.props);
  const rawSelectors = Array.isArray(opts?.selectors) ? opts.selectors : [];
  const normalizedSelectors: string[] = [];
  for (const raw of rawSelectors) {
    if (typeof raw !== "string") continue;
    const sel = raw.slice(0, MAX_SELECTOR_LENGTH);
    if (!sel) continue;
    if (normalizedSelectors.indexOf(sel) === -1) normalizedSelectors.push(sel);
  }
  const selectors = normalizedSelectors.slice(0, MAX_SELECTORS);
  const selectorsTruncated = normalizedSelectors.length > MAX_SELECTORS;

  const rawHover = Array.isArray(opts?.hover) ? opts.hover : [];
  const hoverRequests = rawHover.slice(0, MAX_HOVER_SAMPLES);
  const hoverSamplesTruncated = rawHover.length > MAX_HOVER_SAMPLES;

  const overlays = opts?.overlays === "keep" ? "keep" : "dismiss";
  const media = opts?.media === true;
  const sticky = opts?.sticky === true;
  const profile = resolveViewport(opts?.viewport ?? "desktop");

  const mediaState: { responses: ProbeResponseRecord[]; responsesTruncated: boolean } = {
    responses: [],
    responsesTruncated: false,
  };

  function handleResponse(response: any): void {
    try {
      if (mediaState.responses.length >= MAX_RESPONSES) {
        mediaState.responsesTruncated = true;
        return;
      }
      const req =
        typeof response?.request === "function" ? response.request() : response?.request;
      let resourceType = "";
      try {
        if (typeof req?.resourceType === "function") resourceType = String(req.resourceType() || "");
        else if (typeof req?.resourceType === "string") resourceType = req.resourceType;
      } catch {}
      let headers: Record<string, unknown> = {};
      try {
        if (typeof response?.headers === "function") headers = response.headers() || {};
        else if (response?.headers && typeof response.headers === "object") {
          headers = response.headers;
        }
      } catch {}
      const contentType = headerValue(headers, "content-type");
      const lengthHeader = headerValue(headers, "content-length");
      let contentLength: number | null = null;
      if (lengthHeader !== null) {
        const n = Number(lengthHeader);
        if (Number.isFinite(n) && n >= 0) contentLength = Math.floor(n);
      }
      let status = 0;
      try {
        status = Number(typeof response?.status === "function" ? response.status() : response?.status);
      } catch {}
      if (!Number.isFinite(status)) status = 0;
      let responseUrl = "";
      try {
        responseUrl = String(
          typeof response?.url === "function" ? response.url() : response?.url ?? "",
        );
      } catch {}
      mediaState.responses.push({
        url: redactUrlField(responseUrl, 1000),
        resourceType: resourceType.slice(0, 40),
        status: Math.max(0, Math.floor(status)),
        contentType: contentType === null ? null : contentType.slice(0, 120),
        contentLength,
      });
    } catch {
      /* malformed response events are ignored */
    }
  }

  return runWithPage(
    url,
    opts,
    async (page) => {
      let overlaysDismissed: string[] = [];
      let overlaysUrlChanged = false;
      if (overlays === "dismiss") {
        const dismissal = await dismissOverlays(page);
        overlaysDismissed = dismissal.dismissed.slice(0, 10);
        overlaysUrlChanged = dismissal.urlChanged === true;
      }

      const rawInfo = await page.evaluate(PAGE_INFO_SNIPPET, { probe: "info" });
      const info = normalizeInfo(rawInfo, profile);

      const selectorErrors: ProbeSelectorError[] = [];
      let validSelectors = selectors;
      if (selectors.length > 0) {
        const validation = await page.evaluate(VALIDATE_SELECTORS_SNIPPET, {
          probe: "validate",
          selectors,
        });
        const errors = Array.isArray(validation?.errors) ? validation.errors : [];
        const invalid = new Set<string>();
        for (const e of errors) {
          const sel = clipStr(e && e.selector, MAX_SELECTOR_LENGTH);
          if (!sel || invalid.has(sel)) continue;
          invalid.add(sel);
          selectorErrors.push({
            selector: sel,
            error: clipStr(redactUrlsInText(String(e && e.error ? e.error : "")), 240) || "Invalid selector",
          });
          if (selectorErrors.length >= MAX_SELECTORS) break;
        }
        validSelectors = selectors.filter((sel) => !invalid.has(sel));
      }

      const warnings: string[] = [];
      let stickyCount = 0;
      let stickyTruncated = false;
      if (sticky) {
        try {
          const discovered = await page.evaluate(STICKY_DISCOVER_SNIPPET, {
            probe: "sticky-discover",
          });
          if (!discovered || typeof discovered !== "object") {
            stickyTruncated = true;
          } else {
            const rawCount = Number(discovered.count);
            if (Number.isFinite(rawCount) && rawCount >= 0) {
              stickyCount = Math.min(20, Math.floor(rawCount));
              if (rawCount > 20) stickyTruncated = true;
            }
            if (discovered.truncated === true) stickyTruncated = true;
          }
        } catch {
          stickyTruncated = true;
          warnings.push("Sticky element discovery failed; sticky offsets are incomplete.");
        }
      }

      let scrollMode: "document" | "element" = "document";
      let scrollRoot: string | undefined;
      let initialScrollHeight = info.scrollHeight;
      let initialClientHeight = info.viewport.height;
      try {
        const rawRoot = await page.evaluate(SCROLL_ROOT_SNIPPET, { probe: "scroll-root" });
        if (rawRoot && typeof rawRoot === "object") {
          const rsh = Number(rawRoot.scrollHeight);
          const rch = Number(rawRoot.clientHeight);
          if (
            rawRoot.mode === "element" &&
            typeof rawRoot.scrollRoot === "string" &&
            rawRoot.scrollRoot.trim()
          ) {
            scrollMode = "element";
            scrollRoot = clipStr(redactUrlsInText(rawRoot.scrollRoot.trim()), 120);
            if (Number.isFinite(rsh) && rsh >= 0) initialScrollHeight = rsh;
            if (Number.isFinite(rch) && rch >= 0) initialClientHeight = rch;
          } else {
            if (Number.isFinite(rsh) && rsh > 0) initialScrollHeight = rsh;
            if (Number.isFinite(rch) && rch > 0) initialClientHeight = rch;
          }
        }
      } catch {}

      const initialMaxScroll = Math.max(
        0,
        Math.round((initialScrollHeight - initialClientHeight) * 100) / 100,
      );
      const scrollCfg = opts?.scroll;
      const explicitTo =
        scrollCfg?.to !== undefined && Number.isFinite(Number(scrollCfg.to));
      const requestedToY = explicitTo ? Math.max(0, num(scrollCfg?.to)) : null;
      const rawStepsCfg = Number(scrollCfg?.steps);
      const explicitSteps =
        scrollCfg?.steps !== undefined &&
        Number.isFinite(rawStepsCfg) &&
        rawStepsCfg >= 1;
      const scrollStep = scrollStepFor(scrollCfg?.step);
      const scrollPlan = buildScrollPositions(
        scrollCfg?.from,
        scrollCfg?.to,
        scrollCfg?.step,
        scrollCfg?.steps,
        initialMaxScroll,
      );
      const positions = scrollPlan.positions.slice();
      if (initialMaxScroll <= 0 && positions.length > 1) {
        warnings.push(
          "Page does not scroll (max scroll 0px); all " +
            positions.length +
            " scroll samples were taken at the top.",
        );
      }

      let latestScrollHeight = initialScrollHeight;
      let latestMaxScroll = initialMaxScroll;
      let heightGrew = false;
      let growthCapHit = false;
      let growthExtended = false;

      const applyScrollMetrics = (shRaw: unknown, chRaw: unknown): void => {
        const sh = Number(shRaw);
        const ch = Number(chRaw);
        if (!Number.isFinite(sh) || !Number.isFinite(ch) || sh < 0 || ch < 0) return;
        latestScrollHeight = sh;
        const sampleMax = Math.max(0, Math.round((sh - ch) * 100) / 100);
        if (sampleMax > latestMaxScroll + 1) {
          if (sampleMax > initialMaxScroll + 1) heightGrew = true;
          latestMaxScroll = sampleMax;
        }
      };

      const appendGrowthPositions = (): void => {
        if (explicitSteps) return;
        let last = positions.length > 0 ? positions[positions.length - 1] : 0;
        const targetMax =
          requestedToY !== null ? Math.min(latestMaxScroll, requestedToY) : latestMaxScroll;
        if (!(targetMax > last + 1)) return;
        while (last < targetMax - 1) {
          if (positions.length >= MAX_SCROLL_SAMPLES) {
            growthCapHit = true;
            break;
          }
          const next = Math.min(targetMax, last + scrollStep);
          if (!(next > last)) break;
          positions.push(Math.round(next));
          last = Math.round(next);
          growthExtended = true;
        }
      };

      const scrollSamples: ProbeScrollSample[] = [];
      let scrollSampleChars = 0;
      let scrollSampleBudgetHit = false;
      let sampleIndex = 0;
      let maxSampledScrollY: number | null = null;
      let finalSizeRefreshDone = false;
      while (true) {
        if (sampleIndex >= positions.length) {
          if (finalSizeRefreshDone) break;
          finalSizeRefreshDone = true;
          let refreshed: any = null;
          try {
            refreshed = await page.evaluate(SCROLL_SIZE_SNIPPET, {
              probe: "scroll-size",
              mode: scrollMode,
            });
          } catch {}
          if (refreshed && typeof refreshed === "object") {
            applyScrollMetrics(refreshed.scrollHeight, refreshed.clientHeight);
          }
          appendGrowthPositions();
          if (sampleIndex < positions.length) {
            finalSizeRefreshDone = false;
            continue;
          }
          break;
        }
        const targetY = positions[sampleIndex];
        await page.evaluate(SCROLL_TO_SNIPPET, {
          probe: "scroll-to",
          y: targetY,
          mode: scrollMode,
        });
        await pause(page, SCROLL_SETTLE_MS);
        const rawSample = await page.evaluate(SCROLL_SAMPLE_SNIPPET, {
          probe: "scroll-sample",
          selectors: validSelectors,
          props,
          sticky,
          mode: scrollMode,
        });
        applyScrollMetrics(rawSample?.scrollHeight, rawSample?.clientHeight);
        const sample = normalizeScrollSample(rawSample, targetY, validSelectors, props, sticky);
        let size = 0;
        try {
          size = JSON.stringify(sample).length;
        } catch {
          size = SCROLL_SAMPLES_CHAR_BUDGET + 1;
        }
        if (
          scrollSamples.length > 0 &&
          scrollSampleChars + size + 1 > SCROLL_SAMPLES_CHAR_BUDGET
        ) {
          scrollSampleBudgetHit = true;
          break;
        }
        scrollSampleChars += size + 1;
        scrollSamples.push(sample);
        if (Number.isFinite(sample.scrollY)) {
          maxSampledScrollY =
            maxSampledScrollY === null
              ? sample.scrollY
              : Math.max(maxSampledScrollY, sample.scrollY);
        }
        sampleIndex++;
        appendGrowthPositions();
      }

      const goalY =
        requestedToY !== null ? Math.min(requestedToY, latestMaxScroll) : latestMaxScroll;
      const coveredGoal =
        maxSampledScrollY !== null && maxSampledScrollY >= goalY - 1;
      let growthExplainedPlanCap = false;
      let growthExplainedSampleBudget = false;
      if (heightGrew) {
        const fromScroll = Math.round(initialMaxScroll);
        const toScroll = Math.round(latestMaxScroll);
        if (coveredGoal) {
          const coveredText =
            requestedToY !== null
              ? growthExtended
                ? "scroll samples were extended toward the requested scroll.to endpoint."
                : "explicit scroll options covered the requested scroll range."
              : "scroll samples were extended to follow the growth.";
          warnings.push(
            "Page height grew during sampling (max scroll " +
              fromScroll +
              "px -> " +
              toScroll +
              "px); " +
              coveredText,
          );
        } else {
          let reason = "";
          if (growthCapHit) {
            reason = " (150-sample cap reached)";
            growthExplainedPlanCap = true;
          } else if (scrollSampleBudgetHit) {
            reason = " (sample budget reached)";
            growthExplainedSampleBudget = true;
          } else if (explicitSteps) {
            reason = " (explicit scroll.steps fixed the sample plan)";
          } else if (explicitTo) {
            reason = " (requested scroll.to endpoint was not reached)";
          }
          warnings.push(
            "Page height grew during sampling (max scroll " +
              fromScroll +
              "px -> " +
              toScroll +
              "px); scroll samples may not reach the bottom" +
              reason +
              ".",
          );
        }
      }
      if (scrollPlan.truncated && !growthExplainedPlanCap) {
        warnings.push(
          "Scroll sampling hit the 150-sample cap; scrollSamples may not cover the full scroll range.",
        );
      }
      if (scrollSampleBudgetHit && !growthExplainedSampleBudget) {
        warnings.push(
          "Scroll sampling hit the 4M-character serialized sample budget; scrollSamples may not cover the full scroll range.",
        );
      }

      try {
        await page.evaluate(SCROLL_TO_SNIPPET, {
          probe: "scroll-to",
          y: 0,
          mode: scrollMode,
        });
        await pause(page, SCROLL_SETTLE_MS);
      } catch {}

      const hoverSamples: ProbeHoverSample[] = [];
      for (const req of hoverRequests) {
        const selector =
          typeof req?.selector === "string" ? req.selector.slice(0, MAX_SELECTOR_LENGTH) : "";
        const rawIndex = Number(req?.index);
        const index =
          Number.isFinite(rawIndex) && rawIndex >= 0 ? Math.floor(rawIndex) : 0;
        if (!selector || !selector.trim()) {
          hoverSamples.push({
            selector,
            index,
            rect: null,
            changedProps: [],
            before: null,
            after: null,
            error: "Missing hover selector",
          });
          continue;
        }
        let prep: any = null;
        try {
          prep = await page.evaluate(HOVER_PREPARE_SNIPPET, {
            probe: "hover-prepare",
            selector,
            index,
            props,
          });
        } catch (err) {
          hoverSamples.push({
            selector,
            index,
            rect: null,
            changedProps: [],
            before: null,
            after: null,
            error: normalizeError(err),
          });
          continue;
        }
        if (!prep || prep.error || !prep.styles) {
          hoverSamples.push({
            selector,
            index,
            rect: prep && prep.rect ? normalizeRect(prep.rect) : null,
            changedProps: [],
            before: null,
            after: null,
            error:
              clipStr(redactErrorField(prep && prep.error, "No element matched selector"), 300) ||
              "No element matched selector",
          });
          continue;
        }
        const before = normalizeStyles(prep.styles, props);
        const rect = normalizeRect(prep.rect);
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        let hoverError: string | undefined;
        if (!(rect.width > 0 && rect.height > 0)) {
          hoverError = "Hover target has a zero-sized rect (width or height is 0); cannot hover.";
        } else if (prep.visible === false) {
          hoverError =
            "Hover target is not visible (display:none or visibility:hidden); cannot hover.";
        } else if (
          cx < 0 ||
          cy < 0 ||
          cx >= info.viewport.width ||
          cy >= info.viewport.height
        ) {
          hoverError = "Hover target center is outside the viewport; cannot hover.";
        }
        let after: Record<string, string> | null = null;
        if (!hoverError) {
          try {
            if (page.mouse && typeof page.mouse.move === "function") {
              await page.mouse.move(cx, cy);
            } else if (index === 0 && typeof page.hover === "function") {
              await page.hover(selector, { timeout: 2000 });
            } else {
              hoverError = "No pointer input available to hover the target.";
            }
          } catch (err) {
            hoverError = clipStr(
              "Hover pointer action failed: " + normalizeError(err),
              MAX_ERROR_CHARS,
            );
          }
          await pause(page, HOVER_SETTLE_MS);
          if (!hoverError) {
            try {
              const rawAfter = await page.evaluate(HOVER_SNAPSHOT_SNIPPET, {
                probe: "hover-snapshot",
                props,
              });
              const rawStyles =
                rawAfter && typeof rawAfter === "object" ? (rawAfter as any).styles : null;
              if (rawStyles && typeof rawStyles === "object") {
                if ((rawAfter as any).occluded === true) {
                  hoverError =
                    "Hover target is occluded by another element at its center; hover state not verified.";
                } else if ((rawAfter as any).hovered === false) {
                  hoverError =
                    "Hover target did not enter :hover state; hover state not verified.";
                } else {
                  after = normalizeStyles(rawStyles, props);
                }
              } else {
                hoverError = "Hover snapshot returned no element state";
              }
            } catch (err) {
              hoverError = normalizeError(err);
            }
          }
        }
        if (page.mouse && typeof page.mouse.move === "function") {
          try {
            await page.mouse.move(0, 0);
          } catch {}
          await pause(page, HOVER_RESET_SETTLE_MS);
        }
        const changedProps: string[] = [];
        if (after && !hoverError) {
          for (const p of props) {
            if ((before[p] ?? "") !== (after[p] ?? "")) changedProps.push(p);
          }
        }
        const hoverSample: ProbeHoverSample = {
          selector,
          index,
          rect,
          changedProps,
          before,
          after: hoverError ? null : after,
        };
        if (hoverError) hoverSample.error = hoverError;
        hoverSamples.push(hoverSample);
      }

      let mediaInventory: ProbeMediaInventory | undefined;
      if (media) {
        let dom: any = { elements: [], truncated: false };
        let mediaDomError: string | undefined;
        try {
          dom = await page.evaluate(MEDIA_DOM_SNIPPET, { probe: "media" });
          if (!dom || typeof dom !== "object") {
            mediaDomError = "Media DOM scan returned no data";
          }
        } catch (err) {
          mediaDomError = normalizeError(err);
        }
        const rawElements = Array.isArray(dom?.elements) ? dom.elements : [];
        const elements = rawElements
          .slice(0, MAX_MEDIA_ELEMENTS)
          .map((el: any) => normalizeMediaElement(el));
        const sourcesTruncated = rawElements.some(
          (el: any) => Array.isArray(el?.sources) && el.sources.length > MAX_MEDIA_SOURCES,
        );
        const elementsTruncated =
          !!dom?.truncated ||
          rawElements.length > MAX_MEDIA_ELEMENTS ||
          sourcesTruncated ||
          mediaDomError !== undefined;
        mediaInventory = {
          responses: mediaState.responses.slice(0, MAX_RESPONSES),
          elements,
          mediaTruncated: mediaState.responsesTruncated || elementsTruncated,
          ...(mediaDomError !== undefined ? { domError: mediaDomError } : {}),
        };
      }

      const finalScrollHeight =
        scrollMode === "document"
          ? Math.max(info.scrollHeight, Math.round(latestScrollHeight))
          : info.scrollHeight;
      const result: ProbePageResult = {
        url: redactUrlField(url, 1000),
        finalUrl: redactUrlField(finalUrlOf(page, url), 1000),
        viewport: info.viewport,
        devicePixelRatio: info.devicePixelRatio,
        scrollWidth: info.scrollWidth,
        scrollHeight: finalScrollHeight,
        scrollMode,
        overlaysDismissed,
        selectorErrors,
        selectorsTruncated,
        scrollSamples,
        scrollSamplesTruncated:
          scrollPlan.truncated ||
          scrollSampleBudgetHit ||
          growthCapHit ||
          (heightGrew && !coveredGoal),
        stickyCount,
        stickyTruncated,
        hoverSamples,
        hoverSamplesTruncated,
      };
      if (scrollRoot) result.scrollRoot = scrollRoot;
      if (overlaysUrlChanged) result.overlaysUrlChanged = true;
      if (mediaInventory) {
        result.media = mediaInventory;
        result.mediaTruncated = mediaInventory.mediaTruncated;
      }
      if (warnings.length > 0) result.warning = clipStr(warnings.join(" "), 500);
      return result;
    },
    media
      ? (page) => {
          if (typeof page?.on !== "function") return undefined;
          try {
            page.on("response", handleResponse);
          } catch {
            return undefined;
          }
          return () => {
            if (typeof page?.off === "function") {
              try {
                page.off("response", handleResponse);
              } catch {}
            }
          };
        }
      : undefined,
  );
}

export async function dumpComputed(
  url: string,
  opts: DumpComputedOptions,
): Promise<DumpComputedResult | { error: string }> {
  const selector = typeof opts?.selector === "string" ? opts.selector.trim() : "";
  if (!selector) {
    return { error: "Missing selector: expected a non-empty CSS selector" };
  }
  if (selector.length > MAX_SELECTOR_LENGTH) {
    return {
      error: redactErrorField(
        'Selector "' +
          selector.slice(0, 120) +
          '" is too long (max ' +
          MAX_SELECTOR_LENGTH +
          " characters)",
        "Selector is too long",
      ),
    };
  }
  const depth = clampInt(opts.depth, 0, 12, 2);
  const maxNodes = clampInt(opts.maxNodes, 1, 500, 200);
  const props = normalizeProps(opts.props);
  const includeHtml = opts.includeHtml === true;
  const overlays = opts.overlays === "keep" ? "keep" : "dismiss";

  return runWithPage(url, opts, async (page) => {
    let overlaysDismissed: string[] = [];
    let overlaysUrlChanged = false;
    if (overlays === "dismiss") {
      const dismissal = await dismissOverlays(page);
      overlaysDismissed = dismissal.dismissed.slice(0, 10);
      overlaysUrlChanged = dismissal.urlChanged === true;
    }
    const raw = await page.evaluate(DUMP_COMPUTED_SNIPPET, {
      probe: "dump",
      selector,
      depth,
      maxNodes,
      props,
      includeHtml,
    });
    if (!raw || typeof raw !== "object") {
      return {
        error: redactErrorField(
          'No element data returned for selector "' + selector.slice(0, 120) + '"',
          "No element data returned",
        ),
      };
    }
    if (raw.error) return { error: redactErrorField(raw.error, "Invalid selector") };
    const count = Number(raw.count);
    if (!Number.isFinite(count) || count <= 0) {
      return {
        error: redactErrorField(
          'Selector "' + selector.slice(0, 120) + '" matched no elements',
          "Selector matched no elements",
        ),
      };
    }
    const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
    const nodes: DumpComputedNode[] = [];
    const countInt = Math.floor(count);
    let nodeChars = 0;
    let nodeBudgetHit = false;
    let sawRootOrdinal = false;
    const acceptedRootIndices = new Set<number>();
    for (let i = 0; i < rawNodes.length && nodes.length < maxNodes; i++) {
      const node = normalizeDumpNode(rawNodes[i], props, includeHtml);
      let size = 0;
      try {
        size = JSON.stringify(node).length;
      } catch {
        size = DUMP_NODES_CHAR_BUDGET + 1;
      }
      if (nodes.length > 0 && nodeChars + size + 1 > DUMP_NODES_CHAR_BUDGET) {
        nodeBudgetHit = true;
        break;
      }
      nodeChars += size + 1;
      nodes.push(node);
      const rawRootIndex = Number(rawNodes[i] && rawNodes[i].rootIndex);
      if (Number.isInteger(rawRootIndex) && rawRootIndex >= 0 && rawRootIndex < countInt) {
        sawRootOrdinal = true;
        acceptedRootIndices.add(rawRootIndex);
      }
    }
    const hasRootsDumped = raw.rootsDumped !== undefined && Number.isFinite(Number(raw.rootsDumped));
    const rootsDumped = sawRootOrdinal
      ? acceptedRootIndices.size
      : hasRootsDumped
        ? Math.max(0, Math.min(countInt, Math.floor(Number(raw.rootsDumped))))
        : Math.min(countInt, rawNodes.length > 0 ? 1 : 0);
    const rootsSkipped = hasRootsDumped && rootsDumped < countInt;
    const result: DumpComputedResult = {
      url: redactUrlField(url, 1000),
      finalUrl: redactUrlField(finalUrlOf(page, url), 1000),
      selector,
      count: countInt,
      rootsDumped,
      truncated:
        !!raw.truncated || rootsSkipped || rawNodes.length > maxNodes || nodeBudgetHit,
      overlaysDismissed,
      nodes,
    };
    if (overlaysUrlChanged) result.overlaysUrlChanged = true;
    return result;
  });
}
