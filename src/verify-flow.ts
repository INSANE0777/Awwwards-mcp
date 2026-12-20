// Step-aligned interaction verification (design §4.3): run the same scroll /
// click / wait / hover / focus / type steps on a build and a reference page,
// then compare compact hashed states after each step. Two fresh launches,
// never attach, no screenshots. "same" is only claimed when both sides are
// complete and untruncated; any missing or truncated evidence is "unknown".
import { createHash } from "node:crypto";
import { z } from "zod";
import { coverageFrom, type EvidenceCoverage } from "./coverage.js";
import { redactUrl, redactUrlsInText } from "./public-net.js";
import type { WaitStrategy } from "./structure.js";
import { resolveViewport } from "./viewport.js";

export const MAX_STEPS = 6;
export const MAX_SKELETON_ELEMENTS = 800;
export const MAX_TEXT_CHARS = 50_000;
export const MAX_SELECTOR_CHARS = 300;
export const MAX_TYPE_CHARS = 1000;
export const MAX_SCROLL_ROOT_SCAN = 3000;
export const MAX_SCROLL_ROOT_LABEL = 120;
/** Post-action settle so scroll/click/hover/focus/type effects land before the next capture. */
export const SETTLE_MS = 150;

// Empty/over-long selectors and out-of-range steps are rejected here, at the
// MCP trust boundary; verifyFlow itself assumes validated args.
const flowActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("scroll").describe("Scroll the detected active scroller to an absolute Y position: the inner element when an inner overflow scroller is detected (the document wins when it scrolls at least as far as the best inner candidate; detection scans at most 3000 DOM nodes), otherwise window/document"),
    y: z.number().int().min(0).max(100_000).describe("Absolute scroll Y position in pixels (0-100000) applied to the detected active scroller (inner element when detected, else window/document), not a relative delta"),
  }),
  z.object({
    action: z.literal("click").describe("Click the element matching a CSS selector"),
    selector: z.string().min(1).max(MAX_SELECTOR_CHARS).describe("CSS selector to click on both pages"),
  }),
  z.object({
    action: z.literal("wait").describe("Wait for a fixed number of milliseconds"),
    ms: z.number().int().min(0).max(10_000).describe("Wait time in milliseconds (0-10000)"),
  }),
  z.object({
    action: z.literal("hover").describe("Move the pointer over the element matching a CSS selector (Playwright actionability, never forced)"),
    selector: z.string().min(1).max(MAX_SELECTOR_CHARS).describe("CSS selector to hover on both pages"),
  }),
  z.object({
    action: z.literal("focus").describe("Focus the element matching a CSS selector (Playwright locator focus)"),
    selector: z.string().min(1).max(MAX_SELECTOR_CHARS).describe("CSS selector to focus on both pages"),
  }),
  z.object({
    action: z.literal("type").describe("Fill the editable element matching a CSS selector with text (Playwright locator.fill replaces the value; can target password fields)"),
    selector: z.string().min(1).max(MAX_SELECTOR_CHARS).describe("CSS selector of the editable field to fill on both pages"),
    text: z.string().min(1).max(MAX_TYPE_CHARS).describe("Text to fill (1-1000 chars); replaces the field's existing value and may enter text into password or other sensitive fields"),
  }),
]);

export const verifyFlowArgsSchema = z.object({
  buildUrl: z.url().describe("URL of the build to exercise (http(s), local dev server or deployed)"),
  referenceUrl: z.url().describe("URL of the reference page to compare against"),
  steps: z.array(flowActionSchema).min(1).max(MAX_STEPS).describe("1-6 actions run on both pages in order (scroll/click/wait/hover/focus/type); each scroll/click/hover/focus/type is followed by a 150 ms settle; type fills inputs via Playwright locator.fill (replaces the value) and can target password fields"),
  viewport: z.enum(["desktop", "mobile"]).optional().describe("desktop = 1440x900; mobile = 390x844 iPhone-class; both run in fresh headless launches"),
  waitStrategy: z.enum(["load", "networkidle"]).optional().describe("'load' (default) waits for load plus a 3 s settle; 'networkidle' waits for network quiet"),
});

export type FlowAction = z.infer<typeof flowActionSchema>;
export type VerifyFlowArgs = z.infer<typeof verifyFlowArgsSchema>;

export interface FlowState {
  path: string;
  scrollY: number;
  /** Scroller scrollY was read from; absent only for legacy injected state readers. */
  scrollMode?: "document" | "element";
  /** tag#id.class label of the detected inner scroller when scrollMode is "element". */
  scrollRoot?: string;
  skeletonHash: string;
  textHash: string;
  elementCount: number;
  skeletonTruncated: boolean;
  textTruncated: boolean;
  complete: boolean;
  error?: string;
}

export interface FlowScrollInfo {
  /**
   * "element" when an inner overflow scroller (including body when html is
   * overflow:hidden) is detected; hybrid document-footer + inner-main layouts
   * pick the inner scroller when it scrolls farther than the document;
   * "document" for window/document scrolling.
   */
  scrollMode: "document" | "element";
  scrollRoot?: string;
  /** True when the bounded scroll-root DOM scan (up to MAX_SCROLL_ROOT_SCAN nodes) hit its node cap. */
  detectionTruncated: boolean;
}

export interface FlowStep {
  index: number;
  action: string;
  build: FlowState;
  reference: FlowState;
  status: "same" | "changed" | "unknown";
  differences: string[];
}

export interface FlowReport {
  buildUrl: string;
  referenceUrl: string;
  steps: FlowStep[];
  evidenceCoverage: EvidenceCoverage;
  /**
   * Per-side detected scroll root used by scroll actions and scrollY reads.
   * Inner element mode includes body-scroller layouts (html overflow:hidden,
   * body overflow-y:auto) and hybrid document-footer + inner-main layouts.
   * If a marked inner scroller disappears mid-run, the scroll action fails and
   * the step is reported unknown ("scroll root disappeared") instead of
   * silently falling back to the window.
   */
  scroll?: {
    build: FlowScrollInfo;
    reference: FlowScrollInfo;
  };
}

export interface FlowRawState {
  path: string;
  scrollY: number;
  skeleton: string[];
  elementCount: number;
  text: string;
  scrollMode?: "document" | "element";
  scrollRoot?: string;
}

export interface OpenedFlowPage {
  page: any;
  close: () => Promise<void>;
}

export interface FlowOpenOptions {
  viewport?: "desktop" | "mobile";
  waitStrategy?: WaitStrategy;
}

export interface VerifyFlowDeps {
  openFn?: (url: string, opts: FlowOpenOptions) => Promise<OpenedFlowPage>;
  stateFn?: (page: any) => Promise<FlowState>;
  clickFn?: (page: any, selector: string) => Promise<void>;
  hoverFn?: (page: any, selector: string) => Promise<void>;
  focusFn?: (page: any, selector: string) => Promise<void>;
  typeFn?: (page: any, selector: string, text: string) => Promise<void>;
  scrollFn?: (page: any, y: number) => Promise<void>;
  waitFn?: (page: any, ms: number) => Promise<void>;
  scrollRootFn?: (page: any) => Promise<FlowScrollInfo>;
}

const INSTALL_HINT =
  "verify_flow needs Playwright, which is an optional dependency.\n" +
  "Install the side-by-side global layout and run the installed awwwards-mcp (not npx):  npm install -g awwwards-mcp playwright ffmpeg-static && npm exec --global -- playwright install chromium\n" +
  "Then retry the flow verification (or restart your agent afterward).";

export const collapseWhitespace = (value: string): string => value.replace(/\s+/g, " ").trim();

const sha1 = (value: string): string => createHash("sha1").update(value).digest("hex");

// Generated class hashes are trailing `_a1b2c3` / `-A1B2C3` / `__6a8f2c`
// suffixes on a class token. Anchor to that separator and require a digit so
// word-like classes (facade, decade) and bare hex words survive; lowercasing
// makes the comparison case-insensitive.
const GENERATED_SUFFIX = /(?:_{1,2}|-)(?=[a-f0-9]*\d)[a-f0-9]{6,}$/;

const normalizeSkeletonLine = (line: string): string =>
  collapseWhitespace(line)
    .toLowerCase()
    .split(" ")
    .map((token) => token.replace(GENERATED_SUFFIX, ""))
    .join(" ");

/** Normalize generated-class hash tokens, collapse line whitespace, hash. */
export function skeletonHash(lines: readonly string[]): string {
  return sha1(lines.map(normalizeSkeletonLine).join("\n"));
}

/** Collapse innerText whitespace, cap at 50k chars, hash. */
export function textHash(text: string): string {
  return sha1(collapseWhitespace(text).slice(0, MAX_TEXT_CHARS));
}

const pickRedactionMarker = (secrets: readonly string[]): string =>
  ["[redacted]", "[hidden]", "[masked]", "[***]", "###"].find(
    (marker) => !secrets.some((secret) => marker.includes(secret)),
  ) ?? "";

const TYPE_TAG_CANDIDATES = ["redacted", "hidden", "masked", "secret", "value", "text"];

const pickTypeTag = (secrets: readonly string[], marker: string): string => {
  const stripped = marker.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
  return (
    [stripped, ...TYPE_TAG_CANDIDATES].find(
      (tag) => tag.length > 0 && !secrets.some((secret) => tag.includes(secret)),
    ) ?? ""
  );
};

const escapeRegexChar = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hexDigitsPattern = (hex: string): string =>
  Array.from(hex)
    .map((char) => (/[a-f]/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : char))
    .join("");

// Match percent-encoded variants per character with case-insensitive hex
// digits, covering encodeURIComponent/encodeURI and either hex letter case.
const hexCasePattern = (encoded: string): string =>
  encoded.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) => `%${hexDigitsPattern(hex)}`);

// Second encoding layer: "%2F" -> "%252F" (the percent byte re-encoded, hex
// digits still case-insensitive).
const doubleEncodedPattern = (encoded: string): string =>
  encoded.replace(
    /%([0-9a-fA-F]{2})/g,
    (_match, hex: string) => `%25${hexDigitsPattern(hex)}`,
  );

// Every character matches its literal form and its percent-encoded UTF-8 bytes
// at encoding depth 1 and 2 (including unreserved characters such as
// "a" -> %61 -> %2561); spaces also match the
// application/x-www-form-urlencoded "+" form and its encodings (%2B).
const secretPattern = (secret: string): string => {
  let pattern = "";
  for (const char of Array.from(secret)) {
    const alternatives = new Set<string>([escapeRegexChar(char)]);
    let encoded = char;
    try {
      encoded = encodeURIComponent(char);
    } catch {
      encoded = char;
    }
    if (encoded !== char) {
      alternatives.add(hexCasePattern(encoded));
      alternatives.add(doubleEncodedPattern(encoded));
    } else if (char.charCodeAt(0) <= 0x7f) {
      const hex = char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
      alternatives.add(hexCasePattern(`%${hex}`));
      alternatives.add(doubleEncodedPattern(`%${hex}`));
    }
    if (char === " ") {
      alternatives.add("\\+");
      alternatives.add(hexCasePattern("%2B"));
    }
    const list = Array.from(alternatives);
    pattern += list.length > 1 ? `(?:${list.join("|")})` : list[0];
  }
  return pattern;
};

const scrubPatternSource = (secrets: readonly string[]): string => {
  const unique = Array.from(new Set(secrets.filter((secret) => secret.length > 0))).sort(
    (a, b) => b.length - a.length,
  );
  return unique.map(secretPattern).join("|");
};

// Simultaneous single-pass replacement followed by fixed-point rescans so
// removing or replacing one secret cannot synthesize another across it.
const scrubSecrets = (
  value: string,
  secrets: readonly string[],
  marker: string,
): string => {
  const source = scrubPatternSource(secrets);
  if (!source) return value;
  const regex = new RegExp(source, "g");
  let out = value;
  // Empty marker strictly shrinks the string; non-empty markers rewrite until
  // convergence. Bound by input length so adversarial boundary overlaps (e.g.
  // "aaaa...bbbb" with secret "ab") finish instead of stopping mid-scrub.
  const maxPasses = value.length * 2 + 100;
  for (let pass = 0; pass < maxPasses; pass++) {
    regex.lastIndex = 0;
    const next = out.replace(regex, () => marker);
    if (next === out) return out;
    out = next;
  }
  // Bound hit (a marker that can re-synthesize a secret): strip remaining
  // matches to convergence so no secret can survive.
  while (out.length > 0) {
    regex.lastIndex = 0;
    const next = out.replace(regex, "");
    if (next === out) break;
    out = next;
  }
  return out;
};

const collectTypeSecrets = (steps: readonly FlowAction[]): string[] =>
  Array.from(
    new Set(steps.flatMap((step) => (step.action === "type" ? [step.text] : []))),
  )
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length);

// Keep raw paths out of the report (queried URLs can carry typed secrets) while
// preserving raw-path comparison semantics between build and reference.
const RAW_PATHS = new WeakMap<FlowState, string>();
const rawPathOf = (state: FlowState): string => RAW_PATHS.get(state) ?? state.path;
const carryRawPath = (from: FlowState, to: FlowState): FlowState => {
  const rawPath = RAW_PATHS.get(from);
  if (rawPath !== undefined) RAW_PATHS.set(to, rawPath);
  return to;
};

export function stateFromRaw(
  raw: FlowRawState,
  redaction?: { secrets?: readonly string[]; marker?: string },
): FlowState {
  const text = collapseWhitespace(typeof raw.text === "string" ? raw.text : "");
  const skeleton = Array.isArray(raw.skeleton)
    ? raw.skeleton.filter((line): line is string => typeof line === "string")
    : [];
  const elementCount = Number.isFinite(raw.elementCount)
    ? Math.max(0, Math.trunc(raw.elementCount))
    : skeleton.length;
  const scrollMode: "document" | "element" = raw.scrollMode === "element" ? "element" : "document";
  const rawScrollRoot =
    scrollMode === "element" && typeof raw.scrollRoot === "string" && raw.scrollRoot.trim()
      ? raw.scrollRoot.trim()
      : undefined;
  const scrollRoot = rawScrollRoot
    ? scrubSecrets(
        redactUrlsInText(rawScrollRoot),
        redaction?.secrets ?? [],
        redaction?.marker ?? "[redacted]",
      ).slice(0, MAX_SCROLL_ROOT_LABEL)
    : undefined;
  const rawPath = typeof raw.path === "string" ? raw.path : "";

  const state: FlowState = {
    path: redactUrl(rawPath),
    scrollY: Number.isFinite(raw.scrollY) ? raw.scrollY : 0,
    scrollMode,
    ...(scrollRoot ? { scrollRoot } : {}),
    skeletonHash: skeletonHash(skeleton.slice(0, MAX_SKELETON_ELEMENTS)),
    textHash: textHash(text),
    elementCount,
    skeletonTruncated:
      elementCount > MAX_SKELETON_ELEMENTS || skeleton.length > MAX_SKELETON_ELEMENTS,
    textTruncated: text.length > MAX_TEXT_CHARS,
    complete: true,
  };
  RAW_PATHS.set(state, rawPath);
  return state;
}

// Runs IN THE PAGE via page.evaluate(SCROLL_ROOT_SNIPPET, { scanLimit }).
// Decides from actual root scrollability (html overflow propagation) and scans
// every candidate overflow-y:auto|scroll|overlay element, including body, so
// body-scroller layouts and hybrid document-footer + inner-main layouts are
// detected. The viewport wins only when it scrolls at least as far as the best
// inner candidate. Bounded to scanLimit scanned elements and flags truncation.
// Plain function expression, zero outer references (page.evaluate re-serializes).
export const SCROLL_ROOT_SNIPPET = function (arg: {
  scanLimit: number;
  scrubPattern?: string;
  scrubMarker?: string;
}): {
  mode: "document" | "element";
  scrollRoot?: string;
  truncated: boolean;
} {
  const g = globalThis as any;
  const doc = g.document;
  const de = doc && doc.documentElement ? doc.documentElement : null;
  const body = doc && doc.body ? doc.body : null;
  const vw = Number(g.innerWidth || (de && de.clientWidth) || 0);
  const vh = Number(g.innerHeight || (de && de.clientHeight) || 0);
  const scanLimit = Math.max(0, Math.floor(Number(arg && arg.scanLimit) || 0));
  const scrubPattern =
    arg && typeof arg.scrubPattern === "string" ? arg.scrubPattern : "";
  const scrubMarker =
    arg && typeof arg.scrubMarker === "string" ? arg.scrubMarker : "[redacted]";
  let scrubRegex: RegExp | null = null;
  try {
    if (scrubPattern) scrubRegex = new RegExp(scrubPattern, "g");
  } catch {
    scrubRegex = null;
  }
  const scrubSecretsText = function (value: any): string {
    let out = String(value == null ? "" : value);
    if (!scrubRegex) return out;
    const maxPasses = out.length * 2 + 100;
    let settled = false;
    for (let pass = 0; pass < maxPasses; pass++) {
      scrubRegex.lastIndex = 0;
      const next = out.replace(scrubRegex, function (): string {
        return scrubMarker;
      });
      if (next === out) {
        settled = true;
        break;
      }
      out = next;
    }
    if (!settled) {
      while (out.length > 0) {
        scrubRegex.lastIndex = 0;
        const next = out.replace(scrubRegex, "");
        if (next === out) break;
        out = next;
      }
    }
    return out;
  };
  const scrubBare = function (value: string): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  };
  const scrubUrlValue = function (value: any): string {
    const raw = scrubSecretsText(value)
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
      const rest = String(opaque[2] || "").replace(/^\s+/, "");
      if (!rest) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(rest)) {
        return scheme + ":" + scrubUrlValue(rest);
      }
      const httpIndex = rest.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(rest.slice(httpIndex));
      return scheme + ":" + scrubBare(rest).replace(/^[^/@\s]+@/, "");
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
    return scrubBare(raw);
  };
  const scrubLabel = function (value: any): string {
    let out = scrubSecretsText(value);
    out = out.replace(/data:[^\s"'`<>)]*/gi, function (m: string): string {
      return scrubUrlValue(m);
    });
    out = out.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem):|\/\/)[^\s"'`<>)]*/gi,
      function (m: string): string {
        return scrubUrlValue(m);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(out)
    ) {
      out = out
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return out;
  };
  let truncated = false;
  let scroller: any = null;
  let bestArea = 0;
  let bestRange = 0;
  let rootRange = 0;
  try {
    let rootOverflow = "visible";
    try {
      const deStyle = de ? g.getComputedStyle(de) : null;
      const deOy = deStyle && deStyle.overflowY ? String(deStyle.overflowY) : "";
      if (deOy && deOy !== "visible") rootOverflow = deOy;
      else if (body) {
        const bodyStyle = g.getComputedStyle(body);
        const bodyOy = bodyStyle && bodyStyle.overflowY ? String(bodyStyle.overflowY) : "";
        if (bodyOy && bodyOy !== "visible") rootOverflow = bodyOy;
      }
    } catch {}
    const rootAllowsScroll = rootOverflow !== "hidden" && rootOverflow !== "clip";
    if (rootAllowsScroll) {
      const rootHeight = Math.max(Number(de && de.scrollHeight) || 0, vh);
      rootRange = Math.max(0, rootHeight - vh);
    }
    const all = doc.querySelectorAll("*");
    const rawTotal = Number(all && all.length) || 0;
    if (rawTotal > scanLimit) truncated = true;
    const total = Math.min(rawTotal, scanLimit);
    for (let i = 0; i < total; i++) {
      const el = all[i];
      if (!el || el === de) continue;
      // body is a candidate too: overflow-hidden html + height:100% body with
      // overflow-y:auto scrolls body, while documentElement.scrollHeight still
      // reports the body's content height.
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
      if (oy !== "auto" && oy !== "scroll" && oy !== "overlay") continue;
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
      const range = sh - ch;
      if (range > bestRange || (range === bestRange && area > bestArea)) {
        bestRange = range;
        bestArea = area;
        scroller = el;
      }
    }
  } catch {}
  // The viewport document root wins only when it actually scrolls at least as
  // far as the best inner candidate (hybrid footer + inner main picks main).
  if (scroller) {
    const rootScrolls = rootRange > 1;
    if (rootScrolls && bestRange <= rootRange) scroller = null;
  }
  const marker = "data-__verify_flow_scrollroot";
  try {
    const stale = doc.querySelectorAll("[" + marker + "]");
    for (let i = 0; i < stale.length && i < 5; i++) {
      try {
        stale[i].removeAttribute(marker);
      } catch {}
    }
  } catch {}
  if (scroller) {
    try {
      scroller.setAttribute(marker, "1");
    } catch {}
    let label = String(scroller.tagName || "").toLowerCase() || "element";
    try {
      if (scroller.id) label += "#" + scrubLabel(String(scroller.id)).slice(0, 60);
    } catch {}
    try {
      const cl = scroller.classList;
      if (cl && cl.length) label += "." + scrubLabel(String(cl[0])).slice(0, 60);
    } catch {}
    return {
      mode: "element",
      scrollRoot: scrubLabel(label).slice(0, 120),
      truncated,
    };
  }
  return { mode: "document", truncated };
};

/** Removes the transient scroll-root marker attribute after a flow run. */
export const CLEAR_SCROLL_ROOT_MARKERS_SNIPPET = function (): void {
  const g = globalThis as any;
  const doc = g.document;
  if (!doc || typeof doc.querySelectorAll !== "function") return;
  try {
    const stale = doc.querySelectorAll("[data-__verify_flow_scrollroot]");
    for (let i = 0; i < stale.length && i < 25; i++) {
      try {
        stale[i].removeAttribute("data-__verify_flow_scrollroot");
      } catch {}
    }
  } catch {}
};

// Runs IN THE PAGE via page.evaluate(SCROLL_TO_SNIPPET, { y, mode }). Scrolls
// the marked inner scroller (mode "element") or window; pins scroll-behavior so
// smooth-scroll pages land before the settle. Plain function expression.
export const SCROLL_TO_SNIPPET = function (arg: { y: number; mode?: string }): number {
  const g = globalThis as any;
  const doc = g.document;
  const y = Math.max(0, Number(arg && arg.y) || 0);
  let scroller: any = null;
  if (arg && arg.mode === "element") {
    try {
      scroller = doc ? doc.querySelector("[data-__verify_flow_scrollroot]") : null;
    } catch {}
    if (!scroller) {
      throw new Error(
        "scroll root disappeared: the marked inner scroller is no longer in the DOM",
      );
    }
  }
  if (scroller) {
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
    } finally {
      try {
        if (style && typeof style.setProperty === "function") {
          if (prevBehavior) style.setProperty("scroll-behavior", prevBehavior, prevPriority);
          else if (typeof style.removeProperty === "function") {
            style.removeProperty("scroll-behavior");
          }
        }
      } catch {}
    }
    try {
      const top = Number(scroller.scrollTop);
      return Number.isFinite(top) ? top : y;
    } catch {
      return y;
    }
  }
  try {
    const win = g.window || g;
    if (win && typeof win.scrollTo === "function") {
      try {
        win.scrollTo({ left: 0, top: y, behavior: "instant" });
      } catch {
        try {
          win.scrollTo(0, y);
        } catch {}
      }
    }
  } catch {}
  try {
    return Number(g.window && g.window.scrollY) || Number(g.scrollY) || 0;
  } catch {
    return 0;
  }
};

// Runs IN THE PAGE via page.evaluate(READ_STATE_SNIPPET, MAX_SKELETON_ELEMENTS)
// for document scrolling, or ({ limit, mode: "element" }) when an inner
// scroller was detected. Plain function expression (no arrow — page.evaluate
// re-serializes the source) with zero outer references; browser globals go
// through globalThis because the Node tsconfig has no DOM lib. Body-scoped:
// head metadata must not count as visible structure, and the node cap arrives
// as an argument from stateFromRaw.
const READ_STATE_SNIPPET = function (
  arg: number | { limit: number; mode?: string },
): FlowRawState {
  const g = globalThis as any;
  const limit = typeof arg === "number"
    ? arg
    : Math.max(0, Math.floor(Number(arg && arg.limit) || 0));
  const mode = arg && typeof arg === "object" ? String((arg as any).mode || "") : "";
  const doc = g.document;
  const body = doc ? doc.body : null;
  const nodes = body ? body.querySelectorAll("*") : [];
  const skeleton: string[] = [];
  const count = Math.min(nodes.length, limit);
  for (let i = 0; i < count; i++) {
    const element = nodes[i];
    const id = element.id ? "#" + element.id : "";
    const cls = element.classList.length > 0 ? "." + element.classList[0] : "";
    skeleton[i] = element.tagName.toLowerCase() + id + cls;
  }
  let scrollY = Number(g.window && g.window.scrollY) || 0;
  let scrollMode: "document" | "element" = "document";
  if (mode === "element") {
    let scroller: any = null;
    try {
      scroller = doc ? doc.querySelector("[data-__verify_flow_scrollroot]") : null;
    } catch {}
    if (scroller) {
      scrollMode = "element";
      const top = Number(scroller.scrollTop);
      if (Number.isFinite(top)) scrollY = top;
    }
  }
  return {
    path: g.location.pathname + g.location.search,
    scrollY,
    scrollMode,
    skeleton,
    elementCount: nodes.length,
    text: body ? body.innerText : "",
  };
};

/** Detect the page scroller (window or largest visible inner scroller), bounded to MAX_SCROLL_ROOT_SCAN nodes. */
export async function detectScrollRoot(
  page: any,
  secrets: readonly string[] = [],
  marker = "[redacted]",
): Promise<FlowScrollInfo> {
  try {
    const arg: { scanLimit: number; scrubPattern?: string; scrubMarker?: string } = {
      scanLimit: MAX_SCROLL_ROOT_SCAN,
    };
    const scrubPattern = scrubPatternSource(secrets);
    if (scrubPattern) {
      arg.scrubPattern = scrubPattern;
      arg.scrubMarker = marker;
    }
    const raw = (await page.evaluate(SCROLL_ROOT_SNIPPET, arg)) as {
      mode?: string;
      scrollRoot?: string;
      truncated?: boolean;
    } | null;
    if (
      raw &&
      raw.mode === "element" &&
      typeof raw.scrollRoot === "string" &&
      raw.scrollRoot.trim()
    ) {
      return {
        scrollMode: "element",
        scrollRoot: scrubSecrets(
          redactUrlsInText(raw.scrollRoot.trim()),
          secrets,
          marker,
        ).slice(0, MAX_SCROLL_ROOT_LABEL),
        detectionTruncated: raw.truncated === true,
      };
    }
    return { scrollMode: "document", detectionTruncated: !!(raw && raw.truncated === true) };
  } catch {
    return { scrollMode: "document", detectionTruncated: false };
  }
}

/** Default state reader: one evaluate, bounded to the body's first MAX_SKELETON_ELEMENTS nodes. */
export async function readPageState(
  page: any,
  scrollInfo?: FlowScrollInfo,
  secrets: readonly string[] = [],
  marker = "[redacted]",
): Promise<FlowState> {
  const elementMode = scrollInfo?.scrollMode === "element";
  const raw = (await page.evaluate(
    READ_STATE_SNIPPET,
    elementMode
      ? { limit: MAX_SKELETON_ELEMENTS, mode: "element" }
      : MAX_SKELETON_ELEMENTS,
  )) as FlowRawState;
  const state = stateFromRaw(raw, { secrets, marker });
  if (elementMode && state.scrollMode !== "element") {
    return carryRawPath(state, {
      ...state,
      complete: false,
      error: "scroll root disappeared: the marked inner scroller is no longer in the DOM",
    });
  }
  if (elementMode && state.scrollMode === "element" && scrollInfo?.scrollRoot && !state.scrollRoot) {
    state.scrollRoot = scrollInfo.scrollRoot;
  }
  return state;
}

async function openWithPlaywright(
  url: string,
  opts: FlowOpenOptions,
): Promise<OpenedFlowPage> {
  let chromium: any;
  try {
    ({ chromium } = await import("playwright" as string));
  } catch {
    throw new Error(INSTALL_HINT);
  }
  const browser = await chromium.launch();
  try {
    const { width, height, ...contextOpts } = resolveViewport(opts.viewport);
    const page = await browser.newPage({ viewport: { width, height }, ...contextOpts });
    const waitStrategy = opts.waitStrategy ?? "load";
    await page.goto(url, { waitUntil: waitStrategy, timeout: 45_000 });
    // "load" can fire before late work settles; networkidle already means quiet.
    if (waitStrategy === "load") await page.waitForTimeout(3000);
    return {
      page,
      close: async () => {
        await browser.close();
      },
    };
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

const message = (
  err: unknown,
  secrets: readonly string[] = [],
  marker = "[redacted]",
): string => {
  const text = scrubSecrets(
    redactUrlsInText(err instanceof Error ? err.message : String(err)),
    secrets,
    marker,
  );
  return text.slice(0, 500);
};

const sanitizeText = (
  value: string,
  secrets: readonly string[],
  marker: string,
): string => scrubSecrets(redactUrlsInText(value), secrets, marker);

const sanitizeState = (
  state: FlowState,
  secrets: readonly string[],
  marker: string,
): FlowState => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (typeof value !== "string") out[key] = value;
    else if (key === "scrollMode" && (value === "document" || value === "element")) out[key] = value;
    else if (key === "path") out[key] = scrubSecrets(redactUrl(value), secrets, marker);
    else if (key === "error" || key === "scrollRoot") {
      out[key] = sanitizeText(value, secrets, marker);
    } else out[key] = scrubSecrets(value, secrets, marker);
  }
  return out as unknown as FlowState;
};

const sanitizeScrollInfo = (
  info: FlowScrollInfo,
  secrets: readonly string[],
  marker: string,
): FlowScrollInfo => ({
  ...info,
  ...(info.scrollRoot === undefined
    ? {}
    : { scrollRoot: sanitizeText(info.scrollRoot, secrets, marker) }),
});

// Difference labels are fixed tool vocabulary, not page text; leave them
// intact so short typed values ("x" in "text") don't corrupt comparisons.
const DIFFERENCE_LABELS = new Set([
  "path",
  "scrollMode",
  "scrollDelta",
  "skeleton",
  "text",
  "elementCount",
  "scroll root disappeared",
]);
const sanitizeDifferences = (
  differences: readonly string[],
  secrets: readonly string[],
  marker: string,
): string[] =>
  differences.map((difference) =>
    DIFFERENCE_LABELS.has(difference)
      ? difference
      : sanitizeText(difference, secrets, marker),
  );

function errorState(error: string): FlowState {
  return {
    path: "",
    scrollY: 0,
    skeletonHash: "",
    textHash: "",
    elementCount: 0,
    skeletonTruncated: false,
    textTruncated: false,
    complete: false,
    error,
  };
}

function withError(state: FlowState, error: string): FlowState {
  return carryRawPath(state, { ...state, complete: false, error });
}

function actionLabel(
  step: FlowAction,
  secrets: readonly string[] = [],
  marker = "[redacted]",
): string {
  if (step.action === "scroll") return `scroll y=${step.y}`;
  if (step.action === "wait") return `wait ${step.ms}ms`;
  const selector = scrubSecrets(redactUrlsInText(step.selector), secrets, marker);
  if (step.action === "click") return `click ${selector}`;
  if (step.action === "hover") return `hover ${selector}`;
  if (step.action === "focus") return `focus ${selector}`;
  // Typed text may be a password/token: never include it in report labels.
  const tag = pickTypeTag(secrets, marker);
  return tag
    ? `type ${selector} [${tag}, ${step.text.length} chars]`
    : `type ${selector}`;
}

function compareStates(
  build: FlowState,
  reference: FlowState,
  buildBaseline: FlowState,
  referenceBaseline: FlowState,
): Pick<FlowStep, "status" | "differences"> {
  const complete =
    build.complete &&
    reference.complete &&
    buildBaseline.complete &&
    referenceBaseline.complete;

  // Without both baselines the scroll delta is not evidence; stay unknown.
  if (!complete) {
    const differences: string[] = [];
    if (
      String(build.error ?? "").includes("scroll root disappeared") ||
      String(reference.error ?? "").includes("scroll root disappeared")
    ) {
      differences.push("scroll root disappeared");
    }
    return { status: "unknown", differences };
  }

  const buildDelta = build.scrollY - buildBaseline.scrollY;
  const referenceDelta = reference.scrollY - referenceBaseline.scrollY;
  const buildMode = build.scrollMode ?? "document";
  const referenceMode = reference.scrollMode ?? "document";
  const changed: Array<[string, boolean]> = [
    ["path", rawPathOf(build) !== rawPathOf(reference)],
    ["scrollMode", buildMode !== referenceMode],
    ["scrollDelta", buildDelta !== referenceDelta],
    ["skeleton", build.skeletonHash !== reference.skeletonHash],
    ["text", build.textHash !== reference.textHash],
    ["elementCount", build.elementCount !== reference.elementCount],
  ];
  const differences = changed.filter(([, differs]) => differs).map(([name]) => name);

  // Truncated evidence cannot prove complete equality, even when the visible
  // fields happen to match: report unknown but keep the observed differences.
  const truncated =
    build.skeletonTruncated ||
    build.textTruncated ||
    reference.skeletonTruncated ||
    reference.textTruncated;
  if (truncated) return { status: "unknown", differences };

  return { status: differences.length > 0 ? "changed" : "same", differences };
}

// Locator actions use the first match so repeated selectors match click's
// first-match behaviour; hover omits force so Playwright actionability applies.
function locatorFor(page: any, selector: string): any {
  const locator = page.locator(selector);
  return locator && typeof locator.first === "function" ? locator.first() : locator;
}

export async function verifyFlow(
  args: VerifyFlowArgs,
  deps: VerifyFlowDeps = {},
): Promise<FlowReport | { error: string }> {
  const secrets = collectTypeSecrets(args.steps);
  const marker = pickRedactionMarker(secrets);
  const scrollInfoByPage = new Map<any, FlowScrollInfo>();
  const open = deps.openFn ?? openWithPlaywright;
  const readState =
    deps.stateFn ??
    ((page: any) =>
      readPageState(page, scrollInfoByPage.get(page), secrets, marker));
  const click = deps.clickFn ?? ((page: any, selector: string) => page.click(selector));
  const hover =
    deps.hoverFn ??
    ((page: any, selector: string) => locatorFor(page, selector).hover());
  const focus =
    deps.focusFn ??
    ((page: any, selector: string) => locatorFor(page, selector).focus());
  const type =
    deps.typeFn ??
    ((page: any, selector: string, text: string) =>
      locatorFor(page, selector).fill(text));
  const scroll =
    deps.scrollFn ??
    ((page: any, y: number) =>
      page.evaluate(SCROLL_TO_SNIPPET, {
        y,
        mode: scrollInfoByPage.get(page)?.scrollMode === "element" ? "element" : "document",
      }));
  const wait = deps.waitFn ?? ((page: any, ms: number) => page.waitForTimeout(ms));
  const detectScroll =
    deps.scrollRootFn ??
    ((page: any) => detectScrollRoot(page, secrets, marker));

  const opts: FlowOpenOptions = {
    viewport: args.viewport,
    waitStrategy: args.waitStrategy,
  };

  const detectFor = async (page: any): Promise<FlowScrollInfo> => {
    let info: FlowScrollInfo;
    try {
      const raw = await detectScroll(page);
      const mode =
        raw &&
        raw.scrollMode === "element" &&
        typeof raw.scrollRoot === "string" &&
        raw.scrollRoot.trim()
          ? "element"
          : "document";
      const root = mode === "element"
        ? scrubSecrets(
            redactUrlsInText(String(raw.scrollRoot).trim()),
            secrets,
            marker,
          ).slice(0, MAX_SCROLL_ROOT_LABEL)
        : undefined;
      info = {
        scrollMode: mode,
        ...(root ? { scrollRoot: root } : {}),
        detectionTruncated: !!(raw && raw.detectionTruncated === true),
      };
    } catch {
      info = { scrollMode: "document", detectionTruncated: false };
    }
    scrollInfoByPage.set(page, info);
    return info;
  };

  const capture = async (page: any): Promise<FlowState> => {
    try {
      return await readState(page);
    } catch (err) {
      return errorState(message(err, secrets, marker));
    }
  };

  const runAction = async (page: any, step: FlowAction): Promise<string | null> => {
    try {
      if (step.action === "scroll") {
        await scroll(page, step.y);
        await wait(page, SETTLE_MS);
      } else if (step.action === "click") {
        await click(page, step.selector);
        await wait(page, SETTLE_MS);
      } else if (step.action === "hover") {
        await hover(page, step.selector);
        await wait(page, SETTLE_MS);
      } else if (step.action === "focus") {
        await focus(page, step.selector);
        await wait(page, SETTLE_MS);
      } else if (step.action === "type") {
        await type(page, step.selector, step.text);
        await wait(page, SETTLE_MS);
      } else {
        await wait(page, step.ms);
      }
      return null;
    } catch (err) {
      return message(err, secrets, marker);
    }
  };

  let buildOpened: OpenedFlowPage;
  try {
    buildOpened = await open(args.buildUrl, opts);
  } catch (err) {
    return { error: `build page could not be opened: ${message(err, secrets, marker)}` };
  }

  let referenceOpened: OpenedFlowPage;
  try {
    referenceOpened = await open(args.referenceUrl, opts);
  } catch (err) {
    await buildOpened.close().catch(() => {});
    return { error: `reference page could not be opened: ${message(err, secrets, marker)}` };
  }

  try {
    // Detect each page's scroller before the baseline so capture and scroll
    // actions agree on where scrollY comes from.
    const buildScroll = await detectFor(buildOpened.page);
    const referenceScroll = await detectFor(referenceOpened.page);

    // Step 0 is each side's baseline; deltas are measured from it. A baseline
    // capture failure is not silently absorbed into an empty baseline.
    const baselineErrors: string[] = [];
    const buildBaseline = await capture(buildOpened.page);
    if (buildBaseline.error) {
      baselineErrors.push(`build baseline capture failed: ${buildBaseline.error}`);
    }
    const referenceBaseline = await capture(referenceOpened.page);
    if (referenceBaseline.error) {
      baselineErrors.push(`reference baseline capture failed: ${referenceBaseline.error}`);
    }

    const steps: FlowStep[] = [];
    let buildBefore = buildBaseline;
    let referenceBefore = referenceBaseline;
    for (const [offset, step] of args.steps.entries()) {
      const buildActionError = await runAction(buildOpened.page, step);
      const referenceActionError = await runAction(referenceOpened.page, step);

      let buildState = await capture(buildOpened.page);
      let referenceState = await capture(referenceOpened.page);
      if (buildActionError) buildState = withError(buildState, buildActionError);
      if (referenceActionError) referenceState = withError(referenceState, referenceActionError);

      // A scroll step must actually move its target; an unresponsive scroller
      // on both sides is unknown evidence, never a false "same".
      if (
        step.action === "scroll" &&
        !buildActionError &&
        buildState.complete &&
        buildBefore.complete &&
        step.y !== buildBefore.scrollY &&
        buildState.scrollY === buildBefore.scrollY
      ) {
        buildState = withError(
          buildState,
          `scroll action did not move the build scroll position (requested y=${step.y}, actual ${buildState.scrollY})`,
        );
      }
      if (
        step.action === "scroll" &&
        !referenceActionError &&
        referenceState.complete &&
        referenceBefore.complete &&
        step.y !== referenceBefore.scrollY &&
        referenceState.scrollY === referenceBefore.scrollY
      ) {
        referenceState = withError(
          referenceState,
          `scroll action did not move the reference scroll position (requested y=${step.y}, actual ${referenceState.scrollY})`,
        );
      }

      const comparison = compareStates(
        buildState,
        referenceState,
        buildBaseline,
        referenceBaseline,
      );
      steps.push({
        index: offset + 1,
        action: actionLabel(step, secrets, marker),
        build: sanitizeState(buildState, secrets, marker),
        reference: sanitizeState(referenceState, secrets, marker),
        status: comparison.status,
        differences: sanitizeDifferences(comparison.differences, secrets, marker),
      });
      buildBefore = buildState;
      referenceBefore = referenceState;
    }

    const unknown = steps.filter((step) => step.status === "unknown").length;
    const truncated = steps.some(
      (step) =>
        step.build.skeletonTruncated ||
        step.build.textTruncated ||
        step.reference.skeletonTruncated ||
        step.reference.textTruncated,
    );
    const limitations = baselineErrors.map((line) => sanitizeText(line, secrets, marker));
    if (buildScroll.detectionTruncated) {
      limitations.push(
        `build scroll-root detection was truncated at ${MAX_SCROLL_ROOT_SCAN} elements; an inner scroller may have been missed`,
      );
    }
    if (referenceScroll.detectionTruncated) {
      limitations.push(
        `reference scroll-root detection was truncated at ${MAX_SCROLL_ROOT_SCAN} elements; an inner scroller may have been missed`,
      );
    }
    if (args.steps.some((step) => step.action === "type")) {
      limitations.push(
        "type actions fill (replace) field values via Playwright locator.fill and may enter text into password or other sensitive fields",
      );
    }
    if (truncated) {
      limitations.push(
        `some states were truncated (skeleton >${MAX_SKELETON_ELEMENTS} elements or text >${MAX_TEXT_CHARS} chars); equality cannot be proven`,
      );
    }

    return {
      buildUrl: scrubSecrets(args.buildUrl, secrets, marker),
      referenceUrl: scrubSecrets(args.referenceUrl, secrets, marker),
      steps,
      scroll: {
        build: sanitizeScrollInfo(buildScroll, secrets, marker),
        reference: sanitizeScrollInfo(referenceScroll, secrets, marker),
      },
      // collected = steps with decisive same/changed evidence.
      evidenceCoverage: coverageFrom({
        collected: steps.length - unknown,
        excluded: unknown,
        total: steps.length,
        limitations: limitations.map((line) => sanitizeText(line, secrets, marker)),
      }),
    };
  } finally {
    const clearMarkers = async (page: any): Promise<void> => {
      try {
        if (page && typeof page.evaluate === "function") {
          await page.evaluate(CLEAR_SCROLL_ROOT_MARKERS_SNIPPET);
        }
      } catch {
        /* page already gone or fake evaluate unavailable */
      }
    };
    await clearMarkers(buildOpened.page);
    await clearMarkers(referenceOpened.page);
    await buildOpened.close().catch(() => {});
    await referenceOpened.close().catch(() => {});
  }
}

export type VerifyFlowFn = (args: VerifyFlowArgs) => Promise<FlowReport | { error: string }>;
