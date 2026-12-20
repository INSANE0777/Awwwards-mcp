import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emitAstro, emitVite, splitBuild, splitStyles } from "../src/build-project.js";
import { emitNext } from "../src/emit-next.js";

const FIXTURES = join(__dirname, "fixtures", "build-project");
const rebuild = readFileSync(join(FIXTURES, "media-rebuild.html"), "utf8");
const rehost = readFileSync(join(FIXTURES, "media-rehost.html"), "utf8");

const byPath = (files: Array<{ path: string; content: string }>) =>
  Object.fromEntries(files.map((f) => [f.path, f.content]));

const order = (text: string, needles: string[]): number[] => needles.map((needle) => text.indexOf(needle));

const MEDIA_HERO = "@media (min-width: 700px) { .c-0 .hero { color: rgb(9, 8, 7); } }";
const BASE_HERO = ".c-0 .hero { color: rgb(1, 2, 3); }";
const BASE_TAIL = ".c-0 .tail { color: rgb(40, 40, 40); }";
const LATE_TAIL = ".c-0 .tail { color: rgb(50, 50, 50); }";

const REHOST_MEDIA_HERO = "@media (min-width: 700px) { .hero { color: rgb(9, 8, 7); } }";
const REHOST_BASE_HERO = ".hero { color: rgb(1, 2, 3); }";
const REHOST_BASE_TAIL = ".tail { color: rgb(40, 40, 40); }";
const REHOST_LATE_TAIL = ".tail { color: rgb(50, 50, 50); }";

describe("S1 conditional CSS: <style media>", () => {
  it("keeps the media condition and cascade order in the rebuild section bucket", () => {
    const styles = splitBuild(rebuild).styles;
    const section = styles.perSection.get("c-0") ?? "";
    expect(section).toContain(MEDIA_HERO);
    const positions = order(section, [BASE_HERO, BASE_TAIL, MEDIA_HERO, LATE_TAIL]);
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)))).toBe(true);
    expect(styles.sharedCss).toBe("");
  });

  it("keeps the media condition and cascade order in rehost site.css", () => {
    const styles = splitBuild(rehost).styles;
    expect(styles.siteCss).toContain(REHOST_MEDIA_HERO);
    const positions = order(styles.siteCss, [
      REHOST_BASE_HERO,
      REHOST_BASE_TAIL,
      REHOST_MEDIA_HERO,
      REHOST_LATE_TAIL,
    ]);
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)))).toBe(true);
  });

  it("Vite rebuild output carries the conditional rule after its base rule", () => {
    const files = byPath(emitVite(splitBuild(rebuild), "unused", "x").files);
    const css = files["src/styles/site.css"] ?? "";
    expect(css).toContain(MEDIA_HERO);
    expect(css).toContain(LATE_TAIL);
    const main = files["src/main.js"] ?? "";
    expect(main).toContain('import "./styles/site.css";');
  });

  it("Astro rebuild output carries the conditional rule and imports its stylesheet", () => {
    const files = byPath(emitAstro(splitBuild(rebuild), "unused", "x").files);
    const css = files["src/styles/site.css"] ?? "";
    expect(css).toContain(MEDIA_HERO);
    expect(css).toContain(LATE_TAIL);
    expect(files["src/pages/index.astro"] ?? "").toContain('import "../styles/site.css";');
  });

  it("Next rebuild output carries the conditional rule in globals.css in source order", () => {
    const files = byPath(emitNext(splitBuild(rebuild), "unused", "x").files);
    const css = files["app/globals.css"] ?? "";
    expect(css).toContain(MEDIA_HERO);
    expect(css).toContain(LATE_TAIL);
    const positions = order(css, [BASE_HERO, BASE_TAIL, MEDIA_HERO, LATE_TAIL]);
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)))).toBe(true);
  });

  it("Vite, Astro and Next rehost outputs keep the conditional site.css order", () => {
    const split = splitBuild(rehost);
    const vite = byPath(emitVite(split, "unused", "x").files);
    const astro = byPath(emitAstro(split, "unused", "x").files);
    const next = byPath(emitNext(split, "unused", "x").files);
    for (const css of [vite["src/styles/site.css"], astro["src/styles/site.css"], next["styles/site.css"]]) {
      expect(css).toContain(REHOST_MEDIA_HERO);
      expect(css).toContain(REHOST_LATE_TAIL);
      const positions = order(css ?? "", [
        REHOST_BASE_HERO,
        REHOST_BASE_TAIL,
        REHOST_MEDIA_HERO,
        REHOST_LATE_TAIL,
      ]);
      expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)))).toBe(true);
    }
    expect(vite["src/main.js"]).toContain('import "./styles/site.css";');
    expect(astro["src/pages/index.astro"]).toContain('import "../styles/site.css";');
    expect(next["app/layout.tsx"]).toContain('import "../styles/site.css";');
  });

  it("Next section markup preserves style media attributes without misreading data-media", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><style data-media="print" media="screen and (min-width&#58; 700px)" onload="window.__pwned=1">.c-0 .hero { color: rgb(9, 8, 7); }</style><h1 class="hero">Hero</h1></section></body></html>`;
    const files = byPath(emitNext(splitBuild(html), "unused", "x").files);
    const section = files["components/Section01.tsx"] ?? "";
    expect(section).toContain('media={"screen and (min-width: 700px)"}');
    expect(section).not.toContain('media={"print"}');
    expect(section).not.toContain("onload");
    expect(files["app/globals.css"]).toContain(
      "@media screen and (min-width: 700px) { .c-0 .hero { color: rgb(9, 8, 7); } }",
    );
  });

  it("keeps escaped semicolons in selectors intact", () => {
    const styles = splitStyles(
      '<style>.name\\;part { color: red; } .next { color: blue; }</style>',
    );
    expect(styles.siteCss).toBe(".name\\;part { color: red; }\n.next { color: blue; }");
  });

  it("keeps anonymous @layer blocks whole and keeps braces in quoted declarations", () => {
    const anonymous = splitStyles(
      '<style media="(min-width: 700px)">@layer { .c-0 .hero { color: red; } .c-0 .other { color: blue; } }</style>',
      ["c-0"],
    );
    expect(anonymous.siteCss).toBe(
      "@media (min-width: 700px) { @layer { .c-0 .hero { color: red; } .c-0 .other { color: blue; } } }",
    );
    expect(anonymous.perSection.get("c-0")).toBeUndefined();

    const quoted = splitStyles(
      '<style>.a::after { content: "{"; color: red; } .b { color: blue; } @layer base, theme;</style>',
    );
    expect(quoted.siteCss).toContain('.a::after { content: "{"; color: red; }');
    expect(quoted.siteCss).toContain(".b { color: blue; }");
    expect(quoted.siteCss).toContain("@layer base, theme;");
  });

  it("keeps media-tagged :root rules in tokensCss order relative to unconditional :root", () => {
    const styles = splitStyles(
      '<style media="(max-width: 600px)">:root { --ink: blue; }</style><style>:root { --ink: red; }</style>',
    );
    const conditional = styles.tokensCss.indexOf("@media (max-width: 600px) { :root { --ink: blue; } }");
    const unconditional = styles.tokensCss.indexOf(":root { --ink: red; }");
    expect(conditional).toBeGreaterThanOrEqual(0);
    expect(unconditional).toBeGreaterThan(conditional);
    expect(styles.siteCss).not.toContain(":root");
  });

  it("keeps enclosing @media/@supports/@layer wrappers on conditioned :root rules in source order", () => {
    const styles = splitStyles(
      `<style>
        :root { --ink: rgb(1, 2, 3); }
        @media (min-width: 700px) { :root { --ink: rgb(9, 8, 7); } }
        @supports (display: grid) { :root { --sup: rgb(7, 8, 9); } }
        @layer base { :root { --layer: rgb(5, 6, 7); } }
        @media (min-width: 700px) { @supports (display: grid) { :root { --both: rgb(2, 3, 4); } } }
      </style>`,
    );
    expect(styles.tokensCss).toContain("@media (min-width: 700px) { :root { --ink: rgb(9, 8, 7); } }");
    expect(styles.tokensCss).toContain("@supports (display: grid) { :root { --sup: rgb(7, 8, 9); } }");
    expect(styles.tokensCss).toContain("@layer base { :root { --layer: rgb(5, 6, 7); } }");
    expect(styles.tokensCss).toContain(
      "@media (min-width: 700px) { @supports (display: grid) { :root { --both: rgb(2, 3, 4); } } }",
    );
    const positions = order(styles.tokensCss, [
      ":root { --ink: rgb(1, 2, 3); }",
      "@media (min-width: 700px) { :root { --ink: rgb(9, 8, 7); } }",
      "@supports (display: grid) { :root { --sup: rgb(7, 8, 9); } }",
      "@layer base { :root { --layer: rgb(5, 6, 7); } }",
    ]);
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)))).toBe(true);
    expect(styles.siteCss).not.toContain(":root");
    // Conditional-before-unconditional source order stays intact.
    const ordered = splitStyles(
      '<style>@supports (display: grid) { :root { --x: rgb(1, 2, 3); } } :root { --x: rgb(4, 5, 6); }</style>',
    );
    expect(ordered.tokensCss.indexOf("@supports")).toBeLessThan(ordered.tokensCss.indexOf(":root { --x: rgb(4, 5, 6); }"));
    // A leading @layer order statement travels with extracted layered tokens.
    const layered = splitStyles(
      "<style>@layer theme, base; @layer base { :root { --x: rgb(1, 2, 3); } } @layer theme { :root { --x: rgb(4, 5, 6); } }</style>",
    );
    expect(layered.tokensCss.startsWith("@layer theme, base;")).toBe(true);
    expect(layered.tokensCss.indexOf("@layer base {")).toBeLessThan(layered.tokensCss.indexOf("@layer theme {"));
  });

  it("does not rebucket pre-existing @media rules from plain <style> blocks", () => {
    const styles = splitStyles(
      '<style>@media (min-width: 700px) { .c-0 .hero { color: red; } } .c-0 .tail { color: blue; }</style>',
      ["c-0"],
    );
    expect(styles.perSection.get("c-0")).toContain(".c-0 .tail { color: blue; }");
    expect(styles.perSection.get("c-0")).not.toContain("@media");
    expect(styles.sharedCss).toContain("@media (min-width: 700px) { .c-0 .hero { color: red; } }");
  });

  it("keeps nested conditional at-rules inside media-tagged blocks in shared order", () => {
    const styles = splitStyles(
      '<style media="screen">@supports (display: grid) { .c-0 .hero { color: green; } } .after { color: red; }</style>',
      ["c-0"],
    );
    expect(styles.perSection.get("c-0")).toBeUndefined();
    const nested = "@media screen { @supports (display: grid) { .c-0 .hero { color: green; } } }";
    const positions = order(styles.sharedCss, [nested, ".after { color: red; }"]);
    expect(positions.every((p, i) => p >= 0 && (i === 0 || p > (positions[i - 1] ?? -1)))).toBe(true);
  });

  it("reads style media only from real attributes, not quoted attribute values", () => {
    const quoted = splitStyles(
      `<style data-label="preview media='print'" data-note="x media=screen">.x { color: red; }</style>`,
    );
    expect(quoted.siteCss).toBe(".x { color: red; }");

    const real = splitStyles(
      `<style data-label="preview media='print'" media="screen">.x { color: red; }</style>`,
    );
    expect(real.siteCss).toBe("@media screen { .x { color: red; } }");
  });

  it("parenthesizes compound or conditions when combining import media", () => {
    const screen = splitStyles(
      '<style media="screen">@import "a.css" (min-width: 700px) or (orientation: landscape); .x { color: red; }</style>',
    );
    expect(screen.siteCss).toContain(
      '@import "a.css" screen and ((min-width: 700px) or (orientation: landscape));',
    );
    const outerOr = splitStyles(
      '<style media="(min-width: 700px) or (orientation: landscape)">@import "b.css" print; .x { color: red; }</style>',
    );
    expect(outerOr.siteCss).toContain(
      '@import "b.css" print and ((min-width: 700px) or (orientation: landscape));',
    );
  });

  it("combines import media with the style media type first", () => {
    const screen = splitStyles(
      '<style media="screen">@import "theme.css" (min-width: 700px); .x { color: red; }</style>',
    );
    expect(screen.siteCss).toContain('@import "theme.css" screen and (min-width: 700px);');
    const feature = splitStyles(
      '<style media="(max-width: 600px)">@import "a.css" print; .x { color: red; }</style>',
    );
    expect(feature.siteCss).toContain('@import "a.css" print and (max-width: 600px);');
    const plain = splitStyles('<style media="screen">@import "plain.css"; .x { color: red; }</style>');
    expect(plain.siteCss).toContain('@import "plain.css" screen;');
  });

  it("falls back to unconditional for unbalanced media attributes", () => {
    for (const media of ["(min-width: 700px", "(min-width: 700px))", '"(min-width: 700px)']) {
      const styles = splitStyles(`<style media='${media}'>.x { color: red; }</style>`);
      expect(styles.siteCss).toBe(".x { color: red; }");
    }
  });

  it("treats media=all and empty values as unconditional", () => {
    const styles = splitStyles(
      '<style media="all">.x { color: red; }</style><style media="">.y { color: blue; }</style>',
    );
    expect(styles.siteCss).toContain(".x { color: red; }");
    expect(styles.siteCss).toContain(".y { color: blue; }");
    expect(styles.siteCss).not.toContain("@media all");
  });

  it("keeps nested @media inside a media-tagged block conditional on both queries", () => {
    const styles = splitStyles(
      '<style media="(min-width: 700px)">@media (prefers-reduced-motion: reduce) { .hero { color: red; } }</style>',
    );
    expect(styles.siteCss).toBe(
      "@media (min-width: 700px) { @media (prefers-reduced-motion: reduce) { .hero { color: red; } } }",
    );
  });

  it("falls back to unconditional for unsupported media attribute values", () => {
    const styles = splitStyles('<style media="screen; } body { display: none">.x { color: red; }</style>');
    expect(styles.siteCss).toBe(".x { color: red; }");
    expect(styles.siteCss).not.toContain("body { display: none");
  });
});
