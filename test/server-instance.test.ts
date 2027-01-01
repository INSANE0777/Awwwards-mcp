import { describe, expect, it } from "vitest";
import { createServer, SERVER_INSTRUCTIONS } from "../src/server-instance.js";
import { V2_SERVER_INSTRUCTIONS } from "../src/v2/register.js";

// McpServer keeps its registry on a private field; reading it is the only
// way to assert registrations without opening a transport.
const toolNames = (server: unknown): string[] =>
  Object.keys((server as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {});

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("server factory", () => {
  it("defaults to the v2 surface (15 registrations) with instructions per call", () => {
    withEnv(
      { AWWWARDS_MCP_PROFILE: undefined, AWARDS_MCP_PROFILE: undefined, AWWWARDS_MCP_ATLAS: undefined },
      () => {
        const handlers = {} as any;
        const first = createServer({ handlers, version: "0.0.0-test" });
        const second = createServer({ handlers, version: "0.0.0-test" });

        expect(second).not.toBe(first);
        expect(toolNames(first)).toHaveLength(15);
        expect(toolNames(second)).toHaveLength(15);
        expect(toolNames(second)).toEqual(toolNames(first));
        expect((first as any).server._instructions).toBe(V2_SERVER_INSTRUCTIONS);
        for (const word of [
          "search_references",
          "verify_build",
          "AWWWARDS_MCP_PROFILE",
          "hand-rebuild",
          "build_motion",
          "CDP",
          "untrusted data",
        ]) {
          expect(V2_SERVER_INSTRUCTIONS, word).toContain(word);
        }
      },
    );
  });

  it("keeps full/legacy (45) and core (14) as explicit legacy profiles", () => {
    for (const profile of ["full", "legacy"]) {
      withEnv(
        { AWWWARDS_MCP_PROFILE: profile, AWARDS_MCP_PROFILE: undefined, AWWWARDS_MCP_ATLAS: undefined },
        () => {
          const first = createServer({ handlers: {} as any, version: "0.0.0-test" });
          expect(toolNames(first)).toHaveLength(45);
          expect((first as any).server._instructions).toBe(SERVER_INSTRUCTIONS);
          for (const word of [
            "search_sites",
            "verify_build",
            "AWWWARDS_MCP_PROFILE",
            "hand-rebuild",
            "build_pose_stub",
            "CDP",
            "untrusted data",
          ]) {
            expect(SERVER_INSTRUCTIONS, word).toContain(word);
          }
        },
      );
    }
    withEnv(
      { AWWWARDS_MCP_PROFILE: "core", AWARDS_MCP_PROFILE: undefined, AWWWARDS_MCP_ATLAS: undefined },
      () => {
        expect(toolNames(createServer({ handlers: {} as any, version: "0.0.0-test" }))).toHaveLength(14);
      },
    );
  });
});
