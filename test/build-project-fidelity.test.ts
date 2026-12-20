import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProject,
  collectTextAssetRefs,
  copyAssets,
  emitAstro,
  emitVite,
  splitBuild,
} from "../src/build-project.js";
import { emitNext } from "../src/emit-next.js";

const FIXTURES = join(__dirname, "fixtures", "build-project");
const byPath = (files: Array<{ path: string; content: string }>) =>
  Object.fromEntries(files.map((f) => [f.path, f.content]));
const order = (text: string, needles: string[]): number[] => needles.map((n) => text.indexOf(n));
const ordered = (positions: number[]): boolean =>
  positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)));

describe("rebuild-shape local stylesheet folding", () => {
  it("folds local links and inline @imports in rebuild shape with media and source order", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-fold-"));
    try {
      writeFileSync(join(dir, "a.css"), '@import "b.css";\n.c-0 p { color: rgb(1, 2, 3); }\n');
      writeFileSync(join(dir, "b.css"), ".c-0 p { color: rgb(9, 8, 7); }\n");
      writeFileSync(join(dir, "media.css"), ".c-0 .hero { color: rgb(4, 5, 6); }\n");
      writeFileSync(join(dir, "inline.css"), ".c-0 .inline { color: rgb(5, 6, 7); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><title>Fold</title>
<link rel="stylesheet" href="https://cdn.test/remote.css">
<link rel="stylesheet" href="a.css">
<link rel="stylesheet" href="media.css" media="(min-width: 700px)">
<style>@import "inline.css"; .c-0 .after { color: rgb(8, 8, 8); }</style>
</head><body><section class="c-0"><p class="hero">H</p><div class="inline after">I</div></section></body></html>`,
      );
      for (const target of ["next", "vite", "astro"] as const) {
        const out = join(dir, target);
        const res = await buildProject({ html: join(dir, "index.html"), target, out });
        if ("error" in res) throw new Error(res.error);
        expect(res.warnings).toEqual([]);
        const files = res.files;
        const cssPath = target === "next" ? "app/globals.css" : "src/styles/site.css";
        expect(files).toContain(cssPath);
        const site = readFileSync(join(out, cssPath), "utf8");
        expect(site).not.toMatch(/@import\s+["'](?:a|b|inline|media)\.css/);
        expect(ordered(order(site, [
          ".c-0 p { color: rgb(9, 8, 7); }",
          ".c-0 p { color: rgb(1, 2, 3); }",
          "@media (min-width: 700px) { .c-0 .hero { color: rgb(4, 5, 6); } }",
          ".c-0 .inline { color: rgb(5, 6, 7); }",
          ".c-0 .after { color: rgb(8, 8, 8); }",
        ]))).toBe(true);
        const head = target === "next"
          ? readFileSync(join(out, "app", "layout.tsx"), "utf8")
          : readFileSync(join(out, target === "vite" ? "index.html" : join("src", "pages", "index.astro")), "utf8");
        expect(head).toContain("https://cdn.test/remote.css");
        expect(head).not.toContain('href="/a.css"');
        expect(head).not.toContain('href="a.css"');
        expect(head).not.toContain('href="/media.css"');
        const base = target === "vite" ? out : join(out, "public");
        expect(existsSync(join(base, "a.css"))).toBe(false);
        expect(existsSync(join(base, "media.css"))).toBe(false);
        expect(existsSync(join(base, "inline.css"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces the @import depth limit (<=3) with a warning in rebuild shape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-depth-"));
    try {
      for (let i = 1; i <= 4; i++) {
        writeFileSync(
          join(dir, `d${i}.css`),
          `@import "d${i + 1}.css";\n.d${i} { color: rgb(${i}, ${i}, ${i}); }\n`,
        );
      }
      writeFileSync(join(dir, "d5.css"), ".d5 { color: rgb(5, 5, 5); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="d1.css"></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings.some((w) => w.includes("depth limit") && w.includes("d5.css"))).toBe(true);
      const site = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(site).toContain(".d4 { color: rgb(4, 4, 4); }");
      for (const i of [4, 3, 2, 1]) expect(site).toContain(`.d${i} { color: rgb(${i}, ${i}, ${i}); }`);
      expect(site).not.toContain(".d5");
      expect(ordered(order(site, [".d4 {", ".d3 {", ".d2 {", ".d1 {"]))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps remote/failed imports hoisted with warnings and drops the missing local file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-imports-"));
    try {
      writeFileSync(
        join(dir, "local.css"),
        `body { margin: 0; }
@import "https://cdn.test/late.css";
@import "gone.css";
@import "late-local.css";
.c-0 p { color: rgb(1, 2, 3); }
`,
      );
      writeFileSync(join(dir, "late-local.css"), ".c-0 p { color: rgb(9, 8, 7); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="local.css"></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings.some((w) => w.includes("late CSS @import hoisted") && w.includes("https://cdn.test/late.css"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("not found") && w.includes("gone.css"))).toBe(true);
      const site = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(site).not.toContain("gone.css");
      expect(site).toContain('@import "https://cdn.test/late.css";');
      expect(site.indexOf('@import "https://cdn.test/late.css";')).toBeLessThan(site.indexOf("body { margin: 0; }"));
      expect(site).toContain(".c-0 p { color: rgb(9, 8, 7); }");
      expect(site).toContain(".c-0 p { color: rgb(1, 2, 3); }");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never makes an unsupported-media stylesheet link unconditional", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-badmedia-"));
    try {
      writeFileSync(join(dir, "badmedia.css"), ".c-0 p { color: rgb(9, 9, 9); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="badmedia.css" media='screen; } body { display: none'></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings).toEqual([]);
      const layout = readFileSync(join(out, "app", "layout.tsx"), "utf8");
      expect(layout).toContain("/badmedia.css");
      expect(layout).toContain("media=");
      expect(existsSync(join(out, "public", "badmedia.css"))).toBe(true);
      const css = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(css).not.toContain("rgb(9, 9, 9)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps local links before interleaved remote stylesheet links (cascade order, warned)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-interleave-"));
    try {
      writeFileSync(join(dir, "local.css"), ".c-0 p { color: rgb(1, 2, 3); }\n");
      writeFileSync(join(dir, "after.css"), ".c-0 p { color: rgb(4, 5, 6); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head>
<link rel="stylesheet" href="local.css">
<link rel="stylesheet" href="https://cdn.test/remote.css">
<link rel="stylesheet" href="after.css">
</head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      for (const target of ["next", "vite", "astro"] as const) {
        const out = join(dir, target);
        const res = await buildProject({ html: join(dir, "index.html"), target, out });
        if ("error" in res) throw new Error(res.error);
        expect(res.warnings.some((w) => w.includes("preserve cascade order") && w.includes("local.css"))).toBe(true);
        expect(res.warnings.some((w) => w.includes("after.css"))).toBe(false);
        const headPath =
          target === "next"
            ? join(out, "app", "layout.tsx")
            : target === "vite"
              ? join(out, "index.html")
              : join(out, "src", "pages", "index.astro");
        const head = readFileSync(headPath, "utf8");
        const localAt = head.indexOf("local.css");
        const remoteAt = head.indexOf("https://cdn.test/remote.css");
        expect(localAt).toBeGreaterThan(-1);
        expect(remoteAt).toBeGreaterThan(localAt);
        expect(head).not.toContain("after.css");
        const cssPath = target === "next" ? join(out, "app", "globals.css") : join(out, "src", "styles", "site.css");
        const css = readFileSync(cssPath, "utf8");
        expect(css).not.toContain("rgb(1, 2, 3)");
        expect(css).toContain("rgb(4, 5, 6)");
        const assetRoot = target === "vite" ? out : join(out, "public");
        expect(existsSync(join(assetRoot, "local.css"))).toBe(true);
        expect(existsSync(join(assetRoot, "after.css"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not fold @import text inside CSS strings (linked and inline styles)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-cssstring-"));
    try {
      writeFileSync(
        join(dir, "a.css"),
        `.c-0 p { content: "@import 'fake.css';"; color: rgb(1, 2, 3); }\n`,
      );
      writeFileSync(join(dir, "fake.css"), ".fake { color: rgb(9, 9, 9); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="a.css">
<style>.c-0 p::after { content: "@import 'also-fake.css';"; color: rgb(4, 5, 6); }</style>
</head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings).toEqual([]);
      const css = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(css).toContain(`content: "@import 'fake.css';"`);
      expect(css).toContain(`content: "@import 'also-fake.css';"`);
      expect(css).not.toContain(".fake {");
      expect(css).not.toContain(".fake.css {");
      expect(existsSync(join(out, "public", "fake.css"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts credentials/query tokens and caps warning length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-warnredact-"));
    try {
      writeFileSync(
        join(dir, "creds.css"),
        `body { margin: 0; }
@import "https://user:pass@cdn.test/late.css?token=secret";
@import "gone-${"x".repeat(700)}.css";
`,
      );
      writeFileSync(join(dir, "local.css"), ".c-0 p { color: rgb(1, 2, 3); }\n");
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head>
<link rel="stylesheet" href="../secret.css?token=secret">
<link rel="stylesheet" href="https://cdn.test/remote.css">
<link rel="stylesheet" href="creds.css">
<link rel="stylesheet" href="local.css">
</head><body><section class="c-0"><p>x</p><script>new Audio("assets/gone.mp3?token=secret");</script></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings.some((w) => w.includes("late CSS @import hoisted") && w.includes("https://cdn.test/late.css"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("unsafe path"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("asset not found") && w.includes("gone.mp3"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("not found") && w.endsWith("..."))).toBe(true);
      for (const w of res.warnings) {
        expect(w).not.toContain("user:pass");
        expect(w).not.toContain("token=secret");
        expect(w).not.toContain("secret=");
        expect(w.length).toBeLessThanOrEqual(500);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns (without dropping silently) when media-tagged remote imports cannot combine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-uncombined-"));
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><style media="screen">@import "https://user:pass@cdn.test/x.css?token=secret" print; .c-0 p { color: rgb(1, 2, 3); }</style></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings.some((w) => w.includes("uncombined"))).toBe(true);
      for (const w of res.warnings) {
        expect(w).not.toContain("user:pass");
        expect(w).not.toContain("token=secret");
      }
      const css = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(css).toContain('@import "https://user:pass@cdn.test/x.css?token=secret" print;');
      expect(css).toContain("@media screen { .c-0 p { color: rgb(1, 2, 3); } }");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries a conditional folded import's child remote @import condition into the hoisted prelude", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-condremote-"));
    try {
      writeFileSync(
        join(dir, "a.css"),
        '@import "child.css" layer(base) supports(display: grid) screen;\n.c-0 .a { color: rgb(4, 5, 6); }\n',
      );
      writeFileSync(
        join(dir, "child.css"),
        '@import "https://cdn.test/font.css" (min-width: 700px);\n.c-0 p { color: rgb(1, 2, 3); }\n',
      );
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="a.css"></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings.some((w) => w.includes("remote CSS @import retained") && w.includes("https://cdn.test/font.css"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("condition kept as block"))).toBe(false);
      const css = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(
        css.startsWith('@import "https://cdn.test/font.css" layer(base) supports(display: grid) screen and (min-width: 700px);'),
      ).toBe(true);
      expect(css).not.toContain("@supports (display: grid) { @import");
      expect(css).toContain("@supports (display: grid) { .c-0 p { color: rgb(1, 2, 3); } }");
      // Outer media (screen) also wraps the folded child's own rules.
      expect(css).toContain("@media screen {");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns and keeps the conditional block when a child remote import condition is not representable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-unrep-"));
    try {
      writeFileSync(join(dir, "a.css"), '@import "child.css" screen;\n.c-0 .a { color: rgb(4, 5, 6); }\n');
      writeFileSync(
        join(dir, "child.css"),
        '@import "https://cdn.test/font.css" print;\n.c-0 p { color: rgb(1, 2, 3); }\n',
      );
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="a.css"></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      expect(res.warnings.some((w) => w.includes("condition kept as block") && w.includes("a.css"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("remote CSS @import retained"))).toBe(true);
      const css = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(css).toContain('@media screen { @import "https://cdn.test/font.css" print;');
      expect(css).toContain(".c-0 p { color: rgb(1, 2, 3); }");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns (redacted, bounded) when a top-level remote @import is retained during folding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-rebuild-remotewarn-"));
    try {
      const longUrl = `https://cdn.test/${"a".repeat(700)}.css`;
      writeFileSync(
        join(dir, "a.css"),
        `@import "https://user:pass@cdn.test/font.css?token=secret" screen;\n@import "${longUrl}";\n.c-0 p { color: rgb(1, 2, 3); }\n`,
      );
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><link rel="stylesheet" href="a.css"></head><body><section class="c-0"><p>x</p></section></body></html>`,
      );
      const out = join(dir, "out");
      const res = await buildProject({ html: join(dir, "index.html"), target: "next", out });
      if ("error" in res) throw new Error(res.error);
      const remoteWarnings = res.warnings.filter((w) => w.includes("remote CSS @import retained"));
      expect(remoteWarnings.length).toBeGreaterThanOrEqual(2);
      expect(remoteWarnings.some((w) => w.includes("https://cdn.test/font.css"))).toBe(true);
      expect(remoteWarnings.some((w) => w.length <= 500 && w.endsWith("..."))).toBe(true);
      for (const w of res.warnings) {
        expect(w).not.toContain("user:pass");
        expect(w).not.toContain("token=secret");
        expect(w.length).toBeLessThanOrEqual(500);
      }
      const css = readFileSync(join(out, "app", "globals.css"), "utf8");
      expect(css).toContain('@import "https://user:pass@cdn.test/font.css?token=secret" screen;');
      expect(css).toContain(`@import "${longUrl}";`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("srcset/poster/image-set asset collection and rewrite", () => {
  const html = `<!doctype html><html><head><style>
.c-0 .hero { background-image: image-set(url("./assets/hero-1x.png") 1x, "./assets/hero-2x.png" 2x); }
</style></head><body>
<section class="c-0">
<img src="./assets/small.png" srcset="./assets/small.png 1x, ./assets/large.png 2x" alt="">
<picture><source srcset="./assets/p1.webp 1x, ./assets/p2.webp 2x" type="image/webp"><img src="./assets/fallback.jpg" alt=""></picture>
<video poster="./assets/poster.jpg" src="./assets/clip.mp4"></video>
<img srcset="./assets/gone@2x.png 2x, ../escape.png 3x" alt="">
</section></body></html>`;

  it("collects multi-candidate srcset, poster, and image-set URLs in document order", () => {
    expect(splitBuild(html).assetRefs).toEqual([
      "./assets/hero-1x.png",
      "./assets/hero-2x.png",
      "./assets/small.png",
      "./assets/large.png",
      "./assets/p1.webp",
      "./assets/p2.webp",
      "./assets/fallback.jpg",
      "./assets/poster.jpg",
      "./assets/clip.mp4",
      "./assets/gone@2x.png",
    ]);
  });

  it("collects image-set URLs from copied CSS text, with the same rejected-ref policy", () => {
    expect(
      collectTextAssetRefs('.x { background-image: image-set(url("a.png") 1x, "b@2x.png" 2x); }', false),
    ).toEqual({ refs: ["a.png", "b@2x.png"], rejected: [] });
    expect(
      collectTextAssetRefs('.x { background: image-set(url(../bad.png) 1x, "fonts/missing" 2x); }', false),
    ).toEqual({ refs: [], rejected: ["../bad.png", "fonts/missing"] });
    expect(
      collectTextAssetRefs('const srcset = "assets/a.png 1x, assets/b.png 2x";', true).refs,
    ).toEqual(["assets/a.png", "assets/b.png"]);
  });

  it("copies every candidate and rebases image-set in each target's CSS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-assets-"));
    try {
      mkdirSync(join(dir, "assets"));
      const expected = [
        "hero-1x.png",
        "hero-2x.png",
        "small.png",
        "large.png",
        "p1.webp",
        "p2.webp",
        "fallback.jpg",
        "poster.jpg",
        "clip.mp4",
      ];
      for (const name of expected) writeFileSync(join(dir, "assets", name), `bytes:${name}`);
      writeFileSync(join(dir, "index.html"), html);
      for (const target of ["vite", "astro", "next"] as const) {
        const out = join(dir, target);
        const res = await buildProject({ html: join(dir, "index.html"), target, out });
        if ("error" in res) throw new Error(res.error);
        expect(res.warnings.filter((w) => w.includes("asset not found"))).toEqual([
          "asset not found: ./assets/gone@2x.png",
        ]);
        const base = target === "vite" ? out : join(out, "public");
        for (const name of expected) {
          expect(existsSync(join(base, "assets", name)), `${target}:${name}`).toBe(true);
        }
        const files = byPath(emitForTarget(target, html));
        const css = target === "next" ? files["app/globals.css"] ?? "" : files["src/styles/site.css"] ?? "";
        const prefix = target === "vite" ? "../../" : "/";
        expect(css).toContain(`url("${prefix}assets/hero-1x.png")`);
        expect(css).toContain(`"${prefix}assets/hero-2x.png"`);
        if (target === "next") {
          const comp = files["components/Section01.tsx"] ?? "";
          expect(comp).toContain('srcSet="/assets/small.png 1x, /assets/large.png 2x"');
          expect(comp).toContain('poster="/assets/poster.jpg"');
          expect(comp).toContain('srcSet="/assets/gone@2x.png 2x, ../escape.png 3x"');
        } else if (target === "vite") {
          const index = readFileSync(join(out, "index.html"), "utf8");
          expect(index).toContain('srcset="./assets/small.png 1x, ./assets/large.png 2x"');
          expect(index).toContain('poster="./assets/poster.jpg"');
        } else {
          const section = readFileSync(join(out, "src", "components", "Section01.astro"), "utf8");
          expect(section).toContain('srcset="./assets/small.png 1x, ./assets/large.png 2x"');
          expect(section).toContain('poster="./assets/poster.jpg"');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports missing srcset candidates consistently and honors skip refs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-bp-assets-skip-"));
    try {
      mkdirSync(join(dir, "assets"));
      writeFileSync(join(dir, "assets", "skip.png"), "skip");
      const out = join(dir, "out");
      const res = await copyAssets(
        '<img srcset="./assets/skip.png 1x, ./assets/missing.png 2x">',
        dir,
        out,
        { skip: ["./assets/skip.png"] },
      );
      expect(res.copied).toEqual([]);
      expect(res.missing).toEqual(["./assets/missing.png"]);
      expect(existsSync(join(out, "assets", "skip.png"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const emitForTarget = (target: "vite" | "astro" | "next", source: string) => {
  const split = splitBuild(source);
  return target === "vite"
    ? emitVite(split, "unused", "x").files
    : target === "astro"
      ? emitAstro(split, "unused", "x").files
      : emitNext(split, "unused", "x").files;
};

describe("cascade order across former bucket boundaries", () => {
  it("preserves source order in emitted rebuild CSS for all targets", () => {
    const source = readFileSync(join(FIXTURES, "cascade-rebuild.html"), "utf8");
    const split = splitBuild(source);
    expect(split.styles.siteCss.indexOf(".c-0 p { color: rgb(4, 5, 6); }")).toBeLessThan(
      split.styles.siteCss.indexOf("p.lead { color: rgb(9, 8, 7); }"),
    );
    const vite = byPath(emitForTarget("vite", source));
    const astro = byPath(emitForTarget("astro", source));
    const next = byPath(emitForTarget("next", source));
    for (const css of [vite["src/styles/site.css"] ?? "", astro["src/styles/site.css"] ?? "", next["app/globals.css"] ?? ""]) {
      expect(ordered(order(css, [
        ".c-0 p { color: rgb(4, 5, 6); }",
        "p.lead { color: rgb(9, 8, 7); }",
        "@media (min-width: 700px) { .c-0 p { color: rgb(10, 11, 12); } }",
      ]))).toBe(true);
    }
  });

  it("keeps conditioned :root wrappers and source order in emitted CSS", () => {
    const source = readFileSync(join(FIXTURES, "root-conditions-rebuild.html"), "utf8");
    const split = splitBuild(source);
    expect(split.styles.tokensCss).toContain("@media (min-width: 700px) { :root { --ink: rgb(9, 8, 7); } }");
    expect(split.styles.tokensCss).toContain("@supports (display: grid) { :root { --sup: rgb(7, 8, 9); } }");
    expect(split.styles.tokensCss).toContain(
      "@layer base { :root { --layer: rgb(5, 6, 7); --layer-only: rgb(4, 5, 6); } }",
    );
    const next = byPath(emitForTarget("next", source));
    const css = next["app/globals.css"] ?? "";
    expect(css).toContain("@media (min-width: 700px) { :root { --ink: rgb(9, 8, 7); } }");
    expect(css).toContain("@supports (display: grid) { :root { --sup: rgb(7, 8, 9); } }");
    expect(css).toContain("@layer base { :root { --layer: rgb(5, 6, 7); --layer-only: rgb(4, 5, 6); } }");
  });
});
