import { describe, expect, it } from "vitest";
import ts from "typescript";
import { buildGsapStub, normalizeEase } from "../src/gsap-stub.js";

// Lenient fixtures mirroring the ScrollCensus RawAnim / ScrollCensus shapes.
// The builder takes unknown args, so these are plain structural objects.
const anim = (over: Record<string, unknown> = {}) => ({
  selector: ".hero-copy",
  tag: "div",
  props: ["opacity", "transform"],
  durationMs: 500,
  delayMs: null,
  easing: "power1.out",
  trigger: "gsap-scrolltrigger",
  scrub: false,
  pin: false,
  svgStroke: false,
  ...over,
});

const census = (anims: unknown[] = [], over: Record<string, unknown> = {}) => ({
  url: "https://example.com",
  capturedAt: 0,
  counts: {},
  anims,
  svgStrokes: [],
  nativeScrollTimelines: 0,
  reducedMotion: false,
  ...over,
});

describe("normalizeEase", () => {
  it("maps the css-ease bezier to power2.out", () => {
    expect(normalizeEase("cubic-bezier(0.25, 0.1, 0.25, 1)")).toBe("power2.out");
  });

  it("passes gsap tokens through (restoring camelCase)", () => {
    expect(normalizeEase("power4.inOut")).toBe("power4.inOut");
    expect(normalizeEase("power4.inout")).toBe("power4.inOut");
  });

  it("falls back on non-gsap keywords and garbage", () => {
    expect(normalizeEase("linear")).toBe("power2.out");
    expect(normalizeEase("garbage!!")).toBe("power2.out");
    expect(normalizeEase("")).toBe("power2.out");
    expect(normalizeEase(null)).toBe("power2.out");
  });

  it("survives float noise via 1-decimal rounding and non-finite beziers via fallback", () => {
    expect(normalizeEase("cubic-bezier(0.3000000001, 0, 0.2, 1)")).toBe("power3.out");
    expect(normalizeEase("cubic-bezier(0, 0, oops, 1)")).toBe("power2.out");
  });
});

describe("buildGsapStub", () => {
  it("builds one timeline per usable census anim with scrub/pin/duration/ease", () => {
    const html = buildGsapStub(
      null,
      census([
        anim({ selector: ".hero", scrub: true, pin: true, durationMs: 760, easing: "power1.out" }),
        anim({ selector: ".strip" }),
      ]),
    );
    expect(html).toContain("gsap.registerPlugin(ScrollTrigger)");
    expect(html).toContain("scrub: true");
    expect(html).toContain("pin: true");
    expect(html).toContain("duration: 0.76");
    expect(html).toContain("power1.out");
    expect(html).toContain('start: "top 80%"');
    // selector embedded via jsStr (double-quoted literal)
    expect(html).toContain('".hero"');
    expect(html).toContain('".strip"');
  });

  it("notes svg stroke anims", () => {
    const html = buildGsapStub(null, census([anim({ selector: ".logo", svgStroke: true })]));
    expect(html).toContain("svg stroke draw");
  });

  it("adds the camera module only when canvasW>0 and >=2 snapshots", () => {
    const grid = {
      id: "pose-grid-v1",
      url: "https://example.com",
      steps: 2,
      canvasSelector: "#gl",
      canvasW: 1200,
      canvasH: 600,
      snapshots: [{ scrollRatio: 0 }, { scrollRatio: 1 }],
    };
    const on = buildGsapStub(grid, census());
    expect(on).toContain("esm.sh/three");
    expect(on).toContain("POSE_KEYS");
    // synthesized anchors from scroll ratios: y=r*2.5, z=12-r*4
    expect(on).toContain('"y":2.5');
    expect(on).toContain('"z":8');

    const off = buildGsapStub({ ...grid, canvasW: 0 }, census());
    expect(off).not.toContain("esm.sh/three");
  });

  it("always guards reduced motion", () => {
    const plain = buildGsapStub(null, census());
    expect(plain).toContain("@media (prefers-reduced-motion: reduce)");
    expect(plain).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
    const honored = buildGsapStub(null, census([], { reducedMotion: true }));
    expect(honored).toContain("census: source already honors reduced motion");
  });

  it("never throws on empty inputs and still builds a valid page", () => {
    const html = buildGsapStub(null, null);
    expect(html).toContain("no usable scroll-census anims");
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html.trimEnd().endsWith("</html>")).toBe(true);
  });

  it("neutralizes `<` in selectors so a hostile value cannot close the script tag", () => {
    const html = buildGsapStub(null, census([anim({ selector: "<img src=x onerror=alert(1)>" })]));
    expect(html).toContain("\\u003cimg src=x");
    expect(html).not.toContain("<img src=x");
  });

  it("neutralizes newlines and angle brackets in comment-borne census fields", () => {
    const payload = "\rX\nB\u2028C\u2029D</script><script>";
    const html = buildGsapStub(
      null,
      census([
        anim({
          selector: ".hero",
          trigger: payload,
          props: [payload],
        }),
      ]),
    );
    expect(html).not.toContain("\rX");
    expect(html).not.toContain("X\nB");
    expect(html).not.toContain("B\u2028C");
    expect(html).not.toContain("C\u2029D");
    expect(html).not.toContain("</script><script>");
    expect(html).toContain("\\u003c/script\\u003e");
  });

  it("neutralizes all line terminators in the camera-source comment", () => {
    const html = buildGsapStub(
      {
        canvasW: 100,
        canvasH: 100,
        canvasSelector: "\rA\nB\u2028C\u2029D</script><script>",
        snapshots: [{ scrollRatio: 0 }, { scrollRatio: 1 }],
      },
      census(),
    );
    expect(html).not.toContain("\rA");
    expect(html).not.toContain("A\nB");
    expect(html).not.toContain("B\u2028C");
    expect(html).not.toContain("C\u2029D");
    expect(html).not.toContain("</script><script>");
    expect(html).toContain("\\u003c/script\\u003e");
  });

  it("is byte-deterministic for identical inputs", () => {
    const a = buildGsapStub(null, census([anim()]));
    const b = buildGsapStub(null, census([anim()]));
    expect(a).toBe(b);
  });

  it("never emits eval(", () => {
    const html = buildGsapStub(
      { canvasW: 100, canvasH: 100, snapshots: [{ scrollRatio: 0 }, { scrollRatio: 1 }] },
      census([anim()]),
    );
    expect(html.includes("eval(")).toBe(false);
  });

  // B1: measured scrub curves (ScrubCurve in census.ts, field names copied verbatim).
  describe("measured scrub curves", () => {
    const curve = (over: Record<string, unknown> = {}) => ({
      selector: ".hero",
      startPx: 120,
      endPx: 1500,
      steps: [
        { scrollY: 120, progress: 0, transform: "translateY(0px)" },
        { scrollY: 800, progress: 0.5, transform: "translateY(60px)" },
        // consecutive duplicate → collapsed into one .to()
        { scrollY: 1500, progress: 1, transform: "translateY(60px)" },
      ],
      ...over,
    });

    it("neutralizes all line terminators and angle brackets in measured-selector comments", () => {
      const selector = "\rA\nB\u2028C\u2029D</script><script>";
      const html = buildGsapStub(
        null,
        census([anim({ selector: ".hero", scrub: true })], {
          scrubCurves: [curve({ selector })],
        }),
      );
      expect(html).not.toContain("\rA");
      expect(html).not.toContain("A\nB");
      expect(html).not.toContain("B\u2028C");
      expect(html).not.toContain("C\u2029D");
      expect(html).not.toContain("</script><script>");
      expect(html).toContain("\\u003c/script\\u003e");
    });

    it("emits a scrub timeline per curve with per-step measured .to() transforms", () => {
      const html = buildGsapStub(
        null,
        census([anim({ selector: ".hero", scrub: true })], { scrubCurves: [curve()] }),
      );
      expect(html).toContain("// measured scrub curve: .hero 120->1500");
      expect(html).toContain('scrub: true');
      expect(html).toContain('.to(".hero", { transform: "translateY(0px)" })');
      expect(html).toContain('.to(".hero", { transform: "translateY(60px)" })');
      expect((html.match(/\.to\("\.hero"/g) ?? []).length).toBe(2);
    });

    it("supersedes the guessed census timeline when measured transforms exist", () => {
      const html = buildGsapStub(
        null,
        census(
          [anim({ selector: ".hero", scrub: true }), anim({ selector: ".strip" })],
          { scrubCurves: [curve()] },
        ),
      );
      // measured .hero + census .strip; the guessed scrub timeline is gone
      expect((html.match(/gsap\.timeline/g) ?? []).length).toBe(2);
      expect(html).toContain(".from(\".strip\"");
      expect(html).not.toContain(".from(\".hero\"");
    });

    it("falls back to the census pattern when a curve has no measured transforms", () => {
      const html = buildGsapStub(
        null,
        census([], { scrubCurves: [curve({ steps: [{ scrollY: 0, progress: 0, transform: null }] })] }),
      );
      expect(html).toContain("// measured scrub curve: .hero 120->1500");
      expect(html).toContain('.from(".hero", { opacity: 0, y: 40 });');
      expect(html).not.toContain('.to(".hero"');
    });

    // D2 grab-bag: superseding a pinned census row must not silently unpin —
    // the measured scrub timeline inherits pin:true.
    it("carries pin:true onto the measured scrub timeline when the superseded census row was pinned", () => {
      const html = buildGsapStub(
        null,
        census([anim({ selector: ".hero", scrub: true, pin: true })], { scrubCurves: [curve()] }),
      );
      // the census timeline was superseded (guessed tween gone)…
      expect(html).not.toContain('.from(".hero"');
      expect((html.match(/gsap\.timeline/g) ?? []).length).toBe(1);
      // …but the measured config still pins the section.
      expect(html).toContain('start: "top 80%", scrub: true, pin: true');
      // an unpinned curve carries no pin flag
      const unpinned = buildGsapStub(
        null,
        census([anim({ selector: ".hero", scrub: true })], { scrubCurves: [curve()] }),
      );
      expect(unpinned).not.toContain("pin: true");
    });

    it("is byte-identical when scrubCurves is absent or empty", () => {
      const pack = census([anim()]);
      expect(buildGsapStub(null, pack)).not.toContain("measured scrub curve");
      expect(buildGsapStub(null, pack)).toBe(buildGsapStub(null, { ...pack, scrubCurves: [] }));
    });
  });

  describe("observed scroll motion", () => {
    const track = (over: Record<string, unknown> = {}) => ({
      selector: "#a .title",
      tag: "h1",
      props: ["opacity", "transform"],
      startPx: 0,
      endPx: 900,
      scrub: true,
      pin: true,
      source: "observed",
      keyframes: [
        { progress: 0, styles: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" } },
        { progress: 1, styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" } },
      ],
      ...over,
    });
    const observed = (tracks: unknown[] = [track()], groups: unknown[] = []) => ({
      scrollMode: "document",
      maxScrollPx: 3000,
      steps: 21,
      candidateCount: tracks.length,
      changedCount: tracks.length,
      tracks,
      groups,
      truncated: false,
      limitations: [],
    });

    it("appends real GSAP timelines from observed tracks with start/end/scrub/pin", () => {
      const html = buildGsapStub(null, census([anim({ selector: ".strip" })], { observed: observed() }));
      expect(html).toContain("gsap.registerPlugin(ScrollTrigger)");
      expect(html).toContain('matchMedia("(prefers-reduced-motion: reduce)")');
      // existing census timeline preserved
      expect(html).toContain('".strip"');
      expect(html).toContain("// observed motion: #a .title 0->900");
      expect(html).toContain('gsap.timeline({');
      expect(html).toContain('trigger: "#a .title"');
      expect(html).toContain("start: 0");
      expect(html).toContain("end: 900");
      expect(html).toContain("scrub: true");
      expect(html).toContain("pin: true");
      expect(html).toContain('.fromTo("#a .title"');
      expect(html).toContain("y: 40");
      expect(html).toContain("y: 0");
    });

    it("accepts observed under scrollCensus.raw and synthesizes enter timelines", () => {
      const enter = track({
        selector: ".hero",
        scrub: false,
        pin: false,
        startPx: 120,
        endPx: 1600,
        keyframes: [
          { progress: 0, styles: { opacity: "0" } },
          { progress: 1, styles: { opacity: "1" } },
        ],
      });
      const html = buildGsapStub(null, census([], { raw: { observed: observed([enter]) } }));
      expect(html).toContain('trigger: ".hero"');
      expect(html).toContain("start: 120");
      expect(html).toContain("end: 1600");
      expect(html).toContain('toggleActions: "play none none reverse"');
      expect(html).toContain('.fromTo(".hero", { opacity: "0" }, { opacity: "1", duration: 0.6, ease: "power2.out" });');
      expect(html).not.toContain("scrub: true");
      expect(html).not.toContain("pin: true");
    });

    it("caps observed tracks and keyframes through the shared normalizer", () => {
      const many = Array.from({ length: 65 }, (_, i) =>
        track({
          selector: `.obs-${i}`,
          keyframes: [0, 0.2, 0.4, 0.6, 0.8, 1, 1].map((p) => ({ progress: p, styles: { opacity: String(p) } })),
        }),
      );
      const html = buildGsapStub(null, census([], { observed: observed(many) }));
      expect((html.match(/\/\/ observed motion:/g) ?? []).length).toBe(60);
      expect((html.match(/gsap\.timeline/g) ?? []).length).toBe(60);
    });

    it("escapes hostile observed selectors and style values inside the inline script", () => {
      const hostile = track({
        selector: "</script><script>alert(1)</script>",
        keyframes: [
          { progress: 0, styles: { backgroundImage: "url(</script><script>)" } },
          { progress: 1, styles: { backgroundImage: "url(</script><script>)" } },
        ],
      });
      const html = buildGsapStub(null, census([], { observed: observed([hostile]) }));
      expect(html).not.toContain("</script><script>alert(1)");
      expect(html).not.toContain("<script>alert(1)");
      expect(html).toContain("\\u003c/script\\u003e");
      expect(html).toContain("\\u003cscript");
    });

    it("stays byte-deterministic with observed tracks", () => {
      const pack = census([], { observed: observed() });
      expect(buildGsapStub(null, pack)).toBe(buildGsapStub(null, pack));
    });

    it("maps element scrollMode to window scroll in the standalone stub", () => {
      const element = buildGsapStub(
        null,
        census([], { observed: { ...observed(), scrollMode: "element", scrollRoot: "div#scroller" } }),
      );
      expect(element).not.toContain("scroller");
      expect(element).not.toContain("div#scroller");
      expect(element).toContain('trigger: "#a .title"');
      expect(element).toContain('.fromTo("#a .title"');
      expect(element).toContain("scrub: true");
      expect(element).toContain("pin: true");
      const inlineScripts = [...element.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
      expect(inlineScripts).toHaveLength(1);
      const script = inlineScripts[0]!;
      expect(script).not.toContain("scroller");
      expect(script).not.toContain("querySelector");
      const transpiled = ts.transpileModule(script, {
        fileName: "stub.js",
        reportDiagnostics: true,
        compilerOptions: { allowJs: true, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
      });
      expect(
        (transpiled.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error),
      ).toEqual([]);
      for (const documentMock of [
        { querySelector: () => null },
        {
          querySelector: () => {
            throw new Error("bad selector");
          },
        },
      ]) {
        const configs: Record<string, unknown>[] = [];
        const gsap = {
          registerPlugin() {},
          timeline(config: unknown) {
            configs.push(config as Record<string, unknown>);
            const tl = {
              fromTo() {
                return tl;
              },
              to() {
                return tl;
              },
              from() {
                return tl;
              },
            };
            return tl;
          },
        };
        const windowMock = { matchMedia: () => ({ matches: false }) };
        const ScrollTrigger = { refresh() {} };
        expect(() =>
          new Function("gsap", "ScrollTrigger", "window", "document", transpiled.outputText)(
            gsap,
            ScrollTrigger,
            windowMock,
            documentMock,
          ),
        ).not.toThrow();
        expect(configs.length).toBeGreaterThan(0);
        expect(
          (configs[0] as { scrollTrigger: Record<string, unknown> }).scrollTrigger,
        ).not.toHaveProperty("scroller");
      }
      const documentMode = buildGsapStub(
        null,
        census([], { observed: { ...observed(), scrollMode: "document", scrollRoot: "div#scroller" } }),
      );
      expect(documentMode).not.toContain("scroller");
      expect(documentMode).toContain('.fromTo("#a .title"');
      const hostile = buildGsapStub(
        null,
        census([], {
          observed: { ...observed(), scrollMode: "element", scrollRoot: "</script><script>" },
        }),
      );
      expect(hostile).not.toContain("scroller");
      expect(hostile).not.toContain("</script><script>");
      expect(hostile).toContain('.fromTo("#a .title"');
    });

    it("inherits census pin/scrub when an observed track supersedes a pinned scrub anim", () => {
      const html = buildGsapStub(
        null,
        census([anim({ selector: ".hero", scrub: true, pin: true })], {
          observed: observed([
            track({
              selector: ".hero",
              scrub: false,
              pin: false,
              keyframes: [
                { progress: 0, styles: { opacity: "0" } },
                { progress: 1, styles: { opacity: "1" } },
              ],
            }),
          ]),
        }),
      );
      expect((html.match(/gsap\.timeline/g) ?? []).length).toBe(1);
      expect(html).toContain("// observed motion: .hero 0->900");
      expect(html).not.toContain("// census anim");
      expect(html).toContain("scrub: true");
      expect(html).toContain("pin: true");
      expect(html).toContain('.fromTo(".hero"');
    });

    it("keeps measured scrub-curve bounds when an inherited observed range is collapsed", () => {
      const html = buildGsapStub(
        null,
        census([anim({ selector: ".hero", scrub: true })], {
          scrubCurves: [
            {
              selector: ".hero",
              startPx: 120,
              endPx: 1500,
              progress: 0,
              steps: [
                { scrollY: 0, progress: 0, transform: "translateY(40px)" },
                { scrollY: 1500, progress: 1, transform: "translateY(0px)" },
              ],
            },
          ],
          observed: observed([
            track({
              selector: ".hero",
              scrub: false,
              pin: false,
              startPx: 400,
              endPx: 400,
              keyframes: [
                { progress: 0, styles: { opacity: "0" } },
                { progress: 1, styles: { opacity: "1" } },
              ],
            }),
          ]),
        }),
      );
      expect(html).toContain("// observed motion: .hero 400->400");
      expect(html).toContain("start: 120");
      expect(html).toContain("end: 1500");
      expect(html).not.toContain("bottom top");
    });

    it("emits exactly one observed timeline when census and observed share a structural selector", () => {
      const selector = "main>section:nth-of-type(2)>div.card:nth-of-type(1)>h1.title";
      const html = buildGsapStub(
        null,
        census([anim({ selector, scrub: false })], { observed: observed([track({ selector })]) }),
      );
      expect((html.match(/gsap\.timeline/g) ?? []).length).toBe(1);
      expect(html).toContain(`// observed motion: ${selector.replace(/>/g, "\\u003e")} 0->900`);
      expect(html).toContain(`trigger: ${JSON.stringify(selector)}`);
      expect(html).not.toContain("// census anim");
    });

    it("observed timelines supersede matching measured curves while unrelated curves stay", () => {
      const observedSel = "main>section:nth-of-type(1)>h1";
      const mkCurve = (selector: string) => ({
        selector,
        startPx: 120,
        endPx: 1500,
        steps: [
          { scrollY: 120, progress: 0, transform: "translateY(0px)" },
          { scrollY: 1500, progress: 1, transform: "translateY(60px)" },
        ],
      });
      const html = buildGsapStub(
        null,
        census(
          [anim({ selector: ".other", scrub: true }), anim({ selector: observedSel, scrub: true })],
          {
            observed: observed([track({ selector: observedSel })]),
            scrubCurves: [mkCurve(observedSel), mkCurve(".other")],
          },
        ),
      );
      expect((html.match(/gsap\.timeline/g) ?? []).length).toBe(2);
      expect(html).toContain(`// observed motion: ${observedSel.replace(/>/g, "\\u003e")}`);
      expect(html).toContain("// measured scrub curve: .other");
      expect(html).not.toContain(`// measured scrub curve: ${observedSel}`);
      expect(html).not.toContain("// census anim");
    });
  });
});
