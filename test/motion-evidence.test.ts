import { describe, expect, it } from "vitest";
import { MOTION_EVIDENCE_LIMITS, normalizeMotionEvidence, redactMotionStyle } from "../src/motion-evidence.js";

describe("motion evidence normalization", () => {
  it("redacts URLs and secrets before clipping and drops unsafe CSS keys", () => {
    const style = redactMotionStyle('url("https://user:pass@example.com/a.png?token=abc#frag")', 48);
    expect(style).not.toMatch(/pass|token|frag|user/);
    const { graph, warnings } = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "html>body>div:nth-of-type(1)?token=abc",
        channels: [{ property: "opacity", keyframes: [{ offset: 0.2, value: "0" }, { offset: 0.1, value: "https://u:p@x.test/i?secret=1" }] }],
        provenance: "made-up",
      }],
    });
    expect(JSON.stringify(graph)).not.toMatch(/token=abc|secret=1|u:p@/);
    expect(graph.tracks[0]!.provenance).not.toBe("made-up");
    expect(warnings.some((w) => /provenance/i.test(w))).toBe(true);
  });
  it("caps collections and records truncation with budget-truncated", () => {
    const tracks = Array.from({ length: MOTION_EVIDENCE_LIMITS.maxTracks + 5 }, (_, i) => ({
      selector: `html>body>div:nth-of-type(${i + 1})`,
      channels: [{ property: "opacity", keyframes: [{ offset: 0, value: "0" }, { offset: 1, value: "1" }] }],
      provenance: "observed-time-series",
    }));
    const { graph } = normalizeMotionEvidence({ version: 1, tracks });
    expect(graph.tracks.length).toBe(MOTION_EVIDENCE_LIMITS.maxTracks);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });
  it("never throws on malformed input and clamps confidence/keyframes", () => {
    expect(() => normalizeMotionEvidence(null)).not.toThrow();
    const { graph } = normalizeMotionEvidence({ version: 99, tracks: [{ selector: "x", confidence: 9, channels: [{ property: "opacity", keyframes: [{ offset: 2, value: "1" }] }] }] });
    expect(graph.version).toBe(1);
    expect(graph.tracks[0]!.confidence).toBeLessThanOrEqual(1);
    expect(graph.tracks[0]!.channels[0]!.keyframes[0]!.offset).toBe(1);
  });
});
