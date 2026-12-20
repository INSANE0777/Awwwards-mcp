import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { captureMicroInteractions } from "../src/micro-interactions.js";
let available = false;
try { const { chromium } = await import("playwright"); const b = await chromium.launch(); await b.close(); available = true; } catch {}

function fixtureFile(name: string, html: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aww-micro-"));
  const file = join(dir, name);
  writeFileSync(file, html);
  return pathToFileURL(file).href;
}

describe.skipIf(!available)("micro interaction capture (Chromium)", () => {
  it("captures hover+descendant+pseudo+reverse, focus/active/toggle, pointer path and view transition", async () => {
    const url = fixtureFile("micro.html", `<!doctype html><style>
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
    const out = await captureMicroInteractions(url, { maxCandidates: 24 });
    const cardHover = out.interactions.find((i) => i.triggerSelector === ".card" && i.action === "hover" && !i.pseudo && i.targetSelector === ".card");
    expect(cardHover).toBeTruthy();
    expect(cardHover!.reverse).toBe(true);
    expect(cardHover!.timing.durationMs).toBe(300);
    expect(cardHover!.reverseTiming?.durationMs).toBe(300);
    expect(cardHover!.reverseTiming?.easing.normalized).toBe("ease-out");
    expect(cardHover!.mechanism).toBe("css-transition");
    expect(cardHover!.channels.length).toBeGreaterThan(0);
    expect(cardHover!.gaps).not.toContain("unmeasured-duration");
    expect(cardHover!.gaps).not.toContain("unmeasured-easing");
    expect(cardHover!.states.map((s) => s.name)).toEqual(expect.arrayContaining(["rest", "hover", "settled", "leaving", "reverse"]));
    const leaving = cardHover!.states.find((s) => s.name === "leaving")!;
    const reverseState = cardHover!.states.find((s) => s.name === "reverse")!;
    expect(leaving.timestampMs).toBeLessThan(reverseState.timestampMs);
    expect(reverseState.timestampMs).toBeGreaterThan(cardHover!.states.find((s) => s.name === "settled")!.timestampMs);
    expect(Object.keys(leaving.styles)).toContain("transform");
    expect(cardHover!.gaps).not.toContain("unmeasured-duration");

    expect(out.interactions.some((i) => i.pseudo === "::before")).toBe(true);
    expect(out.interactions.some((i) => i.targetSelector.includes("span"))).toBe(true);

    const focus = out.interactions.find((i) => i.action === "focus-visible");
    expect(focus).toBeTruthy();
    expect(focus!.timing.durationMs).toBe(200);

    expect(out.interactions.some((i) => i.action === "pointer-path")).toBe(true);
    expect(out.interactions.some((i) => i.action === "active")).toBe(true);
    expect(out.interactions.some((i) => i.action === "click" && i.states.some((s) => s.attrs["aria-expanded"] === "true"))).toBe(true);

    const vtTrigger = out.interactions.find((i) => i.mechanism === "view-transition");
    expect(vtTrigger).toBeTruthy();
    const vtBody = out.interactions.find((i) => i.mechanism === "view-transition" && i.targetSelector === "body");
    expect(vtBody).toBeTruthy();
    expect(vtBody!.states.some((s) => s.attrs["class"] === "alt")).toBe(true);
    expect(out.limitations.some((l) => l.includes("view transition document state changed"))).toBe(true);
    for (const interaction of out.interactions) {
      expect(typeof interaction.id).toBe("string");
      expect(typeof interaction.triggerSelector).toBe("string");
      expect(typeof interaction.reverse).toBe("boolean");
      expect(Number.isInteger(interaction.confidence * 100)).toBe(true);
      expect(interaction.timing).toBeTruthy();
      expect(Array.isArray(interaction.states)).toBe(true);
      expect(Array.isArray(interaction.channels)).toBe(true);
      expect(Array.isArray(interaction.gaps)).toBe(true);
      for (const state of interaction.states) {
        expect(typeof state.name).toBe("string");
        expect(typeof state.timestampMs).toBe("number");
        expect(Number.isFinite(state.timestampMs)).toBe(true);
      }
    }
  }, 90_000);

  it("hardens ambient/transient capture, channels, descendants, active/press and click hover conflation", async () => {
    const url = fixtureFile("hardening.html", `<!doctype html><style>
      .ambient{width:40px;height:40px;opacity:1;animation:drift 5s linear infinite;transition:transform .2s ease-out}
      .ambient:hover{transform:translateX(10px)}
      @keyframes drift{0%{opacity:1}50%{opacity:.5}100%{opacity:1}}
      .transient{width:40px;height:40px}.transient:hover{animation:bounce .4s ease .1s}
      @keyframes bounce{0%{transform:translateY(0)}50%{transform:translateY(-6px)}100%{transform:translateY(0)}}
      .multi:hover span{color:rgb(0,0,255)}
      .many:hover span{color:rgb(255,0,0)}
      .colortest{color:rgb(0,0,0);transition:color 1s linear}.colortest:hover{color:rgb(0,0,255)}
      .delay{width:20px;height:20px;background:#ccc;transition:transform .2s linear .25s}.delay:hover{transform:translateX(10px)}
      .act{border:2px solid rgb(0,0,0);background:#eee}.act:active{border-color:rgb(255,0,0);transform:scale(.95)}
      .hoverbtn{transition:transform .15s linear}.hoverbtn:hover{transform:translateY(-4px)}
      .toggle{transition:transform .15s linear}.toggle:hover{transform:translateY(-4px)}
      .jspath{width:40px;height:40px;background:#ddd}
    </style>
    <div class="ambient">ambient</div>
    <div class="transient">transient</div>
    <div class="multi"><span>one</span><span>two</span></div>
    <div class="many">${Array.from({ length: 26 }, (_, i) => `<span>s${i}</span>`).join("")}</div>
    <div class="colortest">color</div>
    <div class="delay"></div>
    <button class="act">Act</button>
    <button class="hoverbtn">HoverOnly</button>
    <button class="toggle" aria-expanded="false">Toggle</button>
    <div class="jspath" data-motion-pointer style="width:40px;height:40px"></div>
    <script>
      document.querySelector(".toggle").addEventListener("click", (e) => e.currentTarget.setAttribute("aria-expanded", String(e.currentTarget.getAttribute("aria-expanded") !== "true")));
      const j = document.querySelector(".jspath");
      j.addEventListener("pointermove", (e) => { const r = j.getBoundingClientRect(); j.style.transform = "translate(" + (e.clientX - r.left - 20) + "px," + (e.clientY - r.top - 20) + "px)"; });
    </script>`);
    const out = await captureMicroInteractions(url, { maxCandidates: 24 });

    const ambient = out.interactions.find((i) => i.action === "hover" && i.triggerSelector.includes("ambient"));
    expect(ambient, JSON.stringify(out.limitations)).toBeTruthy();
    expect(ambient!.mechanism).toBe("css-transition");
    expect(ambient!.timing.durationMs).toBe(200);
    expect(ambient!.channels.some((c) => c.property === "opacity")).toBe(false);
    expect(ambient!.gaps).toContain("snapshot-dynamic");
    expect(out.limitations.some((l) => l.includes("preexisting animation"))).toBe(true);

    const transient = out.interactions.find((i) => i.action === "hover" && i.triggerSelector.includes("transient"));
    expect(transient, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action, i.mechanism]))).toBeTruthy();
    expect(transient!.mechanism).toBe("css-animation");
    expect(transient!.timing.durationMs).toBe(400);
    expect(transient!.timing.delayMs).toBe(100);
    expect(transient!.timing.easing.raw).toBe("ease");
    expect(transient!.channels.length).toBeGreaterThan(0);

    const multiDesc = out.interactions.filter(
      (i) => i.action === "hover" && i.triggerSelector.includes("multi") && i.targetSelector.includes("span"),
    );
    const multiTargets = Array.from(new Set(multiDesc.map((i) => i.targetSelector)));
    expect(multiTargets.length).toBe(2);
    expect(multiTargets.every((t) => t.includes("nth-of-type"))).toBe(true);

    const many = out.interactions.filter(
      (i) => i.action === "hover" && i.triggerSelector.includes("many"),
    );
    expect(many.length).toBeGreaterThan(0);
    expect(many.some((i) => i.gaps.includes("budget-truncated"))).toBe(true);
    expect(out.truncated).toBe(true);
    expect(out.gaps).toContain("budget-truncated");
    expect(out.limitations.some((l) => l.includes("descendants capped at 24"))).toBe(true);

    const color = out.interactions.find(
      (i) => i.action === "hover" && i.triggerSelector.includes("colortest") && i.channels.some((c) => c.property === "color"),
    );
    expect(color, JSON.stringify(out.interactions.filter((i) => i.triggerSelector.includes("colortest")).map((i) => [i.action, i.channels.map((c) => c.property)]))).toBeTruthy();
    const colorChannel = color!.channels.find((c) => c.property === "color")!;
    expect(colorChannel.keyframes.length).toBeLessThanOrEqual(24);
    expect(colorChannel.keyframes[colorChannel.keyframes.length - 1]).toMatchObject({ offset: 1, value: "rgb(0, 0, 255)" });
    expect(colorChannel.gaps).toContain("budget-truncated");
    expect(out.limitations.some((l) => l.includes("keyframes truncated"))).toBe(true);

    const delay = out.interactions.find((i) => i.triggerSelector.includes("delay") && i.action === "hover");
    expect(delay).toBeTruthy();
    expect(delay!.timing.durationMs).toBe(200);
    expect(delay!.timing.delayMs).toBe(250);
    const delayChannel = delay!.channels.find((c) => c.property === "transform.x") ?? delay!.channels[0];
    expect(delayChannel).toBeTruthy();
    expect(delayChannel!.keyframes[0]!.offset).toBe(0);
    expect(delayChannel!.keyframes[delayChannel!.keyframes.length - 1]!.offset).toBe(1);
    for (let i = 1; i < delayChannel!.keyframes.length; i++) {
      expect(delayChannel!.keyframes[i]!.offset).toBeGreaterThanOrEqual(delayChannel!.keyframes[i - 1]!.offset);
    }

    const active = out.interactions.find((i) => i.action === "active" && i.triggerSelector.includes("act"));
    expect(active, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action]))).toBeTruthy();
    expect(out.interactions.some((i) => i.action === "press")).toBe(false);
    expect(active!.channels.some((c) => c.property === "borderColor")).toBe(true);
    expect(active!.channels.some((c) => c.property === "borderTopColor")).toBe(false);
    expect(active!.channels.some((c) => c.property === "borderStyle")).toBe(false);
    expect(active!.channels.some((c) => c.property === "borderWidth")).toBe(false);
    expect(color!.channels.map((c) => c.property)).toEqual(["color"]);

    const jsPath = out.interactions.find(
      (i) => i.action === "pointer-path" && i.triggerSelector.includes("jspath"),
    );
    expect(jsPath).toBeTruthy();
    expect(jsPath!.mechanism).toBe("js-raf");
    expect(jsPath!.timing.durationMs).toBeGreaterThan(0);

    expect(
      out.interactions.some((i) => i.action === "click" && i.triggerSelector.includes("hoverbtn")),
    ).toBe(false);
    const toggleClick = out.interactions.find(
      (i) => i.action === "click" && i.triggerSelector.includes("toggle"),
    );
    expect(toggleClick).toBeTruthy();
    const settled = toggleClick!.states.find((s) => s.name === "settled")!;
    expect(settled.attrs["aria-expanded"]).toBe("true");
    expect(Object.keys(settled.styles)).not.toContain("transform");
    expect(
      out.interactions.some((i) => i.action === "toggle" && i.triggerSelector.includes("toggle")),
    ).toBe(false);
  }, 90_000);

  it("propagates WAAPI keyframe easing and flags conflicts honestly", async () => {
    const url = fixtureFile("waapi.html", `<!doctype html><style>button{width:80px;height:30px;margin:10px}</style>
      <button class="waapi-ok">OK</button><button class="waapi-conflict">Conflict</button>
      <script>
        const a = document.querySelector(".waapi-ok");
        a.addEventListener("mouseenter", () => a.animate([{ opacity: 0, easing: "ease-out" }, { opacity: 1 }], { duration: 300, fill: "none" }));
        const b = document.querySelector(".waapi-conflict");
        b.addEventListener("mouseenter", () => b.animate([{ opacity: 0, easing: "ease-in" }, { opacity: 1 }], { duration: 250, easing: "ease-out", fill: "none" }));
      </script>`);
    const out = await captureMicroInteractions(url, { actions: ["hover"], maxCandidates: 6 });
    const ok = out.interactions.find((i) => i.triggerSelector.includes("waapi-ok"));
    expect(ok, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action, i.mechanism]))).toBeTruthy();
    expect(ok!.mechanism).toBe("waapi");
    expect(ok!.timing.durationMs).toBe(300);
    expect(ok!.timing.easing.normalized).toBe("ease-out");
    expect(ok!.timing.easing.source).toBe("exact");
    expect(
      ok!.channels.some((c) => c.keyframes.some((k) => k.easing === "ease-out")),
    ).toBe(true);

    const conflict = out.interactions.find((i) => i.triggerSelector.includes("waapi-conflict"));
    expect(conflict).toBeTruthy();
    expect(conflict!.mechanism).toBe("waapi");
    expect(conflict!.timing.durationMs).toBe(250);
    expect(conflict!.timing.easing.source).not.toBe("exact");
    expect(conflict!.gaps).toContain("unmeasured-easing");
    expect(out.limitations.some((l) => l.includes("WAAPI effect easing and keyframe easing conflict"))).toBe(true);
  }, 90_000);

  it("uses computed CSS animation timing even when runtime animation APIs throw", async () => {
    const url = fixtureFile("css-fallback.html", `<!doctype html><style>
      .anim{width:40px;height:40px}
      .anim:hover{animation:bounce .4s ease-in .1s}
      @keyframes bounce{0%{transform:translateY(0)}50%{transform:translateY(-6px)}100%{transform:translateY(0)}}
    </style><div class="anim">anim</div><script>
      try { Object.defineProperty(Document.prototype, "getAnimations", { value: function () { throw new Error("blocked"); }, configurable: true }); } catch {}
      try { Element.prototype.animate = function () { throw new Error("blocked"); }; } catch {}
    </script>`);
    const out = await captureMicroInteractions(url, { actions: ["hover"], maxCandidates: 2 });
    const anim = out.interactions.find((i) => i.triggerSelector.includes("anim"));
    expect(anim, JSON.stringify({ interactions: out.interactions.map((i) => [i.triggerSelector, i.action, i.mechanism]), limitations: out.limitations })).toBeTruthy();
    expect(anim!.mechanism).toBe("css-animation");
    expect(anim!.timing.durationMs).toBe(400);
    expect(anim!.timing.delayMs).toBe(100);
    expect(anim!.timing.easing.raw).toBe("ease-in");
  }, 90_000);

  it("redacts Playwright action timeout errors containing DOM secrets", async () => {
    const url = fixtureFile("secret.html", `<!doctype html><style>button:hover{color:rgb(255,0,0)}</style>
      <button data-token="SECRET_ATTR_VALUE" style="width:120px;height:40px">CUSTOMER_SECRET_TEXT</button>
      <div style="position:fixed;inset:0;z-index:100;background:rgba(255,255,255,0.01)"></div>`);
    const out = await captureMicroInteractions(url, { actions: ["hover"], maxCandidates: 2 });
    expect(out.gaps).toContain("interaction-unreachable");
    expect(out.limitations.some((l) => l.includes("action hover failed"))).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/SECRET_ATTR_VALUE|CUSTOMER_SECRET_TEXT|data-token/);
  }, 90_000);

  it("skips hover on a touch-only viewport with a note", async () => {
    const url = fixtureFile("touch.html", `<!doctype html><style>
      .touch:hover{transform:translateY(-4px)}
    </style><div class="touch" style="width:40px;height:40px;background:#ccc">touch</div>`);
    const out = await captureMicroInteractions(url, { viewport: "mobile", actions: ["hover"] });
    expect(out.interactions).toEqual([]);
    expect(out.limitations.some((l) => l.includes("touch-only context"))).toBe(true);
  }, 90_000);

  it("ignores preexisting GSAP rows and flags GSAP conflicts with CSS", async () => {
    const url = fixtureFile("gsap.html", `<!doctype html><style>
      .card{width:60px;height:40px;background:#ccc;transition:transform .2s ease-out}
      .card:hover{transform:translateY(-5px)}
      .conflict{width:60px;height:40px;background:#eee;transition:opacity .2s linear}
      .conflict:hover{opacity:.5}
    </style><div class="card">Card</div><div class="conflict">Conflict</div>
    <script>
      const card = document.querySelector(".card");
      const conflict = document.querySelector(".conflict");
      const rows = [{
        trigger: card,
        start: 0,
        end: 1000,
        vars: { scrub: true },
        animation: { getChildren: () => [{ targets: () => [card], startTime: () => 0, duration: () => 5, vars: { transform: "translateY(-5px)", ease: "power1.out", duration: 5 } }] },
      }];
      window.ScrollTrigger = { getAll: () => rows };
      conflict.addEventListener("mouseenter", () => {
        rows.push({
          trigger: conflict,
          start: 0,
          end: 500,
          vars: { scrub: false },
          animation: { getChildren: () => [{ targets: () => [conflict], startTime: () => 0, duration: () => 2, vars: { opacity: 1, ease: "power2.out", duration: 2 } }] },
        });
      });
    </script>`);
    const out = await captureMicroInteractions(url, { actions: ["hover"], maxCandidates: 6 });
    const card = out.interactions.find(
      (i) => i.triggerSelector.includes("card") && i.action === "hover",
    );
    expect(card, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action, i.mechanism]))).toBeTruthy();
    expect(card!.mechanism).toBe("css-transition");
    expect(card!.timing.durationMs).toBe(200);
    expect(card!.timing.easing.normalized).toBe("ease-out");
    expect(card!.gaps).toContain("snapshot-dynamic");
    expect(out.limitations.some((l) => l.includes("preexisting GSAP registry entry ignored"))).toBe(true);

    const conflictInteraction = out.interactions.find(
      (i) => i.triggerSelector.includes("conflict") && i.action === "hover",
    );
    expect(conflictInteraction).toBeTruthy();
    expect(conflictInteraction!.mechanism).toBe("css-transition");
    expect(conflictInteraction!.timing.durationMs).toBe(200);
    expect(conflictInteraction!.gaps).toContain("snapshot-dynamic");
    expect(out.limitations.some((l) => l.includes("GSAP registry conflicts with CSS/WAAPI"))).toBe(true);
    expect(out.interactions.some((i) => i.mechanism === "gsap-tween")).toBe(false);
  }, 90_000);

  it("captures pure JS-rAF click transients returning to rest", async () => {
    const url = fixtureFile("click-raf.html", `<!doctype html><style>
      .raf{width:80px;height:36px;background:#ddd}
    </style><button class="raf">RAF</button>
    <script>
      const raf = document.querySelector(".raf");
      raf.addEventListener("click", () => {
        const start = performance.now();
        const step = (now) => {
          const t = Math.min(1, (now - start) / 300);
          raf.style.transform = "translateX(" + (Math.sin(Math.PI * t) * 24) + "px)";
          if (t < 1) requestAnimationFrame(step);
          else raf.style.transform = "translateX(0px)";
        };
        requestAnimationFrame(step);
      });
    </script>`);
    const out = await captureMicroInteractions(url, { actions: ["click"], maxCandidates: 4 });
    const raf = out.interactions.find(
      (i) => i.triggerSelector.includes("raf") && i.action === "click",
    );
    expect(raf, JSON.stringify({ interactions: out.interactions.map((i) => [i.triggerSelector, i.action, i.mechanism]), limitations: out.limitations })).toBeTruthy();
    expect(raf!.mechanism).toBe("js-raf");
    expect(raf!.timing.durationMs).toBeGreaterThan(0);
    expect(raf!.channels.some((c) => c.property.includes("transform"))).toBe(true);
    expect(raf!.channels.some((c) => c.keyframes.length >= 3)).toBe(true);
  }, 90_000);

  it("stores reverse timing separately, emits reverse gaps only for animated reversals, truncates wide states", async () => {
    const url = fixtureFile("reverse-wide.html", `<!doctype html><style>
      .inst{width:40px;height:20px;background:#ccc}
      .inst:hover{transition:transform .2s linear;transform:translateX(8px)}
      .wide{width:60px;height:20px;color:rgb(0,0,0);background-color:rgb(0,0,0);background-position:0px 0px;background-size:auto;opacity:1;filter:blur(0px);box-shadow:none;letter-spacing:0px;border-radius:0px;border:1px solid rgb(0,0,0);outline:1px solid rgb(0,0,0);clip-path:inset(0px);scale:1;translate:0px;rotate:0deg;fill:rgb(0,0,0);stroke:rgb(0,0,0);text-shadow:none;font-weight:400}
      .wide:hover{color:rgb(1,2,3);background-color:rgb(4,5,6);background-position:5px 5px;background-size:20px 20px;opacity:.5;filter:blur(1px);box-shadow:0 0 4px rgb(0,0,0);letter-spacing:1px;border-radius:4px;border-color:rgb(10,11,12);outline-color:rgb(7,8,9);clip-path:inset(1px);scale:1.1;translate:2px;rotate:2deg;fill:rgb(1,1,1);stroke:rgb(2,2,2);text-shadow:0 0 1px rgb(0,0,0);font-weight:700}
    </style><div class="inst">inst</div><div class="wide">wide</div>`);
    const out = await captureMicroInteractions(url, { actions: ["hover"], maxCandidates: 6 });
    const inst = out.interactions.find(
      (i) => i.action === "hover" && i.triggerSelector.includes("inst") && !i.pseudo,
    );
    expect(inst, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action]))).toBeTruthy();
    expect(inst!.timing.durationMs).toBe(200);
    expect(inst!.timing.easing.normalized).toBe("linear");
    expect(inst!.gaps).not.toContain("unmeasured-duration");
    expect(inst!.gaps).not.toContain("unmeasured-easing");
    expect(inst!.reverseTiming?.durationMs ?? null).toBeNull();

    const wide = out.interactions.find(
      (i) => i.action === "hover" && i.triggerSelector.includes("wide") && !i.pseudo,
    );
    expect(wide, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action]))).toBeTruthy();
    expect(wide!.gaps).toContain("budget-truncated");
    expect(out.limitations.some((l) => l.includes("state keys capped at 16"))).toBe(true);
    for (const state of wide!.states) {
      expect(Object.keys(state.styles).length).toBeLessThanOrEqual(16);
    }
    expect(wide!.channels.some((c) => c.property === "borderTopColor")).toBe(false);
  }, 90_000);

  it("keeps hover/focus fairness across many buttons and emits press only when requested", async () => {
    const url = fixtureFile("fairness.html", `<!doctype html><style>
      .b{width:70px;height:28px;margin:2px;transition:none}
      .b:hover{color:rgb(255,0,0)}
      .b:focus-visible{outline:2px solid rgb(0,0,255)}
      .b:active{background-color:rgb(200,200,200)}
    </style>${Array.from({ length: 8 }, (_, i) => `<button class="b">B${i}</button>`).join("")}`);
    const def = await captureMicroInteractions(url, { maxCandidates: 24 });
    expect(def.interactions.some((i) => i.action === "hover")).toBe(true);
    expect(def.interactions.some((i) => i.action === "focus-visible")).toBe(true);
    expect(def.interactions.some((i) => i.action === "press")).toBe(false);

    const pressOut = await captureMicroInteractions(url, { actions: ["press"], maxCandidates: 8 });
    expect(pressOut.interactions.some((i) => i.action === "press")).toBe(true);
    expect(pressOut.interactions.some((i) => i.action === "active")).toBe(false);
    expect(pressOut.interactions.some((i) => i.action === "click" || i.action === "hover")).toBe(false);

    const bothOut = await captureMicroInteractions(url, {
      actions: ["active", "press"],
      maxCandidates: 8,
    });
    const pointerDown = bothOut.interactions.filter(
      (i) => i.action === "active" || i.action === "press",
    );
    expect(pointerDown.length).toBeGreaterThan(0);
    expect(pointerDown.every((i) => i.action === "active")).toBe(true);
    const pairKeys = pointerDown.map((i) => `${i.triggerSelector}|${i.targetSelector}`);
    expect(new Set(pairKeys).size).toBe(pairKeys.length);
  }, 90_000);

  it("does not treat a slow hover transition with a no-op click as click evidence", async () => {
    const url = fixtureFile("slow-noop.html", `<!doctype html><style>
      .slow-noop{width:90px;height:36px;background:#ddd;transition:transform .6s linear}
      .slow-noop:hover{transform:translateY(-10px)}
    </style><button class="slow-noop">Noop</button>
    <script>document.querySelector(".slow-noop").addEventListener("click", () => {});</script>`);
    const out = await captureMicroInteractions(url, { actions: ["click"], maxCandidates: 4 });
    expect(out.interactions.some((i) => i.action === "click")).toBe(false);
    expect(out.gaps).not.toContain("unmeasured-duration");
    expect(out.limitations.some((l) => l.includes("settle capped"))).toBe(false);
  }, 90_000);

  it("waits out a slow hover leave transition before reading the click settled state", async () => {
    const url = fixtureFile("slow-click.html", `<!doctype html><style>
      .slow-click{width:110px;height:36px;background-color:rgb(0,0,0);transition:transform .6s linear,background-color .2s linear}
      .slow-click:hover{transform:translateY(-10px)}
      .slow-click.clicked{background-color:rgb(255,0,0)}
    </style><button class="slow-click">Slow</button>
    <script>
      document.querySelector(".slow-click").addEventListener("click", (e) => {
        e.currentTarget.classList.add("clicked");
        e.currentTarget.setAttribute("aria-expanded", "true");
      });
    </script>`);
    const out = await captureMicroInteractions(url, { actions: ["click"], maxCandidates: 4 });
    const click = out.interactions.find((i) => i.action === "click");
    expect(click, JSON.stringify({ gaps: out.gaps, limitations: out.limitations })).toBeTruthy();
    const settled = click!.states.find((s) => s.name === "settled")!;
    expect(settled.attrs["aria-expanded"]).toBe("true");
    expect(settled.attrs["class"]).toBe("slow-click clicked");
    expect(settled.styles["backgroundColor"]).toBe("rgb(255, 0, 0)");
    expect(Object.keys(settled.styles)).not.toContain("transform");
    expect(click!.channels.some((c) => c.property === "transform")).toBe(false);
    expect(click!.channels.some((c) => c.property === "backgroundColor")).toBe(true);
    expect(click!.gaps).not.toContain("budget-truncated");
    expect(out.limitations.some((l) => l.includes("hover leave settle capped"))).toBe(false);
  }, 90_000);
});
