import { describe, expect, it } from "vitest";
import {
  captureObservedMotion,
  OBSERVED_MOTION_BASE_LIMITATION,
  OBSERVED_MOTION_CLEANUP_SNIPPET,
  OBSERVED_MOTION_INIT_SNIPPET,
  OBSERVED_MOTION_ROOT_SNIPPET,
  OBSERVED_MOTION_STEP_SNIPPET,
  OBSERVED_PROPS,
  reduceObservedMotion,
  type ObservedMotionRawCandidate,
  type ObservedMotionRawCapture,
} from "../src/observed-motion.js";
import {
  ACQUISITION_HEIGHT,
  captureScrollCensus,
  SCROLL_CENSUS_SNIPPET,
  type ScrollScan,
} from "../src/census.js";
import { SCROLL_TO_SNIPPET } from "../src/page-probe.js";

const candidate = (
  selector: string,
  tag: string,
  styles: Record<string, string>,
): ObservedMotionRawCandidate => ({ selector, tag, styles });

const rawCapture = (
  ys: number[],
  rowsByStep: Record<number, { index: number; props: Record<string, string> }[]>,
  candidates: ObservedMotionRawCandidate[],
  extra: Partial<ObservedMotionRawCapture> = {},
): ObservedMotionRawCapture => ({
  scrollMode: "document",
  maxScrollPx: ys.length > 0 ? ys[ys.length - 1]! : 0,
  steps: ys.length,
  candidates,
  stepSamples: ys.map((y, i) => ({ y, rows: rowsByStep[i] ?? [] })),
  ...extra,
});

describe("reduceObservedMotion", () => {
  it("builds a scrub track with compressed keyframes, changed props only, and range bounds", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300, 400, 500, 600],
        {
          2: [{ index: 0, props: { opacity: "0.25", transform: "translateY(30px)" } }],
          3: [{ index: 0, props: { opacity: "0.5", transform: "translateY(20px)" } }],
          4: [{ index: 0, props: { opacity: "0.75", transform: "translateY(10px)" } }],
          5: [{ index: 0, props: { opacity: "1", transform: "translateY(0px)" } }],
        },
        [
          candidate("main>section>div.card>h2", "h2", {
            transform: "translateY(40px)",
            opacity: "0",
          }),
        ],
      ),
    );
    expect(result.scrollMode).toBe("document");
    expect(result.scrollRoot).toBeUndefined();
    expect(result.maxScrollPx).toBe(600);
    expect(result.steps).toBe(7);
    expect(result.candidateCount).toBe(1);
    expect(result.changedCount).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.limitations).toContain(OBSERVED_MOTION_BASE_LIMITATION);
    expect(result.tracks).toHaveLength(1);
    const track = result.tracks[0]!;
    expect(track.source).toBe("observed");
    expect(track.selector).toBe("main>section>div.card>h2");
    expect(track.tag).toBe("h2");
    expect(track.props).toEqual(["transform", "opacity"]);
    expect(track.startPx).toBe(200);
    // Last change at sample 5 (y=500); sample 6 is unchanged, so the range
    // ends at the last observed change rather than the end of the sweep.
    expect(track.endPx).toBe(500);
    expect(track.scrub).toBe(true);
    expect(track.pin).toBe(false);
    expect(track.keyframes.length).toBeGreaterThanOrEqual(2);
    expect(track.keyframes.length).toBeLessThanOrEqual(6);
    expect(track.keyframes[0]).toEqual({
      progress: 0,
      styles: { transform: "translateY(40px)", opacity: "0" },
    });
    expect(track.keyframes[track.keyframes.length - 1]).toEqual({
      progress: 1,
      styles: { transform: "translateY(0px)", opacity: "1" },
    });
    for (let i = 1; i < track.keyframes.length; i++) {
      expect(track.keyframes[i]!.progress).toBeGreaterThan(track.keyframes[i - 1]!.progress);
      for (const key of Object.keys(track.keyframes[i]!.styles)) {
        expect(track.props).toContain(key);
      }
    }
  });

  it("extends endPx to maxScrollPx when changes continue through the final sample", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300],
        {
          1: [{ index: 0, props: { transform: "translateY(20px)" } }],
          2: [{ index: 0, props: { transform: "translateY(10px)" } }],
          3: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [candidate("#hero", "div", { transform: "translateY(30px)" })],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.startPx).toBe(100);
    expect(track.endPx).toBe(300);
    expect(track.scrub).toBe(true);
    expect(track.keyframes.length).toBe(4);
  });

  it("marks a single discrete enter/step reveal as scrub=false with initial and final keyframes", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300, 400],
        {
          2: [{ index: 0, props: { transform: "translateY(0px)", opacity: "1" } }],
        },
        [
          candidate("section>div.reveal", "div", {
            transform: "translateY(40px)",
            opacity: "0",
          }),
        ],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.scrub).toBe(false);
    expect(track.startPx).toBe(200);
    expect(track.endPx).toBe(200);
    expect(track.keyframes).toEqual([
      { progress: 0, styles: { transform: "translateY(40px)", opacity: "0" } },
      { progress: 1, styles: { transform: "translateY(0px)", opacity: "1" } },
    ]);
  });

  it("merges multiple props changed at different samples and carries prior values", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300],
        {
          1: [{ index: 0, props: { opacity: "0.5" } }],
          2: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [
          candidate("#block", "div", {
            transform: "translateY(40px)",
            opacity: "0",
          }),
        ],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.props).toEqual(["transform", "opacity"]);
    expect(track.startPx).toBe(100);
    expect(track.endPx).toBe(200);
    expect(track.scrub).toBe(true);
    expect(track.keyframes).toEqual([
      { progress: 0, styles: { transform: "translateY(40px)", opacity: "0" } },
      { progress: 0.5, styles: { transform: "translateY(40px)", opacity: "0.5" } },
      { progress: 1, styles: { transform: "translateY(0px)", opacity: "0.5" } },
    ]);
  });

  it("detects stagger groups (>=3 same-props tracks in a similar range) and shared-range groups", () => {
    const ys = [0, 1900, 1950, 2000, 2050, 2100, 3900, 3950, 4000, 4050, 4100, 5000];
    const rows: Record<number, { index: number; props: Record<string, string> }[]> = {};
    const staggerIdx = [0, 1, 2, 3];
    const startSamples = [1, 2, 3, 4];
    const endSamples = [6, 7, 8, 9];
    const staggerStyle = { transform: "translateY(0px)" };
    for (let i = 0; i < staggerIdx.length; i++) {
      const idx = staggerIdx[i]!;
      const ss = startSamples[i]!;
      const es = endSamples[i]!;
      (rows[ss] ??= []).push({ index: idx, props: { transform: "translateY(20px)" } });
      (rows[es] ??= []).push({ index: idx, props: staggerStyle });
    }
    // Three unassigned tracks with different props signatures sharing a range.
    (rows[1] ??= []).push({ index: 4, props: { opacity: "0.5" } });
    (rows[6] ??= []).push({ index: 4, props: { opacity: "1" } });
    (rows[2] ??= []).push({ index: 5, props: { color: "rgb(1, 2, 3)" } });
    (rows[7] ??= []).push({ index: 5, props: { color: "rgb(4, 5, 6)" } });
    (rows[3] ??= []).push({ index: 6, props: { filter: "blur(2px)" } });
    (rows[8] ??= []).push({ index: 6, props: { filter: "blur(0px)" } });
    const styles = {
      transform: "translateY(40px)",
      opacity: "0",
      color: "rgb(0, 0, 0)",
      filter: "blur(4px)",
    };
    const result = reduceObservedMotion(
      rawCapture(
        ys,
        rows,
        [
          candidate("#a", "div", styles),
          candidate("#b", "div", styles),
          candidate("#c", "div", styles),
          candidate("#d", "div", styles),
          candidate("#e", "div", styles),
          candidate("#f", "div", styles),
          candidate("#g", "div", styles),
        ],
        { maxScrollPx: 10000 },
      ),
    );
    expect(result.tracks).toHaveLength(7);
    expect(result.groups).toHaveLength(2);
    const stagger = result.groups.find((g) => g.kind === "stagger")!;
    expect(stagger.id).toBe("stagger-1");
    expect(stagger.selectors).toEqual(["#a", "#b", "#c", "#d"]);
    expect(stagger.startPx).toBe(1900);
    expect(stagger.endPx).toBe(4050);
    for (const track of result.tracks.slice(0, 4)) {
      expect(track.staggerGroup).toBe("stagger-1");
    }
    const shared = result.groups.find((g) => g.kind === "shared-range")!;
    expect(shared.id).toBe("shared-1");
    expect(shared.selectors).toEqual(["#e", "#f", "#g"]);
    for (const track of result.tracks.slice(4)) {
      expect(track.staggerGroup).toBeUndefined();
    }
  });

  it("does not group fewer than three tracks", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        {
          1: [
            { index: 0, props: { transform: "translateY(0px)" } },
            { index: 1, props: { transform: "translateY(0px)" } },
          ],
        },
        [
          candidate("#a", "div", { transform: "translateY(10px)" }),
          candidate("#b", "div", { transform: "translateY(10px)" }),
        ],
      ),
    );
    expect(result.tracks).toHaveLength(2);
    expect(result.groups).toEqual([]);
  });

  it("caps tracks/changedCount, clips values, selectors and tags, and flags truncation", () => {
    const candidates: ObservedMotionRawCandidate[] = [];
    const rows: { index: number; props: Record<string, string> }[] = [];
    const longValue = "x".repeat(200);
    for (let i = 0; i < 65; i++) {
      candidates.push({
        selector: i === 0 ? "a".repeat(250) : "#n" + i,
        tag: i === 0 ? "DIV".repeat(20) : "div",
        styles: { transform: "none" },
      });
      rows.push({
        index: i,
        props: {
          transform: i === 0 ? longValue : "translateY(0px)",
          // Unwatched props are ignored.
          "font-size": "12px",
        } as Record<string, string>,
      });
    }
    const result = reduceObservedMotion(rawCapture([0, 1000], { 1: rows }, candidates));
    expect(result.changedCount).toBe(65);
    expect(result.tracks).toHaveLength(60);
    expect(result.truncated).toBe(true);
    expect(result.limitations.some((l) => l.includes("capped at 60"))).toBe(true);
    expect(result.tracks[0]!.selector).toHaveLength(200);
    expect(result.tracks[0]!.tag).toHaveLength(40);
    expect(result.tracks[0]!.keyframes[1]!.styles.transform).toHaveLength(120);
    expect(result.tracks[0]!.props).toEqual(["transform"]);
  });

  it("compresses long scrub keyframe sequences to <=6 monotonic progress frames", () => {
    const ys = Array.from({ length: 15 }, (_, i) => i * 100);
    const rows: Record<number, { index: number; props: Record<string, string> }[]> = {};
    for (let i = 1; i < 15; i++) {
      rows[i] = [{ index: 0, props: { transform: "translateY(" + (150 - i * 10) + "px)" } }];
    }
    const result = reduceObservedMotion(
      rawCapture(
        ys,
        rows,
        [candidate("#long", "div", { transform: "translateY(150px)" })],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.scrub).toBe(true);
    expect(track.keyframes.length).toBeLessThanOrEqual(6);
    expect(track.keyframes[0]!.progress).toBe(0);
    expect(track.keyframes[track.keyframes.length - 1]!.progress).toBe(1);
    expect(track.keyframes[track.keyframes.length - 1]!.styles.transform).toBe("translateY(10px)");
    for (let i = 1; i < track.keyframes.length; i++) {
      expect(track.keyframes[i]!.progress).toBeGreaterThan(track.keyframes[i - 1]!.progress);
    }
    expect(result.limitations.some((l) => l.includes("compressed"))).toBe(true);
  });

  it("returns an empty observed block for no-scroll pages and malformed input without throwing", () => {
    const empty = reduceObservedMotion({
      scrollMode: "document",
      maxScrollPx: 0,
      steps: 0,
      candidates: [],
      stepSamples: [],
      note: "page does not scroll (max scroll 0px); no observed motion sampled",
    });
    expect(empty.tracks).toEqual([]);
    expect(empty.groups).toEqual([]);
    expect(empty.steps).toBe(0);
    expect(empty.candidateCount).toBe(0);
    expect(empty.changedCount).toBe(0);
    expect(empty.truncated).toBe(false);
    expect(empty.note).toContain("does not scroll");
    expect(empty.limitations).toContain(OBSERVED_MOTION_BASE_LIMITATION);
    expect(empty.scrollRoot).toBeUndefined();
    const malformed = reduceObservedMotion({} as any);
    expect(malformed.tracks).toEqual([]);
    expect(malformed.steps).toBe(0);
    expect(malformed.maxScrollPx).toBe(0);
  });

  it("keeps element scrollRoot only in element mode and orders tracks by DOM candidate order", () => {
    const element = reduceObservedMotion(
      rawCapture(
        [0, 500, 1000],
        {
          1: [
            { index: 1, props: { color: "rgb(1,1,1)" } },
            { index: 0, props: { transform: "translateX(0px)" } },
          ],
        },
        [
          candidate("#first", "div", { transform: "translateX(20px)" }),
          candidate("#second", "div", { color: "rgb(0,0,0)" }),
        ],
        { scrollMode: "element", scrollRoot: "div#scroller.page" },
      ),
    );
    expect(element.scrollMode).toBe("element");
    expect(element.scrollRoot).toBe("div#scroller.page");
    expect(element.tracks.map((t) => t.selector)).toEqual(["#first", "#second"]);
    const doc = reduceObservedMotion(
      rawCapture([0, 100], {}, [candidate("#only", "div", {})], {
        scrollMode: "document",
        scrollRoot: "ignored-in-document-mode",
      }),
    );
    expect(doc.scrollRoot).toBeUndefined();
  });

  it("ignores malformed rows and out-of-range indices", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        {
          1: [
            { index: 99, props: { transform: "x" } },
            { index: -1, props: { transform: "x" } },
            { index: 0, props: { transform: null } },
          ] as any,
          2: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [candidate("#a", "div", { transform: "translateY(10px)" })],
      ),
    );
    expect(result.changedCount).toBe(1);
    expect(result.tracks[0]!.startPx).toBe(200);
  });
});

describe("observed-motion page snippets", () => {
  it("are serializable plain functions with no arrow syntax", () => {
    const snippets = [
      OBSERVED_MOTION_ROOT_SNIPPET,
      OBSERVED_MOTION_INIT_SNIPPET,
      OBSERVED_MOTION_STEP_SNIPPET,
      OBSERVED_MOTION_CLEANUP_SNIPPET,
    ];
    for (const snippet of snippets) {
      expect(typeof snippet).toBe("function");
      expect(String(snippet)).not.toContain("=>");
    }
    const root = String(OBSERVED_MOTION_ROOT_SNIPPET);
    expect(root).toContain("data-__probe_scrollroot");
    expect(root).toContain("maxScroll");
    const init = String(OBSERVED_MOTION_INIT_SNIPPET);
    expect(init).toContain("Object.defineProperty");
    expect(init).toContain("getComputedStyle");
    expect(init).toContain(".slice(0, 120)");
    const step = String(OBSERVED_MOTION_STEP_SNIPPET);
    expect(step).toContain("getComputedStyle");
    expect(step).toContain("maxRows");
    expect(step).toContain("sampler-state-missing");
    const cleanup = String(OBSERVED_MOTION_CLEANUP_SNIPPET);
    expect(cleanup).toContain("delete g[key]");
    expect(cleanup).toContain("removeAttribute");
  });

  const g = globalThis as any;

  function withEnv<T>(env: Record<string, unknown>, fn: () => T): T {
    const saved: Record<string, { v: unknown; had: boolean }> = {};
    for (const k of Object.keys(env)) {
      saved[k] = { v: g[k], had: k in g };
      if (env[k] === undefined) delete g[k];
      else g[k] = env[k];
    }
    try {
      return fn();
    } finally {
      for (const k of Object.keys(saved)) {
        if (saved[k]!.had) g[k] = saved[k]!.v;
        else delete g[k];
      }
    }
  }

  function fakeElement(
    tag: string,
    opts: { id?: string; classes?: string[]; styles?: Record<string, string> } = {},
  ) {
    const el: any = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id ?? "",
      classList: opts.classes ?? [],
      parentElement: null,
      children: [] as any[],
      isConnected: true,
      attrs: new Map<string, string>(),
      styles: { ...(opts.styles ?? {}) },
      getClientRects() {
        return [{}];
      },
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      removeAttribute(k: string) {
        this.attrs.delete(k);
      },
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      },
      scrollHeight: 0,
      clientHeight: 0,
      scrollTop: 0,
    };
    return el;
  }

  it("init/step/cleanup use a non-writable page state and diff only changed props", () => {
    const root: any = fakeElement("body");
    const el1 = fakeElement("div", {
      id: "hero",
      styles: { transform: "translateY(40px)", opacity: "0" },
    });
    const el2 = fakeElement("div", {
      classes: ["card"],
      styles: { transform: "none", opacity: "1" },
    });
    root.children = [el1, el2];
    el1.parentElement = root;
    el2.parentElement = root;
    root.querySelectorAll = function (sel: string) {
      if (sel === "*") return [el1, el2];
      return [];
    };
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll(sel: string) {
        if (sel === "[data-__probe_scrollroot]") {
          const marked: any[] = [];
          if (root.getAttribute("data-__probe_scrollroot")) marked.push(root);
          if (el1.getAttribute("data-__probe_scrollroot")) marked.push(el1);
          return marked;
        }
        return [];
      },
      querySelector() {
        return null;
      },
    };
    const getComputedStyle = (el: any) => ({
      getPropertyValue(prop: string) {
        return el.styles[prop] ?? "";
      },
    });
    const key = "__test_observed_key";
    withEnv(
      { document: doc, getComputedStyle, scrollY: 0, pageYOffset: 0, CSS: undefined },
      () => {
        try {
          const init = OBSERVED_MOTION_INIT_SNIPPET({
            key,
            maxCandidates: 10,
            props: OBSERVED_PROPS.slice(),
            mode: "document",
          });
          expect(init.truncated).toBe(false);
          expect(init.candidates.map((c) => c.selector)).toEqual([
            "body>div#hero",
            "body>div.card:nth-of-type(2)",
          ]);
          const descriptor = Object.getOwnPropertyDescriptor(g, key);
          expect(descriptor?.writable).toBe(false);
          expect(descriptor?.configurable).toBe(true);

          el1.styles.transform = "translateY(20px)";
          el2.styles.opacity = "0.5";
          g.scrollY = 123;
          const step1 = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 });
          expect(step1.error).toBeUndefined();
          expect(step1.scrollY).toBe(123);
          expect(step1.rows).toEqual([
            { index: 0, props: { transform: "translateY(20px)" } },
            { index: 1, props: { opacity: "0.5" } },
          ]);
          expect(step1.truncated).toBe(false);

          // No style changes -> no rows, proving change-only payloads.
          const step2 = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 });
          expect(step2.rows).toEqual([]);

          // Row cap still updates page-side state and flags truncation.
          el1.styles.transform = "translateY(10px)";
          el2.styles.opacity = "0.25";
          const capped = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 1 });
          expect(capped.rows.length).toBe(1);
          expect(capped.truncated).toBe(true);

          // Element marker cleanup removes the scroll-root attribute.
          el1.setAttribute("data-__probe_scrollroot", "1");
          OBSERVED_MOTION_CLEANUP_SNIPPET({ key });
          expect(key in g).toBe(false);
          expect(el1.getAttribute("data-__probe_scrollroot")).toBeNull();
        } finally {
          try {
            delete g[key];
          } catch {}
        }
      },
    );
  });

  it("root snippet detects document, body-scroller and inner element scrollers", () => {
    const makeDoc = (opts: {
      htmlOverflow: string;
      bodyOverflow: string;
      htmlScrollHeight: number;
      bodyScrollHeight: number;
      bodyClientHeight: number;
      inner?: any[];
      vh?: number;
    }) => {
      const de: any = {
        ...fakeElement("html"),
        scrollHeight: opts.htmlScrollHeight,
        clientHeight: opts.vh ?? 1000,
        overflowY: opts.htmlOverflow,
      };
      const body: any = {
        ...fakeElement("body"),
        scrollHeight: opts.bodyScrollHeight,
        clientHeight: opts.bodyClientHeight,
        overflowY: opts.bodyOverflow,
      };
      body.getBoundingClientRect = () => ({ width: 1000, height: opts.vh ?? 1000, left: 0, top: 0 });
      const inner = opts.inner ?? [];
      const all = [body, ...inner];
      body.querySelectorAll = () => inner;
      return {
        documentElement: de,
        body,
        querySelectorAll(sel: string) {
          if (sel === "[data-__probe_scrollroot]") {
            return [de, body, ...inner].filter((el: any) =>
              el.getAttribute?.("data-__probe_scrollroot"),
            );
          }
          return all;
        },
        querySelector() {
          return null;
        },
      };
    };
    const stylesFor = (overflowY: string) => ({ overflowY, display: "block", visibility: "visible" });

    // Document scroller.
    const doc = makeDoc({
      htmlOverflow: "visible",
      bodyOverflow: "visible",
      htmlScrollHeight: 5000,
      bodyScrollHeight: 5000,
      bodyClientHeight: 1000,
    });
    withEnv(
      {
        document: doc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("document");
        expect(root.maxScroll).toBe(4000);
      },
    );

    // Body scroller (html clipped, body overflow auto).
    const bodyDoc = makeDoc({
      htmlOverflow: "hidden",
      bodyOverflow: "auto",
      htmlScrollHeight: 3000,
      bodyScrollHeight: 3000,
      bodyClientHeight: 800,
    });
    withEnv(
      {
        document: bodyDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("element");
        expect(root.scrollRoot).toBe("body");
        expect(root.maxScroll).toBe(2200);
        expect(bodyDoc.body.getAttribute("data-__probe_scrollroot")).toBe("1");
        OBSERVED_MOTION_CLEANUP_SNIPPET({ key: "" });
        expect(bodyDoc.body.getAttribute("data-__probe_scrollroot")).toBeNull();
      },
    );

    // Inner element scroller.
    const inner: any = fakeElement("div", { id: "scroller", classes: ["page"] });
    inner.scrollHeight = 3000;
    inner.clientHeight = 500;
    inner.overflowY = "auto";
    inner.getBoundingClientRect = () => ({ width: 800, height: 500, left: 0, top: 0 });
    const innerDoc = makeDoc({
      htmlOverflow: "visible",
      bodyOverflow: "visible",
      htmlScrollHeight: 1000,
      bodyScrollHeight: 1000,
      bodyClientHeight: 1000,
      inner: [inner],
    });
    withEnv(
      {
        document: innerDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("element");
        expect(root.scrollRoot).toBe("div#scroller.page");
        expect(root.maxScroll).toBe(2500);
        expect(inner.getAttribute("data-__probe_scrollroot")).toBe("1");
        OBSERVED_MOTION_CLEANUP_SNIPPET({ key: "" });
        expect(inner.getAttribute("data-__probe_scrollroot")).toBeNull();
      },
    );
  });
});

describe("captureObservedMotion", () => {
  const initCandidate = candidate("main>section>div.card>h2", "h2", {
    transform: "translateY(40px)",
    opacity: "0",
  });

  function fakeSamplerPage(opts: {
    root: any;
    rowsByY?: Record<number, { index: number; props: Record<string, string> }[]>;
    throwOnStep?: number;
    throwOnRoot?: boolean;
    throwOnInit?: boolean;
  }) {
    const calls: { kind: string; arg?: any; ms?: number }[] = [];
    const scrolled: number[] = [];
    let currentY = 0;
    let stepCount = 0;
    const page = {
      waitForTimeout: async (ms: number) => {
        calls.push({ kind: "wait", ms });
      },
      evaluate: async (fn: unknown, arg: any) => {
        if (fn === OBSERVED_MOTION_ROOT_SNIPPET) {
          calls.push({ kind: "root" });
          if (opts.throwOnRoot) throw new Error("root exploded");
          return opts.root;
        }
        if (fn === OBSERVED_MOTION_INIT_SNIPPET) {
          calls.push({ kind: "init", arg });
          if (opts.throwOnInit) throw new Error("init exploded");
          return { candidates: [initCandidate], truncated: false };
        }
        if (fn === SCROLL_TO_SNIPPET) {
          calls.push({ kind: "scroll", arg });
          scrolled.push(arg.y);
          currentY = arg.y;
          return arg.y;
        }
        if (fn === OBSERVED_MOTION_STEP_SNIPPET) {
          calls.push({ kind: "step", arg });
          stepCount++;
          if (opts.throwOnStep === stepCount) throw new Error("step exploded");
          return {
            scrollY: currentY,
            rows: (opts.rowsByY && opts.rowsByY[currentY]) || [],
            truncated: false,
          };
        }
        if (fn === OBSERVED_MOTION_CLEANUP_SNIPPET) {
          calls.push({ kind: "cleanup", arg });
          return undefined;
        }
        throw new Error("unexpected evaluate");
      },
    };
    return { page, calls, scrolled };
  }

  it("sweeps evenly across 0..maxScroll, passes a random key and cleans up in finally", async () => {
    const { page, calls, scrolled } = fakeSamplerPage({
      root: { mode: "document", scrollHeight: 5000, clientHeight: 1000, maxScroll: 4000 },
      rowsByY: {
        1000: [{ index: 0, props: { transform: "translateY(30px)", opacity: "0.25" } }],
        2000: [{ index: 0, props: { transform: "translateY(20px)", opacity: "0.5" } }],
        3000: [{ index: 0, props: { transform: "translateY(10px)", opacity: "0.75" } }],
      },
    });
    const observed = await captureObservedMotion(page, { steps: 5 });
    expect(scrolled).toEqual([0, 1000, 2000, 3000, 4000, 0]);
    const initCall = calls.find((c) => c.kind === "init")!;
    expect(initCall.arg.key).toMatch(/^__aww_observed_/);
    expect(initCall.arg.props).toEqual([...OBSERVED_PROPS]);
    expect(initCall.arg.maxCandidates).toBe(800);
    expect(initCall.arg.mode).toBe("document");
    const cleanupCall = calls.find((c) => c.kind === "cleanup")!;
    expect(cleanupCall.arg.key).toBe(initCall.arg.key);
    const scrollIdx = calls.map((c) => c.kind).lastIndexOf("scroll");
    const cleanupIdx = calls.map((c) => c.kind).indexOf("cleanup");
    expect(scrollIdx).toBeLessThan(cleanupIdx);
    expect(calls[calls.length - 1]!.kind).toBe("cleanup");
    expect(calls.filter((c) => c.kind === "step").length).toBe(5);
    expect(calls.some((c) => c.kind === "wait" && c.ms === 200)).toBe(true);
    expect(observed.scrollMode).toBe("document");
    expect(observed.steps).toBe(5);
    expect(observed.maxScrollPx).toBe(4000);
    expect(observed.candidateCount).toBe(1);
    expect(observed.changedCount).toBe(1);
    expect(observed.truncated).toBe(false);
    const track = observed.tracks[0]!;
    expect(track.selector).toBe("main>section>div.card>h2");
    expect(track.startPx).toBe(1000);
    expect(track.endPx).toBe(3000);
    expect(track.scrub).toBe(true);
    expect(track.props).toEqual(["transform", "opacity"]);
  });

  it("supports element scroll roots and discrete enter tracks", async () => {
    const { page, calls, scrolled } = fakeSamplerPage({
      root: { mode: "element", scrollRoot: "div#scroller.page", maxScroll: 2500 },
      rowsByY: {
        1250: [{ index: 0, props: { transform: "translateY(0px)", opacity: "1" } }],
      },
    });
    const observed = await captureObservedMotion(page, { steps: 5 });
    expect(scrolled).toEqual([0, 625, 1250, 1875, 2500, 0]);
    const initCall = calls.find((c) => c.kind === "init")!;
    expect(initCall.arg.mode).toBe("element");
    const scrollCalls = calls.filter((c) => c.kind === "scroll");
    expect(scrollCalls.every((c) => c.arg.mode === "element")).toBe(true);
    expect(observed.scrollMode).toBe("element");
    expect(observed.scrollRoot).toBe("div#scroller.page");
    expect(observed.tracks[0]!.scrub).toBe(false);
    expect(observed.tracks[0]!.startPx).toBe(1250);
    expect(calls.some((c) => c.kind === "cleanup")).toBe(true);
  });

  it("returns an empty observed block with note when the page does not scroll", async () => {
    const { page, calls, scrolled } = fakeSamplerPage({
      root: { mode: "document", maxScroll: 0 },
    });
    const observed = await captureObservedMotion(page, { steps: 5 });
    expect(observed.tracks).toEqual([]);
    expect(observed.groups).toEqual([]);
    expect(observed.steps).toBe(0);
    expect(observed.candidateCount).toBe(0);
    expect(observed.note).toContain("does not scroll");
    expect(observed.truncated).toBe(false);
    expect(calls.some((c) => c.kind === "init")).toBe(false);
    expect(scrolled).toEqual([0]);
    expect(calls.some((c) => c.kind === "cleanup")).toBe(true);

    const tiny = fakeSamplerPage({ root: { mode: "document", maxScroll: 10 } });
    const tinyObserved = await captureObservedMotion(tiny.page, { steps: 5 });
    expect(tinyObserved.tracks).toEqual([]);
    expect(tinyObserved.note).toContain("too small");
    expect(tiny.calls.some((c) => c.kind === "init")).toBe(false);
  });

  it("never throws on step/root failures and still restores scroll + cleanup", async () => {
    const failing = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      rowsByY: { 1000: [{ index: 0, props: { transform: "translateY(20px)" } }] },
      throwOnStep: 3,
    });
    const partial = await captureObservedMotion(failing.page, { steps: 5 });
    expect(partial.truncated).toBe(true);
    expect(partial.limitations.some((l) => l.includes("failed"))).toBe(true);
    expect(partial.tracks).toHaveLength(1);
    expect(partial.tracks[0]!.startPx).toBe(1000);
    expect(failing.scrolled[failing.scrolled.length - 1]).toBe(0);
    expect(failing.calls[failing.calls.length - 1]!.kind).toBe("cleanup");

    const rootFail = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      throwOnRoot: true,
    });
    const failed = await captureObservedMotion(rootFail.page, { steps: 5 });
    expect(failed.truncated).toBe(true);
    expect(failed.tracks).toEqual([]);
    expect(failed.limitations.some((l) => l.includes("root detection failed"))).toBe(true);
    expect(rootFail.calls.some((c) => c.kind === "cleanup")).toBe(true);

    const initFail = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      throwOnInit: true,
    });
    const failedInit = await captureObservedMotion(initFail.page, { steps: 5 });
    expect(failedInit.truncated).toBe(true);
    expect(failedInit.limitations.some((l) => l.includes("init failed"))).toBe(true);
    expect(initFail.calls.some((c) => c.kind === "cleanup")).toBe(true);
  });
});

describe("captureScrollCensus observedMotion integration", () => {
  const scan: ScrollScan = {
    anims: [],
    smilSelectors: [],
    nativeTimelines: [],
    gsapTriggers: [],
    gsapRegistryTotal: 0,
    startHeight: 5000,
    documentHeight: 5000,
  };
  const initCandidate = candidate("main>section>div.card>h2", "h2", {
    transform: "translateY(40px)",
    opacity: "0",
  });

  function censusHarness(opts: {
    observedRoot?: any;
    observedRootThrows?: boolean;
    rowsByY?: Record<number, { index: number; props: Record<string, string> }[]>;
  }) {
    const calls: string[] = [];
    const gotoCalls: string[] = [];
    const scrolled: number[] = [];
    const cleanupArgs: any[] = [];
    let currentY = 0;
    const fakePage = {
      addInitScript: async () => {},
      goto: async (url: string) => {
        calls.push("goto");
        gotoCalls.push(url);
      },
      waitForTimeout: async () => {},
      evaluate: async (fn: unknown, arg: any) => {
        const src = String(fn);
        if (fn === SCROLL_CENSUS_SNIPPET) {
          calls.push("census");
          return scan;
        }
        // preScroll passes an anonymous inner function to page.evaluate; route
        // it by a source marker (identity never matches).
        if (src.includes("const step = 450")) {
          calls.push("prescroll");
          return { scrollRoot: null, scrollHeight: 5000, clientHeight: 1000 };
        }
        if (fn === ACQUISITION_HEIGHT) {
          calls.push("height");
          return 5000;
        }
        if (fn === OBSERVED_MOTION_ROOT_SNIPPET) {
          calls.push("observed-root");
          if (opts.observedRootThrows) throw new Error("root fail");
          return opts.observedRoot ?? { mode: "document", maxScroll: 4000 };
        }
        if (fn === OBSERVED_MOTION_INIT_SNIPPET) {
          calls.push("observed-init");
          return { candidates: [initCandidate], truncated: false };
        }
        if (fn === SCROLL_TO_SNIPPET) {
          calls.push("observed-scroll");
          scrolled.push(arg.y);
          currentY = arg.y;
          return arg.y;
        }
        if (fn === OBSERVED_MOTION_STEP_SNIPPET) {
          calls.push("observed-step");
          return {
            scrollY: currentY,
            rows: (opts.rowsByY && opts.rowsByY[currentY]) || [],
            truncated: false,
          };
        }
        if (fn === OBSERVED_MOTION_CLEANUP_SNIPPET) {
          calls.push("observed-cleanup");
          cleanupArgs.push(arg);
          return undefined;
        }
        throw new Error("unexpected evaluate in census harness: " + String(fn).slice(0, 80));
      },
    };
    const loader = async () => ({
      chromium: {
        launch: async () => ({
          newPage: async () => fakePage,
          close: async () => {},
        }),
      },
    });
    return { loader, calls, gotoCalls, scrolled, cleanupArgs };
  }

  it("default (observedMotion off) keeps payloads unchanged and runs zero observed evaluates", async () => {
    const harness = censusHarness({});
    const result = await captureScrollCensus("https://example.com/page", {
      loader: harness.loader,
    });
    if ("error" in result) throw new Error(result.error);
    expect("observed" in result).toBe(false);
    expect(harness.gotoCalls).toEqual(["https://example.com/page"]);
    expect(harness.calls.filter((c) => c.startsWith("observed"))).toEqual([]);
    expect(harness.calls).toContain("census");
  });

  it("observedMotion=true attaches observed tracks and restores scroll + cleans up", async () => {
    const harness = censusHarness({
      rowsByY: {
        1000: [{ index: 0, props: { transform: "translateY(30px)", opacity: "0.25" } }],
        2000: [{ index: 0, props: { transform: "translateY(20px)", opacity: "0.5" } }],
        3000: [{ index: 0, props: { transform: "translateY(10px)", opacity: "0.75" } }],
      },
    });
    const result = await captureScrollCensus("https://example.com/page", {
      loader: harness.loader,
      observedMotion: true,
      observedMotionSteps: 5,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.observed).toBeDefined();
    expect(result.observed!.steps).toBe(5);
    expect(result.observed!.maxScrollPx).toBe(4000);
    expect(result.observed!.tracks).toHaveLength(1);
    expect(result.observed!.tracks[0]!.startPx).toBe(1000);
    expect(result.observed!.tracks[0]!.endPx).toBe(3000);
    expect(result.observed!.tracks[0]!.scrub).toBe(true);
    expect(harness.gotoCalls).toEqual(["https://example.com/page"]);
    expect(harness.scrolled).toEqual([0, 1000, 2000, 3000, 4000, 0]);
    expect(harness.cleanupArgs.length).toBe(1);
    expect(harness.cleanupArgs[0]!.key).toMatch(/^__aww_observed_/);
    expect(harness.calls[harness.calls.length - 1]).toBe("observed-cleanup");
    // Existing census payload fields remain intact.
    expect(result.acquisition).toBeDefined();
    expect(result.url).toBe("https://example.com/page");
  });

  it("observed failure still returns the census with a partial observed block", async () => {
    const harness = censusHarness({ observedRootThrows: true });
    const result = await captureScrollCensus("https://example.com/page", {
      loader: harness.loader,
      observedMotion: true,
      observedMotionSteps: 5,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.observed).toBeDefined();
    expect(result.observed!.truncated).toBe(true);
    expect(
      result.observed!.limitations.some((l) => l.includes("scroll root detection failed")),
    ).toBe(true);
    expect(result.observed!.tracks).toEqual([]);
    expect(harness.calls).toContain("observed-cleanup");
  });
});
