import { describe, expect, it } from "vitest";
import { gsapEaseFromEvidence, synthesizeTimelineCode, synthesizeTimelineGroupCode } from "../src/motion-synthesis.js";
import { chooseScrollSynthesisTarget, renderCssScrollAnimation, renderInitialStateCss, renderReducedMotionCss } from "../src/motion-emit.js";
import { nextMotionSkeletons, webMotionSkeletons } from "../src/motion-skeletons.js";
import { buildGsapStub } from "../src/gsap-stub.js";
import type { MotionManifest, MotionTrigger } from "../src/motion-manifest.js";

const base = (over: Partial<MotionTrigger> = {}): MotionTrigger => ({
  selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)", start: 100, end: 900, scrub: true, pin: false,
  durationMs: null, ease: "power3.out",
  channels: [{ property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1, easing: "power3.out" }] }],
  mechanism: "gsap-scrolltrigger", motionKind: "scrub", ...over,
});

it("preserves exact ease/pin/snap and groups stagger timelines without fallback none", () => {
  const code = synthesizeTimelineCode(base({ pin: true, pinSpacingPx: 500, snap: { points: [0, 0.5, 1], direction: null, delayMs: null } }))!;
  expect(code).toContain('ease: "power3.out"');
  expect(code).toContain("pin: true");
  expect(code).toContain("snap:");
  expect(code).not.toContain("defaults: { ease: \"none\" }");
  const a = base({ selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)", staggerGroup: "stagger-1", timelineId: "tl-1", staggerIndex: 0, staggerMs: 80 });
  const b = base({ selector: "html>body>section:nth-of-type(1)>div:nth-of-type(2)", staggerGroup: "stagger-1", timelineId: "tl-1", staggerIndex: 1, staggerMs: 80 });
  const grouped = synthesizeTimelineGroupCode([a, b])!;
  expect(grouped.match(/gsap\.timeline\(/g)).toHaveLength(1);
  expect(grouped).toContain("div:nth-of-type(1)");
  expect(grouped).toContain("div:nth-of-type(2)");
  expect(grouped).toMatch(/stagger|0\.08/);
});

it("marks approximate GSAP easing fallback instead of hiding it", () => {
  const approx = gsapEaseFromEvidence({ raw: "linear(0, 0.2 40%, 1)", normalized: "linear(0, 0.2 40%, 1)", source: "exact", fitError: 0 });
  expect(approx.approximate).toBe(true);
  const code = synthesizeTimelineCode(base({ scrub: false, motionKind: "enter", ease: "linear(0, 0.2 40%, 1)", easeEvidence: { raw: "linear(0, 0.2 40%, 1)", normalized: "linear(0, 0.2 40%, 1)", source: "exact", fitError: 0 } }))!;
  expect(code).toMatch(/unmeasured-easing|approximated/i);
});

it("emits safe initial/reduced-motion CSS and chooses CSS scroll only for simple CSS timelines", () => {
  const manifest: MotionManifest = {
    version: 1, measured: true, sections: [], pageTriggers: [base({
      selector: "html>body>div:nth-of-type(1)", mechanism: "css-view-timeline", pin: false, snap: null,
      keyframes: [{ progress: 0, styles: { opacity: "0", transform: "translateY(20px)", backgroundImage: 'url("https://u:p@x.test/a.png?token=secret")' } }, { progress: 1, styles: { opacity: "1" } }],
    })], pageAnimatedSelectors: ["html>body>div:nth-of-type(1)"],
    variants: [{ kind: "reducedMotion", value: "reduce", motion: "none", trackCount: 0, triggerCount: 0, interactionCount: 0, gaps: [] }],
  } as any;
  const css = renderInitialStateCss(manifest);
  expect(css).toContain("opacity: 0");
  expect(css).not.toMatch(/token=secret|u:p@/);
  expect(renderReducedMotionCss(manifest)).toContain("prefers-reduced-motion: reduce");
  const simple = manifest.pageTriggers[0]!;
  expect(chooseScrollSynthesisTarget(simple)).toBe("css-scroll");
  const cssScroll = renderCssScrollAnimation(simple)!;
  expect(cssScroll.css).toContain("animation-timeline: view()");
  expect(cssScroll.css).toContain("prefers-reduced-motion: no-preference");
  expect(chooseScrollSynthesisTarget({ ...simple, pin: true })).toBe("gsap");
  expect(chooseScrollSynthesisTarget({ ...simple, snap: { points: [0, 1], direction: null, delayMs: null } })).toBe("gsap");
});

it("classifies exact GSAP tokens, linear/none, known and nearest bezier curves honestly", () => {
  expect(gsapEaseFromEvidence({ raw: "power3.out", normalized: "power3.out", source: "exact", fitError: 0 })).toEqual({
    ease: "power3.out",
    approximate: false,
  });
  expect(gsapEaseFromEvidence({ raw: "linear", normalized: "linear", source: "exact", fitError: 0 })).toEqual({
    ease: "none",
    approximate: false,
  });
  expect(
    gsapEaseFromEvidence({ raw: "cubic-bezier(0.25, 0.1, 0.25, 1)", normalized: "cubic-bezier(0.25, 0.1, 0.25, 1)", source: "exact", fitError: 0 }),
  ).toEqual({ ease: "power2.out", approximate: false });
  expect(
    gsapEaseFromEvidence({ raw: "cubic-bezier(0.3, 0.11, 0.26, 0.99)", normalized: "cubic-bezier(0.3, 0.11, 0.26, 0.99)", source: "exact", fitError: 0 }).approximate,
  ).toBe(true);
});

it("emits skeleton initial CSS and skips simple css-scroll triggers from GSAP", () => {
  const trigger = base({
    selector: "html>body>div:nth-of-type(1)", mechanism: "css-view-timeline", pin: false, snap: null,
    keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
  });
  const manifest: MotionManifest = {
    version: 1, measured: true,
    sections: [{ id: "s", component: "Section01", measured: true, triggers: [trigger], initialHidden: [], animatedSelectors: [trigger.selector] }],
    pageTriggers: [], pageAnimatedSelectors: [],
    variants: [{ kind: "reducedMotion", value: "reduce", motion: "none", trackCount: 0, triggerCount: 0, interactionCount: 0, gaps: ["reduced-motion-absent"] }],
  } as any;
  const next = Object.fromEntries(nextMotionSkeletons(manifest).map((f) => [f.path, f.content]));
  expect(next["components/motion.initial.css"]).toContain("opacity: 0");
  expect(next["components/motion.initial.css"]).toContain("animation-timeline: view()");
  expect(next["components/motion.initial.css"]).toContain("reduced-motion-absent");
  expect(next["components/motion.initial.css"]).not.toContain("</style");
  expect(next["components/MotionRoot.tsx"]).toContain('import "./motion.initial.css";');
  expect(next["hooks/useSection01Motion.ts"]).not.toContain(".fromTo(");
  const web = Object.fromEntries(webMotionSkeletons(manifest).map((f) => [f.path, f.content]));
  expect(web["src/animations/motion.initial.css"]).toContain("opacity: 0");
  expect(web["src/animations/registry.js"]).toContain('import "./motion.initial.css";');
  expect(web["src/animations/section01.js"]).not.toContain(".fromTo(");
});

it("synthesizes evidence timelines and initial CSS fallback in the gsap stub", () => {
  const graph = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [], visualTracks: [],
    triggers: [{
      id: "tr1", sceneId: "s", selector: ".box", trackIds: ["tk1"], mechanism: "gsap-scrolltrigger", kind: "scroll-scrub",
      range: { startPx: 0, endPx: 500, scrollMode: "document", pin: true, pinSpacingPx: 400, scrub: true, snap: { points: [0, 1], direction: null, delayMs: null } },
      timing: { durationMs: null, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null, easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 } },
      provenance: "gsap-registry", confidence: 1, gaps: [],
    }],
    tracks: [{
      id: "tk1", selector: ".box",
      channels: [{ property: "opacity", keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }], provenance: "gsap-registry", confidence: 1, gaps: [] }],
      timing: { durationMs: null, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null, easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 } },
      provenance: "gsap-registry", confidence: 1, gaps: [],
    }],
    variants: [], truncated: false, gaps: [], limitations: [],
  };
  const stub = buildGsapStub(null, { anims: [], gsapTriggers: [], evidence: graph });
  expect(stub).toContain("evidence motion");
  expect(stub).toContain("snap:");
  expect(stub).toContain("pin: true");
  expect(stub).toContain("opacity: 0");
});
