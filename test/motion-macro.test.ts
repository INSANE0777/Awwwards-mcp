import { describe, expect, it } from "vitest";
import { inferTextAnimations, inferVisualTracks, segmentScenes } from "../src/motion-macro.js";
import type { FilmstripFrame } from "../src/motion-macro.js";

const sig = (n: number) => Array.from({ length: 16 }, (_, i) => Math.sin(i * 0.3 + n));
const frame = (atMs: number, n: number): FilmstripFrame => ({ atMs, scrollY: 0, shotHash: `h${n}`, signature: sig(n), changedFraction: 0, rects: [{ selector: "canvas:nth-of-type(1)", x: 10, y: 10, width: 100, height: 100 }] });

it("segments stable/motion/stable filmstrip into scenes and tracks opaque visuals", () => {
  const frames = Array.from({ length: 33 }, (_, i) => frame(i * 100, i < 16 ? 0 : i < 24 ? 1 : 2));
  const scenes = segmentScenes(frames, { windowMs: 200, settleDelta: 0.02, minSceneMs: 120 });
  expect(scenes.length).toBeGreaterThanOrEqual(2);
  expect(scenes[0]!.startMs).toBe(0);
  expect(scenes[scenes.length - 1]!.endMs).toBe(3200);
  const tracks = inferVisualTracks(frames, [{ selector: "canvas:nth-of-type(1)", renderer: "canvas-2d", roi: { x: 10, y: 10, width: 100, height: 100 } }]);
  expect(tracks[0]).toMatchObject({ opaque: true, provenance: "visual-inference", renderer: "canvas-2d" });
  expect(tracks[0]!.gaps).toContain("opaque-renderer");
  expect(tracks[0]!.frames.length).toBeLessThanOrEqual(24);
});

it("infers counter/typewriter/scramble text, redacts URLs before clipping, and distinguishes substitution", () => {
  const kind = (texts: string[]) => inferTextAnimations(texts.map((text, i) => ({ selector: "#t", atMs: i * 100, text })))[0]!.kind;
  expect(kind(["0", "5", "10"])).toBe("counter");
  expect(kind(["A", "AB", "ABC"])).toBe("typewriter");
  expect(kind(["x#q", "ab#q", "abcd"])).toBe("scramble");
  expect(kind(["Hello", "World", "Hello"])).toBe("substitution");
  const redacted = inferTextAnimations([{ selector: "#t", atMs: 0, text: "https://u:p@x.test/a?token=secret" }, { selector: "#t", atMs: 100, text: "safe" }])[0]!;
  expect(JSON.stringify(redacted)).not.toMatch(/u:p@|token=secret/);
});
