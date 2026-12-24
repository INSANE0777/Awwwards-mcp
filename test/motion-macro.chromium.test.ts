import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureMacroMotion } from "../src/motion-macro.js";
let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

function writeFixture(html: string): { dir: string; url: string } {
  const dir = mkdtempSync(join(tmpdir(), "aww-macro-"));
  const file = join(dir, "page.html");
  writeFileSync(file, html);
  return { dir, url: pathToFileURL(file).href };
}

describe.skipIf(!available)("macro initial-load capture (Chromium)", () => {
  it("captures filmstrip, scene boundary, text counter and opaque canvas fallback", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0;background:#111;color:#fff}#curtain{position:fixed;inset:0;background:#e33;animation:curtain 1.2s ease-in forwards}@keyframes curtain{to{transform:translateY(-100%)}}</style>
      <div id="curtain"></div><div id="count">0</div><canvas id="cv" width="200" height="100"></canvas>
      <script>let n=0; const c=document.getElementById("cv").getContext("2d"); const t0=performance.now();
        function tick(now){ const p=Math.min(1,(now-t0)/1800); document.getElementById("count").textContent=String(Math.round(p*100)); c.clearRect(0,0,200,100); c.fillStyle="#4af"; c.fillRect(p*120,20,50,50); if(p<1) requestAnimationFrame(tick); } requestAnimationFrame(tick);
      </script>`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 2200 });
      expect(macro.frames.length).toBeGreaterThanOrEqual(10);
      expect(macro.scenes.length).toBeGreaterThanOrEqual(1);
      const counter = macro.textAnimations.find((t) => t.kind === "counter");
      expect(counter).toBeTruthy();
      expect(counter!.samples.length).toBeLessThanOrEqual(24);
      // Sample counts depend on browser cadence under load; deterministic cap truncation is covered offline.
      if (counter!.samples.length >= 24) {
        expect(counter!.gaps).toContain("budget-truncated");
      }
      expect(macro.visualTracks.some((t) => t.renderer === "canvas-2d" && t.opaque)).toBe(true);
      expect(macro.truncated).toBe(true);
      expect(graph.truncated).toBe(true);
      expect(graph.gaps).toContain("budget-truncated");
      expect(graph.limitations.some((item) => /capped|truncated/i.test(item))).toBe(true);
      expect(graph.visualTracks.length).toBeGreaterThanOrEqual(1);
      const selectors = graph.visualTracks.map((t) => t.selector);
      expect(new Set(selectors).size).toBe(selectors.length);
      expect(graph.visualTracks.every((t) => t.frames.length > 0)).toBe(true);
      expect(graph.visualTracks.some((t) => t.gaps.includes("budget-truncated"))).toBe(true);
      expect(JSON.stringify(graph).length).toBeLessThanOrEqual(2_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("measures the full capture window from navigation start and respects the fps cap", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0;background:#111}#box{position:fixed;top:20px;left:20px;width:60px;height:60px;background:#4af;animation:move 0.8s linear infinite alternate}@keyframes move{to{transform:translateX(300px)}}</style>
      <div id="box"></div><div id="count">0</div>
      <script>let n=0;setInterval(()=>{document.getElementById("count").textContent=String(++n)},40);</script>`);
    try {
      const durationMs = 1500;
      const { macro } = await captureMacroMotion(url, { fps: 30, durationMs });
      expect(macro.frames.length).toBeGreaterThanOrEqual(10);
      expect(macro.frames.length).toBeLessThanOrEqual((30 * durationMs) / 1000);
      const firstAt = macro.frames[0]!.atMs;
      const lastAt = macro.frames[macro.frames.length - 1]!.atMs;
      expect(firstAt).toBeLessThan(200);
      expect(lastAt).toBeGreaterThanOrEqual(durationMs * 0.9);
      expect(lastAt - firstAt).toBeGreaterThanOrEqual(durationMs * 0.85);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("never leaks sensitive descendants or secrets into macro or graph", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}.x{content:"STYLE_SECRET"}</style>
      <div id="safe">0</div>
      <div id="leak">Visible Authorization: Bearer sk-live-SECRET123</div>
      <div id="prose">password is hunter2</div>
      <div id="api">apiKey="API_SECRET";hello</div>
      <div id="json">{"token":"JSON_SECRET","name":"ok"}</div>
      <div id="opaque">blob:https://user:pass@host/TOKEN_SECRET data:text/plain,DATA_SECRET filesystem:https://host/FS_SECRET view-source:https://host/VS_SECRET</div>
      <div id="keys">private_key: PRIVATE_SECRET_XYZ secret_key=SECRET_KEY_VALUE ssh_key: SSH_SECRET accessKey=AK_SECRET encryptionKey: ENC_SECRET Bearer abc12 Basic YQ==</div>
      <div id="wrap">VISIBLE_OK <input type="password" value="PW_SECRET"><input id="plain" value="INPUT_SECRET"><textarea>TA_SECRET</textarea><span contenteditable="true">CE_SECRET</span><script>window.__secret="SCRIPT_SECRET";</script><style>.y{content:"STYLE_SECRET"}</style><noscript>NOSCRIPT_SECRET</noscript><template>TEMPLATE_SECRET</template></div>
      <script>let n=0;const safe=document.getElementById("safe");function tick(){safe.textContent=String(++n);requestAnimationFrame(tick);}requestAnimationFrame(tick);window.__run="RUN_SECRET";</script>`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 2000 });
      const blob = JSON.stringify({ macro, graph });
      const textBlob = JSON.stringify({
        textSamples: macro.textSamples,
        textAnimations: macro.textAnimations,
        limitations: macro.limitations,
        graphLimitations: graph.limitations,
        graphText: graph.textAnimations,
      });
      for (const secret of [
        "sk-live-SECRET123",
        "hunter2",
        "API_SECRET",
        "JSON_SECRET",
        "TOKEN_SECRET",
        "DATA_SECRET",
        "FS_SECRET",
        "VS_SECRET",
        "PRIVATE_SECRET_XYZ",
        "SECRET_KEY_VALUE",
        "SSH_SECRET",
        "AK_SECRET",
        "ENC_SECRET",
        "PW_SECRET",
        "INPUT_SECRET",
        "TA_SECRET",
        "CE_SECRET",
        "SCRIPT_SECRET",
        "STYLE_SECRET",
        "NOSCRIPT_SECRET",
        "TEMPLATE_SECRET",
        "RUN_SECRET",
        "user:pass",
      ]) {
        expect(blob, secret).not.toContain(secret);
      }
      for (const shortSecret of ["abc12", "YQ=="]) {
        expect(textBlob, shortSecret).not.toContain(shortSecret);
      }
      expect(blob).not.toContain("Bearer abc12");
      expect(blob).not.toContain("Basic YQ==");
      expect(blob).not.toContain("[redacted]]");
      expect(macro.textAnimations.some((t) => t.kind === "counter")).toBe(true);
      expect(macro.textSamples.some((s) => s.text.includes("Visible"))).toBe(true);
      expect(macro.textSamples.some((s) => s.text.includes("[redacted]"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("marks route transitions with distinct scene labels and metadata limitations", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0;background:#111}#box{width:50px;height:50px;background:#4af;animation:m 0.6s linear infinite alternate}@keyframes m{to{transform:translateX(200px)}}</style>
      <div id="box"></div><div id="count">0</div>
      <script>let n=0;setInterval(()=>{document.getElementById("count").textContent=String(++n)},50);
        setTimeout(()=>{try{history.pushState({}, "", "#step-1");}catch(e){}},60);
        setTimeout(()=>{try{history.pushState({}, "", "#step-2");}catch(e){}},500);</script>`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 1300 });
      expect(macro.scenes.length).toBeGreaterThanOrEqual(2);
      expect(macro.scenes.some((s) => s.routeTransition === true)).toBe(true);
      expect(macro.scenes.some((s) => s.label !== "load")).toBe(true);
      expect(macro.scenes[0]!.routeTransition).toBe(true);
      for (const scene of macro.scenes) {
        expect((scene.endMs ?? 0) - (scene.startMs ?? 0)).toBeGreaterThanOrEqual(120);
      }
      expect(graph.scenes.some((s) => s.routeTransition === true)).toBe(true);
      const limitations = [...macro.limitations, ...graph.limitations].join(" ");
      expect(limitations).toMatch(/route change/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("maps SVG stroke growth to graph channels and flags morph/SMIL visual fallback", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}</style>
      <svg width="200" height="100"><line id="ln" x1="0" y1="10" x2="150" y2="10" stroke="#000" stroke-width="4" stroke-dasharray="10 5" /></svg>
      <svg width="200" height="100"><path id="morph" d="M0 0 L10 0 L20 10" stroke="#000" fill="none"><animate attributeName="d" to="M0 10 L10 10 L20 20" dur="1s" repeatCount="indefinite"/></path></svg>
      <script>
        const ln=document.getElementById("ln");
        const morph=document.getElementById("morph");
        const t0=performance.now();
        function tick(now){ const p=Math.min(1,(now-t0)/900);
          ln.style.strokeDashoffset=String(60*(1-p));
          ln.style.strokeDasharray="10 "+String(5+Math.round(p*10));
          morph.setAttribute("d", p<1 ? ("M0 0 L"+String(10+p*10)+" 0 L20 10") : "M0 10 L20 10 L40 20");
          if(p<1) requestAnimationFrame(tick); }
        requestAnimationFrame(tick);
      </script>`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 1400 });
      expect(macro.svgSamples.some((s) => s.strokeDashoffset !== null)).toBe(true);
      expect(macro.svgSamples.some((s) => s.strokeDasharray !== null)).toBe(true);
      expect(macro.svgSamples.some((s) => s.dHash !== null)).toBe(true);
      const svgTrack = graph.tracks.find((t) =>
        t.channels.some((c) => c.property === "stroke-dashoffset"),
      );
      expect(svgTrack, JSON.stringify(graph.tracks.map((t) => t.channels.map((c) => c.property)))).toBeTruthy();
      const channel = svgTrack!.channels.find((c) => c.property === "stroke-dashoffset")!;
      expect(channel.provenance).toBe("observed-time-series");
      expect(channel.confidence).toBeGreaterThan(0);
      expect(channel.confidence).toBeLessThanOrEqual(0.7);
      expect(channel.gaps.length).toBeGreaterThanOrEqual(1);
      expect(channel.keyframes.length).toBeGreaterThanOrEqual(2);
      expect(channel.keyframes.length).toBeLessThanOrEqual(24);
      const dasharrayChannel = svgTrack!.channels.find((c) => c.property === "stroke-dasharray");
      expect(dasharrayChannel, JSON.stringify(svgTrack!.channels)).toBeTruthy();
      expect(dasharrayChannel!.keyframes.length).toBeGreaterThanOrEqual(2);
      const dashValues = new Set(dasharrayChannel!.keyframes.map((k) => String(k.value)));
      expect(dashValues.size).toBeGreaterThanOrEqual(2);
      expect([...dashValues].some((value) => value.split(" ").length >= 2)).toBe(true);
      expect(graph.gaps).toContain("opaque-renderer");
      expect([...macro.limitations, ...graph.limitations].join(" ")).toMatch(/morph|smil/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("emits text animations only for leaf changed elements, not ancestor containers", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}</style>
      <div id="wrap"><span id="leaf">0</span></div>
      <div id="wrap2"><span id="leaf2">0</span></div>
      <script>let n=0;setInterval(()=>{document.getElementById("leaf").textContent=String(++n);document.getElementById("leaf2").textContent=String(++n)},40);</script>`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 800 });
      expect(macro.textAnimations.length).toBeGreaterThanOrEqual(1);
      expect(macro.textAnimations.every((t) => t.kind === "counter")).toBe(true);
      expect(macro.textAnimations.some((t) => /^html>body>div(:nth-of-type\(\d+\))?>span$/.test(t.selector))).toBe(true);
      expect(macro.textAnimations.some((t) => /^html>body>div(:nth-of-type\(\d+\))?$/.test(t.selector))).toBe(false);
      expect(macro.textAnimations.some((t) => t.selector === "html>body")).toBe(false);
      expect(macro.textSamples.every((s) => !/^html>body>div(:nth-of-type\(\d+\))?$/.test(s.selector))).toBe(true);
      expect(graph.textAnimations.some((t) => /^html>body>div(:nth-of-type\(\d+\))?>span$/.test(t.selector))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("does not truncate a no-renderer page with exactly 40 text candidates", async () => {
    const items = Array.from({ length: 40 }, (_, i) => `<div>item ${i}</div>`).join("");
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}body>div:first-child{width:20px;height:20px;background:#4af;animation:spin 0.5s linear infinite}@keyframes spin{to{transform:translateX(100px)}}</style>${items}`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 1200 });
      expect(macro.frames.length).toBeGreaterThan(24);
      expect(macro.visualTracks).toHaveLength(0);
      expect(macro.textSamples.length).toBe(40);
      expect(macro.truncated).toBe(false);
      expect(macro.limitations).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/capped.*40/i)]),
      );
      expect(graph.truncated).toBe(false);
      expect(graph.gaps).not.toContain("budget-truncated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("bounds large single text nodes and flags the extraction limit", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}</style>
      <div id="giant">${"A".repeat(40000)}</div><div id="safe">0</div>
      <script>let n=0;setInterval(()=>{document.getElementById("safe").textContent=String(++n)},40);</script>`);
    try {
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 700 });
      expect(macro.truncated).toBe(true);
      expect(macro.limitations.some((item) => /1024/.test(item))).toBe(true);
      expect(macro.textSamples.every((sample) => sample.text.length <= 120)).toBe(true);
      expect(macro.textSamples.some((sample) => sample.text.includes("AAAA"))).toBe(false);
      expect(macro.textAnimations.some((t) => t.kind === "counter")).toBe(true);
      expect(graph.truncated).toBe(true);
      expect(graph.gaps).toContain("budget-truncated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("omits text selectors for 65-deep short-tag chains instead of partial paths", async () => {
    const chain = "<x>".repeat(65) + '<span id="deep">0</span>' + "</x>".repeat(65);
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}</style>
      <div id="safe">0</div>${chain}
      <script>let n=0;setInterval(()=>{document.getElementById("safe").textContent=String(++n);document.getElementById("deep").textContent=String(++n)},40);</script>`);
    try {
      const { macro } = await captureMacroMotion(url, { fps: 30, durationMs: 600 });
      expect(macro.textSamples.length).toBeGreaterThan(0);
      expect(macro.textSamples.every((sample) => !/(?:>x){12,}/.test(sample.selector))).toBe(true);
      expect(macro.textAnimations.every((animation) => !/(?:>x){12,}/.test(animation.selector))).toBe(true);
      expect(JSON.stringify({ textSamples: macro.textSamples, textAnimations: macro.textAnimations })).not.toMatch(/(?:>x){12,}/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("returns bounded partial evidence on a hostile main-thread-blocked page", async () => {
    const { dir, url } = writeFixture(`<!doctype html><style>body{margin:0}#curtain{position:fixed;inset:0;background:#e33;animation:c 2s linear forwards}@keyframes c{to{opacity:0}}</style>
      <div id="curtain"></div><div id="count">0</div>
      <script>let n=0;setInterval(()=>{document.getElementById("count").textContent=String(++n)},40);setTimeout(()=>{for(;;){}},120);</script>`);
    try {
      const started = Date.now();
      const { macro, graph } = await captureMacroMotion(url, { fps: 30, durationMs: 300, timeoutMs: 1000 });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(15_000);
      expect(macro.truncated).toBe(true);
      expect(graph.truncated).toBe(true);
      expect(graph.gaps).toContain("budget-truncated");
      expect(JSON.stringify(graph).length).toBeLessThanOrEqual(2_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
