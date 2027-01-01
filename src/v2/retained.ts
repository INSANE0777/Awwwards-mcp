import { z } from "zod";
import { designBriefOutputSchema } from "../brief-contracts.js";
import { verifyFlowArgsSchema } from "../verify-flow.js";
import { scene3dVerifySchema } from "../tools/scene.js";
import { verifyBuildOutputSchema } from "../verify-contracts.js";
import { asMcpResult, viewportSchema, waitStrategySchema, type ToolContext } from "../tools/shared.js";

// Retained 1.x tools with v2-native descriptions. Their input contracts and
// handler behaviour are unchanged; only the surrounding routing prose moves to
// the v2 names so a v2 client never sees a dead tool reference.
export function registerCreateDesignBriefV2(ctx: ToolContext): void {
  ctx.tool(
    "create_design_brief",
    "Synthesize a cited design direction from 2-5 Awwwards site slugs plus a project goal. Uses cached detail (including its element list) and Motion DNA evidence first and fetches only missing details; includeStructure=true also runs a browser band analysis per reference. Returns one Markdown text block containing versioned JSON: shared signals vs one-site outliers, evidence gaps, an evidence-backed interaction plan, and reduced-motion/content/keyboard guardrails. The structuredContent field mirrors that JSON. Use search_references to find slugs; use get_reference for raw side-by-side DNA and inspect_page for a band map - this tool synthesizes a brief; it does not score a build or run a motion census.",
    {
      slugs: z
        .array(z.string().regex(/^[\w-]+$/))
        .min(2)
        .max(5)
        .refine(
          (slugs) => new Set(slugs.map((slug) => slug.toLowerCase())).size === slugs.length,
          "slugs must be distinct",
        )
        .describe("Two to five distinct site slugs from search_references (letters, digits, underscores or hyphens; no duplicates)"),
      goal: z.string().trim().min(1).max(2000).describe("Project goal the brief must serve, e.g. 'a portfolio for a type foundry'; required and non-blank"),
      audience: z.string().trim().min(1).max(1000).optional().describe("Optional target audience; carried into the brief's direction summary"),
      constraints: z.array(z.string().trim().min(1).max(1000)).max(20).optional().describe("Optional list of project constraints (max 20), e.g. 'no WebGL', 'must work without JS'"),
      includeStructure: z.boolean().default(false).describe("Also run the structure inspector for each reference (needs Playwright; one browser launch per site)"),
      viewport: viewportSchema,
      waitStrategy: waitStrategySchema,
      maxBands: z.number().int().min(5).max(60).default(12).describe("Band cap for the optional structure pass (5-60, default 12)"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    (args: any) => asMcpResult(ctx.handlers.create_design_brief(args)),
    designBriefOutputSchema,
  );
}

export function registerBuildProjectV2(ctx: ToolContext): void {
  ctx.tool(
    "build_project",
    "Convert a single-file exact rebuild (any local .html, e.g. the rebuild flow's full-page-exact.html) into a runnable Vite, Astro or Next.js project: sections become components, CSS is emitted as one source-ordered stylesheet (site.css or globals.css; :root rules, nested @layer order statements and anonymous @layer blocks stay in place and no tokens.css/shared.css/section-N.css is emitted), gsap timelines re-wire in the framework idiom (useEffect + gsap.context on Next), assets carried (srcset/imagesrcset/poster and CSS image-set copied; CSS refs rebased per target, Next head/sections rewrite local candidates to root-absolute /..., Vite/Astro markup stays relative). Local rebuild-shape @import and standard local <link media> fold with conditions; missing local imports drop; retained remote imports warn, conditional folded imports merge their condition when representable else drop with a warning, and empty media intersections drop with a warning (all warnings redacted, capped), and local links whose order against a later kept/non-foldable stylesheet link would invert stay linked. Next JSX validates tag names (invalid tags escaped, never JSX expressions), normalizes unquoted/mixed-case attributes, parses unquoted section scripts, drops inline on* handlers with a warning in both JSX and opaque HTML, and preserves pre/textarea/nested white-space pre* text. All emitters always emit motion.manifest.json plus skeleton modules; optional motion (analyze_motion census JSON path, including observedMotion tracks) feeds measured data into the manifest while legacy scripts stay, and authored=true drops legacy scripts and wires the skeleton modules (motion alone leaves skeletons inert). Triggers with >=2 observed keyframes (scrub/enter, including guarded inner-scroller scroller lookups with window fallback) synthesize real GSAP timelines in the Next hooks and Vite/Astro modules; census-only triggers keep inert TODO placeholders. Reads a local file and writes the project dir. The output is source, not a servable site: install and build it (npm install && npm run build) and serve the generated output (Vite/Astro dist, Next .next with next start), not the raw scaffold directory. Pairs with verify_build: build -> convert -> verify.",
    {
      htmlPath: z.string().describe("Local path to the single-file rebuild html to convert"),
      target: z.enum(["vite", "astro", "next"]).describe("Framework of the generated project"),
      out: z.string().describe("Directory to scaffold the project into (created as needed)"),
      name: z.string().optional().describe("package.json name (default rebuild-site)"),
      motion: z.string().optional().describe("Optional path to an analyze_motion census JSON file; wires measured motion skeletons/manifest"),
      authored: z.boolean().optional().describe("Drop legacy page scripts and wire motion skeletons (default false)"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.build_project(args)),
  );
}

export function registerVerifyBuildV2(ctx: ToolContext): void {
  ctx.tool(
    "verify_build",
    "Compare a built site against a reference (an Awwwards winner, a client's old site, any URL): band-structure match + motion fingerprint similarity, with a pass/warn/fail verdict and evidence lines. Band labels are #id.firstClass, so give your rebuild's sections stable ids/classes; anonymous rebuild labels (empty/body, or duplicates) fall back to tag+height matching. compact=true returns the verdict, overall and band score, band counts (matched, refOnly, buildOnly), motion score and captureStable (false when either capture moved during sampling; null when stability could not be verified); omit it for evidence lines. compact=true also substitutes a summary for fidelity (metrics/counts/pixel plus deltaCount, no deltas array) and motionFidelity (status, headline metrics, metric groups and deltaCount, no deltas array). Closes the design loop: build -> verify -> fix -> re-verify. Reference can be an award site found via search_references, compared read-only via get_reference. scene3d is a SEPARATE opt-in 3D gate: it replays a capture_page scene pack's checkpoints on the build canvas, compares cropped PNGs pixel-by-pixel and returns its own status/verdict under scene3d (with diff PNGs), keeping overall/verdict legacy semantics; the legacy pass never certifies a canvas, and without pixelThreshold + maxChangedFraction it reports metrics only (inconclusive). fidelity=true adds a SEPARATE opt-in DOM+visual evidence gate under fidelity: matched visible text/media blocks with blockMatch/text/position/overlap/size/color/style metrics, worst deltas and a viewport pixel diff; it is evidence only and never changes overall/verdict. motionFidelity=true adds a SEPARATE opt-in aligned motion evidence gate under motionFidelity: matched reference/build triggers, trajectories, timing/easing, pin/snap, interactions and filmstrip frames with ranked redacted deltas; evidence only, never changes overall/verdict. Warning: this tool is not read-only when motionFidelity is enabled — motionFidelity=true performs real Playwright hover/focus/click input on reference/build pages (no force), can mutate DOM state, fire handlers, submit forms or navigate; use only on URLs you are authorized to inspect. verify_build has no publicOnly option; the shared DNS/private-IP guard and loopback proxy are active only when scene3d is also requested (motionFidelity captures then use that proxy), and clicks remain real input regardless. motionFidelity=false (default) keeps the legacy read-only-like capture flow, yet the tool still advertises readOnlyHint: false conservatively.",
    {
      buildUrl: z.url().describe("URL of the build to verify"),
      referenceUrl: z.url().describe("URL of the reference site to match"),
      waitStrategy: z
        .enum(["load", "networkidle"])
        .optional()
        .describe("'load' waits for load plus settle; 'networkidle' waits for network quiet; omit to let the orchestrator use its scroll-census default"),
      viewport: viewportSchema,
      domDiff: z.boolean().default(false).describe("body-subtree structural diff between reference and build"),
      scene3d: scene3dVerifySchema
        .optional()
        .describe("opt-in visual 3D gate: replay a capture pack's checkpoints on the build canvas"),
      fidelity: z.boolean().default(false).describe("opt-in DOM+visual fidelity evidence gate: visible block matching, text/position/overlap/size/color/style metrics, worst deltas and viewport pixel diff; evidence only, never changes overall/verdict"),
      motionFidelity: z.boolean().default(false).describe("opt-in aligned motion fidelity evidence gate: matched trigger ranges, trajectory/timing metrics, pin/snap/interaction/filmstrip deltas; evidence only, never changes overall/verdict; WARNING: performs real Playwright hover/focus/click input on reference and build pages (no force), can mutate DOM state, fire handlers, submit forms or navigate; use only on URLs you are authorized to inspect (verify_build has no publicOnly option; the shared DNS/private-IP guard and loopback proxy are active only when scene3d is also requested, and clicks remain real input regardless)"),
      compact: z
        .boolean()
        .optional()
        .describe("compact=true returns the verdict, overall and band score, band counts, motion score and captureStable (plus fidelity and motionFidelity summaries without deltas when present); omit for evidence lines"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    (args: any, sdkCtx?: { mcpReq?: { signal?: AbortSignal } }) =>
      asMcpResult(
        ctx.handlers.verify_build({
          ...args,
          ...(sdkCtx?.mcpReq?.signal ? { signal: sdkCtx.mcpReq.signal } : {}),
        }),
      ),
    verifyBuildOutputSchema,
  );
}

export function registerVerifyFlowV2(ctx: ToolContext): void {
  ctx.registerTool(
    "verify_flow",
    {
      description:
        "Step-aligned comparison of interaction flows: runs the same 1-6 scroll/click/wait/hover/focus/type steps on a build and a reference page (two fresh headless launches, desktop or mobile), then compares path, scroll mode/delta, skeleton hash, text hash and element count after each step. scroll drives the detected active scroller (inner element when detected, else window/document; detection bounded to 3000 nodes, and an inner scroller that disappears after a re-render makes the step unknown rather than silently scrolling the window). hover uses Playwright actionability without force, focus uses locator focus, and type uses locator.fill (replaces the field value; can enter text into password/sensitive fields, reported state paths omit query/hash, and all typed text is scrubbed from every report field); hover/focus/type/scroll/click each settle 150 ms. A step is same only when both sides are complete and untruncated (skeleton hash covers up to 4000 body nodes and text up to 50,000 chars); truncated or failed states are unknown. No screenshots: hashes are evidence, not visual truth. A click or type can still trigger client-side mutations. Runs on URLs you are authorized to inspect. Use verify_build for a scored structure/motion comparison; build_project converts a local file into a project and never verifies. Needs the optional Playwright dependency.",
      inputSchema: verifyFlowArgsSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args: any) => asMcpResult(ctx.handlers.verify_flow(args)),
  );
}

export function registerAnalyzeNetworkCaptureV2(ctx: ToolContext): void {
  ctx.tool(
    "analyze_network_capture",
    "Offline API-surface evidence from a local HAR 1.2 file (browser devtools export): groups requests by method + origin + path template (ISO dates, versions, UUIDs, hex ids and numbers templated; emails, tokens and long high-entropy segments redacted), with counts, statuses, content types and query names only. Reads the file only - never fetches recorded URLs, never returns bodies, headers or query values. No network.",
    {
      path: z.string().min(1).describe("Local path to a HAR 1.2 file"),
      top: z.number().int().min(1).max(200).optional().describe("Max groups after sorting (default 50, max 200)"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.analyze_network_capture(args)),
  );
}
