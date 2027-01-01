import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolveInstructionSources,
  stripLoadedInstructions,
} from "../../src/instructions.js";
import { promptToTask } from "../../src/prompt.js";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-instructions-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function tree(): {
  cwd: string;
  vibeHome: string;
  configDir: string;
  projectFile: string;
  homeFile: string;
  configFile: string;
} {
  const cwd = join(root, "proj");
  const vibeHome = join(root, "vibe-home");
  const configDir = join(root, "opencode-config");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(vibeHome, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const projectFile = join(cwd, "AGENTS.md");
  const homeFile = join(vibeHome, "AGENTS.md");
  const configFile = join(configDir, "AGENTS.md");
  writeFileSync(projectFile, "project rules\n");
  writeFileSync(homeFile, "user rules\n");
  writeFileSync(configFile, "config rules\n");
  return { cwd, vibeHome, configDir, projectFile, homeFile, configFile };
}

function envFor(t: ReturnType<typeof tree>) {
  return {
    VIBE_HOME: t.vibeHome,
    OPENCODE_CONFIG_DIR: t.configDir,
    XDG_CONFIG_HOME: join(root, "xdg"),
  };
}

function block(path: string, body: string): string {
  return `Instructions from: ${path}\n${body}`;
}

describe("stripLoadedInstructions", () => {
  it("strips the project file only when trust is proven", () => {
    const t = tree();
    const text = `${block(t.projectFile, "project rules\n")}\nkeep me`;
    const trusted = resolveInstructionSources(t.cwd, "trusted", envFor(t), root);
    expect(stripLoadedInstructions(text, trusted)).toBe("keep me");

    const untrusted = resolveInstructionSources(t.cwd, "untrusted", envFor(t), root);
    expect(stripLoadedInstructions(text, untrusted)).toBe(text);

    const unknown = resolveInstructionSources(t.cwd, undefined, envFor(t), root);
    expect(stripLoadedInstructions(text, unknown)).toBe(text);

    const sessionTrust = resolveInstructionSources(t.cwd, "session", envFor(t), root);
    expect(stripLoadedInstructions(text, sessionTrust)).toBe(text);
  });

  it("strips the VIBE_HOME file on content match alone", () => {
    const t = tree();
    const text = `${block(t.homeFile, "user rules\n")}\nkeep me`;
    const sources = resolveInstructionSources(t.cwd, undefined, envFor(t), root);
    expect(stripLoadedInstructions(text, sources)).toBe("keep me");
  });

  it("ignores a relative VIBE_HOME, which the child never receives", () => {
    const t = tree();
    const sources = resolveInstructionSources(
      t.cwd,
      undefined,
      { VIBE_HOME: "../vibe-home" },
      join(root, "home"),
    );
    expect(sources.vibeHome).toBe(join(root, "home", ".vibe"));
    const text = `Instructions from: ${t.homeFile}\n${readFileSync(t.homeFile, "utf8")}`;
    expect(stripLoadedInstructions(text, sources)).toBe(text);
  });

  it("keeps blocks whose content no longer matches the file", () => {
    const t = tree();
    const text = `${block(t.projectFile, "edited since OpenCode read it\n")}\nkeep me`;
    const sources = resolveInstructionSources(t.cwd, "trusted", envFor(t), root);
    expect(stripLoadedInstructions(text, sources)).toBe(text);
  });

  it("keeps parent, config-dir and non-AGENTS blocks unchanged", () => {
    const t = tree();
    const parent = join(root, "AGENTS.md");
    writeFileSync(parent, "parent rules\n");
    const claude = join(t.cwd, "CLAUDE.md");
    writeFileSync(claude, "claude rules\n");
    const text = [
      block(parent, "parent rules\n"),
      block(t.configFile, "config rules\n"),
      block(claude, "claude rules\n"),
    ].join("\n");
    const sources = resolveInstructionSources(t.cwd, "trusted", envFor(t), root);
    expect(stripLoadedInstructions(text, sources)).toBe(text);
  });

  it("tolerates CRLF and BOM spellings of the file content", () => {
    const t = tree();
    writeFileSync(t.projectFile, "line one\r\nline two\r\n");
    const text = `${block(t.projectFile, "line one\nline two\n")}\nkeep me`;
    const sources = resolveInstructionSources(t.cwd, "trusted", envFor(t), root);
    expect(stripLoadedInstructions(text, sources)).toBe("keep me");
  });
});

describe("promptToTask with instruction sources", () => {
  it("seeds with the identity note and without the duplicated project file", () => {
    const t = tree();
    const sources = resolveInstructionSources(t.cwd, "trusted", envFor(t), root);
    const task = promptToTask(
      [
        {
          role: "system",
          content: `${block(t.projectFile, "project rules\n")}\nOther system text.`,
        },
        { role: "user", content: [{ type: "text", text: "do it" }] },
      ],
      undefined,
      sources,
    );
    expect(task).toContain("running inside OpenCode");
    expect(task).toContain("Other system text.");
    expect(task).not.toContain("project rules");
    expect(task).toContain("User: do it");
  });
});
