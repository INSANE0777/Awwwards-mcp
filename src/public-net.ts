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
  out = out.replace(/\/\/[^/\s?#]*@/g, "//");
  return out;
}

function redactOpaqueUrl(scheme: string, rest: string): string {
  const body = rest.trim();
  if (!body) return `${scheme}:`;
  if (/^(?:blob|view-source|filesystem|data|https?|javascript|vbscript|mailto|tel|urn):/i.test(body)) {
    return `${scheme}:${redactUrl(body)}`;
  }
  const httpIndex = body.search(/https?:\/\//i);
  if (httpIndex !== -1) {
    return `${scheme}:${redactUrl(body.slice(httpIndex))}`;
  }
  const cleaned = redactBareUrl(body).replace(/^[^/@\s]+@/, "");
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

const URL_START_RE = /(?:[a-z][a-z0-9+-]*:\/\/|(?:blob|view-source|filesystem):|data:|javascript:|vbscript:|mailto:|tel:|urn:|\/\/)/i;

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

/** Redact every URL embedded in free text (errors, logs) via redactUrl. */
export function redactUrlsInText(value: string): string {
  const text = String(value ?? "");
  let out = "";
  let cursor = 0;
  while (cursor < text.length) {
    const rest = text.slice(cursor);
    const match = URL_START_RE.exec(rest);
    if (!match) {
      out += rest;
      break;
    }
    const start = cursor + match.index;
    out += text.slice(cursor, start);
    if (/^data:/i.test(match[0])) {
      const end = findDataUrlEnd(text, start);
      out += redactUrl(text.slice(start, end));
      cursor = end;
      continue;
    }
    if (/^(?:blob|view-source|filesystem|javascript|vbscript|mailto|tel|urn):/i.test(match[0])) {
      // Opaque payloads can contain quotes/parens (javascript:alert('x')) or
      // whitespace-free arguments; consume to the next whitespace/markup
      // delimiter. When the match starts inside a quoted value (CSS url("...")),
      // consume through the matching closing quote so the surrounding wrapper
      // stays intact.
      let end = start + match[0].length;
      const opener = start > 0 ? text.charAt(start - 1) : "";
      let closeQuote = opener === '"' || opener === "'" || opener === "`" ? opener : "";
      if (closeQuote) {
        let escaped = false;
        while (end < text.length) {
          const c = text.charAt(end);
          if (escaped) {
            escaped = false;
            end++;
            continue;
          }
          if (c === "\\") {
            escaped = true;
            end++;
            continue;
          }
          if (c === closeQuote) break;
          end++;
        }
      } else {
        closeQuote = "";
        while (end < text.length && !/[\s<>]/.test(text.charAt(end))) end++;
        // Preserve trailing punctuation/wrappers (e.g. CSS url(...) closing `)`)
        // outside tokens that carry a hierarchical URL; nested opaque payloads
        // consume their own quoting/parens.
        let trimmedEnd = end;
        if (text.slice(start, end).includes("://")) {
          while (
            trimmedEnd > start + match[0].length &&
            /[),.;:\]}]$/.test(text.charAt(trimmedEnd - 1))
          ) {
            trimmedEnd--;
          }
        }
        if (trimmedEnd !== end) {
          out += redactUrl(text.slice(start, trimmedEnd)) + text.slice(trimmedEnd, end);
          cursor = end;
          continue;
        }
      }
      out += redactUrl(text.slice(start, end));
      cursor = end;
      continue;
    }
    let end = start + match[0].length;
    while (end < text.length && !/[\s"'<>`]/.test(text.charAt(end))) end++;
    let trimmed = end;
    while (trimmed > start && /[),.;:\]}]$/.test(text.charAt(trimmed - 1))) trimmed--;
    if (trimmed <= start) {
      out += text.slice(start, end);
    } else {
      out += redactUrl(text.slice(start, trimmed)) + text.slice(trimmed, end);
    }
    cursor = end;
  }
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
      if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.slice(0, 2) === "//") {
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
  const trimmed = raw.trim();
  if (!trimmed || trimmed.charAt(0) === "#") return raw;
  let redacted = trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.slice(0, 2) === "//") {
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
    trimmed.slice(0, 2) === "//" ||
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
  const raw = String(value ?? "");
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
