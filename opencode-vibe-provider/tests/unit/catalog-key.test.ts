/**
 * The server (index.ts) and TUI (tui.ts) entrypoints share one catalogue cache
 * file. Different keys would make each invalidate the other's row, so both are
 * driven through real discovery here and the written keys compared.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverModels, type DiscoveryDeps } from "../../src/discovery.js";
import { createProviderPlugin } from "../../src/index.js";
import { createTuiPlugin } from "../../src/tui.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

let dir = "";
let binary = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-catalog-key-"));
  // A resolvable vibe-acp on PATH: without one neither side has a path to disagree on.
  binary = join(dir, process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp");
  writeFileSync(binary, "");
  chmodSync(binary, 0o755);
  vi.stubEnv("PATH", dir);
  vi.stubEnv("VIBE_HOME", dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function writtenKey(path: string): string {
  return (JSON.parse(readFileSync(path, "utf8")) as { key: string }).key;
}

function serverContext() {
  const registration = async () => ({ dispose: async () => undefined });
  return {
    options: {},
    provider: { reload: async () => undefined, transform: registration },
    aisdk: { hook: registration },
    session: { hook: registration, get: async () => ({ location: { directory: dir } }) },
    permission: { assert: async () => undefined },
    event: { subscribe: async function* () {} },
  };
}

describe("catalogue cache key", () => {
  it.each([
    ["the default resolution chain", false],
    ["a configured binary", true],
  ])("is identical for server and TUI with %s", async (_name, configured) => {
    const settingsPath = join(dir, "vibe-agent.json");
    writeFileSync(
      settingsPath,
      JSON.stringify({
        prestart: false,
        startupTimeoutMs: 61_000,
        ...(configured ? { binary } : {}),
      }),
    );
    const serverCache = join(dir, "server-catalog.json");
    const tuiCache = join(dir, "tui-catalog.json");
    let serverDeps: DiscoveryDeps | undefined;
    let tuiDeps: DiscoveryDeps | undefined;

    const serverStub = makeStubCreateAgent();
    const cleanupServer = await createProviderPlugin({
      settingsPath,
      catalogCachePath: serverCache,
      sessionStorePath: join(dir, "sessions.json"),
      attachmentDir: join(dir, "attachments"),
      projectDir: dir,
      createAgent: serverStub.createAgent,
      discover: (deps) => {
        serverDeps = deps;
        return discoverModels(deps);
      },
    }).setup(serverContext() as never);

    const tuiStub = makeStubCreateAgent();
    let tuiRun: Promise<unknown> | undefined;
    const cleanupTui = await createTuiPlugin({
      settingsPath,
      catalogCachePath: tuiCache,
      projectDir: dir,
      discover: (deps) => {
        tuiDeps = deps;
        const run = discoverModels({ ...deps, createAgent: tuiStub.createAgent });
        tuiRun = run;
        return run;
      },
    }).setup({ options: {}, ui: { toast: { show: () => undefined } } } as never);
    await vi.waitFor(() => expect(tuiRun).toBeDefined());
    await tuiRun;

    expect(writtenKey(tuiCache)).toBe(writtenKey(serverCache));
    expect((JSON.parse(writtenKey(serverCache)) as { binaryPath: string }).binaryPath).toBe(
      resolve(binary),
    );
    // Both callers thread the startup budget and a teardown signal.
    expect(serverDeps?.startupTimeoutMs).toBe(61_000);
    expect(tuiDeps?.startupTimeoutMs).toBe(61_000);
    expect(serverDeps?.trackAgent).toBeTypeOf("function");

    expect(serverDeps?.signal?.aborted).toBe(false);
    expect(tuiDeps?.signal?.aborted).toBe(false);
    await cleanupServer?.();
    await cleanupTui?.();
    expect(serverDeps?.signal?.aborted).toBe(true);
    expect(tuiDeps?.signal?.aborted).toBe(true);
  });
});
