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
import { motionNeedsGsap, nextMotionSkeletons } from "./motion-skeletons.js";
import {
  attrOf,
  hasAttr,
  HTML_NAMESPACE,
  htmlTextRuns,
  isHtmlElementNode,
  JS_SCRIPT_TYPES,
  MATHML_NAMESPACE,
  parseHtmlDocumentWithMeta,
  parseHtmlFragment,
  parseHtmlFragmentWithMeta,
  scanHeadElements,
  scanHtmlElements,
  serializeHtmlFragment,
  spliceHtmlRanges,
  SVG_NAMESPACE,
  SVG_TAG_NAMES,
  type HtmlElementInfo,
  type HtmlNamespace,
  type Parse5Element,
  type Parse5Node,
  type Parse5Parent,
} from "./html-parse.js";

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
// Next project; remote/scheme URLs and already-absolute paths stay untouched
// (so the URL-scheme sanitizer can see and drop dangerous schemes).
const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i;
const SCHEME_URL = /^[\s\u0000-\u001f]*[a-z][a-z0-9+.-]*:/i;
const rewriteLocalUrl = (url: string): string =>
  url === "" || ABSOLUTE_URL.test(url) || SCHEME_URL.test(url) ? url : `/${url.replace(/^\.\//, "")}`;
const rewriteLocalAssetUrl = (url: string): string =>
  /(?:^|\/)\.\.(?:\/|$)/.test(url.split(/[?#]/)[0] ?? "") ? url : rewriteLocalUrl(url);
const ASSET_URL_ATTRS = new Set(["srcset", "imagesrcset", "poster"]);

// SVG elements whose HTML-parser DOM name differs from the JSX/camelCase name
// — <clippath> from lowercased captures is a compile error in TSX. parse5's
// spec table covers the SVG-adjusted names; feDropShadow is React's spelling.
const SVG_TAG_FIXES = SVG_TAG_NAMES;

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
// JSON.stringify for HTML-derived JS/JSX string literals. Escape every "@" as
// \u0040 so decoded content can never spell a sectionJsx marker and be replaced
// inside a string literal (e.g. title="&#64;&#64;AW_STYLE_0@@").
const markerSafeJson = (value: unknown): string =>
  JSON.stringify(value).replace(/@/g, "\\u0040");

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
      return [`${markerSafeJson(name)}: ${markerSafeJson(stripImportant(d.slice(i + 1).trim()))}`];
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

// URL attributes whose scheme can navigate or run script. Values are checked
// after HTML decoding + browser-style control/whitespace normalization; opaque
// innerHTML needs this because React's sanitizeURL only covers the JSX path.
const URL_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
  "data",
  "poster",
  "background",
  "cite",
  "longdesc",
  "usemap",
  "profile",
  "manifest",
  "icon",
  "codebase",
  "classid",
  "archive",
  "ping",
  "lowsrc",
  "dynsrc",
  "srcset",
  "imagesrcset",
]);
const SAFE_URL_SCHEMES = new Set(["http", "https", "mailto", "tel", "sms", "ftp", "ftps"]);
// Raster data images only: data:text/html and data:image/svg+xml are active
// navigation payloads, not inert images.
const SAFE_DATA_IMAGE_URL =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)(?:;[a-z0-9=._+-]+)*(?:;base64)?,/i;
const isSafeUrl = (value: string): boolean => {
  const compact = value.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (compact === "") return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (!scheme) return true; // relative, root-absolute, protocol-relative, fragment/query
  if (SAFE_URL_SCHEMES.has(scheme)) return true;
  return scheme === "data" && SAFE_DATA_IMAGE_URL.test(compact);
};
const parseSrcsetCandidates = (value: string): string[] => {
  const urls: string[] = [];
  let i = 0;
  const n = value.length;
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
    urls.push(value.slice(start, i));
    // Skip the descriptor up to the next top-level comma (respect quotes/parens).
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
const urlAttrValueIsSafe = (name: string, decodedValue: string): boolean => {
  if (name === "srcset" || name === "imagesrcset") {
    return parseSrcsetCandidates(decodedValue).every(isSafeUrl);
  }
  if (name === "ping" || name === "archive") {
    return decodedValue.split(/\s+/).filter(Boolean).every(isSafeUrl);
  }
  return isSafeUrl(decodedValue);
};

// Parse5 nodes know their namespace ancestry; a raw-text element under a
// foreign ancestor reparses in SVG/MathML where style/script bodies are markup.
const hasForeignAncestor = (node: Parse5Node): boolean => {
  let parent = (node as { parentNode?: Parse5Node | null }).parentNode ?? null;
  while (parent) {
    if (isHtmlElementNode(parent) && parent.namespaceURI !== HTML_NAMESPACE) return true;
    parent = (parent as { parentNode?: Parse5Node | null }).parentNode ?? null;
  }
  return false;
};

// A raw style/script body may only be emitted with React raw-tag semantics when
// wrapping it in the same tag parses back to exactly one text-only element.
const rawTextRoundTrips = (tag: "style" | "script", body: string): boolean => {
  const fragment = parseHtmlFragment(`<${tag}>${body}</${tag}>`);
  if (fragment.childNodes.length !== 1) return false;
  const el = fragment.childNodes[0];
  if (
    !el ||
    !isHtmlElementNode(el) ||
    el.namespaceURI !== HTML_NAMESPACE ||
    el.tagName.toLowerCase() !== tag ||
    el.attrs.length > 0
  ) {
    return false;
  }
  if (body === "") return el.childNodes.length === 0;
  if (el.childNodes.length !== 1) return false;
  const text = el.childNodes[0] as Parse5Node & { value?: string };
  return text.nodeName === "#text" && text.value === normalizeNewlines(body);
};

// Spread values are JS, not JSX: a JSX string literal decodes HTML entities and
// keeps backslashes/newlines verbatim, a JS one does neither. So decode the
// captured attribute text with the browser-equivalent HTML attribute decoder
// (`&copy;`, `&nbsp;`, `&#x80;` → `€`, case-sensitive `&Amp;` stays literal)
// and re-emit it as a JSON literal.
const jsString = (raw: string): string => {
  const text = normalizeNewlines(raw);
  return markerSafeJson(text.includes("&") ? decodeHTMLAttribute(text) : text);
};

// Every spread value is a string: an empty or valueless HTML attribute is ""
// in the DOM, and React would render `true` as the text "true".
const spreadAttr = (name: string, raw: string): string =>
  `{...{${markerSafeJson(name)}: ${jsString(raw)}}}`;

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
  // Emit closing tags for elements left open at EOF so JSX/TSX stays parseable.
  closeUnclosed?: boolean;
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
  if (URL_ATTRS.has(key) && !urlAttrValueIsSafe(key, decodeAttr(a.value))) {
    warn?.(sanitizeWarning(`jsx: dropped unsafe URL attribute ${rawName}`));
    return "";
  }
  const value =
    options?.rewriteAssetUrls && ASSET_URL_ATTRS.has(key) ? rewriteAssetAttr(key, a.value) : a.value;
  if (NAMESPACED_DROP.test(key)) {
    // xlink:href carries the reference — keep it as JSX's xlinkHref; other
    // namespaced attrs (xmlns:*, xml:*) are inert in React and get dropped.
    if (key !== "xlink:href") return "";
    if (a.quote === "") return `xlinkHref={${markerSafeJson(normalizeNewlines(value))}}`;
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
      : `${name}={${markerSafeJson(decoded)}}`;
  }
  // JSX string literals decode entities with JSX rules, not HTML attribute
  // rules (`&#128;` becomes U+0080, not `€`). When the browser decoder (or the
  // parser's newline normalization) changes the text, hand React the decoded
  // plain JS string (once — JSX is bypassed); otherwise keep the bare literal
  // shape. `style` has its own decoder above.
  return decoded === original
    ? `${name}${a.eq}${a.quote}${original}${a.quote}`
    : `${name}={${markerSafeJson(decoded)}}`;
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
const escapeHexMarkup = (raw: string): string => {
  let escaped = "";
  for (let k = 0; k < raw.length; k += 1) {
    escaped += `&#x${(raw.charCodeAt(k) >>> 0).toString(16)};`;
  }
  return escaped;
};

const escapePreserveMarkup = (raw: string): string => {
  let escaped = "";
  for (let k = 0; k < raw.length; k += 1) {
    escaped += `\\u${(raw.charCodeAt(k) >>> 0).toString(16).padStart(4, "0")}`;
  }
  return `{"${escaped}"}`;
};

const escapeJsxRawText = (raw: string): string =>
  raw
    .replace(/</g, "&lt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
    .replace(/>/g, "&gt;");

const escapeDecodedText = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
    .replace(/>/g, "&gt;");

// Parse5 tree walk: comments/bogus comments/DOCTYPE/PI/foreign CDATA/raw-text
// states/namespaces are decided by the spec parser, so only elements the
// browser parser actually built can become JSX tags. Source slices keep the
// existing attribute/entity spelling conventions for well-formed markup.
export function htmlToJsx(html: string, warn?: (message: string) => void, options?: HtmlToJsxOptions): string {
  const source = String(html ?? "");
  if (source === "") return "";
  // Document parsing keeps <html>/<head>/<body>/<frameset>; template-context
  // fragment parsing keeps table parts (<tbody>/<tr>/<td>, ...) as roots.
  const rootTag = /^(?:\s|<!--[\s\S]*?-->|<\?[\s\S]*?\?>)*<([a-zA-Z][a-zA-Z0-9-]*)/.exec(source)?.[1]?.toLowerCase();
  const useDocument =
    /^\s*<!doctype/i.test(source) ||
    rootTag === "html" ||
    rootTag === "head" ||
    rootTag === "body" ||
    rootTag === "frameset";
  const parsed = useDocument
    ? parseHtmlDocumentWithMeta(source)
    : parseHtmlFragmentWithMeta(source, "template");
  const root = "document" in parsed ? parsed.document : parsed.fragment;
  const { selfClosingStarts, tokenSpans, invalidEndTags } = parsed;
  let out = "";
  let forceHexNextText = false;
  const emitMarkupEscape = (raw: string, preserve: boolean): void => {
    if (raw === "") return;
    out += preserve ? escapePreserveMarkup(raw) : escapeHexMarkup(raw);
  };
  const emitTextNode = (node: Parse5Node, preserve: boolean, inTextarea: boolean): void => {
    const value = (node as Parse5Node & { value: string }).value;
    if (value === "") return;
    if (forceHexNextText) {
      forceHexNextText = false;
      out += escapeHexMarkup(value);
      return;
    }
    if (inTextarea || preserve) {
      out += `{${markerSafeJson(value)}}`;
      return;
    }
    const loc = node.sourceCodeLocation;
    if (loc) {
      const raw = source.slice(loc.startOffset, loc.endOffset);
      if (raw !== "") {
        const normalized = normalizeNewlines(raw);
        if (normalized === value || decodeHTML(normalized) === value) {
          out += escapeJsxRawText(raw);
          return;
        }
      }
    }
    // CDATA/merged-token text (or any slice that does not round-trip) is
    // emitted from the parser's decoded value, fully escaped.
    out += escapeDecodedText(value);
  };
  const emitElement = (el: Parse5Element, preserve: boolean, forceClose: boolean): void => {
    const loc = el.sourceCodeLocation;
    const startTag = loc?.startTag;
    const closeHere = forceClose || Boolean(loc?.endTag) || options?.closeUnclosed === true;
    const template = el as Parse5Element & { content?: Parse5Parent };
    const templateKids = template.content;
    if (!startTag) {
      // Implied/synthetic nodes have no source bytes; keep their children.
      if (templateKids) walkChildren(templateKids, preserve, false, closeHere);
      else walkChildren(el, preserve, false, closeHere);
      return;
    }
    const rawStart = source.slice(startTag.startOffset, startTag.endOffset);
    if (!HTML_TAG_NAME.test(el.tagName)) {
      emitMarkupEscape(rawStart, preserve);
      forceHexNextText = true;
      if (templateKids) walkChildren(templateKids, preserve, false, closeHere);
      else walkChildren(el, preserve, false, closeHere);
      if (loc?.endTag) emitMarkupEscape(source.slice(loc.endTag.startOffset, loc.endTag.endOffset), preserve);
      return;
    }
    let nameEnd = 1;
    while (nameEnd < rawStart.length && !/[\s/>]/.test(rawStart[nameEnd] ?? "")) nameEnd += 1;
    const rawName = rawStart.slice(1, nameEnd);
    const rawLower = rawName.toLowerCase();
    const selfClosed = selfClosingStarts.has(startTag.startOffset);
    const bodyEnd = selfClosed ? rawStart.length - 2 : rawStart.length - 1;
    const body = rawStart.slice(nameEnd, Math.max(nameEnd, bodyEnd));
    const attrs = parseAttrs(body);
    const converted = attrs
      .map((a) => convertAttr(a, warn, options))
      .filter(Boolean)
      .join(" ");
    const fixed =
      SVG_TAG_FIXES.get(rawLower) ??
      (options?.keepSectionMarkers === true && /^Section\d+$/.test(rawName) ? rawName : rawLower);
    const voidLike = selfClosed || VOID_TAGS.has(rawLower);
    const semanticLower = el.tagName.toLowerCase();
    const foreignContext = el.namespaceURI !== HTML_NAMESPACE || hasForeignAncestor(el);
    // React SSR emits <style>/<script> children raw. Foreign (or foreign-
    // ancestor) script executes as SVG/MathML script; a foreign style body
    // reparses as markup. Never hand either React's raw-tag semantics.
    if (semanticLower === "script") {
      if (foreignContext) {
        warn?.(sanitizeWarning("jsx: dropped foreign script element"));
        return;
      }
      if (el.childNodes.length > 0) warn?.(sanitizeWarning("jsx: dropped script body"));
      out += `<${fixed}${converted ? " " + converted : ""}${voidLike ? "/>" : ">"}`;
      if (selfClosed) return;
      if (closeHere) out += `</${fixed}>`;
      return;
    }
    if (semanticLower === "style") {
      const kids = templateKids ? templateKids.childNodes : el.childNodes;
      let styleText = "";
      let hasNonText = false;
      for (const child of kids) {
        if (child.nodeName === "#text") styleText += (child as Parse5Node & { value: string }).value;
        else hasNonText = true;
      }
      if (hasNonText) warn?.(sanitizeWarning("jsx: dropped non-text style children"));
      // A foreign style whose body carries markup-looking text would reparse
      // as elements after entity decoding; drop it rather than betting on
      // context.
      if (foreignContext && MARKUP_LIKE_TEXT.test(styleText)) {
        warn?.(sanitizeWarning("jsx: dropped unsafe foreign style element"));
        return;
      }
      // Emit the CSS as a JSON string expression (JSX text entities would be
      // decoded by TSX and raw-emitted by React). Foreign content still needs
      // entities for &/< so the foreign data state yields text, not markup.
      const safeCss = foreignContext
        ? styleText.replace(/&/g, "&amp;").replace(/</g, "&lt;")
        : styleText.replace(/</g, "&lt;");
      out += `<${fixed}${converted ? " " + converted : ""}${voidLike ? "/>" : ">"}`;
      if (safeCss !== "") out += `{${markerSafeJson(safeCss)}}`;
      if (selfClosed) return;
      if (closeHere) out += `</${fixed}>`;
      return;
    }
    if (foreignContext && RAW_RCDATA_TAGS.has(semanticLower)) {
      const text = (el.childNodes as Parse5Node[])
        .filter((child) => child.nodeName === "#text")
        .map((child) => (child as Parse5Node & { value: string }).value)
        .join("");
      if (MARKUP_LIKE_TEXT.test(text)) {
        warn?.(sanitizeWarning(`jsx: dropped unsafe foreign ${semanticLower} element`));
        return;
      }
    }
    out += `<${fixed}${converted ? " " + converted : ""}${voidLike ? "/>" : ">"}`;
    if (VOID_TAGS.has(rawLower)) return;
    const childPreserve = preserve || rawLower === "pre" || hasPreservedWhitespace(attrs);
    const inTextarea = rawLower === "textarea";
    if (templateKids) walkChildren(templateKids, childPreserve, inTextarea, closeHere);
    else walkChildren(el, childPreserve, inTextarea, closeHere);
    // HTML parsers ignore the self-closing flag on non-void elements (e.g.
    // <Section01 /> markers), so any tree children still follow the tag.
    if (selfClosed) return;
    if (closeHere) out += `</${fixed}>`;
  };
  const emitNode = (node: Parse5Node, preserve: boolean, inTextarea: boolean, forceClose: boolean): void => {
    if (node.nodeName === "#text") {
      emitTextNode(node, preserve, inTextarea);
      return;
    }
    if (!isHtmlElementNode(node)) return;
    emitElement(node, preserve, forceClose);
  };

  // Source bytes the tokenizer discarded (unterminated tag at EOF) and
  // invalid-name end tags never reach the tree. Place them inside the deepest
  // containing element so a single-root section stays one JSX element.
  const endTagStarts = new Set<number>();
  const collectEndTags = (parent: Parse5Parent): void => {
    for (const node of parent.childNodes) {
      if (!isHtmlElementNode(node)) continue;
      const loc = node.sourceCodeLocation;
      if (loc?.endTag) endTagStarts.add(loc.endTag.startOffset);
      const template = node as Parse5Element & { content?: Parse5Parent };
      collectEndTags(template.content ?? node);
    }
  };
  collectEndTags(root);
  const leftoverSpans: Array<{ start: number; end: number }> = [];
  let cursor = 0;
  for (const span of [...tokenSpans].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (span.start > cursor) leftoverSpans.push({ start: cursor, end: span.start });
    if (span.end > cursor) cursor = span.end;
  }
  if (cursor < source.length) leftoverSpans.push({ start: cursor, end: source.length });
  for (const span of invalidEndTags) {
    if (!endTagStarts.has(span.start)) leftoverSpans.push(span);
  }
  leftoverSpans.sort((a, b) => a.start - b.start || a.end - b.end);
  const leftoversByParent = new Map<Parse5Parent, Array<{ start: number; end: number }>>();
  const findChildContainer = (
    container: Parse5Parent,
    rangeEnd: number,
    span: { start: number; end: number },
  ): Parse5Parent | null => {
    for (const node of container.childNodes) {
      if (!isHtmlElementNode(node)) continue;
      const loc = node.sourceCodeLocation;
      const startTag = loc?.startTag;
      const template = node as Parse5Element & { content?: Parse5Parent };
      const kids = (template.content ?? node) as Parse5Parent;
      if (!startTag) {
        const found = findChildContainer(kids, rangeEnd, span);
        if (found) return found;
        continue;
      }
      const contentStart = startTag.endOffset;
      const contentEnd = loc?.endTag ? loc.endTag.startOffset : rangeEnd;
      if (span.start >= contentStart && span.end <= contentEnd) {
        return findChildContainer(kids, contentEnd, span) ?? kids;
      }
    }
    return null;
  };
  for (const span of leftoverSpans) {
    const target = findChildContainer(root, source.length, span) ?? root;
    const list = leftoversByParent.get(target);
    if (list) list.push(span);
    else leftoversByParent.set(target, [span]);
  }
  const walkChildren = (parent: Parse5Parent, preserve: boolean, inTextarea: boolean, forceClose: boolean): void => {
    const spans = leftoversByParent.get(parent);
    let si = 0;
    const flush = (offset: number): void => {
      if (!spans) return;
      while (si < spans.length && spans[si]!.start < offset) {
        const span = spans[si++]!;
        emitMarkupEscape(source.slice(span.start, span.end), false);
      }
    };
    for (const node of parent.childNodes) {
      const loc = node.sourceCodeLocation;
      const start = loc
        ? isHtmlElementNode(node)
          ? (loc as { startTag?: { startOffset: number } }).startTag?.startOffset ?? loc.startOffset
          : loc.startOffset
        : undefined;
      if (start !== undefined) flush(start);
      emitNode(node, preserve, inTextarea, forceClose);
    }
    if (spans) {
      while (si < spans.length) {
        const span = spans[si++]!;
        emitMarkupEscape(source.slice(span.start, span.end), false);
      }
    }
  };
  walkChildren(root, false, false, false);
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

// SSR-safe inline script for rebuild sections/head; generic rehost output keeps
// its scripts raw inside section HTML or at body end. Module scripts keep their
// type attribute so module semantics (imports/strict scope) survive SSR output.
const jsxInlineScript = (js: string, type = ""): string =>
  `<script${type ? ` type=${JSON.stringify(type)}` : ""} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(js).replace(/</g, "\\u003c")} }} />`;

// A cascade-pinned <style> block stays in layout head at its captured position
// instead of moving to globals.css. Its opening tag goes through htmlToJsx so
// attributes are converted and handlers dropped; the CSS body is raw.
const jsxHeadStyleBlock = (tag: string, warn?: (message: string) => void): string => {
  const el = scanHtmlElements(tag).find(
    (candidate) =>
      candidate.namespace === HTML_NAMESPACE && candidate.lowerName === "style" && !hasForeignAncestor(candidate.node),
  );
  if (!el) return "";
  if (!rawTextRoundTrips("style", el.body)) {
    warn?.(sanitizeWarning("jsx: dropped style body that cannot safely re-parse"));
    return "";
  }
  const headTag = htmlToJsx(el.open, warn).replace(/\s*\/?>$/, "");
  return `${headTag} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(el.body).replace(/</g, "\\u003c")} }} />`;
};

// Inline scripts/styles nested inside a section survive conversion as
// executable/raw SSR tags. Token passes keep their bodies out of htmlToJsx's

const warnHandlersInAttrs = (attrs: string, warn?: (message: string) => void): void => {
  for (const m of attrs.matchAll(/(?:^|\s)(on[a-z][\w:-]*)\s*=/gi)) {
    warn?.(sanitizeWarning(`jsx: dropped inline event handler ${m[1] ?? ""}`));
  }
};

const RAW_RCDATA_TAGS = new Set(["style", "script", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "textarea", "title"]);
// Markup-looking body text in a raw-text/RCDATA element: a tag opener or an
// entity-encoded '<' that a foreign/HTML reparse could turn into an element.
const MARKUP_LIKE_TEXT = /<[a-zA-Z!/?]|&(?:lt|#0*60|#x0*3c);?/i;
const nodeTextContent = (node: Parse5Parent): string => {
  let text = "";
  for (const child of node.childNodes) {
    if (child.nodeName === "#text") text += (child as Parse5Node & { value: string }).value;
    else if (isHtmlElementNode(child)) text += nodeTextContent(child);
  }
  return text;
};

// Opaque innerHTML goes through parse5's spec-compliant parser/serializer so
// dropping attrs can never alter tag/attribute boundaries, comments, raw-text
// states, foreign content or CDATA handling. Inline on* handlers, srcdoc and
// dangerous URL schemes are stripped from every element (including template
// content) and local asset refs are rebased before serialization.
const sanitizeOpaquePass = (
  html: string,
  contextTag: string,
  contextNamespace: HtmlNamespace,
  warn?: (message: string) => void,
): string => {
  const fragment = parseHtmlFragment(html, { contextTag, contextNamespace });
  const sanitizeAttrs = (node: Parse5Element): void => {
    const kept = [];
    for (const attr of node.attrs) {
      const qualified = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
      const lower = qualified.toLowerCase();
      if (/^on[a-z]/i.test(qualified)) {
        warn?.(sanitizeWarning(`jsx: dropped inline event handler ${qualified}`));
        continue;
      }
      if (lower === "srcdoc") {
        warn?.(sanitizeWarning("jsx: dropped srcdoc attribute"));
        continue;
      }
      if (URL_ATTRS.has(lower) && !urlAttrValueIsSafe(lower, attr.value)) {
        warn?.(sanitizeWarning(`jsx: dropped unsafe URL attribute ${qualified}`));
        continue;
      }
      if (!attr.prefix && ASSET_URL_ATTRS.has(lower)) {
        attr.value = rewriteAssetAttr(lower, attr.value);
      }
      kept.push(attr);
    }
    node.attrs = kept;
  };
  const visit = (parent: Parse5Parent): void => {
    const keptNodes: Parse5Node[] = [];
    for (const node of parent.childNodes) {
      if (!isHtmlElementNode(node)) {
        keptNodes.push(node);
        continue;
      }
      sanitizeAttrs(node);
      const lower = node.tagName.toLowerCase();
      const foreignContext = node.namespaceURI !== HTML_NAMESPACE || hasForeignAncestor(node);
      if (node.namespaceURI === HTML_NAMESPACE && lower === "template") {
        visit((node as { content: Parse5Parent }).content);
      }
      // Recurse before dropping so handlers inside dropped subtrees still warn.
      visit(node);
      if (lower === "script" && foreignContext) {
        warn?.(sanitizeWarning("jsx: dropped foreign script element"));
        continue;
      }
      if (foreignContext && RAW_RCDATA_TAGS.has(lower) && MARKUP_LIKE_TEXT.test(nodeTextContent(node))) {
        // Raw-text/RCDATA elements in (or under) a foreign namespace reparse
        // with different tokenizer/namespace rules: their serialized body can
        // turn into live markup. Drop them when the body carries markup-like
        // text (tag opener or entity-encoded '<').
        warn?.(sanitizeWarning(`jsx: dropped unsafe foreign ${lower} element`));
        continue;
      }
      keptNodes.push(node);
    }
    (parent as { childNodes: Parse5Node[] }).childNodes = keptNodes;
  };
  visit(fragment);
  return serializeHtmlFragment(fragment);
};

const sanitizeOpaqueHtml = (
  html: string,
  warn?: (message: string) => void,
  hostTag?: string,
): string => {
  const host = (hostTag ?? "").toLowerCase();
  const contextNamespace =
    host === "svg" ? SVG_NAMESPACE : host === "math" ? MATHML_NAMESPACE : HTML_NAMESPACE;
  const contextTag = contextNamespace === HTML_NAMESPACE ? host || "div" : host;
  // Reparse-until-stable: foster parenting / namespace shifts can reorder a
  // serialized tree into markup that parses differently on the browser's
  // reparse. Each pass sanitizes the reparsed tree; stop only at a fixed point.
  let current = html;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = sanitizeOpaquePass(current, contextTag, contextNamespace, warn);
    if (next === current) return next;
    current = next;
  }
  warn?.(sanitizeWarning("jsx: dropped unstable opaque markup"));
  return escapeHtmlText(current);
};

const sectionJsx = (html: string, warn?: (message: string) => void, options?: HtmlToJsxOptions): string => {
  const scripts: Array<{ js: string; type: string }> = [];
  const rawScripts: Array<{ open: string; body: string }> = [];
  const externalScripts: string[] = [];
  const styles: Array<{ css: string; media: string }> = [];
  // Avoid colliding with any marker-shaped text the spec parser would leave
  // contiguous in htmlToJsx's output (comments/bogus comments are dropped, so
  // text on both sides of them joins; attributes stay raw in the source).
  const markerRuns = [String(html ?? ""), ...htmlTextRuns(String(html ?? ""))];
  let markerPrefix = "@@AW_";
  while (markerRuns.some((text) => text.includes(markerPrefix))) markerPrefix += "_";
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const el of scanHtmlElements(html)) {
    if (el.namespace !== HTML_NAMESPACE) continue;
    // Foster-parented/foreign-ancestor raw elements can shift namespace on
    // reparse; leave them to htmlToJsx's inert handling instead of raw SSR.
    if (hasForeignAncestor(el.node)) continue;
    if (el.lowerName === "script") {
      const src = attrOf(el, "src") ?? "";
      if (src !== "") {
        externalScripts.push(el.open);
        edits.push({ start: el.start, end: el.end, text: `${markerPrefix}EXTERNAL_${externalScripts.length - 1}@@` });
        continue;
      }
      const type = (attrOf(el, "type") ?? "").toLowerCase().trim();
      if (!JS_SCRIPT_TYPES.has(type)) {
        if (!rawTextRoundTrips("script", el.body)) continue;
        rawScripts.push({ open: el.open, body: el.body });
        edits.push({ start: el.start, end: el.end, text: `${markerPrefix}RAW_${rawScripts.length - 1}@@` });
        continue;
      }
      const js = el.body.trim();
      if (!rawTextRoundTrips("script", el.body) || !rawTextRoundTrips("script", js)) continue;
      warnHandlersInAttrs(el.open, warn);
      scripts.push({ js, type });
      edits.push({ start: el.start, end: el.end, text: `${markerPrefix}INLINE_${scripts.length - 1}@@` });
      continue;
    }
    if (el.lowerName === "style") {
      if (!rawTextRoundTrips("style", el.body)) continue;
      warnHandlersInAttrs(el.open, warn);
      const media = (attrOf(el, "media") ?? "").trim();
      styles.push({ css: el.body, media });
      edits.push({ start: el.start, end: el.end, text: `${markerPrefix}STYLE_${styles.length - 1}@@` });
    }
  }
  const marked = spliceHtmlRanges(html, edits);
  const markerRe = new RegExp(
    `${markerPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(INLINE|RAW|STYLE|EXTERNAL)_(\\d+)@@`,
    "g",
  );
  // One pass so bodies inserted for one placeholder can never be rescanned for
  // another placeholder (script/JSON-LD bodies stay verbatim even if they
  // contain marker-like text).
  return htmlToJsx(marked, warn, { ...options, closeUnclosed: true }).replace(
    markerRe,
    (marker, kind: string, index: string) => {
      const i = Number(index);
      if (kind === "INLINE") {
        const script = scripts[i];
        return script ? safeInlineScript(script.js, script.type === "module" ? "module" : "", warn) : marker;
      }
      if (kind === "RAW") {
        const raw = rawScripts[i];
        return raw ? safeRawScript(htmlToJsx(raw.open, warn), raw.body, warn) : marker;
      }
      if (kind === "EXTERNAL") {
        const open = externalScripts[i];
        if (!open) return marker;
        const converted = htmlToJsx(rewriteLocalUrlTag(open), warn).replace(/\s*\/?>$/, "");
        return `${converted}></script>`;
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

const escapeHtmlText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const jsxRawScript = (open: string, body: string): string =>
  `${open.replace(/\s*\/?>$/, "")} dangerouslySetInnerHTML={{ __html: ${JSON.stringify(body).replace(/</g, "\\u003c")} }} />`;

// Raw SSR script bodies must round-trip through the HTML parser as a single
// text-only script; otherwise a parser state difference could split markup out.
const safeInlineScript = (js: string, type = "", warn?: (message: string) => void): string => {
  if (!rawTextRoundTrips("script", js)) {
    warn?.(sanitizeWarning("jsx: dropped script body that cannot safely re-parse"));
    return "";
  }
  return jsxInlineScript(js, type);
};
const safeRawScript = (open: string, body: string, warn?: (message: string) => void): string => {
  if (!rawTextRoundTrips("script", body)) {
    warn?.(sanitizeWarning("jsx: dropped script body that cannot safely re-parse"));
    return "";
  }
  return jsxRawScript(open, body);
};

// Document head carried into layout.tsx in exact captured order: title, meta,
// links, data scripts, and executable scripts (their pre-paint positions). Local
// stylesheets were folded before the split; <style> blocks are skipped because
// their CSS ships through tokens/site.css.
const rehostHeadLines = (
  rehost: RehostSplit,
  name: string,
  authored: boolean,
  warn?: (message: string) => void,
  keptLinksAreBarriers = false,
): string[] => {
  const head = rehost.headHtml;
  const pinned = new Set(pinnedHeadStyles(head, keptLinksAreBarriers).map((p) => p.start));
  const lines: string[] = [];
  let hasTitle = false;
  let scriptIndex = 0;
  for (const el of scanHeadElements(head)) {
    if (el.namespace !== HTML_NAMESPACE) continue;
    const tag = el.tag;
    if (el.lowerName === "style") {
      if (hasForeignAncestor(el.node)) continue;
      // Pinned head <style> blocks keep their cascade position; moving them to
      // globals.css would land them after a later remote link.
      if (pinned.has(el.start)) lines.push(jsxHeadStyleBlock(tag, warn));
      continue;
    }
    if (el.lowerName === "title") {
      hasTitle = true;
      const titleTag = el.close === "" ? `<title>${el.body}</title>` : tag;
      lines.push(htmlToJsx(escapeTitleTag(titleTag), warn));
      continue;
    }
    if (el.lowerName === "meta") {
      // Next owns charset/viewport; carrying captured copies duplicates them.
      if (hasAttr(el, "charset") || (attrOf(el, "name") ?? "").trim().toLowerCase() === "viewport") continue;
      lines.push(jsxSelfClose(htmlToJsx(tag, warn)));
      continue;
    }
    if (el.lowerName === "link") {
      lines.push(jsxSelfClose(htmlToJsx(rewriteLocalUrlTag(tag), warn)));
      continue;
    }
    if (el.lowerName === "script") {
      if (hasForeignAncestor(el.node)) continue;
      const type = (attrOf(el, "type") ?? "").toLowerCase().trim();
      if (JS_SCRIPT_TYPES.has(type)) {
        const entry = rehost.headScripts[scriptIndex];
        scriptIndex += 1;
        if (entry && (!authored || keepAuthoredHeadScript(entry))) lines.push(headScriptJsx(entry, warn));
        continue;
      }
      lines.push(safeRawScript(htmlToJsx(el.open, warn), el.body, warn));
    }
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
  return safeRawScript(htmlToJsx(`<script${entry.attrs ? ` ${entry.attrs}` : ""}>`, warn), entry.js, warn);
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
  const jsx = sectionJsx(rehostBody(rehost), warn, { rewriteAssetUrls: true, keepSectionMarkers: true })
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
      jsx = sectionJsx(text, warn, { rewriteAssetUrls: true });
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
  const html = JSON.stringify(sanitizeOpaqueHtml(innerHtml, warn, s.tag)).replace(/</g, "\\u003c");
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
        .map((b) =>
          b.kind === "external"
            ? htmlToJsx(rewriteLocalUrlTag(b.tag), warn)
            : b.kind === "raw"
              ? safeRawScript(htmlToJsx(b.open, warn), b.body, warn)
              : safeInlineScript(b.js, "", warn),
        )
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
    const html = JSON.stringify(sanitizeOpaqueHtml(rawHtml, warn, s.tag)).replace(/</g, "\\u003c");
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
  const motionFiles = nextMotionSkeletons(manifest, {
    wrapInMain: !split.rehost,
    fullBodyFallback: split.fullBodyFallback === true,
  });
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
        ? safeInlineScript(t.js, "", warn)
        : t.kind === "style"
          ? jsxSelfClose(htmlToJsx(rewriteLocalUrlTag(t.tag), warn))
          : t.kind === "styleBlock"
            ? jsxHeadStyleBlock(t.tag, warn)
            : t.kind === "raw"
              ? safeRawScript(htmlToJsx(t.open, warn), t.body, warn)
              : htmlToJsx(rewriteLocalUrlTag(t.tag), warn),
    );
  // Generic: every loose body script (external + inline) stays raw at body end.
  // Section-nested scripts already ship inside the raw section HTML, so they
  // are not in bodyScripts (no double execution). Rebuild keeps externals and
  // non-JS data scripts (JSON-LD) outside sections.
  const bodyScripts = authored
    ? split.scripts.bodyScripts.filter((b) => b.kind === "raw" || keepAuthoredBodyScript(b))
    : generic
      ? split.scripts.bodyScripts
      : split.scripts.bodyScripts.filter(
          (b): b is Extract<BodyScript, { kind: "external" } | { kind: "raw" }> =>
            b.kind === "external" || b.kind === "raw",
        );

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
        ...(hasCdns || motionNeedsGsap(manifest) ? { gsap: "^3" } : {}),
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
      rehostLayout(
        rehostHeadLines(rehost, name, authored, warn, split.keptLinksAreBarriers === true),
        cssImports,
        components,
        documentTags(split, warn),
      ),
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
