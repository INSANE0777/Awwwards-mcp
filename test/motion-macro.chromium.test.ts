import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureMacroMotion } from "../src/motion-macro.js";
let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

describe.skipIf(!available)("macro initial-load capture (Chromium)", () => {
  it("captures filmstrip, scene boundary, text counter and opaque canvas fallback", async () => {
    const { chromium } = await import("playwright");
    const dir = mkdtempSync(join(tmpdir(), "aww-macro-"));
    const file = join(dir, "macro.html");
    writeFileSync(file, `<!doctype html><style>body{margin:0;background:#111;color:#fff}#curtain{position:fixed;inset:0;background:#e33;animation:curtain 1.2s ease-in forwards}@keyframes curtain{to{transform:translateY(-100%)}}</style>
      <div id="curtain"></div><div id="count">0</div><canvas id="cv" width="200" height="100"></canvas>
      <script>let n=0; const c=document.getElementById("cv").getContext("2d"); const t0=performance.now();
        function tick(now){ const p=Math.min(1,(now-t0)/1800); document.getElementById("count").textContent=String(Math.round(p*100)); c.clearRect(0,0,200,100); c.fillStyle="#4af"; c.fillRect(p*120,20,50,50); if(p<1) requestAnimationFrame(tick); } requestAnimationFrame(tick);
      </script>`);
    const { macro, graph } = await captureMacroMotion(pathToFileURL(file).href, { fps: 30, durationMs: 2200 });
    expect(macro.frames.length).toBeGreaterThanOrEqual(10);
    expect(macro.scenes.length).toBeGreaterThanOrEqual(1);
    expect(macro.textAnimations.some((t) => t.kind === "counter")).toBe(true);
    expect(macro.visualTracks.some((t) => t.renderer === "canvas-2d" && t.opaque)).toBe(true);
    expect(graph.visualTracks.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(graph).length).toBeLessThanOrEqual(2_000_000);
  }, 90_000);
});
