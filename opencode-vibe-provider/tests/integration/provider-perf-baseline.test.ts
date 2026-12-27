/**
 * Offline baseline performance and bottleneck reproduction tests through the
 * actual provider plugin (`createProviderPlugin` -> `VibeLanguageModel` ->
 * `SessionRegistry` -> `vibe-acp-client/vibe` -> `tests/fake-agent/fake-agent.mjs`).
 *
 * Uses short configurable fake delays so the suite runs quickly without
 * repeating 7-second waits. Separate realistic-delay benchmark runs live in
 * `scripts/perf-baseline-bench.mjs`.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createVibeAgent, type VibeAgent, type VibeCoreOptions } from "vibe-acp-client/vibe";
import { catalogCacheIdentity, discoverModels } from "../../src/discovery.js";
import { createProviderPlugin } from "../../src/index.js";
import { PACKAGE_NAME } from "../../src/publish.js";
import {
  isPerfRecord,
  parsePerfRecordLine,
  type PerfRecord,
  type SparePerfRecord,
  type TurnPerfRecord,
} from "../../src/turn-trace.js";

const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const savedEnv: Record<string, string | undefined> = {};
let sharedCacheDir = "";
let sharedCacheFile = "";

const MANAGED_ENV = [
  "VIBE_ACP_PERF_TRACE",
  "VIBE_HOME",
  "OPENCODE_CONFIG_DIR",
] as const;

function setManagedEnv(
  overrides: Partial<Record<(typeof MANAGED_ENV)[number], string | undefined>>,
): void {
  for (const key of MANAGED_ENV) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    const next = overrides[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
}

function restoreManagedEnv(): void {
  for (const key of MANAGED_ENV) {
    if (!(key in savedEnv)) continue;
    const prev = savedEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    delete savedEnv[key];
  }
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeAll(async () => {
  // Build one real catalog cache via discoverModels() in an isolated temp dir
  // so every test starts from a realistic warm catalog cache and child_start
  // counts isolate spare + turn children.
  sharedCacheDir = mkdtempSync(join(tmpdir(), "vibe-perf-shared-cache-"));
  const sharedVibeHome = join(sharedCacheDir, "vibe-home");
  const sharedProject = join(sharedCacheDir, "project");
  mkdirSync(sharedVibeHome, { recursive: true });
  mkdirSync(sharedProject, { recursive: true });
  sharedCacheFile = join(sharedCacheDir, "catalog.json");
  setManagedEnv({
    VIBE_HOME: sharedVibeHome,
    OPENCODE_CONFIG_DIR: sharedCacheDir,
  });
  const discovery = await discoverModels({
    projectDir: sharedProject,
    executablePath: process.execPath,
    agentArgs: [FAKE_AGENT, "--scenario", "model", "--scenario", "thinking"],
    minVersion: null,
    cachePath: sharedCacheFile,
    ...(await catalogCacheIdentity(process.execPath)),
  });
  expect(discovery.kind).toBe("ok");
  restoreManagedEnv();
});

afterAll(() => {
  if (sharedCacheDir.length > 0) {
    rmSync(sharedCacheDir, { recursive: true, force: true });
  }
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
  restoreManagedEnv();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readJsonl<T = Record<string, unknown>>(path: string): T[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

function readPerfRecords(path: string): PerfRecord[] {
  try {
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0);
    const out: PerfRecord[] = [];
    for (const line of lines) {
      const parsed = parsePerfRecordLine(line);
      if (parsed !== null) out.push(parsed);
    }
    return out;
  } catch {
    return [];
  }
}

function fakeAgentProcesses(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("pgrep", ["-f", "fake-agent.mjs"], { shell: false });
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve(0));
    child.on("exit", (code) => {
      resolve(code === 0 ? out.split("\n").filter((line) => line.trim().length > 0).length : 0);
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function waitForFakeAgentCount(maxCount: number, timeoutMs = 5_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const count = await fakeAgentProcesses();
    if (count <= maxCount || Date.now() > deadline) return count;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

interface FakeDelays {
  readonly initMs?: number;
  readonly sessionNewMs?: number;
  readonly setConfigMs?: number;
  readonly billingMs?: number;
  readonly firstEventMs?: number;
  readonly firstTextMs?: number;
  readonly configEchoMs?: number;
}

interface HarnessOptions {
  readonly scenarios: readonly string[];
  readonly prestart?: boolean;
  readonly concurrency?: number;
  readonly sessionCwd?: string;
  readonly delays?: FakeDelays;
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
}

async function startProviderHarness(opts: HarnessOptions) {
  const root = makeTempDir("vibe-perf-harness-");
  const projectDir = makeTempDir("vibe-perf-proj-");
  const sessionCwd = opts.sessionCwd ?? projectDir;
  const vibeHome = join(sharedCacheDir, "vibe-home");
  const configDir = join(root, "opencode-config");
  mkdirSync(configDir, { recursive: true });
  const settingsFile = join(configDir, "vibe-agent.json");
  const cacheFile = join(configDir, "catalog.json");
  const storeFile = join(configDir, "sessions.json");
  const attachDir = join(configDir, "attachments");
  const perfFile = join(root, "perf.jsonl");
  const eventsFile = join(root, "fake-events.jsonl");
  const logFile = join(root, "fake-log.jsonl");

  copyFileSync(sharedCacheFile, cacheFile);

  const delays = opts.delays ?? {};
  const agentArgs = [
    FAKE_AGENT,
    ...opts.scenarios.flatMap((s) => ["--scenario", s]),
    "--events-file",
    eventsFile,
    "--log-file",
    logFile,
    ...(delays.initMs !== undefined ? ["--init-delay-ms", String(delays.initMs)] : []),
    ...(delays.sessionNewMs !== undefined
      ? ["--session-new-delay-ms", String(delays.sessionNewMs)]
      : []),
    ...(delays.setConfigMs !== undefined
      ? ["--set-config-delay-ms", String(delays.setConfigMs)]
      : []),
    ...(delays.billingMs !== undefined ? ["--billing-delay-ms", String(delays.billingMs)] : []),
    ...(delays.firstEventMs !== undefined
      ? ["--first-event-delay-ms", String(delays.firstEventMs)]
      : []),
    ...(delays.firstTextMs !== undefined
      ? ["--first-text-delay-ms", String(delays.firstTextMs)]
      : []),
    ...(delays.configEchoMs !== undefined
      ? ["--config-echo-delay-ms", String(delays.configEchoMs)]
      : []),
  ];

  writeFileSync(
    settingsFile,
    JSON.stringify({
      binary: process.execPath,
      args: agentArgs,
      minVersion: null,
      prestart: opts.prestart ?? true,
      concurrency: opts.concurrency ?? 2,
      elicitationTransport: "plugin",
    }),
    "utf8",
  );

  setManagedEnv({
    VIBE_HOME: vibeHome,
    OPENCODE_CONFIG_DIR: configDir,
    VIBE_ACP_PERF_TRACE: perfFile,
  });

  const hooks: Array<{ name: string; callback: (event: never) => unknown }> = [];
  const ctx = {
    options: {},
    provider: {
      reload: vi.fn(async () => undefined),
      transform: vi.fn(async (callback: (editor: unknown) => void) => {
        callback({
          add: () => undefined,
          list: () => [],
          get: () => undefined,
          update: () => undefined,
          remove: () => undefined,
          models: { set: () => undefined, update: () => undefined, remove: () => undefined },
        });
        return { dispose: async () => undefined };
      }),
    },
    aisdk: {
      hook: vi.fn(async (name: string, callback: never) => {
        hooks.push({ name, callback });
        return { dispose: async () => undefined };
      }),
    },
    session: {
      hook: vi.fn(async (name: string, callback: never) => {
        hooks.push({ name, callback });
        return { dispose: async () => undefined };
      }),
      get: vi.fn(async () => ({ location: { directory: sessionCwd } })),
    },
    permission: { assert: vi.fn(async () => undefined) },
    event: {
      subscribe: vi.fn(async function* () {
        // No host events needed for these tests.
      }),
    },
  };

  const plugin = createProviderPlugin({
    projectDir,
    settingsPath: settingsFile,
    catalogCachePath: cacheFile,
    sessionStorePath: storeFile,
    attachmentDir: attachDir,
    ...(opts.createAgent === undefined ? {} : { createAgent: opts.createAgent }),
  });
  const teardown = (await (plugin as unknown as {
    setup(context: unknown): Promise<() => Promise<void>>;
  }).setup(ctx)) as () => Promise<void>;
  cleanups.push(teardown);

  const sdkHook = hooks.find((h) => h.name === "sdk")?.callback as
    | ((event: { package: string; sdk?: { languageModel(id: string): LanguageModelV3 } }) => void)
    | undefined;
  const reqHook = hooks.find((h) => h.name === "model.request")?.callback as
    | ((event: { sessionID: string; agent: string; headers: Record<string, string> }) => Promise<void>)
    | undefined;
  expect(sdkHook).toBeDefined();
  expect(reqHook).toBeDefined();

  const sdkEvent: { package: string; sdk?: { languageModel(id: string): LanguageModelV3 } } = {
    package: PACKAGE_NAME,
  };
  sdkHook?.(sdkEvent);
  const sdk = sdkEvent.sdk!;

  const runTurn = async (params: {
    readonly sessionID: string;
    readonly modelId: string;
    readonly messages: readonly string[];
    readonly thinking?: string;
    readonly abortSignal?: AbortSignal;
  }): Promise<{ readonly parts: LanguageModelV3StreamPart[]; readonly text: string }> => {
    const headers: Record<string, string> = {
      "x-opencode-session-id": params.sessionID,
    };
    await reqHook?.({ sessionID: params.sessionID, agent: "build", headers });
    const model = sdk.languageModel(params.modelId);
    const prompt = params.messages.map((text) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
    }));
    const { stream } = await model.doStream({
      prompt,
      headers,
      ...(params.abortSignal === undefined ? {} : { abortSignal: params.abortSignal }),
      ...(params.thinking === undefined
        ? {}
        : { providerOptions: { "vibe-agent": { thinking: params.thinking } } }),
    });
    const parts: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }
    const text = parts
      .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    return { parts, text };
  };

  return {
    root,
    projectDir,
    sessionCwd,
    perfFile,
    eventsFile,
    logFile,
    runTurn,
    teardown,
    perfRecords: () => readPerfRecords(perfFile),
    turnPerfs: () => readPerfRecords(perfFile).filter((r): r is TurnPerfRecord => r.kind === "turn"),
    sparePerfs: () => readPerfRecords(perfFile).filter((r): r is SparePerfRecord => r.kind === "spare"),
    events: () => readJsonl(eventsFile),
  };
}

describe("offline provider performance baseline (actual provider + fake-agent)", () => {
  it("Case A: matching-cwd caller arriving mid-warm coalesces and adopts the warming spare without double-spawning", async () => {
    const before = await fakeAgentProcesses();
    const h = await startProviderHarness({
      scenarios: ["stream", "model", "thinking"],
      delays: {
        initMs: 350,
        sessionNewMs: 30,
        setConfigMs: 20,
        billingMs: 20,
        firstEventMs: 15,
        firstTextMs: 25,
      },
    });

    // Wait briefly so the warming spare is actively mid-initialize, then send Turn 1.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const res = await h.runTurn({
      sessionID: "ses-case-a-secret-id",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["CANARY-PROMPT-DO-NOT-LOG"],
    });
    expect(res.text).toContain("Hello from the fake agent.");

    const turns = h.turnPerfs();
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.spareState).toBe("adopted_warming");
    expect(turn.reason).toBe("adopted_prewarm");
    expect(turn.replacementSpareTriggered).toBe(true);
    expect(turn.modelWrites).toBe(1);
    expect(turn.thinkingWrites).toBe(1);
    expect(turn.allowanceCheckCount).toBe(1);
    // Stream emits agent_thought_chunk before first non-empty text chunk.
    expect(turn.firstEventCategory).toBe("thought");
    expect(turn.promptDispatchToFirstEventMs).not.toBeNull();
    expect(turn.promptDispatchToFirstTextMs).not.toBeNull();
    expect(turn.promptDispatchToFirstTextMs!).toBeGreaterThan(
      turn.promptDispatchToFirstEventMs!,
    );
    expect(turn.firstTextToForwardMs).not.toBeNull();

    // Only 1 session_new occurred (on the adopted warming spare); total children
    // after the post-adoption replacement warm finishes is 2 (1 adopted + 1 replacement).
    expect(h.events().filter((e) => e["event"] === "session_new")).toHaveLength(1);
    await waitFor(() => h.sparePerfs().filter((s) => s.event === "warm_ready").length >= 2);
    expect(h.events().filter((e) => e["event"] === "child_start")).toHaveLength(2);

    // Privacy check: no prompt, session ID, model name, or path in perf JSONL.
    const rawPerf = readFileSync(h.perfFile, "utf8");
    expect(rawPerf).not.toContain("CANARY-PROMPT-DO-NOT-LOG");
    expect(rawPerf).not.toContain("ses-case-a-secret-id");
    expect(rawPerf).not.toContain("fake-model-a");
    expect(rawPerf).not.toContain(h.projectDir);
    for (const line of rawPerf.trim().split("\n")) {
      expect(isPerfRecord(JSON.parse(line))).toBe(true);
    }

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Case B: first request after matching-cwd spare is ready adopts it with 0ms spawn and triggers replacement warm", async () => {
    const before = await fakeAgentProcesses();
    const h = await startProviderHarness({
      scenarios: ["stream", "model", "thinking"],
      delays: {
        initMs: 200,
        sessionNewMs: 25,
        setConfigMs: 15,
        billingMs: 15,
      },
    });

    await waitFor(() => h.sparePerfs().some((s) => s.event === "warm_ready"));

    const res = await h.runTurn({
      sessionID: "ses-case-b",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["hello from case b"],
    });
    expect(res.text).toContain("Hello from the fake agent.");

    const turns = h.turnPerfs();
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.spareState).toBe("adopted_ready");
    expect(turn.reason).toBe("adopted_prewarm");
    expect(turn.childSpawnInitMs).toBe(0);
    expect(turn.replacementSpareTriggered).toBe(true);

    // Wait for the replacement spare triggered on adoption to finish warming.
    await waitFor(() => h.sparePerfs().filter((s) => s.event === "warm_ready").length >= 2);
    const childStarts = h.events().filter((e) => e["event"] === "child_start");
    expect(childStarts).toHaveLength(2);

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Case C: no usable spare (prestart=false) and different-cwd spare both cold-spawn", async () => {
    const before = await fakeAgentProcesses();

    // C1: prestart disabled.
    const hNoSpare = await startProviderHarness({
      scenarios: ["default", "model", "thinking"],
      prestart: false,
      delays: { initMs: 180 },
    });
    await hNoSpare.runTurn({
      sessionID: "ses-case-c1",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["no spare"],
    });
    const turnC1 = hNoSpare.turnPerfs()[0]!;
    expect(turnC1.spareState).toBe("prestart_disabled");
    expect(turnC1.reason).toBe("created_initial");
    expect(turnC1.childSpawnInitMs).toBeGreaterThanOrEqual(170);
    expect(turnC1.replacementSpareTriggered).toBe(false);
    expect(hNoSpare.events().filter((e) => e["event"] === "child_start")).toHaveLength(1);
    await hNoSpare.teardown();
    cleanups.pop();

    // C2: ready spare warmed for projectDir, request runs in different sessionCwd.
    const otherCwd = makeTempDir("vibe-perf-other-cwd-");
    const hMismatch = await startProviderHarness({
      scenarios: ["default", "model", "thinking"],
      sessionCwd: otherCwd,
      delays: { initMs: 180 },
    });
    await waitFor(() => hMismatch.sparePerfs().some((s) => s.event === "warm_ready"));

    await hMismatch.runTurn({
      sessionID: "ses-case-c2",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["other cwd"],
    });
    const turnC2 = hMismatch.turnPerfs()[0]!;
    expect(turnC2.spareState).toBe("cold_cwd_mismatch");
    expect(turnC2.reason).toBe("created_initial");
    expect(turnC2.childSpawnInitMs).toBeGreaterThanOrEqual(170);
    expect(turnC2.replacementSpareTriggered).toBe(true);

    // followSpare disposes the mismatched spare and warms a new one for otherCwd.
    await waitFor(() => hMismatch.sparePerfs().some((s) => s.event === "disposed"));
    await waitFor(() => hMismatch.sparePerfs().filter((s) => s.event === "warm_ready").length >= 2);
    expect(hMismatch.events().filter((e) => e["event"] === "child_start")).toHaveLength(3);

    await hMismatch.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Case D: follow-up in same live session reuses child with 0 config writes and 0 allowance checks", async () => {
    const before = await fakeAgentProcesses();
    const h = await startProviderHarness({
      scenarios: ["multi-prompt", "model", "thinking"],
      prestart: false,
      delays: { initMs: 100, setConfigMs: 20, billingMs: 20 },
    });

    await h.runTurn({
      sessionID: "ses-case-d",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1"],
    });
    await h.runTurn({
      sessionID: "ses-case-d",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1", "turn 2"],
    });

    const [t1, t2] = h.turnPerfs();
    expect(t1?.modelWrites).toBe(1);
    expect(t1?.thinkingWrites).toBe(1);
    expect(t1?.allowanceCheckCount).toBe(1);

    expect(t2?.reason).toBe("reused");
    expect(t2?.sessionOpenKind).toBe("reused");
    expect(t2?.childSpawnInitMs).toBe(0);
    expect(t2?.sessionOpenMs).toBe(0);
    expect(t2?.modelWrites).toBe(0);
    expect(t2?.thinkingWrites).toBe(0);
    expect(t2?.allowanceCheckCount).toBe(0);

    const setConfigs = h.events().filter((e) => e["event"] === "set_config_option");
    expect(setConfigs).toHaveLength(2); // 1 model + 1 thinking on Turn 1 only.

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Case E: matching config_option_update echo vs actual model/thinking/profile change", async () => {
    const before = await fakeAgentProcesses();

    // E1: matching async config-echo (vibe-acp 3.2.7 ordering: RPC response
    // returns first, matching config_option_update notification arrives 15ms
    // later). noteProfileSwitch recognizes the strict matching echo and keeps
    // modelId, thinking, and checkedModel intact, so Turn 2 with the exact same
    // model and thinking performs 0 config writes and 0 allowance checks.
    const hEcho = await startProviderHarness({
      scenarios: ["multi-prompt", "model", "thinking", "config-echo"],
      prestart: false,
      delays: { setConfigMs: 20, billingMs: 20, configEchoMs: 15 },
    });
    await hEcho.runTurn({
      sessionID: "ses-case-e1",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1"],
    });
    await waitFor(
      () => hEcho.events().filter((e) => e["event"] === "config_echo_sent").length >= 2,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    await hEcho.runTurn({
      sessionID: "ses-case-e1",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1", "turn 2 same config"],
    });

    const [e1t1, e1t2] = hEcho.turnPerfs();
    expect(e1t1?.modelWrites).toBe(1);
    expect(e1t1?.thinkingWrites).toBe(1);
    expect(e1t1?.allowanceCheckCount).toBe(1);
    // Opt #2: matching echo preserves pins and allowance check on Turn 2.
    expect(e1t2?.reason).toBe("reused");
    expect(e1t2?.modelWrites).toBe(0);
    expect(e1t2?.thinkingWrites).toBe(0);
    expect(e1t2?.allowanceCheckCount).toBe(0);
    const echoSetConfigs = hEcho.events().filter((e) => e["event"] === "set_config_option");
    expect(echoSetConfigs).toHaveLength(2); // 2 on Turn 1, 0 on Turn 2.
    await hEcho.teardown();
    cleanups.pop();

    // E2: actual model/thinking change (even with config-echo enabled) legitimately writes both + re-checks.
    const hChange = await startProviderHarness({
      scenarios: ["multi-prompt", "model", "thinking", "config-echo"],
      prestart: false,
      delays: { setConfigMs: 20, billingMs: 20, configEchoMs: 15 },
    });
    await hChange.runTurn({
      sessionID: "ses-case-e2",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1"],
    });
    await waitFor(
      () => hChange.events().filter((e) => e["event"] === "config_echo_sent").length >= 2,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    await hChange.runTurn({
      sessionID: "ses-case-e2",
      modelId: "fake-model-b",
      thinking: "low",
      messages: ["turn 1", "turn 2 switched model"],
    });
    const [, e2t2] = hChange.turnPerfs();
    expect(e2t2?.reason).toBe("reused");
    expect(e2t2?.modelWrites).toBe(1);
    expect(e2t2?.thinkingWrites).toBe(1);
    expect(e2t2?.allowanceCheckCount).toBe(1);
    await hChange.teardown();
    cleanups.pop();

    // E3: unsolicited profile-switch to a DIFFERENT model during Turn 1 must re-apply on Turn 2.
    const hProfile = await startProviderHarness({
      scenarios: ["multi-prompt", "model", "thinking", "profile-switch"],
      prestart: false,
      delays: { setConfigMs: 20, billingMs: 20 },
    });
    await hProfile.runTurn({
      sessionID: "ses-case-e3",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1"],
    });
    await hProfile.runTurn({
      sessionID: "ses-case-e3",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1", "turn 2 after external profile switch"],
    });
    const [, e3t2] = hProfile.turnPerfs();
    expect(e3t2?.reason).toBe("reused");
    expect(e3t2?.modelWrites).toBe(1);
    expect(e3t2?.thinkingWrites).toBe(1);
    expect(e3t2?.allowanceCheckCount).toBe(1);
    await hProfile.teardown();
    cleanups.pop();

    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Opt #1 regression: two concurrent matching-cwd callers on one warming spare grant adoption to at most one", async () => {
    const before = await fakeAgentProcesses();
    const agents: VibeAgent[] = [];
    const h = await startProviderHarness({
      scenarios: ["default", "model", "thinking"],
      concurrency: 2,
      delays: { initMs: 300, sessionNewMs: 20 },
      createAgent: async (options) => {
        const agent = await createVibeAgent(options);
        agents.push(agent);
        return agent;
      },
    });

    const [r1, r2] = await Promise.all([
      h.runTurn({
        sessionID: "ses-warm-race-1",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["caller 1"],
      }),
      h.runTurn({
        sessionID: "ses-warm-race-2",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["caller 2"],
      }),
    ]);
    expect(r1.text).toContain("Hello from fake-vibe.");
    expect(r2.text).toContain("Hello from fake-vibe.");

    const turns = h.turnPerfs();
    expect(turns).toHaveLength(2);
    const adopted = turns.filter((t) => t.spareState === "adopted_warming");
    const lost = turns.filter((t) => t.spareState === "warming_lost_race");
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.reason).toBe("adopted_prewarm");
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toBe("created_initial");

    // Two distinct sessions created on two distinct VibeAgent instances (no sharing).
    expect(h.events().filter((e) => e["event"] === "session_new")).toHaveLength(2);
    expect(new Set(agents).size).toBe(agents.length);
    expect(agents.length).toBeGreaterThanOrEqual(2);

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Opt #1 regression: aborting while awaiting a warming spare rejects promptly without killing the spare", async () => {
    const before = await fakeAgentProcesses();
    const h = await startProviderHarness({
      scenarios: ["default", "model", "thinking"],
      delays: { initMs: 600 },
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("user cancelled while waiting")), 80);
    const aborted = await h.runTurn({
      sessionID: "ses-abort-wait",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["cancel before warm completes"],
      abortSignal: controller.signal,
    });
    expect(aborted.parts.some((p) => p.type === "error" || p.type === "finish")).toBe(true);

    const firstTurn = h.turnPerfs()[0]!;
    expect(firstTurn.outcome).toBe("aborted");
    expect(firstTurn.totalMs).toBeLessThan(500);

    // The warming spare was NOT killed by the aborted caller: it becomes ready
    // and serves a subsequent turn via adopted_ready (0ms spawn).
    await waitFor(() => h.sparePerfs().some((s) => s.event === "warm_ready"));
    const follow = await h.runTurn({
      sessionID: "ses-after-abort-wait",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["adopt preserved spare"],
    });
    expect(follow.text).toContain("Hello from fake-vibe.");

    const secondTurn = h.turnPerfs()[1]!;
    expect(secondTurn.outcome).toBe("ok");
    expect(secondTurn.spareState).toBe("adopted_ready");
    expect(secondTurn.reason).toBe("adopted_prewarm");
    expect(secondTurn.childSpawnInitMs).toBe(0);

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Opt #1 regression: warming spare initialize failure (init-error and init-crash) falls back cleanly to cold spawn", async () => {
    const before = await fakeAgentProcesses();

    for (const failScenario of ["init-error", "init-crash"] as const) {
      let spawnCount = 0;
      const h = await startProviderHarness({
        scenarios: ["default", "model", "thinking"],
        delays: { initMs: 50 },
        createAgent: (options) => {
          spawnCount += 1;
          if (spawnCount === 1) {
            const args = (options.args ?? []).map((arg, idx, list) =>
              list[idx - 1] === "--init-delay-ms" ? "150" : arg,
            );
            return createVibeAgent({
              ...options,
              args: [...args, "--scenario", failScenario],
            });
          }
          return createVibeAgent(options);
        },
      });

      const res = await h.runTurn({
        sessionID: `ses-fail-fallback-${failScenario}`,
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["fallback after warm failure"],
      });
      expect(res.text).toContain("Hello from fake-vibe.");

      const turn = h.turnPerfs()[0]!;
      expect(turn.outcome).toBe("ok");
      expect(turn.spareState).toBe("warming_failed");
      expect(turn.reason).toBe("created_initial");
      expect(h.sparePerfs().some((s) => s.event === "warm_failed")).toBe(true);

      await h.teardown();
      cleanups.pop();
    }

    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Opt #1 regression: different-cwd caller bypasses an unrelated warming spare immediately", async () => {
    const before = await fakeAgentProcesses();
    const otherCwd = makeTempDir("vibe-perf-diff-warm-");
    let spareReadyAt = 0;
    const h = await startProviderHarness({
      scenarios: ["default", "model", "thinking"],
      sessionCwd: otherCwd,
      delays: { initMs: 50 },
      createAgent: async (options) => {
        // Give the projectDir warming spare a long 1200ms init delay while
        // otherCwd cold-spawns fast, proving otherCwd does NOT wait on it.
        const isOther = options.projectDir === otherCwd;
        const args = (options.args ?? []).map((arg, idx, list) =>
          list[idx - 1] === "--init-delay-ms" ? (isOther ? "50" : "1200") : arg,
        );
        const agent = await createVibeAgent({ ...options, args });
        if (!isOther && spareReadyAt === 0) spareReadyAt = Date.now();
        return agent;
      },
    });

    const res = await h.runTurn({
      sessionID: "ses-diff-cwd-bypass",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["bypass unrelated warm"],
    });
    const turnDoneAt = Date.now();
    expect(res.text).toContain("Hello from fake-vibe.");

    const turn = h.turnPerfs()[0]!;
    expect(turn.spareState).toBe("warming_bypassed_mismatch");
    expect(turn.reason).toBe("created_initial");
    // Turn completed before the unrelated slow spare finished warming.
    expect(spareReadyAt === 0 || turnDoneAt <= spareReadyAt).toBe(true);

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("two concurrent callers competing for one ready spare: caller 1 adopts ready, caller 2 coalesces with replacement", async () => {
    const before = await fakeAgentProcesses();
    const h = await startProviderHarness({
      scenarios: ["default", "model", "thinking"],
      concurrency: 2,
      delays: { initMs: 200, sessionNewMs: 20 },
    });

    await waitFor(() => h.sparePerfs().some((s) => s.event === "warm_ready"));

    const [r1, r2] = await Promise.all([
      h.runTurn({
        sessionID: "ses-race-1",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["caller 1"],
      }),
      h.runTurn({
        sessionID: "ses-race-2",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["caller 2"],
      }),
    ]);
    expect(r1.text).toContain("Hello from fake-vibe.");
    expect(r2.text).toContain("Hello from fake-vibe.");

    const turns = h.turnPerfs();
    expect(turns).toHaveLength(2);
    const adoptedReady = turns.filter((t) => t.spareState === "adopted_ready");
    const adoptedWarming = turns.filter((t) => t.spareState === "adopted_warming");
    expect(adoptedReady).toHaveLength(1);
    expect(adoptedWarming).toHaveLength(1);
    expect(adoptedReady[0]?.childSpawnInitMs).toBe(0);
    expect(adoptedWarming[0]?.childSpawnInitMs).toBeGreaterThanOrEqual(150);
    expect(h.events().filter((e) => e["event"] === "session_new")).toHaveLength(2);

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });

  it("Opt #2 regression: pre-existing mode option drift invalidates through real reducer/event path while model and thinking stay unchanged", async () => {
    const before = await fakeAgentProcesses();
    const agents: VibeAgent[] = [];
    const h = await startProviderHarness({
      scenarios: ["multi-prompt", "model", "thinking", "mode-drift"],
      prestart: false,
      delays: { setConfigMs: 15, billingMs: 15 },
      createAgent: async (options) => {
        const agent = await createVibeAgent(options);
        agents.push(agent);
        return agent;
      },
    });

    await h.runTurn({
      sessionID: "ses-mode-drift-real",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1"],
    });

    expect(agents).toHaveLength(1);
    const agent = agents[0]!;
    expect(h.events().some((e) => e["event"] === "mode_drifted")).toBe(true);
    // Real reducer/event ordering proof:
    // 1. SessionManager.routeUpdate -> StateStore.applyUpdate -> reduceSessionUpdate
    //    already applied the incoming config_option_update to store.getState().configOptions.
    const storeMode = agent.store.getState().configOptions.find((o) => o.id === "mode")?.value;
    expect(storeMode).toBe("plan");
    // 2. agent.session.active.configOptions still holds the previous RPC-confirmed snapshot
    //    ("default"), so noteProfileSwitch compared incoming "plan" against "default" and invalidated.
    const activeModeBeforeTurn2 = agent.session.active?.configOptions?.find(
      (o) => o.id === "mode",
    )?.value;
    expect(activeModeBeforeTurn2).toBe("default");

    await h.runTurn({
      sessionID: "ses-mode-drift-real",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1", "turn 2 after mode drift"],
    });
    // Turn 2's re-writes refresh active.configOptions to "plan"; Turn 3 then reuses cleanly.
    const activeModeAfterTurn2 = agent.session.active?.configOptions?.find(
      (o) => o.id === "mode",
    )?.value;
    expect(activeModeAfterTurn2).toBe("plan");

    await h.runTurn({
      sessionID: "ses-mode-drift-real",
      modelId: "fake-model-a",
      thinking: "high",
      messages: ["turn 1", "turn 2 after mode drift", "turn 3 steady"],
    });

    const [t1, t2, t3] = h.turnPerfs();
    expect(t1?.modelWrites).toBe(1);
    expect(t1?.thinkingWrites).toBe(1);
    expect(t1?.allowanceCheckCount).toBe(1);

    expect(t2?.reason).toBe("reused");
    expect(t2?.modelWrites).toBe(1);
    expect(t2?.thinkingWrites).toBe(1);
    expect(t2?.allowanceCheckCount).toBe(1);

    expect(t3?.reason).toBe("reused");
    expect(t3?.modelWrites).toBe(0);
    expect(t3?.thinkingWrites).toBe(0);
    expect(t3?.allowanceCheckCount).toBe(0);

    // Verify Turn 2's re-writes happened BEFORE Turn 2's session_prompt on the wire.
    const events = h.events();
    const promptIndices = events
      .map((e, i) => (e["event"] === "session_prompt" ? i : -1))
      .filter((i) => i >= 0);
    expect(promptIndices).toHaveLength(3);
    const betweenP1AndP2 = events
      .slice(promptIndices[0]! + 1, promptIndices[1]!)
      .map((e) => e["event"]);
    expect(betweenP1AndP2.filter((e) => e === "set_config_option")).toHaveLength(2);

    await h.teardown();
    cleanups.pop();
    expect(await waitForFakeAgentCount(before)).toBeLessThanOrEqual(before);
  });
});
