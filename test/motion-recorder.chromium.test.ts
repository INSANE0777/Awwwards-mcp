import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  installMotionRecorder,
  MOTION_RECORDER_INIT_SNIPPET,
  MOTION_RECORDER_READ_SNIPPET,
} from "../src/motion-recorder.js";

let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

describe.skipIf(!available)("motion recorder (Chromium)", () => {
  it("captures WAAPI/GSAP metadata and survives hostile overrides/workers", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const session = await installMotionRecorder(page, { cdp: true });
      await page.setContent(`<div id="box" style="width:20px;height:20px"></div><script>
        document.getElementById("box").animate([{ opacity: 0, easing: "ease-out" }, { opacity: 1 }], { duration: 400, fill: "forwards" });
        window.ScrollTrigger = { getAll: () => [{ trigger: document.getElementById("box"), start: 10, end: 410, vars: { scrub: true, pin: true, snap: [0, 0.5, 1] }, animation: { getChildren: () => [{ targets: () => [document.getElementById("box")], startTime: () => 0.2, duration: () => 0.4, vars: { ease: "power2.out", stagger: 0.05 } }] } }] };
      </script>`);
      const capture = await session.read();
      expect(capture.waapi[0]).toMatchObject({ timing: { durationMs: 400 }, timeline: "document" });
      expect(capture.waapi[0]!.keyframes[0]).toMatchObject({ offset: 0, easing: "ease-out" });
      expect(capture.gsap[0]).toMatchObject({ scrub: true, pin: true, startPx: 10, endPx: 410 });
      expect(capture.gsap[0]!.snap?.points).toEqual([0, 0.5, 1]);
      expect(capture.gsap[0]!.children[0]!.ease).toBe("power2.out");
      expect(session.cdp === null || Array.isArray(session.cdp.events)).toBe(true);
      await page.evaluate(() => {
        window.ScrollTrigger = { get getAll() { throw new Error("hostile"); } };
        new Worker(URL.createObjectURL(new Blob(["setInterval(() => {}, 1000)"], { type: "text/javascript" })));
        if (HTMLCanvasElement.prototype.transferControlToOffscreen) document.createElement("canvas").transferControlToOffscreen();
      });
      const hostile = await session.read();
      expect(hostile.limitations.length).toBeGreaterThan(0);
      expect(hostile.opaque.workers).toBeGreaterThanOrEqual(1);
      expect(hostile.opaque.offscreenCanvases).toBeGreaterThanOrEqual(1);
      await session.dispose();
    } finally { await browser.close(); }
  }, 60_000);

  it("reads real GSAP ScrollTrigger children/timing with bound methods", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const fixturesDir = join(process.cwd(), "scripts/motion-bench/fixtures");
      const gsapPath = join(process.cwd(), "node_modules/gsap/dist/gsap.min.js");
      const scrollTriggerPath = join(process.cwd(), "node_modules/gsap/dist/ScrollTrigger.min.js");
      const readFixture = async (name: string) => {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.addInitScript({ path: gsapPath });
        await page.addInitScript({ path: scrollTriggerPath });
        const session = await installMotionRecorder(page, { cdp: false });
        await page.goto(pathToFileURL(join(fixturesDir, name)).href, { waitUntil: "load" });
        await page.waitForTimeout(100);
        const capture = await session.read();
        await session.dispose();
        await page.close();
        return capture;
      };

      const enter = await readFixture("gsap-enter-reveal.html");
      const enterRow = enter.gsap[0];
      expect(enterRow, JSON.stringify(enter.limitations)).toBeTruthy();
      expect(enterRow!.children.length).toBeGreaterThanOrEqual(3);
      expect(
        enterRow!.children.some((child) => child.durationMs === 600 && child.ease === "power2.out"),
        JSON.stringify(enterRow!.children),
      ).toBe(true);
      expect(enterRow!.children.every((child) => child.selector.length > 0)).toBe(true);
      expect(enter.limitations.join(" ")).not.toMatch(/GSAP child .* probe failed/);

      const pin = await readFixture("gsap-pin-snap-stagger.html");
      const pinRow = pin.gsap[0];
      expect(pinRow, JSON.stringify(pin.limitations)).toBeTruthy();
      expect(pinRow!.children.length).toBeGreaterThanOrEqual(3);
      expect(
        pinRow!.children.some((child) => child.durationMs === 1000 && child.ease === "none"),
        JSON.stringify(pinRow!.children),
      ).toBe(true);
      expect(
        pinRow!.children.some((child) => child.startTimeMs === 200 && child.durationMs === 500 && child.staggerMs === 100 && child.ease === "none"),
        JSON.stringify(pinRow!.children),
      ).toBe(true);
      expect(pinRow!.snap).toEqual({
        points: [0, 0.25, 0.5, 0.75, 1],
        direction: null,
        delayMs: 100000,
      });
      expect(pinRow!.pin).toBe(true);
      expect(pinRow!.scrub).toBe(true);
      expect(pin.limitations.join(" ")).not.toMatch(/GSAP child .* probe failed/);
    } finally { await browser.close(); }
  }, 60_000);

  it("captures distinct invocation-only WAAPI rows and property-indexed keyframes", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const session = await installMotionRecorder(page, { cdp: false });
      await page.setContent('<div id="box"></div>');
      await page.evaluate(() => {
        const section = document.createElement("section");
        section.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 400 });
        section.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400 });
        const article = document.createElement("article");
        article.animate({ opacity: [0, 1] }, { duration: 300 });
      });
      const capture = await session.read();
      const sectionRows = capture.waapi.filter((row) => row.selector === "section");
      expect(sectionRows).toHaveLength(2);
      expect(
        sectionRows
          .map((row) => row.keyframes.map((kf) => kf.props.opacity).join("->"))
          .sort(),
      ).toEqual(["0->1", "1->0"]);
      const indexed = capture.waapi.find((row) => row.selector === "article");
      expect(indexed, JSON.stringify(capture.waapi)).toBeTruthy();
      expect(indexed!.keyframes.map((kf) => kf.offset)).toEqual([0, 1]);
      expect(indexed!.keyframes.map((kf) => kf.props.opacity)).toEqual(["0", "1"]);
      await session.dispose();
    } finally { await browser.close(); }
  }, 60_000);

  it("keeps a finished invocation and a live same-shape animation with different values", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const session = await installMotionRecorder(page, { cdp: false });
      await page.setContent('<div id="box" style="width:20px;height:20px"></div>');
      const liveCount = await page.evaluate(async () => {
        const box = document.getElementById("box")!;
        const finished = box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500 });
        finished.finish();
        await finished.finished;
        const live = box.animate([{ opacity: 1 }, { opacity: 2 }], { duration: 500 });
        live.pause();
        return document.documentElement.getAnimations({ subtree: true }).length;
      });
      expect(liveCount).toBe(1);
      const capture = await session.read();
      expect(capture.waapi).toHaveLength(2);
      expect(
        capture.waapi
          .map((row) => row.keyframes.map((kf) => kf.props.opacity).join("->"))
          .sort(),
      ).toEqual(["0->1", "1->2"]);
      await session.dispose();
    } finally { await browser.close(); }
  }, 60_000);

  it("resolves CDP animation target selectors from backend node ids", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const session = await installMotionRecorder(page, { cdp: true });
      await page.setContent(`<div id="box" style="width:20px;height:20px"></div><script>
        document.getElementById("box").animate([{ opacity: 0 }, { opacity: 1 }], { duration: 400, fill: "both" });
      </script>`);
      expect(session.cdp).not.toBeNull();
      const deadline = Date.now() + 5000;
      let resolved: string | null = null;
      while (Date.now() < deadline) {
        const found = session.cdp!.events.find(
          (event) => typeof event.targetSelector === "string" && event.targetSelector.includes("div"),
        );
        if (found?.targetSelector) {
          resolved = found.targetSelector;
          break;
        }
        await page.waitForTimeout(25);
      }
      expect(resolved).toBe("html>body>div");
      await session.dispose();
    } finally { await browser.close(); }
  }, 60_000);

  it("restores hooks on dispose and reinstalls recorder state on a second install", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="box" style="width:20px;height:20px"></div>');
      await page.evaluate(() => {
        const g = window as any;
        g.__origHooks = {
          animate: Element.prototype.animate,
          io: g.IntersectionObserver,
          worker: g.Worker,
          offscreen: HTMLCanvasElement.prototype.transferControlToOffscreen,
          vt: document.startViewTransition,
          push: History.prototype.pushState,
          replace: History.prototype.replaceState,
        };
      });
      const first = await installMotionRecorder(page, { cdp: false });
      const wrapped = await page.evaluate(() => ({
        animateWrapped: Element.prototype.animate !== (window as any).__origHooks.animate,
        hooksMarker: "__aww_rec_hooks_installed" in window,
        statesMarker: "__aww_rec_states" in window,
      }));
      expect(wrapped).toEqual({ animateWrapped: true, hooksMarker: true, statesMarker: true });

      await first.dispose();
      const restored = await page.evaluate(() => {
        const g = window as any;
        const orig = g.__origHooks;
        return {
          animate: Element.prototype.animate === orig.animate,
          io: g.IntersectionObserver === orig.io,
          worker: g.Worker === orig.worker,
          offscreen: HTMLCanvasElement.prototype.transferControlToOffscreen === orig.offscreen,
          vt: document.startViewTransition === orig.vt,
          push: History.prototype.pushState === orig.push,
          replace: History.prototype.replaceState === orig.replace,
          hooksMarker: "__aww_rec_hooks_installed" in g,
          statesMarker: "__aww_rec_states" in g,
          animateMarker: "__aww_rec_animate_wrapped" in Element.prototype,
          ioMarker: !!(orig.io && orig.io.prototype && "__aww_rec_io_wrapped" in orig.io.prototype),
          offscreenMarker: "__aww_rec_offscreen_wrapped" in HTMLCanvasElement.prototype,
          vtMarker: "__aww_rec_vt_wrapped" in document,
          pushMarker: "__aww_rec_pushState_wrapped" in History.prototype,
          replaceMarker: "__aww_rec_replaceState_wrapped" in History.prototype,
        };
      });
      expect(restored).toEqual({
        animate: true,
        io: true,
        worker: true,
        offscreen: true,
        vt: true,
        push: true,
        replace: true,
        hooksMarker: false,
        statesMarker: false,
        animateMarker: false,
        ioMarker: false,
        offscreenMarker: false,
        vtMarker: false,
        pushMarker: false,
        replaceMarker: false,
      });

      const second = await installMotionRecorder(page, { cdp: false });
      await page.evaluate(() => {
        const box = document.getElementById("box")!;
        box.setAttribute("data-second", "1");
        box.appendChild(document.createElement("span"));
        box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, fill: "both" });
      });
      const capture = await second.read();
      expect(capture.mutations.length).toBeGreaterThan(0);
      expect(capture.waapi.length).toBeGreaterThan(0);
      expect(capture.limitations.join(" ")).not.toContain("state missing");
      await second.dispose();
    } finally { await browser.close(); }
  }, 60_000);

  it("sanitizes non-network schemes in-page and rejects selectors deeper than 64 levels", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="box" style="width:20px;height:20px"></div>');
      await page.evaluate(MOTION_RECORDER_INIT_SNIPPET, { key: "__probe_rec", maxRecords: 800 });
      await page.evaluate(() => {
        (window as any).ScrollTrigger = {
          getAll: () => [{
            trigger: document.getElementById("box"),
            start: 0,
            end: 100,
            vars: {
              backgroundImage: "url(javascript:\talert(secret-token))",
              content: "java\tscript:alert(secret-token)",
              maskImage: "url(https:/u:p@x.test/a.png?token=secret)",
              cursor: "image-set('https:/u:p@x.test/a.png' 1x)",
              filter: "url(user:pass@x)",
              background: "token:secret@x.test/path",
            },
            animation: null,
          }],
        };
      });
      const raw = await page.evaluate(MOTION_RECORDER_READ_SNIPPET, {
        key: "__probe_rec",
        maxRecords: 800,
      });
      const row = raw.gsap[0]!;
      expect(row.vars.backgroundImage).toMatch(/^url\(javascript:\)+$/);
      expect(row.vars.content).toMatch(/^javascript:/);
      expect(row.vars.maskImage).toBe("url(https://x.test/a.png)");
      expect(row.vars.cursor).not.toContain("u:p@");
      expect(row.vars.cursor).toContain("https://x.test/a.png");
      expect(row.vars.filter).toBe("url(x)");
      expect(row.vars.background).toBe("x.test/path");
      expect(JSON.stringify(row.vars)).not.toMatch(/secret-token|u:p@|user:pass@|secret@/);

      await page.evaluate(() => {
        (window as any).ScrollTrigger = undefined;
        let parent = document.body;
        for (let i = 0; i < 70; i++) {
          const child = document.createElement("div");
          parent.appendChild(child);
          parent = child;
        }
        parent.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, fill: "both" });
      });
      const deep = await page.evaluate(MOTION_RECORDER_READ_SNIPPET, {
        key: "__probe_rec",
        maxRecords: 800,
      });
      expect(deep.waapi).toHaveLength(0);
      expect(deep.truncated).toBe(true);
      expect(deep.limitations.join(" ").toLowerCase()).toContain("selector");
    } finally { await browser.close(); }
  }, 60_000);

  it("reports invocation property, mutation batch and renderer scan caps", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const session = await installMotionRecorder(page, { cdp: false });
      await page.setContent('<div id="box"></div>');
      await page.evaluate(() => {
        const props: Record<string, string | number> = {
          opacity: 0,
          transform: "translateX(0px)",
          color: "red",
          backgroundColor: "blue",
          width: "10px",
          height: "10px",
          top: "0px",
          left: "0px",
          right: "0px",
          bottom: "0px",
          borderRadius: "1px",
          filter: "none",
          clipPath: "none",
          zIndex: 0,
          letterSpacing: "0px",
          lineHeight: "1",
          marginTop: "0px",
          paddingTop: "0px",
          fontSize: "10px",
          boxShadow: "none",
          textShadow: "none",
          outlineColor: "red",
          strokeWidth: "1px",
          strokeDashoffset: "0px",
          rowGap: "0px",
          columnGap: "0px",
        };
        const detached = document.createElement("aside");
        detached.animate([props, { ...props, opacity: 1 }], { duration: 100, fill: "both" });

        const batch = document.createElement("div");
        document.body.appendChild(batch);
        for (let i = 0; i < 250; i++) batch.appendChild(document.createElement("span"));

        const holder = document.createElement("div");
        let html = "";
        for (let i = 0; i < 4001; i++) html += '<div class="rive"></div>';
        holder.innerHTML = html;
        document.body.appendChild(holder);
      });
      const capture = await session.read();
      expect(capture.truncated).toBe(true);
      const joined = capture.limitations.join(" ");
      expect(joined).toContain("WAAPI keyframe properties capped at 24");
      expect(joined).toContain("mutation events capped at 200");
      expect(joined).toContain("renderer node scan capped at 4000");
      await session.dispose();
    } finally { await browser.close(); }
  }, 60_000);
});
