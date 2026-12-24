// Spec-compliant HTML parsing helpers (parse5). All raw style/script/foreign-
// content decisions go through parse5's tokenizer/tree builder so emitted bytes
// cannot disagree with how a browser parses the same markup.

import {
  defaultTreeAdapter,
  foreignContent,
  html as parse5Html,
  parse,
  parseFragment,
  Parser,
  serialize,
  Token as TokenModule,
  type DefaultTreeAdapterTypes,
  type ParserOptions,
  type Token,
  type TokenHandler,
} from "parse5";

export const HTML_NAMESPACE = parse5Html.NS.HTML;
export const SVG_NAMESPACE = parse5Html.NS.SVG;
export const MATHML_NAMESPACE = parse5Html.NS.MATHML;
export type HtmlNamespace =
  | typeof HTML_NAMESPACE
  | typeof SVG_NAMESPACE
  | typeof MATHML_NAMESPACE;

export type Parse5Node = DefaultTreeAdapterTypes.Node;
export type Parse5Parent = DefaultTreeAdapterTypes.ParentNode;
export type Parse5Element = DefaultTreeAdapterTypes.Element;
export type Parse5Fragment = DefaultTreeAdapterTypes.DocumentFragment;

const parserOptions = (location: boolean): ParserOptions<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> => ({
  sourceCodeLocationInfo: location,
  scriptingEnabled: true,
});

const createContext = (tagName: string, namespace: HtmlNamespace = HTML_NAMESPACE): Parse5Element =>
  defaultTreeAdapter.createElement(tagName, namespace, []);

/** Parse a fragment the way element.innerHTML does (div HTML context by default). */
export function parseHtmlFragment(
  html: string,
  options: {
    contextTag?: string;
    contextNamespace?: HtmlNamespace;
    sourceCodeLocationInfo?: boolean;
  } = {},
): Parse5Fragment {
  return parseFragment(
    createContext(options.contextTag ?? "div", options.contextNamespace ?? HTML_NAMESPACE),
    html,
    parserOptions(options.sourceCodeLocationInfo === true),
  );
}

const VALID_RAW_TAG_NAME = /^[a-zA-Z][a-zA-Z0-9-]*$/;
type RecordedToken = Token.TagToken | Token.CommentToken | Token.DoctypeToken | Token.CharacterToken;

class CapturingFragmentParser extends Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> {
  readonly selfClosingStarts = new Set<number>();
  readonly tokenSpans: Array<{ start: number; end: number }> = [];
  readonly invalidEndTags: Array<{ start: number; end: number }> = [];

  constructor(
    options?: ParserOptions<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>,
    document?: DefaultTreeAdapterTypes.Document,
    fragmentContext?: Parse5Element | null,
    scriptHandler?: null | ((pendingScript: Parse5Element) => void),
  ) {
    super(options, document, fragmentContext, scriptHandler);
    const parser = this;
    const record = (token: RecordedToken): void => {
      const loc = token.location;
      if (!loc || loc.endOffset <= loc.startOffset) return;
      const span = { start: loc.startOffset, end: loc.endOffset };
      parser.tokenSpans.push(span);
      if (token.type === TokenModule.TokenType.START_TAG && token.selfClosing) {
        parser.selfClosingStarts.add(span.start);
      }
      if (token.type === TokenModule.TokenType.END_TAG && !VALID_RAW_TAG_NAME.test(token.tagName)) {
        parser.invalidEndTags.push(span);
      }
    };
    // Tokenizer-level spans are recorded once per token (Parser.on* hooks are
    // re-entered when an insertion mode reprocesses a token).
    const tokenizer = this.tokenizer as unknown as { handler: TokenHandler };
    const inner = tokenizer.handler;
    tokenizer.handler = {
      onComment: (token) => { record(token); inner.onComment(token); },
      onDoctype: (token) => { record(token); inner.onDoctype(token); },
      onStartTag: (token) => { record(token); inner.onStartTag(token); },
      onEndTag: (token) => { record(token); inner.onEndTag(token); },
      onEof: (token) => inner.onEof(token),
      onCharacter: (token) => { record(token); inner.onCharacter(token); },
      onNullCharacter: (token) => { record(token); inner.onNullCharacter(token); },
      onWhitespaceCharacter: (token) => { record(token); inner.onWhitespaceCharacter(token); },
      onParseError: parser.onParseError,
    };
  }
}

export interface HtmlTreeMeta {
  selfClosingStarts: ReadonlySet<number>;
  tokenSpans: ReadonlyArray<{ start: number; end: number }>;
  invalidEndTags: ReadonlyArray<{ start: number; end: number }>;
}

/** Document parse with source locations plus tokenizer token metadata. */
export function parseHtmlDocumentWithMeta(html: string): HtmlTreeMeta & { document: Parse5Parent } {
  const parser = new CapturingFragmentParser(parserOptions(true));
  parser.tokenizer.write(html, true);
  return {
    document: parser.document,
    selfClosingStarts: parser.selfClosingStarts,
    tokenSpans: parser.tokenSpans,
    invalidEndTags: parser.invalidEndTags,
  };
}

/** Fragment parse (template context by default, so table parts/scripts keep roots). */
export function parseHtmlFragmentWithMeta(html: string, contextTag = "template"): HtmlTreeMeta & { fragment: Parse5Fragment } {
  const parser = (
    CapturingFragmentParser as unknown as typeof Parser
  ).getFragmentParser(createContext(contextTag, HTML_NAMESPACE), parserOptions(true)) as unknown as CapturingFragmentParser;
  parser.tokenizer.write(html, true);
  return {
    fragment: parser.getFragment(),
    selfClosingStarts: parser.selfClosingStarts,
    tokenSpans: parser.tokenSpans,
    invalidEndTags: parser.invalidEndTags,
  };
}

// Text runs (source slices and decoded values) with comments/elements removed,
// so callers can detect text that would become contiguous after parsing.
export function htmlTextRuns(html: string): string[] {
  const fragment = parseHtmlFragment(html, { sourceCodeLocationInfo: true });
  let rawRun = "";
  let valueRun = "";
  const visit = (parent: Parse5Parent): void => {
    for (const node of parent.childNodes) {
      if (node.nodeName === "#text") {
        const text = node as DefaultTreeAdapterTypes.TextNode;
        valueRun += text.value;
        const loc = text.sourceCodeLocation;
        rawRun += loc ? html.slice(loc.startOffset, loc.endOffset) : text.value;
        continue;
      }
      if (!isHtmlElementNode(node)) continue;
      if (node.namespaceURI === HTML_NAMESPACE && node.tagName.toLowerCase() === "template") {
        const template = node as DefaultTreeAdapterTypes.Template;
        if (template.content) visit(template.content);
      }
      visit(node);
    }
  };
  visit(fragment);
  return [rawRun, valueRun];
}

/** Parse a complete document (html/head/body tree). */
export function parseHtmlDocument(html: string, sourceCodeLocationInfo = false): Parse5Parent {
  return parse(html, parserOptions(sourceCodeLocationInfo));
}

export function serializeHtmlFragment(fragment: Parse5Parent): string {
  return serialize(fragment, { scriptingEnabled: true });
}

export const isHtmlElementNode = (node: Parse5Node): node is Parse5Element =>
  defaultTreeAdapter.isElementNode(node);

export interface DocumentTagLocations {
  htmlStart?: { start: number; end: number };
  htmlEnd?: { start: number; end: number };
  headStart?: { start: number; end: number };
  headEnd?: { start: number; end: number };
  bodyStart?: { start: number; end: number };
  bodyEnd?: { start: number; end: number };
}

// Explicit <html>/<head>/<body> start/end tag tokens at document level, as the
// HTML parser tokenizer saw them (raw text, comments, templates and scripting-
// disabled noscript content are never tokens here). This keeps document bounds
// and opening-tag attrs working even when parse5 creates an implicit body before
// a later explicit <body> token merges attributes into it.
export function scanDocumentTags(html: string): DocumentTagLocations {
  const locations: DocumentTagLocations = {};
  const record = (slot: keyof DocumentTagLocations, token: Token.TagToken): void => {
    if (locations[slot] || !token.location) return;
    locations[slot] = { start: token.location.startOffset, end: token.location.endOffset };
  };
  class DocumentTagCapture extends Parser<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> {
    override onStartTag(token: Token.TagToken): void {
      if (this.tmplInsertionModeStack.length === 0) {
        const tag = token.tagName.toLowerCase();
        if (tag === "html") record("htmlStart", token);
        else if (tag === "head") record("headStart", token);
        else if (tag === "body") record("bodyStart", token);
      }
      super.onStartTag(token);
    }
    override onEndTag(token: Token.TagToken): void {
      if (this.tmplInsertionModeStack.length === 0) {
        const tag = token.tagName.toLowerCase();
        if (tag === "html") record("htmlEnd", token);
        else if (tag === "head") record("headEnd", token);
        else if (tag === "body") record("bodyEnd", token);
      }
      super.onEndTag(token);
    }
  }
  const parser = new DocumentTagCapture({ sourceCodeLocationInfo: true });
  parser.tokenizer.write(html, true);
  return locations;
}

export interface HtmlElementInfo {
  tagName: string; // parse5-adjusted name (HTML lowercased, SVG camelCase)
  lowerName: string;
  namespace: string;
  attrs: ReadonlyMap<string, string>; // qualified names lowercased -> decoded values
  start: number;
  end: number;
  openStart: number;
  openEnd: number;
  bodyStart: number;
  bodyEnd: number;
  closeStart: number;
  closeEnd: number;
  open: string;
  body: string;
  close: string;
  tag: string;
  inHead: boolean;
  node: Parse5Element;
}

export function attrOf(element: HtmlElementInfo, name: string): string | undefined {
  return element.attrs.get(name.toLowerCase());
}

export function hasAttr(element: HtmlElementInfo, name: string): boolean {
  return element.attrs.has(name.toLowerCase());
}

function descendantEndOffset(node: Parse5Element): number {
  let max = 0;
  const visit = (current: Parse5Parent): void => {
    for (const child of current.childNodes) {
      const loc = child.sourceCodeLocation;
      if (loc && typeof loc.endOffset === "number") max = Math.max(max, loc.endOffset);
      if (defaultTreeAdapter.isElementNode(child)) {
        const template = child as DefaultTreeAdapterTypes.Template;
        if (template.tagName === "template" && template.content) visit(template.content);
        visit(child);
      }
    }
  };
  visit(node);
  return max;
}

function elementInfo(
  html: string,
  node: Parse5Element,
  inHead: boolean,
): HtmlElementInfo | null {
  const loc = node.sourceCodeLocation;
  const startTag = loc?.startTag;
  if (!loc || !startTag) return null;
  const start = startTag.startOffset;
  const openEnd = startTag.endOffset;
  const open = html.slice(start, openEnd);
  const endTag = loc.endTag;
  const spanEnd = Math.max(
    typeof loc.endOffset === "number" ? loc.endOffset : 0,
    openEnd,
    descendantEndOffset(node),
  );
  const closeStart = endTag ? endTag.startOffset : spanEnd;
  const closeEnd = endTag ? endTag.endOffset : spanEnd;
  const bodyStart = openEnd;
  const bodyEnd = endTag ? endTag.startOffset : spanEnd;
  const attrs = new Map<string, string>();
  for (const attr of node.attrs) {
    const name = (attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name).toLowerCase();
    if (!attrs.has(name)) attrs.set(name, attr.value);
  }
  return {
    tagName: node.tagName,
    lowerName: node.tagName.toLowerCase(),
    namespace: node.namespaceURI,
    attrs,
    start,
    end: spanEnd,
    openStart: start,
    openEnd,
    bodyStart,
    bodyEnd: Math.max(bodyStart, bodyEnd),
    closeStart,
    closeEnd,
    open,
    body: html.slice(bodyStart, Math.max(bodyStart, bodyEnd)),
    close: endTag ? html.slice(endTag.startOffset, endTag.endOffset) : "",
    tag: html.slice(start, spanEnd),
    inHead,
    node,
  };
}

function collectElements(
  html: string,
  nodes: Parse5Node[],
  inHead: boolean,
  out: HtmlElementInfo[],
): void {
  for (const node of nodes) {
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    const element = node as Parse5Element;
    const isHtml = element.namespaceURI === HTML_NAMESPACE;
    const lower = element.tagName.toLowerCase();
    const childInHead = isHtml && lower === "head" ? true : isHtml && lower === "body" ? false : inHead;
    const info = elementInfo(html, element, childInHead);
    if (info) out.push(info);
    const template = element as DefaultTreeAdapterTypes.Template;
    if (isHtml && lower === "template" && template.content) {
      collectElements(html, template.content.childNodes, childInHead, out);
    }
    collectElements(html, element.childNodes, childInHead, out);
  }
}

export interface ScanHtmlOptions {
  mode?: "document" | "fragment";
  contextTag?: string;
}

/**
 * Elements in source order with exact source slices and HTML-namespace/head
 * context. parse5's tree decides namespaces, self-closing and raw-text bounds;
 * results are sorted by source offset so callers can splice byte ranges.
 */
export function scanHtmlElements(html: string, options: ScanHtmlOptions = {}): HtmlElementInfo[] {
  const out: HtmlElementInfo[] = [];
  if (options.mode === "document") {
    const document = parseHtmlDocument(html, true);
    collectElements(html, document.childNodes, false, out);
  } else {
    const contextTag = options.contextTag ?? "div";
    const fragment = parseHtmlFragment(html, { contextTag, sourceCodeLocationInfo: true });
    collectElements(html, fragment.childNodes, contextTag === "head", out);
  }
  return out
    .map((item, order) => ({ item, order }))
    .sort((a, b) => a.item.start - b.item.start || a.order - b.order)
    .map(({ item }) => item);
}

/** Scan an inner-<head> HTML slice in head context (offsets relative to it). */
export function scanHeadElements(headHtml: string): HtmlElementInfo[] {
  return scanHtmlElements(headHtml, { mode: "fragment", contextTag: "head" });
}

/** Remove non-overlapping source ranges from a string. */
export function removeHtmlRanges(
  html: string,
  ranges: ReadonlyArray<{ start: number; end: number }>,
): string {
  if (ranges.length === 0) return html;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of sorted) {
    if (range.start < 0 || range.end <= range.start) continue;
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ start: range.start, end: range.end });
  }
  let out = "";
  let last = 0;
  for (const range of merged) {
    out += html.slice(last, Math.min(range.start, html.length));
    last = Math.max(last, range.end);
  }
  return out + html.slice(last);
}

/** Apply non-overlapping replacements keyed by source offset. */
export function spliceHtmlRanges(
  html: string,
  edits: ReadonlyArray<{ start: number; end: number; text: string }>,
): string {
  if (edits.length === 0) return html;
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let last = 0;
  for (const edit of sorted) {
    if (edit.start < last) continue; // never let one replacement corrupt another
    out += html.slice(last, edit.start) + edit.text;
    last = edit.end;
  }
  return out + html.slice(last);
}

// SVG element names whose DOM/JSX spelling is camelCase (parse5's spec table
// plus feDropShadow, which React/Browsers expect camelCase in JSX).
export const SVG_TAG_NAMES = new Map<string, string>([
  ...foreignContent.SVG_TAG_NAMES_ADJUSTMENT_MAP.entries(),
  ["fedropshadow", "feDropShadow"],
]);

// Missing/empty type and `module` execute as scripts, plus the full WHATWG
// JavaScript MIME type list (mimesniff "JavaScript MIME type" essence set).
export const JS_SCRIPT_TYPES = new Set([
  "",
  "module",
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);
