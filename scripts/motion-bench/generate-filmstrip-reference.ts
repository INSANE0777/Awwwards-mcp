import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { MOTION_FIXTURE_CORPUS } from "./corpus.js";
import { structuralSelectorPath } from "./selectors.js";

const root = process.cwd();
const dir = join(root, "scripts/motion-bench/fixtures");
const PATH = structuralSelectorPath.toString();
const input = {
  schemaVersion: 1,
  generator: "independent fresh-page Playwright screenshots at fixture timeline checkpoints",
  fixtures: {} as Record<string, unknown>,
};
const browser = await chromium.launch();
try {
  for (const fixture of MOTION_FIXTURE_CORPUS.filter((f) => f.expected.filmstrip)) {
    const duration = fixture.expected.filmstrip!.maxDurationMs;
    const url = pathToFileURL(join(dir, fixture.file)).href;
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const t0 = Date.now();
    await page.goto(url, { waitUntil: "load" });
    const frames: any[] = [];
    const step = 50;
    for (let target = 0; target <= duration; target += step) {
      const elapsed = Date.now() - t0;
      if (target > elapsed) await page.waitForTimeout(target - elapsed);
      const actualAt = Math.min(duration, Date.now() - t0);
      const buf = await page.screenshot({ type: "jpeg", quality: 55 });
      const base64 = buf.toString("base64");
      const decoded = await page.evaluate(
        async ({ data, pathFn }: { data: string; pathFn: string }) => {
          const g = globalThis as any;
          if (typeof g.__name !== "function") g.__name = (fn: any) => fn;
          const resolve = new Function("el", `return (${pathFn})(el)`) as (el: any) => string;
          const bin = atob(data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
          const canvas = new OffscreenCanvas(8, 8);
          const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "medium";
          ctx.clearRect(0, 0, 8, 8);
          ctx.drawImage(bitmap, 0, 0, 8, 8);
          const px = ctx.getImageData(0, 0, 8, 8).data;
          const sig: number[] = [];
          for (let p = 0; p < 64; p++) {
            const lum = (0.299 * px[p * 4]! + 0.587 * px[p * 4 + 1]! + 0.114 * px[p * 4 + 2]!) / 255;
            sig.push(Math.round(Math.min(1, Math.max(0, lum)) * 10000) / 10000);
          }
          const rects: any[] = [];
          for (const el of Array.from(document.querySelectorAll("*"))) {
            const tag = String((el as any).tagName || "").toLowerCase();
            if (["script", "style", "head", "html", "body", "meta", "link", "title"].includes(tag)) continue;
            const sel = resolve(el);
            if (!sel) continue;
            const r = (el as any).getBoundingClientRect();
            rects.push({
              selector: sel,
              x: Math.round(r.x * 100) / 100,
              y: Math.round(r.y * 100) / 100,
              width: Math.round(r.width * 100) / 100,
              height: Math.round(r.height * 100) / 100,
            });
          }
          return { sig, rects };
        },
        { data: base64, pathFn: PATH },
      );
      frames.push({
        fraction: Math.round((actualAt / duration) * 10000) / 10000,
        atMs: actualAt,
        signature: decoded.sig,
        rects: decoded.rects,
      });
    }
    await context.close();
    (input.fixtures as any)[fixture.id] = { durationMs: duration, frames };
    console.log(fixture.id, "frames", frames.length, "lastAt", frames[frames.length - 1]?.atMs);
  }
} finally {
  await browser.close();
}
writeFileSync(join(dir, "..", "filmstrip-reference.json"), JSON.stringify(input) + "\n", "utf8");
