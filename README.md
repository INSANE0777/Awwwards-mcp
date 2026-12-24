<p align="center">
  <img src="assets/Mint-accented%20folded%20ribbon%20icon.png" alt="awwwards-mcp icon" width="72" height="72">
</p>

<h1 align="center">awwwards-mcp</h1>

<p align="center">Design inspiration and rebuild evidence for AI coding agents.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#what-you-get">Features</a> ·
  <a href="./REFERENCE.md">Reference</a> ·
  <a href="./ATLAS.md">Atlas</a> ·
  <a href="./TRIAGE.md">Triage</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="https://github.com/sponsors/INSANE0777">Sponsor</a>
</p>

<p align="center">
  <a href="https://m8ven.ai/mcp/insane0777-awwwards-mcp-1ll2az?s=readme"><img src="https://m8ven.ai/badge/mcp/insane0777-awwwards-mcp-1ll2az?v=2f46bb2a1c85764573ed2516bfbb1c9b" alt="M8ven Score"></a>
  <a href="https://mcp.market/server/insane0777-awwwards-mcp"><img src="https://mcp.market/badge/insane0777-awwwards-mcp.svg" alt="mcp.market"></a>
  <a href="https://awwwards-mcp.vercel.app"><img src="https://img.shields.io/badge/Website-awwwards--mcp.vercel.app-2ea44f" alt="Website"></a>
  <a href="https://github.com/sponsors/INSANE0777"><img src="https://img.shields.io/badge/Sponsor-GitHub%20Sponsors-ea4aaa" alt="Sponsor"></a>
</p>

<p align="center">
  <a href="https://neon.com">Sponsored by
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/neon-logo-dark-color.svg">
      <img src="assets/neon-logo-light-color.svg" alt="Neon" width="105" height="30" align="absmiddle">
    </picture>
  </a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/vultr-logo-on-dark.svg">
    <img src="assets/vultr-logo-on-white.svg" alt="Vultr" width="76" height="18" align="absmiddle">
  </picture>
  Cloud infrastructure support by <a href="https://www.vultr.com/"><strong>Vultr</strong></a>.
</p>

<p align="center">
  <img src="assets/past-icon.svg" alt="past.dev" width="20" height="20" align="absmiddle"> Shared memory for Claude Code, Codex and OpenCode, by <a href="https://past.dev"><strong>past.dev</strong></a>.
</p>

<p align="center">
  <a href="https://github.com/INSANE0777/Awwwards-mcp"><img src="assets/demo.gif?v=2" alt="awwwards-mcp in action: search results, design DNA, motion filmstrip, band map" width="640"></a>
</p>

awwwards-mcp is a free, open-source [Model Context Protocol](https://modelcontextprotocol.io) server that gives AI coding agents real design inspiration from [Awwwards](https://www.awwwards.com/) and rebuild evidence from any URL.

Your agent searches in natural language and sees real screenshots, design DNA, tech stack, page structure, scroll and hover motion, 3D scene evidence, and build verification. Then it rebuilds a page section by section and converts the result into a runnable Vite, Astro or Next.js project.

## What you get

- **Real references, inline.** Natural-language search over Awwwards with screenshots, colour palette, typography, stack, award history and a ranked reference shortlist.
- **Any URL, measured.** Page bands, responsive layout evidence, scroll and hover censuses, generic `observedMotion` scroll tracks for any animation mechanism (structural selectors aligned with the census, including inner-scroller roots), opt-in `motionEvidence` measured evidence graphs (adaptive scroll scrub/enter/pin/snap plus WAAPI/GSAP/CDP runtime recorder; provenance, confidence and explicit gaps), `analyze_hover_census` `interactions` micro-interaction capture (real-input states/reverse/pseudo/View Transition), motion DNA, stack and bundle inspection, network capture, 3D pose grids and scene evidence.
- **Rebuild probes.** Full-profile, v1-only `probe_page` samples bounded computed styles and rects at scroll/hover states with no arbitrary JavaScript; `dump_computed` dumps a bounded subtree for every selector match; `capture_webgl_program` records main-thread WebGL1/2 shader sources (full-source hash dedupe), program links (detached shaders excluded) and snapshot-time uniforms, with `canvasesTruncated` true past 32 canvases. Default overlay dismissal only clicks safe close/deny controls in dialogs/overlays/known consent containers (pass `overlays:"keep"` to skip overlay clicks; `probe_page` still scrolls, hovers and writes transient markers, so omit `hover` and use `scroll:{steps:1}` for minimal interaction, while `dump_computed` only reads/styles). Probe URLs/errors/media fields and URL-like values in computed styles/styles/html/text are redacted (credentials, query and hash stripped; paths remain; `data:` reduced to `data:<mime>`; `srcset` parsed strictly). WebGL hooks skip workers, OffscreenCanvas, iframes and WebGPU and are tamperable page evidence; the optional browser tools return a Playwright install hint when their default browser is missing.
- **Evidence-driven rebuilds.** Component packs, section-by-section recreation, `build_project` conversion to Vite, Astro or Next.js (with conditional `<style media>`, cascade, `srcset`/`poster`/`image-set` and Next JSX fidelity), `verify_build` scoring structure and motion with an opt-in `fidelity` evidence gate (block match, text, position, color, style, pixel diff) and an opt-in `motionFidelity` aligned motion evidence gate (trigger ranges, trajectory, timing/easing, pin/snap, interactions, filmstrip deltas; evidence only, never changes the legacy verdict), and runnable GSAP ScrollTrigger timelines synthesized from observed scroll keyframes in motion skeletons (guarded inner-scroller `scroller` lookups with window fallback; `build_gsap_stub` maps inner-scroller captures to window scroll and emits no scroller).
- **Local-first and polite.** Cached SQLite index, 1 request/second scraping, no telemetry, no account or API key.
- **Built for agents.** v2 is the default surface: **15 tools** (**16** with `AWWWARDS_MCP_ATLAS=1`), so coding agents choose from a small set instead of a wall of tool names. The optional legacy profile (`AWWWARDS_MCP_PROFILE=full`, alias `legacy`) restores the 45-tool 1.x surface (41 historical + `shortlist_references` + 3 rebuild probes; **49** with Atlas); `core` keeps the 14-tool legacy loop. Also includes opt-in experimental Atlas tools and an optional shared Postgres index for teams.
- **Open.** MIT licensed. The nine agent workflows live in [awwwards-skills](https://github.com/INSANE0777/awwwards-skills).

## Install

Requires **Node 22.13+**. Pick your agent:

```bash
claude mcp add awwwards -- npx -y awwwards-mcp
codex mcp add awwwards -- npx -y awwwards-mcp
```

Or use the standard `mcpServers` JSON shape in any MCP client:

```json
{
  "mcpServers": {
    "awwwards": { "command": "npx", "args": ["-y", "awwwards-mcp"] }
  }
}
```

The default surface is v2 (15 tools; 16 with Atlas). To go back to the old 45-tool surface, set `AWWWARDS_MCP_PROFILE=full` (or `legacy`) in the server environment and restart; `AWWWARDS_MCP_PROFILE=core` keeps the 14-tool legacy loop.

**Browser tools need a global side-by-side install.** `npx -y awwwards-mcp` is the core, no-browser path: it runs from an isolated cache that does not contain Playwright or ffmpeg-static. For browser captures and analysis, install them together and point your client at the installed command (not `npx`):

```bash
npm install -g awwwards-mcp playwright ffmpeg-static
npm exec --global -- playwright install chromium
```

For Claude Code, Codex, OpenCode, ZCode, pi and other clients, plus the verification walkthrough, update behaviour, troubleshooting, shared Postgres indexing and qualification commands, see the [setup reference](./REFERENCE.md#setup).

## Documentation

- [Reference: tools, setup, indexing, limits and showcase](./REFERENCE.md)
- [Atlas (experimental, opt-in)](./ATLAS.md)
- [Triage playbook](./TRIAGE.md)
- [Contributing](./CONTRIBUTING.md)
- [Changelog](./CHANGELOG.md)
- [Development notes](./README.dev.md)
- [awwwards-skills](https://github.com/INSANE0777/awwwards-skills)

## Skills

Install the nine agent skills from the [awwwards-skills repository](https://github.com/INSANE0777/awwwards-skills):

```bash
npx skills add INSANE0777/awwwards-skills
```

Documented pairing: **`awwwards-mcp@1.25.0` + [`skills-v2026.12.24`](https://github.com/INSANE0777/awwwards-skills/tree/skills-v2026.12.24)**.

## Sponsor

awwwards-mcp is free and MIT-licensed. If it saves you time, you can
[sponsor development on GitHub](https://github.com/sponsors/INSANE0777).
Sponsorship is optional and does not change the licence or the tool contracts.

Cloud infrastructure support by [Vultr](https://www.vultr.com/) · shared memory partner [past.dev](https://past.dev).

## Contributing

PRs welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) first. When live awwwards.com markup changes, parser-drift fixes are the most valuable contribution.

## License

The source code is licensed under the [MIT License](./LICENSE).
