import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DISMISS_OVERLAYS_SNIPPET,
  dismissOverlays,
  isSafeDismissLabel,
  type DismissResult,
} from "../src/overlays.js";

describe("isSafeDismissLabel", () => {
  it("accepts explicit deny/reject/close phrases and dismiss glyphs", () => {
    const safe = [
      "Deny",
      "Deny all",
      "Reject",
      "Reject All",
      "Reject all optional cookies",
      "Decline",
      "Decline all",
      "Not now",
      "No thanks",
      "No, thanks!",
      "Close",
      "Close dialog",
      "Close this modal",
      "Close ×",
      "Got it",
      "Dismiss",
      "Continue without accepting",
      "Continue without accepting cookies",
      "×",
      "✕",
      "✖",
      "x",
      "X",
    ];
    for (const label of safe) {
      expect(isSafeDismissLabel(label), JSON.stringify(label)).toBe(true);
    }
  });

  it("rejects accept/allow/agree/login/sign up/buy/submit and continue shopping", () => {
    const unsafe = [
      "Accept",
      "Accept all",
      "Allow all",
      "Agree",
      "I agree",
      "Continue",
      "Continue shopping",
      "Submit",
      "Login",
      "Log in",
      "Sign up",
      "Sign in",
      "Buy",
      "Buy now",
      "Start",
      "Start free trial",
      "Subscribe",
      "OK",
      "Close and accept",
      "Close account",
      "Reject and accept",
      "× Accept all",
      "",
      "   ",
      "a".repeat(80),
    ];
    for (const label of unsafe) {
      expect(isSafeDismissLabel(label), JSON.stringify(label)).toBe(false);
    }
  });
});

function makeFakePage(
  config: {
    result?: any;
    evaluateError?: Error;
    keyboardError?: Error;
    waitError?: Error;
    noEvaluate?: boolean;
    noKeyboard?: boolean;
    noWait?: boolean;
  } = {},
) {
  const page: any = {};
  if (!config.noEvaluate) {
    page.evaluate = vi.fn(async (_fn: any, _arg?: any) => {
      if (config.evaluateError) throw config.evaluateError;
      return config.result;
    });
  }
  if (!config.noKeyboard) {
    page.keyboard = {
      press: vi.fn(async (_key: string) => {
        if (config.keyboardError) throw config.keyboardError;
      }),
    };
  }
  if (!config.noWait) {
    page.waitForTimeout = vi.fn(async (_ms: number) => {
      if (config.waitError) throw config.waitError;
    });
  }
  return page;
}

describe("dismissOverlays", () => {
  it("returns normalized dismissed labels from evaluate and presses Escape", async () => {
    const page = makeFakePage({
      result: {
        dismissed: [
          'button#onetrust-reject-all-handler "Reject All"',
          '  button.close "Close"\n',
        ],
        attempted: 2,
      },
    });
    const out = await dismissOverlays(page, { waitMs: 50 });
    expect(out).toEqual<DismissResult>({
      dismissed: ['button#onetrust-reject-all-handler "Reject All"', 'button.close "Close"'],
      attempted: 2,
    });
    expect(page.evaluate).toHaveBeenCalledWith(DISMISS_OVERLAYS_SNIPPET);
    expect(page.keyboard.press).toHaveBeenCalledWith("Escape");
    expect(page.waitForTimeout).toHaveBeenCalledWith(50);
  });

  it("guards maxClicks to the default, option, and hard cap", async () => {
    const labels = Array.from({ length: 12 }, (_, i) => `button#b${i} "Close"`);
    const page = makeFakePage({ result: { dismissed: labels, attempted: 12 } });
    const limited = await dismissOverlays(page, { maxClicks: 2, waitMs: 0 });
    expect(limited.dismissed).toEqual(labels.slice(0, 2));
    expect(limited.attempted).toBe(2);
    expect(page.evaluate).toHaveBeenCalledWith(DISMISS_OVERLAYS_SNIPPET, 2);

    const page10 = makeFakePage({ result: { dismissed: labels, attempted: 12 } });
    const ten = await dismissOverlays(page10, { maxClicks: 50, waitMs: 0 });
    expect(ten.dismissed.length).toBe(10);
    expect(ten.attempted).toBe(10);
    expect(page10.evaluate).toHaveBeenCalledWith(DISMISS_OVERLAYS_SNIPPET, 10);

    const page0 = makeFakePage({ result: { dismissed: labels, attempted: 12 } });
    const zero = await dismissOverlays(page0, { maxClicks: 0 });
    expect(zero).toEqual({ dismissed: [], attempted: 0 });
    expect(page0.keyboard.press).not.toHaveBeenCalled();
  });

  it("truncates long labels and drops non-strings", async () => {
    const page = makeFakePage({
      result: {
        dismissed: ["  button#x   " + "z".repeat(100) + ' "Close"', 42, "", null],
        attempted: 1,
      },
      noWait: true,
    });
    const out = await dismissOverlays(page);
    expect(out.dismissed.length).toBe(1);
    expect(out.dismissed[0].length).toBe(60);
    expect(out.attempted).toBe(1);
  });

  it("never throws when evaluate fails or is missing, and returns empty", async () => {
    const failed = makeFakePage({ evaluateError: new Error("evaluate failed") });
    await expect(dismissOverlays(failed)).resolves.toEqual({ dismissed: [], attempted: 0 });
    expect(failed.keyboard.press).not.toHaveBeenCalled();
    expect(failed.waitForTimeout).not.toHaveBeenCalled();

    const missing = makeFakePage({ noEvaluate: true });
    await expect(dismissOverlays(missing)).resolves.toEqual({ dismissed: [], attempted: 0 });

    const badShape = makeFakePage({ result: null });
    await expect(dismissOverlays(badShape, { waitMs: 0 })).resolves.toEqual({
      dismissed: [],
      attempted: 0,
    });
    expect(badShape.keyboard.press).not.toHaveBeenCalled();
  });

  it("survives keyboard/wait failures without throwing", async () => {
    const result = { dismissed: ['button.close "Close"'], attempted: 1 };
    const keyboardFail = makeFakePage({ result, keyboardError: new Error("no keyboard") });
    await expect(dismissOverlays(keyboardFail, { waitMs: 0 })).resolves.toEqual({
      dismissed: result.dismissed,
      attempted: 1,
    });

    const waitFail = makeFakePage({ result, waitError: new Error("no wait"), noKeyboard: true });
    await expect(dismissOverlays(waitFail, { waitMs: 100 })).resolves.toEqual({
      dismissed: result.dismissed,
      attempted: 1,
    });

    const bare = { evaluate: vi.fn(async () => result) };
    await expect(dismissOverlays(bare)).resolves.toEqual({
      dismissed: result.dismissed,
      attempted: 1,
    });
  });

  it("bounds waitForTimeout and skips it when the wait is zero", async () => {
    const result = { dismissed: [], attempted: 0 };
    const capped = makeFakePage({ result });
    await dismissOverlays(capped, { waitMs: 99_999 });
    expect(capped.waitForTimeout).toHaveBeenCalledWith(1000);

    const def = makeFakePage({ result });
    await dismissOverlays(def);
    expect(def.waitForTimeout).toHaveBeenCalledWith(150);

    const zero = makeFakePage({ result });
    await dismissOverlays(zero, { waitMs: 0 });
    expect(zero.waitForTimeout).not.toHaveBeenCalled();

    const negative = makeFakePage({ result });
    await dismissOverlays(negative, { waitMs: -20 });
    expect(negative.waitForTimeout).not.toHaveBeenCalled();
  });

  it("falls back to dismissed count when attempted is missing", async () => {
    const page = makeFakePage({
      result: { dismissed: ['button.close "Close"'] },
      noWait: true,
    });
    const out = await dismissOverlays(page);
    expect(out).toEqual({ dismissed: ['button.close "Close"'], attempted: 1 });
    expect(page.keyboard.press).toHaveBeenCalledWith("Escape");
  });

  it("reports urlChanged only when page.url moves during dismissal", async () => {
    let current = "https://example.com/start";
    const moved: any = {
      evaluate: vi.fn(async () => {
        current = "https://example.com/after";
        return { dismissed: [], attempted: 0 };
      }),
      url: () => current,
    };
    await expect(dismissOverlays(moved, { waitMs: 0 })).resolves.toEqual({
      dismissed: [],
      attempted: 0,
      urlChanged: true,
    });

    const stable = makeFakePage({ result: { dismissed: [], attempted: 0 } });
    stable.url = () => "https://example.com/same";
    await expect(dismissOverlays(stable, { waitMs: 0 })).resolves.toEqual({
      dismissed: [],
      attempted: 0,
    });
  });
});

describe("DISMISS_OVERLAYS_SNIPPET", () => {
  it("is a self-contained function expression with no outer references", () => {
    expect(typeof DISMISS_OVERLAYS_SNIPPET).toBe("function");
    const src = String(DISMISS_OVERLAYS_SNIPPET);
    expect(src).not.toContain("=>");
    expect(src).not.toContain("isSafeDismissLabel");
    expect(src).not.toContain("dismissOverlays");
    expect(src).not.toContain("HARD_MAX_CLICKS");
    expect(src).toContain("globalThis");

    const sourceFile = readFileSync(join(__dirname, "../src/overlays.ts"), "utf8");
    expect(sourceFile).toContain("globalThis as any");

    // Isolated scope: any free variable would throw ReferenceError here.
    const isolated = new Function("return (" + src + ")")();
    expect(isolated()).toEqual({ dismissed: [], attempted: 0 });
  });

  it("skips unsafe, hidden, covered, submit and out-of-overlay controls", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevW = (globalThis as any).innerWidth;
    const prevH = (globalThis as any).innerHeight;

    const clicked: string[] = [];
    const attrs: Record<string, Record<string, string>> = {};

    function node(tag: string, opts: any = {}) {
      const a: Record<string, string> = { ...(opts.attrs || {}) };
      if (opts.id !== undefined) a.id = opts.id;
      if (opts.type !== undefined) a.type = opts.type;
      if (opts.href !== undefined) a.href = opts.href;
      if (opts.role !== undefined) a.role = opts.role;
      attrs[opts.id || opts.text || tag] = a;
      const classes: string[] = opts.classes || [];
      const el: any = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id: opts.id || "",
        className: classes.join(" "),
        classList: classes,
        textContent: opts.text || "",
        hidden: !!opts.hidden,
        disabled: !!opts.disabled,
        form: opts.form || null,
        value: opts.value || "",
        children: [] as any[],
        _style: opts.style || {},
        _rect: opts.rect || { x: 0, y: 0, width: 20, height: 20 },
        _key: opts.id || opts.text || tag,
        _controls: opts.controls || [],
        getBoundingClientRect() {
          return this._rect;
        },
        getAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
        },
        hasAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name);
        },
        contains(other: any) {
          return other === this || this.children.indexOf(other) !== -1;
        },
        querySelectorAll(sel: string) {
          return sel === "button, a, [role='button']" ? this._controls : [];
        },
        click() {
          clicked.push(this.id || this.textContent);
        },
      };
      el.type = opts.type !== undefined ? opts.type : "";
      if (opts.href !== undefined) el.href = opts.href;
      for (const child of opts.children || []) el.children.push(child);
      return el;
    }

    const safeBtn = node("button", {
      id: "cookie-reject",
      type: "button",
      classes: ["btn", "reject"],
      text: "Reject all",
    });
    const acceptBtn = node("button", { id: "accept", type: "button", text: "Accept all" });
    const submitBtn = node("button", {
      id: "submit-close",
      type: "submit",
      text: "Close",
      form: {},
    });
    const defaultSubmit = node("button", { id: "default-submit", text: "Dismiss", form: {} });
    const hiddenBtn = node("button", {
      id: "hidden",
      type: "button",
      text: "Close",
      hidden: true,
    });
    const invisibleBtn = node("button", {
      id: "invisible",
      type: "button",
      text: "Close",
      style: { display: "none" },
    });
    const disabledBtn = node("button", {
      id: "disabled",
      type: "button",
      text: "Close",
      disabled: true,
    });
    const coveredBtn = node("button", {
      id: "covered",
      type: "button",
      text: "Dismiss",
      rect: { x: 300, y: 300, width: 20, height: 20 },
    });
    const hugeBtn = node("button", {
      id: "huge",
      type: "button",
      text: "Close",
      rect: { x: 0, y: 0, width: 1024, height: 768 },
    });
    const awayLink = node("a", { id: "away", href: "/away", text: "Close" });
    const mixedLabel = node("button", {
      id: "mixed",
      type: "button",
      text: "Close",
      attrs: { "aria-label": "Accept all and close" },
    });
    const iconClose = node("button", {
      id: "icon-close",
      type: "button",
      classes: ["close-icon"],
      text: "×",
      attrs: { "aria-label": "Close dialog" },
    });
    const hashLink = node("a", { id: "thanks", href: "#", text: "No thanks" });
    const emptyHrefLink = node("a", { id: "empty-href", href: "", text: "Close" });
    const xlinkLink = node("a", {
      id: "xlink-away",
      text: "Close",
      attrs: { "xlink:href": "/xlink-away" },
    });
    const divHref = node("div", {
      id: "div-href",
      text: "Close",
      attrs: { role: "button", href: "/div-href" },
    });
    const areaHref = node("area", {
      id: "area-href",
      text: "Close",
      attrs: { role: "button", href: "/area-href" },
    });
    const labelSubmit = node("label", {
      id: "label-submit",
      text: "Close",
      attrs: { role: "button", for: "submit-input" },
    });
    const classClose = node("button", {
      id: "class-close",
      type: "button",
      classes: ["banner-close"],
      text: "Got it",
    });
    const extraSafe = node("button", { id: "extra", type: "button", text: "Close" });
    const overlayControls = [
      safeBtn,
      acceptBtn,
      submitBtn,
      defaultSubmit,
      hiddenBtn,
      invisibleBtn,
      disabledBtn,
      coveredBtn,
      hugeBtn,
      awayLink,
      mixedLabel,
      iconClose,
      hashLink,
      emptyHrefLink,
      xlinkLink,
      divHref,
      areaHref,
      labelSubmit,
      classClose,
      extraSafe,
    ];
    const overlay = node("div", {
      id: "cookie-banner",
      style: { position: "fixed", zIndex: "9999" },
      rect: { x: 0, y: 0, width: 400, height: 300 },
      controls: overlayControls,
    });

    const dialogClose = node("button", {
      id: "dialog-close",
      type: "button",
      text: "×",
      attrs: { "aria-label": "Close dialog" },
      rect: { x: 620, y: 140, width: 20, height: 20 },
    });
    const dialog = node("div", {
      id: "dialog",
      role: "dialog",
      text: "",
      rect: { x: 600, y: 100, width: 200, height: 120 },
      controls: [dialogClose],
    });

    const knownBtn = node("button", {
      id: "onetrust-reject-all-handler",
      type: "button",
      text: "Reject All",
      rect: { x: 0, y: 400, width: 20, height: 20 },
    });
    const knownDiv = node("div", {
      id: "known-div",
      text: "Close",
      rect: { x: 0, y: 450, width: 20, height: 20 },
    });
    const outsideBtn = node("button", {
      id: "outside",
      type: "button",
      text: "Close",
      rect: { x: 0, y: 500, width: 20, height: 20 },
    });

    const styleMap = new Map<any, any>();
    const visible = { display: "block", visibility: "visible", opacity: "1", position: "static" };
    styleMap.set(overlay, { ...visible, position: "fixed", zIndex: "9999" });
    styleMap.set(invisibleBtn, { ...visible, display: "none" });

    (globalThis as any).innerWidth = 1024;
    (globalThis as any).innerHeight = 768;
    (globalThis as any).getComputedStyle = (el: any) => styleMap.get(el) || visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "#onetrust-reject-all-handler") return [knownBtn];
        if (sel === ".onetrust-close-btn-handler") return [knownDiv];
        if (sel === "*") return [overlay, dialog, knownBtn, knownDiv, outsideBtn];
        if (sel === "dialog[open], [role='dialog'], [aria-modal='true']") return [dialog];
        return [];
      },
      elementFromPoint(x: number, y: number) {
        return x === 310 && y === 310 ? overlay : null;
      },
    };

    try {
      const out = DISMISS_OVERLAYS_SNIPPET();
      expect(out.attempted).toBe(6);
      expect(out.dismissed.length).toBe(6);
      expect(clicked).toEqual([
        "onetrust-reject-all-handler",
        "dialog-close",
        "cookie-reject",
        "icon-close",
        "class-close",
        "extra",
      ]);
      expect(out.dismissed[0]).toBe('button#onetrust-reject-all-handler "Reject All"');
      expect(out.dismissed[1]).toBe('button#dialog-close "×"');
      expect(out.dismissed[2]).toBe('button#cookie-reject "Reject all"');
      expect(out.dismissed[3]).toBe('button#icon-close "×"');
      for (const label of out.dismissed) {
        expect(label.length).toBeLessThanOrEqual(60);
      }
      for (const unsafeId of [
        "accept",
        "submit-close",
        "default-submit",
        "hidden",
        "invisible",
        "disabled",
        "covered",
        "huge",
        "away",
        "thanks",
        "empty-href",
        "xlink-away",
        "div-href",
        "area-href",
        "label-submit",
        "known-div",
        "mixed",
        "outside",
      ]) {
        expect(clicked).not.toContain(unsafeId);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevW === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevW;
      if (prevH === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevH;
    }
  });

  it("caps clicks at 6 by default and 10 hard max, and truncates labels", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const clicked: string[] = [];
    const controls: any[] = [];
    for (let i = 0; i < 14; i++) {
      const el: any = {
        tagName: "BUTTON",
        nodeType: 1,
        id: i === 0 ? "x".repeat(40) : "b" + i,
        className: "",
        classList: [],
        textContent: i === 0 ? "Reject all" : "Close",
        type: "button",
        form: null,
        children: [],
        getAttribute(name: string) {
          return name === "type" ? "button" : null;
        },
        hasAttribute() {
          return false;
        },
        getBoundingClientRect() {
          return { x: 10, y: 10, width: 20, height: 20 };
        },
        click() {
          clicked.push(this.id);
        },
      };
      controls.push(el);
    }
    const overlay: any = {
      tagName: "DIV",
      nodeType: 1,
      id: "overlay",
      classList: [],
      textContent: "",
      children: [],
      getAttribute() {
        return null;
      },
      hasAttribute() {
        return false;
      },
      getBoundingClientRect() {
        return { x: 0, y: 0, width: 400, height: 300 };
      },
      querySelectorAll() {
        return controls;
      },
    };
    const visible = { display: "block", visibility: "visible", opacity: "1", position: "static" };
    (globalThis as any).getComputedStyle = (el: any) =>
      el === overlay ? { ...visible, position: "fixed" } : visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "*") return [overlay];
        const known = ["#onetrust-reject-all-handler"];
        if (known.indexOf(sel) !== -1) return [];
        return [];
      },
    };
    try {
      const def = DISMISS_OVERLAYS_SNIPPET();
      expect(def.attempted).toBe(6);
      expect(def.dismissed.length).toBe(6);
      expect(def.dismissed[0].length).toBeLessThanOrEqual(60);

      clicked.length = 0;
      const ten = DISMISS_OVERLAYS_SNIPPET(10);
      expect(ten.attempted).toBe(10);
      expect(ten.dismissed.length).toBe(10);

      clicked.length = 0;
      const hard = DISMISS_OVERLAYS_SNIPPET(50);
      expect(hard.attempted).toBe(10);
      expect(hard.dismissed.length).toBe(10);

      clicked.length = 0;
      const zero = DISMISS_OVERLAYS_SNIPPET(0);
      expect(zero).toEqual({ dismissed: [], attempted: 0 });
      expect(clicked).toEqual([]);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("skips controls and roots hidden only by an opacity:0 ancestor", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevW = (globalThis as any).innerWidth;
    const prevH = (globalThis as any).innerHeight;
    const clicked: string[] = [];
    const attrs: Record<string, Record<string, string>> = {};

    function node(tag: string, opts: any = {}) {
      const a: Record<string, string> = { ...(opts.attrs || {}) };
      if (opts.id !== undefined) a.id = opts.id;
      if (opts.type !== undefined) a.type = opts.type;
      attrs[opts.id || opts.text || tag] = a;
      const classes: string[] = opts.classes || [];
      const el: any = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id: opts.id || "",
        className: classes.join(" "),
        classList: classes,
        textContent: opts.text || "",
        hidden: !!opts.hidden,
        type: opts.type !== undefined ? opts.type : "",
        children: [] as any[],
        parentElement: opts.parentElement || null,
        _key: opts.id || opts.text || tag,
        _rect: opts.rect || { x: 10, y: 10, width: 20, height: 20 },
        _controls: opts.controls || [],
        getBoundingClientRect() {
          return this._rect;
        },
        getAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
        },
        hasAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name);
        },
        contains(other: any) {
          return other === this || this.children.indexOf(other) !== -1;
        },
        querySelectorAll(sel: string) {
          return sel === "button, a, [role='button']" ? this._controls : [];
        },
        click() {
          clicked.push(this.id || this.textContent);
        },
      };
      return el;
    }

    const wrapper = node("div", { id: "hidden-wrap" });
    const safeBtn = node("button", {
      id: "safe-close",
      type: "button",
      text: "Close",
      attrs: { "aria-label": "Close dialog" },
    });
    const overlay = node("div", {
      id: "overlay",
      rect: { x: 0, y: 0, width: 400, height: 300 },
      controls: [safeBtn],
    });
    overlay.parentElement = wrapper;
    safeBtn.parentElement = overlay;
    wrapper.children = [overlay];
    const knownBtn = node("button", {
      id: "onetrust-reject-all-handler",
      type: "button",
      text: "Reject All",
    });
    knownBtn.parentElement = wrapper;

    const visibleRoot = node("div", {
      id: "visible-root",
      rect: { x: 500, y: 100, width: 200, height: 120 },
    });
    const hiddenInner = node("div", { id: "hidden-inner" });
    hiddenInner.parentElement = visibleRoot;
    const nestedHiddenBtn = node("button", {
      id: "nested-hidden",
      type: "button",
      text: "Close",
    });
    nestedHiddenBtn.parentElement = hiddenInner;
    visibleRoot._controls = [nestedHiddenBtn];

    const styleMap = new Map<any, any>();
    const visible = { display: "block", visibility: "visible", opacity: "1", position: "static" };
    styleMap.set(wrapper, { ...visible, opacity: "0" });
    styleMap.set(overlay, { ...visible, position: "fixed" });
    styleMap.set(hiddenInner, { ...visible, opacity: "0" });

    (globalThis as any).innerWidth = 1024;
    (globalThis as any).innerHeight = 768;
    (globalThis as any).getComputedStyle = (el: any) => styleMap.get(el) || visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "#onetrust-reject-all-handler") return [knownBtn];
        if (sel === "*") return [wrapper, overlay, knownBtn, visibleRoot, hiddenInner];
        if (sel === "dialog[open], [role='dialog'], [aria-modal='true']") return [visibleRoot];
        return [];
      },
    };
    try {
      const out = DISMISS_OVERLAYS_SNIPPET();
      expect(out).toEqual({ dismissed: [], attempted: 0 });
      expect(clicked).toEqual([]);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevW === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevW;
      if (prevH === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevH;
    }
  });

  it("excludes sticky headers and small floating widgets unless they have an overlay cue or are large high-z", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevW = (globalThis as any).innerWidth;
    const prevH = (globalThis as any).innerHeight;
    const clicked: string[] = [];
    const attrs: Record<string, Record<string, string>> = {};

    function node(tag: string, opts: any = {}) {
      const a: Record<string, string> = { ...(opts.attrs || {}) };
      if (opts.id !== undefined) a.id = opts.id;
      if (opts.type !== undefined) a.type = opts.type;
      attrs[opts.id || opts.text || tag] = a;
      const classes: string[] = opts.classes || [];
      const el: any = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id: opts.id || "",
        className: classes.join(" "),
        classList: classes,
        textContent: opts.text || "",
        hidden: false,
        disabled: false,
        form: null,
        value: opts.value || "",
        children: [] as any[],
        _rect: opts.rect || { x: 10, y: 10, width: 20, height: 20 },
        _key: opts.id || opts.text || tag,
        _controls: opts.controls || [],
        getBoundingClientRect() {
          return this._rect;
        },
        getAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
        },
        hasAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name);
        },
        contains(other: any) {
          return other === this || this.children.indexOf(other) !== -1;
        },
        querySelectorAll(sel: string) {
          return sel === "button, a, [role='button']" ? this._controls : [];
        },
        click() {
          clicked.push(this.id || this.textContent);
        },
      };
      el.type = opts.type !== undefined ? opts.type : "";
      return el;
    }

    const headerClose = node("button", { id: "header-close", type: "button", text: "Close" });
    const stickyHeader = node("header", {
      id: "site-header",
      classes: ["sticky-header"],
      rect: { x: 0, y: 0, width: 1024, height: 60 },
      controls: [headerClose],
    });
    const chatClose = node("button", { id: "chat-close", type: "button", text: "Close" });
    const chatWidget = node("div", {
      id: "chat-widget",
      classes: ["floating-chat"],
      rect: { x: 900, y: 640, width: 80, height: 60 },
      controls: [chatClose],
    });
    const lowZClose = node("button", { id: "lowz-close", type: "button", text: "Close" });
    const lowZ = node("div", {
      id: "low-layer",
      rect: { x: 0, y: 0, width: 1024, height: 768 },
      controls: [lowZClose],
    });
    const modalClose = node("button", { id: "modal-close", type: "button", text: "Close" });
    const backdrop = node("div", {
      id: "x9",
      classes: ["layer"],
      rect: { x: 0, y: 0, width: 1024, height: 768 },
      controls: [modalClose],
    });
    const consentClose = node("button", { id: "consent-close", type: "button", text: "Got it" });
    const consent = node("div", {
      id: "cookie-box",
      classes: ["widget"],
      rect: { x: 800, y: 20, width: 200, height: 100 },
      controls: [consentClose],
    });

    const styleMap = new Map<any, any>();
    const visible = { display: "block", visibility: "visible", opacity: "1", position: "static" };
    styleMap.set(stickyHeader, {
      ...visible,
      position: "sticky",
      zIndex: "100",
    });
    styleMap.set(chatWidget, { ...visible, position: "fixed", zIndex: "9999" });
    styleMap.set(lowZ, { ...visible, position: "fixed", zIndex: "50" });
    styleMap.set(backdrop, { ...visible, position: "fixed", zIndex: "1000" });
    styleMap.set(consent, { ...visible, position: "fixed", zIndex: "10" });

    (globalThis as any).innerWidth = 1024;
    (globalThis as any).innerHeight = 768;
    (globalThis as any).getComputedStyle = (el: any) => styleMap.get(el) || visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "dialog[open], [role='dialog'], [aria-modal='true']") return [];
        if (sel === "*") return [stickyHeader, chatWidget, lowZ, backdrop, consent];
        return [];
      },
      elementFromPoint() {
        return null;
      },
    };
    try {
      const out = DISMISS_OVERLAYS_SNIPPET();
      expect(out.attempted).toBe(2);
      expect(clicked).toEqual(["modal-close", "consent-close"]);
      for (const id of ["header-close", "chat-close", "lowz-close"]) {
        expect(clicked).not.toContain(id);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevW === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevW;
      if (prevH === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevH;
    }
  });

  it("allows INPUT type=button known-selector matches but rejects non-button inputs", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const clicked: string[] = [];
    const attrs: Record<string, Record<string, string>> = {};

    function node(tag: string, opts: any = {}) {
      const a: Record<string, string> = { ...(opts.attrs || {}) };
      if (opts.id !== undefined) a.id = opts.id;
      if (opts.type !== undefined) a.type = opts.type;
      attrs[opts.id || tag] = a;
      const el: any = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id: opts.id || "",
        className: "",
        classList: [],
        textContent: opts.text || "",
        hidden: false,
        disabled: false,
        form: null,
        value: opts.value || "",
        children: [] as any[],
        _rect: { x: 10, y: 10, width: 20, height: 20 },
        _key: opts.id || tag,
        getBoundingClientRect() {
          return this._rect;
        },
        getAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
        },
        hasAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name);
        },
        click() {
          clicked.push(this.id);
        },
      };
      el.type = opts.type !== undefined ? opts.type : "";
      return el;
    }

    const okInput = node("input", { id: "input-ok", type: "button", value: "Reject all" });
    const badInput = node("input", { id: "input-bad", type: "text", value: "Close" });
    const noTypeInput = node("input", { id: "input-no-type", value: "Close" });
    const visible = { display: "block", visibility: "visible", opacity: "1", position: "static" };
    (globalThis as any).getComputedStyle = () => visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "[data-testid='uc-reject-all-button']") return [okInput, badInput];
        if (sel === "[data-testid='uc-deny-all-button']") return [noTypeInput];
        if (sel === "*") return [];
        return [];
      },
      elementFromPoint() {
        return null;
      },
    };
    try {
      const out = DISMISS_OVERLAYS_SNIPPET();
      expect(out.attempted).toBe(1);
      expect(clicked).toEqual(["input-ok"]);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
    }
  });

  it("skips role=button, label and button controls nested inside anchor href ancestors", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevW = (globalThis as any).innerWidth;
    const prevH = (globalThis as any).innerHeight;
    const clicked: string[] = [];
    const attrs: Record<string, Record<string, string>> = {};

    function node(tag: string, opts: any = {}) {
      const a: Record<string, string> = { ...(opts.attrs || {}) };
      if (opts.id !== undefined) a.id = opts.id;
      if (opts.type !== undefined) a.type = opts.type;
      if (opts.href !== undefined) a.href = opts.href;
      if (opts.role !== undefined) a.role = opts.role;
      attrs[opts.id || tag] = a;
      const classes: string[] = opts.classes || [];
      const el: any = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id: opts.id || "",
        className: classes.join(" "),
        classList: classes,
        textContent: opts.text || "",
        hidden: false,
        disabled: false,
        form: null,
        value: "",
        children: [] as any[],
        parentElement: opts.parentElement || null,
        parentNode: opts.parentElement || null,
        _rect: opts.rect || { x: 20, y: 20, width: 24, height: 24 },
        _key: opts.id || tag,
        _controls: opts.controls || [],
        getBoundingClientRect() {
          return this._rect;
        },
        getAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
        },
        hasAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name);
        },
        contains(other: any) {
          return other === this || this.children.indexOf(other) !== -1;
        },
        querySelectorAll(sel: string) {
          return sel === "button, a, [role='button']" ? this._controls : [];
        },
        click() {
          clicked.push(this.id || this.textContent);
        },
      };
      el.type = opts.type !== undefined ? opts.type : "";
      if (opts.parentElement) opts.parentElement.children.push(el);
      return el;
    }

    const awayAnchor = node("a", { id: "away-anchor", attrs: { href: "/away" } });
    const nestedRole = node("div", {
      id: "nested-role",
      text: "Close",
      attrs: { role: "button" },
      parentElement: awayAnchor,
    });
    const middleWrap = node("span", { id: "middle-wrap", parentElement: awayAnchor });
    const nestedButton = node("button", {
      id: "nested-button",
      type: "button",
      text: "Dismiss",
      parentElement: middleWrap,
    });
    const nestedLabel = node("label", {
      id: "nested-label",
      text: "Close",
      attrs: { role: "button" },
      parentElement: awayAnchor,
    });
    const svgAnchor = node("a", { id: "svg-anchor", attrs: { "xlink:href": "/svg-away" } });
    const svgNested = node("div", {
      id: "svg-nested",
      text: "No thanks",
      attrs: { role: "button" },
      parentElement: svgAnchor,
    });
    const hrefCarrier = node("g", {
      id: "href-carrier",
      attrs: { "xlink:href": "/carrier-away" },
    });
    const carrierNested = node("button", {
      id: "carrier-nested",
      type: "button",
      text: "Got it",
      parentElement: hrefCarrier,
    });
    const safeBtn = node("button", {
      id: "safe-outside",
      type: "button",
      text: "Close",
    });
    const overlay = node("div", {
      id: "cookie-banner",
      classes: ["banner"],
      rect: { x: 0, y: 0, width: 400, height: 300 },
      controls: [nestedRole, nestedButton, nestedLabel, svgNested, carrierNested, safeBtn],
    });

    const visible = { display: "block", visibility: "visible", opacity: "1", position: "fixed" };
    (globalThis as any).innerWidth = 1024;
    (globalThis as any).innerHeight = 768;
    (globalThis as any).getComputedStyle = () => visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "*") return [overlay];
        return [];
      },
      elementFromPoint() {
        return null;
      },
    };
    try {
      const out = DISMISS_OVERLAYS_SNIPPET();
      expect(out.attempted).toBe(1);
      expect(out.dismissed).toEqual(['button#safe-outside "Close"']);
      expect(clicked).toEqual(["safe-outside"]);
      for (const unsafeId of [
        "nested-role",
        "nested-button",
        "nested-label",
        "svg-nested",
        "carrier-nested",
      ]) {
        expect(clicked).not.toContain(unsafeId);
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevW === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevW;
      if (prevH === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevH;
    }
  });

  it("fails closed when an anchor ancestor sits beyond the depth bound, but keeps shallow controls clickable", () => {
    const prevDoc = (globalThis as any).document;
    const prevGcs = (globalThis as any).getComputedStyle;
    const prevW = (globalThis as any).innerWidth;
    const prevH = (globalThis as any).innerHeight;
    const clicked: string[] = [];
    const attrs: Record<string, Record<string, string>> = {};

    function node(tag: string, opts: any = {}) {
      const a: Record<string, string> = { ...(opts.attrs || {}) };
      if (opts.id !== undefined) a.id = opts.id;
      if (opts.type !== undefined) a.type = opts.type;
      if (opts.href !== undefined) a.href = opts.href;
      if (opts.role !== undefined) a.role = opts.role;
      attrs[opts.id || tag] = a;
      const el: any = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        id: opts.id || "",
        className: "",
        classList: [],
        textContent: opts.text || "",
        hidden: false,
        disabled: false,
        form: null,
        value: "",
        children: [] as any[],
        parentElement: opts.parentElement || null,
        parentNode: opts.parentElement || null,
        _rect: opts.rect || { x: 20, y: 20, width: 24, height: 24 },
        _key: opts.id || tag,
        _controls: opts.controls || [],
        getBoundingClientRect() {
          return this._rect;
        },
        getAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
        },
        hasAttribute(name: string) {
          const map = attrs[this._key] || {};
          return Object.prototype.hasOwnProperty.call(map, name);
        },
        contains(other: any) {
          return other === this || this.children.indexOf(other) !== -1;
        },
        querySelectorAll(sel: string) {
          return sel === "button, a, [role='button']" ? this._controls : [];
        },
        click() {
          clicked.push(this.id || this.textContent);
        },
      };
      el.type = opts.type !== undefined ? opts.type : "";
      if (opts.parentElement) opts.parentElement.children.push(el);
      return el;
    }

    const deepAnchor = node("a", { id: "deep-anchor", attrs: { href: "/deep-away" } });
    let deepCursor: any = deepAnchor;
    for (let i = 0; i < 30; i++) {
      deepCursor = node("div", { id: "deep-wrap-" + i, parentElement: deepCursor });
    }
    const deepButton = node("button", {
      id: "deep-nested-button",
      type: "button",
      text: "Close",
      parentElement: deepCursor,
    });

    let shallowCursor: any = null;
    for (let i = 0; i < 10; i++) {
      shallowCursor = node("div", { id: "shallow-wrap-" + i, parentElement: shallowCursor });
    }
    const shallowButton = node("button", {
      id: "shallow-safe-button",
      type: "button",
      text: "Close",
      parentElement: shallowCursor,
    });

    const overlay = node("div", {
      id: "cookie-banner",
      classes: ["banner"],
      rect: { x: 0, y: 0, width: 400, height: 300 },
      controls: [deepButton, shallowButton],
    });

    const visible = { display: "block", visibility: "visible", opacity: "1", position: "fixed" };
    (globalThis as any).innerWidth = 1024;
    (globalThis as any).innerHeight = 768;
    (globalThis as any).getComputedStyle = () => visible;
    (globalThis as any).document = {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll(sel: string) {
        if (sel === "*") return [overlay];
        return [];
      },
      elementFromPoint() {
        return null;
      },
    };
    try {
      const out = DISMISS_OVERLAYS_SNIPPET();
      expect(out.attempted).toBe(1);
      expect(out.dismissed).toEqual(['button#shallow-safe-button "Close"']);
      expect(clicked).toEqual(["shallow-safe-button"]);
      expect(clicked).not.toContain("deep-nested-button");
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevGcs === undefined) delete (globalThis as any).getComputedStyle;
      else (globalThis as any).getComputedStyle = prevGcs;
      if (prevW === undefined) delete (globalThis as any).innerWidth;
      else (globalThis as any).innerWidth = prevW;
      if (prevH === undefined) delete (globalThis as any).innerHeight;
      else (globalThis as any).innerHeight = prevH;
    }
  });
});
