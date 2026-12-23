import { describe, expect, it } from "vitest";
import {
  MOTION_EVIDENCE_LIMITS,
  normalizeMotionEvidence,
  pruneGraphReferences,
  redactMotionLabel,
  redactMotionStyle,
  redactMotionText,
  trimGraphPayload,
} from "../src/motion-evidence.js";

const L = MOTION_EVIDENCE_LIMITS;

describe("motion evidence normalization", () => {
  it("redacts URLs and secrets before clipping and drops unsafe CSS keys", () => {
    const style = redactMotionStyle('url("https://user:pass@example.com/a.png?token=abc#frag")', 48);
    expect(style).not.toMatch(/pass|token|frag|user/);
    const { graph, warnings } = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "html>body>div:nth-of-type(1)?token=abc",
        channels: [{ property: "opacity", keyframes: [{ offset: 0.2, value: "0" }, { offset: 0.1, value: "https://u:p@x.test/i?secret=1" }] }],
        provenance: "made-up",
      }],
    });
    expect(JSON.stringify(graph)).not.toMatch(/token=abc|secret=1|u:p@/);
    expect(graph.tracks[0]!.provenance).not.toBe("made-up");
    expect(warnings.some((w) => /provenance/i.test(w))).toBe(true);
  });
  it("caps collections and records truncation with budget-truncated", () => {
    const tracks = Array.from({ length: MOTION_EVIDENCE_LIMITS.maxTracks + 5 }, (_, i) => ({
      selector: `html>body>div:nth-of-type(${i + 1})`,
      channels: [{ property: "opacity", keyframes: [{ offset: 0, value: "0" }, { offset: 1, value: "1" }] }],
      provenance: "observed-time-series",
    }));
    const { graph } = normalizeMotionEvidence({ version: 1, tracks });
    expect(graph.tracks.length).toBe(MOTION_EVIDENCE_LIMITS.maxTracks);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });
  it("never throws on malformed input and clamps confidence/keyframes", () => {
    expect(() => normalizeMotionEvidence(null)).not.toThrow();
    const { graph } = normalizeMotionEvidence({ version: 99, tracks: [{ selector: "x", confidence: 9, channels: [{ property: "opacity", keyframes: [{ offset: 2, value: "1" }] }] }] });
    expect(graph.version).toBe(1);
    expect(graph.tracks[0]!.confidence).toBeLessThanOrEqual(1);
    expect(graph.tracks[0]!.channels[0]!.keyframes[0]!.offset).toBe(1);
  });
});

describe("motion evidence redaction", () => {
  it("scrubs relative query and file-like hash tails from styles while preserving colors and url fragments", () => {
    expect(redactMotionStyle("background: image.png?secret")).toBe("background: image.png");
    expect(redactMotionStyle('image-set("rel.png#secret" 1x)')).toBe('image-set("rel.png" 1x)');
    expect(redactMotionStyle("background: /img/a.png?token=secret#frag 1x")).toBe(
      "background: /img/a.png 1x",
    );
    expect(redactMotionStyle("color: #ff00aa; background: url(#grad)")).toBe(
      "color: #ff00aa; background: url(#grad)",
    );
    expect(redactMotionStyle('background: url("data:image/png;base64,SECRET?token=x#f")')).toBe(
      'background: url("data:image/png")',
    );
  });

  it("redacts protocol-relative, data:, blob: and view-source: URLs", () => {
    const proto = redactMotionStyle('background: url("//user:pass@cdn.example.com/a.png?token=abc#frag")');
    expect(proto).not.toMatch(/pass|token|frag|user/);
    expect(proto).toContain("//cdn.example.com/a.png");

    for (const input of [
      'background: url("data:image/svg+xml;base64,TOPSECRET?token=abc")',
      'background: url("blob:https://user:pass@example.com/a.png?token=TOPSECRET")',
      'background: url("view-source:https://user:pass@example.com/a.png?token=TOPSECRET")',
    ]) {
      const out = redactMotionStyle(input);
      expect(out, input).not.toMatch(/TOPSECRET|token|pass|user/);
    }
    expect(redactMotionText("see //user:pass@host/a?token=SECRET now")).not.toMatch(/pass|SECRET/);
    expect(redactMotionText("see data:text/plain,TOPSECRET now")).not.toMatch(/TOPSECRET/);
    expect(redactMotionText("see blob:https://user:pass@host/a?token=TOPSECRET now")).not.toMatch(
      /TOPSECRET|pass|user/,
    );
    expect(redactMotionText("see \\\\user:pass@host/a?token=SECRET now")).not.toMatch(
      /user:pass|token=|SECRET/,
    );
    expect(redactMotionStyle('background: url("\\\\user:pass@host/a?token=SECRET")')).not.toMatch(
      /user:pass|token=|SECRET/,
    );
    expect(redactMotionLabel('[href="\\\\user:pass@host/a?token=SECRET"]')).toBe("");
    expect(redactMotionText("Basic abc_def==")).toBe("Basic [redacted]");
    expect(redactMotionText("pre Basic abc_def== post")).toBe("pre Basic [redacted] post");
  });

  it("redacts mixed-slash, slashless authority and nested JSON container secrets", () => {
    const probes = [
      "\\/user:pass@host.test/a?token=SECRET",
      "/\\user:pass@host.test/a?token=SECRET",
      "http:user:pass@host.test/a?token=SECRET",
      "https:user:pass@host.test/a?token=SECRET",
      "ftp:user:pass@host.test/a?token=SECRET",
      "wss:user:pass@host.test/a?token=SECRET",
      "http:host.test/q?token=SECRET",
      "https:host.test/r?token=SECRET",
    ];
    for (const probe of probes) {
      const text = redactMotionText(`see ${probe} now`);
      expect(text, probe).not.toMatch(/user:pass|token=|SECRET/i);
      expect(text, probe).toContain("host.test/");
      const style = redactMotionStyle(`background: url("${probe}")`);
      expect(style, probe).not.toMatch(/user:pass|token=|SECRET/i);
      const label = redactMotionLabel(probe);
      expect(label, probe).not.toMatch(/user:pass|token=|SECRET/i);
    }

    const long1 = "Z".repeat(100) + "NESTED_TAIL_1";
    const long2 = "Q".repeat(100) + "NESTED_TAIL_2";
    const containers = [
      `{"token":["${long1}"]}`,
      `{"password":{"value":"${long2}"}}`,
      `{"password":{"nested":{"value":"${long1}"}}}`,
      `{"token":["ok","${long1}","${long2}"]}`,
    ];
    for (const value of containers) {
      const text = redactMotionText(`pre ${value} post`, 400);
      expect(text, value).not.toMatch(/NESTED_TAIL|ZZZZZZZZZZ|QQQQQQQQQQ/);
      expect(text, value).toContain("[redacted]");
      const style = redactMotionStyle(`color: ${value}`, 400);
      expect(style, value).not.toMatch(/NESTED_TAIL|ZZZZZZZZZZ|QQQQQQQQQQ/);
      expect(style, value).toContain("[redacted]");
    }
  });

  it("preserves CSS declaration property prefixes while redacting style URLs", () => {
    expect(
      redactMotionStyle(
        "background-image:url(https://user:pass@cdn.example/bg.png?token=bg#f)",
      ),
    ).toBe("background-image:url(https://cdn.example/bg.png)");
    expect(
      redactMotionStyle("background:url(https://user:pass@cdn.example/bg.png?token=bg#f)"),
    ).toBe("background:url(https://cdn.example/bg.png)");
    expect(
      redactMotionStyle("background-image:url(https:user:pass@cdn.example/bg.png?token=bg#f)"),
    ).toBe("background-image:url(https://cdn.example/bg.png)");
    expect(
      redactMotionLabel(
        "background-image:url(https://user:pass@cdn.example/bg.png?token=bg#f)",
      ),
    ).toBe("background-image:url(https://cdn.example/bg.png)");
    expect(
      redactMotionLabel("background:url(https://user:pass@cdn.example/bg.png?token=bg#f)"),
    ).toBe("background:url(https://cdn.example/bg.png)");
  });

  it("redacts 5/6/10-level nested containers, quoted delimiters and unbalanced deep input idempotently", () => {
    for (const depth of [5, 6, 10]) {
      for (const open of ["[", "{"]) {
        const close = open === "[" ? "]" : "}";
        const secret = `DEEP_SECRET_${depth}_${open === "[" ? "ARR" : "OBJ"}`;
        const value = open.repeat(depth) + `"${secret}"` + close.repeat(depth);
        const input = `{"password":${value}}`;
        const out = redactMotionText(input, 20_000);
        expect(out, input).not.toContain(secret);
        expect(out, input).toContain("[redacted]");
        expect(redactMotionText(out, 20_000), out).toBe(out);
        const style = redactMotionStyle(`color: ${input}`, 20_000);
        expect(style, input).not.toContain(secret);
        expect(style, input).toContain("[redacted]");
        expect(redactMotionStyle(style, 20_000), style).toBe(style);
        const label = redactMotionLabel(input, 20_000);
        expect(label, input).not.toContain(secret);
      }
    }

    const mixedQuoted = `{"password":[{"a":"}]MIXED_SECRET_ONE","b":['[}MIXED_SECRET_TWO']}]}`;
    const mixedOut = redactMotionText(`pre ${mixedQuoted} post`, 20_000);
    expect(mixedOut).not.toMatch(/MIXED_SECRET_ONE|MIXED_SECRET_TWO/);
    expect(mixedOut).toContain("[redacted]");
    expect(redactMotionText(mixedOut, 20_000)).toBe(mixedOut);

    const unbalancedArray = `{"password":${"[".repeat(5000)}"UNBALANCED_SECRET_A"`;
    const unbalancedObject = `{"token":${'{"a":"x"'.repeat(2000)}"UNBALANCED_SECRET_B"`;
    for (const input of [unbalancedArray, unbalancedObject]) {
      const started = Date.now();
      const out = redactMotionText(input, 50_000);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(out, input).not.toContain("UNBALANCED_SECRET");
      expect(redactMotionText(out, 50_000), out).toBe(out);
    }
  });

  it("redacts full strings before clipping at a boundary that would split userinfo", () => {
    const user = "u".repeat(80);
    const pass = "p".repeat(80);
    const text = redactMotionText(`pre https://${user}:${pass}@example.com/a.png?token=SECRET post`, 64);
    expect(text).not.toMatch(/uuuuuuuuuu|pppppppppp|SECRET|@/);
    const style = redactMotionStyle(`url("https://${user}:${pass}@example.com/a.png?token=SECRET")`, 40);
    expect(style).not.toMatch(/uuuuuuuuuu|pppppppppp|SECRET|@/);
    const label = redactMotionLabel(`https://${user}:${pass}@example.com/a.png?token=SECRET#frag`, 48);
    expect(label).not.toMatch(/uuuuuuuuuu|pppppppppp|SECRET|@/);
  });

  it("scrubs headers, bearer/basic, compound keys and JSON secrets from styles and labels", () => {
    const style =
      'url("https://u:p@host/a?token=Q") Authorization: Bearer STYLE_TOKEN_SECRET private_key=PRIVATE_STYLE_SECRET accessKey=ACCESS_STYLE_SECRET encryptionKey=ENC_STYLE_SECRET {"token":"JSON_STYLE_SECRET"} Bearer short1 Basic YQ==';
    const scrubbed = redactMotionStyle(style, 500);
    for (const secret of [
      "STYLE_TOKEN_SECRET",
      "PRIVATE_STYLE_SECRET",
      "ACCESS_STYLE_SECRET",
      "ENC_STYLE_SECRET",
      "JSON_STYLE_SECRET",
      "short1",
      "YQ==",
      "u:p@",
      "token=Q",
    ]) {
      expect(scrubbed, secret).not.toContain(secret);
    }
    expect(redactMotionLabel('[data-token="SECRET_LABEL"]', 200)).toBe("");
    expect(redactMotionLabel('[aria-label="Bearer SECRET_ARIA"]', 200)).toBe("");
    expect(redactMotionLabel(`[href="//${"u".repeat(300)}:secret@host.test/a"]`, 200)).toBe("");
    expect(redactMotionLabel('[title="x?token=secret"]', 200)).toBe('[title="x"]');
    expect(redactMotionLabel(".card:hover", 200)).toBe(".card:hover");
    expect(redactMotionLabel("button:focus-visible", 200)).toBe("button:focus-visible");
  });

  it("drops secret-altered or unbalanced selectors in normalization and keeps valid ones", () => {
    const { graph, warnings } = normalizeMotionEvidence({
      version: 1,
      tracks: [
        {
          selector: '[data-token="SECRET_TRACK"]',
          channels: [],
          provenance: "runtime-api",
        },
        {
          selector: '#valid-track',
          channels: [],
          provenance: "runtime-api",
        },
        {
          selector: `[href="//${"u".repeat(260)}:secret@host.test/a"]`,
          channels: [],
          provenance: "runtime-api",
        },
        {
          selector: '[data-x="unbalanced',
          channels: [],
          provenance: "runtime-api",
        },
      ],
      interactions: [{
        triggerSelector: '[aria-label="Bearer SECRET_INTERACTION"]',
        targetSelector: "#ok",
        action: "hover",
        provenance: "runtime-api",
      }],
    });
    expect(graph.tracks.map((t) => t.selector)).toEqual(["#valid-track"]);
    expect(graph.interactions).toEqual([]);
    expect(JSON.stringify(graph)).not.toMatch(/SECRET_TRACK|SECRET_INTERACTION|secret@|uuuuuuuuuu/);
    expect(warnings.length).toBeGreaterThan(0);
    expect(graph.truncated).toBe(true);
  });

  it("redacts long secrets near and beyond clip boundaries without partial leaks", () => {
    const longToken = "Bearer " + "A".repeat(120) + "TAIL_SECRET";
    const text = redactMotionText("prefix ".repeat(30) + longToken, 80);
    expect(text.length).toBeLessThanOrEqual(80);
    expect(text).not.toContain("AAAAAAAAAAAAAAAAAAAA");
    expect(text).not.toContain("TAIL_SECRET");
    expect(text).not.toContain("Bearer A");

    const header = "Authorization: Bearer " + "B".repeat(100) + "HEADER_TAIL";
    const style = redactMotionStyle(`color: red; ${header}`, 60);
    expect(style.length).toBeLessThanOrEqual(60);
    expect(style).not.toContain("BBBBBBBBBB");
    expect(style).not.toContain("HEADER_TAIL");

    const json = '{"note":"' + "x".repeat(80) + '","token":"' + "C".repeat(80) + 'JSON_TAIL"}';
    const clipped = redactMotionText(json, 140);
    expect(clipped.length).toBeLessThanOrEqual(140);
    expect(clipped).not.toContain("CCCCCCCCCC");
    expect(clipped).not.toContain("JSON_TAIL");

    const shortSecret = "Basic " + "Q".repeat(50) + "SHORT_TAIL";
    const shortText = redactMotionText(shortSecret, 32);
    expect(shortText.length).toBeLessThanOrEqual(32);
    expect(shortText).not.toContain("QQQQQQQQQQ");
    expect(shortText).not.toContain("SHORT_TAIL");
  });

  it("redacts labels and text while preserving #id and stripping relative tails", () => {
    expect(redactMotionLabel("#hero")).toBe("#hero");
    expect(redactMotionLabel("html>body>div#hero?token=SECRET")).toBe("html>body>div#hero");
    expect(redactMotionLabel("a/b#frag")).toBe("a/b");
    expect(redactMotionLabel("a/b?x=1#frag")).toBe("a/b");
    expect(redactMotionLabel("x".repeat(220))).toBe("x".repeat(L.maxSelectorChars));
    const structural = Array.from({ length: 40 }, (_, i) => `div:nth-of-type(${i + 1})`).join(">");
    expect(structural.length).toBeGreaterThan(L.maxSelectorChars);
    expect(redactMotionLabel(structural)).toBe("");

    const text = redactMotionText(
      "see /a.png?token=SECRET and rel.png#frag #ok https://user:pass@x.test/a?q=1#f",
    );
    expect(text).not.toMatch(/SECRET|pass|token=1|#frag/);
    expect(text).toContain("#ok");
    expect(redactMotionText("x".repeat(400)).length).toBe(L.maxFreeTextChars);
  });

  it("redacts relative tails in easing, style, text and attribute value paths", () => {
    const { graph } = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "#a",
        provenance: "runtime-api",
        timing: {
          easing: {
            raw: "ease-out?token=SECRET",
            normalized: "linear /a/b.png?token=SECRET",
            source: "exact",
            fitError: 0,
          },
        },
        channels: [{
          property: "opacity",
          provenance: "runtime-api",
          keyframes: [{
            offset: 0,
            value: "url(/img.png?token=SECRET)",
            easing: "ease-out?token=SECRET",
          }],
        }],
      }],
      textAnimations: [{
        selector: "#txt",
        kind: "substitution",
        provenance: "observed-time-series",
        samples: [
          { offset: 0, text: "image.png?token=SECRET" },
          { offset: 1, text: 'image-set("rel.png#secret" 1x)' },
        ],
        finalText: "https://user:pass@example.com/a?token=SECRET",
      }],
      interactions: [{
        triggerSelector: "#i",
        targetSelector: "#i",
        action: "hover",
        provenance: "runtime-api",
        states: [{
          name: "rest",
          styles: {
            backgroundImage: 'image-set("rel.png#secret" 1x)',
            color: "#fff",
          },
          attrs: { title: "image.png?token=SECRET" },
          timestampMs: 0,
        }],
      }],
    });
    expect(JSON.stringify(graph)).not.toMatch(/SECRET|secret/);
    expect(graph.tracks[0]!.timing.easing.raw).toBe("ease-out");
    expect(graph.tracks[0]!.timing.easing.normalized).toBe("linear /a/b.png");
    expect(graph.tracks[0]!.channels[0]!.keyframes[0]!.value).toBe("url(/img.png)");
    expect(graph.tracks[0]!.channels[0]!.keyframes[0]!.easing).toBe("ease-out");
    expect(graph.textAnimations[0]!.samples[0]!.text).toBe("image.png");
    expect(graph.textAnimations[0]!.samples[1]!.text).toBe('image-set("rel.png" 1x)');
    expect(graph.textAnimations[0]!.finalText).toBe("https://example.com/a");
    expect(graph.interactions[0]!.states[0]!.styles.backgroundImage).toBe('image-set("rel.png" 1x)');
    expect(graph.interactions[0]!.states[0]!.styles.color).toBe("#fff");
    expect(graph.interactions[0]!.states[0]!.attrs.title).toBe("image.png");
  });

  it("scrubs query and path-like hash tails through punctuation in style and text", () => {
    expect(redactMotionStyle("background: /a.png?token=(SECRET)")).toBe(
      "background: /a.png",
    );
    expect(redactMotionStyle('image-set("/a.png?token=(SECRET)" 1x)')).toBe(
      'image-set("/a.png" 1x)',
    );
    expect(redactMotionStyle('image-set("/a.png?x=1,SECRET" 1x)')).toBe(
      'image-set("/a.png" 1x)',
    );
    expect(redactMotionStyle("background: image.png?token=abc;SECRET")).toBe(
      "background: image.png",
    );
    expect(redactMotionStyle("background: /a.png?token=(SECRET); color: #fff url(#id)")).toBe(
      "background: /a.png color: #fff url(#id)",
    );
    expect(redactMotionText("see /a.png?token=(SECRET) now")).toBe("see /a.png now");
    expect(redactMotionText("see /a.png?x=1,SECRET now")).toBe("see /a.png now");
    expect(redactMotionText("see /a.png?token=abc;SECRET now")).toBe("see /a.png now");
    expect(redactMotionText('see "/a.png?token=(SECRET)" now')).toBe('see "/a.png" now');
    expect(redactMotionText("see /a.png#frag,next now")).toBe("see /a.png now");
    expect(redactMotionText("see #fff and color:#fff now")).toBe("see #fff and color:#fff now");
  });

  it("redacts URLs and relative tails in limitations", () => {
    const { graph } = normalizeMotionEvidence({
      version: 1,
      limitations: [
        "see https://user:pass@example.com/a?token=SECRET and /img.png?token=SECRET at rel.png#frag",
        `overlong ${"x".repeat(400)}`,
      ],
    });
    expect(JSON.stringify(graph.limitations)).not.toMatch(/pass|SECRET|token=|\?/);
    expect(JSON.stringify(graph.limitations)).not.toContain("rel.png#frag");
    expect(graph.limitations.some((l) => l.includes("https://example.com/a"))).toBe(true);
    expect(graph.limitations.every((l) => l.length <= L.maxFreeTextChars)).toBe(true);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });

  it("drops unsafe CSS and prototype keys from styles and attrs", () => {
    const { graph } = normalizeMotionEvidence({
      version: 1,
      interactions: [{
        triggerSelector: "#a",
        targetSelector: "#b",
        action: "hover",
        provenance: "runtime-api",
        states: [{
          name: "rest",
          styles: {
            opacity: "0",
            "bad key": "1",
            "color; background: url(x)": "red",
            ["__proto__"]: "x",
            "--ok": "2",
          },
          attrs: {
            "aria-expanded": "false",
            ["__proto__"]: "x",
            "bad key": "1",
            "data-state": "closed",
          },
          timestampMs: 0,
        }],
      }],
    });
    const state = graph.interactions[0]!.states[0]!;
    expect(state.styles).toEqual({ opacity: "0", "--ok": "2" });
    expect(state.attrs).toEqual({ "aria-expanded": "false", "data-state": "closed" });
  });
});

describe("motion evidence bounds and defaults", () => {
  it("rejects overlong style and attribute keys instead of truncating them into accepted keys", () => {
    const longStyleKey = "a".repeat(130) + " bad";
    const longAttrKey = "data-" + "a".repeat(130) + " bad";
    const { graph } = normalizeMotionEvidence({
      version: 1,
      interactions: [{
        triggerSelector: "#a",
        targetSelector: "#b",
        action: "hover",
        provenance: "runtime-api",
        states: [{
          name: "rest",
          styles: { [longStyleKey]: "1", opacity: "0" },
          attrs: { [longAttrKey]: "x", role: "button" },
          timestampMs: 0,
        }],
      }],
    });
    const state = graph.interactions[0]!.states[0]!;
    expect(state.styles).toEqual({ opacity: "0" });
    expect(state.attrs).toEqual({ role: "button" });
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });

  it("bounds keyframe scan work while preserving first and last endpoints", () => {
    const count = 6000;
    const keyframes = Array.from({ length: count }, (_, i) => ({
      offset: i / (count - 1),
      value: `v${i}`,
    }));
    const { graph } = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "#a",
        provenance: "runtime-api",
        channels: [{ property: "opacity", provenance: "runtime-api", keyframes }],
      }],
    });
    const normalized = graph.tracks[0]!.channels[0]!.keyframes;
    expect(normalized.length).toBeLessThanOrEqual(L.maxKeyframesPerChannel);
    expect(normalized.length).toBeGreaterThanOrEqual(2);
    expect(normalized[0]!.offset).toBe(0);
    expect(normalized[normalized.length - 1]!.offset).toBe(1);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
    expect(graph.tracks[0]!.channels[0]!.gaps).toContain("budget-truncated");

    const smallCount = 30;
    const smallGraph = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "#b",
        provenance: "runtime-api",
        channels: [{
          property: "opacity",
          provenance: "runtime-api",
          keyframes: Array.from({ length: smallCount }, (_, i) => ({
            offset: i / (smallCount - 1),
            value: i,
          })),
        }],
      }],
    }).graph;
    const selected = smallGraph.tracks[0]!.channels[0]!.keyframes;
    expect(selected).toHaveLength(L.maxKeyframesPerChannel);
    expect(selected[0]!.offset).toBe(0);
    expect(selected[selected.length - 1]!.offset).toBe(1);
  });

  it("sorts and dedupes keyframes by offset with the last duplicate winning", () => {
    const { graph } = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "#a",
        provenance: "runtime-api",
        channels: [{
          property: "opacity",
          provenance: "runtime-api",
          keyframes: [
            { offset: 0.8, value: "0.8" },
            { offset: 0.2, value: "0.2a" },
            { offset: 0.2, value: "0.2b" },
            { offset: -1, value: "-1" },
            { offset: 2, value: "2" },
          ],
        }],
      }],
    });
    const keyframes = graph.tracks[0]!.channels[0]!.keyframes;
    expect(keyframes.map((k) => k.offset)).toEqual([0, 0.2, 0.8, 1]);
    expect(keyframes.find((k) => k.offset === 0.2)!.value).toBe("0.2b");
    expect(keyframes[0]!.value).toBe("-1");
    expect(keyframes[3]!.value).toBe("2");
  });

  it("marks truncation when selectors and structural scene/timeline labels are clipped or dropped", () => {
    const longSelector = "x".repeat(250);
    const clipped = normalizeMotionEvidence({
      version: 1,
      tracks: [{ selector: longSelector, channels: [], provenance: "observed-time-series" }],
    });
    expect(clipped.graph.tracks[0]!.selector).toHaveLength(L.maxSelectorChars);
    expect(clipped.graph.truncated).toBe(true);
    expect(clipped.graph.gaps).toContain("budget-truncated");
    expect(clipped.graph.limitations.length).toBeGreaterThan(0);

    const structural = Array.from({ length: 80 }, (_, i) => `div:nth-of-type(${i + 1})`).join(">");
    const dropped = normalizeMotionEvidence({
      version: 1,
      tracks: [{ selector: structural, channels: [], provenance: "observed-time-series" }],
    });
    expect(dropped.graph.tracks).toHaveLength(0);
    expect(dropped.graph.truncated).toBe(true);
    expect(dropped.graph.gaps).toContain("budget-truncated");

    const structuralLabel = "section>" + "label".repeat(30);
    expect(structuralLabel.length).toBeGreaterThan(L.maxLabelChars);
    const scenes = normalizeMotionEvidence({
      version: 1,
      scenes: [
        { id: "s1", label: structuralLabel },
        { id: "s2", label: "L".repeat(150) },
      ],
    });
    expect(scenes.graph.scenes[0]!.label).toBe("");
    expect(scenes.graph.scenes[1]!.label).toHaveLength(L.maxLabelChars);
    expect(scenes.graph.truncated).toBe(true);
    expect(scenes.graph.gaps).toContain("budget-truncated");

    const timelines = normalizeMotionEvidence({
      version: 1,
      timelines: [{ id: "tl1", triggerIds: [], labels: [structuralLabel, "L".repeat(150)] }],
    });
    expect(timelines.graph.timelines[0]!.labels).toEqual(["L".repeat(L.maxLabelChars)]);
    expect(timelines.graph.truncated).toBe(true);
    expect(timelines.graph.gaps).toContain("budget-truncated");

    const variants = normalizeMotionEvidence({
      version: 1,
      variants: [{
        kind: "viewport",
        value: "v".repeat(200),
        motion: "same",
        trackCount: 0,
        triggerCount: 0,
        interactionCount: 0,
      }],
    });
    expect(variants.graph.variants[0]!.value).toHaveLength(L.maxLabelChars);
    expect(variants.graph.truncated).toBe(true);
    expect(variants.graph.gaps).toContain("budget-truncated");
  });

  it("caps channels, keyframes, frames, samples, and limitations with budget-truncated", () => {
    const channelCount = L.maxChannelsPerTrack + 2;
    const kfCount = L.maxKeyframesPerChannel + 3;
    const { graph } = normalizeMotionEvidence({
      version: 1,
      tracks: [{
        selector: "#a",
        provenance: "observed-time-series",
        channels: Array.from({ length: channelCount }, () => ({
          property: "opacity",
          provenance: "observed-time-series",
          keyframes: Array.from({ length: kfCount }, (_, k) => ({
            offset: k / kfCount,
            value: String(k),
          })),
        })),
      }],
      textAnimations: [{
        selector: "#t",
        kind: "counter",
        provenance: "observed-time-series",
        samples: Array.from({ length: 30 }, (_, i) => ({ offset: i / 30, text: String(i) })),
      }],
      visualTracks: [{
        selector: "canvas",
        renderer: "canvas-2d",
        provenance: "visual-inference",
        frames: Array.from({ length: 30 }, (_, i) => ({ atMs: i, shotHash: "h", meanDelta: 1 })),
      }],
      limitations: Array.from({ length: 35 }, (_, i) => `limitation ${i}`),
    });
    expect(graph.tracks[0]!.channels).toHaveLength(L.maxChannelsPerTrack);
    expect(graph.tracks[0]!.channels[0]!.keyframes).toHaveLength(L.maxKeyframesPerChannel);
    expect(graph.tracks[0]!.gaps).toContain("budget-truncated");
    expect(graph.tracks[0]!.channels[0]!.gaps).toContain("budget-truncated");
    expect(graph.textAnimations[0]!.samples).toHaveLength(24);
    expect(graph.visualTracks[0]!.frames).toHaveLength(L.maxVisualFrames);
    expect(graph.limitations).toHaveLength(L.maxLimitations);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });

  it("caps top-level collections", () => {
    const graph = normalizeMotionEvidence({
      version: 1,
      scenes: Array.from({ length: L.maxScenes + 2 }, (_, i) => ({ id: `s${i}` })),
      triggers: Array.from({ length: L.maxTriggers + 2 }, (_, i) => ({ selector: `#t${i}` })),
      tracks: Array.from({ length: L.maxTracks + 2 }, (_, i) => ({ selector: `#x${i}` })),
      timelines: Array.from({ length: L.maxTimelines + 2 }, (_, i) => ({ id: `tl${i}` })),
      interactions: Array.from({ length: L.maxInteractions + 2 }, (_, i) => ({
        triggerSelector: `#i${i}`,
        action: "hover",
      })),
      textAnimations: Array.from({ length: L.maxTextAnimations + 2 }, (_, i) => ({
        selector: `#ta${i}`,
      })),
      visualTracks: Array.from({ length: L.maxVisualTracks + 2 }, (_, i) => ({
        selector: `canvas${i}`,
      })),
      variants: Array.from({ length: 45 }, (_, i) => ({
        kind: "viewport",
        value: `v${i}`,
        motion: "same",
        trackCount: 0,
        triggerCount: 0,
        interactionCount: 0,
      })),
    }).graph;
    expect(graph.scenes).toHaveLength(L.maxScenes);
    expect(graph.triggers).toHaveLength(L.maxTriggers);
    expect(graph.tracks).toHaveLength(L.maxTracks);
    expect(graph.timelines).toHaveLength(L.maxTimelines);
    expect(graph.interactions).toHaveLength(L.maxInteractions);
    expect(graph.textAnimations).toHaveLength(L.maxTextAnimations);
    expect(graph.visualTracks).toHaveLength(L.maxVisualTracks);
    expect(graph.variants).toHaveLength(L.maxTimelines);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });

  it("caps nested labels, states, state maps, snap points and channel property lengths", () => {
    const { graph } = normalizeMotionEvidence({
      version: 1,
      timelines: [{
        id: "tl",
        triggerIds: [],
        labels: Array.from({ length: 45 }, (_, i) => `label ${i}`),
      }],
      triggers: [{
        selector: "#t",
        range: {
          scrollMode: "document",
          snap: { points: Array.from({ length: 40 }, (_, i) => i / 40) },
        },
        provenance: "runtime-api",
      }],
      tracks: [{
        selector: "#x",
        provenance: "observed-time-series",
        channels: [{
          property: "a".repeat(300),
          keyframes: [{ offset: 0, value: "1" }],
          provenance: "runtime-api",
        }],
      }],
      interactions: [{
        triggerSelector: "#i",
        action: "hover",
        provenance: "runtime-api",
        states: Array.from({ length: 30 }, (_, k) => ({
          name: `state-${k}`,
          styles: Object.fromEntries(
            Array.from({ length: 20 }, (_, j) => [`--p${k}-${j}`, "1"]),
          ),
          attrs: Object.fromEntries(
            Array.from({ length: 20 }, (_, j) => [`data-k${k}-${j}`, "1"]),
          ),
          timestampMs: 0,
        })),
      }],
    });
    expect(graph.timelines[0]!.labels).toHaveLength(40);
    expect(graph.triggers[0]!.range!.snap!.points).toHaveLength(24);
    expect(graph.tracks[0]!.channels[0]!.property).toHaveLength(L.maxLabelChars);
    expect(graph.interactions[0]!.states).toHaveLength(24);
    expect(Object.keys(graph.interactions[0]!.states[0]!.styles)).toHaveLength(16);
    expect(Object.keys(graph.interactions[0]!.states[0]!.attrs)).toHaveLength(16);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
  });

  it("caps serialized payload and marks truncation", () => {
    const channels = Array.from({ length: L.maxChannelsPerTrack }, () => ({
      property: "opacity",
      provenance: "runtime-api",
      confidence: 0.9,
      keyframes: Array.from({ length: L.maxKeyframesPerChannel }, (_, k) => ({
        offset: k / (L.maxKeyframesPerChannel - 1),
        value: "x".repeat(L.maxValueChars),
      })),
    }));
    const tracks = Array.from({ length: L.maxTracks }, (_, i) => ({
      selector: `html>body>div:nth-of-type(${i + 1})`,
      channels,
      provenance: "runtime-api",
      confidence: 0.9,
    }));
    const { graph } = normalizeMotionEvidence({ version: 1, tracks });
    expect(JSON.stringify(graph).length).toBeLessThanOrEqual(L.maxPayloadChars);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
    expect(graph.limitations.length).toBeGreaterThan(0);
  });

  it("preserves first/last keyframes and uniformly samples when trimming over-budget payloads", () => {
    const channels = Array.from({ length: L.maxChannelsPerTrack }, () => ({
      property: "opacity",
      provenance: "runtime-api",
      confidence: 0.9,
      keyframes: Array.from({ length: L.maxKeyframesPerChannel }, (_, k) => ({
        offset: k / (L.maxKeyframesPerChannel - 1),
        value: `${k}:${"x".repeat(140)}`,
      })),
    }));
    const tracks = Array.from({ length: L.maxTracks }, (_, i) => ({
      selector: `html>body>div:nth-of-type(${i + 1})`,
      channels,
      provenance: "runtime-api",
      confidence: 0.9,
    }));
    const { graph } = normalizeMotionEvidence({ version: 1, tracks });
    expect(JSON.stringify(graph).length).toBeLessThanOrEqual(L.maxPayloadChars);
    const keyframes = graph.tracks[0]!.channels[0]!.keyframes;
    expect(keyframes.length).toBeGreaterThan(1);
    expect(keyframes.length).toBeLessThan(L.maxKeyframesPerChannel);
    expect(String(keyframes[0]!.value)).toMatch(/^0:/);
    expect(String(keyframes[keyframes.length - 1]!.value)).toMatch(/^23:/);
    const indices = keyframes.map((frame) => Number(String(frame.value).split(":")[0]));
    expect(indices[0]).toBe(0);
    expect(indices[indices.length - 1]).toBe(23);
    const gaps = indices.slice(1).map((value, i) => value - indices[i]!);
    expect(gaps.every((gap) => gap > 0)).toBe(true);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
  });

  it("preserves first/last visual frames and prunes dropped collection references", () => {
    const visualGraph: any = {
      version: 1, scenes: [], triggers: [], tracks: [], timelines: [], interactions: [],
      textAnimations: [], variants: [], truncated: false, gaps: [], limitations: [],
      visualTracks: [{
        id: "v1", selector: ".canvas", renderer: "webgl", opaque: true,
        roi: { x: 0, y: 0, width: 100, height: 100 },
        frames: Array.from({ length: 10 }, (_, i) => ({ atMs: i * 100, shotHash: `h${i}`, meanDelta: 0 })),
        provenance: "visual-inference", confidence: 0.5, gaps: [],
      }],
    };
    const fullVisual = JSON.stringify(visualGraph).length;
    trimGraphPayload(visualGraph, fullVisual - 10);
    const frames = visualGraph.visualTracks[0].frames;
    expect(frames.length).toBeLessThan(10);
    expect(frames[0].atMs).toBe(0);
    expect(frames[frames.length - 1].atMs).toBe(900);
    expect(frames.map((frame: any) => frame.atMs / 100)).toEqual(
      Array.from({ length: frames.length }, (_, i) => Math.round((i * 9) / (frames.length - 1))),
    );

    const graph: any = {
      version: 1, truncated: false, gaps: [], limitations: [],
      tracks: Array.from({ length: 4 }, (_, i) => ({
        id: `track-${i}`, selector: `#t${i}`, channels: [], timing: {}, provenance: "observed-time-series", confidence: 0.5, gaps: [],
      })),
      triggers: Array.from({ length: 4 }, (_, i) => ({
        id: `trigger-${i}`, sceneId: "scene-1", selector: `#t${i}`, trackIds: [`track-${i}`],
        mechanism: "unknown", kind: "animation", range: null, timing: {}, provenance: "observed-time-series", confidence: 0.5, gaps: [],
      })),
      scenes: [{
        id: "scene-1", label: "scene", startPx: 0, endPx: 100,
        triggerIds: ["trigger-0", "trigger-1", "trigger-2", "trigger-3"],
        trackIds: ["track-0", "track-1", "track-2", "track-3"],
      }],
      timelines: [{
        id: "timeline-1", triggerIds: ["trigger-0", "trigger-1", "trigger-2", "trigger-3"],
        positionMs: 0, staggerMs: null,
      }],
      interactions: [], textAnimations: [], visualTracks: [], variants: [],
    };
    const full = JSON.stringify(graph).length;
    trimGraphPayload(graph, Math.floor(full * 0.45));
    expect(JSON.stringify(graph).length).toBeLessThanOrEqual(Math.floor(full * 0.45));
    const trackIds = new Set(graph.tracks.map((track: any) => track.id));
    const triggerIds = new Set(graph.triggers.map((trigger: any) => trigger.id));
    for (const trigger of graph.triggers) {
      expect(trigger.trackIds.every((id: string) => trackIds.has(id))).toBe(true);
    }
    for (const scene of graph.scenes) {
      expect(scene.trackIds.every((id: string) => trackIds.has(id))).toBe(true);
      expect(scene.triggerIds.every((id: string) => triggerIds.has(id))).toBe(true);
    }
    for (const timeline of graph.timelines) {
      expect(timeline.triggerIds.every((id: string) => triggerIds.has(id))).toBe(true);
    }
  });

  it("preserves first/last collection entries when trimGraphPayload trims over-budget collections", () => {
    const graph: any = {
      version: 1, truncated: false, gaps: [], limitations: [],
      tracks: [0, 1, 2].map((i) => ({
        id: `t${i}`, selector: `#t${i}`, channels: [], timing: {}, provenance: "observed-time-series", confidence: 0.5, gaps: [],
      })),
      triggers: [0, 1, 2].map((i) => ({
        id: `tr${i}`, sceneId: "s0", selector: `#t${i}`, trackIds: [`t${i}`], mechanism: "unknown",
        kind: "animation", range: null, timing: {}, provenance: "observed-time-series", confidence: 0.5, gaps: [],
      })),
      scenes: [{ id: "s0", label: "scene", startPx: 0, endPx: 100, triggerIds: ["tr0", "tr1", "tr2"], trackIds: ["t0", "t1", "t2"] }],
      timelines: [{ id: "tl", triggerIds: ["tr0", "tr1", "tr2"], positionMs: 0, staggerMs: null }],
      interactions: [], textAnimations: [], visualTracks: [], variants: [],
    };
    const full = JSON.stringify(graph).length;
    trimGraphPayload(graph, full - 1);
    expect(graph.tracks.map((track: any) => track.id)).toEqual(["t0", "t2"]);
    expect(graph.triggers.map((trigger: any) => trigger.id)).toEqual(["tr0", "tr2"]);
    const trackIds = new Set(graph.tracks.map((track: any) => track.id));
    const triggerIds = new Set(graph.triggers.map((trigger: any) => trigger.id));
    for (const trigger of graph.triggers) {
      expect(trigger.trackIds.every((id: string) => trackIds.has(id))).toBe(true);
    }
    for (const scene of graph.scenes) {
      expect(scene.trackIds.every((id: string) => trackIds.has(id))).toBe(true);
      expect(scene.triggerIds.every((id: string) => triggerIds.has(id))).toBe(true);
    }
    for (const timeline of graph.timelines) {
      expect(timeline.triggerIds.every((id: string) => triggerIds.has(id))).toBe(true);
    }
  });

  it("dedupes and bounds warnings and emits collection cap warnings once", () => {
    const badTracks = Array.from({ length: 3000 }, (_, i) => ({
      selector: `#t${i}`,
      provenance: "bad",
    }));
    const { graph, warnings } = normalizeMotionEvidence({ version: 1, tracks: badTracks });
    expect(warnings.length).toBeLessThanOrEqual(L.maxLimitations);
    expect(new Set(warnings).size).toBe(warnings.length);
    expect(warnings.filter((w) => /provenance/i.test(w))).toHaveLength(1);
    expect(warnings.filter((w) => /tracks capped at/i.test(w))).toHaveLength(1);
    expect(graph.limitations.filter((l) => /tracks capped at/i.test(l))).toHaveLength(1);
  });

  it("keeps snap null when unusable and warns on invalid or defaulted fields", () => {
    const { graph, warnings } = normalizeMotionEvidence({
      version: 1,
      triggers: [{
        selector: "#t",
        mechanism: "gsap-scrolltrigger",
        provenance: "runtime-api",
        range: { scrollMode: "bogus", pin: "yes", scrub: 1, snap: {} },
      }],
      scenes: [{ id: "s", label: "scene", routeTransition: "yes" }],
      interactions: [{
        triggerSelector: "#i",
        targetSelector: "#i",
        action: "hover",
        pseudo: "::marker",
        reverse: "yes",
        provenance: "runtime-api",
        states: [{ name: "rest", styles: { opacity: "1" }, attrs: {} }],
      }],
      visualTracks: [{
        selector: "canvas",
        renderer: "canvas-2d",
        provenance: "visual-inference",
        frames: [{ atMs: 0, shotHash: "h" }],
      }],
    });
    const trigger = graph.triggers[0]!;
    expect(trigger.range!.scrollMode).toBe("document");
    expect(trigger.range!.pin).toBe(false);
    expect(trigger.range!.scrub).toBe(false);
    expect(trigger.range!.snap).toBeNull();
    expect(graph.scenes[0]!.routeTransition).toBe(false);
    expect(graph.interactions[0]!.pseudo).toBeUndefined();
    expect(graph.interactions[0]!.reverse).toBe(false);
    expect(graph.interactions[0]!.states[0]!.timestampMs).toBe(0);
    expect(graph.visualTracks[0]!.roi).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(graph.visualTracks[0]!.frames[0]!.meanDelta).toBe(0);
    expect(warnings.some((w) => /scrollMode/i.test(w))).toBe(true);
    expect(warnings.some((w) => /pin/i.test(w))).toBe(true);
    expect(warnings.some((w) => /pseudo/i.test(w))).toBe(true);
    expect(warnings.some((w) => /timestampMs/i.test(w))).toBe(true);
    expect(warnings.some((w) => /ROI/i.test(w))).toBe(true);
    expect(warnings.some((w) => /meanDelta/i.test(w))).toBe(true);
  });

  it("isolates throwing rows and preserves valid rows", () => {
    const throwingRow: Record<string, unknown> = {};
    Object.defineProperty(throwingRow, "selector", {
      get() {
        throw new Error("boom");
      },
    });
    const proxyRow = new Proxy({}, {
      get() {
        throw new Error("proxy");
      },
    });
    const { graph, warnings } = normalizeMotionEvidence({
      version: 1,
      tracks: [
        throwingRow,
        { selector: "#ok", channels: [], provenance: "observed-time-series" },
        proxyRow,
        { selector: "#ok2", channels: [], provenance: "observed-time-series" },
      ],
    });
    expect(graph.tracks.map((track) => track.selector)).toEqual(["#ok", "#ok2"]);
    expect(graph.truncated).toBe(true);
    expect(graph.gaps).toContain("budget-truncated");
    expect(graph.limitations.length).toBeGreaterThan(0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("bounds huge channel, text-sample and visual-frame scans while preserving endpoints", () => {
    const tracked = <T,>(items: T[]) => {
      let reads = 0;
      const proxy = new Proxy(items, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
          return Reflect.get(target, prop, receiver);
        },
      });
      return { proxy, reads: () => reads };
    };
    const count = 10_000;
    const channels = tracked(
      Array.from({ length: count }, (_, i) => ({
        property: `--c${i}`,
        provenance: "runtime-api",
        confidence: 1,
        keyframes: [{ offset: 0, value: i }, { offset: 1, value: i + 1 }],
      })),
    );
    const channelGraph = normalizeMotionEvidence({
      version: 1,
      tracks: [{ selector: "#many-channels", channels: channels.proxy, provenance: "runtime-api" }],
    }).graph;
    const outChannels = channelGraph.tracks[0]!.channels;
    expect(outChannels.length).toBeLessThanOrEqual(L.maxChannelsPerTrack);
    expect(outChannels.length).toBeGreaterThan(1);
    expect(outChannels[0]!.property).toBe("--c0");
    expect(outChannels[outChannels.length - 1]!.property).toBe(`--c${count - 1}`);
    expect(channels.reads()).toBeLessThanOrEqual(L.maxChannelsPerTrack * 16);

    const texts = tracked(
      Array.from({ length: count }, (_, i) => ({
        offset: i / (count - 1),
        text: String(i),
      })),
    );
    const textGraph = normalizeMotionEvidence({
      version: 1,
      textAnimations: [{ id: "ta", selector: "#counter", kind: "counter", samples: texts.proxy }],
    }).graph;
    const outSamples = textGraph.textAnimations[0]!.samples;
    expect(outSamples.length).toBeLessThanOrEqual(L.maxKeyframesPerChannel);
    expect(outSamples[0]).toMatchObject({ offset: 0, text: "0" });
    expect(outSamples[outSamples.length - 1]).toMatchObject({ offset: 1, text: String(count - 1) });
    expect(texts.reads()).toBeLessThanOrEqual(L.maxKeyframesPerChannel * 16);

    const frames = tracked(
      Array.from({ length: count }, (_, i) => ({
        atMs: i,
        shotHash: `h${i}`,
        meanDelta: 0,
      })),
    );
    const visualGraph = normalizeMotionEvidence({
      version: 1,
      visualTracks: [{
        id: "v1",
        selector: "#canvas",
        renderer: "canvas-2d",
        roi: { x: 0, y: 0, width: 10, height: 10 },
        frames: frames.proxy,
        provenance: "visual-inference",
        confidence: 0.5,
        gaps: [],
      }],
    }).graph;
    const outFrames = visualGraph.visualTracks[0]!.frames;
    expect(outFrames.length).toBeLessThanOrEqual(L.maxVisualFrames);
    expect(outFrames.length).toBeGreaterThan(1);
    expect(outFrames[0]!.atMs).toBe(0);
    expect(outFrames[outFrames.length - 1]!.atMs).toBe(count - 1);
    expect(frames.reads()).toBeLessThanOrEqual(L.maxVisualFrames * 16);
    expect(visualGraph.truncated).toBe(true);
  });

  it("preserves bounded normalized visual frame signatures", () => {
    const rawSignature = Array.from({ length: 80 }, (_, i) =>
      i === 0 ? -1 : i === 1 ? 2 : i / 100,
    );
    const { graph } = normalizeMotionEvidence({
      version: 1,
      visualTracks: [{
        id: "v1",
        selector: "#canvas",
        renderer: "canvas-2d",
        roi: { x: 0, y: 0, width: 10, height: 10 },
        provenance: "visual-inference",
        frames: [{ atMs: 0, shotHash: "h", meanDelta: 0.1, signature: rawSignature }],
      }],
    });
    const frame = graph.visualTracks[0]!.frames[0]!;
    expect(frame.signature).toHaveLength(64);
    expect(frame.signature![0]).toBe(0);
    expect(frame.signature![1]).toBe(1);
    expect(frame.signature![63]).toBeCloseTo(0.63, 4);
    expect(graph.visualTracks[0]!.gaps).toContain("budget-truncated");
    expect(graph.truncated).toBe(true);
  });

  it("enforces the 16-64 value visual signature bounds", () => {
    const normalizeWithLength = (length: number) =>
      normalizeMotionEvidence({
        version: 1,
        visualTracks: [{
          id: "v1",
          selector: "#canvas",
          renderer: "canvas-2d",
          roi: { x: 0, y: 0, width: 10, height: 10 },
          provenance: "visual-inference",
          frames: [{
            atMs: 0,
            shotHash: "h",
            meanDelta: 0,
            signature: Array.from({ length }, () => 0.5),
          }],
        }],
      }).graph;
    for (const length of [1, 15]) {
      const graph = normalizeWithLength(length);
      expect(graph.visualTracks[0]!.frames[0]!.signature).toBeUndefined();
      expect(graph.truncated).toBe(false);
      expect(graph.gaps).not.toContain("budget-truncated");
    }
    for (const length of [16, 64]) {
      const graph = normalizeWithLength(length);
      expect(graph.visualTracks[0]!.frames[0]!.signature).toHaveLength(length);
      expect(graph.truncated).toBe(false);
    }
    const capped = normalizeWithLength(65);
    expect(capped.visualTracks[0]!.frames[0]!.signature).toHaveLength(64);
    expect(capped.truncated).toBe(true);
    expect(capped.gaps).toContain("budget-truncated");
    expect(capped.limitations.some((line) => /signatures capped at 64/.test(line))).toBe(true);
  });

  it("normalizes truncated evidence graphs idempotently", () => {
    const once = normalizeMotionEvidence({
      version: 1,
      visualTracks: [{
        id: "v1",
        selector: "#canvas",
        renderer: "canvas-2d",
        roi: { x: 0, y: 0, width: 10, height: 10 },
        provenance: "visual-inference",
        frames: [{
          atMs: 0,
          shotHash: "h",
          meanDelta: 0,
          signature: Array.from({ length: 65 }, () => 0.5),
        }],
      }],
    }).graph;
    expect(once.truncated).toBe(true);
    const twice = normalizeMotionEvidence(once).graph;
    expect(twice).toEqual(once);

    const marked = normalizeMotionEvidence({ version: 1, truncated: true }).graph;
    expect(marked.truncated).toBe(true);
    expect(marked.limitations.some((line) => /marked truncated/.test(line))).toBe(true);
    expect(normalizeMotionEvidence(marked).graph).toEqual(marked);
  });

  it("prunes dangling timelineIds when their timelines disappear", () => {
    const graph: any = {
      version: 1, truncated: false, gaps: [], limitations: [],
      tracks: [
        { id: "t1", selector: "#a", timelineId: "tl-gone" },
        { id: "t2", selector: "#b", timelineId: "tl-live" },
      ],
      triggers: [
        { id: "tr1", sceneId: "s1", selector: "#a", trackIds: ["t1"], timelineId: "tl-gone" },
      ],
      scenes: [
        { id: "s1", label: "one", startPx: 0, endPx: 10, triggerIds: ["tr1"], trackIds: ["t1", "t2"] },
      ],
      timelines: [
        { id: "tl-gone", triggerIds: ["tr-missing"], positionMs: 0, staggerMs: null },
        { id: "tl-live", triggerIds: ["tr1"], positionMs: 0, staggerMs: null },
      ],
      interactions: [], textAnimations: [], visualTracks: [], variants: [],
    };
    pruneGraphReferences(graph);
    expect(graph.timelines.map((timeline: any) => timeline.id)).toEqual(["tl-live"]);
    expect(graph.tracks.find((track: any) => track.id === "t1").timelineId).toBeUndefined();
    expect(graph.tracks.find((track: any) => track.id === "t2").timelineId).toBe("tl-live");
    expect(graph.triggers[0].timelineId).toBeUndefined();
  });

  it("drops triggers whose scene was removed and re-prunes scene/timeline references", () => {
    const graph: any = {
      version: 1, truncated: false, gaps: [], limitations: [],
      tracks: [], interactions: [], textAnimations: [], visualTracks: [], variants: [],
      scenes: [
        { id: "s1", label: "one", startPx: 0, endPx: 10, triggerIds: ["tr1", "tr2", "tr3"], trackIds: [] },
        { id: "s2", label: "two", startPx: 0, endPx: 10, triggerIds: ["tr2"], trackIds: [] },
        { id: "s3", label: "three", startPx: 0, endPx: 10, triggerIds: ["tr3"], trackIds: [] },
      ],
      triggers: [
        { id: "tr1", sceneId: "s1", selector: "#a", trackIds: [] },
        { id: "tr2", sceneId: "s2", selector: "#b", trackIds: [] },
        { id: "tr3", sceneId: "s3", selector: "#c", trackIds: [] },
      ],
      timelines: [{ id: "tl", triggerIds: ["tr1", "tr2", "tr3"], positionMs: 0, staggerMs: null }],
    };
    graph.scenes.splice(1, 1);
    pruneGraphReferences(graph);
    expect(graph.triggers.map((trigger: any) => trigger.id)).toEqual(["tr1", "tr3"]);
    const sceneIds = new Set(graph.scenes.map((scene: any) => scene.id));
    for (const trigger of graph.triggers) expect(sceneIds.has(trigger.sceneId)).toBe(true);
    expect(graph.timelines[0].triggerIds).toEqual(["tr1", "tr3"]);
    expect(graph.scenes[0].triggerIds).toEqual(["tr1", "tr3"]);
  });
});
