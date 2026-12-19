import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Cache } from "../src/cache.js";
import { recordSiteMotion } from "../src/motion.js";
import type { UnifiedMotionDna } from "../src/motion-dna.js";
import { createHandlers, MOTION_DNA_TTL_MS } from "../src/server.js";
import { registerGetMotionDna } from "../src/tools/build.js";

const dirs: string[] = [];
const tmpDir = () => {
  const d = mkdtempSync(join(tmpdir(), "awwwards-motion-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const URL_UNDER_TEST = "https://example.com";
const hashOf = (url: string) => createHash("sha1").update(url).digest("hex").slice(0, 10);

// Fake playwright whose page records the recording-pass calls (mirrors
// capture.test.ts's recordingFake). The evaluate fake dispatches on the
// snippet source like a mini browser: target discovery returns hover
// targets, the tour-height probe returns a page height, elementFromPoint
// lookups return a hit-box; everything else (cursor injection, pre-scroll,
// return-to-top) returns undefined. Arg-carrying evaluates (scroll steps,
// hit-box probes, cursor moves) are recorded without dispatching.
// flushVideo, when given, runs on context.close() — the point where a real
// context flushes its .webm into the (per-call) recordVideo dir.
// capturedEvals, when given, collects the serialized discovery callback and
// its forwarded argument ({ fn, arg }) so a test can execute it against a
// DOM stub (browser scripts must not close over Node-scope bindings).
function fakeChromium(
  calls: string[],
  mouse: { down: number; up: number },
  contextOpts: any[],
  flushVideo?: (recordVideoDir: string) => void,
  capturedEvals?: Array<{ fn: any; arg?: any }>,
) {
  const page = {
    goto: async (_u: string, o: any) => {
      calls.push("goto:" + o.waitUntil);
    },
    waitForTimeout: async (ms: number) => {
      calls.push("wait:" + ms);
    },
    evaluate: async (fn: any, arg?: any) => {
      const src = String(fn);
      // Hit-box lookups carry an argument AND need a dispatched return, so
      // they are matched by source before the arg-carrying fallback.
      if (src.includes("querySelectorAll")) {
        calls.push("eval:discover");
        capturedEvals?.push({ fn, arg });
        return [
          { x: 60, y: 300, safeClick: true },
          { x: 400, y: 700, safeClick: false },
        ];
      }
      if (src.includes("elementFromPoint")) {
        calls.push("eval:box");
        return { x: 60, y: 120 };
      }
      if (arg !== undefined) {
        calls.push("eval:arg");
        return undefined;
      }
      if (src.includes("body.scrollHeight")) {
        calls.push("eval:height");
        return 1200;
      }
      calls.push("eval:page");
      return undefined;
    },
    viewportSize: () => ({ width: 1440, height: 900 }),
    mouse: {
      move: async () => {
        calls.push("mouse:move");
      },
      down: async () => {
        mouse.down++;
      },
      up: async () => {
        mouse.up++;
      },
    },
  };
  return {
    launch: async () => ({
      newContext: async (opts: any) => {
        contextOpts.push(opts);
        const recordVideoDir: string = opts?.recordVideo?.dir;
        return {
          newPage: async () => page,
          close: async () => {
            calls.push("context:close");
            flushVideo?.(recordVideoDir); // the flush point
          },
        };
      },
      close: async () => {},
    }),
  };
}

describe("recordSiteMotion", () => {
  it("records the tour, extracts a filmstrip, and returns file + base64", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const mouse = { down: 0, up: 0 };
    const contextOpts: any[] = [];
    // The fake browser "flushes" its own .webm into the per-call recordVideo
    // dir on context.close(): the implementation globs *.webm out of that dir
    // and renames it to its URL-keyed name.
    const ffmpegCalls: Array<{ bin: string; video: string; strip: string; frames: number }> = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () =>
        ({ chromium: fakeChromium(calls, mouse, contextOpts, (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }) }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (bin, video, strip, frames) => {
        ffmpegCalls.push({ bin, video, strip, frames });
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });

    expect("error" in res).toBe(false);
    if ("error" in res) return;
    const hash = hashOf(URL_UNDER_TEST);
    expect(res.file).toBe(join(dir, `motion-${hash}-desktop.webm`));
    expect(res.frames).toBe(16); // default grid
    expect(res.base64).toBe(Buffer.from("strip-jpeg").toString("base64"));
    // The flushed webm was renamed into place; the per-call tmp dir is gone.
    expect(existsSync(res.file)).toBe(true);
    expect(readFileSync(res.file, "utf8")).toBe("fake-webm");
    const recordVideoDir: string = contextOpts[0].recordVideo.dir;
    expect(existsSync(recordVideoDir)).toBe(false);
    // ffmpeg received the renamed video and the strip target, default 16
    // frames, with the binary path passed through untouched.
    expect(ffmpegCalls).toEqual([
      {
        bin: "ffmpeg-stub-bin",
        video: res.file,
        strip: join(dir, `motion-${hash}-desktop-strip.jpg`),
        frames: 16,
      },
    ]);
    expect(existsSync(join(dir, `motion-${hash}-desktop-strip.jpg`))).toBe(true);
    // The recordVideo context points at a per-call tmp dir (mkdtemp under
    // cacheImagesDir, NOT a shared fixed dir) with the capture viewport.
    expect(recordVideoDir.startsWith(join(dir, ".video-tmp-"))).toBe(true);
    expect(contextOpts[0].viewport).toEqual({ width: 1440, height: 900 });
    // Flow shape: goto(load) → 4s preloader dwell → pre-scroll → scroll tour
    // (350ms steps) → discovery → hover tour (500ms dwells, one safe click)
    // → return to top → context.close() flush.
    expect(calls[0]).toBe("goto:load");
    expect(calls[1]).toBe("wait:4000");
    expect(calls.indexOf("eval:page")).toBeGreaterThan(calls.indexOf("wait:4000")); // preScroll after dwell
    expect(calls.indexOf("eval:discover")).toBeGreaterThan(calls.indexOf("eval:page")); // discovery after pre-render
    expect(calls.filter((c) => c === "eval:height").length).toBe(1); // tour height probe
    expect(calls.filter((c) => c === "wait:350").length).toBe(3); // 1200px page / 450px steps
    expect(calls.filter((c) => c === "wait:250").length).toBe(2); // into-view settle per target
    expect(calls.filter((c) => c === "wait:500").length).toBe(2); // hover dwell per target
    expect(calls.filter((c) => c === "wait:650").length).toBe(1); // click settle (one safe target)
    expect(mouse.down).toBe(1); // only the safeClick target is clicked
    expect(mouse.up).toBe(1);
    expect(calls[calls.length - 2]).toBe("wait:1500"); // ends back at the top
    expect(calls[calls.length - 1]).toBe("context:close"); // flush point
  });

  it("captures a motion timeline: dwell + scroll + hover + click + return phases and a cursor trail", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const mouse = { down: 0, up: 0 };
    const contextOpts: any[] = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, mouse, contextOpts, (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    // Old success fields unchanged (timeline is additive).
    expect(res.file).toBe(join(dir, `motion-${hashOf(URL_UNDER_TEST)}-desktop.webm`));
    expect(res.frames).toBe(16);
    expect(res.base64).toBe(Buffer.from("strip-jpeg").toString("base64"));

    const tl = res.timeline!;
    expect(typeof tl.t0).toBe("number");
    // ≥1 dwell + N scroll phases (N = fake tour steps: 1200px / 450px) + return.
    expect(tl.phases.filter((p) => p.kind === "dwell").length).toBeGreaterThanOrEqual(1);
    const scrolls = tl.phases.filter((p) => p.kind === "scroll");
    expect(scrolls.length).toBe(3);
    expect(scrolls.map((p) => p.scrollY)).toEqual([450, 900, 1350]);
    expect(tl.phases.some((p) => p.kind === "return")).toBe(true);
    // Hover phases match the fake discovery targets, in tour order (y-sorted).
    const hovers = tl.phases.filter((p) => p.kind === "hover");
    expect(hovers.map((p) => [p.targetX, p.targetY])).toEqual([
      [60, 300],
      [400, 700],
    ]);
    // One click phase — only the single safeClick target is clicked.
    expect(tl.phases.filter((p) => p.kind === "click").length).toBe(1);
    // All timestamps are relative and sane: non-negative start, end ≥ start.
    for (const p of tl.phases) {
      expect(p.startMs).toBeGreaterThanOrEqual(0);
      expect(p.endMs).toBeGreaterThanOrEqual(p.startMs);
    }
    // Trail: one point per moveCursor (2 targets, both resolve a hit-box),
    // monotonically non-decreasing tMs.
    expect(tl.trail.length).toBe(2);
    for (let i = 1; i < tl.trail.length; i++) {
      expect(tl.trail[i].tMs).toBeGreaterThanOrEqual(tl.trail[i - 1].tMs);
    }
  });

  it("collectTimeline:false keeps the old success fields and omits the timeline", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      collectTimeline: false,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, [], (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    expect(res.timeline).toBeUndefined();
    expect(res.file).toBe(join(dir, `motion-${hashOf(URL_UNDER_TEST)}-desktop.webm`));
  });

  it("emits a Motion Evidence Sheet after strip success: sheetFn called once with (video, {url, timeline, totalHeight})", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const sheetCalls: Array<{ video: string; ctx: any; opts: any }> = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, [], (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
      sheetFn: async (video, ctx, opts) => {
        sheetCalls.push({ video, ctx, opts });
        return {
          htmlPath: join(dir, "sheet.html"),
          mdPath: join(dir, "motion-sheet.md"),
          keyframes: 5,
          masks: 4,
          keyframeFiles: [join(dir, "sheet-kf-0.jpg")],
          maskFiles: [join(dir, "sheet-diff-0.jpg")],
        };
      },
    });
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    // Only the four tool-facing fields — the file arrays never leak into the result.
    expect(res.sheet).toEqual({
      htmlPath: join(dir, "sheet.html"),
      mdPath: join(dir, "motion-sheet.md"),
      keyframes: 5,
      masks: 4,
    });
    expect(res.sheetError).toBeUndefined();
    expect(sheetCalls.length).toBe(1);
    expect(sheetCalls[0].video).toBe(res.file);
    expect(sheetCalls[0].ctx.url).toBe(URL_UNDER_TEST);
    expect(sheetCalls[0].ctx.timeline).toBe(res.timeline);
    expect(sheetCalls[0].ctx.totalHeight).toBe(1200); // fake page height
    expect(sheetCalls[0].ctx.viewport).toEqual({ width: 1440, height: 900 }); // threaded from page.viewportSize()
    expect(sheetCalls[0].opts).toEqual({ outDir: join(dir, `motion-${hashOf(URL_UNDER_TEST)}-desktop`) }); // per-recording sheet dir
    // Old success fields intact.
    expect(res.file).toBe(join(dir, `motion-${hashOf(URL_UNDER_TEST)}-desktop.webm`));
    expect(res.frames).toBe(16);
    expect(res.base64).toBe(Buffer.from("strip-jpeg").toString("base64"));
  });

  it("a throwing sheetFn degrades to sheet:null + one-line sheetError without failing the run", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, [], (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
      // Multi-line message must be collapsed to one line (no stack).
      sheetFn: async () => {
        throw new Error("ffmpeg\nblew up");
      },
    });
    expect("error" in res).toBe(false); // the tool call still succeeds
    if ("error" in res) return;
    expect(res.sheet).toBeNull();
    expect(res.sheetError).toBe("ffmpeg blew up");
    // Old fields intact.
    expect(res.file).toBe(join(dir, `motion-${hashOf(URL_UNDER_TEST)}-desktop.webm`));
    expect(res.frames).toBe(16);
    expect(res.base64).toBe(Buffer.from("strip-jpeg").toString("base64"));
    expect(res.timeline).toBeDefined();
  });

  it("collectTimeline:false skips the sheet entirely: no sheetFn call, sheet stays undefined", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    let sheetFnCalls = 0;
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      collectTimeline: false,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, [], (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
      sheetFn: async () => {
        sheetFnCalls++;
        return {
          htmlPath: join(dir, "sheet.html"),
          mdPath: join(dir, "motion-sheet.md"),
          keyframes: 1,
          masks: 0,
          keyframeFiles: [],
          maskFiles: [],
        };
      },
    });
    expect("error" in res).toBe(false);
    if ("error" in res) return;
    expect(sheetFnCalls).toBe(0);
    expect(res.sheet).toBeUndefined();
    expect(res.sheetError).toBeUndefined();
    expect(res.timeline).toBeUndefined();
  });

  it("discovery script is page-safe: hover cap arrives as an evaluate argument, not a Node-scope free identifier", async () => {
    // Regression: the discovery callback used to reference the module
    // constant MAX_HOVER_TARGETS directly — page.evaluate serializes the
    // callback into the browser, where that binding does not exist, so every
    // real recording died with "ReferenceError: MAX_HOVER_TARGETS is not
    // defined". The cap must be passed as an evaluate argument instead.
    const dir = tmpDir();
    const calls: string[] = [];
    const capturedEvals: Array<{ fn: any; arg?: any }> = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, [], (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }, capturedEvals),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });
    expect("error" in res).toBe(false);
    expect(capturedEvals.length).toBe(1);
    // The hover-target cap is forwarded as the evaluate argument (the
    // documented MAX_HOVER_TARGETS of 12) — NOT referenced as a free identifier.
    const { fn, arg } = capturedEvals[0];
    expect(arg).toBe(12);
    // Execute the serialized discovery callback against a minimal DOM stub —
    // with no Node-scope bindings in reach, exactly as in the browser.
    const g = globalThis as any;
    const link = {
      tagName: "A",
      parentElement: null,
      getBoundingClientRect: () => ({ top: 100, left: 20, width: 80, height: 32 }),
      getAttribute: (name: string) => (name === "href" ? "#section" : null),
    };
    const saved = {
      scrollY: g.scrollY,
      getComputedStyle: g.getComputedStyle,
      document: g.document,
    };
    g.scrollY = 0;
    g.getComputedStyle = () => ({ cursor: "pointer" });
    g.document = { body: { scrollHeight: 1200 }, querySelectorAll: () => [link] };
    try {
      const spread = await fn(arg);
      expect(spread).toEqual([{ x: 60, y: 116, safeClick: true }]);
    } finally {
      g.scrollY = saved.scrollY;
      g.getComputedStyle = saved.getComputedStyle;
      g.document = saved.document;
    }
  });

  it("returns the ffmpeg hint without launching a browser when ffmpeg is missing", async () => {
    const dir = tmpDir();
    let loaderCalls = 0;
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => {
        loaderCalls++;
        return { chromium: {} };
      },
      ffmpegPath: null,
    });
    expect("error" in res).toBe(true);
    if (!("error" in res)) return;
    expect(res.error).toContain("ffmpeg-static");
    expect(res.error).toContain("npm install");
    expect(loaderCalls).toBe(0); // fail-fast: a missing binary never pays for a launch
  });

  it("returns the capture install hint when playwright is missing", async () => {
    const dir = tmpDir();
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => {
        throw new Error("Cannot find package 'playwright'");
      },
      ffmpegPath: "ffmpeg-stub-bin",
    });
    expect("error" in res).toBe(true);
    if (!("error" in res)) return;
    expect(res.error).toContain("npm exec --global -- playwright install chromium");
  });

  it("isolates the per-call tmp dir: a decoy webm in the shared parent location is never picked up", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const mouse = { down: 0, up: 0 };
    const contextOpts: any[] = [];
    // Decoy exactly where a naive shared-dir glob would find it: a stale
    // partial video left behind by an earlier failed run (or a concurrent
    // run) in a fixed shared tmp location.
    const staleDir = join(dir, ".video-tmp");
    mkdirSync(staleDir, { recursive: true });
    const decoy = join(staleDir, "stale.webm");
    writeFileSync(decoy, "decoy-webm");

    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, mouse, contextOpts, (recDir) => {
          // This run's fake flushes its OWN video into its per-call dir.
          writeFileSync(join(recDir, "fresh.webm"), "fresh-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });

    expect("error" in res).toBe(false);
    if ("error" in res) return;
    // The returned file is THIS call's video, not the decoy.
    expect(readFileSync(res.file, "utf8")).toBe("fresh-webm");
    // The per-call tmp dir no longer exists after the run...
    const recordVideoDir: string = contextOpts[0].recordVideo.dir;
    expect(recordVideoDir).not.toBe(staleDir);
    expect(existsSync(recordVideoDir)).toBe(false);
    // ...and the decoy in the shared parent location is left untouched.
    expect(readFileSync(decoy, "utf8")).toBe("decoy-webm");
  });

  it("stale-tmp sweep is age-guarded: a concurrent run's young tmp dir survives, a leaked old one is swept", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const mouse = { down: 0, up: 0 };
    const contextOpts: any[] = [];
    // "Concurrent" run: a .video-tmp-* dir written moments ago must survive
    // the sweep — deleting it would starve that in-flight recording.
    const liveDir = join(dir, ".video-tmp-live");
    mkdirSync(liveDir, { recursive: true });
    const liveVideo = join(liveDir, "in-flight.webm");
    writeFileSync(liveVideo, "in-flight-webm");
    // Leaked run: a tmp dir backdated past the sweep threshold must be swept.
    const oldDir = join(dir, ".video-tmp-old");
    mkdirSync(oldDir, { recursive: true });
    const ninety = new Date(Date.now() - 90 * 60_000);
    utimesSync(oldDir, ninety, ninety);

    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, mouse, contextOpts, (recDir) => {
          writeFileSync(join(recDir, "fresh.webm"), "fresh-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });

    expect("error" in res).toBe(false);
    if ("error" in res) return;
    // The concurrent run's dir and video survive the sweep...
    expect(existsSync(liveDir)).toBe(true);
    expect(readFileSync(liveVideo, "utf8")).toBe("in-flight-webm");
    // ...while the leaked 90-minute-old dir is gone.
    expect(existsSync(oldDir)).toBe(false);
  });

  it("uses the mobile viewport profile when opts.viewport is mobile", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const contextOpts: any[] = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, contextOpts, (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
      viewport: "mobile",
    });
    expect("error" in res).toBe(false);
    expect(contextOpts).toHaveLength(1);
    // The profile is SPLIT into newContext: width/height land in the
    // `viewport` key, the mobile flags are sibling context options.
    expect(contextOpts[0]).toMatchObject({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
    });
    // The existing context fields survive the spread untouched, and the video
    // canvas is derived from the same profile: a mobile recording films the
    // 390x844 viewport onto a matching 390x844 canvas (no pillarboxing).
    expect(contextOpts[0].recordVideo).toMatchObject({ size: { width: 390, height: 844 } });
    expect(typeof contextOpts[0].recordVideo.dir).toBe("string");
  });

  it("desktop and mobile recordings of the same URL keep distinct artifacts (issue #23)", async () => {
    const dir = tmpDir();
    const hash = hashOf(URL_UNDER_TEST);
    const ffmpegFn = async (_bin: string, _video: string, strip: string) => {
      const fs = await import("node:fs/promises");
      await fs.writeFile(strip, Buffer.from("strip-jpeg"));
    };
    const loaderFor = (tag: string) => async () => ({
      chromium: fakeChromium([], { down: 0, up: 0 }, [], (recDir: string) => {
        writeFileSync(join(recDir, "recording.webm"), `fake-webm-${tag}`);
      }),
    });
    const desktop = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: loaderFor("d"),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn,
    });
    const mobile = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: loaderFor("m"),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn,
      viewport: "mobile",
    });
    expect("file" in desktop && "file" in mobile).toBe(true);
    if (!("file" in desktop && "file" in mobile)) return;
    expect(desktop.file).toBe(join(dir, `motion-${hash}-desktop.webm`));
    expect(mobile.file).toBe(join(dir, `motion-${hash}-mobile.webm`));
    expect(existsSync(desktop.file) && existsSync(mobile.file)).toBe(true);
    expect(existsSync(join(dir, `motion-${hash}-desktop-strip.jpg`))).toBe(true);
    expect(existsSync(join(dir, `motion-${hash}-mobile-strip.jpg`))).toBe(true);
  });

  it("defaults to the desktop viewport, preserving the existing context fields (no mobile flags)", async () => {
    const dir = tmpDir();
    const calls: string[] = [];
    const contextOpts: any[] = [];
    const res = await recordSiteMotion(URL_UNDER_TEST, {
      cacheImagesDir: dir,
      loader: async () => ({
        chromium: fakeChromium(calls, { down: 0, up: 0 }, contextOpts, (recDir) => {
          writeFileSync(join(recDir, "recording.webm"), "fake-webm");
        }),
      }),
      ffmpegPath: "ffmpeg-stub-bin",
      ffmpegFn: async (_bin, _video, strip) => {
        const fs = await import("node:fs/promises");
        await fs.writeFile(strip, Buffer.from("strip-jpeg"));
      },
    });
    expect("error" in res).toBe(false);
    expect(contextOpts).toHaveLength(1);
    // Desktop default: exact viewport, recordVideo canvas unchanged at
    // 1440x900 (derived from the same desktop profile), and no mobile flags
    // injected into the context.
    expect(contextOpts[0].viewport).toEqual({ width: 1440, height: 900 });
    expect(contextOpts[0].recordVideo).toMatchObject({ size: { width: 1440, height: 900 } });
    expect(typeof contextOpts[0].recordVideo.dir).toBe("string");
    expect(contextOpts[0].deviceScaleFactor).toBeUndefined();
    expect(contextOpts[0].isMobile).toBeUndefined();
    expect(contextOpts[0].hasTouch).toBeUndefined();
  });
});

describe("get_motion_dna cache hygiene", () => {
  const NOW = 1_800_000_000_000;
  const DNA_URL = "https://example.com/motion";

  function validDna(url: string, capturedAt: number, registryCount = 2): UnifiedMotionDna {
    return {
      url,
      stack: { libs: ["gsap", "scrolltrigger"], render: [], scrollModel: "native" },
      scroll: { triggerCount: 2, scrubCount: 1, pinCount: 0, scrubRatio: 0.5, sample: [] },
      easingVocab: [{ token: "power2.out", bezier: null, uses: 1 }],
      durationVocab: { p25: 400, median: 700, p75: 1200 },
      capturedAt,
      censusSummary: { counts: { "gsap-scrolltrigger": registryCount }, gsapRegistryCount: registryCount },
    };
  }

  function handlersFor(
    cache: Cache,
    capture: (url: string) => Promise<UnifiedMotionDna>,
    now: () => number = () => NOW,
  ) {
    return createHandlers({ client: {} as any, cache, motionDnaFn: capture as any, now });
  }

  const bodyOf = (res: any) => JSON.parse(res.content[0].text);

  it("exposes cached:true and cacheAgeMs on a warm cache hit", async () => {
    const cache = new Cache(tmpDir());
    cache.upsertMotionDna(validDna(DNA_URL, NOW - 12_345));
    const capture = vi.fn(async (url: string) => validDna(url, NOW));
    const h = handlersFor(cache, capture);
    const res = await h.get_motion_dna({ url: DNA_URL });
    expect(res.isError).toBeUndefined();
    const body = bodyOf(res);
    expect(capture).not.toHaveBeenCalled();
    expect(body.url).toBe(DNA_URL);
    expect(body.cached).toBe(true);
    expect(body.cacheAgeMs).toBe(12_345);
  });

  it("serves a structurally complete zero-motion record from cache without recapturing", async () => {
    const cache = new Cache(tmpDir());
    cache.upsertMotionDna({
      url: DNA_URL,
      stack: { libs: [], render: [], scrollModel: "unknown" },
      scroll: { triggerCount: 0, scrubCount: 0, pinCount: 0, scrubRatio: 0, sample: [] },
      easingVocab: [],
      durationVocab: null,
      capturedAt: NOW - 1000,
      censusSummary: { counts: {}, gsapRegistryCount: 0 },
    });
    const capture = vi.fn(async (url: string) => validDna(url, NOW));
    const h = handlersFor(cache, capture);
    const body = bodyOf(await h.get_motion_dna({ url: DNA_URL }));
    expect(capture).not.toHaveBeenCalled();
    expect(body.cached).toBe(true);
    expect(body.cacheAgeMs).toBe(1000);
  });

  it("fresh capture returns cached:false / cacheAgeMs:0 and upserts the record", async () => {
    const cache = new Cache(tmpDir());
    const fresh = validDna(DNA_URL, NOW, 7);
    const capture = vi.fn(async () => fresh);
    const h = handlersFor(cache, capture);
    const body = bodyOf(await h.get_motion_dna({ url: DNA_URL }));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(body.cached).toBe(false);
    expect(body.cacheAgeMs).toBe(0);
    expect(body.censusSummary).toEqual({ counts: { "gsap-scrolltrigger": 7 }, gsapRegistryCount: 7 });
    expect(cache.getMotionDna(DNA_URL)).toEqual(fresh);
  });

  it("forceRefresh bypasses a valid cached row and upserts the fresh capture", async () => {
    const cache = new Cache(tmpDir());
    cache.upsertMotionDna(validDna(DNA_URL, NOW - 5000, 2));
    const fresh = validDna(DNA_URL, NOW, 9);
    const capture = vi.fn(async () => fresh);
    const h = handlersFor(cache, capture);
    const forced = bodyOf(await h.get_motion_dna({ url: DNA_URL, forceRefresh: true }));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(forced.cached).toBe(false);
    expect(forced.cacheAgeMs).toBe(0);
    expect(cache.getMotionDna(DNA_URL)?.censusSummary).toEqual({
      counts: { "gsap-scrolltrigger": 9 },
      gsapRegistryCount: 9,
    });
    // The overwritten row now serves the next read from cache.
    const warm = bodyOf(await h.get_motion_dna({ url: DNA_URL }));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(warm.cached).toBe(true);
    expect(warm.censusSummary?.gsapRegistryCount).toBe(9);
  });

  it("keeps recapture working as a cache bypass", async () => {
    const cache = new Cache(tmpDir());
    cache.upsertMotionDna(validDna(DNA_URL, NOW - 5000, 2));
    const capture = vi.fn(async (url: string) => validDna(url, NOW, 3));
    const h = handlersFor(cache, capture);
    const body = bodyOf(await h.get_motion_dna({ url: DNA_URL, recapture: true }));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(body.cached).toBe(false);
    expect(cache.getMotionDna(DNA_URL)?.censusSummary?.gsapRegistryCount).toBe(3);
  });

  it("recaptures expired, old-version, and structurally incomplete cached rows", async () => {
    const cache = new Cache(tmpDir());
    const cases: Array<{ name: string; row: any }> = [
      { name: "expired", row: validDna("https://example.com/expired", NOW - MOTION_DNA_TTL_MS - 1) },
      { name: "no-census-summary", row: { ...validDna("https://example.com/no-summary", NOW), censusSummary: undefined } },
      { name: "old-summary", row: { ...validDna("https://example.com/old-summary", NOW), censusSummary: { counts: {} } } },
      { name: "empty-row", row: { url: "https://example.com/empty", capturedAt: NOW } },
      { name: "missing-scroll", row: { ...validDna("https://example.com/no-scroll", NOW), scroll: undefined } },
    ];
    const capture = vi.fn(async (url: string) => validDna(url, NOW, 4));
    const h = handlersFor(cache, capture);
    for (const [i, { name, row }] of cases.entries()) {
      cache.upsertMotionDna(row);
      const res = await h.get_motion_dna({ url: row.url });
      expect(res.isError, name).toBeUndefined();
      const body = bodyOf(res);
      expect(capture, name).toHaveBeenCalledTimes(i + 1);
      expect(body.cached, name).toBe(false);
      expect(body.censusSummary?.gsapRegistryCount, name).toBe(4);
    }
  });

  it("treats a malformed cache row as a miss and recaptures instead of failing", async () => {
    const cache = new Cache(tmpDir());
    cache.withDbForTest((db) => {
      db.prepare("INSERT INTO motion_dna (url, data, capturedAt) VALUES (?, ?, ?)").run(DNA_URL, "{not json", NOW);
    });
    const capture = vi.fn(async (url: string) => validDna(url, NOW, 5));
    const h = handlersFor(cache, capture);
    const res = await h.get_motion_dna({ url: DNA_URL });
    expect(res.isError).toBeUndefined();
    const body = bodyOf(res);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(body.cached).toBe(false);
    expect(cache.getMotionDna(DNA_URL)?.censusSummary?.gsapRegistryCount).toBe(5);
  });

  it("registers forceRefresh alongside recapture and documents cache metadata", () => {
    const tools: Array<{ name: string; description: string; schema: any }> = [];
    registerGetMotionDna({
      handlers: {} as any,
      tool: (name: string, description: string, schema: any) => {
        tools.push({ name, description, schema });
      },
      registerTool: () => {},
    });
    expect(tools).toHaveLength(1);
    const { name, description, schema } = tools[0];
    expect(name).toBe("get_motion_dna");
    expect(schema.recapture).toBeDefined();
    expect(schema.forceRefresh).toBeDefined();
    expect(schema.forceRefresh.parse(undefined)).toBe(false);
    expect(schema.forceRefresh.parse(true)).toBe(true);
    expect(schema.recapture.parse(undefined)).toBe(false);
    expect(description).toMatch(/recapture/);
    expect(description).toMatch(/forceRefresh/);
    expect(description).toMatch(/cached/);
    expect(description).toMatch(/cacheAgeMs/);
    expect(schema.forceRefresh.description).toMatch(/recapture/i);
  });
});
