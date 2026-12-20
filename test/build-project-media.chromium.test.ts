import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { buildProject } from "../src/build-project.js";

// S1 rendered parity: a conditional <style media="(min-width: 700px)"> rule
// overrides its unconditional base rule only on the wide side of the
// breakpoint. Check both sides on the original page and the Vite rebuild.
const REQUIRED = ["AWWARDS_CHROMIUM_SMOKE", "AWWWARDS_CHROMIUM_SMOKE"].some((k) => process.env[k] === "1");

let chromium: typeof import("playwright").chromium | null = null;
let browser: Browser | null = null;
let unavailable = "";
try {
  ({ chromium } = await import("playwright"));
  browser = await chromium.launch();
} catch (err) {
  unavailable = err instanceof Error ? err.message : String(err);
}

afterAll(async () => {
  if (browser) await browser.close();
}, 120_000);

const FIXTURES = join(__dirname, "fixtures", "build-project");
const fixtureFiles = ["media-rebuild.html", "media-rehost.html"] as const;

const load = (page: Page, html: string) =>
  page.goto("data:text/html;charset=utf-8," + encodeURIComponent(html), {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });

const colors = (page: Page) =>
  page.evaluate(() => {
    const hero = document.querySelector(".hero");
    const tail = document.querySelector(".tail");
    if (!hero || !tail) throw new Error("fixture elements missing");
    return {
      hero: getComputedStyle(hero).color,
      tail: getComputedStyle(tail).color,
    };
  });

async function builtViteHtml(sourcePath: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-media-"));
  try {
    const res = await buildProject({ html: sourcePath, target: "vite", out: join(dir, "out") });
    if ("error" in res) throw new Error(res.error);
    const out = join(dir, "out");
    const index = readFileSync(join(out, "index.html"), "utf8");
    const main = readFileSync(join(out, "src", "main.js"), "utf8");
    const imports = [...main.matchAll(/import\s+["'](\.\/styles\/[^"']+\.css)["'];/g)].map((m) => m[1] ?? "");
    const css = imports
      .map((rel) => {
        const file = join(out, "src", rel.replace(/^\.\//, ""));
        return readFileSync(file, "utf8");
      })
      .join("\n");
    return index
      .replace(/<script type="module" src="\/src\/main\.js"><\/script>\s*/i, "")
      .replace("</head>", `<style>\n${css}\n</style>\n</head>`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (!browser && REQUIRED) {
  describe("build_project conditional media rendering", () => {
    it("launches Chromium", () => {
      throw new Error(
        `AWWARDS_CHROMIUM_SMOKE=1 but Chromium is unavailable: ${unavailable || "playwright missing"}\n` +
          "Install it with: npm exec -- playwright install chromium",
      );
    });
  });
} else {
  const suite = browser ? describe : describe.skip;
  suite("build_project conditional media rendering (S1)", () => {
    for (const fixture of fixtureFiles) {
      it(`${fixture}: original and rebuilt match on both sides of the 700px breakpoint`, { timeout: 60_000 }, async () => {
        const sourcePath = join(FIXTURES, fixture);
        const source = readFileSync(sourcePath, "utf8");
        const generated = await builtViteHtml(sourcePath);
        // The condition survives conversion instead of being dropped.
        expect(generated).toContain("@media (min-width: 700px)");

        for (const width of [500, 800]) {
          const page = await browser!.newPage({ viewport: { width, height: 800 } });
          try {
            await load(page, source);
            const sourceColors = await colors(page);
            await load(page, generated);
            const rebuiltColors = await colors(page);
            expect(rebuiltColors).toEqual(sourceColors);
            const expectedHero = width >= 700 ? "rgb(9, 8, 7)" : "rgb(1, 2, 3)";
            expect(rebuiltColors.hero).toBe(expectedHero);
            expect(rebuiltColors.tail).toBe("rgb(50, 50, 50)");
          } finally {
            await page.close();
          }
        }
      });
    }

    it("cascade-rebuild fixture: conflicts across former bucket boundaries keep source order", { timeout: 60_000 }, async () => {
      const sourcePath = join(FIXTURES, "cascade-rebuild.html");
      const source = readFileSync(sourcePath, "utf8");
      const generated = await builtViteHtml(sourcePath);
      for (const width of [500, 800]) {
        const page = await browser!.newPage({ viewport: { width, height: 800 } });
        try {
          await load(page, source);
          const reference = await page.evaluate(() => {
            const lead = document.querySelector("#lead");
            const plain = document.querySelector("#plain");
            if (!lead || !plain) throw new Error("fixture elements missing");
            return { lead: getComputedStyle(lead).color, plain: getComputedStyle(plain).color };
          });
          await load(page, generated);
          const rebuilt = await page.evaluate(() => {
            const lead = document.querySelector("#lead");
            const plain = document.querySelector("#plain");
            if (!lead || !plain) throw new Error("fixture elements missing");
            return { lead: getComputedStyle(lead).color, plain: getComputedStyle(plain).color };
          });
          expect(rebuilt).toEqual(reference);
          expect(rebuilt.lead).toBe(width >= 700 ? "rgb(10, 11, 12)" : "rgb(9, 8, 7)");
          expect(rebuilt.plain).toBe(width >= 700 ? "rgb(10, 11, 12)" : "rgb(4, 5, 6)");
        } finally {
          await page.close();
        }
      }
    });

    it("root-conditions-rebuild fixture: @media/@supports/@layer :root cascade parity", { timeout: 60_000 }, async () => {
      const sourcePath = join(FIXTURES, "root-conditions-rebuild.html");
      const source = readFileSync(sourcePath, "utf8");
      const generated = await builtViteHtml(sourcePath);
      expect(generated).toContain("@media (min-width: 700px) { :root { --ink: rgb(9, 8, 7); } }");
      expect(generated).toContain("@supports (display: grid) { :root { --sup: rgb(7, 8, 9); } }");
      expect(generated).toContain("@layer base { :root { --layer: rgb(5, 6, 7); --layer-only: rgb(4, 5, 6); } }");
      const state = (page: Page) =>
        page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const lead = document.querySelector(".lead");
          if (!lead) throw new Error("fixture element missing");
          return {
            ink: root.getPropertyValue("--ink").trim(),
            sup: root.getPropertyValue("--sup").trim(),
            layer: root.getPropertyValue("--layer").trim(),
            layerOnly: root.getPropertyValue("--layer-only").trim(),
            color: getComputedStyle(lead).color,
          };
        });
      for (const width of [500, 800]) {
        const page = await browser!.newPage({ viewport: { width, height: 800 } });
        try {
          await load(page, source);
          const reference = await state(page);
          await load(page, generated);
          const rebuilt = await state(page);
          expect(rebuilt).toEqual(reference);
          expect(rebuilt.ink).toBe(width >= 700 ? "rgb(9, 8, 7)" : "rgb(1, 2, 3)");
          expect(rebuilt.sup).toBe("rgb(7, 8, 9)");
          expect(rebuilt.layer).toBe("rgb(1, 2, 3)");
          expect(rebuilt.layerOnly).toBe("rgb(4, 5, 6)");
        } finally {
          await page.close();
        }
      }
    });

    it("theme-cascade-rebuild fixture: equal-specificity before :root and linked @layer order keep parity", { timeout: 60_000 }, async () => {
      const sourcePath = join(FIXTURES, "theme-cascade-rebuild.html");
      const generated = await builtViteHtml(sourcePath);
      expect(generated).toContain("[data-theme] { --bg: rgb(200, 10, 10); }");
      const theme = generated.indexOf("[data-theme] { --bg: rgb(200, 10, 10); }");
      const root = generated.indexOf(":root { --bg: rgb(10, 20, 200); }");
      expect(theme).toBeGreaterThan(-1);
      expect(root).toBeGreaterThan(theme);
      const baseBlock = generated.indexOf("@layer base { :root { --layer-ink: rgb(10, 10, 10); } }");
      const orderStmt = generated.indexOf("@layer theme, base;");
      const themeBlock = generated.indexOf("@layer theme { :root { --layer-ink: rgb(99, 0, 0); } }");
      expect(baseBlock).toBeGreaterThan(-1);
      expect(orderStmt).toBeGreaterThan(baseBlock);
      expect(themeBlock).toBeGreaterThan(orderStmt);
      expect(generated).not.toContain("tokens.css");
      const state = (page: Page) =>
        page.evaluate(() => {
          const root = getComputedStyle(document.documentElement);
          const lead = document.querySelector(".lead");
          if (!lead) throw new Error("fixture element missing");
          const style = getComputedStyle(lead);
          return {
            bg: root.getPropertyValue("--bg").trim(),
            layerInk: root.getPropertyValue("--layer-ink").trim(),
            anonInk: root.getPropertyValue("--anon-ink").trim(),
            color: style.color,
            background: style.backgroundColor,
            outline: style.outlineColor,
          };
        });
      const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
      try {
        await page.goto(pathToFileURL(sourcePath).href, { waitUntil: "load", timeout: 30_000 });
        const reference = await state(page);
        await load(page, generated);
        const rebuilt = await state(page);
        expect(rebuilt).toEqual(reference);
        expect(rebuilt).toEqual({
          bg: "rgb(10, 20, 200)",
          layerInk: "rgb(99, 0, 0)",
          anonInk: "rgb(70, 70, 70)",
          color: "rgb(10, 20, 200)",
          background: "rgb(1, 2, 3)",
          outline: "rgb(70, 70, 70)",
        });
      } finally {
        await page.close();
      }
    });

    it("mixed local+remote stylesheet link order keeps cascade parity after build", { timeout: 60_000 }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-media-order-"));
      try {
        writeFileSync(join(dir, "local.css"), ".hero { color: rgb(1, 2, 3); }\n");
        const remoteCss = "data:text/css," + encodeURIComponent(".hero { color: rgb(9, 8, 7); }");
        const source = `<!doctype html><html><head><title>order</title>
<link rel="stylesheet" href="local.css">
<link rel="stylesheet" href="${remoteCss}">
</head><body><section class="c-0"><p class="hero">H</p></section></body></html>`;
        const sourcePath = join(dir, "index.html");
        writeFileSync(sourcePath, source);
        const res = await buildProject({ html: sourcePath, target: "vite", out: join(dir, "out") });
        if ("error" in res) throw new Error(res.error);
        expect(res.warnings.some((w) => w.includes("preserve cascade order") && w.includes("local.css"))).toBe(true);
        const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
        try {
          for (const file of [sourcePath, join(dir, "out", "index.html")]) {
            await page.goto(pathToFileURL(file).href, { waitUntil: "load", timeout: 30_000 });
            const color = await page.evaluate(() => {
              const hero = document.querySelector(".hero");
              if (!hero) throw new Error("fixture element missing");
              return getComputedStyle(hero).color;
            });
            expect(color).toBe("rgb(9, 8, 7)");
          }
        } finally {
          await page.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("inline style before a remote stylesheet keeps cascade parity after build", { timeout: 60_000 }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-media-style-order-"));
      try {
        const remoteCss = "data:text/css," + encodeURIComponent(".hero { color: rgb(9, 8, 7); }");
        const source = `<!doctype html><html><head><title>style-order</title>
<style>.hero { color: rgb(1, 2, 3); }</style>
<link rel="stylesheet" href="${remoteCss}">
</head><body><section class="c-0"><p class="hero">H</p></section></body></html>`;
        const sourcePath = join(dir, "index.html");
        writeFileSync(sourcePath, source);
        const res = await buildProject({ html: sourcePath, target: "vite", out: join(dir, "out") });
        if ("error" in res) throw new Error(res.error);
        const built = await builtViteHtml(sourcePath);
        const styleAt = built.indexOf(".hero { color: rgb(1, 2, 3); }");
        expect(styleAt).toBeGreaterThan(-1);
        expect(styleAt).toBeLessThan(built.indexOf("data:text/css"));
        const page = await browser!.newPage({ viewport: { width: 800, height: 600 } });
        try {
          for (const html of [source, built]) {
            await load(page, html);
            const color = await page.evaluate(() => {
              const hero = document.querySelector(".hero");
              if (!hero) throw new Error("fixture element missing");
              return getComputedStyle(hero).color;
            });
            expect(color).toBe("rgb(9, 8, 7)");
          }
        } finally {
          await page.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
