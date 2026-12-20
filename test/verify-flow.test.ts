import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SCROLL_ROOT_SCAN,
  MAX_SELECTOR_CHARS,
  MAX_SKELETON_ELEMENTS,
  MAX_TYPE_CHARS,
  SCROLL_ROOT_SNIPPET,
  SETTLE_MS,
  readPageState,
  skeletonHash,
  stateFromRaw,
  verifyFlow,
  verifyFlowArgsSchema,
  type FlowRawState,
  type FlowReport,
  type FlowState,
} from "../src/verify-flow.js";
import { createHandlers } from "../src/server.js";
import { AwwwardsClient, RateLimiter } from "../src/awwwards.js";
import { Cache } from "../src/cache.js";

const FIXTURE_HASH = "a".repeat(40);

const state = (overrides: Partial<FlowState> = {}): FlowState => ({
  path: "/flow?x=1",
  scrollY: 0,
  skeletonHash: FIXTURE_HASH,
  textHash: FIXTURE_HASH,
  elementCount: 10,
  skeletonTruncated: false,
  textTruncated: false,
  complete: true,
  ...overrides,
});

// Each URL gets a queue: baseline (step 0) then one state per action step.
function scriptedStates(statesByUrl: Record<string, FlowState[]>) {
  const queues = new Map(Object.entries(statesByUrl).map(([url, states]) => [url, [...states]]));
  const openFn = vi.fn(async (url: string) => ({
    page: { url },
    close: vi.fn(async () => {}),
  }));
  const stateFn = vi.fn(async (page: { url: string }) => {
    const queue = queues.get(page.url);
    const next = queue?.shift();
    if (!next) throw new Error(`no state queued for ${page.url}`);
    return next;
  });
  return {
    openFn,
    stateFn,
    clickFn: vi.fn(async (_page: any, _selector: string) => {}),
    hoverFn: vi.fn(async (_page: any, _selector: string) => {}),
    focusFn: vi.fn(async (_page: any, _selector: string) => {}),
    typeFn: vi.fn(async (_page: any, _selector: string, _text: string) => {}),
    scrollFn: vi.fn(async (_page: any, _y: number) => {}),
    waitFn: vi.fn(async (_page: any, _ms: number) => {}),
  };
}

// Minimal fake DOM for the page-side scroll/state snippets. Only the handful of
// properties those snippets touch are implemented.
function makeFakeDom(opts: {
  docHeight?: number;
  scroller?: {
    id: string;
    className?: string;
    scrollHeight: number;
    clientHeight: number;
  };
  allNodes?: number;
}) {
  let marked = false;
  const scroller = opts.scroller
    ? {
        tagName: "DIV",
        id: opts.scroller.id,
        classList: opts.scroller.className ? [opts.scroller.className] : [],
        scrollHeight: opts.scroller.scrollHeight,
        clientHeight: opts.scroller.clientHeight,
        scrollTop: 0,
        style: {
          props: new Map<string, string>(),
          getPropertyValue(name: string) {
            return this.props.get(name) ?? "";
          },
          getPropertyPriority() {
            return "";
          },
          setProperty(name: string, value: string) {
            this.props.set(name, value);
          },
          removeProperty(name: string) {
            this.props.delete(name);
          },
        },
        getBoundingClientRect() {
          return { left: 0, top: 0, width: 1200, height: 500 };
        },
        setAttribute(name: string) {
          if (name === "data-__verify_flow_scrollroot") marked = true;
        },
        removeAttribute(name: string) {
          if (name === "data-__verify_flow_scrollroot") marked = false;
        },
        scrollTo(arg: any, y?: number) {
          if (arg && typeof arg === "object") this.scrollTop = Number(arg.top) || 0;
          else if (y !== undefined) this.scrollTop = Number(y) || 0;
          else this.scrollTop = Number(arg) || 0;
        },
      }
    : null;
  const bodyNodes = [{ id: "app", classList: ["root"], tagName: "DIV" }];
  const body = {
    scrollHeight: opts.docHeight ?? 500,
    innerText: "hello world",
    querySelectorAll(sel: string) {
      return sel === "*" ? bodyNodes : [];
    },
  };
  const documentElement = { scrollHeight: opts.docHeight ?? 500, clientHeight: 500 };
  const all: any[] = [body, documentElement];
  if (scroller) all.push(scroller);
  const document = {
    documentElement,
    body,
    querySelectorAll(sel: string) {
      if (sel === "*") {
        if (opts.allNodes !== undefined) {
          const list: any[] = [];
          list.length = opts.allNodes;
          for (let i = 0; i < all.length; i++) list[i] = all[i];
          return list;
        }
        return all;
      }
      if (sel === "[data-__verify_flow_scrollroot]") return scroller && marked ? [scroller] : [];
      return [];
    },
    querySelector(sel: string) {
      if (sel === "[data-__verify_flow_scrollroot]") return scroller && marked ? scroller : null;
      return null;
    },
  };
  const win = {
    scrollY: 0,
    scrollTo(arg: any, y?: number) {
      if (arg && typeof arg === "object") this.scrollY = Number(arg.top) || 0;
      else if (y !== undefined) this.scrollY = Number(y) || 0;
      else this.scrollY = Number(arg) || 0;
    },
  };
  const location = { pathname: "/flow", search: "?x=1" };
  return { document, window: win, location, scroller, bodyNodes };
}

// Fake Playwright page whose evaluate runs the snippet synchronously against a
// fake DOM installed on globalThis (the snippets have zero outer references).
function makeScrollPage(url: string, dom: ReturnType<typeof makeFakeDom>) {
  const evaluate = vi.fn(async (fn: (arg: any) => any, arg?: any) => {
    const g = globalThis as any;
    const saved = {
      document: g.document,
      window: g.window,
      location: g.location,
      innerWidth: g.innerWidth,
      innerHeight: g.innerHeight,
      getComputedStyle: g.getComputedStyle,
    };
    g.document = dom.document;
    g.window = dom.window;
    g.location = dom.location;
    g.innerWidth = 1200;
    g.innerHeight = 500;
    g.getComputedStyle = (el: any) =>
      el === dom.scroller
        ? { overflowY: "auto", display: "block", visibility: "visible" }
        : { overflowY: "visible", display: "block", visibility: "visible" };
    try {
      return await fn(arg);
    } finally {
      g.document = saved.document;
      g.window = saved.window;
      g.location = saved.location;
      g.innerWidth = saved.innerWidth;
      g.innerHeight = saved.innerHeight;
      g.getComputedStyle = saved.getComputedStyle;
    }
  });
  return {
    url,
    evaluate,
    waitForTimeout: vi.fn(async (_ms: number) => {}),
  };
}

const buildUrl = "https://build.example/flow?x=1";
const referenceUrl = "https://reference.example/flow?x=1";

describe("verifyFlow", () => {
  it("returns same for different origins when every step state matches", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state({ scrollY: 0 }), state({ scrollY: 120 })],
      [referenceUrl]: [state({ scrollY: 0 }), state({ scrollY: 120 })],
    });

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 120 }] },
      deps,
    );
    expect("error" in report).toBe(false);
    if ("error" in report) throw new Error(report.error);

    expect(report.steps).toHaveLength(1);
    expect(report.steps[0]).toMatchObject({
      index: 1,
      action: "scroll y=120",
      status: "same",
      differences: [],
    });
    expect(report.steps[0].build.path).toBe("/flow?x=1");
    expect(report.evidenceCoverage).toEqual({
      status: "complete",
      collected: 1,
      excluded: 0,
      limitations: [],
    });
  });

  it("reports changed with the differing fields named", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state({ skeletonHash: "b".repeat(40), textHash: "c".repeat(40) })],
      [referenceUrl]: [state(), state()],
    });

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "wait", ms: 10 }] },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].status).toBe("changed");
    expect(report.steps[0].differences).toEqual(["skeleton", "text"]);
    expect(report.evidenceCoverage.status).toBe("complete");
  });

  it("marks an action failure unknown on that side and keeps running later steps", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state(), state()],
      [referenceUrl]: [state(), state(), state()],
    });
    deps.clickFn.mockImplementation(async (page: { url: string }) => {
      if (page.url === buildUrl) throw new Error("click blocked");
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "click", selector: ".go" }, { action: "wait", ms: 25 }],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps.map((step) => step.status)).toEqual(["unknown", "same"]);
    expect(report.steps[0].build.complete).toBe(false);
    expect(report.steps[0].build.error).toContain("click blocked");
    expect(report.steps[0].reference.complete).toBe(true);
    // Baseline + two steps on both sides: the later step still ran.
    expect(deps.stateFn).toHaveBeenCalledTimes(6);
    // Reference click settles (150ms) + the explicit wait on both sides.
    expect(deps.waitFn).toHaveBeenCalledTimes(3);
    expect(deps.waitFn).toHaveBeenCalledWith(expect.anything(), SETTLE_MS);
    expect(report.evidenceCoverage.status).toBe("partial");
    expect(report.evidenceCoverage).toMatchObject({ collected: 1, excluded: 1 });
  });

  it("marks truncated evidence unknown even when the visible hashes match", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state({ textTruncated: true })],
      [referenceUrl]: [state(), state()],
    });

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "wait", ms: 1 }] },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].status).toBe("unknown");
    expect(report.evidenceCoverage.status).toBe("unknown");
    expect(report.evidenceCoverage.limitations[0]).toContain("truncated");
  });

  it("compares scroll as a delta from each side's step-0 baseline", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state({ scrollY: 100 }), state({ scrollY: 500 })],
      [referenceUrl]: [state({ scrollY: 50 }), state({ scrollY: 450 })],
    });

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 400 }] },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].status).toBe("same");
    expect(report.steps[0].differences).toEqual([]);
  });

  it("settles 150ms after scroll and click before capturing the next state", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state(), state()],
      [referenceUrl]: [state(), state(), state()],
    });

    await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "scroll", y: 10 },
          { action: "click", selector: ".go" },
        ],
      },
      deps,
    );

    expect(deps.waitFn.mock.calls.filter(([, ms]) => ms === SETTLE_MS)).toHaveLength(4);
    // Baseline captures are state calls 1-2; each settle precedes its step capture.
    expect(deps.waitFn.mock.invocationCallOrder[0])
      .toBeGreaterThan(deps.stateFn.mock.invocationCallOrder[1]);
    expect(deps.waitFn.mock.invocationCallOrder[0])
      .toBeLessThan(deps.stateFn.mock.invocationCallOrder[2]);
    expect(deps.waitFn.mock.invocationCallOrder[2])
      .toBeLessThan(deps.stateFn.mock.invocationCallOrder[4]);
  });

  it("forwards viewport, wait strategy and each action to the injected dependencies", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state(), state(), state()],
      [referenceUrl]: [state(), state(), state(), state()],
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "scroll", y: 42 },
          { action: "click", selector: ".go" },
          { action: "wait", ms: 7 },
        ],
        viewport: "mobile",
        waitStrategy: "networkidle",
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(deps.openFn).toHaveBeenNthCalledWith(1, buildUrl, {
      viewport: "mobile",
      waitStrategy: "networkidle",
    });
    expect(deps.openFn).toHaveBeenNthCalledWith(2, referenceUrl, {
      viewport: "mobile",
      waitStrategy: "networkidle",
    });
    expect(deps.scrollFn).toHaveBeenCalledWith({ url: buildUrl }, 42);
    expect(deps.clickFn).toHaveBeenCalledWith({ url: buildUrl }, ".go");
    expect(deps.waitFn).toHaveBeenCalledWith({ url: buildUrl }, 7);
    expect(deps.waitFn).toHaveBeenCalledWith({ url: buildUrl }, SETTLE_MS);
    expect(report.steps.map((step) => step.action)).toEqual([
      "scroll y=42",
      "click .go",
      "wait 7ms",
    ]);
  });

  it("forwards hover, focus and type to injected deps and settles 150ms after each", async () => {
    const deps = scriptedStates({
      [buildUrl]: Array.from({ length: 4 }, () => state()),
      [referenceUrl]: Array.from({ length: 4 }, () => state()),
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "hover", selector: ".menu" },
          { action: "focus", selector: "#q" },
          { action: "type", selector: "#q", text: "hello" },
        ],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(deps.hoverFn).toHaveBeenCalledWith({ url: buildUrl }, ".menu");
    expect(deps.hoverFn).toHaveBeenCalledWith({ url: referenceUrl }, ".menu");
    expect(deps.focusFn).toHaveBeenCalledWith({ url: buildUrl }, "#q");
    expect(deps.focusFn).toHaveBeenCalledWith({ url: referenceUrl }, "#q");
    expect(deps.typeFn).toHaveBeenCalledWith({ url: buildUrl }, "#q", "hello");
    expect(deps.typeFn).toHaveBeenCalledWith({ url: referenceUrl }, "#q", "hello");
    expect(deps.waitFn.mock.calls.filter(([, ms]) => ms === SETTLE_MS)).toHaveLength(6);
    expect(report.steps.map((step) => step.action)).toEqual([
      "hover .menu",
      "focus #q",
      'type #q "hello"',
    ]);
    expect(report.steps.map((step) => step.status)).toEqual(["same", "same", "same"]);
    expect(report.evidenceCoverage.status).toBe("partial");
    expect(report.evidenceCoverage.limitations).toHaveLength(1);
    expect(report.evidenceCoverage.limitations[0]).toContain("password");
  });

  it("uses locator hover without force, locator focus and locator fill by default", async () => {
    const queues = new Map<string, FlowState[]>([
      [buildUrl, [state(), state(), state(), state()]],
      [referenceUrl, [state(), state(), state(), state()]],
    ]);
    const calls: Array<{
      url: string;
      selector: string;
      method: string;
      arg?: any;
      options?: any;
    }> = [];
    const makePage = (url: string) => {
      const page: any = {
        url,
        evaluate: vi.fn(async () => ({ mode: "document", truncated: false })),
        waitForTimeout: vi.fn(async (_ms: number) => {}),
        locator: vi.fn((selector: string) => {
          const locator: any = {
            first: vi.fn(() => locator),
            hover: vi.fn(async (options?: any) => {
              calls.push({ url, selector, method: "hover", options });
            }),
            focus: vi.fn(async () => {
              calls.push({ url, selector, method: "focus" });
            }),
            fill: vi.fn(async (text: string) => {
              calls.push({ url, selector, method: "fill", arg: text });
            }),
          };
          return locator;
        }),
      };
      return page;
    };
    const pages = new Map([
      [buildUrl, makePage(buildUrl)],
      [referenceUrl, makePage(referenceUrl)],
    ]);
    const openFn = vi.fn(async (url: string) => ({
      page: pages.get(url)!,
      close: vi.fn(async () => {}),
    }));
    const stateFn = vi.fn(async (page: { url: string }) => queues.get(page.url)!.shift()!);

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "hover", selector: ".menu" },
          { action: "focus", selector: "#q" },
          { action: "type", selector: "#q", text: "shoes" },
        ],
      },
      { openFn, stateFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps.map((step) => step.action)).toEqual([
      "hover .menu",
      "focus #q",
      'type #q "shoes"',
    ]);
    expect(report.steps.every((step) => step.status === "same")).toBe(true);
    for (const url of [buildUrl, referenceUrl]) {
      expect(calls).toContainEqual({
        url,
        selector: ".menu",
        method: "hover",
        options: undefined,
      });
      expect(calls).toContainEqual({ url, selector: "#q", method: "focus" });
      expect(calls).toContainEqual({ url, selector: "#q", method: "fill", arg: "shoes" });
    }
    for (const page of pages.values()) {
      expect(
        page.waitForTimeout.mock.calls.filter(([ms]: [number]) => ms === SETTLE_MS),
      ).toHaveLength(3);
    }
    expect(report.evidenceCoverage.status).toBe("partial");
    expect(report.evidenceCoverage.limitations.join(" ")).toContain("password");
  });

  it("reports changed differences for hover/focus/type state changes", async () => {
    const deps = scriptedStates({
      [buildUrl]: [
        state(),
        state(),
        state(),
        state({
          skeletonHash: "b".repeat(40),
          textHash: "c".repeat(40),
          elementCount: 11,
        }),
      ],
      [referenceUrl]: [state(), state(), state(), state()],
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "hover", selector: ".menu" },
          { action: "focus", selector: "#q" },
          { action: "type", selector: "#q", text: "x" },
        ],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps.map((step) => step.status)).toEqual(["same", "same", "changed"]);
    expect(report.steps[2].differences).toEqual(["skeleton", "text", "elementCount"]);
  });

  it("marks hover, focus and type failures unknown without throwing and keeps later steps", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state(), state(), state(), state()],
      [referenceUrl]: [state(), state(), state(), state(), state()],
    });
    deps.hoverFn.mockImplementation(async (page: { url: string }) => {
      if (page.url === buildUrl) throw new Error("hover blocked");
    });
    deps.focusFn.mockImplementation(async (page: { url: string }) => {
      if (page.url === referenceUrl) throw new Error("focus blocked");
    });
    deps.typeFn.mockImplementation(async () => {
      throw new Error("type blocked https://user:pass@example.test/field?token=abc#frag");
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "hover", selector: ".menu" },
          { action: "focus", selector: "#q" },
          { action: "type", selector: "#q", text: "x" },
          { action: "wait", ms: 2 },
        ],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps.map((step) => step.status)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "same",
    ]);
    expect(report.steps[0].build.complete).toBe(false);
    expect(report.steps[0].build.error).toContain("hover blocked");
    expect(report.steps[0].reference.complete).toBe(true);
    expect(report.steps[1].build.complete).toBe(true);
    expect(report.steps[1].reference.error).toContain("focus blocked");
    expect(report.steps[2].build.error).toContain("type blocked");
    expect(report.steps[2].build.error).not.toContain("token=abc");
    expect(report.steps[2].build.error).not.toContain("frag");
    expect(report.steps[3].status).toBe("same");
    expect(report.evidenceCoverage.status).toBe("partial");
  });

  it("scrolls the detected inner scroller, reads scrollTop from it, and reports scroll info", async () => {
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
    });
    const referenceDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "content", className: "pane", scrollHeight: 2200, clientHeight: 600 },
    });
    const buildPage = makeScrollPage(buildUrl, buildDom);
    const referencePage = makeScrollPage(referenceUrl, referenceDom);
    const openFn = vi.fn(async (url: string) => ({
      page: url === buildUrl ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 700 }] },
      { openFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(buildDom.scroller!.scrollTop).toBe(700);
    expect(referenceDom.scroller!.scrollTop).toBe(700);
    expect(buildDom.window.scrollY).toBe(0);
    expect(referenceDom.window.scrollY).toBe(0);
    expect(report.steps[0].status).toBe("same");
    expect(report.steps[0].build).toMatchObject({
      scrollY: 700,
      scrollMode: "element",
      scrollRoot: "div#scroller.page",
      path: "/flow?x=1",
      elementCount: 1,
      complete: true,
    });
    expect(report.steps[0].reference).toMatchObject({
      scrollY: 700,
      scrollMode: "element",
      scrollRoot: "div#content.pane",
    });
    expect(report.scroll).toEqual({
      build: { scrollMode: "element", scrollRoot: "div#scroller.page", detectionTruncated: false },
      reference: {
        scrollMode: "element",
        scrollRoot: "div#content.pane",
        detectionTruncated: false,
      },
    });
    expect(report.evidenceCoverage.status).toBe("complete");
    expect(buildPage.waitForTimeout).toHaveBeenCalledWith(SETTLE_MS);
  });

  it("keeps window scrolling on document-scrolling pages", async () => {
    const buildDom = makeFakeDom({ docHeight: 3000 });
    const referenceDom = makeFakeDom({ docHeight: 3000 });
    const buildPage = makeScrollPage(buildUrl, buildDom);
    const referencePage = makeScrollPage(referenceUrl, referenceDom);
    const openFn = vi.fn(async (url: string) => ({
      page: url === buildUrl ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 420 }] },
      { openFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(buildDom.window.scrollY).toBe(420);
    expect(referenceDom.window.scrollY).toBe(420);
    expect(report.steps[0].status).toBe("same");
    expect(report.steps[0].build).toMatchObject({
      scrollY: 420,
      scrollMode: "document",
      complete: true,
    });
    expect(report.steps[0].build.scrollRoot).toBeUndefined();
    expect(report.scroll).toEqual({
      build: { scrollMode: "document", detectionTruncated: false },
      reference: { scrollMode: "document", detectionTruncated: false },
    });
  });

  it("reports scrollMode as a difference when the two sides scroll differently", async () => {
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
    });
    const referenceDom = makeFakeDom({ docHeight: 3000 });
    const buildPage = makeScrollPage(buildUrl, buildDom);
    const referencePage = makeScrollPage(referenceUrl, referenceDom);
    const openFn = vi.fn(async (url: string) => ({
      page: url === buildUrl ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 300 }] },
      { openFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].build.scrollY).toBe(300);
    expect(report.steps[0].reference.scrollY).toBe(300);
    expect(report.steps[0].status).toBe("changed");
    expect(report.steps[0].differences).toEqual(["scrollMode"]);
  });

  it("adds a limitation when scroll-root detection is truncated", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state()],
      [referenceUrl]: [state(), state()],
    });
    const scrollRootFn = vi.fn(async (page: { url: string }) =>
      page.url === buildUrl
        ? { scrollMode: "document" as const, detectionTruncated: true }
        : { scrollMode: "element" as const, scrollRoot: "div.page", detectionTruncated: false },
    );

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "wait", ms: 1 }] },
      { ...deps, scrollRootFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.scroll).toEqual({
      build: { scrollMode: "document", detectionTruncated: true },
      reference: { scrollMode: "element", scrollRoot: "div.page", detectionTruncated: false },
    });
    expect(report.steps[0].status).toBe("same");
    expect(report.evidenceCoverage.status).toBe("partial");
    expect(
      report.evidenceCoverage.limitations.some((line) =>
        line.includes("scroll-root detection was truncated"),
      ),
    ).toBe(true);
  });

  it("closes both pages after a successful run", async () => {
    const buildClose = vi.fn(async () => {});
    const referenceClose = vi.fn(async () => {});
    const deps = scriptedStates({
      [buildUrl]: [state(), state()],
      [referenceUrl]: [state(), state()],
    });
    deps.openFn.mockImplementation(async (url: string) => ({
      page: { url },
      close: url === buildUrl ? buildClose : referenceClose,
    }));

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "wait", ms: 1 }] },
      deps,
    );
    expect("error" in report).toBe(false);
    expect(buildClose).toHaveBeenCalledTimes(1);
    expect(referenceClose).toHaveBeenCalledTimes(1);
  });

  it("closes the build page when the reference page cannot be opened", async () => {
    const buildClose = vi.fn(async () => {});
    const deps = scriptedStates({ [buildUrl]: [], [referenceUrl]: [] });
    deps.openFn.mockImplementation(async (url: string) => {
      if (url === referenceUrl) throw new Error("reference blocked");
      return { page: { url }, close: buildClose };
    });

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "wait", ms: 1 }] },
      deps,
    );
    if (!("error" in report)) throw new Error("expected the reference-open error");
    expect(report.error).toContain("reference page could not be opened");
    expect(buildClose).toHaveBeenCalledTimes(1);
  });

  it("surfaces baseline capture failures in limitations and marks every step unknown", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state()],
      [referenceUrl]: [state(), state()],
    });
    deps.stateFn.mockImplementationOnce(async () => {
      throw new Error("baseline blocked");
    });

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "wait", ms: 1 }] },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].status).toBe("unknown");
    expect(report.evidenceCoverage.status).toBe("unknown");
    expect(report.evidenceCoverage.limitations).toContain(
      "build baseline capture failed: baseline blocked",
    );
  });
});

describe("verifyFlowArgsSchema", () => {
  const valid = {
    buildUrl: "https://build.example/",
    referenceUrl: "https://reference.example/",
    steps: [{ action: "click", selector: ".go" }],
  };

  it("accepts 1..6 steps and every action type at its bounds", () => {
    expect(verifyFlowArgsSchema.safeParse(valid).success).toBe(true);
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: [
        { action: "scroll", y: 0 },
        { action: "scroll", y: 100_000 },
        { action: "wait", ms: 0 },
        { action: "wait", ms: 10_000 },
        { action: "click", selector: "a" },
        { action: "click", selector: "x".repeat(300) },
      ],
    }).success).toBe(true);
  });

  it("rejects empty/over-long selectors, out-of-range y and more than 6 steps", () => {
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: [{ action: "click", selector: "" }],
    }).success).toBe(false);
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: [{ action: "click", selector: "x".repeat(301) }],
    }).success).toBe(false);
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: [{ action: "scroll", y: 100_001 }],
    }).success).toBe(false);
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: Array.from({ length: 7 }, () => ({ action: "wait", ms: 1 })),
    }).success).toBe(false);
    expect(verifyFlowArgsSchema.safeParse({ ...valid, steps: [] }).success).toBe(false);
  });

  it("accepts hover, focus and type actions at their bounds within 6 steps", () => {
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: [
        { action: "hover", selector: "a" },
        { action: "focus", selector: "x".repeat(MAX_SELECTOR_CHARS) },
        { action: "type", selector: "input", text: "t" },
        { action: "type", selector: "x".repeat(MAX_SELECTOR_CHARS), text: "y".repeat(MAX_TYPE_CHARS) },
        { action: "scroll", y: 0 },
        { action: "wait", ms: 10_000 },
      ],
    }).success).toBe(true);
  });

  it("rejects invalid hover/focus/type selectors, empty or over-long text and unknown actions", () => {
    const badSteps: Array<Record<string, unknown>> = [
      { action: "hover", selector: "" },
      { action: "hover", selector: "x".repeat(MAX_SELECTOR_CHARS + 1) },
      { action: "focus", selector: "" },
      { action: "focus", selector: "x".repeat(MAX_SELECTOR_CHARS + 1) },
      { action: "type", selector: "", text: "x" },
      { action: "type", selector: "x".repeat(MAX_SELECTOR_CHARS + 1), text: "x" },
      { action: "type", selector: "input", text: "" },
      { action: "type", selector: "input", text: "y".repeat(MAX_TYPE_CHARS + 1) },
      { action: "type", selector: "input" },
      { action: "hover" },
      { action: "press", selector: "input" },
    ];
    for (const step of badSteps) {
      expect(verifyFlowArgsSchema.safeParse({ ...valid, steps: [step] }).success, JSON.stringify(step))
        .toBe(false);
    }
    expect(verifyFlowArgsSchema.safeParse({
      ...valid,
      steps: [...Array.from({ length: 5 }, () => ({ action: "focus", selector: "#x" })),
        { action: "hover", selector: ".y" }, { action: "wait", ms: 1 }],
    }).success).toBe(false);
  });
});

describe("skeletonHash", () => {
  it("normalizes generated class hash tokens case-insensitively", () => {
    expect(skeletonHash(["div.hero_a1b2c3", "p.copy_d4e5f6"]))
      .toBe(skeletonHash(["div.hero_d4e5f6", "p.copy_a1b2c3"]));
    expect(skeletonHash(["div.hero_A1B2C3"]))
      .toBe(skeletonHash(["div.hero_d4e5f6"]));
    expect(skeletonHash(["div.hero__6a8f2c"]))
      .toBe(skeletonHash(["div.hero"]));
    expect(skeletonHash(["div.hero-A1B2C3"]))
      .toBe(skeletonHash(["div.hero"]));
    expect(skeletonHash(["DIV.Hero"]))
      .toBe(skeletonHash(["div.hero"]));
  });

  it("leaves word-like class tokens alone", () => {
    expect(skeletonHash(["div.facade"]))
      .not.toBe(skeletonHash(["div.decade"]));
    expect(skeletonHash(["div.foo-facade"]))
      .not.toBe(skeletonHash(["div.foo-decade"]));
  });
});

describe("stateFromRaw", () => {
  const rawState = (nodes: number): FlowRawState => ({
    path: "/",
    scrollY: 0,
    skeleton: Array.from({ length: nodes }, (_, i) => `div.node${i}`),
    elementCount: nodes,
    text: "x",
  });

  it("hashes 401-800 body nodes fully with skeletonTruncated false", () => {
    for (const nodes of [401, 800]) {
      const result = stateFromRaw(rawState(nodes));
      expect(result.skeletonTruncated).toBe(false);
      expect(result.elementCount).toBe(nodes);
      expect(result.skeletonHash).toBe(skeletonHash(rawState(nodes).skeleton));
    }
  });

  it("truncates and flags skeletons past the 800-node cap", () => {
    const over = MAX_SKELETON_ELEMENTS + 1;
    const result = stateFromRaw(rawState(over));
    expect(result.skeletonTruncated).toBe(true);
    expect(result.skeletonHash).toBe(
      skeletonHash(rawState(over).skeleton.slice(0, MAX_SKELETON_ELEMENTS)),
    );
  });

  it("normalizes skeleton lines through stateFromRaw", () => {
    const raw = rawState(2);
    raw.skeleton = ["div.hero_a1b2c3", "div.hero_A1B2C3"];
    expect(stateFromRaw(raw).skeletonHash).toBe(skeletonHash(["div.hero", "div.hero"]));
    expect(stateFromRaw({ ...raw, skeleton: ["div.facade"] }).skeletonHash)
      .not.toBe(stateFromRaw({ ...raw, skeleton: ["div.decade"] }).skeletonHash);
  });

  it("carries additive scroll info without changing hashes", () => {
    const base = rawState(2);
    const plain = stateFromRaw(base);
    const element = stateFromRaw({ ...base, scrollMode: "element", scrollRoot: "div.page" });
    expect(element.scrollMode).toBe("element");
    expect(element.scrollRoot).toBe("div.page");
    expect(element.skeletonHash).toBe(plain.skeletonHash);
    expect(element.textHash).toBe(plain.textHash);
    expect(plain.scrollMode).toBe("document");
    expect(plain.scrollRoot).toBeUndefined();
  });
});

describe("readPageState", () => {
  it("passes the 800-node cap into the page and scopes the scan to document.body", async () => {
    const bodyNodes = [
      { id: "main", classList: ["hero"], tagName: "MAIN" },
      { id: "", classList: ["copy"], tagName: "P" },
    ];
    const body = {
      querySelectorAll: vi.fn(() => bodyNodes),
      innerText: "hello",
    };
    const document = {
      body,
      querySelectorAll: vi.fn(() => [{ id: "meta", classList: [], tagName: "META" }]),
    };
    const g = globalThis as any;
    const saved = { document: g.document, window: g.window, location: g.location };
    g.document = document;
    g.window = { scrollY: 33 };
    g.location = { pathname: "/flow", search: "?x=1" };
    try {
      const evaluate = vi.fn(
        async (fn: (limit: number) => FlowRawState, limit: number) => fn(limit),
      );
      const result = await readPageState({ evaluate });

      expect(evaluate).toHaveBeenCalledWith(expect.any(Function), MAX_SKELETON_ELEMENTS);
      expect(document.querySelectorAll).not.toHaveBeenCalled();
      expect(body.querySelectorAll).toHaveBeenCalledWith("*");
      expect(result.elementCount).toBe(2);
      expect(result.scrollY).toBe(33);
      expect(result.path).toBe("/flow?x=1");
    } finally {
      g.document = saved.document;
      g.window = saved.window;
      g.location = saved.location;
    }
  });

  it("reads scrollTop from the marked inner scroller in element mode", async () => {
    const dom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
    });
    dom.scroller!.setAttribute("data-__verify_flow_scrollroot", "1");
    dom.scroller!.scrollTop = 123;
    dom.window.scrollY = 999;
    const page = makeScrollPage("/flow?x=1", dom);

    const result = await readPageState(page, {
      scrollMode: "element",
      scrollRoot: "div#scroller.page",
      detectionTruncated: false,
    });

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      limit: MAX_SKELETON_ELEMENTS,
      mode: "element",
    });
    expect(result.scrollY).toBe(123);
    expect(result.scrollMode).toBe("element");
    expect(result.scrollRoot).toBe("div#scroller.page");
  });

  it("flags scroll-root detection as truncated when the bounded DOM scan hits its cap", () => {
    const dom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
      allNodes: MAX_SCROLL_ROOT_SCAN + 1,
    });
    const g = globalThis as any;
    const saved = {
      document: g.document,
      window: g.window,
      innerWidth: g.innerWidth,
      innerHeight: g.innerHeight,
      getComputedStyle: g.getComputedStyle,
    };
    g.document = dom.document;
    g.window = dom.window;
    g.innerWidth = 1200;
    g.innerHeight = 500;
    g.getComputedStyle = (el: any) =>
      el === dom.scroller
        ? { overflowY: "auto", display: "block", visibility: "visible" }
        : { overflowY: "visible", display: "block", visibility: "visible" };
    try {
      const raw = SCROLL_ROOT_SNIPPET({ scanLimit: MAX_SCROLL_ROOT_SCAN });
      expect(raw.mode).toBe("element");
      expect(raw.scrollRoot).toBe("div#scroller.page");
      expect(raw.truncated).toBe(true);
    } finally {
      g.document = saved.document;
      g.window = saved.window;
      g.innerWidth = saved.innerWidth;
      g.innerHeight = saved.innerHeight;
      g.getComputedStyle = saved.getComputedStyle;
    }
  });
});

describe("verify_flow handler", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("passes args through and serializes the flow report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-flow-"));
    dirs.push(dir);
    const report: FlowReport = {
      buildUrl,
      referenceUrl,
      steps: [
        {
          index: 1,
          action: "wait 50ms",
          build: state(),
          reference: state(),
          status: "same",
          differences: [],
        },
      ],
      evidenceCoverage: { status: "complete", collected: 1, excluded: 0, limitations: [] },
    };
    const verifyFlowFn = vi.fn(async () => report);
    const handlers = createHandlers({
      client: new AwwwardsClient({ rateLimiter: new RateLimiter(0) }),
      cache: new Cache(dir),
      verifyFlowFn,
    });
    const args = {
      buildUrl,
      referenceUrl,
      steps: [{ action: "wait" as const, ms: 50 }],
    };

    const res = await handlers.verify_flow(args);
    expect(res.isError).toBeUndefined();
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual(report);
    expect(verifyFlowFn).toHaveBeenCalledWith(args);
  });

  it("returns an MCP error when the flow runner reports one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "awwwards-flow-"));
    dirs.push(dir);
    const handlers = createHandlers({
      client: new AwwwardsClient({ rateLimiter: new RateLimiter(0) }),
      cache: new Cache(dir),
      verifyFlowFn: async () => ({ error: "browser blocked" }),
    });

    const res = await handlers.verify_flow({
      buildUrl,
      referenceUrl,
      steps: [{ action: "wait", ms: 1 }],
    });
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toBe("browser blocked");
  });
});
