import { describe, expect, it } from "vitest";
import {
  extractInteractionCandidates,
  MICRO_ANIMATION_SNAPSHOT_SNIPPET,
  MICRO_DOC_STATE_SNIPPET,
} from "../src/micro-interactions.js";
import type { HandlerContext } from "../src/server/context.js";
import { analyze_hover_census } from "../src/server/handlers/capture.js";
import type { HoverCensus } from "../src/hover-census.js";
import { normalizeMotionEvidence, type MotionInteraction } from "../src/motion-evidence.js";
import { createServer } from "../src/server-instance.js";

it("derives deduped trigger selectors and actions from CSS rules with caps", () => {
  const out = extractInteractionCandidates([".card:hover .title", ".card:hover::before", "button:focus-visible", ".btn:active", "a:hover", "a:hover"]);
  expect(out).toEqual(expect.arrayContaining([
    { triggerSelector: ".card", actions: ["hover"] },
    { triggerSelector: "button", actions: ["focus-visible"] },
    { triggerSelector: ".btn", actions: ["active"] },
  ]));
  expect(out.filter((c) => c.triggerSelector === "a")).toHaveLength(1);
  expect(extractInteractionCandidates(Array.from({ length: 200 }, (_, i) => `.x${i}:hover`)).length).toBeLessThanOrEqual(24);
  const secret = extractInteractionCandidates(['[href="https://u:p@x.test/a?token=secret"]:hover']);
  expect(JSON.stringify(secret)).not.toMatch(/u:p@|token=secret/);
});

describe("extractInteractionCandidates edge handling", () => {
  it("maps :focus to focus-visible, handles quoted attributes/combinators and merges actions", () => {
    const out = extractInteractionCandidates([
      'input[data-x="a,b"]:focus, .panel > .row:hover::after',
      ".btn:hover.primary",
      ".btn:active",
    ]);
    expect(out).toEqual(expect.arrayContaining([
      { triggerSelector: 'input[data-x="a,b"]', actions: ["focus-visible"] },
      { triggerSelector: ".panel > .row", actions: ["hover"] },
      { triggerSelector: ".btn.primary", actions: ["hover"] },
      { triggerSelector: ".btn", actions: ["active"] },
    ]));
  });

  it("unions combined pseudo-classes and keeps attribute-query redaction syntactically complete", () => {
    const out = extractInteractionCandidates([
      ".a:hover:focus-visible, .b:active:hover",
      '[title="x?token=secret"]:hover',
    ]);
    expect(out).toEqual(expect.arrayContaining([
      { triggerSelector: ".a", actions: ["hover", "focus-visible"] },
      { triggerSelector: ".b", actions: ["active", "hover"] },
    ]));
    const secret = out.find((c) => c.triggerSelector.startsWith("[title="));
    expect(secret?.triggerSelector).toBe('[title="x"]');
    expect(secret?.actions).toEqual(["hover"]);
    expect(JSON.stringify(out)).not.toMatch(/token=secret/);
  });

  it("does not silently ignore rules past 800 entries", () => {
    const rules = Array.from({ length: 850 }, (_, i) => (i < 820 ? ".a:hover" : `.late${i}:hover`));
    const out = extractInteractionCandidates(rules);
    expect(out.some((c) => c.triggerSelector === ".late820")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(24);
  });

  it("drops selectors whose attribute values scrub secrets or protocol-relative userinfo", () => {
    const longUser = "u".repeat(260);
    const out = extractInteractionCandidates([
      '.card:hover',
      'button:focus-visible',
      '[data-token="SECRET_TOKEN_VALUE"]:hover',
      '[aria-label="Bearer SECRET_BEARER_VALUE"]:hover',
      `[href="//${longUser}:secret@host.test/x"]:hover`,
      '[title="x?token=secret"]:hover',
    ]);
    expect(out).toEqual(
      expect.arrayContaining([
        { triggerSelector: ".card", actions: ["hover"] },
        { triggerSelector: "button", actions: ["focus-visible"] },
        { triggerSelector: '[title="x"]', actions: ["hover"] },
      ]),
    );
    expect(out.some((c) => c.triggerSelector.includes("data-token"))).toBe(false);
    expect(out.some((c) => c.triggerSelector.includes("aria-label"))).toBe(false);
    expect(out.some((c) => c.triggerSelector.includes("href"))).toBe(false);
    const blob = JSON.stringify(out);
    for (const secret of ["SECRET_TOKEN_VALUE", "SECRET_BEARER_VALUE", "secret@", "uuuuuuuu", longUser]) {
      expect(blob).not.toContain(secret);
    }
  });

  it("drops selectors whose attribute values carry WHATWG backslash URL credentials", () => {
    const out = extractInteractionCandidates([
      ".card:hover",
      '[data-src="\\\\user:pass@host/x?token=SECRET"]:hover',
      `[data-src="\\\\${"u".repeat(260)}:secret@host.test/x"]:hover`,
      '[data-src="https:\\\\user:pass@host/y?token=SECRET"]:hover',
    ]);
    expect(out).toEqual([{ triggerSelector: ".card", actions: ["hover"] }]);
    const blob = JSON.stringify(out);
    for (const secret of ["user:pass", "SECRET", "token=", "secret@", "uuuuuuuu"]) {
      expect(blob, secret).not.toContain(secret);
    }
  });

  it("leaks no mixed-slash or slashless-authority URL credentials from candidate selectors", () => {
    const mixed1 = String.raw`\/user:pass@host.test/x?token=SECRET`;
    const mixed2 = String.raw`/\user:pass@host.test/y?token=SECRET`;
    const out = extractInteractionCandidates([
      ".card:hover",
      `[data-src="${mixed1}"]:hover`,
      `[data-src="${mixed2}"]:hover`,
      '[data-src="http:user:pass@host.test/z?token=SECRET"]:hover',
      '[data-src="https:user:pass@host.test/z?token=SECRET"]:hover',
      '[data-src="ftp:user:pass@host.test/z?token=SECRET"]:hover',
      '[data-src="wss:user:pass@host.test/z?token=SECRET"]:hover',
    ]);
    expect(out.some((c) => c.triggerSelector === ".card")).toBe(true);
    const blob = JSON.stringify(out);
    expect(blob).not.toMatch(/user:pass|SECRET|token=/);
  });

  it("redacts mixed-slash, slashless authority and nested containers in page snapshots", () => {
    const g = globalThis as any;
    const saved = { document: g.document };
    try {
      const long1 = "Z".repeat(120) + "DOC_TAIL";
      const target = {
        nodeType: 1,
        tagName: "BUTTON",
        parentElement: null,
        previousElementSibling: null,
        nextElementSibling: null,
      };
      g.document = {
        documentElement: {
          getAnimations: () => [
            {
              animationName: 'url("http:user:pass@host.test/a?token=SECRET")',
              effect: {
                target,
                pseudoElement: null,
                getTiming: () => ({
                  duration: 100,
                  iterations: 1,
                  easing: `${String.raw`\/user:pass@host.test/e?token=SECRET`} http:user:pass@host.test/f?token=SECRET {"token":${"[".repeat(10)}"ANIM_DEEP_SECRET"${"]".repeat(10)}}`,
                }),
                getKeyframes: () => [{ opacity: "1" }],
              },
            },
          ],
          getAttribute: (name: string) =>
            name === "style"
              ? `background:url("http:user:pass@host.test/s?token=SECRET"); color:{"token":${"[".repeat(10)}"${long1}"${"]".repeat(10)}}; border:{"password":[{"a":"}]MICRO_MIX_ONE","b":['[}MICRO_MIX_TWO']}]}; outline:{"token":${"[".repeat(600)}"MICRO_UNBALANCED"`
              : null,
        },
        body: {
          getAttribute: (name: string) =>
            name === "class" ? String.raw`/\user:pass@host.test/c?token=SECRET` : null,
        },
      };
      const animations = MICRO_ANIMATION_SNAPSHOT_SNIPPET();
      const animBlob = JSON.stringify(animations);
      expect(animBlob).not.toMatch(/user:pass|SECRET|token=|ANIM_DEEP/);
      expect(animBlob).toContain("host.test/a");
      expect(animBlob).toContain("host.test/e");
      expect(animBlob).toContain("host.test/f");

      const docState = MICRO_DOC_STATE_SNIPPET();
      const docBlob = JSON.stringify(docState);
      expect(docBlob).not.toMatch(
        /user:pass|SECRET|token=|DOC_TAIL|ZZZZZZZZZZ|MICRO_MIX_|MICRO_UNBALANCED/,
      );
      expect(docBlob).toContain("[redacted]");
      expect(docBlob).toContain("host.test/s");
      expect(docBlob).toContain("background:url(");
      expect(docBlob).not.toContain("background:)");
    } finally {
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
    }
  });

  it("drops unbalanced or partial selectors instead of truncating them", () => {
    const out = extractInteractionCandidates([
      '[data-x="a":hover',
      '.valid:hover',
      `[title="${"z".repeat(240)}"]:hover`,
    ]);
    expect(out.find((c) => c.triggerSelector === ".valid")?.actions).toEqual(["hover"]);
    expect(out.some((c) => c.triggerSelector.startsWith('[data-x'))).toBe(false);
    expect(out.some((c) => c.triggerSelector.includes("zzzzzzzz"))).toBe(false);
    expect(JSON.stringify(out)).not.toContain("zzzzzzzz");
  });
});

describe("capture error safety", () => {
  it("classifies page failures without leaking raw error text", async () => {
    const fakePage = {
      addInitScript: async () => {},
      evaluate: () => new Promise(() => {}),
      goto: async () => {},
      waitForTimeout: async () => {},
      locator: () => ({}),
      mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
    };
    const { captureMicroInteractions } = await import("../src/micro-interactions.js");
    const out = await captureMicroInteractions("https://example.com/page", {
      timeoutMs: 90,
      loader: async () => ({
        chromium: {
          launch: async () => ({
            newPage: async () => fakePage,
            close: async () => {},
          }),
        },
      }),
    });
    expect(out.interactions).toEqual([]);
    expect(out.gaps).toContain("interaction-unreachable");
    expect(out.limitations.join(" ")).toContain("timeout");
    expect(JSON.stringify(out)).not.toMatch(/SECRET|CUSTOMER|data-token/);
  });

  it("retains the cleanup-timeout limitation when page and browser disposal hang", async () => {
    const fakePage = {
      addInitScript: async () => {},
      evaluate: () => new Promise(() => {}),
      goto: async () => {},
      waitForTimeout: async () => {},
      locator: () => ({}),
      mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
      close: () => new Promise(() => {}),
    };
    const { captureMicroInteractions } = await import("../src/micro-interactions.js");
    const started = Date.now();
    const out = await captureMicroInteractions("https://example.com/page", {
      timeoutMs: 60,
      loader: async () => ({
        chromium: {
          launch: async () => ({
            newPage: async () => fakePage,
            close: () => new Promise(() => {}),
          }),
        },
      }),
    });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(out.truncated).toBe(true);
    expect(out.limitations.join(" ")).toContain("cleanup timed out");
  }, 12_000);
});

const hoverBody = (): HoverCensus => ({
  url: "https://example.com/page",
  capturedAt: 0,
  hoverRuleCount: 1,
  candidates: 1,
  samples: [],
  reducedMotion: false,
});

const interaction = (): MotionInteraction => ({
  id: "ix-1",
  triggerSelector: ".card",
  action: "hover",
  targetSelector: ".card",
  states: [{ name: "rest", styles: {}, attrs: {}, timestampMs: 0 }],
  channels: [],
  timing: {
    durationMs: 300,
    delayMs: null,
    staggerMs: null,
    iterations: null,
    direction: null,
    fill: null,
    easing: { raw: "ease-out", normalized: "ease-out", source: "exact", fitError: 0 },
  },
  reverse: true,
  provenance: "runtime-api",
  confidence: 0.9,
  gaps: [],
});

const ctxWith = (deps: HandlerContext["deps"]): HandlerContext =>
  ({ deps } as unknown as HandlerContext);

const bodyOf = (res: { content: unknown[] }): any =>
  JSON.parse((res.content[0] as { text: string }).text);

describe("reverseTiming normalizer", () => {
  const base = (extra: Record<string, unknown>) => ({
    version: 1,
    interactions: [
      {
        id: "ix-1",
        triggerSelector: ".card",
        action: "hover",
        targetSelector: ".card",
        states: [],
        channels: [],
        timing: { durationMs: 300, easing: { raw: "ease-out" } },
        reverse: true,
        provenance: "runtime-api",
        confidence: 0.9,
        gaps: [],
        ...extra,
      },
    ],
  });

  it("preserves optional reverseTiming normalized and omits it when absent", () => {
    const withReverse = normalizeMotionEvidence(
      base({ reverseTiming: { durationMs: 250, delayMs: 40, easing: { raw: "ease-in", source: "exact" } } }),
    ).graph.interactions[0];
    expect(withReverse?.reverseTiming?.durationMs).toBe(250);
    expect(withReverse?.reverseTiming?.delayMs).toBe(40);
    expect(withReverse?.reverseTiming?.easing.raw).toBe("ease-in");
    expect(withReverse?.reverseTiming?.easing.source).toBe("exact");

    const legacy = normalizeMotionEvidence(base({})).graph.interactions[0];
    expect(legacy?.reverseTiming).toBeUndefined();
  });
});

describe("analyze_hover_census interactions wiring", () => {
  it("keeps legacy calls unchanged and never invokes microInteractionsFn", async () => {
    let called = 0;
    const h = analyze_hover_census(
      ctxWith({
        hoverCensusFn: async () => hoverBody(),
        microInteractionsFn: async () => {
          called++;
          return { interactions: [interaction()], gaps: [], truncated: false, limitations: [] };
        },
      } as any),
      { url: "https://example.com/page" },
    );
    const res = await h;
    expect(res.isError).toBeUndefined();
    expect(called).toBe(0);
    const body = bodyOf(res);
    expect(body.interactions).toBeUndefined();
    expect(body.interactionGaps).toBeUndefined();
    expect(body.samples).toEqual([]);
  });

  it("forwards options only when interactions=true and attaches additive fields", async () => {
    const seen: unknown[] = [];
    const h = analyze_hover_census(
      ctxWith({
        hoverCensusFn: async () => hoverBody(),
        microInteractionsFn: async (_url, opts) => {
          seen.push(opts);
          return {
            interactions: [interaction()],
            gaps: ["unmeasured-easing"],
            truncated: true,
            limitations: ["note"],
          };
        },
      } as any),
      {
        url: "https://example.com/page",
        interactions: true,
        actions: ["hover", "click"],
        viewport: "desktop",
        reducedMotion: true,
        waitStrategy: "load",
      },
    );
    const res = await h;
    expect(res.isError).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      actions: ["hover", "click"],
      viewport: "desktop",
      reducedMotion: true,
      waitStrategy: "load",
    });
    const body = bodyOf(res);
    expect(body.interactions).toHaveLength(1);
    expect(body.interactionGaps).toEqual(["unmeasured-easing"]);
    expect(body.interactionTruncated).toBe(true);
    expect(body.interactionLimitations).toEqual(["note"]);
  });

  it("drops interaction arrays in compact mode with a note", async () => {
    const h = analyze_hover_census(
      ctxWith({
        hoverCensusFn: async () => hoverBody(),
        microInteractionsFn: async () => ({
          interactions: [interaction()],
          gaps: ["budget-truncated"],
          truncated: true,
          limitations: ["capped"],
        }),
      } as any),
      { url: "https://example.com/page", interactions: true, compact: true },
    );
    const res = await h;
    const body = bodyOf(res);
    expect(body.interactions).toBeUndefined();
    expect(body.interactionGaps).toBeUndefined();
    expect(body.interactionTruncated).toBeUndefined();
    expect(body.interactionLimitations).toBeUndefined();
    expect(body.interactionNote).toContain("compact");
  });

  it("classifies a throwing microInteractionsFn without echoing raw error text", async () => {
    const h = analyze_hover_census(
      ctxWith({
        hoverCensusFn: async () => hoverBody(),
        microInteractionsFn: async () => {
          throw new Error('locator resolved to <button data-token="SECRET_ATTR_VALUE">CUSTOMER_SECRET_TEXT</button>');
        },
      } as any),
      { url: "https://example.com/page", interactions: true },
    );
    const res = await h;
    const body = bodyOf(res);
    expect(body.interactions).toEqual([]);
    expect(body.interactionGaps).toEqual(["interaction-unreachable"]);
    expect(body.interactionLimitations).toEqual(["micro interaction capture failed"]);
    expect(JSON.stringify(res)).not.toMatch(/SECRET|CUSTOMER|data-token/);
  });

  it("advertises the interactions option and action enum in the tool schema", () => {
    const savedProfile = process.env.AWWWARDS_MCP_PROFILE;
    process.env.AWWWARDS_MCP_PROFILE = "full";
    let server: ReturnType<typeof createServer>;
    try {
      server = createServer({ handlers: {} as any, version: "0.0.0-test" });
    } finally {
      if (savedProfile !== undefined) process.env.AWWWARDS_MCP_PROFILE = savedProfile;
    }
    const schema = (server as any).toolInputSchemaJson("analyze_hover_census");
    expect(schema.properties.interactions?.default).toBe(false);
    expect(schema.required ?? []).not.toContain("interactions");
    expect(schema.properties.interactions?.description).toContain("micro-interaction");
    expect(schema.properties.actions?.description).toContain("pointer-path");
    expect(schema.properties.actions?.items?.enum).toEqual([
      "hover",
      "focus-visible",
      "active",
      "press",
      "click",
      "toggle",
      "pointer-path",
    ]);
    expect(schema.required ?? []).not.toContain("actions");
    const tool = (server as any)._registeredTools.analyze_hover_census;
    expect(tool.description).toMatch(/not read-only|real Playwright click/);
    expect(tool.annotations.readOnlyHint).toBe(false);
    expect(schema.properties.interactions?.description).toContain("real hover/focus/click/toggle");
  });
});
