import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { splitBuild } from "../src/build-project.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import { installMotionRecorder } from "../src/motion-recorder.js";
import { buildMotionManifest, normalizeScrollCensus } from "../src/motion-manifest.js";
import { captureScrollEvidence } from "../src/motion-scroll.js";
import { webMotionSkeletons } from "../src/motion-skeletons.js";

let available = false;
try {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  await browser.close();
  available = true;
} catch {}

const root = process.cwd();
const fixturesDir = join(root, "scripts/motion-bench/fixtures");
const gsapPath = join(root, "node_modules/gsap/dist/gsap.min.js");
const scrollTriggerPath = join(root, "node_modules/gsap/dist/ScrollTrigger.min.js");

const assertMonotonicSamples = (scroll: Awaited<ReturnType<typeof captureScrollEvidence>>) => {
  for (const track of scroll.tracks) {
    for (const channel of track.channels) {
      const ys = channel.samples.map((sample) => sample.y);
      expect(ys.length, `${track.selector} ${channel.property}`).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < ys.length; i++) {
        expect(ys[i]!, `${track.selector} ${channel.property} y[${i}]`).toBeGreaterThanOrEqual(ys[i - 1]!);
      }
    }
  }
};

describe.skipIf(!available)("motion benchmark fixtures (Chromium)", () => {
  it("captures gsap-pin cleanly with monotonic samples, preserved channels and snap metadata", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.addInitScript({ path: gsapPath });
      await page.addInitScript({ path: scrollTriggerPath });
      const session = await installMotionRecorder(page, { cdp: false });
      await page.goto(pathToFileURL(join(fixturesDir, "gsap-pin-snap-stagger.html")).href, { waitUntil: "load" });
      await page.waitForTimeout(100);
      const scroll = await captureScrollEvidence(page, { recorder: session });
      const runtime = await session.read();
      expect(scroll.truncated).toBe(false);
      expect(scroll.limitations).toEqual([]);
      expect(scroll.tracks).toHaveLength(4);
      assertMonotonicSamples(scroll);
      expect(new Set(scroll.tracks.map((t) => t.selector)).size).toBe(4);

      const { graph } = buildMotionEvidenceGraph({ scroll, runtime });
      const primarySelector = scroll.tracks[0]!.selector;
      const primaryTrigger = graph.triggers.find((trigger) => trigger.range?.pin === true)!;
      expect(primaryTrigger).toBeTruthy();
      expect(primaryTrigger.selector).toBe(primarySelector);
      expect(primaryTrigger.range?.scrub).toBe(true);
      expect(primaryTrigger.range?.snap?.points).toEqual([0, 0.25, 0.5, 0.75, 1]);
      expect(primaryTrigger.timing.durationMs).toBe(1000);
      expect(primaryTrigger.timing.easing.normalized).toBe("none");
      for (const trigger of graph.triggers.filter((t) => t.selector !== primarySelector)) {
        expect(trigger.range?.snap, trigger.selector).toBeNull();
      }

      const primaryTrack = graph.tracks.find((track) => track.selector === primarySelector)!;
      const opacity = primaryTrack.channels.find((channel) => channel.property === "opacity")!;
      expect(opacity.keyframes.length).toBeGreaterThanOrEqual(2);
      expect(Number(opacity.keyframes[0]!.value)).toBeCloseTo(0.35, 2);
      expect(Number(opacity.keyframes[opacity.keyframes.length - 1]!.value)).toBeCloseTo(1, 2);

      const titleTrack = graph.tracks.find((track) => track.selector.endsWith(">h1"))!;
      const titleX = titleTrack.channels.find((channel) => channel.property === "transform.x")!;
      expect(titleX.keyframes.length).toBeGreaterThanOrEqual(2);
      const titleValues = titleX.keyframes.map((k) => Number(k.value));
      expect(Math.min(...titleValues)).toBeCloseTo(-160, 0);
      expect(Math.max(...titleValues)).toBeCloseTo(160, 0);

      const tileTracks = graph.tracks.filter((track) => /section>div>div:nth-of-type\(\d\)$/.test(track.selector));
      expect(tileTracks).toHaveLength(2);
      expect(tileTracks.every((track) => track.channels.some((c) => c.property === "opacity" && c.keyframes.length >= 2))).toBe(true);
      await session.dispose();
      await page.close();
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("captures grid-tile-3d with all 7 declared tracks, monotonic samples and no truncation", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(pathToFileURL(join(fixturesDir, "grid-tile-3d.html")).href, { waitUntil: "load" });
      const scroll = await captureScrollEvidence(page);
      expect(scroll.truncated).toBe(false);
      expect(scroll.limitations).toEqual([]);
      expect(scroll.tracks).toHaveLength(7);
      assertMonotonicSamples(scroll);
      const selectors = scroll.tracks.map((t) => t.selector);
      expect(new Set(selectors).size).toBe(7);
      expect(selectors.filter((selector) => /section>div:nth-of-type\(1\)>div:nth-of-type\(\d\)$/.test(selector))).toHaveLength(4);
      const twinkleTrack = scroll.tracks.find((t) => t.selector.endsWith("section>div:nth-of-type(3)"))!;
      const opacitySamples = twinkleTrack.channels.find((c) => c.property === "opacity")!.samples;
      const lastOpacity = Number(opacitySamples[opacitySamples.length - 1]!.value);
      expect(lastOpacity).toBeCloseTo(0.64, 2);
      const tileOpacities = scroll.tracks
        .filter((t) => /section>div:nth-of-type\(1\)>div:nth-of-type\(\d\)$/.test(t.selector))
        .map((t) => {
          const samples = t.channels.find((c) => c.property === "opacity")!.samples;
          return [Number(samples[0]!.value), Number(samples[samples.length - 1]!.value)];
        });
      for (const [start, end] of tileOpacities) {
        expect(start).toBeCloseTo(0.35, 2);
        expect(end).toBeCloseTo(1, 2);
      }
      await page.close();
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("synthesizes gsap-enter-reveal with child timeline offsets, stagger siblings and time-axis tweens", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const fixturePath = join(fixturesDir, "gsap-enter-reveal.html");
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.addInitScript({ path: gsapPath });
      await page.addInitScript({ path: scrollTriggerPath });
      const session = await installMotionRecorder(page, { cdp: false });
      await page.goto(pathToFileURL(fixturePath).href, { waitUntil: "load" });
      await page.waitForTimeout(100);
      const scroll = await captureScrollEvidence(page, { recorder: session });
      const runtime = await session.read();
      expect(runtime.gsap.length).toBeGreaterThan(0);
      expect(runtime.gsap[0]!.childrenTimeBase).toBe("relative");
      const { graph } = buildMotionEvidenceGraph({ scroll, runtime });

      const stage = graph.tracks.find((track) => track.selector === "html>body>section")!;
      const mask = graph.tracks.find((track) => track.selector === "html>body>section>div:nth-of-type(1)")!;
      const tiles = graph.tracks
        .filter((track) => /section>div:nth-of-type\(2\)>div:nth-of-type\(\d\)$/.test(track.selector))
        .sort((a, b) => a.selector.localeCompare(b.selector));
      expect(stage).toBeTruthy();
      expect(mask).toBeTruthy();
      expect(tiles).toHaveLength(4);
      expect(stage.timing.staggerMs).toBeNull();
      expect(stage.staggerGroup).toBeUndefined();
      expect(stage.timelinePositionMs).toBe(0);
      expect(mask.timing.staggerMs).toBeNull();
      expect(mask.staggerGroup).toBeUndefined();
      expect(mask.timelinePositionMs).toBeCloseTo(50, 1);
      expect(new Set(tiles.map((tile) => tile.staggerGroup)).size).toBe(1);
      expect(tiles[0]!.staggerGroup).toBeTruthy();
      expect(tiles.map((tile) => tile.staggerIndex)).toEqual([0, 1, 2, 3]);
      for (const tile of tiles) {
        expect(tile.timing.staggerMs).toBe(80);
        expect(tile.timing.durationMs).toBe(690);
        expect(tile.timing.easing.normalized).toBe("power2.out");
        expect(tile.timelinePositionMs).toBeCloseTo(100, 1);
      }

      const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence: graph });
      if ("error" in parsed) throw new Error(parsed.error);
      const split = splitBuild(await readFile(fixturePath, "utf8"));
      const manifest = buildMotionManifest(split, parsed.census);
      const triggers = [...manifest.pageTriggers, ...manifest.sections.flatMap((section) => section.triggers)];
      const stageTrigger = triggers.find((trigger) => trigger.selector === "html>body>section")!;
      const maskTrigger = triggers.find((trigger) => trigger.selector === mask.selector)!;
      const tileTriggers = tiles.map((tile) => triggers.find((trigger) => trigger.selector === tile.selector)!);
      expect(stageTrigger.staggerMs).toBeNull();
      expect(maskTrigger.timelinePositionMs).toBeCloseTo(50, 1);
      expect(maskTrigger.staggerMs).toBeNull();
      expect(tileTriggers.map((trigger) => trigger.staggerIndex)).toEqual([0, 1, 2, 3]);
      expect(new Set(tileTriggers.map((trigger) => trigger.staggerGroup)).size).toBe(1);
      for (const trigger of tileTriggers) {
        expect(trigger.timelinePositionMs).toBeCloseTo(100, 1);
        expect(trigger.staggerMs).toBe(80);
        expect(trigger.durationMs).toBe(690);
        expect(trigger.ease).toBe("power2.out");
      }

      const web = Object.fromEntries(
        webMotionSkeletons(manifest).map((file) => [file.path, file.content]),
      );
      const code = Object.values(web).join("\n");
      const stageLines = code.split("\n").filter((line) => line.includes('.fromTo("html>body>section",'));
      expect(stageLines).toHaveLength(1);
      expect(stageLines[0]).toContain('{ opacity: "1", duration: 0.6, ease: "power2.out" }');
      const maskLine = code.split("\n").find((line) =>
        line.includes('.fromTo("html>body>section>div:nth-of-type(1)",'),
      );
      expect(maskLine).toBeTruthy();
      expect(maskLine).toContain("duration: 0.5, ease: \"power2.out\"");
      expect(maskLine!.trimEnd().endsWith(", 0.05)")).toBe(true);
      const tileLine = code.split("\n").find((line) =>
        line.includes('.fromTo("html>body>section>div:nth-of-type(2)>div:nth-of-type(1)",'),
      );
      expect(tileLine).toBeTruthy();
      expect(tileLine).toContain("duration: 0.69, ease: \"power2.out\"");
      expect(tileLine!.trimEnd().endsWith(", 0.1)")).toBe(true);
      expect(code).toMatch(/div:nth-of-type\(2\)>div:nth-of-type\(4\)",[^\n]*, 0\.34\)/);
      await session.dispose();
      await page.close();
    } finally {
      await browser.close();
    }
  }, 120_000);

  it("recovers recorded GSAP stagger targets without touching a non-target sibling's own tween", async () => {
    const { chromium } = await import("playwright");
    const dir = mkdtempSync(join(tmpdir(), "aww-gsap-targets-"));
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0} body{height:2400px}
#own,#a,#b{width:80px;height:40px;background:#333;margin:8px}
</style></head><body>
<div style="height:300px"></div>
<section id="stage">
  <div id="own">own</div>
  <div id="a" class="target">a</div>
  <div id="b" class="target">b</div>
</section>
<div style="height:1600px"></div>
<script>
(function(){
  var gsap = window.gsap, ScrollTrigger = window.ScrollTrigger;
  if (!gsap || !ScrollTrigger) return;
  gsap.registerPlugin(ScrollTrigger);
  var tl = gsap.timeline({
    defaults: { ease: "none" },
    scrollTrigger: { trigger: "#stage", start: "top top", end: "+=800", scrub: true }
  });
  tl.fromTo("#own", { opacity: 0 }, { opacity: 1, duration: 0.4, ease: "power1.out" }, 0);
  tl.fromTo(".target", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power2.out", stagger: 0.1 }, 0.1);
})();
</script></body></html>`;
    writeFileSync(join(dir, "targets.html"), html);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.addInitScript({ path: gsapPath });
      await page.addInitScript({ path: scrollTriggerPath });
      const session = await installMotionRecorder(page, { cdp: false });
      await page.goto(pathToFileURL(join(dir, "targets.html")).href, { waitUntil: "load" });
      await page.waitForTimeout(150);
      const scroll = await captureScrollEvidence(page, { recorder: session });
      const runtime = await session.read();
      const staggerChild = runtime.gsap[0]?.children.find((child) => child.staggerMs === 100);
      expect(staggerChild, JSON.stringify(runtime.gsap)).toBeTruthy();
      expect(staggerChild!.targetSelectors?.length).toBe(2);
      expect(staggerChild!.targetCount).toBe(2);
      const { graph } = buildMotionEvidenceGraph({ scroll, runtime });
      const own = graph.tracks.find((track) =>
        /section>div:nth-of-type\(1\)$/.test(track.selector),
      )!;
      const first = graph.tracks.find((track) =>
        /section>div:nth-of-type\(2\)$/.test(track.selector),
      )!;
      const second = graph.tracks.find((track) =>
        /section>div:nth-of-type\(3\)$/.test(track.selector),
      )!;
      expect(own).toBeTruthy();
      expect(own.timing.durationMs).toBe(400);
      expect(own.timing.easing.normalized).toBe("power1.out");
      expect(own.timing.staggerMs).toBeNull();
      expect(own.staggerGroup).toBeUndefined();
      expect(own.staggerIndex).toBeUndefined();
      expect(first).toBeTruthy();
      expect(second).toBeTruthy();
      expect(first.staggerGroup).toBeTruthy();
      expect(second.staggerGroup).toBe(first.staggerGroup);
      expect([first.staggerIndex, second.staggerIndex]).toEqual([0, 1]);
      for (const track of [first, second]) {
        expect(track.timing.durationMs).toBe(600);
        expect(track.timing.staggerMs).toBe(100);
        expect(track.timing.easing.normalized).toBe("power2.out");
        expect(track.timelinePositionMs).toBeCloseTo(100, 1);
      }

      const parsed = normalizeScrollCensus({
        anims: [],
        gsapTriggers: [],
        scrubCurves: [],
        evidence: graph,
      });
      if ("error" in parsed) throw new Error(parsed.error);
      const manifest = buildMotionManifest(splitBuild(html), parsed.census);
      const triggers = [
        ...manifest.pageTriggers,
        ...manifest.sections.flatMap((section) => section.triggers),
      ];
      const ownTrigger = triggers.find((trigger) =>
        /section>div:nth-of-type\(1\)$/.test(trigger.selector),
      )!;
      const firstTrigger = triggers.find((trigger) =>
        /section>div:nth-of-type\(2\)$/.test(trigger.selector),
      )!;
      const secondTrigger = triggers.find((trigger) =>
        /section>div:nth-of-type\(3\)$/.test(trigger.selector),
      )!;
      expect(ownTrigger).toBeTruthy();
      expect(ownTrigger.durationMs).toBe(400);
      expect(ownTrigger.ease).toBe("power1.out");
      expect(ownTrigger.staggerGroup).toBeUndefined();
      expect(ownTrigger.staggerIndex).toBeUndefined();
      expect(firstTrigger.staggerGroup).toBeTruthy();
      expect(firstTrigger.staggerGroup).toBe(secondTrigger.staggerGroup);
      expect([firstTrigger.staggerIndex, secondTrigger.staggerIndex]).toEqual([0, 1]);
      expect(firstTrigger.staggerMs).toBe(100);
      expect(secondTrigger.staggerMs).toBe(100);

      const web = Object.fromEntries(
        webMotionSkeletons(manifest).map((file) => [file.path, file.content]),
      );
      const code = Object.values(web).join("\n");
      const ownLine = code.split("\n").find((line) =>
        line.includes(`.fromTo("${own.selector}",`),
      );
      expect(ownLine).toBeTruthy();
      expect(ownLine).toContain('ease: "power1.out"');
      expect(ownLine!.trimEnd().endsWith(", 0)")).toBe(true);
      const firstLine = code.split("\n").find((line) =>
        line.includes(`.fromTo("${first.selector}",`),
      );
      const secondLine = code.split("\n").find((line) =>
        line.includes(`.fromTo("${second.selector}",`),
      );
      expect(firstLine).toBeTruthy();
      expect(secondLine).toBeTruthy();
      expect(firstLine).toContain('ease: "power2.out"');
      expect(firstLine!.trimEnd().endsWith(", 0.1)")).toBe(true);
      expect(secondLine).toContain('ease: "power2.out"');
      expect(secondLine!.trimEnd().endsWith(", 0.2)")).toBe(true);
      await session.dispose();
      await page.close();
    } finally {
      await browser.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("synthesizes gsap-pin-snap-stagger as one scrub timeline using child durations and stagger positions", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const fixturePath = join(fixturesDir, "gsap-pin-snap-stagger.html");
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.addInitScript({ path: gsapPath });
      await page.addInitScript({ path: scrollTriggerPath });
      const session = await installMotionRecorder(page, { cdp: false });
      await page.goto(pathToFileURL(fixturePath).href, { waitUntil: "load" });
      await page.waitForTimeout(100);
      const scroll = await captureScrollEvidence(page, { recorder: session });
      const runtime = await session.read();
      const { graph } = buildMotionEvidenceGraph({ scroll, runtime });
      const stage = graph.tracks.find((track) => track.selector === "html>body>div:nth-of-type(2)>section")!;
      const heading = graph.tracks.find((track) =>
        track.selector.endsWith(">section>h1"),
      )!;
      const tiles = graph.tracks
        .filter((track) => /section>div>div:nth-of-type\(\d\)$/.test(track.selector))
        .sort((a, b) => a.selector.localeCompare(b.selector));
      expect(stage.timing.durationMs).toBe(1000);
      expect(stage.timing.staggerMs).toBeNull();
      expect(stage.staggerGroup).toBeUndefined();
      expect(heading.timing.durationMs).toBe(1000);
      expect(heading.timing.staggerMs).toBeNull();
      expect(heading.staggerGroup).toBeUndefined();
      expect(heading.timelinePositionMs).toBe(0);
      expect(tiles).toHaveLength(2);
      expect(tiles[0]!.staggerGroup).toBeTruthy();
      expect(tiles[0]!.staggerGroup).toBe(tiles[1]!.staggerGroup);
      expect(tiles.map((tile) => tile.staggerIndex)).toEqual([0, 1]);
      for (const tile of tiles) {
        expect(tile.timing.durationMs).toBe(500);
        expect(tile.timing.staggerMs).toBe(100);
        expect(tile.timelinePositionMs).toBe(200);
      }

      const parsed = normalizeScrollCensus({ anims: [], gsapTriggers: [], scrubCurves: [], evidence: graph });
      if ("error" in parsed) throw new Error(parsed.error);
      const split = splitBuild(await readFile(fixturePath, "utf8"));
      const manifest = buildMotionManifest(split, parsed.census);
      const web = Object.fromEntries(
        webMotionSkeletons(manifest).map((file) => [file.path, file.content]),
      );
      const code = Object.values(web).join("\n");
      expect((code.match(/gsap\.timeline\(/g) ?? []).length).toBe(1);
      expect(code).toContain('trigger: "html>body>div:nth-of-type(2)>section"');
      expect(code).toContain("start: 700");
      expect(code).toContain("end: 1600");
      expect(code).toContain("scrub: true");
      expect(code).toContain("pin: true");
      expect(code).toContain("snapTo: [0, 0.25, 0.5, 0.75, 1]");
      const headingLine = code.split("\n").find((line) =>
        line.includes('.fromTo("html>body>div:nth-of-type(2)>section>h1",'),
      );
      expect(headingLine).toBeTruthy();
      expect(headingLine).toContain("duration: 1");
      const tile1First = code.split("\n").find((line) =>
        line.includes('.fromTo("html>body>div:nth-of-type(2)>section>div>div:nth-of-type(1)",'),
      );
      const tile2First = code.split("\n").find((line) =>
        line.includes('.fromTo("html>body>div:nth-of-type(2)>section>div>div:nth-of-type(2)",'),
      );
      expect(tile1First).toBeTruthy();
      expect(tile2First).toBeTruthy();
      expect(tile1First!.trimEnd().endsWith(", 0.2)")).toBe(true);
      expect(tile2First!.trimEnd().endsWith(", 0.3)")).toBe(true);
      expect(tile1First).toContain("duration: 0.012");
      await session.dispose();
      await page.close();
    } finally {
      await browser.close();
    }
  }, 120_000);
});
