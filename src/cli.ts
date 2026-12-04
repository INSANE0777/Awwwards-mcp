#!/usr/bin/env node
// Dispatch before loading the server, whose startup opens the cache and checks for updates.
if (process.argv[2] === "triage") {
  const { runTriage } = await import("./triage.js");
  process.exitCode = await runTriage(process.argv.slice(3));
} else {
  await import("./stdio.js");
}
