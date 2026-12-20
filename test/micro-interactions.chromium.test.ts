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
    const out = await captureMicroInteractions(url, { maxCandidates: 12 });
    const cardHover = out.interactions.find((i) => i.triggerSelector === ".card" && i.action === "hover" && !i.pseudo && i.targetSelector === ".card");
    expect(cardHover).toBeTruthy();
    expect(cardHover!.reverse).toBe(true);
    expect(cardHover!.timing.durationMs).toBe(300);
    expect(cardHover!.mechanism).toBe("css-transition");
    expect(cardHover!.channels.length).toBeGreaterThan(0);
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
    expect(JSON.stringify(out)).not.toMatch(/undefined/);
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
    const press = out.interactions.find((i) => i.action === "press" && i.triggerSelector.includes("act"));
    expect(active, JSON.stringify(out.interactions.map((i) => [i.triggerSelector, i.action]))).toBeTruthy();
    expect(press).toBeTruthy();
    expect(
      [...active!.channels, ...press!.channels].some((c) => c.property === "borderColor"),
    ).toBe(true);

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
});
