import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { SessionRegistry, type SessionRunInput } from "../../src/sessions.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function input(sessionID: string, prompt: LanguageModelV3Prompt): SessionRunInput {
  return { sessionID, cwd: "/tmp/opencode-fork", modelId: "fake-model-a", prompt };
}

const snapshot = [
  { id: "u1", role: "user" },
  { id: "a1", role: "assistant", providerID: "vibe-agent" },
  { id: "u2", role: "user" },
  { id: "a2", role: "assistant", providerID: "vibe-agent" },
  { id: "u3", role: "user" },
];

describe("native fork/rewind lineage (R16)", () => {
  it("falls back to a seeded restart when the packed seed has no before edge (N4)", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);

    // Legacy string boundary = before(u2). The seed journal entry packs
    // one+two, so no journal edge ends at or before u2's index: PVLPM
    // edge semantics fall back to a seeded restart (previously this
    // forked at the packed entry and trimmed lineage inside it).
    await registry.applyFork("ses-1", "u2");
    expect(stub.calls.forks).toEqual([]);

    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    const lastPrompt = stub.calls.prompts.at(-1) ?? "";
    expect(lastPrompt).toContain("User: one");
    expect(lastPrompt).toContain("User: two");
  });

  it("rewinds at the boundary and redelivers only the cut tail", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);

    // Boundary at u3: _rewind/to drops the entry CONTAINING u3 (the
    // follow-up entry, replay-1) and everything after it, keeping
    // "one"+"two" (N4 corrected semantics - named entry is removed).
    await registry.applyRevert("ses-1", "u3");
    expect(stub.calls.rewinds).toEqual(["replay-1"]);

    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("falls back to a seeded restart when the boundary is unmappable", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one")]));
    registry.observeContext("ses-1", snapshot);
    await registry.applyFork("ses-1", "nope-not-in-snapshot");
    const createsBefore = stub.calls.creates;
    await registry.run(input("ses-1", [user("one"), user("two")]));
    // Seeded restart (the prompt is the full transcript again, not an
    // incremental "two"); the prestart spare may satisfy the spawn.
    expect(stub.calls.creates).toBeGreaterThanOrEqual(createsBefore);
    expect(stub.calls.prompts.at(-1)).toContain("User: one");
    expect(stub.calls.prompts.at(-1)).toContain("User: two");
  });
});

describe("lineage after a host compaction", () => {
  const checkpoint = "<conversation-checkpoint>\n<summary>sum</summary>";
  const compacted = [
    { id: "cp", role: "user" },
    { id: "u3", role: "user" },
    { id: "a3", role: "assistant", providerID: "vibe-agent" },
    { id: "u4", role: "user" },
  ];

  // Two turns, a compaction, then two more turns. The first journal held as
  // many positions as the new message list, so a count alone looks aligned.
  async function compactedRegistry(idleTimeoutMs = 0) {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "/compact", "three", "four"],
    });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs,
      prestart: false,
    });
    registries.push(registry);
    await registry.run(input("ses-1", [user("one")]));
    await registry.run(input("ses-1", [user("one"), user("two")]));
    registry.observeCompaction("ses-1", [user("one"), user("two")] as never);
    await registry.run(input("ses-1", [user(checkpoint), user("three")]));
    await registry.run(input("ses-1", [user(checkpoint), user("three"), user("four")]));
    registry.observeContext("ses-1", compacted);
    return { stub, registry };
  }

  it("undo reseeds instead of rewinding to a pre-compaction message", async () => {
    const { stub, registry } = await compactedRegistry();
    await registry.applyRevert("ses-1", "u4");
    expect(stub.calls.rewinds).toEqual([]);

    await registry.run(input("ses-1", [user(checkpoint), user("three"), user("other")]));
    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.prompts.at(-1)).toContain("User: three");
    expect(stub.calls.prompts.at(-1)).toContain("User: other");

    // The reseeded session has a complete journal again: native undo works.
    await registry.run(
      input("ses-1", [user(checkpoint), user("three"), user("other"), user("five")]),
    );
    registry.observeContext("ses-1", [...compacted, { id: "u5", role: "user" }]);
    await registry.applyRevert("ses-1", "u5");
    expect(stub.calls.rewinds).toEqual(["replay-1"]);
  });

  it("fork reseeds instead of cutting at a pre-compaction message", async () => {
    const { stub, registry } = await compactedRegistry();
    await registry.applyFork("ses-1", { type: "through", messageID: "u3" });
    expect(stub.calls.forks).toEqual([]);
    await registry.run(input("ses-1", [user(checkpoint), user("three"), user("other")]));
    expect(stub.calls.prompts.at(-1)).toContain("User: three");
  });

  it("undo of a retired session reseeds on the same turn", async () => {
    const { stub, registry } = await compactedRegistry(20);
    await viWaitFor(() => {
      const entry = (
        registry as unknown as { entries: Map<string, { kind: string }> }
      ).entries.get("ses-1");
      if (entry?.kind !== "retired") throw new Error("not retired yet");
    });
    await registry.applyRevert("ses-1", "u4");
    await registry.run(input("ses-1", [user(checkpoint), user("three"), user("four")]));
    expect(stub.calls.rewinds).toEqual([]);
    expect(stub.calls.prompts.at(-1)).toContain("User: three");
    expect(stub.calls.prompts.at(-1)).toContain("User: four");
  });
});

describe("fork boundaries before/through (N4)", () => {
  async function seededRegistry() {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);
    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);
    return { stub, registry };
  }

  // Journal shape in these tests: the seed entry (replay-0) packs
  // one+two (covers 2); the follow-up entry (replay-1) carries three.

  it("through a user boundary retains that user (fork at its journal entry)", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-1", { type: "through", messageID: "u2" });
    expect(stub.calls.forks).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("through an assistant boundary retains the turn it ended", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-1", { type: "through", messageID: "a2" });
    expect(stub.calls.forks).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("before an assistant boundary keeps the same edge as through", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-1", { type: "before", messageID: "a2" });
    expect(stub.calls.forks).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("revert to a user boundary rewinds the entry containing it (packed seed goes whole)", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyRevert("ses-1", "u2");
    // Real _rewind/to drops the named entry and everything after it. u2
    // sits in the packed seed entry, so the whole entry goes and the
    // next prompt re-seeds [one, two] into the emptied session.
    expect(stub.calls.rewinds).toEqual(["replay-0"]);
    await registry.run(input("ses-1", [user("one"), user("two")]));
    const lastPrompt = stub.calls.prompts.at(-1) ?? "";
    expect(lastPrompt).toContain("User: one");
    expect(lastPrompt).toContain("User: two");
  });

  it("revert to an assistant boundary rewinds the following entry", async () => {
    const { stub, registry } = await seededRegistry();
    // To a2 (the answer after u2): nothing after a2 is retained, so the
    // entry carrying u3 is the one removed.
    await registry.applyRevert("ses-1", "a2");
    expect(stub.calls.rewinds).toEqual(["replay-1"]);
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");
  });

  it("parent->child fork: child adopts the forked session trimmed, parent untouched", async () => {
    const { stub, registry } = await seededRegistry();
    await registry.applyFork("ses-child", { type: "through", messageID: "u2" }, "ses-1");
    expect(stub.calls.forks).toEqual(["replay-0"]);

    // Child host history after a through-u2 fork is [one, two]; the next
    // ask continues the forked Vibe session instead of re-seeding.
    await registry.run(input("ses-child", [user("one"), user("two"), user("three")]));
    expect(stub.calls.prompts.at(-1)).toBe("three");

    // Parent lineage is not trimmed by the child's fork.
    await registry.run(input("ses-1", [user("one"), user("two"), user("three"), user("four")]));
    expect(stub.calls.prompts.at(-1)).toBe("four");
  });
});

describe("thinking state reset on lineage changes", () => {
  it("re-applies thinking after a fork", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);
    const withThinking = (texts: LanguageModelV3Prompt) =>
      registry.run({ ...input("ses-1", texts), thinking: "high" });

    await withThinking([user("one"), user("two")]);
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(1);
    registry.observeContext("ses-1", snapshot);
    await registry.applyFork("ses-1", { type: "through", messageID: "u2" });
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(2);
  });

  it("re-applies thinking after a revert", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
    });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);
    const withThinking = (texts: LanguageModelV3Prompt) =>
      registry.run({ ...input("ses-1", texts), thinking: "high" });

    await withThinking([user("one"), user("two")]);
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(1);
    registry.observeContext("ses-1", snapshot);
    await registry.applyRevert("ses-1", "u3");
    await withThinking([user("one"), user("two"), user("three")]);
    expect(stub.calls.setConfigOption).toHaveLength(2);
  });
});

describe("foreign catch-up (R16)", () => {
  it("delivers another provider's turns ahead of the new ask without re-seeding", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({ createAgent: stub.createAgent, idleTimeoutMs: 0 });
    registries.push(registry);

    await registry.run(input("ses-1", [user("one")]));
    const before = stub.calls.creates;

    const prompt: LanguageModelV3Prompt = [
      user("one"),
      {
        role: "assistant",
        content: [{ type: "text", text: "foreign answer" }],
      } as never,
      user("two"),
      user("three"),
    ];
    registry.observeContext("ses-1", [
      { id: "u1", role: "user" },
      { id: "foreign-1", role: "assistant", providerID: "anthropic" },
      { id: "u2", role: "user" },
      { id: "u3", role: "user" },
    ]);
    await registry.run(input("ses-1", prompt));

    expect(stub.calls.creates).toBe(before);
    const delivered = stub.calls.prompts.at(-1) ?? "";
    expect(delivered).toContain("foreign answer");
    expect(delivered).toContain("two");
    expect(delivered).toContain("three");
    expect(delivered).not.toContain("User: one");
  });
});

describe("lineage operations share the per-session queue (Check 5)", () => {
  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 50; i += 1) await Promise.resolve();
  }

  async function seededWithHeldTurn() {
    const config = { chunks: ["ok"], replayUserTexts: ["one", "two", "three"] };
    const stub = makeStubCreateAgent(config);
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
    });
    registries.push(registry);
    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);
    (config as { holdRunTask?: boolean }).holdRunTask = true;
    const running = registry.run(
      input("ses-1", [user("one"), user("two"), user("three"), user("four")]),
    );
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(3));
    return { stub, registry, running };
  }

  it("queues applyRevert behind a live turn", async () => {
    const { stub, registry, running } = await seededWithHeldTurn();
    const reverting = registry.applyRevert("ses-1", "u3");
    await flushMicrotasks();
    expect(stub.calls.rewinds).toEqual([]);
    stub.calls.releaseRunTask?.();
    await running;
    await reverting;
    expect(stub.calls.rewinds).toEqual(["replay-1"]);
  });

  it("queues same-session applyFork behind a live turn", async () => {
    const { stub, registry, running } = await seededWithHeldTurn();
    const forking = registry.applyFork("ses-1", { type: "through", messageID: "u2" });
    await flushMicrotasks();
    expect(stub.calls.forks).toEqual([]);
    stub.calls.releaseRunTask?.();
    await running;
    await forking;
    expect(stub.calls.forks).toEqual(["replay-0"]);
  });

  it("serializes overlapping applyReverts", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let rewinds = 0;
    const createAgent = async (
      options: Parameters<typeof stub.createAgent>[0],
    ) => {
      const agent = await stub.createAgent(options);
      return new Proxy(agent, {
        get(target, prop, receiver) {
          if (prop === "rewindTo") {
            return async (...args: unknown[]) => {
              rewinds += 1;
              if (rewinds === 1) {
                markFirstStarted();
                await firstGate;
              }
              return (target as unknown as {
                rewindTo: (...a: unknown[]) => Promise<void>;
              }).rewindTo(...args);
            };
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
    };
    const registry = new SessionRegistry({
      createAgent,
      idleTimeoutMs: 0,
      prestart: false,
    });
    registries.push(registry);
    await registry.run(input("ses-1", [user("one"), user("two")]));
    await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
    registry.observeContext("ses-1", snapshot);

    const first = registry.applyRevert("ses-1", "u3");
    await firstStarted;
    const second = registry.applyRevert("ses-1", "u2");
    await flushMicrotasks();
    expect(rewinds).toBe(1);
    releaseFirst();
    await Promise.all([first, second]);
    expect(rewinds).toBe(2);
  });
});

describe("compaction with pending lineage cuts (Check 5)", () => {
  const delivered = [
    { role: "user" as const, content: [{ type: "text" as const, text: "one" }] },
    { role: "user" as const, content: [{ type: "text" as const, text: "two" }] },
    { role: "user" as const, content: [{ type: "text" as const, text: "three" }] },
  ];

  for (const kind of ["revert", "fork"] as const) {
    it(`marks history unplaced when compaction runs with a pending ${kind} cut`, async () => {
      const stub = makeStubCreateAgent({
        chunks: ["ok"],
        replayUserTexts: ["one", "two", "three"],
      });
      const reasons: string[] = [];
      const registry = new SessionRegistry({
        createAgent: stub.createAgent,
        idleTimeoutMs: 20,
        prestart: false,
        trace: { record: (entry) => reasons.push(entry.reason) },
      });
      registries.push(registry);
      await registry.run(input("ses-1", [user("one"), user("two")]));
      await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
      registry.observeContext("ses-1", snapshot);
      await viWaitFor(() => expect(stub.calls.disposed).toBe(1));
      if (kind === "revert") {
        await registry.applyRevert("ses-1", "u3");
      } else {
        await registry.applyFork("ses-1", { type: "through", messageID: "u2" });
      }
      // Matches the delivered prefix exactly, so without the pending-cut
      // guard compaction would clear unplaced and let the undone lineage
      // stay live.
      registry.observeCompaction("ses-1", delivered);
      const before = reasons.length;
      await registry.run(input("ses-1", [user("one"), user("two"), user("three")]));
      expect(reasons.length).toBe(before + 1);
      expect(reasons.at(-1)).toBe("rebuilt_history_unplaced");
    });
  }
});

describe("prestart spare elicitation (F1)", () => {
  it("keeps elicitation available on an adopted spare", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      elicitOnRun: { mode: "form", message: "Pick" },
    });
    const seen: unknown[] = [];
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      elicitation: async (request, ctx) => {
        seen.push([ctx.sessionID, request]);
        return { action: "accept", content: { q: "a" } };
      },
    });
    registries.push(registry);

    registry.warmSpare("/tmp/opencode-spare");
    await viWaitFor(() => {
      if (stub.calls.creates !== 1) throw new Error("spare not warmed");
    });
    // The spare was created WITH an elicitation handler present, so the
    // capability was advertised at its initialize.
    expect(typeof stub.calls.options[0]?.handlers?.elicitationCreate).toBe("function");

    await registry.run({ ...input("ses-1", [user("hi")]), cwd: "/tmp/opencode-spare" });
    expect(stub.calls.elicitations).toEqual([{ action: "accept", content: { q: "a" } }]);
    expect(seen).toEqual([["ses-1", { mode: "form", message: "Pick" }]]);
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
