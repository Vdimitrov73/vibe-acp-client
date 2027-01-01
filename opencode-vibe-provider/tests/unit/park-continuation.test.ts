import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingPermission } from "vibe-acp-client/vibe";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { AttachmentStore, hashBytes } from "../../src/attachments.js";
import type { BridgeResult } from "../../src/bridge.js";
import { CWD_HEADER, VibeLanguageModel } from "../../src/language-model.js";
import {
  SessionRegistry,
  type SessionRegistryDeps,
  type SessionRunInput,
} from "../../src/sessions.js";
import { createSemaphore } from "../../src/semaphore.js";
import { MemorySessionStore, type SessionStore } from "../../src/store.js";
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
  extra: Partial<SessionRegistryDeps> = {},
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
    ...extra,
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
  prompt: LanguageModelV3Prompt = [user("go")],
): Promise<string> {
  const parts: LanguageModelV3StreamPart[] = [];
  const first = registry.run(
    runInput(sessionID, prompt, { onPart: (part) => parts.push(part) }),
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

/** A continuation with chosen user messages around the parked call and result. */
function continuationOf(
  parkId: string,
  before: LanguageModelV3Prompt,
  after: LanguageModelV3Prompt,
): LanguageModelV3Prompt {
  return [...before, ...continuationPrompt(parkId).slice(1), ...after];
}

describe("continueParked follow-ups (C3)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeFollowRegistry(
    stub: ReturnType<typeof makeStubCreateAgent>,
    extra: Partial<SessionRegistryDeps> = {},
  ) {
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      hostTools: ["subagent"],
      bridge: { servers: () => [], reply: () => undefined },
      ...extra,
    });
    registries.push(registry);
    return registry;
  }

  it("delivers repeated yes/continue follow-ups instead of dropping them", async () => {
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeFollowRegistry(stub);
    const parkId = await parkFirst(stub, registry, "ses-yes", [user("yes")]);

    stub.calls.releaseRunTask?.();
    await registry.run(
      runInput(
        "ses-yes",
        continuationOf(parkId, [user("yes")], [user("yes"), user("continue")]),
      ),
    );

    expect(stub.calls.prompts[1]).toBe("yes\n\ncontinue");
    const entry = entryOf(registry, "ses-yes");
    expect(entry?.["deliveredFingerprints"]).toHaveLength(3);
    expect(entry?.["journal"]).toEqual([{ covers: 1 }, { covers: 2 }]);
  });

  it.each([
    ["a repeated follow-up", [user("yes")], ["yes"]],
    ["nothing new", [], []],
  ] as const)("handles trimmed history under the park: %s", async (_name, after, sent) => {
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeFollowRegistry(stub);
    const parkId = await parkFirst(stub, registry, "ses-trim", [user("go"), user("yes")]);

    stub.calls.releaseRunTask?.();
    await registry.run(
      runInput("ses-trim", continuationOf(parkId, [user("yes")], [...after])),
    );

    expect(stub.calls.prompts.slice(1)).toEqual(sent);
  });

  it.each([
    ["success", undefined, undefined],
    [
      "a pre-admission refusal",
      Object.assign(new Error("invalid params"), { code: -32602 }),
      /invalid params/,
    ],
    ["an unknown failure", new Error("follow exploded"), /follow exploded/],
    [
      "allowance exhaustion, translated",
      new Error("You are out of Vibe allowance"),
      /allowance on this account is used up/,
    ],
  ] as const)("unsubscribes the follow-up handler after %s", async (_name, failure, expected) => {
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTaskTimes: 2 });
    const registry = makeFollowRegistry(stub);
    const parkId = await parkFirst(stub, registry, "ses-clean");
    const live = entryOf(registry, "ses-clean") as { onEvent: { current: unknown } };

    const continuation = registry.run(
      runInput("ses-clean", continuationPromptWithSteer(parkId, "steered")),
    );
    continuation.catch(() => undefined);
    stub.calls.releaseRunTask?.();
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(2));
    if (failure === undefined) {
      stub.calls.releaseRunTask?.();
      await continuation;
    } else {
      stub.calls.rejectRunTask?.(failure);
      await expect(continuation).rejects.toThrow(expected);
    }

    expect(live.onEvent.current).toBeNull();
  });

  it("holds a steered follow-up back when the parked turn spent the allowance", async () => {
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    let usage = 99;
    const registry = makeFollowRegistry(stub, {
      allowPayg: false,
      readIdentity: async () => ({ id: "acct" }),
      readAccount: async () => ({
        status: "ready",
        plan: { kind: "chat", title: "Pro" },
        budget: { usagePercentage: usage, paygEnabled: true },
      }),
    });
    const parkId = await parkFirst(stub, registry, "ses-steer-spent");
    usage = 100;
    stub.calls.releaseRunTask?.();
    const steered = runInput("ses-steer-spent", continuationPromptWithSteer(parkId, "steered"));
    await expect(registry.run(steered)).rejects.toThrow(/allowance is fully spent/);
    expect(stub.calls.prompts).toHaveLength(1);
    const entry = entryOf(registry, "ses-steer-spent");
    expect(entry?.["inflight"]).toBeUndefined();
    expect(entry?.["turnInFlight"]).toBe(false);
    // The parked turn counts as delivered; the steered message does not.
    expect(entry?.["deliveredFingerprints"]).toHaveLength(1);
  });

  it("unsubscribes the follow-up handler when aborted before dispatch", async () => {
    const controller = new AbortController();
    const rows = new MemorySessionStore();
    const store: SessionStore = {
      load: () => rows.load(),
      save(changed, deleted, evicted) {
        rows.save(changed, deleted, evicted);
        if (changed.some((row) => row.inflight?.lastText === "steered")) {
          controller.abort(new Error("caller cancelled"));
        }
      },
    };
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeFollowRegistry(stub, { store });
    const parkId = await parkFirst(stub, registry, "ses-preabort-follow");
    const live = entryOf(registry, "ses-preabort-follow") as { onEvent: { current: unknown } };

    stub.calls.releaseRunTask?.();
    await expect(
      registry.run(
        runInput("ses-preabort-follow", continuationPromptWithSteer(parkId, "steered"), {
          signal: controller.signal,
        }),
      ),
    ).rejects.toThrow(/caller cancelled/);

    expect(stub.calls.prompts).toHaveLength(1);
    expect(live.onEvent.current).toBeNull();
  });

  it("sends a follow-up's images and keeps image lists parallel to fingerprints", async () => {
    const first = Buffer.from("png-first");
    const steer = Buffer.from("png-steer");
    const withImage = (text: string, bytes: Buffer): LanguageModelV3Prompt[number] => ({
      role: "user",
      content: [
        { type: "text", text },
        { type: "file", mediaType: "image/png", data: bytes.toString("base64") },
      ],
    });
    const dir = mkdtempSync(join(tmpdir(), "vibe-park-img-"));
    dirs.push(dir);
    const store = new MemorySessionStore();
    const stub = makeStubCreateAgent({ chunks: ["after"], image: true, holdRunTaskTimes: 2 });
    const registry = makeFollowRegistry(stub, {
      store,
      attachments: new AttachmentStore(dir),
    });
    const parkId = await parkFirst(stub, registry, "ses-img", [withImage("go", first)]);

    const continuation = registry.run(
      runInput(
        "ses-img",
        continuationOf(parkId, [withImage("go", first)], [withImage("steered", steer)]),
      ),
    );
    stub.calls.releaseRunTask?.();
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(2));
    expect(store.load()[0]?.inflight?.imageRefs.map((ref) => ref.sha256)).toEqual([
      hashBytes(steer),
    ]);
    stub.calls.releaseRunTask?.();
    await continuation;

    expect(stub.calls.promptBlocks[1]?.slice(1)).toEqual([
      { type: "image", data: steer.toString("base64"), mimeType: "image/png" },
    ]);
    const saved = store.load()[0];
    expect(saved?.deliveredFingerprints).toHaveLength(2);
    expect(saved?.deliveredImages.map((refs) => refs.map((ref) => ref.sha256))).toEqual([
      [hashBytes(first)],
      [hashBytes(steer)],
    ]);
  });
});

describe("permission asks around a parked call", () => {
  const ask = {
    id: "perm-1",
    sessionId: "sess-stub",
    dangerous: false,
    options: [],
    toolCall: {
      toolCallId: "t1",
      name: "bash",
      title: "ls",
      kind: "execute",
      rawInput: { command: "ls" },
    },
  } as unknown as PendingPermission;

  async function parkedWithPermission(sessionID: string) {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const assert = vi.fn(async () => undefined);
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeRegistry(stub, replies, { permission: { permission: { assert } } });
    const parkId = await parkFirst(stub, registry, sessionID);
    const handler = stub.calls.options[0]?.permissionHandler;
    if (handler === undefined) throw new Error("no permission handler");
    return { replies, assert, stub, registry, parkId, handler };
  }

  it("reach the user while parked and in the resumed turn", async () => {
    const { replies, assert, stub, registry, parkId, handler } =
      await parkedWithPermission("ses-park-perm");
    await expect(handler(ask)).resolves.toEqual({ kind: "allow_once" });

    const continuation = registry.run(
      runInput("ses-park-perm", continuationPrompt(parkId), { agentName: "build" }),
    );
    await viWaitFor(() => expect(replies).toHaveLength(1));
    await expect(handler(ask)).resolves.toEqual({ kind: "allow_once" });
    // Bound to the continuation request, not the one that parked.
    expect(assert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionID: "ses-park-perm",
        agent: "build",
        action: "shell",
        resources: ["ls"],
      }),
    );
    stub.calls.releaseRunTask?.();
    await continuation;

    // The turn settled: a late ask has no owner.
    await expect(handler(ask)).resolves.toEqual({ kind: "deny" });
  });

  it("are denied once the park is abandoned", async () => {
    const { assert, registry, parkId, handler } = await parkedWithPermission("ses-park-gone");

    expect(registry.rejectParkByToolCallId(parkId, "refused")).toBe(true);

    await expect(handler(ask)).resolves.toEqual({ kind: "deny" });
    expect(assert).not.toHaveBeenCalled();
  });
});
