import { readFileSync } from "node:fs";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

// Same identifying UA as the runtime client (src/awwwards.ts). Awwwards blocks
// the legacy browser-impersonating header with 403; test pins the parity.
export const USER_AGENT = `awwwards-mcp/${version} (+https://github.com/INSANE0777/Awwwards-mcp)`;
