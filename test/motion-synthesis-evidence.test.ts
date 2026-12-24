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

const cssSimple = (over: Partial<MotionTrigger> = {}): MotionTrigger =>
  base({
    selector: "html>body>div:nth-of-type(1)",
    mechanism: "css-scroll-timeline",
    pin: false,
    snap: null,
    ease: "ease-out",
    channels: [{
      property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [],
      keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
    }],
    keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
    ...over,
  });

it("preserves exact ease/pin/snap/pinSpacing and groups stagger timelines without fallback none", () => {
  const code = synthesizeTimelineCode(base({
    pin: true, pinSpacingPx: 500,
    snap: { points: [0, 1.5, -0.5, 0.5], direction: "DiReCtIoNaL", delayMs: 120 },
  }))!;
  expect(code).toContain('ease: "power3.out"');
  expect(code).toContain("pin: true");
  expect(code).toContain("pinSpacing: true");
  expect(code).toContain("measured pinSpacingPx: 500");
  expect(code).toContain("snapTo: [0, 1, 0, 0.5]");
  expect(code).toContain("directional: true");
  expect(code).toContain("delay: 0.12");
  expect(code).not.toContain('direction: "');
  expect(code).not.toContain("defaults: { ease: \"none\" }");
  const zeroSpacing = synthesizeTimelineCode(base({ pin: true, pinSpacingPx: 0 }))!;
  expect(zeroSpacing).toContain("pinSpacing: false");
  const unmeasured = synthesizeTimelineCode(base({ pin: true, pinSpacingPx: null }))!;
  expect(unmeasured).toContain("pinSpacing: true");
  expect(unmeasured).toContain("gap: unmeasured-pin");
  expect(unmeasured).toContain("pinSpacingPx not measured");
  const a = base({ selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)", staggerGroup: "stagger-1", timelineId: "tl-1", staggerIndex: 0, staggerMs: 80 });
  const b = base({ selector: "html>body>section:nth-of-type(1)>div:nth-of-type(2)", staggerGroup: "stagger-1", timelineId: "tl-1", staggerIndex: 1, staggerMs: 80 });
  const grouped = synthesizeTimelineGroupCode([a, b])!;
  expect(grouped.match(/gsap\.timeline\(/g)).toHaveLength(1);
  expect(grouped).toContain("div:nth-of-type(1)");
  expect(grouped).toContain("div:nth-of-type(2)");
  expect(grouped).toMatch(/stagger|0\.08/);
  expect(grouped).toContain(", 0.08)");
  const pinnedParent = base({
    selector: "html>body>section:nth-of-type(1)",
    pin: true,
    timelineId: "tl-pin",
  });
  const pinnedChild = base({
    selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)",
    pin: true,
    timelineId: "tl-pin",
    scrollTriggerSelector: "html>body>section:nth-of-type(1)",
  });
  const pinnedGroup = synthesizeTimelineGroupCode([pinnedParent, pinnedChild])!;
  expect(pinnedGroup.match(/gsap\.timeline\(/g)).toHaveLength(1);
  expect(pinnedGroup).toContain('trigger: "html>body>section:nth-of-type(1)"');
  expect(pinnedGroup).toContain("pin: true");
  expect(pinnedGroup).not.toContain('trigger: "html>body>section:nth-of-type(1)>div:nth-of-type(1)"');
  const enterA = base({
    selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)",
    motionKind: "enter",
    scrub: false,
    timelineId: "tl-enter",
    scrollTriggerSelector: "html>body>section:nth-of-type(1)",
  });
  const enterB = base({
    selector: "html>body>section:nth-of-type(1)>div:nth-of-type(2)",
    motionKind: "enter",
    scrub: false,
    timelineId: "tl-enter",
    scrollTriggerSelector: "html>body>section:nth-of-type(1)",
  });
  const enterGroup = synthesizeTimelineGroupCode([enterA, enterB])!;
  expect(enterGroup.match(/gsap\.timeline\(/g)).toHaveLength(1);
  expect(enterGroup).toContain('trigger: "html>body>section:nth-of-type(1)"');
  expect(enterGroup.match(/\.fromTo\("[^"]+", \{[^}]*\}, \{[^}]*\}, 0\)/g)).toHaveLength(2);
});

it("marks approximate GSAP easing fallback instead of hiding it", () => {
  const approx = gsapEaseFromEvidence({ raw: "linear(0, 0.2 40%, 1)", normalized: "linear(0, 0.2 40%, 1)", source: "exact", fitError: 0 });
  expect(approx.approximate).toBe(true);
  const code = synthesizeTimelineCode(base({
    scrub: false, motionKind: "enter", ease: "linear(0, 0.2 40%, 1)",
    channels: [{ property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] }],
    easeEvidence: { raw: "linear(0, 0.2 40%, 1)", normalized: "linear(0, 0.2 40%, 1)", source: "exact", fitError: 0 },
  }))!;
  expect(code).toMatch(/unmeasured-easing|approximated/i);
  expect(code).toContain("ease: \"power2.out\"");
});

it("emits safe initial/reduced-motion CSS and chooses CSS scroll only for simple exact CSS timelines", () => {
  const manifest: MotionManifest = {
    version: 1, measured: true, sections: [], pageTriggers: [cssSimple({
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
  expect(cssScroll.css).toContain("animation: aww-scroll-");
  expect(cssScroll.css).toContain("linear both");
  expect(cssScroll.css).toContain("animation-timing-function: ease-out");
  expect(cssScroll.css).toContain("animation-timeline: scroll(root block)");
  expect(cssScroll.css).toContain("animation-range: 100px 900px");
  expect(cssScroll.css).toContain("prefers-reduced-motion: no-preference");
  expect(chooseScrollSynthesisTarget({ ...simple, pin: true })).toBe("gsap");
  expect(chooseScrollSynthesisTarget({ ...simple, snap: { points: [0, 1], direction: null, delayMs: null } })).toBe("gsap");
  // GSAP-token easing is only an approximation for CSS scroll and must stay GSAP.
  const tokenEased = { ...simple, ease: "power3.out" };
  expect(chooseScrollSynthesisTarget(tokenEased)).toBe("gsap");
  expect(renderCssScrollAnimation(tokenEased)).toBeNull();
});

it("routes view() timelines to GSAP instead of emitting a wrong absolute view animation-range", () => {
  const viewTrigger = cssSimple({
    selector: "#view-box",
    mechanism: "css-view-timeline",
    start: 500,
    end: 700,
    ease: "linear",
    keyframes: undefined,
    channels: [{
      property: "opacity", provenance: "runtime-api", confidence: 1, gaps: [],
      keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }],
    }],
  });
  expect(chooseScrollSynthesisTarget(viewTrigger)).toBe("gsap");
  expect(renderCssScrollAnimation(viewTrigger)).toBeNull();
  const manifest: MotionManifest = {
    version: 1, measured: true, sections: [], pageTriggers: [viewTrigger],
    pageAnimatedSelectors: ["#view-box"], variants: [],
  } as any;
  const initial = renderInitialStateCss(manifest);
  expect(initial).not.toContain("animation-timeline: view()");
  expect(initial).not.toContain("animation-range: 500px 700px");
  const web = Object.fromEntries(webMotionSkeletons(manifest).map((f) => [f.path, f.content]));
  const css = web["src/animations/motion.initial.css"] ?? "";
  expect(css).not.toContain("animation-timeline: view()");
  expect(css).not.toContain("animation-range: 500px 700px");
  expect(web["src/animations/page.js"]).toContain('gsap.timeline({');
  expect(web["src/animations/page.js"]).toContain('trigger: "#view-box"');
});

it("classifies exact GSAP tokens, linear/none, and approximate CSS/easing mappings honestly", () => {
  expect(gsapEaseFromEvidence({ raw: "power3.out", normalized: "power3.out", source: "exact", fitError: 0 })).toEqual({
    ease: "power3.out",
    approximate: false,
  });
  expect(gsapEaseFromEvidence({ raw: "linear", normalized: "linear", source: "exact", fitError: 0 })).toEqual({
    ease: "none",
    approximate: false,
  });
  expect(gsapEaseFromEvidence({ raw: "none", normalized: "none", source: "none", fitError: 0 })).toEqual({
    ease: "none",
    approximate: false,
  });
  expect(
    gsapEaseFromEvidence({ raw: "ease-out", normalized: "ease-out", source: "exact", fitError: 0 }),
  ).toEqual({ ease: "power2.out", approximate: true });
  expect(
    gsapEaseFromEvidence({ raw: "cubic-bezier(0.25, 0.1, 0.25, 1)", normalized: "cubic-bezier(0.25, 0.1, 0.25, 1)", source: "exact", fitError: 0 }),
  ).toEqual({ ease: "power2.out", approximate: true });
  expect(
    gsapEaseFromEvidence({ raw: "cubic-bezier(0.3, 0.11, 0.26, 0.99)", normalized: "cubic-bezier(0.3, 0.11, 0.26, 0.99)", source: "exact", fitError: 0 }).approximate,
  ).toBe(true);
  const keywordCode = synthesizeTimelineCode(base({
    ease: "ease-out",
    channels: [{ property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] }],
  }))!;
  expect(keywordCode).toContain("// unmeasured-easing: ease-out approximated as power2.out");
});

it("emits skeleton initial CSS, warnings, and skips css-scroll only when renderable", () => {
  const trigger = cssSimple({
    gaps: ["unmeasured-duration", "*/</style><script>\n" as any],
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
  expect(next["components/motion.initial.css"]).toContain("animation-timeline: scroll(root block)");
  expect(next["components/motion.initial.css"]).toContain("/* css-scroll warning:");
  expect(next["components/motion.initial.css"]).toContain("unmeasured-duration");
  expect(next["components/motion.initial.css"]).not.toMatch(/\*\/<\/style|\/<\/style|<script/);
  expect(next["components/motion.initial.css"]).toContain("reduced-motion-absent");
  expect(next["components/motion.initial.css"]).not.toContain("</style");
  expect(next["components/MotionRoot.tsx"]).toContain('import "./motion.initial.css";');
  expect(next["hooks/useSection01Motion.ts"]).not.toContain(".fromTo(");
  const web = Object.fromEntries(webMotionSkeletons(manifest).map((f) => [f.path, f.content]));
  expect(web["src/animations/motion.initial.css"]).toContain("opacity: 0");
  expect(web["src/animations/motion.initial.css"]).toContain("/* css-scroll warning:");
  expect(web["src/animations/registry.js"]).toContain('import "./motion.initial.css";');
  expect(web["src/animations/section01.js"]).not.toContain(".fromTo(");

  // Approximate GSAP-token easing is not CSS-scroll renderable: keep a GSAP timeline in the hook.
  const tokenTrigger = cssSimple({
    ease: "power3.out",
    gaps: [],
    keyframes: undefined,
    channels: [{ property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] }],
  });
  const tokenManifest: MotionManifest = {
    version: 1, measured: true,
    sections: [{ id: "s", component: "Section01", measured: true, triggers: [tokenTrigger], initialHidden: [], animatedSelectors: [tokenTrigger.selector] }],
    pageTriggers: [], pageAnimatedSelectors: [], variants: [],
  } as any;
  const tokenNext = Object.fromEntries(nextMotionSkeletons(tokenManifest).map((f) => [f.path, f.content]));
  expect(tokenNext["hooks/useSection01Motion.ts"]).toContain(".fromTo(");
  expect(tokenNext["components/motion.initial.css"]).not.toContain("animation-timeline: view()");
});

it("synthesizes evidence timelines, initial CSS fallback, and suppresses overlapping census timelines in the gsap stub", () => {
  const graph = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [], visualTracks: [{ id: "vt1", selector: ".canvas", renderer: "webgl", opaque: true, roi: { x: 0, y: 0, width: 1, height: 1 }, frames: [], provenance: "visual-inference", confidence: 0.5, gaps: [] }],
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
  const stub = buildGsapStub(null, {
    anims: [{ selector: ".box", durationMs: 500, easing: "power1.out", scrub: false, pin: false }],
    gsapTriggers: [],
    observed: {
      scrollMode: "document", maxScrollPx: 500, steps: 2, candidateCount: 1, changedCount: 1, truncated: false, limitations: [],
      tracks: [{ selector: ".box", tag: "div", props: ["opacity"], startPx: 0, endPx: 500, scrub: true, pin: false, source: "observed", keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }] }],
      groups: [],
    },
    evidence: graph,
  });
  expect(stub).toContain("evidence motion");
  expect(stub).toContain("snap:");
  expect(stub).toContain("pin: true");
  expect(stub).toContain("pinSpacing: true");
  expect(stub).toContain("opacity: 0");
  expect(stub).toContain("opaque-renderer: .canvas (webgl) not recreated");
  expect(stub).not.toContain("census anim: .box");
  expect(stub).not.toContain("observed motion: .box");
});

it("does not regroup legacy stagger-group triggers or lose ScrollTrigger ranges", () => {
  const legacyTrigger = (selector: string, start: number, end: number) => ({
    selector, start, end, scrub: true, pin: false, durationMs: null, ease: null,
    staggerGroup: "legacy-stagger", motionKind: "scrub" as const,
    keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
  });
  const a = legacyTrigger(".a", 100, 500);
  const b = legacyTrigger(".b", 600, 1000);
  const grouped = synthesizeTimelineGroupCode([a, b])!;
  expect(grouped.match(/gsap\.timeline\(/g)).toHaveLength(2);
  expect(grouped).toContain("start: 100");
  expect(grouped).toContain("end: 500");
  expect(grouped).toContain("start: 600");
  expect(grouped).toContain("end: 1000");
  const sameRangeA = legacyTrigger(".a", 100, 500);
  const sameRangeB = legacyTrigger(".b", 100, 500);
  const sameRangeGrouped = synthesizeTimelineGroupCode([sameRangeA, sameRangeB])!;
  expect(sameRangeGrouped.match(/gsap\.timeline\(/g)).toHaveLength(2);

  const manifest = {
    version: 1, measured: true,
    sections: [{ id: "s", component: "Section01", measured: true, triggers: [a, b], initialHidden: [], animatedSelectors: [".a", ".b"] }],
    pageTriggers: [], pageAnimatedSelectors: [],
  } as any;
  const next = Object.fromEntries(nextMotionSkeletons(manifest).map((f) => [f.path, f.content]));
  expect(next["hooks/useSection01Motion.ts"]).toContain("start: 100");
  expect(next["hooks/useSection01Motion.ts"]).toContain("end: 500");
  expect(next["hooks/useSection01Motion.ts"]).toContain("start: 600");
  expect(next["hooks/useSection01Motion.ts"]).toContain("end: 1000");
  expect(next["components/motion.initial.css"]).toBeUndefined();

  const mismatchA = base({ selector: ".a", timelineId: "tl-1", start: 100, end: 500 });
  const mismatchB = base({ selector: ".b", timelineId: "tl-1", start: 600, end: 1000 });
  const mismatched = synthesizeTimelineGroupCode([mismatchA, mismatchB])!;
  expect(mismatched.match(/gsap\.timeline\(/g)).toHaveLength(2);
  expect(mismatched).toContain("start: 100");
  expect(mismatched).toContain("end: 500");
  expect(mismatched).toContain("start: 600");
  expect(mismatched).toContain("end: 1000");
});

it("preserves channel keyframe endpoints and even interior spacing when capped in resolveChannels", () => {
  const keyframes = Array.from({ length: 30 }, (_, i) => ({ offset: i / 29, value: i }));
  const code = synthesizeTimelineCode(base({
    scrub: true,
    motionKind: "scrub",
    ease: "none",
    durationMs: null,
    channels: [{
      property: "opacity", provenance: "observed-time-series", confidence: 0.8, gaps: [],
      keyframes,
    }],
  }))!;
  expect(code).toContain('{ opacity: "0" }');
  expect(code).toContain('opacity: "29"');
  expect(code).not.toContain('opacity: "30"');
  // 24 capped keyframes produce 23 chained segments (1 fromTo + 22 .to).
  expect((code.match(/\.to\(/g) ?? []).length).toBe(22);
  expect(code).toContain('opacity: "1"');
  expect(code).not.toContain('opacity: "2"');
});

it("uses channel explicit easing over trigger easeEvidence and maps enter offsets against full duration", () => {
  const channelCode = synthesizeTimelineCode(base({
    scrub: false, motionKind: "enter", ease: "power2.out", durationMs: 1000,
    easeEvidence: { raw: "linear(0, 0.2 40%, 1)", normalized: "linear(0, 0.2 40%, 1)", source: "exact", fitError: 0 },
    channels: [{
      property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [],
      keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1, easing: "power2.in" }],
    }],
  }))!;
  expect(channelCode).toMatch(/ease:\s*"power2\.in"/);

  const offsetsCode = synthesizeTimelineCode(base({
    scrub: false, motionKind: "enter", ease: "power2.out", durationMs: 1000,
    channels: [
      { property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 0.5, value: 0.5 }] },
      { property: "transform.x", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0.5, value: 0 }, { offset: 1, value: 100 }] },
    ],
  }))!;
  expect(offsetsCode.match(/duration: 0\.5/g)).toHaveLength(2);
  expect(offsetsCode).not.toContain("duration: 1");
  expect(offsetsCode).toContain(", 0.5)");
});

it("reports honest comments for snap labels, gaps, duration fallback, pin spacing, and opaque visual tracks", () => {
  const unsupported = synthesizeTimelineCode(base({
    snap: { points: [], direction: "up\n</script>", delayMs: 50 },
  }))!;
  expect(unsupported).toContain("empty points captured");
  expect(unsupported).toContain("unsupported direction label up \\u003c/script\\u003e ignored");
  expect(unsupported).not.toContain("snapTo:");
  expect(unsupported).not.toContain("</script>");

  const comments = synthesizeTimelineCode(base({
    scrub: false, motionKind: "enter", durationMs: null, ease: "power2.out",
    pin: true, pinSpacingPx: null,
    gaps: ["unmeasured-duration", "unmeasured-easing"],
    channels: [{ property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] }],
    visualTracks: [{ id: "vt1", selector: "</script>\n.canvas", renderer: "webgl", opaque: true, roi: { x: 0, y: 0, width: 1, height: 1 }, frames: [], provenance: "visual-inference", confidence: 0.5, gaps: [] }],
  } as any))!;
  expect(comments).toContain("unmeasured-duration: enter duration fallback 0.6s");
  expect(comments).toContain("gap: unmeasured-pin");
  expect(comments).toContain("pinSpacingPx not measured");
  expect(comments).toContain("pinSpacing: true");
  expect(comments).toContain("// gap: unmeasured-duration");
  expect(comments).toContain("// gap: unmeasured-easing");
  expect(comments).toContain("opaque-renderer:");
  expect(comments).not.toContain("</script>");
});

it("chooses CSS scroll only when channel declarations/easing are renderable and reports all renderer warnings", () => {
  const invalidProperty = cssSimple({
    keyframes: undefined,
    channels: [{ property: "bad;prop", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] }],
  });
  expect(chooseScrollSynthesisTarget(invalidProperty)).toBe("gsap");
  expect(renderCssScrollAnimation(invalidProperty)).toBeNull();

  const conflicting = cssSimple({
    keyframes: undefined,
    ease: "linear",
    channels: [
      { property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0, easing: "linear" }, { offset: 1, value: 1 }] },
      { property: "filter", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: "none", easing: "ease-out" }, { offset: 1, value: "blur(0px)" }] },
    ],
  });
  expect(chooseScrollSynthesisTarget(conflicting)).toBe("gsap");
  expect(renderCssScrollAnimation(conflicting)).toBeNull();

  const badQuote = cssSimple({
    keyframes: [{ progress: 0, styles: { opacity: "0", "font-family": '"' } }, { progress: 1, styles: { opacity: "1", content: '"x\\' } }],
  });
  const badCss = renderCssScrollAnimation(badQuote)!;
  expect(badCss.css).not.toContain("font-family");
  expect(badCss.css).not.toContain("content:");
  expect(badCss.warnings.some((warning) => /skipped \d+ unsafe declaration/.test(warning))).toBe(true);
  expect(renderInitialStateCss({
    version: 1, measured: true, sections: [], pageTriggers: [badQuote], pageAnimatedSelectors: [],
  } as any)).not.toContain("font-family");

  const hostile = cssSimple({
    selector: "</style><script>alert(1)</script>",
    gaps: ["unmeasured-duration"],
    keyframes: [{ progress: 0, styles: { opacity: "0", color: "red\u2028</style><script>alert(1)</script>" } }, { progress: 1, styles: { opacity: "1" } }],
  });
  const hostileCss = renderCssScrollAnimation(hostile)!;
  expect(hostileCss.css).not.toMatch(/<\/style|<script/);
  expect(hostileCss.css).toContain("\\3c /style>");
  expect(hostileCss.css).not.toContain("\u2028");
  expect(hostileCss.warnings.some((warning) => warning.includes("unmeasured-duration"))).toBe(true);
});

it("emits neutral reduced-motion fallback for hidden content without a captured final frame", () => {
  const manifest: MotionManifest = {
    version: 1, measured: true, sections: [], pageTriggers: [base({
      selector: "#fade", mechanism: "css-view-timeline", scrub: true, pin: false, snap: null,
      keyframes: undefined,
      channels: [{ property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }] }],
    })], pageAnimatedSelectors: ["#fade"],
  } as any;
  expect(renderInitialStateCss(manifest)).toContain("opacity: 0");
  const reduced = renderReducedMotionCss(manifest);
  expect(reduced).toContain("prefers-reduced-motion: reduce");
  expect(reduced).toContain("opacity: 1");
});

it("caps direct channel/keyframe inputs with budget warnings", () => {
  const channels = Array.from({ length: 100 }, (_, i) => ({
    property: "opacity",
    provenance: "gsap-registry" as const,
    confidence: 1,
    gaps: [],
    keyframes: Array.from({ length: 100 }, (_, j) => ({ offset: j / 99, value: j / 99 })),
  }));
  const trigger = cssSimple({
    selector: "#capped", ease: "linear", keyframes: undefined,
    channels: channels.map((channel, i) => ({ ...channel, property: i === 0 ? "opacity" : `--p${i}` })),
  });
  expect(chooseScrollSynthesisTarget(trigger)).toBe("css-scroll");
  const rendered = renderCssScrollAnimation(trigger)!;
  expect(rendered.warnings.some((warning) => warning.includes("budget-truncated"))).toBe(true);
  expect(rendered.css.length).toBeLessThan(30000);
  const code = synthesizeTimelineCode(base({ ...trigger, mechanism: "gsap-scrolltrigger" }))!;
  expect(code).toContain("budget-truncated");
  expect(code.length).toBeLessThan(20000);

  const legacyCapped = synthesizeTimelineCode(base({
    scrub: true, ease: "power2.out", channels: [], mechanism: "gsap-scrolltrigger",
    keyframes: Array.from({ length: 100 }, (_, i) => ({
      progress: i / 99,
      styles: { opacity: String(i / 99) },
    })),
  }))!;
  expect(legacyCapped).toContain("budget-truncated");
  expect((legacyCapped.match(/\.to\(/g) ?? []).length).toBeLessThanOrEqual(63);
});

it("rejects CSS-scroll for heterogeneous or explicit-vs-omitted channel easing", () => {
  const baseChannels = (opacityEase?: string, transformEase?: string) => [
    {
      property: "opacity", provenance: "gsap-registry" as const, confidence: 1, gaps: [],
      keyframes: [{ offset: 0, value: 0, ...(opacityEase ? { easing: opacityEase } : {}) }, { offset: 1, value: 1 }],
    },
    {
      property: "transform.x", provenance: "gsap-registry" as const, confidence: 1, gaps: [],
      keyframes: [{ offset: 0, value: 0, ...(transformEase ? { easing: transformEase } : {}) }, { offset: 1, value: 100 }],
    },
  ];
  const explicitVsOmitted = cssSimple({
    ease: "linear", keyframes: undefined, channels: baseChannels(undefined, "ease-out"),
  });
  expect(chooseScrollSynthesisTarget(explicitVsOmitted)).toBe("gsap");
  expect(renderCssScrollAnimation(explicitVsOmitted)).toBeNull();

  const sameValueExplicitVsOmitted = cssSimple({
    ease: "linear", keyframes: undefined, channels: baseChannels(undefined, "linear"),
  });
  expect(chooseScrollSynthesisTarget(sameValueExplicitVsOmitted)).toBe("gsap");

  const differingEffective = cssSimple({
    ease: "linear", keyframes: undefined,
    channels: [
      { property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] },
      { property: "transform.x", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0.5, value: 0, easing: "ease-out" }, { offset: 1, value: 100 }] },
    ],
  });
  expect(chooseScrollSynthesisTarget(differingEffective)).toBe("gsap");
  expect(renderCssScrollAnimation(differingEffective)).toBeNull();

  const homogeneous = cssSimple({
    ease: "linear", keyframes: undefined, channels: baseChannels("ease-out", "ease-out"),
  });
  expect(chooseScrollSynthesisTarget(homogeneous)).toBe("css-scroll");
  expect(renderCssScrollAnimation(homogeneous)?.css).toContain("animation-timing-function: ease-out");
});

it("respects fitted fitError thresholds for linear and exact GSAP token easing", () => {
  expect(
    gsapEaseFromEvidence({ raw: null, normalized: "linear", source: "fitted", fitError: 0.005 }),
  ).toEqual({ ease: "none", approximate: false });
  expect(
    gsapEaseFromEvidence({ raw: null, normalized: "none", source: "fitted", fitError: 0 }),
  ).toEqual({ ease: "none", approximate: false });
  expect(
    gsapEaseFromEvidence({ raw: null, normalized: "power2.out", source: "fitted", fitError: 0 }),
  ).toEqual({ ease: "power2.out", approximate: false });
  expect(
    gsapEaseFromEvidence({ raw: null, normalized: "power2.out", source: "fitted", fitError: 0.05 }).approximate,
  ).toBe(true);
  expect(
    gsapEaseFromEvidence({ raw: null, normalized: "linear", source: "fitted", fitError: null }).approximate,
  ).toBe(true);
  expect(
    gsapEaseFromEvidence({ raw: "cubic-bezier(0.25, 0.1, 0.25, 1)", normalized: "cubic-bezier(0.25, 0.1, 0.25, 1)", source: "fitted", fitError: 0 }).approximate,
  ).toBe(true);
});

it("preserves trigger gaps in stub evidence rows and emits opaque comments without track rows", () => {
  const graphWithGaps = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [], visualTracks: [],
    triggers: [{
      id: "tr1", sceneId: "s", selector: ".box", trackIds: ["tk1"], mechanism: "gsap-scrolltrigger", kind: "scroll-scrub",
      range: { startPx: 0, endPx: 500, scrollMode: "document", pin: false, pinSpacingPx: null, scrub: true, snap: null },
      timing: { durationMs: null, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null, easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 } },
      provenance: "gsap-registry", confidence: 1, gaps: ["snapshot-dynamic"],
    }],
    tracks: [{
      id: "tk1", selector: ".box",
      channels: [{ property: "opacity", keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }], provenance: "gsap-registry", confidence: 1, gaps: ["budget-truncated"] }],
      timing: { durationMs: null, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null, easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 } },
      provenance: "gsap-registry", confidence: 1, gaps: ["snapshot-dynamic"],
    }],
    variants: [], truncated: false, gaps: [], limitations: [],
  };
  const stubWithGaps = buildGsapStub(null, { anims: [], gsapTriggers: [], evidence: graphWithGaps });
  expect(stubWithGaps).toContain("// gap: snapshot-dynamic");
  expect(stubWithGaps).toContain("// gap: budget-truncated");

  const visualOnly = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [],
    visualTracks: [{ id: "vt1", selector: "</script>\n.canvas", renderer: "webgl", opaque: true, roi: { x: 0, y: 0, width: 1, height: 1 }, frames: [], provenance: "visual-inference", confidence: 0.5, gaps: [] }],
    triggers: [], tracks: [], variants: [], truncated: false, gaps: [], limitations: [],
  };
  const visualStub = buildGsapStub(null, { anims: [], gsapTriggers: [], evidence: visualOnly });
  expect(visualStub).toContain("opaque-renderer:");
  expect(visualStub).toContain(".canvas (webgl) not recreated");
  expect(visualStub).not.toContain("</script> .canvas");
});

it("emits opaque visual-track comments for CSS-only skeletons", () => {
  const trigger = cssSimple({
    gaps: [],
    keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }],
  });
  const evidence = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [],
    visualTracks: [{ id: "vt1", selector: ".canvas", renderer: "webgl", opaque: true, roi: { x: 0, y: 0, width: 1, height: 1 }, frames: [], provenance: "visual-inference", confidence: 0.5, gaps: [] }],
    triggers: [], tracks: [], variants: [], truncated: false, gaps: [], limitations: [],
  };
  const manifest: MotionManifest = {
    version: 1, measured: true,
    sections: [{ id: "s", component: "Section01", measured: true, triggers: [trigger], initialHidden: [], animatedSelectors: [trigger.selector] }],
    pageTriggers: [], pageAnimatedSelectors: [], evidence: evidence as any,
  } as any;
  const next = Object.fromEntries(nextMotionSkeletons(manifest).map((f) => [f.path, f.content]));
  expect(next["components/motion.initial.css"]).toContain("/* opaque-renderer: .canvas (webgl) not recreated */");
  expect(next["components/motion.initial.css"]).toContain("animation-timeline: scroll(root block)");
  expect(next["hooks/useSection01Motion.ts"]).toContain("// opaque-renderer: .canvas (webgl) not recreated");
  expect(next["hooks/useSection01Motion.ts"]).not.toContain(".fromTo(");
});

it("resets initial hiding properties missing from a partially captured final frame under reduced motion", () => {
  const manifest: MotionManifest = {
    version: 1, measured: true, sections: [], pageTriggers: [base({
      selector: "#partial", mechanism: "css-view-timeline", scrub: true, pin: false, snap: null,
      keyframes: undefined,
      channels: [
        { property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] },
        { property: "transform.x", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 20 }] },
      ],
    })], pageAnimatedSelectors: ["#partial"],
  } as any;
  const initial = renderInitialStateCss(manifest);
  expect(initial).toContain("opacity: 0");
  expect(initial).toContain("transform: translateX(20px)");
  const reduced = renderReducedMotionCss(manifest);
  expect(reduced).toContain("opacity: 1");
  expect(reduced).toContain("transform: none");
  expect(reduced).not.toContain("translateX(20px)");
});

it("rejects unbalanced parentheses and brackets in CSS values and selectors", () => {
  const calcManifest: MotionManifest = {
    version: 1, measured: true, sections: [], pageTriggers: [base({
      selector: "div:nth-of-type(1",
      mechanism: "css-view-timeline", scrub: true, pin: false, snap: null,
      keyframes: undefined,
      channels: [
        { property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }] },
        { property: "width", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: "calc(100%" }] },
      ],
    })], pageAnimatedSelectors: [],
  } as any;
  expect(renderInitialStateCss(calcManifest)).not.toContain("calc(");
  expect(renderInitialStateCss(calcManifest)).not.toContain("nth-of-type");

  const badSelectorTrigger = cssSimple({ selector: "div:nth-of-type(1" });
  expect(chooseScrollSynthesisTarget(badSelectorTrigger)).toBe("gsap");
  expect(renderCssScrollAnimation(badSelectorTrigger)).toBeNull();

  const badValues = cssSimple({
    keyframes: [
      { progress: 0, styles: { opacity: "0", width: "calc(100%", "grid-template-columns": "[a" } },
      { progress: 1, styles: { opacity: "1", height: "50%)" } },
    ],
  });
  const rendered = renderCssScrollAnimation(badValues)!;
  expect(rendered.css).not.toContain("calc(");
  expect(rendered.css).not.toContain("[a");
  expect(rendered.css).not.toContain("50%)");
  expect(rendered.warnings.some((warning) => /skipped \d+ unsafe declaration/.test(warning))).toBe(true);
});

it("adds per-property neutral reduced fallback to standalone CSS-scroll output", () => {
  const trigger = cssSimple({
    selector: "#css-partial", mechanism: "css-scroll-timeline", ease: "linear", keyframes: undefined,
    channels: [
      { property: "opacity", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 0 }, { offset: 1, value: 1 }] },
      { property: "transform.x", provenance: "gsap-registry", confidence: 1, gaps: [], keyframes: [{ offset: 0, value: 20 }] },
    ],
  });
  expect(chooseScrollSynthesisTarget(trigger)).toBe("css-scroll");
  const rendered = renderCssScrollAnimation(trigger)!;
  expect(rendered.css).toContain("animation-timeline: scroll(root block)");
  const reduceStart = rendered.css.indexOf("@media (prefers-reduced-motion: reduce)");
  expect(reduceStart).toBeGreaterThan(-1);
  const reduceBlock = rendered.css.slice(reduceStart);
  expect(reduceBlock).toContain("opacity: 1");
  expect(reduceBlock).toContain("transform: none");
  expect(reduceBlock).not.toContain("translateX(20px)");
});

it("keeps stub fallback when evidence has no emitted tracks or only visual-track comments", () => {
  const triggerOnly = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [], visualTracks: [],
    triggers: [{
      id: "tr1", sceneId: "s", selector: ".box", trackIds: ["missing"], mechanism: "gsap-scrolltrigger", kind: "scroll-scrub",
      range: { startPx: 0, endPx: 500, scrollMode: "document", pin: false, pinSpacingPx: null, scrub: true, snap: null },
      timing: { durationMs: null, delayMs: null, staggerMs: null, iterations: null, direction: null, fill: null, easing: { raw: "power2.out", normalized: "power2.out", source: "exact", fitError: 0 } },
      provenance: "gsap-registry", confidence: 1, gaps: [],
    }],
    tracks: [], variants: [], truncated: false, gaps: [], limitations: [],
  };
  const census = {
    anims: [{ selector: ".box", durationMs: 500, easing: "power1.out", scrub: false, pin: false }],
    gsapTriggers: [],
  };
  const censusStub = buildGsapStub(null, { ...census, evidence: triggerOnly });
  expect(censusStub).toContain("census anim: .box");
  expect(censusStub).not.toContain("evidence motion");

  const observedStub = buildGsapStub(null, {
    anims: [],
    gsapTriggers: [],
    observed: {
      scrollMode: "document", maxScrollPx: 500, steps: 2, candidateCount: 1, changedCount: 1, truncated: false, limitations: [],
      tracks: [{ selector: ".box", tag: "div", props: ["opacity"], startPx: 0, endPx: 500, scrub: true, pin: false, source: "observed", keyframes: [{ progress: 0, styles: { opacity: "0" } }, { progress: 1, styles: { opacity: "1" } }] }],
      groups: [],
    },
    evidence: triggerOnly,
  });
  expect(observedStub).toContain("observed motion: .box");

  const visualOnly = {
    version: 1, scenes: [], timelines: [], interactions: [], textAnimations: [],
    visualTracks: [{ id: "vt1", selector: ".box", renderer: "webgl", opaque: true, roi: { x: 0, y: 0, width: 1, height: 1 }, frames: [], provenance: "visual-inference", confidence: 0.5, gaps: [] }],
    triggers: [], tracks: [], variants: [], truncated: false, gaps: [], limitations: [],
  };
  const visualStub = buildGsapStub(null, { ...census, evidence: visualOnly });
  expect(visualStub).toContain("opaque-renderer: .box (webgl) not recreated");
  expect(visualStub).toContain("census anim: .box");
});

it("summarizes capped CSS gap warnings", () => {
  const gaps = Array.from({ length: 40 }, (_, i) => `gap-code-${i}` as any);
  const trigger = cssSimple({ ease: "linear", keyframes: undefined, gaps });
  const rendered = renderCssScrollAnimation(trigger)!;
  expect(rendered.warnings.filter((warning) => warning.includes("evidence gap")).length).toBe(30);
  expect(rendered.warnings.some((warning) => warning.includes("10 more gap(s) omitted"))).toBe(true);
  expect(rendered.warnings.length).toBeLessThanOrEqual(33);
});
