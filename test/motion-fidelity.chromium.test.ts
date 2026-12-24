import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { verifyMotionFidelity } from "../src/motion-fidelity.js";
let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

describe.skipIf(!available)("motion fidelity (Chromium)", () => {
  it("reports comparable metrics for identical local pages and deltas for a static build", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-mfid-"));
    const good = join(dir, "good.html"); const staticBuild = join(dir, "static.html");
    const moving = `<!doctype html><style>body{margin:0}body{height:3000px}#box{position:fixed;top:100px;left:20px;width:80px;height:80px;background:#e33}</style><div id="box"></div><script>const b=document.getElementById("box");addEventListener("scroll",()=>{const p=Math.max(0,Math.min(1,scrollY/800));b.style.opacity=String(p);b.style.transform="translateY("+(60-p*60)+"px)"},{passive:true});window.requestAnimationFrame=function(){return 0};window.setTimeout=function(){return 0};</script>`;
    writeFileSync(good, moving); writeFileSync(staticBuild, `<!doctype html><style>body{margin:0}body{height:3000px}#box{position:fixed;top:100px;left:20px;width:80px;height:80px;background:#e33}</style><div id="box"></div>`);
    try {
      const same = await verifyMotionFidelity({ referenceUrl: pathToFileURL(good).href, buildUrl: pathToFileURL(good).href });
      expect(same.status).toBe("comparable");
      expect(same.metrics.placement.missing).toBe(0);
      const diff = await verifyMotionFidelity({ referenceUrl: pathToFileURL(good).href, buildUrl: pathToFileURL(staticBuild).href });
      expect(diff.status).toBe("comparable");
      expect(diff.deltas.length).toBeGreaterThan(0);
      expect(diff.deltas.some((d) => d.kind === "missing-track" || d.kind === "trajectory" || d.kind === "trigger-range")).toBe(true);
      expect(diff.limitations.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("caps truncated deltas with a limitation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-mfid-cap-"));
    const ref = join(dir, "ref.html");
    const stat = join(dir, "static.html");
    const boxes = Array.from(
      { length: 30 },
      (_, i) =>
        `<div class="item" style="position:fixed;top:${10 + i * 5}px;left:20px;width:20px;height:4px;background:#e33"></div>`,
    ).join("");
    const page = (withScript: boolean) =>
      `<!doctype html><style>body{margin:0;height:3000px}</style>${boxes}` +
      (withScript
        ? `<script>const items=Array.from(document.querySelectorAll(".item"));addEventListener("scroll",()=>{const p=Math.max(0,Math.min(1,scrollY/800));for(let i=0;i<items.length;i++){items[i].style.opacity=String(p);}},{passive:true});</script>`
        : "");
    writeFileSync(ref, page(true));
    writeFileSync(stat, page(false));
    try {
      const result = await verifyMotionFidelity({
        referenceUrl: pathToFileURL(ref).href,
        buildUrl: pathToFileURL(stat).href,
      });
      expect(result.status).toBe("comparable");
      expect(result.deltas).toHaveLength(25);
      expect(result.limitations.some((line) => /capped at the 25 worst/i.test(line))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("captures and compares a CDP-only animation that produces no WAAPI snapshot or style change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-mfid-cdp-"));
    const ref = join(dir, "ref.html");
    const stat = join(dir, "static.html");
    const base = `<!doctype html><style>body{margin:0;height:3000px}#cdpbox{position:fixed;top:100px;left:20px;width:80px;height:80px;background:#e33;opacity:1}</style><div id="cdpbox"></div>`;
    const script = `<script>
      let started = false;
      addEventListener("scroll", () => {
        if (started || scrollY < 10) return;
        started = true;
        const el = document.getElementById("cdpbox");
        el.animate([{ opacity: "1" }, { opacity: "1" }], { duration: 1200, fill: "both" });
      }, { passive: true });
      window.requestAnimationFrame = function () { return 0 };
      window.setTimeout = function () { return 0 };
    </script>`;
    writeFileSync(ref, base + script);
    writeFileSync(stat, base);
    try {
      const same = await verifyMotionFidelity({
        referenceUrl: pathToFileURL(ref).href,
        buildUrl: pathToFileURL(ref).href,
      });
      expect(same.status).toBe("comparable");
      expect(same.deltas.some((d) => d.kind === "missing-track")).toBe(false);

      const diff = await verifyMotionFidelity({
        referenceUrl: pathToFileURL(ref).href,
        buildUrl: pathToFileURL(stat).href,
      });
      expect(diff.status).toBe("comparable");
      expect(diff.deltas.some((d) => d.kind === "missing-track")).toBe(true);
      expect(diff.metrics.placement.missing).toBeGreaterThanOrEqual(1);
      expect(diff.limitations.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("captures bounded macro evidence so text and visual track metrics are populated", async () => {
    const fixture = (name: string) =>
      pathToFileURL(join(process.cwd(), "scripts", "motion-bench", "fixtures", name)).href;
    const text = await verifyMotionFidelity({
      referenceUrl: fixture("text-counter-scramble.html"),
      buildUrl: fixture("text-counter-scramble.html"),
    });
    expect(text.status).toBe("comparable");
    expect(text.metrics.textAnimations).not.toBeNull();
    expect(text.metrics.textAnimations!.matched).toBeGreaterThanOrEqual(1);
    expect(text.metrics.textAnimations!.missing).toBe(0);
    expect(text.metrics.textAnimations!.kindMatches).toBeGreaterThanOrEqual(1);
    expect(text.metrics.textAnimations!.sequenceSimilarity).not.toBeNull();

    const canvas = await verifyMotionFidelity({
      referenceUrl: fixture("canvas-visual-fallback.html"),
      buildUrl: fixture("canvas-visual-fallback.html"),
    });
    expect(canvas.status).toBe("comparable");
    expect(canvas.metrics.visualTracks).not.toBeNull();
    expect(canvas.metrics.visualTracks!.matched).toBe(1);
    expect(canvas.metrics.visualTracks!.missing).toBe(0);
    expect(canvas.limitations.some((line) => /frames unavailable/i.test(line))).toBe(false);
    expect(canvas.metrics.visualTracks!.frameSimilarity).not.toBeNull();
    expect(canvas.metrics.visualTracks!.frameSimilarity!).toBeGreaterThanOrEqual(0.9);
    expect(canvas.metrics.visualTracks!.frameSimilarity!).toBeLessThanOrEqual(1);
    expect(canvas.metrics.visualTracks!.maxFrameDelta).not.toBeNull();
    expect(canvas.metrics.visualTracks!.maxFrameDelta!).toBeLessThan(0.05);
    expect(canvas.deltas.some((d) => d.kind === "missing-track")).toBe(false);
  }, 180_000);

  it("probes click interactions and reports state deltas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-mfid-click-"));
    const ref = join(dir, "ref.html");
    const stat = join(dir, "static.html");
    const page = (withScript: boolean) =>
      `<!doctype html><style>body{margin:0;height:1200px}#btn{position:fixed;top:20px;left:20px;padding:10px;background:#eee;color:#111}</style><button id="btn" aria-pressed="false">Toggle</button>` +
      (withScript
        ? `<script>const b=document.getElementById("btn");b.addEventListener("click",()=>{const on=b.getAttribute("aria-pressed")==="true";b.setAttribute("aria-pressed",String(!on));b.style.opacity=on?"1":"0.5";b.style.background=on?"#eee":"#4af";});</script>`
        : "");
    writeFileSync(ref, page(true));
    writeFileSync(stat, page(false));
    try {
      const result = await verifyMotionFidelity({
        referenceUrl: pathToFileURL(ref).href,
        buildUrl: pathToFileURL(stat).href,
      });
      expect(result.status).toBe("comparable");
      expect(result.aligned.interactionSteps).toBeGreaterThanOrEqual(1);
      expect(result.deltas.some((d) => d.kind === "interaction-state")).toBe(true);
      expect(result.metrics.interactions.stateScore).not.toBeNull();
      expect(result.metrics.interactions.stateScore!).toBeLessThan(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
