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
});
