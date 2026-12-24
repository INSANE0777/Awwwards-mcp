// N2 skeletons: per-section motion modules with the manifest's measured
// constants and a reduced-motion guard. They are inert until `--authored`
// wires them; no legacy page script is imported here.

import type { MotionManifest, MotionTrigger, SectionMotion } from "./motion-manifest.js";
import { MOTION_EVIDENCE_LIMITS, type MotionVisualTrack } from "./motion-evidence.js";
import {
  hasEnrichedTriggerFields,
  synthesizeTimelineCode,
  synthesizeTimelineGroupCode,
  type SynthesizeTriggerInput,
} from "./motion-synthesis.js";
import {
  renderCssScrollAnimation,
  renderInitialStateCss,
  renderReducedMotionCss,
} from "./motion-emit.js";
import {
  renderMicroReducedMotionCss,
  synthesizeMicroInteraction,
} from "./micro-synthesis.js";

export interface SkeletonFile {
  path: string;
  content: string;
}

// SectionNN → "NN" (keeps 3-digit section numbers distinct).
const sectionNN = (section: SectionMotion): string => section.component.slice("Section".length);

// Embedded literals neutralize "<" so captured selectors can never close a
// surrounding HTML script tag.
const jsonLiteral = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c");

const triggerLiteral = (t: MotionTrigger): string =>
  jsonLiteral({
    selector: t.selector,
    start: t.start,
    end: t.end,
    scrub: t.scrub,
    pin: t.pin,
    durationMs: t.durationMs,
    ease: t.ease,
    ...(t.scrollMode ? { scrollMode: t.scrollMode } : {}),
    ...(t.scrollRoot ? { scrollRoot: t.scrollRoot } : {}),
    ...(t.scrollTriggerSelector ? { scrollTriggerSelector: t.scrollTriggerSelector } : {}),
  });

const triggerListOf = (triggers: MotionTrigger[]): string =>
  triggers.length ? `[\n${triggers.map((t) => `  ${triggerLiteral(t)},`).join("\n")}\n]` : "[]";

const wired = (manifest: MotionManifest): SectionMotion[] =>
  manifest.sections.filter((s) => s.triggers.length > 0);

// Next.js pages render rebuild sections inside <main>; structural selectors
// captured from the source page (html>body>...) must insert that wrapper so
// synthesized timelines and placeholder trigger literals still match.
const remapNextSelector = (selector: string, fullBodyFallback = false): string => {
  const wrapper = fullBodyFallback ? "main>div" : "main";
  if (selector === "html>body") return `html>body>${wrapper}`;
  if (selector.startsWith("html>body>"))
    return `html>body>${wrapper}>` + selector.slice("html>body>".length);
  if (selector === "body") return `body>${wrapper}`;
  if (selector.startsWith("body>")) return `body>${wrapper}>` + selector.slice("body>".length);
  return selector;
};

// Triggers with >=2 usable keyframes become runnable timelines; everything
// else stays inert in TRIGGERS with the TODO placeholder.
const remapNextTrigger = (trigger: MotionTrigger, remap: (selector: string) => string): MotionTrigger => ({
  ...trigger,
  selector: remap(trigger.selector),
  ...(trigger.scrollRoot ? { scrollRoot: remap(trigger.scrollRoot) } : {}),
  ...(trigger.scrollTriggerSelector
    ? { scrollTriggerSelector: remap(trigger.scrollTriggerSelector) }
    : {}),
});

export interface NextMotionSkeletonOptions {
  /** True when the emitted Next page wraps sections in <main> (rebuild); rehost pages use a fragment. */
  wrapInMain?: boolean;
  /** True when rebuild sections sit inside the synthetic full-body fallback <div> under <main>. */
  fullBodyFallback?: boolean;
}

const partitionTriggers = (
  triggers: MotionTrigger[],
  indent: string,
  remapSelector?: (selector: string) => string,
  visualTracks?: MotionVisualTrack[],
): { code: string; placeholders: MotionTrigger[] } => {
  const code: string[] = [];
  const placeholders: MotionTrigger[] = [];
  type PartitionEntry =
    | { kind: "single"; trigger: MotionTrigger }
    | { kind: "group"; triggers: MotionTrigger[] };
  const ordered: PartitionEntry[] = [];
  const groups = new Map<string, { kind: "group"; triggers: MotionTrigger[] }>();
  const asSynthInput = (trigger: MotionTrigger): SynthesizeTriggerInput =>
    visualTracks && visualTracks.length > 0 ? { ...trigger, visualTracks } : trigger;
  for (const trigger of triggers) {
    const effective = remapSelector ? remapNextTrigger(trigger, remapSelector) : trigger;
    if (renderCssScrollAnimation(effective)?.css) continue;
    const timelineId = typeof effective.timelineId === "string" ? effective.timelineId.trim() : "";
    const staggerGroup =
      typeof effective.staggerGroup === "string" ? effective.staggerGroup.trim() : "";
    const key = hasEnrichedTriggerFields(effective) ? timelineId || staggerGroup : "";
    if (!key) {
      ordered.push({ kind: "single", trigger: effective });
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = { kind: "group", triggers: [] };
      groups.set(key, group);
      ordered.push(group);
    }
    group.triggers.push(effective);
  }
  for (const entry of ordered) {
    if (entry.kind === "group") {
      const generated = synthesizeTimelineGroupCode(entry.triggers.map(asSynthInput), indent);
      if (generated) code.push(generated);
      else placeholders.push(...entry.triggers);
      continue;
    }
    const generated = synthesizeTimelineCode(asSynthInput(entry.trigger), indent);
    if (generated) code.push(generated);
    else placeholders.push(entry.trigger);
  }
  return { code: code.join("\n"), placeholders };
};

const nextGuardHook = (): string => `"use client";

// Shared reduced-motion gate for the per-section hooks. Reduced motion keeps
// the captured static first frame: no tweens, no ScrollTriggers.
export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
`;

const nextSectionHook = (
  section: SectionMotion,
  remap: ((selector: string) => string) | undefined,
  visualTracks?: MotionVisualTrack[],
): string => {
  const nn = sectionNN(section);
  const { code: synth, placeholders } = partitionTriggers(
    section.triggers,
    "      ",
    remap,
    visualTracks,
  );
  const todo = placeholders.length
    ? `      // TODO: author steps — one timeline per ${synth ? "remaining " : ""}TRIGGERS entry (selector + range).
      void TRIGGERS;
`
    : "";
  const opaqueBlock =
    !synth && visualTracks?.length
      ? `${opaqueJsComments(visualTracks).map((line) => `      ${line}`).join("\n")}\n`
      : "";
  return `"use client";

import { useEffect } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { prefersReducedMotion } from "./useSectionMotion";

// Measured by analyze_scroll_map (motion.manifest.json); ranges are viewport pixels.
const TRIGGERS = ${triggerListOf(placeholders)} as const;

export function useSection${nn}Motion(): void {
  useEffect(() => {
    if (prefersReducedMotion()) return; // prefers-reduced-motion: static first frame
    gsap.registerPlugin(ScrollTrigger);
    const ctx = gsap.context(() => {
${synth ? `${synth}\n` : opaqueBlock}${todo}      ScrollTrigger.refresh();
    });
    return () => ctx.revert();
  }, []);
}
`;
};

const nextPageHook = (
  manifest: MotionManifest,
  remap: ((selector: string) => string) | undefined,
): string => {
  if (manifest.pageTriggers.length === 0) {
    const opaquePageComments = opaqueJsComments(manifest.evidence?.visualTracks)
      .map((line) => `    ${line}\n`)
      .join("");
    return `"use client";

import { useEffect } from "react";
import { prefersReducedMotion } from "./useSectionMotion";

// Page-level motion skeleton — no measured page triggers; author from motion.manifest.json hints.
export function usePageMotion(): void {
  useEffect(() => {
    if (prefersReducedMotion()) return; // prefers-reduced-motion: static first frame
${opaquePageComments}    // TODO: author steps — page-level timeline for motion.manifest.json pageTriggers.
  }, []);
}
`;
  }
  const { code: synth, placeholders } = partitionTriggers(
    manifest.pageTriggers,
    "      ",
    remap,
    manifest.evidence?.visualTracks,
  );
  const pageSelectors = remap ? manifest.pageAnimatedSelectors.map(remap) : manifest.pageAnimatedSelectors;
  const todo = placeholders.length
    ? `      // TODO: author steps — one page-level timeline per ${synth ? "remaining " : ""}PAGE_TRIGGERS entry.
      void PAGE_TRIGGERS;
`
    : "";
  const opaqueBlock =
    !synth && manifest.evidence?.visualTracks?.length
      ? `${opaqueJsComments(manifest.evidence.visualTracks).map((line) => `      ${line}`).join("\n")}\n`
      : "";
  return `"use client";

import { useEffect } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { prefersReducedMotion } from "./useSectionMotion";

// Page-level census triggers no section owned (page scrubs); ranges are viewport pixels.
const PAGE_TRIGGERS = ${triggerListOf(placeholders)} as const;
const PAGE_SELECTORS = ${jsonLiteral(pageSelectors)} as const;

export function usePageMotion(): void {
  useEffect(() => {
    if (prefersReducedMotion()) return; // prefers-reduced-motion: static first frame
    gsap.registerPlugin(ScrollTrigger);
    const ctx = gsap.context(() => {
${synth ? `${synth}\n` : opaqueBlock}${todo}      void PAGE_SELECTORS;
      ScrollTrigger.refresh();
    });
    return () => ctx.revert();
  }, []);
}
`;
};

const allTriggersOf = (manifest: MotionManifest): MotionTrigger[] => [
  ...manifest.sections.flatMap((section) => section.triggers),
  ...manifest.pageTriggers,
];

const hasEvidenceCss = (manifest: MotionManifest): boolean =>
  Boolean(manifest.evidence) ||
  allTriggersOf(manifest).some(
    (trigger) => trigger && (trigger.channels !== undefined || trigger.mechanism !== undefined),
  );

const remapMotionManifest = (
  manifest: MotionManifest,
  remap: (selector: string) => string,
): MotionManifest => {
  const remapTrigger = (trigger: MotionTrigger): MotionTrigger => ({
    ...trigger,
    selector: remap(trigger.selector),
    ...(trigger.scrollRoot ? { scrollRoot: remap(trigger.scrollRoot) } : {}),
    ...(trigger.scrollTriggerSelector
      ? { scrollTriggerSelector: remap(trigger.scrollTriggerSelector) }
      : {}),
  });
  const evidence = manifest.evidence
    ? {
        ...manifest.evidence,
        triggers: manifest.evidence.triggers.map((trigger) => ({
          ...trigger,
          selector: remap(trigger.selector),
          ...(trigger.range?.scrollRoot
            ? { range: { ...trigger.range, scrollRoot: remap(trigger.range.scrollRoot) } }
            : {}),
        })),
        tracks: manifest.evidence.tracks.map((track) => ({
          ...track,
          selector: remap(track.selector),
        })),
        interactions: manifest.evidence.interactions.map((interaction) => ({
          ...interaction,
          triggerSelector: remap(interaction.triggerSelector),
          targetSelector: remap(interaction.targetSelector),
        })),
      }
    : undefined;
  return {
    ...manifest,
    sections: manifest.sections.map((section) => ({
      ...section,
      triggers: section.triggers.map(remapTrigger),
      animatedSelectors: section.animatedSelectors.map(remap),
    })),
    pageTriggers: manifest.pageTriggers.map(remapTrigger),
    pageAnimatedSelectors: manifest.pageAnimatedSelectors.map(remap),
    ...(evidence ? { evidence } : {}),
  };
};

const sanitizeCssComment = (value: unknown, max = 300): string =>
  String(value ?? "")
    .replace(/\*\//g, "* /")
    .replace(/\/\*/g, "/ *")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/</g, "\\3c ")
    .slice(0, max);

const sanitizeJsComment = (value: unknown, max = 160): string =>
  String(value ?? "")
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .slice(0, max);

const opaqueCssComments = (manifest: MotionManifest): string[] => {
  const tracks = manifest.evidence?.visualTracks;
  if (!Array.isArray(tracks)) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const track of tracks.slice(0, 20)) {
    if (!track || typeof track !== "object") continue;
    const selector = sanitizeCssComment(
      typeof track.selector === "string" && track.selector.trim() ? track.selector : "visual",
      100,
    );
    const renderer = sanitizeCssComment(
      typeof track.renderer === "string" && track.renderer.trim() ? track.renderer : "unknown",
      24,
    );
    const line = `/* opaque-renderer: ${selector} (${renderer}) not recreated */`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
};

const opaqueJsComments = (tracks?: MotionVisualTrack[]): string[] => {
  if (!Array.isArray(tracks)) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const track of tracks.slice(0, 20)) {
    if (!track || typeof track !== "object") continue;
    const selector = sanitizeJsComment(
      typeof track.selector === "string" && track.selector.trim() ? track.selector : "visual",
      100,
    );
    const renderer = sanitizeJsComment(
      typeof track.renderer === "string" && track.renderer.trim() ? track.renderer : "unknown",
      24,
    );
    const line = `// opaque-renderer: ${selector} (${renderer}) not recreated`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
};

interface MicroSynthesisBundle {
  css: string;
  js: string[];
  needsGsap: boolean;
}

const REDUCE_MEDIA_MARKER = "@media (prefers-reduced-motion: reduce)";

const stripReducedMotionBlocks = (css: string): string => {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const idx = css.indexOf(REDUCE_MEDIA_MARKER, i);
    if (idx === -1) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, idx);
    let j = idx + REDUCE_MEDIA_MARKER.length;
    while (j < css.length && /\s/.test(css[j]!)) j++;
    if (css[j] === "{") {
      let depth = 1;
      j++;
      while (j < css.length && depth > 0) {
        if (css[j] === "{") depth++;
        else if (css[j] === "}") depth--;
        j++;
      }
      i = j;
      while (i < css.length && (css[i] === "\n" || css[i] === "\r")) i++;
    } else {
      out += REDUCE_MEDIA_MARKER;
      i = idx + REDUCE_MEDIA_MARKER.length;
    }
  }
  return out.trim();
};

const synthesizeManifestMicro = (manifest: MotionManifest): MicroSynthesisBundle => {
  const interactions = manifest.evidence?.interactions;
  if (!Array.isArray(interactions) || interactions.length === 0) {
    return { css: "", js: [], needsGsap: false };
  }
  const cssParts: string[] = [];
  const jsParts: string[] = [];
  const seenCss = new Set<string>();
  const seenJs = new Set<string>();
  let needsGsap = false;
  const bounded = interactions.slice(0, MOTION_EVIDENCE_LIMITS.maxInteractions);
  for (const interaction of bounded) {
    try {
      const out = synthesizeMicroInteraction(interaction);
      if (!out) continue;
      if (out.target === "gsap") needsGsap = true;
      const css = stripReducedMotionBlocks(out.css);
      if (css && !seenCss.has(css)) {
        seenCss.add(css);
        cssParts.push(css);
      }
      const js = out.js.trim();
      if (js && !seenJs.has(js)) {
        seenJs.add(js);
        jsParts.push(js);
      }
    } catch {
      /* malformed interactions are skipped; skeleton emission never throws */
    }
  }
  // One deduped reduced-motion block for all synthesized interaction selectors.
  const reduced = renderMicroReducedMotionCss(bounded);
  if (reduced) cssParts.push(reduced);
  return {
    css: cssParts.join("\n\n"),
    js: jsParts,
    needsGsap,
  };
};

const indentCode = (code: string, spaces: number): string =>
  code
    .split("\n")
    .map((line) => (line ? " ".repeat(spaces) + line : line))
    .join("\n");

const microInitModule = (bundle: MicroSynthesisBundle, nextTarget: boolean): string => {
  const header = nextTarget ? "// @ts-nocheck\n" : "";
  const gsapImport = bundle.needsGsap ? 'import gsap from "gsap";\n' : "";
  const snippets = bundle.js.map((js) => indentCode(js, 4)).join("\n");
  return `${header}// Synthesized micro-interaction behavior from captured interaction evidence.
${gsapImport}let started = false;

export function initMicroInteractions() {
  if (started || typeof window === "undefined") return () => {};
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return () => {};
  }
  started = true;
  try {
${snippets}
  } catch (e) {}
  return () => {};
}
`;
};

const motionCssContent = (
  manifest: MotionManifest,
  remap?: (selector: string) => string,
): string => {
  const cssManifest = remap ? remapMotionManifest(manifest, remap) : manifest;
  const parts: string[] = [];
  const opaque = opaqueCssComments(cssManifest);
  if (opaque.length) parts.push(opaque.join("\n"));
  const initial = renderInitialStateCss(cssManifest);
  if (initial) parts.push(initial);
  for (const trigger of allTriggersOf(cssManifest)) {
    const rendered = renderCssScrollAnimation(trigger);
    if (!rendered?.css) continue;
    const commentLines = rendered.warnings.map(
      (warning) => `/* css-scroll warning: ${sanitizeCssComment(warning)} */`,
    );
    parts.push(commentLines.length ? `${commentLines.join("\n")}\n${rendered.css}` : rendered.css);
  }
  const reduced = renderReducedMotionCss(cssManifest);
  if (reduced) parts.push(reduced);
  const micro = synthesizeManifestMicro(cssManifest);
  if (micro.css) parts.push(micro.css);
  return parts.length ? `${parts.join("\n\n")}\n` : "";
};

const nextMotionRoot = (
  sections: SectionMotion[],
  includeCssImport = false,
  hasMicroJs = false,
): string => {
  const imports = sections
    .map((s) => `import { useSection${sectionNN(s)}Motion } from "../hooks/useSection${sectionNN(s)}Motion";`)
    .join("\n");
  const calls = ["  usePageMotion();", ...sections.map((s) => `  useSection${sectionNN(s)}Motion();`)].join("\n");
  const cssImport = includeCssImport ? 'import "./motion.initial.css";\n' : "";
  const microImport = hasMicroJs ? 'import { initMicroInteractions } from "./motion.interactions";\n' : "";
  const reactImport = hasMicroJs ? 'import { useEffect } from "react";\n' : "";
  const microCall = hasMicroJs ? "  useEffect(() => initMicroInteractions(), []);\n" : "";
  return `"use client";

${reactImport}${cssImport}${microImport}import { usePageMotion } from "../hooks/usePageMotion";
${imports}

// Page motion mounts before the measured section hooks; each hook owns one
// gsap.context and reverts it on unmount.
export default function MotionRoot() {
${microCall}${calls}
  return null;
}
`;
};

export function nextMotionSkeletons(
  manifest: MotionManifest,
  options?: NextMotionSkeletonOptions,
): SkeletonFile[] {
  const remap =
    options?.wrapInMain === false
      ? undefined
      : (selector: string) => remapNextSelector(selector, options?.fullBodyFallback === true);
  const includeCss = hasEvidenceCss(manifest);
  const micro = synthesizeManifestMicro(remap ? remapMotionManifest(manifest, remap) : manifest);
  const hasMicroJs = micro.js.length > 0;
  const files: SkeletonFile[] = [
    { path: "hooks/useSectionMotion.ts", content: nextGuardHook() },
    { path: "hooks/usePageMotion.ts", content: nextPageHook(manifest, remap) },
  ];
  for (const section of manifest.sections) {
    if (section.triggers.length === 0) continue;
    const nn = sectionNN(section);
    files.push({
      path: `hooks/useSection${nn}Motion.ts`,
      content: nextSectionHook(section, remap, manifest.evidence?.visualTracks),
    });
  }
  const sections = wired(manifest);
  if (sections.length > 0 || manifest.pageTriggers.length > 0 || includeCss || hasMicroJs) {
    files.push({
      path: "components/MotionRoot.tsx",
      content: nextMotionRoot(sections, includeCss, hasMicroJs),
    });
  }
  if (includeCss) {
    files.push({
      path: "components/motion.initial.css",
      content: motionCssContent(manifest, remap),
    });
  }
  if (hasMicroJs) {
    files.push({
      path: "components/motion.interactions.ts",
      content: microInitModule(micro, true),
    });
  }
  return files;
}

const webSectionModule = (section: SectionMotion, visualTracks?: MotionVisualTrack[]): string => {
  if (section.triggers.length === 0) {
    return `// ${section.component} motion skeleton — no measured triggers; author from motion.manifest.json hints.
const TRIGGERS = [];

export function init${section.component}() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
  // TODO: author steps for this section (see motion.manifest.json).
  void TRIGGERS;
  return () => {};
}
`;
  }
  const { code: synth, placeholders } = partitionTriggers(section.triggers, "    ", undefined, visualTracks);
  const todo = placeholders.length
    ? `    // TODO: author steps — one timeline per ${synth ? "remaining " : ""}TRIGGERS entry (selector + range).
    for (const trigger of TRIGGERS) void trigger;
`
    : "";
  const opaqueBlock =
    !synth && visualTracks?.length
      ? `${opaqueJsComments(visualTracks).map((line) => `    ${line}`).join("\n")}\n`
      : "";
  return `// ${section.component} motion skeleton — measured by analyze_scroll_map${synth ? "; observed keyframes synthesized" : "; inert until authored"}.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

const TRIGGERS = ${triggerListOf(placeholders)};

export function init${section.component}() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
  gsap.registerPlugin(ScrollTrigger);
  const ctx = gsap.context(() => {
${synth ? `${synth}\n` : opaqueBlock}${todo}    ScrollTrigger.refresh();
  });
  return () => ctx.revert();
}
`;
};

const webPageModule = (manifest: MotionManifest): string => {
  if (manifest.pageTriggers.length === 0) {
    const opaquePageComments = opaqueJsComments(manifest.evidence?.visualTracks)
      .map((line) => `  ${line}\n`)
      .join("");
    return `// Page motion skeleton — no measured page triggers; author from motion.manifest.json hints.
const PAGE_TRIGGERS = [];

export function initPageMotion() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
${opaquePageComments}  // TODO: author steps for page-level motion (see motion.manifest.json pageTriggers).
  void PAGE_TRIGGERS;
  return () => {};
}
`;
  }
  const { code: synth, placeholders } = partitionTriggers(
    manifest.pageTriggers,
    "    ",
    undefined,
    manifest.evidence?.visualTracks,
  );
  const todo = placeholders.length
    ? `    // TODO: author steps — one page-level timeline per ${synth ? "remaining " : ""}PAGE_TRIGGERS entry.
    for (const trigger of PAGE_TRIGGERS) void trigger;
`
    : "";
  const opaqueBlock =
    !synth && manifest.evidence?.visualTracks?.length
      ? `${opaqueJsComments(manifest.evidence.visualTracks).map((line) => `    ${line}`).join("\n")}\n`
      : "";
  return `// Page motion skeleton — census triggers with no section owner (page scrubs)${synth ? "; observed keyframes synthesized" : "; inert until authored"}.
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

const PAGE_TRIGGERS = ${triggerListOf(placeholders)};
const PAGE_SELECTORS = ${jsonLiteral(manifest.pageAnimatedSelectors)};

export function initPageMotion() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return () => {};
  gsap.registerPlugin(ScrollTrigger);
  const ctx = gsap.context(() => {
${synth ? `${synth}\n` : opaqueBlock}${todo}    void PAGE_SELECTORS;
    ScrollTrigger.refresh();
  });
  return () => ctx.revert();
}
`;
};

const webRegistry = (
  sections: SectionMotion[],
  includeCssImport = false,
  hasMicroJs = false,
): string => {
  const imports = sections
    .map((s) => `import { init${s.component} } from "./section${sectionNN(s)}.js";`)
    .join("\n");
  const allInits = [
    ...sections.map((s) => `init${s.component}`),
    ...(hasMicroJs ? ["initMicroInteractions"] : []),
  ];
  const sectionList = ["initPageMotion", ...allInits].join(", ");
  const cssImport = includeCssImport ? 'import "./motion.initial.css";\n' : "";
  if (!hasMicroJs) {
    // Legacy byte-stable template when no micro interactions are emitted.
    return `// Ordered registry: page motion first, then sections in document order; each returns a cleanup.
${cssImport}import { initPageMotion } from "./page.js";
${imports}

const SECTIONS = [${sectionList}];

export function initAnimations() {
  const cleanups = SECTIONS.map((init) => init());
  return () => cleanups.forEach((cleanup) => cleanup());
}
`;
  }
  const microImport = 'import { initMicroInteractions } from "./motion.interactions.js";\n';
  const importBlock = imports ? `${imports}\n${microImport}` : microImport;
  return `// Ordered registry: page motion first, then sections in document order; each returns a cleanup.
${cssImport}import { initPageMotion } from "./page.js";
${importBlock}
const SECTIONS = [${sectionList}];

export function initAnimations() {
  const cleanups = SECTIONS.map((init) => init());
  return () => cleanups.forEach((cleanup) => cleanup());
}
`;
};

export function webMotionSkeletons(manifest: MotionManifest): SkeletonFile[] {
  const includeCss = hasEvidenceCss(manifest);
  const micro = synthesizeManifestMicro(manifest);
  const hasMicroJs = micro.js.length > 0;
  const files: SkeletonFile[] = [
    { path: "src/animations/page.js", content: webPageModule(manifest) },
    ...manifest.sections.map((section) => ({
      path: `src/animations/section${sectionNN(section)}.js`,
      content: webSectionModule(section, manifest.evidence?.visualTracks),
    })),
  ];
  if (includeCss) {
    files.push({ path: "src/animations/motion.initial.css", content: motionCssContent(manifest) });
  }
  if (hasMicroJs) {
    files.push({
      path: "src/animations/motion.interactions.js",
      content: microInitModule(micro, false),
    });
  }
  files.push({
    path: "src/animations/registry.js",
    content: webRegistry(manifest.sections, includeCss, hasMicroJs),
  });
  return files;
}

export const motionHasTriggers = (manifest: MotionManifest): boolean =>
  manifest.pageTriggers.length > 0 || manifest.sections.some((s) => s.triggers.length > 0);

export const motionNeedsGsap = (manifest: MotionManifest): boolean =>
  motionHasTriggers(manifest) || synthesizeManifestMicro(manifest).needsGsap;
