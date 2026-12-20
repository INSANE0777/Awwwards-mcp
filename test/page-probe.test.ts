import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CAPTURE_INSTALL_HINT } from "../src/capture.js";
import { DISMISS_OVERLAYS_SNIPPET as SHARED_DISMISS_OVERLAYS_SNIPPET } from "../src/overlays.js";
import {
  DUMP_COMPUTED_SNIPPET,
  HOVER_PREPARE_SNIPPET,
  HOVER_SNAPSHOT_SNIPPET,
  MEDIA_DOM_SNIPPET,
  PAGE_INFO_SNIPPET,
  SCROLL_ROOT_SNIPPET,
  SCROLL_SAMPLE_SNIPPET,
  SCROLL_SIZE_SNIPPET,
  SCROLL_TO_SNIPPET,
  STICKY_DISCOVER_SNIPPET,
  VALIDATE_SELECTORS_SNIPPET,
  dumpComputed,
  probePage,
} from "../src/page-probe.js";

interface FakeResponseConfig {
  url: string;
  status?: number;
  type?: string;
  headers?: Record<string, string>;
}

interface HoverTarget {
  rect: { x: number; y: number; width: number; height: number };
  before: Record<string, string>;
  after: Record<string, string>;
  visible?: boolean;
}

interface HarnessConfig {
  info?: any;
  invalidSelectors?: string[];
  matchCounts?: Record<string, number>;
  hoverTargets?: Record<string, HoverTarget>;
  occludedHoverTargets?: string[];
  hoverVerificationFailures?: string[];
  dismissQueue?: Array<{ dismissed: string[]; remaining?: boolean; attempted?: number }>;
  finalUrl?: string;
  responses?: FakeResponseConfig[];
  mediaElements?: any[];
  mediaTruncated?: boolean;
  scrollStyles?: Record<string, string>;
  dump?: (arg: any) => any;
  gotoError?: Error;
  evaluateError?: { probe: string; message: string };
  loaderError?: Error;
  innerScroll?: { label?: string; scrollHeight: number; clientHeight: number };
  stickyDiscovery?: { count?: number; truncated?: boolean };
  onScrollSample?: (ctx: {
    sampleIndex: number;
    scrollY: number;
    info: any;
    innerScroll?: { label?: string; scrollHeight: number; clientHeight: number };
  }) => void;
}

function makeHarness(config: HarnessConfig = {}) {
  const info =
    config.info ??
    {
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 2,
      scrollWidth: 1440,
      scrollHeight: 1800,
    };
  const state = {
    closed: false,
    launchOptions: undefined as any,
    pageOpts: undefined as any,
    gotoArgs: undefined as { url: string; options: any } | undefined,
    evaluateCalls: [] as Array<{ probe: string; arg: any }>,
    waits: [] as number[],
    moves: [] as Array<{ x: number; y: number }>,
    keyPresses: [] as string[],
    dismissCalls: 0,
    infoCalls: 0,
    mediaCalls: 0,
    scrollY: 0,
    scrollToCalls: [] as number[],
    windowScrollToCalls: [] as number[],
    elementScrollToCalls: [] as number[],
    scrollRootCalls: 0,
    scrollSizeCalls: 0,
    stickyDiscoverCalls: 0,
    scrollSampleCalls: 0,
    responseListeners: [] as any[],
    responseOffCalls: 0,
    dumpArg: undefined as any,
  };

  function activeScrollState(): {
    mode: "document" | "element";
    label?: string;
    scrollHeight: number;
    clientHeight: number;
    maxScroll: number;
  } {
    if (config.innerScroll) {
      const sh = Number(config.innerScroll.scrollHeight) || 0;
      const ch = Number(config.innerScroll.clientHeight) || 0;
      return {
        mode: "element",
        label: config.innerScroll.label ?? "div#scroller",
        scrollHeight: sh,
        clientHeight: ch,
        maxScroll: Math.max(0, sh - ch),
      };
    }
    const sh = Number(info.scrollHeight) || 0;
    const ch = Number(info.viewport?.height) || 0;
    return {
      mode: "document",
      scrollHeight: sh,
      clientHeight: ch,
      maxScroll: Math.max(0, sh - ch),
    };
  }

  let activeHoverKey: string | null = null;
  let activeHoverRect: HoverTarget["rect"] | null = null;
  let activeHoverTarget: HoverTarget | null = null;
  let hoveredKey: string | null = null;

  function pickStyles(source: Record<string, string>, props: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const p of props ?? []) out[p] = source[p] ?? "";
    return out;
  }

  function makeResponse(r: FakeResponseConfig) {
    return {
      url: () => r.url,
      status: () => r.status ?? 200,
      headers: () => r.headers ?? {},
      request: () => ({ resourceType: () => r.type ?? "document" }),
      body: async () => {
        throw new Error("response.body() must not be called");
      },
    };
  }

  const page: any = {
    addInitScript: async () => {},
    goto: async (url: string, options: any) => {
      state.gotoArgs = { url, options };
      if (config.gotoError) throw config.gotoError;
      for (const r of config.responses ?? []) {
        const resp = makeResponse(r);
        for (const handler of state.responseListeners.slice()) handler(resp);
      }
    },
    waitForTimeout: async (ms: number) => {
      state.waits.push(ms);
    },
    url: () => config.finalUrl ?? "https://example.com/final",
    on: (event: string, handler: any) => {
      if (event === "response") state.responseListeners.push(handler);
    },
    off: (event: string, handler: any) => {
      if (event === "response") {
        const idx = state.responseListeners.indexOf(handler);
        if (idx >= 0) state.responseListeners.splice(idx, 1);
      }
      state.responseOffCalls++;
    },
    keyboard: {
      press: async (key: string) => {
        state.keyPresses.push(key);
      },
    },
    mouse: {
      move: async (x: number, y: number) => {
        state.moves.push({ x, y });
        const r = activeHoverRect;
        const occluded =
          activeHoverKey !== null &&
          (config.occludedHoverTargets ?? []).indexOf(activeHoverKey) !== -1;
        if (
          activeHoverKey &&
          !occluded &&
          r &&
          x >= r.x &&
          x <= r.x + r.width &&
          y >= r.y &&
          y <= r.y + r.height
        ) {
          hoveredKey = activeHoverKey;
        } else {
          hoveredKey = null;
        }
      },
    },
    evaluate: async (fn: unknown, arg: any) => {
      if (fn === SHARED_DISMISS_OVERLAYS_SNIPPET) {
        state.evaluateCalls.push({ probe: "dismiss", arg });
        const idx = state.dismissCalls;
        state.dismissCalls++;
        const queue = config.dismissQueue ?? [{ dismissed: [], remaining: false }];
        const item = queue[Math.min(idx, queue.length - 1)] ?? { dismissed: [] };
        return {
          dismissed: item.dismissed ?? [],
          attempted: item.attempted ?? (item.dismissed ? item.dismissed.length : 0),
        };
      }
      const probe = arg && typeof arg === "object" ? arg.probe : undefined;
      state.evaluateCalls.push({ probe, arg });
      if (config.evaluateError && config.evaluateError.probe === probe) {
        throw new Error(config.evaluateError.message);
      }
      switch (probe) {
        case "info":
          state.infoCalls++;
          return JSON.parse(JSON.stringify(info));
        case "validate": {
          const invalid = new Set(config.invalidSelectors ?? []);
          return {
            errors: (arg.selectors ?? [])
              .filter((s: string) => invalid.has(s))
              .map((s: string) => ({ selector: s, error: "SyntaxError: invalid selector" })),
          };
        }
        case "sticky-discover":
          state.stickyDiscoverCalls++;
          return {
            count: config.stickyDiscovery?.count ?? 1,
            truncated: config.stickyDiscovery?.truncated ?? false,
          };
        case "scroll-root": {
          state.scrollRootCalls++;
          const m = activeScrollState();
          return {
            mode: m.mode,
            ...(m.label ? { scrollRoot: m.label } : {}),
            scrollHeight: m.scrollHeight,
            clientHeight: m.clientHeight,
            maxScroll: m.maxScroll,
          };
        }
        case "scroll-size": {
          state.scrollSizeCalls++;
          const m = activeScrollState();
          return {
            scrollHeight: m.scrollHeight,
            clientHeight: m.clientHeight,
            maxScroll: m.maxScroll,
            scrollTop: state.scrollY,
          };
        }
        case "scroll-to": {
          const m = activeScrollState();
          const y = Math.max(0, Math.min(m.maxScroll, Number(arg.y) || 0));
          state.scrollY = y;
          state.scrollToCalls.push(y);
          if (arg.mode === "element") state.elementScrollToCalls.push(y);
          else state.windowScrollToCalls.push(y);
          return y;
        }
        case "scroll-sample": {
          const sampleIndex = state.scrollSampleCalls++;
          config.onScrollSample?.({
            sampleIndex,
            scrollY: state.scrollY,
            info,
            innerScroll: config.innerScroll,
          });
          const m = activeScrollState();
          const selectors: Record<string, any[]> = {};
          for (const sel of arg.selectors ?? []) {
            const count = config.matchCounts?.[sel] ?? 1;
            const matches: any[] = [];
            for (let i = 0; i < count; i++) {
              const styles: Record<string, string> = {};
              for (const p of arg.props ?? []) {
                if (config.scrollStyles && typeof config.scrollStyles[p] === "string") {
                  styles[p] = config.scrollStyles[p];
                } else if (p === "opacity") {
                  styles[p] = String(Math.round((1 - state.scrollY / 1000) * 100) / 100);
                } else if (p === "transform") {
                  styles[p] = "translateY(" + state.scrollY + "px)";
                } else {
                  styles[p] = "v-" + p;
                }
              }
              matches.push({
                rect: { x: 10, y: 20 + i, width: 100, height: 50 },
                styles,
              });
            }
            selectors[sel] = matches;
          }
          const sample: any = {
            scrollY: state.scrollY,
            scrollHeight: m.scrollHeight,
            clientHeight: m.clientHeight,
            selectors,
          };
          if (arg.sticky) {
            const stickyCount = Math.min(
              20,
              Math.max(0, config.stickyDiscovery?.count ?? 1),
            );
            sample.sticky = [];
            for (let i = 0; i < stickyCount; i++) {
              sample.sticky.push({
                selector: i === 0 ? "header#top" : "header#top-" + i,
                tag: "header",
                rect: { x: 0, y: 0, width: 1440, height: 60 },
                top: "0px",
                offsets: { top: 0, right: 0, bottom: 840, left: 0 },
              });
            }
          }
          return sample;
        }
        case "hover-prepare": {
          const key = String(arg.selector) + "#" + String(arg.index);
          const target = config.hoverTargets?.[key];
          if (!target) {
            return {
              error:
                'No element matched selector "' + arg.selector + '" at index ' + arg.index,
            };
          }
          activeHoverKey = key;
          activeHoverRect = target.rect;
          activeHoverTarget = target;
          hoveredKey = null;
          return {
            rect: { ...target.rect },
            styles: pickStyles(target.before, arg.props),
            visible: target.visible !== false,
          };
        }
        case "hover-snapshot": {
          if (!activeHoverTarget || !activeHoverKey) return null;
          const key = activeHoverKey;
          const verificationFailed =
            (config.hoverVerificationFailures ?? []).indexOf(key) !== -1;
          const occluded =
            !verificationFailed &&
            (config.occludedHoverTargets ?? []).indexOf(key) !== -1 &&
            hoveredKey !== key;
          const hovered = !verificationFailed && !occluded && hoveredKey === key;
          const source = hovered ? activeHoverTarget.after : activeHoverTarget.before;
          return {
            styles: pickStyles(source, arg.props),
            hovered,
            occluded,
          };
        }
        case "media": {
          state.mediaCalls++;
          return {
            elements: config.mediaElements ?? [],
            truncated: !!config.mediaTruncated,
          };
        }
        case "dump": {
          state.dumpArg = arg;
          if (config.dump) return config.dump(arg);
          const sel = String(arg.selector);
          if (sel.includes("missing")) {
            return { count: 0, truncated: false, rootsDumped: 0, nodes: [] };
          }
          if (sel.includes("invalid")) {
            return {
              count: 0,
              truncated: false,
              rootsDumped: 0,
              nodes: [],
              error: 'Invalid selector "' + sel + '": SyntaxError: unexpected token',
            };
          }
          const styles: Record<string, string> = {};
          for (const p of arg.props ?? []) styles[p] = "v-" + p;
          return {
            count: 1,
            truncated: false,
            rootsDumped: 1,
            nodes: [
              {
                path: sel,
                tag: "div",
                id: "root",
                classes: ["card"],
                rect: { x: 1, y: 2, width: 30, height: 40 },
                text: "Hello",
                html: '<div class="card">Hello</div>',
                styles,
              },
            ],
          };
        }
        default:
          return null;
      }
    },
  };

  const browser = {
    newPage: async (opts: any) => {
      state.pageOpts = opts;
      return page;
    },
    close: async () => {
      state.closed = true;
    },
  };
  const chromium = {
    launch: async (opts: any) => {
      state.launchOptions = opts;
      return browser;
    },
  };
  const loader = async () => {
    if (config.loaderError) throw config.loaderError;
    return { chromium };
  };
  return { loader, state, page };
}

describe("page-probe snippets", () => {
  it("are self-contained browser functions and install snippet shims before navigation", () => {
    const snippets = [
      PAGE_INFO_SNIPPET,
      VALIDATE_SELECTORS_SNIPPET,
      SCROLL_ROOT_SNIPPET,
      STICKY_DISCOVER_SNIPPET,
      SCROLL_SIZE_SNIPPET,
      SCROLL_TO_SNIPPET,
      SCROLL_SAMPLE_SNIPPET,
      HOVER_PREPARE_SNIPPET,
      HOVER_SNAPSHOT_SNIPPET,
      MEDIA_DOM_SNIPPET,
      DUMP_COMPUTED_SNIPPET,
    ];
    for (const snippet of snippets) {
      expect(typeof snippet).toBe("function");
      expect(String(snippet)).not.toContain("=>");
    }
    const src = readFileSync(join(__dirname, "../src/page-probe.ts"), "utf8");
    const shimAt = src.indexOf("await installSnippetShims(page);");
    expect(shimAt).toBeGreaterThan(src.indexOf("browser.newPage("));
    expect(shimAt).toBeLessThan(src.indexOf("await page.goto("));
    expect(src).toContain('import("playwright" as string)');
  });

  it("SCROLL_SAMPLE_SNIPPET caps matches/props and reads camelCase + kebab-case styles", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const elements = Array.from({ length: 15 }, (_, i) => ({
      tagName: "DIV",
      id: i === 0 ? "root" : "",
      classList: ["card"],
      getBoundingClientRect: () => ({ x: 0, y: i, width: 10, height: 10 }),
    }));
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => {
        if (sel === "bad[[") throw new Error("SyntaxError: bad selector");
        if (sel === ".card") return elements;
        return [];
      },
    };
    (globalThis as any).getComputedStyle = () => ({
      opacity: "0.5",
      backgroundColor: "rgb(1, 2, 3)",
      getPropertyValue: (name: string) => {
        if (name === "background-color") return "rgb(1, 2, 3)";
        if (name === "opacity") return "0.5";
        return "";
      },
    });
    try {
      const props = [
        "opacity",
        "background-color",
        ...Array.from({ length: 40 }, (_, i) => `prop${i}`),
      ];
      const out = SCROLL_SAMPLE_SNIPPET({ selectors: [".card", "bad[["], props, sticky: false });
      expect(out.selectors[".card"].length).toBe(10);
      expect(out.selectors[".card"][0].styles.opacity).toBe("0.5");
      expect(out.selectors[".card"][0].styles["background-color"]).toBe("rgb(1, 2, 3)");
      expect(Object.keys(out.selectors[".card"][0].styles).length).toBeLessThanOrEqual(32);
      expect(out.selectors["bad[["]).toEqual([]);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("DUMP_COMPUTED_SNIPPET walks depth/maxNodes, truncates text/html and reports invalid selectors", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    function el(tag: string, opts: any = {}) {
      const node: any = {
        tagName: tag.toUpperCase(),
        id: opts.id ?? "",
        classList: opts.classes ?? [],
        textContent: opts.text ?? "",
        outerHTML: opts.html ?? `<${tag}></${tag}>`,
        children: [] as any[],
        parentElement: null as any,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
      };
      for (const child of opts.children ?? []) {
        child.parentElement = node;
        node.children.push(child);
      }
      return node;
    }
    const root = el("div", {
      id: "app",
      children: [
        el("h1", { text: "Title" }),
        el("p", { text: "x".repeat(300), html: "<p>" + "y".repeat(700) + "</p>" }),
      ],
    });
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => {
        if (sel === "#app") return [root];
        if (sel === "[[") throw new Error("bad selector");
        return [];
      },
    };
    (globalThis as any).getComputedStyle = () => ({ opacity: "0.75", getPropertyValue: () => "" });
    try {
      const full = DUMP_COMPUTED_SNIPPET({
        selector: "#app",
        depth: 2,
        maxNodes: 5,
        props: ["opacity"],
        includeHtml: true,
      });
      expect(full.count).toBe(1);
      expect(full.nodes.map((n) => n.tag)).toEqual(["div", "h1", "p"]);
      expect(full.nodes[0].id).toBe("app");
      expect(full.nodes[0].styles.opacity).toBe("0.75");
      expect(full.nodes[1].path).toContain("#app");
      expect(full.nodes[2].text?.length).toBe(200);
      expect(full.nodes[2].html?.length).toBe(500);

      const capped = DUMP_COMPUTED_SNIPPET({
        selector: "#app",
        depth: 1,
        maxNodes: 2,
        props: ["opacity"],
      });
      expect(capped.nodes.length).toBe(2);
      expect(capped.truncated).toBe(true);

      const bad = DUMP_COMPUTED_SNIPPET({
        selector: "[[",
        depth: 2,
        maxNodes: 200,
        props: ["opacity"],
      });
      expect(bad.error).toContain("[[");
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("DUMP_COMPUTED_SNIPPET extracts bounded text and HTML without reading full textContent/outerHTML", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const hugeText: any = { nodeType: 3, nodeValue: "a".repeat(10000) };
    const child: any = {
      nodeType: 1,
      tagName: "SPAN",
      id: "",
      classList: [],
      attributes: [{ name: "class", value: "x".repeat(5000) }],
      children: [],
      childNodes: [hugeText],
      get textContent(): string {
        throw new Error("textContent must not be read");
      },
      get outerHTML(): string {
        throw new Error("outerHTML must not be read");
      },
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
    };
    const root: any = {
      nodeType: 1,
      tagName: "DIV",
      id: "app",
      classList: [],
      attributes: [{ name: "data-x", value: "y".repeat(5000) }],
      children: [child],
      childNodes: [child],
      get textContent(): string {
        throw new Error("textContent must not be read");
      },
      get outerHTML(): string {
        throw new Error("outerHTML must not be read");
      },
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 200 }),
    };
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => (sel === "#app" ? [root] : []),
    };
    (globalThis as any).getComputedStyle = () => ({ opacity: "1", getPropertyValue: () => "" });
    try {
      const out = DUMP_COMPUTED_SNIPPET({
        selector: "#app",
        depth: 2,
        maxNodes: 10,
        props: ["opacity"],
        includeHtml: true,
      });
      expect(out.error).toBeUndefined();
      expect(out.nodes.map((n) => n.tag)).toEqual(["div", "span"]);
      expect(out.nodes[0].text?.length).toBe(200);
      expect(out.nodes[1].text?.length).toBe(200);
      expect(out.nodes[0].html?.length).toBe(500);
      expect(out.nodes[0].html).toContain("<div");
      expect(out.nodes[0].html).toContain('data-x="');
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("DUMP_COMPUTED_SNIPPET drops truncated opening tags near the HTML cap so URL attributes never leak", async () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const textNode: any = { nodeType: 3, nodeValue: "t".repeat(266) };
    const secretUrl = "https://user:pass@cdn.example/x?token=SECRET#frag";
    const button: any = {
      nodeType: 1,
      tagName: "A",
      id: "",
      classList: [],
      attributes: [
        { name: "data-pad", value: "p".repeat(80) },
        { name: "href", value: secretUrl },
      ],
      children: [],
      childNodes: [],
      parentElement: null as any,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
    };
    const root: any = {
      nodeType: 1,
      tagName: "DIV",
      id: "app",
      classList: [],
      attributes: [{ name: "class", value: "x".repeat(80) }],
      children: [button],
      childNodes: [textNode, button],
      parentElement: null,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 200 }),
    };
    button.parentElement = root;
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => (sel === "#app" ? [root] : []),
    };
    (globalThis as any).getComputedStyle = () => ({ opacity: "1", getPropertyValue: () => "" });
    try {
      const out = DUMP_COMPUTED_SNIPPET({
        selector: "#app",
        depth: 2,
        maxNodes: 10,
        props: ["opacity"],
        includeHtml: true,
      });
      expect(out.error).toBeUndefined();
      const rootHtml = out.nodes[0].html ?? "";
      expect(rootHtml.length).toBeLessThanOrEqual(500);
      expect(rootHtml).toContain('<div class="');
      expect(rootHtml).not.toContain("<a");
      for (const secret of ["user:pass", "token=", "SECRET", "?token", "#frag"]) {
        expect(rootHtml).not.toContain(secret);
      }

      const h = makeHarness({
        dump: () => ({
          count: 1,
          rootsDumped: 1,
          truncated: false,
          nodes: out.nodes,
        }),
      });
      const result = await dumpComputed("https://example.com", {
        loader: h.loader,
        selector: "#app",
        props: ["opacity"],
        includeHtml: true,
        settleMs: 0,
      });
      expect("error" in result).toBe(false);
      if ("error" in result) return;
      expect(result.nodes[0].html?.length).toBeLessThanOrEqual(500);
      const json = JSON.stringify(result);
      for (const secret of ["user:pass", "token=", "SECRET", "?token", "#frag"]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("DUMP_COMPUTED_SNIPPET redacts long URL userinfo before clipping attributes", async () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const longUser = "credentialprefix" + "u".repeat(90);
    const longPass = "p".repeat(90);
    const secretHref =
      "https://" +
      longUser +
      ":" +
      longPass +
      "@cdn.example/asset.png?token=QUERYSECRET#FRAGSECRET";
    const anchor: any = {
      nodeType: 1,
      tagName: "A",
      id: "",
      classList: [],
      attributes: [
        { name: "href", value: secretHref },
        { name: "data-url", value: secretHref.replace("asset.png", "data.png") },
        {
          name: "data-tab-url",
          value: "https://u:TOPSECRET\t" + "a".repeat(200) + "@cdn.example/x",
        },
      ],
      children: [],
      childNodes: [],
      parentElement: null as any,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
    };
    const root: any = {
      nodeType: 1,
      tagName: "DIV",
      id: "app",
      classList: [],
      attributes: [{ name: "data-note", value: "Is this a question? Yes" }],
      children: [anchor],
      childNodes: [anchor],
      parentElement: null,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 200 }),
    };
    anchor.parentElement = root;
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => (sel === "#app" ? [root] : []),
    };
    (globalThis as any).getComputedStyle = () => ({ opacity: "1", getPropertyValue: () => "" });
    try {
      const out = DUMP_COMPUTED_SNIPPET({
        selector: "#app",
        depth: 2,
        maxNodes: 10,
        props: ["opacity"],
        includeHtml: true,
      });
      expect(out.error).toBeUndefined();
      const rootHtml = out.nodes[0].html ?? "";
      const anchorHtml = out.nodes[1]?.html ?? "";
      expect(rootHtml.length).toBeLessThanOrEqual(500);
      expect(anchorHtml.length).toBeLessThanOrEqual(500);
      expect(rootHtml).toContain("https://cdn.example/asset.png");
      expect(anchorHtml).toContain('href="https://cdn.example/asset.png"');
      expect(anchorHtml).toContain('data-url="https://cdn.example/data.png"');
      expect(anchorHtml).toContain("https://cdn.example/x");
      expect(rootHtml).not.toContain("TOPSECRET");
      expect(rootHtml).toContain('data-note="Is this a question? Yes"');

      const h = makeHarness({
        dump: () => ({
          count: 1,
          rootsDumped: 1,
          truncated: false,
          nodes: out.nodes,
        }),
      });
      const result = await dumpComputed("https://example.com", {
        loader: h.loader,
        selector: "#app",
        props: ["opacity"],
        includeHtml: true,
        settleMs: 0,
      });
      expect("error" in result).toBe(false);
      if ("error" in result) return;
      const json = JSON.stringify(result);
      for (const secret of [
        "credentialprefix",
        longUser.slice(0, 40),
        longUser,
        longPass,
        "token=",
        "QUERYSECRET",
        "?token",
        "FRAGSECRET",
        "#FRAG",
      ]) {
        expect(json).not.toContain(secret);
      }
      expect(result.nodes[0].html?.length ?? 0).toBeLessThanOrEqual(500);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("MEDIA_DOM_SNIPPET extracts img/video fields and source selectors", () => {
    const prevDoc = (globalThis as any).document;
    function mediaEl(tag: string, props: any = {}, attrs: Record<string, string> = {}) {
      const el: any = {
        tagName: tag.toUpperCase(),
        id: props.id ?? "",
        parentElement: null,
        children: [] as any[],
        _sources: [] as any[],
        getAttribute: (name: string) => attrs[name] ?? null,
        querySelectorAll: (sel: string) => (sel === "source" ? el._sources : []),
        ...props,
      };
      return el;
    }
    const img = mediaEl(
      "img",
      {
        currentSrc: "https://example.com/hero.webp",
        src: "https://example.com/hero.jpg",
        naturalWidth: 1200,
        naturalHeight: 800,
      },
      { srcset: "https://example.com/hero.webp 1x, https://example.com/hero@2x.webp 2x" },
    );
    const source = mediaEl(
      "source",
      {},
      {
        src: "https://example.com/clip.mp4",
        srcset: "https://example.com/clip.mp4 1x",
        type: "video/mp4",
      },
    );
    const video = mediaEl(
      "video",
      {
        currentSrc: "https://example.com/clip.mp4",
        duration: 12.5,
        videoWidth: 1920,
        videoHeight: 1080,
      },
      { poster: "https://example.com/poster.jpg" },
    );
    source.parentElement = video;
    video.children = [source];
    video._sources = [source];
    (globalThis as any).document = {
      body: null,
      documentElement: null,
      querySelectorAll: (sel: string) => (sel === "img, video, audio" ? [img, video] : []),
    };
    try {
      const out = MEDIA_DOM_SNIPPET();
      expect(out.truncated).toBe(false);
      expect(out.elements[0]).toMatchObject({
        tag: "img",
        selector: "img",
        currentSrc: "https://example.com/hero.webp",
        src: "https://example.com/hero.jpg",
        srcset: "https://example.com/hero.webp 1x, https://example.com/hero@2x.webp 2x",
        naturalWidth: 1200,
        naturalHeight: 800,
      });
      expect(out.elements[1]).toMatchObject({
        tag: "video",
        selector: "video",
        currentSrc: "https://example.com/clip.mp4",
        poster: "https://example.com/poster.jpg",
        duration: 12.5,
        videoWidth: 1920,
        videoHeight: 1080,
      });
      expect(out.elements[1].sources?.[0]).toMatchObject({
        selector: "video > source",
        src: "https://example.com/clip.mp4",
        srcset: "https://example.com/clip.mp4 1x",
        type: "video/mp4",
      });
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  });

  it("DUMP_COMPUTED_SNIPPET walks all matched roots and flags root/node/depth/child truncation", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    function el(tag: string, opts: any = {}) {
      const node: any = {
        tagName: tag.toUpperCase(),
        id: opts.id ?? "",
        classList: opts.classes ?? [],
        textContent: opts.text ?? "",
        outerHTML: opts.html ?? `<${tag}></${tag}>`,
        children: [] as any[],
        parentElement: null as any,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
      };
      for (const child of opts.children ?? []) {
        child.parentElement = node;
        node.children.push(child);
      }
      return node;
    }
    const rootA = el("section", { id: "a", children: [el("p", { text: "A" })] });
    const rootB = el("section", { id: "b", children: [el("span", { text: "B" })] });
    let roots: any[] = [rootA, rootB];
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => (sel === ".card" ? roots : []),
    };
    (globalThis as any).getComputedStyle = () => ({ opacity: "0.5", getPropertyValue: () => "" });
    try {
      const both = DUMP_COMPUTED_SNIPPET({
        selector: ".card",
        depth: 1,
        maxNodes: 10,
        props: ["opacity"],
      });
      expect(both.count).toBe(2);
      expect(both.rootsDumped).toBe(2);
      expect(both.truncated).toBe(false);
      expect(both.nodes.map((n) => n.path)).toEqual([
        "section#a",
        "section#a > p",
        "section#b",
        "section#b > span",
      ]);
      expect(both.nodes.map((n) => n.rootIndex)).toEqual([0, 0, 1, 1]);

      const budget = DUMP_COMPUTED_SNIPPET({
        selector: ".card",
        depth: 1,
        maxNodes: 2,
        props: [],
      });
      expect(budget.nodes.length).toBe(2);
      expect(budget.rootsDumped).toBe(1);
      expect(budget.truncated).toBe(true);

      roots = [el("div", { id: "deep", children: [el("p", { children: [el("em")] })] })];
      const depthLimited = DUMP_COMPUTED_SNIPPET({
        selector: ".card",
        depth: 1,
        maxNodes: 10,
        props: [],
      });
      expect(depthLimited.nodes.map((n) => n.tag)).toEqual(["div", "p"]);
      expect(depthLimited.truncated).toBe(true);

      roots = [
        el("ul", {
          id: "wide",
          children: Array.from({ length: 305 }, (_, i) => el("li", { text: String(i) })),
        }),
      ];
      const wide = DUMP_COMPUTED_SNIPPET({
        selector: ".card",
        depth: 1,
        maxNodes: 500,
        props: [],
      });
      expect(wide.nodes.length).toBe(301);
      expect(wide.nodes[0].tag).toBe("ul");
      expect(wide.truncated).toBe(true);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("STICKY_DISCOVER_SNIPPET caps discovery and SCROLL_SAMPLE_SNIPPET only reads marked sticky elements", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevInnerWidth = (globalThis as any).innerWidth;
    const prevInnerHeight = (globalThis as any).innerHeight;
    function stickyEl(i: number) {
      const attrs: Record<string, string> = {};
      return {
        tagName: "HEADER",
        id: i === 0 ? "top" : "",
        classList: ["bar"],
        _sticky: true,
        setAttribute(name: string, value: string) {
          attrs[name] = value;
        },
        getAttribute(name: string) {
          return attrs[name] ?? null;
        },
        removeAttribute(name: string) {
          delete attrs[name];
        },
        getBoundingClientRect: () => ({ x: 0, y: 10 + i, width: 100, height: 20 }),
      };
    }
    let allEls: any[] = [];
    const fakeDoc: any = {
      documentElement: null,
      body: null,
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === "*") return allEls;
        if (sel === "[data-__probe_sticky]") {
          const out: any[] = [];
          for (let i = 0; i < allEls.length && i < 3000; i++) {
            const el = allEls[i];
            if (el && el.getAttribute("data-__probe_sticky") !== null) out.push(el);
          }
          return out;
        }
        return [];
      },
    };
    (globalThis as any).document = fakeDoc;
    (globalThis as any).innerWidth = 1000;
    (globalThis as any).innerHeight = 800;
    (globalThis as any).getComputedStyle = (el: any) => ({
      position: el && el._sticky ? "sticky" : "static",
      top: "12px",
      getPropertyValue: () => "",
    });
    try {
      allEls = Array.from({ length: 25 }, (_, i) => stickyEl(i));
      const disc = STICKY_DISCOVER_SNIPPET();
      expect(disc.count).toBe(20);
      expect(disc.truncated).toBe(true);
      const marked: any[] = [];
      for (const el of allEls) {
        if (el.getAttribute("data-__probe_sticky") !== null) marked.push(el);
      }
      expect(marked.length).toBe(20);
      expect(marked[0].getAttribute("data-__probe_sticky")).toBe("0");

      const sparse = new Array(3005);
      sparse[0] = stickyEl(0);
      allEls = sparse;
      const scanCap = STICKY_DISCOVER_SNIPPET();
      expect(scanCap.count).toBe(1);
      expect(scanCap.truncated).toBe(true);

      fakeDoc.querySelectorAll = (sel: string) => {
        if (sel === "*") throw new Error("must not scan all elements per sample");
        if (sel === "[data-__probe_sticky]") return marked;
        return [];
      };
      const sample = SCROLL_SAMPLE_SNIPPET({ selectors: [], props: [], sticky: true });
      expect(sample.sticky?.length).toBe(20);
      expect(sample.sticky?.[0]).toMatchObject({
        selector: "header#top",
        tag: "header",
        top: "12px",
        offsets: { top: 10, right: 900, bottom: 770, left: 0 },
      });
      expect(sample.sticky?.[1].selector).toBe("header.bar");
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevInnerWidth === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevInnerWidth;
      if (prevInnerHeight === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevInnerHeight;
    }
  });

  it("SCROLL_ROOT_SNIPPET detects an inner scroller and element-mode scroll/sample reports its scrollTop", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevInnerWidth = (globalThis as any).innerWidth;
    const prevInnerHeight = (globalThis as any).innerHeight;
    function el(opts: any) {
      const attrs: Record<string, string> = {};
      const node: any = {
        tagName: opts.tag ?? "DIV",
        id: opts.id ?? "",
        classList: opts.classes ?? [],
        scrollHeight: opts.scrollHeight ?? 0,
        clientHeight: opts.clientHeight ?? 0,
        scrollTop: opts.scrollTop ?? 0,
        _style: {
          overflowY: opts.overflowY ?? "visible",
          display: opts.display ?? "block",
          visibility: opts.visibility ?? "visible",
        },
        setAttribute(name: string, value: string) {
          attrs[name] = value;
        },
        getAttribute(name: string) {
          return attrs[name] ?? null;
        },
        removeAttribute(name: string) {
          delete attrs[name];
        },
        getBoundingClientRect: () => opts.rect ?? { x: 0, y: 0, width: 0, height: 0 },
      };
      return node;
    }
    const body = el({ tag: "BODY", scrollHeight: 900 });
    const de = el({ tag: "HTML", scrollHeight: 900 });
    const scroller = el({
      id: "scroller",
      scrollHeight: 2000,
      clientHeight: 900,
      overflowY: "auto",
      rect: { x: 0, y: 0, width: 1000, height: 800 },
    });
    const smaller = el({
      id: "small",
      scrollHeight: 600,
      clientHeight: 200,
      overflowY: "scroll",
      rect: { x: 0, y: 0, width: 100, height: 100 },
    });
    const all = [body, de, smaller, scroller];
    const fakeDoc: any = {
      documentElement: de,
      body,
      querySelector: (sel: string) =>
        sel === "[data-__probe_scrollroot]" &&
        scroller.getAttribute("data-__probe_scrollroot") !== null
          ? scroller
          : null,
      querySelectorAll: (sel: string) => {
        if (sel === "*") return all;
        if (sel === "[data-__probe_scrollroot]") {
          return all.filter(
            (node) => node.getAttribute("data-__probe_scrollroot") !== null,
          );
        }
        return [];
      },
    };
    (globalThis as any).document = fakeDoc;
    (globalThis as any).innerWidth = 1440;
    (globalThis as any).innerHeight = 900;
    (globalThis as any).getComputedStyle = (node: any) => ({
      ...node._style,
      getPropertyValue: () => "",
    });
    try {
      const inner = SCROLL_ROOT_SNIPPET();
      expect(inner.mode).toBe("element");
      expect(inner.scrollRoot).toBe("div#scroller");
      expect(inner.scrollHeight).toBe(2000);
      expect(inner.clientHeight).toBe(900);
      expect(inner.maxScroll).toBe(1100);
      expect(scroller.getAttribute("data-__probe_scrollroot")).toBe("1");

      const scrolled = SCROLL_TO_SNIPPET({ y: 300, mode: "element" });
      expect(scrolled).toBe(300);
      expect(scroller.scrollTop).toBe(300);
      const sample = SCROLL_SAMPLE_SNIPPET({
        selectors: [],
        props: [],
        mode: "element",
      });
      expect(sample.scrollY).toBe(300);
      expect(sample.scrollHeight).toBe(2000);
      expect(sample.clientHeight).toBe(900);

      de.scrollHeight = 1800;
      body.scrollHeight = 1800;
      const docMode = SCROLL_ROOT_SNIPPET();
      expect(docMode.mode).toBe("document");
      expect(docMode.scrollRoot).toBeUndefined();
      expect(docMode.maxScroll).toBe(900);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevInnerWidth === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevInnerWidth;
      if (prevInnerHeight === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevInnerHeight;
    }
  });

  it("SCROLL_ROOT_SNIPPET ignores offscreen scroll candidates and ranks by visible intersection area", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevInnerWidth = (globalThis as any).innerWidth;
    const prevInnerHeight = (globalThis as any).innerHeight;
    function el(opts: any) {
      const attrs: Record<string, string> = {};
      const node: any = {
        tagName: opts.tag ?? "DIV",
        id: opts.id ?? "",
        classList: opts.classes ?? [],
        scrollHeight: opts.scrollHeight ?? 0,
        clientHeight: opts.clientHeight ?? 0,
        scrollTop: opts.scrollTop ?? 0,
        _style: {
          overflowY: opts.overflowY ?? "visible",
          display: opts.display ?? "block",
          visibility: opts.visibility ?? "visible",
        },
        setAttribute(name: string, value: string) {
          attrs[name] = value;
        },
        getAttribute(name: string) {
          return attrs[name] ?? null;
        },
        removeAttribute(name: string) {
          delete attrs[name];
        },
        getBoundingClientRect: () => opts.rect ?? { x: 0, y: 0, width: 0, height: 0 },
      };
      return node;
    }
    const body = el({ tag: "BODY", scrollHeight: 800 });
    const de = el({ tag: "HTML", scrollHeight: 800 });
    const offscreenDrawer = el({
      id: "drawer",
      scrollHeight: 3000,
      clientHeight: 600,
      overflowY: "auto",
      rect: { x: 2000, y: 0, width: 1200, height: 900 },
    });
    const mostlyOffscreenPanel = el({
      id: "panel",
      scrollHeight: 2000,
      clientHeight: 400,
      overflowY: "auto",
      rect: { x: 1100, y: 0, width: 2000, height: 800 },
    });
    const visibleScroller = el({
      id: "scroller",
      scrollHeight: 2000,
      clientHeight: 400,
      overflowY: "auto",
      rect: { x: 50, y: 40, width: 300, height: 400 },
    });
    const all = [body, de, offscreenDrawer, mostlyOffscreenPanel, visibleScroller];
    const fakeDoc: any = {
      documentElement: de,
      body,
      querySelector: () =>
        visibleScroller.getAttribute("data-__probe_scrollroot") !== null
          ? visibleScroller
          : null,
      querySelectorAll: (sel: string) => {
        if (sel === "*") return all;
        if (sel === "[data-__probe_scrollroot]") {
          return all.filter(
            (node) => node.getAttribute("data-__probe_scrollroot") !== null,
          );
        }
        return [];
      },
    };
    (globalThis as any).document = fakeDoc;
    (globalThis as any).innerWidth = 1200;
    (globalThis as any).innerHeight = 800;
    (globalThis as any).getComputedStyle = (node: any) => ({
      ...node._style,
      getPropertyValue: () => "",
    });
    try {
      const detected = SCROLL_ROOT_SNIPPET();
      expect(detected.mode).toBe("element");
      expect(detected.scrollRoot).toBe("div#scroller");
      expect(visibleScroller.getAttribute("data-__probe_scrollroot")).toBe("1");
      expect(offscreenDrawer.getAttribute("data-__probe_scrollroot")).toBeNull();
      expect(mostlyOffscreenPanel.getAttribute("data-__probe_scrollroot")).toBeNull();
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevInnerWidth === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevInnerWidth;
      if (prevInnerHeight === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevInnerHeight;
    }
  });

  it("HOVER_PREPARE_SNIPPET reports visibility and HOVER_SNAPSHOT_SNIPPET verifies :hover and occlusion", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const attrs: Record<string, string> = {};
    let computed: any = {
      color: "rgb(1, 2, 3)",
      display: "block",
      visibility: "visible",
    };
    const target: any = {
      tagName: "BUTTON",
      id: "btn",
      classList: [],
      getBoundingClientRect: () => ({ x: 100, y: 200, width: 200, height: 40 }),
      setAttribute(name: string, value: string) {
        attrs[name] = value;
      },
      getAttribute(name: string) {
        return attrs[name] ?? null;
      },
      removeAttribute(name: string) {
        delete attrs[name];
      },
      matches: (sel: string) => sel === ":hover",
      contains: () => false,
    };
    const overlay: any = { contains: () => false };
    let hit: any = target;
    const fakeDoc: any = {
      querySelectorAll: (sel: string) => {
        if (sel === "[data-__probe_hover]") {
          return attrs["data-__probe_hover"] ? [target] : [];
        }
        if (sel === ".btn") return [target];
        return [];
      },
      querySelector: (sel: string) =>
        sel === "[data-__probe_hover]" && attrs["data-__probe_hover"] ? target : null,
      elementFromPoint: () => hit,
    };
    (globalThis as any).document = fakeDoc;
    (globalThis as any).getComputedStyle = () => ({
      ...computed,
      getPropertyValue: () => "",
    });
    try {
      const prep = HOVER_PREPARE_SNIPPET({
        selector: ".btn",
        index: 0,
        props: ["color"],
      });
      expect(prep.error).toBeUndefined();
      expect(prep.visible).toBe(true);
      expect(prep.styles).toEqual({ color: "rgb(1, 2, 3)" });
      expect(attrs["data-__probe_hover"]).toBe("1");
      const snap = HOVER_SNAPSHOT_SNIPPET({ props: ["color"] });
      expect(snap).toEqual({
        styles: { color: "rgb(1, 2, 3)" },
        hovered: true,
        occluded: false,
      });
      expect(attrs["data-__probe_hover"]).toBeUndefined();

      HOVER_PREPARE_SNIPPET({ selector: ".btn", index: 0, props: ["color"] });
      hit = overlay;
      target.matches = () => false;
      const occluded = HOVER_SNAPSHOT_SNIPPET({ props: ["color"] });
      expect(occluded?.hovered).toBe(false);
      expect(occluded?.occluded).toBe(true);

      computed = { ...computed, display: "none" };
      const hidden = HOVER_PREPARE_SNIPPET({
        selector: ".btn",
        index: 0,
        props: ["color"],
      });
      expect(hidden.visible).toBe(false);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("SCROLL_SAMPLE_SNIPPET readStyle scrubs long URL userinfo/query before clipping", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const longUser = "credentialprefix" + "u".repeat(300);
    const longPass = "p".repeat(300);
    const secretBg =
      'url("https://' +
      longUser +
      ":" +
      longPass +
      '@cdn.example/x.png?token=TOPSECRET#FRAG")';
    const props = [
      "backgroundImage",
      "maskImage",
      "borderImage",
      "listStyleImage",
      "cursor",
      "content",
      "backgroundColor",
      "transform",
    ];
    const style = {
      backgroundImage: secretBg,
      maskImage: "url(//user:pass@cdn.example/mask.png?token=MASK)",
      borderImage: 'url("blob:https://user:pass@cdn.example/id?token=BLOB#h")',
      listStyleImage: "url('/img/list.png?token=LIST#x')",
      cursor: "url(https://user:pass@cdn.example/c.cur?token=CUR) 4 4, auto",
      content: 'url("data:image/png;base64,DATASECRET")',
      backgroundColor: "rgb(1, 2, 3)",
      transform: "translateY(10px)",
    };
    const el: any = {
      tagName: "DIV",
      classList: ["card"],
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    };
    (globalThis as any).document = {
      documentElement: { scrollHeight: 500 },
      body: { scrollHeight: 500 },
      querySelectorAll: (sel: string) => (sel === ".card" ? [el] : []),
    };
    (globalThis as any).getComputedStyle = () => ({
      ...style,
      getPropertyValue: () => "",
    });
    try {
      const out = SCROLL_SAMPLE_SNIPPET({ selectors: [".card"], props });
      const styles = out.selectors[".card"][0].styles;
      expect(styles.backgroundImage).toBe('url("https://cdn.example/x.png")');
      expect(styles.maskImage).toBe("url(//cdn.example/mask.png)");
      expect(styles.borderImage).toBe('url("blob:https://cdn.example/id")');
      expect(styles.listStyleImage).toBe("url('/img/list.png')");
      expect(styles.cursor).toBe("url(https://cdn.example/c.cur) 4 4, auto");
      expect(styles.content).toBe('url("data:image/png")');
      expect(styles.backgroundColor).toBe("rgb(1, 2, 3)");
      expect(styles.transform).toBe("translateY(10px)");
      expect(styles.backgroundImage.length).toBeLessThanOrEqual(240);
      const json = JSON.stringify(styles);
      for (const secret of [
        "credentialprefix",
        longUser,
        longPass,
        "user:pass",
        "token=",
        "TOPSECRET",
        "#FRAG",
        "MASK",
        "BLOB",
        "LIST",
        "CUR",
        "DATASECRET",
      ]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("HOVER_PREPARE_SNIPPET and HOVER_SNAPSHOT_SNIPPET scrub long URL userinfo before clipping", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const longUser = "credentialprefix" + "u".repeat(300);
    const longPass = "p".repeat(300);
    const secretBg =
      'url("https://' +
      longUser +
      ":" +
      longPass +
      '@cdn.example/hover.png?token=HOVERSECRET#FRAG")';
    const attrs: Record<string, string> = {};
    const target: any = {
      tagName: "BUTTON",
      id: "btn",
      classList: [],
      getBoundingClientRect: () => ({ x: 100, y: 200, width: 200, height: 40 }),
      setAttribute(name: string, value: string) {
        attrs[name] = value;
      },
      getAttribute(name: string) {
        return attrs[name] ?? null;
      },
      removeAttribute(name: string) {
        delete attrs[name];
      },
      matches: (sel: string) => sel === ":hover",
      contains: () => false,
    };
    const fakeDoc: any = {
      querySelectorAll: (sel: string) => {
        if (sel === "[data-__probe_hover]") {
          return attrs["data-__probe_hover"] ? [target] : [];
        }
        if (sel === ".btn") return [target];
        return [];
      },
      querySelector: (sel: string) =>
        sel === "[data-__probe_hover]" && attrs["data-__probe_hover"] ? target : null,
      elementFromPoint: () => target,
    };
    (globalThis as any).document = fakeDoc;
    (globalThis as any).getComputedStyle = () => ({
      backgroundImage: secretBg,
      color: "rgb(1, 2, 3)",
      getPropertyValue: () => "",
    });
    try {
      const prep = HOVER_PREPARE_SNIPPET({
        selector: ".btn",
        index: 0,
        props: ["backgroundImage", "color"],
      });
      expect(prep.error).toBeUndefined();
      expect(prep.styles).toEqual({
        backgroundImage: 'url("https://cdn.example/hover.png")',
        color: "rgb(1, 2, 3)",
      });
      const snap = HOVER_SNAPSHOT_SNIPPET({ props: ["backgroundImage", "color"] });
      expect(snap).toEqual({
        styles: {
          backgroundImage: 'url("https://cdn.example/hover.png")',
          color: "rgb(1, 2, 3)",
        },
        hovered: true,
        occluded: false,
      });
      const json = JSON.stringify({ prep, snap });
      for (const secret of [
        "credentialprefix",
        longUser,
        longPass,
        "HOVERSECRET",
        "token=",
        "#FRAG",
      ]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("DUMP_COMPUTED_SNIPPET readStyle scrubs short and long URL userinfo before clipping", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const longUser = "credentialprefix" + "u".repeat(300);
    const longPass = "p".repeat(300);
    const root: any = {
      tagName: "DIV",
      id: "app",
      classList: [],
      textContent: "",
      children: [],
      parentElement: null,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 20 }),
    };
    (globalThis as any).document = {
      querySelectorAll: (sel: string) => (sel === "#app" ? [root] : []),
    };
    (globalThis as any).getComputedStyle = () => ({
      backgroundImage:
        'url("https://user:pass@cdn.example/short.png?token=SHORTSECRET#SHORTFRAG")',
      maskImage:
        'url("https://' +
        longUser +
        ":" +
        longPass +
        '@cdn.example/long.png?token=LONGSECRET#LONGFRAG")',
      color: "rgb(1, 2, 3)",
      getPropertyValue: () => "",
    });
    try {
      const out = DUMP_COMPUTED_SNIPPET({
        selector: "#app",
        depth: 1,
        maxNodes: 5,
        props: ["backgroundImage", "maskImage", "color"],
      });
      expect(out.error).toBeUndefined();
      const styles = out.nodes[0].styles;
      expect(styles.backgroundImage).toBe('url("https://cdn.example/short.png")');
      expect(styles.maskImage).toBe('url("https://cdn.example/long.png")');
      expect(styles.color).toBe("rgb(1, 2, 3)");
      expect(styles.maskImage.length).toBeLessThanOrEqual(240);
      const json = JSON.stringify(styles);
      for (const secret of [
        "credentialprefix",
        longUser,
        longPass,
        "user:pass",
        "token=",
        "SHORTSECRET",
        "SHORTFRAG",
        "LONGSECRET",
        "LONGFRAG",
      ]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("MEDIA_DOM_SNIPPET scrubs long URL userinfo/query/hash before clipping", () => {
    const prevDoc = (globalThis as any).document;
    const longUser = "credentialprefix" + "u".repeat(500);
    const longPass = "p".repeat(500);
    function mediaEl(tag: string, props: any = {}, attrs: Record<string, string> = {}) {
      const el: any = {
        tagName: tag.toUpperCase(),
        id: props.id ?? "",
        parentElement: null,
        children: [] as any[],
        getAttribute: (name: string) => attrs[name] ?? null,
        querySelectorAll: () => [],
        ...props,
      };
      return el;
    }
    const img = mediaEl(
      "img",
      {
        currentSrc:
          "https://" +
          longUser +
          ":" +
          longPass +
          "@cdn.example/hero.webp?token=CURSECRET#CURFRAG",
        src:
          "https://" +
          longUser +
          ":" +
          longPass +
          "@cdn.example/hero.jpg?token=SRCSECRET#SRCFRAG",
        naturalWidth: 1,
        naturalHeight: 1,
      },
      {
        srcset:
          "https://" +
          longUser +
          ":" +
          longPass +
          "@cdn.example/a.webp?token=SRCSETSECRET#SRCSETFRAG 1x, //user:pass@cdn.example/b.webp?token=SRCSET2SECRET 2x",
      },
    );
    const dataImg = mediaEl(
      "img",
      {
        id: "dataimg",
        currentSrc: ' "data:image/png;base64,DATASECRET" ',
        src: " 'data:image/png;base64,DATASECRET' ",
        naturalWidth: 1,
        naturalHeight: 1,
      },
      {},
    );
    const video = mediaEl(
      "video",
      {
        currentSrc: "blob:https://user:pass@cdn.example/id?token=BLOBSECRET#BLOBFRAG",
        duration: 1,
        videoWidth: 1,
        videoHeight: 1,
      },
      { poster: "//user:pass@cdn.example/poster.jpg?token=PROTOSECRET#PROTOFRAG" },
    );
    (globalThis as any).document = {
      querySelectorAll: (sel: string) =>
        sel === "img, video, audio" ? [img, dataImg, video] : [],
    };
    try {
      const out = MEDIA_DOM_SNIPPET();
      expect(out.elements[0].currentSrc).toBe("https://cdn.example/hero.webp");
      expect(out.elements[0].src).toBe("https://cdn.example/hero.jpg");
      expect(out.elements[0].srcset).toContain("https://cdn.example/a.webp 1x");
      expect(out.elements[0].srcset).toContain("//cdn.example/b.webp 2x");
      expect(out.elements[1].currentSrc).toBe("data:image/png");
      expect(out.elements[1].src).toBe("data:image/png");
      expect(out.elements[2].currentSrc).toBe("blob:https://cdn.example/id");
      expect(out.elements[2].poster).toBe("//cdn.example/poster.jpg");
      const json = JSON.stringify(out);
      for (const secret of [
        "credentialprefix",
        longUser,
        longPass,
        "user:pass",
        "token=",
        "CURSECRET",
        "CURFRAG",
        "SRCSECRET",
        "SRCFRAG",
        "SRCSETSECRET",
        "SRCSETFRAG",
        "SRCSET2SECRET",
        "BLOBSECRET",
        "BLOBFRAG",
        "PROTOSECRET",
        "PROTOFRAG",
        "DATASECRET",
      ]) {
        expect(json).not.toContain(secret);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  });
});

describe("probePage", () => {
  it("collects metrics, scroll samples with sticky + props, and reports overlays/final URL", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 2,
        scrollWidth: 1440,
        scrollHeight: 1200,
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      selectors: [".hero"],
      props: ["opacity", "background-color"],
      scroll: { from: 0, to: 300, step: 150 },
      sticky: true,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.url).toBe("https://example.com/");
    expect(result.finalUrl).toBe("https://example.com/final");
    expect(result.viewport).toEqual({ width: 1440, height: 900 });
    expect(result.devicePixelRatio).toBe(2);
    expect(result.scrollWidth).toBe(1440);
    expect(result.scrollHeight).toBe(1200);
    expect(result.overlaysDismissed).toEqual([]);
    expect(result.selectorErrors).toEqual([]);
    expect(result.selectorsTruncated).toBe(false);
    expect(result.scrollSamplesTruncated).toBe(false);
    expect(result.scrollMode).toBe("document");
    expect(result.scrollRoot).toBeUndefined();
    expect(result.stickyCount).toBe(1);
    expect(result.stickyTruncated).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(h.state.stickyDiscoverCalls).toBe(1);
    expect(h.state.scrollRootCalls).toBe(1);
    expect(result.scrollSamples.map((s) => s.scrollY)).toEqual([0, 150, 300]);
    expect(result.scrollSamples[0].sticky).toEqual([
      {
        selector: "header#top",
        tag: "header",
        rect: { x: 0, y: 0, width: 1440, height: 60 },
        top: "0px",
        offsets: { top: 0, right: 0, bottom: 840, left: 0 },
      },
    ]);
    expect(result.scrollSamples[0].selectors[".hero"][0].styles).toEqual({
      opacity: "1",
      "background-color": "v-background-color",
    });
    expect(result.scrollSamples[2].selectors[".hero"][0].styles.opacity).toBe("0.7");
    expect(result.hoverSamples).toEqual([]);
    expect(h.state.gotoArgs?.url).toBe("https://example.com");
    expect(h.state.gotoArgs?.options.waitUntil).toBe("load");
    expect(h.state.scrollToCalls[h.state.scrollToCalls.length - 1]).toBe(0);
    expect(h.state.closed).toBe(true);
  });

  it("caps selectors, props, scroll samples and hover samples and reports invalid selectors", async () => {
    const selectors = [".bad[[", ...Array.from({ length: 24 }, (_, i) => `.s${i}`)];
    const props = ["opacity", ...Array.from({ length: 39 }, (_, i) => `prop${i}`)];
    const hover = Array.from({ length: 12 }, (_, i) => ({ selector: `.h${i}` }));
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 30000,
      },
      invalidSelectors: [".bad[["],
      matchCounts: { ".s0": 15 },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      selectors,
      props,
      hover,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.selectorErrors).toEqual([
      { selector: ".bad[[", error: "SyntaxError: invalid selector" },
    ]);
    expect(result.selectorsTruncated).toBe(true);
    expect(result.scrollSamples.length).toBe(150);
    expect(result.scrollSamplesTruncated).toBe(true);
    expect(result.warning).toMatch(/150-sample cap/i);
    expect(result.scrollSamples[0].scrollY).toBe(0);
    expect(result.scrollSamples[149].scrollY).toBe(29100);
    const keys = Object.keys(result.scrollSamples[0].selectors);
    expect(keys).not.toContain(".bad[[");
    expect(keys).toContain(".s0");
    expect(keys).toContain(".s18");
    expect(keys).not.toContain(".s19");
    expect(keys.length).toBe(19);
    expect(result.scrollSamples[0].selectors[".s0"].length).toBe(10);
    const styles = result.scrollSamples[0].selectors[".s0"][0].styles;
    expect(Object.keys(styles).length).toBe(32);
    expect(styles).toHaveProperty("prop30");
    expect(styles).not.toHaveProperty("prop31");
    const firstSampleCall = h.state.evaluateCalls.find((c) => c.probe === "scroll-sample");
    expect(firstSampleCall?.arg.props.length).toBe(32);
    expect(result.hoverSamples.length).toBe(10);
    expect(result.hoverSamplesTruncated).toBe(true);
    expect(result.hoverSamples[0].selector).toBe(".h0");
    expect(result.hoverSamples[9].selector).toBe(".h9");
    expect(result.hoverSamples[0].error).toContain(".h0");
  });

  it("samples hover before/after styles and resets the pointer without clicking", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".btn#0": {
          rect: { x: 100, y: 200, width: 200, height: 40 },
          before: { opacity: "1", color: "rgb(0, 0, 0)", transform: "none" },
          after: {
            opacity: "1",
            color: "rgb(255, 0, 0)",
            transform: "matrix(1, 0, 0, 1, 8, 0)",
          },
        },
        ".card#1": {
          rect: { x: 300, y: 400, width: 80, height: 20 },
          before: { color: "rgb(1, 1, 1)" },
          after: { color: "rgb(2, 2, 2)" },
        },
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["opacity", "color", "transform"],
      hover: [
        { selector: ".btn" },
        { selector: ".card", index: 1 },
        { selector: ".missing" },
      ],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.hoverSamples).toHaveLength(3);
    expect(result.hoverSamples[0]).toEqual({
      selector: ".btn",
      index: 0,
      rect: { x: 100, y: 200, width: 200, height: 40 },
      changedProps: ["color", "transform"],
      before: { opacity: "1", color: "rgb(0, 0, 0)", transform: "none" },
      after: {
        opacity: "1",
        color: "rgb(255, 0, 0)",
        transform: "matrix(1, 0, 0, 1, 8, 0)",
      },
    });
    expect(result.hoverSamples[1]).toMatchObject({
      selector: ".card",
      index: 1,
      rect: { x: 300, y: 400, width: 80, height: 20 },
      changedProps: ["color"],
      before: { opacity: "", color: "rgb(1, 1, 1)", transform: "" },
      after: { opacity: "", color: "rgb(2, 2, 2)", transform: "" },
    });
    expect(result.hoverSamples[2].error).toContain(".missing");
    expect(result.hoverSamples[2].rect).toBeNull();
    expect(h.state.moves[0]).toEqual({ x: 200, y: 220 });
    expect(h.state.moves[h.state.moves.length - 1]).toEqual({ x: 0, y: 0 });
    expect(h.state.waits.filter((ms) => ms === 150)).toHaveLength(2);
    expect((h.page as any).click).toBeUndefined();
  });

  it("reports hover snapshot failures with before styles, empty diff and still resets/settles the pointer", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".btn#0": {
          rect: { x: 100, y: 200, width: 200, height: 40 },
          before: { color: "rgb(0, 0, 0)" },
          after: { color: "rgb(255, 0, 0)" },
        },
      },
      evaluateError: {
        probe: "hover-snapshot",
        message: "snapshot exploded https://user:pass@example.com/x?token=secret#frag",
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["color"],
      hover: [{ selector: ".btn" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.hoverSamples).toHaveLength(1);
    const sample = result.hoverSamples[0];
    expect(sample.selector).toBe(".btn");
    expect(sample.before).toEqual({ color: "rgb(0, 0, 0)" });
    expect(sample.after).toBeNull();
    expect(sample.changedProps).toEqual([]);
    expect(sample.error).toContain("snapshot exploded");
    expect(sample.error).not.toContain("user:pass");
    expect(sample.error).not.toContain("token=secret");
    expect(sample.error!.length).toBeLessThanOrEqual(500);
    expect(h.state.moves[h.state.moves.length - 1]).toEqual({ x: 0, y: 0 });
    const settleAt = h.state.waits.indexOf(350);
    const resetAt = h.state.waits.indexOf(150);
    expect(settleAt).toBeGreaterThanOrEqual(0);
    expect(resetAt).toBeGreaterThan(settleAt);
  });

  it("reports zero-sized hover targets as per-sample errors with before styles preserved", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".tiny#0": {
          rect: { x: 40, y: 50, width: 0, height: 0 },
          before: { color: "rgb(0, 0, 0)" },
          after: { color: "rgb(255, 0, 0)" },
        },
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["color"],
      hover: [{ selector: ".tiny" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const sample = result.hoverSamples[0];
    expect(sample.selector).toBe(".tiny");
    expect(sample.rect).toEqual({ x: 40, y: 50, width: 0, height: 0 });
    expect(sample.before).toEqual({ color: "rgb(0, 0, 0)" });
    expect(sample.after).toBeNull();
    expect(sample.changedProps).toEqual([]);
    expect(sample.error).toMatch(/zero-sized/i);
    expect(h.state.moves.some((m) => m.x === 40 && m.y === 50)).toBe(false);
    expect((h.page as any).click).toBeUndefined();
  });

  it("reports invisible hover targets as per-sample errors with before styles preserved", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".hidden#0": {
          rect: { x: 80, y: 90, width: 120, height: 30 },
          before: { color: "rgb(0, 0, 0)" },
          after: { color: "rgb(255, 0, 0)" },
          visible: false,
        },
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["color"],
      hover: [{ selector: ".hidden" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const sample = result.hoverSamples[0];
    expect(sample.before).toEqual({ color: "rgb(0, 0, 0)" });
    expect(sample.after).toBeNull();
    expect(sample.changedProps).toEqual([]);
    expect(sample.error).toMatch(/not visible/i);
    expect(h.state.moves.some((m) => m.x === 140 && m.y === 105)).toBe(false);
  });

  it("reports hover targets that fail :hover verification as per-sample errors", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".ghost#0": {
          rect: { x: 100, y: 200, width: 200, height: 40 },
          before: { color: "rgb(0, 0, 0)" },
          after: { color: "rgb(255, 0, 0)" },
        },
      },
      hoverVerificationFailures: [".ghost#0"],
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["color"],
      hover: [{ selector: ".ghost" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const sample = result.hoverSamples[0];
    expect(sample.before).toEqual({ color: "rgb(0, 0, 0)" });
    expect(sample.after).toBeNull();
    expect(sample.changedProps).toEqual([]);
    expect(sample.error).toMatch(/:hover state/i);
    expect(h.state.moves[0]).toEqual({ x: 200, y: 220 });
    expect(h.state.moves[h.state.moves.length - 1]).toEqual({ x: 0, y: 0 });
  });

  it("reports occluded hover targets as per-sample errors", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".covered#0": {
          rect: { x: 100, y: 200, width: 200, height: 40 },
          before: { color: "rgb(0, 0, 0)" },
          after: { color: "rgb(255, 0, 0)" },
        },
      },
      occludedHoverTargets: [".covered#0"],
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["color"],
      hover: [{ selector: ".covered" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const sample = result.hoverSamples[0];
    expect(sample.before).toEqual({ color: "rgb(0, 0, 0)" });
    expect(sample.after).toBeNull();
    expect(sample.changedProps).toEqual([]);
    expect(sample.error).toMatch(/occluded/i);
    expect(h.state.moves[0]).toEqual({ x: 200, y: 220 });
    expect(h.state.moves[h.state.moves.length - 1]).toEqual({ x: 0, y: 0 });
  });

  it("reports pointer action failures as redacted per-sample errors", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      hoverTargets: {
        ".btn#0": {
          rect: { x: 100, y: 200, width: 200, height: 40 },
          before: { color: "rgb(0, 0, 0)" },
          after: { color: "rgb(255, 0, 0)" },
        },
      },
    });
    const originalMove = h.page.mouse.move;
    h.page.mouse.move = async (x: number, y: number) => {
      if (x === 0 && y === 0) return originalMove(x, y);
      throw new Error("pointer blocked https://user:pass@example.com/x?token=secret#frag");
    };
    const result = await probePage("https://example.com", {
      loader: h.loader,
      overlays: "keep",
      props: ["color"],
      hover: [{ selector: ".btn" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const sample = result.hoverSamples[0];
    expect(sample.before).toEqual({ color: "rgb(0, 0, 0)" });
    expect(sample.after).toBeNull();
    expect(sample.changedProps).toEqual([]);
    expect(sample.error).toMatch(/pointer action failed/i);
    expect(sample.error).not.toContain("user:pass");
    expect(sample.error).not.toContain("token=secret");
    expect(h.state.moves[h.state.moves.length - 1]).toEqual({ x: 0, y: 0 });
  });

  it("marks media inventory truncated with a redacted domError when the DOM scan throws", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      evaluateError: {
        probe: "media",
        message: "media scan exploded https://user:pass@example.com/secret?token=secret#frag",
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      media: true,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.media?.elements).toEqual([]);
    expect(result.media?.domError).toContain("media scan exploded");
    expect(result.media?.domError).not.toContain("user:pass");
    expect(result.media?.domError).not.toContain("token=secret");
    expect(result.media?.domError!.length).toBeLessThanOrEqual(500);
    expect(result.media?.mediaTruncated).toBe(true);
    expect(result.mediaTruncated).toBe(true);
  });

  it("scrolls a detected inner scroll container in element mode and reports scrollY consistently", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      innerScroll: { label: "div#scroller", scrollHeight: 2000, clientHeight: 900 },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      scroll: { step: 300 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollMode).toBe("element");
    expect(result.scrollRoot).toBe("div#scroller");
    expect(result.scrollSamples.map((s) => s.scrollY)).toEqual([0, 300, 600, 900, 1100]);
    expect(result.scrollSamplesTruncated).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(h.state.windowScrollToCalls).toEqual([]);
    expect(h.state.elementScrollToCalls).toEqual([0, 300, 600, 900, 1100, 0]);
    const toCalls = h.state.evaluateCalls.filter((c) => c.probe === "scroll-to");
    expect(toCalls.every((c) => c.arg.mode === "element")).toBe(true);
    const sampleCalls = h.state.evaluateCalls.filter((c) => c.probe === "scroll-sample");
    expect(sampleCalls.every((c) => c.arg.mode === "element")).toBe(true);
    expect(h.state.scrollSizeCalls).toBeGreaterThanOrEqual(1);
  });

  it("extends the scroll plan when a lazy page grows and warns about growth", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 1800,
      },
      onScrollSample: (ctx) => {
        if (ctx.sampleIndex === 0) {
          ctx.info.scrollHeight = 2700;
        }
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      scroll: { step: 300 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples.map((s) => s.scrollY)).toEqual([
      0, 300, 600, 900, 1200, 1500, 1800,
    ]);
    expect(result.scrollSamplesTruncated).toBe(false);
    expect(result.scrollHeight).toBe(2700);
    expect(result.warning).toMatch(/height grew/i);
    expect(result.warning).toMatch(/extended/i);
  });

  it("caps dynamically growing pages at 150 samples and reports truncation/warning", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 1800,
      },
      onScrollSample: (ctx) => {
        ctx.info.scrollHeight = Math.round(ctx.scrollY) + 5000;
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      scroll: { step: 300 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples).toHaveLength(150);
    expect(result.scrollSamplesTruncated).toBe(true);
    expect(result.warning).toMatch(/height grew/i);
    expect(result.warning).toMatch(/150-sample cap/);
  });

  it("extends an explicit scroll.to plan toward the requested endpoint when the page grows", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 1800,
      },
      onScrollSample: (ctx) => {
        if (ctx.sampleIndex === 0) ctx.info.scrollHeight = 2700;
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      scroll: { to: 1200, step: 300 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples.map((s) => s.scrollY)).toEqual([0, 300, 600, 900, 1200]);
    expect(result.scrollSamplesTruncated).toBe(false);
    expect(result.warning).toMatch(/height grew/i);
    expect(result.warning).toMatch(/extended/i);
  });

  it("warns on growth and marks truncation when explicit scroll.steps cannot follow the page", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 1800,
      },
      onScrollSample: (ctx) => {
        if (ctx.sampleIndex === 0) ctx.info.scrollHeight = 2700;
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      scroll: { steps: 4 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples.map((s) => s.scrollY)).toEqual([0, 300, 600, 900]);
    expect(result.scrollSamplesTruncated).toBe(true);
    expect(result.warning).toMatch(/height grew/i);
    expect(result.warning).toMatch(/scroll\.steps/);
  });

  it("warns when the page cannot scroll and the plan asks for multiple samples", async () => {
    const staticInfo = {
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 900,
    };
    const h = makeHarness({ info: staticInfo });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      scroll: { steps: 3 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples.map((s) => s.scrollY)).toEqual([0, 0, 0]);
    expect(result.scrollSamplesTruncated).toBe(false);
    expect(result.warning).toMatch(/does not scroll/i);
    expect(result.warning).toMatch(/max scroll 0px/i);

    const h2 = makeHarness({ info: staticInfo });
    const single = await probePage("https://example.com", {
      loader: h2.loader,
      scroll: { steps: 1 },
      settleMs: 0,
    });
    expect("error" in single).toBe(false);
    if ("error" in single) return;
    expect(single.scrollSamples).toHaveLength(1);
    expect(single.warning).toBeUndefined();
    expect(single.scrollMode).toBe("document");
  });

  it("discovers sticky elements once per probe and reports sticky caps", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 1800,
      },
      stickyDiscovery: { count: 20, truncated: true },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      sticky: true,
      scroll: { step: 300 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples).toHaveLength(4);
    expect(result.stickyCount).toBe(20);
    expect(result.stickyTruncated).toBe(true);
    expect(result.scrollSamples.every((s) => s.sticky?.length === 20)).toBe(true);
    expect(h.state.stickyDiscoverCalls).toBe(1);
    expect(h.state.evaluateCalls.filter((c) => c.probe === "sticky-discover")).toHaveLength(1);
  });

  it("dismisses overlays via the shared helper by default, keeps them when asked, and presses Escape once when clicks occur", async () => {
    const info = {
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 900,
    };
    const labels = ['button#close "Close"', 'button#reject-all "Reject all"'];
    const h1 = makeHarness({
      info,
      dismissQueue: [{ dismissed: labels, attempted: 2 }],
    });
    const r1 = await probePage("https://example.com", {
      loader: h1.loader,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in r1).toBe(false);
    if (!("error" in r1)) {
      expect(r1.overlaysDismissed).toEqual(labels);
    }
    expect(h1.state.dismissCalls).toBe(1);
    expect(h1.state.keyPresses).toEqual(["Escape"]);

    const h2 = makeHarness({ info, dismissQueue: [{ dismissed: ["Close"], attempted: 1 }] });
    const r2 = await probePage("https://example.com", {
      loader: h2.loader,
      overlays: "keep",
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in r2).toBe(false);
    if (!("error" in r2)) expect(r2.overlaysDismissed).toEqual([]);
    expect(h2.state.dismissCalls).toBe(0);
    expect(h2.state.keyPresses).toEqual([]);

    const h3 = makeHarness({
      info,
      dismissQueue: [{ dismissed: [], attempted: 0 }],
    });
    const r3 = await probePage("https://example.com", {
      loader: h3.loader,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in r3).toBe(false);
    if (!("error" in r3)) expect(r3.overlaysDismissed).toEqual([]);
    expect(h3.state.dismissCalls).toBe(1);
    expect(h3.state.keyPresses).toEqual([]);
  });

  it("inventories media response metadata and DOM media elements without reading bodies", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      responses: [
        {
          url: "https://example.com/hero.webp",
          status: 200,
          type: "image",
          headers: { "Content-Type": "image/webp", "Content-Length": "12345" },
        },
        {
          url: "https://example.com/clip.mp4",
          status: 206,
          type: "media",
          headers: { "content-type": "video/mp4", "content-length": "999" },
        },
      ],
      mediaElements: [
        {
          selector: "main > img",
          tag: "img",
          currentSrc: "https://example.com/hero.webp",
          src: "https://example.com/hero.jpg",
          naturalWidth: 1200,
          naturalHeight: 800,
        },
        {
          selector: "main > video",
          tag: "video",
          currentSrc: "https://example.com/clip.mp4",
          duration: 12.5,
          videoWidth: 1920,
          videoHeight: 1080,
          sources: [
            {
              selector: "main > video > source:nth-of-type(1)",
              src: "https://example.com/clip.mp4",
              type: "video/mp4",
            },
          ],
        },
      ],
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      media: true,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.media?.responses).toEqual([
      {
        url: "https://example.com/hero.webp",
        resourceType: "image",
        status: 200,
        contentType: "image/webp",
        contentLength: 12345,
      },
      {
        url: "https://example.com/clip.mp4",
        resourceType: "media",
        status: 206,
        contentType: "video/mp4",
        contentLength: 999,
      },
    ]);
    expect(result.media?.elements).toEqual([
      {
        selector: "main > img",
        tag: "img",
        currentSrc: "https://example.com/hero.webp",
        src: "https://example.com/hero.jpg",
        naturalWidth: 1200,
        naturalHeight: 800,
      },
      {
        selector: "main > video",
        tag: "video",
        currentSrc: "https://example.com/clip.mp4",
        duration: 12.5,
        videoWidth: 1920,
        videoHeight: 1080,
        sources: [
          {
            selector: "main > video > source:nth-of-type(1)",
            src: "https://example.com/clip.mp4",
            type: "video/mp4",
          },
        ],
      },
    ]);
    expect(result.media?.mediaTruncated).toBe(false);
    expect(result.mediaTruncated).toBe(false);
    expect(h.state.responseOffCalls).toBe(1);
    expect(h.state.responseListeners.length).toBe(0);
  });

  it("caps media responses at 200, DOM elements at 100, and sets mediaTruncated", async () => {
    const responses = Array.from({ length: 205 }, (_, i) => ({
      url: `https://example.com/a${i}.png`,
      type: "image",
      headers: { "content-type": "image/png" },
    }));
    const mediaElements = Array.from({ length: 105 }, (_, i) => ({
      selector: `img:nth-of-type(${i + 1})`,
      tag: "img",
      currentSrc: `https://example.com/a${i}.png`,
      src: `https://example.com/a${i}.png`,
      naturalWidth: 10,
      naturalHeight: 10,
    }));
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      responses,
      mediaElements,
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      media: true,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.media?.responses.length).toBe(200);
    expect(result.media?.elements.length).toBe(100);
    expect(result.media?.mediaTruncated).toBe(true);
    expect(result.mediaTruncated).toBe(true);
  });

  it("passes proxyServer to launch and uses an empty launch object otherwise", async () => {
    const info = {
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 900,
    };
    const proxied = makeHarness({ info });
    await probePage("https://example.com", {
      loader: proxied.loader,
      proxyServer: "http://127.0.0.1:9",
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect(proxied.state.launchOptions).toEqual({
      proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });

    const direct = makeHarness({ info });
    await probePage("https://example.com", {
      loader: direct.loader,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect(direct.state.launchOptions).toEqual({
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
  });

  it("normalizes navigation/evaluate/loader errors and always closes the browser", async () => {
    const gotoFail = makeHarness({ gotoError: new Error("net::ERR_FAILED") });
    const r1 = await probePage("https://example.com", {
      loader: gotoFail.loader,
      settleMs: 0,
    });
    expect("error" in r1).toBe(true);
    if ("error" in r1) expect(r1.error).toContain("net::ERR_FAILED");
    expect(gotoFail.state.closed).toBe(true);

    const evalFail = makeHarness({
      evaluateError: { probe: "info", message: "evaluate exploded" },
    });
    const r2 = await probePage("https://example.com", {
      loader: evalFail.loader,
      settleMs: 0,
    });
    expect("error" in r2).toBe(true);
    if ("error" in r2) expect(r2.error).toContain("evaluate exploded");
    expect(evalFail.state.closed).toBe(true);

    const loaderFail = makeHarness({ loaderError: new Error("no playwright installed") });
    const r3 = await probePage("https://example.com", { loader: loaderFail.loader });
    expect("error" in r3).toBe(true);
    if ("error" in r3) expect(r3.error).toContain("no playwright installed");
    expect(loaderFail.state.launchOptions).toBeUndefined();
  });

  it("redacts credentials, query tokens, hashes and data payloads from returned URLs", async () => {
    const h = makeHarness({
      finalUrl: "https://user:pass@final.example/landed?token=final#frag",
      responses: [
        {
          url: "https://user:secret@cdn.example.com/a.png?token=response#h",
          type: "image",
          headers: {},
        },
      ],
      mediaElements: [
        {
          selector: "main > img",
          tag: "img",
          currentSrc: "data:image/png;base64,TOPSECRET",
          src: "https://user:secret@cdn.example.com/img.jpg?token=src#x",
          srcset:
            "https://cdn.example.com/a.png?token=one 1x, https://user:pass@cdn.example.com/b.png?token=two 2x, data:image/png;base64,TOPSECRET 3x",
          naturalWidth: 1,
          naturalHeight: 1,
        },
        {
          selector: "main > video",
          tag: "video",
          currentSrc: "https://cdn.example.com/clip.mp4?token=video",
          poster: "https://cdn.example.com/poster.jpg?token=poster#x",
          sources: [
            {
              selector: "main > video > source",
              src: "https://cdn.example.com/v.mp4?token=source",
              srcset:
                "https://cdn.example.com/v.mp4?token=a 1x, data:video/mp4;base64,SECRET 2x",
            },
          ],
        },
      ],
    });
    const result = await probePage("https://user:pass@example.com/start?token=start#frag", {
      loader: h.loader,
      media: true,
      settleMs: 0,
      scroll: { steps: 1 },
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.url).toBe("https://example.com/start");
    expect(result.finalUrl).toBe("https://final.example/landed");
    expect(result.media?.responses[0].url).toBe("https://cdn.example.com/a.png");
    const [img, video] = result.media?.elements ?? [];
    expect(img.currentSrc).toBe("data:image/png");
    expect(img.src).toBe("https://cdn.example.com/img.jpg");
    expect(img.srcset).toBe(
      "https://cdn.example.com/a.png 1x, https://cdn.example.com/b.png 2x, data:image/png 3x",
    );
    expect(video.currentSrc).toBe("https://cdn.example.com/clip.mp4");
    expect(video.poster).toBe("https://cdn.example.com/poster.jpg");
    expect(video.sources?.[0].src).toBe("https://cdn.example.com/v.mp4");
    expect(video.sources?.[0].srcset).toBe(
      "https://cdn.example.com/v.mp4 1x, data:video/mp4 2x",
    );
    const json = JSON.stringify(result);
    for (const secret of ["user:pass", "user:secret", "token=", "#frag", "#x", "TOPSECRET", "SECRET"]) {
      expect(json).not.toContain(secret);
    }
  });

  it("redacts URLs and caps error messages", async () => {
    const urlErr = makeHarness({
      gotoError: new Error("nav failed at https://user:pass@example.com/x?token=secret#frag"),
    });
    const r1 = await probePage("https://example.com", { loader: urlErr.loader, settleMs: 0 });
    expect("error" in r1).toBe(true);
    if ("error" in r1) {
      expect(r1.error).toContain("https://example.com/x");
      expect(r1.error).not.toContain("user:pass");
      expect(r1.error).not.toContain("token=secret");
      expect(r1.error).not.toContain("#frag");
    }

    const longErr = makeHarness({
      evaluateError: {
        probe: "info",
        message: "boom https://user:pass@example.com/y?token=secret " + "x".repeat(800),
      },
    });
    const r2 = await probePage("https://example.com", { loader: longErr.loader, settleMs: 0 });
    expect("error" in r2).toBe(true);
    if ("error" in r2) {
      expect(r2.error.length).toBe(500);
      expect(r2.error).toContain("https://example.com/y");
      expect(r2.error).not.toContain("user:pass");
      expect(r2.error).not.toContain("token=secret");
    }
  });

  it("caps aggregate serialized scroll samples near 4M chars and marks truncation", async () => {
    const selectors = Array.from({ length: 20 }, (_, i) => `.s${i}`);
    const matchCounts: Record<string, number> = {};
    for (const selector of selectors) matchCounts[selector] = 10;
    const props = Array.from({ length: 32 }, (_, i) => "p".repeat(60) + i);
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 30000,
      },
      matchCounts,
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      selectors,
      props,
      scroll: { steps: 150 },
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples.length).toBeGreaterThan(0);
    expect(result.scrollSamples.length).toBeLessThan(150);
    expect(result.scrollSamplesTruncated).toBe(true);
    expect(result.warning).toMatch(/sample budget/i);
    expect(JSON.stringify(result.scrollSamples).length).toBeLessThanOrEqual(4_000_000);
    const sampleCalls = h.state.evaluateCalls.filter((c) => c.probe === "scroll-sample");
    expect(sampleCalls.length).toBeLessThanOrEqual(result.scrollSamples.length + 1);
  });

  it("redacts URL-like values in scroll/hover styles and raw media data URLs", async () => {
    const h = makeHarness({
      info: {
        viewport: { width: 1440, height: 900 },
        devicePixelRatio: 1,
        scrollWidth: 1440,
        scrollHeight: 900,
      },
      scrollStyles: {
        backgroundImage: 'url("https://user:pass@cdn.example/scroll.png?token=scroll#frag")',
      },
      hoverTargets: {
        "#bg#0": {
          rect: { x: 10, y: 20, width: 100, height: 50 },
          before: {
            backgroundImage: 'url("https://user:pass@cdn.example/before.png?token=b#frag")',
            maskImage: "url(https://user:pass@cdn.example/mask.png?token=m)",
            borderImage: "url(blob:https://user:pass@cdn.example/id?token=blob)",
            listStyleImage: 'url("/img/list.png?token=list#x")',
            cursor: "url(https://user:pass@cdn.example/c.cur?token=cur) 4 4, auto",
          },
          after: {
            backgroundImage: 'url("https://user:pass@cdn.example/after.png?token=a#frag")',
            maskImage: "url(https://user:pass@cdn.example/mask.png?token=m)",
            borderImage: "url(blob:https://user:pass@cdn.example/id?token=blob)",
            listStyleImage: 'url("/img/list.png?token=list#x")',
            cursor: "url(https://user:pass@cdn.example/c.cur?token=cur) 4 4, auto",
          },
        },
      },
      mediaElements: [
        {
          selector: "main > img",
          tag: "img",
          currentSrc: '  "data:image/png;base64,TOPSECRET"  ',
          src: " 'data:image/png;base64,SRCSECRET' ",
          poster: ' "data:image/png;base64,POSTERSECRET" ',
          srcset:
            ' "data:image/png;base64,SSSECRET" 1x, https://user:pass@cdn.example/a.png?token=ss 2x',
          naturalWidth: 1,
          naturalHeight: 1,
        },
      ],
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      selectors: [".x"],
      props: [
        "backgroundImage",
        "maskImage",
        "borderImage",
        "listStyleImage",
        "cursor",
      ],
      scroll: { steps: 1 },
      hover: [{ selector: "#bg" }],
      media: true,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples[0].selectors[".x"][0].styles.backgroundImage).toBe(
      'url("https://cdn.example/scroll.png")',
    );
    const hover = result.hoverSamples[0];
    expect(hover.before).toEqual({
      backgroundImage: 'url("https://cdn.example/before.png")',
      maskImage: "url(https://cdn.example/mask.png)",
      borderImage: "url(blob:https://cdn.example/id)",
      listStyleImage: 'url("/img/list.png")',
      cursor: "url(https://cdn.example/c.cur) 4 4, auto",
    });
    expect(hover.after?.backgroundImage).toBe('url("https://cdn.example/after.png")');
    expect(hover.changedProps).toEqual(["backgroundImage"]);
    const img = result.media?.elements[0];
    expect(img?.currentSrc).toBe("data:image/png");
    expect(img?.src).toBe("data:image/png");
    expect(img?.poster).toBe("data:image/png");
    expect(img?.srcset).toBe("data:image/png 1x, https://cdn.example/a.png 2x");
    const json = JSON.stringify(result);
    for (const secret of [
      "user:pass",
      "token=",
      "#frag",
      "TOPSECRET",
      "SRCSECRET",
      "POSTERSECRET",
      "SSSECRET",
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it("returns the shared Playwright install hint for default-loader failures and preserves injected loader errors", async () => {
    vi.resetModules();
    vi.doMock("playwright", () => {
      throw new Error("Cannot find package 'playwright'");
    });
    try {
      const mod = await import("../src/page-probe.js");
      expect(await mod.probePage("https://example.com")).toEqual({ error: CAPTURE_INSTALL_HINT });
      expect(
        await mod.dumpComputed("https://example.com", { selector: ".x" }),
      ).toEqual({ error: CAPTURE_INSTALL_HINT });
    } finally {
      vi.doUnmock("playwright");
      vi.resetModules();
    }

    vi.doMock("playwright", () => ({
      chromium: {
        launch: async () => {
          throw new Error("browser executable missing");
        },
      },
    }));
    try {
      const mod = await import("../src/page-probe.js");
      expect(await mod.probePage("https://example.com")).toEqual({ error: CAPTURE_INSTALL_HINT });
      expect(
        await mod.dumpComputed("https://example.com", { selector: ".x" }),
      ).toEqual({ error: CAPTURE_INSTALL_HINT });
    } finally {
      vi.doUnmock("playwright");
      vi.resetModules();
    }

    const injectedLoader = await probePage("https://example.com", {
      loader: async () => {
        throw new Error("injected loader boom https://user:pass@example.com/x?token=secret");
      },
    });
    expect("error" in injectedLoader).toBe(true);
    if ("error" in injectedLoader) {
      expect(injectedLoader.error).toContain("injected loader boom");
      expect(injectedLoader.error).toContain("https://example.com/x");
      expect(injectedLoader.error).not.toContain("user:pass");
      expect(injectedLoader.error).not.toContain("token=secret");
      expect(injectedLoader.error).not.toBe(CAPTURE_INSTALL_HINT);
    }
    const injectedLaunch = await probePage("https://example.com", {
      loader: async () => ({
        chromium: {
          launch: async () => {
            throw new Error("injected launch boom");
          },
        },
      }),
    });
    expect("error" in injectedLaunch).toBe(true);
    if ("error" in injectedLaunch) {
      expect(injectedLaunch.error).toContain("injected launch boom");
      expect(injectedLaunch.error).not.toBe(CAPTURE_INSTALL_HINT);
    }
  });
});

describe("dumpComputed", () => {
  it("applies selector, clamps depth/maxNodes/props, maps nodes, and passes proxyServer", async () => {
    const h = makeHarness({
      dump: (arg: any) => {
        const styles: Record<string, string> = {};
        for (const p of arg.props) styles[p] = "v-" + p;
        return {
          count: 2,
          rootsDumped: 1,
          truncated: true,
          nodes: [
            {
              path: "div.card > span:nth-of-type(1)",
              tag: "SPAN",
              id: "label",
              classes: ["a", "b"],
              rect: { x: 1, y: 2, width: 30, height: 40 },
              text: "Hello",
              html: "<span>Hello</span>",
              styles,
            },
          ],
        };
      },
    });
    const props = [
      "opacity",
      "background-color",
      ...Array.from({ length: 40 }, (_, i) => `custom${i}`),
    ];
    const result = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: "  .card  ",
      depth: 99,
      maxNodes: 9999,
      props,
      includeHtml: true,
      proxyServer: "http://127.0.0.1:9",
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.url).toBe("https://example.com/");
    expect(result.finalUrl).toBe("https://example.com/final");
    expect(result.selector).toBe(".card");
    expect(result.count).toBe(2);
    expect(result.rootsDumped).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.overlaysDismissed).toEqual([]);
    expect(result.nodes).toHaveLength(1);
    expect(result.nodes[0]).toMatchObject({
      path: "div.card > span:nth-of-type(1)",
      tag: "span",
      id: "label",
      classes: ["a", "b"],
      rect: { x: 1, y: 2, width: 30, height: 40 },
      text: "Hello",
      html: "<span>Hello</span>",
    });
    expect(result.nodes[0].styles.opacity).toBe("v-opacity");
    expect(result.nodes[0].styles["background-color"]).toBe("v-background-color");
    expect(Object.keys(result.nodes[0].styles).length).toBe(32);
    expect(h.state.dumpArg.selector).toBe(".card");
    expect(h.state.dumpArg.depth).toBe(12);
    expect(h.state.dumpArg.maxNodes).toBe(500);
    expect(h.state.dumpArg.props.length).toBe(32);
    expect(h.state.dumpArg.includeHtml).toBe(true);
    expect(h.state.launchOptions).toEqual({
      proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
      args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    expect(h.state.closed).toBe(true);
  });

  it("uses defaults, reports missing/invalid selectors, and rejects empty selectors", async () => {
    const h = makeHarness();
    const defaults = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".card",
      settleMs: 0,
    });
    expect("error" in defaults).toBe(false);
    expect(h.state.dumpArg.depth).toBe(2);
    expect(h.state.dumpArg.maxNodes).toBe(200);
    expect(h.state.dumpArg.includeHtml).toBe(false);
    expect(h.state.dumpArg.props).toEqual([
      "opacity",
      "transform",
      "position",
      "top",
      "fontSize",
      "color",
      "backgroundColor",
      "zIndex",
    ]);
    expect(defaults.nodes[0].html).toBeUndefined();
    expect(defaults.rootsDumped).toBe(1);

    const missing = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".missing",
      settleMs: 0,
    });
    expect("error" in missing).toBe(true);
    if ("error" in missing) expect(missing.error).toContain(".missing");

    const invalid = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".invalid[[",
      settleMs: 0,
    });
    expect("error" in invalid).toBe(true);
    if ("error" in invalid) expect(invalid.error).toContain(".invalid[[");
    expect(h.state.closed).toBe(true);

    const blankHarness = makeHarness();
    const blank = await dumpComputed("https://example.com", {
      loader: blankHarness.loader,
      selector: "   ",
    });
    expect("error" in blank).toBe(true);
    if ("error" in blank) expect(blank.error).toContain("Missing selector");
    expect(blankHarness.state.launchOptions).toBeUndefined();
  });

  it("redacts finalUrl and error messages for dumpComputed", async () => {
    const h = makeHarness({
      finalUrl: "https://user:pass@example.com/final?token=secret#frag",
    });
    const ok = await dumpComputed("https://user:pass@example.com/start?token=start#frag", {
      loader: h.loader,
      selector: ".card",
      settleMs: 0,
    });
    expect("error" in ok).toBe(false);
    if ("error" in ok) return;
    expect(ok.url).toBe("https://example.com/start");
    expect(ok.finalUrl).toBe("https://example.com/final");

    const errHarness = makeHarness({
      dump: () => ({
        count: 0,
        truncated: false,
        nodes: [],
        error: "bad https://user:pass@example.com/err?token=secret#frag",
      }),
    });
    const err = await dumpComputed("https://example.com", {
      loader: errHarness.loader,
      selector: ".card",
      settleMs: 0,
    });
    expect("error" in err).toBe(true);
    if ("error" in err) {
      expect(err.error).toContain("https://example.com/err");
      expect(err.error).not.toContain("user:pass");
      expect(err.error).not.toContain("token=secret");
      expect(err.error).not.toContain("#frag");
      expect(err.error.length).toBeLessThanOrEqual(500);
    }
  });

  it("marks truncated when matched roots are skipped and preserves rootsDumped", async () => {
    const rootNode = {
      path: "div",
      tag: "div",
      classes: [],
      rect: { x: 0, y: 0, width: 10, height: 10 },
      styles: { opacity: "1" },
      extra: "ignored",
    };
    const h = makeHarness({
      dump: () => ({
        count: 3,
        rootsDumped: 1,
        truncated: false,
        nodes: [rootNode],
      }),
    });
    const result = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".card",
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.count).toBe(3);
    expect(result.rootsDumped).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.nodes).toHaveLength(1);
  });

  it("caps aggregate serialized dumpComputed nodes near 4M chars and marks truncation", async () => {
    const props = Array.from({ length: 32 }, (_, i) => "q".repeat(60) + i);
    const styles: Record<string, string> = {};
    for (const p of props) styles[p] = "v".repeat(240);
    const makeNode = () => ({
      path: "p".repeat(240),
      tag: "div",
      id: "",
      classes: Array.from({ length: 20 }, () => "c".repeat(60)),
      rect: { x: 1, y: 2, width: 3, height: 4 },
      text: "t".repeat(200),
      html: "<div>" + "h".repeat(500) + "</div>",
      styles,
    });
    const rawNodes = Array.from({ length: 500 }, () => makeNode());
    const h = makeHarness({
      dump: () => ({ count: 500, truncated: false, nodes: rawNodes }),
    });
    const result = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".card",
      maxNodes: 500,
      props,
      includeHtml: true,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.nodes.length).toBeGreaterThan(0);
    expect(result.nodes.length).toBeLessThan(500);
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result.nodes).length).toBeLessThanOrEqual(4_000_000);
  });

  it("does not overstate rootsDumped when the aggregate node budget drops later roots", async () => {
    const props = Array.from({ length: 32 }, (_, i) => "q".repeat(60) + i);
    const styles: Record<string, string> = {};
    for (const p of props) styles[p] = "v".repeat(240);
    const makeNode = (rootIndex: number) => ({
      rootIndex,
      path: "p".repeat(240),
      tag: "div",
      id: "",
      classes: Array.from({ length: 20 }, () => "c".repeat(60)),
      rect: { x: 1, y: 2, width: 3, height: 4 },
      text: "t".repeat(200),
      html: "<div>" + "h".repeat(500) + "</div>",
      styles,
    });
    const rawNodes = [
      ...Array.from({ length: 220 }, () => makeNode(0)),
      ...Array.from({ length: 200 }, () => makeNode(1)),
      ...Array.from({ length: 80 }, () => makeNode(2)),
    ];
    const h = makeHarness({
      dump: () => ({ count: 3, rootsDumped: 3, truncated: false, nodes: rawNodes }),
    });
    const result = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".card",
      maxNodes: 500,
      props,
      includeHtml: true,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.nodes.length).toBeGreaterThan(220);
    expect(result.nodes.length).toBeLessThan(420);
    const returnedRoots = new Set(
      rawNodes.slice(0, result.nodes.length).map((node) => node.rootIndex),
    );
    expect(returnedRoots.size).toBe(2);
    expect(result.rootsDumped).toBe(returnedRoots.size);
    expect(result.truncated).toBe(true);
  });

  it("redacts URL-like values in node styles, text and html", async () => {
    const h = makeHarness({
      dump: () => ({
        count: 1,
        rootsDumped: 1,
        truncated: false,
        nodes: [
          {
            path: "div#hero",
            tag: "DIV",
            id: "hero",
            classes: ["card"],
            rect: { x: 1, y: 2, width: 30, height: 40 },
            text:
              'Visit https://user:pass@example.com/page?token=text#frag and data:text/html,<b>"x"</b>?token=data\nLine2',
            html:
              '<div style="background-image:url(https://user:pass@cdn.example/bg.png?token=bg#f)"><img src="https://user:pass@cdn.example/i.png?token=img"></div>',
            styles: {
              backgroundImage: 'url("https://user:pass@cdn.example/bg2.png?token=bg2#frag")',
              cursor: "url(https://user:pass@cdn.example/c.cur?token=cur) 4 4, auto",
              maskImage: "url(https://user:pass@cdn.example/m.png?token=mask)",
              borderImage: 'url("https://user:pass@cdn.example/b.png?token=border")',
              listStyleImage: "url(https://user:pass@cdn.example/l.png?token=list)",
            },
          },
        ],
      }),
    });
    const result = await dumpComputed("https://example.com", {
      loader: h.loader,
      selector: ".card",
      props: ["backgroundImage", "cursor", "maskImage", "borderImage", "listStyleImage"],
      includeHtml: true,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const node = result.nodes[0];
    expect(node.styles).toEqual({
      backgroundImage: 'url("https://cdn.example/bg2.png")',
      cursor: "url(https://cdn.example/c.cur) 4 4, auto",
      maskImage: "url(https://cdn.example/m.png)",
      borderImage: 'url("https://cdn.example/b.png")',
      listStyleImage: "url(https://cdn.example/l.png)",
    });
    expect(node.text).toContain("https://example.com/page");
    expect(node.text).toContain("data:text/html");
    expect(node.text).toContain("Line2");
    expect(node.text?.length).toBeLessThanOrEqual(200);
    expect(node.html).toContain("https://cdn.example/bg.png");
    expect(node.html).toContain("https://cdn.example/i.png");
    expect(node.html?.length).toBeLessThanOrEqual(500);
    const json = JSON.stringify(result);
    for (const secret of [
      "user:pass",
      "token=",
      "#frag",
      "?token",
      "<b>",
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it("normalizeStyles still redacts long URL userinfo/query from host-side values", async () => {
    const longUser = "credentialprefix" + "u".repeat(300);
    const longPass = "p".repeat(300);
    const secret = (name: string, token: string) =>
      'url("https://' +
      longUser +
      ":" +
      longPass +
      "@cdn.example/" +
      name +
      ".png?token=" +
      token +
      '#FRAG")';
    const h = makeHarness({
      scrollStyles: { backgroundImage: secret("scroll", "HOSTSECRET") },
      hoverTargets: {
        "#bg#0": {
          rect: { x: 10, y: 20, width: 100, height: 50 },
          before: { backgroundImage: secret("scroll", "HOSTSECRET") },
          after: { backgroundImage: secret("after", "AFTERSECRET") },
        },
      },
    });
    const result = await probePage("https://example.com", {
      loader: h.loader,
      selectors: [".x"],
      props: ["backgroundImage"],
      scroll: { steps: 1 },
      hover: [{ selector: "#bg" }],
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.scrollSamples[0].selectors[".x"][0].styles.backgroundImage).toBe(
      'url("https://cdn.example/scroll.png")',
    );
    expect(result.hoverSamples[0].before?.backgroundImage).toBe(
      'url("https://cdn.example/scroll.png")',
    );
    expect(result.hoverSamples[0].after?.backgroundImage).toBe(
      'url("https://cdn.example/after.png")',
    );
    const json = JSON.stringify(result);
    for (const secretText of [
      "credentialprefix",
      longUser,
      longPass,
      "user:pass",
      "token=",
      "HOSTSECRET",
      "AFTERSECRET",
      "#FRAG",
    ]) {
      expect(json).not.toContain(secretText);
    }
  });
});
