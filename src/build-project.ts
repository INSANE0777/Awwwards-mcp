// build_project core (v1.12, local-only): a single-file exact rebuild (the
// kit's full-page-exact.html shape) -> runnable Vite/Astro project files.
// The builder converts, never invents: section markup, css and timelines ship
// verbatim; no {{slot:*}} marker exists anywhere in this flow. Only asset
// paths move: css url()s are re-based to their new home (src/styles vs
// project root); markup bytes are never touched.
//
// Emitters are PURE (files arrays) so trees stay byte-deterministic and
// testable offline; disk writing + the CLI loop are Task-3 wiring. The outDir
// params exist for that wiring's call symmetry and are deliberately unused
// here. Exit-code law lives in parseBuildArgs: 0 ok / 2 bad args (returned as
// {error}) / 3 io (thrown upstream) — the Task-3 bin mirrors verify-cli's
// mapping. No console.* in this module: all user-visible output is returned.

import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { decodeHTMLAttribute } from "entities/decode";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  attrOf,
  hasAttr,
  HTML_NAMESPACE,
  JS_SCRIPT_TYPES,
  removeHtmlRanges,
  scanDocumentTags,
  scanHeadElements,
  scanHtmlElements,
  spliceHtmlRanges,
  type HtmlElementInfo,
} from "./html-parse.js";
// Call-time-only cycle (house precedent: capture.ts/structure.ts) — the
// vite/next emit dispatch below and emit-next's cssTo/nn/attributeBlocks both
// resolve at invocation, never at module eval.
import { emitNext } from "./emit-next.js";
import { buildMotionManifest, motionManifestJson, normalizeScrollCensus, type MotionEmitOptions, type NormalizedCensus } from "./motion-manifest.js";
import { motionNeedsGsap, webMotionSkeletons } from "./motion-skeletons.js";
import { redactUrl } from "./public-net.js";

// Build/emit warnings are user-visible: URLs are redacted (credentials, query
// and hash stripped) before length-capping so a token can never survive in a
// truncated warning tail either. Bare relative refs with query/hash tails
// (asset paths in warnings) strip from the first ?/# so delimiters inside a
// secret (quotes, backticks, angle brackets, parens) cannot end the scrub
// early, and opaque data:/blob: payloads collapse to their scheme/mime prefix.
export const MAX_WARNING_LENGTH = 500;
const WARNING_URL_RE = /(?:[a-z][a-z0-9+-]*:\/\/|(?:blob|view-source|filesystem|data|javascript|vbscript|mailto|tel|urn):|\/\/)/i;
const scrubWarningToken = (token: string): string => {
  const urlMatch = WARNING_URL_RE.exec(token);
  const queryAt = token.search(/[?#]/);
  if (!urlMatch && queryAt === -1) return token;
  if (urlMatch && (queryAt === -1 || urlMatch.index <= queryAt)) {
    return token.slice(0, urlMatch.index) + redactUrl(token.slice(urlMatch.index));
  }
  return token.slice(0, queryAt);
};
export const sanitizeWarning = (message: string): string => {
  // Warnings are single-line; strip WHATWG URL-ignored tab/newline bytes up
  // front so obfuscated schemes (java\tscript:) are still recognized/scanned.
  const redacted = String(message ?? "")
    .replace(/[\t\n\r]/g, "")
    .replace(/\S+/g, scrubWarningToken);
  return redacted.length > MAX_WARNING_LENGTH ? `${redacted.slice(0, MAX_WARNING_LENGTH - 3)}...` : redacted;
};

export interface RebuildSection {
  tag: string;
  id: string; // "" when the root is classless/id-less (rebuild roots are `c-N`)
  className: string; // first class token of the root ("" when classless); rebuild roots are `c-N`
  startTag: string; // verbatim opening tag
  innerHtml: string; // verbatim between opening and closing tag
  closeTag: string; // verbatim closing tag
  text: string; // startTag + innerHtml + closeTag — the whole element
}

export interface ParsedSections {
  sections: RebuildSection[] | null;
  detected: "rebuild" | "generic";
}

export interface SplitStyles {
  tokensCss: string; // extracted :root view (source order, enclosing wrappers preserved; not emitted separately)
  headLinks: string[]; // verbatim <link rel=stylesheet> tags (font services ship; content urls never)
  perSection: Map<string, string>; // className -> rules mentioning it (organizational; not emitted: bucket order can invert cascade)
  sharedCss: string; // rules not attributed to a section (organizational; not emitted for rebuild targets)
  siteCss: string; // every rule (including :root and @layer statements) in original source order except head styles pinned before a kept link
  hoistedImports: string[]; // @import rules that appeared after a rule and were moved to the top
  warnings?: string[]; // split-local warnings (e.g. uncombinable media on a remote @import)
}

export type LoaderScript =
  | { kind: "external"; src: string; local: boolean; tag: string; type: string }
  | { kind: "inline"; js: string; type: string; attrs: string };

// Native generic shape: the document keeps its chrome, its content container's
// id/section children become components, and page JS moves to one ordered
// loader (classic scripts keep their captured order instead of becoming ESM).
// Head scripts keep their exact captured sequence and stay in <head>; body
// scripts go to the loader.
export interface RehostSplit {
  shell: string; // whole document with section nodes replaced by <SectionNN /> markers
  container: string; // tag#id label of the content container (e.g. main#main)
  sections: RebuildSection[];
  headHtml: string; // captured <head> inner HTML, used to replay all head tags in order
  headScripts: LoaderScript[]; // <head> scripts in source order (external + inline)
  scripts: LoaderScript[]; // body scripts in source order
}

export interface TimelineBlock {
  className: string; // section class the block animates ("" when unattributable)
  js: string; // comment + timeline, lines trimmed
}

export interface ExternalScript {
  tag: string; // verbatim <script ...>...</script>
  src: string;
  local: boolean; // relative local ref (no scheme, //, / or #)
  head: boolean;
}

export type BodyScript =
  | { kind: "external"; tag: string; src: string; local: boolean }
  | { kind: "inline"; js: string }
  | { kind: "raw"; tag: string; open: string; body: string };

export interface ExtractedScripts {
  cdns: string[]; // verbatim gsap/ScrollTrigger <script src> tags (dependency law)
  externals: ExternalScript[]; // every external script tag, document order
  inlineJs: string; // all JS-typed inline <script> bodies, trim-joined
  inlineBlocks: Array<{ js: string; head: boolean }>; // same bodies with placement
  headInlineJs: string[]; // inline JS bodies that sat in <head>
  headExternal: string[]; // external tags that sat in <head>
  bodyScripts: BodyScript[]; // body scripts outside section roots, document order
  timelineBlocks: TimelineBlock[];
}

export interface ScaffoldFile {
  path: string;
  content: string;
}

export interface EmitResult {
  files: ScaffoldFile[];
  warnings: string[]; // emitter-local (impure split models are never mutated)
}

export type HeadTag =
  | { kind: "external"; tag: string; src?: string }
  | { kind: "inline"; js: string }
  | { kind: "style"; tag: string }
  | { kind: "styleBlock"; tag: string } // inline <style> pinned before a kept stylesheet link
  | { kind: "raw"; tag: string; open: string; body: string }; // non-JS data script (JSON-LD/importmap)

export interface Split {
  html: string;
  sections: ParsedSections;
  styles: SplitStyles;
  scripts: ExtractedScripts;
  headTags: HeadTag[]; // head scripts/stylesheet links in source order
  warnings: string[];
  assetRefs: string[]; // unique local refs in document order
  rehost: RehostSplit | null; // native generic split when a content container was proven
  fullBodyFallback?: boolean; // synthetic <div> wraps body content when no section roots fit
  keptLinksAreBarriers?: boolean; // after inlineLocalStyles, every remaining head stylesheet link is kept
}

// Generic rehost pages (e.g. a Webflow export) carry nav/loader/utility as
// top-level divs. Treating only semantic tags as roots silently dropped them.
const GENERIC_CONTAINERS = new Set(["section", "header", "footer", "main", "nav", "aside", "article", "div", "form"]);
const REBUILD_ROOT_CLASS = /^c-\d+$/;
const CDN_SRC = /(gsap|scrolltrigger)/i;
const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

// Class-safe mention: ".c-12" must not bucket onto section ".c-1".
const mentions = (selector: string, cls: string): boolean =>
  new RegExp(`(?:^|[^\\w-])${cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(selector);

const attr = (startTag: string, name: string): string => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(startTag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
};

// Index of the `>` that closes the tag opened at `start` (quote-aware so
// attribute values containing ">" cannot truncate it).
const tagEnd = (html: string, start: number): number => {
  let q: string | null = null;
  for (let i = start + 1; i < html.length; i++) {
    const c = html[i];
    if (q !== null) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      q = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
};

// Index of the matching close for the element opened before `from`, or -1.
// Depth-counts the same tag; comments and script bodies are skipped whole so
// commented-out markup or inline JS can never fake a close.
const findClose = (html: string, from: number, tag: string): number => {
  const re = new RegExp(`<!--|<script\\b|</script\\s*>|<${tag}(?=[\\s/>])|</${tag}\\s*>`, "gi");
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const t = m[0].toLowerCase();
    if (t === "<!--") {
      const j = html.indexOf("-->", m.index + 4);
      if (j === -1) return -1;
      re.lastIndex = j + 3;
    } else if (t.startsWith("<script")) {
      const sc = /<\/script(?=[\t\n\f\r />])/gi;
      sc.lastIndex = m.index;
      const end = sc.exec(html);
      if (!end) return -1;
      const gt = tagEnd(html, end.index);
      if (gt === -1) return -1;
      re.lastIndex = gt + 1;
    } else if (t.startsWith("</")) {
      depth -= 1;
      if (depth === 0) return m.index;
    } else {
      depth += 1;
    }
  }
  return -1;
};

interface WalkedSection extends RebuildSection {
  start: number; // offset in the walked string
  end: number; // just past the close tag
}

const walkSpans = (body: string): WalkedSection[] => {
  const roots: WalkedSection[] = [];
  let i = 0;
  while (i < body.length) {
    if (body.startsWith("<!--", i)) {
      const j = body.indexOf("-->", i + 4);
      i = j === -1 ? body.length : j + 3;
      continue;
    }
    if (body[i] !== "<") {
      i += 1;
      continue;
    }
    const m = /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(body.slice(i, i + 60));
    if (!m) {
      i += 1;
      continue;
    }
    const tag = m[1].toLowerCase();
    const gt = tagEnd(body, i);
    if (gt === -1) break;
    const start = i;
    const startTag = body.slice(start, gt + 1);
    i = gt + 1;
    if (VOID_TAGS.has(tag) || /\/\s*>$/.test(startTag)) continue;
    const close = findClose(body, i, tag);
    if (close === -1) continue; // unterminated container: skip the tag, keep scanning
    const closeEnd = body.indexOf(">", close) + 1;
    roots.push({
      tag,
      id: attr(startTag, "id"),
      className: attr(startTag, "class").trim().split(/\s+/)[0] ?? "",
      startTag,
      innerHtml: body.slice(gt + 1, close),
      closeTag: body.slice(close, closeEnd),
      text: body.slice(start, closeEnd),
      start,
      end: closeEnd,
    });
    i = closeEnd;
  }
  return roots;
};

const walkTopLevel = (body: string): RebuildSection[] => walkSpans(body);

// Primary shape: the kit's rebuild output, whose TOP-LEVEL body children are
// the per-band roots <tag class="c-N"> — div roots included (real captures
// emit section AND div band roots; keying on the c-N class, not the tag,
// keeps every band). Fallback: top-level section/header/footer/main tags.
export function parseRebuildSections(html: string): ParsedSections {
  const body = bodyInner(html);
  const roots = walkTopLevel(body);
  const rebuild = roots.filter((r) => r.className !== "" && REBUILD_ROOT_CLASS.test(r.className));
  const generic = roots.filter((r) => GENERIC_CONTAINERS.has(r.tag));
  const chosen = rebuild.length ? rebuild : generic;
  return {
    sections: chosen.length ? chosen : null,
    detected: rebuild.length ? "rebuild" : "generic",
  };
}

const autoSectionClasses = (html: string): string[] =>
  parseRebuildSections(html).sections?.map((s) => s.className) ?? [];

// Top-level rule split by brace depth; comments and quoted strings are skipped
// whole (braces in `content: "{"` must not split rules) and nested at-rule
// bodies stay inside one rule. Brace-less top-level at-rules (`@layer a, b;`)
// are kept as their own chunks.
const parseRules = (css: string): string[] => {
  const rules: string[] = [];
  const push = (chunk: string) => {
    const rule = chunk.trim();
    if (rule && !/^;+$/.test(rule)) rules.push(rule);
  };
  let depth = 0;
  let start = 0;
  let quote = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote !== "") {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (css.startsWith("/*", i)) {
      const j = css.indexOf("*/", i + 2);
      i = j === -1 ? css.length : j + 1;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        push(css.slice(start, i + 1));
        start = i + 1;
      }
    } else if (ch === ";" && depth === 0) {
      push(css.slice(start, i + 1));
      start = i + 1;
    }
  }
  push(css.slice(start));
  return rules;
};

// @import must precede every rule; a captured file may have one after a rule
// (invalid CSS) or an inline chunk may bring one in after earlier page rules.
// Detection is quote/comment-aware and only top-level: `content: "@import …"`
// or an import-like string inside a block is data, never an import.
interface CssImport {
  raw: string;
  start: number;
  end: number;
  ref: string;
  condition: string;
}
// @import forms: string and url(), with an optional trailing condition.
const CSS_IMPORT_ONE = /@import\s+(?:url\(\s*(["']?)([^)"']+)\1\s*\)|(["'])([^"']+)\3)\s*([^;]*);/gi;
const CSS_IMPORT_STICKY = new RegExp(CSS_IMPORT_ONE.source, "iy");
const findCssImports = (css: string): CssImport[] => {
  const found: CssImport[] = [];
  let quote = "";
  let depth = 0;
  let i = 0;
  while (i < css.length) {
    const ch = css[i] ?? "";
    if (quote !== "") {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && ch === "@") {
      CSS_IMPORT_STICKY.lastIndex = i;
      const m = CSS_IMPORT_STICKY.exec(css);
      if (m && m.index === i) {
        const raw = m[0];
        found.push({
          raw,
          start: i,
          end: i + raw.length,
          ref: m[2] ?? m[4] ?? "",
          condition: m[5] ?? "",
        });
        i += raw.length;
        continue;
      }
    }
    i += 1;
  }
  return found;
};

const removeCssSpans = (css: string, imports: CssImport[]): string => {
  if (imports.length === 0) return css;
  let out = "";
  let last = 0;
  for (const imp of imports) {
    out += css.slice(last, imp.start);
    last = imp.end;
  }
  return out + css.slice(last);
};

const firstBraceOutsideStrings = (css: string): number => {
  let quote = "";
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i] ?? "";
    if (quote !== "") {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 1;
      continue;
    }
    if (ch === "{") return i;
  }
  return -1;
};

// @layer anywhere in a token wrapper (e.g. @media { @layer base { :root … } })
// means extracted :root rules participate in layer ordering.
const containsLayerAtRule = (css: string): boolean => {
  let quote = "";
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i] ?? "";
    if (quote !== "") {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 1;
      continue;
    }
    if (ch === "@" && /^@layer\b/i.test(css.slice(i, i + 7))) return true;
  }
  return false;
};

// Reads `name(...)` with balanced parens so nested conditions
// (`supports(not (display: grid))`) survive intact.
const readCssFunction = (input: string, name: string): { inner: string; rest: string } | null => {
  const start = new RegExp(`^${name}\\s*\\(`, "i").exec(input);
  if (!start) return null;
  let depth = 1;
  let i = start[0].length;
  for (; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) return null;
  return { inner: input.slice(start[0].length, i), rest: input.slice(i + 1) };
};

// Parses an @import trailing condition per CSS grammar: optional layer/layer()
// and supports() prefix, then the media query list. Returns null for malformed
// supports() syntax so callers can keep the original import and warn.
interface ImportCondition {
  layer: string; // "" or "layer" / "layer(name)"
  supports: string | null; // inner supports() condition text
  media: string;
}
const parseImportCondition = (condition: string): ImportCondition | null => {
  let rest = condition.trim();
  let layer = "";
  const layerMatch = /^layer(?:\s*\([^)]*\))?(?=\s|$)/i.exec(rest);
  if (layerMatch) {
    layer = layerMatch[0].trim();
    rest = rest.slice(layerMatch[0].length).trimStart();
  }
  let supports: string | null = null;
  if (/^supports\b/i.test(rest)) {
    const fn = readCssFunction(rest, "supports");
    if (!fn) return null;
    supports = fn.inner.trim();
    rest = fn.rest.trimStart();
  }
  return { layer, supports, media: rest.trim() };
};
const formatImportCondition = (c: ImportCondition): string =>
  [c.layer, c.supports !== null ? `supports(${c.supports})` : "", c.media].filter(Boolean).join(" ");
// Combines a child import's own condition with its enclosing imported sheet's
// condition. Returns null when the pair is not representable in @import grammar
// (two different layer prefixes, conflicting media types, malformed supports).
const combineImportConditions = (inner: ImportCondition, outer: ImportCondition): ImportCondition | null => {
  if (inner.layer !== "" && outer.layer !== "" && inner.layer.toLowerCase() !== outer.layer.toLowerCase()) return null;
  const layer = inner.layer || outer.layer;
  let supports = inner.supports;
  if (outer.supports !== null) {
    if (supports === null) supports = outer.supports;
    else if (supports !== outer.supports) supports = `(${supports}) and (${outer.supports})`;
  }
  let media = inner.media;
  if (outer.media !== "") {
    if (media === "") media = outer.media;
    else {
      const combined = combineMediaQueries(media, outer.media);
      if (combined === null) return null;
      media = combined;
    }
  }
  return { layer, supports, media };
};
const mergeImportCondition = (raw: string, outerCondition: string): string | null => {
  const m = new RegExp(CSS_IMPORT_ONE.source, "i").exec(raw);
  if (!m) return null;
  const existingRaw = m[5] ?? "";
  const existing = parseImportCondition(existingRaw);
  const outer = parseImportCondition(outerCondition);
  if (!existing || !outer) return null;
  const merged = combineImportConditions(existing, outer);
  if (!merged) return null;
  const urlPart = raw.slice(0, raw.length - 1 - existingRaw.length).trimEnd();
  const cond = formatImportCondition(merged);
  return `${urlPart}${cond ? ` ${cond}` : ""};`;
};
// Quote-aware: `content: "/* x */"` is data, not a comment. Backslash escapes
// inside strings are preserved so an escaped quote cannot end the string early.
// Title text is text, not markup: a captured title may contain ">", "<" or a
// tag-like string, which a JSX/Astro template would parse as syntax. Escaping
// to entities keeps the rendered text identical and existing entities intact.
// `braces` also neutralizes `{`/`}` for Astro, where they start an expression.
export const escapeTitleText = (text: string, braces = false): string => {
  const out = text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return braces ? out.replace(/\{/g, "&#123;").replace(/\}/g, "&#125;") : out;
};

export const escapeTitleTag = (tag: string, braces = false): string => {
  const m = /^(<title\b[^>]*>)([\s\S]*?)(<\/title\s*>)$/i.exec(tag);
  return m ? `${m[1]}${escapeTitleText(m[2] ?? "", braces)}${m[3]}` : tag;
};

export const stripCssComments = (css: string): string => {
  let out = "";
  let quote = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i] ?? "";
    if (quote !== "") {
      out += ch;
      if (ch === "\\") {
        out += css[i + 1] ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 1;
      continue;
    }
    out += ch;
  }
  return out;
};

// shortcut: style media attributes are supported only for standard media-query
// syntax (safe chars, balanced parentheses/quotes); unsupported values keep the
// legacy unconditional fallback. Imports whose existing condition uses
// layer()/supports() or a comma list keep their own condition only.
const STYLE_MEDIA_ATTR = /^[A-Za-z0-9\s(),.:/%+\-_='"]+$/;
const mediaQueryBalanced = (value: string): boolean => {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote !== "") {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return depth === 0 && quote === "";
};
// Splits a single media query into its optional type prefix and feature
// condition so two constraints can be combined as `<type> and <a> and <b>`.
const splitMediaQuery = (query: string): { type: string; cond: string } | null => {
  const trimmed = query.trim();
  if (trimmed === "" || trimmed.includes(",")) return null;
  if (/^(?:not|only)\s*\(/i.test(trimmed)) return null;
  const m = /^(?:(not|only)\s+)?([A-Za-z][\w-]*)(?=\s|$)([\s\S]*)$/i.exec(trimmed);
  if (m) {
    const type = `${m[1] ? `${m[1].toLowerCase()} ` : ""}${m[2]}`;
    const cond = (m[3] ?? "").trim().replace(/^and\b/i, "").trim();
    return { type, cond };
  }
  return trimmed.startsWith("(") ? { type: "", cond: trimmed } : null;
};

const hasTopLevelOr = (cond: string): boolean => {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < cond.length; i++) {
    const ch = cond[i] ?? "";
    if (quote !== "") {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && /\s/.test(ch)) {
      const rest = cond.slice(i).trimStart();
      const word = /^or(?:\s|$)/i.exec(rest);
      if (word) return true;
    }
  }
  return false;
};

const combineMediaQueries = (a: string, b: string): string | null => {
  const pa = splitMediaQuery(a);
  const pb = splitMediaQuery(b);
  if (!pa || !pb) return null;
  let type = "";
  if (pa.type !== "" && pb.type !== "") {
    if (pa.type.toLowerCase() !== pb.type.toLowerCase()) return null;
    type = pa.type;
  } else {
    type = pa.type || pb.type;
  }
  const group = (cond: string) => (cond !== "" && hasTopLevelOr(cond) ? `(${cond})` : cond);
  const cond = [group(pa.cond), group(pb.cond)].filter(Boolean).join(" and ");
  if (/^not\b/i.test(type) && cond !== "") return null;
  return [type, cond].filter(Boolean).join(" and ");
};

const mediaTypePredicate = (query: string): { negated: boolean; type: string } | null => {
  const parsed = splitMediaQuery(query);
  if (!parsed || parsed.type === "") return null;
  const m = /^(not|only)?\s*([A-Za-z][\w-]*)$/i.exec(parsed.type);
  if (!m) return null;
  const type = (m[2] ?? "").toLowerCase();
  if (type === "all") return null;
  return { negated: (m[1] ?? "").toLowerCase() === "not", type };
};

// True when two media queries match disjoint device classes (e.g. screen vs
// print): their intersection is empty, so an import carrying both can be
// dropped rather than reverting to the inner condition alone.
const mediaQueriesDisjoint = (a: string, b: string): boolean => {
  const pa = mediaTypePredicate(a);
  const pb = mediaTypePredicate(b);
  if (!pa || !pb || (pa.negated && pb.negated)) return false;
  return pa.negated !== pb.negated ? pa.type === pb.type : pa.type !== pb.type;
};

// Places the style element's media condition in the media slot of the @import
// grammar (after layer()/supports()). An @import is only valid at the top
// level: when the two media conditions cannot be combined, the import is
// dropped with a warning instead of emitting it with its original condition
// (which would lose the enclosing media or nest it in an invalid block).
const appendImportMedia = (raw: string, media: string): { css: string; warning: string } => {
  const m = new RegExp(CSS_IMPORT_ONE.source, "i").exec(raw);
  if (!m) return { css: raw, warning: "" };
  const rawCondition = m[5] ?? "";
  const parsed = parseImportCondition(rawCondition);
  if (!parsed) {
    return {
      css: "",
      warning: `CSS @import media condition uncombined (import dropped): ${raw.trim()}`,
    };
  }
  const existing = parsed.media;
  if (existing === "") {
    const urlPart = raw.slice(0, raw.length - 1 - rawCondition.length).trimEnd();
    return { css: `${urlPart} ${formatImportCondition({ ...parsed, media })};`, warning: "" };
  }
  const combined = combineMediaQueries(existing, media);
  if (combined === null) {
    const reason = mediaQueriesDisjoint(existing, media) ? "empty intersection, " : "";
    return {
      css: "",
      warning: `CSS @import media condition uncombined (${reason}import dropped): ${raw.trim()}`,
    };
  }
  if (combined === "") return { css: raw, warning: "" };
  const urlPart = raw.slice(0, raw.length - 1 - rawCondition.length).trimEnd();
  return { css: `${urlPart} ${formatImportCondition({ ...parsed, media: combined })};`, warning: "" };
};

const ruleSelector = (leaf: string): string => {
  const brace = leaf.indexOf("{");
  return brace === -1 ? leaf : leaf.slice(0, brace);
};

// Extracts every :root rule — top-level or nested inside conditional group
// at-rules — into tokensCss, wrapped with its full enclosing condition chain
// (innermost preserved) in source order. Conditioned tokens therefore keep
// their @media/@supports/@layer semantics and cascade order instead of being
// hoisted out of their condition. Blocks left empty by extraction are dropped;
// blocks that did not contain :root are returned byte-identical.
const GROUP_AT_RULE = /^(@(?:media|supports|layer|container|scope|document)\b[^{]*)\{/i;
const extractRootRules = (
  css: string,
  wrappers: string[],
  tokens: string[],
): { css: string; changed: boolean } => {
  const kept: string[] = [];
  let changed = false;
  for (const rule of parseRules(css)) {
    const trimmed = rule.trim();
    const brace = trimmed.indexOf("{");
    if (brace !== -1 && trimmed.endsWith("}")) {
      const selector = trimmed.slice(0, brace).trim();
      if (selector === ":root") {
        let wrapped = trimmed;
        for (let i = wrappers.length - 1; i >= 0; i--) wrapped = `${wrappers[i]} { ${wrapped} }`;
        tokens.push(wrapped);
        changed = true;
        continue;
      }
      const at = GROUP_AT_RULE.exec(trimmed);
      if (at) {
        const prelude = (at[1] ?? "").trim();
        const close = trimmed.lastIndexOf("}");
        const inner = trimmed.slice(at[0].length, close);
        const sub = extractRootRules(inner, [...wrappers, prelude], tokens);
        if (sub.changed) {
          changed = true;
          if (sub.css.trim() !== "") kept.push(`${prelude} { ${sub.css.trim()} }`);
          continue;
        }
      }
    }
    kept.push(rule);
  }
  return { css: kept.join("\n"), changed };
};

// Collects brace-less @layer order statements before the first layer block,
// preserving any enclosing conditional wrapper so nested statements keep their
// condition instead of being hoisted unconditionally.
const scanLayerOrder = (
  css: string,
  wrappers: string[],
  statements: string[],
  state: { blocksSeen: boolean },
): void => {
  if (state.blocksSeen) return;
  for (const rule of parseRules(css)) {
    if (state.blocksSeen) return;
    const t = rule.trim();
    if (t === "") continue;
    if (/^@layer\b/i.test(t)) {
      if (t.includes("{")) {
        state.blocksSeen = true;
        return;
      }
      const wrapped = wrappers.reduceRight((acc, prelude) => `${prelude} { ${acc} }`, t);
      if (!statements.includes(wrapped)) statements.push(wrapped);
      continue;
    }
    const at = GROUP_AT_RULE.exec(t);
    if (at && t.endsWith("}")) {
      const prelude = (at[1] ?? "").trim();
      const close = t.lastIndexOf("}");
      scanLayerOrder(t.slice(at[0].length, close), [...wrappers, prelude], statements, state);
    }
  }
};

const isStylesheetLink = (el: HtmlElementInfo): boolean => {
  if (el.namespace !== HTML_NAMESPACE || el.lowerName !== "link") return false;
  const rel = (attrOf(el, "rel") ?? "").toLowerCase().trim();
  return rel.split(/\s+/).includes("stylesheet");
};

const isStyleElement = (el: HtmlElementInfo): boolean => el.lowerName === "style";

export interface PinnedHeadStyle {
  start: number; // offset within the scanned head markup
  tag: string;
}

// A stylesheet link that stays in emitted head (remote/absolute, media-
// constrained, or disabled) rather than folding into the aggregate stylesheet.
// After inlineLocalStyles has run, every remaining <link rel=stylesheet> in
// head is a kept link (folded local links became <style data-folded>), so
// keptLinksAreBarriers makes even plain local links barriers.
const isCascadeBarrierLink = (el: HtmlElementInfo): boolean => {
  if (!isLocalRef(attrOf(el, "href") ?? "")) return true;
  const media = (attrOf(el, "media") ?? "").trim();
  return (media !== "" && media.toLowerCase() !== "all") || hasAttr(el, "disabled");
};

// Inline <style> blocks that sit before a later cascade-barrier stylesheet
// <link> must stay in the document head: moving their rules to site.css (which
// loads after every kept link) would invert the cascade.
export const pinnedHeadStyles = (headHtml: string, keptLinksAreBarriers = false): PinnedHeadStyle[] => {
  const elements = scanHeadElements(headHtml);
  const links = elements.filter(
    (el) => isStylesheetLink(el) && (keptLinksAreBarriers || isCascadeBarrierLink(el)),
  );
  if (links.length === 0) return [];
  const lastLink = Math.max(...links.map((el) => el.start));
  const pinned: PinnedHeadStyle[] = [];
  for (const el of elements) {
    if (el.namespace !== HTML_NAMESPACE || !isStyleElement(el)) continue;
    if (el.start >= lastLink) break;
    pinned.push({ start: el.start, tag: el.tag });
  }
  return pinned;
};

export function splitStyles(
  html: string,
  classNames: string[] = autoSectionClasses(html),
  keptLinksAreBarriers = false,
): SplitStyles {
  const tokens: string[] = [];
  const imports: string[] = [];
  const hoisted: string[] = [];
  const shared: string[] = [];
  const buckets = new Map<string, string[]>();
  const siteRules: string[] = [];
  const layerStatements: string[] = [];
  const styleWarnings: string[] = [];
  let layerBlocksSeen = false;
  let priorRulesEmitted = false;
  const elements = scanHtmlElements(html, { mode: "document" });
  const headLinkStarts = elements
    .filter((el) => el.inHead && isStylesheetLink(el) && (keptLinksAreBarriers || isCascadeBarrierLink(el)))
    .map((el) => el.start);
  const lastHeadLink = headLinkStarts.length ? Math.max(...headLinkStarts) : -1;
  const pinnedHeadStyleStarts = new Set(
    elements
      .filter((el) => el.inHead && el.namespace === HTML_NAMESPACE && isStyleElement(el) && lastHeadLink !== -1 && el.start < lastHeadLink)
      .map((el) => el.start),
  );

  const addRule = (wrapped: string, selector: string) => {
    const owner = classNames.find((cls) => cls !== "" && mentions(selector, cls));
    if (owner) {
      const bucket = buckets.get(owner) ?? [];
      bucket.push(wrapped);
      buckets.set(owner, bucket);
    } else {
      shared.push(wrapped);
    }
  };

  const styleElements = elements.filter(
    (el) =>
      isStyleElement(el) &&
      (el.namespace === HTML_NAMESPACE || el.node.childNodes.every((child) => !("tagName" in child))),
  );
  for (const el of styleElements) {
    // Pinned head styles are emitted in place (preserving cascade against a
    // later kept <link>), so they do not enter the aggregate stylesheet.
    if (pinnedHeadStyleStarts.has(el.start)) continue;
    const rawMedia = (attrOf(el, "media") ?? "").trim();
    const media =
      rawMedia === "" || rawMedia.toLowerCase() === "all"
        ? ""
        : STYLE_MEDIA_ATTR.test(rawMedia) && mediaQueryBalanced(rawMedia)
          ? rawMedia
          : "";
    let css = stripCssComments(el.body);
    // Layer order statements that precede every layer block establish the
    // cascade order for the extracted tokensCss API view too.
    const layerState: { blocksSeen: boolean } = { blocksSeen: layerBlocksSeen };
    scanLayerOrder(css, [], layerStatements, layerState);
    layerBlocksSeen = layerState.blocksSeen;
    const firstBrace = firstBraceOutsideStrings(css);
    const foundImports = findCssImports(css);
    for (const imp of foundImports) {
      // site.css puts every @import before every rule, so an import in a block
      // that follows earlier rules is hoisted across them too.
      if ((firstBrace !== -1 && imp.start > firstBrace) || priorRulesEmitted) hoisted.push(imp.raw);
      if (media !== "") {
        const appended = appendImportMedia(imp.raw, media);
        imports.push(appended.css);
        if (appended.warning !== "") styleWarnings.push(sanitizeWarning(appended.warning));
      } else {
        imports.push(imp.raw);
      }
    }
    const sourceOrder = removeCssSpans(css, foundImports);
    const sourceRules = parseRules(sourceOrder);
    if (sourceRules.length > 0) priorRulesEmitted = true;
    // Extracted :root rules remain an API view (tokensCss) only; emitted CSS
    // keeps every rule in original source order in one stylesheet so equal-
    // specificity selectors, @layer order statements and anonymous @layer
    // blocks cannot be split or reordered across separate stylesheets.
    const extraction = extractRootRules(sourceOrder, media !== "" ? [`@media ${media}`] : [], tokens);
    const wrapMedia = (rule: string) => {
      const trimmed = rule.trim();
      return media === "" ? trimmed : `@media ${media} { ${trimmed} }`;
    };
    for (const rule of sourceRules) siteRules.push(wrapMedia(rule));
    for (const rule of parseRules(extraction.css)) {
      const trimmed = rule.trim();
      addRule(wrapMedia(rule), ruleSelector(trimmed));
    }
  }

  const headLinks: string[] = [];
  for (const el of elements) {
    if (el.inHead && isStylesheetLink(el) && !headLinks.includes(el.tag)) headLinks.push(el.tag);
  }
  const perSection = new Map<string, string>();
  for (const [cls, bucket] of buckets) perSection.set(cls, bucket.join("\n"));
  const tokenParts =
    tokens.some(containsLayerAtRule) && layerStatements.length > 0 ? [...layerStatements, ...tokens] : tokens;
  return {
    tokensCss: tokenParts.join("\n"),
    headLinks,
    perSection,
    sharedCss: [...imports, shared.join("\n")].filter(Boolean).join("\n"),
    siteCss: [...imports, ...siteRules].filter(Boolean).join("\n").trim(),
    hoistedImports: hoisted,
    warnings: styleWarnings,
  };
}

// Rebuild-shape anim block: a `// captured anim` / `// motion-dna sample`
// comment line anchors one gsap.timeline(...) whose final call is `.from(...);`
// — the same terminating shape the kit emits. The `.from(` args are walked
// with a quote-aware balanced-paren scan, not a `[^;]*` regex: real captions
// carry semicolon-bearing callbacks (`onStart: () => { mark(); }`) and
// function-typed scrollTrigger ends (`end: "function(){ return x; }"`), and a
// semicolon-terminated pattern would silently drop the whole block (no
// component wiring, no page-level fallback).
const TIMELINE_BLOCK_RE = /\/\/ (?:captured anim|motion-dna sample)[^\n]*\n/g;

// Index just past the `;` that terminates the first `.from(...)` at/after
// `from`, or -1 when parens never balance (generator output always ends the
// final call with `;`, so a missing `;` stays a non-block).
const fromCallEnd = (js: string, from: number): number => {
  const open = js.indexOf(".from(", from);
  if (open === -1) return -1;
  let depth = 1;
  let q: string | null = null;
  for (let i = open + 6; i < js.length; i++) {
    const c = js[i];
    if (q !== null) {
      if (c === "\\") i += 1;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'" || c === "`") {
      q = c;
    } else if (c === "(") {
      depth += 1;
    } else if (c === ")") {
      depth -= 1;
      if (depth === 0) return js[i + 1] === ";" ? i + 2 : -1;
    }
  }
  return -1;
};

const collectTimelineBlocks = (js: string): TimelineBlock[] => {
  const blocks: TimelineBlock[] = [];
  for (const m of js.matchAll(TIMELINE_BLOCK_RE)) {
    const end = fromCallEnd(js, m.index + m[0].length);
    if (end === -1) continue;
    const text = js.slice(m.index, end);
    blocks.push({
      className: /\.c-\d+/.exec(text)?.[0].slice(1) ?? "",
      js: text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join("\n"),
    });
  }
  return blocks;
};

// A relative local ref: no scheme, no protocol-relative, no root-absolute
// (forward or Windows backslash), no anchor.
export const isLocalRef = (ref: string): boolean =>
  ref !== "" && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|\\|#)/i.test(ref);

// `</head>` may be absent in hand-built fragments. Fall back to <body> so
// scripts after the body opener are never misclassified as head scripts; with
// neither marker nothing is confidently head.
export const headBounds = (html: string): { start: number; end: number } => {
  // parse5's tokenizer sees the real document head/body tokens, so a
  // `<head>`/`</head>` inside a script/style/template raw body is never structure.
  const tags = scanDocumentTags(html);
  const headStart = tags.headStart;
  const headEnd = tags.headEnd;
  const bodyStart = tags.bodyStart;
  if (!headStart) {
    return { start: 0, end: headEnd ? headEnd.start : bodyStart ? bodyStart.start : 0 };
  }
  if (headEnd) return { start: headStart.end, end: headEnd.start };
  // No </head>: the head ends where the real body starts.
  return { start: headStart.end, end: bodyStart ? bodyStart.start : headStart.end };
};

export function extractScripts(html: string): ExtractedScripts {
  const cdns: string[] = [];
  const externals: ExternalScript[] = [];
  const inline: string[] = [];
  const inlineBlocks: Array<{ js: string; head: boolean }> = [];
  const bodyScripts: BodyScript[] = [];
  for (const el of scanHtmlElements(html, { mode: "document" })) {
    if (el.namespace !== HTML_NAMESPACE || el.lowerName !== "script") continue;
    const tag = el.tag;
    const head = el.inHead;
    const src = attrOf(el, "src") ?? "";
    if (src !== "") {
      const local = isLocalRef(src);
      externals.push({ tag, src, local, head });
      if (!head) bodyScripts.push({ kind: "external", tag, src, local });
      if (CDN_SRC.test(src)) cdns.push(tag);
      continue;
    }
    const type = attrOf(el, "type") ?? "";
    // importmap/ld+json modules are data, not page JS
    if (!JS_SCRIPT_TYPES.has(type.toLowerCase().trim())) {
      if (!head) bodyScripts.push({ kind: "raw", tag, open: el.open, body: el.body });
      continue;
    }
    const js = el.body.trim();
    inline.push(js);
    inlineBlocks.push({ js, head });
    if (!head) bodyScripts.push({ kind: "inline", js });
  }
  const timelineBlocks = inline.flatMap(collectTimelineBlocks);
  return {
    cdns,
    externals,
    inlineJs: inline.join("\n\n"),
    inlineBlocks,
    headInlineJs: inlineBlocks.filter((b) => b.head).map((b) => b.js),
    headExternal: externals.filter((e) => e.head).map((e) => e.tag),
    bodyScripts,
    timelineBlocks,
  };
}

// Head scripts and stylesheet links in source order. Emitters used to regroup
// externals/styles/inline, which reordered a bootstrap inline script that ran
// before an external dependency in the source.
export const collectHeadTags = (html: string, keptLinksAreBarriers = false): HeadTag[] => {
  const elements = scanHtmlElements(html, { mode: "document" }).filter(
    (el) => el.inHead && el.namespace === HTML_NAMESPACE,
  );
  const linkStarts = elements
    .filter((el) => isStylesheetLink(el) && (keptLinksAreBarriers || isCascadeBarrierLink(el)))
    .map((el) => el.start);
  const lastLink = linkStarts.length ? Math.max(...linkStarts) : -1;
  const pinned = new Set(
    elements.filter((el) => isStyleElement(el) && lastLink !== -1 && el.start < lastLink).map((el) => el.start),
  );
  const tags: HeadTag[] = [];
  for (const el of elements) {
    const tag = el.tag;
    if (isStyleElement(el)) {
      if (pinned.has(el.start)) tags.push({ kind: "styleBlock", tag });
      continue;
    }
    if (isStylesheetLink(el)) {
      tags.push({ kind: "style", tag });
      continue;
    }
    if (el.lowerName !== "script") continue;
    if ((attrOf(el, "src") ?? "") !== "") {
      tags.push({ kind: "external", tag, src: attrOf(el, "src") ?? "" });
      continue;
    }
    const type = attrOf(el, "type") ?? "";
    if (!JS_SCRIPT_TYPES.has(type.toLowerCase().trim())) {
      tags.push({ kind: "raw", tag, open: el.open, body: el.body });
      continue;
    }
    tags.push({ kind: "inline", js: el.body.trim() });
  }
  return tags;
};

// Source-set attribute candidate URLs (`srcset`/`imagesrcset`), with positions
// so a rewrite can keep descriptors and separators byte-identical. A data URL
// may contain commas; ordinary URLs end at whitespace or a comma.
export interface SrcsetUrlRef {
  url: string;
  start: number;
  end: number;
}

const parseSrcsetUrls = (value: string): SrcsetUrlRef[] => {
  const urls: SrcsetUrlRef[] = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && /[\s,]/.test(value[i] ?? "")) i += 1;
    if (i >= n) break;
    const start = i;
    const isData = /^data:/i.test(value.slice(i, i + 5));
    while (i < n && !/\s/.test(value[i] ?? "") && (isData || value[i] !== ",")) i += 1;
    if (i === start) {
      i += 1;
      continue;
    }
    const url = value.slice(start, i);
    urls.push({ url, start, end: i });
    // Skip the descriptor (resolution/type/etc.) up to the next top-level comma.
    let depth = 0;
    let quote = "";
    while (i < n) {
      const ch = value[i] ?? "";
      if (quote !== "") {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = "";
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth += 1;
      else if (ch === ")" && depth > 0) depth -= 1;
      else if (ch === "," && depth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return urls;
};

export const rewriteSrcsetUrls = (value: string, rewrite: (url: string) => string): string => {
  let out = "";
  let last = 0;
  for (const candidate of parseSrcsetUrls(value)) {
    const next = rewrite(candidate.url);
    if (next === candidate.url) continue;
    out += value.slice(last, candidate.start) + next;
    last = candidate.end;
  }
  return last === 0 ? value : out + value.slice(last);
};

// Bare string candidates inside CSS image-set()/-webkit-image-set(). url()
// candidates are handled by the existing url() scanners; only top-level quoted
// candidates are returned (type("image/...") descriptors are never paths).
interface CssImageSetString {
  start: number;
  end: number;
  ref: string;
}

const cssImageSetStrings = (css: string): CssImageSetString[] => {
  const out: CssImageSetString[] = [];
  const re = /(?:-webkit-)?image-set\s*\(/gi;
  for (let m = re.exec(css); m; m = re.exec(css)) {
    const open = re.lastIndex;
    let depth = 1;
    let quote = "";
    let i = open;
    for (; i < css.length; i++) {
      const ch = css[i] ?? "";
      if (quote !== "") {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) break;
    const close = i;
    const segments: Array<[number, number]> = [];
    let segStart = open;
    let nested = 0;
    let segQuote = "";
    for (let k = open; k <= close; k++) {
      const ch = k === close ? "," : (css[k] ?? "");
      if (segQuote !== "") {
        if (ch === "\\") k += 1;
        else if (ch === segQuote) segQuote = "";
        continue;
      }
      if (ch === '"' || ch === "'") segQuote = ch;
      else if (ch === "(") nested += 1;
      else if (ch === ")" && nested > 0) nested -= 1;
      else if (ch === "," && nested === 0) {
        segments.push([segStart, k]);
        segStart = k + 1;
      }
    }
    for (const [s, e] of segments) {
      let p = s;
      while (p < e && /\s/.test(css[p] ?? "")) p += 1;
      const q = css[p];
      if (q !== '"' && q !== "'") continue;
      let j = p + 1;
      let ref = "";
      while (j < e && css[j] !== q) {
        if (css[j] === "\\" && j + 1 < e) {
          ref += (css[j] ?? "") + (css[j + 1] ?? "");
          j += 2;
        } else {
          ref += css[j] ?? "";
          j += 1;
        }
      }
      if (j >= e) continue;
      out.push({ start: p + 1, end: j, ref });
    }
    re.lastIndex = close + 1;
  }
  return out;
};

// Local refs in markup (asset-ish tags' src/href/srcset/poster + CSS url() and
// image-set() strings) in document order. Remote URLs, root-absolute paths and
// refs containing ".." never enter the list, so copies can never climb out.
const ASSET_TAG_NAMES = new Set(["link", "script", "img", "image", "source", "video", "audio", "track", "a"]);
const ASSET_TAG_RE = /<([a-zA-Z][^\s/>]*)\b/g;
const META_IMAGE_KEY = /^(?:og:image(?::url)?|twitter:image(?::src)?)$/i;
const ASSET_DATA_SRC_ATTRS = new Set(["src", "data-src", "data-original", "data-lazy-src", "data-image"]);

const ASSET_EXT =
  /\.(?:css|js|mjs|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|wav|m4a|jpg|jpeg|png|webp|avif|gif|svg|pdf|json|wasm|riv)$/i;
const TEXT_ASSET = /\.(?:css|js|mjs)$/i;
const JS_TEXT_ASSET = /\.(?:js|mjs)$/i;
// Vendor bundles are compiled libraries: scanning their string table yields
// thousands of false asset paths. Only first-party page scripts are scanned.
const VENDOR_JS = /(?:\.min\.js$|[\\/](?:vendor|node_modules|lib|libs)[\\/])/i;
const ASSET_ROOT = /^(?:\.{1,2}\/|(?:assets|static|public|vendor|fonts|images|img|audio|video|media|css|js|scripts|files)\/)/i;
const CSS_URL_RE = /url\(\s*["']?([^)"'\s]+)["']?\s*\)/g;
const JS_STRING_RE = /["'`]([^"'`\s]+)["'`]/g;

// Query/hash tails are runtime-only: filesystem lookup and extension checks
// use the path portion while labels/runtime URLs keep the original ref.
const refPathPart = (ref: string): string => ref.split(/[?#]/)[0] ?? "";

const isAssetRef = (ref: string): boolean => {
  const path = refPathPart(ref);
  return ASSET_EXT.test(path) || path.replace(/^\.\//, "").startsWith("assets/");
};

const collectAssetRefs = (html: string): string[] => {
  const seen = new Set<string>();
  const refs: string[] = [];
  const push = (ref: string | undefined): void => {
    if (!ref) return;
    const path = refPathPart(ref);
    if (!path || path.includes("..") || !isLocalRef(path) || !isAssetRef(ref)) return;
    const key = ref.replace(/^\.\//, "");
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  const events: Array<{ at: number; order: number; ref: string }> = [];
  let order = 0;
  const add = (at: number, ref: string | undefined) => {
    if (ref) events.push({ at, order: order++, ref });
  };
  for (const m of html.matchAll(ASSET_TAG_RE)) {
    const at = m.index ?? 0;
    const gt = tagEnd(html, at);
    if (gt === -1) continue;
    const tagText = html.slice(at, gt + 1);
    const tag = /^<([a-zA-Z][^\s/>]*)/.exec(tagText)?.[1]?.toLowerCase() ?? "";
    const attrs = scanTagAttrs(tagText);
    if (tag === "meta") {
      // Social cards are the only meta values that are assets; keys are allowlisted.
      if (META_IMAGE_KEY.test(attrs.find(([name]) => name === "property" || name === "name")?.[1] ?? "")) {
        add(at, attrs.find(([name]) => name === "content")?.[1]);
      }
      continue;
    }
    for (const [name, value] of attrs) {
      if (ASSET_DATA_SRC_ATTRS.has(name)) add(at, value);
      else if (name === "href" && ASSET_TAG_NAMES.has(tag)) add(at, value);
      else if ((name === "srcset" && (tag === "img" || tag === "source")) || name === "data-srcset") {
        for (const candidate of parseSrcsetUrls(value)) add(at, candidate.url);
      } else if ((name === "poster" && tag === "video") || name === "data-poster") add(at, value);
      else if (name === "imagesrcset" && tag === "link") {
        for (const candidate of parseSrcsetUrls(value)) add(at, candidate.url);
      }
    }
  }
  for (const m of html.matchAll(CSS_URL_RE)) add(m.index ?? 0, m[1]);
  for (const s of cssImageSetStrings(html)) add(s.start, s.ref);
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  for (const ev of events) push(ev.ref);
  return refs;
};

// Dependencies of a copied css/js file (fonts, audio, images). Local refs with
// a file extension are followed; `..` and extensionless path-like refs are
// returned as rejected so the caller can surface them instead of 404ing.
// In JS, a bare `"cover.jpg"` is usually a runtime label, so require a path
// separator there (css url()/image-set() refs stay unrestricted).
interface TextAssetRefs {
  refs: string[];
  rejected: string[];
}

export const collectTextAssetRefs = (text: string, js: boolean): TextAssetRefs => {
  const refs: string[] = [];
  const rejected: string[] = [];
  const consider = (ref: string | undefined): void => {
    if (!ref) return;
    const path = refPathPart(ref);
    if (!path || !isLocalRef(path)) return;
    if (/^%23/i.test(ref)) return; // url(%23id) nested inside a css data URI
    if (/[<>{}()\s]/.test(ref)) return; // markup/template fragments are not paths
    if (js && !path.includes("/")) return;
    if (path.includes("..") || !ASSET_EXT.test(path)) {
      // css url() is always a dependency; in JS only path-like strings warn,
      // so labels like "Europe/Warsaw" stay silent.
      if (!js || path.includes("..") || ASSET_ROOT.test(ref)) rejected.push(ref);
      return;
    }
    refs.push(ref);
  };
  if (js) {
    for (const m of text.matchAll(JS_STRING_RE)) consider(m[1]);
    // Quoted JS strings that contain spaces may still carry a srcset list or a
    // CSS image-set()/url() fragment; scan those for path-like asset refs.
    for (const m of text.matchAll(/"([^"\r\n]*\s[^"\r\n]*)"|'([^'\r\n]*\s[^'\r\n]*)'|`([^`\r\n]*\s[^`\r\n]*)`/g)) {
      const value = m[1] ?? m[2] ?? m[3] ?? "";
      if (value.includes("image-set")) {
        for (const s of cssImageSetStrings(value)) consider(s.ref);
        for (const u of value.matchAll(CSS_URL_RE)) consider(u[1]);
      } else if (value.includes("url(")) {
        for (const u of value.matchAll(CSS_URL_RE)) consider(u[1]);
      } else {
        for (const c of parseSrcsetUrls(value)) consider(c.url);
      }
    }
    return { refs, rejected };
  }
  const events: Array<{ at: number; order: number; ref: string }> = [];
  let order = 0;
  for (const m of text.matchAll(CSS_URL_RE)) events.push({ at: m.index ?? 0, order: order++, ref: m[1] ?? "" });
  for (const s of cssImageSetStrings(text)) events.push({ at: s.start, order: order++, ref: s.ref });
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  for (const ev of events) consider(ev.ref);
  return { refs, rejected };
};

// Asset paths that only exist inside inline page JS (e.g. new Audio("assets/…")).
export const collectInlineScriptAssetRefs = (html: string): TextAssetRefs => {
  const refs: string[] = [];
  const rejected: string[] = [];
  for (const el of scanHtmlElements(html, { mode: "document" })) {
    if (el.namespace !== HTML_NAMESPACE || el.lowerName !== "script") continue;
    if ((attrOf(el, "src") ?? "") !== "") continue;
    if (!JS_SCRIPT_TYPES.has((attrOf(el, "type") ?? "").toLowerCase().trim())) continue;
    const found = collectTextAssetRefs(el.body, true);
    refs.push(...found.refs);
    rejected.push(...found.rejected);
  }
  return { refs, rejected };
};

export interface CopyAssetsResult {
  copied: string[];
  missing: string[];
}

// Canonical containment: a discovered source or a destination is only usable
// when its real path (symlinks/junctions resolved) stays under the canonical
// root. Logical `resolve()` alone is not enough — a link inside the tree can
// point anywhere.
const within = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

// Canonical form of a path whose tail may not exist yet: the deepest existing
// ancestor is realpath-resolved and the missing components are re-appended.
// Every existing symlink/junction along the way is therefore honored.
const canonicalPath = async (p: string): Promise<string> => {
  const abs = resolve(p);
  const tail: string[] = [];
  let probe = abs;
  for (;;) {
    try {
      const real = await realpath(probe);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return abs;
      tail.push(basename(probe));
      probe = parent;
    }
  }
};

// Source read guard: the file must exist and resolve inside the canonical root.
const readContained = async (root: string, file: string): Promise<string | null> => {
  try {
    const real = await realpath(file);
    if (!within(root, real)) return null;
    return await readFile(real, "utf8");
  } catch {
    return null;
  }
};

// Destination guard: the canonical destination must stay inside the canonical
// output root, and an existing final entry must not be a link — a broken
// symlink would otherwise let the write land outside while canonicalPath()
// cannot resolve it.
const containedOutput = async (root: string, dest: string): Promise<string | null> => {
  if (!within(root, await canonicalPath(dest))) return null;
  try {
    if ((await lstat(dest)).isSymbolicLink()) return null;
  } catch {
    // final entry does not exist yet: the contained parent decides
  }
  return dest;
};

// Copies every local ref into <outDir>/<into>/<ref path>, preserving the
// source's relative shape (assets/css/js keep resolving next to their page).
// Copied css/js files are scanned for their own local deps (fonts, audio,
// images), so a stylesheet or app script cannot 404 its children. A missing
// source is a warning (missing[]), never a hard failure.
export async function copyAssets(html: string, srcDir: string, outDir: string, opts: { into?: string; skip?: string[] } = {}): Promise<CopyAssetsResult> {
  const baseOut = resolve(outDir);
  const root = join(baseOut, opts.into ?? "");
  const srcRoot = resolve(srcDir);
  const srcRootReal = await canonicalPath(srcRoot);
  // Containment is against the caller's outDir, not `into`: a junction at
  // out/public must not become the effective root for astro/next.
  const outRootReal = await canonicalPath(baseOut);
  const skip = new Set(opts.skip ?? []);
  const copied: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const missingSeen = new Set<string>();
  const addMissing = (ref: string) => {
    if (missingSeen.has(ref)) return;
    missingSeen.add(ref);
    missing.push(ref);
  };
  const inlineRefs = collectInlineScriptAssetRefs(html);
  inlineRefs.rejected.forEach(addMissing);
  const seed = [...collectAssetRefs(html), ...inlineRefs.refs];
  const jobs = seed.map((ref) => {
    const path = refPathPart(ref);
    return {
      from: resolve(srcRoot, path),
      to: join(root, path.replace(/^\.\//, "")),
      label: ref,
    };
  });
  while (jobs.length > 0) {
    const job = jobs.shift()!;
    const dest = await containedOutput(outRootReal, job.to);
    const logicalFrom = job.from;
    let from: string;
    try {
      from = await realpath(job.from);
    } catch {
      addMissing(job.label);
      continue;
    }
    // Escape via a symlink/junction in either direction is a missing asset,
    // never a read or write outside the two roots.
    if (dest === null || !within(srcRootReal, from)) {
      addMissing(job.label);
      continue;
    }
    if (seen.has(dest)) continue;
    seen.add(dest);
    // skip: the file moves to its own project folder later; still scan it for
    // dependencies so those keep resolving from their original page-relative base.
    if (!skip.has(job.label)) {
      try {
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(from, dest);
        copied.push(job.label);
      } catch {
        addMissing(job.label);
        continue;
      }
    }
    if (!TEXT_ASSET.test(from)) continue;
    if (JS_TEXT_ASSET.test(from) && VENDOR_JS.test(from)) continue;
    try {
      const text = await readFile(from, "utf8");
      const isJs = JS_TEXT_ASSET.test(from);
      const found = collectTextAssetRefs(text, isJs);
      found.rejected.forEach(addMissing);
      for (const ref of found.refs) {
        const path = refPathPart(ref);
        const relPath = path.replace(/^\.\//, "");
        const scriptFrom = resolve(dirname(logicalFrom), path);
        let nextFrom = scriptFrom;
        let nextTo = join(dirname(job.to), relPath);
        if (isJs) {
          // JS string URLs are often document-relative (wasm loaders like
          // "vendor/rive/rive.wasm"); fall back to the page root when the
          // script-relative file does not exist.
          let scriptExists = false;
          try {
            scriptExists = within(srcRootReal, await realpath(scriptFrom));
          } catch {
            scriptExists = false;
          }
          if (!scriptExists) {
            nextFrom = resolve(srcRoot, path);
            nextTo = join(root, relPath);
          }
        }
        jobs.push({ from: nextFrom, to: nextTo, label: ref });
      }
    } catch {
      // unreadable text asset: the copy itself already succeeded
    }
  }
  return { copied, missing };
}

const bodyInner = (html: string): string => {
  const { start, end } = bodyBounds(html);
  return html.slice(start, end);
};

// All JS in document order, including scripts that sat inside a section. The
// rehost loader runs this exact sequence; inline bodies keep their slots.
const collectScriptEntries = (html: string): Array<LoaderScript & { head: boolean }> => {
  const scripts: Array<LoaderScript & { head: boolean }> = [];
  for (const el of scanHtmlElements(html, { mode: "document" })) {
    if (el.namespace !== HTML_NAMESPACE || el.lowerName !== "script") continue;
    const head = el.inHead;
    const src = attrOf(el, "src") ?? "";
    const type = (attrOf(el, "type") ?? "").toLowerCase().trim();
    if (src !== "") {
      scripts.push({
        kind: "external",
        src,
        local: isLocalRef(src),
        tag: el.tag,
        type,
        head,
      });
      continue;
    }
    if (!JS_SCRIPT_TYPES.has(type)) continue;
    const js = el.body.trim();
    if (js !== "") {
      const attrs = el.open.replace(/^<script\b/i, "").replace(/\/?>$/i, "").trim();
      scripts.push({ kind: "inline", js, type, attrs, head });
    }
  }
  return scripts;
};

const isDataScript = (el: HtmlElementInfo): boolean =>
  el.lowerName === "script" && (attrOf(el, "src") ?? "") === "" && !JS_SCRIPT_TYPES.has((attrOf(el, "type") ?? "").toLowerCase().trim());

// Section components never carry style tags or executable scripts: JS goes to
// the one loader, CSS to tokens/site. Inline non-JS data scripts (JSON-LD,
// importmap) are metadata and stay in their section markup.
const stripSectionAssets = (html: string): string =>
  removeHtmlRanges(
    html,
    scanHtmlElements(html)
      .filter((el) => isStyleElement(el) || (el.lowerName === "script" && !isDataScript(el)))
      .map((el) => ({ start: el.start, end: el.end })),
  );

// The shell keeps non-JS data scripts (ld+json/importmap) because they are
// document metadata; executable/page scripts all move to the loader.
const stripShellAssets = (html: string): string =>
  removeHtmlRanges(
    html,
    scanHtmlElements(html, { mode: "document" })
      .filter((el) => isStyleElement(el) || (el.lowerName === "script" && !isDataScript(el)))
      .map((el) => ({ start: el.start, end: el.end })),
  );

// `--authored` keeps the page's third-party animation libraries (known
// basenames on local paths or allowlisted npm CDNs, plus npm-CDN package
// segments) and head inline boot scripts; other external scripts and body
// inline scripts are dropped. Scheme/local validation runs first so opaque
// data:/blob:/javascript:, protocol-relative, and arbitrary attacker-host URLs
// can never pass by naming their file gsap.min.js.
// Basename covers gsap.min.js / three.module.js; the package form covers CDNs
// whose file is generic (split-type@x/umd/index.min.js).
const MOTION_LIB_NAME = "(?:gsap|scrolltrigger|lenis|split-?type|circletype|lottie|three)";
const MOTION_LIB_BASENAME = new RegExp(`^${MOTION_LIB_NAME}(?:[.@_-][\\w.-]*)?\\.m?js$`, "i");
const MOTION_LIB_PACKAGE = new RegExp(`(?:^|/)${MOTION_LIB_NAME}@[^/]+(?:/|$)`, "i");
const MOTION_LIB_PACKAGE_NAME = new RegExp(`^${MOTION_LIB_NAME}(?:[.@_-][\\w.-]*)?$`, "i");
const MOTION_CDN_HOSTS = new Set([
  "cdn.jsdelivr.net",
  "fastly.jsdelivr.net",
  "gcore.jsdelivr.net",
  "unpkg.com",
  "cdnjs.cloudflare.com",
  "esm.sh",
  "cdn.skypack.dev",
]);
const motionPackageName = (segment: string): string => {
  if (segment.startsWith("@") || segment.includes("..")) return "";
  return (segment.split("@")[0] ?? "").toLowerCase();
};
const isMotionCdnPath = (host: string, pathname: string): boolean => {
  const segs = pathname.split("/").filter((seg) => seg !== "");
  if (host.endsWith("jsdelivr.net")) {
    return segs[0] === "npm" && segs.length >= 2 && MOTION_LIB_PACKAGE_NAME.test(motionPackageName(segs[1] ?? ""));
  }
  if (host === "cdnjs.cloudflare.com") {
    return segs[0] === "ajax" && segs[1] === "libs" && segs.length >= 3 && MOTION_LIB_PACKAGE_NAME.test(motionPackageName(segs[2] ?? ""));
  }
  return segs.length >= 1 && MOTION_LIB_PACKAGE_NAME.test(motionPackageName(segs[0] ?? ""));
};

export const isMotionLibraryScript = (src: string): boolean => {
  // The raw tag attribute can carry HTML entities or C0 controls that the
  // browser decodes before resolving `src`; decode and apply WHATWG URL
  // preprocessing before any scheme/allowlist decision.
  let decoded = "";
  try {
    decoded = decodeHTMLAttribute(String(src ?? ""));
  } catch {
    decoded = String(src ?? "");
  }
  const normalized = decoded
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
    .replace(/[\t\n\r]/g, "");
  if (normalized === "") return false;
  // Remaining C0 controls / DEL are never valid in a kept library URL and
  // some URL parsers silently strip them, so reject instead of normalizing.
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return false;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    let url: URL;
    try {
      url = new URL(normalized);
    } catch {
      return false;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username !== "" || url.password !== "" || url.port !== "") return false;
    const host = url.hostname.toLowerCase();
    if (!MOTION_CDN_HOSTS.has(host) || !isMotionCdnPath(host, url.pathname)) return false;
    path = url.pathname;
  } else {
    path = (normalized.split(/[?#]/)[0] ?? "").replace(/\\/g, "/");
    if (path.startsWith("//")) return false;
  }
  const base = path.slice(path.lastIndexOf("/") + 1);
  return MOTION_LIB_BASENAME.test(base) || MOTION_LIB_PACKAGE.test(path);
};

export const keepAuthoredExternalScript = (src: string): boolean => isMotionLibraryScript(src);

export const keepAuthoredBodyScript = (
  entry: { kind: "external"; src: string } | { kind: "inline" },
): boolean => entry.kind === "external" && keepAuthoredExternalScript(entry.src);

export const keepAuthoredHeadScript = (entry: LoaderScript): boolean =>
  entry.kind === "inline" || keepAuthoredExternalScript(entry.src);

// Parse5-decoded attrs captured on the HeadTag are authoritative; legacy/
// hand-built tags without the field fail closed (empty). Never regex-scan raw
// tags (a ` src=` inside an earlier attribute value would fool it).
const headTagSrc = (tag: Extract<HeadTag, { kind: "external" }>): string =>
  typeof tag.src === "string" ? tag.src : "";

export const keepAuthoredHeadTag = (tag: HeadTag): boolean =>
  tag.kind !== "external" || keepAuthoredExternalScript(headTagSrc(tag));

export const stripExecutableScripts = (html: string): string =>
  removeHtmlRanges(
    html,
    scanHtmlElements(html)
      .filter((el) => {
        if (el.lowerName !== "script") return false;
        const src = attrOf(el, "src") ?? "";
        if (src === "") {
          // body inline JS is site logic; data scripts (ld+json/importmap) are metadata
          return !isDataScript(el);
        }
        return !keepAuthoredExternalScript(src);
      })
      .map((el) => ({ start: el.start, end: el.end })),
  );

const HEAD_LOGIC = /gsap\.|ScrollTrigger|new\s+Lenis|addEventListener\(/;
const MAX_SAFE_HEAD_INLINE = 2048;

// One warning per dropped/external src plus one when a kept head inline script
// looks like page logic (pre-paint boot is kept regardless).
export const authoredScriptWarnings = (split: Split): string[] => {
  const warnings: string[] = [];
  const externals = split.rehost
    ? [...split.rehost.headScripts, ...split.rehost.scripts].flatMap((s) => (s.kind === "external" ? [s.src] : []))
    : [
        ...split.headTags.flatMap((t) => (t.kind === "external" ? [headTagSrc(t)] : [])),
        ...split.scripts.bodyScripts.flatMap((b) => (b.kind === "external" ? [b.src] : [])),
      ];
  const seen = new Set<string>();
  for (const src of externals) {
    if (src === "" || seen.has(src) || keepAuthoredExternalScript(src)) continue;
    seen.add(src);
    warnings.push(`authored: dropped external script ${src} (not a known animation library)`);
  }
  const headInline = split.rehost
    ? split.rehost.headScripts.flatMap((s) => (s.kind === "inline" ? [s.js] : []))
    : split.headTags.flatMap((t) => (t.kind === "inline" ? [t.js] : []));
  if (headInline.some((js) => Buffer.byteLength(js, "utf8") > MAX_SAFE_HEAD_INLINE || HEAD_LOGIC.test(js))) {
    warnings.push("kept head inline script that may be site logic — verify");
  }
  return warnings.map(sanitizeWarning);
};

interface RehostContainer {
  start: number; // inner start in the document
  end: number; // inner end in the document
  label: string;
}

const mainContainer = (html: string): RehostContainer | null => {
  const open = /<main\b[^>]*>/i.exec(html);
  if (!open) return null;
  const gt = tagEnd(html, open.index);
  if (gt === -1) return null;
  const close = findClose(html, gt + 1, "main");
  if (close === -1) return null;
  const id = attr(open[0], "id");
  return { start: gt + 1, end: close, label: `main${id ? `#${id}` : ""}` };
};

const roleMainContainer = (html: string): RehostContainer | null => {
  const open = /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\brole\s*=\s*(?:"main"|'main'|main)(?=[\s/>])[^>]*>/i.exec(html);
  if (!open) return null;
  const tag = (open[1] ?? "").toLowerCase();
  const gt = tagEnd(html, open.index);
  if (gt === -1) return null;
  const close = findClose(html, gt + 1, tag);
  if (close === -1) return null;
  const id = attr(open[0], "id");
  return { start: gt + 1, end: close, label: `${tag}${id ? `#${id}` : ""}` };
};

// No semantic main: a single body-level wrapper is the container only when its
// own element children prove a multi-band page (>=2 id-bearing children).
const wrapperContainer = (html: string): RehostContainer | null => {
  const bodyOpen = /<body\b[^>]*>/i.exec(html);
  const offset = bodyOpen ? bodyOpen.index + bodyOpen[0].length : 0;
  const bodyEnd = /<\/body\s*>/i.exec(html)?.index ?? html.length;
  const roots = walkSpans(html.slice(offset, bodyEnd)).filter((r) => r.tag !== "script" && r.tag !== "style");
  if (roots.length !== 1) return null;
  const root = roots[0];
  if (!root || root.tag === "script") return null;
  const kids = walkSpans(root.innerHtml).filter((k) => k.id !== "");
  if (kids.length < 2) return null;
  return {
    start: offset + root.start + root.startTag.length,
    end: offset + root.start + root.startTag.length + root.innerHtml.length,
    label: `${root.tag}${root.id ? `#${root.id}` : ""}`,
  };
};

/**
 * Native generic split: shell (whole document, section nodes replaced by
 * `<SectionNN />` markers) + sections + one ordered script list. Returns null
 * when no content container can be proven, so the caller keeps the legacy
 * generic path (no silent rewrite).
 */
export function splitRehost(html: string): RehostSplit | null {
  const container = mainContainer(html) ?? roleMainContainer(html) ?? wrapperContainer(html);
  if (!container) return null;
  const inner = html.slice(container.start, container.end);
  const children = walkSpans(inner);
  const chosen = children.filter((c) => c.id !== "" || c.tag === "section");
  if (chosen.length === 0) return null;

  const sections: RebuildSection[] = chosen.map((c) => {
    const innerHtml = stripSectionAssets(c.innerHtml);
    return {
      tag: c.tag,
      id: c.id,
      className: c.className,
      startTag: c.startTag,
      innerHtml,
      closeTag: c.closeTag,
      text: c.startTag + innerHtml + c.closeTag,
    };
  });

  // Replace back-to-front so earlier offsets stay valid; markers are the exact
  // component names both astro and JSX resolve (vite swaps the HTML back in).
  let rehosted = inner;
  for (let i = chosen.length - 1; i >= 0; i--) {
    const node = chosen[i];
    if (!node) continue;
    rehosted = rehosted.slice(0, node.start) + `<${nn(i)} />` + rehosted.slice(node.end);
  }
  const shell = stripShellAssets(html.slice(0, container.start) + rehosted + html.slice(container.end));

  const entries = collectScriptEntries(html);
  const stripHead = ({ head: _head, ...entry }: LoaderScript & { head: boolean }): LoaderScript => entry;
  const { start: headStart, end: headEnd } = headBounds(html);
  return {
    shell,
    container: container.label,
    sections,
    headHtml: headEnd > headStart ? html.slice(headStart, headEnd) : "",
    headScripts: entries.filter((s) => s.head).map(stripHead),
    scripts: entries.filter((s) => !s.head).map(stripHead),
  };
}

// Offset-safe body inner bounds for emitters that need the body only; parse5
// gives the real document body start/end (raw bodies, comments and attribute
// decoys cannot shift it).
export const bodyBounds = (html: string): { start: number; end: number } => {
  const tags = scanDocumentTags(html);
  if (!tags.bodyStart) return { start: 0, end: html.length };
  const end =
    tags.bodyEnd && tags.bodyEnd.start >= tags.bodyStart.end
      ? tags.bodyEnd.start
      : html.length;
  return { start: tags.bodyStart.end, end };
};

// Document-level attributes that survive conversion. The allowlist is the
// contract: arbitrary HTML attributes are not a feature, and executable ones
// (on*, javascript:/expression() in a style) never cross.
const DOCUMENT_ATTRS = {
  html: /^(?:lang|dir|class|id|style|data-[a-z0-9_.:-]+)$/,
  body: /^(?:lang|dir|class|id|style|data-[a-z0-9_.:-]+|aria-[a-z-]+)$/,
};
const EXECUTABLE_STYLE = /expression\s*\(|javascript:/i;

export interface DocumentAttrs {
  html: Array<[string, string]>;
  body: Array<[string, string]>;
}

// Quote-aware scan of one opening tag's attributes; the first duplicate wins,
// matching a browser's duplicate-attribute rule.
const scanTagAttrs = (openTag: string): Array<[string, string]> => {
  const out: Array<[string, string]> = [];
  const end = tagEnd(openTag, 0);
  if (end === -1) return out;
  const at = (i: number): string => openTag[i] ?? "";
  let i = 1;
  while (i < end && !/[\s/>]/.test(at(i))) i += 1;
  while (i < end) {
    while (i < end && (/[\s/]/.test(at(i)) || at(i) === ">")) i += 1;
    let name = "";
    while (i < end && !/[\s=>]/.test(at(i))) {
      name += at(i);
      i += 1;
    }
    if (name === "") {
      i += 1;
      continue;
    }
    while (i < end && /\s/.test(at(i))) i += 1;
    let value = "";
    if (at(i) === "=") {
      i += 1;
      while (i < end && /\s/.test(at(i))) i += 1;
      const quote = at(i);
      if (quote === '"' || quote === "'") {
        i += 1;
        while (i < end && at(i) !== quote) {
          value += at(i);
          i += 1;
        }
        i += 1;
      } else {
        while (i < end && !/[\s>]/.test(at(i))) {
          value += at(i);
          i += 1;
        }
      }
    }
    out.push([name.toLowerCase(), value]);
  }
  return out;
};

// Opening <html>/<body> tag source, located by parse5's document tree so
// comments, raw-text bodies, templates and attribute decoys never fake it.
const documentOpenSource = (html: string, tag: "html" | "body"): string => {
  const tags = scanDocumentTags(html);
  const location = tag === "html" ? tags.htmlStart : tags.bodyStart;
  return location ? html.slice(location.start, location.end) : "";
};

export function readDocumentAttrs(html: string): DocumentAttrs {
  const pick = (tag: "html" | "body"): Array<[string, string]> => {
    const allowed = DOCUMENT_ATTRS[tag];
    const out: Array<[string, string]> = [];
    const seen = new Set<string>();
    for (const [name, value] of scanTagAttrs(documentOpenSource(html, tag))) {
      if (!allowed.test(name) || seen.has(name)) continue;
      // Browser-equivalent decode (literal CR/CRLF is LF first) so a named
      // reference like `javascript&colon;` is caught, not just numeric ones.
      if (name === "style" && EXECUTABLE_STYLE.test(stripCssComments(decodeHTMLAttribute(value.replace(/\r\n?/g, "\n"))))) continue;
      seen.add(name);
      out.push([name, value]);
    }
    return out;
  };
  return { html: pick("html"), body: pick("body") };
}

// Captured values already carry their entity encoding; only the quote/angle
// characters that would end the attribute or tag need escaping.
export const escapeDocumentAttr = (value: string): string =>
  value.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Opening tag for the HTML-source targets (vite/astro). An absent html lang
// keeps the emitters' existing en fallback; an explicit one wins.
const documentOpenTag = (html: string, tag: "html" | "body"): string => {
  const pairs = readDocumentAttrs(html)[tag];
  if (tag === "html" && !pairs.some(([name]) => name === "lang")) pairs.unshift(["lang", "en"]);
  return `<${tag}${pairs.map(([name, value]) => ` ${name}="${escapeDocumentAttr(value)}"`).join("")}>`;
};

// Fallback when the section model cannot cover the body: h1/p-only pages have
// no container root, and text between roots has no home. One synthetic root
// carries the whole body so no target can silently drop content.
const fullBodySection = (body: string): RebuildSection => ({
  tag: "div",
  id: "",
  className: "",
  startTag: "<div>",
  innerHtml: body,
  closeTag: "</div>",
  text: `<div>${body}</div>`,
});

// Body markup that no chosen root owns. Scripts/styles/comments are separate
// channels (head/body scripts and splitStyles), so they do not count as
// leftover content; a body-level <link> does, because only head links are
// extracted.
const residualBodyContent = (body: string, chosen: RebuildSection[]): string => {
  let rest = body;
  for (const s of chosen) {
    const at = rest.indexOf(s.text);
    if (at !== -1) rest = rest.slice(0, at) + rest.slice(at + s.text.length);
  }
  return removeHtmlRanges(
    rest,
    scanHtmlElements(rest)
      .filter((el) => el.lowerName === "script" || isStyleElement(el))
      .map((el) => ({ start: el.start, end: el.end })),
  )
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
};

export const FULL_BODY_WARNING =
  "body content outside recognised section roots; emitted as a single full-body block";

export function splitBuild(
  html: string,
  options: { keptLinksAreBarriers?: boolean } = {},
): Split {
  const keptLinksAreBarriers = options.keptLinksAreBarriers === true;
  const parsed = parseRebuildSections(html);
  const bodyRange = bodyBounds(html);
  const body = html.slice(bodyRange.start, bodyRange.end);
  const parsedRoots = parsed.sections ?? [];
  // Generic pages with a proven content container split natively before the
  // residual-content check: chrome outside main (skip links, dialogs) is shell,
  // not leftovers that force a full-body block.
  const rehost = parsed.detected === "generic" ? splitRehost(html) : null;
  const fallback = rehost === null && (parsedRoots.length === 0 || residualBodyContent(body, parsedRoots) !== "");
  const sections: ParsedSections = rehost
    ? { sections: rehost.sections, detected: "generic" }
    : fallback
      ? { sections: [fullBodySection(body)], detected: "generic" }
      : parsed;
  const scripts = extractScripts(html);
  // Scripts inside a section root stay in that markup; only loose body
  // scripts are re-emitted at page level (dedupe law: never execute twice).
  // Rehost moves every script to the one loader, so no body tags remain here.
  // Containment is by source range, not substring: identical loose scripts
  // must not be mistaken for a section copy.
  const roots = sections.sections ?? [];
  const sectionRanges = rehost
    ? []
    : fallback
      ? [{ start: bodyRange.start, end: bodyRange.end }]
      : roots.map((s) => {
          const span = s as WalkedSection;
          return { start: bodyRange.start + span.start, end: bodyRange.start + span.end };
        });
  const bodyScriptElements = scanHtmlElements(html, { mode: "document" }).filter(
    (el) => el.namespace === HTML_NAMESPACE && el.lowerName === "script" && !el.inHead,
  );
  scripts.bodyScripts = rehost
    ? []
    : scripts.bodyScripts.filter((_, index) => {
        const el = bodyScriptElements[index];
        return !el || !sectionRanges.some((range) => el.start >= range.start && el.end <= range.end);
      });
  const styles = splitStyles(
    html,
    fallback ? [] : parsedRoots.map((s) => s.className),
    keptLinksAreBarriers,
  );
  const warnings = fallback ? [FULL_BODY_WARNING] : [];
  if (styles.hoistedImports.length > 0) {
    warnings.push(
      sanitizeWarning(
        `${styles.hoistedImports.length} late CSS @import rule(s) hoisted to the top of site.css: ${styles.hoistedImports
          .map((raw) => raw.trim())
          .join(" ")}`,
      ),
    );
  }
  warnings.push(...(styles.warnings ?? []).map(sanitizeWarning));
  return {
    html,
    sections,
    styles,
    scripts,
    headTags: collectHeadTags(html, keptLinksAreBarriers),
    warnings,
    assetRefs: collectAssetRefs(html),
    rehost,
    ...(fallback ? { fullBodyFallback: true } : {}),
    ...(keptLinksAreBarriers ? { keptLinksAreBarriers: true } : {}),
  };
}

export interface BuildProjectArgs {
  html: string;
  target: "vite" | "astro" | "next";
  out: string;
  name?: string;
  motion?: string; // analyze_scroll_map census JSON path
  authored?: boolean; // drop legacy page scripts and wire the motion skeletons
}

export const BUILD_ARGS_USAGE =
  "usage: awwwards-build-project <html> --target vite|astro|next --out <dir> [--name pkg] [--motion census.json] [--authored]";

// Pure arg model for the (Task-3) bin: parse here, map exit codes there.
export function parseBuildArgs(argv: string[]): BuildProjectArgs | { error: string } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const inline = /^(--target|--out|--name|--motion)=(.*)$/.exec(argv[i]);
    if (inline) {
      flags.set((inline[1] ?? "").slice(2), inline[2] ?? "");
      continue;
    }
    if (argv[i] === "--authored") {
      flags.set("authored", "1");
      continue;
    }
    if (argv[i] === "--target" || argv[i] === "--out" || argv[i] === "--name" || argv[i] === "--motion") {
      if (i + 1 >= argv.length) return { error: BUILD_ARGS_USAGE };
      flags.set(argv[i].slice(2), argv[i + 1] ?? "");
      i += 1;
      continue;
    }
    positional.push(argv[i]);
  }
  const target = flags.get("target");
  const out = flags.get("out");
  if (positional.length !== 1 || !target || !out) return { error: BUILD_ARGS_USAGE };
  if (target !== "vite" && target !== "astro" && target !== "next") return { error: BUILD_ARGS_USAGE };
  const name = flags.get("name");
  const motion = flags.get("motion");
  if (flags.has("motion") && !motion) return { error: BUILD_ARGS_USAGE };
  return {
    html: positional[0] ?? "",
    target,
    out,
    ...(name ? { name } : {}),
    ...(motion ? { motion } : {}),
    ...(flags.get("authored") === "1" ? { authored: true } : {}),
  };
}

export const packageName = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "") || "rebuild-site";

const indent = (text: string, n: number): string =>
  text
    .split("\n")
    .map((l) => (l ? " ".repeat(n) + l : l))
    .join("\n");

// Resolves a css url() / image-set() string reference against the file's own
// directory so the extracted stylesheet can live in src/styles/. `..` that
// would escape the project root is left untouched (copyAssets already warns).
const CSS_URL_ALL_RE = /url\(\s*(["']?)([^)"']+)\1\s*\)/g;

const rebaseRef = (clean: string, fromDir: string, base: string): string | null => {
  if (!isLocalRef(clean) || /[\s()]/.test(clean)) return null;
  const cut = clean.search(/[?#]/);
  const path = cut === -1 ? clean : clean.slice(0, cut);
  const tail = cut === -1 ? "" : clean.slice(cut);
  if (!ASSET_EXT.test(path)) return null;
  const parts: string[] = [];
  for (const part of `${fromDir}/${path}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const resolved = parts.join("/");
  return resolved === "" ? null : `${base}${resolved}${tail}`;
};

const rebaseCssUrls = (css: string, fromDir: string, base: string): string => {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const m of css.matchAll(CSS_URL_ALL_RE)) {
    const full = m[0];
    const quote = m[1] ?? "";
    const ref = m[2] ?? "";
    const resolved = rebaseRef(ref.trim(), fromDir, base);
    if (resolved === null) continue;
    edits.push({ start: m.index ?? 0, end: (m.index ?? 0) + full.length, text: `url(${quote}${resolved}${quote})` });
  }
  for (const s of cssImageSetStrings(css)) {
    const resolved = rebaseRef(s.ref.trim(), fromDir, base);
    if (resolved === null) continue;
    edits.push({ start: s.start, end: s.end, text: resolved });
  }
  if (edits.length === 0) return css;
  edits.sort((a, b) => b.start - a.start);
  let out = css;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
};

// css ships into src/styles/, so relative url()/image-set() refs re-base to the
// target root (vite "../../", astro/next "/"); queried and bare forms covered.
export const cssTo = (css: string, base: string, fromDir = ""): string => {
  const out = rebaseCssUrls(css, fromDir, base);
  return out.endsWith("\n") ? out : out + "\n";
};

// Resolves a local css ref against a project-relative directory. Returns null
// when it is remote/absolute or would climb out of the project root — the same
// policy copyAssets applies.
const resolveProjectRef = (fromDir: string, ref: string): string | null => {
  if (!isLocalRef(ref) || refPathPart(ref).includes("\\")) return null;
  const cut = ref.search(/[?#]/);
  const path = cut === -1 ? ref : ref.slice(0, cut);
  const tail = cut === -1 ? "" : ref.slice(cut);
  if (path === "") return null;
  const parts = fromDir === "" || fromDir === "." ? [] : fromDir.split("/");
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const resolved = parts.join("/");
  return resolved === "" ? null : resolved + tail;
};

const escapeStyleClose = (css: string): string => css.replace(/<\/style/gi, "<\\/style");

const wrapCssImport = (child: string, condition: string): string => {
  let rest = condition.trim();
  let out = child;
  const layer = /^layer(?:\(\s*([^)]*)\s*\))?\s*/i.exec(rest);
  let layerName: string | null = null;
  if (layer) {
    layerName = (layer[1] ?? "").trim();
    rest = rest.slice(layer[0].length);
  }
  const supports = readCssFunction(rest, "supports");
  if (supports) {
    out = `@supports (${supports.inner.trim()}) { ${out} }`;
    rest = supports.rest.trim();
  }
  if (layerName !== null) out = `@layer${layerName ? ` ${layerName}` : ""} { ${out} }`;
  if (rest !== "") out = `@media ${rest} { ${out} }`;
  return out;
};

// Folds local @imports depth-first (max depth 3, cycle-guarded), rebases every
// url() to the project root, and hoists late imports. Remote imports stay at
// the top with a warning; missing/unsafe local imports are dropped with a
// warning. A folded child's top-level remote imports inherit the enclosing
// import condition in their @import prelude when representable; otherwise the
// remote import is dropped with a warning (an @import is never nested in a
// conditional block, where browsers would ignore it).
interface FoldedCss {
  imports: string[]; // top-level @import rules (remote, condition-merged)
  body: string; // rules and conditional blocks, in source order
}
const foldCss = async (
  source: string,
  rel: string,
  abs: string,
  depth: number,
  seen: Set<string>,
  warnings: string[],
  root: string,
): Promise<FoldedCss> => {
  const clean = stripCssComments(source);
  const dir = dirname(refPathPart(rel));
  const firstBrace = firstBraceOutsideStrings(clean);
  const imports = findCssImports(clean);
  const outImports: string[] = [];
  const foldedBlocks: string[] = [];
  for (const imp of imports) {
    const raw = imp.raw;
    if (firstBrace !== -1 && imp.start > firstBrace) {
      warnings.push(`late CSS @import hoisted: ${raw.trim()} (from ${rel})`);
    }
    const ref = imp.ref;
    const condition = imp.condition;
    const refPath = refPathPart(ref);
    if (refPath.includes("\\")) {
      warnings.push(`CSS @import unsafe path dropped: ${ref} (from ${rel})`);
      continue;
    }
    if (!isLocalRef(ref)) {
      warnings.push(`remote CSS @import retained: ${raw.trim()} (from ${rel})`);
      outImports.push(raw);
      continue;
    }
    const target = resolveProjectRef(dir, ref);
    if (target === null) {
      warnings.push(`CSS @import path escapes the project: ${ref} (from ${rel})`);
      continue;
    }
    if (depth >= 3) {
      warnings.push(`CSS @import depth limit reached: ${ref} (from ${rel})`);
      continue;
    }
    const childAbs = resolve(dirname(abs), refPath);
    if (seen.has(childAbs)) {
      warnings.push(`CSS @import cycle skipped: ${ref} (from ${rel})`);
      continue;
    }
    const childSource = await readContained(root, childAbs);
    if (childSource === null) {
      warnings.push(`CSS @import not found: ${ref} (from ${rel})`);
      continue;
    }
    seen.add(childAbs);
    const child = await foldCss(childSource, refPathPart(target), childAbs, depth + 1, seen, warnings, root);
    seen.delete(childAbs);
    if (condition.trim() === "") {
      outImports.push(...child.imports);
      if (child.body.trim() !== "") foldedBlocks.push(child.body.trim());
      continue;
    }
    for (const childImport of child.imports) {
      const conditioned = mergeImportCondition(childImport, condition);
      if (conditioned === null) {
        warnings.push(
          `CSS @import condition not representable (remote import dropped): ${childImport.trim()} (in ${ref}, from ${rel})`,
        );
        continue;
      }
      outImports.push(conditioned);
    }
    if (child.body.trim() !== "") foldedBlocks.push(wrapCssImport(child.body.trim(), condition));
  }
  const rest = rebaseCssUrls(removeCssSpans(clean, imports), dir, "").trim();
  return {
    imports: outImports,
    body: [...foldedBlocks, rest].filter((part) => part.trim() !== "").join("\n"),
  };
};
const foldCssText = async (
  source: string,
  rel: string,
  abs: string,
  depth: number,
  seen: Set<string>,
  warnings: string[],
  root: string,
): Promise<string> => {
  const folded = await foldCss(source, rel, abs, depth, seen, warnings, root);
  return [...folded.imports, folded.body].filter(Boolean).join("\n");
};

// Rebuild + native rehost: local stylesheet links become inline <style> at
// their exact source position so tokens/site keep source order, and the link
// is dropped. A standard non-all media attribute is preserved on the folded
// style; an unsupported media value keeps the original link verbatim. Remote
// stylesheets keep their link; all emitted CSS aggregates into site.css which
// is loaded after the captured head links, so a local link followed by any
// kept/remote stylesheet link is also kept verbatim (with a warning) instead
// of silently moving its rules past the later link and inverting the cascade.
// CSS urls/@imports are resolved before injection (file's directory is base);
// @import detection is quote/comment-aware and top-level only. In a
// media-tagged <style>, splitStyles appends the outer media in the @import
// media slot (after layer()/supports()) or drops the import with a warning
// when the two conditions cannot combine.
const inlineLocalStyles = async (
  html: string,
  srcDir: string,
  root: string,
): Promise<{ html: string; folded: string[]; warnings: string[]; changed: boolean }> => {
  interface LinkEntry {
    start: number;
    end: number;
    tag: string;
    href: string;
    rel: string;
    abs: string;
    media: string;
    source: string;
    action: "fold" | "keep" | "drop";
  }
  const folded: string[] = [];
  const warnings: string[] = [];
  const entries: LinkEntry[] = [];
  for (const el of scanHtmlElements(html, { mode: "document" }).filter(isStylesheetLink)) {
    const tag = el.tag;
    const start = el.start;
    const entry: LinkEntry = {
      start,
      end: el.end,
      tag,
      href: attrOf(el, "href") ?? "",
      rel: "",
      abs: "",
      media: "",
      source: "",
      action: "keep",
    };
    entries.push(entry);
    if (hasAttr(el, "disabled")) continue;
    const rawMedia = (attrOf(el, "media") ?? "").trim();
    const media =
      rawMedia === "" || rawMedia.toLowerCase() === "all"
        ? ""
        : STYLE_MEDIA_ATTR.test(rawMedia) && mediaQueryBalanced(rawMedia)
          ? rawMedia
          : null;
    // Unsupported media syntax keeps the link (and its condition) verbatim.
    if (media === null) continue;
    if (!isLocalRef(entry.href)) continue;
    const hrefPath = refPathPart(entry.href);
    if (hrefPath.includes("\\") || hrefPath.includes("..")) {
      warnings.push(`stylesheet not folded (unsafe path): ${entry.href}`);
      entry.action = "drop";
      continue;
    }
    const rel = hrefPath;
    if (rel === "") continue;
    const abs = resolve(srcDir, rel);
    const source = await readContained(root, abs);
    if (source === null) continue; // copyAssets reports it missing; the link stays
    entry.rel = rel;
    entry.abs = abs;
    entry.media = media;
    entry.source = source;
    entry.action = "fold";
  }
  // Folding moves rules into site.css, emitted after every remaining head
  // stylesheet link. Only local links after the last kept link can fold safely.
  const lastBarrier = entries.reduce((max, e) => (e.action === "keep" ? Math.max(max, e.start) : max), -1);
  for (const e of entries) {
    if (e.action !== "fold" || e.start > lastBarrier) continue;
    e.action = "keep";
    warnings.push(`stylesheet not folded to preserve cascade order: ${e.href}`);
  }
  let changed = false;
  const parts: string[] = [];
  let last = 0;
  for (const e of entries) {
    if (e.action === "keep") continue;
    parts.push(html.slice(last, e.start));
    if (e.action === "fold") {
      const css = await foldCssText(e.source, e.rel, e.abs, 0, new Set([e.abs]), warnings, root);
      const mediaAttr = e.media === "" ? "" : ` media="${escapeDocumentAttr(e.media)}"`;
      parts.push(`<style data-folded="${escapeDocumentAttr(e.rel)}"${mediaAttr}>\n${escapeStyleClose(css)}\n</style>`);
      folded.push(e.href);
    }
    last = e.end;
    changed = true;
  }
  let out = changed ? parts.join("") + html.slice(last) : html;

  // Inline <style>@import "x.css" - fold it too, otherwise the hoisted import
  // points at a file that is never copied (404).
  const styleElements = scanHtmlElements(out, { mode: "document" }).filter(
    (el) => el.namespace === HTML_NAMESPACE && isStyleElement(el),
  );
  const styleParts: string[] = [];
  let styleLast = 0;
  let styleChanged = false;
  for (const el of styleElements) {
    if (hasAttr(el, "data-folded")) continue;
    const body = el.body;
    if (findCssImports(stripCssComments(body)).length === 0) continue;
    const css = await foldCssText(body, "inline.css", resolve(srcDir, "inline.css"), 0, new Set(), warnings, root);
    styleParts.push(out.slice(styleLast, el.bodyStart));
    styleParts.push(escapeStyleClose(css));
    styleLast = el.bodyEnd;
    styleChanged = true;
  }
  if (styleChanged) {
    styleParts.push(out.slice(styleLast));
    out = styleParts.join("");
    changed = true;
  }
  return { html: out, folded, warnings, changed };
};

const sectionsBodyHtml = (split: Split): string => (split.sections.sections ?? []).map((s) => s.text).join("\n");

const j = (obj: object): string => JSON.stringify(obj, null, 2) + "\n";

// Anim blocks land with their section: exact root-class match first, else the
// ONE section whose subtree mentions the class (kit renumbering makes a class
// name at most one section). Ambiguous blocks fall back to the page-level
// script so no captured timeline is ever dropped.
export const attributeBlocks = (split: Split): { perSection: Map<string, string[]>; pageLevel: string[] } => {
  const sections = split.sections.sections ?? [];
  const classSet = new Set(sections.map((s) => s.className));
  const perSection = new Map<string, string[]>();
  const pageLevel: string[] = [];
  for (const b of split.scripts.timelineBlocks) {
    let target = classSet.has(b.className) ? b.className : undefined;
    if (!target && b.className !== "") {
      const hits = sections.filter((s) => mentions(s.text, b.className));
      target = hits.length === 1 ? hits[0]?.className : undefined;
    }
    if (target !== undefined) {
      const list = perSection.get(target) ?? [];
      list.push(b.js);
      perSection.set(target, list);
    } else {
      pageLevel.push(b.js);
    }
  }
  return { perSection, pageLevel };
};

// Mirrors the kit's astroSection script shape: bundle-safe module, CDN globals,
// reduced-motion guard identical to the source rebuild.
const timelineScript = (blocks: string[]): string =>
  `<script>
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    gsap.registerPlugin(ScrollTrigger);
${blocks.map((b) => indent(b, 4)).join("\n\n")}
    ScrollTrigger.refresh();
  }
</script>
`;

// Astro bundles every <script> in a component by default (module, deferred);
// `is:inline` keeps captured page scripts byte-verbatim and parse-time. Only
// HTML-namespace script start tags are touched (parse5 decides raw text and
// foreign SVG/MathML script content, so bodies are never rewritten).
const astroInlineTags = (html: string): string =>
  spliceHtmlRanges(
    html,
    scanHtmlElements(html)
      .filter((el) => el.namespace === HTML_NAMESPACE && el.lowerName === "script" && !hasAttr(el, "is:inline"))
      .map((el) => ({ start: el.openStart + "<script".length, end: el.openStart + "<script".length, text: " is:inline" })),
  );

export const nn = (i: number): string => `Section${String(i + 1).padStart(2, "0")}`;

// Local script refs move under the target's scripts dir; queries/fragments are
// runtime-only and never part of the copied file path.
export const scriptFile = (src: string): string => (src.split(/[?#]/)[0] ?? "").replace(/^\.\//, "");

const withSrc = (tag: string, src: string): string =>
  tag.replace(
    /(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\t\n\f\r >]+)/i,
    (_m, prefix: string) => `${prefix}"${src.replace(/"/g, "&quot;")}"`,
  );

const rehostScriptUrl = (entry: Extract<LoaderScript, { kind: "external" }>, dir: string): string =>
  entry.local ? `/${dir}/${scriptFile(entry.src)}` : entry.src;

const scriptTypeAttr = (type: string): string => (type === "" || type === "text/javascript" ? "" : ` type="${type}"`);

const rehostLoaderTag = (entry: LoaderScript, dir: string): string =>
  entry.kind === "inline"
    ? `<script${scriptTypeAttr(entry.type)}>${entry.js}</script>`
    : withSrc(entry.tag, rehostScriptUrl(entry, dir));

const astroRehostLoaderTag = (entry: LoaderScript): string =>
  entry.kind === "inline"
    ? `<script is:inline${scriptTypeAttr(entry.type)}>${entry.js}</script>`
    : astroInlineTags(withSrc(entry.tag, rehostScriptUrl(entry, "scripts")));

// Head scripts keep their captured sequence and full attributes (nonce, id,
// defer/async, type): pre-paint scripts must not wait for hydration/Bundling.
const headScriptTag = (entry: LoaderScript, dir: string, astro: boolean): string => {
  if (entry.kind === "external") {
    const tag = withSrc(entry.tag, rehostScriptUrl(entry, dir));
    return astro ? astroInlineTags(tag) : tag;
  }
  const attrs = entry.attrs === "" ? "" : ` ${entry.attrs}`;
  return astro ? `<script is:inline${attrs}>${entry.js}</script>` : `<script${attrs}>${entry.js}</script>`;
};

// Replays every captured head tag in source order: metadata, stylesheet links,
// data scripts, and executable scripts at their original positions. <style>
// blocks are skipped because their CSS is emitted through tokens/site.css.
// shortcut: only title|meta|link|script replay — base/noscript are dropped;
// extend the tag set when a real site depends on them.
const rehostHeadReplay = (
  rehost: RehostSplit,
  dir: string,
  astro: boolean,
  authored = false,
  keptLinksAreBarriers = false,
): string => {
  const head = rehost.headHtml;
  const pinned = new Set(pinnedHeadStyles(head, keptLinksAreBarriers).map((p) => p.start));
  const lines: string[] = [];
  let scriptIndex = 0;
  for (const el of scanHeadElements(head)) {
    if (el.namespace !== HTML_NAMESPACE) continue;
    const tag = el.tag;
    if (isStyleElement(el)) {
      if (!pinned.has(el.start)) continue;
      lines.push(astro ? tag.replace(/^<style\b/i, "<style is:inline") : tag);
      continue;
    }
    if (el.lowerName === "title") {
      const titleTag = el.close === "" ? `<title>${el.body}</title>` : tag;
      lines.push(astro ? escapeTitleTag(titleTag, true) : titleTag);
      continue;
    }
    if (el.lowerName === "meta" || el.lowerName === "link") {
      lines.push(tag);
      continue;
    }
    if (el.lowerName === "script") {
      const type = (attrOf(el, "type") ?? "").toLowerCase().trim();
      if (JS_SCRIPT_TYPES.has(type)) {
        const entry = rehost.headScripts[scriptIndex];
        scriptIndex += 1;
        if (entry && (!authored || keepAuthoredHeadScript(entry))) lines.push(headScriptTag(entry, dir, astro));
        continue;
      }
      lines.push(tag);
      continue;
    }
  }
  return lines.join("\n");
};

const withRehostHead = (doc: string, head: string): string => {
  if (head === "") return doc;
  const { start, end } = headBounds(doc);
  if (end <= start) return doc;
  return `${doc.slice(0, start)}\n${head}\n${doc.slice(end)}`;
};

// One ordered block at the end of the shell (the single loader for this page).
// The real body close is found by the tag walk: a `</body>` inside a script or
// template body would otherwise swallow the loader.
const withLoader = (doc: string, block: string): string => {
  if (block === "") return doc;
  const { end } = bodyBounds(doc);
  return end >= doc.length ? `${doc}\n${block}\n` : `${doc.slice(0, end)}${block}\n${doc.slice(end)}`;
};

const inlineShell = (rehost: RehostSplit): string => {
  let doc = rehost.shell;
  rehost.sections.forEach((s, i) => {
    doc = doc.replace(`<${nn(i)} />`, () => s.text);
  });
  return doc;
};

// Astro parses `{` as an expression start; sections with literal braces ship as
// a set:html string (same guard as the legacy emitter).
const astroSection = (s: RebuildSection, i: number): { content: string; risky: boolean } => {
  const risky = /[{`]/.test(s.innerHtml);
  return { risky, content: risky ? `<Fragment set:html={${JSON.stringify(s.text)}} />` : s.text };
};

const astroMotionScript = (i: number): string =>
  `<script>
  import { init${nn(i)} } from "../animations/section${String(i + 1).padStart(2, "0")}.js";

  init${nn(i)}();
</script>
`;

const astroPageMotionScript = (hasMicroJs = false): string => {
  const microImport = hasMicroJs
    ? '\n  import { initMicroInteractions } from "../animations/motion.interactions.js";'
    : "";
  const microCall = hasMicroJs ? "\n  initMicroInteractions();" : "";
  return `<script>
  import { initPageMotion } from "../animations/page.js";${microImport}

  initPageMotion();${microCall}
</script>
`;
};

// Page motion must mount before the section components' scripts.
const withAstroPageMotion = (
  shell: string,
  sectionCount: number,
  hasMicroJs = false,
  hasPageTriggers = false,
): string => {
  if (sectionCount === 0 && !hasMicroJs && !hasPageTriggers) return shell;
  const script = astroPageMotionScript(hasMicroJs);
  const marker = `<${nn(0)} />`;
  if (sectionCount > 0 && shell.includes(marker)) {
    return shell.replace(marker, () => `${script}${marker}`);
  }
  if (hasMicroJs || hasPageTriggers) {
    const idx = shell.lastIndexOf("</body>");
    if (idx !== -1) return `${shell.slice(0, idx)}${script}${shell.slice(idx)}`;
  }
  return shell;
};

export function emitAstro(split: Split, outDir: string, name: string, motion?: MotionEmitOptions): EmitResult {
  void outDir; // params kept for Task-3 wiring symmetry; emitters are pure
  const files: ScaffoldFile[] = [];
  const warnings: string[] = [];
  const add = (path: string, content: string) => files.push({ path, content });
  const manifest = motion?.manifest ?? buildMotionManifest(split);
  const authored = motion?.authored === true;
  if (authored) warnings.push(...authoredScriptWarnings(split));
  const needsMotionGsap = motionNeedsGsap(manifest);
  add("motion.manifest.json", motionManifestJson(manifest));
  const motionSkeletons = webMotionSkeletons(manifest);
  for (const file of motionSkeletons) add(file.path, file.content);
  const hasMotionCss = motionSkeletons.some(
    (file) => file.path === "src/animations/motion.initial.css",
  );
  const hasMicroJs = motionSkeletons.some(
    (file) => file.path === "src/animations/motion.interactions.js",
  );
  const sections = split.sections.sections ?? [];
  const attributed = attributeBlocks(split);
  const cssBase = "/"; // astro serves public/ at the site root

  add(
    "package.json",
    j({
      name: packageName(name),
      private: true,
      version: "0.1.0",
      type: "module",
      scripts: { dev: "astro dev", build: "astro build", preview: "astro preview" },
      dependencies: { astro: "^5", ...(needsMotionGsap ? { gsap: "^3" } : {}) },
    }),
  );
  add("astro.config.mjs", 'import { defineConfig } from "astro/config";\n\nexport default defineConfig({});\n');

  const rehost = split.rehost;
  if (rehost) {
    const imports: string[] = [];
    if (split.styles.siteCss) {
      add("src/styles/site.css", cssTo(split.styles.siteCss, cssBase));
      imports.push('import "../styles/site.css";');
    }
    if (authored && hasMotionCss) imports.push('import "../animations/motion.initial.css";');
    rehost.sections.forEach((_, i) => imports.push(`import ${nn(i)} from "../components/${nn(i)}.astro";`));
    const bodyScripts = authored ? rehost.scripts.filter(keepAuthoredBodyScript) : rehost.scripts;
    const loader = bodyScripts.map(astroRehostLoaderTag).join("\n");
    const head = rehostHeadReplay(rehost, "scripts", true, authored, split.keptLinksAreBarriers === true);
    // The shell is the captured document itself (a rehost transfers nothing):
    // its own on* handlers and any other authored attribute stay as authored.
    // Only reconstructed document tags (Next layout, legacy html templates) are
    // filtered by readDocumentAttrs.
    const shell = authored
      ? withAstroPageMotion(
          rehost.shell,
          rehost.sections.length,
          hasMicroJs,
          manifest.pageTriggers.length > 0,
        )
      : rehost.shell;
    add(
      "src/pages/index.astro",
      `---
// Generated by awwwards-build-project — native shell, real sections, one ordered loader.
${imports.join("\n")}
---
${withLoader(withRehostHead(shell, head), loader)}`,
    );
    rehost.sections.forEach((s, i) => {
      const { content, risky } = astroSection(s, i);
      if (risky) warnings.push(`${nn(i)}: literal braces/backticks — shipped via set:html`);
      add(
        `src/components/${nn(i)}.astro`,
        `---
// ${nn(i)} — section #${s.id || "(id-less)"}; markup verbatim, no slots.${risky ? "\n// braces present: content ships as a set:html string (astro would parse { as an expression)" : ""}
---
${content}
${authored ? astroMotionScript(i) : ""}`,
      );
    });
    return { files, warnings: warnings.map(sanitizeWarning) };
  }

  const imports: string[] = [];
  // One global source-ordered stylesheet (including :root and @layer rules)
  // for every shape: separate tokens/site or per-section files could invert
  // the cascade; the split's other fields remain API-visible only.
  if (split.styles.siteCss) {
    add("src/styles/site.css", cssTo(split.styles.siteCss, cssBase));
    imports.push('import "../styles/site.css";');
  }
  if (authored && hasMotionCss) imports.push('import "../animations/motion.initial.css";');
  // astro resolves <SectionNN /> only via frontmatter imports; without these the
  // build fails with "Section01 is not defined" at static-route render time.
  sections.forEach((_, i) => imports.push(`import ${nn(i)} from "../components/${nn(i)}.astro";`));

  const generic = split.sections.detected === "generic";
  const headTags = split.headTags
    .filter((t) => (authored ? keepAuthoredHeadTag(t) : generic || t.kind !== "inline"))
    .map((t) =>
      t.kind === "inline"
        ? `<script is:inline>\n${t.js}\n</script>`
        : t.kind === "styleBlock"
          ? t.tag.replace(/^<style\b/i, "<style is:inline")
          : t.kind === "raw"
            ? t.tag
            : astroInlineTags(t.tag),
    );
  const bodyTags = (authored
    ? split.scripts.bodyScripts.filter((b) => b.kind === "raw" || keepAuthoredBodyScript(b))
    : generic
      ? split.scripts.bodyScripts
      : split.scripts.bodyScripts.filter(
          (b): b is Extract<BodyScript, { kind: "external" } | { kind: "raw" }> => b.kind === "external" || b.kind === "raw",
        ))
    .map((b) =>
      b.kind === "external"
        ? b.tag.replace(/^<script\b/i, "<script is:inline")
        : b.kind === "raw"
          ? b.tag
          : `<script is:inline>\n${b.js}\n</script>`,
    )
    .join("\n");
  // Generic rehost bodies keep their inline scripts in place (section markup +
  // loose body tags), so no whole-script copy is hoisted here. Rebuild shape
  // keeps the kit's attributed timelines as before.
  const pageLevelScript =
    authored || generic || attributed.pageLevel.length === 0 ? "" : `\n${timelineScript(attributed.pageLevel)}`;
  add(
    "src/pages/index.astro",
    `---
// Generated by awwwards-build-project — exact rebuild, real content, no slots.
${imports.join("\n")}
---
<!doctype html>
${documentOpenTag(split.html, "html")}
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeTitleText(name, true)}</title>
${headTags.map((t) => indent(t, 4)).join("\n")}
  </head>
  ${documentOpenTag(split.html, "body")}
${authored ? astroPageMotionScript(hasMicroJs) : ""}${sections.map((_, i) => `    <${nn(i)} />`).join("\n")}
${bodyTags ? `${indent(bodyTags, 4)}\n` : ""}${pageLevelScript}  </body>
</html>
`,
  );

  // Astro parses `{` in template text as an expression start, and real copy
  // can carry literal braces — risky sections ship via <Fragment set:html>
  // with the verbatim markup packed into an escaped string literal instead of
  // raw interpolation. The raw path keeps its old guarantee: content starts
  // with the section's own start tag, so a `---` line can never sit adjacent
  // to the frontmatter fence.
  const braceRisk = /[{`]/;
  sections.forEach((s, i) => {
    const blocks = authored ? [] : attributed.perSection.get(s.className) ?? [];
    const markup = authored ? stripExecutableScripts(s.text) : s.text;
    const raw = astroInlineTags(markup);
    const risky = braceRisk.test(s.innerHtml);
    const content = risky ? `<Fragment set:html={${JSON.stringify(raw)}} />` : raw;
    add(
      `src/components/${nn(i)}.astro`,
      `---
// ${nn(i)} — exact rebuild of root .${s.className || "(classless)"}; markup verbatim, no slots.${risky ? "\n// braces present: content ships as a set:html string (astro would parse { as an expression)" : ""}
---
${content}
${blocks.length ? timelineScript(blocks) : ""}${authored ? astroMotionScript(i) : ""}`,
    );
  });
  return { files, warnings: warnings.map(sanitizeWarning) };
}

export function emitVite(split: Split, outDir: string, name: string, motion?: MotionEmitOptions): EmitResult {
  void outDir; // params kept for Task-3 wiring symmetry; emitters are pure
  const files: ScaffoldFile[] = [];
  const warnings: string[] = [];
  const add = (path: string, content: string) => files.push({ path, content });
  const manifest = motion?.manifest ?? buildMotionManifest(split);
  const authored = motion?.authored === true;
  if (authored) warnings.push(...authoredScriptWarnings(split));
  const needsMotionGsap = motionNeedsGsap(manifest);
  add("motion.manifest.json", motionManifestJson(manifest));
  for (const file of webMotionSkeletons(manifest)) add(file.path, file.content);
  const sections = split.sections.sections ?? [];
  const generic = split.sections.detected === "generic";
  const cssBase = "../../"; // css lives in src/styles/; assets at the project root

  add(
    "package.json",
    j({
      name: packageName(name),
      private: true,
      version: "0.1.0",
      type: "module",
      scripts: { dev: "vite", build: "vite build", preview: "vite preview" },
      ...(needsMotionGsap ? { dependencies: { gsap: "^3" } } : {}),
      devDependencies: { vite: "^7" },
    }),
  );
  // Root inputs keep their verbatim refs in dev; `vite build` bundles the
  // stylesheet/images but cannot bundle classic (non-module) rehost scripts.
  // The plugin copies every non-project input (assets/, vendor/, app.js, ...)
  // into dist so those src paths still resolve after build.
  add(
    "vite.config.js",
    `import { cpSync, existsSync, readdirSync } from "node:fs";

const PROJECT = new Set(["index.html", "package.json", "package-lock.json", "node_modules", "src", "dist", "public", "vite.config.js"]);

export default {
  base: "./",
  plugins: [
    {
      name: "copy-classic-assets",
      closeBundle() {
        for (const name of readdirSync(".")) {
          if (PROJECT.has(name) || name.startsWith(".")) continue;
          cpSync(name, \`dist/\${name}\`, { recursive: true });
        }
        // Classic rehost scripts keep their captured /src/scripts URLs, which
        // vite does not emit because they are not module entries.
        if (existsSync("src/scripts")) cpSync("src/scripts", "dist/src/scripts", { recursive: true });
      },
    },
  ],
};
`,
  );

  const rehost = split.rehost;
  if (rehost) {
    // Vite has no component tree: the shell keeps section markup inline (no
    // marker + client render step), while css and classic scripts get real
    // project folders. The module entry is css-only; every page script keeps
    // its captured order in the html.
    const imports: string[] = [];
    if (split.styles.siteCss) {
      add("src/styles/site.css", cssTo(split.styles.siteCss, cssBase));
      imports.push('import "./styles/site.css";');
    }
    const motionMain = authored ? 'import { initAnimations } from "./animations/registry.js";\n\ninitAnimations();\n' : "";
    add("src/main.js", imports.length ? `${imports.join("\n")}\n${motionMain}` : motionMain);
    const bodyScripts = authored ? rehost.scripts.filter(keepAuthoredBodyScript) : rehost.scripts;
    const loader = [
      bodyScripts.map((s) => rehostLoaderTag(s, "src/scripts")).join("\n"),
      '<script type="module" src="/src/main.js"></script>',
    ]
      .filter(Boolean)
      .join("\n");
    add(
      "index.html",
      // The shell is the captured document itself (a rehost transfers nothing):
      // its own on* handlers and any other authored attribute stay as authored.
      // Only reconstructed document tags (Next layout, legacy html template) are
      // filtered by readDocumentAttrs.
      withLoader(
        withRehostHead(
          inlineShell(rehost),
          rehostHeadReplay(rehost, "src/scripts", false, authored, split.keptLinksAreBarriers === true),
        ),
        loader,
      ),
    );
    return { files, warnings: warnings.map(sanitizeWarning) };
  }

  // Generic rehost shape: the body already carries its own inline scripts,
  // nested w-scripts and body-end CDN/local tags — ship it byte-verbatim so
  // each runs in place once. Rebuild shape keeps the kit's section assembly.
  const rawBody = generic ? bodyInner(split.html).trim() : sectionsBodyHtml(split);
  const body = authored ? stripExecutableScripts(rawBody) : rawBody;
  const headTags = split.headTags
    .filter((t) => (authored ? keepAuthoredHeadTag(t) : generic || t.kind !== "inline"))
    .map((t) => (t.kind === "inline" ? `<script>\n${t.js}\n</script>` : t.tag));
  const bodyTags = generic
    ? ""
    : (authored
        ? split.scripts.bodyScripts.filter((b) => b.kind === "raw" || keepAuthoredBodyScript(b))
        : split.scripts.bodyScripts.filter(
            (b): b is Extract<BodyScript, { kind: "external" } | { kind: "raw" }> => b.kind === "external" || b.kind === "raw",
          ))
        .map((b) => (b.kind === "external" || b.kind === "raw" ? b.tag : ""))
        .join("\n");
  add(
    "index.html",
    `<!doctype html>
${documentOpenTag(split.html, "html")}
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
${headTags.join("\n")}
</head>
${documentOpenTag(split.html, "body")}
${body}
${bodyTags ? `${bodyTags}\n` : ""}<script type="module" src="/src/main.js"></script>
</body>
</html>
`,
  );

  const imports: string[] = [];
  if (split.styles.siteCss) {
    add("src/styles/site.css", cssTo(split.styles.siteCss, cssBase));
    imports.push('import "./styles/site.css";');
  }
  // Plan: no js split for vite — the rebuild inline script (register + REDUCED
  // guard + all timelines) ships whole in the module, loaded deferred so the
  // CDN classic scripts have already run. Generic bodies keep their scripts in
  // place, so main.js is css-only there (`--authored` replaces them with the
  // ordered registry instead).
  const inline = !authored && !generic && split.scripts.inlineJs ? `${split.scripts.inlineJs}\n` : "";
  const motionMain = authored ? 'import { initAnimations } from "./animations/registry.js";\n\ninitAnimations();\n' : "";
  const js = imports.length || inline || motionMain ? `${imports.join("\n")}\n${inline}${motionMain}` : "";
  add("src/main.js", js);
  return { files, warnings: warnings.map(sanitizeWarning) };
}

export interface BuildProjectResult {
  outDir: string;
  target: "vite" | "astro" | "next";
  files: string[];
  warnings: string[];
}

// The full-build contract shared by the bin and the MCP handler dep slot.
export type BuildProjectFn = (args: BuildProjectArgs) => Promise<BuildProjectResult | { error: string }>;

// Full local build used by BOTH the bin (build-project-cli.ts) and the MCP
// handler: read the html, split, emit, copy assets, write files. Returns
// values only — never throws — so callers stay in control of exit codes and
// error shapes.
export async function buildProject(args: BuildProjectArgs): Promise<BuildProjectResult | { error: string }> {
  const src = resolve(args.html);
  let html: string;
  try {
    html = await readFile(src, "utf8");
  } catch (err) {
    return { error: `cannot read ${src}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const srcRoot = await canonicalPath(dirname(src));
  const name = args.name ?? "rebuild-site";
  const authored = args.authored === true;
  let census: NormalizedCensus | undefined;
  const censusWarnings: string[] = [];
  if (args.motion) {
    const censusPath = resolve(args.motion);
    let raw: string;
    try {
      raw = await readFile(censusPath, "utf8");
    } catch (err) {
      return { error: `cannot read motion census ${censusPath}: ${err instanceof Error ? err.message : String(err)}` };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (err) {
      return { error: `motion census is not valid JSON (${censusPath}): ${err instanceof Error ? err.message : String(err)}` };
    }
    const parsed = normalizeScrollCensus(parsedJson);
    if ("error" in parsed) return { error: parsed.error };
    census = parsed.census;
    censusWarnings.push(...parsed.warnings);
  }
  // Probe first: rebuild-shape and native rehost pages fold local stylesheets
  // (legacy generic output keeps its link contract). Folding happens before the
  // real split so :root extraction and site.css order see the stylesheet body
  // in source place.
  let split = splitBuild(html);
  let foldedCss: string[] = [];
  let cssWarnings: string[] = [];
  let assetHtml = html;
  if (split.rehost || split.sections.detected === "rebuild") {
    const inlined = await inlineLocalStyles(html, dirname(src), srcRoot);
    if (inlined.changed) assetHtml = inlined.html;
    split = splitBuild(assetHtml, { keptLinksAreBarriers: true });
    foldedCss = inlined.folded;
    cssWarnings = inlined.warnings;
  }
  const manifest = buildMotionManifest(split, census);
  const motion: MotionEmitOptions = { manifest, authored };
  const emitted =
    args.target === "vite"
      ? emitVite(split, args.out, name, motion)
      : args.target === "astro"
        ? emitAstro(split, args.out, name, motion)
        : emitNext(split, args.out, name, motion);
  // assets per target: vite preserves ref paths at the project root (dev-served,
  // and `vite build` rewrites refs); astro and next serve public/ at the site
  // root — matching each emitter's css re-basing and local link/script hrefs.
  const outDir = resolve(args.out);
  const outRoot = await canonicalPath(outDir);
  const legacyScripts =
    split.rehost === null
      ? []
      : [...split.rehost.headScripts, ...split.rehost.scripts].filter(
          (s): s is Extract<LoaderScript, { kind: "external" }> => s.kind === "external",
        );
  const keptScripts = authored
    ? legacyScripts.filter((s) => keepAuthoredExternalScript(s.src))
    : legacyScripts;
  const rehostScripts = keptScripts.filter((s) => s.local);
  const skipRefs = [
    ...foldedCss,
    ...(authored ? legacyScripts.map((s) => s.src) : rehostScripts.map((s) => s.src)),
  ];
  const { missing } = await copyAssets(assetHtml, dirname(src), outDir, {
    ...(args.target === "vite" ? {} : { into: "public" }),
    ...(skipRefs.length ? { skip: skipRefs } : {}),
  });
  // Rehost scripts load from one folder per target; copyAssets skipped their
  // original copies above and this is the path the single loader points at.
  const missingScripts: string[] = [];
  if (split.rehost) {
    const into = args.target === "vite" ? join("src", "scripts") : join("public", "scripts");
    for (const entry of rehostScripts) {
      const rel = scriptFile(entry.src);
      if (rel === "" || rel.includes("..")) continue;
      const to = await containedOutput(outRoot, join(outDir, into, rel));
      let from: string;
      try {
        from = await realpath(resolve(dirname(src), rel));
      } catch {
        missingScripts.push(entry.src);
        continue;
      }
      if (to === null || !within(srcRoot, from)) {
        missingScripts.push(entry.src);
        continue;
      }
      try {
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to);
      } catch {
        missingScripts.push(entry.src);
      }
    }
  }
  try {
    for (const f of emitted.files) {
      const to = await containedOutput(outRoot, join(outDir, f.path));
      if (to === null) throw new Error(`refusing unsafe output path: ${f.path}`);
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, f.content, "utf8");
    }
  } catch (err) {
    return { error: `cannot write project to ${outDir}: ${err instanceof Error ? err.message : String(err)}` };
  }
  return {
    outDir,
    target: args.target,
    files: emitted.files.map((f) => f.path),
    warnings: [
      ...split.warnings,
      ...emitted.warnings,
      ...censusWarnings,
      ...cssWarnings,
      ...[...new Set([...missing, ...missingScripts])].map((ref) => `asset not found: ${ref}`),
    ].map(sanitizeWarning),
  };
}
