import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import ts from "typescript";
import { splitBuild } from "../src/build-project.js";
import { emitNext } from "../src/emit-next.js";

// Browser regression for opaque Next section sanitization: every bypass class
// (abrupt/bogus comments, raw end tags with attributes/slashes, srcdoc, and
// unquoted asset-value quoting) must leave no executable handler in the
// rendered markup, and Chromium must never execute one.
const REQUIRED = ["AWWARDS_CHROMIUM_SMOKE", "AWWWARDS_CHROMIUM_SMOKE"].some((k) => process.env[k] === "1");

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

const byPath = (files: Array<{ path: string; content: string }>) =>
  Object.fromEntries(files.map((f) => [f.path, f.content]));

const nodeRequire = createRequire(import.meta.url);
const React = nodeRequire("react") as typeof import("react");
const { renderToStaticMarkup } = nodeRequire("react-dom/server") as typeof import("react-dom/server");
const jsxRuntime = nodeRequire("react/jsx-runtime");

// Renders a generated Next section component to static markup (same pipeline
// as build-project-document.chromium.test.ts, kept local to this regression).
function renderTsx(source: string): string {
  const out = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: "component.tsx",
    reportDiagnostics: true,
  });
  const errors = (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
  if (errors.length > 0) throw new Error(`generated component does not transpile: ${errors.join("; ")}`);
  const mod: { exports: { default?: () => unknown } } = { exports: {} };
  const shim = (id: string): unknown => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id.endsWith(".css")) return {};
    throw new Error(`unexpected import in generated component: ${id}`);
  };
  new Function("require", "module", "exports", out.outputText)(shim, mod, mod.exports);
  const Component = mod.exports.default;
  if (!Component) throw new Error("generated component has no default export");
  return renderToStaticMarkup(React.createElement(Component) as never);
}

function sectionMarkup(source: string, index = 0): string {
  const emitted = emitNext(splitBuild(source), "unused", "x");
  const name = `Section${String(index + 1).padStart(2, "0")}.tsx`;
  const tsx = byPath(emitted.files)[`components/${name}`] ?? "";
  return renderTsx(tsx);
}

// Generic two-section body keeps splitRehost from choosing a container, so the
// payload ships through the opaque dangerouslySetInnerHTML section path.
const opaqueSource = (payload: string): string =>
  `<!doctype html><html><head><title>t</title></head><body><section class="x">${payload}</section><section class="y">y</section></body></html>`;

const load = (page: Page, bodyHtml: string) =>
  page.goto("data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html><html><head><title>t</title></head><body>${bodyHtml}</body></html>`), {
    waitUntil: "load",
    timeout: 30_000,
  });

const hits = (page: Page) => page.evaluate(() => (window as unknown as { __hits?: number }).__hits);

if (!browser && REQUIRED) {
  describe("build_project opaque section rendering", () => {
    it("launches Chromium", () => {
      throw new Error(
        `AWWARDS_CHROMIUM_SMOKE=1 but Chromium is unavailable: ${unavailable || "playwright missing"}\n` +
          "Install it with: npm exec -- playwright install chromium",
      );
    });
  });
} else {
  const suite = browser ? describe : describe.skip;
  suite("build_project opaque section rendering", () => {
    const bypasses: Array<[string, string]> = [
      ["abrupt comment <!-->", `<!--><img src=x onerror="window.__hits=1">`],
      ["abrupt comment <!--->", `<!---><img src=x onerror="window.__hits=1">`],
      ["comment end bang --!>", `<!-- a --!><img src=x onerror="window.__hits=1">`],
      ["bogus comment <!x \">", `<!x "><img src=x onerror="window.__hits=1">`],
      ["processing-instruction comment <?x \">", `<?x "><img src=x onerror="window.__hits=1">`],
      ["raw end tag </script foo>", `<script></script foo><img src=x onerror="window.__hits=1"></script>`],
      ["raw end tag </script/>", `<script></script/><img src=x onerror="window.__hits=1"></script>`],
      ["raw end tag </style x>", `<style></style x><img src=x onerror="window.__hits=1"></style>`],
      ["raw end tag </textarea x>", `<textarea></textarea x><img src=x onerror="window.__hits=1"></textarea>`],
      ["unquoted srcset quote injection", `<img srcset=./a.png"onerror="window.__hits=1>`],
      ["unquoted poster quote injection", `<video poster=./p.jpg"onerror="window.__hits=1"></video>`],
      ["svg script foreign breakout", `<svg><script><img src=x onerror="window.__hits=1"></script></svg>`],
      ["svg style foreign breakout", `<svg><style><img src=x onerror="window.__hits=1"></style></svg>`],
      ["svg integration point foreign breakout", `<svg><foreignObject><p></svg></p></foreignObject><script><img src=x onerror="window.__hits=1"></script></svg>`],
      ["math text integration foreign breakout", `<math><mtext><img src=x onerror="window.__hits=1"></mtext></math>`],
      ["non-self-closed foreign root <svg/ >", `<svg/ ><script><img src=x onerror="window.__hits=1"></script>`],
    ];

    for (const [label, payload] of bypasses) {
      it(`${label}: no handler executes from the opaque section`, { timeout: 60_000 }, async () => {
        const markup = sectionMarkup(opaqueSource(payload));
        expect(markup).not.toMatch(/\son[a-z]+\s*=/i);
        expect(markup).not.toContain("srcdoc");
        const page = await browser!.newPage();
        try {
          await load(page, markup);
          await page.waitForTimeout(200);
          expect(await hits(page)).toBeUndefined();
        } finally {
          await page.close();
        }
      });
    }

    it("opaque iframe srcdoc dropped: iframe document cannot execute handlers", { timeout: 60_000 }, async () => {
      const payload = `<iframe srcdoc="&lt;img src=x onerror=&quot;window.parent.__hits=1&quot;&gt;"></iframe>`;
      const markup = sectionMarkup(opaqueSource(payload));
      expect(markup).not.toContain("srcdoc");
      const page = await browser!.newPage();
      try {
        await load(page, markup);
        await page.waitForTimeout(200);
        expect(await hits(page)).toBeUndefined();
      } finally {
        await page.close();
      }
    });

    it("JSX iframe srcdoc dropped: Next section cannot execute iframe handlers", { timeout: 60_000 }, async () => {
      const source = `<!doctype html><html><head><title>t</title></head><body><section class="c-0"><iframe srcdoc="&lt;img src=x onerror=window.__hits=1&gt;"></iframe></section></body></html>`;
      const markup = sectionMarkup(source);
      expect(markup).not.toContain("srcdoc");
      expect(markup).not.toContain("onerror");
      const page = await browser!.newPage();
      try {
        await load(page, markup);
        await page.waitForTimeout(200);
        expect(await hits(page)).toBeUndefined();
      } finally {
        await page.close();
      }
    });
  });
}
