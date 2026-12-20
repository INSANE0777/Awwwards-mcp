import { describe, expect, it } from "vitest";
import { sanitizeWaapiRecords } from "../src/motion-recorder.js";
import { reduceCdpEvents } from "../src/motion-cdp.js";

it("sanitizes WAAPI/Cdp records before clipping and enforces caps", () => {
  const raw = Array.from({ length: 805 }, (_, i) => ({
    selector: `html>body>div:nth-of-type(1)?token=secret-${i}`,
    tag: "DIV",
    keyframes: [{ offset: 0, easing: "ease-out", props: { opacity: "0", backgroundImage: "url(https://u:p@x.test/a.png?token=secret)" } }],
    timing: { durationMs: 400, delayMs: 0, iterations: 1, direction: "normal", fill: "both", easing: "cubic-bezier(0.2, 0, 0, 1)" },
    timeline: "scroll",
  }));
  const { records, truncated } = sanitizeWaapiRecords(raw, 800);
  expect(records.length).toBe(800);
  expect(truncated).toBe(true);
  expect(JSON.stringify(records)).not.toMatch(/secret|u:p@/);
  expect(records[0]!.keyframes[0]!.easing).toBe("ease-out");
  const events = reduceCdpEvents([{ id: "1", type: "CSSTransition", name: "opacity", playState: "running", currentTime: 120, source: { duration: 400, easing: "ease-out", target: { selector: "html>body>div:nth-of-type(1)?x=1" } } }, { bad: true }], 200);
  expect(events).toHaveLength(1);
  expect(events[0]!.targetSelector).toBe("html>body>div:nth-of-type(1)");
});
