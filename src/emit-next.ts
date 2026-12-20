// emit-next (v1.12, local-only): Next.js (App Router) tree for build_project.
// htmlToJsx is a port of the kit's src/jsx.mjs — a BOUNDED converter whose
// input MUST be HTML our own generator produced (class/data-slot attrs, inline
// svg, no scripts); arbitrary third-party HTML is out of scope (kit header
// law). Port addition: literal { } in text nodes are entity-escaped — JSX
// would parse a stray { as an expression start (the next-side twin of the astro
// emitter's set:html brace guard); attr values are untouched.
//
// Emitters are PURE (files arrays) so trees stay byte-deterministic. gsap
// wiring follows the kit's reconcile law: a `gsap` dependency is emitted iff
// the source shipped gsap CDN tags, and no gsap import is ever emitted without
// that dependency behind it. Import cycle with build-project.ts is
// intentional and call-time-only (house precedent: capture.ts/structure.ts).

import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import {
  attributeBlocks,
  authoredScriptWarnings,
  bodyBounds,
  cssTo,
  escapeDocumentAttr,
  escapeTitleTag,
  keepAuthoredBodyScript,
  keepAuthoredHeadScript,
  keepAuthoredHeadTag,
  nn,
  packageName,
  pinnedHeadStyles,
  readDocumentAttrs,
  rewriteSrcsetUrls,
  sanitizeWarning,
  stripCssComments,
  scriptFile,
  stripExecutableScripts,
} from "./build-project.js";
import type { BodyScript, EmitResult, LoaderScript, RebuildSection, RehostSplit, ScaffoldFile, Split } from "./build-project.js";
import { buildMotionManifest, motionManifestJson, type MotionEmitOptions } from "./motion-manifest.js";
import { motionHasTriggers, nextMotionSkeletons } from "./motion-skeletons.js";

// Dashed HTML/SVG attrs → JSX camelCase. Dashed-but-unlisted (data-*, aria-*,
// unknown) stays as-is; class is a plain rename; style is special-cased in
// convertAttr (value → object literal).
const ATTR_MAP = new Map(Object.entries({
  "accesskey": "accessKey",
  "accept-charset": "acceptCharset",
  "allowfullscreen": "allowFullScreen",
  "autocomplete": "autoComplete",
  "autofocus": "autoFocus",
  "autoplay": "autoPlay",
  "class": "className",
  "clip-path": "clipPath",
  "clip-rule": "clipRule",
  "colspan": "colSpan",
  "contenteditable": "contentEditable",
  "crossorigin": "crossOrigin",
  "charset": "charSet",
  "datetime": "dateTime",
  "dominant-baseline": "dominantBaseline",
  "enctype": "encType",
  "fetchpriority": "fetchPriority",
  "fill-opacity": "fillOpacity",
  "fill-rule": "fillRule",
  "font-family": "fontFamily",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  "for": "htmlFor",
  "http-equiv": "httpEquiv",
  "hreflang": "hrefLang",
  "imagesizes": "imageSizes",
  "imagesrcset": "imageSrcSet",
  "inputmode": "inputMode",
  "itemid": "itemId",
  "itemprop": "itemProp",
  "itemref": "itemRef",
  "itemscope": "itemScope",
  "itemtype": "itemType",
  "letter-spacing": "letterSpacing",
  "maxlength": "maxLength",
  "minlength": "minLength",
  "nomodule": "noModule",
  "novalidate": "noValidate",
  "playsinline": "playsInline",
  "readonly": "readOnly",
  "referrerpolicy": "referrerPolicy",
  "rowspan": "rowSpan",
  "spellcheck": "spellCheck",
  "srcset": "srcSet",
  "stroke-dasharray": "strokeDasharray",
  "stroke-dashoffset": "strokeDashoffset",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-miterlimit": "strokeMiterlimit",
  "stroke-opacity": "strokeOpacity",
  "stroke-width": "strokeWidth",
  "tabindex": "tabIndex",
  "text-anchor": "textAnchor",
  "usemap": "useMap",
  "vector-effect": "vectorEffect",
  "word-spacing": "wordSpacing",
}));
// Namespaced attrs (lowercase lookup): xlink:href→xlinkHref per kit brief.
const NAMESPACED = new Map([["xlink:href", "xlinkHref"], ["xml:lang", "xmlLang"], ["xml:space", "xmlSpace"]]);
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
// Strict HTML/SVG tag-name grammar: a leading letter followed by letters,
// digits or hyphens (custom elements). Anything else (braces, quotes, parens,
// semicolons) is not a tag name and must never be emitted as JSX syntax.
const HTML_TAG_NAME = /^[a-zA-Z][a-zA-Z0-9-]*$/;
// Local public refs (`assets/x`, `./assets/x`) must be root-absolute in the
// Next project; remote URLs and already-absolute paths stay untouched.
const ABSOLUTE_URL = /^(?:https?:|\/\/|\/|#|data:)/i;
const rewriteLocalUrl = (url: string): string =>
  url === "" || ABSOLUTE_URL.test(url) ? url : `/${url.replace(/^\.\//, "")}`;
const rewriteLocalAssetUrl = (url: string): string =>
  /(?:^|\/)\.\.(?:\/|$)/.test(url.split(/[?#]/)[0] ?? "") ? url : rewriteLocalUrl(url);
const ASSET_URL_ATTRS = new Set(["srcset", "imagesrcset", "poster"]);

// SVG elements whose HTML-parser DOM name differs from the JSX/camelCase name
// — <clippath> from lowercased captures is a compile error in TSX.
const SVG_TAG_FIXES = new Map(Object.entries({
  clippath: "clipPath",
  foreignobject: "foreignObject",
  lineargradient: "linearGradient",
  radialgradient: "radialGradient",
  gradienttransform: "gradientTransform",
  textpath: "textPath",
  fecolormatrix: "feColorMatrix",
  fecomposite: "feComposite",
  fegaussianblur: "feGaussianBlur",
  feblend: "feBlend",
  feoffset: "feOffset",
  femerge: "feMerge",
  femergenode: "feMergeNode",
  floodcolor: "floodColor",
  floodopacity: "floodOpacity",
}));

// JSX forbids namespaced attributes — capture packs' verbatim svg strings
// carry them, so strip to local name or map to jsxHref.
const NAMESPACED_DROP = /^(?:xmlns|xlink|xml):/i;

// kebab-case css property → camelCase style key; the `-ms-` vendor prefix is
// the one React types spell lowercase (`msTransform`, not `MsTransform`).
const cssKeyToJsx = (k: string): string => {
  const key = k.trim();
  const normalized = key.toLowerCase().startsWith("-ms-") ? `ms-${key.slice(4)}` : key;
  return normalized.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
};

// React CSSProperties rejects "!important" suffixes; live inline styles carry them.
const stripImportant = (v: string): string => v.replace(/\s*!important\s*$/i, "");

// A declaration name is emitted into a JS object literal, so only plain CSS
// property names are allowed: a single optional vendor prefix plus a letter,
// or a custom property. Anything else (`[globalThis.x=1]`, `*zoom`, `{color`,
// `'foo bar`) is dropped instead of becoming a computed key. Custom properties
// are a CSS ident after `--` and may be non-ASCII (`--色`), which is safe
// because every key is JSON-quoted.
const CUSTOM_PROPERTY = /^--[^\s:;{}()"']+$/;
const PLAIN_PROPERTY = /^-?[a-zA-Z][\w-]*$/;

// Declarations split on a `;` OUTSIDE quotes and parens: url("a;b.png"),
// content: "x;y" and data URIs are one declaration each.
const splitCssDeclarations = (css: string): string[] => {
  const parts: string[] = [];
  let quote = "";
  let depth = 0;
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i] ?? "";
    if (quote !== "") {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === ";" && depth === 0) {
      parts.push(css.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(css.slice(start));
  return parts.map((d) => d.trim()).filter(Boolean);
};

// style="a: 1; b: 2" → object-literal body (split ; then FIRST : — url values
// contain colons); convertAttr wraps it in {{ }}. Every key is JSON-quoted (a
// bare name is also a JS expression), and custom properties additionally need
// the CSSProperties cast. Attribute values are HTML, so entities are decoded
// before parsing; a fragment without a property name, or a name that is not a
// plain CSS property, is dropped rather than emitted.
const styleToObject = (css: string): { body: string; custom: boolean } => {
  let custom = false;
  const body = splitCssDeclarations(stripCssComments(decodeAttr(css)))
    .flatMap((d) => {
      const i = d.indexOf(":");
      const key = i <= 0 ? "" : d.slice(0, i).trim();
      const isCustom = CUSTOM_PROPERTY.test(key);
      if (!isCustom && !PLAIN_PROPERTY.test(key)) return [];
      if (isCustom) custom = true;
      const name = isCustom ? key : cssKeyToJsx(key);
      return [`${JSON.stringify(name)}: ${JSON.stringify(stripImportant(d.slice(i + 1).trim()))}`];
    })
    .join(", ");
  return { body, custom };
};

// A JSX attribute name is a bare identifier-like name: letters, digits, `_`,
// `$` and `-` (`data-slot`, `aria-label`, `className`) all parse. HTML names may
// also contain `.` or `:` (`data-foo.bar` is legal HTML but a TS parse error as
// JSX, and `a:b` is an unsupported React namespace), so only those carry through
// a quoted, spread object instead.
const JSX_PROP_NAME = /^[A-Za-z_$][\w$-]*$/;
// Canonical camelCase spellings React/JSX expects for SVG + preserved JSX
// names. HTML attribute names are case-insensitive, so uppercase/mixed capture
// noise normalizes through this table; unknown mixed-case names lowercase.
const SVG_CAMEL_ATTRS = [
  "className",
  "htmlFor",
  "viewBox",
  "preserveAspectRatio",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "clipPathUnits",
  "maskUnits",
  "maskContentUnits",
  "markerWidth",
  "markerHeight",
  "markerUnits",
  "refX",
  "refY",
  "stdDeviation",
  "baseFrequency",
  "numOctaves",
  "tableValues",
  "kernelMatrix",
  "filterUnits",
  "primitiveUnits",
  "startOffset",
  "textLength",
  "lengthAdjust",
  "pathLength",
  "attributeName",
  "attributeType",
  "repeatCount",
  "repeatDur",
  "keyTimes",
  "keySplines",
  "calcMode",
  "requiredFeatures",
  "requiredExtensions",
  "systemLanguage",
  "zoomAndPan",
  "xlinkHref",
];
const SVG_CAMEL_BY_LOWER = new Map(SVG_CAMEL_ATTRS.map((n) => [n.toLowerCase(), n]));
const canonicalAttrName = (rawName: string): string => {
  const key = rawName.toLowerCase();
  const mapped = ATTR_MAP.get(key) ?? NAMESPACED.get(key) ?? SVG_CAMEL_BY_LOWER.get(key);
  if (mapped) return mapped;
  return /[A-Z]/.test(rawName) ? key : rawName;
};
// A raw attribute is newline-normalized by the HTML parser *before* entities
// are decoded, so a literal CR/CRLF is LF; only `&#13;`/`&#xD;` yields U+000D.
const normalizeNewlines = (text: string): string => text.replace(/\r\n?/g, "\n");
const decodeAttr = (raw: string): string => decodeHTMLAttribute(normalizeNewlines(raw));

// Spread values are JS, not JSX: a JSX string literal decodes HTML entities and
// keeps backslashes/newlines verbatim, a JS one does neither. So decode the
// captured attribute text with the browser-equivalent HTML attribute decoder
// (`&copy;`, `&nbsp;`, `&#x80;` → `€`, case-sensitive `&Amp;` stays literal)
// and re-emit it as a JSON literal.
const jsString = (raw: string): string => {
  const text = normalizeNewlines(raw);
  return JSON.stringify(text.includes("&") ? decodeHTMLAttribute(text) : text);
};

// Every spread value is a string: an empty or valueless HTML attribute is ""
// in the DOM, and React would render `true` as the text "true".
const spreadAttr = (name: string, raw: string): string =>
  `{...{${JSON.stringify(name)}: ${jsString(raw)}}}`;

interface ParsedAttr {
  name: string;
  eq: string; // "" for bare attrs; otherwise whitespace + "=" + whitespace
  value: string | null; // null for bare attrs; inner text for quoted/unquoted
  quote: '"' | "'" | ""; // "" marks an unquoted value
}

// Quote-aware HTML attribute scanner. Handles double/single-quoted values,
// unquoted values (terminated by whitespace/`>`), and valueless attributes.
const parseAttrs = (body: string): ParsedAttr[] => {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  const n = body.length;
  while (i < n) {
    while (i < n && /[\s/]/.test(body[i] ?? "")) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(body[i] ?? "")) i += 1;
    const name = body.slice(nameStart, i);
    if (name === "") {
      i += 1;
      continue;
    }
    const eqStart = i;
    let j = i;
    while (j < n && /\s/.test(body[j] ?? "")) j += 1;
    if (body[j] !== "=") {
      attrs.push({ name, eq: "", value: null, quote: "" });
      i = j;
      continue;
    }
    j += 1;
    while (j < n && /\s/.test(body[j] ?? "")) j += 1;
    const eq = body.slice(eqStart, j);
    let value = "";
    let quote: '"' | "'" | "" = "";
    if (body[j] === '"' || body[j] === "'") {
      quote = body[j] as '"' | "'";
      j += 1;
      const vStart = j;
      while (j < n && body[j] !== quote) j += 1;
      value = body.slice(vStart, j);
      if (j < n) j += 1;
    } else {
      const vStart = j;
      while (j < n && !/[\s>]/.test(body[j] ?? "")) j += 1;
      value = body.slice(vStart, j);
    }
    attrs.push({ name, eq, value, quote });
    i = j;
  }
  return attrs;
};

export interface HtmlToJsxOptions {
  // Rebase local srcset/imagesrcset/poster refs to root-absolute paths (Next
  // rebuild sections keep assets in public/, matching head-link rewriting).
  rewriteAssetUrls?: boolean;
  // Preserve the rehost page's internal <SectionNN /> component markers while
  // ordinary mixed-case HTML tags lowercase to intrinsic JSX elements.
  keepSectionMarkers?: boolean;
}

const rewriteAssetAttr = (key: string, value: string): string =>
  key === "srcset" || key === "imagesrcset" ? rewriteSrcsetUrls(value, rewriteLocalAssetUrl) : rewriteLocalAssetUrl(value);

// One attribute: rename per table; style's value becomes an object literal;
// className / data-* / aria-* / unknown attrs pass through unchanged. Inline
// on* handlers never reach React (string handlers are not executable there);
// they are dropped and reported through the optional warning sink.
const convertAttr = (a: ParsedAttr, warn?: (message: string) => void, options?: HtmlToJsxOptions): string => {
  const rawName = a.name;
  const key = rawName.toLowerCase();
  if (/^on[a-z]/i.test(rawName)) {
    warn?.(sanitizeWarning(`jsx: dropped inline event handler ${rawName}`));
    return "";
  }
  if (key === "srcdoc") {
    // srcdoc is a nested HTML document whose scripts/handlers execute in the
    // iframe; never preserve it through either the JSX or opaque emitter.
    warn?.(sanitizeWarning("jsx: dropped srcdoc attribute"));
    return "";
  }
  if (a.value === null) {
    // Bare HTML crossorigin means "anonymous"; React types it as a string.
    if (key === "crossorigin") return 'crossOrigin="anonymous"';
    const name = canonicalAttrName(rawName);
    return JSX_PROP_NAME.test(name) ? name : spreadAttr(name, "");
  }
  const value =
    options?.rewriteAssetUrls && ASSET_URL_ATTRS.has(key) ? rewriteAssetAttr(key, a.value) : a.value;
  if (NAMESPACED_DROP.test(key)) {
    // xlink:href carries the reference — keep it as JSX's xlinkHref; other
    // namespaced attrs (xmlns:*, xml:*) are inert in React and get dropped.
    if (key !== "xlink:href") return "";
    if (a.quote === "") return `xlinkHref={${JSON.stringify(normalizeNewlines(value))}}`;
    return `xlinkHref${a.eq}${a.quote}${value}${a.quote}`;
  }
  if (key === "style") {
    const style = styleToObject(a.value);
    // Nothing parseable left: an empty style object is noise, so drop the attr.
    if (style.body === "") return "";
    return `style={{ ${style.body} }${style.custom ? " as React.CSSProperties" : ""}}`;
  }
  const name = canonicalAttrName(rawName);
  const original = value;
  const raw = normalizeNewlines(original);
  if (!JSX_PROP_NAME.test(name)) return spreadAttr(name, raw);
  const decoded = raw.includes("&") ? decodeHTMLAttribute(raw) : raw;
  if (a.quote === "") {
    // Unquoted HTML values need a JSX literal/expression; prefer a quoted
    // literal when the value is unchanged and safe, else hand React the
    // browser-decoded JS string.
    return decoded === original && !/["<]/.test(decoded)
      ? `${name}${a.eq}"${decoded}"`
      : `${name}={${JSON.stringify(decoded)}}`;
  }
  // JSX string literals decode entities with JSX rules, not HTML attribute
  // rules (`&#128;` becomes U+0080, not `€`). When the browser decoder (or the
  // parser's newline normalization) changes the text, hand React the decoded
  // plain JS string (once — JSX is bypassed); otherwise keep the bare literal
  // shape. `style` has its own decoder above.
  return decoded === original
    ? `${name}${a.eq}${a.quote}${original}${a.quote}`
    : `${name}={${JSON.stringify(decoded)}}`;
};

const hasPreservedWhitespace = (attrs: ParsedAttr[]): boolean =>
  attrs.some((a) => {
    const key = a.name.toLowerCase();
    if (key === "xml:space") return (a.value ?? "").trim().toLowerCase() === "preserve";
    if (key !== "style" || a.value === null) return false;
    return /white-space\s*:\s*(?:pre|pre-wrap|pre-line|break-spaces)\b/i.test(decodeAttr(a.value));
  });

/**
 * Pure + deterministic: generator HTML → JSX text (kit jsx.mjs port). Optional
 * `warn` receives one message per dropped inline on* handler.
 */
export function htmlToJsx(html: string, warn?: (message: string) => void, options?: HtmlToJsxOptions): string {
  // comments first so their contents can never look like markup
  const noComments = String(html ?? "").replace(/<!--[\s\S]*?-->/g, "");
  let out = "";
  let i = 0;
  // One frame per open non-void element carries whether its text preserves
  // whitespace, so closing a nested same-tag element pops only its own frame.
  const frames: Array<{ tag: string; preserve: boolean }> = [];
  const inPreserve = (): boolean => frames.some((f) => f.preserve);
  const emitEscapedMarkup = (raw: string): void => {
    if (raw === "") return;
    // Escape every code unit (entities in text, \u escapes in a JS string) so
    // hostile tag-name bytes can neither form JSX syntax nor survive verbatim.
    if (inPreserve()) {
      let escaped = "";
      for (let k = 0; k < raw.length; k += 1) {
        escaped += `\\u${(raw.charCodeAt(k) >>> 0).toString(16).padStart(4, "0")}`;
      }
      out += `{"${escaped}"}`;
      return;
    }
    let escaped = "";
    for (let k = 0; k < raw.length; k += 1) {
      escaped += `&#x${(raw.charCodeAt(k) >>> 0).toString(16)};`;
    }
    out += escaped;
  };
  const emitText = (text: string): void => {
    if (text === "") return;
    if (inPreserve()) {
      const decoded = decodeHTML(normalizeNewlines(text));
      if (decoded !== "") out += `{${JSON.stringify(decoded)}}`;
      return;
    }
    out += text.replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
  };
  while (i < noComments.length) {
    const lt = noComments.indexOf("<", i);
    if (lt === -1) {
      emitText(noComments.slice(i));
      break;
    }
    emitText(noComments.slice(i, lt));
    let j = lt + 1;
    const slash = noComments[j] === "/";
    if (slash) j += 1;
    if (!/[a-zA-Z]/.test(noComments[j] ?? "")) {
      // Not a tag (`<` in text): escape it or TSX parses the literal `<` as
      // the start of an expression/tag; the entity renders identically.
      out += "&lt;";
      i = lt + 1;
      continue;
    }
    const nameStart = j;
    while (j < noComments.length && !/[\s>/]/.test(noComments[j]!)) j += 1;
    const name = noComments.slice(nameStart, j);
    // Quote-aware end: `>` closes the tag only outside a quoted value.
    let q = j;
    let quote = "";
    for (; q < noComments.length; q += 1) {
      const ch = noComments[q]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (!HTML_TAG_NAME.test(name)) {
      // Invalid/hostile tag name: escape it as text instead of emitting raw
      // tag-name bytes into JSX (which could parse as spread expressions).
      // Find the candidate's own closing ">" quote-aware so a quoted ">"
      // inside the hostile name does not split it.
      let end = lt + 1;
      let rawQuote = "";
      for (; end < noComments.length; end += 1) {
        const ch = noComments[end]!;
        if (rawQuote !== "") {
          if (ch === rawQuote) rawQuote = "";
        } else if (ch === '"' || ch === "'") {
          rawQuote = ch;
        } else if (ch === ">") {
          break;
        }
      }
      const closed = end < noComments.length;
      emitEscapedMarkup(noComments.slice(lt, closed ? end + 1 : noComments.length));
      i = closed ? end + 1 : noComments.length;
      continue;
    }
    if (q >= noComments.length) {
      // Unterminated tag: emit the rest untouched (text braces escaped).
      out += noComments.slice(lt).replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
      break;
    }
    const lower = name.toLowerCase();
    const fixed =
      SVG_TAG_FIXES.get(lower) ??
      (options?.keepSectionMarkers === true && /^Section\d+$/.test(name) ? name : lower);
    if (slash) {
      if (!VOID_TAGS.has(lower)) {
        let match = -1;
        for (let k = frames.length - 1; k >= 0; k -= 1) {
          if (frames[k]?.tag === lower) {
            match = k;
            break;
          }
        }
        // Unmatched close tags are ignored (browser parse behavior) instead of
        // emitting a stray JSX closing tag.
        if (match !== -1) {
          frames.splice(match, 1);
          out += `</${fixed}>`;
        }
      }
      i = q + 1;
      continue;
    }
    let body = noComments.slice(j, q);
    const trimmed = body.replace(/\s+$/, "");
    const selfClosed = trimmed.endsWith("/");
    if (selfClosed) body = trimmed.slice(0, -1);
    // Only the whitespace *between* attributes normalizes; anything inside a
    // value is data (a browser keeps "one  two" verbatim).
    const attrs = parseAttrs(body);
    const converted = attrs
      .map((a) => convertAttr(a, warn, options))
      .filter(Boolean)
      .join(" ");
    const voidLike = selfClosed || VOID_TAGS.has(lower);
    out += `<${fixed}${converted ? " " + converted : ""}${voidLike ? "/>" : ">"}`;
    i = q + 1;
    if (voidLike) continue;
    if (lower === "textarea") {
      // RCDATA: raw text until </textarea>, entities decoded, no nested tags.
      const closeRe = /<\/textarea\s*>/gi;
      closeRe.lastIndex = i;
      const close = closeRe.exec(noComments);
      if (close) {
        let raw = normalizeNewlines(noComments.slice(i, close.index));
        if (raw.startsWith("\n")) raw = raw.slice(1); // HTML parser drops first LF
        const decoded = decodeHTML(raw);
        if (decoded !== "") out += `{${JSON.stringify(decoded)}}`;
        out += "</textarea>";
        i = close.index + close[0].length;
      }
      continue;
    }
    if (lower === "pre") {
      // HTML parser drops one leading LF immediately after <pre>.
      if (noComments.startsWith("\r\n", i)) i += 2;
      else if (noComments.startsWith("\n", i)) i += 1;
    }
    frames.push({ tag: lower, preserve: lower === "pre" || hasPreservedWhitespace(attrs) });
  }
  return out;
}

const j = (obj: object): string => JSON.stringify(obj, null, 2) + "\n";

const REACT_STYLE_CAST = " as React.CSSProperties";
const reactStyleImport = (jsx: string): string =>
  jsx.includes(REACT_STYLE_CAST) ? 'import type React from "react";\n' : "";

const indent = (text: string, n: number): string =>
  text
    .split("\n")
    .map((l) => (l ? " ".repeat(n) + l : l))
    .join("\n");

// section bodies are html-indented; lift them one level to sit under `return (`
const indentBody = (body: string): string =>
  body
    .split("\n")
    .map((l, i) => (i === 0 ? l : "  " + l))
    .join("\n");

// Head stylesheet links / external tags ship verbatim in layout's head; void
// links are explicitly self-closed for JSX. The old `>`→` />` rewrite turned an
// already self-closed `<link ... />` into `<link ... / />` (D2-review M1).
const jsxSelfClose = (tag: string): string => tag.replace(/\s*\/?>$/, " />");

// Attribute source text is decoded with HTML rules on read; when a rewritten
// unquoted value must gain quotes, re-encode `&` and `"` so a value carrying
// its own quotes can never break out into a new attribute (onerror, ...).
const escapeQuotedAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

const rewriteUrlAttr = (
  full: string,
  prefix: string,
  dq: string | undefined,
  sq: string | undefined,
  unq: string | undefined,
  srcset: boolean,
): string => {
  if (unq !== undefined) {
    const decoded = decodeHTMLAttribute(unq);
    const next = srcset ? rewriteSrcsetUrls(decoded, rewriteLocalAssetUrl) : rewriteLocalAssetUrl(decoded);
    if (next === decoded) return full;
    return `${prefix}"${escapeQuotedAttr(next)}"`;
  }
  const value = dq ?? sq ?? "";
  const next = srcset ? rewriteSrcsetUrls(value, rewriteLocalAssetUrl) : rewriteLocalAssetUrl(value);
  if (next === value) return full;
  if (dq !== undefined) return `${prefix}"${next}"`;
  return `${prefix}'${next}'`;
};
const rewriteLocalUrlTag = (tag: string): string =>
  tag
    .replace(
      /(\b(?:src|href|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+))/gi,
      (full, prefix: string, dq: string | undefined, sq: string | undefined, unq: string | undefined) =>
        rewriteUrlAttr(full, prefix, dq, sq, unq, false),
    )
    .replace(
      /(\b(?:srcset|imagesrcset)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+))/gi,
      (full, prefix: string, dq: string | undefined, sq: string | undefined, unq: string | undefined) =>
        rewriteUrlAttr(full, prefix, dq, sq, unq, true),
    );

const JS_SCRIPT_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);

// Reads opening-tag attributes with the quote/unquoted-aware scanner so
// `<script src=./app.js>` and `<script type=module>` classify correctly.
const scriptAttrs = (open: string): Map<string, string> => {
  const body = open.replace(/^<script\b/i, "").replace(/\s*\/?>$/, "");
  const attrs = new Map<string, string>();
  for (const a of parseAttrs(body)) {
    const key = a.name.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, a.value ?? "");
  }
  return attrs;
};
const scriptSrc = (open: string): string => scriptAttrs(open).get("src") ?? "";

// SSR-safe inline script for rebuild sections/head; generic rehost output keeps
// its scripts raw inside section HTML or at body end. Module scripts keep their
// type attribute so module semantics (imports/strict scope) survive SSR output.
const jsxInlineScript = (js: string, type = ""): string =>
  `<script${type ? ` type=${JSON.stringify(type)}` : ""} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(js).replace(/</g, "\\u003c")} }} />`;

// A cascade-pinned <style> block stays in layout head at its captured position
// instead of moving to globals.css. Its opening tag goes through htmlToJsx so
// attributes are converted and handlers dropped; the CSS body is raw.
const jsxHeadStyleBlock = (tag: string, warn?: (message: string) => void): string => {
  const open = /^<style\b(?:"[^"]*"|'[^']*'|[^'">])*>/i.exec(tag)?.[0] ?? "";
  const close = /<\/style\s*>$/i.exec(tag);
  const body = tag.slice(open.length, close ? tag.length - close[0].length : tag.length);
  const converted = htmlToJsx(`${open}</style>`, warn);
  const headTag = converted.replace(/>\s*<\/style>$/, "");
  return `${headTag} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(body).replace(/</g, "\\u003c")} }} />`;
};

// Inline scripts/styles nested inside a section survive conversion as
// executable/raw SSR tags. Token passes keep their bodies out of htmlToJsx's
// text escaping (CSS `>` selectors and JS would otherwise break JSX parsing).
const styleMediaAttr = (attrs: string): string => {
  let i = 0;
  while (i < attrs.length) {
    while (i < attrs.length && /[\s/]/.test(attrs[i] ?? "")) i += 1;
    let name = "";
    while (i < attrs.length && !/[\s=/>]/.test(attrs[i] ?? "")) {
      name += attrs[i] ?? "";
      i += 1;
    }
    if (name === "") {
      i += 1;
      continue;
    }
    while (i < attrs.length && /\s/.test(attrs[i] ?? "")) i += 1;
    let value = "";
    if (attrs[i] === "=") {
      i += 1;
      while (i < attrs.length && /\s/.test(attrs[i] ?? "")) i += 1;
      const q = attrs[i];
      if (q === '"' || q === "'") {
        i += 1;
        const begin = i;
        while (i < attrs.length && attrs[i] !== q) i += 1;
        value = attrs.slice(begin, i);
        if (attrs[i] === q) i += 1;
      } else {
        const begin = i;
        while (i < attrs.length && !/[\s>]/.test(attrs[i] ?? "")) i += 1;
        value = attrs.slice(begin, i);
      }
    }
    if (name.toLowerCase() === "media") return decodeHTMLAttribute(value).trim();
  }
  return "";
};

const warnHandlersInAttrs = (attrs: string, warn?: (message: string) => void): void => {
  for (const m of attrs.matchAll(/(?:^|\s)(on[a-z][\w:-]*)\s*=/gi)) {
    warn?.(sanitizeWarning(`jsx: dropped inline event handler ${m[1] ?? ""}`));
  }
};

const isHtmlSpace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";

// Index of the ">" that closes the tag opened at `start`, mirroring the HTML
// tokenizer's tag/attribute grammar (quotes only delimit values when they
// appear in attribute value position; quotes inside attribute names or
// unquoted values are ordinary name/value characters). Returns -1 when the
// tag runs to EOF without closing.
const htmlTagEnd = (html: string, start: number): number => {
  let i = start + 1;
  if (html[i] === "/") i += 1;
  while (i < html.length && !isHtmlSpace(html[i]) && html[i] !== "/" && html[i] !== ">") i += 1;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === ">") return i;
    if (isHtmlSpace(ch) || ch === "/") {
      i += 1;
      continue;
    }
    // Attribute name: the first character is always part of the name (an "="
    // in before-attribute-name position starts the name, per the tokenizer).
    i += 1;
    while (i < html.length && !isHtmlSpace(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i += 1;
    while (i < html.length && isHtmlSpace(html[i])) i += 1;
    if (html[i] === "=") {
      i += 1;
      while (i < html.length && isHtmlSpace(html[i])) i += 1;
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        if (close === -1) return -1;
        i = close + 1;
      } else {
        while (i < html.length && !isHtmlSpace(html[i]) && html[i] !== ">") i += 1;
      }
    }
  }
  return -1;
};

// End index (just past the comment) for a comment opened with "<!--" at
// `start`, following the HTML tokenizer comment states: `<!-->`, `<!--->`,
// `-->`, `--!>`, and nested `<!-->` all close the comment where a browser does.
const htmlCommentEnd = (html: string, start: number): number => {
  let i = start + 4;
  let state = "start";
  while (i < html.length) {
    const ch = html[i]!;
    switch (state) {
      case "start":
        if (ch === "-") { state = "startDash"; i += 1; }
        else if (ch === ">") return i + 1;
        else state = "comment";
        break;
      case "startDash":
        if (ch === "-") { state = "end"; i += 1; }
        else if (ch === ">") return i + 1;
        else state = "comment";
        break;
      case "comment":
        if (ch === "<") { state = "lessThan"; i += 1; }
        else if (ch === "-") { state = "endDash"; i += 1; }
        else i += 1;
        break;
      case "lessThan":
        if (ch === "!") { state = "lessThanBang"; i += 1; }
        else if (ch === "<") { i += 1; }
        else state = "comment";
        break;
      case "lessThanBang":
        if (ch === "-") { state = "lessThanBangDash"; i += 1; }
        else state = "comment";
        break;
      case "lessThanBangDash":
        state = ch === "-" ? "lessThanBangDashDash" : "endDash";
        if (ch === "-") i += 1;
        break;
      case "lessThanBangDashDash":
        state = "end";
        break;
      case "endDash":
        if (ch === "-") { state = "end"; i += 1; }
        else state = "comment";
        break;
      case "end":
        if (ch === ">") return i + 1;
        if (ch === "!") { state = "endBang"; i += 1; }
        else if (ch === "-") i += 1;
        else state = "comment";
        break;
      case "endBang":
        if (ch === ">") return i + 1;
        if (ch === "-") { state = "endDash"; i += 1; }
        else state = "comment";
        break;
    }
  }
  return html.length;
};

// Rewrites one raw opening tag's attributes (handlers and srcdoc dropped;
// local srcset/imagesrcset/poster refs rebased) while preserving the rest of
// the tag bytes. Used for opaque innerHTML strings where JSX conversion never
// runs. Scanning follows the HTML tokenizer's attribute grammar so a hostile
// value can never be split differently by the sanitizer and the browser.
const rewriteOpeningTag = (tag: string, warn?: (message: string) => void): string => {
  const bodyEnd = tag.length - 1; // trailing ">"
  let i = 1;
  while (i < bodyEnd && !isHtmlSpace(tag[i]) && tag[i] !== "/" && tag[i] !== ">") i += 1;
  let out = tag.slice(0, i);
  while (i < bodyEnd) {
    const wsStart = i;
    while (i < bodyEnd && isHtmlSpace(tag[i])) i += 1;
    if (i >= bodyEnd) {
      out += tag.slice(wsStart, i);
      break;
    }
    if (tag[i] === "/") {
      out += tag.slice(wsStart, i + 1);
      i += 1;
      continue;
    }
    const attrStart = i;
    i += 1;
    while (i < bodyEnd && !isHtmlSpace(tag[i]) && tag[i] !== "=" && tag[i] !== "/" && tag[i] !== ">") i += 1;
    const name = tag.slice(attrStart, i);
    let j = i;
    while (j < bodyEnd && isHtmlSpace(tag[j])) j += 1;
    let value: string | null = null;
    let valueStart = -1;
    let valueEnd = -1;
    let quoted = false;
    if (tag[j] === "=") {
      j += 1;
      while (j < bodyEnd && isHtmlSpace(tag[j])) j += 1;
      if (tag[j] === '"' || tag[j] === "'") {
        const q = tag[j]!;
        quoted = true;
        j += 1;
        valueStart = j;
        while (j < bodyEnd && tag[j] !== q) j += 1;
        valueEnd = j;
        if (j < bodyEnd) j += 1;
      } else {
        valueStart = j;
        while (j < bodyEnd && !isHtmlSpace(tag[j]) && tag[j] !== ">") j += 1;
        valueEnd = j;
      }
      value = tag.slice(valueStart, valueEnd);
      i = j;
    } else {
      i = j;
    }
    const lower = name.toLowerCase();
    if (/^on[a-z]/i.test(name)) {
      warn?.(sanitizeWarning(`jsx: dropped inline event handler ${name}`));
      continue;
    }
    if (lower === "srcdoc") {
      warn?.(sanitizeWarning("jsx: dropped srcdoc attribute"));
      continue;
    }
    let replacement: string | null = null;
    if (value !== null && ASSET_URL_ATTRS.has(lower)) {
      if (quoted) {
        const next = rewriteAssetAttr(lower, value);
        if (next !== value) replacement = `${tag.slice(attrStart, valueStart)}${next}${tag.slice(valueEnd, i)}`;
      } else {
        const decoded = decodeHTMLAttribute(value);
        const next = rewriteAssetAttr(lower, decoded);
        if (next !== decoded) {
          replacement = `${tag.slice(attrStart, valueStart)}"${escapeQuotedAttr(next)}"${tag.slice(valueEnd, i)}`;
        }
      }
    }
    out += tag.slice(wsStart, attrStart) + (replacement ?? tag.slice(attrStart, i));
  }
  out += ">";
  return out;
};

const OPAQUE_RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);

// Foreign content (SVG/MathML) never enters the HTML raw-text states for
// script/style/textarea/iframe: a `<script><img onerror>` inside `<svg>` is
// parsed as markup by the browser, so handlers there must go through the tag
// scanner. Integration points can switch parsing back and forth inside a
// foreign subtree, so once one opens we stay conservative to the end.
const FOREIGN_ROOTS = new Set(["svg", "math"]);
const FOREIGN_INTEGRATION = new Set([
  "foreignobject",
  "desc",
  "title",
  "annotation-xml",
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
]);

// Opaque innerHTML keeps executing HTML/CSS/JS untouched except that inline
// on* attributes and srcdoc are stripped and local asset refs are rebased.
// Comments, bogus comments and raw-text end tags are delimited exactly where
// the HTML tokenizer ends them so live markup after them is still sanitized.
// Script/style raw-text bodies are copied verbatim (never attribute-scanned)
// outside foreign content.
const sanitizeOpaqueHtml = (html: string, warn?: (message: string) => void): string => {
  let out = "";
  let i = 0;
  const foreignStack: string[] = [];
  let foreignSticky = false;
  const inForeign = (): boolean => foreignSticky || foreignStack.length > 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith("<!--", lt)) {
      const next = htmlCommentEnd(html, lt);
      out += html.slice(lt, next);
      i = next;
      continue;
    }
    const lead = html[lt + 1] ?? "";
    if (lead === "!" || lead === "?" || (lead === "/" && !/[a-zA-Z]/.test(html[lt + 2] ?? ""))) {
      // Bogus comments (and DOCTYPE/processing instructions) end at the first
      // ">" regardless of quotes.
      const gt = html.indexOf(">", lt + 1);
      const next = gt === -1 ? html.length : gt + 1;
      out += html.slice(lt, next);
      i = next;
      continue;
    }
    if (lead === "/") {
      const gt = htmlTagEnd(html, lt);
      if (gt === -1) {
        out += html.slice(lt);
        break;
      }
      const closeTag = html.slice(lt, gt + 1);
      out += closeTag;
      i = gt + 1;
      if (!foreignSticky && foreignStack.length > 0) {
        const closeName = /^<\/\s*([a-zA-Z][^\s/>]*)/.exec(closeTag)?.[1]?.toLowerCase() ?? "";
        const at = foreignStack.lastIndexOf(closeName);
        if (at !== -1) foreignStack.splice(at);
      }
      continue;
    }
    if (!/[a-zA-Z]/.test(lead)) {
      out += "<";
      i = lt + 1;
      continue;
    }
    const gt = htmlTagEnd(html, lt);
    if (gt === -1) {
      out += html.slice(lt);
      break;
    }
    const rawTag = html.slice(lt, gt + 1);
    out += rewriteOpeningTag(rawTag, warn);
    i = gt + 1;
    let nameEnd = lt + 1;
    while (nameEnd <= gt && !isHtmlSpace(html[nameEnd]) && html[nameEnd] !== "/" && html[nameEnd] !== ">") nameEnd += 1;
    const lower = html.slice(lt + 1, nameEnd).toLowerCase();
    // Only `/` directly before `>` sets the tokenizer self-closing flag; `<svg/ >`
    // is an open foreign root in browsers.
    const selfClosed = /\/>$/.test(rawTag);
    if (FOREIGN_ROOTS.has(lower)) {
      if (!foreignSticky && !selfClosed) foreignStack.push(lower);
    } else if (inForeign() && FOREIGN_INTEGRATION.has(lower)) {
      foreignSticky = true;
    }
    if (OPAQUE_RAW_TEXT.has(lower) && !selfClosed && !inForeign()) {
      // Raw/RCDATA end tags match `</name` followed by whitespace, "/" or ">"
      // (attributes are allowed on the end tag and do not stop recognition).
      const closeRe = new RegExp(`</${lower}(?=[\\t\\n\\f\\r />])`, "gi");
      closeRe.lastIndex = i;
      const close = closeRe.exec(html);
      if (!close) {
        out += html.slice(i);
        break;
      }
      const closeGt = htmlTagEnd(html, close.index);
      if (closeGt === -1) {
        out += html.slice(i);
        break;
      }
      out += html.slice(i, closeGt + 1);
      i = closeGt + 1;
    }
  }
  return out;
};

const sectionJsx = (html: string, warn?: (message: string) => void, options?: HtmlToJsxOptions): string => {
  const scripts: Array<{ js: string; type: string }> = [];
  const rawScripts: Array<{ open: string; body: string }> = [];
  const styles: Array<{ css: string; media: string }> = [];
  const marked = html
    .replace(
      /(<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>)([\s\S]*?)(<\/script\s*>)/gi,
      (full, open: string, attrs: string, body: string, close: string) => {
        const openAttrs = attrs ?? "";
        if (scriptSrc(open) !== "") return `${rewriteLocalUrlTag(open)}${body}${close}`;
        const type = (scriptAttrs(open).get("type") ?? "").toLowerCase().trim();
        if (!JS_SCRIPT_TYPES.has(type)) {
          rawScripts.push({ open, body });
          return `@@AW_RAW_${rawScripts.length - 1}@@`;
        }
        warnHandlersInAttrs(openAttrs, warn);
        scripts.push({ js: body.trim(), type });
        return `@@AW_INLINE_${scripts.length - 1}@@`;
      },
    )
    .replace(/<style\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/style\s*>/gi, (_, attrs: string, body: string) => {
      warnHandlersInAttrs(attrs, warn);
      const media = styleMediaAttr(attrs);
      styles.push({ css: body, media });
      return `@@AW_STYLE_${styles.length - 1}@@`;
    });
  // One pass so bodies inserted for one placeholder can never be rescanned for
  // another placeholder (script/JSON-LD bodies stay verbatim even if they
  // contain marker-like text).
  return htmlToJsx(marked, warn, options).replace(
    /@@AW_(INLINE|RAW|STYLE)_(\d+)@@/g,
    (marker, kind: string, index: string) => {
      const i = Number(index);
      if (kind === "INLINE") {
        const script = scripts[i];
        return script ? jsxInlineScript(script.js, script.type === "module" ? "module" : "") : marker;
      }
      if (kind === "RAW") {
        const raw = rawScripts[i];
        return raw ? jsxRawScript(htmlToJsx(raw.open, warn), raw.body) : marker;
      }
      const style = styles[i];
      if (!style) return marker;
      const mediaAttr = style.media === "" ? "" : ` media={${JSON.stringify(style.media)}}`;
      return jsxInlineScript(style.css).replace("<script", `<style${mediaAttr}`);
    },
  );
};

const layoutHeadTags = (tags: string[]): string =>
  tags.length ? `\n${tags.map((t) => indent(t, 8)).join("\n")}\n      ` : "";

// Head attribute read (head tags are never rewritten by htmlToJsx before this).
const headAttr = (tag: string, name: string): string =>
  new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(1).find(Boolean) ?? "";

const escapeHtmlText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const jsxRawScript = (open: string, body: string): string =>
  `${open.replace(/\s*\/?>$/, "")} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(body).replace(/</g, "\\u003c")} }} />`;

// Document head carried into layout.tsx in exact captured order: title, meta,
// links, data scripts, and executable scripts (their pre-paint positions). Local
// stylesheets were folded before the split; <style> blocks are skipped because
// their CSS ships through tokens/site.css.
const rehostHeadLines = (
  rehost: RehostSplit,
  name: string,
  authored: boolean,
  warn?: (message: string) => void,
): string[] => {
  const head = rehost.headHtml;
  const pinned = new Set(pinnedHeadStyles(head).map((p) => p.start));
  const lines: string[] = [];
  let hasTitle = false;
  let scriptIndex = 0;
  for (const m of head.matchAll(/<title\b[^>]*>[\s\S]*?<\/title\s*>|<meta\b[^>]*>|<link\b[^>]*>|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?<\/style\s*>/gi)) {
    const tag = m[0];
    if (/^<style/i.test(tag)) {
      // Pinned head <style> blocks keep their cascade position; moving them to
      // globals.css would land them after a later remote link.
      if (pinned.has(m.index ?? 0)) lines.push(jsxHeadStyleBlock(tag, warn));
      continue;
    }
    if (/^<title/i.test(tag)) {
      hasTitle = true;
      lines.push(htmlToJsx(escapeTitleTag(tag), warn));
      continue;
    }
    if (/^<meta/i.test(tag)) {
      // Next owns charset/viewport; carrying captured copies duplicates them.
      if (/\bcharset\s*=/i.test(tag) || /\bname\s*=\s*["']?viewport/i.test(tag)) continue;
      lines.push(jsxSelfClose(htmlToJsx(tag, warn)));
      continue;
    }
    if (/^<link/i.test(tag)) {
      lines.push(jsxSelfClose(htmlToJsx(rewriteLocalUrlTag(tag), warn)));
      continue;
    }
    const open = /^<script\b[^>]*>/i.exec(tag)?.[0] ?? "";
    const type = headAttr(open, "type").toLowerCase();
    if (JS_SCRIPT_TYPES.has(type)) {
      const entry = rehost.headScripts[scriptIndex];
      scriptIndex += 1;
      if (entry && (!authored || keepAuthoredHeadScript(entry))) lines.push(headScriptJsx(entry, warn));
      continue;
    }
    const body = /^<script\b[^>]*>([\s\S]*?)<\/script\s*>$/i.exec(tag)?.[1] ?? "";
    lines.push(jsxRawScript(htmlToJsx(open, warn), body));
  }
  if (!hasTitle) lines.unshift(htmlToJsx(`<title>${escapeHtmlText(name)}</title>`));
  return lines;
};

// Head scripts render as raw SSR tags in captured order. External head scripts
// keep their attributes and point at public/scripts; inline head scripts keep
// nonce/id/type through their captured attribute string.
const headScriptJsx = (entry: LoaderScript, warn?: (message: string) => void): string => {
  if (entry.kind === "external") {
    const url = entry.local ? `/scripts/${scriptFile(entry.src)}` : entry.src;
    return htmlToJsx(
      rewriteLocalUrlTag(
        entry.tag.replace(
          /(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\t\n\f\r >]+)/i,
          (_m, prefix: string) => `${prefix}"${url.replace(/"/g, "&quot;")}"`,
        ),
      ),
      warn,
    );
  }
  return jsxRawScript(htmlToJsx(`<script${entry.attrs ? ` ${entry.attrs}` : ""}>`, warn), entry.js);
};

// Rehost layout: document head metadata + head scripts in captured order, one
// client loader for body scripts (see SiteScripts).
interface DocumentTags {
  html: string; // JSX opening tag, converted through htmlToJsx
  body: string;
  react: boolean; // an inline document style needed the CSSProperties cast
  // U+000D cannot survive markup: a CR in the attribute text is newline-
  // normalized to LF by the HTML parser, and React has no character-reference
  // escape for attributes. Only when a document attribute actually holds a CR,
  // the layout restores it with one inline script (JSON-escaped, `<` as
  // \u003c). Empty string when nothing needs it.
  headScript: string;
  bodyScript: string;
}

// CR restore: static markup stays safe and correct without JS (CR simply reads
// as LF); with JS the exact parsed value is written back before first paint —
// head script for <html> attributes, first body child for <body> attributes.
const crRestoreScript = (target: "document.documentElement" | "document.body", pairs: Array<[string, string]>): string => {
  const entries = pairs
    .map(([name, raw]) => [name, decodeAttr(raw)] as const)
    .filter(([, value]) => value.includes("\r"));
  if (entries.length === 0) return "";
  const map = JSON.stringify(Object.fromEntries(entries)).replace(/</g, "\\u003c");
  const js = `(()=>{const e=${target};if(!e)return;const a=${map};for(const k in a)e.setAttribute(k,a[k])})()`;
  return `<script dangerouslySetInnerHTML={{ __html: ${JSON.stringify(js)} }} />`;
};

// The document's own opening tags as JSX. htmlToJsx does the class→className /
// style→object conversion; the attribute allowlist and escaping live in
// build-project's readDocumentAttrs.
const documentTags = (split: Split, warn?: (message: string) => void): DocumentTags => {
  const attrs = readDocumentAttrs(split.html);
  const jsx = (tag: "html" | "body"): string => {
    const pairs = attrs[tag];
    if (tag === "html" && !pairs.some(([name]) => name === "lang")) pairs.unshift(["lang", "en"]);
    if (pairs.length === 0) return `<${tag}>`;
    return htmlToJsx(
      `<${tag} ${pairs.map(([name, value]) => `${name}="${escapeDocumentAttr(value)}"`).join(" ")}>`,
      warn,
    );
  };
  const html = jsx("html");
  const body = jsx("body");
  return {
    html,
    body,
    react: `${html}${body}`.includes(REACT_STYLE_CAST),
    headScript: crRestoreScript("document.documentElement", attrs.html),
    bodyScript: crRestoreScript("document.body", attrs.body),
  };
};

const rehostLayout = (headLines: string[], cssImports: string[], components: string[], doc: DocumentTags): string => {
  const componentImport = components.map((c) => `import ${c} from "../components/${c}";`).join("\n");
  const componentTag = components.map((c) => `\n        <${c} />`).join("");
  return `${doc.react ? 'import type React from "react";\n' : ""}${cssImports.map((line) => `${line}\n`).join("")}import type { ReactNode } from "react";
${componentImport ? `${componentImport}\n\n` : ""}export default function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  return (
    ${doc.html}
      <head>${doc.headScript}${layoutHeadTags(headLines)}</head>
      ${doc.body}${doc.bodyScript}
        {children}${componentTag}
      </body>
    </html>
  );
}
`;
};

const rehostBody = (rehost: RehostSplit): string => {
  const { start, end } = bodyBounds(rehost.shell);
  return rehost.shell.slice(start, end);
};

const rehostPage = (rehost: RehostSplit, warn?: (message: string) => void): string => {
  const imports = rehost.sections.map((_, i) => `import ${nn(i)} from "../components/${nn(i)}";`).join("\n");
  const jsx = htmlToJsx(rehostBody(rehost), warn, { rewriteAssetUrls: true, keepSectionMarkers: true })
    .trim()
    .replace(/<(Section\d+)\/>/g, "<$1 />");
  const styleImport = reactStyleImport(jsx);
  return `${styleImport}${styleImport ? "\n" : ""}${imports}

export default function Page() {
  return (
    <>
${indent(jsx, 6)}
    </>
  );
}
`;
};

const rehostSection = (
  s: RebuildSection,
  i: number,
  authored: boolean,
  warn?: (message: string) => void,
): { content: string; warning: string } => {
  const header = `// ${nn(i)} — native rehost section #${s.id || "(id-less)"}; real JSX, no slots.\n`;
  const text = authored ? stripExecutableScripts(s.text) : s.text;
  const innerHtml = authored ? stripExecutableScripts(s.innerHtml) : s.innerHtml;
  // Mustache templates are the remaining bounded-converter gap: `{{…}}` is not
  // valid JSX text. CSS custom properties now convert correctly (quoted keys +
  // CSSProperties cast) and no longer force the opaque path.
  const mustache = /\{\{|\{%/.test(s.innerHtml);
  let jsx: string | null = null;
  if (!mustache) {
    try {
      jsx = htmlToJsx(text, warn, { rewriteAssetUrls: true });
    } catch {
      jsx = null;
    }
  }
  if (jsx !== null) {
    const styleImport = reactStyleImport(jsx);
    return {
      content: `${header}${styleImport}${styleImport ? "\n" : ""}export default function ${nn(i)}() {
  return (
    ${indent(jsx.trim(), 4)}
  );
}
`,
      warning: "",
    };
  }
  const open = htmlToJsx(s.startTag, warn, { rewriteAssetUrls: true }).replace(/\s*\/?>$/, "");
  const styleImport = reactStyleImport(open);
  const html = JSON.stringify(sanitizeOpaqueHtml(innerHtml, warn)).replace(/</g, "\\u003c");
  return {
    content: `${header}${styleImport}${styleImport ? "\n" : ""}export default function ${nn(i)}() {
  return (
    ${open} dangerouslySetInnerHTML={{ __html: ${html} }} />
  );
}
`,
    warning: `${nn(i)}: mustache/template syntax — shipped as opaque HTML (dangerouslySetInnerHTML)`,
  };
};

const siteScripts = (scripts: LoaderScript[]): string => {
  const entries = scripts
    .map((entry) =>
      entry.kind === "inline"
        ? `  { src: "", js: ${JSON.stringify(entry.js)}, type: ${JSON.stringify(entry.type)} },`
        : `  { src: ${JSON.stringify(entry.local ? `/scripts/${scriptFile(entry.src)}` : entry.src)}, js: "", type: ${JSON.stringify(entry.type)} },`,
    )
    .join("\n");
  return `"use client";

import { useEffect } from "react";

// Captured page scripts in source order. Classic scripts must run as side
// effects from their original globals; ESM imports would change their scope.
// --- site-loader:start
const SCRIPTS: Array<{ src: string; js: string; type: string }> = [
${entries}
];

function mountSiteScripts() {
  // DOM is the source of truth: a previous mount's nodes are cleared here so a
  // StrictMode remount or client navigation always runs the sequence once.
  for (const el of document.querySelectorAll("script[data-site-scripts]")) el.remove();

  let cancelled = false;

  (async () => {
    for (const entry of SCRIPTS) {
      if (cancelled) return;
      await new Promise((resolve) => {
        const el = document.createElement("script");
        el.setAttribute("data-site-scripts", "");
        if (entry.src !== "") {
          el.src = entry.src;
          if (entry.type) el.type = entry.type;
          el.onload = () => resolve(undefined);
          el.onerror = () => resolve(undefined); // a dead CDN must not stall the rest
        } else {
          if (entry.type) el.type = entry.type;
          el.textContent = entry.js;
        }
        document.body.appendChild(el);
        if (entry.src === "") resolve(undefined);
      });
    }
  })();

  return () => {
    cancelled = true;
    for (const el of document.querySelectorAll("script[data-site-scripts]")) el.remove();
  };
}
// --- site-loader:end

export default function SiteScripts() {
  useEffect(() => mountSiteScripts(), []);
  return null;
}
`;
};


const layoutBodyScripts = (scripts: BodyScript[], warn?: (message: string) => void): string =>
  scripts.length
    ? `\n      ${scripts
        .map((b) => (b.kind === "external" ? htmlToJsx(rewriteLocalUrlTag(b.tag), warn) : jsxInlineScript(b.js)))
        .join("\n      ")}`
    : "";

const layout = (
  name: string,
  headTags: string[],
  bodyScripts: BodyScript[],
  doc: DocumentTags,
  motion = false,
  warn?: (message: string) => void,
): string =>
  `${doc.react ? 'import type React from "react";\n' : ""}import type { Metadata } from "next";
import "./globals.css";${motion ? '\nimport MotionRoot from "../components/MotionRoot";' : ""}

export const metadata: Metadata = {
  title: ${JSON.stringify(name)},
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    ${doc.html}
      <head>${doc.headScript}${layoutHeadTags(headTags)}</head>
      ${doc.body}${doc.bodyScript}{children}${layoutBodyScripts(bodyScripts, warn)}${motion ? "\n        <MotionRoot />" : ""}</body>
    </html>
  );
}
`;

// The global source-ordered stylesheet lands in globals.css (the one css home
// for Next); urls re-base to / because assets copy to public/. siteCss already
// carries :root rules in source order, so a separate earlier tokens sheet would
// invert the cascade.
const globalsCss = (split: Split): string =>
  split.styles.siteCss ? cssTo(split.styles.siteCss, "/") : "";

// Page-level effect body. Kit samestack pattern ported verbatim where possible:
// registerPlugin → gsap.context → reduced-motion static frame → refresh, with
// ctx.revert() cleanup (unwinds tweens+triggers and the timers they queue, so
// unmount/StrictMode remounts stay safe).
const gsapEffect = (bodies: string[], pad: number): string =>
  `useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);
    const ctx = gsap.context(() => {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return; // static first frame
${bodies.map((b) => indent(b, pad)).join("\n\n")}
      ScrollTrigger.refresh();
    });
    return () => ctx.revert();
  }, [])`;

interface Attribution {
  perSection: Map<string, string[]>;
  pageLevel: string[];
}

const page = (split: Split, attributed: Attribution, authored: boolean): string => {
  const sections = split.sections.sections ?? [];
  const hasCdns = split.scripts.cdns.length > 0;
  const generic = split.sections.detected === "generic";
  const imports = sections.map((_, i) => `import ${nn(i)} from "../components/${nn(i)}";`).join("\n");
  const renders = sections.map((_, i) => indent(`<${nn(i)} />`, 6)).join("\n");

  // generic rehost: sections are opaque SSR HTML and scripts ship raw, so the
  // page renders no effect copy. rebuild: unattributable timeline blocks run
  // only behind a gsap dependency, else they compile against a dep the project
  // doesn't have. `--authored` drops every captured page timeline.
  const payload = generic || authored ? [] : attributed.pageLevel;
  const runnable = hasCdns ? payload : [];
  const unwired = !generic && payload.length > 0 && runnable.length === 0;
  const client = !authored && !generic && split.scripts.inlineJs !== "";
  const effect = (() => {
    if (runnable.length > 0) return `  ${gsapEffect(runnable, 6)};\n`;
    if (unwired)
      return `  // ${payload.length} unattributed captured timeline${payload.length === 1 ? "" : "s"} — no gsap CDN tag in the source; wire manually.\n`;
    return "";
  })();
  const gsapImports = runnable.length > 0 ? `\nimport gsap from "gsap";\nimport { ScrollTrigger } from "gsap/ScrollTrigger";\n` : "";
  const reactImport = runnable.length > 0 ? `import { useEffect } from "react";\n` : "";

  return `${client ? '"use client";\n\n' : ""}${imports}${reactImport ? `\n${reactImport}` : ""}${gsapImports}
export default function Page() {
${effect}
  return (
    <main>
${renders}
    </main>
  );
}
`;
};

const section = (
  s: RebuildSection,
  i: number,
  attributed: Attribution,
  hasCdns: boolean,
  raw: boolean,
  authored: boolean,
  warn?: (message: string) => void,
): string => {
  const blocks = authored ? [] : attributed.perSection.get(s.className) ?? [];
  const header = `// ${nn(i)} — exact rebuild of root .${s.className || "(classless)"}; markup verbatim, no slots.\n`;
  if (raw) {
    // Generic rehost: React owns only the root shell; the captured subtree is
    // one opaque SSR HTML string, so parse-time scripts/styles run in place and
    // their DOM mutations cannot trip hydration. Handlers are stripped and
    // asset refs rebased in the raw string before it is embedded.
    const open = htmlToJsx(s.startTag, warn, { rewriteAssetUrls: true }).replace(/\s*\/?>$/, "");
    const styleImport = reactStyleImport(open);
    const rawHtml = authored ? stripExecutableScripts(s.innerHtml) : s.innerHtml;
    const html = JSON.stringify(sanitizeOpaqueHtml(rawHtml, warn)).replace(/</g, "\\u003c");
    return `${header}${styleImport}${styleImport ? "\n" : ""}export default function ${nn(i)}() {
  return (
    ${open} dangerouslySetInnerHTML={{ __html: ${html} }} />
  );
}
`;
  }
  const jsx = indentBody(sectionJsx(authored ? stripExecutableScripts(s.text) : s.text, warn, { rewriteAssetUrls: true }));
  const styleImport = reactStyleImport(jsx);
  if (blocks.length > 0 && hasCdns) {
    // kit samestack nextSection wiring: "use client" + gsap.context + revert
    return `${header}"use client";

${styleImport}import { useEffect } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

export default function ${nn(i)}() {
  ${gsapEffect(blocks, 6)};

  return (
    ${jsx}
  );
}
`;
  }
  if (blocks.length > 0) {
    // kit reconcile law: anims without the dep are recorded, never wired —
    // no import is emitted without its dependency behind it
    return `${header}${styleImport}// ${blocks.length} captured timeline${blocks.length === 1 ? "" : "s"} — no gsap CDN tag in the source; wire manually.
export default function ${nn(i)}() {
  return (
    ${jsx}
  );
}
`;
  }
  return `${header}${styleImport}export default function ${nn(i)}() {
  return (
    ${jsx}
  );
}
`;
};

export function emitNext(split: Split, outDir: string, name: string, motion?: MotionEmitOptions): EmitResult {
  void outDir; // kept for Task-3 wiring symmetry; emitters are pure
  const files: ScaffoldFile[] = [];
  const warnings: string[] = [];
  const jsxWarnings = new Set<string>();
  const warn = (message: string) => {
    jsxWarnings.add(sanitizeWarning(message));
  };
  const add = (path: string, content: string) => files.push({ path, content });
  const manifest = motion?.manifest ?? buildMotionManifest(split);
  const authored = motion?.authored === true;
  if (authored) warnings.push(...authoredScriptWarnings(split));
  add("motion.manifest.json", motionManifestJson(manifest));
  const motionFiles = nextMotionSkeletons(manifest);
  for (const file of motionFiles) add(file.path, file.content);
  const motionRoot = motionFiles.some((f) => f.path === "components/MotionRoot.tsx");
  const sections = split.sections.sections ?? [];
  const generic = split.sections.detected === "generic";
  const hasCdns = split.scripts.cdns.length > 0;
  const attributed = attributeBlocks(split);
  const headTags = split.headTags
    .filter((t) => (authored ? keepAuthoredHeadTag(t) : true))
    .map((t) =>
      t.kind === "inline"
        ? jsxInlineScript(t.js)
        : t.kind === "style"
          ? jsxSelfClose(htmlToJsx(rewriteLocalUrlTag(t.tag), warn))
          : t.kind === "styleBlock"
            ? jsxHeadStyleBlock(t.tag, warn)
            : htmlToJsx(rewriteLocalUrlTag(t.tag), warn),
    );
  // Generic: every loose body script (external + inline) stays raw at body end.
  // Section-nested scripts already ship inside the raw section HTML, so they
  // are not in bodyScripts (no double execution). Rebuild keeps externals only.
  const bodyScripts = authored
    ? split.scripts.bodyScripts.filter(keepAuthoredBodyScript)
    : generic
      ? split.scripts.bodyScripts
      : split.scripts.bodyScripts.filter((b): b is Extract<BodyScript, { kind: "external" }> => b.kind === "external");

  // kit samestack package.json shape (tsx sources ship, so the type deps must
  // too or `next dev` stalls); gsap when the source's CDN tags say gsap or a
  // measured census gave the skeleton hooks real triggers to import.
  add(
    "package.json",
    j({
      name: packageName(name),
      private: true,
      version: "0.1.0",
      scripts: { dev: "next dev", build: "next build", start: "next start" },
      dependencies: {
        next: "^15",
        react: "^19",
        "react-dom": "^19",
        ...(hasCdns || motionHasTriggers(manifest) ? { gsap: "^3" } : {}),
      },
      devDependencies: { typescript: "^5", "@types/react": "^19", "@types/node": "^22" },
    }),
  );
  add("next.config.mjs", "export default {};\n");
  add(
    "tsconfig.json",
    j({
      compilerOptions: {
        target: "ES2017",
        lib: ["dom", "dom.iterable", "esnext"],
        allowJs: true,
        skipLibCheck: true,
        strict: true,
        noEmit: true,
        esModuleInterop: true,
        module: "esnext",
        moduleResolution: "bundler",
        resolveJsonModule: true,
        isolatedModules: true,
        jsx: "preserve",
        incremental: true,
        plugins: [{ name: "next" }],
      },
      include: ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
      exclude: ["node_modules"],
    }),
  );
  const rehost = split.rehost;
  if (rehost) {
    const cssImports: string[] = [];
    if (split.styles.siteCss) {
      add("styles/site.css", cssTo(split.styles.siteCss, "/"));
      cssImports.push('import "../styles/site.css";');
    }
    const authoredBody = authored ? rehost.scripts.filter(keepAuthoredBodyScript) : rehost.scripts;
    const components = authored
      ? [...(authoredBody.length > 0 ? ["SiteScripts"] : []), ...(motionRoot ? ["MotionRoot"] : [])]
      : ["SiteScripts"];
    add(
      "app/layout.tsx",
      rehostLayout(rehostHeadLines(rehost, name, authored, warn), cssImports, components, documentTags(split, warn)),
    );
    add("app/page.tsx", rehostPage(rehost, warn));
    rehost.sections.forEach((s, i) => {
      const section = rehostSection(s, i, authored, warn);
      if (section.warning) warnings.push(section.warning);
      add(`components/${nn(i)}.tsx`, section.content);
    });
    if (!authored || authoredBody.length > 0) add("components/SiteScripts.tsx", siteScripts(authoredBody));
    return { files, warnings: [...warnings, ...jsxWarnings].map(sanitizeWarning) };
  }

  add(
    "app/layout.tsx",
    layout(name, headTags, bodyScripts, documentTags(split, warn), authored && motionRoot, warn),
  );
  add("app/globals.css", globalsCss(split));
  add("app/page.tsx", page(split, attributed, authored));
  sections.forEach((s, i) => add(`components/${nn(i)}.tsx`, section(s, i, attributed, hasCdns, generic, authored, warn)));
  return { files, warnings: [...warnings, ...jsxWarnings].map(sanitizeWarning) };
}
