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

export function verdictFor(driftCount, fetchFailed, taxonomyInconclusive = false) {
  if (driftCount > 0) return "drift";
  if (fetchFailed || taxonomyInconclusive) return "fetch-fail";
  return "ok";
}

function pageFailureReason(page) {
  const status = Number(page?.status);
  if (!status) return "network error";
  if (status === 403) return "HTTP 403 (blocked/challenge)";
  if (status === 200) return "HTTP 200 (challenge page)";
  return `HTTP ${status}`;
}

function blockedPageLines(blocked) {
  return blocked.slice(0, 10).map((page) => `- ${page.url} — ${pageFailureReason(page)}`);
}

export function renderProbeSummary(status) {
  const verdict = String(status?.verdict || "unknown").toLowerCase();
  const pages = Array.isArray(status?.pages) ? status.pages : [];
  const probes = Array.isArray(status?.probes) ? status.probes : [];
  const blocked = pages.filter((page) => !page.ok);
  const healthy = pages.filter((page) => page.ok);
  const blockedUrls = new Set(blocked.map((page) => page.url));
  const driftCount = Number.isFinite(status?.driftCount)
    ? Number(status.driftCount)
    : probes.filter((probe) => probe.drift && !blockedUrls.has(probe.url)).length;
  const realDrift = probes.filter((probe) => probe.drift && !blockedUrls.has(probe.url));
  const inconclusiveDrift = probes.filter((probe) => probe.drift && blockedUrls.has(probe.url));
  const inconclusiveProbes = probes.filter((probe) => probe.inconclusive);

  if (verdict === "ok") {
    if (blocked.length === 0) {
      return `### Parser-drift probe: OK — anchors verified\n\nAll ${probes.length} anchors verified against ${pages.length} live pages.\n`;
    }
    const verifiedProbes = probes.filter((probe) => !blockedUrls.has(probe.url)).length;
    const lines = [
      "### Parser-drift probe: OK — required anchors verified; some pages unverified",
      "",
      `${verifiedProbes} anchors verified on ${healthy.length} of ${pages.length} live pages; ${blocked.length} failed page(s) are unverified:`,
      ...blockedPageLines(blocked),
    ];
    return lines.join("\n") + "\n";
  }
  if (verdict === "drift") {
    const lines = [
      "### Parser-drift probe: DRIFT — parsers need updating",
      "",
      `${driftCount}/${probes.length} anchors drifted across ${pages.length} pages.`,
    ];
    for (const probe of realDrift) {
      lines.push(`- ${probe.name} (${probe.parser})${probe.note ? ` — ${probe.note}` : ""}`);
    }
    if (inconclusiveDrift.length > 0) {
      lines.push("", `${inconclusiveDrift.length} rows on failed pages are inconclusive, not counted as drift.`);
    }
    if (inconclusiveProbes.length > 0) {
      lines.push("", "Inconclusive checks:");
      for (const probe of inconclusiveProbes) {
        lines.push(`- ${probe.name}${probe.note ? ` — ${probe.note}` : ""}`);
      }
    }
    if (blocked.length > 0) {
      lines.push("", `Failed pages (not verified this run):`);
      lines.push(...blockedPageLines(blocked));
    }
    return lines.join("\n") + "\n";
  }
  if (verdict === "fetch-fail") {
    const lines = ["### Parser-drift probe: FETCH-FAIL — INCONCLUSIVE (not a healthy run)", ""];
    if (blocked.length === 0) {
      lines.push(`${healthy.length}/${pages.length} healthy page(s) were checked, but a required parser check was inconclusive.`);
    } else if (healthy.length === 0) {
      lines.push(`No anchor verification happened: ${blocked.length}/${pages.length} pages failed to fetch.`);
    } else {
      lines.push(
        `Partial failure: ${blocked.length}/${pages.length} pages failed to fetch. ` +
          `${healthy.length} healthy page(s) were checked without drift, but anchors on failed pages are unverified.`,
      );
    }
    if (inconclusiveProbes.length > 0) {
      lines.push("", "Inconclusive checks:");
      for (const probe of inconclusiveProbes) {
        lines.push(`- ${probe.name}${probe.note ? ` — ${probe.note}` : ""}`);
      }
    }
    if (blocked.length > 0) {
      lines.push("", "Failed pages:");
      lines.push(...blockedPageLines(blocked));
    }
    lines.push("", "Open drift issues stay open; this run cannot clear them.");
    return lines.join("\n") + "\n";
  }
  return `### Parser-drift probe: UNKNOWN verdict (${verdict})\n\nNo anchor verification result was recorded.\n`;
}

// Body for a comment on an already-open drift issue when a run is blocked or
// partly failed. Read from status.json so the reason is never hardcoded.
export function renderBlockedNotice(status) {
  const pages = Array.isArray(status?.pages) ? status.pages : [];
  const probes = Array.isArray(status?.probes) ? status.probes : [];
  const blocked = pages.filter((page) => !page.ok);
  const healthy = pages.filter((page) => page.ok);
  const inconclusiveProbes = probes.filter((probe) => probe.inconclusive);
  const lines = [
    "Probe run was blocked/inconclusive (exit 2, kind: fetch-fail), so anchors were not fully verified.",
    "",
  ];
  if (blocked.length > 0) {
    lines.push(
      `${blocked.length}/${pages.length} page(s) failed to fetch; ${healthy.length} healthy page(s) checked with no verified drift counted.`,
    );
  } else {
    lines.push(
      `${healthy.length}/${pages.length} healthy page(s) checked, but a required parser check was inconclusive.`,
    );
  }
  if (inconclusiveProbes.length > 0) {
    lines.push("", "Inconclusive checks:");
    for (const probe of inconclusiveProbes) {
      lines.push(`- ${probe.name}${probe.note ? ` — ${probe.note}` : ""}`);
    }
  }
  if (blocked.length > 0) {
    lines.push("", "Failed pages:");
    lines.push(...blockedPageLines(blocked));
  }
  lines.push("", "This issue stays open until a verified healthy run passes.");
  return lines.join("\n") + "\n";
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const [command, arg] = process.argv.slice(2);
  if ((command === "summary" || command === "blocked-notice") && arg) {
    const status = JSON.parse(readFileSync(arg, "utf8"));
    process.stdout.write(
      command === "summary" ? renderProbeSummary(status) : renderBlockedNotice(status),
    );
  } else if (command === "action" && arg !== undefined) {
    process.stdout.write(trackingAction(arg) + "\n");
  } else {
    console.error(
      "Usage: parser-drift-status.mjs summary|blocked-notice <status.json> | action <exit-code>",
    );
    process.exit(2);
  }
}
