import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
const release = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
const parserDrift = readFileSync(join(root, ".github", "workflows", "parser-drift.yml"), "utf8");

describe("CI workflow routing and cost controls", () => {
  it("treats README and REFERENCE as docs-only fast-path inputs", () => {
    expect(ci).toContain(
      "CHANGELOG.md|CODE_OF_CONDUCT.md|CONTRIBUTING.md|README.dev.md|SECURITY.md|README.md|REFERENCE.md|test/install-docs.test.ts|docs/*|showcase/*",
    );
    expect(ci).toContain("name: docs");
    expect(ci).toContain("test/install-docs.test.ts test/atlas-docs.test.ts");
  });

  it("shards Linux tests and keeps the required aggregate contexts", () => {
    expect(ci).toContain("--shard=${{ matrix.shard }}/4");
    expect(ci).toContain("needs: [changes, docs, linux-shards, linux-checks]");
    expect(ci).toContain("name: test (22)");
    expect(ci).toContain("name: test (24)");
    expect(ci).toContain("name: linux-checks");
  });

  it("runs duplicate smoke/pack checks once and keeps platform rows light on PRs", () => {
    const linuxChecks = ci.slice(ci.indexOf("name: linux-checks"), ci.indexOf("  platform:"));
    for (const step of [
      "npm run test:browser",
      "npm run motion:bench -- --check",
      "npm run protocol:smoke",
      "npm run pack:smoke",
    ]) {
      expect(linuxChecks).toContain(step);
    }
    const platform = ci.slice(ci.indexOf("  platform:"), ci.indexOf("  # Required contexts:"));
    expect(platform).not.toContain("npm run protocol:smoke");
    expect(platform).not.toContain("npm run pack:smoke");
    expect(platform).not.toContain("npm run registry:gate");
    expect(platform).toContain("npx vitest run test/cli-bins.test.ts");
    expect(platform).toContain("npm test -- --maxWorkers=2");
  });

  it("routes Linux jobs to Namespace and keeps Windows/macOS hosted", () => {
    expect(ci).toContain("runs-on: namespace-profile-awwwards-mcp");
    expect(ci).toContain("os: windows-latest");
    expect(ci).toContain("os: macos-15");
    expect(parserDrift).toContain("runs-on: namespace-profile-awwwards-mcp");
    expect(release).toContain("runs-on: namespace-profile-awwwards-mcp");
    const publish = release.slice(release.indexOf("\n  publish:\n"));
    expect(publish).toContain("runs-on: ubuntu-latest");
    expect(publish).toContain("--provenance");
  });
});
