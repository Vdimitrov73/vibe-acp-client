import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { BridgeResult } from "../../src/bridge.js";
import { CWD_HEADER, VibeLanguageModel } from "../../src/language-model.js";
import { SessionRegistry, type SessionRunInput } from "../../src/sessions.js";
import { createSemaphore } from "../../src/semaphore.js";
import { MemorySessionStore } from "../../src/store.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

const toolSpecs = [
  { name: "subagent", description: "spawn", inputSchema: { type: "object" } },
];
const modelToolSpecs = [
  {
    type: "function" as const,
    name: "subagent",
    description: "spawn",
    inputSchema: { type: "object" },
  },
];

function continuationPrompt(parkId: string): LanguageModelV3Prompt {
  return [
    user("go"),
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: parkId,
          toolName: "subagent",
          input: JSON.stringify({ task: "x" }),
        } as never,
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: parkId,
          toolName: "subagent",
          output: { type: "text", value: "native result" },
        } as never,
      ],
    },
  ];
}

function continuationPromptWithSteer(
  parkId: string,
  text: string,
): LanguageModelV3Prompt {
  return [...continuationPrompt(parkId), user(text)];
}

function makeRegistry(
  stub: ReturnType<typeof makeStubCreateAgent>,
  replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }>,
) {
  const registry = new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    prestart: false,
    hostTools: ["subagent"],
    bridge: {
      servers: () => [],
      reply: (sessionID, rpcId, result) => replies.push({ sessionID, rpcId, result }),
    },
  });
  registries.push(registry);
  return registry;
}

function entryOf(registry: SessionRegistry, sessionID: string): Record<string, unknown> | undefined {
  const maps = registry as unknown as { entries: Map<string, unknown> };
  return maps.entries.get(sessionID) as Record<string, unknown> | undefined;
}

function lockHeld(registry: SessionRegistry, sessionID: string): boolean {
  const maps = registry as unknown as { locks: Map<string, unknown> };
  return maps.locks.has(sessionID);
}

function runInput(
  sessionID: string,
  prompt: LanguageModelV3Prompt,
  overrides: Partial<SessionRunInput> = {},
): SessionRunInput {
  return {
    sessionID,
    cwd: "/tmp/opencode-park",
    modelId: "fake-model-a",
    prompt,
    tools: toolSpecs,
    ...overrides,
  };
}

async function parkFirst(
  stub: ReturnType<typeof makeStubCreateAgent>,
  registry: SessionRegistry,
  sessionID: string,
): Promise<string> {
  const parts: LanguageModelV3StreamPart[] = [];
  const first = registry.run(
    runInput(sessionID, [user("go")], { onPart: (part) => parts.push(part) }),
  );
  await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
  registry.handleBridgeCall(sessionID, "r1", "subagent", { task: "x" });
  const parked = await first;
  expect(parked.parked).toBe(true);
  const call = parts.find((part) => part.type === "tool-call");
  if (call === undefined || call.type !== "tool-call") throw new Error("no tool-call part");
  return call.toolCallId;
}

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

describe("continueParked accounting (C2)", () => {
  it("clears inflight state, active turn and the session lock on success", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parkId = await parkFirst(stub, registry, "ses-park-ok");

    stub.calls.releaseRunTask?.();
    const continued = await registry.run(runInput("ses-park-ok", continuationPrompt(parkId)));
    expect(continued.text).toBe("after");

    const entry = entryOf(registry, "ses-park-ok");
    expect(entry?.["kind"]).toBe("live");
    expect(entry?.["inflight"]).toBeUndefined();
    expect(entry?.["turnInFlight"]).toBe(false);
    expect(entry?.["activeTurn"]).toBeUndefined();
    expect(entry?.["park"]).toBeUndefined();
    await viWaitFor(() => expect(lockHeld(registry, "ses-park-ok")).toBe(false));
  });

  it("settles inflight state and releases the session lock on rejection", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["never"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parkId = await parkFirst(stub, registry, "ses-park-fail");

    const continuation = registry.run(
      runInput("ses-park-fail", continuationPrompt(parkId)),
    );
    await viWaitFor(() => expect(replies.some((reply) => reply.rpcId === "r1" && reply.result.ok)).toBe(true));
    stub.calls.rejectRunTask?.(new Error("continuation exploded"));
    await expect(continuation).rejects.toThrow(/continuation exploded/);

    const entry = entryOf(registry, "ses-park-fail");
    expect(entry?.["inflight"]).toBeUndefined();
    expect(entry?.["turnInFlight"]).not.toBe(true);
    await viWaitFor(() => expect(lockHeld(registry, "ses-park-fail")).toBe(false));
  });

  it("settles inflight state and releases the session lock on abort", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parkId = await parkFirst(stub, registry, "ses-park-abort");

    const controller = new AbortController();
    const continuation = registry.run(
      runInput("ses-park-abort", continuationPrompt(parkId), {
        signal: controller.signal,
      }),
    );
    await viWaitFor(() => expect(replies.some((reply) => reply.rpcId === "r1" && reply.result.ok)).toBe(true));
    controller.abort(new Error("continuation cancelled"));
    await expect(continuation).rejects.toThrow(/continuation cancelled/);
    expect(stub.calls.cancels).toBe(1);

    const entry = entryOf(registry, "ses-park-abort");
    expect(entry?.["kind"]).toBe("live");
    expect(entry?.["inflight"]).toBeUndefined();
    expect(entry?.["turnInFlight"]).toBe(false);
    expect(entry?.["activeTurn"]).toBeUndefined();
    expect(entry?.["park"]).toBeUndefined();
    await viWaitFor(() => expect(lockHeld(registry, "ses-park-abort")).toBe(false));
  });

  it("returns the concurrency slot after an aborted parked continuation", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTaskTimes: 1 });
    const registry = makeRegistry(stub, replies);
    const semaphore = createSemaphore(1);
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore,
      sessions: registry,
      createAgent: stub.createAgent,
    });
    const headers = {
      "x-opencode-session-id": "ses-sem-abort",
      [CWD_HEADER]: "/tmp/opencode-park",
    };

    const first = await model.doStream({
      prompt: [user("go")],
      headers,
      tools: modelToolSpecs,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-sem-abort", "r1", "subagent", { task: "x" });
    const firstParts: LanguageModelV3StreamPart[] = [];
    for await (const part of first.stream) firstParts.push(part);
    const call = firstParts.find((part) => part.type === "tool-call");
    if (call === undefined || call.type !== "tool-call") throw new Error("no tool-call part");

    const controller = new AbortController();
    const second = await model.doStream({
      prompt: continuationPrompt(call.toolCallId),
      headers,
      tools: modelToolSpecs,
      abortSignal: controller.signal,
    });
    await viWaitFor(() =>
      expect(replies.some((reply) => reply.rpcId === "r1" && reply.result.ok)).toBe(true),
    );
    controller.abort(new Error("continuation cancelled"));
    const secondParts: LanguageModelV3StreamPart[] = [];
    for await (const part of second.stream) secondParts.push(part);
    expect(secondParts.some((part) => part.type === "error")).toBe(true);

    const third = await Promise.race([
      model.doGenerate({
        prompt: [user("fresh")],
        headers: { ...headers, "x-opencode-session-id": "ses-sem-next" },
      }),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("semaphore slot leaked")), 2_000);
        timer.unref?.();
      }),
    ]);
    expect(third.content.some((part) => part.type === "text")).toBe(true);
    expect(entryOf(registry, "ses-sem-abort")?.["inflight"]).toBeUndefined();
  });

  it("refuses a second bridged call in the same logical turn after the first park resumes", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parkId = await parkFirst(stub, registry, "ses-park-second");

    const continuation = registry.run(
      runInput("ses-park-second", continuationPrompt(parkId)),
    );
    await viWaitFor(() =>
      expect(replies.some((reply) => reply.rpcId === "r1" && reply.result.ok)).toBe(true),
    );
    // active.completion is still held (the resumed turn is live); a second
    // call in the same logical turn must be refused immediately instead of
    // parking against the already-closed stream.
    registry.handleBridgeCall("ses-park-second", "r2", "subagent", { task: "y" });
    const secondReply = replies.find((reply) => reply.rpcId === "r2");

    stub.calls.releaseRunTask?.();
    const continued = await continuation;
    expect(continued.text).toBe("after");
    expect(secondReply?.result).toMatchObject({ ok: false, isError: true });
    expect(JSON.stringify(secondReply?.result)).toMatch(
      /only one bridged call per turn is supported/,
    );
  });

  it("persists an inflight marker for a steered follow-up and keeps it on unknown failure", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTaskTimes: 2 });
    const store = new MemorySessionStore();
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      hostTools: ["subagent"],
      store,
      bridge: {
        servers: () => [],
        reply: (sessionID, rpcId, result) => replies.push({ sessionID, rpcId, result }),
      },
    });
    registries.push(registry);
    const parkId = await parkFirst(stub, registry, "ses-park-steer");

    const continuation = registry.run(
      runInput("ses-park-steer", continuationPromptWithSteer(parkId, "steered")),
    );
    await viWaitFor(() =>
      expect(replies.some((reply) => reply.rpcId === "r1" && reply.result.ok)).toBe(true),
    );
    // Release the parked turn; its settlement starts the steered follow-up.
    stub.calls.releaseRunTask?.();
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(2));
    expect(stub.calls.prompts[1]).toBe("steered");

    const heldRow = store.load().find((row) => row.sessionID === "ses-park-steer");
    expect(heldRow?.inflight).toBeDefined();
    expect(heldRow?.inflight?.lastText).toBe("steered");
    expect(heldRow?.inflight?.messagesBefore).toBe(1);
    expect(heldRow?.inflight?.seed).toBe(false);

    stub.calls.rejectRunTask?.(new Error("follow exploded"));
    await expect(continuation).rejects.toThrow(/follow exploded/);
    const retired = entryOf(registry, "ses-park-steer");
    expect(retired?.["kind"]).toBe("retired");
    expect(
      (retired?.["inflight"] as { lastText?: string } | undefined)?.lastText,
    ).toBe("steered");
    const afterRow = store.load().find((row) => row.sessionID === "ses-park-steer");
    expect(afterRow?.inflight?.lastText).toBe("steered");
  });
});
