import { describe, expect, it } from "vitest";
import { jsString, stylesToGsapVars, synthesizeTimelineCode } from "../src/motion-synthesis.js";

const scrubTrigger = (over: Record<string, unknown> = {}) => ({
  selector: "#a .title",
  start: 0,
  end: 900,
  scrub: true,
  pin: true,
  durationMs: null,
  ease: null,
  motionKind: "scrub" as const,
  keyframes: [
    { progress: 0, styles: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 40)" } },
    { progress: 0.4, styles: { opacity: "0.5", transform: "matrix(1, 0, 0, 1, 0, 20)" } },
    { progress: 1, styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" } },
  ],
  ...over,
});

describe("stylesToGsapVars", () => {
  it("parses matrix() transforms into x/y/scale/rotation numbers", () => {
    expect(stylesToGsapVars({ transform: "matrix(1, 0, 0, 1, 20, 40)", opacity: "0.5" })).toEqual({
      x: 20,
      y: 40,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      opacity: "0.5",
    });
    expect(stylesToGsapVars({ transform: "matrix(0, 1, -1, 0, 5, 6)" })).toEqual({
      x: 5,
      y: 6,
      scaleX: 1,
      scaleY: 1,
      rotation: 90,
    });
    expect(stylesToGsapVars({ transform: "matrix(2, 0, 0, 3, 10, -5)" })).toEqual({
      x: 10,
      y: -5,
      scaleX: 2,
      scaleY: 3,
      rotation: 0,
    });
  });

  it("parses the 2D components of matrix3d()", () => {
    expect(stylesToGsapVars({ transform: "matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,12,34,0,1)" })).toEqual({
      x: 12,
      y: 34,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    });
  });

  it("preserves genuine 3D matrix3d() values instead of projecting them to 2D", () => {
    const translateZ = "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 50, 1)";
    const rotateX = "matrix3d(1, 0, 0, 0, 0, 0.5, 0.866, 0, 0, -0.866, 0.5, 0, 0, 0, 0, 1)";
    expect(stylesToGsapVars({ transform: translateZ })).toEqual({ transform: translateZ });
    expect(stylesToGsapVars({ transform: rotateX })).toEqual({ transform: rotateX });
    expect(stylesToGsapVars({ transform: translateZ })).not.toEqual(
      stylesToGsapVars({ transform: "matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)" }),
    );
  });

  it("converts kebab CSS props to GSAP/JS camelCase", () => {
    expect(
      stylesToGsapVars({
        "background-color": "rgb(1, 2, 3)",
        "clip-path": "inset(0% 0% 0% 0%)",
        "border-radius": "12px",
        "box-shadow": "0 4px 12px rgba(0,0,0,.2)",
        "letter-spacing": "0.1em",
        "stroke-dashoffset": "100",
      }),
    ).toEqual({
      backgroundColor: "rgb(1, 2, 3)",
      clipPath: "inset(0% 0% 0% 0%)",
      borderRadius: "12px",
      boxShadow: "0 4px 12px rgba(0,0,0,.2)",
      letterSpacing: "0.1em",
      strokeDashoffset: "100",
    });
  });

  it("puts custom properties under css and skips empty/invalid entries", () => {
    expect(
      stylesToGsapVars({
        "": "x",
        opacity: "",
        "  ": "y",
        transform: "none",
        "1bad": "z",
        "--gap": "4px",
      }),
    ).toEqual({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, css: { "--gap": "4px" } });
    expect(stylesToGsapVars({ transform: "matrix(nope)" })).toEqual({});
    expect(stylesToGsapVars({ transform: "translateY(20px)" })).toEqual({
      x: 0,
      y: 20,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "perspective(500px)" })).toEqual({
      transform: "perspective(500px)",
    });
    expect(stylesToGsapVars(null)).toEqual({});
  });

  it("parses common 2D transform function lists into numeric x/y/scale/rotation", () => {
    expect(stylesToGsapVars({ transform: "translateX(-80px) scale(1.2)" })).toEqual({
      x: -80,
      y: 0,
      scaleX: 1.2,
      scaleY: 1.2,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "translateX(10px)" })).toEqual({
      x: 10,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "translate(12px, -8px)" })).toEqual({
      x: 12,
      y: -8,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "scale(2)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 2,
      scaleY: 2,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "scaleX(2) scaleY(0.5)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 2,
      scaleY: 0.5,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "rotate(45deg)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 45,
    });
    expect(stylesToGsapVars({ transform: "translateX(0px) scale(0.9) rotate(90deg)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 0.9,
      scaleY: 0.9,
      rotation: 90,
    });
  });

  it("decomposes negative scale, flips and skew from matrix() and matrix3d()", () => {
    expect(stylesToGsapVars({ transform: "matrix(-1, 0, 0, 1, 0, 0)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: -1,
      rotation: 180,
    });
    expect(stylesToGsapVars({ transform: "matrix(1, 0, 0, -1, 0, 0)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: -1,
      rotation: 0,
    });
    expect(stylesToGsapVars({ transform: "matrix(0, 1, 1, 0, 0, 0)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: -1,
      rotation: 90,
    });
    expect(stylesToGsapVars({ transform: "matrix(1, 0, 0.5773502691896257, 1, 0, 0)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      skewX: 30,
    });
    // GSAP applies skewX before scale: matrix(2,0,3,3) is scaleX 2, scaleY 3,
    // skewX 45 (3 * tan(45deg) = 3), not the wrong 56.3099 from scale*skew order.
    expect(stylesToGsapVars({ transform: "matrix(2, 0, 3, 3, 0, 0)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 2,
      scaleY: 3,
      rotation: 0,
      skewX: 45,
    });
    const negativeY = stylesToGsapVars({ transform: "matrix(2, 0, -1.5, -3, 0, 0)" });
    expect(negativeY.scaleY).toBe(-3);
    expect(negativeY.skewX).toBeCloseTo(26.5651, 4);
    expect(stylesToGsapVars({ transform: "matrix(1, 0, -0.5773502691896257, 1, 0, 0)" })).toEqual({
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      skewX: -30,
    });
    expect(
      stylesToGsapVars({ transform: "matrix3d(-1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1)" }),
    ).toEqual({ x: 0, y: 0, scaleX: 1, scaleY: -1, rotation: 180 });
    expect(
      stylesToGsapVars({
        transform: "matrix3d(1,0,0,0, 0.5773502691896257,1,0,0, 0,0,1,0, 5,6,0,1)",
      }),
    ).toEqual({ x: 5, y: 6, scaleX: 1, scaleY: 1, rotation: 0, skewX: 30 });
  });
});

describe("synthesizeTimelineCode", () => {
  it("scrub: timeline with observed start/end/scrub/pin and proportional fromTo/to segments", () => {
    const code = synthesizeTimelineCode(scrubTrigger(), "  ");
    expect(code).toBeTruthy();
    expect(code).toContain("  gsap.timeline({");
    expect(code).toContain('defaults: { ease: "none" }');
    expect(code).toContain('trigger: "#a .title"');
    expect(code).toContain("start: 0");
    expect(code).toContain("end: 900");
    expect(code).toContain("scrub: true");
    expect(code).toContain("pin: true");
    expect(code).toContain('.fromTo("#a .title", { opacity: "0", x: 0, y: 40, scaleX: 1, scaleY: 1, rotation: 0 },');
    expect(code).toContain("duration: 0.4, ease: \"none\" }, 0)");
    expect(code).toContain('.to("#a .title", { opacity: "1", x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.6, ease: "none" }, 0.4);');
    expect(code).not.toContain("TODO");
    expect(synthesizeTimelineCode(scrubTrigger(), "  ")).toBe(code);
  });

  it("enter tracks with startPx===endPx fall back to a non-zero end range", () => {
    const code = synthesizeTimelineCode({
      selector: "#c .panel",
      start: 600,
      end: 600,
      scrub: false,
      pin: false,
      durationMs: 500,
      ease: null,
      motionKind: "enter",
      keyframes: [
        { progress: 0, styles: { opacity: "0" } },
        { progress: 1, styles: { opacity: "1" } },
      ],
    });
    expect(code).toBeTruthy();
    expect(code).toContain("start: 600");
    expect(code).toContain('end: "bottom top"');
    expect(code).not.toContain("end: 600");
  });

  it("omits overlong or invalid structural scrollRoot instead of emitting a cut selector", () => {
    const longRoot = Array.from({ length: 30 }, (_, i) => `div:nth-of-type(${i + 1})`).join(">");
    const cutRoot = "html>body>div:nth-of-type(123456";
    for (const scrollRoot of [longRoot, cutRoot]) {
      const code = synthesizeTimelineCode({
        selector: "html>body>div:nth-of-type(1)",
        start: 0,
        end: 500,
        scrub: true,
        pin: false,
        durationMs: null,
        ease: null,
        motionKind: "scrub",
        scrollMode: "element",
        scrollRoot,
        keyframes: [
          { progress: 0, styles: { opacity: "0" } },
          { progress: 1, styles: { opacity: "1" } },
        ],
      });
      expect(code).toBeTruthy();
      expect(code).not.toContain("querySelector");
      expect(code).not.toContain("scroller");
    }
  });

  it("scrub falls back to viewport strings when start/end are missing and omits pin when false", () => {
    const code = synthesizeTimelineCode(scrubTrigger({ start: null, end: null, pin: false, motionKind: "census" }));
    expect(code).toContain('start: "top 85%"');
    expect(code).toContain('end: "bottom top"');
    expect(code).toContain("scrub: true");
    expect(code).not.toContain("pin: true");
  });

  it("enter: toggleActions timeline from first to last keyframe with duration/ease", () => {
    const code = synthesizeTimelineCode({
      selector: "#b .grid",
      start: 400,
      end: 1200,
      scrub: false,
      pin: true,
      durationMs: 760,
      ease: "cubic-bezier(0.25, 0.1, 0.25, 1)",
      motionKind: "enter",
      keyframes: [
        { progress: 0, styles: { opacity: "0", "background-color": "rgb(0,0,0)" } },
        { progress: 0.5, styles: { opacity: "0.5", "background-color": "rgb(10,10,10)" } },
        { progress: 1, styles: { opacity: "1", "background-color": "rgb(20,20,20)" } },
      ],
    });
    expect(code).toBeTruthy();
    expect(code).toContain('trigger: "#b .grid"');
    expect(code).toContain("start: 400");
    expect(code).toContain("end: 1200");
    expect(code).toContain('toggleActions: "play none none reverse"');
    expect(code).toContain("pin: true");
    expect(code).not.toContain("scrub: true");
    expect(code).toContain('.fromTo("#b .grid", { opacity: "0", backgroundColor: "rgb(0,0,0)" }, { opacity: "1", backgroundColor: "rgb(20,20,20)", duration: 0.76, ease: "power2.out" });');
  });

  it("enter defaults duration to 0.6 and start/end to viewport fallbacks", () => {
    const code = synthesizeTimelineCode({
      selector: ".hero",
      start: null,
      end: null,
      scrub: false,
      pin: false,
      durationMs: null,
      ease: null,
      keyframes: [
        { progress: 0, styles: { opacity: "0" } },
        { progress: 1, styles: { opacity: "1" } },
      ],
    });
    expect(code).toContain('start: "top 85%"');
    expect(code).toContain('end: "bottom top"');
    expect(code).toContain("duration: 0.6");
    expect(code).toContain('ease: "power2.out"');
    expect(code).not.toContain("pin: true");
  });

  it("returns null without >=2 usable keyframes", () => {
    expect(synthesizeTimelineCode(scrubTrigger({ keyframes: undefined }))).toBeNull();
    expect(synthesizeTimelineCode(scrubTrigger({ keyframes: [] }))).toBeNull();
    expect(synthesizeTimelineCode(scrubTrigger({ keyframes: [{ progress: 0, styles: { opacity: "0" } }] }))).toBeNull();
    expect(
      synthesizeTimelineCode(scrubTrigger({ keyframes: [{ progress: 0, styles: {} }, { progress: 1, styles: { opacity: "" } }] })),
    ).toBeNull();
    expect(synthesizeTimelineCode(scrubTrigger({ selector: "  " }))).toBeNull();
  });

  it("escapes '<' and line separators in selectors and CSS values", () => {
    const code = synthesizeTimelineCode({
      selector: "</script><script>alert(1)</script>",
      start: 0,
      end: 900,
      scrub: true,
      pin: false,
      keyframes: [
        { progress: 0, styles: { backgroundImage: "url(</script><script>)" } },
        { progress: 1, styles: { backgroundImage: "url(</script><script>)" } },
      ],
    });
    expect(code).toBeTruthy();
    expect(code).not.toContain("</script");
    expect(code).not.toContain("<script");
    expect(code).toContain("\\u003c/script>");
    expect(jsString("a\u2028b\u2029c")).toBe('"a\\u2028b\\u2029c"');
  });

  it("clamps non-finite start/end and skips non-finite/out-of-order keyframe progress safely", () => {
    const code = synthesizeTimelineCode({
      selector: ".clamp",
      start: -50,
      end: Number.POSITIVE_INFINITY,
      scrub: true,
      pin: false,
      keyframes: [
        { progress: 1, styles: { opacity: "1" } },
        { progress: Number.NaN, styles: { opacity: "0.5" } },
        { progress: 0, styles: { opacity: "0" } },
      ],
    });
    expect(code).toBeTruthy();
    expect(code).toContain("start: 0");
    expect(code).toContain('end: "bottom top"');
    // sorted: progress 0 first, progress 1 last; NaN frame skipped
    expect(code.indexOf('opacity: "0"')).toBeLessThan(code.indexOf('opacity: "1"'));
    expect(code).toContain("duration: 1");
  });

  it("clamps numeric ranges before zero-range fallback for negative and >1e9 bounds", () => {
    const make = (start: number | null, end: number | null) =>
      synthesizeTimelineCode({
        selector: ".bounds",
        start,
        end,
        scrub: true,
        pin: false,
        keyframes: [
          { progress: 0, styles: { opacity: "0" } },
          { progress: 1, styles: { opacity: "1" } },
        ],
      });
    const negative = make(-50, -10);
    expect(negative).toBeTruthy();
    expect(negative).toContain("start: 0");
    expect(negative).toContain('end: "bottom top"');
    expect(negative).not.toContain("end: 0");

    const huge = make(2e9, 3e9);
    expect(huge).toBeTruthy();
    expect(huge).toContain("start: 1000000000");
    expect(huge).toContain('end: "bottom top"');
    expect(huge).not.toContain("end: 1000000000");

    const equalAtLimit = make(1e9, 1e9);
    expect(equalAtLimit).toContain("start: 1000000000");
    expect(equalAtLimit).toContain('end: "bottom top"');

    const missingStart = make(null, 500);
    expect(missingStart).toContain('start: "top 85%"');
    expect(missingStart).toContain('end: "bottom top"');

    const valid = make(0, 1);
    expect(valid).toContain("start: 0");
    expect(valid).toContain("end: 1");
  });

  it("emits custom properties under css and respects motionKind over scrub", () => {
    const code = synthesizeTimelineCode({
      selector: ".css",
      start: 10,
      end: 20,
      scrub: true,
      pin: false,
      motionKind: "enter",
      keyframes: [
        { progress: 0, styles: { "--gap": "4px", opacity: "0" } },
        { progress: 1, styles: { "--gap": "12px", opacity: "1" } },
      ],
    });
    expect(code).toContain('toggleActions: "play none none reverse"');
    expect(code).toContain('css: { "--gap": "4px" }');
    expect(code).not.toContain("scrub: true");
  });

  it("keeps transform:none frames as identity vars and synthesizes none->translate", () => {
    const reveal = synthesizeTimelineCode({
      selector: "#a .title",
      start: 0,
      end: 900,
      scrub: true,
      pin: false,
      motionKind: "scrub",
      keyframes: [
        { progress: 0, styles: { opacity: "0", transform: "none" } },
        { progress: 0.5, styles: { opacity: "0.5", transform: "matrix(1, 0, 0, 1, 0, 20)" } },
        { progress: 1, styles: { opacity: "1", transform: "none" } },
      ],
    });
    expect(reveal).toBeTruthy();
    expect(reveal).toContain(
      '.fromTo("#a .title", { opacity: "0", x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }, ',
    );
    expect(reveal).toContain(
      '.to("#a .title", { opacity: "1", x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.5, ease: "none" }, 0.5);',
    );
    const noneToTranslate = synthesizeTimelineCode({
      selector: ".slide",
      start: 0,
      end: 400,
      scrub: true,
      pin: false,
      keyframes: [
        { progress: 0, styles: { transform: "none" } },
        { progress: 1, styles: { transform: "translateY(20px)" } },
      ],
    });
    expect(noneToTranslate).toBeTruthy();
    expect(noneToTranslate).toContain('x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0');
    expect(noneToTranslate).toContain('x: 0, y: 20, scaleX: 1, scaleY: 1, rotation: 0');
  });

  it("emits a guarded ScrollTrigger scroller lookup only for element mode with a bounded safe scrollRoot", () => {
    const element = synthesizeTimelineCode(scrubTrigger({ scrollMode: "element", scrollRoot: "#scroller" }), "  ");
    expect(element).toContain(
      `document.querySelector("#scroller"); return scroller ? { scroller } : {}; } catch (e) { return {}; } })()`,
    );
    expect(element).not.toContain('scroller: "#scroller"');
    const document = synthesizeTimelineCode(
      scrubTrigger({ scrollMode: "document", scrollRoot: "#scroller" }),
      "  ",
    );
    expect(document).not.toContain("scroller");
    const noMode = synthesizeTimelineCode(scrubTrigger({ scrollRoot: "#scroller" }), "  ");
    expect(noMode).not.toContain("scroller");
    const blankRoot = synthesizeTimelineCode(scrubTrigger({ scrollMode: "element", scrollRoot: "   " }), "  ");
    expect(blankRoot).not.toContain("scroller");
    const hostileRoot = "</script" + "x".repeat(40);
    const hostile = synthesizeTimelineCode(scrubTrigger({ scrollMode: "element", scrollRoot: hostileRoot }), "  ");
    expect(hostile).toContain(`document.querySelector(${jsString(hostileRoot)})`);
    expect(hostile).not.toContain("</script");
    expect(hostile).not.toContain('scroller: "');
    const overlongHostile = "</script" + "x".repeat(500);
    const droppedHostile = synthesizeTimelineCode(
      scrubTrigger({ scrollMode: "element", scrollRoot: overlongHostile }),
      "  ",
    );
    expect(droppedHostile).not.toContain("querySelector");
    expect(droppedHostile).not.toContain("scroller");
  });

  it("runs synthesized scrub and enter timelines against a mock gsap with exact tween positions", () => {
    const execute = (
      code: string,
      documentMock: { querySelector: (selector: string) => unknown } = { querySelector: () => null },
    ) => {
      const calls: { method: string; args: unknown[] }[] = [];
      const gsap = {
        timeline(config: unknown) {
          calls.push({ method: "timeline", args: [config] });
          const tl = {
            fromTo(...args: unknown[]) {
              calls.push({ method: "fromTo", args });
              return tl;
            },
            to(...args: unknown[]) {
              calls.push({ method: "to", args });
              return tl;
            },
          };
          return tl;
        },
      };
      new Function("gsap", "document", code)(gsap, documentMock);
      return calls;
    };

    const scrubCode = synthesizeTimelineCode(scrubTrigger({ scrollMode: "element", scrollRoot: "#scroller" }));
    expect(scrubCode).toBeTruthy();
    const scrubCalls = execute(scrubCode!);
    expect(scrubCalls).toHaveLength(3);
    expect(scrubCalls[0]?.method).toBe("timeline");
    expect((scrubCalls[0]?.args[0] as { scrollTrigger: unknown }).scrollTrigger).toEqual({
      trigger: "#a .title",
      start: 0,
      end: 900,
      scrub: true,
      pin: true,
    });
    expect(scrubCalls[1]).toEqual({
      method: "fromTo",
      args: [
        "#a .title",
        { opacity: "0", x: 0, y: 40, scaleX: 1, scaleY: 1, rotation: 0 },
        { opacity: "0.5", x: 0, y: 20, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.4, ease: "none" },
        0,
      ],
    });
    expect(scrubCalls[2]).toEqual({
      method: "to",
      args: [
        "#a .title",
        { opacity: "1", x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, duration: 0.6, ease: "none" },
        0.4,
      ],
    });

    const docCode = synthesizeTimelineCode(scrubTrigger({ scrollMode: "document", scrollRoot: "#scroller" }));
    const docCalls = execute(docCode!);
    expect((docCalls[0]?.args[0] as { scrollTrigger: Record<string, unknown> }).scrollTrigger).not.toHaveProperty(
      "scroller",
    );

    const rootElement = { id: "scroller" };
    const elementCalls = execute(scrubCode!, { querySelector: () => rootElement });
    expect((elementCalls[0]?.args[0] as { scrollTrigger: Record<string, unknown> }).scrollTrigger.scroller).toBe(
      rootElement,
    );
    const throwingCalls = execute(scrubCode!, {
      querySelector: () => {
        throw new Error("bad selector");
      },
    });
    expect(throwingCalls).toHaveLength(3);
    expect(
      (throwingCalls[0]?.args[0] as { scrollTrigger: Record<string, unknown> }).scrollTrigger,
    ).not.toHaveProperty("scroller");

    const enterCode = synthesizeTimelineCode({
      selector: "#b .grid",
      start: 400,
      end: 1200,
      scrub: false,
      pin: true,
      durationMs: 760,
      ease: "cubic-bezier(0.25, 0.1, 0.25, 1)",
      motionKind: "enter",
      keyframes: [
        { progress: 0, styles: { opacity: "0", "background-color": "rgb(0,0,0)" } },
        { progress: 0.5, styles: { opacity: "0.5", "background-color": "rgb(10,10,10)" } },
        { progress: 1, styles: { opacity: "1", "background-color": "rgb(20,20,20)" } },
      ],
    });
    expect(enterCode).toBeTruthy();
    const enterCalls = execute(enterCode!);
    expect(enterCalls).toHaveLength(2);
    expect((enterCalls[0]?.args[0] as { scrollTrigger: unknown }).scrollTrigger).toEqual({
      trigger: "#b .grid",
      start: 400,
      end: 1200,
      toggleActions: "play none none reverse",
      pin: true,
    });
    expect(enterCalls[1]).toEqual({
      method: "fromTo",
      args: [
        "#b .grid",
        { opacity: "0", backgroundColor: "rgb(0,0,0)" },
        { opacity: "1", backgroundColor: "rgb(20,20,20)", duration: 0.76, ease: "power2.out" },
      ],
    });
  });
});
