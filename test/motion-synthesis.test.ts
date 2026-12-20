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
    ).toEqual({ css: { "--gap": "4px" } });
    expect(stylesToGsapVars({ transform: "matrix(nope)" })).toEqual({});
    expect(stylesToGsapVars({ transform: "translateY(20px)" })).toEqual({ transform: "translateY(20px)" });
    expect(stylesToGsapVars(null)).toEqual({});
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
});
