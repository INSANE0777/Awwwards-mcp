import {
  MOTION_EVIDENCE_LIMITS,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
} from "./motion-evidence.js";
import { redactCssUrls, redactUrlsInText } from "./public-net.js";
import {
  attachCdpAnimations,
  type CdpAnimationSession,
} from "./motion-cdp.js";

export interface RawWaapiRecord {
  selector: string;
  tag: string;
  animationName: string | null;
  keyframes: { offset: number; easing: string | null; props: Record<string, string> }[];
  timing: {
    durationMs: number | null;
    delayMs: number | null;
    iterations: number | null;
    direction: string | null;
    fill: string | null;
    easing: string | null;
  };
  timeline: "document" | "scroll" | "view" | "unknown";
  timelineRange: {
    startOffset: string | null;
    endOffset: string | null;
    subjectSelector: string | null;
  } | null;
  pseudoElement: string | null;
  playState: string | null;
}

export interface RawGsapTrigger {
  selector: string;
  scrub: boolean;
  pin: boolean;
  startPx: number | null;
  endPx: number | null;
  pinSpacingPx: number | null;
  snap: { points: number[]; direction: string | null; delayMs: number | null } | null;
  timelineId: string | null;
  timelinePositionMs: number | null;
  childrenTimeBase?: "relative" | "absolute";
  children: {
    selector: string;
    targetSelectors?: string[];
    targetCount?: number;
    startTimeMs: number;
    durationMs: number | null;
    ease: string | null;
    staggerMs: number | null;
    props: string[];
  }[];
  vars: Record<string, string>;
}

export interface RawRuntimeCapture {
  waapi: RawWaapiRecord[];
  gsap: RawGsapTrigger[];
  io: { selector: string; threshold: number[]; rootMargin: string | null }[];
  mutations: { kind: string; selector: string; atMs: number }[];
  viewTransitions: { atMs: number; kind: string; selector: string | null }[];
  routeChanges: { atMs: number; from: string; to: string }[];
  renderers: {
    selector: string;
    renderer: "canvas-2d" | "webgl" | "lottie" | "rive" | "video" | "unknown";
    roi: { x: number; y: number; width: number; height: number };
  }[];
  opaque: { crossOriginIframes: number; workers: number; offscreenCanvases: number };
  truncated: boolean;
  limitations: string[];
}

export interface MotionRecorderSession {
  cdp: CdpAnimationSession | null;
  read(): Promise<RawRuntimeCapture>;
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

const RECORDER_MAX_WAAPI = 800;
const RECORDER_MAX_GSAP = 120;
const RECORDER_MAX_CHILDREN = 40;
const RECORDER_MAX_TARGET_SELECTORS = 40;
const RECORDER_MAX_CDP = 200;
const RECORDER_MAX_KEYFRAMES = MOTION_EVIDENCE_LIMITS.maxKeyframesPerChannel;
const RECORDER_MAX_PROPS = 24;
const RECORDER_MAX_SELECTOR = MOTION_EVIDENCE_LIMITS.maxSelectorChars;
const RECORDER_MAX_LABEL = MOTION_EVIDENCE_LIMITS.maxLabelChars;
const RECORDER_MAX_VALUE = 120;
const RECORDER_MAX_FREE_TEXT = MOTION_EVIDENCE_LIMITS.maxFreeTextChars;
const RECORDER_MAX_LIMITATIONS = MOTION_EVIDENCE_LIMITS.maxLimitations;

export const MOTION_RECORDER_INIT_SNIPPET = function motionRecorderInit(arg: {
  key: string;
  maxRecords: number;
  maxMutations?: number;
}): void {
  const g = globalThis as any;
  // tsx/esbuild keepNames can inject bare __name() calls into serialized
  // snippets; tsc/vitest builds do not, so only supply a CSP-safe no-op (Object)
  // when the current function source actually contains those calls.
  try {
    const source = String(motionRecorderInit);
    if (
      source.indexOf(String.fromCharCode(95, 95) + "name(") !== -1 &&
      typeof g.__name !== "function" &&
      typeof g.Object === "function"
    ) {
      Object.defineProperty(g, "__name", {
        value: g.Object,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {}
  const doc = g.document;
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  if (!key) return;
  try {
    if (g[key]) return;
  } catch {
    return;
  }
  const maxRecords = Math.max(
    1,
    Math.min(800, Math.floor(Number(arg && arg.maxRecords) || 800)),
  );
  const maxMutationsRaw = Math.floor(Number(arg && arg.maxMutations));
  const maxMutations = Math.max(
    1,
    Math.min(
      20_000,
      Number.isFinite(maxMutationsRaw) && maxMutationsRaw > 0 ? maxMutationsRaw : 200,
    ),
  );

  function scrubBareUrl(value: any): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "")
      .replace(/[\t\n\r]/g, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime
        .replace(/[\s\u0000-\u001f\u007f]/g, "")
        .replace(/[@:].*$/, "")
        .slice(0, 120);
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1].toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      if (
        /^[a-z][a-z0-9+.-]*:/i.test(body) &&
        !/^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body)
      ) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const schemeOnly = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i.exec(raw);
    if (schemeOnly) {
      const scheme = schemeOnly[1].toLowerCase();
      const networked =
        scheme === "http" ||
        scheme === "https" ||
        scheme === "ftp" ||
        scheme === "ws" ||
        scheme === "wss" ||
        scheme === "file";
      if (!networked) return scheme + ":";
      const prefix = scheme + ":";
      let rest = schemeOnly[2];
      if (rest.charAt(0) === "/" || rest.charAt(0) === "\\") {
        let slashEnd = 0;
        while (
          slashEnd < rest.length &&
          (rest.charAt(slashEnd) === "/" || rest.charAt(slashEnd) === "\\")
        ) {
          slashEnd++;
        }
        rest = "//" + rest.slice(slashEnd);
        rest = rest.replace(/^\/\/[^\s/]*@/, "//");
      } else {
        rest = rest.replace(/^[^/@\s]+@/, "");
      }
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBareUrl(raw);
  }
  function scrubOpaqueSchemeWhitespace(value: string): string {
    if (value.indexOf("\t") === -1 && value.indexOf("\n") === -1 && value.indexOf("\r") === -1) {
      return value;
    }
    const names = [
      "blob",
      "view-source",
      "filesystem",
      "javascript",
      "vbscript",
      "mailto",
      "tel",
      "urn",
    ];
    let out = value;
    for (let n = 0; n < names.length; n++) {
      const name = names[n];
      let pattern = "";
      for (let i = 0; i < name.length; i++) {
        if (i > 0) pattern += "[\\t\\n\\r]*";
        pattern += name.charAt(i);
      }
      try {
        out = out.replace(new RegExp(pattern + ":", "gi"), name + ":");
      } catch {}
    }
    return out;
  }
  function scrubSchemeSlashes(value: string): string {
    return value.replace(
      /\b([a-z][a-z0-9+.-]*):[\/\\]+/gi,
      function (_match: string, scheme: string): string {
        return String(scheme).toLowerCase() + "://";
      },
    );
  }
  function scrubBareUserInfo(value: string): string {
    return value.replace(
      /(^|[\s"'(\[{=,;])([^\s/@:()\[\]{}=,;'"]+:[^\s/@()\[\]{}=,;'"]*@)/g,
      function (_match: string, prefix: string): string {
        return prefix;
      },
    );
  }
  function scrubCssValue(value: any): string {
    let out = scrubBareUserInfo(
      scrubSchemeSlashes(scrubOpaqueSchemeWhitespace(String(value == null ? "" : value))),
    ).replace(
      /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
      function (
        match: string,
        doubleQuoted: string | undefined,
        singleQuoted: string | undefined,
        bare: string | undefined,
        closer: string | undefined,
      ): string {
        const inner =
          doubleQuoted !== undefined
            ? doubleQuoted
            : singleQuoted !== undefined
              ? singleQuoted
              : bare;
        const trimmed = String(inner == null ? "" : inner).trim();
        if (!trimmed || trimmed.charAt(0) === "#") return match;
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return "url(" + quote + scrubUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    out = out.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem|javascript|vbscript|mailto|tel|urn):|data:|\/\/)(?:[^\s"'`<>)]|[\t\n\r])*/gi,
      function (match: string): string {
        return scrubUrlValue(match);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        out,
      )
    ) {
      out = out
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return out;
  }
  function scrubLabelValue(value: any, max: number): string {
    if (typeof value !== "string" && typeof value !== "number") return "";
    let out = scrubCssValue(String(value)).trim();
    out = out.replace(/\?[\s\S]*$/, "");
    let hashAt = out.indexOf("#");
    while (hashAt !== -1) {
      const prefix = out.slice(0, hashAt);
      if (
        hashAt > 0 &&
        (prefix.indexOf("/") !== -1 || out.indexOf("./") === 0 || out.indexOf("../") === 0)
      ) {
        out = prefix;
        break;
      }
      hashAt = out.indexOf("#", hashAt + 1);
    }
    return out.slice(0, max);
  }
  function scrubTextValue(value: any, max: number): string {
    return scrubCssValue(String(value == null ? "" : value)).trim().slice(0, max);
  }
  function nowMs(): number {
    try {
      const perf = g.performance;
      if (perf && typeof perf.now === "function") {
        const n = Number(perf.now());
        if (isFinite(n)) return Math.round(n * 100) / 100;
      }
    } catch {}
    return Date.now();
  }
  const MAX_SIBLING_STEPS = 4096;
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    let hasSiblingApi = false;
    try {
      hasSiblingApi =
        node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      let prev: any = null;
      try {
        prev = node.previousElementSibling;
      } catch {
        prev = null;
      }
      let steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        try {
          prev = prev.previousElementSibling;
        } catch {
          prev = null;
        }
        steps++;
      }
      if (!hasSibling) {
        let next: any = null;
        try {
          next = node.nextElementSibling;
        } catch {
          next = null;
        }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          try {
            next = next.nextElementSibling;
          } catch {
            next = null;
          }
          steps++;
        }
      }
    } else {
      let found = false;
      let sameBefore = 0;
      let steps = 0;
      try {
        const parent = node.parentElement;
        if (parent) {
          const kids = parent.children;
          const total = kids ? Number(kids.length) || 0 : 0;
          for (let i = 0; i < total; i++) {
            if (steps >= MAX_SIBLING_STEPS) return null;
            const kid = kids[i];
            if (kid === node) {
              found = true;
              index = sameBefore + 1;
              if (hasSibling) break;
            } else if (kid && String(kid.tagName || "") === tagName) {
              if (!found) {
                sameBefore++;
                index = sameBefore + 1;
                hasSibling = true;
              } else {
                hasSibling = true;
                break;
              }
            }
            steps++;
          }
          if (!found) return null;
        }
      } catch {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  function selPath(el: any, maxChars: number): string {
    const parts: string[] = [];
    let node = el;
    let depth = 0;
    while (node) {
      if (depth >= 64) return "";
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      const tag = String(node.tagName || "*").toLowerCase();
      parts.unshift(tag + suffix);
      node = node.parentElement;
      depth++;
    }
    const path = parts.join(">");
    return path.length > maxChars ? "" : path;
  }
  function addLimitation(target: any, message: string): void {
    try {
      if (!target || !Array.isArray(target.limitations)) return;
      const clean = scrubTextValue(message, 300);
      if (!clean || target.limitations.indexOf(clean) !== -1) return;
      if (target.limitations.length >= 30) {
        target.truncated = true;
        return;
      }
      target.limitations.push(clean);
    } catch {}
  }
  function markAllStates(message: string): void {
    forEachState(function (s) {
      try {
        s.truncated = true;
        addLimitation(s, message);
      } catch {}
    });
  }
  function pushBounded(
    target: any,
    field: string,
    max: number,
    item: any,
    label: string,
  ): boolean {
    try {
      const arr = target ? target[field] : null;
      if (!Array.isArray(arr)) return false;
      if (arr.length >= max) {
        target.truncated = true;
        addLimitation(target, label + " capped at " + max);
        return false;
      }
      arr.push(item);
      return true;
    } catch {
      return false;
    }
  }
  function currentHref(): string {
    try {
      const loc = g.location;
      return scrubCssValue(loc && loc.href ? String(loc.href) : "").slice(0, 200);
    } catch {
      return "";
    }
  }
  const restoreActions: Array<() => void> = [];

  const state: any = {
    maxRecords: maxRecords,
    maxMutations: maxMutations,
    invocations: [],
    io: [],
    mutations: [],
    viewTransitions: [],
    routeChanges: [],
    opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 },
    truncated: false,
    limitations: [],
    lastHref: currentHref(),
  };
  try {
    if (typeof g.WeakMap === "function") state.__animationMap = new g.WeakMap();
  } catch {}
  let stored = false;
  try {
    Object.defineProperty(g, key, {
      value: state,
      writable: false,
      configurable: true,
      enumerable: false,
    });
    stored = true;
  } catch {}
  if (!stored) {
    try {
      g[key] = state;
    } catch {}
  }
  let states: any = null;
  try {
    states = g.__aww_rec_states;
  } catch {
    states = null;
  }
  if (!Array.isArray(states)) {
    states = [];
    try {
      Object.defineProperty(g, "__aww_rec_states", {
        value: states,
        writable: false,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        g.__aww_rec_states = states;
      } catch {}
    }
  }
  try {
    if (states.indexOf(state) === -1 && states.length < 8) states.push(state);
  } catch {}
  function forEachState(fn: (s: any) => void): void {
    try {
      const list = g.__aww_rec_states;
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length && i < 8; i++) {
        try {
          if (list[i]) fn(list[i]);
        } catch {}
      }
    } catch {}
  }

  function parseIOOptions(options: any): any {
    let threshold = [0];
    let rootMargin: string | null = null;
    try {
      if (options && typeof options === "object") {
        const rawThreshold = options.threshold;
        if (typeof rawThreshold === "number" && isFinite(rawThreshold)) {
          threshold = [rawThreshold];
        } else if (Array.isArray(rawThreshold)) {
          const arr: number[] = [];
          for (let i = 0; i < rawThreshold.length && arr.length < 8; i++) {
            const v = Number(rawThreshold[i]);
            if (isFinite(v)) arr.push(v);
          }
          if (arr.length) threshold = arr;
        }
        if (options.rootMargin !== undefined && options.rootMargin !== null) {
          rootMargin = scrubCssValue(String(options.rootMargin)).slice(0, 120);
        }
      }
    } catch {}
    return { threshold: threshold, rootMargin: rootMargin };
  }

  function invocationKeyframesFromList(rawList: any[]): any[] {
    const kfs: any[] = [];
    let listLength = 0;
    try {
      listLength = Math.max(0, Math.floor(Number(rawList && rawList.length) || 0));
    } catch {
      listLength = 0;
    }
    if (listLength > 24) markAllStates("WAAPI keyframes capped at 24");
    const limit = Math.min(listLength, 24);
    for (let i = 0; i < limit; i++) {
      let kf: any = null;
      try {
        kf = rawList[i];
      } catch {
        kf = null;
      }
      if (!kf || typeof kf !== "object") continue;
      let offset: number | null =
        typeof kf.offset === "number" && isFinite(kf.offset) ? kf.offset : null;
      if (
        offset === null &&
        typeof kf.computedOffset === "number" &&
        isFinite(kf.computedOffset)
      ) {
        offset = kf.computedOffset;
      }
      if (offset === null) offset = listLength <= 1 ? 0 : i / (listLength - 1);
      offset = Math.max(0, Math.min(1, offset));
      let easing: string | null = null;
      try {
        if (typeof kf.easing === "string" && kf.easing) {
          easing = scrubCssValue(kf.easing).slice(0, 120);
        }
      } catch {}
      const props: Record<string, string> = {};
      let count = 0;
      let keys: string[] = [];
      try {
        keys = Object.keys(kf);
      } catch {
        keys = [];
      }
      let cappedProps = false;
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        if (key === "offset" || key === "easing" || key === "composite" || key === "computedOffset") {
          continue;
        }
        if (key.length > 80 || !/^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/.test(key)) continue;
        if (count >= 24) {
          cappedProps = true;
          break;
        }
        let val: any = null;
        try {
          val = kf[key];
        } catch {
          continue;
        }
        let text = "";
        if (typeof val === "string") text = val;
        else if (typeof val === "number" && isFinite(val)) text = String(val);
        else continue;
        props[key] = scrubCssValue(text).slice(0, 120);
        count++;
      }
      if (cappedProps) markAllStates("WAAPI keyframe properties capped at 24");
      kfs.push({
        offset: Math.round(offset * 10000) / 10000,
        easing: easing,
        props: props,
      });
    }
    return kfs;
  }

  function expandInputKeyframes(keyframesArg: any): any[] {
    if (Array.isArray(keyframesArg)) return keyframesArg;
    if (!keyframesArg || typeof keyframesArg !== "object") return [];
    let keys: string[] = [];
    try {
      keys = Object.keys(keyframesArg);
    } catch {
      keys = [];
    }
    let maxLen = 0;
    let hasArray = false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === "offset" || key === "easing" || key === "composite" || key === "computedOffset") {
        continue;
      }
      let val: any = null;
      try {
        val = keyframesArg[key];
      } catch {
        continue;
      }
      if (Array.isArray(val)) {
        hasArray = true;
        if (val.length > maxLen) maxLen = val.length;
      }
    }
    if (!hasArray || maxLen <= 0) return [keyframesArg];
    const frames: any[] = [];
    for (let i = 0; i < maxLen; i++) {
      const frame: any = { offset: maxLen <= 1 ? 0 : i / (maxLen - 1) };
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        if (key === "offset" || key === "easing" || key === "composite" || key === "computedOffset") {
          continue;
        }
        let val: any = null;
        try {
          val = keyframesArg[key];
        } catch {
          continue;
        }
        if (Array.isArray(val)) {
          if (val.length > 0) frame[key] = val[Math.min(i, val.length - 1)];
        } else if (typeof val === "string" || typeof val === "number") {
          frame[key] = val;
        }
      }
      frames.push(frame);
    }
    return frames;
  }

  function readEffectTimingInto(timing: any, effect: any): void {
    let rawT: any = null;
    let comp: any = null;
    try {
      if (effect && typeof effect.getTiming === "function") rawT = effect.getTiming();
    } catch {}
    try {
      if (effect && typeof effect.getComputedTiming === "function") comp = effect.getComputedTiming();
    } catch {}
    try {
      const compDur =
        comp && typeof comp.duration === "number" && isFinite(comp.duration)
          ? comp.duration
          : null;
      const rawDur =
        rawT && typeof rawT.duration === "number" && isFinite(rawT.duration) ? rawT.duration : null;
      const dur = compDur !== null ? compDur : rawDur;
      if (dur !== null) timing.durationMs = Math.max(0, dur);
    } catch {}
    try {
      const delay =
        rawT && typeof rawT.delay === "number" && isFinite(rawT.delay)
          ? rawT.delay
          : comp && typeof comp.delay === "number" && isFinite(comp.delay)
            ? comp.delay
            : null;
      if (delay !== null) timing.delayMs = Math.max(0, delay);
    } catch {}
    try {
      const iterations =
        rawT && typeof rawT.iterations === "number" && isFinite(rawT.iterations)
          ? rawT.iterations
          : comp && typeof comp.iterations === "number" && isFinite(comp.iterations)
            ? comp.iterations
            : null;
      if (iterations !== null) timing.iterations = Math.max(0, iterations);
    } catch {}
    try {
      const direction =
        rawT && typeof rawT.direction === "string" && rawT.direction
          ? rawT.direction
          : comp && typeof comp.direction === "string" && comp.direction
            ? comp.direction
            : "";
      if (direction) timing.direction = scrubCssValue(direction).slice(0, 40);
    } catch {}
    try {
      const fill =
        rawT && typeof rawT.fill === "string" && rawT.fill
          ? rawT.fill
          : comp && typeof comp.fill === "string" && comp.fill
            ? comp.fill
            : "";
      if (fill) timing.fill = scrubCssValue(fill).slice(0, 40);
    } catch {}
    try {
      const easing =
        rawT && typeof rawT.easing === "string" && rawT.easing
          ? rawT.easing
          : comp && typeof comp.easing === "string" && comp.easing
            ? comp.easing
            : "";
      if (easing) timing.easing = scrubCssValue(easing).slice(0, 120);
    } catch {}
  }

  function recordInvocation(
    el: any,
    animation: any,
    keyframesArg: any,
    optionsArg: any,
  ): void {
    const selector = selPath(el, 200);
    if (!selector) {
      markAllStates("WAAPI invocation selector exceeded bounds");
      return;
    }
    const tag = String((el && el.tagName) || "*").toLowerCase().slice(0, 40) || "element";
    let effect: any = null;
    try {
      effect = animation && animation.effect ? animation.effect : null;
    } catch {
      effect = null;
    }
    let effectKeyframes: any[] | null = null;
    if (effect && typeof effect.getKeyframes === "function") {
      try {
        const list = effect.getKeyframes();
        if (Array.isArray(list) && list.length > 0) effectKeyframes = list;
      } catch {}
    }
    const kfs = effectKeyframes
      ? invocationKeyframesFromList(effectKeyframes)
      : invocationKeyframesFromList(expandInputKeyframes(keyframesArg));
    let animationName: string | null = null;
    const timing: any = {
      durationMs: null,
      delayMs: null,
      iterations: null,
      direction: null,
      fill: null,
      easing: null,
    };
    if (typeof optionsArg === "number" && isFinite(optionsArg)) {
      timing.durationMs = Math.max(0, optionsArg);
    } else if (optionsArg && typeof optionsArg === "object") {
      try {
        if (typeof optionsArg.id === "string" && optionsArg.id) {
          animationName = scrubCssValue(optionsArg.id).slice(0, 120);
        }
        if (typeof optionsArg.duration === "number" && isFinite(optionsArg.duration)) {
          timing.durationMs = Math.max(0, optionsArg.duration);
        }
        if (typeof optionsArg.delay === "number" && isFinite(optionsArg.delay)) {
          timing.delayMs = Math.max(0, optionsArg.delay);
        }
        if (typeof optionsArg.iterations === "number" && isFinite(optionsArg.iterations)) {
          timing.iterations = Math.max(0, optionsArg.iterations);
        }
        if (typeof optionsArg.direction === "string") {
          timing.direction = scrubCssValue(optionsArg.direction).slice(0, 40);
        }
        if (typeof optionsArg.fill === "string") {
          timing.fill = scrubCssValue(optionsArg.fill).slice(0, 40);
        }
        if (typeof optionsArg.easing === "string") {
          timing.easing = scrubCssValue(optionsArg.easing).slice(0, 120);
        }
      } catch {}
    }
    readEffectTimingInto(timing, effect);
    let startTimeMs: number | null = null;
    try {
      if (animation && typeof animation.startTime === "number" && isFinite(animation.startTime)) {
        startTimeMs = Math.round(animation.startTime * 100) / 100;
      } else if (
        animation &&
        animation.timeline &&
        typeof animation.timeline.currentTime === "number" &&
        isFinite(animation.timeline.currentTime)
      ) {
        startTimeMs = Math.round(animation.timeline.currentTime * 100) / 100;
      }
    } catch {}
    if (startTimeMs === null) {
      try {
        startTimeMs = nowMs();
      } catch {}
    }
    const record = {
      selector: selector,
      tag: tag,
      animationName: animationName,
      keyframes: kfs,
      timing: timing,
      timeline: "document",
      timelineRange: null,
      pseudoElement: null,
      playState: null,
      __startTimeMs: startTimeMs,
    };
    forEachState(function (s) {
      const cap = Math.max(1, Math.min(800, Number(s.maxRecords) || 800));
      const pushed = pushBounded(s, "invocations", cap, record, "WAAPI invocation records");
      if (!pushed) return;
      try {
        if (animation && typeof animation === "object") {
          if (!s.__animationMap && typeof g.WeakMap === "function") {
            s.__animationMap = new g.WeakMap();
          }
          if (s.__animationMap && typeof s.__animationMap.set === "function") {
            s.__animationMap.set(animation, record);
          }
        }
      } catch {}
    });
  }

  function installAnimateHook(): void {
    const ElementCtor = g.Element;
    const proto = ElementCtor && ElementCtor.prototype;
    if (!proto || typeof proto.animate !== "function" || proto.__aww_rec_animate_wrapped) return;
    const origAnimate = proto.animate;
    const wrappedAnimate = function (this: any) {
      const result = origAnimate.apply(this, arguments);
      try {
        recordInvocation(this, result, arguments[0], arguments[1]);
      } catch {}
      return result;
    };
    try {
      Object.defineProperty(proto, "animate", {
        value: wrappedAnimate,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        proto.animate = wrappedAnimate;
      } catch {}
    }
    try {
      Object.defineProperty(proto, "__aww_rec_animate_wrapped", {
        value: true,
        configurable: true,
        enumerable: false,
      });
    } catch {}
    restoreActions.push(function () {
      try {
        if (proto.animate === wrappedAnimate) {
          try {
            Object.defineProperty(proto, "animate", {
              value: origAnimate,
              writable: true,
              configurable: true,
              enumerable: false,
            });
          } catch {
            try {
              proto.animate = origAnimate;
            } catch {}
          }
        }
      } catch {}
      try {
        delete proto.__aww_rec_animate_wrapped;
      } catch {}
    });
  }

  function installIOHook(): void {
    const OrigIO = g.IntersectionObserver;
    if (typeof OrigIO !== "function" || !OrigIO.prototype) return;
    const proto = OrigIO.prototype;
    if (proto.__aww_rec_io_wrapped) return;
    let map: any = null;
    try {
      if (typeof g.WeakMap === "function") map = new g.WeakMap();
    } catch {
      map = null;
    }
    const pairs: any[] = [];
    function save(inst: any, opts: any): void {
      try {
        if (map) {
          map.set(inst, opts);
          return;
        }
      } catch {}
      for (let i = 0; i < pairs.length; i++) {
        if (pairs[i].inst === inst) {
          pairs[i].opts = opts;
          return;
        }
      }
      if (pairs.length < 80) pairs.push({ inst: inst, opts: opts });
    }
    function load(inst: any): any {
      try {
        if (map) {
          const v = map.get(inst);
          if (v) return v;
        }
      } catch {}
      for (let i = 0; i < pairs.length; i++) {
        if (pairs[i].inst === inst) return pairs[i].opts;
      }
      return null;
    }
    function RecIO(this: any, callback: any, options?: any): any {
      const inst = arguments.length > 1 ? new OrigIO(callback, options) : new OrigIO(callback);
      try {
        save(inst, parseIOOptions(options));
      } catch {}
      return inst;
    }
    try {
      RecIO.prototype = proto;
    } catch {}
    try {
      if (Object.setPrototypeOf) Object.setPrototypeOf(RecIO, OrigIO);
    } catch {}
    const origObserve = proto.observe;
    let wrappedObserve: any = null;
    if (typeof origObserve === "function") {
      wrappedObserve = function (this: any, target: any) {
        try {
          const opts = load(this) || { threshold: [0], rootMargin: null };
          const selector = selPath(target, 200);
          if (selector) {
            forEachState(function (s) {
              pushBounded(
                s,
                "io",
                120,
                {
                  selector: selector,
                  threshold: Array.isArray(opts.threshold) ? opts.threshold.slice() : [0],
                  rootMargin: opts.rootMargin,
                },
                "IntersectionObserver records",
              );
            });
          } else if (target && target.nodeType === 1) {
            markAllStates("IntersectionObserver selector exceeded bounds");
          }
        } catch {}
        return origObserve.apply(this, arguments);
      };
      try {
        Object.defineProperty(proto, "observe", {
          value: wrappedObserve,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      } catch {
        try {
          proto.observe = wrappedObserve;
        } catch {}
      }
      try {
        Object.defineProperty(proto, "__aww_rec_io_wrapped", {
          value: true,
          configurable: true,
          enumerable: false,
        });
      } catch {}
    }
    try {
      g.IntersectionObserver = RecIO;
    } catch {}
    restoreActions.push(function () {
      try {
        if (g.IntersectionObserver === RecIO) g.IntersectionObserver = OrigIO;
      } catch {}
      try {
        if (origObserve && wrappedObserve && proto.observe === wrappedObserve) {
          try {
            Object.defineProperty(proto, "observe", {
              value: origObserve,
              writable: true,
              configurable: true,
              enumerable: false,
            });
          } catch {
            try {
              proto.observe = origObserve;
            } catch {}
          }
        }
      } catch {}
      try {
        delete proto.__aww_rec_io_wrapped;
      } catch {}
    });
  }

  function installWorkerHook(): void {
    const OrigWorker = g.Worker;
    if (typeof OrigWorker !== "function") return;
    const RecWorker = function (this: any) {
      try {
        forEachState(function (s) {
          if (s && s.opaque) {
            const n = Number(s.opaque.workers) || 0;
            s.opaque.workers = Math.min(9999, n + 1);
          }
        });
      } catch {}
      const args = Array.prototype.slice.call(arguments);
      if (g.Reflect && typeof g.Reflect.construct === "function") {
        return g.Reflect.construct(OrigWorker, args);
      }
      const bound = (Function.prototype.bind as any).apply(OrigWorker, [null].concat(args));
      return new bound();
    };
    try {
      RecWorker.prototype = OrigWorker.prototype;
    } catch {}
    try {
      if (Object.setPrototypeOf) Object.setPrototypeOf(RecWorker, OrigWorker);
    } catch {}
    try {
      g.Worker = RecWorker;
    } catch {}
    restoreActions.push(function () {
      try {
        if (g.Worker === RecWorker) g.Worker = OrigWorker;
      } catch {}
    });
  }

  function installOffscreenHook(): void {
    const Canvas = g.HTMLCanvasElement;
    const proto = Canvas && Canvas.prototype;
    if (
      !proto ||
      typeof proto.transferControlToOffscreen !== "function" ||
      proto.__aww_rec_offscreen_wrapped
    ) {
      return;
    }
    const orig = proto.transferControlToOffscreen;
    const wrapped = function (this: any) {
      const result = orig.apply(this, arguments);
      try {
        forEachState(function (s) {
          if (s && s.opaque) {
            const n = Number(s.opaque.offscreenCanvases) || 0;
            s.opaque.offscreenCanvases = Math.min(9999, n + 1);
          }
        });
      } catch {}
      return result;
    };
    try {
      Object.defineProperty(proto, "transferControlToOffscreen", {
        value: wrapped,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        proto.transferControlToOffscreen = wrapped;
      } catch {}
    }
    try {
      Object.defineProperty(proto, "__aww_rec_offscreen_wrapped", {
        value: true,
        configurable: true,
        enumerable: false,
      });
    } catch {}
    restoreActions.push(function () {
      try {
        if (proto.transferControlToOffscreen === wrapped) {
          try {
            Object.defineProperty(proto, "transferControlToOffscreen", {
              value: orig,
              writable: true,
              configurable: true,
              enumerable: false,
            });
          } catch {
            try {
              proto.transferControlToOffscreen = orig;
            } catch {}
          }
        }
      } catch {}
      try {
        delete proto.__aww_rec_offscreen_wrapped;
      } catch {}
    });
  }

  function installViewTransitionHook(): void {
    const d = g.document;
    if (!d || typeof d.startViewTransition !== "function" || d.__aww_rec_vt_wrapped) return;
    const hadOwn = Object.prototype.hasOwnProperty.call(d, "startViewTransition");
    const orig = d.startViewTransition;
    const wrapped = function (this: any) {
      try {
        forEachState(function (s) {
          pushBounded(
            s,
            "viewTransitions",
            40,
            { atMs: nowMs(), kind: "startViewTransition", selector: null },
            "view transition events",
          );
        });
      } catch {}
      return orig.apply(this, arguments);
    };
    try {
      Object.defineProperty(d, "startViewTransition", {
        value: wrapped,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        d.startViewTransition = wrapped;
      } catch {}
    }
    try {
      Object.defineProperty(d, "__aww_rec_vt_wrapped", {
        value: true,
        configurable: true,
        enumerable: false,
      });
    } catch {}
    restoreActions.push(function () {
      try {
        if (hadOwn) {
          if (d.startViewTransition === wrapped) {
            try {
              Object.defineProperty(d, "startViewTransition", {
                value: orig,
                writable: true,
                configurable: true,
                enumerable: false,
              });
            } catch {
              try {
                d.startViewTransition = orig;
              } catch {}
            }
          }
        } else {
          try {
            delete d.startViewTransition;
          } catch {}
        }
      } catch {}
      try {
        delete d.__aww_rec_vt_wrapped;
      } catch {}
    });
  }

  function pushRoute(s: any, from: string, to: string): void {
    pushBounded(
      s,
      "routeChanges",
      40,
      { atMs: nowMs(), from: from, to: to },
      "route change events",
    );
  }

  function installHistoryHooks(): void {
    const Hist = g.History;
    const proto = Hist && Hist.prototype;
    if (!proto) return;
    const methods = ["pushState", "replaceState"];
    for (let m = 0; m < methods.length; m++) {
      const name = methods[m];
      const orig = proto[name];
      if (typeof orig !== "function" || proto["__aww_rec_" + name + "_wrapped"]) continue;
      const wrapped = function (this: any) {
        let from = "";
        try {
          from = currentHref();
        } catch {}
        const result = orig.apply(this, arguments);
        try {
          const to = currentHref() || from;
          forEachState(function (s) {
            const prev = typeof s.lastHref === "string" && s.lastHref ? s.lastHref : from;
            pushRoute(s, prev, to);
            s.lastHref = to;
          });
        } catch {}
        return result;
      };
      try {
        Object.defineProperty(proto, name, {
          value: wrapped,
          writable: true,
          configurable: true,
          enumerable: false,
        });
      } catch {
        try {
          proto[name] = wrapped;
        } catch {}
      }
      try {
        Object.defineProperty(proto, "__aww_rec_" + name + "_wrapped", {
          value: true,
          configurable: true,
          enumerable: false,
        });
      } catch {}
      restoreActions.push(function () {
        try {
          if (proto[name] === wrapped) {
            try {
              Object.defineProperty(proto, name, {
                value: orig,
                writable: true,
                configurable: true,
                enumerable: false,
              });
            } catch {
              try {
                proto[name] = orig;
              } catch {}
            }
          }
        } catch {}
        try {
          delete proto["__aww_rec_" + name + "_wrapped"];
        } catch {}
      });
    }
    try {
      if (typeof g.addEventListener === "function") {
        const popHandler = function () {
          try {
            const to = currentHref();
            forEachState(function (s) {
              const from = typeof s.lastHref === "string" ? s.lastHref : "";
              pushRoute(s, from, to);
              s.lastHref = to;
            });
          } catch {}
        };
        g.addEventListener("popstate", popHandler);
        restoreActions.push(function () {
          try {
            if (typeof g.removeEventListener === "function") {
              g.removeEventListener("popstate", popHandler);
            }
          } catch {}
        });
      }
    } catch {}
  }

  function installNavigationHook(): void {
    try {
      const nav = g.navigation;
      if (!nav || typeof nav.addEventListener !== "function") return;
      const navHandler = function (ev: any) {
        try {
          const from = currentHref();
          let to = from;
          try {
            const dest = ev && ev.destination;
            if (dest && typeof dest.url === "string" && dest.url) {
              to = scrubCssValue(dest.url).slice(0, 200);
            }
          } catch {}
          forEachState(function (s) {
            const prev = typeof s.lastHref === "string" && s.lastHref ? s.lastHref : from;
            pushRoute(s, prev, to || from);
            s.lastHref = to || from;
          });
        } catch {}
      };
      nav.addEventListener("navigate", navHandler);
      restoreActions.push(function () {
        try {
          if (typeof nav.removeEventListener === "function") {
            nav.removeEventListener("navigate", navHandler);
          }
        } catch {}
      });
    } catch {}
  }

  function installMutationHook(): void {
    try {
      const MO = g.MutationObserver;
      const d = g.document;
      if (typeof MO !== "function" || !d) return;
      function processRecord(m: any): void {
        try {
          if (!m) return;
          const kind = String(m.type || "");
          if (kind !== "characterData" && kind !== "childList" && kind !== "attributes") return;
          let el: any = m.target || null;
          if (el && el.nodeType !== 1) el = el.parentElement || null;
          const selector = el ? selPath(el, 200) : "";
          if (!selector) {
            if (el) markAllStates("mutation selector exceeded bounds");
            return;
          }
          const atMs = nowMs();
          forEachState(function (s) {
            const cap =
              s && typeof s.maxMutations === "number" && s.maxMutations > 0
                ? Math.floor(s.maxMutations)
                : 200;
            pushBounded(
              s,
              "mutations",
              cap,
              { kind: kind, selector: selector, atMs: atMs },
              "mutation events",
            );
          });
        } catch {}
      }
      function processBatch(records: any): void {
        try {
          const list = records || [];
          const total = Math.max(0, Math.floor(Number(list.length) || 0));
          let batchCap = 200;
          forEachState(function (s) {
            if (
              s &&
              typeof s.maxMutations === "number" &&
              s.maxMutations > batchCap
            ) {
              batchCap = Math.floor(s.maxMutations);
            }
          });
          if (total > batchCap) {
            markAllStates("mutation events capped at " + batchCap);
          }
          const limit = Math.min(total, batchCap);
          for (let i = 0; i < limit; i++) processRecord(list[i]);
        } catch {}
      }
      const observer = new MO(function (records: any) {
        processBatch(records);
      });
      const opts = {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      };
      const target = d;
      if (target) {
        try {
          observer.observe(target, opts);
        } catch {}
      } else if (typeof g.addEventListener === "function") {
        g.addEventListener("DOMContentLoaded", function () {
          try {
            observer.observe(d, opts);
          } catch {}
        });
      }
      state.__flushMutations = function (): void {
        try {
          if (typeof observer.takeRecords !== "function") return;
          processBatch(observer.takeRecords() || []);
        } catch {}
      };
      state.__disconnect = function (): void {
        try {
          observer.disconnect();
        } catch {}
      };
      restoreActions.push(function () {
        try {
          observer.disconnect();
        } catch {}
      });
      forEachState(function (s) {
        if (!s.__flushMutations) s.__flushMutations = state.__flushMutations;
        if (!s.__disconnect) s.__disconnect = state.__disconnect;
      });
    } catch {}
  }

  function restoreHooks(): void {
    for (let i = restoreActions.length - 1; i >= 0; i--) {
      try {
        restoreActions[i]();
      } catch {}
    }
    restoreActions.length = 0;
    try {
      delete g.__aww_rec_hooks_installed;
    } catch {}
  }
  let markerInstalled = false;
  try {
    markerInstalled = g.__aww_rec_hooks_installed === true;
  } catch {
    markerInstalled = false;
  }
  let existingControl: any = null;
  try {
    if (Array.isArray(states)) {
      for (let i = 0; i < states.length && i < 8; i++) {
        if (
          states[i] &&
          states[i] !== state &&
          typeof states[i].__restoreHooks === "function"
        ) {
          existingControl = states[i];
          break;
        }
      }
    }
  } catch {}
  const installed = markerInstalled && existingControl !== null;
  if (!installed) {
    if (markerInstalled) {
      try {
        delete g.__aww_rec_hooks_installed;
      } catch {}
    }
    try {
      Object.defineProperty(g, "__aww_rec_hooks_installed", {
        value: true,
        writable: false,
        configurable: true,
        enumerable: false,
      });
    } catch {
      try {
        g.__aww_rec_hooks_installed = true;
      } catch {}
    }
    try {
      installAnimateHook();
    } catch {
      addLimitation(state, "WAAPI animate hook install failed");
    }
    try {
      installIOHook();
    } catch {
      addLimitation(state, "IntersectionObserver hook install failed");
    }
    try {
      installWorkerHook();
    } catch {
      addLimitation(state, "Worker hook install failed");
    }
    try {
      installOffscreenHook();
    } catch {
      addLimitation(state, "OffscreenCanvas hook install failed");
    }
    try {
      installViewTransitionHook();
    } catch {
      addLimitation(state, "ViewTransition hook install failed");
    }
    try {
      installHistoryHooks();
    } catch {
      addLimitation(state, "history hook install failed");
    }
    try {
      installNavigationHook();
    } catch {
      addLimitation(state, "Navigation hook install failed");
    }
    try {
      installMutationHook();
    } catch {
      addLimitation(state, "MutationObserver hook install failed");
    }
    state.__restoreHooks = restoreHooks;
  } else {
    state.__restoreHooks = existingControl.__restoreHooks;
    state.__flushMutations = existingControl.__flushMutations;
    state.__disconnect = existingControl.__disconnect;
  }
};

export const MOTION_RECORDER_READ_SNIPPET = function motionRecorderRead(arg: {
  key: string;
  maxRecords: number;
  maxMutations?: number;
}): RawRuntimeCapture {
  const g = globalThis as any;
  try {
    const source = String(motionRecorderRead);
    if (
      source.indexOf(String.fromCharCode(95, 95) + "name(") !== -1 &&
      typeof g.__name !== "function" &&
      typeof g.Object === "function"
    ) {
      Object.defineProperty(g, "__name", {
        value: g.Object,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {}
  const doc = g.document;
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  const maxRecords = Math.max(
    1,
    Math.min(800, Math.floor(Number(arg && arg.maxRecords) || 800)),
  );
  const maxMutationsRaw = Math.floor(Number(arg && arg.maxMutations));
  const maxMutations = Math.max(
    1,
    Math.min(
      20_000,
      Number.isFinite(maxMutationsRaw) && maxMutationsRaw > 0 ? maxMutationsRaw : 200,
    ),
  );
  const out: any = {
    waapi: [],
    gsap: [],
    io: [],
    mutations: [],
    viewTransitions: [],
    routeChanges: [],
    renderers: [],
    opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 },
    truncated: false,
    limitations: [],
  };

  function scrubBareUrl(value: any): string {
    return String(value == null ? "" : value)
      .replace(/\/\/[^\s/]*@/g, "//")
      .replace(/[?#][\s\S]*$/, "");
  }
  function scrubUrlValue(value: any): string {
    const raw = String(value == null ? "" : value)
      .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
      .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "")
      .replace(/[\t\n\r]/g, "");
    if (!raw) return "";
    if (/^data:/i.test(raw)) {
      const match = /^data:([^;,#?]*)/i.exec(raw);
      let mime = match && match[1] ? String(match[1]).trim().toLowerCase() : "";
      mime = mime
        .replace(/[\s\u0000-\u001f\u007f]/g, "")
        .replace(/[@:].*$/, "")
        .slice(0, 120);
      return mime ? "data:" + mime : "data:";
    }
    const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
    if (opaque) {
      const scheme = opaque[1].toLowerCase();
      const body = String(opaque[2] || "").replace(/^\s+/, "");
      if (!body) return scheme + ":";
      if (/^(?:blob|view-source|filesystem|data):/i.test(body)) {
        return scheme + ":" + scrubUrlValue(body);
      }
      if (
        /^[a-z][a-z0-9+.-]*:/i.test(body) &&
        !/^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body)
      ) {
        return scheme + ":" + scrubUrlValue(body);
      }
      const httpIndex = body.search(/https?:\/\//i);
      if (httpIndex !== -1) return scheme + ":" + scrubUrlValue(body.slice(httpIndex));
      return scheme + ":" + scrubBareUrl(body).replace(/^[^/@\s]+@/, "");
    }
    const schemeOnly = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i.exec(raw);
    if (schemeOnly) {
      const scheme = schemeOnly[1].toLowerCase();
      const networked =
        scheme === "http" ||
        scheme === "https" ||
        scheme === "ftp" ||
        scheme === "ws" ||
        scheme === "wss" ||
        scheme === "file";
      if (!networked) return scheme + ":";
      const prefix = scheme + ":";
      let rest = schemeOnly[2];
      if (rest.charAt(0) === "/" || rest.charAt(0) === "\\") {
        let slashEnd = 0;
        while (
          slashEnd < rest.length &&
          (rest.charAt(slashEnd) === "/" || rest.charAt(slashEnd) === "\\")
        ) {
          slashEnd++;
        }
        rest = "//" + rest.slice(slashEnd);
        rest = rest.replace(/^\/\/[^\s/]*@/, "//");
      } else {
        rest = rest.replace(/^[^/@\s]+@/, "");
      }
      rest = rest.replace(/[?#][\s\S]*$/, "");
      return prefix + rest;
    }
    return scrubBareUrl(raw);
  }
  function scrubOpaqueSchemeWhitespace(value: string): string {
    if (value.indexOf("\t") === -1 && value.indexOf("\n") === -1 && value.indexOf("\r") === -1) {
      return value;
    }
    const names = [
      "blob",
      "view-source",
      "filesystem",
      "javascript",
      "vbscript",
      "mailto",
      "tel",
      "urn",
    ];
    let out = value;
    for (let n = 0; n < names.length; n++) {
      const name = names[n];
      let pattern = "";
      for (let i = 0; i < name.length; i++) {
        if (i > 0) pattern += "[\\t\\n\\r]*";
        pattern += name.charAt(i);
      }
      try {
        out = out.replace(new RegExp(pattern + ":", "gi"), name + ":");
      } catch {}
    }
    return out;
  }
  function scrubSchemeSlashes(value: string): string {
    return value.replace(
      /\b([a-z][a-z0-9+.-]*):[\/\\]+/gi,
      function (_match: string, scheme: string): string {
        return String(scheme).toLowerCase() + "://";
      },
    );
  }
  function scrubBareUserInfo(value: string): string {
    return value.replace(
      /(^|[\s"'(\[{=,;])([^\s/@:()\[\]{}=,;'"]+:[^\s/@()\[\]{}=,;'"]*@)/g,
      function (_match: string, prefix: string): string {
        return prefix;
      },
    );
  }
  function scrubCssValue(value: any): string {
    let out = scrubBareUserInfo(
      scrubSchemeSlashes(scrubOpaqueSchemeWhitespace(String(value == null ? "" : value))),
    ).replace(
      /url\(\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)]*))\s*(\)|$)/gi,
      function (
        match: string,
        doubleQuoted: string | undefined,
        singleQuoted: string | undefined,
        bare: string | undefined,
        closer: string | undefined,
      ): string {
        const inner =
          doubleQuoted !== undefined
            ? doubleQuoted
            : singleQuoted !== undefined
              ? singleQuoted
              : bare;
        const trimmed = String(inner == null ? "" : inner).trim();
        if (!trimmed || trimmed.charAt(0) === "#") return match;
        const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
        return "url(" + quote + scrubUrlValue(trimmed) + quote + (closer === ")" ? ")" : "");
      },
    );
    out = out.replace(
      /(?:[a-z][a-z0-9+.-]*:\/\/|(?:blob|view-source|filesystem|javascript|vbscript|mailto|tel|urn):|data:|\/\/)(?:[^\s"'`<>)]|[\t\n\r])*/gi,
      function (match: string): string {
        return scrubUrlValue(match);
      },
    );
    if (
      /(?:[?&][^=\s&#]+=)|(?:\/\/[^\s"']*@)|(?:(?:^|[\s"'(=,])(?:\/|\.{1,2}\/)[^\s]*[?#])/.test(
        out,
      )
    ) {
      out = out
        .replace(/([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>/]*@/gi, "$1//")
        .replace(/(^|[\s"'(=,])[^\s/@:]+:[^\s/@]*@/g, "$1")
        .replace(/[?#][\s\S]*$/, "");
    }
    return out;
  }
  function scrubLabelValue(value: any, max: number): string {
    if (typeof value !== "string" && typeof value !== "number") return "";
    let out = scrubCssValue(String(value)).trim();
    out = out.replace(/\?[\s\S]*$/, "");
    let hashAt = out.indexOf("#");
    while (hashAt !== -1) {
      const prefix = out.slice(0, hashAt);
      if (
        hashAt > 0 &&
        (prefix.indexOf("/") !== -1 || out.indexOf("./") === 0 || out.indexOf("../") === 0)
      ) {
        out = prefix;
        break;
      }
      hashAt = out.indexOf("#", hashAt + 1);
    }
    return out.slice(0, max);
  }
  function scrubStyleValue(value: any, max: number): string {
    if (typeof value !== "string" && typeof value !== "number") return "";
    if (typeof value === "number" && !isFinite(value)) return "";
    return scrubCssValue(String(value)).slice(0, max);
  }
  function scrubTextValue(value: any, max: number): string {
    return scrubCssValue(String(value == null ? "" : value)).trim().slice(0, max);
  }
  function nowMs(): number {
    try {
      const perf = g.performance;
      if (perf && typeof perf.now === "function") {
        const n = Number(perf.now());
        if (isFinite(n)) return Math.round(n * 100) / 100;
      }
    } catch {}
    return Date.now();
  }
  function round2(n: number): number {
    return Math.round(n * 100) / 100;
  }
  const MAX_SIBLING_STEPS = 4096;
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    let hasSiblingApi = false;
    try {
      hasSiblingApi =
        node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      let prev: any = null;
      try {
        prev = node.previousElementSibling;
      } catch {
        prev = null;
      }
      let steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        try {
          prev = prev.previousElementSibling;
        } catch {
          prev = null;
        }
        steps++;
      }
      if (!hasSibling) {
        let next: any = null;
        try {
          next = node.nextElementSibling;
        } catch {
          next = null;
        }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          try {
            next = next.nextElementSibling;
          } catch {
            next = null;
          }
          steps++;
        }
      }
    } else {
      let found = false;
      let sameBefore = 0;
      let steps = 0;
      try {
        const parent = node.parentElement;
        if (parent) {
          const kids = parent.children;
          const total = kids ? Number(kids.length) || 0 : 0;
          for (let i = 0; i < total; i++) {
            if (steps >= MAX_SIBLING_STEPS) return null;
            const kid = kids[i];
            if (kid === node) {
              found = true;
              index = sameBefore + 1;
              if (hasSibling) break;
            } else if (kid && String(kid.tagName || "") === tagName) {
              if (!found) {
                sameBefore++;
                index = sameBefore + 1;
                hasSibling = true;
              } else {
                hasSibling = true;
                break;
              }
            }
            steps++;
          }
          if (!found) return null;
        }
      } catch {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  function selPath(el: any, maxChars: number): string {
    const parts: string[] = [];
    let node = el;
    let depth = 0;
    while (node) {
      if (depth >= 64) return "";
      const suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      const tag = String(node.tagName || "*").toLowerCase();
      parts.unshift(tag + suffix);
      node = node.parentElement;
      depth++;
    }
    const path = parts.join(">");
    return path.length > maxChars ? "" : path;
  }
  function addLimitation(message: any): void {
    try {
      const clean = scrubTextValue(message, 300);
      if (!clean || out.limitations.indexOf(clean) !== -1) return;
      if (out.limitations.length >= 30) {
        out.truncated = true;
        return;
      }
      out.limitations.push(clean);
    } catch {}
  }
  function markTruncated(message: string): void {
    out.truncated = true;
    addLimitation(message);
  }
  function finiteOrNull(value: any): number | null {
    return typeof value === "number" && isFinite(value) ? value : null;
  }
  function nonNegOrNull(value: any): number | null {
    const n = finiteOrNull(value);
    return n === null ? null : Math.max(0, n);
  }
  function parseIOThresholdValue(value: any): number[] {
    const arr: number[] = [];
    try {
      if (typeof value === "number" && isFinite(value)) arr.push(value);
      else if (Array.isArray(value)) {
        for (let i = 0; i < value.length && arr.length < 8; i++) {
          const v = Number(value[i]);
          if (isFinite(v)) arr.push(v);
        }
      }
    } catch {}
    return arr.length ? arr : [0];
  }

  let state: any = null;
  try {
    state = key ? g[key] : null;
  } catch {
    state = null;
  }
  if (!state) addLimitation("motion recorder state missing");
  if (state && Array.isArray(state.limitations)) {
    for (let i = 0; i < state.limitations.length && i < 30; i++) {
      try {
        addLimitation(state.limitations[i]);
      } catch {}
    }
    if (state.limitations.length > 30) markTruncated("recorder limitations capped at 30");
  }
  if (state && state.truncated === true) {
    out.truncated = true;
    if (out.limitations.length === 0) addLimitation("motion recorder state was truncated");
  }
  try {
    if (state && typeof state.__flushMutations === "function") state.__flushMutations();
  } catch {}

  function copyBounded(src: any, max: number, label: string): any[] {
    const res: any[] = [];
    try {
      if (!Array.isArray(src)) return res;
      if (src.length > max) markTruncated(label + " capped at " + max);
      for (let i = 0; i < src.length && res.length < max; i++) {
        try {
          if (src[i] && typeof src[i] === "object") res.push(src[i]);
        } catch {}
      }
    } catch {}
    return res;
  }

  try {
    out.io = copyBounded(state && state.io, 120, "IntersectionObserver records");
    out.mutations = copyBounded(
      state && state.mutations,
      Math.max(
        maxMutations,
        state && typeof state.maxMutations === "number" && state.maxMutations > 0
          ? Math.floor(state.maxMutations)
          : 200,
      ),
      "mutation events",
    );
    out.viewTransitions = copyBounded(
      state && state.viewTransitions,
      40,
      "view transition events",
    );
    out.routeChanges = copyBounded(state && state.routeChanges, 40, "route change events");
  } catch {
    addLimitation("recorder state copy failed");
  }
  try {
    if (state && state.opaque) {
      out.opaque.workers = Math.max(
        0,
        Math.min(9999, Math.floor(Number(state.opaque.workers) || 0)),
      );
      out.opaque.offscreenCanvases = Math.max(
        0,
        Math.min(9999, Math.floor(Number(state.opaque.offscreenCanvases) || 0)),
      );
    }
  } catch {}

  function readTiming(effect: any): any {
    const timing: any = {
      durationMs: null,
      delayMs: null,
      iterations: null,
      direction: null,
      fill: null,
      easing: null,
    };
    let rawT: any = null;
    let comp: any = null;
    try {
      if (effect && typeof effect.getTiming === "function") rawT = effect.getTiming();
    } catch {
      addLimitation("WAAPI getTiming probe failed");
    }
    try {
      if (effect && typeof effect.getComputedTiming === "function") {
        comp = effect.getComputedTiming();
      }
    } catch {
      addLimitation("WAAPI getComputedTiming probe failed");
    }
    try {
      const compDuration = comp ? finiteOrNull(comp.duration) : null;
      const rawDuration = rawT ? finiteOrNull(rawT.duration) : null;
      const duration = compDuration !== null ? compDuration : rawDuration;
      timing.durationMs = duration === null ? null : Math.max(0, duration);
    } catch {}
    try {
      const delay =
        rawT && finiteOrNull(rawT.delay) !== null
          ? finiteOrNull(rawT.delay)
          : comp
            ? finiteOrNull(comp.delay)
            : null;
      timing.delayMs = delay === null ? null : Math.max(0, delay);
    } catch {}
    try {
      const iterations =
        rawT && finiteOrNull(rawT.iterations) !== null
          ? finiteOrNull(rawT.iterations)
          : comp
            ? finiteOrNull(comp.iterations)
            : null;
      timing.iterations = iterations === null ? null : Math.max(0, iterations);
    } catch {}
    try {
      const direction =
        rawT && typeof rawT.direction === "string"
          ? rawT.direction
          : comp && typeof comp.direction === "string"
            ? comp.direction
            : "";
      timing.direction = direction ? scrubLabelValue(direction, 40) || null : null;
    } catch {}
    try {
      const fill =
        rawT && typeof rawT.fill === "string"
          ? rawT.fill
          : comp && typeof comp.fill === "string"
            ? comp.fill
            : "";
      timing.fill = fill ? scrubLabelValue(fill, 40) || null : null;
    } catch {}
    try {
      const easing =
        rawT && typeof rawT.easing === "string"
          ? rawT.easing
          : comp && typeof comp.easing === "string"
            ? comp.easing
            : "";
      timing.easing = easing ? scrubStyleValue(easing, 120) || null : null;
    } catch {}
    return timing;
  }

  function readAnimation(anim: any): any {
    if (!anim) return null;
    let effect: any = null;
    try {
      effect = anim.effect || null;
    } catch {
      effect = null;
    }
    let target: any = null;
    try {
      target = effect ? effect.target || null : null;
    } catch {
      target = null;
    }
    if (!target || target.nodeType !== 1) return null;
    const selector = selPath(target, 200);
    if (!selector) {
      markTruncated("WAAPI selector path exceeded bounds");
      return null;
    }
    const tag = String(target.tagName || "*").toLowerCase().slice(0, 40) || "element";
    let animationName: string | null = null;
    try {
      if (typeof anim.animationName === "string" && anim.animationName) {
        animationName = scrubLabelValue(anim.animationName, 120) || null;
      } else if (typeof anim.id === "string" && anim.id) {
        animationName = scrubLabelValue(anim.id, 120) || null;
      }
    } catch {}
    const keyframes: any[] = [];
    let rawKfs: any[] = [];
    try {
      if (effect && typeof effect.getKeyframes === "function") {
        const kfs = effect.getKeyframes();
        if (Array.isArray(kfs)) rawKfs = kfs;
      }
    } catch {
      addLimitation("WAAPI getKeyframes probe failed");
    }
    try {
      if (rawKfs.length > 24) markTruncated("WAAPI keyframes capped at 24");
    } catch {}
    let kfCount = 0;
    try {
      kfCount = Math.min(Number(rawKfs.length) || 0, 24);
    } catch {
      kfCount = 0;
    }
    for (let i = 0; i < kfCount; i++) {
      let kf: any = null;
      try {
        kf = rawKfs[i];
      } catch {
        kf = null;
      }
      if (!kf || typeof kf !== "object") continue;
      let offset = finiteOrNull(kf.offset);
      if (offset === null) offset = finiteOrNull(kf.computedOffset);
      if (offset === null) offset = kfCount <= 1 ? 0 : i / (kfCount - 1);
      offset = Math.max(0, Math.min(1, offset));
      let easing: string | null = null;
      try {
        if (typeof kf.easing === "string" && kf.easing) {
          easing = scrubStyleValue(kf.easing, 120) || null;
        }
      } catch {}
      const props: Record<string, string> = {};
      let propCount = 0;
      let keys: string[] = [];
      try {
        keys = Object.keys(kf);
      } catch {
        keys = [];
      }
      let cappedProps = false;
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        if (key === "offset" || key === "easing" || key === "composite" || key === "computedOffset") {
          continue;
        }
        if (key.length > 80 || !/^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/.test(key)) continue;
        if (propCount >= 24) {
          cappedProps = true;
          break;
        }
        let val: any = null;
        try {
          val = kf[key];
        } catch {
          continue;
        }
        let text = "";
        if (typeof val === "string") text = val;
        else if (typeof val === "number" && isFinite(val)) text = String(val);
        else continue;
        props[key] = scrubStyleValue(text, 120);
        propCount++;
      }
      if (cappedProps) markTruncated("WAAPI keyframe properties capped at 24");
      keyframes.push({
        offset: Math.round(offset * 10000) / 10000,
        easing: easing,
        props: props,
      });
    }
    const timing = readTiming(effect);
    let timeline: "document" | "scroll" | "view" | "unknown" = "unknown";
    let timelineRange: any = null;
    try {
      let tl: any = null;
      try {
        tl = anim.timeline;
      } catch {
        tl = undefined;
      }
      if (tl === null || tl === undefined) {
        timeline = "unknown";
      } else {
        let isScroll = false;
        let isView = false;
        try {
          if (typeof g.ScrollTimeline === "function" && tl instanceof g.ScrollTimeline) {
            isScroll = true;
          }
        } catch {}
        try {
          if (typeof g.ViewTimeline === "function" && tl instanceof g.ViewTimeline) {
            isView = true;
          }
        } catch {}
        let ctorName = "";
        try {
          ctorName = tl && tl.constructor && tl.constructor.name ? String(tl.constructor.name) : "";
        } catch {}
        if (isView || ctorName.indexOf("ViewTimeline") !== -1) timeline = "view";
        else if (isScroll || ctorName.indexOf("ScrollTimeline") !== -1) timeline = "scroll";
        else timeline = "document";
        if (timeline === "scroll" || timeline === "view") {
          let startOffset: string | null = null;
          let endOffset: string | null = null;
          let subjectSelector: string | null = null;
          try {
            if (tl.startOffset !== undefined && tl.startOffset !== null) {
              startOffset = scrubStyleValue(String(tl.startOffset), 120) || null;
            }
          } catch {
            addLimitation("WAAPI timeline startOffset probe failed");
          }
          try {
            if (tl.endOffset !== undefined && tl.endOffset !== null) {
              endOffset = scrubStyleValue(String(tl.endOffset), 120) || null;
            }
          } catch {
            addLimitation("WAAPI timeline endOffset probe failed");
          }
          try {
            const subj = tl.subject || tl.source || null;
            if (subj && subj.nodeType === 1) {
              const subjPath = selPath(subj, 200);
              if (subjPath) subjectSelector = subjPath;
              else markTruncated("WAAPI timeline subject selector exceeded bounds");
            }
          } catch {
            addLimitation("WAAPI timeline subject probe failed");
          }
          timelineRange = {
            startOffset: startOffset,
            endOffset: endOffset,
            subjectSelector: subjectSelector,
          };
        }
      }
    } catch {
      addLimitation("WAAPI timeline probe failed");
    }
    let pseudoElement: string | null = null;
    try {
      if (effect && typeof effect.pseudoElement === "string" && effect.pseudoElement) {
        pseudoElement = scrubLabelValue(effect.pseudoElement, 40) || null;
      }
    } catch {}
    let playState: string | null = null;
    try {
      if (typeof anim.playState === "string" && anim.playState) {
        playState = scrubLabelValue(anim.playState, 40) || null;
      }
    } catch {}
    return {
      selector: selector,
      tag: tag,
      animationName: animationName,
      keyframes: keyframes,
      timing: timing,
      timeline: timeline,
      timelineRange: timelineRange,
      pseudoElement: pseudoElement,
      playState: playState,
    };
  }

  function waapiSignature(record: any): string {
    const kfs = record && Array.isArray(record.keyframes) ? record.keyframes : [];
    const parts: string[] = [];
    for (let i = 0; i < kfs.length && i < 24; i++) {
      const kf = kfs[i] || {};
      const props = kf.props && typeof kf.props === "object" ? kf.props : {};
      let keys: string[] = [];
      try {
        keys = Object.keys(props).sort();
      } catch {
        keys = [];
      }
      const pairs: string[] = [];
      for (let k = 0; k < keys.length; k++) {
        pairs.push(keys[k] + "=" + String(props[keys[k]]));
      }
      parts.push(String(kf.offset) + "|" + String(kf.easing || "linear") + "|" + pairs.join(","));
    }
    const timing = record && record.timing ? record.timing : {};
    return (
      String((record && record.selector) || "") +
      "|" +
      String(timing.durationMs) +
      "|" +
      parts.join(";")
    );
  }
  function waapiLooseSignature(record: any): string {
    const kfs = record && Array.isArray(record.keyframes) ? record.keyframes : [];
    const parts: string[] = [];
    for (let i = 0; i < kfs.length && i < 24; i++) {
      const kf = kfs[i] || {};
      const props = kf.props && typeof kf.props === "object" ? kf.props : {};
      let keys: string[] = [];
      try {
        keys = Object.keys(props).sort();
      } catch {
        keys = [];
      }
      parts.push(String(kf.offset) + "|" + keys.join(","));
    }
    const timing = record && record.timing ? record.timing : {};
    return (
      String((record && record.selector) || "") +
      "|" +
      String(timing.durationMs) +
      "|" +
      parts.join(";")
    );
  }

  try {
    let anims: any[] = [];
    let animationApiFound = false;
    const de = doc && doc.documentElement ? doc.documentElement : null;
    if (de && typeof de.getAnimations === "function") {
      animationApiFound = true;
      try {
        const list = de.getAnimations({ subtree: true });
        if (Array.isArray(list)) anims = list;
      } catch {
        addLimitation("WAAPI subtree getAnimations probe failed");
      }
    }
    if (anims.length === 0 && doc && typeof doc.getAnimations === "function") {
      animationApiFound = true;
      try {
        const list = doc.getAnimations();
        if (Array.isArray(list) && list.length > 0) anims = list;
      } catch {
        if (anims.length === 0) addLimitation("WAAPI getAnimations probe failed");
      }
    }
    if (!animationApiFound) addLimitation("WAAPI getAnimations unavailable");
    let animTotal = 0;
    try {
      animTotal = Math.max(0, Math.floor(Number(anims.length) || 0));
    } catch {
      animTotal = 0;
    }
    if (animTotal > maxRecords) markTruncated("WAAPI animations capped at " + maxRecords);
    const animLimit = Math.min(animTotal, maxRecords);
    const rowMeta: Array<{ identityRecord: any; startTimeMs: number | null }> = [];
    for (let i = 0; i < animLimit; i++) {
      try {
        const anim = anims[i];
        const row = readAnimation(anim);
        if (row) {
          out.waapi.push(row);
          let identityRecord: any = null;
          try {
            const map = state && state.__animationMap;
            if (map && typeof map.get === "function") identityRecord = map.get(anim) || null;
          } catch {}
          let startTimeMs: number | null = null;
          try {
            if (anim && typeof anim.startTime === "number" && isFinite(anim.startTime)) {
              startTimeMs = Math.round(anim.startTime * 100) / 100;
            }
          } catch {}
          rowMeta.push({ identityRecord: identityRecord, startTimeMs: startTimeMs });
        }
      } catch {
        addLimitation("WAAPI animation read failed");
      }
    }
    const actualRows: Array<{
      exact: string;
      loose: string;
      identityRecord: any;
      startTimeMs: number | null;
    }> = [];
    for (let i = 0; i < out.waapi.length; i++) {
      try {
        const meta = i < rowMeta.length ? rowMeta[i] : null;
        actualRows.push({
          exact: waapiSignature(out.waapi[i]),
          loose: waapiLooseSignature(out.waapi[i]),
          identityRecord: meta ? meta.identityRecord : null,
          startTimeMs: meta ? meta.startTimeMs : null,
        });
      } catch {
        actualRows.push({ exact: "", loose: "", identityRecord: null, startTimeMs: null });
      }
    }
    const invocations = state && Array.isArray(state.invocations) ? state.invocations : [];
    if (state && Array.isArray(state.invocations) && state.invocations.length > maxRecords) {
      markTruncated("WAAPI invocation records capped at " + maxRecords);
    }
    const invEntries: Array<{
      inv: any;
      exact: string;
      loose: string;
      startTimeMs: number | null;
    }> = [];
    for (let i = 0; i < invocations.length && i < maxRecords; i++) {
      let inv: any = null;
      try {
        inv = invocations[i];
      } catch {
        inv = null;
      }
      if (!inv || typeof inv !== "object" || typeof inv.selector !== "string" || !inv.selector) {
        continue;
      }
      let exact = "";
      let loose = "";
      try {
        exact = waapiSignature(inv);
        loose = waapiLooseSignature(inv);
      } catch {
        exact = "";
        loose = "";
      }
      let startTimeMs: number | null = null;
      try {
        if (typeof inv.__startTimeMs === "number" && isFinite(inv.__startTimeMs)) {
          startTimeMs = inv.__startTimeMs;
        }
      } catch {}
      invEntries.push({ inv: inv, exact: exact, loose: loose, startTimeMs: startTimeMs });
    }
    const rowConsumed: boolean[] = [];
    for (let r = 0; r < actualRows.length; r++) rowConsumed.push(false);
    const invMatched: boolean[] = [];
    for (let j = 0; j < invEntries.length; j++) invMatched.push(false);
    for (let j = 0; j < invEntries.length; j++) {
      for (let r = 0; r < actualRows.length; r++) {
        if (rowConsumed[r]) continue;
        if (
          actualRows[r].identityRecord &&
          actualRows[r].identityRecord === invEntries[j].inv
        ) {
          rowConsumed[r] = true;
          invMatched[j] = true;
          break;
        }
      }
    }
    for (let j = 0; j < invEntries.length; j++) {
      if (invMatched[j]) continue;
      const sig = invEntries[j].exact;
      if (!sig) continue;
      for (let r = 0; r < actualRows.length; r++) {
        if (rowConsumed[r]) continue;
        if (actualRows[r].exact === sig) {
          rowConsumed[r] = true;
          invMatched[j] = true;
          break;
        }
      }
    }
    for (let j = 0; j < invEntries.length; j++) {
      if (invMatched[j]) continue;
      const looseSig = invEntries[j].loose;
      if (!looseSig) continue;
      let best = -1;
      let bestDiff = Infinity;
      for (let r = 0; r < actualRows.length; r++) {
        if (rowConsumed[r]) continue;
        if (actualRows[r].loose !== looseSig) continue;
        let diff = 0;
        const invStart = invEntries[j].startTimeMs;
        const rowStart = actualRows[r].startTimeMs;
        if (typeof invStart === "number" && typeof rowStart === "number") {
          diff = Math.abs(invStart - rowStart);
        }
        if (best === -1 || diff < bestDiff) {
          best = r;
          bestDiff = diff;
        }
      }
      if (best !== -1) {
        rowConsumed[best] = true;
        invMatched[j] = true;
      }
    }
    for (let j = 0; j < invEntries.length; j++) {
      if (invMatched[j]) continue;
      const inv = invEntries[j].inv;
      if (out.waapi.length >= maxRecords) {
        markTruncated("WAAPI records capped at " + maxRecords);
        break;
      }
      try {
        const timingRaw = inv.timing && typeof inv.timing === "object" ? inv.timing : {};
        const row = {
          selector: inv.selector,
          tag: typeof inv.tag === "string" && inv.tag ? inv.tag : "element",
          animationName: typeof inv.animationName === "string" ? inv.animationName : null,
          keyframes: Array.isArray(inv.keyframes) ? inv.keyframes : [],
          timing: {
            durationMs: finiteOrNull(timingRaw.durationMs),
            delayMs: finiteOrNull(timingRaw.delayMs),
            iterations: finiteOrNull(timingRaw.iterations),
            direction: typeof timingRaw.direction === "string" ? timingRaw.direction : null,
            fill: typeof timingRaw.fill === "string" ? timingRaw.fill : null,
            easing: typeof timingRaw.easing === "string" ? timingRaw.easing : null,
          },
          timeline:
            inv.timeline === "scroll" || inv.timeline === "view" || inv.timeline === "unknown"
              ? inv.timeline
              : "document",
          timelineRange: null,
          pseudoElement: null,
          playState: null,
        };
        out.waapi.push(row);
      } catch {
        addLimitation("WAAPI invocation read failed");
      }
    }
  } catch {
    addLimitation("WAAPI probe failed");
  }

  function normalizeSnapValue(raw: any): any {
    if (Array.isArray(raw)) {
      const points: number[] = [];
      for (let i = 0; i < raw.length; i++) {
        if (points.length >= 24) {
          markTruncated("GSAP snap points capped at 24");
          break;
        }
        const v = raw[i];
        if (typeof v === "number" && isFinite(v)) points.push(v);
      }
      if (!points.length) return null;
      return { points: points, direction: null, delayMs: null };
    }
    if (raw && typeof raw === "object") {
      const src = raw.points !== undefined ? raw.points : raw.snapTo;
      let points: number[] = [];
      if (Array.isArray(src)) {
        for (let i = 0; i < src.length; i++) {
          if (points.length >= 24) {
            markTruncated("GSAP snap points capped at 24");
            break;
          }
          const v = src[i];
          if (typeof v === "number" && isFinite(v)) points.push(v);
        }
      } else if (typeof src === "number" && isFinite(src)) {
        points = [src];
      }
      let direction: string | null = null;
      try {
        if (typeof raw.direction === "string" && raw.direction) {
          direction = scrubLabelValue(raw.direction, 40) || null;
        } else if (typeof raw.directional === "boolean") {
          direction = raw.directional ? "directional" : null;
        }
      } catch {}
      let delayMs: number | null = null;
      try {
        if (typeof raw.delayMs === "number" && isFinite(raw.delayMs)) {
          delayMs = Math.max(0, raw.delayMs);
        } else if (typeof raw.delay === "number" && isFinite(raw.delay)) {
          delayMs = Math.max(0, Math.round(raw.delay * 1000 * 100) / 100);
        }
      } catch {}
      if (!points.length && direction === null && delayMs === null) return null;
      return { points: points, direction: direction, delayMs: delayMs };
    }
    return null;
  }

  function readGsapChild(child: any): any {
    if (!child || typeof child !== "object") return null;
    let childVars: any = null;
    try {
      childVars = child.vars && typeof child.vars === "object" ? child.vars : null;
    } catch {
      childVars = null;
    }
    let targets: any[] = [];
    let targetCount = 0;
    try {
      let t = child.targets;
      if (typeof t === "function") t = child.targets();
      if (Array.isArray(t)) {
        const rawCount = t.length;
        targetCount = rawCount > 10000 ? 10000 : rawCount;
        if (rawCount > 40) markTruncated("GSAP child targets capped at 40");
        const limit = Math.min(rawCount, 40);
        for (let i = 0; i < limit; i++) targets.push(t[i]);
      } else if (t) {
        targetCount = 1;
        targets = [t];
      }
    } catch {
      addLimitation("GSAP child targets probe failed");
      return null;
    }
    let selector = "";
    const targetSelectors: string[] = [];
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      let candidate = "";
      try {
        if (target && target.nodeType === 1) candidate = selPath(target, 200);
        else if (typeof target === "string") candidate = scrubLabelValue(target, 200);
      } catch {
        continue;
      }
      if (!candidate) continue;
      if (!selector) selector = candidate;
      if (targetSelectors.indexOf(candidate) === -1) targetSelectors.push(candidate);
    }
    if (!selector) {
      if (targets.length > 0) markTruncated("GSAP child selector exceeded bounds");
      return null;
    }
    let startTimeMs = 0;
    try {
      let v = child.startTime;
      if (typeof v === "function") v = child.startTime();
      if (typeof v === "number" && isFinite(v)) {
        startTimeMs = Math.max(0, Math.round(v * 1000 * 100) / 100);
      }
    } catch {
      addLimitation("GSAP child startTime probe failed");
    }
    let durationMs: number | null = null;
    try {
      let v = child.duration;
      if (typeof v === "function") v = child.duration();
      if (typeof v === "number" && isFinite(v)) {
        durationMs = Math.max(0, Math.round(v * 1000 * 100) / 100);
      }
    } catch {
      addLimitation("GSAP child duration probe failed");
    }
    let ease: string | null = null;
    try {
      if (childVars && typeof childVars.ease === "string" && childVars.ease) {
        ease = scrubLabelValue(childVars.ease, 120) || null;
      }
    } catch {}
    let staggerMs: number | null = null;
    try {
      if (childVars && childVars.stagger !== undefined) {
        const st = childVars.stagger;
        if (typeof st === "number" && isFinite(st)) {
          staggerMs = Math.max(0, Math.round(st * 1000 * 100) / 100);
        } else if (st && typeof st === "object") {
          const each = st.each !== undefined ? st.each : st.amount;
          if (typeof each === "number" && isFinite(each)) {
            staggerMs = Math.max(0, Math.round(each * 1000 * 100) / 100);
          }
        }
      }
    } catch {}
    const props: string[] = [];
    if (childVars) {
      const skip: Record<string, boolean> = {
        ease: true,
        duration: true,
        delay: true,
        stagger: true,
        repeat: true,
        repeatDelay: true,
        yoyo: true,
        yoyoEase: true,
        paused: true,
        overwrite: true,
        immediateRender: true,
        lazy: true,
        defaults: true,
        scrollTrigger: true,
        onComplete: true,
        onStart: true,
        onUpdate: true,
        callbackScope: true,
        id: true,
        data: true,
        inherit: true,
        keyframes: true,
        runBackwards: true,
        startAt: true,
      };
      let keys: string[] = [];
      try {
        keys = Object.keys(childVars);
      } catch {
        keys = [];
      }
      for (let i = 0; i < keys.length && props.length < 24; i++) {
        const k = keys[i];
        if (skip[k]) continue;
        if (k.length > 80 || !/^[A-Za-z_$][A-Za-z0-9_$:-]*$/.test(k)) continue;
        let v: any = null;
        try {
          v = childVars[k];
        } catch {
          continue;
        }
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          props.push(k);
        }
      }
    }
    return {
      selector: selector,
      targetSelectors: targetSelectors,
      targetCount: targetCount,
      startTimeMs: startTimeMs,
      durationMs: durationMs,
      ease: ease,
      staggerMs: staggerMs,
      props: props,
    };
  }

  function readGsapTrigger(tr: any): any {
    if (!tr || typeof tr !== "object") return null;
    let vars: any = null;
    try {
      vars = tr.vars && typeof tr.vars === "object" ? tr.vars : {};
    } catch {
      vars = {};
    }
    let selector = "";
    try {
      const triggerEl = tr.trigger;
      if (triggerEl && triggerEl.nodeType === 1) selector = selPath(triggerEl, 200);
      else if (typeof triggerEl === "string") selector = scrubLabelValue(triggerEl, 200);
    } catch {
      addLimitation("GSAP trigger selector probe failed");
    }
    if (!selector) {
      markTruncated("GSAP trigger selector exceeded bounds");
      return null;
    }
    let scrub = false;
    let pin = false;
    try {
      const scrubRaw = vars.scrub !== undefined ? vars.scrub : tr.scrub;
      scrub = Boolean(scrubRaw);
      const pinRaw = vars.pin !== undefined ? vars.pin : tr.pin;
      pin = Boolean(pinRaw);
    } catch {}
    let startPx: number | null = null;
    let endPx: number | null = null;
    let pinSpacingPx: number | null = null;
    try {
      if (typeof tr.start === "number" && isFinite(tr.start)) startPx = Math.max(0, tr.start);
    } catch {}
    try {
      if (typeof tr.end === "number" && isFinite(tr.end)) endPx = Math.max(0, tr.end);
    } catch {}
    try {
      let ps = tr.pinSpacing;
      if ((ps === undefined || ps === null) && vars) ps = vars.pinSpacing;
      if (typeof ps === "number" && isFinite(ps)) pinSpacingPx = Math.max(0, ps);
    } catch {}
    let snap: any = null;
    try {
      const snapRaw = vars.snap !== undefined ? vars.snap : tr.snap;
      snap = normalizeSnapValue(snapRaw);
    } catch {
      addLimitation("GSAP snap probe failed");
    }
    const anim = tr.animation;
    let timelineId: string | null = null;
    try {
      if (anim && typeof anim.id === "string" && anim.id) {
        timelineId = scrubLabelValue(anim.id, 120) || null;
      }
    } catch {}
    let timelinePositionMs: number | null = null;
    try {
      if (anim) {
        let st = anim.startTime;
        if (typeof st === "function") st = anim.startTime();
        if (typeof st === "number" && isFinite(st)) {
          timelinePositionMs = Math.max(0, Math.round(st * 1000 * 100) / 100);
        }
      }
    } catch {
      addLimitation("GSAP animation timing probe failed");
    }
    const children: any[] = [];
    try {
      if (anim && typeof anim.getChildren === "function") {
        let list: any = null;
        try {
          list = anim.getChildren(false, true, true);
        } catch {
          addLimitation("GSAP getChildren probe failed");
          list = null;
        }
        if (Array.isArray(list)) {
          if (list.length > 40) markTruncated("GSAP timeline children capped at 40");
          const cl = Math.min(list.length, 40);
          for (let i = 0; i < cl; i++) {
            try {
              const child = readGsapChild(list[i]);
              if (child) children.push(child);
            } catch {
              addLimitation("GSAP child read failed");
            }
          }
        }
      }
    } catch {
      addLimitation("GSAP animation probe failed");
    }
    const outVars: Record<string, string> = {};
    if (vars) {
      let keys: string[] = [];
      try {
        keys = Object.keys(vars);
      } catch {
        keys = [];
      }
      let count = 0;
      let capped = false;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k.length > 80 || !/^[A-Za-z_$][A-Za-z0-9_$:-]*$/.test(k)) continue;
        let v: any = null;
        try {
          v = vars[k];
        } catch {
          continue;
        }
        let text = "";
        if (typeof v === "string") text = scrubStyleValue(v, 120);
        else if (typeof v === "number" && isFinite(v)) text = String(v);
        else if (typeof v === "boolean") text = v ? "true" : "false";
        else continue;
        if (count >= 24) {
          capped = true;
          break;
        }
        outVars[k] = text;
        count++;
      }
      if (capped) markTruncated("GSAP trigger vars capped at 24");
    }
    return {
      selector: selector,
      scrub: scrub,
      pin: pin,
      startPx: startPx,
      endPx: endPx,
      pinSpacingPx: pinSpacingPx,
      snap: snap,
      timelineId: timelineId,
      timelinePositionMs: timelinePositionMs,
      childrenTimeBase: "relative",
      children: children,
      vars: outVars,
    };
  }

  try {
    let st: any = null;
    try {
      st = g.ScrollTrigger;
    } catch {
      addLimitation("ScrollTrigger probe failed");
      st = null;
    }
    if (!st) {
      try {
        const gsap = g.gsap;
        st = gsap && gsap.plugins ? gsap.plugins.ScrollTrigger : null;
      } catch {
        addLimitation("GSAP ScrollTrigger plugin probe failed");
        st = null;
      }
    }
    let getAll: any = null;
    try {
      getAll = st ? st.getAll : null;
    } catch {
      addLimitation("ScrollTrigger.getAll probe failed");
      getAll = null;
    }
    let list: any = null;
    if (typeof getAll === "function") {
      try {
        list = getAll.call(st);
      } catch {
        addLimitation("ScrollTrigger.getAll threw");
        list = null;
      }
    }
    if (Array.isArray(list)) {
      if (list.length > 120) markTruncated("GSAP triggers capped at 120");
      const gl = Math.min(list.length, 120);
      for (let i = 0; i < gl; i++) {
        try {
          const row = readGsapTrigger(list[i]);
          if (row) out.gsap.push(row);
        } catch {
          addLimitation("GSAP trigger read failed");
        }
      }
    }
  } catch {
    addLimitation("GSAP probe failed");
  }

  try {
    if (doc && typeof doc.querySelectorAll === "function") {
      let nodes: any = null;
      try {
        nodes = doc.querySelectorAll(
          "canvas, video, lottie-player, rive-canvas, [data-lottie], [data-rive], [class*='lottie'], [class*='rive'], [id*='lottie'], [id*='rive']",
        );
      } catch {
        try {
          nodes = doc.querySelectorAll("canvas, video");
        } catch {
          nodes = null;
        }
      }
      if (nodes) {
        let nodeTotal = 0;
        try {
          nodeTotal = Math.max(0, Math.floor(Number(nodes.length) || 0));
        } catch {
          nodeTotal = 0;
        }
        if (nodeTotal > 4000) markTruncated("renderer node scan capped at 4000");
        const scanTotal = Math.min(nodeTotal, 4000);
        let rendererCapped = false;
        for (let i = 0; i < scanTotal; i++) {
          if (out.renderers.length >= 120) {
            rendererCapped = true;
            break;
          }
          try {
            const el = nodes[i];
            if (!el || el.nodeType !== 1) continue;
            const tag = String(el.tagName || "").toLowerCase();
            let cls = "";
            let id = "";
            let attrHint = "";
            try {
              cls = String(el.className || "").toLowerCase();
            } catch {}
            try {
              id = String(el.id || "").toLowerCase();
            } catch {}
            try {
              if (typeof el.getAttribute === "function") {
                attrHint = [
                  el.getAttribute("data-lottie"),
                  el.getAttribute("data-rive"),
                  el.getAttribute("data-engine"),
                  el.getAttribute("data-renderer"),
                ]
                  .join(" ")
                  .toLowerCase();
              }
            } catch {}
            const hint = cls + " " + id + " " + attrHint;
            let renderer: "canvas-2d" | "webgl" | "lottie" | "rive" | "video" | "unknown" =
              "unknown";
            if (tag === "video") renderer = "video";
            else if (tag === "canvas") {
              if (
                hint.indexOf("webgl") !== -1 ||
                hint.indexOf("three") !== -1 ||
                hint.indexOf("babylon") !== -1 ||
                hint.indexOf("pixi") !== -1
              ) {
                renderer = "webgl";
              } else {
                renderer = "canvas-2d";
              }
            } else if (tag === "lottie-player" || hint.indexOf("lottie") !== -1) {
              renderer = "lottie";
            } else if (tag === "rive-canvas" || hint.indexOf("rive") !== -1) {
              renderer = "rive";
            }
            const selector = selPath(el, 200);
            if (!selector) {
              markTruncated("renderer selector exceeded bounds");
              continue;
            }
            let roi = { x: 0, y: 0, width: 0, height: 0 };
            try {
              const r = el.getBoundingClientRect();
              if (r) {
                const rx =
                  typeof r.left === "number" ? r.left : typeof r.x === "number" ? r.x : 0;
                const ry =
                  typeof r.top === "number" ? r.top : typeof r.y === "number" ? r.y : 0;
                const rw = typeof r.width === "number" ? r.width : 0;
                const rh = typeof r.height === "number" ? r.height : 0;
                roi = {
                  x: round2(rx),
                  y: round2(ry),
                  width: round2(Math.max(0, rw)),
                  height: round2(Math.max(0, rh)),
                };
              }
            } catch {}
            out.renderers.push({ selector: selector, renderer: renderer, roi: roi });
          } catch {}
        }
        if (rendererCapped || (nodeTotal > 120 && out.renderers.length >= 120)) {
          markTruncated("renderer elements capped at 120");
        }
      }
    }
  } catch {
    addLimitation("renderer probe failed");
  }

  try {
    let crossOrigin = 0;
    if (doc && typeof doc.querySelectorAll === "function") {
      let frames: any = null;
      try {
        frames = doc.querySelectorAll("iframe");
      } catch {
        frames = null;
      }
      if (frames) {
        let frameTotal = 0;
        try {
          frameTotal = Math.max(0, Math.floor(Number(frames.length) || 0));
        } catch {
          frameTotal = 0;
        }
        if (frameTotal > 100) markTruncated("iframe scan capped at 100");
        const flen = Math.min(frameTotal, 100);
        for (let i = 0; i < flen; i++) {
          try {
            const f = frames[i];
            let inaccessible = false;
            try {
              const cd = f.contentDocument;
              if (!cd) inaccessible = true;
              else {
                const titleProbe = cd.title;
                if (titleProbe === undefined && cd.location === undefined) inaccessible = true;
              }
            } catch {
              inaccessible = true;
            }
            if (inaccessible) crossOrigin++;
          } catch {}
        }
      }
    }
    try {
      let framesLen = 0;
      try {
        framesLen = Number(g.frames && g.frames.length) || 0;
      } catch {}
      let iframeCount = 0;
      try {
        iframeCount = Number(doc.querySelectorAll("iframe").length) || 0;
      } catch {}
      if (framesLen > iframeCount) {
        crossOrigin = Math.max(crossOrigin, Math.min(9999, framesLen - iframeCount));
      }
    } catch {}
    out.opaque.crossOriginIframes = Math.max(0, Math.min(9999, crossOrigin));
  } catch {
    addLimitation("cross-origin frame probe failed");
  }

  if (out.truncated && out.limitations.length === 0) {
    addLimitation("recorder data truncated");
  }
  return out;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegNumber(value: unknown): number | null {
  const n = finiteNumber(value);
  return n === null ? null : Math.max(0, n);
}

function clampCount(value: unknown, max: number): number {
  const n = finiteNumber(value);
  if (n === null) return 0;
  return Math.min(max, Math.max(0, Math.floor(n)));
}

const SAFE_CSS_PROP_RE = /^(--[A-Za-z0-9_-]+|[A-Za-z][A-Za-z0-9-]*)$/;
const SAFE_VAR_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$:-]*$/;

function normalizeSchemeSlashes(value: string): string {
  return value.replace(
    /\b([a-z][a-z0-9+.-]*):[\/\\]+/gi,
    function (_match: string, scheme: string): string {
      return String(scheme).toLowerCase() + "://";
    },
  );
}

function stripBareUserInfo(value: string): string {
  return value.replace(
    /(^|[\s"'(\[{=,;])([^\s/@:()\[\]{}=,;'"]+:[^\s/@()\[\]{}=,;'"]*@)/g,
    function (_match: string, prefix: string): string {
      return prefix;
    },
  );
}

function preprocessUrlDetection(value: string): string {
  return stripBareUserInfo(normalizeSchemeSlashes(value));
}

function sanitizeSelector(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return redactMotionLabel(redactUrlsInText(preprocessUrlDetection(value)), max);
}

function sanitizeLabel(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return redactMotionLabel(redactUrlsInText(preprocessUrlDetection(value)), max);
}

function sanitizeStyle(value: unknown, max: number): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  if (typeof value === "number" && !Number.isFinite(value)) return "";
  const text = typeof value === "number" ? String(value) : value;
  return redactMotionStyle(redactCssUrls(preprocessUrlDetection(text)), max);
}

function sanitizeFreeText(value: unknown, max: number): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  return redactMotionText(
    redactUrlsInText(preprocessUrlDetection(String(value))),
    max,
  );
}

function sanitizeOneWaapiRecord(
  item: unknown,
  onCap: (reason: "keyframes" | "props") => void,
): RawWaapiRecord | null {
  if (!isRecord(item)) return null;
  const selector = sanitizeSelector(item.selector, RECORDER_MAX_SELECTOR);
  if (!selector) return null;
  const tag = sanitizeLabel(item.tag, 40).toLowerCase() || "element";
  const animationName =
    typeof item.animationName === "string" ? sanitizeLabel(item.animationName, 120) || null : null;
  const rawKeyframes = Array.isArray(item.keyframes) ? item.keyframes : [];
  if (rawKeyframes.length > RECORDER_MAX_KEYFRAMES) onCap("keyframes");
  const keyframes: RawWaapiRecord["keyframes"] = [];
  const kfLimit = Math.min(rawKeyframes.length, RECORDER_MAX_KEYFRAMES);
  for (let i = 0; i < kfLimit; i++) {
    const rawKf = rawKeyframes[i];
    if (!isRecord(rawKf)) continue;
    const offsetRaw = finiteNumber(rawKf.offset);
    if (offsetRaw === null) continue;
    const offset = Math.min(1, Math.max(0, offsetRaw));
    const easingRaw = rawKf.easing;
    const easing =
      typeof easingRaw === "string" || typeof easingRaw === "number"
        ? sanitizeStyle(easingRaw, RECORDER_MAX_VALUE) || null
        : null;
    const rawProps = isRecord(rawKf.props) ? rawKf.props : {};
    const props: Record<string, string> = {};
    let keys: string[] = [];
    try {
      keys = Object.keys(rawProps);
    } catch {
      keys = [];
    }
    let propCount = 0;
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k]!;
      if (key.length > 80 || !SAFE_CSS_PROP_RE.test(key)) continue;
      if (propCount >= RECORDER_MAX_PROPS) {
        onCap("props");
        break;
      }
      let value: unknown = null;
      try {
        value = rawProps[key];
      } catch {
        continue;
      }
      if (typeof value !== "string" && typeof value !== "number") continue;
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      const clean = sanitizeStyle(value, RECORDER_MAX_VALUE);
      if (!clean && value !== "") continue;
      props[key] = clean;
      propCount++;
    }
    keyframes.push({ offset, easing, props });
  }
  const rawTiming = isRecord(item.timing) ? item.timing : {};
  const easingValue = rawTiming.easing;
  const timing: RawWaapiRecord["timing"] = {
    durationMs: nonNegNumber(rawTiming.durationMs),
    delayMs: nonNegNumber(rawTiming.delayMs),
    iterations: nonNegNumber(rawTiming.iterations),
    direction:
      typeof rawTiming.direction === "string"
        ? sanitizeLabel(rawTiming.direction, 40) || null
        : null,
    fill:
      typeof rawTiming.fill === "string" ? sanitizeLabel(rawTiming.fill, 40) || null : null,
    easing:
      typeof easingValue === "string" || typeof easingValue === "number"
        ? sanitizeStyle(easingValue, RECORDER_MAX_VALUE) || null
        : null,
  };
  const timelineRaw = item.timeline;
  const timeline: RawWaapiRecord["timeline"] =
    timelineRaw === "document" ||
    timelineRaw === "scroll" ||
    timelineRaw === "view" ||
    timelineRaw === "unknown"
      ? timelineRaw
      : "unknown";
  let timelineRange: RawWaapiRecord["timelineRange"] = null;
  if (isRecord(item.timelineRange)) {
    const rawRange = item.timelineRange;
    const startOffset =
      typeof rawRange.startOffset === "string" || typeof rawRange.startOffset === "number"
        ? sanitizeStyle(rawRange.startOffset, RECORDER_MAX_VALUE) || null
        : null;
    const endOffset =
      typeof rawRange.endOffset === "string" || typeof rawRange.endOffset === "number"
        ? sanitizeStyle(rawRange.endOffset, RECORDER_MAX_VALUE) || null
        : null;
    const subjectSelector =
      sanitizeSelector(rawRange.subjectSelector, RECORDER_MAX_SELECTOR) || null;
    timelineRange = { startOffset, endOffset, subjectSelector };
  }
  const pseudoElement =
    typeof item.pseudoElement === "string"
      ? sanitizeLabel(item.pseudoElement, 40) || null
      : null;
  const playState =
    typeof item.playState === "string" ? sanitizeLabel(item.playState, 40) || null : null;
  return {
    selector,
    tag,
    animationName,
    keyframes,
    timing,
    timeline,
    timelineRange,
    pseudoElement,
    playState,
  };
}

function sanitizeWaapiRecordsInner(
  raw: unknown,
  max?: number,
): { records: RawWaapiRecord[]; truncated: boolean; reasons: string[] } {
  try {
    const requested =
      typeof max === "number" && Number.isFinite(max) ? Math.floor(max) : RECORDER_MAX_WAAPI;
    const limit = Math.max(0, Math.min(RECORDER_MAX_WAAPI, requested));
    if (!Array.isArray(raw)) return { records: [], truncated: false, reasons: [] };
    if (limit === 0) {
      return { records: [], truncated: raw.length > 0, reasons: raw.length > 0 ? ["records"] : [] };
    }
    const reasons = new Set<string>();
    let truncated = raw.length > limit;
    if (truncated) reasons.add("records");
    const onCap = (reason: "keyframes" | "props"): void => {
      truncated = true;
      reasons.add(reason);
    };
    const records: RawWaapiRecord[] = [];
    const scanLimit = Math.min(raw.length, Math.max(limit * 4, limit + 100));
    for (let i = 0; i < scanLimit; i++) {
      if (records.length >= limit) {
        truncated = true;
        reasons.add("records");
        break;
      }
      try {
        const record = sanitizeOneWaapiRecord(raw[i], onCap);
        if (record) records.push(record);
      } catch {
        // skip malformed rows
      }
    }
    if (raw.length > scanLimit) {
      truncated = true;
      reasons.add("records");
    }
    return { records, truncated, reasons: Array.from(reasons) };
  } catch {
    return { records: [], truncated: false, reasons: [] };
  }
}

export function sanitizeWaapiRecords(
  raw: unknown,
  max?: number,
): { records: RawWaapiRecord[]; truncated: boolean } {
  const result = sanitizeWaapiRecordsInner(raw, max);
  return { records: result.records, truncated: result.truncated };
}

function sanitizeSnap(raw: unknown, onCap: (message: string) => void): RawGsapTrigger["snap"] {
  if (!isRecord(raw)) return null;
  const rawPoints = Array.isArray(raw.points) ? raw.points : [];
  if (rawPoints.length > 24) onCap("GSAP snap points capped at 24");
  const points: number[] = [];
  for (let i = 0; i < rawPoints.length && points.length < 24; i++) {
    const n = finiteNumber(rawPoints[i]);
    if (n !== null) points.push(n);
  }
  const direction =
    typeof raw.direction === "string" ? sanitizeLabel(raw.direction, 40) || null : null;
  const delayMs = nonNegNumber(raw.delayMs);
  if (points.length === 0 && direction === null && delayMs === null) return null;
  return { points, direction, delayMs };
}

function sanitizeGsapTriggers(
  raw: unknown,
  onCap: (message: string) => void,
): RawGsapTrigger[] {
  if (!Array.isArray(raw)) return [];
  if (raw.length > RECORDER_MAX_GSAP) onCap(`GSAP triggers capped at ${RECORDER_MAX_GSAP}`);
  const out: RawGsapTrigger[] = [];
  const limit = Math.min(raw.length, RECORDER_MAX_GSAP);
  for (let i = 0; i < limit; i++) {
    try {
      const item = raw[i];
      if (!isRecord(item)) continue;
      const selector = sanitizeSelector(item.selector, RECORDER_MAX_SELECTOR);
      if (!selector) continue;
      const rawChildren = Array.isArray(item.children) ? item.children : [];
      if (rawChildren.length > RECORDER_MAX_CHILDREN) {
        onCap(`GSAP timeline children capped at ${RECORDER_MAX_CHILDREN}`);
      }
      const children: RawGsapTrigger["children"] = [];
      const childLimit = Math.min(rawChildren.length, RECORDER_MAX_CHILDREN);
      for (let c = 0; c < childLimit; c++) {
        const rawChild = rawChildren[c];
        if (!isRecord(rawChild)) continue;
        const childSelector = sanitizeSelector(rawChild.selector, RECORDER_MAX_SELECTOR);
        if (!childSelector) continue;
        const rawProps = Array.isArray(rawChild.props) ? rawChild.props : [];
        const props: string[] = [];
        for (let p = 0; p < rawProps.length && props.length < RECORDER_MAX_PROPS; p++) {
          const prop = rawProps[p];
          if (typeof prop !== "string" || prop.length > 80 || !SAFE_VAR_KEY_RE.test(prop)) {
            continue;
          }
          props.push(prop);
        }
        const easeRaw = rawChild.ease;
        const ease =
          typeof easeRaw === "string" ? sanitizeStyle(easeRaw, RECORDER_MAX_VALUE) || null : null;
        const rawTargetSelectors = Array.isArray(rawChild.targetSelectors)
          ? rawChild.targetSelectors
          : [];
        if (rawTargetSelectors.length > RECORDER_MAX_TARGET_SELECTORS) {
          onCap(`GSAP child targets capped at ${RECORDER_MAX_TARGET_SELECTORS}`);
        }
        const targetSelectors: string[] = [];
        for (
          let t = 0;
          t < rawTargetSelectors.length && targetSelectors.length < RECORDER_MAX_TARGET_SELECTORS;
          t++
        ) {
          const targetSelector = sanitizeSelector(
            rawTargetSelectors[t],
            RECORDER_MAX_SELECTOR,
          );
          if (targetSelector && !targetSelectors.includes(targetSelector)) {
            targetSelectors.push(targetSelector);
          }
        }
        const rawTargetCount = nonNegNumber(rawChild.targetCount);
        children.push({
          selector: childSelector,
          ...(targetSelectors.length > 0 ? { targetSelectors } : {}),
          ...(rawTargetCount !== null
            ? { targetCount: Math.min(10000, Math.floor(rawTargetCount)) }
            : {}),
          startTimeMs: nonNegNumber(rawChild.startTimeMs) ?? 0,
          durationMs: nonNegNumber(rawChild.durationMs),
          ease,
          staggerMs: nonNegNumber(rawChild.staggerMs),
          props,
        });
      }
      const rawVars = isRecord(item.vars) ? item.vars : {};
      const vars: Record<string, string> = {};
      let keys: string[] = [];
      try {
        keys = Object.keys(rawVars);
      } catch {
        keys = [];
      }
      let varCount = 0;
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k]!;
        if (key.length > 80 || !SAFE_VAR_KEY_RE.test(key)) continue;
        if (varCount >= RECORDER_MAX_PROPS) {
          onCap("GSAP trigger vars capped at 24");
          break;
        }
        let value: unknown = null;
        try {
          value = rawVars[key];
        } catch {
          continue;
        }
        if (
          typeof value !== "string" &&
          typeof value !== "number" &&
          typeof value !== "boolean"
        ) {
          continue;
        }
        if (typeof value === "number" && !Number.isFinite(value)) continue;
        vars[key] = sanitizeStyle(
          typeof value === "boolean" ? (value ? "true" : "false") : value,
          RECORDER_MAX_VALUE,
        );
        varCount++;
      }
      out.push({
        selector,
        scrub: item.scrub === true,
        pin: item.pin === true,
        startPx: nonNegNumber(item.startPx),
        endPx: nonNegNumber(item.endPx),
        pinSpacingPx: nonNegNumber(item.pinSpacingPx),
        snap: sanitizeSnap(item.snap, onCap),
        timelineId: typeof item.timelineId === "string" ? sanitizeLabel(item.timelineId, 120) || null : null,
        timelinePositionMs: nonNegNumber(item.timelinePositionMs),
        ...(item.childrenTimeBase === "absolute"
          ? { childrenTimeBase: "absolute" as const }
          : item.childrenTimeBase === "relative"
            ? { childrenTimeBase: "relative" as const }
            : {}),
        children,
        vars,
      });
    } catch {
      // skip malformed trigger rows
    }
  }
  return out;
}

function sanitizeRuntimeCapture(
  raw: unknown,
  maxRecords: number,
  maxMutations = 200,
): RawRuntimeCapture {
  const source = isRecord(raw) ? raw : {};
  const limitations: string[] = [];
  let truncated = false;
  const addLimitation = (message: unknown): void => {
    let clean = "";
    try {
      clean = sanitizeFreeText(message, RECORDER_MAX_FREE_TEXT).trim();
    } catch {
      clean = "";
    }
    if (!clean) return;
    if (limitations.includes(clean)) return;
    if (limitations.length >= RECORDER_MAX_LIMITATIONS) {
      truncated = true;
      return;
    }
    limitations.push(clean);
  };
  const markCap = (message: string): void => {
    truncated = true;
    addLimitation(message);
  };
  try {
    if (Array.isArray(source.limitations)) {
      const lim = source.limitations;
      for (
        let i = 0;
        i < lim.length && i < RECORDER_MAX_LIMITATIONS && limitations.length < RECORDER_MAX_LIMITATIONS;
        i++
      ) {
        if (typeof lim[i] === "string") addLimitation(lim[i]);
      }
      if (lim.length > RECORDER_MAX_LIMITATIONS) {
        truncated = true;
        addLimitation(`motion recorder limitations capped at ${RECORDER_MAX_LIMITATIONS}`);
      }
    }
    if (source.truncated === true) truncated = true;
    const waapiResult = sanitizeWaapiRecordsInner(source.waapi, maxRecords);
    if (waapiResult.truncated) {
      const clampedLimit = Math.min(
        RECORDER_MAX_WAAPI,
        Math.max(0, Math.floor(Number.isFinite(maxRecords) ? maxRecords : RECORDER_MAX_WAAPI)),
      );
      if (waapiResult.reasons.indexOf("records") !== -1) {
        markCap(`WAAPI records capped at ${clampedLimit}`);
      }
      if (waapiResult.reasons.indexOf("keyframes") !== -1) {
        markCap(`WAAPI keyframes capped at ${RECORDER_MAX_KEYFRAMES}`);
      }
      if (waapiResult.reasons.indexOf("props") !== -1) {
        markCap(`WAAPI keyframe properties capped at ${RECORDER_MAX_PROPS}`);
      }
      if (waapiResult.reasons.length === 0) markCap("WAAPI records truncated");
      truncated = true;
    }

    const gsap = sanitizeGsapTriggers(source.gsap, markCap);

    const rawIo = Array.isArray(source.io) ? source.io : [];
    if (rawIo.length > 120) markCap("IntersectionObserver records capped at 120");
    const io: RawRuntimeCapture["io"] = [];
    for (let i = 0; i < rawIo.length && io.length < 120; i++) {
      const row = rawIo[i];
      if (!isRecord(row)) continue;
      const selector = sanitizeSelector(row.selector, RECORDER_MAX_SELECTOR);
      if (!selector) continue;
      const threshold: number[] = [];
      if (Array.isArray(row.threshold)) {
        if (row.threshold.length > 8) markCap("IntersectionObserver thresholds capped at 8");
        for (let t = 0; t < row.threshold.length && threshold.length < 8; t++) {
          const n = finiteNumber(row.threshold[t]);
          if (n !== null) threshold.push(Math.min(1, Math.max(0, n)));
        }
      }
      const rootMargin =
        typeof row.rootMargin === "string"
          ? sanitizeStyle(row.rootMargin, RECORDER_MAX_VALUE) || null
          : null;
      io.push({ selector, threshold, rootMargin });
    }

    const mutationCap =
      Number.isFinite(maxMutations) && maxMutations > 0
        ? Math.min(20_000, Math.max(1, Math.floor(maxMutations)))
        : 200;
    const rawMutations = Array.isArray(source.mutations) ? source.mutations : [];
    if (rawMutations.length > mutationCap) {
      markCap(`mutation events capped at ${mutationCap}`);
    }
    const mutations: RawRuntimeCapture["mutations"] = [];
    for (
      let i = 0;
      i < rawMutations.length && mutations.length < mutationCap;
      i++
    ) {
      const row = rawMutations[i];
      if (!isRecord(row)) continue;
      const kind = typeof row.kind === "string" ? sanitizeLabel(row.kind, 40) : "";
      if (kind !== "characterData" && kind !== "childList" && kind !== "attributes") continue;
      const selector = sanitizeSelector(row.selector, RECORDER_MAX_SELECTOR);
      if (!selector) continue;
      const atMs = nonNegNumber(row.atMs);
      if (atMs === null) continue;
      mutations.push({ kind, selector, atMs });
    }

    const rawVT = Array.isArray(source.viewTransitions) ? source.viewTransitions : [];
    if (rawVT.length > 40) markCap("view transition events capped at 40");
    const viewTransitions: RawRuntimeCapture["viewTransitions"] = [];
    for (let i = 0; i < rawVT.length && viewTransitions.length < 40; i++) {
      const row = rawVT[i];
      if (!isRecord(row)) continue;
      const atMs = nonNegNumber(row.atMs);
      if (atMs === null) continue;
      const kind = typeof row.kind === "string" ? sanitizeLabel(row.kind, 40) : "view-transition";
      const selector = sanitizeSelector(row.selector, RECORDER_MAX_SELECTOR) || null;
      viewTransitions.push({ atMs, kind: kind || "view-transition", selector });
    }

    const rawRoutes = Array.isArray(source.routeChanges) ? source.routeChanges : [];
    if (rawRoutes.length > 40) markCap("route change events capped at 40");
    const routeChanges: RawRuntimeCapture["routeChanges"] = [];
    for (let i = 0; i < rawRoutes.length && routeChanges.length < 40; i++) {
      const row = rawRoutes[i];
      if (!isRecord(row)) continue;
      const atMs = nonNegNumber(row.atMs);
      if (atMs === null) continue;
      if (typeof row.from !== "string" || typeof row.to !== "string") continue;
      const from = sanitizeSelector(row.from, RECORDER_MAX_SELECTOR);
      const to = sanitizeSelector(row.to, RECORDER_MAX_SELECTOR);
      routeChanges.push({ atMs, from, to });
    }

    const rawRenderers = Array.isArray(source.renderers) ? source.renderers : [];
    if (rawRenderers.length > 120) markCap("renderer elements capped at 120");
    const renderers: RawRuntimeCapture["renderers"] = [];
    const rendererSet = new Set(["canvas-2d", "webgl", "lottie", "rive", "video", "unknown"]);
    for (let i = 0; i < rawRenderers.length && renderers.length < 120; i++) {
      const row = rawRenderers[i];
      if (!isRecord(row)) continue;
      const selector = sanitizeSelector(row.selector, RECORDER_MAX_SELECTOR);
      if (!selector) continue;
      const rendererRaw = row.renderer;
      const renderer =
        typeof rendererRaw === "string" && rendererSet.has(rendererRaw)
          ? (rendererRaw as RawRuntimeCapture["renderers"][number]["renderer"])
          : "unknown";
      const rawRoi = isRecord(row.roi) ? row.roi : {};
      const roi = {
        x: finiteNumber(rawRoi.x) ?? 0,
        y: finiteNumber(rawRoi.y) ?? 0,
        width: nonNegNumber(rawRoi.width) ?? 0,
        height: nonNegNumber(rawRoi.height) ?? 0,
      };
      renderers.push({ selector, renderer, roi });
    }

    const rawOpaque = isRecord(source.opaque) ? source.opaque : {};
    const opaque = {
      crossOriginIframes: clampCount(rawOpaque.crossOriginIframes, 9999),
      workers: clampCount(rawOpaque.workers, 9999),
      offscreenCanvases: clampCount(rawOpaque.offscreenCanvases, 9999),
    };

    if (truncated && limitations.length === 0) {
      addLimitation("motion recorder capture truncated");
    }

    return {
      waapi: waapiResult.records,
      gsap,
      io,
      mutations,
      viewTransitions,
      routeChanges,
      renderers,
      opaque,
      truncated,
      limitations,
    };
  } catch {
    return {
      waapi: [],
      gsap: [],
      io: [],
      mutations: [],
      viewTransitions: [],
      routeChanges: [],
      renderers: [],
      opaque: { crossOriginIframes: 0, workers: 0, offscreenCanvases: 0 },
      truncated: true,
      limitations: ["motion recorder capture normalization failed"],
    };
  }
}

const RESET_SNIPPET = function (arg: { key: string }): void {
  const g = globalThis as any;
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  let state: any = null;
  try {
    state = key ? g[key] : null;
  } catch {
    state = null;
  }
  if (!state) return;
  try {
    if (Array.isArray(state.invocations)) state.invocations.length = 0;
  } catch {}
  try {
    state.__animationMap = null;
  } catch {}
  try {
    if (Array.isArray(state.io)) state.io.length = 0;
  } catch {}
  try {
    if (Array.isArray(state.mutations)) state.mutations.length = 0;
  } catch {}
  try {
    if (Array.isArray(state.viewTransitions)) state.viewTransitions.length = 0;
  } catch {}
  try {
    if (Array.isArray(state.routeChanges)) state.routeChanges.length = 0;
  } catch {}
  try {
    if (state.opaque) {
      state.opaque.workers = 0;
      state.opaque.offscreenCanvases = 0;
      state.opaque.crossOriginIframes = 0;
    }
  } catch {}
  try {
    if (Array.isArray(state.limitations)) state.limitations.length = 0;
  } catch {}
  try {
    state.truncated = false;
  } catch {}
  try {
    state.lastHref = "";
  } catch {}
};

const CLEANUP_SNIPPET = function (arg: { key: string }): void {
  const g = globalThis as any;
  const key = arg && typeof arg.key === "string" ? arg.key : "";
  let state: any = null;
  try {
    state = key ? g[key] : null;
  } catch {
    state = null;
  }
  try {
    if (key) delete g[key];
  } catch {}
  try {
    const list = g.__aww_rec_states;
    if (Array.isArray(list) && state) {
      const idx = list.indexOf(state);
      if (idx !== -1) list.splice(idx, 1);
      if (list.length === 0) {
        try {
          if (typeof state.__restoreHooks === "function") state.__restoreHooks();
          else if (typeof state.__disconnect === "function") state.__disconnect();
        } catch {}
        try {
          delete g.__aww_rec_states;
        } catch {}
        try {
          delete g.__aww_rec_hooks_installed;
        } catch {}
      }
    }
  } catch {}
};

function addCaptureLimitation(capture: RawRuntimeCapture, message: unknown): void {
  try {
    const clean = sanitizeFreeText(message, RECORDER_MAX_FREE_TEXT).trim();
    if (!clean || capture.limitations.includes(clean)) return;
    if (capture.limitations.length >= RECORDER_MAX_LIMITATIONS) {
      capture.truncated = true;
      return;
    }
    capture.limitations.push(clean);
  } catch {
    // ignore malformed limitation strings
  }
}

function makeRecorderKey(): string {
  return "__aww_rec_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function clampMaxRecords(value: unknown): number {
  const n = finiteNumber(value);
  if (n === null) return RECORDER_MAX_WAAPI;
  return Math.max(1, Math.min(RECORDER_MAX_WAAPI, Math.floor(n)));
}

const RECORDER_OP_TIMEOUT_MS = 2000;
const RECORDER_CLEANUP_TIMEOUT_MS = 1000;

function withRecorderTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const limit = Math.max(10, Math.floor(ms));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("timeout: " + label));
    }, limit);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function installMotionClock(page: any): Promise<boolean> {
  try {
    if (!page || !page.clock || typeof page.clock.install !== "function") return false;
    await withRecorderTimeout(
      Promise.resolve(page.clock.install()),
      RECORDER_OP_TIMEOUT_MS,
      "motion clock install",
    );
    return true;
  } catch {
    return false;
  }
}

export async function installMotionRecorder(
  page: any,
  opts?: { cdp?: boolean; clock?: boolean; maxRecords?: number; maxMutations?: number },
): Promise<MotionRecorderSession> {
  const maxRecords = clampMaxRecords(opts?.maxRecords);
  const maxMutationsRaw = Number(opts?.maxMutations);
  const maxMutations = Math.max(
    1,
    Math.min(
      20_000,
      Number.isFinite(maxMutationsRaw) && maxMutationsRaw > 0
        ? Math.floor(maxMutationsRaw)
        : 200,
    ),
  );
  const key = makeRecorderKey();
  const extraLimitations: string[] = [];
  let cdpSession: CdpAnimationSession | null = null;
  let cdpAttached = false;

  if (opts?.clock) {
    const clockOk = await installMotionClock(page);
    if (!clockOk) extraLimitations.push("clock-unavailable");
  }
  if (opts?.cdp) {
    const attachPromise = Promise.resolve().then(() => attachCdpAnimations(page, RECORDER_MAX_CDP));
    try {
      cdpSession = await withRecorderTimeout(
        attachPromise,
        RECORDER_OP_TIMEOUT_MS,
        "CDP animation attach",
      );
    } catch {
      void attachPromise.then(
        (lateSession) => {
          try {
            const pending = lateSession?.dispose?.();
            if (pending && typeof (pending as Promise<unknown>).catch === "function") {
              (pending as Promise<unknown>).catch(() => undefined);
            }
          } catch {}
        },
        () => undefined,
      );
      cdpSession = null;
    }
    cdpAttached = cdpSession !== null;
    if (!cdpAttached) extraLimitations.push("cdp-unavailable");
  }

  let initFailed = false;
  try {
    if (page && typeof page.addInitScript === "function") {
      await withRecorderTimeout(
        Promise.resolve(
          page.addInitScript(MOTION_RECORDER_INIT_SNIPPET, {
            key,
            maxRecords,
            maxMutations,
          }),
        ),
        RECORDER_OP_TIMEOUT_MS,
        "recorder init script",
      );
    } else {
      initFailed = true;
    }
  } catch {
    initFailed = true;
  }
  try {
    if (page && typeof page.evaluate === "function") {
      await withRecorderTimeout(
        Promise.resolve(
          page.evaluate(MOTION_RECORDER_INIT_SNIPPET, {
            key,
            maxRecords,
            maxMutations,
          }),
        ),
        RECORDER_OP_TIMEOUT_MS,
        "recorder init",
      );
    } else {
      initFailed = true;
    }
  } catch {
    initFailed = true;
  }
  if (initFailed) extraLimitations.push("recorder init script failed");

  const session: MotionRecorderSession = {
    cdp: cdpSession,
    async read(): Promise<RawRuntimeCapture> {
      try {
        const waitForPending = cdpSession ? (cdpSession as any).__waitForPending : null;
        if (typeof waitForPending === "function") {
          await withRecorderTimeout(
            Promise.resolve(waitForPending()),
            RECORDER_CLEANUP_TIMEOUT_MS,
            "CDP pending events",
          );
        }
      } catch {}
      let raw: unknown = null;
      let readError = "";
      try {
        if (page && typeof page.evaluate === "function") {
          raw = await withRecorderTimeout(
            Promise.resolve(
              page.evaluate(MOTION_RECORDER_READ_SNIPPET, {
                key,
                maxRecords,
                maxMutations,
              }),
            ),
            RECORDER_OP_TIMEOUT_MS,
            "recorder read",
          );
        } else {
          readError = "page.evaluate unavailable";
        }
      } catch (err) {
        try {
          const message = err instanceof Error ? err.message : String(err);
          readError = sanitizeFreeText(message, 200);
        } catch {
          readError = "recorder read failed";
        }
      }
      const capture = sanitizeRuntimeCapture(raw, maxRecords, maxMutations);
      try {
        if (readError) {
          capture.truncated = true;
          addCaptureLimitation(capture, "recorder read failed: " + readError);
        }
        if (cdpSession) {
          const capHit = (cdpSession as any).__capHit;
          if (typeof capHit === "function" && capHit()) {
            capture.truncated = true;
            const cap = (cdpSession as any).__cap;
            addCaptureLimitation(
              capture,
              `CDP animation events capped at ${typeof cap === "number" ? cap : RECORDER_MAX_CDP}`,
            );
          }
        }
        for (const limitation of extraLimitations) {
          addCaptureLimitation(capture, limitation);
        }
      } catch {}
      return capture;
    },
    async reset(): Promise<void> {
      try {
        if (cdpSession) {
          const resetHook = (cdpSession as any).__reset;
          if (typeof resetHook === "function") resetHook();
          cdpSession.events.length = 0;
        }
      } catch {}
      try {
        if (page && typeof page.evaluate === "function") {
          await withRecorderTimeout(
            Promise.resolve(page.evaluate(RESET_SNIPPET, { key })),
            RECORDER_CLEANUP_TIMEOUT_MS,
            "recorder reset",
          );
        }
      } catch {}
    },
    async dispose(): Promise<void> {
      const tasks: Promise<unknown>[] = [];
      try {
        if (cdpSession) {
          tasks.push(
            withRecorderTimeout(
              Promise.resolve(cdpSession.dispose()),
              RECORDER_CLEANUP_TIMEOUT_MS,
              "CDP dispose",
            ).catch(() => undefined),
          );
        }
      } catch {}
      // Playwright addInitScript registrations cannot be unregistered; cleanup
      // restores current-document hooks and removes the state key/markers.
      try {
        if (page && typeof page.evaluate === "function") {
          tasks.push(
            withRecorderTimeout(
              Promise.resolve(page.evaluate(CLEANUP_SNIPPET, { key })),
              RECORDER_CLEANUP_TIMEOUT_MS,
              "recorder cleanup",
            ).catch(() => undefined),
          );
        }
      } catch {}
      try {
        await Promise.allSettled(tasks);
      } catch {}
    },
  };
  return session;
}
