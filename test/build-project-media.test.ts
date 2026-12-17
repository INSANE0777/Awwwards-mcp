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
    const css = files["src/styles/section-1.css"] ?? "";
    expect(css).toContain(MEDIA_HERO);
    expect(css).toContain(LATE_TAIL);
    const main = files["src/main.js"] ?? "";
    expect(main).toContain('import "./styles/section-1.css";');
  });

  it("Astro rebuild output carries the conditional rule and imports its stylesheet", () => {
    const files = byPath(emitAstro(splitBuild(rebuild), "unused", "x").files);
    const css = files["src/styles/section-1.css"] ?? "";
    expect(css).toContain(MEDIA_HERO);
    expect(css).toContain(LATE_TAIL);
    expect(files["src/pages/index.astro"] ?? "").toContain('import "../styles/section-1.css";');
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

  it("Next section markup preserves media on inline style tags and drops other style attributes", () => {
    const html = `<!doctype html><html><head><title>x</title></head><body><section class="c-0"><style media="(min-width: 700px)" onload="window.__pwned=1">.c-0 .hero { color: rgb(9, 8, 7); }</style><h1 class="hero">Hero</h1></section></body></html>`;
    const files = byPath(emitNext(splitBuild(html), "unused", "x").files);
    const section = files["components/Section01.tsx"] ?? "";
    expect(section).toContain('media={"(min-width: 700px)"}');
    expect(section).not.toContain("onload");
    expect(files["app/globals.css"]).toContain(
      "@media (min-width: 700px) { .c-0 .hero { color: rgb(9, 8, 7); } }",
    );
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
