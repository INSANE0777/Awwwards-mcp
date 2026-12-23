import { describe, expect, it } from "vitest";
import { summarizeReducedMotionVariant } from "../src/motion-reduced.js";

const baseline = (over: Partial<{ trackCount: number; triggerCount: number; interactionCount: number }> = {}) => ({
  trackCount: 0,
  triggerCount: 0,
  interactionCount: 0,
  ...over,
});

describe("summarizeReducedMotionVariant", () => {
  it("reports none when the reduced variant has no observed motion", () => {
    const variant = summarizeReducedMotionVariant(baseline({ trackCount: 1 }), baseline());
    expect(variant).toEqual({
      kind: "reducedMotion",
      value: "prefers-reduced-motion: reduce",
      motion: "none",
      trackCount: 0,
      triggerCount: 0,
      interactionCount: 0,
      gaps: [],
    });
  });

  it("reports static pages honestly as none with zero counts", () => {
    const variant = summarizeReducedMotionVariant(baseline(), baseline());
    expect(variant.motion).toBe("none");
    expect(variant.trackCount).toBe(0);
    expect(variant.triggerCount).toBe(0);
    expect(variant.interactionCount).toBe(0);
  });

  it("reports reduced when fewer tracks/triggers remain under reduce", () => {
    const variant = summarizeReducedMotionVariant(
      baseline({ trackCount: 2, triggerCount: 2 }),
      baseline({ trackCount: 1, triggerCount: 1 }),
    );
    expect(variant.motion).toBe("reduced");
    expect(variant.trackCount).toBe(1);
    expect(variant.triggerCount).toBe(1);
    expect(variant.gaps).toEqual([]);
  });

  it("reports same with reduced-motion-absent when motion is unchanged", () => {
    const variant = summarizeReducedMotionVariant(
      baseline({ trackCount: 1, triggerCount: 1 }),
      baseline({ trackCount: 1, triggerCount: 1 }),
    );
    expect(variant.motion).toBe("same");
    expect(variant.gaps).toContain("reduced-motion-absent");
  });

  it("degrades failures and already-reduced baselines to unknown", () => {
    const failed = summarizeReducedMotionVariant(baseline({ trackCount: 1 }), null, { failed: true });
    expect(failed.motion).toBe("unknown");
    expect(failed.gaps).toContain("verification-partial");
    expect(failed.trackCount).toBe(0);

    const alreadyReduced = summarizeReducedMotionVariant(
      baseline({ trackCount: 2, triggerCount: 1 }),
      baseline({ trackCount: 2, triggerCount: 1 }),
      { baselineReducedMotion: true },
    );
    expect(alreadyReduced.motion).toBe("unknown");
    expect(alreadyReduced.gaps).toContain("verification-partial");
    expect(alreadyReduced.trackCount).toBe(2);
    expect(alreadyReduced.triggerCount).toBe(1);
  });

  it("treats truncated or incomplete observations as unknown with verification-partial", () => {
    const incomplete = summarizeReducedMotionVariant(
      baseline({ trackCount: 2, triggerCount: 1 }),
      baseline(),
      { incomplete: true },
    );
    expect(incomplete.motion).toBe("unknown");
    expect(incomplete.gaps).toContain("verification-partial");
    expect(incomplete.trackCount).toBe(0);
    expect(incomplete.triggerCount).toBe(0);
    expect(incomplete.interactionCount).toBe(0);
  });

  it("keeps interaction-only baselines unknown instead of claiming none", () => {
    const variant = summarizeReducedMotionVariant(
      baseline({ interactionCount: 3 }),
      baseline(),
    );
    expect(variant.motion).toBe("unknown");
    expect(variant.gaps).toContain("verification-partial");
  });
});
