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

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function nonNegOrNull(value: unknown): number | null {
  const n = finiteNumber(value);
  return n === null ? null : Math.max(0, n);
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
    const parsedMax =
      typeof max === "number" && Number.isFinite(max) ? Math.floor(max) : CDP_EVENT_DEFAULT_MAX;
    const limit = Math.max(0, parsedMax);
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

    const limit =
      typeof maxEvents === "number" && Number.isFinite(maxEvents)
        ? Math.max(0, Math.floor(maxEvents))
        : CDP_EVENT_DEFAULT_MAX;
    const events: CdpAnimationEvent[] = [];
    const push = (mapped: unknown): void => {
      try {
        if (events.length >= limit) return;
        const reduced = reduceCdpEvents([mapped], 1);
        if (reduced[0]) events.push(reduced[0]);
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

    let disposed = false;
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
