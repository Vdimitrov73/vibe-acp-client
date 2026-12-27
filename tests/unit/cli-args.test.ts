/**
 * Unit tests for the CLI argv parser (task T16).
 *
 * Each case targets one failure mode: a silently swallowed unknown flag, a
 * lost env override, an agent arg parsed as our flag, or a project dir that is
 * not resolved to its realpath (which would break the ACP cwd contract).
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { UsageError } from "../../src/core/errors.js";
import { ENV_EXE, parseArgs, parseArgv, usageText } from "../../src/cli/args.js";

const ROOT = mkdtempSync(join(tmpdir(), "cli-args-"));
const CWD = realpathSync(ROOT);
const PROJECT = join(CWD, "project");
const REAL_TARGET = join(CWD, "real-target");
mkdirSync(PROJECT);
mkdirSync(REAL_TARGET);
symlinkSync(REAL_TARGET, join(CWD, "link-project"));
writeFileSync(join(CWD, "not-a-dir.txt"), "x");

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

function usageError(fn: () => unknown): UsageError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    if (error instanceof UsageError) return error;
    throw error;
  }
  throw new Error("expected a UsageError");
}

describe("parseArgv", () => {
  it("defaults to interactive mode, the configured cwd project and no overrides", async () => {
    const options = await parseArgs([], { cwd: CWD, env: {} });

    expect(options.mode).toBe("interactive");
    expect(options.projectDir).toBe(CWD);
    expect(options.exePathOverride).toBeUndefined();
    expect(options.agentArgs).toEqual([]);
    expect(options.help).toBe(false);
    expect(options.version).toBe(false);
  });

  it("resolves a relative projectDir against the caller cwd", async () => {
    const options = await parseArgs(["project"], { cwd: CWD, env: {} });
    expect(options.projectDir).toBe(PROJECT);
  });

  it("resolves a symlinked projectDir to its realpath", async () => {
    const options = await parseArgs(["link-project"], { cwd: CWD, env: {} });
    expect(options.projectDir).toBe(realpathSync(REAL_TARGET));
  });

  it("selects diagnostic mode for --check", async () => {
    const options = await parseArgs(["project", "--check"], { cwd: CWD, env: {} });
    expect(options.mode).toBe("check");
    expect(options.projectDir).toBe(PROJECT);
  });

  it("selects the refresh-catalog mode without requiring a project directory", async () => {
    const options = await parseArgs(["--refresh-catalog", "/definitely/not/here"], {
      cwd: CWD,
      env: {},
    });
    expect(options.mode).toBe("refresh-catalog");
    expect(options.projectDir).toBe(CWD);
  });

  it("rejects --check together with --refresh-catalog instead of dropping --check", () => {
    for (const argv of [["--check", "--refresh-catalog"], ["--refresh-catalog", "--check"]]) {
      const error = usageError(() => parseArgv(argv, {}));
      expect(error.exitCode).toBe(2);
      expect(error.message).toContain("cannot be combined");
    }
  });

  it("accepts --vibe-acp in both value and equals forms", async () => {
    expect(parseArgv(["--vibe-acp", "/opt/vibe-acp"], {}).exePathOverride).toBe("/opt/vibe-acp");
    expect(parseArgv(["--vibe-acp=/opt/vibe-acp"], {}).exePathOverride).toBe("/opt/vibe-acp");
  });

  it("lets the flag override the env executable", () => {
    const parsed = parseArgv(["--vibe-acp", "/flag"], { [ENV_EXE]: "/env" });
    expect(parsed.exePathOverride).toBe("/flag");
  });

  it("uses the env executable when the flag is absent", () => {
    const parsed = parseArgv([], { [ENV_EXE]: " /env " });
    expect(parsed.exePathOverride).toBe("/env");
  });

  it("ignores an empty env executable", () => {
    const parsed = parseArgv([], { [ENV_EXE]: "   " });
    expect(parsed.exePathOverride).toBeNull();
  });

  it("treats everything after -- as agent args, never as our flags", async () => {
    const options = await parseArgs(
      ["--check", "--", "--scenario", "log-requests", "--vibe-acp", "nope"],
      { cwd: CWD, env: {} },
    );

    expect(options.mode).toBe("check");
    expect(options.exePathOverride).toBeUndefined();
    expect(options.agentArgs).toEqual(["--scenario", "log-requests", "--vibe-acp", "nope"]);
  });

  it("rejects an unknown option with a usage error (exit code 2)", () => {
    const error = usageError(() => parseArgv(["--nope"], {}));
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("--nope");
  });

  it("rejects --vibe-acp without a value", () => {
    usageError(() => parseArgv(["--vibe-acp"], {}));
    usageError(() => parseArgv(["--vibe-acp", "--check"], {}));
  });

  it("rejects a second projectDir argument", () => {
    usageError(() => parseArgv(["project", "other"], {}));
  });

  it("reports a missing project directory instead of spawning from it", async () => {
    await expect(parseArgs(["missing-dir"], { cwd: CWD, env: {} })).rejects.toBeInstanceOf(
      UsageError,
    );
  });

  it("rejects a file used as the project directory", async () => {
    await expect(
      parseArgs(["not-a-dir.txt"], { cwd: CWD, env: {} }),
    ).rejects.toThrow(/not a directory/);
  });

  it("lets --help bypass directory resolution", async () => {
    const options = await parseArgs(["--help", "/definitely/not/here"], { cwd: CWD, env: {} });
    expect(options.help).toBe(true);
  });

  it("lets --version bypass directory resolution", async () => {
    const options = await parseArgs(["/definitely/not/here", "--version"], { cwd: CWD, env: {} });
    expect(options.version).toBe(true);
  });
});

describe("usageText", () => {
  it("documents projectDir, --check and the executable override", () => {
    const text = usageText("9.9.9");
    expect(text).toContain("vibe-acp-client 9.9.9");
    expect(text).toContain("[projectDir]");
    expect(text).toContain("--check");
    expect(text).toContain("--vibe-acp <path>");
    expect(text).toContain("--refresh-catalog");
    expect(text).toContain(ENV_EXE);
    expect(text).toContain("Exit codes:");
  });
});
