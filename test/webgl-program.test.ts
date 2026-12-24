import { describe, expect, it, vi } from "vitest";
import { CAPTURE_INSTALL_HINT } from "../src/capture.js";
import {
  WEBGL_COLLECT_SNIPPET,
  WEBGL_HOOK_SNIPPET,
  captureWebglProgram,
} from "../src/webgl-program.js";

const VERTEX_SHADER = 0x8b31;
const FRAGMENT_SHADER = 0x8b30;
const SHADER_TYPE = 0x8b4f;
const LINK_STATUS = 0x8b82;
const ACTIVE_UNIFORMS = 0x8b86;

function saveGlobal(name: string): { has: boolean; value: any } {
  return {
    has: Object.prototype.hasOwnProperty.call(globalThis, name),
    value: (globalThis as any)[name],
  };
}

function restoreGlobal(name: string, saved: { has: boolean; value: any }): void {
  if (saved.has) (globalThis as any)[name] = saved.value;
  else delete (globalThis as any)[name];
}

function makeFakeGLClass(): any {
  return class FakeGL {
    createShaderCalls = 0;
    shaderSourceCalls = 0;
    getActiveUniformCalls = 0;
    getProgramParameterCalls = 0;
    linkStatusCalls = 0;
    linkCalls = 0;
    useCalls = 0;
    lastUsed: any = null;

    createShader(type: any): any {
      this.createShaderCalls++;
      return { kind: "shader", type, source: undefined as any, compiled: false };
    }

    shaderSource(shader: any, source: any): void {
      this.shaderSourceCalls++;
      if (source === "__THROW__") throw new Error("shaderSource boom");
      shader.source = source;
    }

    getShaderParameter(shader: any, pname: any): any {
      if (pname === SHADER_TYPE) return shader.__reportedType ?? shader.type;
      return true;
    }

    attachShader(program: any, shader: any): void {
      if (!program.__attached) program.__attached = [];
      program.__attached.push(shader);
    }

    detachShader(program: any, shader: any): void {
      if (!program.__attached) return;
      const idx = program.__attached.indexOf(shader);
      if (idx !== -1) program.__attached.splice(idx, 1);
    }

    linkProgram(program: any): void {
      this.linkCalls++;
      program.__linked = true;
      program.__linkCalls = (program.__linkCalls || 0) + 1;
    }

    useProgram(program: any): void {
      this.useCalls++;
      this.lastUsed = program;
      if (program) program.__usedByGl = true;
    }

    getProgramParameter(program: any, pname: any): any {
      this.getProgramParameterCalls++;
      if (pname === LINK_STATUS) this.linkStatusCalls++;
      if (pname === LINK_STATUS) return !!program.__linked;
      if (pname === ACTIVE_UNIFORMS) {
        if (program.__throwUniforms) throw new Error("uniform query boom");
        return (program.__uniforms ?? []).length;
      }
      return 0;
    }

    getActiveUniform(program: any, i: number): any {
      this.getActiveUniformCalls++;
      if (program.__throwActiveUniform) throw new Error("active uniform boom");
      return program.__uniforms[i];
    }

    getUniformLocation(program: any, name: string): any {
      if (program.__nullLocations && program.__nullLocations.indexOf(name) !== -1) return null;
      const uniforms = program.__uniforms ?? [];
      for (let i = 0; i < uniforms.length; i++) {
        if (uniforms[i] && uniforms[i].name === name) return i;
      }
      return null;
    }

    getUniform(program: any, loc: number): any {
      return (program.__uniformValues ?? [])[loc];
    }
  };
}

function installHook(config?: {
  maxShaders?: number;
  maxPrograms?: number;
  maxSourceChars?: number;
}) {
  const g = globalThis as any;
  const saved = {
    gl1: saveGlobal("WebGLRenderingContext"),
    gl2: saveGlobal("WebGL2RenderingContext"),
    cap: saveGlobal("__awwwardsWebglCapture"),
  };
  delete g.__awwwardsWebglCapture;
  const GL1 = makeFakeGLClass();
  const GL2 = makeFakeGLClass();
  g.WebGLRenderingContext = GL1;
  g.WebGL2RenderingContext = GL2;
  (WEBGL_HOOK_SNIPPET as any)(config ?? {});
  return {
    gl: new GL1() as any,
    gl2: new GL2() as any,
    restore() {
      restoreGlobal("WebGLRenderingContext", saved.gl1);
      restoreGlobal("WebGL2RenderingContext", saved.gl2);
      restoreGlobal("__awwwardsWebglCapture", saved.cap);
    },
  };
}

function snapshot() {
  return (globalThis as any).__awwwardsWebglCapture.snapshot();
}

function throwIf(flag: boolean | Error | undefined, fallback: string): void {
  if (!flag) return;
  throw flag instanceof Error ? flag : new Error(fallback);
}

function makeCaptureHarness(opts?: {
  raw?: any;
  finalUrl?: string;
  loaderThrows?: boolean | Error;
  launchThrows?: boolean | Error;
  gotoThrows?: boolean | Error;
  evaluateThrows?: boolean | Error;
  closeThrows?: boolean | Error;
  urlThrows?: boolean | Error;
}) {
  const calls: any[] = [];
  const launches: any[] = [];
  const emptyRaw = {
    shaders: [],
    programs: [],
    canvases: [],
    shadersTruncated: false,
    programsTruncated: false,
  };
  const page: any = {
    addInitScript: async (script: any, arg?: any) => {
      calls.push({ type: "addInitScript", script, arg });
    },
    goto: async (url: any, options: any) => {
      calls.push({ type: "goto", url, options });
      throwIf(opts?.gotoThrows, "goto failed");
    },
    waitForTimeout: async (ms: any) => {
      calls.push({ type: "waitForTimeout", ms });
    },
    evaluate: async (fn: any) => {
      calls.push({ type: "evaluate", fn });
      throwIf(opts?.evaluateThrows, "evaluate failed");
      return opts?.raw ?? emptyRaw;
    },
    url: () => {
      calls.push({ type: "url" });
      throwIf(opts?.urlThrows, "url failed");
      return opts?.finalUrl ?? "https://final.example/";
    },
  };
  const browser: any = {
    newPage: async (pageOpts: any) => {
      calls.push({ type: "newPage", pageOpts });
      return page;
    },
    close: async () => {
      calls.push({ type: "close" });
      throwIf(opts?.closeThrows, "close failed");
    },
  };
  const loader = async () => {
    throwIf(opts?.loaderThrows, "loader boom");
    return {
      chromium: {
        launch: async (launchOpts: any) => {
          launches.push(launchOpts);
          throwIf(opts?.launchThrows, "launch boom");
          return browser;
        },
      },
    };
  };
  return { loader, calls, launches, emptyRaw };
}

describe("WEBGL_HOOK_SNIPPET / WEBGL_COLLECT_SNIPPET", () => {
  it("are self-contained browser functions with no arrows", () => {
    for (const fn of [WEBGL_HOOK_SNIPPET, WEBGL_COLLECT_SNIPPET]) {
      expect(typeof fn).toBe("function");
      expect(String(fn)).not.toContain("=>");
    }
  });

  it("captures shader types/source, dedupes identical shaders, and records program uniforms", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      const vsSource = "attribute vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }";
      gl.shaderSource(vs, vsSource);
      const fs = gl.createShader(FRAGMENT_SHADER);
      const fsSource = "precision mediump float; void main(){ gl_FragColor = vec4(1.); }";
      gl.shaderSource(fs, fsSource);
      const vsDup = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vsDup, vsSource);

      // Wrappers preserve the original calls and return values.
      expect(gl.shaderSourceCalls).toBe(3);
      expect(vs.source).toBe(vsSource);
      expect(fs.source).toBe(fsSource);

      const program = {
        __uniforms: [
          { name: "uTime", type: 0x1406, size: 1 },
          { name: "uColor", type: 0x8b50, size: 1 },
          { name: "uFlag", type: 0x8b56, size: 1 },
          { name: "uTex", type: 0x8b5e, size: 1 },
          { name: "uMissing", type: 0x1404, size: 1 },
          { name: "uCustom", type: 0x9999, size: 1 },
        ],
        __uniformValues: [1.5, new Float32Array([0.25, 0.5]), true, 2, 9, 7],
        __nullLocations: ["uMissing"],
      };
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.attachShader(program, vsDup);
      expect(gl.linkProgram(program)).toBeUndefined();
      expect(gl.linkCalls).toBe(1);
      expect(program.__linked).toBe(true);
      expect(program.__attached).toEqual([vs, fs, vsDup]);
      gl.useProgram(program);
      expect(gl.useCalls).toBe(1);
      expect(gl.lastUsed).toBe(program);

      const snap = snapshot();
      expect(snap.shaders).toEqual([
        { type: "vertex", source: vsSource, length: vsSource.length, truncated: false },
        { type: "fragment", source: fsSource, length: fsSource.length, truncated: false },
      ]);
      expect(snap.programs).toEqual([
        {
          id: 1,
          shaders: [0, 1],
          uniforms: [
            { name: "uTime", type: "FLOAT", value: "1.5" },
            { name: "uColor", type: "FLOAT_VEC2", value: "0.25, 0.5" },
            { name: "uFlag", type: "BOOL", value: "true" },
            { name: "uTex", type: "SAMPLER_2D", value: "2" },
            { name: "uMissing", type: "INT" },
            { name: "uCustom", type: "0x9999", value: "7" },
          ],
          linked: true,
          used: true,
        },
      ]);
      expect(snap.shadersTruncated).toBe(false);
      expect(snap.programsTruncated).toBe(false);
    } finally {
      env.restore();
    }
  });

  it("maps standard WebGL uniform type enums to their canonical names", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const types: Array<[number, string]> = [
        [0x1404, "INT"],
        [0x1406, "FLOAT"],
        [0x8b50, "FLOAT_VEC2"],
        [0x8b52, "FLOAT_VEC4"],
        [0x8b56, "BOOL"],
        [0x8b5c, "FLOAT_MAT4"],
        [0x8b5e, "SAMPLER_2D"],
        [0x8b60, "SAMPLER_CUBE"],
      ];
      const program = {
        __uniforms: types.map(([type], i) => ({ name: "u" + i, type })),
      };
      gl.attachShader(program, gl.createShader(VERTEX_SHADER));
      gl.linkProgram(program);
      const snap = snapshot();
      expect(snap.programs[0].uniforms).toEqual(
        types.map(([, type], i) => ({ name: "u" + i, type })),
      );
    } finally {
      env.restore();
    }
  });

  it("classifies shaders from getShaderParameter(SHADER_TYPE) and hooks WebGL2", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const pending = gl.createShader(0);
      gl.shaderSource(pending, "void main(){}");
      expect(snapshot().shaders[0].type).toBe("unknown");
      pending.__reportedType = VERTEX_SHADER;
      expect(gl.getShaderParameter(pending, SHADER_TYPE)).toBe(VERTEX_SHADER);
      expect(snapshot().shaders[0].type).toBe("vertex");

      const gl2 = env.gl2;
      const vs = gl2.createShader(VERTEX_SHADER);
      gl2.shaderSource(vs, "void main(){}");
      const program = { __uniforms: [] };
      gl2.attachShader(program, vs);
      gl2.linkProgram(program);
      gl2.useProgram(program);
      const snap = snapshot();
      expect(snap.shaders).toEqual([
        { type: "vertex", source: "void main(){}", length: 13, truncated: false },
      ]);
      expect(snap.programs).toEqual([
        { id: 1, shaders: [0], uniforms: [], linked: true, used: true },
      ]);
    } finally {
      env.restore();
    }
  });

  it("applies custom caps, truncates sources, and flags dropped shaders/programs", () => {
    const env = installHook({ maxShaders: 2, maxPrograms: 1, maxSourceChars: 10 });
    try {
      const gl = env.gl;
      const sh1 = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(sh1, "0123456789ABCDEF");
      const sh2 = gl.createShader(FRAGMENT_SHADER);
      gl.shaderSource(sh2, "frag");
      const sh3 = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(sh3, "dropped");

      const p1 = { __uniforms: [] };
      gl.attachShader(p1, sh1);
      gl.attachShader(p1, sh3);
      gl.linkProgram(p1);
      const p2 = { __uniforms: [] };
      gl.attachShader(p2, sh2);
      gl.linkProgram(p2);

      const snap = snapshot();
      expect(snap.shaders).toEqual([
        { type: "vertex", source: "0123456789", length: 16, truncated: true },
        { type: "fragment", source: "frag", length: 4, truncated: false },
      ]);
      expect(snap.shadersTruncated).toBe(true);
      expect(snap.programs).toHaveLength(1);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.programs[0].linked).toBe(true);
      expect(snap.programsTruncated).toBe(true);
    } finally {
      env.restore();
    }
  });

  it("skips dropped shaders and caps attached shader lists under attachShader spam", () => {
    const env = installHook({ maxShaders: 2, maxPrograms: 1 });
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "vs");
      const fs = gl.createShader(FRAGMENT_SHADER);
      gl.shaderSource(fs, "fs");
      const program = { __uniforms: [] };
      for (let i = 0; i < 100; i++) {
        const dropped = gl.createShader(VERTEX_SHADER);
        gl.shaderSource(dropped, "dropped-" + i);
        gl.attachShader(program, dropped);
      }
      gl.attachShader(program, vs);
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      const snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual(["vs", "fs"]);
      expect(snap.shadersTruncated).toBe(true);
      expect(snap.programs).toHaveLength(1);
      expect(snap.programs[0].shaders).toEqual([0, 1]);
      expect(snap.programs[0].shaders.length).toBeLessThanOrEqual(2);
    } finally {
      env.restore();
    }
  });

  it("does not let duplicate shader objects consume the unique shader cap", () => {
    const env = installHook({ maxShaders: 3 });
    try {
      const gl = env.gl;
      for (let i = 0; i < 100; i++) {
        const dup = gl.createShader(VERTEX_SHADER);
        gl.shaderSource(dup, "shared source");
      }
      const v1 = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(v1, "unique vertex");
      const f1 = gl.createShader(FRAGMENT_SHADER);
      gl.shaderSource(f1, "unique fragment");
      const extra = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(extra, "over cap");
      const snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual([
        "shared source",
        "unique vertex",
        "unique fragment",
      ]);
      expect(snap.shadersTruncated).toBe(true);
    } finally {
      env.restore();
    }
  });

  it("does not merge long shaders that share only the truncated prefix", () => {
    const env = installHook({ maxShaders: 8, maxSourceChars: 10 });
    try {
      const gl = env.gl;
      const a = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(a, "0123456789AAAA");
      const b = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(b, "0123456789BBBB");
      const dup = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(dup, "0123456789AAAA");
      const snap = snapshot();
      expect(snap.shaders).toEqual([
        { type: "vertex", source: "0123456789", length: 14, truncated: true },
        { type: "vertex", source: "0123456789", length: 14, truncated: true },
      ]);
      expect(snap.shadersTruncated).toBe(true);
    } finally {
      env.restore();
    }
  });

  it("bounds hook-time retained source storage and replaces re-sourced shader records", () => {
    const env = installHook({ maxShaders: 3, maxSourceChars: 8 });
    try {
      const gl = env.gl;
      const a = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(a, "A".repeat(50_000));
      const b = gl.createShader(FRAGMENT_SHADER);
      gl.shaderSource(b, "B".repeat(50_000));
      const c = gl.createShader(FRAGMENT_SHADER);
      gl.shaderSource(c, "first");
      gl.shaderSource(c, "second");
      const snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual([
        "AAAAAAAA",
        "BBBBBBBB",
        "second",
      ]);
      expect(snap.shaders.map((s: any) => s.length)).toEqual([50_000, 50_000, 6]);
      expect(snap.shaders.map((s: any) => s.truncated)).toEqual([true, true, false]);
      expect(snap.shadersTruncated).toBe(true);
    } finally {
      env.restore();
    }
  });

  it("removes detached shaders from a program's captured shader list", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "vertex source");
      const fs = gl.createShader(FRAGMENT_SHADER);
      gl.shaderSource(fs, "fragment source");
      const program = { __uniforms: [] };
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.detachShader(program, vs);
      expect(program.__attached).toEqual([fs]);
      gl.linkProgram(program);
      const snap = snapshot();
      expect(snap.programs).toHaveLength(1);
      expect(snap.programs[0].shaders).toEqual([1]);
      expect(snap.programs[0].shaders.map((idx: number) => snap.shaders[idx].source)).toEqual([
        "fragment source",
      ]);
    } finally {
      env.restore();
    }
  });

  it("keeps a linked program bound to its linked source when a shader is re-sourced", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      const sourceA = "attribute vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }";
      const sourceB = "attribute vec2 p; void main(){ gl_Position = vec4(p,1.,0.); }";
      gl.shaderSource(vs, sourceA);
      const program = {
        __uniforms: [{ name: "uFromA", type: 0x1406 }],
        __uniformValues: [1.5],
      };
      gl.attachShader(program, vs);
      gl.linkProgram(program);
      gl.shaderSource(vs, sourceB);

      let snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual([sourceA, sourceB]);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.shaders[snap.programs[0].shaders[0]].source).toBe(sourceA);
      expect(snap.programs[0].uniforms).toEqual([
        { name: "uFromA", type: "FLOAT", value: "1.5" },
      ]);

      gl.linkProgram(program);
      snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual([sourceB]);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.shaders[snap.programs[0].shaders[0]].source).toBe(sourceB);
    } finally {
      env.restore();
    }
  });

  it("retains linked shader records across detach/reattach until relink", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "first");
      const program = { __uniforms: [] };
      gl.attachShader(program, vs);
      gl.linkProgram(program);
      gl.detachShader(program, vs);

      let snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual(["first"]);
      expect(snap.programs[0].shaders).toEqual([0]);

      gl.shaderSource(vs, "replacement");
      snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual(["first", "replacement"]);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.shaders[snap.programs[0].shaders[0]].source).toBe("first");

      gl.attachShader(program, vs);
      gl.linkProgram(program);
      snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual(["replacement"]);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.shaders[snap.programs[0].shaders[0]].source).toBe("replacement");
    } finally {
      env.restore();
    }
  });

  it("keeps linked records through duplicate shaders and cap pressure, freeing them on relink", () => {
    const env = installHook({ maxShaders: 2 });
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      const dup = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "A");
      gl.shaderSource(dup, "A");
      const program = { __uniforms: [] };
      gl.attachShader(program, vs);
      gl.attachShader(program, dup);
      gl.linkProgram(program);

      gl.shaderSource(vs, "B");
      gl.shaderSource(dup, "C");
      let snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual(["A", "B"]);
      expect(snap.shadersTruncated).toBe(true);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.shaders[snap.programs[0].shaders[0]].source).toBe("A");

      gl.linkProgram(program);
      snap = snapshot();
      expect(snap.shaders.map((s: any) => s.source)).toEqual(["B"]);
      expect(snap.programs[0].shaders).toEqual([0]);
      expect(snap.shaders[snap.programs[0].shaders[0]].source).toBe("B");
    } finally {
      env.restore();
    }
  });

  it("does not query GL in linkProgram/getProgramParameter wrappers and resolves link status lazily", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "void main(){}");
      const program = { __uniforms: [] };
      gl.attachShader(program, vs);
      for (let i = 0; i < 10; i++) gl.linkProgram(program);
      expect(gl.getProgramParameterCalls).toBe(0);
      expect(gl.linkStatusCalls).toBe(0);
      expect(gl.getActiveUniformCalls).toBe(0);

      const snap = snapshot();
      expect(snap.programs[0].linked).toBe(true);
      expect(gl.linkStatusCalls).toBe(1);
      expect(gl.getProgramParameterCalls).toBe(2);

      snapshot();
      expect(gl.linkStatusCalls).toBe(1);
    } finally {
      env.restore();
    }
  });

  it("records link status when the page queries getProgramParameter(LINK_STATUS)", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "void main(){}");
      const program = { __uniforms: [] };
      gl.attachShader(program, vs);
      gl.linkProgram(program);
      expect(gl.getProgramParameter(program, LINK_STATUS)).toBe(true);
      expect(gl.linkStatusCalls).toBe(1);
      const snap = snapshot();
      expect(snap.programs[0].linked).toBe(true);
      expect(gl.linkStatusCalls).toBe(1);
    } finally {
      env.restore();
    }
  });

  it("samples uniforms lazily at snapshot instead of every link/getProgramParameter call", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      gl.shaderSource(vs, "void main(){}");
      const program = {
        __uniforms: [{ name: "uTime", type: 0x1406 }],
        __uniformValues: [1.5],
      };
      gl.attachShader(program, vs);
      gl.linkProgram(program);
      for (let i = 0; i < 100; i++) {
        gl.getProgramParameter(program, ACTIVE_UNIFORMS);
        gl.linkProgram(program);
      }
      expect(gl.getActiveUniformCalls).toBe(0);
      const snap = snapshot();
      expect(snap.programs[0].uniforms).toEqual([
        { name: "uTime", type: "FLOAT", value: "1.5" },
      ]);
      expect(gl.getActiveUniformCalls).toBe(1);
    } finally {
      env.restore();
    }
  });

  it("uses bounded defaults for shader count, program count, and source length", () => {
    const envShaders = installHook();
    try {
      for (let i = 0; i < 65; i++) {
        const sh = envShaders.gl.createShader(VERTEX_SHADER);
        envShaders.gl.shaderSource(sh, "shader-" + i);
      }
      const snap = snapshot();
      expect(snap.shaders).toHaveLength(64);
      expect(snap.shadersTruncated).toBe(true);
    } finally {
      envShaders.restore();
    }

    const envPrograms = installHook();
    try {
      for (let i = 0; i < 33; i++) {
        const p = { __uniforms: [] };
        envPrograms.gl.linkProgram(p);
      }
      const snap = snapshot();
      expect(snap.programs).toHaveLength(32);
      expect(snap.programsTruncated).toBe(true);
    } finally {
      envPrograms.restore();
    }

    const envSource = installHook();
    try {
      const sh = envSource.gl.createShader(FRAGMENT_SHADER);
      envSource.gl.shaderSource(sh, "x".repeat(20_001));
      const snap = snapshot();
      expect(snap.shaders).toHaveLength(1);
      expect(snap.shaders[0].source).toHaveLength(20_000);
      expect(snap.shaders[0].length).toBe(20_001);
      expect(snap.shaders[0].truncated).toBe(true);
      expect(snap.shadersTruncated).toBe(true);
    } finally {
      envSource.restore();
    }
  });

  it("preserves original errors and swallows recording failures", () => {
    const env = installHook();
    try {
      const gl = env.gl;
      const vs = gl.createShader(VERTEX_SHADER);
      expect(() => gl.shaderSource(vs, "__THROW__")).toThrow("shaderSource boom");

      const hostile = {
        toString() {
          throw new Error("toString boom");
        },
      };
      expect(() => gl.shaderSource(vs, hostile)).not.toThrow();
      expect(vs.source).toBe(hostile);

      const badUniforms = { __uniforms: [], __throwUniforms: true };
      gl.attachShader(badUniforms, vs);
      expect(() => gl.linkProgram(badUniforms)).not.toThrow();
      expect(badUniforms.__linked).toBe(true);

      const badActive = {
        __uniforms: [{ name: "uThrowing", type: 0x8b50 }],
        __throwActiveUniform: true,
      };
      gl.attachShader(badActive, vs);
      expect(() => gl.linkProgram(badActive)).not.toThrow();
      expect(badActive.__linked).toBe(true);

      const snap = snapshot();
      const linked = snap.programs.filter((p: any) => p.linked);
      expect(linked.length).toBe(2);
      expect(linked[0].uniforms).toEqual([]);
      expect(linked[1].uniforms).toEqual([]);
    } finally {
      env.restore();
    }
  });

  it("collects snapshot plus tagged canvases and degrades safely when the global is missing", () => {
    const g = globalThis as any;
    const savedDoc = saveGlobal("document");
    const savedCap = saveGlobal("__awwwardsWebglCapture");
    try {
      const canvases = [
        {
          tagName: "CANVAS",
          id: "hero",
          classList: ["gl", "extra"],
          width: 800,
          height: 600,
        },
        { tagName: "CANVAS", id: "", classList: [], width: "300", height: -5 },
        { tagName: "CANVAS", id: "", classList: [], width: NaN, height: 200 },
        { tagName: "CANVAS", id: "hero:1", classList: ["gl.main"], width: 10, height: 20 },
      ];
      let selectorAsked = "";
      g.document = {
        querySelectorAll: (sel: string) => {
          selectorAsked = sel;
          return canvases;
        },
      };
      g.__awwwardsWebglCapture = {
        snapshot: () => ({
          shaders: [{ type: "vertex", source: "v", length: 1, truncated: false }],
          programs: [
            { id: 7, shaders: [0], uniforms: [], linked: true, used: false },
          ],
          shadersTruncated: false,
          programsTruncated: true,
        }),
      };
      const out = (WEBGL_COLLECT_SNIPPET as any)();
      expect(selectorAsked).toBe("canvas");
      expect(out).toEqual({
        shaders: [{ type: "vertex", source: "v", length: 1, truncated: false }],
        programs: [{ id: 7, shaders: [0], uniforms: [], linked: true, used: false }],
        canvases: [
          { selector: "canvas#hero.gl[0]", width: 800, height: 600 },
          { selector: "canvas[1]", width: 300, height: 0 },
          { selector: "canvas[2]", width: 0, height: 200 },
          { selector: "canvas#hero\\:1.gl\\.main[3]", width: 10, height: 20 },
        ],
        shadersTruncated: false,
        programsTruncated: true,
        canvasesTruncated: false,
      });

      delete g.__awwwardsWebglCapture;
      g.document = {
        querySelectorAll: () => {
          throw new Error("hostile document");
        },
      };
      expect((WEBGL_COLLECT_SNIPPET as any)()).toEqual({
        shaders: [],
        programs: [],
        canvases: [],
        shadersTruncated: false,
        programsTruncated: false,
        canvasesTruncated: false,
      });
    } finally {
      restoreGlobal("document", savedDoc);
      restoreGlobal("__awwwardsWebglCapture", savedCap);
    }
  });

  it("caps canvases at 32 and sets canvasesTruncated when more exist", () => {
    const g = globalThis as any;
    const savedDoc = saveGlobal("document");
    const savedCap = saveGlobal("__awwwardsWebglCapture");
    try {
      delete g.__awwwardsWebglCapture;
      const canvases = Array.from({ length: 33 }, (_, i) => ({
        tagName: "CANVAS",
        id: "c" + i,
        classList: [],
        width: 100 + i,
        height: 50,
      }));
      g.document = {
        querySelectorAll: (sel: string) => (sel === "canvas" ? canvases : []),
      };
      const out = (WEBGL_COLLECT_SNIPPET as any)();
      expect(out.canvases).toHaveLength(32);
      expect(out.canvasesTruncated).toBe(true);
      expect(out.canvases[31].selector).toBe("canvas#c31[31]");
    } finally {
      restoreGlobal("document", savedDoc);
      restoreGlobal("__awwwardsWebglCapture", savedCap);
    }
  });
});

describe("captureWebglProgram", () => {
  it("injects the hook before goto, settles, collects, sanitizes, and closes the browser", async () => {
    const raw = {
      shaders: [{ type: "vertex", source: "void main(){}", length: 13, truncated: false }],
      programs: [
        {
          id: 3,
          shaders: [0],
          uniforms: [{ name: "uT", type: "FLOAT", value: "1" }],
          linked: true,
          used: true,
        },
      ],
      canvases: [{ selector: "canvas#c.gl[0]", width: 640, height: 480 }],
      shadersTruncated: false,
      programsTruncated: false,
    };
    const h = makeCaptureHarness({ raw, finalUrl: "https://example.com/landed" });
    const result = await captureWebglProgram("https://example.com/start", {
      loader: h.loader,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result).toEqual({
      url: "https://example.com/start",
      finalUrl: "https://example.com/landed",
      shaders: raw.shaders,
      programs: raw.programs,
      canvases: raw.canvases,
      shadersTruncated: false,
      programsTruncated: false,
      canvasesTruncated: false,
    });

    const hookCall = h.calls.find(
      (c) => c.type === "addInitScript" && c.script === WEBGL_HOOK_SNIPPET,
    );
    expect(hookCall).toBeTruthy();
    expect(hookCall.arg).toEqual({
      maxShaders: 64,
      maxPrograms: 32,
      maxSourceChars: 20_000,
    });
    const hookIdx = h.calls.indexOf(hookCall);
    const gotoIdx = h.calls.findIndex((c) => c.type === "goto");
    const waitIdx = h.calls.findIndex((c) => c.type === "waitForTimeout");
    const evalIdx = h.calls.findIndex((c) => c.type === "evaluate");
    expect(hookIdx).toBeGreaterThanOrEqual(0);
    expect(hookIdx).toBeLessThan(gotoIdx);
    expect(gotoIdx).toBeLessThan(waitIdx);
    expect(waitIdx).toBeLessThan(evalIdx);
    expect(h.calls[gotoIdx]).toMatchObject({
      url: "https://example.com/start",
      options: { waitUntil: "load", timeout: 45_000 },
    });
    expect(h.calls[waitIdx].ms).toBe(2_000);
    expect(h.calls[evalIdx].fn).toBe(WEBGL_COLLECT_SNIPPET);
    expect(h.calls.find((c) => c.type === "newPage").pageOpts).toEqual({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    expect(h.launches).toEqual([
      { args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] },
    ]);
    expect(h.calls.some((c) => c.type === "close")).toBe(true);
  });

  it("forwards viewport, wait strategy, timeout, settle, proxy, and caps options", async () => {
    const h = makeCaptureHarness();
    const result = await captureWebglProgram("https://example.com", {
      loader: h.loader,
      viewport: "mobile",
      waitStrategy: "domcontentloaded",
      timeoutMs: 1234,
      settleMs: 50,
      proxyServer: "http://127.0.0.1:9",
      maxShaders: 5,
      maxPrograms: 3,
      maxSourceChars: 100,
    });
    expect("error" in result).toBe(false);
    const hookCall = h.calls.find(
      (c) => c.type === "addInitScript" && c.script === WEBGL_HOOK_SNIPPET,
    );
    expect(hookCall.arg).toEqual({
      maxShaders: 5,
      maxPrograms: 3,
      maxSourceChars: 100,
    });
    expect(h.launches).toEqual([
      {
        args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
      },
    ]);
    expect(h.calls.find((c) => c.type === "newPage").pageOpts).toEqual({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    });
    expect(h.calls.find((c) => c.type === "goto").options).toEqual({
      waitUntil: "domcontentloaded",
      timeout: 1234,
    });
    expect(h.calls.find((c) => c.type === "waitForTimeout").ms).toBe(50);
  });

  it("enforces caps on raw page data and sanitizes malformed fields", async () => {
    const h = makeCaptureHarness({
      raw: {
        shaders: [
          null,
          { type: "weird", source: "0123456789", length: 10, truncated: false },
          { type: "fragment", source: "abcdef", length: 6, truncated: false },
          { type: "vertex", source: 123 },
        ],
        programs: [
          {
            id: "bad-id",
            shaders: [0, 1, 1, 0, 99, -1, "0", 1.5],
            uniforms: [
              { name: "uA", type: "FLOAT", value: "1" },
              { name: 7, value: "ignored" },
              null,
            ],
            linked: 1,
            used: true,
          },
          { id: 2, shaders: [], uniforms: [], linked: true, used: false },
        ],
        canvases: [
          { selector: 42, width: -1, height: NaN },
          { selector: "custom", width: 12.9, height: 4.2 },
        ],
        shadersTruncated: false,
        programsTruncated: false,
      },
    });
    const result = await captureWebglProgram("https://example.com", {
      loader: h.loader,
      maxShaders: 1,
      maxPrograms: 1,
      maxSourceChars: 5,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.shaders).toEqual([
      { type: "unknown", source: "01234", length: 10, truncated: true },
    ]);
    expect(result.shadersTruncated).toBe(true);
    expect(result.programs).toEqual([
      {
        id: 1,
        shaders: [0],
        uniforms: [{ name: "uA", type: "FLOAT", value: "1" }],
        linked: false,
        used: true,
      },
    ]);
    expect(result.programsTruncated).toBe(true);
    expect(result.canvasesTruncated).toBe(false);
    expect(result.canvases).toEqual([
      { selector: "canvas[0]", width: 0, height: 0 },
      { selector: "custom", width: 12, height: 4 },
    ]);
  });

  it("caps raw canvases at 32 and sets canvasesTruncated when more are returned", async () => {
    const raw = {
      shaders: [],
      programs: [],
      canvases: Array.from({ length: 33 }, (_, i) => ({
        selector: "canvas[" + i + "]",
        width: 10,
        height: 20,
      })),
      shadersTruncated: false,
      programsTruncated: false,
    };
    const h = makeCaptureHarness({ raw });
    const result = await captureWebglProgram("https://example.com", { loader: h.loader });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.canvases).toHaveLength(32);
    expect(result.canvasesTruncated).toBe(true);
  });

  it("skips the settle wait when settleMs is 0 and omits finalUrl when url() throws", async () => {
    const h = makeCaptureHarness({ urlThrows: true });
    const result = await captureWebglProgram("https://example.com", {
      loader: h.loader,
      settleMs: 0,
    });
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect("finalUrl" in result).toBe(false);
    expect(h.calls.some((c) => c.type === "waitForTimeout")).toBe(false);
  });

  it("still returns the result when browser.close throws", async () => {
    const h = makeCaptureHarness({ closeThrows: true });
    const result = await captureWebglProgram("https://example.com", { loader: h.loader });
    expect("error" in result).toBe(false);
    expect(h.calls.some((c) => c.type === "close")).toBe(true);
  });

  it("redacts URLs in results and errors and caps error length", async () => {
    const ok = makeCaptureHarness({
      finalUrl: "https://user:pass@example.com/landed?token=secret#frag",
    });
    const result = await captureWebglProgram(
      "https://user:pass@example.com/start?token=start#frag",
      { loader: ok.loader },
    );
    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.url).toBe("https://example.com/start");
    expect(result.finalUrl).toBe("https://example.com/landed");
    const json = JSON.stringify(result);
    for (const secret of ["user:pass", "token=", "#frag"]) {
      expect(json).not.toContain(secret);
    }

    const gotoFail = makeCaptureHarness({
      gotoThrows: new Error("goto https://user:pass@example.com/x?token=secret#frag failed"),
    });
    const r2 = await captureWebglProgram("https://example.com", { loader: gotoFail.loader });
    expect("error" in r2).toBe(true);
    if ("error" in r2) {
      expect(r2.error).toContain("https://example.com/x");
      expect(r2.error).not.toContain("user:pass");
      expect(r2.error).not.toContain("token=secret");
      expect(r2.error).not.toContain("#frag");
    }

    const longFail = makeCaptureHarness({
      launchThrows: new Error(
        "boom https://user:pass@example.com/y?token=secret " + "x".repeat(800),
      ),
    });
    const r3 = await captureWebglProgram("https://example.com", { loader: longFail.loader });
    expect("error" in r3).toBe(true);
    if ("error" in r3) {
      expect(r3.error.length).toBe(500);
      expect(r3.error).toContain("https://example.com/y");
      expect(r3.error).not.toContain("user:pass");
      expect(r3.error).not.toContain("token=secret");
    }

    const hugeUser = "https://" + "u:".repeat(5000) + "TOPSECRET@example.com/x?token=secret";
    const hugeFail = makeCaptureHarness({ launchThrows: new Error(`boom ${hugeUser}`) });
    const r4 = await captureWebglProgram("https://example.com", { loader: hugeFail.loader });
    expect("error" in r4).toBe(true);
    if ("error" in r4) {
      expect(r4.error.length).toBeLessThanOrEqual(500);
      expect(r4.error).not.toContain("TOPSECRET");
      expect(r4.error).not.toContain("token=secret");
      expect(r4.error).toContain("https://example.com/x");
    }
    const hugeFinal = makeCaptureHarness({ finalUrl: hugeUser });
    const r5 = await captureWebglProgram("https://example.com", { loader: hugeFinal.loader });
    expect("error" in r5).toBe(false);
    if (!("error" in r5)) {
      expect(r5.finalUrl).not.toContain("TOPSECRET");
      expect(r5.finalUrl).not.toContain("token=secret");
      expect(r5.finalUrl).toContain("https://example.com/x");
    }
  });

  it("returns { error } and closes on loader, launch, goto, and evaluate failures", async () => {
    const loaderFail = makeCaptureHarness({ loaderThrows: true });
    expect(
      await captureWebglProgram("https://example.com", { loader: loaderFail.loader }),
    ).toEqual({ error: "loader boom" });
    expect(loaderFail.calls.some((c) => c.type === "close")).toBe(false);

    const launchFail = makeCaptureHarness({ launchThrows: true });
    expect(
      await captureWebglProgram("https://example.com", { loader: launchFail.loader }),
    ).toEqual({ error: "launch boom" });
    expect(launchFail.calls.some((c) => c.type === "close")).toBe(false);

    const gotoFail = makeCaptureHarness({ gotoThrows: true });
    const gotoResult = await captureWebglProgram("https://example.com", {
      loader: gotoFail.loader,
    });
    expect("error" in gotoResult).toBe(true);
    if ("error" in gotoResult) expect(gotoResult.error).toContain("goto failed");
    expect(gotoFail.calls.some((c) => c.type === "close")).toBe(true);

    const evalFail = makeCaptureHarness({ evaluateThrows: true });
    const evalResult = await captureWebglProgram("https://example.com", {
      loader: evalFail.loader,
    });
    expect("error" in evalResult).toBe(true);
    if ("error" in evalResult) expect(evalResult.error).toContain("evaluate failed");
    expect(evalFail.calls.some((c) => c.type === "close")).toBe(true);
  });

  it("returns CAPTURE_INSTALL_HINT for default-loader import/launch failures but preserves injected loader errors", async () => {
    vi.resetModules();
    vi.doMock("playwright", () => {
      throw new Error("Cannot find package 'playwright'");
    });
    try {
      const mod = await import("../src/webgl-program.js");
      expect(await mod.captureWebglProgram("https://example.com")).toEqual({
        error: CAPTURE_INSTALL_HINT,
      });
    } finally {
      vi.doUnmock("playwright");
      vi.resetModules();
    }

    vi.doMock("playwright", () => ({
      chromium: {
        launch: async () => {
          throw new Error("browser executable missing");
        },
      },
    }));
    try {
      const mod = await import("../src/webgl-program.js");
      expect(await mod.captureWebglProgram("https://example.com")).toEqual({
        error: CAPTURE_INSTALL_HINT,
      });
    } finally {
      vi.doUnmock("playwright");
      vi.resetModules();
    }

    const injectedLoader = await captureWebglProgram("https://example.com", {
      loader: async () => {
        throw new Error("injected loader boom");
      },
    });
    expect(injectedLoader).toEqual({ error: "injected loader boom" });
    const injectedLaunch = await captureWebglProgram("https://example.com", {
      loader: async () => ({
        chromium: {
          launch: async () => {
            throw new Error("injected launch boom");
          },
        },
      }),
    });
    expect(injectedLaunch).toEqual({ error: "injected launch boom" });
  });
});
