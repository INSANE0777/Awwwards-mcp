import type { ScrollEvidenceRaw } from "../../src/motion-scroll.js";
export const scrollRaw = (): ScrollEvidenceRaw => ({
  scrollMode: "document", maxScrollPx: 1000, steps: 12, truncated: false, limitations: [],
  tracks: [{
    selector: "html>body>section:nth-of-type(1)>div:nth-of-type(1)", tag: "div", kind: "scrub", startPx: 100, endPx: 900,
    pin: false, pinSpacingPx: null, snap: { points: [0, 0.5, 1], direction: null, delayMs: null },
    scrollMode: "document", channels: [{ property: "opacity", samples: [{ y: 100, value: "0" }, { y: 900, value: "1" }] }],
    mechanism: "gsap-scrolltrigger", provenance: "gsap-registry", confidence: 0.95, gaps: [],
  }],
});
