import { CAPTURE_INSTALL_HINT } from "./capture.js";
import { redactUrl, redactUrlsInText } from "./public-net.js";
import { installSnippetShims, type WaitStrategy } from "./structure.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

export interface WebglProgramOptions {
  viewport?: ViewportName;
  waitStrategy?: WaitStrategy | "domcontentloaded";
  timeoutMs?: number;
  loader?: () => Promise<any>;
  proxyServer?: string;
  settleMs?: number;
  maxShaders?: number;
  maxPrograms?: number;
  maxSourceChars?: number;
}

export interface CapturedShader {
  type: "vertex" | "fragment" | "unknown";
  source: string;
  length: number;
  truncated: boolean;
}

export interface CapturedProgram {
  id: number;
  /** Indices into WebglProgramResult.shaders. */
  shaders: number[];
  uniforms: Array<{ name: string; type?: string; value?: string }>;
  linked: boolean;
  used: boolean;
}

export interface WebglProgramResult {
  url: string;
  finalUrl?: string;
  shaders: CapturedShader[];
  programs: CapturedProgram[];
  /**
   * Canvas enumeration labels in document order (`tag#id.class[index]`, with
   * id/class CSS-escaped), not guaranteed unique CSS selectors; the bracketed
   * index is the canvas's position in document.querySelectorAll("canvas").
   */
  canvases: Array<{ selector: string; width: number; height: number }>;
  /** True when the shader list exceeded maxShaders or any shader source was cut. */
  shadersTruncated: boolean;
  programsTruncated: boolean;
  /** True when the page had more than 32 canvases. */
  canvasesTruncated: boolean;
}

const DEFAULT_MAX_SHADERS = 64;
const DEFAULT_MAX_PROGRAMS = 32;
const DEFAULT_MAX_SOURCE_CHARS = 20_000;
const HARD_MAX_SHADERS = 512;
const HARD_MAX_PROGRAMS = 256;
const HARD_MAX_SOURCE_CHARS = 200_000;
const DEFAULT_SETTLE_MS = 2_000;
const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_UNIFORMS_PER_PROGRAM = 64;
const MAX_CANVASES = 32;

// Runs IN THE PAGE via page.addInitScript before any page script executes. It
// wraps the WebGL1/WebGL2 prototype methods, records bounded deduped shader
// sources and program/uniform metadata behind globalThis.__awwwardsWebglCapture,
// and exposes snapshot(). Plain function expression (no arrows, browser globals
// via globalThis) so it serializes cleanly; every wrapper preserves the original
// return value and swallows its own recording errors.
export const WEBGL_HOOK_SNIPPET = function (config: {
  maxShaders?: number;
  maxPrograms?: number;
  maxSourceChars?: number;
}): void {
  const g = globalThis as any;
  try {
    if (g.__awwwardsWebglCapture && typeof g.__awwwardsWebglCapture.snapshot === "function") {
      return;
    }
    function intCap(value: any, fallback: number, max: number): number {
      const n = Number(value);
      if (!isFinite(n) || n < 1) return fallback;
      return Math.min(Math.floor(n), max);
    }
    const maxShaders = intCap(config && config.maxShaders, 64, 512);
    const maxPrograms = intCap(config && config.maxPrograms, 32, 256);
    const maxSourceChars = intCap(config && config.maxSourceChars, 20000, 200000);
    const VERTEX_SHADER = 0x8b31;
    const FRAGMENT_SHADER = 0x8b30;
    const SHADER_TYPE = 0x8b4f;
    const LINK_STATUS = 0x8b82;
    const ACTIVE_UNIFORMS = 0x8b86;
    const MAX_UNIFORMS = 64;
    const MAX_UNIFORM_NAME = 200;
    const MAX_UNIFORM_VALUE = 200;
    const TYPE_NAMES: any = {
      0x1404: "INT",
      0x1405: "UNSIGNED_INT",
      0x1406: "FLOAT",
      0x8b50: "FLOAT_VEC2",
      0x8b51: "FLOAT_VEC3",
      0x8b52: "FLOAT_VEC4",
      0x8b53: "INT_VEC2",
      0x8b54: "INT_VEC3",
      0x8b55: "INT_VEC4",
      0x8b56: "BOOL",
      0x8b57: "BOOL_VEC2",
      0x8b58: "BOOL_VEC3",
      0x8b59: "BOOL_VEC4",
      0x8b5a: "FLOAT_MAT2",
      0x8b5b: "FLOAT_MAT3",
      0x8b5c: "FLOAT_MAT4",
      0x8b5e: "SAMPLER_2D",
      0x8b5f: "SAMPLER_3D",
      0x8b60: "SAMPLER_CUBE",
      0x8b62: "SAMPLER_2D_SHADOW",
      0x8b65: "FLOAT_MAT2x3",
      0x8b66: "FLOAT_MAT2x4",
      0x8b67: "FLOAT_MAT3x2",
      0x8b68: "FLOAT_MAT3x4",
      0x8b69: "FLOAT_MAT4x2",
      0x8b6a: "FLOAT_MAT4x3",
      0x8dc1: "SAMPLER_2D_ARRAY",
      0x8dc4: "SAMPLER_2D_ARRAY_SHADOW",
      0x8dc5: "SAMPLER_CUBE_SHADOW",
      0x8dc6: "UNSIGNED_INT_VEC2",
      0x8dc7: "UNSIGNED_INT_VEC3",
      0x8dc8: "UNSIGNED_INT_VEC4",
      0x8dca: "INT_SAMPLER_2D",
      0x8dcb: "INT_SAMPLER_3D",
      0x8dcc: "INT_SAMPLER_CUBE",
      0x8dcf: "INT_SAMPLER_2D_ARRAY",
      0x8dd2: "UNSIGNED_INT_SAMPLER_2D",
      0x8dd3: "UNSIGNED_INT_SAMPLER_3D",
      0x8dd4: "UNSIGNED_INT_SAMPLER_CUBE",
      0x8dd7: "UNSIGNED_INT_SAMPLER_2D_ARRAY",
    };

    const shaderRecords: any[] = [];
    const shaderKeys: any = new Map();
    const shaderMap = new WeakMap<object, any>();
    const programList: any[] = [];
    const programMap = new WeakMap<object, any>();
    const hookedProtos: any[] = [];
    const maxTotalSourceChars = maxShaders * maxSourceChars;
    let totalStoredChars = 0;
    let nextProgramId = 1;
    let shadersTruncated = false;
    let programsTruncated = false;

    function classifyShader(type: any): string {
      if (type === VERTEX_SHADER) return "vertex";
      if (type === FRAGMENT_SHADER) return "fragment";
      return "unknown";
    }

    function uniformTypeName(type: any): string | undefined {
      if (typeof type !== "number" || !isFinite(type)) return undefined;
      if (Object.prototype.hasOwnProperty.call(TYPE_NAMES, type)) return TYPE_NAMES[type];
      return "0x" + type.toString(16);
    }

    function formatNumber(value: any): string {
      if (typeof value !== "number" || !isFinite(value)) return String(value);
      if (Math.floor(value) === value) return String(value);
      return String(Math.round(value * 1000) / 1000);
    }

    function formatUniformValue(value: any): string | undefined {
      if (value === null || value === undefined) return undefined;
      try {
        if (typeof value === "number") return formatNumber(value).slice(0, MAX_UNIFORM_VALUE);
        if (typeof value === "boolean" || typeof value === "string") {
          return String(value).slice(0, MAX_UNIFORM_VALUE);
        }
        const len = typeof value.length === "number" ? Math.min(Number(value.length) || 0, 16) : 0;
        if (len > 0) {
          const parts: string[] = [];
          for (let i = 0; i < len; i++) {
            const item = value[i];
            parts.push(typeof item === "number" ? formatNumber(item) : String(item));
          }
          return parts.join(", ").slice(0, MAX_UNIFORM_VALUE);
        }
        return undefined;
      } catch {
        return undefined;
      }
    }

    function hashSourceKey(text: string): string {
      let h1 = 0x811c9dc5;
      let h2 = (0x9e3779b9 ^ text.length) >>> 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ c, 0x85ebca6b);
      }
      h1 = h1 >>> 0;
      h2 = h2 >>> 0;
      return text.length + ":" + h1.toString(16) + ":" + h2.toString(16);
    }

    function shaderKey(type: string, contentKey: string): string {
      return type + "\n" + contentKey;
    }

    function removeShaderRecord(record: any): void {
      if (!record || record.removed) return;
      const idx = shaderRecords.indexOf(record);
      if (idx !== -1) shaderRecords.splice(idx, 1);
      if (shaderKeys.get(record.key) === record) shaderKeys.delete(record.key);
      totalStoredChars -= record.source.length;
      if (totalStoredChars < 0) totalStoredChars = 0;
      record.removed = true;
      record.refs = 0;
    }

    function releaseShaderRecord(record: any): void {
      if (!record) return;
      record.refs--;
      if (record.refs <= 0) removeShaderRecord(record);
    }

    function ensureShader(shader: any): any {
      if (!shader || (typeof shader !== "object" && typeof shader !== "function")) return null;
      let info = shaderMap.get(shader);
      if (!info) {
        // Every shader object gets a WeakMap entry without retaining the shader;
        // unique source records are stored separately so duplicates do not
        // consume the shader cap.
        info = { type: "unknown", record: null, dropped: false };
        shaderMap.set(shader, info);
      }
      return info;
    }

    function setShaderType(info: any, kind: string): void {
      if (!info || kind === "unknown" || info.type === kind) return;
      const oldType = info.type;
      info.type = kind;
      const record = info.record;
      if (!record || record.removed || record.type !== oldType) return;
      const newKey = shaderKey(kind, record.contentKey);
      const existing = shaderKeys.get(newKey);
      if (record.refs <= 1) {
        if (existing && existing !== record) {
          releaseShaderRecord(record);
          existing.refs++;
          info.record = existing;
          return;
        }
        if (shaderKeys.get(record.key) === record) shaderKeys.delete(record.key);
        record.type = kind;
        record.key = newKey;
        shaderKeys.set(newKey, record);
        return;
      }
      // Shared record: split this shader out instead of retyping the others.
      record.refs--;
      if (existing) {
        existing.refs++;
        info.record = existing;
        return;
      }
      if (
        shaderRecords.length >= maxShaders ||
        totalStoredChars + record.source.length > maxTotalSourceChars
      ) {
        shadersTruncated = true;
        info.record = null;
        info.dropped = true;
        return;
      }
      const created = {
        type: kind,
        source: record.source,
        length: record.length,
        truncated: !!record.truncated,
        contentKey: record.contentKey,
        key: newKey,
        refs: 1,
        removed: false,
      };
      shaderRecords.push(created);
      shaderKeys.set(newKey, created);
      totalStoredChars += record.source.length;
      info.record = created;
      info.dropped = false;
    }

    function recordShaderSource(info: any, source: any): void {
      if (!info) return;
      let text = "";
      try {
        text = typeof source === "string" ? source : String(source);
      } catch {
        return;
      }
      const fullLength = text.length;
      const contentKey = hashSourceKey(text);
      const key = shaderKey(info.type, contentKey);
      const existing = shaderKeys.get(key);
      if (existing && !existing.removed) {
        const old = info.record;
        if (old !== existing) {
          if (old) releaseShaderRecord(old);
          existing.refs++;
          info.record = existing;
        }
        info.dropped = false;
        return;
      }
      const old = info.record;
      if (old) {
        if (old.refs <= 1 && old.type === info.type) {
          // Re-sourcing a shader it solely owns replaces its record in place.
          removeShaderRecord(old);
        } else {
          releaseShaderRecord(old);
        }
        info.record = null;
      }
      if (shaderRecords.length >= maxShaders) {
        shadersTruncated = true;
        info.dropped = true;
        return;
      }
      let stored = text;
      let truncated = false;
      if (stored.length > maxSourceChars) {
        stored = stored.slice(0, maxSourceChars);
        truncated = true;
      }
      const remainingChars = maxTotalSourceChars - totalStoredChars;
      if (remainingChars <= 0) {
        shadersTruncated = true;
        info.dropped = true;
        return;
      }
      if (stored.length > remainingChars) {
        stored = stored.slice(0, remainingChars);
        truncated = true;
      }
      const record = {
        type: info.type,
        source: stored,
        length: fullLength,
        truncated: truncated,
        contentKey: contentKey,
        key: key,
        refs: 1,
        removed: false,
      };
      shaderRecords.push(record);
      shaderKeys.set(key, record);
      totalStoredChars += stored.length;
      info.record = record;
      info.dropped = false;
    }

    function ensureProgram(program: any, gl: any, raw: any): any {
      if (!program || (typeof program !== "object" && typeof program !== "function")) return null;
      if (programMap.has(program)) return programMap.get(program);
      if (programList.length >= maxPrograms) {
        programsTruncated = true;
        programMap.set(program, null);
        return null;
      }
      const info = {
        id: nextProgramId++,
        gl: gl,
        raw: raw,
        program: program,
        shaderInfos: [] as any[],
        linkedRecords: null as any,
        uniforms: [] as any[],
        linked: false,
        linkedKnown: false,
        used: false,
      };
      programList.push(info);
      programMap.set(program, info);
      return info;
    }

    function retainLinkedRecords(info: any): void {
      const previous: any[] = info.linkedRecords || [];
      const next: any[] = [];
      for (let i = 0; i < info.shaderInfos.length; i++) {
        const sInfo = info.shaderInfos[i];
        const rec = sInfo && !sInfo.dropped ? sInfo.record : null;
        if (!rec || rec.removed || next.indexOf(rec) !== -1) continue;
        rec.refs++;
        next.push(rec);
      }
      info.linkedRecords = next;
      for (let i = 0; i < previous.length; i++) {
        if (previous[i]) releaseShaderRecord(previous[i]);
      }
    }

    function captureUniforms(info: any): void {
      try {
        if (!info || !info.linked || !info.gl || !info.program || !info.raw) return;
        const gl = info.gl;
        const raw = info.raw;
        if (typeof raw.getProgramParameter !== "function") return;
        if (typeof raw.getActiveUniform !== "function") return;
        const count = raw.getProgramParameter.call(gl, info.program, ACTIVE_UNIFORMS);
        const n =
          typeof count === "number" && isFinite(count)
            ? Math.min(Math.max(0, Math.floor(count)), MAX_UNIFORMS)
            : 0;
        if (n <= 0) {
          info.uniforms = [];
          return;
        }
        const out: any[] = [];
        for (let i = 0; i < n; i++) {
          try {
            const active = raw.getActiveUniform.call(gl, info.program, i);
            if (!active || typeof active !== "object") continue;
            const name = typeof active.name === "string" ? active.name.slice(0, MAX_UNIFORM_NAME) : "";
            if (!name) continue;
            const entry: any = { name: name };
            const typeName = uniformTypeName(active.type);
            if (typeName) entry.type = typeName;
            try {
              if (
                typeof raw.getUniformLocation === "function" &&
                typeof raw.getUniform === "function"
              ) {
                const loc = raw.getUniformLocation.call(gl, info.program, name);
                if (loc !== null && loc !== undefined) {
                  const formatted = formatUniformValue(raw.getUniform.call(gl, info.program, loc));
                  if (formatted !== undefined) entry.value = formatted;
                }
              }
            } catch {
              /* uniform value is best-effort */
            }
            out.push(entry);
          } catch {
            /* one hostile uniform must not end the scan */
          }
        }
        info.uniforms = out;
      } catch {
        /* uniform metadata is best-effort */
      }
    }

    function hookProto(proto: any): void {
      if (!proto || (typeof proto !== "object" && typeof proto !== "function")) return;
      if (hookedProtos.indexOf(proto) !== -1) return;
      hookedProtos.push(proto);
      const raw: any = {};
      const names = [
        "shaderSource",
        "createShader",
        "getShaderParameter",
        "attachShader",
        "detachShader",
        "linkProgram",
        "useProgram",
        "getProgramParameter",
        "getActiveUniform",
        "getUniformLocation",
        "getUniform",
      ];
      for (let i = 0; i < names.length; i++) {
        try {
          if (typeof proto[names[i]] === "function") raw[names[i]] = proto[names[i]];
        } catch {}
      }
      function wrap(name: string, make: (orig: any) => any): void {
        const orig = raw[name];
        if (typeof orig !== "function") return;
        try {
          proto[name] = make(orig);
        } catch {}
      }

      wrap("createShader", function (orig: any) {
        return function (this: any, type: any) {
          const result = orig.apply(this, arguments);
          try {
            const info = ensureShader(result);
            if (info) {
              const kind = classifyShader(type);
              if (kind !== "unknown") setShaderType(info, kind);
            }
          } catch {}
          return result;
        };
      });

      wrap("shaderSource", function (orig: any) {
        return function (this: any, shader: any, source: any) {
          const result = orig.apply(this, arguments);
          try {
            const info = ensureShader(shader);
            if (info) recordShaderSource(info, source);
          } catch {}
          return result;
        };
      });

      wrap("getShaderParameter", function (orig: any) {
        return function (this: any, shader: any, pname: any) {
          const result = orig.apply(this, arguments);
          try {
            const ctxType = this && typeof this.SHADER_TYPE === "number" ? this.SHADER_TYPE : SHADER_TYPE;
            if (pname === SHADER_TYPE || pname === ctxType) {
              const info = ensureShader(shader);
              const kind = classifyShader(result);
              if (info && kind !== "unknown") setShaderType(info, kind);
            }
          } catch {}
          return result;
        };
      });

      wrap("attachShader", function (orig: any) {
        return function (this: any, program: any, shader: any) {
          const result = orig.apply(this, arguments);
          try {
            const pInfo = ensureProgram(program, this, raw);
            const sInfo = ensureShader(shader);
            if (
              pInfo &&
              sInfo &&
              !sInfo.dropped &&
              pInfo.shaderInfos.indexOf(sInfo) === -1
            ) {
              if (pInfo.shaderInfos.length >= maxShaders) {
                shadersTruncated = true;
              } else {
                pInfo.shaderInfos.push(sInfo);
              }
            }
          } catch {}
          return result;
        };
      });

      wrap("detachShader", function (orig: any) {
        return function (this: any, program: any, shader: any) {
          const result = orig.apply(this, arguments);
          try {
            const pInfo =
              program && (typeof program === "object" || typeof program === "function")
                ? programMap.get(program)
                : null;
            const sInfo =
              shader && (typeof shader === "object" || typeof shader === "function")
                ? shaderMap.get(shader)
                : null;
            if (pInfo && sInfo) {
              let idx = pInfo.shaderInfos.indexOf(sInfo);
              while (idx !== -1) {
                pInfo.shaderInfos.splice(idx, 1);
                idx = pInfo.shaderInfos.indexOf(sInfo);
              }
            }
          } catch {}
          return result;
        };
      });

      wrap("linkProgram", function (orig: any) {
        return function (this: any, program: any) {
          const result = orig.apply(this, arguments);
          try {
            const info = ensureProgram(program, this, raw);
            if (info) {
              // Link status is resolved lazily (page query or snapshot) so the
              // hot path never issues an extra GL query.
              info.linked = false;
              info.linkedKnown = false;
              retainLinkedRecords(info);
            }
          } catch {}
          return result;
        };
      });

      wrap("useProgram", function (orig: any) {
        return function (this: any, program: any) {
          const result = orig.apply(this, arguments);
          try {
            if (program) {
              const info = ensureProgram(program, this, raw);
              if (info) info.used = true;
            }
          } catch {}
          return result;
        };
      });

      wrap("getProgramParameter", function (orig: any) {
        return function (this: any, program: any, pname: any) {
          const result = orig.apply(this, arguments);
          try {
            if (program && pname === LINK_STATUS) {
              const info = ensureProgram(program, this, raw);
              if (info) {
                info.linked = !!result;
                info.linkedKnown = true;
              }
            }
          } catch {}
          return result;
        };
      });

    }

    try {
      if (g.WebGLRenderingContext) hookProto(g.WebGLRenderingContext.prototype);
    } catch {}
    try {
      if (g.WebGL2RenderingContext) hookProto(g.WebGL2RenderingContext.prototype);
    } catch {}

    g.__awwwardsWebglCapture = {
      snapshot: function () {
        // Resolve link status with saved raw methods only for programs the page
        // never asked about, then sample uniforms lazily once per snapshot.
        try {
          for (let i = 0; i < programList.length; i++) {
            const info = programList[i];
            if (!info || info.linkedKnown || !info.raw) continue;
            if (typeof info.raw.getProgramParameter !== "function") continue;
            try {
              info.linked = !!info.raw.getProgramParameter.call(
                info.gl,
                info.program,
                LINK_STATUS,
              );
            } catch {
              info.linked = false;
            }
            info.linkedKnown = true;
          }
        } catch {}
        try {
          for (let i = 0; i < programList.length; i++) {
            const info = programList[i];
            if (info && info.linked) captureUniforms(info);
          }
        } catch {}
        const shaders: any[] = [];
        let anySourceTruncated = false;
        for (let i = 0; i < shaderRecords.length; i++) {
          const rec = shaderRecords[i];
          rec.snapIndex = i;
          if (rec.truncated) anySourceTruncated = true;
          shaders.push({
            type: rec.type,
            source: rec.source,
            length: rec.length,
            truncated: !!rec.truncated,
          });
        }
        const programs: any[] = [];
        for (let i = 0; i < programList.length; i++) {
          const info = programList[i];
          if (!info) continue;
          const shaderIndices: number[] = [];
          // Linked programs resolve against the records retained at link time,
          // not later shaderSource/attach/detach mutations.
          const records = info.linkedRecords;
          const recordCount = records ? records.length : info.shaderInfos.length;
          for (let j = 0; j < recordCount; j++) {
            const rec = records
              ? records[j]
              : info.shaderInfos[j] && info.shaderInfos[j].record;
            if (!rec) continue;
            const idx = rec.snapIndex;
            if (
              typeof idx === "number" &&
              idx >= 0 &&
              idx < shaderRecords.length &&
              shaderRecords[idx] === rec &&
              shaderIndices.indexOf(idx) === -1
            ) {
              shaderIndices.push(idx);
            }
          }
          const uniforms: any[] = [];
          for (let j = 0; j < info.uniforms.length; j++) {
            const u = info.uniforms[j];
            if (!u) continue;
            const copy: any = { name: u.name };
            if (u.type !== undefined) copy.type = u.type;
            if (u.value !== undefined) copy.value = u.value;
            uniforms.push(copy);
          }
          programs.push({
            id: info.id,
            shaders: shaderIndices,
            uniforms: uniforms,
            linked: !!info.linked,
            used: !!info.used,
          });
        }
        return {
          shaders: shaders,
          programs: programs,
          shadersTruncated: !!shadersTruncated || anySourceTruncated,
          programsTruncated: !!programsTruncated,
        };
      },
    };
  } catch {
    /* a hostile global must not break page scripts */
  }
};

// Runs IN THE PAGE via page.evaluate after the page settles. Reads the capture
// global's plain snapshot and enumerates canvases with tag#id.class[index]
// enumeration labels (not guaranteed unique CSS selectors). Missing capture
// state degrades to empty lists, never an error.
export const WEBGL_COLLECT_SNIPPET = function (): {
  shaders: CapturedShader[];
  programs: CapturedProgram[];
  canvases: Array<{ selector: string; width: number; height: number }>;
  shadersTruncated: boolean;
  programsTruncated: boolean;
  canvasesTruncated: boolean;
} {
  const g = globalThis as any;
  const out: any = {
    shaders: [],
    programs: [],
    canvases: [],
    shadersTruncated: false,
    programsTruncated: false,
    canvasesTruncated: false,
  };
  function cssEscape(value: any): string {
    try {
      const css = g.CSS;
      if (css && typeof css.escape === "function") return String(css.escape(String(value)));
    } catch {}
    return String(value).replace(/[^A-Za-z0-9_\u00A0-\uFFFF-]/g, "\\$&");
  }
  try {
    const capture = g.__awwwardsWebglCapture;
    if (capture && typeof capture.snapshot === "function") {
      const snap = capture.snapshot();
      if (snap && typeof snap === "object") {
        if (Array.isArray(snap.shaders)) out.shaders = snap.shaders.slice(0, 512);
        if (Array.isArray(snap.programs)) out.programs = snap.programs.slice(0, 256);
        out.shadersTruncated = !!snap.shadersTruncated;
        out.programsTruncated = !!snap.programsTruncated;
      }
    }
  } catch {}
  try {
    const doc = g.document;
    const list = doc && typeof doc.querySelectorAll === "function" ? doc.querySelectorAll("canvas") : [];
    const total = Number(list && list.length) || 0;
    if (total > 32) out.canvasesTruncated = true;
    for (let i = 0; i < total && out.canvases.length < 32; i++) {
      try {
        const canvas = list[i];
        if (!canvas) continue;
        const tag = String(canvas.tagName || "canvas").toLowerCase();
        const id = canvas.id ? "#" + cssEscape(canvas.id) : "";
        let cls = "";
        try {
          if (canvas.classList && canvas.classList.length) {
            cls = "." + cssEscape(canvas.classList[0]);
          }
        } catch {}
        const selector = (tag + id + cls + "[" + i + "]").slice(0, 200);
        const w = Number(canvas.width);
        const h = Number(canvas.height);
        out.canvases.push({
          selector: selector,
          width: isFinite(w) && w > 0 ? Math.floor(w) : 0,
          height: isFinite(h) && h > 0 ? Math.floor(h) : 0,
        });
      } catch {}
    }
  } catch {}
  return out;
};

function intOption(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

function normalizeCaps(opts?: WebglProgramOptions): {
  maxShaders: number;
  maxPrograms: number;
  maxSourceChars: number;
} {
  return {
    maxShaders: intOption(opts?.maxShaders, DEFAULT_MAX_SHADERS, HARD_MAX_SHADERS),
    maxPrograms: intOption(opts?.maxPrograms, DEFAULT_MAX_PROGRAMS, HARD_MAX_PROGRAMS),
    maxSourceChars: intOption(
      opts?.maxSourceChars,
      DEFAULT_MAX_SOURCE_CHARS,
      HARD_MAX_SOURCE_CHARS,
    ),
  };
}

function redactUrlField(value: unknown, max = 1000): string {
  return redactUrl(String(value ?? "").slice(0, 8000)).slice(0, max);
}

function redactError(err: unknown): string {
  let msg = "";
  try {
    msg = err instanceof Error ? err.message : String(err);
  } catch {
    msg = "Unknown error";
  }
  msg = redactUrlsInText(String(msg || "Unknown error").slice(0, 10_000)).slice(0, 500);
  return msg || "Unknown error";
}

function buildWebglResult(
  url: string,
  raw: any,
  caps: { maxShaders: number; maxPrograms: number; maxSourceChars: number },
  finalUrl?: string,
): WebglProgramResult {
  const rawShaders = Array.isArray(raw?.shaders) ? raw.shaders : [];
  let shadersTruncated = raw?.shadersTruncated === true || rawShaders.length > caps.maxShaders;
  const shaders: CapturedShader[] = [];
  for (let i = 0; i < rawShaders.length && shaders.length < caps.maxShaders; i++) {
    const item = rawShaders[i];
    if (!item || typeof item !== "object") continue;
    const rawType = item.type;
    const type: CapturedShader["type"] =
      rawType === "vertex" || rawType === "fragment" || rawType === "unknown"
        ? rawType
        : "unknown";
    let source = typeof item.source === "string" ? item.source : "";
    const declaredLength =
      typeof item.length === "number" && Number.isFinite(item.length) && item.length >= 0
        ? Math.trunc(item.length)
        : source.length;
    let truncated = item.truncated === true;
    if (source.length > caps.maxSourceChars) {
      source = source.slice(0, caps.maxSourceChars);
      truncated = true;
    }
    if (truncated) shadersTruncated = true;
    shaders.push({
      type,
      source,
      length: Math.max(declaredLength, source.length),
      truncated,
    });
  }

  const rawPrograms = Array.isArray(raw?.programs) ? raw.programs : [];
  let programsTruncated = raw?.programsTruncated === true || rawPrograms.length > caps.maxPrograms;
  const programs: CapturedProgram[] = [];
  for (let i = 0; i < rawPrograms.length && programs.length < caps.maxPrograms; i++) {
    const item = rawPrograms[i];
    if (!item || typeof item !== "object") continue;
    const rawId = item.id;
    const id =
      typeof rawId === "number" && Number.isFinite(rawId) ? Math.trunc(rawId) : programs.length + 1;
    const shaderRefs: number[] = [];
    if (Array.isArray(item.shaders)) {
      for (let j = 0; j < item.shaders.length && shaderRefs.length < caps.maxShaders; j++) {
        const ref = item.shaders[j];
        if (
          typeof ref === "number" &&
          Number.isInteger(ref) &&
          ref >= 0 &&
          ref < shaders.length &&
          shaderRefs.indexOf(ref) === -1
        ) {
          shaderRefs.push(ref);
        }
      }
    }
    const uniforms: CapturedProgram["uniforms"] = [];
    if (Array.isArray(item.uniforms)) {
      for (let j = 0; j < item.uniforms.length && uniforms.length < MAX_UNIFORMS_PER_PROGRAM; j++) {
        const u = item.uniforms[j];
        if (!u || typeof u !== "object" || typeof u.name !== "string" || !u.name) continue;
        const uniform: { name: string; type?: string; value?: string } = {
          name: u.name.slice(0, 256),
        };
        if (typeof u.type === "string") uniform.type = u.type.slice(0, 64);
        if (typeof u.value === "string") uniform.value = u.value.slice(0, 256);
        uniforms.push(uniform);
      }
    }
    programs.push({
      id,
      shaders: shaderRefs,
      uniforms,
      linked: item.linked === true,
      used: item.used === true,
    });
  }

  const rawCanvases = Array.isArray(raw?.canvases) ? raw.canvases : [];
  let canvasesTruncated = raw?.canvasesTruncated === true || rawCanvases.length > MAX_CANVASES;
  const canvases: WebglProgramResult["canvases"] = [];
  for (let i = 0; i < rawCanvases.length && canvases.length < MAX_CANVASES; i++) {
    const c = rawCanvases[i];
    if (!c || typeof c !== "object") continue;
    const selector =
      typeof c.selector === "string" && c.selector ? c.selector.slice(0, 200) : "canvas[" + i + "]";
    const width =
      typeof c.width === "number" && Number.isFinite(c.width) && c.width > 0
        ? Math.floor(c.width)
        : 0;
    const height =
      typeof c.height === "number" && Number.isFinite(c.height) && c.height > 0
        ? Math.floor(c.height)
        : 0;
    canvases.push({ selector, width, height });
  }

  const safeFinalUrl = finalUrl ? redactUrlField(finalUrl) : "";
  return {
    url: redactUrlField(url),
    ...(safeFinalUrl ? { finalUrl: safeFinalUrl } : {}),
    shaders,
    programs,
    canvases,
    shadersTruncated,
    programsTruncated,
    canvasesTruncated,
  };
}

export async function captureWebglProgram(
  url: string,
  opts?: WebglProgramOptions,
): Promise<WebglProgramResult | { error: string }> {
  const injectedLoader = typeof opts?.loader === "function";
  let chrome: any;
  let browser: any;
  try {
    const loader = opts?.loader ?? (() => import("playwright" as string));
    try {
      ({ chromium: chrome } = await loader());
    } catch (err) {
      if (!injectedLoader) return { error: CAPTURE_INSTALL_HINT };
      throw err;
    }
    if (!chrome || typeof chrome.launch !== "function") {
      if (!injectedLoader) return { error: CAPTURE_INSTALL_HINT };
      throw new Error("Playwright chromium launcher is unavailable");
    }
    try {
      browser = await chrome.launch({
        args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        ...(opts?.proxyServer
          ? { proxy: { server: opts.proxyServer, bypass: "<-loopback>" } }
          : {}),
      });
    } catch (err) {
      if (!injectedLoader) return { error: CAPTURE_INSTALL_HINT };
      throw err;
    }
    try {
      const { width, height, ...contextOpts } = resolveViewport(opts?.viewport ?? "desktop");
      const page = await browser.newPage({
        viewport: { width, height },
        ...contextOpts,
        serviceWorkers: "block",
      });
      const caps = normalizeCaps(opts);
      // Init scripts run before page scripts; install the tsx shim first so
      // nested named helpers in our snippets resolve in the page.
      await installSnippetShims(page);
      await page.addInitScript(WEBGL_HOOK_SNIPPET, caps);
      await page.goto(url, {
        waitUntil: opts?.waitStrategy ?? "load",
        timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      const settleMs = Math.min(
        Math.max(Number.isFinite(Number(opts?.settleMs)) ? Math.floor(Number(opts?.settleMs)) : DEFAULT_SETTLE_MS, 0),
        30_000,
      );
      if (settleMs > 0) await page.waitForTimeout(settleMs);
      const raw = await page.evaluate(WEBGL_COLLECT_SNIPPET);
      let finalUrl: string | undefined;
      try {
        if (typeof page.url === "function") {
          const landed = page.url();
          if (typeof landed === "string" && landed) finalUrl = landed;
        }
      } catch {}
      return buildWebglResult(url, raw, caps, finalUrl);
    } finally {
      try {
        await browser.close();
      } catch {
        /* keep the primary error */
      }
    }
  } catch (err) {
    return { error: redactError(err) };
  }
}
