import type { DumpComputedOptions, ProbePageOptions } from "../../page-probe.js";
import type { WebglProgramOptions } from "../../webgl-program.js";
import {
  captureProvenance,
  redactCssUrls,
  redactHtmlUrls,
  redactSrcset,
  redactUrl,
  redactUrlsInText,
  startPublicNetworkGuard,
  type PublicNetworkGuard,
} from "../../public-net.js";
import type { ViewportName } from "../../viewport.js";
import type { HandlerContext } from "../context.js";
import { errorResponse, text } from "../types.js";
import type { DumpComputedArgs, ProbePageArgs, ToolResponse } from "../types.js";

const MAX_ERROR_CHARS = 500;
const ALLOWED_PROBE_PROTOCOLS = new Set(["http:", "https:", "file:"]);

function validateProbeUrlScheme(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Invalid URL: expected an absolute http://, https://, or file:// URL.";
  }
  if (!ALLOWED_PROBE_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    const rawScheme = parsed.protocol.toLowerCase().replace(/:$/, "");
    const scheme = rawScheme.replace(/[^a-z0-9+.-]/g, "").slice(0, 20) || "unknown";
    return `Unsupported URL scheme "${scheme}": only http://, https://, and file:// URLs are allowed.`;
  }
  return null;
}

function sanitizeErrorText(value: unknown, fallback: string): string {
  let message = "";
  try {
    message = value instanceof Error ? value.message : String(value ?? "");
  } catch {
    message = "";
  }
  const redacted = redactUrlsInText((message || fallback).slice(0, 10_000));
  return redacted.slice(0, MAX_ERROR_CHARS) || fallback;
}

function errorToolResponse(message: string): ToolResponse {
  return { content: [text(message)], isError: true };
}

function sanitizedErrorResponse(err: unknown): ToolResponse {
  const response = errorResponse(err);
  const first = response.content[0];
  const raw = first && first.type === "text" ? String(first.text ?? "") : "";
  return errorToolResponse(sanitizeErrorText(raw, "awwwards-mcp request failed"));
}

function blockedByGuard(guard: PublicNetworkGuard): ToolResponse {
  return errorToolResponse(
    `publicOnly blocked ${guard.blocked()} request(s) that resolved to a private, loopback, metadata or reserved destination. Refusing to return evidence from a page that did not load fully.`,
  );
}

function redactUrlValue(value: string, kind: "url" | "srcset", max: number): string {
  // Redact the full value first: clipping before redaction can drop the `@`
  // delimiter of a long URL userinfo and turn the secret into a "hostname".
  const redacted = kind === "srcset" ? redactSrcset(value) : redactUrl(value);
  return redacted.slice(0, max);
}

function redactStyleMap(raw: any): any {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    const v = (raw as any)[key];
    out[String(key).slice(0, 64)] =
      typeof v === "string" ? redactCssUrls(v).slice(0, 240) : v;
  }
  return out;
}

function redactTextValue(value: string, max: number): string {
  return redactUrlsInText(value).slice(0, max);
}

function redactMediaElementForOutput(raw: any): any {
  if (!raw || typeof raw !== "object") return raw;
  const out: any = { ...raw };
  if (typeof out.currentSrc === "string") out.currentSrc = redactUrlValue(out.currentSrc, "url", 500);
  if (typeof out.src === "string") out.src = redactUrlValue(out.src, "url", 500);
  if (typeof out.poster === "string") out.poster = redactUrlValue(out.poster, "url", 500);
  if (typeof out.srcset === "string") out.srcset = redactUrlValue(out.srcset, "srcset", 300);
  if (Array.isArray(out.sources)) {
    out.sources = out.sources.map((source: any) => {
      if (!source || typeof source !== "object") return source;
      const copy: any = { ...source };
      if (typeof copy.src === "string") copy.src = redactUrlValue(copy.src, "url", 500);
      if (typeof copy.srcset === "string") copy.srcset = redactUrlValue(copy.srcset, "srcset", 300);
      return copy;
    });
  }
  return out;
}

function redactResultUrls(result: any, fallback: string): any {
  const out: any = { ...result };
  if (typeof out.url === "string") out.url = redactUrlValue(out.url, "url", 1000);
  if (typeof out.finalUrl === "string") out.finalUrl = redactUrlValue(out.finalUrl, "url", 1000);
  if (typeof out.error === "string") out.error = sanitizeErrorText(out.error, fallback);
  return out;
}

function redactProbeResultForOutput(result: any): any {
  const out = redactResultUrls(result, "probe_page failed");
  if (typeof out.scrollRoot === "string") {
    out.scrollRoot = redactUrlsInText(out.scrollRoot).slice(0, 120);
  }
  if (typeof out.warning === "string") {
    out.warning = sanitizeErrorText(out.warning, "");
  }
  if (out.media && typeof out.media === "object") {
    const media: any = out.media;
    out.media = {
      ...media,
      ...(typeof media.domError === "string"
        ? { domError: sanitizeErrorText(media.domError, "media DOM scan failed") }
        : {}),
      ...(Array.isArray(media.responses)
        ? {
            responses: media.responses.map((record: any) => {
              if (!record || typeof record !== "object") return record;
              const copy: any = { ...record };
              if (typeof copy.url === "string") copy.url = redactUrlValue(copy.url, "url", 1000);
              return copy;
            }),
          }
        : {}),
      ...(Array.isArray(media.elements)
        ? { elements: media.elements.map((el: any) => redactMediaElementForOutput(el)) }
        : {}),
    };
  }
  if (Array.isArray(out.selectorErrors)) {
    out.selectorErrors = out.selectorErrors.map((entry: any) =>
      entry && typeof entry === "object" && typeof entry.error === "string"
        ? { ...entry, error: redactUrlsInText(entry.error).slice(0, 240) }
        : entry,
    );
  }
  if (Array.isArray(out.scrollSamples)) {
    out.scrollSamples = out.scrollSamples.map((sample: any) => {
      if (!sample || typeof sample !== "object") return sample;
      const copy: any = { ...sample };
      if (
        copy.selectors &&
        typeof copy.selectors === "object" &&
        !Array.isArray(copy.selectors)
      ) {
        const selectors: Record<string, unknown> = {};
        for (const sel of Object.keys(copy.selectors)) {
          const matches = copy.selectors[sel];
          selectors[sel] = Array.isArray(matches)
            ? matches.map((match: any) =>
                match && typeof match === "object"
                  ? { ...match, styles: redactStyleMap(match.styles) }
                  : match,
              )
            : matches;
        }
        copy.selectors = selectors;
      }
      return copy;
    });
  }
  if (Array.isArray(out.hoverSamples)) {
    out.hoverSamples = out.hoverSamples.map((sample: any) => {
      if (!sample || typeof sample !== "object") return sample;
      const copy: any = { ...sample };
      if (copy.before && typeof copy.before === "object") {
        copy.before = redactStyleMap(copy.before);
      }
      if (copy.after && typeof copy.after === "object") {
        copy.after = redactStyleMap(copy.after);
      }
      if (typeof copy.error === "string") {
        copy.error = sanitizeErrorText(copy.error, "hover failed");
      }
      return copy;
    });
  }
  return out;
}

function redactDumpNodeForOutput(node: any): any {
  if (!node || typeof node !== "object") return node;
  const copy: any = { ...node };
  if (copy.styles && typeof copy.styles === "object") {
    copy.styles = redactStyleMap(copy.styles);
  }
  if (typeof copy.text === "string") copy.text = redactTextValue(copy.text, 200);
  if (typeof copy.html === "string") {
    copy.html = redactHtmlUrls(copy.html.slice(0, 8000)).slice(0, 500);
  }
  return copy;
}

function redactDumpResultForOutput(result: any): any {
  const out = redactResultUrls(result, "dump_computed failed");
  if (Array.isArray(out.nodes)) out.nodes = out.nodes.map(redactDumpNodeForOutput);
  return out;
}

function provenanceFor(
  requestedUrl: string,
  resultUrl: string | undefined,
  fallbackUrl: string | undefined,
  viewport: ViewportName,
  settlePolicy: string,
) {
  return captureProvenance(requestedUrl, resultUrl ?? fallbackUrl ?? requestedUrl, viewport, settlePolicy);
}

export async function probe_page(ctx: HandlerContext, args: ProbePageArgs): Promise<ToolResponse> {
  const schemeError = validateProbeUrlScheme(args.url);
  if (schemeError) return errorToolResponse(schemeError);
  const guard = args.publicOnly ? await startPublicNetworkGuard(args.url) : null;
  if (guard && "error" in guard) {
    return errorToolResponse(sanitizeErrorText(guard.error, "publicOnly refused this URL."));
  }
  try {
    const run =
      ctx.deps.probePageFn ??
      ((url: string, opts?: ProbePageOptions) =>
        import("../../page-probe.js").then((m) => m.probePage(url, opts)));
    const viewport = args.viewport ?? "desktop";
    const waitStrategy = args.waitStrategy ?? "load";
    const result = await run(args.url, {
      selectors: args.selectors,
      props: args.props,
      scroll: args.scroll,
      hover: args.hover,
      media: args.media,
      sticky: args.sticky,
      overlays: args.overlays ?? "dismiss",
      viewport,
      waitStrategy,
      ...(guard ? { proxyServer: guard.proxyUrl } : {}),
    });
    if ("error" in result) {
      return errorToolResponse(sanitizeErrorText(result.error, "probe_page failed"));
    }
    if (guard?.blocked()) return blockedByGuard(guard);
    const safe = redactProbeResultForOutput(result);
    const finalUrl = typeof safe.finalUrl === "string" ? safe.finalUrl : undefined;
    const fallbackUrl = typeof safe.url === "string" ? safe.url : undefined;
    return {
      content: [
        text(
          JSON.stringify(
            {
              ...safe,
              provenance: provenanceFor(args.url, finalUrl, fallbackUrl, viewport, `probe_page:${waitStrategy}`),
            },
            null,
            1,
          ),
        ),
      ],
    };
  } catch (err) {
    return sanitizedErrorResponse(err);
  } finally {
    await guard?.close().catch(() => undefined);
  }
}

export async function dump_computed(ctx: HandlerContext, args: DumpComputedArgs): Promise<ToolResponse> {
  const schemeError = validateProbeUrlScheme(args.url);
  if (schemeError) return errorToolResponse(schemeError);
  const guard = args.publicOnly ? await startPublicNetworkGuard(args.url) : null;
  if (guard && "error" in guard) {
    return errorToolResponse(sanitizeErrorText(guard.error, "publicOnly refused this URL."));
  }
  try {
    const run =
      ctx.deps.dumpComputedFn ??
      ((url: string, opts: DumpComputedOptions) =>
        import("../../page-probe.js").then((m) => m.dumpComputed(url, opts)));
    const viewport = args.viewport ?? "desktop";
    const waitStrategy = args.waitStrategy ?? "load";
    const result = await run(args.url, {
      selector: args.selector,
      depth: args.depth,
      maxNodes: args.maxNodes,
      props: args.props,
      includeHtml: args.includeHtml,
      overlays: args.overlays ?? "dismiss",
      viewport,
      waitStrategy,
      ...(guard ? { proxyServer: guard.proxyUrl } : {}),
    });
    if ("error" in result) {
      return errorToolResponse(sanitizeErrorText(result.error, "dump_computed failed"));
    }
    if (guard?.blocked()) return blockedByGuard(guard);
    const safe = redactDumpResultForOutput(result);
    const finalUrl = typeof safe.finalUrl === "string" ? safe.finalUrl : undefined;
    const fallbackUrl = typeof safe.url === "string" ? safe.url : undefined;
    return {
      content: [
        text(
          JSON.stringify(
            {
              ...safe,
              provenance: provenanceFor(args.url, finalUrl, fallbackUrl, viewport, `dump_computed:${waitStrategy}`),
            },
            null,
            1,
          ),
        ),
      ],
    };
  } catch (err) {
    return sanitizedErrorResponse(err);
  } finally {
    await guard?.close().catch(() => undefined);
  }
}

export async function capture_webgl_program(ctx: HandlerContext, args: {
  url: string;
  viewport?: ViewportName;
  waitStrategy?: WebglProgramOptions["waitStrategy"];
  publicOnly?: boolean;
}): Promise<ToolResponse> {
  const schemeError = validateProbeUrlScheme(args.url);
  if (schemeError) return errorToolResponse(schemeError);
  const guard = args.publicOnly ? await startPublicNetworkGuard(args.url) : null;
  if (guard && "error" in guard) {
    return errorToolResponse(sanitizeErrorText(guard.error, "publicOnly refused this URL."));
  }
  try {
    const run =
      ctx.deps.captureWebglProgramFn ??
      ((url: string, opts?: WebglProgramOptions) =>
        import("../../webgl-program.js").then((m) => m.captureWebglProgram(url, opts)));
    const viewport = args.viewport ?? "desktop";
    const waitStrategy = args.waitStrategy ?? "load";
    const result = await run(args.url, {
      viewport,
      waitStrategy,
      ...(guard ? { proxyServer: guard.proxyUrl } : {}),
    });
    if ("error" in result) {
      return errorToolResponse(sanitizeErrorText(result.error, "capture_webgl_program failed"));
    }
    if (guard?.blocked()) return blockedByGuard(guard);
    const safe = redactResultUrls(result, "capture_webgl_program failed");
    const finalUrl = typeof safe.finalUrl === "string" ? safe.finalUrl : undefined;
    const fallbackUrl = typeof safe.url === "string" ? safe.url : undefined;
    return {
      content: [
        text(
          JSON.stringify(
            {
              ...safe,
              provenance: provenanceFor(args.url, finalUrl, fallbackUrl, viewport, `capture_webgl_program:${waitStrategy}`),
            },
            null,
            1,
          ),
        ),
      ],
    };
  } catch (err) {
    return sanitizedErrorResponse(err);
  } finally {
    await guard?.close().catch(() => undefined);
  }
}
