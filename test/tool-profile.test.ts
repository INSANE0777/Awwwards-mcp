import { describe, expect, it, vi } from "vitest";
import {
  CORE_TOOL_NAMES,
  DEFAULT_MAX_RESPONSE_BYTES,
  isCoreTool,
  registerGuarded,
  resolveToolProfile,
} from "../src/tool-profile.js";
import { registerAllTools } from "../src/tools/index.js";
import { v2ToolNames } from "../src/v2/register.js";

type Registration = { name: string; handler?: (...args: any[]) => any };

// v2 registerTool shape: (name, { description, inputSchema, annotations }, handler).
function v2Args(name: string, handler: (...args: any[]) => any): any[] {
  return [name, { description: "d", inputSchema: {}, annotations: {} }, handler];
}

function fakeServer() {
  const regs: Registration[] = [];
  const record = (args: any[]) => {
    const handler = args[args.length - 1];
    regs.push({ name: String(args[0]), handler: typeof handler === "function" ? handler : undefined });
  };
  return { server: { tool: (...args: any[]) => record(args), registerTool: (...args: any[]) => record(args) }, regs };
}

// cli.ts connects to stdio on import, so the registration contract is checked
// against the tool modules directly: registerAllTools on a fake server.
function cliToolNames(atlas = false): string[] {
  const { server, regs } = fakeServer();
  registerAllTools({
    handlers: {} as any,
    tool: server.tool as any,
    registerTool: server.registerTool as any,
  }, { atlas });
  return regs.map((r) => r.name);
}

describe("tool profile", () => {
  it("resolves v2 as default and full/legacy and core as explicit legacy profiles", () => {
    expect(resolveToolProfile({})).toBe("v2");
    expect(resolveToolProfile({ AWWWARDS_MCP_PROFILE: "v2" })).toBe("v2");
    expect(resolveToolProfile({ AWWWARDS_MCP_PROFILE: "full" })).toBe("full");
    expect(resolveToolProfile({ AWWWARDS_MCP_PROFILE: "legacy" })).toBe("full");
    expect(resolveToolProfile({ AWWWARDS_MCP_PROFILE: "core" })).toBe("core");
    expect(resolveToolProfile({ AWARDS_MCP_PROFILE: "legacy" })).toBe("full");
    expect(
      resolveToolProfile({ AWARDS_MCP_PROFILE: "legacy", AWWWARDS_MCP_PROFILE: "v2" }),
    ).toBe("v2");
  });

  it("core profile registers only the 14 core tools and skips the rest", () => {
    const { server, regs } = fakeServer();
    const env = { AWWWARDS_MCP_PROFILE: "core" };
    const handler = async () => ({ content: [] });
    for (const name of CORE_TOOL_NAMES) {
      registerGuarded(server as any, "registerTool", v2Args(name, handler), env);
    }
    registerGuarded(server as any, "registerTool", v2Args("compare_sites", handler), env);
    registerGuarded(server as any, "registerTool", v2Args("verify_flow", handler), env);

    expect(regs.map((r) => r.name)).toEqual([...CORE_TOOL_NAMES]);
    expect(isCoreTool("search_sites", env)).toBe(true);
    expect(isCoreTool("compare_sites", env)).toBe(false);
    expect(isCoreTool("compare_sites", {})).toBe(true); // guard only filters core
    expect(isCoreTool("compare_sites", { AWWWARDS_MCP_PROFILE: "full" })).toBe(true);
    expect(isCoreTool("compare_sites", { AWWWARDS_MCP_PROFILE: "legacy" })).toBe(true);
    // One-release legacy fallback; the canonical name wins when both are set.
    expect(isCoreTool("compare_sites", { AWARDS_MCP_PROFILE: "core" })).toBe(false);
    expect(
      isCoreTool("search_sites", { AWARDS_MCP_PROFILE: "full", AWWWARDS_MCP_PROFILE: "core" }),
    ).toBe(true);
  });

  it("full profile (default) registers all 45 tools, unchanged", () => {
    const names = cliToolNames();
    expect(names).toHaveLength(45);
    expect(new Set(names).size).toBe(45);

    const { server, regs } = fakeServer();
    for (const name of names) {
      registerGuarded(server as any, "registerTool", v2Args(name, async () => ({ content: [] })), {});
    }
    expect(regs.map((r) => r.name)).toEqual(names);
  });

  it("core names are a subset of actual cli registrations (no typos)", () => {
    const names = cliToolNames();
    expect(CORE_TOOL_NAMES).toHaveLength(14);
    expect(new Set(CORE_TOOL_NAMES).size).toBe(14);
    for (const name of CORE_TOOL_NAMES) expect(names).toContain(name);
    // Category discovery is core: the annual tools are unusable without it.
    expect(CORE_TOOL_NAMES).toContain("get_annual_categories");
    expect(names).toContain("get_annual_categories");
  });

  it("truncates over-budget payloads, keeps isError and drops structuredContent", async () => {
    const { server, regs } = fakeServer();
    const payload = {
      isError: true,
      structuredContent: { keep: true },
      content: [
        { type: "text", text: "abcd" },
        { type: "image", data: "0123456789", mimeType: "image/png" },
      ],
    };
    registerGuarded(
      server as any,
      "registerTool",
      v2Args("big_tool", async () => payload),
      { AWWWARDS_MCP_MAX_RESPONSE_BYTES: "10" },
    );
    const result = await regs[0].handler!();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          truncated: true,
          tool: "big_tool",
          bytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
          limit: 10,
          note: "Response exceeded AWWWARDS_MCP_MAX_RESPONSE_BYTES; narrow the request or raise the limit.",
        }),
      },
    ]);
  });

  it("counts structuredContent in the budget and drops it when truncating", async () => {
    const { server, regs } = fakeServer();
    const payload = {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { blob: "x".repeat(500) },
    };
    registerGuarded(
      server as any,
      "registerTool",
      v2Args("structured_tool", async () => payload),
      { AWWWARDS_MCP_MAX_RESPONSE_BYTES: "100" },
    );
    const result = await regs[0].handler!();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      truncated: true,
      tool: "structured_tool",
      bytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
      limit: 100,
    });
  });

  it("returns a bounded truncation result without arbitrary payload fields", async () => {
    const { server, regs } = fakeServer();
    const payload = {
      content: [{ type: "text", text: "x".repeat(200) }],
      _meta: { blob: "y".repeat(5_000) },
    };
    registerGuarded(
      server as any,
      "registerTool",
      v2Args("meta_tool", async () => payload),
      { AWWWARDS_MCP_MAX_RESPONSE_BYTES: "1000" },
    );
    const result = await regs[0].handler!();
    expect(result._meta).toBeUndefined();
    expect(Object.keys(result).sort()).toEqual(["content", "isError"]);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(1000);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      truncated: true,
      bytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
    });
  });

  it("marks an unstructured successful overflow as an error with no evidence", async () => {
    for (const isError of [undefined, false]) {
      const payload: Record<string, unknown> = {
        content: [
          { type: "text", text: `text-evidence-${String(isError)} ` + "x".repeat(1200) },
          { type: "image", data: "image-evidence", mimeType: "image/png" },
        ],
      };
      if (isError === false) payload.isError = false;

      const { server, regs } = fakeServer();
      registerGuarded(
        server as any,
        "registerTool",
        v2Args("text_tool", async () => payload),
        { AWWWARDS_MCP_MAX_RESPONSE_BYTES: "1000" },
      );
      const result = await regs[0].handler!();

      expect(result.isError).toBe(true);
      expect(Object.keys(result).sort()).toEqual(["content", "isError"]);
      expect(result.content).toHaveLength(1);
      expect(result.content[0].type).toBe("text");
      expect(JSON.parse(result.content[0].text)).toEqual({
        truncated: true,
        tool: "text_tool",
        bytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
        limit: 1000,
        note: "Response exceeded AWWWARDS_MCP_MAX_RESPONSE_BYTES; narrow the request or raise the limit.",
      });
      expect(result.content[0].text).not.toContain("text-evidence");
      expect(result.content[0].text).not.toContain("image-evidence");
    }
  });

  it("counts UTF-8 bytes rather than characters when measuring overflow", async () => {
    const payload = { content: [{ type: "text", text: "é".repeat(60) }] };
    const chars = JSON.stringify(payload).length;
    const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    expect(chars).toBeLessThan(100);
    expect(bytes).toBeGreaterThan(100);

    const { server, regs } = fakeServer();
    registerGuarded(
      server as any,
      "registerTool",
      v2Args("utf8_tool", async () => payload),
      { AWWWARDS_MCP_MAX_RESPONSE_BYTES: "100" },
    );
    const result = await regs[0].handler!();

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ truncated: true, tool: "utf8_tool", bytes, limit: 100 });
  });

  it("passes an exact-limit result unchanged and truncates one byte below", async () => {
    const payload = { content: [{ type: "text", text: "ok" }] };
    const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");

    const exact = fakeServer();
    registerGuarded(
      exact.server as any,
      "registerTool",
      v2Args("exact_tool", async () => payload),
      { AWWWARDS_MCP_MAX_RESPONSE_BYTES: String(bytes) },
    );
    expect(await exact.regs[0].handler!()).toBe(payload);

    const below = fakeServer();
    registerGuarded(
      below.server as any,
      "registerTool",
      v2Args("exact_tool", async () => payload),
      { AWWWARDS_MCP_MAX_RESPONSE_BYTES: String(bytes - 1) },
    );
    const result = await below.regs[0].handler!();
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ truncated: true, bytes, limit: bytes - 1 });
  });

  it("keeps the truncation recovery envelope at or under 1 KiB for every registered name", async () => {
    const names = [...new Set([...cliToolNames(), ...cliToolNames(true), ...v2ToolNames(true)])];
    for (const name of names) {
      const { server, regs } = fakeServer();
      registerGuarded(
        server as any,
        "registerTool",
        v2Args(name, async () => ({ content: [{ type: "text", text: "x".repeat(64) }] })),
        { AWWWARDS_MCP_MAX_RESPONSE_BYTES: "10" },
      );
      const result = await regs[0].handler!();
      expect(result.isError).toBe(true);
      // The notice is a fixed recovery envelope, not payload: a 10-byte limit
      // cannot fit any JSON-RPC result. The docs give the floor (~200 bytes)
      // and cap the envelope at 1 KiB for every registered tool name.
      expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(1024);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ truncated: true, tool: name, limit: 10 });
    }
  });

  it("rejects unserializable results instead of measuring zero bytes", async () => {
    const circular: Record<string, unknown> = { content: [{ type: "text", text: "circular-evidence" }] };
    circular.self = circular;
    const bigint = { content: [{ type: "text", text: "bigint-evidence" }], count: 1n };

    for (const payload of [circular, bigint, undefined]) {
      const { server, regs } = fakeServer();
      registerGuarded(server as any, "registerTool", v2Args("broken_tool", async () => payload), {});
      const error = await regs[0].handler!().then(
        () => {
          throw new Error("expected the guarded handler to reject");
        },
        (reason: unknown) => reason as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe("Tool result could not be serialized.");
      expect(error.cause).toBeUndefined();
      expect(error.message).not.toMatch(/circular-evidence|bigint-evidence/);
    }
  });

  it("drops structuredContent from isError results even under the limit", async () => {
    const { server, regs } = fakeServer();
    registerGuarded(
      server as any,
      "registerTool",
      v2Args("error_tool", async () => ({
        isError: true,
        structuredContent: { success: true },
        content: [{ type: "text", text: "failed" }],
      })),
      {},
    );
    const result = await regs[0].handler!();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: "failed" }]);
  });

  it("accepts the legacy env name but the canonical name wins", async () => {
    const payload = { content: [{ type: "text", text: "abcd" }, { type: "image", data: "0123456789" }] };
    const legacy = fakeServer();
    registerGuarded(legacy.server as any, "registerTool", v2Args("t", async () => payload), {
      AWARDS_MCP_MAX_RESPONSE_BYTES: "10",
    });
    expect((await legacy.regs[0].handler!()).content[0].text).toContain('"truncated":true');

    const both = fakeServer();
    registerGuarded(both.server as any, "registerTool", v2Args("t", async () => payload), {
      AWWWARDS_MCP_MAX_RESPONSE_BYTES: "1000",
      AWARDS_MCP_MAX_RESPONSE_BYTES: "10",
    });
    expect(await both.regs[0].handler!()).toBe(payload);
  });

  it("keeps a legitimate >8MB capture_pose payload under the 32MB default", async () => {
    const payload = {
      content: [
        { type: "text", text: "x".repeat(9_000_000) },
        { type: "image", data: "A".repeat(1_000_000), mimeType: "image/png" },
      ],
    };
    const { server, regs } = fakeServer();
    registerGuarded(server as any, "registerTool", v2Args("capture_pose_3d", async () => payload), {});
    expect(await regs[0].handler!()).toBe(payload);
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(32_000_000);
  });

  it("debug memory logging writes one JSON line to stderr, never stdout", async () => {
    const { server, regs } = fakeServer();
    const lines: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      registerGuarded(
        server as any,
        "registerTool",
        v2Args("dbg_tool", async () => ({ content: [{ type: "text", text: "x" }] })),
        { AWWWARDS_MCP_DEBUG_MEMORY: "1" },
      );
      await regs[0].handler!();
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ tool: "dbg_tool" });
    expect(JSON.parse(lines[0]).durationMs).toBeGreaterThanOrEqual(0);
    expect(out).not.toHaveBeenCalled();
  });
});
