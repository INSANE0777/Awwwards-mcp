import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureScrollCensus } from "../src/census.js";
import { captureMicroInteractions } from "../src/micro-interactions.js";
import { captureScrollEvidence } from "../src/motion-scroll.js";

let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

function blockedFixture(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aww-blocked-"));
  const file = join(dir, name);
  writeFileSync(
    file,
    `<!doctype html><style>
      .btn{transition:transform .2s ease}.btn:hover{transform:translateY(-4px)}
      .btn:active{transform:scale(.95)}
    </style><button class="btn">Blocked</button><script>
      window.addEventListener("load", () => setTimeout(() => { while (true) {} }, 120));
    </script>`,
  );
  return pathToFileURL(file).href;
}

function trackingLoader(counter: { browserClosed: number }) {
  return async () => {
    const { chromium } = await import("playwright");
    return {
      chromium: {
        launch: async (opts?: any) => {
          const browser = await chromium.launch(opts);
          return {
            newPage: async (pageOpts?: any) => browser.newPage(pageOpts),
            close: async () => {
              counter.browserClosed++;
              await browser.close();
            },
          };
        },
      },
    };
  };
}

describe.skipIf(!available)("blocked main-thread cleanup (Chromium)", () => {
  it("bounds captureScrollCensus motionEvidence and closes the browser on a blocked page", async () => {
    const counter = { browserClosed: 0 };
    const started = Date.now();
    const result = await captureScrollCensus(blockedFixture("blocked-census.html"), {
      loader: trackingLoader(counter),
      motionEvidence: true,
      waitStrategy: "load",
      timeoutMs: 1200,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(25_000);
    expect("error" in result).toBe(false);
    if ("error" in result) throw new Error(result.error);
    expect(result.evidence).toBeDefined();
    expect(result.evidence!.truncated).toBe(true);
    expect(result.evidence!.gaps).toContain("verification-partial");
    expect(result.evidence!.limitations.join(" ")).toMatch(/timeout|timed out|failed|cleanup|unavailable/i);
    expect(counter.browserClosed).toBeGreaterThanOrEqual(1);
  }, 45_000);

  it("bounds captureMicroInteractions and returns partial evidence on a blocked page", async () => {
    const counter = { browserClosed: 0 };
    const started = Date.now();
    const out = await captureMicroInteractions(blockedFixture("blocked-micro.html"), {
      loader: trackingLoader(counter),
      waitStrategy: "load",
      timeoutMs: 1200,
      maxCandidates: 4,
      actions: ["hover", "active"],
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(20_000);
    expect(out.interactions).toEqual([]);
    expect(out.gaps).toContain("interaction-unreachable");
    expect(out.limitations.join(" ")).toMatch(/timeout|timed out|failed|cleanup/i);
    expect(counter.browserClosed).toBeGreaterThanOrEqual(1);
  }, 45_000);

  it("bounds observedMotion combined with motionEvidence on a blocked page", async () => {
    const counter = { browserClosed: 0 };
    const started = Date.now();
    const result = await captureScrollCensus(blockedFixture("blocked-observed.html"), {
      loader: trackingLoader(counter),
      observedMotion: true,
      motionEvidence: true,
      waitStrategy: "load",
      timeoutMs: 1200,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(30_000);
    expect("error" in result).toBe(false);
    if ("error" in result) throw new Error(result.error);
    expect(result.observed).toBeDefined();
    expect(result.observed!.truncated).toBe(true);
    expect(result.observed!.limitations.join(" ")).toMatch(/observed motion|timeout|timed out/i);
    expect(result.evidence).toBeDefined();
    expect(result.evidence!.truncated).toBe(true);
    expect(result.evidence!.limitations.join(" ")).toMatch(/timeout|timed out|failed|cleanup|unavailable/i);
    expect(counter.browserClosed).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("bounds captureScrollEvidence page evaluates and cleanup on a blocked page", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<style>html,body{margin:0}body{height:2400px}#box{position:fixed;top:20px;width:40px;height:40px;background:red}</style><div id="box"></div>`);
      await page.evaluate(() => {
        setTimeout(() => { while (true) {} }, 10);
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      const started = Date.now();
      const raw = await captureScrollEvidence(page, { settleMs: 30, denseMs: 0 });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(15_000);
      expect(raw.truncated).toBe(true);
      expect(raw.limitations.join(" ")).toMatch(/failed|timed out|cleanup/i);
    } finally {
      await Promise.race([
        browser.close(),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
  }, 30_000);
});
