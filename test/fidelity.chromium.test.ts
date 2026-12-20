import { afterAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { verifyFidelity } from "../src/fidelity.js";

// Real-Chromium parity check for the DOM extraction snippet and the
// OffscreenCanvas pixel comparator. Skips cleanly when Chromium is not
// installed.
let available = false;
let unavailable = "";
try {
  const { chromium } = await import("playwright");
  const probe = await chromium.launch();
  await probe.close();
  available = true;
} catch (err) {
  unavailable = err instanceof Error ? err.message : String(err);
}

const referenceHtml = `<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: rgb(255, 255, 255); }
h1 { margin: 40px 60px; font: 700 40px/1.2 Arial, sans-serif; color: rgb(17, 17, 17); }
p { margin: 0 60px; font: 400 18px/1.4 Arial, sans-serif; color: rgb(68, 68, 68); }
svg { display: block; margin: 30px 60px; }
</style></head><body>
<h1>Design rebuilt</h1>
<p>Fidelity comparison fixture paragraph.</p>
<svg width="120" height="60"><rect width="120" height="60" fill="rgb(30, 120, 220)"/></svg>
</body></html>`;

const changedHtml = `<!doctype html><html><head><style>
html, body { margin: 0; padding: 0; background: rgb(255, 255, 255); }
h1 { margin: 40px 100px; font: 700 40px/1.2 Arial, sans-serif; color: rgb(200, 30, 30); }
p { margin: 0 60px; font: 400 18px/1.4 Arial, sans-serif; color: rgb(68, 68, 68); }
svg { display: block; margin: 30px 60px; }
</style></head><body>
<h1>Design rebuilt!</h1>
<p>Fidelity comparison fixture paragraph.</p>
<svg width="120" height="60"><rect width="120" height="60" fill="rgb(30, 120, 220)"/></svg>
</body></html>`;

let server: ReturnType<typeof createServer> | null = null;
let baseUrl = "";
if (available) {
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (path === "/reference" || path === "/reference-copy") res.end(referenceHtml);
    else if (path === "/changed") res.end(changedHtml);
    else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise<void>((resolve) => {
    server!.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
}

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
}, 120_000);

describe("verifyFidelity Chromium parity", () => {
  it.skipIf(!available)(
    "scores identical pages as comparable with near-perfect DOM and pixel parity",
    async () => {
      const result = await verifyFidelity({
        referenceUrl: `${baseUrl}/reference`,
        buildUrl: `${baseUrl}/reference-copy`,
      });
      expect(result.status).toBe("comparable");
      expect(result.error).toBeUndefined();
      expect(result.counts.referenceBlocks).toBeGreaterThanOrEqual(3);
      expect(result.counts.buildBlocks).toBe(result.counts.referenceBlocks);
      expect(result.counts.matched).toBe(result.counts.referenceBlocks);
      expect(result.counts.refOnly).toBe(0);
      expect(result.counts.buildOnly).toBe(0);
      expect(result.metrics.blockMatch).toBeGreaterThan(0.98);
      expect(result.metrics.text).toBeGreaterThan(0.99);
      expect(result.metrics.position).toBeGreaterThan(0.99);
      expect(result.metrics.overlap).toBeGreaterThan(0.98);
      expect(result.metrics.color).toBeGreaterThan(0.99);
      expect(result.metrics.style).toBeGreaterThan(0.95);
      expect(result.deltas).toEqual([]);
      expect(result.pixel).not.toBeNull();
      expect(result.pixel).toMatchObject({ width: 1440, height: 900, threshold: 0.1 });
      expect(result.pixel!.changedPixelFraction).toBeLessThan(0.005);
    },
    60_000,
  );

  it.skipIf(!available)(
    "reports changed text/color/position deltas and a nonzero pixel diff",
    async () => {
      const result = await verifyFidelity({
        referenceUrl: `${baseUrl}/reference`,
        buildUrl: `${baseUrl}/changed`,
      });
      expect(result.status).toBe("comparable");
      expect(result.counts.matched).toBeGreaterThanOrEqual(3);
      expect(result.metrics.text).toBeLessThan(1);
      expect(result.metrics.color).toBeLessThan(1);
      expect(result.metrics.style).toBeLessThan(1);
      expect(result.deltas.length).toBeGreaterThan(0);
      const heading = result.deltas.find((d) => d.kind === "text" && d.label.startsWith("h1"));
      expect(heading).toBeDefined();
      expect(heading!.issues.some((i) => i.includes("text differs"))).toBe(true);
      expect(heading!.issues.some((i) => i.includes("color delta"))).toBe(true);
      expect(heading!.changedStyles).toContain("color");
      expect(heading!.rectDelta!.x).toBe(40);
      expect(heading!.overlap).not.toBeNull();
      expect(result.pixel).not.toBeNull();
      expect(result.pixel!.changedPixelFraction).toBeGreaterThan(0.001);
    },
    60_000,
  );
});

if (!available && process.env.AWWWARDS_CHROMIUM_SMOKE === "1") {
  throw new Error(`Chromium required for the fidelity smoke: ${unavailable}`);
}
