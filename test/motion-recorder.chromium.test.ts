import { describe, expect, it } from "vitest";
import { installMotionRecorder } from "../src/motion-recorder.js";

let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

describe.skipIf(!available)("motion recorder (Chromium)", () => {
  it("captures WAAPI/GSAP metadata and survives hostile overrides/workers", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const session = await installMotionRecorder(page, { cdp: true });
      await page.setContent(`<div id="box" style="width:20px;height:20px"></div><script>
        document.getElementById("box").animate([{ opacity: 0, easing: "ease-out" }, { opacity: 1 }], { duration: 400, fill: "forwards" });
        window.ScrollTrigger = { getAll: () => [{ trigger: document.getElementById("box"), start: 10, end: 410, vars: { scrub: true, pin: true, snap: [0, 0.5, 1] }, animation: { getChildren: () => [{ targets: () => [document.getElementById("box")], startTime: () => 0.2, duration: () => 0.4, vars: { ease: "power2.out", stagger: 0.05 } }] } }] };
      </script>`);
      const capture = await session.read();
      expect(capture.waapi[0]).toMatchObject({ timing: { durationMs: 400 }, timeline: "document" });
      expect(capture.waapi[0]!.keyframes[0]).toMatchObject({ offset: 0, easing: "ease-out" });
      expect(capture.gsap[0]).toMatchObject({ scrub: true, pin: true, startPx: 10, endPx: 410 });
      expect(capture.gsap[0]!.snap?.points).toEqual([0, 0.5, 1]);
      expect(capture.gsap[0]!.children[0]!.ease).toBe("power2.out");
      expect(session.cdp === null || Array.isArray(session.cdp.events)).toBe(true);
      await page.evaluate(() => {
        window.ScrollTrigger = { get getAll() { throw new Error("hostile"); } };
        new Worker(URL.createObjectURL(new Blob(["setInterval(() => {}, 1000)"], { type: "text/javascript" })));
        if (HTMLCanvasElement.prototype.transferControlToOffscreen) document.createElement("canvas").transferControlToOffscreen();
      });
      const hostile = await session.read();
      expect(hostile.limitations.length).toBeGreaterThan(0);
      expect(hostile.opaque.workers).toBeGreaterThanOrEqual(1);
      expect(hostile.opaque.offscreenCanvases).toBeGreaterThanOrEqual(1);
      await session.dispose();
    } finally { await browser.close(); }
  }, 60_000);
});
