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
    if (id.includes("components/SiteScripts") || id.includes("components/MotionRoot")) {
      return { __esModule: true, default: () => null };
    }
    throw new Error(`unexpected import in generated component: ${id}`);
  };
  new Function("require", "module", "exports", out.outputText)(shim, mod, mod.exports);
  const Component = mod.exports.default;
  if (!Component) throw new Error("generated component has no default export");
  return renderToStaticMarkup(React.createElement(Component) as never);
}

function sectionMarkup(source: string, index = 0, authored = false): string {
  const emitted = emitNext(splitBuild(source), "unused", "x", authored ? { authored: true } : undefined);
  const name = `Section${String(index + 1).padStart(2, "0")}.tsx`;
  const tsx = byPath(emitted.files)[`components/${name}`] ?? "";
  return renderTsx(tsx);
}

// Generic two-section body keeps splitRehost from choosing a container, so the
// payload ships through the opaque dangerouslySetInnerHTML section path.
const opaqueSource = (payload: string): string =>
  `<!doctype html><html><head><title>t</title></head><body><section class="x">${payload}</section><section class="y">y</section></body></html>`;
// Rebuild shape c-0 goes through the JSX section converter (sectionJsx).
const rebuildSource = (payload: string): string =>
  `<!doctype html><html><head><title>t</title></head><body><section class="c-0">${payload}</section></body></html>`;
// Native rehost shape routes section markup through rehostSection JSX/opaque.
const rehostSource = (payload: string): string =>
  `<!doctype html><html><head><title>t</title></head><body><main id="main"><section id="a">${payload}</section><section id="b">B</section></main></body></html>`;

const load = (page: Page, bodyHtml: string) =>
  page.goto("data:text/html;charset=utf-8," + encodeURIComponent(`<!doctype html><html><head><title>t</title></head><body>${bodyHtml}</body></html>`), {
    waitUntil: "load",
    timeout: 30_000,
  });

const loadDocument = (page: Page, html: string) =>
  page.goto("data:text/html;charset=utf-8," + encodeURIComponent(html), {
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
      // S1: dropping on*/srcdoc attrs must not merge tag/attribute boundaries.
      ["S1 dropped attr boundary fusion <sv onload=\"x\"g><style>", `<sv onload="x"g><style><img onerror>`],
      ["S1 dropped srcdoc boundary fusion <sv srcdoc=\"x\"g><style>", `<sv srcdoc="x"g><style><img onerror>`],
      // S2: script double-escaped state matches browser parsing.
      ["S2 script double-escaped state", `<script><!--<script>foo</script><style></script><img onerror="window.__hits=1"></style>`],
      // S3: <svg foo=bar/> is not self-closed (slash is part of unquoted value).
      ["S3 foreign root unquoted trailing slash", `<svg foo=bar/><script><img src=x onerror="window.__hits=1"></script>`],
      // S4: CDATA in foreign content is text, not an HTML tag opener.
      ["S4 foreign CDATA then breakout", `<svg><![CDATA[x></svg>]]><script><img onerror="window.__hits=1"></script></svg>`],
      ["bogus comment embedded script", `<!x <script>window.__hits=1</script>>`],
      ["DOCTYPE embedded script", `<!DOCTYPE <script>window.__hits=1</script>>`],
      ["processing-instruction embedded script", `<?x <script>window.__hits=1</script>>`],
      ["foreign CDATA embedded script", `<svg><![CDATA[<script>window.__hits=1</script>]]></svg>`],
      ["marker abrupt comment <!-->", `<style>.x{color:red}</style><p>@@A<!-->W_STYLE_0@@ --></p><img src=x onerror="window.__hits=1">`],
      ["marker bang comment --!>", `<style>.x{color:red}</style><p>@@A<!--x--!>W_STYLE_0@@ --></p><img src=x onerror="window.__hits=1">`],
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

    const jsxPayloads: Array<[string, string]> = [
      ["Q8 unquoted quote attr injection", `<img src=x" onerror="window.__hits=1">`],
      ["S1 attribute boundary fusion", `<sv onload="x"g><style><img onerror>`],
      ["S2 script double-escaped state", `<script><!--<script>foo</script><style></script><img onerror="window.__hits=1"></style>`],
      ["S3 foreign root unquoted trailing slash", `<svg foo=bar/><script><img src=x onerror="window.__hits=1"></script>`],
      ["S4 foreign CDATA breakout", `<svg><![CDATA[x></svg>]]><script><img onerror="window.__hits=1"></script></svg>`],
      ["S5 style end tag with attributes", `<style>p{color:red}</style x><img src=x onerror="window.__hits=1"></style>`],
      ["S5 script end tag with attributes", `<script>window.__x = 1;</script foo><img src=x onerror="window.__hits=1"></script>`],
      ["S5 script end tag trailing slash", `<script></script/><img src=x onerror="window.__hits=1"></script>`],
      ["S5 svg script foreign content", `<svg><script><img src=x onerror="window.__hits=1"></script></svg>`],
      ["S5 svg style foreign content", `<svg><style><img src=x onerror="window.__hits=1"></style></svg>`],
      ["bogus comment embedded script", `<!x <script>window.__hits=1</script>>`],
      ["DOCTYPE embedded script", `<!DOCTYPE <script>window.__hits=1</script>>`],
      ["processing-instruction embedded script", `<?x <script>window.__hits=1</script>>`],
      ["foreign CDATA embedded script", `<svg><![CDATA[<script>window.__hits=1</script>]]></svg>`],
      ["math foreign CDATA embedded script", `<math><![CDATA[<script>window.__hits=1</script>]]></math>`],
      ["marker abrupt comment <!-->", `<style>.x{color:red}</style><p>@@A<!-->W_STYLE_0@@ --></p>`],
      ["marker abrupt comment <!--->", `<style>.x{color:red}</style><p>@@A<!--->W_STYLE_0@@ --></p>`],
      ["marker bang comment --!>", `<style>.x{color:red}</style><p>@@A<!--x--!>W_STYLE_0@@ --></p>`],
    ];

    for (const [label, payload] of jsxPayloads) {
      it(`${label}: no handler executes from Next JSX section or rehost section`, { timeout: 60_000 }, async () => {
        for (const source of [rebuildSource(payload), rehostSource(payload)]) {
          const markup = sectionMarkup(source);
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
        }
      });
    }

    it("abrupt/bang comment marker payloads inject only one style into rendered markup", { timeout: 60_000 }, async () => {
      for (const comment of ["<!-->", "<!--->", "<!--x--!>"]) {
        const payload = `<style>.x{color:red}</style><p>@@A${comment}W_STYLE_0@@ --></p>`;
        for (const [label, source] of [
          ["rebuild", rebuildSource(payload)],
          ["rehost", rehostSource(payload)],
        ] as const) {
          const markup = sectionMarkup(source);
          if (label === "rebuild") expect(markup.match(/<style\b/g) ?? [], comment).toHaveLength(1);
          expect(markup).not.toMatch(/<\s*\/?\s*script\b/i);
        }
      }
    });

    it("S5 head raw end tags: pinned/style extraction does not leak a raw handler into the Next layout", { timeout: 60_000 }, async () => {
      const source = `<!doctype html><html><head><title>t</title><style>.c-0 p { color: red; }</style x><link rel="stylesheet" href="https://cdn.test/remote.css"><img src=x onerror="window.__hits=1"></style></head><body><section class="c-0"><p>x</p></section></body></html>`;
      const emitted = emitNext(splitBuild(source), "unused", "x");
      const files = byPath(emitted.files);
      const layoutMarkup = renderTsx(files["app/layout.tsx"] ?? "");
      const sectionMarkupHtml = renderTsx(files["components/Section01.tsx"] ?? "");
      for (const markup of [layoutMarkup, sectionMarkupHtml]) {
        expect(markup).not.toMatch(/\son[a-z]+\s*=/i);
        expect(markup).not.toContain("__hits");
        const page = await browser!.newPage();
        try {
          await load(page, markup);
          await page.waitForTimeout(200);
          expect(await hits(page)).toBeUndefined();
        } finally {
          await page.close();
        }
      }
    });

    const assertMarkupCannotExecute = async (markup: string, label: string) => {
      expect(markup, label).not.toMatch(/\son[a-z]+\s*=/i);
      expect(markup, label).not.toContain("__hits");
      expect(markup, label).not.toMatch(/<img\b/i);
      const page = await browser!.newPage();
      try {
        await load(page, markup);
        await page.waitForTimeout(150);
        expect(await hits(page), label).toBeUndefined();
      } finally {
        await page.close();
      }
    };

    const foreignPayloads: Array<[string, string]> = [
      ["svg style entity", '<svg><style>&lt;img src=x onerror=window.__hits=1&gt;</style></svg>'],
      ["svg style CDATA", '<svg><style><![CDATA[<img src=x onerror=window.__hits=1>]]></style></svg>'],
      ["math style entity", '<math><style>&lt;img src=x onerror=window.__hits=1&gt;</style></math>'],
      ["math style CDATA", '<math><style><![CDATA[<img src=x onerror=window.__hits=1>]]></style></math>'],
      ["svg script entity", '<svg><script>&lt;img src=x onerror=window.__hits=1&gt;</script></svg>'],
      ["svg script inline", "<svg><script>window.__hits=1</script></svg>"],
      ["math script inline", "<math><script>window.__hits=1</script></math>"],
    ];

    for (const [label, payload] of foreignPayloads) {
      it(`foreign ${label} never executes (default + authored, opaque + JSX)`, { timeout: 90_000 }, async () => {
        for (const authored of [false, true]) {
          for (const [pathLabel, source] of [
            ["opaque", opaqueSource(payload)],
            ["rebuild", rebuildSource(payload)],
            ["rehost", rehostSource(payload)],
          ] as const) {
            const markup = sectionMarkup(source, 0, authored);
            await assertMarkupCannotExecute(markup, `${label}:${pathLabel}:${authored ? "authored" : "default"}`);
          }
        }
      });
    }

    const fosterPayloads: Array<[string, string]> = ["style", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"].map(
      (tag) => [
        `foster ${tag}`,
        `<math><mtext><table><mglyph><${tag}><img src=x onerror=window.__hits=1></${tag}>`,
      ],
    );

    for (const [label, payload] of fosterPayloads) {
      it(`${label} never executes (default + authored, opaque + JSX)`, { timeout: 90_000 }, async () => {
        for (const authored of [false, true]) {
          for (const [pathLabel, source] of [
            ["opaque", opaqueSource(payload)],
            ["rebuild", rebuildSource(payload)],
            ["rehost", rehostSource(payload)],
          ] as const) {
            const markup = sectionMarkup(source, 0, authored);
            await assertMarkupCannotExecute(markup, `${label}:${pathLabel}:${authored ? "authored" : "default"}`);
          }
        }
      });
    }

    it("head paths never execute foster-parented raw style/script in the layout", { timeout: 60_000 }, async () => {
      const sources = [
        `<!doctype html><html><head><title>t</title><style>.a{color:red}</style><math><mtext><table><mglyph><style><img src=x onerror=window.__hits=1></style></math><link rel="stylesheet" href="https://cdn.test/x.css"></head><body><main id="main"><section id="a">A</section><section id="b">B</section></main></body></html>`,
        `<!doctype html><html><head><title>t</title><style>.a{color:red}</style><math><mtext><table><mglyph><script>window.__hits=1</script></math><link rel="stylesheet" href="https://cdn.test/x.css"></head><body><main id="main"><section id="a">A</section><section id="b">B</section></main></body></html>`,
      ];
      for (const source of sources) {
        for (const authored of [false, true]) {
          const emitted = emitNext(splitBuild(source), "unused", "x", authored ? { authored: true } : undefined);
          const layoutMarkup = renderTsx(byPath(emitted.files)["app/layout.tsx"] ?? "");
          expect(layoutMarkup).not.toMatch(/\son[a-z]+\s*=/i);
          expect(layoutMarkup).not.toContain("__hits");
          const page = await browser!.newPage();
          try {
            await loadDocument(page, layoutMarkup);
            await page.waitForTimeout(200);
            expect(await hits(page)).toBeUndefined();
          } finally {
            await page.close();
          }
        }
      }
    });

    it("opaque dangerous URL schemes are dropped and clicks never execute", { timeout: 60_000 }, async () => {
      const payload = [
        `<a href="javascript:window.__hits=1" id="lnk">x</a>`,
        `<a href="vbscript:window.__hits=1" id="vlnk">v</a>`,
        `<a href="data:text/html,&lt;script&gt;window.__hits=1&lt;/script&gt;" id="dlnk">d</a>`,
        `<form action="javascript:window.__hits=1"><button id="btn" formaction="javascript:window.__hits=1">go</button></form>`,
        `<object data="data:text/html,&lt;script&gt;window.__hits=1&lt;/script&gt;"></object>`,
        `<video poster="javascript:window.__hits=1"></video>`,
        `<blockquote cite="javascript:window.__hits=1">q</blockquote>`,
        `<table background="javascript:window.__hits=1"><tr><td>x</td></tr></table>`,
        `<svg><a xlink:href="javascript:window.__hits=1" href="javascript:window.__hits=1" id="slnk"><text>s</text></a></svg>`,
        `<a href="https://example.test/ok" id="ok">ok</a>`,
      ].join("");
      const markup = sectionMarkup(opaqueSource(payload));
      expect(markup).not.toMatch(/javascript:|vbscript:|data:text\/html/i);
      expect(markup).not.toMatch(/\son[a-z]+\s*=/i);
      expect(markup).toContain('href="https://example.test/ok"');
      const page = await browser!.newPage();
      try {
        await load(page, markup);
        await page.evaluate(() => {
          for (const id of ["lnk", "vlnk", "dlnk", "slnk"]) {
            const el = document.getElementById(id) as (HTMLElement & { click?: () => void }) | null;
            if (typeof el?.click === "function") el.click();
            else el?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
          }
        });
        await page.waitForTimeout(200);
        expect(await hits(page)).toBeUndefined();
        expect(await page.getAttribute("#ok", "href")).toBe("https://example.test/ok");
      } finally {
        await page.close();
      }
    });
  });
}
