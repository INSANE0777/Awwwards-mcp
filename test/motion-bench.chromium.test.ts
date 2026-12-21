import { describe, expect, it } from "vitest";
import { MOTION_FIXTURE_CORPUS } from "../scripts/motion-bench/corpus.js";
import { runBenchFixture } from "../scripts/motion-bench/runner.js";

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
  }, 90_000);
});
