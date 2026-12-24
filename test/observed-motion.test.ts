import { describe, expect, it } from "vitest";
import {
  captureObservedMotion,
  OBSERVED_MOTION_BASE_LIMITATION,
  OBSERVED_MOTION_CLEANUP_SNIPPET,
  OBSERVED_MOTION_INIT_SNIPPET,
  OBSERVED_MOTION_ROOT_SNIPPET,
  OBSERVED_MOTION_STEP_SNIPPET,
  OBSERVED_PROPS,
  reduceObservedMotion,
  type ObservedMotionRawCandidate,
  type ObservedMotionRawCapture,
} from "../src/observed-motion.js";
import {
  ACQUISITION_HEIGHT,
  captureScrollCensus,
  SCROLL_CENSUS_SNIPPET,
  type ScrollScan,
} from "../src/census.js";
import { SCROLL_TO_SNIPPET } from "../src/page-probe.js";

const candidate = (
  selector: string,
  tag: string,
  styles: Record<string, string>,
): ObservedMotionRawCandidate => ({ selector, tag, styles });

const rawCapture = (
  ys: number[],
  rowsByStep: Record<number, { index: number; props: Record<string, string> }[]>,
  candidates: ObservedMotionRawCandidate[],
  extra: Partial<ObservedMotionRawCapture> = {},
): ObservedMotionRawCapture => ({
  scrollMode: "document",
  maxScrollPx: ys.length > 0 ? ys[ys.length - 1]! : 0,
  steps: ys.length,
  candidates,
  stepSamples: ys.map((y, i) => ({ y, rows: rowsByStep[i] ?? [] })),
  ...extra,
});

describe("reduceObservedMotion", () => {
  it("builds a scrub track with compressed keyframes, changed props only, and range bounds", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300, 400, 500, 600],
        {
          2: [{ index: 0, props: { opacity: "0.25", transform: "translateY(30px)" } }],
          3: [{ index: 0, props: { opacity: "0.5", transform: "translateY(20px)" } }],
          4: [{ index: 0, props: { opacity: "0.75", transform: "translateY(10px)" } }],
          5: [{ index: 0, props: { opacity: "1", transform: "translateY(0px)" } }],
        },
        [
          candidate("main>section>div.card>h2", "h2", {
            transform: "translateY(40px)",
            opacity: "0",
          }),
        ],
      ),
    );
    expect(result.scrollMode).toBe("document");
    expect(result.scrollRoot).toBeUndefined();
    expect(result.maxScrollPx).toBe(600);
    expect(result.steps).toBe(7);
    expect(result.candidateCount).toBe(1);
    expect(result.changedCount).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.limitations).toContain(OBSERVED_MOTION_BASE_LIMITATION);
    expect(result.tracks).toHaveLength(1);
    const track = result.tracks[0]!;
    expect(track.source).toBe("observed");
    expect(track.selector).toBe("main>section>div.card>h2");
    expect(track.tag).toBe("h2");
    expect(track.props).toEqual(["transform", "opacity"]);
    // First change is at sample 2 (y=200); keyframe progress is measured from
    // the previous sample (y=100), so startPx is that anchor position.
    expect(track.startPx).toBe(100);
    // Last change at sample 5 (y=500); sample 6 is unchanged, so the range
    // ends at the last observed change rather than the end of the sweep.
    expect(track.endPx).toBe(500);
    expect(track.scrub).toBe(true);
    expect(track.pin).toBe(false);
    expect(track.keyframes.length).toBeGreaterThanOrEqual(2);
    expect(track.keyframes.length).toBeLessThanOrEqual(6);
    expect(track.keyframes[0]).toEqual({
      progress: 0,
      styles: { transform: "translateY(40px)", opacity: "0" },
    });
    expect(track.keyframes[track.keyframes.length - 1]).toEqual({
      progress: 1,
      styles: { transform: "translateY(0px)", opacity: "1" },
    });
    for (let i = 1; i < track.keyframes.length; i++) {
      expect(track.keyframes[i]!.progress).toBeGreaterThan(track.keyframes[i - 1]!.progress);
      for (const key of Object.keys(track.keyframes[i]!.styles)) {
        expect(track.props).toContain(key);
      }
    }
  });

  it("extends endPx to maxScrollPx when changes continue through the final sample", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300],
        {
          1: [{ index: 0, props: { transform: "translateY(20px)" } }],
          2: [{ index: 0, props: { transform: "translateY(10px)" } }],
          3: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [candidate("#hero", "div", { transform: "translateY(30px)" })],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.startPx).toBe(0);
    expect(track.endPx).toBe(300);
    expect(track.scrub).toBe(true);
    expect(track.keyframes.length).toBe(4);
  });

  it("keeps endPx at the last observed change when the sweep stopped early", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300],
        {
          1: [{ index: 0, props: { transform: "translateY(20px)" } }],
          2: [{ index: 0, props: { transform: "translateY(10px)" } }],
          3: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [candidate("#hero", "div", { transform: "translateY(30px)" })],
        { maxScrollPx: 1000, sweepCompleted: false, truncated: true },
      ),
    );
    const track = result.tracks[0]!;
    expect(track.startPx).toBe(0);
    expect(track.endPx).toBe(300);
    expect(track.scrub).toBe(true);
  });

  it("marks a single discrete enter/step reveal as scrub=false with initial and final keyframes", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300, 400],
        {
          2: [{ index: 0, props: { transform: "translateY(0px)", opacity: "1" } }],
        },
        [
          candidate("section>div.reveal", "div", {
            transform: "translateY(40px)",
            opacity: "0",
          }),
        ],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.scrub).toBe(false);
    expect(track.startPx).toBe(200);
    expect(track.endPx).toBe(200);
    expect(track.keyframes).toEqual([
      { progress: 0, styles: { transform: "translateY(40px)", opacity: "0" } },
      { progress: 1, styles: { transform: "translateY(0px)", opacity: "1" } },
    ]);
  });

  it("merges multiple props changed at different samples and carries prior values", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200, 300],
        {
          1: [{ index: 0, props: { opacity: "0.5" } }],
          2: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [
          candidate("#block", "div", {
            transform: "translateY(40px)",
            opacity: "0",
          }),
        ],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.props).toEqual(["transform", "opacity"]);
    expect(track.startPx).toBe(0);
    expect(track.endPx).toBe(200);
    expect(track.scrub).toBe(true);
    expect(track.keyframes).toEqual([
      { progress: 0, styles: { transform: "translateY(40px)", opacity: "0" } },
      { progress: 0.5, styles: { transform: "translateY(40px)", opacity: "0.5" } },
      { progress: 1, styles: { transform: "translateY(0px)", opacity: "0.5" } },
    ]);
  });

  it("aligns scrub startPx with the anchor sample used for frame progress 0", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 200, 400, 600, 800],
        {
          1: [{ index: 0, props: { opacity: "0.25" } }],
          2: [{ index: 0, props: { opacity: "0.5" } }],
          3: [{ index: 0, props: { opacity: "0.75" } }],
          4: [{ index: 0, props: { opacity: "1" } }],
        },
        [candidate("html>body>div:nth-of-type(1)", "div", { opacity: "0" })],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.scrub).toBe(true);
    // Opacity first changes at y=200; the anchor sample is y=0, which is where
    // keyframe progress 0 sits, so startPx must be 0 rather than 200.
    expect(track.startPx).toBe(0);
    expect(track.endPx).toBe(800);
    expect(track.keyframes[0]).toEqual({ progress: 0, styles: { opacity: "0" } });
    expect(track.keyframes.map((frame) => frame.progress)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(track.keyframes.map((frame) => frame.styles.opacity)).toEqual([
      "0",
      "0.25",
      "0.5",
      "0.75",
      "1",
    ]);
  });

  it("detects stagger groups (>=3 same-props tracks in a similar range) and shared-range groups", () => {
    const ys = [0, 1850, 1900, 1950, 2000, 2050, 2100, 3900, 3950, 4000, 4050, 4100, 5000];
    const rows: Record<number, { index: number; props: Record<string, string> }[]> = {};
    const staggerIdx = [0, 1, 2, 3];
    const startSamples = [2, 3, 4, 5];
    const endSamples = [7, 8, 9, 10];
    const staggerStyle = { transform: "translateY(0px)" };
    for (let i = 0; i < staggerIdx.length; i++) {
      const idx = staggerIdx[i]!;
      const ss = startSamples[i]!;
      const es = endSamples[i]!;
      (rows[ss] ??= []).push({ index: idx, props: { transform: "translateY(20px)" } });
      (rows[es] ??= []).push({ index: idx, props: staggerStyle });
    }
    // Three unassigned tracks with different props signatures sharing a range.
    (rows[2] ??= []).push({ index: 4, props: { opacity: "0.5" } });
    (rows[7] ??= []).push({ index: 4, props: { opacity: "1" } });
    (rows[3] ??= []).push({ index: 5, props: { color: "rgb(1, 2, 3)" } });
    (rows[8] ??= []).push({ index: 5, props: { color: "rgb(4, 5, 6)" } });
    (rows[4] ??= []).push({ index: 6, props: { filter: "blur(2px)" } });
    (rows[9] ??= []).push({ index: 6, props: { filter: "blur(0px)" } });
    const styles = {
      transform: "translateY(40px)",
      opacity: "0",
      color: "rgb(0, 0, 0)",
      filter: "blur(4px)",
    };
    const result = reduceObservedMotion(
      rawCapture(
        ys,
        rows,
        [
          candidate("#a", "div", styles),
          candidate("#b", "div", styles),
          candidate("#c", "div", styles),
          candidate("#d", "div", styles),
          candidate("#e", "div", styles),
          candidate("#f", "div", styles),
          candidate("#g", "div", styles),
        ],
        { maxScrollPx: 10000 },
      ),
    );
    expect(result.tracks).toHaveLength(7);
    expect(result.groups).toHaveLength(2);
    const stagger = result.groups.find((g) => g.kind === "stagger")!;
    expect(stagger.id).toBe("stagger-1");
    expect(stagger.selectors).toEqual(["#a", "#b", "#c", "#d"]);
    expect(stagger.startPx).toBe(1850);
    expect(stagger.endPx).toBe(4050);
    for (const track of result.tracks.slice(0, 4)) {
      expect(track.staggerGroup).toBe("stagger-1");
    }
    const shared = result.groups.find((g) => g.kind === "shared-range")!;
    expect(shared.id).toBe("shared-1");
    expect(shared.selectors).toEqual(["#e", "#f", "#g"]);
    expect(shared.startPx).toBe(1850);
    expect(shared.endPx).toBe(4000);
    for (const track of result.tracks.slice(4)) {
      expect(track.staggerGroup).toBeUndefined();
    }
  });

  it("does not group fewer than three tracks", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        {
          1: [
            { index: 0, props: { transform: "translateY(0px)" } },
            { index: 1, props: { transform: "translateY(0px)" } },
          ],
        },
        [
          candidate("#a", "div", { transform: "translateY(10px)" }),
          candidate("#b", "div", { transform: "translateY(10px)" }),
        ],
      ),
    );
    expect(result.tracks).toHaveLength(2);
    expect(result.groups).toEqual([]);
  });

  it("caps tracks/changedCount, clips values, selectors and tags, and flags truncation", () => {
    const candidates: ObservedMotionRawCandidate[] = [];
    const rows: { index: number; props: Record<string, string> }[] = [];
    const longValue = "x".repeat(200);
    for (let i = 0; i < 65; i++) {
      candidates.push({
        selector: i === 0 ? "a".repeat(250) : "#n" + i,
        tag: i === 0 ? "DIV".repeat(20) : "div",
        styles: { transform: "none" },
      });
      rows.push({
        index: i,
        props: {
          transform: i === 0 ? longValue : "translateY(0px)",
          // Unwatched props are ignored.
          "font-size": "12px",
        } as Record<string, string>,
      });
    }
    const result = reduceObservedMotion(rawCapture([0, 1000], { 1: rows }, candidates));
    expect(result.changedCount).toBe(65);
    expect(result.tracks).toHaveLength(60);
    expect(result.truncated).toBe(true);
    expect(result.limitations.some((l) => l.includes("capped at 60"))).toBe(true);
    expect(result.tracks[0]!.selector).toHaveLength(200);
    expect(result.tracks[0]!.tag).toHaveLength(40);
    expect(result.tracks[0]!.keyframes[1]!.styles.transform).toHaveLength(120);
    expect(result.tracks[0]!.props).toEqual(["transform"]);
  });

  it("compresses long scrub keyframe sequences to <=6 monotonic progress frames", () => {
    const ys = Array.from({ length: 15 }, (_, i) => i * 100);
    const rows: Record<number, { index: number; props: Record<string, string> }[]> = {};
    for (let i = 1; i < 15; i++) {
      rows[i] = [{ index: 0, props: { transform: "translateY(" + (150 - i * 10) + "px)" } }];
    }
    const result = reduceObservedMotion(
      rawCapture(
        ys,
        rows,
        [candidate("#long", "div", { transform: "translateY(150px)" })],
      ),
    );
    const track = result.tracks[0]!;
    expect(track.scrub).toBe(true);
    expect(track.keyframes.length).toBeLessThanOrEqual(6);
    expect(track.keyframes[0]!.progress).toBe(0);
    expect(track.keyframes[track.keyframes.length - 1]!.progress).toBe(1);
    expect(track.keyframes[track.keyframes.length - 1]!.styles.transform).toBe("translateY(10px)");
    for (let i = 1; i < track.keyframes.length; i++) {
      expect(track.keyframes[i]!.progress).toBeGreaterThan(track.keyframes[i - 1]!.progress);
    }
    expect(result.limitations.some((l) => l.includes("compressed"))).toBe(true);
  });

  it("returns an empty observed block for no-scroll pages and malformed input without throwing", () => {
    const empty = reduceObservedMotion({
      scrollMode: "document",
      maxScrollPx: 0,
      steps: 0,
      candidates: [],
      stepSamples: [],
      note: "page does not scroll (max scroll 0px); no observed motion sampled",
    });
    expect(empty.tracks).toEqual([]);
    expect(empty.groups).toEqual([]);
    expect(empty.steps).toBe(0);
    expect(empty.candidateCount).toBe(0);
    expect(empty.changedCount).toBe(0);
    expect(empty.truncated).toBe(false);
    expect(empty.note).toContain("does not scroll");
    expect(empty.limitations).toContain(OBSERVED_MOTION_BASE_LIMITATION);
    expect(empty.scrollRoot).toBeUndefined();
    const malformed = reduceObservedMotion({} as any);
    expect(malformed.tracks).toEqual([]);
    expect(malformed.steps).toBe(0);
    expect(malformed.maxScrollPx).toBe(0);
  });

  it("keeps element scrollRoot only in element mode and orders tracks by DOM candidate order", () => {
    const element = reduceObservedMotion(
      rawCapture(
        [0, 500, 1000],
        {
          1: [
            { index: 1, props: { color: "rgb(1,1,1)" } },
            { index: 0, props: { transform: "translateX(0px)" } },
          ],
        },
        [
          candidate("#first", "div", { transform: "translateX(20px)" }),
          candidate("#second", "div", { color: "rgb(0,0,0)" }),
        ],
        { scrollMode: "element", scrollRoot: "html>body>div:nth-of-type(1)" },
      ),
    );
    expect(element.scrollMode).toBe("element");
    expect(element.scrollRoot).toBe("html>body>div:nth-of-type(1)");
    expect(element.tracks.map((t) => t.selector)).toEqual(["#first", "#second"]);
    const doc = reduceObservedMotion(
      rawCapture([0, 100], {}, [candidate("#only", "div", {})], {
        scrollMode: "document",
        scrollRoot: "ignored-in-document-mode",
      }),
    );
    expect(doc.scrollRoot).toBeUndefined();
  });

  it("ignores malformed rows and out-of-range indices", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        {
          1: [
            { index: 99, props: { transform: "x" } },
            { index: -1, props: { transform: "x" } },
            { index: 0, props: { transform: null } },
          ] as any,
          2: [{ index: 0, props: { transform: "translateY(0px)" } }],
        },
        [candidate("#a", "div", { transform: "translateY(10px)" })],
      ),
    );
    expect(result.changedCount).toBe(1);
    expect(result.tracks[0]!.startPx).toBe(200);
  });

  it("redacts URL/query/data secrets in selectors, styles, scrollRoot, notes and limitations", () => {
    const longQuery = "Q".repeat(300);
    const longData = "A".repeat(300);
    const result = reduceObservedMotion(
      rawCapture(
        [0, 500],
        {
          1: [
            {
              index: 0,
              props: {
                filter: `url("https://other:pass@host/g.svg?token=${"R".repeat(300)}")`,
                "clip-path": `url("data:image/png;base64,${"B".repeat(300)}")`,
              },
            },
            { index: 1, props: { opacity: "1" } },
          ],
        },
        [
          {
            selector: "div.https://user:pass@host/x?token=SECRET#frag",
            tag: "DIV",
            styles: {
              filter: `url("https://user:pass@host/f.svg?token=${longQuery}#frag")`,
              "clip-path": `url("data:image/svg+xml;base64,${longData}")`,
            },
          },
          {
            selector: "div#plain?token=SECRET",
            tag: "div",
            styles: { opacity: "0" },
          },
        ],
        {
          scrollMode: "element",
          scrollRoot: "div.https://user:pass@host/app?token=SECRET#frag",
          limitations: [
            "fetch failed at https://user:pass@host/l?token=SECRET",
            "plain limitation",
          ],
          note: "see https://user:pass@host/n?token=SECRET#frag for details",
        },
      ),
    );
    const serialized = JSON.stringify(result);
    expect(result.scrollRoot).toBe("div.https://host/app");
    expect(result.tracks[0]!.selector).toBe("div.https://host/x");
    expect(result.tracks[1]!.selector).toBe("div#plain");
    expect(result.tracks[0]!.tag).toBe("div");
    expect(result.tracks[0]!.keyframes[0]!.styles.filter).toBe('url("https://host/f.svg")');
    expect(result.tracks[0]!.keyframes[0]!.styles["clip-path"]).toBe(
      'url("data:image/svg+xml")',
    );
    expect(result.tracks[0]!.keyframes[1]!.styles.filter).toBe('url("https://host/g.svg")');
    expect(result.tracks[0]!.keyframes[1]!.styles["clip-path"]).toBe('url("data:image/png")');
    expect(result.note).toBe("see https://host/n for details");
    expect(result.limitations.some((l) => l.includes("https://host/l"))).toBe(true);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("pass");
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("base64");
    expect(serialized).not.toContain("Q".repeat(20));
    expect(serialized).not.toContain("A".repeat(20));
  });

  it("redacts URL credentials before clipping selectors, styles, notes and limitations", () => {
    const userinfo = "SECRET-TOKEN-" + "U".repeat(2500);
    const longUrl = `https://${userinfo}@host/path?q=1`;
    const styleUserinfo = "STYLESECRET-" + "V".repeat(2500);
    const longStyleUrl = `https://${styleUserinfo}@cdn.example.com/f.svg?q=1`;
    const changedStyleUrl = `https://${styleUserinfo}@cdn.example.com/g.svg?q=1`;
    const result = reduceObservedMotion(
      rawCapture(
        [0, 500],
        { 1: [{ index: 0, props: { filter: `url("${changedStyleUrl}")` } }] },
        [
          candidate(`div.${longUrl}`, "div", {
            filter: `url("${longStyleUrl}")`,
          }),
        ],
        {
          scrollMode: "element",
          scrollRoot: `div.${longUrl}`,
          limitations: [`failed at ${longUrl}`],
          note: `see ${longUrl} for details`,
        },
      ),
    );
    expect(result.scrollRoot).toBe("div.https://host/path");
    expect(result.tracks[0]!.selector).toBe("div.https://host/path");
    expect(result.tracks[0]!.keyframes[0]!.styles.filter).toBe(
      'url("https://cdn.example.com/f.svg")',
    );
    expect(result.tracks[0]!.keyframes[1]!.styles.filter).toBe(
      'url("https://cdn.example.com/g.svg")',
    );
    expect(result.note).toBe("see https://host/path for details");
    expect(result.limitations.some((l) => l.includes("https://host/path"))).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("U".repeat(20));
    expect(serialized).not.toContain("V".repeat(20));
    expect(serialized).not.toContain("q=1");
  });

  it("strips relative query and path-like fragment tails from notes, errors and selectors", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 500],
        {
          1: [
            { index: 0, props: { opacity: "1" } },
            { index: 1, props: { opacity: "1" } },
          ],
        },
        [
          candidate("#a .title?token=SECRET", "div", { opacity: "0" }),
          candidate("#plain", "div", { opacity: "0" }),
        ],
        {
          scrollMode: "element",
          scrollRoot: "html>body>div?token=SECRET",
          limitations: [
            "fetch /api?token=SECRET failed",
            "see note?token=SECRET and /docs#fragment-secret",
            "keep issue #123 and #section",
          ],
          note: "see /api?token=SECRET and note?token=SECRET and /docs#fragment-secret",
        },
      ),
    );
    expect(result.scrollRoot).toBe("html>body>div");
    expect(result.tracks.map((t) => t.selector)).toEqual(["#a .title", "#plain"]);
    expect(result.note).toBe("see /api and note and /docs");
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        "fetch /api failed",
        "see note and /docs",
        "keep issue #123 and #section",
      ]),
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("fragment-secret");
  });

  it("host-redacts opaque-scheme styles and keeps derived group fields clean", () => {
    const styles = { filter: 'url("javascript:alert(STYLESECRET)")', opacity: "0" };
    const changed = {
      filter: 'url("vbscript:msgbox(VBSCRIPT)")',
      opacity: "1",
    };
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        {
          1: [
            { index: 0, props: changed },
            { index: 1, props: changed },
            { index: 2, props: changed },
          ],
        },
        [
          candidate("#a?token=SECRET", "DIV?token=SECRET", styles),
          candidate("div.https://user:pass@host/b?token=SECRET", "div", styles),
          candidate("svg.g?token=SECRET", "svg", styles),
        ],
        {
          scrollMode: "element",
          scrollRoot: "html>body#scroll?token=SECRET",
          limitations: ["/api?token=SECRET"],
          note: "note?token=SECRET /docs#fragment-secret",
        },
      ),
    );
    expect(result.scrollRoot).toBe("html>body#scroll");
    expect(result.tracks.map((t) => t.selector)).toEqual([
      "#a",
      "div.https://host/b",
      "svg.g",
    ]);
    expect(result.tracks.map((t) => t.tag)).toEqual(["div", "div", "svg"]);
    expect(result.tracks[0]!.keyframes[0]!.styles.filter).toBe('url("javascript:")');
    expect(result.tracks[0]!.keyframes[1]!.styles.filter).toBe('url("vbscript:")');
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.id).toBe("stagger-1");
    expect(result.groups[0]!.selectors).toEqual(["#a", "div.https://host/b", "svg.g"]);
    for (const track of result.tracks) expect(track.staggerGroup).toBe("stagger-1");
    expect(result.note).toBe("note /docs");
    expect(result.limitations.some((l) => l === "/api")).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("STYLESECRET");
    expect(serialized).not.toContain("VBSCRIPT");
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("fragment-secret");
  });

  it("redacts protocol-relative credentials and tel/urn payloads in free text and selectors", () => {
    const result = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        { 1: [{ index: 0, props: { opacity: "1" } }] },
        [candidate("div.//user:pass@host/card?token=SECRET", "div", { opacity: "0" })],
        {
          limitations: [
            "failed at //user:pass@host/path?token=SECRET",
            "tel:+123SECRET",
            "urn:secret-value",
          ],
          note: "//user:pass@host/note?token=SECRET",
        },
      ),
    );
    expect(result.tracks[0]!.selector).toBe("div.//host/card");
    const serialized = JSON.stringify(result);
    for (const secret of ["user:pass", "token=SECRET", "SECRET", "+123SECRET", "secret-value"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(result.limitations.join("\n")).toContain("//host/path");
    expect(result.limitations.join("\n")).toContain("tel:");
    expect(result.limitations.join("\n")).toContain("urn:");
    expect(result.note).toBe("//host/note");
    const multiHash = reduceObservedMotion(
      rawCapture([0, 100, 200], { 1: [{ index: 0, props: { opacity: "1" } }] }, [
        candidate("section", "section", { opacity: "0" }),
      ], { limitations: ["#keep/path#FRAGMENT"], note: "#keep/path#NOTE" }),
    );
    expect(multiHash.limitations.some((l) => l === "#keep/path")).toBe(true);
    expect(multiHash.note).toBe("#keep/path");

    const pathFragment = reduceObservedMotion(
      rawCapture(
        [0, 100, 200],
        { 1: [{ index: 0, props: { opacity: "1" } }] },
        [candidate("section/path#FRAGMENT", "section", { opacity: "0" })],
        {},
      ),
    );
    expect(pathFragment.tracks[0]!.selector).toBe("section/path");
  });

  it("bounds oversized tampered candidates, steps and rows before iterating them", () => {
    let candidateIndexReads = 0;
    let stepIndexReads = 0;
    let rowIndexReads = 0;
    const hugeCandidates = new Proxy([] as unknown[], {
      get(target, prop) {
        if (prop === "length") return 1_000_000;
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          candidateIndexReads++;
          return candidate("#n" + prop, "div", { transform: "translateY(10px)" });
        }
        return Reflect.get(target, prop);
      },
    });
    const hugeRows = new Proxy([] as unknown[], {
      get(target, prop) {
        if (prop === "length") return 1_000_000;
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          rowIndexReads++;
          const i = Number(prop);
          return { index: 0, props: { transform: "translateY(" + i + "px)" } };
        }
        return Reflect.get(target, prop);
      },
    });
    const hugeSteps = new Proxy([] as unknown[], {
      get(target, prop) {
        if (prop === "length") return 1_000_000;
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          stepIndexReads++;
          return { y: Number(prop) * 10, rows: hugeRows };
        }
        return Reflect.get(target, prop);
      },
    });
    const result = reduceObservedMotion({
      scrollMode: "document",
      maxScrollPx: 500,
      candidates: hugeCandidates,
      stepSamples: hugeSteps,
      steps: 1_000_000,
    } as unknown as ObservedMotionRawCapture);
    expect(result.candidateCount).toBeLessThanOrEqual(800);
    expect(result.candidateCount).toBe(800);
    expect(result.changedCount).toBeLessThanOrEqual(60);
    expect(result.tracks.length).toBeLessThanOrEqual(60);
    expect(result.steps).toBeLessThanOrEqual(25);
    expect(result.truncated).toBe(true);
    expect(result.limitations.some((l) => l.includes("candidate cap"))).toBe(true);
    expect(result.limitations.some((l) => l.includes("scroll samples capped at 25"))).toBe(true);
    expect(candidateIndexReads).toBeLessThanOrEqual(800);
    expect(stepIndexReads).toBeLessThanOrEqual(25);
    expect(rowIndexReads).toBeLessThanOrEqual(1800);
  });
});

describe("observed-motion page snippets", () => {
  it("are serializable plain functions with no arrow syntax", () => {
    const snippets = [
      OBSERVED_MOTION_ROOT_SNIPPET,
      OBSERVED_MOTION_INIT_SNIPPET,
      OBSERVED_MOTION_STEP_SNIPPET,
      OBSERVED_MOTION_CLEANUP_SNIPPET,
    ];
    for (const snippet of snippets) {
      expect(typeof snippet).toBe("function");
      expect(String(snippet)).not.toContain("=>");
    }
    const root = String(OBSERVED_MOTION_ROOT_SNIPPET);
    expect(root).toContain("data-__probe_scrollroot");
    expect(root).toContain("maxScroll");
    expect(root).not.toContain("scrubBareUrl");
    expect(root).not.toContain("scrubUrlValue");
    expect(root).not.toContain("scrubLabelToken");
    const init = String(OBSERVED_MOTION_INIT_SNIPPET);
    expect(init).toContain("Object.defineProperty");
    expect(init).toContain("getComputedStyle");
    expect(init).toContain(".slice(0, 120)");
    expect(init).not.toContain("scrubLabelToken");
    const step = String(OBSERVED_MOTION_STEP_SNIPPET);
    expect(step).toContain("getComputedStyle");
    expect(step).toContain("maxRows");
    expect(step).toContain("sampler-state-missing");
    const cleanup = String(OBSERVED_MOTION_CLEANUP_SNIPPET);
    expect(cleanup).toContain("delete g[key]");
    expect(cleanup).toContain("removeAttribute");
  });

  const g = globalThis as any;

  function withEnv<T>(env: Record<string, unknown>, fn: () => T): T {
    const saved: Record<string, { v: unknown; had: boolean }> = {};
    for (const k of Object.keys(env)) {
      saved[k] = { v: g[k], had: k in g };
      if (env[k] === undefined) delete g[k];
      else g[k] = env[k];
    }
    try {
      return fn();
    } finally {
      for (const k of Object.keys(saved)) {
        if (saved[k]!.had) g[k] = saved[k]!.v;
        else delete g[k];
      }
    }
  }

  function fakeElement(
    tag: string,
    opts: { id?: string; classes?: string[]; styles?: Record<string, string> } = {},
  ) {
    const el: any = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id ?? "",
      classList: opts.classes ?? [],
      parentElement: null,
      children: [] as any[],
      isConnected: true,
      attrs: new Map<string, string>(),
      styles: { ...(opts.styles ?? {}) },
      getClientRects() {
        return [{}];
      },
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      removeAttribute(k: string) {
        this.attrs.delete(k);
      },
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      },
      scrollHeight: 0,
      clientHeight: 0,
      scrollTop: 0,
    };
    return el;
  }

  it("init/step/cleanup use a non-writable page state and diff only changed props", () => {
    const root: any = fakeElement("body");
    const el1 = fakeElement("div", {
      id: "hero",
      styles: { transform: "translateY(40px)", opacity: "0" },
    });
    const el2 = fakeElement("div", {
      classes: ["card"],
      styles: { transform: "none", opacity: "1" },
    });
    root.children = [el1, el2];
    el1.parentElement = root;
    el2.parentElement = root;
    root.querySelectorAll = function (sel: string) {
      if (sel === "*") return [el1, el2];
      return [];
    };
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll(sel: string) {
        if (sel === "[data-__probe_scrollroot]") {
          const marked: any[] = [];
          if (root.getAttribute("data-__probe_scrollroot")) marked.push(root);
          if (el1.getAttribute("data-__probe_scrollroot")) marked.push(el1);
          return marked;
        }
        return [];
      },
      querySelector() {
        return null;
      },
    };
    const getComputedStyle = (el: any) => ({
      getPropertyValue(prop: string) {
        return el.styles[prop] ?? "";
      },
    });
    const key = "__test_observed_key";
    withEnv(
      { document: doc, getComputedStyle, scrollY: 0, pageYOffset: 0, CSS: undefined },
      () => {
        try {
          const init = OBSERVED_MOTION_INIT_SNIPPET({
            key,
            maxCandidates: 10,
            props: OBSERVED_PROPS.slice(),
            mode: "document",
          });
          expect(init.truncated).toBe(false);
          expect(init.candidates.map((c) => c.selector)).toEqual([
            "body>div:nth-of-type(1)",
            "body>div:nth-of-type(2)",
          ]);
          const descriptor = Object.getOwnPropertyDescriptor(g, key);
          expect(descriptor?.writable).toBe(false);
          expect(descriptor?.configurable).toBe(true);

          el1.styles.transform = "translateY(20px)";
          el2.styles.opacity = "0.5";
          g.scrollY = 123;
          const step1 = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 });
          expect(step1.error).toBeUndefined();
          expect(step1.scrollY).toBe(123);
          expect(step1.rows).toEqual([
            { index: 0, props: { transform: "translateY(20px)" } },
            { index: 1, props: { opacity: "0.5" } },
          ]);
          expect(step1.truncated).toBe(false);

          // No style changes -> no rows, proving change-only payloads.
          const step2 = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 });
          expect(step2.rows).toEqual([]);

          // Row cap still updates page-side state and flags truncation.
          el1.styles.transform = "translateY(10px)";
          el2.styles.opacity = "0.25";
          const capped = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 1 });
          expect(capped.rows.length).toBe(1);
          expect(capped.truncated).toBe(true);

          // Element marker cleanup removes the scroll-root attribute.
          el1.setAttribute("data-__probe_scrollroot", "1");
          OBSERVED_MOTION_CLEANUP_SNIPPET({ key });
          expect(key in g).toBe(false);
          expect(el1.getAttribute("data-__probe_scrollroot")).toBeNull();
        } finally {
          try {
            delete g[key];
          } catch {}
        }
      },
    );
  });

  it("root snippet detects document, body-scroller and inner element scrollers", () => {
    const makeDoc = (opts: {
      htmlOverflow: string;
      bodyOverflow: string;
      htmlScrollHeight: number;
      bodyScrollHeight: number;
      bodyClientHeight: number;
      inner?: any[];
      vh?: number;
    }) => {
      const de: any = {
        ...fakeElement("html"),
        scrollHeight: opts.htmlScrollHeight,
        clientHeight: opts.vh ?? 1000,
        overflowY: opts.htmlOverflow,
      };
      const body: any = {
        ...fakeElement("body"),
        scrollHeight: opts.bodyScrollHeight,
        clientHeight: opts.bodyClientHeight,
        overflowY: opts.bodyOverflow,
      };
      body.getBoundingClientRect = () => ({ width: 1000, height: opts.vh ?? 1000, left: 0, top: 0 });
      const inner = opts.inner ?? [];
      de.children = [body];
      body.parentElement = de;
      body.children = inner;
      for (const el of inner) el.parentElement = body;
      const all = [body, ...inner];
      body.querySelectorAll = () => inner;
      return {
        documentElement: de,
        body,
        querySelectorAll(sel: string) {
          if (sel === "[data-__probe_scrollroot]") {
            return [de, body, ...inner].filter((el: any) =>
              el.getAttribute?.("data-__probe_scrollroot"),
            );
          }
          return all;
        },
        querySelector() {
          return null;
        },
      };
    };
    const stylesFor = (overflowY: string) => ({ overflowY, display: "block", visibility: "visible" });

    // Document scroller.
    const doc = makeDoc({
      htmlOverflow: "visible",
      bodyOverflow: "visible",
      htmlScrollHeight: 5000,
      bodyScrollHeight: 5000,
      bodyClientHeight: 1000,
    });
    withEnv(
      {
        document: doc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("document");
        expect(root.maxScroll).toBe(4000);
      },
    );

    // Body scroller (html clipped, body overflow auto).
    const bodyDoc = makeDoc({
      htmlOverflow: "hidden",
      bodyOverflow: "auto",
      htmlScrollHeight: 3000,
      bodyScrollHeight: 3000,
      bodyClientHeight: 800,
    });
    withEnv(
      {
        document: bodyDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("element");
        expect(root.scrollRoot).toBe("html>body");
        expect(root.maxScroll).toBe(2200);
        expect(bodyDoc.body.getAttribute("data-__probe_scrollroot")).toBe("1");
        OBSERVED_MOTION_CLEANUP_SNIPPET({ key: "" });
        expect(bodyDoc.body.getAttribute("data-__probe_scrollroot")).toBeNull();
      },
    );

    // Inner element scroller.
    const inner: any = fakeElement("div", { id: "scroller", classes: ["page"] });
    inner.scrollHeight = 3000;
    inner.clientHeight = 500;
    inner.overflowY = "auto";
    inner.getBoundingClientRect = () => ({ width: 800, height: 500, left: 0, top: 0 });
    const innerDoc = makeDoc({
      htmlOverflow: "visible",
      bodyOverflow: "visible",
      htmlScrollHeight: 1000,
      bodyScrollHeight: 1000,
      bodyClientHeight: 1000,
      inner: [inner],
    });
    withEnv(
      {
        document: innerDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("element");
        expect(root.scrollRoot).toBe("html>body>div");
        expect(root.maxScroll).toBe(2500);
        expect(inner.getAttribute("data-__probe_scrollroot")).toBe("1");
        OBSERVED_MOTION_CLEANUP_SNIPPET({ key: "" });
        expect(inner.getAttribute("data-__probe_scrollroot")).toBeNull();
      },
    );

    // Inner scroller still wins when the document itself overflows by a few px.
    const hybridInner: any = fakeElement("div", { id: "scroller", classes: ["page"] });
    hybridInner.scrollHeight = 3000;
    hybridInner.clientHeight = 500;
    hybridInner.overflowY = "auto";
    hybridInner.getBoundingClientRect = () => ({ width: 800, height: 500, left: 0, top: 0 });
    const hybridDoc = makeDoc({
      htmlOverflow: "visible",
      bodyOverflow: "visible",
      htmlScrollHeight: 1010,
      bodyScrollHeight: 1010,
      bodyClientHeight: 1000,
      inner: [hybridInner],
    });
    withEnv(
      {
        document: hybridDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => stylesFor(el.overflowY ?? "visible"),
      },
      () => {
        const root = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(root.mode).toBe("element");
        expect(root.scrollRoot).toBe("html>body>div");
        expect(root.maxScroll).toBe(2500);
      },
    );
  });

  it("redacts filter/clip-path url() values in-page before slicing, including long query/data payloads", () => {
    const root = fakeElement("body");
    const longQuery = "Q".repeat(400);
    const longData = "A".repeat(500);
    const el = fakeElement("div", {
      id: "hero",
      styles: {
        filter: `url("https://alice:secret@cdn.example.com/f.svg?token=${longQuery}#frag")`,
        "clip-path": `url("data:image/svg+xml;base64,${longData}")`,
      },
    });
    root.children = [el];
    el.parentElement = root;
    root.querySelectorAll = (sel: string) => (sel === "*" ? [el] : []);
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const getComputedStyle = (target: any) => ({
      getPropertyValue(prop: string) {
        return target.styles[prop] ?? "";
      },
    });
    const key = "__test_observed_redact_styles";
    withEnv(
      { document: doc, getComputedStyle, scrollY: 0, pageYOffset: 0, CSS: undefined },
      () => {
        try {
          const init = OBSERVED_MOTION_INIT_SNIPPET({
            key,
            maxCandidates: 10,
            props: OBSERVED_PROPS.slice(),
            mode: "document",
          });
          expect(init.truncated).toBe(false);
          const styles = init.candidates[0]!.styles;
          expect(styles.filter).toBe('url("https://cdn.example.com/f.svg")');
          expect(styles["clip-path"]).toBe('url("data:image/svg+xml")');
          const initJson = JSON.stringify(init);
          expect(initJson).not.toContain("secret");
          expect(initJson).not.toContain("token=");
          expect(initJson).not.toContain("Q".repeat(20));
          expect(initJson).not.toContain("base64");
          expect(initJson).not.toContain("A".repeat(20));

          // Query/userinfo-only changes redact to the same baseline: no row.
          el.styles.filter = `url("https://bob:other@cdn.example.com/f.svg?token=${"R".repeat(400)}#x")`;
          expect(OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 }).rows).toEqual([]);

          // Origin/path change is still detected with the redacted value.
          el.styles["clip-path"] =
            `url("https://alice:secret@cdn.example.com/other.svg?token=${longQuery}")`;
          const step = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 });
          expect(step.rows).toEqual([
            {
              index: 0,
              props: { "clip-path": 'url("https://cdn.example.com/other.svg")' },
            },
          ]);
        } finally {
          try {
            delete g[key];
          } catch {}
        }
      },
    );
  });

  it("omits id/class labels carrying query/data secrets and keeps element-keyed step state", () => {
    const root = fakeElement("body");
    const el1 = fakeElement("div", {
      id: "card?token=SECRET",
      styles: { opacity: "0" },
    });
    const el2 = fakeElement("div", {
      classes: ["https://alice:secret@cdn.example.com/pic.png?token=SECRET#frag"],
      styles: { opacity: "0" },
    });
    const el3 = fakeElement("div", {
      classes: ["data:image/png;base64,QUJDREVGRw=="],
      styles: { opacity: "0" },
    });
    const els = [el1, el2, el3];
    root.children = els;
    for (const el of els) el.parentElement = root;
    root.querySelectorAll = (sel: string) => (sel === "*" ? els : []);
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const getComputedStyle = (target: any) => ({
      getPropertyValue(prop: string) {
        return target.styles[prop] ?? "";
      },
    });
    const key = "__test_observed_redact_selectors";
    withEnv(
      { document: doc, getComputedStyle, scrollY: 0, pageYOffset: 0, CSS: undefined },
      () => {
        try {
          const init = OBSERVED_MOTION_INIT_SNIPPET({
            key,
            maxCandidates: 10,
            props: OBSERVED_PROPS.slice(),
            mode: "document",
          });
          expect(init.candidates).toHaveLength(3);
          const sels = init.candidates.map((c) => c.selector);
          expect(sels).toEqual([
            "body>div:nth-of-type(1)",
            "body>div:nth-of-type(2)",
            "body>div:nth-of-type(3)",
          ]);
          const json = JSON.stringify(init);
          expect(json).not.toContain("SECRET");
          expect(json).not.toContain("secret");
          expect(json).not.toContain("card");
          expect(json).not.toContain("https");
          expect(json).not.toContain("base64");
          expect(json).not.toContain("QUJD");
          expect(json).not.toContain("frag");

          // State stays keyed by candidate index; no selector re-query.
          el2.styles.opacity = "1";
          const step = OBSERVED_MOTION_STEP_SNIPPET({ key, maxRows: 10 });
          expect(step.rows).toEqual([{ index: 1, props: { opacity: "1" } }]);
        } finally {
          try {
            delete g[key];
          } catch {}
        }
      },
    );
  });

  it("bounds init scanning for huge/hostile DOMs and checks the candidate cap before getClientRects", () => {
    const makeHostileDoc = (opts: { sampleable: boolean }) => {
      let indexReads = 0;
      let rectCalls = 0;
      let getStyleCalls = 0;
      const cache: Record<number, any> = {};
      const all = new Proxy({} as any, {
        get(_t, prop) {
          if (prop === "length") return 1_000_000_000;
          if (typeof prop === "string") {
            const idx = Number(prop);
            if (Number.isInteger(idx) && idx >= 0) {
              indexReads++;
              let el = cache[idx];
              if (!el) {
                el = fakeElement("div", { id: "n" + idx });
                el.getClientRects = function () {
                  rectCalls++;
                  return opts.sampleable ? [{}] : [];
                };
                cache[idx] = el;
              }
              return el;
            }
          }
          return undefined;
        },
      });
      const root = fakeElement("body");
      root.querySelectorAll = (sel: string) => (sel === "*" ? (all as any) : []);
      const doc = {
        documentElement: root,
        body: root,
        querySelectorAll: () => [],
        querySelector: () => null,
      };
      const getComputedStyle = () => ({
        getPropertyValue() {
          getStyleCalls++;
          return "";
        },
      });
      return {
        doc,
        getComputedStyle,
        stats: () => ({ indexReads, rectCalls, getStyleCalls }),
      };
    };

    const capped = makeHostileDoc({ sampleable: true });
    withEnv(
      { document: capped.doc, getComputedStyle: capped.getComputedStyle, CSS: undefined },
      () => {
        const init = OBSERVED_MOTION_INIT_SNIPPET({
          key: "",
          maxCandidates: 10,
          props: OBSERVED_PROPS.slice(),
          mode: "document",
        });
        expect(init.candidates).toHaveLength(10);
        expect(init.truncated).toBe(true);
        expect(init.scanCapped).not.toBe(true);
        const stats = capped.stats();
        expect(stats.indexReads).toBeLessThanOrEqual(10);
        expect(stats.rectCalls).toBeLessThanOrEqual(10);
        expect(stats.getStyleCalls).toBeLessThanOrEqual(10 * OBSERVED_PROPS.length);
      },
    );

    const wide = makeHostileDoc({ sampleable: false });
    withEnv(
      { document: wide.doc, getComputedStyle: wide.getComputedStyle, CSS: undefined },
      () => {
        const init = OBSERVED_MOTION_INIT_SNIPPET({
          key: "",
          maxCandidates: 800,
          props: OBSERVED_PROPS.slice(),
          mode: "document",
        });
        expect(init.candidates).toEqual([]);
        expect(init.truncated).toBe(true);
        expect(init.scanCapped).toBe(true);
        const stats = wide.stats();
        expect(stats.indexReads).toBe(4000);
        expect(stats.rectCalls).toBe(4000);
        expect(stats.getStyleCalls).toBe(0);
      },
    );
  });

  it("selPath counts nth-of-type with bounded sibling links instead of scanning parent.children", () => {
    const root = fakeElement("body");
    const parent = fakeElement("section");
    parent.parentElement = root;
    let childrenAccessed = false;
    Object.defineProperty(parent, "children", {
      get() {
        childrenAccessed = true;
        return [];
      },
    });
    const prev = fakeElement("div");
    const target = fakeElement("div", { classes: ["card"] });
    const next = fakeElement("div");
    prev.parentElement = parent;
    target.parentElement = parent;
    next.parentElement = parent;
    prev.previousElementSibling = null;
    prev.nextElementSibling = target;
    target.previousElementSibling = prev;
    target.nextElementSibling = next;
    next.previousElementSibling = target;
    next.nextElementSibling = null;
    root.children = [parent];
    root.querySelectorAll = (sel: string) => (sel === "*" ? [target] : []);
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const getComputedStyle = () => ({ getPropertyValue: () => "" });
    withEnv({ document: doc, getComputedStyle, CSS: undefined }, () => {
      const init = OBSERVED_MOTION_INIT_SNIPPET({
        key: "",
        maxCandidates: 10,
        props: OBSERVED_PROPS.slice(),
        mode: "document",
      });
      expect(init.candidates).toHaveLength(1);
      expect(init.candidates[0]!.selector).toBe("body>section>div:nth-of-type(2)");
      expect(childrenAccessed).toBe(false);
    });
  });

  it("counts nth-of-type past 256 siblings and drops paths when the sibling cap is exceeded", () => {
    const buildChain = (count: number) => {
      let prev: any = null;
      for (let i = 0; i < count; i++) {
        const sib: any = {
          tagName: "DIV",
          previousElementSibling: prev,
          nextElementSibling: null,
        };
        if (prev) prev.nextElementSibling = sib;
        prev = sib;
      }
      return prev;
    };
    const runInit = (target: any) => {
      const root = fakeElement("body");
      const parent = fakeElement("section");
      parent.parentElement = root;
      root.children = [parent];
      target.parentElement = parent;
      parent.children = [target];
      root.querySelectorAll = (sel: string) => (sel === "*" ? [target] : []);
      const doc = {
        documentElement: root,
        body: root,
        querySelectorAll: () => [],
        querySelector: () => null,
      };
      const getComputedStyle = () => ({ getPropertyValue: () => "" });
      return withEnv({ document: doc, getComputedStyle, CSS: undefined }, () =>
        OBSERVED_MOTION_INIT_SNIPPET({
          key: "",
          maxCandidates: 10,
          props: OBSERVED_PROPS.slice(),
          mode: "document",
        }),
      );
    };

    // 4096 previous same-tag siblings still resolve exactly (index 4097).
    const atBoundary = fakeElement("div");
    atBoundary.previousElementSibling = buildChain(4096);
    atBoundary.nextElementSibling = null;
    const boundaryInit = runInit(atBoundary);
    expect(boundaryInit.candidates).toHaveLength(1);
    expect(boundaryInit.candidates[0]!.selector).toBe(
      "body>section>div:nth-of-type(4097)",
    );
    expect(boundaryInit.truncated).toBe(false);

    // One past the cap: no wrong selector is emitted and truncation is flagged.
    const beyond = fakeElement("div");
    beyond.previousElementSibling = buildChain(4097);
    beyond.nextElementSibling = null;
    const cappedInit = runInit(beyond);
    expect(cappedInit.candidates).toEqual([]);
    expect(cappedInit.truncated).toBe(true);
    expect(cappedInit.selectorCapped).toBe(true);
  });

  it("drops overlong structural paths instead of emitting partial selectors for candidates and scrollRoot", () => {
    const longTag = "x".repeat(60);
    const root = fakeElement("body");
    const l1 = fakeElement(longTag);
    const l2 = fakeElement(longTag);
    const l3 = fakeElement(longTag);
    l1.parentElement = root;
    l2.parentElement = l1;
    l3.parentElement = l2;
    l1.children = [l2];
    l2.children = [l3];
    root.children = [l1];
    const sibling = fakeElement("div");
    const target = fakeElement("div");
    sibling.parentElement = l3;
    target.parentElement = l3;
    l3.children = [sibling, target];
    sibling.previousElementSibling = null;
    sibling.nextElementSibling = target;
    target.previousElementSibling = sibling;
    target.nextElementSibling = null;
    root.querySelectorAll = (sel: string) => (sel === "*" ? [target] : []);
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const getComputedStyle = () => ({ getPropertyValue: () => "" });
    withEnv({ document: doc, getComputedStyle, CSS: undefined }, () => {
      const init = OBSERVED_MOTION_INIT_SNIPPET({
        key: "",
        maxCandidates: 10,
        props: OBSERVED_PROPS.slice(),
        mode: "document",
      });
      expect(init.candidates).toEqual([]);
      expect(init.truncated).toBe(true);
      expect(init.selectorCapped).toBe(true);
      expect(JSON.stringify(init)).not.toContain(":nth-of-type(");
    });

    // Root scroller with an overlong structural path omits scrollRoot + flags truncation.
    const de = fakeElement("html");
    de.scrollHeight = 1000;
    de.clientHeight = 1000;
    const body = fakeElement("body");
    body.parentElement = de;
    de.children = [body];
    body.scrollHeight = 1000;
    body.clientHeight = 1000;
    const a1 = fakeElement(longTag);
    const a2 = fakeElement(longTag);
    const a3 = fakeElement(longTag);
    const scroller = fakeElement("div");
    const scrollerSibling = fakeElement("div");
    a1.parentElement = body;
    body.children = [a1];
    a2.parentElement = a1;
    a1.children = [a2];
    a3.parentElement = a2;
    a2.children = [a3];
    scroller.parentElement = a3;
    scrollerSibling.parentElement = a3;
    a3.children = [scrollerSibling, scroller];
    scrollerSibling.previousElementSibling = null;
    scrollerSibling.nextElementSibling = scroller;
    scroller.previousElementSibling = scrollerSibling;
    scroller.nextElementSibling = null;
    scroller.scrollHeight = 3000;
    scroller.clientHeight = 500;
    scroller.overflowY = "auto";
    scroller.getBoundingClientRect = () => ({ width: 800, height: 500, left: 0, top: 0 });
    const rootDoc = {
      documentElement: de,
      body,
      querySelectorAll(sel: string) {
        if (sel === "[data-__probe_scrollroot]") {
          return [de, body, scroller].filter((el: any) =>
            el.getAttribute("data-__probe_scrollroot"),
          );
        }
        return [body, scroller];
      },
      querySelector: () => null,
    };
    withEnv(
      {
        document: rootDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => ({
          overflowY: el.overflowY ?? "visible",
          display: "block",
          visibility: "visible",
        }),
      },
      () => {
        const rootResult = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(rootResult.mode).toBe("element");
        expect(rootResult.scrollRoot).toBeUndefined();
        expect(rootResult.truncated).toBe(true);
        expect(rootResult.selectorCapped).toBe(true);
        expect(scroller.getAttribute("data-__probe_scrollroot")).toBe("1");
        OBSERVED_MOTION_CLEANUP_SNIPPET({ key: "" });
        expect(scroller.getAttribute("data-__probe_scrollroot")).toBeNull();
      },
    );

    // Host-side clipping also drops oversized structural selectors instead of cutting mid-segment.
    const overlong = [
      "html",
      "body",
      longTag + ":nth-of-type(1)",
      longTag + ":nth-of-type(2)",
      longTag + ":nth-of-type(3)",
      "div:nth-of-type(4)",
    ].join(">");
    expect(overlong.length).toBeGreaterThan(200);
    const droppedCandidate = reduceObservedMotion(
      rawCapture(
        [0, 500],
        { 1: [{ index: 0, props: { opacity: "1" } }] },
        [candidate(overlong, "div", { opacity: "0" })],
        { scrollMode: "element", scrollRoot: "html>body" },
      ),
    );
    expect(droppedCandidate.tracks).toEqual([]);
    expect(droppedCandidate.scrollRoot).toBe("html>body");
    expect(droppedCandidate.truncated).toBe(true);
    expect(JSON.stringify(droppedCandidate)).not.toContain(":nth-of-type(");
    expect(JSON.stringify(droppedCandidate)).not.toContain(longTag);

    const droppedRoot = reduceObservedMotion(
      rawCapture([0, 500], {}, [candidate("#ok", "div", {})], {
        scrollMode: "element",
        scrollRoot: overlong,
      }),
    );
    expect(droppedRoot.candidateCount).toBe(1);
    expect(droppedRoot.scrollRoot).toBeUndefined();
    expect(droppedRoot.truncated).toBe(true);
    expect(JSON.stringify(droppedRoot)).not.toContain(":nth-of-type(");
    expect(JSON.stringify(droppedRoot)).not.toContain(longTag);
  });

  it("drops 65+ deep short-tag chains instead of emitting a partial selector", () => {
    const root = fakeElement("body");
    let parent = root;
    for (let i = 0; i < 65; i++) {
      const child = fakeElement("a");
      child.parentElement = parent;
      parent.children = [child];
      parent = child;
    }
    const target = parent;
    root.querySelectorAll = (sel: string) => (sel === "*" ? [target] : []);
    const doc = {
      documentElement: root,
      body: root,
      querySelectorAll: () => [],
      querySelector: () => null,
    };
    const getComputedStyle = () => ({ getPropertyValue: () => "" });
    withEnv({ document: doc, getComputedStyle, CSS: undefined }, () => {
      const init = OBSERVED_MOTION_INIT_SNIPPET({
        key: "",
        maxCandidates: 10,
        props: OBSERVED_PROPS.slice(),
        mode: "document",
      });
      expect(init.candidates).toEqual([]);
      expect(init.truncated).toBe(true);
      expect(init.selectorCapped).toBe(true);
    });

    // Root scroller helper follows the same rule (65-deep short-tag chain).
    const de = fakeElement("html");
    de.scrollHeight = 1000;
    de.clientHeight = 1000;
    const body = fakeElement("body");
    body.parentElement = de;
    de.children = [body];
    body.scrollHeight = 1000;
    body.clientHeight = 1000;
    let cursor = body;
    for (let i = 0; i < 63; i++) {
      const child = fakeElement("a");
      child.parentElement = cursor;
      cursor.children = [child];
      cursor = child;
    }
    const scroller = fakeElement("div");
    scroller.parentElement = cursor;
    cursor.children = [scroller];
    scroller.scrollHeight = 3000;
    scroller.clientHeight = 500;
    scroller.overflowY = "auto";
    scroller.getBoundingClientRect = () => ({ width: 800, height: 500, left: 0, top: 0 });
    const rootDoc = {
      documentElement: de,
      body,
      querySelectorAll(sel: string) {
        if (sel === "[data-__probe_scrollroot]") {
          return [de, body, scroller].filter((el: any) =>
            el.getAttribute("data-__probe_scrollroot"),
          );
        }
        return [body, scroller];
      },
      querySelector: () => null,
    };
    withEnv(
      {
        document: rootDoc,
        innerHeight: 1000,
        innerWidth: 1000,
        getComputedStyle: (el: any) => ({
          overflowY: el.overflowY ?? "visible",
          display: "block",
          visibility: "visible",
        }),
      },
      () => {
        const rootResult = OBSERVED_MOTION_ROOT_SNIPPET();
        expect(rootResult.mode).toBe("element");
        expect(rootResult.scrollRoot).toBeUndefined();
        expect(rootResult.truncated).toBe(true);
        expect(rootResult.selectorCapped).toBe(true);
        OBSERVED_MOTION_CLEANUP_SNIPPET({ key: "" });
      },
    );
  });
});

describe("captureObservedMotion", () => {
  const initCandidate = candidate("html>body>main>section>div>h2", "h2", {
    transform: "translateY(40px)",
    opacity: "0",
  });

  function fakeSamplerPage(opts: {
    root: any;
    rowsByY?: Record<number, { index: number; props: Record<string, string> }[]>;
    initResponse?: any;
    stepResponse?: (currentY: number) => any;
    throwOnStep?: number;
    throwOnRoot?: boolean | string;
    throwOnInit?: boolean | string;
  }) {
    const calls: { kind: string; arg?: any; ms?: number }[] = [];
    const scrolled: number[] = [];
    let currentY = 0;
    let stepCount = 0;
    const page = {
      waitForTimeout: async (ms: number) => {
        calls.push({ kind: "wait", ms });
      },
      evaluate: async (fn: unknown, arg: any) => {
        if (fn === OBSERVED_MOTION_ROOT_SNIPPET) {
          calls.push({ kind: "root" });
          if (opts.throwOnRoot) {
            throw new Error(typeof opts.throwOnRoot === "string" ? opts.throwOnRoot : "root exploded");
          }
          return opts.root;
        }
        if (fn === OBSERVED_MOTION_INIT_SNIPPET) {
          calls.push({ kind: "init", arg });
          if (opts.throwOnInit) {
            throw new Error(typeof opts.throwOnInit === "string" ? opts.throwOnInit : "init exploded");
          }
          return opts.initResponse ?? { candidates: [initCandidate], truncated: false };
        }
        if (fn === SCROLL_TO_SNIPPET) {
          calls.push({ kind: "scroll", arg });
          scrolled.push(arg.y);
          currentY = arg.y;
          return arg.y;
        }
        if (fn === OBSERVED_MOTION_STEP_SNIPPET) {
          calls.push({ kind: "step", arg });
          stepCount++;
          if (opts.throwOnStep === stepCount) throw new Error("step exploded");
          if (opts.stepResponse) return opts.stepResponse(currentY);
          return {
            scrollY: currentY,
            rows: (opts.rowsByY && opts.rowsByY[currentY]) || [],
            truncated: false,
          };
        }
        if (fn === OBSERVED_MOTION_CLEANUP_SNIPPET) {
          calls.push({ kind: "cleanup", arg });
          return undefined;
        }
        throw new Error("unexpected evaluate");
      },
    };
    return { page, calls, scrolled };
  }

  it("sweeps evenly across 0..maxScroll, passes a random key and cleans up in finally", async () => {
    const { page, calls, scrolled } = fakeSamplerPage({
      root: { mode: "document", scrollHeight: 5000, clientHeight: 1000, maxScroll: 4000 },
      rowsByY: {
        1000: [{ index: 0, props: { transform: "translateY(30px)", opacity: "0.25" } }],
        2000: [{ index: 0, props: { transform: "translateY(20px)", opacity: "0.5" } }],
        3000: [{ index: 0, props: { transform: "translateY(10px)", opacity: "0.75" } }],
      },
    });
    const observed = await captureObservedMotion(page, { steps: 5 });
    expect(scrolled).toEqual([0, 1000, 2000, 3000, 4000, 0]);
    const initCall = calls.find((c) => c.kind === "init")!;
    expect(initCall.arg.key).toMatch(/^__aww_observed_/);
    expect(initCall.arg.props).toEqual([...OBSERVED_PROPS]);
    expect(initCall.arg.maxCandidates).toBe(800);
    expect(initCall.arg.mode).toBe("document");
    const cleanupCall = calls.find((c) => c.kind === "cleanup")!;
    expect(cleanupCall.arg.key).toBe(initCall.arg.key);
    const scrollIdx = calls.map((c) => c.kind).lastIndexOf("scroll");
    const cleanupIdx = calls.map((c) => c.kind).indexOf("cleanup");
    expect(scrollIdx).toBeLessThan(cleanupIdx);
    expect(calls[calls.length - 1]!.kind).toBe("cleanup");
    expect(calls.filter((c) => c.kind === "step").length).toBe(5);
    expect(calls.some((c) => c.kind === "wait" && c.ms === 200)).toBe(true);
    expect(observed.scrollMode).toBe("document");
    expect(observed.steps).toBe(5);
    expect(observed.maxScrollPx).toBe(4000);
    expect(observed.candidateCount).toBe(1);
    expect(observed.changedCount).toBe(1);
    expect(observed.truncated).toBe(false);
    const track = observed.tracks[0]!;
    expect(track.selector).toBe("html>body>main>section>div>h2");
    // First change at y=1000; the anchor sample y=0 drives keyframe progress 0.
    expect(track.startPx).toBe(0);
    expect(track.endPx).toBe(3000);
    expect(track.scrub).toBe(true);
    expect(track.props).toEqual(["transform", "opacity"]);
  });

  it("supports element scroll roots and discrete enter tracks", async () => {
    const { page, calls, scrolled } = fakeSamplerPage({
      root: { mode: "element", scrollRoot: "html>body>div", maxScroll: 2500 },
      rowsByY: {
        1250: [{ index: 0, props: { transform: "translateY(0px)", opacity: "1" } }],
      },
    });
    const observed = await captureObservedMotion(page, { steps: 5 });
    expect(scrolled).toEqual([0, 625, 1250, 1875, 2500, 0]);
    const initCall = calls.find((c) => c.kind === "init")!;
    expect(initCall.arg.mode).toBe("element");
    const scrollCalls = calls.filter((c) => c.kind === "scroll");
    expect(scrollCalls.every((c) => c.arg.mode === "element")).toBe(true);
    expect(observed.scrollMode).toBe("element");
    expect(observed.scrollRoot).toBe("html>body>div");
    expect(observed.tracks[0]!.scrub).toBe(false);
    // Enter tracks keep the event y (startPx === endPx), not the anchor sample.
    expect(observed.tracks[0]!.startPx).toBe(1250);
    expect(observed.tracks[0]!.endPx).toBe(1250);
    expect(calls.some((c) => c.kind === "cleanup")).toBe(true);
  });

  it("returns an empty observed block with note when the page does not scroll", async () => {
    const { page, calls, scrolled } = fakeSamplerPage({
      root: { mode: "document", maxScroll: 0 },
    });
    const observed = await captureObservedMotion(page, { steps: 5 });
    expect(observed.tracks).toEqual([]);
    expect(observed.groups).toEqual([]);
    expect(observed.steps).toBe(0);
    expect(observed.candidateCount).toBe(0);
    expect(observed.note).toContain("does not scroll");
    expect(observed.truncated).toBe(false);
    expect(calls.some((c) => c.kind === "init")).toBe(false);
    expect(scrolled).toEqual([0]);
    expect(calls.some((c) => c.kind === "cleanup")).toBe(true);

    const tiny = fakeSamplerPage({ root: { mode: "document", maxScroll: 10 } });
    const tinyObserved = await captureObservedMotion(tiny.page, { steps: 5 });
    expect(tinyObserved.tracks).toEqual([]);
    expect(tinyObserved.note).toContain("too small");
    expect(tiny.calls.some((c) => c.kind === "init")).toBe(false);
  });

  it("never throws on step/root failures and still restores scroll + cleanup", async () => {
    const failing = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      rowsByY: { 1000: [{ index: 0, props: { transform: "translateY(20px)" } }] },
      throwOnStep: 3,
    });
    const partial = await captureObservedMotion(failing.page, { steps: 5 });
    expect(partial.truncated).toBe(true);
    expect(partial.limitations.some((l) => l.includes("failed"))).toBe(true);
    expect(partial.tracks).toHaveLength(1);
    expect(partial.tracks[0]!.startPx).toBe(1000);
    expect(failing.scrolled[failing.scrolled.length - 1]).toBe(0);
    expect(failing.calls[failing.calls.length - 1]!.kind).toBe("cleanup");

    const rootFail = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      throwOnRoot: true,
    });
    const failed = await captureObservedMotion(rootFail.page, { steps: 5 });
    expect(failed.truncated).toBe(true);
    expect(failed.tracks).toEqual([]);
    expect(failed.limitations.some((l) => l.includes("root detection failed"))).toBe(true);
    expect(rootFail.calls.some((c) => c.kind === "cleanup")).toBe(true);

    const initFail = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      throwOnInit: true,
    });
    const failedInit = await captureObservedMotion(initFail.page, { steps: 5 });
    expect(failedInit.truncated).toBe(true);
    expect(failedInit.limitations.some((l) => l.includes("init failed"))).toBe(true);
    expect(initFail.calls.some((c) => c.kind === "cleanup")).toBe(true);
  });

  it("caps and redacts hostile tampered init/step arrays and error text", async () => {
    const longQuery = "Q".repeat(300);
    const longData = "A".repeat(400);
    const hugeCandidates = Array.from({ length: 5000 }, (_, i) => ({
      selector: i === 0 ? "div.https://user:pass@host/x?token=SECRET#frag" : "#n" + i,
      tag: i === 0 ? "DIV" : "div",
      styles: {
        filter: `url("https://user:pass@host/f.svg?token=${longQuery}#frag")`,
        "clip-path": `url("data:image/svg+xml;base64,${longData}")`,
      },
    }));
    const hugeRows = Array.from({ length: 10_000 }, (_, i) => ({
      index: 0,
      props: {
        transform:
          i === 0 ? 'url("https://u:p@h/x?token=SECRET")' : "translateY(" + i + "px)",
        filter: `url("https://user:pass@host/g.svg?token=${longQuery}#frag")`,
        "clip-path": `url("data:image/png;base64,${longData}")`,
      },
    }));
    const tampered = fakeSamplerPage({
      root: { mode: "element", scrollRoot: "div#scroll?token=SECRET", maxScroll: 4000 },
      initResponse: { candidates: hugeCandidates, truncated: false },
      stepResponse: (currentY) => ({ scrollY: currentY, rows: hugeRows, truncated: false }),
    });
    const observed = await captureObservedMotion(tampered.page, {
      steps: 5,
      maxCandidates: 3,
      maxRowsPerStep: 10,
      maxTotalRows: 20,
    });
    expect(observed.truncated).toBe(true);
    expect(observed.candidateCount).toBeLessThanOrEqual(3);
    expect(observed.candidateCount).toBe(3);
    expect(observed.changedCount).toBeLessThanOrEqual(60);
    expect(observed.tracks.length).toBeLessThanOrEqual(60);
    expect(observed.steps).toBeLessThanOrEqual(5);
    expect(observed.scrollRoot).toBe("div#scroll");
    expect(observed.tracks[0]!.selector).toBe("div.https://host/x");
    expect(observed.tracks[0]!.keyframes[0]!.styles.filter).toBe('url("https://host/f.svg")');
    expect(observed.tracks[0]!.keyframes[0]!.styles["clip-path"]).toBe(
      'url("data:image/svg+xml")',
    );
    const lastFrame = observed.tracks[0]!.keyframes[observed.tracks[0]!.keyframes.length - 1]!;
    expect(lastFrame.styles.filter).toBe('url("https://host/g.svg")');
    expect(lastFrame.styles["clip-path"]).toBe('url("data:image/png")');
    expect(observed.limitations.some((l) => l.includes("candidate cap reached (3)"))).toBe(true);
    expect(
      observed.limitations.some(
        (l) => l.includes("changed rows per step capped") || l.includes("changed rows capped"),
      ),
    ).toBe(true);
    const serialized = JSON.stringify(observed);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("base64");
    expect(serialized).not.toContain("Q".repeat(20));
    expect(serialized).not.toContain("A".repeat(20));
    expect(serialized).not.toContain("pass");

    const scanCapped = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      initResponse: { candidates: [initCandidate], truncated: true, scanCapped: true },
    });
    const capped = await captureObservedMotion(scanCapped.page, { steps: 5 });
    expect(capped.truncated).toBe(true);
    expect(capped.limitations.some((l) => l.includes("DOM scan capped at 4000"))).toBe(true);

    const errorPage = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      throwOnInit: "init failed at https://user:pass@host/x?token=SECRET#frag",
    });
    const errored = await captureObservedMotion(errorPage.page, { steps: 5 });
    expect(errored.truncated).toBe(true);
    expect(errored.limitations.join(" ")).toContain("https://host/x");
    expect(JSON.stringify(errored)).not.toContain("SECRET");
    expect(JSON.stringify(errored)).not.toContain("pass");
  });

  it("redacts long URL credentials on capture paths before clipping", async () => {
    const userinfo = "SECRET-TOKEN-" + "U".repeat(2500);
    const longUrl = `https://${userinfo}@host/path?q=1`;
    const styleUserinfo = "STYLESECRET-" + "V".repeat(2500);
    const longStyle = `https://${styleUserinfo}@cdn.example.com/f.svg?q=1`;
    const changedStyle = `https://${styleUserinfo}@cdn.example.com/g.svg?q=1`;
    const harness = fakeSamplerPage({
      root: { mode: "element", scrollRoot: `div.${longUrl}`, maxScroll: 4000 },
      initResponse: {
        candidates: [
          {
            selector: `div.${longUrl}`,
            tag: "DIV?token=SECRET",
            styles: {
              opacity: "0",
              filter: `url("${longStyle}")`,
              "clip-path": 'url("javascript:alert(STYLESECRET)")',
            },
          },
        ],
        truncated: false,
      },
      stepResponse: (currentY) => ({
        scrollY: currentY,
        rows:
          currentY > 0
            ? [
                {
                  index: 0,
                  props: {
                    opacity: "1",
                    filter: `url("${changedStyle}")`,
                    "clip-path": 'url("vbscript:msgbox(VBSECRET)")',
                  },
                },
              ]
            : [],
        truncated: false,
      }),
    });
    const observed = await captureObservedMotion(harness.page, { steps: 5 });
    expect(observed.scrollRoot).toBe("div.https://host/path");
    expect(observed.tracks).toHaveLength(1);
    const track = observed.tracks[0]!;
    expect(track.selector).toBe("div.https://host/path");
    expect(track.tag).toBe("div");
    expect(track.keyframes[0]!.styles.filter).toBe('url("https://cdn.example.com/f.svg")');
    expect(track.keyframes[0]!.styles["clip-path"]).toBe('url("javascript:")');
    const lastStyle = track.keyframes[track.keyframes.length - 1]!.styles;
    expect(lastStyle.filter).toBe('url("https://cdn.example.com/g.svg")');
    expect(lastStyle["clip-path"]).toBe('url("vbscript:")');
    const serialized = JSON.stringify(observed);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("STYLESECRET");
    expect(serialized).not.toContain("VBSECRET");
    expect(serialized).not.toContain("U".repeat(20));
    expect(serialized).not.toContain("V".repeat(20));
    expect(serialized).not.toContain("token=");
    expect(serialized).not.toContain("q=1");
  });

  it("redacts long URL credentials and relative query/hash tails in capture errors", async () => {
    const userinfo = "SECRET-TOKEN-" + "Z".repeat(2500);
    const longUrl = `https://${userinfo}@host/path?q=1`;
    const errorPage = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      throwOnInit: `init failed at ${longUrl} and /api?token=SECRET note?token=SECRET /docs#fragment-secret`,
    });
    const errored = await captureObservedMotion(errorPage.page, { steps: 5 });
    expect(errored.truncated).toBe(true);
    const text = errored.limitations.join(" ");
    expect(text).toContain("https://host/path");
    expect(text).toContain("/api");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("Z".repeat(20));
    expect(text).not.toContain("token=");
    expect(text).not.toContain("fragment-secret");
    const serialized = JSON.stringify(errored);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("Z".repeat(20));
  });

  it("translates selector cap/omission flags into truncated limitations", async () => {
    const rootCapped = fakeSamplerPage({
      root: { mode: "element", truncated: true, selectorCapped: true, maxScroll: 2500 },
      rowsByY: { 1250: [{ index: 0, props: { opacity: "1" } }] },
    });
    const observedRoot = await captureObservedMotion(rootCapped.page, { steps: 5 });
    expect(observedRoot.truncated).toBe(true);
    expect(observedRoot.scrollMode).toBe("element");
    expect(observedRoot.scrollRoot).toBeUndefined();
    expect(
      observedRoot.limitations.some((l) => l.includes("scroll root selector omitted")),
    ).toBe(true);
    expect(observedRoot.tracks).toHaveLength(1);

    const initCapped = fakeSamplerPage({
      root: { mode: "document", maxScroll: 4000 },
      initResponse: { candidates: [], truncated: true, selectorCapped: true },
    });
    const observedInit = await captureObservedMotion(initCapped.page, { steps: 5 });
    expect(observedInit.truncated).toBe(true);
    expect(observedInit.tracks).toEqual([]);
    expect(
      observedInit.limitations.some((l) => l.includes("structural selector omitted")),
    ).toBe(true);
    expect(
      observedInit.limitations.some((l) => l.includes("candidate cap reached")),
    ).toBe(false);
  });
});

describe("captureScrollCensus observedMotion integration", () => {
  const scan: ScrollScan = {
    anims: [],
    smilSelectors: [],
    nativeTimelines: [],
    gsapTriggers: [],
    gsapRegistryTotal: 0,
    startHeight: 5000,
    documentHeight: 5000,
  };
  const initCandidate = candidate("html>body>main>section>div>h2", "h2", {
    transform: "translateY(40px)",
    opacity: "0",
  });

  function censusHarness(opts: {
    observedRoot?: any;
    observedRootThrows?: boolean;
    rowsByY?: Record<number, { index: number; props: Record<string, string> }[]>;
  }) {
    const calls: string[] = [];
    const gotoCalls: string[] = [];
    const scrolled: number[] = [];
    const cleanupArgs: any[] = [];
    let currentY = 0;
    const fakePage = {
      addInitScript: async () => {},
      goto: async (url: string) => {
        calls.push("goto");
        gotoCalls.push(url);
      },
      waitForTimeout: async () => {},
      evaluate: async (fn: unknown, arg: any) => {
        const src = String(fn);
        if (fn === SCROLL_CENSUS_SNIPPET) {
          calls.push("census");
          return scan;
        }
        // preScroll passes an anonymous inner function to page.evaluate; route
        // it by a source marker (identity never matches).
        if (src.includes("const step = 450")) {
          calls.push("prescroll");
          return { scrollRoot: null, scrollHeight: 5000, clientHeight: 1000 };
        }
        if (fn === ACQUISITION_HEIGHT) {
          calls.push("height");
          return 5000;
        }
        if (fn === OBSERVED_MOTION_ROOT_SNIPPET) {
          calls.push("observed-root");
          if (opts.observedRootThrows) throw new Error("root fail");
          return opts.observedRoot ?? { mode: "document", maxScroll: 4000 };
        }
        if (fn === OBSERVED_MOTION_INIT_SNIPPET) {
          calls.push("observed-init");
          return { candidates: [initCandidate], truncated: false };
        }
        if (fn === SCROLL_TO_SNIPPET) {
          calls.push("observed-scroll");
          scrolled.push(arg.y);
          currentY = arg.y;
          return arg.y;
        }
        if (fn === OBSERVED_MOTION_STEP_SNIPPET) {
          calls.push("observed-step");
          return {
            scrollY: currentY,
            rows: (opts.rowsByY && opts.rowsByY[currentY]) || [],
            truncated: false,
          };
        }
        if (fn === OBSERVED_MOTION_CLEANUP_SNIPPET) {
          calls.push("observed-cleanup");
          cleanupArgs.push(arg);
          return undefined;
        }
        throw new Error("unexpected evaluate in census harness: " + String(fn).slice(0, 80));
      },
    };
    const loader = async () => ({
      chromium: {
        launch: async () => ({
          newPage: async () => fakePage,
          close: async () => {},
        }),
      },
    });
    return { loader, calls, gotoCalls, scrolled, cleanupArgs };
  }

  it("default (observedMotion off) keeps payloads unchanged and runs zero observed evaluates", async () => {
    const harness = censusHarness({});
    const result = await captureScrollCensus("https://example.com/page", {
      loader: harness.loader,
    });
    if ("error" in result) throw new Error(result.error);
    expect("observed" in result).toBe(false);
    expect(harness.gotoCalls).toEqual(["https://example.com/page"]);
    expect(harness.calls.filter((c) => c.startsWith("observed"))).toEqual([]);
    expect(harness.calls).toContain("census");
  });

  it("observedMotion=true attaches observed tracks and restores scroll + cleans up", async () => {
    const harness = censusHarness({
      rowsByY: {
        1000: [{ index: 0, props: { transform: "translateY(30px)", opacity: "0.25" } }],
        2000: [{ index: 0, props: { transform: "translateY(20px)", opacity: "0.5" } }],
        3000: [{ index: 0, props: { transform: "translateY(10px)", opacity: "0.75" } }],
      },
    });
    const result = await captureScrollCensus("https://example.com/page", {
      loader: harness.loader,
      observedMotion: true,
      observedMotionSteps: 5,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.observed).toBeDefined();
    expect(result.observed!.steps).toBe(5);
    expect(result.observed!.maxScrollPx).toBe(4000);
    expect(result.observed!.tracks).toHaveLength(1);
    expect(result.observed!.tracks[0]!.startPx).toBe(0);
    expect(result.observed!.tracks[0]!.endPx).toBe(3000);
    expect(result.observed!.tracks[0]!.scrub).toBe(true);
    expect(harness.gotoCalls).toEqual(["https://example.com/page"]);
    expect(harness.scrolled).toEqual([0, 1000, 2000, 3000, 4000, 0]);
    expect(harness.cleanupArgs.length).toBe(1);
    expect(harness.cleanupArgs[0]!.key).toMatch(/^__aww_observed_/);
    // Observed sweep runs BEFORE preScroll so one-shot reveals are still live.
    const observedRootIndex = harness.calls.indexOf("observed-root");
    const prescrollIndex = harness.calls.indexOf("prescroll");
    expect(observedRootIndex).toBeGreaterThanOrEqual(0);
    expect(prescrollIndex).toBeGreaterThan(observedRootIndex);
    expect(harness.calls.indexOf("observed-cleanup")).toBeLessThan(prescrollIndex);
    // Existing census payload fields remain intact.
    expect(result.acquisition).toBeDefined();
    expect(result.url).toBe("https://example.com/page");
  });

  it("observed failure still returns the census with a partial observed block", async () => {
    const harness = censusHarness({ observedRootThrows: true });
    const result = await captureScrollCensus("https://example.com/page", {
      loader: harness.loader,
      observedMotion: true,
      observedMotionSteps: 5,
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.observed).toBeDefined();
    expect(result.observed!.truncated).toBe(true);
    expect(
      result.observed!.limitations.some((l) => l.includes("scroll root detection failed")),
    ).toBe(true);
    expect(result.observed!.tracks).toEqual([]);
    expect(harness.calls).toContain("observed-cleanup");
  });
});
