# Triage awwwards-mcp with your coding agent

The triage command reads local diagnostics and prints a report. Nothing is uploaded.
Run it in the same environment as the failing MCP client so the cache and profile match.
Use the installed package version that showed the problem.

1. **Collect the report.** Run `awwwards-mcp triage` for a global install or
   `npx --offline awwwards-mcp triage` for an existing local or npx install.
   In a checkout with dependencies installed, run `npm run triage`.
   Add `--json` for machine-readable output or `--out report.md` to save a copy.
   For example, `npm run --silent triage -- --json --out report.json` prints and
   saves the same JSON. If the package cannot start, record “unavailable” and the
   failure category.
2. **Interpret the evidence.** Check the package and Node versions, profile flags,
   SQLite FTS5 support, counts, freshness, lock and last error. A missing cache is
   normal on a first run. A failed check still exits successfully. Skipped checks
   require a network request, browser launch or server startup. Triage never runs
   these. Optional log summaries come from the tail of stderr.log, server.log,
   error.log or awwwards-mcp.log in the cache directory or its logs subdirectory.
   Unknown error text is redacted.
3. **Reproduce locally.** Inspect the source matching the reported version.
   Start with an existing fixture in `test/fixtures/` and the smallest relevant
   test. For a listing-parser problem, for example, use `listing.html`.
   For cache problems, seed a temporary cache and set `AWWWARDS_CACHE_DIR` to
   that directory. Record the command, expected result and observed result.
4. **Check existing issues.** Search the project’s open and closed GitHub issues
   using the affected command and a generic symptom. Keep the report and private
   details out of the search query. Record a matching issue number if available.
5. **Draft the bug report.** Use the repository’s Bug report form. Include a
   minimal fixture-based reproduction, expected and actual behavior, and the
   reviewed triage output. Review the database host and environment details with
   the user and remove anything they consider private.
6. **Ask before acting.** Show the draft and ask for explicit permission before
   posting an issue or comment. Describe any proposed fix and ask separately
   before editing files, installing dependencies or repairing the user’s cache.
