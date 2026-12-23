// Paired prefers-reduced-motion observation. Runs a bounded second capture
// under `prefers-reduced-motion: reduce` and summarizes motion presence in a
// MotionVariant. Counts only: no tracks are fabricated from the variant.

import {
  redactMotionText,
  type MotionGapCode,
  type MotionVariant,
} from "./motion-evidence.js";
import { buildMotionEvidenceGraph } from "./motion-graph.js";
import { installMotionRecorder, type MotionRecorderSession } from "./motion-recorder.js";
import { captureScrollEvidence } from "./motion-scroll.js";
import { installSnippetShims, type WaitStrategy } from "./structure.js";
import { resolveViewport, type ViewportName } from "./viewport.js";

export interface ReducedMotionCounts {
  trackCount: number;
  triggerCount: number;
  interactionCount: number;
}

export interface ReducedMotionVariantResult {
  variant: MotionVariant;
  limitations: string[];
}

export interface ReducedMotionCaptureOptions {
  url: string;
  baseline: ReducedMotionCounts;
  /** Reuse an existing Playwright browser; otherwise `loader` launches one. */
  browser?: any;
  viewport?: ViewportName;
  waitStrategy?: WaitStrategy;
  /** Overall paired-observation budget (clamped 1000..12000 ms). */
  timeoutMs?: number;
  loader?: () => Promise<any>;
  proxyServer?: string;
  /** Extra local scripts to install before navigation (e.g. benchmark GSAP). */
  initScriptPaths?: string[];
  /** True when the baseline itself was captured under reduced motion. */
  baselineReducedMotion?: boolean;
  /** Bounded scroll sweep depth for the paired observation (default 4). */
  maxPositions?: number;
  /** Initial settle before the paired sweep (default 250 ms). */
  settleMs?: number;
}

const VARIANT_VALUE = "prefers-reduced-motion: reduce";
const CLEANUP_MS = 1000;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

const uniqueGaps = (gaps: MotionGapCode[]): MotionGapCode[] => Array.from(new Set(gaps));

export function summarizeReducedMotionVariant(
  baseline: ReducedMotionCounts,
  observed: ReducedMotionCounts | null,
  opts?: { baselineReducedMotion?: boolean; failed?: boolean },
): MotionVariant {
  const base: ReducedMotionCounts = {
    trackCount: count(baseline?.trackCount),
    triggerCount: count(baseline?.triggerCount),
    interactionCount: count(baseline?.interactionCount),
  };
  const seen: ReducedMotionCounts = {
    trackCount: count(observed?.trackCount),
    triggerCount: count(observed?.triggerCount),
    interactionCount: count(observed?.interactionCount),
  };
  const gaps: MotionGapCode[] = [];
  let motion: MotionVariant["motion"] = "unknown";

  if (opts?.baselineReducedMotion) {
    // No normal-motion baseline to compare against; report the baseline counts
    // honestly and keep motion unknown rather than claiming a reduction.
    gaps.push("verification-partial");
    return {
      kind: "reducedMotion",
      value: VARIANT_VALUE,
      motion,
      trackCount: base.trackCount,
      triggerCount: base.triggerCount,
      interactionCount: base.interactionCount,
      gaps: uniqueGaps(gaps),
    };
  }

  if (opts?.failed || !observed) {
    gaps.push("verification-partial");
    return {
      kind: "reducedMotion",
      value: VARIANT_VALUE,
      motion,
      trackCount: 0,
      triggerCount: 0,
      interactionCount: 0,
      gaps: uniqueGaps(gaps),
    };
  }

  const baseMotion = base.trackCount + base.triggerCount;
  const seenMotion = seen.trackCount + seen.triggerCount;
  if (baseMotion === 0 && base.interactionCount > 0) {
    // Interactions were not re-probed in the reduced-motion observation.
    gaps.push("verification-partial");
  } else if (seenMotion === 0) {
    motion = "none";
  } else if (baseMotion > 0 && seenMotion < baseMotion) {
    motion = "reduced";
  } else {
    motion = "same";
    if (baseMotion > 0 || seenMotion > 0) gaps.push("reduced-motion-absent");
  }

  return {
    kind: "reducedMotion",
    value: VARIANT_VALUE,
    motion,
    trackCount: seen.trackCount,
    triggerCount: seen.triggerCount,
    interactionCount: seen.interactionCount,
    gaps: uniqueGaps(gaps),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  const limit = Math.max(10, Math.floor(ms));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(label + " timed out"))), limit);
    timer.unref?.();
    Promise.resolve(promise).then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

function runBoundedCleanup(fn: () => any, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, Math.max(10, Math.floor(ms)));
    timer.unref?.();
    try {
      Promise.resolve()
        .then(fn)
        .then(done, done);
    } catch {
      done();
    }
  });
}

function lateCleanup(promise: Promise<any>, cleanup: (value: any) => unknown): void {
  void promise.then(
    (value) => {
      try {
        const pending = cleanup(value) as Promise<unknown> | undefined;
        if (pending && typeof pending.then === "function") {
          pending.then(undefined, () => undefined);
        }
      } catch {}
    },
    () => undefined,
  );
}

/**
 * Capture a paired reduced-motion observation and summarize it. Never throws:
 * any failure or timeout degrades to `motion: "unknown"` with an honest gap
 * and limitation while respecting the overall budget and cleanup.
 */
export async function captureReducedMotionVariant(
  opts: ReducedMotionCaptureOptions,
): Promise<ReducedMotionVariantResult> {
  const budget = Math.max(1000, Math.min(12_000, Math.floor(opts.timeoutMs ?? 6000)));
  const startedAt = Date.now();
  const remaining = (): number => Math.max(200, budget - (Date.now() - startedAt));
  const limitations: string[] = [];
  const addLimitation = (message: unknown): void => {
    const clean = redactMotionText(String(message ?? ""), 240).trim();
    if (clean && !limitations.includes(clean) && limitations.length < 10) limitations.push(clean);
  };
  const failedResult = (message: string): ReducedMotionVariantResult => {
    addLimitation(message);
    return {
      variant: summarizeReducedMotionVariant(opts.baseline, null, { failed: true }),
      limitations,
    };
  };

  if (opts.baselineReducedMotion) {
    return {
      variant: summarizeReducedMotionVariant(opts.baseline, opts.baseline, {
        baselineReducedMotion: true,
      }),
      limitations: [
        "baseline motion evidence was already captured with prefers-reduced-motion: reduce; reduced-motion variant remains unknown",
      ],
    };
  }
  if (!opts.url || typeof opts.url !== "string") {
    return failedResult("reduced-motion variant unavailable: missing url");
  }

  let ownedBrowser: any = null;
  let page: any = null;
  let session: MotionRecorderSession | null = null;
  try {
    let browser = opts.browser;
    if (!browser) {
      const loader = opts.loader ?? (() => import("playwright" as string));
      const loaded = await withTimeout(Promise.resolve().then(() => loader()), remaining(), "playwright loader");
      const chromium = loaded?.chromium ?? loaded?.default?.chromium;
      if (!chromium) throw new Error("playwright chromium unavailable");
      const launchPromise = Promise.resolve().then(() =>
        chromium.launch(
          opts.proxyServer
            ? { proxy: { server: opts.proxyServer, bypass: "<-loopback>" } }
            : {},
        ),
      );
      try {
        ownedBrowser = await withTimeout(launchPromise, remaining(), "reduced-motion browser launch");
      } catch (err) {
        lateCleanup(launchPromise, (lateBrowser: any) => lateBrowser?.close?.());
        throw err;
      }
      browser = ownedBrowser;
    }

    const { width, height, ...contextOpts } = resolveViewport(opts.viewport ?? "desktop");
    const pagePromise = Promise.resolve().then(() =>
      browser.newPage({
        viewport: { width, height },
        ...contextOpts,
        reducedMotion: "reduce" as const,
      }),
    );
    try {
      page = await withTimeout(pagePromise, remaining(), "reduced-motion page");
    } catch (err) {
      lateCleanup(pagePromise, (latePage: any) => latePage?.close?.());
      throw err;
    }

    try {
      await withTimeout(
        Promise.resolve().then(() => installSnippetShims(page)),
        remaining(),
        "reduced-motion snippet shims",
      );
    } catch {
      addLimitation("snippet shim install timed out in reduced-motion observation");
    }

    const initPromise = Promise.resolve().then(() => installMotionRecorder(page, { cdp: true }));
    try {
      session = await withTimeout(initPromise, remaining(), "reduced-motion recorder install");
    } catch (err) {
      lateCleanup(initPromise, (lateSession: any) => lateSession?.dispose?.());
      throw err;
    }

    for (const path of Array.isArray(opts.initScriptPaths) ? opts.initScriptPaths.slice(0, 8) : []) {
      if (!path) continue;
      try {
        await withTimeout(
          Promise.resolve().then(() => page.addInitScript({ path })),
          remaining(),
          "reduced-motion init script",
        );
      } catch {
        addLimitation("init script install failed in reduced-motion observation");
      }
    }

    const gotoMs = Math.min(remaining(), 30_000);
    await withTimeout(
      Promise.resolve().then(() =>
        page.goto(opts.url, {
          waitUntil: opts.waitStrategy ?? "load",
          timeout: gotoMs,
        }),
      ),
      gotoMs + 500,
      "reduced-motion navigation",
    );
    const settleMs = Math.max(0, Math.min(2000, Math.floor(opts.settleMs ?? 250)));
    if (settleMs > 0) {
      try {
        await withTimeout(
          Promise.resolve().then(() => page.waitForTimeout(settleMs)),
          remaining(),
          "reduced-motion settle",
        );
      } catch {
        /* settle is best effort; the sweep still runs if the page responds */
      }
    }

    const maxPositions = Math.max(2, Math.min(6, Math.floor(opts.maxPositions ?? 4)));
    const scrollRaw = await withTimeout(
      Promise.resolve().then(() =>
        captureScrollEvidence(page, {
          recorder: session,
          settleMs: 60,
          denseMs: 0,
          maxPositions,
        }),
      ),
      remaining(),
      "reduced-motion scroll sweep",
    );
    const runtime = await withTimeout(
      Promise.resolve().then(() => session!.read()),
      remaining(),
      "reduced-motion recorder read",
    );
    const cdpEvents = session?.cdp?.events ?? [];
    const graph = buildMotionEvidenceGraph({
      scroll: scrollRaw,
      runtime,
      cdp: cdpEvents,
    }).graph;
    const observed: ReducedMotionCounts = {
      trackCount: graph.tracks.length,
      triggerCount: graph.triggers.length,
      interactionCount: 0,
    };
    if (count(opts.baseline.interactionCount) > 0) {
      addLimitation("micro interactions were not re-probed under reduced motion");
    }
    if (scrollRaw.truncated) {
      addLimitation("reduced-motion scroll sweep was truncated");
    }
    return {
      variant: summarizeReducedMotionVariant(opts.baseline, observed),
      limitations,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return failedResult("reduced-motion observation failed: " + message);
  } finally {
    if (session) {
      try {
        await runBoundedCleanup(() => session!.dispose(), CLEANUP_MS);
      } catch {}
    }
    if (page) {
      try {
        await runBoundedCleanup(() => page.close(), CLEANUP_MS);
      } catch {}
    }
    if (ownedBrowser) {
      try {
        await runBoundedCleanup(() => ownedBrowser.close(), CLEANUP_MS);
      } catch {}
    }
  }
}
