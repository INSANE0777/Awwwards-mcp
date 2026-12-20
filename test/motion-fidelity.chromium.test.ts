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
    const moving = `<!doctype html><style>body{margin:0}body{height:3000px}#box{position:fixed;top:100px;left:20px;width:80px;height:80px;background:#e33}</style><div id="box"></div><script>const b=document.getElementById("box");addEventListener("scroll",()=>{const p=Math.max(0,Math.min(1,scrollY/800));b.style.opacity=String(p);b.style.transform="translateY("+(60-p*60)+"px)"},{passive:true});</script>`;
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
});
