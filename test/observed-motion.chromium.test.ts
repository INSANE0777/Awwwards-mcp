import { describe, expect, it } from "vitest";
import { captureObservedMotion } from "../src/observed-motion.js";

// Real-Chromium check that the generic observed sweep learns scroll-triggered
// motion implemented in plain JS (no GSAP/WAAPI/CSS timeline metadata).
let available = false;
try {
  const { chromium } = await import("playwright");
  const probe = await chromium.launch();
  await probe.close();
  available = true;
} catch {
  available = false;
}

describe.skipIf(!available)("observed scroll motion (Chromium)", () => {
  it("captures a custom JS scroll handler as a scrub track with keyframes", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await page.setContent(`<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; }
        body { height: 4000px; }
        #box { position: fixed; top: 20px; left: 0; width: 100px; height: 100px; background: rgb(255, 0, 0); opacity: 0; transform: translateY(40px); }
        #panel { height: 2000px; margin-top: 100px; background: rgb(230, 230, 230); }
      </style></head><body>
        <div id="box"></div>
        <div id="panel"></div>
        <script>
          const box = document.getElementById("box");
          function apply() {
            const p = Math.max(0, Math.min(1, window.scrollY / 1000));
            box.style.opacity = String(p);
            box.style.transform = "translateY(" + (40 - p * 40) + "px)";
          }
          addEventListener("scroll", apply, { passive: true });
          apply();
        </script>
      </body></html>`);
      const observed = await captureObservedMotion(page, { steps: 8, settleMs: 30 });
      expect(observed.scrollMode).toBe("document");
      expect(observed.maxScrollPx).toBeGreaterThan(2000);
      const track = observed.tracks.find((t) => t.selector.includes("#box"));
      expect(track, JSON.stringify(observed)).toBeTruthy();
      expect(track!.props).toEqual(expect.arrayContaining(["transform", "opacity"]));
      expect(track!.keyframes.length).toBeGreaterThanOrEqual(2);
      const first = track!.keyframes[0]!.styles;
      const last = track!.keyframes[track!.keyframes.length - 1]!.styles;
      expect(first.opacity).not.toBe(last.opacity);
      expect(track!.scrub).toBe(true);
      expect(observed.changedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
