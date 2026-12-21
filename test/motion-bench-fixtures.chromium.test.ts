import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import { installMotionRecorder } from "../src/motion-recorder.js";
import { captureScrollEvidence } from "../src/motion-scroll.js";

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
});
