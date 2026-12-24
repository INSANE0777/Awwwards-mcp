import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureScrollCensus } from "../src/census.js";

let available = false;
try {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  await browser.close();
  available = true;
} catch {}

function fixturePage(bodyHeight: number, card: "reduce" | "normal" | "static"): string {
  const animation =
    card === "static"
      ? ""
      : `#rm-card {
          opacity: 0.2; transform: translateY(24px) scale(0.96);
          animation: rmReveal linear both;
          animation-timeline: view();
          animation-range: entry 0% entry 100%;
        }
        @keyframes rmReveal {
          from { opacity: 0.2; transform: translateY(24px) scale(0.96); }
          to { opacity: 1; transform: translateY(0px) scale(1); }
        }`;
  const reduce =
    card === "reduce"
      ? `@media (prefers-reduced-motion: reduce) {
          #rm-card { animation: none; opacity: 1; transform: none; }
        }`
      : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; padding: 0; }
    body { position: relative; height: ${bodyHeight}px; background: #f1f5f9; }
    #rm-card {
      position: absolute; top: 1200px; left: 80px; width: 360px; height: 160px;
      background: #fff;
    }
    ${animation}
    ${reduce}
  </style></head><body><main><section id="rm-card">Card</section></main></body></html>`;
}

describe.skipIf(!available)("reduced-motion variant capture (Chromium)", () => {
  it("records motion none when @media reduce disables the scroll animation, without fabricating tracks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-reduced-"));
    try {
      const file = join(dir, "reduce.html");
      writeFileSync(file, fixturePage(2400, "reduce"));
      const result = await captureScrollCensus(pathToFileURL(file).href, {
        motionEvidence: true,
        waitStrategy: "load",
        timeoutMs: 30_000,
      });
      if ("error" in result) throw new Error(result.error);
      const graph = result.evidence!;
      expect(graph.tracks.length).toBeGreaterThan(0);
      expect(graph.tracks[0]!.selector).toContain("section");
      expect(graph.variants).toHaveLength(1);
      const variant = graph.variants[0]!;
      expect(variant.kind).toBe("reducedMotion");
      expect(variant.value).toBe("prefers-reduced-motion: reduce");
      expect(variant.motion).toBe("none");
      expect(variant.trackCount).toBe(0);
      expect(variant.triggerCount).toBe(0);
      expect(variant.interactionCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("records motion same and reduced-motion-absent when reduce does not change the animation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-reduced-same-"));
    try {
      const file = join(dir, "normal.html");
      writeFileSync(file, fixturePage(2400, "normal"));
      const result = await captureScrollCensus(pathToFileURL(file).href, {
        motionEvidence: true,
        waitStrategy: "load",
        timeoutMs: 30_000,
      });
      if ("error" in result) throw new Error(result.error);
      const graph = result.evidence!;
      expect(graph.tracks.length).toBeGreaterThan(0);
      const variant = graph.variants[0]!;
      expect(variant.motion).toBe("same");
      expect(variant.trackCount).toBeGreaterThan(0);
      expect(variant.triggerCount).toBeGreaterThan(0);
      expect(variant.gaps).toContain("reduced-motion-absent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("defaults to a shared budget that completes baseline scroll + reduced observation without timeoutMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-reduced-default-"));
    try {
      const file = join(dir, "reduce-default.html");
      writeFileSync(file, fixturePage(2400, "reduce"));
      const result = await captureScrollCensus(pathToFileURL(file).href, {
        motionEvidence: true,
        waitStrategy: "load",
      });
      if ("error" in result) throw new Error(result.error);
      const graph = result.evidence!;
      expect(graph.tracks.length).toBeGreaterThan(0);
      expect(graph.triggers.length).toBeGreaterThan(0);
      expect(graph.variants).toHaveLength(1);
      expect(graph.variants[0]!.motion).not.toBe("unknown");
      expect(graph.truncated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("keeps static pages honest with zero-count motion none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-reduced-static-"));
    try {
      const file = join(dir, "static.html");
      writeFileSync(file, fixturePage(2400, "static"));
      const result = await captureScrollCensus(pathToFileURL(file).href, {
        motionEvidence: true,
        waitStrategy: "load",
        timeoutMs: 30_000,
      });
      if ("error" in result) throw new Error(result.error);
      const graph = result.evidence!;
      expect(graph.tracks).toEqual([]);
      expect(graph.triggers).toEqual([]);
      const variant = graph.variants[0]!;
      expect(variant.motion).toBe("none");
      expect(variant.trackCount).toBe(0);
      expect(variant.triggerCount).toBe(0);
      expect(variant.interactionCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
