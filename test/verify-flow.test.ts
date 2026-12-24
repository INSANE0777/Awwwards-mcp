import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SCROLL_ROOT_LABEL,
  MAX_SCROLL_ROOT_SCAN,
  MAX_SELECTOR_CHARS,
  MAX_SKELETON_ELEMENTS,
  MAX_TYPE_CHARS,
  SCROLL_ROOT_SNIPPET,
  SETTLE_MS,
  detectScrollRoot,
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
    overflowY?: string;
    scrollToThrows?: boolean;
  };
  bodyScroller?: {
    id?: string;
    className?: string;
    scrollHeight: number;
    clientHeight: number;
    overflowY?: string;
  };
  documentOverflow?: string;
  allNodes?: number;
}) {
  const markedEls = new Set<any>();
  const makeStyle = () => ({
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
  });
  const makeScrollable = (cfg: {
    tagName: string;
    id: string;
    className?: string;
    scrollHeight: number;
    clientHeight: number;
    scrollToThrows?: boolean;
  }) => {
    const el: any = {
      tagName: cfg.tagName,
      id: cfg.id,
      classList: cfg.className ? [cfg.className] : [],
      scrollHeight: cfg.scrollHeight,
      clientHeight: cfg.clientHeight,
      scrollTop: 0,
      style: makeStyle(),
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 1200, height: cfg.clientHeight };
      },
      setAttribute(name: string) {
        if (name === "data-__verify_flow_scrollroot") markedEls.add(el);
      },
      removeAttribute(name: string) {
        if (name === "data-__verify_flow_scrollroot") markedEls.delete(el);
      },
      scrollTo(arg: any, y?: number) {
        if (cfg.scrollToThrows) throw new Error("scroll blocked");
        if (arg && typeof arg === "object") this.scrollTop = Number(arg.top) || 0;
        else if (y !== undefined) this.scrollTop = Number(y) || 0;
        else this.scrollTop = Number(arg) || 0;
      },
    };
    return el;
  };
  const scroller = opts.scroller
    ? makeScrollable({
        tagName: "DIV",
        id: opts.scroller.id,
        className: opts.scroller.className,
        scrollHeight: opts.scroller.scrollHeight,
        clientHeight: opts.scroller.clientHeight,
        scrollToThrows: opts.scroller.scrollToThrows,
      })
    : null;
  const bodyNodes = [{ id: "app", classList: ["root"], tagName: "DIV" }];
  const body = opts.bodyScroller
    ? Object.assign(
        makeScrollable({
          tagName: "BODY",
          id: opts.bodyScroller.id ?? "",
          className: opts.bodyScroller.className,
          scrollHeight: opts.bodyScroller.scrollHeight,
          clientHeight: opts.bodyScroller.clientHeight,
        }),
        {
          innerText: "hello world",
          querySelectorAll(sel: string) {
            return sel === "*" ? bodyNodes : [];
          },
        },
      )
    : {
        tagName: "BODY",
        id: "",
        classList: [],
        clientHeight: 500,
        scrollHeight: opts.docHeight ?? 500,
        innerText: "hello world",
        getBoundingClientRect() {
          return { left: 0, top: 0, width: 1200, height: 500 };
        },
        setAttribute() {},
        removeAttribute() {},
        querySelectorAll(sel: string) {
          return sel === "*" ? bodyNodes : [];
        },
      };
  const documentElement = {
    tagName: "HTML",
    scrollHeight: opts.docHeight ?? 500,
    clientHeight: 500,
  };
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
      if (sel === "[data-__verify_flow_scrollroot]") return Array.from(markedEls);
      return [];
    },
    querySelector(sel: string) {
      if (sel === "[data-__verify_flow_scrollroot]") {
        const first = Array.from(markedEls)[0];
        return first ?? null;
      }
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
  return {
    document,
    window: win,
    location,
    scroller,
    body,
    bodyNodes,
    documentOverflow: opts.documentOverflow ?? "visible",
    bodyOverflow: opts.bodyScroller ? opts.bodyScroller.overflowY ?? "auto" : "visible",
    scrollerOverflow: opts.scroller?.overflowY ?? "auto",
    marked: () => Array.from(markedEls),
    removeScroller() {
      if (!scroller) return;
      const i = all.indexOf(scroller);
      if (i >= 0) all.splice(i, 1);
      scroller.removeAttribute("data-__verify_flow_scrollroot");
    },
  };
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
    g.getComputedStyle = (el: any) => {
      let overflowY = "visible";
      if (el === dom.document.documentElement) overflowY = dom.documentOverflow;
      else if (el === dom.body) overflowY = dom.bodyOverflow;
      else if (el === dom.scroller) overflowY = dom.scrollerOverflow;
      return { overflowY, display: "block", visibility: "visible", opacity: "1" };
    };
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
    expect(report.steps[0].build.path).toBe("/flow");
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
      "type #q [redacted, 5 chars]",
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
      "type #q [redacted, 5 chars]",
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
      path: "/flow",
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

  it("marks a scroll step unknown when the marked inner scroller disappears before the scroll", async () => {
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
    });
    const referenceDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
    });
    const buildPage = makeScrollPage(buildUrl, buildDom);
    const referencePage = makeScrollPage(referenceUrl, referenceDom);
    const openFn = vi.fn(async (url: string) => ({
      page: url === buildUrl ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));
    const clickFn = vi.fn(async (page: any) => {
      if (page === buildPage) buildDom.removeScroller();
      if (page === referencePage) referenceDom.removeScroller();
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "click", selector: "#rerender" },
          { action: "scroll", y: 700 },
        ],
      },
      { openFn, clickFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[1].status).toBe("unknown");
    expect(report.steps[1].status).not.toBe("same");
    expect(report.steps[1].differences).toContain("scroll root disappeared");
    expect(report.steps[1].build.complete).toBe(false);
    expect(report.steps[1].build.error).toContain("scroll root disappeared");
    expect(report.steps[1].reference.error).toContain("scroll root disappeared");
    // Never silently falls back to window scrolling when the marked root is gone.
    expect(buildDom.window.scrollY).toBe(0);
    expect(referenceDom.window.scrollY).toBe(0);
    expect(buildDom.marked()).toEqual([]);
    expect(referenceDom.marked()).toEqual([]);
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

  it("redacts typed text from the serialized report", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state(), state()],
      [referenceUrl]: [state(), state()],
    });
    const secret = "hunter2-super-secret-token";
    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#password", text: secret }],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);
    expect(deps.typeFn).toHaveBeenCalledWith(expect.anything(), "#password", secret);
    expect(report.steps[0].action).toBe(
      `type #password [redacted, ${secret.length} chars]`,
    );
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("hunter2");

    const failing = scriptedStates({
      [buildUrl]: [state(), state()],
      [referenceUrl]: [state(), state()],
    });
    failing.typeFn.mockImplementation(async () => {
      throw new Error(`fill failed for ${secret} at https://user:pass@example.test/x?token=abc123`);
    });
    const failedReport = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#password", text: secret }],
      },
      failing,
    );
    if ("error" in failedReport) throw new Error(failedReport.error);
    const failedSerialized = JSON.stringify(failedReport);
    expect(failedSerialized).not.toContain(secret);
    expect(failedSerialized).not.toContain("token=abc123");
    expect(failedReport.steps[0]!.build.error).toContain("[redacted]");

    const captureFailing = scriptedStates({
      [buildUrl]: [state(), state()],
      [referenceUrl]: [state(), state()],
    });
    const seen = new Map<string, number>();
    captureFailing.stateFn.mockImplementation(async (page: { url: string }) => {
      const n = (seen.get(page.url) ?? 0) + 1;
      seen.set(page.url, n);
      if (page.url === buildUrl && n === 2) {
        throw new Error(`capture leaked ${secret} at https://user:pass@example.test/x?token=abc123`);
      }
      return state();
    });
    const captureReport = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#password", text: secret }],
      },
      captureFailing,
    );
    if ("error" in captureReport) throw new Error(captureReport.error);
    const captureSerialized = JSON.stringify(captureReport);
    expect(captureSerialized).not.toContain(secret);
    expect(captureSerialized).not.toContain("token=abc123");
    expect(captureReport.steps[0]!.build.error).toContain("[redacted]");
    expect(captureReport.steps[0]!.status).toBe("unknown");
  });

  it("redacts every typed secret from emitted paths, labels and later-step errors", async () => {
    const secretA = "hunter2-super-secret-token";
    const secretB = "second-secret-9f3a2b";
    const queues = new Map<string, FlowState[]>([
      [
        buildUrl,
        [
          state(),
          state({ path: `/search/${secretA}/${secretB}?q=${secretA}#${secretB}` }),
          state(),
          state(),
          state(),
        ],
      ],
      [
        referenceUrl,
        [
          state(),
          state({ path: `/search/${secretA}/${secretB}?q=${secretA}#${secretB}` }),
          state(),
          state(),
          state(),
        ],
      ],
    ]);
    const counts = new Map<string, number>();
    const openFn = vi.fn(async (url: string) => ({
      page: { url },
      close: vi.fn(async () => {}),
    }));
    const stateFn = vi.fn(async (page: { url: string }) => {
      const n = (counts.get(page.url) ?? 0) + 1;
      counts.set(page.url, n);
      if (page.url === buildUrl && n === 3) {
        throw new Error(
          `state read failed: value=${secretA} at https://user:pass@example.test/x?token=abc123#frag`,
        );
      }
      return queues.get(page.url)!.shift() ?? state();
    });
    const clickFn = vi.fn(async (page: { url: string }) => {
      if (page.url === buildUrl) {
        throw new Error(
          `click failed for ${secretA} at https://user:pass@example.test/x?token=abc123#frag`,
        );
      }
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "type", selector: "#search", text: secretA },
          { action: "wait", ms: 5 },
          { action: "click", selector: `.row-${secretA}` },
          { action: "type", selector: `#field[data-token="${secretB}"]`, text: secretB },
        ],
      },
      {
        openFn,
        stateFn,
        clickFn,
        typeFn: vi.fn(async () => {}),
        waitFn: vi.fn(async () => {}),
      },
    );
    if ("error" in report) throw new Error(report.error);

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretA);
    expect(serialized).not.toContain(secretB);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("second-secret");
    expect(serialized).not.toContain("token=abc123");
    expect(serialized).not.toContain("user:pass");

    expect(report.steps[0].build.path).toBe("/search/[redacted]/[redacted]");
    expect(report.steps[0].reference.path).toBe("/search/[redacted]/[redacted]");
    expect(report.steps[0].action).toBe(
      `type #search [redacted, ${secretA.length} chars]`,
    );
    expect(report.steps[0].status).toBe("same");

    expect(report.steps[1].build.error).toContain("state read failed");
    expect(report.steps[1].build.error).toContain("[redacted]");
    expect(report.steps[1].build.error).not.toContain(secretA);
    expect(report.steps[1].build.error).not.toContain("token=abc123");
    expect(report.steps[1].status).toBe("unknown");

    expect(report.steps[2].action).toBe("click .row-[redacted]");
    expect(report.steps[2].build.error).toContain("click failed");
    expect(report.steps[2].build.error).toContain("[redacted]");
    expect(report.steps[2].build.error).not.toContain(secretA);
    expect(report.steps[2].status).toBe("unknown");

    expect(report.steps[3].action).toBe(
      `type #field[data-token="[redacted]"] [redacted, ${secretB.length} chars]`,
    );
    expect(report.steps[3].status).toBe("same");
  });

  it("compares raw path queries while reporting redacted paths", async () => {
    const secret = "hunter2-super-secret-token";
    const deps = scriptedStates({
      [buildUrl]: [
        state({ path: "/search?q=initial" }),
        state({ path: `/search?q=${secret}` }),
      ],
      [referenceUrl]: [
        state({ path: "/search?q=initial" }),
        state({ path: "/search?q=other" }),
      ],
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#q", text: secret }],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].status).toBe("changed");
    expect(report.steps[0].differences).toContain("path");
    expect(report.steps[0].build.path).toBe("/search");
    expect(report.steps[0].reference.path).toBe("/search");
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("scrubs typed secrets from returned state fields and scroll roots", async () => {
    const secret = "hunter2-super-secret-token";
    const leaked = state({
      scrollMode: "element",
      scrollRoot: `div#${secret}`,
      error: `page leaked ${secret}`,
      skeletonHash: secret,
      textHash: secret,
    });
    const deps = scriptedStates({
      [buildUrl]: [state(), leaked],
      [referenceUrl]: [state(), leaked],
    });
    const scrollRootFn = vi.fn(async () => ({
      scrollMode: "element" as const,
      scrollRoot: `div#${secret}`,
      detectionTruncated: false,
    }));

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#q", text: secret }],
      },
      { ...deps, scrollRootFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(JSON.stringify(report)).not.toContain(secret);
    expect(report.steps[0].build.scrollRoot).toBe("div#[redacted]");
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted]");
    expect(report.steps[0].build.error).toBe("page leaked [redacted]");
    expect(report.steps[0].build.skeletonHash).toBe("[redacted]");
    expect(report.steps[0].build.textHash).toBe("[redacted]");
  });

  it("scrubs future typed secrets from baseline capture errors", async () => {
    const secret = "hunter2-super-secret-token";
    const deps = scriptedStates({
      [buildUrl]: [state()],
      [referenceUrl]: [state(), state()],
    });
    deps.stateFn.mockImplementationOnce(async () => {
      throw new Error(`baseline leaked ${secret}`);
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#q", text: secret }],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(JSON.stringify(report)).not.toContain(secret);
    expect(report.evidenceCoverage.limitations).toContain(
      "build baseline capture failed: baseline leaked [redacted]",
    );
  });

  it("scrubs typed secrets longer than scroll-root caps before clipping in page snippets", async () => {
    const secret = "leak-" + "s".repeat(160) + "-end";
    expect(secret).toHaveLength(169);
    const makeDom = () =>
      makeFakeDom({
        docHeight: 500,
        scroller: { id: secret, className: secret, scrollHeight: 2000, clientHeight: 500 },
      });
    const buildPage = makeScrollPage(buildUrl, makeDom());
    const referencePage = makeScrollPage(referenceUrl, makeDom());
    const openFn = vi.fn(async (url: string) => ({
      page: url === buildUrl ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#q", text: secret }],
      },
      { openFn, typeFn: vi.fn(async () => {}) },
    );
    if ("error" in report) throw new Error(report.error);

    expect(JSON.stringify(report)).not.toContain(secret.slice(0, 60));
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.build.scrollRoot!.length).toBeLessThanOrEqual(MAX_SCROLL_ROOT_LABEL);
    expect(report.steps[0].build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[0].build.scrollMode).toBe("element");
  });

  it("scrubs over-limit injected scroll roots before clipping", async () => {
    const secret = "leak-" + "t".repeat(160) + "-end";
    const deps = scriptedStates({
      [buildUrl]: [state(), state()],
      [referenceUrl]: [state(), state()],
    });
    const scrollRootFn = vi.fn(async () => ({
      scrollMode: "element" as const,
      scrollRoot: `div#${secret}.${secret}`,
      detectionTruncated: false,
    }));

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [{ action: "type", selector: "#q", text: secret }],
      },
      { ...deps, scrollRootFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(JSON.stringify(report)).not.toContain(secret.slice(0, 60));
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.build.scrollRoot!.length).toBeLessThanOrEqual(MAX_SCROLL_ROOT_LABEL);
    expect(report.scroll?.reference.scrollRoot).toBe("div#[redacted].[redacted]");
  });

  it("scrubs percent-encoded typed secrets from paths and URL-bearing errors", async () => {
    const secret = "my secret/token";
    const encodedComponent = encodeURIComponent(secret);
    const encodedLower = encodedComponent.replace(/[A-F]/g, (char) => char.toLowerCase());
    const encodedUri = encodeURI(secret);
    const deps = scriptedStates({
      [buildUrl]: [
        state(),
        state({ path: `/search/${encodedComponent}` }),
        state({ path: `/search/${encodedUri}` }),
      ],
      [referenceUrl]: [
        state(),
        state({ path: `/search/${encodedLower}` }),
        state({ path: `/search/${encodedUri}` }),
      ],
    });
    deps.clickFn.mockImplementation(async (page: { url: string }) => {
      if (page.url === buildUrl) {
        throw new Error(
          `click failed at https://example.test/search/${encodedLower}?q=${encodedComponent}`,
        );
      }
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "type", selector: "#q", text: secret },
          { action: "click", selector: ".go" },
        ],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].build.path).toBe("/search/[redacted]");
    expect(report.steps[0].reference.path).toBe("/search/[redacted]");
    expect(report.steps[1].build.error).toContain("click failed");
    expect(report.steps[1].build.error).toContain("[redacted]");
    expect(report.steps[1].reference.path).toBe("/search/[redacted]");
    const serialized = JSON.stringify(report);
    for (const leaked of [secret, encodedComponent, encodedLower, encodedUri]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(serialized).not.toContain("my%20secret");
    expect(serialized).not.toContain("my secret");
  });

  it("scrubs plus-encoded typed secrets from URLs, paths, errors, selectors and scroll roots", async () => {
    const secret = "my secret token";
    const plusEncoded = "my+secret+token";
    const percentEncoded = encodeURIComponent(secret);
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: {
        id: plusEncoded,
        className: plusEncoded,
        scrollHeight: 2000,
        clientHeight: 500,
      },
    });
    buildDom.location.pathname = `/search/${plusEncoded}`;
    buildDom.location.search = `?q=${plusEncoded}`;
    const referenceDom = makeFakeDom({
      docHeight: 500,
      scroller: {
        id: percentEncoded,
        className: percentEncoded,
        scrollHeight: 2000,
        clientHeight: 500,
      },
    });
    referenceDom.location.pathname = `/search/${percentEncoded}`;
    referenceDom.location.search = `?q=${percentEncoded}`;
    const buildPage = makeScrollPage(
      `https://build.example/search/${plusEncoded}?q=${percentEncoded}`,
      buildDom,
    );
    const referencePage = makeScrollPage(
      `https://reference.example/search/${percentEncoded}?q=${plusEncoded}`,
      referenceDom,
    );
    const openFn = vi.fn(async (url: string) => ({
      page: url.startsWith("https://build.example") ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));
    const clickFn = vi.fn(async (page: any) => {
      if (page === buildPage) {
        throw new Error(
          `click failed at https://example.test/search/${plusEncoded}?q=${percentEncoded}`,
        );
      }
    });

    const report = await verifyFlow(
      {
        buildUrl: `https://build.example/search/${plusEncoded}?q=${percentEncoded}`,
        referenceUrl: `https://reference.example/search/${percentEncoded}?q=${plusEncoded}`,
        steps: [
          { action: "type", selector: "#q", text: secret },
          { action: "click", selector: `.row-${plusEncoded}` },
        ],
      },
      { openFn, clickFn, typeFn: vi.fn(async () => {}) },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.buildUrl).toBe("https://build.example/search/[redacted]?q=[redacted]");
    expect(report.referenceUrl).toBe("https://reference.example/search/[redacted]?q=[redacted]");
    expect(report.steps[0].action).toBe(`type #q [redacted, ${secret.length} chars]`);
    expect(report.steps[1].action).toBe("click .row-[redacted]");
    expect(report.steps[0].build.path).toBe("/search/[redacted]");
    expect(report.steps[0].reference.path).toBe("/search/[redacted]");
    expect(report.steps[0].build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[0].reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[1].build.error).toContain("click failed");
    expect(report.steps[1].build.error).toContain("[redacted]");
    const serialized = JSON.stringify(report);
    for (const leaked of [secret, plusEncoded, percentEncoded, "my+secret", "my%20secret"]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("scrubs double-encoded typed secrets from URLs, paths, errors, selectors and scroll roots", async () => {
    const secret = "my secret token";
    const doublePercent = "my%2520secret%2520token";
    const doublePlus = "my%2Bsecret%2Btoken";
    const doublePlusLower = "my%2bsecret%2btoken";
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: {
        id: doublePercent,
        className: doublePlus,
        scrollHeight: 2000,
        clientHeight: 500,
      },
    });
    buildDom.location.pathname = `/search/${doublePercent}`;
    buildDom.location.search = `?q=${doublePercent}`;
    const referenceDom = makeFakeDom({
      docHeight: 500,
      scroller: {
        id: doublePlusLower,
        className: doublePercent,
        scrollHeight: 2000,
        clientHeight: 500,
      },
    });
    referenceDom.location.pathname = `/search/${doublePercent}`;
    referenceDom.location.search = `?q=${doublePlus}`;
    const buildPage = makeScrollPage(
      `https://build.example/search/${doublePercent}?q=${doublePlus}`,
      buildDom,
    );
    const referencePage = makeScrollPage(
      `https://reference.example/search/${doublePlusLower}?q=${doublePercent}`,
      referenceDom,
    );
    const openFn = vi.fn(async (url: string) => ({
      page: url.startsWith("https://build.example") ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));
    const clickFn = vi.fn(async (page: any) => {
      if (page === buildPage) {
        throw new Error(
          `click failed at https://example.test/search/${doublePercent}?q=${doublePlus}#${doublePlusLower}`,
        );
      }
    });
    const hoverFn = vi.fn(async (page: any) => {
      if (page === referencePage) {
        throw new Error(`hover failed for ${doublePercent} and ${doublePlusLower}`);
      }
    });

    const report = await verifyFlow(
      {
        buildUrl: `https://build.example/search/${doublePercent}?q=${doublePlus}`,
        referenceUrl: `https://reference.example/search/${doublePlusLower}?q=${doublePercent}`,
        steps: [
          { action: "type", selector: `#field[data-token="${doublePercent}"]`, text: secret },
          { action: "click", selector: `.row-${doublePercent}.${doublePlus}` },
          { action: "hover", selector: `.hover-${doublePercent}` },
          { action: "focus", selector: `.focus-${doublePlusLower}` },
        ],
      },
      {
        openFn,
        clickFn,
        hoverFn,
        focusFn: vi.fn(async () => {}),
        typeFn: vi.fn(async () => {}),
      },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.buildUrl).toBe("https://build.example/search/[redacted]?q=[redacted]");
    expect(report.referenceUrl).toBe("https://reference.example/search/[redacted]?q=[redacted]");
    expect(report.steps[0].action).toBe(
      `type #field[data-token="[redacted]"] [redacted, ${secret.length} chars]`,
    );
    expect(report.steps[1].action).toBe("click .row-[redacted].[redacted]");
    expect(report.steps[2].action).toBe("hover .hover-[redacted]");
    expect(report.steps[3].action).toBe("focus .focus-[redacted]");
    expect(report.steps[0].build.path).toBe("/search/[redacted]");
    expect(report.steps[0].reference.path).toBe("/search/[redacted]");
    expect(report.steps[0].build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[0].reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[1].build.error).toContain("click failed");
    expect(report.steps[1].build.error).toContain("[redacted]");
    expect(report.steps[2].reference.error).toContain("hover failed");
    expect(report.steps[2].reference.error).toContain("[redacted]");
    const serialized = JSON.stringify(report);
    for (const leaked of [secret, doublePercent, doublePlus, doublePlusLower]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(serialized).not.toContain("my%2520secret");
    expect(serialized).not.toContain("my%2Bsecret");
    expect(serialized).not.toContain("my%2bsecret");
  });

  it("scrubs lowercase depth-2 hex encodings across report fields", async () => {
    const secret = "a/b";
    const upper = "a%252Fb";
    const lower = "a%252fb";
    const buildFlowUrl = `https://build.example/${upper}?q=${lower}`;
    const referenceFlowUrl = `https://reference.example/${lower}?q=${upper}`;
    const deps = scriptedStates({
      [buildFlowUrl]: [state(), state({ path: `/search/${upper}` }), state()],
      [referenceFlowUrl]: [state(), state({ path: `/search/${lower}` }), state()],
    });
    deps.clickFn.mockImplementation(async (page: { url: string }) => {
      if (page.url === buildFlowUrl) throw new Error(`click failed for ${lower}`);
    });
    const scrollRootFn = vi.fn(async () => ({
      scrollMode: "element" as const,
      scrollRoot: `div#${upper}.${lower}`,
      detectionTruncated: false,
    }));

    const report = await verifyFlow(
      {
        buildUrl: buildFlowUrl,
        referenceUrl: referenceFlowUrl,
        steps: [
          { action: "type", selector: `#f[data-token="${lower}"]`, text: secret },
          { action: "click", selector: `.row-${upper}` },
        ],
      },
      { ...deps, scrollRootFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.buildUrl).toBe("https://build.example/[redacted]?q=[redacted]");
    expect(report.referenceUrl).toBe("https://reference.example/[redacted]?q=[redacted]");
    expect(report.steps[0].action).toBe(
      `type #f[data-token="[redacted]"] [redacted, ${secret.length} chars]`,
    );
    expect(report.steps[1].action).toBe("click .row-[redacted]");
    expect(report.steps[0].build.path).toBe("/search/[redacted]");
    expect(report.steps[0].reference.path).toBe("/search/[redacted]");
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[1].build.error).toContain("[redacted]");
    const serialized = JSON.stringify(report);
    for (const leaked of [secret, upper, lower, "a%252"]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("scrubs percent-encoded unreserved characters from URLs, paths, errors, selectors and scroll roots", async () => {
    const lower = "%61%62%63";
    const upper = "%61%62%7A";
    const lowerLetter = "%61%62%7a";
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: lower, className: upper, scrollHeight: 2000, clientHeight: 500 },
    });
    buildDom.location.pathname = `/search/${lower}/${lowerLetter}`;
    const referenceDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: upper, className: lower, scrollHeight: 2000, clientHeight: 500 },
    });
    referenceDom.location.pathname = `/search/${upper}/${lowerLetter}`;
    const buildPage = makeScrollPage(
      `https://build.example/${lower}/${upper}?q=${lower}`,
      buildDom,
    );
    const referencePage = makeScrollPage(
      `https://reference.example/${lower}?q=${lowerLetter}`,
      referenceDom,
    );
    const openFn = vi.fn(async (url: string) => ({
      page: url.startsWith("https://build.example") ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));
    const clickFn = vi.fn(async (page: any) => {
      if (page === buildPage) {
        throw new Error(
          `click failed at https://example.test/search/${lower}?q=${upper}#${lowerLetter}`,
        );
      }
    });

    const report = await verifyFlow(
      {
        buildUrl: `https://build.example/${lower}/${upper}?q=${lower}`,
        referenceUrl: `https://reference.example/${lower}?q=${lowerLetter}`,
        steps: [
          { action: "type", selector: "#q", text: "abc" },
          { action: "wait", ms: 5 },
          { action: "type", selector: "#q", text: "abz" },
          { action: "click", selector: `.row-${lower}.${upper}` },
        ],
      },
      { openFn, clickFn, typeFn: vi.fn(async () => {}) },
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.buildUrl).toBe("https://build.example/[redacted]/[redacted]?q=[redacted]");
    expect(report.referenceUrl).toBe("https://reference.example/[redacted]?q=[redacted]");
    expect(report.steps[0].build.path).toBe("/search/[redacted]/[redacted]");
    expect(report.steps[0].reference.path).toBe("/search/[redacted]/[redacted]");
    expect(report.steps[0].build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[0].reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.build.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.scroll?.reference.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(report.steps[3].action).toBe("click .row-[redacted].[redacted]");
    expect(report.steps[3].build.error).toContain("click failed");
    expect(report.steps[3].build.error).toContain("[redacted]");
    const serialized = JSON.stringify(report);
    for (const leaked of [lower, upper, lowerLetter]) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it("scrubs typed secrets from returned build and reference URLs", async () => {
    const secret = "my secret token";
    const encoded = encodeURIComponent(secret);
    const buildWithSecret = `https://build.example/search/${encoded}?q=${encoded}`;
    const referenceWithSecret = `https://reference.example/?q=${encoded}#${encoded}`;
    const deps = scriptedStates({
      [buildWithSecret]: [state(), state()],
      [referenceWithSecret]: [state(), state()],
    });

    const report = await verifyFlow(
      {
        buildUrl: buildWithSecret,
        referenceUrl: referenceWithSecret,
        steps: [{ action: "type", selector: "#q", text: secret }],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.buildUrl).toBe("https://build.example/search/[redacted]?q=[redacted]");
    expect(report.referenceUrl).toBe("https://reference.example/?q=[redacted]#[redacted]");
    expect(JSON.stringify(report)).not.toContain(encoded);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("does not leak a typed secret through the type label when redaction markers collide", async () => {
    const deps = scriptedStates({
      [buildUrl]: Array.from({ length: 3 }, () => state()),
      [referenceUrl]: Array.from({ length: 3 }, () => state()),
    });

    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "type", selector: "#a", text: "[" },
          { action: "type", selector: "#a", text: "hidden" },
        ],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);

    expect(report.steps[0].action).toBe("type #a [redacted, 1 chars]");
    expect(report.steps[1].action).toBe("type #a [redacted, 6 chars]");
    expect(report.steps.every((step) => !step.action.includes("hidden"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain("hidden");
  });

  it("does not synthesize typed secrets across removed or replaced text", async () => {
    const emptyMarkerSecrets = ["[", "#", "X", "qsynth9"];
    const deps = scriptedStates({
      [buildUrl]: Array.from({ length: 5 }, () => state({ path: "/qXsynth9" })),
      [referenceUrl]: Array.from({ length: 5 }, () => state({ path: "/qXsynth9" })),
    });
    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: emptyMarkerSecrets.map((text) => ({
          action: "type" as const,
          selector: "#q",
          text,
        })),
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);
    expect(report.steps[0].build.path).toBe("/");
    expect(report.steps[0].reference.path).toBe("/");
    expect(JSON.stringify(report)).not.toContain("qsynth9");

    const hashMarkerSecrets = ["[", "x", "a###b"];
    const hashDeps = scriptedStates({
      [buildUrl]: Array.from({ length: 4 }, () => state({ path: "/axb" })),
      [referenceUrl]: Array.from({ length: 4 }, () => state({ path: "/axb" })),
    });
    const hashReport = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: hashMarkerSecrets.map((text) => ({
          action: "type" as const,
          selector: "#q",
          text,
        })),
      },
      hashDeps,
    );
    if ("error" in hashReport) throw new Error(hashReport.error);
    expect(hashReport.steps[0].build.path).toBe("/###");
    expect(JSON.stringify(hashReport)).not.toContain("a###b");
  });

  it("scrubs long boundary-synthesized secrets completely with an empty marker", async () => {
    const long = "a".repeat(250) + "b".repeat(250);
    const deps = scriptedStates({
      [buildUrl]: Array.from({ length: 4 }, () => state()),
      [referenceUrl]: Array.from({ length: 4 }, () => state()),
    });
    deps.typeFn.mockImplementation(async () => {
      throw new Error(`leak: ${long}`);
    });
    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: ["[", "#", "ab"].map((text) => ({
          action: "type" as const,
          selector: "#q",
          text,
        })),
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);
    for (const step of report.steps) {
      expect(step.build.error).toBe("leak: ");
      expect(step.reference.error).toBe("leak: ");
    }
  });

  it("keeps enum scrollMode values intact when they match a typed secret", async () => {
    const states = [
      state({ scrollMode: "document" }),
      state({ scrollMode: "document" }),
      state({ scrollMode: "element", scrollRoot: "div#pane" }),
    ];
    const deps = scriptedStates({
      [buildUrl]: states.map((s) => ({ ...s })),
      [referenceUrl]: states.map((s) => ({ ...s })),
    });
    const report = await verifyFlow(
      {
        buildUrl,
        referenceUrl,
        steps: [
          { action: "type", selector: "#q", text: "document" },
          { action: "type", selector: "#q", text: "element" },
        ],
      },
      deps,
    );
    if ("error" in report) throw new Error(report.error);
    expect(report.steps[0].build.scrollMode).toBe("document");
    expect(report.steps[0].reference.scrollMode).toBe("document");
    expect(report.steps[1].build.scrollMode).toBe("element");
    expect(report.steps[1].reference.scrollMode).toBe("element");
  });

  it("marks no-op scroll steps unknown instead of same", async () => {
    const deps = scriptedStates({
      [buildUrl]: [state({ scrollY: 0 }), state({ scrollY: 0 })],
      [referenceUrl]: [state({ scrollY: 0 }), state({ scrollY: 0 })],
    });
    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 500 }] },
      deps,
    );
    if ("error" in report) throw new Error(report.error);
    expect(report.steps[0].status).toBe("unknown");
    expect(report.steps[0].build.error).toContain("did not move the build scroll position");
    expect(report.steps[0].reference.error).toContain(
      "did not move the reference scroll position",
    );
    expect(report.steps[0].differences).toEqual([]);
    expect(report.evidenceCoverage.status).toBe("unknown");
  });

  it("detects a body scroll root when html is overflow:hidden and reads/scolls body", async () => {
    const buildDom = makeFakeDom({
      docHeight: 3000,
      documentOverflow: "hidden",
      bodyScroller: {
        id: "app-body",
        className: "shell",
        scrollHeight: 3000,
        clientHeight: 500,
      },
    });
    const referenceDom = makeFakeDom({
      docHeight: 3000,
      documentOverflow: "hidden",
      bodyScroller: {
        id: "app-body",
        className: "shell",
        scrollHeight: 3000,
        clientHeight: 500,
      },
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

    expect(buildDom.body.scrollTop).toBe(700);
    expect(referenceDom.body.scrollTop).toBe(700);
    expect(buildDom.window.scrollY).toBe(0);
    expect(report.scroll).toEqual({
      build: { scrollMode: "element", scrollRoot: "body#app-body.shell", detectionTruncated: false },
      reference: {
        scrollMode: "element",
        scrollRoot: "body#app-body.shell",
        detectionTruncated: false,
      },
    });
    expect(report.steps[0].status).toBe("same");
    expect(report.steps[0].build).toMatchObject({
      scrollY: 700,
      scrollMode: "element",
      scrollRoot: "body#app-body.shell",
    });
    expect(buildDom.marked()).toEqual([]);
    expect(referenceDom.marked()).toEqual([]);
  });

  it("prefers an inner scroller over a short document footer in hybrid layouts", async () => {
    const buildDom = makeFakeDom({
      docHeight: 700,
      scroller: { id: "main", className: "content", scrollHeight: 3000, clientHeight: 500 },
    });
    const referenceDom = makeFakeDom({
      docHeight: 700,
      scroller: { id: "main", className: "content", scrollHeight: 3000, clientHeight: 500 },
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
    expect(report.scroll).toEqual({
      build: { scrollMode: "element", scrollRoot: "div#main.content", detectionTruncated: false },
      reference: {
        scrollMode: "element",
        scrollRoot: "div#main.content",
        detectionTruncated: false,
      },
    });
    expect(report.steps[0].status).toBe("same");
    expect(buildDom.marked()).toEqual([]);
    expect(referenceDom.marked()).toEqual([]);
  });

  it("keeps document scrolling when an inner scroller has less range than the document", async () => {
    const buildDom = makeFakeDom({
      docHeight: 5000,
      scroller: { id: "side", scrollHeight: 2000, clientHeight: 500 },
    });
    const referenceDom = makeFakeDom({
      docHeight: 5000,
      scroller: { id: "side", scrollHeight: 2000, clientHeight: 500 },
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

    expect(buildDom.window.scrollY).toBe(700);
    expect(buildDom.scroller!.scrollTop).toBe(0);
    expect(report.scroll.build).toEqual({ scrollMode: "document", detectionTruncated: false });
    expect(report.steps[0].status).toBe("same");
  });

  it("restores scroll-behavior in finally even when the inner scrollTo throws", async () => {
    const buildDom = makeFakeDom({
      docHeight: 500,
      scroller: {
        id: "bad",
        scrollHeight: 2000,
        clientHeight: 500,
        scrollToThrows: true,
      },
    });
    const referenceDom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "ok", scrollHeight: 2000, clientHeight: 500 },
    });
    buildDom.scroller!.style.props.set("scroll-behavior", "smooth");
    const buildPage = makeScrollPage(buildUrl, buildDom);
    const referencePage = makeScrollPage(referenceUrl, referenceDom);
    const openFn = vi.fn(async (url: string) => ({
      page: url === buildUrl ? buildPage : referencePage,
      close: vi.fn(async () => {}),
    }));

    const report = await verifyFlow(
      { buildUrl, referenceUrl, steps: [{ action: "scroll", y: 600 }] },
      { openFn },
    );
    if ("error" in report) throw new Error(report.error);

    expect(buildDom.scroller!.style.props.get("scroll-behavior")).toBe("smooth");
    expect(referenceDom.scroller!.style.props.has("scroll-behavior")).toBe(false);
    expect(buildDom.marked()).toEqual([]);
    expect(referenceDom.marked()).toEqual([]);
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

  it("hashes up to 4000 body nodes fully with skeletonTruncated false", () => {
    for (const nodes of [401, 1226, MAX_SKELETON_ELEMENTS]) {
      const result = stateFromRaw(rawState(nodes));
      expect(result.skeletonTruncated).toBe(false);
      expect(result.elementCount).toBe(nodes);
      expect(result.skeletonHash).toBe(skeletonHash(rawState(nodes).skeleton));
    }
  });

  it("truncates and flags skeletons past the 4000-node cap", () => {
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

  it("redacts credential scrollRoot URLs before capping the label", () => {
    const base = rawState(2);
    const secretUrl =
      "https://s3cr3t" + "u".repeat(150) + "@host.test/path?token=abc123#frag";
    const result = stateFromRaw({
      ...base,
      scrollMode: "element",
      scrollRoot: secretUrl,
    });
    expect(result.scrollRoot).toBeDefined();
    expect(result.scrollRoot!.length).toBeLessThanOrEqual(MAX_SCROLL_ROOT_LABEL);
    expect(result.scrollRoot).toContain("https://host.test/path");
    expect(result.scrollRoot).not.toContain("s3cr3t");
    expect(result.scrollRoot).not.toContain("token");
    expect(result.scrollRoot).not.toContain("abc123");
    expect(result.scrollRoot).not.toContain("frag");
  });

  it("redacts query strings and hashes from raw state paths", () => {
    const base = rawState(2);
    expect(stateFromRaw({ ...base, path: "/search?q=hunter2#frag" }).path).toBe("/search");
    expect(
      stateFromRaw({
        ...base,
        path: "https://user:pass@example.test/x?token=abc#frag",
      }).path,
    ).toBe("https://example.test/x");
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
  it("passes the 4000-node cap into the page and scopes the scan to document.body", async () => {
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
      expect(result.path).toBe("/flow");
    } finally {
      g.document = saved.document;
      g.window = saved.window;
      g.location = saved.location;
    }
  });

  it("marks readPageState incomplete when element mode's marked scroller is missing", async () => {
    const dom = makeFakeDom({
      docHeight: 500,
      scroller: { id: "scroller", className: "page", scrollHeight: 2000, clientHeight: 500 },
    });
    dom.window.scrollY = 321;
    const page = makeScrollPage("/flow?x=1", dom);
    const result = await readPageState(page, {
      scrollMode: "element",
      scrollRoot: "div#scroller.page",
      detectionTruncated: false,
    });
    expect(result.complete).toBe(false);
    expect(result.error).toContain("scroll root disappeared");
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

  it("scrubs credential URLs in scroll-root id/label before slicing", async () => {
    const secretId =
      "https://s3cr3t" + "u".repeat(90) + "@host.test/path?token=abc123#frag";
    const dom = makeFakeDom({
      docHeight: 500,
      scroller: { id: secretId, className: "pane", scrollHeight: 2000, clientHeight: 500 },
    });
    const page = makeScrollPage("/flow", dom);
    const raw = await page.evaluate(SCROLL_ROOT_SNIPPET, {
      scanLimit: MAX_SCROLL_ROOT_SCAN,
    });
    expect(raw.mode).toBe("element");
    expect(raw.scrollRoot).toContain("host.test/path");
    expect(raw.scrollRoot).not.toContain("s3cr3t");
    expect(raw.scrollRoot).not.toContain("token");
    expect(raw.scrollRoot).not.toContain("abc123");
    expect(raw.scrollRoot).not.toContain("frag");
    expect(raw.scrollRoot.length).toBeLessThanOrEqual(MAX_SCROLL_ROOT_LABEL);

    const info = await detectScrollRoot(page);
    expect(info.scrollMode).toBe("element");
    expect(info.scrollRoot).toContain("host.test/path");
    expect(info.scrollRoot).not.toContain("s3cr3t");
    expect(info.scrollRoot).not.toContain("token");
  });

  it("converges secret scrubbing in the in-page scroll-root snippet on long boundary strings", async () => {
    const long = "a".repeat(250) + "b".repeat(250);
    const dom = makeFakeDom({
      docHeight: 500,
      scroller: { id: long, className: "pane", scrollHeight: 2000, clientHeight: 500 },
    });
    const page = makeScrollPage("/flow", dom);
    const info = await detectScrollRoot(page, [long], "");
    expect(info.scrollMode).toBe("element");
    expect(info.scrollRoot).toBe("div#.pane");
    expect(info.scrollRoot).not.toContain(long.slice(0, 60));
  });

  it("scrubs plus-encoded and over-encoded chars in the in-page scroll-root snippet", async () => {
    const dom = makeFakeDom({
      docHeight: 500,
      scroller: {
        id: "my+secret+token",
        className: "%61%62%63",
        scrollHeight: 2000,
        clientHeight: 500,
      },
    });
    const basePage = makeScrollPage("/flow", dom);
    let capturedArg: any = null;
    let capturedRaw: any = null;
    const page = {
      url: basePage.url,
      waitForTimeout: basePage.waitForTimeout,
      evaluate: vi.fn(async (fn: any, arg?: any) => {
        const result = await basePage.evaluate(fn, arg);
        if (fn === SCROLL_ROOT_SNIPPET) {
          capturedArg = arg;
          capturedRaw = result;
        }
        return result;
      }),
    };

    const info = await detectScrollRoot(page, ["my secret token", "abc"]);
    expect(info.scrollMode).toBe("element");
    expect(info.scrollRoot).toBe("div#[redacted].[redacted]");
    expect(capturedArg?.scrubPattern).toBeUndefined();
    expect(capturedArg?.scrubMarker).toBeUndefined();
    expect(JSON.stringify(capturedArg)).not.toContain("secret");
    expect(capturedRaw?.scrollRootFull).toBeDefined();
  });

  it("scrubs double-encoded secrets in the in-page scroll-root snippet", async () => {
    const secret = "my secret/token";
    const cases = [
      { id: "my%2520secret%252Ftoken", className: "my%2Bsecret%252Ftoken" },
      { id: "my%2520secret%252ftoken", className: "my%2520secret%252Ftoken" },
    ];
    for (const variant of cases) {
      const dom = makeFakeDom({
        docHeight: 500,
        scroller: {
          id: variant.id,
          className: variant.className,
          scrollHeight: 2000,
          clientHeight: 500,
        },
      });
      const basePage = makeScrollPage("/flow", dom);
      let capturedArg: any = null;
      let capturedRaw: any = null;
      const page = {
        url: basePage.url,
        waitForTimeout: basePage.waitForTimeout,
        evaluate: vi.fn(async (fn: any, arg?: any) => {
          const result = await basePage.evaluate(fn, arg);
          if (fn === SCROLL_ROOT_SNIPPET) {
            capturedArg = arg;
            capturedRaw = result;
          }
          return result;
        }),
      };

      const info = await detectScrollRoot(page, [secret]);
      expect(info.scrollMode).toBe("element");
      expect(info.scrollRoot).toBe("div#[redacted].[redacted]");
      expect(capturedArg?.scrubPattern).toBeUndefined();
      expect(capturedArg?.scrubMarker).toBeUndefined();
      expect(JSON.stringify(capturedArg)).not.toContain("secret");
      expect(capturedRaw?.scrollRootFull).toBeDefined();
    }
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
