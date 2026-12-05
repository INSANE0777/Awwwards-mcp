# Contributing to awwwards-mcp

Free, open-source MCP server giving AI agents design inspiration from
[Awwwards](https://www.awwwards.com/). This guide explains which contributions
we accept and how to submit them.

## Ways to contribute

- **Bug reports** — a tool returned wrong data, a parser broke against live
  awwwards.com markup, something crashes. Open an
  [issue](https://github.com/INSANE0777/Awwwards-mcp/issues/new?template=bug_report.yml).
- **Feature ideas** — new tools, search filters, output formats. Open an
  [issue](https://github.com/INSANE0777/Awwwards-mcp/issues/new?template=feature_request.md)
  first so we can agree on the shape before you code it.
- **Code** — bug fixes, parser updates, new tools. Follow the PR flow below.
- **Docs** — correct inaccurate setup instructions or document a supported
  workflow. See the pull request policy below.

## Pull request policy

We accept focused PRs that solve a concrete problem for users or maintainers.

- Fix a reproducible bug or update a parser after live markup changes.
- Add an agreed-on feature or a test that covers a specific regression.
- Correct documentation that prevents users from completing a supported setup
  or workflow.

We close README-only PRs. Include README updates in a substantive PR when they
document the change it delivers.

## Development setup

Requires Node ≥ 22.13. Windows/macOS/Linux all work (the maintainer develops
on Windows + Git Bash; CI runs ubuntu).

```bash
git clone https://github.com/INSANE0777/Awwwards-mcp.git
cd Awwwards-mcp
npm install
npm run typecheck   # tsc --noEmit
npm test            # full suite, including Chromium regressions
# Fast offline run without browser tests:
npx vitest run --exclude "**/*.chromium.test.ts" --maxWorkers=2
```

Most tests run against **committed HTML fixtures** in `test/fixtures/` - you
never hit awwwards.com during development or CI. Browser regressions
(`*.chromium.test.ts`) run against local loopback fixtures and need a
Playwright Chromium build; they skip only where the host has no Chromium and
`AWWARDS_CHROMIUM_SMOKE` is unset. Playwright is a devDependency, but
`npm install` does not download a browser binary.

If the `ffmpeg-static` download fails during install, use
`npm ci --ignore-scripts`: tests inject their own ffmpeg path or stub.

For a manual smoke test against live awwwards.com:

```bash
npm run smoke
```

## Project layout

```
src/
  parsers.ts    Pure HTML parsers (fixture-tested — most PRs land here)
  awwwards.ts   HTTP client: 1 req/s limiter, BlockedError on 403/429
  cache.ts      SQLite cache at ~/.awwwards-mcp/ or AWWWARDS_CACHE_DIR (node:sqlite)
  server.ts     Thin facade: re-exports public types + createHandlers
  server/       Handler domains: awards, data, capture, motion, audit, build, shortlist, atlas
  tools/        42 base MCP tool registrations (46 with AWWWARDS_MCP_ATLAS=1)
  atlas/        Atlas ingest, collector, search, components, states and evidence packs
  capture.ts    Optional playwright: capture_live_site
  structure.ts  Optional playwright: analyze_page_structure
  motion.ts     Optional playwright + ffmpeg: record_site_motion
  cli.ts        Dispatches local triage or starts the stdio server
  stdio.ts      Starts the MCP server on stdio
  triage.ts     Collects local diagnostics and writes Markdown or JSON reports
  doctor-local.mjs  Defines local probes and diagnostic messages shared by doctor and triage
  index-cli.ts  awwwards-index bin (cache priming crawler)
test/           vitest, offline, committed fixtures
docs/           local-only scratch: plans, specs, drift snapshots (gitignored)
```

Agent skills live in the separate
[awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills),
not in this repo: edit, test, and review them there. This repository no longer
carries a `skills/` directory and the npm package does not ship one.

Hard constraints the codebase enforces (keep them in new code):

- **Politeness**: max 1 request/second to awwwards.com, robots.txt-compliant
  paths only, one filter per URL. New crawlers go through `AwwwardsClient`.
- **Offline tests**: no test may touch the network. Capture network-shaped
  behavior behind the existing injectable seams (`loader`, `ffmpegFn`,
  `client`).
- **No native deps**: runtime deps are the MCP SDK + zod; the cache is
  `node:sqlite`. Don't add anything needing compilation.
- **playwright stays optional**: every browser-backed tool must fail with an
  install hint when playwright or Chromium is absent, never crash the server.
- **Atlas is opt-in**: `AWWWARDS_MCP_ATLAS=1` adds four tools and changes the
  surface to **46 full / 14 core / 16 v2**. Keep the default **42 full /
  14 core / 15 v2**, keep Atlas off by default, and do not present candidate
  labels or the F9 component gate as settled.

## How to create a PR

1. **Fork & branch.** Fork the repo, then from your fork:

   ```bash
   git checkout -b fix/parser-drift-body-copy
   ```

   Branch names: `fix/…`, `feat/…`, `docs/…`, `chore/…`.

2. **Make the change.** Match the surrounding code style — TypeScript strict
   ESM, comment density like neighboring files. Keep PRs focused: one bug or
   one feature per PR.

3. **Test it.**

   ```bash
   npm run typecheck
   npm test
   ```

   - Bug fix: add a test that fails without your fix (committed fixture or
     unit test) and passes with it.
   - Parser change: add/replace a fixture in `test/fixtures/` and derive the
     new expectations from it — floors for volatile counts, never exact live
     values.
   - Feature: tests for the handler logic via the existing fake seams.

4. **Commit.** Small focused commits with messages in the repo's style:

   ```
   fix: strip soft-404 markup from parseDetail body-copy anchor
   feat: add technology filter to search_sites
   docs: correct Windows Chromium setup instructions
   ```

   Conventional-ish prefixes (`fix`/`feat`/`docs`/`chore`/`test`) + one-line
   summary. No AI-attribution footers, please.

5. **Open the PR** against `main` from your fork. Fill the PR template —
   what changed, why, how you tested it. Link the issue it closes
   (`Closes #123`).

6. **Green checks.** CI must pass on Ubuntu 22.04, Ubuntu 24.04, Windows 24
   and macOS 15, including the Chromium launch preflight, pack smoke and
   protocol smoke for both protocol generations. The maintainer reviews within
   a few days; expect comments on parser PRs - fixtures drive everything here,
   so reviews verify fixtures against live markup.

### Verify documentation changes

Run the affected commands or check the instructions against the relevant
official documentation. Include that verification in the PR description.

## Reporting security issues

Please **do not open a public issue** for anything that looks like a security
problem (e.g. a way the server could be tricked into scraping non-awwwards
URLs, cache poisoning, path traversal in the cache, capture directories,
evidence-pack store or build output). See
[SECURITY.md](SECURITY.md) for private reporting.

## License

By contributing, you agree your contributions are licensed under the MIT
License that covers the project.
