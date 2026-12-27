/**
 * CLI mode dispatch: what `main` hands to `--check`, the refused flag
 * combination, and the check's own use of the budget it receives.
 */

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpClient } from "../../src/acp/index.js";
import { main } from "../../src/cli/main.js";

const { runCheckMock } = vi.hoisted(() => ({
  runCheckMock: vi.fn(async (_options: { readonly timeoutMs?: number }) => ({ exitCode: 0 })),
}));
vi.mock("../../src/cli/check.js", () => ({ runCheck: runCheckMock }));

const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");

let dir = "";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-main-")));
  vi.stubEnv("VIBE_ACP_CLIENT_CONFIG_DIR", dir);
  vi.stubEnv("VIBE_ACP_CLIENT_VIBE_ACP", "");
  vi.stubEnv("OPENCODE_CONFIG_DIR", dir);
  runCheckMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("main --check", () => {
  it("forwards the configured startupTimeoutMs", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ startupTimeoutMs: 90_000 }));

    await expect(main([dir, "--check"])).resolves.toBe(0);

    expect(runCheckMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 90_000 }));
  });

  it("rejects --refresh-catalog alongside it and touches nothing", async () => {
    const cache = join(dir, "vibe-agent-catalog.json");
    writeFileSync(cache, "{}");
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });

    await expect(main(["--check", "--refresh-catalog"])).resolves.toBe(2);

    expect(stderr).toContain("--check and --refresh-catalog cannot be combined");
    expect(existsSync(cache)).toBe(true);
    expect(runCheckMock).not.toHaveBeenCalled();
  });
});

describe("runCheck budget", () => {
  it("reaches the ACP initialize handshake, beyond the client's 45 s default", async () => {
    const { runCheck } =
      await vi.importActual<typeof import("../../src/cli/check.js")>("../../src/cli/check.js");
    const budgets: unknown[] = [];
    const start = AcpClient.prototype.start;
    vi.spyOn(AcpClient.prototype, "start").mockImplementation(function (this: AcpClient) {
      budgets.push(
        (this as unknown as { options: { startupTimeoutMs?: number } }).options.startupTimeoutMs,
      );
      return start.call(this);
    });

    const result = await runCheck({
      projectDir: dir,
      executablePath: process.execPath,
      args: [FAKE_AGENT],
      timeoutMs: 90_000,
      stdout: () => undefined,
    });

    expect(result.exitCode).toBe(0);
    expect(budgets).toEqual([90_000]);
  });
});
