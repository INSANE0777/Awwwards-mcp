import { createHash } from "node:crypto";
import {
  createSceneUrlGate,
  defaultSceneResolveHost,
  startSceneProxy,
} from "./scene-capture.js";

export interface PublicNetworkGuard {
  /** Loopback proxy URL; pass to Playwright's browser proxy option. */
  proxyUrl: string;
  /** Requests refused by the gate after preflight (redirects, subresources). */
  blocked(): number;
  close(): Promise<void>;
}

export interface CaptureProvenance {
  schemaVersion: "awwwards-capture-provenance-v1";
  requestedUrlHash: string;
  finalUrl: string;
  capturedAt: number;
  viewport: string;
  settlePolicy: string;
  extractorVersion: 1;
}

export function captureProvenance(
  requestedUrl: string,
  finalUrl: string,
  viewport: string,
  settlePolicy: string,
): CaptureProvenance {
  return {
    schemaVersion: "awwwards-capture-provenance-v1",
    requestedUrlHash: createHash("sha256").update(requestedUrl).digest("hex"),
    finalUrl: redactUrl(finalUrl),
    capturedAt: Date.now(),
    viewport,
    settlePolicy,
    extractorVersion: 1,
  };
}

function trimUrlInput(value: unknown): string {
  return String(value ?? "")
    .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
    .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
}

function redactBareUrl(value: string): string {
  let out = value.replace(/[?#][\s\S]*$/, "");
  out = out.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
  return out;
}

function redactOpaqueUrl(scheme: string, rest: string): string {
  const body = rest.trim();
  if (!body) return `${scheme}:`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !/^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body)) {
    return `${scheme}:${redactUrl(body)}`;
  }
  const httpIndex = body.search(
    /(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*[@?#/\\]))/i,
  );
  if (httpIndex !== -1) {
    return `${scheme}:${redactUrl(body.slice(httpIndex))}`;
  }
  const cleaned = redactBareUrl(body.replace(/^[^/@\s]+@/, ""));
  return `${scheme}:${cleaned}`;
}

const NETWORK_SCHEMES = new Set(["http", "https", "ftp", "ws", "wss", "file"]);

export function redactUrl(value: string): string {
  // WHATWG URL preprocessing strips ASCII tab/newline anywhere and leading/
  // trailing C0/space before scheme parsing; apply it here too so obfuscated
  // opaque schemes (java\tscript:) cannot bypass the scheme checks.
  const raw = trimUrlInput(value).replace(/[\t\n\r]/g, "");
  if (/^data:/i.test(raw)) {
    const match = /^data:([^;,#?]*)/i.exec(raw);
    let mime = match && match[1] ? match[1].trim().toLowerCase() : "";
    mime = mime.replace(/[\s\u0000-\u001f\u007f]/g, "").slice(0, 120);
    return mime ? `data:${mime}` : "data:";
  }
  const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
  if (opaque) {
    return redactOpaqueUrl(opaque[1].toLowerCase(), opaque[2]);
  }
  // Networked hierarchical schemes keep origin+path; every other scheme is
  // opaque/non-network (javascript:, vbscript:, mailto:, tel:, urn:, even with
  // `//`) and collapses to its scheme prefix so payloads cannot leak.
  const schemeOnly = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i.exec(raw);
  if (schemeOnly && !NETWORK_SCHEMES.has(schemeOnly[1]!.toLowerCase())) {
    return `${schemeOnly[1]!.toLowerCase()}:`;
  }
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return redactBareUrl(raw);
  }
}

const URL_START_RE =
  /(?:(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*[@?#/\\]))|[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*@))|(?:blob|view-source|filesystem):|data:|javascript:|vbscript:|mailto:|tel:|urn:|[\\/]{2})/i;

function findDataUrlEnd(text: string, start: number): number {
  const len = text.length;
  const previous = start > 0 ? text.charAt(start - 1) : "";
  if (previous === '"' || previous === "'" || previous === "`") {
    let i = start;
    while (i < len) {
      const c = text.charAt(i);
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === previous) {
        const next = text.charAt(i + 1);
        if (!next || /[\s),;.:?!>/\}\]`]/.test(next)) {
          let nextQuote = -1;
          for (let j = i + 1; j < len; j++) {
            const jc = text.charAt(j);
            if (jc === "\\") {
              j++;
              continue;
            }
            if (jc === previous) {
              nextQuote = j;
              break;
            }
          }
          if (nextQuote === -1) return i;
          if (!/[?#<>]/.test(text.slice(i + 1, nextQuote))) return i;
        }
      }
      i++;
    }
    return len;
  }
  let i = start;
  while (i < len) {
    const c = text.charAt(i);
    if (c === "\n" || c === "\r" || c === ")") return i;
    i++;
  }
  return len;
}

function scanOpaquePayloadEnd(text: string, start: number, opener: string): number {
  const len = text.length;
  const outer = opener === '"' || opener === "'" || opener === "`" ? opener : "";
  let i = start;
  let quote = "";
  let escaped = false;
  let depth = 0;
  while (i < len) {
    const c = text.charAt(i);
    if (quote) {
      if (escaped) {
        escaped = false;
        i++;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        i++;
        continue;
      }
      if (c === quote) {
        quote = "";
        i++;
        continue;
      }
      i++;
      continue;
    }
    if (outer && c === outer) return i;
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      i++;
      continue;
    }
    if (c === "\\") {
      i += i + 1 < len ? 2 : 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth > 0) {
        depth--;
        i++;
        continue;
      }
      return i;
    }
    if (depth === 0 && (/\s/.test(c) || c === "<" || c === ">")) return i;
    i++;
  }
  return len;
}

/** Redact every URL embedded in free text (errors, logs) via redactUrl. */
export function redactUrlsInText(value: string): string {
  const text = String(value ?? "");
  // WHATWG URL preprocessing strips ASCII tab/newline anywhere inside a URL;
  // scan a tab/newline-free copy with offsets back to the original so prose
  // newlines outside URL spans are preserved.
  let scan = text;
  let offsets: number[] | null = null;
  if (/[\t\n\r]/.test(text)) {
    const mapped: number[] = [];
    let chars = "";
    for (let i = 0; i < text.length; i++) {
      const c = text.charAt(i);
      if (c === "\t" || c === "\n" || c === "\r") continue;
      chars += c;
      mapped.push(i);
    }
    scan = chars;
    offsets = mapped;
  }
  const origStart = (idx: number): number => (offsets ? (offsets[idx] ?? text.length) : idx);
  const origEnd = (end: number): number =>
    offsets ? (end <= 0 ? 0 : (offsets[end - 1] ?? text.length) + 1) : end;
  let out = "";
  let cursor = 0;
  let origCursor = 0;
  while (cursor < scan.length) {
    const rest = scan.slice(cursor);
    const match = URL_START_RE.exec(rest);
    if (!match) break;
    const start = cursor + match.index;
    out += text.slice(origCursor, origStart(start));
    if (/^data:/i.test(match[0])) {
      let end = findDataUrlEnd(scan, start);
      const dataOpener = start > 0 ? scan.charAt(start - 1) : "";
      const quotedData = dataOpener === '"' || dataOpener === "'" || dataOpener === "`";
      if (offsets && !quotedData) {
        // A newline in the original still terminates an unquoted data URL.
        for (let k = start + 1; k < end; k++) {
          if (offsets[k] > offsets[k - 1] + 1) {
            const gap = text.slice(offsets[k - 1] + 1, offsets[k]);
            if (/[\n\r]/.test(gap)) {
              end = k;
              break;
            }
          }
        }
      }
      out += redactUrl(scan.slice(start, end));
      cursor = end;
      origCursor = origEnd(end);
      continue;
    }
    if (/^(?:blob|view-source|filesystem|javascript|vbscript|mailto|tel|urn):/i.test(match[0])) {
      const opener = start > 0 ? scan.charAt(start - 1) : "";
      const end = Math.max(start + match[0].length, scanOpaquePayloadEnd(scan, start, opener));
      out += redactUrl(scan.slice(start, end));
      cursor = end;
      origCursor = origEnd(end);
      continue;
    }
    let end = start + match[0].length;
    while (end < scan.length && !/[\s"'<>`]/.test(scan.charAt(end))) end++;
    let trimmed = end;
    while (trimmed > start && /[),.;:\]}]$/.test(scan.charAt(trimmed - 1))) trimmed--;
    if (trimmed <= start) {
      out += scan.slice(start, end);
    } else {
      out += redactUrl(scan.slice(start, trimmed)) + scan.slice(trimmed, end);
    }
    cursor = end;
    origCursor = origEnd(end);
  }
  out += text.slice(origCursor);
  return out;
}

/**
 * Redact URL-bearing CSS values (including relative and protocol-relative
 * url(...) references) while preserving quotes and non-URL tokens.
 */
export function redactCssUrls(value: string): string {
  const text = redactUrlsInText(String(value ?? ""));
  return text.replace(
    /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
    (
      match,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
      closer: string | undefined,
    ) => {
      const inner = doubleQuoted !== undefined ? doubleQuoted : singleQuoted !== undefined ? singleQuoted : bare;
      const trimmed = String(inner ?? "").trim();
      if (!trimmed || trimmed.charAt(0) === "#") return match;
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
      let redacted = trimmed;
      if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || /^[\\/]{2}/.test(trimmed)) {
        redacted = redactUrl(trimmed);
      } else if (/[?#]/.test(trimmed)) {
        redacted = redactBareUrl(trimmed);
      }
      return "url(" + quote + redacted + quote + (closer === ")" ? ")" : "");
    },
  );
}

const HTML_URL_ATTRS = new Set([
  "src",
  "href",
  "poster",
  "action",
  "formaction",
  "data",
  "cite",
  "background",
  "xlink:href",
  "srcset",
  "style",
]);

function htmlUrlAttrKind(name: string): string {
  const lower = name.toLowerCase();
  if (HTML_URL_ATTRS.has(lower)) return lower;
  const sep = Math.max(lower.lastIndexOf("-"), lower.lastIndexOf(":"));
  if (sep !== -1) {
    const suffix = lower.slice(sep + 1);
    if (HTML_URL_ATTRS.has(suffix)) return suffix;
  }
  return "";
}

function redactHtmlAttributeValue(kind: string, raw: string): string {
  if (kind === "srcset") return redactSrcset(raw);
  if (kind === "style") return redactCssUrls(raw);
  const trimmed = raw.trim().replace(/[\t\n\r]/g, "");
  if (!trimmed || trimmed.charAt(0) === "#") return raw;
  let redacted = trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || /^[\\/]{2}/.test(trimmed)) {
    redacted = redactUrl(trimmed);
  } else if (trimmed.charAt(0) === "&") {
    const unwrapped = trimmed
      .replace(/^(?:&quot;|&#34;|&#39;|&apos;)+/i, "")
      .replace(/(?:&quot;|&#34;|&#39;|&apos;)+$/i, "")
      .trim();
    if (/^data:/i.test(unwrapped)) redacted = redactUrl(unwrapped);
    else if (/[?#]/.test(trimmed)) redacted = redactBareUrl(trimmed);
  } else if (/[?#]/.test(trimmed)) {
    redacted = redactBareUrl(trimmed);
  }
  return redacted;
}

function redactUnknownHtmlAttributeValue(raw: string): string {
  const text = redactUrlsInText(raw);
  const trimmed = text.trim();
  if (!trimmed || trimmed.charAt(0) === "#") return text;
  const urlLike =
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    /^[\\/]{2}/.test(trimmed) ||
    (!/\s/.test(trimmed) && /[?#]\S/.test(trimmed));
  return urlLike ? redactHtmlAttributeValue("", text) : text;
}

/**
 * Redact URL-like values in bounded HTML serialization: embedded text URLs,
 * CSS url(...) references, common URL-bearing attributes (including relative
 * and protocol-relative values), and srcset candidate lists. Parses attributes
 * linearly so truncated tags with unclosed quotes or unquoted values are
 * redacted too.
 */
function redactHtmlTag(tag: string): string {
  const len = tag.length;
  let out = "";
  let i = 0;
  if (tag.charAt(0) === "<") {
    let j = 1;
    if (tag.charAt(j) === "/") j++;
    while (j < len && !/[\s/>]/.test(tag.charAt(j))) j++;
    out += tag.slice(0, j);
    i = j;
  }
  while (i < len) {
    const ch = tag.charAt(i);
    if (/\s/.test(ch) || ch === "/" || ch === ">" || ch === "<") {
      out += ch;
      i++;
      continue;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>"'<]/.test(tag.charAt(i))) i++;
    if (i === nameStart) {
      out += ch;
      i++;
      continue;
    }
    const name = tag.slice(nameStart, i);
    const afterName = i;
    let k = i;
    while (k < len && /\s/.test(tag.charAt(k))) k++;
    if (tag.charAt(k) !== "=") {
      out += name + tag.slice(afterName, k);
      i = k;
      continue;
    }
    k++;
    while (k < len && /\s/.test(tag.charAt(k))) k++;
    out += name + tag.slice(afterName, k);
    i = k;
    if (i >= len) break;
    const kind = htmlUrlAttrKind(name);
    const redactValue = (raw: string): string =>
      kind ? redactHtmlAttributeValue(kind, raw) : redactUnknownHtmlAttributeValue(raw);
    const quote = tag.charAt(i);
    if (quote === '"' || quote === "'") {
      const valueStart = i + 1;
      const close = tag.indexOf(quote, valueStart);
      if (close === -1) {
        const raw = tag.slice(valueStart);
        out += quote + redactValue(raw);
        i = len;
      } else {
        const raw = tag.slice(valueStart, close);
        out += quote + redactValue(raw) + quote;
        i = close + 1;
      }
    } else {
      const valueStart = i;
      while (i < len && !/[\s>"']/.test(tag.charAt(i))) i++;
      out += redactValue(tag.slice(valueStart, i));
    }
  }
  return out;
}

export function redactHtmlUrls(value: string): string {
  const text = String(value ?? "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) {
      out += redactCssUrls(text.slice(i));
      break;
    }
    if (lt > i) out += redactCssUrls(text.slice(i, lt));
    let quote = "";
    let gt = -1;
    for (let j = lt + 1; j < text.length; j++) {
      const c = text.charAt(j);
      if (quote) {
        if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        continue;
      }
      if (c === ">") {
        gt = j;
        break;
      }
    }
    if (gt === -1) {
      out += redactHtmlTag(text.slice(lt));
      break;
    }
    out += redactHtmlTag(text.slice(lt, gt + 1));
    i = gt + 1;
  }
  return out;
}

function isStandardSrcsetDescriptor(token: string): boolean {
  const width = /^([1-9]\d*)w$/i.exec(token);
  if (width) return width[1].length <= 10;
  const density = /^(\d+(?:\.\d+)?|\.\d+)[xX]$/.exec(token);
  if (!density) return false;
  const n = Number(token.slice(0, -1));
  return Number.isFinite(n) && n > 0;
}

function normalizeSrcsetDescriptor(rawDescriptor: string): string {
  const tokens = rawDescriptor.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 1) return "";
  const token = tokens[0];
  if (!isStandardSrcsetDescriptor(token)) return "";
  if (/w$/i.test(token)) return token.slice(0, -1) + "w";
  return token.slice(0, -1) + "x";
}

/**
 * Strict srcset parser: quoted URLs (including quoted data URLs with commas
 * and spaces) and unquoted data URLs are parsed as whole candidates; invalid
 * or URL-bearing descriptors are dropped; every emitted URL is redacted.
 */
export function redactSrcset(value: string): string {
  const raw = String(value ?? "").replace(/[\t\n\r]/g, "");
  if (!raw.trim()) return "";
  const out: string[] = [];
  const len = raw.length;
  let i = 0;

  function skipSeparators(): void {
    while (i < len && (/\s/.test(raw.charAt(i)) || raw.charAt(i) === ",")) i++;
  }

  while (i < len && out.length < 50) {
    skipSeparators();
    if (i >= len) break;
    let url = "";
    let expectDescriptor = false;
    const first = raw.charAt(i);
    if (first === '"' || first === "'" || first === "`") {
      const quote = first;
      i++;
      const start = i;
      let closed = false;
      let escaped = false;
      while (i < len) {
        const c = raw.charAt(i);
        if (escaped) {
          escaped = false;
          i++;
          continue;
        }
        if (c === "\\") {
          escaped = true;
          i++;
          continue;
        }
        if (c === quote) {
          closed = true;
          break;
        }
        i++;
      }
      url = raw.slice(start, i);
      if (closed) i++;
      if (closed) expectDescriptor = true;
    } else {
      const start = i;
      while (i < len && !/\s/.test(raw.charAt(i))) i++;
      url = raw.slice(start, i);
      if (url.endsWith(",")) {
        while (url.endsWith(",")) url = url.slice(0, -1);
      } else {
        expectDescriptor = true;
      }
    }
    if (!url) {
      if (!expectDescriptor) continue;
      // Quoted empty URL: still consume possible descriptor/comma below.
    }
    let descriptor = "";
    if (expectDescriptor) {
      let j = i;
      while (j < len && /\s/.test(raw.charAt(j))) j++;
      if (j < len && raw.charAt(j) !== ",") {
        const descStart = j;
        while (j < len && raw.charAt(j) !== ",") j++;
        descriptor = normalizeSrcsetDescriptor(raw.slice(descStart, j));
      }
      i = j < len && raw.charAt(j) === "," ? j + 1 : j;
    }
    if (!url) continue;
    const redacted = redactUrlsInText(redactUrl(url)).slice(0, 2000);
    if (!redacted) continue;
    out.push(redacted + (descriptor ? " " + descriptor : ""));
  }
  return out.join(", ");
}

/**
 * Refuse a private/reserved destination before launching a browser, then route
 * every rendered connection through the same pinned DNS + private-address gate
 * used by scene capture. Test seams are intentionally not exposed here.
 */
export async function startPublicNetworkGuard(
  url: string,
): Promise<PublicNetworkGuard | { error: string }> {
  const gate = createSceneUrlGate(defaultSceneResolveHost, []);
  let allowed = false;
  try {
    allowed = await gate.allows(url);
  } catch {
    allowed = false;
  }
  if (!allowed) {
    return {
      error:
        `Refusing to load ${redactUrl(url)}: publicOnly accepts http(s) URLs whose host resolves only to public addresses. ` +
        "Loopback, link-local, private, metadata and reserved destinations are blocked.",
    };
  }
  try {
    const proxy = await startSceneProxy(gate);
    return {
      proxyUrl: proxy.url,
      blocked: () => gate.blocked.count,
      close: () => proxy.close(),
    };
  } catch {
    return { error: "publicOnly could not start the local network guard for this page." };
  }
}
