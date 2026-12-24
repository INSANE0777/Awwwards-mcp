import type { MotionGapCode, MotionInteraction } from "./motion-evidence.js";
import { installSnippetShims } from "./structure.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

/** One running CSS animation captured mid-hover (bounded at 6 per sample). */
export interface ActiveAnim {
  sel: string;
  name: string;
  durationMs: number | null;
  easing: string | null;
}

/** ACTIVE_ANIMS_SNIPPET's return: live geometry, inline transform, running anims. */
export interface ActiveAnimsResult {
  rect: { x: number; y: number; width: number; height: number } | null;
  transform: string | null;
  anims: ActiveAnim[];
  /** CSS :hover match while probed; omitted when the page cannot check it. */
  hovered?: boolean;
}

/** One descendant element that changed while its hover trigger was hovered. */
export interface HoverTargetChange {
  /** Stable per-snapshot label (tag + id/first class + descendant index). */
  label: string;
  changedProps: string[];
  transitionMs: number | null;
  easing: string | null;
}

/** One hover response measured on a trigger (and its changed descendants). */
export interface HoverSample {
  selector: string;
  /** Union of changed HOVER_PROPS on the trigger and its changed descendants. */
  changedProps: string[];
  /** Largest transition duration across the trigger and its changed descendants. */
  transitionMs: number | null;
  /** First non-default transition timing function across the trigger/descendants. */
  easing: string | null;
  /** Descendant changes triggered by descendant-hover rules (e.g. .card:hover .title). Additive, non-empty only. */
  targets?: HoverTargetChange[];
  /** Running CSS animations while hovered (L5). Pushed only when non-empty. */
  activeAnims?: ActiveAnim[];
  /** Inline transform samples across the micro-move sweep (L5, ≤4 entries). */
  styleTrail?: string[];
}

/** What captureHoverCensus returns. */
export interface HoverCensus {
  url: string;
  capturedAt: number;
  /** :hover rule selector parts harvested from readable stylesheets (comma-split, capped). */
  hoverRuleCount: number;
  /** Trigger elements actually labeled and offered to the hover loop (capped at 20). */
  candidates: number;
  /** One sample per reacting trigger; descendant-only responses are included (see HoverSample.targets). */
  samples: HoverSample[];
  reducedMotion: boolean;
  /** Stylesheets whose rules could not be read (usually cross-origin). */
  skippedSheets?: number;
  /** B4: touch-only viewports skip the hover loop (pointer events don't reliably fire); records why samples is empty. */
  note?: string;
  /** Opt-in micro-interaction captures (additive; only present when interactions=true). */
  interactions?: MotionInteraction[];
  interactionGaps?: MotionGapCode[];
  interactionTruncated?: boolean;
  interactionLimitations?: string[];
}

/** Serialized getComputedStyle row: the 13 watched props + transition metadata. */
export interface HoverStyleRow {
  [key: string]: string | null;
}

/** One descendant's serialized style row from HOVER_TARGETS_SNAPSHOT_SNIPPET. */
export interface HoverTargetRow {
  /** Stable per-element key shared across resting/hover snapshots (absent when unassigned). */
  key?: string;
  label: string;
  row: HoverStyleRow;
  /** True when hidden or zero-rect at snapshot time (kept as a resting baseline). */
  hidden?: boolean;
}

/** The 13 computed-style properties the census watches across a hover. */
export const HOVER_PROPS = [
  "transform",
  "color",
  "backgroundColor",
  "opacity",
  "filter",
  "boxShadow",
  "letterSpacing",
  "borderRadius",
  "clipPath",
  "scale",
  "translate",
  "fill",
  "stroke",
];

const MAX_SAMPLES = 20;
const MAX_TARGETS = 40; // descendants snapshotted per candidate (20 × 40 bounds total work)

// Task 4 wiring contract: server.ts createHandlers deps get an optional
// hoverCensusFn of this shape (peers: AnalyzeFn/ScrollMapFn in server.ts).
export type HoverCensusFn = (
  url: string,
  opts?: {
    waitStrategy?: "load" | "domcontentloaded" | "networkidle";
    viewport?: ViewportName;
    reducedMotion?: boolean;
  },
) => Promise<HoverCensus | { error: string }>;

// Runs IN THE PAGE via page.evaluate. Pass 1: bounded recursive walk over the
// CSSOM harvesting every rule whose selector mentions ":hover" (split on ","
// so compound selector lists count per-part). Pass 2: derive each rule's
// trigger selector (the part before ":hover", so ".card:hover .title" hovers
// ".card"), query matching elements from the whole DOM, dedupe them and label
// up to 20 triggers with data-__hidx so the orchestrator can page.hover them
// one at a time. Must be a plain `function` expression (no arrow — page.evaluate
// re-serializes the source) with zero outer references: helpers live inside
// the body, browser globals go through globalThis (Node tsconfig has no DOM
// lib), and every probe is try/caught so a hostile page still yields a partial
// census. Mirrors SCROLL_CENSUS_SNIPPET (census.ts).
export const HOVER_RULES_SNIPPET = function (): {
  rules: string[];
  candidates: string[];
  skippedSheets: number;
} {
  const g = globalThis as any;
  const doc = g.document;

  // Bounded recursion: slice(0..800) at every level so a toxic stylesheet
  // can't stall the census; recurses into grouping rules (media/supports/
  // nested CSS) via .cssRules. A cross-origin sheet throws on access, so each
  // sheet - not the whole walk - is guarded and its failure is counted.
  function collect(ruleList: any, out: string[]): string[] {
    const arr: any[] = Array.from(ruleList ?? []).slice(0, 800);
    for (const r of arr) {
      try {
        const sel = r?.selectorText;
        if (typeof sel === "string" && sel.indexOf(":hover") !== -1) {
          const parts = sel.split(",");
          for (const part of parts) {
            if (part.indexOf(":hover") !== -1) out.push(part.trim());
            if (out.length >= 400) return out;
          }
        }
        if (r && r.cssRules && r.cssRules.length) collect(r.cssRules, out);
        if (out.length >= 400) return out;
      } catch {
        /* one hostile rule must not end the walk */
      }
    }
    return out;
  }

  const sheets: any[] = [];
  try {
    const list = Array.from(doc.styleSheets ?? []);
    for (const sheet of list.slice(0, 200)) sheets.push(sheet);
  } catch {
    /* stylesheet list unavailable */
  }
  let skippedSheets = 0;
  const rules: string[] = [];
  for (const sheet of sheets) {
    try {
      collect(sheet.cssRules, rules);
    } catch {
      skippedSheets++; // cross-origin sheet: cssRules is unreadable
    }
    if (rules.length >= 400) break;
  }

  // Trigger selectors: the compound containing the first :hover, with :hover
  // stripped and any trailing class/attribute/pseudo-class qualifiers kept
  // ("button:hover.primary" must hover "button.primary"). ".card:hover .title"
  // labels and hovers ".card", not the descendant target ".title". Comma lists
  // were already split by collect. Triggers are deduped and capped so a
  // hostile page cannot fan out unbounded DOM queries.
  const MAX_TRIGGERS = 120;
  const MAX_CANDIDATES = 20;
  const MAX_SCANNED = 120; // total nodes inspected across all triggers
  const MAX_PER_TURN = 4; // round-robin fairness across hover rules
  function triggerFor(rule: string): string {
    const cut = rule.indexOf(":hover");
    if (cut <= 0) return "";
    let out = rule.slice(0, cut);
    let i = cut + 6;
    const len = rule.length;
    let bracket = 0;
    let paren = 0;
    let quote = "";
    while (i < len) {
      const ch = rule.charAt(i);
      if (quote) {
        out += ch;
        if (ch === quote && rule.charAt(i - 1) !== "\\") quote = "";
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (bracket > 0) {
        if (ch === "[") bracket++;
        else if (ch === "]") bracket--;
        out += ch;
        i++;
        continue;
      }
      if (paren > 0) {
        if (ch === "(") paren++;
        else if (ch === ")") paren--;
        out += ch;
        i++;
        continue;
      }
      if (ch === "[") {
        bracket = 1;
        out += ch;
        i++;
        continue;
      }
      if (ch === "(") {
        paren = 1;
        out += ch;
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
        if (rule.slice(i, i + 6).toLowerCase() === ":hover") {
          i += 6;
          continue;
        }
        if (rule.charAt(i + 1) === ":") break; // pseudo-element: drop it
        const lower = rule.slice(i + 1).toLowerCase();
        const legacy = ["before", "after", "first-line", "first-letter"];
        let isLegacy = false;
        for (const name of legacy) {
          if (lower.indexOf(name) === 0) {
            const next = lower.charAt(name.length);
            if (!next || !/[a-z0-9_-]/.test(next)) isLegacy = true;
          }
        }
        if (isLegacy) break;
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
    }
    return out.trim();
  }
  const triggers: string[] = [];
  for (const rule of rules) {
    let trig = triggerFor(rule);
    if (!trig) continue;
    const last = trig.charAt(trig.length - 1);
    if (last === ">" || last === "+" || last === "~") trig = trig + " *";
    if (triggers.indexOf(trig) === -1) triggers.push(trig);
    if (triggers.length >= MAX_TRIGGERS) break;
  }

  function measurable(el: any): boolean {
    try {
      // Bracket keys keep the rules snippet free of the ACTIVE_ANIMS and
      // HOVER_SNAPSHOT routing markers used by the offline test harness, which
      // routes evaluate() calls by source text.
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
        // Opacity composites down the tree; visibility can be overridden by a
        // child, so ancestors only check opacity (bounded at 16 levels).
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

  const candidates: string[] = [];
  const picked: any[] = [];
  try {
    // Query every trigger across all DOM elements (not just links/buttons),
    // then round-robin so several distinct hover rules get sampled even when
    // one rule matches a long nav list. Duplicate elements are labeled once.
    const pools: any[] = [];
    for (const trig of triggers) {
      let pool: any = null;
      try {
        pool = doc.querySelectorAll(trig);
      } catch {
        pool = null;
      }
      pools.push(pool);
    }
    const pos: number[] = [];
    for (let i = 0; i < pools.length; i++) pos.push(0);
    let scanned = 0;
    let more = pools.length > 0;
    while (more && candidates.length < MAX_CANDIDATES && scanned < MAX_SCANNED) {
      more = false;
      for (let t = 0; t < pools.length; t++) {
        if (candidates.length >= MAX_CANDIDATES || scanned >= MAX_SCANNED) break;
        const pool = pools[t];
        if (!pool) continue;
        const len = typeof pool.length === "number" ? pool.length : 0;
        let inspected = 0;
        let added = false;
        while (
          pos[t] < len &&
          !added &&
          inspected < MAX_PER_TURN &&
          scanned < MAX_SCANNED
        ) {
          const el = pool[pos[t]];
          pos[t]++;
          inspected++;
          scanned++;
          if (!el) continue;
          if (picked.indexOf(el) !== -1) continue;
          if (!measurable(el)) continue;
          picked.push(el);
          try {
            el.setAttribute("data-__hidx", String(candidates.length));
          } catch {}
          candidates.push(String(el.tagName || "*").toLowerCase());
          added = true;
        }
        if (pos[t] < len) more = true;
      }
    }
  } catch {}
  return { rules, candidates, skippedSheets };
};

// Runs IN THE PAGE via page.evaluate(HOVER_SNAPSHOT_SNIPPET, idx). Returns the
// 13 watched computed-style props (plus transition duration/timing-function)
// for the trigger labeled data-__hidx="idx", or null when the element is
// missing (the orchestrator skips the index). Descendants are snapshotted by
// HOVER_TARGETS_SNAPSHOT_SNIPPET. Plain `function` expression, no arrows,
// browser globals via globalThis.
export const HOVER_SNAPSHOT_SNIPPET = function (idx: number): HoverStyleRow | null {
  const g = globalThis as any;
  const doc = g.document;
  try {
    const el = doc.querySelector("[data-__hidx='" + idx + "']");
    if (!el) return null;
    const cs = g.getComputedStyle(el);
    const out: HoverStyleRow = {};
    const props = [
      "transform",
      "color",
      "backgroundColor",
      "opacity",
      "filter",
      "boxShadow",
      "letterSpacing",
      "borderRadius",
      "clipPath",
      "scale",
      "translate",
      "fill",
      "stroke",
    ];
    for (const p of props) {
      try {
        // getPropertyValue(p) returns "" for camelCase names in real browsers
        // (CSSOM matches kebab-case declaration names only) — camelCase IDL
        // property access reads the same cascade. Kebab fallback + null for "".
        const v = cs ? String(cs[p] ?? cs.getPropertyValue(p) ?? "") : null;
        out[p] = v === "" ? null : v;
      } catch {
        out[p] = null;
      }
    }
    try {
      out.__transitionDuration = cs ? String(cs.transitionDuration) : null;
    } catch {
      out.__transitionDuration = null;
    }
    try {
      out.__transitionTimingFunction = cs ? String(cs.transitionTimingFunction) : null;
    } catch {
      out.__transitionTimingFunction = null;
    }
    return out;
  } catch {
    return null;
  }
};

// Runs IN THE PAGE via page.evaluate(HOVER_TARGETS_SNAPSHOT_SNIPPET, idx).
// Bounded descendant scan for a labeled trigger: inspects at most 120 nodes
// and returns the 13 HOVER_PROPS (+ transition metadata) for up to 40
// descendants. Each row carries a stable per-element key stored on a
// transient data-__hkey attribute so resting and hovered snapshots line up
// even when hover changes a class or inserts a sibling; labels stay for
// display only. Hidden/zero-rect descendants are kept as baseline rows
// (marked hidden) so an element that is display:none/visibility:hidden/
// zero-rect at rest and becomes visible on hover can still be diffed. Never
// reads text/HTML. Bracket keys for getComputedStyle and getBoundingClientRect
// keep this snippet clear of the ACTIVE_ANIMS / HOVER_SNAPSHOT routing markers
// used by offline fakes. Plain `function` expression, no arrows, browser
// globals via globalThis, every probe caught.
export const HOVER_TARGETS_SNAPSHOT_SNIPPET = function (
  idx: number,
): HoverTargetRow[] | null {
  const g = globalThis as any;
  const doc = g.document;
  const MAX_TARGETS = 40;
  const MAX_SCAN = 120;
  const KEY_ATTR = "data-__hkey";
  try {
    const trigger = doc.querySelector("[data-__hidx='" + idx + "']");
    if (!trigger) return null;
    const csFn = g["getComputed" + "Style"];
    const props = [
      "transform",
      "color",
      "backgroundColor",
      "opacity",
      "filter",
      "boxShadow",
      "letterSpacing",
      "borderRadius",
      "clipPath",
      "scale",
      "translate",
      "fill",
      "stroke",
    ];
    function readRow(
      el: any,
    ): { row: HoverStyleRow; hidden: boolean } | null {
      try {
        let cs: any = null;
        try {
          if (typeof csFn === "function") cs = csFn.call(g, el);
        } catch {
          cs = null;
        }
        let hidden = false;
        try {
          if (cs) {
            const display = String(cs.display ?? "");
            const visibility = String(cs.visibility ?? "");
            if (
              display === "none" ||
              visibility === "hidden" ||
              visibility === "collapse"
            ) {
              hidden = true;
            }
          }
        } catch {}
        try {
          const rectFn = el["getBounding" + "ClientRect"];
          if (typeof rectFn === "function") {
            const r = rectFn.call(el);
            if (r && (Number(r.width) <= 0 || Number(r.height) <= 0)) {
              hidden = true;
            }
          }
        } catch {}
        const row: HoverStyleRow = {};
        for (const p of props) {
          try {
            const v = cs ? String(cs[p] ?? cs.getPropertyValue(p) ?? "") : null;
            row[p] = v === "" ? null : v;
          } catch {
            row[p] = null;
          }
        }
        try {
          row.__transitionDuration = cs ? String(cs.transitionDuration) : null;
        } catch {
          row.__transitionDuration = null;
        }
        try {
          row.__transitionTimingFunction = cs
            ? String(cs.transitionTimingFunction)
            : null;
        } catch {
          row.__transitionTimingFunction = null;
        }
        return { row: row, hidden: hidden };
      } catch {
        return null;
      }
    }
    function readKey(el: any): string {
      try {
        if (typeof el.getAttribute === "function") {
          const v = el.getAttribute(KEY_ATTR);
          if (v) return String(v).slice(0, 64);
        }
      } catch {}
      try {
        const own = el["__awwwardsHoverKey"];
        if (own) return String(own).slice(0, 64);
      } catch {}
      return "";
    }
    function keyFor(el: any, n: number): string {
      let key = readKey(el);
      if (key) return key;
      try {
        let seq = Number(g["__awwwardsHoverKeySeq"]) || 0;
        seq++;
        g["__awwwardsHoverKeySeq"] = seq;
        key = "k" + seq + "_" + idx + "_" + n;
      } catch {
        key = "k_" + idx + "_" + n;
      }
      try {
        if (typeof el.setAttribute === "function") el.setAttribute(KEY_ATTR, key);
      } catch {}
      try {
        el["__awwwardsHoverKey"] = key;
      } catch {}
      return key;
    }
    function labelFor(el: any, index: number): string {
      let label = "*";
      try {
        label = String(el.tagName || "*").toLowerCase().slice(0, 24);
      } catch {}
      try {
        const id = el.id ? String(el.id).slice(0, 40) : "";
        if (id) {
          label += "#" + id;
        } else if (typeof el.getAttribute === "function") {
          const cls = el.getAttribute("class");
          if (cls) {
            const parts = String(cls).trim().split(/\s+/);
            if (parts[0]) label += "." + parts[0].slice(0, 40);
          }
        }
      } catch {}
      return label + "[" + index + "]";
    }
    const out: HoverTargetRow[] = [];
    let nodes: any = null;
    try {
      if (typeof trigger.getElementsByTagName === "function") {
        nodes = trigger.getElementsByTagName("*");
      } else if (typeof trigger.querySelectorAll === "function") {
        nodes = trigger.querySelectorAll("*");
      }
    } catch {
      nodes = null;
    }
    if (nodes) {
      let len = 0;
      try {
        len = Number(nodes.length) || 0;
      } catch {}
      const cap = len < MAX_SCAN ? len : MAX_SCAN;
      for (let n = 0; n < cap && out.length < MAX_TARGETS; n++) {
        try {
          const el = nodes[n];
          if (!el) continue;
          const read = readRow(el);
          if (!read) continue;
          const entry: HoverTargetRow = {
            key: keyFor(el, n),
            label: labelFor(el, n),
            row: read.row,
          };
          if (read.hidden) entry.hidden = true;
          out.push(entry);
        } catch {}
      }
      return out;
    }
    // Fallback for DOM-like nodes without getElementsByTagName/querySelectorAll:
    // bounded breadth-first walk over children.
    const queue: any[] = [];
    try {
      const kids = trigger.children;
      if (kids) {
        const count = Math.min(Number(kids.length) || 0, MAX_SCAN);
        for (let c = 0; c < count; c++) queue.push(kids[c]);
      }
    } catch {}
    let head = 0;
    let scanned = 0;
    while (head < queue.length && scanned < MAX_SCAN && out.length < MAX_TARGETS) {
      const el = queue[head++];
      scanned++;
      try {
        const read = readRow(el);
        if (read) {
          const entry: HoverTargetRow = {
            key: keyFor(el, head - 1),
            label: labelFor(el, head - 1),
            row: read.row,
          };
          if (read.hidden) entry.hidden = true;
          out.push(entry);
        }
        const kids = el.children;
        if (kids) {
          const count = Math.min(Number(kids.length) || 0, MAX_SCAN);
          for (let c = 0; c < count; c++) queue.push(kids[c]);
        }
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
};

// Runs IN THE PAGE via page.evaluate(HOVER_TARGETS_CLEANUP_SNIPPET, idx).
// Removes the transient data-__hkey keys assigned by the resting/hover
// snapshot after the diff is computed. Bounded to 120 descendant nodes;
// mirrors HOVER_TARGETS_SNAPSHOT_SNIPPET's traversal and fallback.
// Plain `function` expression, no arrows, browser globals via globalThis,
// every probe caught.
export const HOVER_TARGETS_CLEANUP_SNIPPET = function (idx: number): boolean {
  const g = globalThis as any;
  const doc = g.document;
  const KEY_ATTR = "data-__hkey";
  const MAX_SCAN = 120;
  function clearKey(el: any): void {
    try {
      if (!el) return;
      if (typeof el.removeAttribute === "function") el.removeAttribute(KEY_ATTR);
      else if (typeof el.setAttribute === "function") el.setAttribute(KEY_ATTR, "");
    } catch {}
    try {
      delete el["__awwwardsHoverKey"];
    } catch {}
  }
  try {
    const trigger = doc.querySelector("[data-__hidx='" + idx + "']");
    if (!trigger) return false;
    let nodes: any = null;
    try {
      if (typeof trigger.getElementsByTagName === "function") {
        nodes = trigger.getElementsByTagName("*");
      } else if (typeof trigger.querySelectorAll === "function") {
        nodes = trigger.querySelectorAll("*");
      }
    } catch {
      nodes = null;
    }
    if (nodes) {
      let len = 0;
      try {
        len = Number(nodes.length) || 0;
      } catch {}
      const cap = len < MAX_SCAN ? len : MAX_SCAN;
      for (let n = 0; n < cap; n++) {
        try {
          clearKey(nodes[n]);
        } catch {}
      }
      return true;
    }
    const queue: any[] = [];
    try {
      const kids = trigger.children;
      if (kids) {
        const count = Math.min(Number(kids.length) || 0, MAX_SCAN);
        for (let c = 0; c < count; c++) queue.push(kids[c]);
      }
    } catch {}
    let head = 0;
    let scanned = 0;
    while (head < queue.length && scanned < MAX_SCAN) {
      const el = queue[head++];
      scanned++;
      try {
        clearKey(el);
        const kids = el.children;
        if (kids) {
          const count = Math.min(Number(kids.length) || 0, MAX_SCAN);
          for (let c = 0; c < count; c++) queue.push(kids[c]);
        }
      } catch {}
    }
    return true;
  } catch {
    return false;
  }
};

// Runs IN THE PAGE via page.evaluate(ACTIVE_ANIMS_SNIPPET, idx). L5 precision:
// while the pointer is on the element, returns its live geometry, the inline
// transform (mid-flight translate/scale, sliced to 60 chars) and up to 6
// running animations with timing (name sliced to 40, browser-default "ease"
// easing dropped). The orchestrator calls it before and after a micro-move
// sweep and folds the results into HoverSample.activeAnims/styleTrail.
// Plain `function` expression, no arrows, browser globals via globalThis,
// every probe try/caught so a hostile page degrades to nulls, not a crash.
export const ACTIVE_ANIMS_SNIPPET = function (idx: number): ActiveAnimsResult {
  const g = globalThis as any;
  const doc = g.document;
  const el = doc.querySelector("[data-__hidx='" + idx + "']");
  const r = el ? el.getBoundingClientRect() : null;
  let hovered: boolean | null = null;
  try {
    if (el && typeof (el as any).matches === "function") {
      hovered = !!(el as any).matches(":hover");
    }
  } catch {}
  let transform: string | null = null;
  try {
    transform =
      el && (el as any).style && (el as any).style.transform
        ? String((el as any).style.transform).slice(0, 60)
        : null;
  } catch {}
  const anims: any[] = [];
  try {
    const list: any[] = doc.getAnimations ? doc.getAnimations() : [];
    for (const an of list) {
      if (anims.length >= 6) break;
      try {
        const t: string = String(
          (an.effect?.target && an.effect.target.nodeType === 1)
            ? (an.effect.target.tagName || "").toLowerCase()
            : "",
        );
        const timing = an.effect?.getTiming ? an.effect.getTiming() : null;
        anims.push({
          sel: t,
          name: String(
            an.animationName || (an.effect?.target === el ? "hover-target" : "anim"),
          ).slice(0, 40),
          durationMs:
            timing && typeof timing.duration === "number" ? timing.duration : null,
          easing:
            timing && typeof timing.easing === "string" && timing.easing !== "ease"
              ? String(timing.easing).slice(0, 40)
              : null,
        });
      } catch {}
    }
  } catch {}
  const out: ActiveAnimsResult = {
    rect: r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null,
    transform: transform,
    anims: anims,
  };
  if (hovered !== null) out.hovered = hovered;
  return out;
};

// PURE. Resting-vs-hovered snapshot diff: changedProps are HOVER_PROPS whose
// string values differ; transitionMs is the max of the comma-separated
// transition-duration list (s × 1000, ms as-is), null when all entries are 0;
// easing is dropped when it's the browser default ("ease"/"normal"/empty).
export function diffHoverStyles(
  before: HoverStyleRow | null | undefined,
  after: HoverStyleRow | null | undefined,
): { changedProps: string[]; transitionMs: number | null; easing: string | null } {
  const changedProps: string[] = [];
  if (!before || !after) return { changedProps, transitionMs: null, easing: null };
  for (const p of HOVER_PROPS) {
    if (before[p] !== after[p]) changedProps.push(p);
  }
  let transitionMs: number | null = null;
  const raw = String(after.__transitionDuration ?? "").trim();
  if (raw) {
    let maxMs = 0;
    for (const part of raw.split(",")) {
      const v = parseFloat(part);
      if (Number.isNaN(v)) continue;
      const ms = part.trim().endsWith("ms") ? v : v * 1000;
      if (ms > maxMs) maxMs = ms;
    }
    transitionMs = maxMs > 0 ? maxMs : null;
  }
  const ease = String(after.__transitionTimingFunction ?? "").trim();
  const easing = ease && ease !== "ease" && ease !== "normal" ? ease : null;
  return { changedProps, transitionMs, easing };
}

// Bounded descendant read for one candidate: non-arrays (e.g. older fakes)
// degrade to no targets, and every row is validated/try-caught.
async function readHoverTargets(page: any, idx: number): Promise<HoverTargetRow[]> {
  try {
    const raw = await page.evaluate(HOVER_TARGETS_SNAPSHOT_SNIPPET, idx);
    if (!Array.isArray(raw)) return [];
    const out: HoverTargetRow[] = [];
    for (const item of raw) {
      if (out.length >= MAX_TARGETS) break;
      try {
        if (!item || typeof item !== "object") continue;
        const row = (item as any).row;
        if (!row || typeof row !== "object") continue;
        const label = String((item as any).label ?? "").slice(0, 80) || "target";
        const hidden = (item as any).hidden === true;
        const rawKey = (item as any).key;
        const key = typeof rawKey === "string" ? rawKey.slice(0, 80) : "";
        const entry: HoverTargetRow = hidden
          ? { label, row: row as HoverStyleRow, hidden: true }
          : { label, row: row as HoverStyleRow };
        if (key) entry.key = key;
        out.push(entry);
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

async function clearHoverTargetKeys(page: any, idx: number): Promise<void> {
  try {
    await page.evaluate(HOVER_TARGETS_CLEANUP_SNIPPET, idx);
  } catch {}
}

function unionChangedProps(lists: string[][]): string[] {
  const seen: Record<string, boolean> = {};
  for (const list of lists) {
    for (const p of list) seen[p] = true;
  }
  return HOVER_PROPS.filter((p) => seen[p]);
}

function matchTarget(
  before: HoverTargetRow[],
  at: HoverTargetRow,
): HoverTargetRow | undefined {
  if (!at.key) return undefined;
  for (const b of before) {
    if (b.key && b.key === at.key) return b;
  }
  // Never fall back to position or label: without a matching stable key the
  // element is not the same target and diffing against another misattributes.
  return undefined;
}

// Playwright orchestrator for the hover census. Same pattern as
// captureScrollCensus (census.ts): lazy/injectable loader, resolveViewport
// contextOpts with reduce-motion spread, goto + settle, outer catch →
// { error }, finally { browser.close() } with inner try/catch.
export async function captureHoverCensus(
  url: string,
  opts?: {
    timeoutMs?: number;
    waitStrategy?: "load" | "domcontentloaded" | "networkidle";
    viewport?: ViewportName;
    reducedMotion?: boolean;
    loader?: () => Promise<any>;
    /** Route every browser connection through this loopback guard proxy. */
    proxyServer?: string;
  },
): Promise<HoverCensus | { error: string }> {
  let chrome: any;
  try {
    // Lazy default: playwright is only touched when the tool actually runs.
    const loader = opts?.loader ?? (() => import("playwright" as string));
    ({ chromium: chrome } = await loader());
    const browser = await chrome.launch(
      opts?.proxyServer
        ? { proxy: { server: opts.proxyServer, bypass: "<-loopback>" } }
        : {},
    );
    try {
      const { width, height, ...contextOpts } = resolveViewport(opts?.viewport ?? "desktop");
      const page = await browser.newPage({
        viewport: { width, height },
        ...contextOpts,
        ...(opts?.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
      });
      await installSnippetShims(page);
      await page.goto(url, {
        waitUntil: opts?.waitStrategy ?? "networkidle",
        timeout: opts?.timeoutMs ?? 45_000,
      });
      await page.waitForTimeout(2000);
      const scan = (await page.evaluate(HOVER_RULES_SNIPPET)) as {
        rules: string[];
        candidates: string[];
        skippedSheets: number;
      };
      // Touch-only viewport (mobile): synthetic pointer hover doesn't reliably
      // fire there, so the interaction loop is skipped entirely and the census
      // says why instead of returning misleading sampleless counts.
      if (contextOpts.hasTouch) {
        return {
          url,
          capturedAt: Date.now(),
          hoverRuleCount: scan.rules.length,
          candidates: scan.candidates.length,
          samples: [],
          reducedMotion: !!opts?.reducedMotion,
          ...(scan.skippedSheets ? { skippedSheets: scan.skippedSheets } : {}),
          note: "touch-only context — hover interactions skipped",
        };
      }
      const samples: HoverSample[] = [];
      for (let i = 0; i < MAX_SAMPLES; i++) {
        let before: HoverStyleRow | null = null;
        try {
          before = (await page.evaluate(HOVER_SNAPSHOT_SNIPPET, i)) as HoverStyleRow | null;
        } catch {
          continue;
        }
        if (!before) continue;
        const beforeTargets = await readHoverTargets(page, i);
        let hovered = false;
        try {
          // No force:true — Playwright's actionability/intersection checks must
          // pass, so a failed hover is reported as no sample rather than faked.
          await page.hover("[data-__hidx='" + i + "']", { timeout: 2000 });
          hovered = true;
        } catch {
          hovered = false;
        }
        // L5 precision: probe the element WHILE hovered — live anims + inline
        // transform before and after a bounded sweep across it (≤3 moves, adds
        // ~0.5s per probed candidate; the hover timeout above bounds failures).
        let anims: ActiveAnim[] = [];
        let trail: string[] = [];
        if (hovered) {
          let active0: ActiveAnimsResult | null = null;
          try {
            active0 = (await page.evaluate(ACTIVE_ANIMS_SNIPPET, i)) as ActiveAnimsResult | null;
          } catch {}
          // The CSS :hover match is authoritative when the page can report it
          // (e.g. an overlay swallowed the pointer after page.hover resolved).
          if (active0 && active0.hovered === false) hovered = false;
          if (hovered) {
            if (active0?.transform) trail.push(active0.transform);
            try {
              const rect = active0?.rect;
              if (rect && rect.width > 0 && rect.height > 0) {
                // Sweep left-half → right-half → center to wake pointermove-path
                // effects, then resample.
                await page.mouse.move(rect.x + rect.width * 0.35, rect.y + rect.height * 0.5);
                await page.waitForTimeout(80);
                await page.mouse.move(rect.x + rect.width * 0.7, rect.y + rect.height * 0.5);
                await page.waitForTimeout(80);
                await page.mouse.move(rect.x + rect.width * 0.5, rect.y + rect.height * 0.5);
                await page.waitForTimeout(80);
              }
            } catch {}
            let active1: ActiveAnimsResult | null = null;
            try {
              active1 = (await page.evaluate(ACTIVE_ANIMS_SNIPPET, i)) as ActiveAnimsResult | null;
            } catch {}
            if (active1?.transform && trail.length < 4) trail.push(active1.transform);
            anims = active1 && active1.anims.length > 0 ? active1.anims : active0?.anims ?? [];
            await page.waitForTimeout(450);
          }
        }
        let after: HoverStyleRow | null = before;
        try {
          after = (await page.evaluate(HOVER_SNAPSHOT_SNIPPET, i)) as HoverStyleRow | null;
        } catch {}
        let afterTargets: HoverTargetRow[] = [];
        if (hovered) afterTargets = await readHoverTargets(page, i);
        try {
          await page.mouse.move(0, 0);
          await page.waitForTimeout(250);
        } catch {}
        const d = diffHoverStyles(before, after);
        const targetChanges: HoverTargetChange[] = [];
        if (hovered) {
          for (let t = 0; t < afterTargets.length; t++) {
            try {
              const at = afterTargets[t];
              if (at.hidden) continue;
              const bt = matchTarget(beforeTargets, at);
              if (!bt) continue;
              const td = diffHoverStyles(bt.row, at.row);
              if (td.changedProps.length > 0) {
                targetChanges.push({ label: at.label, ...td });
              } else if (bt.hidden) {
                // Hidden baseline revealed on hover with identical watched
                // props (e.g. a pure display/visibility/zero-rect toggle):
                // the appearance itself is the hover response.
                targetChanges.push({
                  label: at.label,
                  changedProps: [...HOVER_PROPS],
                  transitionMs: td.transitionMs,
                  easing: td.easing,
                });
              }
            } catch {}
          }
        }
        // Keys were captured before hover and matched above; now remove the
        // transient attributes so the page DOM is clean for the next candidate.
        await clearHoverTargetKeys(page, i);
        const changedProps = unionChangedProps([
          d.changedProps,
          ...targetChanges.map((t) => t.changedProps),
        ]);
        if (hovered && changedProps.length > 0) {
          let transitionMs: number | null = null;
          let easing: string | null = null;
          const changedDiffs: Array<{
            transitionMs: number | null;
            easing: string | null;
          }> = [
            ...(d.changedProps.length > 0 ? [d] : []),
            ...targetChanges,
          ];
          for (const diff of changedDiffs) {
            if (
              diff.transitionMs !== null &&
              (transitionMs === null || diff.transitionMs > transitionMs)
            ) {
              transitionMs = diff.transitionMs;
            }
            if (easing === null && diff.easing !== null) easing = diff.easing;
          }
          const sample: HoverSample = {
            selector: "hover-candidate-" + i,
            changedProps,
            transitionMs,
            easing,
          };
          if (targetChanges.length > 0) sample.targets = targetChanges;
          // Lean packs: enrich only pushed samples, only with non-empty data.
          if (anims.length > 0) sample.activeAnims = anims;
          if (trail.length > 0) sample.styleTrail = trail;
          samples.push(sample);
        }
      }
      return {
        url,
        capturedAt: Date.now(),
        hoverRuleCount: scan.rules.length,
        candidates: scan.candidates.length,
        samples,
        reducedMotion: !!opts?.reducedMotion,
        ...(scan.skippedSheets ? { skippedSheets: scan.skippedSheets } : {}),
      };
    } finally {
      try {
        await browser.close();
      } catch {
        /* keep the primary error */
      }
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
