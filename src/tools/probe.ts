import { z } from "zod";
import { asMcpResult, viewportSchema, waitStrategySchema, type ToolContext } from "./shared.js";

const overlaysSchema = z
  .enum(["dismiss", "keep"])
  .default("dismiss")
  .describe(
    "dismiss (default) clicks safe close/deny controls inside known overlays/consent widgets (never accepts, submits or follows links; may run page handlers and change state/URL); keep skips all overlay clicks and leaves overlays untouched, but probe_page still scrolls, moves the pointer, and writes internal marker attributes",
  );

const URL_SCHEME_POLICY =
  "Accepts only http://, https://, and file:// URLs; data:, javascript:, and other schemes are rejected.";

function probeUrlSchema(label: string) {
  return z
    .url({ protocol: /^(https?|file)$/i })
    .describe(`Absolute URL of the page to ${label}. ${URL_SCHEME_POLICY}`);
}

export function registerProbePage(ctx: ToolContext): void {
  ctx.tool(
    "probe_page",
    "Declarative page probe for rebuild measurement: samples selected elements' computed styles and rects at scroll positions (auto-detects an inner overflow-y auto/scroll container and reports scrollMode 'element' + scrollRoot, else 'document'), discovers position:sticky elements once and re-reads their offsets per sample, records hover before/after style diffs with a bounded pointer-reset settle (snapshot failures are reported as per-sample errors), and optionally records metadata for the first 200 network responses of all resource types (bodies are never read or returned) plus a bounded DOM media inventory (DOM scan failures surface media.domError and mediaTruncated). Scroll height is re-measured during sampling; growth extends the scroll plan when to/steps are omitted up to the 150-sample cap, and warning is set when the page cannot scroll, height grows (including explicit-scroll growth), or the 150-sample/4M-character serialized sample budget is hit. No arbitrary JavaScript is accepted; all counts/strings/aggregate output are bounded, and URL-like values in computed styles are redacted. By default overlay dismissal clicks safe close/deny controls inside known overlays/consent widgets (never accepts/submits/follows links; may change page state/URL); pass overlays:\"keep\" to skip all overlay clicks (the probe still scrolls, moves the pointer, and writes internal marker attributes). Runs on any URL you are authorized to inspect. " + URL_SCHEME_POLICY + " Requires the optional Playwright dependency. Evidence is measured output, not authored CSS provenance.",
    {
      url: probeUrlSchema("probe"),
      selectors: z
        .array(z.string().min(1).max(512))
        .max(20)
        .optional()
        .describe("CSS selectors to measure (max 20); each selector returns up to 10 matches per scroll sample"),
      props: z
        .array(z.string().min(1).max(64))
        .max(32)
        .optional()
        .describe(
          "Computed CSS properties to read (max 32; default opacity, transform, position, top, fontSize, color, backgroundColor, zIndex). Supports camelCase or kebab-case names.",
        ),
      scroll: z
        .object({
          from: z.number().int().min(0).optional(),
          to: z.number().int().min(0).optional(),
          step: z.number().int().positive().optional(),
          steps: z.number().int().min(1).max(150).optional(),
        })
        .optional()
        .describe(
          "Scroll sampling window in CSS px for the detected active scroller (window/document or an inner overflow-y auto/scroll container, reported as scrollMode/scrollRoot): from (default 0) to (default max scroll), step (default 150) or evenly spaced steps (max 150 samples). Omit to for the default top-to-bottom sweep (step 150, capped at 150 samples; lazy/growing pages are re-measured and extended up to the cap when to/steps are omitted; explicit scroll options limit extension; warning reports explicit-scroll growth, the 150-sample cap, or the 4M-character sample budget); pass { steps: 1 } for a top-only sample.",
        ),
      hover: z
        .array(
          z.object({
            selector: z.string().min(1).max(512),
            index: z.number().int().min(0).optional(),
          }),
        )
        .max(10)
        .optional()
        .describe(
          "Selectors to hover one at a time (max 10); returns rect and computed before/after style diff; never clicks. Pointer resets to (0,0) settle briefly between targets; snapshot failures return a per-sample error with before styles preserved",
        ),
      media: z
        .boolean()
        .optional()
        .describe(
          "Include metadata for the first 200 network responses of all resource types (bodies are never read or returned) and bounded DOM media inventory (img/video/audio/sources; max 100 elements). A failed DOM scan sets media.domError and mediaTruncated",
        ),
      sticky: z
        .boolean()
        .optional()
        .describe(
          "Discover position:sticky elements once (bounded DOM scan, max 20 tracked) and include their viewport offsets per scroll sample; stickyCount/stickyTruncated report discovery coverage",
        ),
      overlays: overlaysSchema,
      viewport: viewportSchema,
      waitStrategy: waitStrategySchema,
      publicOnly: z
        .boolean()
        .optional()
        .describe("Refuse private/loopback/metadata destinations and route every browser connection through the pinned public-address guard"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    (args: any) => asMcpResult(ctx.handlers.probe_page(args)),
  );
}

export function registerDumpComputed(ctx: ToolContext): void {
  ctx.tool(
    "dump_computed",
    "Dump computed styles, rects, text and optional HTML for every element matching a selector at a chosen depth. Walks all matched roots in document order within maxNodes (default 200, max 500), returning count, rootsDumped and a bounded node list with per-node paths, tags, classes, rects and requested computed CSS properties; URL-like values in styles, text and html are redacted, and includeHtml returns a bounded outerHTML-like serialization (<=500 chars; comments omitted, attributes/children capped), not raw DOM outerHTML. truncated is set when roots, nodes, depth levels or a node's 300-child cap are skipped. No arbitrary JavaScript is accepted. By default overlay dismissal clicks safe close/deny controls inside known overlays/consent widgets (never accepts/submits/follows links; may change page state/URL); pass overlays:\"keep\" to skip all overlay clicks. Runs on any URL you are authorized to inspect. " + URL_SCHEME_POLICY + " Requires the optional Playwright dependency.",
    {
      url: probeUrlSchema("inspect"),
      selector: z
        .string()
        .min(1)
        .max(512)
        .describe("CSS selector of the subtree root(s); all matches are walked in document order within maxNodes"),
      depth: z.number().int().min(0).max(12).optional().describe("Descendant depth to walk (default 2, max 12)"),
      maxNodes: z.number().int().min(1).max(500).optional().describe("Maximum nodes returned (default 200, max 500)"),
      props: z
        .array(z.string().min(1).max(64))
        .max(32)
        .optional()
        .describe("Computed CSS properties to read (max 32; default opacity, transform, position, top, fontSize, color, backgroundColor, zIndex)"),
      includeHtml: z
        .boolean()
        .optional()
        .describe(
          "Include a bounded redacted outerHTML-like serialization per node (<=500 chars; comments omitted, attributes/children capped, URL-like values redacted), not raw DOM outerHTML",
        ),
      overlays: overlaysSchema,
      viewport: viewportSchema,
      waitStrategy: waitStrategySchema,
      publicOnly: z
        .boolean()
        .optional()
        .describe("Refuse private/loopback/metadata destinations and route every browser connection through the pinned public-address guard"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    (args: any) => asMcpResult(ctx.handlers.dump_computed(args)),
  );
}

export function registerCaptureWebglProgram(ctx: ToolContext): void {
  ctx.tool(
    "capture_webgl_program",
    "Capture WebGL1/WebGL2 shader source and linked program/uniform metadata by hooking shaderSource/attachShader/detachShader/linkProgram before page scripts run. Returns bounded shader sources deduped by full-source hash, program-shader links, snapshot-time uniform names/types/values, and canvas enumeration labels (tag#id.class[index], not unique CSS selectors; canvasesTruncated is true when the page has more than 32 canvases). Read-only: performs no clicks or form submits. Main-thread WebGLRenderingContext/WebGL2RenderingContext only; workers, OffscreenCanvas, iframe realms, WebGPU and hostile-page tampering are not covered. Requires the optional Playwright dependency. Runs on any URL you are authorized to inspect. " + URL_SCHEME_POLICY,
    {
      url: probeUrlSchema("inspect"),
      viewport: viewportSchema,
      waitStrategy: waitStrategySchema,
      publicOnly: z
        .boolean()
        .optional()
        .describe("Refuse private/loopback/metadata destinations and route every browser connection through the pinned public-address guard"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    (args: any) => asMcpResult(ctx.handlers.capture_webgl_program(args)),
  );
}
