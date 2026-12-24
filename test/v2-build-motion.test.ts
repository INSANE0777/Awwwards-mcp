import { describe, expect, it, vi } from "vitest";
import type { ToolResponse } from "../src/server.js";
import { build_motion_manifest } from "../src/server/handlers/build.js";
import { buildMotionEvidenceGraph } from "../src/motion-graph.js";
import {
  buildMotionInputSchema,
  buildMotionRequestSchema,
  registerBuildMotion,
  runBuildMotion,
} from "../src/v2/build-motion.js";
import { scrollRaw } from "./fixtures/motion-graph-fixture.js";

const okResponse: ToolResponse = { content: [{ type: "text", text: "ok" }] };

function fakeHandlers() {
  return {
    build_pose_stub: vi.fn().mockResolvedValue(okResponse),
    build_gsap_stub: vi.fn().mockResolvedValue(okResponse),
    build_motion_manifest: vi.fn().mockResolvedValue(okResponse),
  };
}

describe("buildMotionRequestSchema", () => {
  it("parses each valid branch", () => {
    expect(
      buildMotionRequestSchema.parse({ kind: "pose_stub", poseGrid: { id: "pose-grid-v1" } }),
    ).toEqual({ kind: "pose_stub", poseGrid: { id: "pose-grid-v1" } });

    expect(
      buildMotionRequestSchema.parse({
        kind: "pose_stub",
        poseGrid: {},
        scrollCensus: { anims: [] },
      }),
    ).toEqual({ kind: "pose_stub", poseGrid: {}, scrollCensus: { anims: [] } });

    expect(
      buildMotionRequestSchema.parse({ kind: "gsap_stub", scrollCensus: { anims: [] } }),
    ).toEqual({ kind: "gsap_stub", scrollCensus: { anims: [] } });

    expect(
      buildMotionRequestSchema.parse({
        kind: "gsap_stub",
        scrollCensus: {},
        poseGrid: { id: "pose-grid-v1" },
      }),
    ).toEqual({ kind: "gsap_stub", scrollCensus: {}, poseGrid: { id: "pose-grid-v1" } });

    expect(
      buildMotionRequestSchema.parse({
        kind: "manifest",
        bands: { bands: [] },
        scrollCensus: { anims: [], gsapTriggers: [] },
        sections: [{ label: "Hero", selector: "#hero" }, { label: "Work" }],
      }),
    ).toEqual({
      kind: "manifest",
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [] },
      sections: [{ label: "Hero", selector: "#hero" }, { label: "Work" }],
    });

    expect(
      buildMotionRequestSchema.parse({
        kind: "manifest",
        bands: { bands: [] },
        scrollCensus: { anims: [], gsapTriggers: [], evidence: { version: 1, tracks: [] } },
        evidence: { version: 1, triggers: [] },
      }),
    ).toEqual({
      kind: "manifest",
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [], evidence: { version: 1, tracks: [] } },
      evidence: { version: 1, triggers: [] },
    });
  });

  it("rejects cross-branch fields on otherwise-valid branches", () => {
    const pose = buildMotionRequestSchema.safeParse({
      kind: "pose_stub",
      poseGrid: {},
      bands: {},
    });
    expect(pose.success).toBe(false);
    if (!pose.success) {
      expect(pose.error.issues.some((issue) => issue.code === "unrecognized_keys")).toBe(true);
    }

    const manifest = buildMotionRequestSchema.safeParse({
      kind: "manifest",
      bands: {},
      scrollCensus: {},
      poseGrid: {},
    });
    expect(manifest.success).toBe(false);
    if (!manifest.success) {
      expect(manifest.error.issues.some((issue) => issue.code === "unrecognized_keys")).toBe(true);
    }

    const evidenceOffManifest = [
      { kind: "pose_stub", poseGrid: {}, evidence: {} },
      { kind: "gsap_stub", scrollCensus: {}, evidence: {} },
      {
        kind: "scene_stub",
        evidencePath: "/path/to/evidence.json",
        evidence: {},
      },
    ];
    for (const input of evidenceOffManifest) {
      const parsed = buildMotionRequestSchema.safeParse(input);
      expect(parsed.success, JSON.stringify(input)).toBe(false);
      if (!parsed.success) {
        expect(
          parsed.error.issues.some((issue) => issue.code === "unrecognized_keys"),
          JSON.stringify(input),
        ).toBe(true);
      }
    }
  });

  it("rejects an unknown field", () => {
    expect(
      buildMotionRequestSchema.safeParse({
        kind: "gsap_stub",
        scrollCensus: {},
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("rejects a missing required field", () => {
    expect(buildMotionRequestSchema.safeParse({ kind: "pose_stub" }).success).toBe(false);
    expect(buildMotionRequestSchema.safeParse({ kind: "gsap_stub" }).success).toBe(false);
    expect(buildMotionRequestSchema.safeParse({ kind: "manifest", bands: {} }).success).toBe(false);
  });

  it("rejects an array of operations, a missing request and an extra top-level key", () => {
    expect(
      buildMotionInputSchema.safeParse({
        request: [
          { kind: "pose_stub", poseGrid: {} },
          { kind: "gsap_stub", scrollCensus: {} },
        ],
      }).success,
    ).toBe(false);
    expect(buildMotionInputSchema.safeParse({}).success).toBe(false);
    expect(
      buildMotionInputSchema.safeParse({
        request: { kind: "gsap_stub", scrollCensus: {} },
        extra: true,
      }).success,
    ).toBe(false);
  });
});

describe("runBuildMotion", () => {
  it("dispatches pose_stub to only its handler and omits undefined optionals", async () => {
    const handlers = fakeHandlers();
    const request = buildMotionRequestSchema.parse({ kind: "pose_stub", poseGrid: { a: 1 } });

    const result = await runBuildMotion(handlers as any, request);

    expect(handlers.build_pose_stub).toHaveBeenCalledTimes(1);
    expect(handlers.build_pose_stub).toHaveBeenCalledWith({ poseGrid: { a: 1 } });
    expect(handlers.build_gsap_stub).not.toHaveBeenCalled();
    expect(handlers.build_motion_manifest).not.toHaveBeenCalled();
    expect(result).toBe(okResponse);
  });

  it("passes pose_stub scrollCensus when present", async () => {
    const handlers = fakeHandlers();
    const request = buildMotionRequestSchema.parse({
      kind: "pose_stub",
      poseGrid: { a: 1 },
      scrollCensus: { anims: [] },
    });

    await runBuildMotion(handlers as any, request);

    expect(handlers.build_pose_stub).toHaveBeenCalledWith({
      poseGrid: { a: 1 },
      scrollCensus: { anims: [] },
    });
  });

  it("dispatches gsap_stub to only its handler and omits undefined poseGrid", async () => {
    const handlers = fakeHandlers();
    const request = buildMotionRequestSchema.parse({
      kind: "gsap_stub",
      scrollCensus: { anims: [] },
    });

    const result = await runBuildMotion(handlers as any, request);

    expect(handlers.build_gsap_stub).toHaveBeenCalledTimes(1);
    expect(handlers.build_gsap_stub).toHaveBeenCalledWith({ scrollCensus: { anims: [] } });
    expect(handlers.build_pose_stub).not.toHaveBeenCalled();
    expect(handlers.build_motion_manifest).not.toHaveBeenCalled();
    expect(result).toBe(okResponse);
  });

  it("passes gsap_stub poseGrid when present", async () => {
    const handlers = fakeHandlers();
    const request = buildMotionRequestSchema.parse({
      kind: "gsap_stub",
      scrollCensus: {},
      poseGrid: { id: "pose-grid-v1" },
    });

    await runBuildMotion(handlers as any, request);

    expect(handlers.build_gsap_stub).toHaveBeenCalledWith({
      scrollCensus: {},
      poseGrid: { id: "pose-grid-v1" },
    });
  });

  it("dispatches manifest to only its handler and omits undefined sections", async () => {
    const handlers = fakeHandlers();
    const request = buildMotionRequestSchema.parse({
      kind: "manifest",
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [] },
    });

    const result = await runBuildMotion(handlers as any, request);

    expect(handlers.build_motion_manifest).toHaveBeenCalledTimes(1);
    expect(handlers.build_motion_manifest).toHaveBeenCalledWith({
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [] },
    });
    expect(handlers.build_pose_stub).not.toHaveBeenCalled();
    expect(handlers.build_gsap_stub).not.toHaveBeenCalled();
    expect(result).toBe(okResponse);
  });

  it("passes manifest sections when present", async () => {
    const handlers = fakeHandlers();
    const request = buildMotionRequestSchema.parse({
      kind: "manifest",
      bands: { bands: [] },
      scrollCensus: {},
      sections: [{ label: "Hero", selector: "#hero" }],
    });

    await runBuildMotion(handlers as any, request);

    expect(handlers.build_motion_manifest).toHaveBeenCalledWith({
      bands: { bands: [] },
      scrollCensus: {},
      sections: [{ label: "Hero", selector: "#hero" }],
    });
  });

  it("forwards top-level manifest evidence and passes scrollCensus.evidence through", async () => {
    const handlers = fakeHandlers();
    const evidence = { version: 1, triggers: [] };
    const censusEvidence = { version: 1, tracks: [] };
    const withTopLevel = buildMotionRequestSchema.parse({
      kind: "manifest",
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [], evidence: censusEvidence },
      evidence,
    });
    await runBuildMotion(handlers as any, withTopLevel);
    expect(handlers.build_motion_manifest).toHaveBeenCalledWith({
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [], evidence: censusEvidence },
      evidence,
    });

    const censusOnly = buildMotionRequestSchema.parse({
      kind: "manifest",
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [], evidence: censusEvidence },
    });
    await runBuildMotion(handlers as any, censusOnly);
    expect(handlers.build_motion_manifest).toHaveBeenLastCalledWith({
      bands: { bands: [] },
      scrollCensus: { anims: [], gsapTriggers: [], evidence: censusEvidence },
    });
    expect(handlers.build_motion_manifest.mock.calls[1]?.[0]).not.toHaveProperty("evidence");
  });

  it("normalizes top-level evidence and scrollCensus.evidence through the real manifest handler", async () => {
    const graph = buildMotionEvidenceGraph({
      scroll: scrollRaw(),
      variants: [
        {
          kind: "reducedMotion",
          value: "reduce",
          motion: "none",
          trackCount: 0,
          triggerCount: 0,
          interactionCount: 0,
          gaps: [],
        },
      ],
    }).graph;
    const bands = {
      url: "https://example.test",
      title: "x",
      totalHeight: 2000,
      bands: [
        {
          index: 0,
          tag: "section",
          label: "#hero",
          background: "",
          offsetTop: 0,
          height: 1000,
          textStart: "",
        },
      ],
    };
    const census = { anims: [], gsapTriggers: [], scrubCurves: [] };
    const handlers = {
      ...fakeHandlers(),
      build_motion_manifest: (args: any) => build_motion_manifest({} as any, args),
    };
    const parsedResults: any[] = [];
    for (const input of [
      { bands, scrollCensus: census, evidence: graph },
      { bands, scrollCensus: { ...census, evidence: graph } },
    ]) {
      const request = buildMotionRequestSchema.parse({ kind: "manifest", ...input });
      const response = await runBuildMotion(handlers as any, request);
      expect(response.isError).toBeUndefined();
      const parsed = JSON.parse((response.content[0] as any).text);
      expect(parsed.error).toBeUndefined();
      expect(parsed.manifest.evidence).toBeTruthy();
      expect(parsed.manifest.variants).toHaveLength(1);
      const triggers = [
        ...parsed.manifest.pageTriggers,
        ...parsed.manifest.sections.flatMap((section: any) => section.triggers),
      ];
      const trigger = triggers.find((row: any) => row.selector.includes("div:nth-of-type(1)"));
      expect(trigger).toMatchObject({
        start: 100,
        end: 900,
        scrub: true,
        pin: false,
        motionKind: "scrub",
        scrollMode: "document",
      });
      expect(trigger.channels?.length).toBe(1);
      expect(trigger.keyframes?.length).toBeGreaterThan(0);
      expect(trigger.snap?.points).toEqual([0, 0.5, 1]);
      expect(trigger.easeEvidence).toBeDefined();
      expect(trigger.provenance).toBe("gsap-registry");
      expect(trigger.confidence).toBeTypeOf("number");
      expect(Array.isArray(trigger.gaps)).toBe(true);
      expect(parsed.warnings.join(" ")).not.toContain("no anims or gsapTriggers");
      parsedResults.push(parsed);
    }
    expect(parsedResults[0].manifest.evidence).toEqual(parsedResults[1].manifest.evidence);
    expect(parsedResults[0].manifest.variants).toEqual(parsedResults[1].manifest.variants);
  });
});

describe("registerBuildMotion", () => {
  it("registers build_motion with read-only annotations and dispatches through the callback", async () => {
    const ctx = { handlers: fakeHandlers(), tool: vi.fn(), registerTool: vi.fn() } as any;

    registerBuildMotion(ctx);

    expect(ctx.tool).toHaveBeenCalledTimes(1);
    const [name, description, schema, annotations, callback] = ctx.tool.mock.calls[0];

    expect(name).toBe("build_motion");
    expect(description).toContain("exactly one");
    expect(description).toContain("offline");
    expect(description).toContain("build_project");
    expect(description).toContain("evidence");
    expect(description).toContain("scrollCensus.evidence");
    expect(description).toContain("manifest.evidence");
    expect(description).toContain("legacy output without evidence is unchanged");
    expect(schema).toBe(buildMotionInputSchema);
    expect(typeof schema.safeParse).toBe("function");
    expect(annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(typeof callback).toBe("function");
    expect(schema.safeParse({ request: { kind: "gsap_stub", scrollCensus: {} } }).success).toBe(
      true,
    );
    expect(
      schema.safeParse({ request: { kind: "pose_stub", poseGrid: {}, bands: {} } }).success,
    ).toBe(false);

    const result = await callback({ request: { kind: "gsap_stub", scrollCensus: { anims: [] } } });
    expect(ctx.handlers.build_gsap_stub).toHaveBeenCalledWith({ scrollCensus: { anims: [] } });
    expect(result).toBe(okResponse);
  });
});
