import { afterEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  ConfigOptionRejectedError,
  type ConfigOption,
  type SessionUpdateEvent,
  type VibeCoreOptions,
} from "vibe-acp-client/vibe";
import { fingerprintOf } from "../../src/prompt.js";
import {
  SessionRegistry,
  planDelivery,
  type SessionRegistryDeps,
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

  it("delivers only new messages once the checkpoint itself was delivered", () => {
    const checkpoint = "<conversation-checkpoint>\n<summary>S</summary>";
    const delivered = { deliveredFingerprints: [fp(checkpoint), fp("next")], behind: [] };
    // A restart forgets mirroredHash; the delivered checkpoint still counts.
    const plan = planDelivery(delivered, msgs(checkpoint, "next", "more"));
    expect(plan).toMatchObject({ seed: false, restart: false });
    expect(plan.units).toEqual([{ text: "more", messageIndex: 2 }]);
    expect(plan.mirrorHash).toBeUndefined();
    expect(planDelivery(delivered, msgs(checkpoint, "next")).units).toEqual([]);

    const edited = planDelivery(delivered, msgs(checkpoint, "edited"));
    expect(edited).toMatchObject({ seed: true, restart: true });

    const second = "<conversation-checkpoint>\n<summary>S2</summary>";
    const again = planDelivery({ ...delivered, behind: ["swallowed"] }, msgs(second, "last"));
    expect(again.units.map((unit) => unit.text)).toEqual(["swallowed", "last"]);
    expect(again.mirrorHash).toBe(fp(second));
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

  it("sends each message once across turns and compactions", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub);
    const user = (text: string) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
    });
    const one = "<conversation-checkpoint>\n<summary>one</summary>";
    const two = "<conversation-checkpoint>\n<summary>two</summary>";

    await registry.run(runInput("ses-1", ["first"]));
    registry.observeCompaction("ses-1", [user("first")]);
    await registry.run(runInput("ses-1", [one, "next"]));
    await registry.run(runInput("ses-1", [one, "next", "more"]));
    await registry.run(runInput("ses-1", [one, "next", "more", "last"]));
    registry.observeCompaction("ses-1", [one, "next", "more", "last"].map(user));
    await registry.run(runInput("ses-1", [two, "after"]));
    await registry.run(runInput("ses-1", [two, "after", "end"]));

    expect(stub.calls.prompts.slice(1)).toEqual([
      "/compact",
      "next",
      "more",
      "last",
      "/compact",
      "after",
      "end",
    ]);
    expect(stub.calls.creates).toBe(1);
  });

  describe("failed compaction mirror (C1)", () => {
    const checkpoint = "<conversation-checkpoint>\n<summary>sum</summary>";
    const compactions = (stub: ReturnType<typeof makeStubCreateAgent>) =>
      stub.calls.prompts.filter((prompt) => prompt === "/compact");

    /** A registry with one answered turn, ready for a checkpoint turn. */
    async function compactedRegistry(
      stub: ReturnType<typeof makeStubCreateAgent>,
      extra: Partial<SessionRegistryDeps> = {},
    ) {
      const notices: string[] = [];
      const registry = new SessionRegistry({
        createAgent: stub.createAgent,
        idleTimeoutMs: 0,
        prestart: false,
        onNotice: (_level, message) => notices.push(message),
        ...extra,
      });
      registries.push(registry);
      await registry.run(runInput("ses-1", ["first"]));
      registry.observeCompaction("ses-1", [
        { role: "user", content: [{ type: "text", text: "first" }] },
      ]);
      return { registry, notices };
    }

    it("warns once, still sends the message, and does not compact again", async () => {
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        onPrompt: (text) => {
          if (text === "/compact") throw new Error("compaction\nfailed");
        },
      });
      const { registry, notices } = await compactedRegistry(stub);
      expect((await registry.run(runInput("ses-1", [checkpoint, "next"]))).text).toBe("ok");
      await registry.run(runInput("ses-1", [checkpoint, "next", "more"]));
      expect(compactions(stub)).toHaveLength(1);
      expect(stub.calls.prompts.at(-1)).toBe("more");
      expect(notices).toEqual([expect.stringContaining("(compaction failed)")]);
    });

    it("compacts on the next turn when the user aborted it", async () => {
      const abort = new AbortController();
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        onPrompt: (text) => {
          if (text !== "/compact" || abort.signal.aborted) return;
          abort.abort();
          throw new Error("cancelled");
        },
      });
      const { registry, notices } = await compactedRegistry(stub);
      await expect(
        registry.run(runInput("ses-1", [checkpoint, "next"], { signal: abort.signal })),
      ).rejects.toThrow(/abort/i);
      expect(stub.calls.prompts).toHaveLength(2);
      expect(notices).toEqual([]);

      await registry.run(runInput("ses-1", [checkpoint, "next"]));
      expect(compactions(stub)).toHaveLength(2);
      expect(stub.calls.prompts.at(-1)).toContain("next");
      expect(stub.calls.creates).toBe(1);
    });

    it.each([
      ["a finished", false],
      ["an aborted", true],
    ])("counts the spend of %s compaction before the message goes out", async (_name, aborted) => {
      let usage = 99;
      const abort = new AbortController();
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        onPrompt: (text) => {
          if (text !== "/compact") return;
          usage = 100;
          if (!aborted) return;
          abort.abort();
          throw new Error("cancelled");
        },
      });
      const { registry } = await compactedRegistry(stub, {
        readIdentity: async () => ({ id: "acct" }),
        readAccount: async () => ({
          status: "ready",
          plan: { kind: "chat", title: "Pro" },
          budget: { usagePercentage: usage, paygEnabled: true },
        }),
      });
      if (aborted) {
        await expect(
          registry.run(runInput("ses-1", [checkpoint, "next"], { signal: abort.signal })),
        ).rejects.toThrow(/abort/i);
      }
      await expect(registry.run(runInput("ses-1", [checkpoint, "next"]))).rejects.toThrow(
        /allowance is fully spent/,
      );
      expect(stub.calls.prompts.slice(1)).toEqual(["/compact"]);
    });
  });

  describe("prompts Vibe rejects as invalid (-32602)", () => {
    /** The facade's shape: a wrapped error with Vibe's reply as its cause. */
    const rejected = (message: string) =>
      Object.assign(
        new Error(`session/prompt rejected: ${message}`, {
          cause: Object.assign(new Error(message), { code: -32602 }),
        }),
        { code: "protocol" },
      );

    it("keeps the session usable and delivers the message again", async () => {
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        firstRunError: { error: rejected("Too many file mentions: 99") },
      });
      const registry = makeRegistry(stub);
      await expect(registry.run(runInput("ses-1", ["first"]))).rejects.toThrow(
        /Too many file mentions/,
      );
      await registry.run(runInput("ses-1", ["first", "second"]));
      expect(stub.calls.prompts).toHaveLength(2);
      expect(stub.calls.prompts[1]).toContain("first");
      expect(stub.calls.prompts[1]).toContain("second");
      expect(stub.calls.creates).toBe(1);
    });

    it("still refuses to guess once Vibe has worked on the prompt", async () => {
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        eventsOnRun: [{ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Edit a.ts" }],
        firstRunError: { error: rejected("bad params"), afterEvents: true },
      });
      const registry = makeRegistry(stub);
      await expect(registry.run(runInput("ses-1", ["first"]))).rejects.toThrow(/bad params/);
      await expect(registry.run(runInput("ses-1", ["first", "second"]))).rejects.toThrow(
        /could not be proven/,
      );
      expect(stub.calls.prompts).toHaveLength(1);
    });

    it("opens the session again when Vibe no longer knows it", async () => {
      let known = false;
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        onPrompt: (text) => {
          if (text !== "second" || known) return;
          known = true;
          throw rejected("Session not found: sess-stub");
        },
      });
      const registry = makeRegistry(stub);
      await registry.run(runInput("ses-1", ["first"]));
      await expect(registry.run(runInput("ses-1", ["first", "second"]))).rejects.toThrow(
        /not found/,
      );
      expect(stub.calls.disposed).toBe(1);
      await registry.run(runInput("ses-1", ["first", "second"]));
      expect(stub.calls.loads).toHaveLength(1);
      expect(stub.calls.prompts.slice(1)).toEqual(["second", "second"]);
    });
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

  it("ignores strict matching config_option_update echoes and keeps pins and allowance checks intact", async () => {
    let identityReads = 0;
    let accountReads = 0;
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      eventsOnRun: [
        {
          sessionUpdate: "config_option_update",
          configOptions: [
            { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
            {
              id: "thinking",
              name: "Thinking",
              type: "select",
              category: "thought_level",
              currentValue: "high",
            },
          ],
        },
      ],
    });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      readIdentity: async () => {
        identityReads += 1;
        return { id: "acct" };
      },
      readAccount: async () => {
        accountReads += 1;
        return {
          status: "ready",
          plan: { kind: "chat", title: "Pro" },
          budget: { usagePercentage: 10, resetAt: "2099-01-01T00:00:00.000Z", paygEnabled: false },
        };
      },
    });
    registries.push(registry);

    await registry.run(runInput("ses-echo-match", ["one"], { thinking: "high" }));
    await registry.run(runInput("ses-echo-match", ["one", "two"], { thinking: "high" }));

    expect(stub.calls.setModel).toEqual(["fake-model-a"]);
    expect(stub.calls.setConfigOption).toEqual([{ configId: "thinking", value: "high" }]);
    // Turn 1: pre-turn gate (1) + post-turn followAccount (1). Turn 2: gate skipped (0) + followAccount (1).
    expect(identityReads).toBe(3);
    expect(accountReads).toBe(3);
  });

  it.each([
    [
      "differing model",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-b" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
      ],
    ],
    [
      "differing thinking level",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "low",
        },
      ],
    ],
    [
      "non-default agent drift",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
        { id: "agent", name: "Agent", type: "select", currentValue: "gem-orchestrator" },
      ],
    ],
    [
      "unexpected mode/profile option drift",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
        { id: "mode", name: "Mode", type: "select", currentValue: "plan" },
      ],
    ],
    [
      "missing thinking option while thinking is active",
      [{ id: "model", name: "Model", type: "select", currentValue: "fake-model-a" }],
    ],
    ["empty configOptions", []],
    ["missing configOptions", undefined],
    [
      "duplicate model option ids (same value)",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
      ],
    ],
    [
      "duplicate model option ids (differing value)",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-b" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
      ],
    ],
    [
      "duplicate thinking options by id and category",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
        {
          id: "effort",
          name: "Effort",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
      ],
    ],
    [
      "conflicting option id and category (model + thought_level)",
      [
        {
          id: "model",
          name: "Model",
          type: "select",
          category: "thought_level",
          currentValue: "fake-model-a",
        },
      ],
    ],
    [
      "conflicting option id and category (model + mode)",
      [
        {
          id: "model",
          name: "Model",
          type: "select",
          category: "mode",
          currentValue: "fake-model-a",
        },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
      ],
    ],
    [
      "duplicate agent options by id and category",
      [
        { id: "model", name: "Model", type: "select", currentValue: "fake-model-a" },
        {
          id: "thinking",
          name: "Thinking",
          type: "select",
          category: "thought_level",
          currentValue: "high",
        },
        { id: "agent", name: "Agent", type: "select", currentValue: "default" },
        {
          id: "profile_agent",
          name: "Profile Agent",
          type: "select",
          category: "agent",
          currentValue: "default",
        },
      ],
    ],
  ])(
    "invalidates model, thinking, and allowance check on config_option_update with %s",
    async (_label, configOptions) => {
      let identityReads = 0;
      let accountReads = 0;
      const update: Record<string, unknown> =
        configOptions === undefined
          ? { sessionUpdate: "config_option_update" }
          : { sessionUpdate: "config_option_update", configOptions };
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        thinkingByModel: { "fake-model-a": ["low", "high"] },
        eventsOnRun: [update],
      });
      const registry = new SessionRegistry({
        createAgent: stub.createAgent,
        idleTimeoutMs: 0,
        prestart: false,
        readIdentity: async () => {
          identityReads += 1;
          return { id: "acct" };
        },
        readAccount: async () => {
          accountReads += 1;
          return {
            status: "ready",
            plan: { kind: "chat", title: "Pro" },
            budget: { usagePercentage: 10, resetAt: "2099-01-01T00:00:00.000Z", paygEnabled: false },
          };
        },
      });
      registries.push(registry);

      await registry.run(runInput("ses-echo-invalidate", ["one"], { thinking: "high" }));
      await registry.run(runInput("ses-echo-invalidate", ["one", "two"], { thinking: "high" }));

      expect(stub.calls.setModel).toEqual(["fake-model-a", "fake-model-a"]);
      expect(stub.calls.setConfigOption).toEqual([
        { configId: "thinking", value: "high" },
        { configId: "thinking", value: "high" },
      ]);
      // Turn 1: pre-turn gate (1) + post-turn followAccount (1); Turn 2: gate (1) + followAccount (1).
      expect(identityReads).toBe(4);
      expect(accountReads).toBe(4);
    },
  );
});

describe("SessionRegistry config_option_update synchronization and drift invariants", () => {
  interface ThinkingRelease {
    readonly confirmedValue?: string;
    readonly reject?: Error;
  }

  function makeControllableRegistry(config: {
    readonly models?: readonly string[];
    readonly thinkingByModel?: Readonly<Record<string, readonly string[]>>;
    readonly initialExtraOptions?: readonly ConfigOption[];
    readonly holdThinkingCalls?: ReadonlySet<number>;
  } = {}) {
    const models = config.models ?? ["fake-model-a", "fake-model-b"];
    const thinkingByModel = config.thinkingByModel ?? {
      "fake-model-a": ["low", "high"],
      "fake-model-b": ["low", "high"],
    };
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      models,
      thinkingByModel,
    });
    const timeline: string[] = [];
    let onEvent: ((event: SessionUpdateEvent) => void) | undefined;
    let currentSessionId = "sess-stub-1";
    let thinkingCallCount = 0;
    let holdWaiter: (() => void) | null = null;
    let pendingThinkingRelease: ((decision?: ThinkingRelease) => void) | null = null;
    let extraOptions = [...(config.initialExtraOptions ?? [])];

    const createAgent = async (options: VibeCoreOptions) => {
      onEvent = options.onEvent;
      const base = await stub.createAgent(options);
      const wrapSession = base.session;
      const originalActiveGetter = Object.getOwnPropertyDescriptor(
        wrapSession,
        "active",
      )?.get;
      const sessionProxy = new Proxy(wrapSession, {
        get(target, prop, receiver) {
          if (prop === "active") {
            const handle = originalActiveGetter ? originalActiveGetter.call(target) : target.active;
            if (handle === null || extraOptions.length === 0) return handle;
            return {
              ...handle,
              configOptions: [...(handle.configOptions ?? []), ...extraOptions],
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return {
        ...base,
        session: sessionProxy,
        createSession: async (opts?: Parameters<typeof base.createSession>[0]) => {
          const handle = await base.createSession(opts);
          currentSessionId = handle.sessionId;
          if (extraOptions.length === 0) return handle;
          return {
            ...handle,
            configOptions: [...(handle.configOptions ?? []), ...extraOptions],
          };
        },
        setModel: async (model: string) => {
          timeline.push(`setModel:${model}`);
          return base.setModel(model);
        },
        setConfigOption: async (configId: string, value: string) => {
          timeline.push(`setConfigOption:${configId}=${value}`);
          if (configId === "thinking") {
            thinkingCallCount += 1;
            const callNumber = thinkingCallCount;
            if (config.holdThinkingCalls?.has(callNumber) === true) {
              const decision = await new Promise<ThinkingRelease | undefined>((resolveHold) => {
                pendingThinkingRelease = resolveHold;
                const wake = holdWaiter;
                holdWaiter = null;
                wake?.();
              });
              pendingThinkingRelease = null;
              if (decision?.reject !== undefined) {
                stub.calls.setConfigOption.push({ configId, value });
                throw decision.reject;
              }
              const confirmed = await base.setConfigOption(configId, value);
              if (decision?.confirmedValue !== undefined) {
                return { ...confirmed, value: decision.confirmedValue };
              }
              return confirmed;
            }
          }
          return base.setConfigOption(configId, value);
        },
        runTask: async (
          prompt: Parameters<typeof base.runTask>[0],
          opts?: Parameters<typeof base.runTask>[1],
        ) => {
          timeline.push("prompt");
          return base.runTask(prompt, opts);
        },
      };
    };

    let identityReads = 0;
    const registry = new SessionRegistry({
      createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      readIdentity: async () => {
        identityReads += 1;
        timeline.push("allowanceRead");
        return { id: "acct" };
      },
      readAccount: async () => ({
        status: "ready",
        plan: { kind: "chat", title: "Pro" },
        budget: { usagePercentage: 10, resetAt: "2099-01-01T00:00:00.000Z", paygEnabled: false },
      }),
    });
    registries.push(registry);

    const waitThinkingHeld = (): Promise<void> =>
      pendingThinkingRelease !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            holdWaiter = resolve;
          });

    const releaseThinking = (decision?: ThinkingRelease): void => {
      if (pendingThinkingRelease === null) {
        throw new Error("no thinking write is currently held");
      }
      pendingThinkingRelease(decision);
    };

    const emitConfigUpdate = (configOptions: readonly Record<string, unknown>[]): void => {
      if (onEvent === undefined) throw new Error("onEvent not registered");
      onEvent({
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions,
        } as never,
        raw: {} as never,
      });
    };

    return {
      registry,
      stub,
      timeline,
      get identityReads() {
        return identityReads;
      },
      setExtraOptions(next: readonly ConfigOption[]) {
        extraOptions = [...next];
      },
      waitThinkingHeld,
      releaseThinking,
      emitConfigUpdate,
    };
  }

  const modelOpt = (value: string) => ({
    id: "model",
    name: "Model",
    type: "select",
    currentValue: value,
  });
  const thinkingOpt = (value: string) => ({
    id: "thinking",
    name: "Thinking",
    type: "select",
    category: "thought_level",
    currentValue: value,
  });
  const modeOpt = (value: string) => ({
    id: "mode",
    name: "Mode",
    type: "select",
    category: "mode",
    currentValue: value,
  });

  it("preserves state when a matching echo arrives BEFORE the thinking RPC response confirms the same value", async () => {
    const h = makeControllableRegistry({ holdThinkingCalls: new Set([1]) });
    const turn1 = h.registry.run(runInput("ses-before", ["one"], { thinking: "high" }));
    await h.waitThinkingHeld();
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high")]);
    h.releaseThinking({ confirmedValue: "high" });
    await turn1;

    await h.registry.run(runInput("ses-before", ["one", "two"], { thinking: "high" }));

    expect(h.stub.calls.setModel).toEqual(["fake-model-a"]);
    expect(h.stub.calls.setConfigOption).toEqual([{ configId: "thinking", value: "high" }]);
    // Turn 1: pre-turn gate + followAccount (2). Turn 2: gate skipped + followAccount (1).
    expect(h.identityReads).toBe(3);
  });

  it("preserves state when a matching echo arrives AFTER the thinking RPC response", async () => {
    const h = makeControllableRegistry({
      initialExtraOptions: [
        {
          id: "mode",
          name: "Mode",
          type: "select",
          category: "mode",
          value: "default",
        },
      ],
    });
    await h.registry.run(runInput("ses-after", ["one"], { thinking: "high" }));
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high"), modeOpt("default")]);
    await h.registry.run(runInput("ses-after", ["one", "two"], { thinking: "high" }));

    expect(h.stub.calls.setModel).toEqual(["fake-model-a"]);
    expect(h.stub.calls.setConfigOption).toEqual([{ configId: "thinking", value: "high" }]);
    expect(h.identityReads).toBe(3);
  });

  it("invalidates and re-checks allowance before Turn 2 when a conflicting thinking notification arrives during a pending write", async () => {
    const h = makeControllableRegistry({ holdThinkingCalls: new Set([1]) });
    const turn1 = h.registry.run(runInput("ses-conflict", ["one"], { thinking: "high" }));
    await h.waitThinkingHeld();
    // Conflicting thinking level arrives while setConfigOption("thinking", "high") is in flight.
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("low")]);
    // Even if the RPC subsequently resolves claiming "high", the conflicting update must not be overwritten.
    h.releaseThinking({ confirmedValue: "high" });
    await turn1;

    const turn2Start = h.timeline.length;
    await h.registry.run(runInput("ses-conflict", ["one", "two"], { thinking: "high" }));
    const turn2Timeline = h.timeline.slice(turn2Start);

    expect(h.stub.calls.setModel).toEqual(["fake-model-a", "fake-model-a"]);
    expect(h.stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "high" },
    ]);
    // Turn 2 must re-write model, re-write thinking, and re-read allowance BEFORE dispatching prompt.
    expect(turn2Timeline.slice(0, 4)).toEqual([
      "setModel:fake-model-a",
      "setConfigOption:thinking=high",
      "allowanceRead",
      "prompt",
    ]);
  });

  it("invalidates when a matching echo arrived during a pending thinking write but the RPC response returned a different value", async () => {
    const h = makeControllableRegistry({ holdThinkingCalls: new Set([1]) });
    const turn1 = h.registry.run(runInput("ses-stale-resp", ["one"], { thinking: "high" }));
    await h.waitThinkingHeld();
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high")]);
    // F11-like stale/mismatched response: response reports "low" instead of confirming "high".
    h.releaseThinking({ confirmedValue: "low" });
    await turn1;

    await h.registry.run(runInput("ses-stale-resp", ["one", "two"], { thinking: "high" }));

    expect(h.stub.calls.setModel).toEqual(["fake-model-a", "fake-model-a"]);
    expect(h.stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "high" },
    ]);
    expect(h.identityReads).toBe(4);
  });

  it.each([
    ["matching echo before rejection", "before-match"] as const,
    ["conflicting echo before rejection", "before-conflict"] as const,
    ["echo after rejection", "after"] as const,
  ])("invalidates on thinking write rejection with %s", async (_label, mode) => {
    const h = makeControllableRegistry({ holdThinkingCalls: new Set([1]) });
    const turn1 = h.registry.run(runInput("ses-reject", ["one"], { thinking: "high" }));
    await h.waitThinkingHeld();
    if (mode === "before-match") {
      h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high")]);
    } else if (mode === "before-conflict") {
      h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("low")]);
    }
    h.releaseThinking({ reject: new ConfigOptionRejectedError("thinking", "high") });
    await turn1;
    if (mode === "after") {
      h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high")]);
    }

    const turn2Start = h.timeline.length;
    await h.registry.run(runInput("ses-reject", ["one", "two"], { thinking: "high" }));
    const turn2Timeline = h.timeline.slice(turn2Start);

    expect(h.stub.calls.setModel).toEqual(["fake-model-a", "fake-model-a"]);
    expect(h.stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "high" },
    ]);
    expect(turn2Timeline.slice(0, 4)).toEqual([
      "setModel:fake-model-a",
      "setConfigOption:thinking=high",
      "allowanceRead",
      "prompt",
    ]);
  });

  it("invalidates when a turn aborts during a pending thinking write after an echo arrives", async () => {
    const h = makeControllableRegistry({ holdThinkingCalls: new Set([1]) });
    const controller = new AbortController();
    const turn1 = h.registry.run(
      runInput("ses-abort-echo", ["one"], { thinking: "high", signal: controller.signal }),
    );
    await h.waitThinkingHeld();
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high")]);
    controller.abort(new Error("user cancelled"));
    h.releaseThinking({ confirmedValue: "high" });
    await expect(turn1).rejects.toThrow(/user cancelled/);
    expect(h.stub.calls.prompts).toHaveLength(0);

    const turn2Start = h.timeline.length;
    await h.registry.run(runInput("ses-abort-echo", ["one"], { thinking: "high" }));
    const turn2Timeline = h.timeline.slice(turn2Start);

    expect(turn2Timeline.slice(0, 4)).toEqual([
      "setModel:fake-model-a",
      "setConfigOption:thinking=high",
      "allowanceRead",
      "prompt",
    ]);
  });

  it("invalidates when a stale model/thinking echo arrives after a newer configuration change", async () => {
    const h = makeControllableRegistry();
    await h.registry.run(
      runInput("ses-stale-echo", ["one"], { modelId: "fake-model-a", thinking: "high" }),
    );
    await h.registry.run(
      runInput("ses-stale-echo", ["one", "two"], { modelId: "fake-model-b", thinking: "low" }),
    );
    // Stale echo from Turn 1 arrives after Turn 2 switched to model B / low.
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high")]);

    const turn3Start = h.timeline.length;
    await h.registry.run(
      runInput("ses-stale-echo", ["one", "two", "three"], {
        modelId: "fake-model-b",
        thinking: "low",
      }),
    );
    const turn3Timeline = h.timeline.slice(turn3Start);

    expect(turn3Timeline.slice(0, 4)).toEqual([
      "setModel:fake-model-b",
      "setConfigOption:thinking=low",
      "allowanceRead",
      "prompt",
    ]);
  });

  it("invalidates when a pre-existing mode option changes value while model and thinking stay unchanged", async () => {
    const h = makeControllableRegistry({
      initialExtraOptions: [
        {
          id: "mode",
          name: "Mode",
          type: "select",
          category: "mode",
          value: "default",
        },
      ],
    });
    await h.registry.run(runInput("ses-mode-drift", ["one"], { thinking: "high" }));
    // Pre-existing mode option drifts from "default" -> "plan" while model & thinking match.
    h.emitConfigUpdate([modelOpt("fake-model-a"), thinkingOpt("high"), modeOpt("plan")]);

    const turn2Start = h.timeline.length;
    await h.registry.run(runInput("ses-mode-drift", ["one", "two"], { thinking: "high" }));
    const turn2Timeline = h.timeline.slice(turn2Start);

    expect(h.stub.calls.setModel).toEqual(["fake-model-a", "fake-model-a"]);
    expect(h.stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
      { configId: "thinking", value: "high" },
    ]);
    expect(turn2Timeline.slice(0, 4)).toEqual([
      "setModel:fake-model-a",
      "setConfigOption:thinking=high",
      "allowanceRead",
      "prompt",
    ]);
  });
});
