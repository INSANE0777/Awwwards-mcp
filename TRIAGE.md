# Triage awwwards-mcp with your coding agent

The triage command reads local diagnostics and prints a report. Nothing is uploaded.
Run it in the same environment as the failing MCP client so the cache and profile match.
Start with the symptom the user described. If details are missing, ask which tool or
command failed, what they expected, and what they saw. Use the installed package
version that showed the problem.

1. **Collect the report.** Run `awwwards-mcp triage` for a global install or
   `npx --offline awwwards-mcp triage` for an existing local or npx install.
   In a checkout with dependencies installed, run `npm run triage`.
   Add `--json` for machine-readable output or `--out report.md` to save a copy.
   For example, `npm run --silent triage -- --json --out report.json` prints and
   saves the same JSON. In an interactive terminal the command then shows an
   arrow-key menu (↑/↓, Enter, Esc) of the coding agents it found on PATH
   (Claude Code, Codex, OpenCode); picking one writes the report and a copy of
   this playbook to a timestamped session folder and starts the agent on those
   files.
   Pipes, `--json` and `--out` never prompt. If the package cannot start, record
   “unavailable” and the failure category.
2. **Interpret the evidence.** Check the package and Node versions, profile flags,
   SQLite FTS5 support, counts, freshness, lock and last error. A missing cache is
   normal on a first run. A failed check still exits successfully. Skipped checks
   require a network request, browser launch or server startup. Triage never runs
   these. The server writes diagnostics to stderr. If the client or user saved
   stderr as `stderr.log`, `server.log`, `error.log` or `awwwards-mcp.log` in
   the cache directory or its `logs/` subdirectory, the report summarizes recent
   errors from those files. If more context is needed, review the relevant MCP
   client log locally with the user and redact private details before sharing.
3. **Reproduce locally.** Inspect the `dist/` directory beside the installed
   package’s `package.json`. For an npm global install, look under
   `npm root -g` in the `awwwards-mcp` directory. For an npx install, look
   under `_npx/` in the directory printed by `npm config get cache`. If several
   copies exist, match the client’s executable and the reported version.
   For TypeScript source and test fixtures, use a repository checkout at the
   release tag `v<reported version>`, or the exact commit for a development build.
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
