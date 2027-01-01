// Reads CHANGELOG.md from the working directory. --check requires an exact
// "## v<version> - " heading; --body prints that section up to the next
// "## v" heading; --release-body prints only the short GitHub Release notes
// (the ### Highlights block, or a short fallback) so releases never dump the
// full changelog. Runs before npm ci, so it uses only Node built-ins.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_RELEASE_NOTES_CHARS = 1200;
const HIGHLIGHTS_HEADING = /^###\s+(?:Highlights|Release highlights|Summary)\s*$/i;

export function findSection(text, version) {
  const value = String(version ?? "").trim().replace(/^v/, "");
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(value)) {
    throw new Error(`invalid version: ${version}`);
  }
  const heading = `## v${value} - `;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start === -1) {
    return null;
  }
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("## v")) {
    end += 1;
  }
  return lines.slice(start + 1, end).join("\n").trim();
}

function clipReleaseNotes(text, maxChars) {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const clipped = trimmed.slice(0, maxChars);
  const lastBreak = clipped.lastIndexOf("\n");
  return `${(lastBreak > 0 ? clipped.slice(0, lastBreak) : clipped).trimEnd()}\n…`;
}

export function extractReleaseNotes(section, maxChars = MAX_RELEASE_NOTES_CHARS) {
  const lines = String(section ?? "").split(/\r?\n/);
  const start = lines.findIndex((line) => HIGHLIGHTS_HEADING.test(line.trim()));
  let notes;
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !/^#{2,3}\s/.test(lines[end].trim())) end += 1;
    // Release notes start with the bullets directly (T3-style), not a heading.
    notes = lines.slice(start + 1, end).join("\n");
  } else {
    const firstHeading = lines.findIndex((line) => /^#{2,3}\s/.test(line.trim()));
    const beforeHeading = firstHeading >= 0 ? lines.slice(0, firstHeading) : lines;
    const paragraph = [];
    for (const line of beforeHeading) {
      const trimmedLine = line.trim();
      if (trimmedLine === "") {
        if (paragraph.length > 0) break;
        continue;
      }
      if (trimmedLine.startsWith("#")) {
        if (paragraph.length > 0) break;
        continue;
      }
      paragraph.push(trimmedLine);
    }
    if (paragraph.length > 0) {
      notes = paragraph.join(" ");
    } else {
      const headings = lines
        .filter((line) => /^###\s+/.test(line.trim()))
        .slice(0, 5)
        .map((line) => `- **${line.trim().replace(/^###\s+/, "")}**`);
      notes = headings.length > 0 ? headings.join("\n") : (lines.find((line) => line.trim()) ?? "").trim();
    }
  }
  return clipReleaseNotes(notes, maxChars);
}

function main() {
  const args = process.argv.slice(2);
  const flags = args.filter((arg) => arg.startsWith("--"));
  const version = args.find((arg) => !arg.startsWith("--"));
  const mode = flags.length === 1 ? flags[0] : "";
  if (!version || (mode !== "--check" && mode !== "--body" && mode !== "--release-body")) {
    console.error("usage: node scripts/changelog-gate.mjs <version> --check|--body|--release-body");
    process.exit(2);
  }

  let section;
  try {
    section = findSection(readFileSync("CHANGELOG.md", "utf8"), version);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  if (section === null) {
    console.error(`CHANGELOG.md has no "## v${version.replace(/^v/, "")} - " section`);
    process.exit(1);
  }

  if (section === "") {
    console.error(`CHANGELOG.md has an empty "## v${version.replace(/^v/, "")} - " section`);
    process.exit(1);
  }

  if (mode === "--check") {
    console.error(`CHANGELOG.md has the v${version.replace(/^v/, "")} section`);
    return;
  }
  if (mode === "--release-body") {
    process.stdout.write(`${extractReleaseNotes(section)}\n`);
    return;
  }
  process.stdout.write(`${section}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
