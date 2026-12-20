import { redactMotionLabel, redactMotionStyle } from "./motion-evidence.js";

export interface CdpAnimationEvent {
  id: string;
  kind: "created" | "started" | "updated" | "canceled";
  type: string | null;
  name: string | null;
  playState: string | null;
  currentTimeMs: number | null;
  durationMs: number | null;
  easing: string | null;
  targetSelector: string | null;
}

export interface CdpAnimationSession {
  events: CdpAnimationEvent[];
  seek(animationId: string, currentTimeMs: number): Promise<boolean>;
  pause(animationIds: string[]): Promise<boolean>;
  dispose(): Promise<void>;
}

const CDP_EVENT_DEFAULT_MAX = 200;
const CDP_KINDS = new Set<CdpAnimationEvent["kind"]>([
  "created",
  "started",
  "updated",
  "canceled",
]);

// Runs in the page through Runtime.callFunctionOn with `this` bound to the
// resolved target node. Kept as a string because the CDP protocol accepts a
// function declaration, not a live function reference.
const CDP_SELECTOR_FUNCTION = `function () {
  var MAX_SIBLING_STEPS = 4096;
  function nthOfTypeSuffix(node) {
    var tagName = String(node.tagName || "");
    var index = 1;
    var hasSibling = false;
    var hasSiblingApi = false;
    try {
      hasSiblingApi = node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch (e) {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      var prev = null;
      try { prev = node.previousElementSibling; } catch (e) { prev = null; }
      var steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) { index++; hasSibling = true; }
        try { prev = prev.previousElementSibling; } catch (e) { prev = null; }
        steps++;
      }
      if (!hasSibling) {
        var next = null;
        try { next = node.nextElementSibling; } catch (e) { next = null; }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) { hasSibling = true; break; }
          try { next = next.nextElementSibling; } catch (e) { next = null; }
          steps++;
        }
      }
    } else {
      var found = false;
      var sameBefore = 0;
      var steps2 = 0;
      try {
        var parent = node.parentElement;
        if (parent) {
          var kids = parent.children;
          var total = kids ? Number(kids.length) || 0 : 0;
          for (var i = 0; i < total; i++) {
            if (steps2 >= MAX_SIBLING_STEPS) return null;
            var kid = kids[i];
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
            steps2++;
          }
          if (!found) return null;
        }
      } catch (e) {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  function selPath(el) {
    var parts = [];
    var node = el;
    var depth = 0;
    while (node) {
      if (depth >= 64) return "";
      var suffix = nthOfTypeSuffix(node);
      if (suffix === null) return "";
      var tag = String(node.tagName || "*").toLowerCase();
      parts.unshift(tag + suffix);
      node = node.parentElement;
      depth++;
    }
    var path = parts.join(">");
    return path.length > 200 ? "" : path;
  }
  try { return selPath(this); } catch (e) { return ""; }
}`;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function positiveNodeId(value: unknown): number | null {
  const n = finiteNumber(value);
  if (n === null || n <= 0 || !Number.isInteger(n)) return null;
  return n;
}

function labelOrNull(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const clean = redactMotionLabel(value, max);
  return clean || null;
}

function styleOrNull(value: unknown, max: number): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const clean = redactMotionStyle(value, max).trim();
  return clean || null;
}

function selectorFrom(raw: Record<string, unknown>): string | null {
  if (typeof raw.targetSelector === "string") {
    const clean = redactMotionLabel(raw.targetSelector, 200);
    if (clean) return clean;
  }
  const source = isObject(raw.source) ? raw.source : null;
  const target = source && isObject(source.target) ? source.target : null;
  if (target && typeof target.selector === "string") {
    const clean = redactMotionLabel(target.selector, 200);
    if (clean) return clean;
  }
  if (typeof raw.target === "string") {
    const clean = redactMotionLabel(raw.target, 200);
    if (clean) return clean;
  }
  if (isObject(raw.target) && typeof raw.target.selector === "string") {
    const clean = redactMotionLabel(raw.target.selector, 200);
    if (clean) return clean;
  }
  return null;
}

function reduceCdpEvent(raw: unknown): CdpAnimationEvent | null {
  if (!isObject(raw)) return null;
  let idRaw: unknown = raw.id;
  if (typeof idRaw === "number" && Number.isFinite(idRaw)) idRaw = String(idRaw);
  if (typeof idRaw !== "string") return null;
  const id = redactMotionLabel(idRaw, 120);
  if (!id) return null;
  const kindRaw = raw.kind;
  let kind: CdpAnimationEvent["kind"];
  if (typeof kindRaw === "string" && CDP_KINDS.has(kindRaw as CdpAnimationEvent["kind"])) {
    kind = kindRaw as CdpAnimationEvent["kind"];
  } else if (
    raw.playState !== undefined ||
    raw.currentTime !== undefined ||
    raw.currentTimeMs !== undefined ||
    raw.source !== undefined ||
    raw.keyframes !== undefined
  ) {
    kind = "updated";
  } else {
    kind = "created";
  }
  const source = isObject(raw.source) ? raw.source : null;
  const currentTime =
    finiteNumber(raw.currentTimeMs) ?? finiteNumber(raw.currentTime) ?? null;
  const duration =
    finiteNumber(raw.durationMs) ??
    (source ? finiteNumber(source.duration) : null) ??
    finiteNumber(raw.duration);
  const easingRaw =
    raw.easing !== undefined ? raw.easing : source ? source.easing : undefined;
  return {
    id,
    kind,
    type: labelOrNull(raw.type, 120),
    name: labelOrNull(raw.name, 120),
    playState: labelOrNull(raw.playState, 40),
    currentTimeMs: currentTime === null ? null : Math.max(0, currentTime),
    durationMs: duration === null ? null : Math.max(0, duration),
    easing: styleOrNull(easingRaw, 120),
    targetSelector: selectorFrom(raw),
  };
}

export function reduceCdpEvents(raw: unknown[], max?: number): CdpAnimationEvent[] {
  try {
    const requested =
      typeof max === "number" && Number.isFinite(max) ? Math.floor(max) : CDP_EVENT_DEFAULT_MAX;
    const limit = Math.max(0, Math.min(CDP_EVENT_DEFAULT_MAX, requested));
    if (!Array.isArray(raw) || limit === 0) return [];
    const out: CdpAnimationEvent[] = [];
    const scanLimit = Math.min(raw.length, Math.max(limit, 5000));
    for (let i = 0; i < scanLimit && out.length < limit; i++) {
      try {
        const event = reduceCdpEvent(raw[i]);
        if (event) out.push(event);
      } catch {
        // skip malformed events
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function attachCdpAnimations(
  page: any,
  maxEvents?: number,
): Promise<CdpAnimationSession | null> {
  let cdp: any = null;
  try {
    if (!page || typeof page.context !== "function") return null;
    const context = page.context();
    if (!context || typeof context.newCDPSession !== "function") return null;
    cdp = await context.newCDPSession(page);
    if (!cdp || typeof cdp.send !== "function") return null;
    await cdp.send("Animation.enable");
    try {
      await cdp.send("DOM.enable");
    } catch {
      // DOM.resolveNode is still attempted; failure just leaves selectors null.
    }

    const requested =
      typeof maxEvents === "number" && Number.isFinite(maxEvents)
        ? Math.floor(maxEvents)
        : CDP_EVENT_DEFAULT_MAX;
    const limit = Math.max(0, Math.min(CDP_EVENT_DEFAULT_MAX, requested));
    const events: CdpAnimationEvent[] = [];
    const pending = new Set<Promise<void>>();
    const nodeSelectorCache = new Map<number, Promise<string | null>>();
    let capHit = false;
    let disposed = false;

    const resolveNodeSelector = (backendNodeId: number): Promise<string | null> => {
      const cached = nodeSelectorCache.get(backendNodeId);
      if (cached) return cached;
      const promise = (async (): Promise<string | null> => {
        try {
          if (!cdp || typeof cdp.send !== "function") return null;
          const resolved = await cdp.send("DOM.resolveNode", { backendNodeId });
          const objectId =
            resolved &&
            isObject(resolved.object) &&
            typeof resolved.object.objectId === "string"
              ? resolved.object.objectId
              : null;
          if (!objectId) return null;
          const result = await cdp.send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: CDP_SELECTOR_FUNCTION,
            returnByValue: true,
          });
          const value =
            result && isObject(result.result) ? result.result.value : undefined;
          if (typeof value !== "string" || !value) return null;
          const clean = redactMotionLabel(value, 200);
          return clean || null;
        } catch {
          return null;
        }
      })();
      nodeSelectorCache.set(backendNodeId, promise);
      return promise;
    };

    const trackPending = (promise: Promise<void>): void => {
      pending.add(promise);
      const cleanup = (): void => {
        pending.delete(promise);
      };
      promise.then(cleanup, cleanup);
    };

    const push = (mapped: unknown): void => {
      try {
        if (events.length >= limit) {
          capHit = true;
          return;
        }
        const mappedObj = isObject(mapped) ? mapped : {};
        const source = isObject(mappedObj.source) ? mappedObj.source : null;
        const backendNodeId = source ? positiveNodeId(source.backendNodeId) : null;
        const viewTimeline =
          source && isObject(source.viewOrScrollTimeline) ? source.viewOrScrollTimeline : null;
        const subjectNodeId = viewTimeline ? positiveNodeId(viewTimeline.subjectNodeId) : null;
        const reduced = reduceCdpEvents([mapped], 1);
        const event = reduced[0];
        if (!event) return;
        events.push(event);
        if (!event.targetSelector && (backendNodeId !== null || subjectNodeId !== null)) {
          const task = (async (): Promise<void> => {
            try {
              let selector: string | null = null;
              if (backendNodeId !== null) selector = await resolveNodeSelector(backendNodeId);
              if (!selector && subjectNodeId !== null) {
                selector = await resolveNodeSelector(subjectNodeId);
              }
              if (selector && !disposed) {
                try {
                  event.targetSelector = selector;
                } catch {
                  // event object may have been frozen by an unexpected host
                }
              }
            } catch {
              // selector resolution is best-effort
            }
          })();
          trackPending(task);
        }
      } catch {
        // never let event mapping break the page session
      }
    };

    const listen = (eventName: string, mapper: (params: Record<string, unknown>) => unknown): void => {
      try {
        if (typeof cdp.on !== "function") return;
        cdp.on(eventName, (params: unknown) => {
          try {
            const obj = isObject(params) ? params : {};
            push(mapper(obj));
          } catch {
            // ignore malformed event payloads
          }
        });
      } catch {
        // unsupported event subscription is non-fatal
      }
    };
    listen("Animation.animationCreated", (p) => ({ id: p.id, kind: "created" }));
    listen("Animation.animationStarted", (p) => {
      const animation = isObject(p.animation) ? p.animation : p;
      return Object.assign({}, animation, { kind: "started" });
    });
    listen("Animation.animationUpdated", (p) => {
      const animation = isObject(p.animation) ? p.animation : p;
      return Object.assign({}, animation, { kind: "updated" });
    });
    listen("Animation.animationCanceled", (p) => ({ id: p.id, kind: "canceled" }));

    const waitForPending = async (): Promise<void> => {
      try {
        if (pending.size === 0) return;
        const snapshot = Array.from(pending);
        await Promise.race([
          Promise.allSettled(snapshot),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 250);
            try {
              if (timer && typeof (timer as any).unref === "function") (timer as any).unref();
            } catch {
              // ignore unref support differences
            }
          }),
        ]);
      } catch {
        // pending target resolution is best-effort
      }
    };

    const session: CdpAnimationSession = {
      events,
      async seek(animationId: string, currentTimeMs: number): Promise<boolean> {
        try {
          if (disposed) return false;
          if (typeof animationId !== "string" || !animationId.trim()) return false;
          if (typeof currentTimeMs !== "number" || !Number.isFinite(currentTimeMs)) return false;
          await cdp.send("Animation.seekAnimations", {
            animations: [animationId],
            currentTime: Math.max(0, currentTimeMs),
          });
          return true;
        } catch {
          return false;
        }
      },
      async pause(animationIds: string[]): Promise<boolean> {
        try {
          if (disposed || !Array.isArray(animationIds)) return false;
          const ids = animationIds
            .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            .slice(0, 200);
          if (ids.length === 0) return false;
          await cdp.send("Animation.setPaused", { animations: ids, paused: true });
          return true;
        } catch {
          return false;
        }
      },
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        try {
          await cdp.send("Animation.disable");
        } catch {
          // ignore disable failures
        }
        try {
          if (typeof cdp.detach === "function") await cdp.detach();
        } catch {
          // ignore detach failures
        }
      },
    };
    const resetSession = (): void => {
      capHit = false;
      try {
        events.length = 0;
      } catch {}
    };
    try {
      Object.defineProperties(session, {
        __capHit: {
          value: () => capHit,
          enumerable: false,
          configurable: true,
        },
        __cap: {
          value: limit,
          enumerable: false,
          configurable: true,
        },
        __waitForPending: {
          value: waitForPending,
          enumerable: false,
          configurable: true,
        },
        __reset: {
          value: resetSession,
          enumerable: false,
          configurable: true,
        },
      });
    } catch {
      // optional internal metadata only
    }
    return session;
  } catch {
    try {
      if (cdp && typeof cdp.detach === "function") await cdp.detach();
    } catch {
      // ignore cleanup failure
    }
    return null;
  }
}
