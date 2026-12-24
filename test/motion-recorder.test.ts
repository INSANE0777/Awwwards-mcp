import { describe, expect, it } from "vitest";
import { installMotionRecorder, sanitizeWaapiRecords } from "../src/motion-recorder.js";
import { reduceCdpEvents } from "../src/motion-cdp.js";

function emptyCapture(limitations: string[]) {
  return {
    waapi: [],
    gsap: [],
    io: [],
    mutations: [],
    viewTransitions: [],
    routeChanges: [],
    renderers: [],
    opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 },
    truncated: false,
    limitations,
  };
}

function fakePageWithCapture(capture: unknown) {
  let calls = 0;
  return {
    async addInitScript() {},
    async evaluate() {
      calls++;
      return calls === 2 ? capture : undefined;
    },
  };
}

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

it("redacts non-network schemes and tabs/newlines before clipping", () => {
  const { records } = sanitizeWaapiRecords([
    {
      selector: "html>body>div",
      tag: "div",
      keyframes: [
        {
          offset: 0,
          easing: null,
          props: {
            backgroundImage: "url(javascript:\talert(secret-token))",
            content: "javascript:alert(secret-token)",
          },
        },
      ],
      timing: { durationMs: 300 },
    },
  ]);
  expect(JSON.stringify(records)).not.toContain("secret-token");
  expect(records[0]!.keyframes[0]!.props.content).toMatch(/^javascript:/);
});

it("normalizes scheme slashes and bare credentials in Node sanitization", () => {
  const { records } = sanitizeWaapiRecords([
    {
      selector: "html>body>div",
      tag: "div",
      keyframes: [
        {
          offset: 0,
          easing: null,
          props: {
            backgroundImage: "url(https:/u:p@x.test/a.png?token=secret)",
            content: "https:\\u:p@x.test/a.png",
            tokenPath: "token:secret@x.test/path",
            cursor: "image-set('https:/u:p@x.test/a.png' 1x)",
            filter: "url(user:pass@x)",
          },
        },
      ],
      timing: { durationMs: 100 },
    },
  ]);
  const props = records[0]!.keyframes[0]!.props;
  expect(props.backgroundImage).toBe("url(https://x.test/a.png)");
  expect(props.content).not.toContain("u:p@");
  expect(props.tokenPath).toBe("x.test/path");
  expect(props.cursor).not.toContain("u:p@");
  expect(props.cursor).toContain("https://x.test/a.png");
  expect(props.filter).not.toContain("user:pass@");
  expect(JSON.stringify(records)).not.toMatch(/u:p@|secret-token|token:secret@|user:pass@/);
});

it("clamps public recorder caps to 800 WAAPI records and 200 CDP events", () => {
  const waapiRaw = Array.from({ length: 805 }, (_, i) => ({
    selector: `html>body>div:nth-of-type(${i + 1})`,
    tag: "div",
    keyframes: [],
    timing: { durationMs: 1, delayMs: 0, iterations: 1, direction: null, fill: null, easing: null },
    timeline: "document",
  }));
  const waapi = sanitizeWaapiRecords(waapiRaw, 5000);
  expect(waapi.records).toHaveLength(800);
  expect(waapi.truncated).toBe(true);

  const cdpRaw = Array.from({ length: 250 }, (_, i) => ({ id: String(i), kind: "started" }));
  expect(reduceCdpEvents(cdpRaw, 500)).toHaveLength(200);
});

it("allows 30 limitations and truncates only on the 31st", async () => {
  const thirty = Array.from({ length: 30 }, (_, i) => `limit-${i}`);
  const session30 = await installMotionRecorder(fakePageWithCapture(emptyCapture(thirty)));
  const capture30 = await session30.read();
  expect(capture30.limitations).toHaveLength(30);
  expect(capture30.truncated).toBe(false);

  const thirtyOne = [...thirty, "limit-30"];
  const session31 = await installMotionRecorder(fakePageWithCapture(emptyCapture(thirtyOne)));
  const capture31 = await session31.read();
  expect(capture31.limitations).toHaveLength(30);
  expect(capture31.truncated).toBe(true);
});

it("reports the CDP event cap on read without changing capture shape", async () => {
  const listeners = new Map<string, Array<(params: unknown) => void>>();
  const cdp = {
    async send() {
      return {};
    },
    on(event: string, callback: (params: unknown) => void) {
      const list = listeners.get(event) ?? [];
      list.push(callback);
      listeners.set(event, list);
    },
    async detach() {},
  };
  let calls = 0;
  const page = {
    context() {
      return { newCDPSession: async () => cdp };
    },
    async addInitScript() {},
    async evaluate() {
      calls++;
      return calls === 1 ? undefined : emptyCapture([]);
    },
  };
  const session = await installMotionRecorder(page, { cdp: true });
  expect(session.cdp).not.toBeNull();
  const created = listeners.get("Animation.animationCreated") ?? [];
  for (let i = 0; i < 201; i++) {
    for (const callback of created) callback({ id: String(i) });
  }
  const capture = await session.read();
  expect(capture).not.toHaveProperty("cdp");
  expect(capture.truncated).toBe(true);
  expect(capture.limitations.join(" ")).toContain("CDP animation events capped at 200");
  await session.reset();
  expect(session.cdp!.events).toHaveLength(0);
  const afterReset = await session.read();
  expect(afterReset.truncated).toBe(false);
  expect(afterReset.limitations.join(" ")).not.toContain("CDP animation events capped");
});

it("bounds install, read, reset and dispose when page evaluations never resolve", async () => {
  const hangingPage = {
    async addInitScript() {},
    evaluate() {
      return new Promise(() => {});
    },
  };
  const started = Date.now();
  const session = await installMotionRecorder(hangingPage as any);
  expect(Date.now() - started).toBeLessThan(4000);
  const readStarted = Date.now();
  const capture = await session.read();
  expect(Date.now() - readStarted).toBeLessThan(3500);
  expect(capture.truncated).toBe(true);
  expect(capture.limitations.join(" ")).toMatch(/timed out|failed/i);
  const resetStarted = Date.now();
  await session.reset();
  expect(Date.now() - resetStarted).toBeLessThan(2500);
  const disposeStarted = Date.now();
  await session.dispose();
  expect(Date.now() - disposeStarted).toBeLessThan(2500);
}, 15_000);

it("disposes a late-resolving CDP session after the attach timeout", async () => {
  let detached = 0;
  let resolved = false;
  const cdp = {
    async send() {
      return {};
    },
    on() {},
    async detach() {
      detached++;
    },
  };
  const page = {
    context() {
      return {
        newCDPSession: () =>
          new Promise((resolve) =>
            setTimeout(() => {
              resolved = true;
              resolve(cdp);
            }, 2150),
          ),
      };
    },
    async addInitScript() {},
    async evaluate() {
      return undefined;
    },
  };
  const started = Date.now();
  const session = await installMotionRecorder(page as any, { cdp: true });
  expect(Date.now() - started).toBeLessThan(3200);
  expect(session.cdp).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(resolved).toBe(true);
  expect(detached).toBe(1);
}, 8_000);
