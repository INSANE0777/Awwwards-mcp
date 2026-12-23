// GSAP motion-stub builder: turns an evidence pack (pose grid + scroll census)
// into a runnable single-file HTML stub — GSAP+ScrollTrigger timelines per
// census anim, an optional scroll-driven camera module with anchors synthesized
// from pose-grid scroll ratios (guidance, not recovered camera data), and an
// unconditional reduced-motion guard.
// Pure + synchronous: never throws, never fetches, byte-deterministic output
// (no timestamps) so consumers can pin byte-equality on it.
// Ported from the agensi-kit gsap-stub tool (MIT); CLI/fs parts dropped.
import type { ScrollCensus } from "./census.js";
import type { PoseGrid } from "./pose3d.js";
import type { MotionManifest, MotionTrigger } from "./motion-manifest.js";
import type {
  MotionEvidenceGraph,
  MotionGapCode,
  MotionTriggerEvidence,
} from "./motion-evidence.js";
import { normalizeObservedMotion } from "./motion-manifest.js";
import { normalizeMotionEvidence } from "./motion-evidence.js";
import { normalizeEase, synthesizeTimelineCode, synthesizeTimelineGroupCode } from "./motion-synthesis.js";
import { renderInitialStateCss, renderReducedMotionCss } from "./motion-emit.js";

export { normalizeEase };

// ---------------------------------------------------------------------------
// stub construction (pure)
// ---------------------------------------------------------------------------

const escHtml = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Safe literal for inline JS: standard JSON escaping + "<" neutralized so a
// hostile selector can never close the script tag.
const jsStr = (s: unknown) =>
  JSON.stringify(String(s))
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
// Line-comment text: no breaks (a newline would end the comment and run the
// payload) and no raw angle brackets (they could close the surrounding
// <script> in generated HTML).
const noteText = (s: unknown) =>
  String(s)
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
const round2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

interface EvidenceStubData {
  codeLines: string[];
  css: string;
  selectors: string[];
}

type EvidenceRow = MotionTrigger & { visualTracks?: MotionEvidenceGraph["visualTracks"] };

const buildEvidenceStubData = (
  rawEvidence: unknown,
  note: (value: unknown) => string,
): EvidenceStubData | null => {
  if (!rawEvidence || typeof rawEvidence !== "object") return null;
  let graph: MotionEvidenceGraph;
  try {
    graph = normalizeMotionEvidence(rawEvidence).graph;
  } catch {
    return null;
  }
  const triggerByTrack = new Map<string, MotionTriggerEvidence>();
  for (const trigger of Array.isArray(graph.triggers) ? graph.triggers : []) {
    if (!trigger || typeof trigger !== "object") continue;
    for (const trackId of Array.isArray(trigger.trackIds) ? trigger.trackIds : []) {
      if (typeof trackId === "string" && trackId && !triggerByTrack.has(trackId)) {
        triggerByTrack.set(trackId, trigger);
      }
    }
  }
  const rows: EvidenceRow[] = [];
  const seenTrackIds = new Set<string>();
  const matchedTriggerSelectors = new Set<string>();
  for (const track of Array.isArray(graph.tracks) ? graph.tracks : []) {
    if (!track || typeof track.selector !== "string" || !track.selector.trim()) continue;
    if (typeof track.id === "string" && track.id) {
      if (seenTrackIds.has(track.id)) continue;
      seenTrackIds.add(track.id);
    }
    const trigger =
      (typeof track.id === "string" ? triggerByTrack.get(track.id) : undefined) ??
      graph.triggers.find((candidate) => candidate && candidate.selector === track.selector) ??
      null;
    if (trigger && typeof trigger.selector === "string" && trigger.selector.trim()) {
      matchedTriggerSelectors.add(trigger.selector);
    }
    const range = trigger?.range ?? null;
    const trackTiming = track.timing && typeof track.timing === "object" ? track.timing : null;
    const triggerTiming = trigger?.timing && typeof trigger.timing === "object" ? trigger.timing : null;
    const timing = trackTiming ?? triggerTiming;
    const easingCandidates = [trackTiming?.easing, triggerTiming?.easing].filter(
      (easing): easing is NonNullable<typeof easing> =>
        Boolean(easing && typeof easing === "object" && easing.source !== "default"),
    );
    const easing = easingCandidates[0];
    const channels = Array.isArray(track.channels) ? track.channels : [];
    const scrub = Boolean(range?.scrub) || trigger?.kind === "scroll-scrub";
    const pin = Boolean(range?.pin);
    const durationMs =
      typeof timing?.durationMs === "number" && Number.isFinite(timing.durationMs)
        ? Math.max(0, timing.durationMs)
        : null;
    const ease =
      easing && typeof easing.normalized === "string" && easing.normalized.trim()
        ? easing.normalized.trim()
        : easing && typeof easing.raw === "string" && easing.raw.trim()
          ? easing.raw.trim()
          : null;
    const staggerGroup =
      (typeof track.staggerGroup === "string" && track.staggerGroup) ||
      (typeof trigger?.staggerGroup === "string" && trigger.staggerGroup) ||
      "";
    const timelineId =
      (typeof track.timelineId === "string" && track.timelineId) ||
      (typeof trigger?.timelineId === "string" && trigger.timelineId) ||
      "";
    const staggerMs =
      typeof timing?.staggerMs === "number" && Number.isFinite(timing.staggerMs)
        ? Math.max(0, timing.staggerMs)
        : null;
    const mergedGaps: MotionGapCode[] = [];
    const gapSeen = new Set<string>();
    for (const gap of [
      ...(trigger && Array.isArray(trigger.gaps) ? trigger.gaps : []),
      ...(Array.isArray(track.gaps) ? track.gaps : []),
      ...(Array.isArray(channels)
        ? channels.flatMap((channel) =>
            channel && Array.isArray(channel.gaps) ? channel.gaps : [],
          )
        : []),
    ]) {
      if (typeof gap !== "string" || !gap || gapSeen.has(gap)) continue;
      if (mergedGaps.length >= 30) break;
      gapSeen.add(gap);
      mergedGaps.push(gap as MotionGapCode);
    }
    const triggerSelector =
      trigger && typeof trigger.selector === "string" && trigger.selector.trim()
        ? trigger.selector.trim()
        : "";
    const row: EvidenceRow = {
      selector: track.selector,
      ...(triggerSelector && triggerSelector !== track.selector.trim()
        ? { scrollTriggerSelector: triggerSelector }
        : {}),
      start: range?.startPx ?? null,
      end: range?.endPx ?? null,
      scrub,
      pin,
      durationMs,
      ease,
      channels,
      ...(trigger?.mechanism ? { mechanism: trigger.mechanism } : {}),
      motionKind: scrub ? "scrub" : "enter",
      ...(staggerGroup ? { staggerGroup } : {}),
      ...(timelineId ? { timelineId } : {}),
      timelinePositionMs: track.timelinePositionMs ?? trigger?.timelinePositionMs ?? null,
      ...(typeof track.staggerIndex === "number" && Number.isFinite(track.staggerIndex)
        ? { staggerIndex: track.staggerIndex }
        : {}),
      staggerMs,
      snap: range?.snap ?? null,
      pinSpacingPx: range?.pinSpacingPx ?? null,
      ...(easing ? { easeEvidence: easing } : {}),
      ...(range?.scrollMode ? { scrollMode: range.scrollMode } : {}),
      ...(range?.scrollMode === "element" && range.scrollRoot ? { scrollRoot: range.scrollRoot } : {}),
      ...(track.provenance ? { provenance: track.provenance } : {}),
      ...(typeof track.confidence === "number" ? { confidence: track.confidence } : {}),
      ...(mergedGaps.length > 0 ? { gaps: mergedGaps } : {}),
      ...(Array.isArray(graph.visualTracks) && graph.visualTracks.length > 0
        ? { visualTracks: graph.visualTracks }
        : {}),
    };
    rows.push(row);
  }

  const visualComments: string[] = [];
  const seenVisualComments = new Set<string>();
  for (const track of (Array.isArray(graph.visualTracks) ? graph.visualTracks : []).slice(0, 20)) {
    if (!track || typeof track !== "object") continue;
    const selector = note(
      typeof track.selector === "string" && track.selector.trim() ? track.selector : "visual",
    );
    const renderer = note(
      typeof track.renderer === "string" && track.renderer.trim() ? track.renderer : "unknown",
    );
    const line = `  // opaque-renderer: ${selector} (${renderer}) not recreated`;
    if (!seenVisualComments.has(line)) {
      seenVisualComments.add(line);
      visualComments.push(line);
    }
  }
  const codeLines: string[] = [];
  const groups = new Map<string, EvidenceRow[]>();
  const ordered: (EvidenceRow | EvidenceRow[])[] = [];
  for (const row of rows) {
    const key = row.timelineId?.trim() || row.staggerGroup?.trim() || "";
    if (!key) {
      ordered.push(row);
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
      ordered.push(group);
    }
    group.push(row);
  }
  for (const entry of ordered) {
    if (Array.isArray(entry)) {
      const code = synthesizeTimelineGroupCode(entry, "  ");
      if (!code) continue;
      const key = entry[0]?.timelineId?.trim() || entry[0]?.staggerGroup?.trim() || "group";
      codeLines.push(`  // evidence timeline: ${note(key)}\n${code}`);
      continue;
    }
    const code = synthesizeTimelineCode(entry, "  ");
    if (!code) continue;
    codeLines.push(
      `  // evidence motion: ${note(entry.selector)} ${note(entry.start ?? "auto")}->${note(entry.end ?? "auto")}\n${code}`,
    );
  }

  if (
    visualComments.length > 0 &&
    !codeLines.some((line) => line.includes("opaque-renderer:"))
  ) {
    codeLines.unshift(...visualComments);
  }

  const manifestLike: MotionManifest = {
    version: 1,
    measured: true,
    sections: [],
    pageTriggers: rows,
    pageAnimatedSelectors: rows.map((row) => row.selector),
    evidence: graph,
    variants: Array.isArray(graph.variants) ? graph.variants : [],
  };
  const initialCss = renderInitialStateCss(manifestLike);
  const reducedCss = renderReducedMotionCss(manifestLike);
  const css = [initialCss, reducedCss].filter(Boolean).join("\n\n");
  const hasEvidenceOutput = codeLines.length > 0 || Boolean(css);
  const selectors = new Set<string>();
  if (rows.length > 0 && hasEvidenceOutput) {
    for (const row of rows) selectors.add(row.selector);
    for (const selector of matchedTriggerSelectors) selectors.add(selector);
  }
  if (codeLines.length === 0 && !css && selectors.size === 0) return null;
  return { codeLines, css, selectors: Array.from(selectors) };
};

// Lenient lenses over the captured shapes: real inputs are PoseGrid /
// ScrollCensus, but every field is read through an unknown-checked view so
// schema drift (or plain null) can never throw the builder.
type SnapRow = { scrollRatio?: unknown; x?: unknown; y?: unknown; z?: unknown };
type AnimRow = {
  selector?: unknown;
  durationMs?: unknown;
  easing?: unknown;
  scrub?: unknown;
  pin?: unknown;
  trigger?: unknown;
  props?: unknown;
  svgStroke?: unknown;
};

/** Pure: (poseGrid, scrollCensus) -> complete html string. Synchronous. */
export function buildGsapStub(poseGrid: unknown, scrollCensus: unknown): string {
  const pg = (poseGrid ?? null) as Partial<PoseGrid> | null;
  const sc = (scrollCensus ?? null) as Partial<ScrollCensus> | null;
  const anims: AnimRow[] = Array.isArray(sc?.anims) ? sc.anims : [];
  const snaps: SnapRow[] = Array.isArray(pg?.snapshots) ? pg.snapshots : [];
  const canvasW = num(pg?.canvasW, 0);
  const canvasH = num(pg?.canvasH, 0);
  const canvasSel = typeof pg?.canvasSelector === "string" && pg.canvasSelector ? pg.canvasSelector : "#stage";
  const host = escHtml(typeof pg?.url === "string" ? pg.url : typeof sc?.url === "string" ? sc.url : "unknown");
  const censusHonorsReduced = sc?.reducedMotion === true;

  // L3 scrub probe curves (ScrubCurve in census.ts): measured keyframes for
  // scrubbed triggers. Lenient over runtime JSON; a null-transform step
  // contributes nothing, consecutive identical transforms collapse into one key.
  const curves = Array.isArray(sc?.scrubCurves) ? sc.scrubCurves : [];
  const measured = curves
    .filter((c) => c && typeof c.selector === "string" && c.selector.trim() && Array.isArray(c.steps))
    .map((c) => {
      const tos: string[] = [];
      for (const s of c.steps) {
        if (typeof s?.transform !== "string") continue;
        if (tos[tos.length - 1] !== s.transform) tos.push(s.transform);
      }
      return {
        selector: c.selector,
        startPx: num(c.startPx, 0),
        endPx: num(c.endPx, 0),
        tos,
      };
    });
  const measuredSels = new Set(measured.filter((m) => m.tos.length > 0).map((m) => m.selector));
  // D2 rider: a PINNED census row superseded by its measured scrub curve must
  // still end up pinned — the measured timeline replaces the census one, so
  // it inherits the flag (otherwise the stub silently unpins the section).
  const supersededPins = new Set(
    anims
      .filter(
        (a) =>
          a && a.scrub === true && a.pin === true &&
          typeof a.selector === "string" && measuredSels.has(a.selector),
      )
      .map((a) => a.selector as string),
  );

  // Observed scroll motion (optional): usable tracks are computed first so
  // they can supersede matching census/measured timelines on the same element.
  const scRecord = typeof scrollCensus === "object" && scrollCensus !== null ? (scrollCensus as Record<string, unknown>) : null;
  const nestedRecord =
    scRecord && typeof scRecord.scrollCensus === "object" && scRecord.scrollCensus !== null
      ? (scRecord.scrollCensus as Record<string, unknown>)
      : null;
  const observedRoot = nestedRecord ?? scRecord;
  const rawRecord =
    observedRoot && typeof observedRoot.raw === "object" && observedRoot.raw !== null && !Array.isArray(observedRoot.raw)
      ? (observedRoot.raw as Record<string, unknown>)
      : null;
  const observed = normalizeObservedMotion(observedRoot?.observed ?? rawRecord?.observed ?? rawRecord);
  const rawEvidence =
    observedRoot && typeof observedRoot === "object" && observedRoot.evidence !== undefined && observedRoot.evidence !== null
      ? observedRoot.evidence
      : rawRecord && typeof rawRecord === "object" && rawRecord.evidence !== undefined && rawRecord.evidence !== null
        ? rawRecord.evidence
        : null;
  const evidenceData = rawEvidence ? buildEvidenceStubData(rawEvidence, noteText) : null;
  const evidenceSels = new Set(evidenceData?.selectors ?? []);
  // Observed tracks supersede matching census/measured timelines, so inherit
  // their measured pin/scrub flags instead of dropping them.
  const inheritedPin = new Set(supersededPins);
  const inheritedScrub = new Set<string>(measured.map((m) => m.selector));
  const inheritFlags = (rows: unknown[]) => {
    for (const raw of rows) {
      const row = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
      if (!row || typeof row.selector !== "string" || !row.selector.trim()) continue;
      if (row.pin === true) inheritedPin.add(row.selector);
      if (row.scrub === true) inheritedScrub.add(row.selector);
    }
  };
  inheritFlags(anims);
  inheritFlags(Array.isArray(observedRoot?.gsapTriggers) ? observedRoot.gsapTriggers : []);
  const measuredBoundsBySelector = new Map(measured.map((m) => [m.selector, m]));
  const observedEntries = observed.tracks.flatMap((track) => {
    if (evidenceSels.has(track.selector)) return [];
    const inherited = inheritedScrub.has(track.selector);
    const scrub = track.scrub || inherited;
    const pin = track.pin || inheritedPin.has(track.selector);
    // A collapsed observed range (single change sample) superseding a measured
    // scrub curve must keep the measured bounds instead of synthesizing a
    // zero-range/`bottom top` scrub range.
    const measuredBounds = inherited ? measuredBoundsBySelector.get(track.selector) : undefined;
    const keepMeasuredBounds =
      scrub &&
      track.endPx <= track.startPx &&
      measuredBounds !== undefined &&
      measuredBounds.endPx > measuredBounds.startPx;
    // Standalone stub has no captured DOM; scroll on window in every mode.
    const code = synthesizeTimelineCode(
      {
        selector: track.selector,
        start: keepMeasuredBounds ? measuredBounds.startPx : track.startPx,
        end: keepMeasuredBounds ? measuredBounds.endPx : track.endPx,
        scrub,
        pin,
        keyframes: track.keyframes,
        motionKind: scrub ? "scrub" : "enter",
      },
      "  ",
    );
    if (!code) return [];
    return [{ track, code }];
  });
  const observedSels = new Set(observedEntries.map((entry) => entry.track.selector));
  // Camera keys: synthesized from pose-grid scroll ratios (not raw captured
  // camera coords — PoseSnapshot has no x/y/z): a gentle dolly-in mapped over
  // scroll progress. Optional s.x/s.y/s.z snapshot overrides win when present.
  const poseKeys = snaps
    .map((s) => {
      const t = Number(s?.scrollRatio);
      if (!Number.isFinite(t)) return null;
      return {
        t,
        x: num(s?.x, 0),
        y: num(s?.y, t * 2.5),
        z: num(s?.z, 12 - t * 4),
      };
    })
    .filter((k): k is NonNullable<typeof k> => k !== null)
    .sort((a, b) => a.t - b.t);
  const camEnabled = canvasW > 0 && poseKeys.length >= 2;

  // One timeline per usable census anim; duration from durationMs (fallback 0.6s), ease normalized.
  const timelines = anims
    .filter((a) => a && typeof a.selector === "string" && a.selector.trim())
    // a scrub anim with measured keyframes is superseded by its curve below —
    // the guessed tween would fight the measured one on the same trigger
    .filter((a) => !(a.scrub === true && measuredSels.has(a.selector as string)))
    .filter((a) => !observedSels.has(a.selector as string))
    .filter((a) => !evidenceSels.has(a.selector as string))
    .map((a) => {
      const ms = num(a.durationMs, 0);
      return {
        selector: a.selector as string,
        dur: ms > 0 ? round2(ms / 1000) : 0.6,
        ease: normalizeEase(a.easing),
        scrub: a.scrub === true,
        pin: a.pin === true,
        trigger: typeof a.trigger === "string" ? a.trigger : "unknown",
        props: Array.isArray(a.props) && a.props.length ? a.props.join(", ") : "",
        svgStroke: a.svgStroke === true,
      };
    });

  const timelineLines = timelines.map((t) => {
    const st = [`trigger: ${jsStr(t.selector)}`, `start: "top 80%"`];
    if (t.scrub) st.push(`scrub: true`);
    if (t.pin) st.push(`pin: true`);
    const note = `// census anim: ${noteText(t.selector)} | trigger: ${noteText(t.trigger)}${t.props ? ` | props: ${noteText(t.props)}` : ""}${t.svgStroke ? " | svg stroke draw (wire dashoffset here)" : ""}`;
    return `${note}
  gsap.timeline({ scrollTrigger: { ${st.join(", ")} }, defaults: { duration: ${t.dur}, ease: ${jsStr(t.ease)} } })
    .from(${jsStr(t.selector)}, { opacity: 0, y: 40 });`;
  });

  const animBlock = timelineLines.length
    ? timelineLines.join("\n\n")
    : "  // no usable scroll-census anims captured -- nothing to stub";

  // Measured scrub timelines (B1): one scrub-timeline per usable curve carrying
  // the probe's transform chain; a curve with no measured transforms falls back
  // to the census pattern, and one whose selector already has a census timeline
  // is skipped so nothing is emitted twice.
  const emitSels = new Set(timelines.map((t) => t.selector));
  const measuredLines = measured
    .filter((m) => !observedSels.has(m.selector))
    .filter((m) => !evidenceSels.has(m.selector))
    .filter((m) => m.tos.length > 0 || !emitSels.has(m.selector))
    .map((m) => {
      const note = `// measured scrub curve: ${noteText(m.selector)} ${m.startPx}->${m.endPx}`;
      const body = m.tos.length
        ? m.tos.map((tf) => `.to(${jsStr(m.selector)}, { transform: ${jsStr(tf)} })`).join("\n    ") + ";"
        : `.from(${jsStr(m.selector)}, { opacity: 0, y: 40 });`;
      const st = [`trigger: ${jsStr(m.selector)}`, `start: "top 80%"`, `scrub: true`];
      if (supersededPins.has(m.selector)) st.push(`pin: true`);
      const tl = `gsap.timeline({ scrollTrigger: { ${st.join(", ")} } })`;
      return `${note}\n  ${tl}\n    ${body}`;
    });
  const measuredBlock = measuredLines.length ? "\n\n" + measuredLines.join("\n\n") : "";

  // Observed scroll timelines are appended after census/scrub timelines so
  // legacy output stays intact; matching census/measured timelines were
  // suppressed above (observed supersedes).
  const observedLines = observedEntries.map(
    ({ track, code }) =>
      `  // observed motion: ${noteText(track.selector)} ${track.startPx}->${track.endPx}\n${code}`,
  );
  const observedBlock = observedLines.length ? "\n\n" + observedLines.join("\n\n") : "";
  const evidenceBlock = evidenceData?.codeLines.length
    ? "\n\n" + evidenceData.codeLines.join("\n\n")
    : "";
  const evidenceCss = evidenceData?.css ? `\n${evidenceData.css}` : "";

  const nativeNote = num(sc?.nativeScrollTimelines, 0) > 0
    ? `\n// census also found ${num(sc?.nativeScrollTimelines)} native scroll timelines (not recreated by this stub)\n`
    : "";

  const script = `gsap.registerPlugin(ScrollTrigger);

const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
if (!REDUCED) {
  ${animBlock}${measuredBlock}${observedBlock}${evidenceBlock}${nativeNote}
  ScrollTrigger.refresh();
} else {
  // static first frame: no tweens created, content renders in its final state
}
`;

  const cameraModule = !camEnabled
    ? ""
    : `
<script type="module">
// camera interpolation from pose-grid snapshots (anchors synthesized from
// scroll ratios: gentle dolly-in), not raw captured camera coordinates
import * as THREE from "https://esm.sh/three@0.160.0";

const POSE_KEYS = ${JSON.stringify(poseKeys).replace(/</g, "\\u003c")};

function poseAt(t) {
  if (t <= POSE_KEYS[0].t) return POSE_KEYS[0];
  if (t >= POSE_KEYS[POSE_KEYS.length - 1].t) return POSE_KEYS[POSE_KEYS.length - 1];
  for (let i = 1; i < POSE_KEYS.length; i++) {
    if (t <= POSE_KEYS[i].t) {
      const a = POSE_KEYS[i - 1], b = POSE_KEYS[i];
      const f = (t - a.t) / (b.t - a.t || 1);
      return {
        t,
        x: a.x + (b.x - a.x) * f,
        y: a.y + (b.y - a.y) * f,
        z: a.z + (b.z - a.z) * f,
      };
    }
  }
  return POSE_KEYS[POSE_KEYS.length - 1];
}

// placeholder stage object -- swap in the real scene
// runtime canvas is THIS stub's own #stage; the audited site's selector
// (canvasSelector: ${noteText(canvasSel)}) only documents the source capture.
const canvas = document.querySelector("#stage") ?? document.body;
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
${canvasW > 0 && canvasH > 0 ? `renderer.setSize(${canvasW}, ${canvasH}, false);` : ""}
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, ${canvasW > 0 && canvasH > 0 ? round2(canvasW / canvasH) : 1}, 0.1, 100);
scene.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshNormalMaterial()));
const applyPose = (p) => { camera.position.set(p.x, p.y, p.z); camera.lookAt(0, 0, 0); renderer.render(scene, camera); };

applyPose(poseAt(0)); // static first frame renders even under reduced motion
if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  ScrollTrigger.create({
    trigger: document.body,
    start: "top top",
    end: "bottom bottom",
    onUpdate: (self) => applyPose(poseAt(self.progress)),
  });
}
</script>
`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Motion stub -- ${host}</title>
<!-- generated motion stub from a local evidence pack (pose-grid + scroll-census) -->
${censusHonorsReduced ? "<!-- census: source already honors reduced motion; guard retained anyway -->\n" : ""}<style>
  body { margin: 0; background: #101014; color: #eee; font: 16px/1.5 system-ui, sans-serif; }
  #stage { position: sticky; top: 0; height: 100vh; }
  .stub-spacer { height: 400vh; }
  @media (prefers-reduced-motion: reduce) {
    * { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
  }${evidenceCss}
</style>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/ScrollTrigger.min.js"></script>
</head>
<body>
<h1 style="position:fixed;left:12px;top:10px;margin:0;font:600 13px system-ui;opacity:.55">Generated motion stub</h1>
<div id="stage"></div>
<div class="stub-spacer"></div>
<script>
${script}</script>
${cameraModule}</body>
</html>
`;
}

/** DI shape consumed by the build_gsap_stub MCP tool handler. */
export type GsapStubFn = (args: { scrollCensus: unknown; poseGrid?: unknown }) => { stubHtml: string };
