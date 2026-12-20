import { describe, expect, it } from "vitest";
import { classifyScrollTrack, detectSmoothScrollLag, detectSnap, nextRefinementProbes, reconcileScrollBounds } from "../src/motion-scroll.js";

const obs = (y: number, opacity: string, rectTop = y, rectHeight = 100) =>
  ({ y, scrollY: y, styles: { opacity }, rectTop, rectHeight });

it("bisects change brackets down to the px tolerance and stops", () => {
  expect(nextRefinementProbes([{ y: 0, changed: false }, { y: 400, changed: true }], 12)).toEqual([200]);
  expect(nextRefinementProbes([{ y: 0, changed: false }, { y: 8, changed: true }], 12)).toEqual([]);
});

it("classifies reverse-scroll hysteresis as scrub vs one-shot enter and detects pin", () => {
  const scrub = classifyScrollTrack({
    forward: [obs(0, "0"), obs(200, "0.5"), obs(400, "1")],
    reverse: [obs(400, "1"), obs(200, "0.5"), obs(0, "0")],
  });
  expect(scrub).toMatchObject({ kind: "scrub", startPx: 0, endPx: 400, pin: false });
  const enter = classifyScrollTrack({
    forward: [obs(0, "0"), obs(400, "1"), obs(800, "1")],
    reverse: [obs(800, "1"), obs(400, "1"), obs(0, "1")],
  });
  expect(enter).toMatchObject({ kind: "enter", pin: false });
  expect(enter.startPx).toBe(enter.endPx);
  const pinned = classifyScrollTrack({
    forward: [obs(200, "0", 0), obs(400, "0.5", 0), obs(600, "1", 0)],
    reverse: [obs(600, "1", 0), obs(400, "0.5", 0), obs(200, "0", 0)],
  });
  expect(pinned.pin).toBe(true);
});

it("flags layout growth above 1.5x or scroller loss as snapshot-dynamic and detects snap clusters", () => {
  expect(reconcileScrollBounds(1000, 1700)).toMatchObject({ truncated: true, grew: true, gaps: ["snapshot-dynamic"] });
  expect(reconcileScrollBounds(1000, 1200)).toMatchObject({ truncated: false, grew: false });
  expect(reconcileScrollBounds(1000, 0, true)).toMatchObject({ truncated: true, gaps: ["snapshot-dynamic"] });
  expect(detectSnap([104, 396, 800, 802], 1000, 12)?.points).toHaveLength(3);
  expect(detectSmoothScrollLag([{ commandedY: 0, actualY: 0 }, { commandedY: 400, actualY: 120 }, { commandedY: 800, actualY: 300 }])).toMatchObject({ detected: true });
  expect(detectSmoothScrollLag([{ commandedY: 0, actualY: 0 }, { commandedY: 400, actualY: 400 }])).toMatchObject({ detected: false, lagPx: 0 });
});
