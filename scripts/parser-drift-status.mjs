import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Pure verdict helpers shared by the parser-drift probe and its workflow.
// Exit 0 ok / 1 drift / 2 fetch-fail (inconclusive). Only a verified healthy
// run (0) may close a tracking issue.
export function exitCodeForVerdict(verdict) {
  if (verdict === "drift") return 1;
  if (verdict === "fetch-fail") return 2;
  return 0;
}

export function trackingAction(exitCode) {
  const code = Number(exitCode);
  if (code === 0) return "close";
  if (code === 1) return "open";
  if (code === 2) return "note";
  return "none";
}

export function renderProbeSummary(status) {
  const verdict = String(status?.verdict || "unknown").toLowerCase();
  const pages = Array.isArray(status?.pages) ? status.pages : [];
  const probes = Array.isArray(status?.probes) ? status.probes : [];
  const blocked = pages.filter((page) => !page.ok);
  const blockedUrls = new Set(blocked.map((page) => page.url));
  const driftCount = Number.isFinite(status?.driftCount)
    ? Number(status.driftCount)
    : probes.filter((probe) => probe.drift && !blockedUrls.has(probe.url)).length;
  const realDrift = probes.filter((probe) => probe.drift && !blockedUrls.has(probe.url));
  const inconclusiveDrift = probes.filter((probe) => probe.drift && blockedUrls.has(probe.url));

  if (verdict === "ok") {
    return `### Parser-drift probe: OK — anchors verified\n\nAll ${probes.length} anchors verified against ${pages.length} live pages.\n`;
  }
  if (verdict === "drift") {
    const lines = [
      "### Parser-drift probe: DRIFT — parsers need updating",
      "",
      `${driftCount}/${probes.length} anchors drifted across ${pages.length} pages.`,
    ];
    for (const probe of realDrift.slice(0, 12)) {
      lines.push(`- ${probe.name} (${probe.parser})${probe.note ? ` — ${probe.note}` : ""}`);
    }
    if (realDrift.length > 12) {
      lines.push(`- … and ${realDrift.length - 12} more real drift rows (see status.json)`);
    }
    if (inconclusiveDrift.length > 0) {
      lines.push("", `${inconclusiveDrift.length} rows on blocked pages are inconclusive, not counted as drift.`);
    }
    if (blocked.length > 0) {
      lines.push("", "Blocked pages (not verified this run):");
      for (const page of blocked.slice(0, 10)) {
        lines.push(`- ${page.url} (HTTP ${page.status})`);
      }
    }
    return lines.join("\n") + "\n";
  }
  if (verdict === "fetch-fail") {
    const lines = [
      "### Parser-drift probe: FETCH-FAIL — INCONCLUSIVE (not a healthy run)",
      "",
      `No anchor verification happened: ${blocked.length}/${pages.length} pages were blocked/challenged.`,
    ];
    for (const page of blocked.slice(0, 10)) {
      lines.push(`- blocked: ${page.url} (HTTP ${page.status})`);
    }
    lines.push("", "Open drift issues stay open; this run cannot clear them.");
    return lines.join("\n") + "\n";
  }
  return `### Parser-drift probe: UNKNOWN verdict (${verdict})\n\nNo anchor verification result was recorded.\n`;
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const [command, arg] = process.argv.slice(2);
  if (command === "summary" && arg) {
    const status = JSON.parse(readFileSync(arg, "utf8"));
    process.stdout.write(renderProbeSummary(status));
  } else if (command === "action" && arg !== undefined) {
    process.stdout.write(trackingAction(arg) + "\n");
  } else {
    console.error("Usage: parser-drift-status.mjs summary <status.json> | action <exit-code>");
    process.exit(2);
  }
}
