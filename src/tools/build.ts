import { z } from "zod";
import { asMcpResult, type ToolContext } from "./shared.js";
import { sceneAssetBindingsSchema } from "./scene.js";

export function registerBuildProject(ctx: ToolContext): void {
  ctx.tool(
    "build_project",
    "Convert a single-file exact rebuild (any local .html, e.g. the rebuild flow's full-page-exact.html) into a runnable Vite, Astro or Next.js project: sections become components, CSS is emitted as one source-ordered stylesheet (site.css or globals.css; :root rules, nested @layer order statements and anonymous @layer blocks stay in place and no tokens.css/shared.css/section-N.css is emitted), gsap timelines re-wire in the framework idiom (useEffect + gsap.context on Next), assets carried (srcset/imagesrcset/poster and CSS image-set copied; CSS refs rebased per target, Next head/sections rewrite local candidates to root-absolute /..., Vite/Astro markup stays relative). Local rebuild-shape @import and standard local <link media> fold with conditions; missing local imports drop; retained remote imports warn, conditional folded imports merge their condition when representable else drop with a warning, and empty media intersections drop with a warning (all warnings redacted, capped), and local links whose order against a later kept/non-foldable stylesheet link would invert stay linked. Next JSX validates tag names (invalid tags escaped, never JSX expressions), normalizes unquoted/mixed-case attributes, parses unquoted section scripts, drops inline on* handlers with a warning in both JSX and opaque HTML, and preserves pre/textarea/nested white-space pre* text. All emitters always emit motion.manifest.json plus skeleton modules; optional motion (analyze_scroll_map census JSON path, including observedMotion tracks) feeds measured data into the manifest while legacy scripts stay, and authored=true drops legacy scripts and wires the skeleton modules (motion alone leaves skeletons inert). Triggers with >=2 observed keyframes (scrub/enter, including guarded inner-scroller `scroller` lookups that fall back to window scroll when the captured root is missing) synthesize real GSAP timelines in the Next hooks and Vite/Astro modules; census-only triggers keep inert TODO placeholders. Reads a local file and writes the project dir. The output is source, not a servable site: install and build it (npm install && npm run build) and serve the generated output (Vite/Astro dist, Next .next with next start), not the raw scaffold directory. Pairs with verify_build: build → convert → verify.",
    {
      htmlPath: z.string().describe("Local path to the single-file rebuild html to convert"),
      target: z.enum(["vite", "astro", "next"]).describe("Framework of the generated project"),
      out: z.string().describe("Directory to scaffold the project into (created as needed)"),
      name: z.string().optional().describe("package.json name (default rebuild-site)"),
      motion: z.string().optional().describe("Optional path to an analyze_scroll_map census JSON file; wires measured motion skeletons/manifest"),
      authored: z.boolean().optional().describe("Drop legacy page scripts and wire motion skeletons (default false)"),
    },
    // First local-write tool in the suite, on purpose: it reads a local html and
    // scaffolds a project directory — no awwwards.com traffic, nothing remote.
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.build_project(args)),
  );
}

export function registerBuildPoseStub(ctx: ToolContext): void {
  ctx.tool(
    "build_pose_stub",
    "Render a captured pose grid (pose-grid-v1 from capture_pose_3d) as a standalone scroll-scrubbed three.js stub page: frames preloaded inline, a synthesized camera path interpolated between snapshot scroll ratios (guidance only — the pose grid stores frames and scroll ratios, not recovered camera transforms), prefers-reduced-motion static fallback, optional census-derived st/pin/ease suggestions. Pure build — no page fetches, no awwwards.com access.",
    {
      poseGrid: z.any().describe("PoseGrid object as returned by capture_pose_3d (id pose-grid-v1)"),
      scrollCensus: z.any().optional()
        .describe("Optional ScrollCensus from analyze_scroll_map — adds suggestion notes + comment hints"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.build_pose_stub(args)),
  );
}

export function registerBuildGsapStub(ctx: ToolContext): void {
  ctx.tool(
    "build_gsap_stub",
    "Generate a runnable GSAP+ScrollTrigger timeline stub from captured motion evidence (scroll census anims, synthesized observedMotion keyframe tracks when present, + optional synthesized camera anchors from a pose grid; observed scrub/enter tracks emit real fromTo timelines with scrollTrigger start/end/scrub or toggleActions, supersede overlapping census/measured timelines and inherit their measured pin/scrub flags; the standalone stub maps inner-scroller captures to window scroll) - pure build from provided JSON, no page fetches",
    { scrollCensus: z.any().describe("Full ScrollCensus JSON from analyze_scroll_map (anims[] + gsapTriggers[] required; compact output is rejected)"), poseGrid: z.any().optional().describe("PoseGrid JSON from capture_pose_3d (adds a synthesized scroll-driven camera module — guidance, not recovered camera data)") },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.build_gsap_stub(args)),
  );
}

export function registerBuildMotionManifest(ctx: ToolContext): void {
  ctx.tool(
    "build_motion_manifest",
    "Build a motion.manifest.json scaffold from measured evidence: an analyze_page_structure result (bands) + an analyze_scroll_map census, with optional section overrides. Sections are mapped best-effort from each band's tag + first #id/.class token in its label (or sections[].selector) — no markup is available, so DOM initial-state hints are empty; census triggers still attribute to sections by those tokens. Observed scroll-motion tracks normalize leniently and merge as triggers carrying keyframes/props/motionKind (scrub/enter)/staggerGroup plus scrollMode/scrollRoot (redacted full-input labels, safe CSS prop/style keys); observed ranges/keyframes take precedence over census rows for the same selector while measured pin/scrub flags are preserved and ORed across every duplicate matching trigger, and observed-only censuses count as measured. An optional measured evidence graph (scrollCensus.evidence from analyze_scroll_map motionEvidence=true, or a top-level evidence object) is normalized leniently and mapped to additive manifest.evidence/manifest.variants plus trigger channels/keyframes/snap/easeEvidence/provenance/confidence/gaps; legacy manifest output without evidence is unchanged. Returns { manifest, measured:false, censusAnims, warnings, note }. Never throws ({ error } on invalid input). Pure/offline — no page fetches.",
    {
      bands: z.any().describe("analyze_page_structure result object (must carry bands[])"),
      scrollCensus: z.any().describe("analyze_scroll_map result object (anims[] + gsapTriggers[] required; may include the optional motionEvidence evidence graph)"),
      evidence: z.any().optional().describe("Optional MotionEvidenceGraph from analyze_scroll_map motionEvidence=true (also accepted inside scrollCensus.evidence); adds manifest.evidence/manifest.variants and trigger channels/keyframes/snap/easeEvidence/provenance/confidence/gaps"),
      sections: z
        .array(z.object({ label: z.string().min(1), selector: z.string().optional() }))
        .max(60)
        .optional()
        .describe("Optional section overrides in build order; selector supplies the #id/.class tokens instead of the band label"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.build_motion_manifest(args)),
  );
}

export function registerBuildSceneStub(ctx: ToolContext): void {
  ctx.tool(
    "build_scene_stub",
    "Generate an offline Vite + Three.js scaffold from a capture_scene_3d evidence pack (scene-evidence-v1), not a recovery: the pack stores rendered frames and observed responses, so unless the experimental three adapter recorded a bounded scene summary, no scene graph, camera, controls, shader source or geometry is read, and captured application code, shader source, userData and callbacks are never executed. With evidence.three it recreates only Box/Plane/Sphere/Cylinder primitive meshes with position/quaternion/scale, MeshStandard/MeshBasic colour/opacity and locally bound texture maps, plus a static perspective camera applied from its exact captured matrix (matrix auto-update off); captured controls are never recreated, and unsupported geometry, materials, cameras and controls are listed as unresolved instead of guessed. Validates evidencePath itself (regular file, <=2 MiB, inside <cache>/scene-captures or a pack exported with top-level \"exported\": true) and up to 32 assetBindings (resourceId must be an observed inventory row that is not a script or shader; localPath must exist, be a regular non-symlink file <=64 MiB with a glb/gltf/bin/png/jpg/jpeg/webp/ktx2/hdr/exr extension; traversal and duplicate resourceIds are rejected). Returns files[{path,content}] (package.json with pinned three 0.160.0 + vite and dev/build/preview scripts, index.html, src/main.js with resize, reduced-motion static render, GLTFLoader for a bound model, texture loading, a clearly labelled placeholder plane when no model or captured mesh exists, disposal on pagehide and a load-failure message, scene.json describing bindings and frame references, and a provenance README), assetCopies[{from,to}] to public/assets/<assetId>.<ext>, unresolved[], authoredDefaults[] and provenance; mode is \"reconstructed-subset\" when a glb/gltf model is bound or the three adapter recorded at least one supported mesh, otherwise \"placeholder\". Deterministic and byte-stable, and strictly offline: no fetch, no install, no directory writes - copy assetCopies, then run npm install && npm run build yourself.",
    {
      evidencePath: z
        .string()
        .min(1)
        .max(4096)
        .describe("Local scene-evidence-v1 JSON from capture_scene_3d, under <cache>/scene-captures or an exported pack"),
      assetBindings: sceneAssetBindingsSchema.optional(),
      title: z.string().min(1).max(200).optional().describe("Title for index.html and the provenance README"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.build_scene_stub(args)),
  );
}

export function registerAnalyzeStack(ctx: ToolContext): void {
  ctx.tool(
    "analyze_stack",
    "Fingerprint a page's framework (Next.js/Astro/Nuxt/Remix/SvelteKit/WordPress/Webflow/Framer), CSS framework (Tailwind/Bootstrap), and marker libs from fetched HTML — runs on any URL, one polite request, no browser",
    {
      url: z.url().describe("Page URL to fetch and fingerprint"),
      timeoutMs: z.number().int().min(1000).max(30000).optional().describe("Fetch timeout in ms (default 15000)"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    (args: any) => asMcpResult(ctx.handlers.analyze_stack(args)),
  );
}

export function registerGetMotionDna(ctx: ToolContext): void {
  ctx.tool(
    "get_motion_dna",
    "Get the Motion DNA of a website: animation stack, ScrollTrigger/pin/scrub counts, easing vocabulary and duration distribution. Live captures append a `censusSummary` block (per-source scroll-census counts) from the same single launch. Serves the corpus first; live-captures unseen URLs (headless browser required). Responses include `cached` (true when served from cache) and `cacheAgeMs` (ms since capturedAt; 0 for a fresh capture). Cached records older than 90 days or structurally unusable are recaptured. Use `recapture` or its alias `forceRefresh` to bypass the cache.",
    {
      url: z.url().describe("Absolute site URL"),
      recapture: z.boolean().default(false).describe("Force a fresh live capture even if a recent record exists (alias: forceRefresh)"),
      forceRefresh: z.boolean().default(false).describe("Force a fresh live capture even if a recent record exists (alias of recapture)"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    (args: any) => asMcpResult(ctx.handlers.get_motion_dna(args)),
  );
}

export function registerSearchMotion(ctx: ToolContext): void {
  ctx.tool(
    "search_motion",
    "Search captured Motion DNA records: find sites that pin sections, scrub scroll-driven animation, or run a given animation library. Corpus only — live-capture happens via get_motion_dna.",
    {
      lib: z.string().describe("Library token, e.g. 'gsap', 'lenis', 'webgl'").optional(),
      scrubOnly: z.boolean().default(false).describe("Only sites with substantial scroll-scrubbed animation"),
      hasPins: z.boolean().default(false).describe("Only sites that pin sections"),
      limit: z.number().int().min(1).max(50).default(20)
        .describe("Max records to return (1-50, default 20)"),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    (args: any) => asMcpResult(ctx.handlers.search_motion(args)),
  );
}
