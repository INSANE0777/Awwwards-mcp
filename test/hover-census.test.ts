import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTIVE_ANIMS_SNIPPET,
  HOVER_PROPS,
  HOVER_RULES_SNIPPET,
  HOVER_SNAPSHOT_SNIPPET,
  HOVER_TARGETS_CLEANUP_SNIPPET,
  HOVER_TARGETS_SNAPSHOT_SNIPPET,
  diffHoverStyles,
  captureHoverCensus,
} from "../src/hover-census.js";

describe("HOVER_PROPS", () => {
  it("is exactly the 13 observed properties", () => {
    expect(HOVER_PROPS).toEqual([
      "transform",
      "color",
      "backgroundColor",
      "opacity",
      "filter",
      "boxShadow",
      "letterSpacing",
      "borderRadius",
      "clipPath",
      "scale",
      "translate",
      "fill",
      "stroke",
    ]);
  });
});

describe("diffHoverStyles", () => {
  it("detects transform/color/boxShadow changes + transitionMs 300 from '0.3s' + easing null", () => {
    const before: Record<string, string | null> = {};
    for (const p of HOVER_PROPS) before[p] = "rgb(0, 0, 0)";
    before.transform = "none";
    before.boxShadow = "none";
    before.__transitionDuration = "0s";
    before.__transitionTimingFunction = "ease";
    const after = {
      ...before,
      transform: "matrix(1, 0, 0, 1, 8, 0)",
      color: "rgb(255, 0, 0)",
      boxShadow: "rgba(0, 0, 0, 0.2) 0px 4px 8px 0px",
      __transitionDuration: "0.3s",
    };
    const d = diffHoverStyles(before, after);
    expect(d.changedProps).toEqual(["transform", "color", "boxShadow"]);
    expect(d.transitionMs).toBe(300);
    expect(d.easing).toBe(null);
  });

  it("returns an empty diff when given the same object twice", () => {
    const s: Record<string, string | null> = { transform: "none", color: "rgb(1, 2, 3)" };
    expect(diffHoverStyles(s, s)).toEqual({
      changedProps: [],
      transitionMs: null,
      easing: null,
    });
  });
});

function makeEl(tag: string, opts?: { rect?: { width: number; height: number } }) {
  const attrs: Record<string, string> = {};
  const el: any = {
    tagName: tag.toUpperCase(),
    id: "",
    attrs,
    setAttribute(name: string, value: string) {
      attrs[name] = value;
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    removeAttribute(name: string) {
      delete attrs[name];
    },
  };
  if (opts?.rect) el.getBoundingClientRect = () => opts.rect;
  return el;
}

function rulesDoc(rules: string[], pools: Record<string, any[]>) {
  const calls: string[] = [];
  const doc = {
    styleSheets: [
      {
        cssRules: rules.map((selectorText) => ({ selectorText, cssText: "" })),
      },
    ],
    querySelectorAll(sel: string) {
      calls.push(sel);
      return pools[sel] ?? [];
    },
  };
  return { doc, calls };
}

function withDocument<T>(doc: any, fn: () => T): T {
  const previous = (globalThis as any).document;
  (globalThis as any).document = doc;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = previous;
  }
}

describe("HOVER_RULES_SNIPPET / HOVER_SNAPSHOT_SNIPPET", () => {
  it("are self-contained browser functions (serializable, no arrows)", () => {
    // Plain function expressions like SCROLL_CENSUS_SNIPPET — page.evaluate
    // re-serializes the source, so no arrows and no outer closure refs.
    expect(String(HOVER_RULES_SNIPPET)).not.toContain("=>");
    expect(String(HOVER_SNAPSHOT_SNIPPET)).not.toContain("=>");
    expect(typeof HOVER_RULES_SNIPPET).toBe("function");
    expect(typeof HOVER_SNAPSHOT_SNIPPET).toBe("function");
  });

  it("labels and queries the trigger of a descendant-hover rule (.card:hover .title)", () => {
    const card = makeEl("div");
    const title = makeEl("h2");
    const { doc, calls } = rulesDoc([".card:hover .title"], { ".card": [card] });
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(out.rules).toEqual([".card:hover .title"]);
    expect(out.candidates).toEqual(["div"]);
    expect(card.attrs["data-__hidx"]).toBe("0");
    expect(title.attrs["data-__hidx"]).toBeUndefined();
    expect(calls).toEqual([".card"]);
  });

  it("extracts descendant selectors and child combinators, deduping shared elements", () => {
    const card = makeEl("div");
    const { doc, calls } = rulesDoc(
      [".parent .card:hover .title", ".card:hover > .title"],
      { ".parent .card": [card], ".card": [card] },
    );
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(calls).toEqual([".parent .card", ".card"]);
    expect(out.candidates).toEqual(["div"]);
    expect(card.attrs["data-__hidx"]).toBe("0");
  });

  it("keeps trailing qualifiers after :hover so button:hover.primary matches only primary", () => {
    const primary = makeEl("button");
    const secondary = makeEl("button");
    const { doc, calls } = rulesDoc(["button:hover.primary", ".card:hover.is-open"], {
      "button.primary": [primary],
      button: [primary, secondary],
    });
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(calls).toEqual(["button.primary", ".card.is-open"]);
    expect(out.candidates).toEqual(["button"]);
    expect(primary.attrs["data-__hidx"]).toBe("0");
    expect(secondary.attrs["data-__hidx"]).toBeUndefined();
  });

  it("handles trailing attribute/pseudo-class qualifiers, pseudo-elements and repeated :hover", () => {
    const btn = makeEl("button");
    const card = makeEl("div");
    const link = makeEl("a");
    const combo = makeEl("span");
    const { doc, calls } = rulesDoc(
      [
        'button:hover[aria-expanded="true"]',
        ".card:hover:not(.disabled)",
        ".card:hover .title",
        "a:hover::before",
        "a:hover:after",
        ".combo:hover.on:hover",
      ],
      {
        'button[aria-expanded="true"]': [btn],
        ".card:not(.disabled)": [card],
        a: [link],
        ".combo.on": [combo],
      },
    );
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(calls).toEqual([
      'button[aria-expanded="true"]',
      ".card:not(.disabled)",
      ".card",
      "a",
      ".combo.on",
    ]);
    expect(out.candidates).toEqual(["button", "div", "a", "span"]);
    expect(btn.attrs["data-__hidx"]).toBe("0");
    expect(card.attrs["data-__hidx"]).toBe("1");
    expect(link.attrs["data-__hidx"]).toBe("2");
    expect(combo.attrs["data-__hidx"]).toBe("3");
  });

  it("keeps trigger extraction across combinators and multiple :hover compounds", () => {
    const a = makeEl("div");
    const card = makeEl("div");
    const c = makeEl("div");
    const e = makeEl("div");
    const g = makeEl("div");
    const i = makeEl("div");
    const o = makeEl("div");
    const { doc, calls } = rulesDoc(
      [
        ".a:hover .b:hover",
        ".parent .card:hover .title",
        ".c:hover > .d",
        ".e:hover + .f",
        ".g:hover ~ .h",
        ".i:hover>.j",
        ".o:hover .p:hover .q",
      ],
      {
        ".a": [a],
        ".parent .card": [card],
        ".c": [c],
        ".e": [e],
        ".g": [g],
        ".i": [i],
        ".o": [o],
      },
    );
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(calls).toEqual([
      ".a",
      ".parent .card",
      ".c",
      ".e",
      ".g",
      ".i",
      ".o",
    ]);
    expect(out.candidates).toEqual(["div", "div", "div", "div", "div", "div", "div"]);
    expect(a.attrs["data-__hidx"]).toBe("0");
    expect(card.attrs["data-__hidx"]).toBe("1");
    expect(o.attrs["data-__hidx"]).toBe("6");
  });

  it("bounds qualified trigger queries from many rules", () => {
    const rules: string[] = [];
    const pools: Record<string, any[]> = {};
    for (let i = 0; i < 150; i++) {
      rules.push(".t" + i + ":hover.p" + i);
      pools[".t" + i + ".p" + i] = [makeEl("div")];
    }
    const { doc, calls } = rulesDoc(rules, pools);
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(out.rules.length).toBe(150);
    expect(calls.length).toBeLessThanOrEqual(120);
    expect(out.candidates.length).toBe(20);
  });

  it("splits comma selectors into separate triggers and labels each element", () => {
    const a = makeEl("div");
    const b = makeEl("span");
    const { doc, calls } = rulesDoc([".a:hover, .b:hover"], { ".a": [a], ".b": [b] });
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(out.rules).toEqual([".a:hover", ".b:hover"]);
    expect(calls).toEqual([".a", ".b"]);
    expect(out.candidates).toEqual(["div", "span"]);
    expect(a.attrs["data-__hidx"]).toBe("0");
    expect(b.attrs["data-__hidx"]).toBe("1");
  });

  it("keeps simple :hover rules labeling the matching element", () => {
    const link = makeEl("a");
    const button = makeEl("button");
    const { doc } = rulesDoc(["a:hover"], { a: [link], button: [button] });
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(out.candidates).toEqual(["a"]);
    expect(link.attrs["data-__hidx"]).toBe("0");
    expect(button.attrs["data-__hidx"]).toBeUndefined();
  });

  it("skips unmeasurable triggers and labels the next visible one", () => {
    const hidden = makeEl("section", { rect: { width: 0, height: 0 } });
    const visible = makeEl("article", { rect: { width: 120, height: 40 } });
    const { doc } = rulesDoc([".card:hover"], { ".card": [hidden, visible] });
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(out.candidates).toEqual(["article"]);
    expect(hidden.attrs["data-__hidx"]).toBeUndefined();
    expect(visible.attrs["data-__hidx"]).toBe("0");
  });

  it("skips opacity:0 triggers (own or ancestor) and only hovers the visible one", async () => {
    const transparent = makeEl("section", { rect: { width: 120, height: 40 } });
    const faint = makeEl("aside", { rect: { width: 120, height: 40 } });
    const visible = makeEl("article", { rect: { width: 120, height: 40 } });
    const ghostParent = makeEl("div", { rect: { width: 120, height: 40 } });
    const nested = makeEl("span", { rect: { width: 120, height: 40 } });
    nested.parentElement = ghostParent;
    const { doc } = rulesDoc([".card:hover"], {
      ".card": [transparent, faint, visible, nested],
    });
    const out = withWindowGlobals(
      {
        document: doc,
        getComputedStyle: (el: any) =>
          fakeComputedStyle({
            display: "block",
            visibility: "visible",
            opacity:
              el === transparent || el === ghostParent
                ? "0"
                : el === faint
                  ? "0.05"
                  : "1",
          }),
      },
      () => HOVER_RULES_SNIPPET(),
    );
    expect(out.candidates).toEqual(["article"]);
    expect(transparent.attrs["data-__hidx"]).toBeUndefined();
    expect(faint.attrs["data-__hidx"]).toBeUndefined();
    expect(nested.attrs["data-__hidx"]).toBeUndefined();
    expect(visible.attrs["data-__hidx"]).toBe("0");

    const { loader, hoverSelectors } = harness({
      rules: out.rules,
      candidates: out.candidates,
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.candidates).toBe(1);
    expect(hoverSelectors).toEqual(["[data-__hidx='0']"]);
  });

  it("bounds labeled candidates at 20 and total scanned nodes at 120", () => {
    let rectCalls = 0;
    const items: any[] = [];
    for (let i = 0; i < 50; i++) {
      const el = makeEl("div");
      el.getBoundingClientRect = () => {
        rectCalls++;
        return { width: 10, height: 10 };
      };
      items.push(el);
    }
    const first = rulesDoc([".item:hover"], { ".item": items });
    const out = withDocument(first.doc, () => HOVER_RULES_SNIPPET());
    expect(out.candidates.length).toBe(20);
    expect(items.filter((el) => el.attrs["data-__hidx"] !== undefined).length).toBe(20);
    expect(rectCalls).toBeLessThanOrEqual(120);

    let hiddenCalls = 0;
    const hidden: any[] = [];
    for (let i = 0; i < 200; i++) {
      const el = makeEl("div");
      el.getBoundingClientRect = () => {
        hiddenCalls++;
        return { width: 0, height: 0 };
      };
      hidden.push(el);
    }
    const second = rulesDoc([".hidden:hover"], { ".hidden": hidden });
    const hiddenOut = withDocument(second.doc, () => HOVER_RULES_SNIPPET());
    expect(hiddenOut.candidates).toEqual([]);
    expect(hiddenCalls).toBeLessThanOrEqual(120);
  });

  it("bounds trigger queries from many rules", () => {
    const rules: string[] = [];
    const pools: Record<string, any[]> = {};
    for (let i = 0; i < 150; i++) {
      rules.push(".t" + i + ":hover");
      pools[".t" + i] = [makeEl("div")];
    }
    const { doc, calls } = rulesDoc(rules, pools);
    const out = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(out.rules.length).toBe(150);
    expect(calls.length).toBeLessThanOrEqual(120);
    expect(out.candidates.length).toBe(20);
  });

  it("keeps walking past a cross-origin sheet and counts it", () => {
    const blocked = Object.defineProperty({}, "cssRules", {
      get() {
        throw new Error("cross-origin");
      },
    });
    const own = { cssRules: [{ selectorText: "a:hover", cssText: "" }] };
    const previous = (globalThis as any).document;
    (globalThis as any).document = {
      styleSheets: [blocked, own],
      querySelectorAll: () => [],
    };
    try {
      const out = HOVER_RULES_SNIPPET();
      expect(out.rules).toContain("a:hover");
      expect(out.skippedSheets).toBe(1);
    } finally {
      if (previous === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = previous;
    }
  });

  it("reads computed props via camelCase IDL access with kebab fallback", () => {
    expect(String(HOVER_SNAPSHOT_SNIPPET)).toMatch(/String\(\s*cs\[p\][^)]*getPropertyValue/);
  });

  it("prop list inside HOVER_SNAPSHOT_SNIPPET covers every HOVER_PROPS entry", () => {
    const src = String(HOVER_SNAPSHOT_SNIPPET);
    for (const p of HOVER_PROPS) expect(src).toContain('"' + p + '"');
  });

  it("installs snippet shims before navigation (tsx __name injection breaks evaluate)", () => {
    // tsx/esbuild keepNames injects __name() into HOVER_RULES_SNIPPET (it has
    // an inner `collect` function), so evaluate needs the init-script shim.
    const src = readFileSync(join(__dirname, "../src/hover-census.ts"), "utf8");
    expect(src.indexOf("await installSnippetShims(page);")).toBeGreaterThan(
      src.indexOf("browser.newPage("),
    );
  });
});

function baseRow(overrides?: Record<string, string | null>) {
  const row: Record<string, string | null> = {};
  for (const p of HOVER_PROPS) row[p] = "rgb(0, 0, 0)";
  row.transform = "none";
  row.boxShadow = "none";
  row.__transitionDuration = "0s";
  row.__transitionTimingFunction = "ease";
  return { ...row, ...(overrides ?? {}) };
}

function fakeComputedStyle(values: Record<string, any>) {
  return {
    ...values,
    getPropertyValue(name: string) {
      return String((values as any)[name] ?? "");
    },
  };
}

function withWindowGlobals<T>(values: Record<string, any>, fn: () => T): T {
  const prev: Record<string, { had: boolean; value: any }> = {};
  for (const key of Object.keys(values)) {
    prev[key] = {
      had: Object.prototype.hasOwnProperty.call(globalThis, key),
      value: (globalThis as any)[key],
    };
    (globalThis as any)[key] = values[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (prev[key].had) (globalThis as any)[key] = prev[key].value;
      else delete (globalThis as any)[key];
    }
  }
}

describe("HOVER_TARGETS_SNAPSHOT_SNIPPET", () => {
  it("is a self-contained arrow-free browser function covering every HOVER_PROPS entry", () => {
    const src = String(HOVER_TARGETS_SNAPSHOT_SNIPPET);
    expect(typeof HOVER_TARGETS_SNAPSHOT_SNIPPET).toBe("function");
    expect(src).not.toContain("=>");
    expect(src).not.toContain("innerHTML");
    expect(src).not.toContain("textContent");
    expect(src).not.toContain("outerHTML");
    for (const p of HOVER_PROPS) expect(src).toContain('"' + p + '"');
  });

  it("snapshots visible and hidden baseline descendants with deterministic labels and 13 props per row", () => {
    const title = {
      tagName: "H2",
      id: "",
      getAttribute(name: string) {
        return name === "class" ? "title big" : null;
      },
      getBoundingClientRect: () => ({ width: 100, height: 30 }),
    };
    const displayHidden = {
      tagName: "DIV",
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    };
    const visibilityHidden = {
      tagName: "EM",
      id: "",
      getAttribute: () => "ghost",
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    };
    const zero = {
      tagName: "SPAN",
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 0, height: 10 }),
    };
    const noisy = {
      tagName: "P",
      getAttribute() {
        throw new Error("hostile attr");
      },
      getBoundingClientRect: () => ({ width: 20, height: 10 }),
    };
    const trigger = {
      getElementsByTagName(tag: string) {
        expect(tag).toBe("*");
        return [title, displayHidden, visibilityHidden, zero, noisy];
      },
    };
    const doc = {
      querySelector(sel: string) {
        return sel === "[data-__hidx='0']" ? trigger : null;
      },
    };
    let calls = 0;
    const rows = withWindowGlobals(
      {
        document: doc,
        getComputedStyle: (el: any) => {
          calls++;
          if (el === title) {
            return fakeComputedStyle({
              ...baseRow({ color: "rgb(255, 0, 0)" }),
              display: "block",
              visibility: "visible",
              transitionDuration: "0.2s",
              transitionTimingFunction: "linear",
            });
          }
          if (el === displayHidden) {
            return fakeComputedStyle({
              ...baseRow(),
              display: "none",
              visibility: "visible",
              transitionDuration: "0s",
              transitionTimingFunction: "ease",
            });
          }
          if (el === visibilityHidden) {
            return fakeComputedStyle({
              ...baseRow({ color: "rgb(1, 2, 3)" }),
              display: "block",
              visibility: "hidden",
              transitionDuration: "0s",
              transitionTimingFunction: "ease",
            });
          }
          if (el === noisy) {
            return fakeComputedStyle({
              ...baseRow({ color: "rgb(0, 0, 255)" }),
              display: "block",
              visibility: "visible",
              transitionDuration: "0s",
              transitionTimingFunction: "ease",
            });
          }
          return fakeComputedStyle({
            ...baseRow(),
            display: "block",
            visibility: "visible",
            transitionDuration: "0s",
            transitionTimingFunction: "ease",
          });
        },
      },
      () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!,
    );
    expect(rows).not.toBeNull();
    expect(rows.map((r) => r.label)).toEqual([
      "h2.title[0]",
      "div[1]",
      "em.ghost[2]",
      "span[3]",
      "p[4]",
    ]);
    expect(rows.map((r) => r.hidden === true)).toEqual([false, true, true, true, false]);
    expect(calls).toBe(5);
    for (const r of rows) {
      const propKeys = Object.keys(r.row).filter((k) => !k.startsWith("__"));
      expect(propKeys.sort()).toEqual([...HOVER_PROPS].sort());
      expect(Object.keys(r.row).length).toBe(HOVER_PROPS.length + 2);
    }
    expect(rows[0].row.color).toBe("rgb(255, 0, 0)");
    expect(rows[0].row.__transitionDuration).toBe("0.2s");
    expect(rows[0].row.__transitionTimingFunction).toBe("linear");
    // Hidden/zero-rect descendants stay as baseline rows with computed style.
    expect(rows[1].row.transform).toBe("none");
    expect(rows[2].row.color).toBe("rgb(1, 2, 3)");
    expect(rows[3].row.opacity).toBe("rgb(0, 0, 0)");
    // The hostile getAttribute on p[4] didn't abort its row or the scan.
    expect(rows[4].row.color).toBe("rgb(0, 0, 255)");
    expect(rows[4].label).toBe("p[4]");
  });

  it("bounds descendants at 40 rows and raw scan work at 120 nodes", () => {
    const visible: any[] = [];
    for (let i = 0; i < 200; i++) {
      visible.push({
        tagName: "DIV",
        id: "",
        getAttribute: () => "item",
        getBoundingClientRect: () => ({ width: 20, height: 10 }),
      });
    }
    let styleCalls = 0;
    const rows = withWindowGlobals(
      {
        document: {
          querySelector: () => ({ getElementsByTagName: () => visible }),
        },
        getComputedStyle: () => {
          styleCalls++;
          return fakeComputedStyle({
            ...baseRow({ color: "rgb(1, 2, 3)" }),
            display: "block",
            visibility: "visible",
            transitionDuration: "0s",
            transitionTimingFunction: "ease",
          });
        },
      },
      () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!,
    );
    expect(rows.length).toBe(40);
    expect(rows[0].label).toBe("div.item[0]");
    expect(rows[39].label).toBe("div.item[39]");
    expect(styleCalls).toBe(40);
    for (const r of rows) {
      expect(Object.keys(r.row).length).toBeLessThanOrEqual(HOVER_PROPS.length + 2);
    }

    // All-hidden descendants are kept as baseline rows, still capped at 40.
    styleCalls = 0;
    const hiddenRows = withWindowGlobals(
      {
        document: {
          querySelector: () => ({ getElementsByTagName: () => visible }),
        },
        getComputedStyle: () => {
          styleCalls++;
          return fakeComputedStyle({
            ...baseRow(),
            display: "none",
            visibility: "visible",
          });
        },
      },
      () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!,
    );
    expect(hiddenRows.length).toBe(40);
    expect(hiddenRows.every((r) => r.hidden === true)).toBe(true);
    expect(hiddenRows[0].label).toBe("div.item[0]");
    expect(hiddenRows[39].label).toBe("div.item[39]");
    expect(styleCalls).toBe(40);

    // Null/invalid nodes still stop at the 120-node raw scan cap.
    let reads = 0;
    const nullNodes = new Proxy(
      { length: 200 },
      {
        get(_target, prop) {
          if (prop === "length") return 200;
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            reads++;
            return null;
          }
          return undefined;
        },
      },
    );
    const emptyRows = withWindowGlobals(
      {
        document: {
          querySelector: () => ({ getElementsByTagName: () => nullNodes }),
        },
        getComputedStyle: () => {
          throw new Error("should not be called");
        },
      },
      () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!,
    );
    expect(emptyRows).toEqual([]);
    expect(reads).toBe(120);
  });

  it("returns null for a missing trigger and falls back to a bounded children walk", () => {
    const child = {
      tagName: "SPAN",
      id: "badge",
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 12, height: 12 }),
    };
    const nested = {
      tagName: "B",
      id: "",
      getAttribute: () => "strong",
      getBoundingClientRect: () => ({ width: 8, height: 8 }),
    };
    child.children = [nested];
    const trigger = { children: [child] };
    const rows = withWindowGlobals(
      {
        document: {
          querySelector: (sel: string) =>
            sel === "[data-__hidx='1']" ? trigger : null,
        },
        getComputedStyle: () =>
          fakeComputedStyle({
            ...baseRow(),
            display: "block",
            visibility: "visible",
            transitionDuration: "0s",
            transitionTimingFunction: "ease",
          }),
      },
      () => HOVER_TARGETS_SNAPSHOT_SNIPPET(1),
    );
    expect(rows?.map((r) => r.label)).toEqual(["span#badge[0]", "b.strong[1]"]);
    const missing = withWindowGlobals(
      { document: { querySelector: () => null } },
      () => HOVER_TARGETS_SNAPSHOT_SNIPPET(9),
    );
    expect(missing).toBeNull();
  });

  it("assigns stable per-element keys across first-class toggles and sibling insertion", () => {
    const target = makeEl("h2");
    target.setAttribute("class", "title");
    const sibling = makeEl("p");
    sibling.setAttribute("class", "body");
    const inserted = makeEl("div");
    inserted.setAttribute("class", "note");
    let nodes: any[] = [target, sibling];
    const trigger = {
      getElementsByTagName(tag: string) {
        expect(tag).toBe("*");
        return nodes;
      },
    };
    const doc = { querySelector: () => trigger };
    const globals = {
      document: doc,
      getComputedStyle: () =>
        fakeComputedStyle({
          ...baseRow(),
          display: "block",
          visibility: "visible",
          transitionDuration: "0s",
          transitionTimingFunction: "ease",
        }),
    };
    const before = withWindowGlobals(globals, () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!);
    expect(before.map((r) => r.label)).toEqual(["h2.title[0]", "p.body[1]"]);
    const titleKey = before[0].key;
    const bodyKey = before[1].key;
    expect(titleKey).toBeTruthy();
    expect(bodyKey).toBeTruthy();
    expect(titleKey).not.toBe(bodyKey);
    expect(target.attrs["data-__hkey"]).toBe(titleKey);
    expect(sibling.attrs["data-__hkey"]).toBe(bodyKey);

    target.setAttribute("class", "active");
    nodes = [inserted, target, sibling];
    const after = withWindowGlobals(globals, () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!);
    expect(after.map((r) => r.label)).toEqual(["div.note[0]", "h2.active[1]", "p.body[2]"]);
    expect(after[1].key).toBe(titleKey);
    expect(after[2].key).toBe(bodyKey);
    expect(after[0].key).toBeTruthy();
    expect(after[0].key).not.toBe(titleKey);
    expect(after[0].key).not.toBe(bodyKey);

    const cleaned = withWindowGlobals(globals, () => HOVER_TARGETS_CLEANUP_SNIPPET(0));
    expect(cleaned).toBe(true);
    for (const el of nodes) {
      expect(el.attrs["data-__hkey"]).toBeUndefined();
      expect((el as any).__awwwardsHoverKey).toBeUndefined();
    }
  });

  it("is an arrow-free self-contained cleanup function bounded at 120 nodes", () => {
    const src = String(HOVER_TARGETS_CLEANUP_SNIPPET);
    expect(typeof HOVER_TARGETS_CLEANUP_SNIPPET).toBe("function");
    expect(src).not.toContain("=>");

    const nodes: any[] = [];
    for (let i = 0; i < 200; i++) {
      const el = makeEl("div");
      el.setAttribute("class", "item");
      el.removeCalls = 0;
      const original = el.removeAttribute;
      el.removeAttribute = (name: string) => {
        el.removeCalls++;
        original(name);
      };
      nodes.push(el);
    }
    const trigger = { getElementsByTagName: () => nodes };
    const globals = {
      document: { querySelector: () => trigger },
      getComputedStyle: () =>
        fakeComputedStyle({
          ...baseRow(),
          display: "block",
          visibility: "visible",
          transitionDuration: "0s",
          transitionTimingFunction: "ease",
        }),
    };
    const rows = withWindowGlobals(globals, () => HOVER_TARGETS_SNAPSHOT_SNIPPET(0)!);
    expect(rows.length).toBe(40);
    expect(new Set(rows.map((r) => r.key)).size).toBe(40);
    expect(nodes.filter((el) => el.attrs["data-__hkey"]).length).toBe(40);

    expect(withWindowGlobals(globals, () => HOVER_TARGETS_CLEANUP_SNIPPET(0))).toBe(true);
    const removed = nodes.reduce((sum, el) => sum + el.removeCalls, 0);
    expect(removed).toBe(120);
    expect(nodes.filter((el) => el.attrs["data-__hkey"]).length).toBe(0);
  });
});

// Offline orchestrator harness. The fake page routes evaluate calls by source:
// the snapshot snippet carries getComputedStyle (the rules snippet does not).
// Snapshot semantics mimic real DOM state: while idx is hovered its snapshot
// returns hovered styles, otherwise resting; indexes without a labeled element
// (idx >= candidates.length) return null like a missing DOM node; a failed
// page.hover leaves the element un-hovered (continue-on-fail produces an empty
// diff downstream, exactly like a real page that didn't react).
function harness(opts?: {
  hoverThrowIdx?: number;
  active1NoAnims?: boolean;
  rules?: string[];
  candidates?: string[];
  triggerChanges?: boolean;
  hoveredFlag?: boolean;
  targetsThrow?: boolean;
  targetRows?: (
    idx: number,
    hovered: boolean,
  ) => Array<{
    key?: string;
    label: string;
    row: Record<string, string | null>;
    hidden?: boolean;
  }> | null;
}) {
  let hoveredIdx: number | null = null;
  let activeCalls = 0;
  let targetCalls = 0;
  let cleanupCalls = 0;
  const hoverSelectors: string[] = [];
  const scan = {
    rules: opts?.rules ?? ["a:hover", "button:hover"],
    candidates: opts?.candidates ?? ["a", "button"],
  };

  // Fake element geometry for the ACTIVE_ANIMS route: the enrichment's
  // micro-moves land inside this rect, the orchestrator's unhover lands on
  // (0,0) outside it.
  const rect = { x: 100, y: 200, width: 200, height: 40 };
  const activeHovered = {
    rect,
    transform: "translate(7.5%, 0)",
    anims: [{ sel: ".cf-hero-ch", name: "gsap", durationMs: 500, easing: "power2.in" }],
    ...(opts?.hoveredFlag !== undefined ? { hovered: opts.hoveredFlag } : {}),
  };
  const activeResting = { rect, transform: null, anims: [] as Array<never> };

  const resting: Record<string, string | null> = {};
  for (const p of HOVER_PROPS) resting[p] = "rgb(0, 0, 0)";
  resting.transform = "none";
  resting.boxShadow = "none";
  resting.__transitionDuration = "0s";
  resting.__transitionTimingFunction = "ease";
  const hovered = {
    ...resting,
    transform: "matrix(1, 0, 0, 1, 8, 0)",
    color: "rgb(255, 0, 0)",
    boxShadow: "rgba(0, 0, 0, 0.2) 0px 4px 8px 0px",
    __transitionDuration: "0.3s",
  };

  const fakePage = {
    addInitScript: async () => {},
    goto: async () => {},
    waitForTimeout: async () => {},
    mouse: {
      move: async (x: number, y: number) => {
        // Moves inside the element rect keep hover (Playwright pointer
        // semantics); any move outside it — the orchestrator's (0,0) unhover —
        // ends it.
        if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
          return;
        }
        hoveredIdx = null;
      },
    },
    hover: async (sel: string) => {
      hoverSelectors.push(sel);
      const idx = Number(String(sel).split("'")[1]);
      if (idx === opts?.hoverThrowIdx) throw new Error("hover timeout");
      hoveredIdx = idx;
      activeCalls = 0;
    },
    evaluate: async (fn: unknown, arg?: unknown) => {
      const src = String(fn);
      // Cleanup snippet routes first: it also uses getElementsByTagName.
      if (src.indexOf("removeAttribute") !== -1) {
        cleanupCalls++;
        return true;
      }
      // HOVER_TARGETS_SNAPSHOT_SNIPPET routes on getElementsByTagName (its
      // unique marker; bracket-concatenated getComputedStyle/getBoundingClientRect
      // keep it out of the two legacy branches below).
      if (src.indexOf("getElementsByTagName") !== -1) {
        targetCalls++;
        if (opts?.targetsThrow) throw new Error("targets probe failed");
        const idx = Number(arg);
        if (idx >= scan.candidates.length) return null;
        return opts?.targetRows ? opts.targetRows(idx, idx === hoveredIdx) : [];
      }
      // ACTIVE_ANIMS_SNIPPET routes on getBoundingClientRect (its unique
      // marker — the rules snippet never calls it, the snapshot one uses
      // getComputedStyle). Returns mid-flight hover state; the active1NoAnims
      // knob empties the anims on the post-move call to exercise the active0
      // fallback in captureHoverCensus.
      if (src.indexOf("getBoundingClientRect") !== -1) {
        if (Number(arg) !== hoveredIdx) return activeResting;
        const call = ++activeCalls;
        if (opts?.active1NoAnims && call >= 2) return { ...activeHovered, anims: [] };
        return activeHovered;
      }
      if (src.indexOf("getComputedStyle") !== -1) {
        const idx = Number(arg);
        if (idx >= scan.candidates.length) return null;
        // Only candidate 0 has a hover transition; candidate 1's hover is a
        // no-op (covers the "empty diff → not pushed" path down-stream).
        const reacts = opts?.triggerChanges !== false;
        return { ...(reacts && idx === hoveredIdx && idx === 0 ? hovered : resting) };
      }
      return scan;
    },
  };
  const fakeBrowser = {
    newPage: async (pageOpts: unknown) => {
      (fakeBrowser as any).__pageOpts = pageOpts;
      return fakePage;
    },
    close: async () => {},
  };
  const loader = async () => ({ chromium: { launch: async () => fakeBrowser } });
  return {
    loader,
    hoverSelectors,
    targetCalls: () => targetCalls,
    cleanupCalls: () => cleanupCalls,
    getPageOpts: () => (fakeBrowser as any).__pageOpts,
  };
}

describe("captureHoverCensus", () => {
  it("captures hover samples through a fake browser", async () => {
    const { loader, hoverSelectors } = harness();
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.url).toBe("https://example.com");
    expect(result.reducedMotion).toBe(false);
    expect(result.hoverRuleCount).toBe(2);
    expect(result.candidates).toBe(2);
    // Both candidates get hovered; only candidate 0 reacts, so only it is
    // pushed as a sample (empty diffs are dropped per plan). L5 enrichment
    // fills in the mid-flight style trail and the running anims.
    expect(result.samples).toEqual([
      {
        selector: "hover-candidate-0",
        changedProps: ["transform", "color", "boxShadow"],
        transitionMs: 300,
        easing: null,
        activeAnims: [{ sel: ".cf-hero-ch", name: "gsap", durationMs: 500, easing: "power2.in" }],
        styleTrail: ["translate(7.5%, 0)", "translate(7.5%, 0)"],
      },
    ]);
    expect(hoverSelectors).toEqual(["[data-__hidx='0']", "[data-__hidx='1']"]);
  });

  it("continues when page.hover times out", async () => {
    const { loader, hoverSelectors, cleanupCalls } = harness({ hoverThrowIdx: 1 });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    // candidate 0 sampled; candidate 1's hover failure yields an empty diff,
    // which the orchestrator drops per plan ("push … when changedProps
    // nonempty").
    expect(result.samples.map((s) => s.selector)).toEqual(["hover-candidate-0"]);
    expect(hoverSelectors).toEqual(["[data-__hidx='0']", "[data-__hidx='1']"]);
    // Target keys are cleaned up even when the hover call fails.
    expect(cleanupCalls()).toBe(2);
  });

  it("emits no samples when the page has no hover candidates", async () => {
    const { loader } = harness({ rules: [], candidates: [] });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toEqual([]);
    expect(result.hoverRuleCount).toBe(0);
    expect(result.candidates).toBe(0);
  });

  it("reports actual labeled candidate count separately from hover rule count", async () => {
    const { loader, hoverSelectors } = harness({
      rules: ["a:hover", "button:hover", ".card:hover .title"],
      candidates: ["div"],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.hoverRuleCount).toBe(3);
    expect(result.candidates).toBe(1);
    expect(hoverSelectors).toEqual(["[data-__hidx='0']"]);
  });

  it("labels and hovers the card trigger of a descendant-hover rule", async () => {
    const card = makeEl("div");
    const title = makeEl("h2");
    const { doc } = rulesDoc([".card:hover .title"], { ".card": [card] });
    const scan = withDocument(doc, () => HOVER_RULES_SNIPPET());
    expect(card.attrs["data-__hidx"]).toBe("0");
    expect(title.attrs["data-__hidx"]).toBeUndefined();
    expect(scan.candidates).toEqual(["div"]);
    const { loader, hoverSelectors } = harness({ rules: scan.rules, candidates: scan.candidates });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.candidates).toBe(1);
    expect(hoverSelectors).toEqual(["[data-__hidx='0']"]);
    expect(result.samples.map((s) => s.selector)).toEqual(["hover-candidate-0"]);
  });

  it("emits a sample with target detail when only .card:hover .title changes .title", async () => {
    const titleRest = baseRow();
    const titleHover = baseRow({
      color: "rgb(255, 0, 0)",
      transform: "matrix(1, 0, 0, 1, 4, 0)",
      __transitionDuration: "0.2s",
    });
    const { loader, hoverSelectors } = harness({
      rules: [".card:hover .title"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) => [
        { key: "title", label: "h2.title[0]", row: hovered ? titleHover : titleRest },
      ],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.hoverRuleCount).toBe(1);
    expect(result.candidates).toBe(1);
    expect(hoverSelectors).toEqual(["[data-__hidx='0']"]);
    expect(result.samples).toHaveLength(1);
    const sample = result.samples[0];
    expect(sample.selector).toBe("hover-candidate-0");
    // Top-level changedProps unions the descendant change so existing
    // consumers see the hover response even though the trigger didn't move.
    expect(sample.changedProps).toEqual(["transform", "color"]);
    expect(sample.transitionMs).toBe(200);
    expect(sample.easing).toBe(null);
    expect(sample.targets).toEqual([
      {
        label: "h2.title[0]",
        changedProps: ["transform", "color"],
        transitionMs: 200,
        easing: null,
      },
    ]);
  });

  it("unions trigger + descendant props and keeps target metadata additive", async () => {
    const { loader } = harness({
      rules: ["a:hover", ".card:hover .title"],
      candidates: ["a"],
      targetRows: (_idx, hovered) => [
        {
          key: "label",
          label: "span.label[0]",
          row: hovered
            ? baseRow({ color: "rgb(0, 0, 255)", opacity: "0.5" })
            : baseRow(),
        },
      ],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    const sample = result.samples[0];
    // HOVER_PROPS order: transform, color, ..., opacity, ..., boxShadow.
    expect(sample.changedProps).toEqual(["transform", "color", "opacity", "boxShadow"]);
    expect(sample.targets).toEqual([
      {
        label: "span.label[0]",
        changedProps: ["color", "opacity"],
        transitionMs: null,
        easing: null,
      },
    ]);
  });

  it("captures a hidden descendant that becomes visible only on hover", async () => {
    const { loader, hoverSelectors } = harness({
      rules: [".panel:hover .menu"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [
              {
                key: "menu",
                label: "ul.menu[0]",
                row: baseRow({ opacity: "1", __transitionDuration: "0.2s" }),
              },
            ]
          : [
              {
                key: "menu",
                label: "ul.menu[0]",
                row: baseRow({ opacity: "0" }),
                hidden: true,
              },
            ],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(hoverSelectors).toEqual(["[data-__hidx='0']"]);
    expect(result.samples).toHaveLength(1);
    const sample = result.samples[0];
    expect(sample.changedProps).toEqual(["opacity"]);
    expect(sample.transitionMs).toBe(200);
    expect(sample.targets).toEqual([
      {
        label: "ul.menu[0]",
        changedProps: ["opacity"],
        transitionMs: 200,
        easing: null,
      },
    ]);
  });

  it("reports a hidden baseline revealed with unchanged watched props as an appeared target", async () => {
    const { loader } = harness({
      rules: [".panel:hover .menu"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [{ key: "menu", label: "div.menu[0]", row: baseRow() }]
          : [{ key: "menu", label: "div.menu[0]", row: baseRow(), hidden: true }],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    const sample = result.samples[0];
    expect(sample.changedProps).toEqual(HOVER_PROPS);
    expect(sample.targets).toEqual([
      {
        label: "div.menu[0]",
        changedProps: HOVER_PROPS,
        transitionMs: null,
        easing: null,
      },
    ]);
  });

  it("never falls back to before[index] when target labels differ", async () => {
    const { loader } = harness({
      rules: [".card:hover .title"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [{ key: "body", label: "p.body[0]", row: baseRow({ color: "rgb(255, 0, 0)" }) }]
          : [{ key: "title", label: "h2.title[0]", row: baseRow() }],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    // The label mismatch has no baseline for p.body[0]; the old positional
    // fallback would have diffed it against h2.title[0] and emitted a color
    // change attributed to the wrong element.
    expect(result.samples).toEqual([]);
  });

  it("matches targets by stable label when snapshot order differs", async () => {
    const { loader } = harness({
      rules: [".card:hover .title"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [
              { key: "b", label: "p.b[1]", row: baseRow({ color: "rgb(0, 0, 255)" }) },
              { key: "a", label: "h2.a[0]", row: baseRow() },
            ]
          : [
              { key: "a", label: "h2.a[0]", row: baseRow() },
              { key: "b", label: "p.b[1]", row: baseRow() },
            ],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0].targets).toEqual([
      {
        label: "p.b[1]",
        changedProps: ["color"],
        transitionMs: null,
        easing: null,
      },
    ]);
  });

  it("matches a target whose first class changed on hover by stable key", async () => {
    const { loader } = harness({
      rules: [".card:hover .title"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [
              {
                key: "title",
                label: "h2.active[0]",
                row: baseRow({ color: "rgb(255, 0, 0)" }),
              },
            ]
          : [{ key: "title", label: "h2.title[0]", row: baseRow() }],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0].changedProps).toEqual(["color"]);
    expect(result.samples[0].targets).toEqual([
      {
        label: "h2.active[0]",
        changedProps: ["color"],
        transitionMs: null,
        easing: null,
      },
    ]);
  });

  it("matches targets by key when hover inserts a sibling before them", async () => {
    const { loader, cleanupCalls } = harness({
      rules: [".card:hover .title"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [
              {
                key: "inserted",
                label: "div.note[0]",
                row: baseRow({ color: "rgb(0, 255, 0)" }),
              },
              {
                key: "title",
                label: "h2.title[1]",
                row: baseRow({ color: "rgb(255, 0, 0)" }),
              },
              { key: "body", label: "p.body[2]", row: baseRow() },
            ]
          : [
              { key: "title", label: "h2.title[0]", row: baseRow() },
              { key: "body", label: "p.body[1]", row: baseRow() },
            ],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0].targets).toEqual([
      {
        label: "h2.title[1]",
        changedProps: ["color"],
        transitionMs: null,
        easing: null,
      },
    ]);
    expect(cleanupCalls()).toBe(1);
  });

  it("ignores keyless targets and prevents cross-sibling diffs", async () => {
    const { loader } = harness({
      rules: [".card:hover .item"],
      candidates: ["div"],
      triggerChanges: false,
      targetRows: (_idx, hovered) =>
        hovered
          ? [
              { label: "span.ghost[0]", row: baseRow({ color: "rgb(1, 2, 3)" }) },
              {
                key: "b",
                label: "span.b[1]",
                row: baseRow({ backgroundColor: "rgb(9, 9, 9)" }),
              },
              { key: "a", label: "span.a[2]", row: baseRow() },
            ]
          : [
              { key: "a", label: "span.a[0]", row: baseRow() },
              { key: "b", label: "span.b[1]", row: baseRow() },
            ],
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0].changedProps).toEqual(["backgroundColor"]);
    expect(result.samples[0].targets).toEqual([
      {
        label: "span.b[1]",
        changedProps: ["backgroundColor"],
        transitionMs: null,
        easing: null,
      },
    ]);
  });

  it("bounds target work across candidates and caps targets per sample at 40", async () => {
    const candidates = Array.from({ length: 25 }, (_, i) => "item" + i);
    const { loader, hoverSelectors, targetCalls } = harness({
      rules: [".item:hover"],
      candidates,
      triggerChanges: false,
      targetRows: (_idx, hovered) => {
        const rows: Array<{
          key?: string;
          label: string;
          row: Record<string, string | null>;
        }> = [];
        for (let i = 0; i < 60; i++) {
          rows.push({
            key: "t" + i,
            label: "span.t[" + i + "]",
            row: hovered ? baseRow({ color: "rgb(1, 2, 3)" }) : baseRow(),
          });
        }
        return rows;
      },
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(hoverSelectors.length).toBe(20);
    expect(targetCalls()).toBeLessThanOrEqual(40); // ≤ 20 candidates × (before + after)
    expect(result.samples.length).toBe(20);
    for (const s of result.samples) {
      expect(s.changedProps).toEqual(["color"]);
      expect(s.targets?.length).toBe(40);
    }
  });

  it("degrades to a trigger-only sample when descendant probes fail", async () => {
    const { loader } = harness({ targetsThrow: true });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toHaveLength(1);
    expect(result.samples[0].changedProps).toEqual(["transform", "color", "boxShadow"]);
    expect("targets" in result.samples[0]).toBe(false);
  });

  it("does not emit a sample when the trigger fails to match CSS :hover", async () => {
    const { loader } = harness({ hoveredFlag: false });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toEqual([]);
  });

  it("returns { error } when the browser fails to launch", async () => {
    const loader = async () => ({
      chromium: {
        launch: async () => {
          throw new Error("boom");
        },
      },
    });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(true);
    expect(JSON.stringify(result)).toContain("boom");
  });

  it("emulates reduced motion when requested", async () => {
    const { loader, getPageOpts } = harness();
    const result = await captureHoverCensus("https://example.com", {
      loader,
      reducedMotion: true,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.reducedMotion).toBe(true);
    expect((getPageOpts() as { reducedMotion?: string }).reducedMotion).toBe("reduce");
  });
});

describe("ACTIVE_ANIMS_SNIPPET + hover L5 enrichment", () => {
  it("is a self-contained browser function, source-locked and wired into the orchestrator", () => {
    // Plain function expression like the other snippets — page.evaluate
    // re-serializes the source, so no arrows and no outer closure refs.
    const src = String(ACTIVE_ANIMS_SNIPPET);
    expect(typeof ACTIVE_ANIMS_SNIPPET).toBe("function");
    expect(src).not.toContain("=>");
    // Attribute marker as it serializes: "[data-__hidx='" + idx + "']".
    expect(src).toContain("[data-__hidx");
    // Routing marker the fake-page harness (and readers) can rely on.
    expect(src).toContain("getBoundingClientRect");
    // The enrichment must be reachable from the orchestrator, not dead code.
    expect(String(captureHoverCensus)).toContain("ACTIVE_ANIMS_SNIPPET");
  });

  it("pushes bounded styleTrail + activeAnims on hover samples", async () => {
    const { loader } = harness();
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    const s = result.samples[0];
    expect(s.styleTrail).toContain("translate(7.5%, 0)");
    expect((s.styleTrail ?? []).length).toBeLessThanOrEqual(4);
    for (const t of s.styleTrail ?? []) expect(t.length).toBeLessThanOrEqual(60);
    expect((s.activeAnims ?? []).length).toBeLessThanOrEqual(6);
    for (const a of s.activeAnims ?? []) {
      expect(typeof a.sel).toBe("string");
      expect(typeof a.name).toBe("string");
      expect(a.durationMs === null || typeof a.durationMs === "number").toBe(true);
      expect(a.easing === null || typeof a.easing === "string").toBe(true);
    }
  });

  it("falls back to the pre-sweep anims when the settled sample comes back empty", async () => {
    const { loader } = harness({ active1NoAnims: true });
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples[0].activeAnims).toEqual([
      { sel: ".cf-hero-ch", name: "gsap", durationMs: 500, easing: "power2.in" },
    ]);
  });

  it("omits the enrichment fields when the sample is never pushed (empty diff)", async () => {
    // Candidate 1 hovers fine but its diff is empty → no sample at all, so no
    // activeAnims/styleTrail may leak into the pack.
    const { loader } = harness();
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples.map((s) => s.selector)).toEqual(["hover-candidate-0"]);
  });
});

// B4: mobile honesty — touch-only viewports skip the hover interaction loop.
describe("mobile hover honesty", () => {
  it("skips the hover loop on mobile and returns the touch-only note", async () => {
    const { loader, hoverSelectors } = harness();
    const result = await captureHoverCensus("https://example.com", { loader, viewport: "mobile" });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.samples).toEqual([]);
    expect(result.note).toBe("touch-only context — hover interactions skipped");
    // counts still come from the rules snippet — the census stays honest
    expect(result.hoverRuleCount).toBe(2);
    expect(result.candidates).toBe(2);
    // pointer events are never used: no page.hover call at all
    expect(hoverSelectors).toEqual([]);
  });

  it("reports actual labeled candidate count on the mobile path too", async () => {
    const { loader } = harness({
      rules: ["a:hover", "button:hover", ".card:hover"],
      candidates: ["div"],
    });
    const result = await captureHoverCensus("https://example.com", { loader, viewport: "mobile" });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.hoverRuleCount).toBe(3);
    expect(result.candidates).toBe(1);
  });

  it("desktop output carries no note key (additive optional, byte-identical shape)", async () => {
    const { loader } = harness();
    const result = await captureHoverCensus("https://example.com", { loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect("note" in result).toBe(false);
    expect(result.samples.length).toBe(1);
  });
});
