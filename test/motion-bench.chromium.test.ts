import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MOTION_FIXTURE_CORPUS } from "../scripts/motion-bench/corpus.js";
import {
  createLongTaskTracker,
  drainBufferedLongTasks,
  instrumentContextForLongTasks,
  runBenchFixture,
  runToolPathObservation,
  verifyLongTaskInstrumentation,
} from "../scripts/motion-bench/runner.js";

let available = false;
try {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  await browser.close();
  available = true;
} catch {}

describe.skipIf(!available)("motion benchmark runner (Chromium)", () => {
  it("runs the CSS scroll fixture and returns bounded metrics", async () => {
    const fixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "css-scroll-translation")!;
    const result = await runBenchFixture(fixture, { mode: "new" });
    expect(result.mode).toBe("new");
    expect(result.payloadBytes).toBeLessThanOrEqual(2_000_000);
    expect(result.runtimeMs).toBeGreaterThan(0);
    expect(result.metrics.scrubEnterAccuracy).toBe(1);
    expect(result.metrics.trackRecall).toBe(1);
    expect(result.metrics.trajectoryRmsMean).not.toBeNull();
    expect(result.metrics.inPageLongTaskMsP95).toBe(0);
    expect(result.workload).toBe("library");
    expect(result.longTaskSamples).toBe(0);
    expect(result.failures).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.gaps.some((gap) => /mutation events capped|capped at 200|input was marked truncated/i.test(gap))).toBe(false);
  }, 90_000);

  it("captures the restored 3-cycle lenis shake without aliasing", async () => {
    const fixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "lenis-like-smooth-scroll")!;
    const result = await runBenchFixture(fixture, { mode: "new" });
    expect(result.truncated).toBe(false);
    expect(result.failures).toEqual([]);
    expect(result.smoothScroll?.detected).toBe(true);
    expect(result.smoothScroll?.lagPx).toBeGreaterThan(24);
    expect(result.metrics.trajectoryRmsMean).not.toBeNull();
    expect(result.metrics.trajectoryRmsMean!).toBeLessThanOrEqual(0.06);
    expect(result.metrics.trajectoryRmsP95!).toBeLessThanOrEqual(0.12);
    expect(result.metrics.velocityCorrelationMean!).toBeGreaterThanOrEqual(0.9);
    expect(result.denominators.trajectoryRmsMean).toBeGreaterThan(0);
    expect(result.gaps.some((gap) => /mutation events capped|capped at 200|input was marked truncated/i.test(gap))).toBe(false);
  }, 90_000);

  it("verifies long-task instrumentation and records an injected >200ms task", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const tracker = createLongTaskTracker();
      await instrumentContextForLongTasks(context, tracker);
      const page = await context.newPage();
      await page.goto("data:text/html,<h1>ok</h1>");
      await verifyLongTaskInstrumentation(page, tracker);
      expect(tracker.issues).toEqual([]);
      expect(tracker.probe.exercised).toBe(true);
      await page.evaluate(() => {
        // Schedule as a page task: CDP Runtime.evaluate itself is not attributed
        // as a longtask by Chromium, while normal timer tasks are.
        setTimeout(() => {
          const end = performance.now() + 260;
          while (performance.now() < end) {
            // deliberate main-thread busy loop to emit a longtask entry
          }
        }, 10);
      });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !tracker.tasks.some((ms) => ms >= 200)) {
        await page.waitForTimeout(50);
      }
      expect(tracker.tasks.some((ms) => ms >= 200)).toBe(true);
      await context.close();

      const bareContext = await browser.newContext();
      const barePage = await bareContext.newPage();
      const bareTracker = createLongTaskTracker();
      await barePage.goto("data:text/html,<h1>bare</h1>");
      await verifyLongTaskInstrumentation(barePage, bareTracker);
      expect(bareTracker.issues.length).toBeGreaterThan(0);
      await bareContext.close();
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("drains buffered long tasks when the live report binding is unavailable", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const tracker = createLongTaskTracker();
      await instrumentContextForLongTasks(context, tracker);
      const page = await context.newPage();
      await page.goto("data:text/html,<h1>ok</h1>");
      await verifyLongTaskInstrumentation(page, tracker);
      await page.evaluate(() => {
        const g = globalThis as any;
        g.__benchReportLongTask = undefined;
        setTimeout(() => {
          const end = performance.now() + 260;
          while (performance.now() < end) {}
        }, 10);
      });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const pending = await page.evaluate(() => {
          const list = (globalThis as any).__benchLongTasks;
          return Array.isArray(list) ? list.length : 0;
        });
        if (pending > 0) break;
        await page.waitForTimeout(50);
      }
      await drainBufferedLongTasks(page, tracker);
      expect(tracker.tasks.some((ms) => ms >= 200)).toBe(true);
      await context.close();
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("instruments the paired reduced-motion observation context for long tasks", async () => {
    const fixturePath = join(process.cwd(), "scripts", "motion-bench", "fixtures", "_reduced-longtask-test.html");
    writeFileSync(
      fixturePath,
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}body{height:2400px;background:#fff}</style></head><body><main><div id="noop">ok</div></main><script>
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        setTimeout(function () {
          var end = performance.now() + 260;
          while (performance.now() < end) {}
        }, 10);
      }
      </script></body></html>`,
    );
    try {
      const fixture = {
        id: "_reduced-longtask-test",
        file: "_reduced-longtask-test.html",
        animwebTypes: ["Fade In"],
        mechanisms: ["css-scroll"],
        expected: {},
      };
      const result = await runBenchFixture(fixture as any, { mode: "new" });
      expect(result.longTaskSamples).toBeGreaterThanOrEqual(1);
      expect(result.longTaskMs).toBeGreaterThanOrEqual(200);
      expect(
        result.failures.some((failure) =>
          /fixture _reduced-longtask-test metric inPageLongTaskMsP95 value \d+ exceeds per-fixture ceiling 200/.test(
            failure,
          ),
        ),
      ).toBe(true);
      expect(result.failures.some((failure) => /long-task instrumentation/.test(failure))).toBe(false);
    } finally {
      try {
        unlinkSync(fixturePath);
      } catch {}
    }
  }, 120_000);

  it("instruments the selector-resolution context for long tasks", async () => {
    const fixturePath = join(process.cwd(), "scripts", "motion-bench", "fixtures", "_resolution-longtask-test.html");
    writeFileSync(
      fixturePath,
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}body{height:2400px;background:#fff}</style></head><body><main><div id="noop">ok</div></main><script>
      if (!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches)) {
        setTimeout(function () {
          var end = performance.now() + 260;
          while (performance.now() < end) {}
        }, 10);
      }
      </script></body></html>`,
    );
    try {
      const fixture = {
        id: "_resolution-longtask-test",
        file: "_resolution-longtask-test.html",
        animwebTypes: ["Fade In"],
        mechanisms: ["css-scroll"],
        expected: {},
      };
      const result = await runBenchFixture(fixture as any, { mode: "new" });
      expect(result.longTaskSamples).toBeGreaterThanOrEqual(1);
      expect(result.longTaskMs).toBeGreaterThanOrEqual(200);
      expect(
        result.failures.some((failure) =>
          /fixture _resolution-longtask-test metric inPageLongTaskMsP95 value \d+ exceeds per-fixture ceiling 200/.test(
            failure,
          ),
        ),
      ).toBe(true);
      expect(result.failures.some((failure) => /long-task instrumentation/.test(failure))).toBe(false);
    } finally {
      try {
        unlinkSync(fixturePath);
      } catch {}
    }
  }, 120_000);

  it("merges scroll and macro evidence for a fixture that needs both instead of overwriting scroll results", async () => {
    const base = MOTION_FIXTURE_CORPUS.find((f) => f.id === "grid-tile-3d")!;
    const combined = {
      ...base,
      mechanisms: [...base.mechanisms, "macro"],
    };
    let seenGraph: any = null;
    const result = await runBenchFixture(combined, { mode: "new", onGraph: (g) => { seenGraph = g; } });
    // Scroll metrics survive the macro capture pass.
    expect(result.metrics.trackRecall).toBe(1);
    expect(result.metrics.trackPrecision).toBe(1);
    expect(result.metrics.scrubEnterAccuracy).toBe(1);
    expect(result.metrics.extraTracksPerFixture).toBeLessThanOrEqual(1);
    expect(result.metrics.trajectoryRmsMean).not.toBeNull();
    expect(seenGraph.tracks.length).toBe(7);
    expect(seenGraph.triggers.length).toBeGreaterThan(0);
    expect(seenGraph.variants).toHaveLength(1);
    expect(result.failures).toEqual([]);
    expect(result.truncated).toBe(false);
  }, 240_000);

  it("combines scroll triggers with macro text/visual tracks and validates the reduced variant", async () => {
    const fixturePath = join(process.cwd(), "scripts", "motion-bench", "fixtures", "_combined-batch-c-test.html");
    const baseHtml = readFileSync(
      join(process.cwd(), "scripts", "motion-bench", "fixtures", "canvas-visual-fallback.html"),
      "utf8",
    );
    const html = baseHtml
      .replace("body { height: 900px;", "body { height: 3200px;")
      .replace(
        '<main>\n  <canvas id="fx-canvas" width="1440" height="900"></canvas>\n</main>',
        `<main>
  <canvas id="fx-canvas" width="1440" height="900"></canvas>
  <div id="counter" style="position:fixed;top:10px;left:10px;z-index:2;font:24px monospace;color:#fff">0</div>
  <div id="scroll-box" style="position:absolute;top:400px;left:160px;width:120px;height:80px;background:#e33;z-index:2;transform:translateX(0px);opacity:0.3"></div>
</main>
<script>
const sb=document.getElementById("scroll-box");
addEventListener("scroll",()=>{const p=Math.max(0,Math.min(1,(scrollY-100)/600));sb.style.transform="translateX("+(p*200)+"px)";sb.style.opacity=String(0.3+0.7*p);},{passive:true});
const c=document.getElementById("counter");
const st=performance.now();
let lastStep=-1;
function raf(now){const step=Math.min(10,Math.floor((now-st)/80));if(step!==lastStep){lastStep=step;c.textContent=String(step*10);}if(step<10)requestAnimationFrame(raf);}
requestAnimationFrame(raf);
</script>`,
      );
    writeFileSync(fixturePath, html);
    try {
      const combined = {
        id: "_combined-batch-c-test",
        file: "_combined-batch-c-test.html",
        animwebTypes: ["Translation", "Numeric Counter Animation"],
        mechanisms: ["js-raf", "css-scroll", "macro", "canvas"],
        expected: {
          triggers: [{ query: "#scroll-box", kind: "scrub" as const, startPx: 100, endPx: 700, tolerancePx: 32, easing: "linear" }],
          textAnimations: [{ query: "#counter", kind: "counter" as const }],
        },
      };
      let seenGraph: any = null;
      const result = await runBenchFixture(combined as any, { mode: "new", onGraph: (g) => { seenGraph = g; } });
      expect(seenGraph).toBeTruthy();
      expect(seenGraph.tracks.length).toBeGreaterThan(0);
      expect(seenGraph.triggers.length).toBeGreaterThan(0);
      expect(seenGraph.textAnimations.length).toBeGreaterThan(0);
      expect(seenGraph.visualTracks.length).toBeGreaterThan(0);
      expect(seenGraph.variants).toHaveLength(1);
      expect(result.metrics.trackRecall).toBe(1);
      expect(result.metrics.extraTracksPerFixture).toBeLessThanOrEqual(1);
      expect(result.gaps).toEqual(expect.arrayContaining(["reduced-motion variant gap: reduced-motion-absent"]));
      expect(seenGraph.gaps).toContain("reduced-motion-absent");
      expect(result.failures).toEqual([]);
    } finally {
      try {
        unlinkSync(fixturePath);
      } catch {}
    }
  }, 240_000);

  it("produces a reduced-motion variant for non-scroll fixtures and fails expected mismatches", async () => {
    const waapi = MOTION_FIXTURE_CORPUS.find((f) => f.id === "waapi-hybrid")!;
    let waapiGraph: any = null;
    const waapiResult = await runBenchFixture(waapi, { mode: "new", onGraph: (g) => { waapiGraph = g; } });
    expect(waapiGraph.variants).toHaveLength(1);
    expect(waapiGraph.variants[0]!.value).toBe("prefers-reduced-motion: reduce");
    expect(waapiResult.reducedMotion).toEqual(waapiGraph.variants[0]);
    expect(waapiResult.failures).toEqual([]);

    const reduced = MOTION_FIXTURE_CORPUS.find((f) => f.id === "reduced-motion")!;
    let reducedGraph: any = null;
    const okResult = await runBenchFixture(reduced, { mode: "new", onGraph: (g) => { reducedGraph = g; } });
    expect(reducedGraph.variants[0]!.motion).toBe("none");
    expect(reducedGraph.variants[0]!.value).toBe("prefers-reduced-motion: reduce");
    expect(reducedGraph.variants[0]!.trackCount).toBe(0);
    expect(reducedGraph.variants[0]!.triggerCount).toBe(0);
    expect(okResult.reducedMotion).toEqual(reducedGraph.variants[0]);
    expect(okResult.reducedMotion!.motion).toBe("none");
    expect(okResult.failures).toEqual([]);

    const mismatched = {
      ...reduced,
      expected: { ...reduced.expected, reducedMotion: "same" as const },
    };
    const bad = await runBenchFixture(mismatched, { mode: "new" });
    expect(bad.failures.some((f) => /reduced-motion variant none != expected same/.test(f))).toBe(true);
    expect(bad.reducedMotion?.motion).toBe("none");
  }, 240_000);

  it("asserts non-smooth scroll fixtures do not falsely report smoothScroll lag", async () => {
    const fixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "js-raf-scroll")!;
    const result = await runBenchFixture(fixture, { mode: "new" });
    expect(result.smoothScroll?.detected).toBe(false);
    expect(result.failures).toEqual([]);
  }, 90_000);

  it("observes real tool-handler paths with response bytes/runtime reported separately", async () => {
    for (const id of ["css-scroll-translation", "micro-hover"]) {
      const fixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === id)!;
      const observation = await runToolPathObservation(fixture);
      expect(observation, id).toBeTruthy();
      expect(observation!.workload).toBe("tool");
      expect(observation!.ok, observation!.failures.join("; ")).toBe(true);
      expect(observation!.failures).toEqual([]);
      expect(observation!.runtimeMs).toBeGreaterThan(0);
      expect(observation!.responseBytes).toBeGreaterThan(0);
      expect(observation!.evidence?.valid).toBe(true);
      if (id === "css-scroll-translation") {
        expect(observation!.tool).toBe("analyze_scroll_map");
        expect(observation!.evidence?.triggers).toBeGreaterThanOrEqual(1);
        expect(observation!.evidence?.tracks).toBeGreaterThanOrEqual(2);
      } else {
        expect(observation!.tool).toBe("analyze_hover_census");
        expect(observation!.evidence?.interactions).toBeGreaterThanOrEqual(4);
      }
    }
  }, 240_000);

  it("records legacy failures for expected text and visual fallback fixtures", async () => {
    const textFixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "text-counter-scramble")!;
    const text = await runBenchFixture(textFixture, { mode: "legacy" });
    expect(text.mode).toBe("legacy");
    expect(text.failures.some((message) => /legacy missing text animation/i.test(message))).toBe(true);

    const canvasFixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "canvas-visual-fallback")!;
    const canvas = await runBenchFixture(canvasFixture, { mode: "legacy" });
    expect(canvas.failures.some((message) => /legacy missing visual track/i.test(message))).toBe(true);
    expect(canvas.failures.some((message) => /legacy missing filmstrip/i.test(message))).toBe(true);
  }, 60_000);
});
