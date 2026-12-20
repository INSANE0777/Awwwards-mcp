import { describe, expect, it } from "vitest";
import { SCROLL_CENSUS_SNIPPET } from "../src/census.js";
import {
  captureObservedMotion,
  OBSERVED_MOTION_CLEANUP_SNIPPET,
  OBSERVED_MOTION_INIT_SNIPPET,
} from "../src/observed-motion.js";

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
          // Backup timer keeps the computed styles in sync with scroll even
          // when a loaded CI machine defers rendering frames/scroll events.
          setInterval(apply, 25);
          apply();
        </script>
      </body></html>`);
      const observed = await captureObservedMotion(page, { steps: 8, settleMs: 150 });
      expect(observed.scrollMode).toBe("document");
      expect(observed.maxScrollPx).toBeGreaterThan(2000);
      const track = observed.tracks.find(
        (t) => t.selector === "html>body>div:nth-of-type(1)",
      );
      expect(track, JSON.stringify(observed)).toBeTruthy();
      expect(observed.tracks.every((t) => !t.selector.includes("#"))).toBe(true);
      expect(track!.props).toEqual(expect.arrayContaining(["transform", "opacity"]));
      expect(track!.keyframes.length).toBeGreaterThanOrEqual(2);
      const first = track!.keyframes[0]!.styles;
      const last = track!.keyframes[track!.keyframes.length - 1]!.styles;
      expect(first.opacity).not.toBe(last.opacity);
      expect(track!.scrub).toBe(true);
      expect(observed.changedCount).toBeGreaterThanOrEqual(1);
      // startPx is the anchor sample (y=0), so measuring the live style at
      // startPx must reproduce keyframe 0 rather than the first changed sample.
      expect(track!.startPx).toBe(0);
      await page.evaluate((y) => window.scrollTo(0, y), track!.startPx);
      await page.waitForTimeout(60);
      const opacityAtStartPx = await page.evaluate(() =>
        Number(getComputedStyle(document.getElementById("box")!).opacity),
      );
      expect(opacityAtStartPx).toBeCloseTo(Number(first.opacity), 2);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("generates census-compatible structural selectors with no id/class labels", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; }
        .row { height: 40px; }
      </style></head><body>
        <div class="row" id="first"></div>
        <div class="row" id="target"></div>
        <div class="row" id="third"></div>
      </body></html>`);
      await page.evaluate(() => {
        const target = document.getElementById("target")!;
        target.animate([{ opacity: 1 }, { opacity: 0.5 }], {
          duration: 1000,
          fill: "forwards",
        });
      });
      const scan = (await page.evaluate(SCROLL_CENSUS_SNIPPET)) as {
        anims: { selector: string }[];
      };
      const censusSelector = scan.anims[0]?.selector;
      expect(censusSelector).toBe("html>body>div:nth-of-type(2)");
      const key = "__aww_observed_selector_test";
      const init = (await page.evaluate(OBSERVED_MOTION_INIT_SNIPPET, {
        key,
        maxCandidates: 20,
        props: [],
        mode: "document",
      })) as { candidates: { selector: string }[] };
      const observedSelectors = init.candidates.map((c) => c.selector);
      expect(observedSelectors).toEqual([
        "html>body>div:nth-of-type(1)",
        "html>body>div:nth-of-type(2)",
        "html>body>div:nth-of-type(3)",
      ]);
      expect(observedSelectors).toContain(censusSelector);
      expect(observedSelectors.every((sel) => !sel.includes("#") && !sel.includes("."))).toBe(
        true,
      );
      expect(
        await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          return el ? el.id : null;
        }, censusSelector),
      ).toBe("target");
      await page.evaluate(OBSERVED_MOTION_CLEANUP_SNIPPET, { key });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("keeps deep repeated components unique by walking the full ancestor path", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      const nested = (label: string) =>
        `<div class="wrap"><div class="wrap"><div class="wrap"><div class="wrap"><div class="wrap"><div class="wrap"><div class="item" data-label="${label}">${label}</div></div></div></div></div></div></div>`;
      await page.setContent(`<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; }
        .wrap { margin: 0; padding: 0; }
      </style></head><body><section>${nested("first")}</section><section>${nested("second")}</section></body></html>`);
      const key = "__aww_observed_deep_selector_test";
      const init = (await page.evaluate(OBSERVED_MOTION_INIT_SNIPPET, {
        key,
        maxCandidates: 20,
        props: [],
        mode: "document",
      })) as { candidates: { selector: string }[] };
      const selectors = init.candidates.map((c) => c.selector);
      expect(selectors.length).toBeGreaterThan(0);
      expect(new Set(selectors).size).toBe(selectors.length);
      for (const selector of selectors) {
        expect(
          await page.evaluate((sel) => document.querySelectorAll(sel).length, selector),
          selector,
        ).toBe(1);
      }
      await page.evaluate(OBSERVED_MOTION_CLEANUP_SNIPPET, { key });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("matches census nth-of-type indices past 256 same-tag siblings", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      const rows = Array.from(
        { length: 300 },
        (_, i) => `<div class="row" data-n="${i + 1}"></div>`,
      ).join("");
      await page.setContent(`<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; }
        .row { height: 4px; }
      </style></head><body>${rows}</body></html>`);
      await page.evaluate(() => {
        for (const n of [258, 300]) {
          const el = document.querySelector(`.row[data-n="${n}"]`)!;
          el.animate([{ opacity: 1 }, { opacity: 0.5 }], {
            duration: 1000,
            fill: "forwards",
          });
        }
      });
      const scan = (await page.evaluate(SCROLL_CENSUS_SNIPPET)) as {
        anims: { selector: string }[];
      };
      const censusSelectors = scan.anims.map((a) => a.selector);
      expect(censusSelectors).toEqual([
        "html>body>div:nth-of-type(258)",
        "html>body>div:nth-of-type(300)",
      ]);
      const key = "__aww_observed_300_siblings_test";
      const init = (await page.evaluate(OBSERVED_MOTION_INIT_SNIPPET, {
        key,
        maxCandidates: 400,
        props: [],
        mode: "document",
      })) as { candidates: { selector: string }[] };
      const selectors = init.candidates.map((c) => c.selector);
      expect(selectors).toHaveLength(300);
      expect(selectors[257]).toBe("html>body>div:nth-of-type(258)");
      expect(selectors[299]).toBe("html>body>div:nth-of-type(300)");
      expect(selectors).toEqual(expect.arrayContaining(censusSelectors));
      expect(new Set(selectors).size).toBe(300);
      await page.evaluate(OBSERVED_MOTION_CLEANUP_SNIPPET, { key });
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("captures inner-scroller motion with a structural scrollRoot and cleans up", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await page.setContent(`<!doctype html><html><head><style>
        html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
        #scroller { width: 800px; height: 400px; overflow-y: auto; }
        #child { width: 100px; height: 100px; background: rgb(0, 128, 255); opacity: 0; transform: translateY(40px); }
        #tall { height: 2600px; }
      </style></head><body>
        <div id="scroller">
          <div id="child"></div>
          <div id="tall"></div>
        </div>
        <script>
          const scroller = document.getElementById("scroller");
          const child = document.getElementById("child");
          function apply() {
            const p = Math.max(0, Math.min(1, scroller.scrollTop / 1000));
            child.style.opacity = String(p);
            child.style.transform = "translateY(" + (40 - p * 40) + "px)";
          }
          scroller.addEventListener("scroll", apply, { passive: true });
          setInterval(apply, 25);
          apply();
        </script>
      </body></html>`);
      const observed = await captureObservedMotion(page, { steps: 8, settleMs: 150 });
      expect(observed.scrollMode).toBe("element");
      expect(observed.scrollRoot).toBe("html>body>div");
      expect(observed.maxScrollPx).toBeGreaterThan(1500);
      expect(
        await page.evaluate((sel) => {
          const el = document.querySelector(sel);
          return el ? el.id : null;
        }, observed.scrollRoot),
      ).toBe("scroller");
      const resolvedIds = await page.evaluate((selectors) => {
        return selectors.map((sel) => {
          const el = document.querySelector(sel);
          return el ? el.id : null;
        });
      }, observed.tracks.map((t) => t.selector));
      const childIndex = resolvedIds.indexOf("child");
      expect(childIndex, JSON.stringify(observed)).toBeGreaterThanOrEqual(0);
      const track = observed.tracks[childIndex]!;
      expect(track.selector).toBe("html>body>div>div:nth-of-type(1)");
      expect(track.props).toEqual(expect.arrayContaining(["transform", "opacity"]));
      expect(track.keyframes.length).toBeGreaterThanOrEqual(2);
      expect(track.scrub).toBe(true);
      const firstOpacity = Number(track.keyframes[0]!.styles.opacity);
      const lastOpacity = Number(track.keyframes[track.keyframes.length - 1]!.styles.opacity);
      expect(firstOpacity).toBeLessThan(lastOpacity);
      const after = await page.evaluate(() => ({
        markers: document.querySelectorAll("[data-__probe_scrollroot]").length,
        scrollTop: document.getElementById("scroller")!.scrollTop,
        scrollY: window.scrollY,
        samplerKeys: Object.getOwnPropertyNames(window).filter((k) =>
          k.startsWith("__aww_observed_"),
        ),
      }));
      expect(after).toEqual({ markers: 0, scrollTop: 0, scrollY: 0, samplerKeys: [] });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
