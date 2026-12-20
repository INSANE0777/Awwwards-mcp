import { describe, expect, it } from "vitest";
import {
  chooseMicroSynthesisTarget,
  renderMicroReducedMotionCss,
  synthesizeMicroInteraction,
} from "../src/micro-synthesis.js";
import type { MotionInteraction, MotionTiming } from "../src/motion-evidence.js";

const timing = (over: Partial<MotionTiming> = {}): MotionTiming => ({
  durationMs: 300,
  delayMs: 0,
  staggerMs: null,
  iterations: null,
  direction: null,
  fill: "both",
  easing: { raw: "ease-out", normalized: "ease-out", source: "exact", fitError: 0 },
  ...over,
});

const interaction = (over: Partial<MotionInteraction> = {}): MotionInteraction => ({
  id: "i1",
  triggerSelector: "html>body>div:nth-of-type(1)",
  action: "hover",
  targetSelector: "html>body>div:nth-of-type(1)",
  mechanism: "css-transition",
  states: [
    { name: "rest", styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 0, 0)" }, attrs: {}, timestampMs: 0 },
    { name: "settled", styles: { opacity: "0.8", transform: "matrix(1, 0, 0, 1, 0, -8)" }, attrs: {}, timestampMs: 300 },
  ],
  channels: [],
  timing: timing(),
  reverse: true,
  provenance: "runtime-api",
  confidence: 1,
  gaps: [],
  ...over,
});

const unknownEasing = { raw: null, normalized: null, source: "unknown" as const, fitError: null };

describe("micro synthesis", () => {
  it("emits CSS hover + reverse + reduced-motion rules for CSS transitions", () => {
    const out = synthesizeMicroInteraction(interaction({}))!;
    expect(chooseMicroSynthesisTarget(interaction({}))).toBe("css");
    expect(out.target).toBe("css");
    expect(out.css).toContain(":hover");
    expect(out.css).toContain("transition");
    expect(out.css).toContain("300ms");
    expect(out.css).toContain("prefers-reduced-motion: no-preference");
    expect(out.css).toContain("prefers-reduced-motion: reduce");
    expect(out.css).not.toContain("url(");
    expect(out.css).not.toContain("</style");
    expect(out.gaps).toEqual([]);
    expect(out.warnings).toEqual([]);
  });

  it("uses aria state selectors for toggles and marks unknown easing honestly in JS output", () => {
    const toggle = interaction({
      action: "click",
      mechanism: "css-transition",
      states: [
        { name: "rest", styles: { opacity: "0" }, attrs: { "aria-expanded": "false" }, timestampMs: 0 },
        { name: "settled", styles: { opacity: "1" }, attrs: { "aria-expanded": "true" }, timestampMs: 200 },
      ],
    });
    const cssOut = synthesizeMicroInteraction(toggle)!;
    expect(cssOut.target).toBe("css");
    expect(cssOut.css).toContain('[aria-expanded="true"]');

    const pointer = interaction({
      action: "pointer-path",
      mechanism: "js-raf",
      timing: { ...interaction({}).timing, easing: unknownEasing },
    });
    const jsOut = synthesizeMicroInteraction(pointer)!;
    expect(["waapi", "gsap"]).toContain(jsOut.target);
    expect(jsOut.target).toBe("gsap");
    expect(jsOut.gaps).toContain("unmeasured-easing");
    expect(jsOut.warnings.some((w) => /easing/i.test(w))).toBe(true);
    expect(jsOut.js).toContain("pointermove");
    expect(jsOut.js).toContain("requestAnimationFrame");
    expect(jsOut.js).toContain("prefers-reduced-motion");
    expect(jsOut.js).toContain("pagehide");
    expect(jsOut.js).toContain("removeEventListener");

    const vt = synthesizeMicroInteraction(interaction({ action: "click", mechanism: "view-transition" }))!;
    expect(vt.target).toBe("gsap");
    expect(vt.js).toContain("startViewTransition");
    expect(vt.js).toContain("prefers-reduced-motion");
    expect(synthesizeMicroInteraction(interaction({ states: [interaction({}).states[0]!] }))).toBeNull();
  });

  it("rejects missing, malformed, or non-distinct states", () => {
    expect(synthesizeMicroInteraction({} as any)).toBeNull();
    expect(synthesizeMicroInteraction(interaction({ states: [] }))).toBeNull();
    expect(synthesizeMicroInteraction(interaction({ states: "bad" as any }))).toBeNull();
    expect(
      synthesizeMicroInteraction(
        interaction({ states: [{ name: "rest", styles: { opacity: "1" }, attrs: {}, timestampMs: 0 }] }),
      ),
    ).toBeNull();
    expect(
      synthesizeMicroInteraction(
        interaction({
          states: [
            { name: "rest", styles: { opacity: "1" }, attrs: {}, timestampMs: 0 },
            { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
          ],
        }),
      ),
    ).toBeNull();
  });

  it("does not fabricate unknown duration or easing", () => {
    const noDuration = synthesizeMicroInteraction(
      interaction({ timing: timing({ durationMs: null }) }),
    )!;
    expect(noDuration.target).toBe("css");
    expect(noDuration.gaps).toContain("unmeasured-duration");
    expect(noDuration.warnings.some((w) => /duration/i.test(w))).toBe(true);
    expect(noDuration.css).not.toMatch(/transition:\s*opacity/);
    expect(noDuration.css).toContain("opacity: 0.8");

    const noEasingCss = synthesizeMicroInteraction(
      interaction({ timing: timing({ easing: unknownEasing }) }),
    )!;
    expect(noEasingCss.gaps).toContain("unmeasured-easing");
    expect(noEasingCss.warnings.some((w) => /easing/i.test(w))).toBe(true);
    expect(noEasingCss.css).toMatch(/transition:\s*opacity 300ms linear/);
  });

  it("honors reverse timing and does not emit a reverse transition when reverse is false", () => {
    const withReverse = synthesizeMicroInteraction(
      interaction({
        reverseTiming: timing({
          durationMs: 120,
          easing: { raw: "ease-in", normalized: "ease-in", source: "exact", fitError: 0 },
        }),
      }),
    )!;
    expect(withReverse.css).toContain("120ms");
    expect(withReverse.css).toContain("ease-in");
    expect(withReverse.css).toContain("300ms");
    expect((withReverse.css.match(/transition:\s*opacity/g) ?? []).length).toBe(2);

    const noReverse = synthesizeMicroInteraction(interaction({ reverse: false }))!;
    expect((noReverse.css.match(/transition:\s*opacity/g) ?? []).length).toBe(1);
  });

  it("supports class, data-state, descendant, pseudo-element and hidden display switches", () => {
    const cls = synthesizeMicroInteraction(
      interaction({
        action: "click",
        states: [
          { name: "rest", styles: { opacity: "0" }, attrs: { class: "btn" }, timestampMs: 0 },
          { name: "settled", styles: { opacity: "1" }, attrs: { class: "btn is-open" }, timestampMs: 200 },
        ],
      }),
    )!;
    expect(cls.target).toBe("css");
    expect(cls.css).toContain(".is-open");

    const dataState = synthesizeMicroInteraction(
      interaction({
        action: "toggle",
        states: [
          { name: "rest", styles: { opacity: "0" }, attrs: { "data-state": "closed" }, timestampMs: 0 },
          { name: "settled", styles: { opacity: "1" }, attrs: { "data-state": "open" }, timestampMs: 200 },
        ],
      }),
    )!;
    expect(dataState.css).toContain('[data-state="open"]');

    const desc = synthesizeMicroInteraction(
      interaction({
        targetSelector: "html>body>div:nth-of-type(1) span",
        pseudo: "::before",
      }),
    )!;
    expect(desc.target).toBe("css");
    expect(desc.css).toContain("html>body>div:nth-of-type(1):hover span::before");

    const hidden = synthesizeMicroInteraction(
      interaction({
        states: [
          { name: "rest", styles: { opacity: "1", display: "block" }, attrs: {}, timestampMs: 0 },
          { name: "settled", styles: { opacity: "0", display: "none" }, attrs: {}, timestampMs: 200 },
        ],
      }),
    )!;
    const transitionLines = hidden.css.split("\n").filter((line) => /transition:\s*opacity/.test(line));
    expect(transitionLines.length).toBeGreaterThan(0);
    for (const line of transitionLines) expect(line).not.toContain("display");
    expect(hidden.css).toContain("display: none");
  });

  it("sanitizes hostile selectors and values and bounds oversized output deterministically", () => {
    const hostileSelector = "html>body>div:nth-of-type(1)</style><script>alert(1)</script>";
    const hostile = interaction({
      triggerSelector: hostileSelector,
      states: [
        {
          name: "rest",
          styles: {
            opacity: "1",
            backgroundImage: 'url("https://u:p@x.test/a.png?token=secret")',
            color: "red;}</style><script>alert(2)</script>",
          },
          attrs: {},
          timestampMs: 0,
        },
        {
          name: "settled",
          styles: {
            opacity: "0.5",
            backgroundImage: 'url("https://u:p@x.test/b.png?token=secret")',
            color: "blue",
          },
          attrs: {},
          timestampMs: 200,
        },
      ],
    });
    const out = synthesizeMicroInteraction(hostile)!;
    for (const text of [out.css, out.js, out.warnings.join("\n")]) {
      expect(text).not.toContain("</style");
      expect(text).not.toContain("<script");
      expect(text).not.toContain("alert(");
      expect(text).not.toContain("u:p@");
      expect(text).not.toContain("token=secret");
      expect(text).not.toContain("url(");
    }
    expect(out.gaps).toContain("unsupported-css");
    expect(out.warnings.length).toBeGreaterThan(0);

    const hostileJs = interaction({
      action: "pointer-path",
      mechanism: "js-raf",
      triggerSelector: hostileSelector,
      timing: timing({ easing: unknownEasing }),
      states: hostile.states,
    });
    const jsOut = synthesizeMicroInteraction(hostileJs)!;
    for (const text of [jsOut.css, jsOut.js]) {
      expect(text).not.toContain("</style");
      expect(text).not.toContain("<script");
      expect(text).not.toContain("alert(");
      expect(text).not.toContain("token=secret");
    }

    const rest: Record<string, string> = { opacity: "1" };
    const settled: Record<string, string> = { opacity: "0" };
    for (let i = 0; i < 40; i++) {
      rest[`--custom-${i}`] = "1";
      settled[`--custom-${i}`] = "0";
    }
    const big = interaction({
      states: [
        { name: "rest", styles: rest, attrs: {}, timestampMs: 0 },
        { name: "settled", styles: settled, attrs: {}, timestampMs: 200 },
      ],
    });
    const a = synthesizeMicroInteraction(big)!;
    const b = synthesizeMicroInteraction(big)!;
    expect(a).toEqual(b);
    expect(a.gaps).toContain("budget-truncated");
    expect(a.css.length).toBeLessThan(20000);
  });

  it("emits guarded WAAPI output for simple two-state JS interactions", () => {
    const waapi = interaction({
      action: "click",
      mechanism: "js-raf",
      states: [
        { name: "rest", styles: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 0)" }, attrs: {}, timestampMs: 0 },
        { name: "settled", styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 10, 0)" }, attrs: {}, timestampMs: 200 },
      ],
    });
    expect(chooseMicroSynthesisTarget(waapi)).toBe("waapi");
    const out = synthesizeMicroInteraction(waapi)!;
    expect(out.target).toBe("waapi");
    expect(out.js).toContain("try");
    expect(out.js).toContain("querySelector");
    expect(out.js).toContain("matchMedia");
    expect(out.js).toContain("prefers-reduced-motion");
    expect(out.js).toContain(".animate(");
    expect(out.js).toContain("pagehide");
    expect(out.js).toContain("removeEventListener");
    expect(out.css).toContain("prefers-reduced-motion: reduce");
    expect(out.gaps).not.toContain("unmeasured-easing");

    const unknown = synthesizeMicroInteraction(
      interaction({
        action: "click",
        mechanism: "js-raf",
        timing: timing({ durationMs: null, easing: unknownEasing }),
        states: [
          { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
          { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
        ],
      }),
    )!;
    expect(unknown.target).toBe("waapi");
    expect(unknown.js).toContain("duration: 0");
    expect(unknown.js).toContain('easing: "linear"');
    expect(unknown.gaps).toContain("unmeasured-duration");
    expect(unknown.gaps).toContain("unmeasured-easing");
  });

  it("emits guarded GSAP output for complex JS interactions and view transitions", () => {
    const sequence = interaction({
      action: "click",
      mechanism: "gsap-tween",
      states: [
        { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
        { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
      ],
      channels: [
        {
          property: "opacity",
          keyframes: [
            { offset: 0, value: 0 },
            { offset: 0.5, value: 0.7 },
            { offset: 1, value: 1 },
          ],
          provenance: "gsap-registry",
          confidence: 0.9,
          gaps: [],
        },
      ],
    });
    expect(chooseMicroSynthesisTarget(sequence)).toBe("gsap");
    const out = synthesizeMicroInteraction(sequence)!;
    expect(out.target).toBe("gsap");
    expect(out.js).toContain("gsap");
    expect(out.js).toContain("prefers-reduced-motion");
    expect(out.js).toContain("matchMedia");
    expect(out.js).toContain("fromTo");
    expect(out.js).toContain("pagehide");
    expect(out.css).toContain("prefers-reduced-motion: reduce");

    expect(chooseMicroSynthesisTarget(interaction({ timing: timing({ staggerMs: 40 }) }))).toBe("gsap");
    expect(
      chooseMicroSynthesisTarget(
        interaction({ action: "hover", mechanism: "css-transition", targetSelector: "html>body>div:nth-of-type(1) span" }),
      ),
    ).toBe("css");
  });

  it("respects indent and deterministic fallbacks for unknown/toggle/WAAPI mechanisms", () => {
    const out = synthesizeMicroInteraction(interaction({}), { indent: "  " })!;
    expect(out.css.split("\n").every((line) => line === "" || line.startsWith("  "))).toBe(true);
    expect(out.js).toBe("");
    expect(chooseMicroSynthesisTarget(interaction({ mechanism: "unknown" }))).toBe("gsap");
    expect(
      chooseMicroSynthesisTarget(
        interaction({
          action: "click",
          mechanism: "css-transition",
          states: [
            { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
            { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
          ],
        }),
      ),
    ).toBe("gsap");
    expect(
      chooseMicroSynthesisTarget(
        interaction({
          action: "click",
          mechanism: "waapi",
          states: [
            { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
            { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
          ],
          channels: [
            {
              property: "opacity",
              keyframes: [
                { offset: 0, value: 0 },
                { offset: 1, value: 1 },
              ],
              provenance: "runtime-api",
              confidence: 1,
              gaps: [],
            },
          ],
        }),
      ),
    ).toBe("waapi");
    expect(
      chooseMicroSynthesisTarget(
        interaction({
          triggerSelector: "html>body>div:nth-of-type(1), html>body>div:nth-of-type(2)",
          mechanism: "js-raf",
        }),
      ),
    ).toBe("gsap");
  });

  it("renders reduced-motion CSS for interaction selectors only", () => {
    const css = renderMicroReducedMotionCss([
      interaction({}),
      interaction({
        triggerSelector: "html>body>div:nth-of-type(1)</style><script>x</script>",
        targetSelector: "html>body>div:nth-of-type(1)",
      }),
    ]);
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("html>body>div:nth-of-type(1)");
    expect(css).toContain("transition: none !important");
    expect(css).toContain("animation: none !important");
    expect(css).not.toContain("</style");
    expect(renderMicroReducedMotionCss([])).toBe("");
    expect(renderMicroReducedMotionCss("bad" as any)).toBe("");
  });
});
