import { describe, expect, it } from "vitest";
import { captureScrollEvidence } from "../src/motion-scroll.js";
let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}
describe.skipIf(!available)("adaptive scroll evidence (Chromium)", () => {
  it("finds a JS scrub range within tolerance and does not pin a fixed non-animating nav", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<style>html,body{margin:0}body{height:3200px}.nav{position:fixed;top:0;left:0;width:800px;height:40px;background:#eee}#box{position:fixed;top:100px;left:0;width:50px;height:50px;background:red}</style><div class="nav"></div><div id="box"></div><script>
        const box=document.getElementById("box");
        const apply=()=>{const p=Math.max(0,Math.min(1,(scrollY-300)/1000));box.style.opacity=String(p);box.style.transform="translateY("+(50-p*50)+"px)"};
        addEventListener("scroll",apply,{passive:true});setInterval(apply,25);apply();
      </script>`);
      const raw = await captureScrollEvidence(page, { settleMs: 80, denseMs: 80 });
      const box = raw.tracks.find((t) => t.selector.includes("div:nth-of-type(2)"));
      expect(box, JSON.stringify(raw.tracks.map((t) => t.selector))).toBeTruthy();
      expect(box!.kind).toBe("scrub");
      expect(Math.abs(box!.startPx - 300)).toBeLessThanOrEqual(24);
      expect(Math.abs(box!.endPx - 1300)).toBeLessThanOrEqual(24);
      expect(raw.tracks.every((t) => !(t.pin && t.selector.endsWith("div:nth-of-type(1)")))).toBe(true);
    } finally { await browser.close(); }
  }, 60_000);

  it("samples modest scroll-range growth up to the measured maximum", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<style>html,body{margin:0}body{height:3200px}#box{position:fixed;top:100px;left:0;width:50px;height:50px;background:red}</style><div id="box"></div><script>
        const box=document.getElementById("box");
        let grown=false;
        const apply=()=>{
          if(scrollY>100 && !grown){grown=true;document.body.style.height="4000px";}
          const p=Math.max(0,Math.min(1,(scrollY-300)/3000));
          box.style.opacity=String(p);
        };
        addEventListener("scroll",apply,{passive:true});setInterval(apply,25);apply();
      </script>`);
      const raw = await captureScrollEvidence(page, { settleMs: 60, denseMs: 0 });
      const box = raw.tracks.find((t) => t.selector.includes("div"));
      expect(raw.maxScrollPx).toBe(3400);
      expect(raw.truncated, JSON.stringify(raw.limitations)).toBe(false);
      expect(box, JSON.stringify(raw.tracks.map((t) => t.selector))).toBeTruthy();
      const opacity = box!.channels.find((c) => c.property === "opacity");
      expect(opacity).toBeTruthy();
      expect(opacity!.samples[opacity!.samples.length - 1]!.y).toBeGreaterThanOrEqual(3388);
      expect(box!.endPx).toBeLessThanOrEqual(3400 + 24);
      expect(box!.endPx).toBeGreaterThanOrEqual(2960);
    } finally { await browser.close(); }
  }, 60_000);

  it("does not pin an in-flow/fixed-parent child but pins a fixed animating track", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<style>html,body{margin:0}body{height:2600px}#wrap{position:fixed;top:50px;left:100px;width:40px;height:40px}#child{width:20px;height:20px;background:blue;opacity:0}#fixedbox{position:fixed;top:120px;left:100px;width:20px;height:20px;background:red;opacity:0}</style><div id="wrap"><div id="child"></div></div><div id="fixedbox"></div><script>
        const child=document.getElementById("child");
        const fixedbox=document.getElementById("fixedbox");
        const apply=()=>{const p=Math.max(0,Math.min(1,(scrollY-200)/600));child.style.opacity=String(p);fixedbox.style.opacity=String(p)};
        addEventListener("scroll",apply,{passive:true});setInterval(apply,20);apply();
      </script>`);
      const raw = await captureScrollEvidence(page, { settleMs: 60, denseMs: 0, maxPositions: 24 });
      const child = raw.tracks.find((t) => t.selector.endsWith(">div"));
      const fixed = raw.tracks.find((t) => t.selector.includes("div:nth-of-type(2)"));
      expect(child, JSON.stringify(raw.tracks.map((t) => t.selector))).toBeTruthy();
      expect(fixed, JSON.stringify(raw.tracks.map((t) => t.selector))).toBeTruthy();
      expect(child!.pin).toBe(false);
      expect(fixed!.pin).toBe(true);
      expect(fixed!.pinSpacingPx).toBeNull();
      expect(fixed!.gaps).toContain("unmeasured-pin");
    } finally { await browser.close(); }
  }, 60_000);

  it("runs snippets through tsx/esbuild without __name errors", async () => {
    const { spawnSync } = await import("node:child_process");
    const script = `
      import { chromium } from "playwright";
      import { captureScrollEvidence } from "./src/motion-scroll.ts";
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
        await page.setContent('<style>html,body{margin:0}body{height:1600px}#b{position:fixed;top:10px;width:20px;height:20px;background:red}</style><div id="b"></div><script>const b=document.getElementById("b");const a=()=>{b.style.opacity=String(Math.min(1,scrollY/800))};addEventListener("scroll",a,{passive:true});a();</script>');
        const raw = await captureScrollEvidence(page, { settleMs: 60, denseMs: 0, maxPositions: 6 });
        if (!raw || !Array.isArray(raw.tracks)) throw new Error("bad result");
        console.log("TSX_OK");
      } finally {
        await browser.close();
      }
    `;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: process.cwd(), encoding: "utf8", timeout: 30000 },
    );
    expect(result.status, (result.stderr || "") + (result.stdout || "")).toBe(0);
    expect(result.stdout).toContain("TSX_OK");
  }, 60_000);

  it("captures a transient dense-window change that settles back to baseline", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`<style>html,body{margin:0}body{height:2400px}#flash{position:fixed;top:20px;left:0;width:30px;height:30px;background:red;opacity:0}</style><div id="flash"></div><script>
        const box=document.getElementById("flash");
        let timer=null;
        const apply=()=>{
          if(Math.abs(scrollY-818)<=30){
            box.style.opacity="1";
            if(timer) clearTimeout(timer);
            timer=setTimeout(()=>{box.style.opacity="0";},150);
          } else {
            box.style.opacity="0";
          }
        };
        addEventListener("scroll",apply,{passive:true});
      </script>`);
      const raw = await captureScrollEvidence(page, { settleMs: 80, denseMs: 160, maxPositions: 24 });
      const flash = raw.tracks.find((t) => t.channels.some((c) => c.property === "opacity"));
      expect(flash, JSON.stringify(raw.tracks.map((t) => ({ s: t.selector, c: t.channels.map((x) => x.property) })))).toBeTruthy();
      const opacity = flash!.channels.find((c) => c.property === "opacity")!;
      expect(opacity.samples.some((s) => s.value !== "0")).toBe(true);
    } finally { await browser.close(); }
  }, 60_000);
});
