import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runMotionBench } from "./motion-bench/runner.js";
import {
  formatSummary,
  validateBaselineWorktree,
  validateCliOptions,
} from "./motion-bench/metrics.js";

interface CliOptions {
  legacy: boolean;
  check: boolean;
  fixture?: string;
  live: boolean;
  liveUrls?: string[];
  json?: string;
  writeBaseline: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    legacy: false,
    check: false,
    live: false,
    writeBaseline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--legacy") opts.legacy = true;
    else if (arg === "--check") opts.check = true;
    else if (arg === "--write-baseline") opts.writeBaseline = true;
    else if (arg === "--fixture") {
      const value = argv[++i];
      if (!value) throw new Error("--fixture requires a fixture id");
      opts.fixture = value;
    } else if (arg.startsWith("--fixture=")) {
      const value = arg.slice("--fixture=".length);
      if (!value) throw new Error("--fixture requires a fixture id");
      opts.fixture = value;
    } else if (arg === "--json") {
      const value = argv[++i];
      if (!value) throw new Error("--json requires a path");
      opts.json = value;
    } else if (arg.startsWith("--json=")) {
      const value = arg.slice("--json=".length);
      if (!value) throw new Error("--json requires a path");
      opts.json = value;
    } else if (arg === "--live") {
      opts.live = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        opts.liveUrls = next.split(",").map((s) => s.trim()).filter(Boolean);
        i++;
      }
    } else if (arg.startsWith("--live=")) {
      opts.live = true;
      opts.liveUrls = arg
        .slice("--live=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: npm run motion:bench -- [--legacy] [--check] [--fixture <id>] [--live [urls]] [--json <path>] [--write-baseline]",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (opts.live && !opts.liveUrls) {
    const envUrls = (process.env.AWWWARDS_MOTION_LIVE_URLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    opts.liveUrls = envUrls;
  }
  return opts;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const validation = validateCliOptions(opts);
  if (validation) throw new Error(validation);
  const cwd = process.cwd();
  const worktreeError = validateBaselineWorktree(opts, () =>
    execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }),
  );
  if (worktreeError) throw new Error(worktreeError);
  const report = await runMotionBench({
    mode: opts.legacy ? "legacy" : "new",
    ...(opts.fixture ? { fixture: opts.fixture } : {}),
    ...(opts.live && opts.liveUrls && opts.liveUrls.length > 0
      ? { liveUrls: opts.liveUrls }
      : {}),
  });

  const outDir = join(cwd, ".motion-bench");
  mkdirSync(outDir, { recursive: true });
  writeJson(join(outDir, "latest.json"), report);
  writeFileSync(join(outDir, "summary.md"), formatSummary(report), "utf8");
  if (opts.json) writeJson(resolve(cwd, opts.json), report);

  if (opts.writeBaseline) {
    const baseline = {
      schemaVersion: 1,
      mode: report.mode,
      ref: report.ref,
      generatedAt: report.generatedAt,
      corpusHash: report.corpusHash,
      metrics: report.metrics,
      denominators: report.denominators,
      sampleCounts: report.sampleCounts,
      fixtures: report.fixtures,
    };
    writeJson(join(cwd, "scripts", "motion-bench", "baseline.json"), baseline);
  }

  console.log(formatSummary(report));

  if (opts.check && !report.thresholds.passed) {
    for (const failure of report.thresholds.failures) {
      const fallback = report.fixtures
        .filter((fixture) => failure.metric in fixture.metrics)
        .map((fixture) => fixture.fixture);
      const ids = failure.fixtures && failure.fixtures.length > 0 ? failure.fixtures : fallback;
      console.error(
        `FAIL ${failure.metric} actual=${failure.actual === null ? "null" : failure.actual} threshold=${failure.threshold} (${failure.direction}) fixtures=${ids.join(",") || "none"}`,
      );
    }
    for (const fixtureFailure of report.thresholds.fixtureFailures ?? []) {
      console.error(`FAIL fixture ${fixtureFailure.fixture}: ${fixtureFailure.message}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
