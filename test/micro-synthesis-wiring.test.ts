import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProject, emitAstro, emitVite, splitBuild } from "../src/build-project.js";
import { emitNext } from "../src/emit-next.js";
import { buildMotionManifest, normalizeScrollCensus, type MotionManifest } from "../src/motion-manifest.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import { nextMotionSkeletons, webMotionSkeletons, motionNeedsGsap } from "../src/motion-skeletons.js";
import { synthesizeMicroInteraction } from "../src/micro-synthesis.js";
import type { MotionInteraction, MotionTiming } from "../src/motion-evidence.js";

const FIXTURES = join(__dirname, "fixtures", "build-project");
const byPath = (files: Array<{ path: string; content: string }>) =>
  Object.fromEntries(files.map((f) => [f.path, f.content]));

const timing: MotionTiming = {
  durationMs: 300,
  delayMs: 0,
  staggerMs: null,
  iterations: null,
  direction: null,
  fill: "both",
  easing: { raw: "ease-out", normalized: "ease-out", source: "exact", fitError: 0 },
};

const cssInteraction: MotionInteraction = {
  id: "i-css",
  triggerSelector: "html>body>section:nth-of-type(1)",
  action: "hover",
  targetSelector: "html>body>section:nth-of-type(1)",
  mechanism: "css-transition",
  states: [
    { name: "rest", styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" }, attrs: {}, timestampMs: 0 },
    { name: "settled", styles: { opacity: "0.8", transform: "matrix(1, 0, 0, 1, 0, -8)" }, attrs: {}, timestampMs: 300 },
  ],
  channels: [],
  timing,
  reverse: true,
  provenance: "runtime-api",
  confidence: 1,
  gaps: [],
};

const jsInteraction: MotionInteraction = {
  id: "i-js",
  triggerSelector: "html>body>section:nth-of-type(1)",
  action: "pointer-path",
  targetSelector: "html>body>section:nth-of-type(1)",
  mechanism: "js-raf",
  states: [
    { name: "rest", styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" }, attrs: {}, timestampMs: 0 },
    { name: "settled", styles: { opacity: "0.8", transform: "matrix(1, 0, 0, 1, 0, -8)" }, attrs: {}, timestampMs: 300 },
  ],
  channels: [],
  timing,
  reverse: true,
  provenance: "runtime-api",
  confidence: 1,
  gaps: [],
};

const manifestWithInteractions = (): MotionManifest => {
  const split = splitBuild(readFileSync(join(FIXTURES, "sample4.html"), "utf8"));
  const evidence = buildMotionEvidenceGraph({
    interactions: [cssInteraction, jsInteraction],
  }).graph;
  const parsed = normalizeScrollCensus({
    anims: [],
    gsapTriggers: [],
    scrubCurves: [],
    evidence,
  });
  if ("error" in parsed) throw new Error(parsed.error);
  const manifest = buildMotionManifest(split, parsed.census);
  expect(manifest.evidence?.interactions).toHaveLength(2);
  return manifest;
};

describe("micro synthesis skeleton wiring", () => {
  it("synthesizes captured interactions into usable CSS and JS artifacts", () => {
    const cssOut = synthesizeMicroInteraction(cssInteraction)!;
    const jsOut = synthesizeMicroInteraction(jsInteraction)!;
    expect(cssOut.target).toBe("css");
    expect(cssOut.css).toContain(":hover");
    expect(cssOut.css).toContain("300ms");
    expect(cssOut.css).toContain("prefers-reduced-motion: reduce");
    expect(["gsap", "waapi"]).toContain(jsOut.target);
    expect(jsOut.js).toContain("pointermove");
    expect(jsOut.js).toContain("prefers-reduced-motion");
  });

  it("emits micro CSS + JS modules and wires web skeletons", () => {
    const manifest = manifestWithInteractions();
    expect(motionNeedsGsap(manifest)).toBe(true);
    const web = byPath(webMotionSkeletons(manifest));
    const css = web["src/animations/motion.initial.css"] ?? "";
    const js = web["src/animations/motion.interactions.js"] ?? "";
    const registry = web["src/animations/registry.js"] ?? "";
    expect(css).toContain(":hover");
    expect(css).toContain("300ms");
    expect(css.match(/@media \(prefers-reduced-motion: reduce\)/g) ?? []).toHaveLength(1);
    expect(js).toContain("export function initMicroInteractions()");
    expect(js).toContain("prefers-reduced-motion");
    expect(js).toContain("pointermove");
    expect(registry).toContain('import { initMicroInteractions } from "./motion.interactions.js";');
    expect(registry).toContain("initMicroInteractions");
    expect(registry.indexOf("initPageMotion")).toBeLessThan(registry.indexOf("initMicroInteractions"));
  });

  it("wires authored Vite, Astro and Next builds end to end", async () => {
    const manifest = manifestWithInteractions();
    const split = splitBuild(readFileSync(join(FIXTURES, "sample4.html"), "utf8"));

    const vite = byPath(emitVite(split, "", "x", { manifest, authored: true }).files);
    expect(vite["src/animations/motion.interactions.js"]).toContain("initMicroInteractions");
    expect(vite["src/animations/registry.js"]).toContain("initMicroInteractions");
    expect(vite["src/animations/motion.initial.css"]).toContain(":hover");
    expect(vite["src/animations/motion.initial.css"]).toContain("prefers-reduced-motion: reduce");
    expect(JSON.parse(vite["package.json"]!).dependencies.gsap).toBeDefined();
    expect(vite["src/main.js"]).toContain("initAnimations();");

    const astro = byPath(emitAstro(split, "", "x", { manifest, authored: true }).files);
    expect(astro["src/animations/motion.interactions.js"]).toContain("initMicroInteractions");
    expect(astro["src/animations/motion.initial.css"]).toContain(":hover");
    expect(astro["src/pages/index.astro"]).toContain(
      'import { initMicroInteractions } from "../animations/motion.interactions.js";',
    );
    expect(astro["src/pages/index.astro"]).toContain("initMicroInteractions();");
    expect(JSON.parse(astro["package.json"]!).dependencies.gsap).toBeDefined();

    const next = byPath(emitNext(split, "", "x", { manifest, authored: true }).files);
    expect(next["components/motion.interactions.ts"]).toContain("initMicroInteractions");
    expect(next["components/motion.interactions.ts"]).toContain("@ts-nocheck");
    expect(next["components/motion.initial.css"]).toContain(":hover");
    expect(next["components/MotionRoot.tsx"]).toContain(
      'import { initMicroInteractions } from "./motion.interactions";',
    );
    expect(next["components/MotionRoot.tsx"]).toContain("initMicroInteractions()");
    expect(JSON.parse(next["package.json"]!).dependencies.gsap).toBeDefined();
    // When Next wraps sections in <main>, micro CSS and JS selectors are remapped too.
    const remapped = byPath(nextMotionSkeletons(manifest, { wrapInMain: true }));
    expect(remapped["components/motion.initial.css"]).toContain("html>body>main>section:nth-of-type(1)");
    expect(remapped["components/motion.interactions.ts"]).toContain("html>body>main>section:nth-of-type(1)");
    expect(remapped["components/motion.interactions.ts"]).not.toContain('"html>body>section:nth-of-type(1)"');

    // buildProject emits the same artifacts on disk for all authored targets.
    const { mkdtempSync, rmSync, readFileSync: readFs, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "aww-micro-wiring-"));
    try {
      const censusPath = join(dir, "census.json");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(censusPath, JSON.stringify({
        anims: [],
        gsapTriggers: [],
        scrubCurves: [],
        evidence: manifest.evidence,
      }));
      for (const target of ["vite", "astro", "next"] as const) {
        const out = join(dir, target);
        const res = await buildProject({
          html: join(FIXTURES, "sample4.html"),
          target,
          out,
          motion: censusPath,
          authored: true,
        });
        if ("error" in res) throw new Error(res.error);
        const jsRel = target === "next" ? "components/motion.interactions.ts" : "src/animations/motion.interactions.js";
        const cssRel = target === "next" ? "components/motion.initial.css" : "src/animations/motion.initial.css";
        expect(existsSync(join(out, jsRel)), `${target} js`).toBe(true);
        expect(existsSync(join(out, cssRel)), `${target} css`).toBe(true);
        expect(readFs(join(out, jsRel), "utf8")).toContain("initMicroInteractions");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not declare GSAP for CSS-only micro interactions", () => {
    const html = readFileSync(join(FIXTURES, "sample4.html"), "utf8").replace(
      '<script src="vendor/gsap.min.js"></script>',
      "",
    );
    const split = splitBuild(html);
    const evidence = buildMotionEvidenceGraph({ interactions: [cssInteraction] }).graph;
    const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence });
    if ("error" in parsed) throw new Error(parsed.error);
    const manifest = buildMotionManifest(split, parsed.census);
    expect(motionNeedsGsap(manifest)).toBe(false);
    const web = byPath(webMotionSkeletons(manifest));
    expect(web["src/animations/motion.initial.css"]).toContain(":hover");
    expect(web["src/animations/motion.initial.css"]?.match(/@media \(prefers-reduced-motion: reduce\)/g) ?? []).toHaveLength(1);
    expect(web["src/animations/motion.interactions.js"]).toBeUndefined();
    for (const emitted of [
      emitVite(split, "", "x", { manifest, authored: true }),
      emitAstro(split, "", "x", { manifest, authored: true }),
      emitNext(split, "", "x", { manifest, authored: true }),
    ]) {
      const pkg = JSON.parse(byPath(emitted.files)["package.json"] ?? "{}");
      expect(pkg.dependencies?.gsap).toBeUndefined();
    }
  });

  it("leaves legacy skeleton outputs byte-unchanged when there are no interactions", () => {
    const split = splitBuild(readFileSync(join(FIXTURES, "sample4.html"), "utf8"));
    const manifest = buildMotionManifest(split);
    const web = byPath(webMotionSkeletons(manifest));
    expect(web["src/animations/motion.interactions.js"]).toBeUndefined();
    expect(web["src/animations/registry.js"]).toBe(
      `// Ordered registry: page motion first, then sections in document order; each returns a cleanup.\n` +
        `import { initPageMotion } from "./page.js";\n` +
        `import { initSection01 } from "./section01.js";\n` +
        `import { initSection02 } from "./section02.js";\n` +
        `import { initSection03 } from "./section03.js";\n\n` +
        `const SECTIONS = [initPageMotion, initSection01, initSection02, initSection03];\n\n` +
        `export function initAnimations() {\n` +
        `  const cleanups = SECTIONS.map((init) => init());\n` +
        `  return () => cleanups.forEach((cleanup) => cleanup());\n` +
        `}\n`,
    );
    expect(web["src/animations/registry.js"]).not.toContain("initMicroInteractions");
    const next = byPath(nextMotionSkeletons(manifest));
    expect(next["components/motion.interactions.ts"]).toBeUndefined();
    expect(next["components/MotionRoot.tsx"] ?? "").not.toContain("initMicroInteractions");
  });

  it("builds an authored Vite project with synthesized micro modules", async () => {
    const viteBin = join(process.cwd(), "node_modules", "vite", "bin", "vite.js");
    if (!existsSync(viteBin)) return;
    const manifest = manifestWithInteractions();
    const dir = mkdtempSync(join(tmpdir(), "aww-micro-vite-"));
    try {
      const out = join(dir, "app");
      const censusPath = join(dir, "census.json");
      writeFileSync(censusPath, JSON.stringify({
        anims: [],
        gsapTriggers: [],
        scrubCurves: [],
        evidence: manifest.evidence,
      }));
      const res = await buildProject({
        html: join(FIXTURES, "sample4.html"),
        target: "vite",
        out,
        motion: censusPath,
        authored: true,
      });
      if ("error" in res) throw new Error(res.error);
      // Offline stand-in for the declared gsap dependency.
      const gsap = join(out, "node_modules", "gsap");
      mkdirSync(gsap, { recursive: true });
      writeFileSync(
        join(gsap, "package.json"),
        JSON.stringify({ name: "gsap", version: "3.0.0", type: "module", main: "index.js", exports: { ".": "./index.js", "./ScrollTrigger": "./ScrollTrigger.js" } }),
      );
      writeFileSync(
        join(gsap, "index.js"),
        "const gsap = { registerPlugin() {}, context(fn) { fn(); return { revert() {} }; }, set() {}, to() {} };\nexport default gsap;\nexport { gsap };\n",
      );
      writeFileSync(join(gsap, "ScrollTrigger.js"), "export const ScrollTrigger = { refresh() {} };\n");
      execFileSync(process.execPath, [viteBin, "build", "--logLevel", "warn"], { cwd: out, stdio: "pipe" });
      const dist = join(out, "dist");
      const assets = readdirSync(join(dist, "assets"));
      const cssFile = assets.find((name) => name.endsWith(".css"));
      const jsFile = assets.find((name) => name.endsWith(".js"));
      expect(cssFile).toBeTruthy();
      expect(jsFile).toBeTruthy();
      const css = readFileSync(join(dist, "assets", cssFile!), "utf8");
      const js = readFileSync(join(dist, "assets", jsFile!), "utf8");
      expect(css).toContain(":hover");
      expect(css).toContain("prefers-reduced-motion:reduce");
      expect(js).toContain("pointermove");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
