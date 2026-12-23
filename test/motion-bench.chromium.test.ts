import { describe, expect, it } from "vitest";
import { MOTION_FIXTURE_CORPUS } from "../scripts/motion-bench/corpus.js";
import {
  createLongTaskTracker,
  instrumentContextForLongTasks,
  runBenchFixture,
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
    expect(result.failures).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(result.gaps.some((gap) => /mutation events capped|capped at 200|input was marked truncated/i.test(gap))).toBe(false);
  }, 90_000);

  it("captures the restored 3-cycle lenis shake without aliasing", async () => {
    const fixture = MOTION_FIXTURE_CORPUS.find((f) => f.id === "lenis-like-smooth-scroll")!;
    const result = await runBenchFixture(fixture, { mode: "new" });
    expect(result.truncated).toBe(false);
    expect(result.failures).toEqual([]);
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

  it("merges scroll and macro evidence for a fixture that needs both instead of overwriting scroll results", async () => {
    const base = MOTION_FIXTURE_CORPUS.find((f) => f.id === "grid-tile-3d")!;
    const combined = {
      ...base,
      mechanisms: [...base.mechanisms, "macro"],
    };
    const result = await runBenchFixture(combined, { mode: "new" });
    // Scroll metrics survive the macro capture pass.
    expect(result.metrics.trackRecall).toBe(1);
    expect(result.metrics.trackPrecision).toBe(1);
    expect(result.metrics.scrubEnterAccuracy).toBe(1);
    expect(result.metrics.extraTracksPerFixture).toBeLessThanOrEqual(1);
    expect(result.metrics.trajectoryRmsMean).not.toBeNull();
    expect(result.failures).toEqual([]);
    expect(result.truncated).toBe(false);
  }, 180_000);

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
