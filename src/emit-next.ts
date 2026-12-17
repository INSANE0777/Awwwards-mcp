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

import { decodeHTMLAttribute } from "entities/decode";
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
  readDocumentAttrs,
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

// SVG elements whose HTML-parser DOM name differs from the JSX/camelCase name
// — <clippath> from lowercased captures is a compile error in TSX.
const SVG_TAG_FIXES = new Map(Object.entries({
  clippath: "clipPath",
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

// One attribute: rename per table; style's value becomes an object literal;
// className / data-* / aria-* / unknown attrs pass through unchanged.
const convertAttr = (attr: string): string => {
  const m = attr.match(/^([^\s=]+)(\s*=\s*)("[^"]*"|'[^']*')$/);
  if (!m) {
    // Bare HTML crossorigin means "anonymous"; React types it as a string.
    if (attr.toLowerCase() === "crossorigin") return 'crossOrigin="anonymous"';
    const name = ATTR_MAP.get(attr.toLowerCase()) ?? attr;
    return JSX_PROP_NAME.test(name) ? name : spreadAttr(name, "");
  }
  const key = (m[1] ?? "").toLowerCase();
  const eq = m[2] ?? "";
  const value = m[3] ?? "";
  if (NAMESPACED_DROP.test(key)) {
    // xlink:href carries the reference — keep it as JSX's xlinkHref; other
    // namespaced attrs (xmlns:*, xml:*) are inert in React and get dropped.
    return key === "xlink:href" ? `xlinkHref${eq}${value}` : "";
  }
  if (key === "style") {
    const style = styleToObject(value.slice(1, -1));
    // Nothing parseable left: an empty style object is noise, so drop the attr.
    if (style.body === "") return "";
    return `style={{ ${style.body} }${style.custom ? " as React.CSSProperties" : ""}}`;
  }
  const name = ATTR_MAP.get(key) ?? NAMESPACED.get(key) ?? m[1];
  const original = value.slice(1, -1);
  const raw = normalizeNewlines(original);
  if (!JSX_PROP_NAME.test(name)) return spreadAttr(name, raw);
  // JSX string literals decode entities with JSX rules, not HTML attribute
  // rules (`&#128;` becomes U+0080, not `€`). When the browser decoder (or the
  // parser's newline normalization) changes the text, hand React the decoded
  // plain JS string (once — JSX is bypassed); otherwise keep the bare literal
  // shape. `style` has its own decoder above.
  const decoded = raw.includes("&") ? decodeHTMLAttribute(raw) : raw;
  return decoded === original ? `${name}${eq}${value}` : `${name}={${JSON.stringify(decoded)}}`;
};

// Escapes JSX-expression braces in TEXT spans only — tag spans (open, close,
// self-closed) pass through byte-identically so attribute values keep verbatim
// braces. Quote-less tag scanning mirrors the kit's own tag regex limit.
const escapeJsxBraces = (html: string): string => {
  let out = "";
  let start = 0;
  for (let i = 0; i < html.length; i++) {
    if (html[i] !== "<") continue;
    out += html.slice(start, i).replace(/\{/g, "&#123;").replace(/\}/g, "&#125;");
    const end = html.indexOf(">", i);
    if (end === -1) return out + html.slice(i);
    out += html.slice(i, end + 1);
    start = end + 1;
    i = end;
  }
  return out + html.slice(start);
};

/**
 * Pure + deterministic: generator HTML → JSX text (kit jsx.mjs port).
 */
export function htmlToJsx(html: string): string {
  // comments first so their contents can never look like markup
  const noComments = String(html ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const braced = escapeJsxBraces(noComments);
  // Rewrite attrs + tag names on open AND close tags. The scan is quote-aware:
  // `<div title="a>b">` ends at the real `>`, not inside the value.
  let out = "";
  let i = 0;
  while (i < braced.length) {
    const lt = braced.indexOf("<", i);
    if (lt === -1) {
      out += braced.slice(i);
      break;
    }
    out += braced.slice(i, lt);
    let j = lt + 1;
    const slash = braced[j] === "/";
    if (slash) j += 1;
    if (!/[a-zA-Z]/.test(braced[j] ?? "")) {
      // Not a tag (`<` in text): keep the character and keep scanning.
      out += "<";
      i = lt + 1;
      continue;
    }
    const nameStart = j;
    while (j < braced.length && !/[\s>/]/.test(braced[j]!)) j += 1;
    const name = braced.slice(nameStart, j);
    // Quote-aware end: `>` closes the tag only outside a quoted value.
    let q = j;
    let quote = "";
    for (; q < braced.length; q += 1) {
      const ch = braced[q]!;
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (q >= braced.length) {
      // Unterminated tag: emit the rest untouched.
      out += braced.slice(lt);
      break;
    }
    let body = braced.slice(j, q);
    const trimmed = body.replace(/\s+$/, "");
    const selfClosed = trimmed.endsWith("/");
    if (selfClosed) body = trimmed.slice(0, -1);
    // Only the whitespace *between* attributes normalizes; anything inside a
    // quoted value is data (a browser keeps "one  two" verbatim).
    const converted = (body.match(/[^\s=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*))?/g) ?? [])
      .map(convertAttr)
      .filter(Boolean)
      .join(" ");
    const fixed = SVG_TAG_FIXES.get(name.toLowerCase()) ?? name;
    if (slash) {
      out += VOID_TAGS.has(fixed.toLowerCase()) ? "" : `</${fixed}>`;
    } else {
      out += `<${fixed}${converted ? " " + converted : ""}${selfClosed || VOID_TAGS.has(fixed.toLowerCase()) ? "/>" : ">"}`;
    }
    i = q + 1;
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

// Local public refs (`assets/x`, `./assets/x`) must be root-absolute in the
// Next layout; remote URLs and already-absolute paths stay untouched.
const rewriteLocalUrlTag = (tag: string): string =>
  tag.replace(
    /(\b(?:src|href)\s*=\s*["'])(?!https?:|\/\/|\/|#|data:)([^"']+)/gi,
    (_, prefix: string, url: string) => `${prefix}/${url.replace(/^\.\//, "")}`,
  );

const JS_SCRIPT_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
]);

const scriptSrc = (open: string): string => /\bsrc\s*=\s*["']([^"']*)["']/i.exec(open)?.[1] ?? "";

// SSR-safe inline script for rebuild sections/head; generic rehost output keeps
// its scripts raw inside section HTML or at body end.
const jsxInlineScript = (js: string): string =>
  `<script dangerouslySetInnerHTML={{ __html: ${JSON.stringify(js).replace(/</g, "\\u003c")} }} />`;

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

const sectionJsx = (html: string): string => {
  const scripts: string[] = [];
  const styles: Array<{ css: string; media: string }> = [];
  const marked = html
    .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi, (full, open: string, body: string) => {
      if (scriptSrc(open) !== "") return rewriteLocalUrlTag(full);
      const type = (/\btype\s*=\s*["']([^"']*)["']/i.exec(open)?.[1] ?? "").toLowerCase().trim();
      if (!JS_SCRIPT_TYPES.has(type)) return full;
      scripts.push(body.trim());
      return `@@AW_INLINE_${scripts.length - 1}@@`;
    })
    .replace(/<style\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/style\s*>/gi, (_, attrs: string, body: string) => {
      const media = styleMediaAttr(attrs);
      styles.push({ css: body, media });
      return `@@AW_STYLE_${styles.length - 1}@@`;
    });
  let out = htmlToJsx(marked);
  scripts.forEach((js, i) => {
    out = out.replace(`@@AW_INLINE_${i}@@`, jsxInlineScript(js));
  });
  styles.forEach(({ css, media }, i) => {
    const mediaAttr = media === "" ? "" : ` media={${JSON.stringify(media)}}`;
    out = out.replace(
      `@@AW_STYLE_${i}@@`,
      jsxInlineScript(css).replace("<script", `<style${mediaAttr}`),
    );
  });
  return out;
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
const rehostHeadLines = (rehost: RehostSplit, name: string, authored: boolean): string[] => {
  const head = rehost.headHtml.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
  const lines: string[] = [];
  let hasTitle = false;
  let scriptIndex = 0;
  for (const m of head.matchAll(/<title\b[^>]*>[\s\S]*?<\/title\s*>|<meta\b[^>]*>|<link\b[^>]*>|<script\b[^>]*>[\s\S]*?<\/script\s*>/gi)) {
    const tag = m[0];
    if (/^<title/i.test(tag)) {
      hasTitle = true;
      lines.push(htmlToJsx(escapeTitleTag(tag)));
      continue;
    }
    if (/^<meta/i.test(tag)) {
      // Next owns charset/viewport; carrying captured copies duplicates them.
      if (/\bcharset\s*=/i.test(tag) || /\bname\s*=\s*["']?viewport/i.test(tag)) continue;
      lines.push(jsxSelfClose(htmlToJsx(tag)));
      continue;
    }
    if (/^<link/i.test(tag)) {
      lines.push(jsxSelfClose(htmlToJsx(rewriteLocalUrlTag(tag))));
      continue;
    }
    const open = /^<script\b[^>]*>/i.exec(tag)?.[0] ?? "";
    const type = headAttr(open, "type").toLowerCase();
    if (JS_SCRIPT_TYPES.has(type)) {
      const entry = rehost.headScripts[scriptIndex];
      scriptIndex += 1;
      if (entry && (!authored || keepAuthoredHeadScript(entry))) lines.push(headScriptJsx(entry));
      continue;
    }
    const body = /^<script\b[^>]*>([\s\S]*?)<\/script\s*>$/i.exec(tag)?.[1] ?? "";
    lines.push(jsxRawScript(htmlToJsx(open), body));
  }
  if (!hasTitle) lines.unshift(htmlToJsx(`<title>${escapeHtmlText(name)}</title>`));
  return lines;
};

// Head scripts render as raw SSR tags in captured order. External head scripts
// keep their attributes and point at public/scripts; inline head scripts keep
// nonce/id/type through their captured attribute string.
const headScriptJsx = (entry: LoaderScript): string => {
  if (entry.kind === "external") {
    const url = entry.local ? `/scripts/${scriptFile(entry.src)}` : entry.src;
    return htmlToJsx(rewriteLocalUrlTag(entry.tag.replace(/(\bsrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `$1"${url}"`)));
  }
  return jsxRawScript(htmlToJsx(`<script${entry.attrs ? ` ${entry.attrs}` : ""}>`), entry.js);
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
const documentTags = (split: Split): DocumentTags => {
  const attrs = readDocumentAttrs(split.html);
  const jsx = (tag: "html" | "body"): string => {
    const pairs = attrs[tag];
    if (tag === "html" && !pairs.some(([name]) => name === "lang")) pairs.unshift(["lang", "en"]);
    if (pairs.length === 0) return `<${tag}>`;
    return htmlToJsx(`<${tag} ${pairs.map(([name, value]) => `${name}="${escapeDocumentAttr(value)}"`).join(" ")}>`);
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

const rehostPage = (rehost: RehostSplit): string => {
  const imports = rehost.sections.map((_, i) => `import ${nn(i)} from "../components/${nn(i)}";`).join("\n");
  const jsx = htmlToJsx(rehostBody(rehost))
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

const rehostSection = (s: RebuildSection, i: number, authored: boolean): { content: string; warning: string } => {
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
      jsx = htmlToJsx(text);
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
  const open = htmlToJsx(s.startTag).replace(/\s*\/?>$/, "");
  const styleImport = reactStyleImport(open);
  const html = JSON.stringify(innerHtml).replace(/</g, "\\u003c");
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


const layoutBodyScripts = (scripts: BodyScript[]): string =>
  scripts.length
    ? `\n      ${scripts
        .map((b) => (b.kind === "external" ? rewriteLocalUrlTag(b.tag) : jsxInlineScript(b.js)))
        .join("\n      ")}`
    : "";

const layout = (name: string, headTags: string[], bodyScripts: BodyScript[], doc: DocumentTags, motion = false): string =>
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
      ${doc.body}${doc.bodyScript}{children}${layoutBodyScripts(bodyScripts)}${motion ? "\n        <MotionRoot />" : ""}</body>
    </html>
  );
}
`;

// tokens + shared + per-section rules all land in globals.css (the plan's one
// css home for next); urls re-base to /assets/ because assets copy to public/.
const globalsCss = (split: Split): string => {
  const parts: string[] = [];
  if (split.styles.tokensCss) parts.push(cssTo(split.styles.tokensCss, "/"));
  if (split.styles.sharedCss) parts.push(cssTo(split.styles.sharedCss, "/"));
  (split.sections.sections ?? []).forEach((s) => {
    const css = split.styles.perSection.get(s.className) ?? "";
    if (css) parts.push(cssTo(css, "/"));
  });
  return parts.join("\n");
};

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

const section = (s: RebuildSection, i: number, attributed: Attribution, hasCdns: boolean, raw: boolean, authored: boolean): string => {
  const blocks = authored ? [] : attributed.perSection.get(s.className) ?? [];
  const header = `// ${nn(i)} — exact rebuild of root .${s.className || "(classless)"}; markup verbatim, no slots.\n`;
  if (raw) {
    // Generic rehost: React owns only the root shell; the captured subtree is
    // one opaque SSR HTML string, so parse-time scripts/styles run in place and
    // their DOM mutations cannot trip hydration.
    const open = htmlToJsx(s.startTag).replace(/\s*\/?>$/, "");
    const styleImport = reactStyleImport(open);
    const html = JSON.stringify(authored ? stripExecutableScripts(s.innerHtml) : s.innerHtml).replace(/</g, "\\u003c");
    return `${header}${styleImport}${styleImport ? "\n" : ""}export default function ${nn(i)}() {
  return (
    ${open} dangerouslySetInnerHTML={{ __html: ${html} }} />
  );
}
`;
  }
  const jsx = indentBody(sectionJsx(authored ? stripExecutableScripts(s.text) : s.text));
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
          ? jsxSelfClose(htmlToJsx(rewriteLocalUrlTag(t.tag)))
          : rewriteLocalUrlTag(t.tag),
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
    if (split.styles.tokensCss) {
      add("styles/tokens.css", cssTo(split.styles.tokensCss, "/"));
      cssImports.push('import "../styles/tokens.css";');
    }
    if (split.styles.siteCss) {
      add("styles/site.css", cssTo(split.styles.siteCss, "/"));
      cssImports.push('import "../styles/site.css";');
    }
    const authoredBody = authored ? rehost.scripts.filter(keepAuthoredBodyScript) : rehost.scripts;
    const components = authored
      ? [...(authoredBody.length > 0 ? ["SiteScripts"] : []), ...(motionRoot ? ["MotionRoot"] : [])]
      : ["SiteScripts"];
    add("app/layout.tsx", rehostLayout(rehostHeadLines(rehost, name, authored), cssImports, components, documentTags(split)));
    add("app/page.tsx", rehostPage(rehost));
    rehost.sections.forEach((s, i) => {
      const section = rehostSection(s, i, authored);
      if (section.warning) warnings.push(section.warning);
      add(`components/${nn(i)}.tsx`, section.content);
    });
    if (!authored || authoredBody.length > 0) add("components/SiteScripts.tsx", siteScripts(authoredBody));
    return { files, warnings };
  }

  add("app/layout.tsx", layout(name, headTags, bodyScripts, documentTags(split), authored && motionRoot));
  add("app/globals.css", globalsCss(split));
  add("app/page.tsx", page(split, attributed, authored));
  sections.forEach((s, i) => add(`components/${nn(i)}.tsx`, section(s, i, attributed, hasCdns, generic, authored)));
  return { files, warnings };
}
