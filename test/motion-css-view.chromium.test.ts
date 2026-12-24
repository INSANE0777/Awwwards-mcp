import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MOTION_FIXTURE_CORPUS } from "../scripts/motion-bench/corpus.js";
import { runBenchFixture } from "../scripts/motion-bench/runner.js";
import { splitBuild } from "../src/build-project.js";
import { chooseScrollSynthesisTarget, renderCssScrollAnimation } from "../src/motion-emit.js";
import { webMotionSkeletons } from "../src/motion-skeletons.js";
import {
  buildMotionManifest,
  normalizeScrollCensus,
  type MotionManifest,
  type MotionTrigger,
} from "../src/motion-manifest.js";

let available = false;
try {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  await browser.close();
  available = true;
} catch {}

const cssTrigger = (mechanism: MotionTrigger["mechanism"]): MotionTrigger => ({
  selector: "#box",
  start: 500,
  end: 700,
  scrub: true,
  pin: false,
  durationMs: null,
  ease: "linear",
  motionKind: "scrub",
  mechanism,
  channels: [{
    property: "opacity",
    provenance: "runtime-api",
    confidence: 1,
    gaps: [],
    keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
  }],
  keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
  props: ["opacity"],
});

describe.skipIf(!available)("CSS scroll/view synthesis execution (Chromium)", () => {
  it("runs generated scroll(root block) CSS animation at the captured document scroll px range", async () => {
    const { chromium } = await import("playwright");
    const trigger = cssTrigger("css-scroll-timeline");
    expect(chooseScrollSynthesisTarget(trigger)).toBe("css-scroll");
    const rendered = renderCssScrollAnimation(trigger)!;
    expect(rendered.css).toContain("animation-timeline: scroll(root block)");
    expect(rendered.css).toContain("animation-range: 500px 700px");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(
        `<style>html,body{margin:0;padding:0}body{height:2000px}#box{position:fixed;top:40px;left:10px;width:20px;height:20px;background:red}${rendered.css}</style><div id="box"></div>`,
      );
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      const sample = async (y: number) => {
        await page.evaluate((top) => window.scrollTo(0, top), y);
        await page.waitForTimeout(60);
        return Number(
          await page.evaluate(() => getComputedStyle(document.getElementById("box")!).opacity),
        );
      };
      expect(await sample(500)).toBeLessThan(0.12);
      expect(await sample(600)).toBeGreaterThan(0.4);
      expect(await sample(600)).toBeLessThan(0.6);
      expect(await sample(700)).toBeGreaterThan(0.88);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("routes captured view() timelines to GSAP and never loads a wrong absolute view CSS range", async () => {
    const { chromium } = await import("playwright");
    const trigger = cssTrigger("css-view-timeline");
    expect(chooseScrollSynthesisTarget(trigger)).toBe("gsap");
    expect(renderCssScrollAnimation(trigger)).toBeNull();
    const manifest: MotionManifest = {
      version: 1,
      measured: true,
      sections: [],
      pageTriggers: [trigger],
      pageAnimatedSelectors: ["#box"],
      variants: [],
    };
    const web = Object.fromEntries(
      webMotionSkeletons(manifest).map((file) => [file.path, file.content]),
    );
    const css = web["src/animations/motion.initial.css"] ?? "";
    const js = web["src/animations/page.js"] ?? "";
    expect(css).not.toContain("animation-timeline: view()");
    expect(css).not.toContain("animation-range: 500px 700px");
    expect(js).toContain('trigger: "#box"');
    expect(js).toContain("start: 500");
    expect(js).toContain("end: 700");
    expect(js).toContain(".fromTo(\"#box\"");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(
        `<style>html,body{margin:0;padding:0}body{height:2000px}#box{position:fixed;top:40px;left:10px;width:20px;height:20px;background:red}${css}</style><div id="box"></div>`,
      );
      for (const y of [500, 600, 700]) {
        await page.evaluate((top) => window.scrollTo(0, top), y);
        await page.waitForTimeout(40);
        const state = await page.evaluate(() => {
          const style = getComputedStyle(document.getElementById("box")!);
          return { animationName: style.animationName, opacity: Number(style.opacity) };
        });
        // No CSS view() animation runs with the wrong px range; GSAP owns it.
        expect(state.animationName).toBe("none");
        expect(state.opacity).toBe(0);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("routes the real css-scroll-translation view() timeline to GSAP in emitted skeletons", async () => {
    const fixture = MOTION_FIXTURE_CORPUS.find((item) => item.id === "css-scroll-translation")!;
    let graph: any = null;
    const result = await runBenchFixture(fixture, {
      mode: "new",
      onGraph: (value: any) => {
        graph = value;
      },
    });
    expect(result.failures).toEqual([]);
    expect(graph).toBeTruthy();
    const parsed = normalizeScrollCensus({
      anims: [],
      gsapTriggers: [],
      scrubCurves: [],
      evidence: graph,
    });
    if ("error" in parsed) throw new Error(parsed.error);
    const fixturePath = join(
      process.cwd(),
      "scripts",
      "motion-bench",
      "fixtures",
      "css-scroll-translation.html",
    );
    const manifest = buildMotionManifest(
      splitBuild(await readFile(fixturePath, "utf8")),
      parsed.census,
    );
    const triggers = [
      ...manifest.pageTriggers,
      ...manifest.sections.flatMap((section) => section.triggers),
    ];
    const boxTrigger = triggers.find((trigger) => /div:nth-of-type\(1\)$/.test(trigger.selector));
    expect(boxTrigger).toBeTruthy();
    expect(boxTrigger!.mechanism).toBe("css-view-timeline");
    expect(chooseScrollSynthesisTarget(boxTrigger!)).toBe("gsap");
    const web = Object.fromEntries(
      webMotionSkeletons(manifest).map((file) => [file.path, file.content]),
    );
    const css = web["src/animations/motion.initial.css"] ?? "";
    const js = Object.entries(web)
      .filter(([path]) => path.endsWith(".js"))
      .map(([, content]) => content)
      .join("\n");
    expect(css).not.toContain("view()");
    expect(js).toContain(`trigger: "${boxTrigger!.selector}"`);
    expect(js).toContain(`.fromTo("${boxTrigger!.selector}"`);
  }, 180_000);
});
