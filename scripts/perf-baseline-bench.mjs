#!/usr/bin/env node
/**
 * Offline Phase 2A baseline benchmark through the actual compiled provider
 * (`opencode-vibe-provider/dist/index.js`) and `tests/fake-agent/fake-agent.mjs`
 * with isolated temporary config/cache/store directories.
 *
 * Never launches real OpenCode or real vibe-acp, never sends live prompts,
 * and never touches user-global configuration, caches, or credentials.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const FAKE_AGENT = join(REPO_ROOT, "tests", "fake-agent", "fake-agent.mjs");
const PROVIDER_DIST = join(REPO_ROOT, "opencode-vibe-provider", "dist");

const { createProviderPlugin } = await import(pathToFileURL(join(PROVIDER_DIST, "index.js")).href);
const { catalogCacheIdentity, discoverModels } = await import(
  pathToFileURL(join(PROVIDER_DIST, "discovery.js")).href
);
const { PACKAGE_NAME } = await import(pathToFileURL(join(PROVIDER_DIST, "publish.js")).href);
const { TurnTrace, parsePerfRecordLine } = await import(
  pathToFileURL(join(PROVIDER_DIST, "turn-trace.js")).href
);

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n: 0, median: null, min: null, max: null };
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const r = (v) => Math.round(v * 1000) / 1000;
  return { n, median: r(median), min: r(sorted[0]), max: r(sorted[n - 1]) };
}

function readJsonl(path) {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function readPerf(path) {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => parsePerfRecordLine(l))
      .filter((r) => r !== null);
  } catch {
    return [];
  }
}

async function waitFor(pred, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("benchmark waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function fakeAgentCount() {
  return new Promise((resolveCount) => {
    const child = spawn("pgrep", ["-f", "fake-agent.mjs"], { shell: false });
    let out = "";
    child.stdout?.on("data", (c) => {
      out += c.toString("utf8");
    });
    child.on("error", () => resolveCount(0));
    child.on("exit", (code) => {
      resolveCount(code === 0 ? out.split("\n").filter((l) => l.trim().length > 0).length : 0);
    });
  });
}

async function buildSharedCatalog(root) {
  const vibeHome = join(root, "vibe-home");
  const project = join(root, "shared-project");
  mkdirSync(vibeHome, { recursive: true });
  mkdirSync(project, { recursive: true });
  const cachePath = join(root, "catalog.json");
  process.env.VIBE_HOME = vibeHome;
  process.env.OPENCODE_CONFIG_DIR = root;
  const disc = await discoverModels({
    projectDir: project,
    executablePath: process.execPath,
    agentArgs: [FAKE_AGENT, "--scenario", "model", "--scenario", "thinking"],
    minVersion: null,
    cachePath,
    ...(await catalogCacheIdentity(process.execPath)),
  });
  if (disc.kind !== "ok") throw new Error("shared catalog discovery failed");
  return { vibeHome, cachePath };
}

async function createHarness(shared, opts) {
  const runDir = mkdtempSync(join(tmpdir(), "vibe-bench-run-"));
  const projectDir = join(runDir, "project");
  const sessionCwd = opts.differentCwd ? join(runDir, "other-cwd") : projectDir;
  const configDir = join(runDir, "config");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(sessionCwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const settingsFile = join(configDir, "vibe-agent.json");
  const cacheFile = join(configDir, "catalog.json");
  const storeFile = join(configDir, "sessions.json");
  const attachDir = join(configDir, "attachments");
  const perfFile = join(runDir, "perf.jsonl");
  const eventsFile = join(runDir, "events.jsonl");

  copyFileSync(shared.cachePath, cacheFile);

  const d = opts.delays ?? {};
  const agentArgs = [
    FAKE_AGENT,
    ...opts.scenarios.flatMap((s) => ["--scenario", s]),
    "--events-file",
    eventsFile,
    ...(d.initMs !== undefined ? ["--init-delay-ms", String(d.initMs)] : []),
    ...(d.sessionNewMs !== undefined ? ["--session-new-delay-ms", String(d.sessionNewMs)] : []),
    ...(d.setConfigMs !== undefined ? ["--set-config-delay-ms", String(d.setConfigMs)] : []),
    ...(d.billingMs !== undefined ? ["--billing-delay-ms", String(d.billingMs)] : []),
    ...(d.firstEventMs !== undefined ? ["--first-event-delay-ms", String(d.firstEventMs)] : []),
    ...(d.firstTextMs !== undefined ? ["--first-text-delay-ms", String(d.firstTextMs)] : []),
    ...(d.configEchoMs !== undefined ? ["--config-echo-delay-ms", String(d.configEchoMs)] : []),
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

  process.env.VIBE_HOME = shared.vibeHome;
  process.env.OPENCODE_CONFIG_DIR = configDir;
  if (opts.perfMode === "disabled") {
    delete process.env.VIBE_ACP_PERF_TRACE;
  } else if (opts.perfMode === "memory") {
    process.env.VIBE_ACP_PERF_TRACE = "memory";
  } else {
    process.env.VIBE_ACP_PERF_TRACE = perfFile;
  }

  const hooks = [];
  const ctx = {
    options: {},
    provider: {
      reload: async () => undefined,
      transform: async (cb) => {
        cb({
          add: () => undefined,
          list: () => [],
          get: () => undefined,
          update: () => undefined,
          remove: () => undefined,
          models: { set: () => undefined, update: () => undefined, remove: () => undefined },
        });
        return { dispose: async () => undefined };
      },
    },
    aisdk: {
      hook: async (name, cb) => {
        hooks.push({ name, cb });
        return { dispose: async () => undefined };
      },
    },
    session: {
      hook: async (name, cb) => {
        hooks.push({ name, cb });
        return { dispose: async () => undefined };
      },
      get: async () => ({ location: { directory: sessionCwd } }),
    },
    permission: { assert: async () => undefined },
    event: { subscribe: async function* () {} },
  };

  const plugin = createProviderPlugin({
    projectDir,
    settingsPath: settingsFile,
    catalogCachePath: cacheFile,
    sessionStorePath: storeFile,
    attachmentDir: attachDir,
  });
  const teardown = await plugin.setup(ctx);
  const sdkHook = hooks.find((h) => h.name === "sdk").cb;
  const reqHook = hooks.find((h) => h.name === "model.request").cb;
  const sdkEvent = { package: PACKAGE_NAME };
  sdkHook(sdkEvent);
  const sdk = sdkEvent.sdk;

  const runTurn = async ({ sessionID, modelId, messages, thinking, abortSignal }) => {
    const t0 = performance.now();
    const headers = { "x-opencode-session-id": sessionID };
    await reqHook({ sessionID, agent: "build", headers });
    const model = sdk.languageModel(modelId);
    const { stream } = await model.doStream({
      prompt: messages.map((text) => ({ role: "user", content: [{ type: "text", text }] })),
      headers,
      ...(abortSignal ? { abortSignal } : {}),
      ...(thinking ? { providerOptions: { "vibe-agent": { thinking } } } : {}),
    });
    const reader = stream.getReader();
    let firstTextMs = null;
    let firstEventMs = null;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const part = next.value;
      if (
        firstEventMs === null &&
        (part.type === "reasoning-delta" ||
          part.type === "text-delta" ||
          part.type === "tool-call")
      ) {
        firstEventMs = performance.now() - t0;
      }
      if (firstTextMs === null && part.type === "text-delta" && part.delta.length > 0) {
        firstTextMs = performance.now() - t0;
      }
    }
    const wallMs = performance.now() - t0;
    return { wallMs, firstEventMs, firstTextMs };
  };

  const cleanup = async () => {
    await teardown().catch(() => undefined);
    rmSync(runDir, { recursive: true, force: true });
  };

  return {
    perfFile,
    eventsFile,
    runTurn,
    cleanup,
    perf: () => readPerf(perfFile),
    turns: () => readPerf(perfFile).filter((r) => r.kind === "turn"),
    spares: () => readPerf(perfFile).filter((r) => r.kind === "spare"),
    events: () => readJsonl(eventsFile),
  };
}

async function runSampled(name, count, fn) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(await fn(i));
  }
  return { name, count, rows };
}

const sharedRoot = mkdtempSync(join(tmpdir(), "vibe-bench-shared-"));
const beforeProcs = await fakeAgentCount();

try {
  const shared = await buildSharedCatalog(sharedRoot);
  const shortDelays = {
    initMs: 250,
    sessionNewMs: 40,
    setConfigMs: 30,
    billingMs: 25,
    firstEventMs: 20,
    firstTextMs: 25,
  };

  const results = {};

  // Case A (short delays, n=5)
  results.caseA_short = await runSampled("Case A: matching-cwd spare still warming (short delays)", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      delays: shortDelays,
    });
    try {
      const m = await h.runTurn({
        sessionID: "ses-a",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      const childStartsAtTurnEnd = h.events().filter((e) => e.event === "child_start").length;
      const expectedWarms = h.turns()[0]?.replacementSpareTriggered ? 2 : 1;
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= expectedWarms);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstEventMs: m.firstEventMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        reason: t.reason,
        replacementSpareTriggered: t.replacementSpareTriggered,
        childSpawnInitMs: t.childSpawnInitMs,
        sessionOpenMs: t.sessionOpenMs,
        configWriteMs: t.configWriteMs,
        allowanceCheckMs: t.allowanceCheckMs,
        preDispatchPersistMs: t.preDispatchPersistMs,
        promptToFirstEventMs: t.promptDispatchToFirstEventMs,
        firstEventCategory: t.firstEventCategory,
        promptToFirstTextMs: t.promptDispatchToFirstTextMs,
        firstTextToForwardMs: t.firstTextToForwardMs,
        totalMs: t.totalMs,
        childStartsAtTurnEnd,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case B (short delays, n=5)
  results.caseB_short = await runSampled("Case B: matching-cwd spare ready (short delays)", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      delays: shortDelays,
    });
    try {
      await waitFor(() => h.spares().some((s) => s.event === "warm_ready"));
      const m = await h.runTurn({
        sessionID: "ses-b",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= 2);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstEventMs: m.firstEventMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        reason: t.reason,
        replacementSpareTriggered: t.replacementSpareTriggered,
        childSpawnInitMs: t.childSpawnInitMs,
        sessionOpenMs: t.sessionOpenMs,
        configWriteMs: t.configWriteMs,
        allowanceCheckMs: t.allowanceCheckMs,
        totalMs: t.totalMs,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case C1: prestart disabled (short delays, n=5)
  results.caseC1_no_spare = await runSampled("Case C1: prestart disabled (short delays)", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      prestart: false,
      delays: shortDelays,
    });
    try {
      const m = await h.runTurn({
        sessionID: "ses-c1",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        reason: t.reason,
        childSpawnInitMs: t.childSpawnInitMs,
        totalMs: t.totalMs,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case C2: different-cwd spare (short delays, n=5)
  results.caseC2_diff_cwd = await runSampled("Case C2: different-cwd spare (short delays)", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      differentCwd: true,
      delays: shortDelays,
    });
    try {
      await waitFor(() => h.spares().some((s) => s.event === "warm_ready"));
      const m = await h.runTurn({
        sessionID: "ses-c2",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      await waitFor(() => h.spares().some((s) => s.event === "disposed"));
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= 2);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        reason: t.reason,
        childSpawnInitMs: t.childSpawnInitMs,
        totalMs: t.totalMs,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
        sparesDisposed: h.spares().filter((s) => s.event === "disposed").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case D: follow-up in same live session (no config-echo, n=5)
  results.caseD_followup = await runSampled("Case D: follow-up same live session (no echo)", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["multi-prompt", "model", "thinking"],
      prestart: false,
      delays: { initMs: 100, sessionNewMs: 40, setConfigMs: 30, billingMs: 25 },
    });
    try {
      await h.runTurn({
        sessionID: "ses-d",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1"],
      });
      const m2 = await h.runTurn({
        sessionID: "ses-d",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1", "turn 2"],
      });
      const t2 = h.turns()[1];
      return {
        wallMs: m2.wallMs,
        firstTextMs: m2.firstTextMs,
        reason: t2.reason,
        modelWrites: t2.modelWrites,
        thinkingWrites: t2.thinkingWrites,
        allowanceCheckCount: t2.allowanceCheckCount,
        configWriteMs: t2.configWriteMs,
        allowanceCheckMs: t2.allowanceCheckMs,
        preDispatchPersistMs: t2.preDispatchPersistMs,
        totalMs: t2.totalMs,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case E1: matching config-echo on follow-up (same model + same thinking, n=5)
  results.caseE1_config_echo = await runSampled("Case E1: matching config-echo follow-up", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["multi-prompt", "model", "thinking", "config-echo"],
      prestart: false,
      delays: { initMs: 100, sessionNewMs: 40, setConfigMs: 30, billingMs: 25, configEchoMs: 15 },
    });
    try {
      await h.runTurn({
        sessionID: "ses-e1",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1"],
      });
      await waitFor(() => h.events().filter((e) => e.event === "config_echo_sent").length >= 2);
      await new Promise((r) => setTimeout(r, 25));
      const m2 = await h.runTurn({
        sessionID: "ses-e1",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1", "turn 2"],
      });
      const t2 = h.turns()[1];
      return {
        wallMs: m2.wallMs,
        firstTextMs: m2.firstTextMs,
        reason: t2.reason,
        modelWrites: t2.modelWrites,
        thinkingWrites: t2.thinkingWrites,
        allowanceCheckCount: t2.allowanceCheckCount,
        configWriteMs: t2.configWriteMs,
        allowanceCheckMs: t2.allowanceCheckMs,
        totalMs: t2.totalMs,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case E2: actual model/thinking change (n=5)
  results.caseE2_real_change = await runSampled("Case E2: actual model/thinking change", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["multi-prompt", "model", "thinking"],
      prestart: false,
      delays: { initMs: 100, sessionNewMs: 40, setConfigMs: 30, billingMs: 25 },
    });
    try {
      await h.runTurn({
        sessionID: "ses-e2",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1"],
      });
      const m2 = await h.runTurn({
        sessionID: "ses-e2",
        modelId: "fake-model-b",
        thinking: "low",
        messages: ["turn 1", "turn 2"],
      });
      const t2 = h.turns()[1];
      return {
        wallMs: m2.wallMs,
        firstTextMs: m2.firstTextMs,
        reason: t2.reason,
        modelWrites: t2.modelWrites,
        thinkingWrites: t2.thinkingWrites,
        allowanceCheckCount: t2.allowanceCheckCount,
        configWriteMs: t2.configWriteMs,
        allowanceCheckMs: t2.allowanceCheckMs,
        totalMs: t2.totalMs,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Case E3: unsolicited profile-switch (n=5)
  results.caseE3_profile_switch = await runSampled("Case E3: unsolicited profile-switch", 5, async () => {
    const h = await createHarness(shared, {
      scenarios: ["multi-prompt", "model", "thinking", "profile-switch"],
      prestart: false,
      delays: { initMs: 100, sessionNewMs: 40, setConfigMs: 30, billingMs: 25 },
    });
    try {
      await h.runTurn({
        sessionID: "ses-e3",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1"],
      });
      const m2 = await h.runTurn({
        sessionID: "ses-e3",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["turn 1", "turn 2"],
      });
      const t2 = h.turns()[1];
      return {
        wallMs: m2.wallMs,
        firstTextMs: m2.firstTextMs,
        reason: t2.reason,
        modelWrites: t2.modelWrites,
        thinkingWrites: t2.thinkingWrites,
        allowanceCheckCount: t2.allowanceCheckCount,
        configWriteMs: t2.configWriteMs,
        allowanceCheckMs: t2.allowanceCheckMs,
        totalMs: t2.totalMs,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Two concurrent callers competing for one ready spare (n=3)
  results.concurrent_two_callers = await runSampled("Two concurrent callers competing for 1 ready spare", 3, async () => {
    const h = await createHarness(shared, {
      scenarios: ["default", "model", "thinking"],
      concurrency: 2,
      delays: { initMs: 250, sessionNewMs: 40, setConfigMs: 30, billingMs: 25 },
    });
    try {
      await waitFor(() => h.spares().some((s) => s.event === "warm_ready"));
      await Promise.all([
        h.runTurn({ sessionID: "ses-r1", modelId: "fake-model-a", thinking: "high", messages: ["1"] }),
        h.runTurn({ sessionID: "ses-r2", modelId: "fake-model-a", thinking: "high", messages: ["2"] }),
      ]);
      const childStartsAtTurnsDone = h.events().filter((e) => e.event === "child_start").length;
      const turns = h.turns();
      const adopted = turns.find((t) => t.spareState === "adopted_ready");
      const second = turns.find((t) => t.spareState !== "adopted_ready");
      const expectedWarms = second?.spareState === "adopted_warming" ? 3 : 2;
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= expectedWarms);
      return {
        adoptedTotalMs: adopted.totalMs,
        adoptedSpawnMs: adopted.childSpawnInitMs,
        secondState: second.spareState,
        secondTotalMs: second.totalMs,
        secondSpawnMs: second.childSpawnInitMs,
        childStartsAtTurnsDone,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Two concurrent callers competing for one warming spare (n=3)
  results.concurrent_two_callers_warming = await runSampled(
    "Two concurrent callers competing for 1 warming spare",
    3,
    async () => {
      const h = await createHarness(shared, {
        scenarios: ["default", "model", "thinking"],
        concurrency: 2,
        delays: { initMs: 250, sessionNewMs: 40, setConfigMs: 30, billingMs: 25 },
      });
      try {
        await Promise.all([
          h.runTurn({ sessionID: "ses-rw1", modelId: "fake-model-a", thinking: "high", messages: ["1"] }),
          h.runTurn({ sessionID: "ses-rw2", modelId: "fake-model-a", thinking: "high", messages: ["2"] }),
        ]);
        const turns = h.turns();
        const adopted = turns.find((t) => t.spareState === "adopted_warming");
        const lost = turns.find((t) => t.spareState !== "adopted_warming");
        await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= 2);
        return {
          adoptedTotalMs: adopted.totalMs,
          adoptedSpawnMs: adopted.childSpawnInitMs,
          secondState: lost.spareState,
          secondTotalMs: lost.totalMs,
          secondSpawnMs: lost.childSpawnInitMs,
          childStarts: h.events().filter((e) => e.event === "child_start").length,
        };
      } finally {
        await h.cleanup();
      }
    },
  );

  // Realistic-delay offline simulation (7000ms init, matching Phase 1 WSL2 vibe-acp init median; n=3)
  // NOTE: Simulated offline delay demonstrates provider mechanics under a 7s init assumption;
  // it does NOT prove a 7s real-world speedup.
  const realisticDelays = {
    initMs: 7000,
    sessionNewMs: 50,
    setConfigMs: 40,
    billingMs: 30,
    firstEventMs: 20,
    firstTextMs: 25,
  };

  results.realistic_7s_caseA = await runSampled("Simulated 7s init - Case A (request at +100ms while spare warms)", 3, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      delays: realisticDelays,
    });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const m = await h.runTurn({
        sessionID: "ses-7s-a",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      const childStartsAtTurnEnd = h.events().filter((e) => e.event === "child_start").length;
      const expectedWarms = h.turns()[0]?.replacementSpareTriggered ? 2 : 1;
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= expectedWarms, 25_000);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        reason: t.reason,
        childSpawnInitMs: t.childSpawnInitMs,
        totalMs: t.totalMs,
        childStartsAtTurnEnd,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  results.realistic_7s_caseA_midwarm = await runSampled("Simulated 7s init - Case A mid-warm (request at +3500ms while spare warms)", 3, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      delays: realisticDelays,
    });
    try {
      await new Promise((r) => setTimeout(r, 3500));
      const m = await h.runTurn({
        sessionID: "ses-7s-a-mid",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      const childStartsAtTurnEnd = h.events().filter((e) => e.event === "child_start").length;
      const expectedWarms = h.turns()[0]?.replacementSpareTriggered ? 2 : 1;
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= expectedWarms, 25_000);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        reason: t.reason,
        childSpawnInitMs: t.childSpawnInitMs,
        totalMs: t.totalMs,
        childStartsAtTurnEnd,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  results.realistic_7s_caseB = await runSampled("Simulated 7s init - Case B (request after spare ready)", 3, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      delays: realisticDelays,
    });
    try {
      await waitFor(() => h.spares().some((s) => s.event === "warm_ready"), 20_000);
      const m = await h.runTurn({
        sessionID: "ses-7s-b",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= 2, 20_000);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        childSpawnInitMs: t.childSpawnInitMs,
        totalMs: t.totalMs,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  results.realistic_7s_caseC2 = await runSampled("Simulated 7s init - Case C2 (different-cwd spare)", 3, async () => {
    const h = await createHarness(shared, {
      scenarios: ["stream", "model", "thinking"],
      differentCwd: true,
      delays: realisticDelays,
    });
    try {
      await waitFor(() => h.spares().some((s) => s.event === "warm_ready"), 20_000);
      const m = await h.runTurn({
        sessionID: "ses-7s-c2",
        modelId: "fake-model-a",
        thinking: "high",
        messages: ["hi"],
      });
      await waitFor(() => h.spares().some((s) => s.event === "disposed"), 20_000);
      await waitFor(() => h.spares().filter((s) => s.event === "warm_ready").length >= 2, 20_000);
      const t = h.turns()[0];
      return {
        wallMs: m.wallMs,
        firstTextMs: m.firstTextMs,
        spareState: t.spareState,
        childSpawnInitMs: t.childSpawnInitMs,
        totalMs: t.totalMs,
        childStarts: h.events().filter((e) => e.event === "child_start").length,
      };
    } finally {
      await h.cleanup();
    }
  });

  // Instrumentation overhead: end-to-end reused turns (n=15 each, 0ms fake delay)
  const measureMode = async (perfMode) => {
    const h = await createHarness(shared, {
      scenarios: ["multi-prompt", "model", "thinking"],
      prestart: false,
      perfMode,
      delays: {},
    });
    try {
      const messages = ["warmup"];
      await h.runTurn({ sessionID: "ses-ovh", modelId: "fake-model-a", thinking: "high", messages });
      const wall = [];
      for (let i = 0; i < 15; i += 1) {
        messages.push(`msg-${i}`);
        const m = await h.runTurn({
          sessionID: "ses-ovh",
          modelId: "fake-model-a",
          thinking: "high",
          messages,
        });
        wall.push(m.wallMs);
      }
      return stats(wall);
    } finally {
      await h.cleanup();
    }
  };

  results.overhead_e2e_reused_turn = {
    disabled: await measureMode("disabled"),
    enabled_memory: await measureMode("memory"),
    enabled_file: await measureMode("file"),
  };

  // Microbenchmark: 10,000 recordPerf calls (disabled vs memory vs file)
  const sampleRecord = {
    kind: "turn",
    path: "persistent",
    reason: "reused",
    outcome: "ok",
    spareState: "not_needed",
    replacementSpareTriggered: false,
    sessionOpenKind: "reused",
    semaphoreWaitMs: 0.01,
    queueWaitMs: 0.01,
    storeLoadMs: 0,
    childSpawnInitMs: 0,
    sessionOpenMs: 0,
    agentResetWrites: 0,
    modelWrites: 0,
    thinkingWrites: 0,
    configWriteMs: 0,
    allowanceCheckCount: 0,
    allowanceCheckMs: 0,
    preDispatchPersistMs: 0.4,
    promptDispatchToFirstEventMs: 1.2,
    firstEventCategory: "text",
    promptDispatchToFirstTextMs: 1.2,
    firstTextToForwardMs: 0.05,
    promptDispatchToDoneMs: 2.1,
    postSettlePersistMs: 0.3,
    totalMs: 3.1,
  };
  const microDir = mkdtempSync(join(tmpdir(), "vibe-bench-micro-"));
  const microN = 10_000;
  const microDisabled = new TurnTrace();
  const tD0 = performance.now();
  for (let i = 0; i < microN; i += 1) microDisabled.recordPerf(sampleRecord);
  const microDisabledUs = ((performance.now() - tD0) * 1000) / microN;

  const microMem = new TurnTrace({ perfEnabled: true });
  const tM0 = performance.now();
  for (let i = 0; i < microN; i += 1) microMem.recordPerf(sampleRecord);
  const microMemUs = ((performance.now() - tM0) * 1000) / microN;

  const microFilePath = join(microDir, "perf.jsonl");
  const microFile = new TurnTrace({ perfPath: microFilePath, maxBytes: 64 * 1024 * 1024 });
  const microFileN = 1_000;
  const tF0 = performance.now();
  for (let i = 0; i < microFileN; i += 1) microFile.recordPerf(sampleRecord);
  await microFile.flush();
  const microFileUs = ((performance.now() - tF0) * 1000) / microFileN;
  rmSync(microDir, { recursive: true, force: true });

  results.overhead_micro_us_per_call = {
    disabled_us: Math.round(microDisabledUs * 1000) / 1000,
    enabled_memory_us: Math.round(microMemUs * 1000) / 1000,
    enabled_file_us: Math.round(microFileUs * 1000) / 1000,
  };

  // Summarize every numeric column cleanly
  const summary = {};
  for (const [key, val] of Object.entries(results)) {
    if (!val || !Array.isArray(val.rows)) {
      summary[key] = val;
      continue;
    }
    const cols = {};
    for (const field of Object.keys(val.rows[0] ?? {})) {
      const sampleVals = val.rows.map((r) => r[field]);
      if (sampleVals.every((v) => typeof v === "number")) {
        cols[field] = stats(sampleVals);
      } else {
        cols[field] = [...new Set(sampleVals)];
      }
    }
    summary[key] = { name: val.name, n: val.count, metrics: cols };
  }

  // Wait briefly for OS process cleanup and verify no orphans remain.
  await new Promise((r) => setTimeout(r, 200));
  const afterProcs = await fakeAgentCount();
  summary.orphanCheck = { fakeAgentBefore: beforeProcs, fakeAgentAfter: afterProcs };

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} finally {
  rmSync(sharedRoot, { recursive: true, force: true });
}
