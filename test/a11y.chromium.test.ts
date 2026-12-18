import { afterAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { A11Y_SNIPPET } from "../src/a11y.js";
import { installAttachedShim } from "../src/structure.js";

// Real-Chromium regressions for the accessibility evidence walk: Chrome now
// exposes cssRules on ordinary style rules (CSS nesting), and that must not
// stop the outline scan. Skips cleanly when Chromium is not installed.
let browser: Browser | null = null;
let unavailable = "";
try {
  const { chromium } = await import("playwright");
  browser = await chromium.launch();
} catch (err) {
  unavailable = err instanceof Error ? err.message : String(err);
}

afterAll(async () => {
  if (browser) await browser.close();
}, 120_000);

describe("A11Y_SNIPPET style and heading walk", () => {
  it.skipIf(!browser)(
    "reads outline:none rules that expose cssRules and counts one h1 correctly",
    async () => {
      const page = await browser!.newPage();
      try {
        await installAttachedShim(page);
        await page.setContent(
          `<!doctype html><html><head><style>
            :focus { outline: none; }
            @media (max-width: 600px) { .x:focus { outline: 0; } }
            .plain { color: red; }
          </style></head><body><h1>Title</h1><button>Go</button></body></html>`,
          { waitUntil: "load" },
        );
        const raw = (await page.evaluate(A11Y_SNIPPET, { limit: 10 })) as {
          focus: { outlineRuleCount: number; outlineRules: { selector: string }[] };
          headings: { h1Count: number; multipleH1: number; hasMultipleH1: boolean };
        };
        expect(raw.focus.outlineRuleCount).toBe(2);
        expect(raw.focus.outlineRules.map((rule) => rule.selector)).toContain(".x:focus");
        expect(raw.headings.h1Count).toBe(1);
        expect(raw.headings.multipleH1).toBe(1);
        expect(raw.headings.hasMultipleH1).toBe(false);
      } finally {
        await page.close();
      }
    },
    60_000,
  );
});

if (unavailable && process.env.AWWWARDS_CHROMIUM_SMOKE === "1") {
  throw new Error(`Chromium required for the a11y smoke: ${unavailable}`);
}
