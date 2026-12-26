import { afterEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { fingerprintOf } from "../../src/prompt.js";
import {
  SessionRegistry,
  planDelivery,
  type SessionRunInput,
} from "../../src/sessions.js";
import { MemorySessionStore, type SessionStore } from "../../src/store.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

function userPrompt(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
  }));
}

const registries: SessionRegistry[] = [];

function makeRegistry(stub: ReturnType<typeof makeStubCreateAgent>, idleTimeoutMs = 0) {
  const registry = new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs,
    // Prestart warm counts are asserted only in the dedicated R17 test.
    prestart: false,
  });
  registries.push(registry);
  return registry;
}

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function runInput(
  sessionID: string,
  texts: string[],
  overrides: Partial<SessionRunInput> = {},
): SessionRunInput {
  return {
    sessionID,
    cwd: "/tmp/opencode-sessions",
    modelId: "fake-model-a",
    prompt: userPrompt(...texts),
    ...overrides,
  };
}

describe("planDelivery", () => {
  const fp = (text: string) => fingerprintOf(text, []);
  const msgs = (...texts: string[]) => texts.map((text) => ({ text, fingerprint: fp(text) }));

  it("seeds on first contact and delivers incrementally afterwards", () => {
    const first = planDelivery({ deliveredFingerprints: [], behind: [] }, msgs("hello"));
    expect(first.seed).toBe(true);
    expect(first.newFingerprints).toEqual([fp("hello")]);

    const second = planDelivery(
      { deliveredFingerprints: [fp("hello")], behind: [] },
      msgs("hello", "world"),
    );
    expect(second.seed).toBe(false);
    expect(second.units).toEqual([{ text: "world", messageIndex: 1 }]);

    const unchanged = planDelivery(
      { deliveredFingerprints: [fp("hello")], behind: [] },
      msgs("hello"),
    );
    expect(unchanged.units).toEqual([]);
  });

  it("restarts with a seed when history diverges mid-way", () => {
    const plan = planDelivery(
      { deliveredFingerprints: [fp("a"), fp("b")], behind: [] },
      msgs("a", "edited"),
    );
    expect(plan).toMatchObject({ seed: true, restart: true });
  });

  it("delivers behind + post-checkpoint texts and mirrors once per checkpoint", () => {
    const checkpoint = "<conversation-checkpoint>\n<summary>S</summary>";
    const state = {
      deliveredFingerprints: [fp("a")],
      behind: ["swallowed"],
      mirroredHash: undefined,
    };
    const plan = planDelivery(state, msgs(checkpoint, "next"));
    expect(plan.units.map((unit) => unit.text)).toEqual(["swallowed", "next"]);
    expect(plan.mirrorHash).toBe(fp(checkpoint));
    expect(plan.newFingerprints).toEqual([fp(checkpoint), fp("next")]);

    const again = planDelivery(
      { ...state, mirroredHash: fp(checkpoint) },
      msgs(checkpoint, "next"),
    );
    expect(again.mirrorHash).toBeUndefined();
  });

  it("seeds and restarts on an unplaced checkpoint", () => {
    const plan = planDelivery(
      { deliveredFingerprints: [fp("a")], behind: [], unplaced: true },
      msgs("a", "b"),
    );
    expect(plan).toMatchObject({ seed: true, restart: true });
  });
});

describe("SessionRegistry", () => {
  it("seeds once, then delivers only new user messages on the same agent", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-1", ["first"]));
    expect(stub.calls.creates).toBe(1);
    expect(stub.calls.prompts[0]).toContain("User: first");

    await registry.run(runInput("ses-1", ["first", "second"]));
    expect(stub.calls.creates).toBe(1);
    expect(stub.calls.prompts).toHaveLength(2);
    expect(stub.calls.prompts[1]).toBe("second");
    expect(stub.calls.setModel).toEqual(["fake-model-a"]);
  });

  it("applies a model change mid-session via setModel", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-1", ["first"]));
    await registry.run(runInput("ses-1", ["first", "second"], { modelId: "fake-model-b" }));

    expect(stub.calls.setModel).toEqual(["fake-model-a", "fake-model-b"]);
    expect(stub.calls.creates).toBe(1);
  });

  it("mirrors /compact once after a host checkpoint, delivering swallowed messages first", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);
    const checkpoint = "<conversation-checkpoint>\n<summary>sum</summary>";

    await registry.run(runInput("ses-1", ["first"]));
    registry.observeCompaction("ses-1", [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "user", content: [{ type: "text", text: "swallowed" }] },
    ]);
    await registry.run(runInput("ses-1", [checkpoint, "next"]));

    expect(stub.calls.prompts[1]).toBe("/compact");
    expect(stub.calls.prompts[2]).toContain("swallowed");
    expect(stub.calls.prompts[2]).toContain("next");

    await registry.run(runInput("ses-1", [checkpoint, "next", "more"]));
    expect(stub.calls.prompts.filter((prompt) => prompt === "/compact")).toHaveLength(1);
    expect(stub.calls.creates).toBe(1);
  });

  it("retires idle sessions and resumes them with session/load", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub, 30);

    await registry.run(runInput("ses-1", ["first"]));
    await viWaitFor(() => expect(stub.calls.disposed).toBe(1));

    await registry.run(runInput("ses-1", ["first", "second"]));
    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.loads).toEqual(["sess-stub"]);
    expect(stub.calls.prompts[1]).toBe("second");
  });

  it("re-seeds with one warning when the retired Vibe session cannot be loaded", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], failLoad: true });
    const notices: Array<{ level: string; message: string }> = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 30,
      prestart: false,
      onNotice: (level, message) => notices.push({ level, message }),
    });
    registries.push(registry);

    await registry.run(runInput("ses-1", ["first"]));
    await viWaitFor(() => expect(stub.calls.disposed).toBe(1));
    await registry.run(runInput("ses-1", ["first", "second"]));

    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.loads).toEqual(["sess-stub"]);
    expect(stub.calls.prompts[1]).toContain("User: first");
    expect(stub.calls.prompts[1]).toContain("User: second");
    const warnings = notices.filter((notice) => notice.level === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("session/load");
  });

  it("never idle-retires while a host elicitation or question is pending", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    let questionHandler:
      | ((request: unknown) => Promise<unknown>)
      | undefined;
    const createAgent = async (
      options: Parameters<typeof stub.createAgent>[0],
    ) => {
      questionHandler = (
        options.handlers as
          | { elicitationCreate?: (request: unknown) => Promise<unknown> }
          | undefined
      )?.elicitationCreate;
      return stub.createAgent(options);
    };
    let releaseQuestion: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      releaseQuestion = resolve;
    });
    const registry = new SessionRegistry({
      createAgent,
      idleTimeoutMs: 30,
      prestart: false,
      elicitation: async () => {
        await pending;
        return { action: "decline" as const };
      },
    });
    registries.push(registry);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await registry.run(runInput("ses-elicit-idle", ["first"]));
      expect(questionHandler).toBeTypeOf("function");
      const asked = questionHandler?.({ mode: "form", message: "Pick" });
      await vi.advanceTimersByTimeAsync(100);
      expect(stub.calls.disposed).toBe(0);

      releaseQuestion?.();
      await asked;
      await vi.advanceTimersByTimeAsync(100);
      expect(stub.calls.disposed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires an unadopted prestart spare after idleTimeout without restarting it", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 30,
    });
    registries.push(registry);

    registry.warmSpare("/tmp/opencode-spare-idle");
    await viWaitFor(() => expect(stub.calls.creates).toBe(1));
    await viWaitFor(() => expect(stub.calls.disposed).toBe(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stub.calls.creates).toBe(1);
  });

  it("adopts a prestart spare and replaces it after adoption", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: true,
    });
    registries.push(registry);
    registry.warmSpare("/tmp/opencode-spare-adopt");
    await viWaitFor(() => expect(stub.calls.creates).toBe(1));

    const result = await registry.run({
      ...runInput("ses-adopt", ["hello"]),
      cwd: "/tmp/opencode-spare-adopt",
    });
    expect(result.text).toBe("ok");
    expect(stub.calls.prompts).toHaveLength(1);
    // The adopted spare served the turn; one replacement spare warms behind.
    await viWaitFor(() => expect(stub.calls.creates).toBe(2));
  });

  it("does not restart a failed spare in a loop; the next real session spawns normally", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    let attempts = 0;
    const createAgent = async (
      options: Parameters<typeof stub.createAgent>[0],
    ) => {
      attempts += 1;
      if (attempts === 1) throw new Error("spare initialize failed");
      return stub.createAgent(options);
    };
    const registry = new SessionRegistry({
      createAgent,
      idleTimeoutMs: 0,
      prestart: true,
    });
    registries.push(registry);

    registry.warmSpare("/tmp/opencode-spare-fail");
    await viWaitFor(() => expect(attempts).toBe(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(attempts).toBe(1);

    const result = await registry.run({
      ...runInput("ses-after-spare-fail", ["hello"]),
      cwd: "/tmp/opencode-spare-fail",
    });
    expect(result.text).toBe("ok");
    expect(stub.calls.prompts).toHaveLength(1);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  it("skips an exited prestart spare and lets the real session cold-spawn normally", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    let attempts = 0;
    const createAgent = async (
      options: Parameters<typeof stub.createAgent>[0],
    ) => {
      const agent = await stub.createAgent(options);
      attempts += 1;
      if (attempts === 1) {
        return {
          ...agent,
          processManager: { liveCount: 0, liveHandles: () => [], killAllSync: () => 0 },
        } as never;
      }
      return agent;
    };
    const registry = new SessionRegistry({
      createAgent,
      idleTimeoutMs: 0,
      prestart: true,
    });
    registries.push(registry);

    registry.warmSpare("/tmp/opencode-spare-exited");
    await viWaitFor(() => expect(stub.calls.creates).toBe(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stub.calls.creates).toBe(1);

    const result = await registry.run({
      ...runInput("ses-after-spare-exit", ["hello"]),
      cwd: "/tmp/opencode-spare-exited",
    });
    expect(result.text).toBe("ok");
    expect(stub.calls.prompts).toHaveLength(1);
    await viWaitFor(() => expect(stub.calls.creates).toBeGreaterThanOrEqual(2));
  });

  it("keeps an unverified marker after a failed turn and refuses the next turn without replay proof", async () => {
    const stub = makeStubCreateAgent({ failRunTask: true });
    const registry = makeRegistry(stub);

    await expect(registry.run(runInput("ses-1", ["first"]))).rejects.toThrow(/agent exploded/);
    // The stub's load replays no user messages, so delivery of the failed
    // prompt cannot be proven: refuse instead of resending blind.
    await expect(registry.run(runInput("ses-1", ["first"]))).rejects.toThrow(
      /could not be proven/,
    );
    expect(stub.calls.creates).toBe(2);
    // And it stays refused (stale), never silently re-seeded.
    await expect(registry.run(runInput("ses-1", ["first"]))).rejects.toThrow(
      /could not be proven/,
    );
  });

  it("recovers from a stale-turn refusal by cancelling and resending the identical prompt", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], failStaleTimes: 2 });
    const registry = makeRegistry(stub);

    const result = await registry.run(runInput("ses-1", ["first"]));

    expect(result.text).toBe("ok");
    // Three dispatches of the identical seed (initial + 2 resends).
    expect(stub.calls.prompts).toHaveLength(3);
    expect(stub.calls.prompts[1]).toBe(stub.calls.prompts[0]);
    expect(stub.calls.prompts[2]).toBe(stub.calls.prompts[0]);
    expect(stub.calls.creates).toBe(1);
  });

  it("redelivers after a pre-admission refusal (nothing ran)", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], failPreAdmission: true });
    const registry = makeRegistry(stub);

    await expect(registry.run(runInput("ses-1", ["first"]))).rejects.toThrow(/invalid params/);
    await expect(registry.run(runInput("ses-1", ["first", "second"]))).rejects.toThrow(
      /invalid params/,
    );
    // Same agent kept (no poison, no re-seed): the marker was unmarked.
    expect(stub.calls.creates).toBe(1);
  });

  it("never idle-retires a session while a turn is in flight (F2)", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTaskTimes: 2 });
    const registry = makeRegistry(stub, 40);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      stub.calls.releaseRunTask = null;
      const first = registry.run(runInput("ses-1", ["first"]));
      await vi.advanceTimersByTimeAsync(0);
      expect(stub.calls.prompts).toHaveLength(1);
      stub.calls.releaseRunTask?.();
      await first;

      // Second turn starts immediately and is held past the 40 ms idle
      // window armed at the first settle.
      const second = registry.run(runInput("ses-1", ["first", "second"]));
      await vi.advanceTimersByTimeAsync(0);
      expect(stub.calls.prompts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(120);
      expect(stub.calls.disposed).toBe(0);
      stub.calls.releaseRunTask?.();
      const result = await second;

      expect(result.text).toBe("ok");
      expect(stub.calls.creates).toBe(1);
      expect(stub.calls.disposed).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves the thinking option by ACP category, not by historical id", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      thinkingOptionId: "effort",
      thinkingCategory: "thought_level",
    });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-1", ["first"], { thinking: "high" }));

    expect(stub.calls.setConfigOption).toEqual([{ configId: "effort", value: "high" }]);
    // Same child, same level: no redundant rewrite on the next turn.
    await registry.run(runInput("ses-1", ["first", "second"], { thinking: "high" }));
    expect(stub.calls.setConfigOption).toHaveLength(1);
    expect(stub.calls.options[0]?.handlers).toEqual({ fs: false, terminal: false });
  });

  it("switches model and thinking together across turns (F9 case 6)", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["high"], "fake-model-b": ["low", "max"] },
    });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-1", ["one"], { thinking: "high" }));
    await registry.run(
      runInput("ses-1", ["one", "two"], { modelId: "fake-model-b", thinking: "low" }),
    );

    expect(stub.calls.setModel).toEqual(["fake-model-a", "fake-model-b"]);
    expect(stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "low" },
    ]);
    expect(stub.calls.prompts).toHaveLength(2);
  });

  it("resets a pinned agent exactly once before model selection (F10)", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], pinnedAgent: "gem-orchestrator" });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-1", ["one"], { modelId: "fake-model-b" }));
    await registry.run(runInput("ses-1", ["one", "two"], { modelId: "fake-model-b" }));

    expect(stub.calls.setConfigOption).toEqual([{ configId: "agent", value: "default" }]);
    expect(stub.calls.setModel).toEqual(["fake-model-b"]);
    expect(stub.calls.prompts).toHaveLength(2);
  });

  it("propagates a config rejection that is not the thinking write", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      pinnedAgent: "gem-orchestrator",
      failSetConfigOption: true,
    });
    const registry = makeRegistry(stub);
    await expect(
      registry.run(runInput("ses-1", ["one"], { thinking: "high" })),
    ).rejects.toThrow(/agent rejected config option 'agent' value 'default'/);
    expect(stub.calls.prompts).toEqual([]);
  });

  it("restarts fresh and seeded after a ConfigOptionRejectedError on setModel", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      rejectSetModelFor: new Set(["fake-model-b"]),
      rejectSetModelTimes: 1,
    });
    const notices: Array<{ level: string; message: string }> = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      onNotice: (level, message) => notices.push({ level, message }),
    });
    registries.push(registry);

    await registry.run(runInput("ses-model", ["one"]));
    const switched = await registry.run(
      runInput("ses-model", ["one", "two"], { modelId: "fake-model-b" }),
    );
    expect(switched.text).toBe("ok");
    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.disposed).toBeGreaterThanOrEqual(1);
    expect(stub.calls.prompts).toHaveLength(2);
    expect(stub.calls.prompts[1]).toContain("User: one");
    expect(stub.calls.prompts[1]).toContain("User: two");
    const warnings = notices.filter((notice) => notice.level === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/fake-model-b/);
    expect(warnings[0]?.message).toMatch(/rejected by vibe-acp/);
    expect(warnings[0]?.message).toMatch(/fresh seeded Vibe session/);
    expect(
      (sessionMaps(registry).entries.get("ses-model") as Record<string, unknown>)[
        "modelId"
      ],
    ).toBe("fake-model-b");

    // The restarted session stays usable and reuses the requested model.
    await registry.run(
      runInput("ses-model", ["one", "two", "three"], { modelId: "fake-model-b" }),
    );
    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.setModel).toEqual([
      "fake-model-a",
      "fake-model-b",
      "fake-model-b",
    ]);
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("restarts fresh and seeded after a ConfigOptionRejectedError on the pinned-agent reset", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      pinnedAgent: "gem-orchestrator",
      failSetConfigOptionTimes: 1,
    });
    const notices: Array<{ level: string; message: string }> = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      onNotice: (level, message) => notices.push({ level, message }),
    });
    registries.push(registry);

    const result = await registry.run(runInput("ses-agent-reset", ["one"]));
    expect(result.text).toBe("ok");
    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.disposed).toBeGreaterThanOrEqual(1);
    expect(stub.calls.setConfigOption).toEqual([
      { configId: "agent", value: "default" },
      { configId: "agent", value: "default" },
    ]);
    expect(stub.calls.setModel).toEqual(["fake-model-a"]);
    expect(stub.calls.prompts).toHaveLength(1);
    expect(stub.calls.prompts[0]).toContain("User: one");
    const warnings = notices.filter((notice) => notice.level === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toMatch(/pinned agent/);
    expect(warnings[0]?.message).toMatch(/rejected by vibe-acp/);
    expect(warnings[0]?.message).toMatch(/fresh seeded Vibe session/);
  });

  it("falls back once when the agent rejects a config-pinned thinking write", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      failSetConfigOption: true,
    });
    const notices: Array<{ level: string; message: string }> = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      onNotice: (level, message) => notices.push({ level, message }),
    });
    registries.push(registry);

    await registry.run(runInput("ses-1", ["first"], { thinking: "high" }));
    expect(stub.calls.prompts).toHaveLength(1);
    expect(stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
    ]);
    expect(
      notices.filter((notice) => /rejected by vibe-acp/.test(notice.message)),
    ).toHaveLength(1);

    // The pin verdict is cached for this session/model: no retry or warning.
    await registry.run(runInput("ses-1", ["first", "second"], { thinking: "low" }));
    expect(stub.calls.prompts).toHaveLength(2);
    expect(stub.calls.setConfigOption).toHaveLength(1);
    expect(
      notices.filter((notice) => /rejected by vibe-acp/.test(notice.message)),
    ).toHaveLength(1);
  });

  it("clamps a thinking level against the live session and warns", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
    });
    const notices: string[] = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      onNotice: (_level, message) => notices.push(message),
    });
    registries.push(registry);

    await registry.run(runInput("ses-1", ["first"], { thinking: "max" }));
    expect(stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
    ]);
    expect(notices.some((message) => /"max".*"high"/.test(message))).toBe(true);
    expect(stub.calls.prompts).toHaveLength(1);
  });

  it("pins the live default when no variant is selected and omits explicit off without an option", async () => {
    const pin = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      defaultThinkingByModel: { "fake-model-a": "low" },
    });
    const pinRegistry = makeRegistry(pin);
    await pinRegistry.run(runInput("ses-1", ["first"]));
    expect(pin.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "low" },
    ]);

    const off = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
    });
    const offRegistry = makeRegistry(off);
    await offRegistry.run(runInput("ses-1", ["first"], { thinking: "off" }));
    expect(off.calls.setConfigOption).toEqual([]);
    expect(off.calls.prompts).toHaveLength(1);
  });

  it("resets cached thinking and pin verdict on a model switch", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: {
        "fake-model-a": ["low", "high"],
        "fake-model-b": ["low", "high"],
      },
      failThinkingForModels: new Set(["fake-model-a"]),
    });
    const notices: string[] = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      onNotice: (_level, message) => notices.push(message),
    });
    registries.push(registry);

    await registry.run(runInput("ses-1", ["one"], { thinking: "high" }));
    await registry.run(
      runInput("ses-1", ["one", "two"], {
        modelId: "fake-model-b",
        thinking: "high",
      }),
    );
    await registry.run(
      runInput("ses-1", ["one", "two", "three"], {
        modelId: "fake-model-a",
        thinking: "high",
      }),
    );

    expect(stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "high" },
    ]);
    expect(
      notices.filter((message) => /rejected by vibe-acp/.test(message)),
    ).toHaveLength(2);
  });

  it("aborts during a config write without dispatching a prompt", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      holdSetConfigOption: true,
    });
    const registry = makeRegistry(stub);
    const controller = new AbortController();
    const running = registry.run(
      runInput("ses-1", ["first"], {
        thinking: "high",
        signal: controller.signal,
      }),
    );
    await viWaitFor(() => {
      if (stub.calls.setConfigOption.length === 0) throw new Error("config write not started");
    });
    controller.abort();
    stub.calls.releaseSetConfigOption?.();
    await expect(running).rejects.toThrow(/abort/i);
    expect(stub.calls.prompts).toEqual([]);
  });

  it("caches Vibe titles and reports them only for claimed sessions", async () => {
    const observed: Array<[string, string]> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], titleOnRun: "  Fix   the parser  " });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      onVibeTitle: async (sessionID, title) => {
        observed.push([sessionID, title]);
      },
    });
    registries.push(registry);

    await registry.run(runInput("ses-1", ["first"]));
    expect(registry.titleFor("ses-1")).toBe("Fix the parser");
    // Unclaimed: the host title is not ours to replace, so no callback.
    expect(observed).toEqual([]);

    registry.claimTitle("ses-1", "Fix the parser");
    await registry.run(runInput("ses-1", ["first", "second"]));
    expect(observed).toEqual([["ses-1", "Fix the parser"]]);
    expect(registry.ownsTitle("ses-1", "Fix the parser")).toBe(true);
    registry.clearClaimedTitle("ses-1");
    expect(registry.ownsTitle("ses-1", "Fix the parser")).toBe(false);
  });

  it("different OpenCode sessions never share a Vibe session", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-1", ["first"]));
    await registry.run(runInput("ses-2", ["first"]));

    expect(stub.calls.creates).toBe(2);
  });
});

async function viWaitFor(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function sessionMaps(registry: SessionRegistry): {
  locks: Map<string, Promise<void>>;
  contexts: Map<string, unknown>;
  advertisedPending: Map<string, unknown>;
  entries: Map<string, unknown>;
} {
  return registry as unknown as {
    locks: Map<string, Promise<void>>;
    contexts: Map<string, unknown>;
    advertisedPending: Map<string, unknown>;
    entries: Map<string, unknown>;
  };
}

describe("SessionRegistry per-session map cleanup", () => {
  it("releases lock and context entries when a session is disposed", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);

    await registry.run(runInput("ses-dispose", ["first"]));
    registry.observeContext("ses-dispose", [
      { id: "msg-1", role: "user", model: { providerID: "vibe-agent" } },
    ]);
    expect(sessionMaps(registry).contexts.has("ses-dispose")).toBe(true);
    await viWaitFor(() => {
      if (sessionMaps(registry).locks.has("ses-dispose")) throw new Error("lock retained");
    });

    await registry.disposeSession("ses-dispose");

    expect(sessionMaps(registry).locks.has("ses-dispose")).toBe(false);
    expect(sessionMaps(registry).contexts.has("ses-dispose")).toBe(false);
    expect(stub.calls.disposed).toBe(1);
  });

  it("releases the lock after a failed initialization", async () => {
    const registry = new SessionRegistry({
      createAgent: async () => {
        throw new Error("initialize failed");
      },
      idleTimeoutMs: 0,
      prestart: false,
    });
    registries.push(registry);

    await expect(registry.run(runInput("ses-init", ["first"]))).rejects.toThrow(
      /initialize failed/,
    );

    await viWaitFor(() => {
      if (sessionMaps(registry).locks.size !== 0) throw new Error("lock retained");
    });
    expect(sessionMaps(registry).locks.size).toBe(0);
  });

  it("keeps the session usable after a pre-dispatch abort once inflight is persisted", async () => {
    const base = new MemorySessionStore();
    const controller = new AbortController();
    let aborted = false;
    const store: SessionStore = {
      load: () => base.load(),
      save(rows, deletedSessionIDs = []) {
        base.save(rows, deletedSessionIDs);
        if (
          !aborted &&
          rows.some(
            (row) => row.sessionID === "ses-preabort" && row.inflight !== undefined,
          )
        ) {
          aborted = true;
          controller.abort(new Error("caller cancelled"));
        }
      },
    };
    const stub = makeStubCreateAgent({ chunks: ["ok"], failOnAbort: true });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
    });
    registries.push(registry);

    await expect(
      registry.run(runInput("ses-preabort", ["first"], { signal: controller.signal })),
    ).rejects.toThrow(/caller cancelled/);
    expect(stub.calls.prompts).toEqual([]);
    expect(
      (sessionMaps(registry).entries.get("ses-preabort") as Record<string, unknown> | undefined)?.[
        "inflight"
      ],
    ).toBeUndefined();

    const next = registry.run(runInput("ses-preabort", ["first", "second"]));
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    expect(stub.calls.prompts[0]).toContain("User: first");
    expect(stub.calls.prompts[0]).toContain("User: second");
    stub.calls.releaseRunTask?.();
    await expect(next).resolves.toMatchObject({ stopReason: "cancelled" });
  });

  it("releases the lock after an aborted turn", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], failOnAbort: true });
    const registry = makeRegistry(stub);
    const controller = new AbortController();

    const turn = registry.run(
      runInput("ses-abort", ["first"], { signal: controller.signal }),
    );
    await viWaitFor(() => {
      if (stub.calls.prompts.length !== 1) throw new Error("prompt not dispatched");
    });
    controller.abort(new Error("caller cancelled"));

    await expect(turn).rejects.toThrow(/caller cancelled/);

    await viWaitFor(() => {
      if (sessionMaps(registry).locks.has("ses-abort")) throw new Error("lock retained");
    });
    expect(sessionMaps(registry).locks.has("ses-abort")).toBe(false);
  });

  it("keeps a queued lock alive until both turns finish and disposal waits", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTaskTimes: 2 });
    const registry = makeRegistry(stub);

    const first = registry.run(runInput("ses-queue", ["one"]));
    await viWaitFor(() => {
      if (stub.calls.prompts.length !== 1) throw new Error("first turn not dispatched");
    });
    const second = registry.run(runInput("ses-queue", ["one", "two"]));
    expect(sessionMaps(registry).locks.has("ses-queue")).toBe(true);

    const disposing = registry.disposeSession("ses-queue");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stub.calls.disposed).toBe(0);
    expect(sessionMaps(registry).locks.has("ses-queue")).toBe(true);

    stub.calls.releaseRunTask?.();
    await first;
    await viWaitFor(() => {
      if (stub.calls.prompts.length !== 2) throw new Error("second turn not dispatched");
    });
    expect(sessionMaps(registry).locks.has("ses-queue")).toBe(true);

    stub.calls.releaseRunTask?.();
    const secondResult = await second;
    expect(secondResult.text).toBe("ok");
    await disposing;
    await viWaitFor(() => {
      if (sessionMaps(registry).locks.has("ses-queue")) throw new Error("lock retained");
    });
    expect(sessionMaps(registry).contexts.has("ses-queue")).toBe(false);
    expect(stub.calls.disposed).toBe(1);
  });

  it("clears indexed contexts and settled locks on disposeAll", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);
    await registry.run(runInput("ses-all-a", ["first"]));
    await registry.run(runInput("ses-all-b", ["first"]));
    registry.observeContext("ses-all-a", [{ id: "a", role: "user" }]);
    registry.observeContext("ses-all-b", [{ id: "b", role: "assistant" }]);
    await viWaitFor(() => {
      if (sessionMaps(registry).locks.size !== 0) throw new Error("locks retained");
    });

    await registry.disposeAll();

    expect(sessionMaps(registry).contexts.size).toBe(0);
    expect(sessionMaps(registry).locks.size).toBe(0);
    expect(sessionMaps(registry).entries.size).toBe(0);
  });

  it("does not recreate an entry when an active turn finishes after disposeAll", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub);
    const turn = registry.run(runInput("ses-dispose-race", ["first"]));
    await viWaitFor(() => {
      if (stub.calls.prompts.length !== 1) throw new Error("first turn not dispatched");
    });
    registry.observeContext("ses-dispose-race", [{ id: "m-1", role: "user" }]);

    await registry.disposeAll();
    await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });

    await viWaitFor(() => {
      if (sessionMaps(registry).locks.has("ses-dispose-race")) throw new Error("lock retained");
    });
    expect(sessionMaps(registry).entries.size).toBe(0);
    expect(sessionMaps(registry).contexts.size).toBe(0);
    expect(sessionMaps(registry).locks.size).toBe(0);
    expect(stub.calls.disposed).toBe(1);
  });

  it("releases a newly created agent when disposeAll races initialization", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    let releaseAgent: ((agent: Awaited<ReturnType<typeof stub.createAgent>>) => void) | undefined;
    const registry = new SessionRegistry({
      createAgent: () =>
        new Promise((resolve) => {
          releaseAgent = resolve;
        }),
      idleTimeoutMs: 0,
      prestart: false,
    });
    registries.push(registry);
    const turn = registry.run(runInput("ses-init-race", ["first"]));
    await viWaitFor(() => {
      if (releaseAgent === undefined) throw new Error("createAgent not called");
    });

    await registry.disposeAll();
    releaseAgent(await stub.createAgent({ projectDir: "/tmp/opencode-sessions" } as never));

    await expect(turn).rejects.toThrow(/session registry is disposed/);
    await viWaitFor(() => {
      if (sessionMaps(registry).locks.size !== 0) throw new Error("lock retained");
    });
    expect(sessionMaps(registry).entries.size).toBe(0);
    expect(stub.calls.disposed).toBe(1);
  });

  it("rejects queued work after disposeAll without recreating entries", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub);
    const first = registry.run(runInput("ses-dispose-queue", ["one"]));
    await viWaitFor(() => {
      if (stub.calls.prompts.length !== 1) throw new Error("first turn not dispatched");
    });
    const queued = registry.run(runInput("ses-dispose-queue", ["one", "two"]));

    await registry.disposeAll();
    await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
    await expect(queued).rejects.toThrow(/session registry is disposed/);

    await viWaitFor(() => {
      if (sessionMaps(registry).locks.size !== 0) throw new Error("lock retained");
    });
    expect(sessionMaps(registry).entries.size).toBe(0);
    expect(sessionMaps(registry).contexts.size).toBe(0);
  });
});
