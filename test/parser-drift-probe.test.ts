import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_AGENT } from "../src/awwwards.js";
import { USER_AGENT as SCRIPT_USER_AGENT } from "../scripts/user-agent.mjs";
import {
  exitCodeForVerdict,
  renderProbeSummary,
  trackingAction,
} from "../scripts/parser-drift-status.mjs";

const ROOT = join(import.meta.dirname, "..");
const PROBE = join(ROOT, "scripts", "parser-drift-probe.mjs");
const DOCTOR = join(ROOT, "scripts", "doctor.mjs");
const STATUS_CLI = join(ROOT, "scripts", "parser-drift-status.mjs");
const WORKFLOW = join(ROOT, ".github", "workflows", "parser-drift.yml");

const blocked = {
  at: "2026-12-17T10:58:54.231Z",
  mode: "live",
  verdict: "fetch-fail",
  driftCount: 0,
  pages: [
    { url: "https://www.awwwards.com/websites/", status: 403, ok: false },
    { url: "https://www.awwwards.com/sites/gionatan-nese-26", status: 403, ok: false },
  ],
  probes: [
    { name: "parseListing[card JSON blob]", parser: "parseListing", drift: false, count: 0 },
  ],
};

const drifted = {
  at: "2026-12-17T11:00:00.000Z",
  mode: "live",
  verdict: "drift",
  driftCount: 1,
  pages: [{ url: "https://www.awwwards.com/websites/", status: 200, ok: true }],
  probes: [
    { name: "parseListing[award tag]", parser: "parseListing", drift: true, count: 0 },
    { name: "parseListing[card JSON blob]", parser: "parseListing", drift: false, count: 12 },
  ],
};

const healthy = {
  at: "2026-12-18T04:20:00.000Z",
  mode: "live",
  verdict: "ok",
  driftCount: 0,
  pages: [{ url: "https://www.awwwards.com/websites/", status: 200, ok: true }],
  probes: [
    { name: "parseListing[award tag]", parser: "parseListing", drift: false, count: 12 },
    { name: "parseListing[card JSON blob]", parser: "parseListing", drift: false, count: 12 },
  ],
};

describe("parser-drift probe taxonomy verdicts", () => {
  it("runs the real parseCategories over the committed listing fixture", () => {
    const res = spawnSync(process.execPath, [PROBE, "--fixture"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(res.status, res.stderr).toBe(0);
    // Counts the real parser returns today; a fixture or parser change that
    // collapses the taxonomy must fail here instead of passing silently.
    expect(res.stdout).toContain("parseCategories[filters] (195 filters)");
    expect(res.stdout).toContain("parseCategories[colors] (27 colors)");
    expect(res.stdout).toContain("parseCategories[Technology nav] (115 technologies)");
  });
});

describe("parser-drift 403 / drift / healthy fixtures", () => {
  it("exits 2 for blocked (inconclusive), never 0", () => {
    expect(exitCodeForVerdict("ok")).toBe(0);
    expect(exitCodeForVerdict("drift")).toBe(1);
    expect(exitCodeForVerdict("fetch-fail")).toBe(2);
    expect(trackingAction(exitCodeForVerdict("fetch-fail"))).toBe("note");
  });

  it("only a verified healthy run clears the tracking issue", () => {
    expect(trackingAction(exitCodeForVerdict("ok"))).toBe("close");
    expect(trackingAction(exitCodeForVerdict("drift"))).toBe("open");
    expect(trackingAction(exitCodeForVerdict("fetch-fail"))).toBe("note");
    expect(trackingAction(3)).toBe("none");
  });

  it("summary distinguishes a blocked fetch from a verified healthy run", () => {
    const blockedSummary = renderProbeSummary(blocked);
    expect(blockedSummary).toContain("FETCH-FAIL");
    expect(blockedSummary).toContain("INCONCLUSIVE");
    expect(blockedSummary).toContain("HTTP 403");
    expect(blockedSummary).toContain("stay open");

    const healthySummary = renderProbeSummary(healthy);
    expect(healthySummary).toContain("OK");
    expect(healthySummary).toContain("verified");
    expect(healthySummary).not.toContain("INCONCLUSIVE");

    const driftSummary = renderProbeSummary(drifted);
    expect(driftSummary).toContain("DRIFT");
    expect(driftSummary).toContain("parseListing[award tag]");
  });

  it("keeps blocked-page rows from crowding real drift out of the summary", () => {
    const blockedUrl = "https://www.awwwards.com/sites/blocked-page";
    const mixed = {
      at: "2026-12-18T04:20:00.000Z",
      mode: "live",
      verdict: "drift",
      driftCount: 1,
      pages: [
        { url: blockedUrl, status: 403, ok: false },
        ...drifted.pages,
      ],
      probes: [
        // 14 inconclusive rows on the blocked page would fill a naive slice(0, 12)
        ...Array.from({ length: 14 }, (_, index) => ({
          name: `blocked-anchor-${index}`,
          parser: "parseListing",
          url: blockedUrl,
          drift: true,
          count: 0,
          note: "page fetch blocked/challenge — inconclusive",
        })),
        {
          name: "real-drifted-anchor",
          parser: "parseListing",
          url: "https://www.awwwards.com/websites/",
          drift: true,
          count: 0,
          note: "anchor gone from live page — parser drift",
        },
      ],
    };
    const summary = renderProbeSummary(mixed);
    expect(summary).toContain("real-drifted-anchor");
    expect(summary).not.toContain("blocked-anchor-0");
    expect(summary).toContain("14 rows on blocked pages are inconclusive");
    expect(summary).toContain("Blocked pages (not verified this run)");
    expect(summary).toContain(`- ${blockedUrl} (HTTP 403)`);
  });

  it("CLI prints the summary and the tracking action used by the workflow", () => {
    const dir = mkdtempSync(join(tmpdir(), "drift-status-"));
    try {
      const file = join(dir, "status.json");
      writeFileSync(file, JSON.stringify(blocked));
      const summary = spawnSync(process.execPath, [STATUS_CLI, "summary", file], {
        encoding: "utf8",
      });
      expect(summary.status).toBe(0);
      expect(summary.stdout).toContain("FETCH-FAIL");
      expect(summary.stdout).toContain("INCONCLUSIVE");

      const note = spawnSync(process.execPath, [STATUS_CLI, "action", "2"], { encoding: "utf8" });
      expect(note.status).toBe(0);
      expect(note.stdout.trim()).toBe("note");
      const close = spawnSync(process.execPath, [STATUS_CLI, "action", "0"], { encoding: "utf8" });
      expect(close.stdout.trim()).toBe("close");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parser-drift probe and doctor User-Agent", () => {
  it("uses the same identifying UA as the runtime client", () => {
    expect(SCRIPT_USER_AGENT).toBe(USER_AGENT);
    expect(SCRIPT_USER_AGENT).toMatch(/^awwwards-mcp\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/INSANE0777\/Awwwards-mcp\)$/);
  });

  it("replaces the legacy browser-impersonating header in both scripts", () => {
    for (const file of [PROBE, DOCTOR]) {
      const src = readFileSync(file, "utf8");
      expect(src).not.toContain("Chrome/126");
      expect(src).not.toContain("awwwards-mcp/1.1");
      expect(src).toContain('from "./user-agent.mjs"');
      expect(src).toMatch(/["']user-agent["']\s*:\s*USER_AGENT/);
    }
  });
});

describe("parser-drift workflow alert policy", () => {
  const yml = readFileSync(WORKFLOW, "utf8");

  it("fails the job on a blocked/inconclusive probe instead of reporting success", () => {
    expect(yml).toContain("exit_code == '2'");
    expect(yml).toContain("Fail job when probe did not verify anchors");
    expect(yml).toContain("parser-drift-status.mjs summary");
  });

  it("closes the tracking issue only on exit 0, opens only on drift, and keeps it open on 403", () => {
    const closeStep = yml.slice(yml.indexOf("Auto-close tracking issue"));
    expect(closeStep).toContain("exit_code == '0'");
    const driftStep = yml.slice(yml.indexOf("Report drift"), yml.indexOf("Note blocked run"));
    expect(driftStep).toContain("exit_code == '1'");
    const blockStep = yml.slice(yml.indexOf("Note blocked run"), yml.indexOf("Auto-close tracking issue"));
    expect(blockStep).toContain("exit_code == '2'");
    expect(blockStep).toContain("stays open");
    expect(blockStep).not.toContain("gh issue close");
    expect(yml).not.toContain("if: steps.probe.outputs.exit_code != '0'");
  });
});
