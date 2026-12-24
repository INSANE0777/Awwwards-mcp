import { describe, expect, it } from "vitest";
import gsap from "gsap";
import { MOTION_EVIDENCE_LIMITS } from "../src/motion-evidence.js";
import {
  MOTION_CURVE_LIMITS,
  decomposeTransformChannels,
  fitEasing,
  normalizeEasingEvidence,
  sampleEasing,
  simplifyChannelSamples,
} from "../src/motion-curves.js";

const parseGsapEase = ((gsap as any).parseEase ??
  (gsap as any).default?.parseEase ??
  (gsap as any).gsap?.parseEase) as (ease: string) => (progress: number) => number;

it("simplifies dense curves within the error tolerance, keeping endpoints and steps", () => {
  const smooth = Array.from({ length: 41 }, (_, i) => ({ offset: i / 40, value: Math.sin((i / 40) * Math.PI) }));
  const out = simplifyChannelSamples(smooth, { maxKeyframes: 16, errorTolerance: 0.01 });
  expect(out.keyframes.length).toBeLessThanOrEqual(16);
  expect(out.keyframes[0]!.offset).toBe(0);
  expect(out.keyframes.at(-1)!.offset).toBe(1);
  expect(out.maxError).toBeLessThanOrEqual(0.01);
  const step = [{ offset: 0, value: 0 }, { offset: 0.49, value: 0 }, { offset: 0.5, value: 1 }, { offset: 1, value: 1 }];
  const stepped = simplifyChannelSamples(step, { maxKeyframes: 16, errorTolerance: 0.01 });
  expect(stepped.keyframes.map((k) => k.offset)).toEqual([0, 0.49, 0.5, 1]);
  const kfs = out.keyframes as { offset: number; value: number }[];
  const interpolate = (offset: number): number => {
    if (offset <= kfs[0]!.offset) return kfs[0]!.value;
    if (offset >= kfs.at(-1)!.offset) return kfs.at(-1)!.value;
    for (let i = 0; i < kfs.length - 1; i++) {
      const a = kfs[i]!;
      const b = kfs[i + 1]!;
      if (offset <= b.offset) return a.value + ((b.value - a.value) * (offset - a.offset)) / (b.offset - a.offset);
    }
    return kfs.at(-1)!.value;
  };
  const independentMax = Math.max(...smooth.map((s) => Math.abs(s.value - interpolate(s.offset))));
  expect(independentMax).toBeLessThanOrEqual(0.01);
  expect(out.maxError).toBeCloseTo(independentMax, 5);
});

it("preserves exact easing strings and fits known cubic-bezier curves", () => {
  const exact = normalizeEasingEvidence("cubic-bezier(0.2, 0.8, 0.2, 1)", "gsap-registry");
  expect(exact).toMatchObject({ raw: "cubic-bezier(0.2, 0.8, 0.2, 1)", source: "exact" });
  expect(exact.normalized).toBeTruthy();
  const curve = sampleEasing("cubic-bezier(0.42, 0, 0.58, 1)", 21)!;
  const fitted = fitEasing(curve.map((value, i) => ({ offset: i / 20, value })));
  expect(fitted.source).toBe("fitted");
  expect(fitted.fitError).toBeLessThanOrEqual(0.04);
  expect(fitted.normalized).toMatch(/cubic-bezier|power2\.inOut/);
  const noisy = Array.from({ length: 21 }, (_, i) => ({ offset: i / 20, value: i % 2 }));
  const rejected = fitEasing(noisy);
  expect(rejected.source).toBe("unknown");
  expect(rejected.fitError === null || rejected.fitError > 0.04).toBe(true);
});

describe("simplifyChannelSamples edge cases", () => {
  it("sorts, clamps and dedupes offsets, keeps step duplicates and bounds values", () => {
    const out = simplifyChannelSamples([
      { offset: 1.2, value: 2 },
      { offset: 0.5, value: 3 },
      { offset: -0.2, value: 1 },
      { offset: 0.5, value: 4 },
      { offset: 0.2, value: 0 },
      { offset: 0.3, value: Number.NaN },
      { offset: 0.2, value: 0 },
    ]);
    const offsets = out.keyframes.map((k) => k.offset);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect(offsets[0]).toBe(0);
    expect(offsets.at(-1)).toBe(1);
    expect(offsets.every((o) => o >= 0 && o <= 1)).toBe(true);
    expect(offsets).toContain(0.5);
    expect(offsets.some((o) => o > 0.49 && o < 0.5)).toBe(true);
    const bounded = simplifyChannelSamples([{ offset: 0, value: -1e30 }, { offset: 1, value: 1e30 }]);
    expect(bounded.keyframes.every((k) => typeof k.value === "number" && Number.isFinite(k.value))).toBe(true);
    expect(Math.max(...bounded.keyframes.map((k) => Math.abs(k.value as number)))).toBeLessThanOrEqual(1e9);
    const dupZero = simplifyChannelSamples([
      { offset: 0, value: 0 },
      { offset: 0, value: 1 },
      { offset: 1, value: 1 },
    ]);
    expect(dupZero.keyframes.every((k) => k.offset >= 0 && k.offset <= 1)).toBe(true);
    expect(dupZero.keyframes.map((k) => k.offset)).toEqual([0, 1]);
  });

  it("handles empty/malformed input and reports truncation when keyframe cap forces error", () => {
    expect(simplifyChannelSamples([])).toEqual({ keyframes: [], maxError: 0, truncated: false });
    expect(() => simplifyChannelSamples(null as any)).not.toThrow();
    expect(simplifyChannelSamples([
      { offset: 0, value: 0 },
      { offset: 0.5, value: 1 },
      { offset: 1, value: 0 },
    ], { maxKeyframes: 2, errorTolerance: 0.001 })).toMatchObject({
      keyframes: [{ offset: 0 }, { offset: 1 }],
      truncated: true,
    });
    const failed = simplifyChannelSamples([
      { offset: 0, value: 0 },
      { offset: 0.5, value: 1 },
      { offset: 1, value: 0 },
    ], { maxKeyframes: 2, errorTolerance: 0.001 });
    expect(failed.maxError).toBeGreaterThan(0.001);
    expect(MOTION_CURVE_LIMITS.errorTolerance).toBe(0.01);
    expect(MOTION_CURVE_LIMITS.maxKeyframes).toBe(16);
  });
});

describe("decomposeTransformChannels", () => {
  it("decomposes 2D and planar 3D matrices to scalar transform channels", () => {
    expect(decomposeTransformChannels("matrix(1, 0, 0, 1, 10, 20)")).toEqual({
      "transform.x": 10,
      "transform.y": 20,
      "transform.scaleX": 1,
      "transform.scaleY": 1,
      "transform.rotate": 0,
      "transform.skewX": 0,
    });
    expect(decomposeTransformChannels("matrix(2, 0, 0, 3, 0, 0)")).toMatchObject({
      "transform.scaleX": 2,
      "transform.scaleY": 3,
    });
    const planar = "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1)";
    expect(decomposeTransformChannels(planar)).toMatchObject({
      "transform.x": 5,
      "transform.y": 6,
      "transform.scaleX": 1,
      "transform.scaleY": 1,
    });
  });

  it("decomposes common 2D transform function lists into numeric channels", () => {
    expect(decomposeTransformChannels("translateX(10px)")).toEqual({
      "transform.x": 10,
      "transform.y": 0,
      "transform.scaleX": 1,
      "transform.scaleY": 1,
      "transform.rotate": 0,
      "transform.skewX": 0,
    });
    expect(decomposeTransformChannels("translateX(-80px) scale(1.2)")).toMatchObject({
      "transform.x": -80,
      "transform.y": 0,
      "transform.scaleX": 1.2,
      "transform.scaleY": 1.2,
      "transform.rotate": 0,
    });
    expect(decomposeTransformChannels("translateY(20px) scale(2) rotate(45deg)")).toMatchObject({
      "transform.x": 0,
      "transform.y": 20,
      "transform.scaleX": 2,
      "transform.scaleY": 2,
      "transform.rotate": 45,
    });
  });

  it("preserves genuine 3D and unparseable transforms verbatim, null for empty/non-string", () => {
    const matrix3d = "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 10, 1)";
    expect(decomposeTransformChannels(matrix3d)).toEqual({ transform: matrix3d });
    expect(decomposeTransformChannels("matrix(1, 2, 3)")).toEqual({ transform: "matrix(1, 2, 3)" });
    expect(decomposeTransformChannels("translateZ(10px)")).toEqual({ transform: "translateZ(10px)" });
    expect(decomposeTransformChannels("rotateX(45deg)")).toEqual({ transform: "rotateX(45deg)" });
    expect(decomposeTransformChannels("")).toBeNull();
    expect(decomposeTransformChannels("   ")).toBeNull();
    expect(decomposeTransformChannels(null as any)).toBeNull();
  });
});

describe("sampleEasing", () => {
  it("samples linear, cubic-bezier, steps, linear() and GSAP tokens deterministically", () => {
    expect(sampleEasing("linear", 3)).toEqual([0, 0.5, 1]);
    expect(sampleEasing("none", 3)).toEqual([0, 0.5, 1]);
    expect(sampleEasing("linear")).toHaveLength(MOTION_CURVE_LIMITS.easingSamples);
    const bez = sampleEasing("cubic-bezier(0.42, 0, 0.58, 1)", 5)!;
    expect(bez[0]).toBe(0);
    expect(bez[1]).toBeCloseTo(0.129162, 5);
    expect(bez[2]).toBeCloseTo(0.5, 5);
    expect(bez[4]).toBe(1);
    expect(sampleEasing("steps(4)", 5)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(sampleEasing("steps(4, jump-start)", 2)).toEqual([0.25, 1]);
    expect(sampleEasing("linear(0, 0.5, 1)", 3)).toEqual([0, 0.5, 1]);
    expect(sampleEasing("linear(0 0%, 1 100%)", 3)).toEqual([0, 0.5, 1]);
    expect(sampleEasing("power2.in", 3)).toEqual([0, 0.125, 1]);
    expect(sampleEasing("power2.out", 3)).toEqual([0, 0.875, 1]);
    expect(sampleEasing("power2.inOut", 3)).toEqual([0, 0.5, 1]);
    const sine = sampleEasing("sine.inOut", 3)!;
    expect(sine[0]).toBe(0);
    expect(sine[1]).toBeCloseTo(0.5, 10);
    expect(sine[2]).toBe(1);
    for (const token of ["expo.in", "circ.out", "back.out", "elastic.out", "bounce.out"]) {
      const values = sampleEasing(token, 33)!;
      expect(values).toHaveLength(33);
      expect(values[0]).toBeCloseTo(0, 5);
      expect(values.at(-1)).toBeCloseTo(1, 5);
      expect(values.every((v) => Number.isFinite(v))).toBe(true);
    }
    expect(sampleEasing("back.out", 33)!.some((v) => v > 1)).toBe(true);
  });

  it("matches gsap.parseEase values for power, back and elastic families", () => {
    const tokens = [
      ...["power1", "power2", "power3", "power4"].flatMap((f) => ["in", "out", "inOut"].map((d) => `${f}.${d}`)),
      ...["sine", "expo", "circ", "back", "elastic", "bounce"].flatMap((f) =>
        ["in", "out", "inOut"].map((d) => `${f}.${d}`),
      ),
    ];
    for (const token of tokens) {
      const expected = parseGsapEase(token);
      const actual = sampleEasing(token, 33)!;
      expect(actual).not.toBeNull();
      for (let i = 0; i < 33; i++) {
        expect(actual[i], `${token}@${i / 32}`).toBeCloseTo(expected(i / 32), 6);
      }
    }
    expect(sampleEasing("back.inOut", 5)![1]).toBeCloseTo(-0.04384875, 6);
    expect(sampleEasing("elastic.inOut", 5)![1]).toBeCloseTo(0.01196944, 6);
  });

  it("returns null for invalid and unsafe prototype-key easing specs without throwing", () => {
    for (const bad of [
      "",
      "bogus",
      "cubic-bezier(2, 0, 0, 1)",
      "cubic-bezier(0, 0, 1)",
      "cubic-bezier(0, NaN, 0, 1)",
      "steps(0)",
      "steps(4, sideways)",
      "steps(1, jump-none)",
      "linear()",
      "linear(0 120%, 1)",
      "power2.sideways",
      "power5.in",
      "cubic-bezier(0, 0, 1, 1, 2)",
      "constructor",
      "__proto__",
      "hasOwnProperty",
      "steps(4, constructor)",
      "steps(4, __proto__)",
      "back.out(1e308)",
      "elastic.out(1e308, 0.3)",
      "elastic.out(1, 1e308)",
      "linear(0, 1e308)",
      "cubic-bezier(0, 1e308, 1, 1)",
      "spring(1e308, 2)",
    ]) {
      expect(sampleEasing(bad)).toBeNull();
    }
    expect(() => sampleEasing("constructor")).not.toThrow();
    expect(() => sampleEasing("__proto__")).not.toThrow();
    expect(() => sampleEasing(null as any)).not.toThrow();
    expect(sampleEasing(null as any)).toBeNull();
    expect(sampleEasing("elastic.out(1, 1e-310)", 1)).toBeNull();
    const bounded = sampleEasing("back.out(100)", 33)!;
    expect(bounded.every((v) => Number.isFinite(v) && Math.abs(v) <= 100)).toBe(true);
  });
});

describe("normalizeEasingEvidence", () => {
  it("normalizes GSAP tokens to camelCase and preserves exact raw", () => {
    const gsap = normalizeEasingEvidence("power2.inout", "gsap-registry");
    expect(gsap).toEqual({ raw: "power2.inout", normalized: "power2.inOut", source: "exact", fitError: 0 });
    const css = normalizeEasingEvidence("linear", "runtime-api");
    expect(css).toEqual({ raw: "linear", normalized: "linear", source: "exact", fitError: 0 });
    const none = normalizeEasingEvidence("none", "runtime-api");
    expect(none.source).toBe("none");
    expect(none.fitError).toBe(0);
  });

  it("uses default for empty input, unknown for invalid input and redacts/caps raw", () => {
    expect(normalizeEasingEvidence(null, "cdp").source).toBe("default");
    expect(normalizeEasingEvidence("", "cdp").source).toBe("default");
    expect(normalizeEasingEvidence(42, "cdp").source).toBe("default");
    const invalid = normalizeEasingEvidence("not-a-real-ease", "runtime-api");
    expect(invalid.source).toBe("unknown");
    expect(invalid.normalized).toBeNull();
    expect(invalid.fitError).toBeNull();
    const secret = normalizeEasingEvidence("cubic-bezier(0.2,0.8,0.2,1)?token=SECRET", "cdp");
    expect(secret.raw ?? "").not.toContain("SECRET");
    const long = normalizeEasingEvidence("a".repeat(500), "cdp");
    expect((long.raw ?? "").length).toBeLessThanOrEqual(MOTION_EVIDENCE_LIMITS.maxValueChars);
    expect(normalizeEasingEvidence("steps(4, constructor)", "runtime-api").source).toBe("unknown");
    expect(normalizeEasingEvidence("steps(4, __proto__)", "runtime-api").source).toBe("unknown");
    expect(normalizeEasingEvidence("back.out(1e308)", "gsap-registry").source).toBe("unknown");
  });

  it("only claims exact easing for runtime/API, CDP and GSAP registry provenance", () => {
    for (const provenance of ["observed-time-series", "visual-inference"] as const) {
      const css = normalizeEasingEvidence("cubic-bezier(0.2, 0.8, 0.2, 1)", provenance);
      expect(css).toEqual({
        raw: "cubic-bezier(0.2, 0.8, 0.2, 1)",
        normalized: null,
        source: "unknown",
        fitError: null,
      });
      const gsapToken = normalizeEasingEvidence("Power2.inOut", provenance);
      expect(gsapToken).toEqual({
        raw: "Power2.inOut",
        normalized: null,
        source: "unknown",
        fitError: null,
      });
    }
    for (const provenance of ["runtime-api", "cdp", "gsap-registry"] as const) {
      const exact = normalizeEasingEvidence("power2.inout", provenance);
      expect(exact.source).toBe("exact");
      expect(exact.normalized).toBe("power2.inOut");
    }
  });
});

describe("fitEasing", () => {
  it("fits linear progress and stays deterministic", () => {
    const linear = Array.from({ length: 21 }, (_, i) => ({ offset: i / 20, value: i / 20 }));
    const a = fitEasing(linear);
    const b = fitEasing(linear);
    expect(a).toEqual(b);
    expect(a.source).toBe("fitted");
    expect(a.fitError).toBeLessThanOrEqual(0.04);
    expect(sampleEasing(a.normalized!)).not.toBeNull();
  });

  it("handles malformed, too-few, constant and noisy samples without throwing", () => {
    expect(() => fitEasing(null as any)).not.toThrow();
    for (const bad of [
      [],
      [{ offset: 0, value: 0 }],
      [{ offset: Number.NaN, value: 0 }, { offset: 1, value: 1 }],
      [{ offset: 0, value: 0 }, { offset: 1, value: Number.POSITIVE_INFINITY }],
      [{ offset: 0.2, value: 5 }, { offset: 0.2, value: 5 }, { offset: 0.2, value: 5 }],
      [{ offset: 0, value: 3 }, { offset: 0.5, value: 3 }, { offset: 1, value: 3 }],
    ]) {
      const out = fitEasing(bad as any);
      expect(out.source).toBe("unknown");
      expect(out.fitError).toBeNull();
      expect(out.raw).toBeNull();
    }
  });

  it("evaluates more than 33 samples without throwing or exceeding the threshold check", () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ offset: i / 100, value: (i / 100) ** 2 }));
    const fitted = fitEasing(many);
    expect(fitted.source).toBe("fitted");
    expect(fitted.fitError).toBeLessThanOrEqual(0.04);
    expect(fitted.normalized).toBeTruthy();
  });

  it("keeps overshoot shape when fitting back curves", () => {
    const curve = sampleEasing("back.out", 21)!;
    const fitted = fitEasing(curve.map((value, i) => ({ offset: i / 20, value })));
    expect(fitted.source).toBe("fitted");
    expect(fitted.fitError).toBeLessThanOrEqual(0.04);
    expect(fitted.normalized).toMatch(/back\.out/);
  });

  it("recovers the exact GSAP power token for real power2 input", () => {
    const curve = sampleEasing("power2.in", 21)!;
    const fitted = fitEasing(curve.map((value, i) => ({ offset: i / 20, value })));
    expect(fitted.source).toBe("fitted");
    expect(fitted.normalized).toBe("power2.in");
  });
});
