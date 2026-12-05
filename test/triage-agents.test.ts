import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findTriageAgents,
  menuChoice,
  moveSelection,
  pickTriageAgent,
  triageAgentCommand,
  triagePrompt,
  writeTriageSession,
  type TriageAgent,
} from "../src/triage-agents.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "awwwards-agents-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const touch = (name: string) => writeFileSync(join(dir, name), "");

function capture() {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => text };
}

describe("triage agent detection", () => {
  it("finds each supported agent on PATH", () => {
    const names = process.platform === "win32"
      ? ["claude.cmd", "codex.exe", "opencode.cmd"]
      : ["claude", "codex", "opencode"];
    names.forEach(touch);
    const agents = findTriageAgents(dir);
    expect(agents.map((agent) => agent.label)).toEqual(["Claude Code", "Codex", "OpenCode"]);
    expect(agents.every((agent) => agent.bin.startsWith(dir))).toBe(true);
  });

  it("ignores a PowerShell-only shim on Windows", () => {
    if (process.platform === "win32") {
      touch("claude.ps1");
      expect(findTriageAgents(dir)).toEqual([]);
    }
  });

  it("ignores a missing PATH entry and keeps discovery order", () => {
    touch(process.platform === "win32" ? "opencode.cmd" : "opencode");
    const agents = findTriageAgents([join(dir, "absent"), dir].join(process.platform === "win32" ? ";" : ":"));
    expect(agents.map((agent) => agent.id)).toEqual(["opencode"]);
  });
});

describe("triage agent menu", () => {
  it("maps a valid answer and rejects everything else", () => {
    expect(menuChoice("1", 3)).toBe(1);
    expect(menuChoice(" 4 ", 3)).toBe(4);
    for (const answer of ["", "0", "5", "x", "1.5"]) expect(menuChoice(answer, 3)).toBeNull();
  });

  it("returns the picked agent and prints the menu", async () => {
    const { stream, text } = capture();
    const agent: TriageAgent = { id: "codex", label: "Codex", bin: "codex", args: (prompt) => [prompt] };
    const picked = await pickTriageAgent([agent], Readable.from(["2\n"]), stream);
    expect(picked).toBe(agent);
    expect(text()).toContain("1) Print only");
    expect(text()).toContain("2) Codex");
  });

  it("returns null for print-only", async () => {
    const { stream } = capture();
    const agent: TriageAgent = { id: "codex", label: "Codex", bin: "codex", args: (prompt) => [prompt] };
    expect(await pickTriageAgent([agent], Readable.from(["1\n"]), stream)).toBeNull();
  });

  it("wraps the arrow-key selection in both directions", () => {
    expect(moveSelection(0, -1, 3)).toBe(2);
    expect(moveSelection(2, 1, 3)).toBe(0);
    expect(moveSelection(1, 1, 3)).toBe(2);
  });

  it("selects an agent with arrow-down and Enter on a TTY", async () => {
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (mode: boolean) => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    const { stream, text } = capture();
    const agents: TriageAgent[] = [
      { id: "claude", label: "Claude Code", bin: "claude", args: (prompt) => [prompt] },
      { id: "codex", label: "Codex", bin: "codex", args: (prompt) => [prompt] },
    ];
    const picked = pickTriageAgent(agents, input, stream);
    input.write("\x1b[B\x1b[B\r");
    expect((await picked)?.label).toBe("Codex");
    expect(text()).toContain("Print only");
    expect(text()).toContain("Claude Code");
    expect(text()).toContain("❯ Codex");
  });

  it("returns null when the TTY picker is cancelled", async () => {
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (mode: boolean) => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    const { stream } = capture();
    const agents: TriageAgent[] = [{ id: "codex", label: "Codex", bin: "codex", args: (prompt) => [prompt] }];
    const picked = pickTriageAgent(agents, input, stream);
    input.write("\x1b");
    expect(await picked).toBeNull();
  });
});

describe("triage agent command", () => {
  const agent: TriageAgent = { id: "codex", label: "Codex", bin: "C:\\npm\\codex.exe", args: (prompt) => [prompt] };

  it("spawns an executable directly", () => {
    const command = triageAgentCommand(agent, "hello world", "win32");
    expect(command).toEqual({ command: agent.bin, args: ["hello world"] });
  });

  it("routes a cmd shim through cmd.exe with quoted paths", () => {
    const shim = { ...agent, bin: "C:\\Program Files\\npm\\claude.cmd" };
    const command = triageAgentCommand(shim, "read C:\\Users\\A B\\report.md", "win32", "cmd.exe");
    expect(command.command).toBe("cmd.exe");
    expect(command.windowsVerbatimArguments).toBe(true);
    expect(command.args[3]).toContain('"C:\\Program Files\\npm\\claude.cmd"');
    expect(command.args[3]).toContain('"read C:\\Users\\A B\\report.md"');
  });

  it("spawns directly on POSIX and gives OpenCode its run subcommand", () => {
    const opencode = { ...agent, bin: "/usr/bin/opencode", args: (prompt: string) => ["run", prompt] };
    expect(triageAgentCommand(opencode, "hi", "linux")).toEqual({
      command: "/usr/bin/opencode",
      args: ["run", "hi"],
    });
  });

  it("names the report, the playbook and the no-action rules in the prompt", () => {
    const prompt = triagePrompt("/tmp/report.md", "/pkg/playbook.md");
    expect(prompt).toContain("/tmp/report.md");
    expect(prompt).toContain("/pkg/playbook.md");
    expect(prompt).toContain("explicit yes before posting");
    expect(prompt).toContain("commenting on an existing issue");
    expect(prompt).toContain("Ask before editing files");
  });

  it("writes an inspectable session directory with both files", () => {
    const session = writeTriageSession(join(dir, "session"), "# report", "# playbook");
    expect(readFileSync(session.reportPath, "utf8")).toBe("# report");
    expect(readFileSync(session.playbookPath, "utf8")).toBe("# playbook");
  });
});
