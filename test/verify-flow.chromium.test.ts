import { afterAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { verifyFlow } from "../src/verify-flow.js";

// Real-Chromium parity check for scroll-root detection (body-scroller and
// hybrid footer + inner main layouts) and marker cleanup. Skips cleanly when
// Chromium is not installed.
let available = false;
let unavailable = "";
let chromium: any = null;
try {
  ({ chromium } = await import("playwright"));
  const probe = await chromium.launch();
  await probe.close();
  available = true;
} catch (err) {
  unavailable = err instanceof Error ? err.message : String(err);
}

const bodyScrollerHtml = `<!doctype html><html><head><style>
html { height: 100%; overflow: hidden; }
body { height: 100%; margin: 0; overflow-y: auto; }
main { height: 2200px; }
h1 { margin: 20px; }
</style></head><body>
<main><h1>Body scroller fixture</h1><p>Scrollable body content.</p></main>
</body></html>`;

const hybridHtml = `<!doctype html><html><head><style>
html, body { margin: 0; }
main { height: calc(100vh - 100px); overflow-y: auto; }
main .content { height: 2400px; }
footer { height: 300px; }
</style></head><body>
<main><h1>Hybrid fixture</h1><div class="content">Inner scroller content.</div></main>
<footer>Document footer</footer>
</body></html>`;

let server: ReturnType<typeof createServer> | null = null;
let baseUrl = "";
if (available) {
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (path === "/body-scroller") res.end(bodyScrollerHtml);
    else if (path === "/hybrid") res.end(hybridHtml);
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

describe("verifyFlow Chromium scroll-root parity", () => {
  it.skipIf(!available)(
    "detects and scrolls a body-scroller layout, then removes transient markers",
    async () => {
      const browser = await chromium.launch();
      const states: Array<{ markers: number; bodyTop: number; windowY: number }> = [];
      const openFn = async (url: string) => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        await page.goto(url, { waitUntil: "load" });
        return {
          page,
          close: async () => {
            try {
              states.push(
                await page.evaluate(() => ({
                  markers: document.querySelectorAll("[data-__verify_flow_scrollroot]").length,
                  bodyTop: document.body.scrollTop,
                  windowY: window.scrollY,
                })),
              );
            } finally {
              await context.close();
            }
          },
        };
      };
      try {
        const report = await verifyFlow(
          {
            buildUrl: `${baseUrl}/body-scroller`,
            referenceUrl: `${baseUrl}/body-scroller`,
            steps: [{ action: "scroll", y: 700 }],
          },
          { openFn },
        );
        if ("error" in report) throw new Error(report.error);
        expect(report.scroll?.build).toEqual({
          scrollMode: "element",
          scrollRoot: "body",
          detectionTruncated: false,
        });
        expect(report.steps[0]!.status).toBe("same");
        expect(report.steps[0]!.build.scrollY).toBe(700);
        expect(states).toHaveLength(2);
        for (const state of states) {
          expect(state.markers).toBe(0);
          expect(state.bodyTop).toBe(700);
          expect(state.windowY).toBe(0);
        }
      } finally {
        await browser.close();
      }
    },
    60_000,
  );

  it.skipIf(!available)(
    "prefers an inner main scroller over a short document footer and cleans markers",
    async () => {
      const browser = await chromium.launch();
      const states: Array<{ markers: number; mainTop: number; windowY: number }> = [];
      const openFn = async (url: string) => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        await page.goto(url, { waitUntil: "load" });
        return {
          page,
          close: async () => {
            try {
              states.push(
                await page.evaluate(() => ({
                  markers: document.querySelectorAll("[data-__verify_flow_scrollroot]").length,
                  mainTop: document.querySelector("main")!.scrollTop,
                  windowY: window.scrollY,
                })),
              );
            } finally {
              await context.close();
            }
          },
        };
      };
      try {
        const report = await verifyFlow(
          {
            buildUrl: `${baseUrl}/hybrid`,
            referenceUrl: `${baseUrl}/hybrid`,
            steps: [{ action: "scroll", y: 700 }],
          },
          { openFn },
        );
        if ("error" in report) throw new Error(report.error);
        expect(report.scroll?.build).toEqual({
          scrollMode: "element",
          scrollRoot: "main",
          detectionTruncated: false,
        });
        expect(report.steps[0]!.status).toBe("same");
        expect(report.steps[0]!.build.scrollY).toBe(700);
        expect(states).toHaveLength(2);
        for (const state of states) {
          expect(state.markers).toBe(0);
          expect(state.mainTop).toBe(700);
          expect(state.windowY).toBe(0);
        }
      } finally {
        await browser.close();
      }
    },
    60_000,
  );
});

if (!available && process.env.AWWWARDS_CHROMIUM_SMOKE === "1") {
  throw new Error(`Chromium required for the verify_flow smoke: ${unavailable}`);
}
