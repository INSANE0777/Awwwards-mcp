// Pure verify-build layer: motion fingerprinting, band comparison, verdict.
// No static runtime imports (mirrors easings.ts) so tests and later server.ts
// wiring can pull this in without Playwright or node deps. The fingerprint
// string is the ONLY interchange format: motionDiffScore re-parses it, so
// caller and verifier don't need to share an object type.
//
// Aegon port (aegon-mcp MIT — A:\Motion; plan 2026-10-19 Task 3): a
// best-effort build-side EVIDENCE pass appends two trailing evidence lines —
// measured runtime perf (perf-live.ts) + static anti-patterns
// (audit-rules.ts) — evidence only: any failure degrades to one line and the
// score/verdict math above is untouched. Defaults lazy-import like the
// structure/scroll/hover defaults; offline tests inject fakes.
import type { PageBand, PageStructure, WaitStrategy } from "./structure.js";
import type { CensusAcquisition, ScrollCensus } from "./census.js";
import type { HoverCensus } from "./hover-census.js";
import type { ViewportName } from "./viewport.js";
import type { PerfMeasurement } from "./perf-live.js";
import type { AntiPatternFinding } from "./audit-rules.js";
import type { ComponentPack, ComponentNode } from "./component.js";
import type {
  Scene3dVerifyOptions,
  Scene3dVerifyResult,
  VerifySceneFn,
} from "./scene-verify.js";
import type { SceneNetworkGuard } from "./scene-capture.js";
import type { FidelityResult, VerifyFidelityFn } from "./fidelity.js";
import type { MotionFidelityResult, VerifyMotionFidelityFn } from "./motion-fidelity.js";

export interface MotionCensusInput {
  counts: Record<string, number>;
  anims: { easing: string | null; scrub: boolean; pin: boolean }[];
  nativeScrollTimelines: number;
  /** Pre-aggregated easing vocabulary; falls back to anims' easings. */
  easingTokens?: string[];
}

export interface BandRow {
  label: string;
  bg: string | null;
  tag: string;
  /** Band height in px; optional evidence for the generic-label fallback. */
  height?: number;
}

/**
 * Explainable row for one band comparison. Matched rows pair a reference band
 * with the build band greedily consumed for it; reference-only and build-only
 * rows carry the null side. Measurements are evidence only: none of these
 * fields feed the score.
 */
export interface BandDiagnostic {
  /** Index into the reference bands array; null for build-only rows. */
  referenceIndex: number | null;
  /** Index into the build bands array; null for reference-only rows. */
  buildIndex: number | null;
  status: "matched" | "reference-only" | "build-only";
  matchReason: "label" | "background" | "height" | null;
  /** True when this match's build order reversed relative to the previous match. */
  orderChanged: boolean;
  /** Symmetric |ref-build|/max gap; null when either height is missing or 0. */
  heightDeltaRatio: number | null;
  /** ref background !== build background (normalized); null unless both are non-empty. */
  backgroundChanged: boolean | null;
}

export interface VerifyReport {
  buildUrl: string;
  referenceUrl: string;
  bands: {
    score: number;
    matched: string[];
    refOnly: string[];
    buildOnly: string[];
    diagnostics: BandDiagnostic[];
  };
  motion: {
    score: number;
    refFingerprint: string;
    buildFingerprint: string;
    /** Present only when BOTH censuses carried acquisition state (absent for legacy/saved evidence that lacks it). */
    acquisition?: { reference: CensusAcquisition; build: CensusAcquisition };
  };
  overall: number;
  verdict: "pass" | "warn" | "fail";
  evidence: string[];
  /** Only present when the caller opts into domDiff (key absent otherwise). */
  domDiff?: DomDiffResult;
  /** Opt-in 3D gate; key absent unless scene3d was requested. */
  scene3d?: Scene3dVerifyResult;
  /** Opt-in DOM+visual fidelity evidence; key absent unless fidelity was requested. */
  fidelity?: FidelityResult;
  /** Opt-in aligned motion evidence comparison; key absent unless motionFidelity was requested. */
  motionFidelity?: MotionFidelityResult;
}

// Fixed order = positional tr tokens ("g3" = 3 gsap-scrolltrigger anims);
// "unknown" is deliberately excluded — it means "couldn't classify".
const TRIGGER_KEYS = [
  "gsap-scrolltrigger",
  "css-scroll-timeline",
  "css-view-timeline",
  "data-attr",
  "css-keyframe",
  "smil",
] as const;
const TRIGGER_PREFIX: Record<(typeof TRIGGER_KEYS)[number], string> = {
  "gsap-scrolltrigger": "g",
  "css-scroll-timeline": "c",
  "css-view-timeline": "v",
  "data-attr": "d",
  "css-keyframe": "k",
  smil: "s",
};

export function motionFingerprint(c: MotionCensusInput): string {
  const tr = TRIGGER_KEYS.map(
    (k) => `${TRIGGER_PREFIX[k]}${c.counts[k] ?? 0}`
  ).join(",");
  const sc = c.anims.filter((a) => a.scrub).length;
  const pin = c.anims.filter((a) => a.pin).length;
  const easings = (c.easingTokens ?? c.anims.map((a) => a.easing))
    .filter((e): e is string => e !== null)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(",");
  // "k1" is a format version tag so future parsers can bail politely.
  return `k1|tr:${tr}|nat:${c.nativeScrollTimelines}|sc:${sc}|pin:${pin}|e:${easings}`;
}

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
};

export function motionDiffScore(a: string, b: string): number {
  const parse = (fp: string) => {
    const p = { tr: new Set<string>(), nat: 0, sc: 0, pin: 0, e: new Set<string>() };
    for (const seg of fp.split("|")) {
      const i = seg.indexOf(":");
      if (i < 0) continue; // the "k1" version tag
      const key = seg.slice(0, i);
      const val = seg.slice(i + 1);
      if (key === "tr") {
        for (const t of val.split(",")) if (t) p.tr.add(t);
      } else if (key === "nat") {
        p.nat = Number(val) || 0;
      } else if (key === "sc") {
        p.sc = Number(val) || 0;
      } else if (key === "pin") {
        p.pin = Number(val) || 0;
      } else if (key === "e") {
        for (const t of val.split(",")) if (t) p.e.add(t);
      }
    }
    return p;
  };
  const pa = parse(a), pb = parse(b);
  const trJ = jaccard(pa.tr, pb.tr);
  const l1 = Math.abs(pa.sc - pb.sc) + Math.abs(pa.pin - pb.pin);
  const eJ = jaccard(pa.e, pb.e);
  const natD = Math.abs(pa.nat - pb.nat);
  const score =
    0.30 * trJ +
    0.20 * (1 - Math.min(1, l1 / 8)) +
    0.35 * eJ +
    0.15 * (1 - Math.min(1, natD / 10));
  return Math.round(score * 100);
}

const normLabel = (s: string) => s.trim().toLowerCase();
const normBg = (s: string | null) => (s ?? "").trim().toLowerCase();

// Labels the structure scanner emits for anonymous wrappers: they name no
// section, so label equality alone proves nothing about which band is which.
const GENERIC_LABELS = new Set(["", "body", "div", "section", "main", "header", "footer", "nav", "(unlabeled)"]);

const heightOf = (row: BandRow): number | null =>
  typeof row.height === "number" && Number.isFinite(row.height) ? row.height : null;

// Relative height gap, symmetric and 0 when both sides are 0.
const heightGap = (a: number, b: number): number => {
  const denom = Math.max(Math.abs(a), Math.abs(b));
  return denom === 0 ? 0 : Math.abs(a - b) / denom;
};

export function compareBands(
  ref: BandRow[],
  build: BandRow[]
): {
  score: number;
  matched: string[];
  refOnly: string[];
  buildOnly: string[];
  diagnostics: BandDiagnostic[];
} {
  const pool = build.map((b, index) => ({
    index,
    label: normLabel(b.label),
    display: b.label.trim(),
    bg: normBg(b.bg),
    tag: b.tag,
    height: heightOf(b),
    used: false,
  }));
  const buildLabelCounts = new Map<string, number>();
  for (const b of pool) {
    buildLabelCounts.set(b.label, (buildLabelCounts.get(b.label) ?? 0) + 1);
  }
  const matched: string[] = [];
  const refOnly: string[] = [];
  const diagnostics: BandDiagnostic[] = [];
  let previousBuildIndex: number | null = null;
  const labelMatch = (b: (typeof pool)[number], rl: string): boolean =>
    b.label === rl &&
    !GENERIC_LABELS.has(rl) &&
    (buildLabelCounts.get(rl) ?? 0) === 1;
  // Greedy first match, consuming the build pool so one build band can't
  // absorb several ref bands.
  for (const [referenceIndex, r] of ref.entries()) {
    const rl = normLabel(r.label);
    const rb = normBg(r.bg);
    let hit = pool.find(
      (b) =>
        !b.used &&
        (labelMatch(b, rl) ||
          (b.bg !== "" && b.bg === rb && b.tag === r.tag))
    );
    let reason: BandDiagnostic["matchReason"] = null;
    // A rebuild with anonymous wrappers (empty/body labels, or duplicates) has
    // no label identity; fall back to same-tag + closest height. A named build
    // band never matches an unrelated generic ref band by height alone.
    if (!hit) {
      const rh = heightOf(r);
      const buildGeneric = (b: typeof pool[number]) =>
        GENERIC_LABELS.has(b.label) || (buildLabelCounts.get(b.label) ?? 0) > 1;
      if (rh !== null) {
        let bestGap = Infinity;
        for (const b of pool) {
          if (b.used || b.tag !== r.tag || b.height === null || !buildGeneric(b)) continue;
          // Different explicit backgrounds are different sections, not a match.
          if (rb !== "" && b.bg !== "" && rb !== b.bg) continue;
          const gap = heightGap(rh, b.height);
          if (gap <= 0.25 && gap < bestGap) {
            bestGap = gap;
            hit = b;
          }
        }
        if (hit) reason = "height";
      }
    }
    if (hit) {
      hit.used = true;
      matched.push(r.label.trim());
      const rh = heightOf(r);
      const bh = hit.height;
      diagnostics.push({
        referenceIndex,
        buildIndex: hit.index,
        status: "matched",
        matchReason: reason ?? (labelMatch(hit, rl) ? "label" : "background"),
        orderChanged: previousBuildIndex !== null && hit.index <= previousBuildIndex,
        heightDeltaRatio:
          rh !== null && bh !== null && rh !== 0 && bh !== 0
            ? Math.abs(rh - bh) / Math.max(Math.abs(rh), Math.abs(bh))
            : null,
        backgroundChanged: rb !== "" && hit.bg !== "" ? rb !== hit.bg : null,
      });
      previousBuildIndex = hit.index;
    } else {
      refOnly.push(r.label.trim() || "(unlabeled)");
      diagnostics.push({
        referenceIndex,
        buildIndex: null,
        status: "reference-only",
        matchReason: null,
        orderChanged: false,
        heightDeltaRatio: null,
        backgroundChanged: null,
      });
    }
  }
  const buildOnly = pool.filter((b) => !b.used).map((b) => b.display);
  for (const b of pool) {
    if (b.used) continue;
    diagnostics.push({
      referenceIndex: null,
      buildIndex: b.index,
      status: "build-only",
      matchReason: null,
      orderChanged: false,
      heightDeltaRatio: null,
      backgroundChanged: null,
    });
  }
  const total = ref.length + build.length;
  const score = total === 0 ? 100 : Math.round((2 * matched.length) / (total) * 100);
  return { score, matched, refOnly, buildOnly, diagnostics };
}

export function verdictFrom(bandScore: number, motionScore: number) {
  const overall = Math.round(0.6 * bandScore + 0.4 * motionScore);
  const verdict: VerifyReport["verdict"] =
    overall >= 80 ? "pass" : overall >= 55 ? "warn" : "fail";
  const evidence = [
    `Bands: ${bandScore}/100 similarity`,
    `Motion: ${motionScore}/100 fingerprint similarity`,
    `Overall: ${overall}/100 → ${verdict.toUpperCase()}`,
  ];
  return { overall, verdict, evidence };
}

// One-line acquisition disclosure appended to live reports. The zero/absent
// case stays byte-identical: when either side lacks acquisition state, no
// line is added, so legacy output is preserved.
function captureEvidenceLine(
  reference: CensusAcquisition,
  build: CensusAcquisition,
): string {
  const side = (a: CensusAcquisition): string => {
    const h = a.documentHeight === null ? "?" : String(a.documentHeight);
    const stable =
      a.stable === null ? "stability-unknown" : a.stable ? "stable" : "MUTATED";
    return `h=${h} anims=${a.animationCount} gsap=${a.gsapRegistryCount} ${stable}`;
  };
  return (
    `capture: reference ${side(reference)}; build ${side(build)} ` +
    `(wait=${reference.waitStrategy}/${build.waitStrategy}, settle=${reference.settleMs}+${reference.postScrollMs}ms)`
  );
}

// ---- D2: DOM-structure diff between two component captures ----
// Bounded + honest by construction: skeleton paths are tag+index chains
// (index = position among same-tag siblings, so inserting a different tag
// never shifts later indices); every output list caps at 40 (first-wins in
// DFS order); and `incomplete` is true whenever the evidence behind these
// lists is unsound — an errored scan, a scan truncated at the maxNodes cap,
// or a list cut at its cap. Absence of evidence proves nothing: a clean
// diff over truncated/errored input must never read as a verified match.

export interface DomDiffResult {
  /** ref-side paths absent from the build. */
  missing: string[];
  /** build-side paths absent from the reference. */
  extra: string[];
  /** paths present in both whose relative order among common siblings differs. */
  reordered: string[];
  /** matched paths whose L∞ rect delta exceeds the drift floor. */
  rectDrift: Array<{ path: string; dPx: number }>;
  incomplete: boolean;
}

export interface DomDiffOptions {
  /** The capture cap actually used; a pack's nodeCount ≥ cap ⇒ truncated scan. */
  maxNodes?: number;
  /** L∞ rect delta (px) above which a matched node counts as drifted (default 8). */
  rectDriftPx?: number;
}

const DOM_DIFF_LIST_CAP = 40;

type DomDiffInput = ComponentPack | { error: string };

export function diffComponentTrees(
  refTree: DomDiffInput,
  buildTree: DomDiffInput,
  opts?: DomDiffOptions,
): DomDiffResult {
  const cap = Math.min(2000, Math.max(50, opts?.maxNodes ?? 1200));
  const driftFloor = opts?.rectDriftPx ?? 8;

  const isErr = (t: DomDiffInput): boolean => "error" in t;
  const truncated = (t: DomDiffInput): boolean =>
    !isErr(t) && (t as ComponentPack).nodeCount >= cap;

  // DFS pre-order skeleton (empty map for errored input, so every ref node
  // reports missing and `incomplete` carries the caveat).
  const skeletonize = (pack: ComponentPack): Map<string, { rect: ComponentNode["rect"]; order: number }> => {
    const map = new Map<string, { rect: ComponentNode["rect"]; order: number }>();
    const walk = (node: ComponentNode, path: string, order: number): void => {
      map.set(path, { rect: node.rect, order });
      const perTag = new Map<string, number>();
      let ord = 0;
      for (const child of node.children) {
        const n = perTag.get(child.tag) ?? 0;
        perTag.set(child.tag, n + 1);
        walk(child, `${path}/${child.tag}[${n}]`, ord);
        ord++;
      }
    };
    walk(pack.root, pack.root.tag, 0);
    return map;
  };

  const ref = isErr(refTree) ? new Map() : skeletonize(refTree as ComponentPack);
  const build = isErr(buildTree) ? new Map() : skeletonize(buildTree as ComponentPack);
  const incompleteScan = isErr(refTree) || isErr(buildTree) || truncated(refTree) || truncated(buildTree);

  const parentOf = (path: string): string =>
    path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

  // First-wins DFS order (Map insertion order == pre-order walk).
  const allMissing = [...ref.keys()].filter((k) => !build.has(k));
  const allExtra = [...build.keys()].filter((k) => !ref.has(k));

  // Relative-order check per parent, over COMMON children only: ranks among
  // the filtered sequences make this robust — inserting a new child shifts
  // positional indices but never the common siblings' relative order.
  const rawReordered: string[] = [];
  const parents = new Set<string>();
  for (const k of ref.keys()) if (build.has(k)) parents.add(parentOf(k));
  for (const parent of parents) {
    const rankOf = (entries: [string, { rect: ComponentNode["rect"]; order: number }][]) =>
      new Map(entries.map(([k], i) => [k, i]));
    const refSeq = [...ref].filter(([k]) => build.has(k) && parentOf(k) === parent);
    const buildSeq = [...build].filter(([k]) => ref.has(k) && parentOf(k) === parent);
    const refRank = rankOf(refSeq);
    const buildRank = rankOf(buildSeq);
    for (const [k, r] of refRank) {
      if (buildRank.get(k) !== r) rawReordered.push(k);
    }
  }

  const rawDrift: Array<{ path: string; dPx: number }> = [];
  for (const [path, s] of ref) {
    const b = build.get(path);
    if (!b) continue;
    const d = Math.max(
      Math.abs(s.rect.x - b.rect.x),
      Math.abs(s.rect.y - b.rect.y),
      Math.abs(s.rect.w - b.rect.w),
      Math.abs(s.rect.h - b.rect.h),
    );
    if (d > driftFloor) rawDrift.push({ path, dPx: Math.round(d * 10) / 10 });
  }

  return {
    missing: allMissing.slice(0, DOM_DIFF_LIST_CAP),
    extra: allExtra.slice(0, DOM_DIFF_LIST_CAP),
    reordered: rawReordered.slice(0, DOM_DIFF_LIST_CAP),
    rectDrift: rawDrift.slice(0, DOM_DIFF_LIST_CAP),
    incomplete:
      incompleteScan ||
      allMissing.length > DOM_DIFF_LIST_CAP ||
      allExtra.length > DOM_DIFF_LIST_CAP ||
      rawReordered.length > DOM_DIFF_LIST_CAP ||
      rawDrift.length > DOM_DIFF_LIST_CAP,
  };
}

// Task 6 wiring contract: server.ts createHandlers deps get an optional
// verifyBuildFn of this shape (peers: ScrollMapFn/HoverCensusFn in server.ts).
export type VerifyBuildFn = (
  args: {
    buildUrl: string;
    referenceUrl: string;
    waitStrategy?: WaitStrategy;
    viewport?: ViewportName;
    domDiff?: boolean;
    /** Opt-in DOM+visual fidelity gate (evidence only). */
    fidelity?: boolean;
    fidelityFn?: VerifyFidelityFn;
    /** Opt-in aligned motion fidelity gate (evidence only). */
    motionFidelity?: boolean;
    motionFidelityFn?: VerifyMotionFidelityFn;
    /** Client cancellation, forwarded to the scene gate. */
    signal?: AbortSignal;
  },
) => Promise<VerifyReport | { error: string }>;

// Orchestrates the design loop: structure-scan both pages → scroll-census
// both → hover-census both (presence only — the score stays scroll-focused).
type VerifyStructureFn = (
  url: string,
) => Promise<PageStructure | { error: string }>;
type VerifyScrollFn = (url: string) => Promise<ScrollCensus | { error: string }>;
type VerifyHoverFn = (url: string) => Promise<HoverCensus | { error: string }>;

// Aegon-port evidence knobs (plan Task 3). Both produce evidence lines only —
// never score/verdict inputs — and every failure degrades to a one-line note.
type VerifyPerfFn = (
  url: string,
  opts?: { seconds?: number },
) => Promise<PerfMeasurement | { error: string }>;
type VerifyRulesFn = (
  inputs: { html: string },
) => AntiPatternFinding[] | Promise<AntiPatternFinding[]>;
// D2 dom-diff knob: same injectable-fake shape as its peers above.
type VerifyComponentFn = (
  url: string,
  opts?: { selector?: string; maxNodes?: number; viewport?: ViewportName },
) => Promise<ComponentPack | { error: string }>;

const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

// A scene-gate failure must never fail the legacy verification, so it degrades
// to a well-formed inconclusive result. Kept local to avoid a runtime import of
// scene-verify.ts (this module stays free of node/Playwright imports).
function sceneErrorResult(reason: string): Scene3dVerifyResult {
  return {
    status: "inconclusive",
    verdict: "inconclusive",
    requested: 0,
    compared: 0,
    checkpoints: [],
    coverage: { status: "unknown", collected: 0, excluded: 0, limitations: [reason] },
    limitations: [reason],
  };
}

// Scene-enabled verification may not make an unguarded request. When the guard
// refuses either URL, no page is acquired and this report says so instead of
// inventing bands or motion; the scene gate carries the same reason.
// Local URL redaction for evidence/error text. verify-build keeps zero runtime
// imports (see module header), so this mirrors public-net's redactUrlsInText
// contract in a linear scan: credentials, query, hash and data payloads are
// stripped from the FULL string before any length cap.
const EVIDENCE_URL_START =
  /(?:(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*[@?#/\\]))|[a-z][a-z0-9+-]+:(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*@))|(?:blob|view-source|filesystem):|data:|javascript:|vbscript:|mailto:|tel:|urn:|[\\/]{2})/i;
const EVIDENCE_NETWORK_SCHEMES = new Set(["http", "https", "ftp", "ws", "wss", "file"]);

function trimEvidenceUrlInput(value: unknown): string {
  return String(value ?? "")
    .replace(/^[\s\u0000-\u001f\u007f-\u009f"'`]+/, "")
    .replace(/[\s\u0000-\u001f\u007f-\u009f"'`]+$/, "");
}

function redactBareEvidenceUrl(value: string): string {
  let out = value.replace(/[?#][\s\S]*$/, "");
  out = out.replace(/((?:[a-z][a-z0-9+.-]+:)[\\/]{0,2}|[\\/]{2})[^/\\\s?#]*@/gi, "$1");
  return out;
}

function redactOpaqueEvidenceUrl(scheme: string, rest: string): string {
  const body = rest.trim();
  if (!body) return `${scheme}:`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(body) && !/^[a-z][a-z0-9+.-]*:[^/?#]*@/i.test(body)) {
    return `${scheme}:${redactEvidenceUrl(body)}`;
  }
  const httpIndex = body.search(
    /(?:https?|wss?|ftp|file):(?:\/\/|[\\/]{1,2}|(?=[^\s"'<>`]*[@?#/\\]))/i,
  );
  if (httpIndex !== -1) return `${scheme}:${redactEvidenceUrl(body.slice(httpIndex))}`;
  const cleaned = redactBareEvidenceUrl(body.replace(/^[^/@\s]+@/, ""));
  return `${scheme}:${cleaned}`;
}

function redactEvidenceUrl(value: string): string {
  const raw = trimEvidenceUrlInput(value).replace(/[\t\n\r]/g, "");
  if (/^data:/i.test(raw)) {
    const match = /^data:([^;,#?]*)/i.exec(raw);
    let mime = match && match[1] ? match[1].trim().toLowerCase() : "";
    mime = mime.replace(/[\s\u0000-\u001f\u007f]/g, "").slice(0, 120);
    return mime ? `data:${mime}` : "data:";
  }
  const opaque = /^(blob|view-source|filesystem):([\s\S]*)$/i.exec(raw);
  if (opaque) return redactOpaqueEvidenceUrl(opaque[1]!.toLowerCase(), opaque[2]!);
  const schemeOnly = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i.exec(raw);
  if (schemeOnly && !EVIDENCE_NETWORK_SCHEMES.has(schemeOnly[1]!.toLowerCase())) {
    return `${schemeOnly[1]!.toLowerCase()}:`;
  }
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return redactBareEvidenceUrl(raw);
  }
}

function scanEvidenceOpaquePayloadEnd(text: string, start: number, opener: string): number {
  const len = text.length;
  const outer = opener === '"' || opener === "'" || opener === "`" ? opener : "";
  let i = start;
  let quote = "";
  let escaped = false;
  let depth = 0;
  while (i < len) {
    const c = text.charAt(i);
    if (quote) {
      if (escaped) {
        escaped = false;
        i++;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        i++;
        continue;
      }
      if (c === quote) {
        quote = "";
        i++;
        continue;
      }
      i++;
      continue;
    }
    if (outer && c === outer) return i;
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      i++;
      continue;
    }
    if (c === "\\") {
      i += i + 1 < len ? 2 : 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth > 0) {
        depth--;
        i++;
        continue;
      }
      return i;
    }
    if (depth === 0 && (/\s/.test(c) || c === "<" || c === ">")) return i;
    i++;
  }
  return len;
}

function findEvidenceDataUrlEnd(text: string, start: number): number {
  const len = text.length;
  const previous = start > 0 ? text.charAt(start - 1) : "";
  if (previous === '"' || previous === "'" || previous === "`") {
    let i = start;
    while (i < len) {
      const c = text.charAt(i);
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === previous) {
        const next = text.charAt(i + 1);
        if (!next || /[\s),;.:?!>/\}\\]`]/.test(next)) {
          let nextQuote = -1;
          for (let j = i + 1; j < len; j++) {
            const jc = text.charAt(j);
            if (jc === "\\") {
              j++;
              continue;
            }
            if (jc === previous) {
              nextQuote = j;
              break;
            }
          }
          if (nextQuote === -1) return i;
          if (!/[?#<>]/.test(text.slice(i + 1, nextQuote))) return i;
        }
      }
      i++;
    }
    return len;
  }
  let i = start;
  while (i < len) {
    const c = text.charAt(i);
    if (c === "\n" || c === "\r" || c === ")") return i;
    i++;
  }
  return len;
}

const EVIDENCE_SECRET_KEY_SOURCE =
  "(?:[A-Za-z0-9_.$-]*(?:password|passwd|pwd|passcode|secret(?:[_-]?key)?|token|(?:private|secret|ssh|access|encryption|signing|client|master|session|auth|api)[_-]?key|authorization|proxyauthorization|credential|session[_-]?id|sessionid|cookie|bearer)|key|auth|credentials?)";
const EVIDENCE_AUTHORIZATION_RE =
  /\b((?:proxy-)?authorization)(\s*[:=]\s*)(?:(?:bearer|basic|digest|token|oauth)\s+)?(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]<>"']+)/gi;
const EVIDENCE_BEARER_RE =
  /\b(Bearer)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
const EVIDENCE_BASIC_RE =
  /\b(Basic)\s+(?:\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9._~+/=:%@-]+)/gi;
const EVIDENCE_SECRET_PROSE_PREFIX_RE = new RegExp(
  "(^|[^A-Za-z0-9_$])([\"']?)(" +
    EVIDENCE_SECRET_KEY_SOURCE +
    ")\\2(\\s+(?:is|are|was|were)\\s+)",
  "gi",
);
const EVIDENCE_SECRET_KV_PREFIX_RE = new RegExp(
  "(^|[^A-Za-z0-9_$])([\"']?)(" +
    EVIDENCE_SECRET_KEY_SOURCE +
    ")\\2(\\s*[:=]\\s*)",
  "gi",
);

function scanEvidenceSecretValue(text: string, start: number): number {
  const len = text.length;
  const first = text.charAt(start);
  if (first === '"' || first === "'") {
    let i = start + 1;
    let escaped = false;
    while (i < len) {
      const c = text.charAt(i);
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === first) {
        i++;
        break;
      }
      i++;
    }
    return i;
  }
  if (first === "{" || first === "[") {
    let depth = 0;
    let quote = "";
    let escaped = false;
    let i = start;
    while (i < len) {
      const c = text.charAt(i);
      if (quote) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === quote) quote = "";
        i++;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        quote = c;
        i++;
        continue;
      }
      if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth <= 0) {
          i++;
          break;
        }
      }
      i++;
    }
    return i;
  }
  let end = start;
  while (end < len && !/[\s,;}\]<>"']/.test(text.charAt(end))) end++;
  return end;
}

function redactEvidenceSecretAssignments(
  text: string,
  pattern: RegExp,
  redactValue: (value: string) => string,
): string {
  let out = "";
  let cursor = 0;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const prefixEnd = match.index + match[0].length;
    if (prefixEnd >= text.length) {
      pattern.lastIndex = prefixEnd + 1;
      continue;
    }
    const valueEnd = Math.max(prefixEnd + 1, scanEvidenceSecretValue(text, prefixEnd));
    out += text.slice(cursor, prefixEnd) + redactValue(text.slice(prefixEnd, valueEnd));
    cursor = valueEnd;
    pattern.lastIndex = valueEnd;
  }
  return out + text.slice(cursor);
}

function redactEvidenceSecretValue(value: string): string {
  if (!value) return value;
  const first = value.charAt(0);
  if (first === '"' || first === "'") {
    if (value.length >= 2 && value.charAt(value.length - 1) === first) {
      return first + "[redacted]" + first;
    }
    return "[redacted]";
  }
  let end = value.length;
  while (end > 0 && /[.,:;!?]/.test(value.charAt(end - 1))) end--;
  return "[redacted]" + value.slice(end);
}

function redactEvidenceSecrets(value: string): string {
  let text = value;
  try {
    text = text.replace(EVIDENCE_AUTHORIZATION_RE, (_m, key: string, sep: string) => `${key}${sep}[redacted]`);
  } catch {}
  try {
    text = text.replace(EVIDENCE_BEARER_RE, (_m, scheme: string) => `${scheme} [redacted]`);
  } catch {}
  try {
    text = text.replace(EVIDENCE_BASIC_RE, (_m, scheme: string) => `${scheme} [redacted]`);
  } catch {}
  try {
    text = redactEvidenceSecretAssignments(
      text,
      EVIDENCE_SECRET_PROSE_PREFIX_RE,
      redactEvidenceSecretValue,
    );
  } catch {}
  try {
    text = redactEvidenceSecretAssignments(
      text,
      EVIDENCE_SECRET_KV_PREFIX_RE,
      redactEvidenceSecretValue,
    );
  } catch {}
  return text;
}

function redactEvidenceUrlsInText(value: string): string {
  const text = String(value ?? "");
  let scan = text;
  let offsets: number[] | null = null;
  if (/[\t\n\r]/.test(text)) {
    const mapped: number[] = [];
    let chars = "";
    for (let i = 0; i < text.length; i++) {
      const c = text.charAt(i);
      if (c === "\t" || c === "\n" || c === "\r") continue;
      chars += c;
      mapped.push(i);
    }
    scan = chars;
    offsets = mapped;
  }
  const origStart = (idx: number): number => (offsets ? (offsets[idx] ?? text.length) : idx);
  const origEnd = (end: number): number =>
    offsets ? (end <= 0 ? 0 : (offsets[end - 1] ?? text.length) + 1) : end;
  let out = "";
  let cursor = 0;
  let origCursor = 0;
  while (cursor < scan.length) {
    const rest = scan.slice(cursor);
    const match = EVIDENCE_URL_START.exec(rest);
    if (!match) break;
    const start = cursor + match.index;
    out += text.slice(origCursor, origStart(start));
    if (/^data:/i.test(match[0])) {
      let end = findEvidenceDataUrlEnd(scan, start);
      const dataOpener = start > 0 ? scan.charAt(start - 1) : "";
      const quotedData = dataOpener === '"' || dataOpener === "'" || dataOpener === "`";
      if (offsets && !quotedData) {
        for (let k = start + 1; k < end; k++) {
          if (offsets[k]! > offsets[k - 1]! + 1) {
            const gap = text.slice(offsets[k - 1]! + 1, offsets[k]);
            if (/[\n\r]/.test(gap)) {
              end = k;
              break;
            }
          }
        }
      }
      out += redactEvidenceUrl(scan.slice(start, end));
      cursor = end;
      origCursor = origEnd(end);
      continue;
    }
    if (/^(?:blob|view-source|filesystem|javascript|vbscript|mailto|tel|urn):/i.test(match[0])) {
      const opener = start > 0 ? scan.charAt(start - 1) : "";
      const end = Math.max(start + match[0].length, scanEvidenceOpaquePayloadEnd(scan, start, opener));
      out += redactEvidenceUrl(scan.slice(start, end));
      cursor = end;
      origCursor = origEnd(end);
      continue;
    }
    let end = start + match[0].length;
    while (end < scan.length && !/[\s"'<>`]/.test(scan.charAt(end))) end++;
    let trimmed = end;
    while (trimmed > start && /[),.;:\]}]$/.test(scan.charAt(trimmed - 1))) trimmed--;
    if (trimmed <= start) {
      out += scan.slice(start, end);
    } else {
      out += redactEvidenceUrl(scan.slice(start, trimmed)) + scan.slice(trimmed, end);
    }
    cursor = end;
    origCursor = origEnd(end);
  }
  out += text.slice(origCursor);
  return out;
}

function redactEvidenceText(value: unknown): string {
  return redactEvidenceSecrets(redactEvidenceUrlsInText(String(value ?? "")));
}

const sanitizeEvidenceReason = (value: unknown, maxChars = 500): string =>
  redactEvidenceText(value).replace(/\s+/g, " ").trim().slice(0, maxChars);

// Fidelity failure must never fail the legacy verification: degrade to a
// well-formed inconclusive result (same shape as fidelity.ts's inconclusive).
function fidelityErrorResult(reason: string): FidelityResult {
  const safe = sanitizeEvidenceReason(reason, 500) || "fidelity comparison failed";
  return {
    status: "inconclusive",
    metrics: {
      blockMatch: null,
      text: null,
      position: null,
      overlap: null,
      size: null,
      color: null,
      style: null,
    },
    counts: {
      referenceBlocks: 0,
      buildBlocks: 0,
      matched: 0,
      refOnly: 0,
      buildOnly: 0,
      truncated: false,
    },
    deltas: [],
    pixel: null,
    limitations: [safe],
    error: safe,
  };
}

const FIDELITY_METRIC_KEYS = [
  "blockMatch",
  "text",
  "position",
  "overlap",
  "size",
  "color",
  "style",
] as const;

const malformedFidelityResult = (): FidelityResult =>
  fidelityErrorResult("fidelity comparison returned a malformed result");

function normalizeFidelityRect(raw: unknown): FidelityResult["deltas"][number]["referenceRect"] {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("bad rect");
  const rec = raw as Record<string, unknown>;
  const x = rec.x;
  const y = rec.y;
  const width = rec.width;
  const height = rec.height;
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y) ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    typeof height !== "number" ||
    !Number.isFinite(height)
  ) {
    throw new Error("bad rect");
  }
  return { x, y, width, height };
}

function normalizeFidelityDelta(raw: unknown): FidelityResult["deltas"][number] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("bad delta");
  const rec = raw as Record<string, unknown>;
  const status = rec.status;
  if (status !== "matched" && status !== "reference-only" && status !== "build-only") {
    throw new Error("bad delta status");
  }
  const kind = rec.kind;
  if (kind !== "text" && kind !== "media") throw new Error("bad delta kind");
  if (typeof rec.label !== "string") throw new Error("bad delta label");
  const nullableIndex = (v: unknown): number | null => {
    if (v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("bad delta index");
    return v;
  };
  const nullableNumber = (v: unknown): number | null => {
    if (v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("bad delta number");
    return v;
  };
  if (!Array.isArray(rec.changedStyles) || rec.changedStyles.some((v) => typeof v !== "string")) {
    throw new Error("bad changedStyles");
  }
  if (!Array.isArray(rec.issues) || rec.issues.some((v) => typeof v !== "string")) {
    throw new Error("bad issues");
  }
  if (typeof rec.severity !== "number" || !Number.isFinite(rec.severity)) {
    throw new Error("bad delta severity");
  }
  return {
    status,
    kind,
    label: redactEvidenceText(rec.label),
    referenceIndex: nullableIndex(rec.referenceIndex),
    buildIndex: nullableIndex(rec.buildIndex),
    referenceRect: normalizeFidelityRect(rec.referenceRect),
    buildRect: normalizeFidelityRect(rec.buildRect),
    rectDelta: normalizeFidelityRect(rec.rectDelta),
    textSimilarity: nullableNumber(rec.textSimilarity),
    overlap: nullableNumber(rec.overlap),
    colorDelta: nullableNumber(rec.colorDelta),
    changedStyles: (rec.changedStyles as string[]).map((item) => redactEvidenceText(item)),
    issues: (rec.issues as string[]).map((item) => redactEvidenceText(item)),
    severity: rec.severity,
  };
}

/** Validate/coerce an injected fidelity result so a malformed shape degrades to inconclusive. */
function normalizeFidelityResult(raw: unknown): FidelityResult {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return malformedFidelityResult();
    const rec = raw as Record<string, unknown>;
    const status = rec.status;
    if (status !== "comparable" && status !== "inconclusive") return malformedFidelityResult();
    const metricsRaw = rec.metrics;
    if (!metricsRaw || typeof metricsRaw !== "object" || Array.isArray(metricsRaw)) {
      return malformedFidelityResult();
    }
    const metricSource = metricsRaw as Record<string, unknown>;
    const metrics = {} as FidelityResult["metrics"];
    for (const key of FIDELITY_METRIC_KEYS) {
      const value = metricSource[key];
      if (value === null) metrics[key] = null;
      else if (typeof value === "number" && Number.isFinite(value)) metrics[key] = value;
      else return malformedFidelityResult();
    }
    const countsRaw = rec.counts;
    if (!countsRaw || typeof countsRaw !== "object" || Array.isArray(countsRaw)) {
      return malformedFidelityResult();
    }
    const countsSource = countsRaw as Record<string, unknown>;
    const countNum = (value: unknown): number => {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error("bad count");
      }
      return Math.trunc(value);
    };
    let counts: FidelityResult["counts"];
    try {
      counts = {
        referenceBlocks: countNum(countsSource.referenceBlocks),
        buildBlocks: countNum(countsSource.buildBlocks),
        matched: countNum(countsSource.matched),
        refOnly: countNum(countsSource.refOnly),
        buildOnly: countNum(countsSource.buildOnly),
        truncated: countsSource.truncated === true,
      };
    } catch {
      return malformedFidelityResult();
    }
    if (!Array.isArray(rec.deltas)) return malformedFidelityResult();
    let deltas: FidelityResult["deltas"];
    try {
      deltas = rec.deltas.map((delta) => normalizeFidelityDelta(delta));
    } catch {
      return malformedFidelityResult();
    }
    if (!("pixel" in rec)) return malformedFidelityResult();
    let pixel: FidelityResult["pixel"] = null;
    if (rec.pixel !== null) {
      if (typeof rec.pixel !== "object" || Array.isArray(rec.pixel)) {
        return malformedFidelityResult();
      }
      const p = rec.pixel as Record<string, unknown>;
      const fields = [
        p.width,
        p.height,
        p.changedPixelFraction,
        p.meanAbsoluteChannelError,
        p.threshold,
      ];
      if (fields.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
        return malformedFidelityResult();
      }
      pixel = {
        width: p.width as number,
        height: p.height as number,
        changedPixelFraction: p.changedPixelFraction as number,
        meanAbsoluteChannelError: p.meanAbsoluteChannelError as number,
        threshold: p.threshold as number,
      };
    }
    if (
      !Array.isArray(rec.limitations) ||
      rec.limitations.some((v) => typeof v !== "string")
    ) {
      return malformedFidelityResult();
    }
    const limitations = (rec.limitations as string[]).map((item) =>
      sanitizeEvidenceReason(item, 500),
    );
    const error = typeof rec.error === "string" ? redactEvidenceText(rec.error) : undefined;
    return {
      status,
      metrics,
      counts,
      deltas,
      pixel,
      limitations,
      ...(error ? { error } : {}),
    };
  } catch {
    return malformedFidelityResult();
  }
}

function sceneGuardUnavailableReport(
  args: {
    buildUrl: string;
    referenceUrl: string;
    fidelity?: boolean;
    motionFidelity?: boolean;
  },
  reason: string,
): VerifyReport {
  const unavailable = (what: string): string => `${what}: not acquired (${reason})`;
  const fidelity = args.fidelity ? fidelityErrorResult(reason) : undefined;
  const fidelityLine = fidelity ? fidelityEvidenceLine(fidelity) : null;
  const motionFidelity = args.motionFidelity ? motionFidelityErrorResult(reason) : undefined;
  const motionFidelityLine = motionFidelity
    ? motionFidelityEvidenceLine(motionFidelity)
    : null;
  return {
    buildUrl: args.buildUrl,
    referenceUrl: args.referenceUrl,
    bands: { score: 0, matched: [], refOnly: [], buildOnly: [], diagnostics: [] },
    motion: { score: 0, refFingerprint: "k1", buildFingerprint: "k1" },
    overall: 0,
    verdict: "fail",
    evidence: [
      unavailable("Bands"),
      unavailable("Motion"),
      "Overall: 0/100 → FAIL (no page was acquired)",
      unavailable("Hover"),
      unavailable("perf"),
      unavailable("anti-patterns"),
      ...(fidelityLine ? [fidelityLine] : []),
      ...(motionFidelityLine ? [motionFidelityLine] : []),
    ],
    scene3d: sceneErrorResult(reason),
    ...(fidelity ? { fidelity } : {}),
    ...(motionFidelity ? { motionFidelity } : {}),
  };
}

// PerfMeasurement (perf-live.ts renamed aegon's collector fields) → evidence
// line. Field mapping: fps→fps, droppedFrames→dropped, longTaskCount→
// longTasks, layoutThrashCount→thrash.
async function perfEvidenceLine(
  perfFn: VerifyPerfFn,
  buildUrl: string,
): Promise<string> {
  try {
    // FPS-window audit (plan Task C1, comfyui frontend issue #15997: a helper
    // that samples rAF AFTER the workload describes the idle tail — a busy
    // workload can appear green). Ours cannot slide into that failure: the
    // perf-live collector is registered via Page.addScriptToEvaluateOnNewDocument
    // BEFORE navigation, so its in-page deadline (performance.now() + seconds)
    // starts at page-time 0 and the busy load/init work always falls INSIDE
    // the measured window. Residual bias points the strict way: navigation
    // dead-time dilutes fps downward, never green-washes it. Bounded to 6s.
    // Plan default: small measured window, ≤10s.
    const meas = await perfFn(buildUrl, { seconds: 6 });
    if ("error" in meas) return `perf: not measured (${meas.error})`;
    return `perf: fps=${num(meas.fps)} dropped=${num(meas.droppedFrames)} longTasks=${num(meas.longTaskCount)} thrash=${num(meas.layoutThrashCount)} (measured)`;
  } catch (err) {
    return `perf: not measured (${err instanceof Error ? err.message : String(err)})`;
  }
}

// One polite fetch of the build page's raw HTML — stack.ts's pattern: neutral
// UA, AbortController timer, {error} instead of throwing.
function fetchBuildHtml(
  fetchFn: typeof fetch,
  url: string,
): Promise<string | { error: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  return (async () => {
    try {
      const res = await fetchFn(url, {
        headers: { "user-agent": "verify-build/1.0 (research tooling)" },
        signal: ac.signal,
      });
      if (!res.ok) return { error: `HTTP ${res.status} fetching ${url}` };
      return await res.text();
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  })();
}

// Static scan of the fetched build HTML: finding count + worst rule by
// SEVERITY_WEIGHTS (findings without a severity — tier rows — weigh as INFO;
// first finding wins ties). Every failure degrades to a note.
type HtmlFetchFn = (url: string) => Promise<string | { error: string }>;

async function rulesEvidenceLine(
  fetchHtml: HtmlFetchFn,
  rulesFn: VerifyRulesFn,
  buildUrl: string,
): Promise<string> {
  try {
    const html = await fetchHtml(buildUrl);
    if (typeof html !== "string")
      return `anti-patterns: not scanned (${html.error})`;
    const findings = await rulesFn({ html });
    if (!Array.isArray(findings)) throw new Error("rulesFn returned a non-array");
    if (findings.length === 0) return "anti-patterns: 0";
    const { SEVERITY_WEIGHTS } = await import("./audit-rules.js");
    let worst = findings[0];
    for (const f of findings.slice(1)) {
      if (SEVERITY_WEIGHTS[f.severity ?? "INFO"] > SEVERITY_WEIGHTS[worst.severity ?? "INFO"])
        worst = f;
    }
    return `anti-patterns: ${findings.length} (worst: ${worst.ruleId})`;
  } catch (err) {
    return `anti-patterns: not scanned (${err instanceof Error ? err.message : String(err)})`;
  }
}

// One evidence line for the opt-in fidelity block; null metrics print as n/a
// (never a fabricated 1). Reason text is redacted before capping and malformed
// result shapes fail closed instead of throwing.
export function fidelityEvidenceLine(f: FidelityResult): string {
  try {
    if (!f || typeof f !== "object") {
      return "fidelity: inconclusive (malformed fidelity result)";
    }
    const clean = (s: unknown): string => sanitizeEvidenceReason(s, 240);
    if (f.status !== "comparable") {
      const firstLimitation =
        Array.isArray(f.limitations) && typeof f.limitations[0] === "string"
          ? f.limitations[0]
          : "";
      const reason =
        (typeof f.error === "string" && f.error) || firstLimitation || "no comparable blocks";
      return `fidelity: inconclusive (${clean(reason)})`;
    }
    const metric = (v: unknown): string =>
      typeof v === "number" && Number.isFinite(v) ? v.toFixed(2) : "n/a";
    const m = f.metrics && typeof f.metrics === "object" ? f.metrics : ({} as FidelityResult["metrics"]);
    const c = f.counts && typeof f.counts === "object" ? f.counts : ({} as FidelityResult["counts"]);
    const num = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) ? v : 0;
    const p = f.pixel && typeof f.pixel === "object" ? f.pixel : null;
    const pixel = p
      ? `changed=${num(p.changedPixelFraction).toFixed(4)} mae=${num(p.meanAbsoluteChannelError).toFixed(4)}`
      : "n/a";
    return (
      `fidelity: comparable (matched=${num(c.matched)} ref=${num(c.referenceBlocks)} build=${num(c.buildBlocks)} refOnly=${num(c.refOnly)} buildOnly=${num(c.buildOnly)}; ` +
      `blockMatch=${metric(m.blockMatch)} text=${metric(m.text)} position=${metric(m.position)} overlap=${metric(m.overlap)} size=${metric(m.size)} color=${metric(m.color)} style=${metric(m.style)}; ` +
      `pixel ${pixel}${c.truncated === true ? "; truncated" : ""})`
    );
  } catch {
    return "fidelity: inconclusive (fidelity evidence could not be formatted)";
  }
}

// Motion fidelity failure degrades to a well-formed inconclusive result without
// touching legacy score/verdict. Kept local so this module keeps zero runtime
// imports (motion-fidelity.ts is lazy-imported).
function motionFidelityErrorResult(reason: string): MotionFidelityResult {
  const safe = sanitizeEvidenceReason(reason, 500) || "motion fidelity comparison failed";
  return {
    status: "inconclusive",
    metrics: {
      triggerRange: { meanPx: null, maxPx: null, score: null },
      trajectory: { rms: null, max: null, velocityCorrelation: null, score: null },
      timing: { durationMs: null, easingRms: null, score: null },
      placement: {
        precision: null,
        recall: null,
        missing: 0,
        extra: 0,
        pinMatches: null,
        snapMatches: null,
      },
      interactions: { stateScore: null, reverseRecall: null },
      visual: null,
      visualTracks: null,
      textAnimations: null,
      scenes: null,
    },
    deltas: [],
    aligned: { scrollSamples: 0, timeSamples: 0, interactionSteps: 0, viewport: "unknown" },
    limitations: [safe],
    error: safe,
  };
}

const MOTION_FIDELITY_DELTA_KINDS = new Set([
  "missing-track",
  "extra-track",
  "trigger-range",
  "trajectory",
  "duration",
  "easing",
  "keyframe",
  "stagger",
  "pin",
  "snap",
  "interaction-state",
  "visual-frame",
  "visual-track",
  "text-animation",
  "scene",
]);

/** Validate/coerce an injected motion-fidelity result; malformed shapes degrade to inconclusive. */
function normalizeMotionFidelityResult(raw: unknown): MotionFidelityResult {
  const bad = (): MotionFidelityResult =>
    motionFidelityErrorResult("motion fidelity comparison returned a malformed result");
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad();
    const rec = raw as Record<string, unknown>;
    const status = rec.status;
    if (status !== "comparable" && status !== "inconclusive") return bad();
    const nullableNumber = (value: unknown): number | null => {
      if (value === null) return null;
      if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("bad number");
      return value;
    };
    const objectOf = (value: unknown): Record<string, unknown> => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("bad object");
      return value as Record<string, unknown>;
    };
    const metricsRaw = objectOf(rec.metrics);

    const triggerRaw = objectOf(metricsRaw.triggerRange);
    const trajectoryRaw = objectOf(metricsRaw.trajectory);
    const timingRaw = objectOf(metricsRaw.timing);
    const placementRaw = objectOf(metricsRaw.placement);
    const interactionsRaw = objectOf(metricsRaw.interactions);
    const nonNegativeInt = (value: unknown): number => {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new Error("bad count");
      }
      return Math.trunc(value);
    };
    const nullableBool = (value: unknown): boolean | null => {
      if (value === null || typeof value === "boolean") return value;
      throw new Error("bad boolean");
    };
    let visual: MotionFidelityResult["metrics"]["visual"] = null;
    if (metricsRaw.visual !== null) {
      const visualRaw = objectOf(metricsRaw.visual);
      visual = {
        frameSimilarity: nullableNumber(visualRaw.frameSimilarity),
        changedPixelFraction: nullableNumber(visualRaw.changedPixelFraction),
        componentDeltaPx: nullableNumber(visualRaw.componentDeltaPx),
      };
    }
    const metrics: MotionFidelityResult["metrics"] = {
      triggerRange: {
        meanPx: nullableNumber(triggerRaw.meanPx),
        maxPx: nullableNumber(triggerRaw.maxPx),
        score: nullableNumber(triggerRaw.score),
      },
      trajectory: {
        rms: nullableNumber(trajectoryRaw.rms),
        max: nullableNumber(trajectoryRaw.max),
        velocityCorrelation: nullableNumber(trajectoryRaw.velocityCorrelation),
        score: nullableNumber(trajectoryRaw.score),
      },
      timing: {
        durationMs: nullableNumber(timingRaw.durationMs),
        easingRms: nullableNumber(timingRaw.easingRms),
        score: nullableNumber(timingRaw.score),
      },
      placement: {
        precision: nullableNumber(placementRaw.precision),
        recall: nullableNumber(placementRaw.recall),
        missing: nonNegativeInt(placementRaw.missing),
        extra: nonNegativeInt(placementRaw.extra),
        pinMatches: nullableBool(placementRaw.pinMatches),
        snapMatches: nullableBool(placementRaw.snapMatches),
      },
      interactions: {
        stateScore: nullableNumber(interactionsRaw.stateScore),
        reverseRecall: nullableNumber(interactionsRaw.reverseRecall),
      },
      visual,
    };
    if (Object.prototype.hasOwnProperty.call(metricsRaw, "visualTracks")) {
      if (metricsRaw.visualTracks === null) {
        metrics.visualTracks = null;
      } else {
        const vtRaw = objectOf(metricsRaw.visualTracks);
        metrics.visualTracks = {
          matched: nonNegativeInt(vtRaw.matched),
          missing: nonNegativeInt(vtRaw.missing),
          extra: nonNegativeInt(vtRaw.extra),
          rendererMatches: nullableNumber(vtRaw.rendererMatches),
          frameSimilarity: nullableNumber(vtRaw.frameSimilarity),
          maxFrameDelta: nullableNumber(vtRaw.maxFrameDelta),
        };
      }
    }
    if (Object.prototype.hasOwnProperty.call(metricsRaw, "textAnimations")) {
      if (metricsRaw.textAnimations === null) {
        metrics.textAnimations = null;
      } else {
        const textRaw = objectOf(metricsRaw.textAnimations);
        metrics.textAnimations = {
          matched: nonNegativeInt(textRaw.matched),
          missing: nonNegativeInt(textRaw.missing),
          extra: nonNegativeInt(textRaw.extra),
          kindMatches: nullableNumber(textRaw.kindMatches),
          finalMatches: nullableNumber(textRaw.finalMatches),
          sequenceSimilarity: nullableNumber(textRaw.sequenceSimilarity),
        };
      }
    }
    if (Object.prototype.hasOwnProperty.call(metricsRaw, "scenes")) {
      if (metricsRaw.scenes === null) {
        metrics.scenes = null;
      } else {
        const scenesRaw = objectOf(metricsRaw.scenes);
        metrics.scenes = {
          matched: nonNegativeInt(scenesRaw.matched),
          missing: nonNegativeInt(scenesRaw.missing),
          extra: nonNegativeInt(scenesRaw.extra),
          labelMatches: nullableNumber(scenesRaw.labelMatches),
          timingDeltaMs: nullableNumber(scenesRaw.timingDeltaMs),
          timingDeltaPx: nullableNumber(scenesRaw.timingDeltaPx),
        };
      }
    }

    if (!Array.isArray(rec.deltas)) return bad();
    const deltas: MotionFidelityResult["deltas"] = [];
    for (const rawDelta of rec.deltas.slice(0, 25)) {
      const delta = objectOf(rawDelta);
      if (typeof delta.kind !== "string" || !MOTION_FIDELITY_DELTA_KINDS.has(delta.kind)) {
        throw new Error("bad delta kind");
      }
      if (delta.selector !== null && typeof delta.selector !== "string") {
        throw new Error("bad delta selector");
      }
      if (typeof delta.severity !== "number" || !Number.isFinite(delta.severity)) {
        throw new Error("bad delta severity");
      }
      const valueOf = (value: unknown): string | number | null => {
        if (value === null) return null;
        if (typeof value === "number" && Number.isFinite(value)) return value;
        if (typeof value === "string") return redactEvidenceText(value).slice(0, 160);
        throw new Error("bad delta value");
      };
      if (typeof delta.detail !== "string") throw new Error("bad delta detail");
      const selectorText =
        typeof delta.selector === "string"
          ? redactEvidenceText(delta.selector).slice(0, 200) || null
          : null;
      deltas.push({
        kind: delta.kind as MotionFidelityResult["deltas"][number]["kind"],
        selector: selectorText,
        severity: Math.min(1, Math.max(0, delta.severity)),
        reference: valueOf(delta.reference),
        build: valueOf(delta.build),
        detail: redactEvidenceText(delta.detail).slice(0, 300),
      });
    }

    const alignedRaw = objectOf(rec.aligned);
    if (typeof alignedRaw.viewport !== "string") return bad();
    let alignedCounts: { scrollSamples: number; timeSamples: number; interactionSteps: number };
    try {
      alignedCounts = {
        scrollSamples: nonNegativeInt(alignedRaw.scrollSamples),
        timeSamples: nonNegativeInt(alignedRaw.timeSamples),
        interactionSteps: nonNegativeInt(alignedRaw.interactionSteps),
      };
    } catch {
      return bad();
    }
    const viewport = sanitizeEvidenceReason(alignedRaw.viewport, 120) || "unknown";
    if (
      !Array.isArray(rec.limitations) ||
      rec.limitations.some((item: unknown) => typeof item !== "string")
    ) {
      return bad();
    }
    const limitations = (rec.limitations as string[])
      .map((item) => sanitizeEvidenceReason(item, 300))
      .filter(Boolean)
      .slice(0, 30);
    let error: string | undefined;
    if (rec.error !== undefined) {
      if (typeof rec.error !== "string") return bad();
      const clean = sanitizeEvidenceReason(rec.error, 500);
      if (clean) error = clean;
    }
    return {
      status,
      metrics,
      deltas,
      aligned: {
        ...alignedCounts,
        viewport,
      },
      limitations,
      ...(error ? { error } : {}),
    };
  } catch {
    return bad();
  }
}

// One evidence line for the opt-in motionFidelity block; null metrics print as
// n/a (never a fabricated 1). Reason text is redacted before capping and
// malformed result shapes fail closed instead of throwing.
export function motionFidelityEvidenceLine(m: MotionFidelityResult): string {
  try {
    if (!m || typeof m !== "object") {
      return "motion fidelity: inconclusive (malformed motion fidelity result)";
    }
    const clean = (value: unknown): string => sanitizeEvidenceReason(value, 240);
    if (m.status !== "comparable") {
      const firstLimitation =
        Array.isArray(m.limitations) && typeof m.limitations[0] === "string"
          ? m.limitations[0]
          : "";
      const reason =
        (typeof m.error === "string" && m.error) ||
        firstLimitation ||
        "no comparable motion evidence";
      return `motion fidelity: inconclusive (${clean(reason)})`;
    }
    const metric = (value: unknown): string =>
      typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "n/a";
    const numeric = (value: unknown): number =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    const bool = (value: unknown): string =>
      typeof value === "boolean" ? String(value) : "n/a";
    const metrics = m.metrics && typeof m.metrics === "object" ? (m.metrics as any) : {};
    const triggerRange = metrics.triggerRange ?? {};
    const trajectory = metrics.trajectory ?? {};
    const timing = metrics.timing ?? {};
    const placement = metrics.placement ?? {};
    const interactions = metrics.interactions ?? {};
    const visual =
      metrics.visual && typeof metrics.visual === "object" ? metrics.visual : null;
    const visualText = visual
      ? `; visual frame=${metric(visual.frameSimilarity)} changed=${metric(visual.changedPixelFraction)} rect=${metric(visual.componentDeltaPx)}px`
      : "";
    return (
      `motion fidelity: comparable (missing=${numeric(placement.missing)} extra=${numeric(placement.extra)}; ` +
      `triggerRange mean=${metric(triggerRange.meanPx)}px max=${metric(triggerRange.maxPx)}px score=${metric(triggerRange.score)}; ` +
      `trajectory rms=${metric(trajectory.rms)} max=${metric(trajectory.max)} velocity=${metric(trajectory.velocityCorrelation)} score=${metric(trajectory.score)}; ` +
      `timing durationMs=${metric(timing.durationMs)} easingRms=${metric(timing.easingRms)} score=${metric(timing.score)}; ` +
      `placement precision=${metric(placement.precision)} recall=${metric(placement.recall)} pin=${bool(placement.pinMatches)} snap=${bool(placement.snapMatches)}; ` +
      `interactions state=${metric(interactions.stateScore)} reverse=${metric(interactions.reverseRecall)}; ` +
      `deltas=${Array.isArray(m.deltas) ? m.deltas.length : 0}${visualText})`
    );
  } catch {
    return "motion fidelity: inconclusive (motion fidelity evidence could not be formatted)";
  }
}

export async function verifyBuild(
  args: {
    buildUrl: string;
    referenceUrl: string;
    waitStrategy?: WaitStrategy;
    viewport?: ViewportName;
    // D2 opt-in: structural body-subtree diff (evidence-only, like perf/rules).
    domDiff?: boolean;
    // Opt-in DOM+visual fidelity gate (evidence-only, like perf/rules).
    fidelity?: boolean;
    // Opt-in aligned motion fidelity gate (evidence-only, like perf/rules).
    motionFidelity?: boolean;
    // Opt-in 3D pixel gate: replays the reference pack's checkpoints on the build.
    scene3d?: Scene3dVerifyOptions;
    // <cache>/scene-captures, injected by the handler when scene3d is requested.
    sceneDir?: string;
    // Injectable fakes for tests; lazily-imported defaults otherwise.
    structureFn?: VerifyStructureFn;
    sceneFn?: VerifySceneFn;
    fidelityFn?: VerifyFidelityFn;
    motionFidelityFn?: VerifyMotionFidelityFn;
    scrollFn?: VerifyScrollFn;
    hoverFn?: VerifyHoverFn;
    componentFn?: VerifyComponentFn;
    // Aegon-port evidence knobs (evidence-only; offline tests inject fakes).
    perfFn?: VerifyPerfFn;
    rulesFn?: VerifyRulesFn;
    fetchFn?: typeof fetch;
    // TEST ONLY seams for the scene network guard; not exposed by a schema.
    allowPrivateOrigins?: string[];
    resolveHost?: (hostname: string) => Promise<string[]>;
    /** TEST ONLY: Playwright loader shared by the default acquisitions and the scene gate. */
    loader?: () => Promise<any>;
    /** Client cancellation; an abort short-circuits before any acquisition. */
    signal?: AbortSignal;
  },
): Promise<VerifyReport | { error: string }> {
  if (args.signal?.aborted) return { error: "Verification cancelled by the client." };
  // One shared wait/viewport profile for every capture of a verification run.
  const networkOpts = { waitStrategy: args.waitStrategy, viewport: args.viewport };

  // Scene-enabled verification owns ONE guard: it exists before any
  // acquisition, every browser is launched behind its proxy, and the HTML GET
  // dials only the address it validated. A blocked URL means no request at all.
  let sceneGuard: SceneNetworkGuard | undefined;
  let guardedHtmlFetch: HtmlFetchFn | undefined;
  if (args.scene3d) {
    let reason = "";
    try {
      const sceneNetwork = await import("./scene-capture.js");
      const created = await sceneNetwork.createSceneNetworkGuard({
        resolveHost: args.resolveHost,
        allowPrivateOrigins: args.allowPrivateOrigins,
      });
      if ("error" in created) {
        reason = created.error;
      } else {
        sceneGuard = created;
        guardedHtmlFetch = (url) => sceneNetwork.fetchSceneHtml(created.gate, url);
        // Sequential on purpose: a refused reference URL must not spend a
        // lookup on the build URL.
        const refOk = await created.gate.allows(args.referenceUrl).catch(() => false);
        const buildOk = refOk
          ? await created.gate.allows(args.buildUrl).catch(() => false)
          : false;
        if (!refOk || !buildOk) {
          reason =
            `refusing scene-enabled verification: ${!refOk ? "the reference URL" : "the build URL"} ` +
            "does not resolve exclusively to public addresses (or is not http(s)); no request was made.";
        }
      }
    } catch (err) {
      reason = `could not start the scene3d network guard: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (reason) {
      if (sceneGuard) await sceneGuard.close().catch(() => undefined);
      return sceneGuardUnavailableReport(args, reason);
    }
  }
  const proxyServer = sceneGuard?.proxy.url;
  const structureFn =
    args.structureFn ??
    ((url: string) =>
      import("./structure.js").then((m) =>
        m.analyzePageStructure(url, args.loader, undefined, {
          ...networkOpts,
          ...(proxyServer ? { proxyServer } : {}),
        }),
      ));
  const scrollFn =
    args.scrollFn ??
    ((url: string) =>
      import("./census.js").then((m) =>
        m.captureScrollCensus(url, {
          ...networkOpts,
          ...(args.loader ? { loader: args.loader } : {}),
          ...(proxyServer ? { proxyServer } : {}),
        }),
      ));
  const hoverFn =
    args.hoverFn ??
    ((url: string) =>
      import("./hover-census.js").then((m) =>
        m.captureHoverCensus(url, {
          ...networkOpts,
          ...(args.loader ? { loader: args.loader } : {}),
          ...(proxyServer ? { proxyServer } : {}),
        }),
      ));
  const perfFn =
    args.perfFn ??
    ((url: string, perfOpts?: { seconds?: number }) =>
      import("./perf-live.js").then((m) =>
        m.measureRuntime(url, {
          ...perfOpts,
          ...(proxyServer ? { proxyServer } : {}),
        }),
      ));
  const rulesFn =
    args.rulesFn ??
    ((inputs: { html: string }) =>
      import("./audit-rules.js").then((m) => m.scanAntiPatterns(inputs)));
  const componentFn =
    args.componentFn ??
    ((url: string) =>
      import("./component.js").then((m) =>
        m.captureComponent(url, {
          selector: "body",
          maxNodes: 1200,
          viewport: args.viewport,
          ...(args.loader ? { loader: args.loader } : {}),
          ...(proxyServer ? { proxyServer } : {}),
        }),
      ));
  const fetchFn = args.fetchFn ?? fetch;
  // Injected fetch is an offline test seam; the production default is the
  // guarded reader whenever a scene guard exists.
  const fetchHtml: HtmlFetchFn = args.fetchFn
    ? (url) => fetchBuildHtml(args.fetchFn!, url)
    : (guardedHtmlFetch ?? ((url) => fetchBuildHtml(fetch, url)));
  try {
    // Structure scan first: bands gate everything downstream, so a page that
    // won't load is reported before any motion capture spends time on it.
    const [refStruct, buildStruct] = await Promise.all([
      structureFn(args.referenceUrl),
      structureFn(args.buildUrl),
    ]);
    if ("error" in refStruct)
      return { error: `could not structure-scan reference page: ${refStruct.error}` };
    if ("error" in buildStruct)
      return { error: `could not structure-scan build page: ${buildStruct.error}` };

    const [refScroll, buildScroll] = await Promise.all([
      scrollFn(args.referenceUrl),
      scrollFn(args.buildUrl),
    ]);
    // Headless browser is the likely cause — the censuses need Playwright.
    if ("error" in refScroll)
      return { error: `motion census failed for reference page: ${refScroll.error} (headless browser required)` };
    if ("error" in buildScroll)
      return { error: `motion census failed for build page: ${buildScroll.error} (headless browser required)` };

    // Hover censuses are presence-only: surfaced in the JSON but they never
    // move the score, which stays scroll-focused.
    const [refHover, buildHover] = await Promise.allSettled([
      hoverFn(args.referenceUrl),
      hoverFn(args.buildUrl),
    ]);
    const hoverNote = (r: PromiseSettledResult<HoverCensus | { error: string }>) =>
      r.status === "fulfilled" && !("error" in r.value)
        ? `${r.value.samples.length} samples`
        : "unavailable";
    const hoverEvidence = `Hover: reference ${hoverNote(refHover)}, build ${hoverNote(buildHover)} (presence only)`;

    // Structure bands reach compareBands's BandRow shape. PageBand names the
    // field `background`, but tests/fixture-census callers may pass the `bg`
    // spelling — accept both.
    const bandRows = (bands: (PageBand & { bg?: string | null })[]) =>
      bands.map((b) => ({
        label: b.label ?? "",
        bg: b.bg ?? b.background ?? "",
        tag: b.tag,
        height: b.height,
      }));
    const bands = compareBands(bandRows(refStruct.bands), bandRows(buildStruct.bands));
    const refFp = motionFingerprint(refScroll);
    const buildFp = motionFingerprint(buildScroll);
    const motionScore = motionDiffScore(refFp, buildFp);
    const { overall, verdict, evidence } = verdictFrom(bands.score, motionScore);

    // Acquisition disclosure: the score above is a pure function of the two
    // fingerprints (identical saved inputs ⇒ identical score), but the live
    // fixed waits can sample different states of an async page. The full block
    // and capture line are added only when BOTH censuses carry acquisition;
    // the motion-line mutation suffix is added when either side reports
    // stable:false. Output stays unchanged when acquisition is absent.
    const refAcq = refScroll.acquisition;
    const buildAcq = buildScroll.acquisition;
    const captureUnstable = refAcq?.stable === false || buildAcq?.stable === false;
    if (captureUnstable) {
      evidence[1] = `${evidence[1]} (capture unstable: page changed during sampling)`;
    }
    const captureLine =
      refAcq && buildAcq ? captureEvidenceLine(refAcq, buildAcq) : null;

    // Aegon-port evidence pass, AFTER the score-derived lines. Evidence only:
    // never touches bands/motion/overall/verdict; every failure degrades to a
    // one-line note. Runs only on this happy path — the early {error} returns
    // above (structure/scroll) never reach it, so measurement is never
    // started for a run that already failed.
    const rulesLine = await rulesEvidenceLine(fetchHtml, rulesFn, args.buildUrl);
    const perfLine = await perfEvidenceLine(perfFn, args.buildUrl);

    // D2 opt-in dom-structure diff: a third capture pair (body subtree,
    // selector "body" / maxNodes 1200) run on BOTH urls. Evidence-only like
    // the perf/anti-patterns pass: the line and the payload key exist only
    // when the caller asked for it, so the default report stays byte-identical.
    let domLine: string | null = null;
    let domDiff: DomDiffResult | undefined;
    if (args.domDiff) {
      const settled = await Promise.allSettled([
        componentFn(args.referenceUrl),
        componentFn(args.buildUrl),
      ]);
      const pack = (r: PromiseSettledResult<ComponentPack | { error: string }>): DomDiffInput =>
        r.status === "fulfilled"
          ? r.value
          : { error: r.reason instanceof Error ? r.reason.message : String(r.reason) };
      const diff = diffComponentTrees(pack(settled[0]), pack(settled[1]), { maxNodes: 1200 });
      domDiff = diff;
      // "(incomplete)" suffix: counts alone would read as a verified match
      // when the scans errored/truncated (absence of evidence ≠ evidence).
      domLine =
        `dom: ${diff.missing.length} missing, ${diff.extra.length} extra, ${diff.rectDrift.length} rectDrift (body)` +
        (diff.incomplete ? " (incomplete)" : "");
    }

    // Opt-in 3D gate: runs after the legacy score is final, touches neither
    // overall nor verdict, and degrades to an inconclusive block on failure.
    let scene3d: Scene3dVerifyResult | undefined;
    if (args.scene3d) {
      const sceneFn =
        args.sceneFn ??
        ((sceneArgs) =>
          import("./scene-verify.js").then((m) =>
            m.verifyScene3d({
              ...sceneArgs,
              ...(args.loader ? { loader: args.loader } : {}),
            }),
          ));
      try {
        const result = await sceneFn({
          ...args.scene3d,
          buildUrl: args.buildUrl,
          sceneDir: args.sceneDir,
          ...(sceneGuard ? { networkGuard: sceneGuard } : {}),
          ...(args.signal ? { signal: args.signal } : {}),
        });
        scene3d = "error" in result ? sceneErrorResult(result.error) : result;
      } catch (err) {
        scene3d = sceneErrorResult(err instanceof Error ? err.message : String(err));
      }
    }

    // Opt-in DOM+visual fidelity gate: runs after the legacy score/verdict are
    // final, touches neither, and degrades to an inconclusive block on failure.
    let fidelity: FidelityResult | undefined;
    let fidelityLine: string | null = null;
    if (args.fidelity) {
      const fidelityFn: VerifyFidelityFn =
        args.fidelityFn ??
        ((fidelityArgs) =>
          import("./fidelity.js").then((m) =>
            m.verifyFidelity({
              ...fidelityArgs,
              ...(args.loader ? { loader: args.loader } : {}),
            }),
          ));
      try {
        if (args.signal?.aborted) {
          fidelity = fidelityErrorResult("Verification cancelled by the client.");
        } else {
          const result = await fidelityFn({
            referenceUrl: args.referenceUrl,
            buildUrl: args.buildUrl,
            ...(args.viewport ? { viewport: args.viewport } : {}),
            ...(args.waitStrategy ? { waitStrategy: args.waitStrategy } : {}),
            ...(proxyServer ? { proxyServer } : {}),
            ...(args.signal ? { signal: args.signal } : {}),
          });
          fidelity = normalizeFidelityResult(result);
        }
      } catch (err) {
        // Redact the FULL reason first, then cap: slicing a credential URL
        // before redaction can cut it before '@' and leak the userinfo prefix.
        const reason = sanitizeEvidenceReason(
          err instanceof Error ? err.message : String(err),
          500,
        );
        fidelity = fidelityErrorResult(reason || "fidelity comparison failed");
      }
      try {
        fidelityLine = fidelityEvidenceLine(fidelity);
      } catch {
        fidelity = fidelityErrorResult("fidelity evidence could not be formatted");
        fidelityLine = fidelityEvidenceLine(fidelity);
      }
    }

    // Opt-in aligned motion fidelity gate: runs after the legacy score/verdict
    // are final, touches neither, and degrades to an inconclusive block.
    let motionFidelity: MotionFidelityResult | undefined;
    let motionFidelityLine: string | null = null;
    if (args.motionFidelity) {
      const motionFidelityFn: VerifyMotionFidelityFn =
        args.motionFidelityFn ??
        ((mfArgs) =>
          import("./motion-fidelity.js").then((m) =>
            m.verifyMotionFidelity({
              ...mfArgs,
              ...(args.loader ? { loader: args.loader } : {}),
            }),
          ));
      try {
        if (args.signal?.aborted) {
          motionFidelity = motionFidelityErrorResult("Verification cancelled by the client.");
        } else {
          const result = await motionFidelityFn({
            referenceUrl: args.referenceUrl,
            buildUrl: args.buildUrl,
            ...(args.viewport ? { viewport: args.viewport } : {}),
            ...(args.waitStrategy ? { waitStrategy: args.waitStrategy } : {}),
            ...(proxyServer ? { proxyServer } : {}),
            ...(args.signal ? { signal: args.signal } : {}),
          });
          motionFidelity = normalizeMotionFidelityResult(result);
        }
      } catch (err) {
        const reason = sanitizeEvidenceReason(
          err instanceof Error ? err.message : String(err),
          500,
        );
        motionFidelity = motionFidelityErrorResult(
          reason || "motion fidelity comparison failed",
        );
      }
      try {
        motionFidelityLine = motionFidelityEvidenceLine(motionFidelity);
      } catch {
        motionFidelity = motionFidelityErrorResult(
          "motion fidelity evidence could not be formatted",
        );
        motionFidelityLine = motionFidelityEvidenceLine(motionFidelity);
      }
    }

    return {
      buildUrl: args.buildUrl,
      referenceUrl: args.referenceUrl,
      bands,
      motion: {
        score: motionScore,
        refFingerprint: refFp,
        buildFingerprint: buildFp,
        ...(refAcq && buildAcq
          ? { acquisition: { reference: refAcq, build: buildAcq } }
          : {}),
      },
      overall,
      verdict,
      // Display order per the plan: perf line first, then anti-patterns.
      evidence: [
        evidence[0],
        evidence[1],
        evidence[2],
        hoverEvidence,
        perfLine,
        rulesLine,
        ...(domLine ? [domLine] : []),
        ...(captureLine ? [captureLine] : []),
        ...(fidelityLine ? [fidelityLine] : []),
        ...(motionFidelityLine ? [motionFidelityLine] : []),
      ],
      // Key absent when domDiff/fidelity/motionFidelity are off — pinned by keys-absence tests.
      ...(domDiff ? { domDiff } : {}),
      ...(scene3d ? { scene3d } : {}),
      ...(fidelity ? { fidelity } : {}),
      ...(motionFidelity ? { motionFidelity } : {}),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (sceneGuard) await sceneGuard.close().catch(() => undefined);
  }
}

// ---- C3 token-diet helpers ----
// Pure compaction of capture results for the tools' `compact` flag. Strip
// rules (plan Task C3): heavy per-element detail → counts; every top-level
// numeric, trigger list and flag stays. census.ts / hover-census.ts are out
// of this wave's scope, so the helpers live here (this module already owns
// the ScrollCensus/HoverCensus typings).

/** ScrollCensus → diet: anims lose keyframes/durations/easings (props→count); scrubCurves → count. */
export function compactScrollCensus(c: ScrollCensus): {
  url: string;
  capturedAt: number;
  counts: ScrollCensus["counts"];
  nativeScrollTimelines: number;
  svgStrokes: string[];
  gsapRegistryCount: number;
  gsapTriggers: Array<Omit<ScrollCensus["gsapTriggers"][number], "vars">>;
  animCount: number;
  scrubCount: number;
  pinCount: number;
  scrubCurveCount: number;
  reducedMotion: boolean;
  acquisition?: ScrollCensus["acquisition"];
} {
  return {
    url: c.url,
    capturedAt: c.capturedAt,
    ...(c.acquisition ? { acquisition: c.acquisition } : {}),
    counts: c.counts,
    nativeScrollTimelines: c.nativeScrollTimelines,
    svgStrokes: c.svgStrokes,
    gsapRegistryCount: c.gsapRegistryCount,
    // Registry rows keep their compiled numerics; the bounded (but verbose)
    // tween vars map is the per-trigger detail that gets stripped.
    gsapTriggers: c.gsapTriggers.map((g) => ({
      selector: g.selector,
      scrub: g.scrub,
      pin: g.pin,
      startPx: g.startPx,
      endPx: g.endPx,
      progress: g.progress,
    })),
    animCount: c.anims.length,
    scrubCount: c.anims.filter((a) => a.scrub).length,
    pinCount: c.anims.filter((a) => a.pin).length,
    scrubCurveCount: c.scrubCurves?.length ?? 0,
    reducedMotion: c.reducedMotion,
  };
}

/** HoverCensus → diet: sample bodies (computed-style rows, trails) → selectors + count. */
export function compactHoverCensus(h: HoverCensus): {
  url: string;
  capturedAt: number;
  hoverRuleCount: number;
  candidates: number;
  sampleCount: number;
  sampleSelectors: string[];
  note?: string;
  reducedMotion: boolean;
} {
  return {
    url: h.url,
    capturedAt: h.capturedAt,
    hoverRuleCount: h.hoverRuleCount,
    candidates: h.candidates,
    sampleCount: h.samples.length,
    sampleSelectors: h.samples.map((s) => s.selector),
    ...(h.note !== undefined ? { note: h.note } : {}),
    reducedMotion: h.reducedMotion,
  };
}
