import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface as createPromptInterface } from "node:readline/promises";

export type TriageAgent = {
  id: "claude" | "codex" | "opencode";
  label: string;
  bin: string;
  args: (prompt: string) => string[];
};

const AGENTS: TriageAgent[] = [
  { id: "claude", label: "Claude Code", bin: "claude", args: (prompt) => [prompt] },
  { id: "codex", label: "Codex", bin: "codex", args: (prompt) => [prompt] },
  { id: "opencode", label: "OpenCode", bin: "opencode", args: (prompt) => ["run", prompt] },
];

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// Windows prefers a directly spawnable .exe, then the npm .cmd shim. A PowerShell
// shim (.ps1) is skipped: spawning it would need a shell we do not control.
function candidates(bin: string, platform: NodeJS.Platform): string[] {
  return platform === "win32"
    ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`]
    : [bin];
}

export function findTriageAgents(
  pathValue = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = isFile,
): TriageAgent[] {
  const dirs = (pathValue ?? "").split(delimiter).filter(Boolean);
  return AGENTS.flatMap((agent) => {
    for (const dir of dirs) {
      for (const name of candidates(agent.bin, platform)) {
        const full = join(dir, name);
        if (exists(full)) return [{ ...agent, bin: full }];
      }
    }
    return [];
  });
}

export function menuChoice(answer: string, agentCount: number): number | null {
  const value = Number(answer.trim());
  if (!Number.isInteger(value) || value < 1 || value > agentCount + 1) return null;
  return value;
}

export function moveSelection(current: number, delta: number, count: number): number {
  return (current + delta + count) % count;
}

type TtyInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
};

type MenuOption = { label: string };

// Arrow-key picker: redraws in place and resolves on Enter. Esc or Ctrl-C
// leaves the report printed and returns to the shell.
function arrowMenu(
  agents: TriageAgent[],
  input: TtyInput,
  output: NodeJS.WritableStream,
): Promise<TriageAgent | null> {
  const options: MenuOption[] = [{ label: "Print only" }, ...agents];
  const height = options.length + 1;
  let index = 0;

  const draw = (first: boolean) => {
    if (!first) output.write(`\x1b[${height}A`);
    output.write(`\x1b[2KOpen with: ↑/↓ then Enter, Esc to cancel\n`);
    for (const [position, option] of options.entries()) {
      const marker = position === index ? "❯" : " ";
      output.write(`\x1b[2K${marker} ${option.label}\n`);
    }
  };

  return new Promise((resolve) => {
    emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.resume();
    output.write("\x1b[?25l");
    draw(true);

    const finish = (result: TriageAgent | null) => {
      input.setRawMode?.(false);
      input.removeListener("keypress", onKeypress);
      input.pause();
      output.write("\x1b[2K\x1b[?25h");
      resolve(result);
    };

    const onKeypress = (_text: string, key: { name?: string; ctrl?: boolean }) => {
      if (key.name === "up") {
        index = moveSelection(index, -1, options.length);
        draw(false);
      } else if (key.name === "down") {
        index = moveSelection(index, 1, options.length);
        draw(false);
      } else if (key.name === "return" || key.name === "enter") {
        finish(index === 0 ? null : agents[index - 1]);
      } else if (key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c")) {
        finish(null);
      }
    };

    input.on("keypress", onKeypress);
  });
}

// Pipes, CI and non-TTY runners keep the line-based prompt: numbering is the
// only input a stream without raw mode can offer.
async function lineMenu(
  agents: TriageAgent[],
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<TriageAgent | null> {
  const rl = createPromptInterface({ input, output });
  try {
    output.write("\nOpen with:\n  1) Print only\n");
    agents.forEach((agent, index) => output.write(`  ${index + 2}) ${agent.label}\n`));
    for (;;) {
      const answer = await rl.question(`Choice [1-${agents.length + 1}]: `);
      const choice = menuChoice(answer, agents.length);
      if (choice !== null) return choice === 1 ? null : agents[choice - 2];
      output.write(`Enter a number between 1 and ${agents.length + 1}.\n`);
    }
  } finally {
    rl.close();
  }
}

export async function pickTriageAgent(
  agents: TriageAgent[],
  input: TtyInput = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<TriageAgent | null> {
  return input.isTTY && typeof input.setRawMode === "function"
    ? arrowMenu(agents, input, output)
    : lineMenu(agents, input, output);
}

export function triagePrompt(reportPath: string, playbookPath: string): string {
  return [
    "You are triaging an awwwards-mcp problem.",
    `Read the triage report at ${reportPath} and the playbook at ${playbookPath}, and follow the playbook exactly.`,
    "Read local logs and the installed package version, reproduce where you can, and check existing GitHub issues first.",
    "Draft the issue in the repository's bug-form fields, show the complete final text, and get an explicit yes before posting; prefer commenting on an existing issue over opening a duplicate.",
    "Ask before editing files, installing anything, or changing the user's cache.",
  ].join(" ");
}

// One directory per session: an inspectable record of exactly what was shared,
// and a one-line handoff that survives Windows .cmd argv limits.
export function writeTriageSession(dir: string, report: string, playbook: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const reportPath = join(dir, "report.md");
  const playbookPath = join(dir, "playbook.md");
  writeFileSync(reportPath, report, { mode: 0o600 });
  writeFileSync(playbookPath, playbook, { mode: 0o600 });
  return { reportPath, playbookPath };
}

const quoteWin = (arg: string) => (/[\s"]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg);

export type AgentCommand = {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
};

export function triageAgentCommand(
  agent: TriageAgent,
  prompt: string,
  platform: NodeJS.Platform = process.platform,
  comspec = process.env.ComSpec ?? "cmd.exe",
): AgentCommand {
  const args = agent.args(prompt);
  // .cmd/.bat are not executable images; cmd.exe is the only launch path.
  if (platform === "win32" && /\.(cmd|bat)$/i.test(agent.bin)) {
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `""${agent.bin}" ${args.map(quoteWin).join(" ")}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: agent.bin, args };
}

export function spawnTriageAgent(agent: TriageAgent, prompt: string) {
  const { command, args, windowsVerbatimArguments } = triageAgentCommand(agent, prompt);
  return spawnSync(command, args, { stdio: "inherit", windowsVerbatimArguments });
}
