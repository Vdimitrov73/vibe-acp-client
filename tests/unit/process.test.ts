/**
 * Unit tests for src/process (T09).
 *
 * Stub subprocesses are real `node -e` children, so the tests exercise the
 * actual pipe, signal and process-group behavior instead of a mock. Each test
 * either waits for an observed event or polls a bounded deadline; no sleep is
 * used as a synchronization primitive.
 */

import { spawn as spawnChild } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AppError, ConfigError, NotInstalledError, StartupTimeoutError } from "../../src/core/errors.js";
import type { DiscoveryProbe, Platform } from "../../src/core/process.js";
import type { Logger } from "../../src/core/logging.js";
import {
  StderrCapture,
  buildChildEnv,
  vibeHomeDir,
  discoverExecutable,
  installExitGuards,
  installReapOnlyGuard,
  ProcessManager,
  resolveExecutable,
  _buildTaskkillArgs,
  _isProcessAlive,
  _isProcessGroupAlive,
  _killProcessTree,
  type ManagedProcessHandle,
} from "../../src/process/index.js";

// Native temp root on every host (POSIX /tmp/opencode does not exist as
// an absolute path on Windows runners).
const TMP_ROOT = tmpdir();
const NODE = process.execPath;
const HAS_SUBPROCESS_TESTS = process.platform !== "win32";

const managers: ProcessManager[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const manager of managers) {
    manager.killAllSync();
    await manager.shutdownAll("test-cleanup", {
      stdinEndWaitMs: 100,
      termWaitMs: 250,
      killWaitMs: 300,
      postExitDrainMs: 50,
    });
  }
  managers.length = 0;
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

function createManager(logger?: Logger): ProcessManager {
  const manager = new ProcessManager({
    platform: testPlatform(),
    logger,
    startupTimeoutMs: 5_000,
  });
  managers.push(manager);
  return manager;
}

function testPlatform(): Platform {
  if (process.platform === "win32") return "win32";
  if (process.platform === "darwin") return "darwin";
  return "linux";
}

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, `${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

function makeExecutable(path: string, body = "#!/bin/sh\nexit 0\n"): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(5);
  }
}

/** Collects stdout without losing bytes and yields complete lines on demand. */
class OutputCollector {
  private readonly chunks: Buffer[] = [];
  private buffered = "";

  constructor(stream: NodeJS.ReadableStream) {
    stream.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.from(chunk);
      this.chunks.push(buffer);
      this.buffered += buffer.toString("utf8");
    });
  }

  async nextLine(timeoutMs = 5_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.buffered.indexOf("\n");
      if (index >= 0) {
        const line = this.buffered.slice(0, index);
        this.buffered = this.buffered.slice(index + 1);
        return line;
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for a stdout line");
      await delay(5);
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function createLogger(warnings: string[]): Logger {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: (message) => {
      warnings.push(message);
    },
    error: () => undefined,
    child: () => createLogger(warnings),
    flush: async () => undefined,
    destination: join(TMP_ROOT, "process-test.log"),
  };
}

function groupAlive(pid: number): boolean {
  return _isProcessGroupAlive(pid, testPlatform());
}

describe("executable discovery", () => {
  it("finds vibe-acp in a PATH entry and returns an absolute path", async () => {
    // Real-filesystem test: run on the host platform with native temp
    // dirs. Synthetic POSIX semantics are covered by the injected-probe
    // cases below, independently of the host.
    const platform = testPlatform();
    const bin = mkTmp("path-bin");
    const empty = mkTmp("path-empty");
    const executablePath = join(bin, platform === "win32" ? "vibe-acp.exe" : "vibe-acp");
    makeExecutable(executablePath);

    const result = await discoverExecutable(undefined, {
      platform,
      env: { PATH: `${empty}${delimiter}${bin}` },
      cwd: empty,
      knownLocations: [],
    });

    expect(result.found).toBe(true);
    expect(result.executablePath).toBe(executablePath);
    expect(result.source).toBe("path");
    expect(result.platform).toBe(platform);
    expect(result.probes.some((probe) => probe.executable)).toBe(true);
  });

  it("parses a configured absolute path first and a relative path against cwd", async () => {
    const platform = testPlatform();
    const bin = mkTmp("config-bin");
    const exeName = platform === "win32" ? "custom-agent.exe" : "custom-agent";
    const executablePath = join(bin, exeName);
    makeExecutable(executablePath);

    const absolute = await discoverExecutable(executablePath, {
      platform,
      env: { PATH: "" },
      cwd: bin,
      knownLocations: [],
    });
    expect(absolute.source).toBe("config");
    expect(absolute.executablePath).toBe(executablePath);

    const relative = await discoverExecutable(`./${exeName}`, {
      platform,
      env: { PATH: "" },
      cwd: bin,
      knownLocations: [],
    });
    expect(relative.source).toBe("config");
    expect(relative.executablePath).toBe(executablePath);
  });

  it("reports a present-but-not-executable file instead of using it", async () => {
    // Synthetic POSIX case via injected probe: on Windows a real file
    // has no X_OK distinction (Node maps X_OK to existence there), and
    // chmod cannot simulate POSIX executable bits, so the
    // present-but-not-executable contract is pinned here instead of
    // against the host filesystem.
    const candidate = "/ci/bin/vibe-acp";
    const probe = async (entry: string): Promise<DiscoveryProbe> => ({
      path: entry,
      exists: entry === candidate,
      executable: false,
    });

    const result = await discoverExecutable(undefined, {
      platform: "linux",
      env: { PATH: "/ci/bin" },
      cwd: "/ci/work",
      knownLocations: [],
      probe,
    });

    expect(result.found).toBe(false);
    const found = result.probes.find((entry) => entry.path === candidate);
    expect(found).toBeDefined();
    expect(found?.exists).toBe(true);
    expect(found?.executable).toBe(false);
  });

  it("searches win32 PATH entries for vibe-acp.exe using backslash paths", async () => {
    const seen: string[] = [];
    const expected = "C:\\tools\\vibe-acp.exe";
    const probe = async (candidate: string): Promise<DiscoveryProbe> => {
      seen.push(candidate);
      const executable = candidate === expected;
      return { path: candidate, exists: executable, executable };
    };

    const result = await discoverExecutable(undefined, {
      platform: "win32",
      env: { PATH: "C:\\tools" },
      cwd: "C:\\work",
      knownLocations: [],
      probe,
    });

    expect(result.found).toBe(true);
    expect(result.executablePath).toBe(expected);
    expect(result.source).toBe("path");
    expect(seen).toContain("C:\\tools\\vibe-acp.exe");
  });

  it("checks the win32 LOCALAPPDATA install location as a last resort", async () => {
    const expected = "C:\\Users\\tester\\AppData\\Local\\Programs\\vibe\\vibe-acp.exe";
    const probe = async (candidate: string): Promise<DiscoveryProbe> => {
      const executable = candidate === expected;
      return { path: candidate, exists: executable, executable };
    };

    const result = await discoverExecutable(undefined, {
      platform: "win32",
      env: {
        PATH: "C:\\nothing-here",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        USERPROFILE: "C:\\Users\\tester",
      },
      cwd: "C:\\work",
      probe,
    });

    expect(result.found).toBe(true);
    expect(result.executablePath).toBe(expected);
    expect(result.source).toBe("known-location");
  });

  it("checks the win32 APPDATA uv tool installed Scripts path", async () => {
    const expected =
      "C:\\Users\\tester\\AppData\\Roaming\\uv\\tools\\mistral-vibe\\Scripts\\vibe-acp.exe";
    const seen: string[] = [];
    const probe = async (candidate: string): Promise<DiscoveryProbe> => {
      seen.push(candidate);
      const executable = candidate === expected;
      return { path: candidate, exists: executable, executable };
    };

    const result = await discoverExecutable(undefined, {
      platform: "win32",
      env: {
        PATH: "C:\\nothing-here",
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        USERPROFILE: "C:\\Users\\tester",
      },
      cwd: "C:\\work",
      probe,
    });

    expect(result.found).toBe(true);
    expect(result.executablePath).toBe(expected);
    expect(result.source).toBe("known-location");
    expect(seen).toContain(expected);
  });

  it("checks the win32 LOCALAPPDATA uv tool installed Scripts path", async () => {
    const expected =
      "C:\\Users\\tester\\AppData\\Local\\uv\\tools\\mistral-vibe\\Scripts\\vibe-acp.exe";
    const seen: string[] = [];
    const probe = async (candidate: string): Promise<DiscoveryProbe> => {
      seen.push(candidate);
      const executable = candidate === expected;
      return { path: candidate, exists: executable, executable };
    };

    const result = await discoverExecutable(undefined, {
      platform: "win32",
      env: {
        PATH: "C:\\nothing-here",
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        USERPROFILE: "C:\\Users\\tester",
      },
      cwd: "C:\\work",
      probe,
    });

    expect(result.found).toBe(true);
    expect(result.executablePath).toBe(expected);
    expect(result.source).toBe("known-location");
    expect(seen).toContain(expected);
  });

  it("searches caller-supplied known locations for a non-default bare name (N5)", async () => {
    const expected = "/opt/custom-bin/node";
    const probe = async (candidate: string): Promise<DiscoveryProbe> => {
      const executable = candidate === expected;
      return { path: candidate, exists: executable, executable };
    };

    const result = await discoverExecutable("node", {
      platform: "linux",
      env: { PATH: "/nothing-here" },
      cwd: "/work",
      knownLocations: ["/opt/custom-bin"],
      probe,
    });

    expect(result.found).toBe(true);
    expect(result.executablePath).toBe(expected);
    expect(result.source).toBe("known-location");
  });

  it("does not search the default vibe locations for a non-default name", async () => {
    const seen: string[] = [];
    const probe = async (candidate: string): Promise<DiscoveryProbe> => {
      seen.push(candidate);
      return { path: candidate, exists: false, executable: false };
    };

    const result = await discoverExecutable("node", {
      platform: "linux",
      env: { PATH: "/x", HOME: "/home/tester" },
      cwd: "/work",
      probe,
    });

    expect(result.found).toBe(false);
    expect(result.source).toBe("path");
    expect(seen.some((candidate) => candidate.includes("vibe"))).toBe(false);
  });

  it("throws NotInstalledError with official install instructions", async () => {
    const empty = mkTmp("missing-bin");

    let caught: unknown;
    try {
      await resolveExecutable(undefined, {
        platform: testPlatform(),
        env: { PATH: empty },
        cwd: empty,
        knownLocations: [],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(NotInstalledError);
    const error = caught as NotInstalledError;
    expect(error.code).toBe("not-installed");
    expect(error.exitCode).toBe(3);
    expect(error.message).toContain("uv tool install mistral-vibe");
    expect(error.message).toContain("docs.mistral.ai/vibe/code/cli/install-setup");
    expect(error.message).toContain("--vibe-acp");
    expect(error.message).toContain('"binary" option');
    expect(error.message).not.toContain("--exe");
    expect(error.message).toContain(empty);
  });
});

describe("child environment", () => {
  // The child and every reader of its model metadata must agree on the home.
  it.each([
    { platform: "linux", value: "/work/vibe/", child: "/work/vibe", home: "/work/vibe" },
    { platform: "linux", value: "~/vibe", child: "/home/u/vibe", home: "/home/u/vibe" },
    { platform: "linux", value: "~", child: "/home/u", home: "/home/u" },
    { platform: "linux", value: "~other/vibe", child: undefined, home: "/home/u/.vibe" },
    { platform: "linux", value: "rel/vibe", child: undefined, home: "/home/u/.vibe" },
    { platform: "linux", value: "", child: undefined, home: "/home/u/.vibe" },
    { platform: "linux", value: undefined, child: undefined, home: "/home/u/.vibe" },
    { platform: "win32", value: "D:\\vibe", child: "D:\\vibe", home: "D:\\vibe" },
    { platform: "win32", value: "~\\vibe", child: "C:\\u\\vibe", home: "C:\\u\\vibe" },
    { platform: "win32", value: "vibe", child: undefined, home: "C:\\u\\.vibe" },
  ] as const)("resolves VIBE_HOME=$value on $platform for child and reader", (row) => {
    const userHome = row.platform === "win32" ? "C:\\u" : "/home/u";
    const env = { HOME: userHome, USERPROFILE: userHome, VIBE_HOME: row.value };
    expect(buildChildEnv({}, { env, platform: row.platform }).VIBE_HOME).toBe(row.child);
    expect(vibeHomeDir(env, userHome, row.platform)).toBe(row.home);
  });

  it("lets an explicit override replace or remove VIBE_HOME", () => {
    const options = { platform: "linux", env: { HOME: "/home/u", VIBE_HOME: "/a" } } as const;
    expect(buildChildEnv({ VIBE_HOME: "/b" }, options).VIBE_HOME).toBe("/b");
    expect(buildChildEnv({ VIBE_HOME: undefined }, options)).not.toHaveProperty("VIBE_HOME");
  });

  it("passes HOME and PATH through and drops arbitrary parent secrets", () => {
    const env = buildChildEnv(
      { PATH: "/custom/bin", EXTRA_FLAG: "yes" },
      {
        platform: "linux",
        env: {
          HOME: "/home/tester",
          PATH: "/usr/bin",
          SECRET_TOKEN: "parent-secret",
          AWS_SECRET_ACCESS_KEY: "also-secret",
        },
      },
    );

    expect(env.HOME).toBe("/home/tester");
    expect(env.PATH).toBe("/custom/bin");
    expect(env.EXTRA_FLAG).toBe("yes");
    expect(env.SECRET_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it("matches Windows variable names case-insensitively and keeps SystemRoot", () => {
    const env = buildChildEnv(
      {},
      {
        platform: "win32",
        env: {
          Path: "C:\\bin",
          SystemRoot: "C:\\Windows",
          Home: "C:\\Users\\tester",
          SECRET_TOKEN: "x",
        },
      },
    );

    expect(env.PATH).toBe("C:\\bin");
    expect(env.SYSTEMROOT).toBe("C:\\Windows");
    // HOME is part of the documented pass-through contract on Windows
    // too (header: "HOME/PATH plus the platform shims"), matched
    // case-insensitively like every other Windows key.
    expect(env.HOME).toBe("C:\\Users\\tester");
    expect(env.SECRET_TOKEN).toBeUndefined();
  });
});

describe("stderr capture", () => {
  it("joins chunk-split lines and keeps only the byte-capped tail", () => {
    const capture = new StderrCapture(64, 1_024);
    const emitted = [...capture.push("first"), ...capture.push("-half\nsec")];
    emitted.push(...capture.push("ond line\n"));
    expect(emitted).toEqual(["first-half", "second line"]);

    for (let index = 0; index < 50; index += 1) {
      capture.push(`line-${String(index).padStart(2, "0")}: ${"x".repeat(40)}\n`);
    }
    const text = capture.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(64);
    expect(text).toContain("line-49");
  });

  it("truncates a single over-long line and keeps it bounded", () => {
    const capture = new StderrCapture(4_096, 128);
    capture.push(`${"y".repeat(1_000)}\n`);
    const [line] = capture.tail(1);
    expect(line).toBeDefined();
    expect(line?.endsWith("[truncated]")).toBe(true);
    expect(line?.length).toBeLessThan(200);
  });
});

describe("spawn", () => {
  it("passes an argument array verbatim and leaves stdout free of client bytes", async () => {
    const cwd = mkTmp("spawn-args");
    const manager = createManager();
    const script = 'process.stdout.write(JSON.stringify(process.argv.slice(1)) + "\\n"); setInterval(() => {}, 1000);';

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script, "alpha", "beta gamma"],
      cwd,
      startupTimeoutMs: 5_000,
      label: "arg-stub",
    });
    const stdout = new OutputCollector(handle.stdout);

    const line = await stdout.nextLine();
    expect(JSON.parse(line)).toEqual(["alpha", "beta gamma"]);

    await handle.shutdown("test", { stdinEndWaitMs: 200, termWaitMs: 2_000 });
    expect(stdout.text()).toBe(`${line}\n`);
  });

  it("captures stderr, forwards it to the logger, and never mixes it into stdout", async () => {
    const warnings: string[] = [];
    const manager = createManager(createLogger(warnings));
    const cwd = mkTmp("spawn-stderr");
    const script =
      'process.stderr.write("diagnostic one\\n");' +
      'process.stderr.write("diagnostic two\\n");' +
      'process.stdout.write("ready\\n");' +
      "setInterval(() => {}, 1000);";

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script],
      cwd,
      startupTimeoutMs: 5_000,
      label: "stderr-stub",
    });
    const stdout = new OutputCollector(handle.stdout);
    const seen: string[] = [];
    handle.onStderrLine((line) => seen.push(line));

    expect(await stdout.nextLine()).toBe("ready");
    await waitFor(() => handle.stderrTail().length >= 2, "stderr lines");

    expect(handle.stderrTail()).toEqual(["diagnostic one", "diagnostic two"]);
    expect(handle.stderrText()).toContain("diagnostic two");
    expect(seen).toEqual(["diagnostic one", "diagnostic two"]);
    expect(stdout.text()).toBe("ready\n");
    expect(warnings).toContain("diagnostic one");
    expect(warnings).toContain("diagnostic two");

    await handle.shutdown("test", { stdinEndWaitMs: 200, termWaitMs: 2_000 });
  });

  it("rejects a missing executable without leaving a live handle", async () => {
    const cwd = mkTmp("spawn-missing");
    const manager = createManager();

    await expect(
      manager.spawnAgent({
        executable: join(cwd, "not-a-real-binary"),
        args: [],
        cwd,
        startupTimeoutMs: 1_000,
      }),
    ).rejects.toBeInstanceOf(AppError);

    expect(manager.liveCount).toBe(0);
  });

  it("rejects a relative cwd and a non-array args value", async () => {
    const cwd = mkTmp("spawn-invalid");
    const manager = createManager();

    await expect(
      manager.spawnAgent({ executable: NODE, args: [], cwd: "relative/dir" }),
    ).rejects.toBeInstanceOf(ConfigError);

    await expect(
      manager.spawnAgent({
        executable: NODE,
        args: "echo hi" as unknown as string[],
        cwd,
      }),
    ).rejects.toBeInstanceOf(ConfigError);

    expect(manager.liveCount).toBe(0);
  });

  it("keeps parent secrets out of the child environment while passing HOME", async () => {
    const cwd = mkTmp("spawn-env");
    const manager = createManager();
    const script =
      "process.stdout.write(JSON.stringify({" +
      "secret: process.env.PROCESS_TEST_SECRET ?? null," +
      "home: process.env.HOME ?? null" +
      '}) + "\\n"); setInterval(() => {}, 1000);';
    const previous = process.env.PROCESS_TEST_SECRET;
    process.env.PROCESS_TEST_SECRET = "parent-secret";

    try {
      const handle = await manager.spawnAgent({
        executable: NODE,
        args: ["-e", script],
        cwd,
        startupTimeoutMs: 5_000,
      });
      const line = await new OutputCollector(handle.stdout).nextLine();
      const childEnv = JSON.parse(line) as { secret: string | null; home: string | null };
      expect(childEnv.secret).toBeNull();
      expect(childEnv.home).toBe(process.env.HOME ?? null);

      await handle.shutdown("test", { stdinEndWaitMs: 200, termWaitMs: 2_000 });
    } finally {
      if (previous === undefined) delete process.env.PROCESS_TEST_SECRET;
      else process.env.PROCESS_TEST_SECRET = previous;
    }
  });
});

describe("shutdown ladder", () => {
  it("uses stdin EOF first and is idempotent", async () => {
    const cwd = mkTmp("shutdown-eof");
    const manager = createManager();
    const script =
      'process.stdin.on("end", () => process.exit(0));' +
      "process.stdin.resume();" +
      'process.stdout.write("ready\\n");';

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script],
      cwd,
      startupTimeoutMs: 5_000,
    });
    // Wait until the stub installed its "end" listener, so EOF cannot be lost
    // to process startup timing.
    expect(await new OutputCollector(handle.stdout).nextLine()).toBe("ready");

    const report = await handle.shutdown("test", {
      stdinEndWaitMs: 3_000,
      termWaitMs: 500,
      killWaitMs: 500,
      postExitDrainMs: 100,
    });

    expect(report.escalated).toBe("stdin-end");
    expect(report.exit.code).toBe(0);
    expect(report.orphansKilled).toBe(0);
    expect(handle.running).toBe(false);
    expect(handle.crashed).toBe(false);
    expect(_isProcessAlive(handle.pid)).toBe(false);

    const again = await handle.shutdown("test-again", { stdinEndWaitMs: 10 });
    expect(again).toBe(report);
    expect((await manager.shutdown(handle)).escalated).toBe("stdin-end");
    expect(manager.liveCount).toBe(0);
  });

  it.skipIf(!HAS_SUBPROCESS_TESTS)("escalates to SIGTERM for a child that ignores stdin EOF", async () => {
    const cwd = mkTmp("shutdown-term");
    const manager = createManager();
    const script =
      'process.stdin.resume(); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);';

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script],
      cwd,
      startupTimeoutMs: 5_000,
    });
    expect(await new OutputCollector(handle.stdout).nextLine()).toBe("ready");

    const report = await handle.shutdown("test", {
      stdinEndWaitMs: 150,
      termWaitMs: 3_000,
      killWaitMs: 1_000,
      postExitDrainMs: 100,
    });

    expect(report.escalated).toBe("sigterm");
    expect(report.exit.signal).toBe("SIGTERM");
    expect(_isProcessAlive(handle.pid)).toBe(false);
    expect(groupAlive(handle.pid)).toBe(false);
  });

  it.skipIf(!HAS_SUBPROCESS_TESTS)("falls back to SIGKILL when SIGTERM is ignored, with no orphan", async () => {
    const cwd = mkTmp("shutdown-kill");
    const manager = createManager();
    const script =
      'process.on("SIGTERM", () => {});' +
      "process.stdin.resume();" +
      'process.stdout.write("ready\\n");' +
      "setInterval(() => {}, 1000);";

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script],
      cwd,
      startupTimeoutMs: 5_000,
    });
    // "ready" proves the SIGTERM handler is installed before the ladder runs.
    expect(await new OutputCollector(handle.stdout).nextLine()).toBe("ready");

    const report = await handle.shutdown("test", {
      stdinEndWaitMs: 100,
      termWaitMs: 250,
      killWaitMs: 3_000,
      postExitDrainMs: 100,
    });

    expect(report.escalated).toBe("sigkill");
    expect(_isProcessAlive(handle.pid)).toBe(false);
    expect(groupAlive(handle.pid)).toBe(false);
  });

  it("reports a startup timeout with the stderr tail and still kills the tree", async () => {
    const cwd = mkTmp("startup-timeout");
    const manager = createManager();
    const script = 'process.stderr.write("booting slowly\\n"); setInterval(() => {}, 1000);';

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script],
      cwd,
      startupTimeoutMs: 1_500,
      label: "silent-stub",
    });

    // Wait for the diagnostic line so the timeout error can be asserted on its
    // content instead of on a race between node startup and the timer.
    await new Promise<void>((resolve) => {
      handle.onStderrLine(() => {
        resolve();
      });
    });

    let caught: unknown;
    try {
      await handle.waitForStartup();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StartupTimeoutError);
    expect((caught as StartupTimeoutError).detail).toContain("booting slowly");
    expect(handle.startupTimedOut).toBe(true);
    expect(handle.running).toBe(true);

    await handle.shutdown("test", { stdinEndWaitMs: 100, termWaitMs: 2_000 });
    expect(_isProcessAlive(handle.pid)).toBe(false);
  });

  it("detects a crash, rejects startup with the stderr tail, and reports already-exited", async () => {
    const cwd = mkTmp("crash");
    const manager = createManager();
    const script =
      'process.stderr.write("boom: harness runtime missing\\n");' +
      "setTimeout(() => process.exit(1), 20);";

    const handle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", script],
      cwd,
      startupTimeoutMs: 5_000,
      label: "crash-stub",
    });

    const exit = await handle.waitForExit(5_000);
    expect(exit.code).toBe(1);
    expect(exit.signal).toBeNull();
    expect(handle.running).toBe(false);
    expect(handle.crashed).toBe(true);

    let caught: unknown;
    try {
      await handle.waitForStartup();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StartupTimeoutError);
    expect((caught as StartupTimeoutError).detail).toContain("boom");

    const report = await manager.shutdown(handle);
    expect(report.escalated).toBe("already-exited");
    expect(manager.liveCount).toBe(0);
    expect(_isProcessAlive(handle.pid)).toBe(false);
  });

  it("shuts down every live handle through shutdownAll", async () => {
    const cwd = mkTmp("shutdown-all");
    const manager = createManager();
    const script = "process.stdin.resume(); setInterval(() => {}, 1000);";

    const first = await manager.spawnAgent({ executable: NODE, args: ["-e", script], cwd });
    const second = await manager.spawnAgent({ executable: NODE, args: ["-e", script], cwd });
    expect(manager.liveCount).toBe(2);

    const reports = await manager.shutdownAll("test-all", {
      stdinEndWaitMs: 100,
      termWaitMs: 2_000,
      killWaitMs: 1_000,
      postExitDrainMs: 100,
    });

    expect(reports).toHaveLength(2);
    expect(manager.liveCount).toBe(0);
    expect(_isProcessAlive(first.pid)).toBe(false);
    expect(_isProcessAlive(second.pid)).toBe(false);
  });

  it("builds taskkill arguments for the Windows tree kill", () => {
    expect(_buildTaskkillArgs(4_242)).toEqual(["/pid", "4242", "/T", "/F"]);
  });

  it.skipIf(!HAS_SUBPROCESS_TESTS)(
    "kills a detached stub process group through the exported helper",
    async () => {
      const stub = spawnChild(NODE, ["-e", "setInterval(() => {}, 1000);"], {
        stdio: "ignore",
        detached: true,
      });
      const childPid = stub.pid ?? -1;
      try {
        await new Promise<void>((resolve, reject) => {
          stub.once("spawn", () => {
            resolve();
          });
          stub.once("error", reject);
        });
        const exited = new Promise<void>((resolve) => {
          stub.once("exit", () => {
            resolve();
          });
        });

        const killed = await _killProcessTree(childPid, testPlatform(), "SIGKILL");
        expect(killed).toBe(true);
        await exited;

        expect(_isProcessAlive(childPid)).toBe(false);
        expect(_isProcessGroupAlive(childPid, testPlatform())).toBe(false);
      } finally {
        if (childPid > 1) {
          try {
            process.kill(-childPid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    },
  );
});

describe("process-tree containment (N11)", () => {
  const FIXTURE = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "fake-agent",
    "tree-fixture.mjs",
  );

  async function readPidWhenReady(dir: string, name: string): Promise<number> {
    let pid = 0;
    try {
      await waitFor(
        () => {
          try {
            pid = Number.parseInt(readFileSync(join(dir, name), "utf8"), 10);
            return Number.isInteger(pid) && pid > 1;
          } catch {
            return false;
          }
        },
        `${name} in ${dir}`,
        10_000,
      );
    } catch (cause) {
      // Surface the fixture's own spawn/startup diagnostics instead of a
      // bare pid-file timeout, so a runner failure names its cause.
      const details: string[] = [];
      for (const file of [
        "grandchild-spawn-error.txt",
        "child-spawn-error.txt",
        "orphan-child-spawn-error.txt",
      ]) {
        try {
          const text = readFileSync(join(dir, file), "utf8").trim();
          if (text.length > 0) details.push(`${file}: ${text}`);
        } catch {
          // No error file from that role.
        }
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        details.length > 0
          ? `${message}; fixture diagnostics: ${details.join("; ")}`
          : message,
      );
    }
    return pid;
  }

  async function waitDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
    try {
      await waitFor(() => !_isProcessAlive(pid), `pid ${pid} to die`, timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  function cleanupPid(pid: number): void {
    // Test cleanup only - direct kill so a failed expectation never leaks
    // a hanging fixture process into the CI runner.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }

  // Unlike the older shutdown tests these run on win32 too: N11 exists to
  // verify the taskkill tree path on the platform it was written for.
  it("kills the whole intact tree on shutdown (child + grandchild)", async () => {
    const cwd = mkTmp("tree-intact");
    const manager = createManager();
    const handle = await manager.spawnAgent({
      executable: NODE,
      args: [FIXTURE, "tree", cwd],
      cwd,
      startupTimeoutMs: 5_000,
    });
    const childPid = await readPidWhenReady(cwd, "child.pid");
    const grandchildPid = await readPidWhenReady(cwd, "grandchild.pid");
    expect(_isProcessAlive(childPid)).toBe(true);
    expect(_isProcessAlive(grandchildPid)).toBe(true);
    try {
      await handle.shutdown("test-tree", {
        stdinEndWaitMs: 150,
        termWaitMs: 500,
        killWaitMs: 1_000,
        postExitDrainMs: 100,
      });
      expect(await waitDead(childPid)).toBe(true);
      expect(await waitDead(grandchildPid)).toBe(true);
    } finally {
      cleanupPid(childPid);
      cleanupPid(grandchildPid);
    }
  });

  it("orphaned grandchild (intermediate parent exits): reached on POSIX, documented miss on win32", async () => {
    const cwd = mkTmp("tree-orphan");
    const manager = createManager();
    const handle = await manager.spawnAgent({
      executable: NODE,
      args: [FIXTURE, "orphan", cwd],
      cwd,
      startupTimeoutMs: 5_000,
    });
    const childPid = await readPidWhenReady(cwd, "child.pid");
    const grandchildPid = await readPidWhenReady(cwd, "grandchild.pid");
    // The intermediate parent exits on its own; the grandchild is reparented.
    expect(await waitDead(childPid, 10_000)).toBe(true);
    expect(_isProcessAlive(grandchildPid)).toBe(true);
    try {
      await handle.shutdown("test-orphan", {
        stdinEndWaitMs: 150,
        termWaitMs: 500,
        killWaitMs: 1_000,
        postExitDrainMs: 100,
      });
      const grandchildDead = await waitDead(grandchildPid, 3_000);
      if (testPlatform() === "win32") {
        // KNOWN LIMITATION (verified expectation, not a pass): taskkill /T
        // walks the live parent chain, and the reparented grandchild is
        // outside it, so it survives the root's shutdown. Recorded in
        // the PVLPM comparison research (N11) and roadmap sec. 16; do
        // not flip this without a containment change (e.g. Job Objects).
        expect(grandchildDead).toBe(false);
      } else {
        // POSIX: the grandchild shares the root's process group, so the
        // group signal reaches it despite the dead intermediate parent.
        expect(grandchildDead).toBe(true);
      }
    } finally {
      cleanupPid(grandchildPid);
    }
    expect(await waitDead(grandchildPid)).toBe(true);
  });
});

describe("client-crash guards", () => {
  it("installs and removes the signal listeners", () => {
    const manager = createManager();
    const before = process.listenerCount("SIGTERM");

    const detach = manager.installSignalHandlers(async () => undefined);
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    expect(process.listenerCount("SIGINT")).toBeGreaterThan(0);

    detach();
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("installs exit and signal guards and removes them on unsubscribe", () => {
    const manager = createManager();
    const exitsBefore = process.listenerCount("exit");
    const signalsBefore = process.listenerCount("SIGHUP");

    const detach = installExitGuards(manager, { reason: "test-guard" });
    expect(process.listenerCount("exit")).toBe(exitsBefore + 1);
    expect(process.listenerCount("SIGHUP")).toBe(signalsBefore + 1);

    detach();
    expect(process.listenerCount("exit")).toBe(exitsBefore);
    expect(process.listenerCount("SIGHUP")).toBe(signalsBefore);
  });

  it("reapOnly adds the exit reap, never signal handlers or an exit code, and removes cleanly", () => {
    const manager = createManager();
    const exitsBefore = process.listenerCount("exit");
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const sighupBefore = process.listenerCount("SIGHUP");
    const exitCodeBefore = process.exitCode;

    const detach = installReapOnlyGuard(manager);
    expect(process.listenerCount("exit")).toBe(exitsBefore + 1);
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
    expect(process.listenerCount("SIGHUP")).toBe(sighupBefore);
    expect(process.exitCode).toBe(exitCodeBefore);

    detach();
    expect(process.listenerCount("exit")).toBe(exitsBefore);

    // The option and the helper are the same guard; both stay reap-only.
    const detachOption = installExitGuards(manager, { reapOnly: true });
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
    expect(process.listenerCount("SIGHUP")).toBe(sighupBefore);
    expect(process.exitCode).toBe(exitCodeBefore);
    detachOption();
    expect(process.listenerCount("exit")).toBe(exitsBefore);
  });
});

describe("handle contract", () => {
  it("exposes the pipes and a live pid for the ACP layer", async () => {
    const cwd = mkTmp("handle-contract");
    const manager = createManager();
    const handle: ManagedProcessHandle = await manager.spawnAgent({
      executable: NODE,
      args: ["-e", 'process.stdin.resume(); process.stdin.on("data", () => {});'],
      cwd,
      startupTimeoutMs: 2_000,
    });

    expect(handle.pid).toBeGreaterThan(1);
    expect(typeof handle.stdin.write).toBe("function");
    expect(handle.exitInfo).toBeNull();
    expect(handle.startupTimedOut).toBe(false);

    await handle.shutdown("test", { stdinEndWaitMs: 200, termWaitMs: 2_000 });
    expect(handle.exitInfo).not.toBeNull();
  });
});
