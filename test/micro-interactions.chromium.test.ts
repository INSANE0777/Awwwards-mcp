import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureMicroInteractions } from "../src/micro-interactions.js";
let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

describe.skipIf(!available)("micro interaction capture (Chromium)", () => {
  it("captures hover+descendant+pseudo+reverse, focus/active/toggle, pointer path and view transition", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aww-micro-"));
    const file = join(dir, "micro.html");
    writeFileSync(file, `<!doctype html><style>
      .card{transition:transform .3s ease-out,opacity .3s ease-out}.card:hover{transform:translateY(-8px);opacity:.8}
      .card:hover .title{color:rgb(255,0,0)} .card:hover::before{opacity:1;content:"x"}
      button{transition:transform .2s ease-in}.btn:focus-visible{outline:2px solid blue;transform:scale(1.05)}
      .toggle:active{transform:scale(.95)} .panel{opacity:0;transition:opacity .25s ease}.toggle[aria-expanded="true"]+.panel{opacity:1}
      .magnetic{transition:transform .15s linear}
    </style><div class="card"><span class="title">Title</span></div>
    <button class="btn">Focus</button><button class="toggle" aria-expanded="false">Toggle</button><div class="panel">Panel</div>
    <div class="magnetic" data-motion-pointer style="width:80px;height:80px;background:#ccc"></div>
    <button id="vt" class="vt">VT</button>
    <script>
      document.querySelector(".toggle").addEventListener("click", (e) => e.currentTarget.setAttribute("aria-expanded", String(e.currentTarget.getAttribute("aria-expanded") !== "true")));
      const m = document.querySelector(".magnetic"); m.addEventListener("pointermove", (e) => { const r = m.getBoundingClientRect(); m.style.transform = "translate(" + (e.clientX-r.left-40) + "px," + (e.clientY-r.top-40) + "px)"; });
      document.getElementById("vt").addEventListener("click", () => { if (document.startViewTransition) document.startViewTransition(() => { document.body.classList.toggle("alt"); }); });
    </script>`);
    const out = await captureMicroInteractions(pathToFileURL(file).href, { maxCandidates: 12 });
    expect(out.interactions.some((i) => i.action === "hover" && i.reverse && i.timing.durationMs)).toBe(true);
    expect(out.interactions.some((i) => i.pseudo === "::before" || i.targetSelector.includes("span"))).toBe(true);
    expect(out.interactions.some((i) => i.action === "focus-visible")).toBe(true);
    expect(out.interactions.some((i) => i.action === "pointer-path" || i.mechanism === "js-raf")).toBe(true);
    expect(out.interactions.some((i) => i.action === "click" && i.states.some((s) => s.attrs["aria-expanded"] === "true"))).toBe(true);
    expect(out.interactions.some((i) => i.mechanism === "view-transition" || i.gaps.includes("unsupported-css"))).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/undefined/);
  }, 90_000);
});

