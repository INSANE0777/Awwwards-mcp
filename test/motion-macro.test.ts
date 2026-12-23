import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { redactMotionText } from "../src/motion-evidence.js";
import {
  captureMacroMotion,
  inferTextAnimations,
  inferVisualTracks,
  MACRO_LIMITS,
  segmentScenes,
  trimLeadingPrePaintFrames,
  trimMacroPayload,
} from "../src/motion-macro.js";
import type { FilmstripFrame } from "../src/motion-macro.js";

const sig = (n: number) => Array.from({ length: 16 }, (_, i) => Math.cos(i * 0.3 + n));
const makeFrame = (atMs: number, n: number): FilmstripFrame => ({
  atMs,
  scrollY: 0,
  shotHash: `h${n}`,
  signature: sig(n),
  changedFraction: 0,
  rects: [{ selector: "canvas:nth-of-type(1)", x: 10, y: 10, width: 100, height: 100 }],
});

it("segments stable/motion/stable filmstrip into scenes and tracks opaque visuals", () => {
  const frames = Array.from({ length: 33 }, (_, i) => makeFrame(i * 100, i < 16 ? 0 : i < 24 ? 1 : 2));
  const scenes = segmentScenes(frames, { windowMs: 200, settleDelta: 0.02, minSceneMs: 120 });
  expect(scenes.length).toBeGreaterThanOrEqual(2);
  expect(scenes[0]!.startMs).toBe(0);
  expect(scenes[scenes.length - 1]!.endMs).toBe(3200);
  const tracks = inferVisualTracks(frames, [
    { selector: "canvas:nth-of-type(1)", renderer: "canvas-2d", roi: { x: 10, y: 10, width: 100, height: 100 } },
  ]);
  expect(tracks[0]).toMatchObject({ opaque: true, provenance: "visual-inference", renderer: "canvas-2d" });
  expect(tracks[0]!.gaps).toContain("opaque-renderer");
  expect(tracks[0]!.frames.length).toBeLessThanOrEqual(24);
});

it("compares scene boundary signatures for near-identical merging", () => {
  const x = new Array(16).fill(0.2);
  const z = new Array(16).fill(0.8);
  const frames: FilmstripFrame[] = [x, x, z, z, x, x].map((signature, i) => ({
    atMs: i * 100,
    scrollY: 0,
    shotHash: `f${i}`,
    signature,
    changedFraction: 0,
  }));
  const scenes = segmentScenes(frames, { windowMs: 100, settleDelta: 0.02, minSceneMs: 120 });
  expect(scenes).toHaveLength(1);
});

it("caps scenes at 40 while preserving first/last coverage", () => {
  const frames: FilmstripFrame[] = [];
  for (let block = 0; block < 45; block++) {
    for (let j = 0; j < 5; j++) {
      const i = block * 5 + j;
      frames.push({
        atMs: i * 100,
        scrollY: 0,
        shotHash: `s${block}-${j}`,
        signature: sig(block),
        changedFraction: 0,
      });
    }
  }
  const scenes = segmentScenes(frames, { windowMs: 100, settleDelta: 0.02, minSceneMs: 120 });
  expect(scenes.length).toBeLessThanOrEqual(40);
  expect(scenes[0]!.startMs).toBe(0);
  expect(scenes[scenes.length - 1]!.endMs).toBe(frames[frames.length - 1]!.atMs);
});

it("splits stable plateaus across long capture gaps only when their signatures differ", () => {
  const a = new Array(16).fill(0.2);
  const b = new Array(16).fill(0.8);
  const build = (signatures: number[][]) =>
    signatures.map((signature, i) => ({
      atMs: [0, 100, 500, 600][i]!,
      scrollY: 0,
      shotHash: `g${i}`,
      signature,
      changedFraction: 0,
    })) satisfies FilmstripFrame[];
  const differing = segmentScenes(build([a, a, b, b]), {
    windowMs: 200,
    settleDelta: 0.02,
    minSceneMs: 120,
  });
  expect(differing).toHaveLength(2);
  expect(differing[0]).toMatchObject({ startMs: 0, endMs: 300 });
  expect(differing[1]).toMatchObject({ startMs: 300, endMs: 600 });
  const same = segmentScenes(build([a, a, a, a]), {
    windowMs: 200,
    settleDelta: 0.02,
    minSceneMs: 120,
  });
  expect(same).toHaveLength(1);
});

it("trims only leading uniform pre-paint frames and keeps genuine uniform intros", () => {
  const uniform = (value: number) => new Array<number>(16).fill(value);
  const content = sig(1);
  const prePaint = [
    { atMs: 5, signature: uniform(1) },
    { atMs: 18, signature: uniform(1) },
    { atMs: 60, signature: content },
  ];
  const trimmed = trimLeadingPrePaintFrames(prePaint, 20);
  expect(trimmed.dropped).toBe(2);
  expect(trimmed.frames).toEqual([{ atMs: 60, signature: content }]);

  const uniformIntro = [
    { atMs: 5, signature: uniform(1) },
    { atMs: 40, signature: uniform(0) },
    { atMs: 80, signature: uniform(0) },
    { atMs: 140, signature: content },
  ];
  const kept = trimLeadingPrePaintFrames(uniformIntro, 20);
  expect(kept.dropped).toBe(1);
  expect(kept.frames.map((frame) => frame.atMs)).toEqual([40, 80, 140]);

  const allUniformEarly = [
    { atMs: 5, signature: uniform(1) },
    { atMs: 10, signature: uniform(1) },
  ];
  const preserved = trimLeadingPrePaintFrames(allUniformEarly, 20);
  expect(preserved.dropped).toBe(1);
  expect(preserved.frames).toHaveLength(1);
  expect(preserved.frames[0]!.atMs).toBe(10);

  const noNav = trimLeadingPrePaintFrames(uniformIntro, null);
  expect(noNav.dropped).toBe(0);
  expect(noNav.frames).toHaveLength(uniformIntro.length);
});

it("infers counter/typewriter/scramble/fragmentation text, redacts before clipping, and distinguishes substitution", () => {
  const kind = (texts: string[]) =>
    inferTextAnimations(texts.map((text, i) => ({ selector: "#t", atMs: i * 100, text })))[0]!.kind;
  expect(kind(["0", "5", "10"])).toBe("counter");
  expect(kind(["A", "AB", "ABC"])).toBe("typewriter");
  expect(kind(["x#q", "ab#q", "abcd"])).toBe("scramble");
  expect(kind(["a", "b", "ab"])).toBe("fragmentation");
  expect(kind(["Span", "Two Spans", "Two Spans Here"])).toBe("fragmentation");
  expect(kind(["Hello", "World", "Hello"])).toBe("substitution");
  const redacted = inferTextAnimations([
    { selector: "#t", atMs: 0, text: "https://u:p@x.test/a?token=secret" },
    { selector: "#t", atMs: 100, text: "safe" },
  ])[0]!;
  expect(JSON.stringify(redacted)).not.toMatch(/u:p@|token=secret/);
});

it("scrubs headers, bearer/basic, prose, key/value, JSON pairs and opaque schemes", () => {
  const auth = redactMotionText("Authorization: Bearer sk-live-SECRET123");
  expect(auth).not.toContain("sk-live-SECRET123");
  expect(auth).toContain("[redacted]");
  expect(redactMotionText("Bearer sk-live-SECRET123")).not.toContain("sk-live-SECRET123");
  expect(redactMotionText("Basic dXNlcjpwYXNz")).not.toContain("dXNlcjpwYXNz");
  expect(redactMotionText("password is hunter2")).not.toContain("hunter2");
  const apiKey = redactMotionText('apiKey="SECRET";hello');
  expect(apiKey).not.toContain("SECRET");
  expect(apiKey).toContain('apiKey="[redacted]";hello');
  const json = redactMotionText('{"token":"JSONSECRET","name":"ok"}');
  expect(json).not.toContain("JSONSECRET");
  expect(json).toContain('"name":"ok"');
  expect(() => JSON.parse(json)).not.toThrow();
  for (const opaque of [
    "blob:https://u:p@host/a?token=TOPSECRET",
    "filesystem:https://host/TOPSECRET",
    "view-source:https://host/TOPSECRET",
  ]) {
    const out = redactMotionText(`see ${opaque} now`);
    expect(out).not.toMatch(/TOPSECRET|u:p@|token=/);
  }
  const data = redactMotionText("see data:text/plain,DATASECRET now");
  expect(data).toContain("data:text/plain");
  expect(data).not.toContain("DATASECRET");
  for (const probe of [
    String.raw`\/user:pass@host.test/a?token=SECRET`,
    String.raw`/\user:pass@host.test/b?token=SECRET`,
    "http:user:pass@host.test/c?token=SECRET",
    "https:user:pass@host.test/d?token=SECRET",
    "ftp:user:pass@host.test/e?token=SECRET",
    "wss:user:pass@host.test/f?token=SECRET",
  ]) {
    const out = redactMotionText(`see ${probe} now`);
    expect(out, probe).not.toMatch(/user:pass|token=|SECRET/);
    expect(out, probe).toContain("host.test/");
  }
  const longNested = "Z".repeat(100) + "MACRO_NEST_TAIL";
  for (const container of [
    `{"token":["${longNested}"]}`,
    `{"password":{"value":"${longNested}"}}`,
  ]) {
    const out = redactMotionText(`pre ${container} post`, 400);
    expect(out, container).not.toMatch(/MACRO_NEST_TAIL|ZZZZZZZZZZ/);
    expect(out, container).toContain("[redacted]");
  }
  for (const depth of [5, 6, 10]) {
    for (const open of ["[", "{"]) {
      const close = open === "[" ? "]" : "}";
      const secret = `MACRO_DEEP_${depth}_${open === "[" ? "ARR" : "OBJ"}`;
      const out = redactMotionText(
        `pre {"password":${open.repeat(depth)}"${secret}"${close.repeat(depth)}} post`,
        20_000,
      );
      expect(out, secret).not.toContain(secret);
      expect(out).toContain("[redacted]");
      expect(redactMotionText(out, 20_000)).toBe(out);
    }
  }
  const mixed = `pre {"password":[{"a":"}]MACRO_MIX_ONE","b":['[}MACRO_MIX_TWO']}]} post`;
  const mixedOut = redactMotionText(mixed, 20_000);
  expect(mixedOut).not.toMatch(/MACRO_MIX_ONE|MACRO_MIX_TWO/);
  expect(redactMotionText(mixedOut, 20_000)).toBe(mixedOut);
  const unbalanced = `{"token":${"[".repeat(3000)}"MACRO_UNBALANCED"`;
  const unbalancedOut = redactMotionText(unbalanced, 50_000);
  expect(unbalancedOut).not.toContain("MACRO_UNBALANCED");
  expect(redactMotionText(unbalancedOut, 50_000)).toBe(unbalancedOut);

  const animations = inferTextAnimations([
    { selector: "#t", atMs: 0, text: "Authorization: Bearer sk-live-SECRET123" },
    { selector: "#t", atMs: 100, text: "password is hunter2" },
    { selector: "#t", atMs: 200, text: 'apiKey="SECRET";hello' },
    { selector: "#t", atMs: 300, text: '{"token":"JSONSECRET","name":"ok"}' },
  ]);
  const blob = JSON.stringify(animations);
  expect(blob).not.toMatch(/sk-live-SECRET123|hunter2|SECRET"|JSONSECRET/);
  expect(animations[0]!.kind).toBe("substitution");
});

it("scrubs compound keys and short bearer/basic tokens idempotently", () => {
  const cases: [string, string][] = [
    ["private_key: PRIVATE_SECRET_XYZ", "PRIVATE_SECRET_XYZ"],
    ["secret_key=SECRET_KEY_VALUE", "SECRET_KEY_VALUE"],
    ["ssh_key: SSH_SECRET", "SSH_SECRET"],
    ["accessKey=AK_SECRET", "AK_SECRET"],
    ["encryptionKey: ENC_SECRET", "ENC_SECRET"],
    ["Bearer abc12", "abc12"],
    ["Basic YQ==", "YQ=="],
    ["Authorization: Bearer sk-live-SECRET123", "sk-live-SECRET123"],
    ["password is hunter2", "hunter2"],
    ['apiKey="SECRET";hello', "SECRET"],
    ['{"token":"JSONSECRET","name":"ok"}', "JSONSECRET"],
  ];
  for (const [input, secret] of cases) {
    const once = redactMotionText(input);
    expect(once, input).not.toContain(secret);
    expect(once, input).not.toContain("[redacted]]");
    const twice = redactMotionText(once);
    expect(twice, input).toBe(once);
    expect(twice, input).not.toContain(secret);
  }
  expect(redactMotionText('apiKey="[redacted]";hello')).toBe('apiKey="[redacted]";hello');
  const animations = inferTextAnimations([
    { selector: "#k", atMs: 0, text: "private_key: PRIVATE_SECRET_XYZ" },
    {
      selector: "#k",
      atMs: 100,
      text: "secret_key=SECRET_KEY_VALUE ssh_key: SSH_SECRET accessKey=AK_SECRET encryptionKey: ENC_SECRET",
    },
    { selector: "#k", atMs: 200, text: "Bearer abc12 Basic YQ==" },
  ]);
  const blob = JSON.stringify(animations);
  for (const secret of [
    "PRIVATE_SECRET_XYZ",
    "SECRET_KEY_VALUE",
    "SSH_SECRET",
    "AK_SECRET",
    "ENC_SECRET",
    "abc12",
    "YQ==",
  ]) {
    expect(blob).not.toContain(secret);
  }
});

it("restricts visual delta and hashes to cells intersecting the renderer ROI", () => {
  const base = new Array(64).fill(0.5);
  const changed = base.slice();
  changed[0] = 1;
  const frames: FilmstripFrame[] = [
    {
      atMs: 0,
      scrollY: 0,
      shotHash: "a",
      signature: base,
      changedFraction: 0,
      viewport: { width: 800, height: 600 },
    },
    {
      atMs: 100,
      scrollY: 0,
      shotHash: "b",
      signature: changed,
      changedFraction: 0.01,
      viewport: { width: 800, height: 600 },
    },
  ];
  const tracks = inferVisualTracks(frames, [
    { selector: "canvas.left", renderer: "canvas-2d", roi: { x: 0, y: 0, width: 200, height: 200 } },
    { selector: "canvas.right", renderer: "canvas-2d", roi: { x: 400, y: 300, width: 200, height: 200 } },
  ]);
  const left = tracks.find((track) => track.selector === "canvas.left")!;
  const right = tracks.find((track) => track.selector === "canvas.right")!;
  expect(left.frames[1]!.meanDelta).toBeGreaterThan(0);
  expect(left.frames[1]!.shotHash).not.toBe(left.frames[0]!.shotHash);
  expect(right.frames[1]!.meanDelta).toBe(0);
  expect(right.frames[1]!.shotHash).toBe(right.frames[0]!.shotHash);
});

it("prefers moving per-frame renderer rects over a stale positive fallback ROI", () => {
  const base = new Array(64).fill(0.5);
  const changed = base.slice();
  changed[0] = 1;
  const frames: FilmstripFrame[] = [
    {
      atMs: 0,
      scrollY: 0,
      shotHash: "a",
      signature: base,
      changedFraction: 0,
      viewport: { width: 800, height: 600 },
      rects: [{ selector: "canvas:mover", x: 0, y: 0, width: 100, height: 100 }],
    },
    {
      atMs: 100,
      scrollY: 0,
      shotHash: "b",
      signature: changed,
      changedFraction: 0.01,
      viewport: { width: 800, height: 600 },
      rects: [{ selector: "canvas:mover", x: 600, y: 500, width: 100, height: 100 }],
    },
  ];
  const tracks = inferVisualTracks(frames, [
    {
      selector: "canvas:mover",
      renderer: "canvas-2d",
      roi: { x: 0, y: 0, width: 100, height: 100 },
    },
  ]);
  expect(tracks[0]!.frames[1]!.meanDelta).toBe(0);
  expect(tracks[0]!.frames[1]!.shotHash).toBe(tracks[0]!.frames[0]!.shotHash);
});

it("does not mark renderer truncation for duplicate or invalid renderer entries", () => {
  const frames = [makeFrame(0, 0), makeFrame(100, 1)];
  const renderers = Array.from({ length: 25 }, (_, i) => ({
    selector: i === 24 ? "" : "canvas:nth-of-type(1)",
    renderer: "canvas-2d" as const,
    roi: { x: 10, y: 10, width: 100, height: 100 },
  }));
  const tracks = inferVisualTracks(frames, renderers);
  expect(tracks).toHaveLength(1);
  expect(tracks[0]!.gaps).not.toContain("budget-truncated");
});

it("marks budget-truncated gaps when text and visual records hit caps", () => {
  const counter = Array.from({ length: 34 }, (_, i) => ({
    selector: "#count",
    atMs: i * 50,
    text: String(i * 3),
  }));
  const text = inferTextAnimations(counter);
  expect(text).toHaveLength(1);
  expect(text[0]!.samples.length).toBeLessThanOrEqual(24);
  expect(text[0]!.gaps).toContain("budget-truncated");

  const many = inferTextAnimations(
    Array.from({ length: 45 }, (_, i) => [
      { selector: `#t${i}`, atMs: 0, text: "a" },
      { selector: `#t${i}`, atMs: 100, text: "b" },
    ]).flat(),
  );
  expect(many.length).toBeLessThanOrEqual(40);
  expect(many.some((animation) => animation.gaps.includes("budget-truncated"))).toBe(true);

  const frames = Array.from({ length: 54 }, (_, i) => makeFrame(i * 20, i));
  const tracks = inferVisualTracks(
    frames,
    Array.from({ length: 25 }, (_, i) => ({
      selector: `canvas:nth-of-type(${i + 1})`,
      renderer: "canvas-2d" as const,
      roi: { x: 0, y: 0, width: 100, height: 100 },
    })),
  );
  expect(tracks.length).toBeLessThanOrEqual(20);
  expect(tracks[0]!.frames.length).toBeLessThanOrEqual(24);
  expect(tracks[0]!.gaps).toContain("budget-truncated");
});

it("marks unexpected setup failures partial and closes the browser", async () => {
  let closed = false;
  const loader = async () => ({
    chromium: {
      launch: async () => ({
        newPage: async () => {
          throw new Error("newPage boom");
        },
        close: async () => {
          closed = true;
        },
      }),
    },
  });
  const { macro, graph } = await captureMacroMotion("http://example.invalid", {
    loader,
    durationMs: 50,
    timeoutMs: 1000,
  });
  expect(closed).toBe(true);
  expect(macro.truncated).toBe(true);
  expect(macro.limitations.some((item) => item.includes("newPage boom"))).toBe(true);
  expect(graph.truncated).toBe(true);
  expect(graph.gaps).toContain("budget-truncated");
  expect(graph.limitations.some((item) => item.includes("newPage boom"))).toBe(true);
});

it("resolves a hanging loader timeout in a standalone process instead of exiting unsettled", () => {
  const cwd = join(__dirname, "..");
  const script = `
    import { captureMacroMotion } from "./src/motion-macro.ts";
    const started = Date.now();
    const loader = () => new Promise(() => {});
    const { macro } = await captureMacroMotion("http://example.invalid", {
      loader,
      durationMs: 10,
      timeoutMs: 1000,
    });
    console.log(JSON.stringify({ truncated: macro.truncated, elapsed: Date.now() - started }));
  `;
  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script],
    { cwd, encoding: "utf8", timeout: 15_000 },
  );
  expect(res.error).toBeUndefined();
  expect(res.status).toBe(0);
  expect(res.stderr).not.toMatch(/unsettled top-level await/i);
  const line = (res.stdout || "").trim().split(/\r?\n/).pop() || "";
  const parsed = JSON.parse(line) as { truncated: boolean; elapsed: number };
  expect(parsed.truncated).toBe(true);
  expect(parsed.elapsed).toBeLessThan(6000);
}, 20_000);

it("bounds a hanging newPage setup by timeoutMs and closes the browser", async () => {
  let closed = false;
  const loader = async () => ({
    chromium: {
      launch: async () => ({
        newPage: () => new Promise(() => {}),
        close: async () => {
          closed = true;
        },
      }),
    },
  });
  const started = Date.now();
  const { macro, graph } = await captureMacroMotion("http://example.invalid", {
    loader,
    durationMs: 50,
    timeoutMs: 1000,
  });
  expect(Date.now() - started).toBeLessThan(1400);
  expect(closed).toBe(true);
  expect(macro.truncated).toBe(true);
  expect(macro.limitations.some((item) => /new page timed out/i.test(item))).toBe(true);
  expect(graph.truncated).toBe(true);
}, 10_000);

it("aborts hanging setup on signal, closes the browser and registers cleanup", async () => {
  let closed = false;
  let registered: (() => unknown) | null = null;
  const ac = new AbortController();
  const loader = async () => ({
    chromium: {
      launch: async () => ({
        newPage: () => new Promise(() => {}),
        close: async () => {
          closed = true;
        },
      }),
    },
  });
  const timer = setTimeout(() => ac.abort(), 40);
  try {
    const started = Date.now();
    const { macro, graph } = await captureMacroMotion("http://example.invalid", {
      loader,
      durationMs: 50,
      timeoutMs: 5000,
      signal: ac.signal,
      registerCleanup: (close) => {
        registered = close;
      },
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(closed).toBe(true);
    expect(typeof registered).toBe("function");
    expect(macro.truncated).toBe(true);
    expect(macro.limitations.some((item) => /cancel/i.test(item))).toBe(true);
    expect(graph.truncated).toBe(true);
  } finally {
    clearTimeout(timer);
  }
}, 10_000);

it("samples over-cap filmstrip frames evenly while preserving the first and last frame", async () => {
  const pageHandlers: Record<string, (...args: any[]) => void> = {};
  const cdpHandlers: Record<string, (...args: any[]) => void> = {};
  const samplerResponse = {
    textSamples: [],
    svgSamples: [],
    snapshots: [],
    candidates: [],
    svgFallbacks: [],
    timeOrigin: null,
    truncated: false,
    limitations: [],
  };
  const mainFrame = {};
  let samplerT0: number | null = null;
  const fakePage: any = {
    context: () => ({
      newCDPSession: async () => ({
        on: (event: string, handler: (...args: any[]) => void) => {
          cdpHandlers[event] = handler;
        },
        off: () => {},
        send: async () => undefined,
        detach: async () => {},
      }),
    }),
    on: (event: string, handler: (...args: any[]) => void) => {
      pageHandlers[event] = handler;
    },
    mainFrame: () => mainFrame,
    addInitScript: async (_fn: unknown, arg: any) => {
      if (arg && typeof arg === "object" && typeof arg.t0Wall === "number") {
        samplerT0 = arg.t0Wall;
      }
    },
    evaluate: (_fn: unknown, arg: any) => {
      if (arg && typeof arg === "object" && Array.isArray(arg.frames)) {
        return Promise.resolve({ results: [] });
      }
      if (arg && typeof arg === "object" && arg.key && Object.keys(arg).length === 1) {
        return Promise.resolve(samplerResponse);
      }
      return Promise.resolve({});
    },
    goto: async () => {
      pageHandlers["framenavigated"]?.(fakePage.mainFrame());
      const realNow = Date.now;
      const base = samplerT0 ?? realNow();
      let fakeNow = base;
      Date.now = () => fakeNow;
      try {
        for (let i = 0; i < 1000; i++) {
          fakeNow = base + i * 17;
          cdpHandlers["Page.screencastFrame"]?.({
            data: "AAAA",
            sessionId: i,
            metadata: { timestamp: fakeNow / 1000 },
          });
        }
      } finally {
        Date.now = realNow;
      }
    },
    close: async () => {},
  };
  const fakeBrowser = {
    newPage: async () => fakePage,
    close: async () => {},
  };
  const loader = async () => ({
    chromium: {
      launch: async () => fakeBrowser,
    },
  });
  const { macro, graph } = await captureMacroMotion("http://example.invalid", {
    loader,
    durationMs: 60,
    timeoutMs: 1000,
    fps: 60,
  });
  expect(macro.frames.length).toBe(MACRO_LIMITS.maxFrames);
  const expectedIndices = Array.from({ length: MACRO_LIMITS.maxFrames }, (_, i) =>
    Math.round((i * 999) / (MACRO_LIMITS.maxFrames - 1)),
  );
  expect(macro.frames.map((frame) => Math.round(frame.atMs / 17))).toEqual(expectedIndices);
  const gapMs = macro.frames.slice(1).map((frame, i) => frame.atMs - macro.frames[i]!.atMs);
  expect(Math.max(...gapMs)).toBeLessThanOrEqual(5 * 17);
  expect(macro.frames[macro.frames.length - 1]!.atMs).toBeGreaterThan(16000);
  expect(macro.truncated).toBe(true);
  expect(macro.limitations.some((line) => /frame cap/i.test(line))).toBe(true);
  expect(graph.truncated).toBe(true);
});

it("trims over-budget macro payload arrays with endpoint-preserving caps", () => {
  const visual = (id: string, count: number, prefix: string) => ({
    id,
    selector: `#${id}`,
    renderer: "canvas-2d" as const,
    opaque: true,
    roi: { x: 0, y: 0, width: 10, height: 10 },
    frames: Array.from({ length: count }, (_, i) => ({
      atMs: i * 10,
      shotHash: `${prefix}${i}`,
      meanDelta: 0,
    })),
    provenance: "visual-inference" as const,
    confidence: 0.5,
    gaps: [],
  });
  const textAnimation = (id: string, count: number, prefix: string) => ({
    id,
    selector: `#${id}`,
    kind: "counter" as const,
    samples: Array.from({ length: count }, (_, i) => ({
      offset: i / (count - 1),
      text: `${prefix}${i}`,
    })),
    provenance: "visual-inference" as const,
    confidence: 0.5,
    gaps: [],
  });
  const macro: any = {
    durationMs: 0,
    frames: [],
    textSamples: [],
    svgSamples: [],
    scenes: [],
    textAnimations: [textAnimation("mta", 3, "m")],
    visualTracks: [visual("mv", 3, "mf")],
    truncated: false,
    limitations: [],
  };
  const graph: any = {
    version: 1,
    scenes: [],
    triggers: [],
    tracks: [],
    timelines: [],
    interactions: [],
    textAnimations: [textAnimation("gta", 3, "g")],
    visualTracks: [visual("gv", 3, "gf")],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  };
  const threeSize = JSON.stringify({ macro, graph }).length;
  expect(trimMacroPayload(macro, graph, threeSize - 1)).toBe(true);
  for (const track of [macro.visualTracks[0], graph.visualTracks[0]]) {
    expect(track.frames).toHaveLength(2);
    expect(track.frames[0].shotHash).toMatch(/0$/);
    expect(track.frames[1].shotHash).toMatch(/2$/);
  }
  for (const animation of [macro.textAnimations[0], graph.textAnimations[0]]) {
    expect(animation.samples).toHaveLength(2);
    expect(animation.samples[0].text).toMatch(/0$/);
    expect(animation.samples[1].text).toMatch(/2$/);
  }
  // A second pressure pass takes len-2 arrays to 1 with truncation.
  const twoSize = JSON.stringify({ macro, graph }).length;
  expect(trimMacroPayload(macro, graph, twoSize - 1)).toBe(true);
  for (const track of [macro.visualTracks[0], graph.visualTracks[0]]) {
    expect(track.frames).toHaveLength(1);
  }
  for (const animation of [macro.textAnimations[0], graph.textAnimations[0]]) {
    expect(animation.samples).toHaveLength(1);
  }

  // Odd-length standalone frames (5 -> 2) and graph collections keep both endpoints.
  const oddMacro: any = {
    durationMs: 0,
    frames: Array.from({ length: 5 }, (_, i) => ({
      atMs: i * 10,
      scrollY: 0,
      shotHash: `f${i}`,
      signature: [],
      changedFraction: 0,
    })),
    textSamples: [],
    svgSamples: [],
    scenes: [],
    textAnimations: [],
    visualTracks: [],
    truncated: false,
    limitations: [],
  };
  const oddGraph: any = {
    version: 1,
    scenes: [],
    triggers: [],
    tracks: [],
    timelines: [],
    interactions: [],
    textAnimations: [],
    visualTracks: [],
    variants: [],
    truncated: false,
    gaps: [],
    limitations: [],
  };
  const oddSize = JSON.stringify({ macro: oddMacro, graph: oddGraph }).length;
  expect(trimMacroPayload(oddMacro, oddGraph, oddSize - 1)).toBe(true);
  expect(oddMacro.frames.map((frame: any) => frame.shotHash)).toEqual(["f0", "f4"]);

  const collectionMacro: any = { ...oddMacro, frames: [] };
  const collectionGraph: any = {
    ...oddGraph,
    tracks: Array.from({ length: 3 }, (_, i) => ({
      id: `t${i}`,
      selector: `#t${i}`,
      channels: [],
      timing: {},
      provenance: "observed-time-series",
      confidence: 0.5,
      gaps: [],
    })),
  };
  const collectionSize = JSON.stringify({ macro: collectionMacro, graph: collectionGraph }).length;
  expect(trimMacroPayload(collectionMacro, collectionGraph, collectionSize - 1)).toBe(true);
  expect(collectionGraph.tracks.map((track: any) => track.id)).toEqual(["t0", "t2"]);

  // Dropping a middle scene drops triggers that referenced it and re-prunes timelines.
  const sceneMacro: any = { ...oddMacro, frames: [] };
  const sceneGraph: any = {
    ...oddGraph,
    scenes: [
      { id: "s0", label: "zero", startPx: 0, endPx: 100, triggerIds: ["tr0", "tr1"], trackIds: [] },
      { id: "s1", label: "one", startPx: 0, endPx: 100, triggerIds: ["tr1"], trackIds: [] },
      { id: "s2", label: "two", startPx: 0, endPx: 100, triggerIds: [], trackIds: [] },
    ],
    triggers: [
      { id: "tr0", sceneId: "s0", selector: "#a", trackIds: [] },
      { id: "tr1", sceneId: "s1", selector: "#b", trackIds: [] },
    ],
    timelines: [{ id: "tl", triggerIds: ["tr0", "tr1"], positionMs: 0, staggerMs: null }],
  };
  const sceneSize = JSON.stringify({ macro: sceneMacro, graph: sceneGraph }).length;
  expect(trimMacroPayload(sceneMacro, sceneGraph, sceneSize - 1)).toBe(true);
  expect(sceneGraph.scenes.map((scene: any) => scene.id)).toEqual(["s0", "s2"]);
  const retainedScenes = new Set(sceneGraph.scenes.map((scene: any) => scene.id));
  for (const trigger of sceneGraph.triggers) expect(retainedScenes.has(trigger.sceneId)).toBe(true);
  const retainedTriggers = new Set(sceneGraph.triggers.map((trigger: any) => trigger.id));
  for (const timeline of sceneGraph.timelines) {
    expect(timeline.triggerIds.every((id: string) => retainedTriggers.has(id))).toBe(true);
  }
});

it("returns in bounded time and closes the browser when cleanup calls hang", async () => {
  let closed = false;
  let evaluateCalls = 0;
  const never = () => new Promise(() => {});
  const fakePage = {
    context: () => ({
      newCDPSession: async () => ({
        on: () => {},
        off: () => {},
        send: async (method: string) => {
          if (method === "Page.stopScreencast") return never();
          return undefined;
        },
        detach: async () => {},
      }),
    }),
    addInitScript: async () => {},
    evaluate: () => {
      evaluateCalls++;
      if (evaluateCalls <= 3) {
        if (evaluateCalls === 2) {
          return Promise.resolve({
            textSamples: [],
            svgSamples: [],
            snapshots: [],
            candidates: [],
            svgFallbacks: [],
            timeOrigin: null,
            truncated: false,
            limitations: [],
          });
        }
        return Promise.resolve({});
      }
      return never();
    },
    goto: async () => {},
    close: () => never(),
  };
  const fakeBrowser = {
    newPage: async () => fakePage,
    close: async () => {
      closed = true;
    },
  };
  const loader = async () => ({
    chromium: {
      launch: async () => fakeBrowser,
    },
  });
  const started = Date.now();
  const { macro, graph } = await captureMacroMotion("http://example.invalid", {
    loader,
    durationMs: 80,
    timeoutMs: 1000,
  });
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(9000);
  expect(closed).toBe(true);
  expect(macro.truncated).toBe(true);
  expect(macro.limitations.some((item) => /cleanup timed out/.test(item))).toBe(true);
  expect(graph.truncated).toBe(true);
  expect(graph.gaps).toContain("budget-truncated");
}, 20_000);
