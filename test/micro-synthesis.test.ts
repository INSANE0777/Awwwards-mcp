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
            { offset: 0.4, value: 1.2 },
            { offset: 0.7, value: 0.8 },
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

  it("blocks executable attributes in view transitions and emits view-transition timing CSS", () => {
    const hostile = interaction({
      action: "click",
      mechanism: "view-transition",
      states: [
        { name: "rest", styles: {}, attrs: {}, timestampMs: 0 },
        {
          name: "settled",
          styles: {},
          attrs: {
            onclick: "alert(1)",
            srcdoc: "<script>alert(2)</script>",
            style: "color: red",
            href: "javascript:alert(3)",
            "aria-expanded": "true",
          },
          timestampMs: 200,
        },
      ],
      reverseTiming: timing({
        durationMs: 120,
        easing: { raw: "ease-in", normalized: "ease-in", source: "exact", fitError: 0 },
      }),
    });
    const out = synthesizeMicroInteraction(hostile)!;
    expect(out.target).toBe("gsap");
    expect(out.js).not.toContain("onclick");
    expect(out.js).not.toContain("srcdoc");
    expect(out.js).not.toContain("javascript:");
    expect(out.js).not.toContain("alert(");
    expect(out.js).not.toContain("<script");
    expect(out.js).toContain("aria-expanded");
    expect(out.gaps).toContain("unsupported-css");
    expect(out.warnings.some((w) => /attribute/i.test(w))).toBe(true);
    expect(out.js).toContain("startViewTransition");
    expect(out.css).toContain("::view-transition-group(root)");
    expect(out.css).toContain("::view-transition-old(root)");
    expect(out.css).toContain("::view-transition-new(root)");
    expect(out.css).toContain("300ms");
    expect(out.css).toContain("ease-out");
    expect(out.css).toContain("120ms");
    expect(out.css).toContain("ease-in");
    expect(out.css).toContain("animation-timing-function");
    expect(out.css).toContain("@media (prefers-reduced-motion: no-preference)");
    expect(out.css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(out.css).toContain("animation-duration: 0s !important");
  });

  it("applies GSAP timelines to all targets with intermediate keyframes, stagger and loop timing", () => {
    const selectorList = "html>body>div:nth-of-type(1), html>body>div:nth-of-type(2)";
    const multi = interaction({
      action: "hover",
      mechanism: "js-raf",
      triggerSelector: selectorList,
      targetSelector: selectorList,
      timing: timing({ durationMs: 400, staggerMs: 50, iterations: 3, direction: "alternate" }),
      channels: [
        {
          property: "opacity",
          keyframes: [
            { offset: 0, value: 0 },
            { offset: 0.5, value: 0.7 },
            { offset: 1, value: 1 },
          ],
          provenance: "observed-time-series",
          confidence: 0.8,
          gaps: [],
        },
      ],
    });
    expect(chooseMicroSynthesisTarget(multi)).toBe("gsap");
    const out = synthesizeMicroInteraction(multi)!;
    expect(out.target).toBe("gsap");
    expect(out.js).toContain("querySelectorAll");
    expect(out.js).not.toContain("querySelector(");
    expect(out.js).toContain("triggers");
    expect(out.js).toContain("stagger: 0.05");
    expect(out.js).toContain("0.7");
    expect(out.js).toContain("repeat: 2");
    expect(out.js).toContain("yoyo: true");
    expect(out.js).toContain("activeTl.fromTo(els");
    expect(out.js).toContain("activeTl.to(els");
    expect(out.js).toContain("0.2");

    const reverseDirection = synthesizeMicroInteraction(
      interaction({
        action: "hover",
        mechanism: "js-raf",
        triggerSelector: selectorList,
        targetSelector: selectorList,
        timing: timing({ iterations: 2, direction: "reverse" }),
      }),
    )!;
    expect(reverseDirection.target).toBe("gsap");
    expect(reverseDirection.gaps).toContain("unsupported-css");
    expect(reverseDirection.warnings.some((w) => /direction/i.test(w))).toBe(true);
  });

  it("emits WAAPI for Task-7-shaped multi-state captures with channel keyframes and DOM state mutations", () => {
    const realistic = interaction({
      action: "hover",
      mechanism: "js-raf",
      states: [
        {
          name: "rest",
          styles: { opacity: "0", display: "none" },
          attrs: { class: "btn", "aria-expanded": "false" },
          timestampMs: 0,
        },
        {
          name: "action",
          styles: { opacity: "0.4", display: "block" },
          attrs: { class: "btn", "aria-expanded": "true" },
          timestampMs: 80,
        },
        {
          name: "settled",
          styles: { opacity: "1", display: "block" },
          attrs: { class: "btn is-open", "aria-expanded": "true" },
          timestampMs: 200,
        },
        {
          name: "leaving",
          styles: { opacity: "0.6", display: "block" },
          attrs: { class: "btn", "aria-expanded": "true" },
          timestampMs: 260,
        },
        {
          name: "reverse",
          styles: { opacity: "0", display: "none" },
          attrs: { class: "btn", "aria-expanded": "false" },
          timestampMs: 320,
        },
      ],
      channels: [
        {
          property: "opacity",
          keyframes: [
            { offset: 0, value: 0 },
            { offset: 0.5, value: 0.8 },
            { offset: 1, value: 1 },
          ],
          provenance: "observed-time-series",
          confidence: 0.8,
          gaps: [],
        },
      ],
    });
    expect(chooseMicroSynthesisTarget(realistic)).toBe("waapi");
    const out = synthesizeMicroInteraction(realistic)!;
    expect(out.target).toBe("waapi");
    expect(out.js).toContain("offset: 0.5");
    expect(out.js).toContain('"opacity": "0.8"');
    expect(out.js).toContain("setAttrs");
    expect(out.js).toContain("aria-expanded");
    expect(out.js).toContain("setState");
    expect(out.js).toContain("display");
    expect(out.js).toContain("is-open");
    expect(out.gaps).not.toContain("unmeasured-easing");
  });

  it("checks :focus-visible in JS focus handlers", () => {
    const waapiFocus = synthesizeMicroInteraction(
      interaction({
        action: "focus-visible",
        mechanism: "js-raf",
        states: [
          { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
          { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
        ],
      }),
    )!;
    expect(waapiFocus.target).toBe("waapi");
    expect(waapiFocus.js).toContain('matches(":focus-visible")');
    expect(waapiFocus.js).toContain("onFocus");
    expect(waapiFocus.js).toContain("visibleFocus");
    expect(waapiFocus.js).toContain("if (!visibleFocus) return;");
    expect(waapiFocus.js).toContain("visibleFocus = false;");
    expect(waapiFocus.js).toContain('addEventListener("blur", onBlur)');
    expect(waapiFocus.js).not.toContain('addEventListener("blur", playBackward)');

    const gsapFocus = synthesizeMicroInteraction(
      interaction({
        action: "focus-visible",
        mechanism: "gsap-tween",
        timing: timing({ staggerMs: 20 }),
        states: [
          { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
          { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
        ],
      }),
    )!;
    expect(gsapFocus.target).toBe("gsap");
    expect(gsapFocus.js).toContain('matches(":focus-visible")');
    expect(gsapFocus.js).toContain("visibleFocus");
    expect(gsapFocus.js).toContain("if (!visibleFocus) return;");
    expect(gsapFocus.js).not.toContain('addEventListener("blur", playBackward)');
  });

  it("emits CSS @keyframes animations and flags unrepresentable transition loops", () => {
    const anim = interaction({
      mechanism: "css-animation",
      action: "hover",
      timing: timing({
        durationMs: 400,
        delayMs: 50,
        iterations: 3,
        direction: "alternate",
        fill: "both",
        easing: { raw: "linear", normalized: "linear", source: "exact", fitError: 0 },
      }),
      channels: [
        {
          property: "opacity",
          keyframes: [
            { offset: 0, value: 0 },
            { offset: 0.5, value: 0.6 },
            { offset: 1, value: 1 },
          ],
          provenance: "runtime-api",
          confidence: 0.9,
          gaps: [],
        },
      ],
    });
    const out = synthesizeMicroInteraction(anim)!;
    expect(out.target).toBe("css");
    expect(out.css).toContain("@keyframes aww-micro-");
    expect(out.css).toContain("50%");
    expect(out.css).toContain("opacity: 0.6");
    expect(out.css).toMatch(/animation:\s*aww-micro-[0-9a-f]+\s+400ms linear 50ms 3 alternate both;/);
    expect(out.css).toContain("prefers-reduced-motion: reduce");
    expect(out.gaps).not.toContain("unsupported-css");

    const loopTransition = synthesizeMicroInteraction(
      interaction({ timing: timing({ iterations: 3, direction: "alternate" }) }),
    )!;
    expect(loopTransition.target).toBe("css");
    expect(loopTransition.gaps).toContain("unsupported-css");
    expect(loopTransition.warnings.some((w) => /iteration|loop/i.test(w))).toBe(true);
    expect(loopTransition.warnings.some((w) => /direction/i.test(w))).toBe(true);
  });

  it("allows validated CSS selector escapes while rejecting malformed or line-separator selectors", () => {
    const escaped = interaction({
      triggerSelector: ".md\\:flex",
      targetSelector: "span.md\\:flex",
    });
    expect(chooseMicroSynthesisTarget(escaped)).toBe("css");
    const out = synthesizeMicroInteraction(escaped)!;
    expect(out.css).toContain(".md\\:flex:hover span.md\\:flex");
    expect(out.gaps).not.toContain("interaction-unreachable");

    const malformed = synthesizeMicroInteraction(
      interaction({ triggerSelector: "div\\" }),
    )!;
    expect(malformed.gaps).toContain("interaction-unreachable");
    expect(malformed.css).not.toContain("div\\");
    const newline = synthesizeMicroInteraction(
      interaction({ triggerSelector: "div\nspan" }),
    )!;
    expect(newline.gaps).toContain("interaction-unreachable");
  });

  it("clears properties omitted from the settled state in CSS and JS frames", () => {
    const sparse = interaction({
      states: [
        {
          name: "rest",
          styles: { opacity: "0.2", transform: "matrix(1, 0, 0, 1, 10, 0)" },
          attrs: {},
          timestampMs: 0,
        },
        { name: "settled", styles: {}, attrs: {}, timestampMs: 200 },
      ],
    });
    expect(chooseMicroSynthesisTarget(sparse)).toBe("css");
    const cssOut = synthesizeMicroInteraction(sparse)!;
    expect(cssOut.css).toContain("opacity: revert");
    expect(cssOut.css).toContain("transform: revert");

    const waapiSparse = interaction({
      mechanism: "js-raf",
      action: "click",
      states: sparse.states,
    });
    expect(chooseMicroSynthesisTarget(waapiSparse)).toBe("waapi");
    expect(synthesizeMicroInteraction(waapiSparse)!.js).toContain('"revert"');

    const selectorList = "html>body>div:nth-of-type(1), html>body>div:nth-of-type(2)";
    const gsapSparse = interaction({
      mechanism: "js-raf",
      action: "hover",
      triggerSelector: selectorList,
      targetSelector: selectorList,
      states: sparse.states,
    });
    expect(chooseMicroSynthesisTarget(gsapSparse)).toBe("gsap");
    expect(synthesizeMicroInteraction(gsapSparse)!.js).toContain('"revert"');
  });

  it("selects from sanitized diffs, drops reserved GSAP keys, accepts fitted easing <= 0.04 and flags caps", () => {
    const unsafeOnly = interaction({
      mechanism: "css-transition",
      states: [
        {
          name: "rest",
          styles: {
            backgroundImage: 'url("https://u:p@x.test/a.png?token=secret")',
            color: "expression(alert(1))",
          },
          attrs: {},
          timestampMs: 0,
        },
        {
          name: "settled",
          styles: {
            backgroundImage: 'url("https://u:p@x.test/b.png?token=secret")',
            color: "javascript:alert(1)",
          },
          attrs: {},
          timestampMs: 200,
        },
      ],
    });
    expect(chooseMicroSynthesisTarget(unsafeOnly)).toBe("gsap");
    const unsafeOut = synthesizeMicroInteraction(unsafeOnly)!;
    expect(unsafeOut.target).toBe("gsap");
    expect(unsafeOut.gaps).toContain("unsupported-css");
    expect(unsafeOut.js).toContain("gsap");
    expect(unsafeOut.css).not.toContain("url(");

    const selectorList = "html>body>div:nth-of-type(1), html>body>div:nth-of-type(2)";
    const reserved = interaction({
      action: "hover",
      mechanism: "js-raf",
      triggerSelector: selectorList,
      targetSelector: selectorList,
      timing: timing({ easing: unknownEasing }),
      states: [
        {
          name: "rest",
          styles: {
            opacity: "0",
            onComplete: "alert(1)",
            onclick: "alert(3)",
            onload: "alert(4)",
            onanimationstart: "alert(5)",
            "--on-custom": "0",
            repeat: "9",
            yoyo: "true",
            ease: "power1.in",
            delay: "10",
          },
          attrs: {},
          timestampMs: 0,
        },
        {
          name: "settled",
          styles: {
            opacity: "1",
            onComplete: "alert(2)",
            onclick: "alert(3)",
            onload: "alert(4)",
            onanimationstart: "alert(5)",
            "--on-custom": "1",
            repeat: "2",
            yoyo: "false",
            ease: "power2.out",
            delay: "20",
          },
          attrs: {},
          timestampMs: 200,
        },
      ],
    });
    const reservedOut = synthesizeMicroInteraction(reserved)!;
    expect(reservedOut.target).toBe("gsap");
    expect(reservedOut.js).not.toContain("onComplete");
    expect(reservedOut.js).not.toContain("onclick");
    expect(reservedOut.js).not.toContain("onload");
    expect(reservedOut.js).not.toContain("onanimationstart");
    expect(reservedOut.js).toContain("--on-custom");
    expect(reservedOut.js).not.toMatch(/repeat:\s*9|yoyo:\s*true/);
    expect(reservedOut.js).not.toContain("alert(");
    expect(reservedOut.gaps).toContain("unsupported-css");
    expect(reservedOut.warnings.some((w) => /GSAP option/i.test(w))).toBe(true);

    const fitOk = synthesizeMicroInteraction(
      interaction({
        timing: timing({
          easing: { raw: "ease-out", normalized: "ease-out", source: "fitted", fitError: 0.03 },
        }),
      }),
    )!;
    expect(fitOk.gaps).not.toContain("unmeasured-easing");
    expect(fitOk.css).toContain("ease-out");
    const fitBad = synthesizeMicroInteraction(
      interaction({
        timing: timing({
          easing: { raw: "ease-out", normalized: "ease-out", source: "fitted", fitError: 0.05 },
        }),
      }),
    )!;
    expect(fitBad.gaps).toContain("unmeasured-easing");
    expect(fitBad.css).toContain("linear");

    const capped = synthesizeMicroInteraction(
      interaction({
        mechanism: "css-animation",
        timing: timing({ durationMs: 9_000_000, delayMs: 9_000_000, iterations: 9_000_000 }),
      }),
    )!;
    expect(capped.gaps).toContain("budget-truncated");
    expect(capped.warnings.some((w) => /duration/i.test(w) && /cap|clamp/i.test(w))).toBe(true);
    expect(capped.warnings.some((w) => /delay/i.test(w) && /cap|clamp/i.test(w))).toBe(true);
    expect(capped.warnings.some((w) => /iterations/i.test(w) && /cap|clamp/i.test(w))).toBe(true);
    expect(capped.css).toContain("1000000ms");
    expect(capped.css).toContain("1000000");

    const staggerCap = synthesizeMicroInteraction(
      interaction({ timing: timing({ staggerMs: 9_000_000 }) }),
    )!;
    expect(staggerCap.target).toBe("gsap");
    expect(staggerCap.gaps).toContain("budget-truncated");
    expect(staggerCap.warnings.some((w) => /stagger/i.test(w) && /cap|clamp/i.test(w))).toBe(true);
    expect(staggerCap.js).toContain("stagger: 1000");
  });

  it("uses ascending WAAPI frame offsets with direction reverse for reverse playback", () => {
    const out = synthesizeMicroInteraction(
      interaction({
        action: "hover",
        mechanism: "js-raf",
        states: [
          { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
          { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
        ],
        channels: [
          {
            property: "opacity",
            keyframes: [
              { offset: 0, value: 0 },
              { offset: 0.5, value: 0.8 },
              { offset: 1, value: 1 },
            ],
            provenance: "observed-time-series",
            confidence: 0.8,
            gaps: [],
          },
        ],
      }),
    )!;
    expect(out.target).toBe("waapi");
    const offsets = Array.from(out.js.matchAll(/offset:\s*([0-9.]+)/g), (m) => Number(m[1]));
    expect(offsets).toEqual([0, 0.5, 1]);
    expect(out.js).toContain('const reverseOptions = { ...reverseTiming, direction: "reverse" };');
    expect(out.js).toContain("el.animate(frames, reverseOptions)");
    expect(out.js).not.toContain("frames.slice().reverse()");
  });

  it("binds WAAPI listeners to triggerSelector for descendant targets", () => {
    const desc = interaction({
      action: "hover",
      mechanism: "js-raf",
      triggerSelector: "html>body>nav:nth-of-type(1)",
      targetSelector: "html>body>nav:nth-of-type(1) span",
      states: [
        { name: "rest", styles: { opacity: "0" }, attrs: {}, timestampMs: 0 },
        { name: "settled", styles: { opacity: "1" }, attrs: {}, timestampMs: 200 },
      ],
    });
    expect(chooseMicroSynthesisTarget(desc)).toBe("waapi");
    const out = synthesizeMicroInteraction(desc)!;
    expect(out.js).toContain('const el = document.querySelector("html>body>nav:nth-of-type(1) span");');
    expect(out.js).toContain(
      'const triggers = Array.from(document.querySelectorAll("html>body>nav:nth-of-type(1)"));',
    );
    expect(out.js).toContain("!triggers.length");
    expect(out.js).toContain(
      'for (const trig of triggers) trig.addEventListener("mouseenter", playForward);',
    );
    expect(out.js).toContain(
      'for (const trig of triggers) trig.removeEventListener("mouseenter", playForward);',
    );
    expect(out.js).not.toContain('el.addEventListener("mouseenter"');
  });

  it("applies GSAP forward delay and merges non-channel state props into channel timelines", () => {
    const selectorList = "html>body>div:nth-of-type(1), html>body>div:nth-of-type(2)";
    const withChannels = interaction({
      action: "click",
      mechanism: "js-raf",
      triggerSelector: selectorList,
      targetSelector: selectorList,
      timing: timing({ durationMs: 200, delayMs: 50 }),
      states: [
        {
          name: "rest",
          styles: { opacity: "0", transform: "matrix(1, 0, 0, 1, 0, 0)" },
          attrs: {},
          timestampMs: 0,
        },
        {
          name: "settled",
          styles: { opacity: "1", transform: "matrix(1, 0, 0, 1, 12, 0)" },
          attrs: {},
          timestampMs: 200,
        },
      ],
      channels: [
        {
          property: "opacity",
          keyframes: [
            { offset: 0, value: 0 },
            { offset: 0.5, value: 0.6 },
            { offset: 1, value: 1 },
          ],
          provenance: "observed-time-series",
          confidence: 0.8,
          gaps: [],
        },
      ],
    });
    const out = synthesizeMicroInteraction(withChannels)!;
    expect(out.target).toBe("gsap");
    expect(out.js).toMatch(/gsap\.timeline\(\{[^}]*delay:\s*0\.05/);
    expect(out.js).toContain("0.6");
    expect(out.js).toContain("x: 12");
  });

  it("flags css-animation reverse timing as unsupported instead of dropping it silently", () => {
    const out = synthesizeMicroInteraction(
      interaction({
        mechanism: "css-animation",
        reverseTiming: timing({
          durationMs: 150,
          easing: { raw: "ease-in", normalized: "ease-in", source: "exact", fitError: 0 },
        }),
      }),
    )!;
    expect(out.target).toBe("css");
    expect(out.gaps).toContain("unsupported-css");
    expect(out.warnings.some((w) => /reverse timing/i.test(w))).toBe(true);
    expect(out.css).toContain("unsupported-css: reverse timing not representable by css-animation");
    expect(out.css).toContain("@keyframes aww-micro-");
  });

  it("flags out-of-range GSAP numeric transform values instead of clamping silently", () => {
    const selectorList = "html>body>div:nth-of-type(1), html>body>div:nth-of-type(2)";
    const hugeState = synthesizeMicroInteraction(
      interaction({
        action: "hover",
        mechanism: "js-raf",
        triggerSelector: selectorList,
        targetSelector: selectorList,
        states: [
          {
            name: "rest",
            styles: { transform: "matrix(1, 0, 0, 1, 2000000000, 0)" },
            attrs: {},
            timestampMs: 0,
          },
          {
            name: "settled",
            styles: { transform: "matrix(1, 0, 0, 1, 0, 0)" },
            attrs: {},
            timestampMs: 200,
          },
        ],
      }),
    )!;
    expect(hugeState.target).toBe("gsap");
    expect(hugeState.gaps).toContain("unsupported-css");
    expect(hugeState.warnings.some((w) => /out of range/i.test(w))).toBe(true);
    expect(hugeState.js).not.toContain("1000000000");

    const hugeChannel = synthesizeMicroInteraction(
      interaction({
        action: "hover",
        mechanism: "js-raf",
        triggerSelector: selectorList,
        targetSelector: selectorList,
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
            provenance: "observed-time-series",
            confidence: 0.8,
            gaps: [],
          },
          {
            property: "transform.x",
            keyframes: [
              { offset: 0, value: 0 },
              { offset: 1, value: 2000000000 },
            ],
            provenance: "observed-time-series",
            confidence: 0.8,
            gaps: [],
          },
        ],
      }),
    )!;
    expect(hugeChannel.gaps).toContain("unsupported-css");
    expect(hugeChannel.warnings.some((w) => /out of range/i.test(w))).toBe(true);
    expect(hugeChannel.js).not.toContain("1000000000");
  });
});
