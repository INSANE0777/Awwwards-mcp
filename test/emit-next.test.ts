import { describe, expect, it } from "vitest";
import { htmlToJsx, emitNext } from "../src/emit-next.js";
import { parseRebuildSections, splitBuild } from "../src/build-project.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const FIXTURES = join(__dirname, "fixtures", "build-project");
const sample = () => readFileSync(join(FIXTURES, "sample.html"), "utf8");
const sample2 = () => readFileSync(join(FIXTURES, "sample2.html"), "utf8");
const sample3 = () => readFileSync(join(FIXTURES, "sample3.html"), "utf8");

const nextByName = (html: string, name = "Neu Omni 2") => emitNext(splitBuild(html), "unused", name).files;
const byPath = (files: Array<{ path: string; content: string }>) =>
  Object.fromEntries(files.map((f) => [f.path, f.content]));

// Generated TSX must parse, not merely contain the expected substring.
const transpileErrors = (source: string, fileName = "layout.tsx"): string[] => {
  const out = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext },
    fileName,
    reportDiagnostics: true,
  });
  return (out.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
};

// ---- htmlToJsx: kit jsx.test.ts ports (tricky-attr fidelity law) ----

describe("htmlToJsx: attr renames (kit ports)", () => {
  it("class → className", () => {
    expect(htmlToJsx('<div class="c-0">x</div>')).toBe('<div className="c-0">x</div>');
  });

  it("for → htmlFor", () => {
    expect(htmlToJsx('<label for="q">Q</label>')).toBe('<label htmlFor="q">Q</label>');
  });

  it("className passes through unchanged (no double conversion)", () => {
    expect(htmlToJsx('<div className="c-0">x</div>')).toBe('<div className="c-0">x</div>');
  });

  it("lowercase video attrs map to JSX names (playsinline → playsInline)", () => {
    expect(htmlToJsx('<video playsinline muted></video>')).toBe('<video playsInline muted></video>');
  });
});

describe("htmlToJsx: svg attr table (kit ports)", () => {
  it("camelCases the known dashed svg attrs, keeps xmlns, converts xlink:href", () => {
    const out = htmlToJsx(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><path d="M0 0" stroke-width="3" fill-rule="evenodd" stroke-linecap="round" xlink:href="#a" data-note="keep-me"/></svg>',
    );
    expect(out).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><path d="M0 0" strokeWidth="3" fillRule="evenodd" strokeLinecap="round" xlinkHref="#a" data-note="keep-me"/></svg>',
    );
  });

  it("unknown dashed attrs are left as-is", () => {
    expect(htmlToJsx('<circle my-attr="1"/>')).toBe('<circle my-attr="1"/>');
  });

  it("converts rebuild-generated media svg verbatim", () => {
    const out = htmlToJsx(
      '<svg width="100%" height="100%" viewBox="0 0 400 300" preserveAspectRatio="none" role="img" aria-label="Your image 1"><rect width="400" height="300" fill="#f3f3f3"/><rect x="160" y="100" width="80" height="60" rx="6" fill="none" stroke="#9a9a9a" stroke-width="3"/><circle cx="182" cy="118" r="7" fill="#9a9a9a"/><path d="M164 152 L192 124 L206 138 L218 128 L236 152 Z" fill="#9a9a9a"/><text x="200" y="200" text-anchor="middle" fill="#666" font-family="sans-serif" font-size="22">Your image 1</text></svg>',
    );
    expect(out).toContain('strokeWidth="3"');
    expect(out).toContain('textAnchor="middle"');
    expect(out).toContain('fontFamily="sans-serif"');
    expect(out).toContain('fontSize="22"');
    expect(out).toContain('aria-label="Your image 1"');
  });
});

describe("htmlToJsx: void tags (kit ports)", () => {
  it("self-closes void tags and converts attrs inside them", () => {
    expect(htmlToJsx('<img src="a.png" class="c-1">')).toBe('<img src="a.png" className="c-1"/>');
    expect(htmlToJsx("line one<br>line two<hr>end")).toBe("line one<br/>line two<hr/>end");
  });

  it("drops a void tag's paired close tag (rebuild emits </br> for captured <br>)", () => {
    expect(htmlToJsx('<h3><br class="c-1"></br>after</h3>')).toBe('<h3><br className="c-1"/>after</h3>');
  });

  it("already self-closed void tags stay stable", () => {
    expect(htmlToJsx('<img src="a.png"/>')).toBe('<img src="a.png"/>');
  });
});

describe("htmlToJsx: style attr (kit ports)", () => {
  it("converts style to an object literal, values as strings, quoted camelCase keys", () => {
    expect(
      htmlToJsx('<div class="c-2" style="aspect-ratio: 400/300; border: 1px dashed #999; background: #f3f3f3;">x</div>'),
    ).toBe('<div className="c-2" style={{ "aspectRatio": "400/300", "border": "1px dashed #999", "background": "#f3f3f3" }}>x</div>');
  });

  it("quotes every key (custom properties too) and casts the style object to React.CSSProperties", () => {
    expect(htmlToJsx('<div style="--x: 9%; --y: calc(100% - 2px); color: red">x</div>')).toBe(
      '<div style={{ "--x": "9%", "--y": "calc(100% - 2px)", "color": "red" } as React.CSSProperties}>x</div>',
    );
    expect(htmlToJsx('<div style="color: red">x</div>')).not.toContain("as React.CSSProperties");
  });

  it("drops keys that are not plain CSS property names (no computed keys in JSX)", () => {
    const jsx = htmlToJsx(`<div style="[globalThis.__pwned=31337]: 1; *zoom: 1; {color: red}; -: 2; 'foo bar: 1'; color: blue">x</div>`);
    expect(jsx).toBe('<div style={{ "color": "blue" }}>x</div>');
    for (const bad of ["globalThis", "__pwned", "*zoom", "{color", "'foo bar", "-:"]) {
      expect(jsx).not.toContain(bad);
    }
  });

  it("maps head-tag attributes React types as camelCase strings", () => {
    expect(htmlToJsx('<meta charset="utf-8">')).toContain('charSet="utf-8"');
    expect(htmlToJsx('<link rel="preconnect" crossorigin>')).toContain('crossOrigin="anonymous"');
    expect(htmlToJsx('<script nomodule fetchpriority="high"></script>')).toContain("noModule");
    expect(htmlToJsx('<script nomodule fetchpriority="high"></script>')).toContain('fetchPriority="high"');
    expect(htmlToJsx('<link rel="alternate" hreflang="en">')).toContain('hrefLang="en"');
    expect(htmlToJsx('<meta itemprop="name" itemscope itemtype="https://schema.org/Thing">')).toContain('itemProp="name"');
    expect(htmlToJsx('<meta itemprop="name" itemscope itemtype="https://schema.org/Thing">')).toContain("itemScope");
    expect(htmlToJsx('<meta itemprop="name" itemscope itemtype="https://schema.org/Thing">')).toContain('itemType="https://schema.org/Thing"');
  });

  it("uses the first colon only (url values with colons survive)", () => {
    expect(htmlToJsx('<span style="color: red"></span>')).toBe('<span style={{ "color": "red" }}></span>');
  });

  it("strips !important suffixes from style values", () => {
    expect(htmlToJsx('<svg style="visibility: visible !important; opacity: 1 !important; transform: translate(0px, 0px)">')).toBe(
      '<svg style={{ "visibility": "visible", "opacity": "1", "transform": "translate(0px, 0px)" }}>',
    );
  });

  it("-ms- vendor prefix maps to lowercase ms (React types: msTransform)", () => {
    expect(htmlToJsx('<div style="-ms-transform: none; -webkit-transform: none"></div>')).toContain(
      '"msTransform": "none", "WebkitTransform": "none"',
    );
  });
});

describe("htmlToJsx: captured-svg JSX legality (kit ports)", () => {
  it("lowercased svg tags from HTML parsing remap to camelCase JSX elements", () => {
    const out = htmlToJsx('<svg><defs><clippath id="a"><rect width="1" height="1"/></clippath><lineargradient id="b"/></defs></svg>');
    expect(out).toContain("<clipPath");
    expect(out).toContain("</clipPath>");
    expect(out).toContain("<linearGradient");
    expect(out).not.toContain("<clippath");
  });

  it("namespaced attrs (xmlns:*, xml:*) are dropped, xlink:href becomes xlinkHref", () => {
    const out = htmlToJsx(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xml:space="preserve"><image xlink:href="#p"/></svg>',
    );
    expect(out).not.toContain("xmlns:xlink");
    expect(out).not.toContain("xml:space");
    expect(out).toContain('xlinkHref="#p"');
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
  });
});

describe("htmlToJsx: comments, entities, determinism (kit ports)", () => {
  it("strips HTML comments", () => {
    expect(htmlToJsx("a<!-- hidden note -->b<!-- fonts auto-linked -->")).toBe("ab");
  });

  it("preserves html entities as-is", () => {
    expect(htmlToJsx("<p>Tom &amp; Jerry &lt;3 &copy; 2026</p>")).toBe("<p>Tom &amp; Jerry &lt;3 &copy; 2026</p>");
  });

  it("is deterministic — same input, byte-equal output", () => {
    const html = '<section class="c-0" data-slot="text-1"><svg viewBox="0 0 1 1" stroke-width="1"/><img style="aspect-ratio: 4/3;"></section>';
    expect(htmlToJsx(html)).toBe(htmlToJsx(html));
    expect(htmlToJsx(html)).toBe(
      '<section className="c-0" data-slot="text-1"><svg viewBox="0 0 1 1" strokeWidth="1"/><img style={{ "aspectRatio": "4/3" }}/></section>',
    );
  });
});

describe("htmlToJsx: text-brace escaping (port add-on — the next-side twin of the astro set:html guard)", () => {
  it("escapes braces in text nodes as JSX-safe entities", () => {
    expect(htmlToJsx("<p>Price: {from} 99</p>")).toBe("<p>Price: &#123;from&#125; 99</p>");
  });

  it("attribute values keep verbatim braces (they are string literals in JSX)", () => {
    expect(htmlToJsx('<div data-json=\'{"a":1}\'>x</div>')).toBe('<div data-json=\'{"a":1}\'>x</div>');
  });

  it("strips CSS comments before splitting declarations", () => {
    expect(htmlToJsx('<div style="color: /* note */ red; /* a;b */ background: url(a/*x*/b)">x</div>')).toBe(
      '<div style={{ "color": "red", "background": "url(ab)" }}>x</div>',
    );
    // A comment inside a quoted value is data, not a comment.
    expect(htmlToJsx('<div style="content: \'/* keep */\'; color: red">x</div>')).toBe(
      '<div style={{ "content": "\'/* keep */\'", "color": "red" }}>x</div>',
    );
  });

  it("keeps Unicode custom-property names (quoted keys stay safe)", () => {
    expect(htmlToJsx('<div style="--色: red; color: var(--色)">x</div>')).toBe(
      '<div style={{ "--色": "red", "color": "var(--色)" } as React.CSSProperties}>x</div>',
    );
    expect(htmlToJsx('<div style="--主色-2: rgb(1, 2, 3)">x</div>')).toBe(
      '<div style={{ "--主色-2": "rgb(1, 2, 3)" } as React.CSSProperties}>x</div>',
    );
    // A name that is not a custom property or a plain property is still dropped.
    expect(htmlToJsx('<div style="--: 1; --a b: 2; color: blue">x</div>')).toBe('<div style={{ "color": "blue" }}>x</div>');
  });

  it("a Unicode custom property reaches the layout and transpiles", () => {
    const html = `<!doctype html><html lang="zh" style="--色: red; --主色: rgb(1, 2, 3)"><head><title>x</title></head><body style="color: var(--色)"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain('"--色": "red", "--主色": "rgb(1, 2, 3)"');
    expect(text).toContain('"color": "var(--色)"');
    expect(transpileErrors(text)).toEqual([]);
  });

  it("attribute names that are not JSX identifiers pass through a quoted spread", () => {
    expect(htmlToJsx('<div data-foo.bar="ok" data-a:b="1" data-plain="2">x</div>')).toBe(
      '<div {...{"data-foo.bar": "ok"}} {...{"data-a:b": "1"}} data-plain="2">x</div>',
    );
    // Bare (valueless) exotic names are "" in the DOM, never `true`.
    expect(htmlToJsx('<div data-x.y>x</div>')).toBe('<div {...{"data-x.y": ""}}>x</div>');
    expect(htmlToJsx('<div data-e.z="">x</div>')).toBe('<div {...{"data-e.z": ""}}>x</div>');
    expect(transpileErrors(`const a = ${htmlToJsx('<div data-foo.bar="ok">x</div>')};`)).toEqual([]);
  });

  it("spread values are JS literals decoded like a browser attribute", () => {
    const jsx = htmlToJsx(
      '<div data-a.b="a&amp;b" data-c.d="C:\\new" data-e.f="one&#10;two" data-g.h="&copy;" data-i.j="&nbsp;" data-k.l="&Amp;" data-m.n="&#x80;">x</div>',
    );
    // A JSX string would decode entities itself; the JS literal must be decoded
    // here instead, and must not turn \n into a newline or break across lines.
    expect(jsx).toBe(
      '<div {...{"data-a.b": "a&b"}} {...{"data-c.d": "C:\\\\new"}} {...{"data-e.f": "one\\ntwo"}} ' +
        `{...{"data-g.h": "©"}} {...{"data-i.j": "\u00a0"}} {...{"data-k.l": "&Amp;"}} {...{"data-m.n": "€"}}>x</div>`,
    );
    expect(transpileErrors(`const a = ${jsx};`)).toEqual([]);
  });

  it("a document attribute with entities, a backslash and a newline spreads as data", () => {
    const html = `<!doctype html><html lang="en" data-a.b="x&amp;y" data-c.d="C:\\new" data-cy.x="&copy;" data-cs.x="&Amp;" data-win.x="&#x80;"><head><title>x</title></head><body><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain('{...{"data-a.b": "x&y"}}');
    expect(text).toContain('{...{"data-c.d": "C:\\\\new"}}');
    expect(text).toContain('{...{"data-cy.x": "©"}}');
    expect(text).toContain('{...{"data-cs.x": "&Amp;"}}');
    expect(text).toContain('{...{"data-win.x": "€"}}');
    expect(text).not.toContain("&amp;");
    expect(transpileErrors(text)).toEqual([]);
  });

  it("a dotted data attribute on the document reaches the layout as a quoted spread", () => {
    const html = `<!doctype html><html lang="en" data-foo.bar="ok"><head><title>x</title></head><body class="real" data-x:y="1"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain('{...{"data-foo.bar": "ok"}}');
    expect(text).toContain('{...{"data-x:y": "1"}}');
    expect(transpileErrors(text)).toEqual([]);
  });

  it("keeps repeated and edge spaces inside quoted values, normalizes only separators", () => {
    expect(htmlToJsx('<div data-m.text="one  two" data-p.x=" pad " class="a  b">x</div>')).toBe(
      '<div {...{"data-m.text": "one  two"}} {...{"data-p.x": " pad "}} className="a  b">x</div>',
    );
    // Attribute separators (and a dropped attribute) still collapse to one space.
    expect(htmlToJsx('<div    class="a"    xmlns:foo="x"   id="b">x</div>')).toBe('<div className="a" id="b">x</div>');
  });

  it("a > inside a quoted value does not end the tag", () => {
    expect(htmlToJsx('<div data-gt.text="a>b" class="c" id="d">x</div>')).toBe(
      '<div {...{"data-gt.text": "a>b"}} className="c" id="d">x</div>',
    );
    expect(htmlToJsx('<div title="a>b" class="c">x</div>')).toBe('<div title="a>b" className="c">x</div>');
    expect(htmlToJsx('<img alt="1>0" src="x.png"/>')).toBe('<img alt="1>0" src="x.png"/>');
    // A literal `<` that is not a tag renders as an entity (TSX rejects raw `<`).
    expect(htmlToJsx('<p>a < b</p>')).toBe('<p>a &lt; b</p>');
  });

  it("ordinary attributes decode entities with HTML rules, not JSX rules", () => {
    // JSX turns &#128; into U+0080; a browser (and Vite/Astro) give €.
    expect(htmlToJsx('<div aria-label="Price &#128;5">x</div>')).toBe('<div aria-label={"Price €5"}>x</div>');
    expect(htmlToJsx('<div aria-label="a &amp; b &copy;">x</div>')).toBe('<div aria-label={"a & b ©"}>x</div>');
    // Unchanged by the HTML decoder: keep the bare literal shape.
    expect(htmlToJsx('<div aria-label="&Amp;">x</div>')).toBe('<div aria-label="&Amp;">x</div>');
    expect(htmlToJsx('<div data-u="a&display=swap">x</div>')).toBe('<div data-u="a&display=swap">x</div>');
    expect(htmlToJsx('<div aria-label="plain">x</div>')).toBe('<div aria-label="plain">x</div>');
  });

  it("restores CR document attributes with one inline script, only when needed", () => {
    const withCr = `<!doctype html><html lang="en" data-cr.x="a&#13;b" data-crlt.x="x&#13;&lt;/script&gt;"><head><title>x</title></head><body class="real" data-bcr.y="c&#13;d"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(withCr))["app/layout.tsx"] ?? "";
    // <html> CR restores first in head, <body> CR as the first body child.
    expect(text).toContain('<head><script dangerouslySetInnerHTML={{ __html: "(()=>{const e=document.documentElement');
    expect(text).toContain("const e=document.body");
    expect(text).toContain('\\"data-cr.x\\":\\"a\\\\rb\\"');
    expect(text).toContain('\\"data-bcr.y\\":\\"c\\\\rd\\"');
    // `<` is escaped in the payload, so a value can never close the script.
    const payloads = [...text.matchAll(/__html: ("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]!) as string);
    expect(payloads).toHaveLength(2);
    for (const js of payloads) {
      expect(js).not.toContain("<");
      expect(js).toContain("\\r"); // JSON-style CR escape, not a raw CR/LF
    }
    expect(transpileErrors(text)).toEqual([]);

    // A document without CR keeps the plain layout.
    const plain = `<!doctype html><html lang="en" data-x.y="1"><head><title>x</title></head><body class="real"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const plainText = byPath(nextByName(plain))["app/layout.tsx"] ?? "";
    expect(plainText).not.toContain("setAttribute");
    expect(plainText).not.toContain("dangerouslySetInnerHTML");
  });

  it("literal CR/CRLF is newline-normalized before decoding; only entities make CR", () => {
    const CR = "\r";
    // Ordinary and dotted attributes with real CR and CRLF bytes.
    expect(htmlToJsx(`<div title="a${CR}b${CR}\nc" data-x.y="d${CR}e">x</div>`)).toBe(
      '<div title={"a\\nb\\nc"} {...{"data-x.y": "d\\ne"}}>x</div>',
    );
    // A character reference decodes *after* normalization, so it keeps U+000D.
    expect(htmlToJsx('<div title="a&#13;b" data-x.y="c&#13;d">x</div>')).toBe(
      '<div title={"a\\rb"} {...{"data-x.y": "c\\rd"}}>x</div>',
    );
    expect(htmlToJsx('<div title="a&#xD;b">x</div>')).toBe('<div title={"a\\rb"}>x</div>');
  });

  it("restores a CR document attribute only from an entity, never from literal CR", () => {
    const CR = "\r";
    const doc = (htmlAttrs: string) =>
      `<!doctype html><html lang="en" ${htmlAttrs}><head><title>x</title></head><body class="real"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const literal = byPath(nextByName(doc(`data-lit.x="a${CR}b${CR}\nc" data-ent.y="e&#13;f"`)))["app/layout.tsx"] ?? "";
    // The literal CR is data only as LF, so it must not reach the restore map.
    const payloads = [...literal.matchAll(/__html: ("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]!) as string);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toContain('"data-ent.y"');
    expect(payloads[0]).not.toContain("data-lit.x");
    expect(literal).toContain('{...{"data-lit.x": "a\\nb\\nc"}}');
    // Nothing at all when every CR was literal.
    const onlyLiteral = byPath(nextByName(doc(`data-lit.x="a${CR}b"`)))["app/layout.tsx"] ?? "";
    expect(onlyLiteral).not.toContain("dangerouslySetInnerHTML");
    expect(onlyLiteral).toContain('{...{"data-lit.x": "a\\nb"}}');
  });

  it("decodes named references in styles before splitting declarations", () => {
    // Document and section styles go through the same converter.
    const html = `<!doctype html><html lang="en" style="content: '&copy;'"><head><title>x</title></head><body class="real" style="font-family: '&nbsp;Sans'; --amp: '&Amp;'"><section class="c-1" style="content: 'A;&copy;B'; color: red"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain(`"content": "'©'"`);
    expect(text).toContain(`"fontFamily": "'${"\u00a0"}Sans'"`);
    expect(text).toContain(`"--amp": "'&Amp;'"`);
    expect(transpileErrors(text)).toEqual([]);

    const section = emitNext(splitBuild(html), "unused", "x").files.find((f) => f.content.includes("<section"));
    // `;` inside the now-decoded quoted value does not split the declaration.
    expect(section?.content).toContain(`"content": "'A;©B'"`);
    expect(section?.content).toContain('"color": "red"');
  });

  it("still drops executable styles that hide behind a named reference", () => {
    const html = `<!doctype html><html lang="en" style="background: url(javascript&colon;alert(1))"><head><title>x</title></head><body class="real"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).not.toContain("javascript");
    expect(text).toContain('<html lang="en">');
  });

  it("braces inside style object values survive (quoted JS strings there)", () => {
    const out = htmlToJsx('<span style="content: \'{ok}\'; color: red">y</span>');
    expect(out).toContain('"content": "\'{ok}\'"');
    expect(out).not.toContain("&#123;'ok}");
  });
});

// ---- emitNext tree ----

describe("emitNext", () => {
  const files = nextByName(sample());
  const f = byPath(files);

  it("file tree is exactly the next scaffold set", () => {
    expect(files.map((x) => x.path).sort()).toEqual(
      [
        "package.json",
        "next.config.mjs",
        "tsconfig.json",
        "app/layout.tsx",
        "app/globals.css",
        "app/page.tsx",
        "components/Section01.tsx",
        "components/Section02.tsx",
        "components/Section03.tsx",
        "hooks/usePageMotion.ts",
        "hooks/useSectionMotion.ts",
        "motion.manifest.json",
      ].sort(),
    );
  });

  it("package.json: next/react, gsap only when cdns; type deps because tsx ships", () => {
    const pkg = JSON.parse(f["package.json"] ?? "{}") as {
      name: string;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.name).toBe("neu-omni-2");
    expect(pkg.scripts.build).toBe("next build");
    expect(pkg.dependencies.next).toBe("^15");
    expect(pkg.dependencies.react).toBe("^19");
    expect(pkg.dependencies["react-dom"]).toBe("^19");
    expect(pkg.dependencies.gsap).toBe("^3");
    expect(pkg.devDependencies.typescript).toBeDefined();
    expect(JSON.parse(f["tsconfig.json"] ?? "{}")).toMatchObject({ compilerOptions: { jsx: "preserve" } });
  });

  it("layout: metadata title, globals import, font link self-closed", () => {
    const layout = f["app/layout.tsx"] ?? "";
    expect(layout).toContain('import "./globals.css";');
    expect(layout).toContain('title: "Neu Omni 2"');
    expect(layout).toContain('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Demo+Local&display=swap" />');
    expect(layout).not.toContain("/ />"); // M1: already self-closed links stay single-slash
  });

  it("page: SectionNN composition, use client when inlineJs exists, no page-level effect when all blocks attribute", () => {
    const page = f["app/page.tsx"] ?? "";
    expect(page.startsWith('"use client";')).toBe(true);
    expect(page).toContain('import Section01 from "../components/Section01";');
    expect(page).toContain("<Section01 />");
    expect(page).toContain("<Section02 />");
    expect(page).toContain("<Section03 />");
    expect(page).toContain("<main>");
    expect(page).not.toContain("useEffect");
    expect(page).not.toContain("from \"gsap\"");
  });

  it("globals.css: tokens + shared + section buckets, urls re-based to /assets/", () => {
    const css = f["app/globals.css"] ?? "";
    expect(css).toContain("--c-1: rgb(20, 20, 20);");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain(".c-12 { display: grid; }");
    expect(css).toContain('url("/assets/hero-b.png")');
    expect(css).not.toContain('url("./assets/');
  });

  it("wired sections: use client + useEffect + gsap.context + revert, blocks whole (incl. ; args)", () => {
    const s2 = f["components/Section02.tsx"] ?? "";
    expect(s2).toContain('"use client";');
    expect(s2).toContain('import gsap from "gsap";');
    expect(s2).toContain('import { ScrollTrigger } from "gsap/ScrollTrigger";');
    expect(s2).toContain("const ctx = gsap.context(() => {");
    expect(s2).toContain('if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;');
    expect(s2).toContain('.from(".c-13", { opacity: 0, y: 40 });');
    expect(s2).toContain("return () => ctx.revert();");
    const s3 = f["components/Section03.tsx"] ?? "";
    expect(s3).toContain("end: \"function(){ return getMax(); }\"");
    expect(s3).toContain("onStart: () => { void 0; }");
  });

  it("jsx conversion fidelity in components: className, style object, svg attrs; comments stripped", () => {
    const s1 = f["components/Section01.tsx"] ?? "";
    expect(s1).toContain('<div className="c-2">Crafted digital work</div>');
    const s2 = f["components/Section02.tsx"] ?? "";
    expect(s2).toContain('<img className="c-14" src="./assets/hero-a.png" alt="" style={{ "aspectRatio": "4/3" }}/>');
    // markup ships converted — raw class=/style= never survives into tsx
    expect(s2).not.toContain('class="');
    const s3 = f["components/Section03.tsx"] ?? "";
    expect(s3).toContain('<div className="c-24">Pricing</div>');
  });

  it("plain section stays a server component; text braces are entity-escaped in tsx", () => {
    const braces = `<!doctype html><html><body>
<section class="c-1"><p class="c-2">Price: {from} 99</p></section>
</body></html>`;
    const f2 = byPath(nextByName(braces));
    const s1 = f2["components/Section01.tsx"] ?? "";
    expect(s1).not.toContain('"use client"');
    expect(s1).not.toContain("useEffect");
    expect(s1).not.toContain("{from}");
    expect(s1).toContain("&#123;from&#125;");
  });

  it("generic html: loose inline script ships once as raw body-end SSR HTML", () => {
    const generic = `<!doctype html>
<html><head><style>.hero { color: red; }</style></head>
<body>
<header class="hero"><h1>Hey</h1></header>
<script>document.querySelectorAll("h1").forEach(() => {});</script>
</body></html>`;
    const f3 = byPath(nextByName(generic));
    const page = f3["app/page.tsx"] ?? "";
    const layout = f3["app/layout.tsx"] ?? "";
    expect(page).not.toContain('"use client"');
    expect(page).not.toContain("useEffect");
    expect(page).not.toContain("querySelectorAll");
    expect(layout).toContain("dangerouslySetInnerHTML");
    expect(layout).toContain("querySelectorAll(\\\"h1\\\")");
    expect(JSON.stringify(f3).split("querySelectorAll").length - 1).toBe(1);
  });

  it("blocks without any gsap cdn are recorded, never wired (kit reconcile law)", () => {
    const noCdn = `<!doctype html><html><body>
<section class="c-1"><div class="c-2">x</div></section>
<script>
// captured anim: .c-2 | props: opacity
gsap.timeline({ scrollTrigger: { trigger: ".c-2", start: "top 80%" } })
  .from(".c-2", { opacity: 0 });
</script>
</body></html>`;
    const f4 = byPath(nextByName(noCdn));
    const s1 = f4["components/Section01.tsx"] ?? "";
    expect(s1).not.toContain('"use client"');
    expect(s1).not.toContain('from "gsap"');
    expect(s1).toContain("1 captured timeline — no gsap CDN tag in the source; wire manually.");
  });

  it("unattributable rebuild blocks run in a page-level gsap effect, never dropped", () => {
    const orphan = `<!doctype html><html><head>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/ScrollTrigger.min.js"></script>
</head><body>
<section class="c-5"><div class="c-6">x</div></section>
<script>
// captured anim: .c-999 animates as a unit
gsap.timeline({ scrollTrigger: { trigger: ".c-999", start: "top 85%" } })
  .from(".c-999", { opacity: 0 });
</script>
</body></html>`;
    const f5 = byPath(nextByName(orphan));
    const page = f5["app/page.tsx"] ?? "";
    expect(page).toContain('import gsap from "gsap";');
    expect(page).toContain("gsap.registerPlugin(ScrollTrigger);");
    expect(page).toContain(".from(\".c-999\", { opacity: 0 });");
    expect(f5["components/Section01.tsx"]).not.toContain("useEffect");
  });

  it("rehost shape: local css/js carried as public paths; section + loose scripts run once in place", () => {
    const files = nextByName(sample2());
    const f = byPath(files);
    const layout = f["app/layout.tsx"] ?? "";
    const s1 = f["components/Section01.tsx"] ?? "";
    const page = f["app/page.tsx"] ?? "";
    expect(layout).toContain('<link rel="stylesheet" href="/assets/site.css" />');
    expect(layout).not.toContain("/ />"); // M1: self-closed input must not double-slash
    expect(layout).toContain('<script src="https://cdn.example.test/lenis.min.js"></script>');
    expect(layout).toContain('<script src="https://unpkg.com/split-type"></script>');
    expect(layout).toContain('<script src="/assets/site.js" defer></script>');
    expect(layout).toContain("__tailRuns");
    expect(s1).toContain("dangerouslySetInnerHTML");
    expect(s1).toContain("__heroRuns");
    expect(s1).toContain(".hero > p");
    expect(page).not.toContain("__heroRuns");
    expect(files.map((x) => x.path)).not.toContain("components/SiteScripts.tsx");
    expect(JSON.stringify(files).split("__heroRuns").length - 1).toBe(1);
  });

  it("root-relative rehost: public paths + strict vendor order, head bootstrap kept", () => {
    const files = nextByName(sample3());
    const f = byPath(files);
    const layout = f["app/layout.tsx"] ?? "";
    expect(layout).toContain('<link rel="stylesheet" href="/styles.css" />');
    const [css, head, gsap, st, app] = ['href="/styles.css"', '<script src="/vendor/head.js">', '<script src="/vendor/gsap.min.js">', '<script src="/vendor/ScrollTrigger.min.js">', '<script src="/app.js">'].map((n) => layout.indexOf(n));
    expect(css).toBeGreaterThan(-1);
    expect(head).toBeGreaterThan(css);
    expect(gsap).toBeGreaterThan(head);
    expect(st).toBeGreaterThan(gsap);
    expect(app).toBeGreaterThan(st);
    expect(layout).toContain("prefers-reduced-motion");
    expect(f["components/Section01.tsx"]).toContain('<div className="stage" id="stage" dangerouslySetInnerHTML');
    expect(f["components/Section02.tsx"]).toContain('<div className="scroll-space" id="space" dangerouslySetInnerHTML');
  });

  it("determinism: two runs are byte-equal", () => {
    expect(JSON.stringify(nextByName(sample()))).toBe(JSON.stringify(nextByName(sample())));
  });

  it("fixture sections survive conversion verbatim-in-spirit (start/close tags kept, converted)", () => {
    const sections = parseRebuildSections(sample()).sections ?? [];
    const s1 = f["components/Section01.tsx"] ?? "";
    expect(s1).toContain('<section className="c-0">');
    expect(s1).toContain("</section>");
    // original inner whitespace preserved, indentBody lifts every line but the
    // first by one level (kit nextSection's return-( shape)
    expect(s1).toContain('        <div className="c-1">' + "\n" + '          <div className="c-2">Crafted digital work</div>');
    expect(s1).not.toContain('class="');
    expect(sections.map((s) => s.className)).toEqual(["c-0", "c-12", "c-23"]);
  });
});

describe("emitNext: document attributes (M3)", () => {
  const themed = `<!doctype html>
<html lang='ar' dir='rtl' class="theme-night" data-theme="night" style="--ink: 1px">
<head><title>x</title></head>
<body dir="rtl" class="page" data-page="home" aria-label="Home page">
<section class="c-1"><p class="c-2">x</p></section>
</body></html>`;

  it("layout html/body carry converted document props and the JSX still parses", () => {
    const text = byPath(nextByName(themed))["app/layout.tsx"] ?? "";
    expect(text).toContain(
      '<html lang="ar" dir="rtl" className="theme-night" data-theme="night" style={{ "--ink": "1px" } as React.CSSProperties}>',
    );    expect(text).toContain('<body dir="rtl" className="page" data-page="home" aria-label="Home page">');
    const transpiled = ts.transpileModule(text, {
      compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext },
      fileName: "layout.tsx",
      reportDiagnostics: true,
    });
    const diagnostics = (transpiled.diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(diagnostics).toEqual([]);
  });

  it("input without document attributes keeps the en fallback and a bare body", () => {
    const bare = `<!doctype html><html><body><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(bare))["app/layout.tsx"] ?? "";
    expect(text).toContain('<html lang="en">');
    expect(text).toContain("<body>");
  });

  it("inline styles with quotes, entities and semicolons stay valid JSX with their real values", () => {
    // Raw quotes inside a single-quoted attribute, escaped quotes in a
    // double-quoted one, and `;`s that live inside a quoted CSS value.
    const html = `<!doctype html>
<html lang='ar' style='background-image: url("hero.png"); font-family: "My Font"'>
<head><title>x</title></head>
<body style="background: url(&quot;hero.png&quot;); --label: &quot;A;B&quot;">
<section class="c-1"><p class="c-2">x</p></section>
</body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain('"backgroundImage": "url(\\"hero.png\\")"');
    expect(text).toContain('"fontFamily": "\\"My Font\\""');
    expect(text).toContain('"background": "url(\\"hero.png\\")"');
    expect(text).toContain('"--label": "\\"A;B\\""');
    expect(text).toContain("as React.CSSProperties");
    expect(transpileErrors(text)).toEqual([]);

    // A `;` inside url("…") must not split the declaration either.
    const url = `<!doctype html><html lang="en" style='background-image: url("hero;art.png"); color: red'><head><title>x</title></head><body><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const urlLayout = byPath(nextByName(url))["app/layout.tsx"] ?? "";
    expect(urlLayout).toContain('"backgroundImage": "url(\\"hero;art.png\\")"');
    expect(urlLayout).toContain('"color": "red"');
    expect(transpileErrors(urlLayout)).toEqual([]);
  });

  it("a computed or invalid declaration name never becomes an executable object key", () => {
    const html = `<!doctype html><html lang="en" style="[globalThis.__pwned=31337]: 1; *zoom: 1; {color:red}; -:2; 'foo bar:1'; color: blue"><head><title>x</title></head><body><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain('style={{ "color": "blue" }}');
    for (const bad of ["globalThis", "__pwned", "*zoom", "{color", "'foo bar", "-:"]) {
      expect(text).not.toContain(bad);
    }
    expect(transpileErrors(text)).toEqual([]);
  });

  it("a style fragment that is not a declaration never emits invalid JSX", () => {
    const html = `<!doctype html><html lang="en" style="color: red; not-a-declaration; background: blue"><head><title>x</title></head><body><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const text = byPath(nextByName(html))["app/layout.tsx"] ?? "";
    expect(text).toContain('"color": "red"');
    expect(text).toContain('"background": "blue"');
    expect(text).not.toContain("not-a-declaration");
    expect(transpileErrors(text)).toEqual([]);

    // Entirely unparseable: no empty style object is emitted at all.
    const junk = `<!doctype html><html lang="en" style="expression(alert(1))"><head><title>x</title></head><body style="nonsense"><section class="c-1"><p class="c-2">x</p></section></body></html>`;
    const junkText = byPath(nextByName(junk))["app/layout.tsx"] ?? "";
    expect(junkText).toContain('<html lang="en">');
    expect(junkText).toContain("<body>");
    expect(junkText).not.toContain("style={{");
  });
});

describe("htmlToJsx hardening: unquoted/case/handlers/whitespace", () => {
  it("converts unquoted attribute values into valid JSX strings", () => {
    expect(htmlToJsx("<div class=hero id=main data-x=1 hidden>x</div>")).toBe(
      '<div className="hero" id="main" data-x="1" hidden>x</div>',
    );
    expect(htmlToJsx("<div style=color:red>x</div>")).toBe('<div style={{ "color": "red" }}>x</div>');
    expect(htmlToJsx("<div title=a&amp;b>x</div>")).toBe('<div title={"a&b"}>x</div>');
    expect(transpileErrors(`const a = <div>${htmlToJsx("<div class=hero id=main>x</div>")}</div>;`)).toEqual([]);
  });

  it("normalizes uppercase and mixed-case attributes and tags", () => {
    expect(htmlToJsx('<DIV CLASS="hero" ID="main" DATA-X="1">x</DIV>')).toBe(
      '<div className="hero" id="main" data-x="1">x</div>',
    );
    expect(htmlToJsx('<DiV class="hero">x</dIv>')).toBe('<div className="hero">x</div>');
    expect(htmlToJsx("<MyTag>y</MyTag>")).toBe("<mytag>y</mytag>");
    const media = htmlToJsx('<IMG SRCSET="a.png 1x, b.png 2x" POSTER="p.jpg">');
    expect(media).toContain('srcSet="a.png 1x, b.png 2x"');
    expect(media).toContain('poster="p.jpg"');
    const svg = htmlToJsx('<svg VIEWBOX="0 0 1 1" PRESERVEASPECTRATIO="none"><clipPath id="c"><DiV>z</DiV></clipPath></svg>');
    expect(svg).toContain('viewBox="0 0 1 1"');
    expect(svg).toContain('preserveAspectRatio="none"');
    expect(svg).toContain("<clipPath");
    expect(svg).toContain("<div>z</div>");
    expect(transpileErrors(`const a = <div>${htmlToJsx("<DiV>x</DiV><MyTag>y</MyTag>")}</div>;`, "x.tsx")).toEqual([]);

    const emitted = emitNext(
      splitBuild(`<!doctype html><html><body><section class="c-0"><DiV class="c-1">x</DiV><MyTag>y</MyTag></section></body></html>`),
      "unused",
      "x",
    );
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain('<div className="c-1">x</div>');
    expect(s1).toContain("<mytag>y</mytag>");
    expect(s1).not.toContain("DiV");
    expect(s1).not.toContain("MyTag");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("escapes literal < in text so generated TSX parses", () => {
    expect(htmlToJsx("<p>1 < 2</p>")).toBe("<p>1 &lt; 2</p>");
    expect(transpileErrors(`const a = ${htmlToJsx("<p>1 < 2</p>")};`, "x.tsx")).toEqual([]);
    const emitted = emitNext(
      splitBuild(`<!doctype html><html><body><section class="c-0"><p>1 < 2</p></section></body></html>`),
      "unused",
      "x",
    );
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain("<p>1 &lt; 2</p>");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("drops inline on* handlers from converted markup", () => {
    expect(htmlToJsx('<button onClick="alert(1)" onMouseOver="x" class="go">Go</button>')).toBe(
      '<button className="go">Go</button>',
    );
  });

  it("preserves whitespace in pre/textarea and white-space:pre text", () => {
    const pre = htmlToJsx("<pre>  a\n    b</pre>");
    expect(pre).toBe('<pre>{"  a\\n    b"}</pre>');
    // HTML's parser drops one leading LF after <pre>; match that.
    expect(htmlToJsx("<pre>\n  a\n</pre>")).toBe('<pre>{"  a\\n"}</pre>');
    const area = htmlToJsx("<textarea>a < b\n  c &amp; d</textarea>");
    expect(area).toBe('<textarea>{"a < b\\n  c & d"}</textarea>');
    const styled = htmlToJsx('<div style="white-space: pre-wrap">a\n b</div>');
    expect(styled).toBe('<div style={{ "whiteSpace": "pre-wrap" }}>{"a\\n b"}</div>');
    expect(transpileErrors(`const a = <div>${pre}${area}${styled}</div>;`, "x.tsx")).toEqual([]);
  });
});

describe("emitNext: section JSX hardening", () => {
  it("drops inline handlers with a warning and keeps pre/textarea whitespace through emit", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><button onclick="window.__pwned=1" CLASS="go">Go</button><pre>  a
    b</pre><textarea>  t
  u</textarea></section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain('<button className="go">Go</button>');
    expect(s1).toContain('<pre>{"  a\\n    b"}</pre>');
    expect(s1).toContain('<textarea>{"  t\\n  u"}</textarea>');
    expect(s1).not.toContain("onclick");
    expect(s1).not.toContain("__pwned");
    expect(emitted.warnings.some((w) => w.includes("dropped inline event handler") && w.includes("onclick"))).toBe(true);
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("converts srcSet/poster in JSX and rewrites local candidates in Next sections and head links", () => {
    const rebuild = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><img src="./assets/small.png" srcset="./assets/small.png 1x, ./assets/large.png 2x" alt=""><video poster="./assets/poster.jpg"></video></section></body></html>`;
    const rf = byPath(nextByName(rebuild));
    const s1 = rf["components/Section01.tsx"] ?? "";
    expect(s1).toContain('srcSet="/assets/small.png 1x, /assets/large.png 2x"');
    expect(s1).toContain('poster="/assets/poster.jpg"');
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);

    const rehost = `<!doctype html><html><head><title>x</title><link rel="preload" as="image" href="./assets/hero.jpg" imagesrcset="./assets/hero.jpg 1x, ./assets/hero@2x.jpg 2x, https://cdn.test/hero.jpg 3x" imagesizes="100vw"></head><body><main id="main"><section id="a">A</section><section id="b">B</section></main></body></html>`;
    const rf2 = byPath(nextByName(rehost));
    const layout = rf2["app/layout.tsx"] ?? "";
    expect(layout).toContain('href="/assets/hero.jpg"');
    expect(layout).toContain('imageSrcSet="/assets/hero.jpg 1x, /assets/hero@2x.jpg 2x, https://cdn.test/hero.jpg 3x"');
    expect(transpileErrors(layout)).toEqual([]);
  });

  it("preserves non-JS script bodies verbatim as raw scripts in converted sections (JSON-LD)", () => {
    const body = '{"x":"<b>y</b>","z":1,"m":"@@AW_STYLE_0@@"}';
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><script type="application/ld+json">${body}</script><style>.j { color: red; }</style><p>after</p></section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain('type="application/ld+json"');
    expect(s1).toContain("dangerouslySetInnerHTML");
    expect(s1).not.toContain("<b>");
    const payload = /__html: ("(?:[^"\\]|\\.)*")/.exec(s1);
    expect(payload).not.toBeNull();
    expect(JSON.parse(payload![1]!)).toBe(body);
    expect(s1).toContain("<style");
    expect(s1).toContain("<p>after</p>");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("keeps multiline CRLF raw scripts and styles instead of dropping them", () => {
    const body = '{\r\n  "a": 1\r\n}';
    const css = ".x {\r\n  color: red;\r\n}";
    const html = `<!doctype html>\r\n<html><head><title>x</title><style>${css}</style></head><body><section class="c-0"><script type="application/ld+json">${body}</script><p>after</p></section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const all = Object.values(byPath(emitted.files)).join("\n");
    expect(all).toContain("application/ld+json");
    expect(all).toContain("color: red");
    expect(all).not.toContain("dropped");
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain('type="application/ld+json"');
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("classifies unquoted section script src and type attributes", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0">
<script src=./assets/app.js></script>
<script type=module>window.__unquotedModule = 1;</script>
<script type="module">window.__quotedModule = 2;</script>
</section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain('<script src="/assets/app.js"></script>');
    expect(s1).not.toContain('__html: ""');
    expect(s1).toContain(
      '<script type="module" dangerouslySetInnerHTML={{ __html: "window.__unquotedModule = 1;" }} />',
    );
    expect(s1).toContain(
      '<script type="module" dangerouslySetInnerHTML={{ __html: "window.__quotedModule = 2;" }} />',
    );
    expect(s1).not.toContain("dangerouslySetInnerHTML={{ __html: \"\" }}");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("rebase edge cases: ../ untouched, data/http/protocol/root refs unchanged, query/hash preserved", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0">
<img src="./assets/plain.png" srcset="../escape.png 1x, data:image/png;base64,AAAA 2x, https://cdn.test/remote.png 3x, //cdn.test/proto.png 4x, /root.png 5x, ./assets/local.png?v=2#frag 6x" alt="">
<img srcset=./assets/unquoted.png?x=1#f alt="">
<video poster="../poster.jpg?x=token#f"></video>
<video poster="./motion/poster.jpg?x=1#top"></video>
</section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).toContain('src="./assets/plain.png"');
    expect(s1).toContain(
      'srcSet="../escape.png 1x, data:image/png;base64,AAAA 2x, https://cdn.test/remote.png 3x, //cdn.test/proto.png 4x, /root.png 5x, /assets/local.png?v=2#frag 6x"',
    );
    expect(s1).toContain('srcSet="/assets/unquoted.png?x=1#f"');
    expect(s1).toContain('poster="../poster.jpg?x=token#f"');
    expect(s1).toContain('poster="/motion/poster.jpg?x=1#top"');
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);

    const rehost = `<!doctype html><html><head><title>x</title><link rel="preload" as="image" href="./assets/hero.jpg?v=1#h" imagesrcset="../up.png 1x, data:image/png;base64,AAAA 2x, https://cdn.test/a.png 3x, ./assets/b.png?x=1#h 4x"></head><body><main id="main"><section id="a">A</section><section id="b">B</section></main></body></html>`;
    const layout = byPath(nextByName(rehost))["app/layout.tsx"] ?? "";
    expect(layout).toContain('href="/assets/hero.jpg?v=1#h"');
    expect(layout).toContain(
      'imageSrcSet="../up.png 1x, data:image/png;base64,AAAA 2x, https://cdn.test/a.png 3x, /assets/b.png?x=1#h 4x"',
    );
    expect(transpileErrors(layout)).toEqual([]);
  });

  it("opaque section rewrite keeps ref edge cases and redacts/caps handler warnings", () => {
    const opaqueHtml = (source: string): string => {
      const m = /__html: ("(?:[^"\\]|\\.)*")/.exec(source);
      if (!m) throw new Error("expected opaque dangerouslySetInnerHTML payload");
      return JSON.parse(m[1]!) as string;
    };
    const generic = `<!doctype html><html><head><title>x</title></head><body>
<section class="x"><button onclick="x" onfoo?token=secret=1>Go</button>
<img srcset="../up.png?x=1 1x, data:image/png;base64,AAAA 2x, https://cdn.test/r.png 3x, ./assets/ok.png?x=1#h 4x" alt="">
<img srcset=./assets/unquoted.png?q=2#h alt="">
<video poster=../p.jpg?q=1></video>
<video poster="./motion/p.jpg?q=1#h"></video>
</section></body></html>`;
    const emitted = emitNext(splitBuild(generic), "unused", "x");
    const gs = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    const gHtml = opaqueHtml(gs);
    expect(gHtml).toContain(
      'srcset="../up.png?x=1 1x, data:image/png;base64,AAAA 2x, https://cdn.test/r.png 3x, /assets/ok.png?x=1#h 4x"',
    );
    expect(gHtml).toContain('srcset="/assets/unquoted.png?q=2#h"');
    expect(gHtml).toContain('poster="../p.jpg?q=1"');
    expect(gHtml).toContain('poster="/motion/p.jpg?q=1#h"');
    const handler = emitted.warnings.find((w) => w.includes("dropped inline event handler onfoo"));
    expect(handler).toBeDefined();
    expect(handler).not.toContain("secret");
    expect(handler).not.toContain("?token");
    expect(handler!.length).toBeLessThanOrEqual(500);
    expect(transpileErrors(gs, "Section01.tsx")).toEqual([]);
  });

  it("opaque Next section paths (legacy generic raw + rehost fallback) strip handlers, keep script text, and rebase refs", () => {
    const opaqueHtml = (source: string): string => {
      const m = /__html: ("(?:[^"\\]|\\.)*")/.exec(source);
      if (!m) throw new Error("expected opaque dangerouslySetInnerHTML payload");
      return JSON.parse(m[1]!) as string;
    };
    const generic = `<!doctype html><html><head><title>x</title></head><body>
<section class="x"><button onclick="window.__pwned=1" class="go">Go</button><img src="./assets/a.png" srcset="./assets/a.png 1x, ./assets/b.png 2x" alt=""><video poster="./assets/p.jpg"></video>
<script>const tpl = '<button onclick="not-a-real-attr">';</script>
<style>.x::after { content: "onclick=1"; }</style>
</section></body></html>`;
    const emittedGeneric = emitNext(splitBuild(generic), "unused", "x");
    const gs = byPath(emittedGeneric.files)["components/Section01.tsx"] ?? "";
    expect(gs).toContain("dangerouslySetInnerHTML");
    const gHtml = opaqueHtml(gs);
    expect(gHtml).not.toContain("window.__pwned");
    expect(gHtml).toContain('<button class="go">Go</button>');
    expect(gHtml).toContain(`<script>const tpl = '<button onclick="not-a-real-attr">';</script>`);
    expect(gHtml).toContain(`<style>.x::after { content: "onclick=1"; }</style>`);
    expect(gHtml).toContain('srcset="/assets/a.png 1x, /assets/b.png 2x"');
    expect(gHtml).toContain('poster="/assets/p.jpg"');
    expect(emittedGeneric.warnings.filter((w) => w.includes("dropped inline event handler")).length).toBe(1);
    expect(emittedGeneric.warnings.some((w) => w.includes("dropped inline event handler onclick"))).toBe(true);
    expect(transpileErrors(gs, "Section01.tsx")).toEqual([]);

    const template = `<!doctype html><html><head><title>x</title></head><body><main id="main">
<section id="a"><div onclick="window.__pwned=1">{{ title }}{% if x %}ok{% endif %}</div><img srcset="./assets/x.png 1x" alt=""><video poster="./assets/p.jpg"></video></section>
<section id="b">B</section></main></body></html>`;
    const emittedTemplate = emitNext(splitBuild(template), "unused", "x");
    const fs = byPath(emittedTemplate.files);
    const tsx = fs["components/Section01.tsx"] ?? "";
    expect(tsx).toContain("dangerouslySetInnerHTML");
    const tHtml = opaqueHtml(tsx);
    expect(tHtml).not.toContain("window.__pwned");
    expect(tHtml).toContain("<div>{{ title }}{% if x %}ok{% endif %}</div>");
    expect(tHtml).toContain('srcset="/assets/x.png 1x"');
    expect(tHtml).toContain('poster="/assets/p.jpg"');
    expect(emittedTemplate.warnings.some((w) => w.includes("dropped inline event handler onclick"))).toBe(true);
    expect(emittedTemplate.warnings.some((w) => w.includes("mustache"))).toBe(true);
    expect(transpileErrors(tsx, "Section01.tsx")).toEqual([]);
  });
});

describe("htmlToJsx hardening: hostile tag names, whitespace frames, warning caps", () => {
  it("escapes invalid tag names as text and never emits JSX expression syntax", () => {
    const cases = [
      "<div{...{onClick:globalThis.pwn=1}}>x</div>",
      '<div{...{onClick:"a>globalThis.pwn=1"}}>x</div>',
      "<div;process.exit(1)>x</div>",
      '<div("a")>x</div>',
      "</div{...{onClick:process.exit(1)}}>",
      "</div;process.exit(1)>",
    ];
    for (const input of cases) {
      const out = htmlToJsx(input);
      for (const bad of ["onClick", "globalThis", "process.exit", "pwn"]) {
        expect(out).not.toContain(bad);
      }
      expect(out).toContain("&#x3c;");
      expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);
      const js = ts.transpileModule(`const a = <div>${out}</div>;`, {
        compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext },
        fileName: "x.tsx",
      }).outputText;
      expect(js).not.toContain("globalThis");
      expect(js).not.toContain("process.exit");
    }
    const emitted = emitNext(
      splitBuild(`<!doctype html><html><body><section class="c-0"><div{...{onClick:globalThis.pwn=1}}>x</div><div;process.exit(1)>y</div></section></body></html>`),
      "unused",
      "x",
    );
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    for (const bad of ["onClick", "globalThis", "process.exit", "pwn"]) expect(s1).not.toContain(bad);
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("preserves whitespace through nested same-tag markup", () => {
    expect(htmlToJsx('<div style="white-space: pre"><div>x</div>  tail  </div>')).toBe(
      '<div style={{ "whiteSpace": "pre" }}><div>{"x"}</div>{"  tail  "}</div>',
    );
    expect(htmlToJsx('<div style="white-space: pre"><div><span>a</span></div>\n b</div>')).toBe(
      '<div style={{ "whiteSpace": "pre" }}><div><span>{"a"}</span></div>{"\\n b"}</div>',
    );
    expect(htmlToJsx("<pre>a<pre>b</pre>  c  </pre>")).toBe('<pre>{"a"}<pre>{"b"}</pre>{"  c  "}</pre>');
    expect(transpileErrors(`const a = ${htmlToJsx('<div style="white-space: pre"><div>x</div>  tail  </div>')};`, "x.tsx")).toEqual([]);
  });

  it("redacts query tokens and caps oversized inline-handler warnings", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><button onclick="x" onfoo?token=secret=1>Go</button><button onclick="y" on${"a".repeat(900)}="z">Long</button></section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const handlerWarnings = emitted.warnings.filter((w) => w.includes("dropped inline event handler"));
    expect(handlerWarnings.some((w) => w.includes("onfoo") && !w.includes("secret") && !w.includes("?token"))).toBe(true);
    expect(handlerWarnings.some((w) => w.length <= 500 && w.endsWith("..."))).toBe(true);
    for (const w of emitted.warnings) {
      expect(w).not.toContain("secret");
      expect(w.length).toBeLessThanOrEqual(500);
    }
    const direct: string[] = [];
    htmlToJsx('<button onclick="x" onfoo?token=secret=1>Go</button>', (m) => direct.push(m));
    expect(direct).toHaveLength(2);
    expect(direct.join(" ")).not.toContain("secret");
    expect(direct.some((w) => w.includes("onfoo"))).toBe(true);
  });
});

describe("emitNext: opaque HTML tokenizer alignment and srcdoc hardening", () => {
  const opaqueHtml = (source: string): string => {
    const m = /__html: ("(?:[^"\\]|\\.)*")/.exec(source);
    if (!m) throw new Error("expected opaque dangerouslySetInnerHTML payload");
    return JSON.parse(m[1]!) as string;
  };
  const opaqueEmit = (payload: string) => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="x">${payload}</section><section class="y">y</section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const tsx = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    return { emitted, tsx, html: opaqueHtml(tsx) };
  };

  it("ends comments where the HTML tokenizer does (<!-->, <!--->, --!>, nested <!-->)", () => {
    for (const [comment, serialized] of [
      ["<!-->", "<!---->"],
      ["<!--->", "<!---->"],
      ["<!-- x --!>", "<!-- x -->"],
      ["<!-- <!-->", "<!-- <!-->"],
    ] as const) {
      const payload = `${comment}<img src=x onerror="window.__hits=1">`;
      const { html, emitted, tsx } = opaqueEmit(payload);
      // parse5 re-serializes comments canonically; live markup after the
      // comment still follows it and is sanitized.
      expect(html).toContain(serialized);
      expect(html.replace(serialized, "")).toContain('<img src="x">');
      expect(html).not.toContain("onerror");
      expect(emitted.warnings.some((w) => w.includes("dropped inline event handler onerror"))).toBe(true);
      expect(transpileErrors(tsx, "Section01.tsx")).toEqual([]);
    }
  });

  it("ends bogus comments and non-letter end tags at the first > ignoring quotes", () => {
    for (const [prefix, serialized] of [
      ['<!x "', '<!--x "-->'],
      ['<?x "', '<!--?x "-->'],
      ['</ "', '<!-- "-->'],
    ] as const) {
      const payload = `${prefix}><img src=x onerror="window.__hits=1">`;
      const { html, emitted } = opaqueEmit(payload);
      expect(html).toBe(`${serialized}<img src="x">`);
      expect(html).not.toContain("onerror");
      expect(emitted.warnings.some((w) => w.includes("dropped inline event handler onerror"))).toBe(true);
    }
    // Junk end tags are dropped by the HTML parser; the live img is sanitized.
    const odd = opaqueEmit(`</foo "><img src=x onerror="window.__hits=1">`);
    expect(odd.html).toBe('<img src="x">');
    expect(odd.html).not.toContain("onerror");
  });

  it("recognizes raw/RCDATA end tags with attributes or a trailing slash", () => {
    const cases: Array<[string, string]> = [
      ["<script>", "</script foo>"],
      ["<script>", "</script/>"],
      ["<style>", "</style x>"],
      ["<textarea>", "</textarea x>"],
      ["<script>", '</script x=">">'],
    ];
    for (const [open, close] of cases) {
      const payload = `${open}${close}<img src=x onerror="window.__hits=1"></script>`;
      const { html, emitted } = opaqueEmit(payload);
      // parse5 normalizes the raw end tag to the element close and keeps the
      // following img as a real (sanitized) element.
      expect(html).toContain('<img src="x">');
      expect(html).not.toContain("onerror");
      expect(emitted.warnings.some((w) => w.includes("dropped inline event handler onerror"))).toBe(true);
    }
  });

  it("scans foreign-content script/style bodies so svg/math breakout handlers are stripped", () => {
    for (const payload of [
      `<svg><script><img src=x onerror="window.__hits=1"></script></svg>`,
      `<svg><style><img src=x onerror="window.__hits=1"></style></svg>`,
      `<math><mtext><img src=x onerror="window.__hits=1"></mtext></math>`,
      `<svg><foreignObject><p></svg></p></foreignObject><script><img src=x onerror="window.__hits=1"></script></svg>`,
      `<svg/ ><script><img src=x onerror="window.__hits=1"></script>`,
    ]) {
      const { html, emitted, tsx } = opaqueEmit(payload);
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
      expect(html).not.toContain("__hits");
      expect(emitted.warnings.some((w) => w.includes("dropped inline event handler onerror"))).toBe(true);
      expect(transpileErrors(tsx, "Section01.tsx")).toEqual([]);
    }
  });

  it("drops srcdoc in both JSX and opaque paths with a sanitized warning", () => {
    const jsx = htmlToJsx('<iframe srcdoc="x" SRCDOC="y"></iframe>', () => {});
    expect(jsx).toBe("<iframe></iframe>");
    const warnings: string[] = [];
    expect(htmlToJsx('<iframe srcdoc="&lt;img src=x onerror=alert(1)&gt;"></iframe>', (w) => warnings.push(w))).toBe(
      "<iframe></iframe>",
    );
    expect(warnings.filter((w) => w.includes("dropped srcdoc")).length).toBe(1);

    const rebuild = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><iframe srcdoc="&lt;img src=x onerror=window.__hits=1&gt;"></iframe></section></body></html>`;
    const emittedJsx = emitNext(splitBuild(rebuild), "unused", "x");
    const tsx = byPath(emittedJsx.files)["components/Section01.tsx"] ?? "";
    expect(tsx).not.toContain("srcdoc");
    expect(tsx).not.toContain("__hits");
    expect(emittedJsx.warnings.some((w) => w.includes("dropped srcdoc"))).toBe(true);
    expect(transpileErrors(tsx, "Section01.tsx")).toEqual([]);

    for (const payload of [
      `<iframe srcdoc="&lt;img src=x onerror=window.__hits=1&gt;"></iframe>`,
      `<iframe srcdoc=javascript:window.__hits=1></iframe>`,
    ]) {
      const opaque = opaqueEmit(payload);
      expect(opaque.html).not.toContain("srcdoc");
      expect(opaque.html).not.toContain("__hits");
      expect(opaque.html).toContain("<iframe></iframe>");
      expect(opaque.emitted.warnings.some((w) => w.includes("dropped srcdoc"))).toBe(true);
      for (const w of opaque.emitted.warnings) expect(w.length).toBeLessThanOrEqual(500);
    }
  });

  it("escapes rewritten unquoted asset attributes so they cannot create new handlers", () => {
    const srcset = opaqueEmit(`<img srcset=./a.png"onerror="window.__hits=1>`);
    expect(srcset.html).toBe(`<img srcset="/a.png&quot;onerror=&quot;window.__hits=1">`);
    expect(srcset.html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(srcset.html).not.toContain(" onerror=");
    const poster = opaqueEmit(`<video poster=./p.jpg"onerror="window.__hits=1></video>`);
    expect(poster.html).toBe(`<video poster="/p.jpg&quot;onerror=&quot;window.__hits=1"></video>`);
    expect(poster.html).not.toMatch(/\son[a-z]+\s*=/i);
    // parse5 decodes attribute entities then re-serializes them canonically
    // (quoted); an unchanged remote URL keeps its entity bytes.
    const untouched = opaqueEmit(`<img srcset="https://cdn.test/a.png?x=1&amp;y=2 1x" alt=""></img>`);
    expect(untouched.html).toContain(`srcset="https://cdn.test/a.png?x=1&amp;y=2 1x"`);
    const entity = opaqueEmit(`<img srcset=./a.png?x=1&amp;y=2>`);
    expect(entity.html).toContain(`srcset="/a.png?x=1&amp;y=2"`);
  });
});

describe("htmlToJsx hardening: SVG camelCase tags and HTML tokenizer attribute grammar", () => {
  it("maps SVG camelCase tags from the spec table (feDropShadow/animateTransform) and lowercases HTML case noise", () => {
    const out = htmlToJsx(
      '<svg><defs><filter id="f"><feDropShadow dx="2" stdDeviation="3"/><animateTransform attributeName="transform" type="rotate"/></filter></defs></svg><DiV class="x">A</DiV><MyTag>B</MyTag>',
    );
    expect(out).toContain("<feDropShadow");
    expect(out).toContain("<animateTransform");
    expect(out).toContain('stdDeviation="3"');
    expect(out).toContain('attributeName="transform"');
    expect(out).toContain('<div className="x">A</div>');
    expect(out).toContain("<mytag>B</mytag>");
    expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);
    const lowercased = htmlToJsx("<svg><filter><fedropshadow/><animatetransform/><fegaussianblur/></filter></svg>");
    expect(lowercased).toContain("<feDropShadow");
    expect(lowercased).toContain("<animateTransform");
    expect(lowercased).toContain("<feGaussianBlur");
    expect(transpileErrors(`const a = <div>${lowercased}</div>;`, "x.tsx")).toEqual([]);
  });

  it("parses quotes inside unquoted attribute values and neutralizes unterminated tags", () => {
    const warnings: string[] = [];
    const out = htmlToJsx('<img src=x" onerror="window.__hits=1">', (m) => warnings.push(m));
    expect(out).not.toMatch(/onerror/i);
    expect(out).not.toContain("__hits");
    expect(out).toContain("src={");
    expect(warnings.some((w) => w.includes("dropped inline event handler onerror"))).toBe(true);
    expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);

    const rebuild = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><img src=x" onerror="window.__hits=1"></section></body></html>`;
    const emitted = emitNext(splitBuild(rebuild), "unused", "x");
    const s1 = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    expect(s1).not.toMatch(/onerror/i);
    expect(s1).not.toContain("__hits");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);

    const unterminated = htmlToJsx('<div title="never closed {x}');
    expect(unterminated).not.toContain("<div");
    expect(unterminated).not.toContain("<");
    expect(unterminated).toContain("&#x3c;");
    expect(transpileErrors(`const a = <div>${unterminated}</div>;`, "x.tsx")).toEqual([]);
  });
});

describe("emitNext: head raw-text parsing and JSON-LD preservation", () => {
  it("parses head style/script end tags with attributes so CSS and scripts survive and nothing is swallowed", () => {
    const html = `<!doctype html><html><head><title>x</title><style>.c-0 p { color: rgb(1, 2, 3); }</style x><link rel="stylesheet" href="https://cdn.test/remote.css"><script>window.__boot = 1;</script foo></head><body><section class="c-0"><p>x</p></section></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const layout = byPath(emitted.files)["app/layout.tsx"] ?? "";
    expect(layout).toContain("rgb(1, 2, 3)");
    expect(layout).toContain("https://cdn.test/remote.css");
    expect(layout).toContain("window.__boot = 1;");
    expect(layout.indexOf("rgb(1, 2, 3)")).toBeLessThan(layout.indexOf("https://cdn.test/remote.css"));
    expect(layout).not.toContain("</style x>");
    expect(layout).not.toContain("</script foo>");
    expect(transpileErrors(layout)).toEqual([]);
  });

  it("preserves JSON-LD in rebuild head and loose body scripts verbatim", () => {
    const data = '{"@context":"https://schema.org","@type":"Thing","name":"<i>A</i>","n":1}';
    const html = `<!doctype html><html><head><title>x</title><script type="application/ld+json">${data}</script></head><body><section class="c-0"><p>x</p></section><script type="application/ld+json">${data}</script></body></html>`;
    const emitted = emitNext(splitBuild(html), "unused", "x");
    const layout = byPath(emitted.files)["app/layout.tsx"] ?? "";
    const matches = layout.match(/type="application\/ld\+json"/g) ?? [];
    expect(matches).toHaveLength(2);
    expect(layout).toContain("dangerouslySetInnerHTML");
    expect(layout).not.toContain("<i>A</i>");
    expect(transpileErrors(layout)).toEqual([]);
  });
});


describe("emitNext: marker injection and foreign host context hardening", () => {
  it("decoded section content cannot synthesize a sectionJsx marker", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><style>,globalThis.__pwn=3,</style><div title="&#64;&#64;AW_STYLE_0@@"></div><pre>&#64;&#64;AW_STYLE_0@@</pre><textarea>&#64;&#64;AW_STYLE_0@@</textarea><p>ok</p></section></body></html>`;
    const s1 = byPath(nextByName(html))["components/Section01.tsx"] ?? "";
    expect(s1).not.toContain("title={<style");
    expect(s1).not.toContain("{\"<style");
    expect(s1).toContain("\\u0040");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("rehost SVG/MathML opaque sections are sanitized in their host namespace", () => {
    for (const tag of ["svg", "math"]) {
      const html = `<!doctype html><html><head><title>x</title></head><body><main id="main"><${tag} id="a"><script type="application/ld+json">{"x":"{{"}<img src=x onerror="window.__hits=1"></script></${tag}><section id="b">B</section></main></body></html>`;
      const files = byPath(nextByName(html));
      const s1 = files["components/Section01.tsx"] ?? "";
      const m = /__html: ("(?:[^"\\]|\\.)*")/.exec(s1);
      expect(m, s1).not.toBeNull();
      const payload = JSON.parse(m![1]!) as string;
      expect(payload).not.toContain("onerror");
      expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
    }
  });

  it("comment-split marker injection cannot collide with sectionJsx markers", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><style>.x{color:red}</style><div title="@@A<!--x-->W_STYLE_0@@">ok</div></section></body></html>`;
    const s1 = byPath(nextByName(html))["components/Section01.tsx"] ?? "";
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
    expect(s1).not.toContain("title={<style");
    expect(s1).not.toContain('title="<style');
    expect(s1.match(/<style\b/g) ?? []).toHaveLength(1);
    expect(s1).toContain("@@A<!--x-->W_STYLE_0@@");
  });

  it("opaque table, tbody and template hosts preserve markup and strip handlers", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><main id="main">
<table id="a"><tbody><tr><td onclick="window.__hits=1">{{name}}</td></tr></tbody></table>
<tbody id="b"><tr><td onclick="window.__hits=2">{{cell}}</td></tr></tbody>
<template id="c"><div onclick="window.__hits=3">{{tpl}}</div></template>
<section id="d"><template><div onclick="window.__hits=4">{{nested}}</div></template></section>
</main></body></html>`;
    const files = byPath(nextByName(html));
    const payloadOf = (file: string): string => {
      const tsx = files[file] ?? "";
      expect(transpileErrors(tsx, file.split("/").pop() ?? "Section.tsx")).toEqual([]);
      const m = /__html: ("(?:[^"\\]|\\.)*")/.exec(tsx);
      expect(m, tsx).not.toBeNull();
      const payload = JSON.parse(m![1]!) as string;
      expect(payload).not.toContain("onclick");
      expect(payload).not.toContain("__hits");
      return payload;
    };
    expect(payloadOf("components/Section01.tsx")).toBe(
      "<tbody><tr><td>{{name}}</td></tr></tbody>",
    );
    expect(payloadOf("components/Section02.tsx")).toBe("<tr><td>{{cell}}</td></tr>");
    expect(payloadOf("components/Section03.tsx")).toBe("<div>{{tpl}}</div>");
    expect(payloadOf("components/Section04.tsx")).toBe(
      "<template><div>{{nested}}</div></template>",
    );
  });
});


describe("htmlToJsx comments stay tokenized in data state only", () => {
  it("comment-split markers inside attributes cannot synthesize a section marker", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><style> tabIndex={globalThis.__pwn=3} data-y=</style><div title="@@<!--x-->AW_STYLE_0@@"></div></section></body></html>`;
    const s1 = byPath(nextByName(html))["components/Section01.tsx"] ?? "";
    expect(s1).not.toContain("title=\"<style");
    expect(s1).not.toContain("title=<style");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });

  it("comment-split tag names are escaped, never re-joined into a script tag", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><scr<!--x-->ipt>globalThis.__pwn=5</scr<!--x-->ipt></section></body></html>`;
    const s1 = byPath(nextByName(html))["components/Section01.tsx"] ?? "";
    expect(s1).not.toContain("<script");
    expect(s1).not.toContain("</script>");
    expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
  });
});

describe("htmlToJsx spec-parser classification (parse5 tree)", () => {
  it("bogus comments, DOCTYPE and processing instructions never become live scripts", () => {
    for (const input of [
      "<!x <script>window.__hits=1</script>>",
      "<?x <script>window.__hits=1</script>>",
      "<!DOCTYPE <script>window.__hits=1</script>>",
    ]) {
      const out = htmlToJsx(input);
      expect(out).not.toMatch(/<\s*\/?\s*script\b/i);
      expect(out).not.toContain("__hits=1</script>");
      expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);
    }
  });

  it("foreign CDATA is emitted as escaped text, not live script markup", () => {
    for (const input of [
      "<svg><![CDATA[<script>window.__hits=1</script>]]></svg>",
      "<math><![CDATA[<script>window.__hits=1</script>]]></math>",
    ]) {
      const out = htmlToJsx(input);
      expect(out).not.toMatch(/<\s*\/?\s*script\b/i);
      expect(out).toContain("&lt;script&gt;");
      expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);
    }
  });

  it("section, head and rehost conversions escape non-element script text", () => {
    const payload = "<!x <script>window.__hits=1</script>>";
    for (const shape of ["rebuild", "rehost", "opaque"]) {
      const html =
        shape === "rebuild"
          ? `<!doctype html><html><head><title>x</title></head><body><section class="c-0">${payload}</section></body></html>`
          : shape === "rehost"
            ? `<!doctype html><html><head><title>x</title></head><body><main id="main"><section id="a">${payload}</section><section id="b">B</section></main></body></html>`
            : `<!doctype html><html><head><title>x</title></head><body><section class="x">${payload}</section><section class="y">y</section></body></html>`;
      const files = byPath(nextByName(html));
      for (const [path, content] of Object.entries(files)) {
        expect(content, `${shape}:${path}`).not.toMatch(/<\s*script\b[^>]*>[^<]*__hits/);
        expect(content, `${shape}:${path}`).not.toContain("__hits=1</script>");
        if (path.endsWith(".tsx")) expect(transpileErrors(content, path.split("/").pop() ?? "x.tsx")).toEqual([]);
      }
    }

    const rehost = `<!doctype html><html><head><title>${payload}</title></head><body><main id="main"><section id="a">A</section><section id="b">B</section></main>${payload}</body></html>`;
    const rf = byPath(nextByName(rehost));
    expect(rf["app/layout.tsx"]).toContain("&lt;script&gt;window.__hits=1&lt;/script&gt;");
    expect(rf["app/layout.tsx"]).not.toMatch(/<script[^>]*>[^<]*__hits/);
    expect(rf["app/page.tsx"]).toContain("window.__hits=1&gt;");
    expect(rf["app/page.tsx"]).not.toMatch(/<script\b/);
  });

  it("abrupt/bang-closed comments cannot synthesize a marker and re-inject a style", () => {
    for (const comment of ["<!-->", "<!--->", "<!--x--!>"]) {
      const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><style>.x{color:red}</style><p>@@A${comment}W_STYLE_0@@ --></p></section></body></html>`;
      const s1 = byPath(nextByName(html))["components/Section01.tsx"] ?? "";
      expect(s1.match(/<style\b/g) ?? [], comment).toHaveLength(1);
      expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
    }
  });

  it("classifies legacy JavaScript MIME types as executable section scripts", () => {
    for (const type of [
      "text/jscript",
      "application/x-javascript",
      "text/livescript",
      "text/javascript1.5",
      "text/x-javascript",
      "application/x-ecmascript",
    ]) {
      const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><p>x</p><script type="${type}">window.__legacyJs=1;</script></section></body></html>`;
      const s1 = byPath(nextByName(html))["components/Section01.tsx"] ?? "";
      expect(s1, type).toContain("dangerouslySetInnerHTML");
      expect(s1, type).toContain("window.__legacyJs=1;");
      expect(s1, type).not.toContain(`type="${type}"`);
      expect(transpileErrors(s1, "Section01.tsx")).toEqual([]);
    }
  });
});

describe("emitNext: foreign raw-text and foster-parent mXSS hardening", () => {
  const sectionHammer = (payload: string): Array<[string, string]> => [
    ["rebuild", `<!doctype html><html><head><title>t</title></head><body><section class="c-0">${payload}</section></body></html>`],
    [
      "opaque",
      `<!doctype html><html><head><title>t</title></head><body><section class="x">${payload}</section><section class="y">y</section></body></html>`,
    ],
    [
      "rehost",
      `<!doctype html><html><head><title>t</title></head><body><main id="main"><section id="a">${payload}</section><section id="b">B</section></main></body></html>`,
    ],
  ];
  const assertSafeEmission = (html: string, label: string, authored = false): string[] => {
    const emitted = emitNext(splitBuild(html), "unused", "x", authored ? { authored: true } : undefined);
    const files = byPath(emitted.files);
    for (const [path, content] of Object.entries(files)) {
      if (!path.endsWith(".tsx")) continue;
      expect(content, `${label}:${path}`).not.toContain("__hits");
      expect(content, `${label}:${path}`).not.toMatch(/\son[a-z]+\s*=/i);
      expect(content, `${label}:${path}`).not.toMatch(/<img\b/i);
      expect(transpileErrors(content, path.split("/").pop() ?? "x.tsx")).toEqual([]);
    }
    return emitted.warnings;
  };

  it("htmlToJsx drops foreign style/script entity and CDATA markup with warnings", () => {
    for (const input of [
      '<svg><style>&lt;img src=x onerror=window.__hits=1&gt;</style></svg>',
      '<svg><style><![CDATA[<img src=x onerror=window.__hits=1>]]></style></svg>',
      '<math><style>&lt;img src=x onerror=window.__hits=1&gt;</style></math>',
      '<math><style><![CDATA[<img src=x onerror=window.__hits=1>]]></style></math>',
    ]) {
      const warnings: string[] = [];
      const out = htmlToJsx(input, (m) => warnings.push(m));
      expect(out, input).not.toContain("onerror");
      expect(out, input).not.toMatch(/<img\b/i);
      expect(warnings.some((w) => w.includes("dropped unsafe foreign style element")), input).toBe(true);
      expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);
    }
    for (const input of [
      "<svg><script>window.__hits=1</script></svg>",
      '<svg><script>&lt;img src=x onerror=window.__hits=1&gt;</script></svg>',
      '<math><script>&lt;img src=x onerror=window.__hits=1&gt;</script></math>',
    ]) {
      const warnings: string[] = [];
      const out = htmlToJsx(input, (m) => warnings.push(m));
      expect(out, input).not.toMatch(/<script\b/i);
      expect(out, input).not.toContain("__hits");
      expect(warnings.some((w) => w.includes("dropped foreign script element")), input).toBe(true);
      expect(transpileErrors(`const a = <div>${out}</div>;`, "x.tsx")).toEqual([]);
    }
    // Ordinary SVG CSS without markup-looking '<' is still emitted as CSS text.
    const safe = htmlToJsx("<svg><style>.a{fill:red}</style></svg>");
    expect(safe).toContain("<style");
    expect(safe).toContain(".a{fill:red}");
    expect(transpileErrors(`const a = <div>${safe}</div>;`, "x.tsx")).toEqual([]);
  });

  it("default and authored rebuild/opaque/rehost paths neutralize foreign style/script payloads", () => {
    const payloads: Array<[string, string]> = [
      ["svg style entity", '<svg><style>&lt;img src=x onerror=window.__hits=1&gt;</style></svg>'],
      ["svg style CDATA", '<svg><style><![CDATA[<img src=x onerror=window.__hits=1>]]></style></svg>'],
      ["math style entity", '<math><style>&lt;img src=x onerror=window.__hits=1&gt;</style></math>'],
      ["math style CDATA", '<math><style><![CDATA[<img src=x onerror=window.__hits=1>]]></style></math>'],
      ["svg script entity", '<svg><script>&lt;img src=x onerror=window.__hits=1&gt;</script></svg>'],
      ["svg script inline", "<svg><script>window.__hits=1</script></svg>"],
      ["math script inline", "<math><script>window.__hits=1</script></math>"],
    ];
    for (const [label, payload] of payloads) {
      for (const [shape, html] of sectionHammer(payload)) {
        for (const authored of [false, true]) {
          assertSafeEmission(html, `${label}:${shape}:${authored}`, authored);
        }
      }
    }
  });

  it("default and authored paths drop foster-parented raw-text bodies for every raw-text tag", () => {
    for (const tag of ["style", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "textarea", "title"]) {
      const payload =
        tag === "plaintext"
          ? `<math><mtext><table><mglyph><${tag}><img src=x onerror=window.__hits=1></${tag}>`
          : `<math><mtext><table><mglyph><${tag}><img src=x onerror=window.__hits=1></${tag}>`;
      for (const [shape, html] of sectionHammer(payload)) {
        for (const authored of [false, true]) {
          assertSafeEmission(html, `${tag}:${shape}:${authored}`, authored);
        }
      }
    }
  });

  it("head paths never emit foster-parented raw style/script into the layout", () => {
    const head =
      '<title>t</title><style>.a{color:red}</style><math><mtext><table><mglyph><style><img src=x onerror=window.__hits=1></style></math><link rel="stylesheet" href="https://cdn.test/x.css">';
    const html = `<!doctype html><html><head>${head}</head><body><main id="main"><section id="a">A</section><section id="b">B</section></main></body></html>`;
    for (const authored of [false, true]) {
      const emitted = emitNext(splitBuild(html), "unused", "x", authored ? { authored: true } : undefined);
      const layout = byPath(emitted.files)["app/layout.tsx"] ?? "";
      expect(layout).not.toContain("onerror");
      expect(layout).not.toContain("__hits");
      expect(layout).toContain("https://cdn.test/x.css");
      expect(transpileErrors(layout)).toEqual([]);
    }
    const scriptHtml = `<!doctype html><html><head><title>t</title><style>.a{color:red}</style><math><mtext><table><mglyph><script>window.__hits=1</script></math><link rel="stylesheet" href="https://cdn.test/x.css"></head><body><main id="main"><section id="a">A</section><section id="b">B</section></main></body></html>`;
    const layout = byPath(emitNext(splitBuild(scriptHtml), "unused", "x").files)["app/layout.tsx"] ?? "";
    expect(layout).not.toContain("__hits");
    expect(transpileErrors(layout)).toEqual([]);
  });

  it("opaque and JSX URL attributes drop javascript/vbscript/active data schemes with warnings", () => {
    const opaque = `<!doctype html><html><head><title>t</title></head><body><section class="x">
<a href="javascript:window.__hits=1" id="lnk">x</a>
<a href="vbscript:msgbox(1)">v</a>
<a href="&#106;avascript&#58;window.__hits=1">enc</a>
<a href="java&#x0A;script:window.__hits=1">ws</a>
<a href="data:text/html,&lt;script&gt;window.__hits=1&lt;/script&gt;">d</a>
<a href="https://example.test/x">ok</a>
<a href="mailto:hi@example.test">mail</a>
<a href="tel:+15551234">tel</a>
<a href="/relative/path">rel</a>
<form action="javascript:window.__hits=1"><button formaction="javascript:window.__hits=1">go</button></form>
<object data="javascript:window.__hits=1"></object>
<video poster="javascript:window.__hits=1"></video>
<table background="javascript:window.__hits=1"><tr><td>x</td></tr></table>
<blockquote cite="javascript:window.__hits=1">q</blockquote>
<img src="javascript:window.__hits=1" alt="">
<img src="data:image/svg+xml,&lt;svg onload=window.__hits=1&gt;" alt="bad">
<img src="data:image/png;base64,AAAA" alt="ok">
<svg><a xlink:href="javascript:window.__hits=1" href="javascript:window.__hits=1"><text>s</text></a></svg>
</section><section class="y">y</section></body></html>`;
    const emitted = emitNext(splitBuild(opaque), "unused", "x");
    const tsx = byPath(emitted.files)["components/Section01.tsx"] ?? "";
    const m = /__html: ("(?:[^"\\]|\\.)*")/.exec(tsx);
    expect(m, tsx).not.toBeNull();
    const payload = JSON.parse(m![1]!) as string;
    expect(payload).not.toMatch(/javascript:|vbscript:|data:text\/html|data:image\/svg\+xml/i);
    expect(payload).not.toMatch(/\son[a-z]+\s*=/i);
    expect(payload).toContain('href="https://example.test/x"');
    expect(payload).toContain('href="mailto:hi@example.test"');
    expect(payload).toContain('href="tel:+15551234"');
    expect(payload).toContain('href="/relative/path"');
    expect(payload).toContain("data:image/png;base64,AAAA");
    for (const attr of ["href", "action", "formaction", "data", "poster", "background", "cite", "xlink:href"]) {
      expect(
        emitted.warnings.some((w) => w.includes("dropped unsafe URL attribute") && w.includes(attr)),
        attr,
      ).toBe(true);
    }
    expect(transpileErrors(tsx, "Section01.tsx")).toEqual([]);

    const jsxWarnings: string[] = [];
    const jsx = htmlToJsx('<a href="javascript:window.__hits=1">x</a><img src="vbscript:x">', (w) => jsxWarnings.push(w));
    expect(jsx).not.toContain("javascript:");
    expect(jsx).not.toContain("vbscript:");
    expect(jsxWarnings.filter((w) => w.includes("dropped unsafe URL attribute")).length).toBe(2);

    const headHtml = `<!doctype html><html><head><title>t</title><link rel="stylesheet" href="javascript:window.__hits=1"><script src="data:text/html,&lt;script&gt;window.__hits=1&lt;/script&gt;"></script></head><body><section class="c-0"><p>x</p></section></body></html>`;
    const layout = byPath(nextByName(headHtml))["app/layout.tsx"] ?? "";
    expect(layout).not.toMatch(/javascript:|data:text\/html/i);
    expect(transpileErrors(layout)).toEqual([]);

    const svgHost = `<!doctype html><html><head><title>x</title></head><body><main id="main"><svg id="a">{{x}}<a xlink:href="javascript:window.__hits=1" href="javascript:window.__hits=1">z</a></svg><section id="b">B</section></main></body></html>`;
    const stsx = byPath(emitNext(splitBuild(svgHost), "unused", "x").files)["components/Section01.tsx"] ?? "";
    const sm = /__html: ("(?:[^"\\]|\\.)*")/.exec(stsx);
    expect(sm, stsx).not.toBeNull();
    expect(JSON.parse(sm![1]!) as string).not.toMatch(/javascript:/i);
  });
});
